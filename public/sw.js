/* REELAY service worker - receives Web Push notifications */
self.addEventListener("push", (event) => {
  let data = { title: "REELAY", body: "" };
  try { data = event.data.json(); } catch { /* fallback */ }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: data.tag || undefined,
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow("/"));
});
