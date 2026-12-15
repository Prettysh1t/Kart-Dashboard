// Device ingest core logic (Phase 6). Pure/injectable for tests:
// handleIngest(input, db) where db.query(text, params) -> Promise<rows[]>.
// The Vercel handler (api/device/ingest.js) supplies a Neon-backed db.
// Credential check MUST match Phase 4 creation (backend/api_cloud.py):
// token = secrets.token_urlsafe(32); stored token_hash = sha256(token) hex.
'use strict';
const crypto = require('crypto');

const MAX_BODY_BYTES = 16 * 1024;
const MAX_READINGS = 20;
const MAX_LOGS = 50;
const MAX_DIAGNOSTICS = 20;
const SEVERITIES = new Set(['INFO', 'DEBUG', 'SUCCESS', 'WARNING', 'ERROR', 'CRITICAL']);
const DEVICE_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

// Best-effort per-device rate limit (serverless instances are ephemeral,
// so this is a speed bump, not a hard guarantee). 120 batches/min/device
// is ~2/s, comfortably above the planned ~1 batch/s.
const RATE_LIMIT_PER_MIN = 120;
const rateBuckets = new Map();
function rateLimited(deviceKey, nowMs) {
  const windowStart = Math.floor(nowMs / 60000);
  const key = deviceKey + ':' + windowStart;
  const n = (rateBuckets.get(key) || 0) + 1;
  rateBuckets.set(key, n);
  if (rateBuckets.size > 1000) rateBuckets.clear();
  return n > RATE_LIMIT_PER_MIN;
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function intOrNull(v) {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
}
function boolOrNull(v) {
  if (v === true || v === 1 || v === '1') return true;
  if (v === false || v === 0 || v === '0') return false;
  return null;
}
function str(v, max) {
  if (v === null || v === undefined) return null;
  const s = String(v).slice(0, max);
  return s === '' ? null : s;
}
function pick(obj, names) {
  for (const n of names) if (obj[n] !== undefined) return obj[n];
  return undefined;
}

// Normalise one reading. Accepts schema column names and the short
// firmware aliases Phase 9 will send. Missing/invalid -> NULL, never 0.
function normaliseReading(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  let lat = num(pick(r, ['latitude', 'lat']));
  let lon = num(pick(r, ['longitude', 'lon', 'lng']));
  if (lat !== null && (lat < -90 || lat > 90)) lat = null;
  if (lon !== null && (lon < -180 || lon > 180)) lon = null;
  let speed = num(pick(r, ['speed_kmh', 'speed']));
  if (speed !== null && speed < 0) speed = null;
  return {
    device_ts_ms: intOrNull(pick(r, ['device_ts_ms', 'ts_ms', 'timestamp_ms'])),
    gps_fix: boolOrNull(pick(r, ['gps_fix', 'fix'])),
    latitude: lat,
    longitude: lon,
    altitude_m: num(pick(r, ['altitude_m', 'alt_m', 'alt'])),
    speed_kmh: speed,
    gps_age_ms: intOrNull(r.gps_age_ms),
    satellites: intOrNull(pick(r, ['satellites', 'sats'])),
    satellites_in_view: intOrNull(pick(r, ['satellites_in_view', 'sats_in_view'])),
    gps_state: str(r.gps_state, 64),
    accel_x_g: num(pick(r, ['accel_x_g', 'ax'])),
    accel_y_g: num(pick(r, ['accel_y_g', 'ay'])),
    accel_z_g: num(pick(r, ['accel_z_g', 'az'])),
    gyro_x_dps: num(pick(r, ['gyro_x_dps', 'gx'])),
    gyro_y_dps: num(pick(r, ['gyro_y_dps', 'gy'])),
    gyro_z_dps: num(pick(r, ['gyro_z_dps', 'gz'])),
    temperature_c: num(pick(r, ['temperature_c', 'temp_c'])),
    imu_status: str(r.imu_status, 64),
    raw: r,
  };
}

function validatePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'JSON object required';
  if (!Number.isInteger(body.seq) || body.seq < 0) return 'seq (integer >= 0) required';
  for (const [field, cap] of [['readings', MAX_READINGS], ['logs', MAX_LOGS],
                              ['diagnostics', MAX_DIAGNOSTICS]]) {
    if (body[field] !== undefined &&
        (!Array.isArray(body[field]) || body[field].length > cap)) {
      return field + ' must be an array of at most ' + cap;
    }
  }
  return null;
}

