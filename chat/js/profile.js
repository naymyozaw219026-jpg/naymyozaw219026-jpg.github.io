// The "Me" tab and every settings page (#/settings/<page>).
// Web 1.8.0 (ME-PAGE-PLAN.md): Me = my card (photo, name, Chat ID, @username) → Settings, Security &
// privacy, Help & feedback, About → Log out. Nothing was taken away — every old page still opens by its
// address; some things only moved: the phone number → Settings › Phone number, "show when I'm online"
// → Settings, the password → Security & privacy, language / theme / text size → Settings (a quick menu).
import { sb, state, rpc, usingBridge } from "./db.js";
import { CONFIG } from "./config.js";
import {
  $, el, icon, avatar, toast, errorText, confirmDialog, promptDialog, alertDialog, openSheet, shareText, setBusy, setIcon,
  formatChatId, formatListTime,
} from "./ui.js";
import { t, getLang, setLang, LANGUAGES } from "./i18n.js";
import { uploadAvatar, removeOldAvatars, removeMediaFiles, clearUrlCache, isPhoto, canAutoSave, thumbOf } from "./media.js";
import {
  pushState, enablePush, disablePush, installApp, canInstall, isStandalone, isIos, onLogout,
  sendTestNotification, checkForUpdate, notifyRating, myPushEndpoint, isNativeApp, callScreenPermission, allowCallScreen,
} from "./push.js";
import { refreshPresence } from "./presence.js";
import { soundsOn, vibrationOn, ringtoneChoice, messageSoundChoice, previewSound, stopPreview } from "./sounds.js";
import { privacyLink, googleReady, startGoogle, appGoogle } from "./auth.js";
import { shareMyUsername, openChatWith } from "./contacts.js";
import { chatHeadsOn, setChatHeads, isApk, tellApk } from "./chatheads.js";
import { openSwitcher, savedAccounts, otherAccounts, logoutCurrent, accountGone } from "./accounts.js";
import { describeDevice } from "./devices.js";
import { dataSaverMode, setDataSaverMode, dataSaverOn } from "./datasaver.js";

const PHONE = /^[0-9+() -]{0,20}$/;
let currentPage = "";

export function initProfile() {
  $("#profile-photo").addEventListener("click", (event) => {
    event.stopPropagation();   // (not the card: that opens the account page)
    changePhoto();
  });
  $("#profile-chatid").addEventListener("click", (event) => {
    event.stopPropagation();
    copyChatId();
  });
  const meCard = $("#me-card");
  meCard.setAttribute("tabindex", "0");
  meCard.addEventListener("click", () => (location.hash = "#/settings/account"));
  meCard.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target === meCard) {
      event.preventDefault();
      location.hash = "#/settings/account";
    }
  });
  $("#btn-theme-quick").addEventListener("click", toggleTheme);
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", updateThemeButton);
  document.addEventListener("installchange", () => {
    if (!$("#screen-profile").hidden) showProfile();
    if (!$("#screen-settings").hidden && currentPage === "general") showSettingsPage("general");
  });
  updateThemeButton();
}

/** The account has a password: made with a username + password — or made with Google and given one (web 1.10.5). */
const isPasswordAccount = () => (state.session?.user?.app_metadata?.provider || "email") === "email" ||
  state.session?.user?.user_metadata?.has_password === true;
const meAsPerson = () => ({ id: state.me.id, name: state.me.display_name, url: state.me.avatar_url });
const go = (page) => () => (location.hash = `#/settings/${page}`);

async function copyChatId() {
  const id = state.me?.chat_id;
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    toast(t("chatIdCopied"));
  } catch {
    toast(`${t("chatId")}: ${formatChatId(id)}`, 6000);
  }
}

const shareChatId = () => shareText(t("chatIdShare", { id: formatChatId(state.me.chat_id), app: t("appName") }));

// --- light / dark ---

const effectiveTheme = () => document.documentElement.dataset.theme ||
  (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");

function applyTheme(value) {
  if (value) {
    localStorage.setItem("theme", value);
    document.documentElement.dataset.theme = value;
  } else {
    localStorage.removeItem("theme");
    delete document.documentElement.dataset.theme;
  }
  updateThemeButton();
}

/** 🌙 / ☀️ at the top of Me: the other one at once. */
function toggleTheme() {
  applyTheme(effectiveTheme() === "dark" ? "light" : "dark");
}

function updateThemeButton() {
  const button = $("#btn-theme-quick");
  if (button) setIcon(button, effectiveTheme() === "dark" ? "sun" : "moon");
}

function applyTextSize(value) {
  if (value) {
    localStorage.setItem("textSize", value);
    document.documentElement.dataset.textSize = value;
  } else {
    localStorage.removeItem("textSize");
    delete document.documentElement.dataset.textSize;
  }
}

// ---------------------------------------------------------------------
// The lists (Me and the settings pages)
// ---------------------------------------------------------------------

/** One row: icon, label (+ a small line), a value on the right and ›, or a switch. */
function row({ icon: iconName, color = "", label, sub = "", value = "", onClick = null, toggle = null, danger = false, name = "" }) {
  const left = el("span", { class: "srow-icon", style: color ? { color } : null }, icon(iconName));
  const text = el("span", { class: "srow-text" }, el("span", { class: "srow-label" }, label), sub ? el("small", {}, sub) : null);
  if (toggle) {
    const input = el("input", { type: "checkbox", role: "switch" });
    input.checked = Boolean(toggle.checked);
    input.disabled = Boolean(toggle.disabled);
    input.addEventListener("change", () => toggle.onChange(input.checked, input));
    return el("label", { class: "srow", "data-row": name || null }, left, text, el("span", { class: "switch" }, input, el("span")));
  }
  return el("button", { class: `srow${danger ? " danger" : ""}`, type: "button", onclick: onClick, "data-row": name || null },
    left, text, value ? el("span", { class: "srow-value" }, value) : null, danger ? null : icon("chevron", "srow-chev"));
}
const rows = (...items) => el("div", { class: "sgroup" }, ...items.filter(Boolean));
const groupTitle = (text) => el("h3", { class: "sgroup-title" }, text);

// ---------------------------------------------------------------------
// Me tab
// ---------------------------------------------------------------------

export function showProfile() {
  const me = state.me;
  if (!me) return;
  $("#profile-avatar").replaceChildren(avatar(meAsPerson(), "lg"));
  $("#profile-name").textContent = me.display_name;
  const chatId = $("#profile-chatid");
  chatId.hidden = !me.chat_id;   // (a database before 1.8.0 has none)
  chatId.replaceChildren(`${t("chatId")}: ${formatChatId(me.chat_id)}`, icon("copy"));
  chatId.setAttribute("aria-label", t("copyChatId"));
  $("#profile-sub").textContent = me.username ? `@${me.username}` : "";
  forThisAccount();
  const accounts = savedAccounts().length;
  $("#profile-menu").replaceChildren(
    // web 1.9.0 (ME-PAGE-B-PLAN.md): another account on this phone, without the password
    rows(row({ icon: "swap", label: t("switchAccount"), value: accounts > 1 ? t("accountsCount", { n: accounts }) : "", onClick: openSwitcher, name: "switch-account" })),
    rows(
      row({ icon: "gear", label: t("settings"), onClick: go("general"), name: "settings" }),
      row({ icon: "shield", label: t("privacySecurity"), onClick: go("privacy"), name: "privacy" }),
    ),
    rows(
      row({ icon: "help", label: t("helpFeedback"), onClick: go("help"), name: "help" }),
      row({ icon: "lock", color: "#16a34a", label: t("privacyPolicy"), onClick: go("policy"), name: "policy" }),
      row({ icon: "star", color: "#f59e0b", label: t("rateApp"), value: starsText(myRating?.stars), onClick: go("rate"), name: "rate" }),
      row({ icon: "info", label: t("aboutApp"), value: CONFIG.APP_VERSION, onClick: go("about"), name: "about" }),
    ),
    el("button", { class: "me-logout", type: "button", onclick: logout }, icon("logout"), t("logout")),
  );
  updateThemeButton();
  // my stars on the ⭐ row, once known
  if (myRating === undefined) {
    loadMyRating().then(() => !$("#screen-profile").hidden && showProfile(), () => {});
  }
}

const starsText = (n) => (n ? "★".repeat(n) + "☆".repeat(5 - n) : "");

function changePhoto() {
  openSheet({
    title: t("profilePhoto"),
    items: [
      { icon: "image", label: t("choosePhoto"), onClick: pickAvatar },
      state.me.avatar_url ? { icon: "delete", label: t("removePhoto"), danger: true, onClick: removeAvatar } : null,
    ],
  });
}

function pickAvatar() {
  const input = $("#file-avatar");
  input.value = "";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    if (!isPhoto(file)) return toast(t("errImage"));
    toast(t("uploading"));
    try {
      const url = await uploadAvatar(state.me.id, file);
      const { error } = await sb.from("profiles").update({ avatar_url: url }).eq("id", state.me.id);
      if (error) throw error;
      state.me.avatar_url = url;
      document.dispatchEvent(new Event("profilechange"));
      if (!$("#screen-settings").hidden) showSettingsPage(currentPage || "account");
      toast(t("photoSaved"));
    } catch (error) {
      toast(errorText(error));
    }
  };
  input.click();
}

