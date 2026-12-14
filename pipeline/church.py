"""Hand-detailed voxel model of St. Stephanus (the 1753 Saalkirche).

The church is several LoD2 buildings (nave + choir/apse, west tower, a tall
stair block, low side wings). Instead of column buildings it becomes one
dense voxel volume, built procedurally in a local frame along the nave axis:

- nave: white rendered walls, round-arched windows with sandstone surrounds,
  chamfered east corners with an oculus, dark red-brown eave cornice, steep
  slate roof with a west gable;
- choir + apse: narrower choir ending in a half octagon with pink pilasters,
  a statue niche and oculus, and a tall pointed polygonal slate roof;
- tower: pink corner pilasters, two cornice bands with corbel friezes,
  paired louvred belfry openings, four gables (clocks north and south) and
  an octagonal slate spire with gold ball and cross/weathercock;
- low wings with rows of small windows, the stair block with a hipped roof.

All positions and sizes come from the LoD2 footprints and heights (axis from
the nave's minimum-area rectangle, snapped to a 1:2 voxel slope when close),
so the model lands correctly in any grid at any origin.
"""

from __future__ import annotations

import argparse
import math
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np
from scipy import ndimage as ndi
from scipy.spatial import ConvexHull

import buildings as bld
from common import CENTER, CHURCH_FUNCTIONS, CHURCH_LATLON, CROP_M, TO_UTM, Grid, Palette, make_palette, min_area_rect, points_in_polygon

COLORS = {
    "wall": (242, 236, 222),  # white lime render
    "plinth": (214, 206, 192),
    "trim": (204, 122, 110),  # pink/red sandstone
    "cornice": (112, 56, 48),  # dark red-brown eave band
    "glass": (56, 64, 86),  # dark stained glass
    "louvre": (80, 68, 60),
    "gold": (222, 178, 72),
    "clock": (32, 44, 40),
    "door": (62, 86, 64),
    "niche": (210, 178, 164),
}


@dataclass
class Model:
    """Dense voxel volume placed in grid space.

    vox[z, j, i] holds palette indices (0 = empty). Cell (i0 + i, j0 + j) and
    absolute voxel height z0 + z use the same axes and units as the column
    grid (i east, j north, z = voxels above zmin).
    """

    name: str
    i0: int
    j0: int
    z0: int
    vox: np.ndarray  # uint8, shape (sz, sy, sx)
    # The same model built on a grid turned to the nave axis (straight walls):
    # {x, y, a, z, vox}, framed like a house tile (build.tile_frame): corner
    # (x, y) in fractional world cells, +i axis at a degrees from world +i
    # towards +j, vox[zz, y, x] at height z + zz. None unless asked for.
    rot: dict | None = None


@dataclass
class Frame:
    """The cells a volume is built on: X, Y are the UTM centres, shape (sy, sx);
    ter the terrain (voxels), bid the building index (-1 none) and top the
    LoD2 roof top (m) per cell. frac / cell map UTM to fractional / whole
    cells, loc_dir a UTM direction to the frame's (i, j) axes. slack: extra
    depth of a wall's visible layer (stepped walls need a little)."""

    X: np.ndarray
    Y: np.ndarray
    ter: np.ndarray
    bid: np.ndarray
    top: np.ndarray
    slack: float
    frac: Callable
    cell: Callable
    loc_dir: Callable


# --------------------------------------------------------------------------
# 2D helpers in the local (a = along the nave towards the apse, p = left of
# a, i.e. north-ish) frame.


@dataclass
class Part:
    """Convex prism with per-edge roof planes.

    verts are CCW (a, p). kinds[k] describes edge k (verts[k] -> verts[k+1]):
    "wall" (eave + roof plane), "gable" (wall runs up to the roof) or
    "internal" (inside another part: no wall, no roof plane).
    """

    verts: list
    kinds: list
    eave: list
    slope: list

    def fields(self, A, P, overhang):
        V = np.asarray(self.verts, float)
        T = np.roll(V, -1, 0) - V
        L = np.hypot(T[:, 0], T[:, 1])
        T = T / L[:, None]
        N = np.c_[T[:, 1], -T[:, 0]]  # outward for CCW
        dA = A[None] - V[:, 0, None, None]
        dP = P[None] - V[:, 1, None, None]
        D = -(dA * N[:, 0, None, None] + dP * N[:, 1, None, None])
        S = dA * T[:, 0, None, None] + dP * T[:, 1, None, None]
        out = np.array([0.0 if k == "gable" else overhang for k in self.kinds])
        f = {"D": D, "S": S, "L": L}
        f["inside"] = (D >= 0).all(0)
        f["inside_o"] = (D >= -out[:, None, None] - 1e-9).all(0)
        roof = [k for k, kd in enumerate(self.kinds) if kd == "wall"]
        planes = np.stack([self.eave[k] + self.slope[k] * D[k] for k in roof])
        act = planes.argmin(0)
        f["zr"] = planes.min(0)
        f["eave"] = np.asarray(self.eave, float)[roof][act]
        f["slope"] = np.asarray(self.slope, float)[roof][act]
        deco = np.array([k for k, kd in enumerate(self.kinds) if kd != "internal"])
        Dd = np.where(np.isin(np.arange(len(V)), deco)[:, None, None], D, np.inf)
        f["face"] = Dd.argmin(0)
        f["dface"] = np.take_along_axis(D, f["face"][None], 0)[0]
        f["s"] = np.take_along_axis(S, f["face"][None], 0)[0]
        return f


