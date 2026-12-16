// Top-left column: the clock slab (Wappen, time, LIVE/MANUELL badge, date
// and weather) that opens the Dorfuhr panel, then the next-bus slab and the
// matchday slab.
import { fmtHM, fmtVillageTime, parseVillageTime, villageDay, villageHour, villageWeekday } from "../core/clock.js";
import { on } from "../core/events.js";
import { every } from "../core/frame.js";
import { matchState } from "../features/matchday.js";
import { $, el, hudChanged, radioKeys, setRadios, toast } from "./dom.js";
import { iconEl } from "./icons.js";
import { fmtDay, fmtNum, lang, t, tOr } from "./i18n.js";
import { wire } from "./sound.js";

const LOCALE = { de: "de-DE", en: "en-GB" };
const longDay = (ms) => new Intl.DateTimeFormat(LOCALE[lang()], { timeZone: "Europe/Berlin", weekday: "long", day: "numeric", month: "long" }).format(ms);

/** -> { syncPanel(), focusTarget() } for the Dorfuhr panel. */
export function setupClockUI(root, { clock, meta, weather, settings, buses, nav }) {
  const input = $("clockInput"), panel = $("clockPanel"), chip = $("clockChip");
  const modeBtns = [...panel.querySelectorAll("[data-mode]")], speedBtns = [...panel.querySelectorAll("[data-speed]")];
  const weatherBtns = [...panel.querySelectorAll("[data-weather]")], snowBtn = $("snowCover");
  const customBtn = modeBtns.find((b) => b.dataset.mode === "custom");

  // ---- clock slab
  let lastMin = null, lastBadge = "", lastWeather = null;
  function render(force) {
    const ms = clock.ms(), min = Math.floor(ms / 60e3);
    if (force || min !== lastMin) {
      lastMin = min;
      $("clockTime").textContent = fmtHM(ms);
      $("clockDate").textContent = fmtDay(ms);
      $("clockDateLong").textContent = longDay(ms);
      if (!panel.hidden && document.activeElement !== input) input.value = fmtVillageTime(ms);
      renderMatch();
    }
    const badge = clock.live ? "live" : `sim${clock.speed}`;
    if (badge !== lastBadge) {
      lastBadge = badge;
      const b = $("clockBadge");
      b.className = `badge ${clock.live ? "live" : "sim"}`;
      if (clock.live) b.replaceChildren(iconEl("ui/live-dot"), t("clock.badgeLive"));
      else b.replaceChildren(el("span", { className: "clock-mode", textContent: t("clock.badgeCustom") }),
        el("span", { className: clock.speed === 1 ? "normal-speed" : "", textContent: `${clock.speed}×` }));
      chip.setAttribute("aria-label", t("clock.aria", { mode: t(clock.live ? "clock.ariaLive" : "clock.ariaCustom") }));
    }
    // Live weather only applies to the live clock; a Wetter override to any.
    const w = weather.active;
    // A forced Wetter choice has no temperature (temp null): text only.
    const hasTemp = Boolean(w) && Number.isFinite(w.temp);
    let key = `${lang()}|${villageDay(ms, 0)}`; // the day is in the tooltip
    if (w) key += `|${hasTemp ? Math.round(w.temp) : "-"}|${w.code}`;
    if (key !== lastWeather) {
      lastWeather = key;
      const text = w ? tOr(`weather.${w.code}`, "") : "";
      const temp = hasTemp ? t("weather.temp", { temp: fmtNum(Math.round(w.temp)) }) : "";
      const sep = temp ? "," : " ·";
      $("weatherTemp").textContent = temp ? ` · ${temp}` : "";
      $("weatherText").textContent = text ? `${sep} ${text}` : "";
      chip.querySelector(".clock-sub").classList.toggle("has-weather", Boolean(w));
      // The chip cuts long descriptions ("leichter Regen") off: the full
      // line goes in its tooltip and in the Dorfuhr panel.
      const line = [temp, text].filter(Boolean).join(", ");
      chip.title = t("clock.title") + (line ? `\n${fmtDay(ms)} · ${line}` : "");
      const box = $("weatherNow");
      box.textContent = line;
      box.hidden = !line;
    }
  }

  // ---- Dorfuhr panel
  function syncPanel() {
    setRadios(modeBtns, (b) => (b.dataset.mode === "live") === clock.live);
    setRadios(speedBtns, (b) => +b.dataset.speed === clock.speed);
    setRadios(weatherBtns, (b) => b.dataset.weather === weather.kind);
    snowBtn.setAttribute("aria-pressed", String(weather.cover > 0.5));
    if (document.activeElement !== input) input.value = fmtVillageTime(clock.ms());
  }
  // In Live, a step or a jump switches to Eigene Zeit; flash that key.
  let flashTimer = 0;
  function leavingLive() {
    if (!clock.live) return;
    customBtn.classList.add("flash");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => customBtn.classList.remove("flash"), 650);
  }
  for (const b of modeBtns) b.addEventListener("click", () => (b.dataset.mode === "live" ? clock.goLive() : clock.set(clock.ms())));
  for (const b of panel.querySelectorAll("[data-step]")) b.addEventListener("click", () => { leavingLive(); clock.set(clock.ms() + +b.dataset.step); });
  for (const b of speedBtns) b.addEventListener("click", () => clock.setSpeed(+b.dataset.speed));
  for (const b of weatherBtns) b.addEventListener("click", () => weather.set(b.dataset.weather));
  // Schneedecke: snow lying (or not) on top of whatever the Wetter row says.
  snowBtn.addEventListener("click", () => weather.setCover(weather.cover > 0.5 ? 0 : 1));
  for (const g of panel.querySelectorAll('[role="radiogroup"]')) radioKeys(g);
  for (const b of panel.querySelectorAll(".key")) wire(b, "hi75-soft");
  input.addEventListener("change", (e) => {
    const ms = parseVillageTime(e.target.value);
    if (ms != null) clock.set(ms);
  });
  $("jumpGame").addEventListener("click", () => {
    const m = nextHomeGame();
    if (!m) return toast(t("clock.noGames"));
    leavingLive();
    flyToPitch();
    clock.set(+m.at);
  });
  $("jumpRush").addEventListener("click", () => {
    leavingLive();
    const ms = clock.ms();
    let add = (8 - villageWeekday(ms)) % 7; // to the next Monday
    if (add === 0 && villageHour(ms) >= 7 + 35 / 60) add = 7;
    // 07:35: the FB-70 to Friedberg stands at Rathaus then (it leaves at
    // 07:35 on Mondays, timetable checked 2026-12-14), so a bus is in view
    // on landing.
    clock.set(parseVillageTime(`${villageDay(ms, add)}T07:35`));
    const stop = meta.labels.find((l) => l.kind === "bus" && l.text === "Rathaus") || meta.labels.find((l) => l.kind === "bus");
    // Leave room between the Rathaus label and the bus destination above the road.
    if (stop) nav.flyTo({ cx: stop.x, cy: stop.y, zoom: nav.zoomFor(9) });
  });
  $("jumpNight").addEventListener("click", () => {
    leavingLive();
    const ms = clock.ms();
    clock.set(parseVillageTime(`${villageDay(ms, villageHour(ms) < 5 ? -1 : 0)}T22:00`));
  });

  // ---- matchday slab: a home game within 7 days, or one on right now.
  const nextHomeGame = () => { const st = matchState(meta.fixtures, clock.now()); return st.live || st.nextHome || null; };
  function flyToPitch() {
    const p = meta.pitch;
    // From the south, looking diagonally across the pitch toward the board.
    // Leave room for the corners and masts on narrow or short screens.
    const pxPerMetre = Math.min(5, innerWidth / 150, innerHeight / 100);
    if (p) nav.flyTo({ cx: p.x, cy: p.y, zoom: nav.zoomFor(pxPerMetre), az: -2, el: 28 });
  }
  let matchKey = "";
  function renderMatch() {
    const now = clock.ms();
    const st = matchState(meta.fixtures, new Date(now));
    const m = st.live || st.nextHome;
    const show = m && (st.live || +m.at - now < 7 * 864e5);
    const key = show ? `${m.id}|${Boolean(st.live)}|${now >= +m.at}|${lang()}` : "";
    if (key === matchKey) return;
    matchKey = key;
    const box = $("matchChip");
    box.hidden = !show;
    hudChanged();
    if (!show) return;
    const when = st.live ? fmtHM(m.at) : `${fmtDay(m.at)} ${fmtHM(m.at)}`;
    box.replaceChildren(
      iconEl("dorfuhr/home-game"),
      st.live ? el("span", { className: "badge", textContent: t(now >= +m.at ? "match.live" : "match.today") }) : el("span", { className: "lbl", textContent: t("match.label") }),
      el("span", { className: "txt", textContent: t("match.chip", { when, away: m.away }) }),
    );
    box.title = t("match.title", { competition: m.competition, kick: clock.live ? "" : t("match.kick") });
  }
  $("matchChip").addEventListener("click", () => {
    const m = nextHomeGame();
    flyToPitch();
    if (m && !clock.live && !matchState(meta.fixtures, clock.now()).live) clock.set(+m.at);
  });
  wire($("matchChip"), "hi75-medium");

  // ---- next-bus slab
  const bus = $("busChip"), route = bus.querySelector(".bus-route"), time = bus.querySelector(".bus-time");
  let busTimer = 0, busKey = "";
  function renderBus() {
    clearTimeout(busTimer);
    const show = Boolean(buses && settings.values.buses);
    if (bus.hidden === show) { bus.hidden = !show; hudChanged(); }
    if (!show) return;
    busTimer = setTimeout(renderBus, 2000);
    let n;
    try { n = buses.next(); } catch { bus.hidden = true; hudChanged(); return; }
    const key = JSON.stringify(n) + lang();
    if (key === busKey) return;
    busKey = key;
    const extra = (n.moving ? t("bus.moving", { n: n.moving }) : "") + (n.stale ? t("bus.stale") : "");
    if (n.state !== "next") {
      route.textContent = t(`bus.${n.state}`);
      time.textContent = "";
      bus.title = route.textContent + extra;
      bus.setAttribute("aria-label", bus.title);
      return;
    }
    route.replaceChildren(n.line, iconEl("x/arrow"), n.dest);
    time.textContent = fmtHM(n.dep);
    bus.title = t("bus.next", { line: n.line, dest: n.dest, time: fmtHM(n.dep), stop: n.stop }) + extra + t("bus.open");
    bus.setAttribute("aria-label", bus.title);
  }
  // Flies in on where that bus stops and sets the clock to just before it
  // pulls in. Trusted only, like the popovers; Enter and Space on the button
  // are trusted clicks too.
  bus.addEventListener("click", (e) => {
    if (!e.isTrusted || !buses?.visible || buses.next().state !== "next") return;
    leavingLive();
    buses.catchNext();
  });
  wire(bus, "hi75-medium");

  on("clock", () => { render(true); if (!panel.hidden) syncPanel(); });
  on("settings", () => { render(true); renderBus(); });
  on("weather", () => { render(true); if (!panel.hidden) syncPanel(); });
  on("lang", () => { lastBadge = ""; lastWeather = null; matchKey = ""; busKey = ""; render(true); renderBus(); });
  every(250, () => render(false));
  render(true);
  return { syncPanel, focusTarget: () => modeBtns.find((b) => b.getAttribute("aria-checked") === "true") };
}
