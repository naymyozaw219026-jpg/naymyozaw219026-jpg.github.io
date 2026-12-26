// =====================================================================
// Chat heads (web 1.8.0, ME-PAGE-PLAN.md) — like Messenger: when a message comes in a chat you are not
// looking at, that person's (or group's) round picture pops up at the edge of the screen with the
// message for a moment, then stays there with the number of new messages. Tap it: the chat opens.
// Drag it to ✕: it goes away. Drag it elsewhere: the heads move to that side. Settings → Chat heads
// turns it off. This works while the app is open (every phone); with the app closed, over other apps,
// the Android app (APK 1.4.0) shows them itself — tellApk() switches that on or off.
// =====================================================================
import { state } from "./db.js";
import { $, el, avatar, personOf, photoUrlOk } from "./ui.js";
import { t } from "./i18n.js";
import { getConversation, chatName, onChatsChange } from "./chats.js";
import { isGroup, groupAvatar } from "./groups.js";
import { clearChatNotification, isNativeApp } from "./push.js";

const MAX_HEADS = 4;
const BALLOON_MS = 4000;      // the message next to a new head stays this long
const DRAG_PX = 8;            // moved further than this: a drag, not a tap
const CLOSE_PX = 76;          // let go this close to ✕: the head is closed
const HEAD_PX = 58;

/** Settings → Chat heads (on unless turned off). */
export const chatHeadsOn = () => localStorage.getItem("chatHeads") !== "off";

export function setChatHeads(on) {
  localStorage.setItem("chatHeads", on ? "on" : "off");
  if (!on) stopChatHeads();
}

// The Android app 1.x (Trusted Web Activity com.zaw.fitasocial) opens the site with this referrer;
// remembered for the session (a reload keeps it), never in the browser.
if (document.referrer.startsWith("android-app://com.zaw.fitasocial")) sessionStorage.setItem("apk", "1");
const isTwa = () => sessionStorage.getItem("apk") === "1";
/** The Android app — 1.x (TWA) or 2.0 (Capacitor, web 1.10.4): chat heads over other apps too. */
export const isApk = () => isTwa() || isNativeApp();

/**
 * Asks the Android app (1.4.0 and later) to show chat heads over other apps — it asks Android for
 * "display over other apps" if needed — or to stop. An older app can't: "on" then opens the download
 * page (to get the new APK), "off" does nothing there. 2.0: the app opens fitachat:// links itself
 * (its ChatHeadsActivity — the chat heads are its only Java, fita-chat-android PLAN.md §8).
 */
export function tellApk(on) {
  if (!on && localStorage.getItem("apkHeads") !== "1") return;   // never switched on in the app
  if (on) localStorage.setItem("apkHeads", "1");
  if (isNativeApp()) {
    location.href = `fitachat://chat-heads?on=${on ? 1 : 0}`;
    return;
  }
  const fallback = on ? new URL("../fita/", location.href).href : location.href;
  location.href = `intent://chat-heads?on=${on ? 1 : 0}#Intent;scheme=fitachat;package=com.zaw.fitasocial;` +
    `S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}

let box = null;               // the column of heads (inside #app)
let closeZone = null;         // ✕ at the bottom while a head is dragged
const heads = new Map();      // conversation id -> { id, node, badge, balloon, timer }, oldest first
const waiting = new Map();    // conversation id -> new messages the chat list doesn't show yet

export function initChatHeads() {
  onChatsChange(flush);
  window.addEventListener("hashchange", onRoute);
  onRoute();
  document.addEventListener("visibilitychange", onVisibility);
  // a file picker or a share sheet hides the app only for a moment: no heads outside for that
  document.addEventListener("click", (e) => {
    if (e.target?.matches?.('input[type="file"]')) pickerUntil = Date.now() + 120000;
  }, true);
  document.addEventListener("systemsheet", () => (pickerUntil = Date.now() + 120000));
  // kept ready: on the way out there is no time to wait for it (see goOutside)
  navigator.serviceWorker?.ready?.then((reg) => (registration = reg)).catch(() => {});
  takeBack();   // (outside heads left from the last time the app was open)
}

// ---------------------------------------------------------------------
// Leaving the app (web 1.9.1): the heads go on outside, over other apps — like Messenger.
// Inside the app a head is part of the page, so it went away with the app (Home button). The
// Android app (APK 1.4.0) draws a head over other apps for each chat notification it shows; so on
// the way out every head showing becomes a quiet notification (no sound: it popped up already), and
// when the app is back those notifications go again (the heads inside are still there).
// ---------------------------------------------------------------------
const OUTSIDE = "chatHeadsOutside";
let pickerUntil = 0;
let registration = null;      // the service worker (shows the notifications)

function onVisibility() {
  if (document.visibilityState === "hidden") {
    // (1.x: through Chrome's notifications; 2.0 shows heads for messages that come while it is away)
    if (isTwa() && chatHeadsOn() && heads.size && Date.now() > pickerUntil) goOutside();
  } else {
    pickerUntil = 0;
    takeBack();
  }
}

/**
 * At once, while the page is still running: a phone may stop a hidden page within moments (Xiaomi:
 * "idle" after 3 s), so nothing here waits (1.9.1 waited 1.2 s first — on a real phone that wait often
 * never ended). Every notification is asked for straight away.
 */
function goOutside() {
  if (!heads.size || !registration) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const outside = [];
  for (const id of heads.keys()) {
    const c = getConversation(id);
    if (!c) continue;
    outside.push(id);
    registration.showNotification(chatName(c), {
      body: state.me?.notify_preview === false ? t("newMessages").replace(/\s*↓$/, "") : preview(c),
      // (only a photo the app may show — PHOTO-LINK-PLAN.md; another website's link: the app icon)
      icon: [isGroup(c) ? c.photo_url : c.other_avatar_url].find(photoUrlOk) || "icons/icon-192.png",
      badge: "icons/badge-96.png",
      tag: `chat-${id}`,
      renotify: false,
      silent: true,
      timestamp: Date.now(),
      data: { url: `#/chat/${id}`, callId: null },
    }).catch(() => {});
  }
  localStorage.setItem(OUTSIDE, JSON.stringify(outside));
}

