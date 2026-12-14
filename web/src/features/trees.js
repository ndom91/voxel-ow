// Bare deciduous trees in winter (core/season.js isBare: 15 November to
// 10 April, village date). The crowns stay in the chunk meshes and drop out
// in the shader (material.js uBare, faces flagged in mesh-core.js BARE_WN);
// a skeleton of branch voxels stands in their place:
//
// - Trunks are found once at load: tree-trunk columns (eave 255) in a
//   default, apple or birch trunk colour under a deciduous crown. The crown
//   runs from the trunk's top to the canopy top over it; its reach is
//   measured along 8 rays through the deciduous canopy, clamped per species
//   and to 0.6 of the distance to the nearest other trunk.
// - Per trunk (hash of its cell): the trunk goes on up, 3-5 face-connected
//   limbs fan out and up to about 80% of the reach, each with 2-4 twigs.
//   Apples are low and wide, birches keep their banded white trunk with
//   white limbs and dark twigs.
// - Meshed lazily the first time the trees are bare, in batches of the map
//   (BATCHES), in two variants: "fine" (limbs and twigs) at full detail,
//   "coarse" (trunk and limbs only) at the coarse LOD levels. Vertical runs
//   merge into one quad per side.
import { BufferAttribute, Frustum, Matrix4, Mesh } from "three";
import { on } from "../core/events.js";
import { every, invalidate, onFrame } from "../core/frame.js";
import { N, U, wx, wz } from "../core/grid.js";
import { isBare } from "../core/season.js";
import { Builder, bareClasser, glowClasser, snowClasser } from "../render/mesh-core.js";
import { toGeometry } from "../render/mesher.js";

const TRUNK_EAVE = 255; // pipeline/build.py: the eave of a tree-trunk column
const BRANCH_RGB = [62, 45, 38]; // the board's dark branches
// Meshes per side of the map, per variant: few big ones when zoomed out
// (draw calls), smaller ones up close (fewer off-screen triangles).
const BATCHES = { coarse: 4, fine: 10 };
const DI = [1, -1, 0, 0], DJ = [0, 0, 1, -1];

// Per species, as fractions of the crown height (z) or the reach (r):
// trunk: how far up the trunk goes; limbs [min, max]; start / rise: limb
// foot and tip heights; reach: limb tip distance; twigs per limb; twigR,
// twigZ: twig length and rise; maxR: reach cap, metres.
const SPECIES = {
  default: { trunk: 0.75, limbs: [3, 5], start: [0.1, 0.45], rise: [0.6, 0.92], reach: [0.7, 0.85], twigs: [2, 3], twigR: [0.3, 0.45], twigZ: [0.05, 0.2], maxR: 8 },
  apple: { trunk: 0.3, limbs: [4, 5], start: [0, 0.15], rise: [0.45, 0.8], reach: [0.75, 0.9], twigs: [2, 3], twigR: [0.3, 0.45], twigZ: [0.1, 0.25], maxR: 3.5 },
  birch: { trunk: 0.9, limbs: [4, 6], start: [0.3, 0.7], rise: [0.65, 0.95], reach: [0.6, 0.8], twigs: [3, 4], twigR: [0.35, 0.55], twigZ: [-0.12, 0.05], maxR: 2.5 },
};

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deciduous trunks of the world layers: [{ i, j, z0, zt, kind, reach[8], R }]. */
function findTrunks(L, pal) {
  const { terr, top, eave, wall, ct, cc } = L;
  const bare = bareClasser(pal);
  const KIND = new Map([[pal.trunk, "default"], [pal.apple_trunk, "apple"], [pal.birch_trunk, "birch"]]);
  const all = [], trees = [];
  for (let k = 0; k < N * N; k++) {
    if (eave[k] !== TRUNK_EAVE || top[k] <= terr[k]) continue;
    const i = k % N, j = (k - i) / N;
    all.push(i, j);
    const kind = KIND.get(wall[k]);
    if (kind && ct[k] > top[k] && bare[cc[k]]) trees.push({ i, j, z0: top[k], zt: ct[k], kind, terr: terr[k] });
  }
  // Nearest other trunk (any species), through 16-cell buckets.
  const B = 16, nb = Math.ceil(N / B), buckets = new Map();
  for (let q = 0; q < all.length; q += 2) {
    const key = Math.floor(all[q + 1] / B) * nb + Math.floor(all[q] / B);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(all[q], all[q + 1]);
  }
  for (const t of trees) {
    let nn = Infinity;
    const bi = Math.floor(t.i / B), bj = Math.floor(t.j / B);
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const list = buckets.get((bj + b) * nb + bi + a) || [];
      for (let p = 0; p < list.length; p += 2) {
        const d = Math.hypot(list[p] - t.i, list[p + 1] - t.j);
        if (d > 0 && d < nn) nn = d;
      }
    }
    const cap = Math.min(SPECIES[t.kind].maxR * U, Math.max(3, 0.6 * nn));
    t.reach = new Float32Array(8);
    let sum = 0;
    for (let d = 0; d < 8; d++) {
      const a = (d * Math.PI) / 4, ca = Math.cos(a), sa = Math.sin(a);
      let s = 1;
      for (; s <= cap; s++) {
        const i = Math.round(t.i + s * ca), j = Math.round(t.j + s * sa);
        if (i < 0 || j < 0 || i >= N || j >= N) break;
        const m = j * N + i;
        if (!ct[m] || !bare[cc[m]]) break;
      }
      t.reach[d] = Math.max(1, s - 1);
      sum += t.reach[d];
    }
    t.R = sum / 8;
  }
  return trees;
}

