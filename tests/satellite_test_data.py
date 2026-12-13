"""River pollution / shrinking / drying metrics, optimized for speed.

python river_metrics_fast.py            # fast mode (coarser pixels for large boxes)
python river_metrics_fast.py --exact    # original 20 m / 30 m resolution
python river_metrics_fast.py --refresh  # ignore cached results
"""

import argparse
import json
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta

ee = None

GEE_PROJECT_ID = "metal-dimension-389706"
HIGH_VOLUME_URL = "https://earthengine-highvolume.googleapis.com"

CACHE_FILE = "river_cache.json"
OUTPUT_FILE = "river_metrics.json"
MAX_WORKERS = 20            # lower this if you see "Too many requests" errors
FAST_PIXEL_BUDGET = 4e6     # pixels per river box in fast mode; lower = faster
MAX_CLOUD_PCT = 30

BASELINE = ("2019-11-01", "2020-02-28")
RECENT = ("2025-11-01", "2026-02-28")

# (id, name, [min_lon, min_lat, max_lon, max_lat])
RIVERS = [
    ("padma", "Padma (Ganges)", [88.60, 23.22, 90.65, 24.45]),
    ("brahmaputra_jamuna", "Brahmaputra-Jamuna", [89.55, 23.75, 89.95, 25.95]),
    ("meghna", "Meghna", [90.50, 22.25, 91.15, 24.15]),
    ("surma", "Surma", [91.15, 24.45, 92.35, 25.05]),
    ("kushiyara", "Kushiyara", [91.15, 24.50, 92.45, 24.92]),
    ("teesta", "Teesta", [88.90, 25.45, 89.70, 26.25]),
    ("karnaphuli", "Karnaphuli", [91.78, 22.22, 91.90, 22.38]),
    ("buriganga", "Buriganga", [90.33, 23.66, 90.44, 23.78]),
    ("turag", "Turag", [90.28, 23.78, 90.42, 23.95]),
    ("shitalakkhya", "Shitalakkhya", [90.48, 23.56, 90.62, 23.86]),
    ("dhaleshwari", "Dhaleshwari", [89.85, 23.52, 90.48, 23.95]),
    ("gorai_madhumati_baleshwar", "Gorai-Madhumati-Baleshwar", [89.10, 21.85, 90.00, 23.95]),
    ("rupsa_pasur", "Rupsa-Pasur", [89.45, 21.75, 89.68, 22.85]),
    ("atrai", "Atrai", [88.55, 24.30, 89.45, 25.95]),
    ("sangu", "Sangu", [91.85, 21.30, 92.60, 22.20]),
]


def scale_for(bbox, exact):
    """Pixel size in metres: 20 m for small boxes, coarser for large ones."""
    if exact:
        return 20
    min_lon, min_lat, max_lon, max_lat = bbox
    width = (max_lon - min_lon) * 111_320 * math.cos(math.radians((min_lat + max_lat) / 2))
    height = (max_lat - min_lat) * 110_570
    return max(20, math.ceil(math.sqrt(width * height / FAST_PIXEL_BUDGET) / 10) * 10)


def mask_s2_sr(image):
    """Drop cloud shadow, cloud, cirrus and snow pixels (SCL 3, 8, 9, 10, 11)."""
    valid = image.select("SCL").remap([3, 8, 9, 10, 11], [0, 0, 0, 0, 0], 1)
    return image.select(["B3", "B4", "B11"]).multiply(0.0001).updateMask(valid)


def period_query(aoi, date_range, scale):
    """NDTI and water area for one period, computed in a single request."""
    composite = (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(aoi)
        .filterDate(*date_range)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", MAX_CLOUD_PCT))
        .select(["B3", "B4", "B11", "SCL"])
        .map(mask_s2_sr)
        .median()
    )
    ndti = composite.normalizedDifference(["B4", "B3"]).rename("ndti")
    area = (
        composite.normalizedDifference(["B3", "B11"])
        .gt(0)
        .multiply(ee.Image.pixelArea())
        .rename("area")
    )
    return ndti.addBands(area).reduceRegion(
        reducer=ee.Reducer.mean().combine(ee.Reducer.sum(), sharedInputs=True),
        geometry=aoi,
        scale=scale,
        maxPixels=1e9,
        tileScale=4,
    )


def jrc_query(aoi, scale):
    """Mean JRC Global Surface Water seasonality (months)."""
    return (
        ee.Image("JRC/GSW1_4/GlobalSurfaceWater")
        .select("seasonality")
        .reduceRegion(
            reducer=ee.Reducer.mean(),
            geometry=aoi,
            scale=scale,
            maxPixels=1e9,
            tileScale=4,
        )
    )


def fetch(bbox, date_range, scale, attempts=3):
    """Run one server request. date_range=None means the JRC query."""
    for attempt in range(attempts):
        try:
            aoi = ee.Geometry.Rectangle(bbox)
            if date_range is None:
                return jrc_query(aoi, scale).getInfo()
            return period_query(aoi, date_range, scale).getInfo()
        except Exception:
            if attempt == attempts - 1:
                raise
            time.sleep(2 ** attempt)


def load_cache():
    try:
        with open(CACHE_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_json(path, data):
    """Write atomically so an interrupted run cannot corrupt the file."""
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, indent=2)
    os.replace(path + ".tmp", path)


