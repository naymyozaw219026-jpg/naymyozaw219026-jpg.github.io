// =====================================================================
// Stories (web 1.7.0, STORIES-PLAN.md): a photo or a short video (≤ 30 s, made small on the phone)
// that is gone after 24 hours, seen by the people you have written to. A row of circles at the top
// of Chats; a full-screen viewer plays one person's stories one after another, then the next
// person's. The owner sees who viewed each story and can delete it; others can reply (a message in
// the one-to-one chat). The server keeps the rules (database section 20) and removes old files.
// =====================================================================
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import { $, el, icon, avatar, personOf, toast, errorText, confirmDialog, alertDialog, trackOverlay, untrackOverlay, uuid } from "./ui.js";
import { t } from "./i18n.js";
import { compressImage, videoInfo, uploadFile } from "./media.js";
import { compressSupported, compressVideo, hasSound, extensionFor } from "./video.js";
import { onChatsChange, getConversationWith } from "./chats.js";
import { notifyMessage } from "./push.js";

const PHOTO_MS = 5000;          // a photo stays this long
const MAX_VIDEO_SECONDS = 30;
const MAX_MB = 15;              // the "stories" bucket's limit
const MB = 1024 * 1024;

let stories = [];               // story_list(): every live story I may see
let lastLoad = 0;
let channel = null;
let posting = null;             // { progress } while my new story uploads
let viewer = null;              // the open viewer

// ---------------------------------------------------------------------
// Loading and the row of circles
// ---------------------------------------------------------------------

export function initStories() {
  // the chat list reloads often (new messages): stories at most every 20 s from there
  onChatsChange(() => {
    if (Date.now() - lastLoad > 20000) loadStories();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.me) loadStories();
  });
}

/** After login: live updates for new / deleted stories (a channel of its own, so nothing else depends on it). */
export function startStories() {
  stopStories();
  channel = sb.channel("stories-changes")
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
  const { data, error } = await sb.rpc("story_list");
  if (error) return;   // (a database without stories yet: just no stories)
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
    g.latest = Date.parse(g.items.at(-1).created_at);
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
  const myCircle = el("button", {
    class: `story-item mine${mine ? " has" : ""}`, type: "button",
    onclick: () => (mine ? openViewer(list.indexOf(mine)) : pickStory()),
  },
  el("span", { class: `story-ring${mine ? " seen" : " none"}` }, avatar(me, "story"),
    posting ? el("span", { class: "story-progress" }, `${Math.round(posting.progress * 100)}%`) : null),
  add,
  el("span", { class: "story-name" }, t(mine ? "yourStory" : "addStory")));
  const others = list.filter((g) => !g.mine).map((g) => el("button", {
    class: "story-item", type: "button", "data-user": g.userId, onclick: () => openViewer(list.indexOf(g)),
  },
  el("span", { class: `story-ring${g.unseen ? "" : " seen"}` }, avatar({ id: g.userId, name: g.name, url: g.url }, "story")),
  el("span", { class: "story-name" }, g.name)));
  row.replaceChildren(myCircle, ...others);
  row.hidden = false;
}

// ---------------------------------------------------------------------
// Posting a story
// ---------------------------------------------------------------------

let picker = null;
function pickStory() {
  if (posting) return toast(t("storyPosting"));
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
  if (!isVideo && !file.type.startsWith("image/")) return toast(t("errFileType"));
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
      await uploadFile("stories", path, photo.blob, photo.mime, { onProgress: progress });
      row = { id, kind: "image", media_path: path, meta: { width: photo.width, height: photo.height, size: photo.blob.size, mime: photo.mime } };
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
  const foot = el("div", { class: "sv-foot" }, viewers, el("div", { class: "sv-reply-box" }, reply, send));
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
  return { box, bars, who, menu, stage, caption, viewers, reply, send, foot };
}

let parts = null;

function openViewer(groupIndex) {
  const list = groups();
  if (!list[groupIndex]) return;
  parts ||= buildViewer();
  parts.reply.placeholder = t("storyReply");   // (the language may have changed since it was built)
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
  parts.caption.textContent = s.caption || "";
  parts.caption.hidden = !s.caption;
  parts.viewers.hidden = !g.mine;
  parts.viewers.replaceChildren(icon("eye"), " ", t("storyViews", { n: s.views || 0 }));
  parts.foot.querySelector(".sv-reply-box").hidden = g.mine;
  parts.reply.value = "";

  const token = {};
  viewer.token = token;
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
      title: t("storyViews", { n: list.length }),
      extra: list.length
        ? el("ul", { class: "list story-viewers" }, ...list.map((v) => el("li", { class: "row" },
          avatar({ id: v.viewer_id, name: v.display_name, url: v.avatar_url }, "sm"),
          el("div", { class: "row-main" }, el("span", { class: "row-name" }, v.display_name), el("small", {}, timeAgo(v.viewed_at))))))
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
    let conversationId = getConversationWith(g.userId)?.id;
    if (!conversationId) conversationId = await rpc("get_or_create_conversation", { other: g.userId });
    const id = uuid();
    const { error } = await sb.from("messages").insert({
      id, conversation_id: conversationId, kind: "text", body: text,
      meta: { story: { id: s.id, owner: g.userId, kind: s.kind, thumb: s.kind === "video" ? s.poster_path : s.media_path } },
    });
    if (error) throw error;
    notifyMessage(id);
    toast(t("storyReplySent"));
  } catch (error) {
    toast(errorText(error));
  }
  pause(false);
}

// ---------------------------------------------------------------------
// In a chat: "replied to your story" above the message (with a small picture while the story lives)
// ---------------------------------------------------------------------

export function storyReplyQuote(story, mine) {
  const thumb = el("img", { class: "story-quote-img", alt: "", hidden: true });
  if (story?.thumb) {
    fileUrl(story.thumb).then((url) => {
      thumb.src = url;
      thumb.hidden = false;
    }).catch(() => {});
  }
  return el("div", { class: "story-quote" }, thumb,
    el("span", {}, icon("reply"), " ", t(mine ? "storyRepliedTheirs" : "storyRepliedYours")));
}

/** Is a story open on screen? */
export const storyOpen = () => Boolean(viewer);
