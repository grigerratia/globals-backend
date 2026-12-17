import { supabase } from '../config/supabase.js';
import {
  getProfilesByIds,
  resolveTargetProfiles,
  notifyProfiles,
  notifyRoles
} from '../services/notifications.js';
import { startDesignerGoalsScheduler } from '../services/designerGoals.js';

const recentUpdates = new Set();
const recentActors = new Map();
const retryTimers = new Map();
const activeChannels = new Map();
const realtimeStatus = new Map();
const projectCache = new Map();
const propuestaCache = new Map();
const levantamientoCache = new Map();
const pendienteCache = new Map();

const LEADERSHIP_ROLES = ['direccion_general', 'director_comercial'];
const OPS_ROLES = ['direccion_general', 'director_comercial', 'gerente_operaciones', 'asistente_operaciones'];
const ADMIN_BUYER_ROLES = ['admin_rrhh', 'direccion_general', 'master'];

const ACTOR_TTL_MS = 20_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of recentActors.entries()) {
    if (now - v.ts > ACTOR_TTL_MS) recentActors.delete(k);
  }
}, 15 * 60 * 1000).unref();

function recordActor(entityType, entityId, userId) {
  if (!entityType || !entityId || !userId) return;
  const key = `${entityType}:${String(entityId)}`;
  recentActors.set(key, { userId: String(userId), ts: Date.now() });
}

function getCachedActor(entityType, entityId) {
  if (!entityType || !entityId) return null;
  const key = `${entityType}:${String(entityId)}`;
  const entry = recentActors.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ACTOR_TTL_MS) {
    recentActors.delete(key);
    return null;
  }
  return entry.userId;
}

export function getRealtimeHealth() {
  const channels = {};
  for (const [name, info] of realtimeStatus.entries()) {
    channels[name] = info;
  }
  return channels;
}

async function resolveActorId({ explicitActorId = null, entityType = null, entityId = null } = {}) {
  if (explicitActorId) return String(explicitActorId);
  if (!entityType || !entityId) return null;

  const immediate = getCachedActor(entityType, entityId);
  if (immediate) return immediate;

  // Esperar brevemente a que llegue el logAudit que el frontend/Dinamo inserta justo tras el update
  await new Promise((r) => setTimeout(r, 550));

  const afterWait = getCachedActor(entityType, entityId);
  if (afterWait) return afterWait;

  try {
    const fieldName =
      entityType === 'proyecto'
        ? 'proyecto_id'
        : entityType === 'propuesta'
          ? 'propuesta_id'
          : entityType === 'levantamiento'
            ? 'levantamiento_id'
            : null;
    if (!fieldName) return null;

    const sinceIso = new Date(Date.now() - 12_000).toISOString();
    const { data } = await supabase
      .from('audit_logs')
      .select('usuario_id, detalles, created_at')
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(12);

    const targetStr = String(entityId);
    const match = (data || []).find(
      (r) => r?.usuario_id && r?.detalles && String(r.detalles[fieldName] || '') === targetStr
    );
    if (match?.usuario_id) {
      recordActor(entityType, entityId, match.usuario_id);
      return String(match.usuario_id);
    }
  } catch {
    // Silencioso si audit_logs no responde
  }

  return null;
}

function shouldProcess(key, ttlMs = 6000) {
  if (recentUpdates.has(key)) return false;
  recentUpdates.add(key);
  setTimeout(() => recentUpdates.delete(key), ttlMs);
  return true;
}

function markHandled(key, ttlMs = 10000) {
  recentUpdates.add(key);
  setTimeout(() => recentUpdates.delete(key), ttlMs);
}

function isSilencedState(estado) {
  if (!estado) return false;
  const lower = estado.toLowerCase();
  return (
    lower.includes('archivado') ||
    lower.includes('cancelado') ||
    lower.includes('pausa') ||
    lower.includes('detenido') ||
    lower.includes('ocult')
  );
}

function stripSystemTags(text) {
  return String(text || '')
    .replace(/\[(WJID:[^\]]+|D[ÍI]AS ESTIMADOS FASE ACTUAL:\s*\d+)\]/gi, '')
    .trim();
}

function formatDateTimeVE(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('es-VE', {
      timeZone: 'America/Caracas',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
  } catch {
    return String(iso);
  }
}

function extractEntryKey(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.user_id || entry.id) return `id:${entry.user_id || entry.id}`;
  if (entry.email) return `email:${String(entry.email).trim().toLowerCase()}`;
  return null;
}

function extractUserRefs(list = []) {
  const ids = [];
  const emails = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e !== 'object') continue;
    if (e.user_id || e.id) ids.push(e.user_id || e.id);
    if (e.email) emails.push(String(e.email).trim().toLowerCase());
  }
  return {
    userIds: [...new Set(ids)],
    emails: [...new Set(emails)]
  };
}

function getProjectGroups(record = {}) {
  const baseEnc = Array.isArray(record.encargados) ? record.encargados : [];
  const matEnc = Array.isArray(record.encargados_materiales)
    ? record.encargados_materiales
    : baseEnc.filter((e) => e?.es_materiales || /material|compra|log[ií]st/i.test(e?.rol || ''));
  const disEnc = Array.isArray(record.encargados_diseno)
    ? record.encargados_diseno
    : baseEnc.filter((e) => e?.es_diseno || /diseñ|disen/i.test(e?.rol || ''));
  const levEnc = baseEnc.filter((e) => e?.es_levantamiento || /levantamiento|medida/i.test(e?.rol || ''));

  const allEntries = [...baseEnc, ...matEnc, ...disEnc, ...levEnc];
  return {
    proyecto: baseEnc,
    materiales: matEnc,
    diseno: disEnc,
    levantamiento: levEnc,
    all: extractUserRefs(allEntries)
  };
}

function diffAssignments(oldList = [], newList = []) {
  const oldMap = new Map();
  const newMap = new Map();
  for (const e of Array.isArray(oldList) ? oldList : []) {
    const k = extractEntryKey(e);
    if (k) oldMap.set(k, e);
  }
  for (const e of Array.isArray(newList) ? newList : []) {
    const k = extractEntryKey(e);
    if (k) newMap.set(k, e);
  }
  const added = [];
  const removed = [];
  for (const [k, v] of newMap.entries()) {
    if (!oldMap.has(k)) added.push(v);
  }
  for (const [k, v] of oldMap.entries()) {
    if (!newMap.has(k)) removed.push(v);
  }
  return { added: extractUserRefs(added), removed: extractUserRefs(removed) };
}

function cacheProject(rec) {
  if (!rec?.id) return;
  projectCache.set(rec.id, {
    id: rec.id,
    titulo: rec.titulo,
    estado: rec.estado,
    cliente_empresa: rec.cliente_empresa,
    cliente_nombre: rec.cliente_nombre,
    encargados: rec.encargados || [],
    materiales: Array.isArray(rec.materiales) ? rec.materiales : [],
    presupuesto_aprobado: Boolean(rec.presupuesto_aprobado),
    diseno_aprobado_cliente: rec.diseno_aprobado_cliente,
    diseno_terminado: Boolean(rec.diseno_terminado),
    materiales_comprados: Boolean(rec.materiales_comprados),
    fabricado_listo: Boolean(rec.fabricado_listo),
    instalado: Boolean(rec.instalado),
    pagado_completo: Boolean(rec.pagado_completo)
  });
}

function cacheLevantamiento(rec) {
  if (!rec?.id) return;
  levantamientoCache.set(rec.id, {
    id: rec.id,
    cliente_empresa: rec.cliente_empresa,
    tipo_trabajo: rec.tipo_trabajo,
    medidas: rec.medidas,
    ubicacion: rec.ubicacion || null,
    notas: rec.notas || null,
    fotosCount: Array.isArray(rec.fotos) ? rec.fotos.length : 0,
    responsable_id: rec.responsable_id,
    responsable_nombre: rec.responsable_nombre,
    creado_por: rec.creado_por,
    estado: rec.estado
  });
}

function cachePropuesta(rec) {
  if (!rec?.id) return;
  propuestaCache.set(rec.id, {
    id: rec.id,
    titulo: rec.titulo,
    cliente_empresa: rec.cliente_empresa,
    estado: rec.estado,
    disenador_id: rec.disenador_id,
    creado_por: rec.creado_por,
    prioridad: rec.prioridad,
    fecha_limite: rec.fecha_limite
  });
}

function cachePendiente(rec) {
  if (!rec?.id) return;
  pendienteCache.set(rec.id, {
    id: rec.id,
    user_id: rec.user_id,
    responsable_id: rec.responsable_id || null,
    titulo: rec.titulo || '',
    completado: Boolean(rec.completado)
  });
}

