"""Build the voxel diorama data for the web viewer.

Combines HVBG LoD2 buildings, DGM1 terrain, DOM1 (tree heights via DOM-DGM),
DOP20 orthophoto colours and OpenStreetMap into a column grid plus sparse
props and labels. main() runs the stages in order over one `Layers` record;
the output format is described in docs/data-contract.md.

Usage:
    uv run pipeline/build.py                      # whole village, 0.5 m voxels
    uv run pipeline/build.py --res 1              # quicker, chunkier
"""

from __future__ import annotations

import argparse
import base64
import gzip
import json
import math
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field, fields
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi

import buildings as bld
import landmarks as lm
import osm
from church import build_model as build_church
from common import (CENTER, CHURCH_FUNCTIONS, CHURCH_LATLON, CROP_M, RIDGED_ROOFS, ROOT, TO_WGS, Grid, Palette,
                    load_dop, load_height, make_palette, stable_hash)

FORMAT_VERSION = 1  # meta["version"]; bump when docs/data-contract.md changes incompatibly

# flags bits: 1 windows, 2 half-timbering, 4 door; bits 3-4 hold the door's
# facing as an index into DIRS.
FLAG_WINDOWS, FLAG_FACHWERK, FLAG_DOOR = 1, 2, 4
DOOR_DIR_SHIFT = 3
DIRS = [(1, 0), (-1, 0), (0, 1), (0, -1)]  # (di, dj): east, west, north, south
TRUNK_EAVE = 255  # eave of a tree-trunk column: the whole trunk is "wall"

# Village (gets sidewalks): building cells blurred with this sigma, then thresholded.
VILLAGE_SIGMA_M = 25
VILLAGE_THRESHOLD = 0.06
# Old core (pastel walls, half-timbering): a band this wide along the old
# streets, within this distance of the church.
OLD_CORE_STREETS = {"Obergasse", "Untergasse", "Mittelgasse", "Kirchgasse", "Gäßchen", "Gässchen", "Hanauer Straße", "Marienstraße"}
OLD_CORE_BAND_M = 50
OLD_CORE_RADIUS_M = 420
# Building footprint areas (m²) that switch styling on or off.
OVERHANG_MIN_M2 = 25  # pitched roofs at least this big get eave/verge overhangs
SMALL_M2 = 40  # below: garage/shed-like, no windows or doors
FACHWERK_MIN_M2 = 50  # half-timbering only on old-core houses this big
CHIMNEY_MIN_M2 = 60
INDUSTRIAL_MIN_M2 = 400  # LoD2 function 2xxx (trade/industry) above this gets industrial walls
METAL_MIN_M2 = 600  # industrial buildings above this are metal-clad


def log(msg: str, t0=[time.time()]):
    print(f"[{time.time() - t0[0]:6.1f}s] {msg}", flush=True)


# --------------------------------------------------------------------------
# Data passed between the stages


HEIGHT_LAYERS = {"terr", "top", "eave", "cb", "ct"}  # int16 while building: room for +-1 around 0..255


@dataclass
class Layers:
    """The exported n x n column layers, in export order (see LAYERS).

    Heights are whole voxels above zmin, colours palette indices; the
    meaning of each is in docs/data-contract.md.
    """

    terr: np.ndarray  # ground surface
    top: np.ndarray  # top of the building / bush / trunk column, 0 = none
    eave: np.ndarray  # wall below, roof above; TRUNK_EAVE on trunks
    roof: np.ndarray
    wall: np.ndarray
    ground: np.ndarray
    flags: np.ndarray  # FLAG_* bits and the door direction
    cb: np.ndarray  # floating segment (canopy or overhang) [cb, ct)
    ct: np.ndarray  # 0 = none
    cc: np.ndarray  # floating segment colour

    @classmethod
    def zeros(cls, n: int) -> Layers:
        return cls(**{f.name: np.zeros((n, n), np.int16 if f.name in HEIGHT_LAYERS else np.uint8) for f in fields(cls)})


LAYERS = [f.name for f in fields(Layers)]


@dataclass
class Sources:
    """Everything loaded from disk, on the build grid. The big rasters are
    dropped once the stages that need them have run."""

    grid: Grid
    pal: Palette
    dgm: np.ndarray | None  # terrain height (m)
    dom: np.ndarray | None  # surface height (m)
    dop: np.ndarray | None  # orthophoto RGB, float32 (n, n, 3)
    buildings: list[bld.Building]
    lod2_top: np.ndarray | None  # roof top (m), NaN = no building
    lod2_eave: np.ndarray | None  # eave (m), NaN = none or unknown
    bid: np.ndarray  # index into buildings per cell, -1 = none
    is_b: np.ndarray  # bid >= 0
    features: list[osm.Feature]
    osm: osm.OsmResult
    btags: dict[int, dict]  # building index -> tags of its OSM building

    def drop(self, *names: str) -> None:
        for k in names:
            setattr(self, k, None)


@dataclass
class BuildingStyle:
    """Per-building results of style_buildings that later stages need."""

    base_roof: np.ndarray  # roof colour before ridges and solar panels
    ridged: np.ndarray  # pitched, not the church: gets ridge caps
    overhang: np.ndarray  # ridged and big enough for eave overhangs
    chimneys: list  # (i, j, z, height in voxels)