async function removeAvatar() {
  const { error } = await sb.from("profiles").update({ avatar_url: null }).eq("id", state.me.id);
  if (error) return toast(errorText(error));
  state.me.avatar_url = null;
  removeOldAvatars(state.me.id).catch(() => {});
  document.dispatchEvent(new Event("profilechange"));
  if (!$("#screen-settings").hidden) showSettingsPage(currentPage || "account");
}

/**
 * Log out: only this account and only on this phone (web 1.9.0 — before, every device of the account
 * was logged out). Another account saved on this phone opens instead, if there is one.
 */
export async function logout() {
  const next = otherAccounts()[0];
  const ok = await confirmDialog({
    title: t("logout"),
    text: next ? t("logoutConfirmNext", { name: next.display_name }) : t("logoutConfirm"),
    ok: t("logout"),
    danger: true,
  });
  if (!ok) return;
  await onLogout();   // this phone's notifications stop for this account
  await logoutCurrent();
}

// ---------------------------------------------------------------------
// Settings pages
// ---------------------------------------------------------------------

const PAGES = {
  general: ["settings", generalPage],
  phone: ["phoneNumber", phonePage],
  help: ["helpFeedback", helpPage],
  account: ["accountSettings", accountPage],
  notifications: ["notifications", notificationsPage],
  privacy: ["privacySecurity", privacyPage],
  blocked: ["blockedPeople", blockedPage],
  data: ["dataUsage", dataPage],
  appearance: ["languageTheme", appearancePage],
  about: ["aboutApp", aboutPage],
  // web 1.9.0 (ME-PAGE-B-PLAN.md)
  policy: ["privacyPolicy", policyPage],
  rate: ["rateApp", ratePage],
  ratings: ["ratingsTitle", ratingsPage],
  devices: ["manageDevices", devicesPage],
  linked: ["linkedAccounts", linkedPage],
};

export function showSettingsPage(page) {
  currentPage = PAGES[page] ? page : "general";
  const [titleKey, build] = PAGES[currentPage];
  $("#settings-title").textContent = t(titleKey);
  const box = $("#settings-page");
  // Each visit builds into a fresh container: a page that is still loading (the blocked list waits
  // for the server) and finishes after you moved on fills its own detached box, not the new page.
  const content = el("div", { class: "settings-content" });
  box.replaceChildren(content);
  // (a part that is not there — e.g. "install" when installed — is null: left out, never the text "null")
  build({ append: (...parts) => content.append(...parts.filter((part) => part !== null && part !== undefined && part !== false)) });
  box.scrollTop = 0;
}

/** Shows a page again with what changed (only if it is still the page on screen). */
function refreshPage(page) {
  if (!$("#screen-settings").hidden && currentPage === page) {
    const box = $("#settings-page");
    const scroll = box.scrollTop;
    showSettingsPage(page);
    box.scrollTop = scroll;
  }
}

function card(title, ...children) {
  return el("div", { class: "card" }, title ? el("h3", {}, title) : null, ...children);
}

function toggle(label, sub, checked, onChange, disabled = false) {
  const input = el("input", { type: "checkbox", role: "switch" });
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener("change", () => onChange(input.checked, input));
  return el("label", { class: "toggle-row" },
    el("span", { class: "tr-text" }, el("b", {}, label), sub ? el("small", {}, sub) : null),
    el("span", { class: "switch" }, input, el("span")));
}

function radios(name, options, value, onChange) {
  return el("div", { class: "choice" }, ...options.map(([v, label]) => {
    const input = el("input", { type: "radio", name, value: v });
    input.checked = v === value;
    input.addEventListener("change", () => input.checked && onChange(v));
    return el("label", {}, input, " ", label);
  }));
}

function field(label, inputProps) {
  const input = el("input", inputProps);
  return [el("label", { class: "field" }, el("span", {}, label), input), input];
}

// --- Settings (web 1.8.0): chat heads first, then the phone number, then everything else ---

