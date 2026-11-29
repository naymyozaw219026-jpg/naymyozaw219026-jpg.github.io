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

function reloadIfFree() {
  if (isBusy()) return;
  // never loop: reload once per new version in this window, even if the old one comes back
  const key = `reloadedFor:${newer}`;
  if (sessionStorage.getItem(key)) return;
  sessionStorage.setItem(key, "1");
  location.reload();
}
