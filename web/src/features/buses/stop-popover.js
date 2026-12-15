// The departures popover of one side of a bus stop's street, in the pixel
// RMV look of the stele panels: a green header band with the H roundel, the
// stop's name and the direction ("Richtung Friedberg / Bad Nauheim"), a
// keycap to the other side's departures, the next departure on an amber
// dot-matrix strip (like the bus's destination display), the next five as
// rows (line badge, destination and the first stop beyond the village,
// time), and the data source. It follows the village clock while open. The shell (placement, close key, focus,
// mobile bottom sheet, one popover at a time) is the landmark popover's.
import "./stops.css";
import { TZ, fmtHM } from "../../core/clock.js";
import { on } from "../../core/events.js";
import { every, signal } from "../../core/frame.js";
import { el, link } from "../../ui/dom.js";
import { lang, t } from "../../ui/i18n.js";
import { iconEl } from "../../ui/icons.js";
import { wire } from "../../ui/sound.js";
import { createPopover } from "../landmarks/popover.js";
import { badgeColor } from "./lines.js";

const SOON_MIN = 15; // "in 4 min" below this
const LED_PITCH = 2; // CSS px per LED dot
const LED_ROWS = 15; // dot rows: 2 for umlauts, 10 cap height, 3 descent
const LED_FONT = `${1400 / 75}px "Jersey 10"`; // one font pixel = one dot (75 of 1400 units)

