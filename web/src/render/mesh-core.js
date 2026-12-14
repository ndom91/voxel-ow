// Voxel meshing core, shared by the mesh workers (mesh-worker.js) and the
// main thread (mesher.js). No three.js and no module state: everything comes
// in as arguments, so it runs the same in a worker, which never sees
// initGrid().

// Face index, shared by the mesher, the vertex encoding and the shader:
// 0 = east (+i, +X), 1 = west, 2 = north (+j, -Z), 3 = south, 4 = up, 5 = down.
// Matches the door direction in the flags layer.
const DI = [1, -1, 0, 0], DJ = [0, 0, 1, -1];
// Flags bits (docs/data-contract.md, FLAG_* in pipeline/build.py): bits 3-4
// door direction, bits 5-6 shutter colour (0 none, k = palette "shutter<k>").
const FLAG_WINDOWS = 1, FLAG_FACHWERK = 2, FLAG_DOOR = 4, FLAG_BOXES = 128;
const SHUTTER_SHIFT = 5;
const BOX_SHARE = 60; // % of street-facing ground-floor windows with a flower box
const FACE_ANGLE = [0, Math.PI, Math.PI / 2, 1.5 * Math.PI]; // face index -> normal, radians from +i towards +j

/** Layers the chunk mesher reads (wdir is optional: older builds lack it). */
export const MESH_LAYERS = ["terr", "top", "eave", "roof", "wall", "ground", "flags", "cb", "ct", "cc", "wdir"];
/** House tile marker layers (docs/data-contract.md, "House tiles"). */
export const TILE_MARK = ["tile_lo", "tile_hi"];
/** Layers whose facade walk (isHouse) reaches up to wallCap(U) cells along a
 *  wall; the tile marker clears top and flags, so it comes along. */
export const WALK_LAYERS = ["terr", "top", "flags", ...TILE_MARK];
/** Longest wall the facade pattern measures, in cells. */
export const wallCap = (U) => Math.round(60 * U);
/** Chunk edge in cells. */
export const chunkSize = (U) => Math.max(64, Math.round(128 * U));

// Colour alpha byte = face index (low 3 bits) | glow class << 3. Glow classes
// light up at night in the shader (material.js): 2..30 = a window, lit if
// its class (shifted by the hour's uRoll) is below the hour's lit fraction;
// 1 = glows on top of its own colour whenever windows are lit (one window
// class, and the buses' glass, signs and tail lights); 31 = a street lamp
// (always on at night). One random class 1..30 per window quad, from a hash
// of the quad's first corner (x, y, z) in whole cells and voxels: world
// corners for the grid (Builder), tile-local corners plus the tile's whole
// cell offset for house tiles and turned models (TileBuilder), so both kinds
// draw their classes the same way. The hash is mixed until its low bits are
// even: windows come in runs of whole metres, so the plain multiply-xor of
// their corners kept one parity (half the classes empty). Face index 6 = a
// side face that's lit like a top face, its real face index (0..3) in place
// of the glow class (coarse LOD roof steps, see makeMesher).
export const GLOW_LAMP = 31;
export function glowClasser(P) {
  return (ci, x, y, z) => {
    if (ci === P.lamp) return GLOW_LAMP;
    if (ci !== P.window) return 0;
    let h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return 1 + ((h ^ (h >>> 16)) >>> 0) % 30;
  };
}

// Snow surface class of a top face (material.js), by palette entry: stored
// as -class in the top faces' "wnrm" (the wall-normal override, always 0 on
// tops), so the colour byte keeps its face and glow bits and a top face's
// class costs nothing. Unlisted entries (roofs, chimneys, walls, stone,
// church trim, props) take a white cap.
export const SNOW = { none: 0, cap: 1, ridge: 2, ground: 3, road: 4, pitch: 5, crown: 6, spruceTip: 7, spruce: 8 };
const SNOW_NAMES = {
  none: ["none", "water", "water_deep", "pool", "rail", "window", "church_glass", "lamp", "flood_head", "bus_sign", "bus_sign_green",
    "apple_fruit", "apple_leaf", "birch_leaf", "trunk", "apple_trunk", "spruce_trunk", "birch_trunk", "birch_band"],
  ground: ["dirt", "slab", "grass0", "grass1", "grass2", "meadow", "forest_floor", "cemetery", "soil", "gravel", "sand", "farmyard",
    "path", "track", "ballast", "clay", "bed_soil", "bed_plant", "flower0", "flower1", "flower2"],
  road: ["asphalt", "asphalt_main", "road_line", "sidewalk", "parking", "paving", "paving_dark"],
  pitch: ["turf", "turf_stripe", "pitch_line"],
  crown: ["hedge", "apple_leaf_top", "birch_leaf_top"],
  spruceTip: ["spruce_top"],
  spruce: ["spruce"],
};
// Bare trees (features/trees.js): every face of a deciduous crown (the
// floating segment in a leaf colour) and of apple fruit carries
// BARE_WN - (snow class) in wnrm (the snow class only on top faces), so the
// shader can drop them all at once in winter (material.js uBare) and still
// read the class as (-wnrm) & 15. Bushes and hedges are ground columns in the
// same colours and stay.
export const BARE_WN = -16;
/** -> Uint8Array: 1 for the palette entries of deciduous leaves (leaf<k>*, apple_leaf*, birch_leaf*). */
export function bareClasser(P) {
  const c = new Uint8Array(256);
  for (const [name, idx] of Object.entries(P)) if (/^(leaf\d|apple_leaf|birch_leaf)/.test(name)) c[idx] = 1;
  return c;
}

/** -> Uint8Array: snow class (SNOW) per palette index, from the names in P (meta.pal). */
export function snowClasser(P) {
  const c = new Uint8Array(256).fill(SNOW.cap);
  for (const [name, idx] of Object.entries(P)) {
    if (/^(field|fieldstripe)_/.test(name)) c[idx] = SNOW.ground;
    else if (/_ridge$/.test(name)) c[idx] = SNOW.ridge;
    // Deciduous crowns: only the light top bands (_l3.._l8) get a dusting.
    else if (/^leaf\d/.test(name)) c[idx] = /_l[3-8]$/.test(name) ? SNOW.crown : SNOW.none;
  }
  for (const [cls, names] of Object.entries(SNOW_NAMES)) for (const n of names) if (P[n] !== undefined) c[P[n]] = SNOW[cls];
  return c;
}

// wdir values whose walls are at least 8 degrees off the grid.
const ROTATED = Array.from({ length: 256 }, (_, v) => v > 0 && v <= 181 && Math.min(v - 1, 181 - v) >= 16);

