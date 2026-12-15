"""Local telemetry server.  Run:  python backend/app.py   ->  http://localhost:5000

Serial thread -> SensorProcessor -> (DataLogger, SSE hub) -> browser.
The serial thread never touches the web layer except through a bounded,
drop-oldest queue per browser, so a slow tab can never stall the reader.
"""
import argparse
import os
import json
import logging
import queue
import threading
import time
import webbrowser
from collections import deque
from pathlib import Path

from flask import Flask, Response, abort, jsonify, request, send_file, send_from_directory

import auth
import db
from api_cloud import cloud_bp
from auth import auth_bp
from data_logger import DataLogger
from sensor_processor import SensorProcessor
from serial_manager import SerialManager, list_ports

ROOT = Path(__file__).resolve().parent.parent
FRONTEND, DATA = ROOT / "frontend", ROOT / "data"
SETTINGS_FILE = DATA / "settings.json"

app = Flask(__name__, static_folder=None)
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
app.register_blueprint(auth_bp)
app.register_blueprint(cloud_bp)


# ------------------------------------------------- cloud-mode access guard
# Local mode (DATABASE_URL unset, or ENABLE_SERIAL=1): original behaviour,
# no login, USB serial dashboard as before.
# Cloud mode (DATABASE_URL set, e.g. Render): the legacy serial/control
# routes require an ADMIN session and /api/status requires any login, so
# the previously open API is closed. /api/status response shape is
# unchanged; only authentication was added. Cloud data routes enforce
# per-device permissions in api_cloud.py.
_ADMIN_ONLY_PREFIXES = (
    "/api/stream", "/api/ports", "/api/history", "/api/connect",
    "/api/disconnect", "/api/reconnect", "/api/settings", "/api/stats/",
    "/api/record/", "/api/recordings",
)


@app.before_request
def cloud_access_guard():
    if not db.cloud_mode():
        return None
    path = request.path
    if path == "/api/status":
        if auth.current_user() is None:
            return jsonify(error="login required"), 401
        return None
    if path.startswith(_ADMIN_ONLY_PREFIXES):
        user = auth.current_user()
        if user is None:
            return jsonify(error="login required"), 401
        if user["role"] != "ADMIN":
            return jsonify(error="admin access required"), 403
    return None


# ---------------------------------------------------------------- settings
def load_settings():
    try:
        return json.loads(SETTINGS_FILE.read_text())
    except Exception:
        return {}


def save_settings():
    try:
        DATA.mkdir(parents=True, exist_ok=True)
        SETTINGS_FILE.write_text(json.dumps({"port": serial_mgr.port, "baud": serial_mgr.baud, **processor.cfg}, indent=2))
    except OSError:
        pass


# ---------------------------------------------------------------- SSE hub
class Hub:
    def __init__(self):
        self.clients, self.lock = set(), threading.Lock()

    def subscribe(self):
        q = queue.Queue(maxsize=300)
        with self.lock:
            self.clients.add(q)
        return q

    def unsubscribe(self, q):
        with self.lock:
            self.clients.discard(q)

    def publish(self, event, data):
        msg = (event, data)
        with self.lock:
            clients = list(self.clients)
        for q in clients:
            try:
                q.put_nowait(msg)
            except queue.Full:                 # slow browser: drop its oldest message
                try:
                    q.get_nowait()
                    q.put_nowait(msg)
                except Exception:
                    pass


hub = Hub()
saved = load_settings()
processor = SensorProcessor(**{k: v for k, v in saved.items() if k not in ("port", "baud")})
logger = DataLogger(DATA / "recordings")
device_log = deque(maxlen=200)
_last_pub = 0.0


def on_packet(pkt):
    global _last_pub
    p = processor.process(pkt)                 # raises on a malformed packet -> counted as bad
    logger.write(p)                            # every packet is recorded...
    now = time.monotonic()
    if now - _last_pub >= 1.0 / processor.cfg["ui_hz"]:   # ...but the browser gets a capped rate
        _last_pub = now
        hub.publish("packet", p)


