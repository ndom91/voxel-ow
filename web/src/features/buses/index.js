// Timetable-driven buses and departure boards from Transitous (MOTIS,
// https://api.transitous.org, no key, CORS *). The village buses carry no
// realtime data, so "live" means: where the timetable says each bus is right
// now, moved along the trip's route shape.
//
// Buses cast shadows; the shadow map is only redrawn on demand, so while
// buses move on screen it's refreshed at most 4 times a second.
//
// Each stop platform (both directions) also gets a 3D stop (stops.js),
// placed beside the road once a trip's route shape shows where the road
// runs. Clicking a stop's label or its stele/shelter opens the departures
// popover (stop-popover.js).
//
// Fetching stays polite with a fast or jumping clock: stoptimes cover
// [now - 20 min, now + 3 h] and are refetched every minute, or as soon as
// the clock leaves that window (jumps either way, fast playback), but never
// more than once per 5 s (60 s after a failure). Trips are fetched once
// each, nearest-in-time first, one request start per 400 ms, two in flight,
// and dropped from the queue if the clock has moved past them.
import { AdditiveBlending, Group, Mesh, MeshBasicMaterial, Raycaster, Vector2, Vector3 } from "three";
import { TZ, fmtHM } from "../../core/clock.js";
import { on } from "../../core/events.js";
import { invalidate, onFrame, signal } from "../../core/frame.js";
import { N, U, heightAt, inGrid as inGridCell, toWorld } from "../../core/grid.js";
import { escapeHtml, RAD, rgbCss } from "../../core/util.js";
import { t } from "../../ui/i18n.js";
import { onEscape } from "../../ui/keys.js";
import { BOARD_W_M, busLabel, drawBoard, lineColor, makeBoard, scaleBoard } from "./board.js";
import { busGlowGeometry, busMesh, busVoxels } from "./model.js";
import { buildRoute, distanceAt, pointAt, pose, project, queue as queuePoses, shortDest, toCell } from "./route.js";
import { createStopPopover } from "./stop-popover.js";
import { makeStop } from "./stops.js";

const API = "https://api.transitous.org/api/v1/";
// Platform :1:1 of each stop; stoptimes on it also returns the opposite
// platform (:2:2), so one query per stop covers both directions. p2: the
// opposite platform. Both get a 3D stop. Positions are the OSM platform
// nodes (public_transport=platform), not Transitous's: at Rathaus and
// Hanauer Straße those are 40-60 m off the real poles.
const STOPS = [
  { id: "de-DELFI_de:06440:26052:1:1", name: "Hanauer Straße", lat: 50.2944111, lon: 8.7544305, p2: [50.2948219, 8.7541495] },
  { id: "de-DELFI_de:06440:26053:1:1", name: "Rathaus", lat: 50.2971042, lon: 8.7513372, p2: [50.2973672, 8.7512366] },
  { id: "de-DELFI_de:06440:26054:1:1", name: "Gießener Straße", lat: 50.3008868, lon: 8.7518061, p2: [50.3011803, 8.7514505] },
];
const REFRESH_MS = 60e3; // stoptimes poll (real time)
const MIN_FETCH_MS = 5e3; // never poll stoptimes more often than this (fast clocks, jumps)
const TRIP_GAP_MS = 400; // and start at most one trip request per this
const BOARD_MS = 20e3; // departure board redraw
const LOOKBACK_MS = 20 * 60e3; // stoptimes from this long ago...
const HORIZON_S = 3 * 3600; // ...to at least this far ahead (or n events)
const TRIP_SPAN_MS = 15 * 60e3; // load trips stopping in the village within +-this of now
const SHADOW_MS = 250; // shadow map refresh while buses move on screen
const CLICK_PX = { mouse: 5, pen: 8, touch: 12 }; // more movement than this is a drag (as landmarks)
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

