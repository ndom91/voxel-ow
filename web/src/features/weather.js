// Open-Meteo current conditions (free, no key, CORS *). Polled every 15 min
// while the weather setting is on and the clock is live; any failure just
// means no weather. New data emits "weather".
import { emit, on } from "../core/events.js";
import { every, invalidate, signal } from "../core/frame.js";
import { clamp } from "../core/util.js";
import { LAT, LON } from "../render/lighting.js";

const URL = `https://api.open-meteo.com/v1/forecast?latitude=${LAT.toFixed(2)}&longitude=${LON.toFixed(2)}&current=temperature_2m,weather_code,cloud_cover,precipitation&timezone=Europe%2FBerlin`;
const POLL_MS = 15 * 60e3;

export function setupWeather(clock, settings) {
  let data = null, timer = null, busy = false, enabled = false;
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
      data = {
        temp: c.temperature_2m, code,
        cloud: clamp((c.cloud_cover ?? 0) / 100, 0, 1) * (code === 45 || code === 48 ? 1 : 0.85),
        precip: wet ? (snow ? "snow" : "rain") : null,
        amount: wet ? clamp(0.35 + (c.precipitation || 0) / 3, 0.35, 1) : 0,
        at: Date.now(),
      };
    } catch (e) {
      console.info("weather unavailable:", e.message);
    }
    busy = false;
    emit("weather", data);
    invalidate();
  }
  function sync() {
    const want = settings.values.weather && clock.live; // no polling on a custom clock
    if (want === enabled) return;
    enabled = want;
    clearInterval(timer);
    timer = null;
    if (!enabled) return;
    if (!data || Date.now() - data.at > POLL_MS) load();
    timer = every(POLL_MS, load);
  }
  on("settings", sync);
  on("clock", sync);
  return {
    /** Current conditions while weather applies (setting on, live clock), else null. */
    get active() { return enabled ? data : null; },
  };
}
