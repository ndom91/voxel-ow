// Scene geometry: the column grid in chunks at three levels of detail,
// meshed in a pool of workers (mesh-worker.js, mesh-core.js), plus the sparse
// props and the hand-made models (meta.models), meshed here. Everything is
// greedy-merged into compact geometry for the shared voxel material
// (material.js).
//
// LOD: level 0 is the full grid, levels 1 and 2 merge 2x2 and 4x4 cells
// (mesh-core.js, downsample). The camera is orthographic, so one level
// suits the whole screen: it follows the screen size of a cell, with
// hysteresis. The shadow pass draws a coarser level whenever zoomed out
// (lighting.js swaps the casters in for the pass).
//
// Loading: first the coarsest level everywhere (cheap; nothing is ever
// missing) plus the level the start view needs for the chunks it shows; then
// buildTerrain resolves and the rest streams in. A chunk shows the nearest
// level that is ready. Hidden geometry is uploaded to the GPU while the
// renderer idles (idle()), so the CPU copies can go.
//
// House tiles (meta.tiles, docs/data-contract.md): the houses askew to the
// grid are drawn from their own turned grids, so their walls and roofs come
// out straight. At every level the chunk mesh leaves the marked houses out
// (open ground; mesh-core.js untile) and carries the tiles whose centre is in
// the chunk, at that level (downsampled 2x2 / 4x4 like the world), as one
// child mesh (Float32 positions, voxel shading in tile-local units:
// voxelMaterial({ local })), so they show, hide and cast shadows with it. A
// model with a turned volume (meta.models[].rot, the church) is drawn from
// that the same way. ?tiles=0 turns both off (stepped houses and church).
import {
  BufferAttribute, BufferGeometry, Box3, InterleavedBuffer, InterleavedBufferAttribute, Mesh, MeshBasicMaterial, Scene, Sphere, Vector3, WebGLRenderTarget,
} from "three";
import { gunzip, base64Bytes } from "../core/data.js";
import { N, U, wx, wz } from "../core/grid.js";
import { BARE_WN, Builder, LOD_FACTORS, TILE_MARK, TileBuilder, bandFor, bandMesher, chunkSize, glowClasser, greedy, lodOk, snowClasser, tileChunk, tileMesher } from "./mesh-core.js";
import { voxelDepthMaterial, voxelMaterial } from "./material.js";
import MeshWorker from "./mesh-worker.js?worker&inline";

export { GLOW_LAMP } from "./mesh-core.js";

// Cell size on screen (px per 0.5 m cell) below which a coarser level shows:
// level 0 above 1.5 px, level 1 down to 0.75 px, then level 2. ±20 %
// hysteresis. The shadow pass goes one level coarser below 3 px.
const LEVEL_PX = [1.5, 0.75], SHADOW_PX = 3, HYST = 0.2;
const params = new URLSearchParams(location.search);
// ?lod=0: full detail only; ?lod=1 / ?lod=2: pin that level (comparisons).
const LOD_ON = params.get("lod") !== "0";
const LOD_PIN = /^[12]$/.test(params.get("lod") ?? "") ? +params.get("lod") : -1;
// ?tiles=0: stepped grid houses at full detail too (comparisons).
const TILES_ON = params.get("tiles") !== "0";

