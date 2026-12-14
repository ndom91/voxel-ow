// Camera and view state: { cx, cy (grid cells), zoom, az, el (degrees) }.
// az 0 = looking from the south, el = angle above the ground; ty is the
// orbit target's height (defaults to the terrain there). Every camera
// change emits "view".
import { OrthographicCamera, Quaternion, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { emit } from "./core/events.js";
import { onResize } from "./core/frame.js";
import { N, RES, U, gridI, gridJ, heightAt, toWorld, wx, wz } from "./core/grid.js";
import { RAD, clamp } from "./core/util.js";
import { skyDir } from "./render/lighting.js";

const VIEW_KEYS = ["cx", "cy", "zoom", "az", "el"];
const pickView = (o) => (o ? Object.fromEntries(VIEW_KEYS.filter((k) => Number.isFinite(+o[k]) && o[k] !== null).map((k) => [k, +o[k]])) : {});
/** "cx,cy,zoom,az,el" (share links) -> view, or {} if malformed. */
export function parseHashView(s) {
  const a = (s || "").split(",").map(Number);
  return a.length === 5 && a.every(Number.isFinite) ? Object.fromEntries(VIEW_KEYS.map((k, q) => [k, a[q]])) : {};
}

// Start/reset view: the built-up village plus the Sportplatz filling the
// viewport edge to edge at az 35°, el 38°, for the current aspect ratio.
// The village = the largest connected patch of 20 m blocks that are at
// least 6% building (so outlying farms and mills don't count); the view is
// fitted in screen space to the 1st-99th percentile of its building cells.
function villageFitter(L, pitch) {
  const B = Math.max(8, Math.round(20 * U)), NB = Math.ceil(N / B);
  const cnt = new Uint32Array(NB * NB);
  for (let j = 0; j < N; j += 2) for (let i = 0; i < N; i += 2) {
    const k = j * N + i;
    if (L.top[k] > L.terr[k]) cnt[Math.floor(j / B) * NB + Math.floor(i / B)]++;
  }
  const dense = (q) => cnt[q] >= 0.06 * (B / 2) ** 2;
  const comp = new Int32Array(NB * NB).fill(-1), weight = [];
  for (let q0 = 0; q0 < NB * NB; q0++) {
    if (!dense(q0) || comp[q0] >= 0) continue;
    const id = weight.length, stack = [q0];
    let w = 0;
    comp[q0] = id;
    while (stack.length) {
      const q = stack.pop(), qi = q % NB, qj = (q - qi) / NB;
      w += cnt[q];
      // 2-block reach, so a street or a garden row doesn't split the village.
      for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) {
        const ni = qi + di, nj = qj + dj, nq = nj * NB + ni;
        if (ni >= 0 && nj >= 0 && ni < NB && nj < NB && comp[nq] < 0 && dense(nq)) { comp[nq] = id; stack.push(nq); }
      }
    }
    weight.push(w);
  }
  const village = weight.indexOf(Math.max(...weight, 0));
  const bx = [], bz = [], by = [];
  for (let j = 0; j < N; j += 3) for (let i = 0; i < N; i += 3) {
    const k = j * N + i;
    if (L.top[k] > L.terr[k] && comp[Math.floor(j / B) * NB + Math.floor(i / B)] === village) { bx.push(wx(i)); bz.push(wz(j)); by.push(L.terr[k]); }
  }
  if (pitch) {
    const { x, y, L: pl, W: pw, angle } = pitch, ca = Math.cos(angle), sa = Math.sin(angle);
    for (const [u, w] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const i = x + (u * pl * ca - w * pw * sa) / 2, j = y + (u * pl * sa + w * pw * ca) / 2;
      bx.push(wx(i)); bz.push(wz(j)); by.push(pitch.z);
    }
  }
  const pct = (a, q) => a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))];
  return function villageView(az = 35, el = 38) {
    if (bx.length < 50) return { cx: N / 2, cy: N / 2, zoom: 1.25, az, el };
    const ca = Math.cos(az * RAD), sa = Math.sin(az * RAD), se = Math.sin(el * RAD), ce = Math.cos(el * RAD);
    const sx = new Float32Array(bx.length), sy = new Float32Array(bx.length);
    for (let q = 0; q < bx.length; q++) {
      sx[q] = bx[q] * ca - bz[q] * sa;
      sy[q] = -(bx[q] * sa + bz[q] * ca) * se + by[q] * ce;
    }
    const h0 = pct(Float32Array.from(by).sort(), 0.5);
    let x0, x1, y0, y1;
    // Percentiles of the buildings, then make sure the pitch corners are in.
    const n = bx.length - (pitch ? 4 : 0);
    { const a = sx.slice(0, n).sort(), b = sy.slice(0, n).sort(); x0 = pct(a, 0.01); x1 = pct(a, 0.99); y0 = pct(b, 0.01); y1 = pct(b, 0.99); }
    for (let q = n; q < bx.length; q++) { x0 = Math.min(x0, sx[q]); x1 = Math.max(x1, sx[q]); y0 = Math.min(y0, sy[q]); y1 = Math.max(y1, sy[q]); }
    const aspect = innerWidth / innerHeight;
    const zoom = 1.06 * Math.min((N * aspect) / (x1 - x0), N / (y1 - y0)); // trims the outermost gardens
    const scx = (x0 + x1) / 2, qq = -((y0 + y1) / 2 - h0 * ce) / se;
    const X = scx * ca + qq * sa, Z = -scx * sa + qq * ca;
    return { cx: gridI(X), cy: gridJ(Z), zoom, az, el, ty: h0 };
  };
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

  const villageView = villageFitter(L, meta.pitch);
  const fixed = pickView(preset);
  function homeView() {
    const v = { ...villageView(fixed.az, fixed.el), ...fixed };
    if ("cx" in fixed || "cy" in fixed) delete v.ty; // preset centre: orbit the terrain there
    return v;
  }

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
  let fly = null;
  function flyTo(p, ms = 1000) {
    const from = getView(), to = { ...from, ...p };
    to.ty = p.ty ?? heightAt(to.cx, to.cy);
    to.az = from.az + ((((to.az - from.az) % 360) + 540) % 360) - 180;
    if (ms <= 0) { fly = null; setView(to); return; }
    const span = Math.hypot(to.cx - from.cx, to.cy - from.cy);
    const dip = Math.min(1, N / Math.max(from.zoom, to.zoom) / (span * 1.2 + 1e-6));
    fly = { from, to, dip, t0: performance.now(), ms };
  }
  function stepFly(t) {
    if (!fly) return;
    const { from: a, to: b, dip } = fly;
    const u = clamp((t - fly.t0) / fly.ms, 0, 1), e = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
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
