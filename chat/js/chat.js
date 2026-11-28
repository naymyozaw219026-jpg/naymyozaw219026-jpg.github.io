// One conversation: messages, photos/videos, call records, read ticks, typing, menus, drafts.
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import {
  $, el, icon, avatar, personOf, formatTime, formatDay, sameCalendarDay, linkify, uuid, toast, errorText, isNetworkError,
  debounce, openSheet, confirmDialog, isEmojiOnly, lastSeenText, formatDuration, shareText,
} from "./ui.js";
import { t } from "./i18n.js";
import { getConversation, loadChats, refreshChats, deleteChat } from "./chats.js";
import { isOnline, onPresence } from "./presence.js";
import { compressImage, videoInfo, uploadFile, mediaContent, openViewer, saveMedia, removeMediaFiles } from "./media.js";
import { startCall } from "./calls.js";
import { toggleBlock } from "./contacts.js";
import { notifyMessage } from "./push.js";
import { renderEmojiPanel } from "./emoji.js";

/** @type {{ id: string, conv: object | null } | null} */
let current = null;
/** Messages of the open chat, oldest first. Local-only fields: pending, failed, local, retry. */
let messages = [];
const nodes = new Map();   // message id -> element (kept between renders)
let hasOlder = false;
let loadingOlder = false;
let openToken = 0;
const uploads = new Map(); // message id -> AbortController

let typingChannel = null;
let typingTimer = null;
let lastTypingSent = 0;
let peerTyping = false;

const isTouch = matchMedia("(pointer: coarse)").matches;
const scroller = () => $("#messages");
const input = () => $("#message-input");

export function initChat() {
  $("#composer").addEventListener("submit", (event) => {
    event.preventDefault();
    sendText();
  });
  input().addEventListener("keydown", (event) => {
    // On a computer Enter sends (Shift+Enter = new line). On a phone Enter is a new line.
    if (event.key === "Enter" && !event.shiftKey && !isTouch) {
      event.preventDefault();
      sendText();
    }
  });
  input().addEventListener("input", () => {
    autoGrow();
    sendTyping();
  });
  input().addEventListener("focus", () => ($("#emoji-panel").hidden = true));
  input().addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (files.length) {
      event.preventDefault();
      sendFiles(files);
    }
  });

  $("#btn-emoji").addEventListener("click", toggleEmoji);
  $("#btn-attach").addEventListener("click", () =>
    openSheet({
      items: [
        { icon: "image", label: t("photoVideo"), onClick: () => pickFiles("#file-media") },
        { icon: "camera", label: t("takePhoto"), onClick: () => pickFiles("#file-camera") },
      ],
    }));
  for (const id of ["#file-media", "#file-camera"]) {
    $(id).addEventListener("change", (event) => {
      const files = [...event.target.files];
      event.target.value = "";
      if (files.length) sendFiles(files);
    });
  }

  $("#load-older").addEventListener("click", loadOlder);
  $("#jump-latest").addEventListener("click", () => scrollToBottom(true));
  scroller().addEventListener("scroll", onScroll, { passive: true });

  $("#btn-voice-call").addEventListener("click", () => current?.conv && startCall(current.id, "audio"));
  $("#btn-video-call").addEventListener("click", () => current?.conv && startCall(current.id, "video"));
  $("#chat-peer").addEventListener("click", () => current && (location.hash = `#/user/${current.id}`));
  $("#btn-chat-more").addEventListener("click", chatMenu);
  $("#btn-unblock-bar").addEventListener("click", () => current?.conv && toggleBlock(current.conv));

  // Long press (phone) or right click (computer) on a message opens its menu.
  const list = $("#message-list");
  list.addEventListener("contextmenu", (event) => {
    const node = event.target.closest(".msg");
    if (!node) return;
    event.preventDefault();
    openMessageMenu(node.dataset.id);
  });
  let pressTimer = null;
  list.addEventListener("pointerdown", (event) => {
    const node = event.target.closest(".msg");
    if (!node || event.pointerType === "mouse") return;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      openMessageMenu(node.dataset.id);
    }, 550);
  });
  for (const type of ["pointerup", "pointercancel", "pointermove"]) {
    list.addEventListener(type, () => {
      clearTimeout(pressTimer);
      pressTimer = null;
    });
  }

  onPresence(() => current?.conv && renderHeader());
  document.addEventListener("blockchange", async (event) => {
    if (current && event.detail.conversationId === current.id) {
      current.conv = getConversation(current.id) || current.conv;
      renderHeader();
    }
  });
}

