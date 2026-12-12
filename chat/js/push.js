// Notifications (Web Push), the offline/service worker, and "install the app".
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import { el, icon, toast, alertDialog } from "./ui.js";
import { t } from "./i18n.js";

let registration = null;
let installEvent = null;
let swReady = Promise.resolve(null);

// ---------------------------------------------------------------------
// Service worker (offline start-up, notifications)
// ---------------------------------------------------------------------

export function registerServiceWorker() {
  const secure = location.protocol === "https:" || ["localhost", "127.0.0.1"].includes(location.hostname);
  if (!("serviceWorker" in navigator) || !secure) return;
  swReady = navigator.serviceWorker.register("sw.js").then((reg) => {
    registration = reg;
    return reg;
  }).catch((error) => {
    console.warn("service worker", error);
    return null;
  });
  // A tapped notification asks an open app window to go to a chat or call.
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "navigate" && typeof event.data.url === "string" && event.data.url.startsWith("#/")) {
      location.hash = event.data.url;
    }
  });
}

/** Settings > About: look for a new version and reload into it. */
export async function checkForUpdate() {
  const reg = await swReady;
  try {
    await reg?.update();
  } catch {
    // offline
  }
  if ("caches" in window) {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  }
  location.reload();
}

// ---------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installEvent = event;
  document.dispatchEvent(new Event("installchange"));
});
window.addEventListener("appinstalled", () => {
  installEvent = null;
  localStorage.setItem("dismiss:install", "1");
  document.dispatchEvent(new Event("installchange"));
});

/** Fita chat 2.0, the Android app (Capacitor — fita-chat-android): the web app inside the app's own WebView. */
export const isNativeApp = () => /FitaAndroid\//.test(navigator.userAgent);
/** One of the app's Capacitor plugins (npm — fita-chat-android PLAN.md §8): "PushNotifications"
 *  (@capacitor/push-notifications) or "SocialLogin" (@capgo/capacitor-social-login); null in a browser
 *  (and in an app built before it had it). */
export const appPlugin = (name) => (isNativeApp() && window.Capacitor?.isPluginAvailable?.(name) && window.Capacitor.Plugins?.[name]) || null;
const appPush = () => appPlugin("PushNotifications");
export const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true || isNativeApp();
export const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
/** Opened inside Messenger / Facebook / Instagram / LINE / KakaoTalk / Telegram …: their own little
 *  browser can't add apps to the Home Screen (same test as the download page). */
export const inAppBrowser = () => /FBAN|FBAV|FB_IAB|FBIOS|Instagram|Line\/|MicroMessenger|KAKAOTALK|Viber|Telegram|Snapchat|musical_ly|BytedanceWebview/i.test(navigator.userAgent)
  || (isIos() && !/Safari\//.test(navigator.userAgent) && !isStandalone());
export const canInstall = () => Boolean(installEvent) || (isIos() && !isStandalone());

export async function installApp() {
  if (installEvent) {
    installEvent.prompt();
    await installEvent.userChoice.catch(() => null);
    installEvent = null;
    document.dispatchEvent(new Event("installchange"));
    return;
  }
  if (isIos()) return alertDialog({ title: t(inAppBrowser() ? "installIosTitleInApp" : "installIosTitle"), extra: iosSteps() });
  alertDialog({ title: t("installTitle"), text: t("installAndroid") });
}

/** iPhone: Apple lets nobody install a web app with one tap, so the three taps in Safari, with
 *  pictures of the buttons to look for. */
function iosSteps() {
  // "**bold**" in the texts marks the button names
  const rich = (text) => text.split(/\*\*(.+?)\*\*/).map((part, i) => (i % 2 ? el("b", {}, part) : part));
  const step = (badge, text, sub) => el("li", {}, el("span", { class: "step-icon" }, badge),
    el("span", {}, ...rich(text), sub ? el("small", {}, ...rich(sub)) : null));
  const inApp = inAppBrowser();
  const url = location.origin + location.pathname;
  return el("div", {},
    el("ol", { class: "install-steps" },
      // inside Messenger etc.: first get to Safari
      inApp ? step(el("b", { class: "dots" }, "•••"), t("iosInAppStep"), t("iosInAppStepSub")) : null,
      step(icon("ios-share"), t("iosStep1"), t("iosStep1Sub")),
      step(icon("add-box"), t("iosStep2"), t("iosStep2Sub")),
      step(el("img", { src: "icons/icon-96.png", alt: "" }), t("iosStep3"), t("iosStep3Sub"))),
    inApp ? el("div", { class: "install-copy" },
      el("button", {
        class: "btn small", type: "button",
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(url);
            toast(t("copied"));
          } catch {
            // the link is written below: a long press copies it
          }
        },
      }, icon("copy"), t("iosCopyLink")),
      el("code", {}, url)) : null,
    el("p", { class: "install-note" }, t("iosNoOneTap")));
}

