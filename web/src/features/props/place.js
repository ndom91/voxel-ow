// Where the street props go. Everything is chosen from the build (meta.ways,
// the layers, labels, landmark footprints) and position hashes, so the
// village looks the same on every load. Coordinates are fractional grid cells.
//
// - Parked cars: residential / living / unclassified streets, about one per
//   three houses (houses = door runs in the flags layer, each assigned to
//   its nearest road and side). Half on the kerb, outside the envelope the
//   moving cars use (traffic laneOff + half a car + 0.2 m), oriented with
//   the traffic on that side. Not within 10 m of a junction (7 m of a
//   footpath leaving the sidewalk), 15 m of a dead end (U-turns), 16 m of a
//   bus stop, 2 m of a door, nor on buildings, bushes, trunks, low
//   canopies, landmarks, water, pitches or fields.
// - Benches: around the churches, the civic places and the village square
//   label, facing the place; one beside each 3D bus stop at the back of the
//   pavement, facing the road. Off roads, out of the walking lanes.
// - Post boxes: at the back of the pavement near the Bürgerbüro and the
//   shop nearest to it.
// - Snowmen: 2-4 front lawns in front of a door (index.js shows them only
//   under a snow cover).
import { DI, DJ, FLAG_DOOR, doorDir } from "../../core/contract.js";
import { N, U } from "../../core/grid.js";
import { buildGraph, pointOn } from "../traffic/graph.js";

export const CAR_L = 4.0, CAR_W = 1.75; // m: the 16 x 7 voxel traffic car
const BENCH = [1.5, 0.5], BOX = [0.75, 0.5]; // m, length x depth
const SNOWMAN_M = 1; // m, square footprint
const PARK = new Set(["residential", "living_street", "unclassified"]);
const laneOff = (w) => Math.max(0.8, Math.min(2.0, w * 0.25)); // m, as traffic/index.js
const PASS_M = 0.2; // between a parked car and the side of a passing one
const JUNCTION_M = 10, WALK_JUNCTION_M = 7, DEAD_END_M = 15, BORDER_M = 12, STOP_M = 16, DOOR_M = 2, CAR_GAP_M = 5.4;
const HOUSE_ROAD_M = 25; // a door further than this from any road has no street
const PARK_OFFS = [4.5, 6.5, 2.5, 9, 11]; // m along the road from the house, tried both ways
const BUCKET = 32; // cells per spatial-index bucket

/** Integer position hash -> [0, 1). */
export function hash(a, b, c = 0) {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x2545f491);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// ---- spatial index of line segments / points
function index() { return new Map(); }
const key = (bi, bj) => bi * 4096 + bj;
function insert(idx, item, x0, y0, x1, y1) {
  for (let bi = Math.floor(x0 / BUCKET); bi <= Math.floor(x1 / BUCKET); bi++) {
    for (let bj = Math.floor(y0 / BUCKET); bj <= Math.floor(y1 / BUCKET); bj++) {
      const k = key(bi, bj), l = idx.get(k);
      if (l) l.push(item); else idx.set(k, [item]);
    }
  }
}
/** Does pred hold for any item in the buckets within rad of (x, y)? */
function anyNear(idx, x, y, rad, pred) {
  for (let bi = Math.floor((x - rad) / BUCKET); bi <= Math.floor((x + rad) / BUCKET); bi++) {
    for (let bj = Math.floor((y - rad) / BUCKET); bj <= Math.floor((y + rad) / BUCKET); bj++) {
      const l = idx.get(key(bi, bj));
      if (l) for (const it of l) if (pred(it)) return true;
    }
  }
  return false;
}
let segU = 0;
function segDist(s, x, y) {
  const dx = s.bx - s.ax, dy = s.by - s.ay, l2 = dx * dx + dy * dy;
  let u = l2 ? ((x - s.ax) * dx + (y - s.ay) * dy) / l2 : 0;
  u = u < 0 ? 0 : u > 1 ? 1 : u;
  segU = u;
  return Math.hypot(s.ax + u * dx - x, s.ay + u * dy - y);
}
function segments(g, extra) {
  const idx = index();
  for (const e of g.edges) {
    const p = e.pts;
    for (let q = 0; q < p.length / 2 - 1; q++) {
      const s = { ax: p[2 * q], ay: p[2 * q + 1], bx: p[2 * q + 2], by: p[2 * q + 3], e, q, ...extra(e) };
      insert(idx, s, Math.min(s.ax, s.bx), Math.min(s.ay, s.by), Math.max(s.ax, s.bx), Math.max(s.ay, s.by));
    }
  }
  return idx;
}

