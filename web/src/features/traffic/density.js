// How much traffic: target car and pedestrian counts inside the crop from
// the village clock, the day of the week, home matches and the weather.
import { villageHour, villageWeekday } from "../../core/clock.js";
import { matchState } from "../matchday.js";

export const PEAK_CARS = 40;
export const PEAK_PEDS = 35;

// Fraction of the peak per hour 0..23 (linear in between).
const CARS = {
  weekday: [0.07, 0.06, 0.05, 0.05, 0.07, 0.18, 0.45, 0.95, 0.85, 0.55, 0.45, 0.5, 0.62, 0.6, 0.5, 0.62, 0.9, 1, 0.8, 0.55, 0.38, 0.27, 0.18, 0.11],
  saturday: [0.09, 0.07, 0.06, 0.05, 0.05, 0.07, 0.12, 0.2, 0.35, 0.55, 0.75, 0.8, 0.7, 0.55, 0.5, 0.5, 0.5, 0.5, 0.45, 0.35, 0.3, 0.25, 0.2, 0.13],
  sunday: [0.1, 0.08, 0.06, 0.05, 0.05, 0.05, 0.06, 0.08, 0.12, 0.2, 0.3, 0.35, 0.3, 0.25, 0.3, 0.35, 0.35, 0.3, 0.25, 0.2, 0.15, 0.11, 0.09, 0.07],
};
const PEDS = {
  weekday: [0.01, 0.01, 0, 0, 0, 0.02, 0.12, 0.7, 0.6, 0.3, 0.35, 0.4, 0.65, 0.6, 0.4, 0.5, 0.7, 0.75, 0.6, 0.45, 0.25, 0.12, 0.06, 0.03],
  saturday: [0.03, 0.02, 0.01, 0, 0, 0, 0.03, 0.1, 0.25, 0.45, 0.8, 1, 0.85, 0.6, 0.55, 0.6, 0.6, 0.5, 0.4, 0.3, 0.2, 0.12, 0.07, 0.04],
  sunday: [0.03, 0.02, 0.01, 0, 0, 0, 0.01, 0.04, 0.08, 0.25, 0.55, 0.6, 0.35, 0.3, 0.5, 0.6, 0.55, 0.4, 0.25, 0.15, 0.1, 0.06, 0.04, 0.02],
};
const at = (curve, h) => { const a = Math.floor(h) % 24; return curve[a] + (curve[(a + 1) % 24] - curve[a]) * (h - Math.floor(h)); };

// Home games: people walk to the pitch from 75 min before kickoff and away
// from it after the final whistle (about 1h45 after kickoff).
const TO_PITCH_MS = 75 * 60e3, GAME_MS = 105 * 60e3, AWAY_MS = 30 * 60e3;

/** Match phase at ms: null | { phase: "to" | "game" | "away", k: 0..1 strength }. */
export function matchPhase(fixtures, ms) {
  const m = matchState(fixtures, new Date(ms)).nextHome;
  if (!m) return null;
  const dt = ms - m.at;
  if (dt < -TO_PITCH_MS || dt > GAME_MS + AWAY_MS) return null;
  if (dt < 0) return { phase: "to", k: Math.min(1, (dt + TO_PITCH_MS) / (30 * 60e3)) };
  if (dt < GAME_MS) return { phase: "game", k: 1 };
  return { phase: "away", k: 1 - (dt - GAME_MS) / AWAY_MS };
}

/**
 * -> { cars, peds, match, nightMain } target counts (fractional) at village
 * time ms. weather: weather.active (null on a custom clock); night: 0..1;
 * speed: clock speed (fast clocks thin traffic out instead of speeding it up).
 */
export function targets(ms, { weather, night, speed, fixtures }) {
  const h = villageHour(ms), wd = villageWeekday(ms);
  const day = wd === 0 ? "sunday" : wd === 6 ? "saturday" : "weekday";
  let cars = at(CARS[day], h) * PEAK_CARS;
  let peds = at(PEDS[day], h) * PEAK_PEDS * (1 - 0.35 * night); // fewer people out after dark
  const match = matchPhase(fixtures, ms);
  if (match) {
    if (match.phase !== "game") { peds += 16 * match.k; cars += 6 * match.k; }
    else peds += 3;
  }
  if (weather?.precip === "rain") { peds *= 0.3; cars *= 1.15; }
  else if (weather?.precip === "snow") { peds *= 0.4; cars *= 0.7; }
  const thin = speed > 1 ? 1 / (1 + 0.04 * speed) : 1; // 25x: half, 50x: a third
  cars = Math.max(h < 5 || h >= 23 ? 2 : 0, cars * thin);
  return { cars, peds: peds * thin, match, nightMain: h < 5.5 || h >= 22 };
}
