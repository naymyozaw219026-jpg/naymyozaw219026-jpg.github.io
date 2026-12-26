// Voice and video calls (WebRTC). The database keeps the call's state (calls) and passes the
// connection details between the phones (call_signals); audio/video then flow phone-to-phone,
// or through the TURN relay when a direct connection is impossible.
import { sb, state, rpc, API_URL, apiUrl, findPeople } from "./db.js";
import { CONFIG } from "./config.js";
import { $, el, icon, avatar, personOf, photoUrlOk, toast, errorText, formatDuration, setIcon, trackOverlay, untrackOverlay, retrackOverlay, confirmDialog, alertDialog, resetZoom, hideSplash } from "./ui.js";
import { measureViewport } from "./viewport.js";
import { isPermissionError, mediaPermission, showMediaHelp, updateIncomingWarning } from "./permissions.js";
import { t } from "./i18n.js";
import { getConversation, getConversations, loadChats } from "./chats.js";
import { isGroup, groupPerson, getMembers, loadMembers } from "./groups.js";
import { notifyCall, notifyCallEnded, appPlugin, endAppCallScreen } from "./push.js";
import { startRingtone, startRingback, stopRinging, playEndSound } from "./sounds.js";
import { dataSaverOn, smallVideo, onDataSaverChange } from "./datasaver.js";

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
let barConv = null;     // the group chat on screen, for its "a group call is going on — Join" bar
const names = new Map();   // user id -> { id, name, url } of people in group calls

const STUN_ONLY = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];

// ---------------------------------------------------------------------
// Web 1.10.12 (FAST-START-PLAN.md C): Answer on the Android app's own call screen while the app was
// closed — the app starts from nothing (seconds on a slow line). The call screen comes at once instead
// of the logo, and the camera / microphone open meanwhile; openFromLink() takes over once logged in.
// ---------------------------------------------------------------------
let early = null;   // { callId, kind, job, media, timer }

document.addEventListener("fita:answered", (event) => answeredInApp(event.detail || {}));

function answeredInApp({ callId, name, video }) {
  if (!callId || active || pending || incoming || early) return;
  const kind = video ? "video" : "audio";
  const job = (pending = { cancelled: false });
  // (the media promise never throws: openFromLink() decides what an error means)
  const media = openMedia(kind).then((stream) => ({ stream }), (error) => ({ error }));
  early = { callId, kind, job, media, timer: setTimeout(() => dropEarlyAnswer(true), 45000) };
  previewCallScreen({ id: null, name: name || "…", url: null }, kind, t("connecting"));
  hideSplash();
}

/** Web 1.10.13: an Answer that opened the app is on the screen (app.js: no kept chat list first). */
export const answering = () => Boolean(early);

/** The early call screen goes (logged out, nobody answered in time): its camera / microphone close. */
export function dropEarlyAnswer(tell = false) {
  const pre = takeEarly();
  if (!pre) return;
  releaseEarly(pre);
  if (tell && !pre.job.cancelled) toast(t("callAlreadyEnded"));
}

function takeEarly() {
  const pre = early;
  early = null;
  if (pre) clearTimeout(pre.timer);
  return pre;
}

function releaseEarly(pre) {
  pre.media.then(({ stream }) => stream && stopStream(stream));
  if (pending === pre.job) endPreview(pre.job);
}

