"""OpenStreetMap -> ground materials, raised features, props and labels."""

from __future__ import annotations

import json
import math
from collections import defaultdict
from dataclasses import dataclass, field
from functools import cached_property

import numpy as np
from PIL import Image, ImageDraw

from common import RAW, TO_UTM, Grid, Palette, min_area_rect

OSM = RAW / "osm/ow.json"

# highway -> (width m, palette name, centre line, gets sidewalks, draw rank)
ROADS = {
    "primary": (7.5, "asphalt_main", True, True, 9),
    "primary_link": (6.0, "asphalt_main", False, False, 8),
    "secondary": (7.0, "asphalt_main", True, True, 8),
    "tertiary": (6.5, "asphalt", True, True, 7),
    "unclassified": (5.0, "asphalt", False, False, 6),
    "residential": (5.5, "asphalt", False, True, 6),
    "living_street": (4.5, "paving_dark", False, False, 5),
    "pedestrian": (4.0, "paving", False, False, 5),
    "service": (3.5, "asphalt", False, False, 4),
    "cycleway": (2.0, "asphalt", False, False, 3),
    "track": (2.5, "track", False, False, 2),
    "footway": (1.6, "path", False, False, 1),
    "path": (1.4, "path", False, False, 1),
    "bridleway": (1.6, "path", False, False, 1),
    "steps": (1.6, "paving", False, False, 1),
}
# Ground colours roads and paths paint (bridges over water, no hedges across).
ROAD_SURFACES = ("asphalt", "asphalt_main", "paving", "paving_dark", "path", "track", "road_line", "sidewalk")
# The street subset front doors face (no field paths or tracks).
STREET_SURFACES = tuple(c for c in ROAD_SURFACES if c not in ("path", "track"))
PAVED = {"asphalt", "paved", "concrete", "chipseal"}
SETTS = {"paving_stones", "sett", "cobblestone", "concrete:plates"}

WATERWAYS = {"river": 10.0, "stream": 3.0, "canal": 6.0, "ditch": 1.2, "drain": 1.2}

# OSM elements known to be wrong locally. Dropped on load so fixes survive a
# re-fetch; worth correcting upstream in OSM too.
EXCLUDE = {
    # Bare amenity=school rectangle on Rosbacher Weg 32 named Fritz-Erler-Schule.
    # The real school is way 1063580995 at Gartenstraße 19.
    ("way", 1285798999),
}


@dataclass
class Feature:
    kind: str  # "node" | "way" | "relation"
    tags: dict
    lines: list[np.ndarray] = field(default_factory=list)  # cell coords, each (k, 2); outer rings for multipolygons
    holes: list[np.ndarray] = field(default_factory=list)  # multipolygon inner rings

    @cached_property  # checked ~70k times; lines are final once load() returns
    def closed(self) -> bool:
        return bool(self.lines) and len(self.lines[0]) > 3 and np.allclose(self.lines[0][0], self.lines[0][-1])


def load(grid: Grid) -> list[Feature]:
    out = []
    for e in json.loads(OSM.read_text())["elements"]:
        tags = e.get("tags", {})
        if not tags or (e["type"], e["id"]) in EXCLUDE:
            continue
        f = Feature(e["type"], tags)
        if e["type"] == "node":
            x, y = TO_UTM.transform(e["lon"], e["lat"])
            f.lines = [np.array([grid.to_cell(x, y)])]
        elif e["type"] == "way" and "geometry" in e:
            f.lines = [_proj(e["geometry"], grid)]
        elif e["type"] == "relation" and tags.get("type") == "multipolygon":
            # Member ways are ring pieces: join them end to end into rings.
            for role, dst in (("outer", f.lines), ("inner", f.holes)):
                segs = [m["geometry"] for m in e.get("members", []) if m.get("geometry") and (m.get("role") or "outer") == role]
                dst += [_proj(r, grid) for r in _join_rings(segs)]
        if f.lines:
            out.append(f)
    return out


