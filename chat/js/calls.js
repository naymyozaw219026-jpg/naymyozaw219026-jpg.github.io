// Voice and video calls (WebRTC). The database keeps the call's state (calls) and passes the
// connection details between the phones (call_signals); audio/video then flow phone-to-phone,
// or through the TURN relay when a direct connection is impossible.
import { sb, state, rpc } from "./db.js";
import { CONFIG } from "./config.js";
import { $, avatar, personOf, toast, errorText, formatDuration, setIcon } from "./ui.js";
import { t } from "./i18n.js";
import { getConversation, loadChats } from "./chats.js";
import { notifyCall } from "./push.js";
import { startRingtone, startRingback, stopRinging, playEndSound } from "./sounds.js";

/**
 * The call in progress:
 * { call, role: "caller"|"callee", other, kind, local, remote, pc, channel, seen, pendingCandidates,
 *   remoteSet, chain, timer, ringTimeout, startedAt, facing, micOn, camOn, ended, wakeLock, restartTimer }
 */
let active = null;
let incoming = null;    // { call, other, timeout }
let iceCache = null;    // { servers, expires }
let hideTimer = null;

export function initCalls() {
  $("#btn-call-end").addEventListener("click", () => hangUp());
  $("#btn-call-mic").addEventListener("click", toggleMic);
  $("#btn-call-camera").addEventListener("click", toggleCamera);
  $("#btn-call-flip").addEventListener("click", flipCamera);
  $("#btn-accept").addEventListener("click", () => acceptIncoming());
  $("#btn-decline").addEventListener("click", () => declineIncoming());
  window.addEventListener("pagehide", endOnUnload);
}

export function startCallService() {
  checkRinging();
}

export function stopCallService() {
  if (active) finish(t("callEnded"));
  hideIncoming();
}

export function resync() {
  if (active) refreshActive();
  else checkRinging();
}

export function inCall() {
  return Boolean(active);
}

// ---------------------------------------------------------------------
// Incoming calls
// ---------------------------------------------------------------------

