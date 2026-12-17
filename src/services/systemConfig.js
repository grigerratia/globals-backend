import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';

const CONFIG_ID = 'global';
const CACHE_TTL_MS = 60_000;

export const DEFAULT_SYSTEM_CONFIG = {
  gemini_models: [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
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
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'qwen/qwen3.8-27b'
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
  ui_font_sizes_by_user: {},
  seasonal_theme: {
    mode: 'navidad',
    message: "¡Feliz Navidad, equipo Global's!",
    effect: true,
    bg_style: 'gradient',
    color_1: '#B91C1C',
    color_2: '#15803D',
    custom_color: '#B91C1C',
    custom_emoji: '✨'
  }
};

let cachedConfig = null;
let cachedAt = 0;

function isValidModelId(value) {
  if (!value || value.length > 120) return false;
  if (value.includes('..') || value.startsWith('/') || value.endsWith('/')) return false;
  return /^[a-zA-Z0-9._:/-]+$/.test(value);
}

function sanitizeModelList(value, fallback, { allowEmpty = false } = {}) {
  let items = [];
  if (Array.isArray(value)) {
    items = value;
  } else if (typeof value === 'string') {
    items = value.split(/[\n,]+/);
  } else {
    return [...fallback];
  }

  const rawNonEmpty = items.map((v) => String(v || '').trim()).filter(Boolean);
  if (rawNonEmpty.length === 0) {
    return allowEmpty ? [] : [...fallback];
  }

  const cleaned = [
    ...new Set(
      rawNonEmpty
        .map((v) => v.replace(/^models\//i, ''))
        .filter((v) => isValidModelId(v))
    )
  ];

  return cleaned.length > 0 ? cleaned : [...fallback];
}

function sanitizeModelId(value, fallback) {
  const clean = String(value || '').trim().replace(/^models\//i, '');
  return isValidModelId(clean) ? clean : fallback;
}

export function getGeminiLowThinkingConfig(modelId = '') {
  const id = String(modelId || '').toLowerCase();
  if (/gemini-(3|4)/i.test(id)) {
    return { thinkingConfig: { thinkingLevel: 'LOW' } };
  }
  if (/gemini-2\.5/i.test(id)) {
    return { thinkingConfig: { thinkingBudget: 0 } };
  }
  return {};
}

export function isThinkingConfigError(message = '') {
  return /thinking|thinking_config|thinkingLevel|thinkingBudget/i.test(String(message || ''));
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

const VALID_SEASON_MODES = new Set(['none', 'navidad', 'ano_nuevo', 'personalizado']);

const SEASON_DEFAULT_COLORS = {
  navidad: { color_1: '#B91C1C', color_2: '#15803D' },
  ano_nuevo: { color_1: '#92400E', color_2: '#D97706' },
  personalizado: { color_1: '#F29718', color_2: '#DC830A' },
  none: { color_1: '#F29718', color_2: '#DC830A' }
};

function sanitizeSeasonalTheme(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SYSTEM_CONFIG.seasonal_theme };
  }
  const modeRaw = String(raw.mode || 'none').trim().toLowerCase();
  const mode = VALID_SEASON_MODES.has(modeRaw) ? modeRaw : 'none';
  const modeDefaults = SEASON_DEFAULT_COLORS[mode] || SEASON_DEFAULT_COLORS.none;
  const message = String(raw.message ?? '').trim().slice(0, 120);
  const effect = raw.effect === undefined ? true : Boolean(raw.effect);
  const bg_style = raw.bg_style === 'solid' ? 'solid' : 'gradient';
  const c1Raw = String(raw.color_1 || raw.custom_color || '').trim();
  const c2Raw = String(raw.color_2 || '').trim();
  const color_1 = /^#[0-9a-fA-F]{6}$/.test(c1Raw) ? c1Raw : modeDefaults.color_1;
  const color_2 = /^#[0-9a-fA-F]{6}$/.test(c2Raw) ? c2Raw : modeDefaults.color_2;
  const custom_emoji = String(raw.custom_emoji ?? '').trim().slice(0, 8);
  return { mode, message, effect, bg_style, color_1, color_2, custom_color: color_1, custom_emoji };
}

export function mergeWithDefaults(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const timeoutSec = Number(src.ai_timeout_seconds);

  return {
    gemini_models: sanitizeModelList(src.gemini_models, DEFAULT_SYSTEM_CONFIG.gemini_models),
    cohere_models: sanitizeModelList(src.cohere_models, DEFAULT_SYSTEM_CONFIG.cohere_models, { allowEmpty: true }),
    groq_models: sanitizeModelList(src.groq_models, DEFAULT_SYSTEM_CONFIG.groq_models, { allowEmpty: true }),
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
    ui_font_sizes_by_user: sanitizeUserFontMap(src.ui_font_sizes_by_user),
    seasonal_theme: sanitizeSeasonalTheme(src.seasonal_theme)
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

export async function testSingleAiModel({ provider, id, timeoutMs = 10000 }) {
  const cleanProvider = String(provider || '').toLowerCase().trim();
  const cleanId = String(id || '').trim().replace(/^models\//i, '');
  const effTimeout = Math.max(5000, Math.min(20000, Number(timeoutMs) || 10000));
  const timeoutLabel = `Timeout (>${Math.round(effTimeout / 1000)}s)`;

  if (!isValidModelId(cleanId)) {
    return {
      id: cleanId || '(vacío)',
      provider: cleanProvider || 'unknown',
      ok: false,
      latencyMs: 0,
      detail: 'Nombre de modelo inválido'
    };
  }

  if (cleanProvider === 'google') {
    const key = env.geminiKeys[0];
    if (!key) {
      return { id: cleanId, provider: 'google', ok: false, latencyMs: 0, detail: 'Falta GEMINI_API_KEY' };
    }
    const t0 = Date.now();
    const runGoogleFetch = async (includeThinking) => {
      const generationConfig = {
        responseMimeType: 'application/json',
        ...(includeThinking ? getGeminiLowThinkingConfig(cleanId) : {})
      };
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanId)}:generateContent?key=${key}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(effTimeout),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Responde solo JSON: {"ok":true}' }] }],
            generationConfig
          })
        }
      );
      const d = await r.json().catch(() => ({}));
      return { r, d };
    };

    try {
      const hasLowThinking = Object.keys(getGeminiLowThinkingConfig(cleanId)).length > 0;
      let { r, d } = await runGoogleFetch(hasLowThinking);
      if (!r.ok && hasLowThinking && r.status === 400 && isThinkingConfigError(d?.error?.message)) {
        ({ r, d } = await runGoogleFetch(false));
      }
      return {
        id: cleanId,
        provider: 'google',
        ok: r.ok,
        latencyMs: Date.now() - t0,
        detail: r.ok ? 'Disponible' : (d?.error?.message || `HTTP ${r.status}`).slice(0, 120)
      };
    } catch (err) {
      return {
        id: cleanId,
        provider: 'google',
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err.name === 'TimeoutError' ? timeoutLabel : err.message
      };
    }
  }

  if (cleanProvider === 'cohere') {
    if (!env.cohereApiKey) {
      return { id: cleanId, provider: 'cohere', ok: false, latencyMs: 0, detail: 'Falta COHERE_API_KEY' };
    }
    const t0 = Date.now();
    try {
      const r = await fetch('https://api.cohere.com/v1/chat', {
        method: 'POST',
        signal: AbortSignal.timeout(effTimeout),
        headers: {
          Authorization: `Bearer ${env.cohereApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: cleanId,
          message: 'Responde solo: ok'
        })
      });
      const d = await r.json().catch(() => ({}));
      return {
        id: cleanId,
        provider: 'cohere',
        ok: r.ok,
        latencyMs: Date.now() - t0,
        detail: r.ok ? 'Disponible' : (d?.message || `HTTP ${r.status}`).slice(0, 120)
      };
    } catch (err) {
      return {
        id: cleanId,
        provider: 'cohere',
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err.name === 'TimeoutError' ? timeoutLabel : err.message
      };
    }
  }

  if (cleanProvider === 'groq') {
    if (!env.groqApiKey) {
      return { id: cleanId, provider: 'groq', ok: false, latencyMs: 0, detail: 'Falta GROQ_API_KEY' };
    }
    const t0 = Date.now();
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(effTimeout),
        headers: {
          Authorization: `Bearer ${env.groqApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: cleanId,
          messages: [{ role: 'user', content: 'Responde solo: ok' }],
          max_tokens: 32
        })
      });
      const d = await r.json().catch(() => ({}));
      return {
        id: cleanId,
        provider: 'groq',
        ok: r.ok,
        latencyMs: Date.now() - t0,
        detail: r.ok ? 'Disponible' : (d?.error?.message || `HTTP ${r.status}`).slice(0, 120)
      };
    } catch (err) {
      return {
        id: cleanId,
        provider: 'groq',
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err.name === 'TimeoutError' ? timeoutLabel : err.message
      };
    }
  }

  return {
    id: cleanId,
    provider: cleanProvider || 'unknown',
    ok: false,
    latencyMs: 0,
    detail: 'Proveedor no soportado'
  };
}

