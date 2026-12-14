// Sun light, sky colour, hemisphere light and the time-of-day uniforms of
// the voxel material, all from the clock (plus cloud cover on live time).
// By day the sun drives the lights; through civil twilight and night they
// become the graded day look (GRADE: warm dusk, deep-blue night), with lit
// windows and lamp heads exempt. The directional light's shadow camera is
// fitted to the on-screen ground.
// Rendering is on demand: update() reports whether the lighting moved by more
// than a small step, and the (manually updated) shadow map gets a new pass
// only when its fitted bounds or the sun direction change. Only the sun casts
// shadows. Crossing into or out of night emits "night". The shadow pass may
// draw other casters than the main pass (coarser LOD chunks when zoomed
// out): set lighting.shadowCasters = (on) => swap them in / out.
// Fog (lighting.fog = 0..1, from the weather): distance fog in the colour of
// the horizon, which the sky turns to as well (see material.js for the
// shader side). It thickens with view depth beyond the ground at the bottom
// of the screen, so the foreground stays clear and the far fields fade.
// Snow cover (lighting.snow = 0..1, features/snow.js): more bounce from the
// ground and sky, a little less key light, so the scene reads brighter and
// flatter, like real snow light.
import { Color, DirectionalLight, Fog, HemisphereLight, Matrix4, SRGBColorSpace, Vector3 } from "three";
import { villageHour } from "../core/clock.js";
import { emit } from "../core/events.js";
import { N, U } from "../core/grid.js";
import { RAD, clamp, smooth } from "../core/util.js";

export const LAT = 50.3, LON = 8.75;

// Low-precision solar position (~0.01°, plenty for lighting). Elevation and
// azimuth (clockwise from north), degrees.
function sunPosition(ms) {
  const d = ms / 86400e3 - 10957.5; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * RAD;
  const lam = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const eps = (23.439 - 3.6e-7 * d) * RAD;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const H = (280.46061837 + 360.98564736629 * d + LON) * RAD - ra; // local hour angle
  const lat = LAT * RAD;
  const el = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(lat) - Math.sin(lat) * Math.cos(H));
  return { el: el / RAD, az: (((az / RAD) % 360) + 360) % 360 };
}

/** World direction towards a sky point (east = +X, north = -Z). */
export const skyDir = (az, el, out = new Vector3()) =>
  out.set(Math.sin(az * RAD) * Math.cos(el * RAD), Math.sin(el * RAD), -Math.cos(az * RAD) * Math.cos(el * RAD));

// Share of house windows lit, by village hour (capped at dusk, see update).
// Which windows are lit re-rolls on the hour (uRoll in material.js).
// Every hour (and the dusk cap) times LIT_SCALE: 25% fewer windows than the curve.
const LIT_SCALE = 0.75;
const LIT = [[0, 0.45], [1, 0.3], [3, 0.06], [5, 0.06], [6, 0.28], [7.5, 0.45], [9, 0.15], [15, 0.3], [17.5, 0.75], [21.5, 0.75], [23, 0.6], [24, 0.45]];
function litFraction(h) {
  let k = 1;
  while (k < LIT.length - 1 && LIT[k][0] < h) k++;
  const [h0, a] = LIT[k - 1], [h1, b] = LIT[k];
  return a + ((b - a) * (h - h0)) / (h1 - h0);
}

// Time-of-day grade (designer's handoff): the day look times these, for top
// and side faces, as seen on screen (sRGB; linearised for the lights).
// Dusk = civil twilight, sun 0..-6 degrees.
const GRADE = Object.fromEntries(Object.entries({
  duskTop: [1.0, 0.9, 0.82], duskSide: [0.82, 0.76, 0.86], nightTop: [0.4, 0.45, 0.62], nightSide: [0.34, 0.38, 0.55],
}).map(([k, rgb]) => [k, new Color().setRGB(...rgb, SRGBColorSpace)]));

// Fog density per voxel at fog 1: 1 / (view depth beyond the near ground
// where it reaches 63 %). The home view spans ~1900 voxels of depth: at the
// default fog (0.7) about 35 % at the screen centre, 80 % at the far edge of
// the village. A mist, not a wall.
const FOG_DEPTH = 1000;

