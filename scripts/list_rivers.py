"""List the river line features shown on the map as CSV.

Usage:
    python3 scripts/list_rivers.py            # named rivers only
    python3 scripts/list_rivers.py --all      # every river line, named or not

Reads the same download as the app (data/bangladesh-waterways-geojson.zip).
"""
import csv
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app import app  # noqa: E402  (importing the app loads and groups the data)


def main(include_unnamed=False):
    features = app.config["STORE"]["features"]
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(("osm_id", "name", "name_en", "name_bn", "length_km"))
    for f in features:
        p = f["properties"]
        if not include_unnamed and not p.get("named"):
            continue
        writer.writerow((p["osm_id"], p.get("name", ""), p.get("en", ""), p.get("bn", ""), p["len"]))


if __name__ == "__main__":
    main("--all" in sys.argv[1:])
