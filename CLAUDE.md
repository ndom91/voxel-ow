# Voxel-Wöllstadt

A voxel-style 3D model of Ober-Wöllstadt (Gemeinde Wöllstadt, Wetteraukreis, Hessen, just south of Friedberg) with live data overlays. Approx. centre: 50.297 N, 8.752 E.

## Goal
1. Build the village geometry from official open data rather than modelling by hand.
2. Voxelize it into a charming, stylised diorama.
3. Overlay live data: buses at the village stops, home football matches at the pitch.

## Data sources (all researched; verify links still work)

### Geometry & imagery — Hessen open geodata (HVBG)
- **LoD2 3D building models** (real footprints + standardised roof shapes, CityGML). Free self-service download from the HVBG Downloadcenter / Geodaten online.
  Product sheet: https://hvbg.hessen.de/sites/hvbg.hessen.de/files/2026-05/produktblatt_3d-gebaeudemodell-bf.pdf
- **DOP20 orthophotos** (20 cm aerial imagery, RGB JPEG download or WMS). Use them to sample roof and ground colours.
  Product sheet: https://hvbg.hessen.de/sites/hvbg.hessen.de/files/2022-09/produktblatt_true_dop.pdf
- **Licence:** Hessen geodata has been fully open since Feb 2022, with no conditions and no attribution required.
- **OpenStreetMap:** use for roads, landuse, trees, fields and the Rosbach stream.
- **Street-level reference:** Google Street View (refreshed 2023) and Apple Look Around. Use them as visual reference only; do not scrape them as textures.

### Landmarks worth hand-detailing
- Saalkirche (built 1753, on the site of a medieval church)
- The mill on the eastern edge of the village by the Rosbach
- Sportplatz an der Römerhalle (Gartenstraße), next to the Römerhalle and the primary school

