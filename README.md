# Velia · Presupuestos y tickets

App web para armar presupuestos rápido: materiales desde un catálogo con precios de proveedor, margen de ganancia, horas de mano de obra, descuento e IVA. Se imprime o se guarda en PDF y se envía por mail.

Es un único archivo (`index.html`), sin servidor ni base de datos. Los datos se guardan en el navegador (localStorage).

## Publicar en GitHub Pages

1. Crea un repositorio nuevo en GitHub (por ejemplo `presupuestos`).
2. Sube solo `index.html` y `README.md` (el CSV del catálogo **no** se sube: queda en tu computadora) (botón **Add file → Upload files**).
3. Ve a **Settings → Pages**, en *Source* elige **Deploy from a branch**, rama `main`, carpeta `/ (root)` y guarda.
4. En un minuto la app queda en `https://TU-USUARIO.github.io/app-gestion/` (o el nombre que le pongas al repositorio).

Si el repositorio es público, el código se ve, pero tus datos no: quedan solo en tu navegador.

## Uso

- **Mi empresa**: nombre, CUIT/NIF, contacto, logo, precio por hora, margen por defecto, IVA y condiciones.
- **Catálogo**: pega filas de Excel o carga un CSV con `código; descripción; unidad; precio; proveedor`. Si el código ya existe, se actualiza el precio. También puedes subir o bajar todos los precios un %.
- **Presupuesto**: busca artículos, ajusta cantidad y margen, añade horas de mano de obra. La vista previa a la derecha es lo que sale en el PDF.
- **Imprimir / PDF**: abre el diálogo de impresión; elige *Guardar como PDF*. El nombre del archivo sale del número y el cliente.
- **Enviar por mail**: abre tu correo con el asunto y el texto listos; adjunta el PDF.
- **Guardados**: todos los presupuestos, con estado (borrador, enviado, aceptado, rechazado). Usa *Copia de seguridad* para llevar los datos a otro equipo.

## Formato del CSV

```
codigo;descripcion;unidad;precio;proveedor
CEM50;Cemento portland 50 kg;bolsa;12,50;Mi proveedor
```

Acepta separador `;`, `,` o tabulación, y precios como `1.234,50` o `1234.50`.

## Tickets (mesa de ayuda)

Pestaña **Tickets** para incidentes y requerimientos:

- **Numeración automática por año:** `I-2026-0001` para incidentes (algo no funciona) y `R-2026-0001` para requerimientos (pedidos, instalaciones). La asigna el servidor, así que no se repite aunque carguen tickets varias personas a la vez.
- **Datos de cada ticket:** estado (nuevo, en curso, en espera, resuelto, cerrado), prioridad, categoría, cliente, responsable, notas e historial automático de cambios.
- **Conversación, notas internas e historial, separados:** en cada ticket hay una *Conversación con el cliente* (la ve el cliente y se avisa por correo a los contactos marcados), un panel amarillo de *Notas internas* con candado (solo técnicos; nunca se envían) y un *Historial de cambios y avisos* aparte.
- **Clientes particulares:** un cliente puede no tener empresa. Se autoriza en *Usuarios* como «Particular (sin empresa)» o se carga en *Empresas → Particulares*; ve sus propios tickets.
- **Avisos opcionales:** al asociar un ticket a una empresa se listan sus contactos y marcas solo a quién avisar por correo (o a nadie).
- **De requerimiento a presupuesto:** desde un requerimiento, «Crear presupuesto» abre uno nuevo con los datos del cliente y la referencia del ticket.
- **Roles:**
  - *Administrador:* lo ve todo y gestiona usuarios. La primera cuenta creada lo es.
  - *Técnico:* ve y gestiona todos los tickets.
  - *Cliente:* abre tickets y sigue los de su empresa.
- **Alta de usuarios:** quien crea una cuenta queda como cliente pendiente. El administrador lo vincula a su empresa en *Tickets → Usuarios*, o lo cambia a técnico.

- **Empresas y contactos:** cada empresa tiene sus contactos (nombre, correo, teléfono). Cuando un contacto crea su cuenta en el portal con su mismo correo, queda vinculado a su empresa automáticamente.
- **Avisos por correo:** cada ticket tiene contactos a quienes «Avisar por correo». Reciben un correo cuando se crea el ticket, se asigna, cambia de estado o se escribe un comentario (las notas internas nunca se envían). El correo trae el botón «Ver el ticket en el portal». Si el cliente escribe, avisa al técnico asignado (o a los administradores).

## Cuentas en la nube (Supabase)

La app usa Supabase para las cuentas: entras con correo y contraseña desde cualquier equipo y los datos se sincronizan. Antes de subirlos, los datos se **cifran en el navegador** (AES-256-GCM): en Supabase solo queda texto ilegible.

- **Verificación en dos pasos opcional** con Microsoft Authenticator o Google Authenticator (se activa al crear la cuenta o en *Mi empresa → Seguridad*).
- **Código de recuperación**: se muestra al crear la cuenta. Si olvidas la contraseña y la cambias por correo, ese código es la única forma de volver a abrir tus datos. Guárdalo.
- La sesión se cierra sola tras 15 minutos sin uso.
- La vista previa de Claude no puede conectarse a Supabase: usa la app desde GitHub Pages.

