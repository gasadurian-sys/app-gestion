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

// registro de actividad (Logs): nunca hace fallar lo principal
async function anotar(usuario: string | null, categoria: string, accion: string, detalle = "", usuarioId: string | null = null) {
  try { await sb.from("registro").insert({ usuario: usuario || "sistema", usuario_id: usuarioId, categoria, accion: accion.slice(0, 200), detalle: detalle.slice(0, 1000) }); } catch (_) { /* sin registro */ }
}

// usuarios del equipo marcados en Tickets → Usuarios para recibir copia de todos los correos
async function copias(excluir: string[] = []): Promise<string[]> {
  const { data, error } = await sb.from("profiles").select("email").eq("copia_correos", true).in("rol", ["admin", "tecnico"]);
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
  const { data: pf } = await yo.from("profiles").select("rol,permisos").eq("id", u.user.id).maybeSingle();
  if (!pf || !["admin", "tecnico"].includes(pf.rol)) return json({ ok: false, error: "Solo el equipo puede enviar presupuestos." }, 403);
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
  const smtp = await smtpGuardado();
  if (!smtp.host || !smtp.user || !smtp.pass) return json({ ok: false, error: "Falta configurar el servidor de correo en Mi empresa → Correo." }, 400);
  const cco = await copias([...para, ...cc]);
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
      `${asunto} → ${[...para, ...cc].join(", ")}${nArch ? ` · ${nArch} adjunto${nArch > 1 ? "s" : ""}` : ""}`, u.user.id);
    return json({ ok: true });
  } catch (e) {
    await anotar(u.user.email ?? null, "correo", "Error al enviar correo", `${asunto} → ${para.join(", ")}: ${errorSmtp(e)}`, u.user.id);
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
  const para = new Set<string>((eq ?? []).map((p: any) => String(p.email ?? "").toLowerCase()).filter(Boolean));
  if (a.creado_por) { const { data: c } = await sb.from("profiles").select("email").eq("id", a.creado_por).maybeSingle(); if (c?.email) para.add(String(c.email).toLowerCase()); }
  for (const e of await copias()) para.add(e);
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

// CRM: una vez por día, a cada responsable, sus tareas vencidas o de hoy (correo y, si lo pidió, WhatsApp)
async function recordatorioCrm() {
  const hoy = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Montevideo" });
  const { data: ts } = await sb.from("crm_actividades").select("id,texto,vence,responsable_id,oportunidad_id").eq("tipo", "tarea").eq("hecha", false).lte("vence", hoy).order("vence");
  const pend = ts ?? [];
  if (!pend.length) return json({ ok: true, enviados: 0 });
  const ops = new Map<number, any>();
  const ids = [...new Set(pend.map((x: any) => x.oportunidad_id).filter(Boolean))];
  if (ids.length) for (const o of (await sb.from("crm_oportunidades").select("id,numero,titulo,cliente_nombre").in("id", ids)).data ?? []) ops.set(o.id, o);
  const { data: admins } = await sb.from("profiles").select("id").eq("rol", "admin");
  const porQuien = new Map<string, any[]>();
  for (const x of pend) {
    const k = x.responsable_id || admins?.[0]?.id;
    if (!k) continue;
    if (!porQuien.has(k)) porQuien.set(k, []);
    porQuien.get(k)!.push(x);
  }
  const smtp = await smtpGuardado().catch(() => null);
  const app = env("APP_URL").replace(/\/?$/, "/");
  const fd = (d: string) => d ? d.split("-").reverse().join("/") : "";
  let enviados = 0; const hechos: number[] = [];
  const wa = await waCfg().catch(() => ({} as Record<string, string>));
  for (const [uid, lista] of porQuien) {
    const { data: p } = await sb.from("profiles").select("email,nombre,whatsapp,wa_avisos").eq("id", uid).maybeSingle();
    if (!p) continue;
    const linea = (x: any) => { const o = ops.get(x.oportunidad_id); return `${x.vence < hoy ? "⚠ vencida el " + fd(x.vence) : "hoy"} · ${x.texto}${o ? ` (${o.numero}${o.cliente_nombre ? " · " + o.cliente_nombre : ""})` : ""}`; };
    const titulo = `Tenés ${lista.length} seguimiento${lista.length > 1 ? "s" : ""} pendiente${lista.length > 1 ? "s" : ""} en el CRM`;
    let ok = false;
    if (smtp && p.email) {
      try {
        await transporte(smtp).sendMail({ from: smtp.from, to: p.email, subject: titulo,
          text: `${titulo}:\n\n${lista.map((x) => "• " + linea(x)).join("\n")}\n\nAbrí el CRM: ${app}?crm=1`,
          html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111214"><p><b style="color:#0f9d75">vel</b><b>ia</b> · CRM</p><p style="font-size:17px"><b>${esc(titulo)}</b></p><ul style="padding-left:18px">${lista.map((x) => `<li style="margin:4px 0${x.vence < hoy ? ";color:#b42318" : ""}">${esc(linea(x))}</li>`).join("")}</ul><p><a href="${esc(app)}?crm=1" style="color:#0f9d75">Abrir el CRM</a></p></div>` });
        ok = true;
      } catch (_) { /* se intenta por WhatsApp */ }
    }
    if (wa.wa_activo === "si" && wa.wa_token && wa.wa_phone_id && p.wa_avisos && waNorm(p.whatsapp)) {
      const pl = wa.wa_pl_equipo || "velia_aviso_equipo";
      const params = [waParam(titulo, 120), waParam(lista.slice(0, 4).map(linea).join(" · ")), waParam(`${app}?crm=1`, 500)];
      const err = await waEnviar(wa, waNorm(p.whatsapp), { type: "template", template: { name: pl, language: { code: wa.wa_idioma || "es" }, components: [{ type: "body", parameters: params.map((x) => ({ type: "text", text: x })) }] } }, `Plantilla ${pl}: ${titulo}`, null);
      ok = ok || !err;
    }
    if (ok) { enviados++; hechos.push(...lista.map((x) => x.id)); }
  }
  if (hechos.length) await sb.from("crm_actividades").update({ avisado_at: hoy }).in("id", hechos);
  await anotar(null, "crm", "Recordatorio diario de seguimientos", `${pend.length} tarea${pend.length !== 1 ? "s" : ""} · ${enviados} persona${enviados !== 1 ? "s" : ""} avisada${enviados !== 1 ? "s" : ""}`);
  return json({ ok: true, enviados });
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
    const q = t.asignado_id ? sb.from("profiles").select("id,whatsapp,wa_avisos").eq("id", t.asignado_id) : sb.from("profiles").select("id,whatsapp,wa_avisos").eq("rol", "admin");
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

function correo(t: Record<string, any>, n: Nota, paraCliente: boolean, link: string, imgs: { cid: string; nombre: string }[] = []) {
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
    : `<p style="font-size:15px;color:#111214;margin:0">${esc(n.texto)}</p>${/creado$/.test(n.texto) && t.descripcion ? `<div style="background:#f3f6f5;border-left:4px solid #0f9d75;padding:12px 14px;border-radius:6px;white-space:pre-wrap;font-size:15px;color:#111214;margin-top:12px">${esc(t.descripcion)}</div>` : ""}`;
  const fotos = imgs.map((i) => `<p style="margin:12px 0 0"><img src="cid:${i.cid}" alt="${esc(i.nombre)}" style="max-width:100%;height:auto;border-radius:8px;border:1px solid #dfe5e3"></p>`).join("");
  const html = `<!doctype html><html><body style="margin:0;background:#eef1f2;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f2;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#111214;padding:18px 24px;border-bottom:3px solid #0f9d75"><span style="font-size:24px;font-weight:bold;color:#0f9d75">vel</span><span style="font-size:24px;font-weight:bold;color:#ffffff">ia</span><span style="color:#a9b0b8;font-size:12px;margin-left:10px">Seguridad e IT · una marca de datanet.uy</span></td></tr>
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
const ROLES = ["admin", "tecnico", "marketing", "cliente"];
async function adminLlamador(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  const yo = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: auth } } });
  const { error: noAdmin } = await yo.rpc("correo_config"); // la base valida administrador + código del celular
  if (noAdmin) return null;
  const { data: u } = await yo.auth.getUser();
  return u?.user ?? null;
}
const plantilla = (titulo: string, parrafos: string[], boton: { url: string; texto: string } | null, pie: string) =>
  `<!doctype html><html><body style="margin:0;background:#f3f5f5;font-family:Arial,sans-serif;color:#111214"><table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 0"><tr><td align="center"><table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="padding:20px 24px;border-bottom:3px solid #0f9d75"><b style="color:#0f9d75;font-size:22px">vel</b><b style="font-size:22px">ia</b> <span style="color:#6b7078;font-size:13px">· Seguridad e IT</span></td></tr>
<tr><td style="padding:22px 24px;font-size:15px;line-height:1.55"><h2 style="margin:0 0 12px;font-size:19px">${esc(titulo)}</h2>${parrafos.map((p) => `<p style="margin:0 0 12px">${p}</p>`).join("")}
${boton ? `<p style="margin:22px 0"><a href="${esc(boton.url)}" style="background:#0f9d75;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:bold;display:inline-block">${esc(boton.texto)}</a></p><p style="font-size:12px;color:#8a9097;margin:0;word-break:break-all">Si el botón no funciona, copia este enlace en el navegador:<br>${esc(boton.url)}</p>` : ""}
</td></tr><tr><td style="padding:14px 24px;background:#f6f8f8;color:#8a9097;font-size:12px">${esc(pie)}</td></tr></table></td></tr></table></body></html>`;

async function mandar(para: string, asunto: string, html: string, texto: string) {
  const smtp = await smtpGuardado();
  if (!smtp.host || !smtp.user || !smtp.pass) return "Falta configurar el servidor de correo en Mi empresa → Correo.";
  try { await transporte(smtp).sendMail({ from: smtp.from, replyTo: responderA(smtp), to: para, subject: asunto, html, text: texto }); return ""; }
  catch (e) { return errorSmtp(e); }
}
function correoInvitacion(nombre: string, email: string, link: string, nueva: boolean) {
  const titulo = nueva ? "Te invitamos a Velia" : "Crea o cambia tu contraseña";
  const p = [
    `Hola${nombre ? " " + esc(nombre) : ""},`,
    nueva ? `Se creó una cuenta para <b>${esc(email)}</b> en el portal de Velia (tickets y presupuestos).` : `Recibimos un pedido para que elijas la contraseña de tu cuenta <b>${esc(email)}</b> en Velia.`,
    "Pulsa el botón para elegir tu contraseña. El enlace es personal y sirve una sola vez; si vence, pide al administrador que te lo reenvíe.",
  ];
  const html = plantilla(titulo, p, { url: link, texto: "Crear mi contraseña" }, "Si no esperabas este correo, puedes ignorarlo.");
  const texto = `${titulo}\n\nCuenta: ${email}\nPara elegir tu contraseña abre este enlace (sirve una sola vez):\n${link}`;
  return { asunto: nueva ? "Tu cuenta en Velia" : "Elige tu contraseña de Velia", html, texto };
}
function correoAlta(nombre: string, email: string, app: string) {
  const p = [
    `Hola${nombre ? " " + esc(nombre) : ""},`,
    `Se creó tu cuenta <b>${esc(email)}</b> en el portal de Velia (tickets y presupuestos).`,
    "Entra con este correo y la contraseña que te indicó el administrador. Te recomendamos cambiarla al ingresar (Mi empresa → Seguridad, o «¿Olvidaste tu contraseña?»).",
  ];
  return { asunto: "Tu cuenta en Velia", html: plantilla("Tu cuenta está lista", p, { url: app, texto: "Entrar a Velia" }, "La contraseña nunca se envía por correo."), texto: `Tu cuenta ${email} está lista en ${app}\nEntra con la contraseña que te indicó el administrador.` };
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
  if (!yo) return json({ ok: false, error: "Solo un administrador (con el código del celular, si lo tiene activado) puede gestionar usuarios." }, 403);
  // dirección de la app para los enlaces: el secreto APP_URL o, si falta, la dirección desde donde se usa la app
  const origen = (req.headers.get("Origin") ?? "").trim();
  const app = (env("APP_URL").trim() || (/^https:\/\/[^\s/]+$/.test(origen) ? origen : "")).replace(/\/?$/, "/");
  const sinApp = () => json({ ok: false, error: "Falta el secreto APP_URL en Edge Functions → Secrets (valor: https://app.velia.uy/)." }, 400);

  if (body.accion === "usuario_borrar") {
    const id = String(body.id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "Usuario no válido." }, 400);
    if (id === yo.id) return json({ ok: false, error: "No puedes eliminar tu propia cuenta." }, 400);
    const quien = (await sb.auth.admin.getUserById(id)).data?.user?.email ?? id;
    await borrarArchivos(id);
    const { error } = await sb.auth.admin.deleteUser(id);
    if (error && !/not found/i.test(error.message)) return json({ ok: false, error: "No se pudo eliminar: " + error.message }, 400);
    await sb.from("profiles").delete().eq("id", id);
    await anotar(yo.email ?? null, "usuarios", "Usuario eliminado: " + quien, "", yo.id);
    return json({ ok: true });
  }

  if (body.accion === "usuario_reenviar") {
    if (!/^https:\/\//.test(app)) return sinApp();
    const id = String(body.id ?? "");
    const { data: u, error } = await sb.auth.admin.getUserById(id);
    if (error || !u?.user?.email) return json({ ok: false, error: "No se encontró el usuario." }, 404);
    const { data: pf } = await sb.from("profiles").select("nombre").eq("id", id).maybeSingle();
    const { data: l, error: le } = await sb.auth.admin.generateLink({ type: "recovery", email: u.user.email, options: { redirectTo: app } });
    if (le || !l?.properties?.action_link) return json({ ok: false, error: "No se pudo generar el enlace: " + (le?.message ?? "") }, 400);
    const m = correoInvitacion(pf?.nombre ?? "", u.user.email, l.properties.action_link, !u.user.last_sign_in_at);
    const fallo = await mandar(u.user.email, m.asunto, m.html, m.texto);
    await anotar(yo.email ?? null, "usuarios", "Acceso reenviado a " + u.user.email, fallo ? "No se pudo enviar el correo: " + fallo : "Correo enviado", yo.id);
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
  const PERMISOS = ["presupuestos", "catalogo", "clientes", "resumen", "crm"];
  const permisos = rol === "tecnico" ? (Array.isArray(body.permisos) ? body.permisos : []).filter((x: unknown) => PERMISOS.includes(String(x))) : [];
  const { error: pe } = await sb.from("profiles").upsert({ id, email, nombre, rol, cliente_id: clienteId, permisos });
  if (pe) return json({ ok: false, error: "La cuenta se creó, pero no se pudo guardar el rol: " + pe.message }, 400);
  if (clienteId) await sb.from("contactos").upsert({ cliente_id: clienteId, nombre, email }, { onConflict: "cliente_id,email", ignoreDuplicates: true });
  if (particular) {
    const { data: k } = await sb.from("contactos").select("id").is("cliente_id", null).eq("email", email).maybeSingle();
    if (!k) await sb.from("contactos").insert({ cliente_id: null, nombre, email });
  }
  await anotar(yo.email ?? null, "usuarios", "Usuario creado: " + email, `rol ${rol} · ${modo === "invitar" ? "invitación por correo" : "contraseña definida por el administrador"}`, yo.id);
  if (modo === "invitar") {
    const m = correoInvitacion(nombre, email, link, true);
    const fallo = await mandar(email, m.asunto, m.html, m.texto);
    return json(fallo ? { ok: true, id, enviado: false, error: fallo, link } : { ok: true, id, enviado: true });
  }
  if (body.avisar === false) return json({ ok: true, id, enviado: false });
  const m = correoAlta(nombre, email, app);
  const fallo = await mandar(email, m.asunto, m.html, m.texto);
  return json({ ok: true, id, enviado: !fallo, error: fallo || undefined });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return new Response("bad request", { status: 400, headers: CORS }); }
  if (body.accion === "probar") return probar(req, body);
  if (body.accion === "enviar") return enviar(req, body);
  if (["usuario_crear", "usuario_reenviar", "usuario_borrar"].includes(body.accion)) return usuarios(req, body);
  if (!env("NOTIF_SECRET") || req.headers.get("x-vigia-secret") !== env("NOTIF_SECRET")) return new Response("forbidden", { status: 403 });
  if (body.aprobacion_id) return avisoAprobacion(Number(body.aprobacion_id));
  if (body.crm_recordatorio) return recordatorioCrm();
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
    const q = t.asignado_id ? sb.from("profiles").select("email").eq("id", t.asignado_id) : sb.from("profiles").select("email").eq("rol", "admin");
    equipo = ((await q).data ?? []).map((p: { email: string }) => String(p.email).toLowerCase());
  }
  // WhatsApp (si está activo): no frena los correos si falla
  const linkWa = `${env("APP_URL").replace(/\/?$/, "/")}?ticket=${encodeURIComponent(t.numero)}`;
  try {
    const wa = await avisarWhatsApp(t, n, avisarCliente, !!(asignacion || delCliente), n.autor_id, linkWa);
    if (wa) await sb.from("ticket_notas").update({ wa_aviso: wa.slice(0, 500) }).eq("id", n.id);
  } catch (e) { await anotar(null, "whatsapp", "Error al avisar por WhatsApp en " + t.numero, String((e as Error).message)); }
  // copia de todos los avisos (creación, comentarios, cambios de estado y asignación) a quienes la pidieron
  equipo.push(...await copias());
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
    if (clientes.length) { const m = correo(t, n, true, link, imgs); await mailer.sendMail({ from, replyTo: responderA(smtp), to: clientes.join(", "), subject: m.asunto, html: m.html, text: m.texto, attachments }); enviados.push(...clientes); }
    if (equipo.length) { const m = correo(t, n, false, link, imgs); await mailer.sendMail({ from, replyTo: responderA(smtp), to: equipo.join(", "), subject: m.asunto, html: m.html, text: m.texto, attachments }); enviados.push(...equipo); }
    await sb.from("ticket_notas").update({ avisado: true, aviso: enviados.join(", ") }).eq("id", n.id);
    return new Response("ok");
  } catch (e) {
    await sb.from("ticket_notas").update({ avisado: false, aviso: "Error al enviar: " + errorSmtp(e).slice(0, 200) }).eq("id", n.id);
    await anotar(null, "correo", "Error al enviar aviso del ticket " + t.numero, errorSmtp(e));
    return new Response("error", { status: 500 });
  }
});
