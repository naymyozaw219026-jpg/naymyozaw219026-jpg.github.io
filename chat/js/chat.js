// One conversation: messages, photos/videos, call records, read ticks, typing, menus, drafts.
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import {
  $, el, icon, avatar, personOf, formatTime, formatDay, sameCalendarDay, linkify, uuid, toast, errorText, isNetworkError,
  debounce, openSheet, closeSheet, confirmDialog, isEmojiOnly, lastSeenText, formatDuration, shareText,
} from "./ui.js";
import { t } from "./i18n.js";
import { getConversation, getConversations, loadChats, refreshChats, deleteChat } from "./chats.js";
import { isOnline, onPresence } from "./presence.js";
import { compressImage, isPhoto, videoInfo, uploadFile, mediaContent, openViewer, saveMedia, removeMediaFiles, signedUrl, thumbOf, photoThumbOf, PREVIEW_SIDE } from "./media.js";
import { dataSaverOn } from "./datasaver.js";
import { compressSupported, shouldCompress, compressVideo, hasSound, extensionFor } from "./video.js";
import { openReport } from "./report.js";
import { storyReplyQuote } from "./stories.js";
import { startCall, updateJoinBar } from "./calls.js";
import { toggleBlock } from "./contacts.js";
import { notifyMessage } from "./push.js";
import { renderEmojiPanel } from "./emoji.js";
import {
  isGroup, groupAvatar, loadMembers, getMembers, personName, ensurePeople, seenBy, systemText, onMembersChange,
  toggleMute, leave as leaveGroup,
} from "./groups.js";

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
let typingName = "";   // groups: who is typing

let replyTo = null;              // the message being answered (shown above the text box)
let editing = null;              // my text message being edited
const reactions = new Map();     // message id -> Map(user id -> emoji)
let voice = null;                // a voice message being recorded
let playingVoice = null;         // the voice message playing now (only one at a time)
const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const EDIT_MINUTES = 15;
// voice recordings: AAC (.m4a) where the phone can, it plays on iPhones and Android alike
const VOICE_TYPES = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];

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
    updateComposerButtons();
  });
  $("#cc-close").addEventListener("click", clearComposeContext);
  if (VOICE_TYPES.some((type) => window.MediaRecorder?.isTypeSupported?.(type))) {
    $("#btn-voice").addEventListener("click", startVoice);
  } else {
    $("#composer").classList.add("no-voice");   // this browser can't record: the send button stays
  }
  $("#voice-cancel").addEventListener("click", () => stopVoice(false));
  $("#voice-send").addEventListener("click", () => stopVoice(true));
  $("#chat-search-input").addEventListener("input", debounce(runSearch, 300));
  $("#chat-search-close").addEventListener("click", closeSearch);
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
  $("#chat-peer").addEventListener("click", () => current && (location.hash = isGroup(current.conv) ? `#/group/${current.id}` : `#/user/${current.id}`));
  // a group's people changed (someone read, joined, left): ticks and names again
  onMembersChange((id) => {
    if (current?.id !== id) return;
    renderHeader();
    render();
  });
  $("#btn-chat-more").addEventListener("click", chatMenu);
  $("#btn-unblock-bar").addEventListener("click", () => current?.conv && toggleBlock(current.conv));

  // Long press (phone) or right click (computer) on a message opens its menu.
  const list = $("#message-list");
  // two fingers on the screen (zooming, a pinch) are never a long press — not even for a moment after
  const fingers = new Set();
  let twoFingersAt = 0;
  const twoFingersLately = () => Date.now() - twoFingersAt < 1500;
  list.addEventListener("contextmenu", (event) => {
    const node = event.target.closest(".msg");
    if (!node) return;
    event.preventDefault();
    if (twoFingersLately()) return;
    openMessageMenu(node.dataset.id);
  });
  let pressTimer = null;
  list.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "mouse") fingers.add(event.pointerId);
    if (fingers.size > 1) {
      twoFingersAt = Date.now();
      clearTimeout(pressTimer);
      pressTimer = null;
      return;
    }
    const node = event.target.closest(".msg");
    if (!node || event.pointerType === "mouse") return;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      if (!twoFingersLately()) openMessageMenu(node.dataset.id);
    }, 550);
  });
  for (const type of ["pointerup", "pointercancel", "pointermove"]) {
    list.addEventListener(type, (event) => {
      if (type !== "pointermove") fingers.delete(event.pointerId);
      clearTimeout(pressTimer);
      pressTimer = null;
    });
  }
  // a swipe to the right on a message answers it (like Messenger / Viber)
  let swipe = null;
  list.addEventListener("pointerdown", (event) => {
    const node = event.target.closest(".msg");
    swipe = node && event.pointerType !== "mouse" ? { id: node.dataset.id, x: event.clientX, y: event.clientY } : null;
  });
  list.addEventListener("pointerup", (event) => {
    if (!swipe) return;
    const dx = event.clientX - swipe.x;
    const dy = Math.abs(event.clientY - swipe.y);
    const message = messages.find((m) => m.id === swipe.id);
    swipe = null;
    if (dx > 70 && dy < 40 && canReply(message)) startReply(message);
  });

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
  replyTo = null;
  editing = null;
  reactions.clear();
  $("#compose-context").hidden = true;
  updateComposerButtons();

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
  if (isGroup(conv)) await loadMembers(id).catch(() => {});
  if (token !== openToken) return;
  renderHeader();
  updateJoinBar(id);   // a group call going on here: "Join"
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
  loadReactions(data.map((m) => m.id));
  knowNames(data);
}

