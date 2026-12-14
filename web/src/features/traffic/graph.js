// meta.ways graphs (docs/data-contract.md) as edge objects with cumulative
// lengths, an adjacency list, and sampling along a route that runs on from
// one edge into the next. All coordinates are fractional grid cells.

/** -> { edges, out, border, nodes } for meta.ways.roads or .walks. */
export function buildGraph(g, kind) {
  const nodes = g.nodes;
  const border = new Set(g.border);
  const out = nodes.map(() => []); // node -> [{ e, dir }] you can leave it by
  const edges = g.edges.map((raw, id) => {
    const [a, b] = raw;
    const flat = raw[raw.length - 1];
    const pts = new Float32Array(flat.length + 4);
    pts.set(nodes[a], 0);
    pts.set(flat, 2);
    pts.set(nodes[b], flat.length + 2);
    const k = pts.length / 2;
    const cum = new Float32Array(k);
    for (let q = 1; q < k; q++) cum[q] = cum[q - 1] + Math.hypot(pts[2 * q] - pts[2 * q - 2], pts[2 * q + 1] - pts[2 * q - 1]);
    const e = { id, a, b, cls: g.classes[raw[2]], pts, cum, len: cum[k - 1] || 1e-3 };
    if (kind === "roads") Object.assign(e, { kmh: raw[3], oneway: raw[4], width: raw[5] });
    else e.off = raw[3];
    return e;
  });
  for (const e of edges) {
    if (kind !== "roads" || e.oneway >= 0) out[e.a].push({ e, dir: 1 });
    if (kind !== "roads" || e.oneway <= 0) out[e.b].push({ e, dir: -1 });
  }
  return { edges, out, border, nodes };
}

/** Recompute an edge's cumulative lengths after its points moved. */
function remeasure(e) {
  const { pts, cum } = e;
  for (let q = 1; q < cum.length; q++) cum[q] = cum[q - 1] + Math.hypot(pts[2 * q] - pts[2 * q - 2], pts[2 * q + 1] - pts[2 * q - 1]);
  e.len = cum[cum.length - 1] || 1e-3;
}

/** Road segments by 32-cell bucket (bi * 4096 + bj) -> [{ e, q, ax, ay, dx, dy, l2 }]. */
export function segmentIndex(edges) {
  const idx = new Map();
  for (const e of edges) {
    const p = e.pts;
    for (let q = 0; q < p.length / 2 - 1; q++) {
      const s = { e, q, ax: p[2 * q], ay: p[2 * q + 1], dx: p[2 * q + 2] - p[2 * q], dy: p[2 * q + 3] - p[2 * q + 1] };
      s.l2 = s.dx * s.dx + s.dy * s.dy;
      const x0 = Math.min(s.ax, s.ax + s.dx), x1 = Math.max(s.ax, s.ax + s.dx);
      const y0 = Math.min(s.ay, s.ay + s.dy), y1 = Math.max(s.ay, s.ay + s.dy);
      for (let bi = Math.floor(x0 / 32); bi <= Math.floor(x1 / 32); bi++) {
        for (let bj = Math.floor(y0 / 32); bj <= Math.floor(y1 / 32); bj++) {
          const k = bi * 4096 + bj, l = idx.get(k);
          if (l) l.push(s); else idx.set(k, [s]);
        }
      }
    }
  }
  return idx;
}

/** Road segment nearest (x, y) for which (d, s) => d < limit(s) -> { s, d, u, lat }
 *  (u along the segment 0..1, lat > 0 right of a -> b), or null. reach: search radius. */
export function nearestSegment(idx, x, y, reach, limit) {
  let best = null, bd = Infinity, bu = 0;
  for (let bi = Math.floor((x - reach) / 32); bi <= Math.floor((x + reach) / 32); bi++) {
    for (let bj = Math.floor((y - reach) / 32); bj <= Math.floor((y + reach) / 32); bj++) {
      const l = idx.get(bi * 4096 + bj);
      if (l) for (const s of l) {
        const u = s.l2 ? Math.max(0, Math.min(1, ((x - s.ax) * s.dx + (y - s.ay) * s.dy) / s.l2)) : 0;
        const d = Math.hypot(s.ax + u * s.dx - x, s.ay + u * s.dy - y);
        if (d < bd && d < limit(d, s)) { bd = d; best = s; bu = u; }
      }
    }
  }
  if (!best) return null;
  const sl = Math.sqrt(best.l2) || 1;
  return { s: best, d: bd, u: bu, lat: ((x - best.ax) * best.dy - (y - best.ay) * best.dx) / sl };
}

/**
 * Footpaths (off 0) that OSM draws on a carriageway: parallel to a road
 * (within 30°) and within its half width (+ 0.3 m, a walker's sway) for
 * most of their length. Their points on the carriageway move out to that
 * road's sidewalk line (width / 2 + 0.8 m), on the side the path is on.
 * Crossings (steep to the road) are left alone. Mutates walks' edge points;
 * u = cells per metre. -> { edges, metres } moved.
 */
