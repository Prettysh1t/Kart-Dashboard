/*
 * cellular_cloud.h - Phase 9 additive cloud upload for integrated_sensor_code.ino
 * ============================================================================
 * Defines the two hooks the sketch already calls:
 *   cellularEnqueue(buf,len) - from emitPacket() (loop, core 1, 20 Hz)
 *   cellurTrick()            - from gpsTask()    (core 0, after monitorTick)
 * plus cloudLogEnqueue() called from dbg().
 *
 * Nothing in the original sketch is changed by this file: pins, baud rates,
 * sensor config, Serial output and timing are untouched. All modem AT work
 * happens inside cellurTrick() on the GPS task, so cloud commands can never
 * collide with GNSS commands on the shared UART, and the 50 Hz IMU loop
 * never blocks (enqueue is a short critical-section copy).
 *
 * Transport (hardware-proven 2026-12-15, SIM7670G-MNGV, Jio):
 *   PDP IPV4V6 / APN jionet (PDP "IP" is registration-denied on this SIM),
 *   raw TLS socket AT+CCHOPEN type 2 to baghira.vercel.app:443,
 *   AT+CCHSET=1,1 (manual recv cache), AT+CCHMODE=0, AT+CCHSEND (<=2048 B),
 *   hand-written HTTP/1.1 POST /api/device/ingest, response read via
 *   AT+CCHRECV? (FIRST LEN field = session-0 cached length) + AT+CCHRECV.
 *   Modem AT+HTTP is NOT used (unreliable on this firmware).
 *
 * Data: emitPacket JSON is downsampled 20 Hz -> 4 Hz (every 5th packet),
 * batched 4 readings (~1 POST/s). Bounded queues, drop-oldest. A batch
 * keeps its seq across retries; the server acks duplicates safely.
 * seq = bootCount*1000000 + batchCounter, bootCount persisted in NVS
 * (Preferences), so seq stays monotonic across reboots (<1e6 batches/boot).
 * phase9-3 (2026-12-16): first hardware POST got HTTP 421 (Misdirected
 * Request) from Vercel - TLS opened, bearer/PDP fine. 421 = SNI/Host
 * authority mismatch at the edge. SIM767XX manual V1.02: CSSLCFG has
 * enableSNI flag only (default 0, already set 1 here), NO sni-hostname
 * parameter and NO alpn parameter; ciphersuites numeric (0xFFFF=all).
 * So phase9-3 adds: CSSLCFG readback print once (phase9-2 never checked
 * those AT replies), User-Agent/Accept headers, full response snippet
 * print on non-200, and one HTTP/1.0 retry when status is 421.
 * No SIM identifiers are uploaded. Satellite counts come from the sketch's
 * own NMEA parsing; HDOP is not available and is never invented.
 */
#pragma once
#include <Arduino.h>
#include <HardwareSerial.h>
#include <Preferences.h>
#include "secrets.h"          // DEVICE_KEY / DEVICE_TOKEN (git-ignored)

#ifndef DEVICE_KEY
#define DEVICE_KEY "kart123"
#endif
#ifndef DEVICE_TOKEN
#define DEVICE_TOKEN "FROM YOUR WEBSITE"
#endif
#ifndef VERCEL_BYPASS_SECRET
#define VERCEL_BYPASS_SECRET "YOUR VERCEL BYPASS KEY( YOU NEED TO CREATE AFTER DEPLOYING WEBSITE ON VERCEL)"
#endif

// Provided by the sketch (defined later in the .ino).
void dbg(const char* fmt, ...);
void handleLine(String line);
extern HardwareSerial ModemSerial;

#define CLOUD_HOST        "remarkable-swan-b5bcfd.netlify.app"
#define CLOUD_APN         "jionet"
#define CLOUD_FW_VERSION  "phase9-5"
#define CLOUD_MAX_READINGS 16
#define CLOUD_MAX_LOGS     16
#define CLOUD_LOG_LEN      160
#define CLOUD_BATCH_SIZE   4
#define CLOUD_DOWNSAMPLE   5        // 20 Hz emit -> 4 Hz cloud

