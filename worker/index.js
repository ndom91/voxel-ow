// The site's only Worker code: a small proxy for the planes overhead
// (web/src/features/air/) and the village buses (web/src/features/buses/).
// wrangler.jsonc routes just /api/* here (assets.run_worker_first);
// everything else stays a static-asset request.
//
//   GET /api/air/positions          aircraft around the village (adsb.lol, ODbL),
//                                   trimmed; fixed centre and radius
//   GET /api/air/callsign/:cs       route and airline (adsbdb)
//   GET /api/air/aircraft/:hex      type, registration, operator (adsbdb)
//   GET /api/air/photo/:hex         one photo with photographer and page (airport-data.com)
//   GET /api/bus/stoptimes?stop=&time=   departures at a village stop (Transitous)
//   GET /api/bus/trip?id=           one trip's stops and route shape (Transitous)
//   GET /api/bus/rmv?stop=         live board and notices for one station (RMV)
//
// No client parameters reach an upstream URL except a strictly validated
// callsign, hex, stop id, time or trip id, so this is no open proxy. Nothing
// about the visitor (IP, headers, cookies) is passed on. Answers are kept in
// the edge cache (Cache API, per data centre): positions for up to 60 s, bus
// stoptimes for 60 s, RMV boards for up to 30 s, the rest for a day.
//
// AirFeed coordinates all data centres. Only a request can start a refresh.
// One attempt per 4 min (2 min with ADSBLOL_KEY), including failures, gives
// at most 360 (720) calls/day. The independent daily budget also accounts
// for calls before a deploy. Shared outbound IPs can still hit a 429.

import { rmvBoard, rmvStop } from "./rmv.js";

const CENTRE = { lat: 50.297, lon: 8.752 };
const RADIUS_NM = 16; // ~30 km: the scheduler wants tracks that will pass within ~3 km
const UA = "voxel-woellstadt.de/1.0 (+https://voxel-woellstadt.de/)";
const TTL = { positions: 60, positionsStale: 600, meta: 86400, miss: 6 * 3600, stoptimes: 60 };

const json = (body, status = 200, maxAge = 0, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  },
});

function upstream(url, headers = {}, init = {}) {
  return fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, ...init });
}

// ---- positions: adsb.lol v2 "point", trimmed to what the viewer reads.
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
function trimAircraft(a) {
  const alt = a.alt_baro === "ground" ? 0 : num(a.alt_baro) ?? num(a.alt_geom);
  return {
    hex: String(a.hex || "").toLowerCase().replace(/^~/, ""),
    flight: typeof a.flight === "string" ? a.flight.trim() : null,
    reg: typeof a.r === "string" ? a.r : null,
    type: typeof a.t === "string" ? a.t : null,
    alt, // ft
    gs: num(a.gs), // kt
    track: num(a.track) ?? num(a.true_heading),
    lat: num(a.lat),
    lon: num(a.lon),
    age: num(a.seen_pos) ?? num(a.seen),
  };
}
async function positions(env) {
  const headers = env.ADSBLOL_KEY ? { "x-api-key": env.ADSBLOL_KEY } : {};
  const r = await upstream(`https://api.adsb.lol/v2/point/${CENTRE.lat}/${CENTRE.lon}/${RADIUS_NM}`, headers, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) {
    const after = r.headers.get("Retry-After");
    const seconds = Number.isFinite(Number(after)) ? Number(after) : Math.ceil((Date.parse(after) - Date.now()) / 1000);
    throw Object.assign(new Error(`adsb.lol ${r.status}`), { status: r.status, retryAfter: seconds || 0 });
  }
  const d = await r.json();
  const list = d?.ac ?? d?.aircraft;
  if (!Array.isArray(list)) throw new SyntaxError("Invalid positions response");
  const ac = list
    .map(trimAircraft)
    .filter((a) => /^[0-9a-f]{6}$/.test(a.hex) && a.lat != null && a.lon != null && a.track != null && a.alt != null && a.alt > 0 && (a.age ?? 0) < 60);
  return { now: typeof d.now === "number" ? (d.now > 1e12 ? d.now : d.now * 1000) : Date.now(), ac };
}