// Stroke flags: TRUNK (vertical, in bark colour), COARSE (also drawn by the
// coarse variant: the trunk and the first COARSE_LIMBS limbs). The fine
// variant draws every stroke.
const TRUNK = 1, COARSE = 2, COARSE_LIMBS = 3;

/**
 * Skeleton of one tree as strokes [x0, y0, z0, x1, y1, z1, colour, flags]:
 * x, y in cells (float), z in voxels. Deterministic per trunk cell.
 */
function skeleton(t, col) {
  const sp = SPECIES[t.kind], rnd = rng(Math.imul(t.i, 73856093) ^ Math.imul(t.j, 19349663));
  const lerp = ([a, b]) => a + (b - a) * rnd();
  const ch = Math.max(4, t.zt - t.z0), zMax = t.zt;
  const cx = t.i + 0.5, cy = t.j + 0.5;
  const zTop = t.z0 + Math.max(1, Math.round(sp.trunk * ch));
  const out = [[cx, cy, t.z0, cx, cy, zTop, col[t.kind], TRUNK | COARSE]];
  const limbCol = t.kind === "birch" ? col.birch : col.branch;
  const nl = Math.floor(sp.limbs[0] + rnd() * (sp.limbs[1] - sp.limbs[0] + 1));
  const a0 = rnd() * 2 * Math.PI;
  for (let l = 0; l < nl; l++) {
    const a = a0 + (l * 2 * Math.PI) / nl + (rnd() - 0.5) * (Math.PI / nl);
    const d = (Math.round(a / (Math.PI / 4)) % 8 + 8) % 8;
    const r = Math.min(t.reach[d] * 1.2, t.R * 1.4) * lerp(sp.reach);
    const zs = Math.min(zTop - 1, t.z0 + Math.round(lerp(sp.start) * ch)) + 0.5;
    const ze = Math.min(zMax, t.z0 + lerp(sp.rise) * ch) + 0.5;
    const ex = cx + r * Math.cos(a), ey = cy + r * Math.sin(a);
    out.push([cx, cy, zs, ex, ey, ze, limbCol, l < COARSE_LIMBS ? COARSE : 0]);
    const nt = Math.floor(sp.twigs[0] + rnd() * (sp.twigs[1] - sp.twigs[0] + 1));
    for (let q = 0; q < nt; q++) {
      // The last twig carries the limb on; the others branch off along it.
      const f = q === nt - 1 ? 1 : 0.4 + 0.5 * rnd();
      const px = cx + (ex - cx) * f, py = cy + (ey - cy) * f, pz = zs + (ze - zs) * f;
      const ta = a + (q === nt - 1 ? 0.3 : 0.6 + 0.5 * rnd()) * (rnd() < 0.5 ? -1 : 1);
      const tr = lerp(sp.twigR) * t.R, tz = Math.min(zMax, pz + lerp(sp.twigZ) * ch + (q === nt - 1 ? 1 : 0));
      out.push([px, py, pz, px + tr * Math.cos(ta), py + tr * Math.sin(ta), tz, col.branch, 0]);
    }
  }
  // A leader out of the top of the trunk.
  if (t.kind !== "apple") {
    const a = rnd() * 2 * Math.PI, r = 0.25 * t.R;
    out.push([cx, cy, zTop - 0.5, cx + r * Math.cos(a), cy + r * Math.sin(a), zMax - 0.5, col.branch, 0]);
  }
  return out;
}

