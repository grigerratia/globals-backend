import { supabase } from '../config/supabase.js';
import { generateWithCascade, checkAiRateLimit, safeParseJson } from '../services/ai.js';
import { sendWhatsAppMessage, botSentMessageIds } from '../services/whatsapp.js';
import { notifyRoles, getProfilesByRoles } from '../services/notifications.js';

const SYSTEM_PROMPT = `Eres el asistente virtual de Global's (publicidad exterior e interior: vallas, corpóreos normales e iluminados, stands, señalética, letreros, diseño de logos, identidad visual, rotulación de vehículos, impresión en gran formato e impresión 3D para acabados).
Horario de atención: lunes a viernes de 8:30 a.m. a 6:00 p.m.

ESTILO OBLIGATORIO (MUY IMPORTANTE):
- Respuestas CORTAS, cálidas y naturales: máximo 1 o 2 frases breves. Cero textos largos ni relleno corporativo.
- Sin exceso de emojis (máximo 1 o ninguno).
- Si el cliente solo saluda ("hola", "buenos días", etc.), responde exactamente:
  "¡Hola! Bienvenido a Global's, ¿en qué podemos servirle?"
- Si preguntan por el horario, indica: "Nuestro horario es de lunes a viernes de 8:30 a.m. a 6:00 p.m." NUNCA uses la frase "dentro de ese horario" ni "Quedamos a su disposición".

PROHIBICIONES ESTRICTAS:
1. NUNCA des precios, costos, rangos ni estimados. Si preguntan precios, di brevemente que el presupuesto depende de medidas y materiales, y pide solo los datos que falten para cotizar.
2. NUNCA menciones fases, etapas ni columnas internas de un proyecto (como levantamiento, diseño, fabricación, logística o instalación). Si preguntan cómo va su proyecto, responde únicamente que está en desarrollo y que le avisarán ante cualquier novedad.
3. MEMORIA: Lee siempre el historial completo antes de responder. NUNCA vuelvas a pedir un dato que el cliente ya dio (nombre, empresa, teléfono o trabajo). Si ya conoces el teléfono por el chat, no lo pidas de nuevo.

PARA REGISTRAR UN PEDIDO NUEVO NECESITAS ESTOS 4 DATOS:
1. Qué trabajo necesita y detalles básicos (medidas o idea).
2. Nombre de la empresa o negocio.
3. Persona de contacto.
4. Teléfono de contacto (si no viene ya identificado en el chat).
Pide en un solo mensaje breve ÚNICAMENTE los datos que falten.

FORMATO DE RESPUESTA:
Responde SIEMPRE y ÚNICAMENTE con un JSON válido (sin markdown ni texto extra).

Caso 1 (saludo, duda, pedir datos faltantes o conversación general):
{ "tipo": "conversacion", "respuesta": "..." }

Caso 2 (pide hablar con un asesor/humano o hace una consulta técnica/reclamo complejo):
{ "tipo": "escalar", "respuesta": "Entendido, un asesor comercial le atenderá a la brevedad." }

Caso 3 (el cliente solo agradece o se despide tras registrar un pedido):
{ "tipo": "conversacion", "respuesta": "¡Con gusto! Un asesor se pondrá en contacto pronto." }

Caso 4 (YA tienes los 4 datos para registrar un pedido NUEVO):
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
{ "tipo": "conversacion", "respuesta": "Su proyecto se encuentra actualmente en desarrollo. Le avisaremos por aquí apenas haya novedades." }`;

const activeChats = new Map();       // jid -> { history, updatedAt }
const humanPausedChats = new Map();  // jid -> expiresAt
const pendingBuffers = new Map();    // jid -> { texts: string[], pushName: string, timer: Timeout }
const processingJids = new Set();    // jid en curso para evitar doble respuesta simultánea

const MAX_CHAT_HISTORY = 16;
const CHAT_TTL_MS = 12 * 60 * 60 * 1000;
const DEBOUNCE_MS = 4500; // Espera 4.5s para juntar mensajes enviados en ráfaga

setInterval(() => {
  const now = Date.now();
  for (const [jid, entry] of activeChats.entries()) {
    if (now - entry.updatedAt > CHAT_TTL_MS) activeChats.delete(jid);
  }
  for (const [jid, expiresAt] of humanPausedChats.entries()) {
    if (now > expiresAt) humanPausedChats.delete(jid);
  }
}, 30 * 60 * 1000);

