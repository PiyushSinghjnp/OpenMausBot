self.addEventListener("push", (event) => {
  if (!event.data) return;
  const { title, botId, threadId, tag, silent } = event.data.json();
  event.waitUntil(self.registration.showNotification(title, {
    icon: "/app-icon-192.png",
    tag,
    silent,
    data: { botId, threadId },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL("/", self.location.origin);
  const { botId, threadId } = event.notification.data ?? {};
  if (/^[\w-]{1,128}$/.test(botId ?? "") && /^[\w-]{1,128}$/.test(threadId ?? "")) {
    target.hash = new URLSearchParams({ "push-bot": botId, "push-thread": threadId }).toString();
  }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find((window) => {
      const url = new URL(window.url);
      return url.origin === target.origin && url.pathname === "/";
    });
    if (client) {
      const opened = await client.navigate(target.href).catch(() => null);
      if (opened) return opened.focus();
    }
    return self.clients.openWindow(target.href);
  })());
});
