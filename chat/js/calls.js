// Voice and video calls (WebRTC). The database keeps the call's state (calls) and passes the
// connection details between the phones (call_signals); audio/video then flow phone-to-phone,
// or through the TURN relay when a direct connection is impossible.
import { sb, state, rpc, API_URL, apiUrl } from "./db.js";
import { CONFIG } from "./config.js";
import { $, avatar, personOf, toast, errorText, formatDuration, setIcon, trackOverlay, untrackOverlay, retrackOverlay, confirmDialog, alertDialog, resetZoom } from "./ui.js";
import { measureViewport } from "./viewport.js";
import { isPermissionError, mediaPermission, showMediaHelp, updateIncomingWarning } from "./permissions.js";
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
let pending = null;     // { cancelled } while a call is being placed / answered (call screen already shown)
let iceCache = null;    // { servers, expires } — only good answers are kept
let iceInflight = null; // the request for them on its way
let hideTimer = null;
let guarded = false;    // the Back button is held while a call screen is up
let minimized = false;  // the call goes on while the app is used (green bar at the top)

const STUN_ONLY = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];

export function initCalls() {
  $("#btn-call-end").addEventListener("click", () => hangUp());
  $("#btn-call-mic").addEventListener("click", toggleMic);
  $("#btn-call-camera").addEventListener("click", toggleCamera);
  $("#btn-call-flip").addEventListener("click", flipCamera);
  $("#btn-call-speaker").addEventListener("click", toggleSpeaker);
  $("#btn-call-minimize").addEventListener("click", minimizeCall);
  $("#call-bar").addEventListener("click", restoreCall);
  initPipDrag();
  document.addEventListener("visibilitychange", onAppVisibility);
  $("#btn-accept").addEventListener("click", () => acceptIncoming());
  $("#incoming-media-help").addEventListener("click", () => showMediaHelp());
  $("#btn-decline").addEventListener("click", () => declineIncoming());
  window.addEventListener("pagehide", endOnUnload);
}

export function startCallService() {
  (async () => {
    const offerCallBack = await recoverCutOffCall().catch(() => null);
    await checkRinging().catch(() => {});
    if (offerCallBack) setTimeout(offerCallBack, 800);   // after a ringing call (if any) has shown
  })();
  setTimeout(prefetchIce, 1500);
}

export function stopCallService() {
  if (pending) cancelPending();
  if (active) finish(t("callEnded"));
  hideIncoming();
}

export function resync() {
  prefetchIce();
  if (active) refreshActive();
  else checkRinging();
}

export function inCall() {
  return Boolean(active || pending);
}

// ---------------------------------------------------------------------
// Incoming calls
// ---------------------------------------------------------------------

/** A call to me that is ringing right now (e.g. the app was opened from the notification). */
async function checkRinging() {
  if (!state.me || active || pending || incoming) return;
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
  if (incoming || pending) return;
  incoming = { call, other: { id: call.caller_id, name: "…", url: null }, timeout: null };
  prefetchIce();   // ready by the time "Accept" is tapped
  const other = await personFor(call.caller_id, call.conversation_id);
  if (!incoming || incoming.call.id !== call.id) return;
  incoming.other = other;

  $("#incoming-avatar").replaceChildren(avatar(other, "xl"));
  $("#incoming-name").textContent = other.name;
  $("#incoming-kind").textContent = call.kind === "video" ? t("incomingVideoCall") : t("incomingVoiceCall");
  setBackdrop($("#incoming-bg"), other.url);
  resetZoom();
  $("#toast").hidden = true;   // an old message (about an earlier call) doesn't belong on a ringing call
  $("#incoming-screen").hidden = false;
  updateIncomingWarning();   // camera/microphone blocked on this phone: say so before "Accept"
  syncBackGuard();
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
  syncBackGuard();
}