export function walksOffRoads(walks, roads, u) {
  const idx = segmentIndex(roads.edges);
  const COS30 = Math.cos(Math.PI / 6), SWAY = 0.3 * u, reach = 12 * u;
  const onRoad = (x, y, tx, ty) => nearestSegment(idx, x, y, reach, (d, s) => {
    if (d >= (s.e.width / 2) * u + SWAY) return 0;
    return Math.abs(s.dx * tx + s.dy * ty) / (Math.sqrt(s.l2) || 1) > COS30 ? Infinity : 0;
  });
  let edges = 0, metres = 0;
  for (const e of walks.edges) {
    if (e.off > 0.01) continue;
    const p = e.pts, k = p.length / 2;
    // Share of the length on a carriageway, sampled every cell.
    let on = 0, side = 0;
    for (let q = 0; q < k - 1; q++) {
      const dx = p[2 * q + 2] - p[2 * q], dy = p[2 * q + 3] - p[2 * q + 1], sl = Math.hypot(dx, dy);
      if (sl < 1e-6) continue;
      const n = Math.ceil(sl);
      for (let t = 0; t < n; t++) {
        const f = (t + 0.5) / n, hit = onRoad(p[2 * q] + dx * f, p[2 * q + 1] + dy * f, dx / sl, dy / sl);
        if (hit) { on += sl / n; side += hit.lat * Math.sign(hit.s.dx * dx + hit.s.dy * dy) * (sl / n); }
      }
    }
    if (on < 0.5 * e.len) continue;
    // Move each point on the carriageway to the sidewalk line on that side
    // (side: > 0 right of the path's own direction).
    const sgn = side >= 0 ? 1 : -1;
    for (let q = 0; q < k; q++) {
      const a = Math.max(0, q - 1), b = Math.min(k - 1, q + 1);
      let tx = p[2 * b] - p[2 * a], ty = p[2 * b + 1] - p[2 * a + 1];
      const tl = Math.hypot(tx, ty) || 1;
      tx /= tl; ty /= tl;
      const hit = onRoad(p[2 * q], p[2 * q + 1], tx, ty);
      if (!hit) continue;
      const { s } = hit, sl = Math.sqrt(s.l2) || 1, nx = s.dy / sl, ny = -s.dx / sl; // right of a -> b
      const fx = s.ax + hit.u * s.dx, fy = s.ay + hit.u * s.dy;
      const d = (s.e.width / 2 + 0.8) * u * sgn * Math.sign(s.dx * tx + s.dy * ty);
      p[2 * q] = fx + nx * d;
      p[2 * q + 1] = fy + ny * d;
    }
    remeasure(e);
    edges++;
    metres += e.len / u;
  }
  return { edges, metres };
}

/** End node of an edge traversed in dir. */
export const endNode = (e, dir) => (dir > 0 ? e.b : e.a);
export const startNode = (e, dir) => (dir > 0 ? e.a : e.b);

/** Point at distance s from the start of e in travel direction dir -> out[0..1]. */
export function pointOn(e, dir, s, out) {
  if (dir < 0) s = e.len - s;
  const { pts, cum } = e;
  const k = cum.length;
  if (s <= 0) { out[0] = pts[0]; out[1] = pts[1]; return out; }
  if (s >= e.len) { out[0] = pts[2 * k - 2]; out[1] = pts[2 * k - 1]; return out; }
  let q = 1;
  while (q < k - 1 && cum[q] < s) q++;
  const t = (s - cum[q - 1]) / (cum[q] - cum[q - 1] || 1);
  out[0] = pts[2 * q - 2] + (pts[2 * q] - pts[2 * q - 2]) * t;
  out[1] = pts[2 * q - 1] + (pts[2 * q + 1] - pts[2 * q - 1]) * t;
  return out;
}

/** Point d cells ahead (or behind, d < 0) of an agent { e, dir, s, next, prev },
 *  running on into its next / previous edge; clamped at route ends. */
export function sampleRoute(a, d, out) {
  let s = a.s + d;
  if (s > a.e.len && a.next) return pointOn(a.next.e, a.next.dir, Math.min(s - a.e.len, a.next.e.len), out);
  if (s < 0 && a.prev) return pointOn(a.prev.e, a.prev.dir, Math.max(0, a.prev.e.len + s), out);
  return pointOn(a.e, a.dir, Math.min(Math.max(s, 0), a.e.len), out);
}

/** Unit direction of e at its start (atStart) or end, in travel direction dir. */
export function tangent(e, dir, atStart, out) {
  const { pts } = e;
  const k = pts.length / 2;
  // First / last segment in travel direction.
  const fromStart = (dir > 0) === atStart;
  const [p, q] = fromStart ? [0, 1] : [k - 2, k - 1];
  let dx = pts[2 * q] - pts[2 * p], dy = pts[2 * q + 1] - pts[2 * p + 1];
  if (dir < 0) { dx = -dx; dy = -dy; }
  const l = Math.hypot(dx, dy) || 1;
  out[0] = dx / l; out[1] = dy / l;
  return out;
}

/** Weighted random pick: items with weight(item) >= 0. */
export function pickWeighted(items, weight, rnd = Math.random) {
  let total = 0;
  for (const it of items) total += weight(it);
  if (!(total > 0)) return items.length ? items[Math.floor(rnd() * items.length)] : null;
  let r = rnd() * total;
  for (const it of items) { r -= weight(it); if (r <= 0) return it; }
  return items[items.length - 1];
}