const THEMES = () => [["", t("themeSystem")], ["light", t("themeLight")], ["dark", t("themeDark")]];
const TEXT_SIZES = () => [["", t("textNormal")], ["large", t("textLarge")], ["xlarge", t("textXLarge")]];
const LANGS = LANGUAGES;   // web 1.11.0: the one list in i18n.js (Korean and Thai too)
const labelOf = (options, value) => (options.find(([v]) => v === value) || options[0])[1];

/** Who can see my number, in a few words (the row in Settings). */
function visibilityLabel() {
  const v = state.me.phone_visibility || "contacts";
  return { everyone: t("phoneSeenEveryone"), contacts: t("phoneSeenContacts"), nobody: `${t("phoneSeenNobody")} 🔒` }[v] || t("phoneSeenContacts");
}

function generalPage(box) {
  const me = state.me;
  box.append(
    rows(
      row({
        icon: "heads", label: t("chatHeads"), sub: t("chatHeadsSub"), name: "chat-heads",
        toggle: {
          checked: chatHeadsOn(),
          onChange: (on) => {
            setChatHeads(on);
            if (!on && isApk()) tellApk(false);   // over other apps too (the Android app)
            refreshPage("general");
          },
        },
      }),
      // in the Android app: the heads can also show over other apps, with the app closed (APK 1.4.0)
      isApk() && chatHeadsOn()
        ? row({ icon: "smartphone", label: t("chatHeadsAndroid"), sub: t("chatHeadsAndroidSub"), value: t("chatHeadsAllow"), onClick: () => tellApk(true), name: "chat-heads-android" })
        : null,
    ),
    groupTitle(t("accountGroup")),
    rows(row({
      icon: "smartphone", color: "#16a34a", label: t("phoneNumber"), name: "phone",
      // the number and who sees it on the small line (room for big letters); "not added" on the right
      sub: me.phone ? `${me.phone} · ${visibilityLabel()}` : t("phoneAddSub"), value: me.phone ? "" : t("phoneNotSet"), onClick: go("phone"),
    })),
    rows(
      row({ icon: "bell", label: t("notifications"), sub: t("notificationsSub"), onClick: go("notifications"), name: "notifications" }),
      row({ icon: "data", color: "#16a34a", label: t("dataUsage"), sub: t("dataUsageSub"), onClick: go("data"), name: "data" }),
    ),
    rows(
      row({ icon: "translate", color: "#7c3aed", label: t("language"), value: labelOf(LANGS, getLang()), onClick: pickLanguage, name: "language" }),
      row({ icon: "palette", color: "#ec4899", label: t("theme"), value: labelOf(THEMES(), localStorage.getItem("theme") || ""), onClick: pickTheme, name: "theme" }),
      row({ icon: "textsize", color: "#f97316", label: t("textSize"), value: labelOf(TEXT_SIZES(), localStorage.getItem("textSize") || ""), onClick: pickTextSize, name: "text-size" }),
    ),
    rows(row({
      icon: "online", color: "#22c55e", label: t("showOnline"), sub: t("showOnlineSub"), name: "online",
      toggle: { checked: me.show_online, onChange: setShowOnline },
    })),
    // web 1.9.0: where this account is logged in, and how one can log in to it
    groupTitle(t("deviceGroup")),
    rows(
      row({ icon: "devices", color: "#0ea5e9", label: t("manageDevices"), sub: t("manageDevicesSub"), onClick: go("devices"), name: "devices" }),
      row({ icon: "link", color: "#64748b", label: t("linkedAccounts"), value: t("linkedValue"), onClick: go("linked"), name: "linked" }),
    ),
    !isStandalone() && canInstall()
      ? rows(row({ icon: "install", label: t("installApp"), sub: t("installAppSub"), onClick: installApp, name: "install" }))
      : null,
  );
}

async function setShowOnline(checked, input) {
  input.disabled = true;
  const { error } = await sb.from("profiles").update({ show_online: checked }).eq("id", state.me.id);
  input.disabled = false;
  if (error) {
    input.checked = !checked;
    return toast(errorText(error));
  }
  state.me.show_online = checked;
  refreshPresence();
}

/** A quick menu with the choices; the current one has a ✓. */
function pick(title, options, value, onPick) {
  openSheet({
    title,
    items: options.map(([v, label]) => ({ icon: v === value ? "check" : "", label, onClick: () => onPick(v) })),
  });
}

function pickLanguage() {
  pick(t("language"), LANGS, getLang(), (v) => {
    if (v !== getLang()) changeLanguage(v);
  });
}

/** Web 1.12.0: a language not used before is downloaded first (~15 KB) — without internet it stays as it is. */
async function changeLanguage(code) {
  if (!(await setLang(code))) toast(t("langNeedsInternet"), 5000);
  document.dispatchEvent(new Event("langchange"));   // (the page is drawn again — in the new language)
}

function pickTheme() {
  pick(t("theme"), THEMES(), localStorage.getItem("theme") || "", (v) => {
    applyTheme(v);
    refreshPage("general");
  });
}

function pickTextSize() {
  pick(t("textSize"), TEXT_SIZES(), localStorage.getItem("textSize") || "", (v) => {
    applyTextSize(v);
    refreshPage("general");
  });
}

// --- Phone number (Settings › Phone number): the number and who can see it ---

function phonePage(box) {
  const me = state.me;
  const [phoneField, phoneInput] = field(t("phoneNumber"), { value: me.phone || "", maxlength: 20, type: "tel", autocomplete: "tel", placeholder: "+95 9 ..." });
  const save = el("button", { class: "btn primary", type: "submit" }, t("saveChanges"));
  const form = el("form", {
    onsubmit: async (event) => {
      event.preventDefault();
      const phone = phoneInput.value.trim();
      if (!PHONE.test(phone)) return toast(t("errPhone"));
      if ((phone || null) === (me.phone || null)) return toast(t("saved"));
      setBusy(save, true);
      // the number goes to its own private table (web 1.6.2)
      const { error } = await sb.rpc("set_my_phone", { p_phone: phone });
      setBusy(save, false);
      if (error) return toast(errorText(error));
      me.phone = phone || null;
      document.dispatchEvent(new Event("profilechange"));
      toast(t("saved"));
      refreshPage("phone");
    },
  }, phoneField, save);
  box.append(card(t("phoneNumber"), form), phoneVisibilityCard());
}

