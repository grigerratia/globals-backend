import { supabase } from '../config/supabase.js';
import { notifyRoles } from './notifications.js';

const DEFAULT_META = 10;
const DEFAULT_PERIODO_DIAS = 7;
const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let schedulerInterval = null;
let isCheckingPeriod = false;

function formatDateVE(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('es-VE', {
      timeZone: 'America/Caracas',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });
  } catch {
    return String(iso).slice(0, 10);
  }
}

function getMondayStartIso() {
  const now = new Date();
  const day = now.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  const monday = new Date(now);
  monday.setDate(now.getDate() + diff);
  monday.setHours(0, 0, 0, 0);
  return monday.toISOString();
}

export async function getDesignerGoalsConfig() {
  const { data, error } = await supabase
    .from('designer_goals_config')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  if (error) {
    console.warn('[GOALS] Error leyendo designer_goals_config:', error.message);
  }

  if (data) return data;

  const fallback = {
    id: 1,
    meta_cantidad: DEFAULT_META,
    periodo_dias: DEFAULT_PERIODO_DIAS,
    periodo_inicio: getMondayStartIso(),
    activo: true
  };

  try {
    await supabase.from('designer_goals_config').upsert(fallback);
  } catch {
    // ignorar si aún no existe la tabla
  }
  return fallback;
}

export async function updateDesignerGoalsConfig({
  meta_cantidad,
  periodo_dias,
  activo,
  reiniciar_periodo = false,
  updated_by = null
}) {
  const current = await getDesignerGoalsConfig();

  const nextMeta = Math.max(1, Math.min(500, parseInt(meta_cantidad ?? current.meta_cantidad, 10) || DEFAULT_META));
  const nextDias = Math.max(1, Math.min(365, parseInt(periodo_dias ?? current.periodo_dias, 10) || DEFAULT_PERIODO_DIAS));
  const nextActivo = typeof activo === 'boolean' ? activo : current.activo;
  const nextInicio = reiniciar_periodo ? new Date().toISOString() : current.periodo_inicio;

  const payload = {
    id: 1,
    meta_cantidad: nextMeta,
    periodo_dias: nextDias,
    periodo_inicio: nextInicio,
    activo: nextActivo,
    updated_at: new Date().toISOString(),
    updated_by
  };

  const { data, error } = await supabase
    .from('designer_goals_config')
    .upsert(payload)
    .select('*')
    .single();

  if (error) throw new Error(error.message);
  return data;
}

export async function computeDesignerGoalsProgress({ config = null, fromIso = null, toIso = null } = {}) {
  const cfg = config || (await getDesignerGoalsConfig());
  const startIso = fromIso || cfg.periodo_inicio || getMondayStartIso();
  const startMs = new Date(startIso).getTime();
  const endMs = toIso ? new Date(toIso).getTime() : startMs + (cfg.periodo_dias || DEFAULT_PERIODO_DIAS) * DAY_MS;
  const endIso = new Date(endMs).toISOString();

  // 1. Diseñadores activos (incluye Líder Creativo)
  const { data: designers, error: desErr } = await supabase
    .from('profiles')
    .select('id, nombre, email, telefono')
    .eq('activo', true)
    .in('rol', ['disenador', 'lider_creativo'])
    .order('nombre', { ascending: true });

  if (desErr) throw new Error(desErr.message);

  // 2. Versiones aprobadas dentro del periodo [startIso, endIso)
  const { data: approvedVersions, error: verErr } = await supabase
    .from('propuesta_versiones')
    .select('id, propuesta_id, subido_por, revisado_at')
    .eq('estado_revision', 'aprobado')
    .gte('revisado_at', startIso)
    .lt('revisado_at', endIso);

  if (verErr) throw new Error(verErr.message);

  const propuestaIds = [...new Set((approvedVersions || []).map((v) => v.propuesta_id).filter(Boolean))];
  const propuestaDesignerMap = new Map();

  if (propuestaIds.length > 0) {
    const { data: propsData } = await supabase
      .from('propuestas_diseno')
      .select('id, disenador_id')
      .in('id', propuestaIds);

    for (const p of propsData || []) {
      if (p.disenador_id) propuestaDesignerMap.set(p.id, p.disenador_id);
    }
  }

  // Deduplicar por propuesta_id por diseñador (1 propuesta aprobada = 1 punto hacia la meta)
  const approvedByDesigner = new Map();
  for (const v of approvedVersions || []) {
    const ownerId = propuestaDesignerMap.get(v.propuesta_id) || v.subido_por;
    if (!ownerId || !v.propuesta_id) continue;
    if (!approvedByDesigner.has(ownerId)) approvedByDesigner.set(ownerId, new Set());
    approvedByDesigner.get(ownerId).add(v.propuesta_id);
  }

  const meta = cfg.meta_cantidad || DEFAULT_META;
  const resumen = (designers || []).map((d) => {
    const aprobadas = approvedByDesigner.get(d.id)?.size || 0;
    const cumplio = aprobadas >= meta;
    const porcentaje = Math.min(100, Math.round((aprobadas / meta) * 100));
    return {
      id: d.id,
      nombre: d.nombre || d.email,
      email: d.email,
      aprobadas,
      meta,
      cumplio,
      porcentaje
    };
  });

  resumen.sort((a, b) => b.aprobadas - a.aprobadas || a.nombre.localeCompare(b.nombre));

  const diasRestantes = Math.max(0, Math.ceil((endMs - Date.now()) / DAY_MS));

  return {
    config: cfg,
    periodo_inicio: startIso,
    periodo_fin: endIso,
    dias_restantes: diasRestantes,
    resumen,
    cumplieron: resumen.filter((r) => r.cumplio),
    no_cumplieron: resumen.filter((r) => !r.cumplio)
  };
}