def _join_rings(segs: list[list[dict]]) -> list[list[dict]]:
    """Join multipolygon member ways (Overpass geometry lists) into rings.

    Pieces share end nodes but may run either way round. A ring that can't
    be closed (incomplete data) is kept open.
    """
    key = lambda p: (p["lat"], p["lon"])
    segs = [list(s) for s in segs if len(s) >= 2]
    rings = []
    while segs:
        ring = segs.pop(0)
        while key(ring[0]) != key(ring[-1]):
            for k, s in enumerate(segs):
                if key(s[0]) == key(ring[-1]):
                    ring = ring + s[1:]
                elif key(s[-1]) == key(ring[-1]):
                    ring = ring + s[::-1][1:]
                elif key(s[-1]) == key(ring[0]):
                    ring = s[:-1] + ring
                elif key(s[0]) == key(ring[0]):
                    ring = s[::-1][:-1] + ring
                else:
                    continue
                del segs[k]
                break
            else:
                break
        rings.append(ring)
    return rings


def _proj(geom, grid: Grid) -> np.ndarray:
    lon = np.array([p["lon"] for p in geom])
    lat = np.array([p["lat"] for p in geom])
    x, y = TO_UTM.transform(lon, lat)
    cx, cy = grid.to_cell(x, y)
    return np.stack([cx, cy], 1)


def _pts(line: np.ndarray):
    return [tuple(p) for p in line]


def _fill(d: ImageDraw.ImageDraw, f: Feature, fill=1):
    """Fill f's polygons, then clear its holes back to 0 (for masks, not painted layers)."""
    for ln in f.lines:
        d.polygon(_pts(ln), fill=fill)
    for ln in f.holes:
        d.polygon(_pts(ln), fill=0)


def _offset(line: np.ndarray, d: float) -> np.ndarray:
    """Offset a polyline sideways by d cells (miter-free, fine for rails)."""
    t = np.gradient(line, axis=0)
    t /= np.linalg.norm(t, axis=1, keepdims=True) + 1e-9
    return line + np.stack([-t[:, 1], t[:, 0]], 1) * d


def _resample(line: np.ndarray, step: float):
    seg = np.diff(line, axis=0)
    seglen = np.linalg.norm(seg, axis=1)
    s = np.concatenate([[0], np.cumsum(seglen)])
    if s[-1] < step:
        return line, s
    ss = np.arange(0, s[-1], step)
    return np.stack([np.interp(ss, s, line[:, 0]), np.interp(ss, s, line[:, 1])], 1), ss


class Rasterizer:
    def __init__(self, grid: Grid, pal: Palette):
        self.grid, self.pal, self.n = grid, pal, grid.n
        self.img = Image.new("L", (self.n, self.n), 0)
        self.draw = ImageDraw.Draw(self.img)

    def poly(self, line, color: str):
        if len(line) >= 3:
            self.draw.polygon(_pts(line), fill=self.pal[color])

    def area(self, f: Feature, color: str):
        if not f.holes:
            for ln in f.lines:
                self.poly(ln, color)
            return
        m = Image.new("1", (self.n, self.n), 0)
        _fill(ImageDraw.Draw(m), f)
        self.img.paste(self.pal[color], (0, 0, self.n, self.n), m)

    def line(self, line, color: str, width_m: float):
        if len(line) >= 2:
            self.draw.line(_pts(line), fill=self.pal[color], width=self.grid.cells(width_m), joint="curve")

    def array(self) -> np.ndarray:
        return np.asarray(self.img, np.uint8).copy()


def _mask(n: int, draw_fn) -> np.ndarray:
    img = Image.new("1", (n, n), 0)
    draw_fn(ImageDraw.Draw(img))
    return np.asarray(img, bool).copy()


@dataclass
class OsmResult:
    ground: np.ndarray  # palette index, 0 = unassigned
    water: np.ndarray  # bool, carve terrain one voxel
    raise_h: np.ndarray  # metres above terrain (hedges, walls)
    raise_c: np.ndarray  # palette index for raised cells
    pitches: list  # (centre, L, W, angle, tags) in cell coords
    street_labels: list
    pois: list
    bus_stops: list
    lamps: list
    cemetery: np.ndarray  # bool