/** Bounding box and sphere of the first v vertices of pos (4 values each, x y z first). */
function bounds(pos, v) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let o = 0; o < v * 4; o += 4) {
    const x = pos[o], y = pos[o + 1], z = pos[o + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
  let r2 = 0;
  for (let o = 0; o < v * 4; o += 4) {
    const dx = pos[o] - cx, dy = pos[o + 1] - cy, dz = pos[o + 2] - cz, d = dx * dx + dy * dy + dz * dz;
    if (d > r2) r2 = d;
  }
  return { box: [x0, y0, z0, x1, y1, z1], sphere: [cx, cy, cz, Math.sqrt(r2)] };
}

// Compact vertices: Int16x4 position (voxel corners are integers, |x| <= N/2)
// and Uint8x4 colour whose 4th byte is the face index; the shader derives the
// normal from it, so there is no normal attribute. The position's 4th value
// is a lighting-normal override for walls rotated against the grid: 0 = none,
// else 1 + the horizontal normal's angle in 1/4096 turns (from +i towards +j;
// the "wnrm" attribute in material.js). 12 bytes per vertex, all 4-byte
// aligned. Every geometry shares one index buffer (mesher.js). Top faces
// carry -(snow class) there instead (snowClasser; snow = null: none); wn =
// BARE_WN marks a face that hides with the leaves (BARE_WN - class on tops).
export class Builder {
  constructor(palette, glow, snow = null) {
    this.palette = palette;
    this.glow = glow;
    this.snow = snow;
    this.cap = 1 << 14;
    this.pos = new Int16Array(this.cap * 4);
    this.col = new Uint8Array(this.cap * 4);
    this.vn = 0;
    this.bare = 0; // quads that hide with the leaves
  }
  grow() {
    this.cap *= 2;
    const p = new Int16Array(this.cap * 4); p.set(this.pos); this.pos = p;
    const c = new Uint8Array(this.cap * 4); c.set(this.col); this.col = c;
  }
  // Corners a, b, c, d counter-clockwise seen from the front.
  quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, face, ci, wn = 0) {
    if (this.vn + 4 > this.cap) this.grow();
    const rgb = this.palette[ci] || [255, 0, 255];
    const pos = this.pos, col = this.col;
    // Face 6 = a side face lit like a top (direction in the glow bits, no glow).
    const a = face < 6 ? face | (this.glow(ci, ax, ay, az) << 3) : face;
    if (wn === BARE_WN) { this.bare++; if (face === 4 && this.snow) wn -= this.snow[ci]; }
    else if (face === 4 && this.snow) wn = -this.snow[ci];
    let o = this.vn * 4;
    pos[o] = ax; pos[o + 1] = ay; pos[o + 2] = az; pos[o + 3] = wn;
    pos[o + 4] = bx; pos[o + 5] = by; pos[o + 6] = bz; pos[o + 7] = wn;
    pos[o + 8] = cx; pos[o + 9] = cy; pos[o + 10] = cz; pos[o + 11] = wn;
    pos[o + 12] = dx; pos[o + 13] = dy; pos[o + 14] = dz; pos[o + 15] = wn;
    for (let v = 0; v < 4; v++, o += 4) {
      col[o] = rgb[0]; col[o + 1] = rgb[1]; col[o + 2] = rgb[2]; col[o + 3] = a;
    }
    this.vn += 4;
  }
  /** -> { pos, col, quads, bare (quads that hide with the leaves), box: [x0, y0, z0, x1, y1, z1],
   *  sphere: [cx, cy, cz, r] } (bounds as three.js computes them), or null if empty. */
  finish() {
    const v = this.vn;
    if (!v) return null;
    const pos = this.pos.slice(0, v * 4), col = this.col.slice(0, v * 4);
    return { pos, col, quads: v / 4, bare: this.bare, ...bounds(pos, v) };
  }
}

export function greedy(keys, w, h, emit, used = new Uint8Array(w * h)) {
  used.fill(0, 0, w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k0 = keys[y * w + x];
      if (k0 < 0 || used[y * w + x]) continue;
      let ww = 1;
      while (x + ww < w && !used[y * w + x + ww] && keys[y * w + x + ww] === k0) ww++;
      let hh = 1;
      outer: while (y + hh < h) {
        for (let q = x; q < x + ww; q++) if (used[(y + hh) * w + q] || keys[(y + hh) * w + q] !== k0) break outer;
        hh++;
      }
      for (let yy = y; yy < y + hh; yy++) for (let q = x; q < x + ww; q++) used[yy * w + q] = 1;
      emit(x, y, ww, hh, k0);
    }
  }
}

/**
 * Chunk mesher over the column layers L. The layers may be a band of rows:
 * cell (i, j) is at index (j - J0) * N + i, and every row the chunk's faces
 * look at must be present (the facade walk needs wallCap(U) rows of terr,
 * top and flags beyond the chunk, the rest one row). n is the grid size in
 * cells (nh its rows, if not square); S the cell size in world units (1,
 * or 2 / 4 for the coarse LODs, whose heights stay in voxels). U = voxels
 * per metre (vertical facade sizes; the horizontal ones use cells per metre,
 * U / S). tile: a house tile, see below.
 * Returns chunk(ci, cj, into?) -> Builder.finish() result.
 */
