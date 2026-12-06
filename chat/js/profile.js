// The "Me" tab and every settings page (#/settings/<page>).
// Web 1.8.0 (ME-PAGE-PLAN.md): Me = my card (photo, name, Chat ID, @username) → Settings, Security &
// privacy, Help & feedback, About → Log out. Nothing was taken away — every old page still opens by its
// address; some things only moved: the phone number → Settings › Phone number, "show when I'm online"
// → Settings, the password → Security & privacy, language / theme / text size → Settings (a quick menu).
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import {
  $, el, icon, avatar, toast, errorText, confirmDialog, promptDialog, alertDialog, openSheet, shareText, setBusy, setIcon,
} from "./ui.js";
import { t, getLang, setLang } from "./i18n.js";
import { uploadAvatar, removeOldAvatars, removeMediaFiles, clearUrlCache } from "./media.js";
import {
  pushState, enablePush, disablePush, installApp, canInstall, isStandalone, isIos, onLogout,
  sendTestNotification, checkForUpdate,
} from "./push.js";
import { refreshPresence } from "./presence.js";
import { soundsOn, vibrationOn, ringtoneChoice, messageSoundChoice, previewSound, stopPreview } from "./sounds.js";
import { showPrivacy, privacyLink } from "./auth.js";
import { shareMyUsername, openChatWith } from "./contacts.js";
import { chatHeadsOn, setChatHeads, isApk, tellApk } from "./chatheads.js";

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

const isPasswordAccount = () => (state.session?.user?.app_metadata?.provider || "email") === "email";
const meAsPerson = () => ({ id: state.me.id, name: state.me.display_name, url: state.me.avatar_url });
const go = (page) => () => (location.hash = `#/settings/${page}`);

/** "482913756" -> "482 913 756" (easier to read out). */
export const formatChatId = (id) => String(id || "").replace(/^(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3");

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
  $("#profile-menu").replaceChildren(
    rows(
      row({ icon: "gear", label: t("settings"), onClick: go("general"), name: "settings" }),
      row({ icon: "shield", label: t("privacySecurity"), onClick: go("privacy"), name: "privacy" }),
    ),
    rows(
      row({ icon: "help", label: t("helpFeedback"), onClick: go("help"), name: "help" }),
      row({ icon: "info", label: t("aboutApp"), value: CONFIG.APP_VERSION, onClick: go("about"), name: "about" }),
    ),
    el("button", { class: "me-logout", type: "button", onclick: logout }, icon("logout"), t("logout")),
  );
  updateThemeButton();
}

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
    if (!file.type.startsWith("image/")) return toast(t("errImage"));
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

export async function logout() {
  const ok = await confirmDialog({ title: t("logout"), text: t("logoutConfirm"), ok: t("logout"), danger: true });
  if (!ok) return;
  await onLogout();
  await sb.auth.signOut();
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
const LANGS = [["my", "မြန်မာ"], ["en", "English"]];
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
    if (v === getLang()) return;
    setLang(v);
    document.dispatchEvent(new Event("langchange"));   // (the page is drawn again in the new language)
  });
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

async function changePassword() {
  const first = await promptDialog({ title: t("changePassword"), label: t("newPassword"), type: "password", ok: t("next") });
  if (first === null) return;
  if (first.length < 6) return toast(t("errPassword"));
  const second = await promptDialog({ title: t("changePassword"), label: t("confirmPassword"), type: "password", ok: t("save") });
  if (second === null) return;
  if (first !== second) return toast(t("errPasswordMatch"));
  const { error } = await sb.auth.updateUser({ password: first });
  if (error) return toast(error.code === "same_password" ? t("errSamePassword") : errorText(error));
  toast(t("passwordChanged"));
}

// --- Notifications ---

async function notificationsPage(box) {
  const status = await pushState();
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
        : row({ icon: "key", color: "#f59e0b", label: t("password"), sub: t("googleAccountNote"), onClick: () => alertDialog({ title: t("password"), text: t("googleAccountNote") }), name: "password" }),
      row({ icon: "devices", color: "#0ea5e9", label: t("logoutOthers"), sub: t("logoutOthersSub"), onClick: logoutOtherDevices, name: "logout-others" }),
    ),
    card(t("yourData"),
      el("div", { class: "prose" }, el("p", {}, t("dataStoredNote", { days: CONFIG.MEDIA_KEEP_DAYS }))),
      el("button", { class: "btn", type: "button", onclick: showPrivacy, style: { marginTop: "12px" } }, icon("info"), t("privacyTitle"))),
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
    const registration = await navigator.serviceWorker?.getRegistration?.().catch(() => null);
    const mine = (await registration?.pushManager?.getSubscription().catch(() => null))?.endpoint || "";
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
  const typed = await promptDialog({
    title: t("deleteAccount"),
    text: t("typeUsernameToDelete", { username: state.me.username }),
    label: t("username"),
    ok: t("deleteForever"),
  });
  if (typed === null) return;
  if (typed.trim().toLowerCase() !== state.me.username) return toast(t("errUsernameMismatch"));
  toast(t("deletingAccount"), 8000);
  try {
    // Remove my photos/videos and profile photos first (files are not removed with the account).
    const { data } = await sb.from("messages").select("media_path, meta").eq("sender_id", state.me.id).not("media_path", "is", null).limit(1000);
    await removeMediaFiles((data || []).flatMap((m) => [m.media_path, m.meta?.poster_path])).catch(() => {});
    await removeOldAvatars(state.me.id).catch(() => {});
    await onLogout();
    await rpc("delete_my_account");
    await sb.auth.signOut();
    toast(t("accountDeleted"), 6000);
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
  box.append(
    card(t("autoDownload"),
      radios("autoDownload", [["always", t("always")], ["wifi", t("wifiOnly")], ["never", t("never")]],
        localStorage.getItem("autoDownload") || "always", (v) => localStorage.setItem("autoDownload", v)),
      el("p", { class: "note" }, t("autoDownloadNote"))),
    card(t("photoQuality"),
      radios("photoQuality", [["standard", t("qualityStandard")], ["high", t("qualityHigh")]],
        localStorage.getItem("photoQuality") || "standard", (v) => localStorage.setItem("photoQuality", v))),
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
      radios("lang-settings", LANGS, getLang(), (v) => {
        setLang(v);
        document.dispatchEvent(new Event("langchange"));
      })),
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
      el("div", { class: "prose" }, el("p", {}, t("privacyText", { days: CONFIG.MEDIA_KEEP_DAYS })), privacyLink()),
      // web 1.6.3: terms of use (what is not allowed, reports, blocking)
      el("a", { class: "btn", href: CONFIG.TERMS_URL, target: "_blank", rel: "noopener", style: { marginTop: "12px" } }, icon("flag"), t("termsOfUse"))),
    card("",
      el("button", { class: "btn", type: "button", onclick: checkForUpdate }, icon("download"), t("checkUpdates")),
      el("button", { class: "btn", type: "button", onclick: () => shareText(location.origin + location.pathname, t("linkCopied")) }, icon("share"), t("shareApp"))),
  );
}