async function acceptIncoming() {
  if (!incoming) return;
  const { call, other } = incoming;
  // The call screen comes at once: opening the camera and answering can take a few seconds on a
  // slow line (Myanmar), and a screen that seems to do nothing looks like "I can't answer".
  const job = (pending = { cancelled: false });
  hideIncoming();
  previewCallScreen(other, call.kind, t("connecting"));
  const ice = iceServers();   // meanwhile
  let stream;
  try {
    stream = await openMedia(call.kind);
  } catch (error) {
    // not "declined": I wanted to answer — the caller sees "could not connect", I see why
    endPreview(job);
    if (isPermissionError(error)) showMediaHelp();
    else toast(mediaErrorText(error), 8000);
    rpc("end_call", { p_call: call.id, reason: "failed" }).catch(() => {});
    return;
  }
  if (job.cancelled) {
    stopStream(stream);
    rpc("end_call", { p_call: call.id, reason: "decline" }).catch(() => {});
    return;
  }
  let answered = null;
  try {
    answered = await rpc("answer_call", { p_call: call.id });
  } catch (error) {
    toast(errorText(error));
  }
  if (job.cancelled) {
    stopStream(stream);
    if (answered) rpc("end_call", { p_call: call.id }).catch(() => {});
    return;
  }
  endPreview(job, true);
  if (!answered || answered.status !== "accepted") {
    stopStream(stream);
    closeCallScreen();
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
  await setupPeer(a, ice);
  if (active !== a) return;
  subscribeSignals(a);
  // The caller's offer and first candidates were sent before we answered: read them now, and keep
  // looking every 2 s in case a live update gets lost on the way.
  await fetchSignals(a);
  pollCall(a);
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
  if (action === "answer") {
    await untilVisible(4000);
    acceptIncoming();
  }
}

// ---------------------------------------------------------------------
// Outgoing calls
// ---------------------------------------------------------------------

export async function startCall(conversationId, kind) {
  if (active || pending) return toast(t("alreadyInCall"));
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) return toast(t("errNoCallSupport"), 6000);
  let conv = getConversation(conversationId);
  if (!conv) {
    await loadChats();
    conv = getConversation(conversationId);
  }
  if (!conv) return toast(t("chatNotFound"));
  if (conv.kind === "group") return toast(t("groupCallSoon"));   // part B of GROUP-PLAN.md
  if (conv.i_blocked) return toast(t("errBlockedCall"));
  if (active || pending) return toast(t("alreadyInCall"));
  const other = personOf(conv, "other_");

  // the call screen at once ("Calling…"), the camera and the server meanwhile
  const job = (pending = { cancelled: false });
  previewCallScreen(other, kind, t("calling"));
  const ice = iceServers();
  let stream;
  try {
    stream = await openMedia(kind);
  } catch (error) {
    endPreview(job);
    if (isPermissionError(error)) return showMediaHelp();
    return toast(mediaErrorText(error), 8000);
  }
  if (job.cancelled) return stopStream(stream);
  let call;
  try {
    call = await rpc("start_call", { conversation: conversationId, call_kind: kind });
  } catch (error) {
    stopStream(stream);
    endPreview(job);
    return toast(/blocked/i.test(error.message || "") ? t("errBlockedCall") : errorText(error));
  }
  if (job.cancelled) {   // hung up while the call was being placed
    stopStream(stream);
    rpc("end_call", { p_call: call.id }).catch(() => {});
    return;
  }
  endPreview(job, true);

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
  await setupPeer(a, ice);
  if (active !== a) return;
  subscribeSignals(a);
  pollCall(a);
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
    remoteCam: false, remoteCamSeen: false, remoteCamOff: false, videoStalled: false, away: false, remoteAway: false, videoWatch: null, audioSender: null, routes: null, speakerOn: false, busy: false,
    pollTimer: null, slowTimer: null, lastSignal: 0, savedAt: 0,
  };
}

