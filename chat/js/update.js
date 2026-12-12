// New versions arrive by themselves.
// When the app opens or comes back to the front, it asks the website which version is the newest.
// If that is newer than the running one, the app reloads into it — but only at a moment that
// disturbs no one: never during a call or while it rings, never with a half-written message,
// an open dialog or a text box in use. Otherwise it waits until the app goes to the background.
import { CONFIG } from "./config.js";

const CHECK_EVERY = 30 * 60 * 1000;   // also while the app stays open
// Back in the app after a quick look elsewhere (a notification, another app): no reload in front of
// the person — it looked like "the app keeps closing" (Myanmar, 2026-11-29). After a longer break,
// coming back is like opening the app, and a reload then is fine.
const AWAY_LONG = 3 * 60 * 1000;
let hiddenAt = 0;
let isBusy = () => false;
let newer = null;                     // the newer version, once one is found

export function watchForUpdates(busy) {
  isBusy = busy;
  check(true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      check(hiddenAt > 0 && Date.now() - hiddenAt >= AWAY_LONG);
    } else {
      hiddenAt = Date.now();
      if (newer) reloadIfFree();   // in the background: nobody sees the reload
    }
  });
  setInterval(() => {
    if (document.visibilityState === "visible") check(false);
  }, CHECK_EVERY);
}

/** justOpened: the person only now opened / returned to the app, so reloading at once is fine. */
async function check(justOpened) {
  if (!newer) newer = await latestVersion();
  if (newer && justOpened) reloadIfFree();
}

async function latestVersion() {
  try {
    // no-store: straight from the website, past every cache (the service worker passes it through)
    const response = await fetch("js/config.js", { cache: "no-store" });
    if (!response.ok) return null;
    const latest = (await response.text()).match(/APP_VERSION:\s*"([^"]+)"/)?.[1];
    return latest && latest !== CONFIG.APP_VERSION ? latest : null;
  } catch {
    return null;   // offline
  }
}

let preparing = false;
async function reloadIfFree() {
  if (isBusy() || preparing) return;
  // never loop: reload once per new version in this window, even if the old one comes back
  const key = `reloadedFor:${newer}`;
  if (sessionStorage.getItem(key)) return;
  preparing = true;
  const ready = await newVersionReady().catch(() => true);
  preparing = false;
  if (!ready || isBusy()) return;   // (its files are not all on the phone yet: at the next check)
  sessionStorage.setItem(key, "1");
  location.reload();
}

/**
 * Web 1.10.12: the app opens from the files kept on the phone (sw.js) — a reload shows the new version
 * only once its service worker has every new file on the phone and has taken over.
 */
async function newVersionReady() {
  const reg = await navigator.serviceWorker?.getRegistration?.();
  if (!reg?.active) return true;   // no service worker: a reload asks the website
  const now = await workerVersion(reg.active);
  // (null: a service worker before 1.10.12 — it asks the website first anyway)
  if (now === null || now === newer) return true;
  await reg.update().catch(() => {});
  const next = reg.installing || reg.waiting;
  if (next) await settled(next, 60000);
  if (!reg.active) return false;
  const after = await workerVersion(reg.active);
  // (null: an older service worker took over — going back to a version before 1.10.12 — it asks the website first)
  return after === null || after === newer;
}

/** The version a service worker keeps on the phone (null: it doesn't say). */
function workerVersion(worker) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 3000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(typeof event.data === "string" ? event.data : null);
    };
    worker.postMessage({ type: "version" }, [channel.port2]);
  });
}

/** Resolves when a new service worker has taken over or given up (or after ms). */
function settled(worker, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const check = () => {
      if (worker.state !== "activated" && worker.state !== "redundant") return;
      clearTimeout(timer);
      resolve();
    };
    worker.addEventListener("statechange", check);
    check();
  });
}
