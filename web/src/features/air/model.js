// The voxel airliner for the planes overhead, its contrails and its night
// lights. One InstancedMesh each for the body and the airline stripe (the
// stripe takes the instance colour), one for all contrail voxels, and three
// glow sprites per plane. Nothing casts shadows; nothing fogs (the planes
// fly in front of the haze).
import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedMesh,
  Matrix4, MeshBasicMaterial, MeshLambertMaterial, Quaternion, SRGBColorSpace, Sprite, SpriteMaterial, Vector3,
} from "three";
import { glowTexture } from "../../render/sprites.js";

export const MAX_PLANES = 4;
const TRAIL_MAX = 2 * 64; // voxels per plane: two trails

// Model voxels are 1 m; X along the plane (nose +X), Y up, Z across with
// the right (starboard, green) wing at +Z. Origin: the volume's centre.
const C = {
  body: [223, 227, 234], wing: [196, 202, 212], engine: [150, 157, 170], glass: [47, 52, 71],
  red: [212, 70, 58], green: [80, 176, 92], white: [250, 250, 244],
};
const STRIPE = "stripe";
export const SIZE = { sx: 24, sy: 9, sz: 25 }; // 25 m span
export const SPAN_M = 25;

function planeVoxels() {
  const { sx, sy, sz } = SIZE, mid = (sz - 1) / 2;
  const vol = new Map();
  const set = (x, y, z, c) => { if (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz) vol.set(`${x},${y},${z}`, c); };
  const at = (x, y, z) => vol.get(`${x},${y},${z}`);
  // Fuselage: 3 x 3 from x 2 to 22, tapering at both ends.
  for (let x = 2; x <= 22; x++) for (let y = 1; y <= 3; y++) for (let w = -1; w <= 1; w++) set(x, y, mid + w, C.body);
  for (let w = -1; w <= 1; w++) set(22, 3, mid + w, C.glass); // windscreen
  set(23, 1, mid, C.body); set(23, 2, mid, C.body);
  for (let w = -1; w <= 1; w++) { set(1, 2, mid + w, C.body); set(1, 3, mid + w, C.body); }
  set(0, 3, mid, C.body);
  // The airline stripe along both sides.
  for (let x = 4; x <= 20; x++) { set(x, 2, mid - 1, STRIPE); set(x, 2, mid + 1, STRIPE); }
  // Swept low wings, tips at the span's ends.
  for (let s = 2; s <= 12; s++) {
    const front = 14 - Math.round((s - 2) * 0.55), chord = Math.max(2, 6 - Math.round((s - 2) * 0.4));
    for (let x = front - chord + 1; x <= front; x++) for (const side of [-1, 1]) set(x, 1, mid + side * s, C.wing);
  }
  // Engines under the wings.
  for (const side of [-1, 1]) for (let x = 12; x <= 15; x++) for (const s of [4, 5]) set(x, 0, mid + side * s, C.engine);
  // Tailplane and fin.
  for (let s = 2; s <= 6; s++) {
    const front = 5 - Math.round((s - 2) * 0.6), chord = Math.max(2, 3 - Math.round((s - 2) * 0.3));
    for (let x = front - chord + 1; x <= front; x++) for (const side of [-1, 1]) set(x, 3, mid + side * s, C.wing);
  }
  for (let h = 0; h <= 4; h++) for (let x = Math.round(h * 0.3); x <= 5 - Math.round(h * 0.75); x++) set(x, 4 + h, mid, C.body);
  // Navigation lights: red left tip, green right tip, white tail.
  const tipFront = 14 - Math.round(10 * 0.55);
  set(tipFront, 1, 0, C.red); set(tipFront, 1, sz - 1, C.green);
  set(0, 8, mid, C.white);
  return { vol, at, sx, sy, sz, tipX: tipFront };
}

// Vertex colours are read as linear; the palette above is sRGB.
const srgbToLinear = (c) => c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });

