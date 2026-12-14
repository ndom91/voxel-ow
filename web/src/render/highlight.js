// The hover highlight shared by landmarks and vehicles: a translucent orange
// shell, unlit and without fog, drawn over what it covers (polygon offset,
// no depth writes).
import { BufferGeometry, DoubleSide, Float32BufferAttribute, MeshBasicMaterial } from "three";

export const HL_HOVER = 0.32; // hovered (and a vehicle's Folgen? prompt)
export const HL_OPEN = 0.42; // a landmark's popover open, a vehicle being followed

/** A new highlight material at the given opacity. */
export function highlightMaterial(opacity = HL_HOVER) {
  return new MeshBasicMaterial({ color: 0xffb347, transparent: true, opacity, depthWrite: false, side: DoubleSide, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
}

/**
 * Shell over a voxel volume { sx, sy, sz, vol } (vol[(z * sy + y) * sx + x],
 * truthy = solid), grown by 1/k voxel on every side: the volume split k ways
 * per axis, dilated by one sub-voxel (a box, so faces stay flat) and meshed
 * as its outer faces. Local coords as busMesh (X = x, Y = z, Z = y), centred
 * like the vehicle meshes: X and Z on the footprint's middle, Y = 0 at the base.
 */
export function voxelShell({ sx, sy, sz, vol }, k = 1) {
  const nx = sx * k + 2, ny = sy * k + 2, nz = sz * k + 2; // one sub-voxel of margin around
  let s = new Uint8Array(nx * ny * nz);
  const at = (x, y, z) => (x >= 0 && y >= 0 && z >= 0 && x < nx && y < ny && z < nz ? s[(z * ny + y) * nx + x] : 0);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const ox = Math.floor((x - 1) / k), oy = Math.floor((y - 1) / k), oz = Math.floor((z - 1) / k);
    if (ox >= 0 && oy >= 0 && oz >= 0 && ox < sx && oy < sy && oz < sz && vol[(oz * sy + oy) * sx + ox]) s[(z * ny + y) * nx + x] = 1;
  }
  // Box dilation by one, one axis at a time.
  for (const [dx, dy, dz] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const d = new Uint8Array(s.length);
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      d[(z * ny + y) * nx + x] = at(x, y, z) | at(x - dx, y - dy, z - dz) | at(x + dx, y + dy, z + dz);
    }
    s = d;
  }
  // Outer faces, in sub-voxels; corners (a, b) along the face's two tangents.
  const pos = [];
  const P = (x, y, z) => [(x - 1) / k - sx / 2, (z - 1) / k, (y - 1) / k - sy / 2];
  const quad = (a, b, c, e) => pos.push(...a, ...b, ...c, ...a, ...c, ...e);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    if (!at(x, y, z)) continue;
    if (!at(x + 1, y, z)) quad(P(x + 1, y, z), P(x + 1, y + 1, z), P(x + 1, y + 1, z + 1), P(x + 1, y, z + 1));
    if (!at(x - 1, y, z)) quad(P(x, y, z), P(x, y, z + 1), P(x, y + 1, z + 1), P(x, y + 1, z));
    if (!at(x, y + 1, z)) quad(P(x, y + 1, z), P(x, y + 1, z + 1), P(x + 1, y + 1, z + 1), P(x + 1, y + 1, z));
    if (!at(x, y - 1, z)) quad(P(x, y, z), P(x + 1, y, z), P(x + 1, y, z + 1), P(x, y, z + 1));
    if (!at(x, y, z + 1)) quad(P(x, y, z + 1), P(x + 1, y, z + 1), P(x + 1, y + 1, z + 1), P(x, y + 1, z + 1));
    if (!at(x, y, z - 1)) quad(P(x, y, z), P(x, y + 1, z), P(x + 1, y + 1, z), P(x + 1, y, z));
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.computeBoundingSphere();
  return g;
}
