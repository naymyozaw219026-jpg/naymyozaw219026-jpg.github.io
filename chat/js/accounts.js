// More than one account on one phone (web 1.9.0, ME-PAGE-B-PLAN.md 3.4) — up to 3, switched without
// typing the password again. Each account's login is kept only on this phone (localStorage, like the
// login itself). Notifications come only for the account in use: after a switch the app starts again
// and moves this phone's notifications to it (push.onLogin).
//
// A switch: the automatic renewal of the login in use stops (so the copy saved now stays the newest
// one — an older copy would no longer work), that login is saved, the other account's saved login is
// renewed by a separate throw-away connection, written where the app keeps its login, and the app
// starts again (a clean start: nothing of the other account left in memory).
import { sb, state, SESSION_KEY, API_URL } from "./db.js";
import { CONFIG } from "./config.js";
import { $, el, icon, avatar, toast, errorText, isNetworkError, openSheet, closeSheet, confirmDialog, formatChatId } from "./ui.js";
import { t } from "./i18n.js";

const KEY = "fitaAccounts";          // [{ id, username, display_name, avatar_url, chat_id, session }]
const ACTIVE = "fitaActiveAccount";  // the account in use (another open window starts again when it changes)
export const MAX_ACCOUNTS = 3;

function load() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.filter((a) => a && typeof a.id === "string") : [];
  } catch {
    return [];
  }
}

function save(list) {
  if (list.length) localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX_ACCOUNTS)));
  else localStorage.removeItem(KEY);
}

/** The accounts on this phone (the one in use too). */
export const savedAccounts = () => load();
/** The other accounts on this phone that can be opened without the password. */
export const otherAccounts = () => load().filter((a) => a.id !== state.me?.id && a.session?.refresh_token);

export function initAccounts() {
  // the same app open twice (a browser tab): the other one starts again with the new account
  window.addEventListener("storage", (event) => {
    if (event.key === ACTIVE && event.newValue && state.me && event.newValue !== state.me.id) location.reload();
  });
}

/**
 * After logging in (app.js): this account is in the list — with its name and photo for the list, but
 * without a saved login: while in use, the app itself keeps it (and renews it).
 */
export function remember() {
  const me = state.me;
  if (!me) return;
  const entry = { id: me.id, username: me.username, display_name: me.display_name, avatar_url: me.avatar_url, chat_id: me.chat_id || null, session: null };
  save([entry, ...load().filter((a) => a.id !== me.id)]);
  localStorage.setItem(ACTIVE, me.id);
  sessionStorage.removeItem("addingAccount");
}

function forget(id) {
  save(load().filter((a) => a.id !== id));
}

/** The login in use, saved into the list (call after stopping the renewal). */
async function keepCurrentLogin() {
  if (!state.me) return;
  const { data } = await sb.auth.getSession();
  const s = data?.session;
  if (!s?.refresh_token) return;
  save(load().map((a) => (a.id === state.me.id
    ? { ...a, display_name: state.me.display_name, avatar_url: state.me.avatar_url, session: { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at } }
    : a)));
}

/** A throw-away connection to Supabase (keeps nothing, renews nothing, tells no other window). */
function tempClient() {
  return window.supabase.createClient(API_URL, CONFIG.SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "fita-account-switch" },
  });
}

/** A saved login made new (its old copy stops working). Throws when it has ended. */
async function renew(saved) {
  const { data, error } = await tempClient().auth.refreshSession({ refresh_token: saved.refresh_token });
  if (error) throw error;
  if (!data?.session) throw new Error("no session");
  return data.session;
}

/** Ends a login on the server (only that one: this phone, that account). Quietly: best effort. */
async function endLogin(session) {
  try {
    const temp = tempClient();
    const { error } = await temp.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
    if (!error) await temp.auth.signOut({ scope: "local" });
  } catch {
    // offline: it ends by itself when its time is over
  }
}

/** The app starts again, logged in as the account whose login this is. */
function startAs(session, id) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  localStorage.setItem(ACTIVE, id);
  history.replaceState(null, "", location.pathname + location.search + "#/chats");
  location.reload();
}

// ---------------------------------------------------------------------
// Switching, adding, removing
// ---------------------------------------------------------------------

let switching = false;

export async function switchTo(id) {
  const target = load().find((a) => a.id === id);
  if (!target || id === state.me?.id || switching) return;
  if (!target.session?.refresh_token) return loginAgain(target);
  switching = true;
  toast(t("accountSwitching"), 8000);
  await sb.auth.stopAutoRefresh().catch(() => {});
  try {
    await keepCurrentLogin();
    const fresh = await renew(target.session);
    startAs(fresh, target.id);
  } catch (error) {
    switching = false;
    sb.auth.startAutoRefresh().catch(() => {});
    if (isNetworkError(error)) return toast(errorText(error), 6000);
    loginAgain(target);   // its login has ended (password changed, logged out from another phone …)
  }
}

/** A saved account whose login has ended: log in to it again (its name filled in). */
async function loginAgain(target) {
  await confirmDialog({ title: target.display_name, text: t("accountLoginEnded"), ok: t("login"), cancel: t("cancel") })
    .then((ok) => ok && addAccount(target.username));
}