// ---- adsbdb: route by callsign, aircraft by hex. A 404 there is an answer
// ("unknown"), kept for a while so the viewer shows "Route unknown".
const pick = (o, keys) => (o ? Object.fromEntries(keys.map((k) => [k, o[k] ?? null])) : null);
const airport = (a) => pick(a, ["iata_code", "icao_code", "municipality", "name", "country_iso_name"]);
async function adsbdb(path, shape) {
  const r = await upstream(`https://api.adsbdb.com/v0/${path}`);
  if (r.status === 404) return { known: false };
  if (!r.ok) throw new Error(`adsbdb ${r.status}`);
  const d = await r.json();
  return { known: true, ...shape(d.response || {}) };
}
const callsign = (cs) => adsbdb(`callsign/${cs}`, ({ flightroute: f }) => ({
  callsign: f?.callsign ?? cs,
  iata: f?.callsign_iata ?? null,
  icao: f?.callsign_icao ?? null,
  airline: pick(f?.airline, ["name", "icao", "iata", "country_iso"]),
  origin: airport(f?.origin),
  destination: airport(f?.destination),
}));
const aircraft = (hex) => adsbdb(`aircraft/${hex}`, ({ aircraft: a }) => ({
  ...pick(a, ["type", "icao_type", "manufacturer", "registration", "registered_owner", "registered_owner_operator_flag_code"]),
  photo: a?.url_photo || null,
  photoThumb: a?.url_photo_thumbnail || null,
}));

