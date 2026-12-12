import { GoogleGenerativeAI } from '@google/generative-ai';
import { env } from '../config/env.js';
import { supabase } from '../config/supabase.js';
import { safeParseJson } from './ai.js';
import {
  computeDesignerGoalsProgress,
  updateDesignerGoalsConfig,
  dispatchDesignerGoalsReport
} from './designerGoals.js';
import { destroyCloudinaryItems } from '../routes/media.routes.js';
import { getSystemConfig } from './systemConfig.js';

const sessions = new Map();
const SESSION_TTL_MS = 20 * 60 * 1000;
const MAX_HISTORY = 10;
const MODEL_TIMEOUT_MS = 12000;

setInterval(() => {
  const now = Date.now();
  for (const [uid, entry] of sessions.entries()) {
    if (now - entry.updatedAt > SESSION_TTL_MS) sessions.delete(uid);
  }
}, 10 * 60 * 1000);

export function resetDinamoUserSession(userId) {
  if (userId) sessions.delete(userId);
}

function withTimeout(promise, ms, label = 'Timeout') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (${ms / 1000}s)`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function normalizeMatch(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function getCaracasDateString(offsetDays = 0) {
  const baseMs = Date.now() + offsetDays * 86400000;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(baseMs));
}

function getCaracasWeekdayName(offsetDays = 0) {
  const baseMs = Date.now() + offsetDays * 86400000;
  return new Intl.DateTimeFormat('es-VE', {
    timeZone: 'America/Caracas',
    weekday: 'long'
  }).format(new Date(baseMs)).toLowerCase();
}

function buildCaracasCalendarReference() {
  const todayStr = getCaracasDateString(0);
  const todayMidnight = new Date(`${todayStr}T12:00:00-04:00`);
  const jsDay = todayMidnight.getUTCDay(); // 0=Sun..6=Sat
  const isoDow = jsDay === 0 ? 7 : jsDay; // 1=Mon..7=Sun

  const next14 = [];
  for (let i = 0; i <= 14; i++) {
    const label = i === 0 ? 'HOY' : i === 1 ? 'MAÑANA' : getCaracasWeekdayName(i);
    next14.push(`${label} (${getCaracasWeekdayName(i)}) = ${getCaracasDateString(i)}`);
  }

  // Lunes de la semana siguiente (si hoy es sábado 12, lunes siguiente = 14; si hoy es lunes 14, semana que viene = 21)
  const daysToNextMonday = 8 - isoDow;
  const nextWeekWed = getCaracasDateString(daysToNextMonday + 2);
  const twoWeeksWed = getCaracasDateString(daysToNextMonday + 9);
  const threeWeeksWed = getCaracasDateString(daysToNextMonday + 16);

  // Primer miércoles del mes siguiente
  const [y, m] = todayStr.split('-').map(Number);
  const nextMonthDate = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 16, 0, 0));
  while (nextMonthDate.getUTCDay() !== 3) {
    nextMonthDate.setUTCDate(nextMonthDate.getUTCDate() + 1);
  }
  const nextMonthWed = nextMonthDate.toISOString().slice(0, 10);

  return `CALENDARIO EXACTO (America/Caracas, usa SIEMPRE estas fechas YYYY-MM-DD sin calcular mentalmente):