export function initCalls() {
  $("#btn-call-end").addEventListener("click", () => hangUp());
  $("#btn-call-mic").addEventListener("click", toggleMic);
  $("#btn-call-camera").addEventListener("click", toggleCamera);
  $("#btn-call-flip").addEventListener("click", flipCamera);
  $("#btn-call-speaker").addEventListener("click", toggleSpeaker);
  $("#btn-call-minimize").addEventListener("click", minimizeCall);
  $("#btn-call-add").addEventListener("click", () => showAddPeople());
  $("#group-call-bar").addEventListener("click", () => joinFromBar());
  $("#call-bar").addEventListener("click", restoreCall);
  initMiniDrag();
  window.addEventListener("fitapip", onAppPip);   // (the Android app 2.0: picture-in-picture on / off)
  initPipDrag();
  document.addEventListener("visibilitychange", onAppVisibility);
  window.addEventListener("online", onNetworkChange);
  navigator.connection?.addEventListener?.("change", onNetworkChange);
  onDataSaverChange(onDataSaverSwitch);   // web 1.10.17: data saver on / off, 2G <-> 4G during a call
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
  else checkRinging().catch(() => {});   // (no internet: next time)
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
  // web 1.10.10: the login may end while this waits (back on the screen after being logged out elsewhere)
  const myId = state.me.id;
  const stillMe = () => state.me?.id === myId;
  const since = new Date(Date.now() - 55000).toISOString();
  const { data } = await sb
    .from("calls")
    .select("*")
    .eq("callee_id", myId)
    .eq("status", "ringing")
    .gt("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1);
  if (!stillMe()) return;
  if (data?.[0] && !active && !incoming) return showIncoming(data[0]);
  // a group call ringing for me
  const { data: parts } = await sb.from("call_participants").select("*").eq("user_id", myId).eq("status", "ringing")
    .gt("invited_at", since).order("invited_at", { ascending: false }).limit(1);
  if (parts?.[0] && stillMe() && !active && !pending && !incoming) await ringForGroupCall(parts[0]);
}

/** Every change to a call I am part of (from realtime.js). */
export function handleCallChange(payload) {
  const call = payload.new;
  if (!call?.id || !state.me) return;
  if (call.is_group && barConv && call.conversation_id === barConv) updateJoinBar(barConv);
  if (active && call.id === active.call.id) {
    onActiveUpdate(call);
    return;
  }
  if (incoming && call.id === incoming.call.id) {
    // a group call keeps ringing for me while others talk in it ("accepted"): only its end counts
    if (incoming.group ? !isLive(call) : call.status !== "ringing") {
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

async function showIncoming(call, part = null) {
  if (call.is_group) return showIncomingGroup(call, part);
  if (incoming || pending || early?.callId === call.id) return;   // (answered on the app's own screen)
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
  endAppCallScreen(incoming.call.id);   // (the Android app 2.0's own ringing screen for it, if any, goes too)
  incoming = null;
  $("#incoming-screen").hidden = true;
  stopRinging();
  syncBackGuard();
}

/** prepared (web 1.10.12): answered on the app's own call screen — its call screen and camera are on already. */
async function acceptIncoming(prepared = null) {
  if (!incoming && !prepared) return;
  const { call, other } = prepared || incoming;
  if (!prepared && incoming.group) return joinGroupCall(call, other);
  // The call screen comes at once: opening the camera and answering can take a few seconds on a
  // slow line (Myanmar), and a screen that seems to do nothing looks like "I can't answer".
  const job = prepared ? prepared.job : (pending = { cancelled: false });
  if (!prepared) hideIncoming();
  previewCallScreen(other, call.kind, t("connecting"));   // (prepared: now with the caller's own name and photo)
  const ice = iceServers();   // meanwhile
  let stream;
  try {
    stream = prepared ? await preparedMedia(prepared, call.kind) : await openMedia(call.kind);
  } catch (error) {
    // not "declined": I wanted to answer — the caller sees "could not connect", I see why
    endPreview(job);
    if (isPermissionError(error)) showMediaHelp();
    else toast(mediaErrorText(error), 8000);
    await prepared?.answering;   // (an answer already on its way: the end goes after it)
    rpc("end_call", { p_call: call.id, reason: "failed" }).catch(() => {});
    return;
  }
  if (job.cancelled) {
    stopStream(stream);
    await prepared?.answering;
    rpc("end_call", { p_call: call.id, reason: "decline" }).catch(() => {});
    closeCallScreen();   // (hung up while the caller's name was still coming)
    return;
  }
  let answered = null;
  try {
    if (!prepared?.answering) answered = await answerOnServer(call);
    else {
      const { value, error } = await prepared.answering;
      if (error) throw error;
      answered = value;
    }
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
  // Web 1.10.14: the speaker / earpiece choice opens the microphone again — about 2.5 s on a phone
  // (2026-12-13: answer_call → reading the offer took 2.9 s). Not waited for: the connection is set up
  // meanwhile, and the new microphone goes into it once it is open (applySpeaker → replaceAudio).
  initSpeaker(a).catch(() => {});
  await setupPeer(a, ice);
  if (active !== a) return;
  subscribeSignals(a);
  // The caller's offer and first candidates were sent before we answered: read them now, and keep
  // looking every 2 s in case a live update gets lost on the way.
  await fetchSignals(a);
  pollCall(a);
}

/** "Answered" to the server (and into the group call when someone was added while it rang). */
async function answerOnServer(call) {
  let answered = await rpc("answer_call", { p_call: call.id });
  // someone was added while it rang for me: I am in the group call now too
  if (answered?.is_group) answered = (await rpc("join_call", { p_call: call.id })) || answered;
  return answered;
}

async function declineIncoming() {
  if (!incoming) return;
  const id = incoming.call.id;
  const group = incoming.group;
  hideIncoming();
  if (group) rpc("decline_call", { p_call: id }).catch((error) => toast(errorText(error)));
  else rpc("end_call", { p_call: id }).catch((error) => toast(errorText(error)));
}

/** The camera / microphone opened early (the app's own call screen); the other kind of call: again. */
async function preparedMedia(prepared, kind) {
  const { stream, error } = await prepared.media;
  if (error) throw error;
  if (prepared.kind === kind) return stream;
  stopStream(stream);
  return openMedia(kind);
}

/** From a notification: #/call/<id>[/answer|/decline] */
export async function openFromLink(callId, action) {
  const pre = early?.callId === callId ? takeEarly() : null;   // web 1.10.12: answered on the app's own screen
  if (!state.me || active) {
    if (pre) releaseEarly(pre);
    return;
  }
  if (action !== "decline") prefetchIce();   // web 1.10.14: the relay list comes while the call is read
  const { data: call } = await sb.from("calls").select("*").eq("id", callId).maybeSingle();
  if (pre && (pre.job.cancelled || call?.is_group || action !== "answer")) {
    releaseEarly(pre);   // (a group call that was not hung up: answered its own way below)
    if (pre.job.cancelled) {
      // hung up on the early call screen before the call was there: it ends (a group call: I don't join)
      if (call?.is_group) rpc("decline_call", { p_call: callId }).catch(() => {});
      else if (call) rpc("end_call", { p_call: callId }).catch(() => {});
      return;
    }
  }
  if (call?.is_group) {
    if (!isLive(call)) return toast(t("callAlreadyEnded"));
    if (action === "decline") return rpc("decline_call", { p_call: callId }).catch(() => {});
    const { data: part } = await sb.from("call_participants").select("*").eq("call_id", callId).eq("user_id", state.me.id).maybeSingle();
    hideIncoming();
    await showIncomingGroup(call, part, true);
    if (action === "answer") {
      await untilVisible(4000);
      acceptIncoming();
    }
    return;
  }
  const fresh = call && call.status === "ringing" && Date.now() - Date.parse(call.created_at) < 65000;
  if (!call || call.callee_id !== state.me.id || !fresh) {
    if (pre && !pre.job.cancelled) releaseEarly(pre);
    toast(t("callAlreadyEnded"));
    return;
  }
  if (action === "decline") {
    rpc("end_call", { p_call: callId }).catch(() => {});
    return;
  }
  if (pre && !pre.job.cancelled) {
    hideIncoming();
    // web 1.10.14: "answered" goes to the server at once — the caller's name and photo come meanwhile, and
    // the camera has been opening since Answer (2026-12-13 on a phone: ~1.2 s went by before the answer)
    const answering = answerOnServer(call).then((value) => ({ value }), (error) => ({ error }));
    return acceptIncoming({ call, other: await personFor(call.caller_id, call.conversation_id), job: pre.job, media: pre.media, kind: pre.kind, answering });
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
  if (isGroup(conv)) return startGroupCall(conv, kind);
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
    a.offerSeq = 1;
    a.lastOfferAt = Date.now();
    await sendSignal(a, "offer", { type: offer.type, sdp: sdpToSend(a, a.pc, offer.sdp), n: a.offerSeq });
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
    // the other phone saves data / is on 2G (it says so with its camera state — web 1.10.17)
    remoteLean: false, remoteHeavy: false,
    pollTimer: null, slowTimer: null, lastSignal: 0, savedAt: 0,
    // the line dropped during the call (see lineLost): since when, tries so far, my offers (numbered)
    lostAt: 0, retries: 0, retryTimer: null, offerSeq: 0, lastOfferAt: 0, nudgedAt: 0,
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
  // from: who it is (a group call); mic: muted or not (shown on my picture in a group call)
  // lean: data saver is on here — send me less (web 1.10.17); slow: this line is 2G — a small video both ways (web 1.10.18)
  const payload = { on: a.camOn, away: Boolean(a.away), mic: a.micOn, from: state.me.id, lean: dataSaverOn(), slow: smallVideo() };
  a.channel.send({ type: "broadcast", event: "camera", payload }).catch?.(() => {});
}

function onRemoteCamera(a, payload) {
  if (active !== a || typeof payload?.on !== "boolean") return;
  if (a.group) return onPeerCamera(a, payload);
  a.remoteCamOff = !payload.on;
  a.remoteAway = Boolean(payload.away);
  if (theirLine(a, payload)) tuneSenders(a);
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
      .channel(`call-${a.call.id}`, { config: { private: true } })   // web 1.12.1: only the call's people (REALTIME-PLAN.md)
      .on("postgres_changes", {
        event: "INSERT", schema: "public", table: "call_signals", filter: `call_id=eq.${a.call.id}`,
      }, (payload) => onSignal(a, payload.new))
      .on("broadcast", { event: "camera" }, (message) => onRemoteCamera(a, message.payload))
      .on("broadcast", { event: "reconnect" }, (message) => onReconnectAsk(a, message.payload))
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          clearTimeout(done);
          sendCameraState(a);
          resolve();
        }
      });
  });
}

/** toUser: for whom (a group call); none = the other person of a one-to-one call */
async function sendSignal(a, type, payload, toUser = null) {
  if (a.ended) return;
  const row = { call_id: a.call.id, type, payload };
  if (toUser) row.to_user = toUser;
  const { error } = await sb.from("call_signals").insert(row);
  if (error) console.warn("signal", error.message);
}

/** The other phone's signals newer than the last ones read this way (live updates can get lost). */
async function fetchSignals(a) {
  if (active !== a || a.ended) return;
  const { data } = await sb.from("call_signals").select("*").eq("call_id", a.call.id)
    .neq("sender_id", state.me.id).gt("id", a.lastSignal).order("id");
  const list = data || [];
  // Back after the line was gone a while: the caller may have sent several new offers meanwhile —
  // only the newest one counts (answering the older ones would only cross it).
  let newest = -1;
  list.forEach((signal, i) => {
    if (signal.type === "offer" && !signal.to_user) newest = i;
  });
  list.forEach((signal, i) => {
    if (signal.id > a.lastSignal) a.lastSignal = signal.id;
    if (!a.group && signal.type === "offer" && !signal.to_user && i < newest) return a.seen.add(signal.id);
    onSignal(a, signal);
  });
}

/**
 * The safety net under the live updates: on a weak line (or through the Myanmar bridge) a live
 * update can arrive late or never. Until the phones are connected — and again while reconnecting —
 * read the signals and the call's state every 2 s; during a good call only the state, every 8 s
 * (so a hang-up on the other side is never missed).
 */
function pollCall(a) {
  if (a.pollTimer) return;
  const settled = () => (a.group ? groupSettled(a) : a.pc?.connectionState === "connected");
  const tick = async () => {
    if (active !== a || a.ended) return;
    const connected = settled();
    try {
      if (!connected && (a.pc || a.group)) await fetchSignals(a);
      await refreshActive();
      if (active === a) rememberCall(a);
      if (active === a && connected) sendCameraState(a);
    } catch {
      // offline for a moment: try again on the next round
    }
    if (active === a && !a.ended) a.pollTimer = setTimeout(tick, settled() ? 8000 : 2000);
  };
  a.pollTimer = setTimeout(tick, 2000);
}

/** Signals are handled one after another, in order. */
function onSignal(a, signal) {
  if (!signal || active !== a || signal.sender_id === state.me.id) return;
  // a signal for one person: this one-to-one call has become a group call (someone was added)
  if (signal.to_user && !a.group) becomeGroup(a);
  if (a.group) return onGroupSignal(a, signal);
  if (a.seen.has(signal.id)) return;
  a.seen.add(signal.id);
  a.chain = a.chain.then(() => handleSignal(a, signal)).catch((error) => console.warn(error));
}

async function handleSignal(a, signal) {
  const pc = a.pc;
  if (!pc || a.ended) return;
  if (signal.type === "offer") {
    // first offer, or a new one after the network changed (ICE restart)
    const { type, sdp, n } = signal.payload || {};
    a.lastOfferAt = Date.now();
    await pc.setRemoteDescription({ type, sdp });
    a.remoteSet = true;
    await enableVideoSlot(pc, a.local);
    await flushCandidates(pc, a.pendingCandidates);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    // n: which offer this answers (the caller may have sent a newer one meanwhile).
    // Not waited for: on a bad line sending can take long, and a newer offer shouldn't wait behind it.
    const answerSdp = sdpToSend(a, pc, answer.sdp);
    sendSignal(a, "answer", n ? { type: answer.type, sdp: answerSdp, n } : { type: answer.type, sdp: answerSdp });
  } else if (signal.type === "answer") {
    if (pc.signalingState !== "have-local-offer") return;
    const { type, sdp, n } = signal.payload || {};
    if (n && a.offerSeq && n !== a.offerSeq) return;   // the answer to an older offer of mine: a newer one is on its way
    await pc.setRemoteDescription({ type, sdp });
    a.remoteSet = true;
    await flushCandidates(pc, a.pendingCandidates);
  } else if (signal.type === "candidate") {
    if (a.remoteSet) await pc.addIceCandidate(signal.payload).catch(() => {});
    else a.pendingCandidates.push(signal.payload);
  }
}

/** The side that got the offer: let its side of the video slot send too (voice call -> camera later). */
async function enableVideoSlot(pc, local) {
  for (const slot of pc.getTransceivers()) {
    if (slot.receiver.track?.kind !== "video" || slot.stopped) continue;
    if (slot.direction === "recvonly") {
      slot.direction = "sendrecv";
      slot.sender.setStreams?.(local);
    }
    // camera turned on before the connection was ready
    const camera = local.getVideoTracks()[0];
    if (camera && !slot.sender.track) await slot.sender.replaceTrack(camera);
  }
}

async function flushCandidates(pc, pendingList) {
  const list = pendingList.splice(0);
  for (const candidate of list) await pc.addIceCandidate(candidate).catch(() => {});
}

function onConnectionState(a, connectionState) {
  if (active !== a || a.ended) return;
  if (connectionState === "connected") {
    clearTimeout(a.restartTimer);
    clearTimeout(a.connectTimer);
    clearTimeout(a.slowTimer);
    lineBack(a);
    stopRinging();
    $("#call-screen").classList.remove("ringing");
    tuneSenders(a);
    watchQuality(a);
    if (!a.startedAt) {
      a.startedAt = Date.now();
      a.timer = setInterval(() => {
        $("#call-timer").textContent = timerText(a);   // (also after it became a group call)
        if (minimized) updateCallBar();
      }, 1000);
      $("#call-timer").textContent = "0:00";
    }
    rememberCall(a);
    sendCameraState(a);
    updateLayout(a);
    refreshStatus(a);
  } else if (a.startedAt && (connectionState === "disconnected" || connectionState === "failed")) {
    // during the call: never given up because of the line — only hanging up ends a call
    lineLost(a);
    updateLayout(a);
    refreshStatus(a);
  } else if (connectionState === "disconnected") {
    setStatus(t("reconnecting"));
    updateLayout(a);
    clearTimeout(a.restartTimer);
    a.restartTimer = setTimeout(() => restartIce(a), 4000);
  } else if (connectionState === "failed") {
    // still setting up (never connected): a couple of tries, then "could not connect"
    if (a.role === "caller" && a.restarted < 2) {
      restartIce(a);
    } else {
      clearTimeout(a.restartTimer);
      a.restartTimer = setTimeout(() => {
        if (active === a && !a.startedAt && a.pc?.connectionState !== "connected") endWith("failed");
      }, 15000);
    }
  }
}

// --- the line dropped during the call ---
// Only hanging up ends a call (the user, 2026-11-30: "don't let a bad line drop the call — only when
// someone hangs up"). The caller sends a new offer (ICE restart) again and again: 4 s after the line
// went, then 8, 12, 16 s later and every 20 s after that — at once when the network comes back here
// or the other phone says it is back. Never while a try is still under way (on a slow line that takes
// 10–20 s). The other phone waits for those offers (its own would cross them) and meanwhile says
// "I'm here, send me one" now and then — a broadcast, so it costs the database nothing.

function lineLost(a) {
  if (!a.lostAt) a.lostAt = Date.now();
  clearTimeout(a.restartTimer);   // (the setting-up retries)
  if (!a.retryTimer) a.retryTimer = setInterval(() => retryLine(a), 2000);
}

function lineBack(a) {
  clearInterval(a.retryTimer);
  a.retryTimer = null;
  a.lostAt = 0;
  a.retries = 0;
}

/** now: the network just came back (here or on the other phone) — no need to wait for the next round */
function retryLine(a, now = false) {
  if (active !== a || a.ended || a.group || !a.pc || !a.lostAt) return;
  const connection = a.pc.connectionState;
  if (connection === "connected") return lineBack(a);
  const trying = connection === "connecting" || connection === "new";   // a try is under way: let it finish
  const since = Date.now() - Math.max(a.lostAt, a.lastOfferAt);
  if (a.role === "caller") {
    const wait = trying ? 25000 : now ? 2500 : Math.min(roundCap(a.lostAt), 4000 * (a.retries + 1));
    if (since < wait) return;
    a.retries++;
    restartIce(a);
  } else if (!trying && since > 8000 && (now || Date.now() - a.nudgedAt > 6000)) {
    askForOffer(a);
  }
}

/** The longest wait between tries: 20 s — once the line has been gone 2 minutes, 60 s (the phone may be
 *  off; a network coming back still brings a try at once, see onNetworkChange / askForOffer). */
function roundCap(lostAt) {
  return Date.now() - lostAt > 120000 ? 60000 : 20000;
}

/** "I'm (back) here — send me a new offer" (to: whom, in a group call) */
function askForOffer(a, to = null, peer = a) {
  if (!a.channel || a.channel.state !== "joined") return;
  peer.nudgedAt = Date.now();
  a.channel.send({ type: "broadcast", event: "reconnect", payload: { from: state.me.id, to } }).catch?.(() => {});
}

function onReconnectAsk(a, payload) {
  if (active !== a || a.ended || !payload?.from) return;
  if (a.group) {
    if (payload.to !== state.me.id) return;
    const peer = a.peers.get(payload.from);
    if (peer && !peer.connected) retryPeer(a, peer, true);
    return;
  }
  if (a.role !== "caller" || !a.startedAt || !a.pc || a.pc.connectionState === "connected") return;
  lineLost(a);
  retryLine(a, true);
}

/** The phone's network is back, or changed (Wi-Fi <-> mobile data): where the line is gone, try at once. */
function onNetworkChange() {
  const a = active;
  if (!a || a.ended || !a.startedAt) return;
  if (a.group) {
    for (const peer of a.peers.values()) if (!peer.closed && !peer.connected) retryPeer(a, peer, true);
  } else if (a.lostAt) {
    retryLine(a, true);
  }
}

/** Sound comes first: video at most ~0.8 Mbit/s (sharp on a phone screen, and lighter on weak lines
 *  and on the TURN relay's monthly allowance); the browser still lowers it further when the line is bad. */
async function tuneSenders(a) {
  // a group call sends one picture to each person (mesh): less for each the more there are
  // (2 people 0.8 Mbit/s, 3: 0.5, 4: 0.35, 5–6: 0.25 — so it still works on a weak Myanmar line)
  const others = a.group ? Math.max(1, a.peers.size) : 1;
  // one line per person: its connection, and what that person told us about their phone
  const lines = a.group ? [...a.peers.values()].filter((p) => !p.closed).map((p) => [p.pc, p]) : a.pc ? [[a.pc, a]] : [];
  // data saver (web 1.10.17, LOW-DATA-PLAN.md A) here or on the other phone: a light call both ways
  const lean = dataSaverOn() || lines.some(([, them]) => them.remoteLean);
  let cap = a.weak ? 300000 : [800000, 500000, 350000][others - 1] || 250000;
  let smaller = a.weak || others >= 4 ? 2 : others === 3 ? 1.5 : 1;
  if (lean) {
    cap = Math.min(cap, LEAN_VIDEO_BITRATE);
    smaller = Math.max(smaller, 2);
  }
  for (const [pc, them] of lines) {
    for (const sender of pc.getSenders()) {
      if (!sender.track) continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings?.length) continue;
        if (sender.track.kind === "video") {
          // weak line: smaller and fewer pictures, so the video keeps going instead of stopping
          params.encodings[0].maxBitrate = cap;
          params.encodings[0].maxFramerate = a.weak || lean ? 15 : 30;
          params.encodings[0].scaleResolutionDownBy = smaller;
          // 2G here or there (web 1.10.18, LOW-DATA-PLAN.md E — user: "2G လည်း video call ရအောင်"): the video goes
          // on, small. The voice has the higher priority, so on a line too weak even for this the browser lowers
          // the picture first and the sound goes on. (1.10.17 stopped the video on 2G: the user didn't want that.)
          if (smallVideo() || them.remoteHeavy) {
            const { width = 640, height = 480 } = sender.track.getSettings?.() || {};
            params.encodings[0].maxBitrate = Math.min(cap, a.group ? SMALL_GROUP_BITRATE : SMALL_VIDEO_BITRATE);
            params.encodings[0].maxFramerate = 12;
            params.encodings[0].scaleResolutionDownBy = Math.max(smaller, Math.min(width, height) / SMALL_VIDEO_SIDE);
          }
          params.encodings[0].active = true;
        } else {
          params.encodings[0].priority = "high";
          params.encodings[0].networkPriority = "high";
          // data saver: a lighter voice (Opus at ~16 kbit/s still sounds clear); off: the browser's own
          if (lean) params.encodings[0].maxBitrate = LEAN_AUDIO_BITRATE;
          else delete params.encodings[0].maxBitrate;
        }
        await sender.setParameters(params);
        if (sender.track.kind === "video") await keepPictureSize(sender, smallVideo() || them.remoteHeavy);
      } catch {
        // not supported here: the browser's own adapting still works
      }
    }
  }
}

