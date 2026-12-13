/**
 * Dying Rivers Map: Node.js + Express + Nunjucks (Jinja2) server.
 * Plain JavaScript mirror of app.py, preserving the original Jinja templates,
 * static assets, API routes, ETag/gzip caching, and local glyph serving.
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const express = require("express");
const nunjucks = require("nunjucks");
const { runSatelliteAnalysis } = require("./satellite_runner");

const BASE = __dirname;
const DATA = path.join(BASE, "data");
const GLYPHS = path.join(BASE, "glyphs");
const TEMPLATES = path.join(BASE, "templates");
const STATIC = path.join(BASE, "static");
const METRICS_FILE = path.join(BASE, "river_metrics.json");

const KEEP_CLASSES = new Set(["river"]);
const NAMED_ONLY = false;

const CLASSES = [
  ["river", "River", "#1f5f6b", 1.7, 0],
  ["tidal_channel", "Tidal channel", "#2a7f78", 1.3, 0],
  ["canal", "Canal", "#5b7c99", 1.1, 8],
  ["stream", "Stream", "#3f9aa8", 0.9, 9],
  ["drain", "Drain", "#9a9a94", 0.7, 10],
  ["ditch", "Ditch", "#b7b5ac", 0.6, 11],
  ["other", "Other waterway", "#9a8fa8", 0.7, 9],
];

const ASCII_RE = /^[\x00-\x7f]*$/;
const INVISIBLE_RE = /[\u200b-\u200d\u2060\ufeff]/g;
const STRETCH_GAP = 0.02;

// Common transliteration aliases so searching any of the 15 river names matches
const SEARCH_ALIASES = [
  ["padma", "ganges"],
  ["ganges", "padma", "ganga"],
  ["brahmaputra", "jamuna"],
  ["jamuna", "brahmaputra"],
  ["dhaleswari", "dhaleshwari"],
  ["dhaleshwari", "dhaleswari"],
  ["karnafuli", "karnaphuli"],
  ["karnaphuli", "karnafuli"],
  ["madhumoti", "madhumati", "gorai", "baleshwar"],
  ["gorai-madhumati", "madhumati", "baleshwar"],
  ["boleshwary", "baleshwar", "gorai", "madhumati"],
  ["poshur", "pasur", "rupsa", "rupsha"],
  ["rupsha", "rupsa", "pasur"],
  ["shitalakkhya", "sitalakhya", "shitalakshya"],
];

function clean(text) {
  const s = (text || "").replace(INVISIBLE_RE, "").normalize("NFC");
  return s.trim().split(/\s+/).filter(Boolean).join(" ");
}

function fold(text) {
  return clean(text).toLowerCase();
}

function round5(n) {
  return Math.round(n * 1e5) / 1e5;
}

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

function readRecordedMetrics() {
  if (!fs.existsSync(METRICS_FILE)) {
    return {
      recorded: false,
      comparison_start: null,
      comparison_end: null,
      baseline_period: null,
      recent_period: null,
      phase_matched: true,
      season_warning: false,
      season_warning_message: null,
      methodology: null,
      recorded_at: null,
      rivers: {},
    };
  }
  const raw = JSON.parse(fs.readFileSync(METRICS_FILE, "utf-8"));
  const list = Array.isArray(raw) ? raw : (raw.rivers || []);
  const rivers = {};
  for (const item of list) {
    if (item && item.id) rivers[item.id] = item;
  }
  return {
    recorded: list.length > 0,
    comparison_start: Array.isArray(raw) ? null : (raw.comparison_start || null),
    comparison_end: Array.isArray(raw) ? null : (raw.comparison_end || null),
    baseline_period: Array.isArray(raw) ? null : (raw.baseline_period || null),
    recent_period: Array.isArray(raw) ? null : (raw.recent_period || null),
    phase_matched: Array.isArray(raw) ? true : Boolean(raw.phase_matched ?? true),
    season_warning: Array.isArray(raw) ? false : Boolean(raw.season_warning),
    season_warning_message: Array.isArray(raw) ? null : (raw.season_warning_message || null),
    methodology: Array.isArray(raw) ? null : (raw.methodology || null),
    recorded_at: fs.statSync(METRICS_FILE).mtime.toISOString(),
    rivers,
  };
}

class UnionFind {
  constructor(n) {
    this.p = Array.from({ length: n }, (_, i) => i);
  }
  find(a) {
    while (this.p[a] !== a) {
      this.p[a] = this.p[this.p[a]];
      a = this.p[a];
    }
    return a;
  }
  join(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.p[rb] = ra;
  }
}

function countStretches(lines) {
  const u = new UnionFind(lines.length);
  const cells = new Map();
  for (let i = 0; i < lines.length; i++) {
    const cs = lines[i];
    const ends = [cs[0], cs[cs.length - 1]];
    for (const [x, y] of ends) {
      const cx = Math.floor(x / STRETCH_GAP);
      const cy = Math.floor(y / STRETCH_GAP);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = cells.get(`${cx + dx},${cy + dy}`);
          if (!bucket) continue;
          for (const [j, [px, py]] of bucket) {
            if (j !== i && Math.abs(px - x) <= STRETCH_GAP && Math.abs(py - y) <= STRETCH_GAP) {
              u.join(i, j);
            }
          }
        }
      }
      const key = `${cx},${cy}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push([i, [x, y]]);
    }
  }
  const roots = new Set();
  for (let i = 0; i < lines.length; i++) roots.add(u.find(i));
  return roots.size;
}

function readSource() {
  const plain = path.join(DATA, "bangladesh-waterways.geojson");
  if (fs.existsSync(plain)) {
    return JSON.parse(fs.readFileSync(plain, "utf-8"));
  }
  throw new Error("Missing data/bangladesh-waterways.geojson");
}

function prepareLine(coords) {
  const pts = [];
  for (const c of coords || []) {
    const q = [round5(c[0]), round5(c[1])];
    if (!pts.length || q[0] !== pts[pts.length - 1][0] || q[1] !== pts[pts.length - 1][1]) {
      pts.push(q);
    }
  }
  return pts.length >= 2 ? pts : null;
}

function commonest(values) {
  const counts = new Map();
  for (const v of values) {
    if (v) counts.set(v, (counts.get(v) || 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [v, cnt] of counts.entries()) {
    if (cnt > bestCount || (cnt === bestCount && v.length > best.length)) {
      best = v;
      bestCount = cnt;
    }
  }
  return best;
}

function loadWaterways() {
  const source = readSource();
  const rows = [];

  for (const f of source.features || []) {
    const p = f.properties || {};
    const geom = f.geometry || {};
    const cls = p.waterway_class || "other";
    if (!KEEP_CLASSES.has(cls)) continue;

    const rawTitle = [clean(p.name), clean(p.name_en), clean(p.name_bn)];
    const title = rawTitle.some(Boolean) ? rawTitle : null;
    if (NAMED_ONLY && !title) continue;

    const parts = geom.type === "MultiLineString" ? geom.coordinates : [geom.coordinates];
    for (const part of parts) {
      const coords = prepareLine(part);
      if (coords) {
        const lenKm = Math.round((Number(p.length_km) || 0) * 100) / 100;
        rows.push([p.osm_id, cls, title, lenKm, coords]);
      }
    }
  }

  const union = new UnionFind(rows.length);
  const seen = new Map();
  for (let i = 0; i < rows.length; i++) {
    const title = rows[i][2];
    if (!title) continue;
    const toks = new Set(title.map(fold).filter(Boolean));
    for (const tok of toks) {
      if (seen.has(tok)) {
        union.join(i, seen.get(tok));
      } else {
        seen.set(tok, i);
      }
    }
  }

  const members = new Map();
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][2]) {
      const root = union.find(i);
      if (!members.has(root)) members.set(root, []);
      members.get(root).push(i);
    }
  }

  const sortedRoots = Array.from(members.keys()).sort((a, b) => members.get(a)[0] - members.get(b)[0]);
  const groups = [];
  const groupOf = new Map();

  for (const idx of sortedRoots) {
    const ids = members.get(idx);
    const names = ids.map((i) => rows[i][2]);
    const key =
      commonest(names.map((t) => t[0])) ||
      commonest(names.map((t) => t[2])) ||
      commonest(names.map((t) => t[1]));

    const enCounts = new Map();
    const bnCounts = new Map();
    for (const t of names) {
      if (t[1]) enCounts.set(t[1], (enCounts.get(t[1]) || 0) + 1);
      if (t[2]) bnCounts.set(t[2], (bnCounts.get(t[2]) || 0) + 1);
    }
    const ens = Array.from(enCounts.keys()).sort((a, b) => enCounts.get(b) - enCounts.get(a) || a.localeCompare(b));
    const bns = Array.from(bnCounts.keys()).sort((a, b) => bnCounts.get(b) - bnCounts.get(a) || a.localeCompare(b));

    const bb = [180.0, 90.0, -180.0, -90.0];
    const clsCount = {};
    let km = 0;
    const lines = [];
    for (const i of ids) {
      km += rows[i][3];
      const cls = rows[i][1];
      clsCount[cls] = (clsCount[cls] || 0) + 1;
      lines.push(rows[i][4]);
      for (const [cx, cy] of rows[i][4]) {
        if (cx < bb[0]) bb[0] = cx;
        if (cy < bb[1]) bb[1] = cy;
        if (cx > bb[2]) bb[2] = cx;
        if (cy > bb[3]) bb[3] = cy;
      }
    }

    const sub =
      ens.length && ens[0] !== key
        ? ens[0]
        : bns.length && bns[0] !== key
          ? bns[0]
          : "";

    const baseHay = [key, ...ens, ...bns].join(" | ").toLowerCase();
    const extraAliases = [];
    for (const [needle, ...aliases] of SEARCH_ALIASES) {
      if (baseHay.includes(needle)) {
        extraAliases.push(...aliases);
      }
    }
    const hay = extraAliases.length ? `${baseHay} | ${extraAliases.join(" | ")}` : baseHay;

    const g = groups.length;
    const riverId = riverIdForNames([key, ...ens, ...bns]);
    groups.push({
      i: g,
      river_id: riverId,
      key,
      sub,
      en: ens,
      bn: bns,
      n: ids.length,
      km: Math.round(km * 100) / 100,
      cls: clsCount,
      bb,
      parts: countStretches(lines),
      hay,
    });
    for (const i of ids) groupOf.set(i, g);
  }

  const features = [];
  const counts = {};
  let named = 0;

  for (let i = 0; i < rows.length; i++) {
    const [osmId, cls, title, lengthKm, coords] = rows[i];
    counts[cls] = (counts[cls] || 0) + 1;
    const props = { osm_id: osmId, cls, len: lengthKm };
    if (title) {
      const [name, en, bn] = title;
      const gIdx = groupOf.get(i);
      props.g = gIdx;
      props.named = 1;
      if (groups[gIdx] && groups[gIdx].river_id) props.river_id = groups[gIdx].river_id;
      if (name) props.name = name;
      if (en) props.en = en;
      if (bn) props.bn = bn;
      const latin = en || name;
      if (latin && ASCII_RE.test(latin)) props.lbl = latin;
      named += 1;
    }
    features.push({
      type: "Feature",
      properties: props,
      geometry: { type: "LineString", coordinates: coords },
    });
  }

  return { features, groups, counts, named };
}

function publicGroup(grp) {
  return {
    i: grp.i,
    river_id: grp.river_id,
    key: grp.key,
    sub: grp.sub,
    en: grp.en,
    bn: grp.bn,
    n: grp.n,
    km: grp.km,
    cls: grp.cls,
    bb: grp.bb,
    parts: grp.parts,
  };
}

function sendEtagResponse(req, res, body, mimetype, etag, gz = null, cache = "no-cache") {
  const quoted = `"${etag}"`;
  res.set("ETag", quoted);
  res.set("Cache-Control", cache);
  res.set("Vary", "Accept-Encoding");

  if (req.headers["if-none-match"] === quoted) {
    return res.status(304).end();
  }
  const acceptEncoding = req.headers["accept-encoding"] || "";
  if (gz && acceptEncoding.includes("gzip")) {
    res.set("Content-Encoding", "gzip");
    res.type(mimetype);
    return res.send(gz);
  }
  res.type(mimetype);
  return res.send(body);
}

function createApp() {
  const app = express();

  const env = nunjucks.configure(TEMPLATES, {
    autoescape: true,
    express: app,
    noCache: false,
  });
  env.addGlobal("None", null);
  env.addGlobal("url_for", (endpoint, kwargs) => {
    if (endpoint === "static") {
      const fn = kwargs && kwargs.filename ? kwargs.filename : "";
      return `/static/${fn}`;
    }
    if (endpoint === "about") return "/about";
    return "/";
  });
  env.addFilter("comma", (n) => Number(n || 0).toLocaleString("en-US"));
  env.addFilter("tojson", (v) => new nunjucks.runtime.SafeString(JSON.stringify(v)));

  const store = loadWaterways();
  const geojsonBuf = Buffer.from(
    JSON.stringify({ type: "FeatureCollection", features: store.features }),
    "utf-8"
  );
  const geojsonGz = zlib.gzipSync(geojsonBuf, { level: 9 });
  const version = crypto.createHash("md5").update(geojsonBuf).digest("hex").slice(0, 12);

  const countriesBuf = fs.readFileSync(path.join(DATA, "countries.geojson"));
  const countriesTag = crypto.createHash("md5").update(countriesBuf).digest("hex").slice(0, 12);
  const total = store.features.length;
  let recordedMetrics = readRecordedMetrics();
  let satelliteRunning = false;

  app.use(express.json());
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    next();
  });

  app.use("/static", express.static(STATIC));

  app.get("/", (req, res) => {
    const layers = CLASSES
      .filter(([k]) => store.counts[k])
      .map(([k, label, colour, width]) => ({
        key: k,
        label,
        colour,
        width: Math.max(2, Math.round(width * 2)),
        count: store.counts[k],
      }));
    const config = {
      version,
      classes: CLASSES.map(([k, label, colour, width, minzoom]) => ({
        key: k,
        label,
        colour,
        width,
        minzoom,
      })),
    };
    res.render("index.html", {
      request: { endpoint: "index" },
      layers,
      total,
      named: store.named,
      config,
    });
  });

  app.get("/about", (req, res) => {
    const layers = CLASSES.map(([k, label]) => [label, store.counts[k] || 0]);
    res.render("about.html", {
      request: { endpoint: "about" },
      total,
      named: store.named,
      groups: store.groups.length,
      layers,
    });
  });

  app.get("/api/waterways.geojson", (req, res) => {
    const cache = req.query.v === version ? "public, max-age=31536000, immutable" : "no-cache";
    return sendEtagResponse(req, res, geojsonBuf, "application/geo+json", version, geojsonGz, cache);
  });

  app.get("/api/countries.geojson", (req, res) => {
    return sendEtagResponse(
      req,
      res,
      countriesBuf,
      "application/geo+json",
      countriesTag,
      null,
      "public, max-age=86400"
    );
  });

  app.get("/api/search", (req, res) => {
    const term = fold(String(req.query.q || "")).slice(0, 80);
    if (!term) return res.json([]);
    const starts = [];
    const inside = [];
    for (const grp of store.groups) {
      const pos = grp.hay.indexOf(term);
      if (pos < 0) continue;
      if (pos === 0 || grp.hay[pos - 1] === " " || grp.hay[pos - 1] === "|") {
        starts.push(grp);
      } else {
        inside.push(grp);
      }
    }
    const byCount = (a, b) => b.n - a.n || a.key.localeCompare(b.key);
    starts.sort(byCount);
    inside.sort(byCount);
    const ranked = starts.concat(inside).slice(0, 8);
    res.json(ranked.map(publicGroup));
  });

  app.get("/api/groups/:index", (req, res) => {
    if (!/^\d+$/.test(req.params.index)) {
      return res.status(404).end();
    }
    const index = Number(req.params.index);
    if (index < 0 || index >= store.groups.length) {
      return res.status(404).end();
    }
    return res.json(publicGroup(store.groups[index]));
  });

  app.get("/api/satellite/metrics", (req, res) => {
    res.json(recordedMetrics);
  });

  app.post("/api/satellite/run", async (req, res) => {
    if (satelliteRunning) {
      return res.status(409).json({ ok: false, error: "Satellite analysis is already running." });
    }
    const start = String((req.body && req.body.start) || "").trim();
    const end = String((req.body && req.body.end) || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return res.status(400).json({ ok: false, error: "Invalid Comparison Years date range." });
    }
    if (start < "2017-01-01" || end > "2026-11-30" || start >= end) {
      return res.status(400).json({ ok: false, error: "Dates must be between 01/01/2017 and 30/11/2026 with start before end." });
    }
    if (start.slice(0, 7) === end.slice(0, 7)) {
      return res.status(400).json({ ok: false, error: "Comparison Years must span different months." });
    }

    satelliteRunning = true;
    try {
      await runSatelliteAnalysis(start, end);
      recordedMetrics = readRecordedMetrics();
      return res.json({ ok: true, ...recordedMetrics });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err && err.message ? err.message : "Failed to run Earth Engine analysis.",
      });
    } finally {
      satelliteRunning = false;
    }
  });

  app.get("/glyphs/:fontstack/:rng.pbf", (req, res) => {
    const { fontstack, rng } = req.params;
    let data = Buffer.alloc(0);
    if (/^\d+-\d+$/.test(rng)) {
      const resolvedGlyphs = path.resolve(GLYPHS);
      const target = path.resolve(GLYPHS, fontstack, `${rng}.pbf`);
      if (target.startsWith(resolvedGlyphs + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile()) {
        data = fs.readFileSync(target);
      }
    }
    res.set("Cache-Control", "public, max-age=86400");
    res.type("application/x-protobuf");
    return res.send(data);
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = "0.0.0.0";
  const app = createApp();
  app.listen(port, host, () => {
    console.log(`Dying Rivers Map listening on http://${host}:${port}`);
  });
}

module.exports = { createApp };
