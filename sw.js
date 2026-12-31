// Keeps a copy of the app so it opens and runs without a connection once installed.
// Files come from the network first (so an update shows on the next launch) and from the stored copy when it does not answer.
// Raise CACHE when a file is added to or removed from the list.
const CACHE = 'cellooper-v3';
const ASSETS = ['./index.html', './styles.css', './app.js', './engine.js', './sounds.js', './listen.js', './usb.js', './samples.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png',
  './drums/ballad-4-4-60bpm.mp3', './drums/ballad-4-4-80bpm.mp3', './drums/medium-4-4-100bpm.mp3', './drums/medium-4-4-120bpm.mp3', './drums/medium-4-4-140bpm.mp3', './drums/up-4-4-180bpm.mp3'];
const keyOf = (url) => { const u = new URL(url); u.search = ''; u.hash = ''; if (u.pathname.endsWith('/')) u.pathname += 'index.html'; return u.href; };

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('cellooper-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  const key = keyOf(req.url);
  const store = (r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); } return r; };
  if (/\.(mp3|png)$/.test(url.pathname)) { event.respondWith(caches.match(key).then((hit) => hit || fetch(req).then(store))); return; } // (these never change)
  event.respondWith(fetch(req, { cache: 'no-cache' }).then(store).catch(() => caches.match(key).then((hit) => hit || Response.error())));
});
