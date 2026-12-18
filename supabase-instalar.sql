-- =====================================================================
-- Velia · Presupuestos y tickets — instalación completa en Supabase
-- Pegar todo en Supabase → SQL Editor → New query → Run.
-- Se puede volver a ejecutar sin perder datos (para actualizar).
-- =====================================================================

-- ===== Presupuestos: un "cofre" cifrado por usuario =====
create table if not exists public.vaults (
  user_id uuid primary key references auth.users(id) on delete cascade,
  box jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.vaults enable row level security;
drop policy if exists "leer propio" on public.vaults;
create policy "leer propio" on public.vaults for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists "crear propio" on public.vaults;
create policy "crear propio" on public.vaults for insert to authenticated
  with check ((select auth.uid()) = user_id);
drop policy if exists "actualizar propio" on public.vaults;
create policy "actualizar propio" on public.vaults for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
-- Verificación en dos pasos exigida también en el servidor.
-- Supabase no siempre deja leer auth.mfa_factors, así que la app registra aquí quién la activó
-- (solo con una sesión ya verificada con el código, aal2, se puede marcar o desmarcar).
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table if not exists private.mfa_usuarios (user_id uuid primary key references auth.users(id) on delete cascade,
  desde timestamptz not null default now());
create or replace function public.mfa_ok() returns boolean language plpgsql stable security definer set search_path = public
as $$ declare tiene boolean := false; begin
  if coalesce(auth.jwt()->>'aal','') = 'aal2' then return true; end if;
  if exists (select 1 from private.mfa_usuarios where user_id = auth.uid()) then return false; end if;
  begin
    select exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified') into tiene;
  exception when insufficient_privilege or undefined_table then tiene := false;
  end;
  return not tiene;
end $$;
create or replace function public.mfa_marcar() returns void language plpgsql security definer set search_path = public
as $$ begin
  if coalesce(auth.jwt()->>'aal','') <> 'aal2' then raise exception 'Se necesita el código de verificación' using errcode = '42501'; end if;
  insert into private.mfa_usuarios (user_id) values (auth.uid()) on conflict (user_id) do nothing;
end $$;
create or replace function public.mfa_desmarcar() returns void language plpgsql security definer set search_path = public
as $$ begin
  if coalesce(auth.jwt()->>'aal','') <> 'aal2' then raise exception 'Se necesita el código de verificación' using errcode = '42501'; end if;
  delete from private.mfa_usuarios where user_id = auth.uid();
end $$;
drop policy if exists "exigir MFA si está activo" on public.vaults;
create policy "exigir MFA si está activo" on public.vaults as restrictive to authenticated
  using (public.mfa_ok()) with check (public.mfa_ok());

-- Velia · Tickets (incidentes I-AAAA-NNNN y requerimientos R-AAAA-NNNN)

-- ===== Perfiles y roles =====
create table if not exists public.clientes (
  id bigint generated always as identity primary key,
  nombre text not null,
  contacto text, email text, telefono text, direccion text,
  created_at timestamptz not null default now()
);

create table if not exists public.contactos (
  id bigint generated always as identity primary key,
  cliente_id bigint references public.clientes(id) on delete cascade,
  nombre text,
  email text not null,
  telefono text,
  created_at timestamptz not null default now(),
  unique (cliente_id, email)
);
alter table public.clientes add column if not exists rut text;
alter table public.contactos add column if not exists documento text;

alter table public.contactos alter column cliente_id drop not null;
create unique index if not exists contactos_particular_email on public.contactos (email) where cliente_id is null;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  nombre text,
  rol text not null default 'cliente' check (rol in ('admin','tecnico','cliente')),
  cliente_id bigint references public.clientes(id) on delete set null,
  created_at timestamptz not null default now()
);

