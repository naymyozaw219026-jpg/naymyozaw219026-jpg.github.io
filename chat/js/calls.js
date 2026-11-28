// Voice and video calls (WebRTC). The database keeps the call's state (calls) and passes the
// connection details between the phones (call_signals); audio/video then flow phone-to-phone,
// or through the TURN relay when a direct connection is impossible.
import { sb, state, rpc, API_URL, apiUrl } from "./db.js";
import { CONFIG } from "./config.js";
import { $, avatar, personOf, toast, errorText, formatDuration, setIcon } from "./ui.js";
import { t } from "./i18n.js";
import { getConversation, loadChats } from "./chats.js";
import { notifyCall, notifyCallEnded } from "./push.js";
import { startRingtone, startRingback, stopRinging, playEndSound } from "./sounds.js";

/**
 * The call in progress:
 * { call, role: "caller"|"callee", other, kind, local, remote, pc, channel, seen, pendingCandidates,
 *   remoteSet, chain, timer, ringTimeout, startedAt, facing, micOn, camOn, ended, wakeLock, restartTimer,
 *   remoteCam, videoWatch, audioSender, routes, speakerOn, busy }
 *
 * Every call (also a voice call) has a video "slot" from the start, so either person can turn the
 * camera on at any time without reconnecting (voice call -> video call, like Messenger).
 * Whether the other person's camera is on is seen from the video frames that arrive (remoteCam),
 * so no extra message is needed.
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
  $("#btn-call-speaker").addEventListener("click", toggleSpeaker);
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
  waitForConnection(a);
  await initSpeaker(a);
  if (active !== a) return;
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
  await initSpeaker(a);
  if (active !== a) return;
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
    timer: null, ringTimeout: null, startedAt: 0, facing: "user", micOn: true,
    camOn: stream.getVideoTracks().length > 0,
    ended: false, wakeLock: null, restartTimer: null, restarted: 0, connectTimer: null, qualityTimer: null, weak: false,
    remoteCam: false, videoWatch: null, audioSender: null, routes: null, speakerOn: false, busy: false,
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
  a.local.getTracks().forEach((track) => {
    const sender = pc.addTrack(track, a.local);
    if (track.kind === "audio") a.audioSender = sender;
  });
  // Voice call: keep an empty video slot so the camera can be turned on later.
  // (The person called gets theirs when the offer arrives — see handleSignal.)
  if (a.role === "caller" && !a.local.getVideoTracks().length) {
    pc.addTransceiver("video", { direction: "sendrecv", streams: [a.local] });
  }
  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal(a, "candidate", event.candidate.toJSON());
  };
  pc.ontrack = (event) => {
    if (!a.remote) a.remote = new MediaStream();
    if (!a.remote.getTracks().includes(event.track)) a.remote.addTrack(event.track);
    attachRemote(a);
  };
  pc.onconnectionstatechange = () => onConnectionState(a, pc.connectionState);
  watchRemoteVideo(a);
}

/** The sender of the video slot (null before the connection is set up). */
function videoSender(a) {
  const slot = a.pc?.getTransceivers().find((tr) => tr.receiver.track?.kind === "video" && !tr.stopped);
  return slot?.sender || null;
}