struct CloudReading {
  uint32_t tsMs; bool fix; bool hasPos;
  double lat, lon; float alt, speedKmh; int32_t ageMs;
  int sats, satsView; char gpsState[12];
  bool hasImu; float ax, ay, az, gx, gy, gz, tempC; char imu[8];
};
struct CloudLog { uint32_t tsMs; char severity[10]; char msg[CLOUD_LOG_LEN]; };

static CloudReading cloudQ[CLOUD_MAX_READINGS];
static int cloudQHead = 0, cloudQCount = 0;
static CloudLog cloudLogs[CLOUD_MAX_LOGS];
static int cloudLogHead = 0, cloudLogCount = 0;
static portMUX_TYPE cloudMux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool cloudSuppressLog = false;   // cloud's own dbg() lines
static uint32_t cloudEmitCount = 0;

// ---- log funnel (called from dbg(), any core) ------------------------------
static const char* cloudSeverity(const char* m) {
  if (strstr(m, "CRITICAL")) return "CRITICAL";
  if (strstr(m, "FAIL") || strstr(m, "ERROR") || strstr(m, "LOST")) return "ERROR";
  if (strstr(m, "WARN")) return "WARNING";
  if (strstr(m, "OK") || strstr(m, "FIX") || strstr(m, "restored")) return "SUCCESS";
  return "INFO";
}
void cloudLogEnqueue(const char* msg) {
  if (cloudSuppressLog || !msg || !msg[0]) return;
  if (strncmp(msg, "CLOUD", 5) == 0) return;      // don't echo our own status
  portENTER_CRITICAL(&cloudMux);
  int idx = (cloudLogHead + cloudLogCount) % CLOUD_MAX_LOGS;
  if (cloudLogCount == CLOUD_MAX_LOGS) { cloudLogHead = (cloudLogHead + 1) % CLOUD_MAX_LOGS; }
  else cloudLogCount++;
  cloudLogs[idx].tsMs = millis();
  strncpy(cloudLogs[idx].severity, cloudSeverity(msg), sizeof(cloudLogs[idx].severity) - 1);
  cloudLogs[idx].severity[sizeof(cloudLogs[idx].severity) - 1] = 0;
  strncpy(cloudLogs[idx].msg, msg, CLOUD_LOG_LEN - 1);
  cloudLogs[idx].msg[CLOUD_LOG_LEN - 1] = 0;
  portEXIT_CRITICAL(&cloudMux);
}
static void cloudDbg(const char* fmt, ...) {
  char b[200]; va_list ap; va_start(ap, fmt); vsnprintf(b, sizeof(b), fmt, ap); va_end(ap);
  cloudSuppressLog = true; dbg("%s", b); cloudSuppressLog = false;
}

// ---- packet field extraction (emitPacket JSON -> flat reading) -------------
static bool cloudFindNum(const char* json, const char* key, double& out) {
  const char* p = strstr(json, key);
  if (!p) return false;
  p += strlen(key);
  if (strncmp(p, "null", 4) == 0) return false;
  out = strtod(p, nullptr);
  return true;
}
static bool cloudFindStr(const char* json, const char* key, char* out, size_t cap) {
  const char* p = strstr(json, key);
  if (!p) return false;
  p += strlen(key);
  size_t i = 0;
  while (p[i] && p[i] != '"' && i < cap - 1) { out[i] = p[i]; i++; }
  out[i] = 0;
  return i > 0;
}

