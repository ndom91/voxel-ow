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
