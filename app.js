// Kart Telemetry cloud frontend (Phase 6).
// All /api/* calls are same-origin: vercel.json rewrites them to the
// Render backend (session cookie works), except /api/device/ingest
// which is the Vercel function the ESP32 posts to. Authorization is
// enforced by the backend on every request; this UI only reflects it.
'use strict';
const $ = id => document.getElementById(id);
const FLAGS = ['view_status','view_live','view_logs','view_sensors',
               'view_diagnostics','export_data','manage_device'];
let me = null, devices = [], selectedKey = null, pollTimer = null;
let map = null, marker = null, track = null, trackPts = [];
const createdCreds = []; // {device_key, id, token_prefix} from this session only

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data };
}
const fmt = (v, d = 2) => (v === null || v === undefined || v === '') ? '--'
  : (typeof v === 'number' ? v.toFixed(d) : String(v));
function ageText(sec) {
  if (sec === null || sec === undefined) return 'no data yet';
  if (sec < 60) return Math.round(sec) + ' s ago';
  if (sec < 3600) return Math.round(sec / 60) + ' min ago';
  return (sec / 3600).toFixed(1) + ' h ago';
}
function banner(msg) {
  const b = $('banner');
  b.textContent = msg || '';
  b.classList.toggle('hidden', !msg);
}

// ------------------------------------------------------------- auth
async function checkSession() {
  const { status, data } = await api('/api/auth/me');
  if (status === 200 && data && data.user) { me = data.user; showApp(); }
  else showLogin();
}
function showLogin() {
  me = null;
  stopPolling();
  if (window.KartGForce) KartGForce.resetSession(); // clear browser-only G/lap session
  $('loginView').classList.remove('hidden');
  $('appView').classList.add('hidden');
  $('mainNav').classList.add('hidden');
  $('hdrDot').className = 'dot';
}
async function showApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  $('mainNav').classList.remove('hidden');
  $('userLabel').textContent = me.email + ' (' + me.role + ')';
  $('adminTab').classList.toggle('hidden', me.role !== 'ADMIN');
  await loadDevices();
  if (me.role === 'ADMIN') { loadUsers(); loadPerms(); }
  startPolling();
}
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('loginBtn').disabled = true;
  $('loginMsg').textContent = 'Logging in… (backend may take ~30 s to wake)';
  const { status, data } = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: $('loginEmail').value.trim(),
                           password: $('loginPass').value }),
  });
  $('loginBtn').disabled = false;
  if (status === 200 && data.user) { me = data.user; $('loginPass').value = ''; showApp(); }
  else $('loginMsg').textContent = (data && data.error) || ('Login failed (' + status + ')');
});
$('logoutBtn').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST', body: '{}' });
  showLogin();
});
document.querySelectorAll('.tab[data-view]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab[data-view]').forEach(b =>
      b.classList.toggle('active', b === btn));
    for (const v of ['live', 'logs', 'admin']) {
      $('view-' + v).classList.toggle('hidden', v !== btn.dataset.view);
    }
    if (btn.dataset.view === 'live' && map) setTimeout(() => map.invalidateSize(), 50);
  });
});

// ------------------------------------------------------------- devices / live
async function loadDevices() {
  const { status, data } = await api('/api/cloud/devices');
  if (status === 401) return showLogin();
  devices = (data && data.devices) || [];
  const list = $('deviceList');
  if (!devices.length) {
    list.innerHTML = '<span class="muted">No devices assigned to your account.' +
      (me.role === 'ADMIN' ? ' Create one in the ADMIN tab.' : '') + '</span>';
  } else {
    list.innerHTML = '';
    for (const d of devices) {
      const b = document.createElement('button');
      b.className = 'devbtn' + (d.device_key === selectedKey ? ' active' : '');
      b.textContent = (d.display_name || d.device_key) + ' · ' +
        (d.online ? 'ONLINE' : 'offline (' + ageText(d.age_seconds) + ')');
      b.onclick = () => { selectedKey = d.device_key; trackPts = []; loadDevices(); pollLive(); };
      list.appendChild(b);
    }
    if (!selectedKey || !devices.some(d => d.device_key === selectedKey)) {
      selectedKey = devices[0].device_key;
    }
  }
  const opts = devices.map(d =>
    '<option value="' + d.device_key + '">' + d.device_key + '</option>').join('');
  $('credDevice').innerHTML = opts;
  $('permDevice').innerHTML = opts;
  const sel = devices.find(d => d.device_key === selectedKey);
  $('exportCsv').classList.toggle('hidden',
    !(sel && sel.permissions && sel.permissions.export_data));
  if (sel) $('exportCsv').href =
    '/api/cloud/devices/' + encodeURIComponent(sel.device_key) + '/export.csv';
}
$('refreshDevices').addEventListener('click', loadDevices);

