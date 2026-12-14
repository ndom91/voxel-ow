# Build output: the viewer data contract

`pipeline/build.py` writes two files per build into `data/build/`:

- `<name>.bin.gz`: the column layers
- `<name>.json`: the meta

`write_preview` inlines both into the self-contained viewer. This document is the
contract between the pipeline and the viewer. Some constants are written out on
both sides (flag bits, door directions, face order): in `pipeline/build.py` and
in `web/src/core/contract.js`. `pnpm test` checks that they agree, on a small build
`pipeline/contract_fixture.py` writes through the real export code.

**Version:** `meta.version` is `FORMAT_VERSION` in `pipeline/build.py`, currently `1`.
Bump it when a change here would break an existing viewer.

## Coordinates and units

- **Grid:** `n × n` cells of `res` metres, axis-aligned in UTM32 (EPSG:25832).
  - Column `i` grows east and row `j` grows north.
  - Cell `(i, j)` covers `[i, i+1) × [j, j+1)` in fractional cell coordinates.
  - Every layer is row-major: index `j * n + i`.
- **Heights:** whole voxels of `res` metres above a per-build base height
  (`zmin`, see "Dropped keys").
  - Every height in the layers, props, models, labels and floodlights uses this
    unit, and each fits in a byte (0..255).
- **Viewer world space:** `x = i - n/2`, `y = height`, `z = n/2 - j`.

## Layers (`<name>.bin.gz`)

