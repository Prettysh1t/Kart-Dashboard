"""CSV / JSON-lines recording and loading of recordings."""
import csv
import json
import math
import re
import threading
import time
from datetime import datetime
from pathlib import Path

BASE_COLS = ["timestamp", "device_ms", "latitude", "longitude", "altitude", "speed", "satellites", "gps_fix",
             "acc_x", "acc_y", "acc_z", "gyro_x", "gyro_y", "gyro_z", "g_force", "g_force_raw",
             "acceleration_mps2", "g_dynamic"]
MAX_POINTS = 20000          # history charts are down-sampled to this
NAME_RE = re.compile(r"^[\w\-. ]+\.(csv|jsonl)$")


def flatten(p):
    """Processed packet -> flat dict. Extra sensor blocks become extra_<block>_<key>."""
    g, a, y, c = p["gps"], p["accelerometer"], p["gyroscope"], p["calculated"]
    row = {
        "timestamp": round(p["pc_time"], 3), "device_ms": p["device_ms"],
        "latitude": g["latitude"], "longitude": g["longitude"], "altitude": g["altitude"], "speed": g["speed"],
        "satellites": g["satellites"], "gps_fix": int(g["fix"]),
        "acc_x": a["x"], "acc_y": a["y"], "acc_z": a["z"], "gyro_x": y["x"], "gyro_y": y["y"], "gyro_z": y["z"],
        "g_force": c.get("g_force"), "g_force_raw": c.get("g_force_raw"),
        "acceleration_mps2": c.get("acceleration_mps2"), "g_dynamic": c.get("g_dynamic"),
    }
    for blk, vals in p["extras"].items():
        for k, v in vals.items():
            row[f"extra_{blk}_{k}"] = v
    return row


class DataLogger:
    def __init__(self, folder):
        self.dir = Path(folder)
        self.dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._fh = self._writer = None
        self.recording = False
        self.fmt = "csv"
        self.name = ""
        self.samples = 0
        self.t0 = 0.0
        self._cols = None
        self._last_flush = 0.0

    # ------------------------------------------------------------ recording
    def start(self, fmt="csv"):
        with self._lock:
            if self.recording:
                return self._status()
            self.fmt = "jsonl" if fmt in ("json", "jsonl") else "csv"
            self.name = datetime.now().strftime("rec_%Y%m%d_%H%M%S") + "." + self.fmt
            self._fh = open(self.dir / self.name, "w", newline="", encoding="utf-8")
            self._writer, self._cols = None, None
            self.samples, self.t0, self.recording = 0, time.time(), True
            return self._status()

    def stop(self):
        with self._lock:
            if self.recording:
                self._fh.close()
                self.recording = False
            return self._status()

    def write(self, p):
        if not self.recording:
            return
        with self._lock:
            if not self.recording:
                return
            row = flatten(p)
            if self.fmt == "csv":
                if self._writer is None:                       # header fixed by the first packet
                    self._cols = BASE_COLS + sorted(k for k in row if k.startswith("extra_"))
                    self._writer = csv.DictWriter(self._fh, fieldnames=self._cols, extrasaction="ignore")
                    self._writer.writeheader()
                self._writer.writerow({k: ("" if v is None else v) for k, v in row.items()})
            else:
                self._fh.write(json.dumps(row) + "\n")
            self.samples += 1
            if time.time() - self._last_flush > 1:
                self._fh.flush()
                self._last_flush = time.time()

    def status(self):
        with self._lock:
            return self._status()

    def _status(self):
        return {"recording": self.recording, "file": self.name if self.recording else "", "format": self.fmt,
                "samples": self.samples, "duration": (time.time() - self.t0) if self.recording else 0.0}

    # ------------------------------------------------------------ files
    def list(self):
        files = [f for f in self.dir.iterdir() if f.is_file() and NAME_RE.match(f.name)]
        files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
        return [{"name": f.name, "size": f.stat().st_size, "modified": f.stat().st_mtime} for f in files]

    def path(self, name):
        if not NAME_RE.match(name or ""):
            raise FileNotFoundError(name)
        p = self.dir / name
        if not p.is_file():
            raise FileNotFoundError(name)
        return p

    def load(self, name):
        p = self.path(name)
        with open(p, newline="", encoding="utf-8") as fh:
            if p.suffix == ".csv":
                rows = list(csv.DictReader(fh))
            else:
                rows = []
                for ln in fh:
                    try:
                        rows.append(json.loads(ln))
                    except ValueError:
                        pass                                     # skip a half-written last line
        n_total = len(rows)
        step = max(1, math.ceil(n_total / MAX_POINTS))
        rows = rows[::step]

        def f(r, k):
            try:
                v = float(r.get(k))
                return v if math.isfinite(v) else None
            except (TypeError, ValueError):
                return None

        if not rows:
            return {"name": name, "n": 0, "t": []}
        t0 = f(rows[0], "timestamp") or 0.0
        out = {"name": name, "n": n_total, "step": step, "t": [(f(r, "timestamp") or t0) - t0 for r in rows]}
        for k in ("g_force", "acc_x", "acc_y", "acc_z", "gyro_x", "gyro_y", "gyro_z", "speed", "altitude"):
            out[k] = [f(r, k) for r in rows]
        out["route"] = [[f(r, "latitude"), f(r, "longitude")] for r in rows
                        if f(r, "latitude") is not None and f(r, "longitude") is not None]
        gs = [v for v in out["g_force"] if v is not None]
        sp = [v for v in out["speed"] if v is not None]
        out["summary"] = {"duration": out["t"][-1], "max_g": max(gs) if gs else None, "min_g": min(gs) if gs else None,
                          "avg_g": sum(gs) / len(gs) if gs else None, "max_speed": max(sp) if sp else None,
                          "avg_speed": sum(sp) / len(sp) if sp else None}
        return out
