import crypto from 'node:crypto';
import qrcodeData from 'qrcode';
import pino from 'pino';
import {
  default as makeWASocket,
  DisconnectReason,
  initAuthCreds,
  BufferJSON,
  proto,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore,
  jidNormalizedUser
} from '@whiskeysockets/baileys';
import { supabase } from '../config/supabase.js';

const INSTANCE_ID = `${process.env.RENDER_INSTANCE_ID || 'node'}-${crypto.randomBytes(4).toString('hex')}`;
const LEASE_ROW_ID = '__instance_owner';
const IS_WA_DISABLED = String(process.env.DISABLE_WHATSAPP || '').toLowerCase() === 'true';
const IS_RENDER = Boolean(process.env.RENDER || process.env.RENDER_INSTANCE_ID);

let clientSocket = null;
let waState = IS_WA_DISABLED ? 'DISABLED' : 'DISCONNECTED';
let latestQrDataUrl = null;
let lastErrorMsg = null;
let lastStatusCode = null;
let currentWaVersion = null;
let isReconnecting = false;
let isShuttingDown = false;
let manualDisconnected = false;
let savedMessageHandler = null;
let pendingDbWrites = Promise.resolve();
let conflictRetries = 0;
let reconnectTimer = null;

export const botSentMessageIds = new Set();

const waMessageQueue = [];
let isProcessingWaQueue = false;
const verifiedJidCache = new Map();
const MAX_VERIFIED_JID_CACHE = 400;
const MAX_SIGNAL_KEYS_CACHE = 500;

function setVerifiedJidCache(jid, entry) {
  if (verifiedJidCache.size >= MAX_VERIFIED_JID_CACHE) {
    const now = Date.now();
    for (const [k, v] of verifiedJidCache.entries()) {
      if (v.expiresAt <= now) verifiedJidCache.delete(k);
    }
    while (verifiedJidCache.size >= MAX_VERIFIED_JID_CACHE) {
      const oldestKey = verifiedJidCache.keys().next().value;
      if (!oldestKey) break;
      verifiedJidCache.delete(oldestKey);
    }
  }
  verifiedJidCache.set(jid, entry);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of verifiedJidCache.entries()) {
    if (v.expiresAt <= now) verifiedJidCache.delete(k);
  }
}, 30 * 60 * 1000).unref();

export function registerWhatsAppHandler(onMessage) {
  if (typeof onMessage === 'function') {
    savedMessageHandler = onMessage;
  }
}

export function getWhatsAppStatus() {
  return {
    status: waState,
    qr: latestQrDataUrl,
    manualDisconnected,
    disabled: IS_WA_DISABLED,
    connectedPhone: clientSocket?.user?.id ? clientSocket.user.id.split(':')[0] : null,
    lastError: lastErrorMsg,
    lastStatusCode,
    waVersion: currentWaVersion
  };
}

export function isWhatsAppConnected() {
  return Boolean(!IS_WA_DISABLED && clientSocket && waState === 'CONNECTED');
}

function enqueueDbWrite(fn) {
  pendingDbWrites = pendingDbWrites.then(fn).catch((err) => {
    console.error('[WA AUTH] Error en escritura a Supabase:', err.message);
  });
  return pendingDbWrites;
}

async function claimInstanceLease() {
  try {
    await supabase.from('whatsapp_auth').upsert({
      id: LEASE_ROW_ID,
      data: { instanceId: INSTANCE_ID, updatedAt: Date.now() }
    });
  } catch (err) {
    console.warn('[WA LEASE] No se pudo registrar lease:', err.message);
  }
}

async function isCurrentLeaseOwner() {
  try {
    const { data, error } = await supabase
      .from('whatsapp_auth')
      .select('data')
      .eq('id', LEASE_ROW_ID)
      .maybeSingle();

    if (error || !data?.data?.instanceId) return true;
    return data.data.instanceId === INSTANCE_ID;
  } catch {
    return true;
  }
}