export function makeMesher(L, P, newBuilder, CHUNK, { n: N, nh: NH = N, U, J0 = 0, S = 1, tile = false }) {
  const { terr, top, eave, roof, wall, ground, flags, cb, ct, cc } = L;
  const wdir = L.wdir || null;
  const OFF = J0 * N, HALF = (N * S) / 2, UH = U / S;
  // tile: a house tile (N x NH cells, see TileBuilder), buildings only. No
  // ground columns: building walls go down to one voxel below their terr (the
  // world's ground meets them there), and the ground beside a wall doesn't
  // hide it. Corners in tile-local units of full-detail cells, X = i * S,
  // Z = -j * S (a coarse tile, tileLayers, has S = 2 or 4).
  // Coarsest level: the step faces of a roof are lit like its top. Its steps
  // are 4 cells wide and would show as bright and dark bands, where the
  // other levels' steps are about a pixel and blend. Marked in the run colour.
  const UPLIT = S >= 4 ? 256 : 0;
  const wx = tile ? (i) => i * S : (i) => i * S - HALF, wz = tile ? (j) => -j * S : (j) => HALF - j * S;
  // Deciduous crowns hide in winter (BARE_WN): they never hide anything
  // else's faces, so nothing behind them is missing when they're gone.
  const BARE = bareClasser(P);
  const vox = (m) => Math.max(1, Math.round(m * U)), voxH = (m) => Math.max(1, Math.round(m * UH));

  // Facade pattern sizes in metres, as whole voxels (heights) or cells.
  const STOREY = vox(3);
  const SILL = vox(0.9);
  const WIN_H = Math.max(1, Math.floor(1.5 * U + 1e-6));
  const WIN_W = voxH(1);
  const PITCH = Math.max(WIN_W + 2, Math.round(2.5 * UH));
  const WIN_A = Math.ceil((PITCH - WIN_W) / 2); // window offset inside a bay
  const DOOR_H = vox(2);
  const BRACE = voxH(2); // Fachwerk: braced panel at each end of a wall
  // Below 0.5 m voxels a full frame is mostly timber; thin it out.
  const FINE = U >= 2;
  const POST_BAYS = FINE ? 1 : 2;
  const ATTIC = vox(1); // attic window: this far above the eave, WIN_W square-ish
  const ATTIC_H = Math.max(1, Math.round(WIN_H / 2));
  const WALL_CAP = wallCap(UH); // longest wall we bother measuring
  // Shutters, flower boxes and door steps: full level, 0.5 m voxels or finer.
  const DETAIL = FINE && S === 1 && P.step !== undefined; // older builds lack the colours
  const SHUT = [0, P.shutter1, P.shutter2, P.shutter3];
  let B = null; // the chunk's builder, for the box and step voxels cellRuns adds

  const h1 = (k) => (terr[k] > top[k] ? terr[k] : top[k]);
  // Floating segment (tree canopy, eave overhang), clipped so it never
  // overlaps the ground/building column; returns its bottom or 0 if none.
  const canLo = (k) => {
    if (!ct[k]) return 0;
    const a = Math.max(cb[k], h1(k));
    return ct[k] > a ? a : 0;
  };
  const isBuilding = (i, j) => i >= 0 && j >= 0 && i < N && j < NH && top[j * N + i - OFF] > terr[j * N + i - OFF];
  const isHouse = (i, j) => i >= 0 && j >= 0 && i < N && j < NH && flags[j * N + i - OFF] !== 0 && top[j * N + i - OFF] > terr[j * N + i - OFF];

  function topColor(k) {
    return top[k] > terr[k] ? roof[k] : ground[k] || P.grass1;
  }

  const isWdir = (i, j) => i >= 0 && j >= 0 && i < N && j < NH && wdir[j * N + i - OFF] !== 0 && top[j * N + i - OFF] > terr[j * N + i - OFF];
  // Lighting-normal override (Builder.quad's wn) for side face d of cell
  // (i, j) of a building whose walls run at an angle to the grid (wdir).
  // A rotated wall is a staircase of faces in two grid directions; every face
  // gets the normal of the building wall it belongs to, so the facade shades
  // as one plane. Of the two wall normals within 90 degrees of the face's
  // own, the one closer to the local outline normal (the sum of the open
  // cells around, 5 x 5) wins.
  function wallNormal(i, j, d, wd) {
    const th = (wd - 1) * (Math.PI / 360);
    const pa = FACE_ANGLE[d] - (Math.PI / 2 - th), pb = FACE_ANGLE[d] + th;
    let gx = 0, gy = 0;
    for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) if (!isWdir(i + a, j + b)) { gx += a; gy += b; }
    const da = gx * Math.cos(pa) + gy * Math.sin(pa), db = gx * Math.cos(pb) + gy * Math.sin(pb);
    const p = da > db || (da === db && th > Math.PI / 4) ? pa : pb;
    return 1 + (Math.round((p / (2 * Math.PI)) * 4096) & 4095);
  }

  // Does cell (i, j) hold a door facing d?
  const isDoor = (i, j, d) => {
    if (i < 0 || j < 0 || i >= N || j >= NH) return false;
    const g = flags[j * N + i - OFF];
    return (g & FLAG_DOOR) !== 0 && ((g >> 3) & 3) === d;
  };

  // ---- facade context of one side face of a column, set by facade()
  let fK, fT, fTop, fEv, fF, fWall, fRoof, fNb, fDoor, fNearDoor, fWin, fPost, fBrace, fBc, fBw, fAttic;
  let fShut, fShutNearDoor, fBoxM, fBoxHash;
  // wn: the face's wall-normal override (wallNormal), 0 if none.
  function facade(i, j, d, wn) {
    const k = j * N + i - OFF;
    fK = k; fT = terr[k]; fTop = top[k]; fEv = eave[k]; fF = flags[k]; fWall = wall[k]; fRoof = roof[k];
    fNb = isBuilding(i + DI[d], j + DJ[d]);
    fShut = 0; fBoxM = -1;
    if (!fF) return;
    fDoor = isDoor(i, j, d);
    // Where along the wall are we? Walk through the house in both directions
    // (through its cells, not just this exposed face, so stepped diagonal
    // walls still get a pattern).
    const ai = d < 2 ? 0 : 1, aj = d < 2 ? 1 : 0;
    let back = 0, fwd = 0;
    while (back < WALL_CAP && isHouse(i - ai * (back + 1), j - aj * (back + 1))) back++;
    while (fwd < WALL_CAP && isHouse(i + ai * (fwd + 1), j + aj * (fwd + 1))) fwd++;
    const p = back, len = back + fwd + 1;
    // No ground-floor window squeezed in right beside a door (nor a
    // shutter, one cell further).
    let near = fDoor ? 0 : WIN_W + 2;
    for (let s = 1; s <= WIN_W + 1 && near > WIN_W + 1; s++) {
      for (const sg of [-1, 1]) if (isDoor(i + sg * s * ai, j + sg * s * aj, d)) near = s;
    }
    fNearDoor = near <= WIN_W;
    fShutNearDoor = near <= WIN_W + 1;
    // Bays of PITCH voxels, centred on the wall, each with a window in the
    // middle. Fachwerk walls keep a braced panel at each end.
    const fw = (fF & FLAG_FACHWERK) !== 0;
    let lo = 0, hi = len - 1;
    if (fw && FINE && hi - lo - 2 * BRACE >= PITCH) { lo = BRACE; hi = len - 1 - BRACE; }
    const nb = Math.floor((hi - lo) / PITCH);
    const off = lo + ((hi - lo - nb * PITCH) >> 1);
    let q = p - off, inBays = q >= 0 && q < nb * PITCH, bay = 0, rot = false;
    if (wn && ROTATED[wdir[k]]) {
      // A wall well off the grid: bays along the wall's own direction, by
      // the face centre's position along it (the grid walk above would put
      // every step of the staircase at the same place in its bay).
      const a = ((wn - 1) / 4096) * 2 * Math.PI;
      q = Math.floor((i + 0.5 + 0.5 * DI[d]) * -Math.sin(a) + (j + 0.5 + 0.5 * DJ[d]) * Math.cos(a));
      inBays = true;
      rot = true;
      bay = Math.floor(q / PITCH);
    }
    const m = ((q % PITCH) + PITCH) % PITCH;
    fWin = inBays && m >= WIN_A && m < WIN_A + WIN_W;
    fAttic = Math.abs(2 * p - (len - 1)) < WIN_W && len >= 3;
    if (DETAIL && (fF & FLAG_WINDOWS) && !rot) {
      // A shutter each side of the window; a flower box under some of the
      // ground-floor ones, chosen per window (hash of its first cell). Not on
      // walls off the grid, where one-voxel shutters on the staircase read as
      // noise.
      const sc = (fF >> SHUTTER_SHIFT) & 3;
      if (sc && inBays && (m === WIN_A - 1 || m === WIN_A + WIN_W)) fShut = SHUT[sc] || 0;
      if ((fF & FLAG_BOXES) && fWin) {
        const w0 = m - WIN_A, i0 = i - ai * w0, j0 = j - aj * w0;
        fBoxM = w0;
        fBoxHash = ((Math.imul(i0, 73856093) ^ Math.imul(j0, 19349663) ^ Math.imul(d + 1, 83492791)) >>> 0) % 100;
      }
    }
    fPost = false; fBrace = false;
    if (fw) {
      if (rot) fPost = m === 0 && ((bay % POST_BAYS) + POST_BAYS) % POST_BAYS === 0;
      else fPost = p === 0 || p === len - 1 || (q >= 0 && q <= nb * PITCH && m === 0 && (q / PITCH) % POST_BAYS === 0) || (lo > 0 && (p === lo || p === hi));
      if (lo > 1 && p >= 1 && p < lo) { fBrace = true; fBc = p - 1; fBw = lo - 1; }
      else if (lo > 1 && p > hi && p <= len - 2) { fBrace = true; fBc = len - 2 - p; fBw = len - 2 - hi; }
    }
  }

  // Colour of voxel z on the current facade.
  function sideColor(z) {
    const t = fT;
    if (z < t) {
      if (z === t - 1) return ground[fK] || P.grass1;
      return z >= t - 3 ? P.dirt : P.slab;
    }
    if (z === fTop - 1) return fNb ? fRoof | UPLIT : fRoof;
    if (z >= fEv) {
      // Above the eave: roof steps where the face looks onto more building,
      // gable wall where it looks outside.
      if (fNb) return fRoof | UPLIT;
      if (!fF) return fWall;
      const zr = z - fEv;
      if ((fF & FLAG_WINDOWS) && fAttic && zr >= ATTIC && zr < ATTIC + ATTIC_H && z < fTop - 2) return P.window;
      if (fF & FLAG_FACHWERK) {
        if (fPost || (z - t) % STOREY === 0) return P.timber;
      }
      return fWall;
    }
    if (!fF) return fWall === P.birch_trunk && (z - t) % 3 === 2 ? P.birch_band : fWall;
    const zr = z - t;
    if (fDoor) {
      if (zr < DOOR_H) return P.door;
      if (zr === DOOR_H) return P.window_frame;
    }
    if (zr === 0) return fF & FLAG_WINDOWS ? P.plinth : fF & FLAG_FACHWERK && FINE ? P.timber : fWall;
    const fl = Math.floor(zr / STOREY), zs = zr - fl * STOREY;
    if ((fF & FLAG_WINDOWS) && fWin && !(fNearDoor && fl === 0)) {
      const ws = t + fl * STOREY + SILL;
      // Whole windows only, and never in the voxel row right below the eave.
      if (ws + WIN_H <= fEv - 1) {
        if (zs >= SILL && zs < SILL + WIN_H) return P.window;
        if (FINE && zs === SILL - 1 && !(fF & FLAG_FACHWERK)) return P.window_frame;
      }
    }
    if (fShut && !(fShutNearDoor && fl === 0) && zs >= SILL && zs < SILL + WIN_H && t + fl * STOREY + SILL + WIN_H <= fEv - 1) return fShut;
    if (fF & FLAG_FACHWERK) {
      // Sill beam over the plinth, a beam at every storey line, wall plate
      // under the eave, posts, and braces in the end panels.
      if ((zs === 0 && fl > 0) || (FINE && (z === fEv - 1 || zr === 1))) return P.timber;
      if (fPost) return P.timber;
      if (fBrace) {
        const zb = fl * STOREY + 1, ze = Math.min((fl + 1) * STOREY - 1, fEv - 2 - t);
        const bh = ze - zb + 1, r = zr - zb;
        if (bh >= 2 && r >= 0 && r < bh && r >= Math.floor((fBc * bh) / fBw) && r < Math.floor(((fBc + 1) * bh) / fBw)) return P.timber;
      }
    }
    return fWall;
  }

  // Exposed part(s) of [a, b) not covered by the neighbour's column [0, hn)
  // or its floating segment [n0, n1); at most two intervals, into EXP.
  const EXP = new Int32Array(4);
  function expose(a, b, hn, n0, n1) {
    if (hn > a) a = hn;
    if (a >= b) return 0;
    if (n1 <= n0 || n1 <= a || n0 >= b) { EXP[0] = a; EXP[1] = b; return 1; }
    let c = 0;
    if (n0 > a) { EXP[0] = a; EXP[1] = n0; c = 1; }
    if (n1 < b) { EXP[c * 2] = n1; EXP[c * 2 + 1] = b; c++; }
    return c;
  }

  // One voxel in cell (i, j) at height z (flower box, door step), its faces
  // listed in `faces` (bits by face index).
  function cube(i, j, z, col, faces) {
    const X0 = wx(i), X1 = wx(i + 1), Z0 = wz(j), Z1 = wz(j + 1), z1 = z + 1;
    if (faces & 16) B.quad(X0, z1, Z0, X1, z1, Z0, X1, z1, Z1, X0, z1, Z1, 4, col);
    if (faces & 32) B.quad(X0, z, Z0, X0, z, Z1, X1, z, Z1, X1, z, Z0, 5, col);
    if (faces & 1) B.quad(X1, z, Z0, X1, z, Z1, X1, z1, Z1, X1, z1, Z0, 0, col);
    if (faces & 2) B.quad(X0, z, Z1, X0, z, Z0, X0, z1, Z0, X0, z1, Z1, 1, col);
    if (faces & 4) B.quad(X1, z, Z1, X0, z, Z1, X0, z1, Z1, X1, z1, Z1, 2, col);
    if (faces & 8) B.quad(X0, z, Z0, X1, z, Z0, X1, z1, Z0, X0, z1, Z0, 3, col);
  }
  // A voxel stuck onto face d of cell (i, j) at height z: in the neighbour
  // cell, if that's open there, without the face against the wall and the
  // side faces towards `prev` / `next` (more of the same along the wall).
  function onWall(i, j, d, z, col, prev, next, hn, n0, n1) {
    if (hn > z || (n1 > n0 && z >= n0 && z < n1)) return;
    const ai = d < 2 ? 0 : 1, fwd = ai ? 1 : 4, back = ai ? 2 : 8;
    let faces = 63 & ~(1 << (d ^ 1));
    if (hn === z) faces &= ~32;
    if (next) faces &= ~fwd;
    if (prev) faces &= ~back;
    cube(i + DI[d], j + DJ[d], z, col, faces);
  }
  // Runs of equal colour on one side face of a cell, into RUN as (z0, z1,
  // colour key): palette index | UPLIT | wall-normal override (wallNormal) << 9,
  // or | BARE_RUN for a deciduous crown.
  const BARE_RUN = 1 << 24;
  let RUN = new Int32Array(3 * 512);
  const push = (n, z0, z1, col) => {
    if (n * 3 + 3 > RUN.length) { const r = new Int32Array(RUN.length * 2); r.set(RUN); RUN = r; }
    RUN[n * 3] = z0; RUN[n * 3 + 1] = z1; RUN[n * 3 + 2] = col;
  };
  function cellRuns(i, j, d) {
    const k = j * N + i - OFF, ni = i + DI[d], nj = j + DJ[d];
    // n0, n1: the neighbour's floating segment unless it's a deciduous crown
    // (b0, b1: whichever it is).
    let hn = 0, n0 = 0, n1 = 0, b0 = 0, b1 = 0, hg = 0;
    if (ni >= 0 && nj >= 0 && ni < N && nj < NH) {
      const nk = nj * N + ni - OFF;
      hn = hg = h1(nk); b0 = canLo(nk); b1 = b0 ? ct[nk] : 0;
      if (!BARE[cc[nk]]) { n0 = b0; n1 = b1; }
      if (tile && top[nk] <= terr[nk]) hn = 0; // open ground: the wall shows down to its foot
    }
    let n = 0;
    // Tile walls go down to one voxel below their terr; tile ground has none.
    const foot = tile ? Math.max(0, terr[k] - 1) : 0;
    const ne = tile && top[k] <= terr[k] ? 0 : expose(foot, h1(k), hn, n0, n1);
    if (ne) {
      // Rotated walls: the wall's normal, except on roof steps.
      const wnv = wdir && wdir[k] && top[k] > terr[k] ? wallNormal(i, j, d, wdir[k]) : 0, wn = wnv << 9;
      facade(i, j, d, wnv);
      const key = wn ? (z) => sideColor(z) | (fNb && (z >= fEv || z === fTop - 1) ? 0 : wn) : sideColor;
      const e0 = EXP[0], e1 = EXP[1], e2 = EXP[2], e3 = EXP[3];
      for (let s = 0; s < ne; s++) {
        const z1 = s ? e3 : e1;
        let z = s ? e2 : e0;
        while (z < z1) {
          const col = key(z);
          let e = z + 1;
          while (e < z1 && key(e) === col) e++;
          push(n++, z, e, col);
          z = e;
        }
      }
      if (DETAIL && fF) {
        const ai = d < 2 ? 0 : 1, aj = 1 - ai, t = fT;
        // Flower box in front of the ground-floor window's sill row.
        if (fBoxM >= 0 && fBoxHash < BOX_SHARE && !fNearDoor && t + SILL + WIN_H <= fEv - 1) {
          onWall(i, j, d, t + SILL - 1, P.flower_box, fBoxM > 0, fBoxM < WIN_W - 1, hg, n0, n1);
        }
        // Step in front of the door, where the ground outside is level with
        // the house or one voxel lower.
        if (fDoor && hg <= t && hg >= t - 1) {
          onWall(i, j, d, hg, P.step, isDoor(i - ai, j - aj, d), isDoor(i + ai, j + aj, d), hg, n0, n1);
        }
      }
    }
    const c0 = canLo(k);
    if (c0) {
      const bare = BARE[cc[k]], nc = bare ? expose(c0, ct[k], hn, b0, b1) : expose(c0, ct[k], hn, n0, n1);
      for (let s = 0; s < nc; s++) push(n++, EXP[s * 2], EXP[s * 2 + 1], cc[k] | (bare ? BARE_RUN : 0));
    }
    return n;
  }

  // into: a builder to add to (house tiles of a chunk share one); then the
  // result is that builder's to finish.
  return function chunk(ci, cj, into = null) {
    B = into || newBuilder();
    const i0 = ci * CHUNK, j0 = cj * CHUNK;
    const w = Math.min(CHUNK, N - i0), h = Math.min(CHUNK, NH - j0);
    const keys = new Int32Array(w * h), used = new Uint8Array(w * h);

    // Tops of the ground/building column.
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const k = (j0 + y) * N + i0 + x - OFF;
      const hh = h1(k);
      keys[y * w + x] = (canLo(k) === hh && !BARE[cc[k]]) || (tile && top[k] <= terr[k]) ? -1 : hh * 256 + topColor(k);
    }
    greedy(keys, w, h, (x, y, ww, hh, key) => {
      const Y = key >> 8, X0 = wx(i0 + x), X1 = wx(i0 + x + ww), Z0 = wz(j0 + y), Z1 = wz(j0 + y + hh);
      B.quad(X0, Y, Z0, X1, Y, Z0, X1, Y, Z1, X0, Y, Z1, 4, key & 255);
    }, used);
    // Tops and bottoms of floating segments.
    for (let bottom = 0; bottom < 2; bottom++) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const k = (j0 + y) * N + i0 + x - OFF;
        const c0 = canLo(k);
        keys[y * w + x] = !c0 || (bottom && c0 <= h1(k)) ? -1 : (bottom ? c0 : ct[k]) * 256 + cc[k];
      }
      greedy(keys, w, h, (x, y, ww, hh, key) => {
        const Y = key >> 8, X0 = wx(i0 + x), X1 = wx(i0 + x + ww), Z0 = wz(j0 + y), Z1 = wz(j0 + y + hh);
        const ci = key & 255, wn = BARE[ci] ? BARE_WN : 0;
        if (bottom) B.quad(X0, Y, Z0, X0, Y, Z1, X1, Y, Z1, X1, Y, Z0, 5, ci, wn);
        else B.quad(X0, Y, Z0, X1, Y, Z0, X1, Y, Z1, X0, Y, Z1, 4, ci, wn);
      }, used);
    }

    // Side faces: per cell, runs of equal colour; identical runs on
    // neighbouring cells of the same face plane merge into one quad.
    let open = new Int32Array(4 * 512), next = new Int32Array(4 * 512), taken = new Uint8Array(512 * 4);
    for (let d = 0; d < 4; d++) {
      const alongI = d >= 2; // north/south faces line up along i
      const lines = alongI ? h : w, lineLen = alongI ? w : h;
      const emit = (line, s0, s1, z0, z1, c) => {
        const col = c & 255, face = c & 256 ? 6 | (d << 3) : d, wn = c & BARE_RUN ? BARE_WN : c >> 9;
        if (d === 0) { const X = wx(i0 + line + 1); B.quad(X, z0, wz(j0 + s0), X, z0, wz(j0 + s1), X, z1, wz(j0 + s1), X, z1, wz(j0 + s0), face, col, wn); }
        else if (d === 1) { const X = wx(i0 + line); B.quad(X, z0, wz(j0 + s1), X, z0, wz(j0 + s0), X, z1, wz(j0 + s0), X, z1, wz(j0 + s1), face, col, wn); }
        else if (d === 2) { const Z = wz(j0 + line + 1); B.quad(wx(i0 + s1), z0, Z, wx(i0 + s0), z0, Z, wx(i0 + s0), z1, Z, wx(i0 + s1), z1, Z, face, col, wn); }
        else { const Z = wz(j0 + line); B.quad(wx(i0 + s0), z0, Z, wx(i0 + s1), z0, Z, wx(i0 + s1), z1, Z, wx(i0 + s0), z1, Z, face, col, wn); }
      };
      for (let line = 0; line < lines; line++) {
        let no = 0;
        for (let s = 0; s < lineLen; s++) {
          const n = alongI ? cellRuns(i0 + s, j0 + line, d) : cellRuns(i0 + line, j0 + s, d);
          if (n > next.length / 4) next = new Int32Array(n * 8);
          if (no > taken.length) taken = new Uint8Array(no * 2);
          taken.fill(0, 0, no);
          for (let r = 0; r < n; r++) {
            const z0 = RUN[r * 3], z1 = RUN[r * 3 + 1], col = RUN[r * 3 + 2];
            let start = s;
            for (let o = 0; o < no; o++) {
              if (!taken[o] && open[o * 4] === z0 && open[o * 4 + 1] === z1 && open[o * 4 + 2] === col) { taken[o] = 1; start = open[o * 4 + 3]; break; }
            }
            next[r * 4] = z0; next[r * 4 + 1] = z1; next[r * 4 + 2] = col; next[r * 4 + 3] = start;
          }
          for (let o = 0; o < no; o++) if (!taken[o]) emit(line, open[o * 4 + 3], s, open[o * 4], open[o * 4 + 1], open[o * 4 + 2]);
          const t = open; open = next; next = t; no = n;
          if (open.length < next.length) next = new Int32Array(open.length);
        }
        for (let o = 0; o < no; o++) emit(line, open[o * 4 + 3], lineLen, open[o * 4], open[o * 4 + 1], open[o * 4 + 2]);
      }
    }
    return into ? null : B.finish();
  };
}

