# Arduino / ESP32 Telemetry Dashboard (local, offline)

`ESP32-S3 → USB serial (JSON) → Python backend → browser dashboard`

## Quick start (Windows)
1. Flash `arduino/integrated_sensor_code/integrated_sensor_code.ino` (Board: ESP32S3 Dev Module, USB port = the CH343 USB-C port, no extra libraries).
2. Double-click **`start_dashboard.bat`**. First run needs internet once (Python packages + Chart.js/Leaflet are downloaded into `frontend/vendor/`). After that the dashboard runs offline.
3. Browser opens at <http://localhost:5000>, the board is auto-detected and connected.
   No hardware? Choose **SIMULATOR** in the Serial Port panel to try everything.

Map *tiles* come from OpenStreetMap and need internet; offline you still see the marker and the travelled path on a blank map.

## What was in your sketches
| | |
|---|---|
| GPS | **No library.** Raw AT commands to the SIM7670G on UART1 (RX=GPIO17, TX=GPIO18, 115200). `AT+CGNSSPWR=1`, polled with `AT+CGPSINFO`; NMEA (`AT+CGNSSTST=1`) gives satellites used (GGA) / in view (GSV) |
| Accelerometer + Gyro | **No library.** MPU6050 via `Wire.h` registers, SDA=GPIO13, SCL=GPIO14, 100 kHz, ±2 g, ±250 °/s, DLPF 44 Hz, sampled at 50 Hz. `gandacc.ino` = `acc_gyro.ino` + G-force printing, so it was used as the base |
| Board | Waveshare ESP32-S3-SIM7670G-4G |
| Baud | 115200 (USB serial) |
| `wifi.ino` | Not needed for USB telemetry, not merged. It contains a Wi-Fi SSID/password in plain text – keep it out of any public repo |

**Conflict found and solved:** the GPS code blocks for up to 2.5 s per command (20 s when powering GNSS). In one loop it would freeze the 50 Hz IMU. The GPS state machine now runs in its own FreeRTOS task (core 0); the IMU and USB output stay in `loop()`. They share nothing except a mutex-protected struct, so there is no peripheral conflict.

**Changes vs your sketches (everything else is your logic):** GPS poll 2 s → 1 s (`POLL_INTERVAL_MS`); verbose reports became `# …` log lines; motion-test PASS/WAIT helpers and the printed G-force block were dropped (the PC computes G-force, filtering and dynamic G).

## Serial protocol
One line per packet, 20 Hz (`EMIT_PERIOD_MS`): `{json}*HH` where `HH` is the XOR checksum of the JSON text. Lines starting `#` are device log text; anything else (boot noise) is ignored. Bad checksum / bad JSON / out-of-range values are counted as "bad" and dropped; they never crash anything.

## Assumptions to verify
* **GPS speed unit.** `AT+CGPSINFO` reports knots on SIM76xx; your sketch printed it without a unit. The firmware converts to km/h (`GPS_SPEED_IS_KNOTS 1`). Check against a known speed; set to 0 if already km/h.
* **G-force includes gravity** (≈1.00 g at rest), exactly as in `gandacc.ino`. The dashboard also shows *dynamic G* (gravity estimate removed, time constant configurable). Mounting tilt shifts that estimate.
* **MPU range is ±2 g**, so total G saturates around 3.4 g. For a kart, consider ±8 g (`REG_ACCEL_CONFIG=0x10`, `ACCEL_LSB_PER_G=4096`, and raise the 16 g sanity limit only if you go to ±16 g).
* 115200 baud carries about 11 KB/s; one packet is ~330 bytes, so 20 Hz uses ~6 KB/s. For higher rates raise `SERIAL_BAUD` in the sketch and the Baud field in the dashboard.
* Opening the port does not reset the ESP32 (DTR/RTS are held low).

## Files
```
backend/app.py               Flask server, REST + Server-Sent Events (/api/stream)
backend/serial_manager.py    background reader, auto-detect, auto-reconnect, simulator
backend/sensor_processor.py  validation, EMA/SMA filter, G-force, m/s², dynamic G, stats
backend/data_logger.py       CSV / JSON-lines recording, loading for History tab
backend/fetch_vendor.py      one-time download of Chart.js, zoom plugin, Leaflet
frontend/                    index.html, style.css, app.js
data/recordings/             your recordings; data/settings.json = remembered port/baud/filter
```
Browser protection: server caps pushes to `ui_hz`, each browser has a bounded drop-oldest queue, charts keep at most *Chart history* points and redraw at *Screen refresh* Hz (Processing panel).

## Adding a sensor later (no dashboard redesign)
Add a numeric JSON block to the firmware packet, e.g. `"battery":{"voltage":12.4}` or `"rpm":3400`. The backend passes every extra numeric block through, the dashboard shows it in an **ADDITIONAL SENSORS** card automatically, and it is written to the recording as `extra_<block>_<key>`. (Extra columns are fixed by the first packet of a recording.) Add charts or limits in `sensor_processor.py` / `app.js` when you want more than a card.

## Troubleshooting
* **DEVICE DISCONNECTED / no port found:** check the USB-C port (CH343), close the Arduino Serial Monitor (only one program can own the port), press *Refresh ports*.
* **GPS NO FIX:** antenna on the GNSS IPEX connector, outdoors. Progress lines appear in *Device log*.
* **IMU not OK:** the log shows the I2C reason (wiring, address, stuck data). Type `s` in a serial terminal to re-scan.
