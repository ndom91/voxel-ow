// Village time (Europe/Berlin) and the one clock for everything
// time-driven: floodlights, flap board, buses, lighting, UI.
import { emit } from "./events.js";

export const TZ = "Europe/Berlin";

// Offset of Berlin wall time from UTC at instant ms, cached per hour (DST
// switches happen on the hour).
const tzCache = new Map();
const tzFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
function berlinOffset(ms) {
  const h = Math.floor(ms / 3600e3);
  let o = tzCache.get(h);
  if (o === undefined) {
    const p = Object.fromEntries(tzFmt.formatToParts(new Date(h * 3600e3)).map((x) => [x.type, x.value]));
    o = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - h * 3600e3;
    if (tzCache.size > 1000) tzCache.clear();
    tzCache.set(h, o);
  }
  return o;
}

/** "2027-03-14T15:30" is village wall time; strings with Z or an offset
 *  parse as given. Returns ms or null. */
export function parseVillageTime(s) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(String(s).trim());
  if (!m) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
  const wall = Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  return wall - berlinOffset(wall - berlinOffset(wall));
}
/** ms -> "2027-03-14T15:30" in village wall time. */
export const fmtVillageTime = (ms) => new Date(ms + berlinOffset(ms)).toISOString().slice(0, 16);
/** ms -> "15:30" in village wall time. */
export const fmtHM = (ms) => fmtVillageTime(+ms).slice(11, 16);
/** Village wall-clock date, plus addDays, as "YYYY-MM-DD". */
export const villageDay = (ms, addDays = 0) => fmtVillageTime(ms + addDays * 864e5).slice(0, 10);
/** Village wall-clock hour of day, 0..24. */
export const villageHour = (ms) => (((ms + berlinOffset(ms)) / 3600e3) % 24 + 24) % 24;
/** Day of the week in the village, 0 = Sunday. */
export const villageWeekday = (ms) => new Date(ms + berlinOffset(ms)).getUTCDay();

/** Start time from the share-link hash (#...&t=), then ?now=, then the preview preset. */
export function initialTime(view) {
  const t = new URLSearchParams(location.hash.slice(1)).get("t") || new URLSearchParams(location.search).get("now") || view?.now;
  return parseVillageTime(t);
}

/** Live follows real time; custom starts at a chosen instant and keeps
 *  running at 1x, 25x or 50x. Changes emit "clock" ("jump" or "speed"). */
export function createClock(start) {
  let live = start == null, base = start ?? Date.now(), anchor = performance.now(), speed = 1;
  const ms = () => (live ? Date.now() : base + (performance.now() - anchor) * speed);
  return {
    ms,
    now: () => new Date(ms()),
    get live() { return live; },
    get speed() { return speed; },
    set(t) { base = t; anchor = performance.now(); live = false; emit("clock", "jump"); },
    goLive() { live = true; speed = 1; emit("clock", "jump"); },
    setSpeed(s) { base = ms(); anchor = performance.now(); live = live && s === 1; speed = s; emit("clock", "speed"); },
  };
}
