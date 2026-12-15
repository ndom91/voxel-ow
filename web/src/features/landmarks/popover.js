// The landmark popover: Wikipedia/Wikidata summary, facts, a Commons
// thumbnail and the source and licence lines, following its landmark on
// screen. Chrome strings come from i18n.js; the landmark texts stay German.
//
// createPopover() is also the shell of the bus stop popover
// (features/buses/stop-popover.js): pass opts.render and friends. Only one
// popover made here is open at a time; opening one closes the others.
import { Vector3 } from "three";
import { on } from "../../core/events.js";
import { onResize } from "../../core/frame.js";
import { toWorld } from "../../core/grid.js";
import { clamp } from "../../core/util.js";
import { $, el, hudChanged, isMobile, link, onMobileChange } from "../../ui/dom.js";
import { i18nApply, t, tOr } from "../../ui/i18n.js";
import { icon } from "../../ui/icons.js";
import { wire } from "../../ui/sound.js";

function renderInto(head, body, m) {
  head.replaceChildren(el("div", { className: "lm-kind", textContent: tOr(`lm.kind.${m.kind}`, m.kind) }), el("h2", { id: "lmTitle", textContent: m.title }));
  const kids = [];
  if (m.image) {
    const img = el("img", { src: m.image.thumb, alt: t("lm.photo", { title: m.title }), loading: "lazy", decoding: "async" });
    if (m.image.width && m.image.height) Object.assign(img, { width: m.image.width, height: m.image.height });
    const a = el("a", { className: "lm-img", href: m.image.page, target: "_blank", rel: "noopener", title: t("lm.imageTitle") }, img);
    img.addEventListener("error", () => a.remove());
    kids.push(a);
  }
  if (m.summary && t("lm.germanNote")) kids.push(el("p", { className: "lm-note", textContent: t("lm.germanNote") }));
  if (m.summary) kids.push(el("div", { className: "lm-text", lang: "de" }, ...m.summary.split(/\n\n+/).map((p) => el("p", { textContent: p }))));
  const dl = el("dl", { className: "lm-facts", lang: "de" });
  for (const f of m.facts || []) dl.append(el("dt", { textContent: f.label }), el("dd", { textContent: f.value }));
  kids.push(dl);

  // Sources and licences. Wikipedia text: CC BY-SA 4.0 with a link to the
  // article; Wikidata: CC0; the image: its own licence on its file page.
  const src = el("ul", { className: "lm-src" });
  const line = (label, ...rest) => src.append(el("li", {}, el("b", { textContent: label }), " ", ...rest));
  const wp = (m.sources || []).filter((s) => /^Wikipedia/.test(s.name));
  const art = wp.find((s) => s.url === m.article);
  if (m.summary && art) line(t("lm.text"), link(art.url, "Wikipedia"), ", ", link(art.licence_url, art.licence));
  for (const s of wp) if (s !== art || !m.summary) line(t(s === art ? "lm.facts" : "lm.data"), link(s.url, s.name.replace(/^Wikipedia: /, "")), ` (Wikipedia, `, link(s.licence_url, s.licence), ")");
  const wd = (m.sources || []).find((s) => /^Wikidata/.test(s.name));
  if (wd) line(t("lm.data"), link(wd.url, `Wikidata ${m.wikidata}`), " (", link(wd.licence_url, "CC0"), ")");
  if (m.image) {
    const lic = m.image.licence ? (m.image.licence_url ? link(m.image.licence_url, m.image.licence) : m.image.licence) : t("lm.seeFile");
    line(t("lm.image"), link(m.image.page, m.image.artist || m.image.file), ", ", lic);
  }
  if (m.denkxweb) line(t("lm.more"), link(m.denkxweb, "DenkXweb"), " (Landesamt für Denkmalpflege Hessen)");
  kids.push(src);
  body.replaceChildren(...kids);
  body.scrollTop = 0;
}

const shells = new Set(); // every popover made here; one open at a time

