// Log in, create account, Google sign-in, "forgot password", and picking a username (Google accounts).
import { sb, state, rpc, loadMe, usernameToEmail, checkRoute, usingBridge, API_URL, googleAnswer, whenSwitching } from "./db.js";
import { CONFIG } from "./config.js";
import { $, $$, el, errorText, initPasswordEyes, alertDialog, setBusy, toast, isNetworkError } from "./ui.js";
import { t } from "./i18n.js";
import { uploadAvatar } from "./media.js";
import { canInstall, installApp, isStandalone, isNativeApp, appPlugin } from "./push.js";
import { renderLoginAccounts } from "./accounts.js";

const USERNAME = /^[a-z0-9_]{3,20}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^[0-9+() -]{0,20}$/;
let signupPhoto = null;   // File chosen on the sign-up page
let codeRequired = true;   // until the server says otherwise (see refreshSignupCode)

export function initAuth() {
  initPasswordEyes($("#screen-login"));
  initPasswordEyes($("#screen-signup"));

  // Usernames are lowercase without spaces: fix them while typing.
  $$('input[name="username"]').forEach((input) =>
    input.addEventListener("input", () => {
      const fixed = input.value.toLowerCase().replace(/\s+/g, "");
      if (fixed !== input.value) input.value = fixed;
    }));

  // web 1.10.12: the app moves to the other way while a form is being filled in (a start that found its
  // way blocked — db.js checkRoute): what was typed (not the password) comes back after the reload
  whenSwitching(() => {
    const form = $(".auth-screen:not([hidden]) form.auth-form");
    if (form && [...form.querySelectorAll("input[name]")].some((input) => input.type !== "file" && input.value)) keepForm(form);
  });

  $("#login-form").addEventListener("submit", login);
  $("#signup-form").addEventListener("submit", signup);
  $("#username-form").addEventListener("submit", completeProfile);
  // web 1.10.1: "Forgot password?" → a code to the Gmail linked to the account; no Gmail → ask the app owner
  initPasswordEyes($("#screen-reset"));
  $("#btn-forgot").addEventListener("click", () => (location.hash = "#/reset"));
  $("#reset-form").addEventListener("submit", resetSubmit);
  $("#btn-reset-again").addEventListener("click", resetAgain);
  $("#btn-reset-owner").addEventListener("click", forgotPassword);
  $("#signup-photo").addEventListener("click", () => pickPhoto());
  $$("[data-google-login]").forEach((button) => button.addEventListener("click", googleLogin));
  showGoogleButtons();
  $$("[data-show-privacy]").forEach((button) => button.addEventListener("click", showPrivacy));
  // (only on this phone — web 1.9.0; other devices stay logged in)
  $$("[data-logout]").forEach((button) => button.addEventListener("click", () => sb.auth.signOut({ scope: "local" })));
  initInstallLink();
}

/** "Get the app on your phone" on the login page: the browser's own install prompt when it has one
 *  (or the iPhone steps), otherwise the download page (APK, help for Viber/Telegram browsers). */
function initInstallLink() {
  const link = $("#install-link");
  link.href = CONFIG.DOWNLOAD_URL;
  link.closest("p").hidden = isStandalone();   // already running as the installed app
  link.addEventListener("click", (event) => {
    if (!canInstall()) return;   // follow the link to the download page
    event.preventDefault();
    installApp();
  });
}

/**
 * The sign-up code box shows unless the server says no code is needed. (It used to show only after
 * the server said "needed": when that question failed on a weak line, the box stayed hidden and the
 * sign-up could never work — a new phone in Myanmar, 2026-11-29.) No answer: keep it, ask again.
 */
async function refreshSignupCode(tries = 3) {
  try {
    codeRequired = Boolean(await rpc("signup_code_required"));
  } catch (error) {
    codeRequired = true;
    // no answer on this way: maybe it is blocked here (Myanmar) — the bridge, before anything is typed
    if (isNetworkError(error) && navigator.onLine && await checkRoute({ afterFailure: true })) return;
    if (tries > 1) setTimeout(() => refreshSignupCode(tries - 1), 3000);
  }
  $$("[data-signup-code]").forEach((field) => (field.hidden = !codeRequired));
}

