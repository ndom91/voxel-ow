// Voxel meshing: the column grid in chunks, the sparse props, and the
// hand-made models (meta.models), all greedy-merged into compact geometry
// for the shared voxel material (material.js).
import { BufferAttribute, BufferGeometry } from "three";
import { gunzip, base64Bytes } from "../core/data.js";
import { N, U, vox, wx, wz } from "../core/grid.js";

// Face index, shared by the mesher, the vertex encoding and the shader:
// 0 = east (+i, +X), 1 = west, 2 = north (+j, -Z), 3 = south, 4 = up, 5 = down.
// Matches the door direction in the flags layer.
const DI = [1, -1, 0, 0], DJ = [0, 0, 1, -1];
const FLAG_WINDOWS = 1, FLAG_FACHWERK = 2, FLAG_DOOR = 4;

// Colour alpha byte = face index (low 3 bits) | glow class << 3. Glow classes
// light up at night in the shader: 1..30 = a window, lit if its class is
// below the hour's lit fraction (one random class per window quad), 31 = a
// street lamp (always on at night).
export const GLOW_LAMP = 31;
function glowClasser(P) {
  return (ci, x, y, z) => {
    if (ci === P.lamp) return GLOW_LAMP;
    if (ci !== P.window) return 0;
    return 1 + ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0) % 30;
  };
}

// Compact vertices: Int16x4 position (voxel corners are integers, |x| <= N/2)
// and Uint8x4 colour whose 4th byte is the face index; the shader derives the
// normal from it, so there is no normal attribute. 12 bytes per vertex, all
// 4-byte aligned. Every geometry shares one index buffer (see shareIndex).
class Builder {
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
    const a = face | (this.glow(ci, ax + cx, ay + cy, az + cz) << 3);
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
  geometry() {
    if (!this.vn) return null;
    const g = new BufferGeometry();
    const v = this.vn;
    g.setAttribute("position", new BufferAttribute(this.pos.slice(0, v * 4), 4));
    g.setAttribute("color", new BufferAttribute(this.col.slice(0, v * 4), 4, true));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    g.userData.quads = v / 4;
    return g;
  }
}

// All quads use the same index pattern, so one index buffer (sized for the
// largest geometry) serves every mesh, each drawing only its own range. The
// CPU copies of the vertex arrays are dropped once they're on the GPU.
function shareIndex(geoms) {
  const maxQ = Math.max(0, ...geoms.map((g) => g.userData.quads));
  const idx = maxQ * 4 > 65535 ? new Uint32Array(maxQ * 6) : new Uint16Array(maxQ * 6);
  for (let k = 0; k < maxQ; k++) {
    const b = k * 4, o = k * 6;
    idx[o] = b; idx[o + 1] = b + 1; idx[o + 2] = b + 2; idx[o + 3] = b; idx[o + 4] = b + 2; idx[o + 5] = b + 3;
  }
  const index = new BufferAttribute(idx, 1);
  function free() { this.array = null; }
  for (const g of geoms) {
    g.setIndex(index);
    g.setDrawRange(0, g.userData.quads * 6);
    g.attributes.position.onUpload(free);
    g.attributes.color.onUpload(free);
  }
  return idx.byteLength;
}

