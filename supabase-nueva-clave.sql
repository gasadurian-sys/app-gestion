-- Velia · poner una contraseña provisoria a una cuenta (sin depender del correo)
-- Supabase → SQL Editor. Cambia el correo y la contraseña provisoria y ejecuta.
-- La contraseña queda en el historial del SQL Editor: usa una provisoria y luego cámbiala en la app (Mi empresa → Seguridad → Contraseña).

update auth.users
set encrypted_password = extensions.crypt('Pippo08102025.', extensions.gen_salt('bf')),
    email_confirmed_at = coalesce(email_confirmed_at, now()),
    updated_at = now()
where lower(email) = lower('contacto@datanetuy.com.uy');

-- Debe decir "1 row affected". Si dice 0, el correo no coincide con ninguna cuenta:
-- revisa la lista con:  select email, created_at from auth.users order by created_at;




MARX-V44J-5A2U-DTHV-SJVJ
