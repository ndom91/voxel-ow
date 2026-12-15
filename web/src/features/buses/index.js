// Timetable-driven buses from Transitous (MOTIS,
// https://api.transitous.org, no key, CORS *). An open stop on the live
// clock can also get RMV updates. Motion follows the original timetable.
//
// Buses cast shadows; the shadow map is only redrawn on demand, so while
// buses move on screen it's refreshed at most 4 times a second.
//
// Each stop platform (both directions) also gets a 3D stop (stops.js),
// placed beside the road once a trip's route shape shows where the road
// runs. Clicking a stop's label or its stele/shelter opens the departures
// popover (stop-popover.js) for that platform's side of the street, with a
// toggle to the other side.
//
// Fetching stays polite with a fast or jumping clock: stoptimes cover
// [now - 20..30 min, now + 3 h] (the start rounded down to 10 min, so the
// same request repeats) and are refetched every 10 minutes, or as soon as
// the clock leaves that window (jumps either way, fast playback), but never
// more than once per 5 s (60 s after a failure). Trips are fetched once
// each, nearest-in-time first, one request start per 400 ms, two in flight,
// and dropped from the queue if the clock has moved past them.
//
// Answers are cached (cache.js, memory + localStorage): stoptimes for 30
// min, trip shapes for a day. A reload, a second tab or a jump back to a time
// already seen costs no requests, and a failed fetch falls back to the last
// stored answer (shown as offline). Over http(s) the requests go through
// our Worker (/api/bus/*, worker/index.js), which shares one stored copy
// between all visitors and rides out short Transitous outages (an answer it
// marks stale shows as offline too); the file:// preview asks Transitous
// directly.
import { AdditiveBlending, Box3, Group, Mesh, MeshBasicMaterial, Raycaster, Vector2, Vector3 } from "three";
import { TZ, fmtHM } from "../../core/clock.js";
import { on } from "../../core/events.js";
import { invalidate, onFrame, signal } from "../../core/frame.js";
import { N, U, heightAt, inGrid as inGridCell, toWorld } from "../../core/grid.js";
import { escapeHtml, rgbCss } from "../../core/util.js";
import { HIT_PX } from "../../clicks.js";
import { createOccluder, createPicker, nearBox } from "../landmarks/pick.js";
import { t } from "../../ui/i18n.js";
import { onEscape } from "../../ui/keys.js";
import { busLabel, lineColor } from "./lines.js";
import { busGlowGeometry, busMesh, busVoxels } from "./model.js";
import { DWELL_MS, buildRoute, distanceAt, pointAt, pose, project, queue as queuePoses, shortDest, toCell } from "./route.js";
import { cached } from "./cache.js";
import { boardStatus, liveBoards, matchBoard, notices } from "./rmv.js";
import { createStopPopover } from "./stop-popover.js";
import { makeStop } from "./stops.js";

const API = "https://api.transitous.org/api/v1/";
// Platform :1:1 of each stop; stoptimes on it also returns the opposite
// platform (:2:2), so one query per stop covers both directions, told apart
// by place.stopId. lat/lon is platform :1:1 (side 0: north to Friedberg /
// Bad Nauheim, on the east side of the street, as buses keep right), p2 is
// :2:2 (side 1: south to Kaichen). Both get a 3D stop. Positions are the OSM
// platform nodes (public_transport=platform), not Transitous's: at Rathaus
// and Hanauer Straße those are 40-60 m off the real poles (but on the same
// sides).
// dirs: each side's direction while no departure in the fetched window
// says otherwise (the towns most of its buses head for, from Transitous).
const DIRS = ["Friedberg / Bad Nauheim", "Kaichen / Bönstadt"];
const STOPS = [
  { id: "de-DELFI_de:06440:26052:1:1", name: "Hanauer Straße", lat: 50.2948219, lon: 8.7541495, p2: [50.2944111, 8.7544305], dirs: DIRS },
  { id: "de-DELFI_de:06440:26053:1:1", name: "Rathaus", lat: 50.2973672, lon: 8.7512366, p2: [50.2971042, 8.7513372], dirs: DIRS },
  { id: "de-DELFI_de:06440:26054:1:1", name: "Gießener Straße", lat: 50.3008868, lon: 8.7518061, p2: [50.3011803, 8.7514505], dirs: DIRS },
];
const REFRESH_MS = 10 * 60e3; // stoptimes poll (real time); timetable only, nothing changes faster
const BUCKET_MS = 10 * 60e3; // stoptimes window start rounded down to this, so requests repeat
const STOPTIMES_TTL_MS = 30 * 60e3; // cache lifetimes
const TRIP_TTL_MS = 24 * 3600e3;
const MIN_FETCH_MS = 5e3; // never poll stoptimes more often than this (fast clocks, jumps)
const TRIP_GAP_MS = 400; // and start at most one trip request per this
const LOOKBACK_MS = 20 * 60e3; // stoptimes from this long ago...
const HORIZON_S = 3 * 3600; // ...to at least this far ahead (or n events)
const TRIP_SPAN_MS = 15 * 60e3; // load trips stopping in the village within +-this of now
const SHADOW_MS = 250; // shadow map refresh while buses move on screen
const MIN_OPEN_PX_PER_M = 1.5; // openStop() zooms in first when further out than this...
const OPEN_PX_PER_M = 3.2; // ...to this (the search's close-up)
const CATCH_PX_PER_M = 4; // the bus slab zooms in to 1.5x the current px/m, at least this...
const CATCH_MAX_PX_PER_M = 6; // ...and at most this (unless already closer)...
const CATCH_LEAD_MS = 15e3; // ...and sets the clock to this long before the bus pulls in
const CATCH_FLY_MS = 1200; // its flight; the clock is set back by this too, so the lead is left on landing
const TAB_MIN = 45; // a stop label's departure tab shows buses leaving within this many minutes
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

