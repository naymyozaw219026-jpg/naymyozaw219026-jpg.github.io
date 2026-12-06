// QR codes (web 1.9.0, ME-PAGE-B-PLAN.md 3.1): "my QR code" and reading someone else's.
//   #/qr       my code: a link with my Chat ID (nothing private), drawn here on the phone — no
//              internet, no outside service. Share it, or save it as a picture.
//   #/qr/scan  the camera (or a picture from the gallery). The phone's own QR reader where there is
//              one (Android); elsewhere (iPhone, computers) jsQR, downloaded only then.
// A Fita link found → that person's page (#/id/<Chat ID>, js/contacts.js). Anything else: shown first.
import qrcode from "../vendor/qrcode.js";
import { state } from "./db.js";
import { CONFIG } from "./config.js";
import { $, el, icon, avatar, toast, alertDialog, confirmDialog, shareText, formatChatId } from "./ui.js";
import { t } from "./i18n.js";

const SCAN_EVERY_MS = 280;
const LOGO_SHARE = 0.2;       // the logo covers about this part of the code's width (level H allows ~30% loss)
let tab = "";
let stream = null;
let scanTimer = 0;
let reading = false;          // a picture is being read now
let readFrame = null;         // the reader (made once)

export function initQr() {
  $("#btn-qr").addEventListener("click", () => (location.hash = "#/qr"));
  window.addEventListener("hashchange", () => {
    if (!location.hash.startsWith("#/qr/scan")) stopCamera();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") stopCamera();
    else if (tab === "scan" && !$("#screen-qr").hidden) startScan();
  });
}

// ---------------------------------------------------------------------
// The link and the code
// ---------------------------------------------------------------------

/** The address in my QR code: Fita chat opened at my page. */
export function chatIdLink(chatId) {
  return new URL(`#/id/${chatId}`, new URL("./", location.href.split("#")[0])).href;
}

/** The Chat ID in a scanned text: one of our links (…/#/id/<9 digits>) or just the 9 digits; else null. */
export function chatIdFromText(text) {
  const s = String(text || "").trim();
  if (/^[\d\s-]+$/.test(s)) {
    const digits = s.replace(/\D/g, "");
    return /^[1-9]\d{8}$/.test(digits) ? digits : null;
  }
  const match = s.match(/#\/id\/([1-9]\d{8})(?![0-9])/);
  if (!match) return null;
  try {
    const url = new URL(s);
    const ours = url.origin === location.origin || url.hostname === new URL(CONFIG.DOWNLOAD_URL).hostname;
    return ours && /^https?:$/.test(url.protocol) ? match[1] : null;
  } catch {
    return null;
  }
}

/** The dark squares of a QR code for text: { size, dark(x, y) }. Level H, so a logo can sit in the middle. */
export function qrMatrix(text) {
  const qr = qrcode(0, "H");
  qr.addData(text, "Byte");
  qr.make();
  const size = qr.getModuleCount();
  const hole = Math.ceil(size * LOGO_SHARE) | 1;   // an odd number of squares, centred
  const from = (size - hole) / 2;
  const inHole = (x, y) => x >= from && x < from + hole && y >= from && y < from + hole;
  return { size, hole: { from, size: hole }, dark: (x, y) => qr.isDark(y, x) && !inHole(x, y) };
}

/** My code as an <svg> (white box, quiet border) with the Fita logo in the middle. */
function qrSvg(text) {
  const m = qrMatrix(text);
  const quiet = 3;
  let path = "";
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) if (m.dark(x, y)) path += `M${x} ${y}h1v1h-1z`;
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `${-quiet} ${-quiet} ${m.size + quiet * 2} ${m.size + quiet * 2}`);
  svg.setAttribute("class", "qr-code");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", t("qrMyCode"));
  const box = document.createElementNS(ns, "rect");
  Object.entries({ x: -quiet, y: -quiet, width: m.size + quiet * 2, height: m.size + quiet * 2, rx: 2, fill: "#fff" })
    .forEach(([k, v]) => box.setAttribute(k, v));
  const dots = document.createElementNS(ns, "path");
  dots.setAttribute("d", path);
  dots.setAttribute("fill", "#0f1b2d");
  const logo = document.createElementNS(ns, "image");
  const pad = 0.6;
  Object.entries({ href: "icons/icon-192.png", x: m.hole.from + pad, y: m.hole.from + pad, width: m.hole.size - pad * 2, height: m.hole.size - pad * 2 })
    .forEach(([k, v]) => logo.setAttribute(k, v));
  svg.append(box, dots, logo);
  return svg;
}

