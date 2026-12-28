-- Velia · Clientes potenciales (tabla "prospectos"): empresas a contactar, encontradas y verificadas por la función "prospectos".
-- Ejecutar completo en Supabase → SQL Editor. Se puede volver a ejecutar sin perder datos.
-- Requiere las tablas profiles y clientes (supabase-instalar.sql).

create table if not exists public.prospectos (
  id bigint generated always as identity primary key,
  nombre text not null check (char_length(nombre) between 1 and 160),
  rubro text not null,
  nicho text not null default '',
  zona text not null default '',
  web text not null default '',
  actividad text not null default '',
  activa boolean not null default false,
  datos jsonb not null default '{}',
  senales jsonb not null default '[]',
  proveedor jsonb,
  servicios text[] not null default '{}',
  etapa text not null default 'Nueva' check (etapa in ('Nueva','Por contactar','Contactada','Reunión','Presupuestada','Ganada','Descartada','No contactar')),
  proximo date,
  notas text not null default '',
  borradores jsonb not null default '{}',
  cliente_id bigint references public.clientes(id) on delete set null,
  verificada date not null default current_date,
  creado_por uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.prospectos add column if not exists borradores jsonb not null default '{}';
alter table public.prospectos add column if not exists crm_id text; -- prospecto del CRM al que se pasó
create table if not exists public.prospectos_excluidos (nombre text primary key check (char_length(nombre) between 1 and 160));

-- Historial de contactos: los correos los anota la función al enviarlos; los de WhatsApp, la app cuando confirmas que lo enviaste.
create table if not exists public.prospectos_contactos (
  id bigint generated always as identity primary key,
  prospecto_id bigint not null references public.prospectos(id) on delete cascade,
  canal text not null check (canal in ('correo','whatsapp')),
  destino text not null check (char_length(destino) between 3 and 200),
  asunto text not null default '',
  texto text not null check (char_length(texto) between 1 and 6000),
  usuario text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists prospectos_contactos_idx on public.prospectos_contactos (prospecto_id, created_at desc);
create table if not exists public.prospectos_plantillas (
  canal text primary key check (canal in ('correo','whatsapp')),
  asunto text not null default '' check (char_length(asunto) <= 200),
  texto text not null check (char_length(texto) between 1 and 6000)
);

create or replace function public.prospectos_tocar() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists prospectos_tocar on public.prospectos;
create trigger prospectos_tocar before update on public.prospectos for each row execute function public.prospectos_tocar();

-- Rol «marketing»: solo usa Clientes potenciales. Se agrega a los roles permitidos en profiles.
-- Si después ejecutas otro supabase-instalar.sql, vuelve a ejecutar este archivo.
do $$
declare c record; t oid;
begin
  select a.atttypid into t from pg_attribute a where a.attrelid = 'public.profiles'::regclass and a.attname = 'rol';
  if (select typtype from pg_type where oid = t) = 'e' then
    execute format('alter type %s add value if not exists %L', t::regtype, 'marketing');
  else
    for c in select k.conname from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attname = 'rol'
      where k.conrelid = 'public.profiles'::regclass and k.contype = 'c' and k.conkey = array[a.attnum]
        and pg_get_constraintdef(k.oid) not like '%marketing%' loop
      execute format('alter table public.profiles drop constraint %I', c.conname);
      execute format('alter table public.profiles add constraint %I check (rol in (''admin'',''tecnico'',''marketing'',''cliente''))', c.conname);
    end loop;
  end if;
end $$;

-- Administradores y marketing. Corre con los permisos de quien consulta, así que
-- pasa por las reglas de profiles (incluido el código del celular).
create or replace function public.prospectos_puede() returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (select 1 from public.profiles p where p.id = auth.uid() and p.rol::text in ('admin','marketing'));
$$;
revoke all on function public.prospectos_puede() from public, anon;
grant execute on function public.prospectos_puede() to authenticated, service_role;
alter table public.prospectos enable row level security;
alter table public.prospectos_excluidos enable row level security;
alter table public.prospectos_contactos enable row level security;
alter table public.prospectos_plantillas enable row level security;
revoke all on public.prospectos, public.prospectos_excluidos, public.prospectos_contactos, public.prospectos_plantillas from anon, authenticated;
grant select, insert, update, delete on public.prospectos, public.prospectos_excluidos, public.prospectos_plantillas to authenticated;
grant select, insert on public.prospectos_contactos to authenticated;
grant select, insert, update, delete on public.prospectos, public.prospectos_excluidos, public.prospectos_contactos, public.prospectos_plantillas to service_role;
drop policy if exists prospectos_admin on public.prospectos;
create policy prospectos_admin on public.prospectos for all to authenticated
  using ((select public.prospectos_puede()))
  with check ((select public.prospectos_puede()));
drop policy if exists prospectos_excluidos_admin on public.prospectos_excluidos;
create policy prospectos_excluidos_admin on public.prospectos_excluidos for all to authenticated
  using ((select public.prospectos_puede()))
  with check ((select public.prospectos_puede()));
drop policy if exists prospectos_plantillas_admin on public.prospectos_plantillas;
create policy prospectos_plantillas_admin on public.prospectos_plantillas for all to authenticated
  using ((select public.prospectos_puede()))
  with check ((select public.prospectos_puede()));
drop policy if exists prospectos_contactos_ver on public.prospectos_contactos;
create policy prospectos_contactos_ver on public.prospectos_contactos for select to authenticated
  using ((select public.prospectos_puede()));
drop policy if exists prospectos_contactos_wa on public.prospectos_contactos;
create policy prospectos_contactos_wa on public.prospectos_contactos for insert to authenticated
  with check (canal = 'whatsapp' and (select public.prospectos_puede()));

-- Tope mensual de búsquedas: lo lleva la base y solo lo toca la función del servidor.
create schema if not exists private;
create table if not exists private.prospectos_uso (mes date primary key, busquedas integer not null default 0);
create or replace function public.prospectos_reservar(p_n integer, p_tope integer) returns boolean
language plpgsql security definer set search_path = '' as $$
declare m date := date_trunc('month', now())::date;
begin
  insert into private.prospectos_uso (mes) values (m) on conflict do nothing;
  update private.prospectos_uso set busquedas = busquedas + p_n where mes = m and busquedas + p_n <= p_tope;
  return found;
end $$;
create or replace function public.prospectos_ajustar(p_delta integer) returns void
language sql security definer set search_path = '' as $$
  update private.prospectos_uso set busquedas = greatest(0, busquedas + p_delta) where mes = date_trunc('month', now())::date;
$$;
create or replace function public.prospectos_uso_mes() returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce((select busquedas from private.prospectos_uso where mes = date_trunc('month', now())::date), 0);
$$;
revoke all on function public.prospectos_reservar(integer, integer), public.prospectos_ajustar(integer), public.prospectos_uso_mes() from public, anon, authenticated;
grant execute on function public.prospectos_reservar(integer, integer), public.prospectos_ajustar(integer), public.prospectos_uso_mes() to service_role;
notify pgrst, 'reload schema';

-- Control final: «Listo» y, si aparece algo en «revisar», reglas de la base que tratan como equipo a todo el que no es cliente
-- (alcanzarían también a marketing).
select 'Listo' as resultado, (select count(*) from public.prospectos) as empresas,
  coalesce((select string_agg(x.n, ', ') from (
    select 'función ' || p.proname as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
      where s.nspname in ('public','private') and p.prosrc ~ '(<>|!=)\s*''cliente'''
    union select 'regla ' || g.policyname || ' en ' || g.tablename from pg_policies g
      where g.schemaname in ('public','storage') and coalesce(g.qual,'') || coalesce(g.with_check,'') ~ '(<>|!=)\s*''cliente'''
  ) x), 'nada') as revisar;
