// The Google Business features end to end: real HTTP, real Postgres (embedded), fake Google sign-in and Business Profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startTestPostgres, freePort } = require('../helpers/pg.js');
const { startFakeOidc } = require('../helpers/fakeOidc.js');
const { startFakeBusiness } = require('../helpers/fakeBusiness.js');
const { makeJpeg } = require('../helpers/images.js');
const { startServer } = require('../../app/server.js');

const USERS = {
  alice: { sub: 'g-alice', email: 'alice@example.com', email_verified: true, name: 'Alice' },
  bob: { sub: 'g-bob', email: 'bob@example.com', email_verified: true, name: 'Bob' },
  admin: { sub: 'g-admin', email: 'admin@example.com', email_verified: true, name: 'Admin' },
};
const CALLBACK = '/oauth/callback';
const LOC = 'accounts/1/locations/111';

let pg, oidc, biz, app, origin, uploads;

test.before(async () => {
  pg = await startTestPostgres();
  oidc = await startFakeOidc(USERS);
  biz = await startFakeBusiness();
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'business-uploads-'));
  app = await startServer({
    databaseUrl: pg.url,
    host: '127.0.0.1',
    port,
    config: {
      clientId: 'cid', clientSecret: 'csecret', redirectUri: `${origin}${CALLBACK}`, adminEmail: 'admin@example.com',
      endpoints: oidc.endpoints, businessEndpoints: biz.endpoints, uploadsDir: uploads,
      tokenKey: 'test-only-token-key-0123456789', autoReplyMinutes: 0,
    },
  });
});

test.after(async () => {
  await app?.close();
  await biz?.close();
  await oidc?.close();
  await pg?.stop();
  fs.rmSync(uploads, { recursive: true, force: true });
});

// ---------- helpers ----------

const cookieFrom = (res, name) => {
  for (const c of res.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c.split(';')[0];
  return null;
};

async function login(key) {
  const start = await fetch(`${origin}/auth/google`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const res = await fetch(`${origin}${CALLBACK}?code=code-${key}&state=${state}`, { redirect: 'manual', headers: { cookie: cookieFrom(start, 'oauth_state') } });
  assert.equal(res.status, 302);
  return cookieFrom(res, 'sid');
}

async function connect(sid, code = 'biz-code', asSid = sid) {
  const start = await fetch(`${origin}/business/connect`, { redirect: 'manual', headers: { cookie: sid } });
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get('location'));
  const state = to.searchParams.get('state');
  const res = await fetch(`${origin}${CALLBACK}?code=${code}&state=${state}`, {
    redirect: 'manual', headers: { cookie: `${asSid}; ${cookieFrom(start, 'oauth_state')}` },
  });
  return { to, res, text: await res.text() };
}

async function api(method, url, { cookie, body } = {}) {
  const headers = { origin };
  if (cookie) headers.cookie = cookie;
  let payload = body;
  if (body && !(body instanceof FormData)) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${origin}${url}`, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const q = (o) => new URLSearchParams(o).toString();

let alice, bob, admin, connId;

test('connecting asks Google to manage the Business Profile with lasting access, then lists the businesses', async () => {
  alice = await login('alice');
  bob = await login('bob');
  admin = await login('admin');

  const anon = await fetch(`${origin}/business/connect`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location'), /^\/auth\/google\?next=%2Fbusiness/);

  const { to, res } = await connect(alice);
  assert.match(to.searchParams.get('scope'), /business\.manage/);
  assert.equal(to.searchParams.get('access_type'), 'offline');
  assert.match(to.searchParams.get('prompt'), /consent/);
  assert.equal(to.searchParams.get('redirect_uri'), `${origin}${CALLBACK}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/business?connected=1');

  const page = await api('GET', '/api/business', { cookie: alice });
  assert.equal(page.status, 200);
  assert.equal(page.json.connections.length, 1);
  assert.deepEqual(
    { email: page.json.connections[0].email, status: page.json.connections[0].status },
    { email: 'owner@example.com', status: 'ok' },
  );
  assert.equal(page.json.connections[0].refresh_token, undefined, 'tokens never leave the server');
  connId = page.json.connections[0].id;
  // the accounts a new business can be added to (an account with no business yet still counts)
  assert.deepEqual(page.json.accounts, [{ connection: connId, name: 'accounts/1', accountName: 'Ravi Kumar' }]);
  assert.equal(page.json.locations.length, 1);
  assert.deepEqual([page.json.locations[0].name, page.json.locations[0].title, page.json.locations[0].connection], [LOC, 'Sri Sai Hardware', connId]);

  const row = (await api('GET', '/api/business', { cookie: alice })).json;
  assert.equal(row.ready, true);
});

test("a connection belongs to the person who made it; nobody else can use or see it", async () => {
  assert.equal((await api('GET', '/api/business', { cookie: bob })).json.connections.length, 0);
  assert.equal((await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: bob })).status, 404);
  assert.equal((await api('DELETE', `/api/business/connections/${connId}`, { cookie: bob })).status, 404);

  // a connect started by bob cannot be finished in alice's browser session
  const crossed = await connect(bob, 'biz-code', alice);
  assert.equal(crossed.res.status, 403);
  assert.match(crossed.text, /different LaneMap account/);
});

