import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { AirFeed } from "../worker/index.js";

const start = Date.parse("2026-12-15T00:00Z");
function fixture(t, respond, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const warnings = [], info = [];
  t.mock.method(console, "warn", (...args) => warnings.push(...args));
  t.mock.method(console, "info", (...args) => info.push(...args));
  const upstream = t.mock.method(globalThis, "fetch", respond);
  const values = new Map();
  const storage = { get: async (k) => values.get(k), put: async (k, v) => values.set(k, v) };
  const env = { ADSBLOL_KEY: "private", ...options };
  const feed = new AirFeed({ storage }, env);
  env.AIR = { idFromName: (name) => name, get: () => feed };
  const get = () => worker.fetch(new Request("https://ow.test/api/air/positions"), env, {});
  return { get, upstream, warnings, info, storage };
}

test("air logs one HTTP error per shared fetch, serves cached positions and reports recovery", async (t) => {
  let status = 200;
  const { get, warnings, info, upstream } = fixture(t, () => Response.json({ ac: [] }, { status }));
  assert.equal((await get()).status, 200);
  assert.equal(info.length, 0);
  status = 503;
  t.mock.timers.tick(30000);
  const results = await Promise.all([get(), get(), get()]);
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal((await r.json()).stale, true);
  }
  assert.equal(upstream.mock.callCount(), 2);
  assert.deepEqual(warnings, [{
    event: "air.upstream_error", reason: "http", status: 503, retryAfterSeconds: null,
    upstream: "adsb.lol", budgetLeft: 948, lastSuccessAgeSeconds: 30, feedCacheUsable: true,
  }]);
  t.mock.timers.tick(570000);
  assert.equal((await get()).status, 502);
  assert.equal(warnings[1].feedCacheUsable, false);
  assert.equal(warnings[1].lastSuccessAgeSeconds, 600);
  status = 200;
  assert.equal((await get()).status, 200);
  assert.deepEqual(info.map((e) => e.event), ["air.recovered"]);
});

test("air reports the effective 429 cooldown and stays quiet during it", async (t) => {
  let after = new Date(start + 300000).toUTCString();
  const { get, upstream, warnings, info } = fixture(t, () => new Response(null, {
    status: 429, headers: { "Retry-After": after },
  }));
  await get();
  assert.equal(warnings[0].retryAfterSeconds, 300);
  t.mock.timers.tick(299999);
  await get();
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(warnings.length, 1);
  assert.equal(info.length, 0);
  after = "15";
  t.mock.timers.tick(1);
  await get();
  assert.equal(warnings[1].retryAfterSeconds, 60);
});

test("air separates HTTP, timeout, network and JSON errors without logging sensitive details", async (t) => {
  const cases = [
    () => new Response("private", { status: 401 }),
    () => new Response("private", { status: 403 }),
    () => { throw new DOMException("private", "TimeoutError"); },
    () => { throw new TypeError("https://example.test/?key=private"); },
    () => new Response("private"),
  ];
  let next = 0;
  const { get, warnings, info } = fixture(t, () => cases[next++]());
  for (let i = 0; i < cases.length; i++) {
    const r = await get();
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: "upstream", detail: "feed 502" });
  }
  assert.deepEqual(warnings.map((e) => [e.reason, e.status]), [
    ["http", 401], ["http", 403], ["timeout", null], ["network", null], ["invalid_json", null],
  ]);
  assert.equal(warnings[0].lastSuccessAgeSeconds, null);
  assert.doesNotMatch(JSON.stringify([warnings, info]), /private|https:|x-api-key/i);
});

test("air distinguishes budget pacing from exhaustion without logging every poll", async (t) => {
  const { get, upstream, info, warnings, storage } = fixture(t, () => Response.json({ ac: [] }), { AIR_BUDGET: 121 });
  await storage.put("used", { day: start / 86400e3, n: 120 });
  await get();
  await get();
  assert.equal(upstream.mock.callCount(), 0);
  t.mock.timers.tick(60000);
  await get();
  t.mock.timers.tick(30000);
  await get();
  await get();
  assert.equal(upstream.mock.callCount(), 1);
  assert.deepEqual(info.map((e) => [e.event, e.budgetLeft]), [["air.budget_paced", 1], ["air.budget_exhausted", 0]]);
  assert.equal(warnings.length, 0);
});