def _arch(s, z, sc, hw, z0, z1):
    """Round-arched opening: |s - sc| <= hw from z0 up to z1 (arch apex)."""
    zs = z1 - hw
    ds = s - sc
    return (np.abs(ds) <= hw) & (z >= z0) & ((z <= zs) | (ds**2 + (z - zs) ** 2 <= hw**2))


def _disc(s, z, sc, zc, r):
    return (s - sc) ** 2 + (z - zc) ** 2 <= r**2


# --------------------------------------------------------------------------
# Data analysis


def _find_nave(buildings: list, bid: np.ndarray):
    cx, cy = TO_UTM.transform(CHURCH_LATLON[1], CHURCH_LATLON[0])
    present = set(np.unique(bid[bid >= 0]).tolist())
    best = None
    for k in present:
        b = buildings[k]
        if b.function_code not in CHURCH_FUNCTIONS:
            continue
        c = (b.xy_min + b.xy_max) / 2
        d = np.hypot(c[0] - cx, c[1] - cy)
        if d < 40 and (best is None or d < best[0]):
            best = (d, k)
    return None if best is None else best[1]


def _axis(nave):
    """Nave axis (long side of the minimum-area rectangle, in [0, pi)),
    snapped to a small-integer slope when within 1.5 degrees of one."""
    xy = np.vstack(nave.roofs)[:, :2]
    xy = xy - xy.mean(0)
    th = min_area_rect(xy[ConvexHull(xy).vertices])[3] % np.pi
    cands = [np.arctan2(m, k) for k in range(1, 5) for m in range(-4, 5)]
    cands = [c + s * np.pi / 2 for c in cands for s in range(-2, 3)]
    snap = min(cands, key=lambda c: abs(np.angle(np.exp(1j * (c - th)))))
    if abs(np.angle(np.exp(1j * (snap - th)))) < np.radians(1.5):
        th = snap
    return th


def _slices(polys, step=0.1):
    """Per-a extent [pmin, pmax] of the union of local polygons."""
    allp = np.vstack(polys)
    A = np.arange(allp[:, 0].min() - 0.5, allp[:, 0].max() + 0.5, step)
    P = np.arange(allp[:, 1].min() - 0.5, allp[:, 1].max() + 0.5, step)
    AA, PP = np.meshgrid(A, P)
    ins = np.zeros(AA.shape, bool)
    for q in polys:
        ins |= points_in_polygon(AA, PP, q)
    has = ins.any(0)
    pmin = np.where(has, np.where(ins, PP, np.inf).min(0), np.nan)
    pmax = np.where(has, np.where(ins, PP, -np.inf).max(0), np.nan)
    return A[has], pmin[has], pmax[has]


# --------------------------------------------------------------------------


