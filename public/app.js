"use strict";

const RAW_MAX_SPAN = 4 * 86400; // show raw readings up to this visible span
const MAX_BUCKETS = 800; // otherwise pick the smallest step giving at most this many buckets
const LANE_HEIGHT = 14;

const el = document.getElementById("chart");
const statusEl = document.getElementById("status");
const STEPS = [0, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400];
const SYNC_OVERLAP = 120; // re-read this many seconds of received_at: covers writes that commit out of order
let chart, meta, thermostats, loaded = null;
const lines = {}; // sensor id -> { data: [[t,c,s,h]...], step }
const OVERVIEW_ID = "outside"; // sensor drawn as the sparkline in the pan slider
const OVERVIEW_BUCKETS = 400;
const overview = { data: [], step: 0 };

// How thermostat readings are drawn: "smooth" (de-quantized, see dequantize), "raw" (as reported), or
// "both" (de-quantized, with the reported values under it as a thin step line while readings are shown
// one by one). Kept in localStorage.
const SMOOTHING_MODES = ["smooth", "raw", "both"];
let smoothing = SMOOTHING_MODES.includes(localStorage.getItem("smoothing")) ? localStorage.getItem("smoothing") : "smooth";

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function theme() {
  const palette = css("--series").split(/\s+/);
  const colors = {};
  thermostats.forEach((s, i) => (colors[s.id] = s.color || palette[i % palette.length]));
  for (const s of meta.sensors) if (s.kind === "weather") colors[s.id] = s.color || css("--outside");
  return { colors, text: css("--text-primary"), text2: css("--text-secondary"), grid: css("--grid"), surface: css("--surface-1") };
}

const label = (s) => s.name || s.id;

// ---------- data shaping ----------

function gapFor(sensor, step) {
  return step === 0 ? sensor.gap : Math.max(sensor.gap, 1.5 * step);
}

// [[t, value]] in ms, with a null inserted wherever readings are further apart than the gap
function lineData(rows, col, gap) {
  const out = [];
  let prev = null;
  for (const r of rows) {
    // break at the last reading's own time, so step lines don't extend into the gap
    if (prev !== null && r[0] - prev > gap) out.push([prev * 1000, null]);
    out.push([r[0] * 1000, r[col]]);
    prev = r[0];
  }
  return out;
}

// Like lineData, but as a step line that changes value halfway between readings. The steps are built here
// because ECharts' own step: "middle" also steps halfway between the null at a break and the next reading,
// drawing that reading's value back into the gap.
function stepLineData(rows, col, gap) {
  const out = [];
  let prev = null;
  for (const r of rows) {
    if (prev !== null) {
      if (r[0] - prev[0] > gap) out.push([prev[0] * 1000, null]);
      else {
        const mid = ((prev[0] + r[0]) / 2) * 1000;
        out.push([mid, prev[col]], [mid, r[col]]);
      }
    }
    out.push([r[0] * 1000, r[col]]);
    prev = r;
  }
  return out;
}

// The set temperature: flat segments only, without the risers between them. A setting holds from its
// reading to the next one, and the line breaks where it changes and at gaps, like lineData.
function setLineData(rows, col, gap) {
  const out = [];
  let prev = null;
  for (const r of rows) {
    if (prev !== null) {
      if (r[0] - prev[0] > gap) out.push([prev[0] * 1000, null]);
      else if (r[col] !== prev[col]) out.push([r[0] * 1000, prev[col]], [r[0] * 1000, null]);
    }
    out.push([r[0] * 1000, r[col]]);
    prev = r;
  }
  return out;
}

// heating lane rectangles: [startMs, endMs, laneIndex, opacity]
function laneData(rows, lane, gap, step) {
  const out = [];
  if (step > 0) {
    for (const r of rows) if (r[3] > 0) out.push([r[0] * 1000, (r[0] + step) * 1000, lane, 0.15 + 0.85 * r[3]]);
    return out;
  }
  // A raw reading's heating state holds until the next reading. The last reading before a break (or before
  // the end of the data) stops the bar, like the lines; only the newest reading, if it is recent, holds
  // up to now.
  const now = Date.now() / 1000;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][3] !== 1) continue;
    const t = rows[i][0];
    const next = i + 1 < rows.length ? rows[i + 1][0] : now;
    const end = next - t <= gap ? next : t;
    const last = out[out.length - 1];
    if (last && last[1] === t * 1000) last[1] = end * 1000;
    else out.push([t * 1000, end * 1000, lane, 1]);
  }
  return out;
}

