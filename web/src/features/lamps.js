// Street lamps at dusk and night: a halo around each lamp head and a warm
// pool of light on the ground below, faint at dusk and full at night. The
// pools are one merged mesh of per-cell quads lying on the column tops, so
// they follow the terrain and step per voxel like the rest of the scene; a
// tiny lift plus polygon offset keeps them off the faces they cover. Two
// draw calls, both hidden by day.
import { AdditiveBlending, BufferAttribute, BufferGeometry, Color, Group, Mesh, MeshBasicMaterial, Points, PointsMaterial } from "three";
import { N, U, inGrid, toWorld } from "../core/grid.js";
import { glowTexture } from "../render/sprites.js";

const POOL_M = 2.4; // pool radius, metres
const POOL_RGB = new Color(0xf6d68c).toArray(); // linear, like vertex colours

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
    map: glowTexture([[0, "rgba(255,240,200,1)"], [0.2, "rgba(255,210,130,0.55)"], [1, "rgba(255,186,100,0)"]]),
    sizeAttenuation: false, transparent: true, depthWrite: false, blending: AdditiveBlending, fog: false,
  });
  const halos = new Points(hg, haloMat);
  halos.renderOrder = 5;

  // Pool strength per cell: the strongest lamp's falloff, on column tops
  // well below the lamp head (ground, low walls, hedges).
  const R = POOL_M * U, r = Math.ceil(R), cells = new Map();
  for (const [hi, hj, hz] of heads) {
    for (let j = hj - r; j <= hj + r; j++) {
      for (let i = hi - r; i <= hi + r; i++) {
        const d = Math.hypot(i - hi, j - hj);
        if (d > R || !inGrid(i, j)) continue;
        const k = j * N + i, h = Math.max(L.terr[k], L.top[k]);
        if (h > hz - 2 * U) continue;
        const a = Math.min(1, 1.25 * (1 - d / R)) ** 1.2;
        if (a > (cells.get(k)?.a ?? 0)) cells.set(k, { i, j, h, a });
      }
    }
  }
  const pos = new Float32Array(cells.size * 12), col = new Float32Array(cells.size * 16), idx = [];
  let q = 0;
  for (const { i, j, h, a } of cells.values()) {
    const x0 = i - N / 2, z0 = N / 2 - j, y = h + 0.01; // world corner of cell (i, j)
    pos.set([x0, y, z0, x0 + 1, y, z0, x0 + 1, y, z0 - 1, x0, y, z0 - 1], q * 12);
    for (let v = 0; v < 4; v++) col.set([...POOL_RGB, a], q * 16 + v * 4);
    idx.push(q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3);
    q++;
  }
  const pg = new BufferGeometry();
  pg.setAttribute("position", new BufferAttribute(pos, 3));
  pg.setAttribute("color", new BufferAttribute(col, 4));
  pg.setIndex(idx);
  const poolMat = new MeshBasicMaterial({
    vertexColors: true, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
  });
  const pools = new Mesh(pg, poolMat);
  let snow = 0, last = { light: -1, snow: -1 };
  pools.renderOrder = 1;
  group.add(pools, halos);
  scene.add(group);
  return {
    /** light: 0 day .. 1 full night (lighting.lamps). */
    update(light, pxPerUnit) {
      group.visible = light > 0.01;
      if (!group.visible) return;
      haloMat.opacity = light * 0.85;
      haloMat.size = Math.min(160, Math.max(6, 4.5 * U * pxPerUnit));
      if (light === last.light && snow === last.snow) return;
      last = { light, snow };
      // On snow the pools read warmer and a little stronger (white
      // ground under a sodium-ish lamp).
      poolMat.opacity = light * (0.7 + 0.15 * snow);
      poolMat.color.setRGB(1, 1 - 0.1 * snow, 1 - 0.28 * snow);
    },
    /** 0..1 snow cover (features/snow.js). */
    set snow(c) { snow = c; },
  };
}
