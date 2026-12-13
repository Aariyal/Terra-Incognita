"""Dying Rivers Map: a small Flask application (Python 3 + Flask + Jinja2).

The backend loads the OpenStreetMap waterway dataset once at start-up, builds
GeoJSON and name groups from it, and exposes them through a few JSON routes.
Pages are rendered with Jinja2 templates; the browser only needs JavaScript
for the interactive MapLibre map.
"""
import gzip
import hashlib
import io
import json
import re
import unicodedata
import zipfile
from pathlib import Path

from flask import Flask, Response, abort, jsonify, render_template, request

BASE = Path(__file__).resolve().parent
DATA = BASE / "data"
GLYPHS = BASE / "glyphs"

# ---- what the map shows ----------------------------------------------------
# Waterway classes present in the source data that are drawn as "rivers".
# Add "tidal_channel" (or "canal", ...) here to draw more of the dataset.
KEEP_CLASSES = {"river"}
# Set True to hide river lines that have no name in OpenStreetMap.
NAMED_ONLY = False
# Geometry simplification in degrees (0.00005 is about 5 m). 0 draws the download as it is
# (rounded to about 1 m); a value above 0 needs `pip install shapely` and gives a lighter page.
SIMPLIFY_DEG = 0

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

_ASCII = re.compile(r"^[\x00-\x7f]*$")
_INVISIBLE = re.compile("[\u200b-\u200d\u2060\ufeff]")
STRETCH_GAP = 0.02   # degrees (about 2 km): line ends closer than this count as connected


def clean(text):
    """Unicode-normalise a name and tidy whitespace (fixes duplicate-looking Bangla names)."""
    text = unicodedata.normalize("NFC", _INVISIBLE.sub("", text or ""))
    return " ".join(text.split())


def fold(text):
    return clean(text).casefold()


class _Union:
    def __init__(self, n):
        self.p = list(range(n))

    def find(self, a):
        while self.p[a] != a:
            self.p[a] = self.p[self.p[a]]
            a = self.p[a]
        return a

    def join(self, a, b):
        a, b = self.find(a), self.find(b)
        if a != b:
            self.p[b] = a