/** The other person's camera counts as on while their video frames keep arriving. */
function watchRemoteVideo(a) {
  let frames = 0;
  let lastFrameAt = 0;
  a.videoWatch = setInterval(async () => {
    if (active !== a || !a.pc) return;
    const receiver = a.pc.getReceivers().find((r) => r.track?.kind === "video");
    let decoded = 0;
    try {
      (await receiver?.getStats())?.forEach((s) => {
        if (s.type === "inbound-rtp") decoded = s.framesDecoded || 0;
      });
    } catch {
      return;
    }
    if (decoded > frames) {
      frames = decoded;
      lastFrameAt = Date.now();
    }
    const on = Date.now() - lastFrameAt < 2000;
    if (on !== a.remoteCam && active === a) {
      a.remoteCam = on;
      updateLayout(a);
    }
  }, 700);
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
    await enableVideoSlot(a);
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

/** The person called: let our side of the video slot send too (voice call -> camera later). */
async function enableVideoSlot(a) {
  for (const slot of a.pc.getTransceivers()) {
    if (slot.receiver.track?.kind !== "video" || slot.stopped) continue;
    if (slot.direction === "recvonly") {
      slot.direction = "sendrecv";
      slot.sender.setStreams?.(a.local);
    }
    // camera turned on before the connection was ready
    const camera = a.local.getVideoTracks()[0];
    if (camera && !slot.sender.track) await slot.sender.replaceTrack(camera);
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
    clearTimeout(a.connectTimer);
    stopRinging();
    $("#call-screen").classList.remove("ringing");
    tuneSenders(a);
    watchQuality(a);
    if (!a.startedAt) {
      a.startedAt = Date.now();
      a.timer = setInterval(() => ($("#call-timer").textContent = formatDuration((Date.now() - a.startedAt) / 1000)), 1000);
      $("#call-timer").textContent = "0:00";
    }
    setStatus("");
    updateLayout(a);
  } else if (connectionState === "disconnected") {
    setStatus(t("reconnecting"));
    updateLayout(a);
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

/** Sound comes first: video at most ~0.8 Mbit/s (sharp on a phone screen, and lighter on weak lines
 *  and on the TURN relay's monthly allowance); the browser still lowers it further when the line is bad. */
async function tuneSenders(a) {
  for (const sender of a.pc?.getSenders() || []) {
    if (!sender.track) continue;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      if (sender.track.kind === "video") {
        params.encodings[0].maxBitrate = 800000;
      } else {
        params.encodings[0].priority = "high";
        params.encodings[0].networkPriority = "high";
      }
      await sender.setParameters(params);
    } catch {
      // not supported here: the browser's own adapting still works
    }
  }
}

/** Every 3 s during a call: much lost sound or a long delay = "Weak connection" under the name. */
function watchQuality(a) {
  if (a.qualityTimer) return;
  let lastLost = 0, lastReceived = 0;
  a.qualityTimer = setInterval(async () => {
    if (active !== a || a.pc?.connectionState !== "connected") return;
    try {
      let rtt = 0, lost = 0, received = 0;
      (await a.pc.getStats()).forEach((s) => {
        if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") rtt = s.currentRoundTripTime || 0;
        if (s.type === "inbound-rtp" && s.kind === "audio") { lost = s.packetsLost || 0; received = s.packetsReceived || 0; }
      });
      const newLost = lost - lastLost, newReceived = received - lastReceived;
      lastLost = lost;
      lastReceived = received;
      const lossRate = newLost > 0 ? newLost / (newLost + Math.max(newReceived, 0)) : 0;
      const weak = rtt > 0.6 || lossRate > 0.08;
      if (weak !== a.weak) {
        a.weak = weak;
        setStatus(weak ? t("weakConnection") : "");
      }
    } catch {
      // no statistics on this browser
    }
  }, 3000);
}

/** Answered, but picture and sound only flow once the two phones reach each other. When that doesn't
 *  happen in time (a network that blocks it and no TURN relay), end the call and say so, instead of
 *  leaving both people looking at a silent screen. */
function waitForConnection(a) {
  if (a.startedAt || a.connectTimer) return;
  a.connectTimer = setTimeout(() => {
    if (active === a && !a.startedAt) endWith("failed");
  }, CONFIG.CONNECT_SECONDS * 1000);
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
      waitForConnection(a);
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
  // I stop my own call before it was answered: the other phone may be ringing from a
  // notification (app closed) — tell it to stop and show "missed call" instead.
  const stillRinging = a.role === "caller" && a.call.status === "ringing";
  rpc("end_call", { p_call: a.call.id, reason }).catch(() => {}).then(() => {
    if (stillRinging) notifyCallEnded(a.call.id);
  });
  const text = reason === "timeout" ? t("callNoAnswer") : reason === "failed" ? t("callFailed") : t("callEnded");
  if (reason === "failed") toast(t("callFailedHelp"), 8000);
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
  clearInterval(a.videoWatch);
  clearTimeout(a.ringTimeout);
  clearTimeout(a.restartTimer);
  clearTimeout(a.connectTimer);
  clearInterval(a.qualityTimer);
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
  $("#btn-call-flip").hidden = true;
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!active) screen.hidden = true;
  }, 1500);
}

/** Closing the app during a call: tell the server (a normal request may not finish in time). */
function endOnUnload() {
  if (!active || !state.session) return;
  const send = (path, body) => {
    try {
      fetch(`${API_URL}${path}`, {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          apikey: CONFIG.SUPABASE_KEY,
          Authorization: `Bearer ${state.session.access_token}`,
        },
        body: JSON.stringify(body),
      });
    } catch {
      // nothing more we can do
    }
  };
  send("/rest/v1/rpc/end_call", { p_call: active.call.id, reason: "hangup" });
  // the other phone may be ringing from a notification: stop it
  if (active.role === "caller" && active.call.status === "ringing") send("/functions/v1/send-push", { type: "call_end", call_id: active.call.id });
}

