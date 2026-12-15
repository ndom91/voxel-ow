"""The TSG 1896 Ober-Wöllstadt crest, painted on the home pitch's centre spot
the way American football teams paint their logo at midfield.

A pixel approximation of the club's shield (tsg-1896.de): blue with a gold
rim, a white diagonal band with gold edges reading "TSG 1896", a gold laurel
top left and the round village emblem bottom right (a wheel over black and
white bars, a yellow rose in the middle), with a thin white outline round it
all. Everything is a shape in metres on the pitch's own axes, sampled at each
cell centre, so it stays clean although the pitch is turned about 37 degrees
off the grid. On the mowing stripes every paint colour takes its darker "_s"
shade, so the stripes show through the paint as on real turf.
"""

from __future__ import annotations

import math

import numpy as np

from common import CREST_COLORS, Palette, points_in_polygon

HEIGHT_M, WIDTH_M = 30.0, 26.0  # the shield; the pitch is about 101 x 69 m
RIM_M = 1.0  # gold rim
OUTLINE_M = 0.5  # white outline outside the rim
BAND_M = 3.5  # white part of the diagonal band (5 font pixels + a margin)
BAND_EDGE_M = 0.5  # gold edge on either side of the band
FONT_PX_M = 0.5
TEXT = "TSG 1896"
LAUREL_AT = (-6.8, 4.4)  # base of the laurel's V, metres from the shield centre
LAUREL_M = 5.4  # its height
EMBLEM_AT, EMBLEM_R = (5.0, -3.6), 3.6  # the round emblem, clear of the band and the rim
STRIPE_M = 5.0  # osm.py's mowing stripes

# 3 x 5 pixel glyphs, rows top to bottom.
GLYPHS = {
    "T": ["###", ".#.", ".#.", ".#.", ".#."],
    "S": ["###", "#..", "###", "..#", "###"],
    "G": ["###", "#..", "#.#", "#.#", "###"],
    "1": [".#.", "##.", ".#.", ".#.", "###"],
    "8": ["###", "#.#", "###", "#.#", "###"],
    "9": ["###", "#.#", "###", "..#", "###"],
    "6": ["###", "#..", "###", "#.#", "###"],
    " ": ["..", "..", "..", "..", ".."],
}


def shield_outline() -> np.ndarray:
    """Closed outline (k, 2) in metres, x right, y up, centred on the shield:
    a top edge dipping a little between its corners, straight sides down to
    about 40 % of the height, then curving in to a point of about 100 degrees."""
    w, h = WIDTH_M / 2, HEIGHT_M / 2
    y0 = 0.15  # where the sides start curving in (normalised, 1 = top)
    top = [(x, 1 - 0.05 * (1 - x * x)) for x in np.linspace(-1, 1, 41)]
    side = [(1, y) for y in np.linspace(1, y0, 12)[1:]]
    curve = [(1 - t**1.6, y0 - t * (y0 + 1)) for t in np.linspace(0, 1, 41)[1:]]
    right = side + curve
    left = [(-x, y) for x, y in reversed(right[:-1])]
    pts = np.array(top + right + left)
    return pts * (w, h)


