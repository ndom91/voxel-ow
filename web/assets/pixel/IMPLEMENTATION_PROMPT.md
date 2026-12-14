# Task: replace the map HUD with the new pixel "Keycaps" UI

You're working on the Ober-Wöllstadt voxel map app. Replace every on-screen UI element with a new pixel-art design: the clock and village clock ("Dorfuhr"), next-bus chip, minimap, search, toolbar, settings, language toggle and map labels. Keep all existing behaviour and data. This is a visual and interaction rewrite, not a feature change, apart from the few behaviour changes listed below.

The asset pack sits next to this file. Read `README.md` first: it lists every asset and where it goes. Design tokens are in `tokens/tokens.css`. Use them as-is (import the file, or port the variables to whatever styling system the app uses).

Visual reference: the design canvas the user shared (if you can't open it, the specs below are complete).

## 1. Look and feel

Every UI element is a chunky block, like a keyboard key or a voxel slab, with a 2px dark outline and a solid side face showing below it.

- **One extrusion direction only: straight down.** The side face is exactly as wide as the element. No side faces to the left or right, no diagonal offsets. The recipe, with N = depth:
  `box-shadow: 0 Npx 0 -2px <side colour>, 0 Npx 0 0 #2f3447, <optional soft drop shadow>;` plus `border: 2px solid #2f3447`.
  - Do NOT use a spread on the outline shadow (`0 Npx 0 2px …`). That was the bug that made keys look like they had side faces in both directions.
- **Depths:**
  - panels (clock, minimap frame, Dorfuhr panel, settings tray): 10px
  - raised keys: 8px (6px for small keys inside panels)
  - pressed/ON keys: 3px (2px for small keys)
  - A pressed key moves down by the depth difference so its bottom edge lines up with raised keys: `translateY(5px)` for 8→3.
- **Colour meanings are fixed:**
  - cream `#f4efe3`: default / off
  - green `#8dbb63`: toggle on, shown as a pressed key
  - yellow `#f1d98a`: active or cycling (Floodlights in Auto, the open toolbar key, the open clock arrow key, the MANUELL badge, focus rings, search-match highlight)
  - dark fill `#2f3447` with cream text, pressed: the chosen option in a radio group (Live/Eigene Zeit, speed, DE/EN)
- **Fonts** (Google Fonts):
  - `Pixelify Sans` for all text
  - `Jersey 10` for big numbers and key legends: clock time, bus time, shortcut letters, 1×/25×/50×, DE/EN, the date field
- **No** rounded corners, gradients, emoji or blur. Soft drop shadows under slabs are fine (`0 18px 14px rgba(0,0,0,.45)` for panels).
- **Pixel rendering:**
  - Icons are SVGs with `shape-rendering: crispEdges`. PNGs use `image-rendering: pixelated`.
  - Only ever scale by whole numbers. Round any computed position of a pixel element to whole CSS pixels (and to the pixel grid of the minimap when drawing on top of it).
- Shadows and side faces are part of the hit area visually but not physically. Every tap target must be at least 44×44px.

## 2. Desktop layout (screen-edge inset 12px)

### Top left: clock column (384px wide, stacked with 22px gap)

1. **Clock slab** (button, opens the Dorfuhr):
   - Wappen `brand/wappen-32x36.png` at 2× (64×72).
   - Time in Jersey 10 at 60px.
   - Badge next to the time:
     - live mode: green "LIVE" with `live-dot.svg`
     - custom time: yellow "MANUELL"
   - Second line, 16px: date · temperature, weather (e.g. "So 13. Dez · 7 °C, bedeckt"). Hide the weather part when Live weather is off.
   - Right edge: a 30px outlined mini-key with `chevron-down.svg`. While the Dorfuhr is open, this key turns yellow, sits pressed and the chevron flips (`scaleY(-1)`).
   - Use `aria-expanded` and `aria-controls`.
2. **Dorfuhr panel** (only when open): sits **in the column directly under the clock and pushes the next-bus slab down**. It must not overlay the bus slab. Specs in §4.
3. **Next-bus slab:**
   - red `#d4654a`, side `#9c4130`, depth 7
   - contents: `bus-hud.svg`, a small "NÄCHSTER BUS"/"BUS" label, "FB-71 → Kaichen Kirche", time in Jersey 10 26px

### Top right: minimap

Cream slab frame (depth 10, 8px padding) around a 2px-outlined window showing `minimap-{day|night}-96.png` at 2× (192×192):
- Choose day or night to match the rendered scene.
- Overlay a "N" mini-key top-left.
- Draw the camera's view area as an overlay rectangle: 2px cream `#f4efe3` border plus a 2px `#2f3447` outline. Compute it from the camera frustum, rotate it with the camera if the view rotates, and snap it to the 2px grid.
- Add a 6px yellow square with an ink outline for the view centre.
- Clicking or dragging the minimap should still move the camera, as today.

### Bottom left: search

Cream slab, 400×54, depth 8:
- `search.svg`, a 17px input, and a "/" shortcut drawn as a small outlined key on the right.
- Placeholder "Straße, Haltestelle oder Ort suchen" (DE) / "Search a street, stop or place" (EN).

### Bottom right: toolbar

52×52 keys, gap 8, aligned at the bottom: Share (`share-nodes.svg`), Settings (`settings.svg`), Help (`help.svg`), Reset view (`reset.svg`), then a DE/EN segmented key.
- The DE/EN key is 2 × 44px wide, and the selected half is filled `#2f3447` with cream text.
- While Settings is open, its key is yellow and pressed.

### Settings (desktop): keypad tray above the toolbar

The tray is `#3e4a63`, side `#29324a`, 324px wide, with a header "SETTINGS"/"EINSTELLUNGEN" and a hint "tap a key or press it". Inside is a 2×3 grid of 82px-tall keys, one per setting:

| Key | Shortcut | Icon | Behaviour |
|---|---|---|---|
| Labels / Beschriftung | L | `settings/labels.svg` | toggle |
| Floodlights / Flutlicht | F | `settings/floodlights.svg` | cycles Auto → On → Off |
| Buses / Busse | — | `settings/buses.svg` | toggle |
| Minimap / Minikarte | M | `settings/minimap.svg` | toggle |
| Day and night / Tag und Nacht | N | `settings/day-night.svg` | toggle |
| Live weather / Live-Wetter | — | `settings/live-weather.svg` | toggle |

- **Each key's layout:**
  - top-left: the shortcut letter in its own small outlined cap (Jersey 10, 18px); keys without a shortcut leave this empty
  - top-right: the state word ("ON"/"OFF", "AN"/"AUS")
  - bottom: icon + name
- **ON** = green and pressed (depth 3, shifted down 5px). **OFF** = cream and raised (depth 8). Use `aria-pressed` and `aria-keyshortcuts`.
- **Floodlights** is yellow in Auto, shows the state word, and has three 8px pips (filled = current position in the cycle). Give it an `aria-label` that announces the state and the cycle.
- The letters are the real keyboard shortcuts, and pressing them must animate the matching key.

## 3. Map labels (flat, no 3D)

Map labels are **flat**: no side face, no extrusion.
- **Structure:** a box with a 2px border, then the category tile, then the name, with `label/pointer.svg` centred underneath (stepped pixel triangle, coloured like the border). The pointer tip sits exactly on the place.
- **Tiers:**
  - **0, village name** ("Ober-Wöllstadt"): 22px bold, with the Wappen at 1× as the tile.
  - **2, normal place:** 15px/600, tile `category-tiles/<cat>-21.svg`, padding `2px 8px 2px 3px`, 6px gap.
  - **3, minor** (individual listed houses, Wegekreuz, Pietà, bridges, small shops): 13px/500, tile `<cat>-14.svg`, padding `1px 6px 1px 2px`, dimmer text.
- **Themes:** use **light** labels when the scene is lit as day and **dark** labels when it is night. The HUD slabs stay cream in both. Colours are in `tokens.css` (`--px-label-light-*`, `--px-label-dark-*`). Keep a subtle drop shadow: light `0 2px 2px rgba(0,0,0,.22)`, dark `0 2px 3px rgba(0,0,0,.55)`.
- **Categories:** map the app's existing place categories to: `sight, church, water, school, food, civic, fire, bus-stop, shop, health`. Expected mapping from the current UI:
  - info-icon sights → `sight` (churches, chapels and wayside crosses → `church`; streams → `water`)
  - orange dot (Kita/schools) → `school`
  - red dot (restaurants) → `food`
  - blue dot (Bürgerbüro, Bücherei, Friedhof) → `civic`
  - Feuerwehr → `fire`
  - green dot (bus stops) → `bus-stop`
  - brown dot (businesses, car service) → `shop`
  - Ärztehaus → `health`
  - Anything unmapped → `sight`. Check these against the real data and adjust.
- **Collision rules** (these matter, especially on mobile):
  1. Labels never sit under HUD elements. Treat every HUD rectangle (plus 8px) as a no-go zone.
  2. If a label's box would hit a screen edge or a HUD element, flip it to one side. Keep the pointer on the place, offset 12–24px from the box's corner, and extend the box away from the obstacle. (Example: "Kindertagesstätte Wichtelburg" near the minimap flips left.)
  3. If it still collides, or it overlaps a higher-tier label, hide it. Tier 3 is hidden first. Never stack overlapping labels.
- No selected/hover variant for now: every label uses the same style.

## 4. Dorfuhr (village clock) panel

Same controls as today, restyled. All labels are in German in DE mode.
- **Header:** "DORFUHR", with "Esc schließt" on the right (desktop).
- **Mode:** radio pair of keys, "Live" / "Eigene Zeit". The selected one is pressed and dark-filled.
- **"DATUM UND UHRZEIT · ORTSZEIT BERLIN":** a sunken field. Use background `#fffaf0`, a 2px border and `inset 0 3px 0 #e2dac6`. The value is in Jersey 10 at 26–28px, with `calendar.svg` on the right. Keep the native date-time picker behaviour.
- **Step keys:** one row of four, "−1 Tag", "−1 Std.", "+1 Std.", "+1 Tag". Don't wrap "+1 Tag" onto its own line.
- **"TEMPO":** a radio row of three keys, 1× / 25× / 50×.
- **"SPRINGEN ZU":** full-width keys, each with an icon, the text and a trailing `chevron-right.svg`:
  - `dorfuhr/home-game.svg` "Nächstes Heimspiel"
  - `dorfuhr/rush-hour.svg` "Montag 07:30, Berufsverkehr"
  - `dorfuhr/tonight.svg` "Heute 22:00 Uhr"
  - Remove the emoji.
- **Behaviour changes:**
  - While in Live, pressing a step key or a jump switches the mode to "Eigene Zeit" automatically and briefly highlights that key.
  - Esc closes the panel.
  - Focus moves into the panel on open and returns to the clock on close.

## 5. Mobile layout (narrow viewports, e.g. under 600px wide)

- **Top row:**
  - Clock slab 242px wide: Wappen at 1× (32×36), time in Jersey 10 at 40px, badge, date line 13px, and the arrow key.
  - Next-bus slab directly below it (same width, two lines: "NÄCHSTER BUS" / route, time on the right).
  - Minimap on the right, using `minimap-mobile-{day|night}-100x116.png` at 1×. Its frame's top and bottom line up with the top of the clock and the bottom of the bus slab.
- **Bottom row (thumb zone):** a full-width search field plus a single Settings key. Share, Reset, Help and language move into the Settings sheet.
- **Bottom sheets** for the Dorfuhr and Settings:
  - Cream, a 2px top border with a 6px side face upward, and a centred 44×6 ink drag handle.
  - The title row has a 44px close key with `close.svg`.
  - Dim the map behind with `rgba(10,12,20,.35)`.
  - Support drag-down and tap-on-scrim to close.
- **Settings sheet:**
  - The 2×3 keypad, with keys 76px tall.
  - "ANSICHT": three keys with icon + text (Teilen, Zurücksetzen, Hilfe).
  - "SPRACHE": DE/EN.
- **Search:**
  - Focusing search moves the field to the top of the screen (so it stays above the keyboard), with a 4px yellow focus ring and a close key.
  - Results appear in a cream panel underneath: "N TREFFER", then result keys, each with a `<cat>-28.svg` tile, the name with the matched text highlighted yellow, and a type line.
  - Below that, a "ZULETZT GESUCHT" list.
- Only about 5–6 labels fit between the top and bottom controls. Apply the collision rules strictly.

## 6. Accessibility and quality bar

- Use real `<button>` and `<input>` elements, plus `role="radiogroup"`/`role="radio"` with `aria-checked` for segmented choices, `aria-pressed` for toggles and `aria-keyshortcuts` for L/F/M/N and "/".
- Give icon-only buttons an `aria-label` in the current language.
- Text contrast must be at least 4.5:1. The palette above passes, so don't lighten the ink or the muted text.
- Focus is visible on every control (3px yellow outline, 2px offset).
- Respect `prefers-reduced-motion`: key-press movement can stay, but drop the transitions.
- No layout shift when values change: use `font-variant-numeric: tabular-nums` and fixed-width slots for times.

## 7. Done when

- [ ] Every element above uses the assets from this pack, and no emoji or old icons remain.
- [ ] Every extruded element shows its side face straight down only.
- [ ] Map labels are flat, switch light/dark with the scene, and follow the collision and flip rules.
- [ ] The Dorfuhr pushes the next-bus slab down on desktop and is a bottom sheet on mobile.
- [ ] The minimap uses the pixel PNGs at whole-number scale, with a camera-driven view rectangle and day/night variants.
- [ ] Settings keys work by click and by L/F/M/N, and Floodlights cycles Auto/On/Off.
- [ ] DE/EN switches every string listed here.
- [ ] Desktop (1280px+) and mobile (390×844) both checked in day and night.
