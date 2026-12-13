// Timetable-driven buses and departure boards from Transitous (MOTIS,
// https://api.transitous.org, no key, CORS *). The village buses carry no
// realtime data, so "live" means: where the timetable says each bus is right
// now, moved along the trip's route shape.
//
// Buses cast no shadows: the shadow map is only redrawn when the view or the
// sun moves, so a moving bus would leave its shadow behind.
//
// Fetching stays polite with a fast or jumping clock: stoptimes cover
// [now - 20 min, now + 3 h] and are refetched every minute, or as soon as
// the clock leaves that window (jumps either way, fast playback), but never
// more than once per 5 s (60 s after a failure). Trips are fetched once
// each, nearest-in-time first, one request start per 400 ms, two in flight,
// and dropped from the queue if the clock has moved past them.
import { AdditiveBlending, Group, Mesh, MeshBasicMaterial, Vector3 } from "three";
import { fmtHM } from "../../core/clock.js";
import { on } from "../../core/events.js";
import { invalidate, onFrame, signal } from "../../core/frame.js";
import { N, U, heightAt, toWorld } from "../../core/grid.js";
import { escapeHtml, RAD, rgbCss } from "../../core/util.js";
import { t } from "../../ui/i18n.js";
import { BOARD_W_M, busLabel, drawBoard, lineColor, makeBoard, scaleBoard } from "./board.js";
import { busGlowGeometry, busMesh, busVoxels } from "./model.js";
import { buildRoute, distanceAt, pointAt, pose, project, queue as queuePoses, shortDest, toCell } from "./route.js";

const API = "https://api.transitous.org/api/v1/";
// Platform :1:1 of each stop; stoptimes on it also returns the opposite
// platform (:2:2), so one query per stop covers both directions.
const STOPS = [
  { id: "de-DELFI_de:06440:26052:1:1", name: "Hanauer Straße", lat: 50.29455, lon: 8.754495 },
  { id: "de-DELFI_de:06440:26053:1:1", name: "Rathaus", lat: 50.296974, lon: 8.751703 },
  { id: "de-DELFI_de:06440:26054:1:1", name: "Gießener Straße", lat: 50.300922, lon: 8.751767 },
];
const REFRESH_MS = 60e3; // stoptimes poll (real time)
const MIN_FETCH_MS = 5e3; // never poll stoptimes more often than this (fast clocks, jumps)
const TRIP_GAP_MS = 400; // and start at most one trip request per this
const BOARD_MS = 20e3; // departure board redraw
const LOOKBACK_MS = 20 * 60e3; // stoptimes from this long ago...
const HORIZON_S = 3 * 3600; // ...to at least this far ahead (or n events)
const TRIP_SPAN_MS = 15 * 60e3; // load trips stopping in the village within +-this of now

/** -> { summary(), positions(), group } (null-safe callers: setup may throw). */
export function setupBuses({ scene, mat, geo, clock, lighting, nav }) {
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
  // Stand each board on the pavement 3 m along the road from the stop point
  // (stepping away from the road would put it into the houses behind). Until
  // a route shape is known, 1 m towards the camera.
  let boardsPlaced = false;
  function placeBoard(st, route) {
    let bi = st.i + Math.sin(35 * RAD) * U, bj = st.j - Math.cos(35 * RAD) * U;
    if (route) {
      const p = project(route, st.i, st.j, 0, 30 * U);
      if (p.d > 50 * U) return; // this route doesn't pass the stop
      const [ai, aj] = pointAt(route, p.s - 2 * U), [ci, cj] = pointAt(route, p.s + 2 * U);
      const l = Math.hypot(ci - ai, cj - aj) || 1;
      bi = st.i + ((ci - ai) / l) * 3 * U;
      bj = st.j + ((cj - aj) / l) * 3 * U;
      st.placed = true;
    }
    toWorld(bi, bj, ground(bi, bj), st.board.rig.position);
    boardsPlaced = true; // picked up by the next tick (redraw + shadow pass)
  }
  stops.forEach((st) => placeBoard(st, null));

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
  }

  function departures(st, now) {
    return st.times.filter((x) => x.dep != null && x.dep >= now - 30e3).sort((a, b) => a.dep - b.dep);
  }

  // ---- buses in the scene
  function spawn(id, tr) {
    const pivot = new Group();
    const mesh = new Mesh(busGeometry(tr.line), mat);
    mesh.receiveShadow = true;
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
    if (boardsMoved) { changed = true; lighting.markShadowDirty(); } // boards cast shadows
    return changed;
  }

  on("settings", (s) => { group.visible = s.buses; });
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
    /** Buses in the scene, for the minimap: grid cells, heading in radians (0 = east, CCW). */
    positions() {
      return [...buses.values()].filter((b) => b.appear > 0).map((b) => ({ i: b.i, j: b.j, heading: b.heading, color: rgbCss(lineColor(b.line)) }));
    },
  };
}