/** Points of a len x wid (m) rectangle centred on (ci, cj), long axis along
 *  unit (hx, hy), every ~step m, borders included -> flat [x, y, ...]. */
function rect(ci, cj, hx, hy, len, wid, step = 0.25) {
  const na = Math.max(1, Math.ceil(len / step)), nb = Math.max(1, Math.ceil(wid / step)), pts = [];
  for (let p = 0; p <= na; p++) for (let q = 0; q <= nb; q++) {
    const u = (-len / 2 + (len * p) / na) * U, v = (-wid / 2 + (wid * q) / nb) * U;
    pts.push(ci + hx * u - hy * v, cj + hy * u + hx * v);
  }
  return pts;
}

/** Fill a landmark footprint ({i, j, w, h, rle}) into the cell set. */
function addFootprint(set, fp) {
  if (!fp?.rle) return;
  let at = 0, fill = false;
  for (const run of fp.rle) {
    if (fill) for (let k = at; k < at + run; k++) set.add((fp.j + Math.floor(k / fp.w)) * N + fp.i + (k % fp.w));
    at += run; fill = !fill;
  }
}

/** Houses: one per door run in the flags layer (the run's first cell),
 *  {x, y: the door's outer face centre, i, j, d: direction (0 +i, 1 -i,
 *  2 +j, 3 -j)}. eachCell([x, y]) sees every door cell's face. */
export function doorRuns(flags, eachCell) {
  const houses = [];
  if (flags) for (let j = 1; j < N - 1; j++) for (let i = 1; i < N - 1; i++) {
    const k = j * N + i, f = flags[k];
    if (!(f & FLAG_DOOR)) continue;
    const d = doorDir(f), x = i + 0.5 + DI[d] * 0.5, y = j + 0.5 + DJ[d] * 0.5;
    eachCell?.([x, y]);
    if (!(flags[d < 2 ? k - N : k - 1] & FLAG_DOOR)) houses.push({ x, y, i, j, d });
  }
  return houses;
}

/** -> { cars: [{i, j, h, color}], benches, boxes, snowmen: [{i, j, h}], houses, ms }.
 *  h: heading of the long axis (radians, grid i towards j). Benches and boxes
 *  face left of h. platforms: the 3D bus stops ({i, j, pos, rotation}). */