/** A call to me that is ringing right now (e.g. the app was opened from the notification). */
async function checkRinging() {
  if (!state.me || active || incoming) return;
  const since = new Date(Date.now() - 55000).toISOString();
  const { data } = await sb
    .from("calls")
    .select("*")
    .eq("callee_id", state.me.id)
    .eq("status", "ringing")
    .gt("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1);
  if (data?.[0] && !active && !incoming) showIncoming(data[0]);
}

/** Every change to a call I am part of (from realtime.js). */
export function handleCallChange(payload) {
  const call = payload.new;
  if (!call?.id || !state.me) return;
  if (active && call.id === active.call.id) {
    onActiveUpdate(call);
    return;
  }
  if (incoming && call.id === incoming.call.id) {
    if (call.status !== "ringing") {
      const name = incoming.other.name;
      hideIncoming();
      if (call.status === "cancelled" || call.status === "missed") toast(t("missedCallFrom", { name }), 5000);
    }
    return;
  }
  if (payload.eventType === "INSERT" && call.callee_id === state.me.id && call.status === "ringing" && !active) {
    showIncoming(call);
  }
}

async function personFor(userId, conversationId) {
  let conv = getConversation(conversationId);
  if (!conv) {
    await loadChats();
    conv = getConversation(conversationId);
  }
  if (conv) return personOf(conv, "other_");
  const { data } = await sb.from("profiles").select("id, display_name, avatar_url").eq("id", userId).maybeSingle();
  return data ? personOf(data) : { id: userId, name: "?", url: null };
}

async function showIncoming(call) {
  if (incoming) return;
  incoming = { call, other: { id: call.caller_id, name: "…", url: null }, timeout: null };
  const other = await personFor(call.caller_id, call.conversation_id);
  if (!incoming || incoming.call.id !== call.id) return;
  incoming.other = other;

  $("#incoming-avatar").replaceChildren(avatar(other, "xl"));
  $("#incoming-name").textContent = other.name;
  $("#incoming-kind").textContent = call.kind === "video" ? t("incomingVideoCall") : t("incomingVoiceCall");
  setBackdrop($("#incoming-bg"), other.url);
  $("#incoming-screen").hidden = false;
  startRingtone();
  const left = 60000 - (Date.now() - Date.parse(call.created_at));
  incoming.timeout = setTimeout(() => {
    if (incoming?.call.id === call.id) hideIncoming();
  }, Math.max(5000, Math.min(60000, left)));
}

function hideIncoming() {
  if (!incoming) return;
  clearTimeout(incoming.timeout);
  incoming = null;
  $("#incoming-screen").hidden = true;
  stopRinging();
}

async function acceptIncoming() {
  if (!incoming) return;
  const { call, other } = incoming;
  hideIncoming();
  let stream;
  try {
    stream = await getMedia(call.kind);
  } catch (error) {
    toast(mediaErrorText(error), 6000);
    rpc("end_call", { p_call: call.id, reason: "decline" }).catch(() => {});
    return;
  }
  let answered = null;
  try {
    answered = await rpc("answer_call", { p_call: call.id });
  } catch (error) {
    toast(errorText(error));
  }
  if (!answered || answered.status !== "accepted") {
    stopStream(stream);
    toast(t("callAlreadyEnded"));
    return;
  }
  active = newCall(answered, "callee", other, stream);
  showCallScreen();
  setStatus(t("connecting"));
  const a = active;
  await setupPeer(a);
  if (active !== a) return;
  await subscribeSignals(a);
  // The caller's offer and first candidates were sent before we answered.
  const { data } = await sb.from("call_signals").select("*").eq("call_id", call.id).order("id");
  (data || []).forEach((signal) => onSignal(a, signal));
}

async function declineIncoming() {
  if (!incoming) return;
  const id = incoming.call.id;
  hideIncoming();
  rpc("end_call", { p_call: id }).catch((error) => toast(errorText(error)));
}

/** From a notification: #/call/<id>[/answer|/decline] */
export async function openFromLink(callId, action) {
  if (!state.me || active) return;
  const { data: call } = await sb.from("calls").select("*").eq("id", callId).maybeSingle();
  const fresh = call && call.status === "ringing" && Date.now() - Date.parse(call.created_at) < 65000;
  if (!call || call.callee_id !== state.me.id || !fresh) {
    toast(t("callAlreadyEnded"));
    return;
  }
  if (action === "decline") {
    rpc("end_call", { p_call: callId }).catch(() => {});
    return;
  }
  hideIncoming();
  await showIncoming(call);
  if (action === "answer") acceptIncoming();
}

// ---------------------------------------------------------------------
// Outgoing calls
// ---------------------------------------------------------------------

export async function startCall(conversationId, kind) {
  if (active) return toast(t("alreadyInCall"));
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) return toast(t("errNoCallSupport"), 6000);
  let conv = getConversation(conversationId);
  if (!conv) {
    await loadChats();
    conv = getConversation(conversationId);
  }
  if (!conv) return toast(t("chatNotFound"));
  if (conv.i_blocked) return toast(t("errBlockedCall"));
  const other = personOf(conv, "other_");

  let stream;
  try {
    stream = await getMedia(kind);
  } catch (error) {
    return toast(mediaErrorText(error), 6000);
  }
  let call;
  try {
    call = await rpc("start_call", { conversation: conversationId, call_kind: kind });
  } catch (error) {
    stopStream(stream);
    return toast(/blocked/i.test(error.message || "") ? t("errBlockedCall") : errorText(error));
  }

  active = newCall(call, "caller", other, stream);
  showCallScreen();
  if (call.status === "busy") {
    finish(t("callBusy"));
    return;
  }
  setStatus(t("calling"));
  $("#call-screen").classList.add("ringing");
  startRingback();
  notifyCall(call.id);

  const a = active;
  await setupPeer(a);
  if (active !== a) return;
  await subscribeSignals(a);
  try {
    const offer = await a.pc.createOffer();
    await a.pc.setLocalDescription(offer);
    await sendSignal(a, "offer", { type: offer.type, sdp: offer.sdp });
  } catch (error) {
    console.error(error);
    endWith("failed");
    return;
  }
  a.ringTimeout = setTimeout(() => {
    if (active === a && a.call.status === "ringing") endWith("timeout");
  }, CONFIG.RING_SECONDS * 1000);
}

