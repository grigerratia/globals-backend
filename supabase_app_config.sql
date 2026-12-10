-- Configuración dinámica del sistema (editable únicamente por Masterusuario)
-- Ejecutar una vez en Supabase -> SQL Editor

CREATE TABLE IF NOT EXISTS public.app_config (
  id text PRIMARY KEY,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_config_master_all" ON public.app_config;
CREATE POLICY "app_config_master_all"
  ON public.app_config FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid() AND p.rol = 'master'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid() AND p.rol = 'master'
    )
  );

NOTIFY pgrst, 'reload schema';
