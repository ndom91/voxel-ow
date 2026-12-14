// Street prop models at the moving cars' 0.25 m voxel scale (traffic/models.js),
// meshed for the shared voxel material. Local frame as there: x along the
// prop, y across (y = 0 is the front, the side people face from), z up.
import { BufferAttribute, BufferGeometry } from "three";
import { carVoxels } from "../traffic/models.js";

/** Parked-car body colours (handoff: blue, red, white, anthracite), sRGB 0..255. */
export const PARKED_COLORS = [[63, 111, 176], [200, 85, 61], [228, 228, 224], [47, 52, 71]];
const WINDOW = [159, 192, 224]; // #9fc0e0
const GLASS = [40, 52, 66]; // carVoxels' glass, swapped for the handoff window colour

function volume(sx, sy, sz) {
  const vol = new Array(sx * sy * sz).fill(null);
  const set = (x, y, z, c) => { vol[(z * sy + y) * sx + x] = c; };
  return { sx, sy, sz, vol, set };
}

/** The moving car (white voxels take the instance colour), with light-blue
 *  windows and no lamp glow: parked cars stay dark at night. */
export function parkedCarVoxels() {
  const v = carVoxels();
  const same = (c, d) => c && c[0] === d[0] && c[1] === d[1] && c[2] === d[2];
  return { ...v, vol: v.vol.map((c) => (same(c, GLASS) ? WINDOW : c)), glow: new Map() };
}

/** Snow on a parked car's roof: one voxel over each column of the highest
 *  layer, in snow white (not pure white, which would take the body colour). */
export function carSnowVoxels() {
  const { sx, sy, sz, vol } = carVoxels();
  let zt = -1;
  for (let k = 0; k < vol.length; k++) if (vol[k]) zt = Math.max(zt, Math.floor(k / (sx * sy)));
  const out = volume(sx, sy, zt + 2), snow = [238, 241, 244];
  for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) if (vol[(zt * sy + y) * sx + x]) out.set(x, y, zt + 1, snow);
  return { ...out, glow: new Map() };
}

/** A 1.5 x 0.5 m park bench (#8a6239): four legs, the seat at 0.5 m and a
 *  backrest along the back (y = 1). */
export function benchVoxels() {
  const wood = [138, 98, 57], leg = [92, 64, 38];
  const { sx, sy, sz, vol, set } = volume(6, 2, 4);
  for (const x of [0, sx - 1]) for (let y = 0; y < sy; y++) set(x, y, 0, leg);
  for (let x = 0; x < sx; x++) {
    for (let y = 0; y < sy; y++) set(x, y, 1, wood);
    set(x, 1, 3, wood);
  }
  for (const x of [0, sx - 1]) set(x, 1, 2, leg); // backrest posts
  return { sx, sy, sz, vol, glow: new Map() };
}

/** A Deutsche Post letter box (#f1c232), 0.75 x 0.5 x 1.25 m, on a short
 *  grey post, with the slot on the front (y = 0). */
export function postBoxVoxels() {
  const yellow = [241, 194, 50], post = [107, 107, 112], slot = [40, 40, 44];
  const { sx, sy, sz, vol, set } = volume(3, 2, 5);
  set(1, 0, 0, post); set(1, 1, 0, post);
  for (let z = 1; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) set(x, y, z, yellow);
  set(1, 0, 3, slot);
  return { sx, sy, sz, vol, glow: new Map() };
}

/** SNOWMAN_VOXEL_M voxels: a snowman about 1.5 m tall (three stacked balls
 *  under a hat in the winter board's orange-brown), coal eyes and buttons and
 *  a carrot nose on the front (y = 0). */