// ---- photo: airport-data.com's public thumbnail API (photographer and page
// link included). The full-size picture sits at a fixed address next to
// the thumbnail (the same one adsbdb's url_photo uses).
async function photo(hex) {
  // airport-data answers even for unknown hexes (with some other photo), so
  // only aircraft adsbdb knows get one.
  if (!(await aircraft(hex)).known) return { known: false };
  const r = await upstream(`https://airport-data.com/api/ac_thumb.json?m=${hex.toUpperCase()}&n=1`);
  if (!r.ok) throw new Error(`airport-data ${r.status}`);
  const d = await r.json();
  const p = d?.status === 200 && d.data?.[0];
  if (!p || !/^https:\/\/(image\.)?airport-data\.com\//.test(p.image || "")) return { known: false };
  const id = /\/aircraft\/photo\/(\d+)/.exec(p.link || "")?.[1];
  return {
    known: true,
    thumb: p.image,
    src: id ? `https://image.airport-data.com/aircraft/${id}.jpg` : p.image,
    link: /^https:\/\/airport-data\.com\//.test(p.link || "") ? p.link : "https://airport-data.com/",
    photographer: typeof p.photographer === "string" ? p.photographer.slice(0, 80) : null,
  };
}

// ---- edge cache around a loader. The cache key is the request path (GET,
// no query; or `path`, a canonical form built from validated parameters),
// so only our own routes are ever stored. Answers marked stale are kept for
// at most a minute.
async function withCache(req, ctx, ttl, load, { missTtl = ttl, path = null } = {}) {
  const cache = globalThis.caches?.default;
  const url = new URL(req.url);
  const key = new Request(url.origin + (path || url.pathname), { method: "GET" });
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  try {
    const body = await load();
    let maxAge = ttl;
    if (body.known === false) maxAge = missTtl;
    else if (body.stale) maxAge = Math.min(ttl, 60);
    const res = json(body, 200, maxAge);
    if (cache) ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  } catch (e) {
    return json({ error: "upstream", detail: String(e?.message || e).slice(0, 80) }, 502);
  }
}

// ---- the global positions feed (Durable Object, see the top)
const DAY_MS = 86400e3;
const BURST = 120; // only relevant for a reduced AIR_BUDGET
const STALE_MS = TTL.positionsStale * 1000;
const airExpiry = (snapshot) => Math.min(snapshot.now, snapshot.fetchedAt) + STALE_MS;

export class AirFeed {
  constructor(state, env) {
    this.state = state;
    this.kv = state.storage.kv; // synchronous KV on the existing SQLite-backed object
    this.env = env;
    this.interval = (env.ADSBLOL_KEY ? 2 : 4) * 60000;
    this.budget = Number(env.AIR_BUDGET) || (env.ADSBLOL_KEY ? 950 : 450);
    this.last = this.kv.get("snapshot");
    this.inflight = null;
    this.lastHold = null;
  }
  usage(now) {
    // Read the previous deployment's {day, n} too. Only the count resets
    // at UTC midnight, never the spacing between attempts or Retry-After.
    const u = this.kv.get("used") || {};
    const day = Math.floor(now / DAY_MS);
    return u.day === day ? u : { ...u, day, n: 0 };
  }
  holdReason(now, u) {
    if (now < u.nextAt) return "cooldown";
    if (u.n >= this.budget) return "budget_exhausted";
    const burst = Math.min(BURST, this.budget), dayPart = (now - u.day * DAY_MS) / DAY_MS;
    return u.n >= burst + (this.budget - burst) * dayPart ? "budget_paced" : null;
  }
  usable(now) {
    return this.last != null && now < airExpiry(this.last);
  }
  logContext(now, used) {
    return {
      upstream: "adsb.lol", budgetLeft: Math.max(0, this.budget - used),
      lastSuccessAgeSeconds: this.last ? Math.floor((now - this.last.fetchedAt) / 1000) : null,
      feedCacheUsable: this.usable(now),
    };
  }
  async refresh(u) {
    let snapshot;
    try {
      snapshot = { ...(await positions(this.env)), fetchedAt: Date.now() };
      if (airExpiry(snapshot) <= snapshot.fetchedAt) throw new RangeError("Expired positions");
    } catch (e) {
      const now = Date.now(), status = num(e?.status);
      const failures = Math.min(6, (u.failures || 0) + 1);
      const backoff = Math.min(3600, this.interval / 1000 * 2 ** (failures - 1));
      const retryAfterSeconds = Math.max(backoff, e?.retryAfter || 0);
      this.kv.put("used", { ...u, failures, nextAt: now + retryAfterSeconds * 1000 });
      // Only log allowlisted fields. Fetch errors and response bodies may contain secrets.
      const reason = status ? "http" : e?.name === "TimeoutError" ? "timeout"
        : e instanceof SyntaxError ? "invalid_json" : e instanceof RangeError ? "expired" : "network";
      console.warn({ event: "air.upstream_error", reason, status, retryAfterSeconds, ...this.logContext(now, u.n) });
      return;
    }
    this.kv.put("snapshot", snapshot);
    this.last = snapshot;
    if (u.failures) {
      this.kv.put("used", { ...u, failures: 0 });
      console.info({ event: "air.recovered", ...this.logContext(Date.now(), u.n) });
    }
  }
  async fetch() {
    let now = Date.now(), u = this.usage(now);
    if (!this.inflight) {
      const hold = this.holdReason(now, u);
      if (hold && hold !== "cooldown" && hold !== this.lastHold) {
        console.info({ event: "air." + hold, ...this.logContext(now, u.n) });
      }
      this.lastHold = hold;
      if (!hold) {
        // No await before reserving. Eviction or an interrupted fetch still
        // spends this slot; simultaneous misses share exactly one promise.
        u = { ...u, n: u.n + 1, nextAt: now + this.interval };
        this.kv.put("used", u);
        this.inflight = this.refresh(u).finally(() => { this.inflight = null; });
        if (this.usable(now)) this.state.waitUntil(this.inflight);
      }
    }
    if (!this.usable(now) && this.inflight) {
      await this.inflight;
      now = Date.now();
      u = this.usage(now);
    }
    const budgetLeft = Math.max(0, this.budget - u.n);
    if (!this.usable(now)) return json({ error: "upstream", budgetLeft }, 502);
    const stale = Boolean(this.inflight || u.failures || now >= u.nextAt || now - this.last.fetchedAt >= this.interval);
    // Let the edge cache a fallback during backoff, but never while we
    // are replacing it. The next poll should see the completed refresh.
    return json({ ...this.last, stale, budgetLeft, refreshAt: this.inflight ? now : u.nextAt });
  }
}

// The browser polls every 30 s. Cache only at the edge, never past the
// next refresh or the original snapshot's expiry. A stale response must
// not hide the background result from the next poll.
async function airPositions(req, env, ctx) {
  const cache = globalThis.caches?.default;
  const key = new Request(new URL("/api/air/positions", req.url));
  const fallback = new Request(key.url + "?stale");
  const hit = await cache?.match(key);
  if (hit) {
    const body = await hit.json();
    if (Date.now() < Math.min(body.refreshAt, airExpiry(body))) return json(body);
  }
  try {
    const r = await env.AIR.getByName("feed").fetch("https://air.internal/positions");
    if (!r.ok) throw new Error("feed unavailable");
    const body = await r.json();
    const now = Date.now();
    const remaining = Math.floor((airExpiry(body) - now) / 1000);
    const ttl = Math.min(TTL.positions, remaining, Math.floor((body.refreshAt - now) / 1000));
    if (cache && ttl > 0) {
      ctx.waitUntil(cache.put(key, json(body, 200, ttl)));
      ctx.waitUntil(cache.put(fallback, json(body, 200, remaining)));
    }
    return json(body);
  } catch {
    const old = await cache?.match(fallback);
    if (old) {
      const body = await old.json();
      if (Date.now() < airExpiry(body)) return json({ ...body, stale: true });
    }
    return json({ error: "upstream", detail: "feed 502" }, 502);
  }
}

// ---- buses: Transitous (MOTIS) stoptimes and trips for the village stops,
// trimmed to what the viewer reads (buses/index.js toTimes, compactLeg), in
// Transitous's own shape, so the viewer reads both sources alike.
// One Durable Object (BusFeed, binding BUS) is the only caller of
// Transitous: one upstream call per request at a time (others asking the
// same wait for it), answers kept in its storage: stoptimes fresh for 10 min
// (6 h for a window that started over an hour ago), trips for a day. On a
// Transitous error or timeout the last stored answer (up to 48 h old) is
// served with stale: true, else a 502; after such an error (not a 4xx) no
// upstream calls for 30 s. At most 1,000 upstream calls an hour in all, so
// the half-year time range can't be used to flood Transitous.
// BUS_UPSTREAM (a var) replaces the Transitous base URL, for tests.
const BUS_API = "https://api.transitous.org/api/v1/";
// The village stops, both platforms (the viewer asks for :1:1, which lists both).
const BUS_STOPS = new Set(["26052", "26053", "26054"].flatMap((s) => [`de-DELFI_de:06440:${s}:1:1`, `de-DELFI_de:06440:${s}:2:2`]));
const BUS_BUCKET_MS = 10 * 60e3; // the viewer rounds its window start down to this
const BUS_PAST_MS = DAY_MS; // stoptimes windows from a day ago...
const BUS_AHEAD_MS = 180 * DAY_MS; // ...to half a year ahead (the clock's "next home game" may be months off)
const BUS_KEEP_MS = 2 * DAY_MS; // stored answers older than this are dropped
const BUS_HOURLY = 1000;
const BUS_TIMEOUT_MS = 10e3;
const BUS_BACKOFF_MS = 30e3; // after a Transitous outage error, no upstream calls for this long
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:00(\.000)?)?Z$/;
const TRIP_ID = /^[\w.:-]{8,120}$/; // e.g. 20261214_07:15_de-DELFI_3492254316

