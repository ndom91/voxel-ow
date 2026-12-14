// The site's only Worker code: a small proxy for the planes overhead
// (web/src/features/air/). wrangler.jsonc routes just /api/* here
// (assets.run_worker_first); everything else stays a static-asset request.
//
//   GET /api/air/positions          aircraft around the village (adsb.lol, ODbL),
//                                   trimmed; fixed centre and radius
//   GET /api/air/callsign/:cs       route and airline (adsbdb)
//   GET /api/air/aircraft/:hex      type, registration, operator (adsbdb)
//   GET /api/air/photo/:hex         one photo with photographer and page (airport-data.com)
//
// No client parameters reach an upstream URL except a strictly validated
// callsign or hex, so this is no open proxy. Nothing about the visitor (IP,
// headers, cookies) is passed on. Answers are kept in the edge cache
// (Cache API, per data centre); positions for 20 s, the rest for a day.
// When an upstream fails, a positions answer up to 10 min old is served
// instead (marked stale), else a 502 with a small JSON error.
//
// adsb.lol allows 500 requests a day per IP without a key; with an
// ADSBLOL_KEY secret (`wrangler secret put ADSBLOL_KEY`) it is sent as
// x-api-key. The edge cache keeps one data centre at <= 4320 a day.
// adsb.fi is not used: its open data is for personal, non-commercial use only.

const CENTRE = { lat: 50.297, lon: 8.752 };
const RADIUS_NM = 16; // ~30 km: the scheduler wants tracks that will pass within ~3 km
const UA = "voxel-woellstadt.de/1.0 (+https://voxel-woellstadt.de/)";
const TTL = { positions: 20, positionsStale: 600, meta: 86400, miss: 6 * 3600 };

const json = (body, status = 200, maxAge = 0, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  },
});

function upstream(url, headers = {}) {
  return fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers } });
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
  const r = await upstream(`https://api.adsb.lol/v2/point/${CENTRE.lat}/${CENTRE.lon}/${RADIUS_NM}`, env.ADSBLOL_KEY ? { "x-api-key": env.ADSBLOL_KEY } : {});
  if (!r.ok) throw new Error(`adsb.lol ${r.status}`);
  const d = await r.json();
  const ac = (d.ac || d.aircraft || [])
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

// ---- edge cache around a loader. The cache key is the request URL itself
// (GET, no query), so only our own routes are ever stored.
async function withCache(req, ctx, ttl, load, { staleTtl = 0, missTtl = ttl } = {}) {
  const cache = globalThis.caches?.default;
  const url = new URL(req.url);
  const key = new Request(url.origin + url.pathname, { method: "GET" });
  const staleKey = new Request(`${key.url}?stale`, { method: "GET" });
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  try {
    const body = await load();
    const res = json(body, 200, body.known === false ? missTtl : ttl);
    if (cache) {
      ctx.waitUntil(cache.put(key, res.clone()));
      if (staleTtl) ctx.waitUntil(cache.put(staleKey, json(body, 200, staleTtl)));
    }
    return res;
  } catch (e) {
    const old = staleTtl && cache ? await cache.match(staleKey) : null;
    if (old) return json({ ...(await old.json()), stale: true }, 200, 0);
    return json({ error: "upstream", detail: String(e?.message || e).slice(0, 80) }, 502);
  }
}

async function handle(req, env, ctx) {
  const url = new URL(req.url);
  if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method" }, 405, 0, { Allow: "GET, HEAD" });
  const p = url.pathname;
  if (p === "/api/air/positions") return withCache(req, ctx, TTL.positions, () => positions(env), { staleTtl: TTL.positionsStale });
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
