-- =====================================================================
-- Velia Gestión · MULTIEMPRESA
-- Convierte la app en un sistema para varias empresas (organizaciones):
--   · cada empresa ve solo sus datos (aislamiento en la base, no solo en la app)
--   · numeración propia por empresa (I-2026-0001, R-2026-0001, C-2026-0001)
--   · plan Esencial / Completo, usuarios contratados y portal de clientes
--   · alta de empresas e invitaciones desde el panel «Velia Admin»
-- Ejecutar DESPUÉS de supabase-instalar.sql (Supabase → SQL Editor → Run).
-- Se puede volver a ejecutar. Los datos que ya existen pasan a la empresa n.º 1 (Velia).
-- PRIMERO PROBAR EN UN PROYECTO DE PRUEBA.
-- =====================================================================

-- ===== Empresas =====
create table if not exists public.organizaciones (
  id bigint generated always as identity primary key,
  nombre text not null,
  slug text unique,
  plan text not null default 'completo' check (plan in ('esencial','completo')),
  usuarios_max int not null default 2 check (usuarios_max >= 1),
  portal boolean not null default false,
  activa boolean not null default true,
  contacto_email text,
  notas text,
  created_at timestamptz not null default now()
);
insert into public.organizaciones (nombre, slug, plan, usuarios_max, portal)
select 'Velia', 'velia', 'completo', 50, true where not exists (select 1 from public.organizaciones);

create schema if not exists private;
create table if not exists private.superadmins (user_id uuid primary key references auth.users(id) on delete cascade);

-- ===== Funciones de contexto =====
alter table public.profiles add column if not exists org_id bigint references public.organizaciones(id) on delete set null;

create or replace function public.mi_org() returns bigint language sql stable security definer set search_path = public
as $$ select org_id from public.profiles where id = auth.uid() $$;

-- empresa para valores por defecto: la del usuario; sin usuario (funciones del servidor), la indicada o la n.º 1
create or replace function public.org_actual() returns bigint language sql stable security definer set search_path = public
as $$ select coalesce(public.mi_org(), nullif(current_setting('velia.org', true), '')::bigint,
                      (select min(id) from public.organizaciones)) $$;

create or replace function public.es_superadmin() returns boolean language sql stable security definer set search_path = public
as $$ select exists (select 1 from private.superadmins where user_id = auth.uid()) $$;

create or replace function public.org_activa() returns boolean language sql stable security definer set search_path = public
as $$ select coalesce((select activa from public.organizaciones where id = public.mi_org()), false) $$;

create or replace function public.org_completo() returns boolean language sql stable security definer set search_path = public
as $$ select coalesce((select plan = 'completo' from public.organizaciones where id = public.mi_org()), false) $$;

create or replace function public.org_portal() returns boolean language sql stable security definer set search_path = public
as $$ select coalesce((select portal from public.organizaciones where id = public.mi_org()), false) $$;

-- lo que la app necesita saber de la empresa del usuario
create or replace function public.mi_org_info() returns jsonb language sql stable security definer set search_path = public
as $$ select case when o.id is null then jsonb_build_object('org', null, 'superadmin', public.es_superadmin()) else jsonb_build_object(
    'org', o.id, 'nombre', o.nombre, 'plan', o.plan, 'portal', o.portal, 'activa', o.activa,
    'usuarios_max', o.usuarios_max,
    'usuarios', (select count(*) from public.profiles p where p.org_id = o.id and p.rol in ('admin','tecnico')),
    'superadmin', public.es_superadmin()) end
  from (select 1) x left join public.organizaciones o on o.id = public.mi_org() $$;

-- el primer administrador existente es el superadministrador (Velia)
insert into private.superadmins (user_id)
select id from public.profiles where rol = 'admin' and not exists (select 1 from private.superadmins)
order by created_at limit 1;

