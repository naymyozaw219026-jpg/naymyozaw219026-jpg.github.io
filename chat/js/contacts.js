// The "Contacts" tab, finding people by username, and the contact info page.
import { sb, state, rpc } from "./db.js";
import { $, el, icon, avatar, personOf, errorText, debounce, toast, confirmDialog, shareText, lastSeenText } from "./ui.js";
import { t } from "./i18n.js";
import { getConversations, getConversation, loadChats, onChatsChange } from "./chats.js";
import { isOnline } from "./presence.js";
import { startCall } from "./calls.js";
import { openReport } from "./report.js";

let searchSeq = 0;

export function initContacts() {
  $("#contacts-search").addEventListener("input", renderContacts);
  $("#search-input").addEventListener("input", debounce(search, 250));
  document.querySelectorAll("[data-share-username]").forEach((button) =>
    button.addEventListener("click", shareMyUsername));
  onChatsChange(() => {
    if (!$("#screen-contacts").hidden) renderContacts();
  });
}

export function shareMyUsername() {
  shareText(t("shareText", { username: state.me.username, app: t("appName") }));
}

// --- Contacts tab: everyone you have a chat with, A–Z ---

export async function showContacts() {
  renderContacts();
  await loadChats();
}

function renderContacts() {
  const query = $("#contacts-search").value.trim().toLowerCase();
  const people = getConversations()
    .filter((c) => c.kind !== "group")   // the contacts tab lists people, not groups
    .filter((c) => !query || c.other_display_name.toLowerCase().includes(query) || (c.other_username || "").includes(query))
    .sort((a, b) => a.other_display_name.localeCompare(b.other_display_name));
  const items = [];
  let letter = "";
  for (const c of people) {
    const first = [...c.other_display_name.trim()][0]?.toUpperCase() || "#";
    if (first !== letter) {
      letter = first;
      items.push(el("li", { class: "letter" }, letter));
    }
    items.push(el("li", {},
      el("a", { class: "row", href: `#/user/${c.id}` },
        avatar(personOf(c, "other_"), "sm", isOnline(c.other_id)),
        el("div", { class: "row-main" },
          el("div", { class: "row-top" }, el("span", { class: "row-name" }, c.other_display_name)),
          el("div", { class: "row-bottom" }, el("span", { class: "row-sub" }, `@${c.other_username}`))))));
  }
  $("#contact-list").replaceChildren(...items);
  $("#contact-list-empty").hidden = getConversations().some((c) => c.kind !== "group");
  if (query && !people.length) $("#contact-list").append(el("li", { class: "hint" }, t("noResults")));
}

// --- New chat: search by username ---

export function showNewChat() {
  const input = $("#search-input");
  input.value = "";
  $("#search-results").replaceChildren();
  $("#search-hint").textContent = t("searchHint");
  setTimeout(() => input.focus(), 80);
}

async function search() {
  const typed = $("#search-input").value.trim();
  const query = typed.toLowerCase().replace(/^@/, "").replace(/[^a-z0-9_]/g, "");
  // web 1.8.0: a Chat ID (9 digits, maybe written "482 913 756") finds that person too
  const chatId = /^[\d\s-]+$/.test(typed) ? typed.replace(/\D/g, "") : "";
  const results = $("#search-results");
  const hint = $("#search-hint");
  const seq = ++searchSeq;
  if (query.length < 2) {
    results.replaceChildren();
    hint.textContent = t("searchHint");
    return;
  }
  let request = sb.from("profiles").select("id, username, display_name, avatar_url");
  request = /^[1-9]\d{8}$/.test(chatId)
    ? request.or(`chat_id.eq.${chatId},username.ilike.${chatId}*`)
    : request.ilike("username", `${query}%`);
  const { data, error } = await request
    .neq("id", state.me.id)
    .not("username", "is", null)
    .order("username")
    .limit(20);
  if (seq !== searchSeq) return;   // a newer search already started
  if (error) {
    hint.textContent = errorText(error);
    return;
  }
  hint.textContent = data.length ? "" : t("noResults");
  results.replaceChildren(...data.map((p) =>
    el("li", {},
      el("button", { class: "row", type: "button", onclick: () => openChatWith(p.id, true) },
        avatar(personOf(p), "", isOnline(p.id)),
        el("div", { class: "row-main" },
          el("div", { class: "row-top" }, el("span", { class: "row-name" }, p.display_name)),
          el("div", { class: "row-bottom" }, el("span", { class: "row-sub" }, `@${p.username}`)))))));
}

