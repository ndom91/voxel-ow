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
from scipy.spatial import ConvexHull, QhullError, cKDTree

import buildings as bld
import landmarks as lm
import osm
from church import build_model as build_church
from common import (CENTER, CHURCH_FUNCTIONS, CHURCH_LATLON, CROP_M, RIDGED_ROOFS, ROOT, TO_WGS, Grid, Palette, load_local_fixes,
                    load_dop, load_height, make_palette, min_area_rect, stable_hash)

FORMAT_VERSION = 1  # meta["version"]; bump when docs/data-contract.md changes incompatibly

# flags bits: 1 windows, 2 half-timbering, 4 door; bits 3-4 hold the door's
# facing as an index into DIRS; bits 5-6 the shutter colour (0 none, k =
# palette "shutter<k>"); 128 flower boxes under the ground-floor windows.
FLAG_WINDOWS, FLAG_FACHWERK, FLAG_DOOR, FLAG_BOXES = 1, 2, 4, 128
DOOR_DIR_SHIFT = 3
SHUTTER_SHIFT = 5
SHUTTER_SHARE = 0.35  # of non-Fachwerk houses; more turns streets into stripes
DIRS = [(1, 0), (-1, 0), (0, 1), (0, -1)]  # (di, dj): east, west, north, south
TRUNK_EAVE = 255  # eave of a tree-trunk column: the whole trunk is "wall"

# Village (gets sidewalks): building cells blurred with this sigma, then thresholded.
VILLAGE_SIGMA_M = 25
VILLAGE_THRESHOLD = 0.06
# Old core (pastel walls, half-timbering): a band this wide along the old
# streets, within this distance of the church.
# The Ortskern: the old streets (Ober-Wöllstadt has no Hauptstraße; the old
# through road is Hanauer / Gießener Straße), plus everything this close to
# the church.
OLD_CORE_STREETS = {"Obergasse", "Untergasse", "Mittelgasse", "Kirchgasse", "Gäßchen", "Gässchen", "Hanauer Straße", "Gießener Straße",
                    "Marienstraße", "Im Holzhain"}
OLD_CORE_BAND_M = 50
OLD_CORE_RADIUS_M = 420
ORTSKERN_CHURCH_M = 150
FACHWERK_SHARE = 0.5  # of the old-core houses that qualify; plus every OSM start_date < 1900
# Building footprint areas (m²) that switch styling on or off.
PITCH_FEATHER_M = 4.0  # ground around a levelled pitch eases into it over this
OVERHANG_MIN_M2 = 25  # pitched roofs at least this big get eave/verge overhangs
SMALL_M2 = 40  # below: garage/shed-like, no windows or doors
FACHWERK_MIN_M2 = 50  # half-timbering only on old-core houses this big
CHIMNEY_MIN_SIDE_M = 3  # chimneys only on houses at least this wide (handoff: 6 x 6 voxels)
INDUSTRIAL_MIN_M2 = 400  # LoD2 function 2xxx (trade/industry) above this gets industrial walls
METAL_MIN_M2 = 600  # industrial buildings above this are metal-clad


def log(msg: str, t0=[time.time()]):
    print(f"[{time.time() - t0[0]:6.1f}s] {msg}", flush=True)


# --------------------------------------------------------------------------
# Data passed between the stages


HEIGHT_LAYERS = {"terr", "top", "eave", "cb", "ct"}  # int16 while building: room for +-1 around 0..255
WDIR_NONE = 0  # wdir: no wall direction (not a building, or one square to the grid)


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
    wdir: np.ndarray  # building's wall direction mod 90 degrees: 1 + half-degrees, 0 = none

    @classmethod
    def zeros(cls, n: int, rows: int | None = None) -> Layers:
        shape = (rows or n, n)
        return cls(**{f.name: np.zeros(shape, np.int16 if f.name in HEIGHT_LAYERS else np.uint8) for f in fields(cls)})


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
    village: np.ndarray  # built-up area (gets sidewalks, gardens)
    terr_m: np.ndarray | None = None  # smoothed terrain (m) that L.terr quantises; for the house tiles
    low_eave: np.ndarray | None = None  # per building: LoD2 eave at or below the ground (quantise)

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
    house: np.ndarray  # residential with windows (gardens, fences, beds)
    street_dir: np.ndarray  # (n_buildings, 2): outward normal of the street-facing wall, 0 if unknown
    ang: np.ndarray | None = None  # per building: long-side angle of its footprint rectangle (radians)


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
    return Sources(grid, pal, dgm, dom, dop, buildings, top, eave, bid, is_b, features, o, btags, village)


def quantise(src: Sources) -> tuple[Layers, float]:
    """Heights -> voxels: terrain, building tops and eaves. Returns fresh
    layers (the rest still zero) and zmin, the height (m) of voxel 0."""
    res = src.grid.res
    zmin = float(np.floor(src.dgm.min())) - 4 * res
    L = Layers.zeros(src.grid.n)
    src.terr_m = flatten_pitches(ndi.gaussian_filter(src.dgm, 0.7 / res), src.osm.pitch_id, src.grid)
    L.terr = terr = quantiser(zmin, res)(src.terr_m)
    terr[src.osm.water] -= 1
    pitched = np.array([b.pitched for b in src.buildings], bool)
    src.low_eave = building_heights(L, src.lod2_top, src.lod2_eave, src.bid, pitched, zmin, res)
    return L, zmin


def flatten_pitches(terr_m: np.ndarray, pitch_id: np.ndarray, grid: Grid) -> np.ndarray:
    """Sports pitches are levelled in reality, but the DGM slopes across
    them: set each pitch to its median height and ease the ground around it
    into that over PITCH_FEATHER_M, so there's no wall at the edge."""
    out = terr_m.copy()
    feather = PITCH_FEATHER_M / grid.res
    for k in range(1, int(pitch_id.max()) + 1):
        m = pitch_id == k
        if not m.any():
            continue
        flat = float(np.median(terr_m[m]))
        jj, ii = np.nonzero(m)
        pad = int(np.ceil(feather)) + 1
        sl = (slice(max(jj.min() - pad, 0), jj.max() + pad + 1), slice(max(ii.min() - pad, 0), ii.max() + pad + 1))
        d = ndi.distance_transform_edt(~m[sl])  # 0 on the pitch
        w = np.clip(1 - d / feather, 0, 1)
        out[sl] = out[sl] * (1 - w) + flat * w
    return out


def quantiser(zmin: float, res: float):
    """Heights (m) -> whole voxels above zmin, clipped to a byte (int16)."""
    return lambda a: np.clip(np.round((a - zmin) / res), 0, 255).astype(np.int16)


def building_heights(L: Layers, top_m: np.ndarray, eave_m: np.ndarray, bid: np.ndarray, pitched: np.ndarray, zmin: float, res: float,
                     low: np.ndarray | None = None) -> np.ndarray:
    """Building tops and eaves (voxels) into L.top / L.eave from the LoD2
    heights (m), over L.terr. bid indexes `pitched`. `low` (per building: its
    eave lies at or below the ground somewhere) is worked out from these
    cells unless given; returns it."""
    q = quantiser(zmin, res)
    is_b = bid >= 0
    terr, top, eave = L.terr, L.top, L.eave
    top[is_b] = np.maximum(q(top_m[is_b]), terr[is_b] + 1)
    has_eave = is_b & np.isfinite(eave_m)
    eave[is_b] = top[is_b]
    eave[has_eave] = np.minimum(q(eave_m[has_eave]), top[has_eave])
    # Some LoD2 eaves sit at or below the ground (~40 buildings, flat or with
    # no roof type: the attribute holds the ground height). Every visible
    # voxel is then "above the eave", so the viewer draws no storeys, windows
    # or doors. Flat roofs drop such an eave as if it were missing (eave =
    # top, like flat roofs without one); pitched roofs clamp it to the ground.
    if low is None:
        low = np.zeros(len(pitched), bool)
        low[bid[is_b & (eave <= terr)]] = True
    flat_low = is_b & (low & ~pitched)[np.maximum(bid, 0)]
    eave[flat_low] = top[flat_low]
    eave[is_b] = np.maximum(eave[is_b], terr[is_b])
    return low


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
    """The Ortskern: a band along OLD_CORE_STREETS near the church, plus a
    disc around the church."""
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
    d = np.hypot(ii - ci, jj - cj)
    return (np.asarray(img, bool) & (d < OLD_CORE_RADIUS_M / grid.res)) | (d < ORTSKERN_CHURCH_M / grid.res)


def start_year(tags: dict) -> int | None:
    """Year from an OSM start_date ("1750", "~1800", "C18", "1890-05-01"), or None."""
    v = tags.get("start_date", "")
    if v.startswith("C") and v[1:3].isdigit():
        return (int(v[1:3]) - 1) * 100
    digits = "".join(ch for ch in v.lstrip("~<>")[:4] if ch.isdigit())
    return int(digits) if len(digits) == 4 else None


def footprint_rect(b: bld.Building):
    """(long side, short side, long-side angle) of a LoD2 building's minimum-area
    rectangle, in metres and radians (UTM = grid axes)."""
    pts = np.vstack(b.roofs)[:, :2]
    pts = pts - pts.mean(0)
    try:
        pts = pts[ConvexHull(pts).vertices]
    except QhullError:  # degenerate (all points on a line): use them as they are
        pts = pts[np.lexsort(pts.T)]
    _, L, W, ang = min_area_rect(pts)
    return L, W, ang


def wdir_code(ang: float) -> int:
    """Wall direction mod 90 degrees as the wdir byte: 1 + half-degrees,
    0 when it's square to the grid."""
    q = round(math.degrees(ang) % 90 * 2) % 180
    return WDIR_NONE if q == 0 else 1 + q


def snap_normal(ang: float, d: tuple[float, float]) -> np.ndarray:
    """The wall normal (ang + k * 90 degrees) nearest to direction d."""
    cand = [ang + k * math.pi / 2 for k in range(4)]
    best = max(cand, key=lambda a: math.cos(a) * d[0] + math.sin(a) * d[1])
    return np.array([math.cos(best), math.sin(best)])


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


def place_door(s: DoorSites, flags: np.ndarray, k: int, ci: np.ndarray, cj: np.ndarray) -> int | None:
    """Put building k's door (cells ci, cj) on its best wall: near a street,
    off corners, not below rising ground. -> its DIRS index, None if no wall
    fits one."""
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
        return None
    _, dd, i, j, ai, aj = best
    for step in range(s.width):
        flags[j + step * aj, i + step * ai] |= FLAG_DOOR | (dd << DOOR_DIR_SHIFT)
    return dd


def street_wall(bid: np.ndarray, k: int, ci: np.ndarray, cj: np.ndarray, s: np.ndarray) -> np.ndarray:
    """Which of building k's cells lie on its wall facing direction s (a unit
    normal): one or 1.5 cells further along s is outside the building. On a
    wall rotated against the grid this takes both faces of each step."""
    n = bid.shape[0]
    out = np.zeros(len(ci), bool)
    for t in (1.0, 1.5):
        i, j = ci + round(s[0] * t), cj + round(s[1] * t)
        inside = (i >= 0) & (i < n) & (j >= 0) & (j < n)
        out |= ~inside | (bid[j.clip(0, n - 1), i.clip(0, n - 1)] != k)
    return out