create or replace function public.mi_rol() returns text language sql stable security definer set search_path = public
as $$ select rol from public.profiles where id = auth.uid() $$;
create or replace function public.mi_cliente() returns bigint language sql stable security definer set search_path = public
as $$ select cliente_id from public.profiles where id = auth.uid() $$;
create or replace function public.es_staff() returns boolean language sql stable security definer set search_path = public
as $$ select coalesce((select rol in ('admin','tecnico') from public.profiles where id = auth.uid()), false) $$;
-- contactos que corresponden al usuario (por su correo), con o sin empresa
create or replace function public.mis_contactos() returns bigint[] language sql stable security definer set search_path = public
as $$ select coalesce(array_agg(c.id), '{}') from public.contactos c where c.email = (select lower(email) from public.profiles where id = auth.uid()) $$;
-- cliente autorizado: vinculado a una empresa o registrado como contacto
create or replace function public.cliente_autorizado() returns boolean language sql stable security definer set search_path = public
as $$ select public.mi_cliente() is not null or cardinality(public.mis_contactos()) > 0 $$;
-- si el usuario activó el código del celular, exigirlo también en el servidor

-- perfil automático al crear una cuenta: el primero es admin, el resto cliente (pendiente de vincular)
create or replace function public.nuevo_perfil() returns trigger language plpgsql security definer set search_path = public
as $$ declare c public.contactos%rowtype; begin
  select * into c from public.contactos where email = lower(new.email) order by id limit 1;
  insert into public.profiles (id, email, nombre, rol, cliente_id)
  values (new.id, lower(new.email), coalesce(c.nombre, split_part(new.email, '@', 1)),
          case when c.id is null and not exists (select 1 from public.profiles where rol = 'admin') then 'admin' else 'cliente' end,
          c.cliente_id)
  on conflict (id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.nuevo_perfil();

-- cuentas que ya existían
insert into public.profiles (id, email, nombre, rol)
select u.id, lower(u.email), split_part(u.email, '@', 1), 'cliente' from auth.users u
on conflict (id) do nothing;
update public.profiles set rol = 'admin'
where id = (select u.id from auth.users u order by u.created_at limit 1)
  and not exists (select 1 from public.profiles where rol = 'admin');

-- ===== Tickets =====
create table if not exists public.ticket_seq (
  tipo char(1) not null, anio int not null, ultimo int not null default 0,
  primary key (tipo, anio)
);

create table if not exists public.tickets (
  id bigint generated always as identity primary key,
  numero text unique,
  tipo char(1) not null check (tipo in ('I','R')),
  anio int, seq int,
  titulo text not null,
  descripcion text,
  categoria text,
  estado text not null default 'nuevo' check (estado in ('nuevo','en_curso','en_espera','resuelto','cerrado')),
  prioridad text not null default 'media' check (prioridad in ('baja','media','alta','critica')),
  cliente_id bigint references public.clientes(id) on delete set null,
  cliente_nombre text,
  solicitante_id uuid references auth.users(id) on delete set null,
  solicitante_nombre text,
  asignado_id uuid references auth.users(id) on delete set null,
  asignado_nombre text,
  presupuesto text,
  destinatarios bigint[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resuelto_at timestamptz
);
alter table public.tickets add column if not exists destinatarios bigint[] not null default '{}';
alter table public.tickets add column if not exists contacto_id bigint references public.contactos(id) on delete set null;
create index if not exists tickets_cliente on public.tickets (cliente_id);
create index if not exists tickets_updated on public.tickets (updated_at desc);

create table if not exists public.ticket_notas (
  id bigint generated always as identity primary key,
  ticket_id bigint not null references public.tickets(id) on delete cascade,
  autor_id uuid references auth.users(id) on delete set null,
  autor_nombre text,
  tipo text not null default 'comentario' check (tipo in ('comentario','interna','evento')),
  texto text not null,
  avisado boolean not null default false,
  aviso text,
  created_at timestamptz not null default now()
);
alter table public.ticket_notas add column if not exists avisado boolean not null default false;
alter table public.ticket_notas add column if not exists aviso text;
create index if not exists notas_ticket on public.ticket_notas (ticket_id, created_at);

-- número R-2026-0001 / I-2026-0001 (cuenta nueva cada año, hora de Uruguay)
-- solo contactos de la empresa del ticket (o el particular del ticket)
create or replace function public.filtrar_destinatarios(d bigint[], cli bigint, con bigint) returns bigint[] language sql stable security definer set search_path = public
as $$ select coalesce(array(select id from public.contactos where id = any(coalesce(d, '{}'))
          and ((cli is not null and cliente_id = cli) or (cli is null and con is not null and id = con)) order by id), '{}') $$;

create or replace function public.ticket_nuevo() returns trigger language plpgsql security definer set search_path = public
as $$ declare n int; begin
  if public.mi_rol() = 'cliente' then
    new.cliente_id := public.mi_cliente(); new.asignado_id := null; new.estado := 'nuevo'; new.presupuesto := null;
    new.contacto_id := case when new.cliente_id is null then
      (select id from public.contactos where id = any(public.mis_contactos()) and cliente_id is null order by id limit 1) end;
    new.destinatarios := coalesce(array(select id from public.contactos where id = any(public.mis_contactos())
                           and cliente_id is not distinct from new.cliente_id order by id), '{}');
  end if;
  if new.cliente_id is not null then new.contacto_id := null; end if;
  new.solicitante_id := auth.uid();
  new.solicitante_nombre := (select nombre from public.profiles where id = auth.uid());
  new.cliente_nombre := coalesce((select nombre from public.clientes where id = new.cliente_id),
                                 (select coalesce(nombre, email) from public.contactos where id = new.contacto_id),
                                 case when public.es_staff() then nullif(trim(new.cliente_nombre), '') end);
  new.asignado_nombre := (select nombre from public.profiles where id = new.asignado_id);
  new.destinatarios := public.filtrar_destinatarios(new.destinatarios, new.cliente_id, new.contacto_id);
  new.anio := extract(year from (now() at time zone 'America/Montevideo'))::int;
  insert into public.ticket_seq (tipo, anio, ultimo) values (new.tipo, new.anio, 1)
  on conflict (tipo, anio) do update set ultimo = public.ticket_seq.ultimo + 1
  returning ultimo into n;
  new.seq := n;
  new.numero := new.tipo || '-' || new.anio || '-' || lpad(n::text, 4, '0');
  new.created_at := now(); new.updated_at := now();
  return new;
end $$;
drop trigger if exists t_ticket_nuevo on public.tickets;
create trigger t_ticket_nuevo before insert on public.tickets for each row execute function public.ticket_nuevo();

create or replace function public.ticket_creado() returns trigger language plpgsql security definer set search_path = public
as $$ begin
  insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
  values (new.id, auth.uid(), coalesce(new.solicitante_nombre, 'Sistema'), 'evento',
          case new.tipo when 'I' then 'Incidente creado' else 'Requerimiento creado' end);
  return new;
end $$;
drop trigger if exists t_ticket_creado on public.tickets;
create trigger t_ticket_creado after insert on public.tickets for each row execute function public.ticket_creado();

-- historial automático de cambios
create or replace function public.ticket_cambios() returns trigger language plpgsql security definer set search_path = public
as $$ declare quien text := coalesce((select nombre from public.profiles where id = auth.uid()), 'Sistema');
begin
  new.numero := old.numero; new.tipo := old.tipo; new.anio := old.anio; new.seq := old.seq;
  new.created_at := old.created_at; new.solicitante_id := old.solicitante_id; new.solicitante_nombre := old.solicitante_nombre;
  new.updated_at := now();
  if new.cliente_id is not null then new.contacto_id := null; end if;
  if new.cliente_id is distinct from old.cliente_id or new.contacto_id is distinct from old.contacto_id then
    new.cliente_nombre := coalesce((select nombre from public.clientes where id = new.cliente_id),
                                   (select coalesce(nombre, email) from public.contactos where id = new.contacto_id));
    insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
    values (new.id, auth.uid(), quien, 'evento', 'Cliente: ' || coalesce(new.cliente_nombre, 'sin cliente'));
  end if;
  if new.destinatarios is distinct from old.destinatarios or new.cliente_id is distinct from old.cliente_id or new.contacto_id is distinct from old.contacto_id then
    new.destinatarios := public.filtrar_destinatarios(new.destinatarios, new.cliente_id, new.contacto_id);
    if new.destinatarios is distinct from old.destinatarios then
      insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
      values (new.id, auth.uid(), quien, 'evento', 'Avisar a: ' || coalesce((select string_agg(coalesce(nombre, email), ', ' order by id) from public.contactos where id = any(new.destinatarios)), 'nadie'));
    end if;
  end if;
  if new.asignado_id is distinct from old.asignado_id then
    new.asignado_nombre := (select nombre from public.profiles where id = new.asignado_id);
    insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
    values (new.id, auth.uid(), quien, 'evento', 'Asignado a ' || coalesce(new.asignado_nombre, 'nadie'));
  end if;
  if new.estado is distinct from old.estado then
    if new.estado in ('resuelto','cerrado') and old.resuelto_at is null then new.resuelto_at := now(); end if;
    if new.estado not in ('resuelto','cerrado') then new.resuelto_at := null; end if;
    insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
    values (new.id, auth.uid(), quien, 'evento', 'Estado: ' || replace(old.estado,'_',' ') || ' → ' || replace(new.estado,'_',' '));
  end if;
  if new.prioridad is distinct from old.prioridad then
    insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
    values (new.id, auth.uid(), quien, 'evento', 'Prioridad: ' || old.prioridad || ' → ' || new.prioridad);
  end if;
  if new.presupuesto is distinct from old.presupuesto and new.presupuesto is not null then
    insert into public.ticket_notas (ticket_id, autor_id, autor_nombre, tipo, texto)
    values (new.id, auth.uid(), quien, 'evento', 'Presupuesto Nº ' || new.presupuesto || ' creado');
  end if;
  return new;
end $$;
drop trigger if exists t_ticket_cambios on public.tickets;
create trigger t_ticket_cambios before update on public.tickets for each row execute function public.ticket_cambios();

create or replace function public.nota_nueva() returns trigger language plpgsql security definer set search_path = public
as $$ begin
  if new.tipo <> 'evento' then
    new.autor_id := auth.uid();
    new.autor_nombre := coalesce((select nombre from public.profiles where id = auth.uid()),
                                 case when auth.uid() is null then new.autor_nombre end);
  end if;
  new.avisado := false; new.aviso := null;
  new.created_at := now();
  return new;
end $$;
drop trigger if exists t_nota_nueva on public.ticket_notas;
create trigger t_nota_nueva before insert on public.ticket_notas for each row execute function public.nota_nueva();

create or replace function public.nota_toca_ticket() returns trigger language plpgsql security definer set search_path = public
as $$ begin
  if new.tipo <> 'evento' then update public.tickets set updated_at = now() where id = new.ticket_id; end if;
  return new;
end $$;
drop trigger if exists t_nota_toca on public.ticket_notas;
create trigger t_nota_toca after insert on public.ticket_notas for each row execute function public.nota_toca_ticket();

-- contactos: correo en minúsculas y vínculo automático con cuentas de cliente pendientes
create or replace function public.contacto_guardar() returns trigger language plpgsql security definer set search_path = public
as $$ begin
  new.email := lower(trim(new.email));
  return new;
end $$;
drop trigger if exists t_contacto_guardar on public.contactos;
create trigger t_contacto_guardar before insert or update on public.contactos for each row execute function public.contacto_guardar();
create or replace function public.contacto_vincular() returns trigger language plpgsql security definer set search_path = public
as $$ begin
  update public.profiles set cliente_id = new.cliente_id, nombre = coalesce(new.nombre, nombre)
  where new.cliente_id is not null and email = new.email and rol = 'cliente' and cliente_id is null;
  return new;
end $$;
drop trigger if exists t_contacto_vincular on public.contactos;
create trigger t_contacto_vincular after insert or update on public.contactos for each row execute function public.contacto_vincular();

-- ===== Avisos por correo =====
-- Cada nota visible para el cliente (comentario o evento) llama a la función notificar-ticket.
-- La dirección y la clave se guardan en private.config (fuera del alcance de la app).
create extension if not exists pg_net with schema extensions;
create schema if not exists private;
create table if not exists private.config (k text primary key, v text not null);
-- Servidor de correo (SMTP) configurable desde la app (Mi empresa → Correo). Solo administradores.
create or replace function public.correo_config() returns jsonb language plpgsql stable security definer set search_path = public
as $$ declare r jsonb := '{}'; begin
  if public.mi_rol() is distinct from 'admin' or not public.mfa_ok() then raise exception 'Solo un administrador puede ver la configuración de correo' using errcode = '42501'; end if;
  select coalesce(jsonb_object_agg(k, v), '{}') into r from private.config
   where k in ('smtp_host','smtp_port','smtp_secure','smtp_user','smtp_from','smtp_actualizado','smtp_probado');
  return jsonb_build_object('host', r->>'smtp_host', 'port', coalesce((r->>'smtp_port')::int, 465), 'secure', coalesce(r->>'smtp_secure','ssl'),
    'user', r->>'smtp_user', 'from', r->>'smtp_from', 'actualizado', r->>'smtp_actualizado', 'probado', r->>'smtp_probado',
    'tiene_clave', exists (select 1 from private.config where k = 'smtp_pass' and v <> ''));
end $$;
create or replace function public.correo_guardar(cfg jsonb) returns void language plpgsql security definer set search_path = public
as $$ begin
  if public.mi_rol() is distinct from 'admin' or not public.mfa_ok() then raise exception 'Solo un administrador puede cambiar la configuración de correo' using errcode = '42501'; end if;
  if coalesce(trim(cfg->>'host'),'') = '' or coalesce(trim(cfg->>'user'),'') = '' then raise exception 'Faltan el servidor o el usuario'; end if;
  insert into private.config (k, v) values
    ('smtp_host', trim(cfg->>'host')), ('smtp_port', coalesce(nullif(cfg->>'port',''),'465')),
    ('smtp_secure', case when cfg->>'secure' = 'starttls' then 'starttls' else 'ssl' end),
    ('smtp_user', trim(cfg->>'user')), ('smtp_from', coalesce(nullif(trim(cfg->>'from'),''), trim(cfg->>'user'))),
    ('smtp_actualizado', now()::text)
  on conflict (k) do update set v = excluded.v;
  if coalesce(cfg->>'pass','') <> '' then
    insert into private.config (k, v) values ('smtp_pass', cfg->>'pass') on conflict (k) do update set v = excluded.v;
  end if;
  if coalesce((cfg->>'probado')::boolean, false) then
    insert into private.config (k, v) values ('smtp_probado', now()::text) on conflict (k) do update set v = excluded.v;
  else delete from private.config where k = 'smtp_probado'; end if;
end $$;
-- solo para la función de avisos (service_role): devuelve también la contraseña
create or replace function public.correo_smtp_servicio() returns jsonb language plpgsql stable security definer set search_path = public
as $$ begin
  return (select coalesce(jsonb_object_agg(k, v), '{}') from private.config where k like 'smtp\_%');
end $$;
revoke all on function public.correo_config(), public.correo_guardar(jsonb), public.correo_smtp_servicio() from public, anon, authenticated;
grant execute on function public.correo_config(), public.correo_guardar(jsonb) to authenticated;
grant execute on function public.correo_smtp_servicio() to service_role;
revoke all on schema private from public, anon, authenticated;
create or replace function public.nota_avisar() returns trigger language plpgsql security definer set search_path = public
as $$ declare u text; s text; begin
  if new.tipo = 'interna' then return new; end if;
  select v into u from private.config where k = 'notif_url';
  select v into s from private.config where k = 'notif_secret';
  if u is null or s is null then return new; end if;
  perform net.http_post(url := u, body := jsonb_build_object('nota_id', new.id),
                        headers := jsonb_build_object('Content-Type', 'application/json', 'x-vigia-secret', s));
  return new;
end $$;
drop trigger if exists t_nota_avisar on public.ticket_notas;
create trigger t_nota_avisar after insert on public.ticket_notas for each row execute function public.nota_avisar();

-- ===== Permisos (RLS) =====
alter table public.clientes enable row level security;
alter table public.profiles enable row level security;
alter table public.tickets enable row level security;
alter table public.ticket_notas enable row level security;
alter table public.ticket_seq enable row level security;
alter table public.contactos enable row level security;

drop policy if exists "contactos ver" on public.contactos;
create policy "contactos ver" on public.contactos for select to authenticated
  using (public.es_staff() or cliente_id = public.mi_cliente() or id = any(public.mis_contactos()));
drop policy if exists "contactos alta" on public.contactos;
create policy "contactos alta" on public.contactos for insert to authenticated with check (public.es_staff());
drop policy if exists "contactos editar" on public.contactos;
create policy "contactos editar" on public.contactos for update to authenticated using (public.es_staff()) with check (public.es_staff());
drop policy if exists "contactos borrar" on public.contactos;
create policy "contactos borrar" on public.contactos for delete to authenticated using (public.es_staff());
drop policy if exists "mfa contactos" on public.contactos;
create policy "mfa contactos" on public.contactos as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok());

-- perfiles: cada uno ve el suyo, el equipo ve todos; solo el admin cambia roles
drop policy if exists "perfil ver" on public.profiles;
create policy "perfil ver" on public.profiles for select to authenticated
  using (id = (select auth.uid()) or public.es_staff());
drop policy if exists "perfil propio editar" on public.profiles;
create policy "perfil propio editar" on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()) and rol = public.mi_rol() and cliente_id is not distinct from public.mi_cliente());
drop policy if exists "perfil admin editar" on public.profiles;
create policy "perfil admin editar" on public.profiles for update to authenticated
  using (public.mi_rol() = 'admin') with check (public.mi_rol() = 'admin');

