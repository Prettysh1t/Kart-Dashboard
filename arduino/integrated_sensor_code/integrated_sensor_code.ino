/*
 * ============================================================================
 *  INTEGRATED TELEMETRY FIRMWARE  -  Waveshare ESP32-S3-SIM7670G-4G
 * ============================================================================
 *  Merges (logic preserved, not rewritten):
 *    - gandacc.ino   : MPU6050 over I2C, direct registers (Wire.h only)
 *    - gps_gnss.ino  : SIM7670G GNSS via AT commands on UART1
 *  Output on USB serial (115200): one JSON line per EMIT_PERIOD_MS, e.g.
 *    {"timestamp":123456,"gps":{...},"accelerometer":{...},...}*A7
 *  "*A7" = XOR checksum of the JSON text (lets the PC drop corrupted lines).
 *  Every human-readable line starts with "# " and is ignored by the parser.
 *
 *  WHY TWO TASKS?  The GPS code blocks inside sendAT() for up to 2.5 s (20 s
 *  while powering GNSS).  Run in the same loop it would freeze the 50 Hz
 *  accelerometer.  So the GPS state machine runs in its own FreeRTOS task
 *  (core 0) and publishes into a mutex-protected struct; loop() (core 1)
 *  owns the I2C bus and the USB serial output.  No peripheral is shared:
 *    I2C (GPIO13/14) -> loop only      UART1 modem (GPIO17/18) -> GPS task only
 *    USB Serial writes -> guarded by outMutex
 * ============================================================================
 */
#include <Arduino.h>
#include <Wire.h>
#include <HardwareSerial.h>
#include <stdarg.h>

// ============================ USER SETTINGS =================================
#define SERIAL_BAUD            115200
#define EMIT_PERIOD_MS         50UL     // JSON rate: 50 ms = 20 Hz (~5 KB/s, fits 115200 baud)

// --- MPU6050 (from gandacc.ino) ---
const int      SDA_PIN          = 13;
const int      SCL_PIN          = 14;
const uint32_t I2C_CLOCK_HZ     = 100000;
const uint32_t SAMPLE_PERIOD_MS = 20;      // 50 Hz internal sampling
const uint32_t REPORT_PERIOD_MS = 5000;    // "# IMU ..." health line
const uint8_t  COMM_LOST_LIMIT  = 5;
const uint32_t RETRY_PERIOD_MS  = 2000;
const uint32_t STUCK_MS         = 2000;
const float    QUIET_GYRO_DPS   = 5.0f;
const float    GRAVITY_MIN_G    = 0.70f;
const float    GRAVITY_MAX_G    = 1.30f;

// --- GPS (from gps_gnss.ino) ---
#define MODEM_RX_PIN         17
#define MODEM_TX_PIN         18
#define MODEM_BAUD           115200
#define TRY_SWAPPED_PINS     1
#define TRY_OTHER_BAUDS      1
#define ENABLE_NMEA_STREAM   1      // gives satellites-used (GGA) and in-view (GSV)
#define MAX_ENABLE_TRIES     3
#define POLL_INTERVAL_MS     1000UL // original: 2000. 1 s suits a moving vehicle.
#define FIX_TIMEOUT_MS       (10UL * 60UL * 1000UL)
#define RETRY_DELAY_MS       10000UL
#define GPS_SPEED_IS_KNOTS   1      // SIM76xx AT+CGPSINFO speed field is knots. Set 0 if your
                                    // known-speed test shows it is already km/h.
// ============================================================================

SemaphoreHandle_t outMutex, gpsMutex;

// Thread-safe debug line. NOTE: not named logf (clashes with math.h).
void dbg(const char* fmt, ...) {
  char b[220];
  va_list ap; va_start(ap, fmt); vsnprintf(b, sizeof(b), fmt, ap); va_end(ap);
  if (xSemaphoreTake(outMutex, pdMS_TO_TICKS(200))) {
    Serial.print("# "); Serial.println(b);
    xSemaphoreGive(outMutex);
  }
}

// ============================================================================
//  MPU6050  (gandacc.ino logic; motion-test helpers and G-force printing
//  removed - the PC dashboard now does G-force / filtering / dynamic G)
// ============================================================================
const uint8_t REG_SMPLRT_DIV = 0x19, REG_CONFIG = 0x1A, REG_GYRO_CONFIG = 0x1B,
              REG_ACCEL_CONFIG = 0x1C, REG_ACCEL_XOUT_H = 0x3B,
              REG_PWR_MGMT_1 = 0x6B, REG_WHO_AM_I = 0x75;
