/* No business/API response or authenticated page is ever cached. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>GFL · Ngoại tuyến</title><body style="font:16px system-ui;background:#f8fafc;color:#0b1226;padding:48px 24px"><h1>GFL</h1><p>Bạn đang ngoại tuyến. Kết nối lại để xem thông báo và hồ sơ mới nhất.</p><button onclick="location.reload()">Thử lại</button></body></html>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )));
});
function pushUrl(raw) {
  // A push may navigate only to a saved monitor on this origin, including after login.
  try {
    const u = new URL(raw, self.location.origin);
    if (u.origin === self.location.origin && u.pathname === '/' && !u.search && /^#monitor=[0-9a-f-]{36}$/.test(u.hash)) return u.href;
  } catch { /* Malformed payloads open the safe app entry. */ }
  return self.location.origin + '/';
}
self.addEventListener('push', event => {
  let data;
  try { data = event.data?.json(); } catch { data = null; }
  const url = pushUrl(data?.url);
  event.waitUntil(self.registration.showNotification('GFL · Có thông báo mới', {
    icon: '/community-icon.svg', badge: '/community-icon.svg', data: { url }, tag: url,
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = pushUrl(event.notification.data?.url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      try {
        const navigated = await existing.navigate(url);
        if (navigated) { await navigated.focus(); return; }
      } catch { /* Window closed between matchAll and navigation. */ }
    }
    await self.clients.openWindow(url);
  })());
});