-- clientes: el equipo gestiona; cada cliente ve su empresa
drop policy if exists "clientes ver" on public.clientes;
create policy "clientes ver" on public.clientes for select to authenticated
  using (public.es_staff() or id = public.mi_cliente());
drop policy if exists "clientes alta" on public.clientes;
create policy "clientes alta" on public.clientes for insert to authenticated with check (public.es_staff());
drop policy if exists "clientes editar" on public.clientes;
create policy "clientes editar" on public.clientes for update to authenticated using (public.es_staff()) with check (public.es_staff());

-- tickets: el equipo ve y edita todos; el cliente ve los de su empresa y puede abrir nuevos
drop policy if exists "tickets ver" on public.tickets;
create policy "tickets ver" on public.tickets for select to authenticated
  using (public.es_staff() or (cliente_id is not null and cliente_id = public.mi_cliente())
         or solicitante_id = (select auth.uid()) or (contacto_id is not null and contacto_id = any(public.mis_contactos())));
drop policy if exists "tickets alta" on public.tickets;
create policy "tickets alta" on public.tickets for insert to authenticated
  with check (public.es_staff() or (public.mi_rol() = 'cliente' and public.cliente_autorizado()));
drop policy if exists "tickets editar" on public.tickets;
create policy "tickets editar" on public.tickets for update to authenticated
  using (public.es_staff()) with check (public.es_staff());

