"""Cloud API (Phase 4): devices, telemetry, logs, admin, permissions.

Authorization model (enforced here, on the backend, on every request):
- ADMIN sees/manages everything.
- USER sees a device only if a user_device_permissions row exists, and
  only the aspects whose boolean flag is true. No row = no access.
  Deleting/updating the row takes effect on the very next request
  because permission is re-read from the database each time.
- Client-supplied device ids / permission claims are never trusted;
  the device is resolved by device_key and checked against the session user.

Live data: GET .../live returns the latest reading + recent logs + status
as JSON for polling (the Phase 6 frontend polls it). server_time, age_seconds
and stale=true/false are always included so stale data is never shown as live.
"""
import csv
import hashlib
import io
import re
import secrets
import uuid
from datetime import datetime, timezone

from flask import Blueprint, Response, jsonify, request
from werkzeug.security import generate_password_hash

import auth
import db

cloud_bp = Blueprint("cloud", __name__)

DEVICE_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,63}$")
SEVERITIES = {"INFO", "DEBUG", "SUCCESS", "WARNING", "ERROR", "CRITICAL"}
PERMISSION_FLAGS = ("view_status", "view_live", "view_logs", "view_sensors",
                    "view_diagnostics", "export_data", "manage_device")
ONLINE_WINDOW_SECONDS = 30     # batches arrive ~1/s while the kart is on
MAX_LIMIT = 500
EXPORT_CAP = 10000


