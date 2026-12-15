// Picking without the chunk meshes: a ray is marched cell by cell through
// the column grid (2D DDA, testing each cell's ground/building column, its
// floating canopy/eave segment and the hand-built models' column extents).
import { Raycaster, Vector2, Vector3 } from "three";
import { gridI, gridJ, N } from "../../core/grid.js";
import { clamp } from "../../core/util.js";

/** Footprint {i, j, w, h, rle} -> {i, j, w, h, bits}; runs alternate empty /
 *  filled over the box, row by row (docs/data-contract.md). */
export function decodeFootprint(fp) {
  if (!fp) return null;
  const bits = new Uint8Array(fp.w * fp.h);
  let p = 0;
  fp.rle.forEach((r, q) => { if (q & 1) bits.fill(1, p, p + r); p += r; });
  return { i: fp.i, j: fp.j, w: fp.w, h: fp.h, bits };
}

export const inFootprint = (f, i, j) => {
  if (!f) return false;
  const x = i - f.i, y = j - f.j;
  return x >= 0 && y >= 0 && x < f.w && y < f.h && f.bits[y * f.w + x] === 1;
};

/** Per-column z extent of each decoded model (meta.models[].vol). */
function modelColumns(models) {
  return models.filter((m) => m.vol).map((m) => {
    const bot = new Uint8Array(m.sx * m.sy).fill(255), top = new Uint8Array(m.sx * m.sy);
    for (let z = 0; z < m.sz; z++) for (let y = 0; y < m.sy; y++) for (let x = 0; x < m.sx; x++) {
      if (!m.vol[(z * m.sy + y) * m.sx + x]) continue;
      const c = y * m.sx + x;
      if (z < bot[c]) bot[c] = z;
      top[c] = z + 1;
    }
    return { i: m.i, j: m.j, z: m.z, sx: m.sx, sy: m.sy, bot, top };
  });
}

/** -> { cellTop(i, j), cast(o, d) }; o, d in grid space (x = i, y = j, z up). */
export function createPicker(L, models) {
  const cols = modelColumns(models);
  const modelAt = (i, j) => {
    for (const m of cols) {
      const x = i - m.i, y = j - m.j;
      if (x >= 0 && y >= 0 && x < m.sx && y < m.sy && m.top[y * m.sx + x]) return [m.z + m.bot[y * m.sx + x], m.z + m.top[y * m.sx + x]];
    }
    return null;
  };
  // Surface height of a column (ground, building, or model top).
  const cellTop = (i, j) => {
    const k = j * N + i, h = Math.max(L.terr[k], L.top[k]), mz = modelAt(i, j);
    return mz ? Math.max(h, mz[1]) : h;
  };
  // First column the ray o + t d hits -> { i, j, t } or null.
  function cast(o, d) {
    let t0 = 0, t1 = Infinity;
    const lo = [0, 0, 0], hi = [N, N, 256], oa = [o.x, o.y, o.z], da = [d.x, d.y, d.z];
    for (let a = 0; a < 3; a++) {
      if (Math.abs(da[a]) < 1e-12) { if (oa[a] < lo[a] || oa[a] > hi[a]) return null; continue; }
      let ta = (lo[a] - oa[a]) / da[a], tb = (hi[a] - oa[a]) / da[a];
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    }
    if (!(t0 < t1)) return null;
    let t = t0;
    let i = clamp(Math.floor(o.x + d.x * (t + 1e-7)), 0, N - 1), j = clamp(Math.floor(o.y + d.y * (t + 1e-7)), 0, N - 1);
    const si = d.x > 0 ? 1 : -1, sj = d.y > 0 ? 1 : -1;
    const tdx = d.x ? Math.abs(1 / d.x) : Infinity, tdy = d.y ? Math.abs(1 / d.y) : Infinity;
    let tmx = d.x ? ((si > 0 ? i + 1 : i) - o.x) / d.x : Infinity, tmy = d.y ? ((sj > 0 ? j + 1 : j) - o.y) / d.y : Infinity;
    for (let guard = 0; guard < 4 * N; guard++) {
      const tOut = Math.min(tmx, tmy, t1);
      const zIn = o.z + d.z * t, zOut = o.z + d.z * tOut, zlo = Math.min(zIn, zOut), zhi = Math.max(zIn, zOut);
      const k = j * N + i;
      const h = Math.max(L.terr[k], L.top[k]);
      if (zlo < h) return { i, j, t: zIn < h ? t : (h - o.z) / d.z };
      if (L.ct[k] && zlo < L.ct[k] && zhi >= L.cb[k]) return { i, j, t };
      const mz = cols.length ? modelAt(i, j) : null;
      if (mz && zlo < mz[1] && zhi >= mz[0]) return { i, j, t };
      if (tOut >= t1) return null;
      if (tmx < tmy) { i += si; tmx += tdx; } else { j += sj; tmy += tdy; }
      t = tOut;
      if (i < 0 || j < 0 || i >= N || j >= N) return null;
    }
    return null;
  }
  return { cellTop, cast };
}

/** Distance along ray to a box-shaped thing (box: a Box3 in its geometry's
 *  frame, m: its world matrix) when the ray passes within pad world units of
 *  it, taken as a capsule along its long horizontal axis -> t or null. */
const segA = new Vector3(), segB = new Vector3(), onRay = new Vector3(), mid = new Vector3(), size = new Vector3();
export function nearBox(ray, box, m, pad) {
  box.getCenter(mid);
  box.getSize(size);
  const r = Math.min(size.x, size.z) / 2, half = Math.max(size.x, size.z) / 2 - r;
  const [ax, az] = size.x >= size.z ? [half, 0] : [0, half];
  segA.set(mid.x - ax, mid.y, mid.z - az).applyMatrix4(m);
  segB.set(mid.x + ax, mid.y, mid.z + az).applyMatrix4(m);
  const reach = r * m.getMaxScaleOnAxis() + pad;
  if (ray.distanceSqToSegment(segA, segB, onRay) > reach * reach) return null;
  return onRay.distanceTo(ray.origin);
}

/** occluded(p): is a column (house, tree, the church) between cam and world
 *  point p, more than slack world units in front of it? picker: createPicker. */
export function createOccluder(picker, cam, slack = 0.5) {
  const ray = new Raycaster(), ndc = new Vector2(), v = new Vector3(), o = new Vector3(), d = new Vector3();
  return function occluded(p) {
    v.copy(p).project(cam);
    ndc.set(v.x, v.y);
    ray.setFromCamera(ndc, cam);
    const { origin, direction } = ray.ray;
    const along = v.copy(p).sub(origin).dot(direction);
    o.set(gridI(origin.x), gridJ(origin.z), origin.y);
    d.set(direction.x, -direction.z, direction.y);
    const hit = picker.cast(o, d);
    return Boolean(hit) && hit.t < along - slack;
  };
}