// ---------------------------------------------------------------------
// TURN relay list
// ---------------------------------------------------------------------
// Fetched early (after login, when a call rings, when the app comes back) so a call never waits
// for it. Through the Myanmar bridge the first request took 7 s (test call 2026-11-29): the old
// code gave up after 6 s and then used no relay at all for 5 minutes. Now a failure isn't kept,
// and a list that arrives late is still put to use (see setupPeer).

function fetchIce() {
  if (!iceInflight) {
    iceInflight = (async () => {
      try {
        const { data, error } = await sb.functions.invoke("turn-credentials");
        const servers = data?.iceServers;
        if (error || !Array.isArray(servers) || !servers.length) return null;
        // TURN passwords last 24 h: keep them 6 h (a list without TURN only 2 minutes)
        iceCache = { servers, expires: Date.now() + (data.turn ? 6 * 3600 : 120) * 1000 };
        return servers;
      } catch {
        return null;
      } finally {
        iceInflight = null;
      }
    })();
  }
  return iceInflight;
}

/** The list for a call: from memory when fresh, otherwise asked for (waiting at most `wait` ms). */
async function iceServers(wait = 8000) {
  if (iceCache && iceCache.expires > Date.now()) return iceCache.servers;
  const servers = await Promise.race([fetchIce(), new Promise((resolve) => setTimeout(() => resolve(null), wait))]);
  return servers || STUN_ONLY;
}

export function prefetchIce() {
  if (!state.me) return;
  if (iceCache && iceCache.expires > Date.now() + 60 * 1000) return;
  fetchIce();
}

async function setupPeer(a, ice) {
  const servers = await (ice || iceServers());
  if (active !== a) return;
  const pc = new RTCPeerConnection({ iceServers: servers });
  if (servers === STUN_ONLY) {
    // The relay list didn't come in time (slow line): use it as soon as it arrives. The caller
    // then renegotiates once if the phones still haven't found each other.
    fetchIce().then((late) => {
      if (!late || active !== a || a.pc !== pc || a.ended || pc.connectionState === "connected") return;
      try {
        pc.setConfiguration({ ...pc.getConfiguration(), iceServers: late });
      } catch {
        return;
      }
      setTimeout(() => {
        if (active === a && a.role === "caller" && a.remoteSet && pc.signalingState === "stable" && pc.connectionState !== "connected") restartIce(a);
      }, 3000);
    });
  }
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
    const since = Date.now() - lastFrameAt;
    let on = false, stalled = false;
    if (a.remoteCamOff || a.remoteAway) on = false;          // camera off / they left the app (they told us)
    else if (since < 2000) on = true;
    else if (a.remoteCam && since < 12000) on = stalled = true;   // weak line: keep their last picture a while
    if ((on !== a.remoteCam || stalled !== a.videoStalled) && active === a) {
      a.remoteCam = on;
      a.videoStalled = stalled;
      if (on) a.remoteCamSeen = true;
      updateLayout(a);
      refreshStatus(a);
    }
  }, 700);
}

/** Tell the other phone whether my camera is on (so a weak line isn't mistaken for "camera off"). */
function sendCameraState(a) {
  if (active !== a || !a.channel || a.channel.state !== "joined") return;
  a.channel.send({ type: "broadcast", event: "camera", payload: { on: a.camOn, away: Boolean(a.away) } }).catch?.(() => {});
}

function onRemoteCamera(a, payload) {
  if (active !== a || typeof payload?.on !== "boolean") return;
  a.remoteCamOff = !payload.on;
  a.remoteAway = Boolean(payload.away);
  if ((a.remoteCamOff || a.remoteAway) && a.remoteCam) {
    a.remoteCam = false;
    a.videoStalled = false;
    updateLayout(a);
  }
  refreshStatus(a);
}

