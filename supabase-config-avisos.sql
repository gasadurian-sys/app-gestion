-- Velia · conecta la base con la función de avisos (ejecutar en Supabase → SQL Editor)
-- No subir este archivo a GitHub: contiene la clave secreta de los avisos.
insert into private.config (k, v) values
  ('notif_url', 'https://mkxtfkklgqonndczyfgv.supabase.co/functions/v1/notificar-ticket'),
  ('notif_secret', 'vrM8NwRmUj7HsNBOhQ8HV0RnGAQb71BMlZ9AoOr4')
on conflict (k) do update set v = excluded.v;