export function currentChatId() {
  return current?.id ?? null;
}

// ---------------------------------------------------------------------
// Opening / closing
// ---------------------------------------------------------------------

export async function openChat(id) {
  if (current?.id === id) {
    resync();
    return;
  }
  closeChat();
  const token = ++openToken;
  current = { id, conv: null };
  messages = [];
  nodes.clear();
  hasOlder = false;
  peerTyping = false;
  $("#message-list").replaceChildren();
  $("#load-older").hidden = true;
  $("#jump-latest").hidden = true;
  $("#emoji-panel").hidden = true;
  $("#chat-name").textContent = "";
  $("#chat-status").textContent = "";
  $("#chat-avatar").replaceChildren();
  input().value = sessionStorage.getItem(`draft:${id}`) || "";
  autoGrow();

  let conv = getConversation(id);
  if (!conv) {
    await loadChats();
    conv = getConversation(id);
  }
  if (token !== openToken) return;
  if (!conv) {
    toast(t("chatNotFound"));
    location.replace("#/chats");
    return;
  }
  current.conv = conv;
  renderHeader();
  joinTyping(id);

  const { data, error } = await sb
    .from("messages")
    .select("*")
    .eq("conversation_id", id)
    .order("created_at", { ascending: false })
    .limit(CONFIG.PAGE_SIZE);
  if (token !== openToken) return;
  if (error) {
    toast(errorText(error));
    return;
  }
  hasOlder = data.length === CONFIG.PAGE_SIZE;
  merge(data);
  render();
  scrollToBottom(false);
  markRead();
}

export function closeChat() {
  if (current) {
    const draft = input().value;
    if (draft.trim()) sessionStorage.setItem(`draft:${current.id}`, draft);
    else sessionStorage.removeItem(`draft:${current.id}`);
  }
  leaveTyping();
  current = null;
  openToken++;
  $("#emoji-panel").hidden = true;
}

function renderHeader() {
  const conv = current.conv;
  $("#chat-avatar").replaceChildren(avatar(personOf(conv, "other_"), "sm", isOnline(conv.other_id)));
  $("#chat-name").textContent = conv.other_display_name;
  renderStatus();
  const blocked = Boolean(conv.i_blocked);
  $("#blocked-bar").hidden = !blocked;
  $("#composer").hidden = blocked;
  $("#btn-voice-call").disabled = blocked;
  $("#btn-video-call").disabled = blocked;
}

function renderStatus() {
  if (!current?.conv) return;
  const status = $("#chat-status");
  const conv = current.conv;
  status.className = "subtitle";
  if (peerTyping) {
    status.textContent = t("typing");
    status.classList.add("typing");
  } else if (isOnline(conv.other_id)) {
    status.textContent = t("online");
    status.classList.add("online");
  } else {
    status.textContent = lastSeenText(conv.other_last_seen_at) || `@${conv.other_username}`;
  }
}

function chatMenu() {
  const conv = current?.conv;
  if (!conv) return;
  openSheet({
    title: conv.other_display_name,
    items: [
      { icon: "person", label: t("viewContact"), onClick: () => (location.hash = `#/user/${conv.id}`) },
      { icon: "share", label: t("shareTheirUsername"), onClick: () => shareText(conv.other_username) },
      { icon: "block", label: conv.i_blocked ? t("unblock") : t("block"), danger: !conv.i_blocked, onClick: () => toggleBlock(conv) },
      {
        icon: "delete", label: t("deleteChat"), danger: true,
        onClick: async () => {
          if (await deleteChat(conv)) location.hash = "#/chats";   // leaving the chat page closes it
        },
      },
    ],
  });
}

// ---------------------------------------------------------------------
// Typing indicator (a broadcast channel per conversation)
// ---------------------------------------------------------------------

