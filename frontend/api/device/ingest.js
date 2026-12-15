// POST /api/device/ingest — Vercel serverless function (Phase 6).
// The ESP32 modem posts here directly on baghira.vercel.app (raw TLS);
// vercel.json rewrites every OTHER /api/* path to the Render backend.
// Env: DATABASE_URL only (Neon pooled connection string, set in the
// Vercel dashboard — never in GitHub, chat or firmware).
'use strict';
const { neon } = require('@neondatabase/serverless');
const { handleIngest, MAX_BODY_BYTES } = require('../_ingest_lib');

let sql = null;
function db() {
  if (!sql) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set');
    sql = neon(process.env.DATABASE_URL);
  }
  return { query: async (text, params) => sql.query(text, params) };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        return res.status(413).json({ ok: false, error: 'body too large' });
      }
      chunks.push(chunk);
    }
  } catch {
    return res.status(400).json({ ok: false, error: 'invalid body' });
  }
  let result;
  try {
    result = await handleIngest(
      { method: req.method, headers: req.headers,
        bodyText: Buffer.concat(chunks).toString('utf8') },
      db());
  } catch {
    // Never log the token, body or DATABASE_URL.
    return res.status(503).json({ ok: false, error: 'database unavailable' });
  }
  return res.status(result.status).json(result.json);
};

// Raw body: we enforce our own size cap and JSON parsing.
module.exports.config = { api: { bodyParser: false } };
