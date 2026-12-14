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

/** Umbrella canopies in rain (instance colours, sRGB 0..255). */
export const UMBRELLA_COLORS = [
  [204, 44, 44], [40, 84, 170], [236, 196, 52], [34, 36, 40], [44, 132, 92], [222, 104, 150], [240, 240, 232], [236, 120, 40],
];

// A ~1.75 m figure, 2 voxels deep (x, facing +x) and 3 wide; pose 0 stands,
// pose 1 is mid-stride. With an umbrella: a dark coat, and an open canopy
// (the instance colour) over the head on a shaft from the right shoulder.
export function pedVoxels(pose, umbrella = false) {
  const C = { shoe: [52, 40, 34], legs: [52, 60, 82], skin: [232, 186, 150], hair: [86, 60, 40], coat: [62, 70, 84], shaft: [40, 40, 44] };
  // The umbrella needs a wider volume; the figure stays centred in it.
  const { sx, sy, sz, vol, set: put } = umbrella ? volume(6, 5, 11) : volume(2, 3, 7);
  const ox = umbrella ? 2 : 0, oy = umbrella ? 1 : 0;
  const set = (x, y, z, c) => put(x + ox, y + oy, z, c);
  const body = umbrella ? C.coat : SLOT;
  for (const y of [0, 2]) {
    for (let x = 0; x < 2; x++) {
      // Stride: left leg forward, right leg back at the feet.
      const foot = pose === 0 || (y === 0 ? x === 1 : x === 0);
      if (foot) set(x, y, 0, C.shoe);
      set(x, y, 1, C.legs);
    }
  }
  for (let x = 0; x < 2; x++) for (let y = 0; y < 3; y++) {
    set(x, y, 2, umbrella ? C.coat : C.legs);
    set(x, y, 3, body);
    set(x, y, 4, body);
  }
  set(1, 1, 5, C.skin); set(0, 1, 5, C.hair);
  set(1, 1, 6, C.hair); set(0, 1, 6, C.hair);
  if (umbrella) {
    for (let z = 5; z <= 8; z++) put(3, 3, z, C.shaft);
    // Canopy: a 6 x 5 ring without corners at z 9, a 4 x 3 dome at z 10,
    // and rib tips dropping to z 8 next to the cut corners.
    for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) {
      const ex = x === 0 || x === sx - 1, ey = y === 0 || y === sy - 1;
      if (!(ex && ey)) put(x, y, 9, SLOT);
      if (!ex && !ey) put(x, y, 10, SLOT);
      const nx = x === 1 || x === sx - 2, ny = y === 1 || y === sy - 2;
      if ((ex && ny) || (ey && nx)) put(x, y, 8, SLOT);
    }
  }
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