- Próximos 15 días: ${next14.join(' | ')}
- Fechas ambiguas sin día específico (regla obligatoria: usar MIÉRCOLES como día hábil de mitad de semana):
  * "la semana que viene" / "próxima semana" -> ${nextWeekWed} (miércoles)
  * "en dos semanas" / "dentro de dos semanas" -> ${twoWeeksWed} (miércoles)
  * "en tres semanas" / "dentro de tres semanas" -> ${threeWeeksWed} (miércoles)
  * "el mes que viene" / "próximo mes" -> ${nextMonthWed} (primer miércoles hábil del mes)`;
}

function parseCaracasDeadline(value, fallbackDays = null) {
  if (value === 'null' || value === '') return null;
  if (typeof value === 'string' && value.trim()) {
    const clean = value.trim();
    const norm = normalizeMatch(clean);
    if (norm === 'hoy') {
      return new Date(`${getCaracasDateString(0)}T18:00:00-04:00`).toISOString();
    }
    if (norm === 'manana') {
      return new Date(`${getCaracasDateString(1)}T18:00:00-04:00`).toISOString();
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      return new Date(`${clean}T18:00:00-04:00`).toISOString();
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(clean)) {
      return new Date(`${clean}-04:00`).toISOString();
    }
    const d = new Date(clean);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  if (fallbackDays !== null && fallbackDays !== undefined) {
    const days = parseInt(fallbackDays, 10);
    if (!isNaN(days) && days >= 0) {
      return new Date(`${getCaracasDateString(days)}T18:00:00-04:00`).toISOString();
    }
  }
  return null;
}

function findProfileInSnapshot(profiles = [], idArg = null, nameArg = null) {
  if (idArg) {
    const byId = profiles.find((p) => String(p.id) === String(idArg));
    if (byId) return byId;
  }
  const needle = normalizeMatch(nameArg || idArg);
  if (!needle) return null;
  return (
    profiles.find((p) => normalizeMatch(p.nombre) === needle) ||
    profiles.find((p) => normalizeMatch(p.nombre).includes(needle)) ||
    profiles.find((p) => normalizeMatch(p.email).includes(needle)) ||
    null
  );
}

function findLevantamientoInSnapshot(levantamientos = [], idArg = null, queryArg = null) {
  if (idArg) {
    const byId = levantamientos.find((l) => String(l.id) === String(idArg));
    if (byId) return byId;
  }
  const needle = normalizeMatch(queryArg || idArg);
  if (!needle) return null;
  return (
    levantamientos.find((l) =>
      normalizeMatch(`${l.cliente_empresa || ''} ${l.tipo_trabajo || ''}`).includes(needle)
    ) || null
  );
}

function findPendienteInSnapshot(pendientes = [], idArg = null, titleArg = null) {
  if (idArg) {
    const byId = pendientes.find((t) => String(t.id) === String(idArg));
    if (byId) return byId;
  }
  const needle = normalizeMatch(titleArg || idArg);
  if (!needle) return null;
  return (
    pendientes.find((t) => normalizeMatch(t.titulo) === needle) ||
    pendientes.find((t) => normalizeMatch(t.titulo).includes(needle)) ||
    pendientes.find((t) => needle.includes(normalizeMatch(t.titulo)) && normalizeMatch(t.titulo).length >= 4) ||
    null
  );
}

async function getDinamoRuntime() {
  const cfg = await getSystemConfig();
  const timeoutMs = (cfg.ai_timeout_seconds || 10) * 1000;
  const geminiList = (cfg.gemini_models || []).map((id) => ({ id, provider: 'google' }));
  const cohereList = env.cohereApiKey
    ? (cfg.cohere_models || []).map((id) => ({ id, provider: 'cohere' }))
    : [];
  const groqList = env.groqApiKey
    ? (cfg.groq_models || []).map((id) => ({ id, provider: 'groq' }))
    : [];

  // Intercalar los 2 primeros Gemini (menor demanda), luego Cohere (respaldo independiente) y el resto de Gemini/Groq
  const primaryGemini = geminiList.slice(0, 2);
  const secondaryGemini = geminiList.slice(2);
  return {
    timeoutMs,
    cascade: [...primaryGemini, ...cohereList, ...secondaryGemini, ...groqList]
  };
}

async function writeAudit(user, accion, detalles = {}) {
  try {
    await supabase.from('audit_logs').insert([
      {
        usuario_id: user.id,
        usuario_nombre: user.nombre || user.email,
        accion,
        detalles
      }
    ]);
  } catch (err) {
    console.warn('[DINAMO AUDIT] Omitido:', err.message);
  }
}

async function buildLiveSnapshot(user) {
  const t0 = Date.now();
  const [colsRes, proysRes, propsRes, profsRes, levsRes, pendRes, goalsProgress] = await Promise.all([
    supabase.from('columnas').select('nombre, orden').order('orden', { ascending: true }),
    supabase
      .from('proyectos')
      .select(
        'id, titulo, cliente_empresa, estado, fecha_entrega, fecha_ultima_actualizacion, materiales, encargados, encargados_diseno, levantamiento_fecha, pagado_completo'
      )
      .not('estado', 'in', '("Cancelado_Oculto","Archivado")')
      .order('fecha_ultima_actualizacion', { ascending: false })
      .limit(45),
    supabase
      .from('propuestas_diseno')
      .select('id, titulo, cliente_empresa, estado, prioridad, fecha_limite, disenador_id')
      .not('estado', 'in', '("convertido_proyecto","rechazado_cliente")')
      .order('created_at', { ascending: false })
      .limit(25),
    supabase
      .from('profiles')
      .select('id, nombre, email, rol, cargo')
      .eq('activo', true)
      .neq('rol', 'pendiente'),
    supabase
      .from('levantamientos')
      .select('id, cliente_empresa, tipo_trabajo, medidas, ubicacion, responsable_nombre, estado, created_at')
      .order('created_at', { ascending: false })
      .limit(20),
    user?.id
      ? supabase
          .from('pendientes')
          .select('id, user_id, responsable_id, responsable_nombre, creado_por_nombre, titulo, descripcion, fecha_limite, levantamiento_id, levantamiento_label, imagenes, completado')
          .or(`user_id.eq.${user.id},responsable_id.eq.${user.id}`)
          .order('completado', { ascending: true })
          .order('fecha_limite', { ascending: true, nullsFirst: false })
          .limit(35)
      : Promise.resolve({ data: [], error: null }),
    computeDesignerGoalsProgress().catch(() => null)
  ]);

  const columnas = (colsRes.data || []).map((c) => c.nombre);
  const profiles = profsRes.data || [];
  const profMap = new Map(profiles.map((p) => [p.id, p]));
  const emailToId = new Map(profiles.filter((p) => p.email).map((p) => [p.email.toLowerCase(), p.id]));
  const now = Date.now();

  const proyCarga = {};
  const proyectos = (proysRes.data || []).map((p) => {
    const dias = p.fecha_ultima_actualizacion
      ? Math.max(0, Math.floor((now - new Date(p.fecha_ultima_actualizacion).getTime()) / 86400000))
      : 0;

    const estLow = String(p.estado || '').toLowerCase();
    if (!estLow.includes('cerrado') && !estLow.includes('cancelado') && !estLow.includes('archivado')) {
      const disList = Array.isArray(p.encargados_diseno)
        ? p.encargados_diseno
        : (Array.isArray(p.encargados) ? p.encargados : []).filter(
            (e) => e?.es_diseno || /diseñ|disen/i.test(e?.rol || '')
          );
      const seen = new Set();
      for (const d of disList) {
        const uid = d?.user_id || d?.id || (d?.email ? emailToId.get(d.email.toLowerCase()) : null);
        if (uid && !seen.has(uid)) {
          seen.add(uid);
          proyCarga[uid] = (proyCarga[uid] || 0) + 1;
        }
      }
    }

    return {
      id: p.id,
      titulo: p.titulo,
      empresa: p.cliente_empresa || '',
      estado: p.estado,
      dias,
      entrega: p.fecha_entrega || null,
      mat_pend: (p.materiales || []).filter((m) => !m.comprado).length,
      levantamiento: Boolean(p.levantamiento_fecha),
      pagado: Boolean(p.pagado_completo)
    };
  });

  const propCarga = {};
  const propuestas = (propsRes.data || []).map((pr) => {
    if (pr.disenador_id && ['por_asignar', 'en_diseno', 'cambios_solicitados', 'en_revision'].includes(pr.estado)) {
      propCarga[pr.disenador_id] = (propCarga[pr.disenador_id] || 0) + 1;
    }
    return {
      id: pr.id,
      titulo: pr.titulo,
      empresa: pr.cliente_empresa,
      estado: pr.estado,
      prioridad: pr.prioridad,
      limite: pr.fecha_limite,
      disenador: pr.disenador_id ? profMap.get(pr.disenador_id)?.nombre || 'Asignado' : 'Sin asignar'
    };
  });

  const disenadores = profiles
    .filter((p) => p.rol === 'disenador' || /diseñ|disen/i.test(p.cargo || ''))
    .map((d) => {
      const carga_propuestas = propCarga[d.id] || 0;
      const carga_proyectos = proyCarga[d.id] || 0;
      return {
        id: d.id,
        nombre: d.nombre,
        carga_propuestas,
        carga_proyectos,
        carga_total: carga_propuestas + carga_proyectos
      };
    })
    .sort((a, b) => a.carga_total - b.carga_total);

  const levantamientos = (levsRes.error ? [] : levsRes.data || []).map((lv) => ({
    id: lv.id,
    empresa: lv.cliente_empresa,
    trabajo: lv.tipo_trabajo || '',
    medidas: lv.medidas || '',
    ubicacion: lv.ubicacion || '',
    responsable: lv.responsable_nombre || '',
    estado: lv.estado
  }));

  const metas_diseno = goalsProgress
    ? {
        meta: goalsProgress.config?.meta_cantidad,
        periodo_dias: goalsProgress.config?.periodo_dias,
        dias_restantes: goalsProgress.dias_restantes,
        activo: goalsProgress.config?.activo,
        avance: (goalsProgress.resumen || []).map((r) => ({
          nombre: r.nombre,
          aprobadas: r.aprobadas,
          meta: r.meta,
          cumplio: r.cumplio
        }))
      }
    : null;

  const pendientes = (pendRes?.error ? [] : pendRes?.data || []).map((t) => ({
    id: t.id,
    user_id: t.user_id,
    responsable_id: t.responsable_id || t.user_id,
    es_creador: String(t.user_id) === String(user?.id),
    titulo: t.titulo,
    descripcion: t.descripcion || '',
    fecha_limite: t.fecha_limite || null,
    responsable_nombre: t.responsable_nombre || '',
    creado_por_nombre: t.creado_por_nombre || '',
    levantamiento_id: t.levantamiento_id || null,
    levantamiento_label: t.levantamiento_label || '',
    imagenes: Array.isArray(t.imagenes) ? t.imagenes : [],
    completado: Boolean(t.completado)
  }));

  console.log(`[DINAMO] Snapshot listo en ${Date.now() - t0}ms (${proyectos.length} proy, ${propuestas.length} prop, ${levantamientos.length} lev, ${pendientes.length} pend)`);
  return { columnas, proyectos, propuestas, levantamientos, pendientes, metas_diseno, disenadores, profiles };
}

function buildSystemInstruction(user, snapshot) {
  const hoy = new Date().toLocaleDateString('es-VE', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Caracas'
  });

  const hoyIso = getCaracasDateString(0);
  const calendarRef = buildCaracasCalendarReference();
  const equipoPrompt = (snapshot.profiles || []).map((p) => ({
    id: p.id,
    nombre: p.nombre || p.email,
    cargo: p.cargo || p.rol
  }));
  const pendientesPrompt = (snapshot.pendientes || []).map((t) => ({
    id: t.id,
    titulo: t.titulo,
    descripcion: t.descripcion,
    fecha_limite: t.fecha_limite,
    responsable_nombre: t.responsable_nombre,
    levantamiento_label: t.levantamiento_label,
    es_creador: t.es_creador,
    completado: t.completado
  }));

  return `Eres Dinamo, el asistente operativo por voz de Global's (publicidad exterior e interior).