function joinTyping(id) {
  leaveTyping();
  typingChannel = sb.channel(`typing:${id}`, { config: { broadcast: { self: false } } });
  typingChannel
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (payload?.user === state.me.id) return;
      peerTyping = true;
      renderStatus();
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => {
        peerTyping = false;
        renderStatus();
      }, 4000);
    })
    .subscribe();
}

function leaveTyping() {
  clearTimeout(typingTimer);
  if (typingChannel) sb.removeChannel(typingChannel);
  typingChannel = null;
}

function sendTyping() {
  if (!typingChannel || !input().value.trim()) return;
  const now = Date.now();
  if (now - lastTypingSent < 2500) return;
  lastTypingSent = now;
  typingChannel.send({ type: "broadcast", event: "typing", payload: { user: state.me.id } }).catch(() => {});
}

// ---------------------------------------------------------------------
// Live changes (called by app.js). Returns true when the message belongs to the open chat.
// ---------------------------------------------------------------------

export function handleChange(payload) {
  const row = payload.new;
  if (!current || !row || row.conversation_id !== current.id) return false;
  const wasNearBottom = isNearBottom();
  merge([row]);
  render();
  if (payload.eventType === "INSERT" && row.sender_id !== state.me.id) {
    peerTyping = false;
    renderStatus();
    if (wasNearBottom) scrollToBottom(true);
    else $("#jump-latest").hidden = false;
    markReadSoon();
  }
  return document.visibilityState === "visible";
}

/** Catch up after the app was in the background or the connection dropped. */
export async function resync() {
  if (!current?.conv) return;
  const id = current.id;
  const { data, error } = await sb
    .from("messages")
    .select("*")
    .eq("conversation_id", id)
    .order("created_at", { ascending: false })
    .limit(CONFIG.PAGE_SIZE);
  if (error || current?.id !== id) return;
  const fresh = getConversation(id);
  if (fresh) current.conv = fresh;
  renderHeader();
  const wasNearBottom = isNearBottom();
  merge(data);
  render();
  if (wasNearBottom) scrollToBottom(false);
  markRead();
}

// ---------------------------------------------------------------------
// Sending text
// ---------------------------------------------------------------------

async function sendText() {
  const body = input().value.trim();
  if (!body || !current?.conv) return;
  input().value = "";
  sessionStorage.removeItem(`draft:${current.id}`);
  autoGrow();
  if (!isTouch) input().focus();
  await sendBody(body);
}

/** Sends a text message: what was typed, or the 👋 of an empty chat. */
async function sendBody(body) {
  if (!body || !current?.conv) return;
  const message = {
    id: uuid(),
    conversation_id: current.id,
    sender_id: state.me.id,
    kind: "text",
    body,
    meta: null,
    created_at: new Date().toISOString(),
    read_at: null,
    pending: true,
    failed: false,
  };
  message.retry = () => deliverText(message);
  merge([message]);
  render();
  scrollToBottom(true);
  await deliverText(message);
}

/** Sends again every message of the open chat that could not be sent (the internet is back). */
export function retryFailed() {
  if (!current || !navigator.onLine) return;
  for (const message of messages) {
    if (message.failed && message.retry) message.retry();
  }
}

async function deliverText(message) {
  merge([{ id: message.id, conversation_id: message.conversation_id, pending: true, failed: false }]);
  render();
  const { data, error } = await sb
    .from("messages")
    .insert({ id: message.id, conversation_id: message.conversation_id, kind: "text", body: message.body })
    .select()
    .single();
  if (error && error.code === "23505") {
    merge([{ id: message.id, conversation_id: message.conversation_id, pending: false, failed: false }]);   // saved by an earlier try
  } else if (error) {
    merge([{ id: message.id, conversation_id: message.conversation_id, pending: false, failed: true }]);
    if (isNetworkError(error)) {
      // a weak line (often in Myanmar): try again by itself a few times, then once back online
      message.attempts = (message.attempts || 0) + 1;
      if (message.attempts <= 3) {
        setTimeout(() => {
          if (current?.id === message.conversation_id && messages.find((m) => m.id === message.id)?.failed) deliverText(message);
        }, [5000, 15000, 30000][message.attempts - 1]);
      }
    } else {
      toast(/row-level security/i.test(error.message) ? t("errBlockedSend") : errorText(error));
    }
  } else {
    merge([data]);
    notifyMessage(data.id);
    refreshChats();
  }
  render();
}

