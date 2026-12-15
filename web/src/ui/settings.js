// Viewer settings, persisted in localStorage. Every change emits "settings"
// with all values; the scene, features and UI each apply what they own.
// The settings keypad (2×4 keys: tray on desktop, sheet on mobile) is
// built here from KEYS.
import { emit, on } from "../core/events.js";
import { $, el } from "./dom.js";
import { icon, iconEl } from "./icons.js";
import { t } from "./i18n.js";
import { playFloodlightsOn, tap, wire } from "./sound.js";

const STORE = "ow-viewer-settings";
const DEFAULTS = { labels: true, floodlights: "auto", buses: true, minimap: true, daynight: true, weather: true, planes: true, sound: true, hints: true };
export const FLOOD_MODES = ["auto", "on", "off"];
const cap = (s) => s[0].toUpperCase() + s.slice(1);

export function createSettings() {
  let values = { ...DEFAULTS };
  try { Object.assign(values, JSON.parse(localStorage.getItem(STORE) || "{}")); } catch { /* private mode */ }
  for (const k of Object.keys(values)) if (!(k in DEFAULTS)) delete values[k];
  if (!FLOOD_MODES.includes(values.floodlights)) values.floodlights = "auto";
  return {
    get values() { return values; },
    /** Merge patch, save unless persist is false, emit "settings". */
    set(patch, persist = true) {
      values = { ...values, ...patch };
      if (persist) try { localStorage.setItem(STORE, JSON.stringify(values)); } catch { /* ignore */ }
      emit("settings", values);
    },
    /** Emit the current values (once at startup, after everything listens). */
    announce() { emit("settings", values); },
  };
}

// The keypad, in reading order. key: the real shortcut (keys.js binds it).
const KEYS = [
  { id: "labels", key: "L", icon: "settings/labels", name: "settings.labels" },
  { id: "floodlights", key: "F", icon: "settings/floodlights", name: "settings.flood" },
  // "buses" stays the stored setting name (older saved settings); it now
  // switches all traffic: buses, cars and pedestrians.
  { id: "buses", icon: "settings/buses", name: "settings.traffic" },
  { id: "minimap", key: "M", icon: "settings/minimap", name: "settings.minimap" },
  { id: "daynight", key: "N", icon: "settings/day-night", name: "settings.daynight" },
  { id: "weather", icon: "settings/live-weather", name: "settings.weather" },
  { id: "planes", key: "P", icon: "x/plane", name: "settings.planes" },
  { id: "hints", icon: "x/sparkle", name: "settings.hints" },
];
export const soundFor = (id) => (id === "floodlights" ? "hi75-knob" : "hi75-medium");

/** Build the keypad and the sound toggles. -> { sync(), act(id), press(id) } */
export function setupSettingsPanel(settings, trafficAvailable) {
  const pad = $("setKeys");
  const keys = {};
  for (const k of KEYS) {
    const b = el("button", { type: "button", className: `key setkey${k.id === "floodlights" ? " flood" : ""}` });
    b.dataset.setting = k.id;
    if (k.key) b.setAttribute("aria-keyshortcuts", k.key);
    const capEl = el("span", { className: "cap num", textContent: k.key || "" });
    capEl.setAttribute("aria-hidden", "true");
    if (!k.key) capEl.classList.add("none");
    const state = el("span", { className: "state" });
    state.setAttribute("aria-hidden", "true");
    const name = el("span", { className: "name" }, iconEl(k.icon), el("span", { className: "txt" }));
    b.append(el("span", { className: "top" }, capEl, state), name);
    b.addEventListener("click", () => act(k.id));
    wire(b, soundFor(k.id));
    pad.append(b);
    keys[k.id] = { ...k, b, state, txt: name.lastChild };
  }

  // Sound on/off: a key in the desktop tray header and one in the mobile
  // sheet's ANSICHT row.
  const soundKeys = [...document.querySelectorAll("[data-sound-toggle]")];
  for (const b of soundKeys) {
    b.addEventListener("click", () => settings.set({ sound: !settings.values.sound }));
    wire(b, "hi75-soft");
  }

  function act(id) {
    const s = settings.values;
    if (id === "floodlights") {
      const mode = FLOOD_MODES[(FLOOD_MODES.indexOf(s.floodlights) + 1) % FLOOD_MODES.length];
      settings.set({ floodlights: mode });
      if (mode === "on") playFloodlightsOn();
    } else if (id !== "buses" || trafficAvailable) settings.set({ [id]: !s[id] });
  }
  // Keyboard shortcut: the key shows the press (when visible) and clicks.
  function press(id) {
    const k = keys[id];
    k.b.classList.add("is-down");
    setTimeout(() => k.b.classList.remove("is-down"), 140);
    tap(soundFor(id));
    act(id);
  }

  function sync() {
    const s = settings.values;
    for (const k of Object.values(keys)) {
      const name = t(k.name);
      k.txt.textContent = name;
      if (k.id === "floodlights") {
        const mode = s.floodlights;
        k.b.dataset.mode = mode;
        k.state.replaceChildren(t(`settings.flood${cap(mode)}`), el("span", { className: "pips" }, ...FLOOD_MODES.map((m) => el("i", { className: m === mode ? "on" : "" }))));
        k.b.setAttribute("aria-label", t("settings.floodAria", { mode: t(`settings.flood${cap(mode)}`) }));
      } else {
        const on = Boolean(s[k.id]);
        k.b.setAttribute("aria-pressed", String(on));
        k.state.textContent = t(on ? "settings.on" : "settings.off");
        k.b.setAttribute("aria-label", k.id === "buses" ? t("settings.trafficAria") : k.id === "hints" ? t("settings.hintsAria") : name);
      }
    }
    const traffic = keys.buses.b;
    traffic.disabled = !trafficAvailable;
    traffic.title = trafficAvailable ? t("settings.trafficAria") : t("settings.trafficMissing");
    for (const b of soundKeys) {
      b.setAttribute("aria-pressed", String(s.sound));
      const ico = b.querySelector(".snd");
      if (ico) ico.innerHTML = icon(s.sound ? "x/sound-on" : "x/sound-off");
    }
  }
  on("settings", sync);
  on("lang", sync);
  sync();
  return { sync, act, press };
}