/** Coarse LOD levels: cells merged per side. Level 0 is the full grid. */
export const LOD_FACTORS = [1, 2, 4];

/**
 * f x f downsample of layer rows for a coarse LOD: rows [c0, c1) of the
 * (n / f)-cell grid, from a band of the fine grid (offset J0, which must hold
 * rows [c0 * f, c1 * f)). Each coarse cell takes its column values from one
 * of its fine cells: the one whose column top ranks at 30 % from the top
 * (2x2: the second highest), so a building or tree covering a good part of
 * the block survives and a lone cell doesn't; the floating segment likewise
 * by its top. The height is the rounded mean over the block's cells of the
 * same kind (building tops, or ground terrain), so sloped roofs and terrain
 * don't rise when the level switches. Of the facade flags only the windows
 * stay (they light up at night); doors, Fachwerk, shutters and flower boxes
 * are sub-pixel here. Building cells keep their wall direction (wdir).
 */
export function downsample(L, n, J0, c0, c1, f) {
  const m = n / f, rows = c1 - c0, OFF = J0 * n, ff = f * f, R = Math.floor(ff * 0.3);
  const out = {};
  for (const k of MESH_LAYERS) out[k] = new Uint8Array(rows * m);
  const { terr, top, eave, roof, wall, ground, flags, cb, ct, cc } = L;
  const wdir = L.wdir;
  const oT = out.terr, oTop = out.top, oE = out.eave, oR = out.roof, oW = out.wall, oG = out.ground, oF = out.flags, oD = out.wdir;
  const ks = new Int32Array(ff), hs = new Int32Array(ff), ord = new Int32Array(ff), cnt = new Uint8Array(256);
  const kb = new Uint8Array(ff); // the block's cells: building (top > terr)?
  // Most common value of a[k] over the block's cells with kb === b; dflt if
  // none. Thin lines (pitch markings, ridge caps, a solar panel) then fade
  // out instead of turning into a dotted pattern.
  const mode = (a, b, dflt) => {
    let best = dflt, bc = 0;
    for (let q = 0; q < ff; q++) {
      if (kb[q] !== b) continue;
      const v = a[ks[q]], c = ++cnt[v];
      if (c > bc || (c === bc && v === dflt)) { bc = c; best = v; }
    }
    for (let q = 0; q < ff; q++) cnt[a[ks[q]]] = 0;
    return best;
  };
  // Index into ks of the cell ranked R in hs (descending; ties keep order):
  // a stable insertion sort that only keeps the first R + 1.
  const ranked = () => {
    let m = 0;
    for (let q = 0; q < ff; q++) {
      const v = hs[q];
      if (m > R && hs[ord[R]] >= v) continue;
      let p = m > R ? R : m++;
      while (p > 0 && hs[ord[p - 1]] < v) { ord[p] = ord[p - 1]; p--; }
      ord[p] = q;
    }
    return ks[ord[R]];
  };
  for (let y = 0; y < rows; y++) {
    const j = (c0 + y) * f;
    for (let x = 0; x < m; x++) {
      const k0 = j * n + x * f - OFF;
      for (let b = 0, q = 0; b < f; b++) for (let a = 0; a < f; a++, q++) {
        const k = k0 + b * n + a, t = terr[k], u = top[k];
        ks[q] = k; hs[q] = t > u ? t : u; kb[q] = u > t ? 1 : 0;
      }
      const s = ranked(), o = y * m + x;
      const house = top[s] > terr[s] ? 1 : 0;
      // Mean height of the block's cells of the surviving kind, rounded half
      // to even: a 2x2 block across one roof step (mean x.5) would otherwise
      // always round up, and the roof would still rise.
      let hsum = 0, hn = 0;
      for (let q = 0; q < ff; q++) {
        if (kb[q] === house) { hsum += house ? top[ks[q]] : terr[ks[q]]; hn++; }
      }
      const hm = hsum / hn;
      let h = Math.round(hm);
      if (h - hm === 0.5 && h & 1) h--;
      if (house) {
        const t = Math.max(h, terr[s] + 1);
        oT[o] = terr[s]; oTop[o] = t; oE[o] = Math.min(eave[s], t);
        oR[o] = mode(roof, 1, roof[s]); oG[o] = ground[s];
        if (wdir) oD[o] = wdir[s];
      } else {
        oT[o] = h; oTop[o] = Math.min(top[s], h); oE[o] = eave[s];
        oR[o] = roof[s]; oG[o] = mode(ground, 0, ground[s]);
      }
      oW[o] = wall[s];
      oF[o] = flags[s] & FLAG_WINDOWS;
      let floating = false; // most blocks have no floating segment: skip the ranking
      for (let q = 0; q < ff; q++) if ((hs[q] = ct[ks[q]])) floating = true;
      if (floating) {
        const c = ranked();
        if (ct[c]) { out.cb[o] = cb[c]; out.ct[o] = ct[c]; out.cc[o] = cc[c]; }
      }
    }
  }
  return out;
}

