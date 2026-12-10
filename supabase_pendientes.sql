-- Módulo Pendientes (tareas personales por usuario)
-- Ejecutar una vez en Supabase -> SQL Editor

CREATE TABLE IF NOT EXISTS public.pendientes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  titulo text NOT NULL,
  descripcion text DEFAULT '',
  fecha_limite timestamptz,
  completado boolean NOT NULL DEFAULT false,
  completado_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pendientes_user_estado_fecha
  ON public.pendientes (user_id, completado, fecha_limite);

ALTER TABLE public.pendientes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pendientes_select_own" ON public.pendientes;
CREATE POLICY "pendientes_select_own"
  ON public.pendientes FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "pendientes_insert_own" ON public.pendientes;
CREATE POLICY "pendientes_insert_own"
  ON public.pendientes FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "pendientes_update_own" ON public.pendientes;
CREATE POLICY "pendientes_update_own"
  ON public.pendientes FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "pendientes_delete_own" ON public.pendientes;
CREATE POLICY "pendientes_delete_own"
  ON public.pendientes FOR DELETE
  USING (auth.uid() = user_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'pendientes'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.pendientes;
  END IF;
END $$;