// ---------- de-quantizing ----------
//
// The thermostats report in steps of 0.5 °C. A reading of 20 means "somewhere in [19.75, 20.25]", not
// "exactly 20", so a temperature sitting near a bucket edge makes the raw line bounce between two values.
// Instead of the reported values we draw the taut string: the shortest line that passes through every
// reading's bucket. It
// - keeps every reading in its bucket, so the drawn value rounds to the reported one;
// - is straight wherever the buckets allow, and bends only where a bucket edge forces it to;
// - draws readings that flicker between two values (20, 20.5, 20, 20.5, …) as a flat line on the edge
//   the two buckets share (20.25);
// - runs steadily down (or up) through a staircase of levels, never the wrong way, since any detour
//   would make it longer;
// - needs no tuning, and takes linear time, so it is computed once for the whole history.
// (Smoother curves were tried and rejected: with 3-minute readings the buckets force sharp bends at
// sudden changes, and every smooth curve through the buckets traded those for flat plateaus or
// overshoots.)
//
// Only thermostats are de-quantized. The outside temperature is a weather model's, reported to 0.1 °C,
// and is drawn as reported.

// candidate step sizes, coarsest first
const QUANTA = [1, 0.5, 0.25, 0.2, 0.1];

// The step size a sensor reports in: the coarsest candidate that every reading is a multiple of.
// 0 (draw as reported) if there are too few readings to tell, or none fits.
function quantum(rows) {
  const values = rows.map((r) => r[1]).filter((v) => v != null);
  if (values.length < 20) return 0;
  const isMultiple = (v, q) => Math.abs(v / q - Math.round(v / q)) < 1e-6;
  return QUANTA.find((q) => values.every((v) => isMultiple(v, q))) ?? 0;
}

// Points are [t, y] pairs.
const slope = (a, b) => (b[1] - a[1]) / (b[0] - a[0]);

// Shortest path through the vertical windows lo[i] ≤ y ≤ hi[i] at times t[i] (strictly increasing).
// Returns the path's value at each t[i].
//
// This is the "funnel" algorithm for a shortest path in a corridor. The path found so far ends at
// the apex. From there, two chains of window ends are kept:
// - ceil: tops of windows. The path can only bend upwards (∨) around a top, so these slopes rise.
// - floor: bottoms of windows. The path can only bend downwards (∧) around a bottom, so these slopes fall.
// A new top that is below the floor chain (as seen from the apex) means the path has to bend down around
// the floor points in the way: they become fixed and the apex moves past them. A new bottom above the ceil
// chain is the mirror case.
//
// The two ends are left free. A curve with free ends that minimizes length (or any convex function of
// its slope) runs flat at each end, until it first touches a window edge. That is done here with two
// fixed extra points FAR outside each end, so the end segments are flat to within (bucket width) ×
// (distance to the first contact) / FAR, which is negligible.
function tautString(t, lo, hi) {
  const n = t.length;
  if (n === 1) return [(lo[0] + hi[0]) / 2];

  const FAR = 1e9; // seconds
  const first = (lo[0] + hi[0]) / 2, last = (lo[n - 1] + hi[n - 1]) / 2;
  const T = [t[0] - FAR, ...t, t[n - 1] + FAR];
  const LO = [first, ...lo, last];
  const HI = [first, ...hi, last];

  const path = [[T[0], LO[0]]];
  let apex = path[0];
  let ceil = [], floor = [];

  // Add point p to the end of a chain, first dropping the points it makes unnecessary.
  // keeps(slopeToP, slopeToLast) says whether the chain's last point still makes a bend.
  const extend = (chain, p, keeps) => {
    while (chain.length) {
      const before = chain.length > 1 ? chain[chain.length - 2] : apex;
      if (keeps(slope(before, p), slope(before, chain[chain.length - 1]))) break;
      chain.pop();
    }
    chain.push(p);
  };

  for (let i = 1; i < T.length; i++) {
    const top = [T[i], HI[i]], bottom = [T[i], LO[i]];

    if (floor.length && slope(apex, top) <= slope(apex, floor[0])) {
      // the top is under the floor chain: the path goes over those floor points, which become fixed
      while (floor.length && slope(apex, top) <= slope(apex, floor[0])) path.push((apex = floor.shift()));
      ceil = [top];
    } else {
      extend(ceil, top, (toP, toLast) => toP > toLast);
    }

    if (ceil.length && slope(apex, bottom) >= slope(apex, ceil[0])) {
      // the bottom is over the ceil chain: the path goes under those ceil points, which become fixed
      while (ceil.length && slope(apex, bottom) >= slope(apex, ceil[0])) path.push((apex = ceil.shift()));
      floor = [bottom];
    } else {
      extend(floor, bottom, (toP, toLast) => toP < toLast);
    }
  }
  // The last window is a single point, so both chains end at it, and the rest of the path is straight.
  path.push([T[T.length - 1], LO[LO.length - 1]]);

  // Read the path's value off at each reading.
  const out = new Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    while (path[k + 1][0] < t[i]) k++;
    const y = path[k][1] + slope(path[k], path[k + 1]) * (t[i] - path[k][0]);
    out[i] = Math.min(hi[i], Math.max(lo[i], y)); // only rounding error can put it outside
  }
  return out;
}