-- notas: el cliente no ve las internas y solo agrega comentarios en sus tickets
drop policy if exists "notas ver" on public.ticket_notas;
create policy "notas ver" on public.ticket_notas for select to authenticated
  using (public.es_staff() or (tipo <> 'interna' and exists (select 1 from public.tickets t where t.id = ticket_id)));
drop policy if exists "notas alta" on public.ticket_notas;
create policy "notas alta" on public.ticket_notas for insert to authenticated
  with check ((public.es_staff() and tipo in ('comentario','interna')) or (tipo = 'comentario' and exists (
    select 1 from public.tickets t where t.id = ticket_id)));

-- código del celular obligatorio si está activado
drop policy if exists "mfa perfiles" on public.profiles;
create policy "mfa perfiles" on public.profiles as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok());
drop policy if exists "mfa clientes" on public.clientes;
create policy "mfa clientes" on public.clientes as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok());
drop policy if exists "mfa tickets" on public.tickets;
create policy "mfa tickets" on public.tickets as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok());
drop policy if exists "mfa notas" on public.ticket_notas;
create policy "mfa notas" on public.ticket_notas as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok());

-- ===== Acceso de la app (Data API) =====
-- Los proyectos nuevos de Supabase ya no dan acceso automático a las tablas: hay que otorgarlo.
-- Solo a usuarios con sesión (authenticated); las políticas RLS de arriba deciden qué ve cada uno.
grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on public.vaults, public.clientes, public.contactos, public.profiles,
  public.tickets, public.ticket_notas to authenticated, service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;