// ---------------------------------------------------------------------
// The page (#/qr, #/qr/scan)
// ---------------------------------------------------------------------

export function showQr(which) {
  tab = which === "scan" ? "scan" : "mine";
  const page = $("#qr-page");
  const tabButton = (name, label) => el("button", {
    type: "button",
    class: tab === name ? "on" : "",
    "aria-pressed": tab === name ? "true" : "false",
    "data-tab": name,
    onclick: () => tab !== name && location.replace(name === "scan" ? "#/qr/scan" : "#/qr"),
  }, label);
  page.replaceChildren(
    el("div", { class: "qr-tabs", role: "group" }, tabButton("mine", t("qrMine")), tabButton("scan", t("qrScan"))),
    tab === "mine" ? myCode() : scanView(),
  );
  if (tab === "scan") startScan();
  else stopCamera();
}

function myCode() {
  const me = state.me;
  if (!me?.chat_id) return el("p", { class: "hint center" }, t("qrNoChatId"));
  return el("div", { class: "qr-card" },
    el("div", { class: "qr-who" },
      avatar({ id: me.id, name: me.display_name, url: me.avatar_url }),
      el("div", {}, el("b", {}, me.display_name), el("small", {}, `@${me.username} · ${t("chatId")}: ${formatChatId(me.chat_id)}`))),
    el("div", { class: "qr-box" }, qrSvg(chatIdLink(me.chat_id))),
    el("p", { class: "qr-note" }, t("qrMyNote")),
    el("div", { class: "qr-buttons" },
      el("button", { class: "btn", type: "button", "data-action": "share", onclick: shareMyCode }, icon("share"), t("qrShare")),
      el("button", { class: "btn", type: "button", "data-action": "save", onclick: saveMyCode }, icon("download"), t("qrSave"))),
    el("p", { class: "qr-offline" }, t("qrDrawnHere")));
}

function shareMyCode() {
  const me = state.me;
  shareText(t("qrShareText", { app: t("appName"), id: formatChatId(me.chat_id), link: chatIdLink(me.chat_id) }));
}

/** My code as a picture: name, the code with the logo, Chat ID — saved to the phone (Downloads). */
async function saveMyCode() {
  const me = state.me;
  const m = qrMatrix(chatIdLink(me.chat_id));
  const W = 900, H = 1180, cell = Math.floor(660 / (m.size + 6)), side = cell * (m.size + 6);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d");
  const font = (px, weight = 600) => `${weight} ${px}px "Inter", "Noto Sans Myanmar", "Myanmar Text", system-ui, sans-serif`;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, W, H);
  g.fillStyle = "#2f7cf6";
  g.fillRect(0, 0, W, 14);
  g.textAlign = "center";
  g.fillStyle = "#0f1b2d";
  g.font = font(52, 700);
  g.fillText(me.display_name, W / 2, 130, W - 80);
  g.fillStyle = "#64748b";
  g.font = font(34, 500);
  g.fillText(`@${me.username}`, W / 2, 185, W - 80);
  const left = (W - side) / 2, top = 230;
  g.fillStyle = "#0f1b2d";
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) if (m.dark(x, y)) g.fillRect(left + (x + 3) * cell, top + (y + 3) * cell, cell, cell);
  }
  const logo = await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = "icons/icon-192.png";
  });
  if (logo) {
    const at = (v) => v + (m.hole.from + 3) * cell + cell * 0.6;
    const s = (m.hole.size - 1.2) * cell;
    g.drawImage(logo, at(left), at(top), s, s);
  }
  g.fillStyle = "#0f1b2d";
  g.font = font(46, 700);
  g.fillText(`${t("chatId")}: ${formatChatId(me.chat_id)}`, W / 2, top + side + 80);
  g.fillStyle = "#64748b";
  g.font = font(30, 500);
  g.fillText(t("appName"), W / 2, H - 60);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return toast(t("errGeneric", { msg: "image" }));
  const a = el("a", { href: URL.createObjectURL(blob), download: `fita-chat-qr-${me.chat_id}.png` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  toast(t("qrSaved"));
}

function scanView() {
  const file = el("input", { type: "file", accept: "image/*", hidden: true, onchange: () => readPicture(file) });
  return el("div", { class: "qr-scan" },
    el("div", { class: "qr-camera" },
      el("video", { id: "qr-video", playsinline: true, muted: true, autoplay: true }),
      el("div", { class: "qr-frame" }, el("i", { class: "c1" }), el("i", { class: "c2" }), el("i", { class: "c3" }), el("i", { class: "c4" }), el("b", { class: "qr-line" })),
      el("p", { class: "qr-aim", id: "qr-status" }, t("qrAim"))),
    el("button", { class: "btn", type: "button", "data-action": "picture", onclick: () => file.click() }, icon("image"), t("qrFromPicture")),
    file,
    el("p", { class: "qr-offline" }, t("qrScanNote")));
}

function setStatus(text, problem = false) {
  const status = $("#qr-status");
  if (!status) return;
  status.textContent = text;
  status.classList.toggle("problem", problem);
}

// ---------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------

/** A function that finds a QR code's text in a picture (video, image, bitmap) — or null. */
async function reader() {
  if (readFrame) return readFrame;
  if ("BarcodeDetector" in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes("qr_code")) {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        readFrame = async (source) => (await detector.detect(source))[0]?.rawValue || null;
        return readFrame;
      }
    } catch {
      // no reader of its own after all: jsQR below
    }
  }
  if (!window.jsQR) await import("../vendor/jsQR.js");   // (sets window.jsQR)
  const canvas = document.createElement("canvas");
  const g = canvas.getContext("2d", { willReadFrequently: true });
  readFrame = async (source) => {
    const w = source.videoWidth || source.naturalWidth || source.width;
    const h = source.videoHeight || source.naturalHeight || source.height;
    if (!w || !h) return null;
    const scale = Math.min(1, 900 / Math.max(w, h));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    g.drawImage(source, 0, 0, canvas.width, canvas.height);
    const pixels = g.getImageData(0, 0, canvas.width, canvas.height);
    return window.jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: "attemptBoth" })?.data || null;
  };
  return readFrame;
}

