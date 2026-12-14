// Voxel cars and pedestrians at 0.25 m per voxel, meshed for the shared voxel
// material by the bus mesher. Pure white voxels are the per-instance colour
// slot (car body, shirt): trafficMaterial multiplies only those by the
// instance colour, so one InstancedMesh carries every colour.
import { busGlowGeometry, busMesh } from "../buses/model.js";
import { GLOW_LAMP } from "../../render/mesher.js";

export const VOXEL_M = 0.25;
const SLOT = [255, 255, 255];

/** Body colours (instance colours, sRGB 0..255). */
export const CAR_COLORS = [
  [196, 38, 34], [34, 74, 150], [178, 182, 186], [40, 42, 46],
  [236, 236, 230], [44, 96, 64], [226, 176, 40], [120, 132, 146], [92, 40, 60],
];
export const SHIRT_COLORS = [
  [204, 60, 52], [52, 104, 186], [236, 196, 64], [72, 140, 84],
  [232, 232, 226], [148, 84, 160], [236, 132, 52], [60, 64, 72],
];

function volume(sx, sy, sz) {
  const vol = new Array(sx * sy * sz).fill(null);
  const set = (x, y, z, c) => { if (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz) vol[(z * sy + y) * sx + x] = c; };
  return { sx, sy, sz, vol, set };
}

// A ~4.0 x 1.75 x 1.5 m hatchback: x along the car (front at +x), y across,
// z up. -> { sx, sy, sz, vol, lit, glow }
export function carVoxels() {
  const C = {
    glass: [40, 52, 66], wheel: [22, 22, 24], under: [58, 60, 64], grille: [44, 46, 50],
    head: [255, 246, 214], tail: [196, 28, 28],
  };
  const { sx, sy, sz, vol, set } = volume(16, 7, 6);
  const wheelX = (x) => (x >= 2 && x <= 4) || (x >= 11 && x <= 13);
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) {
    const side = y === 0 || y === sy - 1;
    // z0: wheels on the sides, underbody between.
    if (side) { if (wheelX(x)) set(x, y, 0, C.wheel); } else if (x >= 1 && x <= sx - 2) set(x, y, 0, C.under);
    // z1: wheel tops in the arches, body.
    set(x, y, 1, side && wheelX(x) ? C.wheel : SLOT);
    // z2: belt line, lights and grille at the ends.
    let c = SLOT;
    if (x === sx - 1) c = y === 1 || y === sy - 2 ? C.head : side ? SLOT : C.grille;
    else if (x === 0 && (y === 1 || y === sy - 2)) c = C.tail;
    set(x, y, 2, c);
  }
  // Cabin: z3 x 3..12, z4 x 4..11 (sloped screens), pillars in body colour.
  for (const [z, x0, x1] of [[3, 3, 12], [4, 4, 11]]) {
    for (let x = x0; x <= x1; x++) for (let y = 0; y < sy; y++) {
      const side = y === 0 || y === sy - 1, end = x === x0 || x === x1;
      let c = SLOT;
      if (end) c = side ? SLOT : C.glass;
      else if (side) c = x === 7 ? SLOT : C.glass; // B pillar
      set(x, y, z, c);
    }
  }
  for (let x = 5; x <= 10; x++) for (let y = 1; y < sy - 1; y++) set(x, y, 5, SLOT);
  const lit = new Map([[C.head, "head"], [C.tail, "tail"]]);
  // Headlights: lamp emission. Taillights stay red (the additive overlay
  // makes them glow); window light would wash them out to pink.
  const glow = new Map([[C.head, GLOW_LAMP]]);
  return { sx, sy, sz, vol, lit, glow };
}

// A ~1.75 m figure, 2 voxels deep (x, facing +x) and 3 wide; pose 0 stands,
// pose 1 is mid-stride.
export function pedVoxels(pose) {
  const C = { shoe: [52, 40, 34], legs: [52, 60, 82], skin: [232, 186, 150], hair: [86, 60, 40] };
  const { sx, sy, sz, vol, set } = volume(2, 3, 7);
  for (const y of [0, 2]) {
    for (let x = 0; x < sx; x++) {
      // Stride: left leg forward, right leg back at the feet.
      const foot = pose === 0 || (y === 0 ? x === 1 : x === 0);
      if (foot) set(x, y, 0, C.shoe);
      set(x, y, 1, C.legs);
    }
  }
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) {
    set(x, y, 2, C.legs);
    set(x, y, 3, SLOT);
    set(x, y, 4, SLOT);
  }
  set(1, 1, 5, C.skin); set(0, 1, 5, C.hair);
  set(1, 1, 6, C.hair); set(0, 1, 6, C.hair);
  return { sx, sy, sz, vol, lit: new Map(), glow: new Map() };
}

/** Geometry centred on its ground footprint (origin at the middle of the base). */
export function centredMesh(vox) {
  const g = busMesh(vox);
  g.translate(-vox.sx / 2, 0, -vox.sy / 2);
  g.computeBoundingSphere();
  return g;
}

export function centredGlow(vox) {
  const g = busGlowGeometry(vox);
  g.translate(-vox.sx / 2, 0, -vox.sy / 2);
  return g;
}