def compute_periods(start_str, end_str):
    """Derive baseline and recent windows from Comparison Years start/end ISO dates."""
    if not start_str or not end_str:
        return BASELINE, RECENT
    start_dt = date.fromisoformat(start_str)
    end_dt = date.fromisoformat(end_str)
    if start_dt >= end_dt or (start_dt.year, start_dt.month) == (end_dt.year, end_dt.month):
        raise ValueError("Comparison Years must span different months with start before end.")
    total_days = (end_dt - start_dt).days
    window_days = min(119, max(1, total_days // 2))
    baseline = (start_dt.isoformat(), (start_dt + timedelta(days=window_days)).isoformat())
    recent = ((end_dt - timedelta(days=window_days)).isoformat(), end_dt.isoformat())
    return baseline, recent


def collect(exact, refresh, baseline=BASELINE, recent=RECENT):
    """Fetch every (river, period) pair in parallel, reusing cached answers."""
    global ee
    cache = {} if refresh else load_cache()
    data, pending = {}, {}

    for river_id, _, bbox in RIVERS:
        scale = scale_for(bbox, exact)
        jobs = {
            "baseline": (baseline, scale),
            "recent": (recent, scale),
            "jrc": (None, 30 if exact else max(30, scale)),
        }
        for kind, (date_range, job_scale) in jobs.items():
            key = json.dumps([kind, bbox, date_range, job_scale, MAX_CLOUD_PCT])
            if key in cache:
                data[river_id, kind] = cache[key]
            else:
                pending[river_id, kind] = (key, bbox, date_range, job_scale)

    if not pending:
        return data

    if ee is None:
        try:
            import ee as _ee
            ee = _ee
        except ImportError as exc:
            raise RuntimeError(
                "Google Earth Engine SDK ('earthengine-api') is not installed in this environment."
            ) from exc

    ee.Initialize(project=GEE_PROJECT_ID, opt_url=HIGH_VOLUME_URL)
    print(f"Requesting {len(pending)} results from Earth Engine...")

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        futures = {
            pool.submit(fetch, bbox, date_range, scale): (job, key)
            for job, (key, bbox, date_range, scale) in pending.items()
        }
        for done, future in enumerate(as_completed(futures), 1):
            job, key = futures[future]
            try:
                data[job] = cache[key] = future.result()
                save_json(CACHE_FILE, cache)
                print(f"  [{done}/{len(pending)}] {job[0]} {job[1]}")
            except Exception as exc:
                print(f"  [{done}/{len(pending)}] FAILED {job[0]} {job[1]}: {exc}")

    return data


def rounded(value, digits, divisor=1):
    return None if value is None else round(value / divisor, digits)


def pct_change(old, new):
    if old in (None, 0) or new is None:
        return None
    return round((new - old) / abs(old) * 100, 2)


def build_results(data, exact):
    results = []
    for river_id, name, bbox in RIVERS:
        base = data.get((river_id, "baseline"), {})
        recent = data.get((river_id, "recent"), {})
        jrc = data.get((river_id, "jrc"), {})

        base_ndti = rounded(base.get("ndti_mean"), 4)
        recent_ndti = rounded(recent.get("ndti_mean"), 4)
        base_area = rounded(base.get("area_sum"), 3, 1e6)
        recent_area = rounded(recent.get("area_sum"), 3, 1e6)

        results.append({
            "id": river_id,
            "name": name,
            "scale_m": scale_for(bbox, exact),
            "1_pollution": {
                "baseline_ndti": base_ndti,
                "recent_ndti": recent_ndti,
                "ndti_change_pct": pct_change(base_ndti, recent_ndti),
            },
            "2_shrinking": {
                "baseline_area_km2": base_area,
                "recent_area_km2": recent_area,
                "water_area_change_pct": pct_change(base_area, recent_area),
            },
            "3_drying": {"mean_seasonal_months": rounded(jrc.get("seasonality"), 2)},
        })
    return results


def print_results(results):
    for r in results:
        p, s, d = r["1_pollution"], r["2_shrinking"], r["3_drying"]
        print("=" * 56)
        print(f"River: {r['name']} ({r['id']}), {r['scale_m']} m pixels")
        print(f"1. Pollution (NDTI): {p['baseline_ndti']} -> {p['recent_ndti']} "
              f"({p['ndti_change_pct']}% change)")
        print(f"2. Shrinking (area): {s['baseline_area_km2']} -> {s['recent_area_km2']} km² "
              f"({s['water_area_change_pct']}% change)")
        print(f"3. Drying (JRC):     {d['mean_seasonal_months']} months/yr")
    print("=" * 56)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exact", action="store_true", help="use 20 m / 30 m pixels")
    parser.add_argument("--refresh", action="store_true", help="ignore the cache")
    parser.add_argument("--start", help="comparison start date (YYYY-MM-DD)")
    parser.add_argument("--end", help="comparison end date (YYYY-MM-DD)")
    args = parser.parse_args()

    try:
        baseline, recent = compute_periods(args.start, args.end)
        start = time.perf_counter()
        results = build_results(collect(args.exact, args.refresh, baseline, recent), args.exact)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)

    print_results(results)
    payload = {
        "comparison_start": args.start or baseline[0],
        "comparison_end": args.end or recent[1],
        "baseline_period": list(baseline),
        "recent_period": list(recent),
        "rivers": results,
    }
    save_json(OUTPUT_FILE, payload)
    print(f"Saved {OUTPUT_FILE} in {time.perf_counter() - start:.1f} s")


if __name__ == "__main__":
    main()