function ensureMap() {
  if (map || typeof L === 'undefined') return;
  map = L.map('map').setView([11.0, 77.0], 13);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    { attribution: '© OpenStreetMap' }).addTo(map);
  track = L.polyline([], { color: '#22d3ee' }).addTo(map);
}
async function pollLive() {
  if (!me || !selectedKey) return;
  const { status, data } = await api(
    '/api/cloud/devices/' + encodeURIComponent(selectedKey) + '/live');
  if (status === 401) return showLogin();
  if (status !== 200 || !data) {
    banner('Live data unavailable (' + status + ')' +
      (data && data.error ? ': ' + data.error : ''));
    return;
  }
  banner('');
  const latest = data.latest, st = data.status || {};
  $('hdrDot').className = 'dot ' + (data.stale ? 'warn' : 'ok');
  $('stDevice').textContent = selectedKey;
  $('stSeen').textContent = st.last_seen_at
    ? 'last seen ' + ageText(st.age_seconds) : 'never seen';
  $('stAge').textContent = ageText(data.age_seconds);
  // Stale is labelled, never presented as live.
  $('stStale').textContent = data.stale ? 'STALE — not live' : 'LIVE';
  $('stStale').className = data.stale ? 'warnc' : 'ok';
  document.querySelectorAll('#view-live .card').forEach(c =>
    c.classList.toggle('stale', !!data.stale));
  if (latest) {
    $('stGps').textContent = latest.gps_fix ? 'FIX' : (latest.gps_state || 'NO FIX');
    $('stSats').textContent = 'sats ' + fmt(latest.satellites, 0) +
      ' / view ' + fmt(latest.satellites_in_view, 0);
    $('stSpeed').textContent = fmt(latest.speed_kmh, 1);
    $('vax').textContent = fmt(latest.accel_x_g, 3);
    $('vay').textContent = fmt(latest.accel_y_g, 3);
    $('vaz').textContent = fmt(latest.accel_z_g, 3);
    $('vgx').textContent = fmt(latest.gyro_x_dps, 1);
    $('vgy').textContent = fmt(latest.gyro_y_dps, 1);
    $('vgz').textContent = fmt(latest.gyro_z_dps, 1);
    if (latest.latitude !== null && latest.longitude !== null) {
      ensureMap();
      if (map) {
        const pt = [latest.latitude, latest.longitude];
        if (!marker) marker = L.marker(pt).addTo(map);
        marker.setLatLng(pt);
        const lastPt = trackPts[trackPts.length - 1];
        if (!lastPt || lastPt[0] !== pt[0] || lastPt[1] !== pt[1]) {
          trackPts.push(pt); track.setLatLngs(trackPts);
        }
        if (!data.stale) map.panTo(pt);
        $('mapNote').textContent = data.stale
          ? 'last known position (' + ageText(data.age_seconds) + ')' : '';
      }
    } else {
      $('mapNote').textContent = 'no GPS fix in latest reading';
    }
  }
  $('devLog').textContent = (data.logs || []).slice().reverse()
    .map(l => '[' + l.severity + '] ' + l.message).join('\n') || '(no logs yet)';
  // Browser-only G-force / laps / CSV module (gforce.js); read-only hook.
  if (window.KartGForce) KartGForce.onLive(data, selectedKey,
    (devices.find(d => d.device_key === selectedKey) || {}).permissions, me && me.role);
}
function startPolling() {
  stopPolling();
  pollLive();
  pollTimer = setInterval(pollLive, 2000);
}
function stopPolling() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }

// ------------------------------------------------------------- logs
$('logLoad').addEventListener('click', async () => {
  if (!selectedKey) return;
  const q = new URLSearchParams({ limit: '200' });
  if ($('logSev').value) q.set('severity', $('logSev').value);
  if ($('logQ').value.trim()) q.set('q', $('logQ').value.trim());
  const { status, data } = await api('/api/cloud/devices/' +
    encodeURIComponent(selectedKey) + '/logs?' + q);
  $('logOut').textContent = status === 200
    ? ((data.logs || []).map(l =>
        l.received_at + ' [' + l.severity + '] ' +
        (l.source ? l.source + ': ' : '') + l.message).join('\n') || '(no logs)')
    : 'Error ' + status + ': ' + ((data && data.error) || '');
});