Usuario: ${user.nombre || user.email} (${user.cargo || user.rol}). Hoy: ${hoy} (${hoyIso}).

${calendarRef}

REGLAS:
- Responde en español, breve y natural para voz (2-3 frases máximo salvo listados).
- Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
  { "reply": "Texto de respuesta", "tools": [{ "name": "nombre_herramienta", "args": { ... } }] }
  (Si no hay acciones que ejecutar, envía "tools": []).
- Si el usuario ordena una o VARIAS acciones, agrega UN objeto { "name": "...", "args": { ... } } en el arreglo "tools" por cada acción a ejecutar.
- Si preguntan qué diseñador está más libre o con menos carga, usa "carga_total" del arreglo Diseñadores.
- EN PENDIENTES (MUY IMPORTANTE):
  1. Si el usuario habla dirigiéndose directamente a una persona del Equipo (ej: "Kristian, hay que revisar...", "Oye Enrique, haz...", "Para María, llama a..."), identifica a esa persona en el arreglo Equipo, asígnala en responsable_id y responsable_nombre, y DEJA EL TÍTULO LIMPIO SIN EL NOMBRE NI SALUDO (ej: "Revisar valla de Agroruedas").
  2. Si menciona un día concreto (ej: "el lunes que viene", "este jueves", "el viernes"), copia la fecha exacta YYYY-MM-DD del CALENDARIO EXACTO de arriba en fecha_limite.
  3. Si menciona una fecha ambigua ("la semana que viene", "en dos semanas", "próximo mes"), usa obligatoriamente el MIÉRCOLES indicado en el CALENDARIO EXACTO de arriba en fecha_limite.
  4. Solo quien creó la tarea (es_creador: true) puede editarla o eliminarla; si se la asignaron a este usuario (es_creador: false), solo puede marcarla como completada.