void cellularEnqueue(const char* buf, size_t len) {
  (void)len;
  if ((++cloudEmitCount % CLOUD_DOWNSAMPLE) != 0) return;   // 20 Hz -> 4 Hz
  CloudReading r; memset(&r, 0, sizeof(r));
  double v;
  r.tsMs = cloudFindNum(buf, "\"timestamp\":", v) ? (uint32_t)v : millis();
  r.fix = strstr(buf, "\"fix\":true") != nullptr;
  double lat, lon;
  r.hasPos = r.fix && cloudFindNum(buf, "\"latitude\":", lat) && cloudFindNum(buf, "\"longitude\":", lon);
  if (r.hasPos) {
    r.lat = lat; r.lon = lon;
    r.alt = cloudFindNum(buf, "\"altitude\":", v) ? (float)v : 0;
    r.speedKmh = cloudFindNum(buf, "\"speed\":", v) ? (float)v : 0;
    r.ageMs = cloudFindNum(buf, "\"age_ms\":", v) ? (int32_t)v : -1;
  } else r.ageMs = -1;
  r.sats = cloudFindNum(buf, "\"satellites\":", v) ? (int)v : 0;
  r.satsView = cloudFindNum(buf, "\"sats_in_view\":", v) ? (int)v : 0;
  if (!cloudFindStr(buf, "\"state\":\"", r.gpsState, sizeof(r.gpsState))) strcpy(r.gpsState, "INIT");
  // accelerometer/gyroscope objects both use "x": - search after their keys
  const char* acc = strstr(buf, "\"accelerometer\":{");
  const char* gyr = strstr(buf, "\"gyroscope\":{");
  r.hasImu = acc && gyr;
  if (r.hasImu) {
    double x, y, z;
    if (cloudFindNum(acc, "\"x\":", x) && cloudFindNum(acc, "\"y\":", y) && cloudFindNum(acc, "\"z\":", z)) {
      r.ax = x; r.ay = y; r.az = z;
    }
    if (cloudFindNum(gyr, "\"x\":", x) && cloudFindNum(gyr, "\"y\":", y) && cloudFindNum(gyr, "\"z\":", z)) {
      r.gx = x; r.gy = y; r.gz = z;
    }
    r.tempC = cloudFindNum(buf, "\"temperature\":", v) ? (float)v : 0;
  }
  if (!cloudFindStr(buf, "\"imu\":\"", r.imu, sizeof(r.imu))) strcpy(r.imu, "INIT");

  portENTER_CRITICAL(&cloudMux);
  int idx = (cloudQHead + cloudQCount) % CLOUD_MAX_READINGS;
  if (cloudQCount == CLOUD_MAX_READINGS) cloudQHead = (cloudQHead + 1) % CLOUD_MAX_READINGS;  // drop oldest
  else cloudQCount++;
  cloudQ[idx] = r;
  portEXIT_CRITICAL(&cloudMux);
}

// ---- modem helpers (GPS task only) -----------------------------------------
// Raw collector: NMEA lines are handed to the sketch's handleLine() so GNSS
// parsing continues; everything else accumulates for cloud parsing.
static String cloudCollect(uint32_t timeoutMs, const char* stopToken = nullptr) {
  String r; String line;
  uint32_t t0 = millis();
  while (millis() - t0 < timeoutMs) {
    while (ModemSerial.available()) {
      char c = (char)ModemSerial.read();
      if (c == '\r') continue;
      if (c == '\n') {
        if (line.startsWith("$")) handleLine(line);
        else if (line.length()) { r += line; r += '\n'; }
        line = "";
      } else if (line.length() < 400) line += c;
    }
    if (stopToken && r.indexOf(stopToken) >= 0) {
      // wait for the full line if token ends with ':'
      if (stopToken[strlen(stopToken) - 1] != ':' ||
          r.indexOf('\n', r.indexOf(stopToken)) >= 0) break;
    }
    vTaskDelay(pdMS_TO_TICKS(5));
  }
  return r;
}
static String cloudAT(const String& cmd, const char* until, uint32_t timeoutMs) {
  cloudCollect(30);                       // surface pending URCs/NMEA first
  ModemSerial.print(cmd); ModemSerial.print("\r\n");
  return cloudCollect(timeoutMs, until);
}
static bool cloudWaitRegistered(uint32_t timeoutMs) {
  uint32_t t0 = millis();
  while (millis() - t0 < timeoutMs) {
    String r = cloudAT("AT+CEREG?", "+CEREG:", 3000);
    if (r.indexOf(",1") >= 0 || r.indexOf(",5") >= 0) return true;
    vTaskDelay(pdMS_TO_TICKS(2000));
  }
  return false;
}
static int cloudCsq() {
  String r = cloudAT("AT+CSQ", "+CSQ:", 3000);
  int i = r.indexOf("+CSQ:");
  return i >= 0 ? r.substring(i + 5).toInt() : -1;
}

