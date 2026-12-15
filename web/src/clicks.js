// Map clicks: one press tracker for the canvas and the map labels, and an
// ordered list of pickers (set in main.js with use()). A click is a trusted
// press and release of the main button with one pointer, under 5 px of
// movement (8 px pen, 12 px touch) and 700 ms; anything else is a drag and
// leaves the popovers alone. The first picker that hits wins and the others
// close theirs, so nothing behind the hit opens. A click elsewhere (a HUD
// panel) closes the open popover, unless that very press opened it.
//
// A picker is { own, pick, open, close, current, contains }:
//   own(node) -> hit | null    a map label of this picker's under the press
//                              (labels sit in front of everything, so any
//                              picker's label beats every ray pick)
//   pick(x, y, pad) -> hit | null   what this picker finds at client pixel
//                              (x, y), counting near misses within pad CSS px
//                              (0: exact; omitted: the mouse's HIT_PX)
//   open(hit, [x, y])          show it
//   close()                    the click went elsewhere on the map
//   current() -> any           what it has open now (null: nothing)
//   contains(node) -> bool     node is inside its popover (presses there are
//                              the popover's own)
import { emit } from "./core/events.js";
import { signal } from "./core/frame.js";

const CLICK_PX = { mouse: 5, pen: 8, touch: 12 }; // more movement than this is a drag
/** Near misses that still hit, in CSS px beyond a thing's outline: fingers
 *  are blunt. Exact hits on any picker are tried first, so a padded vehicle
 *  never steals a tap that lands squarely on a stop. */
export const HIT_PX = { mouse: 8, pen: 12, touch: 20 };
const CLICK_MS = 700;

export function createClicks(canvas) {
  let pickers = [];
  // Hover: each feature reports whether the mouse is over something of its
  // own; the canvas shows the pointer cursor while any of them says so.
  const hovering = new Set();
  const down = new Map();
  let multi = false;
  const opts = { capture: true, signal };
  const owner = (node) => {
    for (const p of pickers) { const hit = p.own?.(node); if (hit) return [p, hit]; }
    return null;
  };

  addEventListener("pointerdown", (e) => {
    // Untrusted: a label's press passed on to the map (or test tooling).
    if (!e.isTrusted || pickers.some((p) => p.contains?.(e.target))) return;
    const own = owner(e.target);
    down.set(e.pointerId, {
      x: e.clientX, y: e.clientY, t: performance.now(), moved: false, button: e.button,
      onMap: e.target === canvas || Boolean(own), own, open: pickers.map((p) => p.current?.() ?? null),
    });
    if (down.size > 1) multi = true;
  }, opts);
  addEventListener("pointermove", (e) => {
    const p = down.get(e.pointerId);
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > (CLICK_PX[e.pointerType] ?? 6)) p.moved = true;
  }, opts);
  const lift = (e) => {
    const p = down.get(e.pointerId);
    down.delete(e.pointerId);
    const wasMulti = multi;
    if (!down.size) multi = false;
    if (!p || e.type === "pointercancel" || p.moved || wasMulti || performance.now() - p.t > CLICK_MS) return;
    if (!p.onMap) {
      pickers.forEach((pk, k) => {
        const cur = pk.current?.();
        if (cur && cur === p.open[k] && !pk.contains?.(e.target)) pk.close();
      });
      return;
    }
    if (p.button > 0) return; // right/middle click: pan, leave things as they are
    let win = p.own;
    for (const pad of [0, HIT_PX[e.pointerType] ?? HIT_PX.mouse]) {
      for (const pk of pickers) {
        if (win) break;
        const hit = pk.pick(e.clientX, e.clientY, pad);
        if (hit) win = [pk, hit];
      }
    }
    for (const pk of pickers) if (pk !== win?.[0]) pk.close();
    win?.[0].open(win[1], [e.clientX, e.clientY]);
    emit("maptap", { event: e, hit: Boolean(win) }); // touch.js: no double-tap zoom on a hit
  };
  addEventListener("pointerup", lift, opts);
  addEventListener("pointercancel", lift, opts);

  return {
    /** The pickers, first to last; null entries (features that failed) are skipped. */
    use(list) { pickers = list.filter(Boolean); },
    /** A press is in progress (hover picking waits). */
    get pressing() { return down.size > 0; },
    /** Feature `key` has (on) or hasn't something clickable under the mouse. */
    hover(key, on) {
      if (on === hovering.has(key)) return;
      if (on) hovering.add(key); else hovering.delete(key);
      canvas.style.cursor = hovering.size ? "pointer" : "";
    },
  };
}
