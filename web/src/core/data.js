// Build data: meta (JSON), an optional camera preset (view) and the voxel
// layers (gzipped bytes). The preview has all three inlined as <script>
// tags (pipeline/build.py, write_preview); the dev page fetches
// data/build/<name>.json and .bin.gz instead (?build=<name>, default ow_0.5m).
// The format is described in docs/data-contract.md.

const CONTRACT_VERSION = 1;
const REQUIRED_LAYERS = ["terr", "top", "eave", "roof", "wall", "ground", "flags", "cb", "ct", "cc"];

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
  const name = new URLSearchParams(location.search).get("build") || "ow_0.5m";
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

/** -> { meta, view, L } with L.<layer> = Uint8Array(N * N) views into one buffer. */
export async function loadBuild() {
  const { meta, view, gz } = document.getElementById("meta") ? inlinedBuild() : await fetchBuild();
  const buf = await gunzip(gz).catch((e) => { throw new Error(`build data: voxel layers don't unzip (${e.message})`); });
  checkContract(meta, buf);
  const nn = meta.n * meta.n, L = {};
  meta.layers.forEach((k, idx) => (L[k] = buf.subarray(idx * nn, (idx + 1) * nn)));
  return { meta, view, L };
}
