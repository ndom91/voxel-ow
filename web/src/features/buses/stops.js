// The bus stops in 3D, after the photos of the village stops: a raised kerb
// and platform along the road, an RMV-style stele (blue pole, white body
// with the timetable window and line rows, a green band, and the yellow
// roundel with the green H on top) and, where the pavement is free, a glass
// shelter (dark frame, translucent panes, bench, a lit poster).
//
// One fine voxel volume (8 voxels per metre) meshed for the shared voxel
// material (busMesh), plus one pane geometry for the glass. Local frame:
// x along the road, y away from it (y = 0 is the kerb's road face), z up.
// The stele and the roundel are exaggerated, like the departure boards, so
// they read in the diorama.
import { BufferAttribute, BufferGeometry, DoubleSide, Group, Mesh, MeshLambertMaterial } from "three";
import { U } from "../../core/grid.js";
import { highlightMaterial, voxelShell } from "../../render/highlight.js";
import { GLOW_LAMP } from "../../render/mesher.js";
import { lineColor } from "./lines.js";
import { busMesh } from "./model.js";

const S = 8; // voxels per metre
const Z0 = 4; // volume rows below the ground (a plinth, for sloping ground)
const C = {
  kerb: [232, 230, 222], paving: [192, 186, 174], guide: [246, 244, 234],
  frame: [58, 63, 71], bench: [150, 104, 62], poster: [240, 236, 220],
  pole: [38, 92, 176], body: [238, 238, 234], rim: [196, 198, 200], window: [214, 228, 236], row: [222, 222, 218],
  band: [0, 127, 59], ring: [0, 127, 59], disc: [255, 204, 0], h: [0, 127, 59],
};
// The weekday lines' badges on the stele (it has room for three rows).
const LINE_ROWS = ["FB-71", "FB-70", "FB-40"].map(lineColor);

/** Volume of one stop -> { sx, sy, sz, vol, glow, panes, stele: [x, y, z] (top of the roundel, local voxels) }.
 *  shelter: build the shelter too. */
function stopVoxels(shelter) {
  const sx = 7 * S, sy = 19, sz = Z0 + 32;
  const vol = new Array(sx * sy * sz).fill(null);
  const set = (x, y, z, c) => { if (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz) vol[(z * sy + y) * sx + x] = c; };
  const box = (x0, x1, y0, y1, z0, z1, c) => { for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) set(x, y, z, c); };
  const top = Z0 + 1; // platform surface row (0.25 m above the road)

  // Kerb and platform, with a light guide strip along the kerb.
  box(0, sx - 1, 0, 2, 0, top, C.kerb);
  box(0, sx - 1, 3, sy - 1, 0, top, C.paving);
  box(4, sx - 5, 4, 5, top, top, C.guide);

  // Shelter: 3 m x 1.5 m x 2.4 m, open towards the road.
  const panes = [];
  const x0s = 16, x1s = 39, ys = 6, z1s = top + 19;
  if (shelter) {
    const x0 = x0s, x1 = x1s, y0 = ys, y1 = 17, z0 = top + 1, z1 = z1s;
    for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1], [(x0 + x1) >> 1, y1]]) box(x, x, y, y, z0, z1 - 1, C.frame);
    box(x0 - 1, x1 + 1, y0 - 1, y1 + 1, z1, z1, C.frame); // roof
    box(x0, x1, y1, y1, z0, z0, C.frame); // back sill
    box(x0 + 3, x1 - 3, y1 - 2, y1 - 1, z0 + 3, z0 + 3, C.bench);
    for (const x of [x0 + 3, x1 - 3]) box(x, x, y1 - 1, y1 - 1, z0, z0 + 2, C.frame);
    box(x1, x1, y0 + 2, y1 - 2, z0 + 3, z1 - 4, C.poster); // lit poster in the far side wall
    // Glass: the back wall and both side walls (local X = x, Y = z, Z = y);
    // the poster's voxels hide the pane behind them.
    panes.push([[x0 + 0.5, z0, y1 + 0.5], [x1 + 0.5, z0, y1 + 0.5], [x1 + 0.5, z1, y1 + 0.5], [x0 + 0.5, z1, y1 + 0.5]]);
    for (const x of [x0, x1]) panes.push([[x + 0.5, z0, y0 + 0.5], [x + 0.5, z0, y1 + 0.5], [x + 0.5, z1, y1 + 0.5], [x + 0.5, z1, y0 + 0.5]]);
  }

  // Stele, its faces along the road (towards the traffic): 9 wide, 2 thick.
  const xs = 46, yc = 7, ya = yc - 4, yb = yc + 4;
  const p0 = top + 1;
  box(xs, xs + 1, yc - 1, yc + 1, p0, p0 + 4, C.pole);
  const b0 = p0 + 5, b1 = b0 + 21; // body rows
  box(xs, xs + 1, ya, yb, b0, b1 - 9, C.body);
  box(xs, xs + 1, ya + 1, yb - 1, b0 + 1, b0 + 6, C.window);
  LINE_ROWS.forEach((c, q) => {
    const z = b0 + 8 + q;
    box(xs, xs + 1, ya + 1, yb - 1, z, z, C.row);
    box(xs, xs + 1, ya + 1, ya + 2, z, z, c);
  });
  box(xs, xs + 1, ya, yb, b1 - 10, b1 - 9, C.band);
  // The roundel: 9x9 disc, green ring, yellow field, green H; the white
  // body shows in the corners and rounds off at the top.
  const zc = b1 - 4;
  for (let dz = -4; dz <= 4; dz++) for (let dy = -4; dy <= 4; dy++) {
    const r = Math.hypot(dy, dz);
    let c = r > 4.6 ? (dz > 1 ? null : C.body) : r > 3.9 ? C.ring : C.disc;
    if (c === C.disc && Math.abs(dz) <= 2 && (Math.abs(dy) === 2 || (dz === 0 && Math.abs(dy) < 2))) c = C.h;
    if (c) box(xs, xs + 1, yc + dy, yc + dy, zc + dz, zc + dz, c);
  }
  const glow = new Map([[C.window, 1], [C.poster, GLOW_LAMP]]);
  // Hint sparkles (features/hints.js): the roundel's top, then the
  // shelter's roof corner and its front post (else the stele's middle and
  // the platform's far corner).
  const sparkles = [[xs + 1, yc, zc + 5], ...(shelter
    ? [[x1s + 2, ys - 1, z1s + 1], [x0s + 0.5, ys + 0.5, (top + 1 + z1s) / 2]]
    : [[xs + 1, ya - 0.5, b0 + 8], [2, sy - 1, top + 1]])];
  return { sx, sy, sz, vol, glow, panes, stele: [xs + 1, yc, zc + 5], sparkles };
}

