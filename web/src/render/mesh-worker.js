// Mesh worker: meshes chunk rows of the column grid at any LOD level
// (mesh-core.js) and posts the raw vertex arrays back to mesher.js.
// Messages in: { init: { n, U, palette, pal } }, { band: { cj, J0, J1, layers } }
// (its rows plus halo, see bandFor), { job, cj, level, cis }. Out, per chunk:
// { job, cj, ci, level, g } with g = Builder.finish() or null, then { job, done }.
import { bandMesher } from "./mesh-core.js";

let opts = null;
const bands = new Map(); // cj -> { band, meshers: [] }

self.onmessage = ({ data }) => {
  if (data.init) { opts = data.init; return; }
  if (data.band) { bands.set(data.band.cj, { band: data.band, meshers: [] }); return; }
  const { job, cj, level, cis } = data;
  const b = bands.get(cj);
  const chunk = (b.meshers[level] ??= bandMesher(b.band, level, opts));
  for (const ci of cis) {
    const g = chunk(ci, cj);
    self.postMessage({ job, cj, ci, level, g }, g ? [g.pos.buffer, g.col.buffer] : []);
  }
  self.postMessage({ job, done: true });
};