const uint8_t WHO_AM_I_EXPECTED = 0x68;
const float ACCEL_LSB_PER_G  = 16384.0f;   // +/-2 g
const float GYRO_LSB_PER_DPS = 131.0f;     // +/-250 deg/s

struct Sample {
  uint8_t raw[14];
  int16_t ax, ay, az, temp, gx, gy, gz;
  float   axg, ayg, azg, gxd, gyd, gzd, tempC;
};

uint8_t mpuAddr = 0, whoAmI = 0;
bool i2cInitOk = false, detectOk = false, whoamiOk = false, whoamiClone = false,
     readbackOk = false, sensorActive = false, wasLost = false;
const char* lastProblem = "None";
uint8_t  lastI2cErr = 0, consecFails = 0;
uint32_t totalReads = 0, totalFails = 0;
Sample   cur, nxt;   // (no custom types in function signatures: Arduino's auto-prototypes break)
bool     haveSample = false;
uint8_t  prevAxes[12];
bool     havePrev = false;
uint32_t identicalCnt = 0;
bool flagInvalid = false, flagTemp = false, flagAccelRange = false,
     flagGyroRange = false, flagGravity = false, flagStuck = false;
uint32_t lastSampleMs = 0, lastRetryMs = 0, lastEmitMs = 0, lastReportMs = 0;

const char* i2cErrText(uint8_t e) {
  switch (e) {
    case 0:  return "OK";
    case 1:  return "data too long";
    case 2:  return "NACK on address";
    case 3:  return "NACK on data";
    case 4:  return "unknown bus error";
    case 5:  return "bus TIMEOUT";
    case 10: return "short read";
    default: return "unknown";
  }
}
uint8_t i2cWriteReg(uint8_t addr, uint8_t reg, uint8_t val) {
  Wire.beginTransmission(addr); Wire.write(reg); Wire.write(val);
  return Wire.endTransmission();
}
uint8_t i2cReadRegs(uint8_t addr, uint8_t reg, uint8_t *buf, uint8_t len) {
  Wire.beginTransmission(addr); Wire.write(reg);
  uint8_t err = Wire.endTransmission(false);
  if (err != 0) return err;
  int got = Wire.requestFrom((int)addr, (int)len);
  if (got != (int)len) { while (Wire.available()) Wire.read(); return 10; }
  for (uint8_t i = 0; i < len; i++) buf[i] = Wire.read();
  return 0;
}
bool devicePresent(uint8_t addr) { Wire.beginTransmission(addr); return Wire.endTransmission() == 0; }

int scanBus() {
  int found = 0;
  for (uint8_t a = 1; a < 127; a++)
    if (devicePresent(a)) { dbg("I2C device at 0x%02X", a); found++; }
  if (!found) dbg("I2C scan: no devices found");
  return found;
}
void checkBusLines() {
  pinMode(SDA_PIN, INPUT_PULLUP); pinMode(SCL_PIN, INPUT_PULLUP); delay(5);
  bool sda = digitalRead(SDA_PIN), scl = digitalRead(SCL_PIN);
  dbg("I2C idle: SDA(GPIO%d)=%s SCL(GPIO%d)=%s", SDA_PIN, sda ? "HIGH" : "LOW", SCL_PIN, scl ? "HIGH" : "LOW");
  if (!sda || !scl) dbg("WARNING: an I2C line is held LOW (short, wrong pin or faulty device)");
}

