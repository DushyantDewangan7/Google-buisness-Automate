// The auto-reply job end to end: real Postgres (embedded), fake Google Business Profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { startTestPostgres } = require('../helpers/pg.js');
const { startFakeBusiness } = require('../helpers/fakeBusiness.js');
const store = require('../../app/store.js');
const { createSecretBox } = require('../../app/secretbox.js');
const { createBusinessApi } = require('../../app/business.js');
const { createTokenSource } = require('../../app/connections.js');
const { runRule, runAll } = require('../../app/autoreply.js');

const LOC = 'accounts/1/locations/111';
const box = createSecretBox('test-only-key-0123456789abcdef');
const creds = { clientId: 'cid', clientSecret: 'secret' };
let pg, db, userId;

test.before(async () => {
  pg = await startTestPostgres();
  db = new Pool({ connectionString: pg.url });
  await store.migrate(db);
  userId = (await store.upsertUser(db, { sub: 'g-owner', email: 'owner@example.com', name: 'Ravi' })).id;
});
test.after(async () => {
  await db?.end();
  await pg?.stop();
});

/** A fresh fake Google, a connection whose access token has expired (so the job must refresh it), and rules. */
async function setup(t, rules = {}, { refresh = 'rt-good' } = {}) {
  const g = await startFakeBusiness();
  t.after(g.close);
  g.state.tokens.set('rt-good', { email: 'owner@example.com' });
  await db.query('DELETE FROM business_connections');
  const conn = await store.saveConnection(db, userId, {
    email: 'owner@example.com', refreshToken: box.seal(refresh), accessToken: box.seal('at-0'), expiresAt: new Date(Date.now() - 1000),
  });
  const saved = await store.saveRules(db, conn.id, LOC, 'Sri Sai Hardware', {
    mode: 'per_star', enabled: true, review_first: false, reply_older: false,
    templates: { 1: '', 2: '', 3: 'Thanks', 4: 'Thanks', 5: 'Thank you {first_name} for visiting {business}!' }, ...rules,
  });
  await db.query("UPDATE reply_rules SET enabled_at = '2026-12-03T00:00:00Z'");
  const deps = { api: createBusinessApi({ endpoints: g.endpoints }), tokens: createTokenSource({ db, box, creds, endpoints: g.endpoints }) };
  return { g, conn, rule: { ...saved, enabled_at: '2026-12-03T00:00:00Z' }, deps };
}

const puts = (g) => g.requests.filter((r) => r.method === 'PUT');

test('posts the 5-star reply, queues the 1-star one that has no reply set, and leaves answered and older reviews alone', async (t) => {
  const { g, conn, rule, deps } = await setup(t);
  const counts = await runRule(db, rule, deps);
  assert.deepEqual({ posted: counts.posted, queued: counts.queued, failed: counts.failed }, { posted: 1, queued: 1, failed: 0 });

  assert.equal(puts(g).length, 1);
  assert.equal(puts(g)[0].path, '/v4/accounts/1/locations/111/reviews/r-new/reply');
  assert.deepEqual(JSON.parse(puts(g)[0].body), { comment: 'Thank you Lakshmi for visiting Sri Sai Hardware!' });

  const items = await store.reviewItems(db, conn.id, LOC);
  const by = Object.fromEntries(items.map((i) => [i.review_id, i]));
  assert.equal(by['r-new'].status, 'posted');
  assert.equal(by['r-bad'].status, 'queued');
  assert.match(by['r-bad'].reason, /No reply is set for 1-star/);
  assert.equal(by['r-bad'].stars, 1);
  assert.equal(by['r-bad'].reviewer, 'Suresh');
  assert.equal(by['r-old'], undefined, 'older than switching on: untouched');
  assert.equal(by['r-done'], undefined, 'already answered on Google: untouched');

  const refreshed = await store.getConnection(db, conn.id);
  assert.notEqual(box.open(refreshed.access_token), 'at-0', 'the expired access token was refreshed and saved');
  assert.ok(new Date(refreshed.access_expires_at) > new Date());
  assert.ok((await store.getRules(db, conn.id, LOC)).last_run_at);
});

test('running again replies to nothing twice', async (t) => {
  const { g, rule, deps } = await setup(t);
  await runRule(db, rule, deps);
  const again = await runRule(db, rule, deps);
  assert.deepEqual([again.posted, again.queued], [0, 0]);
  assert.equal(puts(g).length, 1);
});

test('with "check replies first" on, the drafted reply waits for the owner instead of posting', async (t) => {
  const { g, conn, rule, deps } = await setup(t, { review_first: true });
  const counts = await runRule(db, { ...rule, review_first: true }, deps);
  assert.deepEqual([counts.posted, counts.queued], [0, 2]);
  assert.equal(puts(g).length, 0);
  const item = (await store.reviewItems(db, conn.id, LOC)).find((i) => i.review_id === 'r-new');
  assert.deepEqual([item.status, item.reply], ['queued', 'Thank you Lakshmi for visiting Sri Sai Hardware!']);
});

test('a reply Google refuses is recorded as failed with the reason, and not retried on its own', async (t) => {
  const { g, conn, rule, deps } = await setup(t);
  g.state.failReplyFor.add('r-new');
  const first = await runRule(db, rule, deps);
  assert.equal(first.failed, 1);
  const item = (await store.reviewItems(db, conn.id, LOC)).find((i) => i.review_id === 'r-new');
  assert.equal(item.status, 'failed');
  assert.match(item.error, /Google had a problem/);
  await runRule(db, rule, deps);
  assert.equal(puts(g).length, 1);
});

test('when Google ends the connection, it is marked "connect again" and the job carries on without throwing', async (t) => {
  const { conn, rule, deps } = await setup(t, {}, { refresh: 'rt-revoked' });
  const counts = await runRule(db, rule, deps);
  assert.match(counts.error, /connect/i);
  const c = await store.getConnection(db, conn.id);
  assert.equal(c.status, 'reconnect');
  assert.match((await store.getRules(db, conn.id, LOC)).last_error, /connect/i);
  assert.deepEqual(await store.enabledRules(db), [], 'a broken connection is not polled again');
});

test('runAll goes through every switched-on rule', async (t) => {
  const { g } = await setup(t);
  const summary = await runAll(db, { api: createBusinessApi({ endpoints: g.endpoints }), tokens: createTokenSource({ db, box, creds, endpoints: g.endpoints }) });
  assert.equal(summary.rules, 1);
  assert.equal(summary.posted, 1);
});
