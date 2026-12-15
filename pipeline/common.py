"""Shared grid definition, colour palette and raster helpers."""

from __future__ import annotations

import json
import math
import re
import zlib
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import tifffile
from PIL import Image
from scipy import ndimage as ndi
from pyproj import Transformer

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data/raw"

Image.MAX_IMAGE_PIXELS = None  # DOP20 tiles are 5000x5000

# Village centre and the build's square crop. fetch_wiki.py filters
# landmarks to the same crop; the Overpass extract covers it with a margin.
CENTER = (50.297, 8.752)  # lat, lon
CROP_M = 1600.0  # metres a side
OSM_BBOX = (50.284, 8.728, 50.311, 8.777)  # south, west, north, east: the crop plus ~0.65-1 km

# St. Stephanus (the 1753 Saalkirche) and the ALKIS function codes for churches.
CHURCH_LATLON = (50.29884, 8.75067)
CHURCH_FUNCTIONS = {"3040", "3041", "3042", "3043"}

# Local corrections that shouldn't live in the public repo (private places):
# data/local_fixes.json, gitignored and optional, read by load_local_fixes().
LOCAL_FIXES = ROOT / "data/local_fixes.json"


def load_local_fixes() -> dict:
    """{"no_windows": [[lat, lon], ...], "no_trees": [[lat, lon, radius_m], ...]}
    from LOCAL_FIXES, or empty lists without the file. no_windows: the LoD2
    building under each point gets no windows (and so no door); no_trees: no
    tree or bush within radius_m of each point."""
    fixes = json.loads(LOCAL_FIXES.read_text()) if LOCAL_FIXES.exists() else {}
    return {"no_windows": fixes.get("no_windows", []), "no_trees": fixes.get("no_trees", [])}


TO_UTM = Transformer.from_crs("EPSG:4326", "EPSG:25832", always_xy=True)
TO_WGS = Transformer.from_crs("EPSG:25832", "EPSG:4326", always_xy=True)


@dataclass(frozen=True)
class Grid:
    """Voxel grid in UTM32. Row j grows northwards, column i eastwards.

    The world grid is square and its origin is snapped to whole metres so
    cells line up exactly with the HVBG 1 m rasters (whose pixel centres sit
    on .5 m): 1 m cells match pixels, 0.5 m cells split each pixel into four.

    A house tile (build.house_tiles) is a small grid turned by `rot` degrees
    (its +i axis runs along the house's wall, measured from east towards
    north) with a float origin (x0, y0) and `nj` rows. Its "local" frame is
    metres from the origin along +i and +j.
    """

    x0: float
    y0: float
    n: int  # columns (and rows, unless nj is set)
    res: float
    rot: float = 0.0  # degrees from UTM +x towards +y
    nj: int = 0  # rows; 0 = n (square)

    @classmethod
    def around(cls, lat: float, lon: float, size_m: float, res: float) -> "Grid":
        cx, cy = TO_UTM.transform(lon, lat)
        x0 = float(np.floor(cx - size_m / 2))
        y0 = float(np.floor(cy - size_m / 2))
        return cls(x0, y0, int(round(size_m / res)), res)

    @property
    def rows(self) -> int:
        return self.nj or self.n

    @property
    def size(self) -> float:
        return self.n * self.res

    def cs(self) -> tuple[float, float]:
        """cos and sin of rot."""
        r = math.radians(self.rot)
        return math.cos(r), math.sin(r)

    def to_local(self, x, y):
        """UTM -> metres from the origin along the grid's +i and +j axes."""
        dx, dy = np.asarray(x) - self.x0, np.asarray(y) - self.y0
        if self.rot == 0:
            return dx, dy
        c, s = self.cs()
        return dx * c + dy * s, -dx * s + dy * c

    def to_cell(self, x, y):
        """UTM -> fractional cell coordinates (cell (i, j) spans [i, i+1))."""
        u, v = self.to_local(x, y)
        return u / self.res, v / self.res

    def lonlat_to_cell(self, lon, lat):
        x, y = TO_UTM.transform(lon, lat)
        return self.to_cell(x, y)

    def cells(self, metres: float, lo: int = 1) -> int:
        """Metres -> whole cells (or voxels), rounded half to even, at least `lo`."""
        return max(lo, round(metres / self.res))

    def cells_floor(self, metres: float) -> int:
        """Metres -> whole cells, truncated (can be 0)."""
        return int(metres / self.res)


def stable_hash(s: str | int) -> int:
    return zlib.crc32(str(s).encode())


