// Map labels. Street names lie flat on the roads as 3D meshes (Monocraft,
// a day and a night texture swapped on "night"). Place labels (POIs, bus
// stops, landmarks) are a DOM overlay over the canvas: a bordered box with a
// category tile and the name, and a stepped pointer whose tip sits on the
// place. They're laid out only when the view, the HUD or the window changes:
// shown by zoom per kind, kept out of the HUD and off the screen edges
// (flipping to one side first), and decluttered by tier and priority.
import "./labels.css";
import { DataTexture, Group, LinearFilter, LinearMipmapLinearFilter, Mesh, MeshBasicMaterial, PlaneGeometry, SRGBColorSpace, Vector3 } from "three";
import wappen from "../assets/pixel/brand/wappen-32x36.png";
import pointerSvg from "../assets/pixel/label/pointer.svg?raw";
import { on } from "./core/events.js";
import { invalidate, onResize, signal } from "./core/frame.js";
import { RES, U, gridI, gridJ, heightAt, toWorld } from "./core/grid.js";

// Old kind colours, still used by the search list.
const PRIORITY = { street: 0, place: 1, church: 2, school: 3, civic: 4, bus: 5, food: 6, shop: 7, farm: 8, water: 9, landmark: 10 };

const TILE_URLS = {
  14: import.meta.glob("../assets/pixel/icons/category-tiles/*-14.svg", { eager: true, query: "?url", import: "default" }),
  21: import.meta.glob("../assets/pixel/icons/category-tiles/*-21.svg", { eager: true, query: "?url", import: "default" }),
};
const tileUrl = (cat, px) => TILE_URLS[px][`../assets/pixel/icons/category-tiles/${cat}-${px}.svg`];
export const CATEGORIES = ["sight", "church", "water", "school", "food", "civic", "fire", "bus-stop", "shop", "health"];

// Street names use Monocraft, an OFL pixel font (web/fonts, inlined by the
// build). Its em is 9 font pixels, so at 9px each glyph pixel is exactly
// one canvas pixel. The alpha is thresholded into a hard mask and a 1-pixel
// square halo is grown around it. The texture is tiny (one texel per font
// pixel, 0.5 m on the ground). pixelMap() keeps texel edges sharp but
// antialiased when magnified, and mipmaps stop shimmer when zoomed out.
const LABEL_FONT = '9px "Monocraft"';
const STREET_PX_M = 0.5;
export const labelFontReady = () => document.fonts.load(LABEL_FONT, "Straße").catch((e) => console.warn("label font:", e));