def on_text(line):
    entry = {"t": time.time(), "line": line}
    device_log.append(entry)
    hub.publish("log", entry)


serial_mgr = SerialManager(on_packet, on_text, port=saved.get("port"), baud=int(saved.get("baud", 115200)))


def build_status():
    last = processor.last
    return {**serial_mgr.snapshot(), "data_rate": processor.data_rate(), "recording": logger.status(),
            "gps_state": last["gps"]["state"] if last else "NO DATA",
            "imu_state": last["device_status"]["imu"] if last else "NO DATA",
            "settings": processor.cfg, "server_time": time.time()}


def status_ticker():
    while True:
        hub.publish("status", build_status())
        time.sleep(0.5)


# Under gunicorn the __main__ block never runs, so start the ticker here
if __name__ != "__main__":
    threading.Thread(target=status_ticker, daemon=True).start()


# ---------------------------------------------------------------- routes
@app.route("/")
def index():
    return send_from_directory(FRONTEND, "index.html")


@app.route("/<path:name>")
def static_files(name):
    if name.startswith("api/"):
        abort(404)
    return send_from_directory(FRONTEND, name)


@app.route("/api/stream")
def stream():
    q = hub.subscribe()

    def gen():
        try:
            yield "retry: 1000\n\n"
            while True:
                try:
                    ev, data = q.get(timeout=10)
                except queue.Empty:
                    yield ": ping\n\n"
                    continue
                yield f"event: {ev}\ndata: {json.dumps(data)}\n\n"
        finally:
            hub.unsubscribe(q)

    return Response(gen(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/ports")
def api_ports():
    return jsonify(list_ports())


@app.route("/api/status")
def api_status():
    return jsonify({**build_status(), "log": list(device_log)[-60:]})


@app.route("/api/history")
def api_history():
    n = min(int(request.args.get("n", 300)), 2000)
    return jsonify(list(processor.history)[-n:])


@app.post("/api/connect")
def api_connect():
    d = request.get_json(silent=True) or {}
    try:
        baud = int(d["baud"]) if d.get("baud") else None
    except ValueError:
        return jsonify(error="invalid baud rate"), 400
    serial_mgr.connect(d.get("port") or None, baud)
    save_settings()
    return jsonify(ok=True)


@app.post("/api/disconnect")
def api_disconnect():
    serial_mgr.disconnect()
    return jsonify(ok=True)


@app.post("/api/reconnect")
def api_reconnect():
    serial_mgr.reconnect()
    return jsonify(ok=True)


@app.route("/api/settings", methods=["GET", "POST"])
def api_settings():
    if request.method == "POST":
        try:
            processor.configure(**(request.get_json(silent=True) or {}))
        except (TypeError, ValueError):
            return jsonify(error="invalid setting"), 400
        save_settings()
    return jsonify(processor.cfg)


@app.post("/api/stats/reset")
def api_stats_reset():
    processor.reset_stats()
    return jsonify(ok=True)


@app.post("/api/record/start")
def api_rec_start():
    return jsonify(logger.start((request.get_json(silent=True) or {}).get("format", "csv")))


@app.post("/api/record/stop")
def api_rec_stop():
    return jsonify(logger.stop())


@app.route("/api/recordings")
def api_recordings():
    return jsonify(logger.list())


@app.route("/api/recordings/<name>")
def api_recording(name):
    try:
        return jsonify(logger.load(name))
    except FileNotFoundError:
        abort(404)


@app.route("/api/recordings/<name>/download")
def api_recording_dl(name):
    try:
        return send_file(logger.path(name), as_attachment=True)
    except FileNotFoundError:
        abort(404)


# ---------------------------------------------------------------- main
if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=5000)
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    threading.Thread(target=status_ticker, daemon=True).start()
    url = f"http://localhost:{args.port}"
    print(f"\n  Telemetry dashboard: {url}   (Ctrl+C to stop)\n")
    if not args.no_browser:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    try:
        app.run(host="127.0.0.1", port=args.port, threaded=True, debug=False)
    finally:
        logger.stop()
        serial_mgr.stop()