/** 2G: the small picture keeps its size — when the line can't carry it, fewer pictures a second instead of an
 *  even smaller one (in the test the browser made it 72 px high: nothing to see). Otherwise the browser's own way.
 *  (A separate step: a browser that doesn't know this setting still gets the limits above.) */
async function keepPictureSize(sender, small) {
  try {
    const params = sender.getParameters();
    const want = small ? "maintain-resolution" : "balanced";
    if (params.degradationPreference === want || (!small && !params.degradationPreference)) return;
    params.degradationPreference = want;
    await sender.setParameters(params);
  } catch {
    // not supported here
  }
}

// Data saver (web 1.10.17): video ~0.25 Mbit/s (~2 MB a minute instead of ~6), a lighter voice
const LEAN_VIDEO_BITRATE = 250000;
const LEAN_AUDIO_BITRATE = 16000;
// 2G (web 1.10.18): a small video — ~144 px high (640×480 → 192×144), ~120 kbit/s (~1 MB a minute with the voice);
// in a group call each person gets ~80 kbit/s
const SMALL_VIDEO_SIDE = 144;
const SMALL_VIDEO_BITRATE = 120000;
const SMALL_GROUP_BITRATE = 80000;

/**
 * Data saver: the voice in bigger packets (60 ms instead of 20) — with the lower bitrate above a voice call
 * takes ~20 kbit/s instead of ~50 (measured: most of a voice call's data is packet headers). It is asked for
 * in the offer / answer I send, so it sets how the OTHER phone sends to me; an answer repeats it when the
 * offer asked for it, so both ways are light. (Data saver off and not asked: the description goes unchanged.)
 */
function sdpToSend(them, pc, sdp) {
  const asked = /\r\na=ptime:60\r\n/.test(pc?.remoteDescription?.sdp || "");
  if (!sdp || !(dataSaverOn() || them.remoteLean || asked) || /\r\na=ptime:/.test(sdp)) return sdp;
  return sdp.replace(/(\r\na=rtpmap:\d+ opus\/48000\/2\r\n)/gi, "$1a=ptime:60\r\n");
}

/** What the other phone said about its line (data saver / 2G); true when that changed. */
function theirLine(them, payload) {
  const lean = payload.lean === true, heavy = payload.slow === true;
  if (lean === them.remoteLean && heavy === them.remoteHeavy) return false;
  them.remoteLean = lean;
  them.remoteHeavy = heavy;
  return true;
}

/** Data saver turned on / off, or the line went 2G <-> 4G: tell the other phone(s), and send to match. */
function onDataSaverSwitch() {
  const a = active;
  if (!a || a.ended) return;
  sendCameraState(a);
  tuneSenders(a);
  refreshStatus(a);
}

/** 2G here or on the other phone, in a call with video: the video goes small (said on screen). */
function videoSmall(a) {
  const video = a.kind === "video" || a.camOn || a.remoteCamSeen;
  if (!video) return false;
  if (smallVideo()) return true;
  return a.group ? [...a.peers.values()].some((p) => !p.closed && p.remoteHeavy) : a.remoteHeavy;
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

/** The short line once the call runs: reconnecting > they left the app > weak line > their video stopped.
 *  (With their picture on screen it is a small note above the buttons, otherwise under their name.) */
function refreshStatus(a) {
  if (active !== a || !a.startedAt) return;   // before that the steps say what happens (Calling…, Connecting…)
  if (a.group) return setStatus(videoSmall(a) ? t("videoSmall") : a.weak ? t("weakConnection") : "");   // the rest shows on each person's picture
  const connection = a.pc?.connectionState;
  setStatus(a.lostAt || connection === "disconnected" || connection === "failed" ? t("reconnecting")
    // left the app: only their picture stops (the sound goes on) — nothing to say in a voice call
    : a.remoteAway ? (a.remoteCamSeen && !a.remoteCamOff ? t("theyStepOut") : "")
    : videoSmall(a) ? t("videoSmall")
    : a.videoStalled ? t("videoPaused")
    : a.weak ? t("weakConnection")
    : a.remoteCamOff && a.remoteCamSeen ? t("theirCameraOff")
    : a.remoteCamSeen && !a.remoteCam ? t("videoPaused")
    : "");
}

/** After a network change (Wi-Fi <-> mobile data): the caller renegotiates the connection.
 *  In line with the signals (an answer arriving meanwhile is handled first); sending isn't waited
 *  for — on a bad line that can take long, and the next signals shouldn't wait behind it. */
function restartIce(a) {
  if (active !== a || a.ended || a.role !== "caller" || !a.pc) return;
  if (a.pc.connectionState === "connected") return;
  a.restarted++;
  a.lastOfferAt = Date.now();
  a.chain = a.chain.then(async () => {
    const pc = a.pc;
    if (active !== a || a.ended || !pc || pc.connectionState === "connected") return;
    pc.restartIce?.();
    const offer = await pc.createOffer({ iceRestart: true });
    await pc.setLocalDescription(offer);
    a.offerSeq++;
    sendSignal(a, "offer", { type: offer.type, sdp: sdpToSend(a, pc, offer.sdp), n: a.offerSeq });
  }).catch((error) => console.warn(error));
}

function onActiveUpdate(call) {
  const a = active;
  if (!a || call.id !== a.call.id) return;
  const before = a.call.status;
  a.call = call;
  // someone was added to this one-to-one call: it goes on as a group call (the two of us stay connected)
  if (call.is_group && !a.group) {
    becomeGroup(a);
    loadPeople(a);
  }
  if (a.group) {
    if (!isLive(call)) finish(a.startedAt ? t("callEnded") : t("callNoAnswer"));
    return;
  }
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
  if (active === a && a.group) await loadPeople(a);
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
  if (a.group) {
    // I leave the group call (it goes on for the others). Was I the last one? Then phones still
    // ringing from a notification stop and show "missed group call".
    rpc("end_call", { p_call: a.call.id, reason: "hangup" }).then((call) => {
      if (call && !isLive(call)) notifyCallEnded(a.call.id);
    }).catch(() => {});
    finish(reason === "timeout" ? t("callNoAnswer") : reason === "failed" ? t("callFailed") : t("callEnded"));
    return;
  }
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
  clearInterval(a.retryTimer);
  forgetCall();
  syncBackGuard();
  hideTalkingNotice();
  appPlugin("CallWindow")?.setInCall({ on: false, video: false }).catch(() => {});
  stopStream(a.local);
  try {
    a.pc?.close();
  } catch {
    // already closed
  }
  if (a.group) endGroupParts(a);
  if (a.channel) sb.removeChannel(a.channel);
  a.wakeLock?.release?.().catch?.(() => {});
  if (barConv) setTimeout(() => updateJoinBar(barConv), 1500);   // the call may go on without me

  const screen = $("#call-screen");
  screen.classList.remove("has-video", "paused", "ringing", "swapped");
  $("#remote-video").classList.remove("mirror");
  $("#btn-call-add").hidden = true;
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
  url = photoUrlOk(url) ? apiUrl(url) : "";   // (only a photo the app may show — PHOTO-LINK-PLAN.md)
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
  screen.classList.remove("has-video", "ringing", "group", "swapped");
  $("#remote-video").classList.remove("mirror");
  $("#call-grid").replaceChildren();
  $("#btn-call-add").hidden = true;
  $("#call-avatar").replaceChildren(callAvatar(other, "xl"));
  $("#call-name").textContent = other.name;
  $("#call-title").textContent = other.name;
  $("#call-timer").textContent = other.group ? t(kind === "video" ? "groupVideoCall" : "groupVoiceCall")
    : kind === "video" ? t("videoCall") : t("voiceCall");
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
  if (a.group) $("#call-screen").classList.add("group");
  if (a.group) $("#local-video").srcObject = null;
  else showVideos(a);
  updateButtons();
  updateLayout(a);
  rememberCall(a);
  navigator.wakeLock?.request("screen").then((lock) => (a.wakeLock = lock)).catch(() => {});
  // the Android app 2.0: Home during the call → a small picture-in-picture window (picture and sound go on)
  appPlugin("CallWindow")?.setInCall({ on: true, video: a.kind === "video" }).catch(() => {});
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
  // web 1.10.12: hung up on the early call screen — its microphone / camera close at once (the call
  // itself ends once logged in: openFromLink)
  if (early?.job === job) early.media.then(({ stream }) => stream && stopStream(stream));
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
    resumeVideos();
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
      await replaceAudio(a, track);
    }
    if (a.camOn && ended(a.local.getVideoTracks()[0])) {
      const old = a.local.getVideoTracks()[0];
      const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(a.facing) }).catch(() => null);
      const track = stream?.getVideoTracks()[0];
      if (!track) return;
      if (active !== a || !a.camOn) return track.stop();
      if (old) a.local.removeTrack(old);
      a.local.addTrack(track);
      await replaceVideo(a, track);
      showVideos(a, true);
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
  updateMini(active);
}

