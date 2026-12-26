// =====================================================================
// Stories (web 1.7.0, STORIES-PLAN.md; 1.7.1 STORY-REACTION-PLAN.md): a photo, a short video
// (≤ 30 s, made small on the phone) or a text on a coloured background, gone after 24 hours, seen by
// the people you have written to. A row of circles at the top of Chats (like Messenger): the story's
// picture in the circle (a text story: a bubble above the profile picture), a green dot when online,
// and people who are online without a story. A full-screen viewer plays one person's stories one after
// another, then the next person's. The owner sees who viewed each story (and who gave it a ❤️) and can
// delete it; others can reply or give a ❤️ (both become a message in the one-to-one chat). The server
// keeps the rules (database sections 20 + 21) and removes old files.
// =====================================================================
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import { $, el, icon, avatar, personOf, toast, errorText, confirmDialog, alertDialog, trackOverlay, untrackOverlay, uuid, openSheet } from "./ui.js";
import { t } from "./i18n.js";
import { compressImage, isPhoto, videoInfo, uploadFile } from "./media.js";
import { compressSupported, compressVideo, hasSound, extensionFor } from "./video.js";
import { onChatsChange, getConversationWith, getConversations } from "./chats.js";
import { notifyMessage } from "./push.js";
import { isOnline, onPresence } from "./presence.js";

const PHOTO_MS = 5000;          // a photo stays this long
const TEXT_MS = 6000;           // a text story stays this long
const MAX_TEXT = 200;
const THUMB_SIDE = 320;         // the small picture for the circle (photo stories)
const MAX_ONLINE = 20;          // people shown only because they are online
const MAX_VIDEO_SECONDS = 30;
const MAX_MB = 15;              // the "stories" bucket's limit
const MB = 1024 * 1024;

let stories = [];               // story_list(): every live story I may see
let lastLoad = 0;
let channel = null;
let posting = null;             // { progress } while my new story uploads
let viewer = null;              // the open viewer

/** Text story backgrounds (meta.bg); an unknown name shows blue. */
export const STORY_BGS = {
  blue: "linear-gradient(160deg, #4fa6ff, #1f5fd6)",
  purple: "linear-gradient(160deg, #a78bfa, #7c3aed)",
  pink: "linear-gradient(160deg, #f9a8d4, #db2777)",
  orange: "linear-gradient(160deg, #fdba74, #ea580c)",
  green: "linear-gradient(160deg, #4ade80, #15803d)",
  black: "linear-gradient(160deg, #374151, #0b0f19)",
};
const bgOf = (name) => STORY_BGS[name] || STORY_BGS.blue;

// ---------------------------------------------------------------------
// Loading and the row of circles
// ---------------------------------------------------------------------

export function initStories() {
  // the chat list reloads often (new messages): stories at most every 20 s from there
  onChatsChange(() => {
    if (Date.now() - lastLoad > 20000) loadStories();
    else renderRow();   // (who is shown as online comes from the chat list)
  });
  onPresence(() => renderRow());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.me) loadStories();
  });
}

/** After login: live updates for new / deleted stories (a channel of its own, so nothing else depends on it). */
export function startStories() {
  stopStories();
  channel = sb.channel("stories-changes", { config: { private: true } })   // web 1.12.1: logged in only (REALTIME-PLAN.md)
    .on("postgres_changes", { event: "*", schema: "public", table: "stories" }, () => loadStories())
    .subscribe();
  loadStories();
}

export function stopStories() {
  if (channel) sb.removeChannel(channel);
  channel = null;
  stories = [];
}

export async function loadStories() {
  if (!state.me) return;
  lastLoad = Date.now();
  let { data, error } = await sb.rpc("story_list", { p_text: true });
  if (error) ({ data, error } = await sb.rpc("story_list"));   // (a database before 1.7.1: photos and videos only)
  if (error) {
    renderRow();   // (a database without stories yet: just the online people)
    return;
  }
  stories = data || [];
  renderRow();
}