def count_stretches(lines):
    """Number of separate stretches in a group: lines whose ends touch (within STRETCH_GAP) are one stretch."""
    u, cells = _Union(len(lines)), {}
    for i, cs in enumerate(lines):
        for x, y in (cs[0], cs[-1]):
            cx, cy = int(x // STRETCH_GAP), int(y // STRETCH_GAP)
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for j, (px, py) in cells.get((cx + dx, cy + dy), ()):
                        if j != i and abs(px - x) <= STRETCH_GAP and abs(py - y) <= STRETCH_GAP:
                            u.join(i, j)
            cells.setdefault((cx, cy), []).append((i, (x, y)))
    return len({u.find(i) for i in range(len(lines))})


def read_source():
    """Return the parsed waterway GeoJSON from the downloaded dataset in data/.

    Accepts either the extracted `data/bangladesh-waterways.geojson` or the
    downloaded `data/bangladesh-waterways-geojson.zip` as it came (read in place).
    """
    plain = DATA / "bangladesh-waterways.geojson"
    if plain.is_file():
        return json.loads(plain.read_text(encoding="utf-8"))
    archive = DATA / "bangladesh-waterways-geojson.zip"
    if archive.is_file():
        with zipfile.ZipFile(archive) as zf:
            member = next((n for n in zf.namelist() if n.lower().endswith((".geojson", ".json"))), None)
            if member:
                with zf.open(member) as fh:
                    return json.load(io.TextIOWrapper(fh, encoding="utf-8"))
    raise FileNotFoundError("Put the waterways download in data/ as bangladesh-waterways-geojson.zip "
                            "(or the extracted bangladesh-waterways.geojson).")


def prepare_line(coords):
    """Round to 5 decimals (about 1 m), drop repeated points, optionally simplify."""
    pts = []
    for c in coords:
        q = [round(c[0], 5), round(c[1], 5)]
        if not pts or q != pts[-1]:
            pts.append(q)
    if SIMPLIFY_DEG and len(pts) > 2:
        from shapely.geometry import LineString   # only needed when SIMPLIFY_DEG is set
        pts = [[round(x, 5), round(y, 5)] for x, y in
               LineString(pts).simplify(SIMPLIFY_DEG, preserve_topology=False).coords]
    return pts if len(pts) >= 2 else None


def load_waterways():
    """Read the waterway download and build GeoJSON features and name groups.

    Each GeoJSON feature is one OSM way with `waterway_class`, `name`, `name_en`,
    `name_bn` and `length_km`. Features that share any name (Bangla, English or
    OSM `name`, compared after Unicode/case folding) are grouped as one named
    river, so "Atrai River" and "Atrai river" are not split. Grouping is by name only.
    """
    source = read_source()

    rows = []   # (osm_id, cls, (name, en, bn) or None, length_km, coords)
    for f in source["features"]:
        p, geom = f.get("properties") or {}, f.get("geometry") or {}
        cls = p.get("waterway_class") or "other"
        if cls not in KEEP_CLASSES:
            continue
        title = (clean(p.get("name")), clean(p.get("name_en")), clean(p.get("name_bn")))
        title = title if any(title) else None
        if NAMED_ONLY and not title:
            continue
        parts = geom.get("coordinates") if geom.get("type") == "MultiLineString" else [geom.get("coordinates")]
        for part in parts:
            coords = prepare_line(part or [])
            if coords:
                rows.append((p.get("osm_id"), cls, title, round(float(p.get("length_km") or 0), 2), coords))
    del source

    # group named features: any shared folded name joins them
    union, seen = _Union(len(rows)), {}
    for i, (_, _, title, _, _) in enumerate(rows):
        for tok in {fold(s) for s in title or () if s}:
            if tok in seen:
                union.join(i, seen[tok])
            else:
                seen[tok] = i

    members = {}
    for i, row in enumerate(rows):
        if row[2]:
            members.setdefault(union.find(i), []).append(i)

    def commonest(values):
        counts = {}
        for v in values:
            if v:
                counts[v] = counts.get(v, 0) + 1
        return max(counts, key=lambda v: (counts[v], len(v))) if counts else ""

    groups, group_of = [], {}
    for idx in sorted(members, key=lambda r: members[r][0]):
        ids = members[idx]
        names = [rows[i][2] for i in ids]
        key = commonest(t[0] for t in names) or commonest(t[2] for t in names) or commonest(t[1] for t in names)
        ens = sorted({t[1] for t in names if t[1]}, key=lambda v: -sum(t[1] == v for t in names))
        bns = sorted({t[2] for t in names if t[2]}, key=lambda v: -sum(t[2] == v for t in names))
        bb = [180.0, 90.0, -180.0, -90.0]
        cls_count, km = {}, 0.0
        for i in ids:
            km += rows[i][3]
            cls_count[rows[i][1]] = cls_count.get(rows[i][1], 0) + 1
            for cx, cy in rows[i][4]:
                bb[0], bb[1], bb[2], bb[3] = min(bb[0], cx), min(bb[1], cy), max(bb[2], cx), max(bb[3], cy)
        sub = ens[0] if ens and ens[0] != key else (bns[0] if bns and bns[0] != key else "")
        g = len(groups)
        groups.append({"i": g, "key": key, "sub": sub, "en": ens, "bn": bns, "n": len(ids), "km": round(km, 2),
                       "cls": cls_count, "bb": bb, "parts": count_stretches([rows[i][4] for i in ids]),
                       "hay": " | ".join([key] + ens + bns).casefold()})
        for i in ids:
            group_of[i] = g

    features, counts, named = [], {}, 0
    for i, (osm_id, cls, title, length_km, coords) in enumerate(rows):
        counts[cls] = counts.get(cls, 0) + 1
        props = {"osm_id": osm_id, "cls": cls, "len": length_km}
        if title:
            name, en, bn = title
            props["g"], props["named"] = group_of[i], 1
            for k, v in (("name", name), ("en", en), ("bn", bn)):
                if v:
                    props[k] = v
            latin = en or name
            if latin and _ASCII.match(latin):
                props["lbl"] = latin
            named += 1
        features.append({"type": "Feature", "properties": props,
                         "geometry": {"type": "LineString", "coordinates": coords}})

    return {"features": features, "groups": groups, "counts": counts, "named": named}


def public_group(grp):
    """Group fields that are safe and useful to send to the browser."""
    return {k: grp[k] for k in ("i", "key", "sub", "en", "bn", "n", "km", "cls", "bb", "parts")}


def _etag_response(body, mimetype, etag, gz=None, cache="no-cache"):
    """Serve `body` (or its gzip `gz`) with an ETag, answering If-None-Match with 304."""
    headers = {"ETag": f'"{etag}"', "Cache-Control": cache, "Vary": "Accept-Encoding"}
    if request.headers.get("If-None-Match") == headers["ETag"]:
        return Response(status=304, headers=headers)
    if gz is not None and "gzip" in request.headers.get("Accept-Encoding", ""):
        headers["Content-Encoding"] = "gzip"
        return Response(gz, mimetype=mimetype, headers=headers)
    return Response(body, mimetype=mimetype, headers=headers)


def create_app():
    app = Flask(__name__)
    app.json.ensure_ascii = False  # keep Bangla readable in JSON responses
    app.template_filter("comma")(lambda n: f"{n:,}")

    store = load_waterways()
    geojson_bytes = json.dumps({"type": "FeatureCollection", "features": store["features"]},
                               ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    geojson_gz = gzip.compress(geojson_bytes, 9)
    version = hashlib.md5(geojson_bytes).hexdigest()[:12]
    countries_bytes = (DATA / "countries.geojson").read_bytes()
    countries_tag = hashlib.md5(countries_bytes).hexdigest()[:12]

    app.config["STORE"] = store
    total = len(store["features"])

    # ---- pages (Jinja2) -------------------------------------------------
    def layer_rows():
        return [(k, label, colour, width) for k, label, colour, width, _ in CLASSES if store["counts"].get(k)]

    @app.route("/")
    def index():
        layers = [{"key": k, "label": label, "colour": colour, "width": max(2, round(width * 2)),
                   "count": store["counts"][k]} for k, label, colour, width in layer_rows()]
        config = {"version": version,
                  "classes": [{"key": k, "label": label, "colour": colour, "width": width, "minzoom": minz}
                              for k, label, colour, width, minz in CLASSES]}
        return render_template("index.html", layers=layers, total=total, named=store["named"], config=config)

    @app.route("/about")
    def about():
        return render_template("about.html", total=total, named=store["named"], groups=len(store["groups"]),
                               layers=[(label, store["counts"].get(k, 0)) for k, label, *_ in CLASSES])

    # ---- data API -------------------------------------------------------
    @app.route("/api/waterways.geojson")
    def waterways():
        # The page asks for ?v=<content hash>, so a matching version can be cached for a year.
        cache = "public, max-age=31536000, immutable" if request.args.get("v") == version else "no-cache"
        return _etag_response(geojson_bytes, "application/geo+json", version, geojson_gz, cache)

    @app.route("/api/countries.geojson")
    def countries():
        return _etag_response(countries_bytes, "application/geo+json", countries_tag, cache="public, max-age=86400")

    @app.route("/api/search")
    def search():
        term = fold(request.args.get("q", ""))[:80]
        if not term:
            return jsonify([])
        starts, inside = [], []
        for grp in store["groups"]:
            pos = grp["hay"].find(term)
            if pos < 0:
                continue
            (starts if pos == 0 or grp["hay"][pos - 1] in " |" else inside).append(grp)
        by_count = lambda g: (-g["n"], g["key"])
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

    @app.after_request
    def security_headers(resp):
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("Referrer-Policy", "same-origin")
        return resp

    return app


app = create_app()

if __name__ == "__main__":
    app.run(debug=False, host="127.0.0.1", port=5000)