# ---------------------------------------------------------------- helpers
def _jsonable(value):
    if isinstance(value, dict):
        return {k: _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat() if value.tzinfo else value.isoformat()
    if isinstance(value, uuid.UUID):
        return str(value)
    return value


def _rows(rows):
    return [_jsonable(r) for r in rows]


def _limit(default=100):
    try:
        return max(1, min(int(request.args.get("limit", default)), MAX_LIMIT))
    except (TypeError, ValueError):
        return default


def _before_id():
    raw = request.args.get("before")
    if raw is None:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _age_seconds(ts):
    if ts is None:
        return None
    if isinstance(ts, str):
        ts = datetime.fromisoformat(ts)
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return max(0.0, (datetime.now(timezone.utc) - ts).total_seconds())


def _with_freshness(row):
    age = _age_seconds(row.get("last_seen_at"))
    row["age_seconds"] = round(age, 1) if age is not None else None
    row["online"] = age is not None and age <= ONLINE_WINDOW_SECONDS
    row["stale"] = not row["online"]
    return row


def _db_error():
    return jsonify(error="database unavailable"), 503


def _get_device(device_key):
    if not DEVICE_KEY_RE.match(device_key or ""):
        return None
    return db.fetch_one(
        "SELECT id, device_key, display_name, description, is_active, chip_model, "
        "modem_model, modem_firmware, created_at, updated_at "
        "FROM devices WHERE device_key = %s",
        (device_key,),
    )


def _permission(user, device_id):
    """Permission row for USER, full-access dict for ADMIN, None if no row."""
    if user["role"] == "ADMIN":
        return {flag: True for flag in PERMISSION_FLAGS}
    return db.fetch_one(
        "SELECT view_status, view_live, view_logs, view_sensors, view_diagnostics, "
        "export_data, manage_device FROM user_device_permissions "
        "WHERE user_id = %s AND device_id = %s",
        (user["id"], device_id),
    )


def _authorize(device_key, flag):
    """Returns (user, device, error_response). Exactly one of device/error set."""
    user = auth.current_user()
    if user is None:
        return None, None, (jsonify(error="login required"), 401)
    try:
        device = _get_device(device_key)
        if device is None:
            return user, None, (jsonify(error="device not found"), 404)
        perm = _permission(user, device["id"])
    except db.DatabaseUnavailable:
        return user, None, _db_error()
    if not perm or not perm.get(flag):
        return user, None, (jsonify(error="no access to this device"), 403)
    return user, device, None


def _status_for(device_id):
    row = db.fetch_one(
        "SELECT device_id, last_seen_at, last_batch_seq, uptime_ms, free_heap_bytes, "
        "csq, operator, apn, registration, gps_fix, imu_status, firmware_version, updated_at "
        "FROM device_status WHERE device_id = %s",
        (device_id,),
    )
    if row is None:
        row = {"device_id": device_id, "last_seen_at": None}
    return _with_freshness(_jsonable(row))


# ---------------------------------------------------------------- health
@cloud_bp.get("/api/health")
def health():
    return jsonify(ok=True, db=db.health(), cloud=db.cloud_mode(),
                   server_time=datetime.now(timezone.utc).isoformat())


# ---------------------------------------------------------------- devices
@cloud_bp.get("/api/cloud/devices")
@auth.require_login
def list_devices():
    user = auth.current_user()
    try:
        if user["role"] == "ADMIN":
            rows = db.fetch_all(
                "SELECT d.id, d.device_key, d.display_name, d.description, d.is_active, "
                "s.last_seen_at, s.csq, s.gps_fix, s.imu_status, s.firmware_version "
                "FROM devices d LEFT JOIN device_status s ON s.device_id = d.id "
                "ORDER BY d.device_key"
            )
            for r in rows:
                r["permissions"] = {flag: True for flag in PERMISSION_FLAGS}
        else:
            rows = db.fetch_all(
                "SELECT d.id, d.device_key, d.display_name, d.description, d.is_active, "
                "s.last_seen_at, s.csq, s.gps_fix, s.imu_status, s.firmware_version, "
                "p.view_status, p.view_live, p.view_logs, p.view_sensors, "
                "p.view_diagnostics, p.export_data, p.manage_device "
                "FROM devices d "
                "JOIN user_device_permissions p ON p.device_id = d.id AND p.user_id = %s "
                "LEFT JOIN device_status s ON s.device_id = d.id "
                "ORDER BY d.device_key",
                (user["id"],),
            )
            for r in rows:
                r["permissions"] = {flag: bool(r.pop(flag)) for flag in PERMISSION_FLAGS}
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(devices=[_with_freshness(_jsonable(r)) for r in rows],
                   server_time=datetime.now(timezone.utc).isoformat())


@cloud_bp.get("/api/cloud/devices/<device_key>/status")
def device_status(device_key):
    _, device, err = _authorize(device_key, "view_status")
    if err:
        return err
    try:
        status = _status_for(device["id"])
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(device=_jsonable(device), status=status,
                   server_time=datetime.now(timezone.utc).isoformat())


@cloud_bp.get("/api/cloud/devices/<device_key>/telemetry")
def device_telemetry(device_key):
    _, device, err = _authorize(device_key, "view_sensors")
    if err:
        return err
    before = _before_id()
    try:
        rows = db.fetch_all(
            "SELECT id, batch_seq, packet_index, device_ts_ms, received_at, gps_fix, "
            "latitude, longitude, altitude_m, speed_kmh, gps_age_ms, satellites, "
            "satellites_in_view, gps_state, accel_x_g, accel_y_g, accel_z_g, "
            "gyro_x_dps, gyro_y_dps, gyro_z_dps, temperature_c, imu_status "
            "FROM sensor_readings WHERE device_id = %s "
            "AND (%s::bigint IS NULL OR id < %s) ORDER BY id DESC LIMIT %s",
            (device["id"], before, before, _limit()),
        )
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(readings=_rows(rows),
                   next_before=rows[-1]["id"] if rows else None)


@cloud_bp.get("/api/cloud/devices/<device_key>/logs")
def device_logs(device_key):
    _, device, err = _authorize(device_key, "view_logs")
    if err:
        return err
    severity = request.args.get("severity", "").upper() or None
    if severity is not None and severity not in SEVERITIES:
        return jsonify(error="invalid severity"), 400
    q = (request.args.get("q") or "").strip()[:200] or None
    before = _before_id()
    try:
        rows = db.fetch_all(
            "SELECT id, batch_seq, device_ts_ms, received_at, severity, source, message "
            "FROM device_logs WHERE device_id = %s "
            "AND (%s::text IS NULL OR severity = %s) "
            "AND (%s::text IS NULL OR message ILIKE %s) "
            "AND (%s::bigint IS NULL OR id < %s) ORDER BY id DESC LIMIT %s",
            (device["id"], severity, severity, q, f"%{q}%" if q else None,
             before, before, _limit()),
        )
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(logs=_rows(rows), next_before=rows[-1]["id"] if rows else None)


@cloud_bp.get("/api/cloud/devices/<device_key>/diagnostics")
def device_diagnostics(device_key):
    _, device, err = _authorize(device_key, "view_diagnostics")
    if err:
        return err
    before = _before_id()
    try:
        rows = db.fetch_all(
            "SELECT id, received_at, test_name, passed, detail FROM diagnostic_results "
            "WHERE device_id = %s AND (%s::bigint IS NULL OR id < %s) "
            "ORDER BY id DESC LIMIT %s",
            (device["id"], before, before, _limit()),
        )
        events = db.fetch_all(
            "SELECT id, received_at, event_type, detail FROM device_events "
            "WHERE device_id = %s ORDER BY id DESC LIMIT %s",
            (device["id"], _limit(50)),
        )
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(diagnostics=_rows(rows), events=_rows(events),
                   next_before=rows[-1]["id"] if rows else None)


@cloud_bp.get("/api/cloud/devices/<device_key>/live")
def device_live(device_key):
    """Polling live view: latest reading + recent logs + status, age-labelled."""
    _, device, err = _authorize(device_key, "view_live")
    if err:
        return err
    try:
        latest = db.fetch_one(
            "SELECT id, batch_seq, device_ts_ms, received_at, gps_fix, latitude, "
            "longitude, altitude_m, speed_kmh, satellites, satellites_in_view, "
            "gps_state, accel_x_g, accel_y_g, accel_z_g, gyro_x_dps, gyro_y_dps, "
            "gyro_z_dps, temperature_c, imu_status FROM sensor_readings "
            "WHERE device_id = %s ORDER BY id DESC LIMIT 1",
            (device["id"],),
        )
        logs = db.fetch_all(
            "SELECT id, received_at, severity, source, message FROM device_logs "
            "WHERE device_id = %s ORDER BY id DESC LIMIT 50",
            (device["id"],),
        )
        status = _status_for(device["id"])
    except db.DatabaseUnavailable:
        return _db_error()
    age = _age_seconds(latest["received_at"]) if latest else None
    return jsonify(
        device=_jsonable(device), status=status,
        latest=_jsonable(latest) if latest else None,
        logs=_rows(logs),
        age_seconds=round(age, 1) if age is not None else None,
        stale=age is None or age > ONLINE_WINDOW_SECONDS,
        server_time=datetime.now(timezone.utc).isoformat(),
    )


@cloud_bp.get("/api/cloud/devices/<device_key>/export.csv")
def device_export(device_key):
    user, device, err = _authorize(device_key, "export_data")
    if err:
        return err
    try:
        rows = db.fetch_all(
            "SELECT id, batch_seq, packet_index, device_ts_ms, received_at, gps_fix, "
            "latitude, longitude, altitude_m, speed_kmh, satellites, gps_state, "
            "accel_x_g, accel_y_g, accel_z_g, gyro_x_dps, gyro_y_dps, gyro_z_dps, "
            "temperature_c, imu_status FROM sensor_readings "
            "WHERE device_id = %s ORDER BY id DESC LIMIT %s",
            (device["id"], EXPORT_CAP),
        )
    except db.DatabaseUnavailable:
        return _db_error()
    auth.audit(user["id"], "export", "device", device["id"],
               {"device_key": device_key, "rows": len(rows)})
    buf = io.StringIO()
    if rows:
        writer = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        for r in reversed(rows):
            writer.writerow(_jsonable(r))
    return Response(buf.getvalue(), mimetype="text/csv", headers={
        "Content-Disposition": f'attachment; filename="{device_key}-telemetry.csv"'})


# ---------------------------------------------------------------- admin: users
def _admin_count():
    row = db.fetch_one(
        "SELECT count(*) AS n FROM users u JOIN roles r ON r.id = u.role_id "
        "WHERE r.name = 'ADMIN' AND u.is_active")
    return row["n"] if row else 0


@cloud_bp.get("/api/admin/users")
@auth.require_admin
def admin_list_users():
    try:
        rows = db.fetch_all(
            "SELECT u.id, u.email, u.display_name, u.is_active, u.last_login_at, "
            "u.created_at, r.name AS role FROM users u JOIN roles r ON r.id = u.role_id "
            "ORDER BY u.created_at")
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(users=_rows(rows))


@cloud_bp.post("/api/admin/users")
@auth.require_admin
def admin_create_user():
    body = request.get_json(silent=True) or {}
    email = str(body.get("email", "")).strip().lower()
    password = body.get("password", "")
    role = str(body.get("role", "USER")).upper()
    if not auth.valid_email(email):
        return jsonify(error="valid email required"), 400
    if not isinstance(password, str) or len(password) < 10:
        return jsonify(error="password must be at least 10 characters"), 400
    if role not in ("ADMIN", "USER"):
        return jsonify(error="role must be ADMIN or USER"), 400
    try:
        row = db.execute(
            "INSERT INTO users (email, display_name, password_hash, role_id) "
            "VALUES (%s, %s, %s, %s) RETURNING id, email, display_name, is_active",
            (email, str(body.get("display_name", ""))[:100],
             generate_password_hash(password, method="pbkdf2:sha256"),
             1 if role == "ADMIN" else 2))
    except db.DatabaseUnavailable:
        return _db_error()
    except Exception:
        return jsonify(error="could not create user (email may already exist)"), 409
    auth.audit(auth.current_user()["id"], "user_create", "user", row["id"],
               {"email": email, "role": role})
    return jsonify(user={**_jsonable(row), "role": role}), 201


def _get_user(user_id):
    try:
        uuid.UUID(str(user_id))
    except (ValueError, TypeError):
        return None
    return db.fetch_one(
        "SELECT u.id, u.email, u.display_name, u.is_active, r.name AS role "
        "FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = %s", (user_id,))


@cloud_bp.patch("/api/admin/users/<user_id>")
@auth.require_admin
def admin_patch_user(user_id):
    body = request.get_json(silent=True) or {}
    try:
        target = _get_user(user_id)
        if target is None:
            return jsonify(error="user not found"), 404
        updates, params = [], []
        if "display_name" in body:
            updates.append("display_name = %s")
            params.append(str(body["display_name"])[:100])
        if "is_active" in body:
            if not isinstance(body["is_active"], bool):
                return jsonify(error="is_active must be boolean"), 400
            updates.append("is_active = %s")
            params.append(body["is_active"])
        if "role" in body:
            role = str(body["role"]).upper()
            if role not in ("ADMIN", "USER"):
                return jsonify(error="role must be ADMIN or USER"), 400
            updates.append("role_id = %s")
            params.append(1 if role == "ADMIN" else 2)
        if not updates:
            return jsonify(error="nothing to update"), 400
        # Never remove the last active admin.
        losing_admin = target["role"] == "ADMIN" and target["is_active"] and (
            body.get("is_active") is False
            or str(body.get("role", "ADMIN")).upper() != "ADMIN")
        if losing_admin and _admin_count() <= 1:
            return jsonify(error="cannot demote or deactivate the last admin"), 409
        row = db.execute(
            f"UPDATE users SET {', '.join(updates)} WHERE id = %s "
            "RETURNING id, email, display_name, is_active",
            (*params, user_id))
        if body.get("is_active") is False:
            db.execute("DELETE FROM user_sessions WHERE user_id = %s", (user_id,))
    except db.DatabaseUnavailable:
        return _db_error()
    auth.audit(auth.current_user()["id"], "user_update", "user", user_id,
               {k: body[k] for k in body if k in ("display_name", "is_active", "role")})
    return jsonify(user=_jsonable(row))


@cloud_bp.post("/api/admin/users/<user_id>/reset-password")
@auth.require_admin
def admin_reset_password(user_id):
    body = request.get_json(silent=True) or {}
    password = body.get("password", "")
    if not isinstance(password, str) or len(password) < 10:
        return jsonify(error="password must be at least 10 characters"), 400
    try:
        if _get_user(user_id) is None:
            return jsonify(error="user not found"), 404
        db.execute("UPDATE users SET password_hash = %s WHERE id = %s",
                   (generate_password_hash(password, method="pbkdf2:sha256"), user_id))
        db.execute("DELETE FROM user_sessions WHERE user_id = %s", (user_id,))
    except db.DatabaseUnavailable:
        return _db_error()
    auth.audit(auth.current_user()["id"], "password_reset", "user", user_id)
    return jsonify(ok=True)


# ---------------------------------------------------------------- admin: devices
@cloud_bp.get("/api/admin/devices")
@auth.require_admin
def admin_list_devices():
    return list_devices()


@cloud_bp.post("/api/admin/devices")
@auth.require_admin
def admin_create_device():
    body = request.get_json(silent=True) or {}
    device_key = str(body.get("device_key", "")).strip().lower()
    if not DEVICE_KEY_RE.match(device_key):
        return jsonify(error="device_key must match ^[a-z0-9][a-z0-9_-]{1,63}$"), 400
    try:
        row = db.execute(
            "INSERT INTO devices (device_key, display_name, description) "
            "VALUES (%s, %s, %s) RETURNING id, device_key, display_name, description, is_active",
            (device_key, str(body.get("display_name", ""))[:100],
             str(body.get("description", ""))[:500]))
    except db.DatabaseUnavailable:
        return _db_error()
    except Exception:
        return jsonify(error="could not create device (device_key may already exist)"), 409
    auth.audit(auth.current_user()["id"], "device_create", "device", row["id"],
               {"device_key": device_key})
    return jsonify(device=_jsonable(row)), 201


@cloud_bp.post("/api/admin/devices/<device_key>/credentials")
@auth.require_admin
def admin_create_credential(device_key):
    try:
        device = _get_device(device_key)
        if device is None:
            return jsonify(error="device not found"), 404
        token = secrets.token_urlsafe(32)
        row = db.execute(
            "INSERT INTO device_credentials (device_id, token_prefix, token_hash) "
            "VALUES (%s, %s, %s) RETURNING id, token_prefix, created_at",
            (device["id"], token[:8], hashlib.sha256(token.encode()).hexdigest()))
    except db.DatabaseUnavailable:
        return _db_error()
    auth.audit(auth.current_user()["id"], "credential_create", "device", device["id"],
               {"device_key": device_key, "credential_id": str(row["id"])})
    # Raw token is returned exactly once; only its hash is stored.
    return jsonify(credential={**_jsonable(row), "token": token,
                               "note": "Copy now: shown once, stored only as a hash."}), 201


@cloud_bp.post("/api/admin/devices/<device_key>/credentials/<credential_id>/revoke")
@auth.require_admin
def admin_revoke_credential(device_key, credential_id):
    try:
        uuid.UUID(str(credential_id))
    except (ValueError, TypeError):
        return jsonify(error="invalid credential id"), 400
    try:
        device = _get_device(device_key)
        if device is None:
            return jsonify(error="device not found"), 404
        row = db.execute(
            "UPDATE device_credentials SET revoked_at = now() "
            "WHERE id = %s AND device_id = %s AND revoked_at IS NULL RETURNING id",
            (credential_id, device["id"]))
    except db.DatabaseUnavailable:
        return _db_error()
    if row is None:
        return jsonify(error="credential not found or already revoked"), 404
    auth.audit(auth.current_user()["id"], "credential_revoke", "device", device["id"],
               {"device_key": device_key, "credential_id": credential_id})
    return jsonify(ok=True)


# ---------------------------------------------------------------- admin: permissions
@cloud_bp.get("/api/admin/permissions")
@auth.require_admin
def admin_list_permissions():
    try:
        rows = db.fetch_all(
            "SELECT p.user_id, u.email, p.device_id, d.device_key, p.view_status, "
            "p.view_live, p.view_logs, p.view_sensors, p.view_diagnostics, "
            "p.export_data, p.manage_device, p.updated_at "
            "FROM user_device_permissions p "
            "JOIN users u ON u.id = p.user_id JOIN devices d ON d.id = p.device_id "
            "ORDER BY u.email, d.device_key")
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(permissions=_rows(rows))


@cloud_bp.put("/api/admin/permissions")
@auth.require_admin
def admin_put_permission():
    body = request.get_json(silent=True) or {}
    user_id, device_key = body.get("user_id"), str(body.get("device_key", "")).lower()
    flags = {}
    for flag in PERMISSION_FLAGS:
        value = body.get(flag, False)
        if not isinstance(value, bool):
            return jsonify(error=f"{flag} must be boolean"), 400
        flags[flag] = value
    try:
        if _get_user(user_id) is None:
            return jsonify(error="user not found"), 404
        device = _get_device(device_key)
        if device is None:
            return jsonify(error="device not found"), 404
        row = db.execute(
            "INSERT INTO user_device_permissions (user_id, device_id, view_status, "
            "view_live, view_logs, view_sensors, view_diagnostics, export_data, "
            "manage_device, granted_by) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
            "ON CONFLICT (user_id, device_id) DO UPDATE SET view_status=EXCLUDED.view_status, "
            "view_live=EXCLUDED.view_live, view_logs=EXCLUDED.view_logs, "
            "view_sensors=EXCLUDED.view_sensors, view_diagnostics=EXCLUDED.view_diagnostics, "
            "export_data=EXCLUDED.export_data, manage_device=EXCLUDED.manage_device, "
            "granted_by=EXCLUDED.granted_by "
            "RETURNING user_id, device_id, view_status, view_live, view_logs, "
            "view_sensors, view_diagnostics, export_data, manage_device",
            (user_id, device["id"], flags["view_status"], flags["view_live"],
             flags["view_logs"], flags["view_sensors"], flags["view_diagnostics"],
             flags["export_data"], flags["manage_device"], auth.current_user()["id"]))
    except db.DatabaseUnavailable:
        return _db_error()
    auth.audit(auth.current_user()["id"], "permission_grant", "permission",
               f"{user_id}:{device_key}", flags)
    return jsonify(permission={**_jsonable(row), "device_key": device_key})


@cloud_bp.delete("/api/admin/permissions")
@auth.require_admin
def admin_delete_permission():
    body = request.get_json(silent=True) or {}
    user_id = body.get("user_id") or request.args.get("user_id")
    device_key = str(body.get("device_key") or request.args.get("device_key", "")).lower()
    try:
        device = _get_device(device_key)
        if device is None:
            return jsonify(error="device not found"), 404
        db.execute(
            "DELETE FROM user_device_permissions WHERE user_id = %s AND device_id = %s",
            (user_id, device["id"]))
    except db.DatabaseUnavailable:
        return _db_error()
    auth.audit(auth.current_user()["id"], "permission_revoke", "permission",
               f"{user_id}:{device_key}")
    return jsonify(ok=True)


@cloud_bp.get("/api/admin/audit")
@auth.require_admin
def admin_audit():
    before = _before_id()
    try:
        rows = db.fetch_all(
            "SELECT a.id, a.actor_user_id, u.email AS actor_email, a.action, "
            "a.target_type, a.target_id, a.detail, a.created_at "
            "FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id "
            "WHERE (%s::bigint IS NULL OR a.id < %s) ORDER BY a.id DESC LIMIT %s",
            (before, before, _limit()))
    except db.DatabaseUnavailable:
        return _db_error()
    return jsonify(audit=_rows(rows), next_before=rows[-1]["id"] if rows else None)
