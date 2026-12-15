// The Supabase connection and the logged-in person, shared by every other file.
import { CONFIG } from "./config.js";
import { slowLine } from "./datasaver.js";

export const isConfigured =
  CONFIG.SUPABASE_URL.startsWith("https://") && CONFIG.SUPABASE_KEY.length > 20;

// The way to Supabase: "direct", or through the bridge (a Cloudflare Worker, proxy/worker.js) on
// phones that can't reach supabase.co — some Myanmar internet providers block it (MYANMAR-PLAN.md).
// checkRoute() finds out and remembers it on this phone.
// A phone set to Myanmar time starts on the bridge (no waiting for a blocked address first).
const IN_MYANMAR = (() => {
  try {
    return ["Asia/Yangon", "Asia/Rangoon"].includes(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return false;
  }
})();
if (CONFIG.BRIDGE_URL && IN_MYANMAR && localStorage.getItem("apiRoute") === null) localStorage.setItem("apiRoute", "bridge");
const useBridge = Boolean(CONFIG.BRIDGE_URL) && localStorage.getItem("apiRoute") === "bridge";
export const API_URL = useBridge ? CONFIG.BRIDGE_URL : CONFIG.SUPABASE_URL;
export const usingBridge = () => useBridge;

// The login is kept under the same name whichever way is used, so switching never logs anyone out.
export const SESSION_KEY = `sb-${new URL(CONFIG.SUPABASE_URL || "https://x.invalid").hostname.split(".")[0]}-auth-token`;

// Web 1.9.3 — back from Google on the bridge (auth.js startGoogle): Google put its answer in the
// address (#state=…&id_token=…, or #state=…&error=…). It comes out at once, before anything else
// reads the address (the Supabase client just below, the page router); auth.js finishGoogle() uses it.
export const googleAnswer = (() => {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has("state") || !(params.has("id_token") || params.has("error"))) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return { state: params.get("state"), token: params.get("id_token"), error: params.get("error") };
})();

// Web 1.10.11: a read that gets no answer (a blocked or very slow line) gives up after 15 seconds, so the
// app shows "Can't connect" and tries again instead of waiting for ever (seen 2026-12-11: a phone stuck
// on the start screen). Only reads (GET): a message sent or a login renewed that already reached the
// server must never be sent a second time.
// Web 1.10.17 (LOW-DATA-PLAN.md C): on a 2G line an answer can take that long — there it waits 30 seconds.
const READ_TIMEOUT = () => window.FITA_READ_TIMEOUT || (slowLine() ? 30000 : 15000);
function timedFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  const method = String(init.method || (typeof input === "string" ? "GET" : input.method) || "GET").toUpperCase();
  if (method !== "GET" || !/\/rest\/v1\/|\/auth\/v1\/user/.test(url)) return fetch(input, init).catch((error) => noAnswer(error, init));
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), READ_TIMEOUT());
  if (init.signal) {
    if (init.signal.aborted) stop.abort();
    else init.signal.addEventListener("abort", () => stop.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: stop.signal }).catch((error) => noAnswer(error, init)).finally(() => clearTimeout(timer));
}

// Web 1.10.12: a phone in Myanmar on supabase.co (its bridge did not answer — checkRoute) whose requests
// get no answer there after all: back to the bridge if that answers now (once; checkRoute decides).
let lookedAgain = false;
function noAnswer(error, init) {
  if (!lookedAgain && !useBridge && IN_MYANMAR && CONFIG.BRIDGE_URL && navigator.onLine && !init.signal?.aborted) {
    lookedAgain = true;
    checkRoute({ afterFailure: true });
  }
  throw error;
}

export const sb = isConfigured
  ? window.supabase.createClient(API_URL, CONFIG.SUPABASE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,   // finishes "Continue with Google" when it comes back
        flowType: "pkce",           // returns ?code=... (the #... part of the address is our page router)
        storageKey: SESSION_KEY,
      },
      global: { fetch: timedFetch },
    })
  : null;

/**
 * Web 1.10.11: the login kept on this phone, as saved — for a start where it could not be renewed (no
 * internet, the server did not answer). A login the server refused is already gone from the phone.
 */
export function savedLogin() {
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    return saved?.access_token && saved?.refresh_token && saved?.user?.id ? saved : null;
  } catch {
    return null;
  }
}

