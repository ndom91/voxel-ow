// Canvas-drawn textures: the pill labels (bus destinations) and the radial
// glow used for halos and light pools.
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

/** Speech-bubble pill: a rounded body bh tall, inset from the canvas edge,
 *  with a tail down to the bottom-centre point (h) of a w x h canvas. */
export function drawPill(ctx, w, h, bh, { fill, stroke = null, inset = 1, tail = 8, tailTop = bh - 2 }) {
  ctx.fillStyle = fill;
  ctx.beginPath(); ctx.roundRect(inset, inset, w - 2 * inset, bh - 2 * inset, (bh - 2 * inset) / 2); ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke(); }
  ctx.beginPath(); ctx.moveTo(w / 2 - tail, tailTop); ctx.lineTo(w / 2, h); ctx.lineTo(w / 2 + tail, tailTop); ctx.fill();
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
