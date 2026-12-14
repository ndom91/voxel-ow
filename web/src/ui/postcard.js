// Postcard (Share → Postkarte): the current view in a pixel postcard frame,
// drawn on a 2D canvas, shown in a modal with share / copy / save actions.
//
// Card: 1500×1000 (or 1080×1350 portrait, offered on mobile), cream with
// stepped corners; the 3D view cover-cropped around the screen centre inside
// a 40 px border with a 2 px ink rule; a perforated stamp (the Wappen at 3×)
// top right under a postmark with the village-clock date; the greeting on a
// cream slab bottom left; the data credits on the bottom border. The view is
// rendered for one frame at 2× the pixel ratio (main.js captureHi), so the
// photo stays sharp. Decorations use 3 px pixels, the Wappen's 3× scale.
import { fmtHM, fmtVillageTime, TZ, villageDay } from "../core/clock.js";
import { on } from "../core/events.js";
import { onResize } from "../core/frame.js";
import { $, downloadBlob, hudChanged, isMobile, onMobileChange, radioKeys, setRadios } from "./dom.js";
import { WEATHER_GRIDS, wappenUrl, weatherGlyph } from "./icons.js";
import { fmtNum, lang, t } from "./i18n.js";
import { onEscape } from "./keys.js";
import { wire } from "./sound.js";

const INK = "#2f3447", CREAM = "#f4efe3", CREAM_SIDE = "#cfc4a8", MUTED = "#5e5c56";
const SIZES = { landscape: [1500, 1000], portrait: [1080, 1350] };
const BORDER = 40;
const PX = 3; // one decoration pixel
const UI = '"Pixelify Sans", monospace', NUM = '"Jersey 10", monospace';
const LABEL = { day: { bg: "#f4efe3", fg: "#2f3447", border: "#2f3447", shadow: "rgba(0,0,0,.22)" }, night: { bg: "#232838", fg: "#ece6d6", border: "#0e1119", shadow: "rgba(0,0,0,.55)" } };

let wappenImg = null;
async function assetsReady() {
  if (!wappenImg) {
    wappenImg = new Image();
    wappenImg.src = wappenUrl;
  }
  await Promise.all([
    wappenImg.decode(),
    document.fonts.load(`600 44px ${UI}`), document.fonts.load(`700 22px ${UI}`), document.fonts.load(`500 14px ${UI}`),
    document.fonts.load(`400 56px ${NUM}`),
  ]);
  await document.fonts.ready;
}

// ---- drawing helpers

/** Fill the cells (c, r) of a cols×rows grid for which test(c, r) holds. */
function cells(g, x0, y0, cols, rows, test, color, u = PX) {
  g.fillStyle = color;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (test(c, r)) g.fillRect(x0 + c * u, y0 + r * u, u, u);
}
/** test grown by one cell (8 neighbours): the outline around a cell shape. */
const grow = (test) => (c, r) => {
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) if (test(c + dc, r + dr)) return true;
  return false;
};

/** Rectangle path with stepped corners: n steps of s px each. */
function steppedRect(g, x, y, w, h, s, n) {
  const x1 = x + w, y1 = y + h;
  const corner = [];
  for (let j = n; j >= 1; j--) corner.push([(n - j) * s, j * s], [(n - j + 1) * s, j * s]);
  corner.push([n * s, 0]); // (u, v): u inward along x, v inward along y
  // Clockwise; each corner runs from one edge to the next.
  const rev = [...corner].reverse();
  const pts = [
    ...corner.map(([u, v]) => [x + u, y + v]),
    ...rev.map(([u, v]) => [x1 - u, y + v]),
    ...corner.map(([u, v]) => [x1 - u, y1 - v]),
    ...rev.map(([u, v]) => [x + u, y1 - v]),
  ];
  g.beginPath();
  g.moveTo(...pts[0]);
  for (const p of pts.slice(1)) g.lineTo(...p);
  g.closePath();
}