// web 1.6.2: who can see my phone number — the server itself keeps it from everyone else
function phoneVisibilityCard() {
  return card(t("phoneVisibility"),
    radios("phone-visibility", [["everyone", t("phoneEveryone")], ["contacts", t("phoneContacts")], ["nobody", t("phoneNobody")]],
      state.me.phone_visibility || "contacts", async (choice) => {
        try {
          await rpc("set_phone_visibility", { p_visibility: choice });
          state.me.phone_visibility = choice;
          document.dispatchEvent(new Event("profilechange"));
          toast(t("saved"));
        } catch (error) {
          toast(errorText(error));
        }
      }),
    el("p", { class: "note" }, state.me.phone ? t("phoneVisibilityNote") : t("phoneNoneYet")));
}

// --- Account (tap on my card): photo, name, Chat ID, username ---

function accountPage(box) {
  const me = state.me;
  const [nameField, nameInput] = field(t("fullName"), { value: me.display_name, maxlength: 40, autocomplete: "name" });
  const save = el("button", { class: "btn primary", type: "submit" }, t("saveChanges"));

  const form = el("form", {
    onsubmit: async (event) => {
      event.preventDefault();
      const name = nameInput.value.trim();
      if (!name) return toast(t("errDisplayName"));
      if (name === me.display_name) return toast(t("saved"));
      setBusy(save, true);
      const { error } = await sb.from("profiles").update({ display_name: name }).eq("id", me.id);
      setBusy(save, false);
      if (error) return toast(errorText(error));
      me.display_name = name;
      document.dispatchEvent(new Event("profilechange"));
      toast(t("saved"));
    },
  },
  el("div", { class: "user-hero" },
    avatar(meAsPerson(), "lg"),
    el("button", { class: "link-btn", type: "button", onclick: changePhoto }, t("changePhoto"))),
  nameField, save);

  box.append(
    card(t("profile"), form),
    me.chat_id
      ? card(t("chatId"),
        el("p", { class: "big-id" }, formatChatId(me.chat_id)),
        el("p", { class: "note" }, t("chatIdNote")),
        el("div", { class: "btn-row" },
          el("button", { class: "btn", type: "button", onclick: copyChatId }, icon("copy"), t("copy")),
          el("button", { class: "btn", type: "button", onclick: shareChatId }, icon("share"), t("shareChatId"))))
      : null,
    card(t("username"),
      el("p", { style: { fontSize: "1.3rem", fontWeight: "800" } }, `@${me.username}`),
      el("p", { class: "note" }, t("usernameNote")),
      el("button", { class: "btn", type: "button", onclick: shareMyUsername, style: { marginTop: "12px" } }, icon("share"), t("shareUsername"))),
  );
}

/**
 * Change the password — or, for an account made with Google that has none (web 1.10.5,
 * GOOGLE-PASSWORD-PLAN.md), give it one: then its username or Gmail logs in with it too.
 */
async function changePassword() {
  const adding = !isPasswordAccount();
  const title = t(adding ? "setPassword" : "changePassword");
  const first = await promptDialog({ title, label: t("newPassword"), type: "password", ok: t("next") });
  if (first === null) return;
  if (first.length < 6) return toast(t("errPassword"));
  const second = await promptDialog({ title, label: t("confirmPassword"), type: "password", ok: t("save") });
  if (second === null) return;
  if (first !== second) return toast(t("errPasswordMatch"));
  const { error } = await sb.auth.updateUser({ password: first, data: { has_password: true } });
  if (error) return toast(error.code === "same_password" ? t("errSamePassword") : errorText(error));
  toast(t(adding ? "passwordSet" : "passwordChanged"));
  if (adding && currentPage) refreshPage(currentPage);
}

// --- Notifications ---

async function notificationsPage(box) {
  const status = await pushState();
  const callScreen = await callScreenPermission();   // (the Android app 2.0 only; null elsewhere)
  const pushNote = {
    unsupported: isIos() && !isStandalone() ? t("pushIosInstallFirst") : t("pushUnsupported"),
    denied: t("pushBlockedNote"),
    on: t("pushOnNote"),
    off: t("pushOffNote"),
  }[status];

  const testButton = el("button", {
    class: "btn",
    type: "button",
    onclick: async () => {
      setBusy(testButton, true);
      try {
        const result = await sendTestNotification();
        toast(result?.sent ? t("testSent") : t("testNoDevices"), 5000);
      } catch (error) {
        toast(t("testFailed", { msg: error.message || error }), 7000);
      } finally {
        setBusy(testButton, false);
      }
    },
  }, icon("bell"), t("sendTest"));
  testButton.hidden = status !== "on";

  box.append(
    card(t("notifications"),
      toggle(t("pushNotifications"), pushNote, status === "on", async (checked, input) => {
        input.disabled = true;
        const ok = checked ? await enablePush() : (await disablePush(), true);
        if (!$("#screen-settings").hidden) showSettingsPage("notifications");
        if (ok) toast(checked ? t("pushTurnedOn") : t("pushTurnedOff"));
      }, status === "unsupported" || status === "denied"),
      toggle(t("showPreview"), t("showPreviewSub"), state.me.notify_preview, async (checked) => {
        const { error } = await sb.from("profiles").update({ notify_preview: checked }).eq("id", state.me.id);
        if (error) return toast(errorText(error));
        state.me.notify_preview = checked;
      })),
    // web 1.10.5, the Android app 2.0: a call coming while the app is closed fills the screen (Android 14+ asks)
    ...(callScreen ? [card(t("callScreen"),
      el("p", { class: "note", "data-call-screen": callScreen }, t(callScreen === "granted" ? "callScreenOn" : "callScreenOff")),
      callScreen === "granted" ? null : el("button", {
        class: "btn", type: "button", "data-row": "call-screen-allow",
        onclick: async () => {
          await allowCallScreen();
          if (!$("#screen-settings").hidden) showSettingsPage("notifications");
        },
      }, icon("phone"), t("callScreenAllow")),
      el("p", { class: "note" }, t("callScreenXiaomi")))] : []),
    card(t("inApp"),
      toggle(t("sounds"), t("soundsSub"), soundsOn(), (checked) => localStorage.setItem("sounds", checked ? "on" : "off")),
      toggle(t("vibration"), t("vibrationSub"), vibrationOn(), (checked) => localStorage.setItem("vibrate", checked ? "on" : "off"))),
    card(t("ringtone"),
      radios("ringtone", [["marimba", t("toneMarimba")], ["bells", t("toneBells")], ["modern", t("toneModern")], ["melody", t("toneMelody")], ["classic", t("toneClassic")]],
        ringtoneChoice(), (v) => {
          localStorage.setItem("ringtone", v);
          previewSound("ringtone", v);   // hear it right away
        }),
      el("p", { class: "note" }, t("ringtoneNote"))),
    card(t("messageSound"),
      radios("messageSound", [["chime", t("msgChime")], ["pop", t("msgPop")], ["ding", t("msgDing")], ["bubble", t("msgBubble")], ["soft", t("msgSoft")], ["none", t("msgNone")]],
        messageSoundChoice(), (v) => {
          localStorage.setItem("messageSound", v);
          if (v !== "none") previewSound("message", v);
        })),
    card("", testButton, el("p", { class: "note" }, t("testNote"))),
  );
}

