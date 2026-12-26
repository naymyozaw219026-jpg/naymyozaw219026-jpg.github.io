// Small helpers used by every screen: elements, icons, avatars, dialogs, menus, toasts, dates.
import { getLang, t } from "./i18n.js";
import { apiUrl } from "./db.js";
import { CONFIG } from "./config.js";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/**
 * el("div", { class: "x", onclick: fn }, "text", childNode)
 * Text is always inserted as text (never as HTML), so messages cannot inject code.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** <svg class="i"><use href="#i-name"></svg> */
export function icon(name, cls = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", `i ${cls}`.trim());
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function setIcon(button, name) {
  button.querySelector("use")?.setAttribute("href", `#i-${name}`);
}

export function showScreen(name) {
  $$(".screen").forEach((s) => (s.hidden = s.id !== `screen-${name}`));
}

// --- toast ---

let toastTimer;
export function toast(message, ms = 3200) {
  const box = $("#toast");
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), ms);
}

/** Turns a Supabase / network error into a sentence for the user. */
/** true when a request failed because the internet (or the server) could not be reached */
export function isNetworkError(error) {
  if (!error) return false;
  const message = error.message || error.error_description || String(error);
  // (web 1.10.11: AbortError = a read that got no answer in time — js/db.js timedFetch)
  return error.name === "TypeError" || error.name === "AbortError" ||
    /failed to fetch|networkerror|network request|load failed|fetch failed|aborterror|aborted/i.test(message);
}

export function errorText(error) {
  if (!error) return "";
  const message = error.message || error.error_description || String(error);
  if (isNetworkError(error)) return t("errNetwork");
  if (/JWT|token.*expired|not signed in/i.test(message)) return t("errSession");
  return t("errGeneric", { msg: message });
}

// --- avatars: photo, or initials on a colour picked from the user id ---

const AVATAR_GRADIENTS = [
  ["#7b5cff", "#4f46e5"], ["#3b82f6", "#1d4ed8"], ["#ec4899", "#be185d"], ["#f97316", "#c2410c"],
  ["#14b8a6", "#0f766e"], ["#8b5cf6", "#6d28d9"], ["#06b6d4", "#0e7490"], ["#22c55e", "#15803d"],
];

/**
 * true for a profile / group photo link the app may show (2026-12-26, PHOTO-LINK-PLAN.md): this project's own
 * avatars (directly or through the bridge) or a Google photo. Another website's link is never fetched (it would
 * tell that server who looks at the person); the database refuses such links too (schema.sql section 27).
 */
const GOOGLE_PHOTO = /^https:\/\/lh\d{1,2}\.googleusercontent\.com\/[A-Za-z0-9/_=.~%-]+$/;
const AVATAR_FILE = /^\/storage\/v1\/object\/public\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._-]+$/;
export function photoUrlOk(url) {
  if (typeof url !== "string" || !url || url.length > 1000) return false;
  if (GOOGLE_PHOTO.test(url)) return true;
  return [CONFIG.SUPABASE_URL, CONFIG.BRIDGE_URL].some((base) => base && url.startsWith(`${base}/`) && AVATAR_FILE.test(url.slice(base.length)));
}

