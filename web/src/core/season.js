// The calendar seasons the map follows (village dates, Europe/Berlin):
// Advent (string lights, the village tree) from the 1st Advent Sunday to
// 6 January, when German lights usually come down. `?season=advent|summer`
// or forceSeason() overrides it for screenshots; a change emits "season".
import { emit } from "./events.js";
import { villageDay } from "./clock.js";

const ADVENT_TO = "01-06";
const KINDS = ["advent", "summer"];
const asKind = (kind) => (KINDS.includes(kind) ? kind : null);

let forced = asKind(new URLSearchParams(location.search).get("season")); // a forced season, or null

/** The 1st Advent Sunday of `year` as "YYYY-MM-DD": four Sundays before 25 December. */
export function adventStart(year) {
  const xmas = new Date(Date.UTC(year, 11, 25));
  const fourth = 25 - (xmas.getUTCDay() || 7); // the last Sunday before the 25th
  return new Date(Date.UTC(year, 11, fourth - 21)).toISOString().slice(0, 10);
}

/** Advent lights at instant ms? 1st Advent Sunday to 6 January, both whole days. */
export function isAdvent(ms) {
  if (forced) return forced === "advent";
  const day = villageDay(ms), year = +day.slice(0, 4), md = day.slice(5);
  return day >= adventStart(year) || md <= ADVENT_TO;
}

/** ?debug: force "advent" | "summer", or null for the calendar. */
export function forceSeason(kind) {
  forced = asKind(kind);
  emit("season", forced);
}

export const seasonForced = () => forced;
