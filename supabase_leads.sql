-- Módulo Leads (solicitudes entrantes de clientes por WhatsApp o manuales)
-- Ejecutar una vez en Supabase -> SQL Editor

CREATE TABLE IF NOT EXISTS public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  titulo text NOT NULL,
  cliente_nombre text NOT NULL DEFAULT '',
  cliente_empresa text NOT NULL DEFAULT '',
  cliente_telefono text NOT NULL DEFAULT '',
  notas text DEFAULT '',
  fuente text NOT NULL DEFAULT 'whatsapp',
  estado text NOT NULL DEFAULT 'nuevo', -- nuevo | contactado | convertido | descartado
  whatsapp_jid text DEFAULT '',
  proyecto_id text,
  levantamiento_id text,
  pendiente_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Migración idempotente por si ya existía una tabla leads antigua
ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS titulo text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS cliente_nombre text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS cliente_empresa text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS cliente_telefono text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS notas text DEFAULT '',
  ADD COLUMN IF NOT EXISTS fuente text NOT NULL DEFAULT 'whatsapp',
  ADD COLUMN IF NOT EXISTS estado text NOT NULL DEFAULT 'nuevo',
  ADD COLUMN IF NOT EXISTS whatsapp_jid text DEFAULT '',
  ADD COLUMN IF NOT EXISTS proyecto_id text,
  ADD COLUMN IF NOT EXISTS levantamiento_id text,
  ADD COLUMN IF NOT EXISTS pendiente_id text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_leads_estado_created
  ON public.leads (estado, created_at DESC);

ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "leads_staff_all" ON public.leads;
CREATE POLICY "leads_staff_all"
  ON public.leads FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.activo = true
        AND p.rol IN (
          'master',
          'direccion_general',
          'director_comercial',
          'gerente_operaciones',
          'asistente_operaciones',
          'ventas'
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.activo = true
        AND p.rol IN (
          'master',
          'direccion_general',
          'director_comercial',
          'gerente_operaciones',
          'asistente_operaciones',
          'ventas'
        )
    )
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'leads'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.leads;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