export const SNOWMAN_VOXEL_M = 0.125;
export function snowmanVoxels() {
  const snow = [238, 241, 244], shade = [214, 221, 232], coal = [34, 34, 40], carrot = [232, 122, 40], hat = [184, 112, 44];
  const { sx, sy, sz, vol, set } = volume(7, 7, 14);
  const c = 3.5;
  // Balls: [centre z, radius] in voxels; the lower half of each a shade darker.
  for (const [cz, r] of [[2.7, 2.9], [6.7, 2.1], [9.7, 1.75]]) {
    for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
      if (Math.hypot(x + 0.5 - c, y + 0.5 - c, z + 0.5 - cz) <= r) set(x, y, z, z + 0.5 < cz - r * 0.45 ? shade : snow);
    }
  }
  // Front-most voxel of column (x, z) recoloured.
  const front = (x, z, col) => { for (let y = 0; y < sy; y++) if (vol[(z * sy + y) * sx + x]) { set(x, y, z, col); return y; } return -1; };
  front(2, 10, coal); front(4, 10, coal);
  const ny = front(3, 9, carrot);
  if (ny > 0) set(3, ny - 1, 9, carrot);
  front(3, 7, coal); front(3, 5, coal);
  for (let y = 1; y < 6; y++) for (let x = 1; x < 6; x++) set(x, y, 11, hat); // brim
  for (let z = 12; z < sz; z++) for (let y = 2; y < 5; y++) for (let x = 2; x < 5; x++) set(x, y, z, hat);
  return { sx, sy, sz, vol, glow: new Map() };
}

// busMesh's faces (buses/model.js): neighbour step in the volume (x, y, z),
// base offset and tangents u, v in output (X, Y, Z) = (x, z, y), u x v = normal.
const FACES = [
  { f: 0, d: [1, 0, 0], o: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
  { f: 1, d: [-1, 0, 0], o: [0, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
  { f: 3, d: [0, 1, 0], o: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
  { f: 2, d: [0, -1, 0], o: [0, 0, 0], u: [0, 1, 0], v: [1, 0, 0] },
  { f: 4, d: [0, 0, 1], o: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
  { f: 5, d: [0, 0, -1], o: [0, 0, 0], u: [1, 0, 0], v: [0, 0, 1] },
];
const axis = (a) => a.indexOf(1);

/** busMesh with greedy merging: same-colour faces in a plane become one
 *  quad (the voxel shader draws the block edges from the position, so it
 *  looks the same), centred on the ground footprint like centredMesh. A
 *  parked car drops from ~900 to ~200 triangles. */
export function greedyMesh({ sx, sy, sz, vol, glow }) {
  const at = (x, y, z) => (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz ? vol[(z * sy + y) * sx + x] : null);
  const pos = [], col = [];
  const same = (a, b) => a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && (glow.get(a) || 0) === (glow.get(b) || 0);
  for (const F of FACES) {
    const ua = axis(F.u), va = axis(F.v), na = 3 - ua - va;
    const planes = new Map(); // plane coordinate -> Map("u,v" -> colour)
    for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
      const c = at(x, y, z);
      if (!c || at(x + F.d[0], y + F.d[1], z + F.d[2])) continue;
      const B = [x + F.o[0], z + F.o[1], y + F.o[2]];
      if (!planes.has(B[na])) planes.set(B[na], new Map());
      planes.get(B[na]).set(`${B[ua]},${B[va]}`, c);
    }
    for (const [w, cells] of planes) {
      const keys = [...cells.keys()].map((k) => k.split(",").map(Number)).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
      const done = new Set();
      for (const [u0, v0] of keys) {
        const c = cells.get(`${u0},${v0}`);
        if (done.has(`${u0},${v0}`)) continue;
        const free = (u, v) => !done.has(`${u},${v}`) && same(cells.get(`${u},${v}`), c);
        let nu = 1, nv = 1;
        while (free(u0 + nu, v0)) nu++;
        for (;;) {
          let row = true;
          for (let k = 0; k < nu && row; k++) row = free(u0 + k, v0 + nv);
          if (!row) break;
          nv++;
        }
        for (let b = 0; b < nv; b++) for (let a = 0; a < nu; a++) done.add(`${u0 + a},${v0 + b}`);
        const B = [0, 0, 0];
        B[ua] = u0; B[va] = v0; B[na] = w;
        for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
          pos.push(B[0] + a * nu * F.u[0] + b * nv * F.v[0], B[1] + a * nu * F.u[1] + b * nv * F.v[1], B[2] + a * nu * F.u[2] + b * nv * F.v[2]);
          col.push(c[0], c[1], c[2], F.f | ((glow.get(c) || 0) << 3));
        }
      }
    }
  }
  const quads = pos.length / 12;
  const idx = new Uint16Array(quads * 6);
  for (let q = 0; q < quads; q++) idx.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute("color", new BufferAttribute(new Uint8Array(col), 4, true));
  g.setIndex(new BufferAttribute(idx, 1));
  g.translate(-sx / 2, 0, -sy / 2);
  g.computeBoundingSphere();
  return g;
}
