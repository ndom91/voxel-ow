// Mesh worker: meshes chunk rows of the column grid at any LOD level
// (mesh-core.js) and posts the raw vertex arrays back to mesher.js.
// Messages in: { init: { n, U, palette, pal, tileLayers } }, { band: { cj, J0,
// J1, layers, tiles? } } (its rows plus halo, see bandFor; tiles = { list,
// bytes }, the house tiles whose centre is in this chunk row, see
// tileMesher), { job, cj, level, cis }. Out, per chunk: { job, cj, ci, level,
// g, tg } with g = Builder.finish() or null and tg = the chunk's house tiles
// at that level (TileBuilder.finish()) or null; then { job, done }.
import { bandMesher, tileMesher } from "./mesh-core.js";

let opts = null;
const bands = new Map(); // cj -> { band, meshers: [], tiles }

self.onmessage = ({ data }) => {
  if (data.init) { opts = data.init; return; }
  if (data.band) {
    const t = data.band.tiles;
    bands.set(data.band.cj, { band: data.band, meshers: [], tiles: t ? tileMesher(t.list, t.bytes, opts.tileLayers, opts) : null });
    return;
  }
  const { job, cj, level, cis } = data;
  const b = bands.get(cj);
  const chunk = (b.meshers[level] ??= bandMesher(b.band, level, opts));
  for (const ci of cis) {
    const g = chunk(ci, cj);
    const tg = b.tiles ? b.tiles(ci, cj, level) : null;
    const tr = g ? [g.pos.buffer, g.col.buffer] : [];
    if (tg) tr.push(tg.pos.buffer, tg.loc.buffer, tg.col.buffer);
    self.postMessage({ job, cj, ci, level, g, tg }, tr);
  }
  self.postMessage({ job, done: true });
};