async function resolveCanonicalJid(jid) {
  if (!jid || jid.includes('@lid') || jid.includes('@g.us')) return jid;
  if (!clientSocket || waState !== 'CONNECTED') return jid;

  // Si el destinatario es la propia línea conectada (ej. mensaje de prueba a uno mismo), usar el JID propio normalizado
  const ownJid = clientSocket.user?.id ? jidNormalizedUser(clientSocket.user.id) : null;
  const targetUser = jid.split('@')[0].split(':')[0];
  const ownUser = ownJid ? ownJid.split('@')[0].split(':')[0] : null;
  if (ownJid && targetUser && ownUser && targetUser === ownUser) {
    return ownJid;
  }

  const cached = verifiedJidCache.get(jid);
  if (cached && cached.expiresAt > Date.now()) {
    if (!cached.exists) throw new Error(`Número no registrado en WhatsApp (${jid})`);
    return cached.jid;
  }

  try {
    const results = await clientSocket.onWhatsApp(jid);
    const match = Array.isArray(results) ? results[0] : null;
    if (match && match.exists) {
      const canonical = match.jid || jid;
      setVerifiedJidCache(jid, { jid: canonical, exists: true, expiresAt: Date.now() + 30 * 60 * 1000 });
      return canonical;
    }
    if (match && match.exists === false) {
      setVerifiedJidCache(jid, { jid, exists: false, expiresAt: Date.now() + 10 * 60 * 1000 });
      throw new Error(`Número no registrado en WhatsApp (${jid})`);
    }
  } catch (err) {
    if (err.message.includes('no registrado')) throw err;
    console.warn('[WA] No se pudo verificar onWhatsApp, enviando al JID directo:', err.message);
  }
  return jid;
}

async function processWaQueue() {
  if (isProcessingWaQueue) return;
  isProcessingWaQueue = true;

  while (waMessageQueue.length > 0 && !isShuttingDown && !manualDisconnected && !IS_WA_DISABLED) {
    const { jid, message, options, resolve, reject } = waMessageQueue.shift();
    try {
      if (clientSocket && waState === 'CONNECTED') {
        const targetJid = options?.skipOnWhatsApp ? jid : await resolveCanonicalJid(jid);
        const result = await clientSocket.sendMessage(targetJid, message);
        if (result?.key?.id) {
          botSentMessageIds.add(result.key.id);
          setTimeout(() => botSentMessageIds.delete(result.key.id), 10 * 60 * 1000);
        }
        console.log(`[WA] Mensaje enviado a ${targetJid}`);
        resolve(result);
      } else {
        reject(new Error('WhatsApp no está conectado'));
      }
    } catch (err) {
      console.error('[WA Queue] Error enviando mensaje a', jid, '-', err.message);
      reject(err);
    }

    if (waMessageQueue.length > 0) {
      await new Promise((r) => setTimeout(r, 2000 + Math.random() * 2000));
    }
  }

  isProcessingWaQueue = false;
}

export function sendWhatsAppMessage(jid, message, options = {}) {
  return new Promise((resolve, reject) => {
    waMessageQueue.push({ jid, message, options, resolve, reject });
    processWaQueue();
  });
}

async function useSupabaseAuthState(tableName = 'whatsapp_auth') {
  const writeSingle = (data, id) =>
    enqueueDbWrite(async () => {
      if (manualDisconnected || isShuttingDown) return;
      const jsonObj = JSON.parse(JSON.stringify(data, BufferJSON.replacer));
      const { error } = await supabase.from(tableName).upsert({ id, data: jsonObj });
      if (error) throw error;
    });

  const readData = async (id) => {
    try {
      const { data, error } = await supabase
        .from(tableName)
        .select('data')
        .eq('id', id)
        .maybeSingle();
      if (error || !data) return null;
      return JSON.parse(JSON.stringify(data.data), BufferJSON.reviver);
    } catch {
      return null;
    }
  };

  const creds = (await readData('creds')) || initAuthCreds();
  const keysCache = new Map();
  const putSignalKeyCache = (key, value) => {
    if (keysCache.has(key)) keysCache.delete(key);
    keysCache.set(key, value);
    while (keysCache.size > MAX_SIGNAL_KEYS_CACHE) {
      const oldest = keysCache.keys().next().value;
      if (!oldest) break;
      keysCache.delete(oldest);
    }
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          const missingKeys = [];

          for (const id of ids) {
            const key = `${type}-${id}`;
            if (keysCache.has(key)) {
              let value = keysCache.get(key);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            } else {
              missingKeys.push({ id, key });
            }
          }

          if (missingKeys.length > 0) {
            const { data: rows } = await supabase
              .from(tableName)
              .select('id, data')
              .in('id', missingKeys.map((m) => m.key));

            const rowMap = new Map((rows || []).map((r) => [r.id, r.data]));
            for (const { id, key } of missingKeys) {
              const raw = rowMap.get(key);
              let value = raw ? JSON.parse(JSON.stringify(raw), BufferJSON.reviver) : null;
              if (value) putSignalKeyCache(key, value);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            }
          }

          return data;
        },
        set: async (data) => {
          const rowsToUpsert = [];
          const idsToDelete = [];

          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                putSignalKeyCache(key, value);
                rowsToUpsert.push({
                  id: key,
                  data: JSON.parse(JSON.stringify(value, BufferJSON.replacer))
                });
              } else {
                keysCache.delete(key);
                idsToDelete.push(key);
              }
            }
          }

          await enqueueDbWrite(async () => {
            if (manualDisconnected || isShuttingDown) return;
            if (rowsToUpsert.length > 0) {
              const { error } = await supabase.from(tableName).upsert(rowsToUpsert);
              if (error) throw error;
            }
            if (idsToDelete.length > 0) {
              const { error } = await supabase.from(tableName).delete().in('id', idsToDelete);
              if (error) throw error;
            }
          });
        }
      }
    },
    saveCreds: () => writeSingle(creds, 'creds')
  };
}