def seg_dist(p: np.ndarray, a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Distance of points p (k, 2) to the nearest segment a[m] -> b[m]."""
    d = b - a
    t = ((p[:, None, :] - a[None]) * d[None]).sum(-1) / np.maximum((d * d).sum(-1), 1e-9)[None]
    q = a[None] + np.clip(t, 0, 1)[..., None] * d[None]
    return np.sqrt(((p[:, None, :] - q) ** 2).sum(-1)).min(1)


def text_mask(u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """TEXT in pixel letters, centred on (0, 0), running along +u, up = +v."""
    cols = []
    for k, ch in enumerate(TEXT):
        g = GLYPHS[ch]
        cols += ["".join(row[c] for row in g) for c in range(len(g[0]))]
        if k < len(TEXT) - 1:
            cols.append(".....")
    wpx = len(cols)
    ci = np.floor(u / FONT_PX_M + wpx / 2).astype(int)
    ri = np.floor(2.5 - v / FONT_PX_M).astype(int)
    ok = (ci >= 0) & (ci < wpx) & (ri >= 0) & (ri < 5)
    out = np.zeros(u.shape, bool)
    idx = np.nonzero(ok)[0]
    out[idx] = [cols[c][r] == "#" for c, r in zip(ci[idx], ri[idx])]
    return out


def laurel(x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Two leafy sprigs in a V from (0, 0) up, each a curved stem with leaves
    on alternate sides."""
    hit = np.zeros(x.shape, bool)
    p = np.stack([x, y], 1)
    for s in (-1, 1):
        t = np.linspace(0, 1, 9)
        sx = s * (0.3 + 1.9 * t + 0.7 * np.sin(math.pi * t))  # bowing outwards
        sy = LAUREL_M * t
        hit |= seg_dist(p, np.stack([sx[:-1], sy[:-1]], 1), np.stack([sx[1:], sy[1:]], 1)) <= 0.2
        for k in range(1, len(t)):
            tx, ty = sx[k] - sx[k - 1], sy[k] - sy[k - 1]
            ln = math.hypot(tx, ty)
            tx, ty = tx / ln, ty / ln
            side = 1 if k % 2 else -1
            cx, cy = sx[k] - side * ty * 0.75, sy[k] + side * tx * 0.75
            # Leaf: a dot 1 m across beside the stem, so the sprig reads as stem + leaves.
            hit |= np.hypot(x - cx, y - cy) <= 0.5
    return hit


def emblem(x: np.ndarray, y: np.ndarray, r: float) -> dict[str, np.ndarray]:
    """The village emblem in a disc of radius r round (0, 0): a black-rimmed
    white disc, wheel spokes in the top half, two black bars below, a yellow
    rose in the middle. Kept sparse: at 0.5 m a cell, more detail is mush."""
    d = np.hypot(x, y)
    disc = d <= r
    black = disc & (d > r - 0.5)
    for deg in (20, 90, 160):
        t = math.radians(deg)
        along = x * math.cos(t) + y * math.sin(t)
        black |= disc & (np.abs(-x * math.sin(t) + y * math.cos(t)) <= 0.3) & (along > 0) & (d <= r - 0.5)
    for k in range(2):  # bars from 0.3 r down, 0.75 m with 0.75 m gaps
        top = -0.3 * r - 1.5 * k
        black |= disc & (y <= top) & (y > top - 0.75)
    gold = d <= 0.3 * r
    black &= ~gold
    return {"black": black, "gold": gold, "white": disc & ~black & ~gold}


def paint(ground: np.ndarray, pal: Palette, centre, ang: float, res: float) -> None:
    """Paint the crest into `ground` ([j, i] palette indices) on the pitch
    centred at `centre` (cells) with its long axis at `ang`. The crest's up is
    whichever pitch axis points most towards +j, so it reads upright from the
    default view."""
    eu = np.array([math.cos(ang), math.sin(ang)])
    ev = np.array([-eu[1], eu[0]])
    up = max((eu, -eu, ev, -ev), key=lambda a: a[1])
    right = np.array([up[1], -up[0]])  # +i right and +j up on screen

    rad = (math.hypot(WIDTH_M, HEIGHT_M) / 2 + OUTLINE_M + 1) / res
    n = ground.shape[0]
    i0, i1 = max(0, int(centre[0] - rad)), min(n, int(centre[0] + rad) + 1)
    j0, j1 = max(0, int(centre[1] - rad)), min(n, int(centre[1] + rad) + 1)
    if i0 >= i1 or j0 >= j1:  # a lit pitch outside the crop
        return
    jj, ii = np.mgrid[j0:j1, i0:i1]
    jj, ii = jj.ravel(), ii.ravel()
    dx, dy = ii + 0.5 - centre[0], jj + 0.5 - centre[1]
    x = (dx * right[0] + dy * right[1]) * res  # metres on the crest
    y = (dx * up[0] + dy * up[1]) * res

    outline = shield_outline()
    inside = points_in_polygon(x, y, outline)
    edge = seg_dist(np.stack([x, y], 1), outline, np.roll(outline, -1, 0))
    col = np.full(x.shape, "", object)
    col[~inside & (edge <= OUTLINE_M)] = "white"
    col[inside] = "blue"
    field = inside & (edge > RIM_M)
    col[inside & ~field] = "gold"

    # The band: centre line through the middle at 45 degrees, up to the right.
    bu, bv = (x + y) / math.sqrt(2), (y - x) / math.sqrt(2)
    band = field & (np.abs(bv) <= BAND_M / 2 + BAND_EDGE_M)
    col[band] = "gold"
    col[band & (np.abs(bv) <= BAND_M / 2)] = "white"
    col[field & text_mask(bu, bv)] = "blue"

    # Laurel top left, emblem bottom right (positions read off the club crest).
    col[field & laurel(x - LAUREL_AT[0], y - LAUREL_AT[1])] = "gold"
    for name, m in emblem(x - EMBLEM_AT[0], y - EMBLEM_AT[1], EMBLEM_R).items():
        col[field & m] = name

    # Mowing stripes show through: the same parity as osm.py's stripes.
    striped = (np.floor((dx * eu[0] + dy * eu[1]) / (STRIPE_M / res)) % 2) == 1
    for name in CREST_COLORS:
        m = col == name
        ground[jj[m & ~striped], ii[m & ~striped]] = pal[f"crest_{name}"]
        ground[jj[m & striped], ii[m & striped]] = pal[f"crest_{name}_s"]
