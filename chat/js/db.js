// The Supabase connection and the logged-in person, shared by every other file.
import { CONFIG } from "./config.js";

export const isConfigured =
  CONFIG.SUPABASE_URL.startsWith("https://") && CONFIG.SUPABASE_KEY.length > 20;

export const sb = isConfigured
  ? window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,   // finishes "Continue with Google" when it comes back
        flowType: "pkce",           // returns ?code=... (the #... part of the address is our page router)
      },
    })
  : null;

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
