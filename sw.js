/* Служебный работник планера.
   Задача одна: чтобы страница открывалась мгновенно и работала без сети.
   При открытии проверяем обновления. Если сеть медленная или недоступна,
   используем сохранённую страницу. Запросы к серверу через кэш не идут — их данные
   планер сам складывает в память телефона. */
var CACHE = 'mk-planer-v10';
var FILES = ['planer.html', 'planer-v2.html', 'planer-v2.webmanifest', 'manifest.webmanifest', 'images/logo.jpg', 'favicon.svg'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES.map(path => new Request(new URL(path, self.registration.scope), {cache:'reload'}))); }).then(function () {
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
    // На медленной сети не ждём дольше секунды, обновление продолжится в фоне.
    e.respondWith(caches.open(CACHE).then(cache => cache.match(page.href)).then(hit => {
      if (!hit) return update;
      return Promise.race([update.catch(() => hit), new Promise(resolve => setTimeout(() => resolve(hit), 1000))]);
    }));
    return;
  }
  if (FILES.some(path => new URL(path, self.registration.scope).href === url.href)) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
  }
});
