// The "Chats" tab: every conversation, newest first, with search, online dots and unread counts.
import { sb, state, rpc, keepForStart } from "./db.js";
import { $, el, icon, avatar, personOf, formatListTime, errorText, debounce, toast, openSheet, confirmDialog } from "./ui.js";
import { t } from "./i18n.js";
import { isOnline, onPresence } from "./presence.js";
import { renderBanners } from "./push.js";
import { toggleBlock } from "./contacts.js";
import { isGroup, groupAvatar, systemPreview, toggleMute, leave as leaveGroup } from "./groups.js";

/** The last result of my_conversations(), newest first. */
let conversations = [];
let loaded = false;
let keptMeId = null;   // web 1.10.12: the list kept on this phone shows while the app starts (state.me comes later)
const listeners = new Set();

export function getConversations() {
  return conversations;
}

export function getConversation(id) {
  return conversations.find((c) => c.id === id) || null;
}

export function getConversationWith(userId) {
  return conversations.find((c) => !isGroup(c) && c.other_id === userId) || null;
}

/** The name shown for a chat: the other person, or the group's name. */
export const chatName = (c) => (isGroup(c) ? c.title : c.other_display_name) || "";

/** Called after every reload (contacts tab, chat header use it). */
export function onChatsChange(fn) {
  listeners.add(fn);
}

/** The chats in my list: a chat I deleted stays out until something newer arrives. */
const visible = () => conversations.filter((c) => !c.hidden);

/** Grey placeholder rows while the chat list loads the first time. */
function skeleton() {
  return Array.from({ length: 6 }, () => el("li", { class: "skeleton-row", "aria-hidden": "true" },
    el("span", { class: "sk-avatar" }), el("span", { class: "sk-lines" }, el("span"), el("span"))));
}

export function initChats() {
  $("#chat-list").replaceChildren(...skeleton());
  $("#chats-search").addEventListener("input", render);
  onPresence(() => {
    if (!$("#screen-chats").hidden) render();
  });

  // Long press (phone) or right click (computer) on a chat opens its menu (Delete chat …).
  const list = $("#chat-list");
  const rowOf = (event) => event.target.closest("a.row[data-id]");
  let pressTimer = null;
  let start = null;
  let pressed = false;   // the menu opened by a long press: the tap that ends it must not open the chat
  const cancel = () => {
    clearTimeout(pressTimer);
    pressTimer = null;
  };
  list.addEventListener("contextmenu", (event) => {
    const node = rowOf(event);
    if (!node) return;
    event.preventDefault();   // no browser menu for the link
    cancel();
    rowMenu(node.dataset.id);
  });
  list.addEventListener("pointerdown", (event) => {
    pressed = false;
    const node = rowOf(event);
    if (!node || event.pointerType === "mouse") return;
    start = { x: event.clientX, y: event.clientY };
    pressTimer = setTimeout(() => {
      pressTimer = null;
      rowMenu(node.dataset.id);
    }, 550);
  });
  list.addEventListener("pointermove", (event) => {
    // a small wobble of the finger is still a press; scrolling the list is not
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel();
  });
  for (const type of ["pointerup", "pointercancel"]) list.addEventListener(type, cancel);
  list.addEventListener("click", (event) => {
    if (!pressed) return;
    event.preventDefault();
    pressed = false;
  }, true);

  function rowMenu(id) {
    if (!state.me) return;   // (still starting: the kept list only)
    const c = getConversation(id);
    if (!c || !$("#sheet").hidden) return;
    pressed = true;
    if (isGroup(c)) {
      openSheet({
        title: c.title,
        items: [
          { icon: "people", label: t("groupInfo"), onClick: () => (location.hash = `#/group/${c.id}`) },
          { icon: "bell", label: c.muted ? t("unmuteGroup") : t("muteGroup"), onClick: () => toggleMute(c) },
          { icon: "delete", label: t("deleteChat"), danger: true, onClick: () => deleteChat(c) },
          { icon: "logout", label: t("leaveGroup"), danger: true, onClick: () => leaveGroup(c) },
        ],
      });
      return;
    }
    openSheet({
      title: c.other_display_name,
      items: [
        { icon: "person", label: t("viewContact"), onClick: () => (location.hash = `#/user/${c.id}`) },
        { icon: "block", label: c.i_blocked ? t("unblock") : t("block"), danger: !c.i_blocked, onClick: () => toggleBlock(c) },
        { icon: "delete", label: t("deleteChat"), danger: true, onClick: () => deleteChat(c) },
      ],
    });
  }
}