/**
 * Full-detail world layers with the tiled houses taken out (they're drawn
 * from their house tiles instead): a copy of the band's layers in which every
 * marked cell (tile_lo/tile_hi) is open ground at its terr, coloured like
 * the nearest open ground (the world ground under a house is the photo's
 * roof colour), and the world's one-voxel eave overhangs of those houses are
 * gone (the tiles have their own). rows = rows in the band, of which only
 * [r0, r1) hold the ground and floating layers (bandFor's S0, S1). Returns L
 * itself if nothing is marked.
 */
export function untile(L, n, rows, r0 = 0, r1 = rows) {
  const lo = L.tile_lo, hi = L.tile_hi, { terr, top, cb, ct } = L, len = rows * n, k0 = r0 * n, k1 = r1 * n;
  let any = false, nm = 0;
  for (let k = 0; k < len; k++) if (lo[k] | hi[k]) { any = true; if (k >= k0 && k < k1) nm++; }
  if (!any) return L;
  const out = { ...L, top: top.slice(), flags: L.flags.slice(), ground: L.ground.slice(), ct: ct.slice() };
  for (let k = 0; k < len; k++) if (lo[k] | hi[k]) { out.top[k] = 0; out.flags[k] = 0; }
  // Ground and overhangs only where the band holds them (rows [r0, r1)).
  const marked = new Int32Array(nm);
  for (let k = k0, q = 0; k < k1; k++) if (lo[k] | hi[k]) marked[q++] = k;
  const g = out.ground, state = new Uint8Array(len); // 1: marked, ground not set yet; 2: queued
  for (const k of marked) { g[k] = 0; state[k] = 1; }
  // Overhangs: one-voxel slabs on free cells next to a marked cell whose roof
  // top they hang from (pipeline overhangs()).
  for (const k of marked) {
    const i = k % n, j = (k - i) / n;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const ii = i + a, jj = j + b, m = jj * n + ii;
      if ((a || b) && ii >= 0 && jj >= 0 && ii < n && jj < rows && ct[m] && ct[m] - cb[m] === 1 && !top[m] && !state[m] && top[k] === ct[m]) out.ct[m] = 0;
    }
  }
  // Ground: grown in from the open cells around, a ring at a time (breadth
  // first); each cell takes the first coloured open or untiled neighbour of
  // the rings before it, in DI/DJ order.
  const D = [1, -1, n, -n];
  const pick = (k) => {
    const i = k % n;
    for (let d = 0; d < 4; d++) {
      const m = k + D[d];
      if (m < 0 || m >= len || (d === 0 && i === n - 1) || (d === 1 && i === 0)) continue;
      if (g[m] && !state[m] && (lo[m] | hi[m] || top[m] <= terr[m])) return g[m];
    }
    return 0;
  };
  let ring = new Int32Array(nm), next = new Int32Array(nm), rn = 0;
  const col = new Uint8Array(nm);
  for (const k of marked) if (pick(k)) ring[rn++] = k;
  for (let pass = 0; rn && pass < 64; pass++) {
    for (let q = 0; q < rn; q++) col[q] = pick(ring[q]);
    for (let q = 0; q < rn; q++) { g[ring[q]] = col[q]; state[ring[q]] = 0; }
    let nn = 0;
    for (let q = 0; q < rn; q++) {
      const k = ring[q], i = k % n;
      for (let d = 0; d < 4; d++) {
        const m = k + D[d];
        if (m < 0 || m >= len || (d === 0 && i === n - 1) || (d === 1 && i === 0) || state[m] !== 1) continue;
        state[m] = 2;
        next[nn++] = m;
      }
    }
    for (let q = 0; q < nn; q++) state[next[q]] = 1;
    [ring, next] = [next, ring];
    rn = nn;
  }
  return out;
}