// ---------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------

function newCall(call, role, other, stream) {
  clearTimeout(hideTimer);
  return {
    call, role, other, kind: call.kind, local: stream, remote: null, pc: null, channel: null,
    seen: new Set(), pendingCandidates: [], remoteSet: false, chain: Promise.resolve(),
    timer: null, ringTimeout: null, startedAt: 0, facing: "user", micOn: true, camOn: call.kind === "video",
    ended: false, wakeLock: null, restartTimer: null, restarted: 0,
  };
}

async function iceServers() {
  if (iceCache && iceCache.expires > Date.now()) return iceCache.servers;
  const fallback = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  try {
    const result = await Promise.race([
      sb.functions.invoke("turn-credentials"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 6000)),
    ]);
    const servers = result?.data?.iceServers;
    if (result?.error || !Array.isArray(servers) || !servers.length) throw new Error("no TURN");
    iceCache = { servers, expires: Date.now() + 3600 * 1000 };
    return servers;
  } catch {
    iceCache = { servers: fallback, expires: Date.now() + 5 * 60 * 1000 };
    return fallback;
  }
}

async function setupPeer(a) {
  const servers = await iceServers();
  if (active !== a) return;
  const pc = new RTCPeerConnection({ iceServers: servers });
  a.pc = pc;
  a.local.getTracks().forEach((track) => pc.addTrack(track, a.local));
  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal(a, "candidate", event.candidate.toJSON());
  };
  pc.ontrack = (event) => {
    a.remote = event.streams[0] || new MediaStream([event.track]);
    attachRemote(a);
  };
  pc.onconnectionstatechange = () => onConnectionState(a, pc.connectionState);
}

function subscribeSignals(a) {
  return new Promise((resolve) => {
    const done = setTimeout(resolve, 5000);
    a.channel = sb
      .channel(`call-${a.call.id}`)
      .on("postgres_changes", {
        event: "INSERT", schema: "public", table: "call_signals", filter: `call_id=eq.${a.call.id}`,
      }, (payload) => onSignal(a, payload.new))
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          clearTimeout(done);
          resolve();
        }
      });
  });
}

async function sendSignal(a, type, payload) {
  if (a.ended) return;
  const { error } = await sb.from("call_signals").insert({ call_id: a.call.id, type, payload });
  if (error) console.warn("signal", error.message);
}

/** Signals are handled one after another, in order. */
function onSignal(a, signal) {
  if (!signal || active !== a || signal.sender_id === state.me.id || a.seen.has(signal.id)) return;
  a.seen.add(signal.id);
  a.chain = a.chain.then(() => handleSignal(a, signal)).catch((error) => console.warn(error));
}

async function handleSignal(a, signal) {
  const pc = a.pc;
  if (!pc || a.ended) return;
  if (signal.type === "offer") {
    // first offer, or a new one after the network changed (ICE restart)
    await pc.setRemoteDescription(signal.payload);
    a.remoteSet = true;
    await flushCandidates(a);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await sendSignal(a, "answer", { type: answer.type, sdp: answer.sdp });
  } else if (signal.type === "answer") {
    if (pc.signalingState !== "have-local-offer") return;
    await pc.setRemoteDescription(signal.payload);
    a.remoteSet = true;
    await flushCandidates(a);
  } else if (signal.type === "candidate") {
    if (a.remoteSet) await pc.addIceCandidate(signal.payload).catch(() => {});
    else a.pendingCandidates.push(signal.payload);
  }
}

async function flushCandidates(a) {
  const list = a.pendingCandidates.splice(0);
  for (const candidate of list) await a.pc.addIceCandidate(candidate).catch(() => {});
}

