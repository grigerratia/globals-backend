import { Router } from 'express';
import os from 'node:os';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  getWhatsAppStatus,
  disconnectWhatsApp,
  reconnectWhatsApp,
  isWhatsAppConnected,
  sendWhatsAppMessage
} from '../services/whatsapp.js';
import { getBotDiagnostics } from '../bot/whatsappBot.js';
import { getRealtimeHealth } from '../realtime/listeners.js';
import { getSystemConfig } from '../services/systemConfig.js';
import { toWhatsAppJid } from '../utils/phone.js';
import {
  computeDesignerGoalsProgress,
  updateDesignerGoalsConfig,
  dispatchDesignerGoalsReport,
  getRecentGoalReports
} from '../services/designerGoals.js';

const router = Router();

router.get('/health', (_req, res) => {
  res.json({ ok: true });
});

router.get('/api/ping', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

router.get('/api/seasonal-theme', async (_req, res) => {
  try {
    const cfg = await getSystemConfig();
    return res.json({ seasonalTheme: cfg.seasonal_theme });
  } catch {
    return res.json({
      seasonalTheme: {
        mode: 'none',
        message: '',
        effect: false,
        bg_style: 'gradient',
        color_1: '#B91C1C',
        color_2: '#15803D',
        custom_color: '#B91C1C',
        custom_emoji: ''
      }
    });
  }
});

router.get('/api/ui-preferences', requireAuth, async (req, res) => {
  try {
    const cfg = await getSystemConfig();
    const userOverride = cfg.ui_font_sizes_by_user?.[req.user.id];
    const fontSizePx = userOverride || cfg.ui_font_size_default || 16;
    return res.json({ fontSizePx, seasonalTheme: cfg.seasonal_theme });
  } catch {
    return res.json({
      fontSizePx: 16,
      seasonalTheme: {
        mode: 'none',
        message: '',
        effect: false,
        bg_style: 'gradient',
        color_1: '#B91C1C',
        color_2: '#15803D',
        custom_color: '#B91C1C',
        custom_emoji: ''
      }
    });
  }
});

router.get('/api/metrics', requireAuth, requireRole('direccion_general'), (_req, res) => {
  const used = process.memoryUsage();
  res.json({
    rss_mb: Math.round((used.rss / 1024 / 1024) * 100) / 100,
    heap_total_mb: Math.round((used.heapTotal / 1024 / 1024) * 100) / 100,
    heap_used_mb: Math.round((used.heapUsed / 1024 / 1024) * 100) / 100,
    sistema_libre_mb: Math.round(os.freemem() / 1024 / 1024),
    sistema_total_mb: Math.round(os.totalmem() / 1024 / 1024)
  });
});

// Ver estado y QR: Dirección General, Gerente Comercial y Gerente de Operaciones (Master siempre pasa)
router.get(
  '/api/whatsapp/status',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones'),
  (_req, res) => {
    res.json({
      ...getWhatsAppStatus(),
      bot: getBotDiagnostics(),
      realtime: getRealtimeHealth()
    });
  }
);

// Desconectar WhatsApp: Dirección General, Gerente Comercial y Gerente de Operaciones (Master siempre pasa)
router.post(
  '/api/whatsapp/disconnect',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones'),
  async (_req, res) => {
    try {
      const status = await disconnectWhatsApp({ clearSession: true });
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Reconectar / Generar nuevo QR: Dirección General, Gerente Comercial y Gerente de Operaciones (Master siempre pasa)
router.post(
  '/api/whatsapp/connect',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones'),
  async (req, res) => {
    try {
      const clearSession = Boolean(req.body?.clearSession);
      const status = await reconnectWhatsApp({ clearSession });
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Prueba de envío directo al teléfono del usuario autenticado (o un teléfono indicado)
router.post(
  '/api/whatsapp/test',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones'),
  async (req, res) => {
    try {
      if (!isWhatsAppConnected()) {
        return res.status(400).json({ error: 'WhatsApp no está conectado actualmente.' });
      }
      const rawPhone = req.body?.telefono || req.user?.telefono;
      const jid = toWhatsAppJid(rawPhone);
      if (!jid) {
        return res.status(400).json({
          error: 'Tu perfil no tiene un teléfono válido cargado. Agrégalo en Admin/RRHH o escribe uno.'
        });
      }
      await sendWhatsAppMessage(jid, {
        text: `✅ Prueba de notificaciones de Global's CRM exitosa para ${req.user?.nombre || 'usuario'}.`
      });
      res.json({ ok: true, jid });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);


// Metas y premios de diseñadores: consultar progreso e historial
router.get(
  '/api/goals/designers',
  requireAuth,
  requireRole('direccion_general', 'director_comercial', 'gerente_operaciones', 'asistente_operaciones', 'admin_rrhh', 'disenador', 'lider_creativo'),
  async (req, res) => {
    try {
      const isAdmin = ['master', 'direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh'].includes(
        req.user?.rol
      );
      const canSeeAllGoals = isAdmin || ['asistente_operaciones', 'lider_creativo'].includes(req.user?.rol);
      const [progress, historial] = await Promise.all([
        computeDesignerGoalsProgress(),
        isAdmin ? getRecentGoalReports(5) : Promise.resolve([])
      ]);
      const resumen = canSeeAllGoals
        ? progress.resumen
        : (progress.resumen || []).filter((r) => String(r.id) === String(req.user?.id));
      res.json({ ...progress, resumen, historial });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Editar configuración de meta (cantidad, días, activo o reiniciar ciclo)
router.put(
  '/api/goals/designers/config',
  requireAuth,
  requireRole('direccion_general', 'director_comercial'),
  async (req, res) => {
    try {
      const { meta_cantidad, periodo_dias, activo, reiniciar_periodo } = req.body || {};
      const config = await updateDesignerGoalsConfig({
        meta_cantidad,
        periodo_dias,
        activo,
        reiniciar_periodo: Boolean(reiniciar_periodo),
        updated_by: req.user?.id || null
      });
      const progress = await computeDesignerGoalsProgress({ config });
      res.json({ ok: true, ...progress });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Enviar reporte parcial / prueba inmediata por Push + WhatsApp al Gerente Comercial
router.post(
  '/api/goals/designers/send-report',
  requireAuth,
  requireRole('direccion_general', 'director_comercial'),
  async (_req, res) => {
    try {
      const result = await dispatchDesignerGoalsReport({ isManual: true, saveHistory: false });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

export default router;
