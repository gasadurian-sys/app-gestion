// Velia · avisos por correo de tickets (Supabase Edge Function "notificar-ticket")
// La llama la base de datos (pg_net) cada vez que se agrega una nota visible al cliente.
// También la usa la app: probar el SMTP, enviar presupuestos con adjuntos y dar de alta / baja usuarios.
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

// ===== Empresas (multiempresa): la n.º 1 es Velia, dueña de la plataforma =====
type Org = { id: number; nombre: string };
let PRINCIPAL = 0;
async function principal(): Promise<number> {
  if (!PRINCIPAL) { const { data } = await sb.from("organizaciones").select("id").order("id").limit(1).maybeSingle(); PRINCIPAL = Number(data?.id ?? 1); }
  return PRINCIPAL;
}
async function orgInfo(id: number | null | undefined): Promise<Org> {
  const p = await principal();
  const oid = Number(id) || p;
  const { data } = await sb.from("organizaciones").select("id,nombre").eq("id", oid).maybeSingle();
  return { id: oid, nombre: String(data?.nombre ?? "Velia") };
}
const esPrincipal = (o: Org) => o.id === PRINCIPAL || (!PRINCIPAL && o.id === 1);
// cabecera de los correos: la marca Velia para la empresa principal; el nombre de la empresa para las demás
const marcaOscura = (o: Org) => esPrincipal(o)
  ? `<span style="font-size:24px;font-weight:bold;color:#0f9d75">vel</span><span style="font-size:24px;font-weight:bold;color:#ffffff">ia</span><span style="color:#a9b0b8;font-size:12px;margin-left:10px">Seguridad e IT · una marca de datanet.uy</span>`
  : `<span style="font-size:22px;font-weight:bold;color:#ffffff">${esc(o.nombre)}</span>`;
const marcaClara = (o: Org) => esPrincipal(o)
  ? `<b style="color:#0f9d75;font-size:22px">vel</b><b style="font-size:22px">ia</b> <span style="color:#6b7078;font-size:13px">· Seguridad e IT</span>`
  : `<b style="font-size:22px">${esc(o.nombre)}</b>`;

async function smtpGuardado(org: number | null = null): Promise<Smtp> {
  const p = await principal();
  const oid = Number(org) || p;
  const { data } = await sb.rpc("correo_smtp_servicio", { p_org: oid });
  const d = (data ?? {}) as Record<string, string>;
  // los secretos SMTP_* de respaldo son solo de la empresa principal (Velia)
  const e = (k: string, def = "") => oid === p ? env(k, def) : def;
  const port = Number(d.smtp_port || e("SMTP_PORT", "465"));
  return {
    host: d.smtp_host || e("SMTP_HOST", oid === p ? "smtppro.zoho.com" : ""), port,
    secure: d.smtp_secure || (port === 465 ? "ssl" : "starttls"),
    user: d.smtp_user || e("SMTP_USER"), pass: d.smtp_pass || e("SMTP_PASS"),
    from: d.smtp_from || e("SMTP_FROM") || d.smtp_user || e("SMTP_USER"),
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
  const { data: miOrg } = await yo.rpc("mi_org");
  const o = await orgInfo(miOrg as number);
  const g = await smtpGuardado(o.id), c = (body.cfg ?? {}) as Partial<Smtp>;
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
    await t.sendMail({ from: cfg.from, to: para, subject: `Prueba de correo · ${o.nombre}`,
      text: `Si recibes este correo, la configuración SMTP funciona.\nServidor: ${cfg.host}:${cfg.port} (${cfg.secure})\nUsuario: ${cfg.user}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111214"><p>${marcaClara(o)}</p><p>Si recibes este correo, la configuración SMTP funciona.</p><p style="color:#6b7078;font-size:13px">Servidor: ${esc(cfg.host)}:${cfg.port} (${cfg.secure === "ssl" ? "SSL/TLS" : "STARTTLS"})<br>Usuario: ${esc(cfg.user)}</p></div>` });
    return json({ ok: true });
  } catch (e) {
    return json({ ok: false, error: errorSmtp(e) });
  }
}

// las respuestas del cliente vuelven a la casilla del remitente (sirve también con Brevo o Resend, cuyo usuario no es un correo)
const responderA = (c: Smtp) => (c.from.match(/<([^>]+)>/)?.[1] ?? (c.from.includes("@") ? c.from : c.user)).trim();

// registro de actividad (Logs): nunca hace fallar lo principal
async function anotar(usuario: string | null, categoria: string, accion: string, detalle = "", usuarioId: string | null = null, org: number | null = null) {
  try { await sb.from("registro").insert({ usuario: usuario || "sistema", usuario_id: usuarioId, categoria, accion: accion.slice(0, 200), detalle: detalle.slice(0, 1000), org_id: Number(org) || await principal() }); } catch (_) { /* sin registro */ }
}

// usuarios del equipo marcados en Tickets → Usuarios para recibir copia de todos los correos
async function copias(excluir: string[] = [], org: number | null = null): Promise<string[]> {
  const { data, error } = await sb.from("profiles").select("email").eq("copia_correos", true).in("rol", ["admin", "tecnico"]).eq("org_id", Number(org) || await principal());
  if (error) return [];
  const fuera = new Set(excluir.map((x) => x.toLowerCase()));
  return [...new Set((data ?? []).map((p: { email: string }) => String(p.email ?? "").toLowerCase()).filter((e) => e && !fuera.has(e)))];
}

