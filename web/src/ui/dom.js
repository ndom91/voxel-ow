// DOM helpers shared by the UI and the landmark popover.
import { emit } from "../core/events.js";

export const $ = (id) => document.getElementById(id);

/** Element with properties and children (null and "" children skipped). */
export function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null && k !== ""));
  return e;
}

export const link = (href, text) => el("a", { href, textContent: text, target: "_blank", rel: "noopener" });

/** True while the user types into a text field (shortcuts stay off). */
export const isTyping = (t) =>
  (t instanceof HTMLInputElement && !["checkbox", "button", "radio"].includes(t.type)) || t instanceof HTMLTextAreaElement || t?.isContentEditable;

/** The mobile layout (bottom sheets, search at the top when focused). */
const mobileQuery = matchMedia("(max-width: 599px)");
export const isMobile = () => mobileQuery.matches;
export const onMobileChange = (fn) => mobileQuery.addEventListener("change", fn);

/** The HUD's layout changed (panel opened, resize, ...): emit "hud" once
 *  per frame, after layout. Map labels avoid the [data-hud] rectangles. */
let hudDue = false;
export function hudChanged() {
  if (hudDue) return;
  hudDue = true;
  requestAnimationFrame(() => { hudDue = false; emit("hud"); });
}

/** Arrow keys move the choice within a role="radiogroup" of buttons. */
export function radioKeys(group) {
  group.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    const radios = [...group.querySelectorAll('[role="radio"]:not([disabled])')];
    const i = radios.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next = radios[(i + step + radios.length) % radios.length];
    next.focus();
    next.click();
  });
}
/** Mark the radio whose pred(button) is true as checked (roving tabindex). */
export function setRadios(buttons, pred) {
  for (const b of buttons) {
    const on = Boolean(pred(b));
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  }
}

/** Save a blob as a file (Share's image, the postcard). */
export function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
}

let toastTimer = 0;
/** Short status message above the bottom-right keys. */
export function toast(msg) {
  const box = $("toast");
  box.textContent = msg;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 1800);
}