function greedy(keys, w, h, emit, used = new Uint8Array(w * h)) {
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

function makeMesher(L, P, newBuilder, CHUNK) {
  const { terr, top, eave, roof, wall, ground, flags, cb, ct, cc } = L;

  // Facade pattern sizes in metres, as whole voxels.
  const STOREY = vox(3);
  const SILL = vox(0.9);
  const WIN_H = Math.max(1, Math.floor(1.5 * U + 1e-6));
  const WIN_W = vox(1);
  const PITCH = Math.max(WIN_W + 2, Math.round(2.5 * U));
  const WIN_A = Math.ceil((PITCH - WIN_W) / 2); // window offset inside a bay
  const DOOR_H = vox(2);
  const BRACE = vox(2); // Fachwerk: braced panel at each end of a wall
  // Below 0.5 m voxels a full frame is mostly timber; thin it out.
  const FINE = U >= 2;
  const POST_BAYS = FINE ? 1 : 2;
  const ATTIC = vox(1); // attic window: this far above the eave, WIN_W square-ish
  const ATTIC_H = Math.max(1, Math.round(WIN_H / 2));
  const WALL_CAP = Math.round(60 * U); // longest wall we bother measuring

  const h1 = (k) => (terr[k] > top[k] ? terr[k] : top[k]);
  // Floating segment (tree canopy, eave overhang), clipped so it never
  // overlaps the ground/building column; returns its bottom or 0 if none.
  const canLo = (k) => {
    if (!ct[k]) return 0;
    const a = Math.max(cb[k], h1(k));
    return ct[k] > a ? a : 0;
  };
  const isBuilding = (i, j) => i >= 0 && j >= 0 && i < N && j < N && top[j * N + i] > terr[j * N + i];
  const isHouse = (i, j) => i >= 0 && j >= 0 && i < N && j < N && flags[j * N + i] !== 0 && top[j * N + i] > terr[j * N + i];

  function topColor(k) {
    return top[k] > terr[k] ? roof[k] : ground[k] || P.grass1;
  }

  // ---- facade context of one side face of a column, set by facade()
  let fK, fT, fTop, fEv, fF, fWall, fRoof, fNb, fDoor, fNearDoor, fWin, fPost, fBrace, fBc, fBw, fAttic;
  function facade(i, j, d) {
    const k = j * N + i;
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
        const g = flags[jj * N + ii];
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
    if (z === fTop - 1) return fRoof;
    if (z >= fEv) {
      // Above the eave: roof steps where the face looks onto more building,
      // gable wall where it looks outside.
      if (fNb) return fRoof;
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
    const k = j * N + i, ni = i + DI[d], nj = j + DJ[d];
    let hn = 0, n0 = 0, n1 = 0;
    if (ni >= 0 && nj >= 0 && ni < N && nj < N) {
      const nk = nj * N + ni;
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
      const k = (j0 + y) * N + i0 + x;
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
        const k = (j0 + y) * N + i0 + x;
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
      const emit = (line, s0, s1, z0, z1, col) => {
        if (d === 0) { const X = wx(i0 + line + 1); B.quad(X, z0, wz(j0 + s0), X, z0, wz(j0 + s1), X, z1, wz(j0 + s1), X, z1, wz(j0 + s0), 0, col); }
        else if (d === 1) { const X = wx(i0 + line); B.quad(X, z0, wz(j0 + s1), X, z0, wz(j0 + s0), X, z1, wz(j0 + s0), X, z1, wz(j0 + s1), 1, col); }
        else if (d === 2) { const Z = wz(j0 + line + 1); B.quad(wx(i0 + s1), z0, Z, wx(i0 + s0), z0, Z, wx(i0 + s0), z1, Z, wx(i0 + s1), z1, Z, 2, col); }
        else { const Z = wz(j0 + line); B.quad(wx(i0 + s0), z0, Z, wx(i0 + s1), z0, Z, wx(i0 + s1), z1, Z, wx(i0 + s0), z1, Z, 3, col); }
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
    return B.geometry();
  };
}

/** Grid solidity test (ground/building column or floating segment). */
function gridSolid(L) {
  const { terr, top, cb, ct } = L;
  return (i, j, z) => {
    if (i < 0 || j < 0 || i >= N || j >= N) return false;
    const k = j * N + i;
    return z < Math.max(terr[k], top[k]) || (ct[k] > 0 && z >= cb[k] && z < ct[k]);
  };
}

function propsGeometry(props, L, B) {
  const set = new Map();
  const key = (i, j, z) => (z * N + j) * N + i;
  for (const [i, j, z, c] of props) set.set(key(i, j, z), c);
  const grid = gridSolid(L);
  const solid = (i, j, z) => set.has(key(i, j, z)) || grid(i, j, z);
  for (const [kk, c] of set) {
    const i = kk % N, j = Math.floor(kk / N) % N, z = Math.floor(kk / (N * N));
    const X0 = wx(i), X1 = X0 + 1, Z0 = wz(j), Z1 = Z0 - 1, z1 = z + 1;
    if (!solid(i, j, z + 1)) B.quad(X0, z1, Z0, X1, z1, Z0, X1, z1, Z1, X0, z1, Z1, 4, c);
    if (!solid(i + 1, j, z)) B.quad(X1, z, Z0, X1, z, Z1, X1, z1, Z1, X1, z1, Z0, 0, c);
    if (!solid(i - 1, j, z)) B.quad(X0, z, Z1, X0, z, Z0, X0, z1, Z0, X0, z1, Z1, 1, c);
    if (!solid(i, j + 1, z)) B.quad(X1, z, Z1, X0, z, Z1, X0, z1, Z1, X1, z1, Z1, 2, c);
    if (!solid(i, j - 1, z)) B.quad(X0, z, Z0, X1, z, Z0, X1, z1, Z0, X0, z1, Z0, 3, c);
  }
  return B.geometry();
}

// Hand-made voxel model (meta.models entry): a Uint8 palette-index volume,
// flat index (zz * sy + y) * sx + x, voxel (x, y, zz) in grid cell
// (i + x, j + y) at height z + zz. Faces against the model itself or the
// column grid are culled; the rest is greedy-merged per slice.
function modelGeometry(model, L, B) {
  const { i: mi, j: mj, z: mz, sx, sy, sz, vol } = model;
  if (vol.length < sx * sy * sz) throw new Error(`model ${model.name}: ${vol.length} bytes, expected ${sx * sy * sz}`);
  const dims = [sx, sy, sz];
  const grid = gridSolid(L);
  const at = (x, y, zz) => vol[(zz * sy + y) * sx + x];
  const filled = (x, y, zz) => (x >= 0 && y >= 0 && zz >= 0 && x < sx && y < sy && zz < sz && at(x, y, zz) !== 0) || grid(mi + x, mj + y, mz + zz);
  // Model voxel -> world.
  const W = (x, y, zz, out, o) => { out[o] = wx(mi + x); out[o + 1] = mz + zz; out[o + 2] = wz(mj + y); };
  const c = new Float64Array(12);
  const v = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const ua = (axis + 1) % 3, va = (axis + 2) % 3;
    const du = dims[ua], dv = dims[va];
    const keys = new Int32Array(du * dv), used = new Uint8Array(du * dv);
    for (const sgn of [1, -1]) {
      // Face index and world normal for this direction.
      const face = axis === 0 ? (sgn > 0 ? 0 : 1) : axis === 1 ? (sgn > 0 ? 2 : 3) : sgn > 0 ? 4 : 5;
      const nrm = axis === 0 ? [sgn, 0, 0] : axis === 1 ? [0, 0, -sgn] : [0, sgn, 0];
      for (let a = 0; a < dims[axis]; a++) {
        let any = false;
        for (let vv = 0; vv < dv; vv++) for (let uu = 0; uu < du; uu++) {
          v[axis] = a; v[ua] = uu; v[va] = vv;
          const col = at(v[0], v[1], v[2]);
          let key = -1;
          if (col) {
            v[axis] += sgn;
            if (!filled(v[0], v[1], v[2])) { key = col; any = true; }
          }
          keys[vv * du + uu] = key;
        }
        if (!any) continue;
        const plane = sgn > 0 ? a + 1 : a;
        greedy(keys, du, dv, (u0, v0, uw, vh, col) => {
          const corners = [[u0, v0], [u0 + uw, v0], [u0 + uw, v0 + vh], [u0, v0 + vh]];
          corners.forEach(([uu, vv], q) => { v[axis] = plane; v[ua] = uu; v[va] = vv; W(v[0], v[1], v[2], c, q * 3); });
          // Flip the winding if it faces the wrong way.
          const e1x = c[3] - c[0], e1y = c[4] - c[1], e1z = c[5] - c[2], e2x = c[6] - c[0], e2y = c[7] - c[1], e2z = c[8] - c[2];
          const dot = (e1y * e2z - e1z * e2y) * nrm[0] + (e1z * e2x - e1x * e2z) * nrm[1] + (e1x * e2y - e1y * e2x) * nrm[2];
          if (dot > 0) B.quad(c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7], c[8], c[9], c[10], c[11], face, col);
          else B.quad(c[0], c[1], c[2], c[9], c[10], c[11], c[6], c[7], c[8], c[3], c[4], c[5], face, col);
        }, used);
      }
    }
  }
  return B.geometry();
}

/** All scene geometry: grid chunks, props and models. Decodes each model's
 *  volume into model.vol (landmarks picking reuses it). */
export async function buildGeometry(meta, L) {
  const newBuilder = () => new Builder(meta.palette, glowClasser(meta.pal));
  const CHUNK = Math.max(64, Math.round(128 * U));
  const chunk = makeMesher(L, meta.pal, newBuilder, CHUNK);
  const nc = Math.ceil(N / CHUNK);
  const geoms = [];
  for (let cj = 0; cj < nc; cj++) for (let ci = 0; ci < nc; ci++) geoms.push(chunk(ci, cj));
  geoms.push(propsGeometry(meta.props, L, newBuilder()));
  for (const model of meta.models || []) {
    try {
      model.vol = await gunzip(base64Bytes(model.data));
      delete model.data;
      geoms.push(modelGeometry(model, L, newBuilder()));
    } catch (e) { console.error(e); }
  }
  const live = geoms.filter(Boolean);
  const quads = live.reduce((n, g) => n + g.userData.quads, 0);
  const indexBytes = shareIndex(live);
  return { geoms: live, quads, bytes: quads * 4 * 12 + indexBytes };
}
