"""Authentication & authorization for the cloud API (Phase 4).

- Passwords: werkzeug pbkdf2 hashes (users.password_hash). Plaintext
  passwords are never stored or logged.
- Sessions: random token in an httpOnly cookie; only its SHA-256 hash is
  stored (user_sessions.token_hash). Deleting the row revokes the session;
  users.is_active=false suspends the account. Both are checked on every
  request, so revocation takes effect on the very next request.
- Roles: ADMIN bypasses user_device_permissions; USER needs an explicit
  permission row per device (enforced in api_cloud.py via SQL joins).
- Bootstrap: the first ADMIN is created exactly once via
  POST /api/auth/bootstrap, guarded by the BOOTSTRAP_ADMIN_TOKEN env var
  and restricted to the ADMIN_EMAIL env var. Delete BOOTSTRAP_ADMIN_TOKEN
  from Render after bootstrapping.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from functools import wraps

from flask import Blueprint, g, jsonify, request
from werkzeug.security import check_password_hash, generate_password_hash

import db

auth_bp = Blueprint("auth", __name__)

COOKIE_NAME = "kart_session"
SESSION_DAYS = 7
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

# Simple in-memory login rate limit: 10 failures / 10 minutes per IP+email.
# (Single gunicorn worker on Render free tier; resets on restart. This is a
# speed bump against password guessing, not a substitute for strong passwords.)
_login_failures = {}
_login_lock = threading.Lock()
RATE_LIMIT_MAX = 10
RATE_LIMIT_WINDOW = 600


# ---------------------------------------------------------------- helpers
def _hash_token(token):
    return hashlib.sha256(token.encode()).hexdigest()


def _now():
    return datetime.now(timezone.utc)


def valid_email(email):
    return isinstance(email, str) and len(email) <= 254 and bool(EMAIL_RE.match(email))


def audit(actor_user_id, action, target_type="", target_id="", detail=None):
    """Best-effort audit insert; never breaks the request it describes."""
    try:
        db.execute(
            "INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, detail, ip_address) "
            "VALUES (%s, %s, %s, %s, %s::jsonb, %s)",
            (actor_user_id, action, target_type, str(target_id),
             json.dumps(detail or {}), request.remote_addr),
        )
    except Exception:
        pass


def public_user(user):
    return {
        "id": str(user["id"]),
        "email": user["email"],
        "display_name": user.get("display_name") or "",
        "role": user["role"],
        "is_active": bool(user["is_active"]),
    }


def current_user():
    """Resolve the session cookie to a user dict, or None. Cached per request."""
    if hasattr(g, "_current_user"):
        return g._current_user
    user = None
    token = request.cookies.get(COOKIE_NAME, "")
    if token:
        try:
            row = db.fetch_one(
                "SELECT u.id, u.email, u.display_name, u.is_active, r.name AS role, "
                "s.expires_at AS session_expires_at "
                "FROM user_sessions s "
                "JOIN users u ON u.id = s.user_id "
                "JOIN roles r ON r.id = u.role_id "
                "WHERE s.token_hash = %s",
                (_hash_token(token),),
            )
        except db.DatabaseUnavailable:
            row = None
        if row and row["is_active"]:
            expires = row["session_expires_at"]
            if isinstance(expires, str):
                expires = datetime.fromisoformat(expires)
            if expires.tzinfo is None:
                expires = expires.replace(tzinfo=timezone.utc)
            if expires > _now():
                user = row
    g._current_user = user
    return user


def require_login(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        if current_user() is None:
            return jsonify(error="login required"), 401
        return view(*args, **kwargs)
    return wrapped


def require_admin(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        user = current_user()
        if user is None:
            return jsonify(error="login required"), 401
        if user["role"] != "ADMIN":
            return jsonify(error="admin access required"), 403
        return view(*args, **kwargs)
    return wrapped


def _rate_limited(key):
    now = time.monotonic()
    with _login_lock:
        hits = [t for t in _login_failures.get(key, []) if now - t < RATE_LIMIT_WINDOW]
        _login_failures[key] = hits
        return len(hits) >= RATE_LIMIT_MAX


def _record_failure(key):
    with _login_lock:
        _login_failures.setdefault(key, []).append(time.monotonic())


def _clear_failures(key):
    with _login_lock:
        _login_failures.pop(key, None)


def _set_session_cookie(resp, token):
    secure = os.environ.get("SESSION_COOKIE_SECURE", "").strip() == "1" or db.cloud_mode()
    resp.set_cookie(
        COOKIE_NAME, token,
        max_age=SESSION_DAYS * 86400,
        httponly=True, samesite="Lax", secure=secure, path="/",
    )
    return resp


# ---------------------------------------------------------------- routes
@auth_bp.post("/api/auth/bootstrap")
def bootstrap():
    """Create the first ADMIN. Works only while no ADMIN user exists."""
    expected_token = os.environ.get("BOOTSTRAP_ADMIN_TOKEN", "")
    admin_email = os.environ.get("ADMIN_EMAIL", "").strip().lower()
    supplied = request.headers.get("X-Bootstrap-Token", "")
    if not expected_token or not admin_email or not hmac.compare_digest(supplied, expected_token):
        return jsonify(error="bootstrap unavailable"), 403
    body = request.get_json(silent=True) or {}
    email = str(body.get("email", "")).strip().lower()
    password = body.get("password", "")
    if email != admin_email:
        return jsonify(error="email does not match ADMIN_EMAIL"), 403
    if not isinstance(password, str) or len(password) < 10:
        return jsonify(error="password must be at least 10 characters"), 400
    try:
        existing = db.fetch_one(
            "SELECT count(*) AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.name = 'ADMIN'"
        )
        if existing and existing["n"] > 0:
            return jsonify(error="admin already exists; bootstrap is disabled"), 409
        row = db.execute(
            "INSERT INTO users (email, display_name, password_hash, role_id) "
            "VALUES (%s, %s, %s, 1) RETURNING id, email, display_name, is_active",
            (email, str(body.get("display_name", ""))[:100],
             generate_password_hash(password, method="pbkdf2:sha256")),
        )
    except db.DatabaseUnavailable:
        return jsonify(error="database unavailable"), 503
    audit(row["id"], "admin_bootstrap", "user", row["id"], {"email": email})
    return jsonify(ok=True, user={**public_user({**row, "role": "ADMIN"}),
                                   "note": "Delete BOOTSTRAP_ADMIN_TOKEN from Render env now."}), 201


@auth_bp.post("/api/auth/login")
def login():
    body = request.get_json(silent=True) or {}
    email = str(body.get("email", "")).strip().lower()
    password = body.get("password", "")
    key = f"{request.remote_addr}|{email}"
    if _rate_limited(key):
        return jsonify(error="too many login attempts; try again later"), 429
    generic = (jsonify(error="invalid email or password"), 401)
    if not valid_email(email) or not isinstance(password, str) or not password:
        _record_failure(key)
        return generic
    try:
        user = db.fetch_one(
            "SELECT u.id, u.email, u.display_name, u.password_hash, u.is_active, r.name AS role "
            "FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = %s",
            (email,),
        )
    except db.DatabaseUnavailable:
        return jsonify(error="database unavailable"), 503
    if (not user or not user["is_active"] or not user.get("password_hash")
            or not check_password_hash(user["password_hash"], password)):
        _record_failure(key)
        audit(user["id"] if user else None, "login_failed", "user",
              user["id"] if user else "", {"email": email})
        return generic
    _clear_failures(key)
    token = secrets.token_urlsafe(32)
    try:
        db.execute(
            "INSERT INTO user_sessions (user_id, token_hash, expires_at, ip_address, user_agent) "
            "VALUES (%s, %s, %s, %s, %s)",
            (user["id"], _hash_token(token), _now() + timedelta(days=SESSION_DAYS),
             request.remote_addr, request.headers.get("User-Agent", "")[:300]),
        )
        db.execute("UPDATE users SET last_login_at = now() WHERE id = %s", (user["id"],))
    except db.DatabaseUnavailable:
        return jsonify(error="database unavailable"), 503
    audit(user["id"], "login", "user", user["id"], {"email": email})
    return _set_session_cookie(jsonify(ok=True, user=public_user(user)), token)


@auth_bp.post("/api/auth/logout")
def logout():
    user = current_user()
    token = request.cookies.get(COOKIE_NAME, "")
    if token:
        try:
            db.execute("DELETE FROM user_sessions WHERE token_hash = %s", (_hash_token(token),))
        except db.DatabaseUnavailable:
            pass
    if user:
        audit(user["id"], "logout", "user", user["id"])
    resp = jsonify(ok=True)
    resp.delete_cookie(COOKIE_NAME, path="/")
    g._current_user = None
    return resp


@auth_bp.get("/api/auth/me")
def me():
    user = current_user()
    if user is None:
        return jsonify(error="login required"), 401
    return jsonify(user=public_user(user))