// ---------------------------------------------------------------------
// Screen and controls
// ---------------------------------------------------------------------

function setBackdrop(node, url) {
  url = apiUrl(url);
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

  const local = $("#local-video");
  local.classList.remove("back-camera");
  local.srcObject = a.camOn ? a.local : null;
  $("#btn-call-speaker").hidden = true;   // shown by initSpeaker() where it works
  updateButtons();
  updateLayout(a);
  screen.hidden = false;
  navigator.wakeLock?.request("screen").then((lock) => (a.wakeLock = lock)).catch(() => {});
}

/**
 * Big picture = the other person's camera (when its frames arrive), otherwise their photo.
 * Small picture top right = my camera, while it is on (the switch-camera button at the bottom too).
 */
function updateLayout(a) {
  if (active !== a) return;
  const connected = a.pc?.connectionState === "connected";
  $("#call-screen").classList.toggle("has-video", connected && a.remoteCam);
  $("#local-video").hidden = !a.camOn;
  $("#btn-call-flip").hidden = !a.camOn;
}

/** Sound always plays from <audio>; the (muted) <video> only shows the picture. */
function attachRemote(a) {
  if (active !== a || !a.remote) return;
  const audio = $("#remote-audio");
  if (audio.srcObject !== a.remote) {
    audio.srcObject = a.remote;
    // iPhone (Safari) may refuse to start sound without a tap: then the next tap anywhere starts it
    audio.play?.().catch(() => {
      document.addEventListener("pointerdown", () => audio.srcObject && audio.play().catch(() => {}), { once: true, capture: true });
    });
  }
  const video = $("#remote-video");
  video.muted = true;
  if (video.srcObject !== a.remote) {
    video.srcObject = a.remote;
    video.play?.().catch(() => {});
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
  setIcon(cam, a.camOn ? "video" : "video-off");
  cam.setAttribute("aria-label", t(a.camOn ? "cameraOff" : "cameraOn"));
  cam.disabled = a.busy;
  const speaker = $("#btn-call-speaker");
  speaker.classList.toggle("active", a.speakerOn);
  speaker.setAttribute("aria-label", t(a.speakerOn ? "speakerOff" : "speakerOn"));
  speaker.disabled = a.busy;
  $("#btn-call-flip").disabled = a.busy;
}

function toggleMic() {
  const a = active;
  if (!a) return;
  a.micOn = !a.micOn;
  a.local.getAudioTracks().forEach((track) => (track.enabled = a.micOn));
  updateButtons();
}

/** Runs one camera/speaker change at a time (each one opens a camera or microphone). */
async function exclusive(a, job) {
  if (!a || a.busy) return;
  a.busy = true;
  updateButtons();
  try {
    await job();
  } finally {
    a.busy = false;
    if (active === a) {
      updateButtons();
      updateLayout(a);
    }
  }
}

function toggleCamera() {
  const a = active;
  exclusive(a, () => (a.camOn ? cameraOff(a) : cameraOn(a)));
}

/** Turn my camera on — also in a voice call, which makes it a video call. */
async function cameraOn(a) {
  const sender = videoSender(a);
  if (a.pc && a.remoteSet && !sender) return toast(t("cameraUnavailable"), 6000);   // other side has an old app
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(a.facing) });
  } catch (error) {
    return toast(mediaErrorText(error));
  }
  if (active !== a) return stopStream(stream);
  const track = stream.getVideoTracks()[0];
  a.local.addTrack(track);
  await sender?.replaceTrack(track);
  a.camOn = true;
  tuneSenders(a);   // voice call -> video: the video cap applies to the new picture too
  const local = $("#local-video");
  local.srcObject = a.local;
  local.classList.toggle("back-camera", a.facing === "environment");
  local.play?.().catch(() => {});
}

/** Turn my camera off completely (its light goes off); the other side then sees my photo. */
async function cameraOff(a) {
  a.camOn = false;
  await videoSender(a)?.replaceTrack(null).catch(() => {});
  a.local.getVideoTracks().forEach((track) => {
    a.local.removeTrack(track);
    track.stop();
  });
  $("#local-video").srcObject = null;
}