function subscribeSignals(a) {
  return new Promise((resolve) => {
    const done = setTimeout(resolve, 5000);
    a.channel = sb
      .channel(`call-${a.call.id}`)
      .on("postgres_changes", {
        event: "INSERT", schema: "public", table: "call_signals", filter: `call_id=eq.${a.call.id}`,
      }, (payload) => onSignal(a, payload.new))
      .on("broadcast", { event: "camera" }, (message) => onRemoteCamera(a, message.payload))
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          clearTimeout(done);
          sendCameraState(a);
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

/** The other phone's signals newer than the last ones read this way (live updates can get lost). */
async function fetchSignals(a) {
  if (active !== a || a.ended) return;
  const { data } = await sb.from("call_signals").select("*").eq("call_id", a.call.id)
    .neq("sender_id", state.me.id).gt("id", a.lastSignal).order("id");
  for (const signal of data || []) {
    if (signal.id > a.lastSignal) a.lastSignal = signal.id;
    onSignal(a, signal);
  }
}

/**
 * The safety net under the live updates: on a weak line (or through the Myanmar bridge) a live
 * update can arrive late or never. Until the phones are connected — and again while reconnecting —
 * read the signals and the call's state every 2 s; during a good call only the state, every 8 s
 * (so a hang-up on the other side is never missed).
 */
function pollCall(a) {
  if (a.pollTimer) return;
  const tick = async () => {
    if (active !== a || a.ended) return;
    const connected = a.pc?.connectionState === "connected";
    try {
      if (!connected && a.pc) await fetchSignals(a);
      await refreshActive();
      if (active === a) rememberCall(a);
      if (active === a && connected) sendCameraState(a);
    } catch {
      // offline for a moment: try again on the next round
    }
    if (active === a && !a.ended) a.pollTimer = setTimeout(tick, a.pc?.connectionState === "connected" ? 8000 : 2000);
  };
  a.pollTimer = setTimeout(tick, 2000);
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
    clearTimeout(a.slowTimer);
    stopRinging();
    $("#call-screen").classList.remove("ringing");
    tuneSenders(a);
    watchQuality(a);
    if (!a.startedAt) {
      a.startedAt = Date.now();
      a.timer = setInterval(() => {
        $("#call-timer").textContent = formatDuration((Date.now() - a.startedAt) / 1000);
        if (minimized) updateCallBar();
      }, 1000);
      $("#call-timer").textContent = "0:00";
    }
    rememberCall(a);
    sendCameraState(a);
    updateLayout(a);
    refreshStatus(a);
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
        // weak line: smaller and fewer pictures, so the video keeps going instead of stopping
        params.encodings[0].maxBitrate = a.weak ? 300000 : 800000;
        params.encodings[0].maxFramerate = a.weak ? 15 : 30;
        params.encodings[0].scaleResolutionDownBy = a.weak ? 2 : 1;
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
        refreshStatus(a);
        tuneSenders(a);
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
  // On a slow line it takes longer: say so, so nobody hangs up just before it works
  // (in the Myanmar test both people hung up after 11–16 s of "Connecting…").
  a.slowTimer = setTimeout(() => {
    if (active === a && !a.startedAt) setStatus(t("connectingSlow"));
  }, Math.min(12000, CONFIG.CONNECT_SECONDS * 400));
}

/** The line under the name once the call runs: reconnecting > weak line > their video stopped. */
function refreshStatus(a) {
  if (active !== a || !a.startedAt) return;   // before that the steps say what happens (Calling…, Connecting…)
  const connection = a.pc?.connectionState;
  setStatus(connection === "disconnected" || connection === "failed" ? t("reconnecting")
    : a.remoteAway ? t("theyLeftApp", { name: a.other.name })
    : a.videoStalled ? t("videoPaused")
    : a.weak ? t("weakConnection")
    : a.remoteCamOff && a.remoteCamSeen ? t("theirCameraOff")
    : a.remoteCamSeen && !a.remoteCam ? t("videoPaused")
    : "");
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
  if (!a || call.id !== a.call.id) return;
  const before = a.call.status;
  a.call = call;
  if (call.status === before) return;   // nothing new (it is also read every few seconds)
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
  if (!active && pending) return cancelPending();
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
  clearTimeout(a.slowTimer);
  clearTimeout(a.pollTimer);
  clearInterval(a.qualityTimer);
  forgetCall();
  syncBackGuard();
  hideTalkingNotice();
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
  if (minimized) {
    unminimize();
    toast(message);
  }
  $("#remote-video").srcObject = null;
  $("#remote-audio").srcObject = null;
  $("#local-video").srcObject = null;
  $("#local-video").hidden = true;
  $("#btn-call-flip").hidden = true;
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!active && !pending) screen.hidden = true;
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

/** The call screen with the other person's photo and name (also before the call is set up). */
function previewCallScreen(other, kind, status) {
  clearTimeout(hideTimer);
  unminimize();
  measureViewport();
  $("#toast").hidden = true;   // an old message (e.g. about the last call) doesn't belong on a new call
  const screen = $("#call-screen");
  screen.classList.remove("has-video", "ringing");
  $("#call-avatar").replaceChildren(avatar(other, "xl"));
  $("#call-name").textContent = other.name;
  $("#call-timer").textContent = kind === "video" ? t("videoCall") : t("voiceCall");
  setBackdrop($("#call-backdrop"), other.url);
  const local = $("#local-video");
  local.classList.remove("back-camera");
  local.srcObject = null;
  local.hidden = true;
  $("#btn-call-flip").hidden = true;
  $("#btn-call-speaker").hidden = true;   // shown by initSpeaker() where it works
  setStatus(status);
  resetZoom();   // a page zoomed with two fingers pushed the buttons off the screen
  screen.hidden = false;
  syncBackGuard();
}

function showCallScreen() {
  const a = active;
  previewCallScreen(a.other, a.kind, "");
  $("#local-video").srcObject = a.camOn ? a.local : null;
  updateButtons();
  updateLayout(a);
  rememberCall(a);
  navigator.wakeLock?.request("screen").then((lock) => (a.wakeLock = lock)).catch(() => {});
}

/** The call being placed / answered stopped before it began (keepScreen: it goes on as a call now). */
function endPreview(job, keepScreen = false) {
  if (pending === job) pending = null;
  if (!keepScreen) closeCallScreen();
}

function closeCallScreen() {
  if (active || pending) return;
  clearTimeout(hideTimer);
  $("#call-screen").hidden = true;
  syncBackGuard();
}

/** Hang up while the call screen already shows but the call isn't set up yet. */
function cancelPending() {
  const job = pending;
  if (!job) return;
  job.cancelled = true;
  pending = null;
  stopRinging();
  closeCallScreen();
}

// --- the phone's Back button during a call ---
// Back used to leave the app (when there was no page to go back to), which cut the call off.
// While a call rings or runs, Back stays in the call and says how to end it.

function syncBackGuard() {
  const want = Boolean(active || pending || incoming);
  if (want && !guarded) {
    guarded = true;
    trackOverlay(onBackDuringCall);
  } else if (!want && guarded) {
    guarded = false;
    untrackOverlay(onBackDuringCall);
  }
}

function onBackDuringCall() {
  guarded = false;
  syncBackGuard();   // Back never leaves the app during a call (that cut it off): the entry comes back
  if (!(active || pending || incoming)) return;
  if (incoming && !$("#incoming-screen").hidden) return toast(t("backInCall"), 3500);
  if (!minimized) return minimizeCall();   // like Messenger: Back = keep talking and use the app
  // minimized and at the first page: go to the chat list, and stay in the app
  const page = (location.hash || "#/chats").slice(2).split("/")[0];
  if (page !== "chats") location.replace("#/chats");
  else toast(t("stillInCall"), 3500);
}

// --- leaving the app (Home button) during a call ---
// Chrome pauses the camera of a web app while it is in the background (the sound keeps going —
// checked on the user's phone 2026-11-29; a native app like Messenger can keep the camera, a web
// app can't). So: the other phone is told ("… left the app — you can still hear them"), a
// notification here leads back with one tap, and on return the camera (and the microphone, should
// Android have closed it) is opened again. The first time, a tip points to ←.

function onAppVisibility() {
  const a = active;
  if (!a || a.ended) return;
  a.away = document.visibilityState === "hidden";
  sendCameraState(a);
  if (a.away) {
    showTalkingNotice(a);
  } else {
    hideTalkingNotice();
    recoverMedia(a);
    if (!localStorage.getItem("tipMinimize")) {
      localStorage.setItem("tipMinimize", "1");
      setTimeout(() => {
        if (active === a) alertDialog({ title: t("tipMinimizeTitle"), text: t("tipMinimizeText") });
      }, 700);
    }
  }
}

async function showTalkingNotice(a) {
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const registration = await navigator.serviceWorker?.getRegistration();
    // tag "talking" (not "call-…": the Android app would ring for that)
    await registration?.showNotification(t("talkingTitle", { name: a.other.name }), {
      body: t("talkingBody"), tag: "talking", silent: true, renotify: false, requireInteraction: true,
      icon: "icons/icon-192.png", badge: "icons/badge-96.png", data: { url: location.hash || "#/chats" },
    });
  } catch {
    // no notification: the app is still one tap away in the recent apps
  }
}

async function hideTalkingNotice() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    (await registration?.getNotifications({ tag: "talking" }))?.forEach((n) => n.close());
  } catch {
    // nothing shown
  }
}

