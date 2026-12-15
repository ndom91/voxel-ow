// The visual flight runs more slowly than the real one. Keep its midpoint
// at the predicted crossing time, even when a cached reply arrives late.
export const HALF_PATH_M = 1250;
const LOOKAHEAD_S = 150;
const CROSS_S = 55, CROSS_MIN_S = 48, CROSS_MAX_S = 65; // 1.6 km at 450 kt, adjusted for speed

export function snapshotAge({ now, fetchedAt }, wallMs) {
  // adsb.lol timestamps are normalised to milliseconds by the Worker.
  const source = Math.min(now ?? wallMs, fetchedAt ?? wallMs);
  return Math.max(0, (wallMs - source) / 1000);
}

export function passTiming(along, aircraft, elapsed, force = false) {
  const speed = aircraft.gs * 0.514444; // knots to m/s
  const age = force ? 0 : elapsed + Math.max(0, aircraft.age ?? 0);
  const position = along + speed * age;
  const eta = -position / speed;
  if (position > HALF_PATH_M || (!force && eta > LOOKAHEAD_S)) return null;
  const cross = Math.max(CROSS_MIN_S, Math.min(CROSS_MAX_S, CROSS_S * Math.sqrt(450 / aircraft.gs)));
  const dur = (2 * HALF_PATH_M / 1600) * cross * 1000;
  return { delay: force ? 0 : eta * 1000 - dur / 2, dur };
}
