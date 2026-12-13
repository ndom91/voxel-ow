// The voxel city bus, meshed for the shared voxel material, plus its
// head/tail-light glow overlay.
import { BufferAttribute, BufferGeometry } from "three";
import { U, vox } from "../../core/grid.js";
import { GLOW_LAMP } from "../../render/mesher.js";

// A ~12 x 2.55 x 3.1 m city bus as a voxel volume: x along the bus (x = 0 at
// the rear, front at +x), y across (y = sy - 1 is the right/door side), z up.
// Returns { sx, sy, sz, vol, lit, glow } with vol[(z * sy + y) * sx + x] =
// [r, g, b] or null.
export function busVoxels(accent) {
  const sx = vox(12), sy = Math.max(3, vox(2.55)), sh = Math.max(3, vox(3.0)), sz = sh + 1;
  const C = {
    body: [238, 240, 238], roof: [218, 222, 224], glass: [40, 52, 66], door: [30, 37, 46],
    under: [58, 60, 64], wheel: [22, 22, 24], ac: [122, 128, 134], sign: [255, 184, 36],
    head: [255, 246, 214], tail: [196, 28, 28],
  };
  const vol = new Array(sx * sy * sz).fill(null);
  const set = (x, y, z, c) => { if (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz) vol[(z * sy + y) * sx + x] = c; };
  const ww = vox(1.0); // wheel diameter
  const front = sx - vox(2.7), rear = front - vox(5.9); // axle centres, from the front overhang and wheelbase
  const isWheel = (x) => Math.abs(x + 0.5 - front) <= ww / 2 || Math.abs(x + 0.5 - rear) <= ww / 2;
  const dw = vox(1.2); // door width
  const doors = [[sx - 1 - dw, sx - 1], [Math.round(sx / 2) - Math.ceil(dw / 2), Math.round(sx / 2) - Math.ceil(dw / 2) + dw]];
  const isDoor = (x) => doors.some(([a, b]) => x >= a && x < b);
  const zWinLo = Math.max(1, Math.round(U)), zWinHi = sh - 2; // window band (from 1 m up), inclusive
  const pillar = vox(2.4);
  for (let z = 0; z < sh; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
    const side = y === 0 || y === sy - 1, end = x === 0 || x === sx - 1, corner = side && end;
    let c = C.body;
    if (z === 0) {
      // Wheels on the outer columns, underbody set in, bumpers at the ends.
      if (side && !end) c = isWheel(x) ? C.wheel : null;
      else c = C.under;
    } else if (z === sh - 1) {
      c = side ? accent : C.roof; // line colour along the roof edges reads from above
    } else if (z < zWinLo) {
      // Skirt: the line's accent colour, wheel tops in the arches, lights.
      c = side && !end && isWheel(x) && z === 1 ? C.wheel : accent;
      if (corner) c = x === 0 ? C.tail : C.head;
      else if (side && y === sy - 1 && isDoor(x) && !end) c = C.door;
    } else {
      if (x === sx - 1) {
        // Front: windscreen, destination sign on top.
        c = z === zWinHi ? (corner ? C.body : C.sign) : C.glass;
      } else if (x === 0) {
        c = z === zWinHi ? (corner ? C.body : C.sign) : z === zWinHi - 1 && !corner ? C.glass : C.body;
      } else if (side) {
        if (y === sy - 1 && isDoor(x)) c = C.door;
        else c = x % pillar === 0 && x > 1 && x < sx - 2 ? C.body : C.glass;
      }
    }
    set(x, y, z, c);
  }
  // Roof: air-conditioning unit and a smaller box over the engine at the rear.
  for (let y = 1; y < sy - 1; y++) {
    for (let x = Math.round(sx * 0.42); x < Math.round(sx * 0.68); x++) set(x, y, sh, C.ac);
    for (let x = 1; x < 1 + vox(1.5); x++) set(x, y, sh, C.under);
  }
  // Head- and tail-light voxels, for the glow overlay.
  const lit = new Map([[C.head, "head"], [C.tail, "tail"]]);
  // Glow class for the shared voxel material's night emission (colour alpha
  // bits 3..7): lamp white, always on at night; 1 = warm window light, on
  // whenever any windows are lit (keeps the amber sign amber).
  const glow = new Map([[C.head, GLOW_LAMP], [C.sign, 1], [C.tail, 1], [C.glass, 1]]);
  return { sx, sy, sz, vol, lit, glow };
}

// Night glow overlay for a bus volume: quads hovering just off the ±X faces of
// the head- and tail-light voxels, unlit and additive. (The destination sign
// glows via the material's window light.)
export function busGlowGeometry({ sx, sy, sz, vol, lit }) {
  const COL = { head: [255, 250, 225], tail: [255, 40, 30] };
  const pos = [], col = [];
  const eps = 0.04;
  for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (const x of [0, sx - 1]) {
    const role = lit.get(vol[(z * sy + y) * sx + x]);
    if (!role) continue;
    const front = x === sx - 1, X = front ? sx + eps : -eps;
    // Counter-clockwise seen from outside.
    const q = front ? [[X, z, y], [X, z + 1, y], [X, z + 1, y + 1], [X, z, y + 1]] : [[X, z, y + 1], [X, z + 1, y + 1], [X, z + 1, y], [X, z, y]];
    for (const p of q) { pos.push(...p); col.push(...COL[role]); }
  }
  const quads = pos.length / 12;
  const idx = new Uint16Array(quads * 6);
  for (let k = 0; k < quads; k++) idx.set([k * 4, k * 4 + 1, k * 4 + 2, k * 4, k * 4 + 2, k * 4 + 3], k * 6);
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute("color", new BufferAttribute(new Uint8Array(col), 3, true));
  g.setIndex(new BufferAttribute(idx, 1));
  return g;
}

// Culled-face mesh of a voxel volume in the shared voxel material's vertex
// layout: colour alpha = face index (0 +X, 1 -X, 2 -Z, 3 +Z, 4 +Y, 5 -Y), which
// the material turns into the normal, | glow class << 3 (night emission).
// Local coords: X = x, Y = z, Z = y, voxel corners on integers so the
// material's per-voxel edge shading lines up.
export function busMesh({ sx, sy, sz, vol, glow }) {
  const at = (x, y, z) => (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz ? vol[(z * sy + y) * sx + x] : null);
  // Per face: neighbour step (x, y, z), base offset, tangents u, v in (X, Y, Z) with u x v = normal.
  const FACES = [
    { f: 0, d: [1, 0, 0], o: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
    { f: 1, d: [-1, 0, 0], o: [0, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
    { f: 3, d: [0, 1, 0], o: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
    { f: 2, d: [0, -1, 0], o: [0, 0, 0], u: [0, 1, 0], v: [1, 0, 0] },
    { f: 4, d: [0, 0, 1], o: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
    { f: 5, d: [0, 0, -1], o: [0, 0, 0], u: [1, 0, 0], v: [0, 0, 1] },
  ];
  const pos = [], col = [];
  for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
    const c = at(x, y, z);
    if (!c) continue;
    for (const F of FACES) {
      if (at(x + F.d[0], y + F.d[1], z + F.d[2])) continue;
      const bx = x + F.o[0], by = z + F.o[1], bz = y + F.o[2];
      for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
        pos.push(bx + a * F.u[0] + b * F.v[0], by + a * F.u[1] + b * F.v[1], bz + a * F.u[2] + b * F.v[2]);
        col.push(c[0], c[1], c[2], F.f | ((glow.get(c) || 0) << 3));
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
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}
