/* Dying Rivers Map: browser code. Plain JavaScript, only for the interactive map.
   Page structure comes from Flask/Jinja2 templates; data comes from the /api routes. */
(function () {
  "use strict";

  var CONFIG = JSON.parse(document.getElementById("app-config").textContent);
  var CLASSES = CONFIG.classes;
  var ORDER = CLASSES.map(function (c) { return c.key; });
  var BY_KEY = {};
  CLASSES.forEach(function (c) { BY_KEY[c.key] = c; });

  var BD_BOUNDS = [[88.0, 20.55], [92.7, 26.65]];
  var SEL = "#e07a1f";
  var NONE = -999;
  var ORIGIN = window.location.origin;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function label(cls) { return BY_KEY[cls] ? BY_KEY[cls].label : cls; }
  function fmtKm(k) { return k >= 100 ? Math.round(k).toLocaleString() + " km" : k.toFixed(k < 10 ? 2 : 1) + " km"; }
  function isBangla(s) { return /[^\x00-\x7f]/.test(s || ""); }

  /* ---------- background: Natural Earth countries served by Flask ---------- */
  var PLACE_LABELS = { type: "FeatureCollection", features: [
    ["BANGLADESH", 90.35, 23.85, "bd"], ["INDIA", 85.6, 23.2, "c"], ["MYANMAR", 95.4, 22.3, "c"],
    ["NEPAL", 85.0, 28.1, "c"], ["BHUTAN", 90.45, 27.45, "c"], ["CHINA", 93.2, 29.3, "c"],
    ["Bay of Bengal", 89.6, 20.2, "sea"]
  ].map(function (r) {
    return { type: "Feature", properties: { n: r[0], k: r[3] }, geometry: { type: "Point", coordinates: [r[1], r[2]] } };
  }) };

  function buildStyle(countries) {
    var bd = ["==", ["get", "bd"], 1], nb = ["==", ["get", "bd"], 0];
    return {
      version: 8,
      glyphs: ORIGIN + "/glyphs/{fontstack}/{range}.pbf",
      sources: { ne: { type: "geojson", data: countries }, places: { type: "geojson", data: PLACE_LABELS } },
      layers: [
        /* 1. ocean */
        { id: "ocean", type: "background", paint: { "background-color": "#d3e3ec" } },
        /* 2. land */
        { id: "land-neighbours", type: "fill", source: "ne", filter: nb, paint: { "fill-color": "#e6e4dd" } },
        { id: "land-bangladesh", type: "fill", source: "ne", filter: bd, paint: { "fill-color": "#dfe9cc" } },
        /* 3. boundaries */
        { id: "border-neighbours", type: "line", source: "ne", filter: nb, layout: { "line-join": "round" },
          paint: { "line-color": "#a7a59a", "line-width": ["interpolate", ["linear"], ["zoom"], 4, 0.5, 10, 1] } },
        { id: "border-bangladesh", type: "line", source: "ne", filter: bd, layout: { "line-join": "round" },
          paint: { "line-color": "#64765f", "line-width": ["interpolate", ["linear"], ["zoom"], 4, 1, 10, 1.8] } },
        { id: "place-labels", type: "symbol", source: "places", maxzoom: 8.5,
          layout: { "text-field": ["get", "n"], "text-font": ["Open Sans Regular"],
            "text-size": ["case", ["==", ["get", "k"], "bd"], 14, 12],
            "text-letter-spacing": ["case", ["==", ["get", "k"], "sea"], 0.35, 0.12] },
          paint: { "text-color": ["match", ["get", "k"], "bd", "#4d5f48", "sea", "#6d8ea4", "#8f8d83"],
            "text-halo-color": "rgba(255,255,255,0.65)", "text-halo-width": 1.2 } }
        /* 4 and 5 (waterways, labels, highlights) are added after the style loads */
      ]
    };
  }

  /* ---------- waterway layers ---------- */
  function lineLayer(id, filter, paint, minzoom) {
    var l = { id: id, type: "line", source: "ww", filter: filter,
      layout: { "line-join": "round", "line-cap": "round" }, paint: paint };
    if (minzoom) l.minzoom = minzoom;
    return l;
  }

  function addWaterways(map) {
    map.addSource("ww", { type: "geojson", data: ORIGIN + "/api/waterways.geojson?v=" + CONFIG.version, maxzoom: 13, tolerance: 0.4 });
    ORDER.slice().reverse().forEach(function (key) {
      var c = BY_KEY[key], w = c.width;
      map.addLayer(lineLayer("ww-" + key, ["==", ["get", "cls"], key], {
        "line-color": c.colour,
        "line-opacity": ["case", ["==", ["get", "named"], 1], 0.95, 0.5],
        "line-width": ["interpolate", ["linear"], ["zoom"], 5, w * 0.6, 10, w * 1.4, 14, w * 3.2]
      }, c.minzoom));
    });
    /* 5. interaction highlights and labels, above every waterway */
    map.addLayer(lineLayer("sel-group", ["==", ["get", "g"], NONE],
      { "line-color": SEL, "line-opacity": 0.6, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 2, 12, 5] }));
    map.addLayer(lineLayer("hover", ["==", ["get", "osm_id"], NONE],
      { "line-color": "#111418", "line-opacity": 0.45, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 3, 12, 6] }));
    map.addLayer(lineLayer("sel-feat", ["==", ["get", "osm_id"], NONE],
      { "line-color": SEL, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 3, 12, 6] }));
    map.addLayer({ id: "ww-labels", type: "symbol", source: "ww", minzoom: 10, filter: ["has", "lbl"],
      layout: { "symbol-placement": "line", "text-field": ["get", "lbl"], "text-font": ["Open Sans Regular"],
        "text-size": 11, "text-letter-spacing": 0.04 },
      paint: { "text-color": "#111418", "text-halo-color": "rgba(255,255,255,0.9)", "text-halo-width": 1.5 } });
  }

  /* ---------- state and DOM ---------- */
  var map = null;
  var hidden = {};          // class key -> true when switched off
  var namedOnly = false;
  var sel = null;           // { t: "feat", p: props } or { t: "group", G: group }
  var groupCache = {};
  var statusEl = $("#status");
  var coordText = "— hover the map —", hoverText = "", zoomText = "";

  function renderStatus() {
    statusEl.textContent = coordText + (zoomText ? "  ·  z" + zoomText : "") + (hoverText ? "  ·  " + hoverText : "");
  }

  /* ---------- information panel ---------- */
  var views = { empty: $("#view-empty"), feat: $("#view-feature"), group: $("#view-group") };

  function show(name) {
    Object.keys(views).forEach(function (k) { views[k].hidden = k !== name; });
  }
  function setField(view, name, value, node) {
    var el = $('[data-f="' + name + '"]', view);
    if (!el) return;
    el.textContent = "";
    if (node) { el.appendChild(node); el.classList.add("on"); return; }
    el.textContent = value || "—";
    el.classList.toggle("on", !!value);
  }
  function typesText(G) {
    return Object.keys(G.cls).sort(function (a, b) { return G.cls[b] - G.cls[a]; })
      .map(function (k) { return G.cls[k] + " " + label(k).toLowerCase(); }).join(", ");
  }

  var satelliteMetrics = { recorded: false, rivers: {} };

  function fmtPct(v) {
    if (v === null || v === undefined) return "";
    return (v > 0 ? "+" : "") + v + "%";
  }
  function fmtSigned(v, digits) {
    if (v === null || v === undefined) return "";
    var n = Number(v);
    return (n > 0 ? "+" : "") + n.toFixed(digits);
  }
  function fmtIsoShort(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return m ? (m[3] + "/" + m[2] + "/" + m[1]) : (iso || "");
  }
  function fmtIsoCompact(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return m ? (m[3] + "/" + m[2] + "/" + m[1].slice(2)) : (iso || "");
  }
  function fillSatellite(view, riverId) {
    var m = riverId && satelliteMetrics.rivers ? satelliteMetrics.rivers[riverId] : null;
    var noteEl = $('[data-f="sat_note"]', view);
    if (!m) {
      setField(view, "sat_period", "");
      setField(view, "sat_ndti", "");
      setField(view, "sat_area", "");
      setField(view, "sat_drying", "");
      if (noteEl) {
        noteEl.classList.remove("warn");
        noteEl.textContent = satelliteMetrics.recorded
          ? "No satellite record matched this river."
          : "Select dry-season Comparison Years (Nov–Feb) and click Run to record satellite metrics.";
      }
      return;
    }
    var p = m["1_pollution"] || {}, s = m["2_shrinking"] || {}, d = m["3_drying"] || {};
    var bp = m.baseline_window || satelliteMetrics.baseline_period;
    var rp = m.recent_window || satelliteMetrics.recent_period;
    var periodTxt = "";
    if (bp && rp) {
      periodTxt = fmtIsoCompact(bp[0]) + "–" + fmtIsoCompact(bp[1]) + " vs " + fmtIsoCompact(rp[0]) + "–" + fmtIsoCompact(rp[1]);
    } else if (satelliteMetrics.comparison_start && satelliteMetrics.comparison_end) {
      periodTxt = fmtIsoShort(satelliteMetrics.comparison_start) + " – " + fmtIsoShort(satelliteMetrics.comparison_end);
    }
    setField(view, "sat_period", periodTxt || "Recorded");

    var ndtiTxt = "";
    if (p.baseline_ndti != null && p.recent_ndti != null) {
      var baseNum = Number(p.baseline_ndti), recNum = Number(p.recent_ndti);
      var delta = p.ndti_delta != null ? Number(p.ndti_delta) : (recNum - baseNum);
      if (p.ndti_change_pct == null || p.ndti_sign_crossed || Math.abs(baseNum) < 0.1) {
        ndtiTxt = baseNum.toFixed(4) + " → " + recNum.toFixed(4) + " (" + fmtSigned(delta, 4) + ")";
      } else {
        ndtiTxt = baseNum.toFixed(4) + " → " + recNum.toFixed(4) + " (" + fmtSigned(delta, 4) + ", " + fmtPct(p.ndti_change_pct) + ")";
      }
    }
    setField(view, "sat_ndti", ndtiTxt);

    var areaTxt = (s.baseline_area_km2 != null && s.recent_area_km2 != null)
      ? (s.baseline_area_km2 + " → " + s.recent_area_km2 + " km²" + (s.water_area_change_pct != null ? " (" + fmtPct(s.water_area_change_pct) + ")" : ""))
      : "";
    setField(view, "sat_area", areaTxt);

    var dryTxt = "";
    if (d.mean_seasonal_months != null) {
      dryTxt = d.mean_seasonal_months + " mo/yr";
      if (d.corridor_water_seasonal_months != null) {
        dryTxt += " (corridor: " + d.corridor_water_seasonal_months + ")";
      }
    }
    setField(view, "sat_drying", dryTxt);

    if (noteEl) {
      if (satelliteMetrics.season_warning) {
        noteEl.classList.add("warn");
        noteEl.textContent = "Season warning: " +
          (satelliteMetrics.season_warning_message || "Dates fall outside Nov–Feb dry season.") +
          " (" + m.name + ", " + m.scale_m + " m channel mask).";
      } else if (s.floodplain_or_seasonal_flag) {
        noteEl.classList.add("warn");
        noteEl.textContent = "Note: Large water-area shift at uniform " + m.scale_m +
          " m scale may reflect seasonal water level or braiding (" + m.name + ").";
      } else {
        noteEl.classList.remove("warn");
        noteEl.textContent = "Uniform " + m.scale_m + " m channel-masked analysis (" + m.name + ", water-only NDTI & JRC).";
      }
    }
  }

  function fillFeature(p, G) {
    var v = views.feat;
    var title = p.name || p.bn || p.en || ("Unnamed " + label(p.cls).toLowerCase());
    var h2 = $('[data-f="title"]', v);
    h2.textContent = title;
    h2.className = p.name && isBangla(p.name) ? "bn" : "";
    setField(v, "type", label(p.cls));
    setField(v, "bn", p.bn);
    setField(v, "en", p.en);
    setField(v, "len", fmtKm(Number(p.len)));
    var a = document.createElement("a");
    a.href = "https://www.openstreetmap.org/way/" + p.osm_id;
    a.target = "_blank"; a.rel = "noopener"; a.textContent = String(p.osm_id);
    setField(v, "osm", null, a);
    setField(v, "source", "OpenStreetMap (ODbL)");
    setField(v, "same", G ? G.n + " · " + fmtKm(G.km) + " mapped" : (p.named ? "…" : ""));
    fillSatellite(v, p.river_id || (G && G.river_id));
    $('[data-f="note"]', v).textContent = p.named
      ? "This is a single OpenStreetMap line feature, not a complete river."
      : "This river line has no name in OpenStreetMap. It is a single line feature, not a complete river.";
    var btn = $("#show-all");
    if (G && G.n > 1) {
      btn.hidden = false;
      btn.textContent = "Show all " + G.n + " features with this name";
      btn.onclick = function () { chooseGroup(G); };
    } else {
      btn.hidden = true;
    }
  }

  function fillGroup(G) {
    var v = views.group;
    var h2 = $('[data-f="title"]', v);
    h2.textContent = G.key;
    h2.className = isBangla(G.key) ? "bn" : "";
    setField(v, "n", String(G.n));
    setField(v, "km", fmtKm(G.km));
    setField(v, "types", typesText(G));
    setField(v, "parts", G.parts > 1 ? G.parts + " (not connected end to end)" : "1");
    setField(v, "bn", G.bn.slice(0, 3).join(", "));
    setField(v, "en", G.en.slice(0, 3).join(", "));
    setField(v, "source", "OpenStreetMap (ODbL)");
    fillSatellite(v, G.river_id);
  }

  function getGroup(i) {
    if (groupCache[i]) return Promise.resolve(groupCache[i]);
    return fetch("/api/groups/" + i).then(function (r) {
      if (!r.ok) throw new Error("group " + i);
      return r.json();
    }).then(function (G) { groupCache[i] = G; return G; });
  }

  function applySelection() {
    var g = NONE, id = NONE;
    if (sel && sel.t === "group") g = sel.G.i;
    if (sel && sel.t === "feat") {
      id = sel.p.osm_id;
      g = sel.p.g >= 0 ? Number(sel.p.g) : NONE;
    }
    if (map.getLayer("sel-group")) {
      map.setFilter("sel-group", ["==", ["get", "g"], g]);
      map.setFilter("sel-feat", ["==", ["get", "osm_id"], id]);
    }
  }

  function selectFeature(p) {
    sel = { t: "feat", p: p };
    fillFeature(p, null);
    show("feat");
    applySelection();
    if (p.g >= 0) {
      var mine = sel;
      getGroup(Number(p.g)).then(function (G) { if (sel === mine) fillFeature(p, G); }).catch(function () {});
    }
  }

  function chooseGroup(G) {
    groupCache[G.i] = G;
    sel = { t: "group", G: G };
    fillGroup(G);
    show("group");
    applySelection();
    searchInput.value = "";
    closeResults();
    map.fitBounds([[G.bb[0], G.bb[1]], [G.bb[2], G.bb[3]]], { padding: 70, maxZoom: 12, duration: 800 });
  }

  function clearSelection() {
    sel = null;
    show("empty");
    applySelection();
  }
  Array.prototype.forEach.call(document.querySelectorAll(".btn.clear"), function (b) { b.addEventListener("click", clearSelection); });

  /* ---------- search (server-side, GET /api/search) ---------- */
  var searchInput = $("#search"), resultsEl = $("#results");
  var results = [], active = 0, searchSeq = 0, searchTimer = null;

  function closeResults() { resultsEl.hidden = true; resultsEl.textContent = ""; results = []; }

  function renderResults(term) {
    resultsEl.textContent = "";
    if (!results.length) {
      var e = document.createElement("div");
      e.className = "empty";
      e.textContent = "No named river matches “" + term + "”.";
      resultsEl.appendChild(e);
    }
    results.forEach(function (G, i) {
      var item = document.createElement("div");
      item.className = "item" + (i === active ? " on" : "");
      item.setAttribute("role", "option");
      var t = document.createElement("div");
      t.className = "t";
      t.appendChild(document.createTextNode(G.key));
      if (G.sub) { var s = document.createElement("small"); s.textContent = "  ·  " + G.sub; t.appendChild(s); }
      var d = document.createElement("div");
      d.className = "s";
      d.textContent = G.n + (G.n === 1 ? " feature" : " features") + " · " + fmtKm(G.km) + " · " +
        Object.keys(G.cls).map(function (k) { return label(k).toLowerCase(); }).join(", ");
      item.appendChild(t); item.appendChild(d);
      item.addEventListener("mousedown", function (ev) { ev.preventDefault(); chooseGroup(G); });
      resultsEl.appendChild(item);
    });
    resultsEl.hidden = false;
  }

  function runSearch() {
    var term = searchInput.value.trim();
    if (!term) { closeResults(); return; }
    var seq = ++searchSeq;
    fetch("/api/search?q=" + encodeURIComponent(term)).then(function (r) { return r.json(); }).then(function (rows) {
      if (seq !== searchSeq) return;           // a newer query has been sent
      results = rows; active = 0; renderResults(term);
    }).catch(function () {
      if (seq !== searchSeq) return;
      results = []; resultsEl.textContent = "";
      var e = document.createElement("div"); e.className = "empty"; e.textContent = "Search is unavailable right now.";
      resultsEl.appendChild(e); resultsEl.hidden = false;
    });
  }

  searchInput.addEventListener("input", function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 120);
  });
  searchInput.addEventListener("focus", function () { if (searchInput.value.trim()) runSearch(); });
  searchInput.addEventListener("blur", function () { setTimeout(function () { resultsEl.hidden = true; }, 150); });
  searchInput.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown") { e.preventDefault(); if (!results.length) return; active = Math.min(active + 1, results.length - 1); renderResults(searchInput.value.trim()); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (!results.length) return; active = Math.max(active - 1, 0); renderResults(searchInput.value.trim()); }
    else if (e.key === "Enter" && results[active]) chooseGroup(results[active]);
    else if (e.key === "Escape") { searchInput.value = ""; closeResults(); }
  });

  /* ---------- comparison years range (DD/MM/YYYY) + Run ---------- */
  var rangeBar = $("#comparison-years"), rangeStartEl = $("#range-start"), rangeEndEl = $("#range-end"),
      rangeHintEl = $("#range-hint"), rangeRunBtn = $("#range-run");
  function refreshSelectedSidebar() {
    if (!sel) return;
    if (sel.t === "group") fillGroup(sel.G);
    else if (sel.t === "feat") {
      var g = sel.p.g >= 0 ? groupCache[Number(sel.p.g)] : null;
      fillFeature(sel.p, g || null);
    }
  }
  fetch("/api/satellite/metrics").then(function (r) { return r.ok ? r.json() : null; }).then(function (m) {
    if (m && m.rivers) {
      satelliteMetrics = m;
      refreshSelectedSidebar();
    }
  }).catch(function () {});

  if (rangeStartEl && rangeEndEl) {
    var MIN_TIME = Date.UTC(2017, 0, 1);
    var MAX_TIME = Date.UTC(2026, 10, 30);
    var lastValid = { start: Date.UTC(2023, 0, 1), end: Date.UTC(2026, 10, 30) };

    function fmtDateDMY(ms) {
      var d = new Date(ms);
      var dd = String(d.getUTCDate()).padStart(2, "0");
      var mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      var yyyy = d.getUTCFullYear();
      return dd + "/" + mm + "/" + yyyy;
    }
    function fmtDateISO(ms) {
      var d = new Date(ms);
      var dd = String(d.getUTCDate()).padStart(2, "0");
      var mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      var yyyy = d.getUTCFullYear();
      return yyyy + "-" + mm + "-" + dd;
    }
    function parseDMY(str) {
      var m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((str || "").trim());
      if (!m) return null;
      var dd = Number(m[1]), mm = Number(m[2]), yyyy = Number(m[3]);
      if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
      var ms = Date.UTC(yyyy, mm - 1, dd);
      var check = new Date(ms);
      if (check.getUTCFullYear() !== yyyy || check.getUTCMonth() !== mm - 1 || check.getUTCDate() !== dd) return null;
      return ms;
    }
    function autoSlash(el) {
      var digits = el.value.replace(/\D/g, "").slice(0, 8);
      var out = digits;
      if (digits.length > 4) out = digits.slice(0, 2) + "/" + digits.slice(2, 4) + "/" + digits.slice(4);
      else if (digits.length > 2) out = digits.slice(0, 2) + "/" + digits.slice(2);
      if (el.value !== out) el.value = out;
    }
    function isDrySeasonMs(ms) {
      if (ms === null || ms === undefined) return true;
      var m = new Date(ms).getUTCMonth() + 1;
      return m === 11 || m === 12 || m === 1 || m === 2;
    }
    function seasonWarningFor(sMs, eMs) {
      if ((sMs !== null && !isDrySeasonMs(sMs)) || (eMs !== null && !isDrySeasonMs(eMs))) {
        return "Season reminder: Keep both dates in the dry season (Nov–Feb, e.g. 01/01/2023 – 30/11/2026) to avoid monsoon flooding distortion.";
      }
      return "";
    }
    function publishRange() {
      window.comparisonYears = {
        start: fmtDateDMY(lastValid.start),
        end: fmtDateDMY(lastValid.end),
        startISO: fmtDateISO(lastValid.start),
        endISO: fmtDateISO(lastValid.end)
      };
      document.dispatchEvent(new CustomEvent("comparison-years-change", { detail: window.comparisonYears }));
    }
    function setRangeNotice(msg, kind) {
      rangeBar.classList.toggle("invalid", kind === "error");
      rangeBar.classList.toggle("warn", kind === "warn");
      rangeHintEl.classList.toggle("ok", kind === "ok");
      rangeHintEl.classList.toggle("warn", kind === "warn");
      if (msg) { rangeHintEl.textContent = msg; rangeHintEl.hidden = false; }
      else { rangeHintEl.hidden = true; rangeHintEl.textContent = ""; }
    }
    function validateLive() {
      var sRaw = rangeStartEl.value.trim(), eRaw = rangeEndEl.value.trim();
      var sMs = sRaw.length === 10 ? parseDMY(sRaw) : null;
      var eMs = eRaw.length === 10 ? parseDMY(eRaw) : null;
      if ((sRaw.length === 10 && sMs === null) || (eRaw.length === 10 && eMs === null)) {
        setRangeNotice("Use valid DD/MM/YYYY dates.", "error");
        return false;
      }
      if ((sMs !== null && (sMs < MIN_TIME || sMs > MAX_TIME)) || (eMs !== null && (eMs < MIN_TIME || eMs > MAX_TIME))) {
        setRangeNotice("Dates must be between 01/01/2017 and 30/11/2026.", "error");
        return false;
      }
      if (sMs !== null && eMs !== null && sMs > eMs) {
        setRangeNotice("Start date must be on or before end date.", "error");
        return false;
      }
      var warnMsg = seasonWarningFor(sMs, eMs);
      setRangeNotice(warnMsg, warnMsg ? "warn" : "");
      if (sMs !== null && eMs !== null) {
        lastValid.start = sMs;
        lastValid.end = eMs;
        publishRange();
      }
      return true;
    }
    function commitRange(changedEl) {
      var sMs = parseDMY(rangeStartEl.value);
      var eMs = parseDMY(rangeEndEl.value);
      if (sMs === null) sMs = lastValid.start;
      if (eMs === null) eMs = lastValid.end;
      sMs = Math.max(MIN_TIME, Math.min(MAX_TIME, sMs));
      eMs = Math.max(MIN_TIME, Math.min(MAX_TIME, eMs));
      if (sMs > eMs) {
        if (changedEl === rangeStartEl) eMs = sMs;
        else sMs = eMs;
      }
      lastValid.start = sMs;
      lastValid.end = eMs;
      rangeStartEl.value = fmtDateDMY(sMs);
      rangeEndEl.value = fmtDateDMY(eMs);
      var warnMsg = seasonWarningFor(sMs, eMs);
      setRangeNotice(warnMsg, warnMsg ? "warn" : "");
      publishRange();
    }

    [rangeStartEl, rangeEndEl].forEach(function (el) {
      el.addEventListener("input", function () { autoSlash(el); validateLive(); });
      el.addEventListener("blur", function () { commitRange(el); });
      el.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") { commitRange(el); el.blur(); }
      });
    });
    if (rangeRunBtn) {
      rangeRunBtn.addEventListener("click", function () {
        commitRange(rangeEndEl);
        var startISO = fmtDateISO(lastValid.start);
        var endISO = fmtDateISO(lastValid.end);
        if (startISO.slice(0, 7) === endISO.slice(0, 7)) {
          setRangeNotice("Change months so start and end fall in different months.", "error");
          return;
        }
        rangeRunBtn.disabled = true;
        rangeRunBtn.textContent = "Running…";
        setRangeNotice("Querying Google Earth Engine…", "ok");
        fetch("/api/satellite/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ start: startISO, end: endISO })
        }).then(function (r) {
          return r.json().then(function (body) { return { ok: r.ok, body: body }; });
        }).then(function (res) {
          if (!res.ok || !res.body.ok) {
            setRangeNotice((res.body && res.body.error) || "Failed to run satellite_test_data.py.", "error");
            return;
          }
          satelliteMetrics = res.body;
          refreshSelectedSidebar();
          if (res.body.season_warning) {
            setRangeNotice(
              "Recorded with season warning: dates fall outside Nov–Feb dry season (monsoon bias possible).",
              "warn"
            );
          } else {
            setRangeNotice("Recorded dry-season metrics for " + fmtDateDMY(lastValid.start) + " – " + fmtDateDMY(lastValid.end) + ".", "ok");
          }
        }).catch(function (err) {
          setRangeNotice("Failed to run satellite_test_data.py: " + err.message, "error");
        }).finally(function () {
          rangeRunBtn.disabled = false;
          rangeRunBtn.textContent = "Run";
        });
      });
    }
    publishRange();
    validateLive();
  }

  /* ---------- layer panel ---------- */
  function applyLayerState() {
    ORDER.forEach(function (key) {
      var id = "ww-" + key;
      if (!map.getLayer(id)) return;
      map.setLayoutProperty(id, "visibility", hidden[key] ? "none" : "visible");
      var f = ["==", ["get", "cls"], key];
      map.setFilter(id, namedOnly ? ["all", f, ["==", ["get", "named"], 1]] : f);
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll("input[data-cls]"), function (box) {
    box.addEventListener("change", function () { hidden[box.dataset.cls] = !box.checked; if (map) applyLayerState(); });
  });
  var namedBox = $("#named-only");
  if (namedBox) namedBox.addEventListener("change", function () { namedOnly = namedBox.checked; if (map) applyLayerState(); });
  $("#layers-toggle").addEventListener("click", function () {
    var body = $("#layers-body"), open = body.hidden;
    body.hidden = !open;
    $("#layers-toggle").setAttribute("aria-expanded", String(open));
    $("#layers-caret").textContent = open ? "▾" : "▸";
  });
  if (window.innerWidth <= 900) { $("#layers-body").hidden = true; $("#layers-toggle").setAttribute("aria-expanded", "false"); $("#layers-caret").textContent = "▸"; }

  /* ---------- map ---------- */
  function pick(pt, r) {
    var ls = ORDER.map(function (k) { return "ww-" + k; }).filter(function (id) { return map.getLayer(id); });
    if (!ls.length) return null;
    var fs = map.queryRenderedFeatures([[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]], { layers: ls });
    if (!fs.length) return null;
    var named = fs.filter(function (f) { return f.properties.named === 1 || f.properties.named === "1"; });
    return (named[0] || fs[0]).properties;
  }

  function startMap(countries) {
    map = new maplibregl.Map({
      container: "map", style: buildStyle(countries), bounds: BD_BOUNDS, fitBoundsOptions: { padding: 24 },
      maxBounds: [[84, 17], [97, 30]], minZoom: 4.5, attributionControl: false
    });

    map.on("style.load", function () {
      addWaterways(map);
      applyLayerState();
      applySelection();
    });
    map.on("sourcedata", function (e) {
      if (e.sourceId === "ww" && e.isSourceLoaded && statusEl.dataset.ready !== "1") {
        statusEl.dataset.ready = "1"; renderStatus();
      }
    });
    map.on("error", function (e) {
      if (e && e.sourceId === "ww") { coordText = "Waterway data could not be loaded"; renderStatus(); }
    });
    map.on("zoom", function () { zoomText = map.getZoom().toFixed(1); renderStatus(); });

    var moveEvent = null, hoverId = NONE;
    function onMove() {
      var ev = moveEvent; moveEvent = null;
      if (!ev) return;
      coordText = ev.lngLat.lat.toFixed(4) + "°N  " + ev.lngLat.lng.toFixed(4) + "°E";
      var p = pick(ev.point, 4), id = p ? p.osm_id : NONE;
      map.getCanvas().style.cursor = p ? "pointer" : "";
      if (id !== hoverId && map.getLayer("hover")) { hoverId = id; map.setFilter("hover", ["==", ["get", "osm_id"], id]); }
      hoverText = p ? (p.name || p.en || p.bn || "Unnamed " + label(p.cls).toLowerCase()) : "";
      renderStatus();
    }
    map.on("mousemove", function (ev) {            // at most one hit-test per animation frame
      var idle = !moveEvent; moveEvent = ev;
      if (idle) requestAnimationFrame(onMove);
    });
    map.on("mouseout", function () {
      moveEvent = null; coordText = "— hover the map —"; hoverText = "";
      if (hoverId !== NONE && map.getLayer("hover")) { hoverId = NONE; map.setFilter("hover", ["==", ["get", "osm_id"], NONE]); }
      renderStatus();
    });
    map.on("click", function (ev) {
      var p = pick(ev.point, 5);
      if (p) selectFeature(p); else clearSelection();
    });

    $("#zoom-in").addEventListener("click", function () { map.zoomIn(); });
    $("#zoom-out").addEventListener("click", function () { map.zoomOut(); });
    $("#zoom-reset").addEventListener("click", function () { map.fitBounds(BD_BOUNDS, { padding: 24, duration: 700 }); });
    if (window.ResizeObserver) new ResizeObserver(function () { map.resize(); }).observe($("#map"));
    renderStatus();
  }

  fetch("/api/countries.geojson").then(function (r) { return r.json(); })
    .then(startMap)
    .catch(function (err) { statusEl.textContent = "Map could not be started: " + err.message; });
})();
