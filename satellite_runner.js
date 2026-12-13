/**
 * Google Earth Engine river metrics runner (Node.js port of tests/satellite_test_data.py).
 * Computes Sentinel-2 NDTI pollution, MNDWI water area, and JRC seasonal drying
 * for the 15 rivers at uniform 30 m scale, caching responses in river_cache.json
 * and saving self-describing results to river_metrics.json.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const ee = require("@google/earthengine");

const BASE = __dirname;
const DATA_FILE = path.join(BASE, "data", "bangladesh-waterways.geojson");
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
const STANDARD_SCALE_M = 30;
const EXACT_SCALE_M = 20;
const MAX_CLOUD_PCT = 30;
const MAX_PIXELS = 1e10;
const CACHE_VERSION = "v3-uniform30m-channel-jrc";
const NEAR_ZERO_NDTI_THRESHOLD = 0.1;
const FLOODPLAIN_AREA_JUMP_PCT = 35;

// [id, displayName, fallbackBbox, channelBufferMeters]
const RIVERS = [
  ["padma", "Padma (Ganges)", [88.60, 23.22, 90.65, 24.45], 3500],
  ["brahmaputra_jamuna", "Brahmaputra-Jamuna", [89.55, 23.75, 89.95, 25.95], 3000],
  ["meghna", "Meghna", [90.50, 22.25, 91.15, 24.15], 3500],
  ["surma", "Surma", [91.15, 24.45, 92.35, 25.05], 1000],
  ["kushiyara", "Kushiyara", [91.15, 24.50, 92.45, 24.92], 1000],
  ["teesta", "Teesta", [88.90, 25.45, 89.70, 26.25], 1200],
  ["karnaphuli", "Karnaphuli", [91.78, 22.22, 91.90, 22.38], 1000],
  ["buriganga", "Buriganga", [90.33, 23.66, 90.44, 23.78], 600],
  ["turag", "Turag", [90.28, 23.78, 90.42, 23.95], 600],
  ["shitalakkhya", "Shitalakkhya", [90.48, 23.56, 90.62, 23.86], 900],
  ["dhaleshwari", "Dhaleshwari", [89.85, 23.52, 90.48, 23.95], 1000],
  ["gorai_madhumati_baleshwar", "Gorai-Madhumati-Baleshwar", [89.10, 21.85, 90.00, 23.95], 1500],
  ["rupsa_pasur", "Rupsa-Pasur", [89.45, 21.75, 89.68, 22.85], 1500],
  ["atrai", "Atrai", [88.55, 24.30, 89.45, 25.95], 1000],
  ["sangu", "Sangu", [91.85, 21.30, 92.60, 22.20], 1000],
];

let eeInitializedProject = null;
let cachedRiverShapes = null;

function riverIdForNames(names) {
  const joined = names.filter(Boolean).join(" | ").normalize("NFC").toLowerCase();
  if (!joined) return "";
  if (joined.includes("buriganga") || joined.includes("বুড়িগঙ্গা") || joined.includes("বুড়িগঙ্গা")) return "buriganga";
  if (joined.includes("turag") || joined.includes("তুরাগ")) return "turag";
  if (joined.includes("shitalakkhya") || joined.includes("শীতলক্ষ্যা")) return "shitalakkhya";
  if (joined.includes("dhaleswari") || joined.includes("dhaleshwari") || joined.includes("ধলেশ্বরী")) return "dhaleshwari";
  if (joined.includes("karnaphuli") || joined.includes("karnafuli") || joined.includes("কর্ণফুলী")) return "karnaphuli";
  if (joined.includes("kushiyara") || joined.includes("কুশিয়ারা") || joined.includes("কুশিয়ারা")) return "kushiyara";
  if (joined.includes("surma") || joined.includes("সুরমা")) return "surma";
  if (joined.includes("teesta") || joined.includes("তিস্তা")) return "teesta";
  if (joined.includes("meghna") || joined.includes("মেঘনা")) return "meghna";
  if (joined.includes("brahmaputra") || joined.includes("jamuna") || joined.includes("ব্রহ্মপুত্র") || joined.includes("যমুনা")) return "brahmaputra_jamuna";
  if (joined.includes("gorai") || joined.includes("madhumoti") || joined.includes("madhumati") || joined.includes("boleshwary") || joined.includes("baleshwar") || joined.includes("গড়াই") || joined.includes("গড়াই") || joined.includes("মধুমতি") || joined.includes("বলেশ্বরী")) return "gorai_madhumati_baleshwar";
  if (joined.includes("rupsha") || joined.includes("rupsa") || joined.includes("poshur") || joined.includes("pasur") || joined.includes("রূপসা") || joined.includes("পশুর")) return "rupsa_pasur";
  if (joined.includes("atrai") || joined.includes("আত্রাই") || joined.includes("আত্রেই")) return "atrai";
  if (joined.includes("sangu") || joined.includes("সাঙ্গু")) return "sangu";
  if (joined.includes("padma") || joined.includes("ganga") || joined.includes("ganges") || joined.includes("পদ্মা") || joined.includes("গঙ্গা")) return "padma";
  return "";
}

function downsampleLine(coords, maxPts) {
  if (!Array.isArray(coords) || coords.length <= maxPts) {
    return coords.map(([lon, lat]) => [Math.round(lon * 1e4) / 1e4, Math.round(lat * 1e4) / 1e4]);
  }
  const out = [];
  const last = coords.length - 1;
  for (let i = 0; i < maxPts; i++) {
    const idx = Math.round((i * last) / (maxPts - 1));
    const [lon, lat] = coords[idx];
    const pt = [Math.round(lon * 1e4) / 1e4, Math.round(lat * 1e4) / 1e4];
    if (!out.length || pt[0] !== out[out.length - 1][0] || pt[1] !== out[out.length - 1][1]) {
      out.push(pt);
    }
  }
  return out;
}

function round4(n) {
  return Math.round(n * 1e4) / 1e4;
}

function loadRiverShapes() {
  if (cachedRiverShapes) return cachedRiverShapes;
  const byId = {};
  for (const [id] of RIVERS) byId[id] = [];

  if (fs.existsSync(DATA_FILE)) {
    const geo = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
    for (const f of geo.features || []) {
      const p = f.properties || {};
      const id = riverIdForNames([p.name, p.name_en, p.name_bn]);
      if (!id || !byId[id]) continue;
      const g = f.geometry || {};
      const parts = g.type === "MultiLineString" ? g.coordinates : [g.coordinates];
      for (const line of parts) {
        if (Array.isArray(line) && line.length >= 2) {
          byId[id].push(line);
        }
      }
    }
  }

  const shapes = {};
  for (const [id, , fallbackBbox, bufferM] of RIVERS) {
    const rawLines = byId[id] || [];
    if (rawLines.length > 0) {
      const maxPerLine = Math.max(4, Math.min(20, Math.floor(260 / rawLines.length)));
      const lines = rawLines
        .map((line) => downsampleLine(line, maxPerLine))
        .filter((line) => line.length >= 2);
      const bb = [180, 90, -180, -90];
      for (const line of lines) {
        for (const [lon, lat] of line) {
          if (lon < bb[0]) bb[0] = lon;
          if (lat < bb[1]) bb[1] = lat;
          if (lon > bb[2]) bb[2] = lon;
          if (lat > bb[3]) bb[3] = lat;
        }
      }
      const padLon = (bufferM / 111320) * 1.1;
      const padLat = (bufferM / 110570) * 1.1;
      shapes[id] = {
        lines,
        bufferM,
        bbox: [round4(bb[0] - padLon), round4(bb[1] - padLat), round4(bb[2] + padLon), round4(bb[3] + padLat)],
      };
    } else {
      shapes[id] = {
        lines: null,
        bufferM,
        bbox: fallbackBbox.map(round4),
      };
    }
  }
  cachedRiverShapes = shapes;
  return shapes;
}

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
    "Live Earth Engine queries require GEE_SERVICE_ACCOUNT_JSON (or GEE_KEY_FILE) in your server environment. Default dry-season metrics remain loaded."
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

function parseStrictDate(raw) {
  const str = String(raw || "").trim();
  let y, m, d;
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  const dmyMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(str);
  if (isoMatch) {
    y = Number(isoMatch[1]);
    m = Number(isoMatch[2]);
    d = Number(isoMatch[3]);
  } else if (dmyMatch) {
    d = Number(dmyMatch[1]);
    m = Number(dmyMatch[2]);
    y = Number(dmyMatch[3]);
  } else {
    throw new Error(`Invalid date "${str}". Expected YYYY-MM-DD or DD/MM/YYYY.`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Calendar date does not exist: "${str}".`);
  }
  return dt.toISOString().slice(0, 10);
}

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function diffDaysISO(startStr, endStr) {
  const [sy, sm, sd] = startStr.split("-").map(Number);
  const [ey, em, ed] = endStr.split("-").map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000);
}

function isDrySeasonMonth(month) {
  return month === 11 || month === 12 || month === 1 || month === 2;
}

function febEndISO(year) {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return `${year}-02-${isLeap ? "29" : "28"}`;
}

function drySeasonBoundsForDate(iso) {
  const [y, m] = iso.split("-").map(Number);
  if (m === 11 || m === 12) {
    return [`${y}-11-01`, febEndISO(y + 1)];
  }
  if (m === 1 || m === 2) {
    return [`${y - 1}-11-01`, febEndISO(y)];
  }
  return null;
}

function computePeriods(rawStart, rawEnd) {
  const startStr = parseStrictDate(rawStart);
  const endStr = parseStrictDate(rawEnd);
  if (startStr >= endStr || startStr.slice(0, 7) === endStr.slice(0, 7)) {
    throw new Error("Comparison Years must span different months with start before end.");
  }

  const [sy, sm] = startStr.split("-").map(Number);
  const [ey, em] = endStr.split("-").map(Number);
  const startDry = isDrySeasonMonth(sm);
  const endDry = isDrySeasonMonth(em);

  if (startDry && endDry) {
    const sBounds = drySeasonBoundsForDate(startStr);
    const eBounds = drySeasonBoundsForDate(endStr);

    if (sBounds[0] === eBounds[0]) {
      // Single Nov-Feb dry season: check if splitting Nov-Dec vs Jan-Feb sub-phases.
      const totalDays = diffDaysISO(startStr, endStr);
      const mid = Math.max(1, Math.floor(totalDays / 2));
      const base = [startStr, addDaysISO(startStr, mid)];
      const rec = [addDaysISO(startStr, Math.min(totalDays - 1, mid + 1)), endStr];
      const crossesSubPhase = (sm === 11 || sm === 12) && (em === 1 || em === 2);
      return {
        baseline: base,
        recent: rec,
        phase_matched: !crossesSubPhase,
        season_warning: crossesSubPhase,
        season_warning_message: crossesSubPhase
          ? "Comparison splits a single dry season (Nov–Dec post-monsoon recession vs Jan–Feb peak dry flow), which can reflect seasonal drawdown."
          : null,
      };
    }

    let baseStart = startStr > sBounds[0] ? startStr : sBounds[0];
    let baseEnd = endStr < sBounds[1] ? endStr : sBounds[1];
    if (diffDaysISO(baseStart, baseEnd) < 14) {
      baseStart = addDaysISO(baseEnd, -29) > sBounds[0] ? addDaysISO(baseEnd, -29) : sBounds[0];
    }

    // Align baseline and recent windows to matching dry-season sub-phases.
    const startPeakDry = sm === 1 || sm === 2;
    const startPostMonsoon = sm === 11 || sm === 12;
    const endPeakDry = em === 1 || em === 2;
    const endPostMonsoon = em === 11 || em === 12;

    if (startPeakDry && endPeakDry) {
      let recStart = `${ey}-01-01`;
      let recEnd = endStr;
      if (diffDaysISO(recStart, recEnd) < 14) {
        recStart = addDaysISO(recEnd, -29) > `${ey - 1}-11-01` ? addDaysISO(recEnd, -29) : `${ey - 1}-11-01`;
      }
      return {
        baseline: [baseStart, baseEnd],
        recent: [recStart, recEnd],
        phase_matched: true,
        season_warning: false,
        season_warning_message: null,
      };
    }

    if (startPostMonsoon && endPostMonsoon) {
      let postBaseEnd = endStr < `${sy}-12-31` ? endStr : `${sy}-12-31`;
      let recStart = `${ey}-11-01`;
      let recEnd = endStr;
      if (diffDaysISO(recStart, recEnd) < 14) {
        recEnd = addDaysISO(recStart, 29) < febEndISO(ey + 1) ? addDaysISO(recStart, 29) : febEndISO(ey + 1);
      }
      return {
        baseline: [baseStart, postBaseEnd],
        recent: [recStart, recEnd],
        phase_matched: true,
        season_warning: false,
        season_warning_message: null,
      };
    }

    if (startPeakDry && endPostMonsoon) {
      const candidateRecStart = `${ey}-01-01`;
      const candidateRecEnd = febEndISO(ey);
      if (candidateRecStart > baseEnd && candidateRecEnd <= endStr) {
        return {
          baseline: [baseStart, baseEnd],
          recent: [candidateRecStart, candidateRecEnd],
          phase_matched: true,
          season_warning: false,
          season_warning_message: null,
        };
      }
    }

    if (startPostMonsoon && endPeakDry) {
      const candidateRecStart = `${ey - 1}-11-01`;
      const candidateRecEnd = `${ey - 1}-12-31`;
      if (candidateRecStart > baseEnd && candidateRecEnd <= endStr) {
        return {
          baseline: [baseStart, baseEnd],
          recent: [candidateRecStart, candidateRecEnd],
          phase_matched: true,
          season_warning: false,
          season_warning_message: null,
        };
      }
    }

    let recStart = startStr > eBounds[0] ? startStr : eBounds[0];
    let recEnd = endStr < eBounds[1] ? endStr : eBounds[1];
    if (diffDaysISO(recStart, recEnd) < 14) {
      recEnd = addDaysISO(recStart, 29) < eBounds[1] ? addDaysISO(recStart, 29) : eBounds[1];
    }
    return {
      baseline: [baseStart, baseEnd],
      recent: [recStart, recEnd],
      phase_matched: false,
      season_warning: true,
      season_warning_message:
        "Baseline and recent windows fall in different dry-season phases (Nov–Dec post-monsoon recession vs Jan–Feb peak dry flow).",
    };
  }

  // At least one date falls outside Nov-Feb: warn user about monsoon flooding bias.
  const totalDays = diffDaysISO(startStr, endStr);
  const windowDays = Math.min(44, Math.max(1, Math.floor(totalDays / 2)));
  return {
    baseline: [startStr, addDaysISO(startStr, windowDays)],
    recent: [addDaysISO(endStr, -windowDays), endStr],
    phase_matched: false,
    season_warning: true,
    season_warning_message:
      "Selected dates fall outside the dry season (Nov–Feb). Comparing dry-season and monsoon months can inflate water area and shift turbidity.",
  };
}

function scaleFor(exact = false) {
  return exact ? EXACT_SCALE_M : STANDARD_SCALE_M;
}

function buildAoi(shape) {
  if (shape.lines && shape.lines.length > 0) {
    return ee.Geometry.MultiLineString(shape.lines).buffer(shape.bufferM, 100);
  }
  return ee.Geometry.Rectangle(shape.bbox);
}

function maskS2Sr(image) {
  const valid = image.select("SCL").remap([3, 8, 9, 10, 11], [0, 0, 0, 0, 0], 1);
  return image.select(["B3", "B4", "B11"]).multiply(0.0001).updateMask(valid);
}

function reducePeriodStats(col, aoi, scale, tileScale) {
  const composite = col.select(["B3", "B4", "B11", "SCL"]).map(maskS2Sr).median();
  const waterMask = composite.normalizedDifference(["B3", "B11"]).gt(0);
  const ndti = composite.normalizedDifference(["B4", "B3"]).updateMask(waterMask).rename("ndti");
  const area = waterMask.multiply(ee.Image.pixelArea()).rename("area");
  return ndti.addBands(area).reduceRegion({
    reducer: ee.Reducer.mean().combine({ reducer2: ee.Reducer.sum(), sharedInputs: true }),
    geometry: aoi,
    scale,
    maxPixels: MAX_PIXELS,
    bestEffort: false,
    tileScale,
  });
}

function riverCombinedQuery(shape, baselineRange, recentRange, scale) {
  const aoi = buildAoi(shape);
  const tileScale = shape.bufferM >= 2500 ? 8 : 4;

  const colB = ee
    .ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
    .filterBounds(aoi)
    .filterDate(baselineRange[0], addDaysISO(baselineRange[1], 1))
    .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", MAX_CLOUD_PCT));
  const colR = ee
    .ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
    .filterBounds(aoi)
    .filterDate(recentRange[0], addDaysISO(recentRange[1], 1))
    .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", MAX_CLOUD_PCT));

  const countB = colB.size();
  const countR = colR.size();
  const compB = colB.select(["B3", "B4", "B11", "SCL"]).map(maskS2Sr).median();
  const compR = colR.select(["B3", "B4", "B11", "SCL"]).map(maskS2Sr).median();

  const bStats = ee.Algorithms.If(
    countB.gt(0),
    reducePeriodStats(colB, aoi, scale, tileScale),
    ee.Dictionary({ ndti_mean: null, area_sum: null })
  );
  const rStats = ee.Algorithms.If(
    countR.gt(0),
    reducePeriodStats(colR, aoi, scale, tileScale),
    ee.Dictionary({ ndti_mean: null, area_sum: null })
  );

  // JRC Global Surface Water seasonality across three spatial definitions:
  // 1) jrc_channel: masked to active river water pixels (baseline OR recent MNDWI > 0) & s > 0
  // 2) jrc_corridor_water: masked to any historical water pixel (s > 0) in the channel corridor
  // 3) jrc_corridor_all: unmasked across the entire corridor (land pixels = 0)
  const s = ee.Image("JRC/GSW1_4/GlobalSurfaceWater").select("seasonality");
  const activeMask = ee.Image(
    ee.Algorithms.If(
      countB.gt(0).and(countR.gt(0)),
      compB.normalizedDifference(["B3", "B11"]).gt(0).or(compR.normalizedDifference(["B3", "B11"]).gt(0)),
      ee.Algorithms.If(
        countB.gt(0),
        compB.normalizedDifference(["B3", "B11"]).gt(0),
        ee.Algorithms.If(countR.gt(0), compR.normalizedDifference(["B3", "B11"]).gt(0), s.gt(0))
      )
    )
  );

  const jrcImg = ee.Image.cat([
    s.updateMask(activeMask.and(s.gt(0))).rename("jrc_channel"),
    s.updateMask(s.gt(0)).rename("jrc_corridor_water"),
    s.unmask(0).rename("jrc_corridor_all"),
  ]);
  const jrcStats = jrcImg.reduceRegion({
    reducer: ee.Reducer.mean(),
    geometry: aoi,
    scale,
    maxPixels: MAX_PIXELS,
    bestEffort: false,
    tileScale,
  });

  return ee.Dictionary({
    baseline_scenes: countB,
    recent_scenes: countR,
    baseline: bStats,
    recent: rStats,
    jrc: jrcStats,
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

async function fetchWithRetry(shape, baselineRange, recentRange, scale, attempts = 3) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const q = riverCombinedQuery(shape, baselineRange, recentRange, scale);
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
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const factor = 10 ** digits;
  const res = Math.round((num / divisor) * factor + Number.EPSILON) / factor;
  return Object.is(res, -0) ? 0 : res;
}

function pctChange(oldVal, newVal) {
  if (oldVal === null || oldVal === undefined || newVal === null || newVal === undefined) {
    return null;
  }
  const o = Number(oldVal);
  const n = Number(newVal);
  if (!Number.isFinite(o) || !Number.isFinite(n) || o === 0) return null;
  const pct = Math.round((((n - o) / Math.abs(o)) * 100) * 100 + Number.EPSILON) / 100;
  return Object.is(pct, -0) ? 0 : pct;
}

function buildResults(dataMap, shapes, baseline, recent, scale, seasonWarning) {
  return RIVERS.map(([riverId, name]) => {
    const shape = shapes[riverId];
    const row = dataMap.get(riverId) || {};
    const base = row.baseline || {};
    const rec = row.recent || {};
    const jrc = row.jrc || {};
    const baseScenes = Number.isFinite(Number(row.baseline_scenes)) ? Number(row.baseline_scenes) : 0;
    const recentScenes = Number.isFinite(Number(row.recent_scenes)) ? Number(row.recent_scenes) : 0;

    const baseNdti = rounded(base.ndti_mean, 4);
    const recentNdti = rounded(rec.ndti_mean, 4);
    const ndtiDelta =
      baseNdti !== null && recentNdti !== null ? rounded(recentNdti - baseNdti, 4) : null;
    const nearZeroBaseline =
      baseNdti !== null && Math.abs(baseNdti) < NEAR_ZERO_NDTI_THRESHOLD;
    const signCrossed =
      baseNdti !== null && recentNdti !== null && baseNdti * recentNdti < 0;
    const ndtiChangePct =
      nearZeroBaseline || signCrossed ? null : pctChange(baseNdti, recentNdti);

    let ndtiDirection = null;
    if (ndtiDelta !== null) {
      if (ndtiDelta > 0.005) ndtiDirection = "increased_turbidity";
      else if (ndtiDelta < -0.005) ndtiDirection = "decreased_turbidity";
      else ndtiDirection = "unchanged";
    }

    const baseArea = rounded(base.area_sum, 3, 1e6);
    const recentArea = rounded(rec.area_sum, 3, 1e6);
    const areaChangePct = pctChange(baseArea, recentArea);
    const floodplainFlag =
      areaChangePct !== null && Math.abs(areaChangePct) >= FLOODPLAIN_AREA_JUMP_PCT;

    const jrcChannelMonths = rounded(jrc.jrc_channel, 2);
    const jrcCorridorWaterMonths = rounded(jrc.jrc_corridor_water, 2);
    const jrcCorridorAllMonths = rounded(jrc.jrc_corridor_all, 2);

    const notes = [
      `Uniform ${scale} m pixel scale over ${shape.bufferM} m OSM channel corridor.`,
      "NDTI masked strictly to MNDWI > 0 water pixels.",
      "JRC mean_seasonal_months computed over active river-channel water pixels (MNDWI > 0).",
    ];
    if (baseScenes === 0 || recentScenes === 0) {
      notes.push(`Empty Sentinel-2 collection warning (baseline scenes: ${baseScenes}, recent scenes: ${recentScenes}).`);
    }
    if (nearZeroBaseline) {
      notes.push(`ndti_change_pct omitted because |baseline_ndti| < ${NEAR_ZERO_NDTI_THRESHOLD}; use ndti_delta.`);
    } else if (signCrossed) {
      notes.push("ndti_change_pct omitted because NDTI crossed zero between baseline and recent; use ndti_delta.");
    }
    if (seasonWarning) {
      notes.push("Seasonal/phase mismatch flagged for selected dates.");
    }
    if (floodplainFlag) {
      notes.push(
        `Large water-area shift (${areaChangePct}%) may reflect seasonal water-level variation, braiding, or residual floodplain moisture.`
      );
    }

    return {
      id: riverId,
      name,
      baseline_window: baseline,
      recent_window: recent,
      bbox: shape.bbox,
      scale_m: scale,
      channel_buffer_m: shape.bufferM,
      baseline_scene_count: baseScenes,
      recent_scene_count: recentScenes,
      mask_and_season_notes: notes,
      "1_pollution": {
        baseline_ndti: baseNdti,
        recent_ndti: recentNdti,
        ndti_delta: ndtiDelta,
        ndti_change_pct: ndtiChangePct,
        ndti_sign_crossed: signCrossed,
        ndti_direction: ndtiDirection,
        water_masked: true,
        sign_convention: "Positive NDTI indicates higher turbidity; negative NDTI indicates clearer water. ndti_delta = recent_ndti - baseline_ndti.",
      },
      "2_shrinking": {
        baseline_area_km2: baseArea,
        recent_area_km2: recentArea,
        water_area_change_pct: areaChangePct,
        floodplain_or_seasonal_flag: floodplainFlag || Boolean(seasonWarning),
      },
      "3_drying": {
        mean_seasonal_months: jrcChannelMonths,
        corridor_water_seasonal_months: jrcCorridorWaterMonths,
        corridor_all_pixels_seasonal_months: jrcCorridorAllMonths,
        note: "mean_seasonal_months measures JRC (1984–2021) water persistence on active channel pixels; corridor_water and corridor_all include adjacent floodplains/land.",
      },
    };
  });
}

async function runSatelliteAnalysis(startStr, endStr, { exact = false, refresh = false } = {}) {
  const {
    baseline,
    recent,
    phase_matched,
    season_warning,
    season_warning_message,
  } = computePeriods(startStr, endStr);
  const scale = scaleFor(exact);
  const shapes = loadRiverShapes();
  const cache = refresh ? {} : loadCache();
  const dataMap = new Map();
  const pending = [];

  for (const [riverId] of RIVERS) {
    const shape = shapes[riverId];
    const key = JSON.stringify([CACHE_VERSION, riverId, shape.bufferM, baseline, recent, scale, MAX_CLOUD_PCT]);
    if (Object.prototype.hasOwnProperty.call(cache, key)) {
      dataMap.set(riverId, cache[key]);
    } else {
      pending.push({ riverId, key, shape });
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
          const res = await fetchWithRetry(job.shape, baseline, recent, scale);
          dataMap.set(job.riverId, res);
          cache[job.key] = res;
          saveJsonAtomic(CACHE_FILE, cache);
        } catch (err) {
          console.warn(`[GEE] FAILED ${job.riverId}: ${err.message}`);
        }
      }
    });
    await Promise.all(workers);
  }

  const results = buildResults(dataMap, shapes, baseline, recent, scale, season_warning);
  const payload = {
    comparison_start: parseStrictDate(startStr),
    comparison_end: parseStrictDate(endStr),
    baseline_period: baseline,
    recent_period: recent,
    phase_matched,
    season_warning,
    season_warning_message,
    methodology: {
      scale_m: scale,
      best_effort: false,
      max_cloud_pct: MAX_CLOUD_PCT,
      water_index: "MNDWI = (B3 - B11) / (B3 + B11) > 0",
      turbidity_index: "NDTI = (B4 - B3) / (B4 + B3), masked to MNDWI > 0 water pixels",
      ndti_sign_convention: "Positive NDTI = higher turbidity; negative NDTI = clearer water; ndti_change_pct suppressed when |baseline| < 0.10 or sign crosses zero",
      jrc_dataset: "JRC/GSW1_4/GlobalSurfaceWater (seasonality 1984–2021)",
    },
    rivers: results,
  };
  saveJsonAtomic(OUTPUT_FILE, payload);
  return payload;
}

module.exports = { runSatelliteAnalysis, computePeriods, parseStrictDate, RIVERS, OUTPUT_FILE };
