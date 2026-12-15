import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { BusFeed } from "../worker/index.js";
import { reserve } from "../worker/rmv.js";
import { boardStatus, liveBoards, matchBoard, notices } from "../web/src/features/buses/rmv.js";

const start = Date.parse("2026-12-15T22:55Z");
const dep = {
  direction: "Friedberg Bahnhof", ProductAtStop: { line: "FB-71" }, stopExtId: "3026053",
  date: "2026-12-15", time: "23:59:00", rtDate: "2026-12-16", rtTime: "00:03:00",
  JourneyDetailRef: { ref: "private" }, Stops: { Stop: [
    { extId: "3026053" },
    { name: "Gießener Straße", arrTime: "00:01", arrDate: "2026-12-16", cancelledArrival: true },
  ] },
};
const message = { head: "Diversion", affectedStops: { StopLocation: [{ extId: "3026053" }] }, affectedProduct: [{ line: "FB-71" }] };

function storage() {
  const values = new Map();
  return { transactionSync: (fn) => fn(), kv: {
    get: (k) => structuredClone(values.get(k)), put: (k, v) => values.set(k, structuredClone(v)), delete: (k) => values.delete(k),
  } };
}

function fixture(t, respond) {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.redirect, "manual");
    assert.equal(opts.headers.Accept, "application/json");
    assert.match(opts.headers["User-Agent"], /voxel-woellstadt\.de/);
    assert.equal(url.searchParams.get("accessId"), "private");
    calls.push(url);
    if (respond) return respond(url);
    return Response.json(url.pathname.endsWith("/himsearch") ? { Message: [message] } : { Departure: [dep] });
  });
  const state = { storage: storage() };
  const env = { RMV_ACCESS_ID: "private", BUS: { getByName(name) {
    assert.equal(name, "rmv");
    return { fetch: (url) => feed.fetch(new Request(url)) };
  } } };
  let feed = new BusFeed(state, env);
  const get = (stop = "26053") => worker.fetch(new Request("https://ow.test/api/bus/rmv?stop=" + stop), env, {});
  return { get, env, calls, restart() { feed = new BusFeed(state, env); } };
}

test("RMV validates before loading and stays disabled without the binding or secret", async (t) => {
  const { get, env, calls } = fixture(t);
  for (const id of ["", "26051", "3026053", "26052&time=1", "26053&stop=26053"]) assert.equal((await get(id)).status, 400);
  const binding = env.BUS;
  delete env.BUS;
  assert.equal((await get()).status, 204);
  env.BUS = binding;
  delete env.RMV_ACCESS_ID;
  assert.equal((await get()).status, 204);
  assert.equal(calls.length, 0);
});

test("one global snapshot per station, shared alerts, original expiry across eviction", async (t) => {
  const { get, calls, restart } = fixture(t);
  const replies = await Promise.all(Array.from({ length: 10 }, () => get()));
  const board = await replies[0].json();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].searchParams.get("id"), "3026053");
  assert.equal(calls[0].searchParams.get("time"), "23:45");
  assert.equal(calls[1].searchParams.get("stations"), "3026052,3026053,3026054");
  assert.ok(!JSON.stringify(board).includes("private"));
  assert.equal(board.rows[0].expected - board.rows[0].scheduled, 240000);
  assert.ok(board.rows[0].onward[0].cancelled);
  assert.deepEqual(notices(board.notices, start, ["FB 71"]), ["Diversion"]);
  assert.deepEqual(notices(board.notices, start, ["FB-40"]), []);
  assert.deepEqual((await (await get("26054")).json()).notices, []);
  restart();
  t.mock.timers.tick(119999);
  assert.deepEqual(await (await get()).json(), board);
  assert.equal(calls.length, 3);
  t.mock.timers.tick(1);
  assert.equal((await get()).status, 200);
  assert.equal(calls.length, 4);
  t.mock.timers.tick(780000);
  await get();
  assert.equal(calls.length, 6);
});

test("a valid empty board lasts five minutes, errors do not extend stale data", async (t) => {
  let failure = false;
  const { get, calls } = fixture(t, () => Response.json(failure ? { errorCode: "FAIL", errorText: "private" } : { serverVersion: "1" }));
  const board = await (await get()).json();
  assert.equal(board.expiresAt - start, 300000);
  t.mock.timers.tick(299999);
  await get();
  assert.equal(calls.length, 2);
  failure = true;
  t.mock.timers.tick(1);
  const res = await get();
  assert.equal(res.status, 503);
  assert.equal(await res.text(), "{}");
  await get();
  assert.equal(calls.length, 3);
});

test("Retry-After blocks all stations across restarts, including HTTP dates", async (t) => {
  const { get, restart, calls } = fixture(t, () => new Response(null, {
    status: 429, headers: { "Retry-After": new Date(start + 600000).toUTCString() },
  }));
  assert.equal((await get()).status, 503);
  restart();
  t.mock.timers.tick(599999);
  assert.equal((await get("26052")).status, 503);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await get("26052");
  assert.equal(calls.length, 3);
});

test("rolling budget counts reservations before fetch, even without results", () => {
  const s = storage();
  assert.ok(reserve(s, "26053", start));
  assert.ok(!reserve(s, "26053", start + 119999));
  for (const [size, window] of [[120, 3600000], [2500, 86400000]]) {
    s.kv.put("calls", Array(size).fill(start));
    assert.ok(!reserve(s, "26052", start + window - 1));
    assert.ok(reserve(s, "26052", start + window));
  }
});

