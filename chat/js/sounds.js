// Ringtones, message sounds, ringback and hang-up sounds, made with the Web Audio API (no sound
// files), plus vibration. People pick their ringtone and message sound in Settings > Notifications;
// sounds and vibration can be switched off there too.

let ctx = null;
let loop = null;      // the repeating ringtone / ringback
let bus = null;       // what the ringtone / ringback plays into: silenced at once by stopRinging()
let preview = null;   // a sound being tried out in Settings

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

// --- building blocks ---------------------------------------------------------

/** A held note (one gain for all pitches given). */
function tone(freqs, start, length, volume, out) {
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

const MARIMBA = [[1, 1], [4, 0.25]];
const BELL = [[1, 1], [2.76, 0.45], [5.4, 0.25], [8.93, 0.12]];

/** A struck note (marimba, bell …): a quick hit that fades out naturally. */
function strike(f, start, out, { volume = 0.55, decay = 0.45, partials = MARIMBA } = {}) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + start;
  const gain = a.createGain();
  gain.connect(out);
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.005);
  gain.gain.setTargetAtTime(0, t0 + 0.005, decay / 3);
  for (const [ratio, level] of partials) {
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

/** A soft held note with a little shine on top (for tunes). */
function sing(f, start, length, out, volume = 0.32) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + start;
  const gain = a.createGain();
  gain.connect(out);
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.015);
  gain.gain.setValueAtTime(volume, t0 + length - 0.04);
  gain.gain.linearRampToValueAtTime(0, t0 + length);
  for (const [type, mult, level] of [["triangle", 1, 1], ["sine", 2, 0.25]]) {
    const g = a.createGain();
    g.gain.value = level;
    g.connect(gain);
    const osc = a.createOscillator();
    osc.type = type;
    osc.frequency.value = f * mult;
    osc.connect(g);
    osc.start(t0);
    osc.stop(t0 + length + 0.02);
  }
}

/** A quick switching between two pitches: a modern phone's "trrr". */
function trill(low, high, start, length, volume, out) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + start;
  const lowpass = a.createBiquadFilter();
  lowpass.type = "lowpass";
  lowpass.frequency.value = 4000;
  lowpass.connect(out);
  const gain = a.createGain();
  gain.connect(lowpass);
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.01);
  gain.gain.setValueAtTime(volume, t0 + length - 0.02);
  gain.gain.linearRampToValueAtTime(0, t0 + length);
  const osc = a.createOscillator();
  osc.type = "square";
  for (let s = 0, i = 0; s < length; s += 0.03, i++) osc.frequency.setValueAtTime(i % 2 ? high : low, t0 + s);
  osc.connect(gain);
  osc.start(t0);
  osc.stop(t0 + length + 0.02);
}

/** A pitch that slides (a water-drop "bloop"). */
function glide(from, to, start, length, volume, out) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + start;
  const gain = a.createGain();
  gain.connect(out);
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.01);
  gain.gain.setTargetAtTime(0, t0 + length * 0.4, length / 4);
  const osc = a.createOscillator();
  osc.frequency.setValueAtTime(from, t0);
  osc.frequency.exponentialRampToValueAtTime(to, t0 + length);
  osc.connect(gain);
  osc.start(t0);
  osc.stop(t0 + length * 2);
}

/** A fresh output through a limiter: as loud as possible without crackling. */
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

/** Silences an output at once (a 50 ms fade, no click) and lets it go. */
function silence(out) {
  if (!out) return;
  try {
    out.gain.setTargetAtTime(0, out.context.currentTime, 0.01);
    setTimeout(() => out.disconnect(), 250);
  } catch {
    // already gone
  }
}

// --- the sounds people can choose ------------------------------------------

const N = { C6: 1046.5, D6: 1174.7, E6: 1318.5, F6: 1396.9, G6: 1568, A6: 1760, B6: 1975.5, C7: 2093, E7: 2637 };

/** Ringtones (Settings > Notifications > Ringtone). High notes (1–2 kHz) that small phone speakers
 *  play loudly; each rings with hardly a pause. "marimba" was the user's first choice. */
