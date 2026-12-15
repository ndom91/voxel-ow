import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { AirFeed } from "../worker/index.js";
import { passTiming, snapshotAge } from "../web/src/features/air/schedule.js";

const start = Date.parse("2026-12-15T00:00Z");
const url = "https://ow.test/api/air/positions";
const ok = () => Response.json({ ac: [] });

function fixture(t, respond = ok, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const warnings = [], info = [], background = [];
  t.mock.method(console, "warn", (...args) => warnings.push(...args));
  t.mock.method(console, "info", (...args) => info.push(...args));
  const upstream = t.mock.method(globalThis, "fetch", respond);
  const values = new Map();
  const kv = {
    get: (k) => structuredClone(values.get(k)),
    put: (k, v) => values.set(k, structuredClone(v)),
  };
  const ctx = { storage: { kv }, waitUntil: (p) => background.push(p) };
  const env = { ADSBLOL_KEY: "private", ...options };
  let feed = new AirFeed(ctx, env);
  env.AIR = { getByName: () => feed };
  const get = () => worker.fetch(new Request(url), env, ctx);
  return {
    get, upstream, warnings, info, kv, env, background,
    restart() { feed = new AirFeed(ctx, env); },
    settle: () => Promise.all(background.splice(0)),
  };
}

test("cold readers share one fetch; warm readers never wait for revalidation, even after eviction", { timeout: 3000 }, async (t) => {
  const update = Promise.withResolvers();
  let first = true;
  const { get, upstream, restart, settle, background } = fixture(t, () => {
    if (!first) return update.promise;
    first = false;
    return ok();
  });
  const cold = await Promise.all([get(), get(), get()]);
  for (const r of cold) assert.equal((await r.json()).fetchedAt, start);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(background.length, 0);
  restart();
  t.mock.timers.tick(119999);
  assert.equal((await (await get()).json()).stale, false);
  assert.equal(upstream.mock.callCount(), 1);
  t.mock.timers.tick(1);
  const warm = await Promise.all([get(), get(), get()]);
  assert.equal(background.length, 1);
  assert.equal(upstream.mock.callCount(), 2);
  for (const r of warm) {
    const body = await r.json();
    assert.equal(body.stale, true);
    assert.equal(body.fetchedAt, start);
  }
  update.resolve(ok());
  await settle();
  restart();
  const fresh = await (await get()).json();
  assert.equal(fresh.fetchedAt, start + 120000);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.budgetLeft, 948);
  assert.equal(upstream.mock.callCount(), 2);
});

for (const [key, limit] of [[undefined, 360], ["private", 720]]) {
  test(`continuous demand with restarts stays within ${limit} attempts a day`, async (t) => {
    const { get, upstream, restart, settle } = fixture(t, ok, { ADSBLOL_KEY: key });
    for (let i = 0; i < 2880; i++) {
      if (i % 7 === 0) restart();
      assert.equal((await get()).status, 200);
      await settle();
      t.mock.timers.tick(30000);
    }
    assert.equal(upstream.mock.callCount(), limit);
    assert.equal(upstream.mock.calls[0].arguments[1].headers["x-api-key"], key);
    t.mock.timers.tick(86400e3);
    assert.equal(upstream.mock.callCount(), limit);
  });
}

test("air logs one HTTP error per shared fetch, expires stale data and reports recovery", async (t) => {
  let status = 200;
  const { get, warnings, info, upstream, restart, settle } = fixture(t, () => Response.json({ ac: [] }, { status }));
  assert.equal((await get()).status, 200);
  assert.equal(info.length, 0);
  status = 503;
  t.mock.timers.tick(120000);
  const results = await Promise.all([get(), get(), get()]);
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal((await r.json()).stale, true);
  }
  await settle();
  assert.equal(upstream.mock.callCount(), 2);
  assert.deepEqual(warnings, [{
    event: "air.upstream_error", reason: "http", status: 503, retryAfterSeconds: 120,
    upstream: "adsb.lol", budgetLeft: 948, lastSuccessAgeSeconds: 120, feedCacheUsable: true,
  }]);
  restart();
  t.mock.timers.tick(119999);
  assert.equal((await (await get()).json()).stale, true);
  assert.equal(upstream.mock.callCount(), 2);
  t.mock.timers.tick(360001);
  assert.equal((await get()).status, 502);
  assert.equal(warnings[1].feedCacheUsable, false);
  assert.equal(warnings[1].lastSuccessAgeSeconds, 600);
  assert.equal(warnings[1].retryAfterSeconds, 240);
  status = 200;
  restart();
  t.mock.timers.tick(239999);
  assert.equal((await get()).status, 502);
  assert.equal(upstream.mock.callCount(), 3);
  t.mock.timers.tick(1);
  assert.equal((await get()).status, 200);
  assert.deepEqual(info.map((e) => e.event), ["air.recovered"]);
  status = 503;
  t.mock.timers.tick(120000);
  await get();
  await settle();
  assert.equal(warnings[2].retryAfterSeconds, 120);
});

