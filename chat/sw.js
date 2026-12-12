// Service worker: opens the app from the files kept on the phone (fast, also without internet) and shows
// notifications for new messages and calls when the app is closed.
const VERSION = "1.10.15";   // = APP_VERSION in js/config.js (the install checks the website serves it)
const CACHE = `fita-${VERSION}`;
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

// Web 1.10.12 (FAST-START-PLAN.md A): the app's own files (SHELL) come from the phone first — the app no
// longer waits for the website to answer "not changed" about 30 files at every start (seconds on a slow
// line in Myanmar). A new version gets its own cache, filled completely here before it takes over;
// js/update.js reloads the app only after that.
const SHELL_URLS = new Set(SHELL.map((path) => new URL(path, self.location.href).href));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // The website must already serve this version (right after an update GitHub Pages can still answer
    // with old files for a moment): otherwise this version waits for the next check — never a cache
    // with old and new files mixed. Offline: the same (the version kept on the phone goes on working).
    const config = await fetch("js/config.js", { cache: "reload" }).then((response) => (response.ok ? response.text() : ""));
    const served = config.match(/APP_VERSION:\s*"([^"]+)"/)?.[1];
    if (served !== VERSION) throw new Error(`the website serves ${served || "nothing"}, not ${VERSION}`);
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (path) => {
      // "reload": past the phone's web cache (GitHub Pages says "keep 10 minutes")
      const response = await fetch(path, { cache: "reload" });
      // (a file no longer on the website: not kept; a redirected answer can't open a page)
      if (response.ok && !response.redirected) await cache.put(path, response);
    }));
    await self.skipWaiting();
  })());
});

// js/update.js asks which version this service worker keeps on the phone
self.addEventListener("message", (event) => {
  if (event.data?.type === "version") event.ports[0]?.postMessage(VERSION);
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()));
});

// Only this site's own files; Supabase requests go straight to the network. "no-store" requests (the
// app's own version check, js/update.js) go straight to the website and are not kept.
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.cache === "no-store") return;
  url.search = "";
  url.hash = "";
  event.respondWith(SHELL_URLS.has(url.href) ? fromPhoneFirst(request) : fromWebsiteFirst(request));
});

/** The app's own files: this version's copy on the phone; the website only for one that isn't there. */
async function fromPhoneFirst(request) {
  const kept = await caches.open(CACHE).then((cache) => cache.match(request, { ignoreSearch: true })).catch(() => null);
  return kept || fromWebsiteFirst(request);
}

/**
 * Other files (and an app file missing on the phone): the website first, the phone's copy offline.
 * "no-cache" = ask the website whether the file changed (a quick "not modified" answer when it didn't);
 * without it the phone's web cache could keep an old copy for 10 minutes after an update.
 */
async function fromWebsiteFirst(request) {
  try {
    const fresh = request.mode === "navigate"
      ? new Request(request.url, { cache: "no-cache", credentials: "same-origin", redirect: "manual" })
      : new Request(request, { cache: "no-cache" });
    const response = await fetch(fresh);
    if (response.ok && response.type === "basic" && !response.redirected) {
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
}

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