// Bottom sheet (mobile): drag the handle or the header down to close.
function dragToClose(pop, grips, isSheet, onClose) {
  let start = null;
  pop.addEventListener("pointerdown", (e) => {
    if (!isSheet() || e.button > 0 || !e.target.closest(grips) || e.target.closest("button, a")) return;
    start = { y: e.clientY, t: performance.now(), id: e.pointerId, dy: 0 };
    pop.setPointerCapture(e.pointerId);
  });
  pop.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== start.id) return;
    start.dy = Math.max(0, e.clientY - start.y);
    pop.style.transform = `translateY(${Math.round(start.dy)}px)`;
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const v = start.dy / Math.max(1, performance.now() - start.t);
    const far = start.dy > Math.min(120, pop.offsetHeight * 0.3) || (v > 0.6 && start.dy > 24);
    start = null;
    pop.style.transform = "";
    if (far && e.type === "pointerup") onClose();
  };
  pop.addEventListener("pointerup", end);
  pop.addEventListener("pointercancel", end);
}

/** onChange() runs after it opens, switches or closes. opts (defaults: the
 *  landmark popover): render(head, body, item), className, id, labelledBy,
 *  closeKeys ([aria, title] i18n keys), anchor(item) -> {x, y, z, mask?}
 *  in grid cells, sheet (a bottom sheet on mobile instead of following),
 *  gap (CSS px between the anchor and the box; 40, so the card never
 *  covers the thing it is about). */