/** Fine variant: a stroke as face-connected 0.5 m voxels (one axis per step), so limbs read solid at any angle. */
function fineStroke([x0, y0, z0, x1, y1, z1, c, fl], put, bark) {
  if (fl & TRUNK) { for (let z = z0; z < z1; z++) put(Math.floor(x0), Math.floor(y0), z, bark(z)); return; }
  const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0)) * 2) || 1;
  let pi = Math.floor(x0), pj = Math.floor(y0), pz = Math.floor(z0);
  put(pi, pj, pz, c);
  for (let s = 1; s <= n; s++) {
    const f = s / n, vi = Math.floor(x0 + (x1 - x0) * f), vj = Math.floor(y0 + (y1 - y0) * f), vz = Math.floor(z0 + (z1 - z0) * f);
    if (vi !== pi) { pi = vi; put(pi, pj, pz, c); }
    if (vj !== pj) { pj = vj; put(pi, pj, pz, c); }
    if (vz !== pz) { pz = vz; put(pi, pj, pz, c); }
  }
}

/** Coarse variant: a stroke in 2 x 2-cell columns (8-connected steps), each
 *  spanning the voxels the stroke climbs over it. put takes column coordinates. */
function coarseStroke([x0, y0, z0, x1, y1, z1, c, fl], put) {
  const K = 2, bx = x0 / K, by = y0 / K, dx = x1 / K - bx, dy = y1 / K - by;
  const n = Math.max(1, Math.round(Math.max(Math.abs(dx), Math.abs(dy))));
  for (let s = 0; s <= n; s++) {
    const fa = Math.max(0, (s - 0.5) / n), fb = Math.min(1, (s + 0.5) / n);
    const za = Math.floor(z0 + (z1 - z0) * fa), zb = fl & TRUNK ? z1 - 1 : Math.floor(z0 + (z1 - z0) * fb);
    const i = Math.floor(bx + dx * (s / n)), j = Math.floor(by + dy * (s / n));
    for (let z = Math.min(za, zb); z <= Math.max(za, zb); z++) put(i, j, z, c);
  }
}

/** Index buffer for q quads (two triangles each). */
function quadIndex(q) {
  const idx = new Uint32Array(q * 6);
  for (let k = 0; k < q; k++) {
    const b = k * 4, o = k * 6;
    idx[o] = b; idx[o + 1] = b + 1; idx[o + 2] = b + 2; idx[o + 3] = b; idx[o + 4] = b + 2; idx[o + 5] = b + 3;
  }
  return new BufferAttribute(idx, 1);
}

