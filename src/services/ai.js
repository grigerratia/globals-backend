import { GoogleGenerativeAI } from '@google/generative-ai';
import { env } from '../config/env.js';
import {
  getSystemConfig,
  getGeminiLowThinkingConfig,
  isThinkingConfigError
} from './systemConfig.js';

const globalAiRequests = [];
const MAX_RPM = 30;
const DEFAULT_MODEL_TIMEOUT_MS = 12000;
const MAX_COOLDOWN_ENTRIES = 100;

const modelCooldowns = new Map();
const geminiKeyCooldowns = new Map();
let stickyGoogleKeyIndex = 0;

function trimMapToLimit(map, limit = MAX_COOLDOWN_ENTRIES) {
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function isModelInCooldown(provider, id) {
  const key = `${provider}:${id}`;
  const entry = modelCooldowns.get(key);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    modelCooldowns.delete(key);
    return false;
  }
  return true;
}

export function markModelFailure(provider, id, errMsg = '') {
  const msg = String(errMsg || '');
  const isPermanentLike =
    /404|not found|does not exist|you do not have access|permission denied|unsupported/i.test(msg);
  const isTransient =
    /429|503|500|quota|exhausted|timeout|abort|overloaded|unavailable/i.test(msg);
  const durationMs = isPermanentLike ? 600_000 : isTransient ? 90_000 : 45_000;

  const key = `${provider}:${id}`;
  modelCooldowns.set(key, {
    until: Date.now() + durationMs,
    reason: msg.slice(0, 120)
  });
  trimMapToLimit(modelCooldowns);
}

export function markModelSuccess(provider, id) {
  modelCooldowns.delete(`${provider}:${id}`);
}

export function pickHealthyCascade(cascade = []) {
  if (!Array.isArray(cascade) || cascade.length === 0) return [];
  const healthy = cascade.filter((m) => !isModelInCooldown(m.provider, m.id));
  if (healthy.length > 0) return healthy;
  // Fail-open: si todos entraron en cooldown, limpiar para no bloquear nunca la app
  modelCooldowns.clear();
  return [...cascade];
}

export function getNextHealthyGeminiKeyIndex(triedSet = new Set()) {
  const total = env.geminiKeys.length;
  if (total === 0) return -1;
  if (stickyGoogleKeyIndex >= total) stickyGoogleKeyIndex = 0;

  const now = Date.now();
  // 1) Buscar primero una llave no probada que no esté en cooldown
  for (let offset = 0; offset < total; offset++) {
    const idx = (stickyGoogleKeyIndex + offset) % total;
    if (triedSet.has(idx)) continue;
    const until = geminiKeyCooldowns.get(idx);
    if (!until || now >= until) {
      if (until) geminiKeyCooldowns.delete(idx);
      return idx;
    }
  }
  // 2) Fallback: primera llave aún no probada en este ciclo
  for (let offset = 0; offset < total; offset++) {
    const idx = (stickyGoogleKeyIndex + offset) % total;
    if (!triedSet.has(idx)) return idx;
  }
  return -1;
}

export function markGeminiKeyFailure(keyIdx, errMsg = '') {
  const total = env.geminiKeys.length;
  if (total === 0 || keyIdx < 0) return;
  const msg = String(errMsg || '');
  const isInvalidKey = /403|api key not valid|permission/i.test(msg);
  const durationMs = isInvalidKey ? 600_000 : 90_000;
  geminiKeyCooldowns.set(keyIdx, Date.now() + durationMs);
  stickyGoogleKeyIndex = (keyIdx + 1) % total;
}

export function markGeminiKeySuccess(keyIdx) {
  if (keyIdx < 0) return;
  geminiKeyCooldowns.delete(keyIdx);
  stickyGoogleKeyIndex = keyIdx;
}

export function checkAiRateLimit() {
  const now = Date.now();
  while (globalAiRequests.length > 0 && now - globalAiRequests[0] > 60000) {
    globalAiRequests.shift();
  }
  if (globalAiRequests.length >= MAX_RPM) return false;
  globalAiRequests.push(now);
  return true;
}