function scheduleReconnect(delayMs) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp(savedMessageHandler);
  }, delayMs);
}

function disposeSocket(sock) {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners('connection.update');
    sock.ev.removeAllListeners('creds.update');
    sock.ev.removeAllListeners('messages.upsert');
  } catch {}
  try {
    sock.end?.(undefined);
  } catch {}
}

export async function disconnectWhatsApp({ clearSession = true } = {}) {
  console.log('[WHATSAPP] Desconexión manual solicitada...');
  manualDisconnected = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  waState = 'DISCONNECTED';
  latestQrDataUrl = null;
  lastErrorMsg = null;
  lastStatusCode = null;
  verifiedJidCache.clear();

  while (waMessageQueue.length > 0) {
    const item = waMessageQueue.shift();
    item.reject(new Error('WhatsApp desconectado manualmente'));
  }

  const sock = clientSocket;
  clientSocket = null;

  if (sock) {
    try {
      if (clearSession && typeof sock.logout === 'function') {
        await Promise.race([
          sock.logout(),
          new Promise((r) => setTimeout(r, 4000))
        ]);
      }
    } catch (err) {
      console.warn('[WHATSAPP] Logout directo omitido:', err.message);
    }
    disposeSocket(sock);
  }

  await pendingDbWrites;

  if (clearSession) {
    const { error } = await supabase.from('whatsapp_auth').delete().neq('id', LEASE_ROW_ID);
    if (error) {
      console.error('[WHATSAPP] Error limpiando whatsapp_auth:', error.message);
    } else {
      console.log('[WHATSAPP] Sesión desvinculada y credenciales borradas de Supabase.');
    }
  }

  return getWhatsAppStatus();
}

export async function reconnectWhatsApp({ clearSession = false } = {}) {
  if (IS_WA_DISABLED) {
    console.log('[WHATSAPP] Deshabilitado en este entorno (DISABLE_WHATSAPP=true).');
    return getWhatsAppStatus();
  }
  console.log(`[WHATSAPP] Reconexión manual solicitada (clearSession=${clearSession})...`);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const prevSock = clientSocket;
  clientSocket = null;
  disposeSocket(prevSock);

  manualDisconnected = false;
  isShuttingDown = false;
  isReconnecting = false;
  conflictRetries = 0;
  latestQrDataUrl = null;
  lastErrorMsg = null;
  lastStatusCode = null;
  waState = 'CONNECTING';

  await pendingDbWrites;
  if (clearSession) {
    const { error } = await supabase.from('whatsapp_auth').delete().neq('id', LEASE_ROW_ID);
    if (error) {
      console.error('[WHATSAPP] Error limpiando sesión previa:', error.message);
    } else {
      console.log('[WHATSAPP] Sesión previa limpiada para generar QR nuevo.');
    }
  }

  await claimInstanceLease();
  connectToWhatsApp(savedMessageHandler, { skipStartupDelay: true });
  return getWhatsAppStatus();
}

export async function closeWhatsAppGracefully() {
  isShuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  console.log('[WHATSAPP] Cerrando socket y esperando escrituras en Supabase...');
  try {
    await pendingDbWrites;
    if (clientSocket?.ws) {
      clientSocket.end(undefined);
    }
  } catch (err) {
    console.error('[WHATSAPP] Error en cierre limpio:', err.message);
  }
}

