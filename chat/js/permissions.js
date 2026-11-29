// Camera and microphone for calls: is it allowed, ask for it at a calm moment, and how to turn it
// on again when it was blocked. (A phone in Myanmar had both blocked for the app: every call it
// tried to answer ended at once — 2026-11-29. The person only saw "permission refused".)
import { $, alertDialog, toast } from "./ui.js";
import { t } from "./i18n.js";

const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const listeners = new Set();
let watching = false;

/** "granted" | "prompt" | "denied" | "unknown" for camera + microphone together (the worse of the two). */
export async function mediaPermission() {
  if (!navigator.permissions?.query) return "unknown";
  try {
    const [camera, mic] = await Promise.all(["camera", "microphone"].map((name) => navigator.permissions.query({ name })));
    if (!watching) {
      watching = true;
      for (const status of [camera, mic]) status.onchange = () => listeners.forEach((fn) => fn());
    }
    if (mic.state === "denied") return "denied";         // no sound: no call at all
    if (camera.state === "denied") return "camera-denied"; // sound works, the picture doesn't
    if (camera.state === "prompt" || mic.state === "prompt") return "prompt";
    return "granted";
  } catch {
    return "unknown";   // this browser can't tell
  }
}

/** fn() whenever the phone's answer changes (allowed in settings, blocked …). */
export function onMediaPermissionChange(fn) {
  listeners.add(fn);
}

/** Asks for camera + microphone now (from a tap, with the app in front), then lets go of them. */
export async function askMediaPermission() {
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  } catch (error) {
    // no camera on this device / busy: the microphone alone. Not after a "no" or a closed question:
    // a second question at once — Chrome blocks a site by itself when asked too often
    if (!isPermissionError(error)) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        // nothing to open: the phone says why below
      }
    }
  }
  stream?.getTracks().forEach((track) => track.stop());
  const state = await mediaPermission();
  // refused ("Don't allow"): how to turn them on; question just closed: nothing — the phone asks
  // again by itself when a call is answered
  if (state === "denied" || state === "camera-denied" || (!stream && state === "unknown")) showMediaHelp();
  else if (stream || state === "granted") toast(t("mediaAllowed"));
  listeners.forEach((fn) => fn());
  return state;
}

/**
 * The first time someone is in the app: ask for the camera and microphone once (a short
 * explanation, then the phone's own question), so a ringing call can be answered at once later.
 * Never again after that (user's wish, 2026-11-29): allowed already → nothing; blocked already →
 * how to turn them on, once.
 */
let asking = false;

export async function askOnFirstEntry() {
  if (localStorage.getItem("mediaAsked") || asking) return;
  asking = true;
  try {
    await askOnce();
  } finally {
    asking = false;
  }
}

async function askOnce() {
  const state = await mediaPermission();
  if (state === "granted") {
    localStorage.setItem("mediaAsked", "granted");
    return;
  }
  localStorage.setItem("mediaAsked", state === "denied" || state === "camera-denied" ? "blocked" : "asked");
  if (state === "denied" || state === "camera-denied") {
    await showMediaHelp();
    return;
  }
  const ok = await alertDialog({ title: t("mediaAskTitle"), text: t("mediaAskText"), ok: t("allow") });
  if (ok) await askMediaPermission();
}

/** Step by step: where to allow the camera and microphone again. */
export function showMediaHelp() {
  return alertDialog({
    title: t("mediaHelpTitle"),
    text: IOS ? t("mediaHelpIos") : t("mediaHelpAndroid", { site: location.host }),
  });
}

/** true for the errors that mean "not allowed" (blocked in the phone or browser settings). */
export const isPermissionError = (error) => error?.name === "NotAllowedError" || error?.name === "SecurityError";

/** On the incoming call screen: a warning (with the help) when the call can't be answered as things are. */
export async function updateIncomingWarning() {
  const node = $("#incoming-media-help");
  if (!node) return;
  const state = await mediaPermission();
  node.hidden = state !== "denied" && state !== "camera-denied";
  node.textContent = state === "camera-denied" ? t("incomingCameraBlocked") : t("incomingMediaBlocked");
}