/** One entry per person: mine first, then people with stories I haven't seen, newest first. */
function groups() {
  const byUser = new Map();
  for (const s of stories) {
    if (!byUser.has(s.user_id)) byUser.set(s.user_id, { userId: s.user_id, name: s.display_name, url: s.avatar_url, items: [] });
    byUser.get(s.user_id).items.push(s);
  }
  const list = [...byUser.values()];
  list.forEach((g) => {
    g.items.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    g.mine = g.userId === state.me?.id;
    g.unseen = !g.mine && g.items.some((s) => !s.seen);
    g.latest = Date.parse(g.items[g.items.length - 1].created_at);   // (no Array at(): older Android WebViews)
    g.online = !g.mine && isOnline(g.userId);
  });
  return list.sort((a, b) => (b.mine - a.mine) || (b.unseen - a.unseen) || (b.latest - a.latest));
}

function renderRow() {
  const row = $("#story-row");
  if (!row || !state.me) return;
  const list = groups();
  const mine = list.find((g) => g.mine);
  const me = { ...personOf(state.me), name: state.me.display_name };
  const add = el("button", {
    class: "story-add", type: "button", "aria-label": t("addStory"),
    onclick: (event) => {
      event.stopPropagation();
      pickStory();
    },
  }, icon("plus"));
  const myFace = mine ? storyFace(mine) : { face: avatar(me, "story") };
  const myCircle = el("button", {
    class: `story-item mine${mine ? " has" : ""}`, type: "button",
    onclick: () => (mine ? openViewer(list.indexOf(mine)) : pickStory()),
  },
  el("span", { class: `story-ring${mine ? " seen" : " none"}` }, myFace.face, myFace.bubble,
    posting ? el("span", { class: "story-progress" }, `${Math.round(posting.progress * 100)}%`) : null),
  add,
  el("span", { class: "story-name" }, t(mine ? "yourStory" : "addStory")));
  const others = list.filter((g) => !g.mine).map((g) => {
    const { face, bubble } = storyFace(g);
    return el("button", {
      class: "story-item", type: "button", "data-user": g.userId, onclick: () => openViewer(list.indexOf(g)),
    },
    el("span", { class: `story-ring${g.unseen ? "" : " seen"}` }, face, bubble),
    el("span", { class: "story-name" }, g.name));
  });
  // people in my one-to-one chats who are online now but have no story: profile picture + green dot
  const withStory = new Set(list.map((g) => g.userId));
  const onlineOnly = getConversations()
    .filter((c) => c.kind !== "group" && !c.hidden && c.other_id && !withStory.has(c.other_id) && isOnline(c.other_id))
    .slice(0, MAX_ONLINE)
    .map((c) => el("button", {
      class: "story-item online-only", type: "button", "data-online": c.other_id, onclick: () => { location.hash = `#/chat/${c.id}`; },
    },
    el("span", { class: "story-ring none" }, avatar(personOf(c, "other_"), "story", true)),
    el("span", { class: "story-name" }, c.other_display_name || "")));
  row.replaceChildren(myCircle, ...others, ...onlineOnly);
  row.classList.toggle("has-bubbles", Boolean(row.querySelector(".story-bubble")));
  row.hidden = false;
}

/** What a person's circle shows: their newest story's picture, or (text) their profile picture + a bubble. */
function storyFace(g) {
  const s = g.items[g.items.length - 1];
  const face = avatar({ id: g.userId, name: g.name, url: g.url }, "story", g.online);
  if (s.kind === "text") return { face, bubble: el("span", { class: "story-bubble" }, s.caption || "") };
  const path = s.poster_path || (s.kind === "image" ? s.media_path : null);
  if (path) {
    const img = el("img", { class: "story-thumb", alt: "" });   // over the profile picture once it loads
    face.append(img);
    setThumb(img, path);
  }
  return { face, bubble: null };
}

// ---------------------------------------------------------------------
// Posting a story
// ---------------------------------------------------------------------

let picker = null;
function pickStory() {
  if (posting) return toast(t("storyPosting"));
  openSheet({
    title: t("storyNewTitle"),
    items: [
      { icon: "compose", label: t("storyWrite"), onClick: composeText },
      { icon: "image", label: t("storyMedia"), onClick: pickFile },
    ],
  });
}

function pickFile() {
  if (!picker) {
    picker = el("input", { type: "file", accept: "image/*,video/*", hidden: true });
    picker.addEventListener("change", () => {
      const file = picker.files?.[0];
      picker.value = "";
      if (file) compose(file);
    });
    document.body.append(picker);
  }
  picker.click();
}

