import { supabase } from '../config/supabase.js';

export async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Token de autenticación requerido.' });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return res.status(401).json({ error: 'Token vacío.' });
    }

    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user) {
      return res.status(401).json({ error: 'Sesión inválida o expirada.' });
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id, email, nombre, telefono, rol, cargo, activo')
      .eq('id', authData.user.id)
      .single();

    if (profileError || !profile) {
      return res.status(403).json({ error: 'Perfil de usuario no encontrado.' });
    }

    if (!profile.activo || profile.rol === 'pendiente') {
      return res.status(403).json({ error: 'Tu cuenta está pendiente de aprobación o desactivada.' });
    }

    req.user = profile;
    return next();
  } catch (err) {
    console.error('[AUTH] Error validando sesión:', err.message);
    return res.status(500).json({ error: 'Error interno de autenticación.' });
  }
}

export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'No autenticado.' });
    }
    if (req.user.rol === 'master' || allowedRoles.includes(req.user.rol)) {
      return next();
    }
    return res.status(403).json({ error: 'No tienes permisos para realizar esta acción.' });
  };
}