/** The server refused the code: make sure the box is there and point to it. */
function askForCode(form) {
  codeRequired = true;
  $$("[data-signup-code]").forEach((field) => (field.hidden = false));
  form.signupCode.focus();
}

export function showLogin() {
  $("#login-form .form-error").textContent = "";
  restoreRetryForm("login-form");
  renderLoginAccounts($("#login-accounts"));   // web 1.9.0: back to an account saved on this phone
}

export function showSignup() {
  $("#signup-form .form-error").textContent = "";
  restoreRetryForm("signup-form");
  refreshSignupCode();
}

export function showUsernameScreen() {
  const form = $("#username-form");
  form.querySelector(".form-error").textContent = "";
  if (!form.displayName.value) form.displayName.value = state.me?.display_name || "";
  refreshSignupCode();
}

/**
 * "No internet" on the way used now: maybe that way is blocked here (Myanmar) — try the other one.
 * True when the page reloads on the other way; what was typed (not the password) comes back then.
 */
async function tryOtherWay(form) {
  if (!navigator.onLine) return false;
  keepForm(form);
  const reloading = await checkRoute({ afterFailure: true });
  if (!reloading) sessionStorage.removeItem("retryForm");
  return reloading;
}

/** What was typed in a form (not passwords or files), for after the reload (restoreRetryForm). */
function keepForm(form) {
  const values = {};
  for (const input of form.querySelectorAll("input[name]")) {
    if (input.type !== "password" && input.type !== "file" && input.value) values[input.name] = input.value;
  }
  sessionStorage.setItem("retryForm", JSON.stringify({ id: form.id, values }));
}

/**
 * Web 1.10.12: a login that gets no answer in time counts as "No internet" (a way blocked here can
 * leave it waiting for ever instead of failing — ATOM, 2026-12-12: "Please wait…" with no end). The
 * request itself goes on: should it still get through, the chats open as usual.
 */
function inTime(promise) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("No answer in time"), { name: "AbortError" })), window.FITA_LOGIN_WAIT || 15000);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** After the switch: fill the form in again and say why (once). */
function restoreRetryForm(formId) {
  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem("retryForm") || "null");
  } catch {
    // unreadable: nothing to restore
  }
  if (!saved || saved.id !== formId) return;
  sessionStorage.removeItem("retryForm");
  const form = document.getElementById(formId);
  for (const [name, value] of Object.entries(saved.values || {})) {
    if (form.elements[name] && form.elements[name].type !== "password") form.elements[name].value = value;
  }
  toast(t("retryOtherWay"), 7000);
  form.querySelector('input[type="password"]')?.focus();
}

// --- log in ---

async function login(event) {
  event.preventDefault();
  const form = event.target;
  const fail = (message) => (form.querySelector(".form-error").textContent = message);
  fail("");
  const username = form.username.value.trim().toLowerCase();
  const password = form.password.value;
  const byEmail = username.includes("@");   // web 1.10.0: a username or an email (EMAIL-LOGIN-PLAN.md)
  if (byEmail ? !EMAIL.test(username) : !USERNAME.test(username)) return fail(t(byEmail ? "errEmail" : "errUsername"));
  if (!password) return fail(t("errPasswordEmpty"));

  const button = form.querySelector('[type="submit"]');
  setBusy(button, true);
  try {
    if (byEmail) return await emailLogin(form, username, password, fail);
    const { error } = await inTime(sb.auth.signInWithPassword({ email: usernameToEmail(username), password }));
    if (error) {
      const wrong = error.code === "invalid_credentials" || /invalid login/i.test(error.message);
      if (!wrong && isNetworkError(error) && await tryOtherWay(form)) return;
      // web 1.10.5 (GOOGLE-PASSWORD-PLAN.md): an account made with Google logs in at its Gmail — the
      // server finds it by the username (and answers "wrong" just the same when it isn't one)
      if (wrong) return await emailLogin(form, username, password, fail, t("errLogin"));
      return fail(authErrorText(error));
    }
    form.password.value = "";
    // app.js (onAuthStateChange) opens the chat list.
  } catch (error) {
    if (isNetworkError(error) && await tryOtherWay(form)) return;
    fail(errorText(error));
  } finally {
    setBusy(button, false);
  }
}

