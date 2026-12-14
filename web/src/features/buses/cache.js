// Bus answers (Transitous, through our Worker over http(s)) kept in memory
// and localStorage, so reloads and clock jumps back to a time already seen
// don't hit the server again. The village buses have no realtime data, so a
// timetable answer only goes out of date if the timetable itself changes.
const PREFIX = "ow-bus:";
const MAX_AGE_MS = 24 * 3600e3; // nothing stored lives longer than this
const mem = new Map(); // key -> { t, v }

function read(key) {
  let e = mem.get(key);
  if (e) return e;
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw) mem.set(key, (e = JSON.parse(raw)));
  } catch { /* no storage (privacy mode) or a corrupt entry */ }
  return e || null;
}

function write(key, e) {
  mem.set(key, e);
  const raw = JSON.stringify(e);
  for (let attempt = 0; attempt < 2; attempt++) {
    try { localStorage.setItem(PREFIX + key, raw); return; }
    catch { prune(true); } // full: drop the older half and try once more
  }
}

/** Remove expired entries; with `half`, also the oldest half of the rest. */
function prune(half = false) {
  try {
    const entries = [];
    for (let q = 0; q < localStorage.length; q++) {
      const k = localStorage.key(q);
      if (!k?.startsWith(PREFIX)) continue;
      let t = 0;
      try { t = JSON.parse(localStorage.getItem(k)).t || 0; } catch { /* corrupt: t 0 drops it */ }
      entries.push([k, t]);
    }
    const now = Date.now();
    entries.sort((a, b) => a[1] - b[1]);
    const cut = half ? Math.ceil(entries.length / 2) : 0;
    entries.forEach(([k, t], q) => { if (q < cut || now - t > MAX_AGE_MS) localStorage.removeItem(k); });
  } catch { /* no storage */ }
}
prune();

/** Value for `key`: from the cache while younger than `ttlMs`, else from
 *  `load()` -> { v, stale } (stored unless the server said stale: its
 *  stored copy from a Transitous outage). If loading fails and an older copy
 *  exists, that copy is returned with stale: true; otherwise the error is
 *  thrown. Returns { v, stale }. */
export async function cached(key, ttlMs, load) {
  const e = read(key);
  if (e && Date.now() - e.t < ttlMs) return { v: e.v, stale: false };
  try {
    const { v, stale } = await load();
    if (!stale) write(key, { t: Date.now(), v });
    return { v, stale };
  } catch (err) {
    if (e && err?.name !== "AbortError") return { v: e.v, stale: true };
    throw err;
  }
}
