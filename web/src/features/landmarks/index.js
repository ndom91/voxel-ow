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
import { gridI, gridJ, inGrid, toWorld, vox } from "../../core/grid.js";
import { bindKey, onEscape } from "../../ui/keys.js";
import { createPicker, decodeFootprint, inFootprint } from "./pick.js";
import { createPopover } from "./popover.js";

const CLICK_PX = { mouse: 5, pen: 8, touch: 12 }; // more movement than this is a drag

// Label category of a landmark without a POI label.
function landmarkCat(m) {
  if (m.kind === "church" || m.kind === "chapel") return "church";
  if (m.kind === "stream") return "water";
  if (m.kind === "monument" && /kreuz|piet/i.test(m.title)) return "church";
  return "sight";
}

// Translucent shell over a footprint's columns.
function highlightGeometry(f, cellTop) {
  const pos = [];
  const quad = (a, b, c, e) => pos.push(...a, ...b, ...c, ...a, ...c, ...e);
  const W = (i, z, j) => toWorld(i, j, z).toArray();
  const e = 0.04; // lift off the faces underneath
  for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
    if (!f.bits[y * f.w + x]) continue;
    const i = f.i + x, j = f.j + y, h = cellTop(i, j) + e;
    quad(W(i, h, j), W(i + 1, h, j), W(i + 1, h, j + 1), W(i, h, j + 1));
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const ni = i + di, nj = j + dj;
      const hn = inGrid(ni, nj) ? cellTop(ni, nj) : 0;
      if (hn >= h - e) continue;
      const z0 = hn, z1 = h;
      if (di === 1) quad(W(i + 1 + e, z0, j), W(i + 1 + e, z0, j + 1), W(i + 1 + e, z1, j + 1), W(i + 1 + e, z1, j));
      else if (di === -1) quad(W(i - e, z0, j + 1), W(i - e, z0, j), W(i - e, z1, j), W(i - e, z1, j + 1));
      else if (dj === 1) quad(W(i + 1, z0, j + 1 + e), W(i, z0, j + 1 + e), W(i, z1, j + 1 + e), W(i + 1, z1, j + 1 + e));
      else quad(W(i, z0, j - e), W(i + 1, z0, j - e), W(i + 1, z1, j - e), W(i, z1, j - e));
    }
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  return g;
}

/** -> { searchEntries, openFor(entry) } or null without landmarks. */
export function setupLandmarks({ meta, L, scene, labels, nav, renderer }) {
  const { cam } = nav;
  const canvas = renderer.domElement;
  const items = (meta.landmarks || []).map((d) => ({ ...d, mask: decodeFootprint(d.fp), labels: d.labels || [], marks: [], hl: null }));
  if (!items.length) return null;
  const byId = new Map(items.map((m) => [m.id, m]));
  const picker = createPicker(L, meta.models || []);

  // ---- labels: the landmarks' POI labels, plus a minor label for those
  // without one. They open the popover; presses, wheel and drags that start
  // on them are passed on to the map, so a label never blocks panning.
  const markOwner = new Map();
  const sameTitle = (m) => items.filter((x) => x.title === m.title).length > 1;
  const addressOf = (m) => (m.facts || []).find((f) => f.label === "Adresse")?.value;
  const forward = (e) => { canvas.dispatchEvent(new e.constructor(e.type, e)); if (e.type === "wheel") e.preventDefault(); };
  function linkLabel(mark, m) {
    const { el } = mark;
    el.classList.add("link");
    el.tabIndex = 0;
    el.setAttribute("role", "button");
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
      m.pin = labels.add({ text: m.title, x: m.x, y: m.y, z: m.z + vox(2), kind: "landmark", cat: landmarkCat(m), tier: 3 });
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
  const hlMat = new MeshBasicMaterial({ color: 0xffb347, transparent: true, opacity: 0.32, depthWrite: false, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  const hlMatOpen = hlMat.clone();
  hlMatOpen.opacity = 0.42;
  function highlightMesh(m) {
    if (m.hl === null && m.mask) {
      m.hl = new Mesh(highlightGeometry(m.mask, picker.cellTop), hlMat);
      m.hl.renderOrder = 3;
      m.hl.visible = false;
      scene.add(m.hl);
    }
    return m.hl;
  }
  let hover = null;
  function paint() {
    for (const m of items) {
      const on = m === hover || m === pop.open;
      const hl = on ? highlightMesh(m) : m.hl;
      if (hl) { hl.visible = on; hl.material = m === pop.open ? hlMatOpen : hlMat; }
    }
    canvas.style.cursor = hover ? "pointer" : "";
    invalidate();
  }
  const pop = createPopover(cam, paint);

  // ---- input. Presses are tracked on the window (capture) so the popover
  // closes on a click outside it, decided on release: a click or tap on a
  // landmark switches to it, a click elsewhere (map or another panel) closes,
  // and a drag (rotating, panning, pinching) leaves it alone.
  const down = new Map();
  let multi = false, ptr = null, pickDue = false;
  const opts = { capture: true, signal };
  addEventListener("pointerdown", (e) => {
    if (!e.isTrusted || pop.contains(e.target)) return; // untrusted: a label's press passed on to the map
    const lm = ownerOf(e.target);
    down.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now(), moved: false, onMap: e.target === canvas || !!lm, lm, button: e.button, open: pop.open });
    if (down.size > 1) multi = true;
    if (hover) { hover = null; paint(); }
  }, opts);
  addEventListener("pointermove", (e) => {
    const p = down.get(e.pointerId);
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > (CLICK_PX[e.pointerType] ?? 6)) p.moved = true;
  }, opts);
  const lift = (e) => {
    const p = down.get(e.pointerId);
    down.delete(e.pointerId);
    const wasMulti = multi;
    if (!down.size) multi = false;
    if (!p || e.type === "pointercancel" || p.moved || wasMulti || performance.now() - p.t > 700) return;
    // Elsewhere: close, unless the press itself opened one (a search result).
    if (!p.onMap) { if (pop.open && pop.open === p.open && !pop.contains(e.target)) pop.hide(false); return; }
    if (p.button > 0) return; // right/middle click: pan, leave things as they are
    const m = p.lm || pickAt(e.clientX, e.clientY);
    if (m) pop.show(m, { at: [e.clientX, e.clientY] });
    else pop.hide(false);
  };
  addEventListener("pointerup", lift, opts);
  addEventListener("pointercancel", lift, opts);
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
    if (ptr && !down.size && pickDue) {
      pickDue = false;
      const m = pickAt(ptr[0], ptr[1]);
      if (m !== hover) { hover = m; paint(); }
    }
    if (pop.open) pop.place();
  });

  return {
    // Search: the pins' landmarks (the others are found by their labels).
    searchEntries: items.filter((m) => m.pin).map((m) => ({ text: m.searchText, kind: "sight", cat: m.pin.spec.cat, x: m.x, y: m.y, alias: `${addressOf(m) || ""} sehenswuerdigkeit denkmal`, landmark: m.id })),
    /** Open the landmark a search result points at (by id, or by its label). */
    openFor: (e) => {
      const m = (e.landmark && byId.get(e.landmark)) || items.find((x) => x.labels.some((k) => meta.labels[k].text === e.text && Math.hypot(meta.labels[k].x - e.x, meta.labels[k].y - e.y) < 2));
      if (m) pop.show(m);
    },
  };
}
