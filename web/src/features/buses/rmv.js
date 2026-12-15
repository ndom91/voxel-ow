// RMV augments the immutable Transitous schedule. Never write these rows to
// the timetable cache or use HAFAS references as Transitous trip IDs.
const normalize = (s) => s?.trim().toLowerCase().replace(/\s+/g, " ");
const lineKey = (s) => normalize(s)?.replace(/[ -]/g, "");
function key(line, direction, time) {
  return [lineKey(line), normalize(direction), Math.floor(time / 60000)].join("|");
}

export function matchBoard(times, board) {
  const unique = new Map(), seen = new Set();
  for (const r of board.rows) {
    const k = key(r.line, r.direction, r.scheduled);
    unique.set(k, unique.has(k) ? null : r);
  }
  // Reject ambiguous matches in either feed, including opposite platforms.
  for (const x of times) {
    if (!x.dep) continue;
    const k = key(x.line, x.direction, x.dep);
    if (seen.has(k)) unique.delete(k);
    seen.add(k);
  }
  return times.map((x) => {
    const r = x.dep && unique.get(key(x.line, x.direction, x.dep));
    if (!r) return x;
    const cancelled = x.cancelled || r.cancelled;
    return { ...x, rmv: r, scheduled: x.dep, dep: cancelled ? x.dep : r.expected ?? x.dep, cancelled };
  });
}

export function notices(messages, now, lines) {
  const applicable = messages.filter((m) => (!m.from || m.from <= now) && (!m.until || m.until >= now)
    && (!m.lines.length || m.lines.some((l) => lines.some((line) => lineKey(l) === lineKey(line)))));
  return [...new Set(applicable.map((m) => m.text))];
}

// The first render precedes the request. A missing snapshot during a lookup
// (including refresh at expiry) isn't evidence of an outage.
export function boardStatus({ live, enabled, unavailable, board, loading, rows, alerts }) {
  if (!live) return "simulated";
  if (!enabled) return "noRealtime";
  if (unavailable) return "unavailable";
  if (!board || loading) return "checking";
  return alerts.length || rows.some((r) => r.rmv) ? "live" : "timetable";
}

// One pending request at a time. A clock switch, hidden tab or closed
// popover aborts it. Existing snapshots remain usable only until expiry.
export function liveBoards(signal, changed) {
  const boards = new Map(), retry = new Map();
  let active = null, pending = null, timer;
  function refresh() {
    clearTimeout(timer);
    const now = Date.now();
    for (const [stop, board] of boards) {
      if (board.expiresAt <= now) { boards.delete(stop); changed(); }
    }
    const stop = active;
    const due = boards.get(stop)?.expiresAt || retry.get(stop) || 0;
    if (stop && !pending && due <= now) {
      const controller = pending = new AbortController();
      if (retry.delete(stop)) changed(); // show that the retry is in progress
      fetch("/api/bus/rmv?stop=" + stop, {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, signal, AbortSignal.timeout(9000)]),
      }).then(async (res) => {
        if (controller.signal.aborted) return;
        if (res.status === 204) { retry.set(stop, Date.now() + 300e3); return; }
        if (!res.ok) throw new Error();
        const board = await res.json();
        if (!Array.isArray(board.rows) || !(board.expiresAt > Date.now())) throw new Error();
        if (!controller.signal.aborted) boards.set(stop, board);
      }).catch(() => {
        if (!controller.signal.aborted) retry.set(stop, Date.now() + 120e3);
      }).finally(() => {
        if (pending === controller) { pending = null; refresh(); changed(); }
      });
    }
    const next = Math.min(...[...boards.values()].map((b) => b.expiresAt), stop && !pending ? due : Infinity);
    if (Number.isFinite(next)) timer = setTimeout(refresh, Math.max(0, next - Date.now()));
  }
  signal.addEventListener("abort", () => { clearTimeout(timer); pending?.abort(); pending = null; });
  return {
    select(stop) {
      if (stop === active || signal.aborted) return;
      pending?.abort();
      pending = null;
      active = stop;
      refresh();
    },
    get(stop) {
      const board = boards.get(stop);
      return board?.expiresAt > Date.now() ? board : null;
    },
    unavailable(stop) { return retry.get(stop) > Date.now(); },
  };
}
