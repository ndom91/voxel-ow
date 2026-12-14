// Ambient traffic: voxel cars on the road graph and pedestrians on the
// sidewalks and footpaths (meta.ways), as many as the village clock, the
// weekday, home games and the weather call for (density.js).
//
// - Cars drive on the right, keep a gap to the car (or bus) ahead, brake for
//   turns and take random routes; they enter and leave at the crop edge or
//   out of sight. Head- and taillights glow at night.
// - Junctions (3+ roads): an approaching car claims the node; the higher road
//   class goes first, then rechts vor links, then whoever came first. The
//   others stop 4 m short. Nobody waits more than 6 s (no deadlocks).
// - Dead ends: a U-turn arc across the road, or a three-point turn on roads
//   under 5 m; dead-end streets are rarely chosen.
// - Pedestrians wander towards the old core, the school, the bus stops and
//   (on match days) the pitch, and sometimes wait at a bus stop (spread
//   along the kerb). They sidestep oncoming walkers, follow or overtake
//   slower ones, step out round parked cars (props, setObstacles), turn on
//   the spot at dead ends, and carry umbrellas in rain.
// - Everything moves at real speed whatever the clock speed; a fast clock
//   thins traffic out instead (density.js).
// - Draws: one InstancedMesh for all cars (the white voxels take the body
//   colour), one additive light overlay at night, one per walking pose.
//   No shadows: the shadow map is only redrawn when the view or sun moves.
// - Render on demand: redraws are requested only while some traffic is on
//   screen, at most every 100 ms / 50 ms when zoomed far out (cars are a few
//   pixels and move less than one per frame). Off screen the simulation
//   steps at 10 Hz.
import { AdditiveBlending, Color, Group, InstancedMesh, MeshBasicMaterial, Object3D, Vector3 } from "three";
import { on } from "../../core/events.js";
import { invalidate, onFrame } from "../../core/frame.js";
import { RES, U, heightAt, wx, wz } from "../../core/grid.js";
import { voxelMaterial } from "../../render/material.js";
import { CAR_L, CAR_W } from "../props/place.js";
import { PEAK_CARS, PEAK_PEDS, targets } from "./density.js";
import { buildGraph, endNode, pickWeighted, sampleRoute, startNode, tangent } from "./graph.js";
import { CAR_COLORS, SHIRT_COLORS, UMBRELLA_COLORS, VOXEL_M, carVoxels, centredGlow, centredMesh, pedVoxels } from "./models.js";

const MAX_CARS = 72, MAX_PEDS = 72;
const SPEED_SCALE = 0.85; // a touch under the limit reads better at diorama scale
const ACCEL = 1.8, BRAKE = 2.6; // m/s²
const MIN_GAP_M = 6.5; // centre to centre behind the car ahead (4 m car + 2.5 m)
const HEADWAY_S = 1.1;
const CAR_PX_MIN = 0.4, PED_PX_MIN = 2; // px per metre below which they're hidden
const CLASS_W = { primary: 3, primary_link: 1.5, secondary: 3, tertiary: 3, unclassified: 1.2, residential: 1, living_street: 0.4, service: 0.25 };
const MAIN = new Set(["primary", "secondary", "tertiary", "primary_link"]);
// Junctions: right of way by class (higher first), stop line, claim / release.
const RANK = { primary: 4, secondary: 3, tertiary: 2 };
const rank = (cls) => RANK[cls] ?? 1;
const STOP_M = 4, CLAIM_M = 12, RELEASE_M = 6, MAX_WAIT_S = 6;
// Dead ends: U-turn speed, three-point turn below this road width.
const UTURN_V = 2, KTURN_V = 1.8, KTURN_W = 5;
// Pedestrians: lookahead, sidestep, following distance.
const LOOK_M = 3, DODGE_M = 0.6, PASS_M = 0.8, FOLLOW_M = 1.2, BUCKET_M = 8;
// Parked cars: clearance to a walker's centre, step-out lead, step speed.
const PARK_CLEAR_M = 0.35, PARK_LEAD_M = 1.2, PARK_STEP = 1.5; // m, m, m/s

// The shared voxel material, plus: pure white vertex colours take the
// instance colour (car bodies, shirts). Night uniforms are the scene's.
// Also the parked cars' (props/index.js), under their own cache key.
export function trafficMaterial(base, cacheKey = "traffic-voxel") {
  const m = voxelMaterial();
  const compile = m.onBeforeCompile;
  m.onBeforeCompile = (s, r) => {
    compile(s, r);
    Object.assign(s.uniforms, base.userData.uniforms);
    s.vertexShader = s.vertexShader.replace("#include <color_vertex>", `vColor = color;
#ifdef USE_INSTANCING_COLOR
if (min(min(color.r, color.g), color.b) > 0.996) vColor.rgb *= instanceColor;
#endif`);
  };
  m.customProgramCacheKey = () => cacheKey;
  return m;
}

const rnd = (a, b) => a + Math.random() * (b - a);
const wrapAngle = (a) => a - Math.round(a / (2 * Math.PI)) * 2 * Math.PI;