// ---------------------------------------------------------------------
// Sending photos and videos
// ---------------------------------------------------------------------

function pickFiles(selector) {
  if (!current?.conv) return;
  $(selector).click();
}

async function sendFiles(files) {
  if (!current?.conv) return;
  const list = files.slice(0, 10);
  if (files.length > 10) toast(t("maxTenFiles"));
  for (const file of list) {
    const isVideo = file.type.startsWith("video/");
    const isImage = file.type.startsWith("image/");
    if (!isVideo && !isImage) {
      toast(t("errFileType"));
      continue;
    }
    if (isVideo && file.size > CONFIG.MAX_VIDEO_MB * 1024 * 1024) {
      toast(t("errTooBig", { mb: CONFIG.MAX_VIDEO_MB }), 5000);
      continue;
    }
    sendOneFile(file, isVideo ? "video" : "image");
  }
}

async function sendOneFile(file, kind) {
  const conversationId = current.id;
  const id = uuid();
  const message = {
    id,
    conversation_id: conversationId,
    sender_id: state.me.id,
    kind,
    body: null,
    media_path: null,
    meta: {},
    created_at: new Date().toISOString(),
    read_at: null,
    pending: true,
    failed: false,
    local: { url: kind === "image" ? URL.createObjectURL(file) : null, progress: 0 },
  };
  message.retry = () => {
    dropLocal(id);
    sendOneFile(file, kind);
  };
  merge([message]);
  render();
  scrollToBottom(true);

  const controller = new AbortController();
  uploads.set(id, controller);
  const onProgress = (p) => setProgress(id, p);
  try {
    let path;
    let meta;
    if (kind === "image") {
      const maxSide = localStorage.getItem("photoQuality") === "high" ? 2560 : CONFIG.IMAGE_MAX_SIDE;
      const photo = await compressImage(file, maxSide, localStorage.getItem("photoQuality") === "high" ? 0.9 : 0.82);
      path = `${conversationId}/${id}.${photo.mime === "image/gif" ? "gif" : "jpg"}`;
      meta = { width: photo.width, height: photo.height, size: photo.blob.size, mime: photo.mime };
      setMeta(id, meta);
      await uploadFile("media", path, photo.blob, photo.mime, { onProgress, signal: controller.signal });
    } else {
      const info = await videoInfo(file);
      const ext = (file.name.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]/g, "") ||
        (file.type.split("/")[1] || "mp4").replace("quicktime", "mov");
      path = `${conversationId}/${id}.${ext.slice(0, 5)}`;
      const posterPath = `${conversationId}/${id}-poster.jpg`;
      meta = {
        width: info.width, height: info.height, duration: Math.round(info.duration || 0),
        size: file.size, mime: file.type || "video/mp4", poster_path: info.poster ? posterPath : null,
      };
      const localUrl = info.poster ? URL.createObjectURL(info.poster) : null;
      setMeta(id, meta, localUrl);
      if (info.poster) await uploadFile("media", posterPath, info.poster, "image/jpeg", { signal: controller.signal });
      await uploadFile("media", path, file, file.type || "video/mp4", { onProgress, signal: controller.signal });
    }

    const { data, error } = await sb
      .from("messages")
      .insert({ id, conversation_id: conversationId, kind, media_path: path, meta })
      .select()
      .single();
    if (error) {
      removeMediaFiles([path, meta.poster_path]).catch(() => {});
      throw error;
    }
    const localUrl = messages.find((m) => m.id === id)?.local?.url;
    merge([{ ...data, local: null }]);
    if (localUrl) setTimeout(() => URL.revokeObjectURL(localUrl), 5000);
    notifyMessage(data.id);
    refreshChats();
  } catch (error) {
    if (error?.name === "AbortError") {
      dropLocal(id);
    } else {
      merge([{ id, conversation_id: conversationId, pending: false, failed: true }]);
      toast(/row-level security/i.test(error.message || "") ? t("errBlockedSend") : errorText(error), 5000);
    }
  } finally {
    uploads.delete(id);
    if (current?.id === conversationId) render();
  }
}

