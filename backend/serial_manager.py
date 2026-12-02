"""Background serial reader: auto-detect, auto-reconnect, tolerant line parser.

Line protocol (from the firmware):
    {json}*HH     JSON packet + XOR checksum (checksum optional)
    # text        human-readable device log (shown in the dashboard log)
    anything else (ESP32 boot ROM noise etc.) is logged and ignored.
Port name "SIMULATOR" produces synthetic data so the dashboard can be tried
without hardware.
"""
import json
import math
import random
import re
import threading
import time

import serial
import serial.tools.list_ports

SIM_PORT = "SIMULATOR"
LIKELY_VIDS = {0x1A86, 0x303A, 0x10C4, 0x0403, 0x2341, 0x2A03}  # CH34x/CH343, Espressif, CP210x, FTDI, Arduino
CHK_RE = re.compile(r"\*([0-9A-Fa-f]{2})$")


def list_ports():
    out = []
    for p in serial.tools.list_ports.comports():
        desc = p.description or ""
        if "bluetooth" in desc.lower():
            continue
        out.append({"device": p.device, "description": desc, "hwid": p.hwid,
                    "likely": p.vid in LIKELY_VIDS or any(s in desc.upper() for s in ("CH34", "CP210", "USB SERIAL", "ESP", "ARDUINO"))})
    out.sort(key=lambda d: (not d["likely"], d["device"]))
    out.append({"device": SIM_PORT, "description": "Built-in test data generator", "hwid": "", "likely": False})
    return out


