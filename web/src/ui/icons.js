// Pixel icons from web/assets/pixel/icons, inlined as SVG markup so
// single-colour icons follow currentColor. Markup asks for one with
// <span data-icon="ui/search"></span>; fillIcons() fills those.
import wappenUrl from "../../assets/pixel/brand/wappen-32x36.png";

export { wappenUrl };

const RAW = import.meta.glob("../../assets/pixel/icons/**/*.svg", { query: "?raw", import: "default", eager: true });
const BY_NAME = Object.fromEntries(Object.entries(RAW).map(([p, svg]) => [p.replace(/^.*\/icons\//, "").replace(/\.svg$/, ""), svg]));
// Icons the pack doesn't have, drawn on the same 8×8 grid: the → between a
// bus line and its destination (the pixel fonts have no U+2192), the
// speaker for the sound toggle (with a cross when muted), the snowflake of
// the Dorfuhr's Schneedecke key, the landmark popover's pointer
// (label/pointer.svg's shape, in currentColor), and follow mode's tick and map pin.
const svg8 = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w * 2}" height="${h * 2}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges" fill="currentColor">${body}</svg>`;
// A pixel map ("#" = filled) as svg8, one rect per horizontal run.
const pix = (...rows) => svg8(rows[0].length, rows.length, rows.flatMap((r, y) =>
  [...r.matchAll(/#+/g)].map((m) => `<rect x="${m.index}" y="${y}" width="${m[0].length}" height="1"/>`)).join(""));
Object.assign(BY_NAME, {
  "x/arrow": svg8(7, 5, '<path d="M4 0h1v1h1v1h1v1h-1v1h-1v1h-1v-1h1v-1h-5v-1h5v-1h-1z"/>'),
  // Postcard: a card with the stamp in its top-right corner and two text lines.
  "x/postcard": svg8(10, 8, '<path d="M0 0h10v8h-10zM1 1v6h8v-6z"/><rect x="6" y="2" width="2" height="2"/><rect x="2" y="3" width="3" height="1"/><rect x="2" y="5" width="5" height="1"/>'),
  // Plane seen from above, nose right: the plane popover and the Flugzeuge key.
  "x/plane": svg8(8, 7, '<rect x="3" y="0" width="1" height="1"/><rect x="3" y="1" width="1" height="1"/><rect x="4" y="1" width="1" height="1"/><rect x="0" y="2" width="1" height="1"/><rect x="3" y="2" width="1" height="1"/><rect x="4" y="2" width="1" height="1"/><rect x="5" y="2" width="1" height="1"/><rect x="0" y="3" width="1" height="1"/><rect x="1" y="3" width="1" height="1"/><rect x="2" y="3" width="1" height="1"/><rect x="3" y="3" width="1" height="1"/><rect x="4" y="3" width="1" height="1"/><rect x="5" y="3" width="1" height="1"/><rect x="6" y="3" width="1" height="1"/><rect x="7" y="3" width="1" height="1"/><rect x="0" y="4" width="1" height="1"/><rect x="3" y="4" width="1" height="1"/><rect x="4" y="4" width="1" height="1"/><rect x="5" y="4" width="1" height="1"/><rect x="3" y="5" width="1" height="1"/><rect x="4" y="5" width="1" height="1"/><rect x="3" y="6" width="1" height="1"/>'),
  "x/pointer": svg8(10, 6, '<path d="M0 0h10v2h-2v2h-2v2h-2v-2h-2v-2h-2z"/>'),
  // Follow mode: the prompt's yes key (ui/close's stroke, as a tick) and
  // the chip's eye.
  "x/check": svg8(8, 8, '<rect x="6" y="1" width="2" height="1"/><rect x="5" y="2" width="3" height="1"/><rect x="0" y="3" width="2" height="1"/><rect x="4" y="3" width="3" height="1"/><rect x="0" y="4" width="3" height="1"/><rect x="3" y="4" width="3" height="1"/><rect x="1" y="5" width="4" height="1"/><rect x="2" y="6" width="2" height="1"/>'),
  "x/pin": svg8(8, 9, '<rect x="2" y="0" width="4" height="1"/><rect x="1" y="1" width="6" height="1"/><rect x="0" y="2" width="8" height="1"/><rect x="0" y="3" width="8" height="1"/><rect x="0" y="4" width="8" height="1"/><rect x="0" y="5" width="8" height="1"/><rect x="1" y="6" width="6" height="1"/><rect x="2" y="7" width="4" height="1"/><rect x="3" y="8" width="2" height="1"/><rect class="pin-body" x="2" y="1" width="4" height="1"/><rect class="pin-body" x="1" y="2" width="6" height="1"/><rect class="pin-body" x="1" y="3" width="6" height="1"/><rect class="pin-body" x="1" y="4" width="6" height="1"/><rect class="pin-body" x="1" y="5" width="6" height="1"/><rect class="pin-body" x="2" y="6" width="4" height="1"/><rect class="pin-body" x="3" y="7" width="2" height="1"/><rect class="pin-dot" x="3" y="3" width="2" height="1"/><rect class="pin-dot" x="3" y="4" width="2" height="1"/>'),
  // Idle hints key: the hint sparkle's big frame.
  "x/sparkle": svg8(7, 7, '<rect x="3" y="0" width="1" height="7"/><rect x="0" y="3" width="7" height="1"/><rect x="2" y="2" width="3" height="3"/>'),
  "x/snowflake": svg8(7, 7, '<rect x="3" y="0" width="1" height="7"/><rect x="0" y="3" width="7" height="1"/><rect x="1" y="1" width="1" height="1"/><rect x="5" y="1" width="1" height="1"/><rect x="1" y="5" width="1" height="1"/><rect x="5" y="5" width="1" height="1"/><rect x="2" y="2" width="3" height="3"/>'),
  // GitHub's mark (Help → Daten): the cat cut out of a disc.
  "x/github": pix(
    "....####....",
    "..########..",
    ".##.####.##.",
    "##...##...##",
    "##........##",
    "##........##",
    "##........##",
    "###......###",
    "#.##....####",
    ".#......###.",
    "..##....##..",
    "............",
  ),
  "x/sound-on": svg8(8, 8, '<path d="M0 3h2v-1h1v-1h1v6h-1v-1h-1v-1h-2z"/><rect x="5" y="3" width="1" height="2"/><rect x="6" y="1" width="1" height="1"/><rect x="7" y="2" width="1" height="4"/><rect x="6" y="6" width="1" height="1"/>'),
  "x/sound-off": svg8(8, 8, '<path d="M0 3h2v-1h1v-1h1v6h-1v-1h-1v-1h-2z"/><rect x="5" y="2" width="1" height="1"/><rect x="7" y="2" width="1" height="1"/><rect x="6" y="3" width="1" height="2"/><rect x="5" y="5" width="1" height="1"/><rect x="7" y="5" width="1" height="1"/>'),
});

/** SVG markup for "ui/search", "settings/labels", "category-tiles/church-28", "x/arrow"... */
export function icon(name) {
  const s = BY_NAME[name];
  if (!s) console.warn(`icon: ${name}?`);
  return s ? s.replace("<svg ", '<svg aria-hidden="true" focusable="false" ') : "";
}

/** <span class="ico"> holding the icon. */
export function iconEl(name, className = "") {
  const s = document.createElement("span");
  s.className = `ico ${className}`.trim();
  s.innerHTML = icon(name);
  return s;
}

/** Fill every [data-icon] under root (once). */
export function fillIcons(root = document) {
  for (const e of root.querySelectorAll("[data-icon]")) {
    if (e.dataset.iconDone === e.dataset.icon) continue;
    e.classList.add("ico");
    e.innerHTML = icon(e.dataset.icon);
    e.dataset.iconDone = e.dataset.icon;
  }
  for (const img of root.querySelectorAll("img[data-wappen]")) img.src = wappenUrl;
}

export const CATS = ["sight", "church", "water", "school", "food", "civic", "fire", "bus-stop", "shop", "health"];
/** Category tile for a search result / label: size 14, 21 or 28. */
export const catTile = (cat, size) => iconEl(`category-tiles/${CATS.includes(cat) ? cat : "sight"}-${size}`, "tile");