/** "Add account": this account stays saved here; the login page opens for another one. */
export async function addAccount(username = "") {
  const known = load();
  const isKnown = username && known.some((a) => a.username === username);
  if (!isKnown && known.length >= MAX_ACCOUNTS) return toast(t("accountsFull"), 5000);
  await sb.auth.stopAutoRefresh().catch(() => {});
  await keepCurrentLogin().catch(() => {});
  sessionStorage.setItem("addingAccount", username || "1");
  localStorage.removeItem(SESSION_KEY);   // logged out on this screen only: the saved login stays valid
  localStorage.removeItem(ACTIVE);
  history.replaceState(null, "", location.pathname + location.search + "#/login");
  location.reload();
}

/**
 * Log out (Me › Log out): only this account and only on this phone. Another saved account opens
 * instead, if there is one. Returns true when the app starts again with it.
 */
export async function logoutCurrent() {
  const id = state.me?.id;
  const next = otherAccounts()[0];
  if (!next) {
    forget(id);
    localStorage.removeItem(ACTIVE);
    await sb.auth.signOut({ scope: "local" });
    return false;
  }
  await sb.auth.stopAutoRefresh().catch(() => {});
  const { data } = await sb.auth.getSession();
  try {
    const fresh = await renew(next.session);
    if (data?.session) await endLogin(data.session);
    forget(id);
    startAs(fresh, next.id);
    return true;
  } catch {
    forget(next.id);   // that one's login had ended too: an ordinary log out
    forget(id);
    localStorage.removeItem(ACTIVE);
    await sb.auth.signOut({ scope: "local" });
    return false;
  }
}

/** The account was deleted (Security & privacy): out of the list; another saved one opens, if any. */
export async function accountGone(id) {
  forget(id);
  const next = otherAccounts().find((a) => a.id !== id);
  if (!next) return false;
  try {
    startAs(await renew(next.session), next.id);
    return true;
  } catch {
    forget(next.id);
    return false;
  }
}

/** Long press on another account: off this phone (its login here ends). */
async function removeSaved(account) {
  const ok = await confirmDialog({ title: account.display_name, text: t("accountRemoveConfirm"), ok: t("accountRemove"), danger: true });
  if (!ok) return;
  forget(account.id);
  if (account.session?.refresh_token) renew(account.session).then(endLogin, () => {});
  toast(t("accountRemoved"));
}

// ---------------------------------------------------------------------
// The list (Me › Switch account) and the login page
// ---------------------------------------------------------------------

const personOfAccount = (a) => ({ id: a.id, name: a.display_name || a.username || "?", url: a.avatar_url });

/** Me › "Switch account": the accounts on this phone, ✓ = in use, + "Add account". */
export function openSwitcher() {
  const me = state.me;
  const list = load();
  const ordered = [list.find((a) => a.id === me.id) || { id: me.id, display_name: me.display_name, avatar_url: me.avatar_url, chat_id: me.chat_id }, ...list.filter((a) => a.id !== me.id)];
  const rowOf = (a) => {
    const current = a.id === me.id;
    const line = [a.chat_id ? `${t("chatId")}: ${formatChatId(a.chat_id)}` : `@${a.username}`, current ? t("accountInUse") : t("accountTapToSwitch")].join(" · ");
    return el("button", {
      class: `acct-row${current ? " current" : ""}`,
      type: "button",
      "data-account": a.id,
      onclick: async () => {
        await closeSheet();
        if (!current) switchTo(a.id);
      },
      oncontextmenu: (event) => {
        event.preventDefault();
        if (current) return;
        closeSheet().then(() => removeSaved(a));
      },
    },
    avatar(personOfAccount(a)),
    el("span", { class: "acct-text" }, el("b", {}, a.display_name || a.username), el("small", {}, line)),
    current ? icon("check", "acct-check") : null);
  };
  const content = el("div", {},
    el("div", { class: "acct-list" },
      ...ordered.map(rowOf),
      list.length < MAX_ACCOUNTS || !list.some((a) => a.id === me.id)
        ? el("button", {
          class: "acct-row add",
          type: "button",
          "data-account": "add",
          onclick: async () => {
            await closeSheet();
            addAccount();
          },
        }, el("span", { class: "acct-plus" }, icon("plus")),
        el("span", { class: "acct-text" }, el("b", {}, t("addAccount")), el("small", {}, t("addAccountSub", { n: MAX_ACCOUNTS }))))
        : null),
    el("p", { class: "acct-note" }, icon("bell"), t("accountsNote")),
    ordered.length > 1 ? el("p", { class: "acct-note small" }, t("accountsRemoveHint")) : null);
  openSheet({ title: t("switchAccount"), top: content, items: [] });
}

/** On the login page: the accounts saved on this phone — tap one to go back to it. */
export function renderLoginAccounts(box) {
  if (!box) return;
  const list = load().filter((a) => a.session?.refresh_token);
  box.hidden = !list.length;
  box.replaceChildren(...(list.length ? [
    el("p", { class: "login-accounts-title" }, t("accountsOnPhone")),
    ...list.map((a) => el("button", { class: "acct-row", type: "button", "data-account": a.id, onclick: () => switchTo(a.id) },
      avatar(personOfAccount(a), "sm"),
      el("span", { class: "acct-text" }, el("b", {}, a.display_name || a.username), el("small", {}, `@${a.username}`)),
      icon("chevron", "srow-chev"))),
  ] : []));
  const adding = sessionStorage.getItem("addingAccount");
  const name = $("#login-form")?.username;
  if (adding && adding !== "1" && name && !name.value) name.value = adding;
}
