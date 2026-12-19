// Data saver (web 1.10.17, LOW-DATA-PLAN.md): Settings › Data usage › "Data saver".
//   "auto" (the default): on when the line is as slow as 2G or the phone's own Data Saver is on
//   "on" / "off": always / never
// While it is on: calls send less (js/calls.js), photos and videos are sent smaller and the chat shows
// photo previews (js/chat.js, js/media.js). Off (Wi-Fi, 4G): everything stays as before.
// (No imports: db.js uses it too, before anything else is loaded.)

const SLOW = new Set(["slow-2g", "2g"]);

/** The line is as slow as 2G (Chrome measures it; a browser that can't tell = no). */
export function slowLine() {
  return SLOW.has(navigator.connection?.effectiveType);
}

/** "auto" | "on" | "off" */
export function dataSaverMode() {
  const value = localStorage.getItem("dataSaver");
  return value === "on" || value === "off" ? value : "auto";
}

export function setDataSaverMode(value) {
  if (value === "auto") localStorage.removeItem("dataSaver");
  else localStorage.setItem("dataSaver", value);
  listeners.forEach((fn) => fn());
}

/** Is data saving on right now? */
export function dataSaverOn() {
  const mode = dataSaverMode();
  if (mode !== "auto") return mode === "on";
  return Boolean(navigator.connection?.saveData) || slowLine();
}

/** 2G and data saving not turned off: a call's video goes on, small (web 1.10.18, LOW-DATA-PLAN.md E):
 *  a small picture (~144 px high), ~12 a second, ~120 kbit/s — and the sound comes first. */
export function smallVideo() {
  return dataSaverMode() !== "off" && slowLine();
}

const listeners = new Set();

/** fn() runs when the setting or the line changes (2G <-> 4G, Wi-Fi <-> mobile data). */
export function onDataSaverChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

navigator.connection?.addEventListener?.("change", () => listeners.forEach((fn) => fn()));