function getChatHistory(jid) {
  return [...(activeChats.get(jid)?.history || [])];
}

function appendToHistory(jid, role, text) {
  if (!text) return;
  const history = getChatHistory(jid);
  history.push({ role, parts: [{ text }] });
  activeChats.set(jid, {
    history: history.slice(-MAX_CHAT_HISTORY),
    updatedAt: Date.now()
  });
}

function extractTextMessage(msg) {
  const m = msg?.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function isHiddenMetaLid(remoteJid, safePhone) {
  return remoteJid.includes('@lid') || safePhone.length >= 14;
}

async function processBufferedMessages(remoteJid) {
  const buffer = pendingBuffers.get(remoteJid);
  if (!buffer || buffer.texts.length === 0) return;

  // Si ya hay una respuesta en proceso para este chat, esperar y reintentar
  if (processingJids.has(remoteJid)) {
    buffer.timer = setTimeout(() => processBufferedMessages(remoteJid), 2000);
    return;
  }

  pendingBuffers.delete(remoteJid);
  const combinedText = buffer.texts.join('\n').trim();
  const pushName = buffer.pushName || 'un cliente';
  if (!combinedText) return;

  // Verificar nuevamente pausa humana por si un asesor respondió durante el debounce
  const pauseUntil = humanPausedChats.get(remoteJid);
  if (pauseUntil && Date.now() < pauseUntil) {
    appendToHistory(remoteJid, 'user', combinedText);
    return;
  }

  processingJids.add(remoteJid);

  try {
    if (!checkAiRateLimit()) {
      await sendWhatsAppMessage(remoteJid, {
        text: 'Dame un momento, enseguida te atiendo.'
      });
      return;
    }

    const rawPhone = remoteJid.split('@')[0].split(':')[0];
    const safePhone = rawPhone.replace(/[^0-9]/g, '');
    const hiddenPhone = isHiddenMetaLid(remoteJid, safePhone);

    const { data: clientProjects } = await supabase
      .from('proyectos')
      .select('titulo')
      .or(`cliente_telefono.ilike.%${safePhone}%,notas.ilike.%${safePhone}%`)
      .order('fecha_ultima_actualizacion', { ascending: false })
      .limit(3);

    let dynamicPrompt = SYSTEM_PROMPT;
    dynamicPrompt += `\n\nDATOS DEL CHAT ACTUAL:`;
    dynamicPrompt += `\n- Nombre de perfil WhatsApp: ${pushName}`;
    dynamicPrompt += hiddenPhone
      ? `\n- Teléfono del chat: no visible (pídelo si registras un pedido nuevo).`
      : `\n- Teléfono del chat ya conocido: ${safePhone} (NO necesitas volver a pedirle el número salvo que quiera dar otro).`;

    if (clientProjects && clientProjects.length > 0) {
      const list = clientProjects.map((p) => `- "${p.titulo}"`).join('\n');
      dynamicPrompt += `\n- Proyectos ya registrados de este cliente:\n${list}\nSi pregunta por avance, aplica Caso 5 (di solo que está en desarrollo, sin fases).`;
    }

    const historyBeforeTurn = getChatHistory(remoteJid);

    const { text: rawResult } = await generateWithCascade({
      systemInstruction: dynamicPrompt,
      prompt: combinedText,
      history: historyBeforeTurn,
      jsonMode: true
    });

    const classification = safeParseJson(rawResult, {
      tipo: 'conversacion',
      respuesta: 'Disculpe, ¿podría repetirme lo que necesita?'
    });

    // Guardamos el mensaje del cliente en historial limpio
    appendToHistory(remoteJid, 'user', combinedText);

    if (classification.tipo === 'conversacion') {
      const replyText = (classification.respuesta || '¿En qué podemos servirle?').trim();
      appendToHistory(remoteJid, 'model', replyText);
      await sendWhatsAppMessage(remoteJid, { text: replyText });
      return;
    }

    if (classification.tipo === 'escalar') {
      const replyText = (
        classification.respuesta || 'Entendido, un asesor comercial le atenderá a la brevedad.'
      ).trim();
      appendToHistory(remoteJid, 'model', replyText);
      await sendWhatsAppMessage(remoteJid, { text: replyText });
      humanPausedChats.set(remoteJid, Date.now() + 2 * 60 * 60 * 1000);

      const displayPhone = hiddenPhone ? '(Número oculto por Meta)' : safePhone;
      await notifyRoles({
        roles: ['director_comercial', 'direccion_general'],
        pushTitle: '🚨 Atención Comercial Requerida',
        pushBody: `El bot escaló la conversación con ${pushName}.`,
        waText: `🚨 *Atención Requerida*\nEl bot escaló una conversación.\n\n👤 *Cliente:* ${pushName} (${displayPhone})\n💬 *Mensaje:* "${combinedText}"\n\n_Bot pausado por 2 horas para este chat._`
      });
      return;
    }

    if (classification.tipo === 'proyecto_listo') {
      const confirmText = '¡Listo! Registramos su solicitud y un asesor comercial le contactará pronto.';
      appendToHistory(
        remoteJid,
        'model',
        `${confirmText} [Pedido registrado: ${classification.titulo} | Empresa: ${classification.empresa} | Contacto: ${classification.nombre_cliente}]`
      );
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

      const telefonoFinal =
        (classification.cliente_telefono || '').trim() || (!hiddenPhone ? safePhone : '');
      const notasFinales = `${(classification.notas || '').trim()}\n\n[WJID:${safePhone}]`.trim();

      const { error: insertErr } = await supabase.from('proyectos').insert([
        {
          titulo: classification.titulo,
          cliente_nombre: classification.nombre_cliente || pushName,
          cliente_empresa: classification.empresa || '',
          cliente_telefono: telefonoFinal,
          notas: notasFinales,
          estado: classification.estado || 'Levantamiento Técnico',
          fecha_entrega: null,
          encargados: encargadosDefault
        }
      ]);

      if (insertErr) {
        console.error('[BOT] Error guardando proyecto desde WhatsApp:', insertErr.message);
      } else {
        console.log('[BOT] Proyecto creado desde WhatsApp:', classification.titulo);
      }
    }
  } catch (err) {
    console.error('[BOT] Error procesando mensaje entrante:', err.message);
  } finally {
    processingJids.delete(remoteJid);
  }
}

export async function handleIncomingWhatsAppMessage(m) {
  try {
    const messages = m?.messages || [];
    for (const msg of messages) {
      if (!msg?.message) continue;

      const remoteJid = msg.key?.remoteJid;
      if (!remoteJid || remoteJid.includes('@g.us') || remoteJid === 'status@broadcast') continue;

      const textMessage = extractTextMessage(msg);
      if (!textMessage) continue;

      // Si respondió un humano desde el teléfono de Global's, cancelar buffer y pausar bot 2h
      if (msg.key.fromMe) {
        if (botSentMessageIds.has(msg.key.id)) continue;

        const existingBuf = pendingBuffers.get(remoteJid);
        if (existingBuf) {
          clearTimeout(existingBuf.timer);
          pendingBuffers.delete(remoteJid);
        }

        appendToHistory(remoteJid, 'model', textMessage);
        humanPausedChats.set(remoteJid, Date.now() + 2 * 60 * 60 * 1000);
        console.log(`[BOT] Humano respondió a ${remoteJid}. Bot pausado 2h.`);
        continue;
      }

      const pauseUntil = humanPausedChats.get(remoteJid);
      if (pauseUntil && Date.now() < pauseUntil) {
        appendToHistory(remoteJid, 'user', textMessage);
        continue;
      }
      if (pauseUntil) humanPausedChats.delete(remoteJid);

      // Acumular ráfagas de mensajes durante DEBOUNCE_MS antes de responder
      const existing = pendingBuffers.get(remoteJid);
      if (existing) {
        clearTimeout(existing.timer);
        existing.texts.push(textMessage);
        existing.pushName = msg.pushName || existing.pushName;
        existing.timer = setTimeout(() => processBufferedMessages(remoteJid), DEBOUNCE_MS);
      } else {
        const timer = setTimeout(() => processBufferedMessages(remoteJid), DEBOUNCE_MS);
        pendingBuffers.set(remoteJid, {
          texts: [textMessage],
          pushName: msg.pushName || 'un cliente',
          timer
        });
      }
    }
  } catch (err) {
    console.error('[BOT] Error en handleIncomingWhatsAppMessage:', err.message);
  }
}
