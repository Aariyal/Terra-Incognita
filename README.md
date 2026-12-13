# Terra-Incognita
An open-source platform mapping Bangladesh’s rivers through unified, source-linked environmental data to support research, conservation and evidence-based action.

## Run it

```
pip install -r requirements.txt
python app.py            # http://127.0.0.1:5000
python -m unittest discover tests
```

## Data

- `data/bangladesh-waterways-geojson.zip`: the OpenStreetMap waterway download (43,370 line features with `waterway_class`, `name`, `name_en`, `name_bn`, `length_km`). The app reads it in place at start-up; an extracted `data/bangladesh-waterways.geojson` also works. Drop in a newer download with the same field names to update the map.
- Scope is set at the top of `app.py`: `KEEP_CLASSES` (default: `river`, 6,790 features, 861 named), `NAMED_ONLY`, and `SIMPLIFY_DEG` (0 = draw the download as it is, rounded to about 1 m).
- `data/countries.geojson`: Natural Earth 1:10m countries (Bangladesh, India, Myanmar, Nepal, Bhutan, China), clipped and simplified. Public domain.
- `scripts/list_rivers.py` writes the river list as CSV (`rivers.csv` is its output).

Each feature is one OSM line (way), not a complete river. Features are grouped into named rivers by name only. Waterways © OpenStreetMap contributors (ODbL).