export function placeProps(meta, L, platforms = []) {
  const t0 = performance.now();
  const roads = buildGraph(meta.ways.roads, "roads");
  const walks = meta.ways.walks?.edges?.length ? buildGraph(meta.ways.walks, "walks") : null;
  const pal = meta.pal || {};
  const ids = (names) => new Set(names.map((n) => pal[n]).filter((v) => v != null));
  const offGround = Object.keys(pal).filter((n) => /^field|^water|^turf|^pitch|^rail/.test(n));
  const BAD_CAR = ids([...offGround, "pool", "ballast", "clay"]);
  const BAD_SEAT = ids([...offGround, "pool", "ballast", "clay", "asphalt", "asphalt_main", "road_line", "parking", "track"]);
  const { terr, top, cb, ct, ground, flags } = L;

  // Roads: the moving cars' envelope (r) and the carriageway (hw), in cells.
  const roadIdx = segments(roads, (e) => ({ r: (laneOff(e.width) + CAR_W / 2 + 0.1) * U, hw: (e.width / 2) * U }));
  const R_MAX = (2.0 + CAR_W / 2 + 0.1) * U;
  // Walkers: on the line (paths) or `off` to either side of it (sidewalks).
  const walkIdx = walks ? segments(walks, (e) => ({ off: e.off * U })) : index();
  const W_MAX = 8 * U;

  // Graph nodes cars turn or wait at.
  const deg = new Uint8Array(roads.nodes.length);
  for (const e of roads.edges) { deg[e.a]++; deg[e.b]++; }
  const junctions = [], deadEnds = [], borders = [];
  roads.nodes.forEach(([x, y], n) => {
    if (roads.border.has(n)) borders.push([x, y]);
    else if (deg[n] >= 3) junctions.push([x, y]);
    else if (deg[n] === 1) deadEnds.push([x, y]);
  });
  // Walk junctions where a footpath or crossing (off 0) leaves the sidewalk:
  // walkers swing across from the sidewalk line there, so no car beside them.
  const walkJunctions = [];
  if (walks) {
    const wdeg = new Uint8Array(walks.nodes.length), path = new Uint8Array(walks.nodes.length);
    for (const e of walks.edges) { wdeg[e.a]++; wdeg[e.b]++; if (e.off < 1) path[e.a] = path[e.b] = 1; }
    walks.nodes.forEach(([x, y], n) => { if (wdeg[n] >= 3 && path[n]) walkJunctions.push([x, y]); });
  }
  const nodeNear = (list, x, y, m) => list.some(([nx, ny]) => Math.hypot(nx - x, ny - y) < m * U);
  const stopPts = [
    ...platforms.map((p) => [p.i, p.j]),
    ...(meta.labels || []).filter((l) => l.cat === "bus-stop").map((l) => [l.x, l.y]),
  ];

  // Cells nothing may stand on: landmarks (the church model, monuments) and
  // ground-level props (street lamps, floodlight masts).
  const blocked = new Set();
  for (const lm of meta.landmarks || []) addFootprint(blocked, lm.fp);
  for (const [i, j, z] of meta.props || []) {
    const k = j * N + i;
    if (z < terr[k] + 8) blocked.add(k);
  }

  // Doors: every door cell (to keep clear) and one per run (a house).
  const doorIdx = index();
  const houses = doorRuns(flags, ([x, y]) => insert(doorIdx, [x, y], x, y, x, y));

  // ---- checks
  const clearance = Math.round(2 * U); // voxels of headroom under a canopy (2 m)
  function cellOk(x, y, bad) {
    const i = Math.floor(x), j = Math.floor(y);
    if (i < 2 || j < 2 || i >= N - 2 || j >= N - 2) return false;
    const k = j * N + i, t = terr[k];
    if (top[k] > t) return false; // building, bush, hedge, trunk
    if (ct[k] && cb[k] < t + clearance) return false; // low canopy or eave
    if (ground && bad.has(ground[k])) return false;
    return !blocked.has(k);
  }
  function areaOk(pts, bad, flat) {
    let lo = 255, hi = 0;
    for (let k = 0; k < pts.length; k += 2) {
      if (!cellOk(pts[k], pts[k + 1], bad)) return false;
      const t = terr[Math.floor(pts[k + 1]) * N + Math.floor(pts[k])];
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    return hi - lo <= flat;
  }
  // Every point outside the moving cars' envelope (cars), or off the
  // carriageway by margin m (furniture).
  function roadsClear(pts, furnitureM) {
    for (let k = 0; k < pts.length; k += 2) {
      const x = pts[k], y = pts[k + 1];
      const hit = furnitureM == null
        ? anyNear(roadIdx, x, y, R_MAX, (s) => segDist(s, x, y) < s.r)
        : anyNear(roadIdx, x, y, R_MAX, (s) => segDist(s, x, y) < s.hw + furnitureM * U);
      if (hit) return false;
    }
    return true;
  }
  // Out of the walking lanes: 0.9 m off a path, 1.1 m off a sidewalk lane.
  function walkersClear(pts) {
    for (let k = 0; k < pts.length; k += 2) {
      const x = pts[k], y = pts[k + 1];
      if (anyNear(walkIdx, x, y, W_MAX, (s) => {
        const d = segDist(s, x, y);
        return s.off ? Math.abs(d - s.off) < 1.1 * U : d < 0.9 * U;
      })) return false;
    }
    return true;
  }
  // A door within ra / rb metres of (ci, cj) along / across (hx, hy)?
  function doorNear(ci, cj, hx, hy, ra, rb) {
    const A = ra * U, B = rb * U;
    return anyNear(doorIdx, ci, cj, Math.hypot(A, B), ([x, y]) => {
      const dx = x - ci, dy = y - cj;
      return Math.abs(dx * hx + dy * hy) < A && Math.abs(dy * hx - dx * hy) < B;
    });
  }

  const cars = [], benches = [], boxes = [];
  const near = (list, x, y, m) => list.some((p) => Math.hypot(p.i - x, p.j - y) < m * U);
  const P = [0, 0], A = [0, 0], B = [0, 0];
  // Road point s cells along e (a -> b) and its unit tangent -> [x, y, tx, ty].
  function along(e, s) {
    pointOn(e, 1, s, P);
    pointOn(e, 1, Math.min(e.len, s + 1.5 * U), A);
    pointOn(e, 1, Math.max(0, s - 1.5 * U), B);
    const tx = A[0] - B[0], ty = A[1] - B[1], l = Math.hypot(tx, ty) || 1;
    return [P[0], P[1], tx / l, ty / l];
  }
  // Nearest road to (x, y) within maxM metres -> { e, s: cells along it,
  // side: 1 right of a -> b, -1 left }, or null.
  function nearestRoad(x, y, maxM) {
    let best = null, bd = maxM * U, bu = 0;
    anyNear(roadIdx, x, y, bd, (sg) => {
      const dd = segDist(sg, x, y);
      if (dd < bd) { bd = dd; best = sg; bu = segU; }
      return false;
    });
    if (!best) return null;
    const { e, q } = best;
    const lat = (x - best.ax) * (best.by - best.ay) - (y - best.ay) * (best.bx - best.ax);
    return { e, s: e.cum[q] + bu * (e.cum[q + 1] - e.cum[q]), side: lat >= 0 ? 1 : -1 };
  }

  // ---- parked cars
  function tryPark(e, side, s, seed) {
    const d = (laneOff(e.width) + CAR_W + PASS_M) * U; // centre from the centre line
    const sign = seed < 0.5 ? 1 : -1;
    for (const o of PARK_OFFS) for (const dir of [sign, -sign]) {
      const sc = s + (o + (hash(e.id, Math.round(s), o) - 0.5)) * dir * U;
      if (sc < 0 || sc > e.len) continue;
      const [px, py, tx, ty] = along(e, sc);
      const ci = px + side * ty * d, cj = py - side * tx * d;
      const hx = side * tx, hy = side * ty; // with the traffic on that side
      if (nodeNear(junctions, ci, cj, JUNCTION_M) || nodeNear(deadEnds, ci, cj, DEAD_END_M) || nodeNear(borders, ci, cj, BORDER_M)) continue;
      if (nodeNear(walkJunctions, ci, cj, WALK_JUNCTION_M)) continue;
      if (stopPts.some(([x, y]) => Math.hypot(x - ci, y - cj) < STOP_M * U)) continue;
      if (near(cars, ci, cj, CAR_GAP_M)) continue;
      if (doorNear(ci, cj, hx, hy, CAR_L / 2 + DOOR_M, CAR_W / 2 + DOOR_M)) continue;
      if (!roadsClear(rect(ci, cj, hx, hy, CAR_L, CAR_W, 0.5))) continue;
      if (!areaOk(rect(ci, cj, hx, hy, CAR_L + 0.8, CAR_W + 0.6), BAD_CAR, 1)) continue;
      cars.push({ i: ci, j: cj, h: Math.atan2(hy, hx), color: Math.floor(hash(Math.round(ci), Math.round(cj), 7) * 4) });
      return true;
    }
    return false;
  }
  // Houses by street side, in order along the road.
  const sides = new Map();
  for (const h of houses) {
    const r = nearestRoad(h.x, h.y, HOUSE_ROAD_M);
    if (!r || !PARK.has(r.e.cls)) continue;
    const { e, side } = r;
    const k = e.id * 2 + (side > 0 ? 1 : 0);
    if (!sides.has(k)) sides.set(k, { e, side, list: [] });
    sides.get(k).list.push({ s: r.s, h });
  }
  // Every third house on a side tries for a car near it; a failed try
  // passes to the next house.
  for (const { e, side, list } of [...sides.values()].sort((a, b) => a.e.id - b.e.id || a.side - b.side)) {
    list.sort((a, b) => a.s - b.s);
    let debt = Math.floor(hash(e.id, side, 3) * 3);
    for (const { s, h } of list) {
      if (++debt < 3) continue;
      if (tryPark(e, side, s, hash(h.i, h.j, 5))) debt = 0;
    }
  }

  // ---- benches and post boxes
  const furniture = () => [...benches, ...boxes];
  function furnitureOk(x, y, hx, hy, [len, wid], doorM) {
    if (near(furniture(), x, y, 2.5) || near(cars, x, y, 3.5)) return false;
    if (stopPts.some(([sx, sy]) => Math.hypot(sx - x, sy - y) < 3.6 * U)) return false; // not on a 3D stop
    if (doorNear(x, y, hx, hy, len / 2 + doorM, wid / 2 + doorM)) return false;
    const body = rect(x, y, hx, hy, len, wid);
    if (!roadsClear(body, 0.3) || !walkersClear(body)) return false;
    return areaOk(rect(x, y, hx, hy, len + 0.4, wid + 0.4), BAD_SEAT, 0);
  }
  // Facing unit (fx, fy): the front is left of the heading.
  const facing = (fx, fy) => Math.atan2(-fx, fy);
  function benchNear(ax, ay, rMin, rMax, salt) {
    const cands = [];
    for (let r = rMin; r <= rMax; r++) {
      const n = Math.max(8, Math.round((2 * Math.PI * r) / 1.2)), off = hash(Math.round(ax), Math.round(ay), salt + r);
      for (let k = 0; k < n; k++) {
        const a = ((k + off) / n) * 2 * Math.PI, x = ax + Math.cos(a) * r * U, y = ay + Math.sin(a) * r * U;
        cands.push({ x, y, band: Math.floor(r / 4), key: hash(Math.round(x * 4), Math.round(y * 4), salt) });
      }
    }
    cands.sort((p, q) => p.band - q.band || p.key - q.key);
    for (const { x, y } of cands) {
      const fl = Math.hypot(ax - x, ay - y) || 1, h = facing((ax - x) / fl, (ay - y) / fl);
      if (furnitureOk(x, y, Math.cos(h), Math.sin(h), BENCH, 1.5)) { benches.push({ i: x, j: y, h }); return true; }
    }
    return false;
  }
  // Beside each 3D bus stop: just past the platform's end (it is 7 m long),
  // at the back of the pavement, facing the road. The departure boards
  // stand 4.5-12 m along but only 1.2 m off the kerb.
  for (const pl of platforms) {
    if (!pl.pos || pl.rotation == null) continue;
    const ki = pl.pos[0] + N / 2, kj = N / 2 - pl.pos[2]; // the kerb's road face
    const xi = Math.cos(pl.rotation), xj = Math.sin(pl.rotation), ni = xj, nj = -xi; // along, away from the road
    const flip = hash(Math.round(ki), Math.round(kj), 11) < 0.5 ? 1 : -1;
    let done = false;
    for (const a of [4.4, 5.2, 6]) for (const dir of [flip, -flip]) for (const y of [2.1, 2.5]) {
      if (done) continue;
      const x = ki + xi * a * dir * U + ni * y * U, yy = kj + xj * a * dir * U + nj * y * U;
      const h = facing(-ni, -nj);
      if (furnitureOk(x, yy, Math.cos(h), Math.sin(h), BENCH, 1)) { benches.push({ i: x, j: yy, h }); done = true; }
    }
  }
  const labels = (meta.labels || []).filter((l) => l.kind !== "street");
  labels.forEach((l, n) => {
    if (l.cat === "church") { benchNear(l.x, l.y, 5, 24, n * 17); benchNear(l.x, l.y, 5, 24, n * 17 + 1); }
    else if (l.cat === "civic") benchNear(l.x, l.y, 4, 18, n * 17);
    else if (l.tier === 0) benchNear(l.x, l.y, 3, 18, n * 17); // the village square
  });

  // Post boxes at the back of the pavement, on the place's side of its road.
  function postBoxNear(lx, ly, salt) {
    const r = nearestRoad(lx, ly, 40);
    if (!r) return false;
    const { e, s: s0, side } = r;
    const sign = hash(Math.round(lx), Math.round(ly), salt) < 0.5 ? 1 : -1;
    for (const o of [0, 2, 4, 6, 9, 12, 15]) for (const dir of [sign, -sign]) for (const back of [1.95, 2.4, 2.9]) {
      const sc = s0 + o * dir * U;
      if (sc < 0 || sc > e.len) continue;
      const [px, py, tx, ty] = along(e, sc);
      const d = (e.width / 2 + back) * U, x = px + side * ty * d, y = py - side * tx * d;
      const h = facing(-side * ty, side * tx); // towards the road
      if (furnitureOk(x, y, Math.cos(h), Math.sin(h), BOX, 1)) { boxes.push({ i: x, j: y, h }); return true; }
    }
    return false;
  }
  const office = labels.find((l) => /Bürgerbüro|Rathaus/i.test(l.text) && l.cat === "civic");
  if (office) {
    postBoxNear(office.x, office.y, 1);
    const shop = labels.filter((l) => l.cat === "shop").sort((a, b) => Math.hypot(a.x - office.x, a.y - office.y) - Math.hypot(b.x - office.x, b.y - office.y))[0];
    if (shop) postBoxNear(shop.x, shop.y, 2);
  }

  // ---- snowmen (shown only under a snow cover, see index.js): 2-4 front
  // gardens, hash-picked, on open lawn 2.5-6 m in front of the door, facing
  // the street, off roads and footpaths, at least 40 m apart.
  const lawn = ids(["grass0", "grass1", "grass2"]);
  const BAD_LAWN = new Set(Object.values(pal).filter((v) => !lawn.has(v)));
  const snowmen = [], wantSnowmen = 2 + Math.floor(hash(houses.length, 3, 17) * 3);
  const byHash = houses.map((h) => ({ h, key: hash(h.i, h.j, 19) })).sort((a, b) => a.key - b.key);
  for (const { h } of byHash) {
    if (snowmen.length >= wantSnowmen) break;
    const ox = DI[h.d], oy = DJ[h.d], hd = facing(ox, oy), hx = Math.cos(hd), hy = Math.sin(hd);
    const spot = [3, 4.5, 2.5, 6].flatMap((a) => [1.5, -1.5, 3, -3, 0].map((b) => [h.x + (ox * a - oy * b) * U, h.y + (oy * a + ox * b) * U]))
      .find(([x, y]) => {
        if (near(snowmen, x, y, 40) || near(furniture(), x, y, 2.5) || near(cars, x, y, 3.5)) return false;
        if (doorNear(x, y, hx, hy, 2, 2)) return false;
        const body = rect(x, y, hx, hy, SNOWMAN_M, SNOWMAN_M);
        return roadsClear(body, 1) && walkersClear(body) && areaOk(rect(x, y, hx, hy, SNOWMAN_M + 0.5, SNOWMAN_M + 0.5), BAD_LAWN, 1);
      });
    if (spot) snowmen.push({ i: spot[0], j: spot[1], h: hd });
  }

  return { cars, benches, boxes, snowmen, houses: houses.length, ms: performance.now() - t0 };
}
