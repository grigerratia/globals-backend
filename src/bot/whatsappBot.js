import { supabase } from '../config/supabase.js';
import { generateWithCascade, checkAiRateLimit, safeParseJson } from '../services/ai.js';
import { sendWhatsAppMessage, botSentMessageIds } from '../services/whatsapp.js';
import { notifyRoles, getProfilesByRoles } from '../services/notifications.js';
import { normalizePhoneDigits } from '../utils/phone.js';
import { getSystemConfig } from '../services/systemConfig.js';

const SYSTEM_PROMPT = `Eres el asistente virtual de atención al cliente de Global's Comunicación Total (publicidad exterior e interior: vallas, corpóreos normales e iluminados, stands, señalética, letreros, diseño de logos, identidad visual, rotulación de vehículos, impresión en gran formato e impresión 3D para acabados).
Horario de atención: lunes a viernes de 8:30 a.m. a 6:00 p.m.

ESTILO OBLIGATORIO (CERO TEXTOS LARGOS):
- Responde SIEMPRE en 1 o 2 frases muy cortas (máximo ~35 palabras). Cero relleno corporativo ni listas largas.
- Máximo 1 emoji (o ninguno). Tono cordial, claro y natural.
- SOLO si es el PRIMER mensaje del chat y el cliente únicamente saluda ("hola", "buenas", "buenos días", etc.), responde exactamente:
  "¡Hola! Bienvenido a Global's, ¿en qué podemos servirle?"
- Si ya existe historial previo en el chat, NUNCA repitas el saludo de bienvenida.
- Si preguntan por el horario, responde: "Nuestro horario es de lunes a viernes de 8:30 a.m. a 6:00 p.m." (NUNCA digas "dentro de ese horario" ni "Quedamos a su disposición").

PROHIBICIONES ESTRICTAS:
1. NUNCA des precios, costos, rangos ni estimados. Di brevemente que el presupuesto depende de medidas y materiales, y pide solo los datos faltantes para cotizar.
2. NUNCA prometas tiempos exactos de entrega ni detalles de facturación/métodos de pago; indica que el asesor confirma eso en la cotización.
3. NUNCA menciones fases, columnas ni nombres internos (levantamiento, diseño, fabricación, logística, instalación o personal). Si preguntan cómo va su proyecto, aplica el Caso 5.
4. NUNCA inventes direcciones exactas ni servicios que Global's no ofrece. Si preguntan ubicación, di solo que atendemos en Cumaná, Estado Sucre, y que un asesor puede compartirles la dirección exacta.
5. MEMORIA REAL: Lee el historial completo antes de responder. NUNCA vuelvas a pedir un dato que el cliente ya dio (trabajo, empresa, contacto o teléfono). Si el teléfono ya viene identificado en el chat, NO lo pidas.

MANEJO DE CUALQUIER SITUACIÓN SIN CONFUNDIRTE:
- Nota de voz sin texto ([AUDIO]): responde breve que por aquí solo lees texto y pídele que escriba en una línea lo que necesita.
- Foto/PDF sin texto ([IMAGEN] o [DOCUMENTO]): confirma que lo recibiste y pide brevemente qué trabajo necesita y para qué empresa.
- Pedido recién registrado + detalle extra del cliente: NO vuelvas a usar "proyecto_listo"; usa "agregar_detalle" para sumar la nota al pedido existente y confirma en 1 frase corta.
- Reclamo, molestia, urgencia compleja o petición de hablar con un humano: usa "escalar" de inmediato.
- Temas ajenos (empleo/CV, proveedores, alianzas o número equivocado): responde con cortesía en 1 frase sin ofrecer cotización; si es proveedor o propuesta comercial seria, usa "escalar".
- Servicio que Global's NO realiza: indícalo amablemente en 1 frase mencionando que nos especializamos en publicidad exterior, avisos, corpóreos, señalética, rotulación y diseño.

PARA REGISTRAR UN PEDIDO NUEVO NECESITAS ESTOS 4 DATOS REALES (NUNCA inventes ni uses "N/A" o "Pendiente"):
1. Qué trabajo necesita (con medida o idea básica).
2. Nombre de la empresa o negocio (si es particular, "Particular").
3. Nombre de la persona de contacto.
4. Teléfono de contacto (solo si el chat aparece con número oculto).
Pide en UN solo mensaje breve únicamente lo que falte.

FORMATO DE RESPUESTA:
Devuelve SIEMPRE y ÚNICAMENTE un JSON válido (sin markdown ni texto fuera del JSON).

Caso 1 (saludo, duda, pedir datos faltantes o conversación general):
{ "tipo": "conversacion", "respuesta": "..." }

Caso 2 (pide asesor/humano, reclamo o caso técnico/comercial complejo):
{ "tipo": "escalar", "respuesta": "Entendido, un asesor comercial le atenderá a la brevedad." }

Caso 3 (solo agradece o se despide tras registrar un pedido):
{ "tipo": "conversacion", "respuesta": "¡Con gusto! Un asesor se pondrá en contacto pronto." }

Caso 4 (YA tienes los 4 datos reales para un pedido NUEVO y NO hay uno recién creado en este chat):
{
  "tipo": "proyecto_listo",
  "titulo": "[Tipo de trabajo] - [Empresa]",
  "nombre_cliente": "Persona de contacto",
  "empresa": "Nombre de la empresa",
  "cliente_telefono": "04141234567",
  "notas": "Resumen claro del requerimiento",
  "estado": "Levantamiento Técnico"
}

Caso 5 (pregunta por avance o estatus de un proyecto existente):
{ "tipo": "conversacion", "respuesta": "Su proyecto se encuentra actualmente en desarrollo. Le avisaremos por aquí apenas haya novedades." }

Caso 6 (el cliente agrega un detalle adicional sobre un pedido que ACABA de registrar en esta misma conversación):
{ "tipo": "agregar_detalle", "detalle": "Resumen breve del detalle agregado", "respuesta": "¡Anotado! Sumamos ese detalle a su solicitud." }`;