/** Groups: names of people who left (or are named in group lines) — fetched once, then shown. */
async function knowNames(rows) {
  if (!isGroup(current?.conv)) return;
  const ids = rows.flatMap((m) => [m.sender_id, ...(m.meta?.users || [])]);
  if (await ensurePeople(ids)) render();
}

export function closeChat() {
  if (voice) stopVoice(false);
  closeSearch();
  if (current) {
    const draft = input().value;
    if (draft.trim()) sessionStorage.setItem(`draft:${current.id}`, draft);
    else sessionStorage.removeItem(`draft:${current.id}`);
  }
  leaveTyping();
  current = null;
  openToken++;
  $("#emoji-panel").hidden = true;
  updateJoinBar(null);
}

function renderHeader() {
  // web 1.10.10 (audit #7): the chat may be closed (or still opening) when a late answer arrives —
  // e.g. a group's members, reloaded after someone joined, just after leaving the chat
  if (!current?.conv) return;
  const conv = current.conv;
  const group = isGroup(conv);
  $("#chat-avatar").replaceChildren(group ? groupAvatar(conv, "sm") : avatar(personOf(conv, "other_"), "sm", isOnline(conv.other_id)));
  $("#chat-name").textContent = group ? conv.title : conv.other_display_name;
  // (in a group the call buttons start a group call: everyone's phone rings)
  $("#btn-voice-call").hidden = false;
  $("#btn-video-call").hidden = false;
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
  if (isGroup(conv)) {
    if (peerTyping && typingName) {
      status.textContent = t("nameTyping", { name: typingName });
      status.classList.add("typing");
    } else {
      const list = getMembers(conv.id);
      const here = list.filter((m) => m.user_id !== state.me.id && isOnline(m.user_id)).length;
      status.textContent = t("membersCount", { n: list.length || conv.member_count || 0 }) + (here ? ` · ${t("onlineCount", { n: here })}` : "");
    }
    return;
  }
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
  if (isGroup(conv)) {
    openSheet({
      title: conv.title,
      items: [
        { icon: "search", label: t("searchInChat"), onClick: openSearch },
        { icon: "people", label: t("groupInfo"), onClick: () => (location.hash = `#/group/${conv.id}`) },
        { icon: "person-add", label: t("addPeople"), onClick: () => (location.hash = `#/group/${conv.id}/add`) },
        { icon: "bell", label: conv.muted ? t("unmuteGroup") : t("muteGroup"), onClick: () => toggleMute(conv).then(() => (current?.conv && (current.conv = getConversation(conv.id) || current.conv))) },
        {
          icon: "delete", label: t("deleteChat"), danger: true,
          onClick: async () => {
            if (await deleteChat(conv)) location.hash = "#/chats";
          },
        },
        { icon: "logout", label: t("leaveGroup"), danger: true, onClick: () => leaveGroup(conv) },
      ],
    });
    return;
  }
  openSheet({
    title: conv.other_display_name,
    items: [
      { icon: "search", label: t("searchInChat"), onClick: openSearch },
      { icon: "person", label: t("viewContact"), onClick: () => (location.hash = `#/user/${conv.id}`) },
      { icon: "share", label: t("shareTheirUsername"), onClick: () => shareText(conv.other_username) },
      { icon: "block", label: conv.i_blocked ? t("unblock") : t("block"), danger: !conv.i_blocked, onClick: () => toggleBlock(conv) },
      {
        icon: "flag", label: t("reportPersonMenu", { name: conv.other_display_name }), danger: true,
        onClick: () => openReport({ person: { id: conv.other_id, name: conv.other_display_name }, conversationId: conv.id }),
      },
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
  // private (web 1.12.1, REALTIME-PLAN.md): only the people of this chat (schema.sql section 26)
  typingChannel = sb.channel(`typing:${id}`, { config: { broadcast: { self: false }, private: true } });
  typingChannel
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (payload?.user === state.me.id) return;
      peerTyping = true;
      typingName = personName(payload?.user) || payload?.name || "";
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
  typingChannel.send({ type: "broadcast", event: "typing", payload: { user: state.me.id, name: state.me.display_name } }).catch(() => {});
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
  if (isGroup(current.conv)) {
    if (row.kind === "system" && payload.eventType === "INSERT") loadMembers(current.id).then(() => (renderHeader(), render()), () => {});
    knowNames([row]);
  }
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
  updateJoinBar(id);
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
  loadReactions(data.map((m) => m.id));
}

// ---------------------------------------------------------------------
// Sending text
// ---------------------------------------------------------------------

async function sendText() {
  const body = input().value.trim();
  if (!body || !current?.conv) return;
  if (editing) return saveEdit(body);
  input().value = "";
  updateComposerButtons();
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
    reply_to: replyTo?.id || null,
  };
  replyTo = null;
  $("#compose-context").hidden = true;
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
    .insert({ id: message.id, conversation_id: message.conversation_id, kind: "text", body: message.body, reply_to: message.reply_to || null })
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
    const isImage = isPhoto(file);
    if (!isVideo && !isImage) {
      toast(t("errFileType"));
      continue;
    }
    // a big video can still go when this phone can make it smaller (sendOneFile decides)
    if (isVideo && file.size > CONFIG.MAX_VIDEO_MB * 1024 * 1024 && !compressSupported()) {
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
      // data saver (web 1.10.17): a smaller photo (1280 px) — it also wins over "High" quality
      const saver = dataSaverOn();
      const high = localStorage.getItem("photoQuality") === "high" && !saver;
      const maxSide = high ? 2560 : saver ? 1280 : CONFIG.IMAGE_MAX_SIDE;
      const photo = await compressImage(file, maxSide, high ? 0.9 : saver ? 0.75 : 0.82);
      // (a photo sent as it is keeps its own kind — web 1.10.6)
      path = `${conversationId}/${id}.${{ "image/gif": "gif", "image/png": "png", "image/webp": "webp" }[photo.mime] || "jpg"}`;
      meta = { width: photo.width, height: photo.height, size: photo.blob.size, mime: photo.mime };
      // web 1.10.17 (LOW-DATA-PLAN.md B): a small preview next to it, for phones with data saver on
      const preview = await compressImage(photo.blob, PREVIEW_SIDE, 0.7, false).catch(() => null);
      setMeta(id, meta);
      await uploadFile("media", path, photo.blob, photo.mime, { onProgress, signal: controller.signal });
      if (preview?.blob?.size && preview.blob.size < photo.blob.size) {
        try {
          await uploadFile("media", thumbOf(path), preview.blob, "image/jpeg", { signal: controller.signal });
          meta.thumb = preview.blob.size;
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          console.warn("photo preview not sent (the photo still is)", error);
        }
      }
    } else {
      const info = await videoInfo(file);
      const localUrl = info.poster ? URL.createObjectURL(info.poster) : null;
      if (localUrl) setMeta(id, { width: info.width, height: info.height, duration: Math.round(info.duration || 0) }, localUrl);

      // web 1.6.0: big / sharper-than-720p videos are made smaller first (MEDIA-STORAGE-PLAN.md B)
      let video = { blob: file, mime: file.type || "video/mp4", width: info.width, height: info.height, compressed: false };
      if (shouldCompress(file, info)) {
        setCompress(id, 0);
        try {
          const small = await compressVideo(file, info, { onProgress: (p) => setCompress(id, p), signal: controller.signal });
          // the original had sound but the new file has none: keep the original (some phones drop it)
          const soundLost = small.hadSound && (await hasSound(small.blob)) === false;
          if (!soundLost && small.blob.size > 0 && small.blob.size < file.size) {
            video = { blob: small.blob, mime: small.mime, width: small.width, height: small.height, compressed: true };
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          console.warn("video compression failed, sending the original", error);
        }
        setCompress(id, null);
      }
      if (video.blob.size > CONFIG.MAX_VIDEO_MB * 1024 * 1024) {
        const text = info.duration > CONFIG.VIDEO_MAX_MINUTES * 60
          ? t("errVideoTooLong", { min: CONFIG.VIDEO_MAX_MINUTES })
          : t("errTooBig", { mb: CONFIG.MAX_VIDEO_MB });
        throw Object.assign(new Error(text), { userText: text });
      }

      const ext = video.compressed ? extensionFor(video.mime)
        : (file.name.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]/g, "") ||
          (file.type.split("/")[1] || "mp4").replace("quicktime", "mov");
      path = `${conversationId}/${id}.${ext.slice(0, 5)}`;
      const posterPath = `${conversationId}/${id}-poster.jpg`;
      meta = {
        width: video.width, height: video.height, duration: Math.round(info.duration || 0),
        size: video.blob.size, mime: video.mime, poster_path: info.poster ? posterPath : null,
      };
      if (video.compressed) meta.original_size = file.size;
      setMeta(id, meta, localUrl);
      if (info.poster) await uploadFile("media", posterPath, info.poster, "image/jpeg", { signal: controller.signal });
      await uploadFile("media", path, video.blob, video.mime, { onProgress, signal: controller.signal });
    }

    const { data, error } = await sb
      .from("messages")
      .insert({ id, conversation_id: conversationId, kind, media_path: path, meta })
      .select()
      .single();
    if (error) {
      removeMediaFiles([path, meta.poster_path, meta.thumb ? thumbOf(path) : null]).catch(() => {});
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
      toast(error.userText || (/row-level security/i.test(error.message || "") ? t("errBlockedSend") : errorText(error)), 5000);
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

/** "Compressing 45%" on a video being made smaller; null = done (the upload % follows). */
function setCompress(id, progress) {
  const message = messages.find((m) => m.id === id);
  if (message?.local) message.local.compress = progress;
  const label = nodes.get(id)?.querySelector(".progress");
  if (label) {
    label.textContent = progress === null ? "0%" : t("compressing", { p: Math.round(progress * 100) });
    label.classList.toggle("compressing", progress !== null);
  }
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
  if (!message || message.kind === "system") return;
  const mine = message.sender_id === state.me.id;
  const deleted = message.meta?.deleted;
  const items = [];
  const settled = !message.pending && !message.failed && !message.local;
  if (canReply(message)) items.push({ icon: "reply", label: t("reply"), onClick: () => startReply(message) });
  if (mine && message.kind === "text" && !deleted && settled && Date.now() - Date.parse(message.created_at) < EDIT_MINUTES * 60000) {
    items.push({ icon: "compose", label: t("edit"), onClick: () => startEdit(message) });
  }
  if (!deleted && settled && message.kind !== "call" && !message.meta?.expired && (message.kind === "text" || message.media_path)) {
    items.push({ icon: "forward", label: t("forward"), onClick: () => openForward(message) });
  }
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
  if (mine && isGroup(current?.conv) && settled && !deleted) {
    items.push({ icon: "checks", label: t("seenBy"), onClick: () => showSeenBy(message) });
  }
  // web 1.6.3: 🚩 report someone else's message (not call records or group notices)
  if (!mine && !deleted && settled && message.kind !== "call" && message.kind !== "system") {
    items.push({
      icon: "flag", label: t("report"), danger: true,
      onClick: () => openReport({ message: { id: message.id, senderName: senderName(message) }, conversationId: current?.id }),
    });
  }
  // web 1.6.1: any message (mine or someone else's) can be removed from my own view only
  if (!message.pending && !message.failed && !message.local) {
    items.push({ icon: "delete", label: t("deleteForMe"), danger: true, onClick: () => hideMessage(message) });
  }
  if (mine && !deleted && message.kind !== "call" && !message.pending && !message.failed) {
    items.push({ icon: "delete", label: t("deleteForEveryone"), danger: true, onClick: () => deleteMessage(message) });
  }
  const top = !deleted && settled && message.kind !== "call" ? reactionPicker(message) : null;
  if (items.length || top) openSheet({ items, top });
}

/** "Delete for me": gone from my chat only; the others keep it (DELETE-FOR-ME-PLAN.md). */
async function hideMessage(message) {
  const conv = current?.conv;
  const text = isGroup(conv) ? t("deleteForMeTextGroup")
    : t("deleteForMeText", { name: conv?.other_display_name || t("someone") });
  const ok = await confirmDialog({ title: t("deleteForMeTitle"), text, ok: t("delete"), danger: true });
  if (!ok) return;
  try {
    await rpc("hide_message", { p_message: message.id });
    dropLocal(message.id);
    refreshChats();
  } catch (error) {
    toast(errorText(error));
  }
}

async function deleteMessage(message) {
  const ok = await confirmDialog({ title: t("deleteForEveryone"), text: t("deleteConfirm"), ok: t("delete"), danger: true });
  if (!ok) return;
  try {
    const rows = await rpc("delete_message", { p_message: message.id });
    merge([{ ...message, body: null, media_path: null, meta: { deleted: true }, local: null, pending: false, failed: false }]);
    render();
    const files = (rows || []).flatMap((r) => [r.media_path, r.poster_path, photoThumbOf(r.media_path)]);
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
  loadReactions(data.map((m) => m.id));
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
  const quoted = m.reply_to ? messages.find((x) => x.id === m.reply_to) : null;
  const who = isGroup(current?.conv) ? (m.kind === "system" ? systemText(m) : personName(m.sender_id)) : "";
  return [who, m.kind, m.meta?.deleted ? "d" : "", m.meta?.expired ? "e" : "", m.local ? `l${m.local.url || ""}` : m.media_path || "",
    m.meta?.status || "", m.body || "", m.edited_at || "", m.reply_to ? `q${quoted ? snippet(quoted) : "-"}` : "",
    reactionKey(m.id)].join("|");
}

function render() {
  if (!current) return;
  const list = $("#message-list");
  $("#load-older").hidden = !hasOlder;
  if (!messages.length) {
    const name = isGroup(current.conv) ? current.conv.title : current.conv?.other_display_name ?? "";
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
    const grouped = !newDay && previous.sender_id === message.sender_id && !["call", "system"].includes(previous.kind) &&
      !["call", "system"].includes(message.kind) && date - new Date(previous.created_at) < 5 * 60 * 1000;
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
  if (message.kind === "system") {
    return el("div", { class: "msg system", dataset: { id: message.id } }, el("span", { class: "system-line" }, systemText(message)));
  }
  const mine = message.sender_id === state.me.id;
  const deleted = message.meta?.deleted;
  const isMedia = (message.kind === "image" || message.kind === "video") && !deleted;
  const jumbo = message.kind === "text" && !deleted && isEmojiOnly(message.body);
  const bubble = el("div", { class: `bubble ${isMedia ? "media" : ""}` });
  const node = el("div", { class: `msg ${mine ? "mine" : "theirs"} ${jumbo ? "jumbo" : ""}`, dataset: { id: message.id } }, bubble);
  if (!mine && isGroup(current?.conv)) {
    // who wrote it (hidden on the next messages of the same person: .msg.grouped)
    node.insertBefore(el("div", { class: "sender", style: { color: senderColor(message.sender_id) } }, personName(message.sender_id) || t("someone")), bubble);
  }

  if (message.reply_to && !deleted) {
    const original = messages.find((m) => m.id === message.reply_to);
    bubble.append(el("button", {
      class: "quote", type: "button",
      onclick: (event) => {
        event.stopPropagation();
        jumpTo(message.reply_to);
      },
    }, el("b", {}, original ? senderName(original) : t("originalMessage")), original ? el("span", {}, snippet(original)) : null));
  }
  if (deleted) {
    bubble.append(el("span", { class: "deleted-text" }, icon("block"), t(mine ? "youDeleted" : "messageDeleted")));
  } else if (message.kind === "voice") {
    bubble.append(voicePlayer(message));
  } else if (message.kind === "text") {
    // web 1.7.0: a reply to a story — "Replied to your story" (with its picture while it lives)
    if (message.meta?.story) bubble.append(storyReplyQuote(message.meta.story, mine));
    bubble.append(el("div", { class: "text" }, linkify(message.body || "")));
  } else if (isMedia) {
    const title = `${senderName(message)} · ${formatTime(new Date(message.created_at))}`;
    bubble.append(mediaContent(message, () => openViewer(message, title)));
  } else if (message.kind === "call") {
    bubble.append(callRecord(message, mine));
  }

  bubble.append(el("span", { class: "meta" },
    message.edited_at && !deleted ? el("span", { class: "edited" }, t("edited")) : null,
    el("time", {}), mine && message.kind !== "call" ? el("span", { class: "status" }) : null));
  const r = reactions.get(message.id);
  if (r?.size && !deleted) {
    const counts = new Map();
    for (const emoji of r.values()) counts.set(emoji, (counts.get(emoji) || 0) + 1);
    node.append(el("button", {
      class: `reactions ${r.has(state.me.id) ? "mine" : ""}`, type: "button", "aria-label": [...counts.keys()].join(" "),
      onclick: (event) => {
        event.stopPropagation();
        openMessageMenu(message.id);
      },
    }, ...[...counts].map(([emoji, n]) => el("span", {}, emoji, n > 1 ? el("small", {}, String(n)) : null))));
  }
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
  if (meta.group) {
    // "Group video call · 12:34 · 3 people" / "Group video call · Nobody answered"
    const answered = meta.status === "ended";
    return el("button", {
      class: "call-record",
      type: "button",
      onclick: () => startCall(message.conversation_id, video ? "video" : "audio"),
      "aria-label": t("callBack"),
    },
    el("span", { class: `call-icon ${answered ? "" : "missed"}` }, icon(answered ? (video ? "video" : "phone") : "missed")),
    el("span", {}, el("b", {}, t(video ? "groupVideoCall" : "groupVoiceCall")),
      el("small", {}, answered ? `${formatDuration(meta.duration || 0)} · ${t("peopleInCall", { n: meta.people || 2 })}` : t("groupCallNobody"))));
  }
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
  const time = node.querySelector(".meta time");
  if (!time) return;   // a group line
  time.textContent = formatTime(new Date(message.created_at));
  const status = node.querySelector(".status");
  if (!status) return;
  const read = isGroup(current?.conv) ? seenBy(current.id, message).length > 0 : Boolean(message.read_at);
  const s = message.failed ? "failed" : message.pending ? "pending" : read ? "read" : "sent";
  if (status.dataset.s === s) return;
  status.dataset.s = s;
  status.replaceChildren(icon(STATUS_ICON[s]));
  status.title = t(STATUS_TEXT[s]);
  node.classList.toggle("failed", s === "failed");
}

// ---------------------------------------------------------------------
// Reply and edit (the bar above the text box)
// ---------------------------------------------------------------------

function canReply(message) {
  return Boolean(message) && !message.pending && !message.failed && !message.local && !message.meta?.deleted && !["call", "system"].includes(message.kind);
}

function senderName(message) {
  if (message.sender_id === state.me.id) return t("you");
  return isGroup(current?.conv) ? personName(message.sender_id) || t("someone") : current?.conv?.other_display_name || "";
}

/** A steady colour per person for their name in a group. */
const SENDER_COLORS = ["#e8590c", "#2f9e44", "#1c7ed6", "#ae3ec9", "#d6336c", "#0c8599", "#f08c00", "#5f3dc4"];
function senderColor(userId) {
  let hash = 0;
  for (const ch of userId || "") hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return SENDER_COLORS[hash % SENDER_COLORS.length];
}

/** "Seen by Mom, Dad" for my message in a group. */
function showSeenBy(message) {
  const list = seenBy(current.id, message);
  openSheet({
    title: list.length ? t("seenByCount", { n: list.length }) : t("seenByNobody"),
    items: list.map((m) => ({ icon: "checks", label: m.name, onClick: () => {} })),
  });
}

/** A short line about a message: its text, or "📷 Photo", "🎤 Voice message" … */
function snippet(message) {
  if (!message) return t("originalMessage");
  if (message.meta?.deleted) return t("messageDeleted");
  switch (message.kind) {
    case "image": return `📷 ${t("photo")}`;
    case "video": return `🎬 ${t("video")}`;
    case "voice": return `🎤 ${t("voiceMessage")}`;
    case "call": return t("call");
    default: return (message.body || "").slice(0, 100);
  }
}

function showComposeContext(title, text, mode) {
  $("#cc-title").textContent = title;
  $("#cc-snippet").textContent = text;
  $("#compose-context").dataset.mode = mode;
  $("#compose-context").hidden = false;
}

function clearComposeContext() {
  if (editing) {
    input().value = "";
    autoGrow();
  }
  replyTo = null;
  editing = null;
  $("#compose-context").hidden = true;
  updateComposerButtons();
}

function startReply(message) {
  editing = null;
  replyTo = message;
  showComposeContext(t("replyingTo", { name: senderName(message) }), snippet(message), "reply");
  input().focus();
}

function startEdit(message) {
  replyTo = null;
  editing = message;
  showComposeContext(t("editingMessage"), snippet(message), "edit");
  input().value = message.body || "";
  autoGrow();
  updateComposerButtons();
  input().focus();
}

async function saveEdit(body) {
  const message = editing;
  clearComposeContext();
  if (body === message.body) return;
  try {
    const row = await rpc("edit_message", { p_message: message.id, p_body: body });
    if (row) merge([row]);
    render();
    refreshChats();
  } catch (error) {
    toast(/too late/i.test(error.message || "") ? t("editTooLate") : errorText(error));
  }
}

/** The send button while typing, the mic button when the box is empty (like Messenger). */
function updateComposerButtons() {
  $("#composer").classList.toggle("has-text", input().value.trim() !== "" || Boolean(editing));
}

// ---------------------------------------------------------------------
// Reactions (👍 ❤️ 😂 😮 😢 🙏 — one per person per message)
// ---------------------------------------------------------------------

function reactionKey(id) {
  const r = reactions.get(id);
  return r ? [...r].map(([user, emoji]) => user.slice(0, 4) + emoji).sort().join(",") : "";
}

function setReaction(messageId, userId, emoji) {
  if (!reactions.has(messageId)) reactions.set(messageId, new Map());
  const map = reactions.get(messageId);
  if (emoji) map.set(userId, emoji);
  else map.delete(userId);
  if (!map.size) reactions.delete(messageId);
}

async function loadReactions(ids) {
  const list = ids.filter(Boolean);
  if (!list.length || !current) return;
  const { data, error } = await sb.from("message_reactions").select("message_id, user_id, emoji").in("message_id", list);
  if (error || !Array.isArray(data)) return;
  for (const id of list) reactions.delete(id);
  for (const row of data) setReaction(row.message_id, row.user_id, row.emoji);
  render();
}

/** Someone reacted (or changed / removed a reaction) — live. */
export function handleReaction(payload) {
  const row = payload.eventType === "DELETE" ? payload.old : payload.new;
  if (!row?.message_id || !messages.some((m) => m.id === row.message_id)) return;
  setReaction(row.message_id, row.user_id, payload.eventType === "DELETE" ? null : row.emoji);
  render();
}

function reactionPicker(message) {
  const mineNow = reactions.get(message.id)?.get(state.me.id);
  return el("div", { class: "reaction-picker" }, ...REACTIONS.map((emoji) => el("button", {
    type: "button", class: emoji === mineNow ? "on" : "", "aria-label": emoji,
    onclick: async () => {
      await closeSheet();
      toggleReaction(message, emoji);
    },
  }, emoji)));
}

async function toggleReaction(message, emoji) {
  const before = reactions.get(message.id)?.get(state.me.id) || null;
  const next = before === emoji ? null : emoji;
  setReaction(message.id, state.me.id, next);
  render();
  const { error } = next
    ? await sb.from("message_reactions").upsert({ message_id: message.id, user_id: state.me.id, emoji: next })
    : await sb.from("message_reactions").delete().eq("message_id", message.id).eq("user_id", state.me.id);
  if (error) {
    setReaction(message.id, state.me.id, before);
    render();
    toast(errorText(error));
  }
}

// ---------------------------------------------------------------------
// Voice messages
// ---------------------------------------------------------------------

async function startVoice() {
  if (voice || !current?.conv) return;
  const mime = VOICE_TYPES.find((type) => window.MediaRecorder?.isTypeSupported?.(type));
  if (!mime) return toast(t("voiceUnsupported"));
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    return toast(t("micDenied"), 5000);
  }
  if (!current?.conv) return stream.getTracks().forEach((track) => track.stop());
  const recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 });
  const chunks = [];
  recorder.ondataavailable = (event) => event.data?.size && chunks.push(event.data);
  voice = { recorder, stream, chunks, mime, started: Date.now(), timer: null, send: false };
  recorder.onstop = finishVoice;
  recorder.start(250);
  $("#composer").hidden = true;
  $("#voice-bar").hidden = false;
  $("#voice-time").textContent = "0:00";
  voice.timer = setInterval(() => {
    if (!voice) return;
    const seconds = (Date.now() - voice.started) / 1000;
    $("#voice-time").textContent = formatDuration(seconds);
    if (seconds >= 300) stopVoice(true);   // at most 5 minutes
  }, 250);
}

function stopVoice(send) {
  if (!voice) return;
  voice.send = send;
  clearInterval(voice.timer);
  try {
    if (voice.recorder.state !== "inactive") voice.recorder.stop();
    else finishVoice();
  } catch {
    finishVoice();
  }
}

function finishVoice() {
  const recording = voice;
  voice = null;
  if (!recording) return;
  recording.stream.getTracks().forEach((track) => track.stop());
  $("#voice-bar").hidden = true;
  $("#composer").hidden = Boolean(current?.conv?.i_blocked);
  const duration = Math.round((Date.now() - recording.started) / 1000);
  if (!recording.send || duration < 1 || !recording.chunks.length) return;
  const type = recording.mime.split(";")[0];
  sendVoice(new Blob(recording.chunks, { type }), duration, type);
}

async function sendVoice(blob, duration, mime) {
  if (!current?.conv) return;
  const conversationId = current.id;
  const id = uuid();
  const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
  const path = `${conversationId}/${id}.${ext}`;
  const meta = { duration, mime, size: blob.size };
  const message = {
    id, conversation_id: conversationId, sender_id: state.me.id, kind: "voice", body: null, media_path: null, meta,
    created_at: new Date().toISOString(), read_at: null, pending: true, failed: false,
    reply_to: replyTo?.id || null, local: { url: URL.createObjectURL(blob), duration },
  };
  replyTo = null;
  $("#compose-context").hidden = true;
  message.retry = () => {
    dropLocal(id);
    sendVoice(blob, duration, mime);
  };
  merge([message]);
  render();
  scrollToBottom(true);
  try {
    await uploadFile("media", path, blob, mime);
    const { data, error } = await sb
      .from("messages")
      .insert({ id, conversation_id: conversationId, kind: "voice", media_path: path, meta, reply_to: message.reply_to })
      .select()
      .single();
    if (error) {
      removeMediaFiles([path]).catch(() => {});
      throw error;
    }
    merge([{ ...data, local: null }]);
    notifyMessage(data.id);
    refreshChats();
  } catch (error) {
    merge([{ id, conversation_id: conversationId, pending: false, failed: true }]);
    toast(/row-level security/i.test(error.message || "") ? t("errBlockedSend") : errorText(error), 5000);
  } finally {
    if (current?.id === conversationId) render();
  }
}

/** ▶ ───── 0:12 — plays a voice message (one at a time). */
function voicePlayer(message) {
  const duration = message.meta?.duration || message.local?.duration || 0;
  const button = el("button", { class: "vp-play", type: "button", "aria-label": t("play") }, icon("play"));
  const fill = el("span", { class: "vp-fill" });
  const time = el("span", { class: "vp-time" }, formatDuration(duration));
  let sound = null;
  const reset = () => {
    button.replaceChildren(icon("play"));
    fill.style.width = "0";
    time.textContent = formatDuration(duration);
  };
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!sound) {
      const src = message.local?.url || (message.media_path ? await signedUrl(message.media_path).catch(() => null) : null);
      if (!src) return toast(t("errNetwork"));
      sound = new Audio(src);
      sound.addEventListener("timeupdate", () => {
        const total = Number.isFinite(sound.duration) && sound.duration > 0 ? sound.duration : duration || 1;
        fill.style.width = `${Math.min(100, (sound.currentTime / total) * 100)}%`;
        time.textContent = formatDuration(sound.currentTime);
      });
      sound.addEventListener("ended", reset);
      sound.addEventListener("pause", () => button.replaceChildren(icon("play")));
      sound.addEventListener("error", () => toast(t("voiceCantPlay")));
    }
    if (sound.paused) {
      if (playingVoice && playingVoice !== sound) playingVoice.pause();
      playingVoice = sound;
      sound.play().then(() => button.replaceChildren(icon("pause"))).catch(() => toast(t("voiceCantPlay")));
    } else {
      sound.pause();
    }
  });
  return el("div", { class: "voice-player" }, button, el("span", { class: "vp-bar" }, fill), time);
}

