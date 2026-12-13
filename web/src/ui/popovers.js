// The HUD's panels (Dorfuhr, share, settings, help): one open at a time.
// Desktop: slabs anchored to their key; Esc or a press outside closes.
// Mobile (< 600px): bottom sheets over a scrim; a tap on the scrim, the
// close key or dragging the sheet down closes. Focus moves into a panel
// when it opens and back to its key when it closes.
import { signal } from "../core/frame.js";
import { hudChanged, isMobile } from "./dom.js";
import { tap, wire } from "./sound.js";

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), [tabindex="0"]';
const visible = (e) => e.offsetParent !== null || getComputedStyle(e).position === "fixed";

/** pops: [{ btn, panel, open?(), focus?(), sound? }] -> { open(p), close(p), toggle(p), closeAll(), isOpen(p) } */
export function createPopovers(pops) {
  const scrim = document.getElementById("scrim");
  const syncScrim = () => {
    scrim.hidden = !(isMobile() && pops.some((p) => !p.panel.hidden));
    document.body.classList.toggle("sheet-open", !scrim.hidden);
  };

  function close(p, refocus = true) {
    if (p.panel.hidden) return;
    const inside = p.panel.contains(document.activeElement);
    p.panel.hidden = true;
    p.panel.style.transform = "";
    p.btn.setAttribute("aria-expanded", "false");
    if (p.sound) tap(p.sound);
    if (refocus && (inside || document.activeElement === document.body)) (p.returnTo || p.btn).focus({ preventScroll: true });
    p.returnTo = null;
    syncScrim();
    hudChanged();
  }
  function open(p, { returnTo } = {}) {
    for (const q of pops) if (q !== p) close(q, false);
    if (!p.panel.hidden) return;
    p.panel.hidden = false;
    p.panel.scrollTop = 0;
    p.btn.setAttribute("aria-expanded", "true");
    p.returnTo = returnTo || null;
    if (p.sound) tap(p.sound);
    p.open?.();
    syncScrim();
    hudChanged();
    const target = p.focus?.() || [...p.panel.querySelectorAll(FOCUSABLE)].find(visible);
    target?.focus({ preventScroll: true });
  }
  const toggle = (p, how) => (p.panel.hidden ? open(p, how) : close(p));
  for (const p of pops) {
    p.btn.addEventListener("click", () => toggle(p));
    for (const c of p.panel.querySelectorAll("[data-close]")) {
      c.addEventListener("click", () => close(p));
      if (!p.sound) wire(c, "hi75-soft"); // else close() plays the panel's sound
    }
    dragToClose(p, () => close(p));
  }

  // A press outside closes (desktop; on mobile the scrim takes it).
  addEventListener("pointerdown", (e) => {
    for (const p of pops) {
      if (p.panel.hidden || p.panel.contains(e.target) || p.btn.contains(e.target) || p.keep?.(e.target)) continue;
      close(p, false);
    }
  }, { signal });
  addEventListener("resize", syncScrim, { signal });

  const closeAll = () => { for (const p of pops) close(p); };
  return { open, close, toggle, closeAll, isOpen: (p) => !p.panel.hidden, anyOpen: () => pops.some((p) => !p.panel.hidden) };
}

// Mobile sheets: drag the handle or header down to close.
function dragToClose(p, onClose) {
  const zone = p.panel;
  let start = null;
  zone.addEventListener("pointerdown", (e) => {
    if (!isMobile() || e.button > 0) return;
    const grip = e.target.closest(".sheet-handle, .panel-head");
    if (!grip || e.target.closest("button")) return;
    start = { y: e.clientY, t: performance.now(), id: e.pointerId, dy: 0 };
    zone.setPointerCapture(e.pointerId);
  });
  zone.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== start.id) return;
    start.dy = Math.max(0, e.clientY - start.y);
    zone.style.transform = `translateY(${Math.round(start.dy)}px)`;
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const v = start.dy / Math.max(1, performance.now() - start.t);
    const far = start.dy > Math.min(120, zone.offsetHeight * 0.3) || (v > 0.6 && start.dy > 24);
    start = null;
    zone.style.transform = "";
    if (far && e.type === "pointerup") onClose();
  };
  zone.addEventListener("pointerup", end);
  zone.addEventListener("pointercancel", end);
}
