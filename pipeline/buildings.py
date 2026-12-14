"""LoD2 CityGML parsing and roof heightfield rasterisation."""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from lxml import etree

from common import RAW, Grid, points_in_polygon

GML = RAW / "lod2/Woellstadt-LoD2.gml"

BLDG = "{http://www.opengis.net/citygml/building/1.0}"
GMLNS = "{http://www.opengis.net/gml}"
GEN = "{http://www.opengis.net/citygml/generics/1.0}"


@dataclass
class Building:
    gid: str
    roof_type: str = ""
    function: str = ""
    eave: float | None = None
    roofs: list[np.ndarray] = field(default_factory=list)
    xy_min: np.ndarray | None = None
    xy_max: np.ndarray | None = None

    @property
    def function_code(self) -> str:
        return self.function.split("_")[-1] if self.function else ""

    @property
    def pitched(self) -> bool:
        return self.roof_type not in ("", "1000")


def _poslist(el) -> np.ndarray:
    pl = el.find(f".//{GMLNS}posList")
    if pl is not None and pl.text:
        return np.array(pl.text.split(), dtype=float).reshape(-1, 3)
    pts = [p.text.split() for p in el.iter(f"{GMLNS}pos")]
    return np.array(pts, dtype=float).reshape(-1, 3)


def iter_buildings():
    for _, el in etree.iterparse(str(GML), tag=f"{BLDG}Building", huge_tree=True):
        b = Building(gid=el.get(f"{GMLNS}id"))
        rt, fn = el.find(f"{BLDG}roofType"), el.find(f"{BLDG}function")
        b.roof_type = rt.text if rt is not None else ""
        b.function = fn.text if fn is not None else ""
        for attr in el.iter(f"{GEN}stringAttribute"):
            if attr.get("name") == "MittlereTraufHoehe":
                try:
                    b.eave = float(attr.find(f"{GEN}value").text)
                except (TypeError, ValueError, AttributeError):
                    pass
        for r in el.iter(f"{BLDG}RoofSurface"):
            for poly in r.iter(f"{GMLNS}Polygon"):
                ext = poly.find(f"{GMLNS}exterior")
                pts = _poslist(ext if ext is not None else poly)
                if len(pts) >= 3:
                    b.roofs.append(pts)
        if b.roofs:
            allpts = np.vstack(b.roofs)
            b.xy_min, b.xy_max = allpts[:, :2].min(0), allpts[:, :2].max(0)
            yield b
        el.clear()
        while el.getprevious() is not None:
            del el.getparent()[0]


def _plane_z(poly, px, py):
    # Newell's method: stable normal even for slightly non-planar rings.
    n = np.zeros(3)
    for a, b in zip(poly, np.roll(poly, -1, axis=0)):
        n[0] += (a[1] - b[1]) * (a[2] + b[2])
        n[1] += (a[2] - b[2]) * (a[0] + b[0])
        n[2] += (a[0] - b[0]) * (a[1] + b[1])
    if abs(n[2]) < 1e-6 * np.linalg.norm(n):
        return None
    c = poly.mean(0)
    return c[2] - (n[0] * (px - c[0]) + n[1] * (py - c[1])) / n[2]


def rasterize(grid: Grid, only: list[Building] | None = None):
    """Returns (buildings, top, eave, bid).

    top/eave are absolute heights (NaN where no building); bid is the index
    into `buildings` (-1 where none). `only` rasterises just those buildings
    instead of the whole GML; a rotated grid (a house tile) works in its
    local frame (Grid.to_local).
    """
    ni, nj, res = grid.n, grid.rows, grid.res
    local = grid.rot != 0
    ox, oy = (0.0, 0.0) if local else (grid.x0, grid.y0)
    xs = ox + (np.arange(ni) + 0.5) * res
    ys = oy + (np.arange(nj) + 0.5) * res
    top = np.full((nj, ni), -np.inf, np.float32)
    eave = np.full((nj, ni), np.nan, np.float32)
    bid = np.full((nj, ni), -1, np.int32)
    buildings: list[Building] = []
    x1, y1 = ox + ni * res, oy + nj * res

    for b in iter_buildings() if only is None else only:
        roofs, lo, hi = b.roofs, b.xy_min, b.xy_max
        if local:
            roofs = [np.column_stack([*grid.to_local(p[:, 0], p[:, 1]), p[:, 2]]) for p in b.roofs]
            allxy = np.vstack(roofs)[:, :2]
            lo, hi = allxy.min(0), allxy.max(0)
        if hi[0] < ox or hi[1] < oy or lo[0] > x1 or lo[1] > y1:
            continue
        i0 = max(0, int((lo[0] - ox) / res))
        i1 = min(ni, int(np.ceil((hi[0] - ox) / res)) + 1)
        j0 = max(0, int((lo[1] - oy) / res))
        j1 = min(nj, int(np.ceil((hi[1] - oy) / res)) + 1)
        if i0 >= i1 or j0 >= j1:
            continue
        px, py = np.meshgrid(xs[i0:i1], ys[j0:j1])
        btop = np.full(px.shape, -np.inf)
        for poly in roofs:
            inside = points_in_polygon(px, py, poly)
            if not inside.any():
                continue
            z = _plane_z(poly, px, py)
            if z is None:
                continue
            # Clamp so plane extrapolation at ring edges can't spike.
            z = np.clip(z, poly[:, 2].min(), poly[:, 2].max())
            btop = np.where(inside, np.maximum(btop, z), btop)
        hit = np.isfinite(btop)
        if not hit.any():
            continue
        k = len(buildings)
        buildings.append(b)
        sl = (slice(j0, j1), slice(i0, i1))
        win = hit & (btop > top[sl])
        top[sl] = np.where(win, btop, top[sl])
        eave[sl] = np.where(win, b.eave if b.eave else np.nan, eave[sl])
        bid[sl] = np.where(win, k, bid[sl])

    top[~np.isfinite(top)] = np.nan
    return buildings, top, eave, bid
