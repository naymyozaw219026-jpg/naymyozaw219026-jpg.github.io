// The "Profile" tab and every settings page (#/settings/<page>).
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import {
  $, el, icon, avatar, toast, errorText, confirmDialog, promptDialog, openSheet, shareText, setBusy,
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
import { shareMyUsername } from "./contacts.js";

const PHONE = /^[0-9+() -]{0,20}$/;

export function initProfile() {
  $("#profile-photo").addEventListener("click", changePhoto);
  document.addEventListener("installchange", () => {
    if (!$("#screen-profile").hidden) showProfile();
  });
}

const isPasswordAccount = () => (state.session?.user?.app_metadata?.provider || "email") === "email";
const meAsPerson = () => ({ id: state.me.id, name: state.me.display_name, url: state.me.avatar_url });

// ---------------------------------------------------------------------
// Profile tab
// ---------------------------------------------------------------------

export function showProfile() {
  const me = state.me;
  if (!me) return;
  $("#profile-avatar").replaceChildren(avatar(meAsPerson(), "xl"));
  $("#profile-name").textContent = me.display_name;
  // 🔒: my number is set to "only me" (web 1.6.2)
  $("#profile-sub").textContent = me.phone
    ? `${me.phone}${me.phone_visibility === "nobody" ? " 🔒" : ""} · @${me.username}`
    : `@${me.username}`;

  const go = (page) => () => (location.hash = `#/settings/${page}`);
  $("#profile-menu").replaceChildren(...[
    menuItem("person", t("accountSettings"), t("accountSettingsSub"), go("account")),
    menuItem("bell", t("notifications"), t("notificationsSub"), go("notifications")),
    menuItem("shield", t("privacySecurity"), t("privacySecuritySub"), go("privacy")),
    menuItem("data", t("dataUsage"), t("dataUsageSub"), go("data")),
    menuItem("palette", t("languageTheme"), t("languageThemeSub"), go("appearance")),
    menuItem("info", t("aboutApp"), `${CONFIG.APP_NAME} ${CONFIG.APP_VERSION}`, go("about")),
    !isStandalone() && canInstall() ? menuItem("install", t("installApp"), t("installAppSub"), installApp) : null,
    menuItem("share", t("shareUsername"), `@${me.username}`, shareMyUsername),
    el("div", { class: "menu-sep" }),
    menuItem("logout", t("logout"), "", logout, true),
  ].filter(Boolean));
}

function menuItem(iconName, label, sub, onClick, danger = false) {
  return el("button", { class: `menu-item ${danger ? "danger" : ""}`, type: "button", onclick: onClick },
    el("span", { class: "mi-icon" }, icon(iconName)),
    el("span", { class: "mi-text" }, label, sub ? el("small", {}, sub) : null),
    danger ? null : icon("chevron"));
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
      if (!$("#screen-settings").hidden) showSettingsPage("account");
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
  if (!$("#screen-settings").hidden) showSettingsPage("account");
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
  account: ["accountSettings", accountPage],
  notifications: ["notifications", notificationsPage],
  privacy: ["privacySecurity", privacyPage],
  blocked: ["blockedPeople", blockedPage],
  data: ["dataUsage", dataPage],
  appearance: ["languageTheme", appearancePage],
  about: ["aboutApp", aboutPage],
};

export function showSettingsPage(page) {
  const [titleKey, build] = PAGES[page] || PAGES.account;
  $("#settings-title").textContent = t(titleKey);
  const box = $("#settings-page");
  // Each visit builds into a fresh container: a page that is still loading (the blocked list waits
  // for the server) and finishes after you moved on fills its own detached box, not the new page.
  const content = el("div", { class: "settings-content" });
  box.replaceChildren(content);
  build(content);
  box.scrollTop = 0;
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

// --- Account ---

function accountPage(box) {
  const me = state.me;
  const [nameField, nameInput] = field(t("fullName"), { value: me.display_name, maxlength: 40, autocomplete: "name" });
  const [phoneField, phoneInput] = field(t("phoneNumber"), { value: me.phone || "", maxlength: 20, type: "tel", autocomplete: "tel", placeholder: "+95 9 ..." });
  const save = el("button", { class: "btn primary", type: "submit" }, t("saveChanges"));

  const form = el("form", {
    onsubmit: async (event) => {
      event.preventDefault();
      const name = nameInput.value.trim();
      const phone = phoneInput.value.trim();
      if (!name) return toast(t("errDisplayName"));
      if (!PHONE.test(phone)) return toast(t("errPhone"));
      setBusy(save, true);
      let { error } = await sb.from("profiles").update({ display_name: name }).eq("id", me.id);
      // the number goes to its own private table (web 1.6.2), only when it changed
      if (!error && (phone || null) !== (me.phone || null)) ({ error } = await sb.rpc("set_my_phone", { p_phone: phone }));
      setBusy(save, false);
      if (error) return toast(errorText(error));
      me.display_name = name;
      me.phone = phone || null;
      document.dispatchEvent(new Event("profilechange"));
      toast(t("saved"));
    },
  },
  el("div", { class: "user-hero" },
    avatar(meAsPerson(), "lg"),
    el("button", { class: "link-btn", type: "button", onclick: changePhoto }, t("changePhoto"))),
  nameField, phoneField, save);

  box.append(
    card(t("profile"), form),
    card(t("username"),
      el("p", { style: { fontSize: "1.3rem", fontWeight: "800" } }, `@${me.username}`),
      el("p", { class: "note" }, t("usernameNote")),
      el("button", { class: "btn", type: "button", onclick: shareMyUsername, style: { marginTop: "12px" } }, icon("share"), t("shareUsername"))),
    card(t("password"), ...passwordSection()),
  );
}

function passwordSection() {
  if (!isPasswordAccount()) return [el("p", { class: "note" }, t("googleAccountNote"))];
  return [
    el("button", { class: "btn", type: "button", onclick: changePassword }, icon("lock"), t("changePassword")),
    el("p", { class: "note" }, t("passwordNote")),
  ];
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

// --- Privacy & security ---

async function privacyPage(box) {
  const { count } = await sb.from("blocks").select("blocked_id", { count: "exact", head: true });
  box.append(
    card(t("privacy"),
      toggle(t("showOnline"), t("showOnlineSub"), state.me.show_online, async (checked) => {
        const { error } = await sb.from("profiles").update({ show_online: checked }).eq("id", state.me.id);
        if (error) return toast(errorText(error));
        state.me.show_online = checked;
        refreshPresence();
      }),
      el("button", { class: "menu-item", type: "button", onclick: () => (location.hash = "#/settings/blocked"), style: { padding: "12px 0" } },
        el("span", { class: "mi-icon" }, icon("block")),
        el("span", { class: "mi-text" }, t("blockedPeople"), el("small", {}, t("blockedCount", { n: count || 0 }))),
        icon("chevron"))),
    // web 1.6.2: who can see my phone number — the server itself keeps it from everyone else
    card(t("phoneVisibility"),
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
      el("p", { class: "note" }, state.me.phone ? t("phoneVisibilityNote") : t("phoneNoneYet"))),
    card(t("security"), ...passwordSection()),
    card(t("yourData"),
      el("div", { class: "prose" }, el("p", {}, t("dataStoredNote", { days: CONFIG.MEDIA_KEEP_DAYS }))),
      el("button", { class: "btn", type: "button", onclick: showPrivacy, style: { marginTop: "12px" } }, icon("info"), t("privacyTitle"))),
    card(t("dangerZone"),
      el("button", { class: "btn danger", type: "button", onclick: deleteAccount }, icon("delete"), t("deleteAccount")),
      el("p", { class: "note" }, t("deleteAccountNote"))),
  );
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

// --- Language & theme ---

function appearancePage(box) {
  box.append(
    card(t("language"),
      radios("lang-settings", [["my", "မြန်မာ"], ["en", "English"]], getLang(), (v) => {
        setLang(v);
        document.dispatchEvent(new Event("langchange"));
      })),
    card(t("theme"),
      radios("theme", [["", t("themeSystem")], ["light", t("themeLight")], ["dark", t("themeDark")]],
        localStorage.getItem("theme") || "", (v) => {
          if (v) {
            localStorage.setItem("theme", v);
            document.documentElement.dataset.theme = v;
          } else {
            localStorage.removeItem("theme");
            delete document.documentElement.dataset.theme;
          }
        })),
    card(t("textSize"),
      radios("textSize", [["", t("textNormal")], ["large", t("textLarge")], ["xlarge", t("textXLarge")]],
        localStorage.getItem("textSize") || "", (v) => {
          if (v) {
            localStorage.setItem("textSize", v);
            document.documentElement.dataset.textSize = v;
          } else {
            localStorage.removeItem("textSize");
            delete document.documentElement.dataset.textSize;
          }
        })),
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
