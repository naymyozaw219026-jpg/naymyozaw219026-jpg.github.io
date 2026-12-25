// Starts the app: login state, background services, and which page is shown.
//
// Pages are chosen by the address (#/chats, #/chat/<id>, #/settings/account, ...), so the
// phone's Back button, reloading, and links from notifications all work.
import { sb, state, isConfigured, loadMe, checkLogin, checkRoute, routeKnown, googleAnswer, savedLogin, keepForStart, keptForStart, forgetStart } from "./db.js";
import { applyI18n, getLang, i18nReady, t } from "./i18n.js";
import { $, $$, showScreen, toast, errorText, overlayOpen, alertDialog, hideSplash } from "./ui.js";
import { CONFIG } from "./config.js";
import * as auth from "./auth.js";
import * as chats from "./chats.js";
import * as contacts from "./contacts.js";
import * as calllog from "./calllog.js";
import * as chat from "./chat.js";
import * as calls from "./calls.js";
import * as profile from "./profile.js";
import * as push from "./push.js";
import * as groups from "./groups.js";
import * as qr from "./qr.js";
import * as accounts from "./accounts.js";
import { startRealtime, stopRealtime, onChange, onReconnect } from "./realtime.js";
import { startPresence, stopPresence } from "./presence.js";
import { initStories, startStories, stopStories } from "./stories.js";
import { initChatHeads, chatHeadMessage, stopChatHeads } from "./chatheads.js";
import { cleanupExpiredMedia, autoSaveIncoming } from "./media.js";
import { playMessageSound } from "./sounds.js";
import { watchForUpdates } from "./update.js";
import { initNetwork, onBackOnline } from "./network.js";
import { initViewport } from "./viewport.js";
import { askOnFirstEntry } from "./permissions.js";
import { labelThisDevice } from "./devices.js";