// a sound being tried out stops when leaving the page
window.addEventListener("hashchange", stopPreview);

// --- Security & privacy ---

async function privacyPage(box) {
  const { count } = await sb.from("blocks").select("blocked_id", { count: "exact", head: true });
  box.append(
    phoneVisibilityCard(),
    rows(
      row({ icon: "block", color: "#ef4444", label: t("blockedPeople"), value: t("blockedCount", { n: count || 0 }), onClick: go("blocked"), name: "blocked" }),
      isPasswordAccount()
        ? row({ icon: "key", color: "#f59e0b", label: t("changePassword"), sub: t("passwordNote"), onClick: changePassword, name: "password" })
        // made with Google, no password yet: give it one (web 1.10.5)
        : row({ icon: "key", color: "#f59e0b", label: t("setPassword"), sub: t("setPasswordSub"), onClick: changePassword, name: "password" }),
      row({ icon: "devices", color: "#0ea5e9", label: t("logoutOthers"), sub: t("logoutOthersSub"), onClick: logoutOtherDevices, name: "logout-others" }),
    ),
    card(t("yourData"),
      el("div", { class: "prose" }, el("p", {}, t("dataStoredNote", { days: CONFIG.MEDIA_KEEP_DAYS }))),
      el("button", { class: "btn", type: "button", onclick: go("policy"), style: { marginTop: "12px" } }, icon("lock"), t("privacyPolicy"))),
    card(t("dangerZone"),
      el("button", { class: "btn danger", type: "button", onclick: deleteAccount }, icon("delete"), t("deleteAccount")),
      el("p", { class: "note" }, t("deleteAccountNote"))),
  );
}

/**
 * A lost phone, or a device you don't know: every other login of this account ends (their next
 * request needs the password again) and those devices get no more notifications. This one stays.
 */
async function logoutOtherDevices() {
  const ok = await confirmDialog({ title: t("logoutOthers"), text: t("logoutOthersConfirm"), ok: t("logoutOthersOk"), danger: true });
  if (!ok) return;
  try {
    const { error } = await sb.auth.signOut({ scope: "others" });
    if (error) throw error;
    const mine = await myPushEndpoint();   // (this phone's: a browser's subscription or the app's FCM token)
    const { data } = await sb.from("push_subscriptions").select("endpoint");
    await Promise.all((data || []).filter((s) => s.endpoint !== mine)
      .map((s) => rpc("remove_push_subscription", { p_endpoint: s.endpoint }).catch(() => {})));
    toast(t("logoutOthersDone"));
  } catch (error) {
    toast(errorText(error));
  }
}

async function blockedPage(box) {
  const { data, error } = await sb
    .from("blocks")
    .select("blocked_id, created_at, person:profiles!blocks_blocked_id_fkey(id, username, display_name, avatar_url)")
    .order("created_at", { ascending: false });
  if (error) {
    box.append(el("p", { class: "hint" }, errorText(error)));
    return;
  }
  if (!data.length) {
    box.append(el("div", { class: "empty-state" }, icon("block"), el("p", {}, t("noBlocked"))));
    return;
  }
  box.append(el("ul", { class: "list card" }, ...data.map((row) => {
    const p = row.person || { id: row.blocked_id, display_name: "?", username: "" };
    return el("li", { class: "row" },
      avatar({ id: p.id, name: p.display_name, url: p.avatar_url }, "sm"),
      el("div", { class: "row-main" },
        el("div", { class: "row-top" }, el("span", { class: "row-name" }, p.display_name)),
        el("div", { class: "row-bottom" }, el("span", { class: "row-sub" }, `@${p.username}`))),
      el("button", {
        class: "btn small",
        type: "button",
        onclick: async () => {
          const { error: e } = await sb.from("blocks").delete().eq("blocker_id", state.me.id).eq("blocked_id", row.blocked_id);
          if (e) return toast(errorText(e));
          toast(t("unblocked"));
          showSettingsPage("blocked");
        },
      }, t("unblock")));
  })));
}

async function deleteAccount() {
  const ok = await confirmDialog({ title: t("deleteAccount"), text: t("deleteAccountConfirm"), ok: t("continue"), danger: true });
  if (!ok) return;
  // web 1.10.2: type DELETE (any case) — the red button works only then (it used to be the username)
  const typed = await promptDialog({
    title: t("deleteAccount"),
    text: t("typeDeleteToDelete"),
    label: "DELETE",
    ok: t("deleteForever"),
    mustType: "DELETE",
    maxlength: 20,
  });
  if (typed === null || typed.trim().toUpperCase() !== "DELETE") return;
  toast(t("deletingAccount"), 8000);
  try {
    // Remove my photos/videos and profile photos first (files are not removed with the account).
    const { data } = await sb.from("messages").select("media_path, meta").eq("sender_id", state.me.id).not("media_path", "is", null).limit(1000);
    await removeMediaFiles((data || []).flatMap((m) => [m.media_path, m.meta?.poster_path, m.meta?.thumb ? thumbOf(m.media_path) : null])).catch(() => {});
    await removeOldAvatars(state.me.id).catch(() => {});
    await onLogout();
    const id = state.me.id;
    await rpc("delete_my_account");
    toast(t("accountDeleted"), 6000);
    if (await accountGone(id)) return;   // web 1.9.0: another account saved on this phone opens
    await sb.auth.signOut({ scope: "local" });
  } catch (error) {
    toast(errorText(error), 6000);
  }
}

// --- Help & feedback (web 1.8.0) ---

const canContactTeam = () => Boolean(CONFIG.SUPPORT_ID) && state.me?.id !== CONFIG.SUPPORT_ID;

function helpPage(box) {
  box.append(
    rows(
      row({ icon: "book", label: t("helpHowTo"), sub: t("helpHowToSub"), onClick: () => alertDialog({ title: t("tipsTitle"), text: t("tipsText") }), name: "how-to" }),
      row({ icon: "wrench", color: "#f97316", label: t("helpTrouble"), sub: t("helpTroubleSub"), onClick: () => alertDialog({ title: t("helpTrouble"), text: t("helpTroubleText") }), name: "trouble" }),
    ),
    rows(
      canContactTeam()
        ? row({ icon: "chat", color: "#22c55e", label: t("helpContact"), sub: t("helpContactSub"), onClick: contactTeam, name: "contact" })
        : null,
      row({ icon: "flag", color: "#ef4444", label: t("helpRules"), sub: t("helpRulesSub"), onClick: showRules, name: "rules" }),
    ),
  );
}

