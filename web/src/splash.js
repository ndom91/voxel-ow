// Splash reveal. The splash itself (sky, clouds, progress, errors) is static
// markup plus the boot script in index.html, so it shows before any module
// runs. Once the first frame is on screen, "ow:ready" tells the boot script
// to part the clouds while the camera dives from a high, steep, rotated view
// down to the start view (about 2.8 s, easing out). A shared #v= link or a
// preset camera parts them faster, without the dive; reduced motion only
// fades.
import { frameCount, invalidate, onFrame } from "./core/frame.js";
import { parseHashView } from "./view.js";

const DIVE_MS = 2800, DIVE_DELAY = 300; // the dive starts with the part (index.html)
const easeOutSine = (u) => Math.sin((u * Math.PI) / 2);

export function revealSplash(nav, preset) {
  const shared = Object.keys(parseHashView(new URLSearchParams(location.hash.slice(1)).get("v"))).length > 0;
  let mode = "dive";
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) mode = "reduce";
  else if (shared || preset?.cx != null) mode = "fast";
  const start = nav.getView();
  if (mode === "dive") nav.setView({ ...start, zoom: start.zoom * 0.45, az: start.az - 75, el: 85 });
  invalidate();
  const f0 = frameCount();
  let done = false;
  onFrame(() => {
    if (done || frameCount() <= f0) return; // wait until that view has been drawn
    done = true;
    dispatchEvent(new CustomEvent("ow:ready", { detail: { mode } }));
    if (mode !== "dive") return;
    const high = nav.getView();
    setTimeout(() => {
      // Not if the camera was moved meanwhile (the clouds let clicks through).
      const v = nav.getView();
      if (Math.abs(v.zoom - high.zoom) > 1e-6 || Math.abs(v.az - high.az) > 1e-3 || Math.abs(v.cx - high.cx) > 1e-3) return;
      nav.flyTo(start, DIVE_MS, easeOutSine);
    }, DIVE_DELAY);
  });
}
