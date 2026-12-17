import { Router } from 'express';
import { env } from '../config/env.js';
import { supabase } from '../config/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { generateWithCascade, checkAiRateLimit, safeParseJson, transcribeAudioBuffer } from '../services/ai.js';
import { processDinamoMessage, resetDinamoUserSession } from '../services/dinamo.js';
import { getSystemConfig } from '../services/systemConfig.js';

const router = Router();

const COO_REPORTS_CONFIG_ID = 'coo_reports';
const COO_COOLDOWN_DAYS = 15;
const COO_COOLDOWN_MS = COO_COOLDOWN_DAYS * 86400000;
const VALID_COO_PERIODS = ['30d', '90d', 'all'];

function sanitizeCooPeriod(raw) {
  const clean = String(raw || '').toLowerCase().trim();
  if (clean === 'month') return '30d';
  return VALID_COO_PERIODS.includes(clean) ? clean : '30d';
}

async function loadCooReportsCache() {
  try {
    const { data, error } = await supabase
      .from('app_config')
      .select('config')
      .eq('id', COO_REPORTS_CONFIG_ID)
      .maybeSingle();
    if (error || !data?.config || typeof data.config !== 'object') return {};
    return data.config;
  } catch {
    return {};
  }
}

async function saveCooReportsCache(cacheObj, updatedBy = null) {
  try {
    await supabase.from('app_config').upsert({
      id: COO_REPORTS_CONFIG_ID,
      config: cacheObj,
      updated_by: updatedBy || null,
      updated_at: new Date().toISOString()
    });
  } catch (err) {
    console.warn('[COO REPORT] No se pudo guardar caché en app_config:', err.message);
  }
}

function buildCooPeriodStatus(entry, isMaster) {
  if (!entry || !entry.report || !entry.generated_at) {
    return {
      has_report: false,
      can_generate: true,
      report: null,
      model: null,
      generated_at: null,
      generated_by_name: null,
      next_available_at: null,
      days_remaining: 0
    };
  }

  const genMs = new Date(entry.generated_at).getTime();
  if (Number.isNaN(genMs)) {
    return {
      has_report: true,
      can_generate: true,
      report: entry.report,
      model: entry.model || null,
      generated_at: entry.generated_at,
      generated_by_name: entry.generated_by_name || null,
      next_available_at: null,
      days_remaining: 0
    };
  }

  const nextMs = genMs + COO_COOLDOWN_MS;
  const remainingMs = Math.max(0, nextMs - Date.now());
  const daysRemaining = remainingMs > 0 ? Math.ceil(remainingMs / 86400000) : 0;

  return {
    has_report: true,
    can_generate: Boolean(isMaster) || remainingMs === 0,
    report: entry.report,
    model: entry.model || null,
    generated_at: entry.generated_at,
    generated_by_name: entry.generated_by_name || null,
    next_available_at: new Date(nextMs).toISOString(),
    days_remaining: daysRemaining
  };
}