const TABS = ["chats", "calls", "contacts", "profile"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let navigatedInApp = false;
let servicesRunning = false;
let meLoading = false;   // setSession is loading the profile of the login
let sessionRun = 0;      // each setSession() call: one that finishes after a newer one changes nothing
// web 1.10.10 (audit #13): the account could not be loaded (no internet, the server did not answer) —
// still logged in: a "Can't connect" page with "Try again", and the app tries again by itself
let meFailed = false;
let retryTimer = 0;
let retryDelay = 0;
// web 1.10.12 (FAST-START-PLAN.md B): the chat list kept on this phone shows while the app starts —
// until the login is known, a tap only changes the address; the page comes once it is known
let showingKept = false;

function go(hash, { replace = false } = {}) {
  if (location.hash === hash) route();
  else if (replace) location.replace(hash);
  else location.hash = hash;
}

function goBack() {
  if (navigatedInApp) history.back();
  else go("#/chats", { replace: true });   // opened straight on this page: nothing to go back to
}

function show(name) {
  showScreen(name);
  const isTab = TABS.includes(name);
  $("#tabbar").hidden = !isTab;
  $$("#tabbar a").forEach((a) => a.classList.toggle("active", a.dataset.tab === name));
}

function route() {
  if (showingKept) return;
  const [page = "chats", arg, arg2] = (location.hash || "#/chats").slice(2).split("/");

  if (!state.session) {
    chat.closeChat();
    // a Chat ID link (QR code) opened before logging in: shown right after it (web 1.9.0)
    if (page === "id" && /^[1-9]\d{8}$/.test(arg || "")) sessionStorage.setItem("afterLogin", location.hash);
    if (page !== "login" && page !== "signup" && page !== "reset") return go("#/login", { replace: true });
    show(page);
    if (page === "signup") auth.showSignup();
    else if (page === "reset") auth.showReset();   // web 1.10.1: forgot password (a code to the Gmail)
    else auth.showLogin();
    return;
  }
  // (logged in, the profile still loading: setSession shows the page once it is there — not "pick a username")
  if (meLoading) return;
  if (meFailed) {   // web 1.10.10: logged in, the account could not be loaded yet — it tries again
    chat.closeChat();
    show("connecting");
    $("#btn-connect-retry").disabled = false;
    return;
  }
  if (!state.me?.username) {   // a Google account that has not picked a username yet
    if (page !== "username") return go("#/username", { replace: true });
    show("username");
    auth.showUsernameScreen();
    return;
  }
  if (page === "login" || page === "signup" || page === "username" || page === "reset") return go("#/chats", { replace: true });

  if (page !== "chat") chat.closeChat();
  switch (page) {
    case "chats":
      show("chats");
      chats.loadChats();
      break;
    case "calls":
      show("calls");
      calllog.showCalls();
      break;
    case "contacts":
      show("contacts");
      contacts.showContacts();
      break;
    case "profile":
      show("profile");
      profile.showProfile();
      break;
    case "new":
      show("new");
      contacts.showNewChat();
      break;
    case "new-group":
      show("pick");
      groups.showPicker("new");
      break;
    case "group":   // #/group/<id> (info) or #/group/<id>/add
      if (!UUID.test(arg)) return go("#/chats", { replace: true });
      if (arg2 === "add") {
        show("pick");
        groups.showPicker("add", arg);
      } else {
        show("group");
        groups.showGroupInfo(arg);
      }
      break;
    case "chat":
      if (!UUID.test(arg)) return go("#/chats", { replace: true });
      show("chat");
      chat.openChat(arg);
      break;
    case "user":
      if (!UUID.test(arg)) return go("#/contacts", { replace: true });
      show("user");
      contacts.showUserPage(arg);
      break;
    case "settings":
      show("settings");
      profile.showSettingsPage(arg || "general");
      break;
    case "qr":   // web 1.9.0: #/qr (my code) or #/qr/scan
      show("qr");
      qr.showQr(arg);
      break;
    case "id":   // web 1.9.0: #/id/<Chat ID> — someone found by a QR code or a shared link
      show("user");
      contacts.showPersonByChatId(arg);
      break;
    case "call":   // from a call notification: #/call/<id>[/answer|/decline]
      go("#/chats", { replace: true });
      if (UUID.test(arg)) calls.openFromLink(arg, arg2);
      break;
    default:
      go("#/chats", { replace: true });
  }
}

/**
 * The profile of this login (web 1.10.10, audit #13): "ok", "gone" (the login server says this login has
 * ended) or "offline" (no internet, the server did not answer — nothing is wrong with the account).
 */
async function loadAccount() {
  try {
    if (await loadMe()) return "ok";
  } catch {
    return "offline";
  }
  // no profile came back: ask the login server before deciding anything
  const login = await checkLogin();
  if (login !== "ok") return login;
  try {
    return (await loadMe()) ? "ok" : "gone";   // the login is fine: once more (the first answer may have come without it)
  } catch {
    return "offline";
  }
}

/**
 * The login has ended on the server (logged out from another device, the account deleted): off this phone
 * only — never every device. Another account saved on this phone opens instead, if there is one.
 */
async function loginEnded(id) {
  toast(t("loginEnded"), 8000);
  if (id && await accounts.accountGone(id)) return;   // (the app starts again with that account)
  await sb.auth.signOut({ scope: "local" }).catch(() => {});
  // at start the app does not listen for log outs yet (boot): the login page comes from here
  if (state.session) await setSession(null);
}

function retryAccountSoon() {
  clearTimeout(retryTimer);
  retryDelay = Math.min(retryDelay ? retryDelay * 2 : 3000, 30000);   // 3 s, 6 s, 12 s, 24 s, then every 30 s
  retryTimer = setTimeout(retryAccount, retryDelay);
}

function retryAccount() {
  if (!meFailed || meLoading || !state.session) return;
  clearTimeout(retryTimer);
  $("#btn-connect-retry").disabled = true;
  setSession(state.session);
}

// web 1.10.10 (audit #2): a login ended on another device (Settings › Manage devices) or a deleted account
// leaves this phone at once — not up to an hour later, when the login would next be renewed. The app asks
// the login server when it starts and whenever it comes back to the screen.
let loginCheck = null;
let loginCheckedAt = 0;
function checkLoginNow() {
  if (!state.me || loginCheck || Date.now() - loginCheckedAt < 5000) return;
  const id = state.me.id;
  loginCheck = checkLogin()
    .then((answer) => {
      loginCheckedAt = Date.now();
      if (answer === "gone" && state.me?.id === id) return loginEnded(id);
    })
    .finally(() => {
      loginCheck = null;
    });
}

/** At start and whenever someone logs in or out. */
async function setSession(session) {
  const userId = session?.user?.id ?? null;
  const previousId = state.session?.user?.id ?? null;
  state.session = session;
  if (userId && userId === previousId && state.me) return;   // same person (token refresh etc.)

  const run = ++sessionRun;
  stopServices();
  state.me = null;
  meFailed = false;
  clearTimeout(retryTimer);
  if (!session) {
    meLoading = false;
    forgetStart();   // web 1.10.12: logged out — nothing of the account stays on this phone
    calls.dropEarlyAnswer();
    route();
    return;
  }
  meLoading = true;
  const result = await loadAccount();
  if (run !== sessionRun) return;   // a newer login / logout came meanwhile: that one counts
  meLoading = false;
  if (result === "gone") {
    // before 1.10.10 any failure here logged the person out on every device (signOut() without a scope)
    await loginEnded(userId);
    return;
  }
  if (result === "offline") {
    meFailed = true;
    route();
    retryAccountSoon();
    return;
  }
  retryDelay = 0;
  accounts.remember();   // web 1.9.0: this account is in the list of accounts on this phone
  // web 1.10.12: this account's profile for the next start (another account's goes)
  forgetStart(userId);
  keepForStart("me", state.me);
  const next = sessionStorage.getItem("afterLogin");
  if (next) {
    sessionStorage.removeItem("afterLogin");
    history.replaceState(null, "", next);   // (route() below shows it)
  }
  // opened from a call notification: the call (and its own camera question) comes first
  const fromCall = location.hash.startsWith("#/call/");
  startServices();
  route();
  showIntro();
  askMediaOnce(fromCall ? 8000 : 1500);
  setTimeout(checkLoginNow, 2000);   // web 1.10.10: a login kept on this phone may have ended meanwhile
}

/**
 * The first time someone is in the app: ask for the camera + microphone once, so a call can be
 * answered at once later (permissions.js — never again after that). Not on top of a call, a ringing
 * phone or another dialog (the welcome / what's new comes first): it waits for a calm moment.
 */
let mediaAskTimer = 0;
function askMediaOnce(wait, tries = 0) {
  clearTimeout(mediaAskTimer);
  if (localStorage.getItem("mediaAsked") || tries > 40) return;   // not now: again next time the app opens
  mediaAskTimer = setTimeout(() => {
    if (!state.me) return;
    if (appIsBusy() || document.visibilityState !== "visible") {
      askMediaOnce(3000, tries + 1);
      return;
    }
    askOnFirstEntry().catch(() => {});
  }, wait);
}

/** Once: a welcome with 3 tips right after signing up; otherwise, after an update, what's new. */
function showIntro() {
  const seen = localStorage.getItem("seenVersion");
  const tips = localStorage.getItem("showTips");
  localStorage.setItem("seenVersion", CONFIG.APP_VERSION);
  localStorage.removeItem("showTips");
  // (a small fix — 1.9.0 → 1.9.1 — is no news: only a new x.y shows it)
  const minor = (v) => String(v || "").split(".").slice(0, 2).join(".");
  const key = tips ? "tips" : minor(seen) !== minor(CONFIG.APP_VERSION) ? "whatsNew" : null;
  if (!key) return;
  setTimeout(() => {
    // not on top of a call, a ringing phone or another dialog
    if (overlayOpen() || calls.inCall() || !$("#incoming-screen").hidden) return;
    alertDialog({ title: t(`${key}Title`), text: t(`${key}Text`) });
  }, 900);
}

/** The server writes notifications in the language the person uses in the app. */
function syncLanguage() {
  if (!state.me || state.me.lang === getLang()) return;
  state.me.lang = getLang();
  sb.from("profiles").update({ lang: getLang() }).eq("id", state.me.id).then(() => {});
}

function startServices() {
  syncLanguage();
  if (servicesRunning) return;
  servicesRunning = true;
  startRealtime();
  startPresence();
  startStories();
  calls.startCallService();
  push.onLogin();
  setTimeout(() => cleanupExpiredMedia().catch(() => {}), 10000);
  setTimeout(() => labelThisDevice(), 4000);   // web 1.9.0: this login's name in Settings › Manage devices
}

function stopServices() {
  if (!servicesRunning) return;
  servicesRunning = false;
  stopRealtime();
  stopPresence();
  stopStories();
  stopChatHeads();
  calls.stopCallService();
}

/**
 * Web 1.10.12 (FAST-START-PLAN.md B): logged in on this phone and opened on the chat list — the list kept
 * from last time shows at once (no logo while the login and the newest list come). Not on the first start,
 * not when opened on another page (a chat, a call, a link) or back from Google: as before.
 * Web 1.10.13: not when Answer on the Android app's own call screen opened the app — the call screen
 * comes straight after the logo then, without the list for a moment first (seen on a phone, 2026-12-13).
 */
async function showKeptStart() {
  if (googleAnswer) return;
  const [page = "chats"] = (location.hash || "#/chats").slice(2).split("/");
  if (page !== "chats") return;
  const login = savedLogin();
  const kept = keptForStart(login?.user?.id);
  if (!kept?.me?.username || kept.me.id !== login.user.id || !Array.isArray(kept.chats)) return;
  await push.answerHeard();
  if (calls.answering()) return;
  showingKept = true;
  chats.showKept(kept.chats, kept.me.id);
  show("chats");
  hideSplash();
}

/**
 * Fita chat 2.0, the Android app (Capacitor): a Chat ID link / QR code (…/chat/#/id/123456789) opens the
 * app — the app gives its address here (the app always starts at the start page). Nothing in a browser.
 */
function openAppLinks() {
  const app = window.Capacitor?.Plugins?.App;
  if (!app) return;
  const open = (url) => {
    try {
      const hash = new URL(url).hash;
      if (!hash.startsWith("#/")) return;
      if (!state.me) sessionStorage.setItem("afterLogin", hash);   // still starting / not logged in: right after
      else if (hash !== location.hash) location.hash = hash;
    } catch {
      // not an address: nothing to open
    }
  };
  app.getLaunchUrl?.().then((launch) => launch?.url && open(launch.url)).catch(() => {});
  app.addListener?.("appUrlOpen", (event) => open(event?.url));
}

/** After "Continue with Google": remove ?code=... from the address, report errors. */
function tidyAuthRedirect() {
  const params = new URLSearchParams(location.search);
  const error = params.get("error_description") || params.get("error");
  if (params.has("code") || error) {
    history.replaceState(null, "", location.pathname + location.hash);
    if (error) toast(t("errGeneric", { msg: error }), 8000);
  }
}

/** A new version must not reload the app now: a call, a half-written message, an open dialog, typing. */
function appIsBusy() {
  const typing = document.activeElement?.matches?.("input, textarea") && document.activeElement.value.trim() !== "";
  return calls.inCall() || !$("#incoming-screen").hidden || $("#message-input").value.trim() !== "" || overlayOpen() || typing;
}

async function boot() {
  // web 1.10.11: the app's code runs (index.html's start check tells "can't run here" from "slow line")
  window.__fitaStarted = true;
  initViewport();
  await i18nReady;   // web 1.12.0: the chosen language's file (from the phone — only a first start waits for the website)
  applyI18n();
  const textSize = localStorage.getItem("textSize");
  if (textSize) document.documentElement.dataset.textSize = textSize;
  push.registerServiceWorker();
  watchForUpdates(appIsBusy);
  initNetwork();
  onBackOnline(() => {
    chat.retryFailed();
    retryAccount();   // web 1.10.10: the account could not be loaded before — now it can
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    chat.retryFailed();
    retryAccount();
  });
  $("#btn-connect-retry").addEventListener("click", () => {
    retryDelay = 0;
    retryAccount();
  });

  if (!isConfigured) {
    show("setup");
    hideSplash();
    return;
  }

  // The way to Supabase (direct, or the bridge where supabase.co is blocked): the very first start
  // waits for it; later starts check in the background (and switch over if needed).
  if (routeKnown()) checkRoute();
  else await checkRoute();

  auth.initAuth();
  chats.initChats();
  contacts.initContacts();
  calllog.initCalls();
  chat.initChat();
  calls.initCalls();
  profile.initProfile();
  groups.initGroups();
  qr.initQr();
  openAppLinks();
  accounts.initAccounts();
  initStories();
  initChatHeads();

  $$("[data-back]").forEach((button) => button.addEventListener("click", goBack));
  window.addEventListener("hashchange", () => {
    navigatedInApp = true;
    route();
  });

  // Live updates from the database
  onChange("messages", (payload) => {
    const handledByOpenChat = chat.handleChange(payload);
    chats.refreshChats();
    const row = payload.new;
    if (payload.eventType === "INSERT") autoSaveIncoming(row);   // (web 1.10.9: Settings → Data usage, the Android app)
    if (payload.eventType === "INSERT" && row?.sender_id !== state.me?.id && !handledByOpenChat &&
        document.visibilityState === "visible" && row?.kind !== "call") {
      playMessageSound();
      chatHeadMessage(row);   // web 1.8.0: the round picture at the edge (Settings → Chat heads)
    }
  });
  onChange("message_reactions", (payload) => chat.handleReaction(payload));
  // groups: someone read ("seen by"), joined or left; I was put in a new group
  onChange("conversation_members", (payload) => {
    groups.handleMemberChange(payload);
    if (payload.eventType !== "UPDATE") chats.refreshChats();
  });
  onChange("calls", (payload) => {
    calls.handleCallChange(payload);
    calllog.refreshCalls();
  });
  onChange("call_participants", (payload) => calls.handleParticipantChange(payload));
  onReconnect(() => {
    chats.refreshChats();
    chat.resync();
    calls.resync();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.me) {
      chats.refreshChats();
      chat.resync();
      calls.resync();
      checkLoginNow();   // web 1.10.10 (audit #2): logged out from another device meanwhile?
    }
  });
  document.addEventListener("langchange", () => {
    if (!state.me) return;
    syncLanguage();
    route();
  });
  document.addEventListener("profilechange", () => {
    if (state.me) {
      profile.showProfile();
      chats.refreshChats();
    }
  });

  const started = Date.now();
  await showKeptStart();
  const { data, error } = await sb.auth.getSession();
  // web 1.10.11: the login could not be renewed at start (no internet, the server did not answer) — this
  // phone is still logged in: go on with the saved login ("Can't connect", trying again), not the login page
  const session = data.session || (error ? savedLogin() : null);
  tidyAuthRedirect();
  // back from Google on the Myanmar bridge (web 1.9.3): log in / link with its token first
  const google = googleAnswer ? await auth.finishGoogle(session) : null;
  showingKept = false;   // (the kept list stays on the screen until setSession shows the newest)
  await setSession(google?.session || session);
  // (after a failed renewal supabase-js waits 60 s before it tries the same login again: one more go then)
  if (!data.session && session) setTimeout(retryAccount, 61000);
  setTimeout(hideSplash, Math.max(0, 600 - (Date.now() - started)));
  // back from Google after "Link Google" (Settings › Linked accounts, web 1.9.3)
  if (sessionStorage.getItem("linkingGoogle") === "1" || google?.mode === "link") {
    sessionStorage.setItem("linkingGoogle", "");
    if (state.session?.user?.identities?.some((i) => i.provider === "google")) toast(t("linkedGoogleDone"), 6000);
    if (state.me) location.replace("#/settings/linked");
  }

  sb.auth.onAuthStateChange((event, session) => {
    // Supabase advises not to await other Supabase calls inside this callback: defer.
    if (event === "SIGNED_IN" || event === "SIGNED_OUT") setTimeout(() => setSession(session), 0);
    else state.session = session ?? state.session;
  });
}

boot().catch((error) => {
  console.error(error);
  showingKept = false;
  hideSplash();
  toast(errorText(error), 8000);
});
