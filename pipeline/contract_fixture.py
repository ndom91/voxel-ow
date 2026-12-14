"""A tiny synthetic build in the real export format, for the viewer's
contract test (tests/contract.test.mjs).

It sets cells with the pipeline's own constants (FLAG_*, DIRS, the layer
lists) and encodes them with build.encode, then writes what each case is
meant to say, in plain terms, to cases.json. The test decodes the build with
the viewer's code and checks it reads every case the same way.

Usage:
    cd pipeline && uv run python contract_fixture.py <outdir>
    -> <outdir>/fixture.json, fixture.bin.gz, cases.json
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np

import build
from build import (DIRS, DOOR_DIR_SHIFT, FLAG_BOXES, FLAG_DOOR, FLAG_FACHWERK, FLAG_WINDOWS, LAYERS, SHUTTER_SHIFT, TILE_LAYERS, Layers,
                   Models, Tiles)
from common import CENTER, Grid, make_palette

N = 64  # world cells a side (0.5 m: 32 m)
RES = 0.5
TERR, TOP, EAVE = 10, 30, 26  # voxels: a 10 m house with a 2 m roof
HOUSE = 8  # cells a side
SMALL_TILES = 299  # tiles 0..298 are tiny probes; tile 299 is a house, so its marker needs tile_hi
PROBE_ROW = N - 1  # world probes: layer q has value 200 + q in cell (q, PROBE_ROW)
MARK_ROW = N - 4  # world cells marked with a house tile


def house(L: Layers, pal, i0: int, j0: int, w: int, h: int, flags: int) -> None:
    sl = np.s_[j0:j0 + h, i0:i0 + w]
    L.top[sl], L.eave[sl], L.flags[sl] = TOP, EAVE, flags
    L.roof[sl], L.wall[sl] = pal["roof_slate"], pal["wall_brick"]


def door_cells(i0: int, j0: int, w: int, h: int, d: int) -> list[tuple[int, int]]:
    """The 1 m (2 cell) door run in the middle of the house wall facing DIRS[d]."""
    di, dj = DIRS[d]
    if di:
        i = i0 + w - 1 if di > 0 else i0
        return [(i, j0 + h // 2 - 1), (i, j0 + h // 2)]
    j = j0 + h - 1 if dj > 0 else j0
    return [(i0 + w // 2 - 1, j), (i0 + w // 2, j)]


def add_door(L: Layers, cells, d: int) -> None:
    for i, j in cells:
        L.flags[j, i] |= FLAG_DOOR | (d << DOOR_DIR_SHIFT)


def face_centre(cells, d: int) -> list[float]:
    """Middle of the door run's outer face, in fractional cells."""
    di, dj = DIRS[d]
    return [float(np.mean([i for i, _ in cells])) + 0.5 + 0.5 * di, float(np.mean([j for _, j in cells])) + 0.5 + 0.5 * dj]


def decoded(f: int) -> dict:
    """What a flags byte means, for the cases file. Written out from the
    pipeline's constants so a bit moved on either side shows up."""
    door = bool(f & FLAG_DOOR)
    return {"windows": bool(f & FLAG_WINDOWS), "fachwerk": bool(f & FLAG_FACHWERK), "door": door,
            "facing": list(DIRS[(f >> DOOR_DIR_SHIFT) & 3]) if door else None, "shutter": (f >> SHUTTER_SHIFT) & 3, "boxes": bool(f & FLAG_BOXES)}