async function handleIngest(input, db) {
  const now = new Date();
  const serverTime = now.toISOString();
  const fail = (status, error) => ({ status, json: { ok: false, error, server_time: serverTime } });

  if (input.method !== 'POST') return fail(405, 'POST only');
  if (Buffer.byteLength(input.bodyText || '', 'utf8') > MAX_BODY_BYTES) {
    return fail(413, 'body too large');
  }
  const deviceKey = String((input.headers || {})['x-device-key'] || '').trim().toLowerCase();
  const token = String((input.headers || {})['x-device-token'] || '');
  // Generic 401 for every credential problem: no oracle for attackers.
  if (!DEVICE_KEY_RE.test(deviceKey) || token.length < 16 || token.length > 200) {
    return fail(401, 'unauthorized');
  }
  let body;
  try { body = JSON.parse(input.bodyText || ''); } catch { return fail(400, 'invalid JSON'); }
  if (body.device_key !== undefined &&
      String(body.device_key).toLowerCase() !== deviceKey) {
    return fail(400, 'device_key mismatch');
  }
  const invalid = validatePayload(body);
  if (invalid) return fail(400, invalid);
  if (rateLimited(deviceKey, now.getTime())) return fail(429, 'rate limited');

  let authRows;
  try {
    authRows = await db.query(
      `SELECT d.id AS device_id, c.id AS credential_id
         FROM devices d
         JOIN device_credentials c ON c.device_id = d.id
        WHERE d.device_key = $1 AND d.is_active = true
          AND c.token_hash = $2 AND c.revoked_at IS NULL
        LIMIT 1`,
      [deviceKey, sha256Hex(token)]);
  } catch { return fail(503, 'database unavailable'); }
  if (!authRows || authRows.length === 0) return fail(401, 'unauthorized');
  const deviceId = authRows[0].device_id;
  const credentialId = authRows[0].credential_id;

  const readings = (body.readings || []).map(normaliseReading).filter(Boolean);
  const logs = (body.logs || []).filter(l => l && typeof l === 'object' &&
    typeof l.message === 'string' && l.message.length >= 1 && l.message.length <= 2000);
  const diagnostics = (body.diagnostics || []).filter(d => d && typeof d === 'object' &&
    typeof d.test_name === 'string' && d.test_name.length >= 1 &&
    typeof d.passed === 'boolean');

  try {
    // Idempotency gate: one row per (device, seq). A retry after a lost
    // ack inserts nothing here and is acked as a duplicate.
    const batch = await db.query(
      `INSERT INTO ingest_batches (device_id, seq, packet_count, log_count)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (device_id, seq) DO NOTHING
       RETURNING id`,
      [deviceId, body.seq, readings.length, logs.length]);
    if (!batch || batch.length === 0) {
      return { status: 200, json: { ok: true, accepted: 0, duplicates: 1,
                                     seq: body.seq, server_time: serverTime } };
    }

    for (let i = 0; i < readings.length; i++) {
      const r = readings[i];
      await db.query(
        `INSERT INTO sensor_readings
           (device_id, batch_seq, packet_index, device_ts_ms, gps_fix, latitude,
            longitude, altitude_m, speed_kmh, gps_age_ms, satellites,
            satellites_in_view, gps_state, accel_x_g, accel_y_g, accel_z_g,
            gyro_x_dps, gyro_y_dps, gyro_z_dps, temperature_c, imu_status, raw_packet)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         ON CONFLICT (device_id, batch_seq, packet_index) DO NOTHING`,
        [deviceId, body.seq, i, r.device_ts_ms, r.gps_fix, r.latitude, r.longitude,
         r.altitude_m, r.speed_kmh, r.gps_age_ms, r.satellites, r.satellites_in_view,
         r.gps_state, r.accel_x_g, r.accel_y_g, r.accel_z_g, r.gyro_x_dps,
         r.gyro_y_dps, r.gyro_z_dps, r.temperature_c, r.imu_status,
         JSON.stringify(r.raw)]);
    }
    for (const l of logs) {
      const sev = SEVERITIES.has(String(l.severity || '').toUpperCase())
        ? String(l.severity).toUpperCase() : 'INFO';
      await db.query(
        `INSERT INTO device_logs (device_id, batch_seq, device_ts_ms, severity, source, message)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [deviceId, body.seq, intOrNull(pick(l, ['device_ts_ms', 'ts_ms'])), sev,
         String(l.source || '').slice(0, 128), l.message]);
    }
    for (const d of diagnostics) {
      await db.query(
        `INSERT INTO diagnostic_results (device_id, test_name, passed, detail)
         VALUES ($1,$2,$3,$4)`,
        [deviceId, d.test_name.slice(0, 128), d.passed,
         String(d.detail || '').slice(0, 1000)]);
    }

    const st = (body.status && typeof body.status === 'object') ? body.status : {};
    const last = readings.length ? readings[readings.length - 1] : {};
    let csq = intOrNull(st.csq);
    if (csq !== null && (csq < 0 || csq > 31)) csq = null;
    await db.query(
      `INSERT INTO device_status
         (device_id, last_seen_at, last_batch_seq, uptime_ms, free_heap_bytes, csq,
          operator, apn, registration, gps_fix, imu_status, firmware_version)
       VALUES ($1, now(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (device_id) DO UPDATE SET
         last_seen_at = now(), last_batch_seq = EXCLUDED.last_batch_seq,
         uptime_ms = COALESCE(EXCLUDED.uptime_ms, device_status.uptime_ms),
         free_heap_bytes = COALESCE(EXCLUDED.free_heap_bytes, device_status.free_heap_bytes),
         csq = COALESCE(EXCLUDED.csq, device_status.csq),
         operator = COALESCE(EXCLUDED.operator, device_status.operator),
         apn = COALESCE(EXCLUDED.apn, device_status.apn),
         registration = COALESCE(EXCLUDED.registration, device_status.registration),
         gps_fix = COALESCE(EXCLUDED.gps_fix, device_status.gps_fix),
         imu_status = COALESCE(EXCLUDED.imu_status, device_status.imu_status),
         firmware_version = COALESCE(EXCLUDED.firmware_version, device_status.firmware_version)`,
      [deviceId, body.seq, intOrNull(st.uptime_ms), intOrNull(st.free_heap_bytes), csq,
       str(st.operator, 64), str(st.apn, 64), str(st.registration, 64),
       boolOrNull(st.gps_fix) ?? last.gps_fix ?? null,
       str(st.imu_status, 64) || last.imu_status || null,
       str(st.firmware_version, 128)]);

    const info = (body.device_info && typeof body.device_info === 'object')
      ? body.device_info : null;
    if (info) {
      await db.query(
        `UPDATE devices SET
           chip_model = COALESCE($2, chip_model),
           chip_revision = COALESCE($3, chip_revision),
           flash_size_bytes = COALESCE($4, flash_size_bytes),
           psram_bytes = COALESCE($5, psram_bytes),
           modem_model = COALESCE($6, modem_model),
           modem_firmware = COALESCE($7, modem_firmware)
         WHERE id = $1`,
        [deviceId, str(info.chip_model, 64), intOrNull(info.chip_revision),
         intOrNull(info.flash_size_bytes), intOrNull(info.psram_bytes),
         str(info.modem_model, 64), str(info.modem_firmware, 64)]);
    }
    await db.query(
      'UPDATE device_credentials SET last_used_at = now() WHERE id = $1', [credentialId]);
  } catch { return fail(503, 'database unavailable'); }

  return { status: 200, json: { ok: true, accepted: readings.length, duplicates: 0,
                                 logs: logs.length, diagnostics: diagnostics.length,
                                 seq: body.seq, server_time: serverTime } };
}

module.exports = { handleIngest, validatePayload, normaliseReading, sha256Hex,
                   MAX_BODY_BYTES, MAX_READINGS };
