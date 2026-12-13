"""Landmarks for the viewer: data/landmarks.json placed on the grid.

Each landmark gets a grid position, an anchor height, the POI labels that
should open it, and a pick footprint (the cells whose columns count as "this
landmark" when the viewer's ray hits them). Footprints are run-length coded
over their bounding box:

    fp = {"i": i0, "j": j0, "w": w, "h": h, "rle": [r0, r1, ...]}

Runs alternate empty/filled, starting with empty, row by row (j, then i) over
the w x h box; cell (i0 + x, j0 + y) is index y * w + x.
"""

from __future__ import annotations

import json

import numpy as np
from scipy import ndimage as ndi

from common import ROOT, Grid

PATH = ROOT / "data/landmarks.json"
INFO_KEYS = ("title", "kind", "summary", "facts", "image", "article", "wikidata", "denkxweb", "sources")


def rle(mask: np.ndarray) -> list[int]:
    flat = mask.ravel().astype(np.int8)
    edges = np.flatnonzero(np.diff(np.concatenate([[0], flat, [0]])))  # run starts of 1s, then 0s
    runs, pos = [], 0
    for k in range(0, len(edges), 2):
        runs += [int(edges[k] - pos), int(edges[k + 1] - edges[k])]
        pos = edges[k + 1]
    return runs


def footprint(mask: np.ndarray) -> dict | None:
    jj, ii = np.nonzero(mask)
    if not len(ii):
        return None
    i0, i1, j0, j1 = int(ii.min()), int(ii.max()) + 1, int(jj.min()), int(jj.max()) + 1
    return {"i": i0, "j": j0, "w": i1 - i0, "h": j1 - j0, "rle": rle(mask[j0:j1, i0:i1])}


def export(grid: Grid, bid: np.ndarray, model_block: np.ndarray, model_top: dict, labels: list[dict],
           col_top: np.ndarray, terr_v: np.ndarray, log=print) -> list[dict]:
    """meta.landmarks entries; `labels` is the final meta.labels list."""
    if not PATH.exists():
        return []
    n, res = grid.n, grid.res
    out = []
    model_lbl = None  # connected parts of model_block, labelled on first use
    for e in json.loads(PATH.read_text())["landmarks"]:
        e = {**e, **{k: v for k, v in (e.get("curated") or {}).items() if k != "note"}}
        m = e.get("match") or {}
        x = y = None
        if e.get("lat") is not None:
            x, y = (float(v) for v in grid.lonlat_to_cell(e["lon"], e["lat"]))

        # POI labels that open this landmark.
        lab_ix = []
        spec = m.get("labels")
        if spec:
            near = spec.get("near_m")
            for k, lab in enumerate(labels):
                if lab["kind"] != spec["kind"] or lab["text"] not in spec["text"]:
                    continue
                if near is not None and (x is None or np.hypot(lab["x"] - x, lab["y"] - y) > near / res):
                    continue
                lab_ix.append(k)
        if m.get("point") == "label" and lab_ix:
            # Position = the label inside the village (e.g. a stream whose
            # article coordinates are its mouth, kilometres away).
            lab = min((labels[k] for k in lab_ix), key=lambda l: np.hypot(l["x"] - n / 2, l["y"] - n / 2))
            x, y = lab["x"], lab["y"]
        if x is None or not (0 <= x < n and 0 <= y < n):
            log(f"  landmark {e['id']}: outside the grid, skipped")
            continue
        ci, cj = int(x), int(y)

        # Pick footprint.
        mask = None
        fp_kind = m.get("footprint")
        if fp_kind and fp_kind.startswith("model:"):
            name = fp_kind.split(":", 1)[1]
            if name in model_top:
                if model_lbl is None:
                    model_lbl, _ = ndi.label(model_block)
                mi, mj, sx, sy, _ = model_top[name]
                ids = np.unique(model_lbl[mj : mj + sy, mi : mi + sx])
                mask = np.isin(model_lbl, ids[ids > 0])
        elif fp_kind == "building":
            r = int(round(8 / res))  # the point may sit just outside the walls
            sl = (slice(max(0, cj - r), cj + r + 1), slice(max(0, ci - r), ci + r + 1))
            sub = bid[sl]
            if (sub >= 0).any():
                jj, ii = np.nonzero(sub >= 0)
                d = np.hypot(ii + sl[1].start - x, jj + sl[0].start - y)
                k = int(sub[jj[d.argmin()], ii[d.argmin()]])
                mask = (bid == k) & ~model_block
        if mask is not None and mask.any():
            # One more cell into open ground all round: eaves overhang there,
            # and it gives the hover highlight a soft ring on the ground.
            # Dilate within the mask's bounding box (+1) only.
            jj, ii = np.nonzero(mask)
            sl = (slice(max(0, jj.min() - 1), jj.max() + 2), slice(max(0, ii.min() - 1), ii.max() + 2))
            mask[sl] |= ndi.binary_dilation(mask[sl]) & (bid[sl] < 0) & ~model_block[sl]
        fp = footprint(mask) if mask is not None else None

        # Anchor: top of the footprint (or model), else the label, else the ground.
        if mask is not None and mask.any():
            z = int(col_top[mask].max())
            for mi, mj, sx, sy, mtop in model_top.values():
                if mask[mj : mj + sy, mi : mi + sx].any():
                    z = max(z, int(mtop))
            jj, ii = np.nonzero(mask)
            x, y = float(ii.mean()) + 0.5, float(jj.mean()) + 0.5
        elif lab_ix:
            z = int(min(labels[k]["z"] for k in lab_ix))
        else:
            z = int(col_top[cj, ci])
        out.append({
            "id": e["id"], "x": round(x, 2), "y": round(y, 2), "z": z, "labels": lab_ix, "fp": fp,
            **{k: e.get(k) for k in INFO_KEYS},
        })
        log(f"  landmark {e['id']}: cell ({ci}, {cj}), {len(lab_ix)} labels, footprint {int(mask.sum()) if mask is not None else 0} cells")
    return out