export async function testConfiguredAiModels(overridePartial = null) {
  const base = await getSystemConfig();
  const cfg = overridePartial ? mergeWithDefaults({ ...base, ...overridePartial }) : base;
  const timeoutMs = Math.max(8000, Math.min(15000, (cfg.ai_timeout_seconds || 10) * 1000));

  if (overridePartial?.single?.provider && overridePartial?.single?.id) {
    const one = await testSingleAiModel({
      provider: overridePartial.single.provider,
      id: overridePartial.single.id,
      timeoutMs
    });
    return [one];
  }

  // Corremos cada proveedor en paralelo entre sí, y secuencialmente dentro de cada proveedor
  // para evitar saturación simultánea sobre una misma API key gratuita.
  const runSequential = async (provider, ids = []) => {
    const out = [];
    for (const id of ids) {
      out.push(await testSingleAiModel({ provider, id, timeoutMs }));
    }
    return out;
  };

  const [googleRes, cohereRes, groqRes] = await Promise.all([
    env.geminiKeys[0] ? runSequential('google', cfg.gemini_models) : Promise.resolve([]),
    env.cohereApiKey ? runSequential('cohere', cfg.cohere_models) : Promise.resolve([]),
    env.groqApiKey ? runSequential('groq', cfg.groq_models) : Promise.resolve([])
  ]);

  return [...googleRes, ...cohereRes, ...groqRes];
}

