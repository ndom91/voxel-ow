// Trip geometry and timing: a MOTIS trip leg becomes a route in grid cells
// with a timed knot per stop, and a bus's position comes from the clock.
import { U } from "../../core/grid.js";

export const DWELL_MS = 20e3; // minimum stop dwell (timetable is minute-granular, arr == dep mostly)
const ACCEL_MS = 15e3; // time to accelerate away from / brake into a stop
const PRE_MS = 60e3, POST_MS = 30e3; // wait at the first stop / stay at the last
const RIGHT_M = 1.6; // drive this far right of the shape (road centre line)

// Google encoded polyline; MOTIS uses precision 7. Arithmetic instead of
// bit ops: precision-7 deltas can overflow 32-bit ints.
function decodePolyline(str, precision = 7) {
  const f = 10 ** precision, out = [];
  let k = 0, lat = 0, lon = 0;
  while (k < str.length) {
    for (let c = 0; c < 2; c++) {
      let result = 0, mul = 1, b;
      do { b = str.charCodeAt(k++) - 63; result += (b & 31) * mul; mul *= 32; } while (b >= 32);
      const d = result % 2 ? -(result + 1) / 2 : result / 2;
      if (c === 0) lat += d; else lon += d;
    }
    out.push([lat / f, lon / f]);
  }
  return out;
}

/** lat/lon -> fractional grid cell via the build's affine fit (meta.geo). */
export function toCell(geo, lat, lon) {
  return [geo[0] * lon + geo[1] * lat + geo[2], geo[3] * lon + geo[4] * lat + geo[5]];
}

/** Nearest point on the route to (x, y), searching forward from segment
 *  `from`: take the first stretch that comes within `near` cells (a route that
 *  later doubles back past the same stop must not match the return leg), else
 *  the global nearest. -> { s (cells along), seg, d (distance) }. */
export function project(route, x, y, from, near) {
  const { pi, pj, cum } = route, n = pi.length;
  let best = Infinity, bestS = cum[from] || 0, bestSeg = from, found = false;
  for (let k = from; k < n - 1; k++) {
    const ax = pi[k], ay = pj[k], dx = pi[k + 1] - ax, dy = pj[k + 1] - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
    if (d < best) { best = d; bestS = cum[k] + t * (cum[k + 1] - cum[k]); bestSeg = k; }
    if (d < near) found = true;
    else if (found && d > 2 * near) break;
  }
  return { s: bestS, seg: bestSeg, d: best };
}

/** Trip leg (MOTIS trip endpoint) -> route in grid cells with the stops
 *  projected onto it and a dwell at every stop, or null. For modelled stops
 *  platformCells maps the full directional stopId to the platform's [i, j]. */
export function buildRoute(leg, geo, platformCells) {
  const g = leg.legGeometry;
  const ll = decodePolyline(g.points, g.precision || 7);
  const n = ll.length;
  if (n < 2) return null;
  const pi = new Float64Array(n), pj = new Float64Array(n), cum = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    [pi[k], pj[k]] = toCell(geo, ll[k][0], ll[k][1]);
    if (k) cum[k] = cum[k - 1] + Math.hypot(pi[k] - pi[k - 1], pj[k] - pj[k - 1]);
  }
  const route = { pi, pj, cum, len: cum[n - 1], knots: [] };
  const stops = [leg.from, ...(leg.intermediateStops || []), leg.to];
  let seg = 0, lastS = 0;
  for (const st of stops) {
    const arr = Date.parse(st.arrival || st.departure), dep = Date.parse(st.departure || st.arrival);
    if (!Number.isFinite(arr) || !Number.isFinite(dep)) continue;
    const [x, y] = platformCells?.get(st.stopId) ?? toCell(geo, st.lat, st.lon);
    const p = project(route, x, y, seg, 40 * U);
    seg = p.seg;
    lastS = Math.max(lastS, p.s);
    route.knots.push({ s: lastS, arr, dep, name: st.name, stopId: st.stopId });
  }
  const K = route.knots;
  if (K.length < 2) return null;
  // Timetable minutes put arrival == departure; give each stop a short dwell
  // centred on its time, never eating more than a third of the gap either side.
  const orig = K.map((k) => [k.arr, k.dep]);
  K.forEach((k, q) => {
    if (k.dep - k.arr >= DWELL_MS) return;
    const mid = (k.arr + k.dep) / 2;
    let half = DWELL_MS / 2;
    if (q > 0) half = Math.min(half, (mid - orig[q - 1][1]) / 3);
    if (q < K.length - 1) half = Math.min(half, (orig[q + 1][0] - mid) / 3);
    half = Math.max(0, half);
    k.arr = Math.min(k.arr, mid - half);
    k.dep = Math.max(k.dep, mid + half);
  });
  route.t0 = K[0].dep - PRE_MS;
  route.t1 = K[K.length - 1].arr + POST_MS;
  return route;
}

