// Service worker: opens the app from the files kept on the phone (fast, also without internet) and shows
// notifications for new messages and calls when the app is closed.
const VERSION = "1.12.0";   // = APP_VERSION in js/config.js (the install checks the website serves it)
const CACHE = `fita-${VERSION}`;
// Web 1.10.17 (LOW-DATA-PLAN.md C): each of the app's own files with a fingerprint of its content (written by
// tests/tools/shell-hashes.mjs — run it at every release; tests/update.test.mjs and deploy.ps1 check it).
// An update downloads only the files whose fingerprint changed; the others are copied from the version
// already on the phone (most updates change a few files: tens of KB instead of ~0.4 MB on a slow line).
const SHELL = {
  "./": "f7c49e9ef233",
  "index.html": "f7c49e9ef233",
  "manifest.webmanifest": "d1d7d0f58a68",
  "css/style.css": "ab8ef751c883",
  "vendor/supabase.js": "8816af04d991",
  "vendor/qrcode.js": "f2659f3cf876",
  "js/app.js": "61757c47193c",
  "js/auth.js": "836049238f32",
  "js/calllog.js": "f7ff6aa180cd",
  "js/calls.js": "54147553946a",
  "js/chat.js": "0b93452e63fb",
  "js/chats.js": "b48bf2036829",
  "js/config.js": "806d208b2714",
  "js/contacts.js": "3064cad5ce30",
  "js/db.js": "67dfb58b74fa",
  "js/emoji.js": "7d337958c902",
  "js/i18n.js": "5bc6f1107491",
  "js/media.js": "2720513419f2",
  "js/presence.js": "c3cab3bc7430",
  "js/profile.js": "408b7277f701",
  "js/push.js": "67d303c28eec",
  "js/realtime.js": "bb3c623ea5f1",
  "js/sounds.js": "88a732b8a07e",
  "js/ui.js": "87a15e49ef6f",
  "js/update.js": "04b4e35e2c1e",
  "js/network.js": "402adb96ae4e",
  "js/viewport.js": "a714add474db",
  "js/groups.js": "93f54ab9e6ad",
  "js/permissions.js": "bd55ef37302d",
  "js/video.js": "97c2df32018c",
  "js/report.js": "1e84c85636d6",
  "js/stories.js": "577f37de6097",
  "js/chatheads.js": "1453ce3ad1dd",
  "js/qr.js": "80984114fca2",
  "js/accounts.js": "64ff8e7b7819",
  "js/devices.js": "ce5184ab79fc",
  "js/heic-worker.js": "17ee61ee36d9",
  "js/datasaver.js": "be28ee7fbf84",
  "icons/icon-192.png": "953f4dc3ecba",
  "icons/icon-96.png": "4fd9d2ea24d7",
  "icons/badge-96.png": "369bc61f0d00",
  "icons/favicon-32.png": "c0163efa86f9",
};
// Web 1.12.0 (LANGUAGES-2-PLAN.md): each language other than English is its own file, and a phone keeps only
// the one it uses (js/i18n.js says which in the "fita-lang-choice" cache). Fingerprints: as in SHELL.
const LANG_FILES = {
  "js/lang/my.js": "f4025f90edcd",
  "js/lang/ko.js": "23f3447b1c78",
  "js/lang/th.js": "00bfc0435558",
  "js/lang/vi.js": "7a99b0edab69",
  "js/lang/lo.js": "a76a3cad8567",
  "js/lang/zh-Hans.js": "ff98bf0a039a",
  "js/lang/zh-Hant.js": "649a9551f00b",
};
const LANG_CHOICE = "fita-lang-choice";   // not a version's copy: kept across updates