grant execute on function public.mfa_marcar(), public.mfa_desmarcar() to authenticated;
grant execute on function public.mi_rol(), public.mi_cliente(), public.es_staff(), public.mfa_ok(),
  public.mis_contactos(), public.cliente_autorizado(), public.filtrar_destinatarios(bigint[], bigint, bigint) to authenticated, service_role;

-- ===== Aprobación de presupuestos por enlace =====
-- Al enviar un presupuesto con enlace, se guarda una copia de la hoja (lo mismo que recibe el cliente en el PDF)
-- con un token secreto. Solo quien tenga el enlace puede verla y responder; el resto de los datos sigue cifrado.
create table if not exists public.aprobaciones (
  id bigint generated always as identity primary key,
  token text unique not null,
  numero text not null,
  cliente text,
  total text,
  html text not null,
  vence date,
  ticket text,
  estado text not null default 'pendiente' check (estado in ('pendiente','aprobado','rechazado','anulado')),
  respuesta_nombre text,
  respuesta_comentario text,
  respondido_at timestamptz,
  sincronizado boolean not null default false,
  creado_por uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists aprobaciones_numero on public.aprobaciones (numero);
alter table public.aprobaciones enable row level security;
drop policy if exists "aprobaciones equipo ver" on public.aprobaciones;
create policy "aprobaciones equipo ver" on public.aprobaciones for select to authenticated using (public.es_staff());
drop policy if exists "aprobaciones equipo marcar" on public.aprobaciones;
create policy "aprobaciones equipo marcar" on public.aprobaciones for update to authenticated using (public.es_staff()) with check (public.es_staff());
drop policy if exists "mfa aprobaciones" on public.aprobaciones;
create policy "mfa aprobaciones" on public.aprobaciones as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok());

