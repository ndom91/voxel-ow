// Bottom-left: place search over streets, POIs, bus stops, the pitch and
// the landmarks without a label. Accent-insensitive, ranked by match
// quality, then kind. Results are keys with the category tile, the name
// (matched text highlighted) and a type line, plus the recent searches
// (localStorage). On mobile the field moves to the top while focused.
import { on } from "../core/events.js";
import { $, el, hudChanged, isMobile } from "./dom.js";
import { catTile } from "./icons.js";
import { t, tOr } from "./i18n.js";
import { onEscape } from "./keys.js";
import { wire } from "./sound.js";

// Search ranking among equally good matches.
const KIND_RANK = { church: 0, sport: 1, bus: 2, place: 3, school: 4, civic: 5, food: 6, shop: 7, farm: 8, street: 9, water: 10 };
// Close-up scale per kind, in screen pixels per metre.
const KIND_PX = { street: 1.8, place: 0.9, sport: 2.4, church: 3.5, water: 1.6 };
const RECENT = "ow-viewer-recent";
const MAX_RESULTS = 6, MAX_RECENT = 4;

// Two folded forms for accent-insensitive search: umlauts spelled out
// ("roemerhalle") and accents stripped ("romerhalle").
function fold(s) {
  const low = s.toLowerCase().replace(/ß/g, "ss");
  const strip = (x) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  return [strip(low.replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue")), strip(low)];
}

// Score of query words qs against folded text f: every word must occur
// (word starts score best); a single word may also match as a subsequence.
function score(qs, f) {
  let total = 0;
  for (const q of qs) {
    let best = 0, at = f.indexOf(q);
    while (at >= 0) {
      const s = at === 0 ? 100 : f[at - 1] === " " ? 85 : 55;
      if (s > best) best = s;
      at = f.indexOf(q, at + 1);
    }
    if (!best && qs.length === 1 && q.length >= 3) {
      let k = 0, gaps = 0, last = -1;
      for (let c = 0; c < f.length && k < q.length; c++) if (f[c] === q[k]) { if (last >= 0) gaps += c - last - 1; last = c; k++; }
      if (k === q.length) best = Math.max(1, 30 - gaps);
    }
    if (!best) return 0;
    total += best;
  }
  return total / qs.length - f.length * 0.05;
}

// Name with the query words highlighted: each character folded on its own
// (accents stripped, ß -> ss), keeping a map back to the original string.
function highlight(text, q) {
  const words = fold(q)[1].split(" ").filter(Boolean);
  let folded = "";
  const at = [];
  for (let i = 0; i < text.length; i++) {
    const f = text[i].toLowerCase().replace(/ß/g, "ss").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    for (const ch of f) { folded += ch; at.push(i); }
  }
  const hit = new Uint8Array(text.length);
  for (const w of words) {
    let k = folded.indexOf(w);
    while (k >= 0) { for (let c = k; c < k + w.length; c++) hit[at[c]] = 1; k = folded.indexOf(w, k + w.length); }
  }
  const out = [];
  for (let i = 0; i < text.length;) {
    let j = i;
    while (j < text.length && hit[j] === hit[i]) j++;
    out.push(hit[i] ? el("mark", { textContent: text.slice(i, j) }) : text.slice(i, j));
    i = j;
  }
  return out;
}

function searchEntries(meta, landmarks) {
  const entries = [];
  const streets = new Map();
  for (const l of meta.labels) {
    if (l.kind === "street") {
      if (!streets.has(l.text)) streets.set(l.text, []);
      streets.get(l.text).push(l);
    } else {
      entries.push({ text: l.text, kind: l.kind, cat: l.cat, x: l.x, y: l.y, alias: l.kind === "bus" ? "bus stop haltestelle" : "" });
    }
  }
  // A street's label nearest the middle of all its labels.
  for (const [text, ls] of streets) {
    const mx = ls.reduce((s, l) => s + l.x, 0) / ls.length, my = ls.reduce((s, l) => s + l.y, 0) / ls.length;
    const best = ls.reduce((a, l) => (Math.hypot(l.x - mx, l.y - my) < Math.hypot(a.x - mx, a.y - my) ? l : a));
    entries.push({ text, kind: "street", cat: "sight", x: best.x, y: best.y, alias: "" });
  }
  const church = entries.find((e) => e.kind === "church" && /stephan/i.test(e.text));
  if (church) church.alias = "saalkirche kirche church";
  const halle = entries.find((e) => e.text === "Römerhalle");
  if (halle) Object.assign(halle, { kind: "civic", cat: "civic", alias: "halle hall" }); // tagged as its restaurant in OSM
  if (meta.pitch) entries.push({ text: "Sportplatz an der Römerhalle", kind: "sport", cat: "sight", x: meta.pitch.x, y: meta.pitch.y, alias: "football pitch fussball sg tsg" });
  entries.push(...(landmarks?.searchEntries || [])); // landmarks without a POI label
  for (const e of entries) e.forms = fold(`${e.text} ${e.alias}`);
  const suggestions = [church, entries.find((e) => e.kind === "sport"), entries.find((e) => e.kind === "bus" && e.text === "Rathaus"), halle].filter(Boolean);
  return { entries, suggestions };
}

// Type line: the kind, with fire station and health from the category.
const typeOf = (e) => (e.cat === "fire" || e.cat === "health" ? t(`kind.${e.cat}`) : tOr(`kind.${e.kind}`, e.kind));

/** -> { focus() } */
export function setupSearch({ meta, landmarks, buses, nav }) {
  const { entries, suggestions } = searchEntries(meta, landmarks);
  const input = $("search"), list = $("searchResults"), panel = $("searchPanel"), closeBtn = $("searchClose");
  let results = [], shown = [], active = -1;

  let recent = [];
  try { recent = JSON.parse(localStorage.getItem(RECENT) || "[]").filter((r) => typeof r === "string"); } catch { /* private mode */ }
  const keyOf = (e) => `${e.kind}|${e.text}`;
  const recentEntries = () => recent.map((k) => entries.find((e) => keyOf(e) === k)).filter(Boolean);
  function remember(e) {
    recent = [keyOf(e), ...recent.filter((r) => r !== keyOf(e))].slice(0, MAX_RECENT);
    try { localStorage.setItem(RECENT, JSON.stringify(recent)); } catch { /* ignore */ }
  }

  function search(q) {
    const qs = fold(q)[1].split(" ").filter(Boolean);
    if (!qs.length) return [];
    const qa = fold(q)[0].split(" ").filter(Boolean);
    return entries
      .map((e) => ({ e, s: Math.max(score(qa, e.forms[0]), score(qs, e.forms[1]), score(qa, e.forms[1])) }))
      .filter((r) => r.s > 0)
      .sort((a, b) => b.s - a.s || (KIND_RANK[a.e.kind] ?? 20) - (KIND_RANK[b.e.kind] ?? 20) || a.e.text.length - b.e.text.length)
      .slice(0, MAX_RESULTS)
      .map((r) => r.e);
  }

  function section(title, items, q) {
    const id = `srh-${title.length}-${list.childElementCount}`;
    const g = el("div", { className: "sr-group" });
    g.setAttribute("role", "group");
    g.setAttribute("aria-labelledby", id);
    const h = el("div", { className: "sec-label", id, textContent: title });
    h.setAttribute("role", "presentation");
    const box = el("div", { className: "sr-list" });
    for (const e of items) {
      const k = shown.length;
      shown.push(e);
      const opt = el("div", { className: "key key-sm sr", id: `sr-${k}` },
        catTile(e.cat, 28),
        el("span", { className: "txt" }, el("span", { className: "name" }, ...(q ? highlight(e.text, q) : [e.text])), el("span", { className: "type", textContent: typeOf(e) })));
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", String(k === active));
      opt.addEventListener("pointerdown", (ev) => ev.preventDefault()); // keep the field focused
      opt.addEventListener("click", () => choose(e));
      wire(opt, "hi75-soft");
      box.append(opt);
    }
    g.append(h, box);
    list.append(g);
  }

  function render() {
    const q = input.value.trim();
    list.replaceChildren();
    shown = [];
    if (q) {
      section(t("search.hits", { n: results.length }), results, q);
      if (!results.length) list.lastChild.append(el("div", { className: "sr-empty", textContent: t("search.empty") }));
    }
    const rec = recentEntries().filter((e) => !results.includes(e));
    if (rec.length) section(t("search.recent"), rec.slice(0, q ? 2 : MAX_RECENT), "");
    else if (!q) section(t("search.suggest"), suggestions, "");
    const open = document.activeElement === input && list.childElementCount > 0;
    if (panel.hidden === open) { panel.hidden = !open; hudChanged(); }
    input.setAttribute("aria-expanded", String(open));
    if (active >= 0 && active < shown.length) input.setAttribute("aria-activedescendant", `sr-${active}`);
    else input.removeAttribute("aria-activedescendant");
  }
  function update() {
    results = search(input.value);
    active = results.length && input.value.trim() ? 0 : -1;
    render();
  }
  function choose(e) {
    const v = nav.getView();
    const landed = nav.flyTo({ cx: e.x, cy: e.y, zoom: nav.zoomFor(e.text === "Ober-Wöllstadt" ? 0.55 : KIND_PX[e.kind] ?? 3.2), el: Math.max(30, Math.min(55, v.el)) });
    remember(e);
    input.value = e.text;
    input.blur();
    // Once there: a bus stop's departures, or a landmark's info popover.
    landed.then((ok) => {
      if (!ok) return;
      if (e.kind === "bus" && buses?.visible) buses.openStop(e.text);
      else landmarks?.openFor(e);
    });
  }

  // Mobile: while focused, the field sits at the top with a close key.
  function setActive(on) {
    const was = document.body.classList.contains("search-active");
    const now = on && isMobile();
    if (was === now) return;
    document.body.classList.toggle("search-active", now);
    hudChanged();
  }
  input.addEventListener("input", update);
  input.addEventListener("focus", () => { setActive(true); update(); });
  input.addEventListener("blur", () => {
    panel.hidden = true;
    input.setAttribute("aria-expanded", "false");
    setActive(false);
    hudChanged();
  });
  closeBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  closeBtn.addEventListener("click", () => { input.value = ""; input.blur(); });
  wire(closeBtn, "hi75-soft");
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!shown.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      render();
      $(`sr-${active}`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const r = shown[Math.max(0, active)];
      if (r) choose(r);
    }
  });
  // Esc in the field: clear it, or leave it when already empty.
  onEscape(() => {
    if (document.activeElement !== input) return false;
    if (input.value) { input.value = ""; update(); } else input.blur();
    return true;
  }, 1);
  on("lang", () => { if (!panel.hidden) render(); });
  return { focus: () => input.focus() };
}
