// The app fills exactly the part of the screen the phone shows (Android).
//
// Inside the installed Android app, Chrome's 100dvh was sometimes about 56px taller than the
// screen (it still counts an address bar that isn't there). The message box and the call buttons
// then slid under the phone's button bar, and the page itself could scroll so the top bar went
// out of sight (test call Korea <-> Myanmar, 2026-11-29). So the visible height is measured and
// kept up to date here, and the page itself never scrolls (only the lists inside it do).
// iPhones keep their own way (100dvh): they are not affected and work differently with the keyboard.

const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** Measures again (also called when a call screen opens). */
export function measureViewport() {
  if (IOS) return;
  const root = document.documentElement;
  const vv = window.visualViewport;
  const zoomed = vv && Math.abs(vv.scale - 1) > 0.01;
  // zoomed in somehow: the visible part is smaller than the app — keep the last height
  if (!(zoomed && root.classList.contains("fit-height"))) {
    const height = vv && !zoomed ? vv.height : window.innerHeight;
    if (height > 200) {
      root.style.setProperty("--app-h", `${Math.round(height)}px`);
      root.classList.add("fit-height");
    }
  }
  if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
}

export function initViewport() {
  // iPhones ignore maximum-scale=1: their own two-finger page zoom is stopped here (photos still
  // zoom in the viewer, which handles the fingers itself)
  document.addEventListener("gesturestart", (event) => event.preventDefault(), { passive: false });
  if (IOS) return;
  measureViewport();
  window.addEventListener("resize", measureViewport);
  window.visualViewport?.addEventListener("resize", measureViewport);
  window.addEventListener("orientationchange", () => setTimeout(measureViewport, 300));
  window.addEventListener("pageshow", measureViewport);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") setTimeout(measureViewport, 100);
  });
  // a focused text box must not scroll the whole page (that hid the top bar)
  window.addEventListener("scroll", () => {
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
  }, { passive: true });
}
