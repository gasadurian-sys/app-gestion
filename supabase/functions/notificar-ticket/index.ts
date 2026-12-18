// Velia · avisos por correo de tickets (Supabase Edge Function "notificar-ticket")
// La llama la base de datos (pg_net) cada vez que se agrega una nota visible al cliente.
// También la usa la app (Mi empresa → Correo) para probar la configuración SMTP.
// El servidor de correo se toma de la base (configurado desde la app); si no hay, de los secretos SMTP_*.
// Secretos necesarios: NOTIF_SECRET, APP_URL (y opcionalmente SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM)
import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const ESTADOS: Record<string, string> = { nuevo: "Nuevo", en_curso: "En curso", en_espera: "En espera", resuelto: "Resuelto", cerrado: "Cerrado" };
const PRIOS: Record<string, string> = { critica: "Crítica", alta: "Alta", media: "Media", baja: "Baja" };
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const AL_CLIENTE = /^(Incidente creado|Requerimiento creado|Asignado a|Estado:)/;

type Smtp = { host: string; port: number; secure: string; user: string; pass: string; from: string };
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function smtpGuardado(): Promise<Smtp> {
  const { data } = await sb.rpc("correo_smtp_servicio");
  const d = (data ?? {}) as Record<string, string>;
  const port = Number(d.smtp_port || env("SMTP_PORT", "465"));
  return {
    host: d.smtp_host || env("SMTP_HOST", "smtppro.zoho.com"), port,
    secure: d.smtp_secure || (port === 465 ? "ssl" : "starttls"),
    user: d.smtp_user || env("SMTP_USER"), pass: d.smtp_pass || env("SMTP_PASS"),
    from: d.smtp_from || env("SMTP_FROM") || d.smtp_user || env("SMTP_USER"),
  };
}
const transporte = (c: Smtp) => nodemailer.createTransport({
  host: c.host, port: c.port, secure: c.secure === "ssl", requireTLS: c.secure === "starttls",
  auth: { user: c.user, pass: c.pass }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000,
});
function errorSmtp(e: unknown) {
  const m = String((e as Error)?.message ?? e);
  if (/EAUTH|535|Invalid login|authentication/i.test(m)) return "El servidor rechazó el usuario o la contraseña. Usa una contraseña de aplicación del proveedor. (" + m.slice(0, 160) + ")";
  if (/ETIMEDOUT|ECONNREFUSED|timeout|ENOTFOUND|connection/i.test(m)) return "No se pudo conectar con el servidor y puerto indicados (puede estar bloqueado desde Supabase: prueba SSL/TLS en el puerto 465). (" + m.slice(0, 160) + ")";
  if (/553|550|sender|relay/i.test(m)) return "El servidor no permite enviar con ese remitente: el «De» debe ser la misma cuenta o un alias autorizado. (" + m.slice(0, 160) + ")";
  return m.slice(0, 300);
}

// Prueba pedida desde la app por un administrador (con su sesión)
async function probar(req: Request, body: Record<string, any>) {
  const auth = req.headers.get("Authorization") ?? "";
  const yo = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } } });
  const { error: noAdmin } = await yo.rpc("correo_config"); // la base valida admin + código del celular
  if (noAdmin) return json({ ok: false, error: "Solo un administrador puede probar el correo." }, 403);
  const g = await smtpGuardado(), c = (body.cfg ?? {}) as Partial<Smtp>;
  const cfg: Smtp = {
    host: String(c.host || g.host).trim(), port: Number(c.port || g.port), secure: c.secure === "starttls" ? "starttls" : "ssl",
    user: String(c.user || g.user).trim(), pass: c.pass ? String(c.pass) : g.pass, from: String(c.from || c.user || g.from).trim(),
  };
  const para = String(body.para ?? "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(para)) return json({ ok: false, error: "Correo de destino no válido." }, 400);
  if (!cfg.pass) return json({ ok: false, error: "Falta la contraseña de aplicación." }, 400);
  if (!c.pass && (cfg.host !== g.host || cfg.user !== g.user)) return json({ ok: false, error: "Escribe la contraseña de aplicación para probar con otro servidor o usuario." }, 400);
  try {
    const t = transporte(cfg);
    await t.verify();
    await t.sendMail({ from: cfg.from, to: para, subject: "Prueba de correo · Velia",
      text: `Si recibes este correo, la configuración SMTP funciona.\nServidor: ${cfg.host}:${cfg.port} (${cfg.secure})\nUsuario: ${cfg.user}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111214"><p><b style="color:#0f9d75">vel</b><b>ia</b> · Seguridad e IT</p><p>Si recibes este correo, la configuración SMTP funciona.</p><p style="color:#6b7078;font-size:13px">Servidor: ${esc(cfg.host)}:${cfg.port} (${cfg.secure === "ssl" ? "SSL/TLS" : "STARTTLS"})<br>Usuario: ${esc(cfg.user)}</p></div>` });
    return json({ ok: true });
  } catch (e) {
    return json({ ok: false, error: errorSmtp(e) });
  }
}