@dataclass
class Models:
    """Hand-detailed voxel models (church.Model) and the cells they take."""

    block: np.ndarray  # n x n: cells a model replaces or covers
    items: list = field(default_factory=list)
    top: dict = field(default_factory=dict)  # name -> (i0, j0, sx, sy, top z)


# --------------------------------------------------------------------------
# Helpers


def shift(a: np.ndarray, di: int, dj: int, fill) -> np.ndarray:
    """b[j, i] = a[j + dj, i + di], `fill` where that falls off the grid."""
    out = np.full_like(a, fill)
    n0, n1 = a.shape[:2]
    out[max(0, -dj) : n0 - max(0, dj), max(0, -di) : n1 - max(0, di)] = a[max(0, dj) : n0 - max(0, -dj), max(0, di) : n1 - max(0, -di)]
    return out


def window_max(a: np.ndarray, x: float, y: float, r: int) -> int:
    """Max of `a` over the cells within r of cell (int(x), int(y)), clipped to the grid."""
    i, j = int(x), int(y)
    return int(a[max(0, j - r) : j + r + 1, max(0, i - r) : i + r + 1].max())


def classify_ground(d: np.ndarray, pal: Palette) -> np.ndarray:
    """Colour unmapped ground (gardens, yards, verges) from the orthophoto,
    already smoothed (sigma 1 m)."""
    r, g, b = d[..., 0], d[..., 1], d[..., 2]
    exg = 2 * g - r - b
    bright = d.mean(-1)
    sat = d.max(-1) - d.min(-1)
    out = np.full(r.shape, pal["grass1"], np.uint8)
    green = exg > 10
    out[green & (bright < 85)] = pal["grass0"]
    out[green & (bright >= 115)] = pal["grass2"]
    grey = ~green & (sat < 28)
    out[grey & (bright >= 150)] = pal["paving"]
    out[grey & (bright >= 95) & (bright < 150)] = pal["paving_dark"]
    out[~green & ~grey & (r > b + 18) & (bright >= 80)] = pal["soil"]
    out[bright < 70] = pal["grass0"]  # shadows: almost always lawn or hedge edges
    return out


def roof_color(rgb: np.ndarray, pitched: bool, church: bool, pal: Palette) -> int:
    """Map a sunlit orthophoto roof colour to the roof palette.

    DOP20 is bright and hazy (median pitched roof ~ (199, 183, 172)), so
    nearest-RGB matching turns nearly everything grey. Classify by redness
    (R - B) and brightness instead; thresholds come from the village's own
    roof distribution.
    """
    if church:
        return pal["roof_slate"]
    r, g, b = rgb
    rb, bright = r - b, rgb.mean()
    if not pitched:
        if g > r + 4 and g > b + 6:
            return pal["roof_green"]
        return pal["roof_flat_light"] if bright > 185 else pal["roof_flat_dark"]
    if rb >= 38:
        return pal["roof_orange"] if bright > 210 else pal["roof_terracotta"]
    if rb >= 22:
        return pal["roof_terracotta"] if bright > 190 else pal["roof_redbrown"]
    if rb >= 8:
        return pal["roof_brown"] if bright < 195 else pal["roof_redbrown"]
    return pal["roof_anthracite"] if bright < 180 else pal["roof_grey"]


def leaf_colors(dop: np.ndarray, pal: Palette, res: float) -> np.ndarray:
    d = ndi.gaussian_filter(dop, sigma=(1.5 / res, 1.5 / res, 0))
    bright = d.mean(-1)
    out = np.full(bright.shape, pal["leaf1"], np.uint8)
    out[bright < 70] = pal["leaf0"]
    out[bright > 105] = pal["leaf2"]
    out[(bright < 80) & (d[..., 2] >= d[..., 0])] = pal["leaf3"]  # bluish-dark: conifers
    return out