bool initSensor(bool verbose) {
  detectOk = whoamiOk = whoamiClone = readbackOk = false;
  mpuAddr = 0; whoAmI = 0;

  if (devicePresent(0x68))      mpuAddr = 0x68;
  else if (devicePresent(0x69)) mpuAddr = 0x69;
  if (mpuAddr == 0) {
    lastProblem = "MPU6050 not detected at 0x68/0x69 (check wiring / SDA-SCL pins)";
    if (verbose) { dbg("MPU6050 DETECTION: FAIL - %s", lastProblem); scanBus(); }
    return false;
  }
  detectOk = true;

  uint8_t err = i2cReadRegs(mpuAddr, REG_WHO_AM_I, &whoAmI, 1);
  if (err) {
    lastProblem = "I2C failure reading WHO_AM_I";
    if (verbose) dbg("%s: %s", lastProblem, i2cErrText(err));
    return false;
  }
  whoamiOk    = (whoAmI == WHO_AM_I_EXPECTED);
  whoamiClone = (whoAmI >= 0x70 && whoAmI <= 0x73);
  if (!whoamiOk && !whoamiClone) {
    lastProblem = "WHO_AM_I mismatch - not an MPU6050";
    if (verbose) dbg("WHO_AM_I=0x%02X (expected 0x68): FAIL", whoAmI);
    return false;
  }

  i2cWriteReg(mpuAddr, REG_PWR_MGMT_1, 0x80); delay(100);          // reset
  err  = i2cWriteReg(mpuAddr, REG_PWR_MGMT_1, 0x01); delay(50);    // wake, PLL clock
  err |= i2cWriteReg(mpuAddr, REG_SMPLRT_DIV,   9);                // 100 Hz
  err |= i2cWriteReg(mpuAddr, REG_CONFIG,       0x03);             // DLPF 44 Hz
  err |= i2cWriteReg(mpuAddr, REG_GYRO_CONFIG,  0x00);             // +/-250 dps
  err |= i2cWriteReg(mpuAddr, REG_ACCEL_CONFIG, 0x00);             // +/-2 g
  if (err) { lastProblem = "I2C failure configuring sensor"; if (verbose) dbg("%s", lastProblem); return false; }

  uint8_t rb[4], pwr = 0;
  uint8_t e1 = i2cReadRegs(mpuAddr, REG_CONFIG, rb, 3);
  uint8_t e2 = i2cReadRegs(mpuAddr, REG_PWR_MGMT_1, &pwr, 1);
  readbackOk = (e1 == 0 && e2 == 0 && rb[0] == 0x03 && rb[1] == 0x00 && rb[2] == 0x00 && (pwr & 0x40) == 0);
  if (verbose) dbg("MPU6050 OK addr=0x%02X WHO_AM_I=0x%02X%s readback=%s", mpuAddr, whoAmI,
                   whoamiOk ? "" : " (clone)", readbackOk ? "PASS" : "FAIL");
  if (!readbackOk) { lastProblem = "register read-back mismatch"; return false; }

  consecFails = 0; havePrev = false; identicalCnt = 0; haveSample = false;
  lastProblem = "None";
  return true;
}

uint8_t readSample() {            // reads into global 'nxt'
  Sample &s = nxt;
  uint8_t err = i2cReadRegs(mpuAddr, REG_ACCEL_XOUT_H, s.raw, 14);
  if (err) return err;
  s.ax   = (int16_t)((s.raw[0]  << 8) | s.raw[1]);
  s.ay   = (int16_t)((s.raw[2]  << 8) | s.raw[3]);
  s.az   = (int16_t)((s.raw[4]  << 8) | s.raw[5]);
  s.temp = (int16_t)((s.raw[6]  << 8) | s.raw[7]);
  s.gx   = (int16_t)((s.raw[8]  << 8) | s.raw[9]);
  s.gy   = (int16_t)((s.raw[10] << 8) | s.raw[11]);
  s.gz   = (int16_t)((s.raw[12] << 8) | s.raw[13]);
  s.axg = s.ax / ACCEL_LSB_PER_G;  s.ayg = s.ay / ACCEL_LSB_PER_G;  s.azg = s.az / ACCEL_LSB_PER_G;
  s.gxd = s.gx / GYRO_LSB_PER_DPS; s.gyd = s.gy / GYRO_LSB_PER_DPS; s.gzd = s.gz / GYRO_LSB_PER_DPS;
  s.tempC = s.temp / 340.0f + 36.53f;
  return 0;
}

static bool saturated(int16_t v) { return v == 32767 || v == -32768; }

void analyseSample() {            // analyses global 'cur'
  const Sample &s = cur;
  bool allZero = true, allFF = true;
  for (int i = 0; i < 14; i++) { if (s.raw[i] != 0x00) allZero = false; if (s.raw[i] != 0xFF) allFF = false; }
  if (allZero || allFF) flagInvalid = true;
  if (s.tempC < -40.0f || s.tempC > 85.0f) flagTemp = true;
  if (saturated(s.ax) || saturated(s.ay) || saturated(s.az)) flagAccelRange = true;
  if (saturated(s.gx) || saturated(s.gy) || saturated(s.gz)) flagGyroRange = true;
  bool quiet = fabsf(s.gxd) < QUIET_GYRO_DPS && fabsf(s.gyd) < QUIET_GYRO_DPS && fabsf(s.gzd) < QUIET_GYRO_DPS;
  float mag = sqrtf(s.axg * s.axg + s.ayg * s.ayg + s.azg * s.azg);
  if (quiet && (mag < GRAVITY_MIN_G || mag > GRAVITY_MAX_G)) flagGravity = true;
  uint8_t axes[12];
  memcpy(axes, s.raw, 6); memcpy(axes + 6, s.raw + 8, 6);
  if (havePrev && memcmp(axes, prevAxes, 12) == 0) identicalCnt++; else identicalCnt = 0;
  memcpy(prevAxes, axes, 12); havePrev = true;
  if (identicalCnt * SAMPLE_PERIOD_MS >= STUCK_MS) flagStuck = true;
}

