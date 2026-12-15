// =====================================================================
// Videos are made smaller on the phone before they are sent (web 1.6.0, MEDIA-STORAGE-PLAN.md B).
// The video plays once, hidden: every frame is drawn smaller (short side 720) onto a canvas, its
// sound goes through Web Audio (not to the speaker), and MediaRecorder writes a new file
// (MP4 H.264/AAC where the phone can, else WebM). It takes as long as the video lasts.
// Whenever something is not right (no support, no sound in the result, not smaller), the caller
// sends the original instead.
// =====================================================================
import { CONFIG } from "./config.js";
import { dataSaverOn } from "./datasaver.js";

const MB = 1024 * 1024;
const TYPES = [
  "video/mp4;codecs=avc1.42E01F,mp4a.40.2",
  "video/mp4;codecs=avc1,mp4a",
  "video/mp4",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

function pickType() {
  return TYPES.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || "";
}

/** Can this browser make videos smaller? */
export function compressSupported() {
  return Boolean(
    window.MediaRecorder &&
    window.HTMLCanvasElement?.prototype.captureStream &&
    window.HTMLVideoElement && "requestVideoFrameCallback" in HTMLVideoElement.prototype &&
    (window.AudioContext || window.webkitAudioContext) &&
    pickType());
}

/** The new size: the short side at most CONFIG.VIDEO_SHORT_SIDE (720), even numbers (encoders need them). */
export function targetSize(width, height, shortSide = CONFIG.VIDEO_SHORT_SIDE) {
  const scale = Math.min(1, shortSide / Math.max(1, Math.min(width, height)));
  const even = (n) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** How small a video is made: 720p at 1 Mbit/s (~8 MB a minute); with data saver on (web 1.10.17,
 *  LOW-DATA-PLAN.md B) 480p at 0.5 Mbit/s (~4 MB a minute). */
export function videoTarget() {
  return dataSaverOn()
    ? { shortSide: 480, bitrate: 500000, audioBitrate: 64000, overMb: 4, sharpOverMb: 2 }
    : { shortSide: CONFIG.VIDEO_SHORT_SIDE, bitrate: CONFIG.VIDEO_BITRATE, audioBitrate: 96000, overMb: CONFIG.VIDEO_COMPRESS_OVER_MB, sharpOverMb: 5 };
}

/** Is it worth it? Big files, or sharper than 720p (not tiny clips, not ones already small enough). */
export function shouldCompress(file, info) {
  if (!compressSupported() || !info?.width || !info?.height || !info?.duration) return false;
  if (info.duration > CONFIG.VIDEO_MAX_MINUTES * 60) return false;
  const goal = videoTarget();
  const big = file.size > goal.overMb * MB;
  const sharp = Math.min(info.width, info.height) > goal.shortSide && file.size > goal.sharpOverMb * MB;
  const bitsPerSecond = (file.size * 8) / info.duration;
  if (!sharp && bitsPerSecond < goal.bitrate * 1.3) return false;   // already about as small
  return big || sharp;
}

/** True when the file's sound is not silent (decodes it; only for files up to `maxMb`). Null = could not tell. */
export async function hasSound(blob, maxMb = 30) {
  if (blob.size > maxMb * MB) return null;
  const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC) return null;
  try {
    const context = new AC(1, 44100, 44100);
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const data = audio.getChannelData(c);
      for (let i = 0; i < data.length; i += 7) if (Math.abs(data[i]) > 0.01) return true;
    }
    return false;
  } catch {
    return null;   // no sound track at all, or a format the browser cannot decode here
  }
}

/**
 * Makes `file` smaller. info = videoInfo(file). onProgress(0..1). signal cancels (AbortError).
 * Resolves { blob, mime, width, height, hadSound } — hadSound: the original had audible sound.
 */
export function compressVideo(file, info, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const mimeType = pickType();
    const goal = videoTarget();
    const { width, height } = targetSize(info.width, info.height, goal.shortSide);
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.playsInline = true;
    video.preload = "auto";

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");

    const AC = window.AudioContext || window.webkitAudioContext;
    const audio = new AC();
    const source = audio.createMediaElementSource(video);   // the sound now goes only into Web Audio
    const out = audio.createMediaStreamDestination();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    source.connect(out);
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let loudest = 0;

    const canvasStream = canvas.captureStream(30);
    const stream = new MediaStream([...canvasStream.getVideoTracks(), ...out.stream.getAudioTracks()]);
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: goal.bitrate,
      audioBitsPerSecond: goal.audioBitrate,
    });
    const chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };

    let finished = false;
    const cleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stream.getTracks().forEach((track) => track.stop());
      canvasStream.getTracks().forEach((track) => track.stop());
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      audio.close().catch(() => {});
    };
    const fail = (error) => {
      if (finished) return;
      finished = true;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // already stopped
      }
      cleanup();
      reject(error);
    };

    const duration = info.duration || video.duration || 1;
    const draw = () => {
      if (finished) return;
      g.drawImage(video, 0, 0, width, height);
      analyser.getFloatTimeDomainData(samples);
      for (let i = 0; i < samples.length; i += 4) loudest = Math.max(loudest, Math.abs(samples[i]));
      onProgress?.(Math.min(0.99, video.currentTime / duration));
      video.requestVideoFrameCallback(draw);
    };
    // A page in the background gets no frames: pause both, go on when the app is back.
    const onVisibility = () => {
      if (finished) return;
      if (document.hidden) {
        video.pause();
        if (recorder.state === "recording") recorder.pause();
      } else {
        if (recorder.state === "paused") recorder.resume();
        video.play().catch(fail);
      }
    };

    signal?.addEventListener("abort", () => fail(new DOMException("Cancelled", "AbortError")), { once: true });
    video.addEventListener("error", () => fail(new Error("This video cannot be read")), { once: true });
    video.addEventListener("ended", () => {
      if (recorder.state !== "inactive") recorder.stop();
    }, { once: true });
    recorder.onstop = () => {
      if (finished) return;
      finished = true;
      const blob = new Blob(chunks, { type: mimeType.split(";")[0] });
      cleanup();
      onProgress?.(1);
      resolve({ blob, mime: blob.type, width, height, hadSound: loudest > 0.01 });
    };
    recorder.onerror = (event) => fail(event.error || new Error("Recording failed"));

    video.addEventListener("loadeddata", async () => {
      try {
        await audio.resume();
        g.drawImage(video, 0, 0, width, height);
        recorder.start(1000);
        video.requestVideoFrameCallback(draw);
        document.addEventListener("visibilitychange", onVisibility);
        if (document.hidden) {
          recorder.pause();
          return;   // starts when the app is back in front
        }
        await video.play();
      } catch (error) {
        fail(error);
      }
    }, { once: true });
    video.src = url;
  });
}

/** The file name ending for a compressed video. */
export function extensionFor(mime) {
  return /mp4/.test(mime) ? "mp4" : "webm";
}

/** For tests and the settings page: what this browser would record. */
export function recordType() {
  return pickType();
}

export { MB };
