-- Actualiza la restricción profiles_rol_check para habilitar el catálogo oficial de roles de Global's
-- Seguro de ejecutar en Supabase -> SQL Editor

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_rol_check;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_rol_check CHECK (
    rol IN (
      'master',
      'director_comercial',
      'gerente_operaciones',
      'asistente_operaciones',
      'admin_rrhh',
      'asistente_administrativo',
      'lider_creativo',
      'disenador',
      'logistica',
      'especialista_produccion',
      'especialista_impresion',
      'sistema',
      'eventual',
      -- Roles legacy compatibles (usuarios existentes)
      'direccion_general',
      'ventas',
      'fabricacion',
      'instalacion',
      'pendiente'
    )
  );

-- Normalizar la etiqueta de cargo de los diseñadores existentes a "Diseñador"
UPDATE public.profiles
SET cargo = 'Diseñador'
WHERE rol = 'disenador';

NOTIFY pgrst, 'reload schema';