function onConnectionState(a, connectionState) {
  if (active !== a || a.ended) return;
  if (connectionState === "connected") {
    clearTimeout(a.restartTimer);
    stopRinging();
    $("#call-screen").classList.remove("ringing");
    if (!a.startedAt) {
      a.startedAt = Date.now();
      a.timer = setInterval(() => ($("#call-timer").textContent = formatDuration((Date.now() - a.startedAt) / 1000)), 1000);
      $("#call-timer").textContent = "0:00";
    }
    setStatus("");
    if (a.kind === "video") $("#call-screen").classList.add("has-video");
  } else if (connectionState === "disconnected") {
    setStatus(t("reconnecting"));
    $("#call-screen").classList.remove("has-video");
    clearTimeout(a.restartTimer);
    a.restartTimer = setTimeout(() => restartIce(a), 4000);
  } else if (connectionState === "failed") {
    if (a.role === "caller" && a.restarted < 2) {
      restartIce(a);
    } else {
      clearTimeout(a.restartTimer);
      a.restartTimer = setTimeout(() => {
        if (active === a && a.pc?.connectionState !== "connected") endWith("failed");
      }, 15000);
    }
  }
}

/** After a network change (Wi-Fi <-> mobile data): the caller renegotiates the connection. */
async function restartIce(a) {
  if (active !== a || a.ended || a.role !== "caller" || !a.pc) return;
  if (a.pc.connectionState === "connected") return;
  a.restarted++;
  try {
    a.pc.restartIce?.();
    const offer = await a.pc.createOffer({ iceRestart: true });
    await a.pc.setLocalDescription(offer);
    await sendSignal(a, "offer", { type: offer.type, sdp: offer.sdp });
  } catch (error) {
    console.warn(error);
  }
}

function onActiveUpdate(call) {
  const a = active;
  a.call = call;
  if (call.status === "accepted") {
    if (a.role === "caller") {
      stopRinging();
      clearTimeout(a.ringTimeout);
      $("#call-screen").classList.remove("ringing");
      if (!a.startedAt) setStatus(t("connecting"));
    }
  } else if (call.status !== "ringing") {
    const text = {
      declined: t("callDeclined"),
      missed: t("callNoAnswer"),
      cancelled: t("callEnded"),
      ended: t("callEnded"),
      failed: t("callFailed"),
      busy: t("callBusy"),
    }[call.status] || t("callEnded");
    finish(text);
  }
}

async function refreshActive() {
  const a = active;
  const { data } = await sb.from("calls").select("*").eq("id", a.call.id).maybeSingle();
  if (data && active === a) onActiveUpdate(data);
}

// ---------------------------------------------------------------------
// Ending
// ---------------------------------------------------------------------

export function hangUp() {
  if (!active) return;
  endWith("hangup");
}

function endWith(reason) {
  const a = active;
  if (!a) return;
  rpc("end_call", { p_call: a.call.id, reason }).catch(() => {});
  const text = reason === "timeout" ? t("callNoAnswer") : reason === "failed" ? t("callFailed") : t("callEnded");
  finish(text);
}

function finish(message) {
  const a = active;
  if (!a || a.ended) return;
  a.ended = true;
  active = null;
  stopRinging();
  playEndSound();
  clearInterval(a.timer);
  clearTimeout(a.ringTimeout);
  clearTimeout(a.restartTimer);
  stopStream(a.local);
  try {
    a.pc?.close();
  } catch {
    // already closed
  }
  if (a.channel) sb.removeChannel(a.channel);
  a.wakeLock?.release?.().catch?.(() => {});

  const screen = $("#call-screen");
  screen.classList.remove("has-video", "ringing");
  setStatus(message);
  $("#remote-video").srcObject = null;
  $("#remote-audio").srcObject = null;
  $("#local-video").srcObject = null;
  $("#local-video").hidden = true;
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!active) screen.hidden = true;
  }, 1500);
}

/** Closing the app during a call: tell the server (a normal request may not finish in time). */
function endOnUnload() {
  if (!active || !state.session) return;
  try {
    fetch(`${CONFIG.SUPABASE_URL}/rest/v1/rpc/end_call`, {
      method: "POST",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        apikey: CONFIG.SUPABASE_KEY,
        Authorization: `Bearer ${state.session.access_token}`,
      },
      body: JSON.stringify({ p_call: active.call.id, reason: "hangup" }),
    });
  } catch {
    // nothing more we can do
  }
}

