// Top-right minimap: the designer's pixel base map (day or night, following
// the scene's "night" event), plus an overlay with the camera's view area,
// the view centre and the buses. Click or drag moves the camera. The
// compass key in its corner points north and turns the view back to it.
//
// How the PNGs map onto the grid (fitted against the build's buildings and
// streams): the 96×96 desktop map covers the whole N×N grid; the 100×116
// mobile map is a denser, centred crop at 124 px per grid width, its pixel
// (0, 0) at grid fraction (13/124, 3/124) from the north-west corner.
import { on } from "../core/events.js";
import { onFrame } from "../core/frame.js";
import { N } from "../core/grid.js";
import { clamp } from "../core/util.js";
import dayDesk from "../../assets/pixel/minimap/minimap-day-96.png";
import nightDesk from "../../assets/pixel/minimap/minimap-night-96.png";
import dayMob from "../../assets/pixel/minimap/minimap-mobile-day-100x116.png";
import nightMob from "../../assets/pixel/minimap/minimap-mobile-night-100x116.png";
import { $, hudChanged, isMobile, onMobileChange } from "./dom.js";
import { wire } from "./sound.js";

// w×h source pixels shown at `scale` CSS px each; s = source px per grid
// width; (ox, oy) = source px of the grid's north-west corner.
// Snow on the base map: the designer's palette is small and exact, so each
// field, meadow, wood and village-ground colour gets a snow tone (fields
// keep faint stripes, woods stay darker); roads, houses and water stay.
const SNOW_TONES = {
  // day: fields, meadows and gardens, woods, village ground
  d4c288: "e3e8ef", decc92: "eceff4", ece0b0: "f3f5f8", e2d6aa: "e8ecf2", cdb482: "dce2ea",
  "92b660": "e0e6ed", b8cc7c: "e9edf3", "96ba68": "e2e8ee", "6cb054": "dfe6ec",
  "568044": "7d9585", "689450": "98ad9e", f0eadc: "f5f7f9",
  // night
  "32394e": "7e87a6", "363c50": "8890ae", "3a4258": "9098b5", "424a60": "8b93b0", "323448": "7a83a2",
  "283c38": "7f88a6", "2e4042": "8890ad", "263832": "8189a7",
  "1a2a26": "34424a", "20322c": "404e56", "464c60": "959db9",
};
const snowCache = new Map();

/** The base map at src with snow mixed in (0..1) -> Promise<data URL>. */
function snowyMap(src, amount) {
  const key = `${src}|${amount}`;
  if (!snowCache.has(key)) snowCache.set(key, new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => {
      const c = document.createElement("canvas");
      c.width = im.naturalWidth; c.height = im.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(im, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height), px = d.data;
      for (let k = 0; k < px.length; k += 4) {
        const hex = ((px[k] << 16) | (px[k + 1] << 8) | px[k + 2]).toString(16).padStart(6, "0");
        const to = SNOW_TONES[hex];
        if (!to) continue;
        const v = parseInt(to, 16);
        px[k] += ((v >> 16) - px[k]) * amount;
        px[k + 1] += (((v >> 8) & 255) - px[k + 1]) * amount;
        px[k + 2] += ((v & 255) - px[k + 2]) * amount;
      }
      g.putImageData(d, 0, 0);
      resolve(c.toDataURL());
    };
    im.onerror = reject;
    im.src = src;
  }));
  return snowCache.get(key);
}

const MAPS = {
  desk: { w: 96, h: 96, scale: 2, s: 96, ox: 0, oy: 0, day: dayDesk, night: nightDesk },
  mob: { w: 100, h: 116, scale: 1, s: 124, ox: -13, oy: -3, day: dayMob, night: nightMob },
};
const CREAM = "#f4efe3", INK = "#2f3447", YELLOW = "#f1d98a";

// Sutherland–Hodgman: polygon [[i, j], ...] clipped to the square [lo, hi]².
function clipToSquare(poly, lo, hi) {
  const edges = [
    [(p) => p[0] >= lo, (a, b) => (lo - a[0]) / (b[0] - a[0])],
    [(p) => p[0] <= hi, (a, b) => (hi - a[0]) / (b[0] - a[0])],
    [(p) => p[1] >= lo, (a, b) => (lo - a[1]) / (b[1] - a[1])],
    [(p) => p[1] <= hi, (a, b) => (hi - a[1]) / (b[1] - a[1])],
  ];
  for (const [inside, cut] of edges) {
    const out = [];
    poly.forEach((b, k) => {
      const a = poly[(k + poly.length - 1) % poly.length];
      const lerp = () => { const t = cut(a, b); return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]; };
      if (inside(b)) { if (!inside(a)) out.push(lerp()); out.push(b); }
      else if (inside(a)) out.push(lerp());
    });
    poly = out;
    if (!poly.length) break;
  }
  return poly;
}

