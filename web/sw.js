// Guarda la app para que abra sin internet; siempre intenta traer la versión nueva primero.
const CACHE = 'mispagos-web-v136';
const ARCHIVOS = ['./', './index.html', './manifest.json', './icon-180.png', './icon-192.png', './icon-512.png', './perfil_0.jpg', './perfil_1.jpg', './perfil_2.jpg', './perfil_3.jpg', './perfil_4.jpg', './perfil_5.jpg', './fondo-glass-2.jpg', './fondo-blanco-2.jpg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ARCHIVOS))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('mispagos-web-v') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  // Solo archivos de esta web. Nunca almacenar consultas de cuenta ni respuestas de Firebase.
  if(req.method !== 'GET' || !url.href.startsWith(self.registration.scope) || req.headers.has('Authorization')) return;
  const ruta = url.pathname.slice(new URL(self.registration.scope).pathname.length);
  const inicio = ruta === '' || ruta === 'index.html';
  if(!inicio && !/\.(?:html|css|js|json|png|jpg|webp|svg|woff2?)$/i.test(ruta)) return;
  const clave = inicio ? './index.html' : url.pathname;
  e.respondWith((async () => {
    try {
      const r = await fetch(req, {cache:'no-store'});
      if(r.ok && r.status === 200 && !r.redirected){
        try { await (await caches.open(CACHE)).put(clave, r.clone()); } catch(e) { /* sin espacio: servir desde la red */ }
      }
      if(r.status < 500) return r;
      return (await caches.match(clave, {cacheName:CACHE})) || r;
    } catch(e) {
      return (await caches.match(clave, {cacheName:CACHE})) || Response.error();
    }
  })());
});

// avisos de pagos que manda la tarea diaria de GitHub
self.addEventListener('push', e => {
  let d = {title: 'Mis Pagos', body: 'Tienes pagos por vencer'};
  try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title, {body: d.body, icon: 'icon-192.png', badge: 'icon-192.png'}));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({type: 'window'}).then(l => l.length ? l[0].focus() : clients.openWindow('./')));
});