SOLAR_MIN_M2 = 4  # smallest panel block kept
SOLAR_MAX_SHARE = 0.7  # a slope darker than this all over is in shade, not panelled
# The DOP20 flight's sun (compass degrees): SW-facing roof cells are the
# brightest (mean 191), NE-facing the darkest (104). Roof facing away from it
# is dark and bluish all over, so panels are only looked for on the rest.
DOP_SUN_AZ = 225


def solar_cells(cols: np.ndarray, bright: np.ndarray, ci: np.ndarray, cj: np.ndarray,
                top: np.ndarray, ang: float, res: float) -> np.ndarray:
    """Which cells of a pitched roof are solar panels: clearly darker than
    the rest of their own slope, blue-tinted, not facing away from the sun,
    in solid blocks. Judged per slope because the shaded slope of a roof is
    darker and bluer in the DOP all over; against the sunlit half it passed
    as panels on half the houses."""
    # The two slopes: the sign of the roof's height gradient across the
    # footprint's short axis (grid i east, j north); flat ridge cells go by
    # which side of the middle they are on.
    sx, sy = -math.sin(ang), math.cos(ang)
    i0, j0 = ci.min(), cj.min()
    h = top[j0 : cj.max() + 1, i0 : ci.max() + 1].astype(float)
    if min(h.shape) < 2:  # too thin for a panel block
        return np.zeros(len(ci), bool)
    li, lj = ci - i0, cj - j0  # the cells in h
    gj, gi = np.gradient(h)
    g = gi[lj, li] * sx + gj[lj, li] * sy
    across = (ci - ci.mean()) * sx + (cj - cj.mean()) * sy
    side = np.where(np.abs(g) > 0.25, g > 0, across > 0)

    dark = np.zeros(len(ci), bool)
    for s in (False, True):
        on = side == s
        if on.any():
            dark[on] = bright[on] < 0.62 * np.median(bright[on])
    # Not on cells facing away from the sun (downhill, smoothed over 1.5 m,
    # as a compass vector: east = +i, north = +j); hipped and L-shaped roofs
    # mix facings within one slope, so this is per cell.
    sun = math.radians(DOP_SUN_AZ)
    w = max(3, round(1.5 / res))
    east = -ndi.uniform_filter(gi, w)[lj, li]
    north = -ndi.uniform_filter(gj, w)[lj, li]
    away = east * math.sin(sun) + north * math.cos(sun) < -0.3 * np.hypot(east, north)
    dark &= ~away & (cols[:, 2] > cols[:, 0] - 4) & (bright < 110)
    if not dark.any():
        return dark

    # Solid blocks only: a 2x2 opening drops specks and one-cell lines, then
    # each blob must cover SOLAR_MIN_M2 and under SOLAR_MAX_SHARE of its slope.
    grid = np.zeros(h.shape, bool)
    grid[lj, li] = dark
    grid = ndi.binary_opening(grid, np.ones((2, 2), bool))
    blobs, nblob = ndi.label(grid)
    lab = blobs[lj, li]
    out = np.zeros(len(ci), bool)
    for q in range(1, nblob + 1):
        m = lab == q
        slope = (side == side[m][0]).sum()
        if m.sum() * res * res >= SOLAR_MIN_M2 and m.sum() < SOLAR_MAX_SHARE * slope:
            out |= m
    return out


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
    nb = len(buildings)
    style = BuildingStyle(np.zeros(nb, np.uint8), np.zeros(nb, bool), np.zeros(nb, bool), [],
                          np.zeros(nb, bool), np.zeros((nb, 2)), np.zeros(nb))
    doors = houses = fachwerk = shuttered = 0
    no_windows = set()  # local corrections (common.load_local_fixes): buildings without windows
    for lat, lon in load_local_fixes()["no_windows"]:
        fi, fj = (int(v) for v in grid.lonlat_to_cell(lon, lat))
        if 0 <= fi < n and 0 <= fj < n and bid[fj, fi] >= 0:
            no_windows.add(int(bid[fj, fi]))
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
        _, short_m, ang = footprint_rect(b)
        style.ang[k] = ang
        L.wdir[cj, ci] = wdir_code(ang)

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
            rc[solar_cells(cols, bright, ci, cj, top_v, ang, res)] = pal["roof_solar"]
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
            old = (year := start_year(tags)) is not None and year < 1900
            if old or (in_core and b.pitched and area >= FACHWERK_MIN_M2 and (h % 1000) < FACHWERK_SHARE * 1000):
                f |= FLAG_FACHWERK
                wc = pal["infill"]
        if (top_v[cj, ci].max() - terr_v[cj, ci].min()) < 3 / res or k in no_windows:
            f &= ~FLAG_WINDOWS
        if residential and f & FLAG_WINDOWS and not f & FLAG_FACHWERK and (h >> 16) % 100 < SHUTTER_SHARE * 100:
            f |= (1 + (h >> 12) % 3) << SHUTTER_SHIFT  # one shutter colour per house
            shuttered += 1
        fachwerk += bool(f & FLAG_FACHWERK)
        L.wall[cj, ci] = wc
        L.flags[cj, ci] = f
        if residential and f & FLAG_WINDOWS:
            houses += 1
            style.house[k] = True
            dd = place_door(doors_at, L.flags, k, ci, cj)
            if dd is not None:
                doors += 1
                # Flower boxes go on the door's wall: the viewer puts them under
                # some of its ground-floor windows (mesh-core.js BOX_SHARE).
                sd = snap_normal(ang, DIRS[dd])
                style.street_dir[k] = sd
                on = street_wall(bid, k, ci, cj, sd)
                L.flags[cj[on], ci[on]] |= FLAG_BOXES

        # Chimney: one per pitched house, a third of the way along the ridge,
        # on the roof just below it, up to two voxels above the ridge.
        if residential and b.pitched and short_m >= CHIMNEY_MIN_SIDE_M:
            tv = top_v[cj, ci]
            ridge = int(tv.max())
            on_ridge = np.nonzero(tv == ridge)[0]
            u = ci[on_ridge] * math.cos(ang) + cj[on_ridge] * math.sin(ang)
            frac = 1 / 3 if h & 1 else 2 / 3
            r = on_ridge[np.argmin(np.abs(u - (u.min() + frac * (u.max() - u.min()))))]
            # One cell down the slope, across the ridge, if the roof is there.
            side = 1 if h & 2 else -1
            i2, j2 = ci[r] + round(-math.sin(ang) * side), cj[r] + round(math.cos(ang) * side)
            c = (i2, j2) if 0 <= i2 < n and 0 <= j2 < n and bid[j2, i2] == k and top_v[j2, i2] < ridge else (ci[r], cj[r])
            z = int(top_v[c[1], c[0]])
            style.chimneys.append((int(c[0]), int(c[1]), z, ridge + grid.cells(1.0) - z))
    log(f"building colours assigned ({doors}/{houses} houses got a door, {fachwerk} Fachwerk, {shuttered} with shutters)")
    return style


def ridge_lut(pal: Palette, inverse: bool = False) -> np.ndarray:
    """Palette index map: roof colour -> its ridge-cap variant (or back)."""
    lut = np.arange(256, dtype=np.uint8)
    for name in RIDGED_ROOFS:
        a, b = pal[f"roof_{name}"], pal[f"roof_{name}_ridge"]
        lut[b if inverse else a] = a if inverse else b
    return lut


def ridge_caps(pal: Palette, L: Layers, bid: np.ndarray, ridged: np.ndarray) -> int:
    """Darker variant of the roof colour along pitched ridges (L.top and
    L.roof over the building index bid). -> number of cells."""
    ridge = ridge_mask(L.top, bid) & (bid >= 0) & ridged[bid] & (L.roof != pal["roof_solar"])
    L.roof[ridge] = ridge_lut(pal)[L.roof[ridge]]
    return int(ridge.sum())


def add_ridge_caps(src: Sources, L: Layers, ridged: np.ndarray) -> None:
    log(f"ridge caps: {ridge_caps(src.pal, L, src.bid, ridged)} cells")


def place_models(src: Sources, L: Layers, zmin: float, turned: bool = False) -> Models:
    """Hand-detailed models replace their buildings' columns (the church).
    turned: also build each on a grid turned to its walls (meta.models[].rot,
    like the house tiles)."""
    grid, pal = src.grid, src.pal
    n = grid.n
    models = Models(np.zeros((n, n), bool))
    ci, cj = grid.lonlat_to_cell(CHURCH_LATLON[1], CHURCH_LATLON[0])
    if not (0 <= ci < n and 0 <= cj < n and src.bid[int(cj), int(ci)] >= 0):
        return models
    built = build_church(grid, pal, src.buildings, src.bid, L.top, L.eave, L.terr, zmin, turned)
    if built is None:
        log("church model: nave not found, skipped")
        return models
    m, rmask = built
    sz, sy, sx = m.vox.shape
    foot = np.zeros((n, n), bool)
    foot[m.j0 : m.j0 + sy, m.i0 : m.i0 + sx] = m.vox.any(0)[: n - m.j0, : n - m.i0]
    for a in (L.top, L.eave, L.flags, L.roof, L.wall, L.wdir):
        a[rmask] = 0
    L.ground[rmask] = pal["paving"]
    models.block = rmask | foot
    models.items.append(m)
    models.top[m.name] = (m.i0, m.j0, sx, sy, m.z0 + sz)
    log(f"model {m.name}: {sx}x{sy}x{sz} voxels at ({m.i0}, {m.j0}, {m.z0}), replaces {rmask.sum()} cells")
    if m.rot:
        rz, ry, rx = m.rot["vox"].shape
        log(f"model {m.name} turned {m.rot['a']} deg: {rx}x{ry}x{rz} voxels, {int((m.rot['vox'] > 0).sum())} solid (world {int((m.vox > 0).sum())})")
    return models


