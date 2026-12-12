import { Router } from 'express';
import { env } from '../config/env.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { generateWithCascade, checkAiRateLimit, safeParseJson } from '../services/ai.js';
import { processDinamoMessage, resetDinamoUserSession } from '../services/dinamo.js';
import { getSystemConfig } from '../services/systemConfig.js';

const router = Router();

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
        : 'Levantamiento Técnico, Diseño y Aprobación, Logística y Materiales, En Fabricación, Instalación y Montaje, Entregado y Cerrado';

      const defaultEstado = estadoPredefinido || estados[0] || 'Levantamiento Técnico';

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

router.post(
  '/coo-report',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'asistente_operaciones'),
  async (req, res) => {
    try {
      if (!checkAiRateLimit()) {
        return res.status(429).json({ error: 'Límite temporal de IA alcanzado.' });
      }

      const { summaryPrompt } = req.body;
      if (!summaryPrompt) {
        return res.status(400).json({ error: 'Faltan métricas operativas para analizar.' });
      }

      const { text, model } = await generateWithCascade({
        systemInstruction: `Eres el Director de Operaciones y Estrategia Comercial de Global's (publicidad exterior e interior).
Analiza el estado completo del negocio: Leads (captación WhatsApp/manual), Levantamientos, Diseños/Propuestas, Trabajos en curso, Compras/Presupuestos y Pendientes.
Sé directo, ejecutivo y sin relleno corporativo (máximo 180 palabras). Estructura tu respuesta en 3 bloques breves con viñetas:
1. **Cuello de botella principal** (comercial, diseño, compras o entregas).
2. **Prioridades hoy** (qué leads, propuestas, trabajos o compras destrabar ya).
3. **3 acciones concretas esta semana** (claras y medibles).`,
        prompt: String(summaryPrompt),
        maxTokens: 700
      });

      res.json({ report: text, model });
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

      const { message, reset = false } = req.body;
      if (!message || !String(message).trim()) {
        return res.status(400).json({ error: 'El mensaje está vacío.' });
      }

      const result = await processDinamoMessage({
        user: req.user,
        message: String(message).trim(),
        reset: Boolean(reset)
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

    const cfg = await getSystemConfig();
    const audioBuffer = Buffer.from(audioBase64, 'base64');

    if (env.groqApiKey) {
      try {
        const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm';
        const formData = new FormData();
        formData.append('file', new Blob([audioBuffer], { type: mimeType }), `audio.${ext}`);
        formData.append('model', cfg.groq_whisper_model || 'whisper-large-v3-turbo');
        formData.append('language', 'es');
        formData.append('prompt', "Global's, pendiente, levantamiento, presupuesto, valla, corpóreo, rótulo, diseño, instalación, materiales.");

        const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          signal: AbortSignal.timeout(12000),
          headers: { Authorization: `Bearer ${env.groqApiKey}` },
          body: formData
        });

        if (groqRes.ok) {
          const groqData = await groqRes.json();
          if (groqData?.text?.trim()) {
            return res.json({ text: groqData.text.trim(), provider: 'groq' });
          }
        }
      } catch (err) {
        console.warn('[TRANSCRIBE] Falló Groq, intentando Gemini:', err.message);
      }
    }

    const transcribeModel = cfg.gemini_transcribe_model || 'gemini-3.5-transcribe';
    for (const apiKey of env.geminiKeys) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${transcribeModel}:generateContent?key=${apiKey}`;
        const gemRes = await fetch(url, {
          method: 'POST',
          signal: AbortSignal.timeout(12000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { inlineData: { mimeType, data: audioBase64 } },
                {
                  text: 'Transcribe exactamente en español lo que dice la persona, incluso si la voz suena baja o un poco alejada del micrófono. Contexto: empresa de publicidad exterior Global\'s (pendientes, levantamientos, vallas, corpóreos, diseños, presupuestos, fechas y nombres de empleados). Devuelve ÚNICAMENTE la transcripción literal limpia, sin comentarios ni comillas.'
                }
              ]
            }]
          })
        });

        if (gemRes.status === 503) break;
        if (gemRes.ok) {
          const data = await gemRes.json();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (text) return res.json({ text, provider: 'gemini' });
        }
      } catch {
        continue;
      }
    }

    return res.status(502).json({ error: 'No se pudo transcribir el audio.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