// las respuestas del cliente vuelven a la casilla del remitente (sirve también con Brevo o Resend, cuyo usuario no es un correo)
const responderA = (c: Smtp) => (c.from.match(/<([^>]+)>/)?.[1] ?? (c.from.includes("@") ? c.from : c.user)).trim();

// Envío de un presupuesto desde la app (técnicos y administradores), con el PDF adjunto
async function enviar(req: Request, body: Record<string, any>) {
  const auth = req.headers.get("Authorization") ?? "";
  const yo = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } } });
  const { data: u } = await yo.auth.getUser();
  if (!u?.user) return json({ ok: false, error: "Sesión vencida: vuelve a entrar a la app." }, 401);
  // la lectura del perfil pasa por las reglas de la base (incluido el código del celular si está activado)
  const { data: pf } = await yo.from("profiles").select("rol").eq("id", u.user.id).maybeSingle();
  if (!pf || !["admin", "tecnico"].includes(pf.rol)) return json({ ok: false, error: "Solo el equipo puede enviar presupuestos." }, 403);
  const okMail = (x: string) => /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/.test(x);
  const lista = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
  const para = lista(body.para), cc = lista(body.cc);
  if (!para.length || [...para, ...cc].some((x) => !okMail(x))) return json({ ok: false, error: "Revisa los correos de destino." }, 400);
  if (para.length + cc.length > 20) return json({ ok: false, error: "Máximo 20 destinatarios." }, 400);
  const asunto = String(body.asunto ?? "").replace(/[\r\n]+/g, " ").slice(0, 200) || "Presupuesto";
  const texto = String(body.texto ?? "").slice(0, 20000);
  const adj = body.adjunto && typeof body.adjunto.base64 === "string" ? body.adjunto : null;
  const boton = body.boton && /^https:\/\/[^\s"<>]+$/.test(String(body.boton.url ?? "")) ? { url: String(body.boton.url), texto: String(body.boton.texto ?? "Ver presupuesto").slice(0, 60) } : null;
  if (adj && adj.base64.length > 10_000_000) return json({ ok: false, error: "El PDF es demasiado grande para enviarlo." }, 400);
  const smtp = await smtpGuardado();
  if (!smtp.host || !smtp.user || !smtp.pass) return json({ ok: false, error: "Falta configurar el servidor de correo en Mi empresa → Correo." }, 400);
  try {
    await transporte(smtp).sendMail({
      from: smtp.from, replyTo: responderA(smtp), to: para.join(", "), cc: cc.length ? cc.join(", ") : undefined, subject: asunto, text: texto,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111214">${esc(texto).replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:#0f9d75">${u}</a>`).replace(/\n/g, "<br>")}${boton ? `<p style="margin:22px 0"><a href="${esc(boton.url)}" style="background:#0f9d75;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:bold;display:inline-block">${esc(boton.texto)}</a></p>` : ""}</div>`,
      attachments: adj ? [{ filename: String(adj.nombre || "Presupuesto.pdf").replace(/[^\w.\- ]+/g, "-").slice(0, 100), content: adj.base64, encoding: "base64", contentType: "application/pdf" }] : [],
    });
    return json({ ok: true });
  } catch (e) {
    return json({ ok: false, error: errorSmtp(e) });
  }
}

