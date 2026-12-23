// Velia · WhatsApp (Supabase Edge Function "whatsapp") — crear con «Verify JWT» DESACTIVADO.
// 1) Recibe los mensajes de WhatsApp (webhook de Meta): un asistente le pregunta al cliente qué necesita
//    (Soporte, Requerimiento o Presupuesto), crea el ticket y suma al ticket lo que el cliente siga mandando.
//    En modo «bandeja» no responde nada: los mensajes quedan en la app para que el equipo cree el ticket.
// 2) La usa la app (con la sesión del usuario del equipo): crear un ticket desde la bandeja, sumar mensajes
//    a un ticket, responder por WhatsApp y enviar una prueba.
// La configuración (token, número, plantillas) se guarda desde la app: Mi empresa → WhatsApp.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const GRAPH = env("WA_GRAPH_URL", "https://graph.facebook.com");
type Cfg = Record<string, string>;
const TIPOS: Record<string, { tipo: "I" | "R"; nombre: string }> = {
  op_I: { tipo: "I", nombre: "Soporte" }, op_R: { tipo: "R", nombre: "Requerimiento" }, op_P: { tipo: "R", nombre: "Presupuesto" },
};
const ABIERTO = ["nuevo", "en_curso", "en_espera"];
const MEDIA = ["image", "document", "audio", "video", "sticker"];
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/mp4": "mp4", "application/pdf": "pdf" };

async function cfg(): Promise<Cfg> { const { data } = await sb.rpc("wa_servicio"); return (data ?? {}) as Cfg; }
const listo = (c: Cfg) => !!(c.wa_token && c.wa_phone_id);
const base = (c: Cfg) => `${GRAPH}/${c.wa_version || "v23.0"}`;

