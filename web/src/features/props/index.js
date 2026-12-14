// Close-level street props (handoff "Dorfleben"): parked cars, benches and
// post boxes, placed once from the build (place.js) and drawn only when
// zoomed in to one street.
//
// - One InstancedMesh per prop type, static matrices, the shared voxel
//   material (night grade and shadows like the moving cars). Parked cars
//   take the body colour as the instance colour on their white voxels.
// - Zoom gate: shown from 3 px per 0.5 m voxel, hidden below 2.5 px (the
//   gap keeps it from flickering). The frame hook only compares two numbers;
//   a redraw (and a shadow pass: they cast shadows) only when visibility flips.
// - Snow: with a snow cover over 0.5 (features/snow.js), about 70% of the
//   parked cars wear a white roof slab (a second instanced mesh, hidden
//   otherwise), and 2-4 front gardens get a snowman (any season and clock;
//   only the cover counts). Moving cars stay clean.
// - Always on, independent of the Verkehr setting: they're street furniture,
//   static and free when hidden, and the parked cars keep the streets from
//   looking empty when traffic is off.
import { Color, Group, InstancedMesh, Object3D } from "three";
import { invalidate, onFrame } from "../../core/frame.js";
import { U, heightAt, wx, wz } from "../../core/grid.js";
import { trafficMaterial } from "../traffic/index.js";
import { VOXEL_M } from "../traffic/models.js";
import { PARKED_COLORS, SNOWMAN_VOXEL_M, benchVoxels, carSnowVoxels, greedyMesh, parkedCarVoxels, postBoxVoxels, snowmanVoxels } from "./models.js";
import { placeProps } from "./place.js";

const SHOW_PPU = 3, HIDE_PPU = 2.5; // screen px per grid voxel (0.5 m)

export function setupProps(ctx) {
  const { meta, L, scene, mat, nav, lighting, snow } = ctx;
  if (!meta.ways?.roads?.edges?.length) return null;
  let platforms = [];
  try { platforms = ctx.buses?.stops?.().filter((p) => p.placed) ?? []; } catch { platforms = []; }
  const placed = placeProps(meta, L, platforms);

  const pmat = trafficMaterial(mat, "props-voxel"); // white voxels take the instance colour (car bodies)
  const scale = VOXEL_M * U; // world units per model voxel
  const group = new Group();
  group.name = "props";
  group.visible = false;
  const dummy = new Object3D(), col = new Color();
  const ground = (i, j) => heightAt(Math.floor(i), Math.floor(j));
  function instanced(vox, list, colorOf, s = scale) {
    if (!list.length) return null;
    const m = new InstancedMesh(greedyMesh(vox), pmat, list.length);
    list.forEach((p, k) => {
      // Level on the ground under both ends (cars), like the moving ones.
      const hx = Math.cos(p.h) * 1.6 * U, hy = Math.sin(p.h) * 1.6 * U;
      const hf = ground(p.i + hx, p.j + hy), hr = ground(p.i - hx, p.j - hy);
      dummy.position.set(wx(p.i), Math.max(ground(p.i, p.j), (hf + hr) / 2), wz(p.j));
      dummy.rotation.set(0, p.h, colorOf ? Math.atan2(hf - hr, 3.2 * U) * 0.8 : 0, "YZX");
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      m.setMatrixAt(k, dummy.matrix);
      if (colorOf) { const c = colorOf(p); m.setColorAt(k, col.setRGB(c[0] / 255, c[1] / 255, c[2] / 255)); }
    });
    m.computeBoundingSphere();
    m.castShadow = m.receiveShadow = true;
    group.add(m);
    return m;
  }
  const meshes = {
    cars: instanced(parkedCarVoxels(), placed.cars, (p) => PARKED_COLORS[p.color]),
    benches: instanced(benchVoxels(), placed.benches),
    boxes: instanced(postBoxVoxels(), placed.boxes),
  };
  // Which cars get snow: a hash of their cell, so it's stable between loads.
  const snowy = (p) => ((Math.imul(Math.round(p.i), 73856093) ^ Math.imul(Math.round(p.j), 19349663)) >>> 0) % 100 < 70;
  meshes.carSnow = instanced(carSnowVoxels(), placed.cars.filter(snowy));
  if (meshes.carSnow) meshes.carSnow.visible = false;
  meshes.snowmen = instanced(snowmanVoxels(), placed.snowmen, null, SNOWMAN_VOXEL_M * U);
  if (meshes.snowmen) meshes.snowmen.visible = false;
  scene.add(group);

  let shown = false, flips = 0;
  onFrame(() => {
    const snowOn = Boolean(snow && snow.cover > 0.5);
    for (const m of [meshes.carSnow, meshes.snowmen]) {
      if (!m || m.visible === snowOn) continue;
      m.visible = snowOn;
      if (shown) { lighting?.markShadowDirty?.(); invalidate(); }
    }
    const ppu = nav.pxPerUnit();
    const want = shown ? ppu >= HIDE_PPU : ppu >= SHOW_PPU;
    if (want === shown) return;
    shown = group.visible = want;
    flips++;
    lighting?.markShadowDirty?.();
    invalidate();
  });

  const api = {
    get visible() { return shown; },
    /** Debug / tests: counts, placement time (ms), visibility flips. */
    stats: () => ({
      cars: placed.cars.length, benches: placed.benches.length, boxes: placed.boxes.length, snowmen: placed.snowmen.length, houses: placed.houses,
      placeMs: +placed.ms.toFixed(1), shown, flips, threshold: { show: SHOW_PPU, hide: HIDE_PPU },
    }),
    /** Parked cars ({i, j, h}: grid cells, heading), e.g. for traffic to steer round. */
    parked: placed.cars,
    benches: placed.benches, boxes: placed.boxes, snowmen: placed.snowmen, meshes, group,
  };
  if (new URLSearchParams(location.search).has("debug")) window.owProps = api;
  return api;
}