function pixelMap(shader) {
  shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", `
    vec2 texSize = vec2(textureSize(map, 0)), texel = vMapUv * texSize;
    vec2 box = clamp(fwidth(texel), 1e-4, 1.0), t = texel - 0.5 * box;
    vec2 uvPix = (floor(t) + 0.5 + smoothstep(1.0 - box, vec2(1.0), fract(t))) / texSize;
    diffuseColor *= textureGrad(map, uvPix, dFdx(vMapUv), dFdy(vMapUv));`);
}

function streetLabel(lab) {
  // Canvas rows: 1 clear + 1 halo + 10 ascent | baseline | 2 descent + 1 halo + 1 clear.
  const h = 16, base = 12;
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.font = LABEL_FONT;
  c.width = Math.ceil(ctx.measureText(lab.text).width) + 4;
  c.height = h;
  ctx.font = LABEL_FONT; // resizing resets the context
  ctx.fillText(lab.text, 2, base);
  const cw = c.width, src = ctx.getImageData(0, 0, cw, h).data;
  let x0 = cw, x1 = 0;
  for (let k = 0; k < cw * h; k++) if (src[4 * k + 3] >= 128) { x0 = Math.min(x0, k % cw); x1 = Math.max(x1, k % cw); }
  // Crop to the ink plus halo and clear columns; 0 empty, 1 halo, 2 ink.
  const w = Math.max(1, x1 - x0 + 5), cls = new Uint8Array(w * h);
  const ink = (x, y) => x >= 0 && x < cw && y >= 0 && y < h && src[4 * (y * cw + x) + 3] >= 128;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = x + x0 - 2;
    if (ink(sx, y)) { cls[y * w + x] = 2; continue; }
    for (let dy = -1; dy <= 1 && !cls[y * w + x]; dy++) for (let dx = -1; dx <= 1; dx++) if (ink(sx + dx, y + dy)) { cls[y * w + x] = 1; break; }
  }
  // Day: dark text, light halo. Night: light text, dark halo. Clear texels
  // carry the halo colour so filtering doesn't fringe.
  const tex = [false, true].map((night) => {
    const text = night ? [232, 226, 210, 230] : [31, 35, 42, 255];
    const halo = night ? [18, 24, 38, 209] : [255, 255, 255, 235];
    const pal = [[...halo.slice(0, 3), 0], halo, text];
    const d = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(pal[cls[y * w + x]], ((h - 1 - y) * w + x) * 4);
    const t = new DataTexture(d, w, h);
    t.colorSpace = SRGBColorSpace;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    t.needsUpdate = true;
    return t;
  });
  const px = STREET_PX_M / RES; // grid cells per font pixel
  const mat = new MeshBasicMaterial({ map: tex[0], transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 });
  mat.onBeforeCompile = pixelMap;
  // One segment per grid cell along the text, each lifted to the road under
  // it, so the label drapes over slopes. A single flat plane at the window's
  // highest terrain floated up to a metre over sloping streets, and cars
  // drove through the text.
  const len = w * px, geo = new PlaneGeometry(len, h * px, Math.max(1, Math.ceil(len)), 1);
  const m = new Mesh(geo, mat);
  m.rotation.order = "YXZ";
  m.rotation.y = lab.angle;
  m.rotation.x = -Math.PI / 2;
  toWorld(lab.x, lab.y, lab.z, m.position);
  m.updateMatrixWorld(true);
  const pos = geo.attributes.position, v = new Vector3();
  for (let k = 0; k < pos.count; k++) {
    // The road under the text's centre line at this vertex: the highest cell
    // within one cell, so the label rides on step tops and never dips under
    // them (local z is world up: the plane lies flat).
    v.set(pos.getX(k), 0, 0).applyMatrix4(m.matrixWorld);
    const i = Math.floor(gridI(v.x)), j = Math.floor(gridJ(v.z));
    let top = 0;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) top = Math.max(top, heightAt(i + di, j + dj));
    pos.setZ(k, top + 0.1 - m.position.y);
  }
  geo.computeBoundingSphere();
  // Flipping turns the texture, not the mesh, whose heights follow the road.
  const uv = geo.attributes.uv, uvs = [uv.array.slice(), uv.array.map((x) => 1 - x)];
  m.renderOrder = 2;
  m.userData = { kind: "street", hWorld: h * px, tex, uv, uvs, angle: lab.angle, flip: 0 };
  return m;
}

/** Swap a [day, night] textured object's map; true if it changed. */
function setNightLook(o, night) {
  const map = o.userData.tex[night ? 1 : 0];
  if (o.material.map === map) return false;
  o.material.map = map;
  return true;
}

// Street labels lie flat at a fixed angle, so seen from the other side they
// read upside down. Whenever the view changes, each label's text direction
// is projected to the screen. If it points more than 100° away from
// left-to-right, the label's texture turns 180° (the mesh stays: it follows
// the road's heights).
// The 20° band either side of 90° is hysteresis, so labels don't flicker
// near the threshold.
const FLIP_AT = (100 * Math.PI) / 180;
function flipStreets(streets, cam) {
  cam.updateMatrixWorld();
  const e = cam.matrixWorld.elements; // camera right = e[0..2], up = e[4..6]
  for (const o of streets) {
    const u = o.userData, a = u.angle + u.flip * Math.PI;
    const dx = Math.cos(a), dz = -Math.sin(a); // text direction on the ground
    if (Math.abs(Math.atan2(dx * e[4] + dz * e[6], dx * e[0] + dz * e[2])) <= FLIP_AT) continue;
    u.flip ^= 1;
    u.uv.array.set(u.uvs[u.flip]);
    u.uv.needsUpdate = true;
  }
}

// ---- place labels (DOM overlay)

const PTR_W = 10, PTR_H = 6; // label/pointer.svg; its tip is the middle 2px of the bottom row
const PTR_OFF = 16; // flipped: pointer centre this far in from the box's corner (brief: 12–24)
const HUD_PAD = 8, HUD_DEPTH = 10; // no-go margin around HUD rects; slabs' side faces hang below them
const EDGE = 4; // screen-edge margin
const GAP = 2; // minimum space between two labels

// Disclosure chevrons after the name of a clickable label (tier 2 and 3;
// the village name keeps its look), drawn in the label's text colour.
const CHEVRONS = {
  2: ["XX....", "XXX...", ".XXX..", "..XXX.", "...XXX", "..XXX.", ".XXX..", "XXX...", "XX...."],
  3: ["X...", "XX..", ".XX.", "..XX", ".XX.", "XX..", "X..."],
};
const chevronSvg = (rows) => {
  const rects = rows.flatMap((r, y) => [...r].map((c, x) => (c === "X" ? `<rect x="${x}" y="${y}" width="1" height="1"/>` : ""))).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${rows[0].length}" height="${rows.length}" viewBox="0 0 ${rows[0].length} ${rows.length}" shape-rendering="crispEdges" fill="currentColor" aria-hidden="true">${rects}</svg>`;
};

