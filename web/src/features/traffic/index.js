// Ambient traffic: voxel cars on the road graph and pedestrians on the
// sidewalks and footpaths (meta.ways), as many as the village clock, the
// weekday, home games and the weather call for (density.js).
//
// - Cars drive on the right, keep a gap to the car (or bus) ahead, brake for
//   turns and take random routes; they enter and leave at the crop edge or
//   out of sight. Head- and taillights glow at night.
// - Pedestrians wander towards the old core, the school, the bus stops and
//   (on match days) the pitch, and sometimes wait at a bus stop.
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
import { PEAK_CARS, PEAK_PEDS, targets } from "./density.js";
import { buildGraph, endNode, pickWeighted, sampleRoute, startNode, tangent } from "./graph.js";
import { CAR_COLORS, SHIRT_COLORS, VOXEL_M, carVoxels, centredGlow, centredMesh, pedVoxels } from "./models.js";

const MAX_CARS = 72, MAX_PEDS = 72;
const SPEED_SCALE = 0.85; // a touch under the limit reads better at diorama scale
const ACCEL = 1.8, BRAKE = 2.6; // m/s²
const MIN_GAP_M = 6.5; // centre to centre behind the car ahead (4 m car + 2.5 m)
const HEADWAY_S = 1.1;
const CAR_PX_MIN = 0.4, PED_PX_MIN = 2; // px per metre below which they're hidden
const CLASS_W = { primary: 3, primary_link: 1.5, secondary: 3, tertiary: 3, unclassified: 1.2, residential: 1, living_street: 0.4, service: 0.25 };
const MAIN = new Set(["primary", "secondary", "tertiary", "primary_link"]);

