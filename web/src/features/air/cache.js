// Aircraft metadata (route by callsign, type and registration by hex, photo)
// kept a day in memory and localStorage (core/cache.js). Positions are never
// stored. An "unknown" answer is stored too, so a callsign without a route
// isn't asked again.
import { createCache } from "../../core/cache.js";

const store = createCache("ow-air:", 24 * 3600e3);
const pending = new Map(); // key -> promise, so one request serves every caller

/** Stored value for key while fresh, else null (no request). */
export const peek = (key) => store.get(key)?.v ?? null;

/** Store a value (debug injection). */
export const put = (key, v) => store.set(key, v);

/** Value for key: stored (under a day old), else from load(), then stored.
 *  A failed load is not stored and rejects. */
export function cached(key, load) {
  const v = peek(key);
  if (v) return Promise.resolve(v);
  if (!pending.has(key)) {
    pending.set(key, load().then((v) => { put(key, v); return v; }).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}