def add_vegetation(src: Sources, L: Layers, block: np.ndarray, ndsm: np.ndarray, leafy: np.ndarray, leaf: np.ndarray) -> list:
    """Bushes and trees from the normalised surface model: bushes as rounded
    mounds (shape_bushes), trees as one procedural crown per trunk, by species
    (shape_trees). Returns the fruit props."""
    grid, pal = src.grid, src.pal
    near_b = ndi.binary_dilation(src.is_b | block, iterations=grid.cells(1))  # buildings and models + 1 m
    blocked = ndi.binary_dilation(near_b, iterations=grid.cells(1)) | src.osm.water
    veg = (ndsm > 2.2) & ~blocked & leafy
    veg = ndi.binary_opening(veg, iterations=grid.cells(1))
    del blocked
    jj, ii = np.ogrid[: grid.n, : grid.n]
    for lat, lon, r_m in load_local_fixes()["no_trees"]:  # local corrections (common.load_local_fixes)
        fi, fj = grid.lonlat_to_cell(lon, lat)
        veg &= (ii + 0.5 - fi) ** 2 + (jj + 0.5 - fj) ** 2 > (r_m / grid.res) ** 2

    hv = np.round(ndsm / grid.res).astype(np.int16)
    tree = veg & (hv > grid.cells(4))
    # Not the 2-4 m fringe the nDSM smoothing leaves around every tree: the
    # crowns are drawn whole, and the fringe would stand round their trunks.
    bush = veg & (hv <= grid.cells(4)) & ~ndi.binary_dilation(tree, iterations=grid.cells(1))
    shape_bushes(grid, L, bush, hv, leaf)
    trunks = tree_trunks(grid, tree, ndsm)
    # Crowns may spread 1 m past the nDSM canopy onto open ground, never onto
    # buildings, models, water, streets or columns (bushes).
    road = np.isin(src.osm.ground, [pal[c] for c in osm.STREET_SURFACES])
    free = ~near_b & ~src.osm.water & ~road & (L.top == 0)
    clip = tree | (ndi.binary_dilation(tree, iterations=grid.cells(1)) & free)
    # Gap trunks and the filler canopy only on free ground, not in orchards (rows of apples).
    fill_ok = free & ~src.osm.orchard
    fruit, counts = shape_trees(src, L, tree, clip, fill_ok, trunks, hv, leaf)
    log(f"vegetation: {(L.ct > 0).sum()} canopy cells ({tree.sum()} nDSM), {bush.sum()} bush cells, "
        f"{counts.pop('trunks')} trunks ({counts})")
    return fruit


BUSH_ROUND_M = 2  # bush mounds round off over this far from their edge


def shape_bushes(grid: Grid, L: Layers, bush: np.ndarray, hv: np.ndarray, leaf: np.ndarray) -> None:
    """Bushes (up to 4 m) as rounded mounds: per bush a dome over the distance
    to its edge (BUSH_ROUND_M, or half the bush's width when it's narrower),
    capped by the highest nDSM nearby. Solid from the ground up, stored as a
    "building" column of leaves."""
    lab, k = ndi.label(bush)
    if not k:
        return
    # Octagonal distance to the edge (mean of taxicab and chessboard), cheaper than the EDT.
    d = (ndi.distance_transform_cdt(bush, "taxicab") + ndi.distance_transform_cdt(bush, "chessboard")) / 2
    dmax = np.zeros(k + 1)
    np.maximum.at(dmax, lab[bush], d[bush])
    x = np.clip((d - 0.5) / (np.minimum(dmax[lab], grid.cells(BUSH_ROUND_M)) - 0.5 + 1e-6), 0, 1)
    cap = ndi.maximum_filter(np.where(bush, hv, 0).astype(np.uint8), size=2 * grid.cells(1.5) + 1)
    cap = np.minimum(cap, 2 * dmax[lab] + 2)  # small bushes no taller than about wide
    h = np.maximum(np.round(cap * np.sqrt(1 - (1 - x) ** 2)), grid.cells(1)).astype(np.int16)
    L.top[bush] = L.terr[bush] + h[bush]
    L.eave[bush] = L.terr[bush]
    L.roof[bush] = L.wall[bush] = leaf[bush]


TRUNK_PEAK_M = 5  # trunks at nDSM maxima over this window
TRUNK_LATTICE_M = 5  # big flat woods: extra trunks on a jittered lattice this wide