export function setupLighting(scene, renderer, mat, hLo, hHi) {
  const hemi = new HemisphereLight(0xf4f7ff, 0x9a8c70, 1.9);
  const sun = new DirectionalLight(0xfff0d8, 2.3);
  sun.castShadow = true;
  // 4096 is plenty: the shadow camera only covers the ground on screen.
  const sm = Math.min(4096, renderer.capabilities.maxTextureSize);
  sun.shadow.mapSize.set(sm, sm);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.3 * U;
  scene.add(hemi, sun, sun.target);
  scene.background = new Color(0xcfe3ec);
  // Always set (density 0 without fog): switching it on or off would
  // recompile every program.
  scene.fog = new Fog(0xcfe3ec, 0, 0);

  // The shadow pass runs inside renderer.render, after the main pass's
  // render list is built and before it's drawn: the window to swap casters.
  const shadowMap = renderer.shadowMap, shadowRender = shadowMap.render;
  shadowMap.render = function (lights, ...rest) {
    const swap = st.casters && lights.length && (shadowMap.needsUpdate || shadowMap.autoUpdate);
    if (swap) st.casters(true);
    try { shadowRender.call(this, lights, ...rest); } finally { if (swap) st.casters(false); }
  };

  const C = (h) => new Color(h);
  const K = {
    sky: C(0xcfe3ec), skyDusk: C(0xf1c6a4), skyNight: C(0x0e1729), skyCloud: C(0xbac3ca),
    hemi: C(0xf4f7ff), hemiDusk: C(0xffd7b8), hemiCloud: C(0xe3e6e9), gnd: C(0x9a8c70),
    sunHigh: C(0xfff0d8), sunLow: C(0xffa864),
    fog: C(0xd5dbdf), fogDusk: C(0xd9c2b4), fogNight: C(0x1f2738),
  };
  // "Always day": the old fixed sun from the south-south-west, so the faces
  // the default camera sees are lit.
  const DAY_DIR = new Vector3(-0.3, 0.78, 0.55).normalize();
  // Twilight and night: the graded day look. The lights become a neutral
  // "day" (hemisphere plus a soft key light from the moon's side, no
  // shadows) times the top-face grade; material.js scales side faces by
  // side / top grade. Lit windows and lamp heads skip both.
  const MOON_DIR = skyDir(200, 42), REF_SKY = 1.8, REF_KEY = 1.2;
  const dir = DAY_DIR.clone();
  const u = mat.userData.uniforms;
  const st = { night: 0, isNight: false, sunEl: 45, dayNight: true, cloud: 0, fog: 0, snow: 0, glow: 0, lamps: 0, shadowOn: false, shadowFade: 1, shadowDirty: true, casters: null };
  const gTop = new Color(), gSide = new Color(), sky = new Color(), gnd = new Color(), key = new Color(), tmp = new Color();
  const sunDir = new Vector3();
  // Lighting values as of the last reported change.
  const seen = new Float32Array(30).fill(NaN);
  const now = new Float32Array(30);

  function update(ms) {
    let el = 45, az = null;
    if (st.dayNight) ({ el, az } = sunPosition(ms));
    const cloud = st.cloud;
    const golden = smooth(-5, 1, el) * (1 - smooth(3, 12, el));
    const night = 1 - smooth(-10, -1, el);
    // Weight of the sun-driven day lights against the graded twilight/night
    // look, and of night against dusk in the grade.
    const day = smooth(-2, 6, el);
    const nk = 1 - smooth(-8.5, -4.5, el);
    gTop.copy(GRADE.duskTop).lerp(GRADE.nightTop, nk);
    gSide.copy(GRADE.duskSide).lerp(GRADE.nightSide, nk);
    const dim = 1 - 0.25 * cloud; // overcast nights are a little darker

    // Hemisphere: the day sky, blended into the graded reference.
    sky.copy(K.hemi).lerp(K.hemiDusk, golden * 0.6).lerp(K.hemiCloud, cloud * 0.7).multiplyScalar(1.9 * day);
    sky.add(tmp.copy(K.hemi).lerp(K.hemiCloud, cloud * 0.7).multiply(gTop).multiplyScalar(REF_SKY * dim * (1 - day)));
    gnd.copy(K.gnd).multiplyScalar(1.9 * day).add(tmp.copy(K.gnd).multiply(gTop).multiplyScalar(REF_SKY * dim * (1 - day)));
    // Snow: the ground bounces sky-coloured light back up.
    const sn = st.snow;
    if (sn > 0) {
      gnd.lerp(tmp.copy(sky).multiplyScalar(0.85), 0.5 * sn);
      sky.multiplyScalar(1 + 0.1 * sn);
    }
    hemi.color.copy(sky);
    hemi.groundColor.copy(gnd);
    hemi.intensity = 1;
    // Key light: the sun (shadows from a sun lower than ~12° streak across
    // the whole map), turning towards the moon's side as it sets.
    if (az == null) sunDir.copy(DAY_DIR); else skyDir(az, Math.max(el, 12), sunDir);
    dir.copy(MOON_DIR).lerp(sunDir, day).normalize();
    key.copy(K.sunHigh).lerp(K.sunLow, golden).multiplyScalar(2.3 * (1 - 0.72 * cloud) * day);
    key.add(tmp.copy(K.sunHigh).multiply(gTop).multiplyScalar(REF_KEY * dim * (1 - day)));
    key.multiplyScalar(1 - 0.12 * sn);
    sun.color.copy(key);
    sun.intensity = 1;
    const side = (s, t) => 1 + (s / t - 1) * (1 - day);
    u.uSide.value.set(side(gSide.r, gTop.r), side(gSide.g, gTop.g), side(gSide.b, gTop.b));

    const dayBg = 1 - night;
    scene.background.copy(K.sky).lerp(K.skyDusk, golden * 0.8).lerp(K.skyCloud, cloud * 0.8 * dayBg).lerp(K.skyNight, night);
    // Fog: the horizon colour (pale grey by day, warm at dusk, a dark blue
    // grey at night, a little lighter than the night sky: the village lights
    // glow in it). The sky turns to it, so the far fields fade into the sky.
    const fog = scene.fog;
    fog.color.copy(K.fog).lerp(K.fogDusk, golden * 0.7).lerp(K.fogNight, night);
    scene.background.lerp(fog.color, Math.min(1, st.fog * 1.6));
    fog.color.lerp(scene.background, 0.25);
    fog.far = st.fog / FOG_DEPTH; // density, see material.js
    // Lit windows and lamp heads: fully on from 2.5° below the horizon.
    st.glow = st.dayNight ? 1 - smooth(-2.5, 1.5, el) : 0;
    u.uNight.value = st.glow;
    // Lamp light (halos, pools): faint at dusk, full at night.
    st.lamps = st.glow * (0.35 + 0.65 * nk);
    // About 30% of windows lit at dusk, the hour's share at night.
    u.uLit.value = LIT_SCALE * Math.min(litFraction(villageHour(ms)), 0.35 + 0.4 * nk);
    u.uRoll.value = (Math.floor(ms / 3600e3) * 4) % 29;
    // Sun shadows only, fading out as the sun sets.
    const on = day > 0.15;
    st.shadowFade = smooth(0.15, 0.6, day);
    if (on && !st.shadowOn) st.shadowDirty = true; // the map is stale from earlier
    st.shadowOn = on;
    st.night = st.dayNight ? night : 0;
    u.uSnowDark.value = st.dayNight ? 1 - smooth(-8, -2, el) : 0;
    // Lavender snow from +6° down to sunset, handing over to the night tint by -8°.
    u.uSnowDusk.value = st.dayNight ? (1 - smooth(0, 6, el)) * smooth(-8, -3, el) : 0;
    st.sunEl = el;
    if ((st.night > 0.5) !== st.isNight) { st.isNight = !st.isNight; emit("night", st.isNight); }
    const bg = scene.background, us = u.uSide.value;
    now.set([dir.x, dir.y, dir.z, sun.color.r, sun.color.g, sun.color.b,
      hemi.color.r, hemi.color.g, hemi.color.b, hemi.groundColor.r, hemi.groundColor.g, hemi.groundColor.b,
      bg.r, bg.g, bg.b, us.x, us.y, us.z, u.uNight.value, u.uLit.value, u.uRoll.value, st.lamps, on ? st.shadowFade : -1,
      fog.color.r, fog.color.g, fog.color.b, fog.far * 1e3, sn, u.uSnowDark.value, u.uSnowDusk.value]);
    let changed = false;
    for (let k = 0; k < now.length; k++) if (!(Math.abs(now[k] - seen[k]) <= 2e-3)) { changed = true; break; }
    if (changed) seen.set(now);
    return changed;
  }

  // Shadow camera = bounds, in light space, of the ground under the screen
  // (screen corners and edge midpoints on the lowest and highest scene
  // planes), clamped to the map and snapped to texel steps so panning doesn't
  // shimmer. The light sits on a fixed line through the map centre, so light
  // space only changes when the light direction does.
  const NDC = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [1, 0], [0, 1], [-1, 0], [0, 0]];
  const pts = Array.from({ length: NDC.length * 2 }, () => new Vector3());
  const fwd = new Vector3(), o = new Vector3(), lv = new Matrix4(), origin = new Vector3();
  const quant = (w) => 2 ** (Math.ceil(Math.log2(Math.max(w, 1)) * 8) / 8);
  const shadowSeen = new Float64Array(9).fill(NaN), shadowNow = new Float64Array(9);
  function fit(cam) {
    cam.updateMatrixWorld();
    fwd.set(0, 0, -1).transformDirection(cam.matrixWorld);
    // Fog starts at the view depth of the ground under the bottom edge of
    // the screen (lowest scene plane), so whatever is in front stays clear.
    o.set(0, -1, -1).unproject(cam);
    o.addScaledVector(fwd, (hLo - o.y) / Math.min(-1e-3, fwd.y));
    scene.fog.near = o.sub(cam.position).dot(fwd);
    let n = 0;
    for (const [x, y] of NDC) {
      o.set(x, y, -1).unproject(cam);
      for (const h of [hLo, hHi]) {
        const p = pts[n++].copy(o).addScaledVector(fwd, (h - o.y) / Math.min(-1e-3, fwd.y));
        p.x = clamp(p.x, -N / 2, N / 2); p.z = clamp(p.z, -N / 2, N / 2);
      }
    }
    sun.position.copy(dir).multiplyScalar(N * 2);
    sun.target.position.copy(origin);
    const sc = sun.shadow.camera;
    lv.lookAt(sun.position, origin, sc.up).setPosition(sun.position).invert();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of pts) {
      p.applyMatrix4(lv);
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
      if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z;
    }
    const pad = 6 * U;
    const w = quant(x1 - x0 + 2 * pad), h = quant(y1 - y0 + 2 * pad);
    const size = sun.shadow.mapSize.x, tx = w / size, ty = h / size;
    const cx = Math.round((x0 + x1) / 2 / tx) * tx, cy = Math.round((y0 + y1) / 2 / ty) * ty;
    // Casters between the light and the ground (towers, trees) sit up to
    // ~hHi above it along the light ray.
    Object.assign(sc, {
      left: cx - w / 2, right: cx + w / 2, bottom: cy - h / 2, top: cy + h / 2,
      near: Math.max(1, -z1 - (hHi - hLo) / Math.max(0.2, dir.y) - pad), far: -z0 + pad,
    });
    sc.updateProjectionMatrix();
    // A huge footprint (zoomed far out, looking at the horizon) means coarse
    // texels: soften the shadows rather than show blocky ones. Off: the old
    // map stays bound, so hide it.
    sun.shadow.intensity = st.shadowOn ? (1 - 0.55 * smooth(0.8, 3, Math.max(tx, ty))) * st.shadowFade : 0;
    // New shadow pass when the fitted box or the (rounded) light direction
    // changed. The main pass keeps using the old map with its own matrix
    // until then, so skipping a pass never misaligns the shadows.
    if (!st.shadowOn) return;
    shadowNow.set([sc.left, sc.right, sc.bottom, sc.top, Math.round(sc.near), Math.round(sc.far),
      Math.round(dir.x * 1e3), Math.round(dir.y * 1e3), Math.round(dir.z * 1e3)]);
    for (let k = 0; k < shadowNow.length; k++) {
      if (shadowNow[k] !== shadowSeen[k]) { shadowSeen.set(shadowNow); st.shadowDirty = true; break; }
    }
  }

  return {
    update, fit,
    /** True once per needed shadow pass (the caller sets shadowMap.needsUpdate). */
    takeShadowDirty() { const d = st.shadowOn && st.shadowDirty; st.shadowDirty = false; return d; },
    markShadowDirty() { st.shadowDirty = true; },
    /** 0 day .. 1 night (0 with day/night off). */
    get night() { return st.night; },
    /** night > 0.5: night looks for labels, UI and minimap. */
    get isNight() { return st.isNight; },
    get sunEl() { return st.sunEl; },
    /** 0 day .. 1: street lamp light (halos, pools), faint at dusk. */
    get lamps() { return st.lamps; },
    set dayNight(b) { st.dayNight = b; },
    set cloud(c) { st.cloud = c; },
    /** 0 .. 1: fog density (weather fog, or a haze in heavy rain or snow). */
    set fog(f) { st.fog = f; },
    /** 0 .. 1: snow cover (more ground bounce, softer key light). */
    set snow(c) { st.snow = c; },
    /** (on) => swap the shadow pass's casters in (true) or back out (false). */
    set shadowCasters(f) { st.casters = f; },
  };
}