/**
 * Email + password (web 1.10.0): the server function "email-login" finds the account by the email
 * (the Gmail of a linked Google account), logs in itself and gives the login back. A wrong email and a
 * wrong password get the same answer. It goes the same way as everything else (the bridge in Myanmar).
 */
async function emailLogin(form, email, password, fail, wrongText = t("errLoginEmail")) {
  const { data, error } = await inTime(sb.functions.invoke("email-login", { body: { email, password } }));
  if (error) {
    let code = "";
    try {
      code = (await error.context?.json?.())?.error || "";
    } catch {
      // no answer from the function itself (network): below
    }
    if (code === "wrong") return fail(wrongText);
    if (code === "too_many") return fail(t("errTooManyTries"));
    const cause = error.context instanceof Error ? error.context : error;   // (no answer at all: the network error)
    if (!code && isNetworkError(cause) && await tryOtherWay(form)) return;
    return fail(errorText(cause));
  }
  const { error: sessionError } = await sb.auth.setSession(data.session);   // app.js (onAuthStateChange) opens the chats
  if (sessionError) return fail(errorText(sessionError));
  form.password.value = "";
}

// --- create account ---

function pickPhoto() {
  const input = $("#file-avatar");
  input.value = "";
  input.onchange = () => {
    const file = input.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) return toast(t("errImage"));
    signupPhoto = file;
    const img = $("#signup-photo img");
    if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(file);
    img.hidden = false;
  };
  input.click();
}

async function signup(event) {
  event.preventDefault();
  const form = event.target;
  const fail = (message) => (form.querySelector(".form-error").textContent = message);
  fail("");

  const displayName = form.displayName.value.trim();
  const username = form.username.value.trim().toLowerCase();
  const phone = form.phone.value.trim();
  const password = form.password.value;
  const code = form.signupCode.value.trim();
  if (!displayName) return fail(t("errDisplayName"));
  if (!USERNAME.test(username)) return fail(t("errUsername"));
  if (!PHONE.test(phone)) return fail(t("errPhone"));
  if (password.length < 6) return fail(t("errPassword"));
  if (password !== form.password2.value) return fail(t("errPasswordMatch"));

  const button = form.querySelector('[type="submit"]');
  setBusy(button, true);
  try {
    if (!(await rpc("username_available", { name: username }))) return fail(t("errUsernameTaken"));
    if (codeRequired && !code) {
      askForCode(form);
      return fail(t("errSignupCodeEmpty"));
    }
    if (codeRequired && !(await rpc("signup_code_valid", { code }))) {
      askForCode(form);
      return fail(t("errSignupCode"));
    }

    const { data, error } = await sb.auth.signUp({
      email: usernameToEmail(username),
      password,
      options: { data: { username, display_name: displayName, phone, signup_code: code } },
    });
    if (error) {
      if (/database error/i.test(error.message || "")) askForCode(form);   // most likely the code
      if (isNetworkError(error) && await tryOtherWay(form)) return;
      return fail(authErrorText(error));
    }
    // With "Confirm email" switched on, Supabase creates the user but gives no session.
    if (!data.session) return fail(t("errConfirmEmail"));
    localStorage.setItem("showTips", "1");   // a new person: a short welcome with 3 tips (app.js)

    if (signupPhoto) {
      try {
        const url = await uploadAvatar(data.user.id, signupPhoto);
        await sb.from("profiles").update({ avatar_url: url }).eq("id", data.user.id);
        if (state.me?.id === data.user.id) state.me.avatar_url = url;
        document.dispatchEvent(new Event("profilechange"));
      } catch {
        toast(t("errPhotoUpload"));
      }
      signupPhoto = null;
    }
    form.reset();
    $("#signup-photo img").hidden = true;
  } catch (error) {
    if (isNetworkError(error) && await tryOtherWay(form)) return;   // "is the name free?" etc. failed: blocked way
    // web 1.6.3: too many wrong codes lately (someone guessing) — wait a little
    if (/too many tries/i.test(error?.message || "")) return fail(t("errTooManyTries"));
    fail(errorText(error));
  } finally {
    setBusy(button, false);
  }
}

