// Velia · service worker: permite instalar la app y abrirla aunque falle la conexión.
// Siempre intenta primero la versión nueva de la red (así cada actualización en GitHub se ve al instante);
// la copia guardada solo se usa sin conexión. No toca Supabase ni otros sitios.
const CACHE = 'velia-v17';
const BASE = ['./', './index.html', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-180.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(BASE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;
  // cache:'no-cache' pide siempre la versión actual al servidor (evita ver una versión vieja hasta 10 minutos)
  e.respondWith(fetch(r.url, { cache: 'no-cache', credentials: 'same-origin' }).then((res) => {
    if (res.ok) { const copia = res.clone(); caches.open(CACHE).then((c) => c.put(r, copia)); }
    return res;
  }).catch(() => caches.match(r).then((m) => m || (r.mode === 'navigate' ? caches.match('./index.html') : Response.error()))));
});