export const RINGTONES = {
  marimba: { every: 2400, play: (out) => {
    for (const start of [0, 1.1]) [N.C6, N.E6, N.G6, N.C7, N.G6, N.E6, N.C6, N.G6].forEach((f, i) => strike(f, start + i * 0.13, out));
  } },
  bells: { every: 2200, play: (out) => {
    for (const start of [0, 1.05]) [N.E7, N.B6, N.G6, N.B6].forEach((f, i) => strike(f / 2, start + i * 0.25, out, { volume: 0.4, decay: 1.2, partials: BELL }));
  } },
  modern: { every: 2000, play: (out) => {
    for (let i = 0; i < 4; i++) trill(1450, 1850, i * 0.45, 0.34, 0.45, out);
  } },
  melody: { every: 2600, play: (out) => {
    const tune = [[N.G6, 0.15], [N.E6, 0.15], [N.A6, 0.15], [N.G6, 0.3], [N.C7, 0.15], [N.B6, 0.15], [N.G6, 0.3]];
    for (const start of [0, 1.3]) {
      let s = start;
      for (const [f, d] of tune) {
        sing(f, s, d - 0.02, out);
        s += d;
      }
    }
  } },
  classic: { every: 2500, play: (out) => {
    tone([1320, 1760], 0, 0.35, 0.44, out);
    tone([1320, 1760], 0.45, 0.35, 0.44, out);
  } },
};

/** Message sounds (Settings > Notifications > Message sound). Short and clear. */
export const MESSAGE_SOUNDS = {
  chime: (out) => {
    strike(N.E6, 0, out, { volume: 0.4, decay: 0.5 });
    strike(N.A6, 0.11, out, { volume: 0.4, decay: 0.7 });
  },
  pop: (out) => {
    tone([880], 0, 0.09, 0.3, out);
    tone([1320], 0.1, 0.12, 0.3, out);
  },
  ding: (out) => strike(N.E7 / 2, 0, out, { volume: 0.45, decay: 1.1, partials: BELL }),
  bubble: (out) => {
    glide(500, 1300, 0, 0.12, 0.5, out);
    glide(700, 1700, 0.13, 0.1, 0.4, out);
  },
  soft: (out) => {
    sing(N.C6 / 2, 0, 0.12, out, 0.18);
    sing(N.E6 / 2, 0.13, 0.16, out, 0.18);
  },
  none: null,
};

export const ringtoneChoice = () => (RINGTONES[localStorage.getItem("ringtone")] ? localStorage.getItem("ringtone") : "marimba");
export const messageSoundChoice = () => (localStorage.getItem("messageSound") in MESSAGE_SOUNDS ? localStorage.getItem("messageSound") : "chime");

// --- playing -----------------------------------------------------------------

function vibrate(pattern) {
  if (vibrationOn() && navigator.vibrate) {
    try {
      navigator.vibrate(pattern);
    } catch {
      // not allowed before the first tap
    }
  }
}

/** A message arrived (chat not open, or the app in the background). */
export function playMessageSound() {
  const sound = MESSAGE_SOUNDS[messageSoundChoice()];
  if (soundsOn() && sound) {
    const out = newBus();
    if (out) {
      sound(out);
      setTimeout(() => silence(out), 2500);
    }
  }
  vibrate(60);
}

/** Incoming call: the chosen ringtone, again and again until stopRinging(). */
export function startRingtone() {
  stopRinging();
  bus = newBus();
  const out = bus;
  const ringtone = RINGTONES[ringtoneChoice()];
  const ring = () => {
    if (soundsOn() && out) ringtone.play(out);
    vibrate([400, 200, 400, 200, 400]);
  };
  ring();
  loop = setInterval(ring, ringtone.every);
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
  // notes already on their way stop too (not ringing on for a second after answering)
  silence(bus);
  bus = null;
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

// --- trying sounds out in Settings ------------------------------------------

/** Plays one round of a ringtone (or a message sound) to choose by ear; stopPreview() ends it. */
export function previewSound(kind, id) {
  stopPreview();
  const out = newBus();
  if (!out) return;
  preview = { out, timer: null };
  if (kind === "ringtone") {
    RINGTONES[id]?.play(out);
    preview.timer = setTimeout(stopPreview, RINGTONES[id]?.every || 2000);
  } else {
    MESSAGE_SOUNDS[id]?.(out);
    preview.timer = setTimeout(stopPreview, 2000);
  }
}

export function stopPreview() {
  if (!preview) return;
  clearTimeout(preview.timer);
  silence(preview.out);
  preview = null;
}