void takeSample() {
  uint8_t err = readSample();
  totalReads++;
  if (err) {
    totalFails++; consecFails++; lastI2cErr = err;
    if (consecFails >= COMM_LOST_LIMIT) {
      sensorActive = false; wasLost = true;
      lastProblem = "Sensor communication interrupted (cable / power / bus fault)";
    }
    return;
  }
  consecFails = 0; cur = nxt; haveSample = true;
  analyseSample();
}

void startSensor(bool verbose) {
  if (verbose) checkBusLines();
  sensorActive = initSensor(verbose);
  if (sensorActive && wasLost) { dbg("IMU communication restored"); wasLost = false; }
}

const char* imuStatus() {
  if (!i2cInitOk) return "FAIL";
  if (!sensorActive) return wasLost ? "LOST" : "FAIL";
  if (!haveSample) return "INIT";
  if (flagInvalid || flagTemp) return "FAIL";
  if (flagStuck) return "STUCK";
  return "OK";
}

void reportImu() {
  dbg("IMU %s reads=%lu errs=%lu%s%s%s%s%s%s %s", imuStatus(), (unsigned long)totalReads, (unsigned long)totalFails,
      flagInvalid ? " [invalid-data]" : "", flagTemp ? " [temp-range]" : "",
      flagAccelRange ? " [accel-saturated]" : "", flagGyroRange ? " [gyro-saturated]" : "",
      flagGravity ? " [rest!=1g]" : "", flagStuck ? " [frozen]" : "",
      sensorActive ? "" : lastProblem);
  flagInvalid = flagTemp = flagAccelRange = flagGyroRange = flagGravity = flagStuck = false;
}

void handleSerialCommands() {            // 's' = re-scan bus and re-init (as in gandacc.ino)
  while (Serial.available()) {
    char c = Serial.read();
    if (c == 's' || c == 'S') { dbg("re-scanning bus and re-initialising"); scanBus(); startSensor(true); }
  }
}

// ============================================================================
//  GPS / GNSS  (gps_gnss.ino logic; runs in its own task)
// ============================================================================
HardwareSerial ModemSerial(1);

String   lineBuf, respBuf;
bool     gotOK = false, gotERR = false, gotExpect = false;
const char* expectTag = nullptr;
uint32_t rxBytes = 0, junkBytes = 0;
uint32_t nmeaLines = 0, lastNmeaMs = 0;
int      satsInView[5] = {0, 0, 0, 0, 0};
uint32_t satsSeenMs[5] = {0, 0, 0, 0, 0};
int      bestSnr = 0, ggaQuality = -1, ggaSats = -1;
uint32_t ggaMs = 0;
bool     useNmea = ENABLE_NMEA_STREAM, diagOk = false;
String   fixCmd = "AT+CGPSINFO", fixTag = "+CGPSINFO:";

struct GpsFix { bool valid = false; double lat = 0, lon = 0, alt = 0, speed = 0; String date, time; };

enum GpsState { GPS_INIT, GPS_WAIT_FIX, GPS_FIX, GPS_FAILED };
struct GpsShared { GpsState state = GPS_INIT; bool fix = false; double lat = 0, lon = 0, alt = 0, speedKmh = 0;
                   int sats = 0, inView = 0; uint32_t fixMs = 0; };
GpsShared gpsPub;
const char* gpsStateName(int s) {
  switch (s) { case GPS_INIT: return "INIT"; case GPS_WAIT_FIX: return "NO_FIX"; case GPS_FIX: return "FIX"; default: return "FAILED"; }
}

