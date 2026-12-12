// Service worker: lets the app open without internet (shows the last version) and shows
// notifications for new messages and calls when the app is closed.
const CACHE = "fita-1.10.11";
const SHELL = [
  "./",
  "index.html",
  "manifest.webmanifest",
  "css/style.css",
  "vendor/supabase.js", "vendor/qrcode.js",
  "js/app.js", "js/auth.js", "js/calllog.js", "js/calls.js", "js/chat.js", "js/chats.js", "js/config.js",
  "js/contacts.js", "js/db.js", "js/emoji.js", "js/i18n.js", "js/media.js", "js/presence.js", "js/profile.js",
  "js/push.js", "js/realtime.js", "js/sounds.js", "js/ui.js", "js/update.js", "js/network.js", "js/viewport.js", "js/groups.js", "js/permissions.js", "js/video.js", "js/report.js", "js/stories.js", "js/chatheads.js", "js/qr.js", "js/accounts.js", "js/devices.js", "js/heic-worker.js",
  "icons/icon-192.png", "icons/icon-96.png", "icons/badge-96.png", "icons/favicon-32.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {})   // a missing file must not block the new version
      .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()));
});

// Network first (always the newest version when online), cache when offline.
// Only this site's own files; Supabase requests go straight to the network.
// "no-cache" = always ask the website whether a file changed (a quick "not modified" answer
// when it didn't); without it the phone's web cache could keep an old copy for 10 minutes
// after an update. "no-store" requests (the app's own version check) are not kept at all.
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const keep = request.cache !== "no-store";
  event.respondWith((async () => {
    try {
      const fresh = request.mode === "navigate"
        ? new Request(request.url, { cache: "no-cache", credentials: "same-origin", redirect: "manual" })
        : new Request(request, { cache: keep ? "no-cache" : "no-store" });
      const response = await fetch(fresh);
      if (keep && response.ok && response.type === "basic" && !response.redirected) {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
      }
      return response;
    } catch {
      const cached = await caches.match(request, { ignoreSearch: true });
      if (cached) return cached;
      if (request.mode === "navigate") {
        const shell = await caches.match("index.html");
        if (shell) return shell;
      }
      return Response.error();
    }
  })());
});

// --- notifications ---

const APPLE = /AppleWebKit/.test(self.navigator.userAgent) && !/Chrome|Chromium|Android|Edg/.test(self.navigator.userAgent);

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Fita chat", body: event.data ? event.data.text() : "" };
  }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // The open, visible app shows messages and calls itself.
    const appOnScreen = windows.some((w) => w.visibilityState === "visible" && w.focused);

    // The caller hung up before it was answered: stop the ringing (the Android app rings until
    // its notification goes away), then leave a quiet "missed call" in its place.
    if (data.type === "call_end" && data.close_tag) {
      const ringing = await self.registration.getNotifications({ tag: data.close_tag });
      ringing.forEach((notification) => notification.close());
    }

    if (appOnScreen && data.type !== "test") {
      // Safari (iPhone / iPad / Mac) stops sending push messages to a site that gets them without
      // showing a notification: there one is shown quietly and taken away at once.
      if (APPLE) {
        await self.registration.showNotification("Fita chat", { tag: "quiet", silent: true });
        (await self.registration.getNotifications({ tag: "quiet" })).forEach((n) => n.close());
      }
      return;
    }

    const isCall = data.type === "call";
    await self.registration.showNotification(data.title || "Fita chat", {
      body: data.body || "",
      icon: data.icon || "icons/icon-192.png",
      badge: "icons/badge-96.png",
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      requireInteraction: isCall,
      vibrate: isCall ? [500, 250, 500, 250, 500, 250, 500] : [100],
      timestamp: Date.now(),
      data: { url: data.url || "#/chats", callId: data.call_id || null },
      actions: isCall
        ? [{ action: "answer", title: data.answerLabel || "Answer" }, { action: "decline", title: data.declineLabel || "Decline" }]
        : [],
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const info = event.notification.data || {};
  let url = info.url || "#/chats";
  if (info.callId && (event.action === "answer" || event.action === "decline")) url = `#/call/${info.callId}/${event.action}`;

  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const win of windows) {
      if (win.url.startsWith(scope)) {
        await win.focus();
        win.postMessage({ type: "navigate", url });
        return;
      }
    }
    await self.clients.openWindow(scope + url);
  })());
});
