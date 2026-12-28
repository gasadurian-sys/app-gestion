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
codigo;descripcion;informacion;precio;proveedor
CEM50;Cemento portland 50 kg;Stock 20 bolsas;12,50;Mi proveedor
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

## Adjuntos en el presupuesto
En el presupuesto, sección **Adjuntos**: PDF, Excel, TXT, CSV, PNG o JPG (hasta 10 MB cada uno). Se cifran en el navegador con la misma clave de tus datos y se guardan en Supabase Storage (espacio privado `adjuntos`, cada usuario solo ve su carpeta). Al enviar por correo puedes elegir cuáles van adjuntos (hasta 15 MB en total). Al duplicar un presupuesto la copia comparte los archivos; un archivo se borra del servidor solo cuando ningún presupuesto lo usa.

## Usuarios: agregar y eliminar
Tickets → Usuarios → **+ Agregar usuario** (solo administradores):
- **Invitación por correo** (recomendado): la persona recibe un botón «Crear mi contraseña» y entra a la app a elegirla.
- **Definir yo la contraseña**: la cuenta queda lista con la contraseña que escribes (mínimo 10 caracteres); se le puede avisar por correo, pero la contraseña nunca se envía.
- **Reenviar acceso**: envía un enlace para crear o cambiar la contraseña. Si el correo falla, la app muestra el enlace para mandarlo por otro medio.
- **Eliminar**: borra la cuenta, sus datos guardados y adjuntos. Los tickets y comentarios se conservan. No puedes eliminar tu propia cuenta.
Requiere el servidor de correo configurado (Mi empresa → Correo), el secreto `APP_URL` y esa dirección en Supabase → Authentication → URL Configuration → Redirect URLs.

## Copia de todos los correos
Tickets → Usuarios → columna **Copia de correos**: marca «Recibir copia» y pulsa Guardar (solo administradores y técnicos). Esa cuenta recibe copia oculta de cada presupuesto enviado desde la app, y copia de todos los avisos de tickets (creación, comentarios, cambios de estado y asignación) y de las aprobaciones por enlace. No recibe copia de lo que escribe ella misma ni de las notas internas.

## Resumen mensual
Menú **Resumen mensual** (equipo): eliges empresa o cliente particular y el mes; aparecen los tickets con movimiento en ese mes (abiertos, resueltos o actualizados) y tus presupuestos de ese cliente (por cliente elegido, por nombre o por ticket vinculado). Marcas qué incluir, adjuntas la factura y lo descargas o envías en **PDF** o **HTML**. Opcional: comentarios de cada ticket (nunca notas internas) y detalle de cada presupuesto.

## Logs
Menú **Logs** (solo administradores): ingresos y salidas, códigos del celular incorrectos, tickets (creación, cambios, comentarios, eliminación), presupuestos (estado, borrado, envío, aprobación por enlace), resúmenes, clientes, contactos, usuarios, correo y catálogo. Filtros por tipo, usuario, fechas y texto; exportación a CSV. Se conserva unos 400 días.

## Roles y permisos
- **Administrador**: todo, incluidos Usuarios y Logs.
- **Técnico**: siempre ve **Tickets** (gestión y bitácora) y **Mi cuenta**. En Tickets → Usuarios → «Acceso además de Tickets» el administrador le habilita: Presupuestos, Catálogo, Clientes y/o Resumen mensual. La base también lo controla (alta/edición de clientes y contactos, envío de presupuestos y resúmenes). Los cambios se aplican la próxima vez que el técnico entra.
- **Marketing**: solo ve **Clientes potenciales** y **Mi cuenta**. No ve tickets, presupuestos, clientes, cobros, contratos ni el CRM; puede pasar empresas al CRM, donde las sigue el administrador. El rol lo agrega `supabase/prospectos.sql`: si se ejecuta un `supabase-instalar.sql` posterior, volver a ejecutarlo.
- **Cliente**: portal con los tickets de su empresa (o los suyos si es particular) y Mi cuenta.