/**
 * Vertices of house tiles: the column mesher's quads in tile-local units
 * (X = tile i, Z = -tile j, see makeMesher's tile mode), turned and moved
 * to where the tile stands. Float32x4 position (x, y, z, wall-normal override
 * as in Builder: side faces get their real, turned direction, so a wall
 * lights as its own plane; tops and bottoms 0), Uint8x4 colour as in
 * Builder (face index in the tile frame), and Int16x4 "lpos": the local
 * corner plus the tile origin rounded to whole cells, which the shader's
 * per-voxel shading and edge lines use instead of the world position (it
 * also seeds the lit-window hash). 28 bytes per vertex.
 */
export class TileBuilder {
  constructor(palette, glow, n, snow = null) {
    this.palette = palette;
    this.glow = glow;
    this.snow = snow;
    this.n = n;
    this.cap = 1 << 13;
    this.pos = new Float32Array(this.cap * 4);
    this.loc = new Int16Array(this.cap * 4);
    this.col = new Uint8Array(this.cap * 4);
    this.vn = 0;
  }
  /** Tile {x, y, a, w, h} (meta.tiles) that the next quads belong to. */
  setTile(t) {
    const a = (t.a * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    // Viewer X = wi - n/2, Z = n/2 - wj, with world cell (wi, wj) =
    // (x, y) + ti (c, s) + tj (-s, c) and ti = X, tj = -Z (local).
    this.m = [c, s, t.x - this.n / 2, -s, c, this.n / 2 - t.y];
    this.oi = Math.round(t.x); this.oj = Math.round(t.y);
    this.wn = FACE_ANGLE.map((f) => 1 + (Math.round(((f + a) / (2 * Math.PI)) * 4096) & 4095));
  }
  grow() {
    this.cap *= 2;
    const p = new Float32Array(this.cap * 4); p.set(this.pos); this.pos = p;
    const l = new Int16Array(this.cap * 4); l.set(this.loc); this.loc = l;
    const c = new Uint8Array(this.cap * 4); c.set(this.col); this.col = c;
  }
  quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, face, ci) {
    if (this.vn + 4 > this.cap) this.grow();
    const rgb = this.palette[ci] || [255, 0, 255];
    const [m0, m1, m2, m3, m4, m5] = this.m, oi = this.oi, oj = this.oj;
    const wn = face < 4 ? this.wn[face] : face === 4 && this.snow ? -this.snow[ci] : 0;
    const a = face | (this.glow(ci, ax + oi, ay, az - oj) << 3); // first corner, as in Builder
    const pos = this.pos, loc = this.loc, col = this.col;
    let o = this.vn * 4;
    const v = (x, y, z) => {
      pos[o] = m2 + x * m0 + z * m1; pos[o + 1] = y; pos[o + 2] = m5 + x * m3 + z * m4; pos[o + 3] = wn;
      loc[o] = x + oi; loc[o + 1] = y; loc[o + 2] = z - oj; loc[o + 3] = 0;
      col[o] = rgb[0]; col[o + 1] = rgb[1]; col[o + 2] = rgb[2]; col[o + 3] = a;
      o += 4;
    };
    v(ax, ay, az); v(bx, by, bz); v(cx, cy, cz); v(dx, dy, dz);
    this.vn += 4;
  }
  /** -> { pos, loc, col, quads, box, sphere } (see Builder.finish), or null. */
  finish() {
    const v = this.vn;
    if (!v) return null;
    const pos = this.pos.slice(0, v * 4);
    return { pos, loc: this.loc.slice(0, v * 4), col: this.col.slice(0, v * 4), quads: v / 4, ...bounds(pos, v) };
  }
}

