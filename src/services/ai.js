import { GoogleGenerativeAI } from '@google/generative-ai';
import { env } from '../config/env.js';
import { getSystemConfig } from './systemConfig.js';

const globalAiRequests = [];
const MAX_RPM = 12;
const DEFAULT_MODEL_TIMEOUT_MS = 12000;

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
  const cascade = runtime.cascade;
  const effectiveTimeoutMs = timeoutMs || runtime.timeoutMs || DEFAULT_MODEL_TIMEOUT_MS;
  if (cascade.length === 0) {
    throw new Error('No hay modelos ni claves de IA configuradas en el servidor.');
  }

  let currentGoogleKeyIndex = 0;
  let lastError = null;

  for (let i = 0; i < cascade.length; i++) {
    const currentModel = cascade[i];
    let keysTried = 0;

    while (true) {
      try {
        if (currentModel.provider === 'google') {
          if (env.geminiKeys.length === 0) break;
          const apiKey = env.geminiKeys[currentGoogleKeyIndex];
          const genAI = new GoogleGenerativeAI(apiKey);
          const generationConfig = {
            ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
            ...(maxTokens ? { maxOutputTokens: maxTokens } : {})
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
            const updatedHistory = await chat.getHistory();
            return {
              text: result.response.text(),
              model: currentModel.id,
              history: updatedHistory
            };
          } else {
            const result = await withTimeout(
              model.generateContent(prompt),
              effectiveTimeoutMs,
              `Gemini ${currentModel.id} timeout`
            );
            const text = result.response.text();
            return {
              text,
              model: currentModel.id,
              history: [
                { role: 'user', parts: [{ text: prompt }] },
                { role: 'model', parts: [{ text }] }
              ]
            };
          }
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
          const updatedHistory = [
            ...history,
            { role: 'user', parts: [{ text: prompt }] },
            { role: 'model', parts: [{ text }] }
          ];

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
          const updatedHistory = [
            ...history,
            { role: 'user', parts: [{ text: prompt }] },
            { role: 'model', parts: [{ text }] }
          ];

          return { text, model: currentModel.id, history: updatedHistory };
        }

        break;
      } catch (err) {
        lastError = err;
        console.warn(`[AI] Falló ${currentModel.id} (${currentModel.provider}): ${err.message}`);

        const isQuota = /429|insufficient_quota|Resource has been exhausted/i.test(err.message);
        if (currentModel.provider === 'google' && isQuota && keysTried + 1 < env.geminiKeys.length) {
          keysTried++;
          currentGoogleKeyIndex = (currentGoogleKeyIndex + 1) % env.geminiKeys.length;
          console.warn(`[AI] Rotando clave Gemini (${keysTried + 1}/${env.geminiKeys.length})...`);
          continue;
        }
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
