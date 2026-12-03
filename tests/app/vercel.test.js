// LaneMap on Vercel: the function entry (api/index.js → app/vercel.js) and vercel.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { startTestPostgres, freePort } = require('../helpers/pg.js');
const { createVercelHandler } = require('../../app/vercel.js');

const ROOT = path.join(__dirname, '..', '..');
const CRON_SECRET = 'cron-secret-for-tests-0123';
let pg;
const servers = [];

test.before(async () => {
  pg = await startTestPostgres();
});

test.after(async () => {
  for (const s of servers) {
    await new Promise((r) => { s.server.closeAllConnections(); s.server.close(r); });
    await s.handler.close();
  }
  await pg?.stop();
});

/** Serve a Vercel handler built from `env` on a free port, as Vercel would call it. */
async function serve(env) {
  const handler = createVercelHandler(env);
  const server = http.createServer(handler);
  const port = await freePort();
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  servers.push({ server, handler });
  const origin = `http://127.0.0.1:${port}`;
  const get = async (p, headers = {}) => {
    const r = await fetch(`${origin}${p}`, { headers, redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', text: await r.text() };
  };
  return { origin, get, env };
}

const fullEnv = (origin) => ({
  DATABASE_URL: pg.url,
  GBP_OAUTH_CLIENT_ID: 'cid',
  GBP_OAUTH_CLIENT_SECRET: 'csecret',
  GBP_OAUTH_REDIRECT_URI: `${origin}/oauth/google/callback`,
  TOKEN_ENCRYPTION_KEY: 'test-only-token-key-0123456789',
  CRON_SECRET,
});

/** A handler whose redirect URI matches the port it is served on. */
async function serveFull(extra = {}) {
  const env = {};
  const s = await serve(env);
  Object.assign(env, fullEnv(s.origin), extra);
  return s;
}

test('one function serves the pages, their files, the vendored map library and the API', async () => {
  const { get } = await serveFull();
  const home = await get('/');
  assert.equal(home.status, 200);
  assert.match(home.type, /text\/html/);
  assert.match(home.text, /<title>LaneMap/);
  assert.equal((await get('/business')).status, 200);
  assert.match((await get('/css/app.css')).type, /text\/css/);
  assert.equal((await get('/vendor/leaflet/leaflet.css')).status, 200);
  const listings = await get('/api/listings');
  assert.equal(listings.status, 200);
  assert.deepEqual(JSON.parse(listings.text), { listings: [] });
});

test('the auto-reply check runs only for Vercel Cron, which sends the CRON_SECRET', async () => {
  const { get } = await serveFull();
  assert.equal((await get('/api/cron/auto-reply')).status, 401);
  assert.equal((await get('/api/cron/auto-reply', { authorization: 'Bearer wrong' })).status, 401);
  const ok = await get('/api/cron/auto-reply', { authorization: `Bearer ${CRON_SECRET}` });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { ran: true, rules: 0, posted: 0, queued: 0, failed: 0, errors: 0 });

  const noSecret = await serveFull({ CRON_SECRET: '' });
  assert.equal((await noSecret.get('/api/cron/auto-reply', { authorization: 'Bearer ' })).status, 401, 'no CRON_SECRET, no check');
  assert.equal((await noSecret.get('/api/cron/auto-reply', { authorization: 'Bearer undefined' })).status, 401);
});

test('missing settings show a page that names them, instead of a bare 404', async () => {
  const { get } = await serve({ GBP_OAUTH_CLIENT_ID: 'cid-should-not-show' });
  const page = await get('/');
  assert.equal(page.status, 500);
  assert.match(page.type, /text\/html/);
  for (const name of ['DATABASE_URL', 'GBP_OAUTH_CLIENT_SECRET', 'GBP_OAUTH_REDIRECT_URI']) assert.match(page.text, new RegExp(name));
  assert.doesNotMatch(page.text, /GBP_OAUTH_CLIENT_ID/, 'a setting that is there is not listed');
  assert.doesNotMatch(page.text, /cid-should-not-show/, 'values never show');
  assert.match(page.text, /Environment Variables/);
  assert.equal((await get('/api/listings')).status, 500);
});

test('a database it cannot reach gives a plain page without the password, and the next request tries again', async () => {
  const deadPort = await freePort();
  const s = await serveFull();
  s.env.DATABASE_URL = `postgres://lanemap:hunter2-secret@127.0.0.1:${deadPort}/lanemap`;
  const down = await s.get('/');
  assert.equal(down.status, 503);
  assert.match(down.text, /database/);
  assert.doesNotMatch(down.text, /hunter2-secret/);
  s.env.DATABASE_URL = pg.url;
  assert.equal((await s.get('/')).status, 200);
});

test('api/index.js is the Vercel entry and exports the request handler', () => {
  const entry = require('../../api/index.js');
  assert.equal(typeof entry, 'function');
  assert.equal(typeof entry.close, 'function');
});

test('vercel.json sends every path to the function, bundles its static files, and schedules auto-reply once a day', () => {
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  assert.deepEqual(v.rewrites, [{ source: '/(.*)', destination: '/api' }]);
  // nothing from the repo is served as a plain file: the build makes an output folder holding only robots.txt
  // (Vercel refuses an empty one: STATIC_BUILD_EMPTY_OUT_DIR)
  assert.ok(v.outputDirectory && v.buildCommand.includes(`${v.outputDirectory}/robots.txt`));
  assert.ok(!fs.existsSync(path.join(ROOT, v.outputDirectory)), 'the output folder is made by the build, not kept in the repo');
  const out = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vercel-build-'));
  try {
    require('node:child_process').execSync(v.buildCommand, { cwd: out, stdio: 'pipe' });
    assert.deepEqual(fs.readdirSync(path.join(out, v.outputDirectory)), ['robots.txt']);
    assert.match(fs.readFileSync(path.join(out, v.outputDirectory, 'robots.txt'), 'utf8'), /^User-agent: \*\nDisallow: \/api\/\n$/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }

  const fn = v.functions['api/index.js'];
  const include = fn.includeFiles;
  const covered = (dir) => include.includes(`${path.relative(ROOT, dir).split(path.sep).join('/')}/**`);
  assert.ok(covered(path.join(ROOT, 'app', 'public')), 'the pages, CSS and JS');
  assert.ok(covered(path.dirname(require.resolve('leaflet/dist/leaflet.js'))), 'Leaflet');
  assert.ok(covered(path.join(path.dirname(require.resolve('@fontsource/hind-guntur/package.json')), 'files')), 'the font');

  assert.deepEqual(v.crons.map((c) => c.path), ['/api/cron/auto-reply']);
  // Vercel's free (Hobby) plan refuses a deployment whose cron runs more than once a day
  assert.match(v.crons[0].schedule, /^\d{1,2} \d{1,2} \* \* \*$/);
});
