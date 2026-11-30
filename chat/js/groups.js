// Groups (web 1.4.0, GROUP-PLAN.md): making a group, its info page (people, name, photo, admins,
// mute, leave), adding people, who is who in a group chat, "seen by", and the lines like
// "Mom added Ko Ko". Rules live in the database (supabase/schema.sql section 13): anyone in a
// group may add people; only admins remove people or name admins.
import { sb, state, rpc } from "./db.js";
import { $, el, icon, avatar, errorText, toast, openSheet, confirmDialog, promptDialog, debounce, setBusy } from "./ui.js";
import { t } from "./i18n.js";
import { getConversations, getConversation, loadChats } from "./chats.js";
import { isOnline } from "./presence.js";
import { uploadGroupPhoto } from "./media.js";
import { notifyMessage } from "./push.js";

const members = new Map();   // conversation id -> [{ user_id, is_admin, joined_at, last_read_at, muted, id, name, url, username }]
const people = new Map();    // user id -> { id, name, url, username } — also people who left a group
const listeners = new Set();
const MAX_MEMBERS = 50;

export const isGroup = (c) => c?.kind === "group";

/** The group as a "person" for avatar(): its photo, or its first letter. */
export function groupPerson(c) {
  return { id: c.id, name: c.title || "?", url: c.photo_url };
}

export function groupAvatar(c, size = "") {
  const box = avatar(groupPerson(c), size);
  box.classList.add("group");
  box.append(el("span", { class: "group-badge", "aria-hidden": "true" }, icon("people")));
  return box;
}

/** fn(conversationId) after the people of a group changed (read, joined, left, admin). */
export function onMembersChange(fn) {
  listeners.add(fn);
}
const fire = (id) => listeners.forEach((fn) => fn(id));

export async function loadMembers(conversationId) {
  // the member's own profile (by user_id): conversation_members links to profiles twice (user_id and
  // added_by), and without saying which, the server answers "300 Multiple Choices" — no members at all
  // (found on the live app 2026-11-30)
  const { data, error } = await sb
    .from("conversation_members")
    .select("user_id, is_admin, joined_at, last_read_at, muted, profiles:profiles!conversation_members_user_id_fkey(id, username, display_name, avatar_url)")
    .eq("conversation_id", conversationId);
  if (error) throw error;
  const list = (data || []).map((m) => {
    const p = m.profiles || {};
    const person = { id: m.user_id, name: p.display_name || "?", url: p.avatar_url || null, username: p.username || "" };
    people.set(m.user_id, person);
    const { profiles: _, ...rest } = m;
    return { ...rest, ...person };
  });
  list.sort((a, b) => (b.user_id === state.me.id) - (a.user_id === state.me.id) || b.is_admin - a.is_admin || a.name.localeCompare(b.name));
  members.set(conversationId, list);
  return list;
}

export const getMembers = (conversationId) => members.get(conversationId) || [];
export const amAdmin = (conversationId) => getMembers(conversationId).some((m) => m.user_id === state.me.id && m.is_admin);

/** A person's name in a group (also someone who has left it). */
export function personName(userId) {
  return people.get(userId)?.name || "";
}

/** Fetch the names of people not known yet (senders who left, people in "added" lines). True if any came. */
export async function ensurePeople(ids) {
  const missing = [...new Set(ids)].filter((id) => id && !people.has(id));
  if (!missing.length) return false;
  const { data } = await sb.from("profiles").select("id, username, display_name, avatar_url").in("id", missing);
  for (const p of data || []) people.set(p.id, { id: p.id, name: p.display_name || "?", url: p.avatar_url, username: p.username });
  return Boolean(data?.length);
}

/** Who in the group has read a message (not its sender). */
export function seenBy(conversationId, message) {
  const sent = Date.parse(message.created_at);
  return getMembers(conversationId).filter((m) => m.user_id !== message.sender_id && m.last_read_at && Date.parse(m.last_read_at) >= sent);
}

/** Live change of a group's people (realtime.js): read ticks, someone joined/left/became admin. */
export function handleMemberChange(payload) {
  const row = payload.new?.conversation_id ? payload.new : payload.old;
  const id = row?.conversation_id;
  if (!id) return;
  const list = members.get(id);
  if (payload.eventType === "UPDATE" && list) {
    const m = list.find((x) => x.user_id === payload.new.user_id);
    if (m) {
      Object.assign(m, { last_read_at: payload.new.last_read_at, is_admin: payload.new.is_admin, muted: payload.new.muted });
      fire(id);
      return;
    }
  }
  if (list) loadMembers(id).then(() => fire(id), () => {});
}

// --- the lines written by the server ("Mom added Ko Ko") ---

const nameOrYou = (id) => (id === state.me.id ? t("you") : personName(id) || t("someone"));

