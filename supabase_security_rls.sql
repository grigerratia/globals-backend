-- Blindaje RLS para tablas operativas y sesión de WhatsApp
-- Seguro de ejecutar una vez en Supabase -> SQL Editor
-- Nota: el backend en Render usa service_role y sigue teniendo acceso completo.

CREATE OR REPLACE FUNCTION public.is_active_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.activo = true
      AND p.rol IS DISTINCT FROM 'pendiente'
  );
$$;

-- 1. Sesión de WhatsApp: NUNCA accesible desde el navegador (solo service_role del backend)
ALTER TABLE IF EXISTS public.whatsapp_auth ENABLE ROW LEVEL SECURITY;

-- 2. Notificaciones y tokens Push: cada usuario solo ve/administra los suyos
ALTER TABLE IF EXISTS public.notificaciones ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "notificaciones_own_all" ON public.notificaciones;
CREATE POLICY "notificaciones_own_all"
  ON public.notificaciones FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

ALTER TABLE IF EXISTS public.fcm_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "fcm_tokens_own_all" ON public.fcm_tokens;
CREATE POLICY "fcm_tokens_own_all"
  ON public.fcm_tokens FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 3. Tablas operativas internas: solo usuarios autenticados y aprobados (no anónimos ni pendientes)
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'proyectos',
    'columnas',
    'comentarios',
    'propuestas_diseno',
    'propuesta_versiones',
    'propuesta_mensajes',
    'levantamientos',
    'audit_logs'
  ]
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
      EXECUTE format('DROP POLICY IF EXISTS "staff_authenticated_access" ON public.%I;', tbl);
      EXECUTE format(
        'CREATE POLICY "staff_authenticated_access" ON public.%I FOR ALL USING (public.is_active_staff()) WITH CHECK (public.is_active_staff());',
        tbl
      );
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
