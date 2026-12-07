-- CoworkFlow · Migración 13 · Registro asistido de visitas anónimas (S-53).
-- Requiere migraciones 1..12. Aplicar completa, en una sola transacción. Es idempotente.
--
-- Una visita asistida es una fila de public.sesiones con origen = 'asistida' y user_id NULL:
-- no guarda usuario, correo ni nombre; solo zona, horas y qué administrador marcó la entrada
-- (registrada_por) y la salida (cerrada_por). Al ser una fila de sesiones hereda SIN cambios
-- el contador concurrente (S-47), los snapshots, el cierre automático, el resumen diario y la
-- retención de 90 días. No se redefine ninguna función existente ni se agregan grants de tabla.
begin;

-- Misma estrategia que la migración 11: ninguna escritura de sesiones queda a medio camino.
lock table public.sesiones in share row exclusive mode;

alter table public.sesiones alter column user_id drop not null;
alter table public.sesiones add column if not exists origen text not null default 'qr';
-- on delete restrict: la auditoría no desaparece al borrar la cuenta de un administrador.
alter table public.sesiones add column if not exists registrada_por uuid
  references auth.users(id) on delete restrict;
alter table public.sesiones add column if not exists cerrada_por uuid
  references auth.users(id) on delete restrict;
-- Clave de idempotencia generada por el navegador en cada clic (doble toque o reintento).
alter table public.sesiones add column if not exists solicitud_id uuid;

alter table public.sesiones drop constraint if exists sesiones_origen_coherente;
alter table public.sesiones add constraint sesiones_origen_coherente check (
  (origen = 'qr'
    and user_id is not null and registrada_por is null
    and cerrada_por is null and solicitud_id is null)
  or
  (origen = 'asistida'
    and user_id is null and registrada_por is not null and solicitud_id is not null
    -- cerrada_por solo existe en una salida manual; el cron cierra con 'auto' y sin autor.
    and (cerrada_por is null or (salida_at is not null and cierre = 'usuario')))
);

create unique index if not exists sesiones_asistida_solicitud
  on public.sesiones (registrada_por, solicitud_id) where origen = 'asistida';
create index if not exists sesiones_asistidas_abiertas
  on public.sesiones (zona_id, entrada_at) where origen = 'asistida' and salida_at is null;

