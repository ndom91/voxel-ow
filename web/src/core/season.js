// The calendar seasons the map follows (village dates, Europe/Berlin):
// Advent (string lights, the village tree) from the 1st Advent Sunday to
// 6 January, when German lights usually come down; bare deciduous trees from
// 15 November to 10 April. `?season=advent|bare|summer` or force() overrides
// both for screenshots; a change emits "season".
import { emit } from "./events.js";
import { villageDay } from "./clock.js";

const BARE_FROM = "11-15", BARE_TO = "04-10"; // MM-DD, both inclusive
const ADVENT_TO = "01-06";
// A forced season: which of the two it turns on.
const FORCED = { advent: { advent: true, bare: true }, bare: { advent: false, bare: true }, summer: { advent: false, bare: false } };

let forced = FORCED[new URLSearchParams(location.search).get("season")] || null;

/** The 1st Advent Sunday of `year` as "YYYY-MM-DD": four Sundays before 25 December. */
export function adventStart(year) {
  const xmas = new Date(Date.UTC(year, 11, 25));
  const fourth = 25 - (xmas.getUTCDay() || 7); // the last Sunday before the 25th
  return new Date(Date.UTC(year, 11, fourth - 21)).toISOString().slice(0, 10);
}

/** Advent lights at instant ms? 1st Advent Sunday to 6 January, both whole days. */
export function isAdvent(ms) {
  if (forced) return forced.advent;
  const day = villageDay(ms), year = +day.slice(0, 4), md = day.slice(5);
  return day >= adventStart(year) || md <= ADVENT_TO;
}

/** Deciduous trees bare at instant ms? 15 November to 10 April. */
export function isBare(ms) {
  if (forced) return forced.bare;
  const md = villageDay(ms).slice(5);
  return md >= BARE_FROM || md <= BARE_TO;
}

/** ?debug: force "advent" | "bare" | "summer", or null for the calendar. */
export function forceSeason(kind) {
  forced = FORCED[kind] || null;
  emit("season", kind || null);
}

export const seasonForced = () => forced;