def tree_trunks(grid: Grid, tree: np.ndarray, ndsm: np.ndarray) -> np.ndarray:
    """Trunk cells: nDSM peaks (local maxima over TRUNK_PEAK_M, above 5 m), the
    highest cell of every canopy without a peak, and extra trunks on a jittered
    TRUNK_LATTICE_M lattice wherever no trunk is near (big flat woods), so woods
    become many crowns."""
    peaks = tree & (ndsm == ndi.maximum_filter(ndsm, size=grid.cells_floor(TRUNK_PEAK_M) | 1)) & (ndsm > 5)
    lab, k = ndi.label(tree)
    has = np.zeros(k + 1, bool)
    has[lab[peaks]] = True
    # The highest cell of each canopy: the last per label, sorted by height.
    cj, ci = np.nonzero(tree)
    lc = lab[cj, ci]
    o = np.lexsort((ndsm[cj, ci], lc))
    last = o[np.r_[lc[o][1:] != lc[o][:-1], True]]
    last = last[~has[lc[last]]]
    peaks[cj[last], ci[last]] = True
    s, n = grid.cells(TRUNK_LATTICE_M), grid.n
    a, b = np.meshgrid(np.arange(0, n, s), np.arange(0, n, s))
    li = (a + s // 4 + cell_hash(a, b, 6) * (s // 2)).astype(int).ravel()
    lj = (b + s // 4 + cell_hash(a, b, 7) * (s // 2)).astype(int).ravel()
    ok = (li < n) & (lj < n)
    li, lj = li[ok], lj[ok]
    ok = tree[lj, li]
    li, lj = li[ok], lj[ok]
    pj, pi = np.nonzero(peaks)
    if len(pi) and len(li):
        d, _ = cKDTree(np.column_stack([pi, pj])).query(np.column_stack([li, lj]))
        far = d > 0.8 * s
        li, lj = li[far], lj[far]
    peaks[lj, li] = True
    return peaks


# Tree species (shapes and colours from the handoff part sheets).
DEFAULT, APPLE, SPRUCE, BIRCH = range(4)
SPECIES = ("default", "apple", "spruce", "birch")
CONIFER_GENERA = {"Picea", "Abies", "Pinus", "Larix", "Taxus", "Thuja", "Pseudotsuga", "Juniperus", "Cedrus", "Chamaecyparis"}
FRUIT_GENERA = {"Malus", "Pyrus", "Prunus", "Cydonia", "Juglans"}
TREE_OWN_M = 8  # canopy cells belong to the nearest trunk this close
BIRCH_SHARE, GARDEN_APPLE_SHARE = 0.15, 0.25
GARDEN_TREE_MAX_M = 9  # village trees up to this height may be garden apple trees
BELT_MIN_M2, BELT_EDGE_M, BELT_SPRUCE_SHARE = 300, 3.5, 0.45
CEMETERY_SPRUCE_SHARE, MIXED_SPRUCE_SHARE = 0.6, 0.4
# Crown radius: the equivalent-circle radius of the canopy the trunk owns times
# CROWN_FILL (neighbours overlap a little), clamped per species to
# (min m, max m, max share of the tree height). Default crowns stay round: no
# wider than 0.55 x the height; the canopy they leave goes to gap trunks.
CROWN_R = {DEFAULT: (2.0, 8.0, 0.55), APPLE: (1.5, 3.5, 0.65), SPRUCE: (1.5, 4.5, 0.25), BIRCH: (1.0, 2.5, 0.22)}
CROWN_FILL = 1.25
APPLE_BURIED = 0.5  # an apple with more of its disc under taller crowns becomes a default tree
APPLE_TOP_M, APPLE_TRUNK_M = 5.5, 1.75  # orchard trees: at most this tall, on this much visible trunk
# Canopy no crown covers: gap trunks at the middle of holes at least GAP_MIN_M
# across, about GAP_SPACING_M apart (GAP_ROUNDS times), then in the woods'
# interior (FILL_DENSE of a FILL_WINDOW_M window is canopy) a low filler canopy
# at FILL_HEIGHT of the local nDSM.
GAP_ROUNDS, GAP_MIN_M, GAP_SPACING_M = 1, 2.0, 3.5
FILL_WINDOW_M, FILL_DENSE, FILL_HEIGHT = 6, 0.85, (0.6, 0.7)
SPRUCE_RISE_M = (1.5, 2.0)  # spruce tips rise this far above their neighbours, at most this far above the nDSM
# Inside woods (WOOD_DENSE of a WOOD_WINDOW_M window round the trunk is canopy)
# they rise higher, or they get lost among the default crowns.
SPRUCE_RISE_WOOD_M, WOOD_WINDOW_M, WOOD_DENSE = (2.5, 3.0), 10, 0.8
SPRUCE_TOP_M = 1.0  # spruce columns this close to the tip take the lighter spruce_top
# Wide default crowns (radius at least WIDE_R x their depth from the top to
# their base at the trunk: those at crown_radius's cap and those the ground
# squashes, which is nearly all) round their underside up over the outer half,
# and wherever the canopy clip cuts a crown short its underside and dome round
# off towards the cut over CUT_ROUND of the radius: no flat vertical drum under
# the dome. Their sides keep at least the base leaf shade (the band and cap
# keep the tree's own step): a darker drum under a lit dome read as a mushroom.
WIDE_R, CUT_ROUND = 0.8, 0.5
# Leaf shade steps (common.LEAF_SHADES): a default tree takes one of the first
# five, its top band TOP_BAND_STEPS lighter and the cap on its top centre
# TOP_CAP_STEPS lighter.
LEAF_STEPS = ("_d2", "_d1", "", "_l1", "_l2", "_l3", "_l4", "_l5", "_l6", "_l7", "_l8")
TREE_STEPS = (2, 0, 1, 3, 4)
TOP_BAND_STEPS, TOP_CAP_STEPS = 4, 6
KNOB_SHARE = 0.5  # side knobs per metre of crown radius (at least 2)
JITTER_SHARE = 0.08  # dome top cells raised by one voxel (and as many lowered)


def cell_hash(i, j, salt: int = 0) -> np.ndarray:
    """Stable per-cell hash in [0, 1) (uint32 mix of the cell coordinates)."""
    h = (np.asarray(i, np.uint32) * np.uint32(73856093)) ^ (np.asarray(j, np.uint32) * np.uint32(19349663)) ^ np.uint32(salt * 83492791 & 0xFFFFFFFF)
    h ^= h >> np.uint32(13)
    h *= np.uint32(0x5BD1E995)
    h ^= h >> np.uint32(15)
    return (h & np.uint32(0xFFFFFF)) / float(1 << 24)


def tree_species(src: Sources, pi: np.ndarray, pj: np.ndarray, height_m: np.ndarray, tree: np.ndarray) -> np.ndarray:
    """Species per trunk: OSM tags first (natural=tree genus / leaf_type, orchards,
    conifer woods), then the cemetery and the edges of big tree belts, then
    garden apples and birches by hash."""
    grid, o = src.grid, src.osm
    res = grid.res
    r1, r2 = cell_hash(pi, pj, 1), cell_hash(pi, pj, 2)
    sp = np.full(len(pi), DEFAULT, np.uint8)
    sp[r1 < BIRCH_SHARE] = BIRCH
    garden = src.village[pj, pi] & (height_m < GARDEN_TREE_MAX_M) & ~o.cemetery[pj, pi]
    sp[garden & (r1 >= BIRCH_SHARE) & (r1 < BIRCH_SHARE + GARDEN_APPLE_SHARE)] = APPLE
    # Edges of big tree belts: open ground within BELT_EDGE_M of the trunk.
    lab, _ = ndi.label(tree)
    area = np.bincount(lab.ravel()) * res * res
    e = grid.cells(BELT_EDGE_M)
    edge = np.array([not tree[max(0, j - e) : j + e + 1, max(0, i - e) : i + e + 1].all() for i, j in zip(pi, pj)], bool)
    sp[(area[lab[pj, pi]] >= BELT_MIN_M2) & edge & (r2 < BELT_SPRUCE_SHARE)] = SPRUCE
    sp[o.cemetery[pj, pi] & (r2 < CEMETERY_SPRUCE_SHARE)] = SPRUCE
    sp[o.mixed[pj, pi] & (r2 < MIXED_SPRUCE_SHARE)] = SPRUCE
    sp[o.conifer[pj, pi]] = SPRUCE
    sp[o.orchard[pj, pi]] = APPLE
    if len(pi):
        near = cKDTree(np.column_stack([pi, pj]))
        for (x, y), tags in o.trees:
            d, t = near.query([x, y])
            if d * res > 4:
                continue
            genus = tags.get("genus", "")
            if genus == "Betula":
                sp[t] = BIRCH
            elif genus in CONIFER_GENERA or tags.get("leaf_type") == "needleleaved":
                sp[t] = SPRUCE
            elif genus in FRUIT_GENERA:
                sp[t] = APPLE
            elif genus or tags.get("leaf_type") == "broadleaved":
                sp[t] = DEFAULT if sp[t] in (SPRUCE, BIRCH) else sp[t]
    return sp


def crown_radius(sp: np.ndarray, area: np.ndarray, reach: np.ndarray, H: np.ndarray, res: float) -> np.ndarray:
    """Crown radius per trunk in voxels, from the canopy it owns (CROWN_R)."""
    r = np.maximum(np.sqrt(area / np.pi) * CROWN_FILL, reach)
    out = np.zeros(len(sp))
    for k, (lo, hi, f) in CROWN_R.items():
        m = sp == k
        out[m] = np.clip(r[m], lo / res, np.maximum(lo / res, np.minimum(hi / res, f * H[m])))
    return out


def demote_buried_apples(pi: np.ndarray, pj: np.ndarray, H: np.ndarray, R: np.ndarray, sp: np.ndarray) -> None:
    """Apples whose crown disc lies mostly (APPLE_BURIED) under the discs of
    taller neighbours become default trees: apples show in orchards, gardens and
    at the ends of rows, not buried in a belt."""
    kd = cKDTree(np.column_stack([pi, pj]))
    for t in np.nonzero(sp == APPLE)[0]:
        nb = [u for u in kd.query_ball_point([pi[t], pj[t]], R[t] + R.max()) if H[u] > H[t]]
        if not nb:
            continue
        w = int(np.ceil(R[t]))
        dj, di = np.mgrid[-w : w + 1, -w : w + 1]
        disc = np.hypot(di, dj) <= R[t]
        x, y = pi[t] + di[disc], pj[t] + dj[disc]
        cov = np.zeros(len(x), bool)
        for u in nb:
            cov |= np.hypot(x - pi[u], y - pj[u]) <= R[u]
        if cov.mean() > APPLE_BURIED:
            sp[t] = DEFAULT


# Crown shapes, one per species. Each gets the window's offsets from the trunk
# (di, dj), its terrain, the crown top (terrain at the trunk + tree height),
# the tree height h and the radius R (voxels) and returns (inside, cb, ct, zw):
# the cells the crown covers, its floating segment there, and the height of
# its widest ring (for the side knobs).


def cloud_shape(top, h, R, grid):
    """crown_cloud's proportions: (a, b, zw, wide): dome height above the widest
    ring, underside below it, the ring's height and whether the crown is wide
    (WIDE_R)."""
    k = min(1.0, 0.7 * h / (1.25 * R))  # crown_radius keeps R <= 0.55 h, so k is about 1
    a, b = 0.8 * R * k, 0.45 * R * k
    depth = min(a + b, h - grid.cells(2))  # the underside stays 2 m above the ground
    return a, b, round(top - a), R >= WIDE_R * depth - 0.25


def crown_cloud(di, dj, terr, top, h, R, grid, keep=None):
    """Default: a rounded cloud (handoff part-blob). A dome 0.8 R high over the
    widest ring, under it a flat underside 0.45 R lower that rounds up steeply
    to the rim over the outer quarter (a long taper reads as stripes), over the
    outer half on wide crowns (cloud_shape). Where `keep` (the canopy clip)
    cuts the crown well inside its rim, dome and underside round off towards
    the cut too (CUT_ROUND). At most 70 % of the tree height deep, and 2 m
    above the ground, so the trunk shows below."""
    r = np.hypot(di, dj)
    x = np.minimum(r / R, 1)
    a, b, zw, wide = cloud_shape(top, h, R, grid)
    inside = r <= R + 0.3
    if keep is not None and (~keep[r <= R - 1]).any():
        k = inside & keep
        d = (ndi.distance_transform_cdt(k, "taxicab") + ndi.distance_transform_cdt(k, "chessboard")) / 2  # 1 on the edge
        x = np.maximum(x, np.clip(1 - (d - 1) / (CUT_ROUND * R), 0, 1))
    ct = np.maximum(np.round(top - a + a * np.sqrt(1 - x * x)), zw + 1)
    u = np.clip((1 - x) / (0.5 if wide else 0.25), 0, 1)
    cb = np.maximum(np.minimum(np.round(zw - b * np.sqrt(u)), zw), terr + grid.cells(2))
    return inside, cb.astype(int), ct.astype(int), zw


def crown_apple(di, dj, terr, top, h, R, grid):
    """Apple: a round crown (an ellipsoid, a little wider than tall) on a short
    trunk, APPLE_TRUNK_M showing (handoff part-apple)."""
    r = np.hypot(di, dj)
    s = np.sqrt(np.clip(1 - (r / R) ** 2, 0, None))
    base = top - h + grid.cells(APPLE_TRUNK_M)  # crown bottom over the trunk
    ch = top - base
    zc = top - 0.55 * ch
    ct = np.maximum(np.round(zc + 0.55 * ch * s), round(zc) + 1).astype(int)
    cb = np.maximum(np.round(zc - 0.45 * ch * s), np.maximum(base, terr + grid.cells(1.5))).astype(int)
    return r <= R + 0.3, cb, ct, round(zc)


def crown_spruce(di, dj, terr, top, h, R, grid):
    """Spruce: stacked diamonds (Manhattan distance) narrowing to a point."""
    R = max(1, round(R))
    m = np.abs(di) + np.abs(dj)
    ct = top - np.round(m * (0.72 * h) / R).astype(int)
    return m <= R, terr + grid.cells(1.0), ct, top


def crown_birch(di, dj, terr, top, h, R, grid):
    """Birch: a small round crown lifted high on its banded trunk."""
    r = np.hypot(di, dj)
    rv = max(R, 0.2 * h)  # a little taller than wide
    s = np.sqrt(1 - np.minimum(r / R, 1) ** 2)
    zc = top - rv
    ct = np.maximum(np.round(zc + rv * s), round(zc) + 1).astype(int)
    cb = np.maximum(np.minimum(np.round(zc - 0.8 * rv * s), round(zc)), terr + round(0.5 * h)).astype(int)
    return r <= R + 0.3, cb, ct, round(zc)


CROWNS = {DEFAULT: crown_cloud, APPLE: crown_apple, SPRUCE: crown_spruce, BIRCH: crown_birch}


def union_crown(U: tuple, sl: tuple, m: np.ndarray, cb: np.ndarray, ct: np.ndarray, col: np.ndarray, t: int) -> None:
    """Add a crown to the union (UB, UT, UC, UO) of floating segments: per cell
    the crown with the higher top wins, with its own bottom and colour. (Taking
    the lowest bottom of all crowns there instead hangs curtains of the tall
    crown's colour down to the small one's bottom.)"""
    UB, UT, UC, UO = U
    win = m & (ct > UT[sl])
    UB[sl][win], UT[sl][win], UC[sl][win] = cb[win], ct[win], col[win]
    UO[sl][win] = t


def crown_radii(pi: np.ndarray, pj: np.ndarray, sp: np.ndarray, H: np.ndarray, tree: np.ndarray, res: float) -> np.ndarray:
    """Crown radius per trunk in voxels, from the canopy cells it owns (the
    nearest trunk within TREE_OWN_M). Demotes buried apples (changes `sp`), then
    gives the canopy a species crown (narrower than its share) leaves free to the
    nearest default tree, whose crown grows to fill it (up to its CROWN_R).
    Apples are measured against their capped height (APPLE_TOP_M)."""
    cj, ci = np.nonzero(tree)
    d, t = cKDTree(np.column_stack([pi, pj])).query(np.column_stack([ci, cj]), distance_upper_bound=TREE_OWN_M / res)
    ok = np.isfinite(d)
    area = np.bincount(t[ok], minlength=len(pi))
    reach = np.zeros(len(pi))  # farthest owned canopy cell
    np.maximum.at(reach, t[ok], d[ok])
    R = crown_radius(sp, area, reach, crown_height(sp, H, res), res)
    demote_buried_apples(pi, pj, H, R, sp)
    left = np.zeros(len(d), bool)
    left[ok] = (sp[t[ok]] != DEFAULT) & (d[ok] > R[t[ok]])
    dflt = np.nonzero(sp == DEFAULT)[0]
    if left.any() and len(dflt):
        d2, t2 = cKDTree(np.column_stack([pi[dflt], pj[dflt]])).query(np.column_stack([ci[left], cj[left]]), distance_upper_bound=TREE_OWN_M / res)
        ok2 = np.isfinite(d2)
        np.add.at(area, dflt[t2[ok2]], 1)
        np.maximum.at(reach, dflt[t2[ok2]], d2[ok2])
    return crown_radius(sp, area, reach, crown_height(sp, H, res), res)


def crown_height(sp: np.ndarray, H: np.ndarray, res: float) -> np.ndarray:
    """Tree height in voxels as drawn: the nDSM, apples capped at APPLE_TOP_M."""
    return np.where(sp == APPLE, np.minimum(H, round(APPLE_TOP_M / res)), H)


def crown_cover(n: int, pi: np.ndarray, pj: np.ndarray, sp: np.ndarray, R: np.ndarray) -> np.ndarray:
    """The cells inside some crown's footprint (spruces: a diamond)."""
    cov = np.zeros((n, n), bool)
    for t in range(len(pi)):
        i0, j0, w = int(pi[t]), int(pj[t]), int(np.ceil(R[t])) + 1
        sl = (slice(max(0, j0 - w), min(n, j0 + w + 1)), slice(max(0, i0 - w), min(n, i0 + w + 1)))
        dj, di = np.ogrid[sl]
        di, dj = di - i0, dj - j0
        cov[sl] |= (np.abs(di) + np.abs(dj) <= max(1, round(R[t]))) if sp[t] == SPRUCE else (di * di + dj * dj <= (R[t] + 0.3) ** 2)
    return cov


def gap_trunks(grid: Grid, tree: np.ndarray, ok: np.ndarray, pi, pj, sp, R) -> tuple[np.ndarray, np.ndarray]:
    """New trunks in the canopy no crown covers (`ok` cells only): at the middle
    of every hole at least GAP_MIN_M across (local maxima of the distance to
    its edge), about GAP_SPACING_M apart, one per plateau."""
    gap = tree & ok & ~crown_cover(grid.n, pi, pj, sp, R)
    d = (ndi.distance_transform_cdt(gap, "taxicab") + ndi.distance_transform_cdt(gap, "chessboard")).astype(np.int16)  # 2 x octagonal
    lab, _ = ndi.label(d >= 2 * grid.cells(GAP_MIN_M / 2))
    pk = np.zeros_like(gap)
    w = grid.cells_floor(GAP_SPACING_M) | 1
    for k, (sj, si) in enumerate(ndi.find_objects(lab), 1):  # the maximum filter per hole, not on the whole grid
        sl = (slice(max(0, sj.start - w), sj.stop + w), slice(max(0, si.start - w), si.stop + w))
        pk[sl] |= (lab[sl] == k) & (d[sl] == ndi.maximum_filter(d[sl], size=w))
    lab, _ = ndi.label(pk)
    j, i = np.nonzero(pk)
    first = np.unique(lab[j, i], return_index=True)[1]
    return i[first], j[first]


def spruce_rise(pi, pj, sp, top, R, wood, grid: Grid) -> np.ndarray:
    """Spruce tops raised SPRUCE_RISE_M[0] above the tallest neighbouring crown
    (within the spruce's radius + 3 m), by at most SPRUCE_RISE_M[1]: pointed
    tips over a wood. Spruces inside woods (`wood` at the trunk) use
    SPRUCE_RISE_WOOD_M."""
    out = top.copy()
    s = np.nonzero(sp == SPRUCE)[0]
    if not len(s):
        return out
    kd = cKDTree(np.column_stack([pi, pj]))
    for t, nb in zip(s, kd.query_ball_point(np.column_stack([pi[s], pj[s]]), R[s] + grid.cells(3))):
        nb = [u for u in nb if u != t]
        if nb:
            above, cap = SPRUCE_RISE_WOOD_M if wood[pj[t], pi[t]] else SPRUCE_RISE_M
            out[t] = np.clip(top[nb].max() + grid.cells(above), top[t], top[t] + grid.cells(cap))
    return out


def filler_canopy(grid: Grid, L: Layers, pal: Palette, U: tuple, tree: np.ndarray, ok: np.ndarray, hv: np.ndarray, leaf: np.ndarray) -> int:
    """A low filler canopy on the woods' interior canopy cells no crown covers
    (FILL_DENSE of a FILL_WINDOW_M window is canopy), so trunks don't show
    through holes: a soft dome at FILL_HEIGHT of the local nDSM height (higher
    in the middle of big holes), in the darkest shade of the cell's leaf class."""
    UB, UT, UC, _ = U
    w = grid.cells(FILL_WINDOW_M) | 1
    dens = ndi.uniform_filter(tree.astype(np.float32), w)
    f = tree & ok & (UT == 0) & (dens >= FILL_DENSE)
    if not f.any():
        return 0
    hs = ndi.uniform_filter(np.where(tree, hv, 0).astype(np.float32), w) / np.maximum(dens, 1e-3)
    mid = ndi.uniform_filter(f.astype(np.float32), grid.cells(2) | 1)
    lo, hi = FILL_HEIGHT
    ct = L.terr + np.round(hs * (lo + (hi - lo) * mid)).astype(np.int16)
    cb = np.maximum(ct - np.maximum(grid.cells(1.5), np.round(0.3 * hs)).astype(np.int16), L.terr + grid.cells(2))
    f &= ct > cb
    UB[f], UT[f], UC[f] = cb[f], ct[f], leaf_lut(pal)[0][leaf[f]]
    return int(f.sum())


def leaf_lut(pal: Palette) -> np.ndarray:
    """Per LEAF_STEPS step a palette LUT that maps each leaf<k> to its shade."""
    lut = np.tile(np.arange(256, dtype=np.uint8), (len(LEAF_STEPS), 1))
    for k in range(4):
        for st, sfx in enumerate(LEAF_STEPS):
            lut[st, pal[f"leaf{k}"]] = pal[f"leaf{k}{sfx}"]
    return lut


def crown_colors(pal: Palette, sp: np.ndarray, pi: np.ndarray, pj: np.ndarray, leaf: np.ndarray, wide: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Leaf colour per trunk, of its crown's top band (spruces: tip) and of the
    cap on its top centre. Default trees take the orthophoto leaf class at the
    trunk in one of the TREE_STEPS shades (wide crowns at least the base
    shade), the band TOP_BAND_STEPS and the cap TOP_CAP_STEPS lighter than the
    tree's step; the other species their own colours (no cap)."""
    lut = leaf_lut(pal)
    step = np.array(TREE_STEPS)[(cell_hash(pi, pj, 3) * len(TREE_STEPS)).astype(int)]
    lc = leaf[pj, pi]
    col, hi, cap = (lut[np.minimum(step + d, len(LEAF_STEPS) - 1), lc] for d in (0, TOP_BAND_STEPS, TOP_CAP_STEPS))
    col = np.where(wide, lut[np.maximum(step, LEAF_STEPS.index("")), lc], col)
    for k, c, ch in ((APPLE, "apple_leaf", "apple_leaf_top"), (SPRUCE, "spruce", "spruce_top"), (BIRCH, "birch_leaf", "birch_leaf_top")):
        col[sp == k], hi[sp == k], cap[sp == k] = pal[c], pal[ch], pal[ch]
    return col, hi, cap


def hash_pick(mask: np.ndarray, sl: tuple, salt: int, k: int) -> tuple[np.ndarray, np.ndarray]:
    """Up to k cells of the window `sl`'s mask, picked by the cell_hash of their
    grid cell. Returns their (rows, cols) in the window."""
    y, x = np.nonzero(mask)
    o = np.argsort(cell_hash(x + sl[1].start, y + sl[0].start, salt))[:k]
    return y[o], x[o]


def shape_trees(src: Sources, L: Layers, tree: np.ndarray, clip: np.ndarray, fill_ok: np.ndarray, trunks: np.ndarray, hv: np.ndarray, leaf: np.ndarray):
    """One procedural crown per trunk, by species (CROWNS), as the union of all
    crowns (union_crown), clipped to `clip`. Height from the nDSM at the trunk
    (apples capped, spruces raised over their neighbours), radius from the
    canopy it owns (crown_radii); canopy the crowns leave gets gap trunks
    (gap_trunks), and holes left inside woods a filler canopy (filler_canopy),
    both only on `fill_ok`. All but spruces get a lighter top band and a
    jittered dome, default crowns also a lighter cap and side knobs; fruit goes
    on the apples' visible rim and top after the union (apple_fruit). Returns
    (fruit props, trunks per species plus "trunks", "gap" and "filler")."""
    grid, pal = src.grid, src.pal
    n, res = grid.n, grid.res
    pj, pi = np.nonzero(trunks)
    if not len(pi):
        return [], dict.fromkeys(SPECIES, 0) | {"trunks": 0}
    n0 = len(pi)
    first = cKDTree(np.column_stack([pi, pj]))
    for rnd in range(GAP_ROUNDS + 1):
        H = hv[pj, pi].astype(int)  # tree height, voxels
        sp = tree_species(src, pi, pj, H * res, tree)
        if len(pi) > n0:  # gap trunks: spruces among spruces, else default trees
            near = first.query(np.column_stack([pi[n0:], pj[n0:]]))[1]
            sp[n0:] = np.where(sp[near] == SPRUCE, SPRUCE, DEFAULT)
        R = crown_radii(pi, pj, sp, H, tree, res)
        if rnd == GAP_ROUNDS:
            break
        gi, gj = gap_trunks(grid, tree, fill_ok, pi, pj, sp, R)
        if not len(gi):
            break
        pi, pj = np.r_[pi, gi], np.r_[pj, gj]
    terr0 = L.terr[pj, pi].astype(int)
    wood = ndi.uniform_filter(tree.astype(np.float32), grid.cells(WOOD_WINDOW_M) | 1) >= WOOD_DENSE
    tops = spruce_rise(pi, pj, sp, terr0 + crown_height(sp, H, res), R, wood, grid)
    wide = np.array([k == DEFAULT and cloud_shape(top, top - z, r, grid)[3] for k, top, z, r in zip(sp, tops, terr0, R)], bool)
    col, hi, cap = crown_colors(pal, sp, pi, pj, leaf, wide)

    U = (np.zeros((n, n), np.int16), np.zeros((n, n), np.int16), np.zeros((n, n), np.uint8), np.full((n, n), -1, np.int32))
    apples = {}
    for t in range(len(pi)):
        i0, j0, kind, top, Rt = int(pi[t]), int(pj[t]), int(sp[t]), int(tops[t]), float(R[t])
        h = top - int(terr0[t])
        w = int(np.ceil(Rt)) + 2
        sl = (slice(max(0, j0 - w), min(n, j0 + w + 1)), slice(max(0, i0 - w), min(n, i0 + w + 1)))
        jj, ii = np.mgrid[sl]
        di, dj = ii - i0, jj - j0
        inside, cb, ct, zw = CROWNS[kind](di, dj, L.terr[sl].astype(int), top, h, Rt, grid, *([clip[sl]] if kind == DEFAULT else []))
        inside &= clip[sl] & (ct > cb)
        if not inside.any():
            continue
        r = np.hypot(di, dj)
        band = top_cap = np.zeros_like(inside)
        if kind == SPRUCE:  # the lighter tip
            band = inside & (ct > top - grid.cells(SPRUCE_TOP_M))
        else:  # the top band (and cap), then +-1 voxel on some dome cells
            cmax = ct[inside].max()
            band = inside & (ct > cmax - (2 if cmax - zw >= 4 else 1))
            if kind == DEFAULT:
                top_cap = inside & (ct >= cmax) & (r <= 0.45 * Rt)
            jit = cell_hash(ii, jj, 10)
            dome = inside & (r < 0.85 * Rt)
            ct = ct + (dome & (jit < JITTER_SHARE)) - (dome & (jit > 1 - JITTER_SHARE) & (ct - cb > 1))
        if kind == DEFAULT:  # side knobs: short lumps one ring out, at the widest height
            ky, kx = hash_pick(clip[sl] & (r > Rt + 0.3) & (r <= Rt + 1.3), sl, 8, max(2, round(KNOB_SHARE * Rt * res)))
            inside[ky, kx] = True
            cb[ky, kx] = zw
            ct[ky, kx] = zw + 1 + (cell_hash(ii[ky, kx], jj[ky, kx], 9) < 0.5)
        union_crown(U, sl, inside, cb, ct, np.where(top_cap, cap[t], np.where(band, hi[t], col[t])).astype(np.uint8), t)
        if kind == APPLE:
            apples[t] = (sl, di, dj, cb, ct)

    filled = filler_canopy(grid, L, pal, U, tree, fill_ok, hv, leaf)
    UB, UT, UC, UO = U
    has = UT > 0
    L.cb[has], L.ct[has], L.cc[has] = UB[has], UT[has], UC[has]
    # Trunks from the ground up to the crown over them.
    on = has[pj, pi] & (UB[pj, pi] > L.terr[pj, pi])
    ti, tj = pi[on], pj[on]
    L.top[tj, ti] = UB[tj, ti]
    L.eave[tj, ti] = TRUNK_EAVE
    trunk_col = np.array([pal["trunk"], pal["apple_trunk"], pal["spruce_trunk"], pal["birch_trunk"]], np.uint8)
    L.roof[tj, ti] = L.wall[tj, ti] = trunk_col[sp[on]]
    counts = {name: int((sp[on] == k).sum()) for k, name in enumerate(SPECIES)}
    counts |= {"trunks": int(on.sum()), "gap": len(pi) - n0, "filler": filled, "wide": int((wide & on).sum()),
               "wood_spruce": int((wood[pj, pi] & (sp == SPRUCE) & on).sum())}
    fruit = apple_fruit(L, pal, {t: a for t, a in apples.items() if on[t]}, UO, R)
    return fruit, counts


def apple_fruit(L: Layers, pal: Palette, apples: dict, UO: np.ndarray, R: np.ndarray) -> list:
    """Fruit on the apples' own (visible) crown cells (UO: the crown that won
    each cell): stuck onto the rim facing out, and a few on top. `apples` maps
    trunk -> (window, offsets di/dj from the trunk, cb, ct of its crown)."""
    n = len(UO)
    fruit = []
    for t, (sl, di, dj, cb, ct) in apples.items():
        own = UO[sl] == t
        r = np.hypot(di, dj)
        for y, x in zip(*hash_pick(own & (r >= R[t] - 1.2), sl, 4, 6)):
            ox, oy = int(np.sign(di[y, x])), int(np.sign(dj[y, x]))
            if abs(di[y, x]) < abs(dj[y, x]):
                ox = 0
            else:
                oy = 0
            fi, fj, z = x + sl[1].start + ox, y + sl[0].start + oy, int((cb[y, x] + ct[y, x]) // 2)
            if 0 <= fi < n and 0 <= fj < n and max(L.terr[fj, fi], L.top[fj, fi]) <= z and not (L.cb[fj, fi] <= z < L.ct[fj, fi]):
                fruit.append((int(fi), int(fj), z, pal["apple_fruit"]))
        for y, x in zip(*hash_pick(own & (r < R[t] - 1.5), sl, 5, 2)):
            gi, gj = int(x + sl[1].start), int(y + sl[0].start)
            fruit.append((gi, gj, int(L.ct[gj, gi]), pal["apple_fruit"]))
    return fruit


@dataclass
class Gardens:
    """Open lawn near houses, and the house each cell belongs to."""

    lawn: np.ndarray  # free, unmapped (DOP-classified) lawn in the village
    owner: np.ndarray  # nearest house (building index) within GARDEN_M, -1 = none
    dist: np.ndarray  # cells to that house's outline


GARDEN_M = 25  # garden cells belong to the nearest house this close
FRONT_FENCE_M = 12  # front-garden fences and hedges only this close to the house
FENCE_SHARE, HEDGE_SHARE = 0.55, 0.30  # of houses, per front garden; the rest stay open
BED_SHARE = 1 / 3  # of houses with a back garden big enough
BED_CELLS = (8, 6)  # bed size in cells (long, short): 4 x 3 m at 0.5 m
FLOWER_SHARE = 0.02  # of open lawn cells


def gardens(src: Sources, L: Layers, block: np.ndarray, style: BuildingStyle) -> Gardens:
    grid, pal, o = src.grid, src.pal, src.osm
    n = grid.n
    lawn = (np.isin(L.ground, [pal["grass0"], pal["grass1"], pal["grass2"]]) & (o.ground == 0) & (L.top == 0)
            & ~src.is_b & ~block & ~o.water & src.village)
    house = src.is_b & style.house[np.maximum(src.bid, 0)]
    outline = house & ~ndi.binary_erosion(house)
    owner = np.full((n, n), -1, np.int32)
    dist = np.zeros((n, n), np.float32)
    bj, bi = np.nonzero(outline)
    lj, li = np.nonzero(lawn)
    if len(bi) and len(li):
        d, t = cKDTree(np.column_stack([bi, bj])).query(np.column_stack([li, lj]), distance_upper_bound=GARDEN_M / grid.res)
        ok = np.isfinite(d)
        owner[lj[ok], li[ok]] = src.bid[bj[t[ok]], bi[t[ok]]]
        dist[lj[ok], li[ok]] = d[ok]
    return Gardens(lawn, owner, dist)


def add_hedges(src: Sources, L: Layers, block: np.ndarray, g: Gardens) -> None:
    """Hedges, walls and fences: low solid columns on free cells. Mapped
    barriers first; then, per house, a Jägerzaun (alternating 1 and 2 voxels)
    or a hedge (1 m) along the front garden's street edge. Driveways and paths
    (paved in the orthophoto) and the ground before doors stay open."""
    grid, pal, o = src.grid, src.pal, src.osm
    n = grid.n
    rm = (o.raise_h > 0) & (L.top == 0) & ~block
    L.top[rm] = L.terr[rm] + np.round(o.raise_h[rm] / grid.res).clip(1).astype(np.int16)
    L.eave[rm] = L.terr[rm]
    L.roof[rm] = L.wall[rm] = o.raise_c[rm]

    street = np.isin(o.ground, [pal[c] for c in osm.STREET_SURFACES])
    doors = ndi.binary_dilation((L.flags & FLAG_DOOR) > 0, iterations=grid.cells(1.5))
    edge = g.lawn & (g.owner >= 0) & ndi.binary_dilation(street) & (g.dist >= 2) & (g.dist <= FRONT_FENCE_M / grid.res) & ~doors & (L.top == 0)
    ej, ei = np.nonzero(edge)
    pick = np.array([stable_hash(src.buildings[k].gid + "fence") % 1000 / 1000 for k in range(len(src.buildings))])[g.owner[ej, ei]]
    jj, ii = np.ogrid[0:n, 0:n]
    alt = ((ii + jj) & 1).astype(np.int16)
    fence = o.fence & (L.top == 0) & ~block & ~src.is_b
    fence[ej[pick < FENCE_SHARE], ei[pick < FENCE_SHARE]] = True
    hedge = np.zeros((n, n), bool)
    sel = (pick >= FENCE_SHARE) & (pick < FENCE_SHARE + HEDGE_SHARE)
    hedge[ej[sel], ei[sel]] = True
    L.top[fence] = L.terr[fence] + 1 + alt[fence] * (grid.cells(1.0) - 1)
    L.top[hedge] = L.terr[hedge] + grid.cells(1.0)
    for m, c in ((fence, "fence"), (hedge, "hedge")):
        L.eave[m] = L.terr[m]
        L.roof[m] = L.wall[m] = pal[c]
    log(f"barriers: {rm.sum()} mapped hedge/wall cells, {fence.sum()} fence cells, {hedge.sum()} garden hedge cells")


def add_beds(src: Sources, L: Layers, g: Gardens, style: BuildingStyle) -> None:
    """Vegetable beds in about a third of the back gardens big enough for one
    (with a cell to spare around it): soil rows every 2 cells, a plant voxel
    on every other soil cell."""
    pal = src.pal
    lawn = g.lawn & (L.top == 0)
    lj, li = np.nonzero(lawn & (g.owner >= 0))
    ks = g.owner[lj, li]
    # Building centres (cells).
    nb = len(src.buildings)
    bj, bi = np.nonzero(src.is_b)
    bk = src.bid[bj, bi]
    cnt = np.maximum(np.bincount(bk, minlength=nb), 1)
    cx = np.bincount(bk, weights=bi, minlength=nb) / cnt
    cy = np.bincount(bk, weights=bj, minlength=nb) / cnt
    sd = style.street_dir[ks]
    back = (li - cx[ks]) * sd[:, 0] + (lj - cy[ks]) * sd[:, 1] < -1
    lj, li, ks = lj[back], li[back], ks[back]
    order = np.argsort(ks, kind="stable")
    lj, li, ks = lj[order], li[order], ks[order]
    bounds = np.searchsorted(ks, np.arange(nb + 1))
    long_c, short_c = BED_CELLS
    beds = 0
    for k in range(nb):
        a, b = bounds[k], bounds[k + 1]
        if b - a < (long_c + 2) * (short_c + 2) or stable_hash(src.buildings[k].gid + "bed") % 1000 >= BED_SHARE * 1000:
            continue
        i0, j0 = li[a:b].min(), lj[a:b].min()
        m = np.zeros((lj[a:b].max() - j0 + 1, li[a:b].max() - i0 + 1), bool)
        m[lj[a:b] - j0, li[a:b] - i0] = True
        # Summed-area table: boxes (with a one-cell margin) wholly in the garden.
        S = np.pad(m.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
        best = None
        for w, h in ((long_c, short_c), (short_c, long_c)):
            W, Hh = w + 2, h + 2
            if m.shape[0] < Hh or m.shape[1] < W:
                continue
            full = (S[Hh:, W:] - S[:-Hh, W:] - S[Hh:, :-W] + S[:-Hh, :-W]) == W * Hh
            yy, xx = np.nonzero(full)
            if len(yy):
                # The spot nearest the middle of the back garden.
                c = np.argmin(np.hypot(yy + Hh / 2 - m.shape[0] / 2, xx + W / 2 - m.shape[1] / 2))
                best = (yy[c] + 1 + j0, xx[c] + 1 + i0, w, h)
                break
        if best is None:
            continue
        y0, x0, w, h = best
        jj, ii = np.mgrid[y0 : y0 + h, x0 : x0 + w]
        row, along = (jj - y0, ii - x0) if w >= h else (ii - x0, jj - y0)  # rows run along the long side
        soil = row % 2 == 0
        L.ground[jj[soil], ii[soil]] = pal["bed_soil"]
        plant = soil & (along % 2 == 0)
        pj, pi = jj[plant], ii[plant]
        L.top[pj, pi] = L.terr[pj, pi] + 1
        L.eave[pj, pi] = L.terr[pj, pi]
        L.roof[pj, pi] = L.wall[pj, pi] = pal["bed_plant"]
        g.lawn[y0 - 1 : y0 + h + 1, x0 - 1 : x0 + w + 1] = False
        beds += 1
    log(f"vegetable beds: {beds}")


def add_flowers(src: Sources, L: Layers, g: Gardens) -> None:
    """Lawn flowers: FLOWER_SHARE of the open garden lawn recoloured."""
    pal = src.pal
    jj, ii = np.nonzero(g.lawn & (L.top == 0))
    sel = cell_hash(ii, jj, 6) < FLOWER_SHARE
    jj, ii = jj[sel], ii[sel]
    cols = np.array([pal[f"flower{k}"] for k in range(3)], np.uint8)
    L.ground[jj, ii] = cols[(cell_hash(ii, jj, 7) * 3).astype(int)]
    log(f"lawn flowers: {len(ii)} cells")


def add_overhangs(src: Sources, L: Layers, block: np.ndarray, style: BuildingStyle) -> None:
    log(f"overhangs: {overhangs(L, src.bid, block, style, src.grid.cells(1))} cells")


def overhangs(L: Layers, bid: np.ndarray, block: np.ndarray, style: BuildingStyle, clear: int) -> int:
    """Eave/verge overhangs: a one-voxel roof slab on free cells around
    pitched roofs, at the lowest adjacent roof top, so it steps along gables,
    and only where it clears the ground by more than `clear` voxels. Stored
    in the floating-segment layers the trees use. -> number of cells."""
    is_b = bid >= 0
    eligible = is_b & style.overhang[bid] & ~block
    free = ~is_b & (L.top == 0) & (L.ct == 0) & ~block
    base_cell = np.where(is_b, style.base_roof[bid], 0).astype(np.uint8)
    BIG = 1 << 14  # above any height; fits the int16 layers
    oh_h = np.full(bid.shape, BIG, np.int32)
    oh_c = np.zeros(bid.shape, np.uint8)
    for di in (-1, 0, 1):
        for dj in (-1, 0, 1):
            if di or dj:
                t = np.where(shift(eligible, di, dj, False), shift(L.top, di, dj, BIG), BIG)
                lower = t < oh_h
                oh_h[lower] = t[lower]
                oh_c[lower] = shift(base_cell, di, dj, 0)[lower]
    oh = free & (oh_h < BIG) & (oh_h - 1 > L.terr + clear)
    L.cb[oh], L.ct[oh], L.cc[oh] = oh_h[oh] - 1, oh_h[oh], oh_c[oh]
    L.cb[block] = L.ct[block] = L.cc[block] = 0
    return int(oh.sum())


# --------------------------------------------------------------------------
# House tiles: rotated grids for houses that stand askew to the world grid


TILE_MIN_OFF_DEG = 1  # buildings this far off the grid (wall angle mod 90) get a tile
TILE_MERGE_DEG = 3  # touching buildings this close in angle share a tile
TILE_TOUCH = 2  # "touching": within this many cells (Chebyshev), i.e. a gap of up to one cell
TILE_MARGIN = 2  # cells around the footprints: eave overhangs and door steps
TILE_GROUND = 2  # tile ground colours only this many cells (Chebyshev) around its buildings, else 0
TILE_LAYERS = ["terr", "top", "eave", "roof", "wall", "ground", "flags", "cb", "ct", "cc"]  # wdir is 0: walls are straight
DOOR_BITS = FLAG_DOOR | (3 << DOOR_DIR_SHIFT)


@dataclass
class Tiles:
    """House tiles (see docs/data-contract.md, "House tiles")."""

    meta: list  # {x, y, a, w, h} per tile
    layers: list  # Layers per tile (h rows x w columns)
    marker: np.ndarray  # n x n uint16: tile index + 1 on the world cells of tiled buildings, 0 elsewhere
    chimneys: list  # style.chimneys with tiled buildings' chimneys moved onto their tile ridge


def tile_groups(src: Sources, style: BuildingStyle, block: np.ndarray, cnt: np.ndarray) -> list[list[int]]:
    """Buildings askew to the grid, grouped: touching buildings whose wall
    angles (mod 90) agree within TILE_MERGE_DEG share a tile (union-find)."""
    bid, n, nb = src.bid, src.grid.n, len(src.buildings)
    theta = np.degrees(style.ang) % 90
    blocked = np.zeros(nb, bool)
    blocked[bid[block & src.is_b]] = True
    cand = (np.minimum(theta, 90 - theta) > TILE_MIN_OFF_DEG) & (cnt > 0) & ~blocked

    def at(i, j):
        inside = (i >= 0) & (i < n) & (j >= 0) & (j < n)
        return np.where(inside, bid[j.clip(0, n - 1), i.clip(0, n - 1)], -1)

    cj, ci = np.nonzero(src.is_b & cand[np.maximum(bid, 0)])
    k = bid[cj, ci]
    edge = np.zeros(len(k), bool)
    for di, dj in DIRS:
        edge |= at(ci + di, cj + dj) != k
    cj, ci, k = cj[edge], ci[edge], k[edge]
    pairs = []
    for dj in range(-TILE_TOUCH, TILE_TOUCH + 1):
        for di in range(-TILE_TOUCH, TILE_TOUCH + 1):
            o = at(ci + di, cj + dj)
            sel = (o >= 0) & (o != k)
            sel[sel] &= cand[o[sel]]
            pairs.append(np.minimum(k[sel], o[sel]).astype(np.int64) * nb + np.maximum(k[sel], o[sel]))
    parent = list(range(nb))

    def root(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for code in np.unique(np.concatenate(pairs)):
        a, b = divmod(int(code), nb)
        d = abs(theta[a] - theta[b]) % 90
        if min(d, 90 - d) <= TILE_MERGE_DEG:
            parent[root(b)] = root(a)
    groups: dict[int, list[int]] = {}
    for b in np.nonzero(cand)[0]:
        groups.setdefault(root(int(b)), []).append(int(b))
    return sorted(groups.values())


def tile_frame(src: Sources, members: list[int], style: BuildingStyle, cnt: np.ndarray) -> tuple[Grid, dict]:
    """The tile grid for a group: turned to the group's mean wall angle (the
    representative in (-45, 45] degrees), around its LoD2 footprint points
    plus TILE_MARGIN cells. -> (grid, meta entry)."""
    grid = src.grid
    res = grid.res
    th = np.radians(np.degrees(style.ang[members]) % 90)
    a = math.degrees(np.angle((cnt[members] * np.exp(4j * th)).sum()) / 4) % 90
    a = round(a - 90 if a > 45 else a, 3)
    c, s = math.cos(math.radians(a)), math.sin(math.radians(a))
    pts = np.vstack([np.vstack(src.buildings[k].roofs)[:, :2] for k in members]) - (grid.x0, grid.y0)
    u, v = pts @ (c, s), pts @ (-s, c)
    m = TILE_MARGIN * res
    u0, v0 = u.min() - m, v.min() - m
    w, h = int(np.ceil((u.max() + m - u0) / res)), int(np.ceil((v.max() + m - v0) / res))
    x, y = round((u0 * c - v0 * s) / res, 4), round((u0 * s + v0 * c) / res, 4)  # world cells, as exported
    return Grid(grid.x0 + x * res, grid.y0 + y * res, w, res, rot=a, nj=h), {"x": x, "y": y, "a": a, "w": w, "h": h}


def majority(a: np.ndarray) -> int:
    return int(np.bincount(a).argmax())


def house_tiles(src: Sources, L: Layers, block: np.ndarray, style: BuildingStyle, chimneys: list, zmin: float) -> Tiles:
    """A rotated voxel grid per askew house (or row of touching houses), with
    the world layers recomputed in its frame: LoD2 heights, the world's
    colours and facade flags per building, the door on the nearest straight
    wall, ridge caps and overhangs. The world grid is left as it is."""
    grid, pal, bid = src.grid, src.pal, src.bid
    n, res, nb = grid.n, grid.res, len(src.buildings)
    order = np.argsort(bid.ravel(), kind="stable")
    bounds = np.searchsorted(bid.ravel()[order], np.arange(-1, nb) + 1)  # building k: order[bounds[k]:bounds[k + 1]]
    cnt = np.diff(bounds)
    groups = tile_groups(src, style, block, cnt)
    pitched = np.array([b.pitched for b in src.buildings], bool)
    unridge = ridge_lut(pal, inverse=True)
    q = quantiser(zmin, res)
    door_h = grid.cells(2.5)
    chim_at = {int(bid[c[1], c[0]]): x for x, c in enumerate(chimneys)}
    chimneys = list(chimneys)
    marker = np.zeros((n, n), np.uint16)
    meta, layers = [], []
    for t, members in enumerate(groups):
        tg, entry = tile_frame(src, members, style, cnt)
        w, h = tg.n, tg.rows
        c, s = tg.cs()
        TI, TJ = np.meshgrid(np.arange(w) + 0.5, np.arange(h) + 0.5)
        wx, wy = entry["x"] + TI * c - TJ * s, entry["y"] + TI * s + TJ * c  # cell centres, world cells
        inside = (wx >= 0) & (wx < n) & (wy >= 0) & (wy < n)
        wi, wj = np.floor(wx).astype(int).clip(0, n - 1), np.floor(wy).astype(int).clip(0, n - 1)

        T = Layers.zeros(w, h)
        T.terr = q(ndi.map_coordinates(src.terr_m, [wy - 0.5, wx - 0.5], order=1, mode="nearest"))
        T.terr[src.osm.water[wj, wi]] -= 1
        hits, top_m, eave_m, lb = bld.rasterize(tg, only=[src.buildings[k] for k in members])
        kid = {id(src.buildings[k]): k for k in members}
        tbid = np.array([kid[id(b)] for b in hits] + [-1], np.int32)[lb]
        tbid[~inside] = -1
        building_heights(T, top_m, eave_m, tbid, pitched, zmin, res, low=src.low_eave)
        isb = tbid >= 0
        kb = tbid[isb]
        same = bid[wj[isb], wi[isb]] == kb
        T.roof[isb] = np.where(same, unridge[L.roof[wj[isb], wi[isb]]], style.base_roof[kb])
        T.ground = tile_ground(src, L, wi, wj, isb)

        outer = [isb & ~shift(isb, di, dj, False) for di, dj in DIRS]  # open neighbour in DIRS[d]
        for k in members:
            cells = order[bounds[k] : bounds[k + 1]]
            mine = tbid == k
            marker.ravel()[cells] = t + 1
            if not mine.any():
                continue
            wf = L.flags.ravel()[cells]
            T.wall[mine] = majority(L.wall.ravel()[cells])
            T.flags[mine] = majority(wf & (0xFF ^ DOOR_BITS ^ FLAG_BOXES))
            door = (wf & FLAG_DOOR) > 0
            if door.any():
                dj_, di_ = np.divmod(cells[door], n)
                dd = int(wf[door][0] >> DOOR_DIR_SHIFT) & 3
                sd = style.street_dir[k] if style.street_dir[k].any() else np.array(DIRS[dd], float)
                dt = int(np.argmax([(sd[0] * c + sd[1] * s) * a + (-sd[0] * s + sd[1] * c) * b for a, b in DIRS]))
                px, py = di_.mean() + 0.5 + DIRS[dd][0] / 2 - entry["x"], dj_.mean() + 0.5 + DIRS[dd][1] / 2 - entry["y"]
                tile_door(T, mine & outer[dt], door_h, dt, (px * c + py * s, -px * s + py * c), grid.cells(1.0))
                if (wf & FLAG_BOXES).any():
                    T.flags[mine & outer[dt]] |= FLAG_BOXES
        ridge_caps(pal, T, tbid, style.ridged)
        overhangs(T, tbid, np.zeros((h, w), bool), style, grid.cells(1))
        for k in members:
            if k in chim_at:
                chimneys[chim_at[k]] = tile_chimney(src, T, tbid, k, style, tg, entry)
        meta.append(entry)
        layers.append(T)
    sizes = np.bincount([len(g) for g in groups])
    covered = (marker > 0).sum() / max(1, src.is_b.sum())
    log(f"house tiles: {len(groups)} tiles, {sum(map(len, groups))} buildings, group sizes {({k: int(v) for k, v in enumerate(sizes) if v})}, "
        f"{covered:.0%} of building cells, {sum(m['w'] * m['h'] for m in meta)} tile cells")
    return Tiles(meta, layers, marker, chimneys)


def tile_ground(src: Sources, L: Layers, wi: np.ndarray, wj: np.ndarray, isb: np.ndarray) -> np.ndarray:
    """Tile ground colours: the world ground under each tile cell (wi, wj),
    or the nearest open cell's where that is a building; 0 further than
    TILE_GROUND cells from the tile's buildings (isb)."""
    i0, j0 = max(0, wi.min() - 3), max(0, wj.min() - 3)
    win_b = src.is_b[j0 : wj.max() + 4, i0 : wi.max() + 4]
    _, (nj, ni) = ndi.distance_transform_edt(win_b, return_indices=True)
    g = L.ground[nj[wj - j0, wi - i0] + j0, ni[wj - j0, wi - i0] + i0]
    g[~ndi.binary_dilation(isb, np.ones((3, 3), bool), iterations=TILE_GROUND)] = 0
    return g


def tile_door(T: Layers, wall: np.ndarray, door_h: int, dt: int, p: tuple[float, float], width: int) -> None:
    """Door on a tile: the run of `width` cells on the outer wall facing
    DIRS[dt] (cells `wall`) nearest point p (tile cells), preferring cells
    with room for the door."""
    di, dj = DIRS[dt]
    ai, aj = abs(dj), abs(di)  # runs along the wall
    tall = wall & (T.eave - T.terr >= door_h)
    cand = tall if tall.any() else wall
    cj, ci = np.nonzero(cand)
    if not len(ci):
        return
    # Distance from each cell's wall face to p.
    d = np.hypot(ci + 0.5 + di / 2 - p[0], cj + 0.5 + dj / 2 - p[1])
    i, j = int(ci[d.argmin()]), int(cj[d.argmin()])
    h, w = cand.shape
    best = None
    for off in range(-(width - 1), 1):
        run = [(i + (off + x) * ai, j + (off + x) * aj) for x in range(width)]
        if all(0 <= a < w and 0 <= b < h and cand[b, a] for a, b in run):
            centre = np.mean(run, axis=0) + 0.5
            dist = abs((centre[0] - p[0]) * ai + (centre[1] - p[1]) * aj)
            if best is None or dist < best[0]:
                best = (dist, run)
    for a, b in best[1] if best else [(i, j)]:
        T.flags[b, a] |= FLAG_DOOR | (dt << DOOR_DIR_SHIFT)


def tile_chimney(src: Sources, T: Layers, tbid: np.ndarray, k: int, style: BuildingStyle, tg: Grid, entry: dict) -> tuple:
    """style_buildings' chimney for building k, placed on its tile ridge
    instead: a third (or two thirds) of the way along, one cell down the
    slope. -> the world prop column (i, j, z, height)."""
    h = stable_hash(src.buildings[k].gid)
    cj, ci = np.nonzero(tbid == k)
    tv = T.top[cj, ci]
    ridge = int(tv.max())
    on = np.nonzero(tv == ridge)[0]
    rel = (math.degrees(style.ang[k]) - tg.rot) % 180
    along_i = min(rel, 180 - rel) < 45  # the ridge runs along the tile's i axis
    u = (ci if along_i else cj)[on]
    frac = 1 / 3 if h & 1 else 2 / 3
    r = on[np.argmin(np.abs(u - (u.min() + frac * (u.max() - u.min()))))]
    side = 1 if h & 2 else -1
    i2, j2 = (ci[r], cj[r] + side) if along_i else (ci[r] + side, cj[r])
    ok = 0 <= i2 < tg.n and 0 <= j2 < tg.rows and tbid[j2, i2] == k and T.top[j2, i2] < ridge
    ti, tj = (i2, j2) if ok else (ci[r], cj[r])
    z = int(T.top[tj, ti])
    c, s = tg.cs()
    x, y = entry["x"] + (ti + 0.5) * c - (tj + 0.5) * s, entry["y"] + (ti + 0.5) * s + (tj + 0.5) * c
    return (math.floor(x), math.floor(y), z, ridge + src.grid.cells(1.0) - z)


def place_props(src: Sources, L: Layers, block: np.ndarray, col_top: np.ndarray, chimneys: list, fruit: list):
    """Sparse voxels (i, j, z, colour): lamps, floodlights, chimneys,
    headstones, apples. Returns (props, bus stop labels, floodlight heads,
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
    props += fruit
    # Headstones on a 3 x 2 m lattice, ~1 m tall, 60% of plots taken.
    cj, ci = np.nonzero(o.cemetery & (L.top == 0) & ~block & ~np.isin(L.ground, [pal["path"], pal["paving"], pal["asphalt"]]))
    keep = (ci % grid.cells(3) == grid.cells(1)) & (cj % grid.cells(2) == 0) & (((ci * 73856093) ^ (cj * 19349663)) % 10 < 6)
    for i, j in zip(ci[keep], cj[keep]):
        props += [(int(i), int(j), int(L.terr[j, i]) + dz, pal["stone"]) for dz in range(grid.cells(1))]
    log(f"props: {len(props)} voxels ({lamps}/{len(o.lamps)} lamps, {len(o.bus_stops)} bus stops, {len(floodlights)} floodlights, {len(chimneys)} chimneys, {len(fruit)} apples)")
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


def encode(name: str, src: Sources, L: Layers, models: Models, tiles: Tiles | None = None, **parts) -> tuple[dict, bytes]:
    """The build in the viewer's format (docs/data-contract.md): (meta, gzipped
    layers). `parts` are the remaining meta entries (props, labels,
    floodlights, pitch, landmarks). contract_fixture.py encodes its tiny
    test build through here too."""
    grid, pal = src.grid, src.pal
    over = max([int(a.max()) for a in (L.terr, L.top, L.ct)] + [v[4] for v in models.top.values()])
    if over > 255:
        raise SystemExit(f"height {over} exceeds 255 voxels; raise --res")
    log(f"max height {over} voxels")
    world = [(k, getattr(L, k)) for k in LAYERS]
    if tiles:
        world += [("tile_lo", tiles.marker & 0xFF), ("tile_hi", tiles.marker >> 8)]
    blob = gzip.compress(b"".join(u8(k, a).tobytes() for k, a in world), 6)

    meta = {
        "version": FORMAT_VERSION, "name": name, "n": grid.n, "res": grid.res,
        "layers": [k for k, _ in world], "palette": pal.colors, "pal": pal.names,
        "props": [list(p) for p in parts["props"]], "labels": parts["labels"], "floodlights": parts["floodlights"],
        "pitch": parts["pitch"], "fixtures": json.loads((ROOT / "data/fixtures.json").read_text()),
        "models": [
            {
                "name": m.name, "i": m.i0, "j": m.j0, "z": m.z0,
                "sx": m.vox.shape[2], "sy": m.vox.shape[1], "sz": m.vox.shape[0],
                # C order: flat index = (z * sy + y) * sx + x
                "data": base64.b64encode(gzip.compress(u8(f"model {m.name}", m.vox).tobytes(), 9)).decode(),
            } | ({"rot": model_rot(m)} if m.rot else {})
            for m in models.items
        ],
        "geo": geo_affine(grid), "landmarks": parts["landmarks"], "ways": src.osm.ways,
        "buildings": len(src.buildings), "attribution": "Geodaten: © HVBG Hessen (dl-de/by-2-0) · Karte: © OpenStreetMap-Mitwirkende (ODbL)",
    }
    if tiles:
        tile_blob = gzip.compress(b"".join(u8(f"tile {t} {k}", getattr(T, k)).tobytes() for t, T in enumerate(tiles.layers) for k in TILE_LAYERS), 6)
        meta |= {"tiles": tiles.meta, "tile_layers": TILE_LAYERS, "tile_data": base64.b64encode(tile_blob).decode()}
        log(f"house tiles: {len(tile_blob) / 1e6:.2f} MB gz")
    return meta, blob


def export(name: str, src: Sources, L: Layers, models: Models, tiles: Tiles | None = None, **parts) -> None:
    """Write data/build/<name>.{bin.gz,json} and the preview (see encode)."""
    meta, blob = encode(name, src, L, models, tiles, **parts)
    out_dir = ROOT / "data/build"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{name}.bin.gz").write_bytes(blob)
    (out_dir / f"{name}.json").write_text(json.dumps(meta))
    write_preview(name, meta, blob)
    log(f"wrote {name}: {len(blob) / 1e6:.2f} MB gz, palette {len(meta['palette'])}, {len(meta['labels'])} labels")


def model_rot(m) -> dict:
    """meta.models[].rot: the model on its turned grid (docs/data-contract.md, Models)."""
    r, vox = m.rot, m.rot["vox"]
    return {"x": r["x"], "y": r["y"], "a": r["a"], "z": r["z"], "sx": vox.shape[2], "sy": vox.shape[1], "sz": vox.shape[0],
            "data": base64.b64encode(gzip.compress(u8(f"model {m.name} rot", vox).tobytes(), 9)).decode()}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--res", type=resolution, default=0.5, help="voxel size, m (default 0.5)")
    ap.add_argument("--size", type=float, default=CROP_M)
    ap.add_argument("--center", type=str, default=f"{CENTER[0]},{CENTER[1]}")
    ap.add_argument("--name", type=str, default=None)
    ap.add_argument("--no-tiles", action="store_true", help="no rotated house tiles (the output of builds before them)")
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
    models = place_models(src, L, zmin, turned=not args.no_tiles)
    chimneys = [c for c in style.chimneys if not models.block[c[1], c[0]]]
    fruit = add_vegetation(src, L, models.block, ndsm, leafy, leaf)
    del ndsm, leafy, leaf
    g = gardens(src, L, models.block, style)
    add_hedges(src, L, models.block, g)
    add_overhangs(src, L, models.block, style)
    add_beds(src, L, g, style)
    add_flowers(src, L, g)
    # Before place_props, which turns the chimneys into props; nothing after it changes L.
    tiles = None if args.no_tiles else house_tiles(src, L, models.block, style, chimneys, zmin)
    if tiles:
        chimneys = tiles.chimneys

    col_top = np.maximum(L.terr, L.top)
    props, bus_labels, floodlights, pitch = place_props(src, L, models.block, col_top, chimneys, fruit)
    labels = place_labels(src, L, models.top, col_top, bus_labels)
    # Clickable landmarks (data/landmarks.json, from fetch_wiki.py).
    landmarks = lm.export(grid, src.bid, models.block, models.top, labels, col_top, L.terr, log)
    export(args.name or f"ow_{grid.res:g}m", src, L, models, tiles,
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
