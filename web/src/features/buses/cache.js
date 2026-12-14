// Bus answers (Transitous, through our Worker over http(s)) kept in memory
// and localStorage (core/cache.js), so reloads and clock jumps back to a time
// already seen don't hit the server again. The village buses have no realtime
// data, so a timetable answer only goes out of date if the timetable itself
// changes.
import { createCache } from "../../core/cache.js";

const store = createCache("ow-bus:", 24 * 3600e3); // nothing stored lives longer

/** Value for `key`: from the cache while younger than `ttlMs`, else from
 *  `load()` -> { v, stale } (stored unless the server said stale: its
 *  stored copy from a Transitous outage). If loading fails and an older copy
 *  exists, that copy is returned with stale: true; otherwise the error is
 *  thrown. Returns { v, stale }. */
export async function cached(key, ttlMs, load) {
  const e = store.get(key);
  if (e && Date.now() - e.t < ttlMs) return { v: e.v, stale: false };
  try {
    const { v, stale } = await load();
    if (!stale) store.set(key, v);
    return { v, stale };
  } catch (err) {
    if (e && err?.name !== "AbortError") return { v: e.v, stale: true };
    throw err;
  }
}