-- el equipo crea el enlace (anula los enlaces pendientes anteriores del mismo presupuesto)
create or replace function public.aprobacion_crear(p jsonb) returns text language plpgsql security definer set search_path = public
as $$ declare t text; begin
  if not public.es_staff() or not public.mfa_ok() then raise exception 'Solo el equipo puede crear enlaces de aprobación' using errcode = '42501'; end if;
  if coalesce(trim(p->>'numero'), '') = '' or coalesce(p->>'html', '') = '' then raise exception 'Faltan datos del presupuesto'; end if;
  if length(p->>'html') > 2000000 then raise exception 'El presupuesto es demasiado grande'; end if;
  update public.aprobaciones set estado = 'anulado' where numero = trim(p->>'numero') and estado = 'pendiente' and creado_por = auth.uid();
  t := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.aprobaciones (token, numero, cliente, total, html, vence, ticket, creado_por)
  values (t, trim(p->>'numero'), left(p->>'cliente', 200), left(p->>'total', 60), p->>'html',
          nullif(p->>'vence', '')::date, nullif(trim(coalesce(p->>'ticket', '')), ''), auth.uid());
  return t;
end $$;

-- el cliente (sin cuenta) ve el presupuesto con el token
create or replace function public.aprobacion_ver(t text) returns jsonb language sql stable security definer set search_path = public
as $$ select jsonb_build_object('numero', numero, 'cliente', cliente, 'total', total, 'html', html, 'vence', vence,
            'estado', estado, 'respuesta_nombre', respuesta_nombre, 'respondido_at', respondido_at,
            'vencido', vence is not null and vence < (now() at time zone 'America/Montevideo')::date)
     from public.aprobaciones where token = t and length(t) >= 40 $$;

