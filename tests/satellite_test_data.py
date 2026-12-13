import json
import ee

# Replace with your actual Google Cloud Project ID registered for Earth Engine
GEE_PROJECT_ID = "metal-dimension-389706"
ee.Initialize(project=GEE_PROJECT_ID)


def mask_s2_sr(image: ee.Image) -> ee.Image:
    """Mask clouds and cirrus using Sentinel-2 Scene Classification Layer (SCL)."""
    scl = image.select("SCL")
    # Exclude 3=cloud shadow, 8=cloud medium prob, 9=cloud high prob, 10=thin cirrus, 11=snow/ice
    valid = (
        scl.neq(3)
        .And(scl.neq(8))
        .And(scl.neq(9))
        .And(scl.neq(10))
        .And(scl.neq(11))
    )
    scaled = image.select(["B3", "B4", "B11"]).multiply(0.0001)
    return scaled.updateMask(valid).copyProperties(image, ["system:time_start"])


def s2_period_stats(aoi: ee.Geometry, start_date: str, end_date: str) -> dict:
    """Compute mean NDTI (1. Pollution) and MNDWI water area km^2 (2. Shrinking)."""
    col = (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(aoi)
        .filterDate(start_date, end_date)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", 30))
        .map(mask_s2_sr)
    )

    composite = col.median().clip(aoi)

    # 1. Pollution proxy: NDTI = (B4 - B3) / (B4 + B3)
    ndti = composite.normalizedDifference(["B4", "B3"]).rename("NDTI")
    ndti_val = ndti.reduceRegion(
        reducer=ee.Reducer.mean(),
        geometry=aoi,
        scale=20,
        maxPixels=1e8,
    ).get("NDTI").getInfo()

    # 2. Shrinking proxy: MNDWI = (B3 - B11) / (B3 + B11); water where MNDWI > 0
    mndwi = composite.normalizedDifference(["B3", "B11"]).rename("MNDWI")
    water_mask = mndwi.gt(0)
    area_m2_val = (
        water_mask.multiply(ee.Image.pixelArea())
        .reduceRegion(
            reducer=ee.Reducer.sum(),
            geometry=aoi,
            scale=20,
            maxPixels=1e8,
        )
        .get("MNDWI")
        .getInfo()
    )

    return {
        "mean_ndti": round(float(ndti_val), 4) if ndti_val is not None else None,
        "water_area_km2": round(float(area_m2_val) / 1e6, 3) if area_m2_val is not None else None,
    }


def jrc_drying_stats(aoi: ee.Geometry) -> dict:
    """3. Drying proxy: mean JRC Global Surface Water seasonality (0-12 months)."""
    gsw = ee.Image("JRC/GSW1_4/GlobalSurfaceWater").clip(aoi)
    months_val = (
        gsw.select("seasonality")
        .reduceRegion(
            reducer=ee.Reducer.mean(),
            geometry=aoi,
            scale=30,
            maxPixels=1e8,
        )
        .get("seasonality")
        .getInfo()
    )

    return {
        "mean_seasonal_months": round(float(months_val), 2) if months_val is not None else None
    }


def analyze_river(
    river_id: str,
    name: str,
    bbox: list[float],
    baseline_range: tuple[str, str],
    recent_range: tuple[str, str],
) -> dict:
    """Compute metrics 1-3 for a single river bounding box [min_lon, min_lat, max_lon, max_lat]."""
    aoi = ee.Geometry.Rectangle(bbox)

    base = s2_period_stats(aoi, baseline_range[0], baseline_range[1])
    recent = s2_period_stats(aoi, recent_range[0], recent_range[1])
    drying = jrc_drying_stats(aoi)

    ndti_change_pct = None
    if base["mean_ndti"] not in (None, 0) and recent["mean_ndti"] is not None:
        ndti_change_pct = round(
            ((recent["mean_ndti"] - base["mean_ndti"]) / abs(base["mean_ndti"])) * 100, 2
        )

    area_change_pct = None
    if base["water_area_km2"] not in (None, 0) and recent["water_area_km2"] is not None:
        area_change_pct = round(
            ((recent["water_area_km2"] - base["water_area_km2"]) / base["water_area_km2"]) * 100, 2
        )

    return {
        "id": river_id,
        "name": name,
        "1_pollution": {
            "baseline_ndti": base["mean_ndti"],
            "recent_ndti": recent["mean_ndti"],
            "ndti_change_pct": ndti_change_pct,
        },
        "2_shrinking": {
            "baseline_area_km2": base["water_area_km2"],
            "recent_area_km2": recent["water_area_km2"],
            "water_area_change_pct": area_change_pct,
        },
        "3_drying": drying,
    }


