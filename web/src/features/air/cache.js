// Aircraft metadata (route by callsign, type and registration by hex, photo)
// kept in memory and localStorage for a day, like the bus cache
// (features/buses/cache.js). Positions are never stored. An "unknown"
// answer is stored too, so a callsign without a route isn't asked again.
const PREFIX = "ow-air:";
const TTL_MS = 24 * 3600e3;
const mem = new Map(); // key -> { t, v }
const pending = new Map(); // key -> promise, so one request serves every caller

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
  try { localStorage.setItem(PREFIX + key, JSON.stringify(e)); }
  catch { prune(true); }
}

/** Remove expired entries; with `half`, also the oldest half of the rest. */
function prune(half = false) {
  try {
    const entries = [];
    for (let q = 0; q < localStorage.length; q++) {
      const k = localStorage.key(q);
      if (!k?.startsWith(PREFIX)) continue;
      let t = 0;
      try { t = JSON.parse(localStorage.getItem(k)).t || 0; } catch { /* corrupt: dropped */ }
      entries.push([k, t]);
    }
    entries.sort((a, b) => a[1] - b[1]);
    const cut = half ? Math.ceil(entries.length / 2) : 0, now = Date.now();
    entries.forEach(([k, t], q) => { if (q < cut || now - t > TTL_MS) localStorage.removeItem(k); });
  } catch { /* no storage */ }
}
prune();

/** Stored value for key while fresh, else null (no request). */
export function peek(key) {
  const e = read(key);
  return e && Date.now() - e.t < TTL_MS ? e.v : null;
}

/** Store a value (debug injection). */
export const put = (key, v) => write(key, { t: Date.now(), v });

/** Value for key: stored (under a day old), else from load(), then stored.
 *  A failed load is not stored and rejects. */
export function cached(key, load) {
  const v = peek(key);
  if (v) return Promise.resolve(v);
  if (!pending.has(key)) {
    pending.set(key, load().then((v) => { write(key, { t: Date.now(), v }); return v; }).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}
