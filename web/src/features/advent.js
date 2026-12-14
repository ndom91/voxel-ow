// Advent (the winter board's item 5): a few lit houses and the village tree
// by the fountain beside St. Stephanus, only from the 1st Advent Sunday to
// 6 January (core/season.js). Small-town Germany: a bit under one house in three
// shows something, most of it small.
//
// - Houses (door runs in the flags layer, props/place.js doorRuns), each
//   hashed into one of: string lights under the street-facing eave (EAVE),
//   a Herrnhut star or a candle arch in one street window (WINDOW), or a lit
//   conifer or bush within 6 m of the door (GARDEN). Eaves and windows come
//   from the house tile (straight walls, meta.tiles) where the house has one,
//   else from the world layers; read once at setup, before data.js drops the
//   tile bytes. A gable door wall takes the long-side eave nearest a road.
// - The village tree: a 7 m voxel spruce (0.25 m voxels, red and gold
//   baubles) with warm-white lights and a gold star, on open ground beside
//   the fountain by the church.
// - When: from dusk (sun under DUSK_EL). Each house goes off at its own time
//   between 22:00 and 01:00; EARLY_SHARE of them come back from 06:00 until
//   sunrise. The tree: dusk to 01:00, 06:00 to sunrise.
// - Look: every bulb, star and candle is an unlit box in one InstancedMesh
//   (instance colours; a dull dot while off), plus an additive glow point per
//   light scaled with the lamp light (lighting.lamps). House lights show from
//   SHOW_PPU px per cell; the tree always.
// - Cost: nothing per frame but a few compares; colours are rewritten when a
//   house switches or the lamp light moves by a visible step.
// ?debug: owViewer.season (state(), force(kind)).
import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, Color, Group, InstancedMesh, Matrix4, MeshBasicMaterial,
  Points, PointsMaterial, Sprite, SpriteMaterial, SRGBColorSpace,
} from "three";
import { villageHour } from "../core/clock.js";
import { on } from "../core/events.js";
import { every, invalidate, onFrame } from "../core/frame.js";
import { N, U, inGrid, toWorld, vox } from "../core/grid.js";
import { forceSeason, isAdvent, seasonForced } from "../core/season.js";
import { tileLayers, wallCap } from "../render/mesh-core.js";
import { glowTexture } from "../render/sprites.js";
import { RAD } from "../core/util.js";
import { HOME } from "../view.js";
import { toCell } from "./buses/route.js";
import { decodeFootprint, inFootprint } from "./landmarks/pick.js";
import { greedyMesh } from "./props/models.js";
import { DI, DJ, doorRuns, hash } from "./props/place.js";
import { trafficMaterial } from "./traffic/index.js";

// ---- shares, colours, times
// Of all houses: eave 12%, window 13%; garden: 60% of the rest that have a
// bush by the door (about one in eight; no spruce stands that close), so about 5%.
const SHARE = { eave: 0.12, window: 0.13, garden: 0.6 };
const EAVE_WARM = 0.75; // eave houses in warm white; the rest multicolour
const STAR_SHARE = 0.5; // window houses with a Herrnhut star; the rest a candle arch
const WARM = [255, 210, 140];
const MULTI = [[236, 56, 48], [255, 206, 48], [60, 196, 90], [70, 126, 255]]; // the board's red, yellow, green, blue
const STAR = [255, 250, 232], CANDLE = [246, 238, 222], FLAME = [255, 186, 76], ARCH = [132, 88, 46];
const GOLD = [236, 186, 58], RED = [198, 36, 42];
const SPRUCE = [42, 80, 60], SPRUCE_TIP = [62, 108, 92], SPRUCE_DARK = [32, 64, 48], TRUNK = [92, 64, 40];
const OFF_DIM = 0.4; // an unlit bulb: this share of its colour (darker still at night)
const DUSK_EL = 2; // degrees: lights on while the sun is lower
const OFF_FROM = 22, OFF_SPAN = 3; // a house goes off at 22:00 + hash * 3 h (by 01:00)
const EARLY_SHARE = 0.15, MORNING = 6; // back on from 06:00 until sunrise
const TREE_OFF = 1; // the village tree: dusk to 01:00, 06:00 to sunrise
// Sizes (m).
const BULB_M = 0.25, BULB_STEP_M = 0.5, SAG_M = 0.08, HOOK_M = 1.5;
const EAVE_MAX_M = 14; // longest string of lights per house
const GARDEN_M = 6, GARDEN_MAX = 26; // tree or bush within this of the door; bulbs on it
const GLOW_SIZE = [0, 0.8, 1.8], GLOW_MIN_PX = [0, 5, 8]; // glow points (m, at least px): bulbs, window stars and candles
const STAR_GLOW_M = 3.2, TREE_HALO_M = 11;
// Zoom gate for the house lights: screen px per grid cell, with hysteresis.
const SHOW_PPU = 1.5, HIDE_PPU = 1.2;
// The village tree: beside the fountain (OSM node 11927150183) by St. Stephanus.
const FOUNTAIN = [50.2989203, 8.7511206];
const TREE_NEAR_M = 12, TREE_AT_M = 5; // search radius; preferred distance from the fountain
const TREE_H_M = 7, TREE_R_M = 2.2, TREE_VOX_M = 0.25;
const NOT_GROUND = /^(asphalt|road_line|parking|rail|ballast|water|pool|track)/;