/** avatar({ id, name, url }, "sm" | "" | "lg" | "xl", online) */
export function avatar(person, size = "", online = false) {
  const name = person?.name || "?";
  let hash = 0;
  for (const ch of person?.id || name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const [c1, c2] = AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
  const box = el("div", {
    class: `avatar ${size} ${online ? "online" : ""}`.trim(),
    style: { background: `linear-gradient(135deg, ${c1}, ${c2})` },
  });
  const initials = [...name.trim()][0]?.toUpperCase() || "?";
  if (photoUrlOk(person?.url)) {
    const img = el("img", { src: apiUrl(person.url), alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => img.replaceWith(document.createTextNode(initials)));
    box.append(img);
  } else {
    box.append(initials);
  }
  return box;
}

/** A Chat ID as people read it out: "482913756" -> "482 913 756" (web 1.8.0). */
export const formatChatId = (id) => String(id || "").replace(/^(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3");

/** The shape avatar() wants, from a profile row or a my_conversations() row. */
export function personOf(row, prefix = "") {
  return {
    id: row[`${prefix}id`],
    name: row[`${prefix}display_name`],
    url: row[`${prefix}avatar_url`],
  };
}

// --- the phone's Back button closes overlays (dialog, menu, photo viewer) first ---
//
// Opening an overlay adds a history entry for the same address; Back removes it and closes
// the overlay instead of leaving the page. Closing it with a button removes that entry again.

// A call can keep going while the app is used (minimized): pages then open on top of its entry.
// So each overlay remembers its place in the history (Navigation API, where the browser has it)
// and Back closes only the overlays whose entry it left.

const overlayStack = [];   // { close, at } newest last; at = history position, or null if unknown
let ignorePops = 0;
let popWaiters = [];
const historyPosition = () => window.navigation?.currentEntry?.index ?? null;

function findOverlay(close) {
  for (let i = overlayStack.length - 1; i >= 0; i--) if (overlayStack[i].close === close) return i;
  return -1;
}

/** Is a dialog, menu or photo viewer open right now? */
export function overlayOpen() {
  return overlayStack.length > 0;
}

export function trackOverlay(close) {
  history.pushState({ overlay: true }, "");
  overlayStack.push({ close, at: historyPosition() });
}

/** Call when the overlay was closed by the app (not by Back). Resolves once history is tidy. */
export function untrackOverlay(close) {
  const index = findOverlay(close);
  if (index === -1) return Promise.resolve();
  const [entry] = overlayStack.splice(index, 1);
  // pages were opened on top of its entry since: going back now would leave the page shown,
  // so the (harmless) entry stays where it is
  if (entry.at != null && historyPosition() !== entry.at) return Promise.resolve();
  ignorePops++;
  return new Promise((resolve) => {
    popWaiters.push(resolve);
    history.back();
  });
}

/** The overlay comes back on top: if pages were opened over its entry, it gets a new one here. */
export function retrackOverlay(close) {
  const index = findOverlay(close);
  if (index === -1) return trackOverlay(close);
  const at = overlayStack[index].at;
  if (at == null || at === historyPosition()) return;
  overlayStack.splice(index, 1);
  trackOverlay(close);
}

window.addEventListener("popstate", () => {
  if (ignorePops > 0) {
    ignorePops--;
    const waiters = popWaiters;
    popWaiters = [];
    waiters.forEach((resolve) => resolve());
    return;
  }
  if (historyPosition() == null) {
    overlayStack.pop()?.close(true);
    return;
  }
  // close every overlay whose history entry Back just left (newest first; a close may add a new
  // entry — the call keeps its place — so the position is read again each time)
  while (overlayStack.length && overlayStack[overlayStack.length - 1].at > historyPosition()) overlayStack.pop().close(true);
});

/** The start screen (logo) fades out: the app is there (or a call answered on the app's own screen). */
export function hideSplash() {
  const splash = $("#splash");
  if (!splash || splash.classList.contains("hide")) return;
  splash.classList.add("hide");
  setTimeout(() => splash.remove(), 400);
}

/**
 * Back to normal size if the page got zoomed anyway: a zoomed page pushed the call buttons off the
 * screen (test call 2026-11-29). Android never zooms the page (maximum-scale=1 in index.html), but
 * iPhones ignore that; briefly limiting the zoom to 1 makes Safari zoom out, then it is allowed again.
 */
export function resetZoom() {
  const vv = window.visualViewport;
  const meta = document.querySelector('meta[name="viewport"]');
  if (!vv || !meta || vv.scale <= 1.01) return;
  const original = meta.getAttribute("content");
  if (/maximum-scale/.test(original)) return;
  meta.setAttribute("content", `${original}, maximum-scale=1`);
  setTimeout(() => meta.setAttribute("content", original), 400);
}

// --- dialogs (instead of the browser's plain confirm/prompt) ---

let dialogResolve = null;

function openDialog(content, onOpen) {
  const backdrop = $("#dialog");
  const box = backdrop.firstElementChild;
  box.replaceChildren(...content.filter(Boolean));
  backdrop.hidden = false;
  trackOverlay(onDialogBack);
  onOpen?.(box);
  return new Promise((resolve) => (dialogResolve = resolve));
}

function onDialogBack() {
  $("#dialog").hidden = true;
  const resolve = dialogResolve;
  dialogResolve = null;
  resolve?.(null);
}

async function closeDialog(value) {
  if ($("#dialog").hidden) return;
  $("#dialog").hidden = true;
  const resolve = dialogResolve;
  dialogResolve = null;
  await untrackOverlay(onDialogBack);
  resolve?.(value);
}

export function isDialogOpen() {
  return !$("#dialog").hidden || !$("#sheet").hidden;
}

/** await confirmDialog({ title, text, ok, danger, extra }) -> true / false (extra: e.g. a list to pick from) */
export function confirmDialog({ title, text = "", ok = t("ok"), cancel = t("cancel"), danger = false, extra = null }) {
  return openDialog([
    el("h2", {}, title),
    text ? el("p", { class: "dialog-text" }, text) : null,
    extra,
    el("div", { class: "dialog-buttons" },
      el("button", { class: "btn", type: "button", onclick: () => closeDialog(false) }, cancel),
      el("button", { class: `btn ${danger ? "danger-fill" : "primary"}`, type: "button", onclick: () => closeDialog(true) }, ok)),
  ], (box) => box.querySelector(".btn.primary, .btn.danger-fill")?.focus());
}

/** await alertDialog({ title, text }) */
export function alertDialog({ title, text = "", ok = t("ok"), extra = null }) {
  return openDialog([
    el("h2", {}, title),
    text ? el("p", { class: "dialog-text" }, text) : null,
    extra,
    el("div", { class: "dialog-buttons" },
      el("button", { class: "btn primary", type: "button", onclick: () => closeDialog(true) }, ok)),
  ]);
}

/** await promptDialog({ title, label, value, type }) -> text, or null when cancelled */
/**
 * mustType (web 1.10.2): a word that must be typed first (e.g. "DELETE", any case) — the red button
 * stays off until then. Without it: a normal question with Save.
 */
export function promptDialog({ title, text = "", label = "", value = "", type = "text", ok = t("save"), maxlength = 200, mustType = "" }) {
  const input = el("input", { type, value, maxlength, autocomplete: type === "password" ? "new-password" : "off",
    autocapitalize: mustType ? "characters" : null, spellcheck: mustType ? "false" : null });
  const matches = () => !mustType || input.value.trim().toUpperCase() === mustType.toUpperCase();
  const submit = el("button", { class: mustType ? "btn danger-fill" : "btn primary", type: "submit" }, ok);
  submit.disabled = !matches();
  input.addEventListener("input", () => (submit.disabled = !matches()));
  const form = el("form", {
    onsubmit: (e) => {
      e.preventDefault();
      if (matches()) closeDialog(input.value);
    },
  },
  el("h2", {}, title),
  text ? el("p", { class: "dialog-text" }, text) : null,
  el("label", { class: "field" }, label ? el("span", {}, label) : null, input),
  el("div", { class: "dialog-buttons" },
    el("button", { class: "btn", type: "button", onclick: () => closeDialog(null) }, t("cancel")),
    submit));
  return openDialog([form], () => setTimeout(() => input.focus(), 50));
}

$("#dialog")?.addEventListener("click", (e) => {
  if (e.target.id === "dialog") closeDialog(null);
});

// --- bottom sheet (menus) ---

/** openSheet({ title, items: [{ icon, label, danger, onClick }] }) */
export function openSheet({ title = "", items, top = null }) {
  const backdrop = $("#sheet");
  const sheet = backdrop.firstElementChild;
  sheet.replaceChildren(...[
    title ? el("div", { class: "sheet-title" }, title) : null,
    top,   // e.g. the reaction emoji above a message's menu
    ...items.filter(Boolean).map((item) =>
      el("button", {
        class: `sheet-item ${item.danger ? "danger" : ""}`,
        type: "button",
        role: "menuitem",
        onclick: async () => {
          await closeSheet();   // history settles first, so the action may change page
          item.onClick();
        },
      }, item.icon ? icon(item.icon) : null, item.label)),
  ].filter(Boolean));
  backdrop.hidden = false;
  trackOverlay(onSheetBack);
}

function onSheetBack() {
  $("#sheet").hidden = true;
}

export async function closeSheet() {
  if ($("#sheet").hidden) return;
  $("#sheet").hidden = true;
  await untrackOverlay(onSheetBack);
}

$("#sheet")?.addEventListener("click", (e) => {
  if (e.target.id === "sheet") closeSheet();
});

// --- password "eye" buttons ---

export function initPasswordEyes(root = document) {
  $$(".eye", root).forEach((button) => {
    button.addEventListener("click", () => {
      const input = button.parentElement.querySelector("input");
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      setIcon(button, show ? "eye" : "eye-off");
      button.setAttribute("aria-label", t(show ? "hidePassword" : "showPassword"));
    });
  });
}

// --- dates, times, sizes ---

const sameDay = (a, b) => a.toDateString() === b.toDateString();
export const sameCalendarDay = sameDay;

// web 1.11.0: Korean ("12월 25일", "오후 3:30") and Thai ("25 ธ.ค.", years in the Buddhist era as Thai phones show them);
// web 1.12.0: Vietnamese, Lao, Chinese (Simplified as in China, Traditional as in Taiwan)
const LOCALES = { my: "my-MM", en: "en-US", ko: "ko-KR", th: "th-TH", vi: "vi-VN", lo: "lo-LA", "zh-Hans": "zh-CN", "zh-Hant": "zh-TW" };
function locale() {
  return LOCALES[getLang()] || "en-US";
}

// Web 1.12.0: Chrome has no Lao date words (it would write "May 3, 3:30 PM") — Lao dates are written here, as
// full ICU writes them: "3 ພຶດສະພາ 2025", "3 ພ.ພ.", "ເສົາ", "15:30". (Only when the browser can't do it itself.)
const LAO = {
  months: ["ມັງກອນ", "ກຸມພາ", "ມີນາ", "ເມສາ", "ພຶດສະພາ", "ມິຖຸນາ", "ກໍລະກົດ", "ສິງຫາ", "ກັນຍາ", "ຕຸລາ", "ພະຈິກ", "ທັນວາ"],
  short: ["ມ.ກ.", "ກ.ພ.", "ມ.ນ.", "ມ.ສ.", "ພ.ພ.", "ມິ.ຖ.", "ກ.ລ.", "ສ.ຫ.", "ກ.ຍ.", "ຕ.ລ.", "ພ.ຈ.", "ທ.ວ."],
  days: ["ອາທິດ", "ຈັນ", "ອັງຄານ", "ພຸດ", "ພະຫັດ", "ສຸກ", "ເສົາ"],
};
let laoKnown = null;

/** Intl.DateTimeFormat for the app's language (Lao written by hand where the browser has no Lao). */
function dateFormat(options) {
  if (getLang() === "lo") {
    if (laoKnown === null) laoKnown = Intl.DateTimeFormat.supportedLocalesOf(["lo-LA"]).length > 0;
    if (!laoKnown) return { format: (date) => laoDate(date, options) };
  }
  return new Intl.DateTimeFormat(locale(), options);
}

function laoDate(date, { hour, weekday, month, year }) {
  if (hour) return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (weekday) return LAO.days[date.getDay()];
  return [date.getDate(), (month === "short" ? LAO.short : LAO.months)[date.getMonth()], year ? date.getFullYear() : ""].filter(Boolean).join(" ");
}

export function formatTime(date) {
  return dateFormat({ hour: "numeric", minute: "2-digit" }).format(date);
}

/** "Today", "Yesterday", or a date — separators between days in a chat. */
export function formatDay(date) {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, now)) return t("today");
  if (sameDay(date, yesterday)) return t("yesterday");
  return dateFormat({
    day: "numeric", month: "long", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  }).format(date);
}

/** Lists: time for today, "Yesterday", weekday this week, otherwise a short date. */
export function formatListTime(date) {
  const now = new Date();
  if (sameDay(date, now)) return formatTime(date);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return t("yesterday");
  if (now - date < 6 * 24 * 3600 * 1000) return dateFormat({ weekday: "short" }).format(date);
  return dateFormat({ day: "numeric", month: "short" }).format(date);
}

/** 83 -> "1:23", 3723 -> "1:02:03" */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** "last seen just now / 5 min ago / today at 10:30 / yesterday / 3 May" */
export function lastSeenText(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date) / 60000);
  if (minutes < 2) return t("lastSeenJustNow");
  if (minutes < 60) return t("lastSeenMinutes", { n: minutes });
  if (sameDay(date, new Date())) return t("lastSeenToday", { time: formatTime(date) });
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(date, yesterday)) return t("lastSeenYesterday", { time: formatTime(date) });
  return t("lastSeenDate", { date: dateFormat({ day: "numeric", month: "short" }).format(date) });
}