test('if the "manage your business" box is not ticked, it says so', async () => {
  const { res, text } = await connect(bob, 'no-scope');
  assert.equal(res.status, 403);
  assert.match(text, /tick the box/);
});

test('reviews: listed with stars as numbers; a reply written by hand is posted and recorded, and deleting it makes the review unanswered again', async () => {
  const r = await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: alice });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 4);
  const bad = r.json.reviews.find((x) => x.id === 'r-bad');
  assert.deepEqual([bad.stars, bad.reviewer, bad.comment, bad.reply], [1, 'Suresh', 'Closed early', null]);

  const sent = await api('POST', '/api/business/reviews/reply', { cookie: alice, body: { connection: connId, location: LOC, review: 'r-bad', reply: 'Sorry Suresh, we now open till 9 pm.' } });
  assert.equal(sent.status, 200);
  assert.equal(biz.state.reviews[LOC].find((x) => x.reviewId === 'r-bad').reviewReply.comment, 'Sorry Suresh, we now open till 9 pm.');
  const listed = await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: alice });
  const answered = listed.json.reviews.find((x) => x.id === 'r-bad');
  assert.deepEqual([answered.reply, answered.handled], ['Sorry Suresh, we now open till 9 pm.', 'posted']);
  assert.match((await api('POST', '/api/business/reviews/reply', { cookie: alice, body: { connection: connId, location: LOC, review: 'r-bad', reply: ' ' } })).json.error, /Write/);
  assert.equal((await api('POST', '/api/business/reviews/reply', { cookie: alice, body: { connection: connId, location: LOC, review: '../../x', reply: 'Hi' } })).status, 400);

  const removed = await api('DELETE', `/api/business/reviews/reply?${q({ connection: connId, location: LOC, review: 'r-bad' })}`, { cookie: alice });
  assert.equal(removed.status, 204);
  assert.equal(biz.state.reviews[LOC].find((x) => x.reviewId === 'r-bad').reviewReply, undefined);
  const again = (await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: alice })).json.reviews.find((x) => x.id === 'r-bad');
  assert.deepEqual([again.reply, again.handled], [null, null]);
});

test('auto-reply rules by star: save, run now with "check first", then approve (edited) or skip from the queue', async () => {
  const empty = await api('GET', `/api/business/rules?${q({ connection: connId, location: LOC })}`, { cookie: alice });
  assert.equal(empty.status, 200);
  assert.equal(empty.json.rules.enabled, false);

  const bad = await api('PUT', '/api/business/rules', { cookie: alice, body: { connection: connId, location: LOC, business: 'Sri Sai Hardware', mode: 'per_star', enabled: true, templates: {} } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.errors.templates, /at least one/);

  const saved = await api('PUT', '/api/business/rules', {
    cookie: alice,
    body: {
      connection: connId, location: LOC, business: 'Sri Sai Hardware', mode: 'per_star', enabled: true, review_first: true, reply_older: true,
      templates: { 1: 'Sorry {first_name}, please call us.', 3: 'Thanks {first_name}', 4: 'Thanks {first_name}', 5: 'Thank you {first_name} for visiting {business}!' },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.rules.enabled, true);
  assert.ok(saved.json.rules.enabled_at);

  const run = await api('POST', '/api/business/rules/run', { cookie: alice, body: { connection: connId, location: LOC } });
  assert.equal(run.status, 200);
  assert.equal(run.json.posted, 0);
  assert.equal(run.json.queued, 3, 'r-new, r-bad (now unanswered again) and the older r-old, since older ones are allowed');

  const list = await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: alice });
  const queued = list.json.queue;
  assert.equal(queued.length, 3);
  const fresh = queued.find((i) => i.review_id === 'r-new');
  assert.equal(fresh.reply, 'Thank you Lakshmi for visiting Sri Sai Hardware!');
  assert.equal(list.json.reviews.find((x) => x.id === 'r-new').handled, 'queued');

  const approved = await api('POST', `/api/business/queue/${fresh.id}/approve`, { cookie: alice, body: { reply: 'Thank you Lakshmi! See you again.' } });
  assert.equal(approved.status, 200);
  assert.equal(biz.state.reviews[LOC].find((x) => x.reviewId === 'r-new').reviewReply.comment, 'Thank you Lakshmi! See you again.');
  assert.equal((await api('POST', `/api/business/queue/${fresh.id}/approve`, { cookie: alice, body: {} })).status, 409, 'not twice');

  const old = queued.find((i) => i.review_id === 'r-old');
  assert.equal((await api('POST', `/api/business/queue/${old.id}/skip`, { cookie: alice })).status, 200);
  assert.equal((await api('POST', `/api/business/queue/${old.id}/approve`, { cookie: bob, body: {} })).status, 404);

  const after = await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: alice });
  assert.deepEqual(after.json.queue.map((i) => i.review_id), ['r-bad']);
});