// ---------------------------------------------------------------------
// Push notifications
// ---------------------------------------------------------------------

// --- Fita chat 2.0 (the Android app): FCM instead of Web Push (a WebView has none) — web 1.10.4 ---
// @capacitor/push-notifications (fita-chat-android PLAN.md §8). The app's FCM token is saved like a
// browser's subscription, as the endpoint "fcm:<token>" (send-push sends those over FCM; logging out /
// "remove device" clear them the same way). Android shows the notifications itself (FCM "notification"
// messages: the app's icon and name, no website address); the open app shows nothing extra (like sw.js).
let appPermission = "prompt";   // the app's notification permission, as last asked (for the banner)
let appToken = "";
let tokenWaiters = [];

async function appPermissionNow() {
  try {
    const answer = (await appPush().checkPermissions())?.receive;
    appPermission = answer === "granted" || answer === "denied" ? answer : "prompt";   // ("prompt-with-rationale": ask again)
  } catch {
    // (as last time)
  }
  return appPermission;
}

/** The app's FCM token: register() answers with a "registration" event. */
function appTokenNow() {
  if (appToken) return Promise.resolve(appToken);
  return new Promise((resolve, reject) => {
    tokenWaiters.push({ resolve, reject });
    setTimeout(() => reject(new Error("no FCM token")), 15000);
    appPush().register().catch(reject);
  });
}

async function appEndpoint() {
  return `fcm:${await appTokenNow()}`;
}

async function saveAppToken() {
  await rpc("save_push_subscription", { p_endpoint: await appEndpoint(), p_p256dh: "", p_auth: "", p_user_agent: navigator.userAgent });
}

/** A tapped notification: its page (a chat, a call); before logging in, right after it (app.js). */
function openFromNotification(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#/")) return;
  if (!state.me) sessionStorage.setItem("afterLogin", hash);
  else if (hash !== location.hash) location.hash = hash;
}

/** The app's notification channels (Android › Settings › Apps › Fita chat › Notifications), in the
 *  app's language: "messages" (made here) and "incoming_calls" (the full-screen call screen's, made by the
 *  app with the phone's ringtone — APK 1.4.0's channel of that name is kept); other old channels go. */
async function makeAppChannels() {
  const push = appPush();
  await push.createChannel({ id: "messages", name: t("channelMessages"), description: t("channelMessagesSub"), importance: 4, visibility: 0, vibration: true });
  const { channels = [] } = await push.listChannels();
  await Promise.all(channels.filter((c) => !["messages", "incoming_calls"].includes(c.id)).map((c) => push.deleteChannel({ id: c.id })));
}

// --- the Android app 2.0's full-screen call screen (@capgo/capacitor-incoming-call-kit, web 1.10.5) ---
// Shown by the app itself when a call comes while it is closed (fita-chat-android FcmService). Answer /
// Decline open the app; the plugin keeps the answer until the web app is there to hear it.
const callKit = () => appPlugin("IncomingCallKit");

/** The app's own ringing screen for this call goes (answered / declined / ended in the app). */
export function endAppCallScreen(callId) {
  if (callId) callKit()?.endCall({ callId }).catch(() => {});
}