export function setupTrees({ meta, L, scene, mat, clock, terrain, lighting, nav }) {
  const pal = meta.pal, BRANCH = meta.palette.length;
  const palette = [...meta.palette];
  palette[BRANCH] = BRANCH_RGB;
  const col = { branch: BRANCH, default: pal.trunk, apple: pal.apple_trunk, birch: pal.birch_trunk, band: pal.birch_band };
  const tFind = performance.now();
  const trees = findTrunks(L, pal);
  const findMs = performance.now() - tFind;
  const { terr, top } = L; // kept by main.js after setup
  const glow = glowClasser(pal), snow = snowClasser(pal);
  const u = mat.userData.uniforms;

  let built = null; // { fine: Mesh[], coarse: Mesh[] } once meshed
  let building = false, voxels = 0;
  let bare = false, fineShown = null;

  // Grid column height of cell (i, j) (ground, house, the trunk below), and
  // the lowest of a K x K block's (coarse columns).
  const hAt = (i, j) => { const k = j * N + i; return terr[k] > top[k] ? terr[k] : top[k]; };
  const hBlock = (i, j, K) => {
    let h = 255;
    for (let b = 0; b < K; b++) for (let a = 0; a < K; a++) h = Math.min(h, i + a < N && j + b < N ? hAt(i + a, j + b) : 0);
    return h;
  };

  // One variant of one batch: its trees' strokes as voxels in columns of
  // K x K cells (key (z * SK + lj) * SK + li), meshed with vertical runs of
  // one colour merged. The coarse variant has no bottom faces (seen from
  // above, sub-pixel).
  function meshBatch(strokes, bi, bj, S, coarse) {
    const K = coarse ? 2 : 1, SK = Math.ceil(S / K), i0 = bi * S, j0 = bj * S, vox = new Map();
    const inBatch = (li, lj) => li >= 0 && lj >= 0 && li < SK && lj < SK;
    const ground = (li, lj) => (K === 1 ? hAt(i0 + li, j0 + lj) : hBlock(i0 + li * K, j0 + lj * K, K));
    const put = (i, j, z, c) => {
      const li = i - i0 / K, lj = j - j0 / K;
      if (!inBatch(li, lj) || z < ground(li, lj) || z > 254) return;
      const key = (z * SK + lj) * SK + li;
      if (!vox.has(key)) vox.set(key, c);
    };
    for (const [st, bark] of strokes) {
      if (!coarse) fineStroke(st, put, bark);
      else if (st[7] & COARSE) coarseStroke(st, put);
    }
    const solid = (li, lj, z) => {
      if (inBatch(li, lj)) return vox.has((z * SK + lj) * SK + li) || z < ground(li, lj);
      const i = i0 + li * K, j = j0 + lj * K;
      return i >= 0 && j >= 0 && i < N && j < N && z < hBlock(i, j, K);
    };
    // Column order (lj, li, z), so vertical runs of one colour come in a row.
    const keys = Float64Array.from(vox.keys(), (key) => {
      const z = Math.floor(key / (SK * SK));
      return (key - z * SK * SK) * 256 + z;
    }).sort();
    const B = new Builder(palette, glow, snow);
    for (let q = 0; q < keys.length;) {
      const r = Math.floor(keys[q] / 256), z0 = keys[q] - r * 256, li = r % SK, lj = (r - li) / SK;
      const c = vox.get((z0 * SK + lj) * SK + li);
      let z1 = z0 + 1;
      q++;
      while (q < keys.length && keys[q] === r * 256 + z1 && vox.get((z1 * SK + lj) * SK + li) === c) { z1++; q++; }
      const X0 = wx(i0 + li * K), X1 = X0 + K, Z0 = wz(j0 + lj * K), Z1 = Z0 - K;
      if (!solid(li, lj, z1)) B.quad(X0, z1, Z0, X1, z1, Z0, X1, z1, Z1, X0, z1, Z1, 4, c);
      if (!coarse && !solid(li, lj, z0 - 1)) B.quad(X0, z0, Z0, X0, z0, Z1, X1, z0, Z1, X1, z0, Z0, 5, c);
      for (let d = 0; d < 4; d++) {
        let za = -1;
        for (let z = z0; z <= z1; z++) {
          const open = z < z1 && !solid(li + DI[d], lj + DJ[d], z);
          if (open && za < 0) za = z;
          if (open || za < 0) continue;
          if (d === 0) B.quad(X1, za, Z0, X1, za, Z1, X1, z, Z1, X1, z, Z0, 0, c);
          else if (d === 1) B.quad(X0, za, Z1, X0, za, Z0, X0, z, Z0, X0, z, Z1, 1, c);
          else if (d === 2) B.quad(X1, za, Z1, X0, za, Z1, X0, z, Z1, X1, z, Z1, 2, c);
          else B.quad(X0, za, Z0, X1, za, Z0, X1, z, Z0, X0, z, Z0, 3, c);
          za = -1;
        }
      }
    }
    if (!coarse) voxels += vox.size;
    const res = B.finish();
    if (!res) return null;
    const g = toGeometry(res);
    g.setIndex(quadIndex(res.quads));
    const m = new Mesh(g, mat);
    m.castShadow = m.receiveShadow = true;
    m.customDepthMaterial = terrain.depthMat;
    m.matrixAutoUpdate = false;
    m.userData.skeleton = true;
    m.visible = false;
    scene.add(m);
    return m;
  }

  // Lazily, the first time the trees are bare: a batch per task, so the page
  // stays responsive; the crowns drop once every batch is in.
  async function build() {
    building = true;
    const t0 = performance.now();
    let task = t0, maxTask = 0;
    // Strokes with their tree's bark colour (birches banded on the fine variant).
    const strokes = [];
    for (const t of trees) {
      const bark = t.kind === "birch" ? (z) => ((z - t.terr) % 3 === 2 ? col.band : col.birch) : () => col[t.kind];
      for (const st of skeleton(t, col)) strokes.push([st, bark, t]);
    }
    const out = { fine: [], coarse: [] };
    for (const v of ["coarse", "fine"]) {
      // By the batch of their trunk.
      const nb = BATCHES[v], S = Math.ceil(N / nb), byBatch = Array.from({ length: nb * nb }, () => []);
      for (const s of strokes) byBatch[Math.floor(s[2].j / S) * nb + Math.floor(s[2].i / S)].push(s);
      for (let b = 0; b < byBatch.length; b++) {
        if (!byBatch[b].length) continue;
        const m = meshBatch(byBatch[b], b % nb, Math.floor(b / nb), S, v === "coarse");
        if (m) out[v].push(m);
        maxTask = Math.max(maxTask, performance.now() - task);
        await new Promise((r) => setTimeout(r));
        task = performance.now();
      }
    }
    built = out;
    built.ms = performance.now() - t0;
    built.maxTask = maxTask;
    fineShown = null;
    apply();
  }

  function apply() {
    const want = isBare(clock.ms());
    if (want && !built) { if (!building) build(); return; }
    const fine = terrain.level === 0;
    if (want === bare && (!want || fine === fineShown)) return;
    bare = want;
    fineShown = want ? fine : null;
    u.uBare.value = bare ? 1 : 0;
    if (built) {
      for (const m of built.fine) m.visible = bare && fine;
      for (const m of built.coarse) m.visible = bare && !fine;
    }
    lighting.markShadowDirty();
    invalidate();
  }
  on("clock", apply);
  on("season", apply);
  every(60e3, apply);
  onFrame(() => { if (bare && (terrain.level === 0) !== fineShown) apply(); });
  apply();

  // ?debug numbers: triangles of what's drawn in the current view (meshes
  // shown and in the frustum), the skeletons' and the crowns' (which the
  // shader drops while bare, but are still sent).
  function drawn() {
    const f = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(nav.cam.projectionMatrix, nav.cam.matrixWorldInverse));
    let skel = 0, crowns = 0;
    scene.traverseVisible((m) => {
      if (!m.isMesh || !m.geometry.boundingSphere || !f.intersectsObject(m)) return;
      if (m.userData.skeleton) skel += m.geometry.index.count / 3;
      crowns += 2 * (m.geometry.userData.bare || 0);
    });
    return { skel, crowns };
  }
  function variant() {
    if (fineShown === null) return null;
    return fineShown ? "fine" : "coarse";
  }
  return {
    state: () => {
      const d = drawn();
      return {
        bare, trunks: trees.length, voxels, triangles: d.skel, crownTriangles: d.crowns, variant: variant(), findMs: Math.round(findMs),
        buildMs: built ? Math.round(built.ms) : null, maxTaskMs: built ? Math.round(built.maxTask) : null,
      };
    },
  };
}
