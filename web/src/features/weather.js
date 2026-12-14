// Open-Meteo current conditions (free, no key, CORS *). Polled every 15 min
// while the weather setting is on and the clock is live. A failed fetch keeps
// the last conditions (or none) and retries after 1, 2, 4 and 8 min, then
// waits for the poll again. New data emits "weather".
//
// A fixed override (the Dorfuhr's Wetter row, ?weather=rain|snow|fog|clear
// with optional &amount=0..1, owViewer.setWeather) replaces it on any clock,
// without fetching. Session only: not stored, not in the share URL.
//
// fog (0..1, lighting.fog): fog proper (codes 45/48, the fog override with
// its amount), or a light haze in rain and snow.
//
// cover (0..1, features/snow.js): snow lying on the ground, from Open-Meteo's
// snow_depth (5 cm or more = 1) on the live clock, 1 with the snow preset. A
// separate cover override (the Dorfuhr's Schneedecke key, ?snowcover=0..1,
// owViewer.setWeather's third argument) replaces it on any clock; choosing
// a Wetter preset clears it. weather.cover is the effective value; the
// "weather" event's conditions carry it too (w.cover).
import { emit, on } from "../core/events.js";
import { every, invalidate, signal } from "../core/frame.js";
import { clamp } from "../core/util.js";
import { LAT, LON } from "../render/lighting.js";

const URL = `https://api.open-meteo.com/v1/forecast?latitude=${LAT.toFixed(2)}&longitude=${LON.toFixed(2)}&current=temperature_2m,weather_code,cloud_cover,precipitation,snow_depth,wind_speed_10m,wind_direction_10m&wind_speed_unit=ms&timezone=Europe%2FBerlin`;
const POLL_MS = 15 * 60e3;
// Extra attempts after a failure, between polls (sum 15 min = one poll).
const RETRY_MS = [1, 2, 4, 8].map((m) => m * 60e3);

// Override presets, in the shape load() builds (code: WMO weather code).
const PRESETS = {
  clear: { temp: null, code: 0, cloud: 0, precip: null, cover: 0 },
  fog: { temp: null, code: 45, cloud: 1, precip: null, cover: 0 },
  rain: { temp: null, code: 63, cloud: 0.9, precip: "rain", cover: 0 },
  snow: { temp: null, code: 73, cloud: 0.85, precip: "snow", cover: 1 },
};
export const WEATHER_KINDS = Object.keys(PRESETS);

// Haze in rain and snow, per unit of precipitation amount.
const HAZE = { rain: 0.18, snow: 0.35 };
// Fog proper by weather code (45 fog, 48 rime fog).
const FOG_CODES = { 45: 0.7, 48: 0.8 };
const fogOf = (code, precip, amount) => FOG_CODES[code] ?? (precip ? HAZE[precip] * amount : 0);
// Snow depth (m) for full cover.
const FULL_COVER_M = 0.05;
const coverOf = (v) => (Number.isFinite(v) ? clamp(v, 0, 1) : null);

function preset(kind, amount) {
  const p = PRESETS[kind];
  const a = p.precip || kind === "fog" ? clamp(Number.isFinite(amount) ? amount : 0.7, 0.05, 1) : 0;
  // Heavier rain: a darker sky; drizzle (amount ~0.2) a lighter one.
  return {
    ...p, cloud: p.precip ? clamp(p.cloud * (0.75 + 0.3 * a), 0, 1) : p.cloud, amount: p.precip ? a : 0,
    fog: kind === "fog" ? a : fogOf(p.code, p.precip, a), at: Date.now(), fixed: true,
  };
}

export function setupWeather(clock, settings) {
  let data = null, timer = null, busy = false, enabled = false;
  let fails = 0, retry = null;
  let kind = "auto", override = null, coverOverride = null;
  async function load() {
    if (busy) return;
    busy = true;
    try {
      const r = await fetch(URL, { signal: AbortSignal.any([signal, AbortSignal.timeout(10e3)]) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const c = (await r.json()).current;
      const code = c.weather_code;
      const snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
      const wet = snow || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95;
      const amount = wet ? clamp(0.35 + (c.precipitation || 0) / 3, 0.35, 1) : 0;
      data = {
        temp: c.temperature_2m, code,
        cloud: clamp((c.cloud_cover ?? 0) / 100, 0, 1) * (code === 45 || code === 48 ? 1 : 0.85),
        precip: wet ? (snow ? "snow" : "rain") : null,
        amount, fog: fogOf(code, wet ? (snow ? "snow" : "rain") : null, amount),
        cover: clamp((c.snow_depth || 0) / FULL_COVER_M, 0, 1),
        wind: { speed: c.wind_speed_10m, dir: c.wind_direction_10m }, // m/s; degrees it comes from (features/smoke.js)
        at: Date.now(),
      };
      fails = 0;
    } catch (e) {
      console.info("weather unavailable:", e.message);
      fails++;
    }
    busy = false;
    clearTimeout(retry);
    retry = null;
    const delay = RETRY_MS[fails - 1]; // undefined after a success or once the retries are used up
    if (delay && enabled && !signal.aborted) retry = setTimeout(load, delay);
    if (!override) publish();
    else invalidate();
  }
  // Conditions in force (the override, else live data while weather applies),
  // with the effective cover; rebuilt only when something changes.
  let cur = null;
  function current() {
    const base = override || (enabled ? data : null);
    return base && coverOverride != null ? { ...base, cover: coverOverride } : base;
  }
  function publish() {
    cur = current();
    emit("weather", cur);
    invalidate();
  }
  function sync() {
    const want = settings.values.weather && clock.live; // no polling on a custom clock
    if (want === enabled) return;
    enabled = want;
    clearInterval(timer);
    clearTimeout(retry);
    timer = retry = null;
    fails = 0;
    if (!override) publish(); // live data on or off
    if (!enabled) return;
    if (!data || Date.now() - data.at > POLL_MS) load();
    timer = every(POLL_MS, load);
  }
  /** kind: "auto" (live Open-Meteo) or one of WEATHER_KINDS; amount 0..1 for rain / snow / fog;
   *  cover: a snow cover override 0..1 (else none: the kind's own). */
  function set(k, amount, cover) {
    k = PRESETS[k] ? k : "auto";
    kind = k;
    override = k === "auto" ? null : preset(k, amount);
    coverOverride = coverOf(cover);
    publish();
  }
  /** Snow cover override 0..1 on any clock, without falling snow; null: the weather's own. */
  function setCover(c) {
    coverOverride = coverOf(c);
    publish();
  }
  on("settings", sync);
  on("clock", sync);
  const q = new URLSearchParams(location.search);
  if (PRESETS[q.get("weather")]) {
    kind = q.get("weather");
    override = preset(kind, q.has("amount") ? parseFloat(q.get("amount")) : NaN);
  }
  if (q.has("snowcover")) coverOverride = coverOf(parseFloat(q.get("snowcover")));
  cur = current();
  return {
    /** Current conditions: the override, else live data while weather applies (setting on, live clock), else null. Carries cover. */
    get active() { return cur; },
    /** "auto" or the override kind. */
    get kind() { return kind; },
    /** Effective snow cover 0..1: the cover override, else the conditions' own, else 0. */
    get cover() { return coverOverride ?? cur?.cover ?? 0; },
    /** The cover override (0..1), or null. */
    get coverOverride() { return coverOverride; },
    set, setCover,
  };
}