/**
 * Web 1.10.13: resolves once an Answer that opened the app has been heard (calls.js shows its call screen
 * then). The app keeps such an Answer until its listener (above) is there and answers questions in the
 * order they come, so it arrives before the answer to this question. Seen on a phone (2026-12-13): the
 * kept chat list showed for a moment before the call screen. Not the app: at once.
 */
export async function answerHeard() {
  const kit = callKit();
  if (!kit?.getActiveCalls) return;
  await Promise.race([kit.getActiveCalls().catch(() => null), new Promise((resolve) => setTimeout(resolve, 400))]);
}

/** "granted" | "denied" | "prompt" | null (not the app): may the call screen fill the screen (Android 14+)? */
export async function callScreenPermission() {
  if (!callKit()) return null;
  try {
    return (await callKit().checkPermissions())?.fullScreenIntent || "granted";
  } catch {
    return "granted";
  }
}

/** Opens Android's page for "full-screen notifications" (Android 14+). */
export function allowCallScreen() {
  return callKit()?.requestFullScreenIntentPermission().catch(() => null);
}

if (isNativeApp()) {
  setTimeout(() => {
    const push = appPush();
    if (!push) return;
    // the permission first (the "turn on notifications" banner depends on it)
    appPermissionNow().then(() => document.dispatchEvent(new Event("installchange")));
    makeAppChannels().catch(() => {});
    push.addListener("registration", ({ value } = {}) => {
      const changed = Boolean(appToken) && value !== appToken;
      appToken = value || "";
      tokenWaiters.forEach((w) => (appToken ? w.resolve(appToken) : w.reject(new Error("no FCM token"))));
      tokenWaiters = [];
      // FCM gave the app a new token: from now on notifications go there
      if (changed && state.session && appPermission === "granted" && localStorage.getItem("pushWanted") !== "0") saveAppToken().catch(() => {});
    });
    push.addListener("registrationError", ({ error } = {}) => {
      tokenWaiters.forEach((w) => w.reject(new Error(error || "no FCM token")));
      tokenWaiters = [];
    });
    push.addListener("pushNotificationActionPerformed", ({ notification } = {}) => openFromNotification(notification?.data?.url));
    // the open app: messages and calls show in it already; only the test is said
    push.addListener("pushNotificationReceived", (notification = {}) => {
      if (notification.data?.type === "test") toast(notification.data.body || notification.body || "", 5000);
    });
  }, 0);
  // Answer / Decline on the app's own call screen (the app opens for both). Web 1.10.13: heard as soon as
  // the app starts (no longer a moment later) — see answerHeard().
  const callIdOf = (event) => event?.call?.extra?.call_id || event?.call?.callId;
  callKit()?.addListener("callAccepted", (event) => {
    const callId = callIdOf(event);
    if (!callId) return;
    // web 1.10.12 (FAST-START-PLAN.md C): the call screen at once, also while the app is still starting (calls.js)
    document.dispatchEvent(new CustomEvent("fita:answered", { detail: { callId, name: event?.call?.callerName, video: Boolean(event?.call?.hasVideo) } }));
    openFromNotification(`#/call/${callId}/answer`);
  });
  callKit()?.addListener("callDeclined", (event) => callIdOf(event) && openFromNotification(`#/call/${callIdOf(event)}/decline`));
  // Web 1.10.14 — Android's Back button. The app's own handling (@capacitor/app 9) only goes back in the
  // page and otherwise does nothing, so Back never left the app (both phones, 2026-12-13; since app 2.0).
  // Now: back in the page while it can (a dialog, a chat, a call's guard — as before); a page opened
  // straight (a notification) → the chat list; on the chat list the app goes to the background, like
  // other apps (it stays started: the next open is quick).
  const appBase = appPlugin("App");
  appBase?.addListener("backButton", ({ canGoBack } = {}) => {
    const [page = "chats"] = (location.hash || "#/chats").slice(2).split("/");
    if (canGoBack) history.back();
    else if (state.me && page !== "chats") location.replace("#/chats");
    else appBase.minimizeApp().catch(() => appBase.exitApp().catch(() => {}));
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && appPush()) appPermissionNow();   // (maybe changed in Android's settings)
  });
  document.addEventListener("langchange", () => appPush() && makeAppChannels().catch(() => {}));
}