def points_in_polygon(px, py, poly) -> np.ndarray:
    """Even-odd test of points (px, py) against a polygon's (k, >=2) vertices."""
    inside = np.zeros(np.shape(px), dtype=bool)
    x, y = poly[:, 0], poly[:, 1]
    for xi, yi, xk, yk in zip(x, y, np.roll(x, 1), np.roll(y, 1)):
        cond = (yi > py) != (yk > py)
        with np.errstate(divide="ignore", invalid="ignore"):
            xint = (xk - xi) * (py - yi) / (yk - yi) + xi
        inside ^= cond & (px < xint)
    return inside


def min_area_rect(pts: np.ndarray):
    """(centre, long side, short side, angle of long side) of the minimum-area
    rectangle around a polygon, trying each of its edge directions. Pass a
    convex hull for a point cloud or a strongly concave polygon."""
    best = None
    for a, b in zip(pts, np.roll(pts, -1, axis=0)):
        d = b - a
        if np.hypot(*d) < 1e-6:
            continue
        ang = math.atan2(d[1], d[0])
        c, s = math.cos(ang), math.sin(ang)
        u = pts @ np.array([c, s])
        v = pts @ np.array([-s, c])
        area = (u.max() - u.min()) * (v.max() - v.min())
        if best is None or area < best[0]:
            best = (area, ang, u.min(), u.max(), v.min(), v.max())
    _, ang, u0, u1, v0, v1 = best
    c, s = math.cos(ang), math.sin(ang)
    uc, vc = (u0 + u1) / 2, (v0 + v1) / 2
    centre = np.array([uc * c - vc * s, uc * s + vc * c])
    L, W = u1 - u0, v1 - v0
    if W > L:
        L, W, ang = W, L, ang + math.pi / 2
    return centre, L, W, ang


# --------------------------------------------------------------------------
# Palette. Every layer stores indices into this one list, so the viewer only
# needs a single lookup table. Indices aren't stable between builds (the
# viewer looks colours up by name via meta.pal), so the order is free.


class Palette:
    def __init__(self) -> None:
        self.colors: list[tuple[int, int, int]] = []
        self.names: dict[str, int] = {}

    def add(self, name: str, rgb) -> int:
        if name in self.names:
            return self.names[name]
        if len(self.colors) >= 255:
            raise ValueError("palette full")
        self.names[name] = len(self.colors)
        self.colors.append(tuple(int(c) for c in rgb))
        return self.names[name]

    def __getitem__(self, name: str) -> int:
        return self.names[name]

    def nearest(self, rgb: np.ndarray, candidates: list[int]) -> np.ndarray:
        """Nearest candidate palette index for each RGB row (perceptual-ish weights)."""
        pal = np.array([self.colors[c] for c in candidates], float)
        w = np.array([0.35, 0.45, 0.2])
        d = (((rgb[:, None, :] - pal[None, :, :]) ** 2) * w).sum(-1)
        return np.array(candidates)[d.argmin(1)]


# Leaf shade variants "leaf<k><suffix>" in 4 % steps: per tree +-8 % (handoff),
# the lighter _l3.._l8 only for the top band and cap of crowns (build.LEAF_STEPS).
LEAF_SHADES = {"_d2": 0.92, "_d1": 0.96, "_l1": 1.04, "_l2": 1.08, "_l3": 1.12, "_l4": 1.16, "_l5": 1.20, "_l6": 1.24, "_l7": 1.28, "_l8": 1.32}

# Pitched roof colours that get a darker ridge-cap variant "roof_<name>_ridge".
RIDGED_ROOFS = ("terracotta", "redbrown", "orange", "brown", "anthracite", "grey", "slate")


# TSG 1896 crest paint (crest.py).
CREST_COLORS = {"blue": (36, 78, 168), "gold": (236, 204, 92), "white": (236, 238, 234), "black": (34, 36, 40)}