/** Back in the app: open the microphone / camera again where Android closed them. */
function recoverMedia(a) {
  const ended = (track) => !track || track.readyState === "ended";
  const mic = a.local.getAudioTracks()[0];
  const cam = a.local.getVideoTracks()[0];
  if (!ended(mic) && !(a.camOn && ended(cam))) return;   // only paused: they come back by themselves
  exclusive(a, async () => {
    if (ended(a.local.getAudioTracks()[0])) {
      const old = a.local.getAudioTracks()[0];
      const target = a.routes ? (a.speakerOn ? a.routes.speaker : a.routes.headset ? "default" : a.routes.earpiece) : null;
      let stream = target ? await navigator.mediaDevices.getUserMedia({ audio: { ...AUDIO, deviceId: { exact: target } } }).catch(() => null) : null;
      if (!stream) stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO }).catch(() => null);
      const track = stream?.getAudioTracks()[0];
      if (!track) return toast(t("errDeviceBusy"));
      if (active !== a) return track.stop();
      if (old) a.local.removeTrack(old);
      track.enabled = a.micOn;
      a.local.addTrack(track);
      await a.audioSender?.replaceTrack(track);
    }
    if (a.camOn && ended(a.local.getVideoTracks()[0])) {
      const old = a.local.getVideoTracks()[0];
      const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(a.facing) }).catch(() => null);
      const track = stream?.getVideoTracks()[0];
      if (!track) return;
      if (active !== a || !a.camOn) return track.stop();
      if (old) a.local.removeTrack(old);
      a.local.addTrack(track);
      await videoSender(a)?.replaceTrack(track);
      $("#local-video").srcObject = a.local;
      $("#local-video").play?.().catch(() => {});
      tuneSenders(a);
    }
  });
}

