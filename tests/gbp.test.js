// GBP read-only integration: OAuth (PKCE), token storage in Postgres, list/pull locations.
// Google is replaced by a local fake (tests/helpers/fakeGoogle.js); Postgres is real (embedded).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const sm = require('../shopmap.js');
const db = require('../db.js');
const gbp = require('../gbp.js');
const { startTestPostgres, freePort } = require('./helpers/pg.js');
const { startFakeGoogle, LOCATION } = require('./helpers/fakeGoogle.js');

const ROOT = path.join(__dirname, '..');
const GOOD = path.join(__dirname, 'fixtures', 'good_profile.csv');
const CREDS = { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'secret', redirectUri: 'http://localhost:8000/oauth/callback' };
const NOW = Date.parse('2026-12-02T12:00:00Z');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-'));

const get = (url) =>
  new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });

async function withFake(opts, fn) {
  const g = await startFakeGoogle(opts);
  try {
    return await fn(g);
  } finally {
    await g.close();
  }
}

// ---------- OAuth pieces ----------

test('challengeFor matches the RFC 7636 appendix B example', () => {
  assert.equal(gbp.challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('pkcePair makes a fresh unreserved-character verifier each time', () => {
  const a = gbp.pkcePair();
  const b = gbp.pkcePair();
  assert.match(a.verifier, /^[A-Za-z0-9\-._~]{43,128}$/);
  assert.notEqual(a.verifier, b.verifier);
  assert.equal(a.challenge, gbp.challengeFor(a.verifier));
});

test('buildAuthUrl asks for business.manage, offline access, consent, PKCE and state', () => {
  const u = new URL(gbp.buildAuthUrl({ ...CREDS, state: 's1', challenge: 'c1' }));
  assert.equal(`${u.origin}${u.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(Object.fromEntries(u.searchParams), {
    response_type: 'code',
    client_id: CREDS.clientId,
    redirect_uri: CREDS.redirectUri,
    scope: 'https://www.googleapis.com/auth/business.manage',
    access_type: 'offline',
    prompt: 'consent',
    state: 's1',
    code_challenge: 'c1',
    code_challenge_method: 'S256',
  });
});

test('readCredentials names what is missing from .env', () => {
  assert.match(gbp.readCredentials({}).error, /GBP_OAUTH_CLIENT_ID, GBP_OAUTH_CLIENT_SECRET, GBP_OAUTH_REDIRECT_URI/);
  assert.deepEqual(
    gbp.readCredentials({ GBP_OAUTH_CLIENT_ID: 'a', GBP_OAUTH_CLIENT_SECRET: 'b', GBP_OAUTH_REDIRECT_URI: 'http://localhost:1/cb' }),
    { clientId: 'a', clientSecret: 'b', redirectUri: 'http://localhost:1/cb' }
  );
});

// ---------- the local callback server ----------

async function callback(query, { state = 'st', extraPathFirst = false } = {}) {
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  let respP;
  const codeP = gbp.waitForCode({
    redirectUri,
    state,
    timeoutMs: 5000,
    onReady: () => {
      respP = (extraPathFirst ? get(`http://127.0.0.1:${port}/favicon.ico`) : Promise.resolve(null))
        .then((other) => get(`${redirectUri}?${query}`).then((r) => ({ ...r, other })));
    },
  });
  const outcome = await codeP.then((code) => ({ code }), (error) => ({ error }));
  return { ...outcome, resp: await respP };
}

test('waitForCode resolves with the code when Google redirects back with the right state', async () => {
  const r = await callback('state=st&code=abc', { extraPathFirst: true });
  assert.equal(r.code, 'abc');
  assert.equal(r.resp.status, 200);
  assert.match(r.resp.body, /close this tab/);
  assert.equal(r.resp.other.status, 404); // other paths are ignored, not treated as the callback
});

test('waitForCode rejects a callback with the wrong state', async () => {
  const r = await callback('state=forged&code=abc');
  assert.match(r.error.message, /state/);
  assert.equal(r.resp.status, 400);
});

test('waitForCode rejects when the person declines consent', async () => {
  const r = await callback('state=st&error=access_denied');
  assert.match(r.error.message, /access_denied/);
});

test('waitForCode explains a busy port and refuses non-local redirect URIs', async () => {
  const port = await freePort();
  const blocker = http.createServer().listen(port, '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  try {
    await assert.rejects(gbp.waitForCode({ redirectUri: `http://127.0.0.1:${port}/cb`, state: 's', timeoutMs: 2000 }), new RegExp(`port ${port} is busy`));
  } finally {
    blocker.close();
  }
  await assert.rejects(gbp.waitForCode({ redirectUri: 'https://example.com/cb', state: 's', timeoutMs: 2000 }), /localhost/);
});

// ---------- tokens ----------

test('exchangeCode posts the code with the PKCE verifier and returns tokens with an expiry', async () => {
  await withFake({}, async (g) => {
    const t = await gbp.exchangeCode({ code: 'good-code', verifier: 'v', creds: CREDS, endpoints: g.endpoints, now: NOW });
    assert.deepEqual(t, {
      access_token: 'at-1',
      refresh_token: 'rt-1',
      scope: 'https://www.googleapis.com/auth/business.manage',
      expires_at: new Date('2026-12-02T12:59:59Z'),
    });
    assert.deepEqual(Object.fromEntries(new URLSearchParams(g.requests[0].body)), {
      grant_type: 'authorization_code',
      code: 'good-code',
      code_verifier: 'v',
      client_id: CREDS.clientId,
      client_secret: 'secret',
      redirect_uri: CREDS.redirectUri,
    });
  });
});

test("exchangeCode surfaces Google's own error description", async () => {
  await withFake({}, async (g) => {
    await assert.rejects(
      gbp.exchangeCode({ code: 'bad', verifier: 'v', creds: CREDS, endpoints: g.endpoints, now: NOW }),
      /Token has been expired or revoked/
    );
  });
});

test('freshToken leaves a valid token alone and refreshes an expiring one, keeping the refresh token', async () => {
  await withFake({}, async (g) => {
    const valid = { access_token: 'at-1', refresh_token: 'rt-1', scope: 's', expires_at: new Date(NOW + 10 * 60_000) };
    const same = await gbp.freshToken(valid, { creds: CREDS, endpoints: g.endpoints, now: NOW });
    assert.equal(same.refreshed, false);
    assert.equal(g.requests.length, 0);

    const r = await gbp.freshToken({ ...valid, expires_at: new Date(NOW + 30_000) }, { creds: CREDS, endpoints: g.endpoints, now: NOW });
    assert.equal(r.refreshed, true);
    assert.equal(r.token.access_token, 'at-2');
    assert.equal(r.token.refresh_token, 'rt-1');
    assert.deepEqual(r.token.expires_at, new Date(NOW + 3599_000));
    assert.deepEqual(Object.fromEntries(new URLSearchParams(g.requests[0].body)), {
      grant_type: 'refresh_token',
      refresh_token: 'rt-1',
      client_id: CREDS.clientId,
      client_secret: 'secret',
    });
  });
});

test('freshToken says to sign in again when the refresh token is revoked or missing', async () => {
  await withFake({}, async (g) => {
    const expired = { access_token: 'at-1', refresh_token: 'rt-revoked', scope: 's', expires_at: new Date(NOW - 1000) };
    await assert.rejects(gbp.freshToken(expired, { creds: CREDS, endpoints: g.endpoints, now: NOW }), /gbp:auth/);
    await assert.rejects(gbp.freshToken({ ...expired, refresh_token: null }, { creds: CREDS, endpoints: g.endpoints, now: NOW }), /gbp:auth/);
  });
});

// ---------- Business Profile API reads ----------

test('listLocations pages through accounts and locations with the bearer token and read mask', async () => {
  await withFake({}, async (g) => {
    const list = await gbp.listLocations('at-1', { endpoints: g.endpoints });
    assert.deepEqual(list.map((x) => [x.account.name, x.location.name]), [
      ['accounts/1', 'locations/111'],
      ['accounts/1', 'locations/222'],
    ]);
    assert.equal(g.requests.filter((r) => r.path === '/accounts/v1/accounts').length, 2);
    const locReq = g.requests.find((r) => r.path === '/info/v1/accounts/1/locations');
    assert.equal(locReq.headers.authorization, 'Bearer at-1');
    assert.equal(locReq.query.readMask, 'name,title,storefrontAddress,phoneNumbers,categories,regularHours,profile,metadata');
  });
});

test('a 0-requests-per-minute quota error says API access has not been approved', async () => {
  await withFake({ mode: 'quota0' }, async (g) => {
    await assert.rejects(gbp.listLocations('at-1', { endpoints: g.endpoints }), /quota is 0.*not been approved/s);
  });
});

test('explainApiError covers a disabled API, bad sign-in, not found and ordinary rate limits', () => {
  const disabled = {
    error: {
      code: 403,
      message: 'My Business Account Management API has not been used in project 0 before or it is disabled.',
      status: 'PERMISSION_DENIED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }],
    },
  };
  assert.match(gbp.explainApiError(403, disabled), /Enable .*My Business Account Management API/);
  assert.match(gbp.explainApiError(401, {}), /gbp:auth/);
  assert.match(gbp.explainApiError(404, { error: { message: 'Requested entity was not found.' } }), /locations\/1234567890/);
  assert.match(gbp.explainApiError(429, { error: { message: 'slow down', details: [] } }), /wait a minute/i);
});

test('getLocation only accepts locations/<digits>', async () => {
  await assert.rejects(gbp.getLocation('../accounts/1', 'at-1', {}), /locations\/1234567890/);
  await withFake({}, async (g) => {
    const loc = await gbp.getLocation('locations/111', 'at-1', { endpoints: g.endpoints });
    assert.equal(loc.title, LOCATION.title);
  });
});

// ---------- mapping and CSV ----------

test('locationToProfile: Google wins for listing fields, the walk wins for what only the walk can see', () => {
  const fieldwork = {
    owner_name: 'Test Owner', board_name: 'Sri Sai Hardware', proposed_title: 'Draft', shop_no: '99', road: 'Old Road',
    landmark: 'Opp. test transformer', locality: 'Old Nagar', city: 'X', state: 'Y', pincode: '000000', phone: '1',
    primary_category: 'Z', open_time: '08:00', close_time: '20:00', has_permanent_board: true, description: 'draft', plus_code: '7J9W+XX',
  };
  assert.deepEqual(gbp.locationToProfile(LOCATION, fieldwork), {
    owner_name: 'Test Owner',
    board_name: 'Sri Sai Hardware',
    proposed_title: 'Sri Sai Hardware Best Paints Vijayawada',
    shop_no: null,
    road: '12-3-45, Test Road',
    landmark: 'Opp. test transformer',
    locality: 'Test Nagar',
    city: 'Vijayawada',
    state: 'Andhra Pradesh',
    pincode: '520002',
    phone: '098765 43210',
    primary_category: 'Hardware store',
    open_time: '09:30', // most common period wins over Sunday's 10:00-13:00
    close_time: '21:15',
    has_permanent_board: true,
    description: 'Hardware, paints and plumbing for Test Road.',
    plus_code: '7J9W+XX',
  });
});

test('locationToProfile without fieldwork uses the second address line as landmark', () => {
  const p = gbp.locationToProfile(LOCATION, null);
  assert.equal(p.landmark, 'Near test water tank');
  assert.equal(p.board_name, null);
  assert.equal(p.has_permanent_board, null);
});

test('locationToProfile maps 24-hour periods to 00:00-24:00 and falls back to the walk when Google has no hours', () => {
  const allDay = { ...LOCATION, regularHours: { periods: [{ openDay: 'MONDAY', openTime: {}, closeDay: 'MONDAY', closeTime: { hours: 24 } }] } };
  const p = gbp.locationToProfile(allDay, null);
  assert.deepEqual([p.open_time, p.close_time], ['00:00', '24:00']);
  const none = gbp.locationToProfile({ ...LOCATION, regularHours: undefined }, { open_time: '09:00', close_time: '21:00' });
  assert.deepEqual([none.open_time, none.close_time], ['09:00', '21:00']);
});

test('writeProfileCsv round-trips through loadTargetProfile, quoting commas, quotes and newlines', () => {
  const p = {
    owner_name: 'Test Owner', board_name: 'Sri Sai Hardware', proposed_title: 'Sri Sai Hardware', shop_no: null,
    road: '12-3-45, Test Road', landmark: 'Opp. "big" tank, lane 2', locality: 'Test Nagar', city: 'Vijayawada',
    state: 'Andhra Pradesh', pincode: '520002', phone: '9876543210', primary_category: 'Hardware store',
    open_time: '09:30', close_time: '21:15', has_permanent_board: false, description: 'Line one\nLine two, with comma', plus_code: null,
  };
  const file = path.join(tmpDir(), 'p.csv');
  gbp.writeProfileCsv(p, file);
  const back = sm.loadTargetProfile(file);
  assert.deepEqual(back.warnings, []);
  assert.deepEqual(back.profile, p);
});

// ---------- commands, against real Postgres + fake Google ----------

let pg;
let client;
test.before(async () => {
  pg = await startTestPostgres();
  client = new Client({ connectionString: pg.url });
  await client.connect();
  await db.migrate(client);
});
test.after(async () => {
  if (client) await client.end();
  if (pg) await pg.stop();
});

let clientSeq = 0;
function setup(g, redirectUri = 'http://127.0.0.1:1/cb') {
  const clientId = `test-${++clientSeq}.apps.googleusercontent.com`;
  const lines = [];
  return {
    clientId,
    lines,
    opts: {
      env: { GBP_OAUTH_CLIENT_ID: clientId, GBP_OAUTH_CLIENT_SECRET: 'secret', GBP_OAUTH_REDIRECT_URI: redirectUri, DATABASE_URL: pg.url },
      log: (s) => lines.push(String(s)),
      error: (s) => lines.push(`ERR ${s}`),
      endpoints: g.endpoints,
      timeoutMs: 5000,
    },
  };
}
const latest = async (clientId) =>
  (await client.query('select access_token, refresh_token from gbp_tokens where client_id = $1 order by id desc limit 1', [clientId])).rows[0];

test('gbp:auth signs in through the browser callback and stores the token in Postgres', async () => {
  await withFake({}, async (g) => {
    const port = await freePort();
    const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
    const s = setup(g, redirectUri);
    let respP;
    const log = s.opts.log;
    s.opts.log = (line) => {
      log(line);
      const m = /(http:\/\/127\.0\.0\.1:\d+\/auth\?\S+)/.exec(line);
      if (m) respP = get(`${redirectUri}?state=${new URL(m[1]).searchParams.get('state')}&code=good-code`);
    };
    const code = await gbp.runCommand('gbp:auth', {}, s.opts);
    assert.equal(code, 0, s.lines.join('\n'));
    assert.equal((await respP).status, 200);
    assert.deepEqual(await latest(s.clientId), { access_token: 'at-1', refresh_token: 'rt-1' });
  });
});

test('gbp:locations refreshes an expired token, saves the new one, and lists locations', async () => {
  await withFake({}, async (g) => {
    const s = setup(g);
    await db.saveGbpToken(client, s.clientId, { access_token: 'at-1', refresh_token: 'rt-1', scope: 's', expires_at: new Date(Date.now() - 1000) });
    const code = await gbp.runCommand('gbp:locations', {}, s.opts);
    assert.equal(code, 0, s.lines.join('\n'));
    const out = s.lines.join('\n');
    assert.match(out, /locations\/111 {2}"Sri Sai Hardware Best Paints Vijayawada"/);
    assert.match(out, /locations\/222 {2}"Second Shop"/);
    assert.equal((await latest(s.clientId)).access_token, 'at-2');
  });
});

test('gbp:pull writes a profile CSV that the pre-flight checks can run on', async () => {
  await withFake({}, async (g) => {
    const s = setup(g);
    await db.saveGbpToken(client, s.clientId, { access_token: 'at-1', refresh_token: 'rt-1', scope: 's', expires_at: new Date(Date.now() + 3600_000) });
    const out = path.join(tmpDir(), 'target_profile.gbp.csv');
    const code = await gbp.runCommand('gbp:pull', { positional: 'locations/111', target: GOOD, out }, s.opts);
    assert.equal(code, 0, s.lines.join('\n'));
    const { profile } = sm.loadTargetProfile(out);
    assert.equal(profile.proposed_title, 'Sri Sai Hardware Best Paints Vijayawada');
    assert.equal(profile.board_name, 'Sri Sai Hardware Stores'); // from the walk
    const codes = sm.checkProfile(profile, null, sm.CONFIG).map((f) => f.code);
    assert.ok(codes.includes('TITLE_STUFFING'), codes.join());
  });
});

test('gbp commands with no saved sign-in say to run gbp:auth first', async () => {
  await withFake({}, async (g) => {
    const s = setup(g);
    assert.equal(await gbp.runCommand('gbp:locations', {}, s.opts), 1);
    assert.match(s.lines.join('\n'), /ERR .*gbp:auth/);
  });
});

test('gbp commands explain a 0-QPM quota instead of crashing', async () => {
  await withFake({ mode: 'quota0' }, async (g) => {
    const s = setup(g);
    await db.saveGbpToken(client, s.clientId, { access_token: 'at-1', refresh_token: 'rt-1', scope: 's', expires_at: new Date(Date.now() + 3600_000) });
    assert.equal(await gbp.runCommand('gbp:locations', {}, s.opts), 1);
    assert.match(s.lines.join('\n'), /ERR .*not been approved/s);
  });
});

// ---------- CLI guard rails ----------

function cli(args, env) {
  const childEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) if (v === null) delete childEnv[k];
  const emptyEnv = path.join(tmpDir(), '.env');
  fs.writeFileSync(emptyEnv, '');
  return spawnSync(process.execPath, ['shopmap.js', ...args, '--env-file', emptyEnv], { cwd: ROOT, encoding: 'utf8', env: childEnv });
}
const NO_GBP = { GBP_OAUTH_CLIENT_ID: null, GBP_OAUTH_CLIENT_SECRET: null, GBP_OAUTH_REDIRECT_URI: null };
const WITH_GBP = { GBP_OAUTH_CLIENT_ID: 'x', GBP_OAUTH_CLIENT_SECRET: 'y', GBP_OAUTH_REDIRECT_URI: 'http://localhost:8000/cb' };

test('CLI gbp commands need the OAuth client in .env', () => {
  const res = cli(['gbp:locations'], { ...NO_GBP, DATABASE_URL: null });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /GBP_OAUTH_CLIENT_ID/);
});