int splitCSV(const String& s, String* f, int maxF) {
  int n = 0, start = 0, len = (int)s.length();
  for (int i = 0; i <= len && n < maxF; i++)
    if (i == len || s[i] == ',') { f[n++] = s.substring(start, i); start = i + 1; }
  return n;
}
bool extractTag(const String& text, const char* tag, String& payload) {
  int p = text.indexOf(tag);
  if (p < 0) return false;
  int e = text.indexOf('\n', p);
  if (e < 0) e = text.length();
  payload = text.substring(p + strlen(tag), e); payload.trim();
  return true;
}
double nmeaToDeg(const String& s, const String& hemi) {
  double v = s.toDouble();
  int deg = (int)(v / 100.0);
  double d = deg + (v - deg * 100.0) / 60.0;
  if (hemi == "S" || hemi == "W") d = -d;
  return d;
}
void showResp(const String& s) {
  int st = 0, len = (int)s.length();
  while (st < len) {
    int e = s.indexOf('\n', st); if (e < 0) e = len;
    String l = s.substring(st, e);
    if (l.length()) dbg("   > %s", l.c_str());
    st = e + 1;
  }
}
int talkerIndex(char a, char b) {
  if (a == 'G' && b == 'P') return 0;
  if (a == 'G' && b == 'L') return 1;
  if (a == 'G' && b == 'A') return 2;
  if ((a == 'G' && b == 'B') || (a == 'B' && b == 'D')) return 3;
  return 4;
}
void handleNmea(const String& l) {
  nmeaLines++; lastNmeaMs = millis();
  if (l.length() < 8) return;
  String type = l.substring(3, 6);
  if (type == "GSV") {
    String f[24]; int n = splitCSV(l, f, 24);
    if (n < 4) return;
    int idx = talkerIndex(l[1], l[2]);
    satsInView[idx] = f[3].toInt(); satsSeenMs[idx] = millis();
    for (int i = 7; i < n; i += 4) { int snr = f[i].toInt(); if (snr > bestSnr) bestSnr = snr; }
  } else if (type == "GGA") {
    String f[16]; int n = splitCSV(l, f, 16);
    if (n < 8) return;
    ggaQuality = f[6].toInt(); ggaSats = f[7].toInt(); ggaMs = millis();
  }
}
void handleLine(String line) {
  line.trim();
  if (!line.length()) return;
  if (line[0] == '$') { handleNmea(line); return; }
  respBuf += line; respBuf += '\n';
  if (line == "OK") gotOK = true;
  else if (line == "ERROR" || line.startsWith("+CME ERROR") || line.startsWith("+CMS ERROR")) gotERR = true;
  if (expectTag && line.indexOf(expectTag) >= 0) gotExpect = true;
}
void pumpModem() {
  while (ModemSerial.available()) {
    int c = ModemSerial.read();
    if (c < 0) break;
    rxBytes++;
    if (c > 126 || (c < 32 && c != '\n' && c != '\r' && c != '\t')) junkBytes++;
    if (c == '\r') continue;
    if (c == '\n') { if (lineBuf.length()) handleLine(lineBuf); lineBuf = ""; }
    else if (lineBuf.length() < 300) lineBuf += (char)c;
    else lineBuf = "";
  }
}
bool sendAT(const String& cmd, uint32_t timeoutMs, String* out = nullptr, const char* expect = nullptr) {
  pumpModem();
  respBuf = ""; gotOK = gotERR = gotExpect = false; expectTag = expect;
  ModemSerial.print(cmd); ModemSerial.print("\r\n");
  uint32_t t0 = millis();
  while (millis() - t0 < timeoutMs) {
    pumpModem();
    if (gotERR) break;
    if (gotOK && (!expect || gotExpect)) break;
    vTaskDelay(pdMS_TO_TICKS(5));
  }
  expectTag = nullptr;
  if (out) *out = respBuf;
  return gotOK && !gotERR && (!expect || gotExpect);
}

// +CGPSINFO: lat,N/S,lon,E/W,ddmmyy,hhmmss.s,alt,speed,course   (no fix: ,,,,,,,,)
GpsFix parsed;                                  // result of parseFix()
bool parseFix(const String& payload) {
  parsed = GpsFix();
  String f[24];
  int n = splitCSV(payload, f, 24);
  for (int i = 1; i + 6 < n; i++) {
    bool nsOk = (f[i] == "N" || f[i] == "S");
    bool ewOk = (f[i + 2] == "E" || f[i + 2] == "W");
    if (!nsOk || !ewOk) continue;
    if (f[i - 1].length() < 4 || f[i + 1].length() < 4) return false;
    GpsFix &g = parsed;
    g.lat = nmeaToDeg(f[i - 1], f[i]); g.lon = nmeaToDeg(f[i + 1], f[i + 2]);
    g.alt = f[i + 5].toDouble(); g.speed = f[i + 6].toDouble();
    bool plausible = (g.lat >= -90 && g.lat <= 90 && g.lon >= -180 && g.lon <= 180) && !(g.lat == 0.0 && g.lon == 0.0);
    g.valid = plausible;
    return plausible;
  }
  return false;
}

