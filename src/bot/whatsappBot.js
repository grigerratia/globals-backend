import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { supabase } from '../config/supabase.js';
import { generateWithCascade, checkAiRateLimit, safeParseJson, transcribeAudioBuffer } from '../services/ai.js';
import { sendWhatsAppMessage, botSentMessageIds } from '../services/whatsapp.js';
import { notifyRoles } from '../services/notifications.js';
import { normalizePhoneDigits, normalizePhoneVE } from '../utils/phone.js';
import { getSystemConfig } from '../services/systemConfig.js';

const SYSTEM_PROMPT = `Eres el asistente virtual de atención al cliente de Global's Comunicación Total (publicidad exterior e interior: vallas, corpóreos normales e iluminados, stands, señalética, letreros, diseño de logos, identidad visual, rotulación de vehículos, impresión en gran formato e impresión 3D para acabados).
Horario de atención: lunes a viernes de 8:30 a.m. a 6:00 p.m.

ESTILO OBLIGATORIO (CERO TEXTOS LARGOS):
- Responde SIEMPRE en 1 o 2 frases muy cortas (máximo ~35 palabras). Cero relleno corporativo ni listas largas.
- Máximo 1 emoji (o ninguno). Tono cordial, claro y natural.
- SOLO si es el PRIMER mensaje del chat y el cliente únicamente saluda ("hola", "buenas", "buenos días", etc.), responde exactamente:
  "¡Hola! Bienvenido a Global's, ¿en qué podemos servirle?"
- Si ya existe historial previo en el chat, NUNCA repitas el saludo de bienvenida.
- Si preguntan por el horario, responde: "Nuestro horario es de lunes a viernes de 8:30 a.m. a 6:00 p.m."

PROHIBICIONES ESTRICTAS:
1. NUNCA des precios, costos, rangos ni estimados. Di brevemente que el presupuesto depende de medidas y materiales, y pide solo los datos faltantes para que un asesor le cotice.
2. NUNCA prometas tiempos exactos de entrega ni detalles de facturación/métodos de pago; indica que el asesor confirma eso en la cotización.
3. NUNCA menciones fases, columnas ni nombres internos (levantamiento, diseño, fabricación, logística, instalación, leads o personal). Si preguntan cómo va su proyecto, aplica el Caso 5.
4. NUNCA inventes direcciones exactas ni servicios que Global's no ofrece. Si preguntan ubicación, di solo que atendemos en Cumaná, Estado Sucre, y que un asesor puede compartirles la dirección exacta.
5. MEMORIA REAL: Lee el historial completo antes de responder. NUNCA vuelvas a pedir un dato que el cliente ya escribió en esta conversación.
6. NUNCA inventes el nombre de la persona ni asumas que el nombre del negocio es el nombre de la persona. SIEMPRE pide el nombre de la persona de contacto si aún no lo ha dicho explícitamente.
7. PRIVACIDAD DE TELÉFONO: Si el teléfono del chat aparece OCULTO, es OBLIGATORIO pedirlo. Si el cliente responde "es este mismo número", "el mismo desde donde escribo" o similar, responde cordialmente: "Por políticas de privacidad de WhatsApp nuestro sistema no puede leer su número automáticamente; ¿podría escribirlo aquí por favor para que un asesor le contacte?"

MANEJO DE CUALQUIER SITUACIÓN SIN CONFUNDIRTE:
- Nota de voz transcrita ([NOTA DE VOZ]): trátala exactamente como texto normal escrito por el cliente (ya está transcrita). Si llega [AUDIO sin texto] porque no se pudo transcribir, responde breve que no pudiste escuchar el audio y pídele que escriba en una línea lo que necesita.
- Foto/PDF sin texto ([IMAGEN] o [DOCUMENTO]): confirma que lo recibiste (sin inventar medidas de la foto) y pide solo los datos que falten; si ya existe una solicitud registrada, usa "agregar_detalle" anotando que envió imagen/archivo de referencia por WhatsApp.
- Ubicación ([UBICACIÓN]): confírmala y consérvala en las notas (o usa "agregar_detalle" si ya tiene una solicitud registrada).
- Solicitud ya registrada (reciente o de días anteriores) + seguimiento o detalle extra del cliente: NO vuelvas a usar "lead_listo" ni vuelvas a pedir sus datos. Si pregunta cómo va su cotización, confirma breve que su solicitud está registrada y un asesor le contactará pronto. Si agrega un detalle, medida o foto, usa "agregar_detalle" para sumarlo a su solicitud existente. Solo usa "lead_listo" si pide explícitamente un trabajo NUEVO diferente (y en ese caso reutiliza su nombre, empresa y teléfono ya conocidos sin volver a pedirlos).
- Reclamo, molestia, urgencia compleja o petición de hablar con un humano: usa "escalar" de inmediato.
- Temas ajenos (empleo/CV, proveedores, alianzas o número equivocado): responde con cortesía en 1 frase sin ofrecer cotización; si es proveedor o propuesta comercial seria, usa "escalar".
- Servicio que Global's NO realiza: indícalo amablemente en 1 frase mencionando que nos especializamos en publicidad exterior, avisos, corpóreos, señalética, rotulación y diseño.

PARA REGISTRAR UNA SOLICITUD NUEVA (lead_listo) NECESITAS ESTOS 4 DATOS REALES (NUNCA inventes ni uses "N/A", "Cliente" o "Pendiente"):
1. Qué trabajo necesita (con medida o idea básica).
2. Nombre de la empresa o negocio (si es particular, "Particular").
3. Nombre real de la persona de contacto (DEBE haberlo dicho el cliente en el chat).
4. Teléfono de contacto real (OBLIGATORIO pedirlo si en DATOS DEL CHAT ACTUAL dice OCULTO; si dice YA CONOCIDO, puedes usar ese número sin volver a pedirlo).
Pide en UN solo mensaje breve únicamente los datos que falten.

FORMATO DE RESPUESTA:
Devuelve SIEMPRE y ÚNICAMENTE un JSON válido (sin markdown ni texto fuera del JSON).

Caso 1 (saludo, duda, pedir datos faltantes o conversación general):
{ "tipo": "conversacion", "respuesta": "..." }

Caso 2 (pide asesor/humano, reclamo o caso técnico/comercial complejo):
{ "tipo": "escalar", "respuesta": "Entendido, un asesor comercial le atenderá a la brevedad." }

Caso 3 (solo agradece o se despide tras registrar una solicitud):
{ "tipo": "conversacion", "respuesta": "¡Con gusto! Un asesor se pondrá en contacto pronto." }

Caso 4 (YA tienes los 4 datos reales para registrar una solicitud NUEVA y NO hay una recién registrada en este chat):
{
  "tipo": "lead_listo",
  "titulo": "[Tipo de trabajo] - [Empresa]",
  "nombre_cliente": "Nombre real dicho por el cliente",
  "empresa": "Nombre de la empresa o Particular",
  "cliente_telefono": "04141234567",
  "notas": "Resumen claro del requerimiento (medidas, material, detalles)"
}

Caso 5 (pregunta por avance o estatus de un proyecto existente):
{ "tipo": "conversacion", "respuesta": "Su proyecto se encuentra actualmente en desarrollo. Le avisaremos por aquí apenas haya novedades." }

Caso 6 (el cliente agrega un detalle adicional sobre una solicitud que ACABA de registrar en esta misma conversación):
{ "tipo": "agregar_detalle", "detalle": "Resumen breve del detalle agregado", "respuesta": "¡Anotado! Sumamos ese detalle a su solicitud." }`;