/** "Write to the Fita team": the chat with the app's owner. */
async function contactTeam() {
  try {
    const { data, error } = await sb.from("profiles").select("id").eq("id", CONFIG.SUPPORT_ID).maybeSingle();
    if (error) throw error;
    if (!data) return toast(t("helpContactMissing"));
    await openChatWith(data.id);
  } catch (error) {
    toast(errorText(error));
  }
}

function showRules() {
  alertDialog({
    title: t("helpRules"),
    text: t("helpRulesText"),
    extra: el("a", { class: "btn", href: CONFIG.TERMS_URL, target: "_blank", rel: "noopener", style: { marginTop: "12px" } }, icon("flag"), t("termsOfUse")),
  });
}

// --- Data usage ---

function dataPage(box) {
  // web 1.10.17 (LOW-DATA-PLAN.md D): data saver — automatic on a 2G line, or always / never
  const now = el("p", { class: "note", "data-saver-now": "" });
  const showNow = () => (now.textContent = t("dataSaverNow", { state: t(dataSaverOn() ? "dataSaverIsOn" : "dataSaverIsOff") }));
  showNow();
  box.append(
    card(t("dataSaver"),
      radios("dataSaver", [["auto", t("dataSaverAuto")], ["on", t("dataSaverOn")], ["off", t("dataSaverOff")]],
        dataSaverMode(), (v) => {
          setDataSaverMode(v);
          showNow();
        }),
      now,
      el("p", { class: "note" }, t("dataSaverNote"))),
    card(t("autoDownload"),
      radios("autoDownload", [["always", t("always")], ["wifi", t("wifiOnly")], ["never", t("never")]],
        localStorage.getItem("autoDownload") || "always", (v) => localStorage.setItem("autoDownload", v)),
      el("p", { class: "note" }, t("autoDownloadNote"))),
    card(t("photoQuality"),
      radios("photoQuality", [["standard", t("qualityStandard")], ["high", t("qualityHigh")]],
        localStorage.getItem("photoQuality") || "standard", (v) => localStorage.setItem("photoQuality", v))),
    // web 1.10.9 (the user: "Auto save settings ပါထည့်"): only in the Android app (it can save into the Gallery)
    ...(canAutoSave() ? [card(t("autoSave"),
      toggle(t("autoSavePhotos"), null, localStorage.getItem("autoSavePhotos") === "1", (on) => localStorage.setItem("autoSavePhotos", on ? "1" : "0")),
      toggle(t("autoSaveVideos"), t("autoSaveVideosSub"), localStorage.getItem("autoSaveVideos") === "1", (on) => localStorage.setItem("autoSaveVideos", on ? "1" : "0")),
      el("p", { class: "note", "data-auto-save": "" }, t("autoSaveNote")))] : []),
    card(t("storage"),
      el("div", { class: "prose" },
        el("p", {}, t("storageNote", { days: CONFIG.MEDIA_KEEP_DAYS, mb: CONFIG.MAX_VIDEO_MB }))),
      el("button", {
        class: "btn",
        type: "button",
        style: { marginTop: "12px" },
        onclick: async () => {
          clearUrlCache();
          await checkForUpdate();
        },
      }, icon("delete"), t("clearCache"))),
  );
}

// --- Language & theme (the old page; Settings now has a quick menu for each) ---

function appearancePage(box) {
  box.append(
    card(t("language"),
      radios("lang-settings", LANGS, getLang(), (v) => changeLanguage(v))),
    card(t("theme"),
      radios("theme", THEMES(), localStorage.getItem("theme") || "", applyTheme)),
    card(t("textSize"),
      radios("textSize", TEXT_SIZES(), localStorage.getItem("textSize") || "", applyTextSize)),
  );
}

// --- About ---

function aboutPage(box) {
  box.append(
    card("",
      el("div", { class: "about-logo" },
        el("img", { src: "icons/icon-192.png", alt: "" }),
        el("h2", {}, CONFIG.APP_NAME),
        el("p", {}, t("tagline")),
        el("p", {}, `${t("version")} ${CONFIG.APP_VERSION}`))),
    card(t("features"),
      el("div", { class: "prose" }, el("p", {}, t("featuresText")))),
    card(t("installTitle"),
      el("div", { class: "prose" }, el("p", {}, isIos() ? t("installIos") : t("installAndroid"))),
      !isStandalone() && canInstall()
        ? el("button", { class: "btn primary", type: "button", onclick: installApp, style: { marginTop: "12px" } }, icon("install"), t("installApp"))
        : null),
    card(t("privacyTitle"),
      el("div", { class: "prose" }, el("p", {}, t("privacyText", { days: CONFIG.MEDIA_KEEP_DAYS }))),
      el("button", { class: "btn", type: "button", onclick: go("policy"), style: { marginTop: "12px" } }, icon("lock"), t("privacyPolicy")),
      // web 1.6.3: terms of use (what is not allowed, reports, blocking)
      el("a", { class: "btn", href: CONFIG.TERMS_URL, target: "_blank", rel: "noopener", style: { marginTop: "12px" } }, icon("flag"), t("termsOfUse"))),
    card("",
      el("button", { class: "btn", type: "button", onclick: checkForUpdate }, icon("download"), t("checkUpdates")),
      el("button", { class: "btn", type: "button", onclick: () => shareText(CONFIG.PLAY_URL, t("linkCopied")) }, icon("share"), t("shareApp"))),
  );
}

// ---------------------------------------------------------------------
// Web 1.9.0 (ME-PAGE-B-PLAN.md): Privacy policy, ⭐ rating, devices, linked accounts
// ---------------------------------------------------------------------

let cacheFor = "";        // the account the two answers below belong to
let myRating;             // undefined = not asked yet; null = none given
let owner;                // undefined = not asked yet; true when I am the app owner (app_admins)

/** Another account (switched, or logged in after a log out): nothing remembered from the last one. */
function forThisAccount() {
  if (state.me?.id === cacheFor) return;
  cacheFor = state.me?.id || "";
  myRating = undefined;
  owner = undefined;
}

async function loadMyRating() {
  forThisAccount();
  const { data, error } = await sb.from("app_ratings").select("stars, comment").eq("user_id", state.me.id).maybeSingle();
  myRating = error ? null : data || null;   // (a database before 1.9.0: no ⭐ yet)
  return myRating;
}

async function isOwner() {
  forThisAccount();
  if (owner === undefined) owner = Boolean(await rpc("is_app_admin").catch(() => false));
  return owner;
}

