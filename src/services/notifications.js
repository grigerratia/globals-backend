import { supabase } from '../config/supabase.js';
import { messaging } from '../config/firebase.js';
import { toWhatsAppJid } from '../utils/phone.js';
import { sendWhatsAppMessage, isWhatsAppConnected } from './whatsapp.js';
import { getSystemConfig } from './systemConfig.js';

function sanitizeDataPayload(data) {
  if (!data || typeof data !== 'object') return undefined;
  const clean = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined && v !== null) clean[k] = String(v);
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export async function sendPushNotification(titulo, body, userIds, data = null) {
  const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const notifsToInsert = uniqueIds.map((uid) => ({
    user_id: uid,
    titulo,
    mensaje: body
  }));
  const { error: notifErr } = await supabase.from('notificaciones').insert(notifsToInsert);
  if (notifErr) {
    console.error('[NOTIF] Error insertando en notificaciones:', notifErr.message);
  }

  if (!messaging) return;

  const { data: tokenRows, error } = await supabase
    .from('fcm_tokens')
    .select('token')
    .in('user_id', uniqueIds);

  if (error || !tokenRows || tokenRows.length === 0) return;

  const tokens = [...new Set(tokenRows.map((d) => d.token).filter(Boolean))];
  if (tokens.length === 0) return;

  try {
    const cleanData = sanitizeDataPayload(data);
    const response = await messaging.sendEachForMulticast({
      notification: { title: titulo, body },
      ...(cleanData ? { data: cleanData } : {}),
      tokens
    });

    if (response.failureCount > 0) {
      const failedTokens = [];
      response.responses.forEach((resp, idx) => {
        const code = resp.error?.code;
        if (
          !resp.success &&
          (code === 'messaging/invalid-registration-token' ||
            code === 'messaging/registration-token-not-registered')
        ) {
          failedTokens.push(tokens[idx]);
        }
      });
      if (failedTokens.length > 0) {
        await supabase.from('fcm_tokens').delete().in('token', failedTokens);
      }
    }
  } catch (err) {
    console.error('[FCM] Error enviando push:', err.message);
  }
}

export async function getProfilesByRoles(roles = []) {
  const uniqueRoles = [...new Set((roles || []).filter(Boolean))];
  if (!uniqueRoles.length) return [];

  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, nombre, telefono, rol, cargo')
    .eq('activo', true)
    .in('rol', uniqueRoles);

  if (error) {
    console.error('[NOTIF] Error consultando profiles por roles:', error.message);
    return [];
  }
  return data || [];
}

export async function getProfilesByIds(userIds = []) {
  const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
  if (!uniqueIds.length) return [];

  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, nombre, telefono, rol, cargo')
    .eq('activo', true)
    .in('id', uniqueIds);

  if (error) {
    console.error('[NOTIF] Error consultando profiles por IDs:', error.message);
    return [];
  }
  return data || [];
}

export async function getProfilesByEmails(emails = []) {
  const uniqueEmails = [...new Set((emails || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];
  if (!uniqueEmails.length) return [];

  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, nombre, telefono, rol, cargo')
    .eq('activo', true)
    .in('email', uniqueEmails);

  if (error) {
    console.error('[NOTIF] Error consultando profiles por emails:', error.message);
    return [];
  }
  return data || [];
}

export async function resolveTargetProfiles({
  userIds = [],
  emails = [],
  roles = [],
  excludeUserIds = [],
  excludeEmails = []
} = {}) {
  const [byIds, byEmails, byRoles] = await Promise.all([
    userIds.length ? getProfilesByIds(userIds) : Promise.resolve([]),
    emails.length ? getProfilesByEmails(emails) : Promise.resolve([]),
    roles.length ? getProfilesByRoles(roles) : Promise.resolve([])
  ]);

  const excludeIdSet = new Set((excludeUserIds || []).filter(Boolean));
  const excludeEmailSet = new Set((excludeEmails || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));

  const merged = new Map();
  for (const p of [...byIds, ...byEmails, ...byRoles]) {
    if (!p?.id) continue;
    if (excludeIdSet.has(p.id)) continue;
    if (p.email && excludeEmailSet.has(p.email.toLowerCase())) continue;
    merged.set(p.id, p);
  }
  return [...merged.values()];
}

export async function notifyProfiles({
  profiles,
  pushTitle,
  pushBody,
  waText,
  excludeUserId = null,
  data = null
}) {
  if (!profiles || profiles.length === 0) return;

  const uniqueMap = new Map();
  for (const p of profiles) {
    if (!p?.id) continue;
    if (excludeUserId && p.id === excludeUserId) continue;
    uniqueMap.set(p.id, p);
  }
  const targets = [...uniqueMap.values()];
  if (targets.length === 0) return;

  const cfg = await getSystemConfig();
  const userIds = targets.map((p) => p.id);

  const pushTask =
    pushTitle && pushBody && cfg.notificaciones_push_activas !== false
      ? sendPushNotification(pushTitle, pushBody, userIds, data)
      : Promise.resolve();

  const waTask = (async () => {
    if (!waText || cfg.notificaciones_wa_activas === false) return;
    if (!isWhatsAppConnected()) {
      console.warn(`[WA NOTIF] Omitido (${targets.length} destinatario/s): WhatsApp no conectado.`);
      return;
    }

    const sentPhones = new Set();
    for (const profile of targets) {
      const jid = toWhatsAppJid(profile.telefono);
      if (!jid) {
        console.warn(`[WA NOTIF] ${profile.nombre || profile.email} no tiene teléfono válido ("${profile.telefono || ''}").`);
        continue;
      }
      if (sentPhones.has(jid)) continue;
      sentPhones.add(jid);

      try {
        await sendWhatsAppMessage(jid, { text: waText });
      } catch (err) {
        console.error(`[WA NOTIF] Falló envío a ${profile.nombre} (${jid}):`, err.message);
      }
    }
  })();

  await Promise.allSettled([pushTask, waTask]);
}

export async function notifyRoles({
  roles,
  pushTitle,
  pushBody,
  waText,
  excludeUserId = null,
  data = null
}) {
  const profiles = await getProfilesByRoles(roles);
  await notifyProfiles({
    profiles,
    pushTitle,
    pushBody,
    waText,
    excludeUserId,
    data
  });
}
