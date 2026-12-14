// Voxel meshing core, shared by the mesh workers (mesh-worker.js) and the
// main thread (mesher.js). No three.js and no module state: everything comes
// in as arguments, so it runs the same in a worker, which never sees
// initGrid().

// Face index, shared by the mesher, the vertex encoding and the shader:
// 0 = east (+i, +X), 1 = west, 2 = north (+j, -Z), 3 = south, 4 = up, 5 = down.
// Matches the door direction in the flags layer.
const DI = [1, -1, 0, 0], DJ = [0, 0, 1, -1];
const FLAG_WINDOWS = 1, FLAG_FACHWERK = 2, FLAG_DOOR = 4;

/** Layers the chunk mesher reads. */
export const MESH_LAYERS = ["terr", "top", "eave", "roof", "wall", "ground", "flags", "cb", "ct", "cc"];
/** Layers whose facade walk (isHouse) reaches up to wallCap(U) cells along a wall. */
export const WALK_LAYERS = ["terr", "top", "flags"];
/** Longest wall the facade pattern measures, in cells. */
export const wallCap = (U) => Math.round(60 * U);
/** Chunk edge in cells. */
export const chunkSize = (U) => Math.max(64, Math.round(128 * U));

// Colour alpha byte = face index (low 3 bits) | glow class << 3. Glow classes
// light up at night in the shader: 1..30 = a window, lit if its class is
// below the hour's lit fraction (one random class per window quad), 31 = a
// street lamp (always on at night). Face index 6 = a side face that's lit
// like a top face, its real face index (0..3) in place of the glow class
// (coarse LOD roof steps, see makeMesher).
export const GLOW_LAMP = 31;
export function glowClasser(P) {
  return (ci, x, y, z) => {
    if (ci === P.lamp) return GLOW_LAMP;
    if (ci !== P.window) return 0;
    return 1 + ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0) % 30;
  };
}