/**
 * Web 1.10.5 (user: "Video call ပြောရင်း back ပြန်ထွက်နေရင်လည်း ရုပ်အသေးလုပ်ပီးကြည့်နေရင်း ပြောလို့ရအောင်"):
 * while the call is minimized, the other person's picture stays small in a corner over the app — a tap
 * brings the call back. Only while their camera is on (a voice call keeps the green bar alone).
 */
function updateMini(a = active) {
  const video = $("#call-mini-video");
  const show = Boolean(minimized && a && !a.group && a.remote && $("#call-screen").classList.contains("has-video"));
  if (show && video.srcObject !== a.remote) {
    video.poster = lastFrame($("#remote-video")) || NO_POSTER;
    video.srcObject = a.remote;
    miniTries = 0;
  } else if (!show && video.srcObject) {
    video.srcObject = null;
  }
  // (they left the app: their picture stopped — dimmed, like on the call screen)
  $("#call-mini").classList.toggle("paused", show && $("#call-screen").classList.contains("paused"));
  $("#call-mini").hidden = !show;
  if (show) {
    placeMini();
    playMini();
  }
}

/**
 * Web 1.10.8 (the user's phone, 2026-12-08: after the picture-in-picture window the small video showed only a
 * grey ▶): play() can fail just as the app comes back, and a phone may pause a muted video while the app is
 * hidden — the small video is started again (a few tries), and a see-through poster (NO_POSTER) hides the
 * Android WebView's grey ▶ picture of a video that isn't playing.
 */
const NO_POSTER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
let miniTries = 0;
function playMini() {
  const video = $("#call-mini-video");
  if ($("#call-mini").hidden || !video.srcObject || !video.paused || miniTries >= 5) return;
  miniTries++;
  video.play?.().catch(() => setTimeout(playMini, 500));
}

/**
 * The picture the call screen shows now, small (a JPEG data URL) — the small video starts with it, so when the
 * other person's picture has stopped (they left the app) it still shows them, not an empty box. "" if none.
 */
function lastFrame(source) {
  if (!source?.videoWidth) return "";
  try {
    const scale = Math.min(1, 320 / Math.max(source.videoWidth, source.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(source.videoWidth * scale);
    canvas.height = Math.round(source.videoHeight * scale);
    canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.7);
  } catch {
    return "";
  }
}

/** The app is on screen again (or its picture-in-picture window opened / closed): every call video plays. */
function resumeVideos() {
  miniTries = 0;
  playMini();
  if ($("#call-screen").hidden) return;
  for (const video of [$("#remote-video"), $("#local-video")]) {
    if (video.srcObject && video.paused) video.play?.().catch(() => {});
  }
}

/**
 * The small video can be dragged anywhere (web 1.10.5, user: "back နည့်ထွက်ရင် ပေါ်နေတဲ့ video call ရုပ်ပုံကို
 * နေရာရွေ့ချင်တာ"); let go: it goes to the nearest corner (remembered). A tap: back to the call.
 */
function placeMini(animate = false) {
  const mini = $("#call-mini");
  if (mini.hidden) return;
  const saved = localStorage.getItem("miniCorner");
  const corner = PIP_CORNERS.includes(saved) ? saved : "br";
  const margin = 12;
  const top = 44 + 70;     // under the green bar and a page's top bar
  const bottom = 84;       // above the message box / the tabs
  const x = corner.endsWith("l") ? margin : innerWidth - mini.offsetWidth - margin;
  const y = corner.startsWith("t") ? top : innerHeight - mini.offsetHeight - bottom;
  mini.classList.toggle("moving", animate);
  Object.assign(mini.style, { left: `${Math.max(margin, x)}px`, top: `${Math.max(margin, y)}px`, right: "auto", bottom: "auto" });
}

function initMiniDrag() {
  const mini = $("#call-mini");
  const miniVideo = $("#call-mini-video");
  miniVideo.addEventListener("playing", () => { miniTries = 0; });
  miniVideo.addEventListener("pause", () => setTimeout(() => {   // (paused by the phone: on again when on screen)
    if (document.visibilityState === "visible") playMini();
  }, 300));
  let drag = null;
  mini.addEventListener("pointerdown", (event) => {
    const r = mini.getBoundingClientRect();
    drag = { id: event.pointerId, dx: event.clientX - r.left, dy: event.clientY - r.top, x0: event.clientX, y0: event.clientY, moved: false };
    mini.setPointerCapture?.(event.pointerId);
    mini.classList.remove("moving");
  });
  mini.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x0, event.clientY - drag.y0) < 8) return;   // (still a tap)
    drag.moved = true;
    mini.classList.add("dragging");
    const x = Math.min(Math.max(event.clientX - drag.dx, 0), innerWidth - mini.offsetWidth);
    const y = Math.min(Math.max(event.clientY - drag.dy, 0), innerHeight - mini.offsetHeight);
    Object.assign(mini.style, { left: `${x}px`, top: `${y}px`, right: "auto", bottom: "auto" });
  });
  const drop = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const { moved } = drag;
    drag = null;
    mini.classList.remove("dragging");
    if (!moved) {
      if (event.type === "pointerup") restoreCall();
      return;
    }
    const r = mini.getBoundingClientRect();
    localStorage.setItem("miniCorner", (r.top + r.height / 2 < innerHeight / 2 ? "t" : "b") + (r.left + r.width / 2 < innerWidth / 2 ? "l" : "r"));
    placeMini(true);
  };
  mini.addEventListener("pointerup", drop);
  mini.addEventListener("pointercancel", drop);
  mini.addEventListener("touchmove", (event) => event.preventDefault(), { passive: false });   // iPhone: drag, not scroll
  mini.addEventListener("click", (event) => {
    if (event.detail === 0) restoreCall();   // (Enter / Space on the keyboard)
  });
  window.addEventListener("resize", () => placeMini());
}

/**
 * The Android app 2.0 (fita-chat-android MainActivity): Home during a call made the app a small
 * picture-in-picture window — only the call in it (css html.in-pip); a minimized call shows itself there
 * and is minimized again when the app is big once more.
 */
let pipRestore = false;
function onAppPip(event) {
  const inPip = Boolean(event?.pip);
  document.documentElement.classList.toggle("in-pip", inPip);
  if (inPip && active?.swapped) {   // the small window shows the other person
    active.swapped = false;
    showVideos(active);
  }
  if (inPip && active && minimized) {
    pipRestore = true;
    restoreCall();
  } else if (!inPip && pipRestore) {
    pipRestore = false;
    if (active) minimizeCall();
  }
  if (active) resumeVideos();   // (web 1.10.8: no video left paused by the change of window)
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
  updateMini(null);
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
  const top = 66;   // at the top: under the ← / ➕👤 buttons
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
    drag = { id: event.pointerId, dx: event.clientX - r.left, dy: event.clientY - r.top, x0: event.clientX, y0: event.clientY, moved: false };
    pip.setPointerCapture?.(event.pointerId);
    pip.classList.remove("moving");
  });
  pip.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x0, event.clientY - drag.y0) < 8) return;   // (still a tap)
    drag.moved = true;
    pip.classList.add("dragging");
    const box = $("#call-screen").getBoundingClientRect();
    const x = Math.min(Math.max(event.clientX - box.left - drag.dx, 0), box.width - pip.offsetWidth);
    const y = Math.min(Math.max(event.clientY - box.top - drag.dy, 0), box.height - pip.offsetHeight);
    pip.style.left = `${x}px`;
    pip.style.top = `${y}px`;
    pip.style.right = "auto";
  });
  const drop = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const tap = !drag.moved && event.type === "pointerup";
    drag = null;
    pip.classList.remove("dragging");
    if (tap) return swapVideos();   // web 1.10.5: a tap swaps big and small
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
  if (a.group) {
    $("#local-video").hidden = true;   // my picture is in the grid
    $("#btn-call-flip").hidden = !a.camOn;
    return renderGrid(a);
  }
  const live = a.pc?.connectionState === "connected" && a.remoteCam;
  // Their picture stopped while their camera is on (they left the app for a moment, the line dropped,
  // a long stall): the last one stays, dimmed, with a small note above the buttons — no big text in
  // the middle (the user, 2026-11-30). Their photo in the middle only when their camera is off.
  const paused = !live && a.remoteCamSeen && !a.remoteCamOff;
  const screen = $("#call-screen");
  screen.classList.toggle("has-video", live || paused);
  screen.classList.toggle("paused", paused);
  $("#local-video").hidden = !a.camOn;
  $("#btn-call-flip").hidden = !a.camOn;
  if (a.swapped && !(live && a.camOn)) {   // (a picture stopped: the other person big again)
    a.swapped = false;
    showVideos(a);
  }
  placePip();
  if (minimized) updateMini(a);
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
  $("#remote-video").muted = true;
  showVideos(a);
}