/** Delete chat, only on my side (DELETE-CHAT-PLAN.md): asks first. True when it was deleted. */
export async function deleteChat(c) {
  const name = chatName(c);
  const ok = await confirmDialog({ title: t("deleteChatTitle", { name }), text: t("deleteChatText", { name }), ok: t("deleteChatOk"), danger: true });
  if (!ok) return false;
  try {
    await rpc("delete_chat", { p_conversation: c.id });
  } catch (error) {
    toast(errorText(error));
    return false;
  }
  Object.assign(c, { hidden: true, unread: 0 });
  render();
  listeners.forEach((fn) => fn(conversations));
  toast(t("chatDeleted"));
  return true;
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
  keepForStart("chats", conversations);   // web 1.10.12: shown at once at the next start (FAST-START-PLAN.md B)
}

/** Web 1.10.12: the list kept on this phone from last time, shown while the app starts. */
export function showKept(list, meId) {
  conversations = list;
  keptMeId = meId;
  loaded = true;
  render();
}

/** Reload soon; many quick calls (several new messages) cause one reload. */
export const refreshChats = debounce(loadChats, 350);

function render() {
  const query = $("#chats-search").value.trim().toLowerCase();
  const mine = visible();
  const shown = query
    ? mine.filter((c) => chatName(c).toLowerCase().includes(query) || (c.other_username || "").includes(query))
    : mine;
  $("#chat-list").replaceChildren(...shown.map(row));
  $("#chat-list-empty").hidden = !loaded || mine.length > 0;
  if (query && !shown.length) $("#chat-list").append(el("li", { class: "hint" }, t("noResults")));
  renderBanners($("#banner-area"));

  const unread = mine.reduce((sum, c) => sum + Number(c.unread || 0), 0);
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
    // not draggable: a long press opens the chat's menu instead of picking up the link
    el("a", { class: `row${unread ? " unread" : ""}`, href: `#/chat/${c.id}`, dataset: { id: c.id }, draggable: "false" },
      isGroup(c) ? groupAvatar(c) : avatar(personOf(c, "other_"), "", isOnline(c.other_id)),
      el("div", { class: "row-main" },
        el("div", { class: "row-top" },
          el("span", { class: "row-name" }, chatName(c), c.muted ? icon("bell", "muted-icon") : null),
          el("span", { class: "row-time" }, time)),
        el("div", { class: "row-bottom" },
          el("span", { class: "row-sub" }, ...preview(c)),
          unread ? el("span", { class: "badge" }, unread > 99 ? "99+" : unread) : null))));
}

function preview(c) {
  if (isGroup(c) && c.last_message_kind === "system") return [systemPreview(c)];
  if (!c.last_message_kind) return [isGroup(c) ? t("membersCount", { n: c.member_count || 0 }) : `@${c.other_username}`];
  const mine = c.last_sender_id === (state.me?.id ?? keptMeId);
  // in a group: who wrote it ("Mom: …")
  const prefix = mine ? `${t("you")}: ` : isGroup(c) && c.last_sender_name ? `${c.last_sender_name.split(" ")[0]}: ` : "";
  switch (c.last_message_kind) {
    case "image": return [prefix, icon("image"), t("photo")];
    case "video": return [prefix, icon("video"), t("video")];
    case "voice": return [prefix, icon("mic"), t("voiceMessage")];
    case "call": return [icon("phone"), t("call")];
    case "deleted": return [icon("block"), t("messageDeleted")];
    default: return [prefix + (c.last_message_preview || "")];
  }
}