test("Retry-After survives UTC midnight and restarts; shorter values cannot bypass backoff", async (t) => {
  let after = new Date(start + 86400e3 + 240000).toUTCString();
  const { get, upstream, warnings, info, restart, kv } = fixture(t, () => new Response(null, {
    status: 429, headers: { "Retry-After": after },
  }));
  t.mock.timers.tick(86400e3 - 60000);
  await get();
  assert.equal(warnings[0].retryAfterSeconds, 300);
  restart();
  t.mock.timers.tick(299999);
  await get();
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(warnings.length, 1);
  assert.equal(info.length, 0);
  after = "15";
  t.mock.timers.tick(1);
  await get();
  assert.equal(warnings[1].retryAfterSeconds, 240);
  assert.equal(kv.get("used").n, 1);
  after = "7200";
  t.mock.timers.tick(240000);
  await get();
  assert.equal(warnings[2].retryAfterSeconds, 7200);
});

test("air separates HTTP, timeout, network and JSON errors without logging sensitive details", async (t) => {
  const cases = [
    () => new Response("private", { status: 401 }),
    () => new Response("private", { status: 403 }),
    () => { throw new DOMException("private", "TimeoutError"); },
    () => { throw new TypeError("https://example.test/?key=private"); },
    () => new Response("private"),
    () => Response.json({ error: "private" }),
    () => Response.json({ ac: [], now: start }),
  ];
  let next = 0;
  const { get, warnings, info } = fixture(t, () => cases[next++]());
  for (let i = 0; i < cases.length; i++) {
    const r = await get();
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: "upstream", detail: "feed 502" });
    t.mock.timers.tick(3600e3);
  }
  assert.deepEqual(warnings.map((e) => [e.reason, e.status]), [
    ["http", 401], ["http", 403], ["timeout", null], ["network", null], ["invalid_json", null],
    ["invalid_json", null], ["expired", null],
  ]);
  assert.equal(warnings[0].lastSuccessAgeSeconds, null);
  assert.doesNotMatch(JSON.stringify([warnings, info]), /private|https:|x-api-key/i);
});

test("air preserves the old budget counter and distinguishes pacing from exhaustion", async (t) => {
  const { get, upstream, info, warnings, kv } = fixture(t, ok, { AIR_BUDGET: 121 });
  kv.put("used", { day: start / 86400e3, n: 120 });
  await get();
  await get();
  assert.equal(upstream.mock.callCount(), 0);
  t.mock.timers.tick(60000);
  await get();
  t.mock.timers.tick(120000);
  await get();
  await get();
  assert.equal(upstream.mock.callCount(), 1);
  assert.deepEqual(info.map((e) => [e.event, e.budgetLeft]), [["air.budget_paced", 1], ["air.budget_exhausted", 0]]);
  assert.equal(warnings.length, 0);
});

test("edge TTL is bounded by the next refresh and fallback cannot extend snapshot life", async (t) => {
  const { get, env, settle, upstream } = fixture(t);
  const items = new Map();
  globalThis.caches = { default: {
    match: (key) => items.get(key.url)?.clone(),
    put: (key, response) => items.set(key.url, response),
  } };
  t.after(() => { delete globalThis.caches; });
  const cacheControl = (key) => items.get(key)?.headers.get("Cache-Control");
  assert.equal((await get()).headers.get("Cache-Control"), "no-store");
  assert.equal(cacheControl(url), "public, max-age=60");
  assert.equal(cacheControl(url + "?stale"), "public, max-age=600");
  assert.equal((await get()).headers.get("Cache-Control"), "no-store");
  items.delete(url);
  t.mock.timers.tick(117000);
  await get();
  assert.equal(cacheControl(url), "public, max-age=3");
  assert.equal(cacheControl(url + "?stale"), "public, max-age=483");
  items.delete(url);
  t.mock.timers.tick(3000);
  assert.equal((await (await get()).json()).stale, true);
  await settle();
  assert.equal(upstream.mock.callCount(), 2);
  assert.equal(items.has(url), false);
  env.AIR.getByName = () => { throw new Error("offline"); };
  assert.equal((await (await get()).json()).stale, true);
  t.mock.timers.tick(480000);
  assert.equal((await get()).status, 502);
});

test("cached positions advance by both snapshot and aircraft age without replaying a flyover", () => {
  const ac = { gs: 450, age: 5 };
  const speed = 450 * 0.514444;
  const elapsed = snapshotAge({ now: start, fetchedAt: start + 3000 }, start + 60000);
  assert.equal(elapsed, 60);
  assert.equal(snapshotAge({ now: start + 2000, fetchedAt: start }, start - 1000), 0);
  const timing = passTiming(-speed * 90, ac, elapsed);
  assert.ok(Math.abs(timing.delay + timing.dur / 2 - 25000) < 0.01);
  assert.ok(timing.delay < 0);
  assert.equal(passTiming(-speed * 90, ac, 120), null);
  assert.equal(passTiming(-speed * 200, ac, 0), null);
  assert.equal(passTiming(-speed * 90, ac, 120, true).delay, 0);
});