// El cliente respondió un presupuesto por el enlace: aviso al equipo y nota interna en el ticket vinculado
async function avisoAprobacion(id: number) {
  const { data: a } = await sb.from("aprobaciones").select("*").eq("id", id).maybeSingle();
  if (!a || !["aprobado", "rechazado"].includes(a.estado)) return json({ ok: false, error: "sin respuesta" });
  const ok = a.estado === "aprobado";
  const quien = `${a.respuesta_nombre ?? "El cliente"}${a.respuesta_comentario ? ` · Comentario: «${a.respuesta_comentario}»` : ""}`;
  if (a.ticket) {
    const { data: t } = await sb.from("tickets").select("id").eq("numero", a.ticket).maybeSingle();
    if (t) await sb.from("ticket_notas").insert({ ticket_id: t.id, tipo: "interna", autor_nombre: "Velia",
      texto: `Presupuesto Nº ${a.numero} ${ok ? "APROBADO" : "NO aprobado"} por el cliente desde el enlace del correo (${quien}).` });
  }
  const { data: eq } = await sb.from("profiles").select("id,email,rol").in("rol", ["admin"]);
  const para = new Set<string>((eq ?? []).map((p: any) => p.email).filter(Boolean));
  if (a.creado_por) { const { data: c } = await sb.from("profiles").select("email").eq("id", a.creado_por).maybeSingle(); if (c?.email) para.add(c.email); }
  if (!para.size) return json({ ok: true, enviados: 0 });
  const smtp = await smtpGuardado();
  const app = env("APP_URL");
  const titulo = `Presupuesto Nº ${a.numero} ${ok ? "aprobado" : "no aprobado"} por ${a.cliente ?? "el cliente"}`;
  try {
    await transporte(smtp).sendMail({ from: smtp.from, to: [...para].join(", "), subject: titulo,
      text: `${titulo}.\nRespondió: ${quien}\nTotal: ${a.total ?? ""}${a.ticket ? `\nTicket: ${a.ticket}` : ""}\n\nAbre la app: ${app}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111214"><p><b style="color:#0f9d75">vel</b><b>ia</b> · Seguridad e IT</p>
        <p style="font-size:18px"><b style="color:${ok ? "#0f7a5c" : "#c0392b"}">${esc(titulo)}</b></p>
        <p>Respondió: <b>${esc(a.respuesta_nombre ?? "")}</b>${a.respuesta_comentario ? `<br>Comentario: «${esc(a.respuesta_comentario)}»` : ""}<br>Total: ${esc(a.total ?? "")}${a.ticket ? `<br>Ticket: ${esc(a.ticket)}` : ""}</p>
        ${app ? `<p><a href="${esc(app)}" style="color:#0f9d75">Abrir la app</a></p>` : ""}</div>` });
    return json({ ok: true, enviados: para.size });
  } catch (e) { return json({ ok: false, error: errorSmtp(e) }); }
}

type Nota = { id: number; ticket_id: number; autor_id: string | null; autor_nombre: string | null; tipo: string; texto: string; avisado: boolean };