/** -> { summary(), positions(), group } (null-safe callers: setup may throw). */
export function setupBuses({ scene, mat, geo, clock, lighting, nav, L, meta, labels, renderer }) {
  const group = new Group();
  group.name = "buses";
  scene.add(group);
  const ground = (i, j) => heightAt(Math.floor(i), Math.floor(j));

  // ---- stops and their boards
  const stops = STOPS.map((s) => {
    const [i, j] = toCell(geo, s.lat, s.lon);
    const st = { ...s, i, j, times: [], placed: false };
    st.board = makeBoard(st);
    group.add(st.board.rig);
    return st;
  });
  // Stand each board on the pavement 4.5 m along the road from the stop point
  // (stepping away from the road would put it into the houses behind; the
  // 3D stop takes the first 3.5 m either side). Until a route shape is
  // known, 1 m towards the camera.
  let boardsPlaced = false;
  function placeBoard(st, route) {
    let bi = st.i + Math.sin(35 * RAD) * U, bj = st.j - Math.cos(35 * RAD) * U;
    if (route) {
      const p = project(route, st.i, st.j, 0, 30 * U);
      if (p.d > 50 * U) return; // this route doesn't pass the stop
      const [ai, aj] = pointAt(route, p.s - 2 * U), [ci, cj] = pointAt(route, p.s + 2 * U);
      const l = Math.hypot(ci - ai, cj - aj) || 1;
      bi = st.i + ((ci - ai) / l) * 4.5 * U;
      bj = st.j + ((cj - aj) / l) * 4.5 * U;
      st.placed = true;
    }
    toWorld(bi, bj, ground(bi, bj), st.board.rig.position);
    boardsPlaced = true; // picked up by the next tick (redraw + shadow pass)
  }
  stops.forEach((st) => placeBoard(st, null));

  // ---- 3D stops, one per platform, beside the nearest road of meta.ways
  // (OSM centre line and carriageway width: the kerb is at the road's edge),
  // placed right away. Without ways, the first trip shape passing the
  // platform stands in for the centre line: the kerb then goes 0.8 m
  // road-side of the platform point, at least 2.6 m from the line. The stop
  // faces the road; the shelter is left out where a building stands on the
  // pavement behind.
  const platforms = stops.flatMap((st) => [[st.lat, st.lon], st.p2].map(([lat, lon], q) => {
    const [i, j] = toCell(geo, lat, lon);
    return { stop: st, q, i, j, rig: null, placed: false };
  }));
  const stopRigs = [];
  const isBuilding = (i, j) => { i = Math.floor(i); j = Math.floor(j); return inGridCell(i, j) && L.top[j * N + i] > L.terr[j * N + i] + 1; };
  let stopsPlaced = false;
  // Nearest drivable road to (i, j): { qi, qj (nearest point), ti, tj (unit
  // direction), kerb (cells from the centre line) } or null. The buses run
  // on the through roads, so side streets count 8 m further away (a
  // platform near a corner belongs to the main road).
  const roads = meta.ways?.roads;
  const MAIN = /^(primary|secondary|tertiary)/;
  function roadNear(i, j) {
    if (!roads?.edges?.length) return null;
    let best = null, bd = 25 * U;
    for (const e of roads.edges) {
      const extra = MAIN.test(roads.classes[e[2]] || "") ? 0 : 8 * U;
      const pts = [roads.nodes[e[0]], ...Array.from({ length: e[6].length / 2 }, (_, q) => [e[6][2 * q], e[6][2 * q + 1]]), roads.nodes[e[1]]];
      for (let q = 0; q < pts.length - 1; q++) {
        const [ax, ay] = pts[q], dx = pts[q + 1][0] - ax, dy = pts[q + 1][1] - ay, l2 = dx * dx + dy * dy;
        if (!l2) continue;
        const u = Math.min(1, Math.max(0, ((i - ax) * dx + (j - ay) * dy) / l2));
        const d = Math.hypot(ax + u * dx - i, ay + u * dy - j) + extra;
        if (d < bd) { bd = d; const l = Math.sqrt(l2); best = { qi: ax + u * dx, qj: ay + u * dy, ti: dx / l, tj: dy / l, kerb: (e[5] / 2) * U }; }
      }
    }
    return best;
  }
  function roadFromRoute(pl, route) {
    const p = project(route, pl.i, pl.j, 0, 30 * U);
    if (p.d > 25 * U) return null; // this route doesn't pass the platform
    const [ai, aj] = pointAt(route, p.s - 3 * U), [ci, cj] = pointAt(route, p.s + 3 * U);
    const l = Math.hypot(ci - ai, cj - aj) || 1;
    const [qi, qj] = pointAt(route, p.s);
    return { qi, qj, ti: (ci - ai) / l, tj: (cj - aj) / l, kerb: Math.max(2.6 * U, p.d - 0.8 * U) };
  }
  function placeStop(pl, road) {
    if (!road) return;
    const { qi, qj, ti, tj, kerb } = road;
    const side = (pl.i - qi) * tj - (pl.j - qj) * ti >= 0 ? 1 : -1; // right of the road's direction?
    const ni = tj * side, nj = -ti * side; // away from the road
    const xi = ti * side, xj = tj * side; // the stop's local +X along the road
    const ki = qi + ni * kerb, kj = qj + nj * kerb;
    const at = (x, y) => [ki + xi * x * U + ni * y * U, kj + xj * x * U + nj * y * U];
    let shelter = true;
    for (let x = -1.75; x <= 1.75 && shelter; x += 0.5) for (let y = 0.6; y <= 2.4; y += 0.45) if (isBuilding(...at(x, y))) { shelter = false; break; }
    if (pl.rig) { group.remove(pl.rig); stopRigs.splice(stopRigs.indexOf(pl.rig), 1); }
    const m = makeStop(mat, shelter);
    m.rig.rotation.y = Math.atan2(xj, xi);
    toWorld(ki, kj, Math.max(ground(ki, kj), ground(...at(0, 1.2))), m.rig.position);
    m.rig.userData.platform = pl;
    m.rig.traverse((o) => { o.userData.platform = pl; });
    group.add(m.rig);
    stopRigs.push(m.rig);
    Object.assign(pl, { rig: m.rig, steleTop: m.steleTop, placed: true });
    stopsPlaced = true;
    // The stop's board stands past the platform's end that's further from
    // the default camera (from the south-east), so it doesn't hide the stop:
    // it's drawn on top of everything.
    if (pl.q === 0) {
      const away = xj * Math.cos(35 * RAD) - xi * Math.sin(35 * RAD) >= 0 ? 1 : -1;
      const [bi, bj] = at(away * (m.len / 2 + 1), 1);
      toWorld(bi, bj, ground(bi, bj), pl.stop.board.rig.position);
      pl.stop.placed = boardsPlaced = true;
    }
  }
  for (const pl of platforms) placeStop(pl, roadNear(pl.i, pl.j));

  // ---- bus models: one geometry per line colour, one shared glow overlay
  const geoms = new Map();
  let model = null, glowGeom = null;
  const glowMat = new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending });
  function busGeometry(line) {
    const rgb = lineColor(line), key = rgb.join();
    if (!geoms.has(key)) {
      const vox = busVoxels(rgb);
      model ??= { sx: vox.sx, sy: vox.sy, sz: vox.sz };
      glowGeom ??= busGlowGeometry(vox);
      geoms.set(key, busMesh(vox));
    }
    return geoms.get(key);
  }
  busGeometry("FB-71");
  const labelCache = new Map();
  let night = 0;
  function setNight(n) {
    night = n;
    glowMat.opacity = 0.7 * night;
    for (const b of buses.values()) b.glow.visible = night > 0.02;
  }

  // ---- state
  const trips = new Map(); // tripId -> { state: "queued" | "loading" | "ok" | "fail", at, route, line, dest, retry }
  const buses = new Map(); // tripId -> { pivot, glow, label, appear, heading, y, pitch, i, j, line }
  let offline = false, everOk = false, fetching = false, lastFetchT = -Infinity, lastFetchFailed = false;
  let winFrom = null, winTo = null; // clock range the stoptimes cover
  let lastTickT = null, lastTickNow = null, rate = 1, lastWantT = -Infinity, lastBoardT = -Infinity, lastBoardMin = -1;

  async function getJSON(path) {
    const r = await fetch(API + path, { signal: AbortSignal.any([signal, AbortSignal.timeout(15e3)]) });
    if (!r.ok) throw new Error(`${r.status} ${path}`);
    return r.json();
  }

  // Trips worth having right now: stopping in the village from 15 min ago to
  // 15 min ahead, further ahead when the clock runs fast.
  const span = () => [TRIP_SPAN_MS, Math.max(TRIP_SPAN_MS, Math.abs(rate) * 20e3)];
  const relevant = (at, now) => { const [back, ahead] = span(); return at > now - back && at < now + ahead; };

  // ---- trip loading
  const queue = [];
  let inFlight = 0, lastTripT = -Infinity, pumpTimer = null;
  function pump() {
    if (pumpTimer) return;
    const now = clock.ms();
    // Drop what the clock has left behind, then nearest-in-time first.
    for (let q = queue.length - 1; q >= 0; q--) {
      const tr = trips.get(queue[q]);
      if (!relevant(tr.at, now)) { trips.delete(queue[q]); queue.splice(q, 1); }
    }
    queue.sort((a, b) => Math.abs(trips.get(a).at - now) - Math.abs(trips.get(b).at - now));
    if (!queue.length || inFlight >= 2) return;
    const wait = lastTripT + TRIP_GAP_MS - performance.now();
    if (wait > 0) { pumpTimer = setTimeout(() => { pumpTimer = null; pump(); }, wait); return; }
    const id = queue.shift();
    const tr = trips.get(id);
    tr.state = "loading";
    inFlight++;
    lastTripT = performance.now();
    getJSON(`trip?tripId=${encodeURIComponent(id)}`)
      .then((it) => {
        const leg = (it.legs || []).find((l) => l.legGeometry?.points) || it.legs?.[0];
        const route = leg && buildRoute(leg, geo);
        if (!route) throw new Error(`trip ${id}: no usable shape`);
        Object.assign(tr, { state: "ok", route, line: leg.routeShortName || tr.line, dest: shortDest(leg.headsign || tr.dest) });
        for (const st of stops) if (!st.placed) placeBoard(st, route);
        for (const pl of platforms) if (!pl.placed) placeStop(pl, roadFromRoute(pl, route));
      })
      .catch((e) => { tr.state = "fail"; tr.retry = performance.now() + 5 * 60e3; console.warn("buses:", e.message); })
      .finally(() => { inFlight--; pump(); });
    pump();
  }
  function wantTrips(now) {
    let added = false;
    for (const st of stops) for (const x of st.times) {
      if (x.cancelled || !relevant(x.at, now)) continue;
      const tr = trips.get(x.tripId);
      if (tr && (tr.state !== "fail" || performance.now() < tr.retry)) continue;
      trips.set(x.tripId, { state: "queued", at: x.at, line: x.line, dest: x.dest });
      queue.push(x.tripId);
      added = true;
    }
    if (added) pump();
  }

  // ---- stoptimes
  // On clock jumps (maybe many in a row while scrubbing): coalesced into one
  // fetch at most every MIN_FETCH_MS.
  let deferTimer = null;
  function refresh() {
    const wait = lastFetchT + MIN_FETCH_MS - performance.now();
    if (fetching || wait > 0) {
      deferTimer ??= setTimeout(() => { deferTimer = null; refresh(); }, Math.max(250, wait));
      return;
    }
    fetchStoptimes();
  }

  async function fetchStoptimes() {
    if (fetching) return;
    fetching = true;
    lastFetchT = performance.now();
    const now = clock.ms();
    const from = now - LOOKBACK_MS;
    const time = new Date(from).toISOString();
    const results = await Promise.allSettled(stops.map((st) =>
      getJSON(`stoptimes?stopId=${encodeURIComponent(st.id)}&time=${time}&n=24&window=${HORIZON_S}`)));
    let ok = 0;
    results.forEach((r, q) => {
      if (r.status !== "fulfilled") return;
      ok++;
      stops[q].times = (r.value.stopTimes || []).map((x) => ({
        tripId: x.tripId,
        platform: x.place?.stopId,
        line: x.routeShortName || x.displayName || "Bus",
        dest: shortDest(x.headsign || x.tripTo?.name),
        dep: x.place?.departure ? Date.parse(x.place.departure) : null,
        at: Date.parse(x.place?.departure || x.place?.arrival),
        cancelled: Boolean(x.cancelled || x.tripCancelled),
      }));
    });
    lastFetchFailed = !ok;
    if (ok) { everOk = true; offline = false; winFrom = from; winTo = now + HORIZON_S * 1e3; }
    else { offline = true; console.warn("buses: Transitous unreachable:", results[0].reason?.message); }
    // Forget trips far from the current time (finished, or far ahead after a backward jump).
    for (const [id, tr] of trips) {
      if (tr.route && !buses.has(id) && (tr.route.t1 < now - 2 * 3600e3 || tr.route.t0 > now + 6 * 3600e3)) trips.delete(id);
    }
    fetching = false;
    lastBoardT = -Infinity; // redraw boards with the new data
    wantTrips(clock.ms());
    pop.refresh();
  }

  function departures(st, now) {
    return st.times.filter((x) => x.dep != null && x.dep >= now - 30e3).sort((a, b) => a.dep - b.dep);
  }

  // ---- buses in the scene
  function spawn(id, tr) {
    const pivot = new Group();
    const mesh = new Mesh(busGeometry(tr.line), mat);
    mesh.castShadow = mesh.receiveShadow = true;
    const glow = new Mesh(glowGeom, glowMat);
    glow.visible = night > 0.02;
    glow.renderOrder = 3;
    for (const m of [mesh, glow]) m.position.set(-model.sx / 2, 0, -model.sy / 2); // centre the volume on the pivot
    pivot.add(mesh, glow);
    const lk = `${tr.line}|${tr.dest}`;
    if (!labelCache.has(lk)) labelCache.set(lk, busLabel(tr.line, tr.dest));
    const label = labelCache.get(lk).clone(); // shares material and texture
    group.add(pivot, label);
    const b = { pivot, glow, label, appear: 0, heading: null, y: 0, pitch: 0, i: 0, j: 0, line: tr.line, dest: tr.dest };
    buses.set(id, b);
    return b;
  }
  function despawn(id, b) {
    group.remove(b.pivot, b.label);
    buses.delete(id);
  }

  const margin = 6.5 * U + 2; // bus half-length plus a little
  const ndc = new Vector3();
  const inGrid = (i, j) => i > margin && j > margin && i < N - margin && j < N - margin;

  // One frame; true when anything visible changed.
  let shadowDue = false, lastShadowT = -Infinity;
  function tick(t, cam) {
    const now = clock.ms();
    if (lighting.night !== night) setNight(lighting.night);
    const rawDt = lastTickT == null ? 0 : Math.max(0, t - lastTickT);
    const dtReal = Math.min(0.5, rawDt / 1000);
    const dtClock = lastTickNow == null ? 0 : now - lastTickNow;
    // More than a minute of clock in one frame: a jump (or a very fast clock
    // on a slow frame); either way buses snap to place instead of easing.
    const jumped = Math.abs(dtClock) > 60e3;
    if (rawDt > 0) rate += (Math.max(-1e4, Math.min(1e4, dtClock / rawDt)) - rate) * Math.min(1, rawDt / 500);
    lastTickT = t; lastTickNow = now;
    if (jumped) for (const b of buses.values()) b.heading = null; // teleport, don't swing round
    let changed = false;

    // Stoptimes: every minute, or when the clock leaves the fetched window; throttled.
    const outside = winFrom == null || now < winFrom + LOOKBACK_MS / 2 || now > winTo - 30 * 60e3;
    const gap = lastFetchFailed ? REFRESH_MS : MIN_FETCH_MS;
    if (!fetching && t - lastFetchT > gap && (outside || t - lastFetchT > REFRESH_MS)) fetchStoptimes();
    if (t - lastWantT > 250) { lastWantT = t; wantTrips(now); }

    const ppu = nav.pxPerUnit(), pxPerM = ppu * U;
    const k = 1 - Math.exp(-Math.max(dtReal / 0.25, Math.abs(dtClock) / 2000));
    const poses = new Map();
    for (const [id, tr] of trips) {
      if (tr.state !== "ok") continue;
      const at = distanceAt(tr.route, now);
      if (at) poses.set(id, { tr, s: at.s, pose: pose(tr.route, at.s) });
    }
    queuePoses(poses);
    const seen = new Set();
    for (const [id, tr] of trips) {
      if (tr.state !== "ok") continue;
      let b = buses.get(id);
      const p = poses.get(id)?.pose || null;
      const show = Boolean(p && inGrid(p.i, p.j));
      if (!show && !b) continue;
      if (show && !b) b = spawn(id, tr);
      seen.add(id);
      const was = [b.pivot.position.x, b.pivot.position.z, b.y, b.heading, b.pitch, b.appear, b.label.visible];
      b.appear = Math.min(1, Math.max(0, b.appear + (show ? dtReal : -dtReal) / 0.4));
      if (jumped && !show) b.appear = 0;
      if (!show && b.appear <= 0) { if (b.onScreen) changed = true; despawn(id, b); continue; }
      if (p && show) {
        const len = model.sx, ci = Math.cos(p.heading), sj = Math.sin(p.heading);
        const hf = ground(p.i + ci * len * 0.4, p.j + sj * len * 0.4), hr = ground(p.i - ci * len * 0.4, p.j - sj * len * 0.4);
        const yT = Math.max(ground(p.i, p.j), (hf + hr) / 2);
        if (b.heading == null) { b.heading = p.heading; b.y = yT; }
        let dh = p.heading - b.heading;
        dh -= Math.round(dh / (2 * Math.PI)) * 2 * Math.PI;
        b.heading += dh * k;
        b.y += (yT - b.y) * k;
        b.pitch = Math.atan2(hf - hr, len * 0.8) * 0.8;
        b.i = p.i; b.j = p.j;
        toWorld(p.i, p.j, b.y, b.pivot.position);
      }
      b.pivot.rotation.set(0, b.heading, b.pitch, "YZX");
      const e = b.appear * b.appear * (3 - 2 * b.appear);
      b.pivot.scale.setScalar(Math.max(1e-3, e));
      b.pivot.visible = e > 0.001;
      b.label.visible = b.pivot.visible && show && pxPerM > 2.2;
      if (b.label.visible) {
        b.label.position.set(b.pivot.position.x, b.y + (model.sz + 1.2 * U) * e, b.pivot.position.z);
        b.label.scale.set(b.label.userData.px[0] / ppu, b.label.userData.px[1] / ppu, 1);
      }
      // Only buses on screen (or just leaving it) need a redraw.
      const onScreen = Math.abs(ndc.copy(b.pivot.position).project(cam).x) < 1.15 && Math.abs(ndc.y) < 1.15;
      if (!changed && (onScreen || b.onScreen)) {
        const now7 = [b.pivot.position.x, b.pivot.position.z, b.y, b.heading, b.pitch, b.appear, b.label.visible];
        changed = now7.some((v, q) => (typeof v === "number" ? !(Math.abs(v - was[q]) < 1e-4) : v !== was[q]));
      }
      b.onScreen = onScreen;
    }
    for (const [id, b] of buses) if (!seen.has(id)) { if (b.onScreen) changed = true; despawn(id, b); }
    // Bus shadows: refreshed at most every SHADOW_MS while buses move on
    // screen, plus once after they stop (that frame is drawn for it).
    if (changed) shadowDue = true;
    if (shadowDue && t - lastShadowT >= SHADOW_MS) {
      shadowDue = false;
      lastShadowT = t;
      lighting.markShadowDirty();
      changed = true;
    }

    // Boards: readable only up close.
    const showBoards = pxPerM > 3;
    const bs = Math.min(5, Math.max(1, 220 / (BOARD_W_M * pxPerM)));
    const minute = Math.floor(now / 60e3);
    const redraw = showBoards && (t - lastBoardT > BOARD_MS || minute !== lastBoardMin);
    if (redraw) { lastBoardT = t; lastBoardMin = minute; }
    let boardsMoved = boardsPlaced;
    boardsPlaced = false;
    for (const st of stops) {
      if (st.board.rig.visible !== showBoards) { st.board.rig.visible = showBoards; boardsMoved = true; }
      if (showBoards && scaleBoard(st.board, bs)) boardsMoved = true;
      if (redraw && drawBoard(st.board, everOk ? departures(st, now) : [], now, !everOk && offline)) changed = true;
    }
    if (stopsPlaced) { stopsPlaced = false; boardsMoved = true; }
    if (boardsMoved) { changed = true; lighting.markShadowDirty(); } // boards and stops cast shadows
    return changed;
  }

  // ---- the departures popover
  // The first stop the trip makes after leaving the village ("über ..."),
  // if its route is loaded and that isn't where it ends anyway.
  function viaFor(x, st) {
    const K = trips.get(x.tripId)?.route?.knots;
    if (!K) return null;
    const base = st.id.replace(/:\d+:\d+$/, "");
    const k0 = K.findIndex((k) => (k.stopId || "").startsWith(base) || (k.name || "").endsWith(st.name));
    if (k0 < 0) return null;
    const k = K.slice(k0 + 1).find((k) => !/Ober-Wöllstadt/.test(k.name || ""));
    const v = k && shortDest(k.name);
    return v && v !== x.dest ? v : null;
  }
  function stopInfo(st) {
    const now = clock.ms();
    if (!everOk) return { state: offline ? "offline" : "loading", rows: [], now };
    const rows = departures(st, now).slice(0, 5).map((x) => ({ line: x.line, dest: x.dest, via: viaFor(x, st), dep: x.dep, cancelled: x.cancelled }));
    const endOfDay = winTo != null && dayKey.format(winTo) !== dayKey.format(now);
    return { state: rows.length ? "ok" : "none", rows, stale: offline, endOfDay, now };
  }
  const pop = createStopPopover(nav.cam, stopInfo, invalidate);
  const anchorAbove = (i, j, z) => ({ x: i, y: j, z });
  function openStop(st, how = {}) {
    st.anchor = how.anchor || st.anchor || anchorAbove(st.i, st.j, ground(st.i, st.j) + 3.5 * U);
    pop.show(st, how);
  }

  // Bus stop labels open it too (Enter/Space when focused). Presses, wheel
  // and drags that start on them go on to the map, like landmark labels.
  const canvas = renderer.domElement;
  const labelOwner = new Map();
  const forward = (e) => { canvas.dispatchEvent(new e.constructor(e.type, e)); if (e.type === "wheel") e.preventDefault(); };
  (meta.labels || []).forEach((lab, k) => {
    if (lab.kind !== "bus") return;
    const st = stops.find((s) => s.name === lab.text);
    const mark = st && labels?.poi(k);
    if (!mark) return;
    const { el } = mark;
    el.classList.add("link");
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    el.addEventListener("pointerdown", forward);
    el.addEventListener("wheel", forward, { passive: false });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      openStop(st, { anchor: anchorAbove(lab.x, lab.y, lab.z) });
    });
    labelOwner.set(el, { st, anchor: anchorAbove(lab.x, lab.y, lab.z) });
  });
  const ownerOf = (node) => labelOwner.get(node?.closest?.(".poi")) || null;

  // Steles and shelters: a ray against just their meshes.
  const rc = new Raycaster(), ndc2 = new Vector2(), tmp = new Vector3();
  function pickStop(x, y) {
    if (!group.visible || !stopRigs.length) return null;
    const r = canvas.getBoundingClientRect();
    ndc2.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    nav.cam.updateMatrixWorld();
    rc.setFromCamera(ndc2, nav.cam);
    const hit = rc.intersectObjects(stopRigs, true)[0];
    const pl = hit?.object.userData.platform;
    if (!pl) return null;
    pl.rig.localToWorld(tmp.set(...pl.steleTop));
    return { st: pl.stop, anchor: anchorAbove(tmp.x + N / 2, N / 2 - tmp.z, tmp.y) };
  }

  // Presses are tracked on the window (capture), as for landmarks: a click
  // or tap on a stop opens it, a click elsewhere closes, drags leave it be.
  // Opening waits for the event to finish, so it wins over a landmark the
  // same click found behind the stele.
  const down = new Map();
  let multi = false, ptr = null, pickDue = false, hoverHit = false;
  const opts = { capture: true, signal };
  addEventListener("pointerdown", (e) => {
    if (!e.isTrusted || pop.contains(e.target)) return;
    const own = ownerOf(e.target);
    down.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now(), moved: false, onMap: e.target === canvas || !!own, own, button: e.button, open: pop.open });
    if (down.size > 1) multi = true;
  }, opts);
  addEventListener("pointermove", (e) => {
    const p = down.get(e.pointerId);
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > (CLICK_PX[e.pointerType] ?? 6)) p.moved = true;
  }, opts);
  const lift = (e) => {
    const p = down.get(e.pointerId);
    down.delete(e.pointerId);
    const wasMulti = multi;
    if (!down.size) multi = false;
    if (!p || e.type === "pointercancel" || p.moved || wasMulti || performance.now() - p.t > 700) return;
    if (!p.onMap) { if (pop.open && pop.open === p.open && !pop.contains(e.target)) pop.hide(false); return; }
    if (p.button > 0) return;
    const hit = p.own || pickStop(e.clientX, e.clientY);
    if (hit) { const at = [e.clientX, e.clientY]; setTimeout(() => openStop(hit.st, { anchor: hit.anchor, at }), 0); }
    else pop.hide(false);
  };
  addEventListener("pointerup", lift, opts);
  addEventListener("pointercancel", lift, opts);
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" && !e.buttons) { ptr = [e.clientX, e.clientY]; pickDue = true; }
  });
  canvas.addEventListener("pointerleave", () => { ptr = null; if (hoverHit) { hoverHit = false; canvas.style.cursor = ""; } });
  on("view", () => { pickDue = true; });
  onEscape(() => { if (!pop.open) return false; pop.hide(true); return true; }, 0);
  onFrame(() => {
    if (ptr && !down.size && pickDue && stopRigs.length) {
      pickDue = false;
      const h = Boolean(pickStop(ptr[0], ptr[1]));
      if (h !== hoverHit) { hoverHit = h; canvas.style.cursor = h ? "pointer" : ""; }
    }
    if (pop.open) pop.place();
  });

  on("settings", (s) => { group.visible = s.buses; if (!s.buses) pop.hide(false); });
  on("clock", (why) => { if (why === "jump") refresh(); });
  onFrame((t) => { if (group.visible && tick(t, nav.cam)) invalidate(); });
  fetchStoptimes();

  return {
    get visible() { return group.visible; },
    /** The bus chip's HTML, in the UI language (the stop boards stay
     *  German). Names are escaped, the table's strings are trusted. */
    summary() {
      const now = clock.ms();
      if (!everOk) return t(offline ? "bus.offline" : "bus.loading");
      let best = null;
      for (const st of stops) {
        const d = departures(st, now).find((x) => !x.cancelled && x.dep >= now);
        if (d && (!best || d.dep < best.d.dep)) best = { d, st };
      }
      const moving = [...buses.values()].filter((b) => b.appear > 0.5).length;
      const live = moving ? t("bus.moving", { n: moving }) : "";
      const stale = offline ? t("bus.stale") : "";
      if (!best) return `${t("bus.none")}${live}${stale}`;
      const { d, st } = best;
      return `${t("bus.next", { line: escapeHtml(d.line), dest: escapeHtml(d.dest), time: fmtHM(d.dep), stop: escapeHtml(st.name) })}${live}${stale}`;
    },
    /** The bus slab's data: { state: "loading" | "offline" | "none" | "next",
     *  line, dest, dep (ms), stop, moving (buses in the village), stale }. */
    next() {
      const now = clock.ms();
      if (!everOk) return { state: offline ? "offline" : "loading" };
      let best = null;
      for (const st of stops) {
        const d = departures(st, now).find((x) => !x.cancelled && x.dep >= now);
        if (d && (!best || d.dep < best.d.dep)) best = { d, st };
      }
      const moving = [...buses.values()].filter((b) => b.appear > 0.5).length;
      if (!best) return { state: "none", moving, stale: offline };
      return { state: "next", line: best.d.line, dest: best.d.dest, dep: best.d.dep, stop: best.st.name, moving, stale: offline };
    },
    /** Open a stop's departures popover by name ("Rathaus"); for search and tests. */
    openStop: (name) => { const st = stops.find((s) => s.name === name); if (st) openStop(st); return Boolean(st); },
    /** The stop whose stele/shelter is under client pixel (x, y), or null (tests). */
    pickStop: (x, y) => pickStop(x, y)?.st.name ?? null,
    /** Client pixel of a platform's stele top (tests). */
    steleAt: (k) => { const pl = platforms[k]; if (!pl?.rig) return null; pl.rig.localToWorld(tmp.set(...pl.steleTop)).project(nav.cam); return [((tmp.x + 1) / 2) * innerWidth, ((1 - tmp.y) / 2) * innerHeight]; },
    /** The 3D stops: grid position and whether each is placed (tests). */
    stops: () => platforms.map((pl) => ({ stop: pl.stop.name, q: pl.q, i: pl.i, j: pl.j, placed: pl.placed, rotation: pl.rig?.rotation.y, pos: pl.rig?.position.toArray() })),
    /** Buses in the scene, for the minimap: grid cells, heading in radians (0 = east, CCW). */
    positions() {
      return [...buses.values()].filter((b) => b.appear > 0).map((b) => ({ i: b.i, j: b.j, heading: b.heading, color: rgbCss(lineColor(b.line)) }));
    },
  };
}