/**
 * Who shows where: the other person big and my camera small — or, after a tap on the small picture,
 * the other way round (web 1.10.5, user: "ကိုယ့်ပုံအကြီး တစ်ဖက်ကလူအသေး တစ်ခါပြန်ပီး … ပြောင်းလို့ရအောင်").
 * My front camera shows as in a mirror, wherever it is.
 */
function showVideos(a, fresh = false) {
  if (active !== a || a.group) return;
  const big = $("#remote-video");
  const small = $("#local-video");
  const swap = Boolean(a.swapped && a.camOn && a.remote);
  const bigStream = swap ? a.local : a.remote;
  const smallStream = !a.camOn ? null : swap ? a.remote : a.local;
  // (fresh: my camera has a new track — set the stream again so the picture takes it)
  const put = (video, stream, mine) => {
    if (video.srcObject === stream && !(fresh && mine)) return;
    video.srcObject = stream;
    video.play?.().catch(() => {});
  };
  put(big, bigStream, swap);
  put(small, smallStream, !swap);
  const front = a.facing !== "environment";
  big.classList.toggle("mirror", swap && front);
  small.classList.toggle("back-camera", swap || !front);   // (.back-camera: not mirrored)
  $("#call-screen").classList.toggle("swapped", swap);
}

/** A tap on the small picture: big ⇄ small (only while both cameras show). */
function swapVideos() {
  const a = active;
  const screen = $("#call-screen");
  if (!a || a.group || !a.camOn || !screen.classList.contains("has-video") || screen.classList.contains("paused")) return;
  a.swapped = !a.swapped;
  showVideos(a);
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
  $("#btn-call-add").hidden = false;   // ➕👤 add people (a one-to-one call becomes a group call)
}

function toggleMic() {
  const a = active;
  if (!a) return;
  a.micOn = !a.micOn;
  a.local.getAudioTracks().forEach((track) => (track.enabled = a.micOn));
  updateButtons();
  sendCameraState(a);   // a group call shows who is muted
  if (a.group) renderGrid(a);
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
  if (!a.group && a.pc && a.remoteSet && !sender) return toast(t("cameraUnavailable"), 6000);   // other side has an old app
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
  await replaceVideo(a, track);
  a.camOn = true;
  sendCameraState(a);
  tuneSenders(a);   // voice call -> video: the video cap applies to the new picture too
  showVideos(a, true);
}

/** Turn my camera off completely (its light goes off); the other side then sees my photo. */
async function cameraOff(a) {
  a.camOn = false;
  sendCameraState(a);
  await replaceVideo(a, null);
  a.local.getVideoTracks().forEach((track) => {
    a.local.removeTrack(track);
    track.stop();
  });
  a.swapped = false;   // (no picture of mine to show big)
  showVideos(a);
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
          await replaceVideo(a, track);
          a.local.getVideoTracks().forEach((old) => a.local.removeTrack(old));
          a.local.addTrack(track);
          showVideos(a, true);
        } catch {
          // no camera at all now: the picture stops, the call goes on
        }
        return toast(mediaErrorText(error));
      }
    }
    if (active !== a || !a.camOn) return stopStream(stream);
    const newTrack = stream.getVideoTracks()[0];
    await replaceVideo(a, newTrack);
    a.local.getVideoTracks().forEach((track) => {
      a.local.removeTrack(track);
      track.stop();
    });
    a.local.addTrack(newTrack);
    a.facing = facing;
    showVideos(a, true);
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
  await replaceAudio(a, track);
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

// ---------------------------------------------------------------------
// Group calls (GROUP-PLAN.md part B)
// ---------------------------------------------------------------------
// Every pair of phones connects directly (mesh). Whoever joined later sends the offer to the ones
// who were there before, and a phone that (re)starts its part of the call offers to everyone; each
// signal says for whom it is (to_user). Should two phones still offer to each other at once, the
// offer of the one who joined later counts. A one-to-one call becomes a group call when someone is
// added: its two phones keep their connection (the "legacy" peer, whose signals have no to_user).
// Who is in the call comes from call_participants (ringing / joined / left / declined / missed):
// live updates, and read again every few seconds.
//
// The call object then also has: group, peers (user id -> peer), people (user id -> participant
// row), waiting (signals that came before their connection), tiles, legacyId, synced, aloneSince.
// A peer: { id, pc, remote, remoteSet, pendingCandidates, chain, offerer, legacy, restarted,
// restartTimer, audioSender, frames, lastFrameAt, remoteCam, remoteCamOff, remoteAway, remoteMic,
// connected, closed, audio }

const isLive = (call) => ["ringing", "accepted"].includes(call?.status) && !call?.ended_at;

/** The call screen's avatar; a group gets the small people badge. */
function callAvatar(person, size) {
  const box = avatar(person, size);
  if (person.group) {
    box.classList.add("group");
    box.append(el("span", { class: "group-badge", "aria-hidden": "true" }, icon("people")));
  }
  return box;
}

/** What a group call shows: the group (photo, name), otherwise who rang (a one-to-one call that grew). */
function groupCallPerson(conv, fallback = null) {
  if (conv && isGroup(conv)) return { ...groupPerson(conv), group: true };
  return { id: fallback?.id || null, name: fallback?.name || t("groupVideoCall"), url: fallback?.url || null, group: true };
}

const nameOf = (id) => names.get(id) || { id, name: "…", url: null };

async function learnNames(ids) {
  const missing = [...new Set(ids)].filter((id) => id && !names.has(id));
  if (!missing.length) return;
  const { data } = await sb.from("profiles").select("id, display_name, avatar_url").in("id", missing);
  for (const p of data || []) names.set(p.id, personOf(p));
}

const timerText = (a) => {
  const time = formatDuration((Date.now() - a.startedAt) / 1000);
  return a.group && a.countText ? `${time} · ${a.countText}` : time;
};

// --- ringing ---

/** A row "ringing for me" in a group call: the incoming call screen, if the call still goes on. */
async function ringForGroupCall(part) {
  const { data: call } = await sb.from("calls").select("*").eq("id", part.call_id).maybeSingle();
  if (call && isLive(call) && !active && !pending && !incoming) await showIncomingGroup(call, part);
}

async function showIncomingGroup(call, part, fromLink = false) {
  if (incoming || pending || active) return;
  // (from a notification the ringing may be over already: joining still works while the call goes on)
  if (!fromLink && part && part.status !== "ringing") return;
  incoming = { call, group: true, other: groupCallPerson(null), timeout: null };
  prefetchIce();   // ready by the time "Accept" is tapped
  let conv = getConversation(call.conversation_id);
  if (!conv) {
    await loadChats().catch(() => {});
    conv = getConversation(call.conversation_id);
  }
  const inviterId = part?.invited_by || call.caller_id;
  await learnNames([inviterId]).catch(() => {});
  if (!incoming || incoming.call.id !== call.id) return;
  const inviter = nameOf(inviterId);
  const other = groupCallPerson(conv, inviter);
  incoming.other = other;
  $("#incoming-avatar").replaceChildren(callAvatar(other, "xl"));
  $("#incoming-name").textContent = other.name;
  $("#incoming-kind").textContent = t(call.kind === "video" ? "incomingGroupVideo" : "incomingGroupVoice", { name: inviter.name });
  setBackdrop($("#incoming-bg"), other.url);
  resetZoom();
  $("#toast").hidden = true;
  $("#incoming-screen").hidden = false;
  updateIncomingWarning();
  syncBackGuard();
  startRingtone();
  incoming.timeout = setTimeout(() => {
    if (incoming?.call.id !== call.id) return;
    hideIncoming();
    rpc("decline_call", { p_call: call.id, p_missed: true }).catch(() => {});   // "missed" — joining later still works
  }, CONFIG.RING_SECONDS * 1000);
}

/** Who rings / joins / leaves in a group call (from realtime.js). */
export function handleParticipantChange(payload) {
  const row = payload.new;
  if (!row?.call_id || !row.user_id || !state.me) return;
  const a = active;
  if (a && row.call_id === a.call.id) {
    if (!a.group) becomeGroup(a);   // someone was added to our one-to-one call
    updatePerson(a, row);
    return;
  }
  if (row.user_id !== state.me.id) return;
  if (incoming && incoming.call.id === row.call_id) {
    if (row.status !== "ringing") hideIncoming();   // answered or declined on my other phone
    return;
  }
  if (row.status === "ringing" && !active && !pending && !incoming) ringForGroupCall(row);
}

// --- starting / joining ---

async function startGroupCall(conv, kind) {
  const other = groupCallPerson(conv);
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
  let floor = 0;
  try {
    call = await rpc("start_group_call", { conversation: conv.id, call_kind: kind });
    // a call was going on in the group already: join it
    if (call && (call.caller_id !== state.me.id || call.status !== "ringing")) {
      floor = await lastSignalId(call.id);
      call = await rpc("join_call", { p_call: call.id });
    }
  } catch (error) {
    stopStream(stream);
    endPreview(job);
    return toast(/full/i.test(error?.message || "") ? t("callFull") : errorText(error));
  }
  if (job.cancelled) {
    stopStream(stream);
    if (call) rpc("leave_call", { p_call: call.id }).catch(() => {});
    return;
  }
  if (!isLive(call)) {
    stopStream(stream);
    endPreview(job);
    return toast(t("callAlreadyEnded"));
  }
  endPreview(job, true);
  const mine = call.caller_id === state.me.id && call.status === "ringing";
  await beginGroupCall(call, mine ? "caller" : "callee", other, stream, ice, mine, floor);
}

