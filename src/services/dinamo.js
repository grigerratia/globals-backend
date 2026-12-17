import { GoogleGenerativeAI } from '@google/generative-ai';
import { env } from '../config/env.js';
import { supabase } from '../config/supabase.js';
import {
  safeParseJson,
  pickHealthyCascade,
  markModelFailure,
  markModelSuccess,
  getNextHealthyGeminiKeyIndex,
  markGeminiKeyFailure,
  markGeminiKeySuccess
} from './ai.js';
import {
  computeDesignerGoalsProgress,
  updateDesignerGoalsConfig,
  dispatchDesignerGoalsReport
} from './designerGoals.js';
import { destroyCloudinaryItems } from '../routes/media.routes.js';
import {
  getSystemConfig,
  getGeminiLowThinkingConfig,
  isThinkingConfigError
} from './systemConfig.js';

const sessions = new Map();
const SESSION_TTL_MS = 20 * 60 * 1000;
const MAX_HISTORY = 10;

const PROJECT_TOOLS_MASTER_ONLY = new Set([
  'mover_proyecto',
  'crear_proyecto',
  'editar_proyecto',
  'agregar_comentario',
  'agregar_material',
  'marcar_material_comprado',
  'actualizar_hito',
  'levantamiento_a_proyecto',
  'lead_a_proyecto'
]);

const CLOSED_PROJECT_STATES = new Set([
  'entregado y cerrado',
  'pagado y cerrado',
  'entregado',
  'cerrado'
]);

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

  const daysToNextMonday = 8 - isoDow;
  const nextWeekWed = getCaracasDateString(daysToNextMonday + 2);
  const twoWeeksWed = getCaracasDateString(daysToNextMonday + 9);
  const threeWeeksWed = getCaracasDateString(daysToNextMonday + 16);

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
      return new Date(`${getCaracasDateString(0)}T17:00:00-04:00`).toISOString();
    }
    if (norm === 'manana') {
      return new Date(`${getCaracasDateString(1)}T17:00:00-04:00`).toISOString();
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      return new Date(`${clean}T17:00:00-04:00`).toISOString();
    }
    const localMatch = clean.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/);
    if (localMatch) {
      const timePart = localMatch[2].length === 5 ? `${localMatch[2]}:00` : localMatch[2];
      return new Date(`${localMatch[1]}T${timePart}-04:00`).toISOString();
    }
    const d = new Date(clean);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (fallbackDays !== null && fallbackDays !== undefined) {
    const days = parseInt(fallbackDays, 10);
    if (!Number.isNaN(days) && days >= 0) {
      return new Date(`${getCaracasDateString(days)}T17:00:00-04:00`).toISOString();
    }
  }
  return null;
}

function formatShortCaracasDateTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('es-VE', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'America/Caracas'
    });
  } catch {
    return '';
  }
}

function parseDateOnly(value) {
  if (value === null || value === 'null' || value === '') return null;
  const clean = String(value || '').trim();
  if (!clean) return null;
  const norm = normalizeMatch(clean);
  if (norm === 'hoy') return getCaracasDateString(0);
  if (norm === 'manana') return getCaracasDateString(1);
  if (/^\d{4}-\d{2}-\d{2}/.test(clean)) return clean.slice(0, 10);
  const d = new Date(clean);
  if (!Number.isNaN(d.getTime())) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Caracas',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  }
  return null;
}

function phoneticFoldEs(str) {
  return normalizeMatch(str)
    .replace(/qu(?=[ei])/g, 'k')
    .replace(/c(?=[aou])/g, 'k')
    .replace(/c(?=[ei])/g, 's')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/ll/g, 'y')
    .replace(/h/g, '');
}

function findProfileInSnapshot(profiles = [], idArg = null, nameArg = null) {
  if (idArg) {
    const byId = profiles.find((p) => String(p.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(nameArg || idArg);
  if (!needle) return null;

  const exactOrSub =
    profiles.find((p) => normalizeMatch(p.nombre) === needle) ||
    profiles.find((p) => normalizeMatch(p.nombre).includes(needle)) ||
    profiles.find((p) => normalizeMatch(p.email).includes(needle));
  if (exactOrSub) return exactOrSub;

  const needleTokens = needle.split(/\s+/).filter((t) => t.length >= 2);
  if (needleTokens.length > 0) {
    const byTokens = profiles.find((p) => {
      const pTokens = normalizeMatch(p.nombre).split(/\s+/);
      return needleTokens.every((nt) => pTokens.some((pt) => pt.startsWith(nt)));
    });
    if (byTokens) return byTokens;
  }

  // Fallback fonético en español (ej. "Cristian" -> "Kristian", "Vazquez" -> "Vasquez")
  const foldedNeedle = phoneticFoldEs(needle);
  if (foldedNeedle.length >= 3) {
    const byPhonetic =
      profiles.find((p) => phoneticFoldEs(p.nombre) === foldedNeedle) ||
      profiles.find((p) => phoneticFoldEs(p.nombre).includes(foldedNeedle));
    if (byPhonetic) return byPhonetic;
  }

  return null;
}

function isMissingFechaLimiteColError(err) {
  return Boolean(err) && (err.code === '42703' || err.code === 'PGRST204' || /fecha_limite/i.test(err.message || ''));
}

function stripFechaLimiteWithNoteFallback(row) {
  const copy = { ...row };
  const fl = copy.fecha_limite;
  delete copy.fecha_limite;
  if (fl) {
    const limTxt = new Date(fl).toLocaleDateString('es-VE', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'America/Caracas'
    });
    const baseNotas = String(copy.notas || '').trim();
    if (!baseNotas.includes(limTxt)) {
      copy.notas = [baseNotas, `Fecha límite: ${limTxt}`].filter(Boolean).join('\n');
    }
  }
  return copy;
}

const MAX_SESSIONS = 100;
const STOP_WORDS_ES = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas',
  'de', 'del', 'al', 'para', 'por', 'con', 'sin', 'en',
  'que', 'este', 'esta', 'ese', 'esa', 'esto', 'eso',
  'sobre', 'hacia', 'desde', 'como', 'todo', 'muy', 'mas'
]);

function findBestByTokens(list = [], queryArg = null, getHaystack) {
  const normQ = normalizeMatch(queryArg);
  if (!normQ || !Array.isArray(list) || list.length === 0) return null;

  const rawTokens = normQ
    .split(/[\s,.;:!?()\-_/]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS_ES.has(t));
  if (rawTokens.length === 0) return null;

  let bestItem = null;
  let bestScore = 0;
  let secondScore = 0;

  for (const item of list) {
    const rawHay = normalizeMatch(getHaystack(item));
    if (!rawHay) continue;
    const foldedHay = phoneticFoldEs(rawHay);

    let hits = 0;
    for (const tok of rawTokens) {
      const fTok = phoneticFoldEs(tok);
      if (rawHay.includes(tok) || (fTok.length >= 3 && foldedHay.includes(fTok))) {
        hits++;
      }
    }

    if (hits > bestScore) {
      secondScore = bestScore;
      bestScore = hits;
      bestItem = item;
    } else if (hits > secondScore) {
      secondScore = hits;
    }
  }

  const ratio = bestScore / rawTokens.length;
  if (bestItem && bestScore >= 1 && ratio >= 0.5 && bestScore > secondScore) {
    return bestItem;
  }
  return null;
}