async function compose(file) {
  const isVideo = file.type.startsWith("video/");
  if (!isVideo && !isPhoto(file)) return toast(t("errFileType"));
  let info = null;
  if (isVideo) {
    info = await videoInfo(file);
    if (info.duration && info.duration > MAX_VIDEO_SECONDS + 0.5) return toast(t("storyTooLong", { s: MAX_VIDEO_SECONDS }), 5000);
    if (!compressSupported() && file.size > MAX_MB * MB) return toast(t("errTooBig", { mb: MAX_MB }), 5000);
  }
  const url = URL.createObjectURL(file);
  const preview = isVideo
    ? el("video", { class: "story-compose-media", src: url, muted: true, autoplay: true, loop: true, playsInline: true })
    : el("img", { class: "story-compose-media", src: url, alt: "" });
  if (isVideo) preview.muted = true;
  const caption = el("input", { class: "story-caption-input", type: "text", maxlength: 200, placeholder: t("storyCaption") });
  const ok = await confirmDialog({
    title: t("storyNew"), text: t("storyWhoSees"), ok: t("storyShare"),
    extra: el("div", { class: "story-compose" }, preview, caption),
  });
  URL.revokeObjectURL(url);
  if (ok) post(file, info, caption.value.trim());
}

async function post(file, info, caption) {
  const id = uuid();
  const me = state.me.id;
  const isVideo = file.type.startsWith("video/");
  posting = { progress: 0 };
  renderRow();
  const progress = (p) => {
    posting.progress = p;
    const label = $("#story-row .story-progress");
    if (label) label.textContent = `${Math.round(p * 100)}%`;
  };
  try {
    let row;
    if (!isVideo) {
      const photo = await compressImage(file, CONFIG.IMAGE_MAX_SIDE, 0.82);
      const path = `${me}/${id}.jpg`;
      // a small copy for the circle in the row (~30 KB instead of the whole photo)
      let thumbPath = null;
      try {
        const thumb = await compressImage(file, THUMB_SIDE, 0.7);
        if (thumb.blob.size < photo.blob.size) {
          thumbPath = `${me}/${id}-thumb.jpg`;
          await uploadFile("stories", thumbPath, thumb.blob, thumb.mime);
        }
      } catch (error) {
        console.warn("story thumbnail failed, the circle uses the photo", error);
        thumbPath = null;
      }
      await uploadFile("stories", path, photo.blob, photo.mime, { onProgress: progress });
      row = { id, kind: "image", media_path: path, poster_path: thumbPath, meta: { width: photo.width, height: photo.height, size: photo.blob.size, mime: photo.mime } };
    } else {
      // made small first (720p, like videos in chats) when it is big or sharp
      let blob = file;
      let mime = file.type || "video/mp4";
      let width = info.width;
      let height = info.height;
      if (compressSupported() && info.width && (file.size > 4 * MB || Math.min(info.width, info.height) > CONFIG.VIDEO_SHORT_SIDE)) {
        try {
          const small = await compressVideo(file, info, { onProgress: (p) => progress(p * 0.7) });
          const soundLost = small.hadSound && (await hasSound(small.blob)) === false;
          if (!soundLost && small.blob.size && small.blob.size < file.size) ({ blob, mime, width, height } = small);
        } catch (error) {
          console.warn("story video compression failed, using the original", error);
        }
      }
      if (blob.size > MAX_MB * MB) throw Object.assign(new Error(t("errTooBig", { mb: MAX_MB })), { userText: t("errTooBig", { mb: MAX_MB }) });
      const ext = blob === file ? ((file.name.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "mp4") : extensionFor(mime);
      const path = `${me}/${id}.${ext}`;
      const posterPath = info.poster ? `${me}/${id}-poster.jpg` : null;
      if (info.poster) await uploadFile("stories", posterPath, info.poster, "image/jpeg");
      await uploadFile("stories", path, blob, mime, { onProgress: (p) => progress(0.7 + p * 0.3) });
      row = { id, kind: "video", media_path: path, poster_path: posterPath, meta: { width, height, duration: Math.round(info.duration || 0), size: blob.size, mime } };
    }
    const { error } = await sb.from("stories").insert({ ...row, caption: caption || null });
    if (error) throw error;
    toast(t("storyPosted"));
  } catch (error) {
    toast(error?.userText || (/too many stories/i.test(error?.message || "") ? t("storyTooMany") : errorText(error)), 5000);
  } finally {
    posting = null;
    await loadStories();
  }
}

// ---------------------------------------------------------------------
// A text story: full screen, a colour, the text in the middle
// ---------------------------------------------------------------------

let writer = null;
function composeText() {
  if (posting) return toast(t("storyPosting"));
  let bg = "blue";
  const input = el("textarea", { class: "stc-input", maxlength: MAX_TEXT, rows: 1, placeholder: t("storyTextPlaceholder"), "aria-label": t("storyWrite") });
  const count = el("div", { class: "stc-count" }, `0 / ${MAX_TEXT}`);
  const share = el("button", { class: "stc-share", type: "button", disabled: true, onclick: () => postText() }, t("addStory"));
  const close = el("button", { class: "stc-close sv-btn", type: "button", "aria-label": t("close"), onclick: () => closeWriter() }, icon("close"));
  const box = el("div", { class: "story-writer", id: "story-writer", style: { background: bgOf(bg) } });
  const colors = el("div", { class: "stc-colors", role: "radiogroup", "aria-label": t("storyColor") },
    ...Object.keys(STORY_BGS).map((name) => el("button", {
      class: `stc-color${name === bg ? " on" : ""}`, type: "button", "data-bg": name, role: "radio",
      "aria-checked": String(name === bg), "aria-label": name, style: { background: bgOf(name) },
      onclick: () => {
        bg = name;
        box.style.background = bgOf(bg);
        for (const b of colors.children) {
          b.classList.toggle("on", b.dataset.bg === bg);
          b.setAttribute("aria-checked", String(b.dataset.bg === bg));
        }
        input.focus();
      },
    })));
  const fit = () => {
    const n = [...input.value].length;
    count.textContent = `${n} / ${MAX_TEXT}`;
    share.disabled = !input.value.trim();
    // long text: smaller letters, and the box grows with it
    input.classList.toggle("long", n > 80);
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, window.innerHeight * 0.5)}px`;
  };
  input.addEventListener("input", fit);
  box.append(close, el("div", { class: "stc-middle" }, input), count, colors, share);
  ($("#app") || document.body).append(box);
  writer = { box, input, get bg() { return bg; } };
  trackOverlay(closeWriter);
  setTimeout(() => input.focus(), 50);

  async function postText() {
    const text = input.value.trim();
    if (!text || posting) return;
    closeWriter();
    posting = { progress: 1 };
    renderRow();
    try {
      const { error } = await sb.from("stories").insert({ id: uuid(), kind: "text", caption: text.slice(0, MAX_TEXT), meta: { bg } });
      if (error) throw error;
      toast(t("storyPosted"));
    } catch (error) {
      toast(/too many stories/i.test(error?.message || "") ? t("storyTooMany") : errorText(error), 5000);
    } finally {
      posting = null;
      await loadStories();
    }
  }
}

function closeWriter(fromBack = false) {
  if (!writer) return;
  writer.box.remove();
  writer = null;
  if (fromBack !== true) untrackOverlay(closeWriter);
}

// ---------------------------------------------------------------------
// Files (private bucket: short-lived signed links)
// ---------------------------------------------------------------------

const links = new Map();   // path -> { url, until }
async function fileUrl(path) {
  const hit = links.get(path);
  if (hit && hit.until > Date.now()) return hit.url;
  const { data, error } = await sb.storage.from("stories").createSignedUrl(path, 3600);
  if (error) throw error;
  links.set(path, { url: data.signedUrl, until: Date.now() + 50 * 60 * 1000 });
  return data.signedUrl;
}

// the circles' pictures: one request for all of them
const thumbWaiting = new Map();   // path -> [img]
let thumbTimer = 0;
function setThumb(img, path) {
  const hit = links.get(path);
  if (hit && hit.until > Date.now()) {
    img.src = hit.url;
    return;
  }
  if (!thumbWaiting.has(path)) thumbWaiting.set(path, []);
  thumbWaiting.get(path).push(img);
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(fetchThumbs, 0);
}

async function fetchThumbs() {
  const waiting = new Map(thumbWaiting);
  thumbWaiting.clear();
  if (!waiting.size) return;
  const { data, error } = await sb.storage.from("stories").createSignedUrls([...waiting.keys()], 3600);
  if (error || !Array.isArray(data)) return;   // the profile picture stays
  for (const item of data) {
    if (!item?.signedUrl || item.error || !item.path) continue;
    links.set(item.path, { url: item.signedUrl, until: Date.now() + 50 * 60 * 1000 });
    for (const img of waiting.get(item.path) || []) img.src = item.signedUrl;
  }
}

// ---------------------------------------------------------------------
// The viewer
// ---------------------------------------------------------------------

function buildViewer() {
  const bars = el("div", { class: "sv-bars" });
  const who = el("div", { class: "sv-who" });
  const menu = el("button", { class: "sv-btn sv-menu", type: "button", "aria-label": t("storyDelete"), onclick: (e) => { e.stopPropagation(); deleteCurrent(); } }, icon("delete"));
  const close = el("button", { class: "sv-btn", type: "button", "aria-label": t("close"), onclick: (e) => { e.stopPropagation(); closeViewer(); } }, icon("close"));
  const stage = el("div", { class: "sv-stage" });
  const caption = el("div", { class: "sv-caption" });
  const viewers = el("button", { class: "sv-viewers", type: "button", onclick: (e) => { e.stopPropagation(); showViewers(); } });
  const reply = el("input", { class: "sv-reply", type: "text", maxlength: 1000, placeholder: t("storyReply"), enterkeyhint: "send" });
  const send = el("button", { class: "sv-send", type: "button", "aria-label": t("send"), onclick: (e) => { e.stopPropagation(); sendReply(); } }, icon("send"));
  const heart = el("button", { class: "sv-heart", type: "button", "aria-label": t("storyLove"), "aria-pressed": "false", onclick: (e) => { e.stopPropagation(); react(); } }, icon("heart"));
  const foot = el("div", { class: "sv-foot" }, viewers, el("div", { class: "sv-reply-box" }, reply, send), heart);
  const box = el("div", { class: "story-viewer", id: "story-viewer", hidden: true },
    bars, el("div", { class: "sv-head" }, who, menu, close), stage, caption, foot);

  reply.addEventListener("focus", () => pause(true));
  reply.addEventListener("blur", () => { if (!reply.value.trim()) pause(false); });
  reply.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sendReply(); } });
  // tap left = back, tap right = next, hold = pause, swipe down = close
  let down = null;
  stage.addEventListener("pointerdown", (e) => {
    down = { x: e.clientX, y: e.clientY, at: Date.now(), held: false };
    down.timer = setTimeout(() => { if (down) { down.held = true; pause(true); } }, 220);
  });
  const up = (e) => {
    if (!down) return;
    clearTimeout(down.timer);
    const d = down;
    down = null;
    if (d.held) return pause(false);
    if (e.clientY - d.y > 90) return closeViewer();
    if (Math.abs(e.clientX - d.x) > 40) return;   // a sideways drag: nothing
    if (e.clientX < stage.getBoundingClientRect().width / 3) prev(); else next();
  };
  stage.addEventListener("pointerup", up);
  stage.addEventListener("pointercancel", () => { if (down) { clearTimeout(down.timer); if (down.held) pause(false); down = null; } });
  ($("#app") || document.body).append(box);
  return { box, bars, who, menu, stage, caption, viewers, reply, send, heart, foot };
}

let parts = null;

function openViewer(groupIndex) {
  const list = groups();
  if (!list[groupIndex]) return;
  parts ||= buildViewer();
  parts.reply.placeholder = t("storyReply");   // (the language may have changed since it was built)
  parts.heart.setAttribute("aria-label", t("storyLove"));
  viewer = { list, g: groupIndex, i: 0, paused: false, held: false, raf: 0, started: 0, elapsed: 0, duration: PHOTO_MS, media: null };
  const first = list[groupIndex];
  viewer.i = first.mine ? 0 : Math.max(0, first.items.findIndex((s) => !s.seen));
  parts.box.hidden = false;
  document.body.classList.add("story-open");
  trackOverlay(closeViewer);
  show();
}

function current() {
  const g = viewer?.list[viewer.g];
  return g ? { g, s: g.items[viewer.i] } : null;
}

async function show() {
  const now = current();
  if (!now) return closeViewer();
  const { g, s } = now;
  cancelAnimationFrame(viewer.raf);
  viewer.elapsed = 0;
  viewer.started = 0;
  viewer.paused = false;
  viewer.held = false;
  // bars: one per story of this person
  parts.bars.replaceChildren(...g.items.map((_, k) => el("span", { class: "sv-bar" }, el("i", { style: { width: k < viewer.i ? "100%" : "0%" } }))));
  parts.who.replaceChildren(avatar({ id: g.userId, name: g.name, url: g.url }, "sm"),
    el("div", { class: "sv-who-text" }, el("b", {}, g.mine ? t("yourStory") : g.name), el("small", {}, timeAgo(s.created_at))));
  parts.menu.hidden = !g.mine;
  const isText = s.kind === "text";
  parts.box.classList.toggle("text-story", isText);
  parts.box.style.background = isText ? bgOf(s.meta?.bg) : "";
  parts.caption.textContent = isText ? "" : s.caption || "";
  parts.caption.hidden = isText || !s.caption;
  parts.viewers.hidden = !g.mine;
  parts.viewers.replaceChildren(icon("eye"), " ", t("storyViews", { n: s.views || 0 }),
    s.reactions ? el("span", { class: "sv-hearts" }, ` · ❤️ ${s.reactions}`) : null);
  parts.foot.querySelector(".sv-reply-box").hidden = g.mine;
  parts.heart.hidden = g.mine;
  parts.heart.classList.toggle("on", Boolean(s.my_reaction));
  parts.heart.setAttribute("aria-pressed", String(Boolean(s.my_reaction)));
  parts.reply.value = "";

  const token = {};
  viewer.token = token;
  if (isText) {
    viewer.media = null;
    parts.stage.replaceChildren(el("div", { class: `sv-text${[...(s.caption || "")].length > 80 ? " long" : ""}` }, s.caption || ""));
    viewer.duration = TEXT_MS;
    if (!g.mine && !s.seen) {
      s.seen = true;
      rpc("mark_story_viewed", { p_story: s.id }).catch(() => {});
    }
    viewer.started = performance.now();
    tick(token);
    return;
  }
  const media = s.kind === "video"
    ? el("video", { class: "sv-media", playsInline: true, preload: "auto" })
    : el("img", { class: "sv-media", alt: "" });
  viewer.media = media;
  parts.stage.replaceChildren(el("div", { class: "sv-loading" }), media);
  try {
    const url = await fileUrl(s.media_path);
    if (viewer?.token !== token) return;
    if (s.kind === "video") {
      media.src = url;
      await new Promise((resolve, reject) => {
        media.onloadedmetadata = resolve;
        media.onerror = () => reject(new Error("video"));
      });
      if (viewer?.token !== token) return;
      viewer.duration = (Number.isFinite(media.duration) && media.duration > 0 ? media.duration : (s.meta?.duration || 10)) * 1000;
      await media.play().catch(async () => {
        media.muted = true;   // (a browser that won't play sound without a tap)
        await media.play().catch(() => {});
      });
    } else {
      media.src = url;
      await new Promise((resolve, reject) => {
        media.onload = resolve;
        media.onerror = () => reject(new Error("image"));
      });
      if (viewer?.token !== token) return;
      viewer.duration = PHOTO_MS;
    }
    parts.stage.querySelector(".sv-loading")?.remove();
  } catch {
    if (viewer?.token !== token) return;
    parts.stage.replaceChildren(el("div", { class: "sv-gone" }, t("storyGone")));
    viewer.duration = 2000;
  }
  if (!g.mine && !s.seen) {
    s.seen = true;
    rpc("mark_story_viewed", { p_story: s.id }).catch(() => {});
  }
  viewer.started = performance.now();
  tick(token);
}

function tick(token) {
  if (!viewer || viewer.token !== token) return;
  const bar = parts.bars.children[viewer.i]?.firstChild;
  let done;
  if (viewer.media?.tagName === "VIDEO" && viewer.media.duration) {
    done = viewer.media.ended || viewer.media.currentTime >= viewer.media.duration - 0.05;
    if (bar) bar.style.width = `${Math.min(100, (viewer.media.currentTime / viewer.media.duration) * 100)}%`;
  } else {
    const elapsed = viewer.elapsed + (viewer.paused ? 0 : performance.now() - viewer.started);
    done = elapsed >= viewer.duration;
    if (bar) bar.style.width = `${Math.min(100, (elapsed / viewer.duration) * 100)}%`;
  }
  if (done) return next();
  viewer.raf = requestAnimationFrame(() => tick(token));
}

function pause(on) {
  if (!viewer || viewer.paused === on) return;
  if (on) {
    viewer.elapsed += performance.now() - viewer.started;
    viewer.paused = true;
    if (viewer.media?.tagName === "VIDEO") viewer.media.pause();
  } else {
    viewer.started = performance.now();
    viewer.paused = false;
    if (viewer.media?.tagName === "VIDEO") viewer.media.play().catch(() => {});
  }
  parts.box.classList.toggle("paused", on);
}

function next() {
  if (!viewer) return;
  const g = viewer.list[viewer.g];
  if (viewer.i + 1 < g.items.length) {
    viewer.i++;
    return show();
  }
  if (viewer.g + 1 < viewer.list.length) {
    viewer.g++;
    const ng = viewer.list[viewer.g];
    viewer.i = ng.mine ? 0 : Math.max(0, ng.items.findIndex((s) => !s.seen));
    return show();
  }
  closeViewer();
}

function prev() {
  if (!viewer) return;
  if (viewer.i > 0) {
    viewer.i--;
  } else if (viewer.g > 0) {
    viewer.g--;
    viewer.i = 0;
  }
  show();
}

function closeViewer(fromBack = false) {
  if (!viewer) return;
  cancelAnimationFrame(viewer.raf);
  if (viewer.media?.tagName === "VIDEO") viewer.media.pause();
  viewer = null;
  parts.box.hidden = true;
  parts.box.style.background = "";
  parts.box.classList.remove("text-story");
  parts.stage.replaceChildren();
  document.body.classList.remove("story-open");
  if (fromBack !== true) untrackOverlay(closeViewer);
  renderRow();   // seen rings
}

function timeAgo(iso) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (minutes < 1) return t("storyJustNow");
  if (minutes < 60) return t("storyMinutes", { n: minutes });
  return t("storyHours", { n: Math.round(minutes / 60) });
}

async function showViewers() {
  const now = current();
  if (!now?.g.mine) return;
  pause(true);
  try {
    const list = await rpc("story_viewers", { p_story: now.s.id });
    await alertDialog({
      title: t("storyViews", { n: list.length }) + (list.some((v) => v.reaction) ? ` · ❤️ ${list.filter((v) => v.reaction).length}` : ""),
      extra: list.length
        ? el("ul", { class: "list story-viewers" }, ...list.map((v) => el("li", { class: "row" },
          avatar({ id: v.viewer_id, name: v.display_name, url: v.avatar_url }, "sm"),
          el("div", { class: "row-main" },
            el("div", { class: "row-top" }, el("span", { class: "row-name" }, v.display_name)),
            el("div", { class: "row-bottom" }, el("span", { class: "row-sub" }, timeAgo(v.viewed_at)))),
          v.reaction ? el("span", { class: "story-viewer-heart", "aria-label": "❤️" }, "❤️") : null)))
        : el("p", { class: "hint" }, t("storyNoViews")),
    });
  } catch (error) {
    toast(errorText(error));
  }
  pause(false);
}

async function deleteCurrent() {
  const now = current();
  if (!now?.g.mine) return;
  pause(true);
  const ok = await confirmDialog({ title: t("storyDelete"), text: t("storyDeleteText"), ok: t("delete"), danger: true });
  if (!ok) return pause(false);
  const { s, g } = now;
  const { error } = await sb.from("stories").delete().eq("id", s.id);
  if (error) {
    toast(errorText(error));
    return pause(false);
  }
  sb.storage.from("stories").remove([s.media_path, s.poster_path].filter(Boolean)).catch(() => {});
  stories = stories.filter((x) => x.id !== s.id);
  g.items.splice(viewer.i, 1);
  toast(t("storyDeleted"));
  if (!g.items.length) {
    closeViewer();
    return;
  }
  viewer.i = Math.min(viewer.i, g.items.length - 1);
  show();
}

async function sendReply() {
  const now = current();
  const text = parts.reply.value.trim();
  if (!now || now.g.mine || !text) return;
  const { g, s } = now;
  parts.reply.value = "";
  parts.reply.blur();
  try {
    await storyMessage(g, s, text);
    toast(t("storyReplySent"));
  } catch (error) {
    toast(errorText(error));
  }
  pause(false);
}

/** The story a reply / ❤️ message points at (a small picture, or for text: its start and colour). */
function storyRef(g, s) {
  const ref = { id: s.id, owner: g.userId, kind: s.kind };
  if (s.kind === "text") {
    ref.text = [...(s.caption || "")].slice(0, 80).join("");
    ref.bg = s.meta?.bg || "blue";
  } else {
    ref.thumb = s.poster_path || s.media_path;
  }
  return ref;
}

/** A text message in our one-to-one chat about their story (a reply, or "❤️"), with a notification. */
async function storyMessage(g, s, body, extra = {}) {
  let conversationId = getConversationWith(g.userId)?.id;
  if (!conversationId) conversationId = await rpc("get_or_create_conversation", { other: g.userId });
  const id = uuid();
  const { error } = await sb.from("messages").insert({
    id, conversation_id: conversationId, kind: "text", body, meta: { story: { ...storyRef(g, s), ...extra } },
  });
  if (error) throw error;
  notifyMessage(id);
}

/** ❤️ on someone else's story: a big heart; the first time also a message to them (once per story). */
async function react() {
  const now = current();
  if (!now || now.g.mine) return;
  const { g, s } = now;
  burst();
  if (s.my_reaction) return;
  s.my_reaction = "love";
  parts.heart.classList.add("on");
  parts.heart.setAttribute("aria-pressed", "true");
  try {
    const given = await rpc("react_story", { p_story: s.id });
    s.seen = true;
    if (given) await storyMessage(g, s, "❤️", { reaction: "love" });
  } catch (error) {
    s.my_reaction = null;
    if (current()?.s === s) {
      parts.heart.classList.remove("on");
      parts.heart.setAttribute("aria-pressed", "false");
    }
    toast(/story not found/i.test(error?.message || "") ? t("storyGone") : errorText(error));
  }
}

function burst() {
  parts.box.querySelector(".sv-burst")?.remove();
  const big = el("div", { class: "sv-burst", "aria-hidden": "true" }, el("span", { class: "sv-burst-big" }, "❤️"),
    el("span", { class: "sv-burst-s a" }, "❤️"), el("span", { class: "sv-burst-s b" }, "❤️"), el("span", { class: "sv-burst-s c" }, "❤️"));
  big.addEventListener("animationend", (e) => { if (e.target.classList.contains("sv-burst-big")) big.remove(); });
  setTimeout(() => big.remove(), 1500);
  parts.box.append(big);
}

// ---------------------------------------------------------------------
// In a chat: "replied to your story" above the message (with a small picture while the story lives)
// ---------------------------------------------------------------------

export function storyReplyQuote(story, mine) {
  let thumb;
  if (story?.kind === "text") {
    thumb = el("div", { class: "story-quote-text", style: { background: bgOf(story.bg) } }, story.text || "");
  } else {
    thumb = el("img", { class: "story-quote-img", alt: "", hidden: true });
    if (story?.thumb) {
      fileUrl(story.thumb).then((url) => {
        thumb.src = url;
        thumb.hidden = false;
      }).catch(() => {});
    }
  }
  const label = story?.reaction
    ? t(mine ? "storyReactedTheirs" : "storyReactedYours")
    : t(mine ? "storyRepliedTheirs" : "storyRepliedYours");
  return el("div", { class: "story-quote" }, thumb,
    el("span", {}, story?.reaction ? null : icon("reply"), story?.reaction ? null : " ", label));
}

/** Is a story open on screen? */
export const storyOpen = () => Boolean(viewer);