/** This phone's notification address (Settings › Log out other devices keeps it). */
export async function myPushEndpoint() {
  if (appPush()) return appEndpoint().catch(() => "");
  const reg = await swReady;
  return (await reg?.pushManager?.getSubscription().catch(() => null))?.endpoint || "";
}

/** A chat was opened: its notification on this phone is old news (the Android app's: FCM puts them up
 *  with the tag "chat-<id>" and the number 0). */
export function clearChatNotification(conversationId) {
  appPush()?.removeDeliveredNotifications({ notifications: [{ id: 0, tag: `chat-${conversationId}` }] }).catch(() => {});
}

export function pushSupported() {
  if (appPush()) return true;
  return Boolean(registration) && "PushManager" in window && "Notification" in window;
}

/** "default" | "granted" | "denied" — the notification permission, like Notification.permission. */
function permissionNow() {
  if (appPush()) return appPermission === "prompt" ? "default" : appPermission;
  return typeof Notification === "undefined" ? "denied" : Notification.permission;
}

/** "unsupported" | "denied" | "on" | "off" */
export async function pushState() {
  if (appPush()) {
    const permission = await appPermissionNow();
    if (permission === "denied") return "denied";
    return permission === "granted" && localStorage.getItem("pushWanted") !== "0" ? "on" : "off";
  }
  await swReady;
  if (!pushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const sub = await registration.pushManager.getSubscription();
  return sub && Notification.permission === "granted" && localStorage.getItem("pushWanted") !== "0" ? "on" : "off";
}

function keyBytes(base64url) {
  const padding = "=".repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function subscription(create) {
  let sub = await registration.pushManager.getSubscription();
  if (sub || !create) return sub;
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(CONFIG.VAPID_PUBLIC_KEY) };
  try {
    sub = await registration.pushManager.subscribe(options);
  } catch (error) {
    // A subscription made with an older key: replace it.
    if (error?.name === "InvalidStateError") {
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      sub = await registration.pushManager.subscribe(options);
    } else {
      throw error;
    }
  }
  return sub;
}

async function saveSubscription(sub) {
  const json = sub.toJSON();
  await rpc("save_push_subscription", {
    p_endpoint: json.endpoint,
    p_p256dh: json.keys.p256dh,
    p_auth: json.keys.auth,
    p_user_agent: navigator.userAgent,
  });
}

export async function enablePush() {
  if (appPush()) {
    let permission = "denied";
    try {
      const answer = (await appPush().requestPermissions())?.receive;   // (Android 13+ asks; older: allowed)
      permission = answer === "granted" ? "granted" : answer === "denied" ? "denied" : "prompt";
    } catch {
      // (refused)
    }
    appPermission = permission;
    if (permission !== "granted") {
      toast(t("pushDenied"), 6000);
      return false;
    }
    try {
      await saveAppToken();
      localStorage.setItem("pushWanted", "1");
      return true;
    } catch (error) {
      toast(t("errGeneric", { msg: error.message || error }), 6000);
      return false;
    }
  }
  await swReady;
  if (!pushSupported()) {
    toast(isIos() && !isStandalone() ? t("pushIosInstallFirst") : t("pushUnsupported"), 6000);
    return false;
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    toast(t("pushDenied"), 6000);
    return false;
  }
  try {
    await saveSubscription(await subscription(true));
    localStorage.setItem("pushWanted", "1");
    return true;
  } catch (error) {
    toast(t("errGeneric", { msg: error.message || error }), 6000);
    return false;
  }
}

export async function disablePush() {
  if (appPush()) {
    const endpoint = await appEndpoint().catch(() => "");
    if (endpoint) await rpc("remove_push_subscription", { p_endpoint: endpoint }).catch(() => {});
    localStorage.setItem("pushWanted", "0");
    return;
  }
  await swReady;
  const sub = registration ? await registration.pushManager.getSubscription() : null;
  if (sub) {
    await rpc("remove_push_subscription", { p_endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  localStorage.setItem("pushWanted", "0");
}

/** After logging in: make sure this phone's notifications go to the person now logged in. */
export async function onLogin() {
  if (appPush()) {
    // (Android 12 and older: allowed from the start — notifications work without a question)
    if (await appPermissionNow() !== "granted" || localStorage.getItem("pushWanted") === "0") return;
    await saveAppToken().catch(() => {});   // (try again next time)
    return;
  }
  await swReady;
  if (!pushSupported() || Notification.permission !== "granted" || localStorage.getItem("pushWanted") === "0") return;
  try {
    await saveSubscription(await subscription(true));
  } catch {
    // try again next time
  }
}

/** Before logging out: stop sending this person's notifications to this phone. */
export async function onLogout() {
  if (appPush()) {
    const endpoint = await appEndpoint().catch(() => "");
    if (endpoint) await rpc("remove_push_subscription", { p_endpoint: endpoint }).catch(() => {});
    appPush().removeAllDeliveredNotifications().catch(() => {});   // (the last person's notifications go too)
    return;
  }
  await swReady;
  const sub = registration ? await registration.pushManager.getSubscription() : null;
  if (sub) await rpc("remove_push_subscription", { p_endpoint: sub.endpoint }).catch(() => {});
}

/** Ask the server to notify the other person (fire and forget). */
export function notifyMessage(messageId) {
  invokeQuietly({ type: "message", message_id: messageId });
}

export function notifyCall(callId) {
  invokeQuietly({ type: "call", call_id: callId });
}

/** My call stopped before it was answered: the other phone stops ringing, shows "missed call". */
export function notifyCallEnded(callId) {
  invokeQuietly({ type: "call_end", call_id: callId });
}

/** I just gave the app ⭐ (or changed them — web 1.9.0): the app owner's phone is told. */
export function notifyRating() {
  invokeQuietly({ type: "rating" });
}

/** I just reported something (web 1.6.3): the app owner's phone is told. */
export function notifyReport(reportId) {
  invokeQuietly({ type: "report", report_id: reportId });
}

export async function sendTestNotification() {
  const { data, error } = await sb.functions.invoke("send-push", { body: { type: "test" } });
  if (error) throw error;
  return data;
}

function invokeQuietly(body) {
  if (!state.session) return;
  sb.functions.invoke("send-push", { body }).catch(() => {});
}

// ---------------------------------------------------------------------
// Banners at the top of the chat list (notifications, install)
// ---------------------------------------------------------------------

const dismissed = (name) => localStorage.getItem(`dismiss:${name}`) === "1";

export function renderBanners(container) {
  if (!container) return;
  const items = [];
  if (pushSupported() && permissionNow() === "default" && !dismissed("push")) {
    items.push(banner("bell", t("bannerPushTitle"), t("bannerPushText"), t("turnOn"), "push", async () => {
      await enablePush();
      renderBanners(container);
    }));
  }
  if (!isStandalone() && canInstall() && !dismissed("install")) {
    items.push(banner("install", t("bannerInstallTitle"), t(isIos() ? "bannerInstallTextIos" : "bannerInstallText"), t("install"), "install", async () => {
      await installApp();
      renderBanners(container);
    }));
  }
  container.replaceChildren(...items);
}

function banner(iconName, title, text, action, name, onClick) {
  const node = el("div", { class: "banner" },
    icon(iconName),
    el("p", {}, el("b", {}, title), text),
    el("button", { class: "btn small", type: "button", onclick: onClick }, action),
    el("button", {
      class: "x",
      type: "button",
      "aria-label": t("close"),
      onclick: () => {
        localStorage.setItem(`dismiss:${name}`, "1");
        node.remove();
      },
    }, icon("close")));
  return node;
}

document.addEventListener("installchange", () => {
  const area = document.getElementById("banner-area");
  if (area && state.me) renderBanners(area);
});