// ---- worker pool, started before the build data arrives (startMeshWorkers)
let pool = null;
export function startMeshWorkers() {
  if (pool) return;
  pool = [];
  const want = params.get("workers") === "0" ? 0 : Math.min(6, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  try {
    for (let w = 0; w < want; w++) pool.push(new MeshWorker());
  } catch (e) {
    console.warn("mesh workers unavailable, meshing on the main thread:", e);
    for (const w of pool) w.terminate();
    pool = [];
  }
}

// ---- geometry
/** BufferGeometry of a Builder / TileBuilder result (no index). */
export function toGeometry(r) {
  const g = new BufferGeometry();
  // Int16x4: x, y, z and the wall-normal override (mesh-core.js Builder),
  // which the shader reads as "wnrm".
  const ib = new InterleavedBuffer(r.pos, 4);
  g.setAttribute("position", new InterleavedBufferAttribute(ib, 3, 0));
  g.setAttribute("wnrm", new InterleavedBufferAttribute(ib, 1, 3));
  g.setAttribute("color", new BufferAttribute(r.col, 4, true));
  const [x0, y0, z0, x1, y1, z1] = r.box, [cx, cy, cz, rad] = r.sphere;
  g.boundingBox = new Box3(new Vector3(x0, y0, z0), new Vector3(x1, y1, z1));
  g.boundingSphere = new Sphere(new Vector3(cx, cy, cz), rad);
  g.userData.quads = r.quads;
  g.userData.bare = r.bare || 0; // quads dropped while the trees are bare
  if (r.loc) g.setAttribute("lpos", new InterleavedBufferAttribute(new InterleavedBuffer(r.loc, 4), 3, 0)); // house tiles
  return g;
}

// Vertex bytes per quad: Int16x4 + Uint8x4, or for house tiles Float32x4 +
// Int16x4 + Uint8x4 (mesh-core.js TileBuilder).
const quadBytes = (g) => g.userData.quads * (g.attributes.lpos ? 112 : 48);
// A chunk's mesh and its house tile mesh, if any.
const parts = (m) => [m, ...m.children];

// All quads use the same index pattern, so one index buffer (sized for the
// largest geometry, grown if one comes in bigger) serves every mesh, each
// drawing only its own range. The CPU copies of the vertex arrays are
// dropped once they're on the GPU.
function sharedIndex() {
  const geoms = [];
  let cap = 0, index = null;
  function free() { this.array = null; }
  function grow(q) {
    cap = Math.max(q, 1 << 17);
    const idx = cap * 4 > 65535 ? new Uint32Array(cap * 6) : new Uint16Array(cap * 6);
    for (let k = 0; k < cap; k++) {
      const b = k * 4, o = k * 6;
      idx[o] = b; idx[o + 1] = b + 1; idx[o + 2] = b + 2; idx[o + 3] = b; idx[o + 4] = b + 2; idx[o + 5] = b + 3;
    }
    index = new BufferAttribute(idx, 1);
    for (const g of geoms) g.setIndex(index);
  }
  return {
    add(g) {
      if (g.userData.quads > cap) grow(Math.ceil(g.userData.quads * 1.25));
      geoms.push(g);
      g.setIndex(index);
      g.setDrawRange(0, g.userData.quads * 6);
      g.attributes.position.data.onUpload(free);
      g.attributes.color.onUpload(free);
      g.attributes.lpos?.data.onUpload(free);
    },
    get bytes() { return index ? index.array.byteLength : 0; },
  };
}

/** Grid solidity test (ground/building column or floating segment). */
function gridSolid(L) {
  const { terr, top, cb, ct } = L;
  return (i, j, z) => {
    if (i < 0 || j < 0 || i >= N || j >= N) return false;
    const k = j * N + i;
    return z < Math.max(terr[k], top[k]) || (ct[k] > 0 && z >= cb[k] && z < ct[k]);
  };
}

// Apple fruit falls with the leaves (BARE_WN, material.js uBare).
function propsGeometry(props, L, B, fruit) {
  const set = new Map();
  const key = (i, j, z) => (z * N + j) * N + i;
  for (const [i, j, z, c] of props) set.set(key(i, j, z), c);
  const grid = gridSolid(L);
  const solid = (i, j, z) => set.has(key(i, j, z)) || grid(i, j, z);
  for (const [kk, c] of set) {
    const i = kk % N, j = Math.floor(kk / N) % N, z = Math.floor(kk / (N * N));
    const X0 = wx(i), X1 = X0 + 1, Z0 = wz(j), Z1 = Z0 - 1, z1 = z + 1, wn = c === fruit ? BARE_WN : 0;
    if (!solid(i, j, z + 1)) B.quad(X0, z1, Z0, X1, z1, Z0, X1, z1, Z1, X0, z1, Z1, 4, c, wn);
    if (!solid(i + 1, j, z)) B.quad(X1, z, Z0, X1, z, Z1, X1, z1, Z1, X1, z1, Z0, 0, c, wn);
    if (!solid(i - 1, j, z)) B.quad(X0, z, Z1, X0, z, Z0, X0, z1, Z0, X0, z1, Z1, 1, c, wn);
    if (!solid(i, j + 1, z)) B.quad(X1, z, Z1, X0, z, Z1, X0, z1, Z1, X1, z1, Z1, 2, c, wn);
    if (!solid(i, j - 1, z)) B.quad(X0, z, Z0, X1, z, Z0, X1, z1, Z0, X0, z1, Z0, 3, c, wn);
  }
  return B.finish();
}

// Hand-made voxel model (meta.models entry): a Uint8 palette-index volume,
// flat index (zz * sy + y) * sx + x, voxel (x, y, zz) in grid cell
// (i + x, j + y) at height z + zz. Faces against the model itself or the
// column grid are culled; the rest is greedy-merged per slice. L = null: a
// turned volume (meta.models[].rot, {x, y, a, z, ...} framed like a house
// tile) into a TileBuilder, in tile-local corners (X = x, Z = -y); its faces
// are culled against itself only.
function modelGeometry(model, L, B) {
  const { sx, sy, sz, vol } = model, mi = model.i ?? 0, mj = model.j ?? 0, mz = model.z;
  if (vol.length < sx * sy * sz) throw new Error(`model ${model.name ?? "(turned)"}: ${vol.length} bytes, expected ${sx * sy * sz}`);
  const dims = [sx, sy, sz];
  const grid = L ? gridSolid(L) : () => false;
  const at = (x, y, zz) => vol[(zz * sy + y) * sx + x];
  const filled = (x, y, zz) => (x >= 0 && y >= 0 && zz >= 0 && x < sx && y < sy && zz < sz && at(x, y, zz) !== 0) || grid(mi + x, mj + y, mz + zz);
  // Model voxel -> world (or tile-local) corner.
  const W = L
    ? (x, y, zz, out, o) => { out[o] = wx(mi + x); out[o + 1] = mz + zz; out[o + 2] = wz(mj + y); }
    : (x, y, zz, out, o) => { out[o] = x; out[o + 1] = mz + zz; out[o + 2] = -y; };
  if (!L) B.setTile(model);
  const c = new Float64Array(12);
  const v = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const ua = (axis + 1) % 3, va = (axis + 2) % 3;
    const du = dims[ua], dv = dims[va];
    const keys = new Int32Array(du * dv), used = new Uint8Array(du * dv);
    for (const sgn of [1, -1]) {
      // Face index and world normal for this direction.
      const face = axis === 0 ? (sgn > 0 ? 0 : 1) : axis === 1 ? (sgn > 0 ? 2 : 3) : sgn > 0 ? 4 : 5;
      const nrm = axis === 0 ? [sgn, 0, 0] : axis === 1 ? [0, 0, -sgn] : [0, sgn, 0];
      for (let a = 0; a < dims[axis]; a++) {
        let any = false;
        for (let vv = 0; vv < dv; vv++) for (let uu = 0; uu < du; uu++) {
          v[axis] = a; v[ua] = uu; v[va] = vv;
          const col = at(v[0], v[1], v[2]);
          let key = -1;
          if (col) {
            v[axis] += sgn;
            if (!filled(v[0], v[1], v[2])) { key = col; any = true; }
          }
          keys[vv * du + uu] = key;
        }
        if (!any) continue;
        const plane = sgn > 0 ? a + 1 : a;
        greedy(keys, du, dv, (u0, v0, uw, vh, col) => {
          const corners = [[u0, v0], [u0 + uw, v0], [u0 + uw, v0 + vh], [u0, v0 + vh]];
          corners.forEach(([uu, vv], q) => { v[axis] = plane; v[ua] = uu; v[va] = vv; W(v[0], v[1], v[2], c, q * 3); });
          // Flip the winding if it faces the wrong way.
          const e1x = c[3] - c[0], e1y = c[4] - c[1], e1z = c[5] - c[2], e2x = c[6] - c[0], e2y = c[7] - c[1], e2z = c[8] - c[2];
          const dot = (e1y * e2z - e1z * e2y) * nrm[0] + (e1z * e2x - e1x * e2z) * nrm[1] + (e1x * e2y - e1y * e2x) * nrm[2];
          if (dot > 0) B.quad(c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7], c[8], c[9], c[10], c[11], face, col);
          else B.quad(c[0], c[1], c[2], c[9], c[10], c[11], c[6], c[7], c[8], c[3], c[4], c[5], face, col);
        }, used);
      }
    }
  }
  return B.finish();
}