// Side of the street from a departure's place.stopId: ...:1:1 -> 0, ...:2:2 -> 1.
const sideOf = (stopId) => (/:2:\d+$/.test(stopId || "") ? 1 : 0);
// The town a headsign heads for: "Friedberg (Hessen) Burg" -> "Friedberg",
// "Niddatal-Kaichen Kirche" -> "Kaichen", "Bad Nauheim Bahnhof" -> "Bad Nauheim".
function townOf(headsign) {
  const w = (headsign || "").replace(/\s*\([^)]*\)/g, "").trim().split(/\s+/);
  return (w[0] === "Bad" && w[1] ? `${w[0]} ${w[1]}` : w[0] || "").replace(/^(Wöllstadt|Niddatal|Nidderau|Karben|Florstadt|Reichelsheim)-/, "");
}

// Responses are cached in localStorage, so keep only what's used.
// stoptimes response -> departures at one stop (both platforms).
function toTimes(res) {
  return (res.stopTimes || []).map((x) => ({
    tripId: x.tripId,
    side: sideOf(x.place?.stopId),
    town: townOf(x.headsign || x.tripTo?.name),
    line: x.routeShortName || x.displayName || "Bus",
    direction: x.headsign || x.tripTo?.name,
    dest: shortDest(x.headsign || x.tripTo?.name),
    dep: x.place?.departure ? Date.parse(x.place.departure) : null,
    at: Date.parse(x.place?.departure || x.place?.arrival),
    cancelled: Boolean(x.cancelled || x.tripCancelled),
  }));
}
// trip response -> the leg with a route shape, with just what buildRoute reads.
function compactLeg(it) {
  const leg = (it.legs || []).find((l) => l.legGeometry?.points) || it.legs?.[0];
  if (!leg) return null;
  const stop = (s) => s && { name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon, arrival: s.arrival, departure: s.departure };
  return {
    legGeometry: { points: leg.legGeometry?.points, precision: leg.legGeometry?.precision },
    routeShortName: leg.routeShortName,
    headsign: leg.headsign,
    from: stop(leg.from),
    to: stop(leg.to),
    intermediateStops: (leg.intermediateStops || []).map(stop),
  };
}

