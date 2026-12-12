"""Dying Rivers Map: a small Flask application (Python 3 + Flask + Jinja2).

The backend loads the OpenStreetMap waterway dataset once at start-up, builds
GeoJSON and name groups from it, and exposes them through a few JSON routes.
Pages are rendered with Jinja2 templates; the browser only needs JavaScript for
the interactive MapLibre map.
"""
import gzip
import json
import re
from pathlib import Path

from flask import Flask, Response, abort, jsonify, render_template, request

BASE = Path(__file__).resolve().parent
DATA = BASE / "data"
GLYPHS = BASE / "glyphs"

# Display order, names, colours and zoom thresholds for the waterway classes.
CLASSES = [
    # key,            label,           colour,    base width, min zoom
    ("river",         "River",         "#1f5f6b", 1.7, 0),
    ("tidal_channel", "Tidal channel", "#2a7f78", 1.3, 0),
    ("canal",         "Canal",         "#5b7c99", 1.1, 8),
    ("stream",        "Stream",        "#3f9aa8", 0.9, 9),
    ("drain",         "Drain",         "#9a9a94", 0.7, 10),
    ("ditch",         "Ditch",         "#b7b5ac", 0.6, 11),
    ("other",         "Other waterway", "#9a8fa8", 0.7, 9),
]
CLASS_LABELS = {c[0]: c[1] for c in CLASSES}

_ASCII = re.compile(r"^[\x00-\x7f]*$")


def load_waterways():
    """Decode data/waterways_compact.json.gz into GeoJSON features and name groups.

    The compact file is the dataset exactly as it was embedded in the earlier
    browser Artifact: coordinates are delta-encoded integers (scale `p`),
    class and title tables are shared lists.
    """
    with gzip.open(DATA / "waterways_compact.json.gz", "rt", encoding="utf-8") as fh:
        raw = json.load(fh)

    scale = raw["p"]
    classes, titles = raw["c"], raw["t"]
    features, groups, group_index, counts = [], [], {}, {}
    named = 0

    for osm_id, cls_i, title_i, length_km, flat in raw["f"]:
        cls = classes[cls_i]
        title = titles[title_i] if title_i >= 0 else None

        x, y = flat[0], flat[1]
        coords = [[x / scale, y / scale]]
        for i in range(2, len(flat), 2):
            x += flat[i]
            y += flat[i + 1]
            coords.append([x / scale, y / scale])

        counts[cls] = counts.get(cls, 0) + 1
        props = {"osm_id": osm_id, "cls": cls, "len": length_km, "g": -1, "named": 0, "lbl": ""}

        if title:
            name, en, bn = title[0], title[1], title[2]
            key = name or bn or en
            if key not in group_index:
                group_index[key] = len(groups)
                groups.append({"i": len(groups), "key": key, "en": [], "bn": [], "n": 0,
                               "km": 0.0, "cls": {}, "bb": [180.0, 90.0, -180.0, -90.0]})
            g = group_index[key]
            grp = groups[g]
            if en and en not in grp["en"]:
                grp["en"].append(en)
            if bn and bn not in grp["bn"]:
                grp["bn"].append(bn)
            grp["n"] += 1
            grp["km"] += length_km
            grp["cls"][cls] = grp["cls"].get(cls, 0) + 1
            for cx, cy in coords:
                bb = grp["bb"]
                bb[0], bb[1] = min(bb[0], cx), min(bb[1], cy)
                bb[2], bb[3] = max(bb[2], cx), max(bb[3], cy)
            latin = en or name
            props.update(g=g, named=1, name=name, en=en, bn=bn,
                         lbl=latin if _ASCII.match(latin) else "")
            named += 1

        features.append({"type": "Feature", "properties": props,
                         "geometry": {"type": "LineString", "coordinates": coords}})

    for grp in groups:
        grp["hay"] = " | ".join([grp["key"]] + grp["en"] + grp["bn"]).lower().strip()
        if grp["en"] and grp["en"][0] != grp["key"]:
            grp["sub"] = grp["en"][0]
        elif grp["bn"] and grp["bn"][0] != grp["key"]:
            grp["sub"] = grp["bn"][0]
        else:
            grp["sub"] = ""

    return {"features": features, "groups": groups, "counts": counts, "named": named}