// Envío de un presupuesto desde la app (técnicos y administradores), con el PDF adjunto
async function enviar(req: Request, body: Record<string, any>) {
  const auth = req.headers.get("Authorization") ?? "";
  const yo = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } } });
  const { data: u } = await yo.auth.getUser();
  if (!u?.user) return json({ ok: false, error: "Sesión vencida: vuelve a entrar a la app." }, 401);
  // la lectura del perfil pasa por las reglas de la base (incluido el código del celular si está activado)
  const { data: pf } = await yo.from("profiles").select("rol,permisos,org_id").eq("id", u.user.id).maybeSingle();
  if (!pf || !["admin", "tecnico"].includes(pf.rol) || !pf.org_id) return json({ ok: false, error: "Solo el equipo puede enviar presupuestos." }, 403);
  if (body.tipo === "cobro" && pf.rol !== "admin") return json({ ok: false, error: "Solo un administrador puede enviar avisos de cobro." }, 403);
  const necesita = body.tipo === "resumen" ? "resumen" : "presupuestos";
  if (pf.rol !== "admin" && !(pf.permisos ?? []).includes(necesita))
    return json({ ok: false, error: necesita === "resumen" ? "No tienes permiso para enviar resúmenes mensuales." : "No tienes permiso para enviar presupuestos." }, 403);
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
  // otros archivos adjuntos del presupuesto (PDF, Excel, TXT, imágenes)
  const extra = (Array.isArray(body.adjuntos) ? body.adjuntos : []).filter((a: any) => a && typeof a.base64 === "string" && /^[A-Za-z0-9+/=\r\n]*$/.test(a.base64));
  if (extra.length > 10) return json({ ok: false, error: "Máximo 10 archivos adjuntos por correo." }, 400);
  if (extra.reduce((n: number, a: any) => n + a.base64.length, adj ? adj.base64.length : 0) > 26_000_000) return json({ ok: false, error: "Los adjuntos suman demasiado (máximo unos 18 MB en total)." }, 400);
  const nombreArchivo = (n: unknown, d: string) => String(n || d).replace(/[\\/:*?"<>|\r\n]+/g, "-").slice(0, 120) || d;
  const smtp = await smtpGuardado(pf.org_id);
  if (!smtp.host || !smtp.user || !smtp.pass) return json({ ok: false, error: "Falta configurar el servidor de correo en Mi empresa → Correo." }, 400);
  const cco = await copias([...para, ...cc], pf.org_id);
  try {
    await transporte(smtp).sendMail({
      from: smtp.from, replyTo: responderA(smtp), to: para.join(", "), cc: cc.length ? cc.join(", ") : undefined, bcc: cco.length ? cco.join(", ") : undefined, subject: asunto, text: texto,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111214">${esc(texto).replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:#0f9d75">${u}</a>`).replace(/\n/g, "<br>")}${extra.map((a: any, i: number) => a.inline && /^image\/(png|jpe?g|gif|webp)$/.test(String(a.tipo)) ? `<p style="margin:12px 0 0"><img src="cid:pegada${i}@velia" alt="" style="max-width:100%;height:auto;border-radius:8px"></p>` : "").join("")}${boton ? `<p style="margin:22px 0"><a href="${esc(boton.url)}" style="background:#0f9d75;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:bold;display:inline-block">${esc(boton.texto)}</a></p>` : ""}</div>`,
      attachments: [
        ...(adj ? [{ filename: String(adj.nombre || "Presupuesto.pdf").replace(/[^\w.\- ]+/g, "-").slice(0, 100), content: adj.base64, encoding: "base64", contentType: "application/pdf" }] : []),
        ...extra.map((a: any, i: number) => ({ filename: nombreArchivo(a.nombre, `adjunto-${i + 1}`), content: a.base64, encoding: "base64", contentType: /^[\w.+-]+\/[\w.+-]+$/.test(String(a.tipo)) ? String(a.tipo) : "application/octet-stream", ...(a.inline && /^image\/(png|jpe?g|gif|webp)$/.test(String(a.tipo)) ? { cid: `pegada${i}@velia` } : {}) })),
      ],
    });
    const nArch = (adj ? 1 : 0) + extra.length;
    await anotar(u.user.email ?? null, body.tipo === "resumen" ? "resumen" : body.tipo === "cobro" ? "cobros" : "presupuesto", body.tipo === "resumen" ? "Resumen enviado por correo" : body.tipo === "cobro" ? "Aviso de saldo pendiente enviado" : "Presupuesto enviado por correo",
      `${asunto} → ${[...para, ...cc].join(", ")}${nArch ? ` · ${nArch} adjunto${nArch > 1 ? "s" : ""}` : ""}`, u.user.id, pf.org_id);
    return json({ ok: true });
  } catch (e) {
    await anotar(u.user.email ?? null, "correo", "Error al enviar correo", `${asunto} → ${para.join(", ")}: ${errorSmtp(e)}`, u.user.id, pf.org_id);
    return json({ ok: false, error: errorSmtp(e) });
  }
}

// El cliente respondió un presupuesto por el enlace: aviso al equipo y nota interna en el ticket vinculado
async function avisoAprobacion(id: number) {
  const { data: a } = await sb.from("aprobaciones").select("*").eq("id", id).maybeSingle();
  if (!a || !["aprobado", "rechazado"].includes(a.estado)) return json({ ok: false, error: "sin respuesta" });
  const ok = a.estado === "aprobado";
  const o = await orgInfo(a.org_id);
  const quien = `${a.respuesta_nombre ?? "El cliente"}${a.respuesta_comentario ? ` · Comentario: «${a.respuesta_comentario}»` : ""}`;
  if (a.ticket) {
    const { data: t } = await sb.from("tickets").select("id").eq("numero", a.ticket).eq("org_id", o.id).maybeSingle();
    if (t) await sb.from("ticket_notas").insert({ ticket_id: t.id, tipo: "interna", autor_nombre: o.nombre,
      texto: `Presupuesto Nº ${a.numero} ${ok ? "APROBADO" : "NO aprobado"} por el cliente desde el enlace del correo (${quien}).` });
  }
  const { data: eq } = await sb.from("profiles").select("id,email,rol").in("rol", ["admin"]).eq("org_id", o.id);
  const para = new Set<string>((eq ?? []).map((p: any) => String(p.email ?? "").toLowerCase()).filter(Boolean));
  if (a.creado_por) { const { data: c } = await sb.from("profiles").select("email").eq("id", a.creado_por).maybeSingle(); if (c?.email) para.add(String(c.email).toLowerCase()); }
  for (const e of await copias([], o.id)) para.add(e);
  if (!para.size) return json({ ok: true, enviados: 0 });
  const smtp = await smtpGuardado(o.id);
  const app = env("APP_URL");
  const titulo = `Presupuesto Nº ${a.numero} ${ok ? "aprobado" : "no aprobado"} por ${a.cliente ?? "el cliente"}`;
  try {
    await transporte(smtp).sendMail({ from: smtp.from, to: [...para].join(", "), subject: titulo,
      text: `${titulo}.\nRespondió: ${quien}\nTotal: ${a.total ?? ""}${a.ticket ? `\nTicket: ${a.ticket}` : ""}\n\nAbre la app: ${app}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111214"><p>${marcaClara(o)}</p>
        <p style="font-size:18px"><b style="color:${ok ? "#0f7a5c" : "#c0392b"}">${esc(titulo)}</b></p>
        <p>Respondió: <b>${esc(a.respuesta_nombre ?? "")}</b>${a.respuesta_comentario ? `<br>Comentario: «${esc(a.respuesta_comentario)}»` : ""}<br>Total: ${esc(a.total ?? "")}${a.ticket ? `<br>Ticket: ${esc(a.ticket)}` : ""}</p>
        ${app ? `<p><a href="${esc(app)}" style="color:#0f9d75">Abrir la app</a></p>` : ""}</div>` });
    return json({ ok: true, enviados: para.size });
  } catch (e) { return json({ ok: false, error: errorSmtp(e) }); }
}

type Nota = { id: number; ticket_id: number; autor_id: string | null; autor_nombre: string | null; tipo: string; texto: string; avisado: boolean; adjuntos?: any[]; origen?: string | null };

// ===== WhatsApp (API oficial de Meta; se configura en la app: Mi empresa → WhatsApp) =====
const waNorm = (t: unknown) => {
  let d = String(t ?? "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.length === 9 && d.startsWith("09")) d = "598" + d.slice(1);
  else if (d.length === 8 && /^[924]/.test(d)) d = "598" + d;
  return d;
};
const waParam = (t: unknown, max = 300) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, max) || "-";
async function waCfg(): Promise<Record<string, string>> { const { data } = await sb.rpc("wa_servicio"); return (data ?? {}) as Record<string, string>; }
async function waApi(c: Record<string, string>, path: string, body: unknown) {
  const r = await fetch(`${env("WA_GRAPH_URL", "https://graph.facebook.com")}/${c.wa_version || "v23.0"}/${path}`, { method: "POST", headers: { Authorization: `Bearer ${c.wa_token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.error_data?.details || j?.error?.message || `WhatsApp respondió ${r.status}`);
  return j;
}
async function waSubir(c: Record<string, string>, buf: Uint8Array, tipo: string, nombre: string) {
  const fd = new FormData();
  fd.append("messaging_product", "whatsapp"); fd.append("type", tipo);
  fd.append("file", new Blob([buf], { type: tipo }), nombre);
  const r = await fetch(`${env("WA_GRAPH_URL", "https://graph.facebook.com")}/${c.wa_version || "v23.0"}/${c.wa_phone_id}/media`, { method: "POST", headers: { Authorization: `Bearer ${c.wa_token}` }, body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id) throw new Error(j?.error?.message || "No se pudo subir el archivo a WhatsApp");
  return String(j.id);
}
async function waEnviar(c: Record<string, string>, to: string, msg: Record<string, unknown>, texto: string, ticket: number | null) {
  try {
    const j = await waApi(c, `${c.wa_phone_id}/messages`, { messaging_product: "whatsapp", recipient_type: "individual", to, ...msg });
    await sb.from("wa_mensajes").insert({ wa_id: j?.messages?.[0]?.id ?? null, numero: to, direccion: "out", tipo: String(msg.type), texto, ticket_id: ticket, estado: "enviado" });
    return "";
  } catch (e) {
    const err = String((e as Error).message).slice(0, 200);
    await sb.from("wa_mensajes").insert({ numero: to, direccion: "out", tipo: String(msg.type), texto, ticket_id: ticket, estado: "error", error: err });
    return err;
  }
}
// dentro de las 24 h desde el último mensaje del cliente se puede escribir libremente; si no, hace falta una plantilla
async function waVentana(to: string) {
  const { data } = await sb.from("wa_mensajes").select("created_at").eq("numero", to).eq("direccion", "in").order("created_at", { ascending: false }).limit(1).maybeSingle();
  return !!data && Date.now() - new Date(data.created_at).getTime() < 23.5 * 3600_000;
}
function waResumen(t: Record<string, any>, n: Nota) {
  if (n.tipo === "comentario") return `${n.autor_nombre ?? "Velia"} escribió: ${n.texto}`;
  if (/creado$/.test(n.texto)) return `recibimos tu pedido «${t.titulo}»`;
  if (/^Estado:/.test(n.texto)) return `el estado ahora es ${ESTADOS[t.estado] ?? t.estado}`;
  if (/^Asignado a/.test(n.texto)) return `lo atiende ${t.asignado_nombre ?? "nuestro equipo"}`;
  return n.texto;
}
async function avisarWhatsApp(t: Record<string, any>, n: Nota, avisarCliente: boolean, alEquipo: boolean, autorId: string | null, link: string) {
  const c = await waCfg();
  if (c.wa_activo !== "si" || !c.wa_token || !c.wa_phone_id) return "";
  const idioma = c.wa_idioma || "es";
  const hechos: string[] = [];
  // al cliente: los contactos del ticket que aceptaron avisos por WhatsApp y quien lo abrió por WhatsApp
  const desdeWa = n.origen === "whatsapp" || (n.tipo === "evento" && /creado$/.test(n.texto) && t.origen === "whatsapp");
  const estadoOk = c.wa_avisar_estados !== "no" || n.tipo === "comentario";
  if (avisarCliente && !desdeWa && estadoOk && !/^Asignado a/.test(n.texto)) {
    const nums = new Map<string, string>();
    if (t.destinatarios?.length) {
      const { data } = await sb.from("contactos").select("nombre,telefono,wa_avisos").in("id", t.destinatarios);
      for (const k of data ?? []) if (k.wa_avisos && waNorm(k.telefono)) nums.set(waNorm(k.telefono), k.nombre ?? "");
    }
    if (t.origen === "whatsapp" && t.wa_numero && !nums.has(t.wa_numero)) nums.set(t.wa_numero, t.wa_nombre ?? "");
    for (const [to, nombre] of nums) {
      let err = "";
      if (await waVentana(to)) {
        const cuerpo = `*${t.numero}* · ${t.titulo}\n${waResumen(t, n)}\n\nPodés responder por acá o verlo en ${link}`;
        err = await waEnviar(c, to, { type: "text", text: { body: cuerpo.slice(0, 4000), preview_url: false } }, cuerpo, t.id);
        // archivos de la conversación (hasta 3)
        if (!err && n.tipo === "comentario" && Array.isArray(n.adjuntos)) {
          for (const a of n.adjuntos.slice(0, 3)) {
            if (!String(a?.path ?? "").startsWith(`${t.id}/pub/`)) continue;
            try {
              const { data } = await sb.storage.from("tickets").download(a.path);
              if (!data) continue;
              const buf = new Uint8Array(await data.arrayBuffer());
              if (buf.length > 15_000_000) continue;
              const tipo = String(a.tipo || "application/octet-stream");
              const id = await waSubir(c, buf, tipo, String(a.nombre || "archivo"));
              const img = /^image\/(png|jpe?g)$/.test(tipo);
              await waEnviar(c, to, img ? { type: "image", image: { id } } : { type: "document", document: { id, filename: String(a.nombre || "archivo") } }, "📎 " + (a.nombre || "archivo"), t.id);
            } catch (_) { /* el aviso de texto ya salió */ }
          }
        }
      } else {
        const pl = c.wa_pl_cliente || "velia_ticket_cliente";
        const params = [waParam((nombre || "").split(" ")[0] || "cliente", 60), waParam(t.numero, 40), waParam(waResumen(t, n)), waParam(link, 500)];
        err = await waEnviar(c, to, { type: "template", template: { name: pl, language: { code: idioma }, components: [{ type: "body", parameters: params.map((x) => ({ type: "text", text: x })) }] } }, `Plantilla ${pl}: ${params.slice(1, 3).join(" · ")}`, t.id);
      }
      hechos.push(`${to}${err ? " (error: " + err + ")" : ""}`);
      // si el cliente contesta por WhatsApp, su respuesta se suma a este ticket
      if (!err && ["nuevo", "en_curso", "en_espera"].includes(t.estado)) {
        try { await sb.from("wa_sesiones").upsert({ numero: to, paso: "ticket", ticket_id: t.id, datos: {}, updated_at: new Date().toISOString() }); } catch (_) { /* */ }
      }
    }
  }
  // al equipo: el técnico asignado (o los administradores) que pidieron avisos por WhatsApp
  if (alEquipo) {
    const q = t.asignado_id ? sb.from("profiles").select("id,whatsapp,wa_avisos").eq("id", t.asignado_id) : sb.from("profiles").select("id,whatsapp,wa_avisos").eq("rol", "admin").eq("org_id", t.org_id);
    const tipo = t.tipo === "I" ? "Incidente" : "Requerimiento";
    const titulo = n.tipo === "comentario" ? `Mensaje del cliente en ${t.numero}` : /creado$/.test(n.texto) ? `Nuevo ${tipo.toLowerCase()} ${t.numero}` : `Te asignaron el ${t.numero}`;
    const detalle = `${t.cliente_nombre ?? "Sin cliente"} · ${t.titulo}${n.tipo === "comentario" ? " · " + n.texto : ""}${desdeWa ? " (por WhatsApp)" : ""}`;
    for (const p of (await q).data ?? []) {
      const to = waNorm(p.whatsapp);
      if (!p.wa_avisos || !to || p.id === autorId) continue;
      const pl = c.wa_pl_equipo || "velia_aviso_equipo";
      const params = [waParam(titulo, 120), waParam(detalle), waParam(link, 500)];
      const err = await waEnviar(c, to, { type: "template", template: { name: pl, language: { code: idioma }, components: [{ type: "body", parameters: params.map((x) => ({ type: "text", text: x })) }] } }, `Plantilla ${pl}: ${params[0]}`, t.id);
      hechos.push(`equipo ${to}${err ? " (error: " + err + ")" : ""}`);
    }
  }
  return hechos.join(", ");
}

function correo(t: Record<string, any>, n: Nota, paraCliente: boolean, link: string, imgs: { cid: string; nombre: string }[] = [], o: Org = { id: 1, nombre: "Velia" }) {
  const tipo = t.tipo === "I" ? "Incidente" : "Requerimiento";
  let titular = "Hay novedades en tu ticket";
  if (n.tipo === "comentario") titular = paraCliente ? `${n.autor_nombre ?? o.nombre} escribió en tu ticket` : `${n.autor_nombre ?? "El cliente"} escribió en el ticket`;
  else if (/creado$/.test(n.texto)) titular = paraCliente ? "Recibimos tu ticket" : `Nuevo ${tipo.toLowerCase()} de ${t.cliente_nombre ?? "un cliente"}`;
  else if (/^Asignado a/.test(n.texto)) titular = paraCliente ? `Tu ticket fue asignado a ${t.asignado_nombre ?? "un técnico"}` : "Te asignaron un ticket";
  else if (/^Estado:/.test(n.texto)) titular = `El ticket ahora está: ${ESTADOS[t.estado] ?? t.estado}`;
  const asunto = `[${t.numero}] ${titular} · ${t.titulo}`;
  const fila = (k: string, v: string) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7078;font-size:13px">${k}</td><td style="padding:4px 0;font-size:14px;color:#111214"><b>${esc(v)}</b></td></tr>`;
  const cuerpo = n.tipo === "comentario"
    ? `<div style="background:#f3f6f5;border-left:4px solid #0f9d75;padding:12px 14px;border-radius:6px;white-space:pre-wrap;font-size:15px;color:#111214">${esc(n.texto)}</div>`
    : `<p style="font-size:15px;color:#111214;margin:0">${esc(n.texto)}</p>${/creado$/.test(n.texto) && t.descripcion ? `<div style="background:#f3f6f5;border-left:4px solid #0f9d75;padding:12px 14px;border-radius:6px;white-space:pre-wrap;font-size:15px;color:#111214;margin-top:12px">${esc(t.descripcion)}</div>` : ""}`;
  const fotos = imgs.map((i) => `<p style="margin:12px 0 0"><img src="cid:${i.cid}" alt="${esc(i.nombre)}" style="max-width:100%;height:auto;border-radius:8px;border:1px solid #dfe5e3"></p>`).join("");
  const html = `<!doctype html><html><body style="margin:0;background:#eef1f2;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f2;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#111214;padding:18px 24px;border-bottom:3px solid #0f9d75">${marcaOscura(o)}</td></tr>
<tr><td style="padding:24px">
<p style="margin:0 0 6px"><span style="background:${t.tipo === "I" ? "#d4380d" : "#1d6fd8"};color:#fff;font:bold 13px monospace;padding:3px 8px;border-radius:5px">${esc(t.numero)}</span> <span style="color:#6b7078;font-size:13px">${tipo}</span></p>
<h1 style="font-size:20px;line-height:1.3;color:#111214;margin:8px 0 4px">${esc(titular)}</h1>
<p style="font-size:15px;color:#4a5058;margin:0 0 16px">${esc(t.titulo)}</p>
${cuerpo}${fotos}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0">${fila("Estado", ESTADOS[t.estado] ?? t.estado)}${fila("Prioridad", PRIOS[t.prioridad] ?? t.prioridad)}${fila("Responsable", t.asignado_nombre ?? "Sin asignar")}${t.cliente_nombre ? fila("Empresa", t.cliente_nombre) : ""}</table>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#0f9d75;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px;display:inline-block">Ver el ticket en el portal</a></p>
${paraCliente ? `<p style="font-size:13px;color:#6b7078;margin:0">Si es tu primera vez en el portal, elige «Crear cuenta» con <b>este mismo correo</b>: tu cuenta quedará vinculada a tu empresa automáticamente.</p>` : ""}
</td></tr>
<tr><td style="padding:14px 24px;background:#f6f8f8;color:#8a9097;font-size:12px">Recibes este aviso porque figuras como contacto del ticket ${esc(t.numero)}. Para responder, escribe un comentario en el portal.</td></tr>
</table></td></tr></table></body></html>`;
  const texto = `${titular}\n${t.numero} · ${t.titulo}\n\n${n.texto}\n\nEstado: ${ESTADOS[t.estado] ?? t.estado}\nResponsable: ${t.asignado_nombre ?? "Sin asignar"}\n\nVer el ticket: ${link}`;
  return { asunto, html, texto };
}


// ===== Usuarios: alta (invitación por correo o contraseña definida por el admin), reenvío y baja =====
const ROLES = ["admin", "tecnico", "cliente"];
async function adminLlamador(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  const yo = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } } });
  const { error: noAdmin } = await yo.rpc("correo_config"); // la base valida administrador + código del celular
  if (noAdmin) return null;
  const { data: u } = await yo.auth.getUser();
  if (!u?.user) return null;
  const { data: org } = await yo.rpc("mi_org");
  const { data: sa } = await yo.rpc("es_superadmin");
  return { id: u.user.id, email: u.user.email ?? null, org: Number(org) || 0, superadmin: !!sa };
}
const plantilla = (titulo: string, parrafos: string[], boton: { url: string; texto: string } | null, pie: string, o: Org = { id: 1, nombre: "Velia" }) =>
  `<!doctype html><html><body style="margin:0;background:#f3f5f5;font-family:Arial,sans-serif;color:#111214"><table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 0"><tr><td align="center"><table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="padding:20px 24px;border-bottom:3px solid #0f9d75">${marcaClara(o)}</td></tr>
<tr><td style="padding:22px 24px;font-size:15px;line-height:1.55"><h2 style="margin:0 0 12px;font-size:19px">${esc(titulo)}</h2>${parrafos.map((p) => `<p style="margin:0 0 12px">${p}</p>`).join("")}
${boton ? `<p style="margin:22px 0"><a href="${esc(boton.url)}" style="background:#0f9d75;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:bold;display:inline-block">${esc(boton.texto)}</a></p><p style="font-size:12px;color:#8a9097;margin:0;word-break:break-all">Si el botón no funciona, copia este enlace en el navegador:<br>${esc(boton.url)}</p>` : ""}
</td></tr><tr><td style="padding:14px 24px;background:#f6f8f8;color:#8a9097;font-size:12px">${esc(pie)}</td></tr></table></td></tr></table></body></html>`;