def make_palette() -> Palette:
    p = Palette()
    # Index 0 must be "nothing"; the viewer treats it as empty.
    p.add("none", (255, 0, 255))
    # Ground / subsurface
    p.add("dirt", (122, 92, 66))
    p.add("slab", (92, 70, 52))
    for k, c in enumerate([(104, 150, 72), (118, 162, 80), (132, 172, 88)]):
        p.add(f"grass{k}", c)
    p.add("meadow", (146, 176, 92))
    p.add("forest_floor", (88, 120, 62))
    p.add("cemetery", (98, 136, 80))
    p.add("soil", (140, 110, 80))
    p.add("paving", (174, 170, 162))
    p.add("paving_dark", (140, 138, 134))
    p.add("gravel", (186, 176, 150))
    p.add("sand", (222, 204, 160))
    p.add("farmyard", (158, 148, 128))
    # Fields: base + stripe variant per crop tone
    for name, c in {
        "wheat": (214, 190, 112),
        "barley": (196, 182, 118),
        "young": (128, 170, 80),
        "crop": (100, 146, 70),
        "soil_dark": (132, 104, 76),
        "soil_light": (176, 148, 110),
    }.items():
        p.add(f"field_{name}", c)
        p.add(f"fieldstripe_{name}", tuple(int(v * 0.9) for v in c))
    # Roads
    p.add("asphalt", (92, 94, 98))
    p.add("asphalt_main", (80, 82, 88))
    p.add("road_line", (226, 224, 214))
    p.add("sidewalk", (178, 174, 166))
    p.add("path", (198, 184, 150))
    p.add("track", (168, 146, 106))
    p.add("parking", (124, 124, 126))
    p.add("ballast", (128, 116, 102))
    p.add("rail", (70, 64, 60))
    # Water
    p.add("water", (74, 132, 178))
    p.add("water_deep", (60, 112, 160))
    # Sport
    p.add("turf", (74, 150, 74))
    p.add("turf_stripe", (66, 138, 66))
    p.add("pitch_line", (240, 240, 236))
    p.add("clay", (188, 102, 70))
    p.add("pool", (96, 180, 214))
    # Vegetation
    for k, c in enumerate([(56, 98, 46), (74, 122, 54), (98, 142, 62), (46, 80, 50)]):
        p.add(f"leaf{k}", c)
    p.add("hedge", (95, 143, 72))  # handoff #5f8f48
    p.add("trunk", (96, 70, 50))
    # Tree species (handoff part sheets) and per-tree leaf shades.
    p.add("apple_leaf", (156, 192, 112))  # #9cc070
    p.add("apple_fruit", (217, 70, 58))  # #d9463a
    p.add("apple_trunk", (122, 90, 64))  # #7a5a40
    p.add("spruce", (42, 80, 60))  # handoff #4d7a46, darker and cooler: spruces stand out in woods of default trees
    p.add("spruce_trunk", (107, 74, 50))  # #6b4a32
    p.add("birch_trunk", (238, 234, 226))  # #eeeae2
    p.add("birch_band", (58, 58, 58))  # #3a3a3a
    p.add("birch_leaf", (183, 210, 122))  # #b7d27a
    # Lighter top band of the crowns (handoff blob: lit top), +16 % / +12 %.
    p.add("apple_leaf_top", (181, 223, 130))
    p.add("birch_leaf_top", (205, 235, 137))
    for k in range(4):
        for s, f in LEAF_SHADES.items():
            p.add(f"leaf{k}{s}", tuple(min(255, round(v * f)) for v in p.colors[p[f"leaf{k}"]]))
    # Roofs
    for name, c in {
        "terracotta": (176, 74, 52),
        "redbrown": (138, 62, 46),
        "orange": (196, 104, 66),
        "brown": (112, 76, 60),
        "anthracite": (66, 68, 74),
        "grey": (124, 126, 128),
        "flat_light": (166, 164, 156),
        "flat_dark": (104, 106, 104),
        "green": (110, 140, 82),
        "solar": (44, 52, 72),
        "slate": (64, 70, 84),
        "copper": (96, 150, 130),
    }.items():
        p.add(f"roof_{name}", c)
    # Walls
    for name, c in {
        "cream": (236, 226, 204),
        "white": (242, 238, 230),
        "sand": (226, 212, 186),
        "yellow": (238, 220, 160),
        "salmon": (232, 192, 164),
        "pale_green": (212, 224, 192),
        "pale_blue": (206, 216, 224),
        "grey": (200, 198, 194),
        "barn": (150, 106, 72),
        "brick": (164, 88, 66),
        "metal": (176, 184, 190),
    }.items():
        p.add(f"wall_{name}", c)
    p.add("window", (102, 120, 143))  # handoff #66788f
    p.add("timber", (91, 58, 38))  # #5b3a26
    p.add("infill", (239, 230, 210))  # #efe6d2, Fachwerk walls
    p.add("chimney", (168, 69, 47))  # #a8452f
    for k, c in enumerate([(79, 122, 60), (91, 127, 166), (138, 59, 46)]):  # #4f7a3c #5b7fa6 #8a3b2e
        p.add(f"shutter{k + 1}", c)
    p.add("flower_box", (208, 80, 106))  # #d0506a
    p.add("step", (189, 183, 171))  # #bdb7ab
    # Garden details
    p.add("fence", (138, 98, 57))  # #8a6239
    p.add("bed_soil", (122, 90, 64))  # #7a5a40
    p.add("bed_plant", (106, 168, 79))  # #6aa84f
    for k, c in enumerate([(244, 239, 227), (241, 217, 138), (197, 143, 208)]):  # #f4efe3 #f1d98a #c58fd0
        p.add(f"flower{k}", c)
    # Props
    p.add("pole", (90, 92, 96))
    p.add("lamp", (255, 226, 150))
    p.add("bus_sign", (246, 206, 40))
    p.add("bus_sign_green", (40, 140, 70))
    p.add("flood_head", (236, 236, 228))
    p.add("stone", (150, 150, 150))
    p.add("stone_wall", (168, 160, 148))
    # House details
    p.add("door", (107, 74, 50))  # #6b4a32
    p.add("window_frame", (236, 234, 228))
    p.add("plinth", (150, 146, 140))
    for name in RIDGED_ROOFS:
        p.add(f"roof_{name}_ridge", tuple(int(v * 0.8) for v in p.colors[p[f"roof_{name}"]]))
    # Later additions (last, so the indices above stay put)
    p.add("spruce_top", (62, 108, 92))  # a spruce's top metre: lighter and a little cooler, a tip that reads in woods
    # The club crest painted on the home pitch (crest.py); "_s" is the shade on a mowing stripe.
    for name, c in CREST_COLORS.items():
        p.add(f"crest_{name}", c)
        p.add(f"crest_{name}_s", tuple(round(v * 0.9) for v in c))
    return p


