"""Write a preview HTML with a preset camera (handy for screenshots).

    uv run pipeline/preview.py --at 50.29884,8.75067 --zoom 6 --az 35 --suffix _church
    uv run pipeline/preview.py ow_1m --at 50.29884,8.75067   # another build

Output goes to data/build/ (gitignored); the main viewer is web/preview_<name>.html.
"""

from __future__ import annotations

import argparse
import json

from build import write_preview
from common import ROOT


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("name", nargs="?", default="ow_0.5m", help="build name in data/build (default: the 0.5 m build)")
    ap.add_argument("--at", required=True, help="lat,lon to look at")
    ap.add_argument("--zoom", type=float, default=5)
    ap.add_argument("--az", type=float, default=35, help="camera azimuth, degrees (0 = from south)")
    ap.add_argument("--el", type=float, default=38, help="camera elevation, degrees")
    ap.add_argument("--suffix", default="_view")
    ap.add_argument("--now", default=None, help="fake clock, e.g. 2027-03-14T15:30 (match day)")
    args = ap.parse_args()

    build = ROOT / "data/build"
    meta = json.loads((build / f"{args.name}.json").read_text())
    blob = (build / f"{args.name}.bin.gz").read_bytes()
    lat, lon = map(float, args.at.split(","))
    a, b, c, d, e, f = meta["geo"]  # lon/lat -> cell affine (docs/data-contract.md)
    view = {"cx": a * lon + b * lat + c, "cy": d * lon + e * lat + f, "zoom": args.zoom, "az": args.az, "el": args.el, "now": args.now, "instant": True}
    print(write_preview(args.name, meta, blob, view, args.suffix))


if __name__ == "__main__":
    main()