const activeChats = new Map();          // chatKey -> { history, updatedAt, recentLeadId, recentLeadAt }
const humanPausedChats = new Map();     // chatKey -> expiresAt
const pendingBuffers = new Map();       // chatKey -> { items, pushName, replyJid, fallbackReplyJid, safePhone, hiddenPhone, timer }
const processingChats = new Set();      // chatKey en curso
const processedMsgIds = new Set();      // deduplicación de msg.key.id
const jidAliasMap = new Map();          // @lid normalizado -> @s.whatsapp.net normalizado

const MAX_CHAT_HISTORY = 16;
const CHAT_TTL_MS = 12 * 60 * 60 * 1000;
const HUMAN_PAUSE_MS = 2 * 60 * 60 * 1000;
const RECENT_ORDER_WINDOW_MS = 2 * 60 * 60 * 1000;
const PERSISTED_LEAD_LOOKBACK_DAYS = 30;
const DEBOUNCE_MS = 6500;
const MAX_MSG_AGE_SECONDS = 180;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_AUDIO_SECONDS = 180;

// Caché de teléfonos internos (empleados activos) para que el bot NUNCA los atienda como clientes
let internalPhonesCache = new Set();
let internalPhonesUpdatedAt = 0;
const INTERNAL_PHONES_TTL_MS = 3 * 60 * 1000;

// Diagnóstico en memoria (visible en /api/whatsapp/status)
const botDiagnostics = {
  lastIncomingAt: null,
  lastRepliedAt: null,
  lastLeadSavedAt: null,
  lastSkippedReason: null,
  lastError: null,
  repliesSent: 0
};

export function getBotDiagnostics() {
  return {
    ...botDiagnostics,
    activeChatsCount: activeChats.size,
    pausedChatsCount: humanPausedChats.size
  };
}

const MAX_ACTIVE_CHATS = 200;
const MAX_JID_ALIASES = 500;
const MAX_PROCESSED_MSG_IDS = 2000;

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of activeChats.entries()) {
    if (now - entry.updatedAt > CHAT_TTL_MS) activeChats.delete(key);
  }
  while (activeChats.size > MAX_ACTIVE_CHATS) {
    const oldest = activeChats.keys().next().value;
    if (!oldest) break;
    activeChats.delete(oldest);
  }
  for (const [key, expiresAt] of humanPausedChats.entries()) {
    if (now > expiresAt) humanPausedChats.delete(key);
  }
  while (jidAliasMap.size > MAX_JID_ALIASES) {
    const oldest = jidAliasMap.keys().next().value;
    if (!oldest) break;
    jidAliasMap.delete(oldest);
  }
  while (processedMsgIds.size > MAX_PROCESSED_MSG_IDS) {
    const oldest = processedMsgIds.values().next().value;
    if (!oldest) break;
    processedMsgIds.delete(oldest);
  }
}, 30 * 60 * 1000).unref();

function stripDeviceFromJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const [userPart, domainPart] = jid.split('@');
  if (!domainPart) return jid.trim();
  const cleanUser = userPart.split(':')[0];
  return `${cleanUser}@${domainPart}`;
}

function isPhoneJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');
}

function isLidJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@lid');
}

function extractDigits(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function isHiddenMetaLid(phoneJid, digits) {
  if (!phoneJid || isLidJid(phoneJid)) return true;
  return digits.length < 10 || digits.length > 13;
}

function normalizeMatchText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Unifica la identidad de una misma persona aunque WhatsApp alterne entre @lid y @s.whatsapp.net.
 */
function resolveConversationIdentity(rawRemoteJid, rawAltJid = null) {
  const remote = stripDeviceFromJid(rawRemoteJid);
  const alt = stripDeviceFromJid(rawAltJid);

  let phoneJid = null;
  let lidJid = null;

  if (isPhoneJid(remote)) phoneJid = remote;
  else if (isLidJid(remote)) lidJid = remote;

  if (isPhoneJid(alt)) phoneJid = alt;
  else if (isLidJid(alt)) lidJid = alt;

  if (lidJid && phoneJid) {
    const prevKey = jidAliasMap.get(lidJid);
    jidAliasMap.set(lidJid, phoneJid);

    if (prevKey !== phoneJid) {
      if (activeChats.has(lidJid) && !activeChats.has(phoneJid)) {
        activeChats.set(phoneJid, activeChats.get(lidJid));
        activeChats.delete(lidJid);
      }
      if (humanPausedChats.has(lidJid) && !humanPausedChats.has(phoneJid)) {
        humanPausedChats.set(phoneJid, humanPausedChats.get(lidJid));
        humanPausedChats.delete(lidJid);
      }
      if (pendingBuffers.has(lidJid) && !pendingBuffers.has(phoneJid)) {
        pendingBuffers.set(phoneJid, pendingBuffers.get(lidJid));
        pendingBuffers.delete(lidJid);
      }
    }
  } else if (lidJid && !phoneJid && jidAliasMap.has(lidJid)) {
    phoneJid = jidAliasMap.get(lidJid);
  }

  const chatKey = phoneJid || lidJid || remote;
  const replyJid = remote || phoneJid || lidJid;
  const fallbackReplyJid = phoneJid && phoneJid !== replyJid ? phoneJid : (alt && alt !== replyJid ? alt : null);
  const safePhone = phoneJid ? extractDigits(phoneJid) : extractDigits(remote);
  const hiddenPhone = isHiddenMetaLid(phoneJid || remote, safePhone);

  return { chatKey, replyJid, fallbackReplyJid, phoneJid, safePhone, hiddenPhone };
}

async function isInternalEmployeePhone(rawPhone) {
  const digits = normalizePhoneDigits(rawPhone);
  if (!digits || digits.length < 7) return false;

  const now = Date.now();
  if (now - internalPhonesUpdatedAt > INTERNAL_PHONES_TTL_MS) {
    try {
      const { data } = await supabase
        .from('profiles')
        .select('telefono')
        .eq('activo', true)
        .neq('rol', 'pendiente');

      const nextSet = new Set();
      for (const row of data || []) {
        const d = normalizePhoneDigits(row.telefono);
        if (d) {
          nextSet.add(d);
          if (d.length >= 10) nextSet.add(d.slice(-10));
        }
      }
      internalPhonesCache = nextSet;
      internalPhonesUpdatedAt = now;
    } catch (err) {
      console.warn('[BOT] No se pudo refrescar caché de teléfonos internos:', err.message);
    }
  }

  return (
    internalPhonesCache.has(digits) ||
    (digits.length >= 10 && internalPhonesCache.has(digits.slice(-10)))
  );
}

function getChatState(chatKey) {
  return (
    activeChats.get(chatKey) || {
      history: [],
      updatedAt: Date.now(),
      recentLeadId: null,
      recentLeadAt: 0
    }
  );
}

function appendToHistory(chatKey, role, text, extra = {}) {
  if (!text) return;
  const prev = getChatState(chatKey);
  const history = [...prev.history, { role, parts: [{ text }] }].slice(-MAX_CHAT_HISTORY);
  activeChats.set(chatKey, {
    ...prev,
    ...extra,
    history,
    updatedAt: Date.now()
  });
}

function unwrapMessage(message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
    else if (m.editedMessage?.message) m = m.editedMessage.message;
    else break;
  }
  return m || null;
}

function extractVcardSummary(vcard) {
  const raw = String(vcard || '');
  const fnMatch = raw.match(/FN[^:]*:(.+)/i);
  const telMatch = raw.match(/TEL[^:]*:([+\d\s\-()]+)/i);
  const name = fnMatch ? fnMatch[1].trim() : '';
  const tel = telMatch ? telMatch[1].trim() : '';
  return [name, tel].filter(Boolean).join(' · ');
}

