// Photos and videos: shrinking photos, video thumbnails, uploads with progress,
// private links to files, the full-screen viewer, and removing files older than 30 days.
import { sb, state, API_URL, directUrl } from "./db.js";
import { CONFIG } from "./config.js";
import { $, el, icon, formatDuration, trackOverlay, untrackOverlay, toast, errorText } from "./ui.js";
import { t } from "./i18n.js";
import { appPlugin } from "./push.js";
import { dataSaverOn } from "./datasaver.js";

// ---------------------------------------------------------------------
// Preparing files
// ---------------------------------------------------------------------

const isHeic = (file) => /^image\/hei[cf]/i.test(file.type || "") || /\.hei[cf]$/i.test(file.name || "");

/** A photo to send: "image/…" — or a HEIC photo the phone gave no type (web 1.10.7). */
export const isPhoto = (file) => (file.type || "").startsWith("image/") || isHeic(file);

/** A HEIC photo by its first bytes too (some phones' file pickers give no type and no ".heic" name). */
async function looksHeic(file) {
  if (isHeic(file)) return true;
  const head = new TextDecoder("latin1").decode(await file.slice(0, 64).arrayBuffer());
  return head.slice(4, 8) === "ftyp" && /hei[cxms]|hev[cxms]/.test(head.slice(8)) && !/avi[fs]/.test(head.slice(8));
}

/**
 * Web 1.10.7: a HEIC photo this browser can't open (Chrome / Android) is opened by libheif in a worker
 * (js/heic-worker.js) — so it is sent as a normal JPEG. null when that fails too.
 */
async function openHeic(file) {
  if (!("Worker" in window) || !("createImageBitmap" in window) || !(await looksHeic(file))) return null;
  const worker = new Worker(new URL("./heic-worker.js", import.meta.url), { type: "module" });
  try {
    const { width, height, pixels } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 90000);
      worker.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data.error) reject(new Error(data.error));
        else resolve(data);
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event.message || "worker"));
      };
      file.arrayBuffer().then((bytes) => worker.postMessage(bytes, [bytes]), reject);
    });
    const bitmap = await createImageBitmap(new ImageData(pixels, width, height));
    return { source: bitmap, width, height, done: () => bitmap.close?.() };
  } catch (error) {
    console.warn("HEIC photo", error);
    return null;
  } finally {
    worker.terminate();   // (its memory goes with it)
  }
}

/**
 * The picture in a file, ready to draw — or null when this browser can't open it. Web 1.10.6 (a photo that
 * "can't be opened", 2026-12-08): a phone camera's very big photo (50–200 MP) can be too much for a small
 * phone at full size, so it is tried again opened already made smaller.
 */
async function loadImage(file, maxSide) {
  if ("createImageBitmap" in window) {
    const open = async (options) => {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image", ...options });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, done: () => bitmap.close?.() };
    };
    try {
      return await open({});
    } catch {
      // too big for this phone? opened smaller (the height follows)
    }
    try {
      return await open({ resizeWidth: maxSide, resizeQuality: "high" });
    } catch {
      // fall back to <img>
    }
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
  return { source: img, width: img.naturalWidth, height: img.naturalHeight, done: () => URL.revokeObjectURL(url) };
}

/**
 * This browser can't open the photo: a JPEG / PNG / WebP of a fair size goes as it is (the other phone may
 * well show it); a HEIC photo that even libheif couldn't open (see openHeic) can't — browsers don't show
 * those — so that is said plainly.
 */
function asItIs(file) {
  if (isHeic(file)) throw new Error(t("errImageHeic"));
  if (/^image\/(jpeg|png|webp)$/.test(file.type) && file.size <= 10 * 1024 * 1024) {
    return { blob: file, width: 0, height: 0, mime: file.type };
  }
  throw new Error(t("errImage"));
}

/** Resizes a photo to at most maxSide pixels and saves it as JPEG. -> { blob, width, height, mime }
 *  keepGif false: a GIF becomes a still JPEG too (a preview). */
export async function compressImage(file, maxSide = CONFIG.IMAGE_MAX_SIDE, quality = 0.82, keepGif = true) {
  if (!file?.size) throw new Error(t("errImageEmpty"));   // (a Google Photos picture not on the phone yet)
  const image = (await loadImage(file, maxSide)) || (await openHeic(file));
  if (!image) return asItIs(file);
  try {
    // Small GIFs keep their animation.
    if (keepGif && file.type === "image/gif" && file.size < 4 * 1024 * 1024) {
      return { blob: file, width: image.width, height: image.height, mime: "image/gif" };
    }
    const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";   // transparent PNGs get a white background in JPEG
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image.source, 0, 0, width, height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob) return asItIs(file);
    return { blob, width, height, mime: "image/jpeg" };
  } finally {
    image.done();
  }
}

