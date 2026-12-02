'use strict';
/* Live: SSE -> bounded ring buffers -> throttled render (never one redraw per packet).
   History: loads a recording and shows zoomable charts + route. */

const $ = id => document.getElementById(id);
const api = (path, body) => fetch('/api/' + path, body === undefined ? {} :
  { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
const f = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v)) ? '--' : Number(v).toFixed(d);
const hms = s => { s = Math.max(0, Math.floor(s)); return [s / 3600, s / 60 % 60, s % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':'); };
const HAVE_CHART = !!window.Chart, HAVE_MAP = !!window.L;
if (!HAVE_CHART || !HAVE_MAP) $('libwarn').classList.remove('hidden');

let cfg = { hist: 600, hz: 10 };
try { Object.assign(cfg, JSON.parse(localStorage.getItem('dash.cfg') || '{}')); } catch (e) { /* storage unavailable */ }
const GMAX = 3;                                       // gauge full scale in g
const S = { last: null, status: null, statusAt: 0, serverUp: true, t0: null, dirty: false, logs: [], logDirty: false, settingsFilled: false };

/* ------------------------------------------------------------------ charts */
const grid = { color: '#1a2438' }, tick = { color: '#8a98b0' };
function mkChart(el, sets, zoom) {
  if (!HAVE_CHART) return null;
  if (window.ChartZoom) { try { Chart.register(window.ChartZoom); } catch (e) { /* already registered */ } }
  return new Chart(el, {
    type: 'line',
    data: { datasets: sets.map(([label, color]) => ({ label, borderColor: color, backgroundColor: color, borderWidth: 1.5, pointRadius: 0, tension: 0, data: [] })) },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, parsing: false, normalized: true,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: { x: { type: 'linear', grid, ticks: { ...tick, maxTicksLimit: 8, callback: v => (+v).toFixed(1) + 's' } }, y: { grid, ticks: tick } },
      plugins: {
        legend: { labels: { color: '#c3cee0', boxWidth: 12 } },
        ...(zoom ? { zoom: { zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'x' }, pan: { enabled: true, mode: 'x' } } } : {}),
      },
    },
  });
}
const chAcc = mkChart($('chAcc'), [['X', '#f87171'], ['Y', '#34d399'], ['Z', '#60a5fa'], ['G-force', '#fbbf24']]);
const chGyro = mkChart($('chGyro'), [['X', '#f87171'], ['Y', '#34d399'], ['Z', '#60a5fa']]);

function pushPoint(chart, values, t) {
  if (!chart) return;
  chart.data.datasets.forEach((ds, i) => {
    ds.data.push({ x: t, y: values[i] });
    while (ds.data.length > cfg.hist) ds.data.shift();
  });
}

/* ------------------------------------------------------------------ gauge */
(function ticks() {
  let s = '';
  for (let v = 0; v <= GMAX; v += 0.5) {
    const a = Math.PI * (1 - v / GMAX), c = Math.cos(a), n = Math.sin(a);
    s += `<line class="gtick" x1="${120 + 100 * c}" y1="${125 - 100 * n}" x2="${120 + 106 * c}" y2="${125 - 106 * n}"/>`;
    if (Number.isInteger(v)) s += `<text class="gtl" x="${120 + 118 * c}" y="${128 - 118 * n}">${v}</text>`;
  }
  $('gTicks').innerHTML = s;
})();
function setGauge(g) {
  const frac = g === null ? 0 : Math.min(g / GMAX, 1);
  $('gArc').setAttribute('stroke-dasharray', `${(frac * 100).toFixed(1)} 100`);
  $('gauge').classList.toggle('warn', g >= 1.6 && g < 2.2);
  $('gauge').classList.toggle('hot', g >= 2.2);
}