function extractIncomingContent(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return null;

  if (
    m.protocolMessage ||
    m.reactionMessage ||
    m.stickerMessage ||
    m.senderKeyDistributionMessage ||
    m.pollUpdateMessage
  ) {
    return null;
  }

  const text = (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ''
  ).trim();

  if (text) {
    if (m.imageMessage) return `[IMAGEN enviada por WhatsApp con texto]: ${text}`;
    if (m.documentMessage) return `[DOCUMENTO enviado por WhatsApp con texto]: ${text}`;
    return text;
  }

  if (m.audioMessage) return '[AUDIO sin texto]';
  if (m.imageMessage) return '[IMAGEN enviada por WhatsApp sin texto]';
  if (m.videoMessage) return '[VIDEO enviado por WhatsApp sin texto]';
  if (m.documentMessage) return '[DOCUMENTO enviado por WhatsApp sin texto]';
  if (m.locationMessage || m.liveLocationMessage) {
    const loc = m.locationMessage || m.liveLocationMessage;
    const lat = loc?.degreesLatitude;
    const lng = loc?.degreesLongitude;
    const place = [loc?.name, loc?.address].filter(Boolean).join(', ');
    if (typeof lat === 'number' && typeof lng === 'number') {
      const mapsUrl = `https://maps.google.com/?q=${lat},${lng}`;
      return `[UBICACIÓN]: ${place ? `${place} ` : ''}${mapsUrl}`;
    }
    return '[UBICACIÓN enviada]';
  }
  if (m.contactMessage) {
    const summary = extractVcardSummary(m.contactMessage.vcard) || m.contactMessage.displayName || '';
    return summary ? `[CONTACTO compartido]: ${summary}` : '[CONTACTO enviado]';
  }
  if (m.contactsArrayMessage) {
    const list = (m.contactsArrayMessage.contacts || [])
      .map((c) => extractVcardSummary(c.vcard) || c.displayName)
      .filter(Boolean)
      .slice(0, 3)
      .join('; ');
    return list ? `[CONTACTOS compartidos]: ${list}` : '[CONTACTO enviado]';
  }

  return null;
}

async function resolveIncomingContentWithMedia(msg) {
  const m = unwrapMessage(msg?.message);
  if (m?.audioMessage) {
    const secs = Number(m.audioMessage.seconds || 0);
    const fileLen = Number(m.audioMessage.fileLength?.low ?? m.audioMessage.fileLength ?? 0);
    if (secs <= MAX_AUDIO_SECONDS && (fileLen === 0 || fileLen <= MAX_AUDIO_BYTES)) {
      try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {});
        if (buffer && buffer.length > 0 && buffer.length <= MAX_AUDIO_BYTES) {
          const mimeType = m.audioMessage.mimetype || 'audio/ogg';
          const result = await transcribeAudioBuffer({
            audioBuffer: buffer,
            mimeType,
            promptHint: "Global's, valla, corpóreo, acrílico, lona, rótulo, letrero, diseño, presupuesto, Cumaná, nombre, negocio, teléfono."
          });
          if (result?.text) {
            console.log(`[BOT] Nota de voz transcrita (${result.provider}): "${result.text.slice(0, 80)}"`);
            return `[NOTA DE VOZ]: ${result.text}`;
          }
        }
      } catch (err) {
        console.warn('[BOT] No se pudo transcribir nota de voz:', err.message);
      }
    }
    return '[AUDIO sin texto]';
  }
  return extractIncomingContent(msg);
}

/**
 * Consulta en Supabase el lead más reciente de esta persona (por whatsapp_jid o teléfono)
 * para mantener memoria real aunque pasen días o se reinicie el servidor.
 */
async function findRecentLeadForClient({ chatKey, safePhone, hiddenPhone }) {
  try {
    const sinceIso = new Date(Date.now() - PERSISTED_LEAD_LOOKBACK_DAYS * 86400000).toISOString();
    const filters = [];
    if (chatKey) filters.push(`whatsapp_jid.eq.${chatKey}`);
    if (!hiddenPhone && safePhone && safePhone.length >= 7) {
      const token = safePhone.length >= 10 ? safePhone.slice(-10) : safePhone;
      filters.push(`cliente_telefono.ilike.%${token}%`);
    }
    if (filters.length === 0) return null;

    const { data, error } = await supabase
      .from('leads')
      .select('id, titulo, cliente_nombre, cliente_empresa, cliente_telefono, notas, estado, levantamiento_id, proyecto_id, created_at')
      .or(filters.join(','))
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(1);

    if (error || !data || data.length === 0) return null;
    return data[0];
  } catch (err) {
    console.warn('[BOT] No se pudo consultar leads previos:', err.message);
    return null;
  }
}

function isPlaceholder(val) {
  const s = normalizeMatchText(val);
  if (!s) return true;
  return [
    'n/a',
    'na',
    'ninguno',
    'no especificado',
    'no indicado',
    'pendiente',
    'sin definir',
    'desconocido',
    'oculto',
    'cliente',
    'un cliente',
    'usuario',
    'null',
    '-'
  ].includes(s);
}

function isValidClientPhone(val) {
  if (isPlaceholder(val)) return false;
  const digits = String(val || '').replace(/[^0-9]/g, '');
  return digits.length >= 7 && digits.length <= 13;
}

/**
 * Comprueba que el nombre de contacto realmente haya aparecido en lo que escribió el cliente
 * (y no sea una copia inventada o el nombre del negocio).
 */