function setMeta(id, meta, localUrl) {
  const message = messages.find((m) => m.id === id);
  if (!message) return;
  message.meta = meta;
  if (localUrl !== undefined) message.local = { ...message.local, url: localUrl };
  render();
}

function setProgress(id, progress) {
  const message = messages.find((m) => m.id === id);
  if (message?.local) message.local.progress = progress;
  const label = nodes.get(id)?.querySelector(".progress");
  if (label) label.textContent = `${Math.round(progress * 100)}%`;
}

function dropLocal(id) {
  const index = messages.findIndex((m) => m.id === id);
  if (index >= 0) {
    const url = messages[index].local?.url;
    if (url) URL.revokeObjectURL(url);
    messages.splice(index, 1);
  }
  nodes.delete(id);
  render();
}

// ---------------------------------------------------------------------
// Message menu (long press)
// ---------------------------------------------------------------------

function openMessageMenu(id) {
  const message = messages.find((m) => m.id === id);
  if (!message) return;
  const mine = message.sender_id === state.me.id;
  const deleted = message.meta?.deleted;
  const items = [];
  if (message.kind === "text" && !deleted) {
    items.push({
      icon: "copy",
      label: t("copy"),
      onClick: () => navigator.clipboard?.writeText(message.body).then(() => toast(t("copied"))).catch(() => toast(t("errCopy"))),
    });
  }
  if ((message.kind === "image" || message.kind === "video") && message.media_path && !message.local) {
    items.push({ icon: "download", label: t("save"), onClick: () => saveMedia(message) });
  }
  if (message.failed && message.retry) items.push({ icon: "send", label: t("retry"), onClick: () => message.retry() });
  if (message.failed || (message.local && uploads.has(id))) {
    items.push({
      icon: "close",
      label: t("cancelSending"),
      danger: true,
      onClick: () => (uploads.has(id) ? uploads.get(id).abort() : dropLocal(id)),
    });
  }
  if (mine && !deleted && message.kind !== "call" && !message.pending && !message.failed) {
    items.push({ icon: "delete", label: t("deleteForEveryone"), danger: true, onClick: () => deleteMessage(message) });
  }
  if (items.length) openSheet({ items });
}

async function deleteMessage(message) {
  const ok = await confirmDialog({ title: t("deleteForEveryone"), text: t("deleteConfirm"), ok: t("delete"), danger: true });
  if (!ok) return;
  try {
    const rows = await rpc("delete_message", { p_message: message.id });
    merge([{ ...message, body: null, media_path: null, meta: { deleted: true }, local: null, pending: false, failed: false }]);
    render();
    const files = (rows || []).flatMap((r) => [r.media_path, r.poster_path]);
    removeMediaFiles(files).catch(() => {});
    refreshChats();
  } catch (error) {
    toast(errorText(error));
  }
}

// ---------------------------------------------------------------------
// Read ticks
// ---------------------------------------------------------------------

async function markRead() {
  if (!current || document.visibilityState !== "visible") return;
  const unread = messages.some((m) => m.sender_id !== state.me.id && !m.read_at);
  if (!unread) return;
  const { error } = await sb.rpc("mark_read", { conversation: current.id });
  if (!error) {
    const now = new Date().toISOString();
    messages.forEach((m) => {
      if (m.sender_id !== state.me.id && !m.read_at) m.read_at = now;
    });
    refreshChats();
  }
}
const markReadSoon = debounce(markRead, 500);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") markReadSoon();
});

// ---------------------------------------------------------------------
// Older messages
// ---------------------------------------------------------------------

async function loadOlder() {
  if (loadingOlder || !hasOlder || !current) return;
  const oldest = messages.find((m) => !m.pending && !m.failed && !m.local);
  if (!oldest) return;
  loadingOlder = true;
  const id = current.id;
  const { data, error } = await sb
    .from("messages")
    .select("*")
    .eq("conversation_id", id)
    .lt("created_at", oldest.created_at)
    .order("created_at", { ascending: false })
    .limit(CONFIG.PAGE_SIZE);
  loadingOlder = false;
  if (current?.id !== id) return;
  if (error) {
    toast(errorText(error));
    return;
  }
  hasOlder = data.length === CONFIG.PAGE_SIZE;
  const box = scroller();
  const fromBottom = box.scrollHeight - box.scrollTop;
  merge(data);
  render();
  box.scrollTop = box.scrollHeight - fromBottom;   // keep the same messages in view
}