// Compact vertices: Int16x4 position (voxel corners are integers, |x| <= N/2)
// and Uint8x4 colour whose 4th byte is the face index; the shader derives the
// normal from it, so there is no normal attribute. 12 bytes per vertex, all
// 4-byte aligned. Every geometry shares one index buffer (mesher.js).
export class Builder {
  constructor(palette, glow) {
    this.palette = palette;
    this.glow = glow;
    this.cap = 1 << 14;
    this.pos = new Int16Array(this.cap * 4);
    this.col = new Uint8Array(this.cap * 4);
    this.vn = 0;
  }
  grow() {
    this.cap *= 2;
    const p = new Int16Array(this.cap * 4); p.set(this.pos); this.pos = p;
    const c = new Uint8Array(this.cap * 4); c.set(this.col); this.col = c;
  }
  // Corners a, b, c, d counter-clockwise seen from the front.
  quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, face, ci) {
    if (this.vn + 4 > this.cap) this.grow();
    const rgb = this.palette[ci] || [255, 0, 255];
    const pos = this.pos, col = this.col;
    // Face 6 = a side face lit like a top (direction in the glow bits, no glow).
    const a = face < 6 ? face | (this.glow(ci, ax + cx, ay + cy, az + cz) << 3) : face;
    let o = this.vn * 4;
    pos[o] = ax; pos[o + 1] = ay; pos[o + 2] = az;
    pos[o + 4] = bx; pos[o + 5] = by; pos[o + 6] = bz;
    pos[o + 8] = cx; pos[o + 9] = cy; pos[o + 10] = cz;
    pos[o + 12] = dx; pos[o + 13] = dy; pos[o + 14] = dz;
    for (let v = 0; v < 4; v++, o += 4) {
      col[o] = rgb[0]; col[o + 1] = rgb[1]; col[o + 2] = rgb[2]; col[o + 3] = a;
    }
    this.vn += 4;
  }
  /** -> { pos, col, quads, box: [x0, y0, z0, x1, y1, z1], sphere: [cx, cy, cz, r] }
   *  (bounds as three.js computes them), or null if empty. */
  finish() {
    const v = this.vn;
    if (!v) return null;
    const pos = this.pos.slice(0, v * 4), col = this.col.slice(0, v * 4);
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
    return { pos, col, quads: v / 4, box: [x0, y0, z0, x1, y1, z1], sphere: [cx, cy, cz, Math.sqrt(r2)] };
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
 * cells; S the cell size in world units (1, or 2 / 4 for the coarse LODs,
 * whose heights stay in voxels). U = voxels per metre (vertical facade
 * sizes; the horizontal ones use cells per metre, U / S).
 * Returns chunk(ci, cj) -> Builder.finish() result.
 */
export function makeMesher(L, P, newBuilder, CHUNK, { n: N, U, J0 = 0, S = 1 }) {
  const { terr, top, eave, roof, wall, ground, flags, cb, ct, cc } = L;
  const OFF = J0 * N, HALF = (N * S) / 2, UH = U / S;
  // Coarsest level: the step faces of a roof are lit like its top. Its steps
  // are 4 cells wide and would show as bright and dark bands, where the
  // other levels' steps are about a pixel and blend. Marked in the run colour.
  const UPLIT = S >= 4 ? 256 : 0;
  const wx = (i) => i * S - HALF, wz = (j) => HALF - j * S;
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

  const h1 = (k) => (terr[k] > top[k] ? terr[k] : top[k]);
  // Floating segment (tree canopy, eave overhang), clipped so it never
  // overlaps the ground/building column; returns its bottom or 0 if none.
  const canLo = (k) => {
    if (!ct[k]) return 0;
    const a = Math.max(cb[k], h1(k));
    return ct[k] > a ? a : 0;
  };
  const isBuilding = (i, j) => i >= 0 && j >= 0 && i < N && j < N && top[j * N + i - OFF] > terr[j * N + i - OFF];
  const isHouse = (i, j) => i >= 0 && j >= 0 && i < N && j < N && flags[j * N + i - OFF] !== 0 && top[j * N + i - OFF] > terr[j * N + i - OFF];

  function topColor(k) {
    return top[k] > terr[k] ? roof[k] : ground[k] || P.grass1;
  }

  // ---- facade context of one side face of a column, set by facade()
  let fK, fT, fTop, fEv, fF, fWall, fRoof, fNb, fDoor, fNearDoor, fWin, fPost, fBrace, fBc, fBw, fAttic;
  function facade(i, j, d) {
    const k = j * N + i - OFF;
    fK = k; fT = terr[k]; fTop = top[k]; fEv = eave[k]; fF = flags[k]; fWall = wall[k]; fRoof = roof[k];
    fNb = isBuilding(i + DI[d], j + DJ[d]);
    if (!fF) return;
    fDoor = (fF & FLAG_DOOR) !== 0 && ((fF >> 3) & 3) === d;
    // Where along the wall are we? Walk through the house in both directions
    // (through its cells, not just this exposed face, so stepped diagonal
    // walls still get a pattern).
    const ai = d < 2 ? 0 : 1, aj = d < 2 ? 1 : 0;
    let back = 0, fwd = 0;
    while (back < WALL_CAP && isHouse(i - ai * (back + 1), j - aj * (back + 1))) back++;
    while (fwd < WALL_CAP && isHouse(i + ai * (fwd + 1), j + aj * (fwd + 1))) fwd++;
    const p = back, len = back + fwd + 1;
    // No ground-floor window squeezed in right beside a door.
    fNearDoor = fDoor;
    for (let s = 1; s <= WIN_W && !fNearDoor; s++) {
      for (const sg of [-1, 1]) {
        const ii = i + sg * s * ai, jj = j + sg * s * aj;
        if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
        const g = flags[jj * N + ii - OFF];
        if ((g & FLAG_DOOR) && ((g >> 3) & 3) === d) fNearDoor = true;
      }
    }
    // Bays of PITCH voxels, centred on the wall, each with a window in the
    // middle. Fachwerk walls keep a braced panel at each end.
    const fw = (fF & FLAG_FACHWERK) !== 0;
    let lo = 0, hi = len - 1;
    if (fw && FINE && hi - lo - 2 * BRACE >= PITCH) { lo = BRACE; hi = len - 1 - BRACE; }
    const nb = Math.floor((hi - lo) / PITCH);
    const off = lo + ((hi - lo - nb * PITCH) >> 1);
    const q = p - off, m = ((q % PITCH) + PITCH) % PITCH;
    const inBays = q >= 0 && q < nb * PITCH;
    fWin = inBays && m >= WIN_A && m < WIN_A + WIN_W;
    fAttic = Math.abs(2 * p - (len - 1)) < WIN_W && len >= 3;
    fPost = false; fBrace = false;
    if (fw) {
      fPost = p === 0 || p === len - 1 || (q >= 0 && q <= nb * PITCH && m === 0 && (q / PITCH) % POST_BAYS === 0) || (lo > 0 && (p === lo || p === hi));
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
    if (!fF) return fWall;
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

  // Runs of equal colour on one side face of a cell, into RUN as (z0, z1, colour).
  let RUN = new Int32Array(3 * 512);
  const push = (n, z0, z1, col) => {
    if (n * 3 + 3 > RUN.length) { const r = new Int32Array(RUN.length * 2); r.set(RUN); RUN = r; }
    RUN[n * 3] = z0; RUN[n * 3 + 1] = z1; RUN[n * 3 + 2] = col;
  };
  function cellRuns(i, j, d) {
    const k = j * N + i - OFF, ni = i + DI[d], nj = j + DJ[d];
    let hn = 0, n0 = 0, n1 = 0;
    if (ni >= 0 && nj >= 0 && ni < N && nj < N) {
      const nk = nj * N + ni - OFF;
      hn = h1(nk); n0 = canLo(nk); n1 = n0 ? ct[nk] : 0;
    }
    let n = 0;
    const ne = expose(0, h1(k), hn, n0, n1);
    if (ne) {
      facade(i, j, d);
      const e0 = EXP[0], e1 = EXP[1], e2 = EXP[2], e3 = EXP[3];
      for (let s = 0; s < ne; s++) {
        const z1 = s ? e3 : e1;
        let z = s ? e2 : e0;
        while (z < z1) {
          const col = sideColor(z);
          let e = z + 1;
          while (e < z1 && sideColor(e) === col) e++;
          push(n++, z, e, col);
          z = e;
        }
      }
    }
    const c0 = canLo(k);
    if (c0) {
      const nc = expose(c0, ct[k], hn, n0, n1);
      for (let s = 0; s < nc; s++) push(n++, EXP[s * 2], EXP[s * 2 + 1], cc[k]);
    }
    return n;
  }

  return function chunk(ci, cj) {
    const B = newBuilder();
    const i0 = ci * CHUNK, j0 = cj * CHUNK;
    const w = Math.min(CHUNK, N - i0), h = Math.min(CHUNK, N - j0);
    const keys = new Int32Array(w * h), used = new Uint8Array(w * h);

    // Tops of the ground/building column.
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const k = (j0 + y) * N + i0 + x - OFF;
      const hh = h1(k);
      keys[y * w + x] = canLo(k) === hh ? -1 : hh * 256 + topColor(k);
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
        if (bottom) B.quad(X0, Y, Z0, X0, Y, Z1, X1, Y, Z1, X1, Y, Z0, 5, key & 255);
        else B.quad(X0, Y, Z0, X1, Y, Z0, X1, Y, Z1, X0, Y, Z1, 4, key & 255);
      }, used);
    }

    // Side faces: per cell, runs of equal colour; identical runs on
    // neighbouring cells of the same face plane merge into one quad.
    let open = new Int32Array(4 * 512), next = new Int32Array(4 * 512), taken = new Uint8Array(512 * 4);
    for (let d = 0; d < 4; d++) {
      const alongI = d >= 2; // north/south faces line up along i
      const lines = alongI ? h : w, lineLen = alongI ? w : h;
      const emit = (line, s0, s1, z0, z1, c) => {
        const col = c & 255, face = c & 256 ? 6 | (d << 3) : d;
        if (d === 0) { const X = wx(i0 + line + 1); B.quad(X, z0, wz(j0 + s0), X, z0, wz(j0 + s1), X, z1, wz(j0 + s1), X, z1, wz(j0 + s0), face, col); }
        else if (d === 1) { const X = wx(i0 + line); B.quad(X, z0, wz(j0 + s1), X, z0, wz(j0 + s0), X, z1, wz(j0 + s0), X, z1, wz(j0 + s1), face, col); }
        else if (d === 2) { const Z = wz(j0 + line + 1); B.quad(wx(i0 + s1), z0, Z, wx(i0 + s0), z0, Z, wx(i0 + s0), z1, Z, wx(i0 + s1), z1, Z, face, col); }
        else { const Z = wz(j0 + line); B.quad(wx(i0 + s0), z0, Z, wx(i0 + s1), z0, Z, wx(i0 + s1), z1, Z, wx(i0 + s0), z1, Z, face, col); }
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
    return B.finish();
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
 * stay (they light up at night); doors and Fachwerk are sub-pixel here.
 */
export function downsample(L, n, J0, c0, c1, f) {
  const m = n / f, rows = c1 - c0, OFF = J0 * n, ff = f * f, R = Math.floor(ff * 0.3);
  const out = {};
  for (const k of MESH_LAYERS) out[k] = new Uint8Array(rows * m);
  const { terr, top, eave, roof, wall, ground, flags, cb, ct, cc } = L;
  const ks = new Int32Array(ff), hs = new Int32Array(ff), ord = new Int32Array(ff), cnt = new Uint8Array(256);
  // Most common value of a[k] over the block's cells with (top > terr) === b;
  // dflt if none. Thin lines (pitch markings, ridge caps, a solar panel)
  // then fade out instead of turning into a dotted pattern.
  const mode = (a, b, dflt) => {
    let best = dflt, bc = 0;
    for (let q = 0; q < ff; q++) {
      const k = ks[q];
      if ((top[k] > terr[k]) !== b) continue;
      const c = ++cnt[a[k]];
      if (c > bc || (c === bc && a[k] === dflt)) { bc = c; best = a[k]; }
    }
    for (let q = 0; q < ff; q++) cnt[a[ks[q]]] = 0;
    return best;
  };
  // Index into ks of the cell ranked R in hs (descending; ties keep order).
  const ranked = () => {
    for (let q = 0; q < ff; q++) {
      let p = q;
      while (p > 0 && hs[ord[p - 1]] < hs[q]) { ord[p] = ord[p - 1]; p--; }
      ord[p] = q;
    }
    return ks[ord[R]];
  };
  for (let y = 0; y < rows; y++) {
    const j = (c0 + y) * f;
    for (let x = 0; x < m; x++) {
      const k0 = j * n + x * f - OFF;
      for (let b = 0, q = 0; b < f; b++) for (let a = 0; a < f; a++, q++) {
        const k = k0 + b * n + a;
        ks[q] = k; hs[q] = terr[k] > top[k] ? terr[k] : top[k];
      }
      const s = ranked(), o = y * m + x;
      const house = top[s] > terr[s];
      // Mean height of the block's cells of the surviving kind, rounded half
      // to even: a 2x2 block across one roof step (mean x.5) would otherwise
      // always round up, and the roof would still rise.
      let hsum = 0, hn = 0;
      for (let q = 0; q < ff; q++) {
        const k = ks[q];
        if ((top[k] > terr[k]) === house) { hsum += house ? top[k] : terr[k]; hn++; }
      }
      const hm = hsum / hn;
      let h = Math.round(hm);
      if (h - hm === 0.5 && h & 1) h--;
      if (house) {
        const t = Math.max(h, terr[s] + 1);
        out.terr[o] = terr[s]; out.top[o] = t; out.eave[o] = Math.min(eave[s], t);
      } else {
        out.terr[o] = h; out.top[o] = Math.min(top[s], h); out.eave[o] = eave[s];
      }
      out.roof[o] = house ? mode(roof, true, roof[s]) : roof[s];
      out.wall[o] = wall[s];
      out.ground[o] = house ? ground[s] : mode(ground, false, ground[s]);
      out.flags[o] = flags[s] & FLAG_WINDOWS;
      for (let q = 0; q < ff; q++) hs[q] = ct[ks[q]];
      const c = ranked();
      if (ct[c]) { out.cb[o] = cb[c]; out.ct[o] = ct[c]; out.cc[o] = cc[c]; }
    }
  }
  return out;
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
export function bandFor(L, n, U, r0, r1) {
  const [H, h] = bandHalo(U);
  const J0 = Math.max(0, r0 - H), J1 = Math.min(n, r1 + H);
  const layers = {};
  for (const k of MESH_LAYERS) {
    const walk = WALK_LAYERS.includes(k);
    const lo = walk ? J0 : Math.max(0, r0 - h), hi = walk ? J1 : Math.min(n, r1 + h);
    const a = new Uint8Array((J1 - J0) * n);
    a.set(L[k].subarray(lo * n, hi * n), (lo - J0) * n);
    layers[k] = a;
  }
  return { J0, J1, layers };
}

/**
 * Chunk mesher for one band (bandFor) at LOD level (index into
 * LOD_FACTORS): -> chunk(ci, cj) for the chunks of that band, in the same
 * chunk grid at every level (a coarse chunk covers the same ground).
 */
export function bandMesher(band, level, { n, U, palette, pal }) {
  const f = LOD_FACTORS[level], CHUNK = chunkSize(U);
  const glow = glowClasser(pal);
  const newBuilder = () => new Builder(palette, glow);
  if (f === 1) return makeMesher(band.layers, pal, newBuilder, CHUNK, { n, U, J0: band.J0 });
  const c0 = Math.ceil(band.J0 / f), c1 = band.J1 === n ? n / f : Math.floor(band.J1 / f);
  const CL = downsample(band.layers, n, band.J0, c0, c1, f);
  return makeMesher(CL, pal, newBuilder, CHUNK / f, { n: n / f, U, J0: c0, S: f });
}

/** Whether the coarse LODs fit this grid (whole coarse cells per chunk). */
export const lodOk = (n, U) => LOD_FACTORS.every((f) => n % f === 0 && chunkSize(U) % f === 0);
