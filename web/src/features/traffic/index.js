// Ambient traffic: voxel cars on the road graph and pedestrians on the
// sidewalks and footpaths (meta.ways), as many as the village clock, the
// weekday, home games and the weather call for (density.js).
//
// - Cars drive on the right, keep a gap to the car (or bus) ahead, brake for
//   turns and take random routes; they enter and leave at the crop edge or
//   out of sight. Head- and taillights glow at night.
// - Junctions (3+ roads): an approaching car claims the node; the higher road
//   class goes first, then rechts vor links, then whoever came first. The
//   others stop 4 m short, or further back where a waiting car would clip a
//   lane through the junction. Nobody waits more than 6 s (no deadlocks).
//   Junctions under 15 m apart are one box: claimed at the first, held until
//   the car has left the last, so nobody stops between them.
// - Parked cars (props, setObstacles): cars ease towards the crown over
//   several metres to keep 0.35 m off them, or wait behind one while an
//   oncoming car is too close to pass.
// - Walkers wait at the kerb until no car would reach their crossing within
//   the crossing time + 1 s; cars brake for walkers in their lane, and
//   walkers on the carriageway step aside for a car coming along it.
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
//   steps at 10 Hz. The instance buffers are written only right before a
//   frame is drawn (or a car is picked), not on every step.
import { AdditiveBlending, Color, Group, InstancedMesh, Matrix4, MeshBasicMaterial, Object3D, Vector3 } from "three";
import { on } from "../../core/events.js";
import { invalidate, onBeforeDraw, onFrame } from "../../core/frame.js";
import { RES, U, heightAt, wx, wz } from "../../core/grid.js";
import { voxelMaterial } from "../../render/material.js";
import { replaceOnce } from "../../render/patch.js";
import { nearBox } from "../landmarks/pick.js";
import { CAR_L, CAR_W } from "../props/place.js";
import { PEAK_CARS, PEAK_PEDS, targets } from "./density.js";
import { buildGraph, endNode, nearestSegment, pickWeighted, pointOn, sampleRoute, segmentIndex, startNode, tangent, walksOffRoads } from "./graph.js";
import { CAR_COLORS, SHIRT_COLORS, UMBRELLA_COLORS, VOXEL_M, carVoxels, centredGlow, centredMesh, pedVoxels } from "./models.js";

const MAX_CARS = 72, MAX_PEDS = 72;
// Collision and gap stats (stats(), debugHits()) only under ?debug: they are
// pure diagnostics, and the walker check alone is up to 72 x 72 pairs a tick.
const DIAG = new URLSearchParams(location.search).has("debug");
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
const CLUSTER_M = 15; // junctions closer than this along the roads are one box
// Dead ends: U-turn speed, three-point turn below this road width.
const UTURN_V = 2, KTURN_V = 1.8, KTURN_W = 5;
// Pedestrians: lookahead, sidestep, following distance.
const LOOK_M = 3, DODGE_M = 0.6, PASS_M = 0.8, FOLLOW_M = 1.2, BUCKET_M = 8;
// Parked cars: clearance to a walker's centre, step-out lead, step speed.
const PARK_CLEAR_M = 0.35, PARK_LEAD_M = 1.2, PARK_STEP = 1.5; // m, m, m/s
// Passing parked cars: clearance (m), lane ramp (m sideways per m along),
// how far ahead (m) a car looks for one it can't pass beside an oncoming car.
const PASS_CLEAR_M = 0.35, PASS_SLOPE = 0.12, PASS_LOOK_M = 25, YAW_MAX = 0.05;
// Walkers and cars: band beyond a car's side a walker in it stops the car
// (m), where a walker steps to for a passing car (m), longest kerb wait (s).
const PED_BAND_M = 0.3, PED_STEP_M = 0.5, KERB_MAX_S = 20;
// Body guard: outline gap a car keeps to moving cars in its path and to
// standing ones (m; stop lines keep 0.3 m off the lanes), how far ahead it
// looks (s), and how long a standing car may hold it (s, then it creeps on).
const GUARD_M = 0.5, GUARD_STAND_M = 0.1, GUARD_T = 1.0, GUARD_HOLD_S = 3;
// Narrow roads: while an oncoming car is this close (m), both lanes move out
// to at least SQUEEZE_M from the centre line (0.3 m between the cars, onto
// the kerb if need be), and ease back after.
const SQUEEZE_M = CAR_W / 2 + 0.15, SQUEEZE_LOOK_M = 25;

