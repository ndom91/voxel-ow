// The "rmv" instance of BUS owns the key's rolling budget and four snapshots.
// Only a station number crosses the public boundary. The clock, window and
// language are ours. In particular never log a URL or error carrying accessId.
import { fmtVillageTime, parseVillageTime } from "../web/src/core/clock.js";

const STATIONS = new Map([["26052", "3026052"], ["26053", "3026053"], ["26054", "3026054"]]);
const MIN = 60_000, HOUR = 60 * MIN;
const interval = (key) => key === "alerts" ? 15 * MIN : 2 * MIN;

export function rmvStop(url) {
  const stop = url.searchParams.get("stop");
  return url.searchParams.size === 1 && STATIONS.has(stop) ? stop : null;
}

// HAFAS gives Berlin wall times. Ignore nonexistent or ambiguous DST minutes.
function instant(date, time) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d(:\d\d)?$/.test(time)) return null;
  const wall = date + "T" + time.slice(0, 5);
  const ms = parseVillageTime(wall);
  if (fmtVillageTime(ms) !== wall || fmtVillageTime(ms - HOUR) === wall || fmtVillageTime(ms + HOUR) === wall) return null;
  return ms;
}

const text = (s) => typeof s === "string" ? s.trim().slice(0, 180) : "";
function messages(list = []) {
  return list.map((m) => ({
    text: text(m.head || m.lead || m.text),
    stops: (m.affectedStops?.StopLocation || []).map((s) => s.extId),
    lines: (m.affectedProduct || []).map((p) => text(p.line)).filter(Boolean),
    from: instant(m.sDate, m.sTime || "00:00"),
    until: instant(m.eDate, m.eTime || "23:59"),
  })).filter((m) => m.text);
}

function departure(d) {
  const scheduled = instant(d.date, d.time);
  const line = text(d.ProductAtStop?.line || d.Product?.[0]?.line);
  const direction = text(d.direction);
  if (!scheduled || !line || !direction) return null;
  const list = d.Stops?.Stop || [];
  const here = list.findIndex((s) => s.extId === d.stopExtId);
  const cancelled = d.cancelled || list[here]?.cancelled || list[here]?.cancelledDeparture;
  const onward = here < 0 ? [] : list.slice(here + 1).map((s) => ({
    name: text(s.name), cancelled: !!(s.cancelled || s.cancelledArrival),
    at: instant(s.arrDate, s.arrTime) ?? instant(s.depDate, s.depTime),
    expected: s.arrUncertainDelay ? null : instant(s.rtArrDate || s.arrDate, s.rtArrTime),
  })).filter((s) => s.name && s.at);
  const platform = d.rtPlatform?.hidden || d.rtTrackHidden ? "" : text(d.rtPlatform?.text || d.rtTrack);
  return {
    scheduled, line, direction, onward, cancelled: !!cancelled,
    expected: cancelled || d.uncertainDelay ? null : instant(d.rtDate || d.date, d.rtTime),
    uncertain: !!d.uncertainDelay, partial: !!d.partCancelled, redirected: !!d.redirected,
    platform: platform === (d.platform?.text || d.track) ? "" : platform,
    notices: messages(d.Messages?.Message),
  };
}

async function request(key, accessId, now, userAgent) {
  const alerts = key === "alerts";
  const [date, time] = fmtVillageTime(now - (alerts ? 0 : 10 * MIN)).split("T");
  const [dateE, timeE] = fmtVillageTime(now + 90 * MIN).split("T");
  const params = alerts
    ? { stations: [...STATIONS.values()].join(","), dateB: date, timeB: time, dateE, timeE }
    : { id: STATIONS.get(key), type: "DEP_STATION", date, time, duration: 100, passlist: 1, rtMode: "SERVER_DEFAULT" };
  const url = new URL(alerts ? "himsearch" : "departureBoard", "https://www.rmv.de/hapi/");
  url.search = new URLSearchParams({ ...params, format: "json", lang: "de", accessId });
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": userAgent },
    redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) {
    const after = res.headers.get("Retry-After");
    const retry = Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - now;
    throw Object.assign(new Error("RMV"), { status: res.status, retry });
  }
  const d = await res.json();
  if (d.errorCode || d.internalErrorCode || !(d.serverVersion || d.Message || d.Departure)) throw new Error("HAFAS");
  const notices = messages(d.Message);
  if (alerts) return { notices };
  const rows = (d.Departure || []).map(departure).filter(Boolean);
  return { rows, notices };
}

// No awaits between checking and reserving. Keep only attempt timestamps,
// including failures. The rolling windows and cooldowns survive eviction.
export function reserve(storage, key, now) {
  const kv = storage.kv;
  return storage.transactionSync(() => {
    if (now < kv.get("blocked") || now < kv.get("next:" + key)) return false;
    const calls = (kv.get("calls") || []).filter((t) => t > now - 24 * HOUR);
    if (calls.length >= 2500 || calls.at(-120) > now - HOUR) return false;
    calls.push(now);
    kv.put("calls", calls);
    kv.put("next:" + key, now + interval(key));
    return true;
  });
}

async function snapshot(feed, key) {
  const { storage, inflight, env } = feed, kv = storage.kv, now = Date.now();
  const cached = kv.get(key);
  if (cached?.expiresAt > now) return cached;
  if (inflight.has(key)) return inflight.get(key);
  if (!reserve(storage, key, now)) return null;
  const pending = request(key, env.RMV_ACCESS_ID, now, feed.userAgent).then((body) => {
    const ttl = body.rows?.length === 0 ? 5 * MIN : interval(key);
    const entry = { ...body, fetchedAt: now, expiresAt: now + ttl };
    kv.put(key, entry);
    kv.delete("fail:" + key);
    return entry;
  }, (e) => {
    const failures = Math.min(5, (kv.get("fail:" + key) || 0) + 1);
    kv.put("fail:" + key, failures);
    const wait = [401, 403].includes(e.status) ? HOUR : Math.max(2 ** failures * MIN, e.retry || 0);
    // A bad query should not break the other endpoint. A throttle or
    // outage applies to all stops, even after an object restart.
    const block = e.status === 400 ? "next:" + key : "blocked";
    kv.put(block, Math.max(kv.get(block) || 0, Date.now() + wait));
    // Error messages and request URLs may contain the access ID.
    const reason = e.status || (e.message === "HAFAS" ? "HAFAS" : e.name);
    console.warn("rmv:", key, reason, "backoff seconds", Math.ceil(wait / 1000));
    return null;
  }).finally(() => inflight.delete(key));
  inflight.set(key, pending);
  return pending;
}

export async function rmvBoard(feed, stop) {
  const [board, alerts] = await Promise.all([snapshot(feed, stop), snapshot(feed, "alerts")]);
  if (!board || board.expiresAt <= Date.now()) return null;
  const shared = alerts?.notices.filter((m) => m.stops.includes(STATIONS.get(stop))) || [];
  return {
    ...board,
    notices: [...board.notices, ...shared],
    expiresAt: shared.length ? Math.min(board.expiresAt, alerts.expiresAt) : board.expiresAt,
  };
}