// Raw rows [[ts, current, set, heating]] → [[ts, fitted, set, heating, reported]], with `current`
// fitted by the taut string through buckets of width q. Each stretch of readings that the chart draws
// as one line (split at gaps longer than `gap` and at missing values) is fitted on its own.
// With q = 0 the values are kept as reported.
function dequantize(rows, q, gap) {
  const out = rows.map((r) => [r[0], r[1], r[2], r[3], r[1]]);
  if (!q) return out;

  const fitStretch = (from, to) => {
    if (to <= from) return;
    const t = [], lo = [], hi = [];
    for (let i = from; i < to; i++) {
      t.push(out[i][0]);
      lo.push(out[i][4] - q / 2);
      hi.push(out[i][4] + q / 2);
    }
    tautString(t, lo, hi).forEach((y, j) => (out[from + j][1] = y));
  };

  let start = 0;
  for (let i = 0; i <= out.length; i++) {
    const breaks = i === out.length || out[i][4] == null || (i > 0 && out[i][0] - out[i - 1][0] > gap);
    if (!breaks) continue;
    fitStretch(start, i);
    start = out[i]?.[4] == null ? i + 1 : i; // a missing value belongs to neither stretch
  }
  return out;
}

// ---------- chart ----------

function buildOption() {
  const th = theme();
  const laneBlock = thermostats.length * LANE_HEIGHT + 8;
  const axisCommon = {
    axisLine: { lineStyle: { color: th.grid } },
    axisTick: { lineStyle: { color: th.grid } },
    axisLabel: { color: th.text2 },
    splitLine: { lineStyle: { color: th.grid } },
  };
  const series = [{
    // hidden; only feeds the slider's sparkline (data shadow), which uses the first series
    id: "overview", type: "line", xAxisIndex: 0, yAxisIndex: 0, silent: true, showSymbol: false,
    lineStyle: { opacity: 0 }, itemStyle: { opacity: 0 }, emphasis: { disabled: true }, z: 0,
    data: lineData(overview.data, 1, gapFor(overviewSensor(), overview.step)),
  }];
  for (const s of meta.sensors) {
    const color = th.colors[s.id];
    series.push({
      id: `c:${s.id}`, name: label(s), type: "line", xAxisIndex: 0, yAxisIndex: 0,
      showSymbol: false, symbolSize: 8, connectNulls: false,
      lineStyle: { width: 2, color }, itemStyle: { color }, emphasis: { disabled: true }, data: [],
    });
    if (s.kind !== "thermostat") continue;
    series.push({
      // the readings as reported, under the de-quantized line (smoothing "both", raw resolution only)
      id: `r:${s.id}`, name: label(s), type: "line", xAxisIndex: 0, yAxisIndex: 0, // steps: see stepLineData
      showSymbol: false, connectNulls: false, silent: true, z: 1,
      lineStyle: { width: 1, color, opacity: 0.55 }, itemStyle: { color }, emphasis: { disabled: true }, data: [],
    });
    series.push({
      id: `s:${s.id}`, name: label(s), type: "line", xAxisIndex: 0, yAxisIndex: 0, // segments: see setLineData
      showSymbol: false, connectNulls: false,
      lineStyle: { width: 1.5, type: "dashed", color }, itemStyle: { color }, emphasis: { disabled: true }, data: [],
    });
    series.push({
      id: `h:${s.id}`, name: label(s), type: "custom", xAxisIndex: 1, yAxisIndex: 1,
      encode: { x: [0, 1], y: 2 }, silent: true, data: [],
      renderItem(params, api) {
        const a = api.coord([api.value(0), api.value(2)]);
        const b = api.coord([api.value(1), api.value(2)]);
        const h = api.size([0, 1])[1] * 0.7;
        const shape = echarts.graphic.clipRectByRect(
          { x: a[0], y: a[1] - h / 2, width: Math.max(b[0] - a[0], 1), height: h },
          params.coordSys,
        );
        return shape && { type: "rect", shape, style: { fill: color, opacity: api.value(3) } };
      },
    });
  }

  const [x0, x1] = extent();
  const xMin = x0 * 1000;
  const xMax = Math.max(x1, Date.now() / 1000) * 1000;
  return {
    animation: false,
    backgroundColor: th.surface,
    textStyle: { color: th.text },
    legend: {
      top: 4, left: 56, textStyle: { color: th.text }, icon: "roundRect", itemHeight: 4, itemWidth: 16,
      data: meta.sensors.map(label),
    },
    tooltip: {
      trigger: "axis", axisPointer: { type: "line", link: [{ xAxisIndex: "all" }], lineStyle: { color: th.text2 } },
      backgroundColor: th.surface, borderColor: th.grid, textStyle: { color: th.text },
      formatter: tooltip,
    },
    axisPointer: { link: [{ xAxisIndex: "all" }] },
    grid: [
      { left: 56, right: 24, top: 36, bottom: 64 + laneBlock + 8 },
      { left: 56, right: 24, height: laneBlock - 8, bottom: 64 },
    ],
    xAxis: [
      { type: "time", gridIndex: 0, min: xMin, max: xMax, ...axisCommon, axisLabel: { show: false }, axisTick: { show: false } },
      { type: "time", gridIndex: 1, min: xMin, max: xMax, ...axisCommon, splitLine: { show: false } },
    ],
    yAxis: [
      { type: "value", gridIndex: 0, scale: true, ...axisCommon, axisLabel: { color: th.text2, formatter: "{value} °C" } },
      {
        type: "category", gridIndex: 1, inverse: true, data: thermostats.map(label),
        axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: { show: thermostats.length > 1, color: th.text2, fontSize: 10 },
      },
    ],
    dataZoom: [
      { type: "inside", xAxisIndex: [0, 1], filterMode: "none" },
      {
        type: "slider", xAxisIndex: [0, 1], filterMode: "none", bottom: 12, height: 22,
        textStyle: { color: th.text2 }, borderColor: th.grid, showDataShadow: true,
        dataBackground: {
          lineStyle: { color: th.text2, opacity: 0.6, width: 1 },
          areaStyle: { color: th.text2, opacity: 0.12 },
        },
        selectedDataBackground: {
          lineStyle: { color: th.text, opacity: 0.8, width: 1 },
          areaStyle: { color: th.text2, opacity: 0.2 },
        },
        labelFormatter: (v) => echarts.time.format(v, "{yyyy}-{MM}-{dd} {HH}:{mm}", false),
      },
    ],
    series,
  };
}