async function mandar(para: string, asunto: string, html: string, texto: string, org: number | null = null) {
  const smtp = await smtpGuardado(org);
  if (!smtp.host || !smtp.user || !smtp.pass) return "Falta configurar el servidor de correo en Mi empresa → Correo.";
  try { await transporte(smtp).sendMail({ from: smtp.from, replyTo: responderA(smtp), to: para, subject: asunto, html, text: texto }); return ""; }
  catch (e) { return errorSmtp(e); }
}
function correoInvitacion(nombre: string, email: string, link: string, nueva: boolean, o: Org = { id: 1, nombre: "Velia" }) {
  const titulo = nueva ? `Te invitamos a ${o.nombre}` : "Crea o cambia tu contraseña";
  const p = [
    `Hola${nombre ? " " + esc(nombre) : ""},`,
    nueva ? `Se creó una cuenta para <b>${esc(email)}</b> en el portal de ${esc(o.nombre)} (tickets y presupuestos).` : `Recibimos un pedido para que elijas la contraseña de tu cuenta <b>${esc(email)}</b> en ${esc(o.nombre)}.`,
    "Pulsa el botón para elegir tu contraseña. El enlace es personal y sirve una sola vez; si vence, pide al administrador que te lo reenvíe.",
  ];
  const html = plantilla(titulo, p, { url: link, texto: "Crear mi contraseña" }, "Si no esperabas este correo, puedes ignorarlo.", o);
  const texto = `${titulo}\n\nCuenta: ${email}\nPara elegir tu contraseña abre este enlace (sirve una sola vez):\n${link}`;
  return { asunto: nueva ? `Tu cuenta en ${o.nombre}` : `Elige tu contraseña de ${o.nombre}`, html, texto };
}
function correoAlta(nombre: string, email: string, app: string, o: Org = { id: 1, nombre: "Velia" }) {
  const p = [
    `Hola${nombre ? " " + esc(nombre) : ""},`,
    `Se creó tu cuenta <b>${esc(email)}</b> en el portal de ${esc(o.nombre)} (tickets y presupuestos).`,
    "Entra con este correo y la contraseña que te indicó el administrador. Te recomendamos cambiarla al ingresar (Mi empresa → Seguridad, o «¿Olvidaste tu contraseña?»).",
  ];
  return { asunto: `Tu cuenta en ${o.nombre}`, html: plantilla("Tu cuenta está lista", p, { url: app, texto: `Entrar a ${o.nombre}` }, "La contraseña nunca se envía por correo.", o), texto: `Tu cuenta ${email} está lista en ${app}\nEntra con la contraseña que te indicó el administrador.` };
}
async function borrarArchivos(uid: string) {
  try {
    const b = sb.storage.from("adjuntos");
    const { data: carpetas } = await b.list(uid, { limit: 1000 });
    for (const c of carpetas ?? []) {
      const { data: fs } = await b.list(`${uid}/${c.name}`, { limit: 1000 });
      const paths = (fs ?? []).map((f) => `${uid}/${c.name}/${f.name}`);
      if (paths.length) await b.remove(paths);
    }
  } catch (_) { /* sin adjuntos o sin espacio de archivos */ }
}
async function usuarios(req: Request, body: Record<string, any>) {
  const yo = await adminLlamador(req);
  if (!yo || !yo.org) return json({ ok: false, error: "Solo un administrador (con el código del celular, si lo tiene activado) puede gestionar usuarios." }, 403);
  const o = await orgInfo(yo.org);
  // cada administrador solo gestiona usuarios de su propia empresa
  const deMiEmpresa = async (id: string) => {
    const { data } = await sb.from("profiles").select("org_id").eq("id", id).maybeSingle();
    return !!data && Number(data.org_id) === yo.org;
  };
  // dirección de la app para los enlaces: el secreto APP_URL o, si falta, la dirección desde donde se usa la app
  const origen = (req.headers.get("Origin") ?? "").trim();
  const app = (env("APP_URL").trim() || (/^https:\/\/[^\s/]+$/.test(origen) ? origen : "")).replace(/\/?$/, "/");
  const sinApp = () => json({ ok: false, error: "Falta el secreto APP_URL en Edge Functions → Secrets (valor: https://app.velia.uy/)." }, 400);

  if (body.accion === "usuario_borrar") {
    const id = String(body.id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "Usuario no válido." }, 400);
    if (id === yo.id) return json({ ok: false, error: "No puedes eliminar tu propia cuenta." }, 400);
    if (!await deMiEmpresa(id)) return json({ ok: false, error: "Ese usuario no es de tu empresa." }, 403);
    const quien = (await sb.auth.admin.getUserById(id)).data?.user?.email ?? id;
    await borrarArchivos(id);
    const { error } = await sb.auth.admin.deleteUser(id);
    if (error && !/not found/i.test(error.message)) return json({ ok: false, error: "No se pudo eliminar: " + error.message }, 400);
    await sb.from("profiles").delete().eq("id", id);
    await anotar(yo.email ?? null, "usuarios", "Usuario eliminado: " + quien, "", yo.id, yo.org);
    return json({ ok: true });
  }

  if (body.accion === "usuario_reenviar") {
    if (!/^https:\/\//.test(app)) return sinApp();
    const id = String(body.id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id) || !await deMiEmpresa(id)) return json({ ok: false, error: "Ese usuario no es de tu empresa." }, 403);
    const { data: u, error } = await sb.auth.admin.getUserById(id);
    if (error || !u?.user?.email) return json({ ok: false, error: "No se encontró el usuario." }, 404);
    const { data: pf } = await sb.from("profiles").select("nombre").eq("id", id).maybeSingle();
    const { data: l, error: le } = await sb.auth.admin.generateLink({ type: "recovery", email: u.user.email, options: { redirectTo: app } });
    if (le || !l?.properties?.action_link) return json({ ok: false, error: "No se pudo generar el enlace: " + (le?.message ?? "") }, 400);
    const m = correoInvitacion(pf?.nombre ?? "", u.user.email, l.properties.action_link, !u.user.last_sign_in_at, o);
    const fallo = await mandar(u.user.email, m.asunto, m.html, m.texto, yo.org);
    await anotar(yo.email ?? null, "usuarios", "Acceso reenviado a " + u.user.email, fallo ? "No se pudo enviar el correo: " + fallo : "Correo enviado", yo.id, yo.org);
    return json(fallo ? { ok: true, enviado: false, error: fallo, link: l.properties.action_link } : { ok: true, enviado: true });
  }

  // usuario_crear
  if (!/^https:\/\//.test(app)) return sinApp();
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!/^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/.test(email)) return json({ ok: false, error: "Escribe un correo válido." }, 400);
  const nombre = String(body.nombre ?? "").trim().slice(0, 120) || email.split("@")[0];
  const rol = ROLES.includes(body.rol) ? body.rol : "cliente";
  const clienteId = rol === "cliente" && Number(body.cliente_id) > 0 ? Number(body.cliente_id) : null;
  const particular = rol === "cliente" && !clienteId && !!body.particular;
  const modo = body.modo === "clave" ? "clave" : "invitar";
  const clave = String(body.clave ?? "");
  if (modo === "clave" && clave.length < 10) return json({ ok: false, error: "La contraseña debe tener al menos 10 caracteres." }, 400);
  // reglas del plan de la empresa: usuarios del equipo contratados y portal de clientes
  const { data: plan } = await sb.from("organizaciones").select("usuarios_max,portal,activa").eq("id", yo.org).maybeSingle();
  if (!plan?.activa) return json({ ok: false, error: "La empresa está suspendida." }, 403);
  if (rol === "cliente" && !plan.portal) return json({ ok: false, error: "El portal de clientes no está incluido en tu plan. Pídelo para invitar a tus clientes." }, 403);
  if (rol !== "cliente") {
    const { count } = await sb.from("profiles").select("id", { count: "exact", head: true }).eq("org_id", yo.org).in("rol", ["admin", "tecnico"]);
    if ((count ?? 0) >= plan.usuarios_max) return json({ ok: false, error: `Tu plan permite ${plan.usuarios_max} usuarios del equipo. Pide ampliar el plan para sumar otro.` }, 403);
  }
  if (clienteId) {
    const { data: ce } = await sb.from("clientes").select("org_id").eq("id", clienteId).maybeSingle();
    if (!ce || Number(ce.org_id) !== yo.org) return json({ ok: false, error: "Empresa cliente no válida." }, 400);
  }
  { const { data: ya } = await sb.from("profiles").select("org_id").eq("email", email).maybeSingle();
    if (ya?.org_id && Number(ya.org_id) !== yo.org) return json({ ok: false, error: "Ese correo ya usa la app en otra empresa." }, 400); }

  let id = "", link = "";
  if (modo === "clave") {
    const { data, error } = await sb.auth.admin.createUser({ email, password: clave, email_confirm: true, user_metadata: { nombre } });
    if (error) return json({ ok: false, error: /already|exists|registered/i.test(error.message) ? "Ya existe una cuenta con ese correo." : /password/i.test(error.message) ? "La contraseña no cumple los requisitos: " + error.message : error.message }, 400);
    id = data.user.id;
  } else {
    const { data, error } = await sb.auth.admin.generateLink({ type: "invite", email, options: { redirectTo: app, data: { nombre } } });
    if (error) return json({ ok: false, error: /already|exists|registered/i.test(error.message) ? "Ya existe una cuenta con ese correo." : error.message }, 400);
    id = data.user.id; link = data.properties.action_link;
  }
  // el perfil lo crea la base al dar de alta la cuenta; aquí se fijan nombre, rol y empresa
  const PERMISOS = ["presupuestos", "catalogo", "clientes", "resumen"];
  const permisos = rol === "tecnico" ? (Array.isArray(body.permisos) ? body.permisos : []).filter((x: unknown) => PERMISOS.includes(String(x))) : [];
  const { error: pe } = await sb.from("profiles").upsert({ id, email, nombre, rol, cliente_id: clienteId, permisos, org_id: yo.org });
  if (pe) return json({ ok: false, error: "La cuenta se creó, pero no se pudo guardar el rol: " + pe.message }, 400);
  if (clienteId) await sb.from("contactos").upsert({ cliente_id: clienteId, nombre, email, org_id: yo.org }, { onConflict: "cliente_id,email", ignoreDuplicates: true });
  if (particular) {
    const { data: k } = await sb.from("contactos").select("id").is("cliente_id", null).eq("email", email).eq("org_id", yo.org).maybeSingle();
    if (!k) await sb.from("contactos").insert({ cliente_id: null, nombre, email, org_id: yo.org });
  }
  await anotar(yo.email ?? null, "usuarios", "Usuario creado: " + email, `rol ${rol} · ${modo === "invitar" ? "invitación por correo" : "contraseña definida por el administrador"}`, yo.id, yo.org);
  if (modo === "invitar") {
    const m = correoInvitacion(nombre, email, link, true, o);
    const fallo = await mandar(email, m.asunto, m.html, m.texto, yo.org);
    return json(fallo ? { ok: true, id, enviado: false, error: fallo, link } : { ok: true, id, enviado: true });
  }
  if (body.avisar === false) return json({ ok: true, id, enviado: false });
  const m = correoAlta(nombre, email, app, o);
  const fallo = await mandar(email, m.asunto, m.html, m.texto, yo.org);
  return json({ ok: true, id, enviado: !fallo, error: fallo || undefined });
}