/** Back in the app: the heads outside go (their quiet notifications); the ones inside stay. */
async function takeBack() {
  let ids = [];
  try {
    ids = JSON.parse(localStorage.getItem(OUTSIDE) || "[]");
  } catch {
    // unreadable: nothing to take back
  }
  if (!Array.isArray(ids) || !ids.length) return;
  localStorage.removeItem(OUTSIDE);
  const reg = registration || await navigator.serviceWorker?.getRegistration?.().catch(() => null);
  for (const id of ids) {
    (await reg?.getNotifications({ tag: `chat-${id}` }).catch(() => null))?.forEach((n) => n.close());
  }
}

/** A new message from someone else in a chat that is not open (app.js). Shown once the chat list has it. */
export function chatHeadMessage(row) {
  if (!chatHeadsOn() || !state.me || !row?.conversation_id || row.kind === "call" || row.kind === "system") return;
  waiting.set(row.conversation_id, (waiting.get(row.conversation_id) || 0) + 1);
}

/** Logged out / turned off: every head goes. */
export function stopChatHeads() {
  waiting.clear();
  for (const id of [...heads.keys()]) removeHead(id);
}

const openChatId = () => location.hash.match(/^#\/chat\/([0-9a-f-]{36})/i)?.[1] || null;

function onRoute() {
  const id = openChatId();
  if (!id) return;
  removeHead(id);
  // its notifications on the phone are old news now (the Android app takes its chat head away too)
  clearChatNotification(id);   // (Fita chat 2.0: the app's own notifications)
  navigator.serviceWorker?.getRegistration?.()
    .then((reg) => reg?.getNotifications({ tag: `chat-${id}` }))
    .then((list) => list?.forEach((n) => n.close()))
    .catch(() => {});
}

function flush() {
  if (!state.me) return;
  for (const [id, count] of waiting) {
    waiting.delete(id);
    const c = getConversation(id);
    if (!c || c.muted || c.hidden || openChatId() === id) continue;
    show(c, count);
  }
  // read meanwhile (here, or on another phone): its head goes
  for (const id of [...heads.keys()]) {
    const c = getConversation(id);
    if (!c || !Number(c.unread || 0)) removeHead(id);
  }
}

function ensureBox() {
  if (box?.isConnected) return;
  box = el("div", { class: "chatheads right", id: "chatheads" });
  closeZone = el("div", { class: "ch-close", "aria-hidden": "true", hidden: true }, "✕");
  ($("#app") || document.body).append(box, closeZone);
}

function show(c, count) {
  ensureBox();
  let h = heads.get(c.id);
  if (h) {
    heads.delete(c.id);   // the newest goes last in the map, first in the column
  } else {
    if (heads.size >= MAX_HEADS) removeHead(heads.keys().next().value);   // the oldest makes room
    const picture = isGroup(c) ? groupAvatar(c, "head") : avatar(personOf(c, "other_"), "head");
    const badge = el("b", { class: "ch-badge", "aria-hidden": "true" });
    h = { id: c.id, node: el("button", { class: "chathead", type: "button", "data-chat": c.id }, picture, badge), badge, balloon: null, timer: 0 };
    wire(h);
  }
  heads.set(c.id, h);
  const n = Math.max(Number(c.unread || 0), count);
  h.badge.textContent = n > 99 ? "99+" : String(n);
  h.node.setAttribute("aria-label", t("chatHeadOpen", { name: chatName(c) }));
  box.prepend(h.node);
  say(h, c);
  h.node.classList.remove("pop");
  void h.node.offsetWidth;   // (restart the pop animation)
  h.node.classList.add("pop");
}

/** The message next to the head for a moment. */
function say(h, c) {
  clearTimeout(h.timer);
  h.balloon?.remove();
  h.balloon = el("span", { class: "ch-balloon" }, el("b", {}, chatName(c)), el("span", {}, preview(c)));
  h.node.append(h.balloon);
  h.timer = setTimeout(() => {
    h.balloon?.remove();
    h.balloon = null;
  }, BALLOON_MS);
}

function preview(c) {
  const who = isGroup(c) && c.last_sender_name ? `${c.last_sender_name.split(" ")[0]}: ` : "";
  switch (c.last_message_kind) {
    case "image": return `${who}📷 ${t("photo")}`;
    case "video": return `${who}🎬 ${t("video")}`;
    case "voice": return `${who}🎤 ${t("voiceMessage")}`;
    default: return who + (c.last_message_preview || "");
  }
}

function removeHead(id) {
  const h = heads.get(id);
  if (!h) return;
  clearTimeout(h.timer);
  h.node.remove();
  heads.delete(id);
}

function openHead(id) {
  removeHead(id);
  location.hash = `#/chat/${id}`;
}

// --- tap / drag ---

function wire(h) {
  let wasDrag = false;
  h.node.addEventListener("pointerdown", (down) => {
    if (down.button > 0) return;
    const pointer = down.pointerId;
    let dragging = false;
    wasDrag = false;
    // followed on the whole window: the head moves under the finger (and out of its column), so the
    // finger may be over something else for a moment
    const move = (e) => {
      if (e.pointerId !== pointer) return;
      if (!dragging && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < DRAG_PX) return;
      if (!dragging) {
        dragging = true;
        beginDrag(h);
      }
      e.preventDefault();
      dragTo(h, e.clientX, e.clientY);
    };
    const up = (e) => {
      if (e.pointerId !== pointer) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!dragging) return;
      wasDrag = true;
      endDrag(h, e.clientX, e.clientY);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
  h.node.addEventListener("click", (e) => {
    e.preventDefault();
    if (wasDrag) {
      wasDrag = false;
      return;
    }
    openHead(h.id);
  });
}

const appRect = () => ($("#app") || document.body).getBoundingClientRect();

function beginDrag(h) {
  clearTimeout(h.timer);
  h.balloon?.remove();
  h.balloon = null;
  const r = h.node.getBoundingClientRect();
  const a = appRect();
  h.node.classList.add("dragging");
  h.node.style.left = `${r.left - a.left}px`;
  h.node.style.top = `${r.top - a.top}px`;
  ($("#app") || document.body).append(h.node);   // out of the column while it moves
  closeZone.hidden = false;
}

function nearClose(x, y) {
  const z = closeZone.getBoundingClientRect();
  return Math.hypot(x - (z.left + z.width / 2), y - (z.top + z.height / 2)) < CLOSE_PX;
}

function dragTo(h, x, y) {
  const a = appRect();
  h.node.style.left = `${x - a.left - HEAD_PX / 2}px`;
  h.node.style.top = `${y - a.top - HEAD_PX / 2}px`;
  closeZone.classList.toggle("near", nearClose(x, y));
}

function endDrag(h, x, y) {
  const close = nearClose(x, y);
  closeZone.hidden = true;
  closeZone.classList.remove("near");
  h.node.classList.remove("dragging");
  h.node.style.left = "";
  h.node.style.top = "";
  if (!heads.has(h.id)) {   // (its chat was read meanwhile: already gone)
    h.node.remove();
    return;
  }
  if (close) {
    removeHead(h.id);
    return;
  }
  // let go somewhere else: all heads move to that side, at that height
  const a = appRect();
  box.classList.toggle("left", x - a.left < a.width / 2);
  box.classList.toggle("right", x - a.left >= a.width / 2);
  box.style.top = `${Math.round(Math.min(Math.max(y - a.top - HEAD_PX / 2, 64), a.height - 220))}px`;
  box.prepend(h.node);
}