export async function connectToWhatsApp(onMessage, { skipStartupDelay = false } = {}) {
  if (typeof onMessage === 'function') savedMessageHandler = onMessage;
  if (IS_WA_DISABLED) {
    waState = 'DISABLED';
    console.log('[WHATSAPP] Omitido en este entorno (DISABLE_WHATSAPP=true).');
    return;
  }
  if (isReconnecting || isShuttingDown || manualDisconnected) return;
  isReconnecting = true;
  waState = 'CONNECTING';

  try {
    await claimInstanceLease();

    // En Render dar un breve respiro en el arranque automático para que un contenedor anterior termine de cerrar
    if (!skipStartupDelay && IS_RENDER && !clientSocket && conflictRetries === 0) {
      await new Promise((r) => setTimeout(r, 4000));
      if (isShuttingDown || manualDisconnected) {
        isReconnecting = false;
        return;
      }
    }

    let version;
    try {
      const latest = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout consultando versión WA')), 8000))
      ]);
      version = latest.version;
      currentWaVersion = version.join('.');
      console.log(`[WHATSAPP] Usando versión WA Web: ${currentWaVersion} (isLatest=${latest.isLatest})`);
    } catch (vErr) {
      console.warn('[WHATSAPP] No se pudo obtener última versión WA, usando fallback:', vErr.message);
      version = [2, 3000, 1058029178];
      currentWaVersion = version.join('.');
    }

    const { state, saveCreds } = await useSupabaseAuthState('whatsapp_auth');
    const waLogger = pino({ level: 'silent' });

    const prevSock = clientSocket;
    clientSocket = null;
    disposeSocket(prevSock);

    const sock = makeWASocket({
      version,
      browser: Browsers.macOS('Chrome'),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, waLogger)
      },
      logger: waLogger,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    clientSocket = sock;
    isReconnecting = false;

    sock.ev.on('creds.update', () => {
      if (sock !== clientSocket) return;
      saveCreds();
    });

    sock.ev.on('messages.upsert', async (event) => {
      if (sock !== clientSocket || manualDisconnected) return;
      if (typeof savedMessageHandler === 'function') {
        await savedMessageHandler(event);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (sock !== clientSocket) return;
      const { connection, lastDisconnect, qr } = update;
      if (manualDisconnected || isShuttingDown) return;

      if (qr) {
        waState = 'QR_READY';
        lastErrorMsg = null;
        lastStatusCode = null;
        try {
          latestQrDataUrl = await qrcodeData.toDataURL(qr, { width: 300, margin: 2 });
          console.log('[WHATSAPP] Nuevo código QR generado y listo para escanear.');
        } catch (err) {
          console.error('[WHATSAPP] Error generando QR:', err.message);
        }
      }

      if (connection === 'close') {
        waState = 'DISCONNECTED';
        if (isShuttingDown || manualDisconnected) return;

        const statusCode = lastDisconnect?.error?.output?.statusCode || null;
        const errMsg = lastDisconnect?.error?.message || null;
        lastStatusCode = statusCode;
        lastErrorMsg = errMsg;

        const stillOwner = await isCurrentLeaseOwner();

        if (!stillOwner) {
          console.warn(`[WHATSAPP] Esta instancia (${INSTANCE_ID}) fue reemplazada por una más nueva. Deteniendo sin tocar credenciales.`);
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          conflictRetries++;
          if (conflictRetries <= 5) {
            const waitMs = 15000;
            console.warn(`[WHATSAPP] Código 440 siendo dueño del lease (intento ${conflictRetries}/5). Reintentando en ${waitMs / 1000}s...`);
            scheduleReconnect(waitMs);
          } else {
            console.warn('[WHATSAPP] Demasiados conflictos 440 consecutivos. Deteniendo reconexión automática.');
          }
          return;
        }

        const isAuthInvalid =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.badSession ||
          statusCode === 405;
        console.log('[WHATSAPP] Conexión cerrada. Código:', statusCode, 'Motivo:', errMsg || 'desconocido');

        if (!isAuthInvalid) {
          scheduleReconnect(4000);
        } else {
          console.log(`[WHATSAPP] Sesión inválida/cerrada (${statusCode}). Limpiando credenciales para generar nuevo QR...`);
          latestQrDataUrl = null;
          await supabase.from('whatsapp_auth').delete().neq('id', LEASE_ROW_ID);
          scheduleReconnect(3000);
        }
      } else if (connection === 'open') {
        console.log(`[WHATSAPP] Conectado y listo (instancia ${INSTANCE_ID}).`);
        waState = 'CONNECTED';
        latestQrDataUrl = null;
        lastErrorMsg = null;
        lastStatusCode = null;
        conflictRetries = 0;
      }
    });
  } catch (err) {
    isReconnecting = false;
    waState = 'DISCONNECTED';
    lastErrorMsg = err.message;
    console.error('[WHATSAPP] Error al iniciar conexión:', err.message);
    if (!isShuttingDown && !manualDisconnected) {
      scheduleReconnect(6000);
    }
  }
}