// ─── Formulario público de velia.uy ───────────────────────────────────────────
// Sin sesión. Guarda la solicitud en «solicitudes_web», crea el ticket (I- o R-) salvo en
// consultas, vincula o da de alta al contacto por su correo y avisa por correo a los administradores.
const WEB_CATS = ["Cámaras / CCTV", "Alarma", "Red / Wi-Fi", "Soporte IT", "Control de acceso", "Pantalla publicitaria", "Sistema de gestión", "Otro"];
const WEB_ORIGENES = (env("WEB_ORIGENES") || "https://velia.uy,https://www.velia.uy,https://gasadurian-sys.github.io").split(",").map((s) => s.trim()).filter(Boolean);
const linea = (v: unknown, n: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const parrafo = (v: unknown, n: number) => String(v ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
async function huella(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s + "|" + env("NOTIF_SECRET", "velia")));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function web(req: Request, body: Record<string, any>) {
  const origen = req.headers.get("origin");
  if (origen && !WEB_ORIGENES.includes(origen) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origen)) return json({ ok: false, error: "Origen no permitido." }, 403);
  const d = (body.datos ?? {}) as Record<string, unknown>;
  if (linea(d.sitio, 50)) return json({ ok: true }); // trampa para robots: se descarta en silencio
  if (Number(body.ms ?? 0) < 2500) return json({ ok: false, error: "Espera unos segundos y vuelve a enviar." }, 400);

  const tipo = ["presupuesto", "problema", "consulta"].includes(String(d.tipo)) ? String(d.tipo) : "consulta";
  const nombre = linea(d.nombre, 120), empresa = linea(d.empresa, 120), telefono = linea(d.telefono, 40), zona = linea(d.zona, 120);
  const email = linea(d.email, 160).toLowerCase();
  const mensaje = parrafo(d.mensaje, 4000);
  const categoria = WEB_CATS.includes(String(d.categoria)) ? String(d.categoria) : "Otro";
  const prioridad = tipo === "problema" && ["baja", "media", "alta", "critica"].includes(String(d.urgencia)) ? String(d.urgencia) : "media";
  if (nombre.length < 2) return json({ ok: false, error: "Escribe tu nombre." }, 400);
  if (!/^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]{2,}$/.test(email)) return json({ ok: false, error: "Revisa tu correo." }, 400);
  if (mensaje.length < 10) return json({ ok: false, error: "Cuéntanos un poco más en el mensaje." }, 400);
  if ((mensaje.match(/https?:\/\//g) ?? []).length > 3) return json({ ok: false, error: "El mensaje tiene demasiados enlaces." }, 400);

  // límites: 3 por correo y 5 por conexión por hora, 60 en total por hora
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const ipHash = ip ? await huella(ip) : null;
  const hace1h = new Date(Date.now() - 3600_000).toISOString();
  const cuenta = async (col?: string, val?: string | null) => {
    let q = sb.from("solicitudes_web").select("id", { count: "exact", head: true }).gte("created_at", hace1h);
    if (col) q = q.eq(col, val);
    const { count, error } = await q;
    if (error) throw new Error("Falta instalar la tabla solicitudes_web (web-solicitudes.sql).");
    return count ?? 0;
  };
  try {
    if ((await cuenta("email", email)) >= 3 || (ipHash && (await cuenta("ip_hash", ipHash)) >= 5) || (await cuenta()) >= 60)
      return json({ ok: false, error: "Recibimos varias solicitudes seguidas. Espera un rato o escríbenos por WhatsApp o correo." }, 429);
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: "El formulario no está disponible en este momento." }, 503);
  }

  const { data: sol, error: eSol } = await sb.from("solicitudes_web").insert({
    tipo, nombre, empresa: empresa || null, email, telefono: telefono || null, zona: zona || null, categoria, prioridad, mensaje,
    origen: linea(body.origen, 200) || null, ip_hash: ipHash,
  }).select("id").single();
  if (eSol || !sol) { console.error(eSol); return json({ ok: false, error: "No pudimos guardar la solicitud. Intenta de nuevo." }, 500); }

  // contacto: si el correo ya existe se vincula; si no, se agrega como particular
  let contacto: { id: number; cliente_id: number | null } | null = null;
  { const { data } = await sb.from("contactos").select("id,cliente_id").eq("email", email).eq("org_id", await principal()).order("cliente_id", { ascending: true, nullsFirst: false }).limit(1); contacto = data?.[0] ?? null; }
  if (!contacto && tipo !== "consulta") {
    const { data, error } = await sb.from("contactos").insert({ cliente_id: null, nombre, email, telefono: telefono || null }).select("id,cliente_id").single();
    if (error) console.error("contacto", error); else contacto = data;
  }

  // ticket
  let ticket: { id: number; numero: string } | null = null, errTicket = "";
  if (tipo !== "consulta") {
    const resumen = mensaje.replace(/\s+/g, " ").slice(0, 70) + (mensaje.length > 70 ? "…" : "");
    const titulo = tipo === "problema" ? `${categoria}: ${resumen}` : `Presupuesto web · ${categoria}${empresa ? " · " + empresa : ""}`;
    const datos = [`Nombre: ${nombre}`, empresa && `Empresa: ${empresa}`, `Correo: ${email}`, telefono && `Teléfono: ${telefono}`, zona && `Zona: ${zona}`].filter(Boolean).join("\n");
    const row: Record<string, unknown> = {
      tipo: tipo === "problema" ? "I" : "R", titulo: titulo.slice(0, 200), categoria, prioridad,
      descripcion: `${mensaje}\n\n— Enviado desde velia.uy —\n${datos}`,
      cliente_id: contacto?.cliente_id ?? null, contacto_id: contacto && !contacto.cliente_id ? contacto.id : null,
      destinatarios: contacto ? [contacto.id] : [],
    };
    const { data, error } = await sb.from("tickets").insert(row).select("id,numero").single();
    if (error) { errTicket = error.message; console.error("ticket", error); } else ticket = data;
  }
  await sb.from("solicitudes_web").update({ ticket_id: ticket?.id ?? null, ticket_numero: ticket?.numero ?? null, error: errTicket || null }).eq("id", sol.id);

  // correos
  const smtp = await smtpGuardado(await principal());
  if (smtp.host && smtp.user && smtp.pass) {
    const mailer = transporte(smtp);
    const app = env("APP_URL").replace(/\/?$/, "/");
    const TIPOS: Record<string, string> = { presupuesto: "Pedido de presupuesto", problema: "Reporte de problema", consulta: "Consulta" };
    const fila = (k: string, v: string) => v ? `<tr><td style="padding:4px 12px 4px 0;color:#6b7078;font-size:13px;vertical-align:top">${k}</td><td style="padding:4px 0;font-size:14px;color:#111214"><b>${esc(v)}</b></td></tr>` : "";
    const marco = (titular: string, interior: string) => `<!doctype html><html><body style="margin:0;background:#eef1f2;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f2;padding:24px 12px"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:12px;overflow:hidden"><tr><td style="background:#111214;padding:18px 24px;border-bottom:3px solid #0f9d75"><span style="font-size:24px;font-weight:bold;color:#0f9d75">vel</span><span style="font-size:24px;font-weight:bold;color:#fff">ia</span><span style="color:#a9b0b8;font-size:12px;margin-left:10px">Seguridad e IT · una marca de datanet.uy</span></td></tr><tr><td style="padding:24px"><h1 style="font-size:20px;line-height:1.3;color:#111214;margin:0 0 12px">${esc(titular)}</h1>${interior}</td></tr></table></td></tr></table></body></html>`;
    try {
      const { data: eq } = await sb.from("profiles").select("email").eq("rol", "admin").eq("org_id", await principal());
      const para = [...new Set([...(eq ?? []).map((p: { email: string }) => String(p.email).toLowerCase()), ...env("WEB_AVISO").split(",").map((s) => s.trim().toLowerCase())])].filter((x) => x.includes("@"));
      if (para.length) {
        const titular = `${TIPOS[tipo]} desde velia.uy${ticket ? " · " + ticket.numero : ""}`;
        const boton = ticket ? `<p style="margin:22px 0"><a href="${esc(app + "?ticket=" + encodeURIComponent(ticket.numero))}" style="background:#0f9d75;color:#fff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px;display:inline-block">Abrir el ticket</a></p>` : `<p style="font-size:13px;color:#6b7078">Es una consulta: no se creó ticket. Responde este correo para contestarle.</p>`;
        await mailer.sendMail({
          from: smtp.from, replyTo: `${nombre.replace(/[<>"]/g, "")} <${email}>`, to: para.join(", "),
          subject: `[Web] ${titular} · ${nombre}`,
          text: `${titular}\n\n${mensaje}\n\nNombre: ${nombre}\nEmpresa: ${empresa}\nCorreo: ${email}\nTeléfono: ${telefono}\nZona: ${zona}\nServicio: ${categoria}\n${errTicket ? "\nNo se pudo crear el ticket: " + errTicket : ""}`,
          html: marco(titular, `<div style="background:#f3f6f5;border-left:4px solid #0f9d75;padding:12px 14px;border-radius:6px;white-space:pre-wrap;font-size:15px;color:#111214">${esc(mensaje)}</div><table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0">${fila("Nombre", nombre)}${fila("Empresa", empresa)}${fila("Correo", email)}${fila("Teléfono", telefono)}${fila("Zona", zona)}${fila("Servicio", categoria)}${tipo === "problema" ? fila("Urgencia", PRIOS[prioridad] ?? prioridad) : ""}</table>${errTicket ? `<p style="color:#d4380d;font-size:13px">No se pudo crear el ticket automáticamente: ${esc(errTicket)}</p>` : ""}${boton}`),
        });
      }
      // acuse al cliente solo si no lo manda ya el aviso normal del ticket
      if (!ticket) {
        await mailer.sendMail({
          from: smtp.from, replyTo: responderA(smtp), to: email,
          subject: `Recibimos tu ${tipo === "consulta" ? "consulta" : "solicitud"} · Velia`,
          text: `Hola ${nombre}:\n\nRecibimos tu mensaje y te responderemos a la brevedad.\n\n«${mensaje}»\n\nVelia · Seguridad e IT`,
          html: marco(`Hola ${nombre}, recibimos tu mensaje`, `<p style="font-size:15px;color:#4a5058">Te responderemos a la brevedad a este correo.</p><div style="background:#f3f6f5;border-left:4px solid #0f9d75;padding:12px 14px;border-radius:6px;white-space:pre-wrap;font-size:14px;color:#4a5058">${esc(mensaje)}</div>`),
        });
      }
    } catch (e) { console.error("correo web", errorSmtp(e)); }
  }
  return json({ ok: true, numero: ticket?.numero ?? null });
}