// Web 1.10.12 (FAST-START-PLAN.md A): the app's own files (SHELL) come from the phone first — the app no
// longer waits for the website to answer "not changed" about 30 files at every start (seconds on a slow
// line in Myanmar). A new version gets its own cache, filled completely here before it takes over;
// js/update.js reloads the app only after that.
const SHELL_URLS = new Set([...Object.keys(SHELL), ...Object.keys(LANG_FILES)].map((path) => new URL(path, self.location.href).href));
const PRINTS = "fingerprints.json";   // kept in each version's copy: the fingerprints of the files in it

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // The website must already serve this version (right after an update GitHub Pages can still answer
    // with old files for a moment): otherwise this version waits for the next check — never a cache
    // with old and new files mixed. Offline: the same (the version kept on the phone goes on working).
    const config = await fetch("js/config.js", { cache: "reload" }).then((response) => (response.ok ? response.text() : ""));
    const served = config.match(/APP_VERSION:\s*"([^"]+)"/)?.[1];
    if (served !== VERSION) throw new Error(`the website serves ${served || "nothing"}, not ${VERSION}`);
    const before = await copyOnPhone();
    const files = await Promise.all(Object.keys(SHELL).map(async (path) => {
      // web 1.10.17: not changed since the version on the phone — copied from there, nothing downloaded
      if (before && SHELL[path] && before.prints[path] === SHELL[path]) {
        const kept = await before.cache.match(path);
        if (kept) return [path, kept];
      }
      // "reload": past the phone's web cache (GitHub Pages says "keep 10 minutes")
      const response = await fetch(path, { cache: "reload" });
      // (a file no longer on the website: not kept; a redirected answer can't open a page)
      if (!response.ok || response.redirected) return null;
      // the website must serve this version's copy of the file too (right after an update GitHub Pages
      // can still answer with an old one for a moment): otherwise this version waits for the next check
      if ((await fingerprint(response.clone())) !== SHELL[path]) throw new Error(`the website serves another ${path}`);
      return [path, response];
    }));
    const langs = await langFilesToKeep(before);
    // only now, with every file at hand: this version's copy (never a half-filled one)
    const cache = await caches.open(CACHE);
    await Promise.all([...files, ...langs].filter(Boolean).map(([path, response]) => cache.put(path, response)));
    const prints = { ...SHELL };
    for (const [path] of langs) prints[path] = LANG_FILES[path];
    await cache.put(PRINTS, new Response(JSON.stringify(prints), { headers: { "content-type": "application/json" } }));
    await self.skipWaiting();
  })());
});

/**
 * Web 1.12.0: the language file(s) this version keeps — the language the app uses (js/i18n.js writes it in
 * LANG_CHOICE; English needs none). Not written yet (an update from 1.11.0, whose page can't say): the ones
 * the old copy has, else Burmese — before 1.11.0 the app was Burmese or English (which needs no file), so a
 * Burmese phone still opens in Burmese without internet, and an English one gets only ~14 KB more, once.
 * Each comes from the old copy when it is the same file, else from the website (checked like SHELL).
 */
async function langFilesToKeep(before) {
  const choice = await caches.open(LANG_CHOICE).then((cache) => cache.match("lang-choice")).then((response) => response?.text()).catch(() => null);
  let paths = Object.keys(LANG_FILES);
  if (choice) paths = paths.filter((path) => path === `js/lang/${choice}.js`);
  else {
    const had = [];
    if (before) for (const path of paths) if (await before.cache.match(path)) had.push(path);
    paths = had.length ? had : paths.filter((path) => path === "js/lang/my.js");
  }
  return Promise.all(paths.map(async (path) => {
    const kept = before && await before.cache.match(path);
    if (kept && (await fingerprint(kept.clone())) === LANG_FILES[path]) return [path, kept];
    const response = await fetch(path, { cache: "reload" });
    if (!response.ok || response.redirected) return null;
    if ((await fingerprint(response.clone())) !== LANG_FILES[path]) throw new Error(`the website serves another ${path}`);
    return [path, response];
  }));
}

/** The version already on the phone: its copy and the fingerprints of what is in it (null: none, or from
 *  before 1.10.17 — then everything is downloaded, as before). */
async function copyOnPhone() {
  for (const key of (await caches.keys()).reverse()) {
    if (key === CACHE || !key.startsWith("fita-")) continue;
    const cache = await caches.open(key);
    const prints = await cache.match(PRINTS).then((response) => response?.json()).catch(() => null);
    if (prints) return { cache, prints };
  }
  return null;
}

/** A file's fingerprint: the start of its SHA-256 (as tests/tools/shell-hashes.mjs makes it). */
async function fingerprint(response) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await response.arrayBuffer()));
  return [...digest.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// js/update.js asks which version this service worker keeps on the phone
self.addEventListener("message", (event) => {
  if (event.data?.type === "version") event.ports[0]?.postMessage(VERSION);
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key !== LANG_CHOICE).map((key) => caches.delete(key))))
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
