// Stages the Cloudflare deploy in web/dist after `vite build` (pnpm cf:build):
// - the build data, re-gzipped at level 9 (the pipeline writes level 6, which
//   is faster to build) and named by a hash of its content, so it can be
//   cached forever; index.html gets the names in <meta name="ow-data">,
//   which core/data.js reads;
// - _headers: security headers, a CSP that allows exactly the inline scripts
//   of this build (sha256), and the cache rules.
// Any new external host the viewer talks to must be added to CSP below.
// The plane APIs go through our own Worker (/api/air/*, 'self').
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "web/dist");
const NAME = "ow_0.5m";

const sha = (bytes) => createHash("sha256").update(bytes).digest();
const hex = (bytes) => sha(bytes).toString("hex").slice(0, 10);

// Data: one hash over both files, so the pair always moves together.
const json = readFileSync(resolve(ROOT, `data/build/${NAME}.json`));
const layers = gzipSync(gunzipSync(readFileSync(resolve(ROOT, `data/build/${NAME}.bin.gz`))), { level: 9 });
const name = `${NAME}.${hex(Buffer.concat([json, layers]))}`;
mkdirSync(resolve(DIST, "data/build"), { recursive: true });
writeFileSync(resolve(DIST, `data/build/${name}.json`), json);
writeFileSync(resolve(DIST, `data/build/${name}.bin.gz`), layers);

const htmlPath = resolve(DIST, "index.html");
let html = readFileSync(htmlPath, "utf8");
if (!html.includes('<meta charset="utf-8">')) throw new Error("index.html: no <meta charset> to put the data name after");
html = html.replace('<meta charset="utf-8">', `$&\n<meta name="ow-data" content="${name}">`);
writeFileSync(htmlPath, html);

// The browser hashes an inline script's text exactly as it stands between the tags.
const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
  .filter(([, attrs]) => !/\bsrc=/.test(attrs))
  .map(([, , body]) => `'sha256-${sha(Buffer.from(body, "utf8")).toString("base64")}'`);
if (!hashes.length) throw new Error("index.html: no inline scripts found");

const CSP = [
  "default-src 'self'",
  `script-src 'self' ${hashes.join(" ")} https://stats.ndo.dev`,
  "worker-src blob:", // mesh workers (?worker&inline)
  "connect-src 'self' https://api.transitous.org https://api.open-meteo.com https://stats.ndo.dev",
  // Landmark photos (Commons) and plane photos (airport-data.com, hotlinked).
  "img-src 'self' data: blob: https://thumb.wikimedia.org https://upload.wikimedia.org https://image.airport-data.com https://airport-data.com",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "media-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

// Cache-Control only in the specific rules: Cloudflare joins a header that
// two matching rules both set.
writeFileSync(resolve(DIST, "_headers"), `/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Content-Security-Policy: ${CSP}
/data/build/*
  Cache-Control: public, max-age=31536000, immutable
/sounds/*
  Cache-Control: public, max-age=604800
/og.jpg
  Cache-Control: public, max-age=86400
`);

console.log(`cf-build: data ${name} (layers ${(layers.length / 1e6).toFixed(2)} MB), ${hashes.length} inline script hashes`);