function authErrorText(error) {
  switch (error.code) {
    case "user_already_exists":
    case "email_exists":
      return t("errUsernameTaken");
    case "weak_password":
      return t("errPassword");
    case "email_address_invalid":
      return t("errEmailDomain");
    case "email_not_confirmed":
      return t("errConfirmEmail");
    case "over_request_rate_limit":
    case "over_email_send_rate_limit":
      return t("errTooManyTries");
    case "signup_disabled":
      return t("errSignupDisabled");
  }
  // "Database error saving new user": the profile could not be made (username taken meanwhile, wrong code).
  if (/database error/i.test(error.message)) return t("errSignupFailed");
  return errorText(error);
}

// --- Google (GOOGLE-LOGIN-PLAN.md) ---

/**
 * Google login can be offered here: the app allows it and Supabase has it switched on (asked once in a
 * while, remembered). On the Myanmar bridge the app also needs its Google client ID: Google's usual
 * way back goes through supabase.co, which some providers block there, so Google answers the app
 * itself instead (startGoogle — GOOGLE-LOGIN-PLAN.md §5). Google refuses its login page inside an app's
 * WebView: Fita chat 2.0 (the Android app) asks Android instead (appGoogle — web 1.10.4).
 */
export const googleReady = () => CONFIG.GOOGLE_LOGIN && localStorage.getItem("googleOn") === "1" &&
  (isNativeApp() ? Boolean(appPlugin("SocialLogin") && CONFIG.GOOGLE_CLIENT_ID) : !usingBridge() || Boolean(CONFIG.GOOGLE_CLIENT_ID));

function showGoogleButtons() {
  const show = () => $$(".google-area").forEach((area) => (area.hidden = !googleReady()));
  show();
  if (!CONFIG.GOOGLE_LOGIN || (usingBridge() && !CONFIG.GOOGLE_CLIENT_ID)) return;
  fetch(`${API_URL}/auth/v1/settings`, { headers: { apikey: CONFIG.SUPABASE_KEY }, cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((settings) => {
      if (!settings) return;
      localStorage.setItem("googleOn", settings.external?.google ? "1" : "0");
      show();
    })
    .catch(() => {});   // (no answer: as last time)
}

async function googleLogin() {
  if (isNativeApp()) return appGoogle("login");   // (app.js — onAuthStateChange — opens the chats)
  if (usingBridge()) return startGoogle("login");
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: "select_account" } },
  });
  if (error) toast(errorText(error), 6000);
}

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Google on the bridge (Myanmar): the whole page goes to Google, which comes back to the app itself
 * with an ID token (#id_token=…, taken out of the address at once — db.js googleAnswer); finishGoogle
 * gives it to Supabase through the bridge. No popup (not dependable inside the APK).
 * state: it really is the answer to our own question (nobody can slip their login in);
 * nonce: Supabase takes the token only together with the half kept here — a token alone is useless.
 * mode: "login" (login page) or "link" (Settings › Linked accounts).
 */
export async function startGoogle(mode) {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
  const ask = hex(crypto.getRandomValues(new Uint8Array(24)));   // (our question's number: "state")
  sessionStorage.setItem("googleWay", JSON.stringify({ state: ask, nonce, mode }));
  const params = new URLSearchParams({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    redirect_uri: location.origin + location.pathname.replace(/[^/]*$/, ""),   // the app (…/chat/), as set in Google Cloud
    response_type: "id_token",
    scope: "openid email profile",
    nonce: hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce))),   // (Supabase compares it with the hash of ours)
    state: ask,
    prompt: "select_account",
  });
  location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
}

const sha256Hex = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const googleErrorText = (error) => {
  const taken = error.code === "identity_already_exists" || /already linked/i.test(error.message || "");
  return taken ? t("googleTaken") : isNetworkError(error) ? errorText(error) : t("errGeneric", { msg: error.message || "" });
};

let socialReady = null;

/**
 * Google in Fita chat 2.0, the Android app (web 1.10.4): the app's plugin @capgo/capacitor-social-login asks
 * Android (the phone's Google accounts, no web page) for Google's ID token for our web client ID (the
 * Android clients — package + SHA-1 — in the same Google Cloud project let the app ask). The token goes to
 * Supabase like on the bridge (the nonce: Google gets its hash, Supabase the half kept here).
 * mode: "login" (login page) or "link" (Settings › Linked accounts). True when it worked.
 */
