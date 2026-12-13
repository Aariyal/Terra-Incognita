"""Run with:  python -m unittest discover tests"""
import gzip
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import app as dying_rivers  # noqa: E402


class AppTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = dying_rivers.app.test_client()
        cls.store = dying_rivers.app.config["STORE"]

    def test_pages(self):
        for url in ("/", "/about"):
            self.assertEqual(self.client.get(url).status_code, 200)

    def test_all_river_features_are_served(self):
        r = self.client.get("/api/waterways.geojson", headers={"Accept-Encoding": "gzip"})
        data = json.loads(gzip.decompress(r.data))
        self.assertEqual(len(data["features"]), 6790)
        self.assertTrue(all(f["properties"]["cls"] == "river" for f in data["features"]))

    def test_data_comes_from_the_downloaded_geojson(self):
        import zipfile
        with zipfile.ZipFile(dying_rivers.DATA / "bangladesh-waterways-geojson.zip") as zf:
            src = json.load(zf.open(next(n for n in zf.namelist() if n.endswith(".geojson"))))
        rivers = [f for f in src["features"] if f["properties"]["waterway_class"] == "river"]
        self.assertEqual(len(rivers), len(self.store["features"]))
        self.assertEqual(sum(1 for f in rivers if f["properties"]["name"] or f["properties"]["name_en"]
                             or f["properties"]["name_bn"]), self.store["named"])

    def test_etag_gives_304(self):
        first = self.client.get("/api/waterways.geojson")
        again = self.client.get("/api/waterways.geojson", headers={"If-None-Match": first.headers["ETag"]})
        self.assertEqual(again.status_code, 304)

    def test_search_english_bangla_and_case(self):
        for term in ("turag", "TURAG", "তুরাগ"):
            rows = self.client.get("/api/search", query_string={"q": term}).get_json()
            self.assertTrue(rows, term)
        self.assertEqual(self.client.get("/api/search?q=").get_json(), [])

    def test_names_differing_only_by_case_are_one_group(self):
        keys = [g["key"].casefold() for g in self.store["groups"]]
        self.assertEqual(len(keys), len(set(keys)))

    def test_groups_route(self):
        self.assertEqual(self.client.get("/api/groups/0").status_code, 200)
        self.assertEqual(self.client.get("/api/groups/999999").status_code, 404)

    def test_countries_include_neighbours(self):
        names = {f["properties"]["name"] for f in
                 json.loads(self.client.get("/api/countries.geojson").data)["features"]}
        self.assertTrue({"Bangladesh", "India", "Myanmar"} <= names)

    def test_glyph_path_traversal_is_not_served(self):
        r = self.client.get("/glyphs/..%2F..%2Fapp/0-255.pbf")
        self.assertIn(r.status_code, (200, 404))
        self.assertNotIn(b"Flask", r.data)


if __name__ == "__main__":
    unittest.main()
