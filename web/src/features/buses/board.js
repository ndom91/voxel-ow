// Bus line colours, the destination label above each bus, and the physical
// departure boards at the stops (German, like the real ones).
import { BoxGeometry, CanvasTexture, Group, Mesh, MeshBasicMaterial, MeshLambertMaterial, PlaneGeometry, SRGBColorSpace } from "three";
import { fmtHM } from "../../core/clock.js";
import { U } from "../../core/grid.js";
import { RAD, rgbCss } from "../../core/util.js";
import { canvasTexture, drawCanvas, labelSprite, textWidth } from "../../render/sprites.js";
import { HOME } from "../../view.js";

// The one table of line colours: the 3D bus (skirt and roof edges), the
// pills above buses, the stop boards, the stele rows, the popover badges
// (darkened there for contrast) and the minimap dots all read it.
// FB-75 (Sundays, towards Ilbenstadt) is purple, clear of the red, blue and
// green at a glance; any other line gets a neutral slate grey.
const LINE_COLORS = { "FB-71": [214, 52, 44], "FB-70": [28, 110, 196], "FB-40": [36, 150, 72], "FB-75": [146, 64, 172] };
const LINE_OTHER = [112, 120, 132];
export const lineColor = (line) => LINE_COLORS[line] || LINE_OTHER;

// "jetzt" / "3 min" / "08:14".
function when(dep, now) {
  const m = Math.floor((dep - now) / 60e3);
  if (m < 1) return "jetzt";
  if (m < 20) return `${m} min`;
  return fmtHM(dep);
}

// Line badge colour: the line's colour, darkened until cream text on it
// reaches 4.5:1 (the popover badges, the chip and the plates above buses).
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const CREAM_L = lum([255, 247, 238]);
const badgeCache = new Map();
export function badgeColor(line) {
  if (!badgeCache.has(line)) {
    let c = lineColor(line);
    while ((CREAM_L + 0.05) / (lum(c) + 0.05) < 4.5) c = c.map((v) => v * 0.94);
    badgeCache.set(line, `rgb(${c.map(Math.round).join(",")})`);
  }
  return badgeCache.get(line);
}

// The plate above a bus, in the map labels' style (labels.css .poi-box):
// a square box with a 2 px border, the line badge, a pixel arrow (the
// pixel fonts have no U+2192) and the destination, with the pixel pointer
// under its middle. Light by day, dark at night, like the map labels.
const PLATE_THEME = {
  day: { bg: "#f4efe3", fg: "#2f3447", border: "#2f3447", shadow: "rgba(0,0,0,0.22)" },
  night: { bg: "#232838", fg: "#ece6d6", border: "#0e1119", shadow: "rgba(0,0,0,0.55)" },
};
const ARROW = [[4, 0, 1], [4, 1, 2], [0, 2, 7], [4, 3, 2], [4, 4, 1]]; // x/arrow rows: [x, y, w]
const POINTER = [[0, 0, 10], [2, 2, 6], [4, 4, 2]]; // label/pointer.svg: [x, y, w], each 2 rows
function drawPlate(line, dest, th) {
  const S = 2; // canvas px per CSS px (crisp on 2x screens)
  // Layout in CSS px; the context is scaled by S, so fonts are too.
  const fontB = '400 18px "Jersey 10", monospace', font = '600 15px "Pixelify Sans", monospace';
  const bw = 2, padL = 3, padR = 8, padY = 2, gap = 6, badgeH = 18, ptrH = 6, shadow = 2;
  const lineW = Math.ceil(textWidth(fontB, line)) + 10, destW = Math.ceil(textWidth(font, dest));
  const boxW = bw + padL + lineW + gap + 7 + gap + destW + padR + bw, boxH = bw + padY + badgeH + padY + bw;
  const w = boxW, h = boxH + ptrH + shadow;
  return drawCanvas(w * S, h * S, (g) => {
    g.scale(S, S);
    const box = (dy, col) => { g.fillStyle = col; g.fillRect(0, dy, boxW, boxH); for (const [x, y, rw] of POINTER) g.fillRect((boxW - 10) / 2 + x, boxH + dy + y, rw, 2); };
    box(shadow, th.shadow);
    box(0, th.border);
    g.fillStyle = th.bg; g.fillRect(bw, bw, boxW - 2 * bw, boxH - 2 * bw);
    let x = bw + padL;
    const y = bw + padY;
    g.fillStyle = badgeColor(line); g.fillRect(x, y, lineW, badgeH);
    g.textBaseline = "middle"; g.textAlign = "center";
    g.font = fontB; g.fillStyle = "#fff7ee"; g.fillText(line, x + lineW / 2, y + badgeH / 2 + 1);
    x += lineW + gap;
    g.fillStyle = th.fg;
    for (const [ax, ay, aw] of ARROW) g.fillRect(x + ax, y + (badgeH - 5) / 2 + ay, aw, 1);
    x += 7 + gap;
    g.textAlign = "left"; g.font = font; g.fillText(dest, x, y + badgeH / 2 + 1);
  });
}

/** "[FB-40] → Friedberg" plate above a bus; userData.setNight(on) swaps its
 *  texture (clones share the material, so one call covers every bus). */
export function busLabel(line, dest) {
  const day = drawPlate(line, dest, PLATE_THEME.day);
  const tex = { day: canvasTexture(day), night: canvasTexture(drawPlate(line, dest, PLATE_THEME.night)) };
  // Drawn on top (labelSprite); buses/index.js hides it when a house is in
  // the way, so it never gets cut by roofs.
  const s = labelSprite(tex.day, day.width, day.height, "bus", 11);
  s.userData.setNight = (on) => {
    const map = on ? tex.night : tex.day;
    if (s.material.map !== map) { s.material.map = map; s.material.needsUpdate = true; }
  };
  return s;
}

