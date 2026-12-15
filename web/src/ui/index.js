// The HUD around the canvas: clock slab with the Dorfuhr, bus and matchday
// slabs (top-left), minimap (top-right), search (bottom-left), the toolbar
// with share / settings / help / reset / DE-EN and their panels
// (bottom-right). Mobile (< 600px) keeps the top row, puts search and the
// settings key at the bottom and turns panels into bottom sheets. Plain
// DOM; markup in index.html, CSS in styles.css. Every visible string comes
// from i18n.js; static markup is filled from its data-i18n* attributes.
//
// Contract with the map labels (labels.js): every HUD rectangle carries
// data-hud, and "hud" is emitted whenever their layout changes.
import { on } from "../core/events.js";
import { onResize } from "../core/frame.js";
import { setupClockUI } from "./clock.js";
import { $, hudChanged, isMobile, onMobileChange, radioKeys, setRadios, toast } from "./dom.js";
import { fillIcons } from "./icons.js";
import { fmtNum, lang, setLang, t } from "./i18n.js";
import { bindKey, onEscape } from "./keys.js";
import { setupMinimap } from "./minimap.js";
import { createPopovers } from "./popovers.js";
import { setupSearch } from "./search.js";
import { setupSettingsPanel } from "./settings.js";
import { setupPostcard } from "./postcard.js";
import { setupShare } from "./share.js";
import { setMuted, wire } from "./sound.js";

// Help: the click line (with its italic i), credits and build stats.
function renderHelp(meta, stats) {
  const [pre, post = ""] = t("help.clickDo").split("{i}");
  const i = document.createElement("i");
  i.textContent = "i";
  $("helpClick").replaceChildren(pre, i, post);
  // Credits: the build's attribution (meta.attribution, " · "-separated,
  // German; credits.terms translates its words) plus the live sources.
  const terms = t("credits.terms");
  const items = String(meta.attribution || "").split(" · ").filter(Boolean)
    .map((a) => Object.entries(terms).reduce((s, [de, tr]) => s.split(de).join(tr), a))
    .concat(["transit", "rmv", "weather", "air", "fixtures", "wiki", "sounds", "fonts"].map((k) => t(`credits.${k}`)));
  // Each item is "Label: source", shown as a two-column list.
  const cell = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
  $("credits").replaceChildren(...items.flatMap((s) => {
    const [label, ...rest] = s.split(": ");
    return rest.length ? [cell("dt", label), cell("dd", rest.join(": "))] : [cell("dt", ""), cell("dd", s)];
  }));
  $("buildStats").textContent = t("help.stats", {
    ...stats, res: fmtNum(stats.res, stats.res < 1 ? 1 : 0), buildings: fmtNum(stats.buildings), quads: fmtNum(stats.quads),
    mb: fmtNum(stats.mb), total: fmtNum(stats.total, 1), mesh: fmtNum(stats.mesh, 1),
  });
}

export function setupUI(ctx) {
  const { meta, settings, nav, stats } = ctx;
  const root = $("ui");
  fillIcons(root);
  const keypad = setupSettingsPanel(settings, Boolean(ctx.buses || ctx.traffic));
  const clockUI = setupClockUI(root, ctx);
  const share = setupShare(ctx);
  const search = setupSearch(ctx);
  setupMinimap(ctx);

  const clockPop = { btn: $("clockChip"), panel: $("clockPanel"), open: clockUI.syncPanel, focus: clockUI.focusTarget, sound: "hi75-space" };
  const sharePop = { btn: $("btnShare"), panel: $("sharePanel"), open: share.syncPanel };
  const settingsPop = { btn: $("btnSettings"), panel: $("settingsPanel"), sound: "hi75-space", focus: () => $("setKeys").firstElementChild };
  const helpPop = { btn: $("btnHelp"), panel: $("helpPanel") };
  const pops = createPopovers([clockPop, sharePop, settingsPop, helpPop]);
  ctx.postcard = setupPostcard(ctx, share, () => pops.closeAll());

  const reset = () => nav.flyTo(nav.homeView(), 900);
  $("btnReset").addEventListener("click", reset);
  for (const id of ["btnShare", "btnHelp", "btnReset"]) wire($(id), "hi75-medium");

  // Mobile settings sheet: share, reset and help live here.
  const settingsBtn = $("btnSettings");
  $("mShare").addEventListener("click", () => pops.open(sharePop, { returnTo: settingsBtn }));
  $("mHelp").addEventListener("click", () => pops.open(helpPop, { returnTo: settingsBtn }));
  $("mReset").addEventListener("click", () => { pops.close(settingsPop); reset(); });
  // Mobile Dorfuhr sheet: a jump closes it, so the flight and the new time show.
  for (const id of ["jumpGame", "jumpRush", "jumpNight"]) $(id).addEventListener("click", () => { if (isMobile()) pops.close(clockPop); });
  for (const id of ["mShare", "mHelp", "mReset"]) wire($(id), "hi75-soft");

  renderHelp(meta, stats);

  // Language: DE | EN segmented keys (toolbar; mobile settings sheet).
  const langGroups = [...root.querySelectorAll("[data-lang-group]")];
  const langBtns = langGroups.flatMap((g) => [...g.querySelectorAll("[data-lang]")]);
  const syncLang = () => setRadios(langBtns, (b) => b.dataset.lang === lang());
  for (const b of langBtns) {
    b.addEventListener("click", () => setLang(b.dataset.lang));
    wire(b, "hi75-medium");
  }
  for (const g of langGroups) radioKeys(g);
  syncLang();
  on("lang", () => { syncLang(); renderHelp(meta, stats); hudChanged(); });

  // Sound on/off follows the setting.
  on("settings", (s) => setMuted(!s.sound));
  setMuted(!settings.values.sound);

  // The map's day/night look (map labels read it too); the HUD stays cream.
  on("night", (night) => document.body.classList.toggle("night", night));

  // "hud": any HUD rectangle changed size or appeared/disappeared.
  const ro = new ResizeObserver(hudChanged);
  for (const e of root.querySelectorAll("[data-hud]")) ro.observe(e);
  onResize(hudChanged);
  onMobileChange(() => { pops.closeAll(); document.body.classList.remove("search-active"); hudChanged(); });

  // Keys (not while typing). L/F/M/N/P press their settings key.
  onEscape(() => {
    if (!pops.anyOpen()) return false;
    pops.closeAll();
    return true;
  }, 2);
  bindKey("/", (e) => { e.preventDefault(); pops.closeAll(); search.focus(); });
  bindKey("l", () => keypad.press("labels"));
  bindKey("f", () => {
    keypad.press("floodlights");
    const m = settings.values.floodlights;
    if (!pops.isOpen(settingsPop)) toast(t("settings.floodToast", { mode: t(`settings.flood${m[0].toUpperCase()}${m.slice(1)}`) }));
  });
  bindKey("m", () => keypad.press("minimap"));
  bindKey("p", () => {
    keypad.press("planes");
    if (!pops.isOpen(settingsPop)) toast(t(settings.values.planes ? "settings.planesOn" : "settings.planesOff"));
  });
  bindKey("n", () => { keypad.press("daynight"); if (!pops.isOpen(settingsPop)) toast(t(settings.values.daynight ? "settings.daynightToast" : "settings.alwaysDay")); });
  bindKey("t", () => pops.toggle(clockPop));
  bindKey("r", reset);
  bindKey("?", () => pops.toggle(helpPop));

  root.hidden = false;
  hudChanged();
}
