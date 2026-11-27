// The "Chats" tab: every conversation, newest first, with search, online dots and unread counts.
import { sb, state } from "./db.js";
import { $, el, icon, avatar, personOf, formatListTime, errorText, debounce, toast } from "./ui.js";
import { t } from "./i18n.js";
import { isOnline, onPresence } from "./presence.js";
import { renderBanners } from "./push.js";

/** The last result of my_conversations(), newest first. */
let conversations = [];
let loaded = false;
const listeners = new Set();

export function getConversations() {
  return conversations;
}

export function getConversation(id) {
  return conversations.find((c) => c.id === id) || null;
}

export function getConversationWith(userId) {
  return conversations.find((c) => c.other_id === userId) || null;
}

/** Called after every reload (contacts tab, chat header use it). */
export function onChatsChange(fn) {
  listeners.add(fn);
}

export function initChats() {
  $("#chats-search").addEventListener("input", render);
  onPresence(() => {
    if (!$("#screen-chats").hidden) render();
  });
}

export async function loadChats() {
  if (!state.me) return;
  const { data, error } = await sb.rpc("my_conversations");
  if (error) {
    if (!loaded) toast(errorText(error));
    return;
  }
  conversations = data || [];
  loaded = true;
  render();
  listeners.forEach((fn) => fn(conversations));
}

/** Reload soon; many quick calls (several new messages) cause one reload. */
export const refreshChats = debounce(loadChats, 350);

function render() {
  const query = $("#chats-search").value.trim().toLowerCase();
  const shown = query
    ? conversations.filter((c) => c.other_display_name.toLowerCase().includes(query) || (c.other_username || "").includes(query))
    : conversations;
  $("#chat-list").replaceChildren(...shown.map(row));
  $("#chat-list-empty").hidden = !loaded || conversations.length > 0;
  if (query && !shown.length) $("#chat-list").append(el("li", { class: "hint" }, t("noResults")));
  renderBanners($("#banner-area"));

  const unread = conversations.reduce((sum, c) => sum + Number(c.unread || 0), 0);
  const badge = $("#tab-badge-chats");
  badge.hidden = !unread;
  badge.textContent = unread > 99 ? "99+" : String(unread);
  document.title = unread ? `(${unread}) ${t("appName")}` : t("appName");
  navigator.setAppBadge?.(unread).catch?.(() => {});
}

function row(c) {
  const unread = Number(c.unread || 0);
  const time = c.last_message_at ? formatListTime(new Date(c.last_message_at)) : "";
  return el("li", {},
    el("a", { class: `row${unread ? " unread" : ""}`, href: `#/chat/${c.id}` },
      avatar(personOf(c, "other_"), "", isOnline(c.other_id)),
      el("div", { class: "row-main" },
        el("div", { class: "row-top" },
          el("span", { class: "row-name" }, c.other_display_name),
          el("span", { class: "row-time" }, time)),
        el("div", { class: "row-bottom" },
          el("span", { class: "row-sub" }, ...preview(c)),
          unread ? el("span", { class: "badge" }, unread > 99 ? "99+" : unread) : null))));
}

function preview(c) {
  if (!c.last_message_kind) return [`@${c.other_username}`];
  const mine = c.last_sender_id === state.me.id;
  const prefix = mine ? `${t("you")}: ` : "";
  switch (c.last_message_kind) {
    case "image": return [prefix, icon("image"), t("photo")];
    case "video": return [prefix, icon("video"), t("video")];
    case "call": return [icon("phone"), t("call")];
    case "deleted": return [icon("block"), t("messageDeleted")];
    default: return [prefix + (c.last_message_preview || "")];
  }
}