// Compass needle, the designer's 7×14 pixel art: a red north half and an
// ink south half (rows 1,1,3,3,5,5,7 | 7,5,5,3,3,1,1 wide) with a cream
// hub, plus a 3×5 "N" one pixel beyond the red tip. 16 frames, 22.5° apart,
// drawn once: each pixel centre is tested against the needle's diamond
// (|x| <= 3.5 - |y| / 2, |y| < 7, in needle pixels from its middle), which
// gives the art exactly at 0° and clean steps at the other angles; the N
// stays upright and travels with the tip. Needle plus N (7×20) turn about
// their middle, so every frame fits the 20×20 key face.
const N_GLYPH = ["X.X", "XXX", "XXX", "XXX", "X.X"];
const RED = [0xd4, 0x65, 0x4a, 255], INK_RGB = [0x2f, 0x34, 0x47, 255], CREAM_RGB = [0xf4, 0xef, 0xe3, 255];
const FRAME = 20, FRAMES = 16;
function compassSheet() {
  const c = document.createElement("canvas");
  c.width = FRAME * FRAMES; c.height = FRAME;
  const g = c.getContext("2d"), img = g.createImageData(c.width, c.height);
  const put = (k, x, y, rgb) => { if (x >= 0 && x < FRAME && y >= 0 && y < FRAME) img.data.set(rgb, (y * c.width + k * FRAME + x) * 4); };
  for (let k = 0; k < FRAMES; k++) {
    const a = (k * 2 * Math.PI) / FRAMES, sin = Math.sin(a), cos = Math.cos(a); // clockwise from up
    // The middle (a pixel centre in x, a pixel edge in y); the needle's
    // middle 3 px south of it, the N's 7.5 px north.
    const mx = FRAME / 2 - 0.5, my = FRAME / 2;
    const nx = mx - 3 * sin, ny = my + 3 * cos;
    for (let y = 0; y < FRAME; y++) for (let x = 0; x < FRAME; x++) {
      const dx = x + 0.5 - nx, dy = y + 0.5 - ny;
      const lx = dx * cos + dy * sin, ly = -dx * sin + dy * cos; // needle frame, y towards the tail
      if (Math.abs(ly) >= 7 || Math.abs(lx) > 3.5 - Math.abs(ly) / 2 + 1e-6) continue;
      put(k, x, y, Math.abs(lx) < 0.5 + 1e-6 && Math.abs(ly) <= 1 ? CREAM_RGB : ly < 0 ? RED : INK_RGB);
    }
    const gx = Math.round(mx + 7.5 * sin - 1.5), gy = Math.round(my - 7.5 * cos - 2.5);
    N_GLYPH.forEach((row, r) => [...row].forEach((ch, q) => { if (ch === "X") put(k, gx + q, gy + r, INK_RGB); }));
  }
  g.putImageData(img, 0, 0);
  return c;
}

function setupCompass(nav, follow) {
  const btn = $("mmCompass");
  if (!btn) return;
  const g = btn.querySelector("canvas").getContext("2d"), sheet = compassSheet();
  let shown = -1;
  const sync = () => {
    const az = nav.getView().az, k = ((Math.round(az / (360 / FRAMES)) % FRAMES) + FRAMES) % FRAMES;
    btn.classList.toggle("at-north", Math.abs(az - 360 * Math.round(az / 360)) < 1);
    if (k === shown) return;
    shown = k;
    g.clearRect(0, 0, FRAME, FRAME);
    g.drawImage(sheet, k * FRAME, 0, FRAME, FRAME, 0, 0, FRAME, FRAME);
  };
  // North up: a flight; while following (a flight would end it) a turn
  // around the vehicle, with follow-rotate off.
  btn.addEventListener("click", () => {
    if (!nav.following) { nav.flyTo({ az: 0 }, 600); return; }
    follow?.setRotate(false);
    nav.turnTo(0, 600);
  });
  wire(btn, "hi75-soft");
  on("view", sync);
  sync();
}

