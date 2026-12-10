// CareDesk service worker: Web Push only (iPhone home-screen app, browsers). No offline cache: every screen needs live data.
// The Worker (cloudflare/src/services/push.ts) sends {id, title, body, link}; the title has phone numbers hidden and the
// body is fixed, so nothing about a patient shows on a locked screen. Apple stops pushes to an app that receives one
// without showing it, so every push shows a notification.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const link = typeof data.link === 'string' && data.link.startsWith('/') ? data.link : '/';
  event.waitUntil(self.registration.showNotification(data.title || 'CareDesk', {
    body: data.body || 'Open CareDesk to view.',
    tag: data.id || undefined,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { link },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = event.notification.data?.link || '/';
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = open.find((c) => new URL(c.url).origin === self.location.origin);
    if (client) {
      // the open app moves to the case itself (no reload, the login stays)
      client.postMessage({ type: 'caredesk-open', link });
      return client.focus();
    }
    return self.clients.openWindow(link);
  })());
});