## Cobros (solo administradores)
Menú **Cobros**: cada trabajo con su importe (U$S o $), lo cobrado, fecha y medio de pago y número de factura. «Trabajos sin registrar» sugiere tickets resueltos y presupuestos aceptados que aún no anotaste. Estados: pendiente, cobrado en parte, cobrado. Filtros por estado, cliente y fechas (del trabajo o del cobro); exportación a HTML, PDF y Excel de la lista filtrada. «Avisar» envía al cliente el detalle de lo que tiene pendiente. Técnicos y clientes no lo ven (lo controla la base de datos). Todo queda en los Logs.

## Adjuntos en tickets
En el detalle de un ticket, **📎 Adjuntar archivo** (PDF, Excel, Word, TXT, CSV, imágenes o ZIP; hasta 10 MB, 10 por mensaje):
- En la **conversación**: el cliente los ve y descarga en el portal, y van adjuntos en el correo de aviso.
- En **notas internas**: solo el equipo; nunca se envían ni los ve el cliente (lo controla Storage, carpeta `<ticket>/int`).
Se guardan en el espacio privado `tickets` de Supabase Storage.
- Al **crear un ticket** también se pueden adjuntar archivos (van en el correo de aviso de creación).
- Se pueden **pegar imágenes** (Cmd/Ctrl + V) en el texto: quedan como adjunto y se ven dentro del correo. También en el correo de presupuestos y en el resumen mensual.
- Se puede **arrastrar un correo `.eml`** al ticket: la app copia remitente, asunto, fecha y texto en el mensaje y agrega sus archivos.

## Contratos / acuerdos de servicio (administradores)
Menú **Contratos**: número de referencia automático **C-AAAA-NNNN**, cliente, tipo, estado (borrador, vigente, suspendido, vencido, finalizado), vigencia con aviso de vencimiento (semáforo), importe y periodicidad, horas incluidas, tiempos de respuesta por prioridad, horario, alcance y exclusiones. Trazabilidad: presupuesto de origen, tickets vinculados (campo «Contrato» en el ticket; un ticket nuevo toma solo el contrato vigente de su cliente si tiene uno), cobros vinculados y botón «Registrar abono en Cobros». Documento PDF/HTML desde la **Plantilla (borrador)**, donde se editan los valores por defecto y el texto con variables. Los técnicos ven el contrato y el tiempo de respuesta en cada ticket, sin importes.

## Fecha de atención en tickets
Cada ticket tiene «Fecha de atención» (por defecto, el día de alta), editable por el equipo. Se usa como fecha del trabajo en Cobros y para el período del Resumen mensual.

## Wiki
Menú **Wiki** (administradores y técnicos): artículos por cliente o generales, con etiquetas, búsqueda instantánea (sin importar tildes) y formato simple. Desde cada ticket, «Ver documentación» abre la wiki de ese cliente.

## WhatsApp
Dos niveles; el primero funciona sin configurar nada.

**1. Botones (gratis, sin configurar):** en cada ticket, el botón verde **WhatsApp** abre el chat del cliente con el mensaje escrito (si escribiste algo en «Responder al cliente», también va). En el correo del presupuesto, **Enviar por WhatsApp** crea el enlace de aprobación y abre WhatsApp con el texto listo. En Clientes, el ícono junto al teléfono abre el chat. Para crear un ticket desde una conversación: en WhatsApp, **Exportar chat** (con o sin archivos), y en **Nuevo ticket → Adjuntar** elegí el .txt o el .zip: el texto queda en la descripción y las fotos adjuntas.

**2. API oficial de WhatsApp (Meta):** un asistente atiende el número de la empresa (Soporte / Requerimiento / Presupuesto), crea el ticket, suma al ticket los mensajes, fotos y audios que mande el cliente, le envía tus respuestas y los cambios de estado, y avisa al técnico asignado (o a los administradores). En modo **Bandeja**, los mensajes esperan en **Tickets → WhatsApp** para que el equipo cree el ticket o los sume a uno existente. Cada contacto tiene la casilla **Avisos por WhatsApp**; cada técnico activa sus avisos en **Mi cuenta**.

