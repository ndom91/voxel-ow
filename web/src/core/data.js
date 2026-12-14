// Build data: meta (JSON), an optional camera preset (view) and the voxel
// layers (gzipped bytes). The preview has all three inlined as <script>
// tags (pipeline/build.py, write_preview); the dev page fetches
// data/build/<name>.json and .bin.gz instead (?build=<name>, default ow_0.5m).
// The format is described in docs/data-contract.md.
import { CONTRACT_VERSION, REQUIRED_LAYERS, tileSize } from "./contract.js";

export async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function base64Bytes(b64) {
  const s = atob(b64.trim());
  const bytes = new Uint8Array(s.length);
  for (let q = 0; q < s.length; q++) bytes[q] = s.charCodeAt(q);
  return bytes;
}

async function fetchBuild() {
  // The Cloudflare deploy names its data by content hash (scripts/cf-build.mjs).
  const name = document.querySelector('meta[name="ow-data"]')?.content
    || new URLSearchParams(location.search).get("build") || "ow_0.5m";
  const get = async (ext) => {
    const r = await fetch(`/data/build/${name}${ext}`);
    // Vite's dev server answers a missing file with index.html and a 200.
    const html = (r.headers.get("content-type") || "").includes("text/html");
    if (!r.ok || html) throw new Error(`data/build/${name}${ext}: ${html ? "not found" : `HTTP ${r.status}`} (run the pipeline first)`);
    return r;
  };
  const [meta, gz] = await Promise.all([get(".json").then((r) => r.json()), get(".bin.gz").then((r) => r.arrayBuffer())]);
  return { meta, view: null, gz: new Uint8Array(gz) };
}

function inlinedBuild() {
  const el = document.getElementById("data");
  const out = {
    meta: JSON.parse(document.getElementById("meta").textContent),
    view: JSON.parse(document.getElementById("view")?.textContent || "null"),
    gz: base64Bytes(el.textContent),
  };
  el.remove(); // the base64 text is ~4 MB of heap
  return out;
}

function checkContract(meta, buf) {
  if (meta.version != null && meta.version > CONTRACT_VERSION) {
    console.warn(`build data version ${meta.version}, viewer knows ${CONTRACT_VERSION}: rebuild the viewer if things look off`);
  }
  const missing = REQUIRED_LAYERS.filter((k) => !meta.layers?.includes(k));
  if (missing.length) throw new Error(`build data lacks layers: ${missing.join(", ")}`);
  const want = meta.layers.length * meta.n * meta.n;
  if (buf.length !== want) throw new Error(`build data: ${buf.length} layer bytes, expected ${want}`);
}

// House tiles' layers (meta.tile_data, base64 gzip) -> meta.tileBytes, laid
// out as in docs/data-contract.md ("House tiles"); the viewer then draws the
// stepped houses instead if they're broken.
async function loadTiles(meta) {
  const b64 = meta.tile_data;
  delete meta.tile_data;
  if (!b64 || !meta.tiles?.length || !meta.tile_layers) return;
  try {
    const bytes = await gunzip(base64Bytes(b64));
    const want = meta.tiles.reduce((s, t) => s + tileSize(t, meta.tile_layers), 0);
    if (bytes.length !== want) throw new Error(`${bytes.length} bytes, expected ${want}`);
    meta.tileBytes = bytes;
  } catch (e) {
    console.warn("house tiles unusable, drawing stepped houses:", e.message || e);
    delete meta.tiles;
  }
}

/** -> { meta, view, L } with L.<layer> = Uint8Array(N * N) views into one
 *  buffer; with house tiles, meta.tileBytes holds their layers. */
export async function loadBuild() {
  const { meta, view, gz } = document.getElementById("meta") ? inlinedBuild() : await fetchBuild();
  return { meta, view, L: await decodeBuild(meta, gz) };
}

/** The layers of a build (meta, .bin.gz bytes) -> L, as loadBuild; fills
 *  meta.tileBytes. No DOM: tests/contract.test.mjs runs it in Node. */
export async function decodeBuild(meta, gz) {
  const tilesP = loadTiles(meta);
  // A host that sends the .bin.gz with Content-Encoding: gzip makes the
  // browser unzip it already; only gzip bytes start with 1f 8b.
  let buf = gz;
  if (gz[0] === 0x1f && gz[1] === 0x8b) {
    buf = await gunzip(gz).catch((e) => { throw new Error(`build data: voxel layers don't unzip (${e.message})`); });
  }
  await tilesP;
  checkContract(meta, buf);
  const nn = meta.n * meta.n, L = {};
  meta.layers.forEach((k, idx) => (L[k] = buf.subarray(idx * nn, (idx + 1) * nn)));
  return L;
}
