// The voxel grid and world coordinates.
//
// World units are voxels. Grid cell (i, j) maps to world X = i - N/2,
// Z = N/2 - j (north is -Z), Y = voxel height. One voxel is RES metres, so
// anything sized in metres is scaled by U = 1 / RES (or rounded with vox()).
// The values are set once by initGrid(meta), before anything else uses them.
import { Vector3 } from "three";
import { clamp } from "./util.js";

export let N = 0, RES = 1, U = 1;
let layers = null;

export function initGrid(meta, L) {
  N = meta.n;
  RES = meta.res || 1;
  U = 1 / RES;
  layers = L;
}

/** Metres -> whole voxels (at least 1). */
export const vox = (m) => Math.max(1, Math.round(m * U));

/** Grid i / j -> world X / Z, and back. */
export const wx = (i) => i - N / 2;
export const wz = (j) => N / 2 - j;
export const gridI = (x) => x + N / 2;
export const gridJ = (z) => N / 2 - z;
/** Grid point (i, j) at height y as a world vector. */
export const toWorld = (i, j, y, out = new Vector3()) => out.set(i - N / 2, y, N / 2 - j);

export const inGrid = (i, j) => i >= 0 && j >= 0 && i < N && j < N;

/** Terrain height (voxels) at the cell nearest (i, j), clamped to the grid. */
export const heightAt = (i, j) => layers.terr[clamp(Math.round(j), 0, N - 1) * N + clamp(Math.round(i), 0, N - 1)];

/** Lowest terrain and highest top (buildings, canopies, models) in the scene. */
export function heightRange(L, models) {
  let lo = 255, hi = 0;
  for (let k = 0; k < N * N; k++) {
    const t = L.terr[k];
    if (t < lo) lo = t;
    const h = L.top[k] > L.ct[k] ? L.top[k] : L.ct[k];
    if (h > hi) hi = h;
  }
  for (const m of models) hi = Math.max(hi, m.z + m.sz);
  return [lo, Math.max(hi, lo + 1)];
}
