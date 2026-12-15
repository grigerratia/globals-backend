import { Router } from 'express';
import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { normalizePhoneVE } from '../utils/phone.js';
import { notifyRoles } from '../services/notifications.js';
import { isWhatsAppConnected } from '../services/whatsapp.js';
import {
  getSystemConfig,
  updateSystemConfig,
  testConfiguredAiModels,
  discoverActiveAiModels
} from '../services/systemConfig.js';

const router = Router();

const ROLE_CARGOS = {
  master: 'Masterusuario',
  director_comercial: 'Director Comercial',
  gerente_operaciones: 'Gerente de Operaciones',
  asistente_operaciones: 'Asistente del Gerente de Operaciones',
  admin_rrhh: 'Líder Administrativo y RRHH',
  asistente_administrativo: 'Asistente Administrativo',
  lider_creativo: 'Líder Creativo',
  disenador: 'Diseñador',
  logistica: 'Coordinador Logístico',
  especialista_produccion: 'Especialista de Producción',
  especialista_impresion: 'Especialista de Impresión',
  sistema: 'Sistema',
  eventual: 'Eventual',
  // Legacy compatibles para usuarios ya existentes
  direccion_general: 'Dirección General',
  ventas: 'Ventas',
  fabricacion: 'Fabricación',
  instalacion: 'Instalación',
  pendiente: 'Pendiente de Aprobación'
};

