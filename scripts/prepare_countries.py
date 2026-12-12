"""Rebuild data/countries.geojson from Natural Earth 1:10m Admin-0 Countries.

Usage:
    pip install -r requirements-dev.txt
    python scripts/prepare_countries.py path/to/ne_10m_admin_0_countries.geojson

Download the source from https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-0-countries/
(the shapefile can be converted with `ogr2ogr -f GeoJSON`), or use the same layer from
https://github.com/nvkelso/natural-earth-vector (geojson/ne_10m_admin_0_countries.geojson).

What it does: keeps Bangladesh and the neighbouring countries that fall inside the map
extent, clips them to a box slightly larger than the map's maximum bounds, simplifies them
with a shared-edge-preserving algorithm (tolerance 0.0015 degrees, about 150 m), drops tiny
islands and rounds coordinates to 4 decimals. Natural Earth is public domain.
"""
import json
import sys
from pathlib import Path

import numpy as np
import shapely
from shapely import coverage_simplify, make_valid
from shapely.geometry import MultiPolygon, box, mapping, shape

KEEP = ["BGD", "IND", "MMR", "NPL", "BTN", "CHN"]   # ADM0_A3 codes
CLIP = box(82, 15, 99, 31)                          # lon/lat, a little larger than the map bounds
TOLERANCE = 0.0015


def rounded(c, n=4):
    return round(c, n) if isinstance(c, (int, float)) else [rounded(x, n) for x in c]


def main(src):
    data = json.loads(Path(src).read_text(encoding="utf-8"))
    geoms, props = [], []
    for f in data["features"]:
        p = f["properties"]
        if p["ADM0_A3"] not in KEEP:
            continue
        g = shape(f["geometry"])
        if not g.is_valid:
            g = make_valid(g)
        geoms.append(g.intersection(CLIP))
        props.append({"name": p["NAME"], "a3": p["ADM0_A3"], "bd": 1 if p["ADM0_A3"] == "BGD" else 0})

    simplified = coverage_simplify(np.array(geoms, dtype=object), TOLERANCE)
    features = []
    for g, p in zip(simplified, props):
        g = make_valid(g)
        if g.geom_type == "GeometryCollection":
            g = shapely.union_all([x for x in g.geoms if x.geom_type in ("Polygon", "MultiPolygon")])
        parts = list(g.geoms) if g.geom_type == "MultiPolygon" else [g]
        min_area = 0.00002 if p["bd"] else 0.0002        # square degrees
        geo = mapping(MultiPolygon([q for q in parts if q.area >= min_area]))
        geo["coordinates"] = rounded(geo["coordinates"])
        features.append({"type": "Feature", "properties": p, "geometry": geo})

    out = Path(__file__).resolve().parent.parent / "data" / "countries.geojson"
    out.write_text(json.dumps({"type": "FeatureCollection", "features": features},
                              separators=(",", ":")), encoding="utf-8")
    print("wrote", out, out.stat().st_size, "bytes")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