function trimStoptimes(d) {
  return {
    stopTimes: (d.stopTimes || []).map((x) => ({
      tripId: x.tripId,
      headsign: x.headsign,
      tripTo: { name: x.tripTo?.name },
      routeShortName: x.routeShortName,
      displayName: x.displayName,
      cancelled: x.cancelled,
      tripCancelled: x.tripCancelled,
      place: { stopId: x.place?.stopId, arrival: x.place?.arrival, departure: x.place?.departure },
    })),
  };
}
function trimTrip(d) {
  const leg = (d.legs || []).find((l) => l.legGeometry?.points) || d.legs?.[0];
  const stop = (s) => s && { name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon, arrival: s.arrival, departure: s.departure };
  return {
    legs: leg ? [{
      legGeometry: { points: leg.legGeometry?.points, precision: leg.legGeometry?.precision },
      routeShortName: leg.routeShortName,
      headsign: leg.headsign,
      from: stop(leg.from),
      to: stop(leg.to),
      intermediateStops: (leg.intermediateStops || []).map(stop),
    }] : [],
  };
}

// A bus request -> { key (canonical, also the edge cache path), upstream
// (path under the Transitous API), trim, fresh (ms), edge (s) }, or null
// when invalid. Only the validated stop, time or trip id reach Transitous.
function busQuery(url, now) {
  const p = url.searchParams;
  if (url.pathname === "/api/bus/stoptimes") {
    const stop = p.get("stop"), time = p.get("time") || "";
    const ms = ISO_TIME.test(time) ? Date.parse(time) : NaN;
    if (!BUS_STOPS.has(stop) || !Number.isFinite(ms) || ms % BUS_BUCKET_MS || ms < now - BUS_PAST_MS || ms > now + BUS_AHEAD_MS) return null;
    const iso = new Date(ms).toISOString(), id = encodeURIComponent(stop);
    return {
      key: `stoptimes?stop=${id}&time=${iso}`,
      upstream: `stoptimes?stopId=${id}&time=${iso}&n=24&window=10800`, // what the viewer asked for directly: 24 departures, 3 h
      trim: trimStoptimes,
      fresh: ms < now - 3600e3 ? 6 * 3600e3 : 10 * 60e3,
      edge: TTL.stoptimes,
    };
  }
  if (url.pathname === "/api/bus/trip") {
    const id = p.get("id") || "";
    if (!TRIP_ID.test(id)) return null;
    const enc = encodeURIComponent(id);
    return { key: `trip?id=${enc}`, upstream: `trip?tripId=${enc}`, trim: trimTrip, fresh: DAY_MS, edge: TTL.meta };
  }
  return null;
}