def blur_coarse(a: np.ndarray, sigma: float, f: int = 8) -> np.ndarray:
    """Gaussian blur on an f-times smaller grid, scaled back up. For wide
    sigmas (tens of cells) this is ~10x faster and differs only at the
    thresholded edges."""
    n0, n1 = a.shape
    a = np.pad(a.astype(np.float32), ((0, -n0 % f), (0, -n1 % f)), mode="edge")
    small = a.reshape(a.shape[0] // f, f, a.shape[1] // f, f).mean((1, 3))
    small = ndi.gaussian_filter(small, sigma / f)
    return ndi.zoom(small, f, order=1, grid_mode=True, mode="nearest")[:n0, :n1]


def u8(name: str, a: np.ndarray) -> np.ndarray:
    """Checked cast of an exported layer: fail loudly instead of wrapping."""
    lo, hi = int(a.min()), int(a.max())
    if lo < 0 or hi > 255:
        raise SystemExit(f"layer {name}: values {lo}..{hi} don't fit a byte (heights: raise --res)")
    return np.ascontiguousarray(a, dtype=np.uint8)


def ridge_mask(top_v: np.ndarray, bid: np.ndarray) -> np.ndarray:
    """Cells on a roof ridge: a maximum across the ridge along i or j.

    Within one building, the cell is >= its neighbours one step either way
    and > those two steps away, so a ridge up to two cells wide qualifies
    but slopes (monotonic) and broad plateaus don't.
    """
    def nb(di, dj):
        return np.where(shift(bid, di, dj, -1) == bid, shift(top_v, di, dj, -1), -1)

    out = np.zeros(top_v.shape, bool)
    for di, dj in ((1, 0), (0, 1)):
        out |= (top_v >= nb(di, dj)) & (top_v >= nb(-di, -dj)) & (top_v > nb(2 * di, 2 * dj)) & (top_v > nb(-2 * di, -2 * dj))
    return out


def resolution(s: str) -> float:
    """argparse type for --res: whole cells must tile the 1 km source tiles."""
    try:
        res = float(s)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a number: {s!r}") from None
    if not res > 0:
        raise argparse.ArgumentTypeError(f"{s}: must be positive")
    if res >= 1:
        ok = res.is_integer() and 1000 % int(res) == 0
    else:
        ok = abs(1 / res - round(1 / res)) < 1e-6
    if not ok:
        raise argparse.ArgumentTypeError(
            f"{s}: needs a whole number of metres that divides 1000 (1, 2, 4, 5, ...) or 1/k for a whole k (0.5, 0.25, 0.2, ...)")
    return res


# --------------------------------------------------------------------------
# Stages, in the order main() runs them


def load_sources(grid: Grid, pal: Palette) -> Sources:
    """Rasters (DGM1, DOM1, DOP20), LoD2 buildings and OSM, on the grid."""
    dgm = load_height("dgm1", grid)
    dom = load_height("dom1", grid)
    dop = load_dop(grid)
    log(f"rasters loaded: terrain {dgm.min():.1f}..{dgm.max():.1f} m")

    buildings, top, eave, bid = bld.rasterize(grid)
    is_b = bid >= 0
    log(f"buildings: {len(buildings)}")

    village = blur_coarse(is_b, VILLAGE_SIGMA_M / grid.res) > VILLAGE_THRESHOLD
    features = osm.load(grid)
    o = osm.rasterize(features, grid, pal, village, dop)
    btags = osm.building_tags(features, grid, bid)
    log(f"osm: {len(features)} features, {len(o.street_labels)} street labels, {len(o.pois)} POIs")
    return Sources(grid, pal, dgm, dom, dop, buildings, top, eave, bid, is_b, features, o, btags)


def quantise(src: Sources) -> tuple[Layers, float]:
    """Heights -> voxels: terrain, building tops and eaves. Returns fresh
    layers (the rest still zero) and zmin, the height (m) of voxel 0."""
    res, is_b, bid = src.grid.res, src.is_b, src.bid
    zmin = float(np.floor(src.dgm.min())) - 4 * res
    q = lambda a: np.clip(np.round((a - zmin) / res), 0, 255).astype(np.int16)
    L = Layers.zeros(src.grid.n)
    L.terr = terr = q(ndi.gaussian_filter(src.dgm, 0.7 / res))
    terr[src.osm.water] -= 1

    top, eave = L.top, L.eave
    top[is_b] = np.maximum(q(src.lod2_top[is_b]), terr[is_b] + 1)
    has_eave = is_b & np.isfinite(src.lod2_eave)
    eave[is_b] = top[is_b]
    eave[has_eave] = np.minimum(q(src.lod2_eave[has_eave]), top[has_eave])
    # Some LoD2 eaves sit at or below the ground (~40 buildings, flat or with
    # no roof type: the attribute holds the ground height). Every visible
    # voxel is then "above the eave", so the viewer draws no storeys, windows
    # or doors. Flat roofs drop such an eave as if it were missing (eave =
    # top, like flat roofs without one); pitched roofs clamp it to the ground.
    pitched = np.array([b.pitched for b in src.buildings], bool)
    low = np.zeros(len(src.buildings), bool)
    low[bid[is_b & (eave <= terr)]] = True
    flat_low = is_b & (low & ~pitched)[np.maximum(bid, 0)]
    eave[flat_low] = top[flat_low]
    eave[is_b] = np.maximum(eave[is_b], terr[is_b])
    return L, zmin


def canopy_height(src: Sources) -> np.ndarray:
    """Smoothed normalised surface model (DOM - DGM, m): vegetation height."""
    return ndi.gaussian_filter(np.clip(src.dom - src.dgm, 0, 40), 0.8 / src.grid.res)


def paint_ground(src: Sources, L: Layers) -> tuple[np.ndarray, np.ndarray]:
    """Ground colours: OSM, with unmapped cells classified from the smoothed
    orthophoto. The same photo gives the vegetation inputs, returned as
    (leafy mask, leaf colours)."""
    pal, res, dop = src.pal, src.grid.res, src.dop
    dop_s = ndi.gaussian_filter(dop, sigma=(1.0 / res, 1.0 / res, 0))
    L.ground = ground = src.osm.ground.copy()
    dop_ground = classify_ground(dop_s, pal)
    ground[ground == 0] = dop_ground[ground == 0]
    exg = 2 * dop_s[..., 1] - dop_s[..., 0] - dop_s[..., 2]
    leafy = (exg > 4) | (dop_s.mean(-1) < 75)
    del dop_s, exg, dop_ground
    return leafy, leaf_colors(dop, pal, res)


def old_core_mask(src: Sources) -> np.ndarray:
    grid = src.grid
    n = grid.n
    img = Image.new("1", (n, n), 0)
    d = ImageDraw.Draw(img)
    for f in src.features:
        if f.kind == "way" and f.tags.get("name") in OLD_CORE_STREETS:
            for ln in f.lines:
                d.line([tuple(p) for p in ln], fill=1, width=grid.cells_floor(OLD_CORE_BAND_M))
    ci, cj = grid.lonlat_to_cell(CHURCH_LATLON[1], CHURCH_LATLON[0])
    jj, ii = np.ogrid[0:n, 0:n]
    return np.asarray(img, bool) & (np.hypot(ii - ci, jj - cj) < OLD_CORE_RADIUS_M / grid.res)


@dataclass
class DoorSites:
    """Where doors may go: per DIRS direction, wall cells that face open
    ground and are tall enough for a door."""

    bid: np.ndarray
    terr: np.ndarray
    road_dist: np.ndarray  # cells to the nearest OSM street
    edge: list[np.ndarray]  # building cells whose DIRS[d] neighbour is open
    ok: list[np.ndarray]  # edge cells with room for the door height
    width: int  # door width, cells
    res: float


def door_sites(src: Sources, L: Layers) -> DoorSites:
    # Doors go on the wall facing the nearest street (OSM streets only; the
    # DOP fill also paints yards as paving).
    grid, pal, is_b = src.grid, src.pal, src.is_b
    road_dist = ndi.distance_transform_edt(~np.isin(src.osm.ground, [pal[c] for c in osm.STREET_SURFACES]))
    height = grid.cells(2.5)  # wall must clear the 2 m door
    edge = [is_b & ~shift(is_b, di, dj, True) for di, dj in DIRS]
    ok = [e & (L.eave - L.terr >= height) for e in edge]
    return DoorSites(src.bid, L.terr, road_dist, edge, ok, grid.cells(1.0), grid.res)


def place_door(s: DoorSites, flags: np.ndarray, k: int, ci: np.ndarray, cj: np.ndarray) -> bool:
    """Put building k's door (cells ci, cj) on its best wall: near a street,
    off corners, not below rising ground. False if no wall fits one."""
    n = s.bid.shape[0]
    best = None
    for dd, (di, dj) in enumerate(DIRS):
        ai, aj = abs(dj), abs(di)  # runs along the wall
        sel = s.ok[dd][cj, ci]
        i0, j0 = ci[sel], cj[sel]
        if not len(i0):
            continue

        def along(step, mask):
            i, j = i0 + step * ai, j0 + step * aj
            inside = (i >= 0) & (i < n) & (j >= 0) & (j < n)
            i, j = i.clip(0, n - 1), j.clip(0, n - 1)
            return inside & mask[j, i] & (s.bid[j, i] == k)

        ok = np.ones(len(i0), bool)
        for step in range(1, s.width):
            ok &= along(step, s.ok[dd])
        # Keep doors off wall corners and away from ground rising outside.
        corner = ~(along(-1, s.edge[dd]) & along(s.width, s.edge[dd]))
        oi, oj = i0 + di, j0 + dj
        score = s.road_dist[oj, oi] + corner * (3 / s.res) + (s.terr[oj, oi] > s.terr[j0, i0]) * (5 / s.res)
        score = np.where(ok, score, np.inf)
        m = int(score.argmin())
        if np.isfinite(score[m]) and (best is None or score[m] < best[0]):
            best = (score[m], dd, int(i0[m]), int(j0[m]), ai, aj)
    if best is None:
        return False
    _, dd, i, j, ai, aj = best
    for step in range(s.width):
        flags[j + step * aj, i + step * ai] |= FLAG_DOOR | (dd << DOOR_DIR_SHIFT)
    return True


def style_buildings(src: Sources, L: Layers) -> BuildingStyle:
    """Roof and wall colours, window/half-timbering/door flags, chimneys."""
    grid, pal, buildings, bid = src.grid, src.pal, src.buildings, src.bid
    n, res = grid.n, grid.res
    top_v, terr_v = L.top, L.terr
    old_core = old_core_mask(src)
    doors_at = door_sites(src, L)
    pastel = [pal[f"wall_{k}"] for k in ("cream", "white", "sand", "yellow", "salmon", "pale_green", "pale_blue")]
    modern = [pal[f"wall_{k}"] for k in ("white", "white", "cream", "sand", "grey", "yellow")]

    order = np.argsort(bid.ravel(), kind="stable")
    flat_bid = bid.ravel()[order]
    starts = np.searchsorted(flat_bid, np.arange(len(buildings)))
    ends = np.searchsorted(flat_bid, np.arange(len(buildings)), side="right")
    dop_flat = src.dop.reshape(-1, 3)
    style = BuildingStyle(np.zeros(len(buildings), np.uint8), np.zeros(len(buildings), bool), np.zeros(len(buildings), bool), [])
    doors = houses = 0
    for k, b in enumerate(buildings):
        cells = order[starts[k] : ends[k]]
        if len(cells) == 0:
            continue
        cj, ci = np.divmod(cells, n)
        area = len(cells) * res * res
        tags = src.btags.get(k, {})
        btype = tags.get("building", "yes")
        fcode = b.function_code
        church = fcode in CHURCH_FUNCTIONS or btype in ("church", "chapel") or tags.get("amenity") == "place_of_worship"
        h = stable_hash(b.gid)

        # Roof: sunlit half of the orthophoto pixels, snapped to the palette.
        cols = dop_flat[cells]
        bright = cols.mean(1)
        lit = cols[bright >= np.median(bright)]
        base = roof_color(lit.mean(0), b.pitched, church, pal)
        style.base_roof[k] = base
        style.ridged[k] = b.pitched and not church
        style.overhang[k] = style.ridged[k] and area >= OVERHANG_MIN_M2
        rc = np.full(len(cells), base, np.uint8)
        if b.pitched and not church:
            # Solar panels: clearly darker than the roof and blue-tinted.
            solar = (bright < 0.62 * lit.mean()) & (cols[:, 2] > cols[:, 0] - 4) & (bright < 110)
            if solar.sum() * res * res >= 4:
                rc[solar] = pal["roof_solar"]
        L.roof[cj, ci] = rc

        # Walls: OSM building type first, then LoD2 function, then location.
        small = area < SMALL_M2
        in_core = old_core[cj, ci].mean() > 0.5
        residential = False
        f = 0
        if church:
            wc = pal["wall_white"]
        elif btype in ("garage", "garages", "carport", "roof") or (small and btype in ("yes", "shed")):
            wc = pal["wall_grey"]
        elif btype in ("shed", "farm_auxiliary", "barn", "stable"):
            wc = pal["wall_barn"] if h % 3 else pal["wall_brick"]
        elif btype in ("industrial", "warehouse", "retail", "commercial", "service") or (fcode.startswith("2") and area > INDUSTRIAL_MIN_M2):
            wc = pal["wall_metal"] if area > METAL_MIN_M2 else pal["wall_grey"]
            f |= FLAG_WINDOWS
        elif btype in ("school", "kindergarten", "sports_centre") or tags.get("amenity") in ("school", "kindergarten"):
            wc = pal["wall_yellow"]
            f |= FLAG_WINDOWS
        else:
            wc = (pastel if in_core else modern)[h % (7 if in_core else 6)]
            if not small:
                f |= FLAG_WINDOWS
                residential = True
            if in_core and b.pitched and area >= FACHWERK_MIN_M2 and h % 10 < 4:
                f |= FLAG_FACHWERK
                wc = pal["wall_white"] if h % 2 else pal["wall_cream"]
        if (top_v[cj, ci].max() - terr_v[cj, ci].min()) < 3 / res:
            f &= ~FLAG_WINDOWS
        L.wall[cj, ci] = wc
        L.flags[cj, ci] = f
        if residential and f & FLAG_WINDOWS:
            houses += 1
            doors += place_door(doors_at, L.flags, k, ci, cj)

        # Chimney on most pitched houses: a cell just below the ridge, poking
        # out above it (1 m above the local roof at 0.5 m voxels).
        if b.pitched and not church and area >= CHIMNEY_MIN_M2 and not small and h % 4 != 0 and btype not in ("garage", "barn", "farm_auxiliary"):
            tv = top_v[cj, ci]
            below = grid.cells(0.5)
            cand_cells = np.nonzero(tv == tv.max() - below)[0]
            if len(cand_cells) == 0:
                cand_cells = np.nonzero(tv == tv.max())[0]
            c = cand_cells[(h >> 8) % len(cand_cells)]
            style.chimneys.append((int(ci[c]), int(cj[c]), int(tv[c]), below + grid.cells(0.5)))
    log(f"building colours assigned ({doors}/{houses} houses got a door)")
    return style


def add_ridge_caps(src: Sources, L: Layers, ridged: np.ndarray) -> None:
    """Darker variant of the roof colour along pitched ridges."""
    pal = src.pal
    ridge_lut = np.arange(256, dtype=np.uint8)
    for name in RIDGED_ROOFS:
        ridge_lut[pal[f"roof_{name}"]] = pal[f"roof_{name}_ridge"]
    ridge = ridge_mask(L.top, src.bid) & src.is_b & ridged[src.bid] & (L.roof != pal["roof_solar"])
    L.roof[ridge] = ridge_lut[L.roof[ridge]]
    log(f"ridge caps: {ridge.sum()} cells")


def place_models(src: Sources, L: Layers, zmin: float) -> Models:
    """Hand-detailed models replace their buildings' columns (the church)."""
    grid, pal = src.grid, src.pal
    n = grid.n
    models = Models(np.zeros((n, n), bool))
    ci, cj = grid.lonlat_to_cell(CHURCH_LATLON[1], CHURCH_LATLON[0])
    if not (0 <= ci < n and 0 <= cj < n and src.bid[int(cj), int(ci)] >= 0):
        return models
    built = build_church(grid, pal, src.buildings, src.bid, L.top, L.eave, L.terr, zmin)
    if built is None:
        log("church model: nave not found, skipped")
        return models
    m, rmask = built
    sz, sy, sx = m.vox.shape
    foot = np.zeros((n, n), bool)
    foot[m.j0 : m.j0 + sy, m.i0 : m.i0 + sx] = m.vox.any(0)[: n - m.j0, : n - m.i0]
    for a in (L.top, L.eave, L.flags, L.roof, L.wall):
        a[rmask] = 0
    L.ground[rmask] = pal["paving"]
    models.block = rmask | foot
    models.items.append(m)
    models.top[m.name] = (m.i0, m.j0, sx, sy, m.z0 + sz)
    log(f"model {m.name}: {sx}x{sy}x{sz} voxels at ({m.i0}, {m.j0}, {m.z0}), replaces {rmask.sum()} cells")
    return models


def add_vegetation(src: Sources, L: Layers, block: np.ndarray, ndsm: np.ndarray, leafy: np.ndarray, leaf: np.ndarray) -> None:
    """Bushes, tree canopies and trunks from the normalised surface model."""
    grid, pal = src.grid, src.pal
    res, terr = grid.res, L.terr
    blocked = ndi.binary_dilation(src.is_b | block, iterations=grid.cells(2)) | src.osm.water
    veg = (ndsm > 2.2) & ~blocked & leafy
    veg = ndi.binary_opening(veg, iterations=grid.cells(1))
    del blocked

    hv = np.round(ndsm / res).astype(np.int16)
    bush = veg & (hv <= grid.cells(4))
    tree = veg & (hv > grid.cells(4))
    # Bushes (up to 4 m): solid from the ground up, stored as a "building" column of leaves.
    L.top[bush] = terr[bush] + hv[bush]
    L.eave[bush] = terr[bush]
    L.roof[bush] = leaf[bush]
    L.wall[bush] = leaf[bush]
    # Trees: floating canopy over the lower ~45% of the height.
    L.ct[tree] = terr[tree] + hv[tree]
    depth = np.clip(np.round(hv * 0.6), grid.cells(2), None).astype(np.int16)
    L.cb[tree] = np.maximum(terr[tree] + grid.cells(2), L.ct[tree] - depth[tree])
    L.cc[tree] = leaf[tree]
    # Trunks at local height maxima, from the ground up to the canopy.
    peaks = tree & (ndsm == ndi.maximum_filter(ndsm, size=grid.cells_floor(5) | 1)) & (ndsm > 5)
    L.top[peaks] = L.cb[peaks]
    L.eave[peaks] = TRUNK_EAVE
    L.roof[peaks] = L.wall[peaks] = pal["trunk"]
    log(f"vegetation: {tree.sum()} canopy cells, {bush.sum()} bush cells, {peaks.sum()} trunks")


def add_hedges(src: Sources, L: Layers, block: np.ndarray) -> None:
    """Hedges and garden walls: low solid columns on free cells."""
    o = src.osm
    rm = (o.raise_h > 0) & (L.top == 0) & ~block
    L.top[rm] = L.terr[rm] + np.round(o.raise_h[rm] / src.grid.res).clip(1).astype(np.int16)
    L.eave[rm] = L.terr[rm]
    L.roof[rm] = L.wall[rm] = o.raise_c[rm]


def add_overhangs(src: Sources, L: Layers, block: np.ndarray, style: BuildingStyle) -> None:
    """Eave/verge overhangs: a one-voxel roof slab on free cells around
    pitched roofs, at the lowest adjacent roof top, so it steps along gables.
    Stored in the floating-segment layers the trees use."""
    n, is_b, bid = src.grid.n, src.is_b, src.bid
    eligible = is_b & style.overhang[bid] & ~block
    free = ~is_b & (L.top == 0) & (L.ct == 0) & ~block
    base_cell = np.where(is_b, style.base_roof[bid], 0).astype(np.uint8)
    BIG = 1 << 14  # above any height; fits the int16 layers
    oh_h = np.full((n, n), BIG, np.int32)
    oh_c = np.zeros((n, n), np.uint8)
    for di in (-1, 0, 1):
        for dj in (-1, 0, 1):
            if di or dj:
                t = np.where(shift(eligible, di, dj, False), shift(L.top, di, dj, BIG), BIG)
                lower = t < oh_h
                oh_h[lower] = t[lower]
                oh_c[lower] = shift(base_cell, di, dj, 0)[lower]
    oh = free & (oh_h < BIG) & (oh_h - 1 > L.terr + src.grid.cells(1))
    L.cb[oh], L.ct[oh], L.cc[oh] = oh_h[oh] - 1, oh_h[oh], oh_c[oh]
    L.cb[block] = L.ct[block] = L.cc[block] = 0
    log(f"overhangs: {oh.sum()} cells")


def place_props(src: Sources, L: Layers, block: np.ndarray, col_top: np.ndarray, chimneys: list):
    """Sparse voxels (i, j, z, colour): lamps, floodlights,
    chimneys, headstones. Returns (props, bus stop labels, floodlight heads,
    home pitch)."""
    grid, pal, o = src.grid, src.pal, src.osm
    n, res = grid.n, grid.res
    props: list[tuple[int, int, int, int]] = []

    def pole(x, y, height, head, extra=()):
        i, j = math.floor(x), math.floor(y)  # cell (i, j) spans [i, i+1) x [j, j+1)
        if not (0 <= i < n and 0 <= j < n) or src.is_b[j, i] or block[j, i]:
            return None
        z0 = int(col_top[j, i])
        for z in range(z0, z0 + height):
            props.append((i, j, z, pal["pole"]))
        props.append((i, j, z0 + height, head))
        for c in extra:
            props.append((i, j, z0 + height + 1, c))
        return z0

    lamps = sum(pole(p[0], p[1], grid.cells(4, lo=3), pal["lamp"]) is not None for p in o.lamps)
    bus_labels = []
    for p, name in o.bus_stops:
        # No pole voxels: the viewer builds the stops (stele, shelter, kerb;
        # web/src/features/buses/stops.js). Stops come in pairs (one per
        # direction): one label per pair.
        bi, bj = int(p[0]), int(p[1])
        z0 = int(col_top[bj, bi]) if 0 <= bi < n and 0 <= bj < n else None
        near_same = any(l["text"] == (name or "Bus") and math.hypot(l["x"] - p[0], l["y"] - p[1]) < 120 / res for l in bus_labels)
        if z0 is not None and not near_same:
            bus_labels.append({"text": name or "Bus", "x": float(p[0]), "y": float(p[1]), "z": z0 + grid.cells(6), "kind": "bus", "cat": "bus-stop", "tier": 2})
    floodlights = []
    home_pitch = None
    for centre, Lp, Wp, ang, tags in o.pitches:
        if tags.get("lit") != "yes":
            continue
        # Only one lit soccer pitch falls inside the village crop: the
        # Sportplatz an der Römerhalle, which the match overlay hangs off.
        pi, pj = int(centre[0]), int(centre[1])
        if 0 <= pi < n and 0 <= pj < n:
            home_pitch = {"x": float(centre[0]), "y": float(centre[1]), "L": Lp, "W": Wp, "angle": ang, "z": int(L.terr[pj, pi])}
        c, s = math.cos(ang), math.sin(ang)
        for u in (-0.35 * Lp, 0.35 * Lp):
            for v in (-(Wp / 2 + 1.5 / res), Wp / 2 + 1.5 / res):  # masts 1.5 m outside the touchline
                x, y = centre[0] + u * c - v * s, centre[1] + u * s + v * c
                z0 = pole(x, y, grid.cells(16), pal["flood_head"], (pal["flood_head"],))
                if z0 is not None:
                    floodlights.append([math.floor(x), math.floor(y), z0 + grid.cells(16)])
    for i, j, z, hgt in chimneys:
        props += [(i, j, z + dz, pal["chimney"]) for dz in range(hgt)]
    # Headstones on a 3 x 2 m lattice, ~1 m tall, 60% of plots taken.
    cj, ci = np.nonzero(o.cemetery & (L.top == 0) & ~block & ~np.isin(L.ground, [pal["path"], pal["paving"], pal["asphalt"]]))
    keep = (ci % grid.cells(3) == grid.cells(1)) & (cj % grid.cells(2) == 0) & (((ci * 73856093) ^ (cj * 19349663)) % 10 < 6)
    for i, j in zip(ci[keep], cj[keep]):
        props += [(int(i), int(j), int(L.terr[j, i]) + dz, pal["stone"]) for dz in range(grid.cells(1))]
    log(f"props: {len(props)} voxels ({lamps}/{len(o.lamps)} lamps, {len(o.bus_stops)} bus stops, {len(floodlights)} floodlights, {len(chimneys)} chimneys)")
    return props, bus_labels, floodlights, home_pitch


def place_labels(src: Sources, L: Layers, model_top: dict, col_top: np.ndarray, bus_labels: list) -> list[dict]:
    """meta.labels: street names (flat on the road), POIs and bus stops, with heights."""
    grid = src.grid
    res = grid.res
    labels = []
    for lab in src.osm.street_labels:
        lab["z"] = window_max(L.terr, lab["x"], lab["y"], grid.cells_floor(12)) + 0.15
        labels.append(lab)
    for lab in src.osm.pois:
        lab["z"] = window_max(col_top, lab["x"], lab["y"], grid.cells_floor(10)) + grid.cells(40 if lab["kind"] == "place" else 3)
        for mi, mj, sx, sy, mtop in model_top.values():
            # The model isn't in col_top, so a POI over it floats above its top.
            if lab["kind"] == "church" and mi - 10 / res <= lab["x"] <= mi + sx + 10 / res and mj - 10 / res <= lab["y"] <= mj + sy + 10 / res:
                lab["z"] = max(lab["z"], mtop + grid.cells(3))
        labels.append(lab)
    return labels + bus_labels


def export(name: str, src: Sources, L: Layers, models: Models, **parts) -> None:
    """Write data/build/<name>.{bin.gz,json} and the preview. `parts` are the
    remaining meta entries (props, labels, floodlights, pitch, landmarks)."""
    grid, pal = src.grid, src.pal
    over = max([int(a.max()) for a in (L.terr, L.top, L.ct)] + [v[4] for v in models.top.values()])
    if over > 255:
        raise SystemExit(f"height {over} exceeds 255 voxels; raise --res")
    blob = gzip.compress(b"".join(u8(k, getattr(L, k)).tobytes() for k in LAYERS), 6)

    meta = {
        "version": FORMAT_VERSION, "name": name, "n": grid.n, "res": grid.res,
        "layers": LAYERS, "palette": pal.colors, "pal": pal.names,
        "props": [list(p) for p in parts["props"]], "labels": parts["labels"], "floodlights": parts["floodlights"],
        "pitch": parts["pitch"], "fixtures": json.loads((ROOT / "data/fixtures.json").read_text()),
        "models": [
            {
                "name": m.name, "i": m.i0, "j": m.j0, "z": m.z0,
                "sx": m.vox.shape[2], "sy": m.vox.shape[1], "sz": m.vox.shape[0],
                # C order: flat index = (z * sy + y) * sx + x
                "data": base64.b64encode(gzip.compress(u8(f"model {m.name}", m.vox).tobytes(), 9)).decode(),
            }
            for m in models.items
        ],
        "geo": geo_affine(grid), "landmarks": parts["landmarks"], "ways": src.osm.ways,
        "buildings": len(src.buildings), "attribution": "Geodaten: © HVBG Hessen (dl-de/by-2-0) · Karte: © OpenStreetMap-Mitwirkende (ODbL)",
    }
    out_dir = ROOT / "data/build"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{name}.bin.gz").write_bytes(blob)
    (out_dir / f"{name}.json").write_text(json.dumps(meta))
    write_preview(name, meta, blob)
    log(f"wrote {name}: {len(blob) / 1e6:.2f} MB gz, max height {over} voxels, palette {len(pal.colors)}, {len(meta['labels'])} labels")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--res", type=resolution, default=0.5, help="voxel size, m (default 0.5)")
    ap.add_argument("--size", type=float, default=CROP_M)
    ap.add_argument("--center", type=str, default=f"{CENTER[0]},{CENTER[1]}")
    ap.add_argument("--name", type=str, default=None)
    args = ap.parse_args()

    lat, lon = map(float, args.center.split(","))
    grid = Grid.around(lat, lon, args.size, args.res)
    pal = make_palette()

    src = load_sources(grid, pal)
    L, zmin = quantise(src)
    ndsm = canopy_height(src)
    src.drop("dgm", "dom", "lod2_top", "lod2_eave")
    leafy, leaf = paint_ground(src, L)
    style = style_buildings(src, L)
    src.drop("dop")
    add_ridge_caps(src, L, style.ridged)
    models = place_models(src, L, zmin)
    chimneys = [c for c in style.chimneys if not models.block[c[1], c[0]]]
    add_vegetation(src, L, models.block, ndsm, leafy, leaf)
    del ndsm, leafy, leaf
    add_hedges(src, L, models.block)
    add_overhangs(src, L, models.block, style)

    col_top = np.maximum(L.terr, L.top)
    props, bus_labels, floodlights, pitch = place_props(src, L, models.block, col_top, chimneys)
    labels = place_labels(src, L, models.top, col_top, bus_labels)
    # Clickable landmarks (data/landmarks.json, from fetch_wiki.py).
    landmarks = lm.export(grid, src.bid, models.block, models.top, labels, col_top, L.terr, log)
    export(args.name or f"ow_{grid.res:g}m", src, L, models,
           props=props, labels=labels, floodlights=floodlights, pitch=pitch, landmarks=landmarks)


def geo_affine(grid: Grid) -> list[float]:
    """Affine lon/lat -> fractional cell fit, so the viewer can place live data
    (bus positions) without a projection library: i = a*lon + b*lat + c,
    j = d*lon + e*lat + f. Over 2 km UTM is linear to well under a voxel."""
    ii, jj = np.meshgrid(np.linspace(-0.25, 1.25, 7) * grid.n, np.linspace(-0.25, 1.25, 7) * grid.n)
    lon, lat = TO_WGS.transform(grid.x0 + ii.ravel() * grid.res, grid.y0 + jj.ravel() * grid.res)
    A = np.column_stack([lon, lat, np.ones_like(lon)])
    ci, *_ = np.linalg.lstsq(A, ii.ravel(), rcond=None)
    cj, *_ = np.linalg.lstsq(A, jj.ravel(), rcond=None)
    err = max(np.abs(A @ ci - ii.ravel()).max(), np.abs(A @ cj - jj.ravel()).max()) * grid.res
    if err > 0.5:
        raise SystemExit(f"geo affine fit error {err:.2f} m")
    return [*map(float, ci), *map(float, cj)]


VIEWER_BUNDLE = ROOT / "web/dist/index.html"
VIEWER_SOURCES = ["web/index.html", "web/src", "web/fonts", "package.json", "package-lock.json", "vite.config.js"]


def viewer_bundle() -> str:
    """The built viewer (npm run build: web/dist/index.html, JS, CSS and font
    inlined). Rebuilt here first when it's missing or older than its sources."""
    newest = max(f.stat().st_mtime for p in VIEWER_SOURCES for f in ([ROOT / p] if (ROOT / p).is_file() else (ROOT / p).rglob("*")) if f.is_file())
    if not VIEWER_BUNDLE.exists() or VIEWER_BUNDLE.stat().st_mtime < newest:
        npm = shutil.which("npm")
        if not npm or not (ROOT / "node_modules").is_dir():
            raise SystemExit(f"{VIEWER_BUNDLE.relative_to(ROOT)} is missing or older than web/src: run `npm install && npm run build`")
        print("viewer bundle out of date: npm run build", flush=True)
        subprocess.run([npm, "run", "build"], cwd=ROOT, check=True, stdout=sys.stderr)
    return VIEWER_BUNDLE.read_text()


def write_preview(name: str, meta: dict, blob: bytes, view: dict | None = None, suffix: str = "") -> Path:
    """Self-contained HTML (viewer bundle + build data inlined) that opens
    straight from disk, offline."""
    html = viewer_bundle()
    # JSON goes inside <script> tags: "</" (e.g. in Wikipedia text) would end them.
    js = lambda obj: json.dumps(obj).replace("</", "<\\/")
    data = (
        f'<script id="meta" type="application/json">{js(meta)}</script>\n'
        f'<script id="view" type="application/json">{js(view)}</script>\n'
        f'<script id="data" type="text/plain">{base64.b64encode(blob).decode()}</script>'
    )
    mark = "<!--__BUILD_DATA__-->"
    if html.count(mark) != 1:
        raise SystemExit(f"{VIEWER_BUNDLE.relative_to(ROOT)}: expected one {mark} placeholder")
    html = html.replace(mark, data)
    # The main viewer lives in web/; camera-preset variants (screenshots) go to
    # the gitignored build dir so web/ stays a single viewer.
    out = ROOT / (f"data/build/preview_{name}{suffix}.html" if suffix else f"web/preview_{name}.html")
    out.write_text(html)
    return out


if __name__ == "__main__":
    main()