export async function appGoogle(mode) {
  const social = appPlugin("SocialLogin");
  const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
  let token = "";
  try {
    socialReady ||= social.initialize({ google: { webClientId: CONFIG.GOOGLE_CLIENT_ID } });
    await socialReady.catch((error) => {
      socialReady = null;   // (tried again next time)
      throw error;
    });
    const answer = await social.login({ provider: "google", options: { nonce: await sha256Hex(nonce) } });
    token = answer?.result?.idToken || "";
  } catch (error) {
    if (error?.code !== "USER_CANCELLED") toast(t("errGoogleAgain"), 6000);   // (closed the account list: nothing to say)
    return false;
  }
  if (!token) {
    toast(t("errGoogleAgain"), 6000);
    return false;
  }
  const credentials = { provider: "google", token, nonce };
  const { error } = mode === "link" ? await sb.auth.linkIdentity(credentials) : await sb.auth.signInWithIdToken(credentials);
  if (error) {
    toast(googleErrorText(error), 8000);
    return false;
  }
  return true;
}

/**
 * Back from Google on the bridge (app.js boot, before the app opens): log in with the token, or link
 * it to the account logged in now. Returns { mode, session } — session: the login to go on with
 * (null: the one there was) — or null when the answer was not ours.
 */
export async function finishGoogle(current) {
  let way = null;
  try {
    way = JSON.parse(sessionStorage.getItem("googleWay") || "null");
  } catch {
    // unreadable: as if there was none
  }
  sessionStorage.removeItem("googleWay");
  if (!googleAnswer || !way || way.state !== googleAnswer.state) {
    toast(t("errGoogleAgain"), 6000);   // not the answer to our own question: never used
    return null;
  }
  const result = { mode: way.mode, session: null };
  if (googleAnswer.error) {
    // (access_denied: "Cancel" on Google's page — nothing to say)
    if (googleAnswer.error !== "access_denied") toast(t("errGoogleAgain"), 6000);
    return result;
  }
  if (way.mode === "link" && !current) {
    toast(t("errGoogleAgain"), 6000);   // logged out meanwhile: never a new account by mistake
    return result;
  }
  const credentials = { provider: "google", token: googleAnswer.token, nonce: way.nonce };
  const { data, error } = way.mode === "link" ? await sb.auth.linkIdentity(credentials) : await sb.auth.signInWithIdToken(credentials);
  if (error) {
    toast(googleErrorText(error), 8000);
    return result;
  }
  result.session = data?.session || null;
  return result;
}

/**
 * Google accounts choose a username once (and give the sign-up code if one is set) — and a password
 * (web 1.10.5, GOOGLE-PASSWORD-PLAN.md): then the username or the Gmail logs in with it too.
 */
async function completeProfile(event) {
  event.preventDefault();
  const form = event.target;
  const fail = (message) => (form.querySelector(".form-error").textContent = message);
  fail("");
  const username = form.username.value.trim().toLowerCase();
  const displayName = form.displayName.value.trim();
  const password = form.password.value;
  if (!displayName) return fail(t("errDisplayName"));
  if (!USERNAME.test(username)) return fail(t("errUsername"));
  if (password.length < 6) return fail(t("errPassword"));
  if (password !== form.password2.value) return fail(t("errPasswordMatch"));

  const button = form.querySelector('[type="submit"]');
  setBusy(button, true);
  try {
    // the password first (a username taken / a code missing: asked again — the same password is fine then)
    const { error: passwordError } = await sb.auth.updateUser({ password, data: { has_password: true } });
    if (passwordError && passwordError.code !== "same_password") {
      return fail(passwordError.code === "weak_password" ? t("errPassword") : errorText(passwordError));
    }
    await rpc("complete_profile", { p_username: username, p_display_name: displayName, p_code: form.signupCode.value.trim() });
    await loadMe();
    location.replace("#/chats");
  } catch (error) {
    const message = error.message || "";
    if (/taken/i.test(message)) fail(t("errUsernameTaken"));
    else if (/sign-up code/i.test(message)) {
      askForCode(form);
      fail(t("errSignupCode"));
    }
    else if (/invalid username/i.test(message)) fail(t("errUsername"));
    else fail(errorText(error));
  } finally {
    setBusy(button, false);
  }
}