async function busUpstream(q, env) {
  const r = await upstream((env.BUS_UPSTREAM || BUS_API) + q.upstream, {}, { signal: AbortSignal.timeout(BUS_TIMEOUT_MS) });
  if (!r.ok) throw Object.assign(new Error(`transitous ${r.status}`), { status: r.status, retryAfter: Number(r.headers.get("Retry-After")) || 0 });
  return q.trim(await r.json());
}

const busAnswer = (e, stale) => json({ ...e.v, fetchedAt: e.t, stale });
export class BusFeed {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    this.userAgent = UA;
    this.inflight = new Map(); // key -> Promise<{ t, v } | null>
    this.hour = 0; // epoch hour of `calls`
    this.calls = 0; // upstream calls this hour
    this.purgedAt = 0;
    this.downUntil = 0; // after a 5xx, timeout or network error
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/bus/rmv") {
      const stop = rmvStop(url);
      if (!stop || !this.env.RMV_ACCESS_ID) return json({}, 400);
      const board = await rmvBoard(this, stop);
      return board ? json(board) : json({}, 503);
    }
    const q = busQuery(url, Date.now());
    if (!q) return json({ error: "bad request" }, 400);
    const e = await this.storage.get(q.key); // { t, v }
    if (e && Date.now() - e.t < q.fresh) return busAnswer(e, false);
    let p = this.inflight.get(q.key);
    if (!p) this.inflight.set(q.key, (p = this.load(q).finally(() => this.inflight.delete(q.key))));
    const got = await p;
    if (got) return busAnswer(got, false);
    if (e && Date.now() - e.t < BUS_KEEP_MS) return busAnswer(e, true);
    return json({ error: "upstream" }, 502);
  }
  // One upstream call -> the stored entry, or null (failed, backing off
  // after an outage error, or over the hourly cap).
  async load(q) {
    const hour = Math.floor(Date.now() / 3600e3);
    if (hour !== this.hour) { this.hour = hour; this.calls = 0; }
    if (this.calls >= BUS_HOURLY || Date.now() < this.downUntil) return null;
    this.calls++;
    let e;
    try {
      e = { t: Date.now(), v: await busUpstream(q, this.env) };
    } catch (err) {
      // A 429 throttles every key (for its Retry-After, at least the backoff); any
      // other 4xx is about this request (an unknown trip id); the rest means
      // Transitous is down.
      if (err.status === 429) this.downUntil = Date.now() + Math.max(BUS_BACKOFF_MS, err.retryAfter * 1000);
      else if (!(err.status < 500)) this.downUntil = Date.now() + BUS_BACKOFF_MS;
      console.warn("bus:", q.key, String(err?.message || err));
      return null;
    }
    // A storage failure loses the copy for later, not this answer, and isn't an outage.
    try {
      await this.storage.put(q.key, e);
      await this.purge(e.t);
    } catch (err) {
      console.warn("bus storage:", q.key, String(err?.message || err));
    }
    return e;
  }
  // Drop answers older than 48 h; on a write, at most once an hour.
  async purge(now) {
    if (now - this.purgedAt < 3600e3) return;
    this.purgedAt = now;
    const old = [...(await this.storage.list())].filter(([, e]) => !(now - e?.t < BUS_KEEP_MS)).map(([k]) => k);
    for (let k = 0; k < old.length; k += 128) await this.storage.delete(old.slice(k, k + 128));
  }
}