function findProyectoInSnapshot(proyectos = [], idArg = null, queryArg = null) {
  if (idArg) {
    const byId = proyectos.find((p) => String(p.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(queryArg || idArg);
  if (!needle) return null;
  return (
    proyectos.find((p) => normalizeMatch(p.titulo) === needle) ||
    proyectos.find((p) => normalizeMatch(p.titulo).includes(needle)) ||
    proyectos.find((p) => normalizeMatch(`${p.titulo} ${p.empresa} ${p.contacto}`).includes(needle)) ||
    proyectos.find((p) => needle.includes(normalizeMatch(p.titulo)) && normalizeMatch(p.titulo).length >= 4) ||
    findBestByTokens(proyectos, queryArg || idArg, (p) => `${p.titulo} ${p.empresa} ${p.contacto}`) ||
    null
  );
}

function findPropuestaInSnapshot(propuestas = [], idArg = null, queryArg = null) {
  if (idArg) {
    const byId = propuestas.find((p) => String(p.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(queryArg || idArg);
  if (!needle) return null;
  return (
    propuestas.find((p) => normalizeMatch(p.titulo) === needle) ||
    propuestas.find((p) => normalizeMatch(`${p.titulo} ${p.empresa}`).includes(needle)) ||
    propuestas.find((p) => normalizeMatch(`${p.titulo} ${p.empresa} ${p.contacto || ''} ${p.ubicacion || ''}`).includes(needle)) ||
    findBestByTokens(propuestas, queryArg || idArg, (p) => `${p.titulo} ${p.empresa} ${p.contacto || ''} ${p.ubicacion || ''}`) ||
    null
  );
}

function findLevantamientoInSnapshot(levantamientos = [], idArg = null, queryArg = null) {
  if (idArg) {
    const byId = levantamientos.find((l) => String(l.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(queryArg || idArg);
  if (!needle) return null;
  return (
    levantamientos.find((l) =>
      normalizeMatch(`${l.empresa || l.cliente_empresa || ''} ${l.trabajo || l.tipo_trabajo || ''} ${l.ubicacion || ''}`).includes(needle)
    ) ||
    findBestByTokens(
      levantamientos,
      queryArg || idArg,
      (l) => `${l.empresa || l.cliente_empresa || ''} ${l.trabajo || l.tipo_trabajo || ''} ${l.ubicacion || ''} ${l.contacto || ''}`
    ) ||
    null
  );
}

function findLeadInSnapshot(leads = [], idArg = null, queryArg = null) {
  if (idArg) {
    const byId = leads.find((l) => String(l.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(queryArg || idArg);
  if (!needle) return null;
  return (
    leads.find((l) =>
      normalizeMatch(`${l.titulo || ''} ${l.empresa || ''} ${l.contacto || ''} ${l.telefono || ''}`).includes(needle)
    ) ||
    findBestByTokens(leads, queryArg || idArg, (l) => `${l.titulo || ''} ${l.empresa || ''} ${l.contacto || ''} ${l.telefono || ''}`) ||
    null
  );
}

function findPendienteInSnapshot(pendientes = [], idArg = null, titleArg = null) {
  if (idArg) {
    const byId = pendientes.find((t) => String(t.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(titleArg || idArg);
  if (!needle) return null;
  return (
    pendientes.find((t) => normalizeMatch(t.titulo) === needle) ||
    pendientes.find((t) => normalizeMatch(t.titulo).includes(needle)) ||
    pendientes.find((t) => needle.includes(normalizeMatch(t.titulo)) && normalizeMatch(t.titulo).length >= 4) ||
    findBestByTokens(pendientes, titleArg || idArg, (t) => `${t.titulo || ''} ${t.responsable_nombre || ''} ${t.descripcion || ''}`) ||
    null
  );
}

function findCompraGeneralInSnapshot(compras = [], idArg = null, nameArg = null) {
  if (idArg) {
    const byId = compras.find((c) => String(c.id) === String(idArg).trim());
    if (byId) return byId;
  }
  const needle = normalizeMatch(nameArg || idArg);
  if (!needle) return null;
  return (
    compras.find((c) => normalizeMatch(c.nombre) === needle) ||
    compras.find((c) => normalizeMatch(c.nombre).includes(needle)) ||
    findBestByTokens(compras, nameArg || idArg, (c) => c.nombre || '') ||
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

function buildDefaultLeaders(profiles = []) {
  return profiles
    .filter((p) => ['director_comercial', 'gerente_operaciones', 'asistente_operaciones'].includes(p.rol))
    .map((l) => ({
      id: l.id,
      user_id: l.id,
      nombre: l.nombre,
      rol: l.cargo,
      email: l.email
    }));
}

async function buildLiveSnapshot(user) {
  const t0 = Date.now();
  const isMasterUser = String(user?.rol || '').toLowerCase() === 'master';
  const [colsRes, proysRes, propsRes, profsRes, levsRes, leadsRes, comprasRes, pendRes, goalsProgress] =
    await Promise.all([
      isMasterUser
        ? supabase.from('columnas').select('nombre, orden').order('orden', { ascending: true })
        : Promise.resolve({ data: [], error: null }),
      isMasterUser
        ? supabase
            .from('proyectos')
            .select(
              'id, titulo, cliente_empresa, cliente_nombre, cliente_telefono, estado, fecha_creacion, fecha_entrega, fecha_instalacion, fecha_ultima_actualizacion, materiales, encargados, levantamiento_fecha, presupuesto_aprobado, diseno_aprobado_cliente, materiales_comprados, instalado, pagado_completo'
            )
            .not('estado', 'in', '("Cancelado_Oculto","Archivado")')
            .order('fecha_ultima_actualizacion', { ascending: false })
            .limit(100)
        : Promise.resolve({ data: [], error: null }),
      supabase
        .from('propuestas_diseno')
        .select('id, titulo, cliente_empresa, cliente_contacto, cliente_telefono, ubicacion, descripcion, estado, prioridad, fecha_limite, disenador_id, creado_por, hoja_levantamiento, created_at')
        .not('estado', 'in', '("convertido_proyecto","rechazado_cliente")')
        .order('created_at', { ascending: false })
        .limit(45),
      supabase
        .from('profiles')
        .select('id, nombre, email, telefono, rol, cargo')
        .eq('activo', true)
        .neq('rol', 'pendiente'),
      supabase
        .from('levantamientos')
        .select('*')
        .neq('estado', 'archivado')
        .order('created_at', { ascending: false })
        .limit(40),
      supabase
        .from('leads')
        .select('id, titulo, cliente_empresa, cliente_nombre, cliente_telefono, notas, fuente, estado, levantamiento_id, pendiente_id, proyecto_id, created_at')
        .order('created_at', { ascending: false })
        .limit(35),
      supabase
        .from('compras_generales')
        .select('id, nombre, comprado, created_at')
        .eq('comprado', false)
        .order('created_at', { ascending: false })
        .limit(35),
      user?.id
        ? supabase
            .from('pendientes')
            .select('id, user_id, responsable_id, responsable_nombre, creado_por_nombre, titulo, descripcion, fecha_limite, levantamiento_id, levantamiento_label, imagenes, completado')
            .or(`user_id.eq.${user.id},responsable_id.eq.${user.id}`)
            .order('completado', { ascending: true })
            .order('fecha_limite', { ascending: true, nullsFirst: false })
            .limit(45)
        : Promise.resolve({ data: [], error: null }),
      computeDesignerGoalsProgress().catch(() => null)
    ]);

  // Loguear explícitamente cualquier error de consulta para que nunca vuelva a pasar silencioso
  if (colsRes.error) console.error('[DINAMO SNAPSHOT] columnas error:', colsRes.error.message);
  if (proysRes.error) console.error('[DINAMO SNAPSHOT] proyectos error:', proysRes.error.message);
  if (propsRes.error) console.error('[DINAMO SNAPSHOT] propuestas error:', propsRes.error.message);
  if (profsRes.error) console.error('[DINAMO SNAPSHOT] profiles error:', profsRes.error.message);
  if (levsRes.error) console.error('[DINAMO SNAPSHOT] levantamientos error:', levsRes.error.message);
  if (leadsRes.error) console.error('[DINAMO SNAPSHOT] leads error:', leadsRes.error.message);
  if (comprasRes.error) console.warn('[DINAMO SNAPSHOT] compras_generales:', comprasRes.error.message);
  if (pendRes?.error) console.warn('[DINAMO SNAPSHOT] pendientes:', pendRes.error.message);

  const customCols = (colsRes.data || [])
    .map((c) => c.nombre)
    .filter((n) => {
      const low = String(n || '').trim().toLowerCase();
      return low && !['sin asignar', 'archivado', 'cancelado', 'cancelado_oculto'].includes(low);
    });
  const columnas = ['Sin Asignar', ...customCols];
  const profiles = profsRes.data || [];
  const profMap = new Map(profiles.map((p) => [p.id, p]));
  const emailToId = new Map(profiles.filter((p) => p.email).map((p) => [p.email.toLowerCase(), p.id]));
  const now = Date.now();
  const todayStr = getCaracasDateString(0);

  const proyCarga = {};
  const proyectos = (proysRes.data || []).map((p) => {
    const refDate = p.fecha_ultima_actualizacion || p.fecha_creacion;
    const dias = refDate ? Math.max(0, Math.floor((now - new Date(refDate).getTime()) / 86400000)) : 0;

    const estLow = String(p.estado || '').toLowerCase().trim();
    const esCerrado = CLOSED_PROJECT_STATES.has(estLow);
    const esCancelado = estLow.includes('cancelado');
    const activo = !esCerrado && !esCancelado && estLow !== 'archivado';

    if (activo) {
      const disList = (Array.isArray(p.encargados) ? p.encargados : []).filter(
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

    const entregaStr = p.fecha_entrega ? String(p.fecha_entrega).slice(0, 10) : null;
    const vencido = Boolean(activo && entregaStr && entregaStr < todayStr);
    const matsPend = (Array.isArray(p.materiales) ? p.materiales : [])
      .filter((m) => m && !m.comprado)
      .map((m) => (m.cantidad ? `${m.nombre} (${m.cantidad})` : m.nombre));

    return {
      id: p.id,
      titulo: p.titulo,
      empresa: p.cliente_empresa || '',
      contacto: p.cliente_nombre || '',
      estado: p.estado,
      activo,
      dias_sin_mov: dias,
      entrega: entregaStr,
      vencido,
      instalacion: p.fecha_instalacion ? String(p.fecha_instalacion).slice(0, 10) : null,
      mat_pend: matsPend.length,
      materiales_por_comprar: matsPend.slice(0, 8),
      presupuesto_aprobado: Boolean(p.presupuesto_aprobado),
      pagado: Boolean(p.pagado_completo),
      instalado: Boolean(p.instalado)
    };
  });

  const propCarga = {};
  const propuestas = (propsRes.data || []).map((pr) => {
    if (pr.disenador_id && ['por_asignar', 'en_diseno', 'cambios_solicitados', 'en_revision'].includes(pr.estado)) {
      propCarga[pr.disenador_id] = (propCarga[pr.disenador_id] || 0) + 1;
    }
    const limiteStr = pr.fecha_limite ? String(pr.fecha_limite).slice(0, 10) : null;
    const vencida = Boolean(
      limiteStr &&
        !['aprobado_interno', 'presentado_cliente'].includes(pr.estado) &&
        new Date(pr.fecha_limite).getTime() < now
    );
    const hoja = pr.hoja_levantamiento && typeof pr.hoja_levantamiento === 'object' ? pr.hoja_levantamiento : {};
    return {
      id: pr.id,
      titulo: pr.titulo,
      empresa: pr.cliente_empresa,
      contacto: pr.cliente_contacto || '',
      telefono: pr.cliente_telefono || '',
      ubicacion: pr.ubicacion || '',
      descripcion: String(pr.descripcion || '').slice(0, 220),
      medidas: hoja.medidas || '',
      materiales_sugeridos: hoja.materiales_sugeridos || '',
      estado: pr.estado,
      por_aprobar: pr.estado === 'en_revision',
      prioridad: pr.prioridad,
      limite: pr.fecha_limite,
      vencida,
      disenador: pr.disenador_id ? profMap.get(pr.disenador_id)?.nombre || 'Asignado' : 'Sin asignar'
    };
  });

  const disenadores = profiles
    .filter((p) => p.rol === 'disenador' || p.rol === 'lider_creativo' || /diseñ|disen|creativo/i.test(p.cargo || ''))
    .map((d) => {
      const carga_propuestas = propCarga[d.id] || 0;
      const carga_proyectos = isMasterUser ? (proyCarga[d.id] || 0) : 0;
      return {
        id: d.id,
        nombre: d.nombre,
        carga_propuestas,
        ...(isMasterUser ? { carga_proyectos } : {}),
        carga_total: carga_propuestas + carga_proyectos
      };
    })
    .sort((a, b) => a.carga_total - b.carga_total);

  const levantamientos = (levsRes.error ? [] : levsRes.data || []).map((lv) => {
    const fotosCount = Array.isArray(lv.fotos) ? lv.fotos.length : 0;
    const porLlenar = !String(lv.medidas || '').trim() && fotosCount === 0;
    return {
      id: lv.id,
      empresa: lv.cliente_empresa,
      cliente_empresa: lv.cliente_empresa,
      contacto: lv.cliente_nombre || '',
      telefono: lv.cliente_telefono || '',
      trabajo: lv.tipo_trabajo || '',
      tipo_trabajo: lv.tipo_trabajo || '',
      medidas: lv.medidas || '',
      ubicacion: lv.ubicacion || '',
      materiales_sugeridos: lv.materiales_sugeridos || '',
      notas: String(lv.notas || '').slice(0, 220),
      fotos_count: fotosCount,
      por_llenar: porLlenar,
      responsable: lv.responsable_nombre || '',
      fecha_limite: lv.fecha_limite || null,
      fecha: lv.created_at ? String(lv.created_at).slice(0, 10) : null,
      estado: !isMasterUser && lv.estado === 'en_proyecto' ? 'pendiente' : lv.estado,
      ...(isMasterUser ? { proyecto_id: lv.proyecto_id || null } : {}),
      propuesta_id: lv.propuesta_id || null
    };
  });

  const leads = (leadsRes.error ? [] : leadsRes.data || []).map((l) => ({
    id: l.id,
    titulo: l.titulo,
    empresa: l.cliente_empresa || '',
    contacto: l.cliente_nombre || '',
    telefono: l.cliente_telefono || '',
    notas: String(l.notas || '').slice(0, 220),
    estado: l.estado || 'nuevo',
    fuente: l.fuente || 'whatsapp',
    tiene_levantamiento: Boolean(l.levantamiento_id),
    tiene_pendiente: Boolean(l.pendiente_id),
    ...(isMasterUser ? { tiene_trabajo: Boolean(l.proyecto_id) } : {}),
    fecha: l.created_at ? String(l.created_at).slice(0, 10) : null
  }));

  const compras_generales = (comprasRes.error ? [] : comprasRes.data || []).map((c) => ({
    id: c.id,
    nombre: c.nombre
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

  const resumen = {
    ...(isMasterUser
      ? {
          trabajos_activos: proyectos.filter((p) => p.activo).length,
          trabajos_vencidos: proyectos.filter((p) => p.vencido).length,
          trabajos_sin_mov_mas_3d: proyectos.filter((p) => p.activo && p.dias_sin_mov > 3).length,
          trabajos_por_cobrar: proyectos.filter((p) => !p.pagado && (p.presupuesto_aprobado || !p.activo || p.instalado)).length
        }
      : {}),
    leads_sin_contactar: leads.filter((l) => l.estado !== 'contactado').length,
    disenos_activos: propuestas.filter((pr) => ['por_asignar', 'en_diseno', 'cambios_solicitados', 'en_revision'].includes(pr.estado)).length,
    disenos_por_aprobar: propuestas.filter((pr) => pr.por_aprobar).length,
    disenos_vencidos: propuestas.filter((pr) => pr.vencida).length,
    levantamientos_totales: levantamientos.length,
    levantamientos_por_llenar: levantamientos.filter((lv) => lv.por_llenar).length,
    compras_generales_pendientes: compras_generales.length,
    pendientes_activos: pendientes.filter((t) => !t.completado).length,
    pendientes_vencidos: pendientes.filter((t) => !t.completado && t.fecha_limite && new Date(t.fecha_limite).getTime() < now).length
  };

  console.log(
    `[DINAMO] Snapshot listo en ${Date.now() - t0}ms (${proyectos.length} proy [${resumen.trabajos_activos} act], ${propuestas.length} prop, ${leads.length} leads, ${levantamientos.length} lev, ${compras_generales.length} compras, ${pendientes.length} pend)`
  );
  return {
    columnas,
    proyectos,
    propuestas,
    leads,
    levantamientos,
    compras_generales,
    pendientes,
    metas_diseno,
    disenadores,
    profiles,
    resumen
  };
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
    cargo: p.cargo || p.rol,
    telefono: p.telefono || ''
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
  const isMasterUser = String(user?.rol || '').toLowerCase() === 'master';
  const levantamientosPrompt = (snapshot.levantamientos || []).map((lv) => ({
    id: lv.id,
    empresa: lv.empresa,
    contacto: lv.contacto,
    telefono: lv.telefono,
    trabajo: lv.trabajo,
    medidas: lv.medidas,
    ubicacion: lv.ubicacion,
    materiales_sugeridos: lv.materiales_sugeridos,
    notas: lv.notas,
    fotos_count: lv.fotos_count,
    por_llenar: lv.por_llenar,
    responsable: lv.responsable,
    fecha_limite: lv.fecha_limite || null,
    estado: lv.estado
  }));

  const resumenPrompt = snapshot.resumen;

  const modulesDesc = isMasterUser
    ? `- Distingue siempre entre:
  * "Trabajos / Proyectos" (arreglo Proyectos; los activos tienen activo: true; los vencidos tienen vencido: true o dias_sin_mov > 3).
  * "Pendientes / Tareas" (arreglo Mis Pendientes; tareas personales o asignadas).
  * "Leads" (solicitudes de clientes por WhatsApp o manuales).
  * "Diseños / Propuestas" (arreglo Propuestas).
  * "Compras" (materiales_por_comprar dentro de Proyectos + Compras Generales Global's).
- Si preguntan por "proyectos pendientes", "trabajos pendientes" o "trabajos activos", responde con los elementos del arreglo Proyectos que tienen activo: true (nunca digas que no hay si Proyectos tiene datos).
- Si preguntan por proyectos atrasados o pasados de tiempo, menciona tanto los que tienen vencido: true (fecha_entrega vencida) como los activos con más días sin movimiento (dias_sin_mov > 3).`
    : `- Distingue siempre entre:
  * "Pendientes / Tareas" (arreglo Mis Pendientes; tareas personales o asignadas).
  * "Leads" (solicitudes de clientes por WhatsApp o manuales).
  * "Diseños / Propuestas" (arreglo Propuestas).
  * "Levantamientos" (arreglo Levantamientos).
  * "Compras" (Compras Generales Global's).
- MODO TRABAJOS (REGLA ESTRICTA): El módulo de Trabajos / Proyectos está DESHABILITADO para este usuario (solo existe para Masterusuario). NO crearás, editarás ni moverás ningún trabajo ni proyecto bajo ninguna circunstancia. Si pide algo sobre un trabajo o proyecto, aclárale brevemente que ese módulo no está activo y ofrécele registrarlo como Pendiente, Levantamiento o Propuesta de Diseño.`;

  const commonAdminTools = `
- "agregar_compra_general": { "nombre": "string" }
- "marcar_compra_general_comprada": { "compra_id": "uuid"|null, "nombre": string|null }
- "eliminar_compra_general": { "compra_id": "uuid"|null, "nombre": string|null }
- "crear_propuesta": { "cliente_empresa": "string", "titulo": "string", "descripcion": "string", "cliente_contacto": string|null, "cliente_telefono": string|null, "ubicacion": string|null, "medidas": string|null, "materiales_sugeridos": string|null, "disenador_id": "uuid"|null, "disenador_nombre": string|null, "prioridad": "normal"|"alta"|"urgente", "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null }
  * Para asignar diseñador usa su id de Diseñadores en disenador_id y/o su nombre en disenador_nombre (si piden "el más libre", elige el de menor carga_total).
  * Para la fecha usa el CALENDARIO EXACTO (YYYY-MM-DD o YYYY-MM-DDTHH:mm si indican hora). Si dicen "urgente" sin fecha, envía prioridad: "urgente", fecha_limite: null, dias_limite: null. Si no mencionan ni fecha ni urgencia, envía fecha_limite: null y dias_limite: 2.
- "editar_propuesta": { "propuesta_id": "uuid"|null, "titulo_actual": string|null, "titulo": string|null, "cliente_empresa": string|null, "cliente_contacto": string|null, "cliente_telefono": string|null, "ubicacion": string|null, "descripcion": string|null, "medidas": string|null, "materiales_sugeridos": string|null, "prioridad": "baja"|"normal"|"alta"|"urgente"|null, "estado": "en_diseno"|"presentado_cliente"|"rechazado_cliente"|null, "disenador_id": "uuid"|"null"|null, "disenador_nombre": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|"null"|null }
- "revisar_propuesta": { "propuesta_id": "uuid"|null, "titulo": string|null, "decision": "aprobado"|"cambios_solicitados", "comentario": string|null }
- "comentar_propuesta": { "propuesta_id": "uuid"|null, "titulo": string|null, "texto": "string" }
- "eliminar_propuesta": { "propuesta_id": "uuid"|null, "titulo": string|null }
- "crear_levantamiento": { "cliente_empresa": "string", "tipo_trabajo": string|null, "medidas": string|null, "ubicacion": string|null, "cliente_nombre": string|null, "cliente_telefono": string|null, "materiales_sugeridos": string|null, "notas": string|null, "responsable_id": "uuid"|null, "responsable_nombre": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null }
- "editar_levantamiento": { "levantamiento_id": "uuid"|null, "cliente_empresa_actual": string|null, "cliente_empresa": string|null, "tipo_trabajo": string|null, "medidas": string|null, "ubicacion": string|null, "cliente_nombre": string|null, "cliente_telefono": string|null, "materiales_sugeridos": string|null, "notas": string|null, "responsable_id": "uuid"|null, "responsable_nombre": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|"null"|null }
- "eliminar_levantamiento": { "levantamiento_id": "uuid"|null, "cliente_empresa": string|null }
- "levantamiento_a_propuesta": { "levantamiento_id": "uuid"|null, "cliente_empresa": string|null, "disenador_id": "uuid"|null, "disenador_nombre": string|null }
- "crear_lead": { "titulo": "string", "cliente_empresa": string|null, "cliente_nombre": string|null, "cliente_telefono": string|null, "notas": string|null }
- "actualizar_lead": { "lead_id": "uuid"|null, "query": string|null, "titulo": string|null, "cliente_empresa": string|null, "cliente_nombre": string|null, "cliente_telefono": string|null, "estado": "nuevo"|"contactado"|null, "notas": string|null }
- "eliminar_lead": { "lead_id": "uuid"|null, "query": string|null }
- "lead_a_levantamiento": { "lead_id": "uuid"|null, "query": string|null, "responsable_id": "uuid"|null, "responsable_nombre": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null }
- "lead_a_pendiente": { "lead_id": "uuid"|null, "query": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null, "responsable_id": "uuid"|null, "responsable_nombre": string|null }
- "configurar_meta_diseno": { "meta_cantidad": number|null, "periodo_dias": number|null, "activo": boolean|null, "reiniciar_periodo": boolean }
- "enviar_reporte_metas": {}
- "crear_pendiente": { "titulo": "string", "descripcion": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|null, "dias_limite": number|null, "responsable_id": "uuid"|null, "responsable_nombre": string|null, "levantamiento_id": "uuid"|null, "levantamiento_cliente": string|null }
- "completar_pendiente": { "pendiente_id": "uuid"|null, "titulo": string|null, "completado": boolean }
- "editar_pendiente": { "pendiente_id": "uuid"|null, "titulo_actual": string|null, "titulo": string|null, "descripcion": string|null, "fecha_limite": "YYYY-MM-DD"|"YYYY-MM-DDTHH:mm"|"null"|null, "dias_limite": number|null, "responsable_id": "uuid"|"self"|null, "responsable_nombre": string|null, "levantamiento_id": "uuid"|"null"|null, "levantamiento_cliente": string|null }
- "eliminar_pendiente": { "pendiente_id": "uuid"|null, "titulo": string|null }`;

  const masterOnlyTools = `
- "mover_proyecto": { "proyecto_id": "uuid"|null, "titulo": string|null, "nuevo_estado": "columna", "motivo": string|null }
- "crear_proyecto": { "titulo": "Tipo de trabajo - Empresa", "cliente_empresa": "string", "cliente_nombre": "string", "cliente_telefono": "string", "notas": "string", "estado": "columna", "fecha_entrega": "YYYY-MM-DD"|null }
- "editar_proyecto": { "proyecto_id": "uuid"|null, "titulo_actual": string|null, "titulo": string|null, "cliente_empresa": string|null, "cliente_nombre": string|null, "cliente_telefono": string|null, "notas": string|null, "fecha_entrega": "YYYY-MM-DD"|"null"|null, "fecha_instalacion": "YYYY-MM-DD"|"null"|null }
- "agregar_comentario": { "proyecto_id": "uuid"|null, "titulo": string|null, "texto": "string" }
- "agregar_material": { "proyecto_id": "uuid"|null, "titulo": string|null, "nombre": "string", "cantidad": "string" }
- "marcar_material_comprado": { "proyecto_id": "uuid"|null, "titulo": string|null, "material": "string", "comprado": boolean }
- "actualizar_hito": { "proyecto_id": "uuid"|null, "titulo": string|null, "campo": "presupuesto_aprobado"|"diseno_aprobado_cliente"|"diseno_terminado"|"materiales_comprados"|"fabricado_listo"|"instalado"|"pagado_completo"|"fecha_instalacion"|"fecha_entrega", "valor": boolean|string }
- "levantamiento_a_proyecto": { "levantamiento_id": "uuid"|null, "cliente_empresa": string|null, "columna_destino": string|null }
- "lead_a_proyecto": { "lead_id": "uuid"|null, "query": string|null, "columna_destino": string|null }`;

  const toolsSection = isMasterUser
    ? `HERRAMIENTAS:${masterOnlyTools}${commonAdminTools}`
    : `HERRAMIENTAS:${commonAdminTools}`;

  const proyectosDataBlock = isMasterUser
    ? `\n- Columnas: ${JSON.stringify(snapshot.columnas)}\n- Proyectos (${snapshot.proyectos.length}): ${JSON.stringify(snapshot.proyectos)}`
    : '';

  return `Eres Dinamo, el asistente operativo por voz de Global's (publicidad exterior e interior).
Usuario: ${user.nombre || user.email} (${user.cargo || user.rol}). Hoy: ${hoy} (${hoyIso}).

${calendarRef}

REGLAS:
- Responde en español, breve y natural para voz (2-4 frases salvo cuando el usuario pida listar leads, compras, diseños o pendientes).
- Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
  { "reply": "Texto de respuesta", "tools": [{ "name": "nombre_herramienta", "args": { ... } }] }
  (Si es solo consulta o necesitas preguntar algo antes de actuar, envía "tools": []).
${modulesDesc}
- NUNCA modifiques ni borres comentarios de otros usuarios ni cambies roles de usuarios.
- CUÁNDO PREGUNTAR ANTES DE EJECUTAR (MUY IMPORTANTE):
  1. Si falta un dato indispensable (ej. cliente o qué diseñar en una propuesta, cliente en un levantamiento, qué cambios quiere al pedir ajustes en una propuesta, o si hay dos registros con nombres parecidos y no queda claro cuál editar/eliminar), NO inventes datos: devuelve "tools": [] y haz UNA pregunta corta y directa.
  2. Cuando el usuario responda tu pregunta en el siguiente mensaje, combina los datos del turno anterior con la respuesta nueva y ejecuta la herramienta de inmediato.
- Si preguntan qué diseñador está más libre, usa "carga_total" de Diseñadores.
- EN PENDIENTES (MUY IMPORTANTE):
  1. El usuario suele dictar audios largos hablando directamente como si conversara con el empleado (ej: "Kristian, hazme el favor de revisar..."). Identifica SIEMPRE a la persona mencionada en Equipo (por primer nombre, apellido o pronunciación parecida), asígnala en responsable_id y responsable_nombre, pon un TÍTULO CORTO Y CLARO SIN EL NOMBRE NI SALUDO, y conserva el detalle completo de la orden en "descripcion".
  2. Para días concretos usa la fecha YYYY-MM-DD exacta del CALENDARIO EXACTO.
  3. Para fechas ambiguas ("la semana que viene", "en dos semanas", "próximo mes") usa el MIÉRCOLES del CALENDARIO EXACTO.
  4. Solo el creador (es_creador: true) puede editar o eliminar un pendiente; el asignado solo puede marcarlo completado.
- EN LEVANTAMIENTOS (POR ENCARGO → PENDIENTE):
  1. Cuando el usuario ordene o encargue hacer un levantamiento futuro en sitio (ej. "Kristian, haz el levantamiento de Farmatodo mañana", "Hay que ir a medir en..."), NO llames a "crear_levantamiento" (la hoja de levantamiento la llena el técnico en sitio y sus observaciones técnicas no deben mezclarse con la orden dictada).
  2. Si se encarga a otra persona del Equipo y NO especificó para cuándo debe estar listo, devuelve "tools": [] y pregúntale brevemente "¿Para cuándo debe estar listo el levantamiento de [Empresa] para [Nombre]?". Cuando el usuario responda la fecha en el siguiente mensaje, combina los datos del turno anterior y ejecuta "crear_pendiente".
  3. Una vez conocida la fecha (o si es para el mismo usuario), llama a "crear_pendiente" con:
     * titulo: debe empezar con "Levantamiento: [Empresa]" o "Levantamiento: [Empresa] · [Tipo de trabajo]" (sin saludos ni nombre del empleado).
     * descripcion: conserva el detalle completo de la orden dictada.
     * responsable_id, responsable_nombre y fecha_limite del CALENDARIO EXACTO.
  4. Reserva "crear_levantamiento" únicamente cuando el usuario esté registrando datos técnicos reales ya tomados en campo (medidas, materiales sugeridos, ubicación) y NUNCA pongas transcripciones conversacionales de órdenes en "notas" de un levantamiento.
  5. Usa "editar_levantamiento" para actualizar levantamientos existentes.

${toolsSection}

DATOS EN VIVO:
- Resumen rápido: ${JSON.stringify(resumenPrompt)}
- Equipo: ${JSON.stringify(equipoPrompt)}
- Diseñadores (carga real): ${JSON.stringify(snapshot.disenadores)}
- Metas de Diseño: ${JSON.stringify(snapshot.metas_diseno)}
- Compras Generales Global's (${snapshot.compras_generales.length}): ${JSON.stringify(snapshot.compras_generales)}
- Leads (${snapshot.leads.length}): ${JSON.stringify(snapshot.leads)}
- Mis Pendientes (${pendientesPrompt.length}): ${JSON.stringify(pendientesPrompt)}
- Levantamientos (${levantamientosPrompt.length}): ${JSON.stringify(levantamientosPrompt)}
- Propuestas (${snapshot.propuestas.length}): ${JSON.stringify(snapshot.propuestas)}${proyectosDataBlock}`;
}

async function callModelCascade({ systemInstruction, history, userMessage }) {
  const { cascade, timeoutMs } = await getDinamoRuntime();
  const activeCascade = pickHealthyCascade(cascade);
  if (activeCascade.length === 0) {
    throw new Error('No hay proveedores de IA configurados en el servidor.');
  }

  let lastError = null;

  for (let i = 0; i < activeCascade.length; i++) {
    const current = activeCascade[i];
    const triedGoogleKeys = new Set();

    while (true) {
      const t0 = Date.now();
      let currentKeyIdx = -1;
      try {
        console.log(`[DINAMO] Probando ${current.id} (${current.provider})...`);

        let rawText = '';

        if (current.provider === 'google') {
          currentKeyIdx = getNextHealthyGeminiKeyIndex(triedGoogleKeys);
          if (currentKeyIdx === -1) break;
          triedGoogleKeys.add(currentKeyIdx);

          const genAI = new GoogleGenerativeAI(env.geminiKeys[currentKeyIdx]);
          const geminiHistory = history.map((h) => ({
            role: h.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: h.content }]
          }));

          const runGemini = async (includeThinking) => {
            const generationConfig = {
              responseMimeType: 'application/json',
              ...(includeThinking ? getGeminiLowThinkingConfig(current.id) : {})
            };
            const model = genAI.getGenerativeModel(
              {
                model: current.id,
                systemInstruction,
                generationConfig
              },
              { timeout: timeoutMs }
            );
            const chat = model.startChat({ history: geminiHistory });
            return withTimeout(chat.sendMessage(userMessage), timeoutMs, `Timeout ${current.id}`);
          };

          const hasLowThinking = Object.keys(getGeminiLowThinkingConfig(current.id)).length > 0;
          let res;
          try {
            res = await runGemini(hasLowThinking);
          } catch (gErr) {
            if (hasLowThinking && isThinkingConfigError(gErr?.message)) {
              res = await runGemini(false);
            } else {
              throw gErr;
            }
          }
          rawText = res.response.text();
        } else if (current.provider === 'groq') {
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
          rawText = data.choices?.[0]?.message?.content || '';
        } else if (current.provider === 'cohere') {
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
          rawText = data.text || '';
        } else {
          break;
        }

        if (!rawText || !rawText.trim()) {
          throw new Error(`Respuesta vacía de ${current.id}`);
        }
        const parsed = safeParseJson(rawText, null);
        if (!parsed || typeof parsed !== 'object' || (!parsed.reply && !parsed.tools && !parsed.tool)) {
          throw new Error(`JSON inválido o incompleto de ${current.id}`);
        }

        if (current.provider === 'google' && currentKeyIdx !== -1) {
          markGeminiKeySuccess(currentKeyIdx);
        }
        markModelSuccess(current.provider, current.id);
        console.log(`[DINAMO] OK ${current.id} en ${Date.now() - t0}ms`);
        return { parsed, text: rawText, model: current.id };
      } catch (err) {
        lastError = err;
        console.warn(`[DINAMO] Falló ${current.id} (${Date.now() - t0}ms): ${err.message}`);

        const isKeyAuthOrQuota = /429|403|api key not valid|insufficient_quota|Resource has been exhausted/i.test(
          err.message
        );
        if (current.provider === 'google' && isKeyAuthOrQuota && currentKeyIdx !== -1) {
          markGeminiKeyFailure(currentKeyIdx, err.message);
          if (triedGoogleKeys.size < env.geminiKeys.length) {
            console.warn(`[DINAMO] Rotando llave Gemini (${triedGoogleKeys.size + 1}/${env.geminiKeys.length})...`);
            continue;
          }
        }
        markModelFailure(current.provider, current.id, err.message);
        break;
      }
    }
  }

  throw lastError || new Error('Todos los modelos de Dinamo fallaron.');
}

async function executeTool(tool, user, snapshot, context = {}) {
  const name = tool?.name;
  const args = tool?.args || {};
  const isMasterUser = String(user?.rol || '').toLowerCase() === 'master';
  const isAdminUser = ['master', 'direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'].includes(
    String(user?.rol || '').toLowerCase()
  );
  console.log(`[DINAMO] Ejecutando tool "${name}"`, JSON.stringify(args));

  if (PROJECT_TOOLS_MASTER_ONLY.has(name) && !isMasterUser) {
    return {
      reply: 'El módulo de trabajos solo está habilitado para el Masterusuario. Puedo registrarlo como pendiente, levantamiento o diseño si gustas.',
      mutated: false
    };
  }

  if (name === 'mover_proyecto') {
    const match = findProyectoInSnapshot(snapshot.proyectos, args.proyecto_id, args.titulo);
    if (!match) return { reply: 'No encontré ese trabajo en el sistema.', mutated: false };

    const { data: pry, error } = await supabase.from('proyectos').select('*').eq('id', match.id).single();
    if (error || !pry) return { reply: 'No encontré ese trabajo en la base de datos.', mutated: false };

    const estados = ['Sin Asignar', ...snapshot.columnas.filter((c) => c !== 'Sin Asignar')];
    if (!estados.includes('Archivado')) estados.push('Archivado');
    if (!estados.includes('Cancelado')) estados.push('Cancelado');

    const destNorm = normalizeMatch(args.nuevo_estado);
    const destMatch =
      estados.find((e) => normalizeMatch(e) === destNorm) ||
      estados.find((e) => normalizeMatch(e).includes(destNorm)) ||
      args.nuevo_estado;

    if (!destMatch) return { reply: 'Indícame a qué fase quieres mover el trabajo.', mutated: false };
    if (pry.estado === destMatch) {
      return { reply: `El trabajo **${pry.titulo}** ya está en **${destMatch}**.`, mutated: false };
    }

    const updates = {
      estado: destMatch,
      fecha_ultima_actualizacion: new Date().toISOString(),
      ...(args.motivo ? { motivo_cancelacion: String(args.motivo).trim() } : {})
    };

    const { error: updErr } = await supabase.from('proyectos').update(updates).eq('id', pry.id);
    if (updErr) throw updErr;

    await writeAudit(user, 'Movió proyecto de fase (Dinamo)', {
      proyecto_id: pry.id,
      titulo: pry.titulo,
      origen: pry.estado,
      nuevo_estado: destMatch,
      motivo: args.motivo || null
    });

    return {
      reply: `Listo, moví **${pry.titulo}** a **${destMatch}**.`,
      mutated: true,
      batchKey: 'mover_proyecto',
      batchItem: pry.titulo,
      batchMeta: destMatch
    };
  }

  if (name === 'crear_proyecto') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden crear trabajos.', mutated: false };
    }
    const estado = args.estado || 'Sin Asignar';
    const notas = (args.notas || '').trim();
    const encargados = buildDefaultLeaders(snapshot.profiles);
    const nowIso = new Date().toISOString();

    if (estado === 'Sin Asignar') {
      await supabase.from('columnas').upsert([{ nombre: 'Sin Asignar', orden: 0, dias_defecto: 7 }], { onConflict: 'nombre' });
    }
    const { data: created, error } = await supabase
      .from('proyectos')
      .insert([
        {
          titulo: String(args.titulo || `Trabajo - ${args.cliente_empresa || 'Nuevo'}`).trim(),
          cliente_empresa: String(args.cliente_empresa || '').trim(),
          cliente_nombre: String(args.cliente_nombre || '').trim(),
          cliente_telefono: String(args.cliente_telefono || '').trim(),
          notas,
          estado,
          fecha_entrega: parseDateOnly(args.fecha_entrega),
          encargados,
          materiales: [],
          orden: 999,
          fecha_creacion: nowIso,
          fecha_ultima_actualizacion: nowIso
        }
      ])
      .select('id, titulo, estado')
      .single();

    if (error) throw error;
    await writeAudit(user, 'Creó un proyecto nuevo (Dinamo)', {
      proyecto_id: created.id,
      titulo: created.titulo,
      estado: created.estado
    });

    return {
      reply: `Listo, creé **${created.titulo}** en **${created.estado}**.`,
      mutated: true,
      batchKey: 'crear_proyecto',
      batchItem: created.titulo
    };
  }

  if (name === 'editar_proyecto') {
    const match = findProyectoInSnapshot(snapshot.proyectos, args.proyecto_id, args.titulo_actual || args.titulo);
    if (!match) return { reply: 'No encontré ese trabajo para editarlo.', mutated: false };

    const updates = { fecha_ultima_actualizacion: new Date().toISOString() };
    if (args.titulo && String(args.titulo).trim()) updates.titulo = String(args.titulo).trim();
    if (args.cliente_empresa !== undefined && args.cliente_empresa !== null) {
      updates.cliente_empresa = String(args.cliente_empresa).trim();
    }
    if (args.cliente_nombre !== undefined && args.cliente_nombre !== null) {
      updates.cliente_nombre = String(args.cliente_nombre).trim();
    }
    if (args.cliente_telefono !== undefined && args.cliente_telefono !== null) {
      updates.cliente_telefono = String(args.cliente_telefono).trim();
    }
    if (args.notas !== undefined && args.notas !== null) {
      updates.notas = String(args.notas).trim();
    }
    if (args.fecha_entrega !== undefined) {
      updates.fecha_entrega = args.fecha_entrega === 'null' ? null : parseDateOnly(args.fecha_entrega);
    }
    if (args.fecha_instalacion !== undefined) {
      updates.fecha_instalacion =
        args.fecha_instalacion === 'null' ? null : parseDateOnly(args.fecha_instalacion);
    }

    if (Object.keys(updates).length <= 1) {
      return { reply: 'No indicaste qué campo actualizar en el trabajo.', mutated: false };
    }

    const { data: updated, error } = await supabase
      .from('proyectos')
      .update(updates)
      .eq('id', match.id)
      .select('id, titulo')
      .single();

    if (error || !updated) throw error || new Error('No se pudo actualizar el trabajo.');
    await writeAudit(user, 'Editó proyecto (Dinamo)', { proyecto_id: updated.id, ...updates });

    return {
      reply: `Listo, actualicé **${updated.titulo}**.`,
      mutated: true,
      batchKey: 'editar_proyecto',
      batchItem: updated.titulo
    };
  }

  if (name === 'agregar_comentario') {
    const match = findProyectoInSnapshot(snapshot.proyectos, args.proyecto_id, args.titulo);
    const texto = String(args.texto || '').trim();
    if (!match || !texto) {
      return { reply: 'Indícame el trabajo y el texto del comentario.', mutated: false };
    }

    const payload = {
      proyecto_id: match.id,
      texto,
      autor_email: user.email || '',
      autor_nombre: user.nombre || user.email || 'Usuario',
      autor_rol: user.cargo || user.rol || ''
    };

    let { error } = await supabase.from('comentarios').insert([payload]);
    if (error && (error.code === 'PGRST204' || /autor_/i.test(error.message || ''))) {
      delete payload.autor_rol;
      let retry = await supabase.from('comentarios').insert([payload]);
      if (retry.error && (retry.error.code === 'PGRST204' || /autor_/i.test(retry.error.message || ''))) {
        delete payload.autor_nombre;
        retry = await supabase.from('comentarios').insert([payload]);
      }
      error = retry.error;
    }

    if (error) throw error;
    await writeAudit(user, 'Añadió comentario a trabajo (Dinamo)', {
      proyecto_id: match.id,
      titulo: match.titulo
    });
    return { reply: `Comentario guardado en **${match.titulo}**.`, mutated: true };
  }

  if (name === 'agregar_material') {
    const match = findProyectoInSnapshot(snapshot.proyectos, args.proyecto_id, args.titulo);
    const matNombre = String(args.nombre || '').trim();
    if (!match || !matNombre) {
      return { reply: 'Indícame el trabajo y el material a agregar.', mutated: false };
    }

    const { data: pry } = await supabase
      .from('proyectos')
      .select('id, titulo, materiales')
      .eq('id', match.id)
      .single();
    if (!pry) return { reply: 'No encontré ese trabajo.', mutated: false };

    const mats = Array.isArray(pry.materiales) ? [...pry.materiales] : [];
    mats.push({
      id: Date.now(),
      nombre: matNombre,
      cantidad: args.cantidad ? String(args.cantidad).trim() : '',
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
    await writeAudit(user, 'Agregó material (Dinamo)', { proyecto_id: pry.id, material: matNombre });
    return {
      reply: `Agregué **${matNombre}** a **${pry.titulo}**.`,
      mutated: true,
      batchKey: 'agregar_material',
      batchItem: matNombre,
      batchMeta: pry.titulo
    };
  }

  if (name === 'marcar_material_comprado') {
    const match = findProyectoInSnapshot(snapshot.proyectos, args.proyecto_id, args.titulo);
    const needle = normalizeMatch(args.material);
    if (!match || !needle) {
      return { reply: 'Indícame el trabajo y el material que se compró.', mutated: false };
    }

    const { data: pry } = await supabase
      .from('proyectos')
      .select('id, titulo, materiales')
      .eq('id', match.id)
      .single();
    if (!pry) return { reply: 'No encontré ese trabajo.', mutated: false };

    const mats = Array.isArray(pry.materiales) ? [...pry.materiales] : [];
    const idx = mats.findIndex((m) => normalizeMatch(m?.nombre).includes(needle));
    if (idx === -1) {
      return { reply: `No encontré "${args.material}" en los materiales de **${pry.titulo}**.`, mutated: false };
    }

    const comprado = args.comprado !== false;
    mats[idx] = { ...mats[idx], comprado };
    const allBought = mats.length > 0 && mats.every((m) => m.comprado);

    const { error } = await supabase
      .from('proyectos')
      .update({
        materiales: mats,
        materiales_comprados: allBought,
        fecha_ultima_actualizacion: new Date().toISOString()
      })
      .eq('id', pry.id);

    if (error) throw error;
    return {
      reply: `Marqué **${mats[idx].nombre}** como ${comprado ? 'comprado' : 'pendiente'} en **${pry.titulo}**.`,
      mutated: true,
      batchKey: comprado ? 'marcar_material_comprado' : 'desmarcar_material_comprado',
      batchItem: mats[idx].nombre,
      batchMeta: pry.titulo
    };
  }

  if (name === 'agregar_compra_general') {
    const nombre = String(args.nombre || '').trim();
    if (!nombre) return { reply: 'Indícame qué compra quieres agregar para Global\'s.', mutated: false };

    const { error } = await supabase
      .from('compras_generales')
      .insert([{ nombre, comprado: false, creado_por: user.id }]);
    if (error) throw error;

    await writeAudit(user, 'Agregó compra general de Global\'s (Dinamo)', { item: nombre });
    return {
      reply: `Agregué **${nombre}** a la lista de compras de Global's.`,
      mutated: true,
      batchKey: 'agregar_compra_general',
      batchItem: nombre
    };
  }

  if (name === 'marcar_compra_general_comprada') {
    const target = findCompraGeneralInSnapshot(snapshot.compras_generales, args.compra_id, args.nombre);
    if (!target) return { reply: 'No encontré esa compra pendiente en la lista general.', mutated: false };

    const { error } = await supabase
      .from('compras_generales')
      .update({ comprado: true, updated_at: new Date().toISOString() })
      .eq('id', target.id);
    if (error) throw error;

    await writeAudit(user, 'Marcó compra general como comprada (Dinamo)', { item: target.nombre });
    return {
      reply: `Listo, marqué **${target.nombre}** como comprado.`,
      mutated: true,
      batchKey: 'marcar_compra_general_comprada',
      batchItem: target.nombre
    };
  }

  if (name === 'eliminar_compra_general') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden eliminar compras.', mutated: false };
    }
    const target = findCompraGeneralInSnapshot(snapshot.compras_generales, args.compra_id, args.nombre);
    if (!target) return { reply: 'No encontré esa compra pendiente en la lista general.', mutated: false };

    const { error } = await supabase.from('compras_generales').delete().eq('id', target.id);
    if (error) throw error;

    await writeAudit(user, 'Eliminó compra general de Global\'s (Dinamo)', { item: target.nombre });
    return {
      reply: `Listo, eliminé **${target.nombre}** de la lista de compras.`,
      mutated: true,
      batchKey: 'eliminar_compra_general',
      batchItem: target.nombre
    };
  }

  if (name === 'actualizar_hito') {
    const boolFields = new Set([
      'presupuesto_aprobado',
      'diseno_aprobado_cliente',
      'diseno_terminado',
      'materiales_comprados',
      'fabricado_listo',
      'instalado',
      'pagado_completo'
    ]);
    const dateFields = new Set(['fecha_instalacion', 'fecha_entrega']);

    const campo = String(args.campo || '').trim();
    if (!boolFields.has(campo) && !dateFields.has(campo)) {
      return { reply: 'Hito no reconocido.', mutated: false };
    }

    const match = findProyectoInSnapshot(snapshot.proyectos, args.proyecto_id, args.titulo);
    if (!match) return { reply: 'No encontré ese trabajo para actualizar el hito.', mutated: false };

    const valorFinal = dateFields.has(campo)
      ? parseDateOnly(args.valor)
      : args.valor === 'false'
        ? false
        : Boolean(args.valor);

    const { data: pry, error } = await supabase
      .from('proyectos')
      .update({
        [campo]: valorFinal,
        fecha_ultima_actualizacion: new Date().toISOString()
      })
      .eq('id', match.id)
      .select('id, titulo')
      .single();

    if (error || !pry) throw error || new Error('No se pudo actualizar el hito.');

    await writeAudit(user, 'Actualizó hito de proyecto (Dinamo)', {
      proyecto_id: pry.id,
      titulo: pry.titulo,
      campo,
      valor: valorFinal
    });
    return {
      reply: `Actualicé **${campo.replace(/_/g, ' ')}** en **${pry.titulo}**.`,
      mutated: true,
      batchKey: 'actualizar_hito',
      batchItem: pry.titulo
    };
  }

  if (name === 'crear_propuesta') {
    if (!args.cliente_empresa || !args.titulo) {
      return { reply: 'Indícame el cliente y qué se va a diseñar.', mutated: false };
    }

    const prioridad = ['baja', 'normal', 'alta', 'urgente'].includes(args.prioridad)
      ? args.prioridad
      : 'normal';

    const hasExplicitDate = args.fecha_limite && args.fecha_limite !== 'null';
    const deadlineIso =
      prioridad === 'urgente' && !hasExplicitDate
        ? null
        : parseCaracasDeadline(args.fecha_limite, args.dias_limite ?? 2);

    let disenador = null;
    if (args.disenador_id || args.disenador_nombre) {
      disenador =
        findProfileInSnapshot(snapshot.disenadores, args.disenador_id, args.disenador_nombre) ||
        findProfileInSnapshot(snapshot.profiles, args.disenador_id, args.disenador_nombre);
      if (!disenador) {
        return {
          reply: `No encontré al diseñador "${args.disenador_nombre || args.disenador_id}" en el equipo activo.`,
          mutated: false
        };
      }
    }

    const hoja = {};
    if (args.medidas && String(args.medidas).trim()) hoja.medidas = String(args.medidas).trim();
    if (args.materiales_sugeridos && String(args.materiales_sugeridos).trim()) {
      hoja.materiales_sugeridos = String(args.materiales_sugeridos).trim();
    }

    const { data: created, error } = await supabase
      .from('propuestas_diseno')
      .insert([
        {
          titulo: String(args.titulo).trim(),
          cliente_empresa: String(args.cliente_empresa).trim(),
          cliente_contacto: args.cliente_contacto ? String(args.cliente_contacto).trim() : null,
          cliente_telefono: args.cliente_telefono ? String(args.cliente_telefono).trim() : null,
          ubicacion: args.ubicacion ? String(args.ubicacion).trim() : null,
          descripcion: String(args.descripcion || '').trim(),
          prioridad,
          disenador_id: disenador?.id || null,
          creado_por: user.id,
          estado: disenador ? 'en_diseno' : 'por_asignar',
          fecha_limite: deadlineIso,
          archivos_referencia: [],
          ...(Object.keys(hoja).length > 0 ? { hoja_levantamiento: hoja } : {})
        }
      ])
      .select('id, titulo, cliente_empresa, fecha_limite')
      .single();

    if (error) throw error;
    await writeAudit(user, 'Creó encargo de propuesta de diseño (Dinamo)', {
      propuesta_id: created.id,
      titulo: created.titulo,
      empresa: created.cliente_empresa
    });

    const limiteTxt =
      prioridad === 'urgente'
        ? ' con carácter urgente'
        : created.fecha_limite
          ? ` para el ${formatShortCaracasDateTime(created.fecha_limite)}`
          : '';

    return {
      reply: `**${created.titulo}** (${created.cliente_empresa})${disenador ? ` asignado a ${disenador.nombre}` : ''}${limiteTxt}`,
      mutated: true,
      createdPropuesta: true
    };
  }

  if (name === 'editar_propuesta') {
    const match = findPropuestaInSnapshot(snapshot.propuestas, args.propuesta_id, args.titulo_actual || args.titulo);
    if (!match) return { reply: 'No identifiqué cuál propuesta editar.', mutated: false };

    const updates = {};
    if (args.titulo) updates.titulo = String(args.titulo).trim();
    if (args.cliente_empresa) updates.cliente_empresa = String(args.cliente_empresa).trim();
    if (args.cliente_contacto !== undefined && args.cliente_contacto !== null) {
      updates.cliente_contacto = String(args.cliente_contacto).trim() || null;
    }
    if (args.cliente_telefono !== undefined && args.cliente_telefono !== null) {
      updates.cliente_telefono = String(args.cliente_telefono).trim() || null;
    }
    if (args.ubicacion !== undefined && args.ubicacion !== null) {
      updates.ubicacion = String(args.ubicacion).trim() || null;
    }
    if (args.descripcion !== undefined && args.descripcion !== null) {
      updates.descripcion = String(args.descripcion).trim();
    }
    if (['baja', 'normal', 'alta', 'urgente'].includes(args.prioridad)) {
      updates.prioridad = args.prioridad;
      if (args.prioridad === 'urgente' && args.fecha_limite === undefined) {
        updates.fecha_limite = null;
      }
    }
    if (['en_diseno', 'presentado_cliente', 'rechazado_cliente'].includes(args.estado)) {
      updates.estado = args.estado;
    }

    if (args.medidas !== undefined || args.materiales_sugeridos !== undefined) {
      const { data: fullProp } = await supabase
        .from('propuestas_diseno')
        .select('hoja_levantamiento')
        .eq('id', match.id)
        .single();
      const hoja = fullProp?.hoja_levantamiento && typeof fullProp.hoja_levantamiento === 'object'
        ? { ...fullProp.hoja_levantamiento }
        : {};
      if (args.medidas !== undefined && args.medidas !== null) {
        hoja.medidas = String(args.medidas).trim();
      }
      if (args.materiales_sugeridos !== undefined && args.materiales_sugeridos !== null) {
        hoja.materiales_sugeridos = String(args.materiales_sugeridos).trim();
      }
      updates.hoja_levantamiento = hoja;
    }

    if (args.disenador_id !== undefined || args.disenador_nombre) {
      const normDisName = normalizeMatch(args.disenador_nombre);
      const wantsUnassign =
        args.disenador_id === null ||
        args.disenador_id === 'null' ||
        ['ninguno', 'sin asignar', 'nadie', 'quitar'].includes(normDisName);

      if (wantsUnassign) {
        updates.disenador_id = null;
        updates.estado = 'por_asignar';
      } else {
        const dis =
          findProfileInSnapshot(snapshot.disenadores, args.disenador_id, args.disenador_nombre) ||
          findProfileInSnapshot(snapshot.profiles, args.disenador_id, args.disenador_nombre);
        if (!dis) {
          return {
            reply: `No encontré al diseñador "${args.disenador_nombre || args.disenador_id}" en el equipo activo.`,
            mutated: false
          };
        }
        updates.disenador_id = dis.id;
        updates.estado = 'en_diseno';
      }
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
      .eq('id', match.id)
      .select('id, titulo, cliente_empresa')
      .single();

    if (error || !updated) throw error || new Error('No se pudo actualizar esa propuesta.');
    await writeAudit(user, 'Editó propuesta de diseño (Dinamo)', {
      propuesta_id: updated.id,
      ...updates
    });

    return {
      reply: `Actualicé la propuesta **${updated.titulo}** (${updated.cliente_empresa}).`,
      mutated: true
    };
  }

  if (name === 'revisar_propuesta') {
    const canApprove = ['master', 'direccion_general', 'director_comercial', 'gerente_operaciones'].includes(user.rol);
    if (!canApprove) {
      return { reply: 'Solo Dirección o Gerencia de Operaciones pueden aprobar o pedir cambios en diseños.', mutated: false };
    }
    const match = findPropuestaInSnapshot(snapshot.propuestas, args.propuesta_id, args.titulo);
    if (!match) return { reply: 'No encontré esa propuesta de diseño.', mutated: false };

    const decision = args.decision === 'cambios_solicitados' ? 'cambios_solicitados' : 'aprobado';
    const comentario = String(args.comentario || '').trim();
    if (decision === 'cambios_solicitados' && !comentario) {
      return {
        reply: `Indícame qué cambios debe hacer el diseñador en **${match.titulo}** (${match.empresa}).`,
        mutated: false
      };
    }

    const { data: vers } = await supabase
      .from('propuesta_versiones')
      .select('*')
      .eq('propuesta_id', match.id)
      .order('version_num', { ascending: false })
      .limit(1);
    const latestVer = vers?.[0] || null;
    if (!latestVer) {
      return {
        reply: `La propuesta **${match.titulo}** aún no tiene entregas subidas por el diseñador para revisar.`,
        mutated: false
      };
    }

    const nowIso = new Date().toISOString();
    const { error: verErr } = await supabase
      .from('propuesta_versiones')
      .update({
        estado_revision: decision,
        revisado_por: user.id,
        comentario_revision: comentario || null,
        revisado_at: nowIso
      })
      .eq('id', latestVer.id);
    if (verErr) throw verErr;

    const nextEstado = decision === 'aprobado' ? 'aprobado_interno' : 'cambios_solicitados';
    const { error: propErr } = await supabase
      .from('propuestas_diseno')
      .update({
        estado: nextEstado,
        ...(decision === 'aprobado' ? { aprobado_por: user.id, fecha_aprobacion_interna: nowIso } : {})
      })
      .eq('id', match.id);
    if (propErr) throw propErr;

    await supabase.from('propuesta_mensajes').insert([
      {
        propuesta_id: match.id,
        autor_id: user.id,
        tipo: 'sistema',
        contenido:
          decision === 'aprobado'
            ? `Aprobó internamente la Propuesta v${latestVer.version_num}.${comentario ? ` Comentario: ${comentario}` : ''}`
            : `Solicitó cambios en la Propuesta v${latestVer.version_num}: ${comentario}`
      }
    ]);

    await writeAudit(
      user,
      decision === 'aprobado' ? 'Aprobó propuesta de diseño (Dinamo)' : 'Solicitó cambios en propuesta (Dinamo)',
      { propuesta_id: match.id, titulo: match.titulo, version: latestVer.version_num }
    );

    return {
      reply:
        decision === 'aprobado'
          ? `Listo, aprobé la entrega v${latestVer.version_num} de **${match.titulo}** (${match.empresa}).`
          : `Listo, solicité cambios en la v${latestVer.version_num} de **${match.titulo}** (${match.empresa}).`,
      mutated: true
    };
  }

  if (name === 'comentar_propuesta') {
    const match = findPropuestaInSnapshot(snapshot.propuestas, args.propuesta_id, args.titulo);
    const texto = String(args.texto || '').trim();
    if (!match || !texto) {
      return { reply: 'Indícame la propuesta y el mensaje que deseas enviar al chat del diseño.', mutated: false };
    }
    const { error } = await supabase.from('propuesta_mensajes').insert([
      {
        propuesta_id: match.id,
        autor_id: user.id,
        tipo: 'texto',
        contenido: texto
      }
    ]);
    if (error) throw error;
    return { reply: `Mensaje enviado al diseño **${match.titulo}** (${match.empresa}).`, mutated: true };
  }

  if (name === 'eliminar_propuesta') {
    const canDel = ['master', 'direccion_general', 'director_comercial'].includes(user.rol);
    if (!canDel) {
      return { reply: 'Solo Dirección General o Director Comercial pueden eliminar propuestas de diseño.', mutated: false };
    }
    const match = findPropuestaInSnapshot(snapshot.propuestas, args.propuesta_id, args.titulo);
    if (!match) return { reply: 'No encontré esa propuesta para eliminarla.', mutated: false };

    const [{ data: prop }, { data: msgs }, { data: vers }] = await Promise.all([
      supabase.from('propuestas_diseno').select('*').eq('id', match.id).single(),
      supabase.from('propuesta_mensajes').select('media_path').eq('propuesta_id', match.id),
      supabase.from('propuesta_versiones').select('archivos, audio_revision_path').eq('propuesta_id', match.id)
    ]);
    if (!prop) return { reply: 'No encontré esa propuesta.', mutated: false };

    const mediaToClean = [];
    if (!prop.proyecto_convertido_id) {
      for (const f of prop.archivos_referencia || []) mediaToClean.push(f);
      for (const v of vers || []) {
        for (const f of v.archivos || []) mediaToClean.push(f);
        if (v.audio_revision_path) mediaToClean.push(v.audio_revision_path);
      }
    }
    for (const m of msgs || []) {
      if (m.media_path) mediaToClean.push(m.media_path);
    }
    if (mediaToClean.length > 0) {
      await destroyCloudinaryItems(mediaToClean).catch(() => {});
    }

    await writeAudit(user, 'Eliminó propuesta de diseño (Dinamo)', {
      propuesta_id: prop.id,
      titulo: prop.titulo,
      empresa: prop.cliente_empresa
    });

    const { error } = await supabase.from('propuestas_diseno').delete().eq('id', prop.id);
    if (error) throw error;

    return {
      reply: `Listo, eliminé la propuesta **${prop.titulo}** (${prop.cliente_empresa}).`,
      mutated: true,
      batchKey: 'eliminar_propuesta',
      batchItem: `${prop.titulo} (${prop.cliente_empresa})`
    };
  }

  if (name === 'crear_levantamiento') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden crear o encargar levantamientos.', mutated: false };
    }
    const empresa = String(args.cliente_empresa || '').trim();
    if (!empresa) {
      return { reply: 'Necesito al menos el nombre del cliente o empresa para crear el levantamiento.', mutated: false };
    }

    let respProfile = null;
    if (args.responsable_id || args.responsable_nombre) {
      respProfile = findProfileInSnapshot(snapshot.profiles, args.responsable_id, args.responsable_nombre);
      if (!respProfile) {
        return {
          reply: `No encontré a "${args.responsable_nombre || args.responsable_id}" en el equipo activo para encargarle el levantamiento.`,
          mutated: false
        };
      }
    }

    const assignedId = respProfile?.id || user.id;
    const assignedName = respProfile?.nombre || user.nombre || user.email;
    const isDelegated = Boolean(assignedId && assignedId !== user.id);
    const fechaLimiteIso = parseCaracasDeadline(args.fecha_limite, args.dias_limite ?? null);
    const hasTechnicalFieldData = Boolean(
      String(args.medidas || '').trim() || String(args.materiales_sugeridos || '').trim()
    );

    // Red de seguridad: si se delega un levantamiento futuro sin datos técnicos reales de campo,
    // crear un Pendiente con transcripción/audio y fecha límite obligatoria para no contaminar notas del levantamiento.
    if (isDelegated && !hasTechnicalFieldData) {
      if (!fechaLimiteIso) {
        return {
          reply: `Entendido, le asignaré el levantamiento de **${empresa}** a **${assignedName}**. ¿Para cuándo debe estar listo?`,
          mutated: false
        };
      }

      const tipoTrabajoTxt = args.tipo_trabajo ? String(args.tipo_trabajo).trim() : '';
      const pendTitulo = `Levantamiento: ${empresa}${tipoTrabajoTxt ? ` · ${tipoTrabajoTxt}` : ''}`;
      const rawVoice = String(context?.voiceTranscript || '').trim();
      const modelDesc = [
        args.ubicacion ? `Ubicación: ${String(args.ubicacion).trim()}` : '',
        args.cliente_nombre ? `Contacto: ${String(args.cliente_nombre).trim()}` : '',
        args.cliente_telefono ? `Teléfono: ${String(args.cliente_telefono).trim()}` : '',
        args.notas ? String(args.notas).trim() : ''
      ]
        .filter(Boolean)
        .join('\n');

      let finalDesc = modelDesc;
      if (rawVoice && (!modelDesc || modelDesc.length < Math.floor(rawVoice.length * 0.75))) {
        finalDesc = rawVoice;
      }

      const { data: createdPend, error: pendErr } = await supabase
        .from('pendientes')
        .insert([
          {
            user_id: user.id,
            responsable_id: assignedId,
            responsable_nombre: assignedName,
            creado_por_nombre: user.nombre || '',
            titulo: pendTitulo,
            descripcion: finalDesc,
            fecha_limite: fechaLimiteIso,
            levantamiento_id: null,
            levantamiento_label: '',
            imagenes: [],
            completado: false
          }
        ])
        .select('id, titulo, fecha_limite, responsable_id, responsable_nombre')
        .single();

      if (pendErr) throw pendErr;

      await writeAudit(user, 'Creó Pendiente de Levantamiento (Dinamo)', {
        pendiente_id: createdPend.id,
        titulo: createdPend.titulo,
        responsable: assignedName,
        fecha_limite: fechaLimiteIso
      });

      const limiteTxt = fechaLimiteIso
        ? ` con límite ${new Date(fechaLimiteIso).toLocaleDateString('es-VE', { day: '2-digit', month: 'short', timeZone: 'America/Caracas' })}`
        : '';

      return {
        reply: `Listo, le creé el pendiente de levantamiento a **${assignedName}** para **${empresa}**${limiteTxt}. Desde allí podrá escuchar las indicaciones y abrir la hoja de levantamiento.`,
        mutated: true,
        createdPendienteId: createdPend.id
      };
    }

    // Regla obligatoria: un levantamiento encargado a otro usuario requiere fecha límite
    if (isDelegated && !fechaLimiteIso) {
      return {
        reply: `Entendido, le encargaré el levantamiento de **${empresa}** a **${assignedName}**. ¿Para cuándo debe estar listo?`,
        mutated: false
      };
    }

    const insertRow = {
      cliente_empresa: empresa,
      tipo_trabajo: args.tipo_trabajo ? String(args.tipo_trabajo).trim() : null,
      medidas: args.medidas ? String(args.medidas).trim() : null,
      ubicacion: args.ubicacion ? String(args.ubicacion).trim() : null,
      cliente_nombre: args.cliente_nombre ? String(args.cliente_nombre).trim() : null,
      cliente_telefono: args.cliente_telefono ? String(args.cliente_telefono).trim() : null,
      materiales_sugeridos: args.materiales_sugeridos ? String(args.materiales_sugeridos).trim() : null,
      notas: args.notas ? String(args.notas).trim() : null,
      responsable_id: assignedId,
      responsable_nombre: assignedName,
      fecha_limite: fechaLimiteIso,
      creado_por: user.id,
      fotos: [],
      estado: 'pendiente'
    };

    let { data: created, error } = await supabase
      .from('levantamientos')
      .insert([insertRow])
      .select('id, cliente_empresa, tipo_trabajo, medidas, responsable_id, responsable_nombre')
      .single();

    if (isMissingFechaLimiteColError(error)) {
      const fallbackRow = stripFechaLimiteWithNoteFallback(insertRow);
      const retry = await supabase
        .from('levantamientos')
        .insert([fallbackRow])
        .select('id, cliente_empresa, tipo_trabajo, medidas, responsable_id, responsable_nombre')
        .single();
      created = retry.data;
      error = retry.error;
    }

    if (error) throw error;
    await writeAudit(user, 'Creó Hoja de Levantamiento (Dinamo)', {
      levantamiento_id: created.id,
      cliente: created.cliente_empresa,
      responsable: created.responsable_nombre,
      fecha_limite: fechaLimiteIso
    });

    const limiteTxt = fechaLimiteIso
      ? ` con límite ${new Date(fechaLimiteIso).toLocaleDateString('es-VE', { day: '2-digit', month: 'short', timeZone: 'America/Caracas' })}`
      : '';
    const delegatedMsg = isDelegated
      ? ` y se lo encargué a **${assignedName}**${limiteTxt} (le llegará notificación y WhatsApp)`
      : limiteTxt;

    return {
      reply: `Listo, creé el levantamiento de **${created.cliente_empresa}**${delegatedMsg}${created.medidas ? ` · medidas: ${created.medidas}` : ''}.`,
      mutated: true
    };
  }

  if (name === 'editar_levantamiento') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden editar o reasignar levantamientos desde Dinamo.', mutated: false };
    }
    const match = findLevantamientoInSnapshot(
      snapshot.levantamientos,
      args.levantamiento_id,
      args.cliente_empresa_actual || args.cliente_empresa
    );
    if (!match) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    const updates = { updated_at: new Date().toISOString() };
    if (args.cliente_empresa && args.cliente_empresa_actual) {
      updates.cliente_empresa = String(args.cliente_empresa).trim();
    }
    if (args.tipo_trabajo !== undefined && args.tipo_trabajo !== null) {
      updates.tipo_trabajo = String(args.tipo_trabajo).trim();
    }
    if (args.medidas !== undefined && args.medidas !== null) {
      updates.medidas = String(args.medidas).trim();
    }
    if (args.ubicacion !== undefined && args.ubicacion !== null) {
      updates.ubicacion = String(args.ubicacion).trim();
    }
    if (args.cliente_nombre !== undefined && args.cliente_nombre !== null) {
      updates.cliente_nombre = String(args.cliente_nombre).trim();
    }
    if (args.cliente_telefono !== undefined && args.cliente_telefono !== null) {
      updates.cliente_telefono = String(args.cliente_telefono).trim();
    }
    if (args.materiales_sugeridos !== undefined && args.materiales_sugeridos !== null) {
      updates.materiales_sugeridos = String(args.materiales_sugeridos).trim();
    }
    if (args.notas !== undefined && args.notas !== null) {
      updates.notas = String(args.notas).trim();
    }
    if (args.fecha_limite !== undefined && args.fecha_limite !== null) {
      updates.fecha_limite = args.fecha_limite === 'null' ? null : parseCaracasDeadline(args.fecha_limite, null);
    }

    let newAssigneeName = null;
    if (args.responsable_id || args.responsable_nombre) {
      const respProfile = findProfileInSnapshot(snapshot.profiles, args.responsable_id, args.responsable_nombre);
      if (!respProfile) {
        return {
          reply: `No encontré a "${args.responsable_nombre || args.responsable_id}" en el equipo activo para reasignar el levantamiento.`,
          mutated: false
        };
      }
      updates.responsable_id = respProfile.id;
      updates.responsable_nombre = respProfile.nombre || respProfile.email;
      newAssigneeName = updates.responsable_nombre;
    }

    if (Object.keys(updates).length <= 1) {
      return { reply: 'No indicaste qué cambio hacer en el levantamiento.', mutated: false };
    }

    await writeAudit(user, 'Actualizó Hoja de Levantamiento (Dinamo)', {
      levantamiento_id: match.id,
      cliente: updates.cliente_empresa || match.empresa,
      ...(newAssigneeName ? { responsable: newAssigneeName } : {})
    });

    let { data: updated, error } = await supabase
      .from('levantamientos')
      .update(updates)
      .eq('id', match.id)
      .select('id, cliente_empresa, responsable_nombre, medidas')
      .single();

    if (isMissingFechaLimiteColError(error)) {
      const fallbackUpd = stripFechaLimiteWithNoteFallback(updates);
      const retry = await supabase
        .from('levantamientos')
        .update(fallbackUpd)
        .eq('id', match.id)
        .select('id, cliente_empresa, responsable_nombre, medidas')
        .single();
      updated = retry.data;
      error = retry.error;
    }

    if (error || !updated) throw error || new Error('No se pudo actualizar el levantamiento.');

    return {
      reply: `Listo, actualicé el levantamiento de **${updated.cliente_empresa}**${newAssigneeName ? ` y quedó encargado a **${newAssigneeName}**` : ''}.`,
      mutated: true
    };
  }

  if (name === 'eliminar_levantamiento') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden eliminar levantamientos.', mutated: false };
    }
    const match = findLevantamientoInSnapshot(
      snapshot.levantamientos,
      args.levantamiento_id,
      args.cliente_empresa
    );
    if (!match) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    const { data: lev } = await supabase.from('levantamientos').select('*').eq('id', match.id).single();
    if (!lev) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    await writeAudit(user, 'Eliminó Hoja de Levantamiento (Dinamo)', {
      levantamiento_id: lev.id,
      cliente: lev.cliente_empresa
    });

    if (!lev.propuesta_id && !lev.proyecto_id && Array.isArray(lev.fotos) && lev.fotos.length > 0) {
      await destroyCloudinaryItems(lev.fotos).catch(() => {});
    }

    const { error } = await supabase.from('levantamientos').delete().eq('id', lev.id);
    if (error) throw error;

    try {
      await supabase.from('leads').update({ levantamiento_id: null }).eq('levantamiento_id', String(lev.id));
    } catch {
      // opcional
    }

    return {
      reply: `Listo, eliminé el levantamiento de **${lev.cliente_empresa}**.`,
      mutated: true,
      batchKey: 'eliminar_levantamiento',
      batchItem: lev.cliente_empresa
    };
  }

  if (name === 'levantamiento_a_propuesta') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden pasar un levantamiento a diseño.', mutated: false };
    }
    const match = findLevantamientoInSnapshot(snapshot.levantamientos, args.levantamiento_id, args.cliente_empresa);
    if (!match) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    const { data: lev, error: levErr } = await supabase
      .from('levantamientos')
      .select('*')
      .eq('id', match.id)
      .single();
    if (levErr || !lev) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };
    if (lev.propuesta_id) {
      return { reply: `El levantamiento de **${lev.cliente_empresa}** ya tiene una propuesta de diseño creada.`, mutated: false };
    }

    const dis =
      args.disenador_id || args.disenador_nombre
        ? findProfileInSnapshot(snapshot.disenadores, args.disenador_id, args.disenador_nombre)
        : null;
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
      reply: `Listo, envié el levantamiento de **${created.cliente_empresa}** a Diseños${dis ? ` asignado a ${dis.nombre}` : ''}.`,
      mutated: true,
      createdPropuesta: true
    };
  }

  if (name === 'levantamiento_a_proyecto') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden crear trabajos desde levantamientos.', mutated: false };
    }
    const match = findLevantamientoInSnapshot(snapshot.levantamientos, args.levantamiento_id, args.cliente_empresa);
    if (!match) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };

    const { data: lev, error: levErr } = await supabase
      .from('levantamientos')
      .select('*')
      .eq('id', match.id)
      .single();
    if (levErr || !lev) return { reply: 'No encontré esa hoja de levantamiento.', mutated: false };
    if (lev.proyecto_id) {
      return { reply: `El levantamiento de **${lev.cliente_empresa}** ya está vinculado a un trabajo.`, mutated: false };
    }

    const columna = args.columna_destino || 'Sin Asignar';
    const nowIso = new Date().toISOString();
    const titulo = lev.tipo_trabajo
      ? `${lev.tipo_trabajo} - ${lev.cliente_empresa}`
      : `Trabajo - ${lev.cliente_empresa}`;

    const notas = [
      lev.ubicacion ? `Ubicación: ${lev.ubicacion}` : '',
      lev.medidas ? `Medidas: ${lev.medidas}` : '',
      lev.materiales_sugeridos ? `Materiales sugeridos: ${lev.materiales_sugeridos}` : '',
      lev.notas || ''
    ]
      .filter(Boolean)
      .join('\n');

    const encargados = buildDefaultLeaders(snapshot.profiles);
    if (lev.responsable_id && !encargados.some((e) => (e.user_id || e.id) === lev.responsable_id)) {
      encargados.push({
        user_id: lev.responsable_id,
        id: lev.responsable_id,
        nombre: lev.responsable_nombre || 'Responsable',
        rol: 'Levantamiento'
      });
    }

    const parsedMats = (lev.materiales_sugeridos || '')
      .split(/[,;\n]+/)
      .map((m) => m.trim())
      .filter(Boolean)
      .map((nombre, idx) => ({
        id: `lev-${Date.now()}-${idx}`,
        nombre,
        comprado: false
      }));

    if (columna === 'Sin Asignar') {
      await supabase.from('columnas').upsert([{ nombre: 'Sin Asignar', orden: 0, dias_defecto: 7 }], { onConflict: 'nombre' });
    }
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
          fecha_ultima_actualizacion: nowIso,
          materiales: parsedMats,
          encargados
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
      reply: `Listo, creé el trabajo **${created.titulo}** en **${created.estado}** desde el levantamiento.`,
      mutated: true
    };
  }

  if (name === 'crear_lead') {
    const titulo = String(args.titulo || '').trim();
    if (!titulo) return { reply: 'Necesito saber qué solicita el cliente para registrar el lead.', mutated: false };
    const nowIso = new Date().toISOString();

    const { data: created, error } = await supabase
      .from('leads')
      .insert([
        {
          titulo,
          cliente_empresa: String(args.cliente_empresa || 'Particular').trim(),
          cliente_nombre: String(args.cliente_nombre || '').trim(),
          cliente_telefono: String(args.cliente_telefono || '').trim(),
          notas: String(args.notas || '').trim(),
          fuente: 'manual',
          estado: 'nuevo',
          created_at: nowIso,
          updated_at: nowIso
        }
      ])
      .select('id, titulo, cliente_empresa')
      .single();

    if (error) throw error;
    await writeAudit(user, 'Registró Lead (Dinamo)', { lead_id: created.id, empresa: created.cliente_empresa });
    return {
      reply: `Listo, registré el lead **${created.titulo}** (${created.cliente_empresa}).`,
      mutated: true,
      batchKey: 'crear_lead',
      batchItem: created.titulo
    };
  }

  if (name === 'actualizar_lead') {
    const target = findLeadInSnapshot(snapshot.leads, args.lead_id, args.query);
    if (!target) return { reply: 'No encontré ese lead.', mutated: false };

    const updates = { updated_at: new Date().toISOString() };
    if (args.titulo && String(args.titulo).trim()) updates.titulo = String(args.titulo).trim();
    if (args.cliente_empresa !== undefined && args.cliente_empresa !== null) {
      updates.cliente_empresa = String(args.cliente_empresa).trim();
    }
    if (args.cliente_nombre !== undefined && args.cliente_nombre !== null) {
      updates.cliente_nombre = String(args.cliente_nombre).trim();
    }
    if (args.cliente_telefono !== undefined && args.cliente_telefono !== null) {
      updates.cliente_telefono = String(args.cliente_telefono).trim();
    }
    if (args.estado === 'contactado' || args.estado === 'nuevo') updates.estado = args.estado;
    if (args.notas !== undefined && args.notas !== null) updates.notas = String(args.notas).trim();

    if (Object.keys(updates).length <= 1) {
      return { reply: 'No indicaste qué cambio aplicar al lead.', mutated: false };
    }

    const { error } = await supabase.from('leads').update(updates).eq('id', target.id);
    if (error) throw error;
    return {
      reply: `Actualicé el lead **${updates.titulo || target.titulo}**${updates.estado ? ` (${updates.estado})` : ''}.`,
      mutated: true,
      batchKey: updates.estado === 'contactado' ? 'contactar_lead' : 'actualizar_lead',
      batchItem: updates.titulo || target.titulo
    };
  }

  if (name === 'eliminar_lead') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden eliminar leads.', mutated: false };
    }
    const target = findLeadInSnapshot(snapshot.leads, args.lead_id, args.query);
    if (!target) return { reply: 'No encontré ese lead.', mutated: false };

    await writeAudit(user, 'Eliminó Lead (Dinamo)', { lead_id: target.id, titulo: target.titulo });
    const { error } = await supabase.from('leads').delete().eq('id', target.id);
    if (error) throw error;

    return {
      reply: `Listo, eliminé el lead **${target.titulo}**.`,
      mutated: true,
      batchKey: 'eliminar_lead',
      batchItem: target.titulo
    };
  }

  if (name === 'lead_a_pendiente') {
    const target = findLeadInSnapshot(snapshot.leads, args.lead_id, args.query);
    if (!target) return { reply: 'No encontré ese lead.', mutated: false };

    const { data: lead } = await supabase.from('leads').select('*').eq('id', target.id).single();
    if (!lead) return { reply: 'No encontré ese lead.', mutated: false };
    if (lead.pendiente_id) {
      return { reply: `El lead **${lead.titulo}** ya tiene un pendiente creado.`, mutated: false };
    }

    let respProfile = null;
    if (isAdminUser && (args.responsable_id || args.responsable_nombre)) {
      const normResp = normalizeMatch(args.responsable_nombre || args.responsable_id);
      if (normResp && !['yo', 'mi', 'self', 'propio'].includes(normResp)) {
        respProfile = findProfileInSnapshot(snapshot.profiles, args.responsable_id, args.responsable_nombre);
        if (!respProfile) {
          return {
            reply: `No encontré a "${args.responsable_nombre || args.responsable_id}" en el equipo activo.`,
            mutated: false
          };
        }
      }
    }

    const fechaLimiteIso = parseCaracasDeadline(args.fecha_limite, args.dias_limite ?? null);
    const titulo = lead.cliente_empresa && !normalizeMatch(lead.titulo).includes(normalizeMatch(lead.cliente_empresa))
      ? `Seguimiento: ${lead.titulo} - ${lead.cliente_empresa}`
      : `Seguimiento: ${lead.titulo}`;
    const descParts = [
      lead.cliente_nombre ? `Contacto: ${lead.cliente_nombre}` : '',
      lead.cliente_telefono ? `Tel: ${lead.cliente_telefono}` : '',
      lead.notas || ''
    ].filter(Boolean);

    const { data: created, error } = await supabase
      .from('pendientes')
      .insert([
        {
          user_id: user.id,
          responsable_id: respProfile ? respProfile.id : user.id,
          responsable_nombre: respProfile ? respProfile.nombre || respProfile.email || '' : user.nombre || '',
          creado_por_nombre: user.nombre || '',
          titulo,
          descripcion: descParts.join(' · '),
          fecha_limite: fechaLimiteIso,
          imagenes: [],
          completado: false
        }
      ])
      .select('id, titulo, responsable_nombre')
      .single();

    if (error) throw error;
    try {
      await supabase
        .from('leads')
        .update({ pendiente_id: String(created.id), updated_at: new Date().toISOString() })
        .eq('id', lead.id);
    } catch {
      // opcional
    }

    await writeAudit(user, 'Creó Pendiente desde Lead (Dinamo)', {
      lead_id: lead.id,
      pendiente_id: created.id
    });

    const assignedOther = respProfile && respProfile.id !== user.id;
    return {
      reply: `Listo, convertí el lead en el pendiente **${created.titulo}**${assignedOther ? ` asignado a **${respProfile.nombre}**` : ''}.`,
      mutated: true,
      createdPendienteId: created.id
    };
  }

  if (name === 'lead_a_levantamiento') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden crear levantamientos desde leads.', mutated: false };
    }
    const target = findLeadInSnapshot(snapshot.leads, args.lead_id, args.query);
    if (!target) return { reply: 'No encontré ese lead.', mutated: false };

    const { data: lead } = await supabase.from('leads').select('*').eq('id', target.id).single();
    if (!lead) return { reply: 'No encontré ese lead.', mutated: false };
    if (lead.levantamiento_id) {
      return { reply: `El lead **${lead.titulo}** ya tiene un levantamiento creado.`, mutated: false };
    }

    let respProfile = null;
    if (args.responsable_id || args.responsable_nombre) {
      respProfile = findProfileInSnapshot(snapshot.profiles, args.responsable_id, args.responsable_nombre);
      if (!respProfile) {
        return {
          reply: `No encontré a "${args.responsable_nombre || args.responsable_id}" en el equipo activo para encargarle el levantamiento.`,
          mutated: false
        };
      }
    }

    const assignedId = respProfile?.id || user.id;
    const assignedName = respProfile?.nombre || user.nombre || '';
    const isDelegated = Boolean(assignedId && assignedId !== user.id);
    const fechaLimiteIso = parseCaracasDeadline(args.fecha_limite, args.dias_limite ?? null);

    if (isDelegated && !fechaLimiteIso) {
      return {
        reply: `Entendido, le encargaré el levantamiento de **${lead.cliente_empresa || lead.titulo}** a **${assignedName}**. ¿Para cuándo debe estar listo?`,
        mutated: false
      };
    }

    const insertRow = {
      cliente_empresa: lead.cliente_empresa || 'Particular',
      cliente_nombre: lead.cliente_nombre || '',
      cliente_telefono: lead.cliente_telefono || '',
      tipo_trabajo: lead.titulo || '',
      notas: lead.notas || '',
      estado: 'pendiente',
      creado_por: user.id,
      responsable_id: assignedId,
      responsable_nombre: assignedName,
      fecha_limite: fechaLimiteIso,
      fotos: []
    };

    let { data: created, error } = await supabase
      .from('levantamientos')
      .insert([insertRow])
      .select('id, cliente_empresa')
      .single();

    if (isMissingFechaLimiteColError(error)) {
      const fallbackRow = stripFechaLimiteWithNoteFallback(insertRow);
      const retry = await supabase
        .from('levantamientos')
        .insert([fallbackRow])
        .select('id, cliente_empresa')
        .single();
      created = retry.data;
      error = retry.error;
    }

    if (error) throw error;
    await supabase
      .from('leads')
      .update({ levantamiento_id: String(created.id), updated_at: new Date().toISOString() })
      .eq('id', lead.id);

    await writeAudit(user, 'Creó Levantamiento desde Lead (Dinamo)', {
      lead_id: lead.id,
      levantamiento_id: created.id,
      responsable: assignedName,
      fecha_limite: fechaLimiteIso
    });

    const limiteTxt = fechaLimiteIso
      ? ` con límite ${new Date(fechaLimiteIso).toLocaleDateString('es-VE', { day: '2-digit', month: 'short', timeZone: 'America/Caracas' })}`
      : '';
    return {
      reply: `Listo, creé el levantamiento para **${created.cliente_empresa}** desde el lead${isDelegated ? ` y se lo encargué a **${assignedName}**${limiteTxt}` : limiteTxt}.`,
      mutated: true
    };
  }

  if (name === 'lead_a_proyecto') {
    if (!isAdminUser) {
      return { reply: 'Solo los administradores y el master pueden crear trabajos desde leads.', mutated: false };
    }
    const target = findLeadInSnapshot(snapshot.leads, args.lead_id, args.query);
    if (!target) return { reply: 'No encontré ese lead.', mutated: false };

    const { data: lead } = await supabase.from('leads').select('*').eq('id', target.id).single();
    if (!lead) return { reply: 'No encontré ese lead.', mutated: false };
    if (lead.proyecto_id) {
      return { reply: `El lead **${lead.titulo}** ya fue convertido en trabajo.`, mutated: false };
    }

    const nowIso = new Date().toISOString();
    const columna = args.columna_destino || 'Sin Asignar';
    const titulo = lead.cliente_empresa && !normalizeMatch(lead.titulo).includes(normalizeMatch(lead.cliente_empresa))
      ? `${lead.titulo} - ${lead.cliente_empresa}`
      : lead.titulo;

    if (columna === 'Sin Asignar') {
      await supabase.from('columnas').upsert([{ nombre: 'Sin Asignar', orden: 0, dias_defecto: 7 }], { onConflict: 'nombre' });
    }
    const { data: created, error } = await supabase
      .from('proyectos')
      .insert([
        {
          titulo,
          cliente_empresa: lead.cliente_empresa || 'Particular',
          cliente_nombre: lead.cliente_nombre || '',
          cliente_telefono: lead.cliente_telefono || '',
          notas: lead.notas || '',
          estado: columna,
          orden: 0,
          fecha_creacion: nowIso,
          fecha_ultima_actualizacion: nowIso,
          materiales: [],
          encargados: buildDefaultLeaders(snapshot.profiles)
        }
      ])
      .select('id, titulo, estado')
      .single();

    if (error) throw error;
    await supabase
      .from('leads')
      .update({ proyecto_id: String(created.id), updated_at: nowIso })
      .eq('id', lead.id);

    if (lead.levantamiento_id) {
      await supabase
        .from('levantamientos')
        .update({ proyecto_id: String(created.id), estado: 'en_proyecto', updated_at: nowIso })
        .eq('id', lead.levantamiento_id);
    }

    return { reply: `Listo, convertí el lead en el trabajo **${created.titulo}** en **${created.estado}**.`, mutated: true };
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

    const levTarget =
      args.levantamiento_id || args.levantamiento_cliente
        ? findLevantamientoInSnapshot(snapshot.levantamientos, args.levantamiento_id, args.levantamiento_cliente)
        : null;

    const levLabel = levTarget
      ? [levTarget.empresa || levTarget.cliente_empresa, levTarget.trabajo || levTarget.tipo_trabajo]
          .filter(Boolean)
          .join(' · ')
      : '';

    const modelDesc = String(args.descripcion || '').trim();
    const rawVoice = String(context?.voiceTranscript || '').trim();
    // Si vino por dictado de voz, preservar siempre la transcripción completa para no perder detalles de audios largos
    let finalDesc = modelDesc;
    if (rawVoice) {
      if (!modelDesc || modelDesc.length < Math.floor(rawVoice.length * 0.75)) {
        finalDesc = rawVoice;
      }
    }

    const isDelegatedLevTask =
      isAdminUser &&
      respProfile &&
      respProfile.id !== user.id &&
      /\blevantamiento\b/i.test(`${titulo} ${finalDesc}`);
    if (isDelegatedLevTask && !fechaLimiteIso) {
      return {
        reply: `Entendido, le asignaré el pendiente de levantamiento a **${respProfile.nombre || respProfile.email}**. ¿Para cuándo debe estar listo?`,
        mutated: false
      };
    }

    const { data: created, error } = await supabase
      .from('pendientes')
      .insert([
        {
          user_id: user.id,
          responsable_id: respProfile ? respProfile.id : user.id,
          responsable_nombre: respProfile ? respProfile.nombre || respProfile.email || '' : user.nombre || '',
          creado_por_nombre: user.nombre || '',
          titulo,
          descripcion: finalDesc,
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
    const respTxt = respProfile && respProfile.id !== user.id ? ` asignado a **${respProfile.nombre}**` : '';
    const levTxt = created.levantamiento_label ? ` vinculado a **${created.levantamiento_label}**` : '';
    return {
      reply: `Listo, anoté el pendiente: **${created.titulo}**${respTxt}${levTxt}${limiteTxt}.`,
      mutated: true,
      createdPendienteId: created.id,
      batchKey: 'crear_pendiente',
      batchItem: created.titulo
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
      mutated: true,
      batchKey: done ? 'completar_pendiente' : 'reabrir_pendiente',
      batchItem: target.titulo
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
    const fechaLimiteIso =
      args.fecha_limite !== undefined && args.fecha_limite !== null
        ? args.fecha_limite === 'null'
          ? null
          : parseCaracasDeadline(args.fecha_limite, null)
        : args.dias_limite !== undefined && args.dias_limite !== null
          ? parseCaracasDeadline(null, args.dias_limite)
          : undefined;

    if (fechaLimiteIso !== undefined) {
      updates.fecha_limite = fechaLimiteIso;
    }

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
      const levTarget = findLevantamientoInSnapshot(
        snapshot.levantamientos,
        args.levantamiento_id,
        args.levantamiento_cliente
      );
      if (levTarget) {
        updates.levantamiento_id = String(levTarget.id);
        updates.levantamiento_label = [
          levTarget.empresa || levTarget.cliente_empresa,
          levTarget.trabajo || levTarget.tipo_trabajo
        ]
          .filter(Boolean)
          .join(' · ');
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
      mutated: true,
      batchKey: 'editar_pendiente',
      batchItem: updates.titulo || target.titulo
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
      mutated: true,
      batchKey: 'eliminar_pendiente',
      batchItem: target.titulo
    };
  }

  return { reply: 'No reconocí esa acción.', mutated: false, unknownTool: true };
}

function formatSpanishList(items = []) {
  const formatted = items.map((item) => `**${item}**`);
  if (formatted.length === 0) return '';
  if (formatted.length === 1) return formatted[0];
  if (formatted.length === 2) return `${formatted[0]} y ${formatted[1]}`;
  return `${formatted.slice(0, -1).join(', ')} y ${formatted[formatted.length - 1]}`;
}

function formatBatchGroupReply(batchKey, entries) {
  const n = entries.length;
  const list = formatSpanishList(entries.map((e) => e.batchItem));
  const metas = entries.map((e) => e.batchMeta).filter(Boolean);
  const sameMeta = metas.length === n && new Set(metas).size === 1 ? metas[0] : null;

  switch (batchKey) {
    case 'eliminar_pendiente':
      return `Listo, eliminé los ${n} pendientes mencionados: ${list}.`;
    case 'completar_pendiente':
      return `Listo, marqué como completados los ${n} pendientes: ${list}.`;
    case 'reabrir_pendiente':
      return `Listo, reabrí los ${n} pendientes: ${list}.`;
    case 'crear_pendiente':
      return `Listo, anoté los ${n} pendientes: ${list}.`;
    case 'editar_pendiente':
      return `Listo, actualicé los ${n} pendientes: ${list}.`;
    case 'eliminar_propuesta':
      return `Listo, eliminé las ${n} propuestas mencionadas: ${list}.`;
    case 'eliminar_levantamiento':
      return `Listo, eliminé los ${n} levantamientos mencionados: ${list}.`;
    case 'eliminar_lead':
      return `Listo, eliminé los ${n} leads mencionados: ${list}.`;
    case 'contactar_lead':
      return `Listo, marqué como contactados los ${n} leads: ${list}.`;
    case 'actualizar_lead':
      return `Listo, actualicé los ${n} leads: ${list}.`;
    case 'crear_lead':
      return `Listo, registré los ${n} leads: ${list}.`;
    case 'agregar_compra_general':
      return `Listo, agregué ${n} ítems a compras de Global's: ${list}.`;
    case 'marcar_compra_general_comprada':
      return `Listo, marqué como comprados ${n} ítems: ${list}.`;
    case 'eliminar_compra_general':
      return `Listo, eliminé ${n} ítems de compras: ${list}.`;
    case 'mover_proyecto':
      if (sameMeta) return `Listo, moví los ${n} trabajos a **${sameMeta}**: ${list}.`;
      return `Listo, moví ${n} trabajos: ${formatSpanishList(
        entries.map((e) => (e.batchMeta ? `${e.batchItem} (${e.batchMeta})` : e.batchItem))
      )}.`;
    case 'crear_proyecto':
      return `Listo, creé los ${n} trabajos: ${list}.`;
    case 'editar_proyecto':
      return `Listo, actualicé los ${n} trabajos: ${list}.`;
    case 'agregar_material':
      return sameMeta
        ? `Listo, agregué ${n} materiales a **${sameMeta}**: ${list}.`
        : `Listo, agregué ${n} materiales: ${list}.`;
    case 'marcar_material_comprado':
      return `Listo, marqué como comprados ${n} materiales${sameMeta ? ` en **${sameMeta}**` : ''}: ${list}.`;
    case 'desmarcar_material_comprado':
      return `Listo, marqué como pendientes ${n} materiales${sameMeta ? ` en **${sameMeta}**` : ''}: ${list}.`;
    case 'actualizar_hito':
      return `Listo, actualicé los ${n} trabajos: ${list}.`;
    default:
      return entries.map((e) => e.reply).join(' ');
  }
}

function formatConsolidatedToolReplies(results = []) {
  const groups = new Map();
  const segments = [];

  for (const res of results) {
    if (res?.mutated && res?.batchKey && res?.batchItem) {
      if (!groups.has(res.batchKey)) {
        const list = [];
        groups.set(res.batchKey, list);
        segments.push({ type: 'group', key: res.batchKey, list });
      }
      groups.get(res.batchKey).push(res);
    } else if (res?.reply) {
      segments.push({ type: 'single', reply: res.reply });
    }
  }

  return segments
    .map((seg) => {
      if (seg.type === 'single') return seg.reply;
      if (seg.list.length === 1) return seg.list[0].reply;
      return formatBatchGroupReply(seg.key, seg.list);
    })
    .filter(Boolean)
    .join(' ');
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

export async function processDinamoMessage({ user, message, reset = false, voiceTranscript = null }) {
  console.log(`[DINAMO] Nueva orden de ${user.nombre || user.email}: "${message}"`);
  if (reset) sessions.delete(user.id);

  const entry = sessions.get(user.id) || { history: [], updatedAt: Date.now() };
  const snapshot = await buildLiveSnapshot(user);
  const systemInstruction = buildSystemInstruction(user, snapshot);

  const { parsed, model } = await callModelCascade({
    systemInstruction,
    history: entry.history,
    userMessage: message
  });

  let toolList = [];
  if (Array.isArray(parsed?.tools)) {
    toolList = parsed.tools.map(normalizeToolCall).filter(Boolean);
  } else if (parsed?.tool) {
    const single = normalizeToolCall(parsed.tool);
    if (single) toolList = [single];
  }

  let finalReply = parsed?.reply || '';
  let mutated = false;
  const createdPendienteIds = [];

  if (toolList.length > 0) {
    const results = [];
    for (const t of toolList) {
      try {
        const res = await executeTool(t, user, snapshot, { voiceTranscript });
        results.push(res);
        if (res.mutated) mutated = true;
        if (res.createdPendienteId) createdPendienteIds.push(res.createdPendienteId);
      } catch (err) {
        console.error(`[DINAMO] Error en tool "${t.name}":`, err.message);
        results.push({
          reply: `No pude completar "${t.name}": ${err.message}`,
          mutated: false
        });
      }
    }

    const allUnknown = results.length > 0 && results.every((r) => r.unknownTool);
    const allCreatedPropuestas = results.length > 0 && results.every((r) => r.createdPropuesta);

    if (allUnknown && !mutated && parsed?.reply && String(parsed.reply).trim()) {
      finalReply = String(parsed.reply).trim();
    } else if (allCreatedPropuestas && results.length > 1) {
      finalReply = `Listo, creé ${results.length} propuestas separadas: ${results.map((r) => r.reply).join(' · ')}.`;
    } else if (allCreatedPropuestas && results.length === 1) {
      finalReply = `Listo, creé la propuesta ${results[0].reply}.`;
    } else {
      finalReply = formatConsolidatedToolReplies(results);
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

  if (!sessions.has(user.id) && sessions.size >= MAX_SESSIONS) {
    const oldestUserId = sessions.keys().next().value;
    if (oldestUserId !== undefined) sessions.delete(oldestUserId);
  }
  sessions.set(user.id, { history: nextHistory, updatedAt: Date.now() });

  return { reply: finalReply, model, mutated, createdPendienteIds };
}