// --- forgot password: a 6-digit code to the Gmail linked to the account (web 1.10.1, PASSWORD-RESET-PLAN.md) ---

let resetEmail = "";   // the Gmail a code was sent to (the second step); empty: the first step

export function showReset() {
  const form = $("#reset-form");
  form.querySelector(".form-error").textContent = "";
  const typed = $('#login-form [name="username"]').value.trim().toLowerCase();
  if (!form.email.value && typed.includes("@")) form.email.value = typed;   // (the Gmail typed on the login page)
  restoreRetryForm("reset-form");
  setResetStep(Boolean(resetEmail));
}

function setResetStep(codeStep) {
  const form = $("#reset-form");
  const button = form.querySelector('[type="submit"]');
  form.querySelector(".reset-code").hidden = !codeStep;
  form.email.readOnly = codeStep;
  button.dataset.i18n = codeStep ? "resetChange" : "resetSend";
  button.textContent = t(button.dataset.i18n);
  $("#btn-reset-again").hidden = !codeStep;
  form.querySelector(".reset-sent").textContent = codeStep ? t("resetSent", { email: resetEmail }) : "";
}

/** Step 1: ask for a code (the same answer whether or not the Gmail has an account). Step 2: code + new password. */
async function resetSubmit(event) {
  event.preventDefault();
  const form = event.target;
  const fail = (message) => (form.querySelector(".form-error").textContent = message);
  fail("");
  const button = form.querySelector('[type="submit"]');
  setBusy(button, true);
  try {
    if (!resetEmail) {
      const email = form.email.value.trim().toLowerCase();
      if (!EMAIL.test(email)) return fail(t("errEmail"));
      const { error } = await sb.functions.invoke("password-reset", { body: { action: "send", email } });
      if (error) return fail(await resetErrorText(error, form));
      resetEmail = email;
      setResetStep(true);
      form.code.focus();
      return;
    }
    const code = form.code.value.replace(/\D/g, "");
    if (code.length !== 6) return fail(t("errResetCode"));
    if (form.password.value.length < 6) return fail(t("errPassword"));
    if (form.password.value !== form.password2.value) return fail(t("errPasswordMatch"));
    const { data, error } = await sb.functions.invoke("password-reset", {
      body: { action: "reset", email: resetEmail, code, password: form.password.value },
    });
    if (error) return fail(await resetErrorText(error, form));
    resetEmail = "";
    form.reset();
    setResetStep(false);
    toast(t("resetDone"), 6000);
    // logged in with the new password at once (app.js opens the chats); other devices were logged out
    const { error: sessionError } = await sb.auth.setSession(data.session);
    if (sessionError) location.replace("#/login");
  } catch (error) {
    if (isNetworkError(error) && await tryOtherWay(form)) return;
    fail(errorText(error));
  } finally {
    setBusy(button, false);
  }
}

async function resetErrorText(error, form) {
  let code = "";
  try {
    code = (await error.context?.json?.())?.error || "";
  } catch {
    // no answer from the function itself (network): below
  }
  if (code === "code") return t("errResetCode");
  if (code === "too_many") return t("errTooManyTries");
  if (code === "mail") return t("errResetMail");
  const cause = error.context instanceof Error ? error.context : error;
  if (!code && isNetworkError(cause) && await tryOtherWay(form)) return "";
  return errorText(cause);
}

/** A new code (another Gmail, or the code did not come): back to the first step. */
function resetAgain() {
  resetEmail = "";
  setResetStep(false);
  $("#reset-form").email.focus();
}

// --- help texts ---

function forgotPassword() {
  alertDialog({ title: t("forgotTitle"), text: t("forgotText") });
}

export function showPrivacy() {
  alertDialog({ title: t("privacyTitle"), text: t("privacyText", { days: CONFIG.MEDIA_KEEP_DAYS }), extra: privacyLink() });
}

/** Link to the full privacy policy web page (the one given to Google Play). */
export function privacyLink() {
  return el("p", { class: "privacy-link" },
    el("a", { href: CONFIG.PRIVACY_URL, target: "_blank", rel: "noopener" }, t("fullPrivacy")));
}
