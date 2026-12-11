-- Lista de compras generales de Global's (insumos, oficina, taller o cualquier compra no ligada a un proyecto)
-- Ejecutar una vez en Supabase -> SQL Editor

CREATE TABLE IF NOT EXISTS public.compras_generales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nombre text NOT NULL,
  comprado boolean NOT NULL DEFAULT false,
  creado_por uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_compras_generales_estado
  ON public.compras_generales (comprado, created_at DESC);

ALTER TABLE public.compras_generales ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "compras_generales_admin_all" ON public.compras_generales;
CREATE POLICY "compras_generales_admin_all"
  ON public.compras_generales FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.activo = true
        AND p.rol IN ('master', 'direccion_general', 'admin_rrhh', 'gerente_operaciones', 'director_comercial', 'logistica')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.activo = true
        AND p.rol IN ('master', 'direccion_general', 'admin_rrhh', 'gerente_operaciones', 'director_comercial', 'logistica')
    )
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'compras_generales'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.compras_generales;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
