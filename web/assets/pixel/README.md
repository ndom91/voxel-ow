# Ober-Wöllstadt pixel UI: asset pack

These are the assets for the "Keycaps" pixel HUD. The design reference is the canvas at https://claude.ai/artifact/F2jspjePd17QK6KE42pTo5 (pages "Round 3: voxel", boards B2, and "Round 4: mobile").

`IMPLEMENTATION_PROMPT.md` is the brief for the implementing agent. `icon-sheet.png` shows every icon at 3×.

## Rules for every asset

- Every icon is pixel art on a small grid. The SVGs use `shape-rendering="crispEdges"`, with `viewBox` in grid units and `width`/`height` set to the size the icon is drawn at.
- Only ever scale by whole numbers (1×, 2×, 3×, 4×). Any other scale gives blurry, uneven pixels.
- PNGs (Wappen, minimap) must be shown with `image-rendering: pixelated`, at a whole-number multiple of their native size.
- Single-colour icons use `fill="currentColor"`: set `color: var(--px-ink)` (or the colour the context needs). Multi-colour icons have their colours baked in.

## Files

| Path | Grid → drawn size | Used for |
|---|---|---|
| `brand/wappen-32x36.png` | 32×36 native | Clock slab emblem. Desktop at 2× (64×72), mobile at 1× (32×36). Also the tile for the village-name label (tier 0) at 1×. |
| `brand/wappen-64x72@2x.png`, `wappen-128x144@4x.png` | pre-scaled | The same image already scaled, for places that can't use `image-rendering`. |
| `minimap/minimap-day-96.png` / `minimap-night-96.png` | 96×96 | Desktop minimap, shown at 2× (192×192). Use the day or night file to match the scene's lighting. |
| `minimap/minimap-mobile-day-100x116.png` / `-night-` | 100×116 | Mobile minimap, shown at 1×. It's re-rendered at a higher density, not a stretched copy. |
| `minimap/preview-4x/*` | — | Previews only. Don't ship these. |
| `icons/category/*.svg` | 5×5 → 10px | Bare category glyphs (`currentColor`). Use these when the app draws its own tile background. |
| `icons/category-tiles/<cat>-14.svg` | 14px (glyph 2×) | Tile for minor map labels (tier 3). |
| `icons/category-tiles/<cat>-21.svg` | 21px (glyph 3×) | Tile for normal map labels (tier 2). |
| `icons/category-tiles/<cat>-28.svg` | 28px (glyph 4×) | Tile for search results. |
| `icons/ui/search.svg` | 8×8 → 24 | Search field (desktop and mobile). |
| `icons/ui/share-nodes.svg` | 12×12 → 24 | Toolbar Share key; mobile Settings sheet "Teilen". |
| `icons/ui/settings.svg` | 8×8 → 24 (2-colour) | Toolbar Settings key; mobile bottom bar. |
| `icons/ui/help.svg` | 8×11 → 16×22 | Toolbar Help key; mobile "Hilfe". |
| `icons/ui/reset.svg` | 12×12 → 24 | Toolbar Reset-view key; mobile "Zurücksetzen". |
| `icons/ui/close.svg` | 8×8 → 16 | Close key on bottom sheets and search. |
| `icons/ui/chevron-down.svg` | 7×7 → 14 | Clock slab open/close key. Flip it vertically (`scaleY(-1)`) when the Dorfuhr is open. |
| `icons/ui/chevron-right.svg` | 5×5 → 10 | Trailing arrow on Dorfuhr "Springen zu" keys. |
| `icons/ui/calendar.svg` | 8×8 → 24 (multi-colour) | Inside the Dorfuhr date/time field. |
| `icons/ui/bus-hud.svg` | 8×8 → 24 (multi-colour) | Next-bus slab. It's light on red, so it only works on the red bus slab. |
| `icons/ui/live-dot.svg` | 1×1 → 6 | Square dot inside the LIVE badge. |
| `icons/settings/*.svg` | 8×8 → 16 | Settings keypad keys: labels, floodlights, buses, minimap, day-night, live-weather. |
| `icons/dorfuhr/home-game.svg`, `rush-hour.svg`, `tonight.svg` | → 21/24/21 | Dorfuhr "Springen zu" keys. These replace the ⚽ 🚌 🌙 emoji. |
| `label/pointer.svg` | 10×6 | Stepped pointer under every map label (`currentColor` = the label's border colour). |
| `tokens/tokens.css` | — | Colours, fonts, depths and the extrusion recipe. |

## Category key → colour

sight `#4a5a85` · church `#7a5aa6` · water `#3f7fc4` · school `#c9731f` · food `#c8553d` · civic `#3f6fb0` · fire `#b8452f` · bus-stop `#4f8a35` · shop `#8a6239` · health `#2a7f7b`