// Zoom range per kind, in screen px per metre (as the sprite labels had).
function zoomOk(kind, pxPerM) {
  if (kind === "place") return pxPerM > 0.4 && pxPerM < 2.2; // village name only zoomed out; it would sit on the church
  if (kind === "church") return pxPerM > 1.0;
  if (kind === "bus") return pxPerM > 2.2;
  if (kind === "landmark") return pxPerM > 1.6;
  return pxPerM > 1.4;
}

function poiElement(spec) {
  const el = document.createElement("div");
  el.className = `poi t${spec.tier}`;
  const box = document.createElement("div");
  box.className = "poi-box";
  const tile = document.createElement("img");
  tile.className = "poi-tile";
  tile.alt = "";
  tile.draggable = false;
  if (spec.tier === 0) Object.assign(tile, { src: wappen, width: 32, height: 36 });
  else {
    const px = spec.tier === 3 ? 14 : 21;
    Object.assign(tile, { src: tileUrl(spec.cat, px), width: px, height: px });
  }
  const name = document.createElement("span");
  name.className = "poi-name";
  name.textContent = spec.text;
  box.append(tile, name);
  const ptr = document.createElement("span");
  ptr.className = "poi-ptr";
  ptr.innerHTML = pointerSvg.trim();
  el.append(box, ptr);
  return { el, ptr };
}