export function formatBytes(bytes) {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// --- text ---

/** Splits text into text nodes and clickable links (http/https only). */
export function linkify(text) {
  const parts = [];
  const pattern = /https?:\/\/[^\s<]+[^\s<.,;:!?)"'\]]/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(el("a", { href: match[0], target: "_blank", rel: "noopener noreferrer" }, match[0]));
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** true for 1–3 emoji and nothing else (shown big, like a sticker) */
export function isEmojiOnly(text) {
  const trimmed = (text || "").trim();
  if (!trimmed || trimmed.length > 24) return false;
  const withoutEmoji = trimmed.replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Emoji_Component}|‍|️|\s/gu, "");
  if (withoutEmoji.length) return false;
  const count = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed)].filter((s) => s.segment.trim()).length;
  return count >= 1 && count <= 3 && /\p{Extended_Pictographic}/u.test(trimmed);
}

// --- misc ---

/** crypto.randomUUID needs https or localhost; this also works on a plain http test address. */
export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export function setBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = t("pleaseWait");
  } else if (button.dataset.i18n) {
    button.textContent = t(button.dataset.i18n);
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
  }
}

/** Phone "share" sheet, or copy to the clipboard when sharing is not available. */
export async function shareText(text, copiedMessage = t("copied")) {
  if (navigator.share) {
    document.dispatchEvent(new Event("systemsheet"));   // (the app is hidden only for a moment: chatheads.js)
    try {
      await navigator.share({ text });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(copiedMessage);
  } catch {
    toast(text, 6000);
  }
}