// ---- cloud state -------------------------------------------------------------
static bool cloudInitDone = false, cloudBearerUp = false, cloudInfoSent = false;
static uint32_t cloudSeqBase = 0, cloudBatchCounter = 0;
static uint32_t cloudNextTryMs = 0, cloudBackoffMs = 5000;
static String cloudPendingBody;           // batch retained until acked
static uint32_t cloudPendingSeq = 0;
static int cloudPendingReadings = 0, cloudPendingLogs = 0;
static uint32_t cloudLastLogFlushMs = 0;
static bool cloudSslCfgPrinted = false;
static int cloudLastHttpStatus = 0;

// Placeholder left in secrets.h counts as missing, not as a real token:
// otherwise Serial would say token=set and every POST would 401.
static bool cloudTokenSet() {
  return DEVICE_TOKEN[0] &&
         strcmp(DEVICE_TOKEN, "PASTE_DEVICE_TOKEN_FROM_ADMIN_CREDENTIAL_HERE") != 0;
}

static void cloudInit() {
  cloudInitDone = true;
  Preferences prefs;
  if (prefs.begin("kartcloud", false)) {
    uint32_t boot = prefs.getUInt("boot", 0) + 1;
    prefs.putUInt("boot", boot);
    prefs.end();
    cloudSeqBase = boot * 1000000UL;
  } else {
    cloudSeqBase = (millis() / 1000) * 1000UL;   // fallback, documented
  }
  cloudDbg("CLOUD init device=%s seqBase=%lu token=%s", DEVICE_KEY,
           (unsigned long)cloudSeqBase, cloudTokenSet() ? "set" : "MISSING (secrets.h)");
}
static bool cloudBearer() {
  if (cloudBearerUp) return true;
  if (!cloudWaitRegistered(30000)) { cloudDbg("CLOUD no LTE registration"); return false; }
  // PDP context: IPV4V6 + jionet ONLY (PDP "IP" is denied on this SIM).
  // No CFUN cycle: GNSS is already powered by the sketch diagnostics.
  cloudAT("AT+CGACT=0,1", "OK", 10000);
  cloudAT(String("AT+CGDCONT=1,\"IPV4V6\",\"") + CLOUD_APN + "\"", "OK", 5000);
  String r = cloudAT("AT+CGACT=1,1", "OK", 30000);
  if (r.indexOf("OK") < 0 && r.indexOf("ERROR") >= 0) {
    cloudDbg("CLOUD PDP activation failed");
    return false;
  }
  cloudBearerUp = true;
  cloudDbg("CLOUD bearer up APN=%s CSQ=%d", CLOUD_APN, cloudCsq());
  return true;
}

static void cloudJsonEscape(String& out, const char* s) {
  for (; *s; s++) {
    if (*s == '"' || *s == '\\') { out += '\\'; out += *s; }
    else if ((uint8_t)*s < 0x20) out += ' ';
    else out += *s;
  }
}

