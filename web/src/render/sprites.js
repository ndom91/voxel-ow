// Canvas-drawn textures: the label plates (above buses and planes) and the
// radial glow used for halos and light pools.
import { CanvasTexture, SRGBColorSpace, Sprite, SpriteMaterial } from "three";

export function canvasTexture(c) {
  const tex = new CanvasTexture(c);
  tex.anisotropy = 4;
  tex.colorSpace = SRGBColorSpace;
  return tex;
}

const probe = document.createElement("canvas").getContext("2d");
/** Rendered width of text in a CSS font, in canvas pixels. */
export function textWidth(font, text) {
  probe.font = font;
  return probe.measureText(text).width;
}

/** A canvas of w x h with draw(ctx) applied. */
export function drawCanvas(w, h, draw) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  draw(c.getContext("2d"));
  return c;
}

/** Billboard anchored at its bottom centre, drawn on top of the scene. Sized
 *  per frame from userData.px (half its pixel size) by its owner. */
export function labelSprite(tex, w, h, kind, renderOrder = 10) {
  const s = new Sprite(new SpriteMaterial({ map: tex, depthTest: false, transparent: true, fog: false }));
  s.center.set(0.5, 0);
  s.renderOrder = renderOrder;
  s.userData = { kind, px: [w / 2, h / 2] };
  return s;
}

// A plate in the map labels' style (labels.css .poi-box): a square box with
// a 2 px border, an optional badge (Jersey 10 on a colour) and pixel arrow
// (the pixel fonts have no U+2192), then the text, with the pixel pointer
// under its middle. Light by day, dark at night, like the map labels.
const PLATE_THEME = {
  day: { bg: "#f4efe3", fg: "#2f3447", border: "#2f3447", shadow: "rgba(0,0,0,0.22)" },
  night: { bg: "#232838", fg: "#ece6d6", border: "#0e1119", shadow: "rgba(0,0,0,0.55)" },
};
const ARROW = [[4, 0, 1], [4, 1, 2], [0, 2, 7], [4, 3, 2], [4, 4, 1]]; // x/arrow rows: [x, y, w]
const POINTER = [[0, 0, 10], [2, 2, 6], [4, 4, 2]]; // label/pointer.svg: [x, y, w], each 2 rows
function drawPlate({ badge, arrow, text }, th) {
  const S = 2; // canvas px per CSS px (crisp on 2x screens)
  // Layout in CSS px; the context is scaled by S, so fonts are too.
  const fontB = '400 18px "Jersey 10", monospace', font = '600 15px "Pixelify Sans", monospace';
  const bw = 2, padL = badge ? 3 : 8, padR = 8, padY = 2, gap = 6, rowH = 18, ptrH = 6, shadow = 2;
  const badgeW = badge ? Math.ceil(textWidth(fontB, badge.text)) + 10 : 0, textW = Math.ceil(textWidth(font, text));
  const boxW = bw + padL + (badge ? badgeW + gap : 0) + (arrow ? 7 + gap : 0) + textW + padR + bw, boxH = bw + padY + rowH + padY + bw;
  const w = boxW, h = boxH + ptrH + shadow;
  return drawCanvas(w * S, h * S, (g) => {
    g.scale(S, S);
    const box = (dy, col) => { g.fillStyle = col; g.fillRect(0, dy, boxW, boxH); for (const [x, y, rw] of POINTER) g.fillRect((boxW - 10) / 2 + x, boxH + dy + y, rw, 2); };
    box(shadow, th.shadow);
    box(0, th.border);
    g.fillStyle = th.bg; g.fillRect(bw, bw, boxW - 2 * bw, boxH - 2 * bw);
    let x = bw + padL;
    const y = bw + padY;
    g.textBaseline = "middle";
    if (badge) {
      g.fillStyle = badge.color; g.fillRect(x, y, badgeW, rowH);
      g.textAlign = "center"; g.font = fontB; g.fillStyle = "#fff7ee"; g.fillText(badge.text, x + badgeW / 2, y + rowH / 2 + 1);
      x += badgeW + gap;
    }
    g.fillStyle = th.fg;
    if (arrow) {
      for (const [ax, ay, aw] of ARROW) g.fillRect(x + ax, y + (rowH - 5) / 2 + ay, aw, 1);
      x += 7 + gap;
    }
    g.textAlign = "left"; g.font = font; g.fillText(text, x, y + rowH / 2 + 1);
  });
}

/** Plate sprite ({ badge?: { text, color }, arrow?, text }); userData.setNight(on)
 *  swaps its texture (clones share the material, so one call covers them all). */
export function plateLabel(content, kind, renderOrder) {
  const day = drawPlate(content, PLATE_THEME.day);
  const tex = { day: canvasTexture(day), night: canvasTexture(drawPlate(content, PLATE_THEME.night)) };
  const s = labelSprite(tex.day, day.width, day.height, kind, renderOrder);
  s.userData.setNight = (on) => {
    const map = on ? tex.night : tex.day;
    if (s.material.map !== map) { s.material.map = map; s.material.needsUpdate = true; }
  };
  return s;
}

/** Radial gradient texture, stops = [[at, css colour], ...]. */
export function glowTexture(stops) {
  const c = drawCanvas(128, 128, (g) => {
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    for (const [at, col] of stops) grad.addColorStop(at, col);
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
  });
  return new CanvasTexture(c);
}
