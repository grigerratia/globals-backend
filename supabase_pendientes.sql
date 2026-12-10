-- Módulo Pendientes (privado: solo lo ve quien lo crea y el responsable asignado por un admin)
-- Seguro de ejecutar tanto si la tabla es nueva como si ya existe en Supabase -> SQL Editor

CREATE TABLE IF NOT EXISTS public.pendientes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  responsable_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  responsable_nombre text DEFAULT '',
  creado_por_nombre text DEFAULT '',
  titulo text NOT NULL,
  descripcion text DEFAULT '',
  fecha_limite timestamptz,
  imagenes jsonb NOT NULL DEFAULT '[]'::jsonb,
  levantamiento_id text,
  levantamiento_label text DEFAULT '',
  completado boolean NOT NULL DEFAULT false,
  completado_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Migración idempotente por si la tabla ya existía sin las nuevas columnas
ALTER TABLE public.pendientes
  ADD COLUMN IF NOT EXISTS responsable_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS responsable_nombre text DEFAULT '',
  ADD COLUMN IF NOT EXISTS creado_por_nombre text DEFAULT '',
  ADD COLUMN IF NOT EXISTS imagenes jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS levantamiento_id text,
  ADD COLUMN IF NOT EXISTS levantamiento_label text DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_pendientes_user_estado_fecha
  ON public.pendientes (user_id, completado, fecha_limite);

CREATE INDEX IF NOT EXISTS idx_pendientes_responsable_estado_fecha
  ON public.pendientes (responsable_id, completado, fecha_limite);

CREATE INDEX IF NOT EXISTS idx_pendientes_levantamiento
  ON public.pendientes (levantamiento_id);

ALTER TABLE public.pendientes ENABLE ROW LEVEL SECURITY;

-- Privacidad estricta: solo el creador o el responsable asignado puede ver el pendiente
DROP POLICY IF EXISTS "pendientes_select_own" ON public.pendientes;
CREATE POLICY "pendientes_select_own"
  ON public.pendientes FOR SELECT
  USING (
    auth.uid() = user_id
    OR auth.uid() = responsable_id
  );

-- Cualquiera puede crear sus propios pendientes; solo admins pueden asignar a otra persona como responsable
DROP POLICY IF EXISTS "pendientes_insert_own" ON public.pendientes;
CREATE POLICY "pendientes_insert_own"
  ON public.pendientes FOR INSERT
  WITH CHECK (
    auth.uid() = user_id
    AND (
      responsable_id IS NULL
      OR responsable_id = auth.uid()
      OR EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = auth.uid()
          AND p.rol IN ('master', 'direccion_general', 'director_comercial', 'gerente_operaciones', 'admin_rrhh')
      )
    )
  );

-- Tanto el creador como el responsable asignado pueden actualizarlo (ej. marcarlo como completado)
DROP POLICY IF EXISTS "pendientes_update_own" ON public.pendientes;
CREATE POLICY "pendientes_update_own"
  ON public.pendientes FOR UPDATE
  USING (
    auth.uid() = user_id
    OR auth.uid() = responsable_id
  )
  WITH CHECK (
    auth.uid() = user_id
    OR auth.uid() = responsable_id
  );

-- Solo quien creó el pendiente puede eliminarlo
DROP POLICY IF EXISTS "pendientes_delete_own" ON public.pendientes;
CREATE POLICY "pendientes_delete_own"
  ON public.pendientes FOR DELETE
  USING (auth.uid() = user_id);

-- Garantiza en BD que el responsable asignado solo pueda marcar/desmarcar completado (no editar otros campos)
CREATE OR REPLACE FUNCTION public.enforce_pendientes_assignee_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND auth.uid() <> OLD.user_id THEN
    IF NEW.titulo IS DISTINCT FROM OLD.titulo
      OR NEW.descripcion IS DISTINCT FROM OLD.descripcion
      OR NEW.fecha_limite IS DISTINCT FROM OLD.fecha_limite
      OR NEW.responsable_id IS DISTINCT FROM OLD.responsable_id
      OR NEW.responsable_nombre IS DISTINCT FROM OLD.responsable_nombre
      OR NEW.creado_por_nombre IS DISTINCT FROM OLD.creado_por_nombre
      OR NEW.imagenes IS DISTINCT FROM OLD.imagenes
      OR NEW.levantamiento_id IS DISTINCT FROM OLD.levantamiento_id
      OR NEW.levantamiento_label IS DISTINCT FROM OLD.levantamiento_label
      OR NEW.user_id IS DISTINCT FROM OLD.user_id
    THEN
      RAISE EXCEPTION 'Solo el creador puede editar este pendiente; el responsable únicamente puede marcarlo como completado.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pendientes_assignee_update ON public.pendientes;
CREATE TRIGGER trg_pendientes_assignee_update
  BEFORE UPDATE ON public.pendientes
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_pendientes_assignee_update();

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

NOTIFY pgrst, 'reload schema';