function correo(t: Record<string, any>, n: Nota, paraCliente: boolean, link: string) {
  const tipo = t.tipo === "I" ? "Incidente" : "Requerimiento";
  let titular = "Hay novedades en tu ticket";
  if (n.tipo === "comentario") titular = paraCliente ? `${n.autor_nombre ?? "Velia"} escribió en tu ticket` : `${n.autor_nombre ?? "El cliente"} escribió en el ticket`;
  else if (/creado$/.test(n.texto)) titular = paraCliente ? "Recibimos tu ticket" : `Nuevo ${tipo.toLowerCase()} de ${t.cliente_nombre ?? "un cliente"}`;
  else if (/^Asignado a/.test(n.texto)) titular = paraCliente ? `Tu ticket fue asignado a ${t.asignado_nombre ?? "un técnico"}` : "Te asignaron un ticket";
  else if (/^Estado:/.test(n.texto)) titular = `El ticket ahora está: ${ESTADOS[t.estado] ?? t.estado}`;
  const asunto = `[${t.numero}] ${titular} · ${t.titulo}`;
  const fila = (k: string, v: string) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7078;font-size:13px">${k}</td><td style="padding:4px 0;font-size:14px;color:#111214"><b>${esc(v)}</b></td></tr>`;
  const cuerpo = n.tipo === "comentario"
    ? `<div style="background:#f3f6f5;border-left:4px solid #0f9d75;padding:12px 14px;border-radius:6px;white-space:pre-wrap;font-size:15px;color:#111214">${esc(n.texto)}</div>`
    : `<p style="font-size:15px;color:#111214;margin:0">${esc(n.texto)}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#eef1f2;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f2;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#111214;padding:18px 24px;border-bottom:3px solid #0f9d75"><span style="font-size:24px;font-weight:bold;color:#0f9d75">vel</span><span style="font-size:24px;font-weight:bold;color:#ffffff">ia</span><span style="color:#a9b0b8;font-size:12px;margin-left:10px">Seguridad e IT · una marca de datanet.uy</span></td></tr>
<tr><td style="padding:24px">
<p style="margin:0 0 6px"><span style="background:${t.tipo === "I" ? "#d4380d" : "#1d6fd8"};color:#fff;font:bold 13px monospace;padding:3px 8px;border-radius:5px">${esc(t.numero)}</span> <span style="color:#6b7078;font-size:13px">${tipo}</span></p>
<h1 style="font-size:20px;line-height:1.3;color:#111214;margin:8px 0 4px">${esc(titular)}</h1>
<p style="font-size:15px;color:#4a5058;margin:0 0 16px">${esc(t.titulo)}</p>
${cuerpo}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0">${fila("Estado", ESTADOS[t.estado] ?? t.estado)}${fila("Prioridad", PRIOS[t.prioridad] ?? t.prioridad)}${fila("Responsable", t.asignado_nombre ?? "Sin asignar")}${t.cliente_nombre ? fila("Empresa", t.cliente_nombre) : ""}</table>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#0f9d75;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px;display:inline-block">Ver el ticket en el portal</a></p>
${paraCliente ? `<p style="font-size:13px;color:#6b7078;margin:0">Si es tu primera vez en el portal, elige «Crear cuenta» con <b>este mismo correo</b>: tu cuenta quedará vinculada a tu empresa automáticamente.</p>` : ""}
</td></tr>
<tr><td style="padding:14px 24px;background:#f6f8f8;color:#8a9097;font-size:12px">Recibes este aviso porque figuras como contacto del ticket ${esc(t.numero)}. Para responder, escribe un comentario en el portal.</td></tr>
</table></td></tr></table></body></html>`;
  const texto = `${titular}\n${t.numero} · ${t.titulo}\n\n${n.texto}\n\nEstado: ${ESTADOS[t.estado] ?? t.estado}\nResponsable: ${t.asignado_nombre ?? "Sin asignar"}\n\nVer el ticket: ${link}`;
  return { asunto, html, texto };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return new Response("bad request", { status: 400, headers: CORS }); }
  if (body.accion === "probar") return probar(req, body);
  if (body.accion === "enviar") return enviar(req, body);
  if (!env("NOTIF_SECRET") || req.headers.get("x-vigia-secret") !== env("NOTIF_SECRET")) return new Response("forbidden", { status: 403 });
  if (body.aprobacion_id) return avisoAprobacion(Number(body.aprobacion_id));
  const notaId = Number(body.nota_id);
  const { data: n } = await sb.from("ticket_notas").select("*").eq("id", notaId).maybeSingle<Nota>();
  if (!n || n.tipo === "interna" || n.avisado) return new Response("skip");
  const { data: t } = await sb.from("tickets").select("*").eq("id", n.ticket_id).maybeSingle();
  if (!t) return new Response("skip");
  const autor = n.autor_id ? (await sb.from("profiles").select("rol,email").eq("id", n.autor_id).maybeSingle()).data : null;
  const autorEsCliente = autor?.rol === "cliente";
  const autorMail = String(autor?.email ?? "").toLowerCase();

  // destinatarios del cliente (contactos elegidos en el ticket)
  let clientes: string[] = [];
  const avisarCliente = (n.tipo === "comentario" && !autorEsCliente) || (n.tipo === "evento" && AL_CLIENTE.test(n.texto));
  if (avisarCliente && t.destinatarios?.length) {
    const { data } = await sb.from("contactos").select("email").in("id", t.destinatarios);
    clientes = (data ?? []).map((c: { email: string }) => c.email.toLowerCase());
  }
  // equipo: el técnico asignado (o los administradores si no hay) cuando escribe el cliente o se asigna el ticket
  let equipo: string[] = [];
  const asignacion = n.tipo === "evento" && /^Asignado a/.test(n.texto) && t.asignado_id;
  const delCliente = autorEsCliente && (n.tipo === "comentario" || /creado$/.test(n.texto));
  if (asignacion || delCliente) {
    const q = t.asignado_id ? sb.from("profiles").select("email").eq("id", t.asignado_id) : sb.from("profiles").select("email").eq("rol", "admin");
    equipo = ((await q).data ?? []).map((p: { email: string }) => String(p.email).toLowerCase());
  }
  clientes = [...new Set(clientes)].filter((e) => e && e !== autorMail);
  equipo = [...new Set(equipo)].filter((e) => e && e !== autorMail && !clientes.includes(e));
  if (!clientes.length && !equipo.length) {
    await sb.from("ticket_notas").update({ avisado: true, aviso: "Sin destinatarios" }).eq("id", n.id);
    return new Response("nadie");
  }

  const smtp = await smtpGuardado();
  const mailer = transporte(smtp);
  const from = smtp.from;
  const link = `${env("APP_URL").replace(/\/?$/, "/")}?ticket=${encodeURIComponent(t.numero)}`;
  const enviados: string[] = [];
  try {
    if (clientes.length) { const m = correo(t, n, true, link); await mailer.sendMail({ from, replyTo: responderA(smtp), to: clientes.join(", "), subject: m.asunto, html: m.html, text: m.texto }); enviados.push(...clientes); }
    if (equipo.length) { const m = correo(t, n, false, link); await mailer.sendMail({ from, replyTo: responderA(smtp), to: equipo.join(", "), subject: m.asunto, html: m.html, text: m.texto }); enviados.push(...equipo); }
    await sb.from("ticket_notas").update({ avisado: true, aviso: enviados.join(", ") }).eq("id", n.id);
    return new Response("ok");
  } catch (e) {
    await sb.from("ticket_notas").update({ avisado: false, aviso: "Error al enviar: " + errorSmtp(e).slice(0, 200) }).eq("id", n.id);
    return new Response("error", { status: 500 });
  }
});
