// Names for the places an account is logged in (web 1.9.0, ME-PAGE-B-PLAN.md 3.5: Settings › Manage devices).
// A browser's own description (user agent) says little today — Chrome on every Android phone reports
// "Android 10; K" — so each device names its login once itself, from what the phone tells the app
// (Android version and model; iPhone and iOS version), e.g. "Android 15 · 24090RA29G · app".
import { state, rpc } from "./db.js";
import { isStandalone } from "./push.js";

const isApp = () => isStandalone() || sessionStorage.getItem("apk") === "1";

function browserOf(ua) {
  if (/SamsungBrowser/i.test(ua)) return "Samsung Internet";
  if (/EdgA?\//i.test(ua)) return "Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/Firefox|FxiOS/i.test(ua)) return "Firefox";
  if (/CriOS|Chrome/i.test(ua)) return "Chrome";
  if (/Safari/i.test(ua)) return "Safari";
  return "";
}

/** "Android 15", "iPhone · iOS 18.1", "Windows", "Mac" … from a user agent (the version only when real). */
function systemOf(ua) {
  const ios = ua.match(/(iPhone|iPad|iPod)[^)]*?OS (\d+)[_.](\d+)/i);
  if (ios) return `${ios[1]} · iOS ${ios[2]}.${ios[3]}`;
  const android = ua.match(/Android (\d+)(?:[.\d]*)?;\s*([^;)]*)/i);
  if (android) {
    // "Android 10; K" is what Chrome says on every phone now: no version, no model
    const reduced = android[1] === "10" && /^K$/i.test(android[2].trim());
    return reduced ? "Android" : `Android ${android[1]}`;
  }
  if (/Windows/i.test(ua)) return "Windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/CrOS/i.test(ua)) return "ChromeOS";
  if (/Linux/i.test(ua)) return "Linux";
  return "";
}

/** This device's name for its login: system + model (when the phone tells) + "app" or the browser. */
export async function deviceLabel() {
  const ua = navigator.userAgent || "";
  let system = systemOf(ua);
  let model = "";
  try {
    const hints = await navigator.userAgentData?.getHighEntropyValues?.(["model", "platformVersion"]);
    if (hints?.platform === "Android") {
      const major = String(hints.platformVersion || "").split(".")[0];
      if (major && major !== "0") system = `Android ${major}`;
      model = String(hints.model || "").trim();
    }
  } catch {
    // no more than the user agent
  }
  return [system || "?", model, isApp() ? "app" : browserOf(ua)].filter(Boolean).join(" · ").slice(0, 80);
}

/** How a login is shown: { name, detail, phone } — its own name when it gave one, else from its user agent. */
export function describeDevice(device) {
  const ua = device?.user_agent || "";
  const label = String(device?.label || "").trim();
  const name = label || [systemOf(ua), browserOf(ua)].filter(Boolean).join(" · ");
  const phone = /android|iphone|ipad|ipod|mobile/i.test(`${label} ${ua}`);
  return { name, phone };
}

/** Once per login: tell the server this device's name (Settings › Manage devices shows it). */
export async function labelThisDevice() {
  let sessionId = "";
  try {
    const payload = state.session?.access_token?.split(".")[1] || "";
    sessionId = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).session_id || "";
  } catch {
    return;
  }
  if (!sessionId || localStorage.getItem("deviceLabelFor") === sessionId) return;
  try {
    await rpc("set_device_label", { p_label: await deviceLabel() });
    localStorage.setItem("deviceLabelFor", sessionId);
  } catch {
    // (a database before 1.9.0) — again next time
  }
}