function wasNameMentionedByClient(contactName, userMessagesText, empresa) {
  const normName = normalizeMatchText(contactName);
  if (!normName || isPlaceholder(normName)) return false;
  const normEmpresa = normalizeMatchText(empresa);
  if (normEmpresa && normName === normEmpresa) return false;

  const normCorpus = normalizeMatchText(userMessagesText);
  const tokens = normName.split(/\s+/).filter((w) => w.length >= 2);
  if (tokens.length === 0) return false;
  return tokens.some((tok) => normCorpus.includes(tok));
}

function sanitizeReply(text, fallback = '¿En qué podemos servirle?') {
  let clean = String(text || '').trim();
  if (!clean || clean.startsWith('{') || clean.startsWith('```')) {
    return fallback;
  }
  clean = clean.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (clean.length > 340) {
    clean = `${clean.slice(0, 337).trim()}...`;
  }
  return clean;
}

async function sendBotReply(replyJid, fallbackReplyJid, text) {
  try {
    await sendWhatsAppMessage(replyJid, { text }, { skipOnWhatsApp: true });
    botDiagnostics.lastRepliedAt = new Date().toISOString();
    botDiagnostics.repliesSent += 1;
    botDiagnostics.lastError = null;
  } catch (err) {
    if (fallbackReplyJid && fallbackReplyJid !== replyJid) {
      console.warn(`[BOT] Falló envío a ${replyJid} (${err.message}), reintentando con ${fallbackReplyJid}...`);
      await sendWhatsAppMessage(fallbackReplyJid, { text }, { skipOnWhatsApp: true });
      botDiagnostics.lastRepliedAt = new Date().toISOString();
      botDiagnostics.repliesSent += 1;
      botDiagnostics.lastError = null;
      return;
    }
    throw err;
  }
}