// The shared voxel material, plus: pure white vertex colours take the
// instance colour (car bodies, shirts). Night uniforms are the scene's.
function trafficMaterial(base) {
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
  m.customProgramCacheKey = () => "traffic-voxel";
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
  const pedMeshes = [0, 1].map((p) => new InstancedMesh(centredMesh(pedVoxels(p)), tmat, MAX_PEDS));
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

  // ---- state
  const cars = [], peds = [];
  let enabled = true, night = 0, tgt = { cars: 0, peds: 0, match: null, nightMain: false };
  let lastT = null, lastTick = -Infinity, lastPop = -Infinity, lastTarget = -Infinity, lastInv = -Infinity;
  let anyVisible = false, shownCars = false, shownPeds = false, costMs = 0;
  const v3 = new Vector3(), dummy = new Object3D();
  const P = [0, 0], A = [0, 0], B = [0, 0], T0 = [0, 0], T1 = [0, 0];

  const onScreen = (i, j, y, cam) => {
    v3.set(wx(i), y, wz(j)).project(cam);
    return v3.z < 1 && Math.abs(v3.x) < 1.1 && Math.abs(v3.y) < 1.1;
  };
  const ground = (i, j) => heightAt(Math.floor(i), Math.floor(j));

  // ---- routing
  function nextCar(e, dir) {
    const n = endNode(e, dir);
    const cands = roads.out[n].filter((c) => c.e !== e);
    if (!cands.length) return roads.border.has(n) ? null : { e, dir: -dir }; // leave, or turn at a dead end
    tangent(e, dir, false, T0);
    return pickWeighted(cands, (c) => {
      tangent(c.e, c.dir, true, T1);
      const straight = 0.25 + 0.75 * (1 + T0[0] * T1[0] + T0[1] * T1[1]) / 2;
      const w = CLASS_W[c.e.cls] ?? 1;
      return (tgt.nightMain ? w * w : w) * straight;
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
    const c = { e, dir, s, prev: null, next: null, v: 0, appear, leaving: false, color: Math.floor(Math.random() * CAR_COLORS.length) };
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
    const phase = tgt.match?.phase;
    if (phase === "to") pitchBoost = 10 * tgt.match.k;
    else if (phase === "away") pitchBoost = 0;
    else pitchBoost = 1;
  }
  function repopulate(cam) {
    cars.length = 0;
    peds.length = 0;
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

  // ---- simulation
  function stepCars(dt, cam, busList) {
    for (const c of cars) {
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
      let vt = Math.min(c.vmax, Math.sqrt(vTurn * vTurn + 2 * BRAKE * dEnd), Math.max(0, (gapM - MIN_GAP_M) / HEADWAY_S));
      if (gapM < MIN_GAP_M) vt = 0;
      c.v = vt < c.v ? Math.max(vt, c.v - 3 * BRAKE * dt) : Math.min(vt, c.v + ACCEL * dt);
      c.s += c.v * dt * U;
      while (c.s > c.e.len) {
        c.s -= c.e.len;
        if (!c.next) { c.gone = true; break; } // drove out of the crop
        enterEdge(c, c.next, nextCar);
      }
      if (c.gone) continue;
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
      const hx = Math.cos(c.heading) * 1.6 * U, hy = Math.sin(c.heading) * 1.6 * U;
      const hf = ground(c.i + hx, c.j + hy), hr = ground(c.i - hx, c.j - hy);
      const yT = Math.max(ground(c.i, c.j), (hf + hr) / 2);
      c.y = c.init ? yT : c.y + (yT - c.y) * Math.min(1, dt * 8);
      c.pitch = Math.atan2(hf - hr, 3.2 * U) * 0.8;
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

  function stepPeds(dt, cam) {
    for (const p of peds) {
      // Hold position while the figure catches up with a jump (corners,
      // crossing to the other sidewalk), or while waiting at a stop.
      const lag = p.ri == null ? 0 : Math.hypot(p.di - p.ri, p.dj - p.rj) * RES;
      const walking = p.pause <= 0 && lag < 1.5;
      if (p.pause > 0) p.pause -= dt;
      if (walking) {
        p.s += p.v * dt * U;
        p.phase += (p.v * dt) / 0.55;
      }
      while (p.s > p.e.len) {
        p.s -= p.e.len;
        if (!p.next) { p.gone = true; break; }
        enterEdge(p, p.next, nextPed);
        const n = startNode(p.e, p.dir);
        if (nearStop[n] && Math.random() < 0.35) p.pause = rnd(20, 90); // wait for the bus
      }
      if (p.gone) continue;
      sampleRoute(p, 0, P);
      sampleRoute(p, 1.0 * U, A);
      sampleRoute(p, -1.0 * U, B);
      let tx = A[0] - B[0], ty = A[1] - B[1];
      const tl = Math.hypot(tx, ty);
      if (tl > 1e-3) { tx /= tl; ty /= tl; } else { tx = 1; ty = 0; }
      const off = p.e.off * U + p.jitter;
      p.di = P[0] + ty * off; p.dj = P[1] - tx * off;
      if (p.init) { p.ri = p.di; p.rj = p.dj; p.heading = Math.atan2(ty, tx); p.init = false; }
      const dx = p.di - p.ri, dy = p.dj - p.rj, d = Math.hypot(dx, dy);
      const maxStep = p.v * 1.8 * dt * U;
      if (d > 1e-4) {
        const m = Math.min(1, maxStep / d);
        p.ri += dx * m; p.rj += dy * m;
        if (d > 0.05 * U) p.heading += wrapAngle(Math.atan2(dy, dx) - p.heading) * Math.min(1, dt * 10);
      }
      if (lag >= 1.5) p.phase += (p.v * dt) / 0.55; // still stepping while crossing
      p.y = ground(p.ri, p.rj);
      p.pose = p.pause > 0 ? 0 : Math.floor(p.phase) % 2;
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
    const counts = [0, 0];
    if (shownPeds) for (const p of peds) {
      if (p.appear <= 0.001) continue;
      const m = pedMeshes[p.pose], k = counts[p.pose];
      if (k >= MAX_PEDS) continue;
      const e = p.appear * p.appear * (3 - 2 * p.appear);
      dummy.position.set(wx(p.ri), p.y, wz(p.rj));
      dummy.rotation.set(0, p.heading, 0, "YZX");
      dummy.scale.setScalar(scale * Math.max(1e-3, e));
      dummy.updateMatrix();
      m.setMatrixAt(k, dummy.matrix);
      m.setColorAt(k, srgb(SHIRT_COLORS[p.color]));
      counts[p.pose]++;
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
    }),
    cars, peds, roads, walks,
  };
  if (new URLSearchParams(location.search).has("debug")) window.owTraffic = api;
  return api;
}