// Build one batch body from queues. Returns false if nothing to send.
static bool cloudBuildBatch() {
  CloudReading rs[CLOUD_BATCH_SIZE]; int nR = 0;
  CloudLog ls[8]; int nL = 0;
  portENTER_CRITICAL(&cloudMux);
  while (nR < CLOUD_BATCH_SIZE && cloudQCount > 0) {
    rs[nR++] = cloudQ[cloudQHead];
    cloudQHead = (cloudQHead + 1) % CLOUD_MAX_READINGS; cloudQCount--;
  }
  // Log budget keeps total request <=1900 B (CCHSEND cap 2048):
  // readings ~240 B each + status/device_info reserve ~450 B + headers ~220 B.
  int logBudget = 1050 - nR * 240;
  while (nL < 8 && cloudLogCount > 0) {
    int cost = (int)strlen(cloudLogs[cloudLogHead].msg) + 80;
    if (cost > logBudget && nL > 0) break;
    logBudget -= cost;
    ls[nL++] = cloudLogs[cloudLogHead];
    cloudLogHead = (cloudLogHead + 1) % CLOUD_MAX_LOGS; cloudLogCount--;
  }
  portEXIT_CRITICAL(&cloudMux);
  if (nR == 0 && nL == 0) return false;

  cloudPendingSeq = cloudSeqBase + (++cloudBatchCounter);
  cloudPendingReadings = nR; cloudPendingLogs = nL;
  String b;
  b.reserve(1500);
  b += "{\"device_key\":\""; b += DEVICE_KEY;
  b += "\",\"seq\":"; b += String(cloudPendingSeq);
  b += ",\"readings\":[";
  for (int i = 0; i < nR; i++) {
    const CloudReading& r = rs[i];
    char tmp[340];
    if (r.hasPos)
      snprintf(tmp, sizeof(tmp),
        "%s{\"ts_ms\":%lu,\"fix\":true,\"lat\":%.6f,\"lon\":%.6f,\"alt\":%.1f,\"speed\":%.2f,"
        "\"gps_age_ms\":%ld,\"sats\":%d,\"sats_in_view\":%d,\"gps_state\":\"%s\"",
        i ? "," : "", (unsigned long)r.tsMs, r.lat, r.lon, r.alt, r.speedKmh,
        (long)r.ageMs, r.sats, r.satsView, r.gpsState);
    else
      snprintf(tmp, sizeof(tmp),
        "%s{\"ts_ms\":%lu,\"fix\":false,\"lat\":null,\"lon\":null,\"alt\":null,\"speed\":null,"
        "\"gps_age_ms\":null,\"sats\":%d,\"sats_in_view\":%d,\"gps_state\":\"%s\"",
        i ? "," : "", (unsigned long)r.tsMs, r.sats, r.satsView, r.gpsState);
    b += tmp;
    if (r.hasImu) {
      snprintf(tmp, sizeof(tmp),
        ",\"ax\":%.4f,\"ay\":%.4f,\"az\":%.4f,\"gx\":%.3f,\"gy\":%.3f,\"gz\":%.3f,"
        "\"temp_c\":%.2f,\"imu_status\":\"%s\"}",
        r.ax, r.ay, r.az, r.gx, r.gy, r.gz, r.tempC, r.imu);
    } else {
      snprintf(tmp, sizeof(tmp), ",\"imu_status\":\"%s\"}", r.imu);
    }
    b += tmp;
  }
  b += "],\"logs\":[";
  for (int i = 0; i < nL; i++) {
    b += i ? ",{" : "{";
    b += "\"ts_ms\":"; b += String(ls[i].tsMs);
    b += ",\"severity\":\""; b += ls[i].severity;
    b += "\",\"source\":\"firmware\",\"message\":\"";
    cloudJsonEscape(b, ls[i].msg);
    b += "\"}";
  }
  b += "],\"status\":{";
  int csq = cloudCsq();
  char tmp[220];
  snprintf(tmp, sizeof(tmp),
    "\"uptime_ms\":%lu,\"free_heap_bytes\":%lu,\"csq\":%s,\"apn\":\"%s\","
    "\"registration\":\"LTE\",\"gps_fix\":%s,\"imu_status\":\"%s\","
    "\"firmware_version\":\"%s\"}",
    (unsigned long)millis(), (unsigned long)ESP.getFreeHeap(),
    csq >= 0 ? String(csq).c_str() : "null", CLOUD_APN,
    (nR && rs[nR - 1].fix) ? "true" : "false",
    nR ? rs[nR - 1].imu : "INIT", CLOUD_FW_VERSION);
  b += tmp;
  if (!cloudInfoSent) {
    snprintf(tmp, sizeof(tmp),
      ",\"device_info\":{\"chip_model\":\"%s\",\"chip_revision\":%d,"
      "\"flash_size_bytes\":%lu,\"psram_bytes\":%lu,"
      "\"modem_model\":\"SIM7670G-MNGV\"}",
      ESP.getChipModel(), (int)ESP.getChipRevision(),
      (unsigned long)ESP.getFlashChipSize(), (unsigned long)ESP.getPsramSize());
    b += tmp;
  }
  b += "}";
  cloudPendingBody = b;
  return true;
}

