-- @ datos existentes pasan a Velia (org 1) | 2
select count(*) from public.tickets where org_id = 1;
-- @ el primer admin es superadmin | true
select exists (select 1 from private.superadmins where user_id='00000000-0000-0000-0000-0000000000a1');
-- @ correo SMTP copiado a la empresa 1 | smtp.zoho.com
select v from private.config_org where org_id=1 and k='smtp_host';
-- @ admin de Velia ve sus 2 tickets | 2
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select count(*) from public.tickets;
-- @ cliente de Velia (portal activo) ve sus tickets | 2
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a3',false); set role authenticated;
select count(*) from public.tickets;
-- @ superadmin crea empresa 2 (Esencial, 2 usuarios, sin portal) | ok
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select public.org_crear('{"nombre":"Soporte Norte","plan":"esencial","usuarios_max":2,"admin_email":"jefe@norte.uy"}');
-- @ un técnico NO puede crear empresas | error
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a2',false); set role authenticated;
select public.org_crear('{"nombre":"X","admin_email":"x@x.uy"}');
-- @ el invitado se registra y queda admin de la empresa 2 | admin-2
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000b1','JEFE@norte.uy');
select rol || '-' || org_id from public.profiles where id='00000000-0000-0000-0000-0000000000b1';
-- @ alguien sin invitación queda pendiente (sin empresa, cliente) | cliente-
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000c9','curioso@gmail.com');
select rol || '-' || coalesce(org_id::text,'') from public.profiles where id='00000000-0000-0000-0000-0000000000c9';
-- @ el pendiente no ve ningún ticket | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000c9',false); set role authenticated;
select count(*) from public.tickets;
-- @ admin de Norte no ve tickets de Velia | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select count(*) from public.tickets;
-- @ admin de Norte no ve clientes ni perfiles de Velia | 1
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select (select count(*) from public.clientes) + (select count(*) from public.profiles);
-- @ Norte crea su cliente y su primer ticket: numeración propia | I-2026-0001
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.clientes (nombre) values ('Panadería Sur');
insert into public.tickets (tipo, titulo, cliente_id) select 'I','Impresora', id from public.clientes where nombre='Panadería Sur';
select numero from public.tickets where titulo='Impresora';
-- @ Velia sigue con su numeración (próximo I es 0002) | I-2026-0002
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
insert into public.tickets (tipo, titulo) values ('I','Otro de Velia');
select numero from public.tickets where titulo='Otro de Velia';
-- @ Norte no puede crear un ticket con un cliente de Velia | error
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.tickets (tipo, titulo, cliente_id) values ('I','Truco',1);
-- @ Norte no puede escribir notas en tickets de Velia | error
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.ticket_notas (ticket_id, tipo, texto) values (1,'comentario','hola');
-- @ Norte no puede cambiarse a la empresa de Velia | 2
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
update public.profiles set org_id = 1 where id = '00000000-0000-0000-0000-0000000000b1';
select org_id from public.profiles where id = '00000000-0000-0000-0000-0000000000b1';
-- @ Norte no puede editar tickets de Velia (0 filas) | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
with u as (update public.tickets set titulo='hackeado' where id=1 returning 1) select count(*) from u;
-- @ plan Esencial: Norte no puede crear contratos | error
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.contratos (titulo) values ('No permitido');
-- @ plan Esencial: contratos_equipo vacío para Norte | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select count(*) from public.contratos_equipo();
-- @ Velia ve su contrato en contratos_equipo | 1
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a2',false); set role authenticated;
select count(*) from public.contratos_equipo();
-- @ Norte invita 1 técnico (llega al límite de 2) | ok
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select public.invitar('tec1@norte.uy','tecnico');
-- @ un tercer usuario del equipo supera el plan | error
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select public.invitar('tec2@norte.uy','tecnico');
-- @ sin portal no puede invitar clientes | error
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select public.invitar('cliente@pan.uy','cliente');
-- @ el técnico invitado se registra en Norte | tecnico-2
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000b2','tec1@norte.uy');
select rol || '-' || org_id from public.profiles where id='00000000-0000-0000-0000-0000000000b2';
-- @ el admin de Norte no puede ascender a otro usuario por encima del límite | error
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000b3','cliente@pan.uy');
select set_config('velia.org_cambio','1',false);
update public.profiles set org_id = 2 where id='00000000-0000-0000-0000-0000000000b3';
select set_config('velia.org_cambio','',false);
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
update public.profiles set rol='tecnico' where id='00000000-0000-0000-0000-0000000000b3';
-- @ sin portal, un cliente de Norte no ve tickets | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b3',false); set role authenticated;
select count(*) from public.tickets;
-- @ superadmin activa portal y pasa a Completo | ok
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select public.org_actualizar(2, '{"plan":"completo","portal":true,"usuarios_max":3}');
-- @ ahora Norte puede crear contratos con número propio | C-2026-0001
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.contratos (titulo) values ('Soporte mensual');
select numero from public.contratos where titulo='Soporte mensual';
-- @ empresa suspendida: no ve nada | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select public.org_actualizar(2, '{"activa":false}');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select count(*) from public.tickets;
-- @ superadmin lista empresas con conteos | 2
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select jsonb_array_length(public.org_listar());
-- @ correo: cada empresa tiene su configuración | true
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select public.org_actualizar(2, '{"activa":true}');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select public.correo_guardar('{"host":"smtp.norte.uy","user":"a@norte.uy","pass":"x"}');
reset role;
select (public.correo_smtp_servicio(2)->>'smtp_host') = 'smtp.norte.uy' and (public.correo_smtp_servicio()->>'smtp_host') = 'smtp.zoho.com';
-- @ ticket abierto por el servidor (web/WhatsApp) sin empresa va a Velia | 1
insert into public.tickets (tipo, titulo, cliente_nombre) values ('R','Desde la web','Juan');
select org_id from public.tickets where titulo='Desde la web';
-- @ nota del servidor hereda la empresa del ticket de Norte | 2
insert into public.ticket_notas (ticket_id, tipo, texto) select id,'evento','x' from public.tickets where titulo='Impresora';
select org_id from public.ticket_notas where texto='x';
-- @ archivos: técnico de Velia no lee archivos del ticket de Norte | 0
insert into storage.objects (bucket_id, name) select 'tickets', id || '/int/a.pdf' from public.tickets where titulo='Impresora';
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a2',false); set role authenticated;
select count(*) from storage.objects;
-- @ archivos: técnico de Norte sí los ve | 1
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b2',false); set role authenticated;
select count(*) from storage.objects;
-- @ mi_org_info para Norte | Soporte Norte
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select public.mi_org_info()->>'nombre';
-- @ contacto de dos empresas con el mismo correo (particular) | ok
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.contactos (nombre, email) values ('Laura','laura@ferreteria.uy');
-- @ cobro de Norte ligado a su ticket hereda la empresa | 2
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.cobros (concepto, ticket_id) select 'Visita', id from public.tickets where titulo='Impresora';
select org_id from public.cobros where concepto='Visita';
-- @ wiki de Norte | 1
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.wiki (titulo) values ('Clave router');
select count(*) from public.wiki;
-- @ Velia no ve la wiki de Norte | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
select count(*) from public.wiki where titulo='Clave router';
-- @ registro de actividad separado: Norte no ve el de Velia | 0
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select count(*) from public.registro where detalle like '%Ferretería%';
-- @ plantilla de contrato por empresa (upsert id=1 en las dos) | 2
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
insert into public.contrato_plantilla (id, texto) values (1,'Norte') on conflict (org_id) do update set texto = excluded.texto;
reset role; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',false); set role authenticated;
insert into public.contrato_plantilla (id, texto) values (1,'Velia') on conflict (org_id) do update set texto = excluded.texto;
reset role; select count(*) from public.contrato_plantilla;
-- @ cuenta existente acepta invitación al entrar | ok
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1',false); set role authenticated;
select public.invitar('curioso@gmail.com','tecnico');
reset role; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000c9',false); set role authenticated;
select public.invitacion_aceptar();
-- @ y queda técnico de Norte | tecnico-2
select rol || '-' || org_id from public.profiles where id='00000000-0000-0000-0000-0000000000c9';
-- @ service_role (alta de usuarios) sí puede asignar empresa | 2
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000d1','nuevo@norte.uy');
set role service_role;
update public.profiles set org_id = 2, rol = 'cliente' where id='00000000-0000-0000-0000-0000000000d1';
reset role; select org_id from public.profiles where id='00000000-0000-0000-0000-0000000000d1';
-- @ un usuario pendiente no puede meterse solo en una empresa | 
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000f9',false);
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000f9','pirata@x.uy');
set role authenticated;
update public.profiles set org_id = 1 where id='00000000-0000-0000-0000-0000000000f9';
reset role; select coalesce(org_id::text,'') from public.profiles where id='00000000-0000-0000-0000-0000000000f9';