// Web 1.10.12 (FAST-START-PLAN.md B): my profile and my chat list, kept on this phone only (never sent
// anywhere) — the next start shows them at once, before the server has answered (like Messenger).
// Only the account logged in now: another account's goes when someone logs in, and all of it at log out.
const START_KEY = "startCache:";

/** Keep one part ("me", "chats") of what the chat list needs, for the logged-in account. */
export function keepForStart(part, value) {
  const id = state.session?.user?.id;
  if (!id || state.me?.id !== id) return;
  try {
    const kept = JSON.parse(localStorage.getItem(START_KEY + id) || "{}");
    kept[part] = value;
    localStorage.setItem(START_KEY + id, JSON.stringify(kept));
  } catch {
    // the phone's storage is full / blocked: the next start just waits for the server
  }
}

/** What is kept for this account ({ me, chats }), or null. */
export function keptForStart(userId) {
  try {
    return userId ? JSON.parse(localStorage.getItem(START_KEY + userId) || "null") : null;
  } catch {
    return null;
  }
}

/** Forget what is kept — every account's, except keepId's. */
export function forgetStart(keepId = null) {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(START_KEY) && key !== START_KEY + keepId) localStorage.removeItem(key);
  }
}

/** A saved Supabase file address (profile photos) as this phone can open it (through the bridge or not). */
export function apiUrl(url) {
  return url && useBridge && url.startsWith(CONFIG.SUPABASE_URL) ? CONFIG.BRIDGE_URL + url.slice(CONFIG.SUPABASE_URL.length) : url;
}

/** The address to save in the database: always the direct one, so it works for everybody. */
export function directUrl(url) {
  return url && CONFIG.BRIDGE_URL && url.startsWith(CONFIG.BRIDGE_URL) ? CONFIG.SUPABASE_URL + url.slice(CONFIG.BRIDGE_URL.length) : url;
}

