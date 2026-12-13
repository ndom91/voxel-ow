"""Fetch OpenStreetMap features around Ober-Wöllstadt via the Overpass API.

Writes data/raw/osm/ow.json (raw Overpass JSON with geometry).

Usage:
    uv run pipeline/fetch_osm.py
"""

from __future__ import annotations

import json
import urllib.parse
import urllib.request
from common import OSM_BBOX, RAW

OUT = RAW / "osm/ow.json"

QUERY = """
[out:json][timeout:120];
(
  way["highway"]({bbox});
  way["railway"]({bbox});
  way["waterway"]({bbox});
  nwr["natural"]({bbox});
  nwr["landuse"]({bbox});
  nwr["leisure"]({bbox});
  nwr["amenity"]({bbox});
  way["barrier"~"hedge|wall|fence"]({bbox});
  nwr["building"]({bbox});
  node["highway"~"bus_stop|street_lamp|traffic_signals"]({bbox});
  nwr["public_transport"]({bbox});
  nwr["historic"]({bbox});
  nwr["man_made"]({bbox});
  nwr["shop"]({bbox});
  nwr["tourism"]({bbox});
  nwr["place"]({bbox});
);
out geom;
"""

ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]


def main() -> None:
    bbox = ",".join(map(str, OSM_BBOX))
    data = urllib.parse.urlencode({"data": QUERY.replace("{bbox}", bbox)}).encode()
    last = None
    for url in ENDPOINTS:
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": "voxel-diorama/0.1"})
            with urllib.request.urlopen(req, timeout=180) as r:
                payload = json.load(r)
            break
        except Exception as e:  # try the next mirror
            last = e
            print(f"{url} failed: {e}")
    else:
        raise SystemExit(f"all Overpass endpoints failed: {last}")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload))
    print(f"wrote {OUT}: {len(payload['elements'])} elements")


if __name__ == "__main__":
    main()