// ---------------------------------------------------------------------
// Screen and controls
// ---------------------------------------------------------------------

function setBackdrop(node, url) {
  node.classList.toggle("blur-photo", Boolean(url));
  node.style.backgroundImage = url ? `url("${url.replace(/"/g, "%22")}")` : "";
}

function showCallScreen() {
  const a = active;
  const screen = $("#call-screen");
  screen.classList.remove("has-video", "ringing");
  $("#call-avatar").replaceChildren(avatar(a.other, "xl"));
  $("#call-name").textContent = a.other.name;
  $("#call-timer").textContent = a.kind === "video" ? t("videoCall") : t("voiceCall");
  setBackdrop($("#call-backdrop"), a.other.url);

  const video = a.kind === "video";
  const local = $("#local-video");
  local.hidden = !video;
  local.classList.remove("back-camera");
  local.srcObject = video ? a.local : null;
  $("#btn-call-camera").hidden = !video;
  $("#btn-call-flip").hidden = !video;
  updateButtons();
  screen.hidden = false;
  navigator.wakeLock?.request("screen").then((lock) => (a.wakeLock = lock)).catch(() => {});
}

function attachRemote(a) {
  if (active !== a || !a.remote) return;
  if (a.kind === "video") {
    const video = $("#remote-video");
    video.srcObject = a.remote;
    video.play?.().catch(() => {});
  } else {
    const audio = $("#remote-audio");
    audio.srcObject = a.remote;
    audio.play?.().catch(() => {});
  }
}

function setStatus(text) {
  $("#call-status").textContent = text;
}

function updateButtons() {
  const a = active;
  if (!a) return;
  const mic = $("#btn-call-mic");
  mic.classList.toggle("off", !a.micOn);
  setIcon(mic, a.micOn ? "mic" : "mic-off");
  mic.setAttribute("aria-label", t(a.micOn ? "mute" : "unmute"));
  const cam = $("#btn-call-camera");
  cam.classList.toggle("off", !a.camOn);
  setIcon(cam, a.camOn ? "video" : "video-off");
  cam.setAttribute("aria-label", t(a.camOn ? "cameraOff" : "cameraOn"));
}

function toggleMic() {
  const a = active;
  if (!a) return;
  a.micOn = !a.micOn;
  a.local.getAudioTracks().forEach((track) => (track.enabled = a.micOn));
  updateButtons();
}

function toggleCamera() {
  const a = active;
  if (!a || a.kind !== "video") return;
  a.camOn = !a.camOn;
  a.local.getVideoTracks().forEach((track) => (track.enabled = a.camOn));
  $("#local-video").hidden = !a.camOn;
  updateButtons();
}

async function flipCamera() {
  const a = active;
  if (!a || a.kind !== "video" || !a.camOn) return;
  const facing = a.facing === "user" ? "environment" : "user";
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: facing } } });
  } catch {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing } });
    } catch (error) {
      return toast(mediaErrorText(error));
    }
  }
  if (active !== a) return stopStream(stream);
  const newTrack = stream.getVideoTracks()[0];
  const sender = a.pc?.getSenders().find((s) => s.track?.kind === "video");
  await sender?.replaceTrack(newTrack);
  a.local.getVideoTracks().forEach((track) => {
    a.local.removeTrack(track);
    track.stop();
  });
  a.local.addTrack(newTrack);
  a.facing = facing;
  const local = $("#local-video");
  local.srcObject = a.local;
  local.classList.toggle("back-camera", facing === "environment");
}

// ---------------------------------------------------------------------
// Camera / microphone
// ---------------------------------------------------------------------

function getMedia(kind) {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: kind === "video"
      ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } }
      : false,
  });
}

function stopStream(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function mediaErrorText(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return t("errMediaDenied");
    case "NotFoundError":
    case "OverconstrainedError":
      return t("errNoDevice");
    case "NotReadableError":
      return t("errDeviceBusy");
    default:
      return errorText(error);
  }
}