// ---------------------------------------------------------------------
// Forward
// ---------------------------------------------------------------------

function openForward(message) {
  const targets = getConversations().filter((c) => !c.hidden && !c.i_blocked && c.id !== message.conversation_id);
  if (!targets.length) return toast(t("noChatsToForward"));
  openSheet({
    title: t("forwardTo"),
    items: targets.map((c) => ({ icon: isGroup(c) ? "people" : "forward", label: isGroup(c) ? c.title : c.other_display_name, onClick: () => forwardTo(c, message) })),
  });
}

async function forwardTo(conv, message) {
  try {
    const row = { id: uuid(), conversation_id: conv.id, kind: message.kind };
    if (message.kind === "text") {
      row.body = message.body;
    } else {
      // photos, videos and voice messages are copied into the other chat's folder
      const ext = (message.media_path.split(".").pop() || "bin").slice(0, 5);
      row.media_path = `${conv.id}/${row.id}.${ext}`;
      const { error } = await sb.storage.from("media").copy(message.media_path, row.media_path);
      if (error) throw error;
      row.meta = { ...(message.meta || {}) };
      if (row.meta.poster_path) {
        const poster = `${conv.id}/${row.id}-poster.jpg`;
        const copied = await sb.storage.from("media").copy(row.meta.poster_path, poster);
        row.meta.poster_path = copied.error ? null : poster;
      }
      if (row.meta.thumb) {   // the photo's preview goes along (web 1.10.17)
        const copied = await sb.storage.from("media").copy(thumbOf(message.media_path), thumbOf(row.media_path));
        if (copied.error) delete row.meta.thumb;
      }
    }
    const { data, error } = await sb.from("messages").insert(row).select().single();
    if (error) throw error;
    notifyMessage(data.id);
    refreshChats();
    toast(t("forwarded"));
  } catch (error) {
    toast(errorText(error));
  }
}

