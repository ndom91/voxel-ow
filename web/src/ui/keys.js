// Keyboard shortcuts: one window listener and one key map. Letter keys are
// ignored while typing in a field and with Ctrl/Cmd/Alt held. Escape goes to
// the handlers in priority order until one takes it (returns true); it then
// stops there, so e.g. an open landmark popover closes before the panels.
import { signal } from "../core/frame.js";
import { isTyping } from "./dom.js";

const keys = new Map();
const escapes = [];

function onKeyDown(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Escape") {
    for (const { fn } of escapes) if (fn(e)) { e.preventDefault(); e.stopPropagation(); return; }
    return;
  }
  if (isTyping(e.target)) return;
  const fn = keys.get(e.key.length === 1 ? e.key.toLowerCase() : e.key);
  if (fn) fn(e);
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  // Capture phase: Escape is decided here before any focused widget sees it.
  addEventListener("keydown", onKeyDown, { capture: true, signal });
}

/** Shortcut for a key ("l", "/", "?"); letters are matched case-insensitively. */
export function bindKey(key, fn) {
  install();
  keys.set(key, fn);
}

/** Escape handler; lower priority runs first. fn(e) returns true if it acted. */
export function onEscape(fn, priority) {
  install();
  escapes.push({ fn, priority });
  escapes.sort((a, b) => a.priority - b.priority);
}