/** Size, length and a thumbnail of a video. Videos the browser cannot play still send, without thumbnail. */
export function videoInfo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    const info = { width: 0, height: 0, duration: 0, poster: null };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      URL.revokeObjectURL(url);
      video.removeAttribute("src");
      resolve(info);
    };
    const timer = setTimeout(finish, 15000);
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    video.addEventListener("loadedmetadata", () => {
      info.width = video.videoWidth;
      info.height = video.videoHeight;
      info.duration = Number.isFinite(video.duration) ? video.duration : 0;
      video.currentTime = Math.min(0.5, info.duration / 2 || 0);
    });
    video.addEventListener("seeked", () => {
      try {
        const scale = Math.min(1, 640 / Math.max(info.width, info.height, 1));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(info.width * scale));
        canvas.height = Math.max(1, Math.round(info.height * scale));
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          info.poster = blob;
          clearTimeout(timer);
          finish();
        }, "image/jpeg", 0.72);
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
    video.addEventListener("error", () => {
      clearTimeout(timer);
      finish();
    });
    video.src = url;
  });
}

// ---------------------------------------------------------------------
// Uploading (with progress, which the Supabase library does not offer)
// ---------------------------------------------------------------------

/**
 * Uploads a file to storage. onProgress(0..1). Pass an AbortSignal to cancel.
 * Rejects with Error(message) from the server, TypeError on network failure, or AbortError.
 */
