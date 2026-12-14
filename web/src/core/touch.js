// Touch controls, the scheme map apps use (Apple Maps): one finger pans;
// two fingers pinch (zoom around their midpoint, which pans along), twist
// (turn around the midpoint's ground point) or drag up and down together
// (tilt). Double-tap zooms in around the tap, a two-finger tap zooms out,
// double-tap-hold-and-drag zooms with one finger (down = in).
//
// OrbitControls never sees a touch pointer: its pointerdown and
// pointercancel listeners are swapped for ones that pass mouse and pen on
// and keep touch here. Everything is applied through the same internals
// OrbitControls uses (_pan, _dollyOut + _updateZoomParameters, _rotateLeft,
// _rotateUp), so damping, zoom limits, maxPolarAngle, zoom-to-cursor and
// view.js's overrides (ground panning, follow ending on a pan) all apply.
//
// Gesture lock: two fingers move nothing until one gesture passes its
// threshold (the first one wins); it stays locked until a finger lifts.
// The remaining finger then pans.
import { Vector3 } from "three";
import { on } from "./events.js";
import { RAD, clamp } from "./util.js";

const PINCH_PX = 12, PINCH_FRAC = 0.08; // distance change (either unlocks zoom + midpoint pan)
const TWIST_DEG = 10; // angle change (unlocks rotate)
const TILT_PX = 10; // both fingers this far, the same way, mostly vertical (unlocks tilt)
const TILT_SAME_DEG = 30; // their movement vectors within this of each other
const TILT_VERT_DEG = 45; // and each within this of vertical
const TILT_FRAC = 0.08; // while the distance changes less than this
const TAP_PX = 12, TAP_MS = 300; // a tap: less movement, shorter press (as clicks.js)
const DOUBLE_MS = 300, DOUBLE_PX = 40; // second tap's press after the first tap's release
const STEP = 2, STEP_MS = 250; // double-tap / two-finger-tap zoom factor and its glide
const DRAG_ZOOM_PX = 150; // double-tap-drag: px per 2x
const UP = new Vector3(0, 1, 0);
const wrap = (a) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/** following() -> true while the view follows a vehicle (no pivot pans then).
 *  -> { step(t) } (once per frame, before controls.update()). */
