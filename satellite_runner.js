/**
 * Google Earth Engine river metrics runner (Node.js port of tests/satellite_test_data.py).
 * Computes Sentinel-2 NDTI pollution, NDWI water area shrinking, and JRC seasonal drying
 * for the 15 rivers, caching responses in river_cache.json and saving river_metrics.json.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const ee = require("@google/earthengine");

const BASE = __dirname;
const CACHE_FILE = path.join(BASE, "river_cache.json");
const OUTPUT_FILE = path.join(BASE, "river_metrics.json");
const ATTACHED_KEY_FILE = path.join(
  BASE,
  "public",
  "assets",
  "aistudio",
  "metal-dimension-389706-da63b1cfde63_c307e205.json"
);

const HIGH_VOLUME_URL = "https://earthengine-highvolume.googleapis.com";
const MAX_WORKERS = 15;
const FAST_PIXEL_BUDGET = 4e6;
const MAX_CLOUD_PCT = 30;

const RIVERS = [
  ["padma", "Padma (Ganges)", [88.60, 23.22, 90.65, 24.45]],
  ["brahmaputra_jamuna", "Brahmaputra-Jamuna", [89.55, 23.75, 89.95, 25.95]],
  ["meghna", "Meghna", [90.50, 22.25, 91.15, 24.15]],
  ["surma", "Surma", [91.15, 24.45, 92.35, 25.05]],
  ["kushiyara", "Kushiyara", [91.15, 24.50, 92.45, 24.92]],
  ["teesta", "Teesta", [88.90, 25.45, 89.70, 26.25]],
  ["karnaphuli", "Karnaphuli", [91.78, 22.22, 91.90, 22.38]],
  ["buriganga", "Buriganga", [90.33, 23.66, 90.44, 23.78]],
  ["turag", "Turag", [90.28, 23.78, 90.42, 23.95]],
  ["shitalakkhya", "Shitalakkhya", [90.48, 23.56, 90.62, 23.86]],
  ["dhaleshwari", "Dhaleshwari", [89.85, 23.52, 90.48, 23.95]],
  ["gorai_madhumati_baleshwar", "Gorai-Madhumati-Baleshwar", [89.10, 21.85, 90.00, 23.95]],
  ["rupsa_pasur", "Rupsa-Pasur", [89.45, 21.75, 89.68, 22.85]],
  ["atrai", "Atrai", [88.55, 24.30, 89.45, 25.95]],
  ["sangu", "Sangu", [91.85, 21.30, 92.60, 22.20]],
];

let eeInitializedProject = null;

function loadServiceAccountKey() {
  const rawEnv = (process.env.GEE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawEnv) {
    try {
      return JSON.parse(rawEnv);
    } catch {
      return JSON.parse(Buffer.from(rawEnv, "base64").toString("utf-8"));
    }
  }
  const keyFile = (process.env.GEE_KEY_FILE || "").trim() || ATTACHED_KEY_FILE;
  if (keyFile && fs.existsSync(keyFile)) {
    return JSON.parse(fs.readFileSync(keyFile, "utf-8"));
  }
  throw new Error(
    "Missing Earth Engine credentials. Set GEE_SERVICE_ACCOUNT_JSON in your environment."
  );
}

function initEarthEngine() {
  const key = loadServiceAccountKey();
  const projectId = key.project_id || "metal-dimension-389706";
  if (eeInitializedProject === projectId) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    ee.data.authenticateViaPrivateKey(
      key,
      () => {
        ee.initialize(
          HIGH_VOLUME_URL,
          null,
          () => {
            eeInitializedProject = projectId;
            resolve();
          },
          (err) => reject(new Error(typeof err === "string" ? err : err?.message || "EE initialize failed")),
          null,
          projectId
        );
      },
      (err) => reject(new Error(typeof err === "string" ? err : err?.message || "EE auth failed"))
    );
  });
}

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function computePeriods(startStr, endStr) {
  const [sy, sm, sd] = startStr.split("-").map(Number);
  const [ey, em, ed] = endStr.split("-").map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  if (!(startMs < endMs) || startStr.slice(0, 7) === endStr.slice(0, 7)) {
    throw new Error("Comparison Years must span different months with start before end.");
  }
  const totalDays = Math.round((endMs - startMs) / 86400000);
  const windowDays = Math.min(119, Math.max(1, Math.floor(totalDays / 2)));
  return {
    baseline: [startStr, addDaysISO(startStr, windowDays)],
    recent: [addDaysISO(endStr, -windowDays), endStr],
  };
}

function scaleFor(bbox, exact = false) {
  if (exact) return 20;
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const midLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
  const width = (maxLon - minLon) * 111320 * Math.cos(midLatRad);
  const height = (maxLat - minLat) * 110570;
  return Math.max(20, Math.ceil(Math.sqrt((width * height) / FAST_PIXEL_BUDGET) / 10) * 10);
}

function maskS2Sr(image) {
  const valid = image.select("SCL").remap([3, 8, 9, 10, 11], [0, 0, 0, 0, 0], 1);
  return image.select(["B3", "B4", "B11"]).multiply(0.0001).updateMask(valid);
}

function periodQuery(aoi, dateRange, scale) {
  const composite = ee
    .ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
    .filterBounds(aoi)
    .filterDate(dateRange[0], dateRange[1])
    .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", MAX_CLOUD_PCT))
    .select(["B3", "B4", "B11", "SCL"])
    .map(maskS2Sr)
    .median();

  const ndti = composite.normalizedDifference(["B4", "B3"]).rename("ndti");
  const area = composite
    .normalizedDifference(["B3", "B11"])
    .gt(0)
    .multiply(ee.Image.pixelArea())
    .rename("area");

  return ndti.addBands(area).reduceRegion({
    reducer: ee.Reducer.mean().combine({ reducer2: ee.Reducer.sum(), sharedInputs: true }),
    geometry: aoi,
    scale,
    maxPixels: 1e9,
    tileScale: 4,
  });
}

function jrcQuery(aoi, scale) {
  return ee
    .Image("JRC/GSW1_4/GlobalSurfaceWater")
    .select("seasonality")
    .reduceRegion({
      reducer: ee.Reducer.mean(),
      geometry: aoi,
      scale,
      maxPixels: 1e9,
      tileScale: 4,
    });
}

function getInfoPromise(computedObj) {
  return new Promise((resolve, reject) => {
    computedObj.getInfo((result, err) => {
      if (err) reject(new Error(typeof err === "string" ? err : err?.message || "EE getInfo error"));
      else resolve(result || {});
    });
  });
}

async function fetchWithRetry(bbox, dateRange, scale, attempts = 3) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const aoi = ee.Geometry.Rectangle(bbox);
      const q = dateRange ? periodQuery(aoi, dateRange, scale) : jrcQuery(aoi, scale);
      return await getInfoPromise(q);
    } catch (err) {
      if (attempt === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
  } catch {
    return {};
  }
}

function saveJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmp, filePath);
}

function rounded(value, digits, divisor = 1) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return null;
  const factor = 10 ** digits;
  return Math.round((Number(value) / divisor) * factor) / factor;
}

function pctChange(oldVal, newVal) {
  if (oldVal === null || oldVal === undefined || oldVal === 0 || newVal === null || newVal === undefined) {
    return null;
  }
  return Math.round(((newVal - oldVal) / Math.abs(oldVal)) * 10000) / 100;
}

function buildResults(dataMap, exact = false) {
  return RIVERS.map(([riverId, name, bbox]) => {
    const base = dataMap.get(`${riverId}:baseline`) || {};
    const recent = dataMap.get(`${riverId}:recent`) || {};
    const jrc = dataMap.get(`${riverId}:jrc`) || {};

    const baseNdti = rounded(base.ndti_mean, 4);
    const recentNdti = rounded(recent.ndti_mean, 4);
    const baseArea = rounded(base.area_sum, 3, 1e6);
    const recentArea = rounded(recent.area_sum, 3, 1e6);

    return {
      id: riverId,
      name,
      scale_m: scaleFor(bbox, exact),
      "1_pollution": {
        baseline_ndti: baseNdti,
        recent_ndti: recentNdti,
        ndti_change_pct: pctChange(baseNdti, recentNdti),
      },
      "2_shrinking": {
        baseline_area_km2: baseArea,
        recent_area_km2: recentArea,
        water_area_change_pct: pctChange(baseArea, recentArea),
      },
      "3_drying": {
        mean_seasonal_months: rounded(jrc.seasonality, 2),
      },
    };
  });
}

async function runSatelliteAnalysis(startStr, endStr, { exact = false, refresh = false } = {}) {
  const { baseline, recent } = computePeriods(startStr, endStr);
  const cache = refresh ? {} : loadCache();
  const dataMap = new Map();
  const pending = [];

  for (const [riverId, , bbox] of RIVERS) {
    const scale = scaleFor(bbox, exact);
    const jobs = [
      ["baseline", baseline, scale],
      ["recent", recent, scale],
      ["jrc", null, exact ? 30 : Math.max(30, scale)],
    ];
    for (const [kind, dateRange, jobScale] of jobs) {
      const key = JSON.stringify([kind, bbox, dateRange, jobScale, MAX_CLOUD_PCT]);
      if (Object.prototype.hasOwnProperty.call(cache, key)) {
        dataMap.set(`${riverId}:${kind}`, cache[key]);
      } else {
        pending.push({ riverId, kind, key, bbox, dateRange, scale: jobScale });
      }
    }
  }

  if (pending.length > 0) {
    await initEarthEngine();
    let idx = 0;
    const workerCount = Math.min(MAX_WORKERS, pending.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (idx < pending.length) {
        const job = pending[idx++];
        try {
          const res = await fetchWithRetry(job.bbox, job.dateRange, job.scale);
          dataMap.set(`${job.riverId}:${job.kind}`, res);
          cache[job.key] = res;
          saveJsonAtomic(CACHE_FILE, cache);
        } catch (err) {
          console.warn(`[GEE] FAILED ${job.riverId} ${job.kind}: ${err.message}`);
        }
      }
    });
    await Promise.all(workers);
  }

  const results = buildResults(dataMap, exact);
  const payload = {
    comparison_start: startStr,
    comparison_end: endStr,
    baseline_period: baseline,
    recent_period: recent,
    rivers: results,
  };
  saveJsonAtomic(OUTPUT_FILE, payload);
  return payload;
}

module.exports = { runSatelliteAnalysis, RIVERS, OUTPUT_FILE };