HERRAMIENTAS:
1. "mover_proyecto": { "proyecto_id": "uuid", "nuevo_estado": "columna", "motivo": string|null }
2. "crear_proyecto": { "titulo": "Tipo - Empresa", "cliente_empresa": "string", "cliente_nombre": "string", "cliente_telefono": "string", "notas": "string", "estado": "columna", "fecha_entrega": "YYYY-MM-DD"|null, "dias_estimados": number }
3. "agregar_comentario": { "proyecto_id": "uuid", "texto": "string" }
4. "agregar_material": { "proyecto_id": "uuid", "nombre": "string", "cantidad": "string" }
5. "actualizar_hito": { "proyecto_id": "uuid", "campo": "diseno_aprobado_cliente"|"pagado_completo"|"fecha_instalacion"|"presupuesto_aprobado"|"diseno_terminado"|"materiales_comprados"|"fabricado_listo"|"instalado", "valor": boolean|string }
6. "crear_propuesta": { "cliente_empresa": "string", "titulo": "string", "descripcion": "string", "medidas": string|null, "disenador_id": "uuid"|null, "prioridad": "normal"|"alta"|"urgente", "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null }
  - Si no mencionan fecha límite, envía "fecha_limite": null y "dias_limite": 2.
7. "editar_propuesta": { "propuesta_id": "uuid", "titulo": string|null, "cliente_empresa": string|null, "descripcion": string|null, "prioridad": "baja"|"normal"|"alta"|"urgente"|null, "disenador_id": "uuid"|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|"null"|null }
8. "crear_levantamiento": { "cliente_empresa": "string", "tipo_trabajo": string|null, "medidas": string|null, "ubicacion": string|null, "cliente_nombre": string|null, "cliente_telefono": string|null, "materiales_sugeridos": string|null, "notas": string|null, "responsable_id": "uuid"|null }
9. "levantamiento_a_propuesta": { "levantamiento_id": "uuid", "disenador_id": "uuid"|null }
10. "levantamiento_a_proyecto": { "levantamiento_id": "uuid", "columna_destino": string|null }
11. "configurar_meta_diseno": { "meta_cantidad": number|null, "periodo_dias": number|null, "activo": boolean|null, "reiniciar_periodo": boolean }
12. "enviar_reporte_metas": {}
13. "crear_pendiente": { "titulo": "string", "descripcion": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null, "responsable_id": "uuid"|null, "responsable_nombre": string|null, "levantamiento_id": "uuid"|null, "levantamiento_cliente": string|null }
  - Úsala cuando el usuario pida anotar, guardar, crear o asignar un pendiente o recordatorio. Si dice "hoy" usa dias_limite: 0; si dice "mañana" usa dias_limite: 1; si pide asignarlo a alguien, usa su id del arreglo Equipo en responsable_id (y/o su nombre en responsable_nombre); si menciona un levantamiento, enlaza levantamiento_id.
14. "completar_pendiente": { "pendiente_id": "uuid"|null, "titulo": string|null, "completado": boolean }
15. "editar_pendiente": { "pendiente_id": "uuid"|null, "titulo_actual": string|null, "titulo": string|null, "descripcion": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|"null"|null, "dias_limite": number|null, "responsable_id": "uuid"|"self"|null, "responsable_nombre": string|null, "levantamiento_id": "uuid"|"null"|null, "levantamiento_cliente": string|null }
  - Solo funciona en pendientes con es_creador: true. Usa "null" en fecha_limite o levantamiento_id si el usuario pide quitarlos.
16. "eliminar_pendiente": { "pendiente_id": "uuid"|null, "titulo": string|null }
  - Solo funciona en pendientes con es_creador: true.

DATOS EN VIVO:
- Columnas: ${JSON.stringify(snapshot.columnas)}
- Equipo (para asignar responsables): ${JSON.stringify(equipoPrompt)}
- Diseñadores (con carga real): ${JSON.stringify(snapshot.disenadores)}
- Metas de Diseño: ${JSON.stringify(snapshot.metas_diseno)}
- Mis Pendientes (${pendientesPrompt.length}): ${JSON.stringify(pendientesPrompt)}
- Levantamientos (${snapshot.levantamientos.length}): ${JSON.stringify(snapshot.levantamientos)}
- Proyectos (${snapshot.proyectos.length}): ${JSON.stringify(snapshot.proyectos)}
- Propuestas (${snapshot.propuestas.length}): ${JSON.stringify(snapshot.propuestas)}`;
}

async function callModelCascade({ systemInstruction, history, userMessage }) {
  const { cascade, timeoutMs } = await getDinamoRuntime();
  if (cascade.length === 0) {
    throw new Error('No hay proveedores de IA configurados en el servidor.');
  }

  let googleKeyIndex = 0;
  let lastError = null;

  for (let i = 0; i < cascade.length; i++) {
    const current = cascade[i];
    let keysTried = 0;

    while (true) {
      const t0 = Date.now();
      try {
        console.log(`[DINAMO] Probando ${current.id} (${current.provider})...`);

        if (current.provider === 'google') {
          if (env.geminiKeys.length === 0) break;
          const genAI = new GoogleGenerativeAI(env.geminiKeys[googleKeyIndex]);
          const model = genAI.getGenerativeModel(
            {
              model: current.id,
              systemInstruction,
              generationConfig: { responseMimeType: 'application/json' }
            },
            { timeout: timeoutMs }
          );

          const geminiHistory = history.map((h) => ({
            role: h.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: h.content }]
          }));

          const chat = model.startChat({ history: geminiHistory });
          const res = await withTimeout(chat.sendMessage(userMessage), timeoutMs, `Timeout ${current.id}`);
          console.log(`[DINAMO] OK ${current.id} en ${Date.now() - t0}ms`);
          return { text: res.response.text(), model: current.id };
        }

        if (current.provider === 'groq') {
          const messages = [
            { role: 'system', content: `${systemInstruction}\nResponde SOLO JSON válido.` },
            ...history,
            { role: 'user', content: userMessage }
          ];

          const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              Authorization: `Bearer ${env.groqApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: current.id,
              messages,
              response_format: { type: 'json_object' }
            })
          });

          if (!resp.ok) {
            const body = await resp.json().catch(() => ({}));
            throw new Error(body.error?.message || `Groq HTTP ${resp.status}`);
          }

          const data = await resp.json();
          console.log(`[DINAMO] OK ${current.id} en ${Date.now() - t0}ms`);
          return { text: data.choices?.[0]?.message?.content || '', model: current.id };
        }

        if (current.provider === 'cohere') {
          const resp = await fetch('https://api.cohere.com/v1/chat', {
            method: 'POST',
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              Authorization: `Bearer ${env.cohereApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: current.id,
              preamble: `${systemInstruction}\nResponde SOLO JSON válido sin markdown.`,
              message: userMessage,
              chat_history: history.map((h) => ({
                role: h.role === 'assistant' ? 'CHATBOT' : 'USER',
                message: h.content
              }))
            })
          });

          if (!resp.ok) {
            const body = await resp.json().catch(() => ({}));
            throw new Error(body.message || `Cohere HTTP ${resp.status}`);
          }

          const data = await resp.json();
          console.log(`[DINAMO] OK ${current.id} en ${Date.now() - t0}ms`);
          return { text: data.text || '', model: current.id };
        }

        break;
      } catch (err) {
        lastError = err;
        console.warn(`[DINAMO] Falló ${current.id} (${Date.now() - t0}ms): ${err.message}`);

        const isQuota = /429|insufficient_quota|Resource has been exhausted/i.test(err.message);
        if (current.provider === 'google' && isQuota && keysTried + 1 < env.geminiKeys.length) {
          keysTried++;
          googleKeyIndex = (googleKeyIndex + 1) % env.geminiKeys.length;
          console.warn(`[DINAMO] Rotando llave Gemini (${keysTried + 1}/${env.geminiKeys.length})...`);
          continue;
        }
        break;
      }
    }
  }

  throw lastError || new Error('Todos los modelos de Dinamo fallaron.');
}

async function executeTool(tool, user, snapshot) {
  const name = tool?.name;
  const args = tool?.args || {};
  console.log(`[DINAMO] Ejecutando tool "${name}"`, JSON.stringify(args));

  if (name === 'mover_proyecto') {
    const { proyecto_id, nuevo_estado, motivo } = args;
    const { data: pry, error } = await supabase
      .from('proyectos')
      .select('*')
      .eq('id', proyecto_id)
      .single();

    if (error || !pry) return { reply: 'No encontré ese proyecto en el tablero.', mutated: false };

    const estados = snapshot.columnas.length > 0 ? [...snapshot.columnas] : [
      'Levantamiento Técnico',
      'Diseño y Aprobación',
      'Logística y Materiales',
      'En Fabricación',
      'Instalación y Montaje',
      'Entregado y Cerrado'
    ];
    if (!estados.includes('Archivado')) estados.push('Archivado');

    const destMatch =
      estados.find((e) => e.toLowerCase() === String(nuevo_estado || '').toLowerCase()) ||
      estados.find((e) => e.toLowerCase().includes(String(nuevo_estado || '').toLowerCase())) ||
      nuevo_estado;

    if (pry.estado === destMatch) {
      return { reply: `El proyecto "${pry.titulo}" ya está en ${destMatch}.`, mutated: false };
    }

    const updates = {
      estado: destMatch,
      fecha_ultima_actualizacion: new Date().toISOString(),
      ...(motivo ? { motivo_cancelacion: motivo } : {})
    };

    const { error: updErr } = await supabase.from('proyectos').update(updates).eq('id', pry.id);
    if (updErr) throw updErr;

    await writeAudit(user, 'Movió proyecto de fase', {
      proyecto_id: pry.id,
      titulo: pry.titulo,
      origen: pry.estado,
      nuevo_estado: destMatch,
      motivo: motivo || null
    });

    return {
      reply: `Listo, moví **${pry.titulo}** a **${destMatch}**.`,
      mutated: true
    };
  }

  if (name === 'crear_proyecto') {
    const estado = args.estado || snapshot.columnas[0] || 'Levantamiento Técnico';
    const notas = (args.notas || '').trim();

    const lideres = snapshot.profiles.filter((p) =>
      ['director_comercial', 'gerente_operaciones', 'asistente_operaciones'].includes(p.rol)
    );
    const encargados = lideres.map((l) => ({
      id: l.id,
      user_id: l.id,
      nombre: l.nombre,
      rol: l.cargo
    }));

    const nowIso = new Date().toISOString();
    const { data: created, error } = await supabase
      .from('proyectos')
      .insert([
        {
          titulo: args.titulo || `Proyecto - ${args.cliente_empresa || 'Nuevo'}`,
          cliente_empresa: args.cliente_empresa || '',
          cliente_nombre: args.cliente_nombre || '',
          cliente_telefono: args.cliente_telefono || '',
          notas,
          estado,
          fecha_entrega: args.fecha_entrega || null,
          encargados,
          orden: 999,
          fecha_creacion: nowIso,
          fecha_ultima_actualizacion: nowIso
        }
      ])
      .select()
      .single();

    if (error) throw error;
    await writeAudit(user, 'Creó un proyecto nuevo', {
      proyecto_id: created.id,
      titulo: created.titulo,
      estado: created.estado
    });

    return { reply: `Proyecto **${created.titulo}** creado en **${created.estado}**.`, mutated: true };
  }

  if (name === 'agregar_comentario') {
    if (!args.proyecto_id || !args.texto) {
      return { reply: 'Falta indicar el proyecto o el texto del comentario.', mutated: false };
    }
    const { error } = await supabase.from('comentarios').insert([
      {
        proyecto_id: args.proyecto_id,
        autor_id: user.id,
        autor_nombre: user.nombre || user.email,
        autor_email: user.email,
        texto: String(args.texto).trim()
      }
    ]);
    if (error) throw error;
    return { reply: 'Comentario guardado en el proyecto.', mutated: true };
  }

  if (name === 'agregar_material') {
    const { data: pry } = await supabase
      .from('proyectos')
      .select('id, titulo, materiales')
      .eq('id', args.proyecto_id)
      .single();
    if (!pry) return { reply: 'No encontré ese proyecto.', mutated: false };

    const mats = Array.isArray(pry.materiales) ? [...pry.materiales] : [];
    mats.push({
      id: Date.now(),
      nombre: String(args.nombre || '').trim(),
      cantidad: args.cantidad ? String(args.cantidad) : '1',
      comprado: false
    });

    const { error } = await supabase
      .from('proyectos')
      .update({
        materiales: mats,
        materiales_comprados: false,
        fecha_ultima_actualizacion: new Date().toISOString()
      })
      .eq('id', pry.id);

    if (error) throw error;
    return { reply: `Agregué **${args.nombre}** a **${pry.titulo}**.`, mutated: true };
  }

  if (name === 'actualizar_hito') {
    const allowed = [
      'presupuesto_aprobado',
      'diseno_terminado',
      'materiales_comprados',
      'fabricado_listo',
      'instalado'
    ];
    if (!allowed.includes(args.campo)) return { reply: 'Hito no reconocido.', mutated: false };
    const { data: pry, error } = await supabase
      .from('proyectos')
      .update({
        [args.campo]: Boolean(args.valor),
        fecha_ultima_actualizacion: new Date().toISOString()
      })
      .eq('id', args.proyecto_id)
      .select('id, titulo')
      .single();

    if (error || !pry) return { reply: 'No se pudo actualizar el hito.', mutated: false };
    await writeAudit(user, 'Actualizó hito de proyecto (Dinamo)', {
      proyecto_id: pry.id,
      titulo: pry.titulo,
      campo: args.campo,
      valor: Boolean(args.valor)
    });
    return { reply: `Actualicé ese hito en **${pry.titulo}**.`, mutated: true };
  }

  if (name === 'crear_propuesta') {
    if (!args.cliente_empresa || !args.titulo) {
      return { reply: 'Indícame el cliente y qué se va a diseñar.', mutated: false };
    }

    const deadlineIso = parseCaracasDeadline(args.fecha_limite, args.dias_limite ?? 2);
    const disenador = args.disenador_id
      ? snapshot.disenadores.find((d) => d.id === args.disenador_id)
      : null;

    const { data: created, error } = await supabase
      .from('propuestas_diseno')
      .insert([
        {
          titulo: String(args.titulo).trim(),
          cliente_empresa: String(args.cliente_empresa).trim(),
          descripcion: String(args.descripcion || '').trim(),
          prioridad: ['baja', 'normal', 'alta', 'urgente'].includes(args.prioridad)
            ? args.prioridad
            : 'normal',
          disenador_id: disenador?.id || null,
          creado_por: user.id,
          estado: disenador ? 'en_diseno' : 'por_asignar',
          fecha_limite: deadlineIso,
          archivos_referencia: [],
          ...(args.medidas ? { hoja_levantamiento: { medidas: String(args.medidas).trim() } } : {})
        }
      ])
      .select()
      .single();

    if (error) throw error;
    await writeAudit(user, 'Creó encargo de propuesta de diseño (Dinamo)', {
      propuesta_id: created.id,
      titulo: created.titulo,
      empresa: created.cliente_empresa
    });

    return {
      reply: `**${created.titulo}** (${created.cliente_empresa})${disenador ? ` asignado a ${disenador.nombre}` : ''}`,
      mutated: true,
      createdPropuesta: true
    };
  }

  if (name === 'editar_propuesta') {
    if (!args.propuesta_id) return { reply: 'No identifiqué cuál propuesta editar.', mutated: false };

    const updates = {};
    if (args.titulo) updates.titulo = String(args.titulo).trim();
    if (args.cliente_empresa) updates.cliente_empresa = String(args.cliente_empresa).trim();
    if (args.descripcion !== undefined && args.descripcion !== null) {
      updates.descripcion = String(args.descripcion).trim();
    }
    if (['baja', 'normal', 'alta', 'urgente'].includes(args.prioridad)) {
      updates.prioridad = args.prioridad;
    }
    if (args.disenador_id !== undefined) {
      updates.disenador_id = args.disenador_id || null;
      if (args.disenador_id) updates.estado = 'en_diseno';
    }
    if (args.fecha_limite !== undefined) {
      updates.fecha_limite = parseCaracasDeadline(args.fecha_limite, null);
    }

    if (Object.keys(updates).length === 0) {
      return { reply: 'No indicaste qué cambio aplicar a la propuesta.', mutated: false };
    }

    const { data: updated, error } = await supabase
      .from('propuestas_diseno')
      .update(updates)
      .eq('id', args.propuesta_id)
      .select('id, titulo, cliente_empresa')
      .single();

    if (error || !updated) return { reply: 'No se pudo actualizar esa propuesta.', mutated: false };
    await writeAudit(user, 'Editó propuesta de diseño (Dinamo)', {
      propuesta_id: updated.id,
      ...updates
    });

    return {
      reply: `Actualicé la propuesta **${updated.titulo}** (${updated.cliente_empresa}).`,
      mutated: true
    };
  }

  if (name === 'crear_levantamiento') {
    const empresa = String(args.cliente_empresa || '').trim();
    if (!empresa) return { reply: 'Necesito al menos el nombre del cliente o empresa para crear el levantamiento.', mutated: false };

    const respProfile = args.responsable_id
      ? snapshot.profiles.find((p) => p.id === args.responsable_id)
      : null;

    const { data: created, error } = await supabase
      .from('levantamientos')
      .insert([
        {
          cliente_empresa: empresa,
          tipo_trabajo: args.tipo_trabajo ? String(args.tipo_trabajo).trim() : null,
          medidas: args.medidas ? String(args.medidas).trim() : null,
          ubicacion: args.ubicacion ? String(args.ubicacion).trim() : null,
          cliente_nombre: args.cliente_nombre ? String(args.cliente_nombre).trim() : null,
          cliente_telefono: args.cliente_telefono ? String(args.cliente_telefono).trim() : null,
          materiales_sugeridos: args.materiales_sugeridos ? String(args.materiales_sugeridos).trim() : null,
          notas: args.notas ? String(args.notas).trim() : null,
          responsable_id: respProfile?.id || user.id,
          responsable_nombre: respProfile?.nombre || user.nombre || user.email,
          creado_por: user.id,
          fotos: [],
          estado: 'pendiente'
        }
      ])
      .select('id, cliente_empresa, tipo_trabajo, medidas')
      .single();

    if (error) throw error;
    await writeAudit(user, 'Creó Hoja de Levantamiento (Dinamo)', {
      levantamiento_id: created.id,
      cliente: created.cliente_empresa
    });

    return {
      reply: `Listo, guardé el levantamiento de **${created.cliente_empresa}**${created.medidas ? ` (medidas: ${created.medidas})` : ''}.`,
      mutated: true
    };
  }

  if (name === 'levantamiento_a_propuesta') {
    if (!args.levantamiento_id) return { reply: 'Indícame qué levantamiento quieres enviar a propuestas.', mutated: false };
    const { data: lev, error: levErr } = await supabase
      .from('levantamientos')
      .select('*')
      .eq('id', args.levantamiento_id)
      .single();
    if (levErr || !lev) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    const dis = args.disenador_id ? snapshot.disenadores.find((d) => d.id === args.disenador_id) : null;
    const titulo = (lev.tipo_trabajo || '').trim() || `Diseño - ${lev.cliente_empresa}`;

    const { data: created, error } = await supabase
      .from('propuestas_diseno')
      .insert([
        {
          cliente_empresa: lev.cliente_empresa,
          cliente_contacto: lev.cliente_nombre || null,
          cliente_telefono: lev.cliente_telefono || null,
          ubicacion: lev.ubicacion || null,
          titulo,
          descripcion: lev.notas || null,
          prioridad: 'normal',
          estado: dis ? 'en_diseno' : 'por_asignar',
          disenador_id: dis?.id || null,
          creado_por: user.id,
          archivos_referencia: Array.isArray(lev.fotos) ? lev.fotos : [],
          hoja_levantamiento: {
            levantamiento_id: lev.id,
            medidas: lev.medidas || '',
            materiales_sugeridos: lev.materiales_sugeridos || '',
            responsable: lev.responsable_nombre || ''
          }
        }
      ])
      .select('id, titulo, cliente_empresa')
      .single();

    if (error) throw error;
    await supabase
      .from('levantamientos')
      .update({ propuesta_id: String(created.id), estado: 'en_propuesta', updated_at: new Date().toISOString() })
      .eq('id', lev.id);

    await writeAudit(user, 'Envió Levantamiento a Propuesta (Dinamo)', {
      levantamiento_id: lev.id,
      propuesta_id: created.id
    });

    return {
      reply: `Listo, envié el levantamiento de **${created.cliente_empresa}** a Propuestas${dis ? ` asignado a ${dis.nombre}` : ''}.`,
      mutated: true,
      createdPropuesta: true
    };
  }

  if (name === 'levantamiento_a_proyecto') {
    if (!args.levantamiento_id) return { reply: 'Indícame qué levantamiento quieres convertir en proyecto.', mutated: false };
    const { data: lev, error: levErr } = await supabase
      .from('levantamientos')
      .select('*')
      .eq('id', args.levantamiento_id)
      .single();
    if (levErr || !lev) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    const columna = args.columna_destino || snapshot.columnas[0] || 'Levantamiento Técnico';
    const nowIso = new Date().toISOString();
    const titulo = lev.tipo_trabajo
      ? `${lev.tipo_trabajo} - ${lev.cliente_empresa}`
      : `Proyecto - ${lev.cliente_empresa}`;

    const notas = [
      lev.ubicacion ? `Ubicación: ${lev.ubicacion}` : '',
      lev.medidas ? `Medidas: ${lev.medidas}` : '',
      lev.materiales_sugeridos ? `Materiales sugeridos: ${lev.materiales_sugeridos}` : '',
      lev.notas || ''
    ].filter(Boolean).join('\n');

    const { data: created, error } = await supabase
      .from('proyectos')
      .insert([
        {
          titulo,
          cliente_empresa: lev.cliente_empresa,
          cliente_nombre: lev.cliente_nombre || '',
          cliente_telefono: lev.cliente_telefono || '',
          notas,
          estado: columna,
          orden: 0,
          levantamiento_fecha: lev.created_at || nowIso,
          fecha_creacion: nowIso,
          fecha_ultimo_movimiento: nowIso,
          materiales: [],
          encargados: lev.responsable_id
            ? [{ user_id: lev.responsable_id, id: lev.responsable_id, nombre: lev.responsable_nombre || 'Responsable', rol: 'Levantamiento', es_levantamiento: true }]
            : []
        }
      ])
      .select('id, titulo, estado')
      .single();

    if (error) throw error;
    await supabase
      .from('levantamientos')
      .update({ proyecto_id: String(created.id), estado: 'en_proyecto', updated_at: new Date().toISOString() })
      .eq('id', lev.id);

    await writeAudit(user, 'Convirtió Levantamiento en Proyecto (Dinamo)', {
      levantamiento_id: lev.id,
      proyecto_id: created.id
    });

    return {
      reply: `Listo, creé el proyecto **${created.titulo}** en **${created.estado}** desde el levantamiento.`,
      mutated: true
    };
  }

  if (name === 'configurar_meta_diseno') {
    const allowed = ['master', 'direccion_general', 'director_comercial'].includes(user.rol);
    if (!allowed) {
      return { reply: 'Solo Dirección General o el Director Comercial pueden modificar la meta de diseñadores.', mutated: false };
    }
    const cfg = await updateDesignerGoalsConfig({
      meta_cantidad: args.meta_cantidad ?? undefined,
      periodo_dias: args.periodo_dias ?? undefined,
      activo: typeof args.activo === 'boolean' ? args.activo : undefined,
      reiniciar_periodo: Boolean(args.reiniciar_periodo),
      updated_by: user.id
    });
    return {
      reply: `Listo, actualicé la meta de diseñadores a **${cfg.meta_cantidad} propuestas aprobadas** cada **${cfg.periodo_dias} días**.`,
      mutated: true
    };
  }

  if (name === 'enviar_reporte_metas') {
    const allowed = ['master', 'direccion_general', 'director_comercial'].includes(user.rol);
    if (!allowed) {
      return { reply: 'Solo Dirección General o el Director Comercial pueden disparar el reporte de metas.', mutated: false };
    }
    await dispatchDesignerGoalsReport({ isManual: true, saveHistory: false });
    return {
      reply: 'Listo, envié el reporte de metas de diseñadores por Push y WhatsApp al Director Comercial.',
      mutated: false
    };
  }

  if (name === 'crear_pendiente') {
    const titulo = String(args.titulo || '').trim();
    if (!titulo) {
      return { reply: 'Necesito saber qué tarea quieres anotar en tus pendientes.', mutated: false };
    }
    const fechaLimiteIso = parseCaracasDeadline(args.fecha_limite, args.dias_limite ?? null);
    const isAdminUser = ['master', 'direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'].includes(user.rol);

    let respProfile = null;
    if (isAdminUser && (args.responsable_id || args.responsable_nombre)) {
      const normResp = normalizeMatch(args.responsable_nombre || args.responsable_id);
      if (normResp && !['yo', 'mi', 'self', 'propio'].includes(normResp)) {
        respProfile = findProfileInSnapshot(snapshot.profiles, args.responsable_id, args.responsable_nombre);
        if (!respProfile) {
          return {
            reply: `No encontré a "${args.responsable_nombre || args.responsable_id}" en el equipo activo para asignarle ese pendiente.`,
            mutated: false
          };
        }
      }
    }

    const levTarget = (args.levantamiento_id || args.levantamiento_cliente)
      ? findLevantamientoInSnapshot(snapshot.levantamientos, args.levantamiento_id, args.levantamiento_cliente)
      : null;

    const levLabel = levTarget
      ? [levTarget.cliente_empresa, levTarget.tipo_trabajo].filter(Boolean).join(' · ')
      : '';

    const { data: created, error } = await supabase
      .from('pendientes')
      .insert([
        {
          user_id: user.id,
          responsable_id: respProfile ? respProfile.id : user.id,
          responsable_nombre: respProfile ? (respProfile.nombre || respProfile.email || '') : (user.nombre || ''),
          creado_por_nombre: user.nombre || '',
          titulo,
          descripcion: String(args.descripcion || '').trim(),
          fecha_limite: fechaLimiteIso,
          levantamiento_id: levTarget ? String(levTarget.id) : null,
          levantamiento_label: levLabel,
          imagenes: [],
          completado: false
        }
      ])
      .select('id, titulo, fecha_limite, responsable_id, responsable_nombre, levantamiento_label')
      .single();

    if (error) throw error;

    await writeAudit(user, 'Creó Pendiente (Dinamo)', {
      pendiente_id: created.id,
      titulo: created.titulo,
      responsable: created.responsable_nombre
    });

    const limiteTxt = created.fecha_limite
      ? ` con límite ${new Date(created.fecha_limite).toLocaleDateString('es-VE', { day: '2-digit', month: 'short', timeZone: 'America/Caracas' })}`
      : '';
    const respTxt = respProfile && respProfile.id !== user.id
      ? ` asignado a **${respProfile.nombre}**`
      : '';
    const levTxt = created.levantamiento_label ? ` vinculado a **${created.levantamiento_label}**` : '';
    return {
      reply: `Listo, anoté el pendiente: **${created.titulo}**${respTxt}${levTxt}${limiteTxt}.`,
      mutated: true
    };
  }

  if (name === 'completar_pendiente') {
    const target = findPendienteInSnapshot(snapshot.pendientes, args.pendiente_id, args.titulo);
    if (!target) {
      return { reply: 'No encontré esa tarea en tus pendientes.', mutated: false };
    }
    const done = args.completado !== false;
    const { error } = await supabase
      .from('pendientes')
      .update({
        completado: done,
        completado_at: done ? new Date().toISOString() : null,
        updated_at: new Date().toISOString()
      })
      .eq('id', target.id);

    if (error) throw error;
    await writeAudit(user, done ? 'Completó Pendiente (Dinamo)' : 'Reabrió Pendiente (Dinamo)', {
      pendiente_id: target.id,
      titulo: target.titulo
    });
    return {
      reply: done
        ? `Listo, marqué como completado: **${target.titulo}**.`
        : `Listo, reabrí el pendiente: **${target.titulo}**.`,
      mutated: true
    };
  }

  if (name === 'editar_pendiente') {
    const target = findPendienteInSnapshot(snapshot.pendientes, args.pendiente_id, args.titulo_actual || args.titulo);
    if (!target) {
      return { reply: 'No encontré ese pendiente para editarlo.', mutated: false };
    }
    if (String(target.user_id) !== String(user.id)) {
      return {
        reply: `No puedes editar **${target.titulo}** porque te fue asignado por otra persona; solo puedes marcarlo como completado.`,
        mutated: false
      };
    }

    const updates = { updated_at: new Date().toISOString() };
    if (args.titulo && String(args.titulo).trim()) updates.titulo = String(args.titulo).trim();
    if (args.descripcion !== undefined && args.descripcion !== null) {
      updates.descripcion = String(args.descripcion).trim();
    }
    if (args.fecha_limite !== undefined && args.fecha_limite !== null) {
      updates.fecha_limite = args.fecha_limite === 'null' ? null : parseCaracasDeadline(args.fecha_limite, null);
    } else if (args.dias_limite !== undefined && args.dias_limite !== null) {
      updates.fecha_limite = parseCaracasDeadline(null, args.dias_limite);
    }

    const isAdminUser = ['master', 'direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'].includes(user.rol);
    if (isAdminUser && (args.responsable_id || args.responsable_nombre)) {
      const normResp = normalizeMatch(args.responsable_nombre || args.responsable_id);
      if (['yo', 'mi', 'self', 'propio'].includes(normResp)) {
        updates.responsable_id = user.id;
        updates.responsable_nombre = user.nombre || '';
      } else {
        const respProfile = findProfileInSnapshot(snapshot.profiles, args.responsable_id, args.responsable_nombre);
        if (!respProfile) {
          return {
            reply: `No encontré a "${args.responsable_nombre || args.responsable_id}" en el equipo activo.`,
            mutated: false
          };
        }
        updates.responsable_id = respProfile.id;
        updates.responsable_nombre = respProfile.nombre || respProfile.email || '';
      }
    }

    if (args.levantamiento_id === 'null') {
      updates.levantamiento_id = null;
      updates.levantamiento_label = '';
    } else if (args.levantamiento_id || args.levantamiento_cliente) {
      const levTarget = findLevantamientoInSnapshot(snapshot.levantamientos, args.levantamiento_id, args.levantamiento_cliente);
      if (levTarget) {
        updates.levantamiento_id = String(levTarget.id);
        updates.levantamiento_label = [levTarget.cliente_empresa, levTarget.tipo_trabajo].filter(Boolean).join(' · ');
      }
    }

    const { error } = await supabase
      .from('pendientes')
      .update(updates)
      .eq('id', target.id)
      .eq('user_id', user.id);

    if (error) throw error;
    await writeAudit(user, 'Editó Pendiente (Dinamo)', {
      pendiente_id: target.id,
      titulo: updates.titulo || target.titulo
    });
    return {
      reply: `Listo, actualicé el pendiente **${updates.titulo || target.titulo}**.`,
      mutated: true
    };
  }

  if (name === 'eliminar_pendiente') {
    const target = findPendienteInSnapshot(snapshot.pendientes, args.pendiente_id, args.titulo);
    if (!target) {
      return { reply: 'No encontré ese pendiente para eliminarlo.', mutated: false };
    }
    if (String(target.user_id) !== String(user.id)) {
      return {
        reply: `No puedes eliminar **${target.titulo}** porque te fue asignado por otra persona; solo puedes marcarlo como completado.`,
        mutated: false
      };
    }

    if (Array.isArray(target.imagenes) && target.imagenes.length > 0) {
      await destroyCloudinaryItems(target.imagenes).catch(() => {});
    }

    const { error } = await supabase
      .from('pendientes')
      .delete()
      .eq('id', target.id)
      .eq('user_id', user.id);

    if (error) throw error;
    await writeAudit(user, 'Eliminó Pendiente (Dinamo)', {
      pendiente_id: target.id,
      titulo: target.titulo
    });
    return {
      reply: `Listo, eliminé el pendiente: **${target.titulo}**.`,
      mutated: true
    };
  }

  return { reply: 'No reconocí esa acción.', mutated: false };
}

function normalizeToolCall(rawTool) {
  if (!rawTool || typeof rawTool !== 'object') return null;
  if (rawTool.name) {
    return {
      name: String(rawTool.name).trim(),
      args: rawTool.args || rawTool.arguments || rawTool.params || {}
    };
  }
  if (rawTool.tool && typeof rawTool.tool === 'string') {
    return {
      name: rawTool.tool.trim(),
      args: rawTool.args || rawTool.arguments || rawTool.params || {}
    };
  }
  const keys = Object.keys(rawTool);
  if (keys.length === 1 && rawTool[keys[0]] && typeof rawTool[keys[0]] === 'object') {
    return { name: keys[0].trim(), args: rawTool[keys[0]] };
  }
  return null;
}

export async function processDinamoMessage({ user, message, reset = false }) {
  console.log(`[DINAMO] Nueva orden de ${user.nombre || user.email}: "${message}"`);
  if (reset) sessions.delete(user.id);

  const entry = sessions.get(user.id) || { history: [], updatedAt: Date.now() };
  const snapshot = await buildLiveSnapshot(user);
  const systemInstruction = buildSystemInstruction(user, snapshot);

  const { text: raw, model } = await callModelCascade({
    systemInstruction,
    history: entry.history,
    userMessage: message
  });

  const parsed = safeParseJson(raw, { reply: raw, tools: [] });

  let toolList = [];
  if (Array.isArray(parsed?.tools)) {
    toolList = parsed.tools.map(normalizeToolCall).filter(Boolean);
  } else if (parsed?.tool) {
    const single = normalizeToolCall(parsed.tool);
    if (single) toolList = [single];
  }

  let finalReply = parsed?.reply || '';
  let mutated = false;

  if (toolList.length > 0) {
    const results = [];
    for (const t of toolList) {
      const res = await executeTool(t, user, snapshot);
      results.push(res);
      if (res.mutated) mutated = true;
    }

    const allCreatedPropuestas = results.every((r) => r.createdPropuesta);
    if (allCreatedPropuestas && results.length > 1) {
      finalReply = `Listo, creé ${results.length} propuestas separadas: ${results.map((r) => r.reply).join(' · ')}.`;
    } else if (allCreatedPropuestas && results.length === 1) {
      finalReply = `Listo, creé la propuesta ${results[0].reply}.`;
    } else {
      finalReply = results.map((r) => r.reply).join(' ');
    }
  }

  if (!finalReply) {
    finalReply = 'Listo, pero no recibí una respuesta clara. ¿Puedes repetirlo?';
  }

  const nextHistory = [
    ...entry.history,
    { role: 'user', content: message },
    { role: 'assistant', content: finalReply }
  ].slice(-MAX_HISTORY);

  sessions.set(user.id, { history: nextHistory, updatedAt: Date.now() });

  return { reply: finalReply, model, mutated };
}