async function warmCaches() {
  try {
    const [proyRes, propRes, levRes, pendRes] = await Promise.all([
      supabase
        .from('proyectos')
        .select('id, titulo, estado, cliente_empresa, cliente_nombre, encargados, materiales, presupuesto_aprobado, diseno_aprobado_cliente, diseno_terminado, materiales_comprados, fabricado_listo, instalado, pagado_completo'),
      supabase
        .from('propuestas_diseno')
        .select('id, titulo, cliente_empresa, estado, disenador_id, creado_por, prioridad, fecha_limite'),
      supabase
        .from('levantamientos')
        .select('id, cliente_empresa, tipo_trabajo, medidas, ubicacion, notas, fotos, responsable_id, responsable_nombre, creado_por, estado'),
      supabase
        .from('pendientes')
        .select('id, user_id, responsable_id, titulo, completado')
    ]);
    for (const p of proyRes.data || []) cacheProject(p);
    for (const pr of propRes.data || []) cachePropuesta(pr);
    for (const lv of levRes.data || []) cacheLevantamiento(lv);
    if (!pendRes?.error) {
      for (const td of pendRes.data || []) cachePendiente(td);
    }
    console.log(`[REALTIME] Caché inicializada (${projectCache.size} proyectos, ${propuestaCache.size} propuestas, ${pendienteCache.size} pendientes).`);
  } catch (err) {
    console.warn('[REALTIME] No se pudo precargar caché:', err.message);
  }
}