/** Answer a group call that rings, or join one that goes on (the bar in the group chat). */
async function joinGroupCall(call, other) {
  const job = (pending = { cancelled: false });
  hideIncoming();
  previewCallScreen(other, call.kind, t("connecting"));
  const ice = iceServers();
  const floor = lastSignalId(call.id);   // meanwhile
  let stream;
  try {
    stream = await openMedia(call.kind);
  } catch (error) {
    endPreview(job);
    if (isPermissionError(error)) showMediaHelp();
    else toast(mediaErrorText(error), 8000);
    rpc("decline_call", { p_call: call.id }).catch(() => {});
    return;
  }
  if (job.cancelled) {
    stopStream(stream);
    rpc("decline_call", { p_call: call.id }).catch(() => {});
    return;
  }
  let joined = null;
  const signalFloor = await floor;
  try {
    joined = await rpc("join_call", { p_call: call.id });
  } catch (error) {
    stopStream(stream);
    endPreview(job);
    return toast(/full/i.test(error?.message || "") ? t("callFull") : errorText(error));
  }
  if (job.cancelled) {
    stopStream(stream);
    rpc("leave_call", { p_call: call.id }).catch(() => {});
    return;
  }
  if (!isLive(joined)) {
    stopStream(stream);
    endPreview(job);
    return toast(t("callAlreadyEnded"));
  }
  endPreview(job, true);
  await beginGroupCall(joined, "callee", other, stream, ice, false, signalFloor);
}

async function beginGroupCall(call, role, other, stream, ice, ringOut, floor = 0) {
  active = newCall(call, role, other, stream);
  const a = active;
  makeGroup(a);
  a.lastSignal = floor;   // signals up to here are from an earlier time I was in this call
  a.signalFloor = floor;
  showCallScreen();
  if (ringOut) {
    setStatus(t("calling"));
    $("#call-screen").classList.add("ringing");
    startRingback();
    notifyCall(call.id);   // everyone's phone rings, also with the app closed
  } else {
    setStatus(t("connecting"));
  }
  a.iceList = await ice;   // the relay list, for every connection of this call
  if (active !== a) return;
  if (a.iceList === STUN_ONLY) {
    fetchIce().then((late) => {
      if (!late || active !== a) return;
      a.iceList = late;
      for (const peer of a.peers.values()) {
        if (peer.closed || peer.connected) continue;
        try {
          peer.pc.setConfiguration({ ...peer.pc.getConfiguration(), iceServers: late });
        } catch {
          // keep what it has
        }
        if (peer.offerer) setTimeout(() => restartPeer(a, peer), 3000);
      }
    });
  }
  await initSpeaker(a);
  if (active !== a) return;
  subscribeSignals(a);    // (not waited for: the offers go out meanwhile, answers are also read every 2 s)
  await loadPeople(a);    // who is in the call: offers to the ones there before me
  await fetchSignals(a);  // offers sent to me already
  pollCall(a);
  updateJoinBar(barConv);
}

/**
 * The newest signal of this call I can read now. Back in a call I was in before, the answers and
 * connection details sent to me then are still there: they belong to the old connections.
 */
async function lastSignalId(callId) {
  try {
    const { data } = await sb.from("call_signals").select("id").eq("call_id", callId).order("id", { ascending: false }).limit(1);
    return data?.[0]?.id || 0;
  } catch {
    return 0;
  }
}

function makeGroup(a) {
  a.group = true;
  a.signalFloor = a.signalFloor || 0;
  a.peers = new Map();
  a.people = new Map();
  a.waiting = new Map();
  a.tiles = new Map();
  a.legacyId = null;
  a.synced = false;
  a.aloneSince = 0;
  a.speaking = null;
  a.countText = "";
  clearInterval(a.groupWatch);
  a.groupWatch = setInterval(() => watchGroup(a), 800);
}

/** Someone was added to this one-to-one call: it goes on as a group call, our connection stays. */
function becomeGroup(a) {
  if (a.group || a.ended) return;
  clearInterval(a.videoWatch);
  clearInterval(a.qualityTimer);
  a.qualityTimer = null;
  clearTimeout(a.ringTimeout);   // from now on the group's rules decide when nobody answers
  clearTimeout(a.connectTimer);
  a.connectTimer = null;
  clearTimeout(a.restartTimer);
  lineBack(a);   // from now on watchGroup keeps the connections going (retryPeer)
  const legacy = a.pc && {
    id: a.other.id, pc: a.pc, remote: a.remote, remoteSet: a.remoteSet, pendingCandidates: a.pendingCandidates,
    chain: a.chain, offerer: a.role === "caller", legacy: true, restarted: a.restarted, restartTimer: null,
    offerSeq: a.offerSeq, lastOfferAt: a.lastOfferAt, lostAt: 0, retries: 0, nudgedAt: 0,
    audioSender: a.audioSender, frames: 0, lastFrameAt: a.remoteCam ? Date.now() : 0, remoteCam: a.remoteCam,
    remoteCamOff: a.remoteCamOff, remoteAway: a.remoteAway, remoteMic: true,
    connected: a.pc.connectionState === "connected", closed: false, audio: null,
  };
  names.set(a.other.id, { id: a.other.id, name: a.other.name, url: a.other.url });
  makeGroup(a);
  a.other = { ...a.other, group: true };
  a.pc = null;
  a.remote = null;
  a.audioSender = null;
  $("#remote-audio").srcObject = null;
  $("#remote-video").srcObject = null;
  const screen = $("#call-screen");
  screen.classList.remove("has-video", "paused");
  screen.classList.add("group");
  if (legacy) {
    a.legacyId = legacy.id;
    a.peers.set(legacy.id, legacy);
    wirePeer(a, legacy);
    attachPeer(a, legacy);
  }
  updateLayout(a);
}

// --- who is in the call ---

async function loadPeople(a) {
  const { data } = await sb.from("call_participants").select("*").eq("call_id", a.call.id);
  if (active !== a || !a.group || !Array.isArray(data)) return;
  for (const row of data) mergePerson(a, row);
  await learnNames([...a.people.keys()]).catch(() => {});
  if (active === a) syncPeople(a);
}

function updatePerson(a, row) {
  mergePerson(a, row);
  syncPeople(a);
  if (!names.has(row.user_id)) learnNames([row.user_id]).then(() => active === a && syncPeople(a)).catch(() => {});
}

function mergePerson(a, row) {
  const old = a.people.get(row.user_id);
  const next = { ...(old || {}), ...row };
  // since when it rings, by this phone's clock (a phone's clock can be minutes off the server's)
  if (row.status === "ringing" && (old?.status !== "ringing" || old.invited_at !== row.invited_at)) next.ringSince = Date.now();
  a.people.set(row.user_id, next);
  // "… left" — while the call goes on (not when it ends because they were the last one)
  const goesOn = [...a.people.values()].some((p) => p.user_id !== state.me.id && p.status === "joined");
  if (old?.status === "joined" && row.status === "left" && row.user_id !== state.me.id && goesOn) {
    toast(t("leftCall", { name: nameOf(row.user_id).name }));
  }
}

const ringingFresh = (p) => p?.status === "ringing" && Date.now() - (p.ringSince || 0) < CONFIG.RING_SECONDS * 1000 + 5000;

/** Connections follow the list: offer to the ones there before me, let go of the ones who left. */
function syncPeople(a) {
  if (active !== a || a.ended || !a.group) return;
  const me = a.people.get(state.me.id);
  const first = !a.synced && me?.status === "joined";   // just (re)started: everyone gets a new offer
  if (first) a.synced = true;
  for (const [id, p] of a.people) {
    if (id === state.me.id) continue;
    const peer = a.peers.get(id);
    if (p.status === "joined") {
      if (!peer && me?.status === "joined" && (first || iJoinedLater(a, id))) offerTo(a, id);
    } else if (peer && ["left", "declined", "missed"].includes(p.status)) {
      closePeer(a, peer);
    }
  }
  const othersJoined = [...a.people.values()].some((p) => p.user_id !== state.me.id && p.status === "joined");
  if (othersJoined) {
    stopRinging();   // someone answered: no more ringback
    $("#call-screen").classList.remove("ringing");
    if (!a.startedAt && !a.connectTimer) {
      // nobody reached at all in time (a network that blocks it): say so instead of a silent screen
      a.connectTimer = setTimeout(() => {
        if (active === a && !a.startedAt) {
          toast(t("callFailedHelp"), 8000);
          endWith("failed");
        }
      }, (CONFIG.CONNECT_SECONDS + 10) * 1000);
      a.slowTimer = setTimeout(() => {
        if (active === a && !a.startedAt) setStatus(t("connectingSlow"));
      }, Math.min(12000, CONFIG.CONNECT_SECONDS * 400));
    }
  }
  updateGroupTitle(a);
  tuneSenders(a);
  renderGrid(a);
  checkAlone(a);
}

/** Did I join after them? (then my offer counts) */
function iJoinedLater(a, otherId) {
  const mine = Date.parse(a.people.get(state.me.id)?.joined_at || 0);
  const theirs = Date.parse(a.people.get(otherId)?.joined_at || 0);
  return mine > theirs || (mine === theirs && state.me.id > otherId);
}

/** Nobody to talk to any more (everyone left, nobody answered): the call ends here too. */
function checkAlone(a) {
  if (active !== a || a.ended || !a.group || !a.synced) return;
  const others = [...a.people.values()].filter((p) => p.user_id !== state.me.id);
  if (others.some((p) => p.status === "joined" || ringingFresh(p))) {
    a.aloneSince = 0;
    return;
  }
  if (!a.aloneSince) a.aloneSince = Date.now();
  else if (Date.now() - a.aloneSince > 2500) endWith(a.startedAt ? "hangup" : "timeout");
}

function groupSettled(a) {
  for (const [id, p] of a.people) {
    if (id !== state.me.id && p.status === "joined" && !a.peers.get(id)?.connected) return false;
  }
  return true;
}

function updateGroupTitle(a) {
  const joined = [...a.people.values()].filter((p) => p.status === "joined").length;
  a.countText = t("peopleInCall", { n: Math.max(1, joined) });
  const conv = getConversation(a.call.conversation_id);
  if (!(conv && isGroup(conv))) {
    // a one-to-one call that grew: the names of the others
    const others = [...a.people.values()].filter((p) => p.user_id !== state.me.id && (p.status === "joined" || ringingFresh(p)));
    const title = others.slice(0, 3).map((p) => nameOf(p.user_id).name).join(", ");
    if (title) a.other = { ...a.other, name: title };
  }
  $("#call-title").textContent = a.other.name;
  if (a.startedAt) $("#call-timer").textContent = timerText(a);
  if (minimized) $("#call-bar-name").textContent = a.other.name;
}

// --- the connections (one per person) ---

function createPeer(a, userId, offerer) {
  const pc = new RTCPeerConnection({ iceServers: a.iceList || STUN_ONLY });
  const peer = {
    id: userId, pc, remote: null, remoteSet: false, pendingCandidates: [], chain: Promise.resolve(), offerer, legacy: false,
    restarted: 0, restartTimer: null, offerSeq: 0, lastOfferAt: 0, lostAt: 0, retries: 0, nudgedAt: 0,
    audioSender: null, frames: 0, lastFrameAt: 0, remoteCam: false, remoteCamOff: false,
    remoteAway: false, remoteMic: true, connected: false, closed: false, audio: null,
  };
  a.local.getTracks().forEach((track) => {
    const sender = pc.addTrack(track, a.local);
    if (track.kind === "audio") peer.audioSender = sender;
  });
  // no camera yet: an empty video slot, so it can be turned on later (the other side gets theirs from the offer)
  if (offerer && !a.local.getVideoTracks().length) pc.addTransceiver("video", { direction: "sendrecv", streams: [a.local] });
  a.peers.set(userId, peer);
  wirePeer(a, peer);
  return peer;
}