// Level for a cell size of ppu screen px, from level cur with hysteresis
// (cur < 0: none).
function levelFor(ppu, cur, levels) {
  if (LOD_PIN >= 0) return Math.min(LOD_PIN, levels - 1);
  if (cur < 0) { let l = 0; while (l < levels - 1 && ppu < LEVEL_PX[l]) l++; return l; }
  let l = cur;
  while (l < levels - 1 && ppu < LEVEL_PX[l] * (1 - HYST)) l++;
  while (l > 0 && ppu > LEVEL_PX[l - 1] * (1 + HYST)) l--;
  return l;
}

/**
 * Meshes the scene into `scene`: grid chunks (workers), props and models
 * (here; decodes each model's volume into model.vol, which landmarks
 * picking reuses). Resolves once the start view can be drawn; the other
 * levels keep arriving (terrain.done). view = { ppu, footprint, cam } of the
 * start view; onProgress(0..1) as its chunks come in.
 */
export async function buildTerrain({ meta, L, scene, mat, view, onProgress = () => {} }) {
  const t0 = performance.now();
  startMeshWorkers();
  const opts = { n: N, U, palette: meta.palette, pal: meta.pal, tileLayers: meta.tile_layers };
  const CHUNK = chunkSize(U), nc = Math.ceil(N / CHUNK);
  const levels = LOD_ON && lodOk(N, U) ? LOD_FACTORS.length : 1;
  let layers = { ...L }; // main.js drops the layers it no longer needs from L; ours go once all is meshed
  // House tiles, each with the offset of its layers in meta.tileBytes.
  const tileSize = (t) => meta.tile_layers.length * t.w * t.h;
  const withOffsets = (ts) => { let off = 0; return ts.map((t) => { const o = { ...t, off }; off += tileSize(t); return o; }); };
  let tiles = null;
  if (TILES_ON && meta.tiles?.length && meta.tileBytes && L.tile_lo && L.tile_hi) tiles = withOffsets(meta.tiles);
  else for (const k of TILE_MARK) delete layers[k];
  const turned = TILES_ON && (meta.models || []).some((m) => m.rot);
  const tmat = tiles || turned ? voxelMaterial({ local: true, uniforms: mat.userData.uniforms }) : null;
  const index = sharedIndex();
  // Shadow pass: drops the bare crowns too (material.js uBare).
  const depthMat = voxelDepthMaterial(mat.userData.uniforms);
  const meshes = Array.from({ length: levels }, () => new Array(nc * nc)); // undefined: not built yet, null: empty
  const stats = { quads: [0, 0, 0], bytes: 0 };
  let dirty = true, mainLevel = -1, shadowLevel = -1, shadowCoarse = false;
  const show = new Array(nc * nc).fill(null), cast = new Array(nc * nc).fill(null);
  // Nearest ready level to l (finer first on a tie); null if none or empty.
  const ready = (q, l) => {
    for (let d = 0; d < levels; d++) {
      for (const k of [l - d, l + d]) {
        if (k < 0 || k >= levels) continue;
        const m = meshes[k][q];
        if (m !== undefined) return m;
      }
    }
    return null;
  };

  const newMesh = (r, material, level) => {
    const g = toGeometry(r);
    index.add(g);
    const m = new Mesh(g, material);
    m.castShadow = m.receiveShadow = true;
    m.customDepthMaterial = depthMat;
    m.matrixAutoUpdate = false;
    m.userData.lod = level;
    stats.quads[level] += r.quads;
    stats.bytes += quadBytes(g);
    return m;
  };
  // r: the chunk's grid geometry, tr: its house tiles'.
  function add(cj, ci, level, r, tr = null) {
    let m = r ? newMesh(r, mat, level) : null;
    if (tr) {
      const t = newMesh(tr, tmat, level);
      if (m) m.add(t); else m = t;
    }
    if (m) {
      m.visible = false;
      scene.add(m);
    }
    const q = cj * nc + ci;
    meshes[level][q] = m;
    // Redraw only if this changes what the chunk shows or casts.
    if (mainLevel < 0 || ready(q, mainLevel) !== show[q] || ready(q, shadowLevel) !== cast[q]) dirty = true;
  }

  // Props and models: always shown, at every level.
  const glow = glowClasser(meta.pal), snow = snowClasser(meta.pal);
  const extra = [];
  let extraBytes = 0;
  const addExtra = (r, material = mat) => {
    if (!r) return;
    const g = toGeometry(r);
    index.add(g);
    const m = new Mesh(g, material);
    m.castShadow = m.receiveShadow = true;
    m.customDepthMaterial = depthMat;
    scene.add(m);
    extra.push(r.quads);
    extraBytes += quadBytes(g);
  };

  // ---- jobs: (chunk row, level, chunk columns). First the coarsest level
  // everywhere and the start view's level on the chunks it shows (with a
  // chunk of margin), then everything else.
  const want = levelFor(view.ppu, -1, levels);
  let ci0 = 0, ci1 = nc - 1, cj0 = 0, cj1 = nc - 1;
  if (view.footprint) {
    const is = view.footprint.map((p) => p[0]), js = view.footprint.map((p) => p[1]);
    const clampC = (v) => Math.max(0, Math.min(nc - 1, Math.floor(v / CHUNK)));
    ci0 = clampC(Math.min(...is)) - 1; ci1 = clampC(Math.max(...is)) + 1;
    cj0 = clampC(Math.min(...js)) - 1; cj1 = clampC(Math.max(...js)) + 1;
  }
  const all = Array.from({ length: nc }, (_, ci) => ci);
  const shown = all.filter((ci) => ci >= ci0 && ci <= ci1);
  const first = [], later = [];
  const top = levels - 1;
  for (let cj = 0; cj < nc; cj++) {
    first.push({ cj, level: top, cis: all });
    const inView = cj >= cj0 && cj <= cj1;
    if (want !== top && inView) first.push({ cj, level: want, cis: shown });
    for (let l = 0; l < top; l++) {
      const cis = l === want && inView ? all.filter((ci) => !shown.includes(ci)) : all;
      if (cis.length) later.push({ cj, level: l, cis });
    }
  }
  // Nearest the start view's level first.
  later.sort((a, b) => Math.abs(a.level - want) - Math.abs(b.level - want));
  const firstChunks = first.reduce((s, j) => s + j.cis.length, 0);
  let firstGot = 0;
  const got = (job, cj, ci, level, r, tr) => {
    add(cj, ci, level, r, tr);
    if (job.first) onProgress(++firstGot / firstChunks);
  };
  for (const j of first) j.first = true;

  let resolveFirst, resolveDone;
  const firstP = new Promise((r) => (resolveFirst = r));
  const done = new Promise((r) => (resolveDone = r));
  const timing = { first: 0, done: 0 };

  // Main-thread meshing: the fallback, and recovery if a worker fails.
  // Chunk by chunk, yielding every ~12 ms so the page stays responsive.
  async function onMain(jobs) {
    const band = { J0: 0, J1: N, layers }, meshers = new Map(); // all rows are here
    const tm = tiles && tileMesher(tiles, meta.tileBytes, meta.tile_layers, opts);
    let slice = performance.now();
    for (const job of jobs) {
      const key = job.level;
      if (!meshers.has(key)) meshers.set(key, bandMesher(band, job.level, opts));
      for (const ci of job.cis) {
        if (meshes[job.level][job.cj * nc + ci] !== undefined) continue;
        got(job, job.cj, ci, job.level, meshers.get(key)(ci, job.cj), tm ? tm(ci, job.cj, job.level) : null);
        if (performance.now() - slice > 12) {
          await new Promise((r) => setTimeout(r));
          slice = performance.now();
        }
      }
      if (job.first && firstGot >= firstChunks) resolveFirst();
    }
  }

  function onWorkers() {
    const P = pool.length, jobs = [...first, ...later];
    let open = jobs.length, failed = false;
    jobs.forEach((j, id) => (j.id = id));
    const firstOpen = new Set(first.map((j) => j.id));
    const finish = () => {
      for (const w of pool) w.terminate();
      pool = null;
      timing.done = performance.now() - t0;
      resolveDone();
    };
    const fail = async (e) => {
      if (failed) return;
      failed = true;
      console.error("mesh worker failed, meshing the rest on the main thread:", e);
      for (const w of pool) w.terminate();
      pool = null;
      await onMain(jobs);
      resolveFirst();
      timing.done = performance.now() - t0;
      resolveDone();
    };
    pool.forEach((w) => {
      w.onerror = (e) => { e.preventDefault?.(); fail(e.message || e); };
      w.onmessageerror = fail;
      w.onmessage = ({ data }) => {
        if (failed) return;
        const job = jobs[data.job];
        if (!data.done) { got(job, data.cj, data.ci, data.level, data.g, data.tg); return; }
        if (firstOpen.delete(job.id) && !firstOpen.size) { timing.first = performance.now() - t0; resolveFirst(); }
        if (!--open) finish();
      };
      w.postMessage({ init: opts });
    });
    // Rows round-robin over the workers; each gets its rows' layer bands
    // once (transferred) and then its jobs, the first ones first.
    const owner = (cj) => pool[cj % P];
    // House tiles by chunk row (of their centre), each row's layer bytes
    // copied out for its worker.
    const rowTiles = Array.from({ length: nc }, () => []);
    for (const t of tiles || []) rowTiles[tileChunk(t, CHUNK, nc)[1]].push(t);
    for (let cj = 0; cj < nc; cj++) {
      const band = bandFor(layers, N, U, cj * CHUNK, Math.min(N, (cj + 1) * CHUNK), tiles ? TILE_MARK : []);
      band.cj = cj;
      const transfer = Object.values(band.layers).map((a) => a.buffer);
      if (rowTiles[cj].length) {
        const list = withOffsets(rowTiles[cj]), last = list.at(-1);
        const bytes = new Uint8Array(last.off + tileSize(last));
        rowTiles[cj].forEach((t, q) => bytes.set(meta.tileBytes.subarray(t.off, t.off + tileSize(t)), list[q].off));
        band.tiles = { list, bytes };
        transfer.push(bytes.buffer);
      }
      owner(cj).postMessage({ band }, transfer);
      for (const j of first) if (j.cj === cj) owner(cj).postMessage({ job: j.id, cj, level: j.level, cis: j.cis });
    }
    for (const j of later) owner(j.cj).postMessage({ job: j.id, cj: j.cj, level: j.level, cis: j.cis });
  }

  if (pool && pool.length) onWorkers();
  else {
    onMain(first).then(() => {
      timing.first = performance.now() - t0;
      return onMain(later);
    }).then(() => { timing.done = performance.now() - t0; resolveDone(); });
  }

  // Meanwhile, here: props and models.
  addExtra(propsGeometry(meta.props, L, new Builder(meta.palette, glow, snow), meta.pal.apple_fruit));
  for (const model of meta.models || []) {
    try {
      model.vol = await gunzip(base64Bytes(model.data));
      delete model.data;
      if (model.rot?.data) {
        model.rot.vol = await gunzip(base64Bytes(model.rot.data));
        delete model.rot.data;
      }
      if (turned && model.rot) addExtra(modelGeometry(model.rot, null, new TileBuilder(meta.palette, glow, N, snow)), tmat);
      else addExtra(modelGeometry(model, L, new Builder(meta.palette, glow, snow)));
    } catch (e) { console.error(e); }
  }
  await firstP;
  // A task later: landmarks (set up right after the first level) copies the
  // tile layers its hover shells need.
  done.then(() => setTimeout(() => { layers = null; delete meta.tileBytes; }));

  // ---- level selection
  function update(ppu) {
    const ml = levelFor(ppu, mainLevel, levels);
    const sc = shadowCoarse ? ppu < SHADOW_PX * (1 + HYST) : ppu < SHADOW_PX * (1 - HYST);
    if (ml === mainLevel && sc === shadowCoarse && !dirty) return false;
    mainLevel = ml; shadowCoarse = sc; dirty = false;
    const sl = (shadowLevel = sc ? Math.min(levels - 1, ml + 1) : ml);
    for (let q = 0; q < nc * nc; q++) {
      const a = ready(q, ml), b = ready(q, sl);
      if (show[q] && show[q] !== a) show[q].visible = false;
      show[q] = a; cast[q] = b;
      if (a) a.visible = true;
    }
    return true;
  }
  // Shadow pass: the casters' level in, the main pass's out (and back).
  function shadowSwap(on) {
    for (let q = 0; q < show.length; q++) {
      if (show[q] === cast[q]) continue;
      if (show[q]) show[q].visible = !on;
      if (cast[q]) cast[q].visible = on;
    }
  }

  // Upload hidden geometry while idle, nearest the current level first, so
  // a level switch doesn't stall on uploads and the CPU copies can go.
  let upScene = null, upTarget = null, upCam = null;
  function idle(renderer, budget = 8e6) {
    if (mainLevel < 0) return;
    const todo = [];
    for (let l = 0; l < levels; l++) for (const c of meshes[l]) if (c) for (const m of parts(c)) if (!m.userData.up && m.geometry.attributes.position.array) todo.push(m);
    if (!todo.length) return;
    todo.sort((a, b) => Math.abs(a.userData.lod - mainLevel) - Math.abs(b.userData.lod - mainLevel));
    if (!upScene) {
      upScene = new Scene();
      upScene.overrideMaterial = new MeshBasicMaterial();
      upTarget = new WebGLRenderTarget(1, 1);
      upCam = view.cam;
    }
    let bytes = 0;
    const proxies = [];
    for (const m of todo) {
      if (bytes > budget) break;
      const p = new Mesh(m.geometry, upScene.overrideMaterial);
      p.frustumCulled = false;
      upScene.add(p);
      proxies.push(p);
      m.userData.up = true;
      bytes += quadBytes(m.geometry);
    }
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(upTarget);
    renderer.render(upScene, upCam);
    renderer.setRenderTarget(prev);
    for (const p of proxies) upScene.remove(p);
  }

  return {
    update, shadowSwap, idle, done, timing, depthMat,
    get level() { return mainLevel; },
    get levels() { return levels; },
    /** Quads of the full-detail scene (grid level 0 with the house tiles, props, models). */
    get quads() { return stats.quads[0] + extra.reduce((a, b) => a + b, 0); },
    get levelQuads() { return stats.quads.slice(0, levels); },
    get bytes() { return stats.bytes + extraBytes + index.bytes; },
  };
}