-- el cliente aprueba o rechaza (una sola vez, antes del vencimiento)
create or replace function public.aprobacion_responder(t text, decision text, nombre text, comentario text) returns jsonb
language plpgsql security definer set search_path = public
as $$ declare a public.aprobaciones; begin
  if decision not in ('aprobado', 'rechazado') then raise exception 'Respuesta no válida'; end if;
  if coalesce(trim(nombre), '') = '' then raise exception 'Escribe tu nombre'; end if;
  select * into a from public.aprobaciones where token = t and length(t) >= 40 for update;
  if not found then raise exception 'El enlace no es válido'; end if;
  if a.estado = 'anulado' then raise exception 'Este presupuesto fue reemplazado por una versión más nueva. Revisa el último correo recibido.'; end if;
  if a.estado <> 'pendiente' then raise exception 'Este presupuesto ya fue respondido'; end if;
  if a.vence is not null and a.vence < (now() at time zone 'America/Montevideo')::date then raise exception 'El presupuesto venció. Pide uno actualizado.'; end if;
  update public.aprobaciones set estado = decision, respuesta_nombre = left(trim(nombre), 120),
    respuesta_comentario = nullif(left(trim(coalesce(comentario, '')), 2000), ''), respondido_at = now()
  where id = a.id;
  return jsonb_build_object('estado', decision);