The file is gzip of the layers concatenated in `meta.layers` order. Each layer is
`n * n` uint8 values. The order comes from the `Layers` dataclass in `build.py`:
`terr, top, eave, roof, wall, ground, flags, cb, ct, cc, wdir`, followed by
`tile_lo, tile_hi` when the build has house tiles (the default; not with
`--no-tiles`, see [House tiles](#house-tiles)). The file holds exactly
`meta.layers.length * n * n` bytes; the tiles' own layers are in the meta.

The viewer finds layers by name, so a layer added at the end doesn't break old
viewers. `wdir` was added in version 1 without a bump, and the viewer treats it
as optional (all zero when it's missing).

A cell has up to two solid segments:

- the ground/building column `[0, max(terr, top))`
- an optional floating segment `[cb, ct)`

| layer | kind | meaning |
|---|---|---|
| `terr` | height | Ground surface. Water is carved one voxel deep. |
| `top` | height | Top of the column standing on the cell (building, bush, hedge/wall or tree trunk). `0` = none. The viewer treats `top > terr` as "building". |
| `eave` | height | Walls below, roof above: voxels `z >= eave` take the roof colour (or a gable). For buildings it lies in `[terr, top]`. Bushes and hedges use `eave = terr`. **Trunk sentinel:** `eave = 255` on tree-trunk columns, so no voxel is ever "above the eave" and the whole trunk is drawn as wall (`wall = roof = trunk`). |
| `roof` | palette | Roof colour, also used for the column's top face. Pitched ridges use the darker `roof_*_ridge` variants, and solar panels use `roof_solar`. |
| `wall` | palette | Wall colour below the eave. |
| `ground` | palette | Ground colour: the top face of the terrain and its topmost side voxel. `0` = unassigned (the viewer falls back to `grass1`). |
| `flags` | bits | Facade details (see below). `0` = plain column, with no facade pattern. |
| `cb`, `ct` | height | Floating segment `[cb, ct)`. `ct = 0` = none. |
| `cc` | palette | Colour of the floating segment. |
| `wdir` | angle | Wall direction of the LoD2 building on the cell, for flat shading of rotated walls (see below). `0` = none. |
| `tile_lo`, `tile_hi` | index | House tile marker: `tile_lo + 256 * tile_hi` = tile index + 1 when the cell's building is drawn by that house tile, `0` = no tile. Only in builds with tiles. |

**Dual use of `cb`/`ct`/`cc`:** the floating segment holds one of two things.

- A **tree canopy:** leaf colour, many voxels deep. A trunk column (`top = cb`) is
  set only at canopy peaks.
- An **eave/verge overhang:** a one-voxel slab around pitched roofs, coloured
  with the building's base roof colour, on cells with no column of their own.

The viewer clips the segment to start above the column:
`max(cb, max(terr, top))`.

**Trees** live in the same layers. The build gives every trunk (nDSM peaks,
plus a jittered 5 m lattice in big flat woods, plus gap trunks on a 3.5 m
lattice where no crown covers the nDSM canopy) a species and a procedural crown
(`build.shape_trees`). The floating segment of a cell holds the crown with the
highest top there, with that crown's own bottom and colour:

- **default:** a rounded cloud (dome on top, flat underside with a rounded
  rim over the outer half for wide crowns, else the outer quarter), radius at
  most 0.55 × its height. Where the canopy clip cuts a crown short of its rim,
  the crown is rounded down towards the cut. The orthophoto leaf class at
  the trunk in one of five per-tree shades (`leaf<k>`, `leaf<k>_d2|_d1|_l1|_l2`;
  wide crowns never go darker than `leaf<k>` on the body),
  its top band four steps lighter and a small top-centre cap six steps lighter
  (`leaf<k>_l3` … `leaf<k>_l8`, 4 % steps). Side knobs are short (1–2 voxel)
  floating cells one ring out.
- **apple:** a round `apple_leaf` crown at most 5.5 m high on a 1.75 m
  `apple_trunk` trunk (top band `apple_leaf_top`). Red fruit voxels are in
  `props`, on the crown's visible rim and top.
- **spruce:** stacked diamonds (Manhattan distance) narrowing to a point,
  dark cool `spruce` on a short `spruce_trunk`, its top 1 m the lighter
  `spruce_top`. The tip rises to 1.5 m over the tallest neighbouring crown, at
  most 2 m above the nDSM (in dense woods 2.5 m and 3 m).
- **birch:** a small, lifted `birch_leaf` crown (top band `birch_leaf_top`). The
  trunk column's `wall` is `birch_trunk`, and the viewer bands it with
  `birch_band` every 3 voxels.

In dense woods, nDSM canopy that no crown reaches gets a low filler canopy
(`leaf<k>_d2`, its top at 60–70 % of the local nDSM) with no trunk.

Bushes are solid columns (`eave = terr`, leaf colours) shaped as rounded mounds.

Garden details are plain columns too:

- **Fences:** `fence`, alternating 1 and 2 voxels.
- **Hedges:** `hedge`, 1 m.
- **Vegetable beds:** `bed_plant` voxels on `bed_soil` ground rows.
- **Lawn flowers:** `flower0..2` ground cells.

### Wall direction (`wdir`)

`wdir` is the direction of the building's walls mod 90°: the long side of the
minimum-area rectangle around its LoD2 roof outline.

- **Encoding:** `1 + round(angle_deg * 2)` for angles in `(0°, 90°)`, so 0.5°
  steps. The angle runs from `+i` towards `+j`. `0` means the building is square
  to the grid, or the cell isn't a LoD2 building (it is also `0` under models).
- **Use:** the viewer gives every side face of such a building the lighting
  normal of the building wall it belongs to. Of the two wall normals within 90°
  of the face's own, it takes the one closer to the outline's local normal. A
  stepped facade then shades as one plane. In the vertices this is the
  position's 4th Int16 (`wnrm`): `0` = none, else `1 +` the normal's angle in
  1/4096 turns.
- **Window layout:** walls at least 8° off the grid also lay out their window
  bays along the wall's own direction.

### Flag bits

| bit | value | meaning |
|---|---|---|
| 0 | `1` | windows (storeys, windows, plinth) |
| 1 | `2` | half-timbering (Fachwerk) |
| 2 | `4` | door cell |
| 3–4 | `(flags >> 3) & 3` | door direction (only meaningful with bit 2) |
| 5–6 | `(flags >> 5) & 3` | shutter colour: `0` none, `k` = palette `shutter<k>` |
| 7 | `128` | flower boxes: the cell is on the house's street-facing (door) wall |

Bits 5–7 were added in version 1 without a bump. Old viewers mask the door
direction and ignore the higher bits.

- **Shutters:** a voxel each side of every storey window, flush with the wall.
  Every non-Fachwerk residential house gets them, in one colour per house.
- **Flower boxes:** the viewer puts a `flower_box` voxel one cell out from the
  wall, in front of the sill row, under 60% of the ground-floor windows on
  bit-7 cells. A hash of each window picks which ones.
- **Door step:** each door cell gets a `step` voxel in front of it, where the
  ground outside is level with the house or one voxel lower. This needs no
  flag.
- **Coarse LOD levels** keep only bit 0 of the flags.
- **Fachwerk** goes on old-core houses: a band along `OLD_CORE_STREETS` near
  the church, plus a disc of 150 m around it. Half of the pitched houses of at
  least 50 m² get it, and so does every house with an OSM `start_date` before
  1900. Their wall colour is `infill`.

**Door directions:** `0` east (+i), `1` west (−i), `2` north (+j), `3` south (−j).
This is `DIRS` in `build.py` and the face index in the viewer (`DI`/`DJ`).

A door is a run of cells along one wall, about 1 m wide. Each cell in the run
carries the same direction, and the door faces the open neighbour in that
direction.

## Meta (`<name>.json`)

| key | type | meaning |
|---|---|---|
| `version` | int | `FORMAT_VERSION` |
| `name` | str | Build name, e.g. `ow_0.5m` |
| `n`, `res` | int, float | Grid size in cells, and cell/voxel size in metres |
| `layers` | [str] | Layer order in the blob |
| `palette` | [[r, g, b]] | Palette colours, by index |
| `pal` | {name: index} | Palette names |
| `props` | [[i, j, z, c]] | Single voxels: lamp posts, bus-stop signs, floodlight masts, chimneys (one per pitched house at least 3 m wide, a third of the way along the ridge, 2 voxels above it; on the tile ridge for tiled houses), headstones, apples |
| `labels` | [label] | See [Labels](#labels) |
| `floodlights` | [[i, j, z]] | Floodlight head voxels (lower head voxel) at the lit pitch |
| `pitch` | object or null | Home pitch: `{x, y, L, W, angle, z}` |
| `fixtures` | object | `data/fixtures.json` verbatim |
| `models` | [model] | See [Models](#models) |
| `geo` | [a, b, c, d, e, f] | lon/lat → cell affine, see [geo](#geo) |
| `landmarks` | [landmark] | See [Landmarks](#landmarks) |
| `ways` | object | Road and footpath graphs for the ambient traffic, see [Ways](#ways) |
| `buildings` | int | LoD2 building count (shown in the stats) |
| `tiles` | [tile] | House tiles `{x, y, a, w, h}`, see [House tiles](#house-tiles). Absent with `--no-tiles`. |
| `tile_layers` | [str] | Layer order of each tile in `tile_data` |
| `tile_data` | str | base64 of the gzipped tile layers |
| `attribution` | str | Credits, `" · "`-separated, in German. The viewer's credits read it. |

`pitch` fields:

- `x`, `y`: centre, in fractional cells.
- `L`, `W`: long and short side, in cells.
- `angle`: direction of the long axis in radians, from +i towards +j.
- `z`: terrain voxel at the centre.

`fixtures` fields:

- `{team, source, home_venue, matches: [{id, kickoff, competition, home, away}]}`
- `kickoff` is ISO 8601 with a UTC offset.
- A match is a home game when `home == team`.

### Palette

- **Index 0** is `none`: empty, unassigned, nothing to draw.
- There are at most 255 entries, so every index fits a byte.
- **Indices are not stable between builds.** The viewer looks colours up by name
  through `pal`, e.g. `P.window` or `P.grass1`, never by number.
- The church model adds its own `church_*` colours while building.

### Labels

Each label has `text`, `x`, `y` (fractional cells), `z` (voxels) and `kind`:

- `street`: flat on the road. It has an `angle` in radians (from +i towards +j),
  already turned so the text reads upright from the south-east, and
  `z = local terrain max + 0.15`.
- `bus`: one per stop name (a stop pair shares one label), above the sign.
- POI kinds: `church`, `school`, `civic`, `food`, `shop`, `farm`, `place`,
  `water`. These are billboards, placed above the local column top. A label over
  a model is placed above the model.

Every non-street label (POIs and `bus`) also has:

- `cat`: the category tile the viewer draws, one of `sight`, `church`, `water`,
  `school`, `food`, `civic`, `fire`, `bus-stop`, `shop`, `health`. It comes from
  the OSM tags (`osm.POI_CATS`: `fire_station` → fire; doctors, clinics,
  pharmacies and any `healthcare=*` → health; kindergarten/school → school;
  places of worship → church; restaurants, pubs, cafés → food; shops, crafts,
  car services → shop; streams → water; `place=*` → sight). Without a match the
  kind decides (farm/place → sight, otherwise civic). `osm.CAT_BY_NAME` fixes
  places whose tags are misleading (Römerhalle → civic, Ärztehaus → health).
- `tier`: label size and declutter rank. `0` is the village name only
  (`place=village`), `3` a minor place (category `shop`), `2` everything else.
  The viewer adds tier-3 labels of its own for landmarks without a POI label.

Both are additive: a viewer falls back to `sight` and tier 2 when they're missing.

`landmarks[*].labels` holds indices into this list, so its order matters.

### Models

Hand-detailed voxel volumes, currently only `st_stephanus`:

- Fields: `{name, i, j, z, sx, sy, sz, data}`.
- `data` is base64 of the gzipped uint8 volume, `sz * sy * sx` bytes.
- C order: flat index `(zz * sy + y) * sx + x`.
- Voxel `(x, y, zz)` sits in cell `(i + x, j + y)` at height `z + zz`. The value
  is a palette index, and `0` = empty.
- Under the model, the build clears the cells it replaces: `top`, `eave`,
  `flags`, `roof` and `wall` are set to 0, and `ground` to paving. Only the
  terrain remains.

**Turned volume (`rot`, optional).** A model askew to the grid can carry a
second copy built on a grid turned to its main axis, so its walls are straight:
`rot = {x, y, a, z, sx, sy, sz, data}`. Added in version 1 without a bump; old
viewers ignore it. Absent with `--no-tiles`.

- Framed like a [house tile](#house-tiles): `a` is the angle in degrees from
  world `+i` towards world `+j` (in (−45°, 45°]), `(x, y)` the world position of
  corner `(0, 0)` in fractional cells, and turned point `(ti, tj)` lies at world
  `(x + ti·cos a − tj·sin a, y + ti·sin a + tj·cos a)`. Voxel `(x, y, zz)` spans
  turned cells `[x, x+1) × [y, y+1)` at height `z + zz`.
- `data`, C order and values as for the world volume (`sz * sy * sx` bytes).
- The world volume stays the reference for the replace mask, landmark
  footprints, picking, the world-grid features and as the fallback. The viewer
  draws `rot` instead of the world volume when present (and house tiles are on).
  Both come from the same footprints and heights; their surfaces differ by up to
  about half a cell at the walls.

### Landmarks

Clickable places from `data/landmarks.json` (written by `fetch_wiki.py`).

Fields:

- `id`
- `x`, `y`: anchor, in fractional cells.
- `z`: anchor height in voxels: the top of the footprint or model.
- `labels`: indices into `meta.labels` that open the landmark.
- `fp`: pick footprint, or `null`.
- Info fields (`title`, `kind`, `summary`, `facts`, `image`, `article`,
  `wikidata`, `denkxweb`, `sources`), copied from `data/landmarks.json` with the
  `curated` overrides applied. See `fetch_wiki.py` for their shapes and licences.

**Footprint RLE:** `fp = {i, j, w, h, rle}` over the `w × h` box whose corner is
cell `(i, j)`.

- The runs alternate empty and filled, starting with empty.
- They run row by row: `y` outer, `x` inner. Box cell `(x, y)` is index `y * w + x`.
- See `pipeline/landmarks.py` (`rle`) and `lmFootprint` in the viewer.

### geo

A least-squares affine fit from lon/lat (WGS84) to fractional cells. It lets the
viewer place live data, such as bus positions, without a projection library:

```
i = a*lon + b*lat + c
j = d*lon + e*lat + f
```

The fit is checked to stay under 0.5 m of error over the grid plus a quarter of
its size on every side. `preview.py` uses it too, for `--at`.

### Ways

`ways` holds two graphs, `roads` (where cars drive) and `walks` (where people
walk), built by `osm.ways` in `pipeline/osm.py`. It was added in version 1 without
a bump: viewers that don't know it ignore it, and the viewer treats a missing
`ways` as "no traffic".

Each graph is:

```
{ classes: [str], nodes: [[x, y]], border: [node], edges: [edge] }
```

- `nodes`: junctions and dead ends in fractional cells (same frame as `labels`),
  rounded to 0.1 cell. Ways are split wherever they share an OSM node, so edges
  meet at exactly these nodes and the graph is connected.
- `border`: nodes where a way leaves the crop. Ways are clipped to `[0, n]`; the
  cut point becomes a border node. Traffic enters and leaves the scene there.
- `edges`: a polyline from node `a` to node `b`. The last element is the
  interior points, flattened `[x1, y1, x2, y2, ...]`, excluding both end nodes
  and simplified with Douglas-Peucker at 0.35 m. `cls` is an index into
  `classes`.
- Components shorter than 200 m (roads) or 60 m (walks) in total are dropped.
- Terrain heights are not included: the viewer reads them from `terr`.

`roads` edges are `[a, b, cls, kmh, oneway, width, points]`:

- `classes`: `primary`, `primary_link`, `secondary`, `tertiary`, `unclassified`,
  `residential`, `living_street`, `service`.
- Excluded: `access`/`motor_vehicle` = `no`, `private`, `agricultural`,
  `forestry`, `delivery`; `service` = `parking_aisle`, `driveway`,
  `emergency_access`; `area=yes`; tracks and paths.
- `kmh`: `maxspeed` when it's a number (`walk`/`DE:living_street` 7,
  `DE:urban` 50, `DE:rural` 100), else a class default (primary 70, tertiary
  50, residential 30, service 20, living street 7, ...), capped at 50 for ways
  mostly inside the village.
- `oneway`: `1` only from `a` to `b`, `-1` only from `b` to `a`, `0` both ways
  (`oneway=yes|1|true` and roundabouts are `1`, `oneway=-1` is `-1`).
- `width`: carriageway width in metres (`width` tag, else the class default
  the ground painting uses).

`walks` edges are `[a, b, cls, off, points]`:

- `classes`: `sidewalk`, `street`, `footway`, `path`, `pedestrian`,
  `bridleway`, `steps`.
- `footway`, `path`, `pedestrian`, `bridleway` and `steps` are the OSM ways
  themselves, with `off = 0`.
- `sidewalk` and `street` follow drivable roads, only inside the village (the
  same mask that paints sidewalks), cut where a road leaves it. OSM rarely maps
  sidewalks as separate ways here, so they share the road's centre line, and
  `off` (metres) says how far to the side people walk:
  - `sidewalk`: roads that get painted sidewalks (primary, secondary,
    tertiary, residential); `off` is the middle of the painted 1.6 m band,
    `width / 2 + 0.8`. Both sides exist; the viewer walks people on their
    right.
  - `street`: other roads (living streets, service, unclassified); `off` is
    just inside the carriageway edge, `width / 2 - 0.6` (at least 0).

### House tiles

Almost no house stands square to the grid, so its walls come out as voxel
staircases. A **house tile** is a small voxel grid turned to a house's real
wall angle, with the same column layers as the world, so the viewer can run
the same column mesher on it and draw straight walls. `build.house_tiles`
makes them; `--no-tiles` turns them off and gives exactly the output of builds
before them. Added in version 1 without a bump: old viewers ignore `tiles`,
`tile_layers`, `tile_data` and the two marker layers, and keep drawing the
stepped houses, which stay in the world layers unchanged.

**Which buildings:** LoD2 buildings whose wall angle (the `wdir` angle, mod 90°)
is more than 1° off the grid (`TILE_MIN_OFF_DEG`), except those under a model
(the church, which has its own turned volume, see [Models](#models)).
Buildings within 2 cells of each other (a gap of at most one cell) whose angles
agree within 3° share one tile, transitively, so terraced rows and attached
barns have no seams. A tile can hold buildings that aren't houses (garages,
barns, schools).

**Frame.** Each `meta.tiles` entry is `{x, y, a, w, h}`:

- `w`, `h`: columns and rows, in cells of the world's `res`.
- `a`: degrees, the angle from world `+i` towards world `+j` of the tile's
  `+i` axis, in `(-45, 45]`: the group's mean wall angle (cell-weighted, mod
  90°), turned the short way. The tile's `+j` axis is `+i` turned 90° towards
  world `+j`, so tile rows grow roughly north like the world's.
- `(x, y)`: the world position of the tile's corner `(0, 0)`, in fractional
  world cells.
- Tile point `(ti, tj)` (fractional tile cells; cell `(ti, tj)` spans
  `[ti, ti+1) × [tj, tj+1)`) sits at fractional world cell
  `(x, y) + ti * (cos a, sin a) + tj * (-sin a, cos a)`. The same formula maps
  the corners and the centres (`ti + 0.5`, `tj + 0.5`). In viewer world space
  that is `X = wx - n/2`, `Z = n/2 - wy`.
- The tile is the rectangle at angle `a` around the group's LoD2 roof outline
  points plus a 2-cell margin (eave overhangs, door steps). No building cell
  touches the tile's outermost ring.
- **Heights** are in the world's units: whole voxels of `res` above the same
  base, so a tile height `z` is world height `z`.

**Layers.** `tile_data` is base64 of a gzip stream: for each tile in
`meta.tiles` order, its layers in `meta.tile_layers` order (currently
`terr, top, eave, roof, wall, ground, flags, cb, ct, cc`), each `w * h` uint8,
row-major with `tj` rows and `ti` columns (index `tj * w + ti`), like the world
layers. Tile `t` starts at byte `10 * sum(w * h of tiles before t)`. The layers
mean what they mean in the world, with these differences:

| layer | in a tile |
|---|---|
| `terr` | The smoothed DGM1 the world `terr` quantises, sampled bilinearly at the tile cell centre (water carved like the world's, from the nearest world cell). Filled on every cell. |
| `top`, `eave` | From the LoD2 roof planes rasterised in the tile frame, quantised exactly like the world (same rules for missing and below-ground eaves). `top = 0` off the tile's buildings: tiles hold buildings only, no bushes, hedges, fences or trees. |
| `roof` | The nearest world cell's roof colour where that cell is the same building (DOP colour, solar panels), else the building's base roof colour. Ridge caps are recomputed on the tile, along its straight ridges. |
| `wall`, `flags` | Per building: the most common wall colour and facade flags (windows, Fachwerk, shutter colour) of its world cells. Door and flower-box bits are re-placed, see below. |
| `ground` | Ground colour of the nearest world cell, or of the nearest non-building world cell where that one is a building (the world's ground under houses is meaningless). Only within 2 cells of the tile's buildings; `0` further out. |
| `cb`, `ct`, `cc` | Eave/verge overhangs only, computed on the tile like the world's. No canopies. |
| `wdir` | Not stored: all 0, the walls are straight. |

**Doors.** Each building's world door is moved onto the tile:

- The facing is the building's street wall normal (the wall normal nearest the
  world door direction), turned into the tile frame and snapped to the nearest
  tile axis.
- It's encoded exactly like the world flags: bit 2 plus `(flags >> 3) & 3` as
  the direction, `0` = tile `+i`, `1` = tile `−i`, `2` = tile `+j`,
  `3` = tile `−j` (the same `DIRS` order, read in the tile frame).
- The door is a 1 m run (2 cells at 0.5 m) along the outer wall with that
  facing, nearest the world door, preferring cells with room for it. The cell
  in the facing direction is never a building cell of the tile.
- Flower boxes (bit 7) go on every outer wall cell of the building facing the
  door's direction, if the world house had them.

**World marker.** The world cells of every tiled building (its `bid` cells,
the stepped footprint) carry `tile index + 1` in `tile_lo`/`tile_hi`. The
viewer draws those buildings from the tile at every LOD level (coarse levels
downsample the tile with the world's rule) and reads the world columns for
everything else (picking, traffic, labels). The tile's straight
footprint and the world's stepped one differ by up to about half a cell at the
walls. The world `ground` under marked cells is the photo colour of the roof,
not a ground colour.

**Chimneys** of tiled buildings are placed on the tile ridge (a third or two
thirds along it, one cell down the slope) and exported as ordinary `props` at
the world cell under that tile cell's centre, from the tile roof height up.

### Dropped keys (version 1)

These keys were written before version 1 and are no longer in the meta.

- `origin_utm32`: the UTM32 corner of cell `(0, 0)`. Its only reader was
  `preview.py`, which now uses `geo`.
- `zmin`: the absolute height (DHHN2016, in metres) of voxel 0. The church model
  needed it, and now gets it passed in during the build.

If the viewer ever needs absolute positions, re-add them (from `Grid` and
`quantise`) and bump the version.