def build_model(grid: Grid, pal: Palette, buildings: list, bid: np.ndarray, top_v: np.ndarray, eave_v: np.ndarray,
                terr_v: np.ndarray, zmin: float, turned: bool = False) -> tuple[Model, np.ndarray] | None:
    """Return the church model and the n x n mask of grid cells it replaces,
    or None if the nave isn't in the grid. Voxel heights are above `zmin` (m),
    as in build.py's layers.

    build.py clears the column buildings inside the mask (terrain only) and
    renders the model instead. turned: also build it on a grid turned to the
    nave axis (Model.rot), whose walls come out straight.
    """
    n, res = grid.n, grid.res
    k_nave = _find_nave(buildings, bid)
    if k_nave is None:
        return None

    # Church parts: every building touching the nave (tower, stair block, wings).
    near = ndi.binary_dilation(bid == k_nave, iterations=grid.cells(1.0))
    parts = sorted(int(k) for k in np.unique(bid[near]) if k >= 0)
    mask = np.isin(bid, parts)
    C = {k: pal.add(f"church_{k}", c) for k, c in COLORS.items()}
    C["slate"], C["flat"], C["iron"] = pal["roof_slate"], pal["roof_flat_dark"], pal["pole"]

    nave = buildings[k_nave]
    others = [k for k in parts if k != k_nave]
    k_tower = max(others, key=lambda k: np.vstack(buildings[k].roofs)[:, 2].max())
    tower = buildings[k_tower]

    # ---- local frame
    th = _axis(nave)
    u = np.array([np.cos(th), np.sin(th)])
    v = np.array([-u[1], u[0]])
    origin = np.vstack(nave.roofs)[:, :2].mean(0)

    def loc(pts):
        d = np.asarray(pts)[:, :2] - origin
        return np.c_[d @ u, d @ v]

    tw = loc(np.vstack(tower.roofs))
    if tw[:, 0].mean() > 0:  # tower at the west end -> negative a
        u, v = -u, -v
        tw = loc(np.vstack(tower.roofs))

    # ---- nave / choir / apse from the footprint's per-slice width
    A_s, pmin, pmax = _slices([loc(r) for r in nave.roofs])
    w = pmax - pmin
    wmax = np.percentile(w, 95)
    full = w >= 0.9 * wmax
    a0, a_n1 = A_s[full].min(), A_s[full].max()
    pS, pN = np.median(pmin[full]), np.median(pmax[full])
    pc, W = (pS + pN) / 2, (pN - pS) / 2
    east = A_s > a_n1 + 0.3
    amax = A_s.max()
    narrow = east & (A_s < a_n1 + 0.3 + 0.55 * (amax - a_n1))
    Wc = np.median(w[narrow]) / 2
    # chamfer end: first slice whose extent matches the choir
    a_c0 = A_s[east][np.argmax(w[east] <= 2 * Wc + 0.2)]
    h8 = Wc * np.tan(np.pi / 8)  # half-octagon apse with apothem Wc
    a_side = amax - Wc + h8
    vz = np.c_[loc(np.vstack(nave.roofs)), np.vstack(nave.roofs)[:, 2]]
    ridge = vz[:, 2].max()
    eave_n = nave.eave if nave.eave else vz[vz[:, 0] < a_n1, 2].min()
    low_e = vz[(vz[:, 0] > a_c0 + 0.3) & (vz[:, 2] < (eave_n + ridge) / 2)]
    eave_c = float(np.median(low_e[:, 2])) if len(low_e) else eave_n
    a_apex = vz[vz[:, 2] >= ridge - 0.2, 0].max()
    a_apex = float(np.clip(a_apex, a_side - 2 * h8, amax - 0.8))
    # where the nave ridge meets the choir roof (LoD2 ridge vertex west of the apex)
    rv = vz[(vz[:, 2] >= ridge - 0.2) & (vz[:, 0] < a_apex - 0.5) & (vz[:, 0] > a_c0), 0]
    a_re = float(rv.max()) if len(rv) else a_c0 + Wc
    apex_z = ridge + 1.0  # the apse roof's point rises a little above the ridge

    # ---- tower
    t_eave_pts = tw[np.vstack(tower.roofs)[:, 2] <= np.vstack(tower.roofs)[:, 2].min() + 0.3]
    ta, tp = t_eave_pts.mean(0)
    th_half = float(np.mean(np.maximum(np.abs(t_eave_pts[:, 0] - ta), np.abs(t_eave_pts[:, 1] - tp))))
    t_eave = tower.eave if tower.eave else np.vstack(tower.roofs)[:, 2].min()
    t_apex = np.vstack(tower.roofs)[:, 2].max()
    gable_h = 0.8 * 2 * th_half  # photos: tall gables, about as tall as wide

    # ---- model bounding box (world cells), the world frame over it and the
    # frame turned to the nave axis (house-tile style) for straight walls
    pad = int(np.ceil(2.0 / res))
    jj, ii = np.nonzero(mask)
    i0, i1 = max(0, ii.min() - pad), min(n, ii.max() + pad + 1)
    j0, j1 = max(0, jj.min() - pad), min(n, jj.max() + pad + 1)
    xs = grid.x0 + (np.arange(i0, i1) + 0.5) * res
    ys = grid.y0 + (np.arange(j0, j1) + 0.5) * res
    X, Y = np.meshgrid(xs, ys)
    world = Frame(
        X, Y, terr_v[j0:j1, i0:i1], bid[j0:j1, i0:i1], zmin + top_v[j0:j1, i0:i1] * res, 0.02,
        frac=lambda x, y: ((x - grid.x0) / res - i0, (y - grid.y0) / res - j0),
        cell=lambda x, y: (int(np.floor((x - grid.x0) / res)) - i0, int(np.floor((y - grid.y0) / res)) - j0),
        loc_dir=lambda w: (w[0], w[1]),
    )
    g0 = float(np.median(zmin + terr_v[bid == k_nave] * res))
    z_top = t_apex + 3.5

    def voxelize(F: Frame):
        """The volume over frame F -> (vol trimmed to its voxels, (kz0, kj0, ki0) trimmed off, z0)."""
        X, Y, ter = F.X, F.Y, F.ter
        sy, sx = X.shape
        z0 = int(ter.min()) - 3
        sz = int(np.ceil((z_top - zmin) / res)) - z0
        A = (X - origin[0]) * u[0] + (Y - origin[1]) * u[1]
        P = (X - origin[0]) * v[0] + (Y - origin[1]) * v[1]
        Z = (zmin + (z0 + np.arange(sz) + 0.5) * res)[:, None, None]
        G = zmin + ter * res  # ground surface (abs m) per column
        base = Z > (G - 2.0 * res)  # walls reach 2 voxels below the terrain
        vol = np.zeros((sz, sy, sx), np.uint8)
        # depth of the visible layer of a wall stepped at the axis angle (one cell in a turned frame)
        ui, uj = F.loc_dir(u)
        fd = res * (abs(ui) + abs(uj)) + F.slack

        def cell_of(a, p):
            return F.cell(*(origin + a * u + p * v))

        # ======================================================================
        # Analytic parts: nave, choir + apse, tower, pitched blocks
        main_foot = np.zeros((sy, sx), bool)  # analytic parts, filled below
        nave_p = Part(
            verts=[(a0, pS), (a_n1, pS), (a_c0, pc - Wc), (a_c0, pc + Wc), (a_n1, pN), (a0, pN)],
            kinds=["wall", "gable", "internal", "gable", "wall", "gable"],
            eave=[eave_n] * 6,
            slope=[(ridge - eave_n) / W] * 6,
        )
        apex = np.array([a_apex, pc])
        choir_v = [(a_c0 - 1.0, pc - Wc), (a_side, pc - Wc), (amax, pc - h8), (amax, pc + h8), (a_side, pc + Wc), (a_c0 - 1.0, pc + Wc)]
        choir_p = Part(verts=choir_v, kinds=["wall"] * 5 + ["internal"], eave=[eave_c] * 6, slope=[0.0] * 6)
        for k in range(5):  # every choir/apse roof plane runs up to the apse apex
            pa, pb = np.array(choir_v[k]), np.array(choir_v[k + 1])
            t = (pb - pa) / np.linalg.norm(pb - pa)
            d = -np.dot(apex - pa, [t[1], -t[0]])
            choir_p.slope[k] = (ridge - eave_c) / max(d, 0.5)
        choir_p.slope[0] = choir_p.slope[4] = (ridge - eave_c) / Wc
        tower_p = Part(
            verts=[(ta - th_half, tp - th_half), (ta + th_half, tp - th_half), (ta + th_half, tp + th_half), (ta - th_half, tp + th_half)],
            kinds=["wall"] * 4,
            eave=[t_eave] * 4,
            slope=[0.0] * 4,
        )
        fN, fC, fT = nave_p.fields(A, P, res), choir_p.fields(A, P, res), tower_p.fields(A, P, 0.0)
        main_foot |= fN["inside"] | fC["inside"] | fT["inside"]

        blocks = []  # pitched small parts (stair block): hipped boxes
        for k in others:
            b = buildings[k]
            if k == k_tower or not b.pitched:
                continue
            q = loc(np.vstack(b.roofs))
            zz = np.vstack(b.roofs)[:, 2]
            (ba0, bp0), (ba1, bp1) = q.min(0), q.max(0)
            e = float(zz.min())
            hw_ = min(ba1 - ba0, bp1 - bp0) / 2
            bp = Part(verts=[(ba0, bp0), (ba1, bp0), (ba1, bp1), (ba0, bp1)], kinds=["wall"] * 4, eave=[e] * 4, slope=[(zz.max() - e) / max(hw_, 0.5)] * 4)
            fB = bp.fields(A, P, res)
            blocks.append((bp, fB))
            main_foot |= fB["inside"]

        # ======================================================================
        # Low flat wings (from their rasterised LoD2 footprints)
        church_foot = main_foot | np.isin(F.bid, parts)
        outside = ~church_foot
        for k in others:
            b = buildings[k]
            if k == k_tower or b.pitched:
                continue
            m = (F.bid == k) & ~main_foot
            if not m.any():
                continue
            top = F.top
            top = np.where(m, top, np.nan)
            topk = float(np.nanmedian(top))
            solid = m[None] & base & (Z < topk)
            vol[solid] = C["wall"]
            vol[m[None] & (Z < G + 0.5) & solid] = C["plinth"]
            edge = m & ndi.binary_dilation(outside, structure=np.ones((3, 3)))
            # faces: outward normal from the blurred footprint, in the local frame
            bl = ndi.gaussian_filter(m.astype(float), 1.5)
            gy, gx = np.gradient(bl)
            nx, ny = -gx, -gy
            (ua, ub), (va, vb) = F.loc_dir(u), F.loc_dir(v)  # u, v in the frame's i, j
            na, npp = nx * ua + ny * ub, nx * va + ny * vb
            along_p = np.abs(npp) >= np.abs(na)  # face normal is +-p: runs along a
            dirs = np.where(along_p, np.where(npp > 0, 2, 0), np.where(na > 0, 1, 3))
            s_f = np.where(along_p, A, P)
            off = np.where(along_p, P, A)
            small = m.sum() * res * res < 8
            open_ = np.zeros((sy, sx), bool)
            door = np.zeros((sy, sx), bool)
            for dd in range(4):
                sel = edge & (dirs == dd)
                if not sel.any():
                    continue
                o = off[sel]
                order = np.argsort(o)
                lab = np.zeros(len(o), int)
                lab[order] = np.cumsum(np.r_[0, np.diff(o[order]) > 1.0])
                idx = np.argwhere(sel)
                for g in range(lab.max() + 1):
                    cj, ci = idx[lab == g].T
                    sv = s_f[cj, ci]
                    lo, hi = sv.min(), sv.max()
                    Lf, sc = hi - lo, (lo + hi) / 2
                    if small:
                        door[cj, ci] |= np.abs(sv - sc) <= 0.5
                        continue
                    if Lf < 1.6:
                        continue
                    nw = int((Lf - 1.0) // 1.25) + 1
                    centers = sc + (np.arange(nw) - (nw - 1) / 2) * 1.25
                    dist = np.abs(sv[:, None] - centers[None]).min(1)
                    open_[cj, ci] |= dist <= 0.4
            win = open_[None] & solid & (Z >= topk - 2.4) & (Z < topk - 0.9)
            vol[win] = C["glass"]
            vol[open_[None] & solid & (Z >= topk - 0.9) & (Z < topk - 0.6)] = C["trim"]  # arch head
            bsm = open_[None] & solid & (Z >= G + 0.2) & (Z < G + 0.7) & (topk - 2.4 > G + 1.4)
            vol[bsm] = C["glass"]
            vol[door[None] & solid & (Z >= G) & (Z < G + 2.2)] = C["door"]
            # flat roof with a dark trim and a one-voxel overhang
            top_layer = (Z >= topk - res) & (Z < topk)
            vol[m[None] & top_layer] = C["slate"] if small else C["flat"]
            vol[edge[None] & top_layer] = C["cornice"]
            ring = ndi.binary_dilation(m, structure=np.ones((3, 3))) & outside
            vol[ring[None] & top_layer] = C["cornice"]

        # ======================================================================
        # Stair block (pitched small parts)
        for bp, fB in blocks:
            thick = fB["slope"] * res + res
            ins = fB["inside"][None]
            solid = ins & base & (Z < fB["zr"][None])
            roof = solid & (Z >= fB["eave"][None]) & (Z >= (fB["zr"] - thick)[None])
            vol[solid] = C["wall"]
            vol[solid & (Z < G[None] + 0.5)] = C["plinth"]
            e = bp.eave[0]
            for lv in (0.25, 0.5, 0.75):
                zc = g0 + lv * (e - g0)
                L = fB["L"][fB["face"]]
                hole = _arch(fB["s"][None], Z, (L / 2)[None], 0.3, zc - 0.7, zc + 0.6)
                vol[solid & hole & (fB["dface"][None] < fd)] = C["glass"]
            vol[roof] = C["slate"]
            vol[solid & ~roof & (Z >= e - res) & (fB["dface"][None] < fd)] = C["cornice"]
            ring = fB["inside_o"] & ~fB["inside"] & ~main_foot
            vol[ring[None] & (Z >= e - res) & (Z < e)] = C["cornice"]

        # ======================================================================
        # Nave + choir + apse
        tri = (A >= a_c0 - 1e-6) & (np.abs(P - pc) <= Wc * (a_re - A) / max(a_re - a_c0, 0.1))
        dom_n = fN["inside_o"] | tri
        in_o = dom_n | fC["inside_o"]
        zr_n = np.where(dom_n, eave_n + (ridge - eave_n) / W * (W - np.abs(P - pc)), -np.inf)
        cap = apex_z - 2.2 * np.hypot(A - a_apex, P - pc)
        zr_c = np.where(fC["inside_o"], np.maximum(fC["zr"], np.where(fC["inside"], cap, -np.inf)), -np.inf)
        own_c = zr_c > zr_n
        zr = np.maximum(zr_n, zr_c)
        eave_col = np.where(own_c, fC["eave"], eave_n)
        slope_col = np.where(own_c, np.maximum(fC["slope"], np.where(cap >= fC["zr"], 2.2, 0)), (ridge - eave_n) / W)
        walls = fN["inside"] | fC["inside"]
        thick = slope_col * res + res
        solid = walls[None] & base & (Z < zr[None])
        roof = solid & (Z >= eave_col[None]) & (Z >= (zr - thick)[None])
        vol[solid] = C["wall"]
        vol[solid & (Z < G[None] + 0.6)] = C["plinth"]

        use_c = fC["inside"] & ~fN["inside"]  # wall faces belong to the choir here
        face = np.where(use_c, fC["face"] + 10, fN["face"])  # nave 0..5, choir 10..15
        s = np.where(use_c, fC["s"], fN["s"])
        dface = np.where(use_c, fC["dface"], fN["dface"])
        Lf = np.where(use_c, fC["L"][fC["face"]], fN["L"][fN["face"]])
        front = solid & (dface[None] < fd)
        behind = solid & (dface[None] >= fd) & (dface[None] < 2 * fd)

        def opening(m2, shape, color, frame=None, recess=True):
            """Paint a (recessed) opening; frame is the surround shape."""
            m3 = m2[None] & shape
            if frame is not None:
                vol[front & m2[None] & frame & ~shape] = C["trim"]
            if recess:
                vol[front & m3] = 0
                vol[behind & m3] = color
            else:
                vol[front & m3] = color

        # nave side windows: evenly spaced, skipped where a tall part stands in front
        length = a_n1 - a0
        tall = [(bp.verts[0][0], bp.verts[1][0], bp.verts[0][1] < pc) for bp, _ in blocks]
        for side, fid in ((-1, 0), (1, 4)):
            for frac in (1 / 6, 3 / 6, 5 / 6):
                ac = a0 + frac * length
                if any(lo - 1.2 < ac < hi + 1.2 and south == (side < 0) for lo, hi, south in tall):
                    continue
                m2 = face == fid
                z_s, z_t = g0 + 3.5, g0 + 7.6
                opening(m2, _arch(A[None], Z, ac, 0.75, z_s, z_t), C["glass"], _arch(A[None], Z, ac, 1.2, z_s - 0.45, z_t + 0.45))
        # chamfer oculi
        for fid in (1, 3):
            m2 = face == fid
            zc = g0 + 0.66 * (eave_n - g0)
            opening(m2, _disc(s[None], Z, (Lf / 2)[None], zc, 0.62), C["glass"], _disc(s[None], Z, (Lf / 2)[None], zc, 1.05))
        # choir side windows
        a_w = a_c0 + 0.72 * (a_side - a_c0)
        for fid in (10, 14):
            z_s, z_t = g0 + 3.5, g0 + 7.6
            opening(face == fid, _arch(A[None], Z, a_w, 0.7, z_s, z_t), C["glass"], _arch(A[None], Z, a_w, 1.15, z_s - 0.45, z_t + 0.45))
        # apse: pink pilasters at every corner, level band, oculus + statue niche east
        apse_faces = np.isin(face, (11, 12, 13))
        pil = (apse_faces & ((s < 0.5) | (s > Lf - 0.5))) | (np.isin(face, (10, 14)) & (A > a_side - 0.55))
        vol[front & pil[None] & ~roof] = C["trim"]
        band = (Z >= g0 + 2.0) & (Z < g0 + 2.0 + res)
        vol[front & (apse_faces | np.isin(face, (10, 14)))[None] & band] = C["trim"]
        m2 = face == 12
        zc = eave_c - 1.5
        opening(m2, _disc(s[None], Z, (Lf / 2)[None], zc, 0.62), C["glass"], _disc(s[None], Z, (Lf / 2)[None], zc, 1.05))
        niche = _arch(s[None], Z, (Lf / 2)[None], 0.6, g0 + 3.8, g0 + 6.6)
        opening(m2, niche, C["niche"], _arch(s[None], Z, (Lf / 2)[None], 1.0, g0 + 3.4, g0 + 7.0))
        statue = m2[None] & niche & (np.abs(s - Lf / 2)[None] <= 0.3) & (Z < g0 + 6.0)
        vol[front & statue] = C["gold"]
        # eave cornice: top wall row + one-voxel overhang ring
        cor = (Z >= eave_col[None] - res) & (Z < eave_col[None])
        vol[front & cor & ~roof & (face != 5)[None]] = C["cornice"]
        ring = in_o & ~walls & ~ndi.binary_dilation(fT["inside"], iterations=1)
        vol[ring[None] & cor & base] = C["cornice"]
        vol[roof] = C["slate"]

        # chimney on the choir's south wall (rises past the eave)
        a_ch = a_c0 + 0.4 * (a_side - a_c0)
        chim = (np.abs(A - a_ch) <= 0.45) & (P >= pc - Wc - 0.7) & (P <= pc - Wc + 0.3)
        vol[chim[None] & base & (Z < eave_c + 1.4)] = C["wall"]
        vol[chim[None] & (Z >= eave_c + 1.4 - res) & (Z < eave_c + 1.4)] = C["cornice"]

        # ======================================================================
        # Tower
        L_t = 2 * th_half
        zb = g0 + 0.61 * (t_eave - g0)  # lower cornice band
        insT = fT["inside"]
        solid = insT[None] & base & (Z < t_eave)
        vol[solid] = C["wall"]
        vol[solid & (Z < G[None] + 0.6)] = C["plinth"]
        dT, faceT = fT["dface"], fT["face"]  # faces: 0 S, 1 E, 2 N, 3 W
        mid = L_t / 2
        # Lattice coordinate along each face: the grid column (i or j) index the
        # face mostly runs along, scaled to metres. Every cell in one visible
        # column of the stepped face gets the same s, so pilasters, openings and
        # the gables come out as clean voxel patterns instead of doubled zigzags.
        S_lat, cell = np.empty_like(fT["S"]), np.empty(4)
        cI = np.broadcast_to(np.arange(sx)[None, :] + 0.5, (sy, sx))
        cJ = np.broadcast_to(np.arange(sy)[:, None] + 0.5, (sy, sx))
        for k in range(4):
            pa, pb = np.array(tower_p.verts[k]), np.array(tower_p.verts[(k + 1) % 4])
            t = (pb - pa) / np.linalg.norm(pb - pa)
            txy, mxy = t[0] * u + t[1] * v, origin + (pa + pb)[0] / 2 * u + (pa + pb)[1] / 2 * v
            ti_, tj_ = F.loc_dir(txy)
            if abs(ti_) >= abs(tj_):
                c, cm, td = cI, F.frac(*mxy)[0], ti_
            else:
                c, cm, td = cJ, F.frac(*mxy)[1], tj_
            S_lat[k] = mid + (c - cm) * res / td
            cell[k] = res / abs(td)
        sT = np.take_along_axis(S_lat, faceT[None], 0)[0]
        cellT = cell[faceT]
        frontT = solid & (dT[None] < fd)
        vol[frontT & ((sT < 0.55) | (sT > L_t - 0.55))[None]] = C["trim"]  # corner pilasters

        def t_open(m2, shape, color, frame=None):
            m3 = m2[None] & shape
            if frame is not None:
                vol[frontT & m2[None] & frame & ~shape] = C["trim"]
            vol[frontT & m3] = color  # flat: carving would expose cells of other lattice columns

        allf = np.ones((sy, sx), bool)
        # paired belfry openings on all four faces, one pink frame around the pair
        pair = np.zeros((sz, sy, sx), bool)
        for off in (-0.62, 0.62):
            pair |= _arch(sT[None], Z, mid + off, 0.36, t_eave - 3.2, t_eave - 1.0)
        t_open(allf, pair, C["louvre"], _arch(sT[None], Z, mid, 1.25, t_eave - 3.2, t_eave - 0.5) & ~_arch(sT[None], Z, mid, 0.9, t_eave - 3.2, t_eave - 1.0))
        side = np.isin(faceT, (0, 1, 2))
        t_open(side, _disc(sT[None], Z, mid, t_eave - 0.53 * (t_eave - zb), 0.45), C["glass"], _disc(sT[None], Z, mid, t_eave - 0.53 * (t_eave - zb), 0.85))
        west = faceT == 3
        t_open(west, _arch(sT[None], Z, mid, 0.42, zb + 1.3, zb + 3.5), C["glass"], _arch(sT[None], Z, mid, 0.85, zb + 0.9, zb + 3.9))
        t_open(west, _disc(sT[None], Z, mid, zb - 1.6, 0.45), C["glass"], _disc(sT[None], Z, mid, zb - 1.6, 0.85))
        t_open(west, _arch(sT[None], Z, mid, 0.6, g0 - 0.5, g0 + 2.8), C["door"], _arch(sT[None], Z, mid, 1.0, g0 - 0.5, g0 + 3.2))
        # corbel friezes under both cornices, then the protruding cornices
        for zc_, col in ((zb, C["trim"]), (t_eave - res, C["cornice"])):
            vol[frontT & (Z >= zc_ - res) & (Z < zc_)] = C["trim"]
            dent = (np.floor((sT - mid) / cellT).astype(int) % 2 == 0)[None] & (Z >= zc_ - 2 * res) & (Z < zc_ - res)
            vol[frontT & dent] = C["trim"]
            ringT = (fT["D"] >= -res - 1e-9).all(0)
            vol[ringT[None] & (Z >= zc_) & (Z < zc_ + res)] = col

        # Cross roof: four gables (clocks north/south, oculi east/west) meeting in
        # valleys, with the slender octagonal spire rising out of the middle.
        dA_, dP_ = A - ta, P - tp
        zg = t_eave + gable_h * (1 - np.minimum(np.abs(dA_), np.abs(dP_)) / mid)
        # the visible layer of each gable follows its face's lattice profile
        zg = np.where(dT < fd, t_eave + gable_h * (1 - np.abs(sT - mid) / mid), zg)
        gab = insT[None] & (Z >= t_eave) & (Z < zg[None])
        r = 0.55 * th_half * (t_apex - Z) / (t_apex - t_eave)  # photos: ~1/3 tower width at the gable tips
        da, dp = np.abs(dA_), np.abs(dP_)
        spire = (Z >= t_eave) & (Z < t_apex) & (np.maximum(da, dp)[None] <= r) & (((da + dp) / np.sqrt(2))[None] <= r)
        vol[gab | spire] = C["slate"]
        zc_ = t_eave + 1.3  # clock centred low in the gable field
        for k in range(4):
            Dk, Sk = fT["D"][k], S_lat[k]
            zgk = t_eave + gable_h * (1 - np.abs(Sk - mid) / mid)
            facev = gab & ((Dk < fd) & (faceT == k))[None] & (Z < zgk[None])
            vol[facev] = C["wall"]
            vol[facev & (Z >= (zgk - 1.5 * res)[None])] = C["trim"]  # pink edges up to the apex
            if k in (0, 2):  # clocks face the long sides (north and south)
                vol[facev & _disc(Sk[None], Z, mid, zc_, 1.1)] = C["gold"]
                vol[facev & _disc(Sk[None], Z, mid, zc_, 0.85)] = C["clock"]
                hands = (np.abs(Sk - mid)[None] < 0.26) & (Z >= zc_ - 0.25) & (Z < zc_ + 0.75)
                hands |= (np.abs(Z - zc_) < 0.26) & ((Sk - mid)[None] > -0.25) & ((Sk - mid)[None] < 0.55)
                vol[facev & hands] = C["gold"]
            else:
                vol[facev & _disc(Sk[None], Z, mid, zc_ + 0.7, 0.45)] = C["glass"]

        # ball, cross and weathercock on the spire; ball and cross on the apse
        def finial(a, p, zbase, h, cock):
            ci, cj = cell_of(a, p)
            k0 = int(np.floor((zbase - zmin) / res)) - z0
            kt = min(sz - 1, k0 + int(round(h / res)))
            if not (0 <= ci < sx and 0 <= cj < sy):
                return
            vol[k0 : k0 + 1, cj, ci] = C["gold"]
            vol[k0 + 1 : kt, cj, ci] = C["iron"]
            ka = k0 + int(round(0.62 * h / res))
            # arms across the nave axis: pick the grid axis closer to v
            vi, vj = F.loc_dir(v)
            di, dj = (0, 1) if abs(vj) >= abs(vi) else (1, 0)
            for s_ in (-1, 1):
                if 0 <= ci + s_ * di < sx and 0 <= cj + s_ * dj < sy:
                    vol[ka, cj + s_ * dj, ci + s_ * di] = C["iron"]
            if cock:
                vol[kt, cj, ci] = C["gold"]
                ti, tj = (1, 0) if di == 0 else (0, 1)
                if 0 <= ci + ti < sx and 0 <= cj + tj < sy:
                    vol[kt, cj + tj, ci + ti] = C["gold"]

        finial(ta, tp, t_apex, 2.6, True)
        finial(a_apex, pc, apex_z, 1.8, False)

        # Hollow out voxels that can't be seen (all six neighbours solid).
        s_ = vol > 0
        inner = s_.copy()
        inner[1:-1, 1:-1, 1:-1] &= s_[:-2, 1:-1, 1:-1] & s_[2:, 1:-1, 1:-1] & s_[1:-1, :-2, 1:-1] & s_[1:-1, 2:, 1:-1] & s_[1:-1, 1:-1, :-2] & s_[1:-1, 1:-1, 2:]
        inner[[0, -1]] = False
        inner[:, [0, -1]] = False
        inner[:, :, [0, -1]] = False
        vol[inner] = 0

        # Trim empty margins.
        nz = np.argwhere(vol > 0)
        (kz0, kj0, ki0), (kz1, kj1, ki1) = nz.min(0), nz.max(0) + 1
        return np.ascontiguousarray(vol[kz0:kz1, kj0:kj1, ki0:ki1]), (kz0, kj0, ki0), z0

    vol, (kz0, kj0, ki0), z0 = voxelize(world)
    model = Model("st_stephanus", int(i0 + ki0), int(j0 + kj0), int(z0 + kz0), vol)
    if turned:
        model.rot = _turned(grid, th, origin + a0 * u + pS * v, (i0, i1, j0, j1), buildings, parts, terr_v, zmin, voxelize)
    return model, mask


def _turned(grid: Grid, th: float, corner: np.ndarray, box: tuple, buildings: list, parts: list, terr_v: np.ndarray, zmin: float,
            voxelize: Callable) -> dict:
    """Model.rot: the volume on a grid turned to the nave axis th, over the
    world box (i0, i1, j0, j1). The nave's corner (UTM) lies on cell edges,
    so its main walls run along whole cells."""
    res = grid.res
    a = math.degrees(th) % 90
    a = round(a - 90 if a > 45 else a, 3)
    c, s = math.cos(math.radians(a)), math.sin(math.radians(a))
    ei, ej = np.array([c, s]), np.array([-s, c])
    i0, i1, j0, j1 = box
    cx = grid.x0 + np.array([i0, i1, i1, i0]) * res - corner[0]
    cy = grid.y0 + np.array([j0, j0, j1, j1]) * res - corner[1]
    du, dv = (cx * c + cy * s) / res, (-cx * s + cy * c) / res
    ku, kv = int(np.floor(du.min())), int(np.floor(dv.min()))
    sx, sy = int(np.ceil(du.max())) - ku, int(np.ceil(dv.max())) - kv
    o = corner + ku * res * ei + kv * res * ej
    tg = Grid(float(o[0]), float(o[1]), sx, res, rot=a, nj=sy)
    TI, TJ = np.meshgrid((np.arange(sx) + 0.5) * res, (np.arange(sy) + 0.5) * res)
    X, Y = o[0] + TI * c - TJ * s, o[1] + TI * s + TJ * c
    ter = ndi.map_coordinates(terr_v.astype(np.float32), [(Y - grid.y0) / res - 0.5, (X - grid.x0) / res - 0.5], order=1, mode="nearest")
    hits, top_m, _, lb = bld.rasterize(tg, only=[buildings[k] for k in parts])
    kid = {id(buildings[k]): k for k in parts}
    tbid = np.array([kid[id(b)] for b in hits] + [-1], np.int32)[lb]
    top = zmin + np.clip(np.round((top_m - zmin) / res), 0, 255) * res
    F = Frame(
        X, Y, ter, tbid, top, 0.002,
        frac=lambda x, y: tuple(tg.to_cell(x, y)),
        cell=lambda x, y: tuple(int(np.floor(q)) for q in tg.to_cell(x, y)),
        loc_dir=lambda w: (float(w @ ei), float(w @ ej)),
    )
    vol, (kz0, kj0, ki0), z0 = voxelize(F)
    x, y = (o + ki0 * res * ei + kj0 * res * ej - (grid.x0, grid.y0)) / res
    return {"x": round(float(x), 4), "y": round(float(y), 4), "a": a, "z": int(z0 + kz0), "vox": vol}


if __name__ == "__main__":
    # Standalone check: run the build stages the model depends on, then build
    # only the church and report it. build imports this module, so import it here.
    import build

    ap = argparse.ArgumentParser(description="Build only the church model and print its size.")
    ap.add_argument("--res", type=build.resolution, default=0.5)
    args = ap.parse_args()
    grid = Grid.around(*CENTER, CROP_M, args.res)
    pal = make_palette()
    src = build.load_sources(grid, pal)
    L, zmin = build.quantise(src)
    built = build_model(grid, pal, src.buildings, src.bid, L.top, L.eave, L.terr, zmin)
    if built is None:
        raise SystemExit("church: nave not found")
    m, rmask = built
    sz, sy, sx = m.vox.shape
    print(f"{m.name}: {sx}x{sy}x{sz} voxels at ({m.i0}, {m.j0}, {m.z0}), {int((m.vox > 0).sum())} solid, replaces {int(rmask.sum())} cells")