export async function discoverActiveAiModels() {
  const discoverGoogle = async () => {
    const key = env.geminiKeys[0];
    if (!key) return { ok: false, models: [], error: 'Falta GEMINI_API_KEY' };
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=100`,
        { signal: AbortSignal.timeout(8000) }
      );
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        return { ok: false, models: [], error: (d?.error?.message || `HTTP ${r.status}`).slice(0, 120) };
      }
      const excludeRe = /(embedding|imagen|veo|aqa|bison|gecko|tts|transcribe|audio|live|robotics|computer-use)/i;
      const models = (d.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => ({
          id: String(m.name || '').replace(/^models\//i, ''),
          label: m.displayName || ''
        }))
        .filter((m) => m.id && isValidModelId(m.id) && !excludeRe.test(m.id))
        .sort((a, b) => b.id.localeCompare(a.id));
      return { ok: true, models, error: null };
    } catch (err) {
      return { ok: false, models: [], error: err.name === 'TimeoutError' ? 'Timeout consultando Google' : err.message };
    }
  };

  const discoverCohere = async () => {
    if (!env.cohereApiKey) return { ok: false, models: [], error: 'Falta COHERE_API_KEY' };
    try {
      const r = await fetch('https://api.cohere.com/v1/models?endpoint=chat&page_size=50', {
        signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${env.cohereApiKey}` }
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        return { ok: false, models: [], error: (d?.message || `HTTP ${r.status}`).slice(0, 120) };
      }
      const models = (d.models || [])
        .filter((m) => !m.endpoints || m.endpoints.includes('chat'))
        .map((m) => ({ id: String(m.name || '').trim(), label: '' }))
        .filter((m) => m.id && isValidModelId(m.id) && !/embed|rerank/i.test(m.id));
      return { ok: true, models, error: null };
    } catch (err) {
      return { ok: false, models: [], error: err.name === 'TimeoutError' ? 'Timeout consultando Cohere' : err.message };
    }
  };

  const discoverGroq = async () => {
    if (!env.groqApiKey) return { ok: false, models: [], error: 'Falta GROQ_API_KEY' };
    try {
      const r = await fetch('https://api.groq.com/openai/v1/models', {
        signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${env.groqApiKey}` }
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        return { ok: false, models: [], error: (d?.error?.message || `HTTP ${r.status}`).slice(0, 120) };
      }
      const excludeRe = /(whisper|tts|playai|guard|prompt-guard|safeguard|orpheus)/i;
      const models = (d.data || [])
        .filter((m) => m.active !== false)
        .map((m) => ({
          id: String(m.id || '').trim(),
          label: m.owned_by || ''
        }))
        .filter((m) => m.id && isValidModelId(m.id) && !excludeRe.test(m.id))
        .sort((a, b) => a.id.localeCompare(b.id));
      return { ok: true, models, error: null };
    } catch (err) {
      return { ok: false, models: [], error: err.name === 'TimeoutError' ? 'Timeout consultando Groq' : err.message };
    }
  };

  const [google, cohere, groq] = await Promise.all([
    discoverGoogle(),
    discoverCohere(),
    discoverGroq()
  ]);

  return { google, cohere, groq };
}
