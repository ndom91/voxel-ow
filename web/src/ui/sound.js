// Key click sounds (button-sounds by Josh W. Comeau, MIT). The hi75 samples
// are served from web/public/sounds/, never the package's CDN. Our own
// press/release wiring instead of the library's wireUp(), so the mute
// setting applies at once.
//   hi75-medium  toolbar keys, settings keypad keys
//   hi75-soft    small keys inside panels (step, tempo, radio, jump, close)
//   hi75-knob    the floodlights cycle
//   hi75-space   opening and closing the Dorfuhr and the settings
import { load, press, release, setPath } from "button-sounds";
import { signal } from "../core/frame.js";

setPath("/sounds/");

const NAMES = ["hi75-medium", "hi75-soft", "hi75-knob", "hi75-space"];
// Volume 0.35, pitch varied ±4 % per sample.
const opts = () => ({ volume: 0.35, playbackRate: 0.96 + Math.random() * 0.08 });
let muted = false, loaded = false;
let neonBulb;

// The samples load on the first interaction, not at page load.
function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  for (const n of NAMES) load(n);
  neonBulb = new Audio("/sounds/neon-bulb.mp3");
  neonBulb.volume = 0.35;
}
addEventListener("pointerdown", ensureLoaded, { capture: true, once: true, signal });
addEventListener("keydown", ensureLoaded, { capture: true, once: true, signal });

export function setMuted(m) {
  muted = Boolean(m);
  if (muted) neonBulb?.pause();
}

export function playFloodlightsOn() {
  if (muted) return;
  ensureLoaded();
  neonBulb.currentTime = 0;
  neonBulb.play().catch(() => {}); // Playback may be blocked by the browser.
}

/** Press and release, for keyboard shortcuts and keyboard clicks. */
export function tap(name) {
  if (muted) return;
  ensureLoaded();
  press(name, opts());
  setTimeout(() => { if (!muted) release(name, opts()); }, 70);
}

/** Sound on el: press on pointerdown, release on the next pointerup
 *  anywhere; keyboard clicks (Enter/Space) tap. name may be a function
 *  (picked at press time). */
export function wire(el, name) {
  const pick = () => (typeof name === "function" ? name() : name);
  el.addEventListener("pointerdown", (e) => {
    if (muted || e.button > 0 || el.disabled) return;
    const n = pick();
    if (!n) return;
    press(n, opts());
    addEventListener("pointerup", () => { if (!muted) release(n, opts()); }, { once: true });
  });
  el.addEventListener("click", (e) => { if (e.detail === 0) { const n = pick(); if (n) tap(n); } });
}