// --- Privacy policy: the website's page (the one given to Google Play), here in the app's language ---

async function policyPage(box) {
  const wait = el("p", { class: "hint center" }, t("pleaseWait"));
  box.append(wait);
  try {
    const response = await fetch(CONFIG.PRIVACY_URL, { cache: "no-cache" });
    if (!response.ok) throw new Error(String(response.status));
    const doc = new DOMParser().parseFromString(await response.text(), "text/html");
    // the policy page is in Burmese and English: Korean and Thai read the English one (web 1.11.0)
    const part = doc.querySelector(`[data-policy-lang="${getLang()}"]`) || doc.querySelector('[data-policy-lang="en"]') || doc.querySelector("[data-policy-lang]");
    if (!part) throw new Error("no policy");
    wait.replaceWith(el("article", { class: "policy" }, ...policyNodes(part.childNodes)));
  } catch {
    // no internet (and not kept yet): the short version
    wait.replaceWith(card("",
      el("div", { class: "prose" }, el("p", {}, t("privacyText", { days: CONFIG.MEDIA_KEEP_DAYS }))),
      privacyLink()));
  }
}

/** Only text, headings, paragraphs, lists, bold and links (web / email) from the policy page. */
function policyNodes(nodes) {
  const out = [];
  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(node.textContent);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.hasAttribute("data-app-skip")) continue;
    const tag = node.tagName.toLowerCase();
    const inside = policyNodes(node.childNodes);
    if (tag === "a") {
      const href = node.getAttribute("href") || "";
      out.push(/^(https?:|mailto:)/i.test(href) ? el("a", { href, target: "_blank", rel: "noopener" }, ...inside) : inside);
    } else if (tag === "h1" || tag === "h2" || tag === "h3") {
      out.push(el(tag === "h1" ? "h2" : "h3", {}, ...inside));
    } else if (["p", "ul", "ol", "li", "b", "strong", "em", "br"].includes(tag)) {
      out.push(el(tag, { class: node.classList.contains("updated") ? "updated" : null }, ...inside));
    } else {
      out.push(inside);   // anything else: just what is written in it
    }
  }
  return out;
}

// --- ⭐ Rate the app (everyone) / the ratings (the app owner) ---

const RATE_WORDS = ["rate1", "rate2", "rate3", "rate4", "rate5"];
const starsLine = (n) => el("span", { class: "stars-line", role: "img", "aria-label": t("rateStars", { n }) },
  ...[1, 2, 3, 4, 5].map((i) => icon("star", i <= n ? "on" : "")));

async function ratePage(box) {
  const mine = myRating === undefined ? await loadMyRating().catch(() => null) : myRating;
  let stars = mine?.stars || 0;
  const word = el("p", { class: "rate-word" });
  const comment = el("textarea", { class: "rate-comment", maxlength: 500, rows: 4, placeholder: t("rateCommentHint"), "aria-label": t("rateCommentHint") });
  comment.value = mine?.comment || "";
  const send = el("button", { class: "btn primary", type: "button", "data-action": "send" }, t(mine ? "rateUpdate" : "rateSend"));
  send.disabled = !stars;
  const starButtons = [1, 2, 3, 4, 5].map((n) =>
    el("button", { class: "rate-star", type: "button", "data-stars": n, "aria-label": t("rateStars", { n }), onclick: () => choose(n) }, icon("star")));
  function choose(n) {
    stars = n;
    starButtons.forEach((button, i) => {
      button.classList.toggle("on", i < n);
      button.setAttribute("aria-pressed", i < n ? "true" : "false");
    });
    word.textContent = t(RATE_WORDS[n - 1]);
    send.disabled = false;
  }
  send.addEventListener("click", async () => {
    if (!stars) return;
    setBusy(send, true);
    try {
      await rpc("rate_app", { p_stars: stars, p_comment: comment.value, p_version: CONFIG.APP_VERSION });
      myRating = { stars, comment: comment.value.trim() || null };
      notifyRating();   // the app owner's phone is told
      toast(t("rateThanks"));
      send.dataset.label = t("rateUpdate");
    } catch (error) {
      toast(errorText(error));
    } finally {
      setBusy(send, false);
    }
  });
  box.append(card("",
    el("div", { class: "rate-card" },
      el("img", { class: "rate-logo", src: "icons/icon-192.png", alt: "" }),
      el("h2", {}, t("rateQuestion")),
      el("div", { class: "rate-stars", role: "group", "aria-label": t("rateApp") }, ...starButtons),
      word, comment, send,
      el("p", { class: "note" }, t("rateWhoSees")))));
  if (stars) choose(stars);
  if (await isOwner()) {
    box.append(rows(row({ icon: "star", color: "#f59e0b", label: t("ratingsTitle"), sub: t("ratingsOwnerSub"), onClick: go("ratings"), name: "ratings" })));
  }
}

async function ratingsPage(box) {
  if (!(await isOwner())) {
    box.append(el("p", { class: "hint center" }, t("ratingsOwnerOnly")));
    return;
  }
  const { data, error } = await sb.from("app_ratings")
    .select("user_id, stars, comment, app_version, updated_at, person:profiles(id, display_name, avatar_url)")
    .order("updated_at", { ascending: false });
  if (error) {
    box.append(el("p", { class: "hint" }, errorText(error)));
    return;
  }
  const list = data || [];
  const average = list.length ? list.reduce((sum, r) => sum + r.stars, 0) / list.length : 0;
  const counts = [5, 4, 3, 2, 1].map((n) => [n, list.filter((r) => r.stars === n).length]);
  const most = Math.max(1, ...counts.map(([, c]) => c));
  box.append(
    el("p", { class: "owner-badge" }, t("ratingsOwnerBadge")),
    el("div", { class: "card ratings-summary" },
      el("div", { class: "ratings-average" },
        el("b", {}, list.length ? average.toFixed(1) : "–"), starsLine(Math.round(average)), el("small", {}, t("ratingsCount", { n: list.length }))),
      el("div", { class: "ratings-bars" }, ...counts.map(([n, c]) =>
        el("div", { class: "ratings-bar" }, el("span", {}, `${n}★`), el("i", {}, el("b", { style: { width: `${(c / most) * 100}%` } })), el("small", {}, String(c)))))),
    list.length
      ? el("div", { class: "sgroup ratings-list" }, ...list.map((r) =>
        el("div", { class: "rating-item" },
          avatar({ id: r.user_id, name: r.person?.display_name || "?", url: r.person?.avatar_url }, "sm"),
          el("div", { class: "rating-main" },
            el("div", { class: "rating-top" }, el("b", {}, r.person?.display_name || "?"), el("small", {}, formatListTime(new Date(r.updated_at)))),
            starsLine(r.stars),
            r.comment ? el("p", {}, r.comment) : null))))
      : el("p", { class: "hint center" }, t("ratingsNone")));
}

