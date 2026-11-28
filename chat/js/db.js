// The Supabase connection and the logged-in person, shared by every other file.
import { CONFIG } from "./config.js";

export const isConfigured =
  CONFIG.SUPABASE_URL.startsWith("https://") && CONFIG.SUPABASE_KEY.length > 20;

// The way to Supabase: "direct", or through the bridge (a Cloudflare Worker, proxy/worker.js) on
// phones that can't reach supabase.co — some Myanmar internet providers block it (MYANMAR-PLAN.md).
// checkRoute() finds out and remembers it on this phone.
const useBridge = Boolean(CONFIG.BRIDGE_URL) && localStorage.getItem("apiRoute") === "bridge";
export const API_URL = useBridge ? CONFIG.BRIDGE_URL : CONFIG.SUPABASE_URL;

// The login is kept under the same name whichever way is used, so switching never logs anyone out.
const SESSION_KEY = `sb-${new URL(CONFIG.SUPABASE_URL || "https://x.invalid").hostname.split(".")[0]}-auth-token`;

export const sb = isConfigured
  ? window.supabase.createClient(API_URL, CONFIG.SUPABASE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,   // finishes "Continue with Google" when it comes back
        flowType: "pkce",           // returns ?code=... (the #... part of the address is our page router)
        storageKey: SESSION_KEY,
      },
    })
  : null;

/** A saved Supabase file address (profile photos) as this phone can open it (through the bridge or not). */
export function apiUrl(url) {
  return url && useBridge && url.startsWith(CONFIG.SUPABASE_URL) ? CONFIG.BRIDGE_URL + url.slice(CONFIG.SUPABASE_URL.length) : url;
}

/** The address to save in the database: always the direct one, so it works for everybody. */
export function directUrl(url) {
  return url && CONFIG.BRIDGE_URL && url.startsWith(CONFIG.BRIDGE_URL) ? CONFIG.SUPABASE_URL + url.slice(CONFIG.BRIDGE_URL.length) : url;
}

/** true when the server answers at all (any HTTP status); false when blocked, offline or too slow. */
async function reachable(base) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 5000);
  try {
    await fetch(`${base}/auth/v1/health`, { headers: { apikey: CONFIG.SUPABASE_KEY }, cache: "no-store", signal: stop.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Can this phone reach Supabase directly? If not, but the bridge answers, switch to the bridge
 * (the page reloads once). When the direct way works again, switch back (from the next start).
 */
export async function checkRoute() {
  if (!isConfigured || !CONFIG.BRIDGE_URL) return;
  if (await reachable(CONFIG.SUPABASE_URL)) {
    localStorage.setItem("apiRoute", "direct");
    return;
  }
  if (useBridge || !(await reachable(CONFIG.BRIDGE_URL))) return;   // already on the bridge, or simply offline
  localStorage.setItem("apiRoute", "bridge");
  if (!sessionStorage.getItem("routeSwitched")) {
    sessionStorage.setItem("routeSwitched", "1");
    location.reload();
  }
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

export const PROFILE_COLUMNS = "id, username, display_name, phone, avatar_url, show_online, notify_preview, lang, last_seen_at";

export async function loadMe() {
  const { data, error } = await sb.from("profiles").select(PROFILE_COLUMNS).eq("id", state.session.user.id).maybeSingle();
  if (error) throw error;
  state.me = data;
  return data;
}
