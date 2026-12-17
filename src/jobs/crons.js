import cron from 'node-cron';
import { supabase } from '../config/supabase.js';
import { getProfilesByIds, notifyProfiles } from '../services/notifications.js';

const ROLES_PHASE_KEYWORDS = {
  disenador: ['diseño', 'diseno'],
  lider_creativo: ['diseño', 'diseno'],
  especialista_produccion: ['fabricación', 'fabricacion', 'producción', 'instalación', 'instalacion', 'montaje'],
  especialista_impresion: ['impresión', 'impresion', 'producción', 'fabricación'],
  instalacion: ['instalación', 'instalacion', 'montaje'],
  fabricacion: ['fabricación', 'fabricacion', 'producción'],
  logistica: ['logística', 'logistica', 'material'],
  director_comercial: ['levantamiento'],
  gerente_operaciones: ['levantamiento', 'diseño', 'material', 'fabricación', 'instalación'],
  asistente_operaciones: ['levantamiento', 'diseño', 'material', 'fabricación', 'instalación']
};

export function startCronJobs() {
  // 8:15 AM - Resumen diario unificado por persona: Proyectos + Diseños + Pendientes (Push + WhatsApp)
  cron.schedule('15 8 * * *', async () => {
    console.log('[CRON 8:15AM] Ejecutando resumen diario (proyectos + diseños + pendientes)...');
    try {
      const [proyRes, propRes, pendRes, levRes] = await Promise.all([
        supabase
          .from('proyectos')
          .select('*')
          .not('estado', 'in', '("Entregado y Cerrado","Entregado y cerrado","Archivado","Cancelado","Cancelado_Oculto")'),
        supabase
          .from('propuestas_diseno')
          .select('id, titulo, cliente_empresa, disenador_id, prioridad, fecha_limite, estado')
          .in('estado', ['en_diseno', 'cambios_solicitados'])
          .not('disenador_id', 'is', null),
        supabase
          .from('pendientes')
          .select('id, user_id, responsable_id, titulo, fecha_limite')
          .eq('completado', false)
          .order('fecha_limite', { ascending: true, nullsFirst: false }),
        supabase
          .from('levantamientos')
          .select('*')
          .eq('estado', 'pendiente')
          .not('responsable_id', 'is', null)
      ]);

      const proyectos = proyRes.error ? [] : proyRes.data || [];
      const propuestas = propRes.error ? [] : propRes.data || [];
      const pendientes = pendRes.error ? [] : pendRes.data || [];
      const levantamientosPend = (levRes.error ? [] : levRes.data || []).filter((lv) => {
        const hasMedidas = Boolean(String(lv.medidas || '').trim());
        const hasFotos = Array.isArray(lv.fotos) && lv.fotos.length > 0;
        return !hasMedidas && !hasFotos;
      });

      if (pendRes.error) {
        console.warn('[CRON 8:15AM] No se pudieron leer pendientes:', pendRes.error.message);
      }
      if (propRes.error) {
        console.warn('[CRON 8:15AM] No se pudieron leer propuestas de diseño:', propRes.error.message);
      }

      if (!proyectos.length && !propuestas.length && !pendientes.length && !levantamientosPend.length) return;

      const hoyNorm = new Date();
      hoyNorm.setHours(0, 0, 0, 0);
      const now = Date.now();
      const SOON_MS = 48 * 60 * 60 * 1000;

      const formatLimit = (iso) => {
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
      };

      const formatLimitWithTime = (iso) => {
        if (!iso) return '';
        try {
          const d = new Date(iso);
          const dateStr = d.toLocaleDateString('es-VE', {
            day: '2-digit',
            month: 'short',
            timeZone: 'America/Caracas'
          });
          const timeStr = d.toLocaleTimeString('es-VE', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
            timeZone: 'America/Caracas'
          });
          return `${dateStr} ${timeStr}`;
        } catch {
          return '';
        }
      };

      const allUserIds = new Set();
      for (const pry of proyectos) {
        for (const enc of pry.encargados || []) {
          const uid = enc.user_id || enc.id;
          if (uid) allUserIds.add(uid);
        }
      }

      const propuestasByDesigner = new Map();
      for (const pr of propuestas) {
        if (!pr.disenador_id) continue;
        allUserIds.add(pr.disenador_id);
        if (!propuestasByDesigner.has(pr.disenador_id)) propuestasByDesigner.set(pr.disenador_id, []);
        propuestasByDesigner.get(pr.disenador_id).push(pr);
      }

      const pendientesByUser = new Map();
      for (const t of pendientes) {
        const targetId = t.responsable_id || t.user_id;
        if (!targetId) continue;
        allUserIds.add(targetId);
        if (!pendientesByUser.has(targetId)) pendientesByUser.set(targetId, []);
        pendientesByUser.get(targetId).push(t);
      }

      const levsByUser = new Map();
      for (const lv of levantamientosPend) {
        if (!lv.responsable_id) continue;
        allUserIds.add(lv.responsable_id);
        if (!levsByUser.has(lv.responsable_id)) levsByUser.set(lv.responsable_id, []);
        levsByUser.get(lv.responsable_id).push(lv);
      }

      if (allUserIds.size === 0) return;

      const profiles = await getProfilesByIds([...allUserIds]);

      for (const profile of profiles) {
        const activos = [];
        const retrasados = [];
        const atencion = [];
        const keywords = ROLES_PHASE_KEYWORDS[profile.rol] || [];

        const isMasterProfile = profile.rol === 'master';
        if (isMasterProfile) {
          for (const pry of proyectos) {
            const assigned = (pry.encargados || []).some(e => (e.user_id || e.id) === profile.id);
            if (!assigned) continue;

            const est = (pry.estado || '').toLowerCase();
            const requiereAtencion = keywords.some(kw => est.includes(kw));

            let retrasado = false;
            if (pry.fecha_entrega) {
              const d = new Date(pry.fecha_entrega);
              d.setHours(0, 0, 0, 0);
              if (d < hoyNorm) retrasado = true;
            }

            if (retrasado) retrasados.push(pry.titulo);
            else if (requiereAtencion) atencion.push(pry.titulo);
            else activos.push(pry.titulo);
          }
        }

        const userPropuestas = propuestasByDesigner.get(profile.id) || [];
        const disenosUrgentes = [];
        const disenosNormales = [];
        for (const pr of userPropuestas) {
          const base = `${pr.cliente_empresa} — ${pr.titulo}`;
          if (pr.prioridad === 'urgente') {
            disenosUrgentes.push(`${base} (debe hacerse con carácter de urgencia)`);
          } else {
            const lim = formatLimitWithTime(pr.fecha_limite);
            disenosNormales.push(lim ? `${base} (límite: ${lim})` : base);
          }
        }

        const userPendientes = pendientesByUser.get(profile.id) || [];
        const pendVencidos = [];
        const pendPronto = [];
        const pendNormales = [];

        for (const t of userPendientes) {
          if (t.fecha_limite) {
            const diff = new Date(t.fecha_limite).getTime() - now;
            const dateTxt = formatLimit(t.fecha_limite);
            const label = dateTxt ? `${t.titulo} (${dateTxt})` : t.titulo;
            if (diff < 0) pendVencidos.push(label);
            else if (diff <= SOON_MS) pendPronto.push(label);
            else pendNormales.push(label);
          } else {
            pendNormales.push(t.titulo);
          }
        }

        const userLevs = levsByUser.get(profile.id) || [];
        const levsPorLlenar = userLevs.map((lv) => {
          const base = lv.tipo_trabajo ? `${lv.cliente_empresa} — ${lv.tipo_trabajo}` : lv.cliente_empresa;
          if (!lv.fecha_limite) return base;
          const limTxt = formatLimit(lv.fecha_limite);
          const overdue = new Date(lv.fecha_limite).getTime() < now;
          return `${base} (${overdue ? 'Vencido · ' : 'límite: '}${limTxt})`;
        });

        const hasProyectos = retrasados.length > 0 || atencion.length > 0 || activos.length > 0;
        const hasDisenos = userPropuestas.length > 0;
        const hasPendientes = userPendientes.length > 0;
        const hasLevs = levsPorLlenar.length > 0;
        if (!hasProyectos && !hasDisenos && !hasPendientes && !hasLevs) continue;

        const sections = [];
        if (disenosUrgentes.length) sections.push(`🚨 *DISEÑOS CON CARÁCTER DE URGENCIA*:\n- ${disenosUrgentes.join('\n- ')}`);
        if (disenosNormales.length) sections.push(`🎨 *DISEÑOS PENDIENTES*:\n- ${disenosNormales.join('\n- ')}`);

        if (levsPorLlenar.length) sections.push(`📋 *LEVANTAMIENTOS POR LLENAR*:\n- ${levsPorLlenar.join('\n- ')}`);

        if (retrasados.length) sections.push(`❌ *PROYECTOS RETRASADOS*:\n- ${retrasados.join('\n- ')}`);
        if (atencion.length) sections.push(`⚡ *PROYECTOS QUE REQUIEREN TU ATENCIÓN HOY*:\n- ${atencion.join('\n- ')}`);
        if (activos.length) sections.push(`✅ *OTROS PROYECTOS ACTIVOS*:\n- ${activos.join('\n- ')}`);

        if (pendVencidos.length) sections.push(`🔴 *PENDIENTES VENCIDOS*:\n- ${pendVencidos.join('\n- ')}`);
        if (pendPronto.length) sections.push(`🟡 *PENDIENTES POR VENCER*:\n- ${pendPronto.join('\n- ')}`);
        if (pendNormales.length) sections.push(`📌 *PENDIENTES*:\n- ${pendNormales.join('\n- ')}`);

        const partsIntro = [];
        if (hasDisenos) partsIntro.push('diseños');
        if (hasLevs) partsIntro.push('levantamientos');
        if (hasProyectos) partsIntro.push('proyectos');
        if (hasPendientes) partsIntro.push('pendientes');
        const intro = `Aquí tienes tu resumen de ${partsIntro.join(', ')} para hoy:`;

        const resumen = `¡Buenos días, ${profile.nombre}! ☀️\n${intro}\n\n${sections.join('\n\n')}\n\n¡Que tengas un excelente día!`;

        await notifyProfiles({
          profiles: [profile],
          pushTitle: disenosUrgentes.length > 0 ? '🚨 Tu Resumen Diario (Diseño Urgente)' : 'Tu Resumen Diario 📋',
          pushBody: resumen,
          waText: resumen,
          data: { type: hasDisenos && !hasProyectos ? 'propuestas' : hasPendientes && !hasProyectos ? 'pendientes' : 'resumen_diario' }
        });
      }
    } catch (err) {
      console.error('[CRON 8:15AM] Error en resumen diario:', err.message);
    }
  }, { timezone: 'America/Caracas' });

  // 9:00 AM - Alertas de proyectos estancados
  cron.schedule('0 9 * * *', async () => {
    console.log('[CRON 9AM] Verificando proyectos estancados...');
    const { data: proyectos, error } = await supabase
      .from('proyectos')
      .select('*')
      .not('estado', 'in', '("Entregado y Cerrado","Entregado y cerrado","Archivado","Cancelado","Cancelado_Oculto")');

    if (error || !proyectos?.length) return;

    const hoyNorm = new Date();
    hoyNorm.setHours(0, 0, 0, 0);

    for (const pry of proyectos) {
      if (pry.estado?.toLowerCase().includes('pausa')) continue;
      const userIds = (pry.encargados || []).map(e => e.user_id || e.id).filter(Boolean);
      if (userIds.length === 0) continue;

      let diasTotales = 2;
      const match = pry.notas?.match(/\[DÍAS ESTIMADOS FASE ACTUAL:\s*(\d+)\]/i);
      if (match) diasTotales = parseInt(match[1], 10);

      const fechaUltima = new Date(pry.fecha_ultima_actualizacion || pry.fecha_creacion);
      fechaUltima.setHours(0, 0, 0, 0);
      const deadline = new Date(fechaUltima);
      deadline.setDate(deadline.getDate() + diasTotales);

      const diff = Math.round((deadline - hoyNorm) / (1000 * 60 * 60 * 24));
      let msj = '';
      if (diff === 1) {
        msj = `⚠️ *ALERTA DE FASE*\nMañana vence el plazo de "${pry.estado}" en "${pry.titulo}".`;
      } else if (diff <= 0) {
        const atraso = Math.abs(diff);
        msj = `⏳ *PROYECTO ESTANCADO*\n"${pry.titulo}" en "${pry.estado}" (${atraso === 0 ? 'vence hoy' : `${atraso} día(s) de atraso`}).`;
      }

      if (msj) {
        const profiles = (await getProfilesByIds(userIds)).filter((p) => p.rol === 'master');
        if (profiles.length === 0) continue;
        await notifyProfiles({
          profiles,
          pushTitle: diff === 1 ? '⚠️ Alerta de Fase' : '⏳ Proyecto Estancado',
          pushBody: msj,
          waText: msj
        });
      }
    }
  }, { timezone: 'America/Caracas' });

  // 9:30 AM - Alertas de encargos de diseño por vencer o vencidos
  cron.schedule('30 9 * * *', async () => {
    console.log('[CRON 9:30AM] Verificando entregas de diseño...');
    const { data: propuestas } = await supabase
      .from('propuestas_diseno')
      .select('id, titulo, cliente_empresa, disenador_id, fecha_limite, estado')
      .in('estado', ['en_diseno', 'cambios_solicitados'])
      .not('fecha_limite', 'is', null);

    if (!propuestas?.length) return;

    const now = Date.now();
    for (const prop of propuestas) {
      if (!prop.disenador_id) continue;
      const hoursLeft = (new Date(prop.fecha_limite).getTime() - now) / (1000 * 60 * 60);

      if (hoursLeft <= 24) {
        const vencido = hoursLeft <= 0;
        const msg = vencido
          ? `⏰ *DISEÑO VENCIDO*\nLa propuesta "${prop.titulo}" (${prop.cliente_empresa}) superó su fecha límite.`
          : `🎨 *RECORDATORIO DE ENTREGA*\nLa propuesta "${prop.titulo}" (${prop.cliente_empresa}) vence en menos de 24 horas.`;

        const profiles = await getProfilesByIds([prop.disenador_id]);
        await notifyProfiles({
          profiles,
          pushTitle: vencido ? '⏰ Propuesta Vencida' : '🎨 Entrega Próxima',
          pushBody: msg,
          waText: msg
        });
      }
    }
  }, { timezone: 'America/Caracas' });

  // Domingos 3:00 AM - Limpieza automática para mantener Supabase liviano (notificaciones > 90d, audit_logs > 180d)
  cron.schedule('0 3 * * 0', async () => {
    console.log('[CRON 3:00AM DOM] Ejecutando limpieza de mantenimiento en Supabase...');
    try {
      const cutoffNotifs = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
      const cutoffAudit = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();

      const [notifRes, auditRes] = await Promise.all([
        supabase.from('notificaciones').delete().lt('created_at', cutoffNotifs),
        supabase.from('audit_logs').delete().lt('created_at', cutoffAudit)
      ]);

      if (notifRes.error) console.warn('[MANTENIMIENTO] Error limpiando notificaciones:', notifRes.error.message);
      if (auditRes.error) console.warn('[MANTENIMIENTO] Error limpiando audit_logs:', auditRes.error.message);
      console.log('[MANTENIMIENTO] Limpieza semanal completada.');
    } catch (err) {
      console.error('[MANTENIMIENTO] Error:', err.message);
    }
  }, { timezone: 'America/Caracas' });
}