/* ------------------------------------------------------------------ map */
let map, marker, trackLine, firstFix = true;
const track = [];
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_OPT = { maxZoom: 19, attribution: '© OpenStreetMap contributors' };
if (HAVE_MAP) {
  map = L.map('map').setView([20, 0], 2);
  L.tileLayer(TILES, TILE_OPT).addTo(map);
  trackLine = L.polyline([], { color: '#22d3ee', weight: 3 }).addTo(map);
  marker = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 2, fillColor: '#22d3ee', fillOpacity: 1 });
}
function meters(a, b) {
  const R = 6371000, r = Math.PI / 180, dl = (b[0] - a[0]) * r, dn = (b[1] - a[1]) * r;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function mapUpdate(g) {
  if (!map || !g.fix || g.state !== 'FIX') return;
  const ll = [g.latitude, g.longitude];
  if (!map.hasLayer(marker)) marker.addTo(map);
  marker.setLatLng(ll);
  if (!track.length || meters(track[track.length - 1], ll) > 1.5) {
    track.push(ll);
    if (track.length > 5000) track.shift();
    trackLine.setLatLngs(track);
  }
  if (firstFix) { map.setView(ll, 17); firstFix = false; }
  else if ($('mapFollow').checked) map.panTo(ll, { animate: false });
}
$('mapClear').onclick = () => { track.length = 0; if (trackLine) trackLine.setLatLngs([]); };
$('mapFit').onclick = () => { if (map && track.length > 1) map.fitBounds(trackLine.getBounds(), { padding: [30, 30] }); };

/* ------------------------------------------------------------------ packets */
function onPacket(p, replay) {
  S.last = p;
  if (S.t0 === null) S.t0 = p.pc_time;
  const t = p.pc_time - S.t0, a = p.accelerometer, y = p.gyroscope, c = p.calculated;
  pushPoint(chAcc, a.valid ? [a.x, a.y, a.z, c.g_force] : [null, null, null, null], t);
  pushPoint(chGyro, y.valid ? [y.x, y.y, y.z] : [null, null, null], t);
  S.dirty = true;
  if (replay && p.gps.fix) track.push([p.gps.latitude, p.gps.longitude]);
}

const setText = (id, txt) => { const e = $(id); if (e.textContent !== txt) e.textContent = txt; };
const extraEls = {};
function renderExtras(p) {
  const units = { temperature: '°C' };
  for (const [blk, vals] of Object.entries(p.extras || {})) {
    for (const [k, v] of Object.entries(vals)) {
      const key = blk + '_' + k;
      if (!extraEls[key]) {
        const d = document.createElement('div');
        d.className = 'card';
        d.innerHTML = `<label>${(k === 'value' ? blk : blk + ' ' + k).toUpperCase().replace(/_/g, ' ')}</label><b>--</b><u>${units[blk] || ''}</u>`;
        $('extraCards').appendChild(d);
        $('extraPanel').classList.remove('hidden');
        extraEls[key] = d.querySelector('b');
      }
      extraEls[key].textContent = f(v, 2);
    }
  }
}

function render() {
  const p = S.last;
  if (p) {
    const a = p.accelerometer, y = p.gyroscope, c = p.calculated, g = p.gps, st = c.stats || {};
    setText('cG', f(c.g_force)); setText('cSpeed', f(g.speed, 1)); setText('cAlt', f(g.altitude, 1));
    setText('cSats', g.satellites ?? '--'); setText('cView', 'in view ' + (g.sats_in_view ?? '--'));
    setText('gTxt', f(c.g_force)); setGauge(c.valid ? c.g_force : null);
    setText('gx', f(a.x)); setText('gy', f(a.y)); setText('gz', f(a.z));
    setText('sCur', f(st.current)); setText('sMax', f(st.max)); setText('sMin', f(st.min)); setText('sAvg', f(st.avg));
    setText('sMps', f(c.acceleration_mps2)); setText('sDyn', f(c.g_dynamic));
    setText('vax', f(a.x)); setText('vay', f(a.y)); setText('vaz', f(a.z));
    setText('vgx', f(y.x, 1)); setText('vgy', f(y.y, 1)); setText('vgz', f(y.z, 1));
    renderExtras(p);
    mapUpdate(g);
  }
  if (S.dirty) {
    S.dirty = false;
    if (chAcc) chAcc.update('none');
    if (chGyro) chGyro.update('none');
  }
}
let renderTimer = setInterval(render, 1000 / cfg.hz);

/* ------------------------------------------------------------------ status */
function tickStatus() {
  const st = S.status, p = S.last;
  const age = st && st.last_packet_age_ms != null ? st.last_packet_age_ms + (performance.now() - S.statusAt) : null;
  const state = st ? st.state : 'DISCONNECTED';
  const online = state === 'CONNECTED' && age !== null && age < 1500;
  const devLabel = state === 'CONNECTED' ? 'CONNECTED' : state === 'NO DATA' ? 'NO DATA' : 'DISCONNECTED';
  const cls = devLabel === 'CONNECTED' ? 'ok' : devLabel === 'NO DATA' ? 'warnc' : 'bad';

  const ban = $('banner');
  let msg = '';
  if (!S.serverUp) msg = 'SERVER CONNECTION LOST';
  else if (st && state !== 'CONNECTED' && state !== 'NO DATA') msg = 'DEVICE DISCONNECTED' + (st.auto_reconnect ? ' — RECONNECTING…' : '');
  else if (state === 'NO DATA') msg = 'NO DATA FROM DEVICE';
  ban.textContent = msg; ban.classList.toggle('hidden', !msg);
  $('hdrDot').className = 'dot ' + (online ? 'ok' : state === 'NO DATA' ? 'warn' : '');

  const gpsState = !online ? 'NO DATA' : (st.gps_state || '--');
  const imuState = !online ? 'NO DATA' : (st.imu_state || '--');
  const gpsOk = gpsState === 'FIX', imuOk = imuState === 'OK';

  const dev = $('stDevice'); dev.textContent = devLabel; dev.className = cls;
  setText('stPort', st ? `${st.port || '--'} @ ${st.baud}` : '--');
  const gp = $('stGps'); gp.textContent = gpsState; gp.className = gpsOk ? 'ok' : (gpsState === 'NO DATA' ? 'bad' : 'warnc');
  setText('stSats', p ? `${p.gps.satellites ?? '--'} sats used` : '--');
  setText('stRate', online ? `${f(st.data_rate, 1)} Hz` : '0.0 Hz');
  setText('stAge', age === null ? 'no packet yet' : `${Math.round(age)} ms ago`);
  const rec = st ? st.recording : null;
  const rc = $('stRec'); rc.textContent = rec && rec.recording ? 'ON' : 'OFF'; rc.className = rec && rec.recording ? 'bad' : '';
  setText('stRecInfo', rec && rec.recording ? `${hms(rec.duration)} · ${rec.samples} samples` : '--');

  setText('sDevice', devLabel); $('sDevice').className = cls;
  setText('sPort', st ? (st.port || '--') : '--'); setText('sBaud', st ? st.baud : '--');
  setText('sGps', gpsOk ? 'FIX' : gpsState === 'NO FIX' ? 'NO FIX' : gpsState);
  setText('sAcc', imuOk ? 'OK' : imuState); setText('sGyro', imuOk ? 'OK' : imuState);
  setText('sRate', online ? `${f(st.data_rate, 1)} Hz` : '0.0 Hz');
  setText('sAge', age === null ? '--' : `${Math.round(age)} ms ago`);
  setText('sPk', st ? `${st.packets_ok} / ${st.packets_bad}` : '--');
  setText('sErr', st && st.last_error ? st.last_error : '--');

  if (rec) {
    setText('rRec', rec.recording ? 'ON' : 'OFF'); $('rRec').className = rec.recording ? 'bad' : '';
    setText('rDur', hms(rec.duration)); setText('rN', String(rec.samples)); setText('rFile', rec.file || '--');
  }
  document.querySelectorAll('.card[data-sec]').forEach(el => {
    const sec = el.dataset.sec;
    const stale = !online || (sec === 'gps' ? !gpsOk : !imuOk);
    el.classList.toggle('stale', stale);
  });
  if (S.logDirty) {
    S.logDirty = false;
    const pre = $('devLog'), atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = S.logs.join('\n');
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  }
}
setInterval(tickStatus, 250);

function addLog(e) {
  S.logs.push(`[${new Date(e.t * 1000).toLocaleTimeString()}] ${e.line}`);
  if (S.logs.length > 150) S.logs.shift();
  S.logDirty = true;
}

function fillSettings(s) {
  $('fFilter').value = s.filter; $('fAlpha').value = s.ema_alpha; $('fWin').value = s.sma_window; $('fTau').value = s.gravity_tau;
  $('cHist').value = cfg.hist; $('cHz').value = cfg.hz;
}

/* ------------------------------------------------------------------ SSE */
const es = new EventSource('/api/stream');
es.addEventListener('packet', e => { try { onPacket(JSON.parse(e.data)); } catch (err) { console.warn('bad packet', err); } });
es.addEventListener('status', e => {
  S.status = JSON.parse(e.data); S.statusAt = performance.now(); S.serverUp = true;
  if (!S.settingsFilled) { S.settingsFilled = true; fillSettings(S.status.settings); syncPortSelection(); }
});
es.addEventListener('log', e => addLog(JSON.parse(e.data)));
es.onopen = () => { S.serverUp = true; };
es.onerror = () => { S.serverUp = false; };

(async function init() {
  try {
    const h = await api('history?n=300');
    h.forEach(p => onPacket(p, true));
    if (track.length) { trackLine && trackLine.setLatLngs(track); }
    const st = await api('status');
    (st.log || []).forEach(addLog);
  } catch (e) { /* server not ready yet; SSE will fill in */ }
  loadPorts();
})();

/* ------------------------------------------------------------------ controls */
async function loadPorts() {
  try {
    const ports = await api('ports'), sel = $('portSel'), keep = sel.value;
    sel.innerHTML = '<option value="">Auto-detect</option>' + ports.map(p =>
      `<option value="${p.device}">${p.device} — ${p.description}${p.likely ? ' ★' : ''}</option>`).join('');
    sel.value = [...sel.options].some(o => o.value === keep) ? keep : '';
    syncPortSelection();
  } catch (e) { /* ignore */ }
}
function syncPortSelection() {
  const st = S.status, sel = $('portSel');
  if (st && st.baud && document.activeElement !== $('baudIn')) $('baudIn').value = st.baud;
  if (st && st.port && !S.portSynced && [...sel.options].some(o => o.value === st.port)) { sel.value = st.port; S.portSynced = true; }
}
$('btnRefresh').onclick = loadPorts;
$('btnConnect').onclick = () => api('connect', { port: $('portSel').value, baud: $('baudIn').value });
$('btnDisconnect').onclick = () => api('disconnect', {});
$('btnReconnect').onclick = () => api('reconnect', {});
$('recStart').onclick = () => api('record/start', { format: $('recFmt').value });
$('recStop').onclick = () => api('record/stop', {});
$('statReset').onclick = () => api('stats/reset', {});
$('btnApply').onclick = async () => {
  await api('settings', { filter: $('fFilter').value, ema_alpha: +$('fAlpha').value, sma_window: +$('fWin').value, gravity_tau: +$('fTau').value });
  cfg.hist = Math.min(20000, Math.max(50, +$('cHist').value || 600));
  cfg.hz = Math.min(30, Math.max(1, +$('cHz').value || 10));
  try { localStorage.setItem('dash.cfg', JSON.stringify(cfg)); } catch (e) { /* ignore */ }
  clearInterval(renderTimer); renderTimer = setInterval(render, 1000 / cfg.hz);
  [chAcc, chGyro].forEach(c => c && c.data.datasets.forEach(ds => { while (ds.data.length > cfg.hist) ds.data.shift(); }));
};

/* ------------------------------------------------------------------ tabs + history */
document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === b));
  $('tab-live').classList.toggle('hidden', b.dataset.tab !== 'live');
  $('tab-history').classList.toggle('hidden', b.dataset.tab !== 'history');
  if (b.dataset.tab === 'history') { hRefresh(); if (hmap) hmap.invalidateSize(); } else if (map) map.invalidateSize();
});

