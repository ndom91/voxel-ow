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
// popover (stop-popover.js) for that platform's side of the street, with a
// toggle to the other side; each stop's board shows the side it stands on.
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
// stored answer (shown as offline).
import { AdditiveBlending, Box3, Group, Mesh, MeshBasicMaterial, Raycaster, Vector2, Vector3 } from "three";
import { TZ, fmtHM } from "../../core/clock.js";
import { on } from "../../core/events.js";
import { invalidate, onFrame, signal } from "../../core/frame.js";
import { N, U, gridI, gridJ, heightAt, inGrid as inGridCell, toWorld } from "../../core/grid.js";
import { escapeHtml, RAD, rgbCss } from "../../core/util.js";
import { createPicker } from "../landmarks/pick.js";
import { t } from "../../ui/i18n.js";
import { onEscape } from "../../ui/keys.js";
import { BOARD_AZ, BOARD_W_M, busLabel, drawBoard, lineColor, makeBoard, scaleBoard } from "./board.js";
import { busGlowGeometry, busMesh, busVoxels } from "./model.js";
import { buildRoute, distanceAt, pointAt, pose, project, queue as queuePoses, shortDest, toCell } from "./route.js";
import { cached } from "./cache.js";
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
// sides). boardAt: a hand placement for the departure board (see boardSpot).
// dirs: each side's direction while no departure in the fetched window
// says otherwise (the towns most of its buses head for, from Transitous).
const DIRS = ["Friedberg / Bad Nauheim", "Kaichen / Bönstadt"];
const STOPS = [
  { id: "de-DELFI_de:06440:26052:1:1", name: "Hanauer Straße", lat: 50.2948219, lon: 8.7541495, p2: [50.2944111, 8.7544305], dirs: DIRS },
  { id: "de-DELFI_de:06440:26053:1:1", name: "Rathaus", lat: 50.2973672, lon: 8.7512366, p2: [50.2971042, 8.7513372], dirs: DIRS },
  { id: "de-DELFI_de:06440:26054:1:1", name: "Gießener Straße", lat: 50.3008868, lon: 8.7518061, p2: [50.3011803, 8.7514505], boardAt: { pad: 0, along: 18 }, dirs: DIRS },
];
const REFRESH_MS = 10 * 60e3; // stoptimes poll (real time); timetable only, nothing changes faster
const BUCKET_MS = 10 * 60e3; // stoptimes window start rounded down to this, so requests repeat
const STOPTIMES_TTL_MS = 30 * 60e3; // cache lifetimes
const TRIP_TTL_MS = 24 * 3600e3;
const MIN_FETCH_MS = 5e3; // never poll stoptimes more often than this (fast clocks, jumps)
const TRIP_GAP_MS = 400; // and start at most one trip request per this
const BOARD_MS = 20e3; // departure board redraw
const LOOKBACK_MS = 20 * 60e3; // stoptimes from this long ago...
const HORIZON_S = 3 * 3600; // ...to at least this far ahead (or n events)
const TRIP_SPAN_MS = 15 * 60e3; // load trips stopping in the village within +-this of now
const SHADOW_MS = 250; // shadow map refresh while buses move on screen
const MIN_OPEN_PX_PER_M = 1.5; // openStop() zooms in first when further out than this...
const OPEN_PX_PER_M = 3.2; // ...to this (the search's close-up)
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

  // ---- stops and their boards
  const stops = STOPS.map((s) => {
    const [i, j] = toCell(geo, s.lat, s.lon);
    // side: the popover's platform (0 = :1:1, 1 = :2:2).
    const st = { ...s, i, j, pads: [[i, j], toCell(geo, s.p2[0], s.p2[1])], times: [], placed: false, side: 0, boardSide: 0 };
    st.board = makeBoard(st);
    group.add(st.board.rig);
    return st;
  });
  // Each board stands on the pavement beside one of its stop's two
  // platforms, at the spot along the road (4.5-12 m either way, clear of
  // both 3D stops and not in front of them) with the
  // fewest buildings at its foot and right behind its panel as seen from
  // the start view: it draws on top, so a house there makes it look like it
  // sits on the roof. Without meta.ways, 4.5 m along the first route
  // passing the stop; until then, 1 m towards the camera.
  let boardsPlaced = false;
  const nearestSide = (st, i, j) => (Math.hypot(i - st.pads[0][0], j - st.pads[0][1]) <= Math.hypot(i - st.pads[1][0], j - st.pads[1][1]) ? 0 : 1);
  const toCam = [Math.sin(BOARD_AZ * RAD), -Math.cos(BOARD_AZ * RAD)]; // grid direction towards the camera
  // Point on the pavement beside platform [pi, pj], s cells along its road
  // (northwards if north is set, else along the road's own direction).
  function pavementAt([pi, pj], s, north = false) {
    const road = roadNear(pi, pj);
    if (!road) return null;
    const flip = north && road.tj < 0 ? -1 : 1, ti = road.ti * flip, tj = road.tj * flip;
    const lat = (pi - road.qi) * tj - (pj - road.qj) * ti; // + = right of the road direction
    const side = lat >= 0 ? 1 : -1, off = Math.max(Math.abs(lat), road.kerb + 1.2 * U);
    return { bi: road.qi + ti * s + side * off * tj, bj: road.qj + tj * s - side * off * ti };
  }
  // Lower is better: buildings at the foot or right behind the panel (as
  // seen from the start view), a stop or the stop's label behind it, and
  // distance from the platform.
  function boardScore(bi, bj, along, pads, tags) {
    let score = Math.abs(along) * 0.05;
    const behind = ([pi, pj], dMin, wMax) => {
      const d = ((bi - pi) * toCam[0] + (bj - pj) * toCam[1]) / U, w = Math.abs((bi - pi) * toCam[1] - (bj - pj) * toCam[0]) / U;
      return d > dMin && d < 8 && w < wMax;
    };
    for (const p of pads) if (behind(p, 0, 2.5)) score += 6;
    for (const p of tags) if (behind(p, -3, 5)) score += 6; // the label box rises from its anchor
    for (let dj = -2.5; dj <= 2.5; dj += 0.5) for (let di = -2.5; di <= 2.5; di += 0.5) {
      if (di * di + dj * dj <= 6.25 && isBuilding(bi + di * U, bj + dj * U)) score += 3;
    }
    for (let d = 1; d <= 7; d += 0.5) for (let w = -1.5; w <= 1.5; w += 0.5) {
      if (isBuilding(bi - toCam[0] * d * U + toCam[1] * w * U, bj - toCam[1] * d * U - toCam[0] * w * U)) score += 1;
    }
    return score;
  }
  function boardSpot(st) {
    const { pads } = st;
    // Hand placement (STOPS boardAt): metres along the road from platform
    // pad (0 = the stop's own, 1 = p2), + = northwards, on its pavement.
    if (st.boardAt) {
      const spot = pavementAt(pads[st.boardAt.pad], st.boardAt.along * U, true);
      if (spot) return spot;
    }
    const tags = (meta.labels || []).filter((l) => l.cat === "bus-stop" && pads.some(([pi, pj]) => Math.hypot(l.x - pi, l.y - pj) < 40 * U)).map((l) => [l.x, l.y]);
    let best = null;
    for (const pad of [pads[1], pads[0]]) { // :2:2 first: ties go where they always went
      for (const along of [4.5, -4.5, 6.5, -6.5, 9, -9, 12, -12]) {
        const spot = pavementAt(pad, along * U);
        if (!spot) break;
        const { bi, bj } = spot;
        if (pads.some(([pi, pj]) => Math.hypot(bi - pi, bj - pj) < 3.5 * U)) continue;
        const score = boardScore(bi, bj, along, pads, tags);
        if (!best || score < best.score) best = { score, bi, bj };
      }
    }
    return best;
  }
  function placeBoard(st, route) {
    let bi = st.i + toCam[0] * U, bj = st.j + toCam[1] * U;
    const spot = boardSpot(st);
    if (spot) {
      ({ bi, bj } = spot);
      st.placed = true;
    } else if (route) {
      const p = project(route, st.i, st.j, 0, 30 * U);
      if (p.d > 50 * U) return; // this route doesn't pass the stop
      const [ai, aj] = pointAt(route, p.s - 2 * U), [ci, cj] = pointAt(route, p.s + 2 * U);
      const l = Math.hypot(ci - ai, cj - aj) || 1;
      bi = st.i + ((ci - ai) / l) * 4.5 * U;
      bj = st.j + ((cj - aj) / l) * 4.5 * U;
      st.placed = true;
    }
    toWorld(bi, bj, ground(bi, bj), st.board.rig.position);
    st.boardSide = nearestSide(st, bi, bj); // it shows the platform it stands by
    st.board.drawn = "";
    boardsPlaced = true; // picked up by the next tick (redraw + shadow pass)
  }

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
  stops.forEach((st) => placeBoard(st, null));
  // Map labels keep off the boards' panels (both draw on top).
  const box3 = new Box3(), corner = new Vector3();
  labels?.addObstacles?.((cam) => stops.filter((st) => st.board.rig.visible).map((st) => {
    box3.setFromObject(st.board.panel);
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (let k = 0; k < 8; k++) {
      corner.set(k & 1 ? box3.max.x : box3.min.x, k & 2 ? box3.max.y : box3.min.y, k & 4 ? box3.max.z : box3.min.z).project(cam);
      const x = ((corner.x + 1) / 2) * innerWidth, y = ((1 - corner.y) / 2) * innerHeight;
      l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y);
    }
    return [l - 4, t - 4, r + 4, b + 4];
  }));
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
    cached(`trip|${id}`, TRIP_TTL_MS, () => getJSON(`trip?tripId=${encodeURIComponent(id)}`).then(compactLeg))
      .then(({ v: leg }) => {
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
    const from = Math.floor((now - LOOKBACK_MS) / BUCKET_MS) * BUCKET_MS;
    const time = new Date(from).toISOString();
    const results = await Promise.allSettled(stops.map((st) =>
      cached(`st|${st.id}|${time}`, STOPTIMES_TTL_MS, () =>
        getJSON(`stoptimes?stopId=${encodeURIComponent(st.id)}&time=${time}&n=24&window=${HORIZON_S}`).then(toTimes))));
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
    fetching = false;
    lastBoardT = -Infinity; // redraw boards with the new data
    wantTrips(clock.ms());
    pop.refresh();
  }

  // Upcoming departures at a stop, from one side of the street (0 / 1) or both.
  function departures(st, now, side = null) {
    return st.times.filter((x) => x.dep != null && x.dep >= now - 30e3 && (side == null || x.side === side)).sort((a, b) => a.dep - b.dep);
  }
  // "Friedberg / Bad Nauheim": the two towns a side's departures head for
  // most often (not the village itself: a few trips end at the Rathaus),
  // from now to the end of the fetched window: the departures the board and
  // the popover list. None (late evening, offline, a jump not fetched yet):
  // the side's default from STOPS. Per clock minute, so the board and the
  // popover agree.
  function directionOf(st, side, now) {
    const n = new Map();
    for (const x of departures(st, Math.floor(now / 60e3) * 60e3, side)) if (x.town && !x.cancelled && !/Wöllstadt$/.test(x.town)) n.set(x.town, (n.get(x.town) || 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([town]) => town).join(" / ") || st.dirs[side];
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
    const b = { pivot, glow, label, appear: 0, heading: null, y: 0, pitch: 0, i: 0, j: 0, line: tr.line, dest: tr.dest, marker: null };
    buses.set(id, b);
    if (id === markedId) setMark(b, true);
    return b;
  }
  function despawn(id, b) {
    group.remove(b.pivot, b.label);
    buses.delete(id);
    for (const fn of endedFns) fn(id);
  }
  const endedFns = [];

  // Follow mode (features/follow.js): a 1-voxel yellow plate on the front
  // of the followed bus's roof, ahead of the air-con box.
  let markGeom = null, markedId = null;
  const MARK_RGB = [241, 217, 138];
  function setMark(b, on) {
    if (on && !b.marker) {
      const w = model.sy - 2, l = 3;
      markGeom ??= busMesh({ sx: l, sy: w, sz: 1, vol: new Array(l * w).fill(MARK_RGB), glow: new Map() });
      b.marker = new Mesh(markGeom, mat);
      b.marker.position.set(-model.sx / 2 + Math.round(model.sx * 0.74), model.sz - 1, -model.sy / 2 + 1);
      b.pivot.add(b.marker);
    } else if (!on && b.marker) {
      b.pivot.remove(b.marker);
      b.marker = null;
    }
    invalidate();
  }
  // The trip's next stop from now: { name, arr (ms), at (dwelling there) } or null.
  function nextStop(route, now) {
    for (const k of route.knots) if (k.dep > now) return { name: shortDest(k.name).replace(/^Ober-Wöllstadt /, ""), arr: k.arr, at: now >= k.arr };
    return null;
  }

  const margin = 6.5 * U + 2; // bus half-length plus a little
  const ndc = new Vector3();
  // Is a house (or tree, or the church) between the camera and world point p?
  // The pill draws on top, so it's hidden instead when its anchor is covered.
  const picker = createPicker(L, meta.models || []);
  const occRay = new Raycaster(), occNdc = new Vector2(), ro = new Vector3(), rd = new Vector3();
  function occluded(p) {
    ndc.copy(p).project(nav.cam);
    occNdc.set(ndc.x, ndc.y);
    occRay.setFromCamera(occNdc, nav.cam);
    const { origin, direction } = occRay.ray;
    const along = ndc.copy(p).sub(origin).dot(direction);
    ro.set(gridI(origin.x), gridJ(origin.z), origin.y);
    rd.set(direction.x, -direction.z, direction.y);
    const hit = picker.cast(ro, rd);
    return Boolean(hit) && hit.t < along - 0.5;
  }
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
        // Hold for 150 ms before switching, so the pill doesn't blink as
        // the bus passes roof edges.
        const hid = occluded(b.label.position);
        if (hid === b.hid) b.hidSince = null;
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
      if (redraw && drawBoard(st.board, everOk ? departures(st, now, st.boardSide) : [], now, !everOk && offline, directionOf(st, st.boardSide, now))) changed = true;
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
  // The open popover's side of the street (st.side), its direction and the other side's.
  function stopInfo(st) {
    const now = clock.ms(), side = st.side, dir = directionOf(st, side, now), otherDir = directionOf(st, 1 - side, now);
    if (!everOk) return { state: offline ? "offline" : "loading", rows: [], now, side, dir, otherDir };
    const rows = departures(st, now, side).slice(0, 5).map((x) => ({ line: x.line, dest: x.dest, via: viaFor(x, st), dep: x.dep, cancelled: x.cancelled }));
    const endOfDay = winTo != null && dayKey.format(winTo) !== dayKey.format(now);
    return { state: rows.length ? "ok" : "none", rows, stale: offline, endOfDay, now, side, dir, otherDir };
  }
  const pop = createStopPopover(nav.cam, stopInfo, invalidate);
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
      openStop(st, { anchor: st.labelAnchor, side: st.labelSide });
    });
    st.labelSide = nearestSide(st, lab.x, lab.y);
    st.labelAnchor = anchorAbove(lab.x, lab.y, lab.z);
    labelOwner.set(el, { st, anchor: st.labelAnchor, side: st.labelSide });
  });
  const ownerOf = (node) => labelOwner.get(node?.closest?.(".poi")) || null;

  // Boards, steles and shelters: a ray against just their meshes.
  const rc = new Raycaster(), ndc2 = new Vector2(), tmp = new Vector3();
  function pickStop(x, y) {
    if (!group.visible) return null;
    const r = canvas.getBoundingClientRect();
    ndc2.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    nav.cam.updateMatrixWorld();
    rc.setFromCamera(ndc2, nav.cam);
    // The departure boards first: they draw on top of everything.
    const panels = stops.map((st) => st.board.panel);
    const bHit = rc.intersectObjects(panels, true)[0];
    if (bHit) {
      const st = stops.find((s) => s.board.panel === bHit.object.parent);
      box3.setFromObject(st.board.panel);
      return { st, side: st.boardSide, anchor: anchorAbove((box3.min.x + box3.max.x) / 2 + N / 2, N / 2 - (box3.min.z + box3.max.z) / 2, box3.max.y) };
    }
    const hit = rc.intersectObjects(stopRigs, true)[0];
    const pl = hit?.object.userData.platform;
    if (!pl) return null;
    pl.rig.localToWorld(tmp.set(...pl.steleTop));
    return { st: pl.stop, side: pl.q, anchor: anchorAbove(tmp.x + N / 2, N / 2 - tmp.z, tmp.y) };
  }

  // Clicks come through the ordered map pickers (clicks.js, main.js): a
  // stop's label, board, stele or shelter opens its side; a click elsewhere
  // closes the popover.
  let ptr = null, pickDue = false, hoverHit = false;
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" && !e.buttons) { ptr = [e.clientX, e.clientY]; pickDue = true; }
  });
  canvas.addEventListener("pointerleave", () => { ptr = null; if (hoverHit) { hoverHit = false; canvas.style.cursor = ""; } });
  on("view", () => { pickDue = true; });
  onEscape(() => { if (!pop.open) return false; pop.hide(true); return true; }, 0);
  onFrame(() => {
    if (ptr && !clicks?.pressing && pickDue) {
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
     *  line, dest, dep (ms), stop, side (its platform, 0 / 1), moving (buses
     *  in the village), stale }. */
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
      return { state: "next", line: best.d.line, dest: best.d.dest, dep: best.d.dep, stop: best.st.name, side: best.d.side, moving, stale: offline };
    },
    /** Open a stop's departures popover by name ("Rathaus"), optionally for
     *  one side (0 / "north" = :1:1, 1 / "south" = :2:2); search and tests. */
    openStop: (name, side) => { const st = stops.find((s) => s.name === name); if (st) goToStop(st, side); return Boolean(st); },
    /** Each stop's sides: direction text and which side its board shows (tests). */
    sides: () => stops.map((st) => ({ stop: st.name, dirs: [0, 1].map((q) => directionOf(st, q, clock.ms())), boardSide: st.boardSide, labelSide: st.labelSide ?? null, open: pop.open === st ? st.side : null })),
    /** The stop whose stele/shelter is under client pixel (x, y), or null (tests). */
    pickStop: (x, y) => pickStop(x, y)?.st.name ?? null,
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
      return { i: b.i, j: b.j, y: b.y, heading: b.heading, h: model.sz, line: b.line, dest: b.dest, next: nextStop(route, clock.ms()) };
    },
    /** The bus a ray (three Raycaster) hits, nearest first: its mesh, or
     *  within slop world units of its middle (small on screen) -> { id, t }. */
    pickBus(rc, slop) {
      if (!group.visible || !model) return null;
      let best = null;
      for (const [id, b] of buses) {
        if (b.appear < 0.5 || !b.pivot.visible) continue;
        b.pivot.updateMatrixWorld(true);
        let t = rc.intersectObject(b.pivot.children[0], false)[0]?.distance;
        if (t == null) {
          tmp.set(b.pivot.position.x, b.y + model.sz / 2, b.pivot.position.z);
          if (rc.ray.distanceToPoint(tmp) <= Math.max(slop, model.sy / 2)) t = tmp.sub(rc.ray.origin).dot(rc.ray.direction);
        }
        if (t != null && (!best || t < best.t)) best = { id, t };
      }
      return best;
    },
    /** Roof marker on the bus of trip id (one at a time; null clears it). */
    mark(id) {
      if (markedId != null && buses.has(markedId)) setMark(buses.get(markedId), false);
      markedId = id;
      if (id != null && buses.has(id)) setMark(buses.get(id), true);
    },
    /** fn(id) when a bus leaves the scene (its trip ended, or it drove out of the crop). */
    onEnded(fn) { endedFns.push(fn); },
    /** Map picker (clicks.js) for the stops: a stop's label, board, stele or shelter. */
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
