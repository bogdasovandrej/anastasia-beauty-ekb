/* Служебный работник планера.
   Задача одна: чтобы страница открывалась мгновенно и работала без сети.
   Саму страницу и оформление держим в кэше и отдаём сразу, а обновление
   подтягиваем в фоне. Запросы к серверу через кэш не идут — их данные
   планер сам складывает в память телефона. */
var CACHE = 'mk-planer-v8';
var FILES = ['planer.html', 'planer-v2.html', 'planer-v2.webmanifest', 'manifest.webmanifest', 'images/logo.jpg', 'favicon.svg'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES); }).then(function () {
    return self.skipWaiting();
  }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.startsWith("mk-planer-") && k !== CACHE; }).map(function (k) {
      return caches.delete(k);
    }));
  }).then(function () { return self.clients.claim(); }));
});

/* Саму страницу берём из сети, а кэш держим на случай, когда сети нет.
   Раньше страница отдавалась из кэша, и исправления доходили до телефона
   только со следующего открытия, а то и позже. Картинки и значок —
   наоборот, сразу из кэша: они не меняются. */
self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin !== location.origin) return;   // данные с сервера не кэшируем

  const page = new URL(url.pathname.endsWith('/planer-v2.html') ? 'planer-v2.html' : 'planer.html', self.registration.scope);
  if (url.pathname === page.pathname) {
    // Ключ из ссылки никогда не попадает в Cache Storage.
    const update = fetch(page.href, {cache:'no-cache'}).then(async response => {
      if (!response.ok) throw new Error('Planner unavailable');
      const cache = await caches.open(CACHE);
      await cache.put(page.href, response.clone());
      return response;
    });
    e.waitUntil(update.then(() => {}, () => {}));
    e.respondWith(caches.match(page.href).then(hit => hit || update));
    return;
  }
  if (FILES.some(path => new URL(path, self.registration.scope).href === url.href)) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
  }
});