function wirePeer(a, peer) {
  const pc = peer.pc;
  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal(a, "candidate", event.candidate.toJSON(), peer.legacy ? null : peer.id);
  };
  pc.ontrack = (event) => {
    if (!peer.remote) peer.remote = new MediaStream();
    if (!peer.remote.getTracks().includes(event.track)) peer.remote.addTrack(event.track);
    attachPeer(a, peer);
  };
  pc.onconnectionstatechange = () => onPeerState(a, peer);
}

function offerTo(a, userId) {
  const peer = createPeer(a, userId, true);
  queuePeer(a, peer, async () => {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    peer.offerSeq = 1;
    peer.lastOfferAt = Date.now();
    // fresh: a new connection (they replace any old one they still have with me)
    await sendSignal(a, "offer", { type: offer.type, sdp: sdpToSend(peer, peer.pc, offer.sdp), fresh: true, n: peer.offerSeq }, userId);
  });
}

/** Signals (and my own offers) for one connection run one after another, in order. */
function queuePeer(a, peer, job) {
  peer.chain = peer.chain.then(() => (typeof job === "function" ? job() : handlePeerSignal(a, peer, job)))
    .catch((error) => console.warn(error));
}

function onGroupSignal(a, signal) {
  // for me — or, without to_user, from the other person of the one-to-one call this was
  if (signal.to_user ? signal.to_user !== state.me.id : signal.sender_id !== a.legacyId) return;
  if (a.seen.has(signal.id) || signal.id <= a.signalFloor) return;
  a.seen.add(signal.id);
  const from = signal.sender_id;
  let peer = a.peers.get(from);
  if (signal.type === "offer") {
    if (peer && signal.payload?.fresh && !peer.legacy) {
      // we both offered at the same moment: the offer of the one who joined later counts
      if (peer.offerer && !peer.connected && peer.pc.signalingState === "have-local-offer" && iJoinedLater(a, from)) return;
      closePeer(a, peer, false);   // they (re)started their side: a new connection
      peer = null;
    }
    if (!peer) peer = createPeer(a, from, false);
    queuePeer(a, peer, signal);
    const early = a.waiting.get(from) || [];
    a.waiting.delete(from);
    early.forEach((s) => queuePeer(a, peer, s));
    renderGrid(a);
    return;
  }
  if (!peer) {
    // a connection detail that came before its offer: keep it for then
    if (signal.type === "candidate") a.waiting.set(from, [...(a.waiting.get(from) || []), signal]);
    return;
  }
  queuePeer(a, peer, signal);
}

async function handlePeerSignal(a, peer, signal) {
  if (a.ended || peer.closed) return;
  const pc = peer.pc;
  const to = peer.legacy ? null : peer.id;
  if (signal.type === "offer") {
    const { type, sdp, n } = signal.payload || {};
    peer.lastOfferAt = Date.now();
    await pc.setRemoteDescription({ type, sdp });
    peer.remoteSet = true;
    await enableVideoSlot(pc, a.local);
    await flushCandidates(pc, peer.pendingCandidates);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const answerSdp = sdpToSend(peer, pc, answer.sdp);
    sendSignal(a, "answer", n ? { type: answer.type, sdp: answerSdp, n } : { type: answer.type, sdp: answerSdp }, to);   // (not waited for)
  } else if (signal.type === "answer") {
    if (pc.signalingState !== "have-local-offer") return;
    const { type, sdp, n } = signal.payload || {};
    if (n && peer.offerSeq && n !== peer.offerSeq) return;   // the answer to an older offer of mine
    await pc.setRemoteDescription({ type, sdp });
    peer.remoteSet = true;
    await flushCandidates(pc, peer.pendingCandidates);
  } else if (signal.type === "candidate") {
    if (peer.remoteSet) await pc.addIceCandidate(signal.payload).catch(() => {});
    else peer.pendingCandidates.push(signal.payload);
  }
}

function onPeerState(a, peer) {
  if (active !== a || a.ended || peer.closed) return;
  const connection = peer.pc.connectionState;
  if (connection === "connected") {
    peer.connected = true;
    clearTimeout(peer.restartTimer);
    peer.lostAt = 0;
    peer.retries = 0;
    if (!a.startedAt) {
      a.startedAt = Date.now();
      clearTimeout(a.connectTimer);
      clearTimeout(a.slowTimer);
      stopRinging();
      $("#call-screen").classList.remove("ringing");
      setStatus("");
      a.timer = setInterval(() => {
        $("#call-timer").textContent = timerText(a);
        if (minimized) updateCallBar();
      }, 1000);
      $("#call-timer").textContent = timerText(a);
    }
    tuneSenders(a);
    rememberCall(a);
    sendCameraState(a);
  } else if (a.startedAt && (connection === "disconnected" || connection === "failed")) {
    // during the call: watchGroup keeps trying (retryPeer) until that person leaves or I hang up
    peer.connected = false;
    clearTimeout(peer.restartTimer);
    if (!peer.lostAt) peer.lostAt = Date.now();
  } else if (connection === "disconnected") {
    peer.connected = false;
    clearTimeout(peer.restartTimer);
    peer.restartTimer = setTimeout(() => restartPeer(a, peer), 4000);
  } else if (connection === "failed") {
    peer.connected = false;
    if (peer.offerer && peer.restarted < 2) restartPeer(a, peer);
  }
  renderGrid(a);
}

/** After a network change: the side that offered renegotiates that connection. */
function restartPeer(a, peer) {
  if (active !== a || a.ended || peer.closed || !peer.offerer || peer.pc.connectionState === "connected") return;
  peer.restarted++;
  peer.lastOfferAt = Date.now();
  queuePeer(a, peer, async () => {
    peer.pc.restartIce?.();
    const offer = await peer.pc.createOffer({ iceRestart: true });
    await peer.pc.setLocalDescription(offer);
    peer.offerSeq = (peer.offerSeq || 0) + 1;
    // not waited for (a bad line): the signals for this connection shouldn't wait behind it
    sendSignal(a, "offer", { type: offer.type, sdp: sdpToSend(peer, peer.pc, offer.sdp), n: peer.offerSeq }, peer.legacy ? null : peer.id);
  });
}

/** A connection of a group call that isn't (or no longer) through — the same rules as lineLost/retryLine:
 *  the side that offered tries again and again, the other side asks for that now and then. */
function retryPeer(a, peer, now = false) {
  if (active !== a || a.ended || !a.startedAt || peer.closed || peer.connected) return;
  if (!peer.lostAt) peer.lostAt = Date.now();
  const connection = peer.pc.connectionState;
  const trying = connection === "connecting" || connection === "new";
  const since = Date.now() - Math.max(peer.lostAt, peer.lastOfferAt || 0);
  if (peer.offerer) {
    const wait = trying ? 25000 : now ? 2500 : Math.min(roundCap(peer.lostAt), 4000 * ((peer.retries || 0) + 1));
    if (since < wait) return;
    peer.retries = (peer.retries || 0) + 1;
    restartPeer(a, peer);
  } else if (!trying && since > 8000 && (now || Date.now() - (peer.nudgedAt || 0) > 6000)) {
    askForOffer(a, peer.id, peer);
  }
}

function closePeer(a, peer, redraw = true) {
  peer.closed = true;
  clearTimeout(peer.restartTimer);
  try {
    peer.pc.close();
  } catch {
    // already closed
  }
  peer.audio?.remove();
  if (a.peers.get(peer.id) === peer) a.peers.delete(peer.id);
  if (redraw) {
    tuneSenders(a);
    renderGrid(a);
  }
}

/** Their sound plays from an <audio> of its own; the picture shows on their tile. */
function attachPeer(a, peer) {
  if (active !== a || !peer.remote || peer.closed) return;
  if (!peer.audio) {
    peer.audio = el("audio", { class: "peer-audio", autoplay: true });
    $("#call-screen").append(peer.audio);
  }
  if (peer.audio.srcObject !== peer.remote) {
    peer.audio.srcObject = peer.remote;
    peer.audio.play?.().catch(() => {
      document.addEventListener("pointerdown", () => peer.audio?.play().catch(() => {}), { once: true, capture: true });
    });
  }
  renderGrid(a);
}

function onPeerCamera(a, payload) {
  const peer = a.peers.get(payload.from) || (!payload.from && a.legacyId ? a.peers.get(a.legacyId) : null);
  if (!peer) return;
  peer.remoteCamOff = !payload.on;
  peer.remoteAway = Boolean(payload.away);
  if (typeof payload.mic === "boolean") peer.remoteMic = payload.mic;
  if (theirLine(peer, payload)) {
    tuneSenders(a);
    refreshStatus(a);
  }
  if ((peer.remoteCamOff || peer.remoteAway) && peer.remoteCam) peer.remoteCam = false;
  renderGrid(a);
}

/** Every 0.8 s: whose video frames arrive, who is talking (green frame), is the line weak. */
async function watchGroup(a) {
  if (active !== a || a.ended || !a.group) return;
  let changed = false, loudest = null, top = 0.03, weak = false;
  for (const peer of [...a.peers.values()]) {
    if (peer.closed) continue;
    let decoded = 0, level = 0, rtt = 0, lost = 0, received = 0;
    try {
      (await peer.pc.getStats()).forEach((s) => {
        if (s.type === "inbound-rtp" && s.kind === "video") decoded = s.framesDecoded || 0;
        if (s.type === "inbound-rtp" && s.kind === "audio") {
          level = s.audioLevel || 0;
          lost = s.packetsLost || 0;
          received = s.packetsReceived || 0;
        }
        if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") rtt = s.currentRoundTripTime || 0;
      });
    } catch {
      continue;
    }
    if (decoded > peer.frames) {
      peer.frames = decoded;
      peer.lastFrameAt = Date.now();
    }
    const since = Date.now() - peer.lastFrameAt;
    const on = !peer.remoteCamOff && !peer.remoteAway && (since < 2000 || (peer.remoteCam && since < 12000));
    if (on !== peer.remoteCam) {
      peer.remoteCam = on;
      changed = true;
    }
    if (peer.connected && level > top) {
      top = level;
      loudest = peer.id;
    }
    const newLost = lost - (peer.lost || 0), newReceived = received - (peer.received || 0);
    peer.lost = lost;
    peer.received = received;
    if (peer.connected && (rtt > 0.6 || (newLost > 0 && newLost / (newLost + Math.max(newReceived, 0)) > 0.08))) weak = true;
  }
  if (active !== a) return;
  if (loudest !== a.speaking) {
    a.speaking = loudest;
    changed = true;
  }
  if (weak !== a.weak) {
    a.weak = weak;
    refreshStatus(a);
    tuneSenders(a);
  }
  if (changed) renderGrid(a);
  // a line that dropped (or never came through) during the call: keep trying — only leaving ends it
  if (a.startedAt) for (const peer of a.peers.values()) if (!peer.closed && !peer.connected) retryPeer(a, peer);
  checkAlone(a);
}