export function setupTraffic(ctx) {
  const { meta, scene, mat, clock, lighting, nav, weather } = ctx;
  if (!meta.ways?.roads?.edges?.length) return null;
  const roads = buildGraph(meta.ways.roads, "roads");
  const walks = buildGraph(meta.ways.walks, "walks");

  // ---- meshes
  const tmat = trafficMaterial(mat);
  const carVox = carVoxels();
  const scale = VOXEL_M * U; // world units per model voxel
  const glowMat = new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending });
  const carMesh = new InstancedMesh(centredMesh(carVox), tmat, MAX_CARS);
  const carGlow = new InstancedMesh(centredGlow(carVox), glowMat, MAX_CARS);
  carGlow.instanceMatrix = carMesh.instanceMatrix; // same placements
  carGlow.renderOrder = 3;
  // Walking poses 0, 1; the same with an umbrella (2, 3), drawn only in rain.
  const pedMeshes = [0, 1, 2, 3].map((p) => new InstancedMesh(centredMesh(pedVoxels(p % 2, p >= 2)), tmat, MAX_PEDS));
  const col = new Color();
  const group = new Group();
  group.name = "traffic";
  for (const m of [carMesh, carGlow, ...pedMeshes]) {
    m.count = 0;
    m.frustumCulled = false; // instances move; bounds would go stale
    m.receiveShadow = m !== carGlow;
    group.add(m);
  }
  for (let k = 0; k < MAX_CARS; k++) carMesh.setColorAt(k, col.setRGB(1, 1, 1));
  for (const m of pedMeshes) for (let k = 0; k < MAX_PEDS; k++) m.setColorAt(k, col.setRGB(1, 1, 1));
  scene.add(group);
  // Raw 0..1 like the vertex colours (no colour-space conversion).
  const srgb = (c) => col.setRGB(c[0] / 255, c[1] / 255, c[2] / 255);

  // ---- where people go: attractors from the labels, the pitch and the old core
  const hot = [], pitchHot = [];
  for (const l of meta.labels || []) {
    if (l.cat === "bus-stop") hot.push({ x: l.x, y: l.y, w: 2.5, stop: true });
    else if (l.cat === "school") hot.push({ x: l.x, y: l.y, w: 2.5 });
    else if (l.cat === "church") hot.push({ x: l.x, y: l.y, w: 3 });
    else if (l.cat === "food" || l.cat === "shop" || l.cat === "civic" || l.cat === "health") hot.push({ x: l.x, y: l.y, w: 0.8 });
  }
  if (meta.pitch) pitchHot.push({ x: meta.pitch.x, y: meta.pitch.y, w: 2 });
  const stops = hot.filter((h) => h.stop);
  const sig2 = 2 * (130 * U) ** 2;
  const field = (list, x, y) => list.reduce((acc, h) => acc + h.w * Math.exp(-((x - h.x) ** 2 + (y - h.y) ** 2) / sig2), 0);
  const nodeW = walks.nodes.map(([x, y]) => [0.2 + field(hot, x, y), field(pitchHot, x, y)]);
  const nearStop = walks.nodes.map(([x, y]) => stops.some((h) => Math.hypot(x - h.x, y - h.y) < 25 * U));
  let pitchBoost = 1;
  const nodeWeight = (n) => nodeW[n][0] + nodeW[n][1] * pitchBoost;
  const edgeWeight = (e) => (nodeWeight(e.a) + nodeWeight(e.b)) / 2;

  // ---- graph structure: junctions and dead-end branches
  const degree = (g) => {
    const d = new Uint8Array(g.nodes.length);
    for (const e of g.edges) { d[e.a]++; d[e.b]++; }
    return d;
  };
  const roadDeg = degree(roads), walkDeg = degree(walks);
  // Dead-end branches: from each dead end (1 road, not at the crop edge)
  // back along plain road (degree-2 nodes) to the first junction.
  const deadNode = new Uint8Array(roads.nodes.length);
  {
    const inc = roads.nodes.map(() => []);
    for (const e of roads.edges) { inc[e.a].push(e); if (e.b !== e.a) inc[e.b].push(e); }
    for (let n = 0; n < roads.nodes.length; n++) {
      if (roadDeg[n] !== 1 || roads.border.has(n)) continue;
      let cur = n, via = null;
      while (!deadNode[cur]) {
        deadNode[cur] = 1;
        const e = inc[cur].find((x) => x !== via);
        if (!e) break;
        const other = e.a === cur ? e.b : e.a;
        if (roadDeg[other] !== 2 || roads.border.has(other)) break;
        cur = other; via = e;
      }
    }
  }

  // ---- state
  const cars = [], peds = [];
  let enabled = true, night = 0, raining = false, tgt = { cars: 0, peds: 0, match: null, nightMain: false };
  let lastT = null, lastTick = -Infinity, lastPop = -Infinity, lastTarget = -Infinity, lastInv = -Infinity;
  let anyVisible = false, shownCars = false, shownPeds = false, costMs = 0;
  let arrivals = 0, waitPeak = 0, pedMinM = Infinity, pedIds = 0;
  const v3 = new Vector3(), dummy = new Object3D();
  const P = [0, 0], A = [0, 0], B = [0, 0], T0 = [0, 0], T1 = [0, 0];
  const approach = new Map(), inBox = new Map(), buckets = new Map();

  const onScreen = (i, j, y, cam) => {
    v3.set(wx(i), y, wz(j)).project(cam);
    return v3.z < 1 && Math.abs(v3.x) < 1.1 && Math.abs(v3.y) < 1.1;
  };
  const ground = (i, j) => heightAt(Math.floor(i), Math.floor(j));
  const push = (map, k, v) => { const l = map.get(k); if (l) l.push(v); else map.set(k, [v]); };

  // ---- routing
  const isUturn = (c) => c.next && c.next.e === c.e && c.next.dir === -c.dir;
  function nextCar(e, dir) {
    const n = endNode(e, dir);
    const cands = roads.out[n].filter((c) => c.e !== e);
    if (!cands.length) return roads.border.has(n) ? null : { e, dir: -dir }; // leave, or turn at a dead end
    tangent(e, dir, false, T0);
    return pickWeighted(cands, (c) => {
      tangent(c.e, c.dir, true, T1);
      const straight = 0.25 + 0.75 * (1 + T0[0] * T1[0] + T0[1] * T1[1]) / 2;
      const w = CLASS_W[c.e.cls] ?? 1;
      return (tgt.nightMain ? w * w : w) * straight * (deadNode[endNode(c.e, c.dir)] ? 0.12 : 1);
    });
  }
  function nextPed(e, dir) {
    const n = endNode(e, dir);
    const cands = walks.out[n];
    if (walks.border.has(n) && cands.length <= 1) return null;
    return pickWeighted(cands, (c) => {
      const w = nodeWeight(endNode(c.e, c.dir));
      return w * w * (c.e === e ? 0.04 : 1);
    });
  }
  // Speed (m/s) to take the junction at the end of the current edge.
  function turnSpeed(c) {
    const vmax = c.vmax;
    if (!c.next) return vmax;
    if (isUturn(c)) return Math.min(vmax, c.e.width < KTURN_W ? KTURN_V : UTURN_V);
    tangent(c.e, c.dir, false, T0);
    tangent(c.next.e, c.next.dir, true, T1);
    const ang = Math.acos(Math.max(-1, Math.min(1, T0[0] * T1[0] + T0[1] * T1[1])));
    if (ang < 0.3) return vmax;
    return Math.max(2.2, Math.min(vmax, 8.5) * (1 - ang / 3.6));
  }
  function enterEdge(a, step, next) {
    a.prev = { e: a.e, dir: a.dir };
    a.e = step.e; a.dir = step.dir;
    a.next = next(a.e, a.dir);
  }

  // ---- spawning
  const carEdgeW = (e) => (tgt.nightMain && !MAIN.has(e.cls) ? 0 : (CLASS_W[e.cls] ?? 1) * e.len);
  function placeCar(e, dir, s, appear) {
    const c = {
      e, dir, s, prev: null, next: null, v: 0, appear, leaving: false, color: Math.floor(Math.random() * CAR_COLORS.length),
      box: null, arr: 0, wait: 0, force: false, yieldTo: null, man: null,
    };
    c.vmax = (e.kmh / 3.6) * SPEED_SCALE * rnd(0.9, 1.06);
    c.next = nextCar(e, dir);
    c.v = Math.min(c.vmax, turnSpeed(c));
    c.lane = laneOff(e);
    c.init = true;
    cars.push(c);
    return c;
  }
  const laneOff = (e) => Math.max(0.8, Math.min(2.0, e.width * 0.25)) * U;
  function clearAhead(e, dir, s) {
    return !cars.some((o) => o.e === e && o.dir === dir && Math.abs(o.s - s) < 12 * U);
  }
  function spawnCar(cam, anywhere) {
    for (let k = 0; k < 8; k++) {
      const e = pickWeighted(roads.edges, carEdgeW);
      if (!e) return;
      const dir = e.oneway || (Math.random() < 0.5 ? 1 : -1);
      const s = Math.random() * e.len;
      sampleRoute({ e, dir, s }, 0, P);
      if (!clearAhead(e, dir, s)) continue;
      if (anywhere || !shownCars || !onScreen(P[0], P[1], ground(P[0], P[1]), cam)) { placeCar(e, dir, s, 1); return; }
    }
    // Everything tried is in view: drive in from the crop edge.
    const entries = [...roads.border].flatMap((n) => roads.out[n]).filter((c) => !tgt.nightMain || MAIN.has(c.e.cls));
    const c = entries[Math.floor(Math.random() * entries.length)];
    if (c && clearAhead(c.e, c.dir, 0)) placeCar(c.e, c.dir, 0, 0);
  }
  function placePed(e, dir, s, appear) {
    const p = {
      e, dir, s, prev: null, next: null, appear, leaving: false, pause: 0, phase: Math.random() * 2,
      v: rnd(1.15, 1.5), jitter: rnd(-0.3, 0.3) * U, color: Math.floor(Math.random() * SHIRT_COLORS.length), init: true,
      side: 1, dodge: 0, dodgeT: 0, park: 0, turn: 0, vEff: 0, fx: 1, fy: 0, umbrella: Math.random() < 0.85, stopAt: null, waitNode: -1, waitLen: 0,
      id: ++pedIds,
    };
    p.next = nextPed(e, dir);
    peds.push(p);
    return p;
  }
  function spawnPed(cam, anywhere) {
    const away = tgt.match?.phase === "away";
    for (let k = 0; k < 8; k++) {
      const e = pickWeighted(walks.edges, (x) => x.len * (away ? nodeW[x.a][1] + 0.02 : edgeWeight(x)));
      if (!e) return;
      const dir = Math.random() < 0.5 ? 1 : -1, s = Math.random() * e.len;
      sampleRoute({ e, dir, s }, 0, P);
      const seen = shownPeds && onScreen(P[0], P[1], ground(P[0], P[1]), cam);
      // In view: step out of a house (fade in) rather than pop up on the street.
      if (anywhere || !seen || k === 7) { placePed(e, dir, s, anywhere || !seen ? 1 : 0); return; }
    }
  }
  // Target counts for village time ms. Walkers to the pitch get 10× weight
  // before a home game (ramping in), none after it.
  function retarget(ms) {
    tgt = targets(ms, { weather: weather?.active, night, speed: clock.speed, fixtures: meta.fixtures });
    raining = weather?.active?.precip === "rain";
    const phase = tgt.match?.phase;
    if (phase === "to") pitchBoost = 10 * tgt.match.k;
    else if (phase === "away") pitchBoost = 0;
    else pitchBoost = 1;
  }
  function repopulate(cam) {
    cars.length = 0;
    peds.length = 0;
    waitPeak = 0;
    retarget(clock.ms());
    for (let k = 0; k < Math.round(tgt.cars); k++) spawnCar(cam, true);
    for (let k = 0; k < Math.round(tgt.peds); k++) spawnPed(cam, true);
  }

  // Ease the populations towards the targets: one spawn or removal per
  // 250 ms each; removals take what's out of sight first.
  function populate(cam) {
    const want = (n) => Math.floor(n + 0.5);
    const live = (list) => list.filter((a) => !a.leaving).length;
    if (live(cars) < want(tgt.cars) && cars.length < MAX_CARS) spawnCar(cam, false);
    else if (live(cars) > want(tgt.cars)) {
      const c = cars.find((a) => !a.leaving && !a.onScreen) || cars.find((a) => !a.leaving);
      if (c) c.leaving = true;
    }
    if (live(peds) < want(tgt.peds) && peds.length < MAX_PEDS) spawnPed(cam, false);
    else if (live(peds) > want(tgt.peds)) {
      const p = peds.find((a) => !a.leaving && !a.onScreen) || peds.find((a) => !a.leaving);
      if (p) p.leaving = true;
    }
  }

  // ---- junctions
  // A car's movement through the junction ahead: approach edge, entry
  // direction tin, exit edge and turn (cross of in and out: > 0.5 left,
  // < -0.5 right). Fixed while it stays on the edge.
  function movement(c) {
    if (c.from === c.e && c.fromDir === c.dir) return;
    c.from = c.e; c.fromDir = c.dir; c.exit = c.next.e;
    tangent(c.e, c.dir, false, T0);
    tangent(c.next.e, c.next.dir, true, T1);
    c.tin = [T0[0], T0[1]];
    c.turn = T0[0] * T1[1] - T0[1] * T1[0];
    c.rank = rank(c.e.cls);
  }
  // Do the movements of a (approaching) and o (approaching, or in the box) cross?
  function conflicts(a, o) {
    if (o.from === a.from && o.fromDir === a.fromDir) return false; // following through
    if (o.box != null && o.e !== o.from) { // o is past the node, on its way out
      if (o.e === a.from || o.s * RES > 3) return false;
    }
    if ((a.turn < -0.5 || o.turn < -0.5) && a.exit !== o.exit) return false; // right turns stay clear
    const oncoming = a.tin[0] * o.tin[0] + a.tin[1] * o.tin[1] < -0.7;
    if (oncoming && Math.abs(a.turn) < 0.5 && Math.abs(o.turn) < 0.5) return false; // both straight on
    return true;
  }
  // Does o have right of way over c (both approaching)?
  function beats(o, c) {
    if (o.force !== c.force) return o.force;
    if (o.rank !== c.rank) return o.rank > c.rank;
    if (c.tin[0] * o.tin[0] + c.tin[1] * o.tin[1] < -0.7) { // oncoming: turning left gives way
      const cl = c.turn > 0.5, ol = o.turn > 0.5;
      if (cl !== ol) return cl;
    } else {
      const x = c.tin[0] * o.tin[1] - c.tin[1] * o.tin[0]; // > 0: o comes from c's right
      if (Math.abs(x) > 0.3) return x > 0;
    }
    return o.arr < c.arr;
  }
  function stepJunctions() {
    approach.clear(); inBox.clear();
    for (const c of cars) {
      c.yieldTo = null;
      if (c.box != null) {
        // Release about 6 m into the next edge (or once further on).
        const past = c.e !== c.from || c.dir !== c.fromDir;
        if (past && (startNode(c.e, c.dir) !== c.box || c.s * RES > RELEASE_M)) { c.box = null; c.from = null; }
        else { push(inBox, c.box, c); continue; }
      }
      const n = c.next && !c.man && !isUturn(c) ? endNode(c.e, c.dir) : -1;
      const dEnd = (c.e.len - c.s) * RES;
      if (n < 0 || roadDeg[n] < 3 || dEnd > Math.max(CLAIM_M, (c.v * c.v) / (2 * BRAKE) + STOP_M + 2)) {
        c.arr = 0; c.wait = 0; c.force = false;
        continue;
      }
      movement(c);
      c.dEnd = dEnd; c.jn = n;
      if (!c.arr) {
        c.arr = ++arrivals;
        if (dEnd < STOP_M - 0.5) { commit(c); push(inBox, n, c); continue; } // appeared inside the box
      }
      push(approach, n, c);
    }
    for (const [n, list] of approach) {
      const box = inBox.get(n);
      for (const c of list) {
        if (box) for (const o of box) if (conflicts(c, o)) { c.yieldTo = o; break; }
        if (!c.yieldTo && !c.force) for (const o of list) if (o !== c && conflicts(c, o) && beats(o, c)) { c.yieldTo = o; break; }
      }
      // No deadlocks: if everyone is waiting, or someone has waited too
      // long, the longest waiter goes (and everyone else yields to it).
      let longest = null, all = !box;
      for (const c of list) {
        if (!c.yieldTo) all = false;
        else if (!longest || c.wait > longest.wait) longest = c;
      }
      if (longest && !longest.force && (all || longest.wait > MAX_WAIT_S)) {
        longest.force = true;
        longest.yieldTo = box?.find((o) => conflicts(longest, o)) || null;
        for (const c of list) if (c !== longest && !c.yieldTo && conflicts(c, longest)) c.yieldTo = longest;
      }
    }
  }
  function commit(c) {
    c.box = c.jn; c.wait = 0; c.force = false; c.arr = 0;
  }

  // ---- dead ends: U-turn / three-point turn as arcs in a local frame
  // (x forward, y to the left, heading th from forward towards left).
  function startTurn(c) {
    const w = c.lane;
    sampleRoute(c, 0, P);
    sampleRoute(c, 1.0 * U, A);
    sampleRoute(c, -1.0 * U, B);
    let fx = A[0] - B[0], fy = A[1] - B[1];
    const fl = Math.hypot(fx, fy);
    if (fl > 1e-3) { fx /= fl; fy /= fl; } else { fx = Math.cos(c.heading); fy = Math.sin(c.heading); }
    let legs;
    if (c.e.width >= KTURN_W) legs = [{ g: 1, r: w, a: Math.PI }]; // half circle round the centre line
    else {
      // Forward left 90°, reverse (nose swinging left) 60°, forward 30°,
      // sized to end in the opposite lane: y = rA - 0.866 rB + 0.134 rC = 2w.
      const rB = 0.8 * U, rC = 1.6 * U, rA = 2 * w + 0.866 * rB - 0.134 * rC;
      legs = [{ g: 1, r: rA, a: Math.PI / 2 }, { g: -1, r: rB, a: Math.PI / 3 }, { g: 1, r: rC, a: Math.PI / 6 }];
    }
    c.man = { ox: P[0] + fy * w, oy: P[1] - fx * w, fx, fy, legs, k: 0, d: 0, x: 0, y: 0, th: 0, hold: 0, s0: c.s };
  }
  const turnReach = (c) => (c.e.width >= KTURN_W ? c.lane : 2 * c.lane + 0.866 * 0.8 * U - 0.134 * 1.6 * U + 0.4 * U);
  // -> true when the turn is done.
  function stepTurn(c, dt) {
    const m = c.man;
    if (m.hold > 0) { m.hold -= dt; return false; }
    const L = m.legs[m.k], len = L.r * L.a, rest = (len - m.d) * RES;
    const last = m.k === m.legs.length - 1;
    const vcap = c.e.width >= KTURN_W ? UTURN_V : KTURN_V;
    const vt = last ? vcap : Math.min(vcap, Math.sqrt(2 * BRAKE * Math.max(0, rest - 0.05)));
    c.v = vt < c.v ? Math.max(vt, c.v - 3 * BRAKE * dt) : Math.min(vt, c.v + ACCEL * dt);
    m.d = Math.min(len, m.d + Math.max(c.v, last ? 0 : 0.15) * dt * U);
    const th1 = m.th + m.d / L.r;
    const px = m.x + L.g * L.r * (Math.sin(th1) - Math.sin(m.th)), py = m.y + L.g * L.r * (Math.cos(m.th) - Math.cos(th1));
    // Local -> grid: forward (fx, fy), left (-fy, fx).
    m.pi = m.ox + px * m.fx - py * m.fy;
    m.pj = m.oy + px * m.fy + py * m.fx;
    m.ph = Math.atan2(Math.sin(th1) * m.fx + Math.cos(th1) * m.fy, Math.cos(th1) * m.fx - Math.sin(th1) * m.fy);
    if (m.d < len - 1e-6) return false;
    m.x = px; m.y = py; m.th = th1; m.d = 0; m.k++;
    if (m.k < m.legs.length) { c.v = 0; m.hold = 0.3; return false; } // stop, change gear
    // Carry on in the opposite lane, level with where the turn ended.
    c.prev = { e: c.e, dir: c.dir };
    c.dir = -c.dir;
    c.s = Math.max(0, Math.min(c.e.len, c.e.len - (m.s0 + m.x)));
    c.next = nextCar(c.e, c.dir);
    c.man = null;
    return true;
  }

  // ---- simulation
  function stepCars(dt, cam, busList) {
    stepJunctions();
    for (const c of cars) {
      if (c.man) {
        const done = stepTurn(c, dt);
        if (!done) {
          const m = c.man;
          if (m.pi != null) {
            const k = Math.min(1, dt * 10);
            c.i += (m.pi - c.i) * k; c.j += (m.pj - c.j) * k;
            c.heading += wrapAngle(m.ph - c.heading) * Math.min(1, dt * 9);
          }
          placeY(c, dt);
          c.onScreen = shownCars && onScreen(c.i, c.j, c.y, cam);
          if (c.leaving && !c.onScreen) c.gone = true;
          continue;
        }
      }
      // Gap to the car ahead on this edge or the next one (same direction).
      let gap = Infinity;
      for (const o of cars) {
        if (o === c) continue;
        if (o.e === c.e && o.dir === c.dir && o.s > c.s) gap = Math.min(gap, o.s - c.s);
        else if (c.next && o.e === c.next.e && o.dir === c.next.dir) gap = Math.min(gap, c.e.len - c.s + o.s);
      }
      let gapM = gap * RES;
      if (busList && c.i != null) {
        const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
        for (const b of busList) {
          const dx = b.i - c.i, dy = b.j - c.j;
          const along = (dx * hx + dy * hy) * RES, side = Math.abs(dx * hy - dy * hx) * RES;
          if (along > 0 && along < 30 && side < 2.4 && Math.cos(b.heading - c.heading) > 0.3) gapM = Math.min(gapM, along - 4);
        }
      }
      const dEnd = (c.e.len - c.s) * RES;
      const vTurn = turnSpeed(c);
      const uturn = isUturn(c), reach = uturn ? turnReach(c) : 0;
      let vt = Math.min(c.vmax, Math.sqrt(vTurn * vTurn + 2 * BRAKE * Math.max(0, dEnd - reach * RES)), Math.max(0, (gapM - MIN_GAP_M) / HEADWAY_S));
      if (gapM < MIN_GAP_M) vt = 0;
      // Give way: stop at the line 4 m before the junction. Too close to
      // stop for a car that only just claimed it: go.
      if (c.yieldTo) {
        const dStop = c.dEnd - STOP_M;
        if (c.yieldTo.box == null && c.wait === 0 && c.v * c.v > 2 * 3 * BRAKE * Math.max(0.01, dStop)) c.yieldTo = null;
        else {
          vt = Math.min(vt, Math.sqrt(2 * BRAKE * Math.max(0, dStop - 0.2)));
          c.wait += dt;
          if (c.wait > waitPeak) waitPeak = c.wait;
        }
      }
      if (!c.yieldTo && c.arr && c.dEnd <= STOP_M + 0.5) commit(c);
      c.v = vt < c.v ? Math.max(vt, c.v - 3 * BRAKE * dt) : Math.min(vt, c.v + ACCEL * dt);
      c.s += c.v * dt * U;
      if (uturn && c.s >= c.e.len - reach) { c.s = Math.min(c.s, c.e.len); startTurn(c); }
      while (!c.man && c.s > c.e.len) {
        c.s -= c.e.len;
        if (!c.next) { c.gone = true; break; } // drove out of the crop
        enterEdge(c, c.next, nextCar);
      }
      if (c.gone) continue;
      if (c.man) { placeY(c, dt); continue; } // the turn takes over the pose from the next step
      // Pose: on the centre line, offset right by the lane, from a +-1.5 m tangent.
      sampleRoute(c, 0, P);
      sampleRoute(c, 1.5 * U, A);
      sampleRoute(c, -1.5 * U, B);
      let tx = A[0] - B[0], ty = A[1] - B[1];
      const tl = Math.hypot(tx, ty);
      c.lane += (laneOff(c.e) - c.lane) * Math.min(1, dt * 2);
      if (tl > 1e-3) { tx /= tl; ty /= tl; } else { tx = Math.cos(c.heading ?? 0); ty = Math.sin(c.heading ?? 0); }
      const di = P[0] + ty * c.lane, dj = P[1] - tx * c.lane; // right of travel
      const h = Math.atan2(ty, tx);
      const k = c.init ? 1 : Math.min(1, dt * 10);
      if (c.init) { c.i = di; c.j = dj; c.heading = h; }
      c.i += (di - c.i) * k; c.j += (dj - c.j) * k;
      c.heading += wrapAngle(h - c.heading) * Math.min(1, c.init ? 1 : dt * 9);
      placeY(c, dt);
      c.init = false;
      // Fade in after spawning; leave (out of sight, or fade at the crop edge).
      const fadeOut = c.leaving || (!c.next && roads.border.has(endNode(c.e, c.dir)) && dEnd < 10);
      c.onScreen = shownCars && onScreen(c.i, c.j, c.y, cam);
      if (c.leaving && !c.onScreen) { c.gone = true; continue; }
      c.appear = Math.max(0, Math.min(1, c.appear + (fadeOut ? -dt : dt) / 0.6));
      if (fadeOut && c.appear <= 0) c.gone = true;
    }
    removeGone(cars);
  }
  // Height and pitch from the ground under the front and rear axles.
  function placeY(c, dt) {
    const hx = Math.cos(c.heading) * 1.6 * U, hy = Math.sin(c.heading) * 1.6 * U;
    const hf = ground(c.i + hx, c.j + hy), hr = ground(c.i - hx, c.j - hy);
    const yT = Math.max(ground(c.i, c.j), (hf + hr) / 2);
    c.y = c.init || c.y == null ? yT : c.y + (yT - c.y) * Math.min(1, dt * 8);
    c.pitch = Math.atan2(hf - hr, 3.2 * U) * 0.8;
  }

  // Pedestrians near each other: an 8 m bucket grid of the drawn positions.
  const bkey = (i, j) => Math.floor((i * RES) / BUCKET_M) * 4096 + Math.floor((j * RES) / BUCKET_M);
  function fillBuckets() {
    buckets.clear();
    for (const p of peds) if (p.ri != null) push(buckets, bkey(p.ri, p.rj), p);
  }
  // Sidestep and follow: -> speed for this step; sets p.dodgeT.
  function avoid(p) {
    let v = p.v, dodgeT = 0, follow = Infinity, followV = 0, leftBusy = false, slow = null;
    const gi = Math.floor((p.ri * RES) / BUCKET_M), gj = Math.floor((p.rj * RES) / BUCKET_M);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const list = buckets.get((gi + a) * 4096 + gj + b);
      if (list) for (const o of list) {
        if (o === p) continue;
        const dx = (o.ri - p.ri) * RES, dy = (o.rj - p.rj) * RES;
        const d2 = dx * dx + dy * dy;
        if (d2 > LOOK_M * LOOK_M) continue;
        if (p.appear > 0.5 && o.appear > 0.5 && d2 < pedMinM * pedMinM) pedMinM = Math.sqrt(d2);
        const along = dx * p.fx + dy * p.fy, lat = dx * p.fy - dy * p.fx; // lat > 0: to my right
        const still = o.pause > 0 || o.turn > 0 || o.vEff < 0.3;
        const dot = p.fx * o.fx + p.fy * o.fy;
        if (Math.abs(dot) <= 0.5 && !still && p.id > o.id) {
          // Paths crossing: if we'd pass within 0.65 m in the next 1.5 s, wait.
          const wx = o.fx * o.vEff - p.fx * p.v, wy = o.fy * o.vEff - p.fy * p.v, w2 = wx * wx + wy * wy;
          const tc = w2 > 1e-6 ? -(dx * wx + dy * wy) / w2 : 0;
          if (tc > 0 && tc < 1.5 && Math.hypot(dx + wx * tc, dy + wy * tc) < 0.65) v = 0;
        }
        if (along < -0.8 || Math.abs(lat) > 1.6) continue;
        if (lat < -0.3 && along > -0.8) leftBusy = true; // someone on my left
        if (Math.abs(lat) > 1.0) continue;
        if (dot < -0.3 && !still) dodgeT = Math.max(dodgeT, DODGE_M); // oncoming: both keep right
        else if (along > 0 && (still || (dot > 0.5 && o.vEff < v - 0.05))) {
          if (along < follow) { follow = along; followV = still ? 0 : o.vEff; slow = o; }
        }
      }
    }
    if (slow) {
      if (!leftBusy && dodgeT === 0) dodgeT = -PASS_M; // overtake on the left
      else if (follow < FOLLOW_M) v = 0;
      else v = Math.min(v, followV + (follow - FOLLOW_M));
    }
    p.dodgeT = dodgeT;
    return v;
  }

  // Parked cars on the walks: per walk edge id, the stretches where a parked
  // car reaches into the walking lane, in the edge's own frame (s in cells
  // from node a, lateral > 0 to the right of a -> b): { s0, s1, lat, lo, hi },
  // lo..hi the band of lateral offsets the car (plus clearance) blocks.
  let parkedOn = null;
  const SEG_B = 32; // cells per bucket of walkSegments
  // Walk segments as [edge, index], by bucket (bi * 4096 + bj).
  function walkSegments() {
    const segs = new Map();
    for (const e of walks.edges) {
      const p = e.pts;
      for (let q = 0; q < p.length / 2 - 1; q++) {
        const x0 = Math.min(p[2 * q], p[2 * q + 2]), x1 = Math.max(p[2 * q], p[2 * q + 2]);
        const y0 = Math.min(p[2 * q + 1], p[2 * q + 3]), y1 = Math.max(p[2 * q + 1], p[2 * q + 3]);
        for (let bi = Math.floor(x0 / SEG_B); bi <= Math.floor(x1 / SEG_B); bi++) for (let bj = Math.floor(y0 / SEG_B); bj <= Math.floor(y1 / SEG_B); bj++) push(segs, bi * 4096 + bj, [e, q]);
      }
    }
    return segs;
  }
  // Each walk edge's nearest segment to (x, y) within reach -> Map(edge -> [dist, q, u]).
  function nearestPerEdge(segs, x, y, reach) {
    const best = new Map();
    for (let bi = Math.floor((x - reach) / SEG_B); bi <= Math.floor((x + reach) / SEG_B); bi++) {
      for (let bj = Math.floor((y - reach) / SEG_B); bj <= Math.floor((y + reach) / SEG_B); bj++) {
        for (const [e, q] of segs.get(bi * 4096 + bj) || []) {
          const p = e.pts, ax = p[2 * q], ay = p[2 * q + 1], dx = p[2 * q + 2] - ax, dy = p[2 * q + 3] - ay;
          const l2 = dx * dx + dy * dy;
          const u = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
          const d = Math.hypot(ax + u * dx - x, ay + u * dy - y);
          if (d < reach && !(best.get(e)?.[0] <= d)) best.set(e, [d, q, u]);
        }
      }
    }
    return best;
  }
  function setObstacles(list) {
    parkedOn = null;
    if (!list?.length) return 0;
    const segs = walkSegments(), reach = 8 * U;
    let n = 0;
    parkedOn = new Map();
    for (const c of list) {
      const hx = Math.cos(c.h), hy = Math.sin(c.h);
      for (const [e, [, q, u]] of nearestPerEdge(segs, c.i, c.j, reach)) {
        const p = e.pts, ax = p[2 * q], ay = p[2 * q + 1];
        let tx = p[2 * q + 2] - ax, ty = p[2 * q + 3] - ay;
        const tl = Math.hypot(tx, ty) || 1;
        tx /= tl; ty /= tl;
        const px = ax + u * tx * tl, py = ay + u * ty * tl;
        const lat = (c.i - px) * ty - (c.j - py) * tx;
        const cos = Math.abs(hx * tx + hy * ty), sin = Math.sqrt(Math.max(0, 1 - cos * cos));
        const along = (cos * CAR_L / 2 + sin * CAR_W / 2 + PARK_CLEAR_M + PARK_LEAD_M) * U;
        const half = (sin * CAR_L / 2 + cos * CAR_W / 2 + PARK_CLEAR_M) * U;
        const lo = Math.abs(lat) - half, hi = Math.abs(lat) + half;
        // Only where the band can reach the lane (offset, jitter, sidestep).
        if (lo > (e.off + 1.2) * U || hi < Math.max(0, e.off - 1.2) * U) continue;
        const s = e.cum[q] + u * tl;
        push(parkedOn, e.id, { s0: s - along, s1: s + along, lat, lo: Math.max(0, lo), hi });
        n++;
      }
    }
    return n;
  }
  /** Lateral correction (cells, travel frame) that takes a walker at
   *  offset off clear of a parked car beside it, or 0. */
  function parkedStep(p, off) {
    const ob = parkedOn?.get(p.e.id);
    if (!ob) return 0;
    const sF = p.dir > 0 ? p.s : p.e.len - p.s, L = p.dir * off, a = Math.abs(L);
    for (const o of ob) {
      if (sF <= o.s0 || sF >= o.s1 || L * o.lat <= 0 || a <= o.lo || a >= o.hi) continue;
      // Step to the nearer side of the car: usually outward, away from the road.
      const want = a < Math.abs(o.lat) && o.lo > 0.3 * U ? o.lo : o.hi;
      return p.dir * Math.sign(L) * (want - a);
    }
    return 0;
  }

  function stepPeds(dt, cam) {
    fillBuckets();
    pedMinM = Infinity;
    for (const p of peds) {
      // Hold position while the figure catches up with a jump (corners,
      // crossing to the other sidewalk), or while waiting at a stop.
      const lag = p.ri == null ? 0 : Math.hypot(p.di - p.ri, p.dj - p.rj) * RES;
      if (p.pause > 0) { p.pause -= dt; if (p.pause <= 0) p.waitNode = -1; }
      if (p.turn > 0) p.turn -= dt;
      const walking = p.pause <= 0 && p.turn <= 0 && lag < 1.5;
      p.vEff = 0;
      if (walking) {
        const v = p.ri == null ? p.v : avoid(p);
        p.vEff = v;
        p.s += v * dt * U;
        p.phase += (v * dt) / 0.55;
      } else p.dodgeT = 0;
      p.dodge += Math.max(-1.2 * dt, Math.min(1.2 * dt, p.dodgeT - p.dodge)); // ease the sidestep in and out
      if (p.stopAt != null && p.s >= p.stopAt) { p.pause = p.waitLen; p.stopAt = null; }
      while (p.s > p.e.len) {
        p.s -= p.e.len;
        if (!p.next) { p.gone = true; break; }
        const back = p.next.e === p.e;
        enterEdge(p, p.next, nextPed);
        const n = startNode(p.e, p.dir);
        if (back) {
          // Turn round on the spot and walk back on the same sidewalk.
          p.side = -p.side; p.turn = 0.5; p.s = 0;
        } else if (walkDeg[n] >= 3) p.side = 1; // cross back to the right at a junction
        if (nearStop[n] && Math.random() < 0.35) {
          // Wait for the bus, spread along the kerb from the stop.
          let slot = 0;
          for (const o of peds) if (o.waitNode === n) slot++;
          p.waitNode = n; p.waitLen = rnd(20, 90);
          p.stopAt = Math.min(p.e.len - 0.1 * U, p.s + (0.4 + slot * 0.9 + rnd(0, 0.3)) * U);
        }
      }
      if (p.gone) continue;
      sampleRoute(p, 0, P);
      sampleRoute(p, 1.0 * U, A);
      sampleRoute(p, -1.0 * U, B);
      let tx = A[0] - B[0], ty = A[1] - B[1];
      const tl = Math.hypot(tx, ty);
      if (tl > 1e-3) { tx /= tl; ty /= tl; } else { tx = p.fx; ty = p.fy; }
      p.fx = tx; p.fy = ty;
      let off = p.side * (p.e.off * U + p.jitter) + p.dodge * U;
      p.park += Math.max(-PARK_STEP * dt * U, Math.min(PARK_STEP * dt * U, parkedStep(p, off) - p.park));
      off += p.park;
      p.di = P[0] + ty * off; p.dj = P[1] - tx * off;
      if (p.init) { p.ri = p.di; p.rj = p.dj; p.heading = Math.atan2(ty, tx); p.init = false; }
      const dx = p.di - p.ri, dy = p.dj - p.rj, d = Math.hypot(dx, dy);
      const maxStep = p.v * 1.8 * dt * U;
      if (d > 1e-4) {
        const m = Math.min(1, maxStep / d);
        p.ri += dx * m; p.rj += dy * m;
        if (d > 0.05 * U && p.turn <= 0) p.heading += wrapAngle(Math.atan2(dy, dx) - p.heading) * Math.min(1, dt * 10);
      }
      if (p.turn > 0) p.heading += wrapAngle(Math.atan2(ty, tx) - p.heading) * Math.min(1, dt / p.turn); // round over 0.5 s
      else if (p.pause > 0 && p.waitNode >= 0) {
        const face = Math.atan2(ty, tx) + (p.side > 0 ? 1 : -1) * Math.PI / 2; // towards the road
        p.heading += wrapAngle(face - p.heading) * Math.min(1, dt * 3);
      }
      if (lag >= 1.5) p.phase += (p.v * dt) / 0.55; // still stepping while crossing
      p.y = ground(p.ri, p.rj);
      p.pose = p.pause > 0 || p.turn > 0 || (p.vEff < 0.05 && lag < 1.5) ? 0 : Math.floor(p.phase) % 2;
      p.onScreen = shownPeds && onScreen(p.ri, p.rj, p.y, cam);
      if (p.leaving && !p.onScreen) { p.gone = true; continue; }
      p.appear = Math.max(0, Math.min(1, p.appear + (p.leaving ? -dt : dt) / 0.5));
      if (p.leaving && p.appear <= 0) p.gone = true;
    }
    removeGone(peds);
  }

  function removeGone(list) {
    let w = 0;
    for (const a of list) if (!a.gone) list[w++] = a;
    list.length = w;
  }

  // ---- instance buffers
  function writeInstances() {
    let n = 0;
    if (shownCars) for (const c of cars) {
      if (c.appear <= 0.001 || n >= MAX_CARS) continue;
      const e = c.appear * c.appear * (3 - 2 * c.appear);
      dummy.position.set(wx(c.i), c.y, wz(c.j));
      dummy.rotation.set(0, c.heading, c.pitch, "YZX");
      dummy.scale.setScalar(scale * Math.max(1e-3, e));
      dummy.updateMatrix();
      carMesh.setMatrixAt(n, dummy.matrix);
      carMesh.setColorAt(n, srgb(CAR_COLORS[c.color]));
      n++;
    }
    carMesh.count = carGlow.count = n;
    carMesh.instanceMatrix.needsUpdate = true;
    if (carMesh.instanceColor) carMesh.instanceColor.needsUpdate = true;
    carGlow.visible = night > 0.02 && n > 0;
    const counts = [0, 0, 0, 0];
    if (shownPeds) for (const p of peds) {
      if (p.appear <= 0.001) continue;
      const umb = raining && p.umbrella, q = p.pose + (umb ? 2 : 0);
      const m = pedMeshes[q], k = counts[q];
      if (k >= MAX_PEDS) continue;
      const e = p.appear * p.appear * (3 - 2 * p.appear);
      dummy.position.set(wx(p.ri), p.y, wz(p.rj));
      dummy.rotation.set(0, p.heading, 0, "YZX");
      dummy.scale.setScalar(scale * Math.max(1e-3, e));
      dummy.updateMatrix();
      m.setMatrixAt(k, dummy.matrix);
      m.setColorAt(k, srgb(umb ? UMBRELLA_COLORS[p.color % UMBRELLA_COLORS.length] : SHIRT_COLORS[p.color]));
      counts[q]++;
    }
    pedMeshes.forEach((m, q) => {
      m.count = counts[q];
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    });
  }

  // ---- the frame hook
  let needFill = true;
  function frame(t) {
    if (!enabled) return;
    const cam = nav.cam;
    const pxPerM = nav.pxPerUnit() * U;
    const wasCars = shownCars, wasPeds = shownPeds;
    shownCars = pxPerM >= CAR_PX_MIN;
    shownPeds = pxPerM >= PED_PX_MIN;
    const zoomChanged = wasCars !== shownCars || wasPeds !== shownPeds;
    // Nothing on screen: step at 10 Hz (positions only matter once seen).
    if (!anyVisible && !zoomChanged && !needFill && t - lastTick < 100) return;
    const t0 = performance.now();
    const dt = lastT == null ? 0 : Math.min(0.25, (t - lastT) / 1000);
    lastT = t; lastTick = t;
    const ms = clock.ms();
    if (needFill) { night = lighting.night; repopulate(cam); needFill = false; }
    if (t - lastTarget > 1000) {
      lastTarget = t;
      night = lighting.night;
      glowMat.opacity = 0.7 * night;
      retarget(ms);
    }
    if (t - lastPop > 250) { lastPop = t; populate(cam); }
    let busList = null;
    if (cars.length) try { busList = ctx.buses?.visible ? ctx.buses.positions() : null; } catch { busList = null; }
    stepCars(dt, cam, busList);
    stepPeds(dt, cam);
    const was = anyVisible;
    anyVisible = cars.some((c) => c.onScreen) || peds.some((p) => p.onScreen);
    writeInstances();
    // Redraw while traffic is in view (throttled when zoomed far out), and
    // once more when it leaves view or the zoom hides / shows it.
    const minGap = pxPerM < 1 ? 100 : pxPerM < 2.5 ? 50 : 0;
    if ((anyVisible && t - lastInv >= minGap) || was !== anyVisible || zoomChanged) { lastInv = t; invalidate(); }
    costMs += (performance.now() - t0 - costMs) * 0.05;
  }

  on("settings", (s) => {
    const want = s.buses !== false;
    if (want === enabled) return;
    enabled = want;
    group.visible = enabled;
    if (enabled) { needFill = true; lastT = null; } else { cars.length = peds.length = 0; anyVisible = false; }
    invalidate();
  });
  on("clock", (why) => { if (why === "jump") needFill = true; });
  on("weather", () => { lastTarget = -Infinity; });
  onFrame(frame);

  const api = {
    get visible() { return enabled; },
    /** Debug / tests: current counts, targets and the per-tick cost (ms, EMA). */
    stats: () => ({
      cars: cars.length, peds: peds.length, target: { cars: +tgt.cars.toFixed(1), peds: +tgt.peds.toFixed(1) },
      match: tgt.match?.phase || null, onScreen: { cars: cars.filter((c) => c.onScreen).length, peds: peds.filter((p) => p.onScreen).length },
      shown: { cars: shownCars, peds: shownPeds }, costMs: +costMs.toFixed(4), peak: { cars: PEAK_CARS, peds: PEAK_PEDS },
      // Junctions: longest current wait and the longest since the last refill (s).
      junctions: {
        yielding: cars.filter((c) => c.yieldTo).length, inBox: cars.filter((c) => c.box != null).length,
        waitMax: +Math.max(0, ...cars.map((c) => c.wait)).toFixed(2), waitPeak: +waitPeak.toFixed(2),
      },
      turning: cars.filter((c) => c.man).length,
      // Closest two (drawn) walkers in the last step, metres.
      pedMinM: Number.isFinite(pedMinM) ? +pedMinM.toFixed(3) : null,
    }),
    /** Parked cars ({i, j, h}, props) for the walkers to step round -> stretches registered. */
    setObstacles,
    cars, peds, roads, walks,
  };
  if (new URLSearchParams(location.search).has("debug")) window.owTraffic = api;
  return api;
}