// --- minimized call: the app can be used while talking; a green bar at the top leads back ---

function minimizeCall() {
  if (!active || minimized) return;
  minimized = true;
  $("#call-screen").hidden = true;
  document.documentElement.classList.add("call-minimized");
  $("#call-bar-name").textContent = active.other.name;
  updateCallBar();
  $("#call-bar").hidden = false;
}

function restoreCall() {
  const a = active;
  if (!a || !minimized) return;
  unminimize();
  $("#call-screen").hidden = false;
  if (guarded) retrackOverlay(onBackDuringCall);   // Back from the call screen minimizes it again
  measureViewport();
  $("#remote-video").play?.().catch(() => {});
  $("#local-video").play?.().catch(() => {});
  updateLayout(a);
}

function unminimize() {
  minimized = false;
  document.documentElement.classList.remove("call-minimized");
  $("#call-bar").hidden = true;
}

function updateCallBar() {
  const a = active;
  if (!a) return;
  $("#call-bar-time").textContent = a.startedAt ? $("#call-timer").textContent : $("#call-status").textContent;
}

// --- my small picture: drag it to any corner (it stays there for the next calls) ---

const PIP_CORNERS = ["tr", "tl", "br", "bl"];

function placePip(animate = false) {
  const pip = $("#local-video");
  const screen = $("#call-screen");
  if (pip.hidden || screen.hidden || !pip.offsetWidth) return;
  const corner = PIP_CORNERS.includes(localStorage.getItem("pipCorner")) ? localStorage.getItem("pipCorner") : "tr";
  const margin = 16;
  const below = $(".call-controls").offsetHeight + 12;
  const x = corner.endsWith("l") ? margin : screen.clientWidth - pip.offsetWidth - margin;
  const top = corner === "tl" ? 66 : margin;   // top left: under the ← button
  const y = corner.startsWith("t") ? top : screen.clientHeight - pip.offsetHeight - below;
  pip.classList.toggle("moving", animate);
  pip.style.left = `${Math.max(margin, x)}px`;
  pip.style.top = `${Math.max(margin, y)}px`;
  pip.style.right = "auto";
}