function joinNames(ids) {
  const names = (ids || []).map((id) => (id === state.me.id ? t("youObject") : personName(id) || t("someone")));
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} ${t("and")} ${names[names.length - 1]}`;
}

export function systemText(message) {
  const meta = message.meta || {};
  const name = nameOrYou(message.sender_id);
  const people = joinNames(meta.users);
  switch (meta.event) {
    case "created": return t("groupLineCreated", { name, title: meta.title || "" });
    case "added": return t("groupLineAdded", { name, people });
    case "removed": return t("groupLineRemoved", { name, people });
    case "left": return t("groupLineLeft", { name });
    case "renamed": return t("groupLineRenamed", { name, title: meta.title || "" });
    case "photo": return t("groupLinePhoto", { name });
    case "admin": return t(meta.admin ? "groupLineAdmin" : "groupLineNotAdmin", { name, people });
    default: return "";
  }
}

/** The chat list's last line for a group line (it only knows the event and who did it). */
export function systemPreview(c) {
  const name = c.last_sender_id === state.me.id ? t("you") : c.last_sender_name || t("someone");
  const key = { created: "groupShortCreated", added: "groupShortAdded", removed: "groupShortRemoved", left: "groupShortLeft",
    renamed: "groupShortRenamed", photo: "groupShortPhoto", admin: "groupShortAdmin" }[c.last_message_preview] || "groupShortChanged";
  return t(key, { name });
}

function groupError(error) {
  const message = error?.message || "";
  if (/invalid group name/i.test(message)) return t("errGroupName");
  if (/at least one person/i.test(message)) return t("errChooseSomeone");
  if (/too many members/i.test(message)) return t("errTooManyMembers", { n: MAX_MEMBERS });
  if (/only admins|needs an admin/i.test(message)) return t("errOnlyAdmins");
  if (/group not found/i.test(message)) return t("groupNotFound");
  return errorText(error);
}

/** After a "created" / "added" line: the people put in the group get a notification. */
async function notifyNewMembers(conversationId) {
  const { data } = await sb.from("messages").select("id").eq("conversation_id", conversationId).eq("kind", "system")
    .eq("sender_id", state.me.id).order("created_at", { ascending: false }).limit(1);
  if (data?.[0]) notifyMessage(data[0].id);
}

// ---------------------------------------------------------------------
// Choosing people: "New group" (#/new-group) and "Add people" (#/group/<id>/add) share one screen
// ---------------------------------------------------------------------

let picker = null;   // { mode: "new" | "add", groupId, chosen: Map(id -> person), photo: File|null, existing: Set }
let photoFor = null; // the group whose photo is being changed on its info page
let pickSeq = 0;

export function initGroups() {
  $("#pick-search").addEventListener("input", debounce(renderPicker, 250));
  $("#btn-pick-done").addEventListener("click", finishPicker);
  $("#new-group-name").addEventListener("input", updatePickButton);
  $("#new-group-photo").addEventListener("click", () => $("#file-group-photo").click());
  $("#file-group-photo").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (photoFor) return setPhoto(photoFor, file);   // the info page
    if (!picker) return;
    picker.photo = file;
    const box = $("#new-group-photo");
    box.replaceChildren(el("img", { src: URL.createObjectURL(file), alt: "" }));
  });
}

export async function showPicker(mode, groupId = null) {
  photoFor = null;
  picker = { mode, groupId, chosen: new Map(), photo: null, existing: new Set() };
  $("#pick-title").textContent = mode === "new" ? t("newGroup") : t("addPeople");
  $("#btn-pick-done").textContent = mode === "new" ? t("createGroup") : t("add");
  $("#new-group-head").hidden = mode !== "new";
  $("#new-group-name").value = "";
  $("#new-group-photo").replaceChildren(icon("camera"));
  $("#pick-search").value = "";
  if (mode === "add") {
    try {
      const list = await loadMembers(groupId);
      picker.existing = new Set(list.map((m) => m.user_id));
    } catch (error) {
      toast(groupError(error));
    }
  }
  if (!getConversations().length) await loadChats();
  renderPicker();
  updatePickButton();
  if (mode === "new") setTimeout(() => $("#new-group-name").focus(), 80);
}

/** My people (from my chats) plus anyone found by username. */
async function renderPicker() {
  if (!picker) return;
  const query = $("#pick-search").value.trim().toLowerCase().replace(/^@/, "");
  const seq = ++pickSeq;
  const known = getConversations().filter((c) => !isGroup(c) && !c.i_blocked)
    .map((c) => ({ id: c.other_id, name: c.other_display_name, url: c.other_avatar_url, username: c.other_username }));
  let list = known.filter((p) => !query || p.name.toLowerCase().includes(query) || p.username.includes(query));
  const handle = query.replace(/[^a-z0-9_]/g, "");
  if (handle.length >= 2) {
    const { data } = await sb.from("profiles").select("id, username, display_name, avatar_url")
      .ilike("username", `${handle}%`).neq("id", state.me.id).not("username", "is", null).order("username").limit(20);
    if (seq !== pickSeq) return;
    for (const p of data || []) {
      if (!list.some((x) => x.id === p.id)) list.push({ id: p.id, name: p.display_name, url: p.avatar_url, username: p.username });
    }
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  $("#pick-chosen").replaceChildren(...[...picker.chosen.values()].map((p) =>
    el("button", { class: "chip", type: "button", onclick: () => toggle(p), "aria-label": t("removeName", { name: p.name }) },
      avatar(p, "xs"), el("span", {}, p.name), icon("close"))));
  $("#pick-list").replaceChildren(...list.map((p) => {
    const already = picker.existing.has(p.id);
    const on = picker.chosen.has(p.id);
    return el("li", {},
      el("button", { class: `row pick ${on ? "on" : ""}`, type: "button", disabled: already, onclick: () => toggle(p), "aria-pressed": on ? "true" : "false" },
        avatar(p, "sm", isOnline(p.id)),
        el("div", { class: "row-main" },
          el("div", { class: "row-top" }, el("span", { class: "row-name" }, p.name)),
          el("div", { class: "row-bottom" }, el("span", { class: "row-sub" }, already ? t("alreadyInGroup") : `@${p.username}`))),
        el("span", { class: "tick" }, on || already ? icon("check") : null)));
  }));
  $("#pick-empty").hidden = list.length > 0;
}

function toggle(person) {
  if (picker.chosen.has(person.id)) picker.chosen.delete(person.id);
  else picker.chosen.set(person.id, person);
  renderPicker();
  updatePickButton();
}

function updatePickButton() {
  if (!picker) return;
  const n = picker.chosen.size;
  const named = picker.mode !== "new" || $("#new-group-name").value.trim().length > 0;
  $("#btn-pick-done").disabled = !n || !named;
  $("#pick-count").textContent = n ? t("chosenCount", { n }) : "";
}

async function finishPicker() {
  if (!picker) return;
  const button = $("#btn-pick-done");
  const ids = [...picker.chosen.keys()];
  setBusy(button, true);
  try {
    if (picker.mode === "new") {
      let photo = null;
      if (picker.photo) {
        try {
          photo = await uploadGroupPhoto(picker.photo);
        } catch {
          toast(t("errPhotoUpload"));
        }
      }
      const id = await rpc("create_group", { p_title: $("#new-group-name").value.trim(), p_members: ids, p_photo: photo });
      notifyNewMembers(id);
      await loadChats();
      picker = null;
      location.replace(`#/chat/${id}`);
    } else {
      const id = picker.groupId;
      const added = await rpc("add_group_members", { p_conversation: id, p_users: ids });
      if (added) notifyNewMembers(id);
      toast(t("peopleAdded", { n: added || 0 }));
      picker = null;
      history.back();
    }
  } catch (error) {
    toast(groupError(error), 5000);
  } finally {
    setBusy(button, false);
  }
}