const activeChats = new Map();          // jid -> { history, updatedAt, recentProjectId, recentProjectAt }
const humanPausedChats = new Map();     // jid -> expiresAt
const pendingBuffers = new Map();       // jid -> { items: string[], pushName: string, timer: Timeout }
const processingJids = new Set();       // jid en curso

const MAX_CHAT_HISTORY = 16;
const CHAT_TTL_MS = 12 * 60 * 60 * 1000;
const HUMAN_PAUSE_MS = 2 * 60 * 60 * 1000;
const RECENT_ORDER_WINDOW_MS = 2 * 60 * 60 * 1000;
const DEBOUNCE_MS = 4500;
const MAX_MSG_AGE_SECONDS = 180;

// Caché de teléfonos internos (empleados activos) para que el bot NUNCA los atienda como clientes
let internalPhonesCache = new Set();
let internalPhonesUpdatedAt = 0;
const INTERNAL_PHONES_TTL_MS = 3 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [jid, entry] of activeChats.entries()) {
    if (now - entry.updatedAt > CHAT_TTL_MS) activeChats.delete(jid);
  }
  for (const [jid, expiresAt] of humanPausedChats.entries()) {
    if (now > expiresAt) humanPausedChats.delete(jid);
  }
}, 30 * 60 * 1000);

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

function getChatState(jid) {
  return (
    activeChats.get(jid) || {
      history: [],
      updatedAt: Date.now(),
      recentProjectId: null,
      recentProjectAt: 0
    }
  );
}

function appendToHistory(jid, role, text, extra = {}) {
  if (!text) return;
  const prev = getChatState(jid);
  const history = [...prev.history, { role, parts: [{ text }] }].slice(-MAX_CHAT_HISTORY);
  activeChats.set(jid, {
    ...prev,
    ...extra,
    history,
    updatedAt: Date.now()
  });
}

function unwrapMessage(message) {
  let m = message;
  if (!m) return null;
  if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
  if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
  if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
  if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
  return m;
}

function extractIncomingContent(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return null;

  // Ignorar mensajes técnicos, stickers y reacciones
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
    ''
  ).trim();

  if (text) {
    if (m.imageMessage) return `[IMAGEN con texto]: ${text}`;
    if (m.documentMessage) return `[DOCUMENTO con texto]: ${text}`;
    return text;
  }

  if (m.audioMessage) return '[AUDIO sin texto]';
  if (m.imageMessage) return '[IMAGEN sin texto]';
  if (m.videoMessage) return '[VIDEO sin texto]';
  if (m.documentMessage) return '[DOCUMENTO sin texto]';
  if (m.locationMessage || m.liveLocationMessage) return '[UBICACIÓN enviada]';
  if (m.contactMessage || m.contactsArrayMessage) return '[CONTACTO enviado]';

  return null;
}

