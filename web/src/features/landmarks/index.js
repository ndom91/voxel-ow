// Clickable landmarks (meta.landmarks, from data/landmarks.json): a click or
// tap on a landmark's building or its place label opens the popover.
// Landmarks with a POI label use it; the others get a minor (tier 3) label of
// their own. Labels are DOM elements (labels.js) with their own handlers;
// buildings are found by marching the ray through the grid (pick.js) and
// looking the hit cell up in the landmarks' footprint masks. Hover picks at
// most once per frame, and only after the pointer or the camera moved.
import { BufferGeometry, DoubleSide, Float32BufferAttribute, Mesh, MeshBasicMaterial, Raycaster, Vector2, Vector3 } from "three";
import { on } from "../../core/events.js";
import { invalidate, onFrame, signal } from "../../core/frame.js";
import { N, gridI, gridJ, inGrid, toWorld, vox } from "../../core/grid.js";
import { tileLayers } from "../../render/mesh-core.js";
import { bindKey, onEscape } from "../../ui/keys.js";
import { createPicker, decodeFootprint, inFootprint } from "./pick.js";
import { createPopover } from "./popover.js";

// Label category of a landmark without a POI label.
function landmarkCat(m) {
  if (m.kind === "church" || m.kind === "chapel") return "church";
  if (m.kind === "stream") return "water";
  if (m.kind === "monument" && /kreuz|piet/i.test(m.title)) return "church";
  return "sight";
}

// Translucent shell over columns of a w x h grid of cells: sel(x, y) picks
// the cells, top(x, y) is the height of any cell (outside the grid too), and
// P(x, y, z) -> [X, Y, Z] places a grid point (cell corners at whole x, y) in
// the world. Side faces drop to the lower neighbour, pushed out a little.
function shellGeometry(w, h, sel, top, P) {
  const pos = [];
  const quad = (a, b, c, e) => pos.push(...a, ...b, ...c, ...a, ...c, ...e);
  const e = 0.04; // lift off the faces underneath
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!sel(x, y)) continue;
    const z = top(x, y) + e;
    quad(P(x, y, z), P(x + 1, y, z), P(x + 1, y + 1, z), P(x, y + 1, z));
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const hn = top(x + dx, y + dy);
      if (hn >= z - e) continue;
      const z0 = hn, z1 = z;
      if (dx === 1) quad(P(x + 1 + e, y, z0), P(x + 1 + e, y + 1, z0), P(x + 1 + e, y + 1, z1), P(x + 1 + e, y, z1));
      else if (dx === -1) quad(P(x - e, y + 1, z0), P(x - e, y, z0), P(x - e, y, z1), P(x - e, y + 1, z1));
      else if (dy === 1) quad(P(x + 1, y + 1 + e, z0), P(x, y + 1 + e, z0), P(x, y + 1 + e, z1), P(x + 1, y + 1 + e, z1));
      else quad(P(x, y - e, z0), P(x + 1, y - e, z0), P(x + 1, y - e, z1), P(x, y - e, z1));
    }
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  return g;
}

// The footprint's cells of the world grid (stepped).
function highlightGeometry(f, cellTop) {
  return shellGeometry(f.w, f.h, (x, y) => f.bits[y * f.w + x] === 1,
    (x, y) => (inGrid(f.i + x, f.j + y) ? cellTop(f.i + x, f.j + y) : 0), (x, y, z) => toWorld(f.i + x, f.j + y, z).toArray());
}