### Configuración en Supabase (una sola vez)

1. **Base de datos:** en *SQL Editor → New query* pega todo `supabase-instalar.sql` y pulsa **Run**. Se puede volver a ejecutar para actualizar, sin perder datos.
2. **URLs:** en *Authentication → URL Configuration* pon en **Site URL** la dirección de GitHub Pages y agrégala en **Redirect URLs**.
3. **Correo de cuentas (SMTP de Zoho):** en *Authentication → Emails → SMTP Settings* activa **Custom SMTP**: host `smtppro.zoho.com`, puerto `465`, usuario y remitente tu correo de Zoho, contraseña de aplicación de Zoho.
4. **Avisos de tickets (función `notificar-ticket`):**
   - En *Edge Functions → Deploy a new function → Via Editor*, nombre `notificar-ticket`, pega el contenido de `supabase/functions/notificar-ticket/index.ts` y despliega.
   - En la función, desactiva **Verify JWT** (la protege una clave propia).
   - En *Edge Functions → Secrets* agrega: `NOTIF_SECRET` (clave larga al azar), `SMTP_HOST` = `smtppro.zoho.com`, `SMTP_USER` = tu correo de Zoho, `SMTP_PASS` = contraseña de aplicación de Zoho, `SMTP_FROM` = `Velia <tu correo>`, `APP_URL` = dirección de GitHub Pages.
   - Los datos del servidor de correo también se pueden cargar y cambiar desde la app: **Mi empresa → Correo → Servidor de correo para los avisos (SMTP)**, con botón de prueba. Si están guardados ahí, tienen prioridad sobre los secretos `SMTP_*`.
   - En *SQL Editor* guarda la dirección de la función y la misma clave (este comando no va al repositorio):
     ```sql
     insert into private.config (k, v) values
       ('notif_url', 'https://TU-PROYECTO.supabase.co/functions/v1/notificar-ticket'),
       ('notif_secret', 'LA-MISMA-CLAVE-DE-NOTIF_SECRET')
     on conflict (k) do update set v = excluded.v;
     ```

## Catálogo de Security Warehouse

Después de entrar, ve a **Catálogo → Importar** y elige `catalogo-security-warehouse.csv` (281 artículos, U$S sin IVA). Queda guardado cifrado en tu navegador.

## Catálogo desde archivos y envío de presupuestos por correo

- **Catálogo → Importar**: acepta Excel (.xlsx, .xls, .ods), PDF con texto, CSV y TXT. Detecta la fila de títulos o, si no hay, adivina qué columna es el precio y cuál la descripción. Las filas sin precio se omiten. Si la lista está en pesos, elige «$» y se pasa a U$S con el tipo de cambio de Mi empresa. Los lectores de Excel y PDF se descargan de cdn.sheetjs.com y cdnjs.cloudflare.com la primera vez que se usan.
- **Presupuesto → Enviar por mail**: envía el correo desde la cuenta configurada en Mi empresa → Correo (SMTP), con el presupuesto en PDF adjunto. Necesita desplegar la versión nueva de la función `notificar-ticket`. «Abrir en mi correo» mantiene la opción anterior (Zoho Mail web o la app del equipo).


## Aprobación del presupuesto por enlace

Al enviar un presupuesto (botón «Enviar» o «Abrir en mi correo») queda marcada la casilla «Incluir enlace para que el cliente apruebe». La app guarda en Supabase (tabla `aprobaciones`) una copia de la hoja del presupuesto con un token secreto de 64 caracteres, y agrega al correo un enlace `…/app-gestion/?aprobar=TOKEN`.

- El cliente abre el enlace sin cuenta, ve el presupuesto, escribe su nombre y lo aprueba o no (con comentario opcional). Solo puede responder una vez y antes del vencimiento.
- Si se reenvía el mismo presupuesto con un enlace nuevo, el anterior queda anulado.
- Cuando responde, la función `notificar-ticket` avisa por correo a los administradores y a quien lo envió, y deja una nota interna en el ticket vinculado.
- Al abrir la app, el presupuesto pasa solo a «Aceptado» o «Rechazado» y muestra quién respondió.

## Instalar como app (iPhone, iPad, Mac, Android, Windows)

La app es instalable (PWA): sube también `manifest.webmanifest`, `sw.js` y la carpeta `icons/` a la raíz del repositorio, junto a `index.html`.

- **iPhone / iPad**: abre la dirección en **Safari** → botón Compartir → **Agregar a pantalla de inicio**.
- **Mac**: en **Safari** (macOS Sonoma o posterior) → menú **Archivo → Agregar al Dock**. En Chrome: menú ⋮ → **Transmitir, guardar y compartir → Instalar página como app**.
- Las actualizaciones que subas a GitHub se ven al volver a abrir la app; sin conexión se abre la última versión guardada (pero para entrar hace falta internet).
