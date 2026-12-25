self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  // No offline caching — the app manages its own state via localStorage.
  e.respondWith(fetch(e.request));
});