end $$;

-- aviso al equipo cuando el cliente responde
create or replace function public.aprobacion_avisar() returns trigger language plpgsql security definer set search_path = public
as $$ declare u text; s text; begin
  if new.estado is not distinct from old.estado or new.estado not in ('aprobado', 'rechazado') then return new; end if;
  select v into u from private.config where k = 'notif_url';
  select v into s from private.config where k = 'notif_secret';
  if u is null or s is null then return new; end if;
  perform net.http_post(url := u, body := jsonb_build_object('aprobacion_id', new.id),
                        headers := jsonb_build_object('Content-Type', 'application/json', 'x-vigia-secret', s));
  return new;
end $$;
drop trigger if exists t_aprobacion_avisar on public.aprobaciones;
create trigger t_aprobacion_avisar after update on public.aprobaciones for each row execute function public.aprobacion_avisar();

grant usage on schema public to anon;
grant select, update on public.aprobaciones to authenticated, service_role;
revoke all on function public.aprobacion_crear(jsonb), public.aprobacion_ver(text), public.aprobacion_responder(text, text, text, text) from public;
grant execute on function public.aprobacion_crear(jsonb) to authenticated;
grant execute on function public.aprobacion_ver(text), public.aprobacion_responder(text, text, text, text) to anon, authenticated;