def rasterize(features: list[Feature], grid: Grid, pal: Palette, village: np.ndarray, dop: np.ndarray) -> OsmResult:
    n = grid.n
    R = Rasterizer(grid, pal)

    # ---- areas, painted in order (later wins)
    def area(pred, color):
        for f in features:
            if f.closed and pred(f.tags):
                R.area(f, color)

    area(lambda t: t.get("landuse") in ("meadow", "village_green", "grass") or t.get("natural") == "grassland", "meadow")
    area(lambda t: t.get("landuse") == "orchard", "grass0")
    area(lambda t: t.get("landuse") in ("forest",) or t.get("natural") in ("wood", "scrub"), "forest_floor")
    area(lambda t: t.get("landuse") == "farmyard", "farmyard")
    area(lambda t: t.get("landuse") == "cemetery", "cemetery")

    # Fields get their own id raster so each can carry its own crop colour.
    fimg = Image.new("I", (n, n), 0)
    fdraw = ImageDraw.Draw(fimg)
    field_rects = {}
    fid = 0
    for f in features:
        if f.closed and f.tags.get("landuse") == "farmland":
            for ln in f.lines:
                fid += 1
                fdraw.polygon(_pts(ln), fill=fid)
                field_rects[fid] = min_area_rect(ln[:-1])
    field_id = np.asarray(fimg, np.int32).copy()

    area(lambda t: t.get("landuse") == "allotments", "soil")
    area(lambda t: t.get("leisure") == "playground", "sand")
    area(lambda t: t.get("amenity") == "parking" or t.get("landuse") in ("retail", "commercial", "industrial"), "parking")
    area(lambda t: t.get("public_transport") == "platform" or t.get("railway") == "platform", "paving")

    # ---- linear features
    sidewalk = _mask(n, lambda d: [
        d.line(_pts(ln), fill=1, width=grid.cells(ROADS[f.tags["highway"]][0] + 3.2), joint="curve")
        for f in features if f.kind == "way" and ROADS.get(f.tags.get("highway"), (0, 0, 0, False))[3]
        for ln in f.lines
    ])
    ground = R.array()
    ground[sidewalk & village] = pal["sidewalk"]
    R.img = Image.fromarray(ground)
    R.draw = ImageDraw.Draw(R.img)

    # Railways: ballast with two rails.
    for f in features:
        if f.kind == "way" and f.tags.get("railway") in ("rail", "light_rail") and f.tags.get("tunnel") is None:
            for ln in f.lines:
                R.line(ln, "ballast", 4.0)
                for d in (-0.75, 0.75):
                    R.line(_offset(ln, d / grid.res), "rail", 0.5)

    roads = [f for f in features if f.kind == "way" and f.tags.get("highway") in ROADS and f.tags.get("area") != "yes"]
    roads.sort(key=lambda f: ROADS[f.tags["highway"]][4])
    centre_lines = []
    for f in roads:
        hw = f.tags["highway"]
        width, color, centre, _, _ = ROADS[hw]
        try:
            width = float(f.tags.get("width", width))
        except ValueError:
            pass
        surface = f.tags.get("surface", "")
        if hw in ("track", "footway", "path") and surface in PAVED:
            color = "asphalt"
        elif surface in SETTS:
            color = "paving"
        elif hw == "track" and f.tags.get("tracktype") == "grade1":
            color = "asphalt"
        for ln in f.lines:
            R.line(ln, color, width)
            if centre:
                centre_lines.append(ln)
    for ln in centre_lines:
        pts, s = _resample(ln, 0.5)  # half-cell steps: dashes come out unbroken
        on = (np.floor(s / (3.0 / grid.res)) % 2) == 0
        for p in pts[on]:
            R.draw.point(tuple(p), fill=pal["road_line"])

    # ---- water (painted over roads only where there is no bridge)
    water_img = Image.new("1", (n, n), 0)
    wd = ImageDraw.Draw(water_img)
    for f in features:
        t = f.tags
        if f.kind != "relation" and t.get("waterway") in WATERWAYS and t.get("tunnel") is None:
            width = WATERWAYS[t["waterway"]]
            for ln in f.lines:
                wd.line(_pts(ln), fill=1, width=grid.cells(width), joint="curve")
        if f.closed and (t.get("natural") == "water" or t.get("waterway") == "riverbank"):
            _fill(wd, f)
    water = np.asarray(water_img, bool).copy()
    ground = R.array()
    road_like = np.isin(ground, [pal[c] for c in ROAD_SURFACES])
    water &= ~road_like  # roads crossing water are bridges/culverts
    ground[water] = pal["water"]

    # ---- pitches
    pitches = []
    for f in features:
        t = f.tags
        if f.closed and t.get("leisure") == "pitch":
            ln = f.lines[0]
            centre, L, W, ang = min_area_rect(ln[:-1])
            sport, surface = t.get("sport", ""), t.get("surface", "")
            if sport == "soccer" and L * grid.res > 50:
                pitches.append((centre, L, W, ang, t))
                fill = "turf"
            elif surface == "clay" or sport == "tennis":
                fill = "clay"
            elif sport in ("equestrian", "paintball"):
                fill = "sand" if sport == "equestrian" else "grass2"
            elif surface in ("tartan", "asphalt"):
                fill = "clay" if surface == "tartan" else "asphalt"
            else:
                fill = "turf"
            mask = _mask(n, lambda d: d.polygon(_pts(ln), fill=1))
            ground[mask] = pal[fill]
            if fill == "turf" and sport == "soccer":
                # Mowing stripes across the long axis, 5 m wide.
                jj, ii = np.nonzero(mask)
                u = (ii + 0.5 - centre[0]) * math.cos(ang) + (jj + 0.5 - centre[1]) * math.sin(ang)
                stripe = (np.floor(u / (5.0 / grid.res)) % 2) == 1
                ground[jj[stripe], ii[stripe]] = pal["turf_stripe"]
    for f in features:
        if f.closed and f.tags.get("leisure") == "swimming_pool":
            ground[_mask(n, lambda d: d.polygon(_pts(f.lines[0]), fill=1))] = pal["pool"]
    R.img = Image.fromarray(ground)
    R.draw = ImageDraw.Draw(R.img)
    for centre, L, W, ang, _ in pitches:
        for ln in pitch_lines(centre, L, W, ang, grid.res):
            R.line(ln, "pitch_line", grid.res)
    ground = R.array()

    # ---- fields: crop colour from the orthophoto, stripes along the long axis
    if fid:
        flat_id = field_id.ravel()
        rgb = dop.reshape(-1, 3)
        sums = np.stack([np.bincount(flat_id, weights=rgb[:, c], minlength=fid + 1) for c in range(3)], 1)
        cnt = np.bincount(flat_id, minlength=fid + 1)[:, None]
        means = sums / np.maximum(cnt, 1)
        bases = [pal[f"field_{k}"] for k in ("wheat", "barley", "young", "crop", "soil_dark", "soil_light")]
        base_of = pal.nearest(means, bases)
        stripe_of = np.arange(256, dtype=np.uint8)  # base colour -> its stripe colour
        for b in bases:
            stripe_of[b] = pal.names["fieldstripe_" + pal_name(pal, b)[6:]]
        unassigned = (ground == 0) | (ground == pal["meadow"])
        jj, ii = np.nonzero((field_id > 0) & unassigned)
        ids = field_id[jj, ii]
        angs = np.array([field_rects[k][3] if k in field_rects else 0 for k in range(fid + 1)])
        a = angs[ids]
        v = -(ii + 0.5) * np.sin(a) + (jj + 0.5) * np.cos(a)
        stripe = (np.floor(v / (2.0 / grid.res)) % 2) == 1
        col = base_of[ids]
        col = np.where(stripe, stripe_of[col], col)
        ground[jj, ii] = col

    # Allotments: patchwork of beds.
    allot = ground == pal["soil"]
    if allot.any():
        jj, ii = np.nonzero(allot)
        bi, bj = grid.cells(3), grid.cells(4)  # 3 x 4 m beds
        h = (ii // bi * 7919 + jj // bj * 104729) % 5
        beds = np.array([pal["soil"], pal["field_young"], pal["field_crop"], pal["grass1"], pal["soil"]])
        ground[jj, ii] = beds[h]

    # ---- raised linear features
    raise_h = np.zeros((n, n), np.uint8)
    raise_c = np.zeros((n, n), np.uint8)
    for f in features:
        b = f.tags.get("barrier")
        if f.kind == "way" and b in ("hedge", "wall"):
            m = _mask(n, lambda d: [d.line(_pts(ln), fill=1, width=grid.cells(1.2), joint="curve") for ln in f.lines])
            m &= ~road_like & ~water
            h, c = (2, "hedge") if b == "hedge" else (1, "stone_wall")
            raise_h[m] = np.maximum(raise_h[m], h)
            raise_c[m] = pal[c]

    cemetery = _mask(n, lambda d: [_fill(d, f) for f in features if f.closed and f.tags.get("landuse") == "cemetery"])

    return OsmResult(
        ground=ground,
        water=water,
        raise_h=raise_h,
        raise_c=raise_c,
        pitches=pitches,
        street_labels=street_labels(features, grid),
        pois=pois(features, grid),
        bus_stops=[(f.lines[0][0], f.tags.get("name", "")) for f in features if f.kind == "node" and f.tags.get("highway") == "bus_stop"],
        lamps=[f.lines[0][0] for f in features if f.kind == "node" and f.tags.get("highway") == "street_lamp"],
        cemetery=cemetery,
    )


def pal_name(pal: Palette, idx: int) -> str:
    for k, v in pal.names.items():
        if v == idx:
            return k
    raise KeyError(idx)


def pitch_lines(centre, L, W, ang, res: float = 1.0):
    """Football markings in cell coords: outline, halfway line, centre circle, boxes.

    L, W are in cells; the regulation sizes below are metres, hence the /res.
    """
    c, s = math.cos(ang), math.sin(ang)
    m = 1 / res

    def P(u, v):
        return centre + np.array([u * c - v * s, u * s + v * c])

    # Inset the markings 2 m from the pitch polygon edge.
    hl, hw = L / 2 - 2 * m, W / 2 - 2 * m
    lines = [np.array([P(-hl, -hw), P(hl, -hw), P(hl, hw), P(-hl, hw), P(-hl, -hw)]), np.array([P(0, -hw), P(0, hw)])]
    r = min(9.15 * m, hw * 0.4)
    lines.append(np.array([P(r * math.cos(t), r * math.sin(t)) for t in np.linspace(0, 2 * math.pi, 49)]))
    bd, bw = min(16.5 * m, hl * 0.3), min(20.15 * m, hw * 0.6)
    gd, gw = min(5.5 * m, hl * 0.1), min(9.16 * m, hw * 0.3)
    for sgn in (-1, 1):
        lines.append(np.array([P(sgn * hl, -bw), P(sgn * (hl - bd), -bw), P(sgn * (hl - bd), bw), P(sgn * hl, bw)]))
        lines.append(np.array([P(sgn * hl, -gw), P(sgn * (hl - gd), -gw), P(sgn * (hl - gd), gw), P(sgn * hl, gw)]))
    return lines


def street_labels(features: list[Feature], grid: Grid) -> list[dict]:
    """Flat street-name labels: one every ~220 m along each named street."""
    by_name = defaultdict(list)
    for f in features:
        t = f.tags
        if f.kind == "way" and t.get("highway") in ROADS and t.get("name") and t["highway"] not in ("footway", "path", "steps"):
            by_name[t["name"]].extend(f.lines)
    spacing = 220 / grid.res
    look = grid.cells(12)  # +-12 m of road to estimate the text angle
    labels = []
    for name, lines in by_name.items():
        placed = []
        for ln in sorted(lines, key=lambda l: -np.linalg.norm(np.diff(l, axis=0), axis=1).sum()):
            pts, s = _resample(ln, 1.0)
            total = s[-1] if len(s) else 0
            if total < 35 / grid.res:
                continue
            k = max(1, int(total // spacing))
            for q in range(k):
                at = (q + 0.5) * total / k
                idx = int(np.searchsorted(s, at))
                a, b = pts[max(0, idx - look)], pts[min(len(pts) - 1, idx + look)]
                p = pts[min(idx, len(pts) - 1)]
                if any(np.hypot(*(p - o)) < 150 / grid.res for o in placed):
                    continue
                if not (0 <= p[0] < grid.n and 0 <= p[1] < grid.n):
                    continue
                ang = math.atan2(b[1] - a[1], b[0] - a[0])
                # Keep text upright when read from the default (south-east) view.
                if ang > math.pi / 2 or ang < -math.pi / 2:
                    ang += math.pi
                placed.append(p)
                labels.append({"text": name, "x": float(p[0]), "y": float(p[1]), "angle": ang, "kind": "street"})
    return labels


POI_KINDS = [
    (lambda t: t.get("amenity") == "place_of_worship" or t.get("building") in ("church", "chapel"), "church"),
    (lambda t: t.get("amenity") in ("school", "kindergarten"), "school"),
    (lambda t: t.get("amenity") in ("townhall", "fire_station", "social_facility", "library"), "civic"),
    (lambda t: t.get("amenity") in ("restaurant", "pub", "fast_food", "biergarten", "cafe") or t.get("shop") in ("bakery",), "food"),
    (lambda t: "shop" in t, "shop"),
    (lambda t: t.get("landuse") == "cemetery", "civic"),
    (lambda t: t.get("landuse") == "farmyard", "farm"),
    (lambda t: t.get("place") in ("village", "hamlet", "isolated_dwelling"), "place"),
    (lambda t: t.get("waterway") == "stream", "water"),
]

# Label category (`cat`): the tile the viewer draws on a POI label. The first
# match wins; without one, the kind decides (POI_KIND_CAT, else "civic").
FOOD = ("restaurant", "pub", "fast_food", "biergarten", "cafe", "bar", "ice_cream")
POI_CATS = [
    (lambda t: t.get("amenity") == "fire_station", "fire"),
    (lambda t: t.get("amenity") in ("doctors", "dentist", "clinic", "hospital", "pharmacy") or "healthcare" in t, "health"),
    (lambda t: t.get("amenity") in ("school", "kindergarten"), "school"),
    (lambda t: t.get("amenity") == "place_of_worship" or t.get("building") in ("church", "chapel"), "church"),
    (lambda t: t.get("amenity") in FOOD or t.get("shop") in ("bakery",), "food"),
    (lambda t: "shop" in t or "craft" in t or t.get("amenity") in ("car_wash", "fuel", "car_rental"), "shop"),
    (lambda t: "waterway" in t, "water"),
    (lambda t: "place" in t, "sight"),
]
POI_KIND_CAT = {"farm": "sight", "place": "sight", "water": "water", "church": "church", "school": "school", "food": "food", "shop": "shop"}
# Local fixes by name, where the OSM tags don't say what the place is.
CAT_BY_NAME = {
    "Römerhalle": "civic",  # the village hall; OSM only tags its beer garden (amenity=biergarten)
    "Ärztehaus": "health",  # medical centre, tagged only building=yes
}


def poi_cat(name: str, kind: str, t: dict) -> str:
    return CAT_BY_NAME.get(name) or next((c for pred, c in POI_CATS if pred(t)), None) or POI_KIND_CAT.get(kind, "civic")


def poi_tier(kind: str, cat: str, t: dict) -> int:
    """Label size: 0 the village name, 3 minor places (shops), 2 the rest."""
    if kind == "place" and t.get("place") in ("village", "town"):
        return 0
    return 3 if cat == "shop" else 2


def pois(features: list[Feature], grid: Grid) -> list[dict]:
    out, seen = [], {}
    for f in features:
        t = f.tags
        name = t.get("name")
        if not name or "highway" in t or t.get("public_transport"):
            continue
        kind = next((k for pred, k in POI_KINDS if pred(t)), None)
        if kind is None and t.get("building") and name:
            kind = "civic"
        if kind is None:
            continue
        if kind == "water":
            ln = max(f.lines, key=len)
            p = ln[len(ln) // 2]
        else:
            allpts = np.vstack(f.lines)
            p = allpts[:-1].mean(0) if f.closed else allpts.mean(0)
        if not (0 <= p[0] < grid.n and 0 <= p[1] < grid.n):
            continue
        # Same name within 150 m is the same place (e.g. a building plus a
        # node for its restaurant).
        if any(np.hypot(*(p - q)) < 150 / grid.res for q in seen.get(name, [])):
            continue
        seen.setdefault(name, []).append(p)
        cat = poi_cat(name, kind, t)
        out.append({"text": name, "x": float(p[0]), "y": float(p[1]), "kind": kind, "cat": cat, "tier": poi_tier(kind, cat, t)})
    return out


def building_tags(features: list[Feature], grid: Grid, bid: np.ndarray) -> dict[int, dict]:
    """Map LoD2 building index -> tags of the OSM building covering most of it."""
    n = grid.n
    img = Image.new("I", (n, n), 0)
    d = ImageDraw.Draw(img)
    tagged = []
    for f in features:
        if f.closed and "building" in f.tags:
            tagged.append(f.tags)
            for ln in f.lines:
                d.polygon(_pts(ln), fill=len(tagged))
    osm_id = np.asarray(img, np.int64)
    m = (bid >= 0) & (osm_id > 0)
    pairs = bid[m].astype(np.int64) * 1_000_000 + osm_id[m]
    uniq, cnt = np.unique(pairs, return_counts=True)
    best: dict[int, tuple[int, int]] = {}
    for p, c in zip(uniq, cnt):
        b, o = divmod(int(p), 1_000_000)
        if b not in best or c > best[b][1]:
            best[b] = (o, c)
    return {b: tagged[o - 1] for b, (o, _) in best.items()}
