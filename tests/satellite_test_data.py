"""River pollution / shrinking / drying metrics at uniform 30 m scale.

python tests/satellite_test_data.py            # uniform 30 m mode across all 15 rivers
python tests/satellite_test_data.py --exact    # 20 m resolution across all 15 rivers
python tests/satellite_test_data.py --refresh  # ignore cached results
"""

import argparse
import json
import os
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta

ee = None

GEE_PROJECT_ID = "metal-dimension-389706"
HIGH_VOLUME_URL = "https://earthengine-highvolume.googleapis.com"

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_FILE = os.path.join(BASE_DIR, "data", "bangladesh-waterways.geojson")
CACHE_FILE = os.path.join(BASE_DIR, "river_cache.json")
OUTPUT_FILE = os.path.join(BASE_DIR, "river_metrics.json")
MAX_WORKERS = 15
STANDARD_SCALE_M = 30
EXACT_SCALE_M = 20
MAX_CLOUD_PCT = 30
MAX_PIXELS = 1e10
CACHE_VERSION = "v3-uniform30m-channel-jrc"
NEAR_ZERO_NDTI_THRESHOLD = 0.1
FLOODPLAIN_AREA_JUMP_PCT = 35

BASELINE = ("2023-01-01", "2023-02-28")
RECENT = ("2026-01-01", "2026-02-28")

# (id, name, fallback_bbox, channel_buffer_m)
RIVERS = [
    ("padma", "Padma (Ganges)", [88.60, 23.22, 90.65, 24.45], 3500),
    ("brahmaputra_jamuna", "Brahmaputra-Jamuna", [89.55, 23.75, 89.95, 25.95], 3000),
    ("meghna", "Meghna", [90.50, 22.25, 91.15, 24.15], 3500),
    ("surma", "Surma", [91.15, 24.45, 92.35, 25.05], 1000),
    ("kushiyara", "Kushiyara", [91.15, 24.50, 92.45, 24.92], 1000),
    ("teesta", "Teesta", [88.90, 25.45, 89.70, 26.25], 1200),
    ("karnaphuli", "Karnaphuli", [91.78, 22.22, 91.90, 22.38], 1000),
    ("buriganga", "Buriganga", [90.33, 23.66, 90.44, 23.78], 600),
    ("turag", "Turag", [90.28, 23.78, 90.42, 23.95], 600),
    ("shitalakkhya", "Shitalakkhya", [90.48, 23.56, 90.62, 23.86], 900),
    ("dhaleshwari", "Dhaleshwari", [89.85, 23.52, 90.48, 23.95], 1000),
    ("gorai_madhumati_baleshwar", "Gorai-Madhumati-Baleshwar", [89.10, 21.85, 90.00, 23.95], 1500),
    ("rupsa_pasur", "Rupsa-Pasur", [89.45, 21.75, 89.68, 22.85], 1500),
    ("atrai", "Atrai", [88.55, 24.30, 89.45, 25.95], 1000),
    ("sangu", "Sangu", [91.85, 21.30, 92.60, 22.20], 1000),
]


def river_id_for_names(names):
    joined = unicodedata.normalize("NFC", " | ".join(n for n in names if n)).lower()
    if not joined:
        return ""
    if "buriganga" in joined or "বুড়িগঙ্গা" in joined or "বুড়িগঙ্গা" in joined:
        return "buriganga"
    if "turag" in joined or "তুরাগ" in joined:
        return "turag"
    if "shitalakkhya" in joined or "শীতলক্ষ্যা" in joined:
        return "shitalakkhya"
    if "dhaleswari" in joined or "dhaleshwari" in joined or "ধলেশ্বরী" in joined:
        return "dhaleshwari"
    if "karnaphuli" in joined or "karnafuli" in joined or "কর্ণফুলী" in joined:
        return "karnaphuli"
    if "kushiyara" in joined or "কুশিয়ারা" in joined or "কুশিয়ারা" in joined:
        return "kushiyara"
    if "surma" in joined or "সুরমা" in joined:
        return "surma"
    if "teesta" in joined or "তিস্তা" in joined:
        return "teesta"
    if "meghna" in joined or "মেঘনা" in joined:
        return "meghna"
    if "brahmaputra" in joined or "jamuna" in joined or "ব্রহ্মপুত্র" in joined or "যমুনা" in joined:
        return "brahmaputra_jamuna"
    if any(k in joined for k in ("gorai", "madhumoti", "madhumati", "boleshwary", "baleshwar", "গড়াই", "গড়াই", "মধুমতি", "বলেশ্বরী")):
        return "gorai_madhumati_baleshwar"
    if any(k in joined for k in ("rupsha", "rupsa", "poshur", "pasur", "রূপসা", "পশুর")):
        return "rupsa_pasur"
    if "atrai" in joined or "আত্রাই" in joined or "আত্রেই" in joined:
        return "atrai"
    if "sangu" in joined or "সাঙ্গু" in joined:
        return "sangu"
    if any(k in joined for k in ("padma", "ganga", "ganges", "পদ্মা", "গঙ্গা")):
        return "padma"
    return ""


