// Render-on-demand state, per-frame hooks, one resize hub, and the app's
// lifetime (window listeners and intervals stop when it's aborted).

export const life = new AbortController();
export const { signal } = life;

let needsRender = true, frames = 0;
/** Request a redraw (anything that changes the scene outside the loop). */
export const invalidate = () => { needsRender = true; };
export const renderRequested = () => needsRender;
/** Called by the loop after each draw. */
export function rendered() { needsRender = false; frames++; }
/** Frames drawn so far, for checking that idle means no draws. */
export const frameCount = () => frames;

const hooks = [];
/** fn(t) runs every animation frame, after the camera and lighting update. */
export const onFrame = (fn) => { hooks.push(fn); };
export function runFrameHooks(t) { for (const fn of hooks) fn(t); }

const beforeDraw = [];
/** fn() runs right before every draw (the loop, capture, captureHi): for
 *  GPU buffers that are only worth writing when a frame is drawn. */
export const onBeforeDraw = (fn) => { beforeDraw.push(fn); };
export function runBeforeDraw() { for (const fn of beforeDraw) fn(); }

const resizers = [];
/** fn() runs on window resize, in registration order (the camera first). */
export function onResize(fn) {
  if (!resizers.length) addEventListener("resize", () => { for (const f of resizers) f(); }, { signal });
  resizers.push(fn);
}

/** setInterval that stops with the app. */
export function every(ms, fn) {
  const id = setInterval(fn, ms);
  signal.addEventListener("abort", () => clearInterval(id));
  return id;
}