# --------------------------------------------------------------------------
# Raster mosaics. HVBG tiles are 1 km squares named *_32_<Ekm>_<Nkm>_1_he.*


TILE_RE = re.compile(r"_32_(\d{3})_(\d{4})_")


def _tiles(folder: Path, ext: str):
    for p in sorted(folder.glob(f"*{ext}")):
        m = TILE_RE.search(p.name)
        if m:
            yield p, int(m.group(1)) * 1000, int(m.group(2)) * 1000


def _paste(out: np.ndarray, tile: np.ndarray, tx: int, ty: int, grid: Grid, px: float) -> None:
    """Paste a north-up 1 km tile with `px` metre pixels into a south-up array
    of the same pixel size whose origin is the grid origin."""
    t = tile[::-1]  # row k now <-> y = ty + (k + 0.5) * px
    m, n = t.shape[0], out.shape[0]
    # The origin is snapped to whole metres, so tile corners land on whole pixels.
    ox, oy = round((tx - grid.x0) / px), round((ty - grid.y0) / px)
    xa, xb = max(ox, 0), min(ox + m, n)
    ya, yb = max(oy, 0), min(oy + m, n)
    if xa >= xb or ya >= yb:
        return
    out[ya:yb, xa:xb] = t[ya - oy : yb - oy, xa - ox : xb - ox]


def _box(a: np.ndarray, f: int) -> np.ndarray:
    if f == 1:
        return a
    h = a.shape[0] // f
    return a[: h * f, : h * f].reshape(h, f, h, f, *a.shape[2:]).mean(axis=(1, 3))


def _covers(tx: int, ty: int, grid: Grid) -> bool:
    return not (tx + 1000 <= grid.x0 or tx >= grid.x0 + grid.size or ty + 1000 <= grid.y0 or ty >= grid.y0 + grid.size)


def load_height(kind: str, grid: Grid) -> np.ndarray:
    """DGM1 / DOM1 heights (DHHN2016 metres) on the grid.

    Mosaicked at the native 1 m, then box-averaged (res >= 1) or bilinearly
    upsampled (res < 1). grid_mode=True treats pixels as areas, so 0.5 m cell
    centres sample the 1 m raster at the right sub-pixel offsets.
    """
    n1 = int(round(grid.size))
    out = np.full((n1, n1), np.nan, np.float32)
    for p, tx, ty in _tiles(RAW / kind, ".tif"):
        if _covers(tx, ty, grid):
            _paste(out, tifffile.imread(p).astype(np.float32), tx, ty, grid, 1.0)
    if np.isnan(out).any():
        raise SystemExit(f"{kind}: grid not fully covered by tiles ({np.isnan(out).mean():.1%} missing)")
    if grid.res >= 1:
        return _box(out, int(round(grid.res)))
    up = ndi.zoom(out, 1 / grid.res, order=1, grid_mode=True, mode="nearest")
    return up[: grid.n, : grid.n]


def load_dop(grid: Grid) -> np.ndarray:
    """DOP20 RGB area-averaged onto the grid.

    res >= 1: exact 5x5 mean to 1 m, then box down. res < 1: each 5000 px tile
    is BOX-resampled straight to the grid res (handles the 2.5 factor at 0.5 m).
    """
    px = 1.0 if grid.res >= 1 else grid.res
    n = int(round(grid.size / px))
    m = int(round(1000 / px))
    out = np.zeros((n, n, 3), np.float32)
    for p, tx, ty in _tiles(RAW / "dop20", ".jpg"):
        if not _covers(tx, ty, grid):
            continue
        img = Image.open(p).convert("RGB")
        if px == 1.0:
            im = np.asarray(img, np.float32).reshape(1000, 5, 1000, 5, 3).mean(axis=(1, 3))
        else:
            im = np.asarray(img.resize((m, m), Image.BOX), np.float32)
        _paste(out, im, tx, ty, grid, px)
    return _box(out, int(round(grid.res))) if grid.res > 1 else out