// Bus answers: through the feed object when there is one, else directly.
async function bus(env, q) {
  if (!env.BUS) return { ...(await busUpstream(q, env)), fetchedAt: Date.now(), stale: false };
  const r = await env.BUS.get(env.BUS.idFromName("feed")).fetch(`https://bus.internal/api/bus/${q.key}`);
  if (!r.ok) throw new Error(`bus feed ${r.status}`);
  return r.json();
}

// Separate from withCache: keep the original expiry, never serve stale
// predictions or expose an upstream error (accessId is a query parameter).
async function rmv(req, env, ctx, url) {
  const stop = rmvStop(url);
  if (!stop || req.method !== "GET") return json({ error: "bad request" }, 400);
  if (!env.BUS || !env.RMV_ACCESS_ID) return new Response(null, { status: 204 });
  const ip = req.headers.get("CF-Connecting-IP");
  if (ip && env.RMV_LIMIT && !(await env.RMV_LIMIT.limit({ key: ip })).success) return json({}, 429);
  const path = "/api/bus/rmv?stop=" + stop;
  const key = new Request(url.origin + path), cache = globalThis.caches?.default;
  const hit = await cache?.match(key);
  if (hit) return json(await hit.json());
  const res = await env.BUS.getByName("rmv").fetch("https://bus.internal" + path);
  if (!res.ok) return json({}, 503);
  const board = await res.json();
  const ttl = Math.min(30, Math.floor((board.expiresAt - Date.now()) / 1000));
  if (cache && ttl > 0) ctx.waitUntil(cache.put(key, json(board, 200, ttl)));
  return json(board);
}

async function handle(req, env, ctx) {
  const url = new URL(req.url);
  if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method" }, 405, 0, { Allow: "GET, HEAD" });
  const p = url.pathname;
  if (p === "/api/bus/rmv") return rmv(req, env, ctx, url);
  if (p === "/api/air/positions") return airPositions(req, env, ctx);
  if (p.startsWith("/api/bus/")) {
    const q = busQuery(url, Date.now());
    if (!q) return json({ error: "bad request" }, 400);
    return withCache(req, ctx, q.edge, () => bus(env, q), { path: `/api/bus/${q.key}` });
  }
  let m;
  if ((m = /^\/api\/air\/callsign\/([A-Z0-9]{2,8})$/.exec(p))) return withCache(req, ctx, TTL.meta, () => callsign(m[1]), { missTtl: TTL.miss });
  if ((m = /^\/api\/air\/aircraft\/([0-9a-f]{6})$/.exec(p))) return withCache(req, ctx, TTL.meta, () => aircraft(m[1]), { missTtl: TTL.miss });
  if ((m = /^\/api\/air\/photo\/([0-9a-f]{6})$/.exec(p))) return withCache(req, ctx, TTL.meta, () => photo(m[1]), { missTtl: TTL.miss });
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); }
    catch { return json({ error: "internal" }, 500); }
  },
};