function paneGeometry(panes) {
  const pos = [];
  for (const [a, b, c, d] of panes) pos.push(...a, ...b, ...c, ...a, ...c, ...d);
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
  g.computeVertexNormals();
  return g;
}

let cache = null;
function geometries() {
  if (cache) return cache;
  cache = [true, false].map((shelter) => {
    const v = stopVoxels(shelter);
    return { solid: busMesh(v), glass: v.panes.length ? paneGeometry(v.panes) : null, shell: voxelShell(v), v };
  });
  return cache;
}
const glassMat = new MeshLambertMaterial({ color: 0xb4d2e0, transparent: true, opacity: 0.32, depthWrite: false, side: DoubleSide });
const hoverMat = highlightMaterial();

/** A stop's 3D model: a Group whose origin is the kerb's road face at the
 *  middle of the platform, at ground height; it faces local +X along the
 *  road and +Z away from it (rotate it about Y). -> { rig, model (for
 *  picking), highlight, steleTop and sparkles (the hint points; local
 *  positions, metres-scaled), len (m) }. */
export function makeStop(mat, shelter) {
  const { solid, glass, shell, v } = geometries()[shelter ? 0 : 1];
  const sc = U / S; // world units per stop voxel
  const rig = new Group();
  const inner = new Group();
  inner.scale.setScalar(sc);
  inner.position.set((-v.sx / 2) * sc, -Z0 * sc, 0);
  const body = new Mesh(solid, mat);
  body.castShadow = body.receiveShadow = true;
  inner.add(body);
  if (glass) {
    const g = new Mesh(glass, glassMat);
    g.renderOrder = 1;
    inner.add(g);
  }
  const highlight = new Mesh(shell, hoverMat);
  highlight.scale.setScalar(sc);
  // voxelShell centres both footprint axes and starts at the volume's base.
  highlight.position.set(0, -Z0 * sc, (v.sy / 2) * sc);
  highlight.renderOrder = 3;
  highlight.visible = false;
  rig.add(inner, highlight);
  const local = ([x, y, z]) => [(x - v.sx / 2) * sc, (z - Z0) * sc, y * sc];
  return { rig, model: inner, highlight, steleTop: local(v.stele), sparkles: v.sparkles.map(local), len: v.sx / S, depth: v.sy / S, steleAt: (v.stele[0] - v.sx / 2) / S };
}
