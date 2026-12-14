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
 *  in grid cells, sheet (a bottom sheet on mobile instead of following). */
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
    // Half the footprint's on-screen width, so a side placement clears it.
    let half = 0;
    const f = a.mask;
    if (f && onScreen) for (const [i, j] of [[f.i, f.j], [f.i + f.w, f.j], [f.i, f.j + f.h], [f.i + f.w, f.j + f.h]]) half = Math.max(half, Math.abs(toScreen(i, a.z, j)[0] - ax));
    const m = 14, gap = 16, side = gap + Math.min(half, 240), W = innerWidth, H = innerHeight;
    const cx = clamp(ax - popW / 2, m, Math.max(m, W - popW - m)), cy = clamp(ay - popH / 2, m, Math.max(m, H - popH - m));
    const spots = [
      ["down", cx, ay - gap - popH, ay - gap - popH >= m],
      ["left", ax + side, cy, ax + side + popW <= W - m],
      ["right", ax - side - popW, cy, ax - side - popW >= m],
      ["up", cx, ay + gap, ay + gap + popH <= H - m],
    ];
    // Prefer a spot that fits the screen and stays clear of the HUD slabs.
    const hud = hudBoxes();
    const clear = ([, l, t]) => {
      l = clamp(l, m, Math.max(m, W - popW - m));
      t = clamp(t, m, Math.max(m, H - popH - m));
      return !hud.some((r) => l < r.right + 8 && l + popW > r.left - 8 && t < r.bottom + 8 && t + popH > r.top - 8);
    };
    // No clear spot: slide the first one that fits sideways past the slabs.
    const nudged = (p) => {
      const t = clamp(p[2], m, Math.max(m, H - popH - m));
      const hits = hud.filter((r) => t < r.bottom + 8 && t + popH > r.top - 8);
      const l = Math.max(p[1], ...hits.map((r) => (r.left < W / 2 ? r.right + 8 : p[1])));
      return [p[0], l, p[2], l + popW <= W - m];
    };
    const first = spots.find((p) => p[3]) || spots[3];
    let spot = spots.find((p) => p[3] && clear(p));
    if (!spot) {
      const slid = nudged(first);
      spot = slid[3] && clear(slid) ? slid : first;
    }
    let [dir, left, top] = spot;
    left = clamp(left, m, Math.max(m, W - popW - m));
    top = clamp(top, m, Math.max(m, H - popH - m));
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

  return { show, hide, place, refresh, contains: (node) => pop.contains(node), get open() { return open; }, get parked() { return parked; }, el: pop };
}
