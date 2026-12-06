// Log in, create account, Google sign-in, "forgot password", and picking a username (Google accounts).
import { sb, state, rpc, loadMe, usernameToEmail, checkRoute } from "./db.js";
import { CONFIG } from "./config.js";
import { $, $$, el, errorText, initPasswordEyes, alertDialog, setBusy, toast, isNetworkError } from "./ui.js";
import { t } from "./i18n.js";
import { uploadAvatar } from "./media.js";
import { canInstall, installApp, isStandalone } from "./push.js";
import { renderLoginAccounts } from "./accounts.js";

const USERNAME = /^[a-z0-9_]{3,20}$/;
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

  $("#login-form").addEventListener("submit", login);
  $("#signup-form").addEventListener("submit", signup);
  $("#username-form").addEventListener("submit", completeProfile);
  $("#btn-forgot").addEventListener("click", forgotPassword);
  $("#signup-photo").addEventListener("click", () => pickPhoto());
  $$("[data-google-login]").forEach((button) => button.addEventListener("click", googleLogin));
  $$(".google-area").forEach((area) => (area.hidden = !CONFIG.GOOGLE_LOGIN));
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
  const values = {};
  for (const input of form.querySelectorAll("input[name]")) {
    if (input.type !== "password" && input.type !== "file" && input.value) values[input.name] = input.value;
  }
  sessionStorage.setItem("retryForm", JSON.stringify({ id: form.id, values }));
  const reloading = await checkRoute({ afterFailure: true });
  if (!reloading) sessionStorage.removeItem("retryForm");
  return reloading;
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
  if (!USERNAME.test(username)) return fail(t("errUsername"));
  if (!password) return fail(t("errPasswordEmpty"));

  const button = form.querySelector('[type="submit"]');
  setBusy(button, true);
  try {
    const { error } = await sb.auth.signInWithPassword({ email: usernameToEmail(username), password });
    if (error) {
      const wrong = error.code === "invalid_credentials" || /invalid login/i.test(error.message);
      if (!wrong && isNetworkError(error) && await tryOtherWay(form)) return;
      return fail(wrong ? t("errLogin") : authErrorText(error));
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

// --- Google ---

async function googleLogin() {
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: "select_account" } },
  });
  if (error) toast(errorText(error), 6000);
}

/** Google accounts choose a username once (and give the sign-up code if one is set). */
async function completeProfile(event) {
  event.preventDefault();
  const form = event.target;
  const fail = (message) => (form.querySelector(".form-error").textContent = message);
  fail("");
  const username = form.username.value.trim().toLowerCase();
  const displayName = form.displayName.value.trim();
  if (!displayName) return fail(t("errDisplayName"));
  if (!USERNAME.test(username)) return fail(t("errUsername"));

  const button = form.querySelector('[type="submit"]');
  setBusy(button, true);
  try {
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