test("matching keeps the original trip, rejects ambiguity and never infers a cancellation", () => {
  const x = { dep: start, direction: "Friedberg  Bahnhof", line: "FB-71", tripId: "original" };
  const row = { line: "FB 71", direction: "Friedberg Bahnhof", scheduled: start, expected: start + 240000 };
  const [delayed] = matchBoard([x], { rows: [row] });
  assert.equal(delayed.dep, row.expected);
  assert.equal(delayed.tripId, x.tripId);
  assert.equal(x.dep, start);
  assert.equal(matchBoard([x], { rows: [{ ...row, cancelled: true }] })[0].dep, start);
  for (const rows of [[], [row, row], [{ ...row, direction: "Kaichen" }]]) assert.equal(matchBoard([x], { rows })[0], x);
  assert.equal(matchBoard([x, { ...x }], { rows: [row] })[0], x);
});

test("the stop footer distinguishes a pending check from a confirmed timetable and an outage", () => {
  const trip = { line: "FB-71", direction: "Friedberg", dep: start };
  const board = { rows: [{ ...trip, scheduled: start, expected: null }] };
  const rows = matchBoard([trip], board);
  const status = (opts) => boardStatus({ live: true, enabled: true, board, rows, alerts: [], ...opts });
  assert.equal(status({ board: null }), "checking");
  assert.equal(status({ loading: true }), "checking");
  assert.equal(status({}), "live");
  assert.equal(status({ rows: [trip] }), "timetable");
  assert.equal(status({ rows: [], alerts: ["Diversion"] }), "live");
  assert.equal(status({ board: null, unavailable: true }), "unavailable");
  assert.equal(status({ live: false }), "simulated");
  assert.equal(status({ enabled: false }), "noRealtime");
});

test("an open stop reports expiry, failed refresh and retry without extra requests", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const life = new AbortController();
  t.after(() => life.abort());
  const requests = [], states = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => requests.push(resolve)));
  const boards = liveBoards(life.signal, () => {
    states.push(boards.get("26053") ? "ready" : boards.unavailable("26053") ? "unavailable" : "checking");
  });
  boards.select("26053");
  requests[0](Response.json({ rows: [], expiresAt: start + 120000 }));
  await settle();
  t.mock.timers.tick(120000);
  assert.deepEqual(states, ["ready", "checking"]);
  requests[1](new Response(null, { status: 503 }));
  await settle();
  assert.equal(states.at(-1), "unavailable");
  t.mock.timers.tick(119999);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  assert.equal(states.at(-1), "checking");
  requests[2](Response.json({ rows: [], expiresAt: Date.now() + 120000 }));
  await settle();
  assert.equal(states.at(-1), "ready");
  assert.equal(requests.length, 3);
});

test("a closed board ignores late responses, reuses fresh data and never polls after close", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const life = new AbortController();
  const requests = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => requests.push(() =>
    resolve(Response.json({ rows: [], expiresAt: start + 120000 })))));
  const boards = liveBoards(life.signal, () => {});
  boards.select("26053");
  boards.select(null);
  requests[0]();
  await settle();
  assert.equal(boards.get("26053"), null);
  boards.select("26053");
  requests[1]();
  await settle();
  assert.ok(boards.get("26053"));
  boards.select(null);
  boards.select("26053");
  boards.select(null);
  t.mock.timers.tick(120000);
  assert.equal(boards.get("26053"), null);
  assert.equal(requests.length, 2);
  life.abort();
});

test("the edge limits clients, caps TTL at remaining freshness and keeps browsers memory-only", async (t) => {
  const { env, calls } = fixture(t);
  const items = new Map(), writes = [];
  globalThis.caches = { default: {
    match: (key) => items.get(key.url)?.clone(),
    put: (key, response) => items.set(key.url, response),
  } };
  t.after(() => { delete globalThis.caches; });
  const req = new Request("https://ow.test/api/bus/rmv?stop=26053", { headers: { "CF-Connecting-IP": "192.0.2.1" } });
  const get = () => worker.fetch(req, env, { waitUntil: (p) => writes.push(p) });
  await get();
  assert.equal(items.get(req.url).headers.get("Cache-Control"), "public, max-age=30");
  env.RMV_LIMIT = { limit: () => ({ success: false }) };
  assert.equal((await get()).status, 429);
  delete env.RMV_LIMIT;
  assert.equal((await get()).headers.get("Cache-Control"), "no-store");
  items.clear();
  t.mock.timers.tick(115000);
  await get();
  assert.equal(items.get(req.url).headers.get("Cache-Control"), "public, max-age=5");
  assert.equal(calls.length, 2);
});

test("Berlin DST gaps and folds cannot create a false prediction", async (t) => {
  const { get } = fixture(t, () => Response.json({ Departure: [
    { ...dep, date: "2026-10-25", time: "02:08" },
    { ...dep, date: "2026-03-29", time: "02:08" },
    { ...dep, rtDate: "2026-10-25", rtTime: "02:30", uncertainDelay: false },
    { ...dep, uncertainDelay: true, partCancelled: true, rtTrack: "4", rtTrackHidden: true },
  ] }));
  const { rows } = await (await get()).json();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.expected), [null, null]);
  assert.ok(rows[1].partial && !rows[1].cancelled && rows[1].uncertain);
  assert.equal(rows[1].platform, "");
});
