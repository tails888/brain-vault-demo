/* Reminders: shows a notification when the server sends one, even with the app closed. */

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(String(data.title || 'Brain Vault'), {
      body: String(data.body || ''),
      tag: data.tag ? String(data.tag) : undefined,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: typeof data.url === 'string' ? data.url : '/tasks' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only ever open a page of this app.
  let target = new URL('/tasks', self.location.origin);
  try {
    const wanted = new URL(event.notification.data?.url || '/tasks', self.location.origin);
    if (wanted.origin === self.location.origin) target = wanted;
  } catch {
    /* keep the default */
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (!('focus' in client)) continue;
        await client.focus();
        if ('navigate' in client) await client.navigate(target.href).catch(() => {});
        return;
      }
      await self.clients.openWindow(target.href);
    })(),
  );
});