// ------------------------------------------------------------- admin
async function loadUsers() {
  const { data } = await api('/api/admin/users');
  const users = (data && data.users) || [];
  $('userList').innerHTML = '<table class="kv"><tr><td>Email</td><td>Role</td>' +
    '<td>Active</td><td></td></tr>' + users.map(u =>
      '<tr><td>' + u.email + '</td><td>' + u.role + '</td><td>' +
      (u.is_active ? 'yes' : 'no') + '</td><td>' +
      '<button class="sm" data-toggle-user="' + u.id + '" data-active="' +
      u.is_active + '">' + (u.is_active ? 'Deactivate' : 'Activate') +
      '</button></td></tr>').join('') + '</table>';
  $('permUser').innerHTML = users.map(u =>
    '<option value="' + u.id + '">' + u.email + ' (' + u.role + ')</option>').join('');
  document.querySelectorAll('[data-toggle-user]').forEach(b => {
    b.onclick = async () => {
      const { status, data } = await api('/api/admin/users/' + b.dataset.toggleUser, {
        method: 'PATCH',
        body: JSON.stringify({ is_active: b.dataset.active !== 'true' }),
      });
      $('userMsg').textContent = status === 200 ? 'Updated.'
        : 'Error: ' + ((data && data.error) || status);
      loadUsers();
    };
  });
}
$('refreshUsers').addEventListener('click', loadUsers);
$('createUserForm').addEventListener('submit', async e => {
  e.preventDefault();
  const { status, data } = await api('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({ email: $('cuEmail').value.trim(),
      display_name: $('cuName').value.trim(), password: $('cuPass').value,
      role: $('cuRole').value }),
  });
  $('userMsg').textContent = status === 201 ? 'User created. Grant device access below.'
    : 'Error: ' + ((data && data.error) || status);
  if (status === 201) { e.target.reset(); loadUsers(); }
});
$('createDeviceForm').addEventListener('submit', async e => {
  e.preventDefault();
  const { status, data } = await api('/api/admin/devices', {
    method: 'POST',
    body: JSON.stringify({ device_key: $('cdKey').value.trim().toLowerCase(),
      display_name: $('cdName').value.trim() }),
  });
  $('deviceMsg').textContent = status === 201 ? 'Device created. Now create a credential.'
    : 'Error: ' + ((data && data.error) || status);
  if (status === 201) { e.target.reset(); loadDevices(); }
});
$('credCreate').addEventListener('click', async () => {
  const key = $('credDevice').value;
  if (!key) { $('deviceMsg').textContent = 'Create/select a device first.'; return; }
  const { status, data } = await api('/api/admin/devices/' +
    encodeURIComponent(key) + '/credentials', { method: 'POST', body: '{}' });
  if (status !== 201) {
    $('deviceMsg').textContent = 'Error: ' + ((data && data.error) || status);
    return;
  }
  const c = data.credential;
  createdCreds.push({ device_key: key, id: c.id, token_prefix: c.token_prefix });
  const out = $('credOut');
  out.classList.remove('hidden');
  out.innerHTML = '';
  const p = document.createElement('p');
  p.innerHTML = '<b>Token for ' + key + ' — shown once, copy now</b> ' +
    '(goes into firmware secrets.h in Phase 9; never commit it):';
  const code = document.createElement('code');
  code.className = 'tokenbox'; code.textContent = c.token;
  const revoke = document.createElement('button');
  revoke.textContent = 'Revoke this credential';
  revoke.onclick = async () => {
    const r = await api('/api/admin/devices/' + encodeURIComponent(key) +
      '/credentials/' + c.id + '/revoke', { method: 'POST', body: '{}' });
    $('deviceMsg').textContent = r.status === 200 ? 'Credential revoked.'
      : 'Error: ' + ((r.data && r.data.error) || r.status);
    if (r.status === 200) out.classList.add('hidden');
  };
  out.append(p, code, revoke);
});
$('permFlags').innerHTML = FLAGS.map(f =>
  '<label><input type="checkbox" id="flag-' + f + '"> ' + f + '</label>').join('');
async function loadPerms() {
  const { data } = await api('/api/admin/permissions');
  const perms = (data && data.permissions) || [];
  $('permList').innerHTML = perms.length
    ? '<table class="kv"><tr><td>User</td><td>Device</td><td>Flags</td><td></td></tr>' +
      perms.map(p => '<tr><td>' + p.email + '</td><td>' + p.device_key + '</td><td>' +
        FLAGS.filter(f => p[f]).join(', ') + '</td><td>' +
        '<button class="sm" data-revoke="' + p.user_id + '|' + p.device_key +
        '">Revoke</button></td></tr>').join('') + '</table>'
    : '<span class="muted">No permissions granted yet (no row = no access).</span>';
  document.querySelectorAll('[data-revoke]').forEach(b => {
    b.onclick = async () => {
      const [user_id, device_key] = b.dataset.revoke.split('|');
      const { status, data } = await api('/api/admin/permissions', {
        method: 'DELETE', body: JSON.stringify({ user_id, device_key }),
      });
      $('permMsg').textContent = status === 200
        ? 'Revoked — effective on their next request.'
        : 'Error: ' + ((data && data.error) || status);
      loadPerms();
    };
  });
}
$('refreshPerms').addEventListener('click', loadPerms);
$('permForm').addEventListener('submit', async e => {
  e.preventDefault();
  const body = { user_id: $('permUser').value, device_key: $('permDevice').value };
  for (const f of FLAGS) body[f] = $('flag-' + f).checked;
  const { status, data } = await api('/api/admin/permissions', {
    method: 'PUT', body: JSON.stringify(body),
  });
  $('permMsg').textContent = status === 200 ? 'Permissions saved.'
    : 'Error: ' + ((data && data.error) || status);
  if (status === 200) loadPerms();
});

checkSession();