function initPipDrag() {
  const pip = $("#local-video");
  let drag = null;
  pip.addEventListener("pointerdown", (event) => {
    const r = pip.getBoundingClientRect();
    drag = { id: event.pointerId, dx: event.clientX - r.left, dy: event.clientY - r.top };
    pip.setPointerCapture?.(event.pointerId);
    pip.classList.remove("moving");
    pip.classList.add("dragging");
  });
  pip.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const box = $("#call-screen").getBoundingClientRect();
    const x = Math.min(Math.max(event.clientX - box.left - drag.dx, 0), box.width - pip.offsetWidth);
    const y = Math.min(Math.max(event.clientY - box.top - drag.dy, 0), box.height - pip.offsetHeight);
    pip.style.left = `${x}px`;
    pip.style.top = `${y}px`;
    pip.style.right = "auto";
  });
  const drop = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
    pip.classList.remove("dragging");
    // to the nearest corner
    const box = $("#call-screen").getBoundingClientRect();
    const r = pip.getBoundingClientRect();
    const corner = (r.top + r.height / 2 - box.top < box.height / 2 ? "t" : "b") + (r.left + r.width / 2 - box.left < box.width / 2 ? "l" : "r");
    localStorage.setItem("pipCorner", corner);
    placePip(true);
  };
  pip.addEventListener("pointerup", drop);
  pip.addEventListener("pointercancel", drop);
  pip.addEventListener("touchmove", (event) => event.preventDefault(), { passive: false });   // iPhone: drag, not scroll
  window.addEventListener("resize", () => placePip());
}

// --- a call cut off by closing the app (or Android stopping it) ---
// This phone remembers the call it is in. If the app starts again and finds it, the call is ended
// properly (so the other phone doesn't wait on a frozen screen) and "Call back" is offered.

function rememberCall(a) {
  if (Date.now() - a.savedAt < 10000) return;
  a.savedAt = Date.now();
  try {
    localStorage.setItem("activeCall", JSON.stringify({
      id: a.call.id, conversation: a.call.conversation_id, kind: a.kind, name: a.other.name, at: a.savedAt,
    }));
  } catch {
    // private mode: nothing to remember
  }
}

function forgetCall() {
  try {
    localStorage.removeItem("activeCall");
  } catch {
    // nothing to forget
  }
}