// Grid point (x, y) of a turned frame {x, y, a} (house tile, turned model) ->
// fractional world cell.
function turnedPoint(t) {
  const a = (t.a * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return (x, y) => [t.x + x * c - y * s, t.y + x * s + y * c];
}

/**
 * Straight hover shells, built while the layers they need are still there
 * (setup): for a landmark whose building is drawn by a house tile, the tile
 * cells of that building (tile building cells whose centre lies on the
 * footprint) plus a ring of open tile cells around, in the tile's frame; for
 * a landmark on a turned model (the church), the turned volume's column tops.
 * -> geometry, or null to keep the stepped cell shell.
 */
function straightShell(f, meta, L, picker) {
  if (!f) return null;
  const at = (wx, wy) => { const i = Math.floor(wx), j = Math.floor(wy); return inGrid(i, j) ? j * N + i : -1; };
  const marked = (k) => L.tile_lo && L.tile_hi && (L.tile_lo[k] | (L.tile_hi[k] << 8));
  // Height the world draws at a cell: tiled houses are open ground there.
  const worldTop = (k) => (k < 0 ? 0 : marked(k) ? L.terr[k] : picker.cellTop(k % N, (k - (k % N)) / N));
  // Turned model under the footprint.
  for (const m of meta.models || []) {
    const r = m.rot;
    if (!r?.vol) continue;
    let on = false;
    for (let y = 0; y < f.h && !on; y++) for (let x = 0; x < f.w && !on; x++) {
      if (!f.bits[y * f.w + x]) continue;
      const i = f.i + x - m.i, j = f.j + y - m.j;
      on = i >= 0 && j >= 0 && i < m.sx && j < m.sy;
    }
    if (!on) continue;
    const tops = new Int16Array(r.sx * r.sy).fill(-1);
    for (let z = 0; z < r.sz; z++) for (let q = 0; q < r.sx * r.sy; q++) if (r.vol[z * r.sx * r.sy + q]) tops[q] = r.z + z + 1;
    const wp = turnedPoint(r);
    const inside = (x, y) => x >= 0 && y >= 0 && x < r.sx && y < r.sy;
    const centre = (x, y) => at(...wp(x + 0.5, y + 0.5));
    return shellGeometry(r.sx, r.sy, (x, y) => tops[y * r.sx + x] >= 0,
      (x, y) => (inside(x, y) && tops[y * r.sx + x] >= 0 ? tops[y * r.sx + x] : L.terr[Math.max(0, centre(x, y))]),
      (x, y, z) => toWorld(...wp(x, y), z).toArray());
  }
  // House tiles of the footprint's cells.
  if (!meta.tiles || !meta.tileBytes || !L.tile_lo || !L.tile_hi) return null;
  const ids = new Set();
  for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
    if (!f.bits[y * f.w + x] || !inGrid(f.i + x, f.j + y)) continue;
    const t = marked((f.j + y) * N + f.i + x);
    if (t) ids.add(t - 1);
  }
  if (!ids.size) return null;
  const geoms = [];
  const names = meta.tile_layers, per = names.length;
  let off = 0;
  const offs = meta.tiles.map((t) => { const o = off; off += per * t.w * t.h; return o; });
  for (const id of ids) {
    const t = meta.tiles[id];
    const { terr, top } = tileLayers({ ...t, off: offs[id] }, meta.tileBytes, names, 0).L;
    const wp = turnedPoint(t);
    const inside = (x, y) => x >= 0 && y >= 0 && x < t.w && y < t.h;
    const isB = (x, y) => inside(x, y) && top[y * t.w + x] > terr[y * t.w + x];
    const centre = (x, y) => at(...wp(x + 0.5, y + 0.5));
    const mine = (x, y) => { if (!isB(x, y)) return false; const k = centre(x, y); return k >= 0 && inFootprint(f, k % N, (k - (k % N)) / N); };
    const ring = (x, y) => inside(x, y) && !isB(x, y) && (mine(x + 1, y) || mine(x - 1, y) || mine(x, y + 1) || mine(x, y - 1));
    geoms.push(shellGeometry(t.w, t.h, (x, y) => mine(x, y) || ring(x, y),
      (x, y) => (isB(x, y) ? top[y * t.w + x] : worldTop(centre(x, y))), (x, y, z) => toWorld(...wp(x, y), z).toArray()));
  }
  if (geoms.length === 1) return geoms[0];
  const pos = geoms.flatMap((g) => Array.from(g.attributes.position.array));
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  return g;
}