/** Opens (creating if needed) the chat with a person. replace: don't keep the search page in history. */
export async function openChatWith(userId, replace = false) {
  try {
    const id = await rpc("get_or_create_conversation", { other: userId });
    loadChats();
    if (replace) location.replace(`#/chat/${id}`);
    else location.hash = `#/chat/${id}`;
  } catch (error) {
    toast(errorText(error));
  }
}

// --- Contact info page (#/user/<conversation id>) ---

export async function showUserPage(conversationId) {
  const page = $("#user-page");
  let c = getConversation(conversationId);
  if (!c) {
    await loadChats();
    c = getConversation(conversationId);
  }
  if (!c) {
    page.replaceChildren(el("p", { class: "hint" }, t("chatNotFound")));
    return;
  }
  if (c.kind === "group") return location.replace(`#/group/${c.id}`);
  const online = isOnline(c.other_id);
  const status = online ? t("online") : lastSeenText(c.other_last_seen_at);

  const action = (iconName, label, onClick) =>
    el("button", { type: "button", onclick: onClick }, el("span", { class: "ua-icon" }, icon(iconName)), label);

  page.replaceChildren(
    el("div", { class: "user-hero" },
      avatar(personOf(c, "other_"), "xl", online),
      el("h2", {}, c.other_display_name),
      el("p", {}, `@${c.other_username}`),
      status ? el("p", {}, status) : null),
    el("div", { class: "user-actions" },
      action("chat", t("message"), () => (location.hash = `#/chat/${c.id}`)),
      c.i_blocked ? null : action("phone", t("voiceCall"), () => startCall(c.id, "audio")),
      c.i_blocked ? null : action("video", t("videoCall"), () => startCall(c.id, "video"))),
    el("div", { class: "menu" },
      c.other_phone ? infoItem("smartphone", t("phoneNumber"), c.other_phone, () => (location.href = `tel:${c.other_phone.replace(/[^0-9+]/g, "")}`)) : null,
      infoItem("at", t("username"), `@${c.other_username}`, () => shareText(c.other_username)),
      el("div", { class: "menu-sep" }),
      el("button", {
        class: "menu-item danger",
        type: "button",
        onclick: () => toggleBlock(c),
      }, el("span", { class: "mi-icon" }, icon("block")), el("span", { class: "mi-text" }, c.i_blocked ? t("unblockName", { name: c.other_display_name }) : t("blockName", { name: c.other_display_name }))),
      // web 1.6.3: 🚩 report (the app owner looks at it; they are not told)
      el("button", {
        class: "menu-item danger",
        type: "button",
        onclick: async () => {
          const sent = await openReport({ person: { id: c.other_id, name: c.other_display_name }, conversationId: c.id });
          if (sent && !$("#screen-user").hidden) showUserPage(c.id);   // "Block" may have changed
        },
      }, el("span", { class: "mi-icon" }, icon("flag")), el("span", { class: "mi-text" }, t("reportPersonMenu", { name: c.other_display_name })))));
}

function infoItem(iconName, label, value, onClick) {
  return el("button", { class: "menu-item", type: "button", onclick: onClick },
    el("span", { class: "mi-icon" }, icon(iconName)),
    el("span", { class: "mi-text" }, value, el("small", {}, label)));
}

/** Block or unblock the other person of a conversation. Returns true when changed. */
export async function toggleBlock(c) {
  if (c.i_blocked) {
    const { error } = await sb.from("blocks").delete().eq("blocker_id", state.me.id).eq("blocked_id", c.other_id);
    if (error) return toast(errorText(error));
    toast(t("unblocked"));
  } else {
    const ok = await confirmDialog({
      title: t("blockName", { name: c.other_display_name }),
      text: t("blockConfirm"),
      ok: t("block"),
      danger: true,
    });
    if (!ok) return false;
    const { error } = await sb.from("blocks").insert({ blocked_id: c.other_id });
    if (error) return toast(errorText(error));
    toast(t("blocked"));
  }
  await loadChats();
  if (!$("#screen-user").hidden) showUserPage(c.id);
  document.dispatchEvent(new CustomEvent("blockchange", { detail: { conversationId: c.id } }));
  return true;
}
