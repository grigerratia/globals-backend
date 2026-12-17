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
Recibes métricas reales del período seleccionado: conversión de leads, tasa y tiempo de aprobación de diseño, velocidad y puntualidad de entrega, cobranza (trabajos pagados vs por cobrar), cuellos de botella en vivo y promedio mensual de 6 meses.
NO repitas los números tal cual ni hagas resúmenes de relleno. Interpreta qué está frenando el crecimiento o la caja y sé directo (máximo 180 palabras). Estructura tu respuesta en 3 bloques cortos:
1. **Diagnóstico del período** (dónde se pierde conversión, tiempo o dinero).
2. **Cuello de botella crítico hoy** (qué destrabar primero en ventas, diseño, compras o cobranza).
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
    const reqBody = {
      contents: [{ parts: [{ text: String(input) }] }],
      generationConfig: {
        temperature: 0.1,
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: ttsVoice }
          }
        }
      }
    };

    let lastStatus = 500;
    for (const apiKey of env.geminiKeys) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${ttsModel}:generateContent?key=${apiKey}`;
        const response = await fetch(url, {
          method: 'POST',
          signal: AbortSignal.timeout(9000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody)
        });

        if (!response.ok) {
          lastStatus = response.status;
          if (response.status === 503) break;
          continue;
        }

        const data = await response.json();
        const inlineData = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (!inlineData?.data) continue;

        const audioBuffer = Buffer.from(inlineData.data, 'base64');
        res.setHeader('Content-Type', inlineData.mimeType || 'audio/wav');
        res.setHeader('Content-Length', audioBuffer.length);
        return res.status(200).send(audioBuffer);
      } catch {
        continue;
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

export default router;