/** Ends a call this phone was in when the app closed; returns "offer Call back" (or null). */
async function recoverCutOffCall() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem("activeCall") || "null");
  } catch {
    // unreadable: forget it
  }
  forgetCall();
  if (!saved?.id || active || pending) return null;
  const { data: call } = await sb.from("calls").select("*").eq("id", saved.id).maybeSingle();
  if (call && ["ringing", "accepted"].includes(call.status)) {
    await rpc("end_call", { p_call: call.id }).catch(() => {});
  }
  // only right after the cut (not hours later)
  if (!call || !saved.conversation || Date.now() - (saved.at || 0) > 5 * 60 * 1000) return null;
  return async () => {
    if (active || pending || incoming) return;   // not on top of another call
    // the other person already called again (or I did, on another device): nothing to offer
    const { data: newer } = await sb.from("calls").select("id").eq("conversation_id", saved.conversation)
      .gt("created_at", call.created_at).limit(1);
    if (newer?.length || active || pending || incoming) return;
    const again = await confirmDialog({
      title: t("callCutOffTitle"), text: t("callCutOffText", { name: saved.name || "?" }), ok: t("callBack"), cancel: t("close"),
    });
    if (again && !active && !pending) startCall(saved.conversation, saved.kind === "video" ? "video" : "audio");
  };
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
  placePip();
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
  $("#call-note").textContent = text;   // the same line above the buttons while the video fills the screen
  if (minimized) updateCallBar();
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
    if (isPermissionError(error)) return showMediaHelp();
    return toast(mediaErrorText(error));
  }
  if (active !== a) return stopStream(stream);
  const track = stream.getVideoTracks()[0];
  a.local.addTrack(track);
  await sender?.replaceTrack(track);
  a.camOn = true;
  sendCameraState(a);
  tuneSenders(a);   // voice call -> video: the video cap applies to the new picture too
  const local = $("#local-video");
  local.srcObject = a.local;
  local.classList.toggle("back-camera", a.facing === "environment");
  local.play?.().catch(() => {});
}

/** Turn my camera off completely (its light goes off); the other side then sees my photo. */
async function cameraOff(a) {
  a.camOn = false;
  sendCameraState(a);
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

/** Resolves once the app is in front (or after ms): the camera is not given to a page still behind. */
function untilVisible(ms) {
  if (document.visibilityState === "visible") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      setTimeout(resolve, 150);   // let the app settle in front
    };
    const check = () => document.visibilityState === "visible" && done();
    const timer = setTimeout(done, ms);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
  });
}

/**
 * Camera + microphone for a call, as well as the phone allows right now:
 * - the app only just came to the front (opened from the call notification): wait, then try again
 * - a video call and the camera can't be had (busy in another app, e.g. a Messenger call): sound only
 *   (the camera can be turned on later in the call)
 * Throws only when even the microphone can't be had.
 */
async function openMedia(kind) {
  await untilVisible(3000);
  try {
    return await getMedia(kind);
  } catch (error) {
    // "not allowed": what does the phone say now? Never ask the person again right after a "no" or
    // a closed question — Chrome blocks a site by itself after the question was closed 3 times
    const allowed = isPermissionError(error) ? await mediaPermission() : null;
    const askAgain = !isPermissionError(error) || allowed === "granted";
    if (askAgain && (error?.name === "NotAllowedError" || error?.name === "AbortError" || error?.name === "NotReadableError")) {
      await untilVisible(2000);
      await new Promise((resolve) => setTimeout(resolve, 1200));   // a moment for the phone to hand over the camera
      try {
        return await getMedia(kind);
      } catch {
        // go on below
      }
    }
    if (kind === "video" && (askAgain || allowed === "camera-denied")) {
      // the camera is busy or not allowed, the microphone may still be: answer with sound
      try {
        const sound = await getMedia("audio");
        toast(isPermissionError(error) ? t("cameraBlockedAudioOnly") : t("cameraBusyAudioOnly"), 6000);
        return sound;
      } catch {
        // no microphone either
      }
    }
    throw error;
  }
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