async function subscribeWithRetry(channelName, setupFn) {
  if (retryTimers.has(channelName)) {
    clearTimeout(retryTimers.get(channelName));
    retryTimers.delete(channelName);
  }

  const prev = activeChannels.get(channelName);
  if (prev) {
    prev.disposed = true;
    activeChannels.delete(channelName);
    try {
      await supabase.removeChannel(prev.channel);
    } catch {}
  }

  const uniqueName = `${channelName}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const channel = supabase.channel(uniqueName);
  const entry = { channel, disposed: false };
  activeChannels.set(channelName, entry);

  try {
    channel.on('system', {}, (payload) => {
      if (entry.disposed) return;
      const sysStatus = payload?.status || 'unknown';
      const sysMsg = payload?.message || '';
      realtimeStatus.set(channelName, {
        status: sysStatus,
        message: sysMsg,
        updatedAt: new Date().toISOString()
      });
      if (sysStatus === 'error') {
        console.error(`[REALTIME ERROR] "${channelName}" rechazado por Postgres Realtime: ${sysMsg}`);
      } else if (sysStatus === 'ok') {
        console.log(`[REALTIME] PostgreSQL activo en "${channelName}": ${sysMsg}`);
      }
    });
    setupFn(channel);
  } catch (err) {
    console.error(`[REALTIME] Error configurando "${channelName}":`, err?.message || err);
    return;
  }

  channel.subscribe((status, err) => {
    if (entry.disposed) return;

    if (status === 'SUBSCRIBED') {
      console.log(`[REALTIME] Canal "${channelName}" conectado.`);
    } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      entry.disposed = true;
      activeChannels.delete(channelName);
      realtimeStatus.set(channelName, {
        status,
        message: err?.message || '',
        updatedAt: new Date().toISOString()
      });
      console.error(`[REALTIME] Canal "${channelName}" falló (${status}):`, err?.message || '');
      supabase.removeChannel(channel).catch(() => {});

      if (!retryTimers.has(channelName)) {
        const timer = setTimeout(() => {
          retryTimers.delete(channelName);
          subscribeWithRetry(channelName, setupFn);
        }, 5000);
        retryTimers.set(channelName, timer);
      }
    }
  });
}

/* ============================================================================
 * 1. PROYECTOS: INSERT, UPDATE, DELETE
 * ========================================================================== */

async function handleProjectInsert(payload) {
  const newRecord = payload.new;
  if (!newRecord?.id) return;
  cacheProject(newRecord);

  if (!shouldProcess(`proy-ins-${newRecord.id}`, 8000)) return;

  const actorId = await resolveActorId({
    explicitActorId: newRecord.creado_por || null,
    entityType: 'proyecto',
    entityId: newRecord.id
  });

  const cliente = newRecord.cliente_empresa || newRecord.cliente_nombre || '';
  const groups = getProjectGroups(newRecord);
  const alreadyNotified = new Set();
  if (actorId) alreadyNotified.add(actorId);

  // A) Encargados asignados desde la creación (WhatsApp solo a ejecutores directos; líderes/ops solo Push)
  const assignedProfiles = await resolveTargetProfiles({
    ...groups.all,
    excludeUserIds: actorId ? [actorId] : []
  });
  if (assignedProfiles.length > 0) {
    assignedProfiles.forEach((p) => alreadyNotified.add(p.id));
    const opsSet = new Set([...OPS_ROLES, 'master']);
    const directExecutors = assignedProfiles.filter((p) => !opsSet.has(p.rol));
    const opsAssigned = assignedProfiles.filter((p) => opsSet.has(p.rol));

    if (directExecutors.length > 0) {
      const faseLine = newRecord.estado && newRecord.estado !== 'Sin Asignar' ? `\n*Fase:* ${newRecord.estado}` : '';
      await notifyProfiles({
        profiles: directExecutors,
        excludeUserId: actorId,
        pushTitle: '📌 Nuevo Trabajo Asignado',
        pushBody: `Te asignaron "${newRecord.titulo}"${cliente ? ` (${cliente})` : ''}.`,
        waText: `📌 *Nuevo Trabajo Asignado*\n*Trabajo:* ${newRecord.titulo}${cliente ? `\n*Cliente:* ${cliente}` : ''}${faseLine}\n\n_Revisa los detalles en la app._`,
        data: { type: 'proyecto', id: newRecord.id }
      });
    }
    if (opsAssigned.length > 0) {
      await notifyProfiles({
        profiles: opsAssigned,
        excludeUserId: actorId,
        pushTitle: '🆕 Nuevo Trabajo Creado',
        pushBody: `"${newRecord.titulo}"${cliente ? ` (${cliente})` : ''} · Fase: ${newRecord.estado || 'Inicial'}.`,
        waText: null,
        data: { type: 'proyecto', id: newRecord.id }
      });
    }
  }

  // B) Aviso informativo a Dirección y Operaciones no asignados (SOLO Push, sin agobiar por WhatsApp)
  const opsProfiles = await resolveTargetProfiles({
    roles: OPS_ROLES,
    excludeUserIds: [...alreadyNotified]
  });
  if (opsProfiles.length > 0) {
    await notifyProfiles({
      profiles: opsProfiles,
      excludeUserId: actorId,
      pushTitle: '🆕 Nuevo Trabajo Creado',
      pushBody: `"${newRecord.titulo}"${cliente ? ` (${cliente})` : ''} · Fase: ${newRecord.estado || 'Inicial'}.`,
      waText: null,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  // C) Si se creó con materiales, avisar a compras/administración (nunca al mismo que los creó)
  const mats = Array.isArray(newRecord.materiales) ? newRecord.materiales : [];
  if (mats.length > 0) {
    const matRefs = extractUserRefs(groups.materiales);
    const buyerProfiles = await resolveTargetProfiles({
      ...matRefs,
      roles: ADMIN_BUYER_ROLES,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles: buyerProfiles,
      excludeUserId: actorId,
      pushTitle: '🛒 Materiales para Compra',
      pushBody: `Nuevo proyecto "${newRecord.titulo}" requiere ${mats.length} material(es).`,
      waText: `🛒 *Materiales para Compra*\nNuevo proyecto *"${newRecord.titulo}"*:\n${mats.map((m) => `• ${m.nombre}`).join('\n')}`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }
}

async function handleProjectUpdate(payload) {
  const newRecord = payload.new || {};
  if (!newRecord.id) return;

  const cached = projectCache.get(newRecord.id) || {};
  const oldRecord = Object.keys(payload.old || {}).length > 1 ? payload.old : cached;
  cacheProject(newRecord);

  const actorId = await resolveActorId({
    entityType: 'proyecto',
    entityId: newRecord.id
  });

  const oldGroups = getProjectGroups(oldRecord);
  const newGroups = getProjectGroups(newRecord);
  const cliente = newRecord.cliente_empresa || newRecord.cliente_nombre || '';

  // 1) Asignación / remoción de Encargados de Proyecto (y Levantamiento)
  const projDiff = diffAssignments(oldGroups.proyecto, newGroups.proyecto);
  if (projDiff.added.userIds.length > 0 || projDiff.added.emails.length > 0) {
    const addedProfiles = await resolveTargetProfiles({
      ...projDiff.added,
      excludeUserIds: actorId ? [actorId] : []
    });
    const levDiff = diffAssignments(oldGroups.levantamiento, newGroups.levantamiento);
    const levIds = new Set(levDiff.added.userIds);

    for (const prof of addedProfiles) {
      const isLev = levIds.has(prof.id);
      const faseLine = newRecord.estado && newRecord.estado !== 'Sin Asignar' ? `\nFase: ${newRecord.estado}` : '';
      await notifyProfiles({
        profiles: [prof],
        excludeUserId: actorId,
        pushTitle: isLev ? '📋 Asignado a Levantamiento' : '📌 Nuevo Trabajo Asignado',
        pushBody: isLev
          ? `Fuiste asignado al levantamiento de "${newRecord.titulo}"${cliente ? ` (${cliente})` : ''}.`
          : `Fuiste asignado al trabajo "${newRecord.titulo}"${cliente ? ` (${cliente})` : ''}.`,
        waText: isLev
          ? `📋 *Asignado a Levantamiento*\nTrabajo: *${newRecord.titulo}*${cliente ? `\nCliente: ${cliente}` : ''}${faseLine}`
          : `📌 *Nuevo Trabajo Asignado*\nHas sido asignado al trabajo: *${newRecord.titulo}*${cliente ? `\nCliente: ${cliente}` : ''}${faseLine}`,
        data: { type: 'proyecto', id: newRecord.id }
      });
    }
  }
  if (projDiff.removed.userIds.length > 0 || projDiff.removed.emails.length > 0) {
    const removedProfiles = await resolveTargetProfiles({
      ...projDiff.removed,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles: removedProfiles,
      excludeUserId: actorId,
      pushTitle: '📌 Removido de Proyecto',
      pushBody: `Fuiste removido del proyecto "${newRecord.titulo}".`,
      waText: `📌 *Removido del Proyecto*\nHas sido removido del proyecto: *${newRecord.titulo}*.`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  // 2) Asignación / remoción de Encargados de Materiales / Compras
  const matDiff = diffAssignments(oldGroups.materiales, newGroups.materiales);
  if (matDiff.added.userIds.length > 0 || matDiff.added.emails.length > 0) {
    const profiles = await resolveTargetProfiles({
      ...matDiff.added,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles,
      excludeUserId: actorId,
      pushTitle: '🛒 Asignado a Compras / Materiales',
      pushBody: `Te asignaron las compras de materiales de "${newRecord.titulo}".`,
      waText: `🛒 *Asignado a Compras / Materiales*\nProyecto: *${newRecord.titulo}*${cliente ? `\nCliente: ${cliente}` : ''}\n\n_Revisa la lista de materiales en la app._`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }
  if (matDiff.removed.userIds.length > 0 || matDiff.removed.emails.length > 0) {
    const profiles = await resolveTargetProfiles({
      ...matDiff.removed,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles,
      excludeUserId: actorId,
      pushTitle: '🛒 Removido de Compras',
      pushBody: `Ya no estás asignado a compras de materiales en "${newRecord.titulo}".`,
      waText: `🛒 *Removido de Compras*\nYa no estás asignado a los materiales de *${newRecord.titulo}*.`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  // 3) Asignación / remoción de Diseñadores del Proyecto
  const disDiff = diffAssignments(oldGroups.diseno, newGroups.diseno);
  if (disDiff.added.userIds.length > 0 || disDiff.added.emails.length > 0) {
    const profiles = await resolveTargetProfiles({
      ...disDiff.added,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles,
      excludeUserId: actorId,
      pushTitle: '🎨 Asignado como Diseñador',
      pushBody: `Te asignaron el diseño del proyecto "${newRecord.titulo}"${cliente ? ` (${cliente})` : ''}.`,
      waText: `🎨 *Asignado a Diseño de Proyecto*\nProyecto: *${newRecord.titulo}*${cliente ? `\nCliente: ${cliente}` : ''}\nFase: ${newRecord.estado}`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }
  if (disDiff.removed.userIds.length > 0 || disDiff.removed.emails.length > 0) {
    const profiles = await resolveTargetProfiles({
      ...disDiff.removed,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles,
      excludeUserId: actorId,
      pushTitle: '🎨 Removido de Diseño',
      pushBody: `Fuiste removido del área de diseño en "${newRecord.titulo}".`,
      waText: `🎨 *Removido de Diseño*\nYa no estás asignado al diseño de *${newRecord.titulo}*.`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  // 4) Eventos de materiales agregados (nunca al mismo que los agregó)
  const oldMats = Array.isArray(oldRecord.materiales) ? oldRecord.materiales : [];
  const newMats = Array.isArray(newRecord.materiales) ? newRecord.materiales : [];
  const addedMats = newMats.filter(
    (nm) =>
      nm?.nombre &&
      !oldMats.some(
        (om) =>
          (om.id && nm.id && om.id === nm.id) ||
          (om.nombre && om.nombre.trim().toLowerCase() === nm.nombre.trim().toLowerCase())
      )
  );
  if (addedMats.length > 0 && shouldProcess(`mat-${newRecord.id}-${addedMats.length}`, 8000)) {
    const resumen = addedMats.map((m) => `${m.nombre}${m.cantidad ? ` (x${m.cantidad})` : ''}`).join(', ');
    const matRefs = extractUserRefs(newGroups.materiales);
    const buyerProfiles = await resolveTargetProfiles({
      ...matRefs,
      roles: ADMIN_BUYER_ROLES,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles: buyerProfiles,
      excludeUserId: actorId,
      pushTitle: '🛒 Materiales para Compra',
      pushBody: `${newRecord.titulo}: ${addedMats.length} material(es) nuevo(s) (${resumen.slice(0, 70)}).`,
      waText: `🛒 *Materiales para Compra*\nProyecto: *"${newRecord.titulo}"*\n${addedMats.map((m) => `• ${m.nombre}${m.cantidad ? ` (Cant: ${m.cantidad})` : ''}`).join('\n')}`,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  // 5) Hitos críticos específicos
  const silenced = isSilencedState(newRecord.estado);

  if (!oldRecord.presupuesto_aprobado && newRecord.presupuesto_aprobado === true && shouldProcess(`pres-${newRecord.id}`, 8000)) {
    const adminBuyers = await resolveTargetProfiles({
      roles: ADMIN_BUYER_ROLES,
      excludeUserIds: actorId ? [actorId] : []
    });
    const adminIds = adminBuyers.map((p) => p.id);
    await notifyProfiles({
      profiles: adminBuyers,
      excludeUserId: actorId,
      pushTitle: '💰 Presupuesto Aprobado',
      pushBody: `"${newRecord.titulo}"${cliente ? ` (${cliente})` : ''} tiene presupuesto aprobado.`,
      waText: `💰 *Presupuesto Aprobado*\n*Trabajo:* ${newRecord.titulo}${cliente ? `\n*Cliente:* ${cliente}` : ''}\n*Fase:* ${newRecord.estado}`,
      data: { type: 'proyecto', id: newRecord.id }
    });

    const otherAssigned = await resolveTargetProfiles({
      ...newGroups.all,
      excludeUserIds: [...adminIds, ...(actorId ? [actorId] : [])]
    });
    if (otherAssigned.length > 0) {
      await notifyProfiles({
        profiles: otherAssigned,
        excludeUserId: actorId,
        pushTitle: '💰 Presupuesto Aprobado',
        pushBody: `"${newRecord.titulo}"${cliente ? ` (${cliente})` : ''} tiene presupuesto aprobado.`,
        waText: null,
        data: { type: 'proyecto', id: newRecord.id }
      });
    }
  }

  if (oldRecord.diseno_aprobado_cliente !== newRecord.diseno_aprobado_cliente && typeof newRecord.diseno_aprobado_cliente === 'boolean') {
    const disRefs = extractUserRefs(newGroups.diseno);
    const targets = await resolveTargetProfiles({
      userIds: [...newGroups.all.userIds, ...disRefs.userIds],
      emails: [...newGroups.all.emails, ...disRefs.emails],
      roles: LEADERSHIP_ROLES
    });
    if (newRecord.diseno_aprobado_cliente) {
      await notifyProfiles({
        profiles: targets,
        pushTitle: '✅ Diseño Aprobado por Cliente',
        pushBody: `El diseño de "${newRecord.titulo}" fue aprobado por el cliente.`,
        waText: null,
        data: { type: 'proyecto', id: newRecord.id }
      });
    } else if (oldRecord.diseno_aprobado_cliente === true) {
      await notifyProfiles({
        profiles: targets,
        pushTitle: '🔁 Cambios en Diseño de Proyecto',
        pushBody: `Se revirtió la aprobación de diseño en "${newRecord.titulo}".`,
        waText: null,
        data: { type: 'proyecto', id: newRecord.id }
      });
    }
  }

  if (!oldRecord.diseno_terminado && newRecord.diseno_terminado === true && shouldProcess(`dis-fin-${newRecord.id}`, 8000)) {
    const targets = await resolveTargetProfiles({
      ...newGroups.all,
      roles: OPS_ROLES
    });
    await notifyProfiles({
      profiles: targets,
      pushTitle: '🎨 Diseño Terminado',
      pushBody: `El diseño de "${newRecord.titulo}" está listo para logística y producción.`,
      waText: null,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  if (!oldRecord.materiales_comprados && newRecord.materiales_comprados === true && shouldProcess(`mat-ok-${newRecord.id}`, 8000)) {
    const targets = await resolveTargetProfiles({
      ...newGroups.all,
      roles: OPS_ROLES
    });
    await notifyProfiles({
      profiles: targets,
      pushTitle: '📦 Materiales Listos en Almacén',
      pushBody: `Todos los materiales de "${newRecord.titulo}" están comprados.`,
      waText: null,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  if (!oldRecord.fabricado_listo && newRecord.fabricado_listo === true && shouldProcess(`fab-ok-${newRecord.id}`, 8000)) {
    const targets = await resolveTargetProfiles({
      ...newGroups.all,
      roles: OPS_ROLES
    });
    await notifyProfiles({
      profiles: targets,
      pushTitle: '🏭 Fabricación Terminada',
      pushBody: `"${newRecord.titulo}" está fabricado y listo para instalación.`,
      waText: null,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  if (!oldRecord.instalado && newRecord.instalado === true && shouldProcess(`inst-ok-${newRecord.id}`, 8000)) {
    const targets = await resolveTargetProfiles({
      ...newGroups.all,
      roles: [...LEADERSHIP_ROLES, 'admin_rrhh']
    });
    await notifyProfiles({
      profiles: targets,
      pushTitle: '🛠️ Proyecto Instalado',
      pushBody: `"${newRecord.titulo}" fue marcado como instalado correctamente.`,
      waText: null,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  if (!oldRecord.pagado_completo && newRecord.pagado_completo === true && shouldProcess(`pago-ok-${newRecord.id}`, 8000)) {
    const targets = await resolveTargetProfiles({
      ...newGroups.all,
      roles: [...LEADERSHIP_ROLES, 'admin_rrhh']
    });
    await notifyProfiles({
      profiles: targets,
      pushTitle: '💵 Pago Completado',
      pushBody: `"${newRecord.titulo}" fue marcado con pago cancelado por completo.`,
      waText: null,
      data: { type: 'proyecto', id: newRecord.id }
    });
  }

  // 6) Cambios generales agrupados (fase, levantamiento, fechas, archivos, notas, título)
  const alerts = [];
  let extraRoles = [];

  if (oldRecord.estado && oldRecord.estado !== newRecord.estado) {
    if (shouldProcess(`estado-${newRecord.id}-${newRecord.estado}`)) {
      const estLower = (newRecord.estado || '').toLowerCase();
      if (!estLower.includes('ocult')) {
        if (silenced) {
          alerts.push(`🛑 "${newRecord.titulo}" pasó a *${newRecord.estado}*.\nMotivo: ${newRecord.motivo_cancelacion || 'No especificado'}`);
          extraRoles.push(...OPS_ROLES);
        } else if (newRecord.motivo_cancelacion && oldRecord.motivo_cancelacion !== newRecord.motivo_cancelacion) {
          alerts.push(`⚠️ "${newRecord.titulo}" retrocedió a *${newRecord.estado}*.\nMotivo: ${newRecord.motivo_cancelacion}`);
          extraRoles.push(...OPS_ROLES);
        } else {
          alerts.push(`🔄 "${newRecord.titulo}" avanzó a la fase: *${newRecord.estado}*.`);
          if (estLower.includes('logística') || estLower.includes('material')) {
            extraRoles.push(...ADMIN_BUYER_ROLES);
          } else if (estLower.includes('cerrado') || estLower.includes('entregado')) {
            extraRoles.push(...LEADERSHIP_ROLES, 'admin_rrhh');
          }
        }
      }
    }
  }

  if (!silenced && oldRecord.levantamiento_fecha !== newRecord.levantamiento_fecha && newRecord.levantamiento_fecha) {
    alerts.push(`📋 Se guardó la hoja de levantamiento en "${newRecord.titulo}".`);
    extraRoles.push('gerente_operaciones', 'asistente_operaciones', 'director_comercial');
  }

  if (!silenced && oldRecord.titulo && oldRecord.titulo !== newRecord.titulo) {
    alerts.push(`✏️ El proyecto cambió su nombre a "${newRecord.titulo}".`);
  }

  if (!silenced && oldRecord.fecha_instalacion !== newRecord.fecha_instalacion && newRecord.fecha_instalacion) {
    alerts.push(`📅 Fecha de instalación programada para el ${newRecord.fecha_instalacion}.`);
  }

  if (!silenced && oldRecord.fecha_entrega !== newRecord.fecha_entrega && newRecord.fecha_entrega) {
    alerts.push(`📆 Fecha de entrega actualizada al ${newRecord.fecha_entrega}.`);
  }

  const oldFiles = Array.isArray(oldRecord.archivos) ? oldRecord.archivos : [];
  const newFiles = Array.isArray(newRecord.archivos) ? newRecord.archivos : [];
  if (!silenced && newFiles.length > oldFiles.length) {
    const addedCount = newFiles.length - oldFiles.length;
    alerts.push(`📎 Se adjuntó ${addedCount} archivo(s) nuevo(s) en "${newRecord.titulo}".`);
  }

  const oldCleanNotes = stripSystemTags(oldRecord.notas);
  const newCleanNotes = stripSystemTags(newRecord.notas);
  if (!silenced && oldRecord.notas !== undefined && oldCleanNotes !== newCleanNotes && newCleanNotes) {
    alerts.push(`📝 Se actualizaron las notas en "${newRecord.titulo}".`);
  }

  if (alerts.length > 0) {
    const targets = await resolveTargetProfiles({
      ...newGroups.all,
      roles: extraRoles
    });
    if (targets.length > 0) {
      const msg = alerts.join('\n\n');
      await notifyProfiles({
        profiles: targets,
        excludeUserId: actorId,
        pushTitle: `Actualización: ${newRecord.titulo}`,
        pushBody: msg.replace(/\*/g, ''),
        waText: null,
        data: { type: 'proyecto', id: newRecord.id }
      });
    }
  }
}

async function handleProjectDelete(payload) {
  const rawOld = payload.old || {};
  const id = rawOld.id;
  if (!id || !shouldProcess(`proy-del-${id}`, 8000)) return;

  const prev = Object.keys(rawOld).length > 1 ? rawOld : (projectCache.get(id) || {});
  projectCache.delete(id);

  const titulo = prev.titulo || 'Proyecto';
  const groups = getProjectGroups(prev);
  const targets = await resolveTargetProfiles({
    ...groups.all,
    roles: OPS_ROLES
  });

  await notifyProfiles({
    profiles: targets,
    pushTitle: '🗑️ Proyecto Eliminado',
    pushBody: `El proyecto "${titulo}" fue eliminado del sistema.`,
    waText: null,
    data: { type: 'proyecto_eliminado', id }
  });
}

/* ============================================================================
 * 2. COMENTARIOS EN PROYECTOS: INSERT, UPDATE
 * ========================================================================== */

async function handleCommentInsert(payload) {
  const comment = payload.new;
  if (!comment?.proyecto_id) return;
  if (!shouldProcess(`com-ins-${comment.id}`, 8000)) return;

  const { data: proyecto } = await supabase
    .from('proyectos')
    .select('titulo, encargados')
    .eq('id', comment.proyecto_id)
    .single();

  if (!proyecto) return;

  const autorMostrar = comment.autor_nombre || comment.autor_email || 'Usuario';
  const groups = getProjectGroups(proyecto);
  const targets = await resolveTargetProfiles({
    ...groups.all,
    excludeUserIds: comment.autor_id ? [comment.autor_id] : [],
    excludeEmails: comment.autor_email ? [comment.autor_email] : []
  });

  const cleanText = String(comment.texto || '')
    .replace(/^\[REPLY:[^\]]+\]\s*/i, '')
    .trim();

  await notifyProfiles({
    profiles: targets.filter((p) => p.nombre !== autorMostrar),
    pushTitle: `💬 Comentario en ${proyecto.titulo}`,
    pushBody: `${autorMostrar}: "${cleanText.slice(0, 80)}"`,
    waText: null,
    data: { type: 'proyecto', id: comment.proyecto_id }
  });
}

/* ============================================================================
 * 3. PERFILES PENDIENTES: INSERT
 * ========================================================================== */

async function handleProfileInsert(payload) {
  const p = payload.new;
  if (!p?.id || p.rol !== 'pendiente') return;

  await notifyRoles({
    roles: ADMIN_BUYER_ROLES,
    pushTitle: '👤 Nueva Solicitud de Acceso',
    pushBody: `${p.nombre || p.email} se registró y espera aprobación de rol.`,
    waText: `👤 *Nueva Solicitud de Registro*\n*Nombre:* ${p.nombre}\n*Email:* ${p.email}\n\n_Aprueba su acceso y asigna su rol en el Panel de Equipo._`
  });
}

/* ============================================================================
 * 4. PROPUESTAS DE DISEÑO: INSERT, UPDATE, DELETE
 * ========================================================================== */

async function handlePropuestaChange(payload) {
  const { eventType, old: rawOld = {}, new: newRec = {} } = payload;

  if (eventType === 'DELETE') {
    const id = rawOld.id;
    if (!id || !shouldProcess(`prop-del-${id}`, 8000)) return;
    const prev = Object.keys(rawOld).length > 1 ? rawOld : (propuestaCache.get(id) || {});
    propuestaCache.delete(id);

    const targets = await resolveTargetProfiles({
      userIds: [prev.disenador_id, prev.creado_por].filter(Boolean)
    });
    await notifyProfiles({
      profiles: targets,
      pushTitle: '🗑️ Diseño Eliminado',
      pushBody: `El diseño "${prev.titulo || 'de propuesta'}"${prev.cliente_empresa ? ` (${prev.cliente_empresa})` : ''} fue eliminado.`,
      waText: null,
      data: { type: 'propuesta_eliminada', id }
    });
    return;
  }

  if (!newRec?.id) return;

  if (eventType === 'INSERT') {
    cachePropuesta(newRec);
    if (!shouldProcess(`prop-ins-${newRec.id}`, 8000)) return;

    const isUrgent = newRec.prioridad === 'urgente';
    const limiteTxt = !isUrgent && newRec.fecha_limite ? `\n⏰ *Fecha límite:* ${formatDateTimeVE(newRec.fecha_limite)}` : '';
    const urgentWaTxt = isUrgent ? `\n🚨 *Este diseño debe hacerse con carácter de urgencia.*` : '';
    const descClean = String(newRec.descripcion || '').trim();
    const descWaTxt = descClean ? `\n📝 *Indicaciones:* ${descClean.slice(0, 180)}` : '';
    const hasFotos = Array.isArray(newRec.archivos_referencia) && newRec.archivos_referencia.length > 0;
    const footerHint = hasFotos
      ? '_Entra a la app (Diseños) para ver las fotos y detalles._'
      : '_Entra a la app (Diseños) para ver las indicaciones y detalles._';

    if (newRec.disenador_id && newRec.disenador_id !== newRec.creado_por) {
      const designerProfiles = await getProfilesByIds([newRec.disenador_id]);
      await notifyProfiles({
        profiles: designerProfiles,
        excludeUserId: newRec.creado_por || null,
        pushTitle: isUrgent ? '🚨 Diseño URGENTE Asignado' : '🎨 Nuevo Encargo de Diseño',
        pushBody: isUrgent
          ? `Te asignaron "${newRec.titulo}" (${newRec.cliente_empresa}). Este diseño debe hacerse con carácter de urgencia.`
          : `Te asignaron "${newRec.titulo}" para ${newRec.cliente_empresa}.${newRec.fecha_limite ? ` Límite: ${formatDateTimeVE(newRec.fecha_limite)}.` : ''}`,
        waText: isUrgent
          ? `🚨 *ENCARGO DE DISEÑO URGENTE*\n*Propuesta:* ${newRec.titulo}\n*Cliente:* ${newRec.cliente_empresa}${urgentWaTxt}${descWaTxt}\n\n${footerHint}`
          : `🎨 *Nuevo Encargo de Diseño*\n*Propuesta:* ${newRec.titulo}\n*Cliente:* ${newRec.cliente_empresa}${limiteTxt}${descWaTxt}\n\n${footerHint}`,
        data: { type: 'propuesta', id: newRec.id }
      });
    }

    if (newRec.disenador_id) {
      // Otros líderes solo reciben Push informativo (cero WhatsApp por encargos creados por otro admin)
      const leadTargets = await resolveTargetProfiles({
        roles: LEADERSHIP_ROLES,
        excludeUserIds: [newRec.creado_por, newRec.disenador_id].filter(Boolean)
      });
      await notifyProfiles({
        profiles: leadTargets,
        excludeUserId: newRec.creado_por || null,
        pushTitle: isUrgent ? '🚨 Nueva Propuesta URGENTE' : '🎨 Nueva Propuesta Creada',
        pushBody: isUrgent
          ? `"${newRec.titulo}" (${newRec.cliente_empresa}) fue asignada a diseño con carácter de urgencia.`
          : `"${newRec.titulo}" (${newRec.cliente_empresa}) fue asignada a diseño.`,
        waText: null,
        data: { type: 'propuesta', id: newRec.id }
      });
    } else {
      // Sin diseñador asignado -> solo Push a Operaciones/Dirección para asignar
      const unassignedTargets = await resolveTargetProfiles({
        roles: OPS_ROLES,
        excludeUserIds: newRec.creado_por ? [newRec.creado_por] : []
      });
      await notifyProfiles({
        profiles: unassignedTargets,
        pushTitle: isUrgent ? '🚨 Propuesta URGENTE Sin Asignar' : '🎨 Nueva Propuesta Sin Asignar',
        pushBody: isUrgent
          ? `"${newRec.titulo}" (${newRec.cliente_empresa}) requiere asignación con carácter de urgencia.`
          : `"${newRec.titulo}" (${newRec.cliente_empresa}) espera asignación de diseñador.`,
        waText: null,
        data: { type: 'propuesta', id: newRec.id }
      });
    }
    return;
  }

  if (eventType === 'UPDATE') {
    const oldRec = Object.keys(rawOld).length > 1 ? rawOld : (propuestaCache.get(newRec.id) || {});
    cachePropuesta(newRec);

    const actorId = await resolveActorId({
      entityType: 'propuesta',
      entityId: newRec.id
    });

    // 1) Asignación / reasignación de diseñador
    if (newRec.disenador_id !== oldRec.disenador_id) {
      if (newRec.disenador_id && newRec.disenador_id !== actorId) {
        const newDesigner = await getProfilesByIds([newRec.disenador_id]);
        const designerName = newDesigner[0]?.nombre || 'un diseñador';
        const isUrgent = newRec.prioridad === 'urgente';
        const limiteTxt = !isUrgent && newRec.fecha_limite ? `\n⏰ *Límite:* ${formatDateTimeVE(newRec.fecha_limite)}` : '';
        await notifyProfiles({
          profiles: newDesigner,
          excludeUserId: actorId,
          pushTitle: isUrgent ? '🚨 Diseño URGENTE Asignado' : '🎨 Propuesta Asignada',
          pushBody: isUrgent
            ? `Te asignaron "${newRec.titulo}" (${newRec.cliente_empresa}). Este diseño debe hacerse con carácter de urgencia.`
            : `Te asignaron "${newRec.titulo}" (${newRec.cliente_empresa}).${newRec.fecha_limite ? ` Límite: ${formatDateTimeVE(newRec.fecha_limite)}.` : ''}`,
          waText: isUrgent
            ? `🚨 *DISEÑO URGENTE ASIGNADO*\nTe fue asignado el diseño *"${newRec.titulo}"* para *${newRec.cliente_empresa}*.\n🚨 *Este diseño debe hacerse con carácter de urgencia.*\n\n_Revisa los detalles en Diseños._`
            : `🎨 *Propuesta Asignada*\nTe fue asignado el diseño *"${newRec.titulo}"* para *${newRec.cliente_empresa}*.${limiteTxt}\n\n_Revisa los detalles en Diseños._`,
          data: { type: 'propuesta', id: newRec.id }
        });

        // Avisar al solicitante (solo Push, nunca al mismo que asignó)
        if (newRec.creado_por && newRec.creado_por !== newRec.disenador_id && newRec.creado_por !== actorId) {
          const creatorProfiles = await getProfilesByIds([newRec.creado_por]);
          await notifyProfiles({
            profiles: creatorProfiles,
            excludeUserId: actorId,
            pushTitle: '🎨 Diseñador Asignado',
            pushBody: `${designerName} fue asignado a tu propuesta "${newRec.titulo}".`,
            waText: null,
            data: { type: 'propuesta', id: newRec.id }
          });
        }
      }

      if (oldRec.disenador_id && oldRec.disenador_id !== actorId) {
        const oldDesigner = await getProfilesByIds([oldRec.disenador_id]);
        await notifyProfiles({
          profiles: oldDesigner,
          excludeUserId: actorId,
          pushTitle: '🎨 Propuesta Reasignada',
          pushBody: `La propuesta "${newRec.titulo}" fue reasignada a otro diseñador.`,
          waText: null,
          data: { type: 'propuesta', id: newRec.id }
        });
      }
    }

    // 2) Cambio de estado (evitando duplicado si ya lo cubrió propuesta_versiones)
    if (newRec.estado && newRec.estado !== oldRec.estado && shouldProcess(`prop-estado-${newRec.id}-${newRec.estado}`, 10000)) {
      if (newRec.estado === 'en_revision') {
        if (newRec.creado_por && newRec.creado_por !== newRec.disenador_id && newRec.creado_por !== actorId) {
          const creator = await getProfilesByIds([newRec.creado_por]);
          await notifyProfiles({
            profiles: creator,
            excludeUserId: actorId,
            pushTitle: '👀 Diseño Listo para Revisión',
            pushBody: `"${newRec.titulo}" (${newRec.cliente_empresa}) espera tu revisión.`,
            waText: `👀 *Diseño Listo para Revisión*\nLa propuesta *"${newRec.titulo}"* para *${newRec.cliente_empresa}* fue enviada a revisión.\n\n_Entra a la app para aprobar o solicitar cambios._`,
            data: { type: 'propuesta', id: newRec.id }
          });
        }
        const otherLeaders = await resolveTargetProfiles({
          roles: LEADERSHIP_ROLES,
          excludeUserIds: [newRec.creado_por, newRec.disenador_id, actorId].filter(Boolean)
        });
        await notifyProfiles({
          profiles: otherLeaders,
          excludeUserId: actorId,
          pushTitle: '👀 Diseño Listo para Revisión',
          pushBody: `"${newRec.titulo}" (${newRec.cliente_empresa}) espera revisión.`,
          waText: null,
          data: { type: 'propuesta', id: newRec.id }
        });
      } else if (newRec.estado === 'cambios_solicitados') {
        if (newRec.disenador_id && newRec.disenador_id !== actorId) {
          const designer = await getProfilesByIds([newRec.disenador_id]);
          await notifyProfiles({
            profiles: designer,
            excludeUserId: actorId,
            pushTitle: '🔁 Cambios Solicitados en Diseño',
            pushBody: `Revisa las observaciones en "${newRec.titulo}".`,
            waText: `🔁 *Cambios Solicitados*\nSe solicitaron ajustes en *"${newRec.titulo}"* (${newRec.cliente_empresa}).\n\n_Revisa las indicaciones en Diseños._`,
            data: { type: 'propuesta', id: newRec.id }
          });
        }
      } else if (newRec.estado === 'aprobado_interno') {
        if (newRec.disenador_id && newRec.disenador_id !== actorId) {
          const designer = await getProfilesByIds([newRec.disenador_id]);
          await notifyProfiles({
            profiles: designer,
            excludeUserId: actorId,
            pushTitle: '✅ Propuesta Aprobada',
            pushBody: `Tu diseño "${newRec.titulo}" fue aprobado.`,
            waText: `✅ *Propuesta Aprobada*\nTu diseño *"${newRec.titulo}"* para *${newRec.cliente_empresa}* fue aprobado.`,
            data: { type: 'propuesta', id: newRec.id }
          });
        }
      } else if (newRec.estado === 'convertido_proyecto') {
        const targets = await resolveTargetProfiles({
          userIds: [newRec.disenador_id, newRec.creado_por].filter(Boolean),
          roles: ['gerente_operaciones', 'asistente_operaciones'],
          excludeUserIds: actorId ? [actorId] : []
        });
        await notifyProfiles({
          profiles: targets,
          excludeUserId: actorId,
          pushTitle: '🚀 Diseño Pasó a Trabajo',
          pushBody: `"${newRec.titulo}" (${newRec.cliente_empresa}) se convirtió en trabajo de producción.`,
          waText: null,
          data: { type: 'propuesta', id: newRec.id }
        });
      } else if (newRec.estado === 'rechazado_cliente' || newRec.estado === 'rechazado' || newRec.estado === 'cancelado') {
        const targets = await resolveTargetProfiles({
          userIds: [newRec.disenador_id, newRec.creado_por].filter(Boolean),
          excludeUserIds: actorId ? [actorId] : []
        });
        await notifyProfiles({
          profiles: targets,
          excludeUserId: actorId,
          pushTitle: '🛑 Propuesta No Aprobada',
          pushBody: `"${newRec.titulo}" (${newRec.cliente_empresa}) fue marcada como no aprobada.`,
          waText: null,
          data: { type: 'propuesta', id: newRec.id }
        });
      }
    }

    // 3) Edición de detalles clave: WA solo al diseñador si se marca urgente o cambia fecha límite (nunca al mismo actor)
    const edits = [];
    const becameUrgent = oldRec.prioridad !== 'urgente' && newRec.prioridad === 'urgente';
    const removedUrgent = oldRec.prioridad === 'urgente' && newRec.prioridad !== 'urgente';
    const deadlineChanged = newRec.prioridad !== 'urgente' && oldRec.fecha_limite !== newRec.fecha_limite && Boolean(newRec.fecha_limite);

    if (oldRec.titulo && oldRec.titulo !== newRec.titulo) edits.push(`Título: "${newRec.titulo}"`);
    if (becameUrgent) {
      edits.push('Este diseño ahora debe hacerse con carácter de urgencia');
    } else if (removedUrgent) {
      edits.push('Se cambió a prioridad normal');
    }
    if (deadlineChanged) {
      edits.push(`Fecha límite: ${formatDateTimeVE(newRec.fecha_limite)}`);
    }
    if (oldRec.descripcion !== undefined && oldRec.descripcion !== newRec.descripcion && newRec.descripcion) {
      edits.push('Se actualizó la descripción del encargo');
    }

    if (edits.length > 0 && shouldProcess(`prop-edit-${newRec.id}`, 6000)) {
      const detail = edits.join(' · ');
      const sendWaToDesigner = (becameUrgent || deadlineChanged) && Boolean(newRec.disenador_id);

      if (newRec.disenador_id && newRec.disenador_id !== actorId) {
        const designer = await getProfilesByIds([newRec.disenador_id]);
        await notifyProfiles({
          profiles: designer,
          excludeUserId: actorId,
          pushTitle: becameUrgent ? `🚨 Diseño URGENTE: ${newRec.titulo}` : `✏️ Propuesta Actualizada: ${newRec.titulo}`,
          pushBody: detail,
          waText: sendWaToDesigner
            ? `${becameUrgent ? '🚨 *Diseño Marcado con Carácter de Urgencia*' : '✏️ *Plazo de Diseño Actualizado*'}\n*Propuesta:* ${newRec.titulo} (${newRec.cliente_empresa})\n${edits.map((e) => `• ${e}`).join('\n')}`
            : null,
          data: { type: 'propuesta', id: newRec.id }
        });
      }
    }
  }
}

/* ============================================================================
 * 5. ENTREGAS / VERSIONES DE DISEÑO (propuesta_versiones): INSERT, UPDATE
 * ========================================================================== */

async function handlePropuestaVersionInsert(payload) {
  const ver = payload.new;
  if (!ver?.propuesta_id) return;
  if (!shouldProcess(`prop-ver-ins-${ver.id}`, 10000)) return;

  // Evitar doble aviso cuando propuestas_diseno cambie a en_revision justo después
  markHandled(`prop-estado-${ver.propuesta_id}-en_revision`, 12000);

  const { data: prop } = await supabase
    .from('propuestas_diseno')
    .select('id, titulo, cliente_empresa, creado_por, disenador_id')
    .eq('id', ver.propuesta_id)
    .single();

  if (!prop) return;

  const uploaderProfiles = ver.subido_por ? await getProfilesByIds([ver.subido_por]) : [];
  const designerName = uploaderProfiles[0]?.nombre || 'El diseñador';
  const fileCount = Array.isArray(ver.archivos) ? ver.archivos.length : 0;
  const notaTxt = ver.notas_disenador ? `\n📝 *Nota:* ${ver.notas_disenador.slice(0, 180)}` : '';

  // WhatsApp SOLO al solicitante (quien creó la propuesta); otros líderes solo Push
  if (prop.creado_por && prop.creado_por !== ver.subido_por) {
    const requester = await getProfilesByIds([prop.creado_por]);
    await notifyProfiles({
      profiles: requester,
      pushTitle: `🎨 Diseño v${ver.version_num} Enviado`,
      pushBody: `${designerName} envió la versión ${ver.version_num} de "${prop.titulo}" (${prop.cliente_empresa}).`,
      waText: `🎨 *Nuevo Diseño Enviado (v${ver.version_num})*\n*Propuesta:* ${prop.titulo}\n*Cliente:* ${prop.cliente_empresa}\n👤 *Diseñador:* ${designerName}${fileCount ? `\n📎 *Archivos:* ${fileCount}` : ''}${notaTxt}\n\n_Entra a Diseños para revisarlo, aprobarlo o pedir cambios._`,
      data: { type: 'propuesta', id: prop.id }
    });
  }

  const otherLeaders = await resolveTargetProfiles({
    roles: LEADERSHIP_ROLES,
    excludeUserIds: [prop.creado_por, ver.subido_por].filter(Boolean)
  });
  await notifyProfiles({
    profiles: otherLeaders,
    pushTitle: `🎨 Diseño v${ver.version_num} Enviado`,
    pushBody: `${designerName} envió la versión ${ver.version_num} de "${prop.titulo}" (${prop.cliente_empresa}).`,
    waText: null,
    data: { type: 'propuesta', id: prop.id }
  });
}

async function handlePropuestaVersionUpdate(payload) {
  const oldVer = payload.old || {};
  const newVer = payload.new || {};
  if (!newVer.propuesta_id || !newVer.estado_revision) return;
  if (oldVer.estado_revision === newVer.estado_revision) return;
  if (newVer.estado_revision !== 'aprobado' && newVer.estado_revision !== 'cambios_solicitados') return;

  if (!shouldProcess(`prop-ver-rev-${newVer.id}-${newVer.estado_revision}`, 10000)) return;

  const nextEstado = newVer.estado_revision === 'aprobado' ? 'aprobado_interno' : 'cambios_solicitados';
  markHandled(`prop-estado-${newVer.propuesta_id}-${nextEstado}`, 12000);

  const { data: prop } = await supabase
    .from('propuestas_diseno')
    .select('id, titulo, cliente_empresa, creado_por, disenador_id')
    .eq('id', newVer.propuesta_id)
    .single();

  if (!prop) return;

  const reviewerProfiles = newVer.revisado_por ? await getProfilesByIds([newVer.revisado_por]) : [];
  const reviewerName = reviewerProfiles[0]?.nombre || 'Dirección';
  const obs = newVer.comentario_revision ? `\n💬 *Observación:* ${newVer.comentario_revision.slice(0, 220)}` : '';

  const hasAudioReview = Boolean(newVer.audio_revision_path);
  const changesFooter = hasAudioReview
    ? '_Entra a Diseños para escuchar el audio y ver los detalles de los cambios._'
    : '_Entra a Diseños para ver los detalles de los cambios._';

  const designerTargets = await resolveTargetProfiles({
    userIds: [prop.disenador_id, newVer.subido_por].filter(Boolean),
    excludeUserIds: newVer.revisado_por ? [newVer.revisado_por] : []
  });

  const creatorOnly =
    prop.creado_por &&
    prop.creado_por !== newVer.revisado_por &&
    !designerTargets.some((p) => p.id === prop.creado_por)
      ? await getProfilesByIds([prop.creado_por])
      : [];

  if (newVer.estado_revision === 'aprobado') {
    await notifyProfiles({
      profiles: designerTargets,
      pushTitle: `✅ Diseño v${newVer.version_num} Aprobado`,
      pushBody: `${reviewerName} aprobó "${prop.titulo}" (${prop.cliente_empresa}).`,
      waText: `✅ *Diseño Aprobado (v${newVer.version_num})*\n*Propuesta:* ${prop.titulo}\n*Cliente:* ${prop.cliente_empresa}\n👤 *Aprobado por:* ${reviewerName}${obs}`,
      data: { type: 'propuesta', id: prop.id }
    });
    if (creatorOnly.length > 0) {
      await notifyProfiles({
        profiles: creatorOnly,
        pushTitle: `✅ Diseño v${newVer.version_num} Aprobado`,
        pushBody: `${reviewerName} aprobó "${prop.titulo}" (${prop.cliente_empresa}).`,
        waText: null,
        data: { type: 'propuesta', id: prop.id }
      });
    }
  } else {
    await notifyProfiles({
      profiles: designerTargets,
      pushTitle: `🔁 Cambios Solicitados (v${newVer.version_num})`,
      pushBody: `${reviewerName} pidió ajustes en "${prop.titulo}": ${(newVer.comentario_revision || 'Revisa la app').slice(0, 80)}`,
      waText: `🔁 *Cambios Solicitados (v${newVer.version_num})*\n*Propuesta:* ${prop.titulo}\n*Cliente:* ${prop.cliente_empresa}\n👤 *Por:* ${reviewerName}${obs}\n\n${changesFooter}`,
      data: { type: 'propuesta', id: prop.id }
    });
    if (creatorOnly.length > 0) {
      await notifyProfiles({
        profiles: creatorOnly,
        pushTitle: `🔁 Cambios Solicitados (v${newVer.version_num})`,
        pushBody: `${reviewerName} pidió ajustes en "${prop.titulo}".`,
        waText: null,
        data: { type: 'propuesta', id: prop.id }
      });
    }
  }
}

/* ============================================================================
 * 6. MENSAJES, NOTAS Y AUDIOS EN PROPUESTAS (propuesta_mensajes): INSERT
 * ========================================================================== */

async function handlePropuestaMensajeInsert(payload) {
  const msg = payload.new;
  if (!msg?.propuesta_id || msg.tipo === 'sistema') return;

  // Evitar doble WhatsApp cuando el audio se sube junto al encargo recién creado
  if (msg.contenido === 'Indicaciones iniciales por nota de voz') return;
  if (!shouldProcess(`prop-msg-${msg.id}`, 8000)) return;

  const { data: prop } = await supabase
    .from('propuestas_diseno')
    .select('id, titulo, cliente_empresa, disenador_id, creado_por')
    .eq('id', msg.propuesta_id)
    .single();

  if (!prop) return;

  const autorProfiles = msg.autor_id ? await getProfilesByIds([msg.autor_id]) : [];
  const autorNombre = autorProfiles[0]?.nombre || "Equipo Global's";

  // Mensajes de chat interno: SOLO Push al diseñador y al solicitante (nunca WhatsApp ni spam a otros líderes)
  const recipients = await resolveTargetProfiles({
    userIds: [prop.disenador_id, prop.creado_por].filter(Boolean),
    excludeUserIds: msg.autor_id ? [msg.autor_id] : []
  });

  if (recipients.length === 0) return;

  let pushTitle = `💬 Mensaje en "${prop.titulo}"`;
  let pushBody = `${autorNombre}: ${(msg.contenido || '').slice(0, 85)}`;

  if (msg.tipo === 'audio') {
    pushTitle = `🎙️ Nota de voz en "${prop.titulo}"`;
    pushBody = msg.transcripcion
      ? `${autorNombre}: "${msg.transcripcion.slice(0, 85)}"`
      : `${autorNombre} envió una nota de voz.`;
  } else if (msg.tipo === 'imagen' || msg.tipo === 'archivo') {
    pushTitle = `📎 Archivo en "${prop.titulo}"`;
    pushBody = `${autorNombre} envió un archivo adjunto.`;
  }

  await notifyProfiles({
    profiles: recipients,
    pushTitle,
    pushBody,
    waText: null,
    data: { type: 'propuesta', id: prop.id }
  });
}


/* ============================================================================
 * 7. HOJAS DE LEVANTAMIENTO (levantamientos): INSERT, UPDATE, DELETE
 * ========================================================================== */

function buildLevantamientoDetailsText(rec = {}) {
  const parts = [];
  if (rec.fecha_limite) parts.push(`⏰ *Fecha límite:* ${formatShortDateVE(rec.fecha_limite)}`);
  if (rec.tipo_trabajo) parts.push(`🛠️ *Trabajo:* ${rec.tipo_trabajo}`);
  if (rec.ubicacion) parts.push(`📍 *Ubicación:* ${rec.ubicacion}`);
  if (rec.cliente_nombre) parts.push(`👤 *Contacto:* ${rec.cliente_nombre}`);
  if (rec.cliente_telefono) parts.push(`📞 *Teléfono:* ${rec.cliente_telefono}`);
  if (rec.medidas) parts.push(`📏 *Medidas:* ${rec.medidas}`);
  if (rec.notas) parts.push(`📝 *Notas:* ${String(rec.notas).trim().slice(0, 180)}`);
  return parts.length ? `\n${parts.join('\n')}` : '';
}

async function handleLevantamientoChange(payload) {
  const { eventType, old: rawOld = {}, new: newRec = {} } = payload;

  if (eventType === 'DELETE') {
    const id = rawOld.id;
    if (!id || !shouldProcess(`lev-del-${id}`, 8000)) return;
    const prev = Object.keys(rawOld).length > 1 ? rawOld : (levantamientoCache.get(id) || {});
    levantamientoCache.delete(id);

    const actorId = await resolveActorId({
      entityType: 'levantamiento',
      entityId: id
    });

    const targets = await resolveTargetProfiles({
      userIds: [prev.responsable_id, prev.creado_por].filter(Boolean),
      roles: OPS_ROLES,
      excludeUserIds: actorId ? [actorId] : []
    });
    await notifyProfiles({
      profiles: targets,
      excludeUserId: actorId,
      pushTitle: '🗑️ Levantamiento Eliminado',
      pushBody: `Se eliminó la hoja de levantamiento de "${prev.cliente_empresa || 'Cliente'}".`,
      waText: null,
      data: { type: 'levantamiento_eliminado', id }
    });
    return;
  }

  if (!newRec?.id) return;

  if (eventType === 'INSERT') {
    cacheLevantamiento(newRec);
    if (!shouldProcess(`lev-ins-${newRec.id}`, 8000)) return;

    const detailsTxt = buildLevantamientoDetailsText(newRec);
    const hasMedidasOFotos =
      Boolean(String(newRec.medidas || '').trim()) ||
      (Array.isArray(newRec.fotos) && newRec.fotos.length > 0);
    const assignFooter = hasMedidasOFotos
      ? '_Consulta los detalles en la sección Levantamientos de la app._'
      : '_Entra a Levantamientos en la app para llenar medidas, fotos y notas._';

    if (newRec.responsable_id && newRec.responsable_id !== newRec.creado_por) {
      const [respProfiles, creatorProfiles] = await Promise.all([
        getProfilesByIds([newRec.responsable_id]),
        newRec.creado_por ? getProfilesByIds([newRec.creado_por]) : Promise.resolve([])
      ]);
      const creatorName = creatorProfiles[0]?.nombre || '';
      const assignedByTxt = creatorName ? `\n👑 *Encargado por:* ${creatorName}` : '';
      const limPush = newRec.fecha_limite ? ` · Límite: ${formatShortDateVE(newRec.fecha_limite)}` : '';

      await notifyProfiles({
        profiles: respProfiles,
        excludeUserId: newRec.creado_por || null,
        pushTitle: '📋 Nuevo Levantamiento Asignado',
        pushBody: `Te encargaron el levantamiento de "${newRec.cliente_empresa}"${newRec.ubicacion ? ` · ${newRec.ubicacion}` : ''}${limPush}.`,
        waText: `📋 *Nuevo Levantamiento Asignado*\n*Cliente:* ${newRec.cliente_empresa}${detailsTxt}${assignedByTxt}\n\n${assignFooter}`,
        data: { type: 'levantamiento', id: newRec.id }
      });
    }

    const opsTargets = await resolveTargetProfiles({
      roles: OPS_ROLES,
      excludeUserIds: [newRec.creado_por, newRec.responsable_id].filter(Boolean)
    });
    await notifyProfiles({
      profiles: opsTargets,
      excludeUserId: newRec.creado_por || null,
      pushTitle: '📋 Nueva Hoja de Levantamiento',
      pushBody: `${newRec.cliente_empresa}${newRec.tipo_trabajo ? ` · ${newRec.tipo_trabajo}` : ''}${newRec.responsable_nombre ? ` (${newRec.responsable_nombre})` : ''}.`,
      waText: null,
      data: { type: 'levantamiento', id: newRec.id }
    });
    return;
  }

  if (eventType === 'UPDATE') {
    const oldRec = Object.keys(rawOld).length > 1 ? rawOld : (levantamientoCache.get(newRec.id) || {});
    cacheLevantamiento(newRec);

    const actorId = await resolveActorId({
      entityType: 'levantamiento',
      entityId: newRec.id
    });

    const detailsTxt = buildLevantamientoDetailsText(newRec);

    if (newRec.responsable_id && newRec.responsable_id !== oldRec.responsable_id && newRec.responsable_id !== actorId) {
      const respProfiles = await getProfilesByIds([newRec.responsable_id]);
      const hasMedidasOFotos =
        Boolean(String(newRec.medidas || '').trim()) ||
        (Array.isArray(newRec.fotos) && newRec.fotos.length > 0);
      const assignFooter = hasMedidasOFotos
        ? '_Consulta los detalles en la sección Levantamientos de la app._'
        : '_Entra a Levantamientos en la app para llenar medidas, fotos y notas._';

      const limPush = newRec.fecha_limite ? ` · Límite: ${formatShortDateVE(newRec.fecha_limite)}` : '';
      await notifyProfiles({
        profiles: respProfiles,
        excludeUserId: actorId,
        pushTitle: '📋 Levantamiento Asignado',
        pushBody: `Te encargaron el levantamiento de "${newRec.cliente_empresa}"${newRec.ubicacion ? ` · ${newRec.ubicacion}` : ''}${limPush}.`,
        waText: `📋 *Levantamiento Asignado*\n*Cliente:* ${newRec.cliente_empresa}${detailsTxt}\n\n${assignFooter}`,
        data: { type: 'levantamiento', id: newRec.id }
      });
    }

    const prevFotosCount = typeof oldRec.fotosCount === 'number'
      ? oldRec.fotosCount
      : Array.isArray(oldRec.fotos)
      ? oldRec.fotos.length
      : null;
    const nextFotosCount = Array.isArray(newRec.fotos) ? newRec.fotos.length : 0;

    const changedDetails =
      (oldRec.medidas || null) !== (newRec.medidas || null) ||
      (oldRec.ubicacion || null) !== (newRec.ubicacion || null) ||
      (oldRec.materiales_sugeridos || null) !== (newRec.materiales_sugeridos || null) ||
      (oldRec.notas || null) !== (newRec.notas || null) ||
      (prevFotosCount !== null && prevFotosCount !== nextFotosCount);

    if (changedDetails && shouldProcess(`lev-upd-${newRec.id}`, 8000)) {
      const actorProfiles = actorId ? await getProfilesByIds([actorId]) : [];
      const actorName = actorProfiles[0]?.nombre || newRec.responsable_nombre || 'Equipo';
      const fotosLine = nextFotosCount > 0 ? `\n📷 *Fotos:* ${nextFotosCount}` : '';
      const filledSummary = [
        newRec.medidas ? `Medidas: ${newRec.medidas}` : '',
        nextFotosCount > 0 ? `${nextFotosCount} foto${nextFotosCount === 1 ? '' : 's'}` : ''
      ]
        .filter(Boolean)
        .join(' · ');

      // Al administrador que creó/encargó el levantamiento (si no fue él mismo quien editó): Push + WhatsApp
      if (newRec.creado_por && newRec.creado_por !== actorId) {
        const creatorProfiles = await getProfilesByIds([newRec.creado_por]);
        await notifyProfiles({
          profiles: creatorProfiles,
          excludeUserId: actorId,
          pushTitle: `📋 Levantamiento Actualizado: ${newRec.cliente_empresa}`,
          pushBody: `${actorName} actualizó el levantamiento${filledSummary ? ` (${filledSummary})` : ''}.`,
          waText: `📋 *Levantamiento Actualizado*\n*Cliente:* ${newRec.cliente_empresa}\n👤 *Llenado por:* ${actorName}${detailsTxt}${fotosLine}\n\n_Revísalo en la sección Levantamientos para pasarlo a Diseño o Trabajo._`,
          data: { type: 'levantamiento', id: newRec.id }
        });
      }

      // A otros operativos y al responsable (excluyendo al actor y al creador ya notificado): solo Push
      const otherTargets = await resolveTargetProfiles({
        userIds: [newRec.responsable_id].filter(Boolean),
        roles: ['gerente_operaciones', 'asistente_operaciones'],
        excludeUserIds: [actorId, newRec.creado_por].filter(Boolean)
      });
      await notifyProfiles({
        profiles: otherTargets,
        excludeUserId: actorId,
        pushTitle: `📋 Levantamiento Actualizado: ${newRec.cliente_empresa}`,
        pushBody: `${actorName} actualizó medidas, fotos o notas en "${newRec.cliente_empresa}".`,
        waText: null,
        data: { type: 'levantamiento', id: newRec.id }
      });
    }
  }
}

function formatShortDateVE(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('es-VE', {
      day: '2-digit',
      month: 'short',
      timeZone: 'America/Caracas'
    });
  } catch {
    return '';
  }
}

async function notifyPendienteAssigned(rec) {
  if (!rec?.responsable_id || rec.responsable_id === rec.user_id || rec.completado) return;
  if (!shouldProcess(`pend-assign-${rec.id}-${rec.responsable_id}`, 10000)) return;

  const targetProfiles = await getProfilesByIds([rec.responsable_id]);
  if (!targetProfiles.length) return;

  let asignador = rec.creado_por_nombre || '';
  if (!asignador && rec.user_id) {
    const creatorProfiles = await getProfilesByIds([rec.user_id]);
    asignador = creatorProfiles[0]?.nombre || '';
  }

  const limiteTxt = formatShortDateVE(rec.fecha_limite);
  const waLines = [
    '📌 *Nuevo Pendiente Asignado*',
    `*Tarea:* ${rec.titulo}`
  ];
  if (rec.descripcion) waLines.push(`*Detalle:* ${String(rec.descripcion).slice(0, 1200)}`);
  if (limiteTxt) waLines.push(`*Fecha límite:* ${limiteTxt}`);
  if (rec.levantamiento_label) waLines.push(`*Levantamiento:* ${rec.levantamiento_label}`);
  if (asignador) waLines.push(`*Asignado por:* ${asignador}`);
  waLines.push('\n_Revisa la sección Pendientes en la app para ver detalles o escuchar audio si aplica._');

  const pushParts = [
    asignador ? `${asignador} te asignó: ${rec.titulo}` : rec.titulo,
    limiteTxt ? `Límite: ${limiteTxt}` : ''
  ].filter(Boolean);

  await notifyProfiles({
    profiles: targetProfiles,
    pushTitle: '📌 Nuevo pendiente asignado',
    pushBody: pushParts.join(' · '),
    waText: waLines.join('\n'),
    data: { type: 'pendientes', id: String(rec.id) }
  });
}

async function handlePendienteChange(payload) {
  const { eventType, new: newRec, old: rawOld = {} } = payload;

  if (eventType === 'DELETE') {
    if (rawOld?.id) pendienteCache.delete(rawOld.id);
    return;
  }

  if (!newRec?.id) return;

  if (eventType === 'INSERT') {
    cachePendiente(newRec);
    await notifyPendienteAssigned(newRec);
    return;
  }

  if (eventType === 'UPDATE') {
    const oldRec = Object.keys(rawOld).length > 1 ? rawOld : (pendienteCache.get(newRec.id) || {});
    cachePendiente(newRec);

    if (newRec.responsable_id && newRec.responsable_id !== oldRec.responsable_id) {
      await notifyPendienteAssigned(newRec);
    }
  }
}

/* ============================================================================
 * INICIO DE CANALES REALTIME
 * ========================================================================== */

export function startRealtimeListeners() {
  warmCaches();
  startDesignerGoalsScheduler();

  // Canal multiplexado EXCLUSIVAMENTE con tablas habilitadas en supabase_realtime.
  // IMPORTANTE: nunca agregar tablas sin publicación Realtime (como audit_logs),
  // porque Postgres Realtime rechaza toda la suscripción del canal.
  subscribeWithRetry('backend-realtime-hub', (ch) => {
    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'proyectos' }, handleProjectInsert)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'proyectos' }, handleProjectUpdate)
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'proyectos' }, handleProjectDelete)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'comentarios' }, handleCommentInsert)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'profiles' }, handleProfileInsert)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'propuestas_diseno' }, handlePropuestaChange)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'propuesta_versiones' }, handlePropuestaVersionInsert)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'propuesta_versiones' }, handlePropuestaVersionUpdate)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'propuesta_mensajes' }, handlePropuestaMensajeInsert)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'levantamientos' }, handleLevantamientoChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pendientes' }, handlePendienteChange);
  });
}