// The facade layout of mesh-core.js facade() (windows in bays of PITCH cells
// centred on the wall), at the world's resolution.
function facadeSizes() {
  const WIN_W = vox(1);
  const PITCH = Math.max(WIN_W + 2, Math.round(2.5 * U));
  return { STOREY: vox(3), SILL: vox(0.9), WIN_H: Math.max(1, Math.floor(1.5 * U + 1e-6)), WIN_W, PITCH, WIN_A: Math.ceil((PITCH - WIN_W) / 2), BRACE: vox(2), FINE: U >= 2 };
}

// A grid frame: the world, or a house tile turned to its walls. Cells and
// heights are the world's; at(x, y) maps a frame point to a world cell.
function frame(L, w, h, at) {
  const inside = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
  const k = (x, y) => y * w + x;
  const bld = (x, y) => inside(x, y) && L.top[k(x, y)] > L.terr[k(x, y)];
  return { L, w, h, at, k, inside, bld, house: (x, y) => bld(x, y) && L.flags[k(x, y)] !== 0 };
}
function tileFrame(t, id, bytes, names) {
  const a = (t.a * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const f = frame(tileLayers(t, bytes, names, 0).L, t.w, t.h, (x, y) => [t.x + x * c - y * s, t.y + x * s + y * c]);
  f.id = id;
  f.local = (i, j) => { const dx = i - t.x, dy = j - t.y; return [dx * c + dy * s, -dx * s + dy * c]; };
  return f;
}

// Along-wall axis of a wall facing d, and the direction index of each way along it.
const axis = (d) => (d < 2 ? [0, 1, 2, 3] : [1, 0, 0, 1]); // [tx, ty, d of +t, d of -t]

// Exterior wall row of house cells through (x, y) facing d (open in front),
// grown alternately both ways from it up to max cells -> [[x, y], ...].
function wallRun(F, x, y, d, max) {
  const [tx, ty] = axis(d);
  const ok = (a, b) => F.house(a, b) && !F.bld(a + DI[d], b + DJ[d]);
  if (!ok(x, y)) return [];
  let lo = 0, hi = 0, grow = true;
  while (grow && hi - lo + 1 < max) {
    grow = false;
    if (ok(x + tx * (hi + 1), y + ty * (hi + 1))) { hi++; grow = true; }
    if (hi - lo + 1 < max && ok(x + tx * (lo - 1), y + ty * (lo - 1))) { lo--; grow = true; }
  }
  const run = [];
  for (let s = lo; s <= hi; s++) run.push([x + tx * s, y + ty * s]);
  return run;
}

/** Lights along the eave over a wall run facing d -> [{ p: [x, y, z] frame/world height }]. */
function eaveBulbs(F, run, d) {
  const { L } = F, [tx, ty] = axis(d), out = [];
  const step = BULB_STEP_M * U, n = Math.max(1, Math.round((run.length) / step));
  for (let q = 0; q < n; q++) {
    const s = (q + 0.5) * step, [cx, cy] = run[Math.min(run.length - 1, Math.floor(s))];
    const k = F.k(cx, cy), ox = cx + DI[d], oy = cy + DJ[d];
    // Under the overhang slab in front if there is one, else at the eave.
    const ko = F.inside(ox, oy) ? F.k(ox, oy) : -1;
    const slab = ko >= 0 && L.ct[ko] > L.terr[ko] && L.cb[ko] >= L.eave[k] - 2;
    const hang = slab ? L.cb[ko] : Math.min(L.eave[k], L.top[k]);
    const off = slab ? 0.6 : 0.15; // cells out from the wall face
    const frac = s - Math.floor(s);
    const sag = SAG_M * U * Math.sin(Math.PI * ((s / (HOOK_M * U)) % 1));
    const fx = cx + 0.5 + DI[d] * (0.5 + off) + tx * (frac - 0.5), fy = cy + 0.5 + DJ[d] * (0.5 + off) + ty * (frac - 0.5);
    out.push([fx, fy, hang - 0.7 * BULB_M * U - sag]);
  }
  return out;
}

export function setupAdvent(ctx) {
  const { meta, L, scene, mat, clock, lighting, nav } = ctx;
  if (!L.flags || !L.ground) return null;
  const t0 = performance.now();
  const pal = meta.pal || {}, names = Object.fromEntries(Object.entries(pal).map(([k, v]) => [v, k]));
  const W = frame(L, N, N, (x, y) => [x, y]);
  W.id = -1;
  const FS = facadeSizes(), CAP = wallCap(U);
  const roadId = new Uint8Array(256);
  for (const [n, v] of Object.entries(pal)) if (/^(asphalt|road_line)/.test(n)) roadId[v] = 1;

  // House tiles by index, made on demand (their layers are views into the bytes).
  const tiles = new Map();
  let offs = null;
  const tileOf = (i, j) => {
    if (!meta.tiles || !meta.tileBytes || !L.tile_lo || !L.tile_hi) return null;
    const id = L.tile_lo[j * N + i] + 256 * L.tile_hi[j * N + i] - 1;
    if (id < 0) return null;
    if (!offs) {
      let o = 0;
      offs = meta.tiles.map((t) => { const r = o; o += meta.tile_layers.length * t.w * t.h; return r; });
    }
    if (!tiles.has(id)) tiles.set(id, tileFrame({ ...meta.tiles[id], off: offs[id] }, id, meta.tileBytes, meta.tile_layers));
    return tiles.get(id);
  };

  // A house's door in the frame that draws it: the tile's door cell nearest
  // the world door (the run's first cell), else the world one.
  function doorIn(h) {
    const T = tileOf(h.i, h.j);
    if (!T) return { F: W, x: h.i, y: h.j, d: h.d };
    const [lx, ly] = T.local(h.x, h.y);
    let best = null, bd = 6;
    for (let y = Math.max(0, Math.floor(ly - 6)); y <= Math.min(T.h - 1, ly + 6); y++) {
      for (let x = Math.max(0, Math.floor(lx - 6)); x <= Math.min(T.w - 1, lx + 6); x++) {
        const f = T.L.flags[T.k(x, y)];
        if (!(f & 4)) continue;
        const dist = Math.hypot(x + 0.5 - lx, y + 0.5 - ly);
        if (dist < bd) { bd = dist; best = [x, y, (f >> 3) & 3]; }
      }
    }
    if (!best) return null;
    let [x, y, d] = best;
    const [tx, ty] = axis(d);
    while (T.inside(x - tx, y - ty) && T.L.flags[T.k(x - tx, y - ty)] & 4) { x -= tx; y -= ty; }
    return { F: T, x, y, d };
  }

  // Distance (cells) from a frame point straight out along d to a road, or Infinity.
  function roadAhead(F, x, y, d) {
    for (let s = 1; s < 60 * U; s++) {
      const [i, j] = F.at(x + 0.5 + DI[d] * s, y + 0.5 + DJ[d] * s).map(Math.floor);
      if (inGrid(i, j) && roadId[L.ground[j * N + i]]) return s;
    }
    return Infinity;
  }

  // The street eave: the door wall if the eave runs along it, else (a gable
  // end) the side wall whose front looks nearer a road.
  function eaveFor(F, x, y, d, seed) {
    const max = Math.round(EAVE_MAX_M * U);
    const run = wallRun(F, x, y, d, max);
    if (run.length < 2) return null;
    const tops = run.map(([a, b]) => F.L.top[F.k(a, b)]);
    if (Math.max(...tops) - Math.min(...tops) <= vox(1)) return { run, d };
    const [, , dp, dm] = axis(d);
    const sides = [[run[run.length - 1], dp], [run[0], dm]].map(([[a, b], sd]) => {
      const r = wallRun(F, a, b, sd, max);
      const mid = r[r.length >> 1] || [a, b];
      return { run: r, d: sd, road: roadAhead(F, mid[0], mid[1], sd) };
    }).filter((s) => s.run.length >= 2);
    if (!sides.length) return null;
    sides.sort((p, q) => p.road - q.road || (seed < 0.5 ? -1 : 1));
    return sides[0];
  }

  // A street window (ground or first floor) on the door wall -> its centre
  // { x, y, z } on the glass, or null. The bays are laid out as mesh-core.js does.
  function windowFor(F, x, y, d, seed) {
    const { L: T } = F, f0 = T.flags[F.k(x, y)];
    if (!(f0 & 1)) return null;
    const [tx, ty] = axis(d);
    let back = 0, fwd = 0;
    while (back < CAP && F.house(x - tx * (back + 1), y - ty * (back + 1))) back++;
    while (fwd < CAP && F.house(x + tx * (fwd + 1), y + ty * (fwd + 1))) fwd++;
    const len = back + fwd + 1, sx = x - tx * back, sy = y - ty * back;
    let lo = 0, hi = len - 1;
    if (f0 & 2 && FS.FINE && hi - lo - 2 * FS.BRACE >= FS.PITCH) { lo = FS.BRACE; hi = len - 1 - FS.BRACE; }
    const nb = Math.floor((hi - lo) / FS.PITCH), off = lo + ((hi - lo - nb * FS.PITCH) >> 1);
    const doorNear = (cx, cy) => {
      for (let s = -FS.WIN_W; s <= FS.WIN_W; s++) {
        const a = cx + tx * s, b = cy + ty * s;
        if (F.inside(a, b) && (T.flags[F.k(a, b)] & 4) && ((T.flags[F.k(a, b)] >> 3) & 3) === d) return true;
      }
      return false;
    };
    const spots = [];
    for (let b = 0; b < nb; b++) {
      const p0 = off + b * FS.PITCH + FS.WIN_A;
      const cells = Array.from({ length: FS.WIN_W }, (_, q) => [sx + tx * (p0 + q), sy + ty * (p0 + q)]);
      for (const fl of [0, 1]) {
        const good = cells.every(([a, c]) => {
          if (!F.house(a, c) || F.bld(a + DI[d], c + DJ[d])) return false;
          const k = F.k(a, c);
          if (!(T.flags[k] & 1) || (fl === 0 && doorNear(a, c))) return false;
          return T.terr[k] + fl * FS.STOREY + FS.SILL + FS.WIN_H <= T.eave[k] - 1;
        });
        if (good) spots.push({ cells, fl });
      }
    }
    if (!spots.length) return null;
    const { cells, fl } = spots[Math.floor(seed * spots.length)];
    const [a, c] = cells[0], k = F.k(a, c);
    const cx = a + 0.5 + tx * (FS.WIN_W - 1) / 2, cy = c + 0.5 + ty * (FS.WIN_W - 1) / 2;
    return { x: cx + DI[d] * 0.52, y: cy + DJ[d] * 0.52, z: T.terr[k] + fl * FS.STOREY + FS.SILL + FS.WIN_H / 2, d };
  }

  // A conifer (spruce canopy) or a bush within GARDEN_M of the door -> bulb
  // points on its crown, or null.
  const spruceC = new Set([pal.spruce, pal.spruce_top].filter((v) => v != null));
  const leafC = new Set(Object.entries(pal).filter(([n]) => /^leaf\d+$/.test(n)).map(([, v]) => v));
  const isSpruce = (k) => L.ct[k] > 0 && spruceC.has(L.cc[k]);
  const isBush = (k) => L.top[k] > L.terr[k] && L.eave[k] === L.terr[k] && leafC.has(L.roof[k]);
  function gardenFor(h) {
    const R = GARDEN_M * U, r = Math.ceil(R);
    let seedK = -1, bd = Infinity, spruce = false;
    for (let j = Math.floor(h.y) - r; j <= h.y + r; j++) for (let i = Math.floor(h.x) - r; i <= h.x + r; i++) {
      if (!inGrid(i, j)) continue;
      const k = j * N + i, dist = Math.hypot(i + 0.5 - h.x, j + 0.5 - h.y);
      if (dist > R) continue;
      const sp = isSpruce(k);
      if (!sp && !isBush(k)) continue;
      const score = sp ? dist : dist + 4 * U; // a spruce wins over a bush up to 4 m nearer
      if (score < bd) { bd = score; seedK = k; spruce = sp; }
    }
    if (seedK < 0) return null;
    const of = spruce ? isSpruce : isBush, lim = (spruce ? 3 : 2.5) * U;
    const si = seedK % N, sj = (seedK - si) / N;
    const blob = [], seen = new Set([seedK]), queue = [seedK];
    while (queue.length) {
      const k = queue.pop(), i = k % N, j = (k - i) / N;
      blob.push(k);
      for (let q = 0; q < 4; q++) {
        const a = i + DI[q], b = j + DJ[q], m = b * N + a;
        if (!inGrid(a, b) || seen.has(m) || Math.hypot(a - si, b - sj) > lim || !of(m)) continue;
        seen.add(m); queue.push(m);
      }
    }
    const pts = [];
    for (const k of blob) {
      const i = k % N, j = (k - i) / N, hv = hash(i, j, 41);
      const lo = spruce ? Math.max(L.cb[k], L.top[k]) : L.terr[k], hi = spruce ? L.ct[k] : L.top[k];
      const edge = [0, 1, 2, 3].find((q) => !seen.has((j + DJ[q]) * N + i + DI[q]));
      if (edge != null && hv < 0.5) {
        const z = lo + 0.3 + (hi - lo - 0.6) * hash(i, j, 43);
        pts.push([i + 0.5 + DI[edge] * 0.62, j + 0.5 + DJ[edge] * 0.62, z]);
      } else if (hv < 0.35) pts.push([i + 0.5, j + 0.5, hi + 0.15]);
    }
    if (pts.length < 4) return null;
    const order = (p) => hash(Math.round(p[0] * 4), Math.round(p[1] * 4), Math.round(p[2] * 4));
    pts.sort((p, q) => order(p) - order(q));
    return pts.slice(0, GARDEN_MAX);
  }

  // ---- lights: { p: world [x, y, z], s: [w, h, d] world units, c: rgb,
  // glow (0 none, 1 a bulb's, 2 a window's), owner (house index, -1 the tree) }
  const lights = [];
  const box = (F, [x, y, z], c, owner, glow = 1, s = BULB_M) => {
    const [i, j] = F.at(x, y), v = toWorld(i, j, z);
    lights.push({ p: [v.x, v.y, v.z], s: [s * U, s * U, s * U], c, glow, owner });
  };
  // A small shape in a window plane: offsets (u along the wall, z up) in metres.
  function windowShape(F, w, owner, star) {
    const [tx, ty] = axis(w.d);
    const at = (u, z) => [w.x + tx * u * U, w.y + ty * u * U, w.z + z * U];
    const put = (u, z, size, c, glow = 0) => box(F, at(u, z), c, owner, glow, size);
    if (star) {
      // Herrnhut star: a core with four points and four short diagonals.
      put(0, 0, 0.18, STAR, 2);
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) put(a * 0.17, b * 0.17, 0.11, STAR);
      for (const [a, b] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) put(a * 0.12, b * 0.12, 0.07, STAR);
    } else {
      // Schwibbogen: a wooden arch with five candles on the sill.
      const base = -0.55;
      put(0, base, 0.06, ARCH); // the foot (drawn as three blocks)
      put(-0.24, base, 0.06, ARCH); put(0.24, base, 0.06, ARCH);
      for (let q = -2; q <= 2; q++) {
        const u = q * 0.14, rise = 0.16 * Math.cos((q / 2.6) * (Math.PI / 2));
        put(u, base + 0.07 + rise / 2, 0.05, CANDLE);
        put(u, base + 0.13 + rise, 0.06, FLAME, q === 0 ? 2 : 0);
      }
      put(0, base + 0.3, 0.06, ARCH); put(-0.17, base + 0.26, 0.06, ARCH); put(0.17, base + 0.26, 0.06, ARCH);
    }
  }

  // Which decoration a house gets by its hashes, or null.
  function kindOf(h) {
    const u = hash(h.i, h.j, 31);
    if (u < SHARE.eave) return "eave";
    if (u < SHARE.eave + SHARE.window) return "window";
    if (hash(h.i, h.j, 67) < SHARE.garden) return "garden";
    return null;
  }

  const houses = doorRuns(L.flags), deco = [], counts = { eave: 0, window: 0, garden: 0 };
  const seen = new Set();
  for (const h of houses) {
    let kind = kindOf(h);
    if (!kind) continue;
    const seed = hash(h.i, h.j, 37);
    const pts = kind === "garden" && gardenFor(h);
    if (kind === "garden" && !pts) continue;
    const door = doorIn(h);
    if (!door) continue;
    const key = `${door.F.id}:${door.x},${door.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = deco.length, n0 = lights.length;
    if (pts) for (const p of pts) box(W, p, WARM, owner);
    if (kind === "eave") {
      const e = eaveFor(door.F, door.x, door.y, door.d, seed);
      const warm = hash(h.i, h.j, 53) < EAVE_WARM;
      if (e) eaveBulbs(door.F, e.run, e.d).forEach((p, q) => box(door.F, p, warm ? WARM : MULTI[q % MULTI.length], owner));
      else kind = "window"; // no eave to hang them from
    }
    if (kind === "window") {
      const w = windowFor(door.F, door.x, door.y, door.d, seed);
      if (w) windowShape(door.F, w, owner, hash(h.i, h.j, 47) < STAR_SHARE);
    }
    if (lights.length === n0) continue;
    counts[kind]++;
    deco.push({ kind, at: [Math.round(h.x), Math.round(h.y), h.d], off: OFF_FROM + OFF_SPAN * hash(h.i, h.j, 59), early: hash(h.i, h.j, 61) < EARLY_SHARE });
  }

  // ---- the village tree
  const tree = placeTree(meta, L, names);
  const treeGroup = new Group();
  if (tree) {
    const model = treeVoxels();
    const s = TREE_VOX_M * U;
    const treeMesh = new InstancedMesh(greedyMesh(model), trafficMaterial(mat, "props-voxel"), 1);
    const base = toWorld(tree.i, tree.j, tree.z);
    treeMesh.setMatrixAt(0, new Matrix4().makeScale(s, s, s).setPosition(base));
    treeMesh.castShadow = treeMesh.receiveShadow = true;
    treeMesh.computeBoundingSphere();
    treeGroup.add(treeMesh);
    const wp = ([x, y, z]) => [base.x + s * (x - model.sx / 2), base.y + s * z, base.z + s * (y - model.sy / 2)];
    const bulb = BULB_M * U * 0.9;
    for (const p of model.bulbs) lights.push({ p: wp(p), s: [bulb, bulb, bulb], c: WARM, glow: 1, owner: -1 });
    const top = wp(model.star);
    for (const [a, b, c, size] of [[0, 0, 0, 0.32], [1, 0, 0, 0.2], [-1, 0, 0, 0.2], [0, 1, 0, 0.22], [0, -1, 0, 0.2], [0, 0, 1, 0.2], [0, 0, -1, 0.2]]) {
      lights.push({ p: [top[0] + a * 0.3 * U, top[1] + b * 0.3 * U, top[2] + c * 0.3 * U], s: [size * U, size * U, size * U], c: GOLD, glow: 0, owner: -1 });
    }
    tree.star = top;
  }

  // ---- meshes: house lights (zoom-gated) and the tree's, glow points for each
  const root = new Group();
  root.name = "advent";
  root.visible = false;
  const houseGroup = new Group();
  houseGroup.visible = false;
  root.add(houseGroup, treeGroup);
  scene.add(root);
  const bulbMat = new MeshBasicMaterial({ color: 0xffffff });
  const glowTex = glowTexture([[0, "rgba(255,255,255,1)"], [0.22, "rgba(255,255,255,0.5)"], [1, "rgba(255,255,255,0)"]]);
  const cube = new BoxGeometry(1, 1, 1);
  function lightSet(list, parent) {
    if (!list.length) return null;
    const mesh = new InstancedMesh(cube, bulbMat, list.length);
    const m = new Matrix4();
    list.forEach((l, q) => mesh.setMatrixAt(q, m.makeScale(...l.s).setPosition(...l.p)));
    mesh.computeBoundingSphere();
    parent.add(mesh);
    // Glow points per size (GLOW_SIZE[kind] metres), coloured while on.
    const glows = [1, 2].map((kind) => {
      const of = list.filter((l) => l.glow === kind);
      if (!of.length) return null;
      const g = new BufferGeometry();
      g.setAttribute("position", new BufferAttribute(new Float32Array(of.flatMap((l) => l.p)), 3));
      g.setAttribute("color", new BufferAttribute(new Float32Array(of.length * 3), 3));
      const pm = new PointsMaterial({ map: glowTex, vertexColors: true, sizeAttenuation: false, transparent: true, depthWrite: false, blending: AdditiveBlending, fog: false });
      const points = new Points(g, pm);
      points.renderOrder = 5;
      parent.add(points);
      return { kind, of, points };
    }).filter(Boolean);
    return { list, mesh, glows };
  }
  const sets = [lightSet(lights.filter((l) => l.owner >= 0), houseGroup), lightSet(lights.filter((l) => l.owner < 0), treeGroup)].filter(Boolean);
  // The tree's halo and star glow (world-sized sprites).
  let halo = null, starGlow = null;
  if (tree) {
    const warmTex = glowTexture([[0, "rgba(255,226,160,0.9)"], [0.35, "rgba(255,200,120,0.35)"], [1, "rgba(255,180,90,0)"]]);
    const warmSprite = () => new Sprite(new SpriteMaterial({ map: warmTex, blending: AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
    halo = warmSprite();
    halo.position.copy(toWorld(tree.i, tree.j, tree.z + TREE_H_M * U * 0.45));
    halo.scale.set(TREE_HALO_M * U, TREE_HALO_M * U * 1.1, 1);
    starGlow = warmSprite();
    starGlow.position.set(...tree.star);
    starGlow.scale.set(STAR_GLOW_M * U, STAR_GLOW_M * U, 1);
    halo.renderOrder = starGlow.renderOrder = 5;
    treeGroup.add(halo, starGlow);
  }

  // ---- state
  let advent = false, dark = false, glowLevel = -1, painted = "", shown = false, ppuSeen = -1;
  const lit = new Uint8Array(deco.length);
  let treeOn = false;
  const col = new Color();
  function paint() {
    const night = lighting.night;
    const isOn = (l) => (l.owner < 0 ? treeOn : lit[l.owner] === 1);
    for (const set of sets) {
      set.list.forEach((l, q) => {
        const f = isOn(l) ? 1 : OFF_DIM * (1 - 0.7 * night);
        set.mesh.setColorAt(q, col.setRGB((l.c[0] / 255) * f, (l.c[1] / 255) * f, (l.c[2] / 255) * f, SRGBColorSpace));
      });
      set.mesh.instanceColor.needsUpdate = true;
      for (const { of, points } of set.glows) {
        const ga = points.geometry.attributes.color;
        of.forEach((l, q) => (isOn(l) ? col.setRGB(l.c[0] / 255, l.c[1] / 255, l.c[2] / 255, SRGBColorSpace) : col.setRGB(0, 0, 0)).toArray(ga.array, q * 3));
        ga.needsUpdate = true;
      }
    }
  }
  function refresh() {
    const ms = clock.ms();
    advent = isAdvent(ms);
    dark = lighting.sunEl < DUSK_EL;
    const h = villageHour(ms);
    let n = 0;
    deco.forEach((dc, q) => {
      const evening = h >= 12 ? h < dc.off : h + 24 < dc.off;
      lit[q] = advent && dark && (evening || (dc.early && h >= MORNING && h < 12)) ? 1 : 0;
      n += lit[q];
    });
    treeOn = advent && dark && !(h >= TREE_OFF && h < MORNING);
    const sig = `${advent}${treeOn}${lit.join("")}${Math.round(lighting.night * 20)}`;
    root.visible = advent;
    if (sig !== painted) { painted = sig; paint(); invalidate(); }
    return n;
  }
  on("clock", refresh);
  on("season", refresh);
  every(1000, refresh);
  refresh();

  onFrame(() => {
    if (!advent) return;
    if ((lighting.sunEl < DUSK_EL) !== dark) refresh();
    // Glows follow the lamp light; colours the night step.
    const gl = Math.round(lighting.lamps * 50) / 50;
    if (gl !== glowLevel) {
      glowLevel = gl;
      for (const s of sets) for (const { points } of s.glows) { points.material.opacity = 0.75 * gl; points.visible = gl > 0.01; }
      refresh();
      invalidate();
    }
    const hg = treeOn ? gl : 0;
    if (halo && halo.material.opacity !== 0.3 * hg) {
      halo.material.opacity = 0.3 * hg;
      starGlow.material.opacity = 0.9 * hg;
      halo.visible = starGlow.visible = hg > 0.01;
      invalidate();
    }
    const ppu = nav.pxPerUnit();
    if (Math.abs(ppu - ppuSeen) > 0.02) {
      ppuSeen = ppu;
      for (const s of sets) for (const { kind, points } of s.glows) points.material.size = Math.min(96, Math.max(GLOW_MIN_PX[kind], GLOW_SIZE[kind] * U * ppu));
      const want = shown ? ppu >= HIDE_PPU : ppu >= SHOW_PPU;
      if (want !== shown) { shown = houseGroup.visible = want; invalidate(); }
    }
  });

  const ms = performance.now() - t0;
  return {
    /** { advent, forced, houses: { eave, window, garden }, bulbs, on, tree, snowmen, ms } */
    state: () => ({
      advent, forced: seasonForced(),
      houses: { ...counts }, of: houses.length, bulbs: lights.length, on: refresh(), tree: tree ? { i: tree.i, j: tree.j, on: treeOn } : null,
      shown, snowmen: { placed: ctx.props?.snowmen?.length ?? 0, shown: Boolean(ctx.props?.meshes?.snowmen?.visible && ctx.props?.visible) }, ms: +ms.toFixed(1),
    }),
    /** Doors [i, j, direction] of the decorated houses of a kind ("eave" | "window" | "garden"), for screenshots. */
    where: (kind) => deco.filter((dc) => dc.kind === kind).map((dc) => dc.at),
    /** "advent" | "summer", or null for the calendar. */
    force: (kind) => forceSeason(kind),
  };
}

// Open, flat ground for the village tree within TREE_NEAR_M of the fountain:
// no building, canopy, road, water, landmark or the church model, in sight
// of the home view's camera (no roof between it and the tree's middle and
// top), nearest TREE_AT_M from the fountain. -> { i, j, z } (cell centre) or null.
function placeTree(meta, L, names) {
  const [fi, fj] = toCell(meta.geo, ...FOUNTAIN);
  const fps = (meta.landmarks || []).map((lm) => decodeFootprint(lm.fp)).filter(Boolean);
  const inModel = (i, j) => (meta.models || []).some((m) => i >= m.i && j >= m.j && i < m.i + m.sx && j < m.j + m.sy);
  const lamps = new Set((meta.props || []).map(([i, j]) => j * N + i));
  const rad = Math.ceil(TREE_R_M * U) + 1, near = TREE_NEAR_M * U;
  const free = (i, j) => {
    if (!inGrid(i, j)) return false;
    const k = j * N + i;
    if (L.top[k] > L.terr[k] || L.ct[k] || lamps.has(k) || inModel(i, j)) return false;
    if (NOT_GROUND.test(names[L.ground[k]] || "")) return false;
    return !fps.some((f) => inFootprint(f, i, j));
  };
  let best = null, bs = Infinity;
  for (let j = Math.floor(fj - near); j <= fj + near; j++) for (let i = Math.floor(fi - near); i <= fi + near; i++) {
    const dist = Math.hypot(i + 0.5 - fi, j + 0.5 - fj);
    if (dist > near) continue;
    const score = Math.abs(dist - TREE_AT_M * U);
    if (score >= bs) continue;
    let ok = true, lo = 255, hi = 0;
    for (let b = -rad; b <= rad && ok; b++) for (let a = -rad; a <= rad && ok; a++) {
      if (a * a + b * b > rad * rad) continue;
      if (!free(i + a, j + b)) ok = false;
      else { const t = L.terr[(j + b) * N + i + a]; lo = Math.min(lo, t); hi = Math.max(hi, t); }
    }
    if (ok && hi - lo <= 1 && inSight(L, i, j, hi)) { best = { i: i + 0.5, j: j + 0.5, z: hi }; bs = score; }
  }
  return best;
}

// Can the home view's camera see the tree at cell (i, j) on ground z, at 1.5, 3.5
// and 6 m up? Marches the cells towards the camera for 60 m.
function inSight(L, i, j, z) {
  const az = HOME.az * RAD, rise = Math.tan(HOME.el * RAD), di = Math.sin(az), dj = -Math.cos(az);
  return [1.5, 3.5, 6].every((m) => {
    for (let s = 1; s < 60 * U; s++) {
      const a = Math.floor(i + 0.5 + di * s), b = Math.floor(j + 0.5 + dj * s);
      if (!inGrid(a, b)) return true;
      const k = b * N + a;
      if (Math.max(L.top[k], L.ct[k]) > z + m * U + s * rise) return false;
    }
    return true;
  });
}

// The village tree at TREE_VOX_M voxels: a short trunk under five tiers of
// spruce, a few red and gold baubles on the surface, and where the lights
// and the star go. Local frame as props/models.js: x, y across, z up.
function treeVoxels() {
  const H = Math.round(TREE_H_M / TREE_VOX_M), R = TREE_R_M / TREE_VOX_M, rr = Math.ceil(R);
  const sx = 2 * rr + 1, sy = sx, sz = H, c = sx / 2;
  const vol = new Array(sx * sy * sz).fill(null);
  const set = (x, y, z, v) => { vol[(z * sy + y) * sx + x] = v; };
  const get = (x, y, z) => (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz ? vol[(z * sy + y) * sx + x] : null);
  const trunkH = 3, crownTop = H - 3, tiers = 5, tierH = (crownTop - trunkH) / tiers;
  for (let z = 0; z < trunkH + 1; z++) for (let y = rr - 1; y <= rr + 1; y++) for (let x = rr - 1; x <= rr + 1; x++) set(x, y, z, TRUNK);
  const radius = (z) => {
    const t = Math.min(tiers - 1e-6, (z - trunkH) / tierH), k = Math.floor(t), f = t - k;
    const rk = R * (1 - k / (tiers + 0.4));
    return Math.max(0.6, rk * (1 - 0.55 * f));
  };
  for (let z = trunkH; z < crownTop; z++) {
    const r = radius(z);
    for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      if (d > r) continue;
      const tip = d > r - 1.2 && (z === trunkH || radius(z - 1) < r); // the rim at a tier's foot
      if (tip) set(x, y, z, SPRUCE_TIP);
      else set(x, y, z, hash(x, y, z) < 0.12 ? SPRUCE_DARK : SPRUCE);
    }
  }
  for (let z = crownTop; z < H; z++) set(rr, rr, z, SPRUCE_TIP); // leader for the star
  // Surface voxels: baubles on some, lights just outside others.
  const bulbs = [];
  for (let z = trunkH + 1; z < crownTop; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
    if (!get(x, y, z) || (get(x + 1, y, z) && get(x - 1, y, z) && get(x, y + 1, z) && get(x, y - 1, z))) continue;
    const hv = hash(x, y, z + 101);
    const dx = x + 0.5 - c, dy = y + 0.5 - c, l = Math.hypot(dx, dy) || 1;
    if (hv < 0.05) set(x, y, z, hash(x, y, z + 7) < 0.5 ? RED : GOLD);
    else if (hv < 0.16) bulbs.push([x + 0.5 + (dx / l) * 0.7, y + 0.5 + (dy / l) * 0.7, z + 0.5]);
  }
  return { sx, sy, sz, vol, glow: new Map(), bulbs, star: [c, c, H + 0.6] };
}