Costos (Meta, desde el 1/10/2026): los mensajes que llegan son gratis; cada aviso por plantilla cuesta unos centavos de dólar; las respuestas dentro de las 24 h desde el último mensaje del cliente son gratis hasta 1.000 por mes.

### Configuración en Meta (una sola vez)
1. Número: usá un número que **no** esté en la app WhatsApp del celular (por ejemplo un chip nuevo). Si Meta te ofrece conectar tu número de WhatsApp Business «con coexistencia», también sirve.
2. developers.facebook.com → **Mis apps → Crear app** → caso de uso **WhatsApp** (tipo empresa) y elegí el portfolio comercial de Datanet.
3. En la app: **WhatsApp → Configuración de la API** → agregá el número y verificá con el código SMS. Copiá el **Identificador del número de teléfono** (Phone number ID).
4. Token permanente: business.facebook.com → **Configuración del negocio → Usuarios del sistema → Agregar** (rol administrador) → **Asignar activos**: la app y la cuenta de WhatsApp con control total → **Generar token** con los permisos `whatsapp_business_messaging` y `whatsapp_business_management`, vencimiento **Nunca**. Pegalo directamente en la app (Mi empresa → WhatsApp); no lo mandes por chat ni correo.
5. Clave secreta: en la app de Meta → **Configuración → Básica → Clave secreta de la app** → pegala en la app.
6. Webhook: **WhatsApp → Configuración** → URL de devolución de llamada = la «Dirección del webhook» que muestra la app; Token de verificación = el de la app → **Verificar y guardar** → en Campos del webhook, suscribí **messages**.
7. Plantillas: WhatsApp Manager → **Plantillas de mensajes → Crear** → categoría **Utilidad**, idioma Español, con el nombre y el texto que muestra la app (botón «Copiar texto»). Meta pide ejemplos para cada {{n}}.
8. WhatsApp Manager → **Facturación**: agregá un medio de pago. Publicá la app (modo **Activo**) para recibir mensajes reales.

### En Supabase
1. **Edge Functions → Deploy a new function → Via Editor**, nombre `whatsapp`, pegá `supabase/functions/whatsapp/index.ts` → Deploy → en Details, **Verify JWT: OFF**.
2. Actualizá el código de `notificar-ticket` (avisos por WhatsApp junto con los correos).
3. Ejecutá el `supabase-instalar.sql` nuevo.

### En la app
**Mi empresa → WhatsApp**: Avisos «Activados», número de la empresa, Phone number ID, token, clave secreta → **Guardar** → **Enviar prueba** a tu celular. Después escribile al número de la empresa desde otro celular para probar el asistente.

## CRM (ventas)
Menú **CRM** (administradores, y técnicos con el permiso «CRM (ventas)» en Tickets → Usuarios).
- **Embudo**: oportunidades O-AAAA-NNNN en Contacto → Visita → Presupuesto enviado → Negociación → Ganada / Perdida (se arrastran entre columnas; en el celular se elige la etapa al abrirla). Monto, moneda, probabilidad (sugerida por etapa), cierre estimado, origen, responsable, motivo de pérdida, y vínculos al presupuesto, ticket y contrato. Semáforo: verde con movimiento, amarillo 7 días sin novedades, rojo tarea vencida o 14 días.
- **Seguimientos**: tareas con fecha y responsable (vencidas, hoy, próximos 7 días) más el historial de llamadas, visitas, WhatsApp, correos y notas de cada oportunidad.
- **Prospectos**: quienes todavía no son clientes, con su origen; «Convertir en cliente» los crea en Clientes con su contacto y les pasa las oportunidades.
- **Indicadores**: presupuestos enviados y aprobados, tasa de cierre, ganado por período, embudo actual, de dónde vienen, motivos de pérdida y resultados por responsable.
- **Automático**: un presupuesto enviado con enlace crea o mueve la oportunidad a «Presupuesto enviado» con una tarea de seguimiento a los 7 días; si el cliente lo aprueba o rechaza, pasa sola a Ganada o Perdida. Un pedido de presupuesto (categoría «Presupuesto», por WhatsApp o en la app) crea la oportunidad (y el prospecto si el número es desconocido). Los contratos por vencer abren una oportunidad de renovación y los clientes con 3 o más incidentes en 90 días sin contrato aparecen para ofrecerles un acuerdo de servicio.
- **Recordatorio diario** (8:07 de Uruguay): correo, y WhatsApp si está activo, a cada responsable con sus seguimientos vencidos o de hoy. Necesita la extensión **pg_cron** (Supabase → Database → Extensions) y la función `notificar-ticket` actualizada.

