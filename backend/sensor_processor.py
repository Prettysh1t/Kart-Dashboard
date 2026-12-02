"""Validates raw device packets, filters the accelerometer and derives values.

Sections of the processed packet (kept strictly separate):
  gps            - as reported by the device
  accelerometer  - filtered x/y/z in g (+ raw)
  gyroscope      - x/y/z in deg/s
  calculated     - G-force, m/s^2, dynamic G (gravity removed), running stats
  extras         - ANY other numeric block the firmware sends (new sensors
                   appear automatically; no code change needed)
"""
import math
import threading
import time
from collections import deque

G_TO_MPS2 = 9.80665
CORE_KEYS = {"timestamp", "gps", "accelerometer", "gyroscope", "status"}
DEFAULTS = {
    "filter": "ema",        # none | ema | sma
    "ema_alpha": 0.30,      # 0.01..1  (1 = no smoothing)
    "sma_window": 5,        # 1..100 samples
    "gravity_tau": 1.0,     # seconds, low-pass used to estimate gravity for dynamic G
    "history_len": 2000,    # server-side rolling history (packets)
    "ui_hz": 25,            # max packets/s pushed to the browser
}
GPS_STALE_MS = 5000


def _num(v, lim=None):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError("not a number")
    v = float(v)
    if not math.isfinite(v) or (lim is not None and abs(v) > lim):
        raise ValueError("out of range")
    return v


def _opt(v, lim=None):
    return None if v is None else _num(v, lim)


def _norm(v):
    return math.sqrt(sum(c * c for c in v))


