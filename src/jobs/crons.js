import cron from 'node-cron';
import { supabase } from '../config/supabase.js';
import { getProfilesByIds, notifyProfiles } from '../services/notifications.js';

const ROLES_PHASE_KEYWORDS = {
  disenador: ['diseño', 'diseno'],
  instalacion: ['instalación', 'instalacion', 'montaje'],
  fabricacion: ['fabricación', 'fabricacion', 'producción'],
  logistica: ['logística', 'logistica', 'material'],
  director_comercial: ['levantamiento'],
  gerente_operaciones: ['levantamiento', 'diseño', 'material', 'fabricación', 'instalación'],
  asistente_operaciones: ['levantamiento', 'diseño', 'material', 'fabricación', 'instalación']
};

export function startCronJobs() {
  // 8:00 AM - Resumen diario de proyectos por persona
  cron.schedule('15 8 * * *', async () => {
    console.log('[CRON 8:15AM] Ejecutando resumen diario...');
    const { data: proyectos, error } = await supabase
      .from('proyectos')
      .select('*')
      .not('estado', 'in', '("Entregado y Cerrado","Entregado y cerrado","Archivado","Cancelado","Cancelado_Oculto")');

    if (error || !proyectos?.length) return;

    const hoyNorm = new Date();
    hoyNorm.setHours(0, 0, 0, 0);

    const allUserIds = new Set();
    for (const pry of proyectos) {
      for (const enc of pry.encargados || []) {
        const uid = enc.user_id || enc.id;
        if (uid) allUserIds.add(uid);
      }
    }

    const profiles = await getProfilesByIds([...allUserIds]);

    for (const profile of profiles) {
      const activos = [];
      const retrasados = [];
      const atencion = [];
      const keywords = ROLES_PHASE_KEYWORDS[profile.rol] || [];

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

      if (retrasados.length || atencion.length || activos.length) {
        let resumen = `¡Buenos días, ${profile.nombre}! ☀️\nAquí tienes el resumen de tus proyectos:\n\n`;
        if (retrasados.length) resumen += `❌ *RETRASADOS*:\n- ${retrasados.join('\n- ')}\n\n`;
        if (atencion.length) resumen += `⚡ *REQUIEREN TU ATENCIÓN HOY*:\n- ${atencion.join('\n- ')}\n\n`;
        if (activos.length) resumen += `✅ *OTROS ACTIVOS*:\n- ${activos.join('\n- ')}\n\n`;
        resumen += '¡Que tengas un excelente día!';

        await notifyProfiles({
          profiles: [profile],
          pushTitle: 'Tu Resumen Diario 📋',
          pushBody: resumen,
          waText: resumen
        });
      }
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
        const profiles = await getProfilesByIds(userIds);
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
}