/** -> { summary(), positions(), group } (null-safe callers: setup may throw). */
export function setupBuses({ scene, mat, geo, clock, lighting, nav, L, meta, labels, renderer, clicks }) {
  const group = new Group();
  group.name = "buses";
  scene.add(group);
  const ground = (i, j) => heightAt(Math.floor(i), Math.floor(j));

  // ---- stops
  const stops = STOPS.map((s) => {
    const [i, j] = toCell(geo, s.lat, s.lon);
    // side: the popover's platform (0 = :1:1, 1 = :2:2).
    return { ...s, station: s.id.split(":")[2], i, j, pads: [[i, j], toCell(geo, s.p2[0], s.p2[1])], times: [], side: 0 };
  });
  const nearestSide = (st, i, j) => (Math.hypot(i - st.pads[0][0], j - st.pads[0][1]) <= Math.hypot(i - st.pads[1][0], j - st.pads[1][1]) ? 0 : 1);

  // ---- 3D stops, one per platform, beside the nearest road of meta.ways
  // (OSM centre line and carriageway width: the kerb is at the road's edge),
  // placed right away. Without ways, the first trip shape passing the
  // platform stands in for the centre line: the kerb then goes 0.8 m
  // road-side of the platform point, at least 2.6 m from the line. The stop
  // faces the road; the shelter is left out where a building stands on the
  // pavement behind.
  const platforms = stops.flatMap((st) => st.pads.map(([i, j], q) => ({
    stop: st, q, i, j, rig: null, placed: false,
  })));
  // Use the same OSM points for the bus's dwell and the platform it serves.
  const platformCells = new Map(stops.flatMap((st) => [
    [st.id, st.pads[0]], [st.id.replace(/:1:1$/, ":2:2"), st.pads[1]],
  ]));
  const stopModels = [];
  const isBuilding = (i, j) => { i = Math.floor(i); j = Math.floor(j); return inGridCell(i, j) && L.top[j * N + i] > L.terr[j * N + i] + 1; };
  let stopsPlaced = false, pickDue = false;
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
    if (pl.rig) { group.remove(pl.rig); stopModels.splice(stopModels.indexOf(pl.model), 1); }
    const m = makeStop(mat, shelter);
    m.rig.rotation.y = Math.atan2(xj, xi);
    toWorld(ki, kj, Math.max(ground(ki, kj), ground(...at(0, 1.2))), m.rig.position);
    m.model.traverse((o) => { o.userData.platform = pl; });
    group.add(m.rig);
    m.rig.updateMatrixWorld(true);
    stopModels.push(m.model);
    Object.assign(pl, { rig: m.rig, model: m.model, highlight: m.highlight, steleTop: m.steleTop, sparkles: m.sparkles, placed: true, box: null });
    stopsPlaced = true;
    pickDue = true;
  }
  for (const pl of platforms) placeStop(pl, roadNear(pl.i, pl.j));

  // ---- bus models: one geometry per line colour, one shared glow overlay
  const geoms = new Map();
  let model = null, glowGeom = null;
  const glowMat = new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending, fog: false });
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
    for (const l of labelCache.values()) l.userData.setNight(night > 0.5);
  }

  // ---- state
  const trips = new Map(); // tripId -> { state: "queued" | "loading" | "ok" | "fail", at, route, line, dest, retry }
  const buses = new Map(); // tripId -> { pivot, glow, label, appear, heading, y, pitch, i, j, line }
  let offline = false, everOk = false, fetching = false, lastFetchT = -Infinity, lastFetchFailed = false;
  let winFrom = null, winTo = null; // clock range the stoptimes cover
  let lastTickT = null, lastTickNow = null, rate = 1, lastWantT = -Infinity;

  const viaWorker = /^https?:$/.test(location.protocol);
  const enc = encodeURIComponent;
  const stoptimesUrl = (id, time) => (viaWorker
    ? `/api/bus/stoptimes?stop=${enc(id)}&time=${time}` // n and window are fixed there
    : `${API}stoptimes?stopId=${enc(id)}&time=${time}&n=24&window=${HORIZON_S}`);
  const tripUrl = (id) => (viaWorker ? `/api/bus/trip?id=${enc(id)}` : `${API}trip?tripId=${enc(id)}`);
  // -> { v: shape(response), stale (the Worker served its stored copy) } for cached().
  async function getJSON(url, shape) {
    const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15e3)]) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    const d = await r.json();
    return { v: shape(d), stale: d.stale === true };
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
    cached(`trip|${id}`, TRIP_TTL_MS, () => getJSON(tripUrl(id), compactLeg))
      .then(({ v: leg }) => {
        const route = leg && buildRoute(leg, geo, platformCells);
        if (!route) throw new Error(`trip ${id}: no usable shape`);
        Object.assign(tr, { state: "ok", route, line: leg.routeShortName || tr.line, dest: shortDest(leg.headsign || tr.dest) });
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
    const from = Math.floor((now - LOOKBACK_MS) / BUCKET_MS) * BUCKET_MS;
    const time = new Date(from).toISOString();
    const results = await Promise.allSettled(stops.map((st) =>
      cached(`st2|${st.id}|${time}`, STOPTIMES_TTL_MS, () => getJSON(stoptimesUrl(st.id, time), toTimes))));
    // A clock jump queues a refresh. Don't let a late response for another
    // time window replace the current departures and their RMV matches.
    fetching = false;
    const current = clock.ms();
    if (current < from || current > now + HORIZON_S * 1e3) return;
    let ok = 0, stale = false;
    results.forEach((r, q) => {
      if (r.status !== "fulfilled") return;
      ok++;
      stale ||= r.value.stale;
      stops[q].times = r.value.v;
    });
    lastFetchFailed = !ok || stale;
    if (ok) { everOk = true; offline = stale; winFrom = from; winTo = now + HORIZON_S * 1e3; }
    else { offline = true; console.warn("buses: Transitous unreachable:", results[0].reason?.message); }
    // Forget trips far from the current time (finished, or far ahead after a backward jump).
    for (const [id, tr] of trips) {
      if (tr.route && !buses.has(id) && (tr.route.t1 < now - 2 * 3600e3 || tr.route.t0 > now + 6 * 3600e3)) trips.delete(id);
    }
    tabsDue();
    wantTrips(clock.ms());
    pop.refresh();
  }

  const boards = liveBoards(signal, () => { tabsDue(); pop.refresh(); });
  const rmvEnabled = viaWorker && !import.meta.env.DEV;
  const boardFor = (st) => clock.live ? boards.get(st.station) : null;
  function syncBoard() {
    const active = rmvEnabled && clock.live && !document.hidden && !pop.parked;
    boards.select(active && pop.open ? pop.open.station : null);
  }
  // Apply predictions before filtering so a late bus stays on the board.
  function departures(st, now, side = null) {
    const board = boardFor(st);
    if (board && (st.overlay?.board !== board || st.overlay.times !== st.times)) {
      st.overlay = { board, times: st.times, rows: matchBoard(st.times, board) };
    }
    const rows = board ? st.overlay.rows : st.times;
    return rows.filter((x) => x.dep != null && x.dep >= now - 30e3 && (side == null || x.side === side)).sort((a, b) => a.dep - b.dep);
  }
  // "Friedberg / Bad Nauheim": the two towns a side's departures head for
  // most often (not the village itself: a few trips end at the Rathaus),
  // from now to the end of the fetched window: the departures the popover
  // lists. None (late evening, offline, a jump not fetched yet):
  // the side's default from STOPS. Per clock minute, so the popover's
  // header and keycap agree.
  function directionOf(st, side, now) {
    const n = new Map();
    for (const x of departures(st, Math.floor(now / 60e3) * 60e3, side)) if (x.town && !x.cancelled && !/Wöllstadt$/.test(x.town)) n.set(x.town, (n.get(x.town) || 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([town]) => town).join(" / ") || st.dirs[side];
  }

  // The next departure from any stop and platform, any line: { d, st } or null.
  function nextDeparture(now) {
    let best = null;
    for (const st of stops) {
      const d = departures(st, now).find((x) => !x.cancelled && x.dep >= now);
      if (d && (!best || d.dep < best.d.dep)) best = { d, st };
    }
    return best;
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
    if (!labelCache.has(lk)) {
      const l = busLabel(tr.line, tr.dest);
      l.userData.setNight(night > 0.5);
      labelCache.set(lk, l);
    }
    const label = labelCache.get(lk).clone(); // shares material and texture
    group.add(pivot, label);
    const b = { pivot, glow, label, appear: 0, heading: null, y: 0, pitch: 0, i: 0, j: 0, line: tr.line, dest: tr.dest };
    buses.set(id, b);
    return b;
  }
  function despawn(id, b) {
    group.remove(b.pivot, b.label);
    buses.delete(id);
    for (const fn of endedFns) fn(id);
  }
  const endedFns = [];

  // The trip's next stop from now: { name, arr (ms), at (dwelling there) } or null.
  function nextStop(route, now) {
    for (const k of route.knots) if (k.dep > now) return { name: shortDest(k.name).replace(/^Ober-Wöllstadt /, ""), arr: k.arr, at: now >= k.arr };
    return null;
  }

  const margin = 6.5 * U + 2; // bus half-length plus a little
  const ndc = new Vector3();
  // Is a house (or tree, or the church) between the camera and world point p?
  // The pill draws on top, so it's hidden instead when its anchor is covered.
  const occluded = createOccluder(createPicker(L, meta.models || []), nav.cam);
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
      // The plate waits until the bus has mostly grown in (and goes first as it shrinks).
      b.label.visible = e > 0.6 && show && pxPerM > 2.2;
      if (b.label.visible) {
        b.label.position.set(b.pivot.position.x, b.y + (model.sz + 1.2 * U) * e, b.pivot.position.z);
        b.label.scale.set(b.label.userData.px[0] / ppu, b.label.userData.px[1] / ppu, 1);
        // Hold for 150 ms before switching, so the plate doesn't blink as the
        // bus passes roof edges; a new or teleported bus (clock jump) takes it
        // at once, or its plate showed through a house for the hold.
        const hid = occluded(b.label.position);
        if (hid === b.hid || b.hid === undefined || jumped) { b.hid = hid; b.hidSince = null; }
        else {
          b.hidSince ??= t;
          if (t - b.hidSince >= 150) { b.hid = hid; b.hidSince = null; }
        }
        b.label.visible = !b.hid;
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

    if (stopsPlaced) { stopsPlaced = false; changed = true; lighting.markShadowDirty(); } // stops cast shadows
    return changed;
  }

  // ---- the departures popover
  // The first stop the trip makes after leaving the village ("über ..."),
  // if its route is loaded and that isn't where it ends anyway.
  function viaFor(x, st) {
    const next = x.rmv?.onward.find((s) => !s.cancelled && !s.name.includes("Ober-Wöllstadt"));
    if (next) return shortDest(next.name) === x.dest ? null : shortDest(next.name);
    const K = trips.get(x.tripId)?.route?.knots;
    if (!K) return null;
    const base = st.id.replace(/:\d+:\d+$/, "");
    const k0 = K.findIndex((k) => (k.stopId || "").startsWith(base) || (k.name || "").endsWith(st.name));
    if (k0 < 0) return null;
    const k = K.slice(k0 + 1).find((k) => !/Ober-Wöllstadt/.test(k.name || ""));
    const v = k && shortDest(k.name);
    return v && v !== x.dest ? v : null;
  }
  // The open popover's side of the street (st.side), its direction and the other side's.
  function stopInfo(st) {
    const now = clock.ms(), side = st.side, dir = directionOf(st, side, now), otherDir = directionOf(st, 1 - side, now);
    const board = boardFor(st);
    const rows = departures(st, now, side).slice(0, 5).map((x) => ({ ...x, via: viaFor(x, st),
      notices: notices(x.rmv?.notices || [], now, [x.line]) }));
    const alerts = notices(board?.notices || [], now, st.times.filter((x) => x.side === side).map((x) => x.line));
    const state = !everOk ? (offline ? "offline" : "loading") : rows.length ? "ok" : "none";
    const rmvStatus = boardStatus({ live: clock.live, enabled: rmvEnabled, unavailable: boards.unavailable(st.station),
      board, loading: state === "loading", rows, alerts });
    const rmv = rmvStatus === "live" ? board.fetchedAt : null;
    const endOfDay = winTo != null && dayKey.format(winTo) !== dayKey.format(now);
    return { state, rows, alerts, rmv, rmvStatus, stale: offline, endOfDay, now, side, dir, otherDir };
  }
  // While a stop's popover is open its name label is hidden: the card
  // already names it and sits right above it.
  let badgeHidden = null;
  function popChanged() {
    invalidate();
    syncBoard();
    const st = pop.open || null;
    if (st === badgeHidden) return;
    if (badgeHidden?.mark) labels.setHidden(badgeHidden.mark, false);
    if (st?.mark) labels.setHidden(st.mark, true);
    badgeHidden = st;
  }
  const pop = createStopPopover(nav.cam, stopInfo, popChanged);
  on("clock", syncBoard);
  document.addEventListener("visibilitychange", syncBoard, { signal });
  const anchorAbove = (i, j, z) => ({ x: i, y: j, z });
  const platformAnchor = (st) => anchorAbove(st.i, st.j, ground(st.i, st.j) + 3.5 * U);
  // how.side: 0 / 1 (or "north" / "south"); default: the platform nearest
  // the stop's map label.
  function openStop(st, how = {}) {
    st.anchor = how.anchor || st.anchor || platformAnchor(st);
    const side = { north: 0, south: 1 }[how.side] ?? how.side;
    st.side = side === 0 || side === 1 ? side : st.labelSide ?? 0;
    pop.show(st, how);
    pop.refresh(); // same stop, other side: show() alone keeps the old rows
  }
  // By name (search, the bus slab, tests): where its label is, else its
  // :1:1 platform. If that is off screen, under a HUD box or a speck (zoomed
  // far out), fly there first (zooming in only in the last case) and open on
  // landing; a gesture or another flight on the way cancels it. Once open,
  // the view pans if the popover has no spot clear of the HUD slabs (a
  // centred label on a narrow screen).
  let going = null;
  function goToStop(st, side) {
    const anchor = st.labelAnchor || platformAnchor(st);
    const near = nav.pxPerUnit() * U >= MIN_OPEN_PX_PER_M;
    going = null;
    const openHere = () => { openStop(st, { anchor, side }); pop.makeRoom(nav); };
    if (near && inView(anchor)) { openHere(); return; }
    pop.hide(false);
    const trip = going = {};
    nav.flyTo({ cx: anchor.x, cy: anchor.y, ...(near ? {} : { zoom: nav.zoomFor(OPEN_PX_PER_M) }) })
      .then((landed) => { if (landed && going === trip) { going = null; openHere(); } });
  }
  // The bus slab: fly in on where the next bus stops and set the clock (at
  // 1x) so it is CATCH_LEAD_MS from pulling in when the flight lands. No
  // popover: it would sit on the bus's approach; the label's tab says "now".
  function catchNext() {
    const best = nextDeparture(clock.ms());
    if (!best) return false;
    const { d, st } = best;
    // Its arrival and stopping point as the bus drives it: the trip's knot
    // when the shape is loaded (trips load 15 min ahead), else the dwell
    // buildRoute centres on the minute-granular time, at the platform.
    const route = trips.get(d.tripId)?.route;
    const scheduled = d.scheduled ?? d.dep;
    const knot = route?.knots.find((k) => Math.abs(k.dep - scheduled) < 60e3 && k.name?.includes(st.name));
    const arr = knot ? knot.arr : scheduled - DWELL_MS / 2;
    const pl = platforms.find((p) => p.stop === st && p.q === d.side) || platforms.find((p) => p.stop === st);
    const [ci, cj] = knot ? pointAt(route, knot.s) : [pl.i, pl.j];
    if (clock.speed !== 1) clock.setSpeed(1);
    clock.set(arr - CATCH_LEAD_MS - CATCH_FLY_MS);
    const cur = nav.pxPerUnit() * U;
    const pxm = Math.min(Math.max(cur * 1.5, CATCH_PX_PER_M), Math.max(cur, CATCH_MAX_PX_PER_M));
    going = null;
    pop.hide(false);
    nav.flyTo({ cx: ci, cy: cj, zoom: nav.zoomFor(pxm) }, CATCH_FLY_MS);
    return true;
  }
  // Is grid point a on screen (36 px in from the edges) and clear of the HUD boxes?
  function inView(a) {
    toWorld(a.x, a.y, a.z, tmp).project(nav.cam);
    const x = ((tmp.x + 1) / 2) * innerWidth, y = ((1 - tmp.y) / 2) * innerHeight, m = 36;
    if (!(x >= m && x <= innerWidth - m && y >= m && y <= innerHeight - m)) return false;
    for (const node of document.querySelectorAll("[data-hud]")) {
      if (pop.contains(node) || node.hidden || !node.checkVisibility?.({ checkVisibilityCSS: true })) continue;
      const r = node.getBoundingClientRect();
      if (r.width && r.height && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return false;
    }
    return true;
  }

  // Bus stop labels open it too (Enter/Space when focused). Presses, wheel
  // and drags that start on them go on to the map, like landmark labels.
  const canvas = renderer.domElement;
  const labelOwner = new Map();
  let labelHover = null;
  const forward = (e) => { canvas.dispatchEvent(new e.constructor(e.type, e)); if (e.type === "wheel") e.preventDefault(); };
  (meta.labels || []).forEach((lab, k) => {
    if (lab.kind !== "bus") return;
    const st = stops.find((s) => s.name === lab.text);
    const mark = st && labels?.poi(k);
    if (!mark) return;
    const { el } = mark;
    labels.setClickable(mark, true);
    el.addEventListener("pointerdown", forward);
    el.addEventListener("wheel", forward, { passive: false });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      openStop(st, { anchor: st.labelAnchor, side: st.labelSide });
    });
    st.labelSide = nearestSide(st, lab.x, lab.y);
    st.labelAnchor = anchorAbove(lab.x, lab.y, lab.z);
    const pl = platforms.find((p) => p.stop === st && p.q === st.labelSide);
    el.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "mouse" && !e.buttons) { labelHover = pl; pickDue = true; }
    });
    el.addEventListener("pointerleave", () => {
      if (labelHover === pl) { labelHover = null; pickDue = true; }
    });
    labelOwner.set(el, { st, anchor: st.labelAnchor, side: st.labelSide });
    st.mark = mark;
  });

  // Departure tab on each stop's label: "4 min" / "jetzt" while the next
  // bus (either platform, any line) leaves within 45 min of the village
  // clock, else (nothing soon, not loaded, offline) the label's chevron.
  // Recomputed each clock minute and when new times arrive, at most one
  // DOM write per second per label (fast clocks).
  const tabsDue = () => { for (const st of stops) st.tabDue = true; };
  function tabText(st, now) {
    if (!everOk || offline) return null;
    const d = departures(st, now).find((x) => !x.cancelled && x.dep >= now);
    const m = d ? Math.floor((d.dep - now) / 60e3) : Infinity;
    if (m > TAB_MIN) return null;
    return m < 1 ? t("stop.ledNow") : `${m} min`;
  }
  function updateTabs(tNow) {
    const now = clock.ms(), minute = Math.floor(now / 60e3);
    for (const st of stops) {
      if (!st.mark || (st.tabMinute === minute && !st.tabDue) || tNow - (st.tabT ?? -Infinity) < 1000) continue;
      Object.assign(st, { tabMinute: minute, tabT: tNow, tabDue: false });
      labels.setTab(st.mark, tabText(st, now));
    }
  }
  on("lang", tabsDue);
  on("clock", tabsDue);
  const ownerOf = (node) => labelOwner.get(node?.closest?.(".poi")) || null;

  // Steles and shelters: a ray against just their meshes.
  const rc = new Raycaster(), ndc2 = new Vector2(), tmp = new Vector3(), padBox = new Box3();
  // pad: CSS px around a stop's stele, shelter and kerb that still count
  // (clicks.js); the nearest such stop along the ray wins.
  function pickPlatform(x, y, pad = HIT_PX.mouse) {
    if (!group.visible) return null;
    const r = canvas.getBoundingClientRect();
    ndc2.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    nav.cam.updateMatrixWorld();
    rc.setFromCamera(ndc2, nav.cam);
    let pl = rc.intersectObjects(stopModels, true)[0]?.object.userData.platform;
    if (!pl && pad > 0) {
      const grow = pad / nav.pxPerUnit();
      let best = Infinity;
      for (const q of platforms) {
        if (!q.rig) continue;
        q.box ??= new Box3().setFromObject(q.model);
        const p = rc.ray.intersectBox(padBox.copy(q.box).expandByScalar(grow), tmp);
        const t = p ? p.distanceTo(rc.ray.origin) : Infinity;
        if (t < best) { best = t; pl = q; }
      }
    }
    return pl;
  }
  function pickStop(x, y, pad) {
    const pl = pickPlatform(x, y, pad);
    if (!pl) return null;
    pl.rig.localToWorld(tmp.set(...pl.steleTop));
    return { st: pl.stop, side: pl.q, anchor: anchorAbove(tmp.x + N / 2, N / 2 - tmp.z, tmp.y) };
  }

  // Clicks come through the ordered map pickers (clicks.js, main.js): a
  // stop's label, stele or shelter opens its side; a click elsewhere
  // closes the popover.
  let ptr = null, hoveredShell = null;
  function setHover(shell) {
    if (shell === hoveredShell) return;
    if (hoveredShell) hoveredShell.visible = false;
    hoveredShell = shell;
    if (shell) shell.visible = true;
    clicks?.hover("stop", Boolean(shell));
    invalidate();
  }
  canvas.addEventListener("pointermove", (e) => {
    ptr = e.pointerType === "mouse" && !e.buttons ? [e.clientX, e.clientY] : null;
    pickDue = true;
  });
  canvas.addEventListener("pointerleave", () => { ptr = null; pickDue = true; });
  on("view", () => { pickDue = true; });
  onEscape(() => { if (!pop.open) return false; pop.hide(true); return true; }, 0);
  onFrame(() => {
    if (clicks?.pressing) { setHover(null); pickDue = true; }
    else if (pickDue) {
      pickDue = false;
      const pl = group.visible && (labelHover || (ptr && pickPlatform(ptr[0], ptr[1])));
      setHover(pl?.highlight ?? null);
    }
    if (pop.open) { pop.place(); syncBoard(); }
  });

  on("settings", (s) => { group.visible = s.buses; pickDue = true; if (!s.buses) pop.hide(false); });
  on("clock", (why) => { if (why === "jump") refresh(); });
  onFrame((t) => { if (group.visible && tick(t, nav.cam)) invalidate(); updateTabs(t); });
  fetchStoptimes();

  return {
    get visible() { return group.visible; },
    /** The bus chip's HTML, in the UI language. Names are escaped, the table's strings are trusted. */
    summary() {
      const now = clock.ms();
      if (!everOk) return t(offline ? "bus.offline" : "bus.loading");
      const best = nextDeparture(now);
      const moving = [...buses.values()].filter((b) => b.appear > 0.5).length;
      const live = moving ? t("bus.moving", { n: moving }) : "";
      const stale = offline ? t("bus.stale") : "";
      if (!best) return `${t("bus.none")}${live}${stale}`;
      const { d, st } = best;
      return `${t("bus.next", { line: escapeHtml(d.line), dest: escapeHtml(d.dest), time: fmtHM(d.dep), stop: escapeHtml(st.name) })}${live}${stale}`;
    },
    /** The bus slab's data: { state: "loading" | "offline" | "none" | "next",
     *  line, dest, dep (ms), stop, side (its platform, 0 / 1), moving (buses
     *  in the village), stale }. */
    next() {
      const now = clock.ms();
      if (!everOk) return { state: offline ? "offline" : "loading" };
      const best = nextDeparture(now);
      const moving = [...buses.values()].filter((b) => b.appear > 0.5).length;
      if (!best) return { state: "none", moving, stale: offline };
      return { state: "next", line: best.d.line, dest: best.d.dest, dep: best.d.dep, stop: best.st.name, side: best.d.side, moving, stale: offline };
    },
    /** Open a stop's departures popover by name ("Rathaus"), optionally for
     *  one side (0 / "north" = :1:1, 1 / "south" = :2:2); search and tests. */
    openStop: (name, side) => { const st = stops.find((s) => s.name === name); if (st) goToStop(st, side); return Boolean(st); },
    /** The bus slab: fly in on where the next bus stops and set the clock
     *  to just before it pulls in -> false with none. */
    catchNext,
    /** Each stop's sides: direction text (tests). */
    sides: () => stops.map((st) => ({ stop: st.name, dirs: [0, 1].map((q) => directionOf(st, q, clock.ms())), labelSide: st.labelSide ?? null, open: pop.open === st ? st.side : null })),
    /** The stop whose stele/shelter is under client pixel (x, y), counting pad px around it, or null (tests). */
    pickStop: (x, y, pad) => pickStop(x, y, pad)?.st.name ?? null,
    /** Client pixel of a platform's stele top (tests). */
    steleAt: (k) => { const pl = platforms[k]; if (!pl?.rig) return null; pl.rig.localToWorld(tmp.set(...pl.steleTop)).project(nav.cam); return [((tmp.x + 1) / 2) * innerWidth, ((1 - tmp.y) / 2) * innerHeight]; },
    /** The 3D stops: grid position and whether each is placed (tests). */
    stops: () => platforms.map((pl) => ({ stop: pl.stop.name, q: pl.q, i: pl.i, j: pl.j, placed: pl.placed, rotation: pl.rig?.rotation.y, pos: pl.rig?.position.toArray() })),
    /** Buses in the scene, for the minimap and tests: trip id, grid cells, heading in radians (0 = east, CCW). */
    positions() {
      return [...buses].filter(([, b]) => b.appear > 0).map(([id, b]) => ({ id, i: b.i, j: b.j, heading: b.heading, color: rgbCss(lineColor(b.line)), line: b.line }));
    },
    /** Follow mode: the bus of trip id -> { i, j (grid cells), y (world), heading
     *  (radians, 0 = east, CCW), h (height, world units), line, dest, next:
     *  { name, arr, at } | null }, or null once it has gone. */
    pose(id) {
      const b = buses.get(id), route = trips.get(id)?.route;
      if (!b || !route || !group.visible || b.heading == null) return null;
      // plate: how far the plate reaches above the roof while zoomed in
      // enough to show it (follow's diamond floats over it).
      const ppu = nav.pxPerUnit();
      const plate = ppu * U > 2.2 ? 1.2 * U + b.label.userData.px[1] / ppu : 0;
      return { i: b.i, j: b.j, y: b.y, heading: b.heading, h: model.sz, plate, line: b.line, dest: b.dest, next: nextStop(route, clock.ms()) };
    },
    /** Highlight shell (follow.js): the bus of trip id's current transform
     *  (its pivot: centred on the footprint, base at 0) into matrix m -> shown? */
    matrix(id, m) {
      const b = buses.get(id);
      if (!b || !group.visible || !b.pivot.visible) return false;
      b.pivot.updateMatrixWorld();
      m.copy(b.pivot.matrixWorld);
      return true;
    },
    /** The bus a ray (three Raycaster) hits, nearest first: its mesh, or
     *  within slop world units of its outline -> { id, t }. */
    pickBus(rc, slop) {
      if (!group.visible || !model) return null;
      let best = null;
      for (const [id, b] of buses) {
        if (b.appear < 0.5 || !b.pivot.visible) continue;
        b.pivot.updateMatrixWorld(true);
        const mesh = b.pivot.children[0];
        let t = rc.intersectObject(mesh, false)[0]?.distance;
        if (t == null && slop > 0) {
          if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
          t = nearBox(rc.ray, mesh.geometry.boundingBox, mesh.matrixWorld, slop);
        }
        if (t != null && (!best || t < best.t)) best = { id, t };
      }
      return best;
    },
    /** The bus whose plate (drawn on top of everything) is under the ray -> id or null. */
    pickPlate(rc) {
      if (!group.visible) return null;
      let best = null;
      for (const [id, b] of buses) {
        if (!b.label.visible) continue;
        const t = rc.intersectObject(b.label, false)[0]?.distance;
        if (t != null && (!best || t < best.t)) best = { id, t };
      }
      return best?.id ?? null;
    },
    /** fn(id) when a bus leaves the scene (its trip ended, or it drove out of the crop). */
    onEnded(fn) { endedFns.push(fn); },
    /** Idle hints (hints.js): one per 3D stop -> { anchor, sparkles (world
     *  points: stele top, shelter roof corner, front post), labels (the
     *  stop's label element, on the platform nearest it) }. */
    hintTargets() {
      if (!group.visible) return [];
      return platforms.filter((pl) => pl.rig).map((pl) => {
        pl.rig.updateMatrixWorld(true);
        const sparkles = pl.sparkles.map((q) => pl.rig.localToWorld(new Vector3(...q)));
        const labels = pl.stop.labelSide === pl.q && pl.stop.mark ? [pl.stop.mark.el] : [];
        return { anchor: sparkles[0], sparkles, labels };
      });
    },
    /** Map picker (clicks.js) for the stops: a stop's label, stele or shelter. */
    stopPicker: {
      own: ownerOf,
      pick: pickStop,
      open: (hit, at) => openStop(hit.st, { anchor: hit.anchor, side: hit.side, at }),
      close: () => pop.hide(false),
      current: () => pop.open,
      contains: (node) => pop.contains(node),
    },
  };
}
