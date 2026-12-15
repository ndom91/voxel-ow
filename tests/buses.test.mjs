import assert from "node:assert/strict";
import { test } from "node:test";
import { initGrid, U } from "../web/src/core/grid.js";
import { buildRoute, distanceAt, pose } from "../web/src/features/buses/route.js";

initGrid({ n: 3200, res: 0.5 });
// Straight north-south road from latitude 0 to 0.001 (100 m on this grid).
const geo = [1e5 * U, 0, 0, 0, 1e5 * U, 0];
const north = "de-DELFI_de:06440:26053:1:1", south = "de-DELFI_de:06440:26053:2:2";
const platforms = new Map([[north, [4 * U, 75 * U]], [south, [-4 * U, 35 * U]]]);

for (const [direction, stopId, points, sign] of [["north", north, "??gE?", 1], ["south", south, "gE?fE?", -1]]) {
  test(`bus dwells alongside its ${direction}bound platform in the right lane`, () => {
    const leg = {
      legGeometry: { points, precision: 5 },
      from: { lat: sign > 0 ? 0.0001 : 0.0009, lon: 0, departure: "2026-12-15T11:27:00Z" },
      intermediateStops: [{ stopId, lat: 0.0005, lon: 0, arrival: "2026-12-15T11:28:00Z" }],
      to: { lat: sign > 0 ? 0.0009 : 0.0001, lon: 0, arrival: "2026-12-15T11:29:00Z" },
    };
    const route = buildRoute(leg, geo, platforms);
    const [start, stop, end] = route.knots;
    // Unmodelled stops still use the feed coordinates.
    assert.equal(start.s, 10 * U);
    assert.equal(end.s, 90 * U);
    for (const t of [stop.arr, stop.dep]) {
      const at = distanceAt(route, t);
      assert.equal(at.stop, 1);
      const { i, j } = pose(route, at.s);
      assert.equal(i, sign * 1.6 * U);
      assert.equal(j, platforms.get(stopId)[1]);
    }
  });
}
