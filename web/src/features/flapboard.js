// Split-flap board: a canvas grid of character tiles that flip into place.
import { CanvasTexture, LinearMipmapLinearFilter, SRGBColorSpace } from "three";

const COLS = 22, ROWS = 5, CHARS = " ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÜ0123456789.:-/";

export class FlapBoard {
  // instant: show new text at once, no flipping (screenshots).
  constructor(anisotropy = 4, instant = false) {
    // Big cells so the texture stays sharp on a 30 m board seen up close.
    this.cw = 84; this.ch = 120; this.pad = 44;
    this.instant = instant;
    this.canvas = document.createElement("canvas");
    this.canvas.width = COLS * this.cw + this.pad * 2;
    this.canvas.height = ROWS * this.ch + this.pad * 2;
    this.ctx = this.canvas.getContext("2d");
    this.texture = new CanvasTexture(this.canvas);
    this.texture.colorSpace = SRGBColorSpace;
    this.texture.anisotropy = anisotropy;
    this.texture.generateMipmaps = true;
    this.texture.minFilter = LinearMipmapLinearFilter;
    this.shown = Array.from({ length: ROWS }, () => Array(COLS).fill(" "));
    this.target = this.shown.map((r) => r.slice());
    this.flips = [];
    this.draw();
  }
  /** Flip to these lines; false if already showing (or flipping to) them. */
  set(lines) {
    const next = Array.from({ length: ROWS }, (_, r) => (lines[r] || "").toUpperCase().slice(0, COLS).padEnd(COLS).split(""));
    if (next.every((row, r) => row.join("") === this.target[r].join(""))) return false;
    this.flips = [];
    next.forEach((row, r) => row.forEach((c, k) => {
      if (c !== this.shown[r][k]) this.flips.push({ r, k, c, left: 4 + ((r * 7 + k * 3) % 7), next: 0, delay: k * 35 + r * 90 });
    }));
    this.target = next;
    this.started = null;
    if (this.instant) { this.shown = next; this.flips = []; this.draw(); }
    return true;
  }
  /** Advances the flips; true if the texture changed (needs a render). */
  tick(t) {
    if (!this.flips.length) return false;
    this.started ??= t;
    let changed = false;
    for (const f of this.flips) {
      if (t - this.started < f.delay || t < f.next) continue;
      f.left--;
      this.shown[f.r][f.k] = f.left <= 0 ? f.c : CHARS[Math.floor(Math.random() * CHARS.length)];
      f.next = t + 55;
      changed = true;
    }
    this.flips = this.flips.filter((f) => f.left > 0);
    if (changed) this.draw();
    return changed;
  }
  draw() {
    const { ctx, cw, ch, pad } = this;
    ctx.fillStyle = "#0b0c0f";
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.font = `800 ${Math.round(ch * 0.78)}px ui-monospace, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let r = 0; r < ROWS; r++) for (let k = 0; k < COLS; k++) {
      const x = pad + k * cw, y = pad + r * ch;
      ctx.fillStyle = "#23262d";
      ctx.beginPath(); ctx.roundRect(x + 3, y + 5, cw - 6, ch - 10, 8); ctx.fill();
      ctx.fillStyle = r === 0 ? "#ffd02e" : "#ffffff";
      ctx.fillText(this.shown[r][k], x + cw / 2, y + ch / 2 + 5);
      ctx.fillStyle = "rgba(0,0,0,0.7)";
      ctx.fillRect(x + 3, y + ch / 2 - 2, cw - 6, 4);
    }
    this.texture.needsUpdate = true;
  }
}
