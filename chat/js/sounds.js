// Ringtone, ringback, message and hang-up sounds, made with the Web Audio API (no sound files),
// plus vibration. Both can be switched off in Settings > Notifications.

let ctx = null;
let loop = null;   // the repeating ringtone / ringback
let bus = null;    // what the ringtone / ringback plays into: silenced at once by stopRinging()

function audio() {
  if (!ctx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    ctx = new Ctx();
  }
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}

// Browsers only allow sound after the first tap: unlock on the first touch/click.
window.addEventListener("pointerdown", () => audio(), { once: true, capture: true });

export const soundsOn = () => localStorage.getItem("sounds") !== "off";
export const vibrationOn = () => localStorage.getItem("vibrate") !== "off";

function tone(freqs, start, length, volume = 0.15, out = null) {
  const a = audio();
  if (!a) return;
  const gain = a.createGain();
  gain.connect(out || a.destination);
  const t0 = a.currentTime + start;
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.02);
  gain.gain.setValueAtTime(volume, t0 + length - 0.05);
  gain.gain.linearRampToValueAtTime(0, t0 + length);
  for (const f of freqs) {
    const osc = a.createOscillator();
    osc.type = "sine";
    osc.frequency.value = f;
    osc.connect(gain);
    osc.start(t0);
    osc.stop(t0 + length + 0.05);
  }
}

/** A struck marimba note: a quick hit that fades out naturally (the note plus a soft overtone). */
function strike(f, start, out, volume = 0.55, decay = 0.45) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + start;
  const gain = a.createGain();
  gain.connect(out);
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.005);
  gain.gain.setTargetAtTime(0, t0 + 0.005, decay / 3);
  for (const [ratio, level] of [[1, 1], [4, 0.25]]) {
    const partial = a.createGain();
    partial.gain.value = level;
    partial.connect(gain);
    const osc = a.createOscillator();
    osc.frequency.value = f * ratio;
    osc.connect(partial);
    osc.start(t0);
    osc.stop(t0 + decay * 3);
  }
}

/** A fresh output for a ringtone / ringback, through a limiter: as loud as possible without crackling. */
function newBus() {
  const a = audio();
  if (!a) return null;
  const level = a.createGain();
  const comp = a.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.knee.value = 6;
  comp.ratio.value = 12;
  comp.attack.value = 0.003;
  comp.release.value = 0.15;
  const makeup = a.createGain();
  makeup.gain.value = 1.5;
  const limiter = a.createWaveShaper();   // soft ceiling just under full scale
  const curve = new Float32Array(2049);
  for (let i = 0; i < curve.length; i++) curve[i] = (Math.tanh(1.6 * (i / 1024 - 1)) / Math.tanh(1.6)) * 0.97;
  limiter.curve = curve;
  level.connect(comp);
  comp.connect(makeup);
  makeup.connect(limiter);
  limiter.connect(a.destination);
  return level;
}

function vibrate(pattern) {
  if (vibrationOn() && navigator.vibrate) {
    try {
      navigator.vibrate(pattern);
    } catch {
      // not allowed before the first tap
    }
  }
}

export function playMessageSound() {
  if (soundsOn()) {
    tone([880], 0, 0.09, 0.08);
    tone([1320], 0.1, 0.12, 0.08);
  }
  vibrate(60);
}

/** The ringtone tune (the user's choice "1 — marimba", CALL-RING-PLAN.md): a happy up-and-down run,
 *  played twice every 2.4 s, so it keeps ringing with hardly a pause. High notes (1–2 kHz) that small
 *  phone speakers play loudly. */
export const RING_TUNE = [1046.5, 1318.5, 1568, 2093, 1568, 1318.5, 1046.5, 1568];   // C6 E6 G6 C7 G6 E6 C6 G6
export const RING_EVERY = 2400;

/** Incoming call: repeats until stopRinging(). */
export function startRingtone() {
  stopRinging();
  bus = newBus();
  const out = bus;
  const ring = () => {
    if (soundsOn() && out) {
      for (const start of [0, 1.1]) RING_TUNE.forEach((f, i) => strike(f, start + i * 0.13, out));
    }
    vibrate([400, 200, 400, 200, 400]);
  };
  ring();
  loop = setInterval(ring, RING_EVERY);
}

/** Outgoing call: the "tuu... tuu..." while it rings on the other side. */
export function startRingback() {
  stopRinging();
  bus = newBus();
  const out = bus;
  const beep = () => {
    if (soundsOn() && out) tone([425], 0, 1.0, 0.25, out);
  };
  beep();
  loop = setInterval(beep, 3000);
}

export function stopRinging() {
  clearInterval(loop);
  loop = null;
  if (bus) {
    // notes already on their way stop too (not ringing on for a second after answering)
    const old = bus;
    bus = null;
    try {
      old.gain.setTargetAtTime(0, old.context.currentTime, 0.01);   // a 50 ms fade: no click
      setTimeout(() => old.disconnect(), 200);
    } catch {
      // already gone
    }
  }
  if (navigator.vibrate) {
    try {
      navigator.vibrate(0);
    } catch {
      // ignore
    }
  }
}

export function playEndSound() {
  if (!soundsOn()) return;
  tone([480], 0, 0.15, 0.08);
  tone([360], 0.18, 0.2, 0.08);
}