test('offers and updates: checked, posted to Google, listed and deleted', async () => {
  const invalid = await api('POST', '/api/business/posts', { cookie: alice, body: { connection: connId, location: LOC, kind: 'offer', summary: 'x' } });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.json.errors.title && invalid.json.errors.start_date);

  const offer = await api('POST', '/api/business/posts', {
    cookie: alice,
    body: { connection: connId, location: LOC, kind: 'offer', title: 'Diwali 20% off', summary: '20% off on all paints', start_date: '2099-01-01', end_date: '2099-01-10', coupon: 'DIWALI20' },
  });
  assert.equal(offer.status, 201);
  assert.equal(offer.json.post.topicType, 'OFFER');
  const update = await api('POST', '/api/business/posts', { cookie: alice, body: { connection: connId, location: LOC, kind: 'update', summary: 'Open this Sunday', button: 'CALL' } });
  assert.equal(update.status, 201);

  const posts = await api('GET', `/api/business/posts?${q({ connection: connId, location: LOC })}`, { cookie: alice });
  assert.deepEqual(posts.json.posts.map((p) => p.topicType), ['OFFER', 'STANDARD']);
  const del = await api('DELETE', `/api/business/posts?${q({ connection: connId, name: offer.json.post.name })}`, { cookie: alice });
  assert.equal(del.status, 204);
  assert.equal((await api('GET', `/api/business/posts?${q({ connection: connId, location: LOC })}`, { cookie: alice })).json.posts.length, 1);
});

test('an approved LaneMap shop can be put on Google Maps, then verified with the code Google sends', async () => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ type: 'shop', title: 'Lakshmi Tiffins', lat: '16.51', lng: '80.63', address_line: '5-2-1, Eluru Road', city: 'Vijayawada', pincode: '520002', phone: '98765 43210', description: 'Idli and dosa.' })) f.append(k, v);
  f.append('photos', new Blob([makeJpeg()], { type: 'image/jpeg' }), 'p.jpg');
  const listing = (await api('POST', '/api/listings', { cookie: alice, body: f })).json.listing;

  const body = { connection: connId, account: 'accounts/1', category: 'categories/gcid:grocery_store', state: 'Andhra Pradesh' };
  const early = await api('POST', `/api/listings/${listing.id}/google`, { cookie: alice, body });
  assert.equal(early.status, 409);
  assert.match(early.json.error, /approved/);

  assert.equal((await api('POST', `/api/admin/listings/${listing.id}/approve`, { cookie: admin })).status, 200);
  assert.equal((await api('POST', `/api/listings/${listing.id}/google`, { cookie: bob, body })).status, 404);

  const cats = await api('GET', `/api/business/categories?${q({ connection: connId, q: 'groc' })}`, { cookie: alice });
  assert.deepEqual(cats.json.categories.map((c) => c.displayName), ['Grocery store']);

  const made = await api('POST', `/api/listings/${listing.id}/google`, { cookie: alice, body });
  assert.equal(made.status, 201);
  assert.match(made.json.location.name, /^accounts\/1\/locations\/9\d+$/);
  const sent = JSON.parse(biz.requests.find((r) => r.method === 'POST' && r.path === '/info/v1/accounts/1/locations' && r.query.validateOnly !== 'true').body);
  assert.equal(sent.title, 'Lakshmi Tiffins');
  assert.deepEqual(sent.latlng, { latitude: 16.51, longitude: 80.63 });
  assert.equal((await api('GET', '/api/my/listings', { cookie: alice })).json.listings.find((l) => l.id === listing.id).google_location, made.json.location.name);
  assert.equal((await api('POST', `/api/listings/${listing.id}/google`, { cookie: alice, body })).status, 409, 'only once');

  const where = { connection: connId, location: made.json.location.name };
  let v = await api('GET', `/api/business/verification?${q(where)}`, { cookie: alice });
  assert.equal(v.json.state, 'unverified');
  assert.deepEqual(v.json.options.map((o) => o.method), ['SMS', 'ADDRESS']);

  const started = await api('POST', '/api/business/verification/start', { cookie: alice, body: { ...where, method: 'SMS' } });
  assert.equal(started.status, 200);
  v = await api('GET', `/api/business/verification?${q(where)}`, { cookie: alice });
  assert.equal(v.json.state, 'pending');
  assert.match((await api('POST', '/api/business/verification/complete', { cookie: alice, body: { ...where, verification: v.json.pending.name, pin: '99999' } })).json.error, /PIN is not correct/);
  assert.equal((await api('POST', '/api/business/verification/complete', { cookie: alice, body: { ...where, verification: v.json.pending.name, pin: '12345' } })).status, 200);
  assert.equal((await api('GET', `/api/business/verification?${q(where)}`, { cookie: alice })).json.state, 'verified');
});

test('disconnecting removes the connection and its saved tokens', async () => {
  assert.equal((await api('DELETE', `/api/business/connections/${connId}`, { cookie: alice })).status, 204);
  assert.equal((await api('GET', '/api/business', { cookie: alice })).json.connections.length, 0);
  assert.equal((await api('GET', `/api/business/reviews?${q({ connection: connId, location: LOC })}`, { cookie: alice })).status, 404);
});