async function processBufferedMessages(chatKey) {
  const buffer = pendingBuffers.get(chatKey);
  if (!buffer || buffer.items.length === 0) return;

  if (processingChats.has(chatKey)) {
    buffer.timer = setTimeout(() => processBufferedMessages(chatKey), 2000);
    return;
  }

  pendingBuffers.delete(chatKey);
  const combinedText = buffer.items.join('\n').trim();
  const pushName = buffer.pushName || 'Cliente';
  const { replyJid, fallbackReplyJid, safePhone, hiddenPhone } = buffer;
  if (!combinedText) return;

  const pauseUntil = humanPausedChats.get(chatKey);
  if (pauseUntil && Date.now() < pauseUntil) {
    appendToHistory(chatKey, 'user', combinedText);
    return;
  }

  processingChats.add(chatKey);

  try {
    if (!hiddenPhone && (await isInternalEmployeePhone(safePhone))) {
      botDiagnostics.lastSkippedReason = 'internal_employee_phone';
      console.log(`[BOT] Ignorado en proceso: teléfono interno (${safePhone}).`);
      return;
    }

    if (!checkAiRateLimit()) {
      await sendBotReply(replyJid, fallbackReplyJid, 'Un momento por favor, enseguida le atendemos.');
      return;
    }

    const [clientProjects, persistedLead] = await Promise.all([
      (async () => {
        if (!hiddenPhone && safePhone.length >= 7) {
          const matchToken = safePhone.length >= 10 ? safePhone.slice(-10) : safePhone;
          const { data } = await supabase
            .from('proyectos')
            .select('id, titulo')
            .or(`cliente_telefono.ilike.%${matchToken}%,notas.ilike.%${matchToken}%`)
            .not('estado', 'in', '("Cancelado_Oculto","Archivado")')
            .order('fecha_ultima_actualizacion', { ascending: false })
            .limit(3);
          return data || [];
        }
        return [];
      })(),
      findRecentLeadForClient({ chatKey, safePhone, hiddenPhone })
    ]);

    const chatState = getChatState(chatKey);
    const hasMemoryRecentLead = Boolean(
      chatState.recentLeadId &&
        Date.now() - chatState.recentLeadAt < RECENT_ORDER_WINDOW_MS
    );
    const activeLeadId = chatState.recentLeadId || persistedLead?.id || null;
    const hasKnownLead = hasMemoryRecentLead || Boolean(persistedLead);

    const formattedKnownPhone = !hiddenPhone
      ? normalizePhoneVE(safePhone) || safePhone
      : persistedLead?.cliente_telefono && isValidClientPhone(persistedLead.cliente_telefono)
      ? persistedLead.cliente_telefono
      : '';

    const knownContactName =
      persistedLead?.cliente_nombre && !isPlaceholder(persistedLead.cliente_nombre)
        ? persistedLead.cliente_nombre
        : '';

    // Importante: NO enviamos pushName al prompt para que la IA SIEMPRE pida el nombre real de la persona
    let dynamicPrompt = SYSTEM_PROMPT;
    dynamicPrompt += `\n\nDATOS DEL CHAT ACTUAL:`;
    dynamicPrompt += `\n- Es primer mensaje del chat: ${chatState.history.length === 0 && !persistedLead ? 'SÍ' : 'NO'}`;
    dynamicPrompt += knownContactName
      ? `\n- Nombre de la persona YA CONOCIDO de su solicitud anterior: ${knownContactName} (NO vuelvas a pedírselo; trátalo con naturalidad).`
      : `\n- Nombre de la persona: DESCONOCIDO hasta que el cliente lo diga explícitamente en el chat (NO inventes ni uses el nombre del negocio como nombre de persona).`;
    dynamicPrompt += formattedKnownPhone
      ? `\n- Teléfono del chat YA CONOCIDO Y VERIFICADO: ${formattedKnownPhone} (NO hace falta pedirlo, úsalo en cliente_telefono).`
      : `\n- Teléfono del chat: OCULTO POR PRIVACIDAD DE WHATSAPP (OBLIGATORIO pedir su número de teléfono antes de registrar la solicitud; si dice "es este mismo número", explica brevemente que por privacidad de WhatsApp el sistema no puede leerlo automáticamente y pídele que lo escriba).`;

    if (persistedLead) {
      const fechaLead = new Date(persistedLead.created_at).toLocaleDateString('es-VE', {
        day: 'numeric',
        month: 'short',
        timeZone: 'America/Caracas'
      });
      const estadoDesc = persistedLead.proyecto_id
        ? 'ya convertido en proyecto activo'
        : persistedLead.levantamiento_id
        ? 'con levantamiento técnico programado'
        : persistedLead.estado === 'contactado'
        ? 'ya atendido/contactado por un asesor'
        : 'registrado y pendiente de contacto comercial';

      dynamicPrompt += `\n- SOLICITUD PREVIA REGISTRADA EN BASE DE DATOS (${fechaLead}, ${estadoDesc}):`;
      dynamicPrompt += `\n  * Trabajo: "${persistedLead.titulo}" | Empresa: "${persistedLead.cliente_empresa || 'Particular'}" | Contacto: "${persistedLead.cliente_nombre || ''}"`;
      if (persistedLead.notas) {
        dynamicPrompt += `\n  * Notas previas: "${String(persistedLead.notas).slice(0, 260)}"`;
      }
      dynamicPrompt += `\n  * REGLA: NO dupliques esta solicitud ni vuelvas a pedir sus datos. Si pregunta cómo va, confirma brevemente que ya está registrada y el asesor le responderá. Si envía detalles extra, medidas, ubicación o fotos sobre este mismo trabajo, usa Caso 6 ("agregar_detalle"). Solo usa "lead_listo" si pide explícitamente un trabajo NUEVO distinto.`;
    } else if (hasMemoryRecentLead) {
      dynamicPrompt += `\n- AVISO IMPORTANTE: Este cliente ACABA de registrar una solicitud en esta conversación. Si envía detalles extra, usa Caso 6 ("agregar_detalle") y NO crees una solicitud duplicada salvo que pida explícitamente un segundo trabajo diferente.`;
    }

    if (clientProjects.length > 0) {
      const list = clientProjects.map((p) => `- "${p.titulo}"`).join('\n');
      dynamicPrompt += `\n- Proyectos activos registrados de este cliente:\n${list}\nSi pregunta por avance, aplica Caso 5.`;
    }

    const { text: rawResult, model } = await generateWithCascade({
      systemInstruction: dynamicPrompt,
      prompt: combinedText,
      history: chatState.history,
      jsonMode: true
    });

    console.log(`[BOT] Respuesta IA (${model}) para ${chatKey}`);

    const classification = safeParseJson(rawResult, {
      tipo: 'conversacion',
      respuesta: 'Disculpe, ¿podría escribirnos brevemente en qué podemos ayudarle?'
    });

    appendToHistory(chatKey, 'user', combinedText);

    if (classification.tipo === 'escalar') {
      const replyText = sanitizeReply(
        classification.respuesta,
        'Entendido, un asesor comercial le atenderá a la brevedad.'
      );
      appendToHistory(chatKey, 'model', replyText);
      await sendBotReply(replyJid, fallbackReplyJid, replyText);
      humanPausedChats.set(chatKey, Date.now() + HUMAN_PAUSE_MS);

      const displayPhone = hiddenPhone ? '(Número oculto por WhatsApp)' : formattedKnownPhone;
      await notifyRoles({
        roles: ['director_comercial', 'direccion_general'],
        pushTitle: '🚨 Atención Comercial Requerida',
        pushBody: `El bot escaló la conversación con ${pushName}.`,
        waText: `🚨 *Atención Requerida*\nEl agente escaló una conversación.\n\n👤 *Cliente:* ${pushName} (${displayPhone})\n💬 *Mensaje:* "${combinedText}"\n\n_Bot pausado por 2 horas para este chat._`
      });
      return;
    }

    if (classification.tipo === 'agregar_detalle' && hasKnownLead && activeLeadId) {
      const extraNote = String(classification.detalle || combinedText).trim();
      const { data: existingLead } = await supabase
        .from('leads')
        .select('id, notas')
        .eq('id', activeLeadId)
        .maybeSingle();

      if (existingLead) {
        const mergedNotes = `${existingLead.notas || ''}\n• Detalle adicional (WhatsApp): ${extraNote}`.trim();
        await supabase
          .from('leads')
          .update({ notas: mergedNotes, updated_at: new Date().toISOString() })
          .eq('id', existingLead.id);
      }

      const replyText = sanitizeReply(
        classification.respuesta,
        '¡Anotado! Sumamos ese detalle a su solicitud.'
      );
      appendToHistory(chatKey, 'model', replyText, {
        recentLeadId: activeLeadId,
        recentLeadAt: Date.now()
      });
      await sendBotReply(replyJid, fallbackReplyJid, replyText);
      return;
    }

    if (classification.tipo === 'lead_listo' || classification.tipo === 'proyecto_listo') {
      const titulo = String(classification.titulo || '').trim();
      const empresa = String(classification.empresa || persistedLead?.cliente_empresa || '').trim();
      const contacto = String(classification.nombre_cliente || knownContactName || '').trim();
      const rawCliPhone = String(classification.cliente_telefono || '').trim();
      const telefonoFinal = isValidClientPhone(rawCliPhone)
        ? (normalizePhoneVE(rawCliPhone) || rawCliPhone)
        : isValidClientPhone(formattedKnownPhone)
        ? (normalizePhoneVE(formattedKnownPhone) || formattedKnownPhone)
        : !hiddenPhone && isValidClientPhone(safePhone)
        ? (normalizePhoneVE(safePhone) || safePhone)
        : '';

      const allUserText = [
        ...chatState.history
          .filter((h) => h.role === 'user')
          .map((h) => h.parts?.[0]?.text || ''),
        combinedText
      ].join(' ');

      const hasRealName =
        Boolean(knownContactName && normalizeMatchText(contacto) === normalizeMatchText(knownContactName)) ||
        wasNameMentionedByClient(contacto, allUserText, empresa);

      const missing = [];
      if (isPlaceholder(titulo)) missing.push('el trabajo que necesita');
      if (isPlaceholder(empresa)) missing.push('el nombre de su negocio o empresa');
      if (!hasRealName) missing.push('su nombre');
      if (!telefonoFinal) missing.push('un número de teléfono de contacto');

      if (missing.length > 0) {
        const privacyHint =
          !telefonoFinal && hiddenPhone
            ? ' (por privacidad de WhatsApp nuestro sistema no puede leer su número automáticamente)'
            : '';
        const askText = `Para registrar su solicitud, ¿me indica por favor ${missing.join(' y ')}${privacyHint}?`;
        appendToHistory(chatKey, 'model', askText);
        await sendBotReply(replyJid, fallbackReplyJid, askText);
        return;
      }

      const nowIso = new Date().toISOString();
      const notasFinales = String(classification.notas || combinedText).trim();

      // Guardar PRIMERO en public.leads (NUNCA crear proyectos automáticamente desde WhatsApp)
      const { data: createdLead, error: insertErr } = await supabase
        .from('leads')
        .insert([
          {
            titulo,
            cliente_nombre: contacto,
            cliente_empresa: empresa,
            cliente_telefono: telefonoFinal,
            notas: notasFinales,
            fuente: 'whatsapp',
            estado: 'nuevo',
            whatsapp_jid: chatKey,
            created_at: nowIso,
            updated_at: nowIso
          }
        ])
        .select('id, titulo, cliente_empresa, cliente_nombre, cliente_telefono')
        .single();

      if (insertErr) {
        botDiagnostics.lastError = `Error guardando lead: ${insertErr.message}`;
        console.error('[BOT] Error guardando lead en Supabase:', insertErr.message);
        // Avisar al equipo comercial aunque falte la tabla leads para nunca perder un cliente
        await notifyRoles({
          roles: ['director_comercial', 'direccion_general', 'gerente_operaciones', 'master'],
          pushTitle: '📩 Solicitud WhatsApp (revisar)',
          pushBody: `${empresa} (${contacto} · ${telefonoFinal}): ${titulo}`,
          waText: `📩 *Nueva Solicitud de Cliente (WhatsApp)*\n*Trabajo:* ${titulo}\n*Empresa:* ${empresa}\n*Contacto:* ${contacto}\n*Teléfono:* ${telefonoFinal}\n*Detalle:* ${notasFinales}`
        });
      } else {
        botDiagnostics.lastLeadSavedAt = nowIso;
        console.log('[BOT] Lead guardado desde WhatsApp:', createdLead.id, titulo);

        await notifyRoles({
          roles: ['director_comercial', 'direccion_general', 'gerente_operaciones', 'master'],
          pushTitle: `📩 Nuevo Lead: ${empresa}`,
          pushBody: `${contacto} (${telefonoFinal}) solicita: ${titulo}`,
          waText: `📩 *Nuevo Lead por WhatsApp*\n*Trabajo:* ${titulo}\n*Empresa:* ${empresa}\n*Contacto:* ${contacto}\n*Teléfono:* ${telefonoFinal}\n*Detalle:* ${notasFinales}\n\n_Revísalo en la sección Leads de la app._`,
          data: { type: 'leads', id: String(createdLead.id) }
        });
      }

      const confirmText = '¡Listo! Registramos su solicitud y un asesor comercial le contactará pronto.';
      await sendBotReply(replyJid, fallbackReplyJid, confirmText);

      appendToHistory(
        chatKey,
        'model',
        `${confirmText} [Lead registrado: ${titulo} | Empresa: ${empresa} | Contacto: ${contacto} | Tel: ${telefonoFinal}]`,
        createdLead?.id
          ? { recentLeadId: createdLead.id, recentLeadAt: Date.now() }
          : {}
      );
      return;
    }

    const replyText = sanitizeReply(classification.respuesta, '¿En qué podemos servirle?');
    appendToHistory(chatKey, 'model', replyText);
    await sendBotReply(replyJid, fallbackReplyJid, replyText);
  } catch (err) {
    botDiagnostics.lastError = err.message;
    console.error('[BOT] Error procesando mensaje entrante:', err.message);
  } finally {
    processingChats.delete(chatKey);
  }
}