async function startScan() {
  stopCamera();
  const video = $("#qr-video");
  if (!video) return;
  if (!navigator.mediaDevices?.getUserMedia) return setStatus(t("qrNoCamera"), true);
  try {
    const read = await reader();
    const camera = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    if (tab !== "scan" || !$("#qr-video") || document.visibilityState !== "visible") {   // left meanwhile
      camera.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = camera;
    video.muted = true;   // (the camera has no sound; a muted video may always play by itself)
    video.srcObject = camera;
    video.play().catch(() => {});   // not awaited: reading starts anyway, as soon as there is a picture
    setStatus(t("qrAim"));
    const look = async () => {
      if (!stream) return;
      if (video.readyState >= 2 && !reading) {
        reading = true;
        try {
          const text = await read(video);
          if (text) return found(text);
        } catch {
          // a frame that could not be read: the next one
        } finally {
          reading = false;
        }
      }
      scanTimer = setTimeout(look, SCAN_EVERY_MS);
    };
    look();
  } catch (error) {
    const blocked = error?.name === "NotAllowedError" || error?.name === "SecurityError";
    setStatus(blocked ? t("qrCameraBlocked") : t("qrNoCamera"), true);
  }
}

export function stopCamera() {
  clearTimeout(scanTimer);
  scanTimer = 0;
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
  const video = $("#qr-video");
  if (video) video.srcObject = null;
}

async function readPicture(input) {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const read = await reader();
    const bitmap = await createImageBitmap(file);
    const text = await read(bitmap);
    bitmap.close?.();
    if (text) found(text);
    else toast(t("qrNoneInPicture"), 4000);
  } catch {
    toast(t("qrNoneInPicture"), 4000);
  }
}

/** A code was read: a Fita person → their page; anything else is shown before anything happens. */
async function found(text) {
  stopCamera();
  navigator.vibrate?.(60);
  const chatId = chatIdFromText(text);
  if (chatId) {
    location.replace(`#/id/${chatId}`);
    return;
  }
  const shown = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  const isLink = /^https?:\/\/\S+$/i.test(text.trim());
  if (isLink) {
    const open = await confirmDialog({ title: t("qrNotFita"), text: shown, ok: t("qrOpenLink") });
    if (open) window.open(text.trim(), "_blank", "noopener");
  } else {
    await alertDialog({
      title: t("qrNotFita"),
      text: shown,
      extra: el("button", { class: "btn", type: "button", onclick: () => navigator.clipboard?.writeText(text).then(() => toast(t("copied")), () => {}) }, icon("copy"), t("copy")),
    });
  }
  if (tab === "scan" && !$("#screen-qr").hidden) startScan();
}