def public_group(grp):
    """Group fields that are safe and useful to send to the browser."""
    return {k: grp[k] for k in ("i", "key", "sub", "en", "bn", "n", "km", "cls", "bb")}


def create_app():
    app = Flask(__name__)
    app.json.ensure_ascii = False  # keep Bangla readable in JSON responses

    store = load_waterways()
    geojson_bytes = json.dumps(
        {"type": "FeatureCollection", "features": store["features"]},
        ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    geojson_gz = gzip.compress(geojson_bytes, 6)
    countries_bytes = (DATA / "countries.geojson").read_bytes()

    app.config["STORE"] = store
    total = len(store["features"])

    # ---- pages (Jinja2) -------------------------------------------------
    @app.route("/")
    def index():
        layers = [
            {"key": k, "label": label, "colour": colour,
             "width": max(2, round(width * 2)), "count": store["counts"].get(k, 0)}
            for k, label, colour, width, _ in CLASSES if store["counts"].get(k)
        ]
        config = {"classes": [{"key": k, "label": label, "colour": colour,
                               "width": width, "minzoom": minz}
                              for k, label, colour, width, minz in CLASSES]}
        return render_template("index.html", layers=layers, total=total,
                               named=store["named"], config=config)

    @app.route("/about")
    def about():
        return render_template("about.html", total=total, named=store["named"],
                               layers=[(label, store["counts"].get(k, 0))
                                       for k, label, *_ in CLASSES])

    # ---- data API -------------------------------------------------------
    @app.route("/api/waterways.geojson")
    def waterways():
        headers = {"Cache-Control": "public, max-age=3600", "Vary": "Accept-Encoding"}
        if "gzip" in request.headers.get("Accept-Encoding", ""):
            headers["Content-Encoding"] = "gzip"
            return Response(geojson_gz, mimetype="application/geo+json", headers=headers)
        return Response(geojson_bytes, mimetype="application/geo+json", headers=headers)

    @app.route("/api/countries.geojson")
    def countries():
        return Response(countries_bytes, mimetype="application/geo+json",
                        headers={"Cache-Control": "public, max-age=86400"})

    @app.route("/api/search")
    def search():
        term = request.args.get("q", "").lower().strip()
        if not term:
            return jsonify([])
        starts, inside = [], []
        for grp in store["groups"]:
            pos = grp["hay"].find(term)
            if pos < 0:
                continue
            (starts if pos == 0 or grp["hay"][pos - 1] == " " else inside).append(grp)
        by_count = lambda g: -g["n"]
        ranked = (sorted(starts, key=by_count) + sorted(inside, key=by_count))[:8]
        return jsonify([public_group(g) for g in ranked])

    @app.route("/api/groups/<int:index>")
    def group(index):
        if not 0 <= index < len(store["groups"]):
            abort(404)
        return jsonify(public_group(store["groups"][index]))

    # ---- map font glyphs served locally (no external font server) -------
    @app.route("/glyphs/<fontstack>/<rng>.pbf")
    def glyphs(fontstack, rng):
        path = GLYPHS / fontstack / f"{rng}.pbf"
        if re.fullmatch(r"\d+-\d+", rng) and path.is_file() and path.resolve().is_relative_to(GLYPHS):
            data = path.read_bytes()
        else:
            data = b""  # an empty glyph range is valid: those characters simply aren't drawn
        return Response(data, mimetype="application/x-protobuf",
                        headers={"Cache-Control": "public, max-age=86400"})

    return app


app = create_app()

if __name__ == "__main__":
    app.run(debug=False, host="127.0.0.1", port=5000)