/** true when the server really answers (its health check says OK); false when blocked, offline or too slow. */
async function reachable(base) {
  const stop = new AbortController();
  // (2G: 15 s — a first connection there takes seconds, and a slow answer is no reason to change the way)
  const timer = setTimeout(() => stop.abort(), slowLine() ? 15000 : 5000);
  try {
    const res = await fetch(`${base}/auth/v1/health`, { headers: { apikey: CONFIG.SUPABASE_KEY }, cache: "no-store", signal: stop.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// web 1.10.12: told just before the page reloads on the other way (auth.js keeps what was typed in a form)
let beforeSwitch = null;
export const whenSwitching = (save) => (beforeSwitch = save);

/** Use the other way from now on: the page reloads (at most once per way and session — never a loop). */
function switchRoute(route) {
  localStorage.setItem("apiRoute", route);
  const key = `routeSwitched:${route}`;
  if (sessionStorage.getItem(key)) return false;
  sessionStorage.setItem(key, "1");
  try {
    beforeSwitch?.();
  } catch {
    // (nothing kept: the page reloads all the same)
  }
  location.reload();
  return true;
}

/**
 * Which way this phone reaches Supabase: directly, or through the bridge (Myanmar).
 * Once a phone needed the bridge it stays on it. (It used to go back to "direct" whenever supabase.co
 * answered one quick check — in Myanmar it does now and then while real requests still fail — so the
 * next start showed "No internet", and switching back was allowed only once per session: stuck until
 * the app was closed. Seen 2026-11-29.) Back to direct only when the bridge itself can't be reached.
 * afterFailure: a request just failed on the current way — look again now (a login showing
 * "No internet" then moves to the bridge and the page reloads). Returns true when the page reloads.
 */
export async function checkRoute({ afterFailure = false } = {}) {
  if (!isConfigured || !CONFIG.BRIDGE_URL) return false;
  if (useBridge) {
    if (await reachable(CONFIG.BRIDGE_URL)) return false;
    // A phone in Myanmar asks the bridge a second time first: one slow moment is no reason to leave it
    // (supabase.co answering a quick check there can mean nothing — real requests still fail, 2026-11-29).
    // Web 1.10.12: but some providers block the bridge itself and let supabase.co through (ATOM,
    // 2026-12-12: login stuck on "Please wait…", no Google button, worked only with a VPN). A bridge
    // that doesn't answer twice gives way to supabase.co when that answers; should real requests then
    // fail there, afterFailure brings the phone back to the bridge (once per session, never a loop).
    if (IN_MYANMAR && await reachable(CONFIG.BRIDGE_URL)) return false;
    return (await reachable(CONFIG.SUPABASE_URL)) ? switchRoute("direct") : false;
  }
  if (!afterFailure && await reachable(CONFIG.SUPABASE_URL)) {
    localStorage.setItem("apiRoute", "direct");
    return false;
  }
  // blocked (or a real request just failed although a quick check may pass): the bridge, if it answers
  if (await reachable(CONFIG.BRIDGE_URL)) return switchRoute("bridge");
  return false;
}

/** The phone has not found its way yet (first start): boot waits for checkRoute() then. */
export const routeKnown = () => localStorage.getItem("apiRoute") !== null || !CONFIG.BRIDGE_URL;

/**
 * Who is logged in.
 * me: { id, username, display_name, phone, avatar_url, show_online, notify_preview }
 */
export const state = {
  session: null,
  me: null,
};

export function usernameToEmail(username) {
  return `${username}@${CONFIG.USERNAME_EMAIL_DOMAIN}`;
}

/** Calls a database function and throws its error, so callers can use try/catch. */
export async function rpc(name, args = {}) {
  const { data, error } = await sb.rpc(name, args);
  if (error) throw error;
  return data;
}

/**
 * People found by what was typed (web 1.9.0 — New chat, choosing people for a group, adding people to
 * a call): a username starting with it, or 9 digits ("731 205 468", spaces allowed) = that Chat ID.
 * Never me. null when too little was typed (less than 2 letters).
 */
export async function findPeople(typed, limit = 20) {
  const text = String(typed || "").trim();
  const handle = text.toLowerCase().replace(/^@/, "").replace(/[^a-z0-9_]/g, "");
  const digits = /^[\d\s-]+$/.test(text) ? text.replace(/\D/g, "") : "";
  const byChatId = /^[1-9]\d{8}$/.test(digits);
  if (!byChatId && handle.length < 2) return null;
  let request = sb.from("profiles").select("id, username, display_name, avatar_url");
  request = byChatId ? request.or(`chat_id.eq.${digits},username.ilike.${digits}*`) : request.ilike("username", `${handle}%`);
  const { data, error } = await request.neq("id", state.me.id).not("username", "is", null).order("username").limit(limit);
  if (error) throw error;
  return data || [];
}

export const PROFILE_COLUMNS ="id, username, display_name, phone, avatar_url, show_online, notify_preview, lang, last_seen_at, chat_id";

export async function loadMe() {
  const me = () => sb.from("profiles").select(PROFILE_COLUMNS).eq("id", state.session.user.id).maybeSingle();
  let { data, error } = await me();
  // a database before 1.8.0 has no chat_id yet: everything else still loads
  if (error && /chat_id/.test(error.message || "")) {
    ({ data, error } = await sb.from("profiles").select(PROFILE_COLUMNS.replace(", chat_id", "")).eq("id", state.session.user.id).maybeSingle());
  }
  if (error) throw error;
  if (data) {
    // web 1.6.2: my number and who may see it live in their own table, which only I can read
    // (PHONE-PRIVACY-PLAN.md). A database without it yet: the number is still in profiles.
    const { data: own, error: phoneError } = await sb.from("profile_phones").select("phone, visibility").eq("user_id", data.id).maybeSingle();
    if (!phoneError) {
      data.phone = own?.phone ?? data.phone ?? null;
      data.phone_visibility = own?.visibility || "contacts";
    }
  }
  state.me = data;
  return data;
}

// Web 1.10.10 (audit #2, #13): what the login server says about this phone's login. Only these answers
// mean the login has really ended — logged out from another device (Settings › Manage devices), the
// account deleted, or the login renewed elsewhere. Anything else (no internet, the server did not answer)
// is not a reason to log anyone out.
const LOGIN_GONE = new Set(["session_not_found", "user_not_found", "refresh_token_not_found", "refresh_token_already_used"]);

/** "ok" (the login is valid), "gone" (it has ended on the server) or "offline" (no clear answer). */
export async function checkLogin() {
  try {
    const { data, error } = await sb.auth.getUser();
    if (!error && data?.user) return "ok";
    return error?.name === "AuthSessionMissingError" || LOGIN_GONE.has(error?.code) ? "gone" : "offline";
  } catch {
    return "offline";
  }
}