-- ===== Columna org_id en todas las tablas =====
do $$ declare t text; begin
  foreach t in array array['clientes','contactos','tickets','ticket_notas','aprobaciones','registro','cobros','contratos',
                           'contrato_plantilla','wiki','wa_mensajes','wa_sesiones','solicitudes_web','ticket_seq','contrato_seq'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I add column if not exists org_id bigint references public.organizaciones(id) on delete cascade', t);
      execute format('update public.%I set org_id = (select min(id) from public.organizaciones) where org_id is null', t);
      execute format('alter table public.%I alter column org_id set default public.org_actual()', t);
      execute format('alter table public.%I alter column org_id set not null', t);
      execute format('create index if not exists %I on public.%I (org_id)', t || '_org', t);
    end if;
  end loop;
end $$;
update public.profiles set org_id = (select min(id) from public.organizaciones) where org_id is null;

-- la empresa de un registro no se cambia (salvo las funciones de alta, que lo indican)
create or replace function private.org_fija() returns trigger language plpgsql set search_path = public
as $$ begin
  -- solo pueden moverlo las funciones del sistema (service_role, p. ej. alta de usuarios) o las de la base que lo indican
  if new.org_id is distinct from old.org_id and coalesce(current_setting('velia.org_cambio', true), '') <> '1'
     and current_user not in ('service_role', 'postgres', 'supabase_admin') then
    new.org_id := old.org_id;
  end if;
  return new;
end $$;

-- los registros hijos heredan la empresa del ticket / cliente
create or replace function private.org_heredar() returns trigger language plpgsql security definer set search_path = public
as $$ declare o bigint; begin
  if tg_table_name = 'ticket_notas' then
    select org_id into o from public.tickets where id = new.ticket_id;
  elsif tg_table_name = 'tickets' then
    if new.cliente_id is not null then select org_id into o from public.clientes where id = new.cliente_id;
    elsif new.contacto_id is not null then select org_id into o from public.contactos where id = new.contacto_id; end if;
  elsif tg_table_name = 'contactos' and new.cliente_id is not null then
    select org_id into o from public.clientes where id = new.cliente_id;
  elsif tg_table_name = 'cobros' and (to_jsonb(new)->>'ticket_id') is not null then
    select org_id into o from public.tickets where id = (to_jsonb(new)->>'ticket_id')::bigint;
  elsif tg_table_name in ('cobros','contratos','wiki') then
    if (to_jsonb(new)->>'cliente_id') is not null then select org_id into o from public.clientes where id = (to_jsonb(new)->>'cliente_id')::bigint;
    elsif (to_jsonb(new)->>'contacto_id') is not null then select org_id into o from public.contactos where id = (to_jsonb(new)->>'contacto_id')::bigint; end if;
  end if;
  if o is not null then new.org_id := o; end if;
  return new;
end $$;

do $$ declare t text; begin
  foreach t in array array['profiles','clientes','contactos','tickets','ticket_notas','aprobaciones','registro','cobros','contratos',
                           'contrato_plantilla','wiki','wa_mensajes','wa_sesiones','solicitudes_web'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists t_org_fija on public.%I', t);
      execute format('create trigger t_org_fija before update on public.%I for each row execute function private.org_fija()', t);
    end if;
  end loop;
  foreach t in array array['ticket_notas','tickets','contactos','cobros','contratos','wiki'] loop
    execute format('drop trigger if exists t_org_heredar on public.%I', t);
    execute format('create trigger t_org_heredar before insert on public.%I for each row execute function private.org_heredar()', t);
  end loop;
end $$;

-- ===== Aislamiento: cada usuario solo ve y escribe en su empresa =====
do $$ declare t text; begin
  foreach t in array array['clientes','contactos','tickets','ticket_notas','aprobaciones','registro','cobros','contratos',
                           'contrato_plantilla','wiki','wa_mensajes','solicitudes_web'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('drop policy if exists "aislar empresa" on public.%I', t);
      execute format('create policy "aislar empresa" on public.%I as restrictive for all to authenticated
                      using (org_id = public.mi_org() and public.org_activa())
                      with check (org_id = public.mi_org() and public.org_activa())', t);
    end if;
  end loop;
end $$;

-- perfiles: el propio siempre (aunque aún no tenga empresa); los demás, solo de la misma empresa
drop policy if exists "aislar empresa" on public.profiles;
create policy "aislar empresa" on public.profiles as restrictive for all to authenticated
  using (id = (select auth.uid()) or (org_id = public.mi_org() and public.org_activa()))
  with check (id = (select auth.uid()) or (org_id = public.mi_org() and public.org_activa()));

-- plan Esencial: sin contratos, cobros ni wiki
do $$ declare t text; begin
  foreach t in array array['contratos','contrato_plantilla','cobros','wiki'] loop
    execute format('drop policy if exists "plan completo" on public.%I', t);
    execute format('create policy "plan completo" on public.%I as restrictive for all to authenticated
                    using (public.org_completo()) with check (public.org_completo())', t);
  end loop;
end $$;

-- portal de clientes: los usuarios cliente solo entran si la empresa lo contrató
do $$ declare t text; begin
  foreach t in array array['clientes','contactos','tickets','ticket_notas'] loop
    execute format('drop policy if exists "portal contratado" on public.%I', t);
    execute format('create policy "portal contratado" on public.%I as restrictive for all to authenticated
                    using (public.es_staff() or public.org_portal()) with check (public.es_staff() or public.org_portal())', t);
  end loop;
end $$;

-- ===== Numeración propia de cada empresa =====
alter table public.ticket_seq drop constraint if exists ticket_seq_pkey;
alter table public.ticket_seq add primary key (org_id, tipo, anio);
alter table public.tickets drop constraint if exists tickets_numero_key;
create unique index if not exists tickets_org_numero on public.tickets (org_id, numero);

alter table public.contrato_seq drop constraint if exists contrato_seq_pkey;
alter table public.contrato_seq add primary key (org_id, anio);
alter table public.contratos drop constraint if exists contratos_numero_key;
create unique index if not exists contratos_org_numero on public.contratos (org_id, numero);

-- una plantilla de contrato por empresa
alter table public.contrato_plantilla drop constraint if exists contrato_plantilla_pkey;
alter table public.contrato_plantilla drop constraint if exists contrato_plantilla_id_check;
alter table public.contrato_plantilla add primary key (org_id);

-- un mismo correo puede ser particular en dos empresas distintas
drop index if exists public.contactos_particular_email;
create unique index if not exists contactos_particular_email on public.contactos (org_id, email) where cliente_id is null;

-- número del ticket: igual que antes, pero contado por empresa
create or replace function public.ticket_nuevo() returns trigger language plpgsql security definer set search_path = public
as $$ declare n int; begin
  if public.mi_rol() = 'cliente' then
    new.cliente_id := public.mi_cliente(); new.asignado_id := null; new.estado := 'nuevo'; new.presupuesto := null;
    new.origen := 'app'; new.wa_numero := null; new.wa_nombre := null;
    new.contacto_id := case when new.cliente_id is null then
      (select id from public.contactos where id = any(public.mis_contactos()) and cliente_id is null order by id limit 1) end;
    new.destinatarios := coalesce(array(select id from public.contactos where id = any(public.mis_contactos())
                           and cliente_id is not distinct from new.cliente_id order by id), '{}');
  end if;
  if new.cliente_id is not null then new.contacto_id := null; end if;
  new.org_id := coalesce(new.org_id, public.org_actual());
  new.solicitante_id := auth.uid();
  new.solicitante_nombre := coalesce((select nombre from public.profiles where id = auth.uid()),
                                     case when auth.uid() is null then new.solicitante_nombre end);
  if auth.uid() is not null and not public.es_staff() then new.origen := 'app'; end if;
  new.cliente_nombre := coalesce((select nombre from public.clientes where id = new.cliente_id),
                                 (select coalesce(nombre, email) from public.contactos where id = new.contacto_id),
                                 case when public.es_staff() or auth.uid() is null then nullif(trim(new.cliente_nombre), '') end);
  new.asignado_nombre := (select nombre from public.profiles where id = new.asignado_id and org_id = new.org_id);
  if new.asignado_nombre is null then new.asignado_id := null; end if;
  new.destinatarios := public.filtrar_destinatarios(new.destinatarios, new.cliente_id, new.contacto_id);
  new.anio := extract(year from (now() at time zone 'America/Montevideo'))::int;
  insert into public.ticket_seq (org_id, tipo, anio, ultimo) values (new.org_id, new.tipo, new.anio, 1)
  on conflict (org_id, tipo, anio) do update set ultimo = public.ticket_seq.ultimo + 1
  returning ultimo into n;
  new.seq := n;
  new.numero := new.tipo || '-' || new.anio || '-' || lpad(n::text, 4, '0');
  new.created_at := now(); new.updated_at := now();
  return new;
end $$;
-- el trigger de herencia corre antes que el de número (orden alfabético: t_org_heredar < t_ticket_nuevo)

create or replace function private.contrato_antes() returns trigger language plpgsql security definer set search_path = public
as $$ declare n int; begin
  new.updated_at := now();
  if tg_op = 'INSERT' then
    new.creado_por := coalesce(new.creado_por, auth.uid());
    new.org_id := coalesce(new.org_id, public.org_actual());
    new.anio := extract(year from coalesce(new.fecha_inicio, current_date))::int;
    insert into public.contrato_seq (org_id, anio, ultimo) values (new.org_id, new.anio, 1)
    on conflict (org_id, anio) do update set ultimo = public.contrato_seq.ultimo + 1 returning ultimo into n;
    new.numero := 'C-' || new.anio || '-' || lpad(n::text, 4, '0');
  else
    new.numero := old.numero; new.anio := old.anio; new.creado_por := old.creado_por; new.created_at := old.created_at;
  end if;
  if new.cliente_id is not null then select nombre into new.cliente_nombre from public.clientes where id = new.cliente_id;
  elsif new.contacto_id is not null then select coalesce(nombre, email) into new.cliente_nombre from public.contactos where id = new.contacto_id; end if;
  return new;
end $$;

-- ===== Funciones que buscaban en toda la base: ahora solo en la empresa =====
create or replace function public.mis_contactos() returns bigint[] language sql stable security definer set search_path = public
as $$ select coalesce(array_agg(c.id), '{}') from public.contactos c
      where c.org_id = public.mi_org() and c.email = (select lower(email) from public.profiles where id = auth.uid()) $$;

create or replace function public.filtrar_destinatarios(d bigint[], cli bigint, con bigint) returns bigint[] language sql stable security definer set search_path = public
as $$ select coalesce(array(select id from public.contactos where id = any(coalesce(d, '{}'))
          and ((cli is not null and cliente_id = cli) or (cli is null and con is not null and id = con)) order by id), '{}') $$;

create or replace function public.contratos_equipo() returns table (id bigint, numero text, titulo text, estado text, cliente_id bigint, contacto_id bigint, cliente_nombre text,
  fecha_fin date, sla_alta int, sla_media int, sla_baja int, resolucion_horas int, horario text, horas_incluidas numeric)
language sql stable security definer set search_path = public
as $$ select id, numero, titulo, estado, cliente_id, contacto_id, cliente_nombre, fecha_fin, sla_alta, sla_media, sla_baja, resolucion_horas, horario, horas_incluidas
  from public.contratos where org_id = public.mi_org() and public.es_staff() and public.mfa_ok() and public.org_completo()
   and estado <> 'borrador' order by numero $$;

create or replace function private.ticket_contrato() returns trigger language plpgsql security definer set search_path = public
as $$ declare n int; cid bigint; begin
  if new.contrato_id is null and (new.cliente_id is not null or new.contacto_id is not null) then
    select count(*), min(id) into n, cid from public.contratos
     where org_id = new.org_id and estado = 'vigente'
       and ((new.cliente_id is not null and cliente_id = new.cliente_id) or (new.cliente_id is null and contacto_id = new.contacto_id));
    if n = 1 then new.contrato_id := cid; end if;
  end if;
  return new;
exception when others then return new;
end $$;

create or replace function public.ticket_adjuntar(p_id bigint, p_adj jsonb) returns void
language plpgsql security definer set search_path = public
as $$ declare t record; a jsonb; begin
  select * into t from public.tickets where id = p_id and org_id = public.mi_org();
  if not found then raise exception 'Ticket no encontrado'; end if;
  if not (public.es_staff() or t.solicitante_id = auth.uid()) then raise exception 'Sin permiso'; end if;
  if not t.adjuntos_pend then raise exception 'Los adjuntos de este ticket ya se guardaron'; end if;
  if jsonb_typeof(p_adj) <> 'array' or jsonb_array_length(p_adj) > 10 then raise exception 'Adjuntos no válidos'; end if;
  for a in select * from jsonb_array_elements(p_adj) loop
    if coalesce(a->>'path', '') not like p_id::text || '/pub/%' or (a->>'path') like '%..%' then raise exception 'Adjunto no válido'; end if;
  end loop;
  perform set_config('velia.adj', '1', true);
  update public.tickets set adjuntos = p_adj, adjuntos_pend = false where id = p_id;
end $$;

-- un contacto nuevo vincula la cuenta pendiente con ese correo (y la suma a la empresa si aún no tenía)
create or replace function public.contacto_vincular() returns trigger language plpgsql security definer set search_path = public
as $$ begin
  perform set_config('velia.org_cambio', '1', true);
  update public.profiles set org_id = new.org_id, cliente_id = coalesce(new.cliente_id, cliente_id), nombre = coalesce(new.nombre, nombre)
  where email = new.email and rol = 'cliente' and (org_id is null or (org_id = new.org_id and cliente_id is null and new.cliente_id is not null));
  perform set_config('velia.org_cambio', '', true);
  return new;
end $$;

-- ===== Correo (SMTP) de cada empresa =====
create table if not exists private.config_org (
  org_id bigint not null references public.organizaciones(id) on delete cascade,
  k text not null, v text not null,
  primary key (org_id, k)
);
insert into private.config_org (org_id, k, v)
select (select min(id) from public.organizaciones), k, v from private.config where k like 'smtp\_%'
on conflict do nothing;

create or replace function public.correo_config() returns jsonb language plpgsql stable security definer set search_path = public
as $$ declare r jsonb := '{}'; o bigint := public.mi_org(); begin
  if public.mi_rol() is distinct from 'admin' or not public.mfa_ok() or o is null then raise exception 'Solo un administrador puede ver la configuración de correo' using errcode = '42501'; end if;
  select coalesce(jsonb_object_agg(k, v), '{}') into r from private.config_org
   where org_id = o and k in ('smtp_host','smtp_port','smtp_secure','smtp_user','smtp_from','smtp_actualizado','smtp_probado');
  return jsonb_build_object('host', r->>'smtp_host', 'port', coalesce((r->>'smtp_port')::int, 465), 'secure', coalesce(r->>'smtp_secure','ssl'),
    'user', r->>'smtp_user', 'from', r->>'smtp_from', 'actualizado', r->>'smtp_actualizado', 'probado', r->>'smtp_probado',
    'tiene_clave', exists (select 1 from private.config_org where org_id = o and k = 'smtp_pass' and v <> ''));
end $$;

create or replace function public.correo_guardar(cfg jsonb) returns void language plpgsql security definer set search_path = public
as $$ declare o bigint := public.mi_org(); begin
  if public.mi_rol() is distinct from 'admin' or not public.mfa_ok() or o is null then raise exception 'Solo un administrador puede cambiar la configuración de correo' using errcode = '42501'; end if;
  if coalesce(trim(cfg->>'host'),'') = '' or coalesce(trim(cfg->>'user'),'') = '' then raise exception 'Faltan el servidor o el usuario'; end if;
  insert into private.config_org (org_id, k, v) values
    (o, 'smtp_host', trim(cfg->>'host')), (o, 'smtp_port', coalesce(nullif(cfg->>'port',''),'465')),
    (o, 'smtp_secure', case when cfg->>'secure' = 'starttls' then 'starttls' else 'ssl' end),
    (o, 'smtp_user', trim(cfg->>'user')), (o, 'smtp_from', coalesce(nullif(trim(cfg->>'from'),''), trim(cfg->>'user'))),
    (o, 'smtp_actualizado', now()::text)
  on conflict (org_id, k) do update set v = excluded.v;
  if coalesce(cfg->>'pass','') <> '' then
    insert into private.config_org (org_id, k, v) values (o, 'smtp_pass', cfg->>'pass') on conflict (org_id, k) do update set v = excluded.v;
  end if;
  if coalesce((cfg->>'probado')::boolean, false) then
    insert into private.config_org (org_id, k, v) values (o, 'smtp_probado', now()::text) on conflict (org_id, k) do update set v = excluded.v;
  else delete from private.config_org where org_id = o and k = 'smtp_probado'; end if;
  perform private.anotar('correo', 'Configuración del servidor de correo guardada', null);
end $$;

-- para la función de avisos (service_role): el correo de la empresa indicada (por defecto, la n.º 1)
drop function if exists public.correo_smtp_servicio();
create or replace function public.correo_smtp_servicio(p_org bigint default null) returns jsonb language plpgsql stable security definer set search_path = public
as $$ begin
  return (select coalesce(jsonb_object_agg(k, v), '{}') from private.config_org
          where org_id = coalesce(p_org, (select min(id) from public.organizaciones)) and k like 'smtp\_%');
end $$;
revoke all on function public.correo_smtp_servicio(bigint) from public, anon, authenticated;
grant execute on function public.correo_smtp_servicio(bigint) to service_role;

-- WhatsApp queda solo para la empresa n.º 1 (número único de la plataforma)
create or replace function private.org_principal() returns boolean language sql stable security definer set search_path = public
as $$ select public.mi_org() = (select min(id) from public.organizaciones) $$;
do $$ begin
  if to_regprocedure('public.wa_config()') is not null then
    execute $f$
    create or replace function public.wa_estado() returns jsonb language sql stable security definer set search_path = public
    as $q$ select case when public.es_staff() and private.org_principal() then jsonb_build_object(
      'activo', coalesce((select v = 'si' from private.config where k = 'wa_activo'), false)
                and exists (select 1 from private.config where k = 'wa_token' and v <> '')
                and exists (select 1 from private.config where k = 'wa_phone_id' and v <> ''),
      'numero', (select v from private.config where k = 'wa_numero'),
      'modo', coalesce((select v from private.config where k = 'wa_modo'), 'asistente')) else '{}'::jsonb end $q$ $f$;
  end if;
end $$;

-- WhatsApp: los contactos se buscan solo en la empresa principal
do $$ begin
  if to_regprocedure('public.wa_contacto(text)') is not null then
    execute $f$
    create or replace function public.wa_contacto(p text) returns table (id bigint, cliente_id bigint, nombre text, email text, cliente_nombre text)
    language sql stable security definer set search_path = public
    as $q$ select k.id, k.cliente_id, k.nombre, k.email, c.nombre from public.contactos k left join public.clientes c on c.id = k.cliente_id
          where k.org_id = (select min(id) from public.organizaciones) and public.wa_normalizar(k.telefono) = p
          order by k.wa_avisos desc, k.id limit 1 $q$ $f$;
  end if;
end $$;

-- el registro de actividad queda en la empresa de quien hizo el cambio
create or replace function private.anotar(cat text, acc text, det text) returns void language plpgsql security definer set search_path = public
as $$ declare u uuid := auth.uid(); m text; begin
  if u is not null then select coalesce(email, nombre) into m from public.profiles where id = u; end if;
  insert into public.registro (org_id, usuario_id, usuario, categoria, accion, detalle)
  values (public.org_actual(), u, coalesce(m, case when u is null then 'sistema' else 'usuario' end), cat, left(acc, 200), left(det, 1000));
  if random() < 0.01 then delete from public.registro where at < now() - interval '400 days'; end if;
exception when others then null;
end $$;

-- ===== Usuarios: invitaciones y límite del plan =====
create table if not exists public.invitaciones (
  id bigint generated always as identity primary key,
  org_id bigint not null references public.organizaciones(id) on delete cascade,
  email text not null,
  rol text not null check (rol in ('admin','tecnico','cliente')),
  cliente_id bigint references public.clientes(id) on delete cascade,
  creado_por uuid references auth.users(id) on delete set null,
  usado_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists invitaciones_email on public.invitaciones (lower(email)) where usado_at is null;
alter table public.invitaciones enable row level security;
drop policy if exists "invitaciones admin" on public.invitaciones;
create policy "invitaciones admin" on public.invitaciones for select to authenticated
  using (org_id = public.mi_org() and public.mi_rol() = 'admin');
revoke all on public.invitaciones from anon, authenticated;
grant select on public.invitaciones to authenticated;
grant all on public.invitaciones to service_role;

-- usuarios del equipo (admin + técnicos) que ocupan lugar en el plan, contando invitaciones pendientes
create or replace function private.equipo_ocupado(o bigint, excepto uuid default null) returns int language sql stable security definer set search_path = public
as $$ select (select count(*) from public.profiles where org_id = o and rol in ('admin','tecnico') and id is distinct from excepto)::int
           + (select count(*) from public.invitaciones i where i.org_id = o and i.usado_at is null and i.rol in ('admin','tecnico')
                and not exists (select 1 from public.profiles p where p.email = lower(i.email) and p.org_id = o))::int $$;

create or replace function private.limite_equipo() returns trigger language plpgsql security definer set search_path = public
as $$ declare mx int; begin
  if new.rol in ('admin','tecnico') and new.org_id is not null
     and (tg_op = 'INSERT' or old.rol not in ('admin','tecnico') or old.org_id is distinct from new.org_id) then
    select usuarios_max into mx from public.organizaciones where id = new.org_id;
    if (select count(*) from public.profiles where org_id = new.org_id and rol in ('admin','tecnico') and id <> new.id) >= mx then
      raise exception 'Tu plan permite % usuarios del equipo. Pide ampliar el plan para sumar otro.', mx using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists t_limite_equipo on public.profiles;
create trigger t_limite_equipo before insert or update on public.profiles for each row execute function private.limite_equipo();

-- alta de cuentas: por invitación, por ser contacto de una sola empresa, o queda pendiente
create or replace function public.nuevo_perfil() returns trigger language plpgsql security definer set search_path = public
as $$ declare inv public.invitaciones%rowtype; c public.contactos%rowtype; n int; primera boolean; begin
  primera := not exists (select 1 from public.profiles);
  select * into inv from public.invitaciones where lower(email) = lower(new.email) and usado_at is null order by id desc limit 1;
  if inv.id is not null then
    insert into public.profiles (id, email, nombre, rol, org_id, cliente_id)
    values (new.id, lower(new.email), split_part(new.email, '@', 1), inv.rol, inv.org_id, inv.cliente_id)
    on conflict (id) do nothing;
    update public.invitaciones set usado_at = now() where id = inv.id;
    return new;
  end if;
  select count(distinct org_id) into n from public.contactos where email = lower(new.email);
  if n = 1 then
    select * into c from public.contactos where email = lower(new.email) order by (cliente_id is null), id limit 1;
    insert into public.profiles (id, email, nombre, rol, org_id, cliente_id)
    values (new.id, lower(new.email), coalesce(c.nombre, split_part(new.email, '@', 1)), 'cliente', c.org_id, c.cliente_id)
    on conflict (id) do nothing;
    return new;
  end if;
  insert into public.profiles (id, email, nombre, rol, org_id)
  values (new.id, lower(new.email), split_part(new.email, '@', 1),
          case when primera then 'admin' else 'cliente' end,
          case when primera then (select min(id) from public.organizaciones) end)
  on conflict (id) do nothing;
  if primera then insert into private.superadmins (user_id) values (new.id) on conflict do nothing; end if;
  return new;
end $$;

-- una cuenta que ya existía toma su invitación al entrar (la app la llama al iniciar sesión)
create or replace function public.invitacion_aceptar() returns jsonb language plpgsql security definer set search_path = public
as $$ declare inv public.invitaciones%rowtype; yo public.profiles%rowtype; begin
  select * into yo from public.profiles where id = auth.uid();
  if yo.id is null then return jsonb_build_object('ok', false); end if;
  select * into inv from public.invitaciones where lower(email) = yo.email and usado_at is null
    and (yo.org_id is null or org_id = yo.org_id) order by id desc limit 1;
  if inv.id is null then return jsonb_build_object('ok', false); end if;
  perform set_config('velia.org_cambio', '1', true);
  update public.profiles set org_id = inv.org_id, rol = inv.rol, cliente_id = coalesce(inv.cliente_id, cliente_id) where id = yo.id;
  perform set_config('velia.org_cambio', '', true);
  update public.invitaciones set usado_at = now() where id = inv.id;
  return jsonb_build_object('ok', true, 'org', inv.org_id, 'rol', inv.rol);
end $$;

-- el administrador de una empresa invita a su equipo o a sus clientes
create or replace function public.invitar(p_email text, p_rol text, p_cliente bigint default null) returns jsonb
language plpgsql security definer set search_path = public
as $$ declare o bigint := public.mi_org(); mx int; e text := lower(trim(p_email)); otro public.profiles%rowtype; begin
  if public.mi_rol() is distinct from 'admin' or not public.mfa_ok() or o is null or not public.org_activa() then
    raise exception 'Solo un administrador puede invitar' using errcode = '42501'; end if;
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Correo no válido'; end if;
  if p_rol not in ('admin','tecnico','cliente') then raise exception 'Rol no válido'; end if;
  if p_rol = 'cliente' and not public.org_portal() then raise exception 'El portal de clientes no está incluido en tu plan'; end if;
  if p_cliente is not null and not exists (select 1 from public.clientes where id = p_cliente and org_id = o) then raise exception 'Empresa cliente no válida'; end if;
  select * into otro from public.profiles where email = e;
  if otro.org_id is not null and otro.org_id <> o then raise exception 'Ese correo ya pertenece a otra empresa'; end if;
  if p_rol in ('admin','tecnico') and (otro.id is null or otro.org_id is distinct from o or otro.rol not in ('admin','tecnico')) then
    select usuarios_max into mx from public.organizaciones where id = o;
    if private.equipo_ocupado(o) >= mx then raise exception 'Tu plan permite % usuarios del equipo. Pide ampliar el plan para sumar otro.', mx; end if;
  end if;
  update public.invitaciones set usado_at = now() where org_id = o and lower(email) = e and usado_at is null;
  insert into public.invitaciones (org_id, email, rol, cliente_id, creado_por) values (o, e, p_rol, p_cliente, auth.uid());
  perform private.anotar('usuarios', 'Invitación enviada', e || ' · ' || p_rol);
  return jsonb_build_object('ok', true, 'existe', otro.id is not null);
end $$;

-- ===== Panel Velia Admin (solo superadministradores) =====
create or replace function public.org_listar() returns jsonb language plpgsql stable security definer set search_path = public
as $$ begin
  if not public.es_superadmin() or not public.mfa_ok() then raise exception 'Sin permiso' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
    'id', o.id, 'nombre', o.nombre, 'slug', o.slug, 'plan', o.plan, 'usuarios_max', o.usuarios_max, 'portal', o.portal,
    'activa', o.activa, 'contacto_email', o.contacto_email, 'notas', o.notas, 'created_at', o.created_at,
    'usuarios', (select count(*) from public.profiles p where p.org_id = o.id and p.rol in ('admin','tecnico')),
    'clientes', (select count(*) from public.profiles p where p.org_id = o.id and p.rol = 'cliente'),
    'tickets', (select count(*) from public.tickets t where t.org_id = o.id),
    'invitaciones', (select count(*) from public.invitaciones i where i.org_id = o.id and i.usado_at is null)
  ) order by o.id) from public.organizaciones o), '[]');
end $$;

create or replace function public.org_crear(p jsonb) returns jsonb language plpgsql security definer set search_path = public
as $$ declare o bigint; e text := lower(trim(coalesce(p->>'admin_email', ''))); otro public.profiles%rowtype; begin
  if not public.es_superadmin() or not public.mfa_ok() then raise exception 'Sin permiso' using errcode = '42501'; end if;
  if coalesce(trim(p->>'nombre'), '') = '' then raise exception 'Falta el nombre de la empresa'; end if;
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Falta el correo del administrador'; end if;
  select * into otro from public.profiles where email = e;
  if otro.org_id is not null then raise exception 'Ese correo ya usa la app en otra empresa'; end if;
  insert into public.organizaciones (nombre, slug, plan, usuarios_max, portal, contacto_email, notas)
  values (trim(p->>'nombre'), nullif(lower(regexp_replace(trim(coalesce(p->>'slug', p->>'nombre')), '[^a-zA-Z0-9]+', '-', 'g')), ''),
          case when p->>'plan' = 'esencial' then 'esencial' else 'completo' end,
          greatest(2, coalesce(nullif(p->>'usuarios_max', '')::int, 2)), coalesce((p->>'portal')::boolean, false), e, p->>'notas')
  returning id into o;
  insert into public.invitaciones (org_id, email, rol, creado_por) values (o, e, 'admin', auth.uid());
  perform private.anotar('empresas', 'Empresa creada', trim(p->>'nombre') || ' · ' || e);
  return jsonb_build_object('id', o, 'existe', otro.id is not null);
end $$;

create or replace function public.org_actualizar(p_id bigint, p jsonb) returns void language plpgsql security definer set search_path = public
as $$ begin
  if not public.es_superadmin() or not public.mfa_ok() then raise exception 'Sin permiso' using errcode = '42501'; end if;
  if p ? 'usuarios_max' and (p->>'usuarios_max')::int < (select count(*) from public.profiles where org_id = p_id and rol in ('admin','tecnico')) then
    raise exception 'La empresa ya tiene más usuarios que ese límite';
  end if;
  update public.organizaciones set
    nombre = coalesce(nullif(trim(p->>'nombre'), ''), nombre),
    plan = case when p->>'plan' in ('esencial','completo') then p->>'plan' else plan end,
    usuarios_max = coalesce(nullif(p->>'usuarios_max', '')::int, usuarios_max),
    portal = coalesce((p->>'portal')::boolean, portal),
    activa = coalesce((p->>'activa')::boolean, activa),
    notas = case when p ? 'notas' then p->>'notas' else notas end
  where id = p_id;
  if not found then raise exception 'Empresa no encontrada'; end if;
  perform private.anotar('empresas', 'Empresa modificada', (select nombre from public.organizaciones where id = p_id) || ' · ' || p::text);
end $$;

alter table public.organizaciones enable row level security;
drop policy if exists "org propia" on public.organizaciones;
create policy "org propia" on public.organizaciones for select to authenticated using (id = public.mi_org());
revoke all on public.organizaciones from anon, authenticated;
grant select on public.organizaciones to authenticated;
grant all on public.organizaciones to service_role;

-- ===== Archivos de tickets: el equipo solo accede a los tickets de su empresa =====
do $$ begin
  drop policy if exists "tickets archivos ver" on storage.objects;
  create policy "tickets archivos ver" on storage.objects for select to authenticated
    using (bucket_id = 'tickets' and public.mfa_ok()
      and exists (select 1 from public.tickets t where t.id::text = (storage.foldername(name))[1])
      and (public.es_staff() or (storage.foldername(name))[2] = 'pub'));
  drop policy if exists "tickets archivos subir" on storage.objects;
  create policy "tickets archivos subir" on storage.objects for insert to authenticated
    with check (bucket_id = 'tickets' and public.mfa_ok() and (storage.foldername(name))[2] in ('pub', 'int')
      and exists (select 1 from public.tickets t where t.id::text = (storage.foldername(name))[1])
      and (public.es_staff() or (storage.foldername(name))[2] = 'pub'));
  drop policy if exists "tickets archivos borrar" on storage.objects;
  create policy "tickets archivos borrar" on storage.objects for delete to authenticated
    using (bucket_id = 'tickets' and public.mfa_ok() and public.mi_rol() = 'admin'
      and exists (select 1 from public.tickets t where t.id::text = (storage.foldername(name))[1]));
exception when insufficient_privilege then
  raise warning 'No se pudieron actualizar los permisos de archivos de tickets.';
end $$;

-- ===== Permisos de ejecución =====
revoke all on function public.org_listar(), public.org_crear(jsonb), public.org_actualizar(bigint, jsonb),
  public.invitar(text, text, bigint), public.invitacion_aceptar(), public.mi_org_info() from public, anon;
grant execute on function public.mi_org(), public.org_actual(), public.es_superadmin(), public.org_activa(), public.org_completo(),
  public.org_portal(), public.mi_org_info(), public.invitacion_aceptar(), public.invitar(text, text, bigint),
  public.org_listar(), public.org_crear(jsonb), public.org_actualizar(bigint, jsonb) to authenticated;
grant execute on function public.mi_org(), public.org_actual(), public.org_activa(), public.org_completo(), public.org_portal() to service_role;