def print_results_1_to_3(results: list[dict], baseline_window: tuple[str, str], recent_window: tuple[str, str]) -> None:
    """Print clear human-readable results for items 1, 2, and 3."""
    for r in results:
        p = r["1_pollution"]
        s = r["2_shrinking"]
        d = r["3_drying"]

        print("=" * 56)
        print(f"River: {r['name']} ({r['id']})")
        print(f"Windows: {baseline_window[0]}..{baseline_window[1]} vs {recent_window[0]}..{recent_window[1]}")
        print("-" * 56)
        print(
            f"1. Pollution (NDTI):   {p['baseline_ndti']} -> {p['recent_ndti']} "
            f"({p['ndti_change_pct']}% change)"
        )
        print(
            f"2. Shrinking (Area):   {s['baseline_area_km2']} km² -> {s['recent_area_km2']} km² "
            f"({s['water_area_change_pct']}% change)"
        )
        print(
            f"3. Drying (JRC):       {d['mean_seasonal_months']} months/yr average water presence"
        )
    print("=" * 56)


if __name__ == "__main__":
    rivers = [
    {
        "id": "padma",
        "name": "Padma (Ganges)",
        "bbox": [88.60, 23.22, 90.65, 24.45]
    },
    {
        "id": "brahmaputra_jamuna",
        "name": "Brahmaputra-Jamuna",
        "bbox": [89.55, 23.75, 89.95, 25.95]
    },
    {
        "id": "meghna",
        "name": "Meghna",
        "bbox": [90.50, 22.25, 91.15, 24.15]
    },
    {
        "id": "surma",
        "name": "Surma",
        "bbox": [91.15, 24.45, 92.35, 25.05]
    },
    {
        "id": "kushiyara",
        "name": "Kushiyara",
        "bbox": [91.15, 24.50, 92.45, 24.92]
    },
    {
        "id": "teesta",
        "name": "Teesta",
        "bbox": [88.90, 25.45, 89.70, 26.25]
    },
    {
        "id": "karnaphuli",
        "name": "Karnaphuli",
        "bbox": [91.78, 22.22, 91.90, 22.38]
    },
    {
        "id": "buriganga",
        "name": "Buriganga",
        "bbox": [90.33, 23.66, 90.44, 23.78]
    },
    {
        "id": "turag",
        "name": "Turag",
        "bbox": [90.28, 23.78, 90.42, 23.95]
    },
    {
        "id": "shitalakkhya",
        "name": "Shitalakkhya",
        "bbox": [90.48, 23.56, 90.62, 23.86]
    },
    {
        "id": "dhaleshwari",
        "name": "Dhaleshwari",
        "bbox": [89.85, 23.52, 90.48, 23.95]
    },
    {
        "id": "gorai_madhumati_baleshwar",
        "name": "Gorai-Madhumati-Baleshwar",
        "bbox": [89.10, 21.85, 90.00, 23.95]
    },
    {
        "id": "rupsa_pasur",
        "name": "Rupsa-Pasur",
        "bbox": [89.45, 21.75, 89.68, 22.85]
    },
    {
        "id": "atrai",
        "name": "Atrai",
        "bbox": [88.55, 24.30, 89.45, 25.95]
    },
    {
        "id": "sangu",
        "name": "Sangu",
        "bbox": [91.85, 21.30, 92.60, 22.20]
    }
    ]

    baseline_window = ("2019-11-01", "2020-02-28")
    recent_window = ("2025-11-01", "2026-02-28")

    results = []

    for r in rivers:
        print(r)
        results.append(
            analyze_river(
            river_id=r["id"],
            name=r["name"],
            bbox=r["bbox"],
            baseline_range=baseline_window,
            recent_range=recent_window,
            )            
        )

    #print_results_1_to_3(results, baseline_window, recent_window)

    # Optional: dump JSON if you want to pipe/save it to a file
    with open("river_metrics.json", "w") as f:
        json.dump(results, f, indent=2)