test('CLI gbp commands need DATABASE_URL to keep the sign-in', () => {
  const res = cli(['gbp:locations'], { ...WITH_GBP, DATABASE_URL: null });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /DATABASE_URL/);
});

test('CLI gbp:pull without a location name prints usage and exits 2', () => {
  const res = cli(['gbp:pull'], { ...WITH_GBP, DATABASE_URL: null });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /locations\/1234567890/);
});

test('review #6: lunch-break hours map to the first open and last close of the day', () => {
  const day = (d) => [
    { openDay: d, openTime: { hours: 9 }, closeDay: d, closeTime: { hours: 13 } },
    { openDay: d, openTime: { hours: 16 }, closeDay: d, closeTime: { hours: 21, minutes: 30 } },
  ];
  const split = { ...LOCATION, regularHours: { periods: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'].flatMap(day) } };
  const p = gbp.locationToProfile(split, null);
  assert.deepEqual([p.open_time, p.close_time], ['09:00', '21:30']);

  const late = {
    ...LOCATION,
    regularHours: {
      periods: [
        { openDay: 'MONDAY', openTime: { hours: 9 }, closeDay: 'MONDAY', closeTime: { hours: 13 } },
        { openDay: 'MONDAY', openTime: { hours: 18 }, closeDay: 'TUESDAY', closeTime: { hours: 1 } },
      ],
    },
  };
  const q = gbp.locationToProfile(late, null);
  assert.deepEqual([q.open_time, q.close_time], ['09:00', '01:00']);
});