/** World chunk [ci, cj] of a tile: the one its centre is in (nc chunks a side). */
export function tileChunk(t, CHUNK, nc) {
  const a = (t.a * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const x = t.x + (t.w / 2) * c - (t.h / 2) * s, y = t.y + (t.w / 2) * s + (t.h / 2) * c;
  const cl = (v) => Math.max(0, Math.min(nc - 1, Math.floor(v / CHUNK)));
  return [cl(x), cl(y)];
}

/**
 * A house tile's layers (w x h, names = meta.tile_layers, from bytes at
 * off) at LOD level `level`: as stored at level 0; at the coarse levels
 * downsampled f x f like the world (downsample), after padding to whole
 * blocks (open ground, the edge's terr). -> { L, w, h } in cells of that level.
 */
export function tileLayers(t, bytes, names, level) {
  const { w, h } = t, wh = w * h, f = LOD_FACTORS[level], L = {};
  names.forEach((k, q) => (L[k] = bytes.subarray(t.off + q * wh, t.off + (q + 1) * wh)));
  if (f === 1) return { L, w, h };
  const W = Math.ceil(w / f) * f, H = Math.ceil(h / f) * f, P = {};
  for (const k of names) {
    const a = new Uint8Array(W * H);
    for (let j = 0; j < H; j++) {
      if (k === "terr") for (let i = 0; i < W; i++) a[j * W + i] = L.terr[Math.min(j, h - 1) * w + Math.min(i, w - 1)];
      else if (j < h) a.set(L[k].subarray(j * w, (j + 1) * w), j * W);
    }
    P[k] = a;
  }
  return { L: downsample(P, W, 0, 0, H / f, f), w: W / f, h: H / f };
}

/**
 * House tile meshes per world chunk and LOD level: tiles = [{x, y, a, w, h,
 * off}] (meta.tiles entries plus the byte offset of their layers in bytes,
 * laid out like meta.tile_data), names = meta.tile_layers. -> chunk(ci, cj,
 * level): one merged TileBuilder.finish() of the tiles whose centre is in that
 * chunk, or null. Coarse levels mesh the downsampled tiles (tileLayers), with
 * the world's coarse rules (only the window flag, roof steps lit like tops at
 * 4 x 4).
 */
export function tileMesher(tiles, bytes, names, { n, U, palette, pal }) {
  const CHUNK = chunkSize(U), nc = Math.ceil(n / CHUNK), glow = glowClasser(pal), snow = snowClasser(pal), byChunk = new Map();
  for (const t of tiles) {
    const key = tileChunk(t, CHUNK, nc).join(",");
    if (!byChunk.has(key)) byChunk.set(key, []);
    byChunk.get(key).push(t);
  }
  return (ci, cj, level = 0) => {
    const list = byChunk.get(`${ci},${cj}`);
    if (!list) return null;
    const B = new TileBuilder(palette, glow, n, snow), S = LOD_FACTORS[level];
    for (const t of list) {
      const { L, w, h } = tileLayers(t, bytes, names, level);
      B.setTile(t);
      makeMesher(L, pal, null, Math.max(w, h), { n: w, nh: h, U, S, tile: true })(0, 0, B);
    }
    return B.finish();
  };
}

/** Rows of halo a band needs: the facade walk (terr/top/flags) and the rest. */
const bandHalo = (U) => [wallCap(U) + 4, 4];

/**
 * Copy of the layer rows that meshing chunk rows [r0, r1) needs (at every
 * LOD), as standalone arrays to transfer to a worker: rows [J0, J1) of
 * every layer, indexed (j - J0) * n + i. Only terr/top/flags get the long
 * facade-walk halo filled; the other layers just the few rows around the
 * band that the neighbour faces and the downsampling look at.
 */
export function bandFor(L, n, U, r0, r1, extra = []) {
  const [H, h] = bandHalo(U);
  const J0 = Math.max(0, r0 - H), J1 = Math.min(n, r1 + H);
  const layers = {};
  for (const k of [...MESH_LAYERS, ...extra]) {
    if (!L[k]) continue; // optional layer missing from an older build
    const walk = WALK_LAYERS.includes(k);
    const lo = walk ? J0 : Math.max(0, r0 - h), hi = walk ? J1 : Math.min(n, r1 + h);
    const a = new Uint8Array((J1 - J0) * n);
    a.set(L[k].subarray(lo * n, hi * n), (lo - J0) * n);
    layers[k] = a;
  }
  // S0, S1: the band rows the short-halo layers (and the tile markers) fill.
  return { J0, J1, S0: Math.max(0, r0 - h) - J0, S1: Math.min(n, r1 + h) - J0, layers };
}

/**
 * Chunk mesher for one band (bandFor) at LOD level (index into
 * LOD_FACTORS): -> chunk(ci, cj) for the chunks of that band, in the same
 * chunk grid at every level (a coarse chunk covers the same ground).
 */
export function bandMesher(band, level, { n, U, palette, pal }) {
  const f = LOD_FACTORS[level], CHUNK = chunkSize(U);
  const glow = glowClasser(pal), snow = snowClasser(pal);
  const newBuilder = () => new Builder(palette, glow, snow);
  // House tiles draw the marked houses at every level (tileMesher).
  const L = band.layers.tile_lo && band.layers.tile_hi ? (band.untiled ??= untile(band.layers, n, band.J1 - band.J0, band.S0, band.S1)) : band.layers;
  if (f === 1) return makeMesher(L, pal, newBuilder, CHUNK, { n, U, J0: band.J0 });
  const c0 = Math.ceil(band.J0 / f), c1 = band.J1 === n ? n / f : Math.floor(band.J1 / f);
  const CL = downsample(L, n, band.J0, c0, c1, f);
  return makeMesher(CL, pal, newBuilder, CHUNK / f, { n: n / f, U, J0: c0, S: f });
}

/** Whether the coarse LODs fit this grid (whole coarse cells per chunk). */
export const lodOk = (n, U) => LOD_FACTORS.every((f) => n % f === 0 && chunkSize(U) % f === 0);
