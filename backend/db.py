"""Neon PostgreSQL access for the cloud API (Phase 4).

Design notes:
- Lazy: importing this module never connects and never requires psycopg,
  so the local USB-serial dashboard still boots with DATABASE_URL unset
  and without the psycopg package installed.
- DATABASE_URL comes only from the environment (Render Environment /
  local shell). It is never read from a file in the repo and never logged.
- One short-lived connection per query. Neon DATABASE_URL is expected to
  be the *pooled* connection string, which is built for exactly this.
- All SQL in the codebase is parameterized; callers pass %s placeholders.
- Tests monkeypatch fetch_all / fetch_one / execute with a fake layer.
"""
import os


class DatabaseUnavailable(RuntimeError):
    """Raised when DATABASE_URL is unset or the database cannot be reached."""


def database_url():
    return os.environ.get("DATABASE_URL", "").strip()


def cloud_mode():
    """Cloud mode = a database is configured and serial was not forced on.

    ENABLE_SERIAL=1 keeps the original local behaviour even if a
    DATABASE_URL happens to be present in the shell environment.
    """
    if os.environ.get("ENABLE_SERIAL", "").strip() == "1":
        return False
    return bool(database_url())


def _connect():
    url = database_url()
    if not url:
        raise DatabaseUnavailable("DATABASE_URL is not set")
    try:
        import psycopg
        from psycopg.rows import dict_row
    except ImportError as exc:  # pragma: no cover - deployment error path
        raise DatabaseUnavailable("psycopg is not installed") from exc
    try:
        return psycopg.connect(url, row_factory=dict_row, connect_timeout=10)
    except Exception as exc:
        # Never include the URL (it contains the password) in the message.
        raise DatabaseUnavailable(f"database connection failed: {type(exc).__name__}") from exc


def fetch_all(sql, params=()):
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall()


def fetch_one(sql, params=()):
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchone()


def execute(sql, params=()):
    """Run a write statement; returns the first RETURNING row or None."""
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(sql, params)
            row = None
            if cur.description is not None:
                row = cur.fetchone()
        conn.commit()
        return row


def health():
    """True if a trivial query succeeds. Never raises, never leaks details."""
    if not database_url():
        return False
    try:
        row = fetch_one("SELECT 1 AS ok")
        return bool(row and row.get("ok") == 1)
    except Exception:
        return False