function isHiddenMetaLid(remoteJid, safePhone) {
  return remoteJid.includes('@lid') || safePhone.length >= 14;
}

function isPlaceholder(val) {
  const s = String(val || '').trim().toLowerCase();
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
    'null',
    '-'
  ].includes(s);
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

async function processBufferedMessages(remoteJid) {
  const buffer = pendingBuffers.get(remoteJid);
  if (!buffer || buffer.items.length === 0) return;

  if (processingJids.has(remoteJid)) {
    buffer.timer = setTimeout(() => processBufferedMessages(remoteJid), 2000);
    return;
  }

  pendingBuffers.delete(remoteJid);
  const combinedText = buffer.items.join('\n').trim();
  const pushName = buffer.pushName || 'un cliente';
  const altPhoneJid = buffer.altPhoneJid || null;
  if (!combinedText) return;

  const pauseUntil = humanPausedChats.get(remoteJid);
  if (pauseUntil && Date.now() < pauseUntil) {
    appendToHistory(remoteJid, 'user', combinedText);
    return;
  }

  processingJids.add(remoteJid);

  try {
    const phoneSourceJid = altPhoneJid || remoteJid;
    const rawPhone = phoneSourceJid.split('@')[0].split(':')[0];
    const safePhone = rawPhone.replace(/[^0-9]/g, '');
    const hiddenPhone = isHiddenMetaLid(phoneSourceJid, safePhone);

    // Doble verificación: nunca atender empleados internos
    if (!hiddenPhone && (await isInternalEmployeePhone(safePhone))) {
      return;
    }

    if (!checkAiRateLimit()) {
      await sendWhatsAppMessage(remoteJid, {
        text: 'Un momento por favor, enseguida le atendemos.'
      });
      return;
    }

    // Buscar proyectos existentes del cliente usando últimos 10 dígitos (cubre 0414... y 58414...)
    let clientProjects = [];
    if (safePhone.length >= 7) {
      const matchToken = !hiddenPhone && safePhone.length >= 10 ? safePhone.slice(-10) : safePhone;
      const { data } = await supabase
        .from('proyectos')
        .select('id, titulo')
        .or(`cliente_telefono.ilike.%${matchToken}%,notas.ilike.%${matchToken}%`)
        .not('estado', 'in', '("Cancelado_Oculto","Archivado")')
        .order('fecha_ultima_actualizacion', { ascending: false })
        .limit(3);
      clientProjects = data || [];
    }

    const chatState = getChatState(remoteJid);
    const hasRecentOrder = Boolean(
      chatState.recentProjectId &&
        Date.now() - chatState.recentProjectAt < RECENT_ORDER_WINDOW_MS
    );

    let dynamicPrompt = SYSTEM_PROMPT;
    dynamicPrompt += `\n\nDATOS DEL CHAT ACTUAL:`;
    dynamicPrompt += `\n- Es primer mensaje del chat: ${chatState.history.length === 0 ? 'SÍ' : 'NO'}`;
    dynamicPrompt += `\n- Nombre de perfil WhatsApp: ${pushName}`;
    dynamicPrompt += hiddenPhone
      ? `\n- Teléfono del chat: OCULTO (pídelo antes de registrar un pedido nuevo).`
      : `\n- Teléfono del chat YA CONOCIDO: ${safePhone} (NO lo pidas de nuevo).`;

    if (hasRecentOrder) {
      dynamicPrompt += `\n- AVISO IMPORTANTE: Este cliente ACABA de registrar un pedido en esta conversación. Si envía detalles extra, usa Caso 6 ("agregar_detalle") y NO crees un proyecto duplicado salvo que pida explícitamente un segundo trabajo diferente.`;
    }

    if (clientProjects.length > 0) {
      const list = clientProjects.map((p) => `- "${p.titulo}"`).join('\n');
      dynamicPrompt += `\n- Proyectos activos registrados de este cliente:\n${list}\nSi pregunta por avance, aplica Caso 5.`;
    }

    const { text: rawResult } = await generateWithCascade({
      systemInstruction: dynamicPrompt,
      prompt: combinedText,
      history: chatState.history,
      jsonMode: true
    });

    const classification = safeParseJson(rawResult, {
      tipo: 'conversacion',
      respuesta: 'Disculpe, ¿podría escribirnos brevemente en qué podemos ayudarle?'
    });

    appendToHistory(remoteJid, 'user', combinedText);

    if (classification.tipo === 'escalar') {
      const replyText = sanitizeReply(
        classification.respuesta,
        'Entendido, un asesor comercial le atenderá a la brevedad.'
      );
      appendToHistory(remoteJid, 'model', replyText);
      await sendWhatsAppMessage(remoteJid, { text: replyText });
      humanPausedChats.set(remoteJid, Date.now() + HUMAN_PAUSE_MS);

      const displayPhone = hiddenPhone ? '(Número oculto por Meta)' : safePhone;
      await notifyRoles({
        roles: ['director_comercial', 'direccion_general'],
        pushTitle: '🚨 Atención Comercial Requerida',
        pushBody: `El bot escaló la conversación con ${pushName}.`,
        waText: `🚨 *Atención Requerida*\nEl agente escaló una conversación.\n\n👤 *Cliente:* ${pushName} (${displayPhone})\n💬 *Mensaje:* "${combinedText}"\n\n_Bot pausado por 2 horas para este chat._`
      });
      return;
    }

    if (classification.tipo === 'agregar_detalle' && hasRecentOrder) {
      const extraNote = String(classification.detalle || combinedText).trim();
      const { data: existingProj } = await supabase
        .from('proyectos')
        .select('id, notas')
        .eq('id', chatState.recentProjectId)
        .maybeSingle();

      if (existingProj) {
        const mergedNotes = `${existingProj.notas || ''}\n• Detalle adicional (WhatsApp): ${extraNote}`.trim();
        await supabase
          .from('proyectos')
          .update({ notas: mergedNotes, fecha_ultima_actualizacion: new Date().toISOString() })
          .eq('id', existingProj.id);
      }

      const replyText = sanitizeReply(
        classification.respuesta,
        '¡Anotado! Sumamos ese detalle a su solicitud.'
      );
      appendToHistory(remoteJid, 'model', replyText);
      await sendWhatsAppMessage(remoteJid, { text: replyText });
      return;
    }

    if (classification.tipo === 'proyecto_listo') {
      const titulo = String(classification.titulo || '').trim();
      const empresa = String(classification.empresa || '').trim();
      const contacto = String(classification.nombre_cliente || '').trim();
      const rawCliPhone = String(classification.cliente_telefono || '').trim();
      const telefonoFinal = !isPlaceholder(rawCliPhone)
        ? rawCliPhone
        : !hiddenPhone
        ? safePhone
        : '';

      // Validación estricta para evitar proyectos incompletos o con relleno
      const missing = [];
      if (isPlaceholder(titulo)) missing.push('el trabajo que necesita');
      if (isPlaceholder(empresa)) missing.push('el nombre de la empresa o negocio');
      if (isPlaceholder(contacto)) missing.push('su nombre');
      if (!telefonoFinal) missing.push('un número de teléfono de contacto');

      if (missing.length > 0) {
        const askText = `Para registrar su solicitud, ¿me indica por favor ${missing.join(' y ')}?`;
        appendToHistory(remoteJid, 'model', askText);
        await sendWhatsAppMessage(remoteJid, { text: askText });
        return;
      }

      const confirmText = '¡Listo! Registramos su solicitud y un asesor comercial le contactará pronto.';
      await sendWhatsAppMessage(remoteJid, { text: confirmText });

      const lideres = await getProfilesByRoles([
        'director_comercial',
        'gerente_operaciones',
        'asistente_operaciones'
      ]);

      const encargadosDefault = lideres.map((l) => ({
        id: l.id,
        user_id: l.id,
        nombre: l.nombre,
        rol: l.cargo,
        email: l.email,
        telefono: l.telefono
      }));

      const nowIso = new Date().toISOString();
      const notasFinales = `${String(classification.notas || '').trim()}\n\n[WJID:${safePhone}]`.trim();

      const { data: createdProj, error: insertErr } = await supabase
        .from('proyectos')
        .insert([
          {
            titulo,
            cliente_nombre: contacto || pushName,
            cliente_empresa: empresa,
            cliente_telefono: telefonoFinal,
            notas: notasFinales,
            estado: classification.estado || 'Levantamiento Técnico',
            orden: 0,
            materiales: [],
            fecha_entrega: null,
            fecha_creacion: nowIso,
            fecha_ultimo_movimiento: nowIso,
            fecha_ultima_actualizacion: nowIso,
            encargados: encargadosDefault
          }
        ])
        .select('id')
        .single();

      if (insertErr) {
        console.error('[BOT] Error guardando proyecto desde WhatsApp:', insertErr.message);
      } else {
        console.log('[BOT] Proyecto creado desde WhatsApp:', titulo);
      }

      appendToHistory(
        remoteJid,
        'model',
        `${confirmText} [Pedido registrado: ${titulo} | Empresa: ${empresa} | Contacto: ${contacto}]`,
        createdProj?.id
          ? { recentProjectId: createdProj.id, recentProjectAt: Date.now() }
          : {}
      );
      return;
    }

    // Caso 1 / 3 / 5 (conversacion por defecto)
    const replyText = sanitizeReply(classification.respuesta, '¿En qué podemos servirle?');
    appendToHistory(remoteJid, 'model', replyText);
    await sendWhatsAppMessage(remoteJid, { text: replyText });
  } catch (err) {
    console.error('[BOT] Error procesando mensaje entrante:', err.message);
  } finally {
    processingJids.delete(remoteJid);
  }
}

