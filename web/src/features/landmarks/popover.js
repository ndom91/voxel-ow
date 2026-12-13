// The landmark popover: Wikipedia/Wikidata summary, facts, a Commons
// thumbnail and the source and licence lines, following its landmark on
// screen. Chrome strings come from i18n.js; the landmark texts stay German.
import { Vector3 } from "three";
import { on } from "../../core/events.js";
import { onResize } from "../../core/frame.js";
import { toWorld } from "../../core/grid.js";
import { clamp } from "../../core/util.js";
import { $, el, link } from "../../ui/dom.js";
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

/** onChange() runs after it opens, switches or closes. */
export function createPopover(cam, onChange) {
  const pop = el("div", { className: "slab lm-pop", id: "lmPop", tabIndex: -1, hidden: true });
  pop.setAttribute("role", "dialog");
  pop.dataset.hud = ""; // a HUD rectangle for the map labels (ui/index.js)
  pop.setAttribute("aria-labelledby", "lmTitle");
  const arrow = el("span", { className: "lm-arrow", hidden: true });
  arrow.innerHTML = icon("x/pointer");
  ($("ui") || document.body).append(pop, arrow);
  // Outer box: the close button (never scrolls away), a pinned header, and
  // the scrolling body.
  const closeBtn = el("button", { type: "button", className: "key key-sm sq44 lm-close" });
  closeBtn.dataset.i18nTitle = "lm.closeTitle";
  closeBtn.dataset.i18nAria = "lm.close";
  closeBtn.innerHTML = icon("ui/close");
  closeBtn.addEventListener("click", () => hide(true));
  wire(closeBtn, "hi75-soft");
  const head = el("div", { className: "lm-head" }), body = el("div", { className: "lm-body" });
  pop.append(closeBtn, head, body);
  i18nApply(pop);

  let open = null, returnFocus = null, popW = 0, popH = 0, clickAt = null, lastPos = "";
  const measure = () => { popW = pop.offsetWidth; popH = pop.offsetHeight; lastPos = ""; };

  function show(m, how = {}) {
    if (open !== m) {
      renderInto(head, body, m);
      open = m;
    }
    clickAt = how.at || null;
    if (pop.hidden) returnFocus = document.activeElement;
    pop.hidden = false;
    measure();
    place();
    onChange();
    pop.focus({ preventScroll: true });
  }
  function hide(refocus) {
    if (pop.hidden) return;
    const inside = pop.contains(document.activeElement);
    pop.hidden = arrow.hidden = true;
    open = null;
    onChange();
    if (refocus || inside) {
      const r = returnFocus;
      returnFocus = null;
      if (r && r !== document.body && document.contains(r)) r.focus({ preventScroll: true });
      else pop.blur();
    }
  }
  // Language switch: re-render the open popover's chrome (its text stays German).
  on("lang", () => {
    if (!open || pop.hidden) return;
    renderInto(head, body, open);
    measure();
    place();
  });
  onResize(() => { if (open) measure(); });

  // Follow the landmark: above its anchor (top of the building / label), else
  // beside the building, else below; clamped to the viewport.
  const tmp = new Vector3();
  const toScreen = (i, z, j) => {
    toWorld(i, j, z, tmp).project(cam);
    return [((tmp.x + 1) / 2) * innerWidth, ((1 - tmp.y) / 2) * innerHeight];
  };
  function place() {
    if (!open) return;
    let [ax, ay] = toScreen(open.x, open.z, open.y);
    const onScreen = ax >= 0 && ax <= innerWidth && ay >= 0 && ay <= innerHeight;
    if (!onScreen && clickAt) [ax, ay] = clickAt;
    // Half the footprint's on-screen width, so a side placement clears it.
    let half = 0;
    const f = open.mask;
    if (f && onScreen) for (const [i, j] of [[f.i, f.j], [f.i + f.w, f.j], [f.i, f.j + f.h], [f.i + f.w, f.j + f.h]]) half = Math.max(half, Math.abs(toScreen(i, open.z, j)[0] - ax));
    const m = 14, gap = 16, side = gap + Math.min(half, 240), W = innerWidth, H = innerHeight;
    const cx = clamp(ax - popW / 2, m, Math.max(m, W - popW - m)), cy = clamp(ay - popH / 2, m, Math.max(m, H - popH - m));
    const spots = [
      ["down", cx, ay - gap - popH, ay - gap - popH >= m],
      ["left", ax + side, cy, ax + side + popW <= W - m],
      ["right", ax - side - popW, cy, ax - side - popW >= m],
      ["up", cx, ay + gap, ay + gap + popH <= H - m],
    ];
    let [dir, left, top] = spots.find((p) => p[3]) || spots[3];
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

  return { show, hide, place, contains: (node) => pop.contains(node), get open() { return open; } };
}