const fmtT = (v) => (v == null ? "–" : `${v.toFixed(1)} °C`);

// the reading in effect at time t (if any), searched in the loaded rows
function at(id, tSec) {
  const L = lines[id];
  if (!L) return null;
  const rows = L.data;
  let lo = 0, hi = rows.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] <= tSec) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (best < 0) return null;
  const s = meta.sensors.find((x) => x.id === id);
  const reach = L.step > 0 ? L.step : gapFor(s, 0);
  return tSec - rows[best][0] <= reach ? rows[best] : null;
}

function tooltip(params) {
  const p = Array.isArray(params) ? params[0] : params;
  if (!p) return "";
  const tSec = p.axisValue / 1000;
  const th = theme();
  const selected = chart.getOption().legend[0].selected || {};
  const step = lines[meta.sensors[0]?.id]?.step ?? 0;
  const when = echarts.time.format(p.axisValue, "{yyyy}-{MM}-{dd} {HH}:{mm}", false);
  let html = `<div style="font-weight:600;margin-bottom:4px">${when}${step ? ` <span style="font-weight:400;opacity:.7">(${step / 3600 >= 1 ? step / 3600 + " h" : step / 60 + " min"} avg)</span>` : ""}</div>`;
  for (const s of meta.sensors) {
    if (selected[label(s)] === false) continue;
    const r = at(s.id, tSec);
    const dot = `<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${th.colors[s.id]};margin-right:6px"></span>`;
    let v = "offline";
    if (r) {
      v = fmtT(r[1]);
      // raw rows carry the value as reported after the fitted one (see dequantize)
      if (r[4] != null && fmtT(r[4]) !== v) v += ` <span style="opacity:.7">(reported ${fmtT(r[4])})</span>`;
      if (s.kind === "thermostat") {
        v += ` · set ${fmtT(r[2])}`;
        if (r[3] != null) v += step ? ` · heating ${Math.round(r[3] * 100)}%` : r[3] ? " · heating" : "";
      }
    }
    html += `<div>${dot}${label(s)}: ${v}</div>`;
  }
  return html;
}