## Clientes potenciales (administradores y marketing)
Menú **Clientes potenciales**: busca empresas que podrían necesitar tus servicios, por rubro, zona y nicho, o investiga una empresa puntual. Claude hace dos búsquedas web independientes y la app compara los datos; lo que no tiene fuente comprobable se descarta. El puntaje de 0 a 100 sale de una tabla fija que se ve en la misma pantalla. Tus clientes y la lista de excluidos se omiten solos. Desde cada ficha: etapa, próximo contacto, notas, **Pasar al CRM** (la crea en CRM → Prospectos, para seguirla en el embudo), **Crear cliente** y **Crear presupuesto**. También se omiten los prospectos que ya están en el CRM. Técnicos y clientes no lo ven (lo controla la base de datos). Crear clientes y presupuestos queda solo para administradores. En el código, la tabla y la función se llaman `prospectos`.

**Contactar:** en una ficha, o marcando varias y pulsando «Contactar marcadas», se abre un panel que las recorre de a una con el borrador ya armado (primero redes, consultoría IT y seguridad informática; después los demás servicios).
- **Correo:** sale desde la cuenta de *Mi empresa → Correo*. Un correo por empresa cada 7 días y hasta 20 por día; siempre lleva la opción de no recibir más mensajes. No envía a empresas en «No contactar».
- **WhatsApp:** abre el chat con el texto escrito y tú lo envías. No usa la API de Meta, que exige consentimiento previo. Después pulsa «Ya lo envié» para que quede en el historial.
- Al contactar, la empresa pasa a «Contactada» y queda agendado un próximo contacto a los 7 días.
- **Textos de presentación** permite cambiar los borradores. Variables: `{empresa}`, `{servicios}`, `{otros}` y `{ofrecer}`.

### Configuración (una sola vez)
1. **Base:** en *SQL Editor* ejecuta todo `supabase/prospectos.sql` (se puede repetir sin perder datos).
2. **Clave:** en platform.claude.com crea una clave de API, carga saldo y fija un límite de gasto mensual. No la pegues en la app, en el repositorio ni en un chat.
3. **Secretos:** en *Edge Functions → Secrets* agrega `ANTHROPIC_API_KEY`. Opcionales: `PROSPECTOS_TOPE` (búsquedas web por mes; 300 si no lo cargas), `PROSPECTOS_CORREOS_DIA` (20) y `PROSPECTOS_MODELO` (`claude-sonnet-5-6`).
4. **Función:** en *Edge Functions → Deploy a new function → Via Editor*, nombre `prospectos`, pega `supabase/functions/prospectos/index.ts` y despliega. En Details, **Verify JWT: OFF** (la función valida ella misma la sesión y el rol).

La API se cobra aparte del plan de Claude: US$ 10 cada 1.000 búsquedas web, más los tokens. El tope cuenta búsquedas, no tokens; por eso conviene fijar también el límite de gasto en la consola. Contactar con el borrador normal no usa Claude; solo «Personalizar con Claude».
