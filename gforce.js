// Kart Telemetry — browser-only G-force, lap counter and CSV recording.
//
// Added as an isolated module: it reads the same live data the dashboard
// already receives (plus the existing read-only /telemetry endpoint to
// recover every stored reading), and keeps ALL derived session data in
// JavaScript memory only. Nothing here writes to the database, calls a
// new endpoint, or uses localStorage/sessionStorage/IndexedDB/cookies.
// Refreshing or closing the page discards the session.
//
// Units (verified in firmware integrated_sensor_code.ino):
//   raw accel counts / 16384 (±2 g range) -> accel_x_g/y_g/z_g are in g.
//   Resultant G-force = sqrt(gx^2 + gy^2 + gz^2). This is the resultant
//   acceleration magnitude INCLUDING gravity (~1.00 g at rest), not a
//   gravity-compensated dynamic value. No unit conversion is applied.
'use strict';

/* ================= pure logic (also unit-tested under Node) ================= */

function gfNum(v) {
  return (typeof v === 'number' && Number.isFinite(v)) ? v : null;
}

// Resultant acceleration magnitude in g, or null if any axis is invalid.
function resultantG(ax, ay, az) {
  const x = gfNum(ax), y = gfNum(ay), z = gfNum(az);
  if (x === null || y === null || z === null) return null;
  return Math.sqrt(x * x + y * y + z * z);
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function gfMedian(values) {
  const s = values.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const LAP_DEFAULTS = {
  enterRadiusM: 15,      // return-to-start radius (configurable 5..50)
  exitExtraM: 10,        // exit radius = enter + this (hysteresis)
  confirmFixes: 3,       // consecutive filtered fixes to change zone
  refSamples: 5,         // fixes averaged (median) for the start point
  refSpreadMaxM: 25,     // start samples must agree within this
  minLapMs: 20000,       // a lap cannot complete faster than this
  minLapDistM: 100,      // ...or with less distance travelled
  maxSpeedMps: 50,       // implied-speed jump rejection (~180 km/h)
  lostAfterMs: 10000,    // no valid fix for this long => GPS LOST
  minSats: 4,            // fixes with fewer sats are low quality
};

// GPS lap state machine. Feed fixes {lat, lon, tMs, sats, gpsFix} in
// chronological order via update(); invalid/lost input is update(null, tMs).
function createLapTracker(opts = {}) {
  const cfg = { ...LAP_DEFAULTS, ...opts };
  let reference = null;        // {lat, lon}
  let refWindow = [];          // candidate start samples
  let state = 'acquiring';     // acquiring | inside | outside
  let laps = 0;
  let lapTimesMs = [];         // duration of each completed lap
  let lastCrossingMs = null;   // when reference set / last lap counted
  let travelledM = 0;          // distance since last crossing
  let zoneStreak = 0;          // consecutive fixes in the other zone
  let recent = [];             // last accepted fixes (for median filter)
  let lastAccepted = null;     // {lat, lon, tMs}
  let filtered = null;         // median-filtered position
  let distanceM = null;        // filtered distance to reference
  let lost = false;
  let rejected = 0;
  let lastEvent = null;        // {type:'reference'|'left'|'lap', tMs, lap?}

  function exitRadiusM() { return cfg.enterRadiusM + cfg.exitExtraM; }

  function acceptFix(fix) {
    if (!fix || fix.gpsFix !== true) return false;
    const lat = gfNum(fix.lat), lon = gfNum(fix.lon);
    if (lat === null || lon === null) return false;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
    if (lat === 0 && lon === 0) return false; // null-island guard
    const sats = gfNum(fix.sats);
    if (sats !== null && sats < cfg.minSats) return false;
    if (lastAccepted) {
      const dtS = (fix.tMs - lastAccepted.tMs) / 1000;
      if (dtS > 0 && dtS < 30) {
        const jump = haversineM(lastAccepted.lat, lastAccepted.lon, lat, lon);
        if (jump / dtS > cfg.maxSpeedMps) return false; // GPS teleport
      }
    }
    return true;
  }

  function update(fix, nowMs) {
    const t = fix && gfNum(fix.tMs) !== null ? fix.tMs : nowMs;
    if (!acceptFix(fix)) {
      rejected++;
      if (lastAccepted && t - lastAccepted.tMs > cfg.lostAfterMs) lost = true;
      return { accepted: false, event: null };
    }
    lost = false;
    const pos = { lat: fix.lat, lon: fix.lon, tMs: fix.tMs };
    recent.push(pos);
    if (recent.length > 3) recent.shift();
    filtered = {
      lat: gfMedian(recent.map(p => p.lat)),
      lon: gfMedian(recent.map(p => p.lon)),
      tMs: fix.tMs,
    };
    if (lastAccepted) {
      const step = haversineM(lastAccepted.lat, lastAccepted.lon, pos.lat, pos.lon);
      if (step >= 2 && step <= 100) travelledM += step; // ignore jitter/huge steps
    }
    lastAccepted = pos;
    let event = null;

    if (state === 'acquiring') {
      refWindow.push(pos);
      if (refWindow.length > cfg.refSamples) refWindow.shift();
      if (refWindow.length === cfg.refSamples) {
        const cand = {
          lat: gfMedian(refWindow.map(p => p.lat)),
          lon: gfMedian(refWindow.map(p => p.lon)),
        };
        const spread = Math.max(...refWindow.map(p =>
          haversineM(cand.lat, cand.lon, p.lat, p.lon)));
        if (spread <= cfg.refSpreadMaxM) {
          reference = cand;
          state = 'inside';
          lastCrossingMs = fix.tMs;
          travelledM = 0;
          zoneStreak = 0;
          event = { type: 'reference', tMs: fix.tMs };
        }
      }
    }
    if (reference) {
      distanceM = haversineM(reference.lat, reference.lon, filtered.lat, filtered.lon);
      if (state === 'inside') {
        if (distanceM > exitRadiusM()) {
          if (++zoneStreak >= cfg.confirmFixes) {
            state = 'outside'; zoneStreak = 0;
            event = { type: 'left', tMs: fix.tMs };
          }
        } else zoneStreak = 0;
      } else if (state === 'outside') {
        if (distanceM <= cfg.enterRadiusM) {
          zoneStreak++;
          const lapMs = fix.tMs - lastCrossingMs;
          if (zoneStreak >= cfg.confirmFixes &&
              lapMs >= cfg.minLapMs && travelledM >= cfg.minLapDistM) {
            laps++;
            lapTimesMs.push(lapMs);
            lastCrossingMs = fix.tMs;
            travelledM = 0;
            state = 'inside'; zoneStreak = 0;
            event = { type: 'lap', tMs: fix.tMs, lap: laps, lapMs };
          }
        } else zoneStreak = 0;
      }
    }
    if (event) lastEvent = event;
    return { accepted: true, event };
  }

  return {
    update,
    setRadius(m) {
      const v = gfNum(m);
      if (v !== null) cfg.enterRadiusM = Math.min(50, Math.max(5, v));
      zoneStreak = 0;
      return cfg.enterRadiusM;
    },
    resetLaps(nowMs) {
      laps = 0; lapTimesMs = []; travelledM = 0; zoneStreak = 0;
      lastCrossingMs = nowMs;
      if (reference && distanceM !== null) {
        state = distanceM <= cfg.enterRadiusM ? 'inside' : 'outside';
      }
    },
    setStartHere(nowMs) {
      if (!filtered) return false;
      reference = { lat: filtered.lat, lon: filtered.lon };
      refWindow = [];
      state = 'inside';
      laps = 0; lapTimesMs = []; travelledM = 0; zoneStreak = 0;
      lastCrossingMs = nowMs;
      distanceM = 0;
      lastEvent = { type: 'reference', tMs: nowMs };
      return true;
    },
    resetAll() {
      reference = null; refWindow = []; state = 'acquiring';
      laps = 0; lapTimesMs = []; lastCrossingMs = null; travelledM = 0;
      zoneStreak = 0; recent = []; lastAccepted = null; filtered = null;
      distanceM = null; lost = false; rejected = 0; lastEvent = null;
    },
    getState() {
      return {
        state, laps, lapTimesMs: lapTimesMs.slice(),
        reference: reference ? { ...reference } : null,
        refProgress: refWindow.length, refNeeded: cfg.refSamples,
        filtered: filtered ? { ...filtered } : null,
        distanceM, travelledM, lost, rejected,
        enterRadiusM: cfg.enterRadiusM, exitRadiusM: exitRadiusM(),
        lastCrossingMs, lastEvent,
      };
    },
  };
}

// In-memory CSV recorder. Rows exist only in this array.
function createRecorder(maxRows = 200000) {
  let rows = [];
  let recording = false;
  let recordAfterId = null; // only readings with id > this are recorded
  let skippedInvalid = 0;
  let capped = false;

  function fmtTs(tMs) {
    const d = new Date(tMs);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
      `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }

  return {
    start(afterId) {
      recording = true; capped = false;
      recordAfterId = (typeof afterId === 'number') ? afterId : null;
    },
    stop() { recording = false; },
    isRecording() { return recording; },
    // reading: {id, tMs, gx, gy, gz}; lap: completed laps at that moment.
    add(reading, lap) {
      if (!recording) return { added: false };
      if (recordAfterId !== null && typeof reading.id === 'number' &&
          reading.id <= recordAfterId) return { added: false };
      const g = resultantG(reading.gx, reading.gy, reading.gz);
      if (g === null) { skippedInvalid++; return { added: false, invalid: true }; }
      if (rows.length >= maxRows) {
        capped = true; recording = false;
        return { added: false, capped: true };
      }
      rows.push({ tMs: reading.tMs, gx: reading.gx, gy: reading.gy,
                  gz: reading.gz, g, lap });
      return { added: true, nearCap: rows.length >= maxRows * 0.9 };
    },
    clear() { rows = []; skippedInvalid = 0; capped = false; recording = false; },
    count() { return rows.length; },
    skipped() { return skippedInvalid; },
    isCapped() { return capped; },
    durationMs() {
      return rows.length < 2 ? 0 : rows[rows.length - 1].tMs - rows[0].tMs;
    },
    buildCsv() {
      const f4 = v => Number(v).toFixed(4);
      let out = 'Timestamp,Elapsed_Time_ms,GX,GY,GZ,G_Force,Lap_Number\r\n';
      if (!rows.length) return out;
      const t0 = rows[0].tMs;
      for (const r of rows) {
        out += `${fmtTs(r.tMs)},${Math.round(r.tMs - t0)},${f4(r.gx)},` +
          `${f4(r.gy)},${f4(r.gz)},${f4(r.g)},${r.lap}\r\n`;
      }
      return out;
    },
    _rows() { return rows; }, // tests only
  };
}

// Session processor: dedupes by reading id, updates G stats, lap machine
// and recorder for each genuinely new reading, in chronological order.
function createSession(opts = {}) {
  const lap = createLapTracker(opts.lap || {});
  const recorder = createRecorder(opts.maxRows || 200000);
  let lastId = null;
  let gCurrent = null, gMin = null, gMax = null, gSamples = 0;
  let graph = []; // {tMs, g} display buffer
  const GRAPH_MAX = 600;

  function processOne(r) {
    // r: {id, tMs, gx, gy, gz, lat, lon, sats, gpsFix}
    if (typeof r.id === 'number') {
      if (lastId !== null && r.id <= lastId) return { duplicate: true };
      lastId = r.id;
    }
    const g = resultantG(r.gx, r.gy, r.gz);
    if (g !== null) {
      gCurrent = g; gSamples++;
      gMin = gMin === null ? g : Math.min(gMin, g);
      gMax = gMax === null ? g : Math.max(gMax, g);
      graph.push({ tMs: r.tMs, g });
      if (graph.length > GRAPH_MAX) graph.shift();
    }
    const lapRes = lap.update(
      r.gpsFix === true && gfNum(r.lat) !== null && gfNum(r.lon) !== null
        ? { lat: r.lat, lon: r.lon, tMs: r.tMs, sats: r.sats, gpsFix: true }
        : null, r.tMs);
    const recRes = recorder.add(r, lap.getState().laps);
    return { g, lapEvent: lapRes.event, rec: recRes };
  }

  return {
    lap, recorder,
    processBatch(readings) {
      const sorted = readings.slice().sort((a, b) =>
        (a.id ?? 0) - (b.id ?? 0) || a.tMs - b.tMs);
      const events = [];
      let processed = 0;
      for (const r of sorted) {
        const res = processOne(r);
        if (!res.duplicate) processed++;
        if (res.lapEvent) events.push(res.lapEvent);
      }
      return { processed, events };
    },
    startRecording() { recorder.start(lastId); },
    stopRecording() { recorder.stop(); },
    clearSessionData() {
      recorder.clear();
      gCurrent = null; gMin = null; gMax = null; gSamples = 0; graph = [];
    },
    resetAll() {
      this.clearSessionData();
      lap.resetAll();
      lastId = null;
    },
    getState() {
      return {
        lastId, gCurrent, gMin, gMax, gSamples,
        graph: graph.slice(),
        lap: lap.getState(),
        recording: recorder.isRecording(),
        recorded: recorder.count(),
        skippedInvalid: recorder.skipped(),
        capped: recorder.isCapped(),
        recordDurationMs: recorder.durationMs(),
      };
    },
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { resultantG, haversineM, gfMedian, createLapTracker,
                     createRecorder, createSession, LAP_DEFAULTS };
}

/* ================= browser wiring ================= */

if (typeof document !== 'undefined') {
  const $g = id => document.getElementById(id);
  const session = createSession();
  let deviceKey = null;
  let permissions = null;
  let role = null;
  let stale = true;
  let fetching = false;
  let telemetryDenied = false; // no view_sensors -> latest-only fallback
  let gapWarning = '';
  let lastLatestId = null;
  let barShown = 0;            // smoothed bar value (display only)

  const fmtG = (v, d = 2) => v === null || v === undefined ? '--' : v.toFixed(d);
  const fmtPos = p => p ? p.lat.toFixed(6) + ', ' + p.lon.toFixed(6) : '--';
  function fmtDur(ms) {
    if (!ms && ms !== 0) return '--';
    const s = Math.floor(ms / 1000);
    const p = n => String(n).padStart(2, '0');
    return p(Math.floor(s / 3600)) + ':' + p(Math.floor(s / 60) % 60) + ':' + p(s % 60);
  }
  function fmtLapTime(ms) {
    if (ms === null || ms === undefined) return '--';
    const s = ms / 1000;
    return s < 60 ? s.toFixed(1) + ' s'
      : Math.floor(s / 60) + ':' + (s % 60).toFixed(1).padStart(4, '0');
  }

  function note(msg) { const el = $g('gf-note'); if (el) el.textContent = msg || ''; }

  function normalize(r) {
    return {
      id: typeof r.id === 'number' ? r.id : null,
      tMs: r.received_at ? Date.parse(r.received_at) : Date.now(),
      gx: gfNum(r.accel_x_g), gy: gfNum(r.accel_y_g), gz: gfNum(r.accel_z_g),
      lat: gfNum(r.latitude), lon: gfNum(r.longitude),
      sats: gfNum(r.satellites), gpsFix: r.gps_fix === true,
    };
  }

  // Recover every reading since lastId via the EXISTING read-only
  // telemetry endpoint (newest-first pages; we page backwards if needed).
  async function fetchNewReadings() {
    if (fetching || !deviceKey || telemetryDenied) return;
    fetching = true;
    try {
      const lastId = session.getState().lastId;
      const collected = [];
      let before = null, pages = 0, reached = lastId === null;
      while (pages < 5) {
        const q = new URLSearchParams({ limit: '50' });
        if (before !== null) q.set('before', String(before));
        const res = await fetch('/api/cloud/devices/' +
          encodeURIComponent(deviceKey) + '/telemetry?' + q,
          { credentials: 'same-origin' });
        if (res.status === 403) {
          telemetryDenied = true;
          note('Full-rate recording needs the view_sensors permission. ' +
               'Recording the latest polled sample only (about 1 per 2 s).');
          return;
        }
        if (res.status !== 200) return; // transient; next poll retries
        const data = await res.json().catch(() => null);
        const rows = (data && data.readings) || [];
        if (!rows.length) break;
        collected.push(...rows);
        const oldest = rows[rows.length - 1].id;
        if (lastId !== null && oldest <= lastId) { reached = true; break; }
        if (rows.length < 50) { reached = true; break; }
        before = oldest; pages++;
      }
      gapWarning = (!reached && lastId !== null)
        ? 'Note: a long interruption could not be fully recovered; some ' +
          'readings from that gap may be missing in this browser session.'
        : '';
      const fresh = collected.map(normalize)
        .filter(r => lastId === null || r.id === null || r.id > lastId);
      // On first load, only process the newest reading for display/stats;
      // the session starts now (no silent import of history as "live").
      const batch = lastId === null && fresh.length
        ? [fresh.reduce((a, b) => (b.id > a.id ? b : a))]
        : fresh;
      if (batch.length) session.processBatch(batch);
    } catch { /* network hiccup; next poll retries */ }
    finally { fetching = false; }
  }

  function drawGraph() {
    const cv = $g('gf-canvas');
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const pts = session.getState().graph.slice(-180);
    ctx.strokeStyle = '#1f2a3d'; ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
    if (pts.length < 2) {
      ctx.fillStyle = '#8a98b0'; ctx.font = '12px system-ui';
      ctx.fillText('Waiting for live G-force data…', 10, h / 2);
      return;
    }
    let lo = Math.min(...pts.map(p => p.g)), hi = Math.max(...pts.map(p => p.g));
    lo = Math.min(lo, 0.9); hi = Math.max(hi, 1.1);
    const pad = (hi - lo) * 0.15 || 0.1; lo -= pad; hi += pad;
    const X = i => 4 + (w - 8) * i / (pts.length - 1);
    const Y = v => h - 6 - (h - 12) * (v - lo) / (hi - lo);
    // 1 g reference (resting gravity)
    ctx.strokeStyle = '#3a4863'; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(0, Y(1)); ctx.lineTo(w, Y(1)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#8a98b0'; ctx.font = '10px ui-monospace,monospace';
    ctx.fillText('1.00 g', 6, Y(1) - 4);
    ctx.fillText(hi.toFixed(2), 6, 12);
    ctx.fillText(lo.toFixed(2), 6, h - 4);
    ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 2; ctx.beginPath();
    pts.forEach((p, i) => i ? ctx.lineTo(X(i), Y(p.g)) : ctx.moveTo(X(i), Y(p.g)));
    ctx.stroke();
  }

  function render() {
    const s = session.getState();
    const L = s.lap;
    // G-force
    $g('gf-current').textContent = fmtG(s.gCurrent, 2);
    $g('gf-max').textContent = fmtG(s.gMax, 3);
    $g('gf-min').textContent = fmtG(s.gMin, 3);
    $g('gf-samples').textContent = s.gSamples ? s.gSamples + ' samples this session' : '';
    const target = s.gCurrent === null ? 0 : Math.min(1, s.gCurrent / 3);
    barShown += (target - barShown) * 0.35;
    $g('gf-barfill').style.width = (barShown * 100).toFixed(1) + '%';
    $g('gf-barfill').style.background =
      s.gCurrent !== null && s.gCurrent >= 2 ? 'var(--bad)'
      : s.gCurrent !== null && s.gCurrent >= 1.5 ? 'var(--warn)' : 'var(--ok)';
    $g('gf-status').textContent = s.gCurrent === null
      ? 'No valid accelerometer reading yet'
      : stale ? 'STALE — showing last received value, not live' : 'LIVE';
    $g('gf-status').className = s.gCurrent === null || stale ? 'warnc' : 'ok';
    $g('gf-gcard').classList.toggle('stale', stale && s.gCurrent !== null);
    drawGraph();
    // Laps
    $g('gf-lap-count').textContent = L.laps;
    let lapStatus;
    if (L.state === 'acquiring') {
      lapStatus = 'Acquiring start position… ' + L.refProgress + '/' + L.refNeeded +
        ' quality GPS fixes (needs GPS fix, sats ≥ 4)';
    } else if (L.lost) {
      lapStatus = 'GPS LOST — lap count held, not incremented';
    } else if (L.state === 'inside') {
      lapStatus = L.laps === 0 ? 'At start — lap counting armed'
        : 'Lap ' + L.laps + ' complete — at start zone';
    } else {
      lapStatus = 'On lap ' + (L.laps + 1) + ' — return to start to complete it';
    }
    $g('gf-lap-status').textContent = lapStatus;
    $g('gf-start-pos').textContent = fmtPos(L.reference);
    $g('gf-cur-pos').textContent = fmtPos(L.filtered);
    $g('gf-dist').textContent = L.distanceM === null ? '--'
      : L.distanceM.toFixed(0) + ' m (zone ≤ ' + L.enterRadiusM + ' m, exit > ' +
        L.exitRadiusM + ' m)';
    const curLapMs = L.lastCrossingMs && L.state === 'outside'
      ? Date.now() - L.lastCrossingMs : null;
    $g('gf-lap-time').textContent = fmtLapTime(curLapMs);
    $g('gf-last-lap').textContent = L.lapTimesMs.length
      ? fmtLapTime(L.lapTimesMs[L.lapTimesMs.length - 1]) : '--';
    $g('gf-lap-list').textContent = L.lapTimesMs.length
      ? L.lapTimesMs.map((t, i) => 'Lap ' + (i + 1) + ': ' + fmtLapTime(t)).join('  ·  ')
      : '';
    // Recording
    $g('gf-rec-status').textContent = s.capped
      ? 'STOPPED — recording limit reached. Download or clear to continue.'
      : s.recording ? '● RECORDING (browser memory only)' : 'Not recording';
    $g('gf-rec-status').className = s.recording ? 'ok' : (s.capped ? 'bad' : 'muted');
    $g('gf-rec-count').textContent = s.recorded.toLocaleString();
    $g('gf-rec-duration').textContent = fmtDur(s.recordDurationMs);
    $g('gf-rec-skipped').textContent = s.skippedInvalid
      ? s.skippedInvalid + ' invalid reading(s) skipped while recording' : '';
    $g('gf-start').disabled = s.recording;
    $g('gf-stop').disabled = !s.recording;
    const canExport = role === 'ADMIN' || (permissions && permissions.export_data);
    $g('gf-download').disabled = !s.recorded || !canExport;
    $g('gf-export-note').textContent = canExport ? ''
      : 'CSV download needs the export_data permission (ask the admin).';
    if (gapWarning) note(gapWarning);
    else if (!telemetryDenied) note('');
  }

  function downloadCsv() {
    const csv = session.recorder.buildCsv();
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const name = (deviceKey || 'kart') + '_gforce_' + d.getFullYear() +
      p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) +
      p(d.getMinutes()) + p(d.getSeconds()) + '.csv';
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function wire() {
    $g('gf-start').addEventListener('click', () => { session.startRecording(); render(); });
    $g('gf-stop').addEventListener('click', () => { session.stopRecording(); render(); });
    $g('gf-download').addEventListener('click', downloadCsv);
    $g('gf-clear').addEventListener('click', () => {
      if (session.recorder.count() &&
          !confirm('Clear recorded G-force data and G statistics for this session?')) return;
      session.clearSessionData(); barShown = 0; render();
    });
    $g('gf-reset-laps').addEventListener('click', () => {
      session.lap.resetLaps(Date.now()); render();
    });
    $g('gf-set-start').addEventListener('click', () => {
      if (!session.lap.setStartHere(Date.now())) {
        $g('gf-lap-status').textContent = 'No GPS position yet — cannot set start here.';
        return;
      }
      render();
    });
    $g('gf-radius').addEventListener('change', e => {
      e.target.value = session.lap.setRadius(Number(e.target.value));
      render();
    });
    setInterval(render, 1000); // duration / current-lap clock (display only)
    render();
  }

  window.KartGForce = {
    // Called by app.js pollLive() after each successful /live response.
    onLive(data, key, perms, userRole) {
      if (key !== deviceKey) {
        deviceKey = key;
        session.resetAll();
        telemetryDenied = false; gapWarning = ''; lastLatestId = null;
        barShown = 0;
      }
      permissions = perms || permissions;
      role = userRole || role;
      stale = !!data.stale;
      const latest = data.latest;
      if (latest && latest.id !== lastLatestId) {
        lastLatestId = latest.id;
        if (telemetryDenied) session.processBatch([normalize(latest)]);
      }
      fetchNewReadings().then(render);
      render();
    },
    resetSession() {
      session.resetAll();
      deviceKey = null; telemetryDenied = false; gapWarning = '';
      lastLatestId = null; barShown = 0;
      render();
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire);
  } else wire();
}