// One HTTPS POST attempt. True only on HTTP 200 with ack ok:true.
// http10=true is the 421 fallback variant (same batch/seq, HTTP/1.0).
static bool cloudPostAttempt(bool http10) {
  cloudLastHttpStatus = 0;
  const String& body = cloudPendingBody;
  String req;
  req.reserve(body.length() + 512);
  req += http10 ? "POST /.netlify/functions/ingest HTTP/1.0\r\nHost: "
                : "POST /.netlify/functions/ingest HTTP/1.1\r\nHost: ";
  req += CLOUD_HOST;
  req += "\r\nUser-Agent: kart123-phase9/5\r\nAccept: application/json";
  req += "\r\nContent-Type: application/json\r\nX-Device-Key: "; req += DEVICE_KEY;
  req += "\r\nX-Device-Token: "; req += DEVICE_TOKEN;
  req += "\r\nContent-Length: "; req += String(body.length());
  req += "\r\nConnection: close\r\n\r\n"; req += body;
  if (req.length() > 1900) { cloudDbg("CLOUD request too large %u B, dropping batch", req.length()); return true; }

  // Proven diag sequence (cch_http_diag3 / RESULT6).
  cloudAT("AT+CSSLCFG=\"sslversion\",0,4", "OK", 3000);
  cloudAT("AT+CSSLCFG=\"authmode\",0,0", "OK", 3000);
  cloudAT("AT+CSSLCFG=\"ignorelocaltime\",0,1", "OK", 3000);
  cloudAT("AT+CSSLCFG=\"negotiatetime\",0,60", "OK", 3000);
  cloudAT("AT+CSSLCFG=\"enableSNI\",0,1", "OK", 3000);
  if (!cloudSslCfgPrinted) {
    // Verify the settings actually stuck (phase9-2 never checked the
    // CSSLCFG replies). Readback fields: ctx,sslversion,authmode,
    // ignoreltime,negotiatetime,ca,clientcert,clientkey,enableSNI,
    // ciphersuites. enableSNI must read 1.
    cloudSslCfgPrinted = true;
    String cfg = cloudAT("AT+CSSLCFG=0", "+CSSLCFG:", 3000);
    int ci = cfg.indexOf("+CSSLCFG:");
    String line = ci >= 0 ? cfg.substring(ci, cfg.indexOf('\n', ci)) : String("(no readback)");
    cloudDbg("CLOUD sslcfg %s", line.c_str());
  }
  cloudAT("AT+CCHSET=1,1", "OK", 3000);
  cloudAT("AT+CCHMODE=0", "OK", 3000);
  cloudAT("AT+CCHSTART", "+CCHSTART:", 30000);
  cloudAT("AT+CCHSSLCFG=0,0", "OK", 3000);
  String open = cloudAT(String("AT+CCHOPEN=0,\"") + CLOUD_HOST + "\",443,2", "+CCHOPEN:", 70000);
  if (open.indexOf("+CCHOPEN: 0,0") < 0) {
    cloudDbg("CLOUD TLS open failed");
    cloudAT("AT+CCHSTOP", "+CCHSTOP:", 10000);
    return false;
  }
  ModemSerial.print(String("AT+CCHSEND=0,") + String(req.length()) + "\r\n");
  String prompt = cloudCollect(10000, ">");
  if (prompt.indexOf('>') < 0) {
    cloudDbg("CLOUD no CCHSEND prompt");
    cloudAT("AT+CCHCLOSE=0", "+CCHCLOSE:", 10000);
    cloudAT("AT+CCHSTOP", "+CCHSTOP:", 10000);
    return false;
  }
  ModemSerial.print(req);                    // exact bytes, no extra CRLF
  String all = cloudCollect(15000, "+CCHSEND:");
  uint32_t t0 = millis();
  while (millis() - t0 < 30000) {
    String urc = cloudCollect(800);
    if (urc.length()) all += urc;
    String q = cloudAT("AT+CCHRECV?", "+CCHRECV:", 5000);
    int i = q.indexOf("+CCHRECV: LEN,");
    int cached = 0;
    if (i >= 0) cached = q.substring(i + 14).toInt();   // FIRST field = session 0 length
    if (cached > 0) {
      String data = cloudAT("AT+CCHRECV=0,2048", "OK", 8000);
      all += data;
      // NOTE: cloudCollect() strips '\r' and drops empty lines, so the
      // raw "\r\n\r\n" header terminator never appears in `all`. The
      // JSON body's "ok" field is the reliable end-of-response marker
      // for this endpoint (present in both ack and error replies).
      if (all.indexOf("HTTP/") >= 0 && all.indexOf("\"ok\"") >= 0) break;
    }
    if (all.indexOf("PEER_CLOSED") >= 0 && all.indexOf("HTTP/") >= 0) break;
  }
  cloudAT("AT+CCHCLOSE=0", "+CCHCLOSE:", 10000);
  cloudAT("AT+CCHSTOP", "+CCHSTOP:", 10000);

  int hi = all.indexOf("HTTP/");
  int status = hi >= 0 ? all.substring(hi + 9).toInt() : 0;
  bool ok = status == 200 && all.indexOf("\"ok\":true") >= 0;
  cloudDbg("CLOUD POST seq=%lu readings=%d logs=%d -> HTTP %d %s%s",
           (unsigned long)cloudPendingSeq, cloudPendingReadings,
           cloudPendingLogs, status, ok ? "ACK" : "no-ack",
           http10 ? " (http1.0)" : "");
  if (!ok) {
    // Print Vercel's own reason: status line + headers/body snippet,
    // ~300 chars in dbg()-sized chunks. Response only - the request
    // (and token) is never printed. Newlines flattened to ' | '.
    String snip = hi >= 0 ? all.substring(hi) : all;
    snip.replace("\r", "");
    snip.replace("\n", " | ");
    if (snip.length() > 300) snip = snip.substring(0, 300);
    for (unsigned i = 0; i < snip.length(); i += 150)
      cloudDbg("CLOUD resp %s", snip.substring(i, i + 150).c_str());
    if (!snip.length()) cloudDbg("CLOUD resp (empty)");
  }
  if (status == 401) cloudDbg("CLOUD 401: check DEVICE_TOKEN in secrets.h / credential revoked");
  cloudLastHttpStatus = status;
  return ok;
}