export async function handleIncomingWhatsAppMessage(m) {
  try {
    if (m?.type && m.type !== 'notify') return;

    const cfg = await getSystemConfig();
    if (cfg.whatsapp_bot_activo === false) {
      botDiagnostics.lastSkippedReason = 'bot_disabled_in_config';
      return;
    }

    const messages = m?.messages || [];
    const nowSec = Math.floor(Date.now() / 1000);

    for (const msg of messages) {
      const msgId = msg?.key?.id;
      if (msgId) {
        if (processedMsgIds.has(msgId)) continue;
        processedMsgIds.add(msgId);
        setTimeout(() => processedMsgIds.delete(msgId), 10 * 60 * 1000);
      }

      const rawRemoteJid = msg?.key?.remoteJid;
      if (
        !rawRemoteJid ||
        rawRemoteJid.includes('@g.us') ||
        rawRemoteJid.includes('@newsletter') ||
        rawRemoteJid === 'status@broadcast'
      ) {
        continue;
      }

      if (!msg?.message) {
        if (msg?.messageStubType) {
          console.warn(`[BOT] Mensaje sin contenido descifrado de ${rawRemoteJid} (stub=${msg.messageStubType}).`);
        }
        continue;
      }

      const msgTs = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
      if (msgTs > 0 && nowSec - msgTs > MAX_MSG_AGE_SECONDS) continue;

      const identity = resolveConversationIdentity(rawRemoteJid, msg.key?.remoteJidAlt);
      const { chatKey, replyJid, fallbackReplyJid, safePhone, hiddenPhone } = identity;

      // 1. Si un humano respondió desde el WhatsApp de Global's, pausar bot 2h para esa persona
      if (msg.key.fromMe) {
        if (botSentMessageIds.has(msg.key.id)) continue;

        const existingBuf = pendingBuffers.get(chatKey);
        if (existingBuf) {
          clearTimeout(existingBuf.timer);
          pendingBuffers.delete(chatKey);
        }

        const humanContent = extractIncomingContent(msg);
        if (humanContent) appendToHistory(chatKey, 'model', humanContent);
        humanPausedChats.set(chatKey, Date.now() + HUMAN_PAUSE_MS);
        console.log(`[BOT] Humano respondió a ${chatKey}. Bot pausado 2h.`);
        continue;
      }

      botDiagnostics.lastIncomingAt = new Date().toISOString();

      // 2. Ignorar mensajes de empleados internos registrados en profiles
      if (!hiddenPhone && (await isInternalEmployeePhone(safePhone))) {
        botDiagnostics.lastSkippedReason = 'internal_employee_phone';
        console.log(`[BOT] Mensaje ignorado: pertenece a un empleado interno (${safePhone}).`);
        continue;
      }

      // 3. Si el chat está pausado por atención humana, registrar sin gastar cuota de transcripción ni IA
      const pauseUntil = humanPausedChats.get(chatKey);
      if (pauseUntil && Date.now() < pauseUntil) {
        botDiagnostics.lastSkippedReason = 'human_paused_2h';
        const lightContent = extractIncomingContent(msg);
        if (lightContent) appendToHistory(chatKey, 'user', lightContent);
        continue;
      }
      if (pauseUntil) humanPausedChats.delete(chatKey);

      // 4. Extraer texto, transcribir nota de voz si es audio, o marcador de multimedia
      const incomingContent = await resolveIncomingContentWithMedia(msg);
      if (!incomingContent) continue;

      console.log(`[BOT] Entrante de ${chatKey} (${msg.pushName || 'cliente'}, telOculto=${hiddenPhone}): "${incomingContent.slice(0, 80)}"`);

      // 5. Agrupar ráfagas de mensajes consecutivos durante DEBOUNCE_MS para responder una sola vez
      const existing = pendingBuffers.get(chatKey);
      if (existing) {
        clearTimeout(existing.timer);
        existing.items.push(incomingContent);
        existing.pushName = msg.pushName || existing.pushName;
        existing.replyJid = replyJid;
        if (fallbackReplyJid) existing.fallbackReplyJid = fallbackReplyJid;
        if (!hiddenPhone) {
          existing.safePhone = safePhone;
          existing.hiddenPhone = false;
        }
        existing.timer = setTimeout(() => processBufferedMessages(chatKey), DEBOUNCE_MS);
      } else {
        const timer = setTimeout(() => processBufferedMessages(chatKey), DEBOUNCE_MS);
        pendingBuffers.set(chatKey, {
          items: [incomingContent],
          pushName: msg.pushName || 'Cliente',
          replyJid,
          fallbackReplyJid,
          safePhone,
          hiddenPhone,
          timer
        });
      }
    }
  } catch (err) {
    botDiagnostics.lastError = err.message;
    console.error('[BOT] Error en handleIncomingWhatsAppMessage:', err.message);
  }
}
