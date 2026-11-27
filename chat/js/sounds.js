// Ringtone, ringback, message and hang-up sounds, made with the Web Audio API (no sound files),
// plus vibration. Both can be switched off in Settings > Notifications.

let ctx = null;
let loop = null;   // the repeating ringtone / ringback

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

function tone(freqs, start, length, volume = 0.15) {
  const a = audio();
  if (!a) return;
  const gain = a.createGain();
  gain.connect(a.destination);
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

/** Incoming call: repeats until stopRinging(). */
export function startRingtone() {
  stopRinging();
  const ring = () => {
    if (soundsOn()) {
      tone([660, 880], 0, 0.35, 0.12);
      tone([660, 880], 0.45, 0.35, 0.12);
    }
    vibrate([400, 200, 400]);
  };
  ring();
  loop = setInterval(ring, 2500);
}

/** Outgoing call: the "tuu... tuu..." while it rings on the other side. */
export function startRingback() {
  stopRinging();
  const beep = () => {
    if (soundsOn()) tone([425], 0, 1.0, 0.07);
  };
  beep();
  loop = setInterval(beep, 3000);
}

export function stopRinging() {
  clearInterval(loop);
  loop = null;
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