bool step1_link() {
  dbg("GPS [1/5] detecting SIM7670G on UART1");
  const uint32_t bauds[] = {MODEM_BAUD, 9600, 57600, 230400, 460800, 921600};
  int nPins = TRY_SWAPPED_PINS ? 2 : 1;
  uint32_t totalBytes = 0, totalJunk = 0;
  for (int ps = 0; ps < nPins; ps++) {
    int rx = (ps == 0) ? MODEM_RX_PIN : MODEM_TX_PIN;
    int tx = (ps == 0) ? MODEM_TX_PIN : MODEM_RX_PIN;
    int nBaud = (TRY_OTHER_BAUDS && ps == 0) ? 6 : 1;
    for (int b = 0; b < nBaud; b++) {
      ModemSerial.end(); vTaskDelay(pdMS_TO_TICKS(20));
      ModemSerial.begin(bauds[b], SERIAL_8N1, rx, tx);
      vTaskDelay(pdMS_TO_TICKS(100));
      while (ModemSerial.available()) ModemSerial.read();
      rxBytes = 0; junkBytes = 0; lineBuf = "";
      bool ok = false;
      for (int t = 0; t < 2 && !ok; t++) ok = sendAT("AT", 700);
      totalBytes += rxBytes; totalJunk += junkBytes;
      dbg("  RX=GPIO%d TX=GPIO%d @%lu: %s", rx, tx, (unsigned long)bauds[b], ok ? "REPLY OK" : "no reply");
      if (ok) {
        if (ps == 1) dbg("  NOTE: pins had to be swapped - fix MODEM_RX_PIN/MODEM_TX_PIN");
        return true;
      }
    }
  }
  if (totalBytes == 0) dbg("  FAIL: zero bytes - modem unpowered, wrong pins, or 4G power DIP switch OFF");
  else if (totalJunk > 0) dbg("  FAIL: unreadable bytes - baud mismatch");
  else dbg("  FAIL: bytes but no OK - modem may still be booting");
  return false;
}
bool step2_at() {
  dbg("GPS [2/5] checking AT");
  String out; sendAT("ATE0", 1000);
  bool ok = false;
  for (int i = 0; i < 5 && !ok; i++) { ok = sendAT("AT", 1000, &out); if (!ok) vTaskDelay(pdMS_TO_TICKS(500)); }
  if (!ok) { dbg("  FAIL: modem does not answer AT"); return false; }
  sendAT("ATI", 2000, &out); showResp(out);
  return true;
}
bool step3_support() {
  dbg("GPS [3/5] checking GNSS command support");
  String out, p; bool pwrCmd = false;
  for (int i = 0; i < 3 && !pwrCmd; i++) {
    sendAT("AT+CGNSSPWR?", 2000, &out);
    pwrCmd = extractTag(out, "+CGNSSPWR:", p);
    if (!pwrCmd) vTaskDelay(pdMS_TO_TICKS(500));
  }
  if (!pwrCmd) { dbg("  FAIL: AT+CGNSSPWR not supported"); return false; }
  sendAT("AT+CGPSINFO=?", 2000, &out);
  if (out.indexOf("+CGPSINFO") >= 0 && !gotERR) { fixCmd = "AT+CGPSINFO"; fixTag = "+CGPSINFO:"; }
  else {
    sendAT("AT+CGNSSINFO=?", 2000, &out);
    if (out.indexOf("+CGNSSINFO") >= 0 && !gotERR) { fixCmd = "AT+CGNSSINFO"; fixTag = "+CGNSSINFO:"; }
    else dbg("  WARN: no position read-out confirmed; trying AT+CGPSINFO anyway");
  }
  dbg("  using %s", fixCmd.c_str());
  return true;
}
bool gnssPowered() {
  String out, p;
  return sendAT("AT+CGNSSPWR?", 2000, &out) && extractTag(out, "+CGNSSPWR:", p) && p.toInt() == 1;
}
bool step4_enable() {
  dbg("GPS [4/5] powering GNSS (AT+CGNSSPWR=1)");
  if (gnssPowered()) { dbg("  already on"); return true; }
  String out;
  for (int a = 1; a <= MAX_ENABLE_TRIES; a++) {
    bool ready = sendAT("AT+CGNSSPWR=1", 20000, &out, "READY");
    showResp(out);
    vTaskDelay(pdMS_TO_TICKS(500));
    if (ready || gnssPowered()) { dbg("  GNSS powered on"); return true; }
    vTaskDelay(pdMS_TO_TICKS(2000));
  }
  dbg("  FAIL: GNSS would not power on");
  return false;
}
bool step5_receiver() {
  dbg("GPS [5/5] checking receiver");
  String out;
  if (useNmea) {
    sendAT("AT+CGNSSTST=1", 2000, &out);
    sendAT("AT+CGNSSPORTSWITCH=0,1", 2000, &out);
    vTaskDelay(pdMS_TO_TICKS(500));
    bool alive = false;
    for (int i = 0; i < 3 && !alive; i++) alive = sendAT("AT", 1000);
    if (!alive) { dbg("  WARN: AT stopped after enabling NMEA; disabling NMEA. Set ENABLE_NMEA_STREAM 0 if repeated"); useNmea = false; return false; }
  }
  bool resp = false;
  for (int i = 1; i <= 6 && !resp; i++) {
    sendAT(fixCmd, 2500, &out);
    String p; resp = extractTag(out, fixTag.c_str(), p) && !gotERR;
    if (!resp) vTaskDelay(pdMS_TO_TICKS(1000));
  }
  if (!resp) { dbg("  FAIL: receiver does not answer position queries"); return false; }
  if (useNmea) {
    uint32_t t0 = millis(); while (millis() - t0 < 5000) { pumpModem(); vTaskDelay(pdMS_TO_TICKS(5)); }
    dbg("  receiver OK, NMEA sentences in 5 s: %lu", (unsigned long)nmeaLines);
  }
  return true;
}
bool runDiagnostics() {
  dbg("==== GNSS DIAGNOSTIC START ====");
  if (!step1_link())    { dbg("GPS STATUS: FAILED (cannot talk to SIM7670G)"); return false; }
  if (!step2_at())      { dbg("GPS STATUS: FAILED (no AT)"); return false; }
  if (!step3_support()) { dbg("GPS STATUS: FAILED (no GNSS commands)"); return false; }
  if (!step4_enable())  { dbg("GPS STATUS: FAILED (GNSS will not power on)"); return false; }
  if (!step5_receiver()){ dbg("GPS STATUS: FAILED (receiver silent)"); return false; }
  dbg("GPS hardware OK - waiting for satellite fix (antenna OUTDOORS, clear sky)");
  return true;
}

