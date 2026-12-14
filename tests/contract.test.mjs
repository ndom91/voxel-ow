// Pipeline -> viewer contract (docs/data-contract.md). pipeline/contract_fixture.py
// writes a tiny build with the pipeline's own constants and export code, plus
// what each cell is meant to say (cases.json); this decodes it with the
// viewer's code and checks every case reads the same.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as C from "../web/src/core/contract.js";
import { decodeBuild } from "../web/src/core/data.js";
import { MESH_LAYERS, bandFor, bandMesher, tileLayers, tileMesher } from "../web/src/render/mesh-core.js";

const ROOT = new URL("..", import.meta.url).pathname;
const HAVE_UV = spawnSync("uv", ["--version"]).status === 0;

describe("pipeline -> viewer contract", { skip: HAVE_UV ? false : "uv not found: the contract test runs pipeline/contract_fixture.py with uv" }, () => {
  let dir, meta, L, cases, P;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "ow-contract-"));
    const r = spawnSync("uv", ["run", "--quiet", "python", "contract_fixture.py", dir], { cwd: join(ROOT, "pipeline"), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`contract_fixture.py failed:\n${r.stderr || r.stdout}`);
    meta = JSON.parse(readFileSync(join(dir, "fixture.json"), "utf8"));
    cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8"));
    L = await decodeBuild(meta, new Uint8Array(readFileSync(join(dir, "fixture.bin.gz"))));
    P = meta.pal;
  });
  after(() => dir && rmSync(dir, { recursive: true, force: true }));

  const at = (i, j) => j * meta.n + i;
  const decode = (f) => {
    const door = (f & C.FLAG_DOOR) !== 0, d = C.doorDir(f);
    return { windows: (f & C.FLAG_WINDOWS) !== 0, fachwerk: (f & C.FLAG_FACHWERK) !== 0, door, facing: door ? [C.DI[d], C.DJ[d]] : null, shutter: C.shutterOf(f), boxes: (f & C.FLAG_BOXES) !== 0 };
  };

  test("version", () => {
    assert.equal(meta.version, C.CONTRACT_VERSION, "meta.version (FORMAT_VERSION in build.py) vs CONTRACT_VERSION in core/contract.js");
  });

  test("layer names the viewer reads exist", () => {
    for (const k of [...C.REQUIRED_LAYERS, ...MESH_LAYERS, ...C.TILE_MARK]) assert.ok(meta.layers.includes(k), `world layer "${k}" missing from meta.layers ${meta.layers}`);
    // makeMesher runs on tiles too: every mesh layer but wdir (tiles are straight).
    for (const k of MESH_LAYERS.filter((k) => k !== "wdir")) assert.ok(meta.tile_layers.includes(k), `tile layer "${k}" missing from meta.tile_layers ${meta.tile_layers}`);
  });

  test("world layers decode in order, row-major", () => {
    for (const p of cases.probes) assert.equal(L[p.layer][at(p.i, p.j)], p.value, `layer ${p.layer} at (${p.i}, ${p.j})`);
  });

  test("door directions match DIRS", () => {
    assert.equal(cases.dirs.length, 4);
    cases.dirs.forEach((d, q) => assert.deepEqual([C.DI[q], C.DJ[q]], d, `door direction ${q}: DI/DJ vs build.DIRS`));
  });

  test("flag bits decode to what the pipeline meant", () => {
    assert.ok(cases.flags.length > 20);
    for (const c of cases.flags) {
      assert.equal(L.flags[at(c.i, c.j)], c.value, `flags at (${c.i}, ${c.j})`);
      const { i, j, value, ...want } = c;
      assert.deepEqual(decode(value), want, `flags ${value} (0b${value.toString(2)}) at (${i}, ${j})`);
    }
    for (let k = 1; k <= 3; k++) assert.ok(P[`shutter${k}`] !== undefined, `palette lacks shutter${k}`);
    const seen = new Set(cases.flags.map((c) => `${c.door && c.facing},${c.shutter},${c.windows},${c.fachwerk},${c.boxes}`));
    assert.ok(seen.size >= 8, "fixture covers too few flag combinations");
  });

  test("tile markers", () => {
    const want = new Map(cases.marks.map((m) => [at(m.i, m.j), m.tile]));
    assert.ok(cases.marks.some((m) => m.tile >= 256), "fixture should mark a tile index >= 256 (tile_hi)");
    for (let k = 0; k < meta.n * meta.n; k++) assert.equal(C.tileAt(L, k), want.has(k) ? want.get(k) : -1, `tile marker at cell ${k}`);
  });

  test("tile layers: offsets, sizes and names", () => {
    assert.ok(meta.tileBytes, "decodeBuild dropped the house tiles (see the console warning)");
    const tiles = C.withTileOffsets(meta.tiles, meta.tile_layers);
    for (const p of cases.tile_probes) {
      const t = tiles[p.tile], { L: T, w, h } = tileLayers(t, meta.tileBytes, meta.tile_layers, 0);
      assert.deepEqual([w, h], [t.w, t.h]);
      for (const [k, v] of Object.entries(p.values)) assert.equal(T[k][p.tj * t.w + p.ti], v, `tile ${p.tile} layer ${k} at (${p.ti}, ${p.tj})`);
    }
  });

  // Quads of a Builder/TileBuilder result: { rgb, face, i0, i1, j0, j1 } in world cells.
  function quads(out) {
    const n = meta.n, q = [];
    for (let v = 0; v < out.quads * 4; v += 4) {
      const xs = [], zs = [];
      for (let c = 0; c < 4; c++) { xs.push(out.pos[(v + c) * 4] + n / 2); zs.push(n / 2 - out.pos[(v + c) * 4 + 2]); }
      const o = v * 4;
      q.push({ rgb: `${out.col[o]},${out.col[o + 1]},${out.col[o + 2]}`, face: out.col[o + 3] & 7, i0: Math.min(...xs), i1: Math.max(...xs), j0: Math.min(...zs), j1: Math.max(...zs) });
    }
    return q;
  }
  const rgb = (name) => meta.palette[P[name]].join(",");
  const bboxMid = (qs) => [(Math.min(...qs.map((q) => q.i0)) + Math.max(...qs.map((q) => q.i1))) / 2, (Math.min(...qs.map((q) => q.j0)) + Math.max(...qs.map((q) => q.j1))) / 2];
  const opts = () => ({ n: meta.n, U: 1 / meta.res, palette: meta.palette, pal: P });

  test("the world mesher draws each house's flags", () => {
    const { n } = meta, U = 1 / meta.res;
    const out = bandMesher(bandFor(L, n, U, 0, n, C.TILE_MARK), 0, opts())(0, 0);
    const all = quads(out);
    for (const [q, h] of cases.houses.entries()) {
      const [i0, j0, w, hh] = h.box, what = `house ${q} (${JSON.stringify(h)})`;
      const mine = all.filter((x) => x.i1 >= i0 - 1.5 && x.i0 <= i0 + w + 1.5 && x.j1 >= j0 - 1.5 && x.j0 <= j0 + hh + 1.5);
      const has = (name) => mine.filter((x) => x.rgb === rgb(name));
      const doors = has("door");
      if (h.door) {
        assert.ok(doors.length, `${what}: no door drawn`);
        const [di, dj] = h.facing;
        for (const d of doors) {
          assert.deepEqual([C.DI[d.face], C.DJ[d.face]], [di, dj], `${what}: door quad faces ${d.face}`);
          if (di) assert.ok(d.i0 === d.i1 && d.i0 === h.door_face[0], `${what}: door not on the wall facing ${h.facing}`);
          else assert.ok(d.j0 === d.j1 && d.j0 === h.door_face[1], `${what}: door not on the wall facing ${h.facing}`);
        }
        const [ci, cj] = bboxMid(doors);
        assert.ok(Math.hypot(ci - h.door_face[0], cj - h.door_face[1]) < 0.01, `${what}: door at (${ci}, ${cj}), expected ${h.door_face}`);
      } else assert.equal(doors.length, 0, `${what}: door drawn without a door flag`);
      for (let k = 1; k <= 3; k++) assert.equal(has(`shutter${k}`).length > 0, h.shutter === k, `${what}: shutter${k}`);
      assert.equal(has("window").length > 0, h.windows, `${what}: windows`);
      assert.equal(has("timber").length > 0, h.fachwerk, `${what}: Fachwerk timber`);
      assert.equal(has("flower_box").length > 0, h.boxes, `${what}: flower boxes`);
    }
  });

  test("a house tile meshes in its turned frame", () => {
    const th = cases.tile_house, t = C.withTileOffsets(meta.tiles, meta.tile_layers)[th.tile];
    // The contract's frame formula, as the viewer has it.
    const [wi, wj] = C.turnedPoint(t)(...th.door_face_tile);
    assert.ok(Math.hypot(wi - th.door_face[0], wj - th.door_face[1]) < 1e-9, `turnedPoint: (${wi}, ${wj}), expected ${th.door_face}`);
    // And the mesher's: door quads of the tile, centred on the turned door face.
    const doors = quads(tileMesher([t], meta.tileBytes, meta.tile_layers, opts())(0, 0)).filter((x) => x.rgb === rgb("door"));
    assert.ok(doors.length, "tile door not drawn");
    for (const d of doors) assert.deepEqual([C.DI[d.face], C.DJ[d.face]], th.facing_tile, `tile door quad faces ${d.face} (tile frame)`);
    // A turned 1 m door: its bounding box's middle is the face centre.
    const [ci, cj] = bboxMid(doors);
    assert.ok(Math.hypot(ci - th.door_face[0], cj - th.door_face[1]) < 0.01, `tile door at (${ci}, ${cj}), expected ${th.door_face}`);
  });
});

test("contract constants have one definition (core/contract.js)", () => {
  const src = join(ROOT, "web/src");
  const files = readdirSync(src, { recursive: true }).filter((f) => f.endsWith(".js") && f !== join("core", "contract.js"));
  const re = /\b(?:const|let|var)\s+(?:[\w\s,=[\]\d.-]*?,\s*)?(FLAG_(?:WINDOWS|FACHWERK|DOOR|BOXES)|SHUTTER_SHIFT|DOOR_DIR_SHIFT|DI|DJ|TILE_MARK)\s*=/;
  const dup = files.filter((f) => re.test(readFileSync(join(src, f), "utf8")));
  assert.deepEqual(dup, [], "redefines contract constants; import them from core/contract.js");
});