function flipCamera() {
  const a = active;
  if (!a?.camOn) return;
  exclusive(a, async () => {
    const facing = a.facing === "user" ? "environment" : "user";
    const open = async (side) => {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: { ...videoConstraints(side), facingMode: { exact: side } } });
      } catch {
        return navigator.mediaDevices.getUserMedia({ video: videoConstraints(side) });
      }
    };
    let stream;
    try {
      stream = await open(facing);
    } catch {
      // iPhones (and some Android phones) can't open a second camera while one is on:
      // let go of the current camera first, then open the other one (or the old one again)
      a.local.getVideoTracks().forEach((track) => track.stop());
      try {
        stream = await open(facing);
      } catch (error) {
        try {
          const back = await open(a.facing);
          if (active !== a || !a.camOn) return stopStream(back);
          const track = back.getVideoTracks()[0];
          await videoSender(a)?.replaceTrack(track);
          a.local.getVideoTracks().forEach((old) => a.local.removeTrack(old));
          a.local.addTrack(track);
          $("#local-video").srcObject = a.local;
        } catch {
          // no camera at all now: the picture stops, the call goes on
        }
        return toast(mediaErrorText(error));
      }
    }
    if (active !== a || !a.camOn) return stopStream(stream);
    const newTrack = stream.getVideoTracks()[0];
    await videoSender(a)?.replaceTrack(newTrack);
    a.local.getVideoTracks().forEach((track) => {
      a.local.removeTrack(track);
      track.stop();
    });
    a.local.addTrack(newTrack);
    a.facing = facing;
    const local = $("#local-video");
    local.srcObject = a.local;
    local.classList.toggle("back-camera", facing === "environment");
  });
}

// ---------------------------------------------------------------------
// Speaker / earpiece
// ---------------------------------------------------------------------
// Chrome on Android has no "speaker" switch for websites, but it lists the phone's sound routes as
// microphones ("Speakerphone", "Headset earpiece", and headsets when plugged in). Choosing one of
// those microphones also moves the other person's voice there. iPhone and computers don't list
// them, so the speaker button stays hidden there.

/** Shows the speaker button where it works, and starts like a phone: voice = earpiece, video = speaker. */
async function initSpeaker(a) {
  a.routes = await soundRoutes();
  if (active !== a || !a.routes) return;
  a.speakerOn = a.kind === "video" && !a.routes.headset;
  updateButtons();   // show the right state at once (switching the microphone takes a moment)
  $("#btn-call-speaker").hidden = false;
  await applySpeaker(a);
  updateButtons();
}

async function soundRoutes() {
  try {
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
    const speaker = inputs.find((d) => /speakerphone/i.test(d.label));
    const earpiece = inputs.find((d) => /earpiece/i.test(d.label));
    if (!speaker || !earpiece) return null;
    const headset = inputs.some((d) => d !== speaker && d !== earpiece && !["default", "communications"].includes(d.deviceId));
    return { speaker: speaker.deviceId, earpiece: earpiece.deviceId, headset };
  } catch {
    return null;
  }
}

function toggleSpeaker() {
  const a = active;
  if (!a?.routes) return;
  exclusive(a, async () => {
    a.speakerOn = !a.speakerOn;
    await applySpeaker(a);
  });
}

/** Switches to the chosen sound route by changing the microphone (see above). */
async function applySpeaker(a) {
  // With a headset plugged in, "speaker off" means the headset (Android's default route).
  const target = a.speakerOn ? a.routes.speaker : a.routes.headset ? "default" : a.routes.earpiece;
  const current = a.local.getAudioTracks()[0];
  if (current?.getSettings?.().deviceId === target) return;
  current?.stop();   // Android opens one microphone at a time
  let stream = await navigator.mediaDevices.getUserMedia({ audio: { ...AUDIO, deviceId: { exact: target } } }).catch(() => null);
  if (!stream) stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO }).catch(() => null);
  const track = stream?.getAudioTracks()[0];
  if (active !== a) return track?.stop();
  if (current) a.local.removeTrack(current);
  if (!track) return toast(t("errDeviceBusy"));
  track.enabled = a.micOn;
  a.local.addTrack(track);
  await a.audioSender?.replaceTrack(track);
}

// ---------------------------------------------------------------------
// Camera / microphone
// ---------------------------------------------------------------------

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

function videoConstraints(facing) {
  return { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
}

function getMedia(kind) {
  return navigator.mediaDevices.getUserMedia({
    audio: AUDIO,
    video: kind === "video" ? videoConstraints("user") : false,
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
