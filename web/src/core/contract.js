// The pipeline -> viewer data contract (docs/data-contract.md): the version,
// layer names, flag bits, door directions and house tile layout that
// pipeline/build.py writes. The viewer's one copy of them;
// tests/contract.test.mjs checks it against a build the pipeline makes
// (pipeline/contract_fixture.py). No imports: the mesh workers load it.

/** meta.version this viewer understands (FORMAT_VERSION in build.py). */
export const CONTRACT_VERSION = 1;
/** World layers every build has (meta.layers); wdir and the tile markers are optional. */
export const REQUIRED_LAYERS = ["terr", "top", "eave", "roof", "wall", "ground", "flags", "cb", "ct", "cc"];

// Flags layer bits (FLAG_* in build.py): bits 3-4 the door's direction (an
// index into DI/DJ), bits 5-6 the shutter colour (0 none, k = palette
// "shutter<k>").
export const FLAG_WINDOWS = 1, FLAG_FACHWERK = 2, FLAG_DOOR = 4, FLAG_BOXES = 128;
export const DOOR_DIR_SHIFT = 3, SHUTTER_SHIFT = 5;
/** Direction of a door cell (only meaningful with FLAG_DOOR). */
export const doorDir = (f) => (f >> DOOR_DIR_SHIFT) & 3;
/** Shutter colour k (palette "shutter<k>"), 0 = none. */
export const shutterOf = (f) => (f >> SHUTTER_SHIFT) & 3;

// Door direction = face index 0..3 -> cell step (DIRS in build.py):
// 0 east (+i), 1 west (-i), 2 north (+j), 3 south (-j).
export const DI = [1, -1, 0, 0], DJ = [0, 0, 1, -1];

/** House tile marker layers: tile_lo + 256 * tile_hi = tile index + 1, 0 = none. */
export const TILE_MARK = ["tile_lo", "tile_hi"];
/** Index into meta.tiles of the tile drawing world cell k, or -1. */
export const tileAt = (L, k) => L.tile_lo[k] + 256 * L.tile_hi[k] - 1;
/** Tile point (ti, tj) (fractional tile cells) -> fractional world cell
 *  [i, j], for a meta.tiles entry or a turned model volume (models[].rot):
 *  (x, y) + ti (cos a, sin a) + tj (-sin a, cos a), a in degrees. */
export function turnedPoint(t) {
  const a = (t.a * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return (x, y) => [t.x + x * c - y * s, t.y + x * s + y * c];
}
/** Bytes of one tile in meta.tileBytes (names = meta.tile_layers). */
export const tileSize = (t, names) => names.length * t.w * t.h;
/** meta.tiles entries (or a subset laid out back to back) with `off`, the
 *  byte offset of their layers in the tile bytes. */
export function withTileOffsets(tiles, names) {
  let off = 0;
  return tiles.map((t) => {
    const o = { ...t, off };
    off += tileSize(t, names);
    return o;
  });
}