function withTimeout(promise, ms, label = 'Timeout del modelo') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (${ms / 1000}s)`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function getModelCascade() {
  const cfg = await getSystemConfig();
  const geminiList = (cfg.gemini_models || []).map((id) => ({ id, provider: 'google' }));
  const cohereList = env.cohereApiKey
    ? (cfg.cohere_models || []).map((id) => ({ id, provider: 'cohere' }))
    : [];
  const groqList = env.groqApiKey
    ? (cfg.groq_models || []).map((id) => ({ id, provider: 'groq' }))
    : [];

  return {
    timeoutMs: (cfg.ai_timeout_seconds || 10) * 1000,
    cascade: [...geminiList.slice(0, 2), ...cohereList, ...geminiList.slice(2), ...groqList]
  };
}

export async function generateWithCascade({
  systemInstruction,
  prompt,
  history = [],
  jsonMode = false,
  timeoutMs = null,
  maxTokens = null
}) {
  const runtime = await getModelCascade();
  const cascade = pickHealthyCascade(runtime.cascade);
  const effectiveTimeoutMs = timeoutMs || runtime.timeoutMs || DEFAULT_MODEL_TIMEOUT_MS;
  if (cascade.length === 0) {
    throw new Error('No hay modelos ni claves de IA configuradas en el servidor.');
  }

  let lastError = null;

  for (let i = 0; i < cascade.length; i++) {
    const currentModel = cascade[i];
    const triedGoogleKeys = new Set();

    while (true) {
      let currentKeyIdx = -1;
      try {
        if (currentModel.provider === 'google') {
          currentKeyIdx = getNextHealthyGeminiKeyIndex(triedGoogleKeys);
          if (currentKeyIdx === -1) break;
          triedGoogleKeys.add(currentKeyIdx);

          const apiKey = env.geminiKeys[currentKeyIdx];
          const genAI = new GoogleGenerativeAI(apiKey);

          const runGeminiCascade = async (includeThinking) => {
            const generationConfig = {
              ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
              ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
              ...(includeThinking ? getGeminiLowThinkingConfig(currentModel.id) : {})
            };

            const model = genAI.getGenerativeModel({
              model: currentModel.id,
              ...(systemInstruction ? { systemInstruction } : {}),
              ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {})
            });

            if (history.length > 0) {
              const chat = model.startChat({ history });
              const result = await withTimeout(
                chat.sendMessage(prompt),
                effectiveTimeoutMs,
                `Gemini ${currentModel.id} timeout`
              );
              const text = result.response.text();
              if (!text || !text.trim()) throw new Error(`Respuesta vacía de ${currentModel.id}`);
              if (jsonMode) {
                const parsedCheck = safeParseJson(text);
                if (!parsedCheck || typeof parsedCheck !== 'object') {
                  throw new Error(`JSON inválido de ${currentModel.id}`);
                }
              }
              const updatedHistory = await chat.getHistory();
              return {
                text,
                model: currentModel.id,
                history: updatedHistory
              };
            }
            const result = await withTimeout(
              model.generateContent(prompt),
              effectiveTimeoutMs,
              `Gemini ${currentModel.id} timeout`
            );
            const text = result.response.text();
            if (!text || !text.trim()) throw new Error(`Respuesta vacía de ${currentModel.id}`);
            if (jsonMode) {
              const parsedCheck = safeParseJson(text);
              if (!parsedCheck || typeof parsedCheck !== 'object') {
                throw new Error(`JSON inválido de ${currentModel.id}`);
              }
            }
            return {
              text,
              model: currentModel.id,
              history: [
                { role: 'user', parts: [{ text: prompt }] },
                { role: 'model', parts: [{ text }] }
              ]
            };
          };

          const hasLowThinking = Object.keys(getGeminiLowThinkingConfig(currentModel.id)).length > 0;
          let out;
          try {
            out = await runGeminiCascade(hasLowThinking);
          } catch (gErr) {
            if (hasLowThinking && isThinkingConfigError(gErr?.message)) {
              out = await runGeminiCascade(false);
            } else {
              throw gErr;
            }
          }
          markGeminiKeySuccess(currentKeyIdx);
          markModelSuccess('google', currentModel.id);
          return out;
        }

        if (currentModel.provider === 'cohere') {
          const response = await fetch('https://api.cohere.com/v1/chat', {
            method: 'POST',
            signal: AbortSignal.timeout(effectiveTimeoutMs),
            headers: {
              Authorization: `Bearer ${env.cohereApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: currentModel.id,
              preamble: systemInstruction
                ? (jsonMode ? `${systemInstruction}\n\nDEBES RESPONDER ÚNICAMENTE CON UN JSON VÁLIDO.` : systemInstruction)
                : undefined,
              message: prompt,
              chat_history: history.map((h) => ({
                role: h.role === 'model' ? 'CHATBOT' : 'USER',
                message: h.parts?.[0]?.text || ''
              }))
            })
          });

          if (!response.ok) {
            const errBody = await response.json().catch(() => ({}));
            throw new Error(errBody.message || `Cohere HTTP ${response.status}`);
          }

          const data = await response.json();
          const text = data.text || '';
          if (!text || !text.trim()) throw new Error(`Respuesta vacía de ${currentModel.id}`);
          if (jsonMode) {
            const parsedCheck = safeParseJson(text);
            if (!parsedCheck || typeof parsedCheck !== 'object') {
              throw new Error(`JSON inválido de ${currentModel.id}`);
            }
          }
          const updatedHistory = [
            ...history,
            { role: 'user', parts: [{ text: prompt }] },
            { role: 'model', parts: [{ text }] }
          ];

          markModelSuccess('cohere', currentModel.id);
          return { text, model: currentModel.id, history: updatedHistory };
        }

        if (currentModel.provider === 'groq') {
          const messages = [];
          if (systemInstruction) {
            messages.push({
              role: 'system',
              content: jsonMode
                ? `${systemInstruction}\n\nDEBES RESPONDER ÚNICAMENTE CON UN JSON VÁLIDO. SIN MARKDOWN.`
                : systemInstruction
            });
          }
          for (const msg of history) {
            messages.push({
              role: msg.role === 'model' ? 'assistant' : 'user',
              content: msg.parts?.[0]?.text || ''
            });
          }
          messages.push({ role: 'user', content: prompt });

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

          let response;
          try {
            response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.groqApiKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                model: currentModel.id,
                messages,
                ...(maxTokens ? { max_tokens: maxTokens } : {}),
                ...(jsonMode ? { response_format: { type: 'json_object' } } : {})
              }),
              signal: controller.signal
            });
          } finally {
            clearTimeout(timer);
          }

          if (!response.ok) {
            const errBody = await response.json().catch(() => ({}));
            throw new Error(errBody.error?.message || response.statusText);
          }

          const data = await response.json();
          const text = data.choices?.[0]?.message?.content || '';
          if (!text || !text.trim()) throw new Error(`Respuesta vacía de ${currentModel.id}`);
          if (jsonMode) {
            const parsedCheck = safeParseJson(text);
            if (!parsedCheck || typeof parsedCheck !== 'object') {
              throw new Error(`JSON inválido de ${currentModel.id}`);
            }
          }
          const updatedHistory = [
            ...history,
            { role: 'user', parts: [{ text: prompt }] },
            { role: 'model', parts: [{ text }] }
          ];

          markModelSuccess('groq', currentModel.id);
          return { text, model: currentModel.id, history: updatedHistory };
        }

        break;
      } catch (err) {
        lastError = err;
        console.warn(`[AI] Falló ${currentModel.id} (${currentModel.provider}): ${err.message}`);

        const isKeyAuthOrQuota = /429|403|api key not valid|insufficient_quota|Resource has been exhausted/i.test(
          err.message
        );
        if (currentModel.provider === 'google' && isKeyAuthOrQuota && currentKeyIdx !== -1) {
          markGeminiKeyFailure(currentKeyIdx, err.message);
          if (triedGoogleKeys.size < env.geminiKeys.length) {
            console.warn(`[AI] Rotando clave Gemini (${triedGoogleKeys.size + 1}/${env.geminiKeys.length})...`);
            continue;
          }
        }
        markModelFailure(currentModel.provider, currentModel.id, err.message);
        break;
      }
    }
  }

  throw lastError || new Error('Todos los proveedores de IA fallaron.');
}

