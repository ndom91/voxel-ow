// Bus line colours, their badge shades, and the plate above each bus.
import { plateLabel } from "../../render/sprites.js";

// The one table of line colours: the 3D bus (skirt and roof edges), the
// plates above buses, the stele rows, the badges (badgeColor, darkened
// for contrast) and the minimap dots all read it.
// FB-75 (Sundays, towards Ilbenstadt) is purple, clear of the red, blue and
// green at a glance; any other line gets a neutral slate grey.
const LINE_COLORS = { "FB-71": [214, 52, 44], "FB-70": [28, 110, 196], "FB-40": [36, 150, 72], "FB-75": [146, 64, 172] };
const LINE_OTHER = [112, 120, 132];
export const lineColor = (line) => LINE_COLORS[line] || LINE_OTHER;

// Line badge colour: the line's colour, darkened until cream text on it
// reaches 4.5:1 (the popover badges, the chip and the plates above buses).
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const CREAM_L = lum([255, 247, 238]);
const badgeCache = new Map();
export function badgeColor(line) {
  if (!badgeCache.has(line)) {
    let c = lineColor(line);
    while ((CREAM_L + 0.05) / (lum(c) + 0.05) < 4.5) c = c.map((v) => v * 0.94);
    badgeCache.set(line, `rgb(${c.map(Math.round).join(",")})`);
  }
  return badgeCache.get(line);
}

/** "[FB-40] → Friedberg" plate above a bus (sprites.js plateLabel). */
export const busLabel = (line, dest) => plateLabel({ badge: { text: line, color: badgeColor(line) }, arrow: true, text: dest }, "bus", 11);