export async function getRecentGoalReports(limit = 5) {
  const { data, error } = await supabase
    .from('designer_goals_reports')
    .select('*')
    .order('periodo_fin', { ascending: false })
    .limit(limit);

  if (error) return [];
  return data || [];
}

function buildReportMessages(progress, isManual = false) {
  const { config, periodo_inicio, periodo_fin, resumen, cumplieron, no_cumplieron } = progress;
  const rango = `${formatDateVE(periodo_inicio)} al ${formatDateVE(periodo_fin)}`;
  const headerLabel = isManual ? 'Corte Parcial de Metas de Diseño' : 'Cierre de Meta de Diseñadores';

  if (resumen.length === 0) {
    return {
      pushTitle: `🏆 ${headerLabel}`,
      pushBody: `Meta: ${config.meta_cantidad} aprobadas (${rango}). Sin diseñadores activos registrados.`,
      waText: `🏆 *${headerLabel}*\n📅 *Periodo:* ${rango}\n🎯 *Meta:* ${config.meta_cantidad} propuestas aprobadas\n\nNo hay diseñadores activos registrados en este periodo.`
    };
  }

  const okLines =
    cumplieron.length > 0
      ? cumplieron.map((d) => `✅ *${d.nombre}:* ${d.aprobadas}/${d.meta} aprobadas`).join('\n')
      : '• Ninguno alcanzó la meta en este periodo.';

  const failLines =
    no_cumplieron.length > 0
      ? no_cumplieron.map((d) => `❌ *${d.nombre}:* ${d.aprobadas}/${d.meta} aprobadas`).join('\n')
      : '• ¡Todos cumplieron la meta!';

  const pushBody = `${cumplieron.length} cumplieron, ${no_cumplieron.length} no cumplieron (Meta: ${config.meta_cantidad} aprobadas · ${rango}).`;
  const waText = `🏆 *${headerLabel}*\n📅 *Periodo:* ${rango}\n🎯 *Meta:* ${config.meta_cantidad} propuestas aprobadas internamente\n\n*Cumplieron la meta (${cumplieron.length}):*\n${okLines}\n\n*No alcanzaron la meta (${no_cumplieron.length}):*\n${failLines}`;

  return {
    pushTitle: `🏆 ${headerLabel}`,
    pushBody,
    waText
  };
}

export async function dispatchDesignerGoalsReport({
  fromIso = null,
  toIso = null,
  isManual = false,
  saveHistory = true
} = {}) {
  const config = await getDesignerGoalsConfig();
  const progress = await computeDesignerGoalsProgress({ config, fromIso, toIso });

  if (saveHistory) {
    const { data: existing } = await supabase
      .from('designer_goals_reports')
      .select('id')
      .eq('periodo_inicio', progress.periodo_inicio)
      .eq('periodo_fin', progress.periodo_fin)
      .maybeSingle();

    if (existing && !isManual) {
      return { skipped: true, progress };
    }

    if (!existing) {
      await supabase.from('designer_goals_reports').insert([
        {
          periodo_inicio: progress.periodo_inicio,
          periodo_fin: progress.periodo_fin,
          meta_cantidad: config.meta_cantidad,
          resultados: progress.resumen
        }
      ]);
    }
  }

  const { pushTitle, pushBody, waText } = buildReportMessages(progress, isManual);

  // Enviar por Push + WhatsApp al Director Comercial (y Dirección General)
  await notifyRoles({
    roles: ['director_comercial', 'direccion_general'],
    pushTitle,
    pushBody,
    waText,
    data: { type: 'designer_goals_report' }
  });

  return { skipped: false, progress };
}

export async function checkAndRollDesignerGoalsPeriod() {
  if (isCheckingPeriod) return;
  isCheckingPeriod = true;

  try {
    const config = await getDesignerGoalsConfig();
    if (!config.activo) return;

    const startMs = new Date(config.periodo_inicio).getTime();
    const periodMs = (config.periodo_dias || DEFAULT_PERIODO_DIAS) * DAY_MS;
    const endMs = startMs + periodMs;
    const nowMs = Date.now();

    if (nowMs < endMs) return;

    const periodEndIso = new Date(endMs).toISOString();
    console.log(`[GOALS] Periodo finalizado (${formatDateVE(config.periodo_inicio)} -> ${formatDateVE(periodEndIso)}). Generando reporte...`);

    await dispatchDesignerGoalsReport({
      fromIso: config.periodo_inicio,
      toIso: periodEndIso,
      isManual: false,
      saveHistory: true
    });

    // Avanzar inicio al ciclo actual para evitar bucles si el servidor estuvo inactivo varios periodos
    let nextStartMs = endMs;
    while (nextStartMs + periodMs <= nowMs) {
      nextStartMs += periodMs;
    }

    await supabase
      .from('designer_goals_config')
      .update({
        periodo_inicio: new Date(nextStartMs).toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq('id', 1);

    console.log(`[GOALS] Nuevo periodo iniciado: ${new Date(nextStartMs).toISOString()}`);
  } catch (err) {
    console.error('[GOALS] Error verificando cierre de periodo:', err.message);
  } finally {
    isCheckingPeriod = false;
  }
}

export function startDesignerGoalsScheduler() {
  if (schedulerInterval) return;
  setTimeout(() => {
    checkAndRollDesignerGoalsPeriod();
  }, 15000);
  schedulerInterval = setInterval(checkAndRollDesignerGoalsPeriod, CHECK_INTERVAL_MS);
  console.log('[GOALS] Scheduler de metas de diseñadores activo (revisión cada 15 min).');
}