export function setupMinimap({ lighting, nav, buses, settings, weather, follow }) {
  setupCompass(nav, follow);
  const box = $("minimapBox"), img = $("minimapImg"), over = $("minimapOverlay");
  const octx = over.getContext("2d");
  let map = null, dpr = 1, dirty = true, lastBusDraw = 0, lastBusSig = "";
  const showBuses = () => buses && settings.values.buses;

  let want = "";
  const setSrc = (src) => { if (img.getAttribute("src") !== src) img.src = src; };
  function pickMap() {
    const m = MAPS[isMobile() ? "mob" : "desk"];
    const base = lighting.isNight ? m.night : m.day;
    // Snow cover in quarter steps, so a slowly changing cover reuses the cache.
    const snow = Math.round(clamp((weather?.cover ?? 0) * 1.25, 0, 1) * 4) / 4;
    want = `${base}|${snow}`;
    if (!snow) setSrc(base);
    else {
      const ask = want;
      snowyMap(base, snow).then((url) => { if (want === ask) setSrc(url); }, () => setSrc(base));
    }
    const ndpr = Math.min(2, Math.round(devicePixelRatio || 1) || 1);
    if (m !== map || ndpr !== dpr) {
      map = m;
      dpr = ndpr;
      over.width = m.w * m.scale * dpr;
      over.height = m.h * m.scale * dpr;
    }
    dirty = true;
  }

  // Grid cell -> CSS px in the window, and back.
  const toPx = (i, j) => [((i / N) * map.s + map.ox) * map.scale, ((1 - j / N) * map.s + map.oy) * map.scale];
  const toGrid = (x, y) => [((x / map.scale - map.ox) / map.s) * N, (1 - (y / map.scale - map.oy) / map.s) * N];

  function drawOverlay() {
    dirty = false;
    if (!map) return;
    const W = map.w * map.scale, H = map.h * map.scale;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, W, H);
    // Camera view area, snapped to the 2px grid: 2px cream line with a 2px
    // ink outline on both sides.
    const snap = (v) => Math.round(v / 2) * 2;
    // Clipped to the grid first: zoomed out, the footprint reaches far past
    // the map and would draw as stray diagonals.
    const pts = clipToSquare(nav.footprint(), 0, N).map(([i, j]) => toPx(i, j).map(snap));
    if (pts.length < 3) return;
    const path = () => { octx.beginPath(); pts.forEach(([x, y], k) => (k ? octx.lineTo(x, y) : octx.moveTo(x, y))); octx.closePath(); };
    octx.lineJoin = "miter";
    path();
    octx.lineWidth = 6;
    octx.strokeStyle = INK;
    octx.stroke();
    octx.lineWidth = 2;
    octx.strokeStyle = CREAM;
    octx.stroke();
    // View centre: 6px yellow square with an ink outline.
    const v = nav.getView();
    const [cx, cy] = toPx(v.cx, v.cy).map(snap);
    octx.fillStyle = INK;
    octx.fillRect(cx - 5, cy - 5, 10, 10);
    octx.fillStyle = YELLOW;
    octx.fillRect(cx - 3, cy - 3, 6, 6);
    if (!showBuses()) return;
    // A 4px square per bus in its line colour, ink outline.
    for (const b of buses.positions()) {
      const [x, y] = toPx(b.i, b.j).map(snap);
      octx.fillStyle = INK;
      octx.fillRect(x - 3, y - 3, 6, 6);
      octx.fillStyle = b.color;
      octx.fillRect(x - 2, y - 2, 4, 4);
    }
  }

  let dragging = false;
  function moveTo(e, ms) {
    const r = over.getBoundingClientRect();
    const [i, j] = toGrid(((e.clientX - r.left) / r.width) * map.w * map.scale, ((e.clientY - r.top) / r.height) * map.h * map.scale);
    nav.flyTo({ cx: clamp(i, 0, N), cy: clamp(j, 0, N) }, ms);
  }
  over.addEventListener("pointerdown", (e) => { over.setPointerCapture(e.pointerId); dragging = true; moveTo(e, 350); });
  over.addEventListener("pointermove", (e) => { if (dragging && e.buttons) moveTo(e, 0); });
  over.addEventListener("pointerup", () => { dragging = false; });
  over.addEventListener("pointercancel", () => { dragging = false; });
  // Arrow keys pan while the minimap has focus.
  over.addEventListener("keydown", (e) => {
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
    if (!k) return;
    e.preventDefault();
    const v = nav.getView(), s = N * (e.shiftKey ? 0.12 : 0.04);
    nav.flyTo({ cx: clamp(v.cx + k[0] * s, 0, N), cy: clamp(v.cy + k[1] * s, 0, N) }, 250);
  });

  onMobileChange(pickMap);
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener?.("change", pickMap);
  on("view", () => { dirty = true; });
  on("night", pickMap);
  on("weather", pickMap);
  on("settings", (s) => {
    if (box.hidden === s.minimap) { box.hidden = !s.minimap; hudChanged(); }
    if (s.minimap) pickMap();
  });
  onFrame((t) => {
    if (!settings.values.minimap) return;
    // Buses: redraw only when the buses on the map moved.
    if (showBuses() && t - lastBusDraw > 300) {
      lastBusDraw = t;
      const sig = buses.positions().map((b) => `${Math.round(b.i / 8)},${Math.round(b.j / 8)}`).join("|");
      if (sig !== lastBusSig) { lastBusSig = sig; dirty = true; }
    }
    if (dirty) drawOverlay();
  });
  pickMap();
}