async function graph(c: Cfg, path: string, body: unknown) {
  const r = await fetch(`${base(c)}/${path}`, { method: "POST", headers: { Authorization: `Bearer ${c.wa_token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.error_data?.details || j?.error?.message || `WhatsApp respondió ${r.status}`);
  return j;
}
// envía y deja constancia en wa_mensajes
async function mandar(c: Cfg, to: string, msg: Record<string, unknown>, texto: string, ticket: number | null = null) {
  try {
    const j = await graph(c, `${c.wa_phone_id}/messages`, { messaging_product: "whatsapp", recipient_type: "individual", to, ...msg });
    await sb.from("wa_mensajes").insert({ wa_id: j?.messages?.[0]?.id ?? null, numero: to, direccion: "out", tipo: String(msg.type), texto, ticket_id: ticket, estado: "enviado" });
    return true;
  } catch (e) {
    await sb.from("wa_mensajes").insert({ numero: to, direccion: "out", tipo: String(msg.type), texto, ticket_id: ticket, estado: "error", error: String((e as Error).message).slice(0, 300) });
    return false;
  }
}
const texto = (c: Cfg, to: string, t: string, ticket: number | null = null) => mandar(c, to, { type: "text", text: { body: t.slice(0, 4000), preview_url: true } }, t, ticket);
const botones = (c: Cfg, to: string, t: string) => mandar(c, to, {
  type: "interactive",
  interactive: { type: "button", body: { text: t.slice(0, 1024) }, action: { buttons: Object.entries(TIPOS).map(([id, v]) => ({ type: "reply", reply: { id, title: v.nombre } })) } },
}, t);
async function leido(c: Cfg, id: string) { try { await graph(c, `${c.wa_phone_id}/messages`, { messaging_product: "whatsapp", status: "read", message_id: id }); } catch (_) { /* no importa */ } }
async function reaccion(c: Cfg, to: string, id: string, emoji: string) { try { await graph(c, `${c.wa_phone_id}/messages`, { messaging_product: "whatsapp", recipient_type: "individual", to, type: "reaction", reaction: { message_id: id, emoji } }); } catch (_) { /* no importa */ } }

// descarga un archivo de WhatsApp y lo guarda en el espacio «tickets»
async function bajar(c: Cfg, m: any, carpeta: string) {
  const d = m[m.type];
  const r = await fetch(`${base(c)}/${d.id}`, { headers: { Authorization: `Bearer ${c.wa_token}` } });
  const info = await r.json();
  if (!r.ok || !info?.url) throw new Error("No se pudo obtener el archivo");
  const f = await fetch(info.url, { headers: { Authorization: `Bearer ${c.wa_token}` } });
  if (!f.ok) throw new Error("No se pudo descargar el archivo");
  const buf = new Uint8Array(await f.arrayBuffer());
  if (buf.length > 10_000_000) throw new Error("Archivo de más de 10 MB: quedó solo en WhatsApp");
  const tipo = String(d.mime_type || info.mime_type || "application/octet-stream").split(";")[0];
  const nombre = String(d.filename || `${m.type === "image" ? "foto" : m.type === "audio" ? "audio" : m.type === "video" ? "video" : "archivo"}-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}.${EXT[tipo] ?? "bin"}`)
    .replace(/[\\/:*?"<>|\r\n]+/g, "-").slice(0, 120);
  const path = `${carpeta}/${crypto.randomUUID().slice(0, 8)}-${nombre.replace(/[^\w.\-]+/g, "_")}`;
  const { error } = await sb.storage.from("tickets").upload(path, buf, { contentType: tipo, upsert: false });
  if (error) throw error;
  return { path, nombre, tipo, tam: buf.length };
}
// mueve archivos guardados en wa/… a la carpeta pública del ticket
async function mover(tid: number, adj: any[]) {
  const out: any[] = [];
  for (const a of adj) {
    if (String(a.path).startsWith(`${tid}/pub/`)) { out.push(a); continue; }
    const to = `${tid}/pub/${String(a.path).split("/").pop()}`;
    const { error } = await sb.storage.from("tickets").move(a.path, to);
    out.push(error ? a : { ...a, path: to });
  }
  return out.filter((a) => String(a.path).startsWith(`${tid}/pub/`));
}

function contenido(m: any) {
  switch (m.type) {
    case "text": return m.text?.body ?? "";
    case "interactive": return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "";
    case "button": return m.button?.text ?? "";
    case "location": { const l = m.location ?? {}; return `📍 Ubicación: ${[l.name, l.address].filter(Boolean).join(", ")} https://maps.google.com/?q=${l.latitude},${l.longitude}`; }
    case "contacts": return "👤 Contacto: " + (m.contacts ?? []).map((k: any) => [k.name?.formatted_name, ...(k.phones ?? []).map((p: any) => p.phone)].filter(Boolean).join(" ")).join("; ");
    case "reaction": return "";
    default: return m[m.type]?.caption ?? "";
  }
}
const CATEG: [RegExp, string][] = [
  [/c[aá]mara|cctv|dvr|nvr|grabaci|video ?vigil/i, "Cámaras / CCTV"],
  [/alarma|sensor|sirena|panel|teclado|monitoreo/i, "Alarma"],
  [/wi-?fi|internet|router|red\b|switch|cable de red|se[nñ]al/i, "Red / Wi-Fi"],
  [/portero|cerradura|acceso|tarjeta|biom[eé]tric|molinete|port[oó]n/i, "Control de acceso"],
  [/pc\b|computador|notebook|laptop|impresora|windows|correo|mail|office|servidor|virus/i, "Soporte IT"],
];
const categoria = (t: string, op: string) => op === "op_P" ? "Presupuesto" : (CATEG.find(([r]) => r.test(t))?.[1] ?? "Otro");
const SALUDO = /^(?:\s*(?:hola+|buenas|buen[oa]s?\s+(?:d[ií]as?|tardes|noches)|buen\s+d[ií]a|qu[eé]\s+tal|saludos|hi|hello)\b[\s!¡,.:;👋🙂😊]*)+/i;
const util = (t: string) => t && t.replace(SALUDO, "").replace(/[\s!¡?¿,.👋🙂😊]/g, "").length > 2;
const normal = (t: unknown) => {
  let d = String(t ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.length === 9 && d.startsWith("09")) d = "598" + d.slice(1);
  else if (d.length === 8 && /^[924]/.test(d)) d = "598" + d;
  return d.length >= 8 ? d : "";
};
const fmtNum = (n: string) => n.startsWith("598") && n.length === 11 ? `+598 ${n.slice(3, 5)} ${n.slice(5, 8)} ${n.slice(8)}` : `+${n}`;
const elegir = (m: any, t: string) => {
  const id = m.interactive?.button_reply?.id;
  if (id && TIPOS[id]) return id;
  const s = t.trim().toLowerCase();
  if (/^1\b|soporte|falla|no anda|no funciona/.test(s)) return "op_I";
  if (/^2\b|requerimiento|pedido|solicitud/.test(s)) return "op_R";
  if (/^3\b|presupuesto|cotiz/.test(s)) return "op_P";
  return "";
};
const BIENVENIDA = "Hola {nombre} 👋 Somos {empresa}. ¿En qué te podemos ayudar?\n\nElegí una opción (o respondé 1, 2 o 3):\n1️⃣ *Soporte*: algo no funciona\n2️⃣ *Requerimiento*: un pedido o cambio\n3️⃣ *Presupuesto*: cotizar un trabajo";

async function crearTicket(c: Cfg, s: any, op: string, numero: string, nombre: string, desc: string, adj: any[]) {
  const k = s.contacto ?? null;
  const tipo = TIPOS[op];
  const primera = (desc.split("\n").find((l) => util(l)) ?? "").replace(SALUDO, "").replace(/^\p{Ll}/u, (x) => x.toUpperCase());
  const titulo = (op === "op_P" ? "Presupuesto: " : "") + (primera.trim().slice(0, 90) || (adj.length ? "Archivos recibidos por WhatsApp" : "Pedido por WhatsApp"));
  const quien = k?.nombre || nombre || "Cliente";
  const fila = {
    tipo: tipo.tipo, titulo, categoria: categoria(desc, op),
    descripcion: `${desc.trim()}\n\n— Recibido por WhatsApp de ${quien} (${fmtNum(numero)})`.trim(),
    cliente_id: k?.cliente_id ?? null, contacto_id: k && !k.cliente_id ? k.id : null,
    cliente_nombre: k ? null : `${nombre || "Sin nombre"} (WhatsApp ${fmtNum(numero)})`,
    destinatarios: k ? [k.id] : [], wa_numero: numero, wa_nombre: nombre || null,
    solicitante_nombre: `${quien} (WhatsApp)`, pend: adj.length > 0,
  };
  const { data, error } = await sb.rpc("wa_crear_ticket", { p: fila });
  if (error) throw error;
  const t = data as { id: number; numero: string };
  if (adj.length) { const ok = await mover(t.id, adj); await sb.rpc("wa_ticket_adjuntar", { p_id: t.id, p_adj: ok }); }
  return t;
}

async function procesar(c: Cfg, v: any, m: any) {
  const numero = String(m.from);
  const nombre = v.contacts?.find((x: any) => x.wa_id === numero)?.profile?.name ?? "";
  const t = contenido(m);
  if (m.type === "reaction") return;
  const { data: fila, error } = await sb.from("wa_mensajes").insert({ wa_id: m.id, numero, nombre: nombre || null, direccion: "in", tipo: m.type, texto: t || null }).select("id").maybeSingle();
  if (error) return; // repetido (Meta reintenta) o error de base: no se procesa dos veces
  const { data: k } = await sb.rpc("wa_contacto", { p: numero });
  const contacto = Array.isArray(k) ? k[0] ?? null : null;
  let adj: any[] = [];
  if (MEDIA.includes(m.type)) {
    try { adj = [await bajar(c, m, `wa/${numero}`)]; }
    catch (e) { adj = []; await sb.from("wa_mensajes").update({ error: String((e as Error).message).slice(0, 200) }).eq("id", fila!.id); }
  }
  await sb.from("wa_mensajes").update({ adjuntos: adj, contacto_id: contacto?.id ?? null }).eq("id", fila!.id);
  await leido(c, m.id);
  const { data: ses } = await sb.from("wa_sesiones").select("*").eq("numero", numero).maybeSingle();
  const s: any = ses ?? { numero, datos: {} };
  s.contacto = contacto;
  const guardar = (cambios: Record<string, unknown>) => sb.from("wa_sesiones").upsert({
    numero, nombre: nombre || s.nombre || null, paso: s.paso ?? null, tipo: s.tipo ?? null, ticket_id: s.ticket_id ?? null,
    contacto_id: contacto?.id ?? null, datos: s.datos ?? {}, ultimo_in: new Date().toISOString(), updated_at: new Date().toISOString(), ...cambios,
  });
  if (c.wa_modo === "bandeja" || c.wa_activo !== "si") { await guardar({}); return; }

  const minus = t.trim().toLowerCase();
  const menu = /^(men[uú]|nuevo|inicio|empezar)$/.test(minus);
  // el cliente nombra un ticket suyo: lo que mande después se suma a ese ticket
  const ref = t.match(/\b([IR])-(\d{4})-(\d{1,4})\b/i);
  if (ref) {
    const num = `${ref[1].toUpperCase()}-${ref[2]}-${ref[3].padStart(4, "0")}`;
    const { data: tk } = await sb.from("tickets").select("id,numero,estado,cliente_id,contacto_id,wa_numero,destinatarios").eq("numero", num).maybeSingle();
    const suyo = tk && (tk.wa_numero === numero || (contacto && ((tk.cliente_id && tk.cliente_id === contacto.cliente_id) || tk.contacto_id === contacto.id || (tk.destinatarios ?? []).includes(contacto.id))));
    if (suyo) { s.paso = "ticket"; s.ticket_id = tk.id; }
  }
  // sumar al ticket en curso
  if (!menu && s.paso === "ticket" && s.ticket_id) {
    const { data: tk } = await sb.from("tickets").select("id,numero,estado").eq("id", s.ticket_id).maybeSingle();
    const reciente = !ses?.updated_at || Date.now() - new Date(ses.updated_at).getTime() < 14 * 86400_000;
    if (tk && ABIERTO.includes(tk.estado) && reciente) {
      const a = adj.length ? await mover(tk.id, adj) : [];
      await sb.from("ticket_notas").insert({ ticket_id: tk.id, tipo: "comentario", texto: t || (a.length ? "📎 Archivo enviado por WhatsApp" : "(mensaje)"), autor_nombre: `${contacto?.nombre || nombre || "Cliente"} (WhatsApp)`, origen: "whatsapp", adjuntos: a });
      await sb.from("wa_mensajes").update({ ticket_id: tk.id, adjuntos: a.length ? a : adj }).eq("id", fila!.id);
      await reaccion(c, numero, m.id, "✅");
      await guardar({ paso: "ticket", ticket_id: tk.id });
      return;
    }
    s.paso = null; s.ticket_id = null;
  }
  const pend: { t: string; adj: any[]; id: number }[] = Array.isArray(s.datos?.pend) ? s.datos.pend : [];
  // eligió una opción del menú
  if (s.paso === "elegir" && !menu) {
    const op = elegir(m, t);
    if (!op) {
      pend.push({ t, adj, id: fila!.id });
      await guardar({ datos: { pend: pend.slice(-10) } });
      if (pend.length % 3 === 1) await botones(c, numero, "Para ayudarte más rápido, elegí una opción 👇");
      return;
    }
    const previo = pend.map((p) => p.t).filter(util).join("\n");
    if (previo.replace(/\s/g, "").length >= 15) {
      // ya contó qué necesita: se crea el ticket con lo que escribió
      const tk = await crearTicket(c, s, op, numero, nombre, previo, pend.flatMap((p) => p.adj ?? []));
      await sb.from("wa_mensajes").update({ ticket_id: tk.id }).in("id", [...pend.map((p) => p.id), fila!.id]);
      await guardar({ paso: "ticket", tipo: op, ticket_id: tk.id, datos: {} });
      await texto(c, numero, `Listo ✅ Creamos el ${TIPOS[op].tipo === "I" ? "ticket de soporte" : "pedido"} *${tk.numero}*.\nTe vamos a responder por acá. Si querés agregar algo (fotos, detalles), mandalo ahora y se suma al ${tk.numero}.\n\nPara empezar otro pedido, escribí *menú*.`, tk.id);
      return;
    }
    await guardar({ paso: "describir", tipo: op, datos: { pend } });
    await texto(c, numero, op === "op_P" ? "Perfecto. Contanos qué querés cotizar (lugar, cantidad de cámaras o equipos, etc.). Podés mandar fotos." : "Perfecto. Contanos en un mensaje qué pasa o qué necesitás. Podés mandar fotos, audios o archivos.");
    return;
  }
  // describe el pedido: se crea el ticket
  if (s.paso === "describir" && !menu && s.tipo && TIPOS[s.tipo]) {
    const previo = pend.map((p) => p.t).filter(util);
    const desc = [...previo, t].filter(Boolean).join("\n");
    const tk = await crearTicket(c, s, s.tipo, numero, nombre, desc, [...pend.flatMap((p) => p.adj ?? []), ...adj]);
    await sb.from("wa_mensajes").update({ ticket_id: tk.id }).in("id", [...pend.map((p) => p.id), fila!.id]);
    await guardar({ paso: "ticket", ticket_id: tk.id, datos: {} });
    await texto(c, numero, `Listo ✅ Creamos el ${TIPOS[s.tipo].tipo === "I" ? "ticket de soporte" : "pedido"} *${tk.numero}*.\nTe vamos a responder por acá. Lo que nos mandes ahora se suma al ${tk.numero}.\n\nPara empezar otro pedido, escribí *menú*.`, tk.id);
    return;
  }
  // primer mensaje (o «menú»): se guarda lo que escribió y se muestran las opciones
  const nuevo = menu ? [] : [{ t, adj, id: fila!.id }];
  await guardar({ paso: "elegir", tipo: null, ticket_id: null, datos: { pend: nuevo } });
  const empresa = c.wa_empresa || "Velia";
  const saludo = (c.wa_bienvenida || BIENVENIDA).replaceAll("{nombre}", (contacto?.nombre || nombre || "").split(" ")[0]).replaceAll("{empresa}", empresa).replace(/ +👋/, " 👋").replace("Hola  ", "Hola ");
  await botones(c, numero, saludo);
}

// firma de Meta (X-Hub-Signature-256) con la clave secreta de la app
async function firmaOk(c: Cfg, raw: string, h: string | null) {
  if (!c.wa_app_secret) return true;
  if (!h?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(c.wa_app_secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  const otro = h.slice(7);
  if (hex.length !== otro.length) return false;
  let d = 0; for (let i = 0; i < hex.length; i++) d |= hex.charCodeAt(i) ^ otro.charCodeAt(i);
  return d === 0;
}

// llamadas desde la app: solo el equipo (administradores y técnicos)
async function equipo(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await sb.auth.getUser(token);
  if (!data?.user) return null;
  const { data: p } = await sb.from("profiles").select("id,rol,nombre,email,permisos,org_id").eq("id", data.user.id).maybeSingle();
  // WhatsApp es solo de la empresa principal (Velia): un único número para la plataforma
  const { data: o } = await sb.from("organizaciones").select("id").order("id").limit(1).maybeSingle();
  return p && ["admin", "tecnico"].includes(p.rol) && Number(p.org_id) === Number(o?.id ?? 1) ? p : null;
}
async function anotar(usuario: string | null, accion: string, detalle = "", id: string | null = null) {
  try { await sb.from("registro").insert({ usuario_id: id, usuario: usuario ?? "sistema", categoria: "whatsapp", accion, detalle }); } catch (_) { /* */ }
}

async function app(req: Request, body: Record<string, any>) {
  const yo = await equipo(req);
  if (!yo) return json({ ok: false, error: "Sin permiso" }, 403);
  const c = await cfg();
  const quien = yo.nombre || yo.email;
  if (body.accion === "wa_probar") {
    if (yo.rol !== "admin") return json({ ok: false, error: "Solo un administrador" }, 403);
    if (!listo(c)) return json({ ok: false, error: "Faltan el token o el identificador del número." });
    const to = String(body.numero ?? "").replace(/\D/g, "");
    if (to.length < 8) return json({ ok: false, error: "Número no válido." });
    try {
      const pl = c.wa_pl_equipo || "velia_aviso_equipo";
      const j = await graph(c, `${c.wa_phone_id}/messages`, { messaging_product: "whatsapp", to, type: "template",
        template: { name: pl, language: { code: c.wa_idioma || "es" }, components: [{ type: "body", parameters: ["Prueba de WhatsApp", "la configuración funciona", env("APP_URL", "la app")].map((x) => ({ type: "text", text: x })) }] } });
      await sb.from("wa_mensajes").insert({ wa_id: j?.messages?.[0]?.id ?? null, numero: to, direccion: "out", tipo: "template", texto: "Prueba (plantilla " + pl + ")", estado: "enviado" });
      await anotar(quien, "Prueba de WhatsApp enviada", to, yo.id);
      return json({ ok: true });
    } catch (e) { return json({ ok: false, error: String((e as Error).message) }); }
  }
  if (body.accion === "wa_ticket") {
    // crear un ticket (o sumar a uno) con mensajes de la bandeja
    const ids: number[] = (body.ids ?? []).map(Number).filter(Boolean).slice(0, 100);
    if (!ids.length) return json({ ok: false, error: "Elegí al menos un mensaje." });
    const { data: ms } = await sb.from("wa_mensajes").select("*").in("id", ids).eq("direccion", "in").order("created_at");
    if (!ms?.length) return json({ ok: false, error: "Mensajes no encontrados." });
    const numero = ms[0].numero;
    let tid = Number(body.ticket_id) || 0, num = "";
    const desc = ms.map((m: any) => `[${new Date(m.created_at).toLocaleString("es-UY", { timeZone: "America/Montevideo", dateStyle: "short", timeStyle: "short" })}] ${m.texto ?? (m.adjuntos?.length ? "📎 archivo" : "")}`).join("\n");
    const adj = ms.flatMap((m: any) => Array.isArray(m.adjuntos) ? m.adjuntos : []);
    if (!tid) {
      const { data: k } = await sb.rpc("wa_contacto", { p: numero });
      const s = { contacto: Array.isArray(k) ? k[0] ?? null : null };
      const op = body.tipo === "I" ? "op_I" : body.tipo === "P" ? "op_P" : "op_R";
      const tk = await crearTicket(c, s, op, numero, ms[0].nombre ?? "", String(body.titulo ?? "").trim() ? `${body.titulo}\n${desc}` : desc, adj);
      tid = tk.id; num = tk.numero;
      await sb.from("ticket_notas").insert({ ticket_id: tid, tipo: "interna", texto: `Ticket creado desde la bandeja de WhatsApp por ${quien}.` });
      if (body.avisar && listo(c)) await texto(c, numero, `Hola 👋 Registramos tu pedido como *${num}*. Te vamos a responder por acá.`, tid);
      await sb.from("wa_sesiones").upsert({ numero, paso: "ticket", ticket_id: tid, updated_at: new Date().toISOString() });
    } else {
      const { data: tk } = await sb.from("tickets").select("id,numero").eq("id", tid).maybeSingle();
      if (!tk) return json({ ok: false, error: "Ticket no encontrado." });
      num = tk.numero;
      const a = adj.length ? await mover(tid, adj) : [];
      await sb.from("ticket_notas").insert({ ticket_id: tid, tipo: "comentario", texto: desc, autor_nombre: `${ms[0].nombre || fmtNum(numero)} (WhatsApp)`, origen: "whatsapp", adjuntos: a });
    }
    await sb.from("wa_mensajes").update({ ticket_id: tid, archivado: true }).in("id", ids);
    await anotar(quien, body.ticket_id ? "Mensajes de WhatsApp sumados a un ticket" : "Ticket creado desde WhatsApp", `${num} · ${fmtNum(numero)}`, yo.id);
    return json({ ok: true, id: tid, numero: num });
  }
  if (body.accion === "wa_responder") {
    // respuesta libre desde la bandeja (solo dentro de las 24 h desde el último mensaje del cliente)
    const to = String(body.numero ?? "").replace(/\D/g, "");
    const t = String(body.texto ?? "").trim();
    if (!to || !t) return json({ ok: false, error: "Falta el texto." });
    if (!listo(c)) return json({ ok: false, error: "WhatsApp no está configurado." });
    const { data: u } = await sb.from("wa_mensajes").select("created_at").eq("numero", to).eq("direccion", "in").order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!u || Date.now() - new Date(u.created_at).getTime() > 24 * 3600_000) return json({ ok: false, error: "Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp solo permite responder con una plantilla. Creá un ticket y respondé desde ahí." });
    const ok = await texto(c, to, `${t}\n\n— ${quien}`);
    await anotar(quien, "Respuesta por WhatsApp", fmtNum(to), yo.id);
    return json(ok ? { ok: true } : { ok: false, error: "WhatsApp no aceptó el mensaje (ver bandeja)." });
  }
  if (body.accion === "wa_presupuesto") {
    // presupuesto al cliente por WhatsApp con el enlace para verlo y aprobarlo
    if (yo.rol !== "admin" && !(yo.permisos ?? []).includes("presupuestos")) return json({ ok: false, error: "Sin permiso" }, 403);
    if (!listo(c) || c.wa_activo !== "si") return json({ ok: false, error: "WhatsApp no está activo." });
    const nums = [...new Set((body.numeros ?? []).map((x: unknown) => normal(x)).filter(Boolean))].slice(0, 5) as string[];
    if (!nums.length) return json({ ok: false, error: "El contacto no tiene un celular cargado." });
    const nombre = String(body.nombre ?? "").split(" ")[0] || "cliente", num = String(body.num ?? ""), total = String(body.total ?? ""), link = String(body.link ?? "");
    const res: string[] = [];
    for (const to of nums) {
      let ok: boolean;
      const { data: u } = await sb.from("wa_mensajes").select("created_at").eq("numero", to).eq("direccion", "in").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (u && Date.now() - new Date(u.created_at).getTime() < 23.5 * 3600_000) {
        ok = await texto(c, to, `Hola ${nombre} 👋 Te enviamos el presupuesto *Nº ${num}* por *${total}*.${link ? `\nPodés verlo y aprobarlo acá: ${link}` : ""}\n\nCualquier consulta, respondé este mensaje.`);
      } else {
        const pl = c.wa_pl_presupuesto || "velia_presupuesto";
        const p = [nombre, num, total, link || env("APP_URL", "-")].map((x) => ({ type: "text", text: String(x).replace(/\s+/g, " ").slice(0, 500) || "-" }));
        ok = await mandar(c, to, { type: "template", template: { name: pl, language: { code: c.wa_idioma || "es" }, components: [{ type: "body", parameters: p }] } }, `Plantilla ${pl}: presupuesto ${num}`);
      }
      res.push(ok ? to : to + " (error)");
    }
    await anotar(quien, "Presupuesto enviado por WhatsApp", `Nº ${num} · ${res.join(", ")}`, yo.id);
    return json({ ok: res.every((x) => !x.includes("error")), enviados: res, error: res.some((x) => x.includes("error")) ? "WhatsApp no aceptó el mensaje: revisá que la plantilla esté aprobada." : undefined });
  }
  return json({ ok: false, error: "Acción desconocida" }, 400);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  // verificación del webhook (Meta → Configurar webhook)
  if (req.method === "GET") {
    const c = await cfg();
    if (url.searchParams.get("hub.mode") === "subscribe" && c.wa_verify && url.searchParams.get("hub.verify_token") === c.wa_verify) return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("método no permitido", { status: 405 });
  const raw = await req.text();
  let body: any;
  try { body = JSON.parse(raw); } catch { return new Response("bad request", { status: 400, headers: CORS }); }
  if (typeof body?.accion === "string") return app(req, body);
  if (body?.object !== "whatsapp_business_account") return new Response("ignorado");
  const c = await cfg();
  if (!(await firmaOk(c, raw, req.headers.get("x-hub-signature-256")))) return new Response("firma inválida", { status: 401 });
  const tarea = (async () => {
    for (const e of body.entry ?? []) for (const ch of e.changes ?? []) {
      const v = ch.value ?? {};
      if (c.wa_phone_id && v.metadata?.phone_number_id && v.metadata.phone_number_id !== c.wa_phone_id) continue;
      for (const st of v.statuses ?? []) {
        await sb.from("wa_mensajes").update({ estado: st.status, ...(st.errors?.length ? { error: String(st.errors[0].error_data?.details || st.errors[0].title || st.errors[0].message).slice(0, 300) } : {}) }).eq("wa_id", st.id);
      }
      for (const m of v.messages ?? []) {
        try { await procesar(c, v, m); }
        catch (err) { await anotar(null, "Error al procesar un mensaje de WhatsApp", String((err as Error).message).slice(0, 300)); }
      }
    }
  })();
  // se responde enseguida a Meta y el trabajo sigue en segundo plano
  const er = (globalThis as any).EdgeRuntime;
  if (er?.waitUntil) { er.waitUntil(tarea); return new Response("ok"); }
  await tarea;
  return new Response("ok");
});
