// Chimney smoke when it's cold (the winter board's item 4): a few pale
// cubes rising from a share of the chimneys and drifting with the wind.
//
// - Chimneys: the meta.props voxels in the "chimney" colour, their top voxel
//   per column (no pipeline data of its own).
// - When: below COLD_C on the live clock (the weather's temperature), or with
//   any snow cover, on any clock (the snow preset, the Schneedecke key).
// - How much: about 30% of the chimneys at 5 °C, 50% at -5 °C, picked by a
//   hash so the same houses keep heating; snow cover adds up to 25% more and
//   a fourth puff per chimney.
// - Wind: the live wind (weather w.wind, m/s and the direction it comes
//   from) pushes the puffs downwind; without it, a light south-westerly.
// - Cost: one InstancedMesh; nothing while it's warm or zoomed out (below
//   MIN_PX_PER_M), else only the chimneys on screen, redrawn every frame.
// ?debug: owViewer.smoke (state(), force(share | null)).
import { BoxGeometry, Frustum, InstancedMesh, Matrix4, MeshLambertMaterial, Vector3 } from "three";
import { on } from "../core/events.js";
import { invalidate, onFrame } from "../core/frame.js";
import { N, U, wx, wz } from "../core/grid.js";
import { clamp } from "../core/util.js";

const COLD_C = 5;
const PUFF_S = 5; // seconds from the chimney top to gone
const RISE_M = 4.5;
const STEP_M = 0.25; // positions snap to this, so the puffs move like voxels
const MIN_PX_PER_M = 2;
const CALM = { speed: 2, dir: 225 }; // without live wind
const COLOR = 0xb4bbd8; // the board's lavender grey
// While it snows or the ground is white, the pale puffs vanish among the flakes:
// a darker, greyer lavender and 20% larger then.
const COLOR_SNOW = 0x959cbf, SIZE_SNOW = 1.2;
const MAX_PUFFS = 4;

// 0..1 from a chimney's cell: which chimneys smoke first, and their phase.
function hash01(i, j, salt) {
  let h = Math.imul(i * 73856093 ^ j * 19349663 ^ salt, 0x9e3779b1);
  h ^= h >>> 15; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

export function setupSmoke({ meta, scene, weather, nav }) {
  const ci = meta.pal?.chimney;
  if (ci == null || !meta.props) return null;
  const tops = new Map();
  for (const [i, j, z, c] of meta.props) if (c === ci && !(tops.get(j * N + i) >= z)) tops.set(j * N + i, z);
  // Sorted by their hash: the first `share` of the list smoke.
  const chimneys = [...tops].map(([k, z]) => {
    const i = k % N, j = (k - i) / N;
    return { pos: new Vector3(wx(i) + 0.5, z + 1, wz(j) - 0.5), pick: hash01(i, j, 1), phase: hash01(i, j, 2) };
  }).sort((a, b) => a.pick - b.pick);
  if (!chimneys.length) return null;

  const mesh = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshLambertMaterial({ color: COLOR }), chimneys.length * MAX_PUFFS);
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.count = 0;
  scene.add(mesh);

  // Share of chimneys smoking (0..1) and puffs per chimney, from the weather.
  let forced = null, share = 0, puffs = 3, drift = { x: 0, z: 0 }, grow = 1;
  function fromWeather() {
    const w = weather.active, cover = weather.cover;
    const temp = w?.temp;
    const cold = Number.isFinite(temp) && temp < COLD_C ? 0.3 + 0.2 * clamp((COLD_C - temp) / 10, 0, 1) : 0;
    share = forced ?? Math.min(1, Math.max(cold, cover > 0 ? 0.3 : 0) + 0.25 * cover);
    puffs = cover > 0.5 ? 4 : 3;
    const snowy = w?.precip === "snow" || cover > 0.5;
    mesh.material.color.setHex(snowy ? COLOR_SNOW : COLOR);
    grow = snowy ? SIZE_SNOW : 1;
    // Downwind (the wind comes from w.wind.dir, degrees from north): grid i
    // is east and j north, world z = -j. Metres of drift at the top.
    const wind = w?.wind && Number.isFinite(w.wind.speed) && Number.isFinite(w.wind.dir) ? w.wind : CALM;
    const m = clamp(1 + wind.speed * 0.5, 1, 4) * U, a = (wind.dir * Math.PI) / 180;
    drift = { x: -Math.sin(a) * m, z: Math.cos(a) * m };
    invalidate();
  }
  on("weather", fromWeather);
  fromWeather();

  const frustum = new Frustum(), pm = new Matrix4(), m4 = new Matrix4(), p = new Vector3();
  const snap = (v) => Math.round(v / (STEP_M * U)) * STEP_M * U;
  onFrame((t) => {
    const show = share > 0 && nav.pxPerUnit() * U >= MIN_PX_PER_M;
    if (!show) {
      if (mesh.visible) { mesh.visible = false; invalidate(); }
      return;
    }
    const cam = nav.cam;
    pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    frustum.setFromProjectionMatrix(pm);
    const n = Math.round(chimneys.length * share), s = t / 1000 / PUFF_S;
    let k = 0;
    for (let c = 0; c < n; c++) {
      const ch = chimneys[c];
      if (!frustum.containsPoint(ch.pos)) continue;
      for (let q = 0; q < puffs; q++) {
        const age = (s + ch.phase + q / puffs) % 1;
        // Grows from 0.6 to 1 m over the first half, shrinks to nothing over the last 40%.
        const size = (0.6 + 0.8 * Math.min(age, 0.5)) * (age > 0.6 ? (1 - age) / 0.4 : 1) * grow * U;
        if (size < 0.05 * U) continue;
        p.set(snap(ch.pos.x + drift.x * age), ch.pos.y + snap(age * RISE_M * U) + size / 2, snap(ch.pos.z + drift.z * age));
        m4.makeScale(size, size, size).setPosition(p);
        mesh.setMatrixAt(k++, m4);
      }
    }
    mesh.count = k;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.visible = k > 0;
    if (k) invalidate(); // keep drawing while smoke is on screen
  });

  return {
    /** { chimneys, share, puffs, drawn, drift } (tests). */
    state: () => ({ chimneys: chimneys.length, share, puffs, drawn: mesh.visible ? mesh.count : 0, drift }),
    /** Force a share of chimneys (0..1), or null for the weather's. */
    force(v) { forced = v == null ? null : clamp(v, 0, 1); fromWeather(); },
  };
}