def main(out: Path) -> None:
    pal = make_palette()
    grid = Grid.around(*CENTER, N * RES, RES)
    L = Layers.zeros(N)
    L.terr[:] = TERR
    L.ground[:] = pal["grass1"]
    cases = {"houses": [], "flags": [], "probes": [], "marks": [], "tile_probes": [], "dirs": [list(d) for d in DIRS]}

    # Houses, 8 x 8 cells, 6 apart. Houses 0-3: a door facing DIRS[d] and
    # shutter colour d (0 = none); then Fachwerk, flower boxes on the door
    # wall (a long one: the viewer skips the windows next to the door and
    # boxes only some of the others), no flags at all (no windows).
    specs = [{"at": (4 + 14 * d, 4), "door": d, "flags": FLAG_WINDOWS | (d << SHUTTER_SHIFT)} for d in range(4)]
    specs += [{"at": (4, 26), "door": 3, "flags": FLAG_WINDOWS | FLAG_FACHWERK},
              {"at": (18, 26), "w": 26, "door": 2, "flags": FLAG_WINDOWS, "boxes": True},
              {"at": (50, 26), "door": None, "flags": 0}]
    for s in specs:
        (i0, j0), w = s["at"], s.get("w", HOUSE)
        house(L, pal, i0, j0, w, HOUSE, s["flags"])
        case = {"box": [i0, j0, w, HOUSE], **decoded(s["flags"])}
        if s["door"] is not None:
            d = s["door"]
            cells = door_cells(i0, j0, w, HOUSE, d)
            add_door(L, cells, d)
            if s.get("boxes"):  # bit 7 on every cell of the door wall
                di, dj = DIRS[d]
                wall = [(i0 + w - 1 if di > 0 else i0, j0 + y) for y in range(HOUSE)] if di else \
                       [(i0 + x, j0 + HOUSE - 1 if dj > 0 else j0) for x in range(w)]
                for i, j in wall:
                    L.flags[j, i] |= FLAG_BOXES
            case |= {"door": True, "facing": list(DIRS[d]), "door_face": face_centre(cells, d), "boxes": bool(s.get("boxes"))}
        cases["houses"].append(case)

    # Every flags cell of the houses, decoded by the pipeline's constants,
    # plus one cell with every bit at once (not a building: decode only).
    every = FLAG_WINDOWS | FLAG_FACHWERK | FLAG_DOOR | (1 << DOOR_DIR_SHIFT) | (3 << SHUTTER_SHIFT) | FLAG_BOXES
    L.flags[N - 2, N - 2] = every
    for j, i in zip(*np.nonzero(L.flags)):
        cases["flags"].append({"i": int(i), "j": int(j), "value": int(L.flags[j, i]), **decoded(int(L.flags[j, i]))})

    # Layer order and orientation: layer q is 200 + q at cell (q, PROBE_ROW).
    for q, k in enumerate(LAYERS):
        getattr(L, k)[PROBE_ROW, q] = 200 + q
    cases["probes"] = [{"i": q, "j": PROBE_ROW, "layer": k, "value": 200 + q} for q, k in enumerate(LAYERS)]

    # House tiles: SMALL_TILES tiny ones of varying size (so offsets add up),
    # each layer probed in its last cell, then one turned house with a door.
    metas, layers = [], []
    for t in range(SMALL_TILES):
        w, h = 1 + t % 3, 1 + (t // 3) % 2
        T = Layers.zeros(w, h)
        vals = {k: (t * 10 + q) % 256 for q, k in enumerate(TILE_LAYERS)}
        for k, v in vals.items():
            getattr(T, k)[h - 1, w - 1] = v
        metas.append({"x": float(t), "y": 0.0, "a": 0.0, "w": w, "h": h})
        layers.append(T)
        cases["tile_probes"].append({"tile": t, "ti": w - 1, "tj": h - 1, "values": vals})
    tw, th, a = 12, 10, 27.5
    T = Layers.zeros(tw, th)
    T.terr[:] = TERR
    house(T, pal, 2, 2, 8, 6, FLAG_WINDOWS)
    d = 2  # tile +j
    cells = door_cells(2, 2, 8, 6, d)
    add_door(T, cells, d)
    tx, ty = 30.25, 40.5
    ti, tj = face_centre(cells, d)
    c, s = math.cos(math.radians(a)), math.sin(math.radians(a))
    metas.append({"x": tx, "y": ty, "a": a, "w": tw, "h": th})
    layers.append(T)
    big = len(metas) - 1
    # The contract's tile frame: tile point (ti, tj) is at world (x, y) + ti (cos a, sin a) + tj (-sin a, cos a).
    cases["tile_house"] = {"tile": big, "door_face_tile": [ti, tj], "door_face": [tx + ti * c - tj * s, ty + ti * s + tj * c],
                           "facing_tile": list(DIRS[d])}

    marker = np.zeros((N, N), np.uint16)
    for i, tile in [(1, 0), (2, 0), (5, 255), (8, big)]:
        marker[MARK_ROW, i] = tile + 1
        cases["marks"].append({"i": i, "j": MARK_ROW, "tile": tile})
    tiles = Tiles(meta=metas, layers=layers, marker=marker, chimneys=[])

    src = SimpleNamespace(grid=grid, pal=pal, osm=SimpleNamespace(ways={}), buildings=[])
    meta, blob = build.encode("fixture", src, L, Models(block=np.zeros((N, N), bool)), tiles,
                              props=[], labels=[], floodlights=[], pitch=None, landmarks=[])
    cases["version"] = build.FORMAT_VERSION
    out.mkdir(parents=True, exist_ok=True)
    (out / "fixture.bin.gz").write_bytes(blob)
    (out / "fixture.json").write_text(json.dumps(meta))
    (out / "cases.json").write_text(json.dumps(cases))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(Path(sys.argv[1]))