// Panel Velia Admin: envía el acceso al administrador de una empresa nueva (lo crea org_crear en la base)
async function orgInvitar(req: Request, body: Record<string, any>) {
  const auth = req.headers.get("Authorization") ?? "";
  const yo = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } } });
  const { error: noSuper } = await yo.rpc("org_listar"); // la base valida superadministrador + código del celular
  if (noSuper) return json({ ok: false, error: "Solo el superadministrador puede dar de alta empresas." }, 403);
  const { data: u } = await yo.auth.getUser();
  const origen = (req.headers.get("Origin") ?? "").trim();
  const app = (env("APP_URL").trim() || (/^https:\/\/[^\s/]+$/.test(origen) ? origen : "")).replace(/\/?$/, "/");
  if (!/^https:\/\//.test(app)) return json({ ok: false, error: "Falta el secreto APP_URL en Edge Functions → Secrets." }, 400);
  const o = await orgInfo(Number(body.org_id));
  const { data: inv } = await sb.from("invitaciones").select("email").eq("org_id", o.id).eq("rol", "admin").is("usado_at", null).order("id", { ascending: false }).limit(1).maybeSingle();
  if (!inv?.email) return json({ ok: false, error: "No hay una invitación pendiente para el administrador de esta empresa." }, 400);
  const email = String(inv.email).toLowerCase();
  const { data: ya } = await sb.from("profiles").select("id").eq("email", email).maybeSingle();
  let link = app, nueva = true;
  if (!ya) {
    const { data, error } = await sb.auth.admin.generateLink({ type: "invite", email, options: { redirectTo: app } });
    if (error) return json({ ok: false, error: error.message }, 400);
    link = data.properties.action_link;
  } else nueva = false; // ya tiene cuenta: al entrar a la app toma la invitación (invitacion_aceptar)
  const m = nueva ? correoInvitacion("", email, link, true, o) : correoAlta("", email, app, o);
  const fallo = await mandar(email, m.asunto, m.html, m.texto, await principal());
  await anotar(u?.user?.email ?? null, "empresas", "Acceso enviado al administrador de " + o.nombre, email + (fallo ? " · error: " + fallo : ""), u?.user?.id ?? null, await principal());
  return json(fallo ? { ok: true, enviado: false, error: fallo, link } : { ok: true, enviado: true });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return new Response("bad request", { status: 400, headers: CORS }); }
  if (body.accion === "probar") return probar(req, body);
  if (body.accion === "enviar") return enviar(req, body);
  if (["usuario_crear", "usuario_reenviar", "usuario_borrar"].includes(body.accion)) return usuarios(req, body);
  if (body.accion === "org_invitar") return orgInvitar(req, body);
  if (body.accion === "web") return web(req, body);
  if (!env("NOTIF_SECRET") || req.headers.get("x-vigia-secret") !== env("NOTIF_SECRET")) return new Response("forbidden", { status: 403 });
  if (body.aprobacion_id) return avisoAprobacion(Number(body.aprobacion_id));
  const notaId = Number(body.nota_id);
  const { data: n } = await sb.from("ticket_notas").select("*").eq("id", notaId).maybeSingle<Nota>();
  if (!n || n.tipo === "interna" || n.avisado) return new Response("skip");
  const { data: t } = await sb.from("tickets").select("*").eq("id", n.ticket_id).maybeSingle();
  if (!t) return new Response("skip");
  const o = await orgInfo(t.org_id);
  const autor = n.autor_id ? (await sb.from("profiles").select("rol,email").eq("id", n.autor_id).maybeSingle()).data : null;
  const autorEsCliente = autor?.rol === "cliente";
  const autorMail = String(autor?.email ?? "").toLowerCase();

  // destinatarios del cliente (contactos elegidos en el ticket)
  let clientes: string[] = [];
  const avisarCliente = (n.tipo === "comentario" && !autorEsCliente && n.origen !== "whatsapp") || (n.tipo === "evento" && AL_CLIENTE.test(n.texto));
  if (avisarCliente && t.destinatarios?.length) {
    const { data } = await sb.from("contactos").select("email").in("id", t.destinatarios);
    clientes = (data ?? []).map((c: { email: string }) => c.email.toLowerCase());
  }
  // equipo: el técnico asignado (o los administradores si no hay) cuando escribe el cliente o se asigna el ticket
  let equipo: string[] = [];
  const asignacion = n.tipo === "evento" && /^Asignado a/.test(n.texto) && t.asignado_id;
  const porWa = n.origen === "whatsapp" || (n.tipo === "evento" && /creado$/.test(n.texto) && t.origen === "whatsapp");
  const delCliente = (autorEsCliente || porWa) && (n.tipo === "comentario" || /creado$/.test(n.texto));
  if (asignacion || delCliente) {
    const q = t.asignado_id ? sb.from("profiles").select("email").eq("id", t.asignado_id).eq("org_id", o.id) : sb.from("profiles").select("email").eq("rol", "admin").eq("org_id", o.id);
    equipo = ((await q).data ?? []).map((p: { email: string }) => String(p.email).toLowerCase());
  }
  // WhatsApp (si está activo): no frena los correos si falla
  const linkWa = `${env("APP_URL").replace(/\/?$/, "/")}?ticket=${encodeURIComponent(t.numero)}`;
  // WhatsApp es solo de la empresa principal (un número para toda la plataforma)
  if (esPrincipal(o)) try {
    const wa = await avisarWhatsApp(t, n, avisarCliente, !!(asignacion || delCliente), n.autor_id, linkWa);
    if (wa) await sb.from("ticket_notas").update({ wa_aviso: wa.slice(0, 500) }).eq("id", n.id);
  } catch (e) { await anotar(null, "whatsapp", "Error al avisar por WhatsApp en " + t.numero, String((e as Error).message), null, o.id); }
  // copia de todos los avisos (creación, comentarios, cambios de estado y asignación) a quienes la pidieron
  equipo.push(...await copias([], o.id));
  clientes = [...new Set(clientes)].filter((e) => e && e !== autorMail);
  equipo = [...new Set(equipo)].filter((e) => e && e !== autorMail && !clientes.includes(e));
  if (!clientes.length && !equipo.length) {
    await sb.from("ticket_notas").update({ avisado: true, aviso: "Sin destinatarios" }).eq("id", n.id);
    return new Response("nadie");
  }

  const smtp = await smtpGuardado(o.id);
  if (!smtp.host || !smtp.user || !smtp.pass) {
    await sb.from("ticket_notas").update({ avisado: false, aviso: "Falta configurar el correo en Mi empresa → Correo" }).eq("id", n.id);
    return new Response("sin correo");
  }
  const mailer = transporte(smtp);
  const from = smtp.from;
  const link = `${env("APP_URL").replace(/\/?$/, "/")}?ticket=${encodeURIComponent(t.numero)}`;
  const enviados: string[] = [];
  // archivos adjuntos del mensaje (solo los de la conversación de este ticket, nunca los internos)
  const attachments: { filename: string; content: Uint8Array; contentType: string; cid?: string }[] = [];
  let lista: any[] = n.tipo === "comentario" && Array.isArray(n.adjuntos) ? n.adjuntos : [];
  if (n.tipo === "evento" && /creado$/.test(n.texto)) {
    // al crear un ticket con archivos, la app los sube justo después: se espera hasta 30 s
    let tk: any = t;
    for (let i = 0; i < 15 && tk?.adjuntos_pend; i++) {
      await new Promise((ok) => setTimeout(ok, 2000));
      tk = (await sb.from("tickets").select("adjuntos,adjuntos_pend").eq("id", t.id).maybeSingle()).data ?? tk;
    }
    lista = Array.isArray(tk?.adjuntos) ? tk.adjuntos : [];
  }
  if (lista.length) {
    let total = 0;
    for (const a of lista.slice(0, 10)) {
      const path = String(a?.path ?? "");
      if (!path.startsWith(`${t.id}/pub/`)) continue;
      try {
        const { data } = await sb.storage.from("tickets").download(path);
        if (!data) continue;
        const buf = new Uint8Array(await data.arrayBuffer());
        total += buf.length; if (total > 20_000_000) break;
        const ct = /^[\w.+-]+\/[\w.+-]+$/.test(String(a.tipo)) ? String(a.tipo) : "application/octet-stream";
        attachments.push({ filename: String(a.nombre || "adjunto").replace(/[\\/:*?"<>|\r\n]+/g, "-").slice(0, 120), content: buf, contentType: ct, ...(/^image\/(png|jpe?g|gif|webp)$/.test(ct) ? { cid: `img${attachments.length}@velia` } : {}) });
      } catch (_) { /* si un archivo falla, el aviso sale igual */ }
    }
  }
  try {
    const imgs = attachments.filter((a) => a.cid).map((a) => ({ cid: a.cid!, nombre: a.filename }));
    if (clientes.length) { const m = correo(t, n, true, link, imgs, o); await mailer.sendMail({ from, replyTo: responderA(smtp), to: clientes.join(", "), subject: m.asunto, html: m.html, text: m.texto, attachments }); enviados.push(...clientes); }
    if (equipo.length) { const m = correo(t, n, false, link, imgs, o); await mailer.sendMail({ from, replyTo: responderA(smtp), to: equipo.join(", "), subject: m.asunto, html: m.html, text: m.texto, attachments }); enviados.push(...equipo); }
    await sb.from("ticket_notas").update({ avisado: true, aviso: enviados.join(", ") }).eq("id", n.id);
    return new Response("ok");
  } catch (e) {
    await sb.from("ticket_notas").update({ avisado: false, aviso: "Error al enviar: " + errorSmtp(e).slice(0, 200) }).eq("id", n.id);
    await anotar(null, "correo", "Error al enviar aviso del ticket " + t.numero, errorSmtp(e), null, o.id);
    return new Response("error", { status: 500 });
  }
});