export function safeParseJson(raw, fallback = null) {
  try {
    const cleaned = String(raw).replace(/```json|```/gi, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1));
      }
      throw new Error('JSON no encontrado');
    }
  } catch (err) {
    console.error('[AI] Error parseando JSON:', err.message);
    return fallback;
  }
}

/**
 * Transcribe un Buffer de audio en español usando Groq Whisper con fallback a Gemini Audio.
 */
export async function transcribeAudioBuffer({
  audioBuffer,
  mimeType = 'audio/ogg',
  promptHint = "Global's, valla, corpóreo, acrílico, lona, rótulo, letrero, diseño, presupuesto, levantamiento, Cumaná."
}) {
  if (!audioBuffer || audioBuffer.length === 0) return null;
  const cfg = await getSystemConfig();
  const cleanMime = String(mimeType || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';

  if (env.groqApiKey) {
    try {
      const ext = cleanMime.includes('mp4') || cleanMime.includes('m4a')
        ? 'm4a'
        : cleanMime.includes('mpeg') || cleanMime.includes('mp3')
        ? 'mp3'
        : cleanMime.includes('webm')
        ? 'webm'
        : 'ogg';

      const formData = new FormData();
      formData.append('file', new Blob([audioBuffer], { type: cleanMime }), `audio.${ext}`);
      formData.append('model', cfg.groq_whisper_model || 'whisper-large-v3-turbo');
      formData.append('language', 'es');
      formData.append('prompt', promptHint);

      const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        signal: AbortSignal.timeout(45000),
        headers: { Authorization: `Bearer ${env.groqApiKey}` },
        body: formData
      });

      if (groqRes.ok) {
        const groqData = await groqRes.json();
        if (groqData?.text?.trim()) {
          return { text: groqData.text.trim(), provider: 'groq' };
        }
      }
    } catch (err) {
      console.warn('[TRANSCRIBE] Falló Groq, intentando Gemini:', err.message);
    }
  }

  const transcribeModel = cfg.gemini_transcribe_model || 'gemini-3.5-transcribe';
  const audioBase64 = audioBuffer.toString('base64');
  for (const apiKey of env.geminiKeys) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${transcribeModel}:generateContent?key=${apiKey}`;
      const gemRes = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(45000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { inlineData: { mimeType: cleanMime, data: audioBase64 } },
              {
                text: `Transcribe exactamente en español lo que dice la persona, incluso si la voz suena baja o un poco alejada del micrófono. Contexto: ${promptHint} Devuelve ÚNICAMENTE la transcripción literal limpia, sin comentarios ni comillas.`
              }
            ]
          }]
        })
      });

      if (gemRes.status === 503) break;
      if (gemRes.ok) {
        const data = await gemRes.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return { text, provider: 'gemini' };
      }
    } catch {
      continue;
    }
  }

  return null;
}