// --- Manage devices: where this account is logged in; log one out ---

function timeAgo(when) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(when).getTime()) / 60000));
  if (!Number.isFinite(minutes) || minutes < 2) return t("agoNow");
  if (minutes < 60) return t("agoMinutes", { n: minutes });
  if (minutes < 48 * 60) return t("agoHours", { n: Math.round(minutes / 60) });
  return t("agoDays", { n: Math.round(minutes / 1440) });
}

async function devicesPage(box) {
  let list;
  try {
    list = (await rpc("my_devices")) || [];
  } catch (error) {
    box.append(el("p", { class: "hint" }, errorText(error)));
    return;
  }
  // (this device is always shown — also before the server knows which login is this one)
  const here = list.filter((d) => d.current);
  const others = list.filter((d) => !d.current);
  const deviceRow = (d) => {
    const info = describeDevice(d);
    return el("div", { class: "srow device-row", "data-device": d.id || "here" },
      el("span", { class: "srow-icon", style: { color: "#0ea5e9" } }, icon(info.phone ? "smartphone" : "computer")),
      el("span", { class: "srow-text" },
        el("span", { class: "srow-label" }, info.name || t("deviceUnknown")),
        el("small", {}, d.current ? el("span", { class: "online-text" }, `● ${t("deviceInUse")}`) : t("deviceLastUsed", { when: timeAgo(d.last_active) }))),
      d.current ? null : el("button", { class: "btn small danger-soft", type: "button", onclick: () => removeDevice(d, info) }, t("deviceLogout")));
  };
  box.append(
    groupTitle(t("thisDevice")),
    rows(...(here.length ? here : [{ current: true, user_agent: navigator.userAgent }]).map(deviceRow)),
    groupTitle(t("otherDevices")),
    others.length ? rows(...others.map(deviceRow)) : el("p", { class: "hint" }, t("noOtherDevices")),
    others.length > 1 ? el("button", { class: "btn danger wide", type: "button", onclick: logoutOtherDevices, "data-action": "logout-others" }, t("logoutOthers")) : null,
    el("p", { class: "note" }, t("devicesNote")));
}

async function removeDevice(device, info) {
  const ok = await confirmDialog({ title: t("deviceLogoutTitle", { name: info.name || t("deviceUnknown") }), text: t("deviceLogoutConfirm"), ok: t("deviceLogout"), danger: true });
  if (!ok) return;
  try {
    await rpc("remove_device", { p_session: device.id });
    toast(t("deviceLoggedOut"));
    refreshPage("devices");
  } catch (error) {
    toast(errorText(error));
  }
}

// --- Linked accounts: the ways to log in to this account ---

function linkedPage(box) {
  const identities = state.session?.user?.identities || [];
  const password = identities.some((i) => i.provider === "email") || isPasswordAccount();
  const google = identities.find((i) => i.provider === "google");
  const googleLine = google ? (google.identity_data?.email || t("linkedOn"))
    : googleReady() ? t("linkedGoogleNotLinked") : t("linkedGoogleOff");
  const method = (iconName, color, label, sub, on) =>
    el("div", { class: `srow static${on ? "" : " off"}`, "data-method": label },
      el("span", { class: "srow-icon", style: color ? { color } : null }, icon(iconName)),
      el("span", { class: "srow-text" }, el("span", { class: "srow-label" }, label), el("small", {}, sub)),
      on ? icon("check", "linked-check") : null);
  box.append(
    el("p", { class: "hint" }, t("linkedIntro")),
    rows(
      method("key", "#f59e0b", t("linkedPassword"), password ? t("linkedPasswordSub", { username: state.me.username }) : t("linkedNotSet"), password),
      method("google", "", "Google", googleLine, Boolean(google)),
      googleReady() && !google
        ? row({ icon: "link", label: t("linkedGoogleLink"), sub: t("linkedGoogleLinkSub"), onClick: linkGoogle, name: "link-google" })
        : null,
      // (only when there is another way in: nobody is locked out of their account)
      google && identities.length > 1
        ? row({ icon: "close", color: "#ef4444", label: t("linkedGoogleUnlink"), onClick: unlinkGoogle, name: "unlink-google" })
        : null,
    ),
    // web 1.10.0: the linked Gmail + the password also logs in (EMAIL-LOGIN-PLAN.md)
    google && password && google.identity_data?.email
      ? el("p", { class: "hint", "data-hint": "email-login" }, t("linkedEmailLogin", { email: google.identity_data.email }))
      : null,
    password ? rows(row({ icon: "key", color: "#2f7cf6", label: t("changePassword"), onClick: changePassword, name: "password" }))
      : rows(row({ icon: "key", color: "#2f7cf6", label: t("setPassword"), sub: t("setPasswordSub"), onClick: changePassword, name: "password" })));
}

/** Google for this account too: Google's page, then back here (app.js says "linked"). */
async function linkGoogle() {
  // Fita chat 2.0, the Android app: Android's own Google sign-in, no page to leave (web 1.10.4)
  if (isNativeApp()) {
    if (!(await appGoogle("link"))) return;
    await sb.auth.refreshSession().catch(() => {});   // (the login now knows its Google)
    toast(t("linkedGoogleDone"), 6000);
    refreshPage("linked");
    return;
  }
  // on the Myanmar bridge Google answers the app itself (its usual way back, supabase.co, is blocked)
  if (usingBridge()) return startGoogle("link");
  sessionStorage.setItem("linkingGoogle", "1");
  const { error } = await sb.auth.linkIdentity({ provider: "google", options: { redirectTo: location.origin + location.pathname } });
  if (error) {
    sessionStorage.setItem("linkingGoogle", "");
    toast(errorText(error), 6000);
  }
}

async function unlinkGoogle() {
  const ok = await confirmDialog({ title: t("linkedGoogleUnlink"), text: t("linkedGoogleUnlinkConfirm"), ok: t("linkedGoogleUnlinkOk"), danger: true });
  if (!ok) return;
  try {
    const { data, error } = await sb.auth.getUserIdentities();
    if (error) throw error;
    const google = data?.identities?.find((i) => i.provider === "google");
    if (google) {
      const { error: unlinkError } = await sb.auth.unlinkIdentity(google);
      if (unlinkError) throw unlinkError;
    }
    await sb.auth.refreshSession();   // (the login now knows it has no Google any more)
    toast(t("linkedGoogleUnlinked"));
    refreshPage("linked");
  } catch (error) {
    toast(errorText(error), 6000);
  }
}
