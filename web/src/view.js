// Camera and view state: { cx, cy (grid cells), zoom, az, el (degrees) }.
// az 0 = looking from the south, el = angle above the ground; ty is the
// orbit target's height (defaults to the terrain there). Every camera
// change emits "view".
import { OrthographicCamera, Quaternion, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { emit } from "./core/events.js";
import { onResize } from "./core/frame.js";
import { N, RES, gridI, gridJ, heightAt, toWorld } from "./core/grid.js";
import { RAD, clamp } from "./core/util.js";
import { skyDir } from "./render/lighting.js";

const VIEW_KEYS = ["cx", "cy", "zoom", "az", "el"];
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

  let version = 0;
  const changed = () => { version++; emit("view"); };

  const fixed = pickView(preset);
  const homeView = () => ({ ...defaultView(), ...fixed });

  const off = new Vector3();
  function getView() {
    off.copy(cam.position).sub(controls.target);
    return {
      cx: gridI(controls.target.x), cy: gridJ(controls.target.z), zoom: cam.zoom,
      az: Math.atan2(off.x, off.z) / RAD, el: Math.asin(clamp(off.y / off.length(), -1, 1)) / RAD, ty: controls.target.y,
    };
  }
  function setView(p) {
    const v = { ...getView(), ...p };
    toWorld(v.cx, v.cy, p.ty ?? heightAt(v.cx, v.cy), controls.target);
    skyDir(180 - v.az, clamp(v.el, 6, 89), off); // az 0 = camera south of the target
    cam.position.copy(controls.target).addScaledVector(off, N);
    cam.zoom = clamp(v.zoom, controls.minZoom, controls.maxZoom);
    cam.updateProjectionMatrix();
    controls.update();
    changed();
  }

  // Smooth camera flight (about 1 s); on long hops it zooms out on the way.
  // ease: u (0..1) -> progress (0..1); ease-in-out cubic by default.
  const easeInOut = (u) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2);
  let fly = null;
  function flyTo(p, ms = 1000, ease = easeInOut) {
    const from = getView(), to = { ...from, ...p };
    to.ty = p.ty ?? heightAt(to.cx, to.cy);
    to.az = from.az + ((((to.az - from.az) % 360) + 540) % 360) - 180;
    if (ms <= 0) { fly = null; setView(to); return; }
    const span = Math.hypot(to.cx - from.cx, to.cy - from.cy);
    const dip = Math.min(1, N / Math.max(from.zoom, to.zoom) / (span * 1.2 + 1e-6));
    fly = { from, to, dip, t0: performance.now(), ms, ease };
  }
  function stepFly(t) {
    if (!fly) return;
    const { from: a, to: b, dip } = fly;
    const u = clamp((t - fly.t0) / fly.ms, 0, 1), e = fly.ease(u);
    const mix = (x, y) => x + (y - x) * e;
    const zoom = a.zoom * (b.zoom / a.zoom) ** e * (1 - (1 - dip) * Math.sin(Math.PI * e));
    setView({ cx: mix(a.cx, b.cx), cy: mix(a.cy, b.cy), ty: mix(a.ty, b.ty), az: mix(a.az, b.az), el: mix(a.el, b.el), zoom });
    if (u >= 1) fly = null;
  }
  let held = false;
  controls.addEventListener("start", () => { fly = null; held = true; });
  controls.addEventListener("end", () => { held = false; });
  controls.addEventListener("change", changed);

  // Damping tail: screen px the camera moved this frame (pan at the target,
  // rotation and zoom at the screen edge).
  const lastT = new Vector3(), lastQ = new Quaternion();
  let lastZoom = 0;
  function settle() {
    const half = innerWidth / 2, ppu = (innerHeight * cam.zoom) / (2 * frustum);
    const px = Math.max(lastT.distanceTo(controls.target) * ppu, 2 * Math.acos(Math.min(1, Math.abs(lastQ.dot(cam.quaternion)))) * half, (Math.abs(cam.zoom - lastZoom) / cam.zoom) * half);
    lastT.copy(controls.target); lastQ.copy(cam.quaternion); lastZoom = cam.zoom;
    if (held || fly || px === 0 || px > 0.02) return;
    controls.enableDamping = false; // applies what's left and clears it
    controls.update();
    controls.enableDamping = true;
  }

  // Ground quadrilateral under the screen corners, in grid cells (minimap).
  const fwd = new Vector3(), ray = new Vector3();
  function footprint() {
    cam.updateMatrixWorld();
    fwd.set(0, 0, -1).transformDirection(cam.matrixWorld);
    return [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([x, y]) => {
      ray.set(x, y, -1).unproject(cam).addScaledVector(fwd, (controls.target.y - ray.y) / Math.min(-1e-3, fwd.y));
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
    /** Flight and damping, once per frame (may emit "view"). */
    step(t) { stepFly(t); controls.update(); settle(); },
    get version() { return version; },
    /** Screen pixels per world unit (voxel). */
    pxPerUnit: () => (innerHeight * cam.zoom) / (2 * frustum),
    /** Zoom at which one metre is p screen pixels. */
    zoomFor: (p) => (p * N * RES) / innerHeight,
  };
}