// Physical departure board: pole + housing + canvas display, facing the
// start view's camera (BOARD_AZ, view.js HOME). A 2.4 m display (big
// for real life, but it has to read in the diorama) on a ~2.8 m pole;
// scaleBoard() enlarges the panel (not the pole) when zoomed out until it
// is about 220 px wide, up to 5x.
export const BOARD_W_M = 2.4;
export const BOARD_AZ = HOME.az;
export function makeBoard(stop) {
  const W = BOARD_W_M * U, H = 1.6 * U, bottom = 2.0 * U, th = 0.16 * U;
  const canvas = document.createElement("canvas");
  canvas.width = 600; canvas.height = 400;
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  const rig = new Group();
  rig.rotation.y = BOARD_AZ * RAD;
  const metal = new MeshLambertMaterial({ color: 0x3a3f47 });
  const pole = new Mesh(new BoxGeometry(0.16 * U, 1, 0.16 * U), metal);
  pole.position.z = -th / 2 - 0.08 * U;
  // Panel origin at its bottom edge, so scaling grows it upwards off the pole.
  const panel = new Group();
  panel.position.y = bottom;
  // Depth-tested, so houses in front hide it (it only shows up close);
  // transparent sorts it into the pass after the (transparent) street labels.
  const box = new Mesh(new BoxGeometry(W + 0.08 * U, H + 0.08 * U, th), new MeshLambertMaterial({ color: 0x3a3f47, transparent: true }));
  box.position.y = H / 2;
  box.renderOrder = 8;
  const face = new Mesh(new PlaneGeometry(W, H), new MeshBasicMaterial({ map: tex, transparent: true, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 }));
  face.position.set(0, H / 2, th / 2 + 0.01 * U);
  face.renderOrder = 9;
  panel.add(box, face);
  rig.add(pole, panel);
  rig.traverse((o) => { if (o.isMesh) o.castShadow = o.receiveShadow = o !== face; });
  const b = { stop, rig, panel, pole, H, bottom, canvas, tex, drawn: "", scale: 0 };
  scaleBoard(b, 1);
  return b;
}

/** Panel scale s; true if it changed. */
export function scaleBoard(b, s) {
  if (Math.abs(s - b.scale) < 0.01) return false;
  b.scale = s;
  b.panel.scale.setScalar(s);
  const h = b.bottom + (b.H * s) / 2; // pole reaches up behind the panel
  b.pole.scale.y = h;
  b.pole.position.y = h / 2;
  return true;
}

/** Redraw the display if anything visible changed; true if it did. dir:
 *  where this side's buses go ("Friedberg / Bad Nauheim"), or "". */
export function drawBoard(b, rows, now, offline, dir = "") {
  const { canvas, stop } = b;
  const sig = `${fmtHM(now)}|${offline}|${dir}|${rows.map((r) => `${r.line}${r.dest}${r.cancelled}${when(r.dep, now)}`).join("|")}`;
  if (sig === b.drawn) return false;
  b.drawn = sig;
  const g = canvas.getContext("2d"), W = canvas.width, H = canvas.height;
  // Header: the stop and the clock, then this side's direction.
  const top = dir ? 112 : 86, ty = dir ? 38 : 45;
  g.fillStyle = "#0e1622"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#1b2a40"; g.fillRect(0, 0, W, top);
  g.textBaseline = "middle";
  g.font = `700 ${dir ? 40 : 44}px system-ui, sans-serif`; g.fillStyle = "#ffffff";
  g.textAlign = "left"; g.fillText(stop.name, 22, ty, W - 190);
  g.textAlign = "right"; g.fillStyle = "#ffc23a"; g.fillText(fmtHM(now), W - 22, ty);
  g.textAlign = "left";
  if (dir) { g.font = "600 30px system-ui, sans-serif"; g.fillStyle = "#9fc4ff"; g.fillText(`Richtung ${dir}`, 22, 84, W - 44); }
  if (offline || !rows.length) {
    g.fillStyle = "#9fb0c4"; g.font = "600 42px system-ui, sans-serif";
    g.textAlign = "center"; g.fillText(offline ? "keine Daten" : "keine Abfahrten", W / 2, top + (H - top) / 2);
    b.tex.needsUpdate = true;
    return true;
  }
  const y0 = top + 8, rh = (H - y0) / 3;
  rows.slice(0, 3).forEach((r, q) => {
    const y = y0 + rh * q + rh / 2;
    if (q) { g.fillStyle = "#24344c"; g.fillRect(16, y0 + rh * q - 1, W - 32, 2); }
    g.fillStyle = rgbCss(lineColor(r.line));
    g.beginPath(); g.roundRect(16, y - 30, 128, 60, 10); g.fill();
    g.fillStyle = "#fff"; g.font = "800 36px system-ui, sans-serif"; g.textAlign = "center";
    g.fillText(r.line, 80, y + 1, 116);
    const w = r.cancelled ? "fällt aus" : when(r.dep, now);
    g.textAlign = "right"; g.font = "700 40px system-ui, sans-serif";
    g.fillStyle = r.cancelled ? "#ff6b5b" : w === "jetzt" ? "#ffc23a" : "#ffffff";
    g.fillText(w, W - 18, y + 1);
    const ww = g.measureText(w).width;
    g.textAlign = "left"; g.font = "600 36px system-ui, sans-serif"; g.fillStyle = "#e8eef6";
    let dest = r.dest;
    const room = W - 18 - ww - 24 - 160;
    while (dest.length > 3 && g.measureText(dest).width > room) dest = dest.slice(0, -2).trimEnd() + "…";
    g.fillText(dest, 160, y + 1);
  });
  b.tex.needsUpdate = true;
  return true;
}