export function createPopover(cam, onChange, opts = {}) {
  const render = opts.render || renderInto;
  const anchorOf = opts.anchor || ((m) => m);
  const [closeAria, closeTitle] = opts.closeKeys || ["lm.close", "lm.closeTitle"];
  const pop = el("div", { className: `slab ${opts.className || "lm-pop"}`, id: opts.id || "lmPop", tabIndex: -1, hidden: true });
  pop.setAttribute("role", "dialog");
  pop.dataset.hud = ""; // a HUD rectangle for the map labels (ui/index.js)
  pop.setAttribute("aria-labelledby", opts.labelledBy || "lmTitle");
  const arrow = el("span", { className: "lm-arrow", hidden: true });
  arrow.innerHTML = icon("x/pointer");
  ($("ui") || document.body).append(pop, arrow);
  // Outer box: the close button (never scrolls away), a pinned header, and
  // the scrolling body. Sheets also get a drag handle.
  const closeBtn = el("button", { type: "button", className: "key key-sm sq44 lm-close" });
  closeBtn.dataset.i18nTitle = closeTitle;
  closeBtn.dataset.i18nAria = closeAria;
  closeBtn.innerHTML = icon("ui/close");
  closeBtn.addEventListener("click", () => hide(true));
  wire(closeBtn, "hi75-soft");
  const head = el("div", { className: "lm-head" }), body = el("div", { className: "lm-body" });
  if (opts.sheet) pop.append(el("div", { className: "sheet-handle" }));
  pop.append(closeBtn, head, body);
  i18nApply(pop);

  // clickAt: the click that opened it, and where the anchor was on screen
  // then; parked: hidden while its anchor is off screen.
  let open = null, returnFocus = null, popW = 0, popH = 0, clickAt = null, lastPos = "", parked = false;
  const asSheet = () => Boolean(opts.sheet) && isMobile();
  const measure = () => { popW = pop.offsetWidth; popH = pop.offsetHeight; lastPos = ""; };
  const syncSheet = () => { pop.classList.toggle("as-sheet", asSheet()); };

  function show(m, how = {}) {
    for (const s of shells) if (s.hide !== hide) s.hide(false);
    const wasHidden = pop.hidden;
    if (open !== m) {
      open = m;
      render(head, body, m);
    }
    clickAt = how.at ? { at: how.at, anchor: null } : null;
    if (wasHidden) returnFocus = document.activeElement;
    syncSheet();
    pop.hidden = false;
    park(false);
    measure();
    place();
    onChange();
    if (wasHidden) hudChanged();
    pop.focus({ preventScroll: true });
  }
  function hide(refocus) {
    if (pop.hidden) return;
    const inside = pop.contains(document.activeElement);
    pop.hidden = arrow.hidden = true;
    park(false);
    open = null;
    onChange();
    hudChanged();
    if (refocus || inside) {
      const r = returnFocus;
      returnFocus = null;
      if (r && r !== document.body && document.contains(r)) r.focus({ preventScroll: true });
      else pop.blur();
    }
  }
  /** Re-render the open popover in place (new data, a clock tick). */
  function refresh() {
    if (!open || pop.hidden) return;
    render(head, body, open);
    measure();
    place();
  }
  shells.add({ hide });
  // Language switch: re-render the open popover's chrome (its text stays German).
  on("lang", refresh);
  onResize(() => { hudRects = null; if (open) measure(); });
  if (opts.sheet) {
    dragToClose(pop, ".sheet-handle, .lm-head", asSheet, () => hide(true));
    onMobileChange(() => { if (open) { syncSheet(); measure(); place(); hudChanged(); } });
  }

  // Follow the landmark: above its anchor (top of the building / label), else
  // beside the building, else below; clamped to the viewport.
  const tmp = new Vector3();
  const toScreen = (i, z, j) => {
    toWorld(i, j, z, tmp).project(cam);
    return [((tmp.x + 1) / 2) * innerWidth, ((1 - tmp.y) / 2) * innerHeight];
  };
  // HUD rects are read once per "hud" event, not per frame (place() runs
  // every frame while open; reading them there would force a layout).
  let hudRects = null;
  const hudBoxes = () => hudRects ||= [...document.querySelectorAll("[data-hud]")]
    .filter((node) => node !== pop && !pop.contains(node))
    .map((node) => node.getBoundingClientRect())
    .filter((r) => r.width && r.height);
  on("hud", () => { hudRects = null; if (open) { lastPos = ""; place(); } });
  // Off screen (the view panned away, or opened for a far place): hidden,
  // not parked at an edge; it comes back when the anchor does. Hidden by
  // visibility, so it keeps its size and the map labels stop avoiding it.
  function park(on) {
    if (parked === on) return;
    parked = on;
    pop.style.visibility = on ? "hidden" : "";
    if (on) { arrow.hidden = true; lastPos = ""; }
    hudChanged();
  }
  // Half the footprint's on-screen width, so a side placement clears it.
  function halfWidth(a, ax) {
    let half = 0;
    const f = a.mask;
    if (f) for (const [i, j] of [[f.i, f.j], [f.i + f.w, f.j], [f.i, f.j + f.h], [f.i + f.w, f.j + f.h]]) half = Math.max(half, Math.abs(toScreen(i, a.z, j)[0] - ax));
    return half;
  }
  const M = 14, GAP = opts.gap ?? 40, PAD = 8; // screen margin, gap to the anchor, room around HUD boxes
  const clampL = (l) => clamp(l, M, Math.max(M, innerWidth - popW - M));
  const clampT = (t) => clamp(t, M, Math.max(M, innerHeight - popH - M));
  const hits = (l, t, r) => l < r.right + PAD && l + popW > r.left - PAD && t < r.bottom + PAD && t + popH > r.top - PAD;
  // The spot for an anchor at screen (ax, ay) -> [[dir, left, top], clear]:
  // above it, else beside it, else below, preferring one that fits the
  // screen and stays clear of the HUD slabs. clear: false when it had to
  // fall back to overlapping a slab (makeRoom() pans the view instead).
  function choose(ax, ay, half) {
    const side = GAP + Math.min(half, 240), W = innerWidth, H = innerHeight;
    const cx = clampL(ax - popW / 2), cy = clampT(ay - popH / 2);
    const spots = [
      ["down", cx, ay - GAP - popH, ay - GAP - popH >= M],
      ["left", ax + side, cy, ax + side + popW <= W - M],
      ["right", ax - side - popW, cy, ax - side - popW >= M],
      ["up", cx, ay + GAP, ay + GAP + popH <= H - M],
    ];
    const hud = hudBoxes();
    const clear = ([, l, t]) => !hud.some((r) => hits(clampL(l), clampT(t), r));
    // No clear spot: slide the first one that fits sideways past the slabs.
    const nudged = (p) => {
      const t = clampT(p[2]);
      const over = hud.filter((r) => t < r.bottom + PAD && t + popH > r.top - PAD);
      const l = Math.max(p[1], ...over.map((r) => (r.left < W / 2 ? r.right + PAD : p[1])));
      return [p[0], l, p[2], l + popW <= W - M];
    };
    const spot = spots.find((p) => p[3] && clear(p));
    if (spot) return [spot, true];
    const first = spots.find((p) => p[3]) || spots[3];
    const slid = nudged(first);
    return slid[3] && clear(slid) ? [slid, true] : [first, false];
  }
  // Screen shift [dx, dy] of the anchor that gives the popover a clear spot
  // (the nearest one, on a 16 px grid, with the anchor itself on screen and
  // off the slabs); [0, 0] if it has one, null if none exists or for a sheet.
  function roomShift() {
    if (!open || asSheet() || pop.hidden) return null;
    const a = anchorOf(open);
    const [ax, ay] = toScreen(a.x, a.z, a.y);
    const half = halfWidth(a, ax);
    if (choose(ax, ay, half)[1]) return [0, 0];
    const hud = hudBoxes(), m = 36;
    let best = null;
    for (let y = m; y <= innerHeight - m; y += 16) for (let x = m; x <= innerWidth - m; x += 16) {
      const d = Math.hypot(x - ax, y - ay);
      if (best && d >= best[2]) continue;
      if (hud.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) continue;
      if (choose(x, y, half)[1]) best = [x - ax, y - ay, d];
    }
    return best && best.slice(0, 2);
  }
  /** Pan the view (nav: view.js) so the open popover has a spot clear of
   *  the HUD slabs next to its anchor; for opening by name (search, the bus
   *  slab), where the anchor lands at the screen centre and a tall popover
   *  on a narrow screen may have no room there. -> flyTo's promise. */
  function makeRoom(nav, ms = 600) {
    const s = roomShift();
    if (!s || (!s[0] && !s[1])) return Promise.resolve(Boolean(s));
    // The anchor moves on screen by -J d when the view centre moves by d
    // grid cells (orthographic camera: J is the same everywhere).
    const a = anchorOf(open);
    const [x0, y0] = toScreen(a.x, a.z, a.y), [x1, y1] = toScreen(a.x + 1, a.z, a.y), [x2, y2] = toScreen(a.x, a.z, a.y + 1);
    const j11 = x1 - x0, j12 = x2 - x0, j21 = y1 - y0, j22 = y2 - y0, det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-9) return Promise.resolve(false);
    const di = -(j22 * s[0] - j12 * s[1]) / det, dj = -(j11 * s[1] - j21 * s[0]) / det;
    const v = nav.getView();
    return nav.flyTo({ cx: v.cx + di, cy: v.cy + dj }, ms);
  }
  function place() {
    if (!open) return;
    if (asSheet()) {
      park(false);
      if (lastPos !== "sheet") { lastPos = "sheet"; pop.style.transform = ""; arrow.hidden = true; }
      return;
    }
    const a = anchorOf(open);
    let [ax, ay] = toScreen(a.x, a.z, a.y);
    const onScreen = ax >= 0 && ax <= innerWidth && ay >= 0 && ay <= innerHeight;
    // Opened by a click while the anchor (say a tall roof) is off screen:
    // beside the click instead, until the view moves.
    if (clickAt) {
      clickAt.anchor ??= [ax, ay];
      if (Math.hypot(ax - clickAt.anchor[0], ay - clickAt.anchor[1]) > 2) clickAt = null;
    }
    if (!onScreen) {
      if (!clickAt) { park(true); return; }
      [ax, ay] = clickAt.at;
    }
    park(false);
    const [spot] = choose(ax, ay, onScreen ? halfWidth(a, ax) : 0);
    let [dir, left, top] = spot;
    left = clampL(left);
    top = clampT(top);
    const key = `${Math.round(left)},${Math.round(top)},${Math.round(ax)},${Math.round(ay)},${dir}`;
    if (key === lastPos) return;
    lastPos = key;
    pop.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    // The arrow sits on the popover's edge facing the anchor (dir = where it points).
    const vert = dir === "down" || dir === "up";
    const ok = onScreen && (vert ? ax > left + 12 && ax < left + popW - 12 : ay > top + 12 && ay < top + popH - 12);
    arrow.hidden = !ok;
    if (ok) {
      // The 20×12 pixel pointer, tip outwards: below, above, left or right of the box.
      const at = { down: [ax - 10, top + popH + 8, 0], up: [ax - 10, top - 10, 180], left: [left - 14, ay - 6, 90], right: [left + popW - 6, ay - 6, -90] }[dir];
      arrow.className = `lm-arrow ${dir}`;
      arrow.style.transform = `translate(${Math.round(at[0])}px, ${Math.round(at[1])}px) rotate(${at[2]}deg)`;
    }
  }

  return { show, hide, place, refresh, makeRoom, contains: (node) => pop.contains(node), get open() { return open; }, get parked() { return parked; }, el: pop };
}