router.post('/generate-title', requireAuth, async (req, res) => {
  try {
    if (!checkAiRateLimit()) {
      return res.status(429).json({ error: 'Demasiadas solicitudes de IA. Intenta en 1 minuto.' });
    }

    const { cliente_empresa, cliente_nombre, notas } = req.body;
    const prompt = `Actúa como gestor de proyectos de publicidad exterior e interior. Genera un título corto y directo (máximo 6 palabras) con formato "[Tipo de trabajo] - [Empresa]".
Empresa: ${cliente_empresa || 'Desconocida'}
Contacto: ${cliente_nombre || 'Desconocido'}
Descripción: ${notas || 'Sin descripción'}
Devuelve ÚNICAMENTE el título, sin comillas ni punto final.`;

    const { text } = await generateWithCascade({ prompt });
    const title = text.trim().replace(/^["']|["']$/g, '');
    res.json({ title: title || `Proyecto - ${cliente_empresa || 'Nuevo'}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post(
  '/parse-project',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'asistente_operaciones', 'ventas'),
  async (req, res) => {
    try {
      if (!checkAiRateLimit()) {
        return res.status(429).json({ error: 'Límite temporal de IA alcanzado.' });
      }

      const { prompt, estados = [], estadoPredefinido = null } = req.body;
      if (!prompt || !String(prompt).trim()) {
        return res.status(400).json({ error: 'El texto a analizar es obligatorio.' });
      }

      const columnasStr = estados.length > 0
        ? estados.join(', ')
        : 'Sin Asignar';

      const defaultEstado = estadoPredefinido || 'Sin Asignar';

      const systemInstruction = `Eres un asistente de clasificación de proyectos para Global's.
Devuelve SOLO un objeto JSON válido con esta estructura:
{
  "titulo": "[Tipo de trabajo] - [Nombre de la empresa]",
  "cliente_nombre": "Nombre de la persona de contacto o cadena vacía",
  "cliente_empresa": "Nombre de la empresa o local",
  "cliente_telefono": "Teléfono (solo números y +), o cadena vacía",
  "notas": "Descripción completa del requerimiento",
  "estado": "Una de: ${columnasStr} (por defecto '${defaultEstado}')",
  "fecha_entrega": "YYYY-MM-DD interpretando fechas en formato Día/Mes/Año, o null"
}`;

      const { text } = await generateWithCascade({
        systemInstruction,
        prompt: String(prompt),
        jsonMode: true
      });

      const parsed = safeParseJson(text);
      if (!parsed) {
        return res.status(502).json({ error: 'La IA no devolvió un JSON válido.' });
      }

      res.json({ project: parsed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.get(
  '/coo-report',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'),
  async (req, res) => {
    try {
      const isMaster = req.user?.rol === 'master';
      const cache = await loadCooReportsCache();
      const periods = {};
      for (const p of VALID_COO_PERIODS) {
        periods[p] = buildCooPeriodStatus(cache[p], isMaster);
      }
      res.json({
        cooldown_days: COO_COOLDOWN_DAYS,
        is_master: isMaster,
        periods
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.post(
  '/coo-report',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'),
  async (req, res) => {
    try {
      const isMaster = req.user?.rol === 'master';
      const periodKey = sanitizeCooPeriod(req.body?.period);
      const cache = await loadCooReportsCache();
      const existingStatus = buildCooPeriodStatus(cache[periodKey], isMaster);

      if (!isMaster && !existingStatus.can_generate) {
        return res.status(429).json({
          error: `Ya existe un análisis reciente para este período. Disponible nuevamente en ${existingStatus.days_remaining} día(s).`,
          period: periodKey,
          is_master: false,
          ...existingStatus
        });
      }

      if (!checkAiRateLimit()) {
        return res.status(429).json({ error: 'Límite temporal de IA alcanzado.' });
      }

      const { summaryPrompt } = req.body;
      if (!summaryPrompt) {
        return res.status(400).json({ error: 'Faltan métricas operativas para analizar.' });
      }

      const { text, model } = await generateWithCascade({
        systemInstruction: `Eres el Director de Operaciones y Estrategia Comercial de Global's (publicidad exterior e interior).
Recibes métricas reales del período seleccionado sobre los módulos activos: atención de leads, levantamientos técnicos, ritmo y aprobación de diseños (y rendimiento por diseñador), cumplimiento de pendientes, compras generales, cuellos de botella en vivo y evolución mensual de 6 meses.
NUNCA menciones trabajos, proyectos, producción, instalación ni cobranza.
NO repitas los números tal cual ni hagas resúmenes de relleno. Interpreta qué está frenando la operación o las ventas y sé directo (máximo 180 palabras). Estructura tu respuesta en 3 bloques cortos:
1. **Diagnóstico del período** (dónde se pierde atención de leads, ritmo de levantamientos, aprobación de diseños o cumplimiento de pendientes).
2. **Cuello de botella crítico hoy** (qué destrabar primero entre leads, campo/levantamientos, diseño, pendientes o compras).
3. **3 decisiones concretas esta semana** (accionables y medibles).`,
        prompt: String(summaryPrompt),
        maxTokens: 700
      });

      const entry = {
        report: text,
        model,
        generated_at: new Date().toISOString(),
        generated_by: req.user?.id || null,
        generated_by_name: req.user?.nombre || req.user?.email || 'Dirección'
      };

      const nextCache = { ...cache, [periodKey]: entry };
      await saveCooReportsCache(nextCache, req.user?.id);

      const finalStatus = buildCooPeriodStatus(entry, isMaster);
      res.json({
        period: periodKey,
        is_master: isMaster,
        ...finalStatus
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.post(
  '/dinamo',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'),
  async (req, res) => {
    try {
      if (!checkAiRateLimit()) {
        return res.status(429).json({ error: 'Demasiadas consultas seguidas. Espera un momento.' });
      }

      const { message, reset = false, voiceTranscript = null } = req.body;
      if (!message || !String(message).trim()) {
        return res.status(400).json({ error: 'El mensaje está vacío.' });
      }

      const result = await processDinamoMessage({
        user: req.user,
        message: String(message).trim(),
        reset: Boolean(reset),
        voiceTranscript: voiceTranscript ? String(voiceTranscript).trim() : null
      });

      res.json(result);
    } catch (err) {
      console.error('[DINAMO ROUTE] Error:', err.message);
      res.status(500).json({ error: 'Mis sistemas están saturados en este momento. Intenta de nuevo.' });
    }
  }
);

router.post(
  '/dinamo/reset',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'),
  (req, res) => {
    resetDinamoUserSession(req.user.id);
    res.json({ ok: true });
  }
);

router.post('/tts', requireAuth, async (req, res) => {
  try {
    if (!checkAiRateLimit()) {
      return res.status(429).json({ error: 'Límite temporal de audio alcanzado.' });
    }
    const { input } = req.body;
    if (!input || !String(input).trim()) {
      return res.status(400).json({ error: 'Texto vacío.' });
    }
    if (env.geminiKeys.length === 0) {
      return res.status(500).json({ error: 'Falta GEMINI_API_KEY en el servidor.' });
    }

    const cfg = await getSystemConfig();
    const ttsModel = cfg.gemini_tts_model || 'gemini-3.8-flash-lite-tts';
    const ttsVoice = cfg.gemini_tts_voice || 'Puck';
    const cleanInput = String(input).replace(/\s+/g, ' ').trim();
    const directedText = `Lee en español latinoamericano neutro con voz constante y natural, sin cambiar nunca al inglés:\n${cleanInput}`;
    const buildReqBody = (includeLangCode) => ({
      contents: [{ parts: [{ text: directedText }] }],
      generationConfig: {
        temperature: 0.1,
        responseModalities: ['AUDIO'],
        speechConfig: {
          ...(includeLangCode ? { languageCode: 'es-419' } : {}),
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: ttsVoice }
          }
        }
      }
    });

    let lastStatus = 500;
    for (const apiKey of env.geminiKeys) {
      for (const includeLangCode of [true, false]) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${ttsModel}:generateContent?key=${apiKey}`;
          const response = await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(14000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildReqBody(includeLangCode))
          });

          if (!response.ok) {
            lastStatus = response.status;
            if (response.status === 400 && includeLangCode) continue;
            if (response.status === 503) return res.status(503).json({ error: 'No se pudo generar audio TTS.' });
            break;
          }

          const data = await response.json();
          const inlineData = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
          if (!inlineData?.data) break;

          const audioBuffer = Buffer.from(inlineData.data, 'base64');
          res.setHeader('Content-Type', inlineData.mimeType || 'audio/wav');
          res.setHeader('Content-Length', audioBuffer.length);
          return res.status(200).send(audioBuffer);
        } catch {
          break;
        }
      }
    }

    return res.status(lastStatus === 503 ? 503 : 502).json({ error: 'No se pudo generar audio TTS.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/transcribe', requireAuth, async (req, res) => {
  try {
    if (!checkAiRateLimit()) {
      return res.status(429).json({ error: 'Límite temporal de transcripción alcanzado.' });
    }
    const { audioBase64, mimeType = 'audio/webm' } = req.body;
    if (!audioBase64) {
      return res.status(400).json({ error: 'audioBase64 es obligatorio.' });
    }

    const audioBuffer = Buffer.from(audioBase64, 'base64');
    const result = await transcribeAudioBuffer({
      audioBuffer,
      mimeType,
      promptHint: "Global's, pendiente, levantamiento, presupuesto, valla, corpóreo, rótulo, diseño, instalación, materiales, fechas y nombres de empleados."
    });

    if (result?.text) {
      return res.json(result);
    }

    return res.status(502).json({ error: 'No se pudo transcribir el audio.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

function getCaracasDateStr(offsetDays = 0) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(Date.now() + offsetDays * 86400000));
}

function getCaracasWeekday(offsetDays = 0) {
  return new Intl.DateTimeFormat('es-VE', {
    timeZone: 'America/Caracas',
    weekday: 'long'
  }).format(new Date(Date.now() + offsetDays * 86400000)).toLowerCase();
}

function buildShortCaracasCalendar() {
  const todayStr = getCaracasDateStr(0);
  const todayMid = new Date(`${todayStr}T12:00:00-04:00`);
  const jsDay = todayMid.getUTCDay();
  const isoDow = jsDay === 0 ? 7 : jsDay;

  const next14 = [];
  for (let i = 0; i <= 14; i++) {
    const label = i === 0 ? 'HOY' : i === 1 ? 'MAÑANA' : getCaracasWeekday(i);
    next14.push(`${label} (${getCaracasWeekday(i)}) = ${getCaracasDateStr(i)}`);
  }

  const daysToNextMonday = 8 - isoDow;
  const nextWeekWed = getCaracasDateStr(daysToNextMonday + 2);
  const twoWeeksWed = getCaracasDateStr(daysToNextMonday + 9);
  const threeWeeksWed = getCaracasDateStr(daysToNextMonday + 16);

  const [y, m] = todayStr.split('-').map(Number);
  const nextMonthDate = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 16, 0, 0));
  while (nextMonthDate.getUTCDay() !== 3) {
    nextMonthDate.setUTCDate(nextMonthDate.getUTCDate() + 1);
  }
  const nextMonthWed = nextMonthDate.toISOString().slice(0, 10);

  return `CALENDARIO EXACTO (America/Caracas):
- Próximos 15 días: ${next14.join(' | ')}
- Fechas ambiguas (usar MIÉRCOLES como mitad de semana):
  * "la semana que viene" / "próxima semana" -> ${nextWeekWed}
  * "en dos semanas" / "dentro de dos semanas" -> ${twoWeeksWed}
  * "en tres semanas" / "dentro de tres semanas" -> ${threeWeeksWed}
  * "el mes que viene" / "próximo mes" -> ${nextMonthWed}`;
}

function normalizeMatchText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function phoneticFoldEs(str) {
  return normalizeMatchText(str)
    .replace(/qu(?=[ei])/g, 'k')
    .replace(/c(?=[aou])/g, 'k')
    .replace(/c(?=[ei])/g, 's')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/ll/g, 'y')
    .replace(/h/g, '');
}

function matchProfileByName(profiles = [], rawName = null) {
  const needle = normalizeMatchText(rawName);
  if (!needle) return null;

  const direct =
    profiles.find((p) => normalizeMatchText(p.nombre) === needle) ||
    profiles.find((p) => normalizeMatchText(p.nombre).includes(needle)) ||
    profiles.find((p) => normalizeMatchText(p.email).includes(needle));
  if (direct) return direct;

  const tokens = needle.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length > 0) {
    const byTokens = profiles.find((p) => {
      const pTokens = normalizeMatchText(p.nombre).split(/\s+/);
      return tokens.every((nt) => pTokens.some((pt) => pt.startsWith(nt)));
    });
    if (byTokens) return byTokens;
  }

  const folded = phoneticFoldEs(needle);
  if (folded.length >= 3) {
    return (
      profiles.find((p) => phoneticFoldEs(p.nombre) === folded) ||
      profiles.find((p) => phoneticFoldEs(p.nombre).includes(folded)) ||
      null
    );
  }
  return null;
}

router.post('/parse-pendiente', requireAuth, async (req, res) => {
  try {
    const transcript = String(req.body?.transcript || '').trim();
    if (!transcript) {
      return res.status(400).json({ error: 'La transcripción está vacía.' });
    }

    const canAssign = ['master', 'direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'].includes(
      req.user?.rol
    );

    let profiles = [];
    if (canAssign) {
      const { data: profData } = await supabase
        .from('profiles')
        .select('id, nombre, email, cargo, rol')
        .eq('activo', true)
        .neq('rol', 'pendiente');
      profiles = profData || [];
    }

    const fallbackTitle = transcript.length > 72
      ? `${transcript.slice(0, 69).trim()}...`
      : transcript;

    const buildFallback = () => ({
      titulo: fallbackTitle,
      nota: transcript,
      fecha_limite: null,
      needs_date: true,
      responsable_id: null,
      responsable_nombre: null
    });

    if (!checkAiRateLimit()) {
      return res.json(buildFallback());
    }

    const equipoLine = canAssign && profiles.length > 0
      ? `\nEquipo activo: ${JSON.stringify(profiles.map((p) => ({ nombre: p.nombre || p.email, cargo: p.cargo || p.rol })))}`
      : '';

    const systemInstruction = `Eres un asistente dedicado exclusivamente a extraer un recordatorio/pendiente desde un audio dictado en español en Global's.
${buildShortCaracasCalendar()}${equipoLine}

Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
{
  "titulo": "Título corto y claro de la tarea (máximo 8-10 palabras, SIN saludos ni el nombre del empleado al inicio)",
  "nota": "Detalle completo e indicaciones mencionadas en el audio (sin inventar nada)",
  "fecha_limite": "YYYY-MM-DD si el usuario mencionó una fecha o plazo temporal usando el CALENDARIO EXACTO, o null si NO mencionó fecha",
  "responsable_nombre": "Nombre de la persona del Equipo a quien va dirigido si se mencionó alguna, o null"
}

REGLA CRÍTICA SOBRE FECHA:
- Si el usuario NO mencionó fecha ni plazo temporal en el audio, devuelve SIEMPRE "fecha_limite": null. Nunca inventes una fecha por defecto.
- Si mencionó un día ("hoy", "mañana", "el lunes", "el viernes") o plazo ambiguo ("la semana que viene", "en dos semanas"), calcula el YYYY-MM-DD exacto del CALENDARIO EXACTO.
- Si la tarea trata de hacer un levantamiento técnico, conserva la palabra "Levantamiento" al inicio del título (ej. "Levantamiento: Farmatodo").`;

    let parsed = null;
    try {
      const { text } = await generateWithCascade({
        systemInstruction,
        prompt: transcript,
        jsonMode: true,
        maxTokens: 350
      });
      parsed = safeParseJson(text);
    } catch (aiErr) {
      console.warn('[PARSE PENDIENTE] Fallback sin IA:', aiErr.message);
    }

    if (!parsed || typeof parsed !== 'object') {
      return res.json(buildFallback());
    }

    const titulo = String(parsed.titulo || '').trim() || fallbackTitle;
    const rawNota = String(parsed.nota || '').trim();
    const nota = (!rawNota || rawNota.length < Math.floor(transcript.length * 0.75))
      ? transcript
      : rawNota;

    const rawFecha = String(parsed.fecha_limite || '').trim();
    const fecha_limite = /^\d{4}-\d{2}-\d{2}$/.test(rawFecha) ? rawFecha : null;

    let responsable_id = null;
    let responsable_nombre = null;
    if (canAssign && parsed.responsable_nombre) {
      const normResp = normalizeMatchText(parsed.responsable_nombre);
      if (normResp && !['yo', 'mi', 'self', 'propio'].includes(normResp)) {
        const matched = matchProfileByName(profiles, parsed.responsable_nombre);
        if (matched && String(matched.id) !== String(req.user?.id)) {
          responsable_id = matched.id;
          responsable_nombre = matched.nombre || matched.email;
        }
      }
    }

    return res.json({
      titulo,
      nota,
      fecha_limite,
      needs_date: !fecha_limite,
      responsable_id,
      responsable_nombre
    });
  } catch (err) {
    console.error('[PARSE PENDIENTE] Error:', err.message);
    const transcript = String(req.body?.transcript || '').trim();
    return res.json({
      titulo: transcript.slice(0, 72) || 'Nuevo pendiente',
      nota: transcript,
      fecha_limite: null,
      needs_date: true,
      responsable_id: null,
      responsable_nombre: null
    });
  }
});

export default router;
