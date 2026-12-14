// A small memory + localStorage cache, shared by the bus and plane features.
// Entries are stored as JSON `{ t, v }` under `prefix + key` (t = when it was
// stored, ms). Nothing older than `maxAgeMs` is returned: freshness is checked
// on read, and the full localStorage sweep (expired and corrupt entries) runs
// once the viewer is idle after its first frame (`sweepCaches`), not at import.
const caches = [];

/** -> { get(key) -> { t, v } | null, set(key, v) }. */
export function createCache(prefix, maxAgeMs) {
  const mem = new Map(); // key -> { t, v }
  const fresh = (e) => typeof e?.t === "number" && Date.now() - e.t < maxAgeMs;

  function get(key) {
    let e = mem.get(key);
    if (!e) {
      try {
        const raw = localStorage.getItem(prefix + key);
        if (raw) e = JSON.parse(raw);
      } catch { /* no storage (privacy mode) or corrupt JSON: dropped below */ }
    }
    if (fresh(e)) { mem.set(key, e); return e; }
    mem.delete(key);
    try { localStorage.removeItem(prefix + key); } catch { /* no storage */ }
    return null;
  }

  function set(key, v) {
    const e = { t: Date.now(), v };
    mem.set(key, e);
    const raw = JSON.stringify(e);
    for (let attempt = 0; attempt < 2; attempt++) {
      try { localStorage.setItem(prefix + key, raw); return; }
      catch { if (!attempt) sweep(true); } // full: drop the older half, try once more
    }
  }

  /** Remove expired and corrupt entries; with `half`, also the oldest half of the rest. */
  function sweep(half = false) {
    try {
      const drop = [], live = []; // keys; [key, t]
      for (let q = 0; q < localStorage.length; q++) {
        const k = localStorage.key(q);
        if (!k?.startsWith(prefix)) continue;
        let e = null;
        try { e = JSON.parse(localStorage.getItem(k)); } catch { /* corrupt */ }
        if (fresh(e)) live.push([k, e.t]);
        else drop.push(k);
      }
      if (half) {
        live.sort((a, b) => a[1] - b[1]);
        for (const [k] of live.slice(0, Math.ceil(live.length / 2))) drop.push(k);
      }
      for (const k of drop) localStorage.removeItem(k); // after the scan: removing shifts the indices
    } catch { /* no storage */ }
  }

  caches.push(sweep);
  return { get, set };
}

/** Sweep every cache's localStorage entries once the page is idle (call
 *  after the first frame). */
export function sweepCaches() {
  const run = () => { for (const sweep of caches) sweep(); };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 10e3 });
  else setTimeout(run, 2000);
}