// ---------------------------------------------------------------------
// Group info page (#/group/<id>)
// ---------------------------------------------------------------------

export async function showGroupInfo(id) {
  const page = $("#group-page");
  let c = getConversation(id);
  if (!c) {
    await loadChats();
    c = getConversation(id);
  }
  if (!c || !isGroup(c)) {
    page.replaceChildren(el("p", { class: "hint" }, t("groupNotFound")));
    return;
  }
  let list = getMembers(id);
  try {
    list = await loadMembers(id);
  } catch (error) {
    if (!list.length) return page.replaceChildren(el("p", { class: "hint" }, groupError(error)));
  }
  renderGroupInfo(c, list);
}

function renderGroupInfo(c, list) {
  const page = $("#group-page");
  const admin = amAdmin(c.id);
  const me = list.find((m) => m.user_id === state.me.id);
  const action = (iconName, label, onClick) =>
    el("button", { type: "button", onclick: onClick }, el("span", { class: "ua-icon" }, icon(iconName)), label);

  page.replaceChildren(...[
    el("div", { class: "user-hero" },
      el("button", { class: "group-photo-btn", type: "button", onclick: () => changePhoto(c), "aria-label": t("changeGroupPhoto") },
        avatar(groupPerson(c), "xl"), el("span", { class: "photo-edit" }, icon("camera"))),
      el("h2", {}, c.title,
        el("button", { class: "icon-btn small", type: "button", onclick: () => rename(c), "aria-label": t("renameGroup") }, icon("compose"))),
      el("p", {}, t("membersCount", { n: list.length }))),
    el("div", { class: "user-actions" },
      action("chat", t("message"), () => (location.hash = `#/chat/${c.id}`)),
      action("person-add", t("addPeople"), () => (location.hash = `#/group/${c.id}/add`)),
      action(me?.muted ? "bell" : "bell", me?.muted ? t("unmuteGroup") : t("muteGroup"), () => setMuted(c, !me?.muted))),
    el("h3", { class: "section-title" }, t("members")),
    el("ul", { class: "list member-list" }, ...list.map((m) => memberRow(c, m))),
    el("div", { class: "menu-card" },
      el("button", { class: "menu-item danger", type: "button", onclick: () => leave(c) },
        el("span", { class: "mi-icon" }, icon("logout")), el("span", { class: "mi-text" }, t("leaveGroup")))),
    admin ? null : el("p", { class: "hint" }, t("onlyAdminsRemove")),
  ].filter(Boolean));
}