router.get(
  '/users',
  requireAuth,
  requireRole('direccion_general', 'admin_rrhh', 'director_comercial', 'gerente_operaciones'),
  async (req, res) => {
    try {
      let query = supabase
        .from('profiles')
        .select('id, email, nombre, telefono, rol, cargo, activo, created_at')
        .order('activo', { ascending: true })
        .order('nombre', { ascending: true });

      if (req.user.rol !== 'master') {
        query = query.neq('rol', 'master');
      }

      const { data, error } = await query;
      if (error) throw error;
      res.json({ users: data || [] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.post(
  '/users',
  requireAuth,
  requireRole('direccion_general', 'admin_rrhh'),
  async (req, res) => {
    try {
      const { email, password, nombre, telefono, rol } = req.body;
      if (!email || !password || !nombre || !rol) {
        return res.status(400).json({ error: 'email, password, nombre y rol son obligatorios.' });
      }
      if (!ROLE_CARGOS[rol]) {
        return res.status(400).json({ error: 'Rol no válido.' });
      }
      if (rol === 'master' && req.user.rol !== 'master') {
        return res.status(403).json({ error: 'Solo Masterusuario puede asignar el rol master.' });
      }

      const telNorm = normalizePhoneVE(telefono);

      const { data: created, error: createErr } = await supabase.auth.admin.createUser({
        email: email.trim().toLowerCase(),
        password,
        email_confirm: true,
        user_metadata: { nombre: nombre.trim(), telefono: telNorm }
      });

      if (createErr) throw createErr;

      const userId = created.user.id;
      const cargo = ROLE_CARGOS[rol];

      const { data: profile, error: profErr } = await supabase
        .from('profiles')
        .upsert({
          id: userId,
          email: email.trim().toLowerCase(),
          nombre: nombre.trim(),
          telefono: telNorm,
          rol,
          cargo,
          activo: rol !== 'pendiente'
        })
        .select()
        .single();

      if (profErr) {
        // Si falla el perfil (por ejemplo, una restricción de BD), revertir el usuario Auth para no dejar huérfanos
        await supabase.auth.admin.deleteUser(userId).catch(() => {});
        if (profErr.code === '23514' || /profiles_rol_check/i.test(profErr.message || '')) {
          throw new Error('Falta ejecutar supabase_roles_update.sql en Supabase para habilitar los nuevos roles.');
        }
        throw profErr;
      }

      await notifyRoles({
        roles: ['admin_rrhh', 'direccion_general', 'master'],
        excludeUserId: req.user.id,
        pushTitle: '👤 Nuevo Usuario Registrado',
        pushBody: `${profile.nombre} fue dado de alta como ${cargo}.`,
        waText: `👤 *Nuevo Usuario en el Sistema*\n*Nombre:* ${profile.nombre}\n*Cargo:* ${cargo}\n*Email:* ${profile.email}`
      });

      res.status(201).json({ ok: true, user: profile });
    } catch (err) {
      console.error('[ADMIN CREATE USER] Error:', err.message);
      res.status(400).json({ error: err.message });
    }
  }
);

router.patch(
  '/users/:id',
  requireAuth,
  requireRole('direccion_general', 'admin_rrhh'),
  async (req, res) => {
    try {
      const targetId = req.params.id;
      const { nombre, telefono, rol, activo } = req.body;

      const { data: target, error: targetErr } = await supabase
        .from('profiles')
        .select('id, rol')
        .eq('id', targetId)
        .single();

      if (targetErr || !target) {
        return res.status(404).json({ error: 'Usuario no encontrado.' });
      }
      if (target.rol === 'master' && req.user.rol !== 'master') {
        return res.status(403).json({ error: 'No puedes modificar a un Masterusuario.' });
      }
      if (rol === 'master' && req.user.rol !== 'master') {
        return res.status(403).json({ error: 'No puedes promover usuarios a Masterusuario.' });
      }
      if (targetId === req.user.id && activo === false) {
        return res.status(400).json({ error: 'No puedes desactivar tu propia cuenta.' });
      }

      const updates = { updated_at: new Date().toISOString() };
      if (nombre !== undefined) updates.nombre = String(nombre).trim();
      if (telefono !== undefined) updates.telefono = normalizePhoneVE(telefono);
      if (rol !== undefined) {
        if (!ROLE_CARGOS[rol]) return res.status(400).json({ error: 'Rol no válido.' });
        updates.rol = rol;
        updates.cargo = ROLE_CARGOS[rol];
      }
      if (activo !== undefined) updates.activo = Boolean(activo);

      const { data: updated, error: updErr } = await supabase
        .from('profiles')
        .update(updates)
        .eq('id', targetId)
        .select()
        .single();

      if (updErr) {
        if (updErr.code === '23514' || /profiles_rol_check/i.test(updErr.message || '')) {
          throw new Error('Falta ejecutar supabase_roles_update.sql en Supabase para habilitar los nuevos roles.');
        }
        throw updErr;
      }
      res.json({ ok: true, user: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }
);

router.delete(
  '/users/:id',
  requireAuth,
  requireRole('direccion_general', 'admin_rrhh'),
  async (req, res) => {
    try {
      const targetId = req.params.id;
      if (targetId === req.user.id) {
        return res.status(400).json({ error: 'No puedes eliminar tu propia cuenta.' });
      }

      const { data: target } = await supabase
        .from('profiles')
        .select('id, nombre, email, rol, cargo')
        .eq('id', targetId)
        .single();

      if (!target) {
        return res.status(404).json({ error: 'Usuario no encontrado.' });
      }
      if (target.rol === 'master' && req.user.rol !== 'master') {
        return res.status(403).json({ error: 'No tienes permisos para eliminar este usuario.' });
      }

      // 1. Limpiar sesiones push y notificaciones personales
      await supabase.from('fcm_tokens').delete().eq('user_id', targetId);
      await supabase.from('notificaciones').delete().eq('user_id', targetId);

      // 2. Desvincular sin perder historial ni trabajos de la empresa
      await supabase
        .from('propuestas_diseno')
        .update({ disenador_id: null, estado: 'por_asignar' })
        .eq('disenador_id', targetId)
        .in('estado', ['en_diseno', 'cambios_solicitados']);

      await supabase.from('propuestas_diseno').update({ disenador_id: null }).eq('disenador_id', targetId);
      await supabase.from('propuestas_diseno').update({ creado_por: null }).eq('creado_por', targetId);
      await supabase.from('propuestas_diseno').update({ aprobado_por: null }).eq('aprobado_por', targetId);
      await supabase.from('propuesta_versiones').update({ subido_por: null }).eq('subido_por', targetId);
      await supabase.from('propuesta_versiones').update({ revisado_por: null }).eq('revisado_por', targetId);
      await supabase.from('propuesta_mensajes').update({ usuario_id: null }).eq('usuario_id', targetId);
      await supabase.from('levantamientos').update({ responsable_id: null }).eq('responsable_id', targetId);
      await supabase.from('levantamientos').update({ creado_por: null }).eq('creado_por', targetId);
      await supabase.from('designer_goals_config').update({ updated_by: null }).eq('updated_by', targetId);

      // Tablas opcionales o recientes: desvincular sin fallar si alguna no existe aún
      await Promise.allSettled([
        supabase.from('pendientes').update({ responsable_id: null }).eq('responsable_id', targetId),
        supabase.from('pendientes').delete().eq('user_id', targetId),
        supabase.from('compras_generales').update({ creado_por: null }).eq('creado_por', targetId),
        supabase.from('leads').update({ creado_por: null }).eq('creado_por', targetId),
        supabase.from('app_config').update({ updated_by: null }).eq('updated_by', targetId)
      ]);

      const { error: auditNullErr } = await supabase
        .from('audit_logs')
        .update({ usuario_id: null })
        .eq('usuario_id', targetId);

      if (auditNullErr) {
        await supabase.from('audit_logs').delete().eq('usuario_id', targetId);
      }

      // 3. Eliminar cuenta de autenticación (y perfil en cascada)
      const { error } = await supabase.auth.admin.deleteUser(targetId);
      if (error) throw error;

      await notifyRoles({
        roles: ['admin_rrhh', 'direccion_general', 'master'],
        excludeUserId: req.user.id,
        pushTitle: '🗑️ Usuario Eliminado',
        pushBody: `${target.nombre} (${target.cargo}) fue eliminado del sistema.`,
        waText: `🗑️ *Usuario Eliminado*\n*Usuario:* ${target.nombre}\n*Cargo:* ${target.cargo}\n*Email:* ${target.email}`
      });

      res.json({ ok: true, message: 'Usuario eliminado con éxito.' });
    } catch (err) {
      console.error('[ADMIN DELETE USER] Error:', err.message);
      res.status(500).json({ error: err.message });
    }
  }
);

router.get('/system-config', requireAuth, async (req, res) => {
  if (req.user.rol !== 'master') {
    return res.status(403).json({ error: 'Solo Masterusuario puede gestionar la configuración del sistema.' });
  }
  try {
    const config = await getSystemConfig({ forceRefresh: true });
    const services = {
      geminiKeys: env.geminiKeys.length,
      cohere: Boolean(env.cohereApiKey),
      groq: Boolean(env.groqApiKey),
      cloudinary: Boolean(env.cloudinaryCloudName && env.cloudinaryApiKey && env.cloudinaryApiSecret),
      firebasePush: Boolean(env.firebaseServiceAccount),
      whatsapp: isWhatsAppConnected()
    };
    return res.json({ config, services });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.put('/system-config', requireAuth, async (req, res) => {
  if (req.user.rol !== 'master') {
    return res.status(403).json({ error: 'Solo Masterusuario puede modificar la configuración del sistema.' });
  }
  try {
    const config = await updateSystemConfig(req.body || {}, req.user.id);
    return res.json({ ok: true, config });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/system-config/test-ai', requireAuth, async (req, res) => {
  if (req.user.rol !== 'master') {
    return res.status(403).json({ error: 'Solo Masterusuario puede probar los modelos.' });
  }
  try {
    const results = await testConfiguredAiModels(req.body || null);
    return res.json({ ok: true, results });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/system-config/discover-ai', requireAuth, async (req, res) => {
  if (req.user.rol !== 'master') {
    return res.status(403).json({ error: 'Solo Masterusuario puede consultar modelos activos.' });
  }
  try {
    const providers = await discoverActiveAiModels();
    return res.json({ ok: true, providers });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