// Three points on a shell's top, spread out: the highest vertex, the top
// vertex farthest from it, then the one farthest from both. Top: the upper
// fifth of the shell's height range.
function roofPoints(g) {
  const a = g.attributes.position, pts = [];
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < a.count; k++) { lo = Math.min(lo, a.getY(k)); hi = Math.max(hi, a.getY(k)); }
  for (let k = 0; k < a.count; k++) if (a.getY(k) >= hi - (hi - lo) / 5) pts.push(new Vector3(a.getX(k), a.getY(k), a.getZ(k)));
  if (!pts.length) return [];
  const out = [pts.reduce((b, p) => (p.y > b.y ? p : b))];
  const gap = (p) => Math.min(...out.map((q) => q.distanceTo(p))); // to the points picked so far
  while (out.length < 3) out.push(pts.reduce((b, p) => (gap(p) > gap(b) ? p : b)));
  return out;
}

/** -> { picker, searchEntries, openFor(entry), hintTargets() } or null without landmarks. */
export function setupLandmarks({ meta, L, scene, labels, nav, renderer, clicks }) {
  const { cam } = nav;
  const canvas = renderer.domElement;
  const items = (meta.landmarks || []).map((d) => ({ ...d, mask: decodeFootprint(d.fp), labels: d.labels || [], marks: [], hl: null }));
  if (!items.length) return null;
  const byId = new Map(items.map((m) => [m.id, m]));
  const picker = createPicker(L, meta.models || []);
  // Straight shells need the tile layers and markers, which go after setup.
  for (const m of items) {
    try { m.hlGeom = straightShell(m.mask, meta, L, picker); } catch (e) { console.warn(`landmark ${m.id}: stepped hover shell`, e); }
  }

  // ---- labels: the landmarks' POI labels, plus a minor label for those
  // without one. They open the popover; presses, wheel and drags that start
  // on them are passed on to the map, so a label never blocks panning.
  const markOwner = new Map();
  const sameTitle = (m) => items.filter((x) => x.title === m.title).length > 1;
  const addressOf = (m) => (m.facts || []).find((f) => f.label === "Adresse")?.value;
  const forward = (e) => { canvas.dispatchEvent(new e.constructor(e.type, e)); if (e.type === "wheel") e.preventDefault(); };
  function linkLabel(mark, m) {
    const { el } = mark;
    labels.setClickable(mark, true);
    el.addEventListener("pointerdown", forward);
    el.addEventListener("wheel", forward, { passive: false });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse" && !e.buttons && hover !== m) { hover = m; paint(); } });
    el.addEventListener("pointerleave", () => { if (hover === m) { hover = null; paint(); } });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      pop.show(m);
    });
    markOwner.set(el, m);
    m.marks.push(mark);
  }
  for (const m of items) {
    for (const k of m.labels) { const mark = labels.poi(k); if (mark) linkLabel(mark, m); }
    if (!m.marks.length) {
      m.pin = labels.add({ text: m.title, x: m.x, y: m.y, z: m.z + vox(2), kind: "landmark", cat: landmarkCat(m), tier: 3, clickable: true });
      linkLabel(m.pin, m);
    }
    m.searchText = m.pin && sameTitle(m) && addressOf(m) ? `${m.title}, ${addressOf(m)}` : m.title;
  }
  const ownerOf = (node) => markOwner.get(node?.closest?.(".poi")) || null;

  const rc = new Raycaster(), ndc = new Vector2(), o = new Vector3(), d = new Vector3();
  // Landmark whose building is under client pixel (x, y): the first column the ray hits.
  function pickAt(x, y) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    cam.updateMatrixWorld();
    rc.setFromCamera(ndc, cam);
    const ro = rc.ray.origin, rd = rc.ray.direction;
    o.set(gridI(ro.x), gridJ(ro.z), ro.y);
    d.set(rd.x, -rd.z, rd.y);
    const h = picker.cast(o, d);
    return h ? items.find((m) => inFootprint(m.mask, h.i, h.j)) || null : null;
  }

  // ---- highlight: hovered and open landmarks.
  const hlMat = new MeshBasicMaterial({ color: 0xffb347, transparent: true, opacity: 0.32, depthWrite: false, side: DoubleSide, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  const hlMatOpen = hlMat.clone();
  hlMatOpen.opacity = 0.42;
  function highlightMesh(m) {
    if (m.hl === null && m.mask) {
      m.hl = new Mesh(m.hlGeom || highlightGeometry(m.mask, picker.cellTop), hlMat);
      m.hl.renderOrder = 3;
      m.hl.visible = false;
      scene.add(m.hl);
    }
    return m.hl;
  }
  let hover = null;
  const flashed = new Set(); // idle hints with reduced motion
  function paint() {
    for (const m of items) {
      const on = m === hover || m === pop.open || flashed.has(m);
      const hl = on ? highlightMesh(m) : m.hl;
      if (hl) { hl.visible = on; hl.material = m === pop.open ? hlMatOpen : hlMat; }
    }
    clicks?.hover("landmark", Boolean(hover));
    invalidate();
  }
  const pop = createPopover(cam, paint);

  // ---- input. Clicks come through the ordered map pickers (clicks.js,
  // main.js): the picker below opens a landmark, or closes the popover when
  // the click went elsewhere. A press only clears the hover here.
  let ptr = null, pickDue = false;
  addEventListener("pointerdown", (e) => {
    if (e.isTrusted && hover && !pop.contains(e.target)) { hover = null; paint(); }
  }, { capture: true, signal });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" && !e.buttons) { ptr = [e.clientX, e.clientY]; pickDue = true; }
  });
  canvas.addEventListener("pointerleave", () => { ptr = null; if (hover) { hover = null; paint(); } });

  // Esc closes the popover before anything else; I: info on the landmark
  // nearest the middle of the screen.
  onEscape(() => { if (!pop.open) return false; pop.hide(true); return true; }, 0);
  const tmp = new Vector3();
  bindKey("i", () => {
    let best = null, bd = 0.6 * Math.min(innerWidth, innerHeight);
    for (const m of items) {
      toWorld(m.x, m.y, m.z, tmp).project(cam);
      const dd = Math.hypot(tmp.x * innerWidth / 2, tmp.y * innerHeight / 2);
      if (Math.abs(tmp.z) <= 1 && dd < bd) { bd = dd; best = m; }
    }
    if (best && best === pop.open) pop.hide(true);
    else if (best) pop.show(best);
  });

  // ---- per frame: hover (only after the pointer or camera moved), and the
  // open popover's position.
  on("view", () => { pickDue = true; });
  onFrame(() => {
    if (ptr && !clicks?.pressing && pickDue) {
      pickDue = false;
      const m = pickAt(ptr[0], ptr[1]);
      if (m !== hover) { hover = m; paint(); }
    }
    if (pop.open) pop.place();
  });

  return {
    /** Idle hints (hints.js): -> [{ anchor, sparkles (three world points on
     *  the hover shell's top, spread out; none without a footprint), labels
     *  (elements), flash(on) (the hover shell, reduced motion) }]. */
    hintTargets: () => items.map((m) => {
      if (m.mask && !m.hlGeom) m.hlGeom = highlightGeometry(m.mask, picker.cellTop);
      return {
        anchor: toWorld(m.x, m.y, m.z), sparkles: (m.roof ??= m.hlGeom ? roofPoints(m.hlGeom) : []), labels: m.marks.map((k) => k.el),
        flash: (on) => { if (on) flashed.add(m); else flashed.delete(m); paint(); },
      };
    }),
    /** Map picker (clicks.js): a landmark's label or building. */
    picker: {
      own: ownerOf,
      pick: pickAt,
      open: (m, at) => pop.show(m, { at }),
      close: () => pop.hide(false),
      current: () => pop.open,
      contains: (node) => pop.contains(node),
    },
    // Search: the pins' landmarks (the others are found by their labels).
    searchEntries: items.filter((m) => m.pin).map((m) => ({ text: m.searchText, kind: "sight", cat: m.pin.spec.cat, x: m.x, y: m.y, alias: `${addressOf(m) || ""} sehenswuerdigkeit denkmal`, landmark: m.id })),
    /** Open the landmark a search result points at (by id, or by its label). */
    openFor: (e) => {
      const m = (e.landmark && byId.get(e.landmark)) || items.find((x) => x.labels.some((k) => meta.labels[k].text === e.text && Math.hypot(meta.labels[k].x - e.x, meta.labels[k].y - e.y) < 2));
      if (m) { pop.show(m); pop.makeRoom(nav); }
    },
  };
}