function memberRow(c, m) {
  const name = m.user_id === state.me.id ? `${m.name} (${t("you")})` : m.name;
  const top = el("div", { class: "row-top" }, el("span", { class: "row-name" }, name),
    m.is_admin ? el("span", { class: "admin-badge" }, t("admin")) : null);
  const bottom = el("div", { class: "row-bottom" }, el("span", { class: "row-sub" }, m.username ? `@${m.username}` : ""));
  const button = el("button", { class: "row", type: "button", onclick: () => memberMenu(c, m) },
    avatar(m, "sm", isOnline(m.user_id)), el("div", { class: "row-main" }, top, bottom));
  return el("li", {}, button);
}

async function refreshInfo(id) {
  await loadChats();
  if (location.hash === `#/group/${id}`) showGroupInfo(id);
}

function memberMenu(c, m) {
  if (m.user_id === state.me.id) return;
  const admin = amAdmin(c.id);
  const items = [{ icon: "chat", label: t("message"), onClick: () => openDirect(m.user_id) }];
  if (admin) {
    items.push(m.is_admin
      ? { icon: "shield", label: t("removeAdmin"), onClick: () => run(c, () => rpc("set_group_admin", { p_conversation: c.id, p_user: m.user_id, p_admin: false })) }
      : { icon: "shield", label: t("makeAdmin"), onClick: () => run(c, () => rpc("set_group_admin", { p_conversation: c.id, p_user: m.user_id, p_admin: true })) });
    items.push({
      icon: "delete", label: t("removeFromGroup"), danger: true,
      onClick: async () => {
        const ok = await confirmDialog({ title: t("removeFromGroupTitle", { name: m.name }), ok: t("remove"), danger: true });
        if (ok) run(c, () => rpc("remove_group_member", { p_conversation: c.id, p_user: m.user_id }));
      },
    });
  }
  openSheet({ title: m.name, items });
}

async function run(c, job) {
  try {
    await job();
    await refreshInfo(c.id);
  } catch (error) {
    toast(groupError(error), 5000);
  }
}

async function openDirect(userId) {
  try {
    const id = await rpc("get_or_create_conversation", { other: userId });
    loadChats();
    location.hash = `#/chat/${id}`;
  } catch (error) {
    toast(errorText(error));
  }
}

async function rename(c) {
  const title = await promptDialog({ title: t("renameGroup"), label: t("groupName"), value: c.title, maxlength: 60 });
  if (title === null || title.trim() === c.title) return;
  run(c, () => rpc("rename_group", { p_conversation: c.id, p_title: title.trim() }));
}

function changePhoto(c) {
  photoFor = c;
  $("#file-group-photo").click();
}

async function setPhoto(c, file) {
  photoFor = null;
  let url;
  try {
    url = await uploadGroupPhoto(file);
  } catch {
    return toast(t("errPhotoUpload"));
  }
  await run(c, () => rpc("set_group_photo", { p_conversation: c.id, p_url: url }));
}

async function setMuted(c, muted) {
  await run(c, () => rpc("mute_group", { p_conversation: c.id, p_muted: muted }));
  toast(muted ? t("groupMuted") : t("groupUnmuted"));
}

export async function toggleMute(c) {
  return setMuted(c, !c.muted);
}

export async function leave(c) {
  const ok = await confirmDialog({ title: t("leaveGroupTitle", { title: c.title }), text: t("leaveGroupText"), ok: t("leaveGroupOk"), danger: true });
  if (!ok) return false;
  try {
    await rpc("leave_group", { p_conversation: c.id });
  } catch (error) {
    toast(groupError(error), 5000);
    return false;
  }
  members.delete(c.id);
  await loadChats();
  location.replace("#/chats");
  toast(t("leftGroup"));
  return true;
}