// The shared voxel material, plus: pure white vertex colours take the
// instance colour (car bodies, shirts). Night uniforms are the scene's.
// Also the parked cars' (props/index.js), under their own cache key.
export function trafficMaterial(base, cacheKey = "traffic-voxel") {
  const m = voxelMaterial();
  const compile = m.onBeforeCompile;
  m.onBeforeCompile = (s, r) => {
    compile(s, r);
    Object.assign(s.uniforms, base.userData.uniforms);
    s.vertexShader = replaceOnce(s.vertexShader, "#include <color_vertex>", `vColor = color;
#ifdef USE_INSTANCING_COLOR
if (min(min(color.r, color.g), color.b) > 0.996) vColor.rgb *= instanceColor;
#endif`, "traffic instance colour");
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
  const walkFix = walksOffRoads(walks, roads, U); // footpaths drawn on a carriageway -> its sidewalk
  // Where walkers count as on the road: the carriageway plus 0.3 m, or the
  // moving cars' envelope plus 0.2 m where that is wider (narrow roads).
  for (const e of roads.edges) e.kerb = Math.max(e.width / 2 + 0.3, Math.max(0.8, Math.min(2.0, e.width * 0.25)) + CAR_W / 2 + 0.2) * U;
  const roadIdx = segmentIndex(roads.edges);
  const roadAt = (x, y) => nearestSegment(roadIdx, x, y, 5 * U, (d, s) => s.e.kerb);

  // ---- meshes
  const tmat = trafficMaterial(mat);
  const carVox = carVoxels();
  const scale = VOXEL_M * U; // world units per model voxel
  const glowMat = new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending, fog: false });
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
  // Follow mode (features/follow.js): instCar maps instance index -> car for picking.
  const instCar = [];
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
  const inc = roads.nodes.map(() => []);
  for (const e of roads.edges) { inc[e.a].push(e); if (e.b !== e.a) inc[e.b].push(e); }
  {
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
  // Junction boxes: junctions under CLUSTER_M apart along the roads (through
  // plain road nodes) are one box. jcl[n]: the box of junction n (-1: none);
  // inner[e.id]: the box an edge between its junctions lies in (-1: none).
  const jcl = new Int32Array(roads.nodes.length).fill(-1);
  const inner = new Int32Array(roads.edges.length).fill(-1);
  {
    const up = roads.nodes.map((_, n) => n);
    const find = (n) => { while (up[n] !== n) n = up[n] = up[up[n]]; return n; };
    const isJ = (n) => roadDeg[n] >= 3 && !roads.border.has(n);
    const paths = [];
    for (let n = 0; n < roads.nodes.length; n++) {
      if (!isJ(n)) continue;
      for (const e0 of inc[n]) {
        let cur = n, e = e0, len = 0;
        const path = [];
        for (;;) {
          path.push(e);
          len += e.len * RES;
          const o = e.a === cur ? e.b : e.a;
          if (len >= CLUSTER_M || o === n) break;
          if (isJ(o)) { up[find(o)] = find(n); paths.push([n, path]); break; }
          if (roadDeg[o] !== 2 || roads.border.has(o)) break;
          const nx = inc[o].find((x) => x !== e);
          if (!nx) break;
          cur = o; e = nx;
        }
      }
    }
    for (let n = 0; n < roads.nodes.length; n++) if (roadDeg[n] >= 3) jcl[n] = find(n);
    for (const [n, path] of paths) for (const e of path) inner[e.id] = jcl[n];
  }

  // ---- state
  const cars = [], peds = [];
  let enabled = true, night = 0, raining = false, tgt = { cars: 0, peds: 0, match: null, nightMain: false };
  let lastT = null, lastTick = -Infinity, lastPop = -Infinity, lastTarget = -Infinity, lastInv = -Infinity;
  let anyVisible = false, shownCars = false, shownPeds = false, costMs = 0;
  let arrivals = 0, waitPeak = 0, pedMinM = Infinity, pedIds = 0, carIds = 0;
  // Since the last refill / resetStats(): closest moving to parked car (m,
  // body to body) and walkers inside a car's outline (once per pair per 2 s).
  let minParkedGapM = Infinity, pedCarHits = 0, simT = 0;
  const hitSeen = new Map();
  // Moving car outlines overlapping (once per pair per 2 s, by cause), the
  // longest wait after a car was forced (s), mean car speed (m/s), and the
  // last 20 overlaps for ?debug (debugHits()).
  let carHits = { same: 0, oncoming: 0, crossing: 0 }, forcedWaitMax = 0, speedSum = 0, speedT = 0, guardHoldMax = 0, oncomingMinGapM = Infinity;
  const carSeen = new Map(), lastHits = [];
  const v3 = new Vector3(), dummy = new Object3D(), pickM = new Matrix4();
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
  // car: the car taking the turn, if known; a followed (pinned) car keeps
  // away from roads that leave the crop where it can.
  function nextCar(e, dir, car) {
    const n = endNode(e, dir);
    const cands = roads.out[n].filter((c) => c.e !== e);
    if (!cands.length) return roads.border.has(n) ? null : { e, dir: -dir }; // leave, or turn at a dead end
    tangent(e, dir, false, T0);
    const stay = car?.pinned;
    return pickWeighted(cands, (c) => {
      tangent(c.e, c.dir, true, T1);
      const straight = 0.25 + 0.75 * (1 + T0[0] * T1[0] + T0[1] * T1[1]) / 2;
      const w = CLASS_W[c.e.cls] ?? 1;
      const out = stay && roads.border.has(endNode(c.e, c.dir)) ? 0.02 : 1;
      return (tgt.nightMain ? w * w : w) * straight * (deadNode[endNode(c.e, c.dir)] ? 0.12 : 1) * out;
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
  // Speed limit (m/s) of a car on edge e: the limit, scaled by its driver.
  const vmaxOn = (c, e) => (e.kmh / 3.6) * SPEED_SCALE * c.drive;
  // Speed (m/s) to take the junction at the end of the current edge (and
  // the next edge's limit).
  function turnSpeed(c) {
    if (!c.next) return c.vmax;
    const vmax = Math.min(c.vmax, vmaxOn(c, c.next.e));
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
    a.next = next(a.e, a.dir, a);
  }

  // ---- spawning
  const carEdgeW = (e) => (inner[e.id] >= 0 || (tgt.nightMain && !MAIN.has(e.cls)) ? 0 : (CLASS_W[e.cls] ?? 1) * e.len);
  function placeCar(e, dir, s, appear) {
    const c = {
      e, dir, s, prev: null, next: null, v: 0, appear, leaving: false, color: Math.floor(Math.random() * CAR_COLORS.length),
      box: null, arr: 0, wait: 0, force: false, yieldTo: null, man: null, plan: null, uid: ++carIds, yaw: 0, passWait: false,
    };
    c.drive = rnd(0.9, 1.06);
    c.vmax = vmaxOn(c, e);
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
      id: ++pedIds, onRoad: false, kerbWait: 0, crossOK: false, cross: null, carOff: 0, vx: 0, vy: 0,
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
    // A followed car stays (clock jumps refill the rest).
    const keep = cars.filter((c) => c.pinned);
    cars.length = 0;
    cars.push(...keep);
    peds.length = 0;
    resetStats();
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
      const c = cars.find((a) => !a.leaving && !a.pinned && !a.onScreen) || cars.find((a) => !a.leaving && !a.pinned);
      if (c) c.leaving = true;
    }
    if (live(peds) < want(tgt.peds) && peds.length < MAX_PEDS) spawnPed(cam, false);
    else if (live(peds) > want(tgt.peds)) {
      const p = peds.find((a) => !a.leaving && !a.onScreen) || peds.find((a) => !a.leaving);
      if (p) p.leaving = true;
    }
  }

  // ---- junctions
  // A car's movement through the junction (box) ahead: approach edge (its
  // own, or (ae, adir), the next one), entry direction tin, exit edge (the
  // first one out of the box: the way through a box is planned now, c.plan)
  // and turn (cross of in and out: > 0.5 left, < -0.5 right). Fixed until
  // the car leaves the approach edge.
  function movement(c, ae = c.e, adir = c.dir) {
    if (c.from === ae && c.fromDir === adir) return;
    c.from = ae; c.fromDir = adir;
    let out = c.next;
    c.plan = [];
    if (ae !== c.e) c.plan.push(out = nextCar(ae, adir, c)); // the turn after the approach, chosen now
    while (inner[out.e.id] >= 0 && c.plan.length < 4) {
      const nx = nextCar(out.e, out.dir);
      if (!nx) break;
      c.plan.push(nx);
      out = nx;
    }
    c.exit = out.e;
    tangent(ae, adir, false, T0);
    tangent(out.e, out.dir, true, T1);
    c.tin = [T0[0], T0[1]];
    c.turn = T0[0] * T1[1] - T0[1] * T1[0];
    c.rank = rank(ae.cls);
  }
  // Do the movements of a (approaching) and o (approaching, or in the box) cross?
  function conflicts(a, o) {
    if (o.from === a.from && o.fromDir === a.fromDir) return false; // following through
    if (o.box != null && o.e === o.exit && o.e !== o.from) { // o is out of the box, on its way out
      if (o.e === a.from || o.s * RES > CAR_L + 1) return false;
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
        // Hold the box through it; release about 6 m out (or once further on).
        // (c.pre: claimed on the edge before a short approach.)
        if (c.e === c.from) c.pre = false;
        const held = inner[c.e.id] === c.box || (c.e === c.from && c.dir === c.fromDir) || (c.pre && c.next?.e === c.from);
        if (!held && (jcl[startNode(c.e, c.dir)] !== c.box || c.s * RES > RELEASE_M)) { c.box = null; c.from = null; }
        else { push(inBox, c.box, c); continue; }
      }
      if (inner[c.e.id] >= 0 && c.next && !c.man) { // inside a box without a claim: take it now
        movement(c);
        c.jn = inner[c.e.id];
        commit(c, "inner");
        push(inBox, c.box, c);
        continue;
      }
      // The approach: this edge, or the next one when this one ends at a
      // plain road node (short approach edges are claimed from before them).
      let ae = c.e, adir = c.dir, dEnd = (c.e.len - c.s) * RES;
      const m = endNode(c.e, c.dir);
      if (c.next && !c.man && roadDeg[m] === 2 && !roads.border.has(m) && inner[c.next.e.id] < 0 && roadDeg[endNode(c.next.e, c.next.dir)] >= 3) {
        ae = c.next.e; adir = c.next.dir; dEnd += ae.len * RES;
      }
      const n = c.next && !c.man && !isUturn(c) ? endNode(ae, adir) : -1;
      const stopM = n < 0 ? STOP_M : stopAt(ae, adir);
      if (n < 0 || roadDeg[n] < 3 || dEnd > Math.max(CLAIM_M + stopM - STOP_M, (c.v * c.v) / (2 * BRAKE) + stopM + 2)) {
        c.arr = 0; c.wait = 0; c.force = false;
        continue;
      }
      movement(c, ae, adir);
      c.dEnd = dEnd; c.jn = jcl[n]; c.stopM = stopM;
      if (!c.arr) {
        c.arr = ++arrivals;
        if (dEnd < stopM - 0.5) { commit(c, "appeared"); push(inBox, c.jn, c); continue; } // appeared inside the box
      }
      push(approach, c.jn, c);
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
        longest.forceAt = longest.wait;
        longest.yieldTo = box?.find((o) => conflicts(longest, o)) || null;
        for (const c of list) if (c !== longest && !c.yieldTo && conflicts(c, longest)) c.yieldTo = longest;
      }
    }
  }
  function commit(c, why) {
    c.box = c.jn; c.wait = 0; c.force = false; c.arr = 0; c.via = why; c.pre = c.e !== c.from;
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
    c.plan = null;
    c.man = null;
    return true;
  }

  // ---- simulation
  function stepCars(dt, cam, busList) {
    stepJunctions();
    fillCarBk();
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
      // Walkers in the lane ahead of the bumper (now, or where they walk to
      // by the time we'd get there), not those waiting at the kerb: stop
      // 1.2 m short.
      if (c.i != null) {
        const hx = Math.cos(c.heading), hy = Math.sin(c.heading), look = Math.max(8, (c.v * c.v) / (2 * BRAKE) + 6);
        for (const p of peds) {
          if (p.ri == null || p.appear < 0.3 || p.kerbWait) continue;
          const dx = (p.ri - c.i) * RES, dy = (p.rj - c.j) * RES;
          if (Math.abs(dx) > look + 3 || Math.abs(dy) > look + 3) continue;
          const along = dx * hx + dy * hy;
          if (along < CAR_L / 2 - 0.2 || along > look) continue;
          const t = Math.min(1.5, (along - CAR_L / 2) / Math.max(c.v, 1)), vx = p.vx * RES * t, vy = p.vy * RES * t;
          const lat = Math.min(Math.abs(dx * hy - dy * hx), Math.abs((dx + vx) * hy - (dy + vy) * hx));
          if (lat < CAR_W / 2 + PED_BAND_M) gapM = Math.min(gapM, MIN_GAP_M + along - CAR_L / 2 - 1.2);
        }
      }
      // Parked cars ahead that need the oncoming lane: wait short of them
      // while an oncoming car would meet us there. Two cars waiting for each
      // other: the older one goes.
      c.passWait = false;
      const zone = c.man || c.i == null ? null : passZone(c);
      if (zone && zone[0] * RES > 1) {
        const tClear = ((zone[1] + CAR_L * U) * RES) / Math.max(c.v, 3);
        for (const o of cars) {
          if (o === c || (o.passWait && o.uid > c.uid)) continue;
          let so; // o ahead of c, cells
          if (o.e === c.e && o.dir === -c.dir) so = c.e.len - o.s - c.s;
          else if (c.next && o.e === c.next.e && o.dir === -c.next.dir) so = c.e.len - c.s + c.next.e.len - o.s;
          else continue;
          if (so < zone[0] - CAR_L * U) continue; // already past the parked cars
          if (so - o.v * U * tClear < zone[1] + CAR_L * U) { c.passWait = true; break; }
        }
        if (c.passWait) gapM = Math.min(gapM, MIN_GAP_M + zone[0] * RES - 1);
      }
      const dEnd = (c.e.len - c.s) * RES;
      const vTurn = turnSpeed(c);
      const uturn = isUturn(c), reach = uturn ? turnReach(c) : 0;
      let vt = Math.min(c.vmax, Math.sqrt(vTurn * vTurn + 2 * BRAKE * Math.max(0, dEnd - reach * RES)), Math.max(0, (gapM - MIN_GAP_M) / HEADWAY_S));
      if (gapM < MIN_GAP_M) vt = 0;
      // Give way: stop at the stop line (4 m before the junction, or further
      // back, stopAt). Too close to stop for a car that only just claimed it: go.
      if (c.yieldTo) {
        const dStop = c.dEnd - c.stopM;
        if (c.yieldTo.box == null && c.wait === 0 && c.v * c.v > 2 * 3 * BRAKE * Math.max(0.01, dStop)) { c.yieldTo = null; c.close = true; }
        else {
          vt = Math.min(vt, Math.sqrt(2 * BRAKE * Math.max(0, dStop - 0.2)));
          c.wait += dt;
          if (c.wait > waitPeak) waitPeak = c.wait;
          if (c.force) forcedWait(c);
        }
      }
      if (!c.yieldTo && c.arr && c.dEnd <= c.stopM + 0.5) { commit(c, c.close ? "close" : "line"); c.close = false; }
      const vg = guardCap(c, vt);
      if (vg < vt - 1e-3) {
        vt = vg;
        if (c.v < 0.5) { c.guardT = (c.guardT || 0) + dt; if (c.guardT > guardHoldMax) guardHoldMax = c.guardT; }
      } else if (c.v > 2) c.guardT = 0; // let go once it's rolling again
      c.v = vt < c.v ? Math.max(vt, c.v - 3 * BRAKE * dt) : Math.min(vt, c.v + ACCEL * dt);
      c.s += c.v * dt * U;
      if (uturn && c.s >= c.e.len - reach) { c.s = Math.min(c.s, c.e.len); startTurn(c); }
      while (!c.man && c.s > c.e.len) {
        c.s -= c.e.len;
        if (!c.next) { c.gone = true; break; } // drove out of the crop
        enterEdge(c, c.next, c.plan?.length ? () => c.plan.shift() : nextCar);
        c.vmax = vmaxOn(c, c.e); // was the spawn edge's limit for the whole trip
      }
      if (c.gone) continue;
      if (c.man) { placeY(c, dt); continue; } // the turn takes over the pose from the next step
      // Pose: on the centre line, offset right by the lane, from a +-1.5 m tangent.
      sampleRoute(c, 0, P);
      sampleRoute(c, 1.5 * U, A);
      sampleRoute(c, -1.5 * U, B);
      let tx = A[0] - B[0], ty = A[1] - B[1];
      const tl = Math.hypot(tx, ty);
      // Lane: towards the crown past parked cars (follow the ramp exactly
      // when it narrows), else ease back out; yaw a little with the sidestep.
      const base = laneOff(c.e) < SQUEEZE_M * U && oncomingNear(c) ? SQUEEZE_M * U : laneOff(c.e);
      const want = laneAt(c.e, c.dir, c.s, c.next, c.prev, base), lane0 = c.lane;
      const capped = want < base - 1e-3;
      c.lane = c.init || (capped && want < c.lane) ? want : c.lane + (want - c.lane) * Math.min(1, dt * 2);
      const ds = c.v * dt * U;
      const yawT = ds > 1e-3 ? Math.max(-YAW_MAX, Math.min(YAW_MAX, Math.atan2(lane0 - c.lane, ds))) : 0;
      c.yaw += (yawT - c.yaw) * Math.min(1, dt * 6);
      if (tl > 1e-3) { tx /= tl; ty /= tl; } else { tx = Math.cos(c.heading ?? 0); ty = Math.sin(c.heading ?? 0); }
      const di = P[0] + ty * c.lane, dj = P[1] - tx * c.lane; // right of travel
      const h = Math.atan2(ty, tx) + (c.init ? 0 : c.yaw);
      // Straight onto the route (the offset line is smooth already): easing
      // the position made fast cars cut the inside of bends by up to 0.3 m.
      // Only a jump (the end of a turn manoeuvre) is eased out.
      const jump = Math.hypot(di - c.i, dj - c.j) > Math.max(0.3 * U, 2 * c.v * dt * U);
      const k = c.init || !jump ? 1 : Math.min(1, dt * 10);
      if (c.init) { c.i = di; c.j = dj; c.heading = h; }
      c.i += (di - c.i) * k; c.j += (dj - c.j) * k;
      c.heading += wrapAngle(h - c.heading) * Math.min(1, c.init ? 1 : dt * 9);
      placeY(c, dt);
      c.init = false;
      if (DIAG && parkedBk && c.appear > 0.5) parkedGap(c);
      // Fade in after spawning; leave (out of sight, or fade at the crop edge).
      const fadeOut = c.leaving || (!c.next && roads.border.has(endNode(c.e, c.dir)) && dEnd < 10);
      c.onScreen = shownCars && onScreen(c.i, c.j, c.y, cam);
      if (c.leaving && !c.onScreen) { c.gone = true; continue; }
      c.appear = Math.max(0, Math.min(1, c.appear + (fadeOut ? -dt : dt) / 0.6));
      if (fadeOut && c.appear <= 0) c.gone = true;
    }
    removeGone(cars);
    fillCarBk();
    if (DIAG) countCarHits(dt);
  }
  // ---- body guard: a last check that no two outlines meet
  const R0 = [0, 0, 0], R1 = [0, 0, 0];
  // sampleRoute, on along the planned way through a box (c.plan) too.
  function walk(c, d, out) {
    let s = c.s + d - c.e.len, st = c.next, k = 0;
    if (s <= 0 || !st) return sampleRoute(c, d, out);
    while (s > st.e.len && c.plan?.[k]) { s -= st.e.len; st = c.plan[k++]; }
    return pointOn(st.e, st.dir, Math.min(s, st.e.len), out);
  }
  // Pose on the lane line d cells along c's route -> out [i, j, heading].
  function routePose(c, d, out) {
    walk(c, d, P);
    walk(c, d + 1.5 * U, A);
    walk(c, d - 1.5 * U, B);
    let tx = A[0] - B[0], ty = A[1] - B[1];
    const tl = Math.hypot(tx, ty) || 1;
    tx /= tl; ty /= tl;
    out[0] = P[0] + ty * c.lane; out[1] = P[1] - tx * c.lane; out[2] = Math.atan2(ty, tx);
    return out;
  }
  // Pose of car c moved x cells along its route -> out [i, j, heading]: its
  // drawn pose shifted by how the lane line moves (straight on in a turn).
  function poseAhead(c, x, out) {
    if (c.man || x < 1e-4) {
      out[0] = c.i + Math.cos(c.heading) * x; out[1] = c.j + Math.sin(c.heading) * x; out[2] = c.heading;
      return out;
    }
    routePose(c, 0, R0);
    routePose(c, x, R1);
    out[0] = c.i + R1[0] - R0[0]; out[1] = c.j + R1[1] - R0[1]; out[2] = c.heading + wrapAngle(R1[2] - R0[2]);
    return out;
  }
  const gp = [0, 0, 0], gb = new Float64Array(8), go = new Float64Array(8);
  const gapAt = (c, x) => (poseAhead(c, x, gp), boxGap(carBox(gp[0], gp[1], gp[2], gb), go) * RES);
  // Highest speed (<= vt, m/s) at which c keeps GUARD_M to every moving car
  // whose path it would cut over the next GUARD_T: the car whose nose is
  // behind (further from where they'd meet; ties by uid) gives way, and
  // keeps giving way to that car while they're close (c.gy). It keeps
  // GUARD_STAND_M to standing cars, unless one has held it for GUARD_HOLD_S
  // (a car waiting at the junction for c: no deadlock).
  // Oncoming cars on the open road are left to their lanes.
  function guardCap(c, vt) {
    if (c.i == null || c.appear < 0.5 || vt < 0.05) return vt;
    const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
    const gi = Math.floor((c.i * RES) / BUCKET_M), gj = Math.floor((c.j * RES) / BUCKET_M);
    let cap = vt;
    for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) {
      const list = carBk.get((gi + a) * 4096 + gj + b);
      if (list) for (const o of list) {
        if (o === c) continue;
        const dx = (o.i - c.i) * RES, dy = (o.j - c.j) * RES;
        if (Math.hypot(dx, dy) > CAR_L + GUARD_M + (cap + o.v) * GUARD_T) continue;
        const ox = Math.cos(o.heading), oy = Math.sin(o.heading);
        if (hx * ox + hy * oy < -0.7 && c.box == null && o.box == null) continue;
        if (o.gy === c.uid && simT - o.gyT < 0.5) continue; // o gives way to us
        const aC = dx * hx + dy * hy, aO = -(dx * ox + dy * oy);
        const moving = o.v > 0.5, sticky = c.gy === o.uid && simT - c.gyT < 0.5;
        if (moving && !sticky && (aC < aO - 0.1 || (Math.abs(aC - aO) <= 0.1 && c.uid < o.uid))) continue; // we're ahead: o gives way
        if (!moving && c.guardT > GUARD_HOLD_S) continue;
        const margin = moving ? GUARD_M : GUARD_STAND_M;
        for (let k = 1; k <= 4; k++) {
          const tau = (GUARD_T * k) / 4;
          poseAhead(o, o.v * tau * U, gp);
          carBox(gp[0], gp[1], gp[2], go);
          const g0 = gapAt(c, 0), need = Math.min(margin, g0 - 1e-3);
          if (need <= 0) continue; // touching already: braking won't part them
          let x = cap * tau * U;
          if (gapAt(c, x) >= need) continue;
          let lo = 0;
          for (let it = 0; it < 6; it++) { const m = (lo + x) / 2; if (gapAt(c, m) >= need) lo = m; else x = m; }
          cap = Math.min(cap, lo / (tau * U));
          if (moving) { c.gy = o.uid; c.gyT = simT; }
        }
      }
    }
    return cap;
  }
  // Moving cars by an 8 m bucket grid (guard, stats).
  const carBk = new Map();
  function fillCarBk() {
    carBk.clear();
    for (const c of cars) if (c.i != null && c.appear >= 0.5) push(carBk, bkey(c.i, c.j), c);
  }
  // Moving cars whose outlines overlap (stats).
  const ca = new Float64Array(8), cbx = new Float64Array(8), forcedLog = [], forcedSeen = new Set();
  const logTo = (list, entry, max) => { list.push(entry); if (list.length > max) list.shift(); };
  const carInfo = (c) => ({
    uid: c.uid, e: c.e.id, dir: c.dir, w: c.e.width, cls: c.e.cls, v: +c.v.toFixed(2), lane: +(c.lane * RES).toFixed(2),
    box: c.box, from: c.from?.id ?? null, exit: c.exit?.id ?? null, turn: c.turn != null ? +c.turn.toFixed(2) : null, rank: c.rank ?? null,
    yieldTo: c.yieldTo?.uid ?? null, force: c.force, man: !!c.man, passWait: c.passWait,
  });
  // A forced car still waiting (stats): the longest such wait, and for
  // ?debug (debugForced()) each car it waits for after 2 s.
  function forcedWait(c) {
    const w = c.wait - c.forceAt, y = c.yieldTo, k = c.uid + ":" + y.uid;
    if (w > forcedWaitMax) forcedWaitMax = w;
    if (w <= 2 || forcedSeen.has(k)) return;
    forcedSeen.add(k);
    const yInfo = { ...carInfo(y), via: y.via, dEnd: y.dEnd != null ? +y.dEnd.toFixed(1) : null, s: +(y.s * RES).toFixed(1), len: +(y.e.len * RES).toFixed(1) };
    logTo(forcedLog, { t: +simT.toFixed(1), after: +w.toFixed(1), c: carInfo(c), y: yInfo }, 30);
  }
  function countCarHits(dt) {
    for (const c of cars) if (c.i != null && c.appear >= 0.5) { speedSum += c.v * dt; speedT += dt; }
    for (const c of cars) {
      if (c.i == null || c.appear < 0.5) continue;
      const gi = Math.floor((c.i * RES) / BUCKET_M), gj = Math.floor((c.j * RES) / BUCKET_M);
      carBox(c.i, c.j, c.heading, ca);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const list = carBk.get((gi + a) * 4096 + gj + b);
        if (list) for (const o of list) {
          if (o.uid <= c.uid || Math.hypot(o.i - c.i, o.j - c.j) * RES > CAR_L + 0.5) continue;
          const g = boxGap(ca, carBox(o.i, o.j, o.heading, cbx)) * RES, dot = Math.cos(o.heading - c.heading);
          if (c.box == null && o.box == null && dot < -0.7 && g < oncomingMinGapM) oncomingMinGapM = g;
          if (g > 0) continue;
          const k = c.uid * 65536 + o.uid, last = carSeen.get(k);
          carSeen.set(k, simT);
          if (last != null && simT - last <= 2) continue;
          let tag = "crossing";
          if (dot > 0.7) tag = "same";
          else if (dot < -0.7) tag = "oncoming";
          carHits[tag]++;
          logTo(lastHits, { t: +simT.toFixed(1), tag, i: +((c.i + o.i) / 2).toFixed(1), j: +((c.j + o.j) / 2).toFixed(1), a: carInfo(c), b: carInfo(o) }, 20);
        }
      }
    }
    if (carSeen.size > 256) for (const [k, t] of carSeen) if (simT - t > 2) carSeen.delete(k);
  }
  // Track the closest approach of a moving car to a parked one (stats).
  const cb = new Float64Array(8);
  function parkedGap(c) {
    carBox(c.i, c.j, c.heading, cb);
    const bi = Math.floor(c.i / PBK), bj = Math.floor(c.j / PBK), r2 = ((CAR_L + 1.5) * U) ** 2;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const list = parkedBk.get((bi + a) * 4096 + bj + b);
      if (list) for (const pb of list) {
        const pi = (pb[0] + pb[4]) / 2, pj = (pb[1] + pb[5]) / 2;
        if ((pi - c.i) ** 2 + (pj - c.j) ** 2 > r2) continue;
        const g = boxGap(cb, pb) * RES;
        if (g < minParkedGapM) minParkedGapM = g;
      }
    }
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
  const SEG_B = 32; // cells per bucket of edgeSegments
  // Edge segments as [edge, index], by bucket (bi * 4096 + bj).
  function edgeSegments(edges) {
    const segs = new Map();
    for (const e of edges) {
      const p = e.pts;
      for (let q = 0; q < p.length / 2 - 1; q++) {
        const x0 = Math.min(p[2 * q], p[2 * q + 2]), x1 = Math.max(p[2 * q], p[2 * q + 2]);
        const y0 = Math.min(p[2 * q + 1], p[2 * q + 3]), y1 = Math.max(p[2 * q + 1], p[2 * q + 3]);
        for (let bi = Math.floor(x0 / SEG_B); bi <= Math.floor(x1 / SEG_B); bi++) for (let bj = Math.floor(y0 / SEG_B); bj <= Math.floor(y1 / SEG_B); bj++) push(segs, bi * 4096 + bj, [e, q]);
      }
    }
    return segs;
  }
  // Each edge's nearest segment to (x, y) within reach -> Map(edge -> [dist, q, u]).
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
    laneCaps = null;
    parkedBk = null;
    if (!list?.length) return 0;
    roadCaps(list);
    const segs = edgeSegments(walks.edges), reach = 8 * U;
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
  // Parked cars along the roads: per road edge and direction, sampled every
  // cell from node a, the largest lane offset (cap, cells right of travel) a
  // passing car may drive at, and the smallest (floor: a car parked on the
  // far side), keeping PASS_CLEAR_M from the parked car's real outline (the
  // moving car squared to the road there), ramped at PASS_SLOPE either side
  // so cars ease over. edge id -> { cap: [dir +1, dir -1], floor: [...] }.
  let laneCaps = null, parkedBk = null;
  const PBK = 16; // cells per bucket of parked cars (stats)
  function roadCaps(list) {
    laneCaps = new Map();
    parkedBk = new Map();
    const segs = edgeSegments(roads.edges), reach = (CAR_L + 2) * U;
    const hl = (CAR_L / 2 + PASS_CLEAR_M) * U, side = (CAR_W / 2 + PASS_CLEAR_M) * U;
    const C = [0, 0], F = [0, 0], Bk = [0, 0], Y = [0, 0];
    for (const pc of list) {
      const b = carBox(pc.i, pc.j, pc.h, new Float64Array(8));
      push(parkedBk, Math.floor(pc.i / PBK) * 4096 + Math.floor(pc.j / PBK), b);
      for (const [e, [, q, u]] of nearestPerEdge(segs, pc.i, pc.j, reach)) {
        const s0 = e.cum[q] + u * (e.cum[q + 1] - e.cum[q]), n = Math.floor(e.len) + 1;
        let rec = laneCaps.get(e.id);
        if (!rec) {
          const arr = (v) => new Float32Array(n).fill(v);
          laneCaps.set(e.id, rec = { cap: [arr(Infinity), arr(Infinity)], floor: [arr(-Infinity), arr(-Infinity)] });
        }
        for (let k = Math.max(0, Math.floor(s0 - reach)); k <= Math.min(n - 1, Math.ceil(s0 + reach)); k++) {
          pointOn(e, 1, k, C);
          pointOn(e, 1, Math.min(e.len, k + 1.5 * U), F);
          pointOn(e, 1, Math.max(0, k - 1.5 * U), Bk);
          let tx = F[0] - Bk[0], ty = F[1] - Bk[1];
          const tl = Math.hypot(tx, ty) || 1;
          tx /= tl; ty /= tl;
          // The parked outline's lateral extent (y > 0 right of a -> b) where
          // it is beside a moving car here (|x| < hl).
          Y[0] = Infinity; Y[1] = -Infinity;
          for (let v = 0; v < 4; v++) {
            const w = (v + 1) % 4, ax = b[2 * v] - C[0], ay = b[2 * v + 1] - C[1], bx = b[2 * w] - C[0], by = b[2 * w + 1] - C[1];
            slabY(ax * tx + ay * ty, ax * ty - ay * tx, bx * tx + by * ty, bx * ty - by * tx, hl, Y);
          }
          if (Y[0] > Y[1]) continue;
          if (Y[0] > 0) {
            rec.cap[0][k] = Math.min(rec.cap[0][k], Y[0] - side);
            rec.floor[1][k] = Math.max(rec.floor[1][k], side - Y[0]);
          } else if (Y[1] < 0) {
            rec.cap[1][k] = Math.min(rec.cap[1][k], -Y[1] - side);
            rec.floor[0][k] = Math.max(rec.floor[0][k], Y[1] + side);
          }
        }
      }
    }
    for (const rec of laneCaps.values()) {
      for (const d of [0, 1]) { ramp(rec.cap[d], PASS_SLOPE); ramp(rec.floor[d], -PASS_SLOPE); }
      rec.min = rec.cap.map((a) => a.reduce((m, v) => Math.min(m, v), Infinity));
    }
  }
  // Limit the change between neighbouring samples to slope (min / max envelope).
  function ramp(a, slope) {
    const lo = slope > 0;
    for (let k = 1; k < a.length; k++) a[k] = lo ? Math.min(a[k], a[k - 1] + slope) : Math.max(a[k], a[k - 1] + slope);
    for (let k = a.length - 2; k >= 0; k--) a[k] = lo ? Math.min(a[k], a[k + 1] + slope) : Math.max(a[k], a[k + 1] + slope);
  }
  // y range of segment (x0, y0)-(x1, y1) within |x| <= h, into Y.
  function slabY(x0, y0, x1, y1, h, Y) {
    let t0 = 0, t1 = 1;
    const dx = x1 - x0;
    if (Math.abs(dx) < 1e-9) { if (Math.abs(x0) > h) return; } else {
      let ta = (-h - x0) / dx, tb = (h - x0) / dx;
      if (ta > tb) { const t = ta; ta = tb; tb = t; }
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
      if (t0 > t1) return;
    }
    const ya = y0 + (y1 - y0) * t0, yb = y0 + (y1 - y0) * t1;
    Y[0] = Math.min(Y[0], ya, yb); Y[1] = Math.max(Y[1], ya, yb);
  }
  // Lane cap (which 0) or floor (1), cells, at s along (e, dir); none: +-Infinity.
  function capAt(e, dir, s, which) {
    const rec = laneCaps?.get(e.id);
    if (!rec) return which ? -Infinity : Infinity;
    const a = (which ? rec.floor : rec.cap)[dir > 0 ? 0 : 1];
    const x = Math.max(0, Math.min(a.length - 1, dir > 0 ? s : e.len - s)), k = Math.floor(x), f = x - k;
    const v0 = a[k], v1 = a[Math.min(a.length - 1, k + 1)];
    if (!Number.isFinite(v0) || !Number.isFinite(v1)) return which ? Math.max(v0, v1) : Math.min(v0, v1);
    return v0 + (v1 - v0) * f;
  }
  // Lane (cells right of the centre line) at s on (e, dir), with the ramps
  // running on from the previous / next edge.
  function laneAt(e, dir, s, next, prev, base = laneOff(e)) {
    if (!laneCaps) return base;
    let cap = capAt(e, dir, s, 0), floor = capAt(e, dir, s, 1);
    if (next) {
      const d = (e.len - s) * PASS_SLOPE;
      cap = Math.min(cap, capAt(next.e, next.dir, 0, 0) + d);
      floor = Math.max(floor, capAt(next.e, next.dir, 0, 1) - d);
    }
    if (prev) {
      const d = s * PASS_SLOPE;
      cap = Math.min(cap, capAt(prev.e, prev.dir, prev.e.len, 0) + d);
      floor = Math.max(floor, capAt(prev.e, prev.dir, prev.e.len, 1) - d);
    }
    return Math.max(Math.min(base, cap), floor);
  }
  // Ahead of c (up to PASS_LOOK_M): where its lane needs the oncoming lane
  // to pass parked cars -> [from, to] cells ahead, or null.
  function passZone(c) {
    if (!laneCaps || c.e.oneway) return null;
    // An oncoming car still keeps its clearance (on a narrow road both squeeze out).
    const narrow = laneOff(c.e) < SQUEEZE_M * U, sq = narrow ? SQUEEZE_M * U : undefined;
    const safe = narrow ? (CAR_W + 0.3) * U - sq - 1e-3 : -laneOff(c.e) + (CAR_W + PASS_CLEAR_M) * U;
    const low = (e, dir) => (laneCaps.get(e.id)?.min[dir > 0 ? 0 : 1] ?? Infinity) < safe;
    if (!low(c.e, c.dir) && !(c.next && low(c.next.e, c.next.dir))) return null;
    let from = -1;
    for (let d = 0; d <= PASS_LOOK_M * U; d += U) {
      const s = c.s + d;
      const l = s <= c.e.len ? laneAt(c.e, c.dir, s, c.next, null, sq) : c.next ? laneAt(c.next.e, c.next.dir, s - c.e.len, null, null) : Infinity;
      if (l < safe) { if (from < 0) from = d; } else if (from >= 0) return [from, d];
    }
    return from >= 0 ? [from, PASS_LOOK_M * U] : null;
  }
  // An oncoming car on this edge or the next within SQUEEZE_LOOK_M ahead?
  function oncomingNear(c) {
    if (c.e.oneway) return false;
    for (const o of cars) {
      let so; // o ahead of c, cells
      if (o.e === c.e && o.dir === -c.dir) so = c.e.len - o.s - c.s;
      else if (c.next && o.e === c.next.e && o.dir === -c.next.dir) so = c.e.len - c.s + c.next.e.len - o.s;
      else continue;
      if (so > -CAR_L * U && so < SQUEEZE_LOOK_M * U) return true;
    }
    return false;
  }
  // The four corners (cells) of a car's outline at (i, j), heading h.
  function carBox(i, j, h, out) {
    const hx = Math.cos(h), hy = Math.sin(h), a = (CAR_L / 2) * U, b = (CAR_W / 2) * U;
    out[0] = i + hx * a - hy * b; out[1] = j + hy * a + hx * b;
    out[2] = i + hx * a + hy * b; out[3] = j + hy * a - hx * b;
    out[4] = i - hx * a + hy * b; out[5] = j - hy * a - hx * b;
    out[6] = i - hx * a - hy * b; out[7] = j - hy * a + hx * b;
    return out;
  }
  const inBoxPt = (b, x, y) => {
    let sg = 0;
    for (let v = 0; v < 4; v++) {
      const w = (v + 1) % 4, cr = (b[2 * w] - b[2 * v]) * (y - b[2 * v + 1]) - (b[2 * w + 1] - b[2 * v + 1]) * (x - b[2 * v]);
      sg |= cr > 0 ? 1 : cr < 0 ? 2 : 0;
    }
    return sg !== 3;
  };
  // Gap between two car outlines (cells; 0 when they touch or overlap).
  function boxGap(A, B) {
    for (let v = 0; v < 4; v++) if (inBoxPt(B, A[2 * v], A[2 * v + 1]) || inBoxPt(A, B[2 * v], B[2 * v + 1])) return 0;
    let d = Infinity;
    for (const [P1, P2] of [[A, B], [B, A]]) {
      for (let v = 0; v < 4; v++) for (let w = 0; w < 4; w++) {
        const ax = P2[2 * w], ay = P2[2 * w + 1], dx = P2[2 * ((w + 1) % 4)] - ax, dy = P2[2 * ((w + 1) % 4) + 1] - ay;
        const l2 = dx * dx + dy * dy, x = P1[2 * v], y = P1[2 * v + 1];
        const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        d = Math.min(d, Math.hypot(ax + t * dx - x, ay + t * dy - y));
      }
    }
    return d;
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

  // ---- walkers and the carriageway
  // May a walker's figure step to (x, y)? Stepping onto a carriageway across
  // it waits at the kerb while a car would reach the crossing within the
  // crossing time + 1 s. fast: the figure is catching up a jump (1.8x pace).
  function mayStep(p, x, y, fast) {
    const hit = roadAt(x, y);
    if (!hit) { p.onRoad = false; p.crossOK = false; return true; }
    const blk = carBlocks(x, y, p.ri, p.rj);
    if (blk) { sidestep(p, blk, Math.hypot(x - p.ri, y - p.rj)); return false; } // never into a car
    if (p.onRoad || p.crossOK) { p.onRoad = true; p.crossOK = false; return true; }
    const { s } = hit, sl = Math.sqrt(s.l2) || 1;
    const mx = x - p.ri, my = y - p.rj, ml = Math.hypot(mx, my) || 1;
    const sin = Math.abs(mx * s.dy - my * s.dx) / (ml * sl);
    if (sin < 0.5) { p.onRoad = true; return true; } // along the road, not across it
    const crossM = (2 * s.e.kerb * RES) / sin;
    p.cross = { x: s.ax + hit.u * s.dx, y: s.ay + hit.u * s.dy, w: s.e.kerb * RES, t: crossM / (fast ? p.v * 1.8 : p.v) + 1 };
    if (carComing(p.cross)) { p.kerbWait = 1e-3; return false; }
    p.onRoad = true;
    return true;
  }
  // Would a car reach the crossing cr ({x, y}: on the centre line, w: half
  // width in m, t: s) within cr.t? Cars along the road, and any car heading
  // for it from within 12 m (turning in at a junction).
  function carComing(cr) {
    for (const c of cars) {
      if (c.i == null || c.appear < 0.2) continue;
      const dx = cr.x - c.i, dy = cr.y - c.j;
      if (Math.abs(dx) > 110 * U || Math.abs(dy) > 110 * U) continue;
      const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
      const along = (dx * hx + dy * hy) * RES;
      if (along < -(CAR_L / 2 + 0.8)) continue;
      if (Math.abs(dx * hy - dy * hx) * RES > cr.w + 1 && Math.hypot(dx, dy) * RES > 12) continue;
      if (Math.max(0, along - CAR_L / 2 - 1) / Math.max(c.v, 0.3) < cr.t) return true;
    }
    return false;
  }
  // A walker blocked by car c steps sideways out of its way instead (by
  // step cells, away from its centre line), so neither waits for the other.
  function sidestep(p, c, step) {
    const hx = Math.cos(c.heading), hy = Math.sin(c.heading), lat = (p.ri - c.i) * hy - (p.rj - c.j) * hx;
    if (Math.abs(lat) * RES > CAR_W / 2 + PED_BAND_M + 0.05) return;
    const sg = lat >= 0 ? 1 : -1; // right of the car: +
    p.ri += hy * sg * step; p.rj -= hx * sg * step;
  }
  // Would a walker stepping from (x0, y0) to (x, y) come within 0.3 m of a
  // car's outline, closer than it was? -> that car, or null.
  function carBlocks(x, y, x0, y0) {
    for (const c of cars) {
      if (c.i == null || c.appear < 0.2) continue;
      const dx = (x - c.i) * RES, dy = (y - c.j) * RES;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) continue;
      const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
      if (Math.abs(dx * hx + dy * hy) > CAR_L / 2 + 0.3 || Math.abs(dx * hy - dy * hx) > CAR_W / 2 + 0.3) continue;
      if (Math.hypot(dx, dy) < Math.hypot((x0 - c.i) * RES, (y0 - c.j) * RES)) return c;
    }
    return null;
  }
  // Sideways step (cells, walker's right) that takes a walker at (x, y) on
  // the carriageway out of the way of the cars coming along it: to the
  // car's right (the kerb) unless clearly on its left.
  function carPush(p, x, y) {
    let best = 0;
    for (const c of cars) {
      if (c.i == null || c.appear < 0.2) continue;
      const dx = x - c.i, dy = y - c.j;
      if (Math.abs(dx) > 30 * U || Math.abs(dy) > 30 * U) continue;
      const hx = Math.cos(c.heading), hy = Math.sin(c.heading), cos = p.fx * hx + p.fy * hy;
      if (Math.abs(cos) < 0.7) continue; // crossing, not walking along
      const along = (dx * hx + dy * hy) * RES, lat = (dx * hy - dy * hx) * RES;
      if (along < -CAR_L / 2 - 6 || along > 25) continue; // coming, or standing in the way
      const need = CAR_W / 2 + PED_STEP_M - Math.abs(lat);
      if (need <= 0) continue;
      const r = (lat >= -0.15 ? 1 : -1) * need * cos;
      if (Math.abs(r) > Math.abs(best)) best = r;
    }
    return Math.max(-1.4, Math.min(1.4, best)) * U;
  }
  // Walkers inside a car's outline (stats): once per pair per 2 s.
  function countHits() {
    for (const c of cars) {
      if (c.i == null || c.appear < 0.5) continue;
      const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
      for (const p of peds) {
        if (p.ri == null || p.appear < 0.5) continue;
        const dx = (p.ri - c.i) * RES, dy = (p.rj - c.j) * RES;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) continue;
        if (Math.abs(dx * hx + dy * hy) >= CAR_L / 2 || Math.abs(dx * hy - dy * hx) >= CAR_W / 2) continue;
        const k = c.uid * 65536 + p.id, last = hitSeen.get(k);
        if (last == null || simT - last > 2) {
          pedCarHits++;
          const pInfo = { id: p.id, e: p.e.id, kerbWait: +p.kerbWait.toFixed(1), onRoad: p.onRoad, crossOK: p.crossOK, pause: +p.pause.toFixed(1), v: +p.vEff.toFixed(2), wait: p.waitNode };
          logTo(lastHits, { t: +simT.toFixed(1), tag: "ped", i: +p.ri.toFixed(1), j: +p.rj.toFixed(1), a: carInfo(c), p: pInfo }, 20);
        }
        hitSeen.set(k, simT);
      }
    }
    if (hitSeen.size > 256) for (const [k, t] of hitSeen) if (simT - t > 2) hitSeen.delete(k);
  }
  function resetStats() {
    minParkedGapM = Infinity; pedCarHits = 0; waitPeak = 0;
    hitSeen.clear();
    carHits = { same: 0, oncoming: 0, crossing: 0 }; forcedWaitMax = 0; speedSum = 0; speedT = 0; guardHoldMax = 0; oncomingMinGapM = Infinity;
    forcedLog.length = 0; forcedSeen.clear();
    carSeen.clear(); lastHits.length = 0;
  }

  function stepPeds(dt, cam) {
    fillBuckets();
    pedMinM = Infinity;
    for (const p of peds) {
      if (p.kerbWait) {
        p.kerbWait += dt;
        if (p.kerbWait > KERB_MAX_S || !carComing(p.cross)) { p.kerbWait = 0; p.crossOK = true; }
      }
      // Hold position while the figure catches up with a jump (corners,
      // crossing to the other sidewalk), or while waiting at a stop.
      const lag = p.ri == null ? 0 : Math.hypot(p.di - p.ri, p.dj - p.rj) * RES;
      if (p.pause > 0) { p.pause -= dt; if (p.pause <= 0) p.waitNode = -1; }
      if (p.turn > 0) p.turn -= dt;
      const walking = p.pause <= 0 && p.turn <= 0 && lag < 1.5 && !p.kerbWait;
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
      // On the carriageway: step aside for a car coming along it.
      const push = p.onRoad ? carPush(p, P[0] + ty * off, P[1] - tx * off) : 0;
      p.carOff += Math.max(-1.5 * PARK_STEP * dt * U, Math.min(1.5 * PARK_STEP * dt * U, push - p.carOff));
      off += p.carOff;
      p.di = P[0] + ty * off; p.dj = P[1] - tx * off;
      if (p.init) { p.ri = p.di; p.rj = p.dj; p.heading = Math.atan2(ty, tx); p.init = false; p.onRoad = !!roadAt(p.ri, p.rj); }
      const dx = p.di - p.ri, dy = p.dj - p.rj, d = Math.hypot(dx, dy);
      const maxStep = p.v * 1.8 * dt * U;
      const ri0 = p.ri, rj0 = p.rj;
      if (d > 1e-4) {
        const m = Math.min(1, maxStep / d), ni = p.ri + dx * m, nj = p.rj + dy * m;
        if (mayStep(p, ni, nj, lag >= 1.5)) {
          p.ri = ni; p.rj = nj;
          if (d > 0.05 * U && p.turn <= 0) p.heading += wrapAngle(Math.atan2(dy, dx) - p.heading) * Math.min(1, dt * 10);
        }
      }
      if (dt > 0) { p.vx = (p.ri - ri0) / dt; p.vy = (p.rj - rj0) / dt; } // cells/s, for the cars
      if (p.turn > 0) p.heading += wrapAngle(Math.atan2(ty, tx) - p.heading) * Math.min(1, dt / p.turn); // round over 0.5 s
      else if (p.pause > 0 && p.waitNode >= 0) {
        const face = Math.atan2(ty, tx) + (p.side > 0 ? 1 : -1) * Math.PI / 2; // towards the road
        p.heading += wrapAngle(face - p.heading) * Math.min(1, dt * 3);
      }
      if (lag >= 1.5 && !p.kerbWait) p.phase += (p.v * dt) / 0.55; // still stepping while crossing
      p.y = ground(p.ri, p.rj);
      p.pose = p.pause > 0 || p.turn > 0 || p.kerbWait || (p.vEff < 0.05 && lag < 1.5) ? 0 : Math.floor(p.phase) % 2;
      p.onScreen = shownPeds && onScreen(p.ri, p.rj, p.y, cam);
      if (p.leaving && !p.onScreen) { p.gone = true; continue; }
      p.appear = Math.max(0, Math.min(1, p.appear + (p.leaving ? -dt : dt) / 0.5));
      if (p.leaving && p.appear <= 0) p.gone = true;
    }
    removeGone(peds);
    if (DIAG) countHits();
  }

  function removeGone(list) {
    let w = 0;
    for (const a of list) if (!a.gone) list[w++] = a;
    list.length = w;
  }

  // ---- instance buffers: written only before a draw or a pick
  let instDirty = false;
  function flushInstances() {
    if (!instDirty) return;
    instDirty = false;
    writeInstances();
  }
  onBeforeDraw(flushInstances);
  function writeInstances() {
    let n = 0;
    if (shownCars) for (const c of cars) {
      if (c.appear <= 0.001 || n >= MAX_CARS) continue;
      instCar[n] = c;
      const e = c.appear * c.appear * (3 - 2 * c.appear);
      dummy.position.set(wx(c.i), c.y, wz(c.j));
      dummy.rotation.set(0, c.heading, c.pitch, "YZX");
      dummy.scale.setScalar(scale * Math.max(1e-3, e));
      dummy.updateMatrix();
      carMesh.setMatrixAt(n, dummy.matrix);
      carMesh.setColorAt(n, srgb(CAR_COLORS[c.color]));
      n++;
    }
    instCar.length = n;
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
    simT += dt;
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
    instDirty = true;
    // Redraw while traffic is in view (throttled when zoomed far out), and
    // once more when it leaves view or the zoom hides / shows it.
    const minGap = pxPerM < 1 ? 100 : pxPerM < 2.5 ? 50 : 0;
    if ((anyVisible && t - lastInv >= minGap) || was !== anyVisible || zoomChanged) { lastInv = t; invalidate(); }
    costMs += (performance.now() - t0 - costMs) * 0.05;
  }

  // Stop lines: at least STOP_M before the junction, further back where a
  // car waiting there would be within 0.3 m of a lane through the box (acute
  // corners, boxes of several junctions). stopLine[e.id * 2 + (dir < 0)], m.
  const stopLine = new Float32Array(roads.edges.length * 2).fill(STOP_M);
  const lineIdx = (e, dir) => e.id * 2 + (dir < 0 ? 1 : 0);
  const stopAt = (e, dir) => stopLine[lineIdx(e, dir)];
  let stopUnclear = 0; // approaches with no stop line clear of the paths through
  {
    const wrongWay = (e, dir) => dir * e.oneway < 0;
    const byBox = new Map();
    for (let n = 0; n < roads.nodes.length; n++) if (jcl[n] >= 0) push(byBox, jcl[n], n);
    const Q = [0, 0], Q1 = [0, 0], Q0 = [0, 0], box = new Float64Array(8);
    // Car outline in the lane of (e, dir) with its centre s cells along.
    const laneBox = (e, dir, s, out) => {
      pointOn(e, dir, s, Q);
      pointOn(e, dir, Math.min(e.len, s + 1.5 * U), Q1);
      pointOn(e, dir, Math.max(0, s - 1.5 * U), Q0);
      let tx = Q1[0] - Q0[0], ty = Q1[1] - Q0[1];
      const tl = Math.hypot(tx, ty) || 1;
      tx /= tl; ty /= tl;
      const l = laneOff(e);
      return carBox(Q[0] + ty * l, Q[1] - tx * l, Math.atan2(ty, tx), out);
    };
    for (const nodes of byBox.values()) {
      const K = jcl[nodes[0]], lanes = [];
      const seen = new Set();
      for (const n of nodes) for (const e of inc[n]) {
        if (seen.has(e)) continue;
        seen.add(e);
        // Lanes through the box: the inner edges whole, the others 15 m from it.
        for (const dir of [1, -1]) {
          if (wrongWay(e, dir)) continue;
          const toBox = jcl[endNode(e, dir)] === K, fromBox = jcl[startNode(e, dir)] === K;
          for (let s = 0; s <= e.len; s += U) {
            if (inner[e.id] !== K && !(fromBox && s < 15 * U) && !(toBox && e.len - s < 15 * U)) continue;
            lanes.push({ e, b: laneBox(e, dir, s, new Float64Array(8)) });
          }
        }
      }
      // The real paths round each corner (the drawn pose cuts in at the
      // node), 8 m either side of it; the part settled on edge x is skipped
      // for cars waiting on x, like x's own lane.
      const rp = [0, 0, 0];
      for (const n of nodes) for (const e of inc[n]) for (const dir of [1, -1]) {
        if (endNode(e, dir) !== n || wrongWay(e, dir)) continue;
        for (const nx of roads.out[n]) {
          if (nx.e === e) continue;
          const path = { e, dir, s: 0, next: nx, prev: null, lane: laneOff(e) };
          for (let d = -8; d <= 8; d += 0.5) {
            path.s = e.len + d * U;
            routePose(path, 0, rp);
            lanes.push({ e: d <= 0 ? e : nx.e, settled: d <= 0 || d > 3, b: carBox(rp[0], rp[1], rp[2], new Float64Array(8)) });
          }
        }
      }
      for (const n of nodes) for (const e of inc[n]) {
        if (inner[e.id] === K) continue;
        for (const dir of [1, -1]) {
          if (endNode(e, dir) !== n || wrongWay(e, dir)) continue;
          // A short approach edge after a plain road node: the line may be
          // on the edge before it (stepJunctions claims from there).
          const st = startNode(e, dir), pe = roadDeg[st] === 2 && !roads.border.has(st) ? inc[st].find((x) => x !== e) : null;
          const pdir = pe && (endNode(pe, 1) === st ? 1 : -1);
          let d = STOP_M, clear = false;
          for (; d < 12; d += 0.5) {
            const back = d * U - e.len; // > 0: the car's middle is on pe
            if (back <= -U) laneBox(e, dir, e.len - d * U, box);
            else if (pe && back > 0 && back < pe.len - U) laneBox(pe, pdir, pe.len - back, box);
            else if (pe && back > -U && back <= 0) continue; // straddling the node: try further back
            else break;
            const ci = (box[0] + box[4]) / 2, cj = (box[1] + box[5]) / 2;
            clear = true;
            for (const o of lanes) {
              if ((o.e === e || o.e === pe) && o.settled !== false) continue;
              if (Math.abs((o.b[0] + o.b[4]) / 2 - ci) > 6 * U || Math.abs((o.b[1] + o.b[5]) / 2 - cj) > 6 * U) continue;
              if (boxGap(box, o.b) * RES < 0.3) { clear = false; break; }
            }
            if (clear) break;
          }
          stopLine[lineIdx(e, dir)] = d;
          if (!clear) stopUnclear++;
        }
      }
    }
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
        forcedWaitMax: +forcedWaitMax.toFixed(2),
      },
      turning: cars.filter((c) => c.man).length,
      // Closest two (drawn) walkers in the last step, metres.
      pedMinM: Number.isFinite(pedMinM) ? +pedMinM.toFixed(3) : null,
      // Since the last refill / resetStats(): closest moving to parked car
      // (m, outline to outline), walkers inside a car's outline.
      minParkedGapM: Number.isFinite(minParkedGapM) ? +minParkedGapM.toFixed(3) : null,
      pedCarHits,
      // Since the last refill / resetStats(): moving car outlines overlapping
      // (once per pair per 2 s) by cause, and the cars' mean speed (m/s).
      carHits: { ...carHits, total: carHits.same + carHits.oncoming + carHits.crossing },
      meanSpeed: speedT > 0 ? +(speedSum / speedT).toFixed(2) : null,
      guardHoldMax: +guardHoldMax.toFixed(2),
      oncomingMinGapM: Number.isFinite(oncomingMinGapM) ? +oncomingMinGapM.toFixed(3) : null,
      passWait: cars.filter((c) => c.passWait).length, kerbWait: peds.filter((p) => p.kerbWait).length,
      boxes: { multi: new Set([...inner].filter((k) => k >= 0)).size, innerEdges: inner.filter((k) => k >= 0).length, stopLinesBack: stopLine.filter((d) => d > STOP_M).length, stopLineMaxM: Math.max(...stopLine), stopLinesUnclear: stopUnclear },
      walksMoved: { edges: walkFix.edges, metres: +walkFix.metres.toFixed(1) },
    }),
    resetStats,
    /** Debug: the last 20 car overlaps (place in cells, both cars' edge, road
     *  width, movement, turn and rank). */
    debugHits: () => lastHits.slice(),
    /** Debug: forced cars still waiting after 2 s, and whom for. */
    debugForced: () => forcedLog.slice(),
    /** Follow mode: the car a ray (three Raycaster) hits, nearest first: its
     *  instance, or within slop world units of its outline (cars are a few
     *  pixels when zoomed out) -> { id, t } (id: the car's uid). */
    pickCar(rc, slop) {
      flushInstances();
      if (!enabled || !shownCars || !instCar.length) return null;
      let best = null;
      carMesh.boundingSphere = null; // instances move: recomputed for this ray
      for (const h of rc.intersectObject(carMesh, false)) {
        const c = instCar[h.instanceId];
        if (c && c.appear > 0.5 && (!best || h.distance < best.t)) best = { id: c.uid, t: h.distance };
      }
      if (best || !(slop > 0)) return best;
      if (!carMesh.geometry.boundingBox) carMesh.geometry.computeBoundingBox();
      carMesh.updateMatrixWorld();
      instCar.forEach((c, k) => {
        if (!c || c.appear <= 0.5) return;
        carMesh.getMatrixAt(k, pickM); // returns nothing in three 0.170
        pickM.premultiply(carMesh.matrixWorld);
        const t = nearBox(rc.ray, carMesh.geometry.boundingBox, pickM, slop);
        if (t != null && (!best || t < best.t)) best = { id: c.uid, t };
      });
      return best;
    },
    /** Follow mode: car uid -> { i, j (grid cells), y (world), heading
     *  (radians, 0 = east, CCW), h (height, world units) }, or null once gone. */
    carPose(id) {
      const c = enabled && cars.find((a) => a.uid === id);
      return c && c.i != null && !c.gone ? { i: c.i, j: c.j, y: c.y, heading: c.heading, h: carVox.sz * scale } : null;
    },
    /** Highlight shell (follow.js): car uid's instance matrix (the centred
     *  car model, base at 0) into matrix m -> drawn? */
    carMatrix(id, m) {
      flushInstances();
      const n = enabled ? instCar.findIndex((c) => c.uid === id) : -1;
      if (n < 0) return false;
      carMesh.getMatrixAt(n, m);
      return true;
    },
    /** Pin car uid (on) or let it go: a pinned car is never thinned out or
     *  refilled away and avoids roads out of the crop. Only
     *  leaving the crop (no other way on) still takes it. */
    pin(id, on) {
      for (const c of cars) {
        if (c.uid !== id) continue;
        c.pinned = Boolean(on);
        if (on) c.leaving = false;
      }
      invalidate();
    },
    /** Parked cars ({i, j, h}, props) for the walkers to step round -> stretches registered. */
    setObstacles,
    cars, peds, roads, walks,
  };
  if (DIAG) window.owTraffic = api;
  return api;
}