### Live buses — RMV
- Line **FB-40** serves the stops Ober-Wöllstadt Hanauer Straße, Rathaus and Gießener Straße. It runs between Nieder-Wöllstadt Bahnhof, Friedberg and Assenheim.
- RMV Open Data offers a free API key, a station list download and the HAFAS API (departures endpoint): https://www.rmv.de/s/en/rmv-open-data and https://www.rmv.de/hapi/
- Timetable PDF: https://www.rmv.de/c/fileadmin/import/timetable/VGO_FB-40_ab_2025-12-14_Bau.pdf
- Checked 2026-12-13:
  - **Transitous** (MOTIS, https://api.transitous.org/api/v1/) needs no key and sends `Access-Control-Allow-Origin: *`, so the viewer can fetch it directly.
    - Stop IDs: Hanauer Straße `de-DELFI_de:06440:26052:1:1`, Rathaus `…:26053:1:1`, Gießener Straße `…:26054:1:1`.
    - Endpoint: `stoptimes?stopId=…&n=…`.
    - The village stops are served by **FB-70 and FB-71** as well as FB-40. Most buses are FB-71.
    - These buses have no realtime data (`realTime: false`), so it's the timetable only.
  - **db-vendo-client** (DB Navigator / bahn.de) returned `OPS_BLOCKED`/403 from here for all keyless profiles.

### Football
- Pitch: Sportplatz an der Römerhalle, Gartenstraße. Artificial turf, floodlit, capacity about 1,500.
- Team: SG Ober-Wöllstadt/Beienheim II (TSG 1896 Ober-Wöllstadt + SKV Beienheim II, since 2025), Kreisliga A Friedberg.
- Fixtures: fussball.de has no public API, so they will need scraping. hessenschau.de has cleaner pages for some leagues.
- Overlay ideas:
  - Floodlights turn on during home games.
  - A split-flap "next match" sign at the pitch.

## Pipeline
- `pipeline/fetch_hvbg.sh [lod2 dgm1 dom1 dop20]` downloads the HVBG data for Gemeinde Wöllstadt into `data/raw/<product>/`. HVBG ships per-Gemeinde ZIPs, so there's no need for the district packages. The download URLs rotate, so the script resolves them through the Downloadcenter JSON API at `https://gds.hessen.de/INTERSHOP/rest/WFS/HLBG-Geodaten-Site/-/downloadcenter?path=...`.
- `uv run pipeline/fetch_osm.py` saves an Overpass extract (`common.OSM_BBOX`) to `data/raw/osm/ow.json`.
- `cd pipeline && uv run build.py` (0.5 m voxels, 1.6 km square, n = 3200, about 6–7 s and 1.9 GB RAM) writes `data/build/ow_0.5m.{bin.gz,json}` (3.1 MB gz) and a self-contained `web/preview_ow_0.5m.html` (about 4.9 MB: the viewer bundle with three.js, plus the data; works offline from `file://`). It needs Node/npm for the viewer bundle (see Viewer below). `--res 1` still works. `--res` must be a whole number of metres dividing 1000, or 1/k. Every physical size in the pipeline is in metres; `Grid.cells(m)` converts to whole cells.
- `uv run preview.py --at lat,lon --zoom 6` writes the same preview with a preset camera, for screenshots.
- **The output format** (layers, flags, meta keys, models, footprints, `geo`, `meta.version`) is specified in `docs/data-contract.md`. Update it, and `FORMAT_VERSION` in `build.py` if the change breaks old viewers, whenever the output changes.

### Modules (`pipeline/`)
- `build.py`: `main()` runs the stages in order (`load_sources`, `quantise`, `paint_ground`, `style_buildings`, `add_ridge_caps`, `place_models`, `add_vegetation`, `add_hedges`, `add_overhangs`, `house_tiles`, `place_props`, `place_labels`, then `landmarks.export` and `export`). `--no-tiles` skips the house tiles and gives byte-identical output to builds before them. The layers live in the `Layers` dataclass, and `LAYERS` is its field order. Also has `write_preview`.
- `common.py`: the grid (`Grid`, `cells`), the palette, raster loading, shared geometry (`points_in_polygon`, `min_area_rect`), and the shared constants (`CENTER`, `CROP_M`, `OSM_BBOX`, `CHURCH_LATLON`, `CHURCH_FUNCTIONS`).
- `buildings.py`: LoD2 CityGML parsing and roof rasterisation. `osm.py`: OSM ground, raised features, labels and props input.
- `church.py`: the St. Stephanus voxel model. `uv run python church.py [--res 1]` builds only the church and prints its size.
- `landmarks.py`: `meta.landmarks` from `data/landmarks.json`. `fetch_wiki.py` refreshes that file (see below).
- Fetchers: `fetch_hvbg.sh`, `fetch_osm.py`, `fetch_wiki.py`. `preview.py`: camera-preset previews.

### How the grid is built
- The grid is 2.5D columns with two solid segments per cell: ground/building `[0, max(terr, top))` and an optional floating segment `[cb, ct)` (tree canopy or eave overhang). Layers are stored planar in `build.LAYERS`, and each colour is an index into one shared palette (`common.make_palette`). Details are in `docs/data-contract.md`.
- **Terrain** comes from DGM1. **Trees** come from DOM1−DGM1 (nDSM) where it's green in DOP20 and away from buildings (`add_vegetation`).
  - **Bushes** (up to 4 m) are solid columns shaped as rounded mounds (`shape_bushes`: a dome over the distance to the bush's edge, capped by the nearby nDSM, small bushes no taller than about wide). The 2–4 m fringe the nDSM smoothing leaves around every tree is dropped.
  - **Trunks** (`tree_trunks`): nDSM maxima over 5 m, the highest cell of any canopy without one, and in big flat woods extra trunks on a jittered 5 m lattice, so woods become many crowns.
  - **Gaps** (`gap_trunks`, `filler_canopy`): where no crown covers the nDSM canopy (holes at least 2 m across, not in orchards, on streets or near buildings), one round of gap trunks about 3.5 m apart at the holes' centres (spruce if the nearest original trunk is a spruce, else default). Canopy still uncovered in dense woods (85% of a 6 m window is canopy) gets a trunkless filler slab in `leaf<k>_d2`, its top at 60–70% of the local nDSM. Uncovered canopy went from 10.4% to 3.5%. The log line reports `trunks`, `gap` and `filler`.
  - **Crowns** (`shape_trees`): one procedural crown per trunk, by species (`tree_species`, unchanged): default = a rounded cloud (`crown_cloud`: a dome 0.8 R high over the widest ring, then a flat underside 0.45 R lower that rounds up steeply over the outer quarter, because a long taper read as stripes; at most 70% of the height deep), apple = an ellipsoid crown at most 5.5 m high (`APPLE_TOP_M`) on a 1.75 m trunk (`APPLE_TRUNK_M`), R 1.5–3.5 m, with red fruit props, spruce = stacked diamonds (conifer/mixed woods, cemetery, belt edges, `leaf_type`/`genus`), birch = small lifted crown on a banded white trunk (about 15% by hash). Height = the nDSM at the trunk; radius = the canopy the trunk owns (equivalent circle × 1.25, at least the farthest owned cell), clamped per species (`CROWN_R`; default R ≤ 0.55 × height, so short wide trees don't become mushrooms and the excess canopy goes to gap trunks). Spruce tips rise to 1.5 m over the tallest neighbouring crown, at most 2 m above the nDSM (`spruce_rise`). Canopy a narrow species crown leaves free goes to the nearest default tree.
  - **Union:** per cell the crown with the higher top wins, with its own bottom and colour (taking the lowest bottom of all crowns hung curtains). Clipped to the nDSM canopy grown by 1 m (not onto buildings + 1 m, models, water, streets or bushes).
  - **Details:** default crowns get 2–4 one-voxel side knobs one ring out at the widest height, ±1 voxel jitter on about 16% of dome cells, a top band four shade steps lighter and a top-centre cap (inner 45% of the radius) six steps lighter (`leaf<k>_l3` … `_l8`, 4% steps), so it reads at zoom 16–22; apples and birches use `apple_leaf_top` / `birch_leaf_top`. Default trees take the DOP leaf class at the trunk in one of five shades (±8%). `spruce` is a darker, cooler green (42, 80, 60), so spruces stand out in woods.
  - **Apples** whose disc is more than half under taller neighbours' discs become default trees; fruit goes on the apple's own visible rim and top cells after the union.
- **Roof colour** is the sunlit half of the DOP20 pixels, classified by redness and brightness (`build.roof_color`). Plain nearest-RGB matching fails because the DOP is hazy. Solar panels are detected per cell.
- **Walls:** colour comes from the OSM building type, the LoD2 function code and location. Facade windows, doors, the base course and half-timbering (Fachwerk, with braces at 0.5 m) are drawn in the viewer from per-cell flags.
  - **Shutters** (flag bits 5–6 = one of three colours per house) beside every window on about 35% of non-Fachwerk houses (`SHUTTER_SHARE`; on all of them, streets turned into stripes), **flower boxes** (bit 128) under about 60% of the door wall's ground-floor windows, and a step in front of each door. The coarse LOD levels keep only the window bit.
  - **Flat faces:** at full detail, houses askew to the grid are drawn from their house tiles, so their walls really are flat (see Meshing below). For the rest, and at the coarse levels, the `wdir` layer stores each building's wall angle (`min_area_rect` of the LoD2 footprint). `mesher.js` passes it as `wnrm` (the w of the Int16x4 position) and `material.js` lights every wall face with the building's nearest real wall direction, so a rotated facade shades as one plane and only the silhouette stays stepped. Windows are laid out along the rotated wall, with no shutters or flower boxes (one-voxel shutters on the staircase read as noise). The church model doesn't use this and keeps its stripes.
  - The `flags` bits and door directions are in `docs/data-contract.md`; they're duplicated by hand in `web/src/render/mesh-core.js`.
  - Each residential house gets a 1 m door on the outer wall nearest a road.
- **House tiles** (`house_tiles`, contract in `docs/data-contract.md`): every LoD2 building more than 4° off the grid (95% of building cells) also gets a small voxel grid turned to its wall angle, shared by touching buildings within 3°, with the same column layers (LoD2 heights, the world's colours and flags, the door moved to a straight wall, ridge caps, overhangs). Stored in `meta.tiles` / `meta.tile_data`; the world cells they replace are marked in the `tile_lo`/`tile_hi` layers. The world grid keeps the stepped houses. `Grid` has `rot`/`nj`, `to_local` and `cs` for this; `buildings.rasterize(grid, only=...)` works on a tile.
- **Roof detail:** darker `roof_*_ridge` caps along ridges. Pitched roofs also get 0.5 m eave and gable overhangs, stored as 1-voxel floating slabs in the `cb/ct/cc` layers, the same layers tree canopies use. Dormers are not done yet: the column format can't give them a wall face.
- **Models** (`meta.models`, format in `docs/data-contract.md`): dense voxel volumes for hand-detailed landmarks. The build clears the column buildings under a model's replace mask. So far there is one, **St. Stephanus** (`pipeline/church.py`):
  - It covers six LoD2 parts: nave/choir/apse, tower, stair block, porch, south wing and north sacristy.
  - It's built procedurally from the footprints and heights, with the details taken from the user's photos: tower pilasters and frieze bands, four gables with clocks on N/S, a slender spire, arched windows, the apse niche, and the seven-window south wing.
  - The church sits about 27° off the grid. Its walls are a 2:1 voxel staircase, which shows faint vertical stripes.
- Half-timbering is a **stylised guess**: 50% of pitched houses in the old core (`OLD_CORE_STREETS` plus a 150 m disc around the church), and every house with OSM `start_date` before 1900. Swap in real data (Denkmal list / DenkXweb) later.
- **Ground** comes from OSM: roads with widths and centre lines, sidewalks inside the village, fields coloured from DOP with stripes along each field's long axis, water carved one voxel deep, pitches with markings, hedges, cemetery headstones. OSM fences and hedges first; otherwise a Jägerzaun (alternating 1/2 high) along front-garden edges facing a street, and hedges along pavements. About one in three back gardens over 4×3 m gets a vegetable bed, and about 2% of open lawn cells are flowers. Unmapped ground (gardens, yards) is classified from DOP.
- **Props** (sparse voxels) are OSM street lamps, pitch floodlights (from `lit=yes`), chimneys (one per pitched house at least 3 m wide, a third of the way along the ridge, 1 m above it) and apple fruit. Floodlight positions are exported in `meta.floodlights` for the match-day overlay. Bus stops get only a label from the build; the viewer builds the stops themselves.
- **Ways** (`meta.ways`, format in `docs/data-contract.md`): the OSM road and footway graphs for the ambient traffic, in grid cells, simplified to 0.35 m (about 21 KB). `roads` edges carry class, speed limit, oneway and width; `walks` edges a sidewalk offset.
- **Labels:** street names lie flat on the roads. They use the Monocraft pixel font (OFL 1.1; a ~3 KB Latin subset in `web/fonts/` with its licence), which the Vite build inlines as a base64 `@font-face` (`web/src/styles.css`). Each font pixel is one texel and 0.5 m on the ground; a shader keeps the texel edges crisp. A label flips 180° instantly when its text would point more than 100° away from left-to-right on screen. Street labels have a day and a night texture, swapped when the lighting crosses into night.
- **POI labels** (`web/src/labels.js` + `labels.css`) are a flat DOM overlay, not 3D. Each one is a 2px-bordered box with a category tile (`web/assets/pixel/icons/category-tiles/`) and the name. A pixel pointer sits underneath, and its tip is on the place.
  - **Data:** each label carries `cat` and `tier` from the pipeline (`osm.py`). Tier 0 is the village name (Wappen tile), tier 2 a normal place, tier 3 minor (small shops, landmark pins).
  - **Theme:** light by day, dark at night. They only show when zoomed in (`L` toggles them).
  - **Layout:** recomputed on view, `"hud"`, resize, settings and night changes, never per frame. Visible `[data-hud]` rects plus 8px are no-go zones. A colliding label flips to the side; if it still collides it's hidden, tier 3 first, then by priority.
  - Landmark labels and pins open the popover on click.
- **Matchday:** `data/fixtures.json` was transcribed by hand from fussball.de (it's checked in; replace it with a scraper later). The build embeds it plus the home pitch geometry in the meta.
  - A 30 m split-flap board behind the north-west goal (towards Gartenstraße, facing the default camera) shows the next home game, plus an away game if one comes first.
  - The floodlights (glowing heads, halos and spotlights) come on from 45 min before kickoff to 2h15 after a home game. Settings → Floodlights (or `F`) cycles auto / on / off.
  - **Clock:** one village clock (`createClock` in `web/src/core/clock.js`) drives floodlights, the board, buses, day/night lighting and the UI. It's live or custom; a custom time keeps running at 1×, 25× or 50×. Set it from the clock chip (top-left, `T`). Initial custom time: `#…&t=2027-03-14T15:30` in the hash, then `?now=…`, then `view.now` (`preview.py --now`). Times without an offset are Europe/Berlin wall time.
- **Buses** (`web/src/features/buses/`): Transitous timetable, no realtime.
  - **Requests are cached** (`buses/cache.js`, memory + localStorage under `ow-bus:`, about 50 KB): stoptimes for 30 min, trip shapes (trimmed to what `buildRoute` reads) for 24 h. Stoptimes are polled every 10 min, with the window start rounded down to 10 min so requests repeat. A reload or a jump back to a time already seen makes no requests. A failed fetch falls back to the last stored answer and shows as offline.
  - Buses drive along the trip shapes (`trip` endpoint, polyline precision 7), placed by the timetable with a dwell at stops and an accelerate/brake profile.
  - They drive 1.6 m right of the shape line and keep a 14 m queue gap.
  - Each line has its own roof and skirt colour: FB-71 red, FB-70 blue, FB-40 green.
  - **Sides:** Transitous returns both platforms for a stop; `place.stopId` `:1:1` goes north (Friedberg / Bad Nauheim, east side of the road) and `:2:2` south (Kaichen / Bönstadt, west side). In `STOPS` the stop's own lat/lon is the `:1:1` platform and `p2` the `:2:2` one. The direction text per side is built from the departures' headsigns.
  - Each stop gets a departure board showing the next 3 departures of the platform it stands nearest to, with a "Richtung …" line: a 2.4 m display, enlarged up to 5× when zoomed out, depth-tested so houses in front hide it (it used to draw on top and showed through whole streets from low angles), facing the start view's azimuth (`BOARD_AZ` = `view.js` `HOME.az`).
    - **Placement** (`boardSpot`): tries 16 spots along the pavement, 4.5–12 m either side of both platforms. It takes the one with the fewest buildings at its foot and right behind the panel as seen from the start view, and not in front of a 3D stop or the stop's label.
    - A stop can override this by hand with `boardAt: { pad, along }` in `STOPS` (metres along the road from platform `pad`, + = north). Gießener Straße uses it.
    - The POI label layout keeps labels off the panels (`labels.addObstacles`), so a stop label may hide at mid zoom.
    - Clicking a board opens its stop's popover.
  - **Bus pills** ("FB-71 → …" above a bus) draw on top. They hide while a house, tree or the church covers their anchor, using the landmarks' grid ray caster (`createPicker`).
  - `meta.geo` is an affine lon/lat → cell fit, accurate to about 6 cm.
  - **Stops** (`stops.js`): each of the six platforms (both directions of Hanauer Straße, Rathaus, Gießener Straße) gets a 3D RMV stop: a stele (blue pole, green roundel with a yellow H, timetable panel), a glass shelter and a raised kerb, oriented to the road. Positions are the OSM platform nodes in `STOPS` (`buses/index.js`); Transitous's coordinates are 40–60 m off at Rathaus and Hanauer Straße.
  - **Stop popover** (`stop-popover.js` + `stops.css`): a click on the stop's label or on the stele/shelter opens the next 5 departures of one side (the clicked platform, the board's side, or for a label the platform nearest it), with "Richtung …" in the header and a keycap to switch to the other side, in a pixel RMV style: a green header, an amber LED strip for the next bus, line badges, "in N min" under 15 min, and a Transitous / no-realtime footer. On mobile it's a bottom sheet. It shares the popover shell with the landmark popover (`landmarks/popover.js`), which places it clear of `[data-hud]` boxes. Only trusted pointer events open it (`e.isTrusted`), so a synthetic click from test tooling does nothing; use `owViewer.buses.openStop(name, side?)` (0/1 or "north"/"south") or focus the label and press Enter.
- **Traffic** (`web/src/features/traffic/`: `index`, `graph`, `models`, `density`): InstancedMesh voxel cars on `meta.ways.roads` (drive on the right, keep a gap, slow at junctions, lights at night) and 0.25 m pedestrians on `walks`.
  - **Junctions** (3+ edges): cars claim the junction about 12 m out. The higher road class goes first, then rechts vor links, then arrival order; the others stop 4 m short. Anyone waiting over 6 s, or a full standoff, lets the longest waiter go.
  - **Dead ends:** a U-turn arc on roads 5 m or wider, a three-point turn on narrower ones. Dead-end streets get ×0.12 routing weight.
  - **Pedestrians** sidestep oncoming walkers, follow or overtake slower ones, and spread along the kerb at bus stops. At dead ends they turn on the spot and stay on their sidewalk. In rain about 85% carry an umbrella. They step around parked cars (`traffic.setObstacles(props.parked)`, wired in `main.js`). `density.js` sets the counts from the village clock: hourly curves for weekday, Saturday and Sunday (peak 40 cars / 35 people), plus walkers to and from the pitch around home games. Live weather scales them (rain: people × 0.3, cars × 1.15; snow: people × 0.4, cars × 0.7), and fast clocks thin the traffic out instead of speeding it up. Population turns over out of sight.
  - Traffic redraws every frame while it's on screen (about 10 fps of work at the home view), and costs nothing when it's off screen or disabled. `?debug` exposes `window.owTraffic`; `stats()` includes `junctions`, `turning` and `pedMinM`.
  - Settings → **Verkehr / Traffic** toggles buses, cars and people together. The stored key is still `buses`.
- **Street props** (`web/src/features/props/`), built in the viewer, no pipeline data:
  - **Parked cars** (about 140): the moving-car model in the handoff colours, on residential / living-street / unclassified roads only, about one per three houses (doors from the flags layer), half on the kerb outside the moving lane. They're kept clear of junctions, dead ends, bus stops, doors, footpath joins (7 m) and each other.
  - **Benches** by each 3D bus stop, the church and civic labels; **post boxes** at the Bürgerbüro and the nearest shop.
  - Deterministic (position hashes), one merged mesh per type, shown from 3 px per voxel and hidden below 2.5 px. Always on, independent of the Verkehr setting. `?debug` exposes `window.owProps`.
- **Viewer UI** (`web/src/ui/`, markup in `web/index.html`, CSS in `web/src/styles.css` + design tokens in `web/src/tokens.css`) is the designer's pixel "Keycaps" HUD.
  - **Design spec:** `web/assets/pixel/IMPLEMENTATION_PROMPT.md`, with the assets beside it. Every slab extrudes straight down only: `box-shadow: 0 Npx 0 -2px <side>, 0 Npx 0 0 #2f3447` with a 2px border, never a positive spread.
  - **Fonts:** Pixelify Sans (all UI text) and Jersey 10 (big numbers and key legends), self-hosted OFL woff2 files in `web/fonts/`. Never load them from Google, which is a GDPR problem in Germany.
  - **Icons:** `ui/icons.js`. Pixel art at whole-number scales only.
  - **Mobile** (under 600px wide): a bottom row with search and Settings; the Dorfuhr, Settings, Share and Help open as bottom sheets.
  - **HUD contract with the labels:** every HUD box has `data-hud`, and layout changes emit `"hud"`.
  - **Sounds:** the `button-sounds` package (MIT, `hi75-*`) through `ui/sound.js` with `setPath("/sounds/")`. The files live in `web/public/sounds/`, so sounds only play over HTTP, not from `file://`. Mute is in settings.
    - `button-sounds` loads `howler` with a dynamic `import()`. Pre-bundled, Vite gave that CommonJS module only a default export, the library failed silently and dev had no sound. `vite.config.js` therefore excludes `button-sounds` from `optimizeDeps` and includes only `howler`.
  - **Favicon:** the Wappen.
  - **What's where:** clock slab with the Dorfuhr panel, matchday slab and bus slab (top-left); minimap (top-right, `M`, click/drag to move); place search (bottom-left, `/`); Share, Settings, Help and Reset buttons (bottom-right, `?` = help, `R` = reset). Settings persist in localStorage (`ow-viewer-settings`). The URL hash `#v=cx,cy,zoom,az,el` (grid cells, degrees; plus `&t=` on a custom clock) restores the view and updates as you move. Without a hash the start view is `HOME` in `view.js` (`#v=1841,1565,2.03,-6,40` framed for a 1838×1239 window). Narrower screens zoom out to keep its width, but never below `minZoom` 1.8, where the crop's edge would show.
  - **Camera** (`view.js`): panning moves along the ground (`screenSpacePanning = false`, vertical drags scaled so the ground stays under the cursor). At the start of every gesture, in `setView` and after a flight, `anchor()` moves the orbit target onto the first surface on the screen-centre ray (grid ray caster) and shifts the camera by the same offset, so rotation and tilt pivot on whatever is at the screen centre, like Google Earth. `getView()` and the hash report where that ray meets the terrain. `view.js` overrides `controls._panUp` and `controls.update`, so it depends on three staying at 0.170.0.
- **Language (DE/EN):** the `DE | EN` button at the end of the bottom-right row switches the UI live (no reload). The choice persists in localStorage (`ow-viewer-lang`); the first visit follows `navigator.language` (`de*` → German, else English). `<html lang>` follows it.
  - **All UI strings live in `web/src/ui/i18n.js`**: one table `I18N = { de: {...}, en: {...} }`, grouped by panel (`clock.*`, `bus.*`, `help.*`, `lm.*`, Open-Meteo codes as `weather.<code>`, ...). Exports: `t(key, vars)` (`{name}` placeholders, `{one, other}` plurals by `vars.n`), `tOr(key, fallback)`, `lang()`, `setLang()` (emits `"lang"`), `i18nApply(root)`, and the Intl helpers `fmtDay` ("Mo 14. Dez" / "Mon 14 Dec") and `fmtNum`, in Europe/Berlin (`fmtHM` is in `core/clock.js`). The exception: the loading and load-error messages are in the boot script in `web/index.html`, because they must work when the module never runs.
  - **Adding a string:** add the key to both `de` and `en`, then use `t("group.key")` in JS, or `data-i18n="group.key"` (text), `data-i18n-title`, `data-i18n-aria` (aria-label) or `data-i18n-ph` (placeholder) in `web/index.html`. Markup is filled by `i18nApply`; anything rendered from JS must re-render on the `"lang"` event. Missing in `en` falls back to German; missing in both shows the key.
  - Not translated: proper names, line numbers, OSM names, the flap board and stop boards, and the landmark texts and facts (German Wikipedia; in English the popover's chrome is translated and a "Text in German" note is shown).
  - **Credits** (Help → Data) are `meta.attribution` (German, from the build; `credits.terms` translates its words for English) plus the Transitous, Open-Meteo, fussball.de and Wikipedia/Wikidata/Commons lines from the table.
- **Day/night:** sun position for 50.30 N computed from the clock. It drives the sun/moon light, sky, lamp halos, lit windows (glow class in the colour alpha byte) and night labels. The shadow camera is fitted to the on-screen ground each frame. Live weather (Open-Meteo, live clock only) dims the light for clouds and adds rain/snow (`precip.js`: slanted streaks or square flakes plus a screen veil, density scaled by screen area). `N` = always day.
  - **Colour grade** (`lighting.js` + `material.js`, the handoff's values treated as sRGB multipliers): dusk tops × (1.0, 0.90, 0.82), sides × (0.82, 0.76, 0.86); night tops × (0.40, 0.45, 0.62), sides × (0.34, 0.38, 0.55). Sun +6° to −2° blends into the graded look, dusk to night between −4.5° and −8.5°. Lit windows (#f6ce78) and lamp heads skip the grade; glow class 1 keeps the old additive glow because buses use it.
  - **Lit windows by hour:** about 6% at 3–5 am, 28% at 6, 45% at 7:30, 15% by day, 75% from 17:30 to 21:30, 60% at 23, capped at 35% during dusk. A position hash plus an hourly shift keeps the same windows lit while panning.
  - **Lamp pools** (`lamps.js`): one merged mesh of per-cell quads, radius 2.4 m, #f6d68c, on the column tops; about 35% at dusk, full at night, hidden by day.
  - The clock chip's tooltip and a line under the Dorfuhr's Wetter row show the full weather text, which the chip itself cuts off.
  - **Weather override** (session only, any clock): the Dorfuhr's Wetter row (Auto / Klar / Regen / Schnee), `?weather=rain|snow|fog|clear&amount=0..1`, or `owViewer.setWeather(kind, amount)` (`"auto"` or null for live).

## Viewer (`web/`)
- **Commands** (repo root; Node 26; the repo uses **pnpm**, so run `pnpm install` once; the `npm run` forms below work too):
  - `npm run dev`: Vite dev server on `web/index.html`. It fetches `data/build/<name>.json` and `.bin.gz` from disk (`?build=ow_1m` picks another build; default `ow_0.5m`), so run the pipeline once first. CSS hot-reloads; a JS change reloads the page.
  - `npm run build`: bundles everything (three.js 0.170.0, CSS, fonts, pixel assets) into one file, `web/dist/index.html` (about 790 KB, gitignored; the sounds are not inlined).
- **How the preview is produced:** `write_preview` (`pipeline/build.py`, also used by `preview.py`) takes `web/dist/index.html` and replaces its `<!--__BUILD_DATA__-->` comment with three `<script>` tags: `#meta` (JSON), `#view` (camera preset or null) and `#data` (the base64 `.bin.gz`). If the bundle is missing or older than any file in `web/index.html`, `web/src/`, `web/fonts/`, `package*.json` or `vite.config.js`, it runs `npm run build` first. It fails with "run `npm install && npm run build`" if npm or `node_modules/` is missing. The dev page has no data tags, so `core/data.js` fetches instead.
- **Layout** (`web/src/`, ES modules with explicit imports; no globals):
  - `main.js`: the bootstrap. Load, mesh, set up the features and UI, then the render-on-demand loop.
  - `core/`: `grid.js` (`N`, `RES`, `U`, `vox()`, grid↔world `wx/wz/gridI/gridJ/toWorld`, `heightAt`), `data.js` (inlined or fetched build, gunzip, contract check against `meta.version`), `clock.js` (village time, `createClock`), `events.js` (the bus), `frame.js` (`invalidate`, `onFrame`, `onResize`, `every`, the `life` AbortController), `util.js`.
  - `splash.js`: the reveal at the end of the load (see Splash below).
  - `render/`: `mesher.js` (worker pool, LOD switching, props, models), `mesh-core.js` (the chunk mesher shared by the workers and the fallback; flags bits and face codes), `mesh-worker.js`, `material.js` (the voxel shader), `lighting.js` (sun/moon, shadow fit), `sprites.js` (pill labels, glow texture).
  - `labels.js` (street and POI labels, declutter), `view.js` (camera, controls, home view, flights).
  - `features/`: `weather.js`, `precip.js`, `lamps.js`, `matchday.js` + `flapboard.js`, `buses/` (`index`, `route`, `model`, `board`, `stops`, `stop-popover`), `traffic/`, `props/` (`index`, `place`, `models`: zoom-gated parked cars, benches and post boxes), `landmarks/` (`index`, `pick`, `popover`).
  - `ui/`: `index.js` (wiring, help, language button, shortcuts), `icons.js`, `sound.js`, `clock.js`, `search.js`, `minimap.js`, `share.js`, `settings.js` (store + panel), `popovers.js`, `keys.js` (the one key map; Escape handlers by priority), `dom.js`, `i18n.js`.
- **Communication:** modules get a small context (`meta`, `L`, `scene`, `renderer`, `nav`, `clock`, `lighting`, `settings`, ...) and talk through `core/events.js`: `"view"`, `"clock"` (`"jump"`/`"speed"`), `"settings"`, `"night"` (lighting crossed night > 0.5), `"lang"` and `"weather"`. Anything that changes the scene outside the loop calls `invalidate()`; per-frame work goes in `onFrame`.
- **Meshing:** chunks are meshed in a pool of module workers (`?worker&inline`, so the single-file build keeps working): min(6, cores − 1) workers, each sent only its band of chunk rows plus a halo. If workers fail it meshes on the main thread. First frame is about 0.45 s.
  - **LOD:** every chunk has three levels: full, 2×2 and 4×4. A coarse cell's height is the rounded (half to even) mean of its block's building tops, or ground heights for ground blocks, so roofs don't jump at the switch. The level is picked by screen pixels per 0.5 m cell (full above 1.5 px, 2×2 down to 0.75 px, then 4×4), with ±20% hysteresis. The shadow pass uses the next coarser level below 3 px/cell (`lighting.shadowCasters`; face code 6 in `material.js`). The default view draws about 1.25M triangles, down from 6.6M.
  - **House tiles** (`meta.tiles`, the rotated per-house grids from the pipeline; format in `docs/data-contract.md`): at level 0 only.
    - `core/data.js` unzips `meta.tile_data` into `meta.tileBytes` (dropped once everything is meshed). Each worker gets the tiles whose centre lies in its chunk rows.
    - The level-0 world chunk leaves the marked houses out (`mesh-core.js` `untile`): their cells become open ground at `terr`, coloured from the nearest open ground, and the world's one-voxel eave overhangs next to them go. The neighbours' walls see open cells.
    - `tileMesher` runs `makeMesher` in tile mode on each tile: buildings only, walls down to one voxel below the tile `terr`, every facade detail kept. `TileBuilder` turns the quads into place: Float32x4 positions with `wnrm` = each side face's real direction, so walls light as flat planes; tops and bottoms get 0. An Int16 `lpos` holds the tile-local corner for the shader's voxel shading and edge lines (`voxelMaterial({ local: true })`, which shares the main material's uniforms). The lit-window hash is seeded from `lpos` too.
    - All tiles of a chunk are one child mesh of its level-0 mesh, so they show, hide and cast shadows with it: at most one extra draw call per chunk. Levels 1 and 2 and the coarser shadow casters keep the stepped world houses.
    - Traffic, props, labels, picking and the bus-pill occlusion still read the world grid. Their houses are within about half a cell of the tiles.
    - On level 0 everywhere (`?lod=0`, default view) tiles cut triangles by 16% and level-0 quads from 4.0M to 3.4M (straight walls merge better). They add about 55 draw calls, and meshing all of level 0 takes about +24%.
  - Debug: `?lod=0` (full detail only), `?lod=1` / `?lod=2` (pin a coarse level), `?workers=0` (main thread), `?tiles=0` (stepped world houses at level 0 too, for comparison). `performance` marks `ow:data`, `ow:mesh`, `ow:first-frame` and `ow:scene`.
- **Splash and load watchdog:** a classic inline script plus inline CSS in `web/index.html` shows the splash before any module runs: a stepped pixel sky with pixel clouds, the Wappen, "Ober-Wöllstadt wird geladen" / "Loading Ober-Wöllstadt" and a progress bar.
  - `main.js` sends `ow:progress` (`{p, stage: data|mesh|scene}`). Once the first frame is up, `revealSplash(nav, view)` (`splash.js`) sends `ow:ready` (`{mode}`): `reduce` (`prefers-reduced-motion`) is a plain 250 ms fade. The other two:
    - **`dive`:**
      - 250 ms anticipation: the banks swell and the Wappen and box pop away.
      - Four cloud layers part with staggered parallax while scaling up (gone by about 2.2 s), with a stepped pale flash and the sky fading.
      - The camera flies from zoom × 0.45, az − 75°, el 85 to the home view over 2.8 s (sine ease-out; `flyTo(p, ms, ease)`).
      - The splash is removed at 2.4 s.
    - **`fast`** (a `#v=` link): a shortened version with no dive, removed at 1.25 s.
  - Uncaught errors and rejections during load become a message in the splash; it gives up after 20 s if the module never started. The module marks `#loading` with `data-started`.
  - A reload takes the `fast` path, because Share keeps `#v=` in the URL.
- **Debug handle:** `?debug` exposes `window.owViewer` (`frames`, `invalidate`, `renderer`, `cam`, `controls`, `setView`/`getView`/`flyTo`, `clock`, `lighting`, `settings`, `applySettings` (not persisted), `capture`, `zoomFor`, `onFrame`, `dispose`, ...). Screenshot and test tooling should add `?debug`.

### Local OSM corrections
- `osm.EXCLUDE` lists OSM elements that are wrong locally; they're dropped on load. Currently it holds way 1285798999, a bogus "Fritz-Erler-Schule" on Rosbacher Weg 32. The real school is way 1063580995, Gartenstraße 19, next to the Römerhalle. Worth fixing upstream in OSM too.

### Landmarks found in the data
- St. Stephanus church (the 1753 Saalkirche): about 50.2988 N, 8.7507 E. Churches are found via ALKIS function codes 3040–3043.
- Sportplatz, OSM way 26301685, artificial turf, `lit=yes`: 50.2973 N, 8.7550 E. The Römerhalle is right beside it.
- Mills in OSM: Brunnenmühle (50.3025 N, 8.7298 E) and Hofgut Seemühle (50.2848 N, 8.7266 E). Both are on the **west/south-west** side, not the east edge as noted above. Verify which mill is meant.
  - Both mills are about 1.6 km west of the centre, so **outside the 1.6 km crop**; neither has a Wikipedia article.

### Clickable landmarks (`data/landmarks.json`, `web/src/features/landmarks/`)
- **Data:** `uv run pipeline/fetch_wiki.py` (add `--survey` to list every candidate) refreshes `data/landmarks.json`, which is checked in so builds stay offline. Discovery: de.wikipedia geosearch (only St. Stephanus, Ober-Wöllstadt, Wöllstadt and Bodenhausen within 1.5 km), Wikidata `wikibase:around`, and the Ober-Wöllstadt rows of "Liste der Kulturdenkmäler in Wöllstadt". `SPEC` in the script picks 11 landmarks inside the crop: St. Stephanus, the village, the Rosbach/Gänsbach, Kapelle Feuerbach, Gießener Str. 2, Hanauer Str. 6, the Pietà, two Wegekreuze, the Vertriebenendenkmal and the Gänsbachbrücke. No Wikipedia articles exist for the Römerhalle, the school or the mills.
- **Texts** are German, copied verbatim: whole sentences picked by index per article section, facts from Wikidata or a list row, or checked against the article text. A spec that no longer matches its source fails the script. Hand overrides go in an entry's `curated` object (with a `note`); they survive refreshes and win in the build. Only `kapelle_feuerbach.title` is curated (name from OSM).
- **Licences:** Wikipedia text CC BY-SA 4.0 (the popover credits and links the article), Wikidata CC0, Commons photos under their own licence (artist, licence and file page stored per image). DenkXweb texts are not openly licensed, so they are only linked.
- **Build:** `pipeline/landmarks.py` exports `meta.landmarks`: `{id, x, y, z, labels, fp, title, kind, summary, facts, image, article, wikidata, denkxweb, sources}`. `labels` holds indices into `meta.labels` that open the landmark. `fp` is the pick footprint (RLE format in `docs/data-contract.md`). It covers the LoD2 building at or near the point, or the church model's cells, plus one cell of open ground around it.
- **Viewer:** a click or tap unprojects into a ray that is marched cell by cell through the column grid (2D DDA over ground/building columns, floating segments and the models' column extents, about 0.01 ms); the hit cell is looked up in the footprints. Label sprites and the pins (for landmarks without a POI label) are the only things raycast. Hover shows a pointer cursor and a translucent shell over the footprint. A click is under 5 px of movement (12 px for touch) and 700 ms; drags never open or close the popover. The popover follows its landmark: above it, else beside it, else below. Esc, its close button or a click elsewhere closes it; `I` opens the landmark nearest the screen centre, and the search opens a landmark's popover.

## Licence
- The dataset metadata on Geoportal Hessen says HVBG data is **dl-de/by-2-0**, which requires attribution. That contradicts "no attribution" above. The viewer credits HVBG and OSM (ODbL) in the HUD.

## Next steps
- RMV HAFAS key (pending) for realtime delays on the buses; a fussball.de scraper for fixtures.
- A hosted web app: the dev page already fetches `data/build/*`; a deployable build would do the same instead of inlining (`core/data.js` handles both).
- Ideas from the user (2026-12-13), for later:
  - Traffic: cars can bunch briefly between junctions under 15 m apart, and some footpaths in OSM run on the carriageway.
  - Fog only darkens the sky.
- Left from round 5 (2026-12-14):
  - Moving cars occasionally brush parked cars (up to 14 cm at the corners on 5.5 m streets).
  - Walkers crossing the road sometimes pass through moving cars.
  - A stop popover opened for an off-screen stop sits at the top centre.
  - The direction text can name a town no listed bus goes to (it keeps the last known headsigns).
  - The church model still shows staircase stripes; spruces don't stand out inside dense woods.