const H = { charts: [] };
let hmap, hLayer;
async function hRefresh() {
  const list = await api('recordings'), sel = $('hSel'), keep = sel.value;
  sel.innerHTML = list.length ? list.map(r => `<option value="${r.name}">${r.name} (${(r.size / 1024).toFixed(0)} KB)</option>`).join('')
    : '<option value="">(no recordings yet)</option>';
  if (list.some(r => r.name === keep)) sel.value = keep;
}
const xy = (t, arr) => arr.map((v, i) => ({ x: t[i], y: v }));
async function hLoad() {
  const name = $('hSel').value;
  if (!name) return;
  const d = await api('recordings/' + encodeURIComponent(name));
  $('hDl').href = `/api/recordings/${encodeURIComponent(name)}/download`;
  if (!d.n) { setText('hSummary', 'Recording is empty.'); return; }
  H.charts.forEach(c => c.destroy()); H.charts = [];
  const mk = (id, sets) => {
    const c = mkChart($(id), sets.map(s => [s[0], s[1]]), true);
    if (!c) return;
    sets.forEach((s, i) => { c.data.datasets[i].data = xy(d.t, d[s[2]]); });
    c.update('none'); H.charts.push(c);
  };
  mk('hG', [['G-force', '#fbbf24', 'g_force']]);
  mk('hA', [['X', '#f87171', 'acc_x'], ['Y', '#34d399', 'acc_y'], ['Z', '#60a5fa', 'acc_z']]);
  mk('hY', [['X', '#f87171', 'gyro_x'], ['Y', '#34d399', 'gyro_y'], ['Z', '#60a5fa', 'gyro_z']]);
  mk('hS', [['Speed km/h', '#22d3ee', 'speed']]);
  const s = d.summary;
  setText('hSummary', `${d.n} samples${d.step > 1 ? ` (showing every ${d.step}th)` : ''} · ${hms(s.duration)} · max G ${f(s.max_g)} · avg G ${f(s.avg_g)} · max speed ${f(s.max_speed, 1)} km/h`);
  if (HAVE_MAP) {
    if (!hmap) { hmap = L.map('hmap'); L.tileLayer(TILES, TILE_OPT).addTo(hmap); }
    if (hLayer) hLayer.remove();
    hLayer = L.layerGroup().addTo(hmap);
    hmap.invalidateSize();
    if (d.route.length) {
      const line = L.polyline(d.route, { color: '#22d3ee', weight: 3 }).addTo(hLayer);
      L.circleMarker(d.route[0], { radius: 6, color: '#34d399', fillOpacity: 1 }).bindTooltip('start').addTo(hLayer);
      L.circleMarker(d.route[d.route.length - 1], { radius: 6, color: '#f87171', fillOpacity: 1 }).bindTooltip('end').addTo(hLayer);
      hmap.fitBounds(line.getBounds(), { padding: [30, 30] });
    } else hmap.setView([20, 0], 2);
  }
}
$('hRefresh').onclick = hRefresh;
$('hLoad').onclick = hLoad;
$('hReset').onclick = () => H.charts.forEach(c => c.resetZoom());