// 421 = edge rejected the connection's authority (SNI/Host). Retry the
// same batch once as HTTP/1.0 on a fresh TLS connection; if that also
// 421s, the CLOUD resp lines above carry Vercel's exact reason.
static bool cloudPost() {
  if (cloudPostAttempt(false)) return true;
  if (cloudLastHttpStatus == 421) {
    cloudDbg("CLOUD 421: retrying same batch as HTTP/1.0");
    return cloudPostAttempt(true);
  }
  return false;
}

// Called from gpsTask after monitorTick(). Never blocks the IMU loop;
// worst case it delays the next GNSS poll while an upload runs.
void cellurTrick() {
  if (!cloudInitDone) cloudInit();   // prints token=set/MISSING once
  if (!cloudTokenSet()) return;
  uint32_t now = millis();
  if ((int32_t)(now - cloudNextTryMs) < 0) return;

  if (!cloudPendingBody.length()) {
    int q, l;
    portENTER_CRITICAL(&cloudMux); q = cloudQCount; l = cloudLogCount; portEXIT_CRITICAL(&cloudMux);
    bool logFlush = l > 0 && now - cloudLastLogFlushMs > 10000;
    if (q < CLOUD_BATCH_SIZE && !logFlush) return;
    if (!cloudBuildBatch()) return;
    cloudLastLogFlushMs = now;
  }
  if (!cloudBearer()) {
    cloudNextTryMs = now + cloudBackoffMs;
    cloudBackoffMs = min<uint32_t>(cloudBackoffMs * 2, 60000);
    return;
  }
  if (cloudPost()) {
    cloudPendingBody = "";
    cloudInfoSent = true;
    cloudBackoffMs = 5000;
    cloudNextTryMs = now + 200;              // pace ~1 batch/s with build time
  } else {
    cloudBearerUp = false;                   // re-check bearer next attempt
    cloudNextTryMs = now + cloudBackoffMs;   // same seq/body retried (dup-safe)
    cloudBackoffMs = min<uint32_t>(cloudBackoffMs * 2, 60000);
  }
}