function onScroll() {
  if (scroller().scrollTop < 80 && hasOlder) loadOlder();
  if (isNearBottom()) $("#jump-latest").hidden = true;
}

// ---------------------------------------------------------------------
// The message list
// ---------------------------------------------------------------------

/** Adds or updates messages by id. A full row from the server clears pending/failed. */
function merge(rows) {
  for (const row of rows) {
    if (row.conversation_id !== current?.id) continue;
    const fromServer = "created_at" in row && !("pending" in row);
    const index = messages.findIndex((m) => m.id === row.id);
    const updated = index >= 0 ? { ...messages[index], ...row } : { ...row };
    if (fromServer) {
      updated.pending = false;
      updated.failed = false;
      if (updated.media_path || updated.meta?.deleted) updated.local = null;
    }
    if (index >= 0) messages[index] = updated;
    else if (row.created_at) messages.push(updated);
  }
  // Unsent messages stay at the bottom; the rest by server time.
  const key = (m) => (m.pending || m.failed ? Number.MAX_SAFE_INTEGER : Date.parse(m.created_at));
  messages.sort((a, b) => key(a) - key(b));
}

function signature(m) {
  return [m.kind, m.meta?.deleted ? "d" : "", m.meta?.expired ? "e" : "", m.local ? `l${m.local.url || ""}` : m.media_path || "",
    m.meta?.status || "", m.body || ""].join("|");
}

function render() {
  if (!current) return;
  const list = $("#message-list");
  $("#load-older").hidden = !hasOlder;
  if (!messages.length) {
    const name = current.conv?.other_display_name ?? "";
    // like Messenger: tapping the waving hand sends it as the first message
    const wave = el("button", { class: "wave", type: "button", "aria-label": t("sendWave"), title: t("sendWave"), onclick: () => sendBody("👋") }, "👋");
    list.replaceChildren(el("div", { class: "chat-empty" }, wave, t("sayHello", { name })));
    return;
  }
  const items = [];
  let previous = null;
  for (const message of messages) {
    const date = new Date(message.created_at);
    const newDay = !previous || !sameCalendarDay(new Date(previous.created_at), date);
    if (newDay) items.push(el("div", { class: "day" }, el("span", {}, formatDay(date))));

    let node = nodes.get(message.id);
    const sig = signature(message);
    if (!node || node.dataset.sig !== sig) {
      node = buildMessage(message);
      node.dataset.sig = sig;
      nodes.set(message.id, node);
    }
    updateMessage(node, message);
    const grouped = !newDay && previous.sender_id === message.sender_id && previous.kind !== "call" &&
      message.kind !== "call" && date - new Date(previous.created_at) < 5 * 60 * 1000;
    node.classList.toggle("grouped", grouped);
    items.push(node);
    previous = message;
  }
  // If the newest messages were in view, keep them in view (e.g. a photo bubble growing after upload).
  const stick = isNearBottom();
  list.replaceChildren(...items);
  if (stick) scroller().scrollTop = scroller().scrollHeight;
}

function buildMessage(message) {
  const mine = message.sender_id === state.me.id;
  const deleted = message.meta?.deleted;
  const isMedia = (message.kind === "image" || message.kind === "video") && !deleted;
  const jumbo = message.kind === "text" && !deleted && isEmojiOnly(message.body);
  const bubble = el("div", { class: `bubble ${isMedia ? "media" : ""}` });
  const node = el("div", { class: `msg ${mine ? "mine" : "theirs"} ${jumbo ? "jumbo" : ""}`, dataset: { id: message.id } }, bubble);

  if (deleted) {
    bubble.append(el("span", { class: "deleted-text" }, icon("block"), t(mine ? "youDeleted" : "messageDeleted")));
  } else if (message.kind === "text") {
    bubble.append(el("div", { class: "text" }, linkify(message.body || "")));
  } else if (isMedia) {
    const title = `${mine ? t("you") : current.conv?.other_display_name || ""} · ${formatTime(new Date(message.created_at))}`;
    bubble.append(mediaContent(message, () => openViewer(message, title)));
  } else if (message.kind === "call") {
    bubble.append(callRecord(message, mine));
  }

  bubble.append(el("span", { class: "meta" }, el("time", {}), mine && message.kind !== "call" ? el("span", { class: "status" }) : null));
  if (mine) {
    node.addEventListener("click", (event) => {
      const m = messages.find((x) => x.id === message.id);
      if (m?.failed && !event.target.closest(".media-box")) openMessageMenu(m.id);
    });
  }
  return node;
}

