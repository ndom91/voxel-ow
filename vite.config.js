// Viewer build. `npm run dev` serves web/ with the build data from
// data/build/ (fetched, not inlined); `npm run build` bundles everything
// (three.js, CSS, the label font) into one web/dist/index.html, which
// pipeline/build.py (write_preview) fills with meta, view and voxel data.
import { createReadStream, existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const DATA = resolve(import.meta.dirname, "data/build");

// Dev only: /data/build/<file> straight from disk. Raw bytes, so the
// browser's DecompressionStream unzips the .bin.gz like the inlined data.
const serveBuildData = {
  name: "ow-build-data",
  configureServer(server) {
    server.middlewares.use("/data/build", (req, res, next) => {
      const file = resolve(DATA, `.${decodeURIComponent(req.url.split("?")[0])}`);
      if (!file.startsWith(DATA + sep) || !existsSync(file)) return next();
      res.setHeader("Content-Type", file.endsWith(".json") ? "application/json" : "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      createReadStream(file).pipe(res);
    });
  },
};

// Dev only: /api/* through the deploy's Worker (worker/index.js), run in
// Node (no edge cache, no Durable Objects: upstreams are called directly),
// so the planes and buses work without wrangler.
const serveApi = {
  name: "ow-api",
  configureServer(server) {
    server.middlewares.use("/api", async (req, res) => {
      const worker = (await import(pathToFileURL(resolve(import.meta.dirname, "worker/index.js")).href)).default;
      const r = await worker.fetch(new Request(`http://${req.headers.host}${req.originalUrl}`, { method: req.method }), {}, { waitUntil() {} });
      res.statusCode = r.status;
      r.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await r.arrayBuffer()));
    });
  },
};

// Build only: Rybbit analytics (self-hosted, cookieless). Kept out of dev so
// local reloads don't count as visits.
const RYBBIT_SITE_ID = "2a245f86337d";
const analytics = {
  name: "ow-analytics",
  apply: "build",
  transformIndexHtml: () => [{
    tag: "script",
    attrs: { src: "https://stats.ndo.dev/api/script.js", "data-site-id": RYBBIT_SITE_ID, defer: true },
    injectTo: "head",
  }],
};

export default defineConfig({
  root: "web",
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", modulePreload: { polyfill: false }, reportCompressedSize: false },
  plugins: [viteSingleFile(), serveBuildData, serveApi, analytics],
  // button-sounds does `import("howler").then(({ Howl }) => ...)`. Pre-bundled
  // together, the dep optimizer gave that dynamic import only a default export (howler
  // is CommonJS), Howl is undefined and the library swallows the error: no
  // sound in dev. Serving button-sounds as is lets Vite add the CJS interop.
  optimizeDeps: { exclude: ["button-sounds"], include: ["button-sounds > howler"] },
});