// HUD rectangles (inflated) the labels must stay out of: every visible
// [data-hud] element, or the HUD corner blocks before those existed.
function hudRects() {
  let els = document.querySelectorAll("[data-hud]");
  if (!els.length) els = document.querySelectorAll("#ui .corner > *");
  const out = [];
  for (const e of els) {
    if (e.hidden || (e.checkVisibility && !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    out.push([r.left - HUD_PAD, r.top - HUD_PAD, r.right + HUD_PAD, r.bottom + HUD_PAD + HUD_DEPTH]);
  }
  return out;
}
const overlaps = (a, b, g = 0) => a[0] < b[2] + g && a[2] + g > b[0] && a[1] < b[3] + g && a[3] + g > b[1];

/** All labels from meta.labels (call after labelFontReady()). update(cam,
 *  pxPerUnit) runs each frame: street flips and visibility, and the place
 *  labels' layout when something changed. */
export function createLabels(meta, scene) {
  const group = new Group();
  for (const lab of meta.labels) if (lab.kind === "street") group.add(streetLabel(lab));
  scene.add(group);
  const streets = group.children;

  const root = document.createElement("div");
  root.className = "poi-layer";
  const ui = document.getElementById("ui");
  if (ui) ui.before(root); else document.body.append(root);

  const pois = [], byIndex = new Map();
  let sorted = [], measureDue = true, layoutDue = true, flipDue = true, visible = true;
  const anchor = new Vector3();

  /** Add a place label; spec = {text, x, y, z, kind, cat?, tier?,
   *  clickable?}. Returns its handle {el, spec, shown}. */
  function add(spec) {
    spec = { ...spec, tier: spec.tier ?? 2, cat: CATEGORIES.includes(spec.cat) ? spec.cat : "sight" };
    const p = { spec, ...poiElement(spec), pos: toWorld(spec.x, spec.y, spec.z), w: 0, h: 0, shown: false, at: "", tab: null, chev: null };
    root.append(p.el);
    pois.push(p);
    sorted = [...pois].sort((a, b) => a.spec.tier - b.spec.tier || (PRIORITY[a.spec.kind] ?? 10) - (PRIORITY[b.spec.kind] ?? 10));
    if (spec.clickable) setClickable(p, true);
    measureDue = layoutDue = true;
    return p;
  }
  const handle = (x) => (typeof x === "number" ? byIndex.get(x) : x);

  // The end of a clickable label: a departure tab (bus stops with a bus
  // soon) or else the chevron (not on the village name).
  function setEnd(p) {
    const box = p.el.firstChild, chev = p.el.classList.contains("clickable") && p.tab == null && p.spec.tier >= 2;
    if (chev && !p.chev) {
      p.chev = document.createElement("span");
      p.chev.className = "poi-chev";
      p.chev.innerHTML = chevronSvg(CHEVRONS[p.spec.tier === 3 ? 3 : 2]);
      box.append(p.chev);
    } else if (!chev && p.chev) { p.chev.remove(); p.chev = null; }
    measureDue = layoutDue = true;
  }
  /** Mark a place label (handle or meta.labels index) as opening something:
   *  pointer, hover and pressed looks, a chevron, keyboard focus. The
   *  features whose map picker owns the label (clicks.js own()) call this. */
  function setClickable(x, on = true) {
    const p = handle(x);
    if (!p || p.el.classList.contains("clickable") === on) return;
    p.el.classList.toggle("clickable", on);
    if (on) { p.el.tabIndex = 0; p.el.setAttribute("role", "button"); }
    else { p.el.removeAttribute("tabindex"); p.el.removeAttribute("role"); }
    setEnd(p);
  }
  /** A bus stop's departure tab: text ("4 min") or null for the chevron.
   *  The tab has a fixed min-width, so only showing or hiding it lays the
   *  labels out again. */
  function setTab(x, text) {
    const p = handle(x);
    if (!p || (text ?? null) === (p.tab?.textContent ?? null)) return;
    if (text == null) { p.tab.remove(); p.tab = null; setEnd(p); return; }
    if (p.tab) { p.tab.textContent = text; return; }
    p.tab = document.createElement("span");
    p.tab.className = "poi-tab";
    p.tab.textContent = text;
    p.el.firstChild.append(p.tab);
    setEnd(p);
  }
  meta.labels.forEach((lab, k) => { if (lab.kind !== "street") byIndex.set(k, add(lab)); });

  const relayout = () => { layoutDue = true; };
  on("view", () => { flipDue = layoutDue = true; });
  on("hud", relayout);
  onResize(relayout);
  // A HUD box that slides in (mobile bottom sheets) is measured mid-slide
  // by "hud"; lay out again once its animation or transition has ended.
  const settled = (e) => { if (e.target instanceof Element && e.target.matches("[data-hud], .sheet")) relayout(); };
  addEventListener("animationend", settled, { capture: true, signal });
  addEventListener("transitionend", settled, { capture: true, signal });
  on("settings", (s) => {
    visible = group.visible = s.labels;
    root.hidden = !s.labels;
    measureDue = layoutDue = true;
  });
  on("night", (night) => {
    for (const o of streets) setNightLook(o, night);
    root.classList.toggle("night", night);
    invalidate();
  });
  document.fonts.addEventListener("loadingdone", () => { measureDue = layoutDue = true; }, { signal });

  function layout(cam, pxPerM) {
    if (measureDue) {
      measureDue = false;
      for (const p of pois) { p.w = p.el.offsetWidth; p.h = p.el.offsetHeight + PTR_H; }
    }
    const W = innerWidth, H = innerHeight;
    const hud = hudRects();
    // A box is clear of the HUD and the screen edges; returns the first obstacle.
    const blocker = (b) => {
      if (b[0] < EDGE) return [-Infinity, 0, 0, 0];
      if (b[2] > W - EDGE) return [W, 0, Infinity, 0];
      if (b[1] < EDGE || b[3] > H - EDGE) return [b[0], 0, b[2], 0];
      return hud.find((r) => overlaps(b, r)) || null;
    };
    const placed = [];
    for (const p of sorted) {
      let left = 0, top = 0, px = 0, ok = zoomOk(p.spec.kind, pxPerM) && p.w > 0;
      if (ok) {
        anchor.copy(p.pos).project(cam);
        ok = Math.abs(anchor.z) <= 1;
        const ax = Math.round(((anchor.x + 1) / 2) * W), ay = Math.round(((1 - anchor.y) / 2) * H);
        top = ay - p.h;
        const box = (l) => [l, top, l + p.w, ay];
        // Centred; if that hits an edge or the HUD, extend the box to the
        // side away from the obstacle (then the other side), with the
        // pointer PTR_OFF from the corner.
        left = ax - Math.round(p.w / 2);
        const hit = ok && blocker(box(left));
        if (hit) {
          const toLeft = ax - p.w + PTR_OFF, toRight = ax - PTR_OFF;
          const order = (hit[0] + hit[2]) / 2 > ax ? [toLeft, toRight] : [toRight, toLeft];
          left = order.find((l) => !blocker(box(l)));
          ok = left !== undefined;
        }
        // Never overlap a label placed before it (higher tier / priority).
        if (ok) {
          const b = box(left);
          if (placed.some((q) => overlaps(b, q, GAP))) ok = false;
          else placed.push(b);
        }
        px = ax - left - PTR_W / 2;
      }
      if (ok !== p.shown) { p.shown = ok; p.el.classList.toggle("on", ok); }
      if (!ok) continue;
      p.dx = left - Math.round(((anchor.x + 1) / 2) * W); // kept by track()
      const at = `${left},${top},${px}`;
      if (at === p.at) continue;
      p.at = at;
      p.el.style.transform = `translate(${left}px, ${top}px)`;
      p.ptr.style.left = `${px}px`;
    }
  }

  // Between throttled layouts: the shown labels ride along with their
  // anchors, keeping the side layout() picked (no collision checks).
  function track(cam) {
    const W = innerWidth, H = innerHeight;
    for (const p of pois) {
      if (!p.shown) continue;
      anchor.copy(p.pos).project(cam);
      const ax = Math.round(((anchor.x + 1) / 2) * W), ay = Math.round(((1 - anchor.y) / 2) * H);
      const left = ax + p.dx, top = ay - p.h, at = `${left},${top},${-p.dx - PTR_W / 2}`;
      if (at === p.at) continue;
      p.at = at;
      p.el.style.transform = `translate(${left}px, ${top}px)`;
    }
  }

  function update(cam, pxPerUnit) {
    if (!visible) return;
    if (flipDue) { flipDue = false; flipStreets(streets, cam); }
    // Streets are 16 font pixels tall. Below one screen px per font pixel
    // the pixel font turns to mush, so they're hidden.
    for (const o of streets) o.visible = o.userData.hWorld * pxPerUnit >= 16;
    if (!layoutDue) return;
    const now = performance.now();
    if (now - lastLayout >= minGap) { layoutDue = false; lastLayout = now; layout(cam, pxPerUnit * U); }
    else track(cam);
  }
  let minGap = 0, lastLayout = -Infinity;

  return {
    group, root, update, add, setClickable, setTab,
    /** At most one full layout per ms (follow mode moves the view every
     *  frame); in between, shown labels only move with their places. 0: off. */
    throttle(ms) { minGap = ms; layoutDue = true; },
    /** The place label of meta.labels[k] (undefined for streets). */
    poi: (k) => byIndex.get(k),
    get visible() { return visible; },
  };
}
