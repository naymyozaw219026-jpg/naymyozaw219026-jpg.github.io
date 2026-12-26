// Who is online right now (green dot), and "last seen" times.
// Everyone with the app open (and "Show when I'm online" on) is listed in one Realtime presence channel.
import { sb, state, rpc } from "./db.js";

const online = new Set();
const listeners = new Set();
let channel = null;
let heartbeat = null;
let tracked = false;

export function isOnline(userId) {
  return online.has(userId);
}

export function onPresence(fn) {
  listeners.add(fn);
}

export function startPresence() {
  stopPresence();
  // private (web 1.12.1, REALTIME-PLAN.md): only people logged in — schema.sql section 26 decides who may join
  channel = sb.channel("presence-online", { config: { presence: { key: state.me.id }, private: true } });
  channel
    .on("presence", { event: "sync" }, () => {
      online.clear();
      for (const key of Object.keys(channel.presenceState())) if (key !== state.me.id) online.add(key);
      listeners.forEach((fn) => fn());
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") updateTracking();
    });
  document.addEventListener("visibilitychange", updateTracking);
  heartbeat = setInterval(() => {
    if (document.visibilityState === "visible") touchLastSeen();
  }, 60000);
  touchLastSeen();
}

export function stopPresence() {
  clearInterval(heartbeat);
  document.removeEventListener("visibilitychange", updateTracking);
  if (channel) sb.removeChannel(channel);
  channel = null;
  tracked = false;
  online.clear();
}

/** Call after "Show when I'm online" changes. */
export function refreshPresence() {
  updateTracking();
}

function touchLastSeen() {
  if (state.me?.show_online) rpc("touch_last_seen").catch(() => {});
}

// Online = the app is open on screen. Hidden (other app, screen off) = offline, with "last seen" now.
async function updateTracking() {
  if (!channel) return;
  const want = Boolean(state.me?.show_online) && document.visibilityState === "visible";
  try {
    if (want && !tracked) {
      tracked = true;
      await channel.track({ since: Date.now() });
    } else if (!want && tracked) {
      tracked = false;
      await channel.untrack();
      touchLastSeen();
    }
  } catch {
    tracked = !want ? tracked : false;
  }
}