/** The largest whole-pixel size in px (from sizes) whose text fits in maxW. */
function fitFont(g, text, family, weight, sizes, maxW) {
  for (const s of sizes) {
    g.font = `${weight} ${s}px ${family}`;
    if (g.measureText(text).width <= maxW) return s;
  }
  return sizes[sizes.length - 1];
}

function glyph(g, name, x, y, u, color) {
  const rows = WEATHER_GRIDS[name];
  cells(g, x, y, rows[0].length, rows.length, (c, r) => rows[r]?.[c] === "#", color, u);
}

// Stamp: a cream key with a perforated edge (2-pixel notches, 1 deep),
// an inner ink frame, the Wappen at 3× and a value; side face straight down.
const STAMP = { cols: 50, rows: 62, side: 3 };
function drawStamp(g, x, y) {
  const { cols, rows, side } = STAMP;
  const notch = (i, n) => i > 0 && i < n - 1 && Math.floor(i / 2) % 2 === 1;
  const face = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows
    && !((c === 0 || c === cols - 1) && notch(r, rows)) && !((r === 0 || r === rows - 1) && notch(c, cols));
  const down = (c, r) => face(c, r - side);
  const W = cols + 2, H = rows + side + 2; // with the outline
  const x0 = x - PX, y0 = y - PX;
  const at = (fn) => (c, r) => fn(c - 1, r - 1);
  cells(g, x0, y0, W, H, at((c, r) => grow(down)(c, r) || grow(face)(c, r)), INK);
  cells(g, x0, y0, W, H, at((c, r) => down(c, r) && !grow(face)(c, r)), CREAM_SIDE);
  cells(g, x0, y0, W, H, at(face), CREAM);
  // Inner frame, 3 cells in.
  cells(g, x, y, cols, rows, (c, r) => c >= 3 && r >= 3 && c <= cols - 4 && r <= rows - 4 && (c === 3 || r === 3 || c === cols - 4 || r === rows - 4), INK);
  g.imageSmoothingEnabled = false;
  const wx = x + Math.round((cols * PX - 96) / 2);
  g.drawImage(wappenImg, wx, y + 6 * PX, 96, 108);
  // Value, in Jersey 10 at about 2× (37 px).
  const value = "0,95 €";
  fitFont(g, value, NUM, 400, [37, 28], (cols - 10) * PX);
  g.fillStyle = INK;
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  g.fillText(value, x + (cols * PX) / 2, y + (rows - 6) * PX);
  return { w: cols * PX, h: (rows + side) * PX };
}

