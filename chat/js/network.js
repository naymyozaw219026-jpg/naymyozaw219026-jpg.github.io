// The "No internet" bar at the top of the screen, and a signal when the connection comes back
// (messages that could not be sent are then sent again by themselves — see chat.js).
import { $ } from "./ui.js";

const listeners = new Set();

/** fn() runs whenever the phone is back online. */
export function onBackOnline(fn) {
  listeners.add(fn);
}

export function initNetwork() {
  const bar = $("#offline-bar");
  const update = () => {
    bar.hidden = navigator.onLine;
    document.documentElement.classList.toggle("is-offline", !navigator.onLine);
  };
  window.addEventListener("offline", update);
  window.addEventListener("online", () => {
    update();
    listeners.forEach((fn) => fn());
  });
  update();
}