export function createTouch(controls, cam, following) {
  const el = controls.domElement;
  const pts = new Map(); // pointerId -> { x, y, x0, y0, px, py, t0, far }
  let mode = null; // "pan" | "dragzoom" | "two" (not locked yet) | "pinch" | "twist" | "tilt" | "idle"
  let two = null; // { d0, a0, d, a, mx, my, t0 } for the two-finger gesture
  let lastTap = null; // { x, y, t } of a one-finger tap that hit nothing
  let glide = null; // { x, y, total, done, t0 } a zoom step
  // clicks.js reports each map click it handles (before our pointerup runs).
  let click = null;
  on("maptap", (c) => { click = c; });
  const hitBy = (e) => Boolean(click && click.event === e && click.hit);

  const send = (type) => controls.dispatchEvent({ type });
  const pair = () => [...pts.values()].slice(0, 2);
  function measure() {
    const [p, q] = pair();
    return { d: Math.hypot(q.x - p.x, q.y - p.y), a: Math.atan2(q.y - p.y, q.x - p.x), mx: (p.x + q.x) / 2, my: (p.y + q.y) / 2 };
  }
  // Ground point (on the target's height) under client pixel (x, y).
  const o = new Vector3(), fwd = new Vector3(), off = new Vector3(), turned = new Vector3();
  function groundAt(x, y) {
    const r = el.getBoundingClientRect();
    cam.updateMatrixWorld();
    o.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1, -1).unproject(cam);
    fwd.set(0, 0, -1).transformDirection(cam.matrixWorld);
    return fwd.y < -1e-3 ? o.addScaledVector(fwd, (controls.target.y - o.y) / fwd.y) : null;
  }
  function zoomBy(f, x, y) {
    controls._updateZoomParameters(x, y); // no-op while following: zooms on the vehicle
    controls._dollyOut(f);
  }

  function lock(m) {
    if (Math.abs(m.d - two.d0) > PINCH_PX || Math.abs(m.d / two.d0 - 1) > PINCH_FRAC) return "pinch";
    if (Math.abs(wrap(m.a - two.a0)) > TWIST_DEG * RAD) return "twist";
    const [p, q] = pair(), v = [[p.x - p.x0, p.y - p.y0], [q.x - q.x0, q.y - q.y0]];
    const len = v.map(([x, y]) => Math.hypot(x, y));
    if (len[0] <= TILT_PX || len[1] <= TILT_PX || Math.sign(v[0][1]) !== Math.sign(v[1][1])) return null;
    const vertical = v.every(([x, y]) => Math.abs(x) < Math.abs(y) * Math.tan(TILT_VERT_DEG * RAD));
    const same = (v[0][0] * v[1][0] + v[0][1] * v[1][1]) / (len[0] * len[1]) > Math.cos(TILT_SAME_DEG * RAD);
    return vertical && same && Math.abs(m.d / two.d0 - 1) < TILT_FRAC ? "tilt" : null;
  }

  function down(e) {
    if (!controls.enabled || pts.size >= 2) return;
    try { el.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ }
    const now = performance.now();
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, px: e.clientX, py: e.clientY, t0: now, far: false });
    glide = null;
    if (pts.size === 1) {
      const dbl = lastTap && now - lastTap.t < DOUBLE_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DOUBLE_PX;
      mode = dbl ? "dragzoom" : "pan";
      if (!dbl) lastTap = null;
    } else {
      lastTap = null;
      const m = measure();
      for (const p of pts.values()) Object.assign(p, { x0: p.x, y0: p.y, far: false });
      two = { d0: m.d || 1, a0: m.a, ...m, t0: now };
      mode = "two";
    }
    send("start"); // view.js: stop flights, pivot on the surface under the centre
  }

  function move(e) {
    const p = pts.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    if (Math.hypot(p.x - p.x0, p.y - p.y0) > TAP_PX) p.far = true;
    if (mode === "pan") controls._pan(p.x - p.px, p.y - p.py);
    else if (mode === "dragzoom") zoomBy(2 ** ((p.y - p.py) / DRAG_ZOOM_PX), p.x0, p.y0);
    else if (pts.size === 2 && two) {
      const m = measure();
      if (mode === "two") {
        const locked = lock(m);
        if (locked) { mode = locked; Object.assign(two, m); } // move from here on: no jump
      } else {
        if (mode === "pinch") {
          zoomBy(m.d / two.d, m.mx, m.my);
          if (!following()) controls._pan(m.mx - two.mx, m.my - two.my);
        } else if (mode === "twist") {
          // Content turns with the fingers: az grows as they turn clockwise
          // on screen; target and camera turn round the midpoint's ground point.
          const b = wrap(m.a - two.a);
          controls._rotateLeft(-b);
          const g = !following() && groundAt(m.mx, m.my);
          if (g) {
            off.copy(controls.target).sub(g);
            controls._panOffset.add(turned.copy(off).applyAxisAngle(UP, b).sub(off));
          }
        } else if (mode === "tilt") controls._rotateUp((2 * Math.PI * (m.my - two.my)) / el.clientHeight);
        Object.assign(two, m);
      }
    }
    p.px = p.x; p.py = p.y;
    controls.update();
  }

  function up(e) {
    const p = pts.get(e.pointerId);
    if (!p) return;
    pts.delete(e.pointerId);
    const now = performance.now(), still = e.type !== "pointercancel" && !p.far;
    if (pts.size === 1) {
      // Two -> one finger: a quick still two-finger tap zooms out (and the
      // other finger is done); otherwise the remaining finger pans.
      const q = [...pts.values()][0];
      const tapTwo = mode === "two" && still && !q.far && now - two.t0 < TAP_MS;
      if (tapTwo) glideZoom(1 / STEP, two.mx, two.my);
      mode = (tapTwo || mode === "idle") ? "idle" : "pan";
      q.px = q.x; q.py = q.y;
      two = null;
      return;
    }
    if (pts.size) return;
    const tap = still && now - p.t0 < TAP_MS;
    if (mode === "pan") lastTap = tap && !hitBy(e) ? { x: e.clientX, y: e.clientY, t: now } : null;
    else if (mode === "dragzoom") {
      if (tap && !hitBy(e)) glideZoom(STEP, p.x0, p.y0);
      lastTap = null;
    }
    mode = null;
    two = null;
    send("end");
  }

  // A zoom step that glides over STEP_MS (ease-out), around client (x, y).
  function glideZoom(f, x, y) { glide = { x, y, total: Math.log(f), done: 0, t0: performance.now() }; }
  function step(t) {
    if (!glide) return;
    const u = clamp((t - glide.t0) / STEP_MS, 0, 1), want = glide.total * (1 - (1 - u) ** 3);
    zoomBy(Math.exp(want - glide.done), glide.x, glide.y);
    glide.done = want;
    if (u >= 1) glide = null;
  }

  // Swap OrbitControls' own listeners for ones that keep touch here.
  const orbit = { pointerdown: controls._onPointerDown, pointercancel: controls._onPointerUp };
  const mine = { pointerdown: down, pointercancel: up };
  for (const type of ["pointerdown", "pointercancel"]) {
    el.removeEventListener(type, orbit[type]);
    el.addEventListener(type, (e) => (e.pointerType === "touch" ? mine[type](e) : orbit[type](e)));
  }
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  return { step };
}
