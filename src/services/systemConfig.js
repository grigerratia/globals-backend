import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';

const CONFIG_ID = 'global';
const CACHE_TTL_MS = 60_000;

export const DEFAULT_SYSTEM_CONFIG = {
  gemini_models: [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen'
  ],
  cohere_models: [
    'command-a-03-2025',
    'command-r-08-2024',
    'command-r7b-12-2024'
  ],
  groq_models: [
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant'
  ],
  gemini_tts_model: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts',
  gemini_tts_voice: 'Puck',
  gemini_transcribe_model: process.env.GEMINI_TRANSCRIBE_MODEL || 'gemini-3.5-transcribe',
  groq_whisper_model: 'whisper-large-v3-turbo',
  ai_timeout_seconds: 10,
  whatsapp_bot_activo: true,
  notificaciones_wa_activas: true,
  notificaciones_push_activas: true,
  ui_font_size_default: 16,
  ui_font_sizes_by_user: {}
};

let cachedConfig = null;
let cachedAt = 0;

function sanitizeModelList(value, fallback) {
  let items = [];
  if (Array.isArray(value)) {
    items = value;
  } else if (typeof value === 'string') {
    items = value.split(/[\n,]+/);
  } else {
    return [...fallback];
  }

  const cleaned = [
    ...new Set(
      items
        .map((v) => String(v || '').trim().replace(/^models\//i, ''))
        .filter((v) => /^[a-zA-Z0-9._-]+$/.test(v))
    )
  ];

  return cleaned.length > 0 ? cleaned : [...fallback];
}

function sanitizeModelId(value, fallback) {
  const clean = String(value || '').trim().replace(/^models\//i, '');
  return /^[a-zA-Z0-9._-]+$/.test(clean) ? clean : fallback;
}

function sanitizeFontSize(val, fallback = 16) {
  const n = Number(val);
  if (Number.isFinite(n) && n >= 12 && n <= 22) {
    return Math.round(n);
  }
  return fallback;
}

function sanitizeUserFontMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [uid, size] of Object.entries(raw)) {
    if (!uid || typeof uid !== 'string') continue;
    const n = Number(size);
    if (Number.isFinite(n) && n >= 12 && n <= 22) {
      clean[uid] = Math.round(n);
    }
  }
  return clean;
}

export function mergeWithDefaults(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const timeoutSec = Number(src.ai_timeout_seconds);

  return {
    gemini_models: sanitizeModelList(src.gemini_models, DEFAULT_SYSTEM_CONFIG.gemini_models),
    cohere_models: sanitizeModelList(src.cohere_models, DEFAULT_SYSTEM_CONFIG.cohere_models),
    groq_models: sanitizeModelList(src.groq_models, DEFAULT_SYSTEM_CONFIG.groq_models),
    gemini_tts_model: sanitizeModelId(src.gemini_tts_model, DEFAULT_SYSTEM_CONFIG.gemini_tts_model),
    gemini_tts_voice: sanitizeModelId(src.gemini_tts_voice, DEFAULT_SYSTEM_CONFIG.gemini_tts_voice),
    gemini_transcribe_model: sanitizeModelId(
      src.gemini_transcribe_model,
      DEFAULT_SYSTEM_CONFIG.gemini_transcribe_model
    ),
    groq_whisper_model: sanitizeModelId(
      src.groq_whisper_model,
      DEFAULT_SYSTEM_CONFIG.groq_whisper_model
    ),
    ai_timeout_seconds:
      Number.isFinite(timeoutSec) && timeoutSec >= 4 && timeoutSec <= 25
        ? Math.round(timeoutSec)
        : DEFAULT_SYSTEM_CONFIG.ai_timeout_seconds,
    whatsapp_bot_activo:
      src.whatsapp_bot_activo === undefined
        ? DEFAULT_SYSTEM_CONFIG.whatsapp_bot_activo
        : Boolean(src.whatsapp_bot_activo),
    notificaciones_wa_activas:
      src.notificaciones_wa_activas === undefined
        ? DEFAULT_SYSTEM_CONFIG.notificaciones_wa_activas
        : Boolean(src.notificaciones_wa_activas),
    notificaciones_push_activas:
      src.notificaciones_push_activas === undefined
        ? DEFAULT_SYSTEM_CONFIG.notificaciones_push_activas
        : Boolean(src.notificaciones_push_activas),
    ui_font_size_default: sanitizeFontSize(
      src.ui_font_size_default,
      DEFAULT_SYSTEM_CONFIG.ui_font_size_default
    ),
    ui_font_sizes_by_user: sanitizeUserFontMap(src.ui_font_sizes_by_user)
  };
}

export async function getSystemConfig({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedConfig && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedConfig;
  }

  try {
    const { data, error } = await supabase
      .from('app_config')
      .select('config, updated_at')
      .eq('id', CONFIG_ID)
      .maybeSingle();

    if (error) {
      // Si aún no existe la tabla app_config, usar valores por defecto sin romper nada
      cachedConfig = mergeWithDefaults({});
      cachedAt = Date.now();
      return cachedConfig;
    }

    cachedConfig = mergeWithDefaults(data?.config || {});
    cachedAt = Date.now();
    return cachedConfig;
  } catch {
    return cachedConfig || mergeWithDefaults({});
  }
}

export async function updateSystemConfig(partial = {}, updatedBy = null) {
  const current = await getSystemConfig({ forceRefresh: true });
  const next = mergeWithDefaults({ ...current, ...partial });

  const { error } = await supabase
    .from('app_config')
    .upsert({
      id: CONFIG_ID,
      config: next,
      updated_by: updatedBy || null,
      updated_at: new Date().toISOString()
    });

  if (error) {
    if (/app_config/i.test(error.message)) {
      throw new Error('Falta crear la tabla "app_config" en Supabase (ejecuta supabase_app_config.sql).');
    }
    throw error;
  }

  cachedConfig = next;
  cachedAt = Date.now();
  return next;
}

export async function testConfiguredAiModels(overridePartial = null) {
  const base = await getSystemConfig();
  const cfg = overridePartial ? mergeWithDefaults({ ...base, ...overridePartial }) : base;

  const checks = [];

  if (env.geminiKeys[0]) {
    const key = env.geminiKeys[0];
    for (const id of cfg.gemini_models) {
      checks.push(
        (async () => {
          const t0 = Date.now();
          try {
            const r = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent?key=${key}`,
              {
                method: 'POST',
                signal: AbortSignal.timeout(7000),
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ role: 'user', parts: [{ text: 'Responde solo JSON: {"ok":true}' }] }],
                  generationConfig: { responseMimeType: 'application/json' }
                })
              }
            );
            const d = await r.json().catch(() => ({}));
            return {
              id,
              provider: 'google',
              ok: r.ok,
              latencyMs: Date.now() - t0,
              detail: r.ok ? 'Disponible' : (d?.error?.message || `HTTP ${r.status}`).slice(0, 110)
            };
          } catch (err) {
            return {
              id,
              provider: 'google',
              ok: false,
              latencyMs: Date.now() - t0,
              detail: err.name === 'TimeoutError' ? 'Timeout (>7s)' : err.message
            };
          }
        })()
      );
    }
  }

  if (env.cohereApiKey) {
    for (const id of cfg.cohere_models) {
      checks.push(
        (async () => {
          const t0 = Date.now();
          try {
            const r = await fetch('https://api.cohere.com/v1/chat', {
              method: 'POST',
              signal: AbortSignal.timeout(7000),
              headers: {
                Authorization: `Bearer ${env.cohereApiKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                model: id,
                message: 'Responde solo: ok'
              })
            });
            const d = await r.json().catch(() => ({}));
            return {
              id,
              provider: 'cohere',
              ok: r.ok,
              latencyMs: Date.now() - t0,
              detail: r.ok ? 'Disponible' : (d?.message || `HTTP ${r.status}`).slice(0, 110)
            };
          } catch (err) {
            return {
              id,
              provider: 'cohere',
              ok: false,
              latencyMs: Date.now() - t0,
              detail: err.name === 'TimeoutError' ? 'Timeout (>7s)' : err.message
            };
          }
        })()
      );
    }
  }

  if (env.groqApiKey) {
    for (const id of cfg.groq_models) {
      checks.push(
        (async () => {
          const t0 = Date.now();
          try {
            const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              signal: AbortSignal.timeout(7000),
              headers: {
                Authorization: `Bearer ${env.groqApiKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                model: id,
                messages: [{ role: 'user', content: 'Responde solo: ok' }],
                max_tokens: 10
              })
            });
            const d = await r.json().catch(() => ({}));
            return {
              id,
              provider: 'groq',
              ok: r.ok,
              latencyMs: Date.now() - t0,
              detail: r.ok ? 'Disponible' : (d?.error?.message || `HTTP ${r.status}`).slice(0, 110)
            };
          } catch (err) {
            return {
              id,
              provider: 'groq',
              ok: false,
              latencyMs: Date.now() - t0,
              detail: err.name === 'TimeoutError' ? 'Timeout (>7s)' : err.message
            };
          }
        })()
      );
    }
  }

  return Promise.all(checks);
}