function applyData() {
  const updates = [];
  thermostats.forEach((s, lane) => {
    const L = lines[s.id] || { data: [], step: 0 };
    const gap = gapFor(s, L.step);
    updates.push({ id: `s:${s.id}`, data: setLineData(L.data, 2, gap) });
    updates.push({ id: `h:${s.id}`, data: laneData(L.data, lane, gap, L.step) });
    updates.push({ id: `r:${s.id}`, data: showReported(L) ? stepLineData(L.data, 4, gap) : [] });
  });
  for (const s of meta.sensors) {
    const L = lines[s.id] || { data: [], step: 0 };
    updates.push({ id: `c:${s.id}`, data: lineData(L.data, 1, gapFor(s, L.step)) });
  }
  chart.setOption({ series: updates });
  fitY();
}

// whether to draw the reported values under the de-quantized line (only raw rows carry them)
const showReported = (L) => smoothing === "both" && L.step === 0;

// fit the temperature axis to what's visible (dataZoom with filterMode "none" doesn't)
function fitY() {
  const [s, e] = visible();
  const selected = chart.getOption().legend[0].selected || {};
  let lo = Infinity, hi = -Infinity;
  for (const sen of meta.sensors) {
    if (selected[label(sen)] === false) continue;
    for (const r of lines[sen.id]?.data || []) {
      if (r[0] < s || r[0] > e) continue;
      const th = sen.kind === "thermostat";
      for (const v of [r[1], th ? r[2] : null, th && showReported(lines[sen.id]) ? r[4] : null]) {
        if (v == null) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
  }
  if (lo === Infinity) return chart.setOption({ yAxis: [{ min: null, max: null }] });
  const pad = Math.max((hi - lo) * 0.08, 0.5);
  chart.setOption({ yAxis: [{ min: Math.floor(lo - pad), max: Math.ceil(hi + pad) }] });
}

// visible window in unix seconds
function visible() {
  const o = chart.getOption();
  const dz = o.dataZoom[0];
  const min = o.xAxis[0].min, max = o.xAxis[0].max;
  return [(min + ((max - min) * dz.start) / 100) / 1000, (min + ((max - min) * dz.end) / 100) / 1000];
}

const overviewSensor = () => meta.sensors.find((s) => s.id === OVERVIEW_ID) || { gap: 3600 };

// ---------- local copy of the readings ----------
// All readings are kept in IndexedDB and in memory (id -> [[ts, current, set, heating]] sorted by ts).
// /api/sync sends only rows stored on the server after our cursor, so a page open costs one small request.
// Add ?resync to the URL to drop the local copy and download everything again.

const raw = {};
const aggMemo = new Map(); // `${id}|${step}` -> bucketed rows; cleared when data changes
let cursor = null; // [received_at, sensor_id, ts] of the last synced row
let idb = null;

const idbReq = (r) => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
const idbDone = (tx) =>
  new Promise((res, rej) => ((tx.oncomplete = res), (tx.onerror = tx.onabort = () => rej(tx.error))));

async function idbOpen() {
  if (!window.indexedDB) return null;
  try {
    if (new URLSearchParams(location.search).has("resync")) await idbReq(indexedDB.deleteDatabase("thermo"));
    const req = indexedDB.open("thermo", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("readings", { keyPath: ["s", "t"] });
      req.result.createObjectStore("meta");
    };
    return await idbReq(req);
  } catch (err) {
    console.warn("IndexedDB unavailable, keeping data in memory only", err);
    return null;
  }
}

async function loadLocal() {
  if (!idb) return;
  const tx = idb.transaction(["readings", "meta"]);
  const [rows, cur, sensors] = await Promise.all([
    idbReq(tx.objectStore("readings").getAll()), // in key order: by sensor, then ts
    idbReq(tx.objectStore("meta").get("cursor")),
    idbReq(tx.objectStore("meta").get("sensors")),
  ]);
  for (const r of rows) (raw[r.s] ||= []).push([r.t, r.c, r.p, r.h]);
  cursor = cur ?? null;
  return sensors;
}

// insert or replace rows [[sensor, ts, current, set, heating]] in the in-memory arrays
function merge(rows) {
  for (const [id, t, c, p, h] of rows) {
    const arr = (raw[id] ||= []);
    const row = [t, c, p, h];
    if (!arr.length || t > arr[arr.length - 1][0]) {
      arr.push(row);
      continue;
    }
    const i = lowerBound(arr, t);
    if (arr[i]?.[0] === t) arr[i] = row;
    else arr.splice(i, 0, row);
  }
  if (rows.length) aggMemo.clear();
}

async function persist(rows, cur) {
  if (!idb) return;
  const tx = idb.transaction(["readings", "meta"], "readwrite");
  const st = tx.objectStore("readings");
  for (const [s, t, c, p, h] of rows) st.put({ s, t, c, p, h });
  tx.objectStore("meta").put(cur, "cursor");
  await idbDone(tx);
}

// pull everything new from the server; returns the ids of the sensors that rows were received for
async function sync() {
  let total = 0;
  const sensorIds = new Set();
  // the first page re-reads a little before the cursor; later pages follow the server's cursor exactly
  let q = cursor ? { r: cursor[0] - SYNC_OVERLAP, s: "", t: -1 } : {};
  for (;;) {
    const r = await fetch(`/api/sync?${new URLSearchParams(q)}`);
    if (!r.ok) throw new Error(`sync: HTTP ${r.status}`);
    const body = await r.json();
    merge(body.rows);
    // never move the cursor backwards (the overlap page can end before it)
    if (!cursor || body.cursor[0] > cursor[0] || (body.cursor[0] === cursor[0] && body.rows.length)) cursor = body.cursor;
    await persist(body.rows, cursor);
    total += body.rows.length;
    for (const [id] of body.rows) sensorIds.add(id);
    if (!body.more) return sensorIds;
    q = { r: body.cursor[0], s: body.cursor[1], t: body.cursor[2] };
    statusEl.textContent = `syncing… ${total} rows`;
  }
}

// ---------- views of the local copy ----------

function lowerBound(arr, t) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function extent() {
  let lo = Infinity, hi = -Infinity;
  for (const arr of Object.values(raw)) {
    if (!arr.length) continue;
    lo = Math.min(lo, arr[0][0]);
    hi = Math.max(hi, arr[arr.length - 1][0]);
  }
  return lo === Infinity ? null : [lo, hi];
}

// A sensor's whole history at a resolution:
// - step 0: the readings, de-quantized [[ts, fitted, set, heating, reported]] (see dequantize)
// - otherwise bucket averages of those [[bucketStart, current, set, heatingShare]]. Averaging the fitted
//   values rather than the reported ones keeps the dithering out of the averages too.
function rowsAt(id, step) {
  const key = `${id}|${step}`;
  if (aggMemo.has(key)) return aggMemo.get(key);
  if (step === 0) {
    const q = smoothing === "raw" ? 0 : quantumOf(id);
    const fitted = dequantize(raw[id] || [], q, sensorGap(id));
    aggMemo.set(key, fitted);
    return fitted;
  }
  const src = rowsAt(id, 0);
  const out = [];
  let b = null, n = [0, 0, 0], sum = [0, 0, 0];
  const flush = () => b !== null && out.push([b, ...sum.map((x, i) => (n[i] ? x / n[i] : null))]);
  for (const r of src) {
    const bt = r[0] - (r[0] % step);
    if (bt !== b) {
      flush();
      b = bt;
      n = [0, 0, 0];
      sum = [0, 0, 0];
    }
    for (let i = 0; i < 3; i++) if (r[i + 1] != null) (sum[i] += r[i + 1]), n[i]++;
  }
  flush();
  aggMemo.set(key, out);
  return out;
}

// the gap past which a sensor's raw line breaks
const sensorGap = (id) => gapFor(meta.sensors.find((s) => s.id === id) || { gap: Infinity }, 0);

// a thermostat's step size (see quantum), worked out once per change of data; 0 for other sensors
function quantumOf(id) {
  const key = `${id}|q`;
  const isThermostat = meta.sensors.some((s) => s.id === id && s.kind === "thermostat");
  if (!aggMemo.has(key)) aggMemo.set(key, isThermostat ? quantum(raw[id] || []) : 0);
  return aggMemo.get(key);
}

const slice = (rows, from, to) => rows.slice(lowerBound(rows, from), lowerBound(rows, to + 1));

function setOverview() {
  const [x0] = extent();
  const span = Date.now() / 1000 - x0;
  overview.step = STEPS.find((st) => st >= 900 && span / st <= OVERVIEW_BUCKETS) ?? STEPS[STEPS.length - 1];
  overview.data = rowsAt(OVERVIEW_ID, overview.step);
  chart.setOption({ series: [{ id: "overview", data: lineData(overview.data, 1, gapFor(overviewSensor(), overview.step)) }] });
}

function pickStep(span) {
  if (span <= RAW_MAX_SPAN) return 0;
  return STEPS.find((st) => st > 0 && span / st <= MAX_BUCKETS) ?? STEPS[STEPS.length - 1];
}

// put the visible window (plus a span of margin each side) into the chart
function load(force = false) {
  const [s, e] = visible();
  const span = e - s;
  const step = pickStep(span);
  if (!force && loaded && loaded.step === step && loaded.from <= s && loaded.to >= e) return fitY();
  const from = Math.floor(s - span), to = Math.ceil(e + span);
  for (const sen of meta.sensors) lines[sen.id] = { data: slice(rowsAt(sen.id, step), from, to), step };
  loaded = { from, to, step };
  applyData();
  statusEl.textContent = step ? `${step >= 3600 ? step / 3600 + " h" : step / 60 + " min"} averages` : "";
}

function zoomTo(spanSec) {
  const o = chart.getOption();
  const min = o.xAxis[0].min, max = o.xAxis[0].max;
  const start = spanSec === "all" ? 0 : Math.max(0, 100 - (spanSec * 1000 * 100) / (max - min));
  chart.dispatchAction({ type: "dataZoom", start, end: 100 });
}

let debounce;
function onZoom() {
  clearTimeout(debounce);
  debounce = setTimeout(load, 50);
  fitY();
}

// ---------- page lifecycle ----------

async function fetchSensors() {
  const r = await fetch("/api/sensors");
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body = await r.json();
  if (idb) idb.transaction("meta", "readwrite").objectStore("meta").put(body.sensors, "sensors");
  return body;
}

function setSensors(m) {
  meta = m;
  thermostats = meta.sensors.filter((s) => s.kind === "thermostat");
}

function render() {
  if (!extent()) {
    statusEl.textContent = "no readings yet";
    return;
  }
  chart?.dispose();
  chart = echarts.init(el, null, { renderer: "canvas" });
  chart.setOption(buildOption());
  zoomTo(2 * 86400);
  chart.on("datazoom", onZoom);
  chart.on("legendselectchanged", fitY);
  load(true);
  setOverview();
}

// after new data: extend the time axis; if the view ends at "now", slide it along
function refresh() {
  if (!chart) return render();
  const o = chart.getOption();
  const dz = o.dataZoom[0];
  const oldMin = o.xAxis[0].min, oldMax = o.xAxis[0].max;
  const [x0, x1] = extent();
  const newMin = x0 * 1000, newMax = Math.max(x1, Date.now() / 1000) * 1000;
  const a = oldMin + ((oldMax - oldMin) * dz.start) / 100, b = oldMin + ((oldMax - oldMin) * dz.end) / 100;
  const [s, e] = dz.end > 99.5 ? [a + newMax - oldMax, newMax] : [a, b];
  chart.setOption({ xAxis: [{ min: newMin, max: newMax }, { min: newMin, max: newMax }] });
  chart.dispatchAction({
    type: "dataZoom",
    start: Math.max(0, ((s - newMin) / (newMax - newMin)) * 100),
    end: Math.min(100, ((e - newMin) / (newMax - newMin)) * 100),
  });
  load(true);
  setOverview();
}

// returns the ids of the sensors that new rows arrived for
async function syncAndShow() {
  statusEl.textContent = "syncing…";
  const sensorIds = await sync();
  if (sensorIds.size || chart) refresh();
  else render();
  if (chart && !loaded?.step) statusEl.textContent = "";
  return sensorIds;
}

async function init() {
  idb = await idbOpen();
  const cachedSensors = await loadLocal().catch((err) => (console.warn(err), null));
  let fresh = null;
  try {
    fresh = await fetchSensors();
  } catch (err) {
    if (!cachedSensors) throw err;
  }
  setSensors(fresh || { sensors: cachedSensors });
  render(); // from the local copy, before talking to the server
  await syncAndShow().catch((err) => (statusEl.textContent = `sync failed: ${err.message}`));
}

const REFRESH_MS = 3 * 60 * 1000; // the thermostats report every ~180 s

// Sensor metadata is fetched when the page loads, and again only if readings arrive for a sensor
// the page doesn't know. A renamed or recolored sensor shows up on the next reload.
setInterval(async () => {
  try {
    const sensorIds = await syncAndShow();
    if ([...sensorIds].some((id) => !meta.sensors.some((s) => s.id === id))) {
      setSensors(await fetchSensors());
      render(); // rebuilds the chart with the new sensor
    }
  } catch (err) {
    statusEl.textContent = `refresh failed: ${err.message}`;
  }
}, REFRESH_MS);

function setSmoothing(mode) {
  smoothing = mode;
  localStorage.setItem("smoothing", mode);
  document.querySelectorAll("[data-smoothing]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.smoothing === mode));
  if (!chart) return;
  // drop fitted rows and the averages made from them (the step sizes are kept, they don't depend on it)
  for (const key of [...aggMemo.keys()]) if (!key.endsWith("|q")) aggMemo.delete(key);
  load(true);
}
document.querySelectorAll("[data-smoothing]").forEach((b) => b.addEventListener("click", () => setSmoothing(b.dataset.smoothing)));
setSmoothing(smoothing);

document.querySelectorAll("header button[data-span]").forEach((b) =>
  b.addEventListener("click", () => chart && zoomTo(b.dataset.span === "all" ? "all" : Number(b.dataset.span))),
);
window.addEventListener("resize", () => chart?.resize());
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (!chart) return;
  const { start, end } = chart.getOption().dataZoom[0];
  chart.setOption(buildOption(), { notMerge: true });
  chart.dispatchAction({ type: "dataZoom", start, end });
  load(true);
  setOverview();
});

init().catch((err) => (statusEl.textContent = `failed: ${err.message}`));