// Postmark: two stepped rings, the village name around the top, the
// postcode around the bottom, date and time in the middle; drawn opaque on
// its own canvas, then laid on the card at 70%.
function postmark(date, time) {
  const n = 64, c0 = n / 2, R1 = 30, R2 = 21;
  const cv = document.createElement("canvas");
  cv.width = cv.height = n * PX;
  const g = cv.getContext("2d");
  const ring = (R) => (c, r) => Math.abs(Math.hypot(c + 0.5 - c0, r + 0.5 - c0) - R) < 0.56;
  cells(g, 0, 0, n, n, (c, r) => ring(R1)(c, r) || ring(R2)(c, r), INK);
  // Plus marks at 3 and 9 o'clock between the rings.
  const mid = Math.round((R1 + R2) / 2);
  for (const sx of [-1, 1]) {
    const cx = c0 + sx * mid - (sx < 0 ? 1 : 0);
    cells(g, 0, 0, n, n, (c, r) => (c === cx && Math.abs(r - c0 + 0.5) <= 1.5) || (r === c0 - 1 && Math.abs(c - cx) <= 1) || (r === c0 && Math.abs(c - cx) <= 1), INK);
  }
  const ctr = (n * PX) / 2, radius = ((R1 + R2) / 2) * PX;
  const around = (text, top) => {
    g.font = `600 16px ${UI}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    const ws = [...text].map((ch) => g.measureText(ch).width + 2);
    const total = ws.reduce((a, b) => a + b, 0) / radius;
    let a = top ? -Math.PI / 2 - total / 2 : Math.PI / 2 + total / 2;
    [...text].forEach((ch, i) => {
      const da = ws[i] / radius;
      const m = top ? a + da / 2 : a - da / 2;
      g.save();
      g.translate(ctr + radius * Math.cos(m), ctr + radius * Math.sin(m));
      g.rotate(top ? m + Math.PI / 2 : m - Math.PI / 2);
      g.fillText(ch, 0, 1);
      g.restore();
      a += top ? da : -da;
    });
  };
  g.fillStyle = INK;
  around("OBER-WÖLLSTADT", true);
  around("61206", false);
  g.textAlign = "center";
  g.textBaseline = "middle";
  const inner = (R2 - 1) * 2 * PX;
  fitFont(g, date, NUM, 400, [37, 28, 24], inner * 0.86);
  g.fillText(date, ctr, ctr - 12);
  g.fillRect(ctr - 36, ctr + 6, 72, PX);
  g.font = `400 28px ${NUM}`;
  g.fillText(time, ctr, ctr + 26);
  return cv;
}

// The tier-0 village label (DOM, so not in the WebGL capture), drawn at
// its on-screen size with its pointer tip at (x, y).
function drawVillageLabel(g, v, x, y, clip) {
  const col = v.night ? LABEL.night : LABEL.day;
  g.font = `700 22px ${UI}`;
  const tw = Math.ceil(g.measureText(v.text).width);
  const bw = 2 + 3 + 32 + 8 + tw + 10 + 2, bh = 2 + 3 + 36 + 3 + 2;
  const left = Math.round(x - bw / 2), top = Math.round(y - 6 - bh);
  if (left < clip.x || top < clip.y || left + bw > clip.x + clip.w || y > clip.y + clip.h) return false;
  g.fillStyle = col.shadow;
  g.fillRect(left, top + 2, bw, bh + 2);
  g.fillStyle = col.border;
  g.fillRect(left, top, bw, bh);
  g.fillStyle = col.bg;
  g.fillRect(left + 2, top + 2, bw - 4, bh - 4);
  g.imageSmoothingEnabled = false;
  g.drawImage(wappenImg, left + 5, top + 5, 32, 36);
  g.fillStyle = col.fg;
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText(v.text, left + 45, top + bh / 2 + 1);
  // Stepped pointer (label/pointer.svg): 10×6.
  g.fillStyle = col.border;
  const px = Math.round(x) - 5, py = top + bh;
  g.fillRect(px, py, 10, 2);
  g.fillRect(px + 2, py + 2, 6, 2);
  g.fillRect(px + 4, py + 4, 2, 2);
  return true;
}

/** The visible tier-0 label: its text, pointer tip (CSS px) and theme. */
function villageLabel() {
  const el = document.querySelector(".poi.t0.on");
  if (!el || el.offsetParent === null) return null;
  const ptr = el.querySelector(".poi-ptr")?.getBoundingClientRect();
  if (!ptr) return null;
  return {
    text: el.querySelector(".poi-name")?.textContent || "",
    x: ptr.left + ptr.width / 2, y: ptr.bottom,
    night: Boolean(el.closest(".poi-layer")?.classList.contains("night")),
  };
}

/** Draw the card from the WebGL canvas src; info: texts and times. */
function compose(src, shape, info) {
  const [W, H] = SIZES[shape];
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const g = cv.getContext("2d");

  // Card: ink outline and cream face, both with stepped corners.
  g.fillStyle = INK;
  steppedRect(g, 0, 0, W, H, 6, 3);
  g.fill();
  g.fillStyle = CREAM;
  steppedRect(g, 3, 3, W - 6, H - 6, 6, 3);
  g.fill();

  // Photo: cover-crop around the view centre.
  const ph = { x: BORDER, y: BORDER, w: W - 2 * BORDER, h: H - 2 * BORDER };
  const a = ph.w / ph.h;
  const cw = Math.min(src.width, src.height * a), ch = cw / a;
  const cx = (src.width - cw) / 2, cy = (src.height - ch) / 2;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, cx, cy, cw, ch, ph.x, ph.y, ph.w, ph.h);
  g.fillStyle = INK;
  g.fillRect(ph.x - 2, ph.y - 2, ph.w + 4, 2);
  g.fillRect(ph.x - 2, ph.y + ph.h, ph.w + 4, 2);
  g.fillRect(ph.x - 2, ph.y, 2, ph.h);
  g.fillRect(ph.x + ph.w, ph.y, 2, ph.h);

  // The village label, mapped from screen to card.
  if (info.village) {
    const k = ph.w / cw, s = src.width / (src.clientWidth || innerWidth);
    drawVillageLabel(g, info.village, ph.x + (info.village.x * s - cx) * k, ph.y + (info.village.y * s - cy) * k, ph);
  }

  // Stamp top right, the postmark over its left edge.
  const sx = ph.x + ph.w - 24 - STAMP.cols * PX, sy = ph.y + 24;
  const st = drawStamp(g, sx, sy);
  const pm = postmark(info.postDate, info.time);
  g.globalAlpha = 0.7;
  g.drawImage(pm, Math.round(sx - 56 - pm.width / 2), Math.round(sy + st.h * 0.62 - pm.height / 2));
  g.globalAlpha = 1;

  // Caption slab bottom left: greeting, then weekday, time and weather.
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  const big = fitFont(g, info.greeting, UI, 600, [44, 40, 36, 32], ph.w - 260);
  const greetW = g.measureText(info.greeting).width;
  g.font = `500 20px ${UI}`;
  const lineW = g.measureText(info.line).width;
  const wx = info.weather ? 12 + 18 + 8 + g.measureText(info.weather.temp).width : 0;
  const slabW = Math.ceil(Math.max(greetW, lineW + wx)) + 44, slabH = 16 + big + 12 + 22 + 18;
  const slab = { x: ph.x, y: ph.y + ph.h - slabH, w: slabW, h: slabH };
  g.fillStyle = INK;
  g.fillRect(slab.x, slab.y - 2, slab.w + 2, slab.h + 2);
  g.fillStyle = CREAM;
  g.fillRect(slab.x, slab.y, slab.w, slab.h + 2);
  g.fillStyle = INK;
  g.font = `600 ${big}px ${UI}`;
  const base1 = slab.y + 16 + Math.round(big * 0.8);
  g.fillText(info.greeting, slab.x + 22, base1);
  g.font = `500 20px ${UI}`;
  g.fillStyle = MUTED;
  const base2 = base1 + 12 + 22;
  g.fillText(info.line, slab.x + 22, base2);
  if (info.weather) {
    const ix = Math.round(slab.x + 22 + lineW + 12);
    glyph(g, info.weather.glyph, ix, base2 - 16, 2, MUTED);
    g.fillText(info.weather.temp, ix + 18 + 8, base2);
  }

  // Credits on the bottom border (OSM's ODbL and HVBG's dl-de/by-2-0).
  g.font = `500 14px ${UI}`;
  g.fillStyle = "rgba(47, 52, 71, .6)";
  g.textAlign = "right";
  g.fillText(info.credits, W - BORDER, H - 15);
  return cv;
}

// ---- the modal

export function setupPostcard(ctx, share, closeShare) {
  const { clock, weather, lighting, captureHi } = ctx;
  const modal = $("postcardModal");
  const box = modal.querySelector(".pc-box");
  const stage = $("pcStage");
  const status = $("pcStatus");
  const shapeGroup = modal.querySelector(".pc-shape");
  const shapeBtns = [...shapeGroup.querySelectorAll("[data-shape]")];
  const acts = { share: $("pcShare"), copy: $("pcCopy"), whatsapp: $("pcWhatsapp"), save: $("pcSave"), facebook: $("pcFacebook") };
  let shape = "landscape", card = null, blobP = null, file = null, returnTo = null, seq = 0, lastMs = 0;

  const canShareFiles = () => {
    if (!window.isSecureContext || !/^https?:$/.test(location.protocol) || !navigator.canShare) return false;
    try { return navigator.canShare({ files: [new File([new Uint8Array(1)], "p.png", { type: "image/png" })] }); } catch { return false; }
  };
  const canCopy = () => Boolean(window.isSecureContext && navigator.clipboard?.write && typeof ClipboardItem !== "undefined");
  const shareText = () => t("postcard.shareText", { url: share.publicUrl() });
  const say = (msg) => { status.textContent = msg; };

  function info() {
    const ms = clock.ms();
    const loc = lang() === "de" ? "de-DE" : "en-GB";
    const weekday = new Intl.DateTimeFormat(loc, { weekday: "long", timeZone: TZ }).format(ms);
    const [y, m, d] = villageDay(ms).split("-");
    const w = weather.active;
    return {
      ms,
      greeting: t("postcard.greeting"),
      line: `${weekday}, ${fmtHM(ms)}`,
      time: fmtHM(ms),
      postDate: `${d}.${m}.${y}`,
      weather: w ? { glyph: weatherGlyph(w.code, lighting.night > 0.5), temp: Number.isFinite(w.temp) ? t("weather.temp", { temp: fmtNum(Math.round(w.temp)) }) : "" } : null,
      credits: `${t("postcard.attribution")} · ${new URL(share.publicUrl()).host}`,
      village: villageLabel(),
    };
  }

  // Shown at a whole-number fraction of its size in device pixels, if that
  // fills at least 3/4 of the space; otherwise just fitted (small phones).
  function fitStage() {
    if (!card) return;
    const chrome = box.offsetHeight - stage.offsetHeight;
    const availW = stage.clientWidth, availH = Math.max(160, innerHeight - 24 - chrome);
    const dpr = devicePixelRatio || 1;
    let w = 0, h = 0;
    for (let k = 1; k <= 8; k++) {
      const cw = card.width / k / dpr, ch = card.height / k / dpr;
      if (cw <= availW && ch <= availH) { w = cw; h = ch; break; }
    }
    const fit = Math.min(availW / card.width, availH / card.height);
    if (w < 0.75 * card.width * fit) { w = card.width * fit; h = card.height * fit; }
    card.style.width = `${Math.floor(w)}px`;
    card.style.height = `${Math.floor(h)}px`;
  }

  function syncActions() {
    const fileShare = canShareFiles();
    const copy = canCopy();
    acts.share.hidden = !fileShare;
    acts.copy.hidden = !copy;
    $("pcHint").hidden = !copy || isMobile();
    shapeGroup.hidden = !isMobile();
    setRadios(shapeBtns, (b) => b.dataset.shape === shape);
  }

  async function render() {
    const my = ++seq;
    card = file = blobP = null;
    for (const b of Object.values(acts)) b.disabled = true;
    stage.replaceChildren(Object.assign(document.createElement("p"), { className: "pc-wait", textContent: t("postcard.drawing") }));
    await assetsReady();
    if (my !== seq || modal.hidden) return;
    const t0 = performance.now();
    const inf = info();
    const cv = captureHi(2, (src) => compose(src, shape, inf));
    lastMs = performance.now() - t0;
    cv.setAttribute("role", "img");
    cv.setAttribute("aria-label", t("postcard.image"));
    card = cv;
    stage.replaceChildren(cv);
    fitStage();
    const name = `ober-woellstadt-${lang() === "de" ? "postkarte" : "postcard"}-${fmtVillageTime(inf.ms).replace(/[:T]/g, "-")}.png`;
    blobP = new Promise((res) => cv.toBlob(res, "image/png"));
    const blob = await blobP;
    if (my !== seq) return;
    if (!blob) { say(t("share.captureFailed")); return; }
    file = new File([blob], name, { type: "image/png" });
    for (const b of Object.values(acts)) b.disabled = false;
    hudChanged();
  }

  function open() {
    returnTo = isMobile() ? $("btnSettings") : $("btnShare");
    closeShare();
    modal.hidden = false;
    say("");
    syncActions();
    hudChanged();
    render();
    modal.querySelector("[data-pc-close]").focus({ preventScroll: true });
  }
  function close() {
    if (modal.hidden) return;
    seq++;
    modal.hidden = true;
    stage.replaceChildren();
    card = file = blobP = null;
    hudChanged();
    returnTo?.focus({ preventScroll: true });
  }

  $("postcardBtn").addEventListener("click", open);
  wire($("postcardBtn"), "hi75-soft");
  for (const c of modal.querySelectorAll("[data-pc-close]")) { c.addEventListener("click", close); wire(c, "hi75-soft"); }
  modal.addEventListener("pointerdown", (e) => { if (e.target === modal) close(); });
  onEscape(() => { if (modal.hidden) return false; close(); return true; }, -1);
  // Tab stays inside the dialog.
  modal.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const f = [...box.querySelectorAll("button:not([disabled])")].filter((b) => b.offsetParent !== null && b.tabIndex >= 0);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
  });

  for (const b of shapeBtns) {
    b.addEventListener("click", () => { if (shape === b.dataset.shape) return; shape = b.dataset.shape; syncActions(); render(); });
    wire(b, "hi75-medium");
  }
  radioKeys(shapeGroup);

  // Actions. Share and copy keep the user gesture: the file is ready
  // before the keys enable, and copy hands the clipboard a promise.
  acts.share.addEventListener("click", async () => {
    if (!file) return;
    try {
      await navigator.share({ files: [file], title: t("postcard.greeting"), text: shareText() });
    } catch (e) {
      if (e?.name !== "AbortError") say(t("share.captureFailed"));
    }
  });
  acts.copy.addEventListener("click", async () => {
    if (!blobP) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blobP })]);
      say(t("postcard.copied"));
    } catch {
      say(t("postcard.copyFailed"));
    }
  });
  acts.save.addEventListener("click", () => {
    if (!file) return;
    downloadBlob(file, file.name);
    say(t("postcard.saved"));
  });
  acts.whatsapp.addEventListener("click", () => {
    window.open(`https://wa.me/?text=${encodeURIComponent(shareText())}`, "_blank", "noopener");
  });
  acts.facebook.addEventListener("click", () => {
    window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(share.publicUrl())}`, "_blank", "noopener");
  });
  wire(acts.share, "hi75-medium");
  for (const k of ["copy", "save", "whatsapp", "facebook"]) wire(acts[k], "hi75-soft");

  on("lang", () => { if (!modal.hidden) { say(""); render(); } });
  onResize(() => { if (!modal.hidden) fitStage(); });
  onMobileChange(() => { if (!modal.hidden) { syncActions(); fitStage(); } });

  return {
    open, close,
    get lastMs() { return lastMs; },
    get isOpen() { return !modal.hidden; },
    get shape() { return shape; },
    setShape(s) { if (SIZES[s] && s !== shape) { shape = s; syncActions(); if (!modal.hidden) return render(); } return Promise.resolve(); },
    /** Render a card off-screen (tests): -> Promise<Blob>. */
    async png(s = shape) {
      await assetsReady();
      const cv = captureHi(2, (src) => compose(src, s, info()));
      return new Promise((res) => cv.toBlob(res, "image/png"));
    },
  };
}