// Fraction of a stop-to-stop hop covered after time fraction u: trapezoidal
// speed profile (accelerate, cruise, brake) so buses ease out of and into stops.
function ease(u, a) {
  if (a <= 0) return u;
  const v = 1 / (1 - a);
  if (u < a) return (v * u * u) / (2 * a);
  if (u > 1 - a) return 1 - (v * (1 - u) * (1 - u)) / (2 * a);
  return v * (u - a / 2);
}

/** Distance along the route at time t (ms), or null when the trip isn't running. */
export function distanceAt(route, t) {
  const K = route.knots;
  if (t < route.t0 || t > route.t1) return null;
  if (t <= K[0].dep) return { s: K[0].s, stop: 0 };
  for (let q = 0; q < K.length - 1; q++) {
    const a = K[q], b = K[q + 1];
    if (t <= a.dep) return { s: a.s, stop: q };
    if (t < b.arr) {
      const D = b.arr - a.dep;
      const u = (t - a.dep) / D;
      return { s: a.s + (b.s - a.s) * ease(u, Math.min(ACCEL_MS, 0.3 * D) / D), stop: -1, next: q + 1 };
    }
  }
  return { s: K[K.length - 1].s, stop: K.length - 1 };
}

/** Point at distance s along the route (cells). */
export function pointAt(route, s) {
  const { pi, pj, cum } = route, n = cum.length;
  if (s <= 0) return [pi[0], pj[0]];
  if (s >= cum[n - 1]) return [pi[n - 1], pj[n - 1]];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
  const t = (s - cum[lo]) / (cum[hi] - cum[lo] || 1);
  return [pi[lo] + t * (pi[hi] - pi[lo]), pj[lo] + t * (pj[hi] - pj[lo])];
}

/** Position (grid cells, offset to the right-hand lane) and heading (radians,
 *  0 = east, counter-clockwise seen from above) at distance s. */
export function pose(route, s) {
  const look = 4 * U; // tangent over +-4 m smooths the shape's corners
  const [ai, aj] = pointAt(route, s - look), [bi, bj] = pointAt(route, s + look);
  let ti = bi - ai, tj = bj - aj;
  const l = Math.hypot(ti, tj) || 1;
  ti /= l; tj /= l;
  const [i, j] = pointAt(route, s);
  const off = RIGHT_M * U;
  return { i: i + tj * off, j: j - ti * off, heading: Math.atan2(tj, ti) };
}

/** Timetables put different lines on the same road at the same minute; the
 *  bus behind (or, if level, the later trip id) queues a bus length back
 *  instead of driving through the one ahead. poses: Map id -> { tr, s, pose }. */
export function queue(poses) {
  const gap = 14 * U, lane = 3 * U;
  const list = [...poses.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, p]) => ({ id, ...p, raw: p.pose }));
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
      const A = list[x], B = list[y];
      if (Math.cos(A.raw.heading - B.raw.heading) < 0.7) continue; // opposite lanes pass freely
      const h = A.raw.heading, hx = Math.cos(h), hy = Math.sin(h);
      // Who leads comes from the timetable positions, the spacing from the current ones.
      const rawAlong = (B.raw.i - A.raw.i) * hx + (B.raw.j - A.raw.j) * hy;
      const [lead, foll] = rawAlong > 0 ? [B, A] : [A, B];
      const dx = lead.pose.i - foll.pose.i, dy = lead.pose.j - foll.pose.j;
      if (Math.abs(-dx * hy + dy * hx) > lane) continue;
      const along = dx * hx + dy * hy;
      if (along >= gap || along < -gap) continue;
      foll.s -= gap - along;
      foll.pose = pose(foll.tr.route, foll.s);
      moved = true;
    }
    if (!moved) break;
  }
  for (const p of list) poses.get(p.id).pose = p.pose;
}

/** "Friedberg (Hessen) Burg" -> "Friedberg Burg", "Wöllstadt-Nieder-Wöllstadt Bahnhof" -> "Nieder-Wöllstadt Bahnhof". */
export function shortDest(s) {
  return (s || "")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/(\S)straße\b/g, "$1str.")
    .replace(/\bStraße\b/g, "Str.")
    .replace(/^(Wöllstadt|Niddatal|Karben|Florstadt|Reichelsheim|Rosbach v\. ?d\. ?Höhe)-/, "")
    .replace(/\s+/g, " ")
    .trim();
}
