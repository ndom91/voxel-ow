// Camera and view state: { cx, cy (grid cells), zoom, az, el (degrees) }.
// az 0 = looking from the south, el = angle above the ground; ty is the
// height of that point (defaults to the terrain there). cx, cy, ty is where
// the screen-centre line meets the terrain, so a share link (no ty) puts
// back the same picture. Every camera change emits "view".
//
// Rotation pivots on what is under the screen centre (map-style): panning
// moves along the ground, and at the start of every drag, wheel step or
// flight end the orbit target slides along the centre line onto the first
// surface it meets (roof, tree, church or ground). The camera slides with
// it, so the picture doesn't move (orthographic camera).
import { OrthographicCamera, Quaternion, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { emit } from "./core/events.js";
import { onResize } from "./core/frame.js";
import { createTouch } from "./core/touch.js";
import { N, RES, gridI, gridJ, heightAt, toWorld } from "./core/grid.js";
import { RAD, clamp } from "./core/util.js";
import { createPicker } from "./features/landmarks/pick.js";
import { skyDir } from "./render/lighting.js";

const VIEW_KEYS = ["cx", "cy", "zoom", "az", "el"];
const FOLLOW_W = 16; // follow spring rate (1/s): settles on the vehicle in about 0.25-0.3 s
const FOLLOW_ZOOM_MS = 700; // follow's zoom-in glide (opts.zoom)
const FOLLOW_PAN_PX = 16; // net pan (screen px) that ends follow mode
const UP = new Vector3(0, 1, 0);
const pickView = (o) => (o ? Object.fromEntries(VIEW_KEYS.filter((k) => Number.isFinite(+o[k]) && o[k] !== null).map((k) => [k, +o[k]])) : {});
/** "cx,cy,zoom,az,el" (share links) -> view, or {} if malformed. */
export function parseHashView(s) {
  const a = (s || "").split(",").map(Number);
  return a.length === 5 && a.every(Number.isFinite) ? Object.fromEntries(VIEW_KEYS.map((k, q) => [k, a[q]])) : {};
}

// Start/reset view: the village from the south, framed like
// #v=1841,1565,2.03,-6,40 in a 1838x1239 window. The centre scales with the
// grid (other --res builds). Narrower screens zoom out to keep that width,
// but never below minZoom: further out, the edge of the 1.6 km crop (the
// plain background) comes into view at this angle, which on a phone means
// the village shrinks to a patch in the middle.
export const HOME = { cx: 1841 / 3200, cy: 1565 / 3200, zoom: 2.03, minZoom: 1.8, aspect: 1838 / 1239, az: -6, el: 40 };
function defaultView() {
  const aspect = innerWidth / innerHeight;
  const zoom = Math.max(HOME.minZoom, HOME.zoom * Math.min(1, aspect / HOME.aspect));
  return { cx: HOME.cx * N, cy: HOME.cy * N, zoom, az: HOME.az, el: HOME.el };
}

export function createView(renderer, L, meta, preset) {
  const frustum = N / 2;
  const aspect = innerWidth / innerHeight;
  const cam = new OrthographicCamera(-frustum * aspect, frustum * aspect, frustum, -frustum, -N * 4, N * 4);
  const controls = new OrbitControls(cam, renderer.domElement);
  // Damping: a glide after a drag that eases out in about a second. Each
  // frame keeps 90% of the motion; once it's below 0.02 px a frame the rest
  // (at most 0.2 px) is applied at once instead of a long invisible tail.
  controls.enableDamping = true;
  controls.dampingFactor = 0.1;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.zoomToCursor = true;
  controls.minZoom = 0.5;
  const fitMaxZoom = () => { controls.maxZoom = Math.max(80, (160 * N * RES) / innerHeight); }; // close-ups to ~150 px per metre
  fitMaxZoom();

  // Map-style panning: the target moves on the ground plane, never up or
  // down. A vertical drag moves the ground by dy / sin(el) so it stays under
  // the cursor (capped at 3.3x near the horizon). Zoom-to-cursor then keeps
  // the target on that plane too; below 20° three.js would turn the camera
  // instead (lookAt), so under 25° the zoom step uses its screen-space
  // placement and the next anchor() puts the target back on the surface.
  controls.screenSpacePanning = false;
  const rel = new Vector3();
  const sinEl = () => { rel.copy(cam.position).sub(controls.target); return rel.y / (rel.length() || 1); };
  const panUp = controls._panUp.bind(controls);
  controls._panUp = (dist, m) => panUp(dist / Math.max(0.3, sinEl()), m);
  // Panning ends follow mode (below). The pan's net screen movement must
  // pass FOLLOW_PAN_PX first, so the jitter of a two-finger pinch (zoom)
  // doesn't count; until then the follow keeps the view.
  const pan = controls._pan.bind(controls);
  controls._pan = (dx, dy) => {
    if (follow) {
      follow.pan[0] += dx; follow.pan[1] += dy;
      if (Math.hypot(follow.pan[0], follow.pan[1]) < FOLLOW_PAN_PX) return;
      stopFollow("pan");
    }
    pan(dx, dy);
  };
  const update = controls.update.bind(controls), LOW_TILT = Math.sin(25 * RAD);
  controls.update = (dt) => {
    controls.screenSpacePanning = sinEl() < LOW_TILT;
    try { return update(dt); } finally { controls.screenSpacePanning = false; }
  };
  // Touch (core/touch.js): one finger pans, two pinch, twist or tilt.
  const touch = createTouch(controls, cam, () => Boolean(follow));

  let version = 0;
  const changed = () => { version++; emit("view"); };

  const fixed = pickView(preset);
  const homeView = () => ({ ...defaultView(), ...fixed });

  // The grid ray marcher (buildings, canopies, models). Rebuilt once the
  // models' voxels are decoded (render/mesher.js does that after start-up).
  const models = meta.models || [];
  let picker = null, pickerModels = -1;
  function surface() {
    const n = models.filter((m) => m.vol).length;
    if (!picker || n !== pickerModels) { picker = createPicker(L, models); pickerModels = n; }
    return picker;
  }
  // Slide target and camera along the centre line onto the first surface
  // it meets (from the near plane, 4N behind the target); off the grid,
  // onto the terrain height at the target.
  const dir = new Vector3(), from = new Vector3(), go = new Vector3(), o = new Vector3(), d = new Vector3();
  const lookDir = () => dir.copy(controls.target).sub(cam.position).normalize(); // the centre line, into dir
  function anchor() {
    if (follow) return; // the followed vehicle is the pivot
    lookDir();
    if (!(dir.y < -1e-3)) return;
    from.copy(controls.target).addScaledVector(dir, -4 * N);
    o.set(gridI(from.x), gridJ(from.z), from.y);
    d.set(dir.x, -dir.z, dir.y);
    const hit = surface().cast(o, d);
    const t = hit ? hit.t : (heightAt(gridI(controls.target.x), gridJ(controls.target.z)) - from.y) / dir.y;
    go.copy(from).addScaledVector(dir, t).sub(controls.target);
    controls.target.add(go);
    cam.position.add(go);
  }
  // Where the centre line meets the terrain (a few fixed-point steps; the
  // ground here is gentle).
  const ground = new Vector3();
  function groundPoint() {
    lookDir();
    ground.copy(controls.target);
    if (dir.y < -0.05) for (let k = 0; k < 4; k++) ground.addScaledVector(dir, (heightAt(gridI(ground.x), gridJ(ground.z)) - ground.y) / dir.y);
    return ground;
  }

  const off = new Vector3();
  function getView() {
    off.copy(cam.position).sub(controls.target);
    const g = groundPoint();
    return {
      cx: gridI(g.x), cy: gridJ(g.z), zoom: cam.zoom,
      az: Math.atan2(off.x, off.z) / RAD, el: Math.asin(clamp(off.y / off.length(), -1, 1)) / RAD, ty: g.y,
    };
  }
  function applyView(p) {
    const v = { ...getView(), ...p };
    toWorld(v.cx, v.cy, p.ty ?? heightAt(v.cx, v.cy), controls.target);
    skyDir(180 - v.az, clamp(v.el, 6, 89), off); // az 0 = camera south of the target
    cam.position.copy(controls.target).addScaledVector(off, N);
    cam.zoom = clamp(v.zoom, controls.minZoom, controls.maxZoom);
    cam.updateProjectionMatrix();
    controls.update();
  }
  function setView(p) {
    stopFollow("view");
    turn = null;
    applyView(p);
    anchor();
    changed();
  }

  // Smooth camera flight (about 1 s); on long hops it zooms out on the way.
  // ease: u (0..1) -> progress (0..1); ease-in-out cubic by default.
  // -> a promise of true once it lands, false if a gesture or another
  // flight cuts it short.
  const easeInOut = (u) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2);
  let fly = null;
  const stopFly = () => { fly?.done(false); fly = null; };
  function flyTo(p, ms = 1000, ease = easeInOut) {
    const from = getView(), to = { ...from, ...p };
    to.ty = p.ty ?? heightAt(to.cx, to.cy);
    to.az = from.az + ((((to.az - from.az) % 360) + 540) % 360) - 180;
    stopFly();
    turn = null;
    stopFollow("fly"); // search, minimap, reset, the clock's jumps
    if (ms <= 0) { setView(to); return Promise.resolve(true); }
    const span = Math.hypot(to.cx - from.cx, to.cy - from.cy);
    const dip = Math.min(1, N / Math.max(from.zoom, to.zoom) / (span * 1.2 + 1e-6));
    return new Promise((done) => { fly = { from, to, dip, t0: performance.now(), ms, ease, done }; });
  }
  function stepFly(t) {
    if (!fly) return;
    const { from: a, to: b, dip } = fly;
    const u = clamp((t - fly.t0) / fly.ms, 0, 1), e = fly.ease(u);
    const mix = (x, y) => x + (y - x) * e;
    const zoom = a.zoom * (b.zoom / a.zoom) ** e * (1 - (1 - dip) * Math.sin(Math.PI * e));
    applyView({ cx: mix(a.cx, b.cx), cy: mix(a.cy, b.cy), ty: mix(a.ty, b.ty), az: mix(a.az, b.az), el: mix(a.el, b.el), zoom });
    const done = u >= 1 ? fly.done : null;
    if (done) { fly = null; anchor(); }
    changed();
    done?.(true);
  }
  // Azimuth-only turn around the orbit target (the compass while
  // following: a flight would end the follow).
  let turn = null;
  function turnTo(az, ms = 600) {
    stopFly();
    const from = getView().az;
    turn = { from, by: ((((az - from) % 360) + 540) % 360) - 180, done: 0, t0: performance.now(), ms };
  }
  function stepTurn(t) {
    if (!turn) return;
    const u = clamp((t - turn.t0) / turn.ms, 0, 1), want = turn.by * easeInOut(u);
    cam.position.sub(controls.target).applyAxisAngle(UP, (want - turn.done) * RAD).add(controls.target);
    cam.lookAt(controls.target);
    turn.done = want;
    if (u >= 1) turn = null;
    changed();
  }
  let held = false;
  // Every gesture (drag, wheel step, touch) starts with the pivot on the surface.
  controls.addEventListener("start", () => { stopFly(); turn = null; held = true; anchor(); if (follow) { follow.pan = [0, 0]; follow.zoom = null; } });
  controls.addEventListener("end", () => { held = false; });
  controls.addEventListener("change", changed);

  // ---- follow mode (features/follow.js): the orbit target rides on a
  // vehicle. get() -> { x, y, z (world), heading (radians about +Y) } or
  // null (gone). The target is the vehicle plus an offset that a critically
  // damped spring (FOLLOW_W) pulls to zero: it starts as the jump from the
  // old view, so the camera glides over in about 0.25 s, and since the
  // target moves with the vehicle there's no lag at any speed (fast clocks
  // move buses 50x). Zoom, tilt and orbit stay with the user; a pan, a
  // flight or setView() end it. rotate: the view turns with the heading.
  // opts.zoom: glide cam.zoom there over FOLLOW_ZOOM_MS first (a gesture
  // cancels the glide).
  let follow = null;
  const fWant = new Vector3(), fStep = new Vector3();
  function startFollow(get, onEnd, opts = {}) {
    stopFly();
    stopFollow("replaced");
    const p = get();
    if (!p) return false;
    const zoom = opts.zoom == null ? null : { from: cam.zoom, to: clamp(opts.zoom, controls.minZoom, controls.maxZoom), t0: null };
    follow = { get, onEnd, off: new Vector3().copy(controls.target).sub(fWant.set(p.x, p.y, p.z)), vel: new Vector3(), heading: p.heading, rotate: false, pan: [0, 0], t: null, zoom };
    controls.zoomToCursor = false; // zoom on the vehicle
    return true;
  }
  function stopFollow(why) {
    if (!follow) return;
    const f = follow;
    follow = null;
    controls.zoomToCursor = true;
    if (why !== "view" && why !== "fly") { anchor(); changed(); }
    f.onEnd?.(why);
  }
  // After the frame hooks (vehicles have moved): -> true if the camera moved.
  function stepFollow(t) {
    if (!follow) return false;
    const f = follow, p = f.get();
    if (!p) { stopFollow("gone"); return false; }
    const dt = f.t == null ? 0 : Math.min(0.1, (t - f.t) / 1000);
    f.t = t;
    // Critically damped spring, exact step: x' = (x + (v + w x) dt) e, v' = (v - w (v + w x) dt) e.
    const e = Math.exp(-FOLLOW_W * dt);
    for (const k of ["x", "y", "z"]) {
      const x = f.off[k], v = f.vel[k], b = v + FOLLOW_W * x;
      f.off[k] = (x + b * dt) * e;
      f.vel[k] = (v - FOLLOW_W * b * dt) * e;
    }
    if (f.off.lengthSq() < 1e-6 && f.vel.lengthSq() < 1e-6) { f.off.set(0, 0, 0); f.vel.set(0, 0, 0); }
    fStep.set(p.x, p.y, p.z).add(f.off).sub(controls.target);
    controls.target.add(fStep);
    cam.position.add(fStep);
    let dh = p.heading - f.heading;
    dh -= Math.round(dh / (2 * Math.PI)) * 2 * Math.PI;
    f.heading = p.heading;
    if (f.rotate && dh) cam.position.sub(controls.target).applyAxisAngle(UP, dh).add(controls.target);
    const z = f.zoom;
    if (z) {
      z.t0 ??= t;
      const u = clamp((t - z.t0) / FOLLOW_ZOOM_MS, 0, 1);
      cam.zoom = z.from * (z.to / z.from) ** easeInOut(u);
      cam.updateProjectionMatrix();
      if (u >= 1) f.zoom = null;
    }
    if (!fStep.lengthSq() && !(f.rotate && dh) && !z) return false;
    cam.lookAt(controls.target);
    changed();
    return true;
  }

  // Damping tail: screen px the camera moved this frame (pan at the target,
  // rotation and zoom at the screen edge).
  const lastT = new Vector3(), lastQ = new Quaternion();
  let lastZoom = 0;
  function settle() {
    const half = innerWidth / 2, ppu = (innerHeight * cam.zoom) / (2 * frustum);
    const px = Math.max(lastT.distanceTo(controls.target) * ppu, 2 * Math.acos(Math.min(1, Math.abs(lastQ.dot(cam.quaternion)))) * half, (Math.abs(cam.zoom - lastZoom) / cam.zoom) * half);
    lastT.copy(controls.target); lastQ.copy(cam.quaternion); lastZoom = cam.zoom;
    if (held || fly || turn || px === 0 || px > 0.02) return;
    controls.enableDamping = false; // applies what's left and clears it
    controls.update();
    controls.enableDamping = true;
  }

  // Ground quadrilateral under the screen corners, in grid cells (minimap).
  const fwd = new Vector3(), ray = new Vector3();
  function footprint() {
    cam.updateMatrixWorld();
    fwd.set(0, 0, -1).transformDirection(cam.matrixWorld);
    const gy = groundPoint().y;
    return [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([x, y]) => {
      ray.set(x, y, -1).unproject(cam).addScaledVector(fwd, (gy - ray.y) / Math.min(-1e-3, fwd.y));
      return [gridI(ray.x), gridJ(ray.z)];
    });
  }

  onResize(() => {
    const a = innerWidth / innerHeight;
    Object.assign(cam, { left: -frustum * a, right: frustum * a });
    fitMaxZoom();
    cam.zoom = clamp(cam.zoom, controls.minZoom, controls.maxZoom);
    cam.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    changed();
  });

  const hashView = parseHashView(new URLSearchParams(location.hash.slice(1)).get("v"));
  setView(Object.keys(hashView).length ? hashView : homeView());

  return {
    cam, controls, homeView, getView, setView, flyTo, footprint,
    /** Turn to azimuth az (degrees) over ms, around the orbit target; keeps a follow. */
    turnTo,
    /** Follow mode: get() -> { x, y, z, heading } (world) or null; onEnd(why):
     *  "pan" | "fly" | "view" | "gone" | "stop" | "replaced". -> started? */
    follow: startFollow,
    unfollow: (why = "stop") => stopFollow(why),
    /** Turn the view with the followed vehicle's heading. */
    set followRotate(on) { if (follow) follow.rotate = Boolean(on); },
    get following() { return Boolean(follow); },
    /** A flyTo is under way. */
    get flying() { return Boolean(fly); },
    /** Once per frame after the feature hooks; true if it moved the camera. */
    stepFollow,
    /** Flight and damping, once per frame (may emit "view"). */
    step(t) { stepFly(t); stepTurn(t); touch.step(t); controls.update(); settle(); },
    get version() { return version; },
    /** Screen pixels per world unit (voxel). */
    pxPerUnit: () => (innerHeight * cam.zoom) / (2 * frustum),
    /** Zoom at which one metre is p screen pixels. */
    zoomFor: (p) => (p * N * RES) / innerHeight,
  };
}