// ---------------------------------------------------------------------
// Search in the chat
// ---------------------------------------------------------------------

function openSearch() {
  $("#chat-search").hidden = false;
  $("#chat-search-input").value = "";
  $("#chat-search-results").hidden = true;
  $("#chat-search-input").focus();
}

function closeSearch() {
  $("#chat-search").hidden = true;
  $("#chat-search-results").replaceChildren();
  $("#chat-search-results").hidden = true;
}

async function runSearch() {
  const query = $("#chat-search-input").value.trim();
  const box = $("#chat-search-results");
  if (query.length < 2 || !current) {
    box.hidden = true;
    return;
  }
  const id = current.id;
  const pattern = `%${query.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const { data, error } = await sb
    .from("messages")
    .select("id, body, created_at, sender_id")
    .eq("conversation_id", id)
    .eq("kind", "text")
    .is("deleted_at", null)
    .ilike("body", pattern)
    .order("created_at", { ascending: false })
    .limit(30);
  if (current?.id !== id || $("#chat-search-input").value.trim() !== query) return;
  box.hidden = false;
  if (error) return box.replaceChildren(el("p", { class: "hint" }, errorText(error)));
  const hits = (data || []).filter((m) => m.body);
  if (!hits.length) return box.replaceChildren(el("p", { class: "hint" }, t("noSearchResults")));
  box.replaceChildren(...hits.map((m) => {
    const when = new Date(m.created_at);
    return el("button", { class: "search-hit", type: "button", onclick: () => goToMessage(m) },
      el("small", {}, `${senderName(m)} · ${formatDay(when)} ${formatTime(when)}`),
      el("span", {}, m.body.slice(0, 120)));
  }));
}

async function goToMessage(message) {
  closeSearch();
  for (let i = 0; i < 20 && hasOlder && !messages.some((m) => m.id === message.id); i++) await loadOlder();
  jumpTo(message.id);
}

/** Scrolls to a message and makes it flash (a reply's quote, a search result). */
function jumpTo(id) {
  const node = nodes.get(id);
  if (!node?.isConnected) return;
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.add("highlight");
  setTimeout(() => node.classList.remove("highlight"), 1600);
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
