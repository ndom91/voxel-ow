// Snow cover on roofs, ground and trees: a shader effect only (render/
// material.js), so changing it never remeshes. The cover (0..1) comes from
// the weather (weather.cover: live snow depth, the snow preset, or the cover
// override) and eases to a new value over about 3 s.
//
// - Top faces carry a snow class per palette entry (render/mesh-core.js
//   snowClasser): roofs, ground, roads, the pitch, crowns, spruces.
// - Kerbs: cleared roads keep a white edge where the snow was pushed. The
//   kerb cells are found once at load (the ground layer goes after setup);
//   their mask texture is only made the first time snow shows.
// - The home pitch is cleared while a home game is on (matchday.live).
// - Also sets lighting.snow (more bounce light) and lamps.snow (warmer pools).
import { DataTexture, LinearMipmapLinearFilter, NearestFilter, RedFormat } from "three";
import { on } from "../core/events.js";
import { every, invalidate, onFrame } from "../core/frame.js";
import { N, U } from "../core/grid.js";
import { SNOW, snowClasser } from "../render/mesh-core.js";

const EASE_S = 3; // seconds for a full change of cover
const PITCH_MARGIN_M = 3; // cleared beyond the pitch lines (run-off)

// Kerb cells: asphalt next to anything that isn't a cleared surface (snow
// piled at the road edge), and sidewalk next to asphalt (the kerb itself).
function kerbCells(L, cls, pal) {
  const g = L.ground, top = L.top, terr = L.terr;
  if (!g || !top || !terr) return new Int32Array(0);
  const asphalt = new Uint8Array(256);
  for (const n of ["asphalt", "asphalt_main", "road_line", "parking"]) if (pal[n] !== undefined) asphalt[pal[n]] = 1;
  const side = pal.sidewalk ?? -1, ROAD = SNOW.road, out = [];
  const open = (m) => cls[g[m]] === ROAD && top[m] <= terr[m];
  for (let j = 1; j < N - 1; j++) {
    for (let i = 1, k = j * N + 1; i < N - 1; i++, k++) {
      const c = g[k];
      if (cls[c] !== ROAD || top[k] > terr[k]) continue;
      const nb = [k - 1, k + 1, k - N, k + N];
      if (asphalt[c] ? nb.some((m) => !open(m)) : c === side && nb.some((m) => asphalt[g[m]] && top[m] <= terr[m])) out.push(k);
    }
  }
  return Int32Array.from(out);
}

export function setupSnow({ meta, L, mat, renderer, weather, lighting, lamps, matchday }) {
  const u = mat.userData.uniforms;
  const kerbs = kerbCells(L, snowClasser(meta.pal), meta.pal);
  u.uGridN.value = N;
  const p = meta.pitch;
  if (p) {
    u.uPitch.value.set(p.x, p.y, Math.cos(p.angle), Math.sin(p.angle));
    u.uPitchHalf.value.set(p.L / 2 + PITCH_MARGIN_M * U, p.W / 2 + PITCH_MARGIN_M * U);
  }

  let kerbTex = null;
  function makeKerbs() {
    if (kerbTex || !kerbs.length || renderer.capabilities.maxTextureSize < N) return;
    const data = new Uint8Array(N * N);
    for (const k of kerbs) data[k] = 255;
    kerbTex = new DataTexture(data, N, N, RedFormat);
    // Crisp up close, blended to a faint line when a pixel spans many cells.
    kerbTex.magFilter = NearestFilter;
    kerbTex.minFilter = LinearMipmapLinearFilter;
    kerbTex.generateMipmaps = true;
    kerbTex.needsUpdate = true;
    u.uKerb.value = kerbTex;
  }

  // Current and target cover, and how cleared the home pitch is.
  let cover = weather.cover, target = cover, clear = 0, clearTarget = 0, lastT = null;
  const apply = () => {
    if (cover > 0) makeKerbs();
    u.uSnow.value = cover;
    u.uPitchClear.value = clear;
    lighting.snow = cover;
    if (lamps) lamps.snow = cover;
  };
  on("weather", () => { target = weather.cover; invalidate(); });
  function checkPitch() {
    const c = matchday?.live ? 1 : 0;
    if (c !== clearTarget) { clearTarget = c; invalidate(); }
  }
  on("clock", checkPitch);
  every(1000, checkPitch);
  checkPitch();
  clear = clearTarget; // no easing at load
  apply();

  onFrame((t) => {
    const dt = lastT == null ? 0 : Math.min(0.1, (t - lastT) / 1000);
    lastT = t;
    if (cover === target && clear === clearTarget) return;
    const step = dt / EASE_S;
    const ease = (a, b) => (Math.abs(b - a) <= step ? b : a + Math.sign(b - a) * step);
    cover = ease(cover, target);
    clear = ease(clear, clearTarget);
    apply();
    invalidate();
  });

  return {
    /** Current (animated) cover 0..1. */
    get cover() { return cover; },
    /** Cover it eases towards. */
    get target() { return target; },
    /** Kerb cells found at load. */
    get kerbs() { return kerbs.length; },
  };
}