// The H roundel as pixel art: cream outline, green ring, yellow field, green H (11x11).
function roundel() {
  const rects = [];
  for (let y = 0; y < 11; y++) for (let x = 0; x < 11; x++) {
    const dx = x - 5, dy = y - 5, r = Math.hypot(dx, dy);
    let c = r > 5.6 ? null : r > 4.7 ? "#fff7ee" : r > 3.6 ? "#007f3b" : "#ffcc00";
    if (c === "#ffcc00" && Math.abs(dy) <= 2 && (Math.abs(dx) === 2 || (dy === 0 && Math.abs(dx) < 2))) c = "#007f3b";
    if (c) rects.push(`<rect x="${x}" y="${y}" width="1" height="1" fill="${c}"/>`);
  }
  const s = el("span", { className: "sp-roundel" });
  s.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="33" height="33" viewBox="0 0 11 11" shape-rendering="crispEdges" aria-hidden="true">${rects.join("")}</svg>`;
  return s;
}

const minutes = (dep, now) => Math.floor((dep - now) / 60e3);
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const nextDay = (dep, now) => dayFmt.format(dep) !== dayFmt.format(now);
const shortLine = (line) => String(line).replace(/^[A-Z]{1,3}-/, "");

// Amber dot-matrix strip: line number left, minutes (or the time) right,
// the destination between them, cut to fit. Text is rasterised at one font
// pixel per dot, then drawn as dots.
const raster = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
function drawLed(cv, { line, dest, right }) {
  const cssW = Math.max(120, (cv.parentElement?.clientWidth || 292) - 12); // housing: 2px border + 4px padding a side
  const cols = Math.floor(cssW / LED_PITCH), rows = LED_ROWS, base = 12;
  raster.canvas.width = cols; raster.canvas.height = rows;
  const g = raster;
  g.font = LED_FONT;
  g.textBaseline = "alphabetic";
  g.fillStyle = "#fff";
  const w = (s) => Math.ceil(g.measureText(s).width);
  const ln = shortLine(line), wl = w(ln), wr = w(right);
  const x0 = 1 + wl + 5, room = cols - 1 - wr - 4 - x0;
  let d = dest;
  while (d.length > 1 && w(d) > room) d = d.slice(0, -1).trimEnd();
  g.fillText(ln, 1, base);
  g.fillText(d, x0, base);
  g.fillText(right, cols - 1 - wr, base);
  const px = g.getImageData(0, 0, cols, rows).data;
  // Round the pitch so 150% scaling gets 3 device pixels per LED.
  const P = Math.round(LED_PITCH * Math.max(1, devicePixelRatio || 1));
  // On small LEDs a fractional gap dims the edges without losing too
  // much light (a full pixel gap at 1x would leave only 1 of 4 pixels lit).
  const dot = P - (P < 4 ? P * 0.2 : 1);
  cv.width = cols * P; cv.height = rows * P;
  cv.style.width = `${cols * LED_PITCH}px`;
  const o = cv.getContext("2d");
  o.fillStyle = "#16110a"; o.fillRect(0, 0, cv.width, cv.height);
  for (const [lit, col] of [[false, "#3b2c12"], [true, "#ffb12a"]]) {
    o.fillStyle = col;
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      if ((px[4 * (y * cols + x) + 3] >= 128) === lit) o.fillRect(x * P, y * P, dot, dot);
    }
  }
}

// Right-hand side of the LED strip: minutes under an hour, else the time.
function ledRight(r, now) {
  if (r.cancelled || r.rmv?.uncertain) return "--";
  const m = minutes(r.dep, now);
  if (m < 1) return t("stop.ledNow");
  return m < 60 ? `${m} min` : fmtHM(r.dep);
}

function emptyText(d) {
  if (d.state === "loading") return t("stop.loading");
  if (d.state === "offline") return t("stop.offline");
  return t(d.endOfDay ? "stop.noneToday" : "stop.none");
}

// Small line under a row's time: "in 4 min" when soon, else "tomorrow".
function rowNote(r, now, soon) {
  if (!r.cancelled && r.rmv?.uncertain) return t("stop.uncertain");
  if (!r.cancelled && r.rmv?.expected != null) {
    const delta = Math.round((r.dep - r.scheduled) / 60000);
    if (delta) return t("stop.planned", { time: fmtHM(r.scheduled) }) + ` (${delta > 0 ? "+" : ""}${delta})`;
    return t("stop.live");
  }
  if (soon || r.cancelled) return whenText(r, now);
  return nextDay(r.dep, now) ? t("stop.tomorrow") : "";
}

function whenText(r, now) {
  if (r.cancelled) return t("stop.cancelled");
  const m = minutes(r.dep, now);
  return m < 1 ? t("stop.now") : t("stop.in", { n: m });
}

/** data(stop) -> { state: "loading" | "offline" | "none" | "ok", rows: [{ line, dest, via, dep, cancelled }], stale, endOfDay, now,
 *  side (0 / 1, also stop.side), dir and otherDir (towns, or "") }. The keycap flips stop.side. */
export function createStopPopover(cam, data, onChange = () => {}) {
  let ledCv = null, ledSpec = null;
  // Keep the source visible while notices and expanded journeys scroll.
  const departures = el("div", { className: "sp-departures" });
  const footer = el("p", { className: "sp-foot" });
  function render(head, body, stop) {
    const d = data(stop);
    const rows = d.rows.slice(0, 5);
    const minute = Math.floor(d.now / 60e3);
    const sig = JSON.stringify([lang(), stop.id, d.side, d.state, d.stale, d.endOfDay, minute, d.rmv, d.rmvStatus, d.alerts,
      rows.map((r) => [r.tripId, r.line, r.dest, r.via, r.dep, r.cancelled, r.notices])]);
    const headKey = JSON.stringify([stop.id, lang(), d.side, d.dir, d.otherDir]);
    if (head.dataset.stop !== headKey) {
      departures.scrollTop = 0;
      head.dataset.stop = headKey;
      const hadFocus = head.contains(document.activeElement);
      // The pixel fonts have no arrows: icons.js draws the →.
      const flip = el("button", { type: "button", className: "key key-sm sp-flip" },
        el("span", { textContent: d.otherDir ? `${t("stop.otherSide")} · ${d.otherDir}` : t("stop.otherSide") }),
        iconEl("x/arrow"));
      flip.title = t("stop.otherSideTitle");
      flip.addEventListener("click", () => { stop.side = 1 - stop.side; pop.refresh(); });
      wire(flip, "hi75-soft");
      head.replaceChildren(
        el("div", { className: "sp-band" }, roundel(), el("div", { className: "sp-titles" },
          el("div", { className: "sp-kicker", textContent: t("stop.kicker") }),
          el("h2", { id: "spTitle", textContent: `Ober-Wöllstadt ${stop.name}` }),
          d.dir ? el("div", { className: "sp-dir", textContent: t("stop.towards", { dir: d.dir }) }) : null)),
        el("div", { className: "sp-flipbar" }, flip),
      );
      if (hadFocus) flip.focus({ preventScroll: true });
    }
    if (body.dataset.sig === sig) return;
    body.dataset.sig = sig;
    const kids = [];
    ledCv = null;
    if (d.state === "ok" && rows.length) {
      const first = rows.find((r) => !r.cancelled) || rows[0];
      ledSpec = { line: first.line, dest: first.dest, right: ledRight(first, d.now) };
      // The popover measures itself before this canvas is painted.
      ledCv = el("canvas", { className: "sp-led-cv", style: `height: ${LED_ROWS * LED_PITCH}px` });
      ledCv.setAttribute("role", "img");
      ledCv.setAttribute("aria-label", `${first.line} ${first.dest}, ${fmtHM(first.dep)}`);
      const expanded = new Set([...body.querySelectorAll("details[open]")].map((e) => e.dataset.trip));
      kids.push(el("div", { className: "sp-led" }, ledCv),
        el("ol", { className: "sp-rows" }, ...rows.map((r) => row(r, d.now, expanded.has(r.tripId)))));
      if (d.stale) kids.push(el("p", { className: "sp-note", textContent: t("stop.stale") }));
    } else {
      kids.push(el("p", { className: `sp-msg ${d.state}`, textContent: emptyText(d) }));
    }
    if (d.alerts?.length) kids.unshift(...d.alerts.map(notice));
    const source = link("https://transitous.org/", "");
    source.setAttribute("aria-label", "Transitous");
    source.append(iconEl("brand/transitous", "sp-logo"));
    source.title = t("stop.source");
    const sources = el("span", { className: "sp-sources" }, source);
    const status = t("stop." + d.rmvStatus);
    const update = el("span", { className: "sp-update" });
    if (d.rmvStatus !== "simulated" && d.rmvStatus !== "noRealtime") {
      const logo = link("https://www.rmv.de/", "");
      logo.append(iconEl("brand/rmv", "sp-logo"));
      logo.setAttribute("aria-label", "RMV");
      sources.prepend(logo);
    }
    if (d.rmv) {
      const time = fmtHM(d.rmv), checked = t("stop.checked", { time });
      update.append(el("time", { dateTime: new Date(d.rmv).toISOString(), title: checked }, time),
        el("span", { className: "sp-live", title: checked }, iconEl("ui/live-dot"), status));
    } else update.textContent = status;
    footer.replaceChildren(sources, update);
    const focused = document.activeElement?.closest("details")?.dataset.trip;
    if (!departures.parentNode) body.append(departures, footer);
    departures.replaceChildren(...kids);
    if (focused) [...body.querySelectorAll("details")].find((e) => e.dataset.trip === focused)?.firstElementChild.focus({ preventScroll: true });
    if (ledCv) requestAnimationFrame(() => paintLed());
  }
  const notice = (textContent) => el("p", { className: "sp-alert", textContent });
  function row(r, now, expanded) {
    const soon = !r.cancelled && minutes(r.dep, now) < SOON_MIN;
    const note = rowNote(r, now, soon);
    const info = r.rmv, stops = !r.cancelled && info?.onward.length;
    const summary = el(stops ? "summary" : "div", { className: `sp-row${r.cancelled ? " cancelled" : ""}` },
      el("span", { className: "sp-line num", textContent: r.line, style: `background:${badgeColor(r.line)}` }),
      el("span", { className: "sp-dest" }, el("b", { textContent: r.dest }), r.via ? el("small", { textContent: t("stop.via", { stop: r.via }) }) : null),
      el("span", { className: "sp-time" }, el("span", { className: "num", textContent: fmtHM(r.dep) }), note ? el("small", { className: soon ? "soon" : "", textContent: note }) : null),
      stops ? iconEl("ui/chevron-down") : null,
    );
    const li = el("li");
    if (stops) {
      summary.title = t("stop.onward");
      const details = el("details", { open: expanded }, summary,
        el("ol", { className: "sp-onward", ariaLabel: t("stop.onward") }, ...info.onward.map((s) =>
          el("li", { className: s.cancelled ? "skipped" : "" }, el("span", { textContent: s.name }),
            el("b", { textContent: s.cancelled ? t("stop.skipped") : fmtHM(s.expected ?? s.at) })))));
      details.dataset.trip = r.tripId;
      details.addEventListener("toggle", () => { if (details.isConnected) pop.refresh(); });
      li.append(details);
    } else li.append(summary);
    if (info?.platform) li.append(notice(t("stop.platform", { name: info.platform })));
    if (info?.partial) li.append(notice(t("stop.partial")));
    if (info?.redirected) li.append(notice(t("stop.redirected")));
    li.append(...r.notices.map(notice));
    return li;
  }
  function paintLed() {
    if (!ledCv || !ledCv.isConnected) return;
    const spec = ledSpec, cv = ledCv;
    const go = () => { if (cv.isConnected) drawLed(cv, spec); };
    if (document.fonts.check(LED_FONT)) go();
    else document.fonts.load(LED_FONT).then(go, go);
  }

  const pop = createPopover(cam, onChange, {
    render, className: "stop-pop", id: "stopPop", labelledBy: "spTitle", closeKeys: ["ui.close", "ui.closeTitle"], sheet: true,
    anchor: (s) => s.anchor,
  });
  // Follow the clock: on jumps and speed changes, and every few seconds.
  on("clock", () => pop.refresh());
  every(5e3, () => pop.refresh());
  addEventListener("resize", () => { if (pop.open) paintLed(); }, { signal });
  return pop;
}
