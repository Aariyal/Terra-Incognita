"""List the named river line features shown on the map as CSV.

Usage:
    python3 scripts/list_rivers.py
"""
import csv
import gzip
import json
import sys
from pathlib import Path


DATA = Path(__file__).resolve().parent.parent / "data" / "waterways_compact.json.gz"


def main():
    with gzip.open(DATA, "rt", encoding="utf-8") as fh:
        raw = json.load(fh)

    classes, titles = raw["c"], raw["t"]
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(("osm_id", "name"))

    for osm_id, class_index, title_index, _length_km, _coordinates in raw["f"]:
        title = titles[title_index] if title_index >= 0 else None
        if classes[class_index] != "river" or not title or not any(title):
            continue
        name, english_name, bangla_nam = title
        writer.writerow((osm_id, name, english_name, bangla_nam))


if __name__ == "__main__":
    main()