/** "Outgoing video call · 2:15", "Missed voice call", ... (the sender is always the caller) */
function callRecord(message, iCalled) {
  const meta = message.meta || {};
  const video = meta.call_kind === "video";
  const kind = video ? t("videoCall") : t("voiceCall");
  const missedForMe = !iCalled && ["missed", "cancelled", "busy"].includes(meta.status);
  let title;
  let detail = "";
  switch (meta.status) {
    case "ended":
      title = iCalled ? t("outgoingCallKind", { kind }) : t("incomingCallKind", { kind });
      detail = formatDuration(meta.duration || 0);
      break;
    case "declined":
      title = kind;
      detail = t(iCalled ? "callDeclinedByThem" : "callDeclinedByMe");
      break;
    case "busy":
      title = iCalled ? kind : t("missedCallKind", { kind });
      detail = iCalled ? t("callBusy") : "";
      break;
    case "failed":
      title = kind;
      detail = t("callFailed");
      break;
    default:   // missed / cancelled
      title = iCalled ? kind : t("missedCallKind", { kind });
      detail = iCalled ? t("callNoAnswer") : "";
  }
  return el("button", {
    class: "call-record",
    type: "button",
    onclick: () => startCall(message.conversation_id, video ? "video" : "audio"),
    "aria-label": t("callBack"),
  },
  el("span", { class: `call-icon ${missedForMe ? "missed" : ""}` }, icon(missedForMe ? "missed" : video ? "video" : "phone")),
  el("span", {}, el("b", {}, title), detail ? el("small", {}, detail) : null));
}

const STATUS_ICON = { pending: "clock", sent: "check", read: "checks", failed: "warning" };
const STATUS_TEXT = { pending: "sending", sent: "sent", read: "read", failed: "failedTapRetry" };

function updateMessage(node, message) {
  node.querySelector(".meta time").textContent = formatTime(new Date(message.created_at));
  const status = node.querySelector(".status");
  if (!status) return;
  const s = message.failed ? "failed" : message.pending ? "pending" : message.read_at ? "read" : "sent";
  if (status.dataset.s === s) return;
  status.dataset.s = s;
  status.replaceChildren(icon(STATUS_ICON[s]));
  status.title = t(STATUS_TEXT[s]);
  node.classList.toggle("failed", s === "failed");
}

// ---------------------------------------------------------------------
// Emoji, scrolling, the text box
// ---------------------------------------------------------------------

function toggleEmoji() {
  const panel = $("#emoji-panel");
  if (panel.hidden) {
    renderEmojiPanel(panel, insertEmoji);
    input().blur();   // hide the keyboard, show the panel instead
    panel.hidden = false;
    scrollToBottom(false);
  } else {
    panel.hidden = true;
  }
}

function insertEmoji(emoji) {
  const box = input();
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? box.value.length;
  box.value = box.value.slice(0, start) + emoji + box.value.slice(end);
  const caret = start + emoji.length;
  box.setSelectionRange?.(caret, caret);
  autoGrow();
}

function isNearBottom() {
  const box = scroller();
  return box.scrollHeight - box.scrollTop - box.clientHeight < 140;
}

function scrollToBottom(smooth) {
  const box = scroller();
  requestAnimationFrame(() => box.scrollTo({ top: box.scrollHeight, behavior: smooth ? "smooth" : "auto" }));
  $("#jump-latest").hidden = true;
}

function autoGrow() {
  const box = input();
  box.style.height = "auto";
  box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
}