void publishGps(int st, bool fix, bool useParsed) {   // useParsed: copy position from 'parsed'
  uint32_t now = millis(); int used = -1, view = 0; bool fresh = false;
  if (ggaMs && now - ggaMs < 15000 && ggaSats >= 0) used = ggaSats;
  for (int i = 0; i < 5; i++) if (satsSeenMs[i] && now - satsSeenMs[i] < 15000) { view += satsInView[i]; fresh = true; }
  if (xSemaphoreTake(gpsMutex, pdMS_TO_TICKS(50))) {
    gpsPub.state = (GpsState)st; gpsPub.fix = fix;
    gpsPub.sats = used >= 0 ? used : 0; gpsPub.inView = fresh ? view : 0;
    if (fix && useParsed) {
      gpsPub.lat = parsed.lat; gpsPub.lon = parsed.lon; gpsPub.alt = parsed.alt;
      gpsPub.speedKmh = parsed.speed * (GPS_SPEED_IS_KNOTS ? 1.852 : 1.0);
      gpsPub.fixMs = now;
    }
    xSemaphoreGive(gpsMutex);
  }
}

uint32_t monStart = 0, lastPoll = 0, lastGpsLog = 0;
int      fixStreak = 0, errStreak = 0;
bool     everFixed = false;

void monitorTick() {
  pumpModem();
  uint32_t now = millis();
  if (now - lastPoll < POLL_INTERVAL_MS) return;
  lastPoll = now;
  if (monStart == 0) monStart = now;

  String out, p;
  sendAT(fixCmd, 2500, &out);
  bool has = extractTag(out, fixTag.c_str(), p) && !gotERR;
  if (!has) {
    errStreak++; fixStreak = 0;
    if (errStreak >= 3) {
      dbg("GPS receiver stopped responding - re-enabling GNSS");
      publishGps(GPS_FAILED, false, false);
      if (!step4_enable()) { diagOk = false; return; }
      errStreak = 0;
    }
    return;
  }
  errStreak = 0;

  parseFix(p);
  GpsFix &g = parsed;
  if (g.valid) {
    fixStreak++;
    if (fixStreak < 2) return;                    // original rule: confirm on 2 consecutive reads
    everFixed = true;
    publishGps(GPS_FIX, true, true);
    if (now - lastGpsLog > 10000UL) { lastGpsLog = now; dbg("GPS FIX %.6f,%.6f alt=%.1f", g.lat, g.lon, g.alt); }
  } else {
    fixStreak = 0;
    bool timedOut = !everFixed && (now - monStart > FIX_TIMEOUT_MS);
    publishGps(timedOut ? GPS_FAILED : GPS_WAIT_FIX, false, false);
    if (now - lastGpsLog > 10000UL) {
      lastGpsLog = now;
      dbg("GPS %s (receiver answers, no position) sats used=%d in view=%d", timedOut ? "FAILED - no fix" : "waiting for fix",
          ggaSats, gpsPub.inView);
    }
  }
}
void gpsTask(void*) {
  vTaskDelay(pdMS_TO_TICKS(3000));               // let the modem finish booting (as original)
  for (;;) {
    if (!diagOk) {
      diagOk = runDiagnostics();
      if (!diagOk) {
        publishGps(GPS_FAILED, false, false);
        dbg("GPS diagnostic retry in %lu s", (unsigned long)(RETRY_DELAY_MS / 1000));
        vTaskDelay(pdMS_TO_TICKS(RETRY_DELAY_MS));
        continue;
      }
      monStart = 0; lastPoll = 0; fixStreak = 0; errStreak = 0; everFixed = false;
      publishGps(GPS_WAIT_FIX, false, false);
    }
    monitorTick();
    cellurTrick();   // <--ADDED
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

// ============================================================================
//  JSON PACKET
// ============================================================================
void emitPacket() {
  static GpsShared g;
  if (xSemaphoreTake(gpsMutex, pdMS_TO_TICKS(20))) { g = gpsPub; xSemaphoreGive(gpsMutex); }
  uint32_t now = millis();
  char b[480]; size_t n = 0;
  n += snprintf(b + n, sizeof(b) - n, "{\"timestamp\":%lu,\"gps\":{\"fix\":%s,", (unsigned long)now, g.fix ? "true" : "false");
  if (g.fix)
    n += snprintf(b + n, sizeof(b) - n, "\"latitude\":%.6f,\"longitude\":%.6f,\"altitude\":%.1f,\"speed\":%.2f,\"age_ms\":%lu,",
                  g.lat, g.lon, g.alt, g.speedKmh, (unsigned long)(now - g.fixMs));
  else
    n += snprintf(b + n, sizeof(b) - n, "\"latitude\":null,\"longitude\":null,\"altitude\":null,\"speed\":null,\"age_ms\":null,");
  n += snprintf(b + n, sizeof(b) - n, "\"satellites\":%d,\"sats_in_view\":%d,\"state\":\"%s\"},", g.sats, g.inView, gpsStateName((int)g.state));
  if (sensorActive && haveSample)
    n += snprintf(b + n, sizeof(b) - n,
                  "\"accelerometer\":{\"x\":%.4f,\"y\":%.4f,\"z\":%.4f},\"gyroscope\":{\"x\":%.3f,\"y\":%.3f,\"z\":%.3f},\"temperature\":%.2f,",
                  cur.axg, cur.ayg, cur.azg, cur.gxd, cur.gyd, cur.gzd, cur.tempC);
  else
    n += snprintf(b + n, sizeof(b) - n, "\"accelerometer\":null,\"gyroscope\":null,\"temperature\":null,");
  n += snprintf(b + n, sizeof(b) - n, "\"status\":{\"imu\":\"%s\"}}", imuStatus());

  uint8_t cs = 0;
  for (size_t i = 0; i < n && i < sizeof(b); i++) cs ^= (uint8_t)b[i];
  cellularEnqueue(b, n);     // <-- ADDED
  if (xSemaphoreTake(outMutex, pdMS_TO_TICKS(50))) {
    Serial.write((const uint8_t*)b, n);
    Serial.printf("*%02X\n", cs);
    xSemaphoreGive(outMutex);
  }
}

// ============================================================================
void setup() {
  Serial.begin(SERIAL_BAUD);
  uint32_t t0 = millis();
  while (!Serial && millis() - t0 < 3000) delay(10);
  delay(300);
  outMutex = xSemaphoreCreateMutex();
  gpsMutex = xSemaphoreCreateMutex();

  dbg("INTEGRATED TELEMETRY - ESP32-S3-SIM7670G-4G (MPU6050 SDA=%d SCL=%d, modem RX=%d TX=%d)", SDA_PIN, SCL_PIN, MODEM_RX_PIN, MODEM_TX_PIN);
  checkBusLines();
  i2cInitOk = Wire.begin(SDA_PIN, SCL_PIN);
  if (i2cInitOk) { Wire.setClock(I2C_CLOCK_HZ); Wire.setTimeOut(100); }
  else dbg("I2C INIT FAIL: invalid SDA/SCL pins");
  if (i2cInitOk) sensorActive = initSensor(true);
  lastRetryMs = millis();

  xTaskCreatePinnedToCore(gpsTask, "gps", 8192, NULL, 1, NULL, 0);
}

void loop() {
  handleSerialCommands();
  uint32_t now = millis();

  if (sensorActive) {
    if (now - lastSampleMs >= SAMPLE_PERIOD_MS) { lastSampleMs = now; takeSample(); }
  } else if (i2cInitOk && now - lastRetryMs >= RETRY_PERIOD_MS) {
    lastRetryMs = now; startSensor(false);
  }
  if (now - lastEmitMs >= EMIT_PERIOD_MS)   { lastEmitMs = now;   emitPacket(); }
  if (now - lastReportMs >= REPORT_PERIOD_MS) { lastReportMs = now; reportImu(); }
  delay(1);
}
