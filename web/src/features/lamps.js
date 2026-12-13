// Street lamps at night: a halo around each lamp head and a pool of light on
// the ground below, both additive, faded in with the night. Two draw calls.
import { AdditiveBlending, BufferAttribute, BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshBasicMaterial, Points, PointsMaterial } from "three";
import { N, U, toWorld } from "../core/grid.js";
import { glowTexture } from "../render/sprites.js";

export function setupLamps(scene, meta, L) {
  const lamp = meta.pal.lamp, heads = [];
  for (const [i, j, z, c] of meta.props) {
    if (c === lamp && !heads.some((h) => Math.abs(h[0] - i) <= 2 && Math.abs(h[1] - j) <= 2 && Math.abs(h[2] - z) <= 3)) heads.push([i, j, z]);
  }
  if (!heads.length) return null;
  const group = new Group();
  group.visible = false;
  const hp = new Float32Array(heads.length * 3);
  heads.forEach(([i, j, z], k) => toWorld(i + 0.5, j + 0.5, z + 0.5).toArray(hp, k * 3));
  const hg = new BufferGeometry();
  hg.setAttribute("position", new BufferAttribute(hp, 3));
  const haloMat = new PointsMaterial({
    map: glowTexture([[0, "rgba(255,244,214,1)"], [0.22, "rgba(255,214,140,0.6)"], [1, "rgba(255,190,110,0)"]]),
    sizeAttenuation: false, transparent: true, depthWrite: false, blending: AdditiveBlending,
  });
  const halos = new Points(hg, haloMat);
  halos.renderOrder = 5;
  // Light pools: one quad per lamp on the terrain under it.
  const R = 6 * U, pp = [], uv = [], idx = [];
  heads.forEach(([i, j], k) => {
    const { x, y, z } = toWorld(i + 0.5, j + 0.5, L.terr[j * N + i] + 0.08);
    pp.push(x - R, y, z + R, x + R, y, z + R, x + R, y, z - R, x - R, y, z - R);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(k * 4, k * 4 + 1, k * 4 + 2, k * 4, k * 4 + 2, k * 4 + 3);
  });
  const pg = new BufferGeometry();
  pg.setAttribute("position", new Float32BufferAttribute(pp, 3));
  pg.setAttribute("uv", new Float32BufferAttribute(uv, 2));
  pg.setIndex(idx);
  const poolMat = new MeshBasicMaterial({
    map: glowTexture([[0, "rgba(255,210,140,0.9)"], [0.5, "rgba(255,190,110,0.35)"], [1, "rgba(255,170,90,0)"]]),
    transparent: true, depthWrite: false, blending: AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2,
  });
  const pools = new Mesh(pg, poolMat);
  pools.renderOrder = 1;
  group.add(pools, halos);
  scene.add(group);
  return {
    update(night, pxPerUnit) {
      group.visible = night > 0.02;
      if (!group.visible) return;
      haloMat.opacity = night;
      haloMat.size = Math.min(256, Math.max(6, 7 * U * pxPerUnit));
      poolMat.opacity = night * 0.7;
    },
  };
}