-- ------------------------------------------------------------
-- registrar_entrada_asistida(zona, solicitud): un administrador marca una entrada anónima.
-- SECURITY DEFINER porque authenticated no tiene (ni debe tener) INSERT sobre sesiones; la
-- primera sentencia exige es_admin() = rol admin + sesión de Auth vigente (S-49).
-- ------------------------------------------------------------
create or replace function public.registrar_entrada_asistida(p_zona_id uuid, p_solicitud uuid)
returns table (resultado text, visita_id uuid, hora timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_admin uuid := auth.uid();
  v_activa boolean;
  v_id uuid;
  v_zona uuid;
  v_hora timestamptz;
begin
  if v_admin is null or not public.es_admin() then
    raise exception 'Acceso denegado' using errcode = '42501';
  end if;
  if p_zona_id is null or p_solicitud is null then
    raise exception 'Solicitud inválida' using errcode = '22023';
  end if;

  -- Reintento de la misma solicitud: devuelve la visita ya registrada, sin duplicarla.
  select s.id, s.zona_id, s.entrada_at into v_id, v_zona, v_hora
  from public.sesiones s
  where s.origen = 'asistida' and s.registrada_por = v_admin and s.solicitud_id = p_solicitud;
  if found then
    if v_zona is distinct from p_zona_id then
      raise exception 'Solicitud inválida' using errcode = '22023';
    end if;
    return query select 'entrada_ok'::text, v_id, v_hora;
    return;
  end if;

  -- Mismas reglas y orden que el paso 7 de registrar_scan.
  select z.activa into v_activa from public.zonas z where z.id = p_zona_id;
  if not found then
    return query select 'zona_inexistente'::text, null::uuid, null::timestamptz;
    return;
  end if;
  if not v_activa then
    return query select 'zona_inactiva'::text, null::uuid, null::timestamptz;
    return;
  end if;
  if not public.zona_abierta(p_zona_id) then
    return query select 'fuera_horario'::text, null::uuid, null::timestamptz;
    return;
  end if;

  -- El trigger AFTER INSERT por sentencia recalcula ocupacion_actual con el bloqueo por zona.
  insert into public.sesiones (user_id, zona_id, origen, registrada_por, solicitud_id)
  values (null, p_zona_id, 'asistida', v_admin, p_solicitud)
  on conflict (registrada_por, solicitud_id) where origen = 'asistida' do nothing
  returning id, entrada_at into v_id, v_hora;

  if v_id is null then
    -- Otra transacción confirmó la misma solicitud mientras esta esperaba el índice único.
    select s.id, s.zona_id, s.entrada_at into v_id, v_zona, v_hora
    from public.sesiones s
    where s.origen = 'asistida' and s.registrada_por = v_admin and s.solicitud_id = p_solicitud;
    if v_id is null or v_zona is distinct from p_zona_id then
      raise exception 'Solicitud inválida' using errcode = '22023';
    end if;
  end if;

  return query select 'entrada_ok'::text, v_id, v_hora;
end;
$$;
revoke all on function public.registrar_entrada_asistida(uuid, uuid) from public, anon, authenticated;
grant execute on function public.registrar_entrada_asistida(uuid, uuid) to authenticated;

-- ------------------------------------------------------------
-- registrar_salida_asistida(visita): un administrador marca la salida de una visita asistida
-- abierta. Sujeta al horario igual que la salida por QR; fuera de horario la cierra el cron.
-- ------------------------------------------------------------
create or replace function public.registrar_salida_asistida(p_visita_id uuid)
returns table (resultado text, hora timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_admin uuid := auth.uid();
  v_zona uuid;
  v_activa boolean;
  v_hora timestamptz;
begin
  if v_admin is null or not public.es_admin() then
    raise exception 'Acceso denegado' using errcode = '42501';
  end if;
  if p_visita_id is null then
    raise exception 'Solicitud inválida' using errcode = '22023';
  end if;

  -- Bloquea la visita: dos administradores que cierran la misma se serializan y el segundo
  -- vuelve a evaluar salida_at después de esperar (READ COMMITTED), así que recibe
  -- sin_visita_abierta. Orden de bloqueo igual que la salida de registrar_scan.
  select s.zona_id into v_zona
  from public.sesiones s
  where s.id = p_visita_id and s.origen = 'asistida' and s.salida_at is null
  for update;
  if not found then
    return query select 'sin_visita_abierta'::text, null::timestamptz;
    return;
  end if;

  select z.activa into v_activa from public.zonas z where z.id = v_zona;
  if not coalesce(v_activa, false) then
    return query select 'zona_inactiva'::text, null::timestamptz;
    return;
  end if;
  if not public.zona_abierta(v_zona) then
    return query select 'fuera_horario'::text, null::timestamptz;
    return;
  end if;

  -- cierre = 'usuario' significa «cierre manual» (no 'auto'); origen distingue el caso.
  update public.sesiones
     set salida_at = now(), cierre = 'usuario', cerrada_por = v_admin
   where id = p_visita_id
  returning salida_at into v_hora;

  return query select 'salida_ok'::text, v_hora;
end;
$$;
revoke all on function public.registrar_salida_asistida(uuid) from public, anon, authenticated;
grant execute on function public.registrar_salida_asistida(uuid) to authenticated;

-- ------------------------------------------------------------
-- Autoverificación: si algo no quedó como se espera, la transacción se revierte.
-- ------------------------------------------------------------
do $$
declare
  v_errores text[] := '{}';
  v_firma text;
  v_rel record;
  v_priv text;
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'sesiones'
               and column_name = 'user_id' and is_nullable = 'NO') then
    v_errores := v_errores || 'sesiones.user_id sigue siendo NOT NULL'::text;
  end if;
  if (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 'sesiones'
        and column_name in ('origen', 'registrada_por', 'cerrada_por', 'solicitud_id')) <> 4 then
    v_errores := v_errores || 'Faltan columnas de registro asistido en sesiones'::text;
  end if;
  if not exists (select 1 from pg_constraint
                 where conrelid = 'public.sesiones'::regclass
                   and conname = 'sesiones_origen_coherente' and contype = 'c' and convalidated) then
    v_errores := v_errores || 'Falta el check sesiones_origen_coherente'::text;
  end if;
  if (select count(*) from pg_constraint
      where conrelid = 'public.sesiones'::regclass and contype = 'f'
        and confrelid = 'auth.users'::regclass and confdeltype = 'r') <> 2 then
    v_errores := v_errores || 'registrada_por/cerrada_por deben referenciar auth.users con on delete restrict'::text;
  end if;
  if to_regclass('public.sesiones_asistida_solicitud') is null
     or to_regclass('public.sesiones_asistidas_abiertas') is null then
    v_errores := v_errores || 'Faltan índices de registro asistido'::text;
  end if;

  foreach v_firma in array array[
    'public.registrar_entrada_asistida(uuid,uuid)',
    'public.registrar_salida_asistida(uuid)'
  ] loop
    if not exists (select 1 from pg_proc p
                   where p.oid = to_regprocedure(v_firma) and p.prosecdef
                     and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')) then
      v_errores := v_errores || format('%s debe ser SECURITY DEFINER con search_path fijo', v_firma);
    elsif has_function_privilege('anon', v_firma, 'EXECUTE') then
      v_errores := v_errores || format('%s no debe ser ejecutable por anon', v_firma);
    elsif not has_function_privilege('authenticated', v_firma, 'EXECUTE') then
      v_errores := v_errores || format('%s debe ser ejecutable por authenticated', v_firma);
    elsif exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                  where p.oid = to_regprocedure(v_firma) and a.grantee = 0) then
      v_errores := v_errores || format('%s conserva EXECUTE para PUBLIC', v_firma);
    end if;
  end loop;

  -- Ningún privilegio de escritura nuevo sobre sesiones para anon/authenticated.
  foreach v_priv in array array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('anon', 'public.sesiones', v_priv)
       or has_table_privilege('authenticated', 'public.sesiones', v_priv) then
      v_errores := v_errores || format('anon/authenticated tiene %s sobre sesiones', v_priv);
    end if;
  end loop;

  if array_length(v_errores, 1) > 0 then
    raise exception 'Migración 13 inválida:%', E'\n - ' || array_to_string(v_errores, E'\n - ');
  end if;
end;
$$;

commit;