/** Every connection of the call (one in a one-to-one call, one per person in a group call). */
function pcsOf(a) {
  if (!a.group) return a.pc ? [a.pc] : [];
  return [...a.peers.values()].filter((p) => !p.closed).map((p) => p.pc);
}

async function replaceVideo(a, track) {
  const senders = pcsOf(a)
    .map((pc) => pc.getTransceivers().find((tr) => tr.receiver.track?.kind === "video" && !tr.stopped)?.sender)
    .filter(Boolean);
  await Promise.all(senders.map((sender) => sender.replaceTrack(track).catch(() => {})));
}

async function replaceAudio(a, track) {
  const senders = a.group ? [...a.peers.values()].filter((p) => !p.closed).map((p) => p.audioSender) : [a.audioSender];
  await Promise.all(senders.filter(Boolean).map((sender) => sender.replaceTrack(track).catch(() => {})));
}

function endGroupParts(a) {
  clearInterval(a.groupWatch);
  for (const peer of a.peers.values()) {
    peer.closed = true;
    clearTimeout(peer.restartTimer);
    try {
      peer.pc.close();
    } catch {
      // already closed
    }
    peer.audio?.remove();
  }
  a.peers.clear();
  for (const tile of a.tiles.values()) tile.video.srcObject = null;
  a.tiles.clear();
  $("#call-grid").replaceChildren();
  $("#call-screen").classList.remove("group");
}

// --- the grid: me + everyone in the call (and who is still ringing) ---

function renderGrid(a) {
  if (active !== a || !a.group) return;
  const grid = $("#call-grid");
  const ids = [state.me.id];
  for (const [id, p] of a.people) {
    if (id !== state.me.id && (p.status === "joined" || a.peers.has(id) || ringingFresh(p))) ids.push(id);
  }
  for (const id of a.peers.keys()) if (!ids.includes(id)) ids.push(id);   // (before the list has come)
  for (const [id, tile] of a.tiles) {
    if (!ids.includes(id)) {
      tile.video.srcObject = null;
      tile.el.remove();
      a.tiles.delete(id);
    }
  }
  ids.forEach((id, index) => {
    let tile = a.tiles.get(id);
    if (!tile) {
      tile = makeTile();
      a.tiles.set(id, tile);
    }
    updateTile(a, id, tile);
    if (grid.children[index] !== tile.el) grid.insertBefore(tile.el, grid.children[index] || null);
  });
  grid.dataset.count = String(Math.min(ids.length, 8));
}

function makeTile() {
  const video = el("video", { autoplay: true, playsinline: true, muted: true, poster: NO_POSTER });
  video.muted = true;   // the sound plays from the person's <audio>
  const face = el("div", { class: "tile-face" });
  const note = el("span", { class: "tile-note" });
  const label = el("span", { class: "tile-name" });
  return { el: el("div", { class: "tile" }, video, face, note, label), video, face, note, label, faceKey: "" };
}

function updateTile(a, id, tile) {
  const mine = id === state.me.id;
  const peer = a.peers.get(id);
  const person = mine ? personOf(state.me) : nameOf(id);
  const key = `${person.name}|${person.url || ""}`;
  if (tile.faceKey !== key) {
    tile.face.replaceChildren(avatar(person, "lg"));
    tile.faceKey = key;
  }
  const stream = mine ? (a.camOn ? a.local : null) : peer?.remote || null;
  if (tile.video.srcObject !== stream) {
    tile.video.srcObject = stream;
    if (stream) tile.video.play?.().catch(() => {});
  }
  const ringing = !mine && !peer && ringingFresh(a.people.get(id));
  tile.el.classList.toggle("video", mine ? a.camOn : Boolean(peer?.remoteCam));
  tile.el.classList.toggle("mine", mine);
  tile.el.classList.toggle("back-camera", mine && a.facing === "environment");
  tile.el.classList.toggle("speaking", !mine && a.speaking === id);
  tile.el.classList.toggle("ringing", ringing);
  const micOff = mine ? !a.micOn : peer?.remoteMic === false;
  tile.label.replaceChildren(...[micOff ? icon("mic-off") : null, mine ? t("you") : person.name].filter(Boolean));
  tile.note.textContent = ringing ? t("ringingNow")
    : !mine && peer && !peer.connected ? t(peer.pc.connectionState === "failed" || peer.restarted ? "reconnecting" : "connecting")
    : !mine && peer?.remoteAway ? t("awayShort")
    : "";
}

// --- ➕👤 add people (a one-to-one call becomes a group call) ---

/**
 * Anyone in the call can add people (the server allows every joined person). The list: everyone I
 * chat with one-to-one, the people of all my groups, and anyone found by username (search box).
 * People already in the call (joined / ringing) — and, for a call in a group chat, the group's own
 * people (their phones rang already; they join from the bar) — show greyed out and cannot be added again.
 */
async function showAddPeople() {
  const a = active;
  if (!a || a.ended) return;
  // why someone cannot be added again ("" = can be added)
  const inCall = new Map([[state.me.id, "you"]]);
  if (a.group) {
    for (const [id, p] of a.people) {
      if (p.status === "joined") inCall.set(id, "inCallNow");
      else if (ringingFresh(p)) inCall.set(id, "ringingNow");
    }
  } else if (a.other?.id) {
    inCall.set(a.other.id, "inCallNow");
  }
  const conv = getConversation(a.call.conversation_id);
  const groupIds = new Set();
  if (conv && isGroup(conv)) {
    if (!getMembers(conv.id).length) await loadMembers(conv.id).catch(() => {});
    for (const m of getMembers(conv.id)) groupIds.add(m.user_id);
  }
  const why = (id) => inCall.get(id) || (groupIds.has(id) ? "inThisGroup" : "");

  const people = new Map();
  const keep = (p) => {
    if (p?.id && !people.has(p.id)) people.set(p.id, { id: p.id, name: p.name || "…", url: p.url || null, username: p.username || null });
  };
  for (const c of getConversations()) {
    if (!isGroup(c) && c.other_id && !c.i_blocked) keep({ ...personOf(c, "other_"), username: c.other_username });
  }
  for (const g of getConversations().filter(isGroup)) {
    if (!getMembers(g.id).length) await loadMembers(g.id).catch(() => {});
    for (const m of getMembers(g.id)) keep({ id: m.user_id, name: m.name, url: m.url, username: m.username });
  }
  if (active !== a || a.ended) return;

  const chosen = new Set();
  const listBox = el("div", { class: "add-people-list" });
  const row = (p) => {
    const reason = why(p.id);
    if (reason) {
      return el("div", { class: "row pick disabled", "aria-disabled": "true" }, avatar(p, "sm"),
        el("span", { class: "row-name" }, p.name), el("span", { class: "row-note" }, t(reason)));
    }
    const button = el("button", {
      class: chosen.has(p.id) ? "row pick on" : "row pick",
      type: "button",
      onclick: () => {
        if (chosen.has(p.id)) chosen.delete(p.id);
        else chosen.add(p.id);
        button.classList.toggle("on", chosen.has(p.id));
      },
    }, avatar(p, "sm"), el("span", { class: "row-name" }, p.name), el("span", { class: "tick" }, icon("check")));
    return button;
  };
  const render = (found = null) => {
    const shown = found || [...people.values()].filter((p) => p.id !== state.me.id);
    // who can be added first, then the ones already in (greyed), each by name
    shown.sort((x, y) => (Boolean(why(x.id)) - Boolean(why(y.id))) || (x.name || "").localeCompare(y.name || ""));
    listBox.replaceChildren(...(shown.length ? shown.map(row) : [el("p", { class: "add-people-empty" }, t(found ? "noResults" : "addPeopleNone"))]));
  };

  // search anyone by username or Chat ID (like "New chat" — web 1.9.0)
  let searchSeq = 0;
  const search = el("input", {
    class: "add-people-search", type: "search", autocomplete: "off", autocapitalize: "none", spellcheck: "false",
    placeholder: t("addPeopleSearch"), "aria-label": t("addPeopleSearch"),
    oninput: async () => {
      const seq = ++searchSeq;
      const data = await findPeople(search.value).catch(() => []);
      if (seq !== searchSeq) return;
      if (!data) return render();   // (less than 2 letters)
      const found = data.map((p) => ({ ...personOf(p), username: p.username }));
      found.forEach(keep);
      render(found.map((p) => people.get(p.id)));
    },
  });
  render();

  const ok = await confirmDialog({ title: t("addPeopleTitle"), ok: t("addPeopleCall"), extra: el("div", {}, search, listBox) });
  if (!ok || !chosen.size || active !== a || a.ended) return;
  const list = [...people.values()];
  try {
    const added = await rpc("invite_to_call", { p_call: a.call.id, p_users: [...chosen].filter((id) => !why(id)) });
    if (active !== a) return;
    if (!a.group) becomeGroup(a);   // my side: it is a group call now
    for (const p of list) if (chosen.has(p.id)) names.set(p.id, p);
    await loadPeople(a);
    if (added > 0) {
      notifyCall(a.call.id);   // their phones ring, also with the app closed
      toast(t("addPeopleRinging", { n: added }));
    } else {
      toast(t("addPeopleBusy"));
    }
  } catch (error) {
    toast(errorText(error));
  }
}

// --- "A group call is going on — Join" at the top of a group chat ---

/** Shows the bar when a group call goes on in this group (null = no group chat on screen). */
export async function updateJoinBar(conversationId) {
  barConv = conversationId || null;
  const bar = $("#group-call-bar");
  if (!bar) return;
  const conv = barConv && getConversation(barConv);
  if (!conv || !isGroup(conv)) {
    bar.hidden = true;
    return;
  }
  const { data } = await sb.from("calls").select("*").eq("conversation_id", barConv).eq("is_group", true)
    .in("status", ["ringing", "accepted"]).is("ended_at", null).order("created_at", { ascending: false }).limit(1);
  if (barConv !== conv.id) return;
  const call = data?.[0];
  bar.hidden = !call || active?.call.id === call.id;
  if (bar.hidden) return;
  bar.dataset.call = call.id;
  setIcon(bar, call.kind === "video" ? "video" : "phone");
  $("#group-call-bar-text").textContent = t(call.kind === "video" ? "groupVideoOngoing" : "groupVoiceOngoing");
}

async function joinFromBar() {
  const id = $("#group-call-bar").dataset.call;
  if (!id) return;
  if (active || pending) return toast(t("alreadyInCall"));
  const { data: call } = await sb.from("calls").select("*").eq("id", id).maybeSingle();
  if (!isLive(call)) {
    updateJoinBar(barConv);
    return toast(t("callAlreadyEnded"));
  }
  await joinGroupCall(call, groupCallPerson(getConversation(call.conversation_id)));
}