class SerialManager:
    def __init__(self, on_packet, on_text, port=None, baud=115200):
        self.on_packet, self.on_text = on_packet, on_text
        self.port, self.baud = port, baud
        self.want = True               # False after a manual Disconnect
        self._restart = threading.Event()
        self._stop = threading.Event()
        self.state = "DISCONNECTED"
        self.active_port = None
        self.last_error = ""
        self.packets_ok = self.packets_bad = self.bytes_rx = 0
        self.last_rx = 0.0             # monotonic time of last good packet
        self.connected_at = 0.0
        threading.Thread(target=self._run, daemon=True, name="serial").start()

    # ------------------------------------------------------------ control API
    def connect(self, port=None, baud=None):
        if port:
            self.port = port
        if baud:
            self.baud = int(baud)
        self.want = True
        self._restart.set()

    def disconnect(self):
        self.want = False
        self._restart.set()

    def reconnect(self):
        self.want = True
        self._restart.set()

    def stop(self):
        self._stop.set()
        self._restart.set()

    def snapshot(self):
        age = (time.monotonic() - self.last_rx) * 1000 if self.last_rx else None
        state = self.state
        if state == "CONNECTED" and (age is None or age > 3000) and time.monotonic() - self.connected_at > 3:
            state = "NO DATA"
        return {"state": state, "port": self.active_port or self.port, "baud": self.baud, "auto_reconnect": self.want,
                "last_error": self.last_error, "packets_ok": self.packets_ok, "packets_bad": self.packets_bad,
                "bytes_rx": self.bytes_rx, "last_packet_age_ms": age}

    def last_packet_age_ms(self):
        return (time.monotonic() - self.last_rx) * 1000 if self.last_rx else None

    # ------------------------------------------------------------ internals
    def _autodetect(self):
        ports = [p for p in list_ports() if p["device"] != SIM_PORT]
        if self.port and any(p["device"] == self.port for p in ports):
            return self.port
        likely = [p for p in ports if p["likely"]]
        return likely[0]["device"] if likely else None

    def _wait(self, sec):
        self._restart.wait(sec)

    def _run(self):
        while not self._stop.is_set():
            if not self.want:
                self.state = "DISCONNECTED"
                self.active_port = None
                self._wait(0.5)
                self._restart.clear()
                continue
            self._restart.clear()
            port = self.port if self.port == SIM_PORT else self._autodetect()
            if not port:
                self.state, self.last_error = "SEARCHING", "No serial port found - plug in the board or pick a port"
                self._wait(1.5)
                continue
            self.state = "CONNECTING"
            try:
                if port == SIM_PORT:
                    self._simulate()
                else:
                    self._read_port(port)
            except (serial.SerialException, OSError) as e:
                self.last_error = str(e)
            except Exception as e:  # never let the thread die
                self.last_error = f"{type(e).__name__}: {e}"
            self.state = "RECONNECTING" if self.want else "DISCONNECTED"
            self.active_port = None
            self._wait(1.5)

    def _read_port(self, port):
        ser = serial.Serial()
        ser.port, ser.baudrate, ser.timeout = port, self.baud, 0.2
        ser.dtr = False   # keep DTR/RTS low so opening the port does not reset the ESP32
        ser.rts = False
        ser.open()
        try:
            self.active_port, self.state, self.last_error = port, "CONNECTED", ""
            self.connected_at, self.last_rx = time.monotonic(), 0.0
            buf = bytearray()
            while self.want and not self._restart.is_set() and not self._stop.is_set():
                data = ser.read(max(1, ser.in_waiting))
                if not data:
                    continue
                self.bytes_rx += len(data)
                buf += data
                while True:
                    i = buf.find(b"\n")
                    if i < 0:
                        break
                    line, buf = bytes(buf[:i]), buf[i + 1:]
                    self._handle_line(line)
                if len(buf) > 4096:      # no newline for a long time = garbage
                    buf.clear()
                    self.packets_bad += 1
        finally:
            try:
                ser.close()
            except Exception:
                pass

    def _handle_line(self, raw):
        text = raw.decode("utf-8", "replace").strip()
        if not text:
            return
        if text.startswith("#"):
            self.on_text(text[1:].strip())
            return
        if not text.startswith("{"):
            self.on_text("(raw) " + text[:120])
            return
        m = CHK_RE.search(text)
        if m:
            body = text[:m.start()]
            calc = 0
            for ch in body.encode("utf-8", "replace"):
                calc ^= ch
            if calc != int(m.group(1), 16):
                self.packets_bad += 1
                return
            text = body
        try:
            pkt = json.loads(text)
            self.on_packet(pkt)
        except Exception:
            self.packets_bad += 1
            return
        self.packets_ok += 1
        self.last_rx = time.monotonic()

    # ------------------------------------------------------------ simulator
    def _simulate(self):
        self.active_port, self.state, self.last_error = SIM_PORT, "CONNECTED", ""
        self.connected_at, self.last_rx = time.monotonic(), 0.0
        t0 = time.monotonic()
        lat0, lon0 = 18.7890, 73.3450          # arbitrary demo location
        self.on_text("SIMULATOR running - synthetic data")
        while self.want and not self._restart.is_set() and not self._stop.is_set():
            t = time.monotonic() - t0
            w = t / 12.0
            ax, ay = 0.35 * math.sin(w * 3), 0.45 * math.cos(w * 2)
            fix = t > 4
            pkt = {
                "timestamp": int(t * 1000),
                "gps": {"fix": fix, "latitude": lat0 + 0.0008 * math.sin(w) if fix else None,
                        "longitude": lon0 + 0.0012 * math.cos(w) if fix else None, "altitude": 120.4 if fix else None,
                        "speed": 35 + 20 * math.sin(w * 2) if fix else None, "satellites": 9 if fix else 0,
                        "sats_in_view": 14, "age_ms": 300 if fix else None, "state": "FIX" if fix else "NO_FIX"},
                "accelerometer": {"x": ax + random.gauss(0, .02), "y": ay + random.gauss(0, .02), "z": 1.0 + random.gauss(0, .02)},
                "gyroscope": {"x": 15 * math.sin(w * 4) + random.gauss(0, .5), "y": 8 * math.cos(w * 3), "z": 30 * math.sin(w * 3)},
                "temperature": 31.5, "status": {"imu": "OK"},
            }
            self.on_packet(pkt)
            self.packets_ok += 1
            self.last_rx = time.monotonic()
            time.sleep(0.05)
