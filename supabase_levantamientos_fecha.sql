-- Fecha límite para levantamientos técnicos encargados
ALTER TABLE public.levantamientos
  ADD COLUMN IF NOT EXISTS fecha_limite timestamptz;

NOTIFY pgrst, 'reload schema';