def _downsample_line(coords, max_pts):
    if len(coords) <= max_pts:
        return [[round(c[0], 4), round(c[1], 4)] for c in coords]
    out = []
    last = len(coords) - 1
    for i in range(max_pts):
        idx = round(i * last / (max_pts - 1))
        pt = [round(coords[idx][0], 4), round(coords[idx][1], 4)]
        if not out or pt != out[-1]:
            out.append(pt)
    return out


def load_river_shapes():
    by_id = {rid: [] for rid, _, _, _ in RIVERS}
    if os.path.exists(DATA_FILE):
        with open(DATA_FILE) as f:
            geo = json.load(f)
        for feat in geo.get("features", []):
            p = feat.get("properties") or {}
            rid = river_id_for_names([p.get("name"), p.get("name_en"), p.get("name_bn")])
            if rid not in by_id:
                continue
            g = feat.get("geometry") or {}
            parts = g["coordinates"] if g.get("type") == "MultiLineString" else [g.get("coordinates")]
            for line in parts:
                if line and len(line) >= 2:
                    by_id[rid].append(line)

    shapes = {}
    for rid, _, fallback_bbox, buffer_m in RIVERS:
        raw_lines = by_id[rid]
        if raw_lines:
            max_per_line = max(4, min(20, 260 // len(raw_lines)))
            lines = [ln for ln in (_downsample_line(l, max_per_line) for l in raw_lines) if len(ln) >= 2]
            lons = [pt[0] for ln in lines for pt in ln]
            lats = [pt[1] for ln in lines for pt in ln]
            pad_lon = (buffer_m / 111_320) * 1.1
            pad_lat = (buffer_m / 110_570) * 1.1
            shapes[rid] = {
                "lines": lines,
                "buffer_m": buffer_m,
                "bbox": [
                    round(min(lons) - pad_lon, 4),
                    round(min(lats) - pad_lat, 4),
                    round(max(lons) + pad_lon, 4),
                    round(max(lats) + pad_lat, 4),
                ],
            }
        else:
            shapes[rid] = {
                "lines": None,
                "buffer_m": buffer_m,
                "bbox": [round(x, 4) for x in fallback_bbox],
            }
    return shapes


def scale_for(exact):
    """Uniform pixel scale across all 15 rivers (30 m standard, 20 m exact)."""
    return EXACT_SCALE_M if exact else STANDARD_SCALE_M


def build_aoi(shape):
    if shape["lines"]:
        return ee.Geometry.MultiLineString(shape["lines"]).buffer(shape["buffer_m"], 100)
    return ee.Geometry.Rectangle(shape["bbox"])


def mask_s2_sr(image):
    """Drop cloud shadow, cloud, cirrus and snow pixels (SCL 3, 8, 9, 10, 11)."""
    valid = image.select("SCL").remap([3, 8, 9, 10, 11], [0, 0, 0, 0, 0], 1)
    return image.select(["B3", "B4", "B11"]).multiply(0.0001).updateMask(valid)


def _reduce_period_stats(col, aoi, scale, tile_scale):
    composite = col.select(["B3", "B4", "B11", "SCL"]).map(mask_s2_sr).median()
    water_mask = composite.normalizedDifference(["B3", "B11"]).gt(0)
    ndti = composite.normalizedDifference(["B4", "B3"]).updateMask(water_mask).rename("ndti")
    area = water_mask.multiply(ee.Image.pixelArea()).rename("area")
    return ndti.addBands(area).reduceRegion(
        reducer=ee.Reducer.mean().combine(ee.Reducer.sum(), sharedInputs=True),
        geometry=aoi,
        scale=scale,
        maxPixels=MAX_PIXELS,
        bestEffort=False,
        tileScale=tile_scale,
    )


def river_combined_query(shape, baseline_range, recent_range, scale):
    """Single atomic server request per river with empty-collection guards."""
    aoi = build_aoi(shape)
    tile_scale = 8 if shape["buffer_m"] >= 2500 else 4

    b_end_excl = (date.fromisoformat(baseline_range[1]) + timedelta(days=1)).isoformat()
    r_end_excl = (date.fromisoformat(recent_range[1]) + timedelta(days=1)).isoformat()

    col_b = (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(aoi)
        .filterDate(baseline_range[0], b_end_excl)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", MAX_CLOUD_PCT))
    )
    col_r = (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(aoi)
        .filterDate(recent_range[0], r_end_excl)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", MAX_CLOUD_PCT))
    )

    count_b = col_b.size()
    count_r = col_r.size()
    comp_b = col_b.select(["B3", "B4", "B11", "SCL"]).map(mask_s2_sr).median()
    comp_r = col_r.select(["B3", "B4", "B11", "SCL"]).map(mask_s2_sr).median()

    b_stats = ee.Algorithms.If(
        count_b.gt(0),
        _reduce_period_stats(col_b, aoi, scale, tile_scale),
        ee.Dictionary({"ndti_mean": None, "area_sum": None}),
    )
    r_stats = ee.Algorithms.If(
        count_r.gt(0),
        _reduce_period_stats(col_r, aoi, scale, tile_scale),
        ee.Dictionary({"ndti_mean": None, "area_sum": None}),
    )

    s = ee.Image("JRC/GSW1_4/GlobalSurfaceWater").select("seasonality")
    active_mask = ee.Image(
        ee.Algorithms.If(
            count_b.gt(0).And(count_r.gt(0)),
            comp_b.normalizedDifference(["B3", "B11"]).gt(0).Or(comp_r.normalizedDifference(["B3", "B11"]).gt(0)),
            ee.Algorithms.If(
                count_b.gt(0),
                comp_b.normalizedDifference(["B3", "B11"]).gt(0),
                ee.Algorithms.If(count_r.gt(0), comp_r.normalizedDifference(["B3", "B11"]).gt(0), s.gt(0)),
            ),
        )
    )

    jrc_img = ee.Image.cat([
        s.updateMask(active_mask.And(s.gt(0))).rename("jrc_channel"),
        s.updateMask(s.gt(0)).rename("jrc_corridor_water"),
        s.unmask(0).rename("jrc_corridor_all"),
    ])
    jrc_stats = jrc_img.reduceRegion(
        reducer=ee.Reducer.mean(),
        geometry=aoi,
        scale=scale,
        maxPixels=MAX_PIXELS,
        bestEffort=False,
        tileScale=tile_scale,
    )

    return ee.Dictionary({
        "baseline_scenes": count_b,
        "recent_scenes": count_r,
        "baseline": b_stats,
        "recent": r_stats,
        "jrc": jrc_stats,
    })


def fetch(shape, baseline_range, recent_range, scale, attempts=3):
    for attempt in range(attempts):
        try:
            return river_combined_query(shape, baseline_range, recent_range, scale).getInfo()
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


def parse_strict_date(raw):
    text = str(raw or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return date.fromisoformat(text)
    m = re.fullmatch(r"(\d{2})/(\d{2})/(\d{4})", text)
    if m:
        return date(int(m.group(3)), int(m.group(2)), int(m.group(1)))
    raise ValueError(f"Invalid date '{text}'. Expected YYYY-MM-DD or DD/MM/YYYY.")


def _is_dry_month(month):
    return month in (11, 12, 1, 2)


def _feb_end(year):
    leap = (year % 4 == 0 and year % 100 != 0) or (year % 400 == 0)
    return date(year, 2, 29 if leap else 28)


def _dry_season_bounds(dt):
    if dt.month in (11, 12):
        return date(dt.year, 11, 1), _feb_end(dt.year + 1)
    if dt.month in (1, 2):
        return date(dt.year - 1, 11, 1), _feb_end(dt.year)
    return None


def compute_periods(start_str, end_str):
    """Derive phase-matched dry-season windows plus season warning metadata."""
    if not start_str or not end_str:
        return BASELINE, RECENT, True, False, None
    start_dt = parse_strict_date(start_str)
    end_dt = parse_strict_date(end_str)
    if start_dt >= end_dt or (start_dt.year, start_dt.month) == (end_dt.year, end_dt.month):
        raise ValueError("Comparison Years must span different months with start before end.")

    if _is_dry_month(start_dt.month) and _is_dry_month(end_dt.month):
        s_lo, s_hi = _dry_season_bounds(start_dt)
        e_lo, e_hi = _dry_season_bounds(end_dt)
        if s_lo == e_lo:
            total_days = (end_dt - start_dt).days
            mid = max(1, total_days // 2)
            base = (start_dt.isoformat(), (start_dt + timedelta(days=mid)).isoformat())
            rec = ((start_dt + timedelta(days=min(total_days - 1, mid + 1))).isoformat(), end_dt.isoformat())
            crosses = start_dt.month in (11, 12) and end_dt.month in (1, 2)
            msg = (
                "Comparison splits a single dry season (Nov–Dec post-monsoon recession vs Jan–Feb peak dry flow), "
                "which can reflect seasonal drawdown."
                if crosses
                else None
            )
            return base, rec, (not crosses), crosses, msg

        b_start, b_end = max(start_dt, s_lo), min(end_dt, s_hi)
        if (b_end - b_start).days < 14:
            b_start = max(s_lo, b_end - timedelta(days=29))

        start_peak = start_dt.month in (1, 2)
        start_post = start_dt.month in (11, 12)
        end_peak = end_dt.month in (1, 2)
        end_post = end_dt.month in (11, 12)

        if start_peak and end_peak:
            r_start, r_end = date(end_dt.year, 1, 1), end_dt
            if (r_end - r_start).days < 14:
                r_start = max(date(end_dt.year - 1, 11, 1), r_end - timedelta(days=29))
            return (b_start.isoformat(), b_end.isoformat()), (r_start.isoformat(), r_end.isoformat()), True, False, None

        if start_post and end_post:
            b_end = min(end_dt, date(start_dt.year, 12, 31))
            r_start, r_end = date(end_dt.year, 11, 1), end_dt
            if (r_end - r_start).days < 14:
                r_end = min(_feb_end(end_dt.year + 1), r_start + timedelta(days=29))
            return (b_start.isoformat(), b_end.isoformat()), (r_start.isoformat(), r_end.isoformat()), True, False, None

        if start_peak and end_post:
            cand_start = date(end_dt.year, 1, 1)
            cand_end = _feb_end(end_dt.year)
            if cand_start > b_end and cand_end <= end_dt:
                return (b_start.isoformat(), b_end.isoformat()), (cand_start.isoformat(), cand_end.isoformat()), True, False, None

        if start_post and end_peak:
            cand_start = date(end_dt.year - 1, 11, 1)
            cand_end = date(end_dt.year - 1, 12, 31)
            if cand_start > b_end and cand_end <= end_dt:
                return (b_start.isoformat(), b_end.isoformat()), (cand_start.isoformat(), cand_end.isoformat()), True, False, None

        r_start, r_end = max(start_dt, e_lo), min(end_dt, e_hi)
        if (r_end - r_start).days < 14:
            r_end = min(e_hi, r_start + timedelta(days=29))
        msg = (
            "Baseline and recent windows fall in different dry-season phases "
            "(Nov–Dec post-monsoon recession vs Jan–Feb peak dry flow)."
        )
        return (b_start.isoformat(), b_end.isoformat()), (r_start.isoformat(), r_end.isoformat()), False, True, msg

    total_days = (end_dt - start_dt).days
    window_days = min(44, max(1, total_days // 2))
    baseline = (start_dt.isoformat(), (start_dt + timedelta(days=window_days)).isoformat())
    recent = ((end_dt - timedelta(days=window_days)).isoformat(), end_dt.isoformat())
    msg = (
        "Selected dates fall outside the dry season (Nov–Feb). "
        "Comparing dry-season and monsoon months can inflate water area and shift turbidity."
    )
    return baseline, recent, False, True, msg


def collect(exact, refresh, shapes, baseline=BASELINE, recent=RECENT):
    """Fetch every river in parallel at uniform scale, reusing cached answers."""
    global ee
    scale = scale_for(exact)
    cache = {} if refresh else load_cache()
    data, pending = {}, {}

    for river_id, _, _, _ in RIVERS:
        shape = shapes[river_id]
        key = json.dumps([CACHE_VERSION, river_id, shape["buffer_m"], list(baseline), list(recent), scale, MAX_CLOUD_PCT])
        if key in cache:
            data[river_id] = cache[key]
        else:
            pending[river_id] = (key, shape)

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
    print(f"Requesting {len(pending)} rivers from Earth Engine at {scale} m...")

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        futures = {
            pool.submit(fetch, shape, baseline, recent, scale): (river_id, key)
            for river_id, (key, shape) in pending.items()
        }
        for done, future in enumerate(as_completed(futures), 1):
            river_id, key = futures[future]
            try:
                data[river_id] = cache[key] = future.result()
                save_json(CACHE_FILE, cache)
                print(f"  [{done}/{len(pending)}] {river_id}")
            except Exception as exc:
                print(f"  [{done}/{len(pending)}] FAILED {river_id}: {exc}")

    return data


def rounded(value, digits, divisor=1):
    if value is None:
        return None
    val = round(float(value) / divisor, digits)
    return 0 if val == 0 else val


def pct_change(old, new):
    if old in (None, 0) or new is None:
        return None
    val = round((new - old) / abs(old) * 100, 2)
    return 0 if val == 0 else val


def build_results(data, shapes, baseline, recent, scale, season_warning):
    results = []
    for river_id, name, _, _ in RIVERS:
        shape = shapes[river_id]
        row = data.get(river_id, {})
        base = row.get("baseline") or {}
        rec = row.get("recent") or {}
        jrc = row.get("jrc") or {}
        base_scenes = int(row.get("baseline_scenes") or 0)
        recent_scenes = int(row.get("recent_scenes") or 0)

        base_ndti = rounded(base.get("ndti_mean"), 4)
        recent_ndti = rounded(rec.get("ndti_mean"), 4)
        ndti_delta = rounded(recent_ndti - base_ndti, 4) if (base_ndti is not None and recent_ndti is not None) else None
        near_zero = base_ndti is not None and abs(base_ndti) < NEAR_ZERO_NDTI_THRESHOLD
        sign_crossed = base_ndti is not None and recent_ndti is not None and (base_ndti * recent_ndti < 0)
        ndti_pct = None if (near_zero or sign_crossed) else pct_change(base_ndti, recent_ndti)

        ndti_dir = None
        if ndti_delta is not None:
            if ndti_delta > 0.005:
                ndti_dir = "increased_turbidity"
            elif ndti_delta < -0.005:
                ndti_dir = "decreased_turbidity"
            else:
                ndti_dir = "unchanged"

        base_area = rounded(base.get("area_sum"), 3, 1e6)
        recent_area = rounded(rec.get("area_sum"), 3, 1e6)
        area_pct = pct_change(base_area, recent_area)
        floodplain_flag = area_pct is not None and abs(area_pct) >= FLOODPLAIN_AREA_JUMP_PCT

        notes = [
            f"Uniform {scale} m pixel scale over {shape['buffer_m']} m OSM channel corridor.",
            "NDTI masked strictly to MNDWI > 0 water pixels.",
            "JRC mean_seasonal_months computed over active river-channel water pixels (MNDWI > 0).",
        ]
        if base_scenes == 0 or recent_scenes == 0:
            notes.append(f"Empty Sentinel-2 collection warning (baseline scenes: {base_scenes}, recent scenes: {recent_scenes}).")
        if near_zero:
            notes.append(f"ndti_change_pct omitted because |baseline_ndti| < {NEAR_ZERO_NDTI_THRESHOLD}; use ndti_delta.")
        elif sign_crossed:
            notes.append("ndti_change_pct omitted because NDTI crossed zero between baseline and recent; use ndti_delta.")
        if season_warning:
            notes.append("Seasonal/phase mismatch flagged for selected dates.")
        if floodplain_flag:
            notes.append(
                f"Large water-area shift ({area_pct}%) may reflect seasonal water-level variation, braiding, or residual floodplain moisture."
            )

        results.append({
            "id": river_id,
            "name": name,
            "baseline_window": list(baseline),
            "recent_window": list(recent),
            "bbox": shape["bbox"],
            "scale_m": scale,
            "channel_buffer_m": shape["buffer_m"],
            "baseline_scene_count": base_scenes,
            "recent_scene_count": recent_scenes,
            "mask_and_season_notes": notes,
            "1_pollution": {
                "baseline_ndti": base_ndti,
                "recent_ndti": recent_ndti,
                "ndti_delta": ndti_delta,
                "ndti_change_pct": ndti_pct,
                "ndti_sign_crossed": sign_crossed,
                "ndti_direction": ndti_dir,
                "water_masked": True,
                "sign_convention": "Positive NDTI indicates higher turbidity; negative NDTI indicates clearer water. ndti_delta = recent_ndti - baseline_ndti.",
            },
            "2_shrinking": {
                "baseline_area_km2": base_area,
                "recent_area_km2": recent_area,
                "water_area_change_pct": area_pct,
                "floodplain_or_seasonal_flag": floodplain_flag or bool(season_warning),
            },
            "3_drying": {
                "mean_seasonal_months": rounded(jrc.get("jrc_channel"), 2),
                "corridor_water_seasonal_months": rounded(jrc.get("jrc_corridor_water"), 2),
                "corridor_all_pixels_seasonal_months": rounded(jrc.get("jrc_corridor_all"), 2),
                "note": "mean_seasonal_months measures JRC (1984–2021) water persistence on active channel pixels; corridor_water and corridor_all include adjacent floodplains/land.",
            },
        })
    return results


def print_results(results):
    for r in results:
        p, s, d = r["1_pollution"], r["2_shrinking"], r["3_drying"]
        delta_txt = f"{p['ndti_delta']:+.4f}" if p["ndti_delta"] is not None else "n/a"
        pct_txt = f", {p['ndti_change_pct']}%" if p["ndti_change_pct"] is not None else ""
        print("=" * 56)
        print(f"River: {r['name']} ({r['id']}), {r['scale_m']} m pixels")
        print(f"1. Pollution (NDTI): {p['baseline_ndti']} -> {p['recent_ndti']} ({delta_txt}{pct_txt})")
        print(f"2. Shrinking (area): {s['baseline_area_km2']} -> {s['recent_area_km2']} km² "
              f"({s['water_area_change_pct']}% change)")
        print(f"3. Drying (JRC):     {d['mean_seasonal_months']} months/yr "
              f"(corridor water: {d['corridor_water_seasonal_months']})")
    print("=" * 56)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exact", action="store_true", help="use uniform 20 m pixels instead of 30 m")
    parser.add_argument("--refresh", action="store_true", help="ignore the cache")
    parser.add_argument("--start", help="comparison start date (YYYY-MM-DD or DD/MM/YYYY)")
    parser.add_argument("--end", help="comparison end date (YYYY-MM-DD or DD/MM/YYYY)")
    args = parser.parse_args()

    try:
        shapes = load_river_shapes()
        scale = scale_for(args.exact)
        baseline, recent, phase_matched, season_warning, season_msg = compute_periods(args.start, args.end)
        start = time.perf_counter()
        results = build_results(
            collect(args.exact, args.refresh, shapes, baseline, recent),
            shapes,
            baseline,
            recent,
            scale,
            season_warning,
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)

    if season_warning:
        print(f"WARNING: {season_msg}", file=sys.stderr)
    print_results(results)
    payload = {
        "comparison_start": parse_strict_date(args.start).isoformat() if args.start else baseline[0],
        "comparison_end": parse_strict_date(args.end).isoformat() if args.end else recent[1],
        "baseline_period": list(baseline),
        "recent_period": list(recent),
        "phase_matched": phase_matched,
        "season_warning": season_warning,
        "season_warning_message": season_msg,
        "methodology": {
            "scale_m": scale,
            "best_effort": False,
            "max_cloud_pct": MAX_CLOUD_PCT,
            "water_index": "MNDWI = (B3 - B11) / (B3 + B11) > 0",
            "turbidity_index": "NDTI = (B4 - B3) / (B4 + B3), masked to MNDWI > 0 water pixels",
            "ndti_sign_convention": "Positive NDTI = higher turbidity; negative NDTI = clearer water; ndti_change_pct suppressed when |baseline| < 0.10 or sign crosses zero",
            "jrc_dataset": "JRC/GSW1_4/GlobalSurfaceWater (seasonality 1984–2021)",
        },
        "rivers": results,
    }
    save_json(OUTPUT_FILE, payload)
    print(f"Saved {OUTPUT_FILE} in {time.perf_counter() - start:.1f} s")


if __name__ == "__main__":
    main()