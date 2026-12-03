'use strict';
/*
 * LaneMap on Vercel. vercel.json sends every path to api/index.js, which is this handler: the same Express app
 * as `npm run app`. Each function instance opens a small database pool and runs the migrations on its first
 * request. Photos live in Postgres (Vercel keeps no files), and auto-reply runs from Vercel Cron
 * (/api/cron/auto-reply) instead of a timer.
 */
const path = require('node:path');
const store = require('./store.js');
const { createApp, configFromEnv } = require('./server.js');

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** A page that needs nothing else from the app (its CSS is served by the app, which is not running). */
function plainPage(res, status, title, paragraphs) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · LaneMap</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1.25rem;color:#1d2b24}
h1{font-size:1.4rem}code{background:#eef2ef;padding:.1em .35em;border-radius:4px}li{margin:.3rem 0}</style></head>
<body><h1>${escapeHtml(title)}</h1>${paragraphs.join('\n')}</body></html>`);
}

function createVercelHandler(env = process.env) {
  let booting = null;

  async function boot() {
    const { config, missing } = configFromEnv(env, path.join(__dirname, '..'));
    if (missing.length) return { missing };
    const { Pool } = require('pg');
    // a few connections per instance: Vercel runs many instances, and the database's pooler has a limit
    const db = new Pool({ connectionString: env.DATABASE_URL, max: 3, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10_000 });
    db.on('error', () => {}); // a dropped idle connection surfaces through the next query instead
    try {
      await store.migrate(db);
      return { db, app: createApp({ db, config }) };
    } catch (e) {
      await db.end().catch(() => {});
      throw e;
    }
  }

  async function handler(req, res) {
    if (!booting) booting = boot().catch((e) => { booting = null; throw e; }); // a failed start is tried again next request
    let booted;
    try {
      booted = await booting;
    } catch (e) {
      console.error('LaneMap could not start:', e);
      return plainPage(res, 503, 'LaneMap cannot reach its database', [
        '<p>The app is deployed, but it could not connect to the database or start with the settings it has.</p>',
        '<p>Check <code>DATABASE_URL</code> in Vercel (Project → Settings → Environment Variables), then redeploy. The exact error is in the function logs.</p>',
      ]);
    }
    if (booted.missing) {
      return plainPage(res, 500, 'LaneMap needs a few settings', [
        '<p>The app is deployed, but these settings are missing:</p>',
        `<ul>${booted.missing.map((k) => `<li><code>${escapeHtml(k)}</code></li>`).join('')}</ul>`,
        '<p>Add them in Vercel: Project → Settings → Environment Variables, then redeploy. The README lists what each one is.</p>',
      ]);
    }
    return booted.app(req, res);
  }

  /** Close the database pool (tests; Vercel simply freezes the instance). */
  handler.close = async () => {
    const booted = booting && (await booting.catch(() => null));
    if (booted && booted.db) await booted.db.end();
  };
  return handler;
}

module.exports = { createVercelHandler };