// Culled faces of the voxels that pass keep(colour), with normals, centred
// on the volume. White vertex colour for the stripe (instance colour tints it).
function voxelGeometry(V, keep) {
  const FACES = [
    { n: [1, 0, 0], c: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] },
    { n: [-1, 0, 0], c: [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]] },
    { n: [0, 1, 0], c: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]] },
    { n: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
    { n: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
    { n: [0, 0, -1], c: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]] },
  ];
  const pos = [], nrm = [], col = [], idx = [];
  const ox = V.sx / 2, oy = V.sy / 2, oz = V.sz / 2;
  for (const [key, c] of V.vol) {
    if (!keep(c)) continue;
    const [x, y, z] = key.split(",").map(Number);
    const rgb = c === STRIPE ? [1, 1, 1] : srgbToLinear(c);
    for (const F of FACES) {
      if (V.at(x + F.n[0], y + F.n[1], z + F.n[2])) continue;
      const b = pos.length / 3;
      for (const [a, bb, cc] of F.c) { pos.push(x + a - ox, y + bb - oy, z + cc - oz); nrm.push(...F.n); col.push(...rgb); }
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute("normal", new BufferAttribute(new Float32Array(nrm), 3));
  g.setAttribute("color", new BufferAttribute(new Float32Array(col), 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/** Meshes for up to MAX_PLANES planes. `unit`: world units per metre.
 *  -> { group, begin(), plane(k, pose), trail(pose, trail), end(night, t), hide() }:
 *  per frame, begin(), then plane() and trail() per visible plane, then end(). */
export function createPlaneMeshes(unit) {
  const V = planeVoxels();
  const lambert = new MeshLambertMaterial({ vertexColors: true, fog: false });
  // At night the scene's dim light leaves the body black against the sky: a
  // cool moonlit glow, scaled by night, keeps its silhouette.
  const NIGHT_GLOW = new Color(0x3a4258);
  const body = new InstancedMesh(voxelGeometry(V, (c) => c !== STRIPE), lambert, MAX_PLANES);
  const stripe = new InstancedMesh(voxelGeometry(V, (c) => c === STRIPE), lambert, MAX_PLANES);
  stripe.instanceColor = new InstancedBufferAttribute(new Float32Array(MAX_PLANES * 3).fill(1), 3);
  const trailMat = new MeshBasicMaterial({ color: 0xf6f8fb, transparent: true, opacity: 0.85, depthWrite: false, fog: false });
  const trails = new InstancedMesh(new BoxGeometry(1, 1, 1), trailMat, MAX_PLANES * TRAIL_MAX);
  for (const m of [body, stripe, trails]) {
    m.frustumCulled = false; // instances move every frame; the geometry's sphere would be stale
    m.instanceMatrix.setUsage(DynamicDrawUsage);
    m.count = 0;
  }
  trails.renderOrder = 2;
  const glowTex = glowTexture([[0, "rgba(255,255,255,1)"], [0.25, "rgba(255,255,255,0.55)"], [1, "rgba(255,255,255,0)"]]);
  const spriteMat = (hex) => new SpriteMaterial({ map: glowTex, color: hex, blending: AdditiveBlending, transparent: true, depthWrite: false, fog: false });
  const lightMats = [spriteMat(0xff3a2a), spriteMat(0x48ff6a), spriteMat(0xffffff)];
  const lights = [];
  const group = new Group();
  group.add(body, stripe, trails);
  for (let k = 0; k < MAX_PLANES; k++) {
    const set = lightMats.map((m) => { const s = new Sprite(m); s.visible = false; s.renderOrder = 4; group.add(s); return s; });
    lights.push(set);
  }

  const M = new Matrix4(), Q = new Quaternion(), QB = new Quaternion(), P = new Vector3(), S = new Vector3(), up = new Vector3(0, 1, 0), tmp = new Vector3(), col = new Color();
  // Local light points (model metres): left tip, right tip, fin top.
  const LP = [[V.tipX + 0.5 - V.sx / 2, 1.5 - V.sy / 2, -V.sz / 2 - 0.3], [V.tipX + 0.5 - V.sx / 2, 1.5 - V.sy / 2, V.sz / 2 + 0.3], [0.5 - V.sx / 2, 9 - V.sy / 2, 0]];
  let n = 0, nt = 0;
  const used = new Set();
  return {
    group,
    begin() { n = 0; nt = 0; used.clear(); },
    /** pose: { x, y, z (world), yaw (radians about Y; 0 = nose along +X), bank, scale (0..1),
     *  color ([r, g, b] 0..255 or null), lights: { night 0..1, strobe 0..1, px (world units per screen px) } } */
    plane(k, p) {
      Q.setFromAxisAngle(up, p.yaw);
      if (p.bank) Q.multiply(QB.setFromAxisAngle(tmp.set(1, 0, 0), p.bank));
      S.setScalar(unit * Math.max(1e-3, p.scale));
      M.compose(P.set(p.x, p.y, p.z), Q, S);
      body.setMatrixAt(n, M);
      stripe.setMatrixAt(n, M);
      const [r, g, b] = (p.color || [47, 52, 71]).map((v) => v / 255);
      col.setRGB(r, g, b, SRGBColorSpace);
      stripe.instanceColor.setXYZ(n, col.r, col.g, col.b);
      n++;
      used.add(k);
      const L = lights[k], night = p.lights.night;
      lambert.emissive.copy(NIGHT_GLOW).multiplyScalar(night);
      for (let q = 0; q < 3; q++) {
        const s = L[q];
        const on = night > 0.02 && p.scale > 0.3 && (q < 2 || p.lights.strobe > 0);
        s.visible = on;
        if (!on) continue;
        s.position.set(...LP[q]).multiplyScalar(unit * p.scale).applyQuaternion(Q).add(P);
        const size = Math.max(3 * unit, 22 * p.lights.px) * (q === 2 ? 1.2 : 1);
        s.scale.set(size, size, 1);
        s.material.opacity = Math.min(1, night * 1.2);
      }
    },
    /** Contrail blocks behind a plane: pts [[x, y, z, thickness m], ...] (world
     *  position), each `length` world units long along yaw. */
    trail(pts, yaw, length) {
      Q.setFromAxisAngle(up, yaw);
      for (const [x, y, z, f] of pts) {
        if (nt >= MAX_PLANES * TRAIL_MAX) break;
        M.compose(P.set(x, y, z), Q, S.set(length, unit * f, unit * f));
        trails.setMatrixAt(nt++, M);
      }
    },
    end() {
      body.count = stripe.count = n;
      trails.count = nt;
      body.instanceMatrix.needsUpdate = stripe.instanceMatrix.needsUpdate = trails.instanceMatrix.needsUpdate = true;
      stripe.instanceColor.needsUpdate = true;
      for (let k = 0; k < MAX_PLANES; k++) if (!used.has(k)) for (const s of lights[k]) s.visible = false;
      group.visible = n > 0;
    },
    hide() { this.begin(); this.end(); },
  };
}