export async function handleIncomingWhatsAppMessage(m) {
  try {
    // Ignorar sincronización histórica al reconectar; procesar únicamente mensajes nuevos en vivo
    if (m?.type && m.type !== 'notify') return;

    const cfg = await getSystemConfig();
    if (cfg.whatsapp_bot_activo === false) return;

    const messages = m?.messages || [];
    const nowSec = Math.floor(Date.now() / 1000);

    for (const msg of messages) {
      if (!msg?.message) continue;

      const remoteJid = msg.key?.remoteJid;
      if (!remoteJid || remoteJid.includes('@g.us') || remoteJid === 'status@broadcast') continue;

      // Descartar mensajes viejos acumulados (> 3 minutos)
      const msgTs = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
      if (msgTs > 0 && nowSec - msgTs > MAX_MSG_AGE_SECONDS) continue;

      // 1. Si un humano respondió desde el WhatsApp de Global's (texto, audio, foto o PDF), pausar bot 2h
      if (msg.key.fromMe) {
        if (botSentMessageIds.has(msg.key.id)) continue;

        const existingBuf = pendingBuffers.get(remoteJid);
        if (existingBuf) {
          clearTimeout(existingBuf.timer);
          pendingBuffers.delete(remoteJid);
        }

        const humanContent = extractIncomingContent(msg);
        if (humanContent) appendToHistory(remoteJid, 'model', humanContent);
        humanPausedChats.set(remoteJid, Date.now() + HUMAN_PAUSE_MS);
        console.log(`[BOT] Humano respondió a ${remoteJid}. Bot pausado 2h.`);
        continue;
      }

      // 2. Ignorar mensajes de empleados internos (en Baileys 7, remoteJidAlt trae el teléfono real si remoteJid es @lid)
      const phoneSourceJid = msg.key?.remoteJidAlt || remoteJid;
      const rawPhone = phoneSourceJid.split('@')[0].split(':')[0];
      const safePhone = rawPhone.replace(/[^0-9]/g, '');
      if (!isHiddenMetaLid(phoneSourceJid, safePhone) && (await isInternalEmployeePhone(safePhone))) {
        continue;
      }

      // 3. Extraer texto o marcador de multimedia (audio, imagen, documento, ubicación)
      const incomingContent = extractIncomingContent(msg);
      if (!incomingContent) continue;

      const pauseUntil = humanPausedChats.get(remoteJid);
      if (pauseUntil && Date.now() < pauseUntil) {
        appendToHistory(remoteJid, 'user', incomingContent);
        continue;
      }
      if (pauseUntil) humanPausedChats.delete(remoteJid);

      // 4. Agrupar ráfagas durante DEBOUNCE_MS antes de responder
      const altPhoneJid = msg.key?.remoteJidAlt || null;
      const existing = pendingBuffers.get(remoteJid);
      if (existing) {
        clearTimeout(existing.timer);
        existing.items.push(incomingContent);
        existing.pushName = msg.pushName || existing.pushName;
        if (altPhoneJid) existing.altPhoneJid = altPhoneJid;
        existing.timer = setTimeout(() => processBufferedMessages(remoteJid), DEBOUNCE_MS);
      } else {
        const timer = setTimeout(() => processBufferedMessages(remoteJid), DEBOUNCE_MS);
        pendingBuffers.set(remoteJid, {
          items: [incomingContent],
          pushName: msg.pushName || 'un cliente',
          altPhoneJid,
          timer
        });
      }
    }
  } catch (err) {
    console.error('[BOT] Error en handleIncomingWhatsAppMessage:', err.message);
  }
}