export async function uploadFile(bucket, path, blob, contentType, { onProgress, signal, upsert = false } = {}) {
  const { data } = await sb.auth.getSession();   // a fresh access token
  const token = data.session?.access_token;
  if (!token) throw new Error(t("errSession"));
  const url = `${API_URL}/storage/v1/object/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("apikey", CONFIG.SUPABASE_KEY);
    xhr.setRequestHeader("x-upsert", upsert ? "true" : "false");
    xhr.setRequestHeader("cache-control", "max-age=31536000");
    xhr.setRequestHeader("Content-Type", contentType || "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let message = `HTTP ${xhr.status}`;
      try {
        const body = JSON.parse(xhr.responseText);
        message = body.message || body.error || message;
      } catch {
        // keep the status text
      }
      if (xhr.status === 413 || /size/i.test(message)) message = t("errTooBig", { mb: CONFIG.MAX_VIDEO_MB });
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new TypeError("network"));
    xhr.onabort = () => reject(new DOMException("cancelled", "AbortError"));
    signal?.addEventListener("abort", () => xhr.abort());
    xhr.send(blob);
  });
}

/** Saves a new profile photo and returns its public address. */
export async function uploadAvatar(userId, file) {
  const { blob } = await compressImage(file, 512, 0.86);
  const path = `${userId}/avatar-${Date.now()}.jpg`;
  await uploadFile("avatars", path, blob, "image/jpeg");
  removeOldAvatars(userId, path).catch(() => {});   // tidy-up only
  return directUrl(sb.storage.from("avatars").getPublicUrl(path).data.publicUrl);   // saved for everybody: the direct address
}

export async function removeOldAvatars(userId, keepPath = "") {
  const { data } = await sb.storage.from("avatars").list(userId, { limit: 100 });
  // only my old profile photos (group photos live in the same folder and must stay)
  const old = (data || []).filter((f) => f.name.startsWith("avatar-")).map((f) => `${userId}/${f.name}`).filter((p) => p !== keepPath);
  if (old.length) await sb.storage.from("avatars").remove(old);
}

/** A group photo: shrunk, kept in my avatars folder (public like profile photos). Returns its address. */
export async function uploadGroupPhoto(file) {
  const { blob } = await compressImage(file, 512, 0.86);
  const path = `${state.me.id}/group-${Date.now()}.jpg`;
  await uploadFile("avatars", path, blob, "image/jpeg");
  return directUrl(sb.storage.from("avatars").getPublicUrl(path).data.publicUrl);
}

export async function removeMediaFiles(paths) {
  const list = [...new Set(paths.filter(Boolean))];
  // (at most 500 a request: an account with many photos and previews)
  for (let i = 0; i < list.length; i += 500) await sb.storage.from("media").remove(list.slice(i, i + 500));
}

// Web 1.10.17 (LOW-DATA-PLAN.md B): every photo sent gets a small preview next to it (meta.thumb = its size
// in bytes), named after the photo: <chat>/<id>.jpg -> <chat>/<id>-thumb.jpg. Named after the photo, the
// preview goes wherever the photo goes (deleted with it, and after MEDIA_KEEP_DAYS by the nightly clean-up,
// which removes every old file) — no database change was needed.
export const PREVIEW_SIDE = 480;
export function thumbOf(path) {
  return path ? `${path.replace(/\.[a-z0-9]+$/i, "")}-thumb.jpg` : null;
}
/** A photo file's preview (only photos have one; a path that is no photo: null). */
export function photoThumbOf(path) {
  return /\.(jpe?g|png|webp|gif)$/i.test(path || "") ? thumbOf(path) : null;
}

// ---------------------------------------------------------------------
// Private links to chat files (valid one hour, cached)
// ---------------------------------------------------------------------

const urlCache = new Map();   // path -> { url, expires }

export async function signedUrl(path, download = "") {
  if (!download) {
    const cached = urlCache.get(path);
    if (cached && cached.expires > Date.now() + 120000) return cached.url;
  }
  const { data, error } = await sb.storage.from("media").createSignedUrl(path, 3600, download ? { download } : undefined);
  if (error) throw error;
  if (!download) urlCache.set(path, { url: data.signedUrl, expires: Date.now() + 3600 * 1000 });
  return data.signedUrl;
}

export function clearUrlCache() {
  urlCache.clear();
}

/** Settings > Data usage: "always" | "wifi" | "never" */
export function autoDownloadAllowed() {
  const pref = localStorage.getItem("autoDownload") || "always";
  if (pref === "always") return true;
  if (pref === "never") return false;
  const type = navigator.connection?.type;
  return !type || type === "wifi" || type === "ethernet";
}

// ---------------------------------------------------------------------
// The photo / video inside a chat bubble
// ---------------------------------------------------------------------

const lazy = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        lazy.unobserve(entry.target);
        entry.target._load?.();
      }
    }, { rootMargin: "300px" })
  : null;

function loadWhenVisible(node, load) {
  node._load = load;
  if (lazy) lazy.observe(node);
  else load();
}

/**
 * The media part of a message. message.local = { url, progress } while uploading.
 * onOpen() is called when tapped (opens the viewer).
 */
export function mediaContent(message, onOpen) {
  const meta = message.meta || {};
  const isVideo = message.kind === "video";
  if (!message.local && (meta.expired || !message.media_path)) {
    return el("div", { class: "media-placeholder" }, icon(isVideo ? "video" : "image"), t(isVideo ? "videoExpired" : "photoExpired"));
  }

  const box = el("button", { class: "media-box", type: "button", "aria-label": t(isVideo ? "video" : "photo") });
  if (meta.width && meta.height) box.style.aspectRatio = `${meta.width} / ${meta.height}`;
  else box.style.aspectRatio = isVideo ? "16 / 9" : "4 / 3";

  const img = el("img", { alt: "", class: isVideo ? "poster" : "" });
  box.append(img);
  if (isVideo) {
    box.append(el("span", { class: "play" }, icon("play")));
    if (meta.duration) box.append(el("span", { class: "duration" }, formatDuration(meta.duration)));
  }

  if (message.local) {
    if (message.local.url) img.src = message.local.url;
    else img.hidden = true;
    const compressing = message.local.compress !== undefined && message.local.compress !== null;
    box.append(el("span", { class: compressing ? "progress compressing" : "progress" }, compressing
      ? t("compressing", { p: Math.round(message.local.compress * 100) })
      : `${Math.round((message.local.progress || 0) * 100)}%`));
    box.disabled = true;
    return box;
  }

  // data saver (web 1.10.17): the photo's small preview (~25 KB) — tapping opens the full photo
  const preview = !isVideo && meta.thumb && dataSaverOn() ? thumbOf(message.media_path) : null;
  const path = isVideo ? meta.poster_path : preview || message.media_path;
  const show = () => {
    if (!path) {
      img.hidden = true;
      return;
    }
    signedUrl(path).then((url) => (img.src = url))
      // (no preview after all: the photo itself)
      .catch((error) => (preview ? signedUrl(message.media_path).then((url) => (img.src = url)) : Promise.reject(error)))
      .catch(() => (img.hidden = true));
  };

  if (isVideo || autoDownloadAllowed()) {
    loadWhenVisible(box, show);
    box.addEventListener("click", () => onOpen());
  } else {
    // Data saving: show the photo only after a tap.
    const bytes = preview ? meta.thumb : meta.size;
    const cover = el("span", { class: "tap-load" }, icon("download"), bytes > 0 ? `${t("tapToLoad")} · ${Math.max(1, Math.round(bytes / 1024))} KB` : t("tapToLoad"));
    box.append(cover);
    box.addEventListener("click", () => {
      if (cover.isConnected) {
        cover.remove();
        show();
      } else {
        onOpen();
      }
    });
  }
  return box;
}

// ---------------------------------------------------------------------
// Full-screen viewer
// ---------------------------------------------------------------------

function onViewerBack() {
  hideViewer();
}

function hideViewer() {
  const viewer = $("#viewer");
  viewer.hidden = true;
  viewer.querySelector("video")?.pause();
  $("#viewer-stage").replaceChildren();
}

$("#viewer-close")?.addEventListener("click", async () => {
  hideViewer();
  await untrackOverlay(onViewerBack);
});

/**
 * Photo zoom inside the viewer (the page itself never zooms): two fingers zoom in and out around
 * the point between them, one finger moves the zoomed photo, a double tap zooms in / back out.
 */
function zoomable(img, stage) {
  let scale = 1, x = 0, y = 0;
  const fingers = new Map();
  let start = null;
  let lastTap = 0;
  const center = () => {
    const r = stage.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const apply = (animate = false) => {
    scale = Math.min(5, Math.max(1, scale));
    const maxX = ((scale - 1) * img.offsetWidth) / 2;
    const maxY = ((scale - 1) * img.offsetHeight) / 2;
    x = Math.min(maxX, Math.max(-maxX, x));
    y = Math.min(maxY, Math.max(-maxY, y));
    img.classList.toggle("animate", animate);
    img.style.transform = scale > 1 ? `translate(${x}px, ${y}px) scale(${scale})` : "";
    img.dataset.zoom = scale.toFixed(2);
  };
  const snapshot = () => {
    const list = [...fingers.values()];
    const mid = list.length > 1 ? { x: (list[0].x + list[1].x) / 2, y: (list[0].y + list[1].y) / 2 } : list[0];
    const dist = list.length > 1 ? Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y) : 0;
    start = { scale, x, y, mid, dist, count: list.length };
  };
  img.addEventListener("pointerdown", (event) => {
    img.setPointerCapture?.(event.pointerId);
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    snapshot();
    if (fingers.size === 1) {
      const now = Date.now();
      if (now - lastTap < 320) {   // double tap: in around that point, or back out
        const c = center();
        const next = scale > 1 ? 1 : 2.5;
        x = scale > 1 ? 0 : (c.x - event.clientX) * (next - 1);
        y = scale > 1 ? 0 : (c.y - event.clientY) * (next - 1);
        scale = next;
        apply(true);
        lastTap = 0;
        return;
      }
      lastTap = now;
    }
  });
  img.addEventListener("pointermove", (event) => {
    if (!fingers.has(event.pointerId) || !start) return;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const list = [...fingers.values()];
    if (list.length > 1 && start.count > 1 && start.dist > 0) {
      const mid = { x: (list[0].x + list[1].x) / 2, y: (list[0].y + list[1].y) / 2 };
      const next = Math.min(5, Math.max(1, start.scale * (Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y) / start.dist)));
      const c = center();
      // keep the spot that was between the fingers under them
      x = mid.x - c.x - ((start.mid.x - c.x - start.x) * next) / start.scale;
      y = mid.y - c.y - ((start.mid.y - c.y - start.y) * next) / start.scale;
      scale = next;
      apply();
    } else if (list.length === 1 && scale > 1) {
      x = start.x + (list[0].x - start.mid.x);
      y = start.y + (list[0].y - start.mid.y);
      apply();
    }
  });
  const lift = (event) => {
    fingers.delete(event.pointerId);
    if (fingers.size) snapshot();
    else start = null;
  };
  img.addEventListener("pointerup", lift);
  img.addEventListener("pointercancel", lift);
  img.addEventListener("dragstart", (event) => event.preventDefault());
  img.addEventListener("touchmove", (event) => event.preventDefault(), { passive: false });   // iPhone: our zoom, not the page
}

let viewerMessage = null;

export async function openViewer(message, title = "") {
  const isVideo = message.kind === "video";
  viewerMessage = message;
  const viewer = $("#viewer");
  const stage = $("#viewer-stage");
  stage.replaceChildren(el("div", { class: "splash-dots" }, el("span"), el("span"), el("span")));
  $("#viewer-title").textContent = title;
  const download = $("#viewer-download");
  download.removeAttribute("href");
  if (!download.dataset.gallery) {   // the Android app 2.0: ⬇ saves into the Gallery (see saveToGallery)
    download.dataset.gallery = "1";
    download.addEventListener("click", (event) => {
      if (!appPlugin("Media") || !viewerMessage) return;
      event.preventDefault();
      saveMedia(viewerMessage);
    });
  }
  viewer.hidden = false;
  trackOverlay(onViewerBack);

  try {
    const url = await signedUrl(message.media_path);
    if (viewer.hidden) return;
    if (isVideo) {
      const video = el("video", { src: url, controls: true, autoplay: true, playsinline: true });
      stage.replaceChildren(video);
    } else {
      const img = el("img", { src: url, alt: "" });
      stage.replaceChildren(img);
      zoomable(img, stage);
    }
    const ext = (message.media_path.split(".").pop() || (isVideo ? "mp4" : "jpg")).toLowerCase();
    const name = `${CONFIG.APP_NAME.replace(/\s+/g, "-")}-${new Date(message.created_at).toISOString().slice(0, 10)}.${ext}`;
    download.href = await signedUrl(message.media_path, name);
    download.setAttribute("download", name);
  } catch (error) {
    stage.replaceChildren(el("p", { class: "hint" }, errorText(error)));
  }
}

/** Saves a message's photo / video (the message menu; the viewer's ⬇ in the Android app). */
export async function saveMedia(message) {
  try {
    const ext = (message.media_path.split(".").pop() || "jpg").toLowerCase();
    const base = `${CONFIG.APP_NAME.replace(/\s+/g, "-")}-${Date.now()}`;
    const name = `${base}.${ext}`;
    const url = await signedUrl(message.media_path, name);
    const saved = await saveToGallery(message, url, base).catch((error) => {
      console.warn("gallery", error);
      return false;   // (then the browser's way below)
    });
    if (saved) return;
    const a = el("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
  } catch (error) {
    toast(errorText(error));
  }
}

/**
 * Web 1.10.9 (the user, 2026-12-08: "saving a photo doesn't work in one go — it goes into Chrome"): the
 * Android app 2.0 can't download a link itself (it handed it to Chrome). There the photo / video goes straight
 * into the phone's Gallery, album "Fita chat" (npm @capacitor-community/media — no permission is needed for
 * the app's own album). false: not the app (the browser downloads it as before).
 */
async function saveToGallery(message, url, baseName, quiet = false) {
  const media = appPlugin("Media");
  if (!media) return false;
  if (!quiet) toast(t("saving"));
  const albums = async () => (await media.getAlbums())?.albums || [];
  let album = (await albums()).find((one) => one.name === CONFIG.APP_NAME);
  if (!album) {
    await media.createAlbum({ name: CONFIG.APP_NAME });
    album = (await albums()).find((one) => one.name === CONFIG.APP_NAME);
  }
  if (!album?.identifier) throw new Error("no album");
  const options = { path: url, albumIdentifier: album.identifier, fileName: baseName };
  await (message.kind === "video" ? media.saveVideo(options) : media.savePhoto(options));
  if (!quiet) toast(t("savedToGallery"));
  return true;
}

/** Settings → Data usage → "Save to Gallery automatically" is shown (only the Android app can). */
export const canAutoSave = () => Boolean(appPlugin("Media"));

/**
 * The user, 2026-12-08 ("Auto save settings ပါထည့်"): a photo / video someone sends me goes into the Gallery by
 * itself when that is on (Settings → Data usage; photos and videos apart — videos cost data). Only while the
 * app is open (it hears new messages then); each message once (the last 300 are remembered).
 */
export async function autoSaveIncoming(row) {
  if (!row?.media_path || (row.kind !== "image" && row.kind !== "video") || row.sender_id === state.me?.id) return;
  if (localStorage.getItem(row.kind === "video" ? "autoSaveVideos" : "autoSavePhotos") !== "1" || !canAutoSave()) return;
  const done = JSON.parse(localStorage.getItem("autoSaved") || "[]");
  if (done.includes(row.id)) return;
  localStorage.setItem("autoSaved", JSON.stringify([...done, row.id].slice(-300)));
  try {
    const ext = (row.media_path.split(".").pop() || "jpg").toLowerCase();
    const base = `${CONFIG.APP_NAME.replace(/\s+/g, "-")}-${Date.now()}`;
    await saveToGallery(row, await signedUrl(row.media_path, `${base}.${ext}`), base, true);
  } catch (error) {
    console.warn("auto save", error);
  }
}

// ---------------------------------------------------------------------
// Old files: the sender's phone removes its own photos/videos after MEDIA_KEEP_DAYS
// ---------------------------------------------------------------------

export async function cleanupExpiredMedia() {
  if (!state.me) return;
  const last = Number(localStorage.getItem("mediaCleanupAt") || 0);
  if (Date.now() - last < 12 * 3600 * 1000) return;
  localStorage.setItem("mediaCleanupAt", String(Date.now()));
  const { data, error } = await sb.rpc("my_expired_media", { days: CONFIG.MEDIA_KEEP_DAYS });
  if (error || !data?.length) return;
  await removeMediaFiles(data.flatMap((row) => [row.media_path, row.poster_path, photoThumbOf(row.media_path)]));
  await sb.rpc("mark_media_expired", { ids: data.map((row) => row.id) });
}