class SensorProcessor:
    def __init__(self, **cfg):
        self.cfg = {**DEFAULTS, **cfg}
        self._lock = threading.Lock()
        self.history = deque(maxlen=int(self.cfg["history_len"]))
        self._arrivals = deque(maxlen=500)
        self.seq = 0
        self.last = None
        self.reset_filters()
        self.reset_stats()

    # ------------------------------------------------------------ config
    def configure(self, **kw):
        with self._lock:
            c = self.cfg
            if kw.get("filter") in ("none", "ema", "sma"):
                c["filter"] = kw["filter"]
            if "ema_alpha" in kw:
                c["ema_alpha"] = min(1.0, max(0.01, float(kw["ema_alpha"])))
            if "sma_window" in kw:
                c["sma_window"] = min(100, max(1, int(kw["sma_window"])))
            if "gravity_tau" in kw:
                c["gravity_tau"] = min(30.0, max(0.1, float(kw["gravity_tau"])))
            if "ui_hz" in kw:
                c["ui_hz"] = min(100, max(1, int(kw["ui_hz"])))
            if "history_len" in kw:
                c["history_len"] = min(50000, max(100, int(kw["history_len"])))
                self.history = deque(self.history, maxlen=c["history_len"])
            self.reset_filters()
            return dict(c)

    def reset_filters(self):
        self._ema = None
        self._sma = [deque(maxlen=int(self.cfg["sma_window"])) for _ in range(3)]
        self._grav = None
        self._last_t = None

    def reset_stats(self):
        self.stat = {"n": 0, "sum": 0.0, "min": None, "max": None}

    # ------------------------------------------------------------ helpers
    def data_rate(self):
        now = time.monotonic()
        a = [t for t in self._arrivals if now - t <= 2.0]
        return round((len(a) - 1) / (a[-1] - a[0]), 1) if len(a) >= 2 and a[-1] > a[0] else 0.0

    def _filter(self, raw):
        f = self.cfg["filter"]
        if f == "ema":
            a = self.cfg["ema_alpha"]
            self._ema = list(raw) if self._ema is None else [a * x + (1 - a) * e for x, e in zip(raw, self._ema)]
            return list(self._ema)
        if f == "sma":
            out = []
            for i, x in enumerate(raw):
                self._sma[i].append(x)
                out.append(sum(self._sma[i]) / len(self._sma[i]))
            return out
        return list(raw)

    # ------------------------------------------------------------ main
    def process(self, pkt, now=None):
        """Raises ValueError/KeyError/TypeError on a malformed packet."""
        if not isinstance(pkt, dict):
            raise ValueError("packet is not an object")
        now = now or time.time()
        with self._lock:
            self.seq += 1
            self._arrivals.append(time.monotonic())

            # ---- GPS
            gp = pkt.get("gps") or {}
            lat, lon = _opt(gp.get("latitude"), 90), _opt(gp.get("longitude"), 180)
            fix = bool(gp.get("fix")) and lat is not None and lon is not None
            age = _opt(gp.get("age_ms"))
            state = "NO FIX"
            if fix:
                state = "STALE" if (age is not None and age > GPS_STALE_MS) else "FIX"
            sats = _opt(gp.get("satellites"))
            gps = {
                "fix": fix, "state": state, "latitude": lat if fix else None, "longitude": lon if fix else None,
                "altitude": _opt(gp.get("altitude")) if fix else None,
                "speed": _opt(gp.get("speed"), 1000) if fix else None,      # km/h
                "satellites": int(sats) if sats is not None else None,
                "sats_in_view": gp.get("sats_in_view"), "age_ms": age, "device_state": gp.get("state"),
            }

            # ---- accelerometer / gyro / calculated
            acc = pkt.get("accelerometer")
            gyr = pkt.get("gyroscope")
            dev_status = pkt.get("status") if isinstance(pkt.get("status"), dict) else {}
            calc = {"valid": False}
            if acc is not None:
                raw = [_num(acc[k], 16) for k in "xyz"]
                flt = self._filter(raw)
                g = _norm(flt)
                dt = (now - self._last_t) if self._last_t else None
                if self._grav is None or dt is None or dt > 0.5 or dt <= 0:
                    self._grav = list(flt)
                else:
                    al = math.exp(-dt / self.cfg["gravity_tau"])
                    self._grav = [al * gv + (1 - al) * x for gv, x in zip(self._grav, flt)]
                self._last_t = now
                dyn = [x - gv for x, gv in zip(flt, self._grav)]
                st = self.stat
                st["n"] += 1
                st["sum"] += g
                st["min"] = g if st["min"] is None else min(st["min"], g)
                st["max"] = g if st["max"] is None else max(st["max"], g)
                calc = {
                    "valid": True, "g_force": g, "g_force_raw": _norm(raw), "acceleration_mps2": g * G_TO_MPS2,
                    "g_dynamic": _norm(dyn), "dynamic_mps2": _norm(dyn) * G_TO_MPS2,
                    "dynamic": dict(zip("xyz", dyn)),
                    "stats": {"current": g, "min": st["min"], "max": st["max"], "avg": st["sum"] / st["n"], "n": st["n"]},
                }
                accel = {"valid": True, **dict(zip("xyz", flt)), "raw": dict(zip("xyz", raw))}
            else:
                self._last_t = None
                accel = {"valid": False, "x": None, "y": None, "z": None}
            gyro = ({"valid": True, **dict(zip("xyz", [_num(gyr[k], 2500) for k in "xyz"]))}
                    if gyr is not None else {"valid": False, "x": None, "y": None, "z": None})

            # ---- extras (modular: any other numeric block)
            extras = {}
            for k, v in pkt.items():
                if k in CORE_KEYS:
                    continue
                if isinstance(v, dict):
                    vals = {kk: float(vv) for kk, vv in v.items()
                            if isinstance(vv, (int, float)) and not isinstance(vv, bool) and math.isfinite(vv)}
                elif isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
                    vals = {"value": float(v)}
                else:
                    continue
                if vals:
                    extras[k] = vals

            imu = str(dev_status.get("imu", "OK" if accel["valid"] else "NO DATA"))
            out = {
                "seq": self.seq, "pc_time": now, "device_ms": _opt(pkt.get("timestamp")),
                "gps": gps, "accelerometer": accel, "gyroscope": gyro, "calculated": calc, "extras": extras,
                "device_status": {"imu": imu if accel["valid"] or imu != "OK" else "NO DATA"},
            }
            self.last = out
            self.history.append(out)
            return out
