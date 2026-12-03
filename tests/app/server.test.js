// The listings app end to end: real HTTP, real Postgres (embedded), fake Google sign-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startTestPostgres, freePort } = require('../helpers/pg.js');
const { startFakeOidc } = require('../helpers/fakeOidc.js');
const { makeJpeg, makePng } = require('../helpers/images.js');
const { readGps } = require('../../app/public/js/exif-gps.js');
const { Pool } = require('pg');
const { startServer } = require('../../app/server.js');
const { importPhotos } = require('../../app/import-photos.js');

const USERS = {
  alice: { sub: 'g-alice', email: 'alice@example.com', email_verified: true, name: 'Alice', picture: 'https://lh3.googleusercontent.com/a/alice' },
  bob: { sub: 'g-bob', email: 'bob@example.com', email_verified: true, name: 'Bob' },
  admin: { sub: 'g-admin', email: 'Admin@Example.com', email_verified: true, name: 'The Admin' },
  unverified: { sub: 'g-unv', email: 'unv@example.com', email_verified: false, name: 'Unverified' },
};
const CALLBACK = '/oauth/google/callback';

let pg, oidc, app, origin, uploads, sql;

test.before(async () => {
  pg = await startTestPostgres();
  oidc = await startFakeOidc(USERS);
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'listings-uploads-'));
  sql = new Pool({ connectionString: pg.url, max: 2 });
  app = await startServer({
    databaseUrl: pg.url,
    host: '127.0.0.1',
    port,
    config: {
      clientId: 'cid', clientSecret: 'csecret', redirectUri: `${origin}${CALLBACK}`,
      adminEmail: 'admin@example.com', endpoints: oidc.endpoints, uploadsDir: uploads,
    },
  });
});

test.after(async () => {
  await app?.close();
  await sql?.end();
  await oidc?.close();
  await pg?.stop();
  fs.rmSync(uploads, { recursive: true, force: true });
});

// ---------- helpers ----------

const cookieFrom = (res, name) => {
  for (const c of res.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c.split(';')[0];
  return null;
};

async function startLogin(next = '/') {
  const res = await fetch(`${origin}/auth/google?next=${encodeURIComponent(next)}`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get('location'));
  return { to, state: to.searchParams.get('state'), stateCookie: cookieFrom(res, 'oauth_state') };
}

async function finishLogin({ state, stateCookie }, key) {
  return fetch(`${origin}${CALLBACK}?code=code-${key}&state=${state}`, { redirect: 'manual', headers: stateCookie ? { cookie: stateCookie } : {} });
}

async function login(key, next = '/') {
  const res = await finishLogin(await startLogin(next), key);
  assert.equal(res.status, 302, `login ${key}`);
  const sid = cookieFrom(res, 'sid');
  assert.ok(sid, 'session cookie');
  return sid;
}

async function api(method, url, { cookie, body, sendOrigin = origin } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (sendOrigin) headers.origin = sendOrigin;
  let payload = body;
  if (body && !(body instanceof FormData)) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${origin}${url}`, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

const SHOP = {
  type: 'shop', title: 'Sri Sai Hardware', lat: '16.5062', lng: '80.648', address_line: '12-3-45, Test Road',
  landmark: 'Opp. SBI ATM', city: 'Vijayawada', pincode: '520001', phone: '98765 43210', category: 'Hardware store',
};
const HOME = { type: 'home', title: '2BHK near Benz Circle', lat: '16.4985', lng: '80.6560', address_line: '40-1-5, MG Road', city: 'Vijayawada', rent: '12,000', bedrooms: '2' };

function form(fields, photos = [makeJpeg({ gps: { lat: 16.5062, lng: 80.648 }, comment: true })], extra = {}) {
  const f = new FormData();
  for (const [k, v] of Object.entries({ ...fields, ...extra })) f.append(k, v);
  photos.forEach((p, i) => f.append('photos', new Blob([p.data || p], { type: p.type || 'image/jpeg' }), p.name || `photo${i}.jpg`));
  return f;
}

// Photos live in Postgres (Vercel keeps no files); the uploads folder only serves photos an older version saved there.
const storedPhotos = async () => (await sql.query('SELECT id, file, data FROM listing_photos ORDER BY id')).rows;
const filesOnDisk = () => fs.readdirSync(uploads);

// ---------- tests ----------

test('pages and the public map data need no sign-in; security headers are set', async () => {
  const page = await fetch(`${origin}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /tile\.openstreetmap\.org/);
  assert.match(csp, /nominatim\.openstreetmap\.org/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  for (const p of ['/post', '/mine', '/admin']) assert.equal((await fetch(`${origin}${p}`)).status, 200, p);

  const me = await api('GET', '/api/me');
  assert.equal(me.json.user, null);
  assert.equal(me.json.app.tileUrl, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  assert.deepEqual((await api('GET', '/api/listings')).json.listings, []);
});

test('Google sign-in asks only for name and email, uses state + PKCE, and returns you where you were', async () => {
  const start = await startLogin('/post');
  const q = start.to.searchParams;
  assert.equal(start.to.origin + start.to.pathname, oidc.endpoints.auth);
  assert.equal(q.get('client_id'), 'cid');
  assert.equal(q.get('redirect_uri'), `${origin}${CALLBACK}`);
  assert.equal(q.get('scope'), 'openid email profile');
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.ok(start.state && start.state.length >= 32);
  assert.ok(start.stateCookie);

  const done = await finishLogin(start, 'alice');
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), '/post');
  const sidHeader = done.headers.getSetCookie().find((c) => c.startsWith('sid='));
  assert.match(sidHeader, /HttpOnly/i);
  assert.match(sidHeader, /SameSite=Lax/i);

  const tokenReq = oidc.tokenRequests.at(-1);
  assert.equal(crypto.createHash('sha256').update(tokenReq.code_verifier).digest('base64url'), q.get('code_challenge'));
  assert.equal(tokenReq.redirect_uri, `${origin}${CALLBACK}`);

  const me = await api('GET', '/api/me', { cookie: cookieFrom(done, 'sid') });
  assert.deepEqual(
    { name: me.json.user.name, email: me.json.user.email, isAdmin: me.json.user.isAdmin },
    { name: 'Alice', email: 'alice@example.com', isAdmin: false }
  );
});

test('sign-in refuses a wrong state, a missing state cookie and an unverified email; never redirects off-site', async () => {
  const s1 = await startLogin();
  assert.equal((await finishLogin({ ...s1, state: 'x'.repeat(43) }, 'alice')).status, 400);
  const s2 = await startLogin();
  assert.equal((await finishLogin({ ...s2, stateCookie: null }, 'alice')).status, 400);
  const s3 = await startLogin();
  const unv = await finishLogin(s3, 'unverified');
  assert.equal(unv.status, 403);
  assert.equal(cookieFrom(unv, 'sid'), null);

  for (const next of ['//evil.example/x', 'https://evil.example/', '/\\evil.example']) {
    const res = await finishLogin(await startLogin(next), 'alice');
    assert.equal(res.headers.get('location'), '/', next);
  }
  const cancelled = await fetch(`${origin}${CALLBACK}?error=access_denied&state=${(await startLogin()).state}`, { redirect: 'manual' });
  assert.equal(cancelled.status, 302);
  assert.equal(cancelled.headers.get('location'), '/?signin=cancelled');
});

test('posting needs sign-in and must come from the app itself', async () => {
  const alice = await login('alice');
  assert.equal((await api('POST', '/api/listings', { body: form(SHOP) })).status, 401);
  assert.equal((await api('POST', '/api/listings', { cookie: alice, body: form(SHOP), sendOrigin: 'https://evil.example' })).status, 403);
  assert.equal((await api('POST', '/api/listings', { cookie: alice, body: form(SHOP), sendOrigin: null })).status, 403);
  assert.deepEqual(await storedPhotos(), []);
  assert.deepEqual(filesOnDisk(), []);
});

let aliceShopId;

test('a new listing waits for review; its photo is cleaned and private until approved', async () => {
  const alice = await login('alice');
  const bob = await login('bob');
  const res = await api('POST', '/api/listings', { cookie: alice, body: form(SHOP) });
  assert.equal(res.status, 201, res.text);
  const l = res.json.listing;
  aliceShopId = l.id;
  assert.equal(l.status, 'pending');
  assert.equal(l.title, 'Sri Sai Hardware');
  assert.equal(l.phone, '9876543210');
  assert.equal(l.photos.length, 1);

  const stored = await storedPhotos();
  assert.equal(stored.length, 1);
  assert.deepEqual(filesOnDisk(), [], 'nothing is written to disk');
  assert.match(stored[0].file, /^[0-9a-f]{32}\.jpg$/);
  const saved = stored[0].data;
  assert.equal(readGps(saved), null);
  assert.ok(!saved.includes('Test Road'));

  assert.deepEqual((await api('GET', '/api/listings')).json.listings, []);
  const mine = (await api('GET', '/api/my/listings', { cookie: alice })).json.listings;
  assert.deepEqual(mine.map((x) => [x.id, x.status]), [[l.id, 'pending']]);
  assert.deepEqual((await api('GET', '/api/my/listings', { cookie: bob })).json.listings, []);

  const photo = l.photos[0].url;
  assert.equal((await fetch(`${origin}${photo}`)).status, 404);
  assert.equal((await fetch(`${origin}${photo}`, { headers: { cookie: bob } })).status, 404);
  const own = await fetch(`${origin}${photo}`, { headers: { cookie: alice } });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'image/jpeg');
  assert.equal((await api('GET', `/api/listings/${l.id}`)).status, 404);
  assert.equal((await api('GET', `/api/listings/${l.id}`, { cookie: alice })).json.listing.status, 'pending');
});

test('wrong input comes back as a message per field, and nothing is saved', async () => {
  const alice = await login('alice');
  const before = (await storedPhotos()).length;
  const empty = await api('POST', '/api/listings', { cookie: alice, body: form({}) });
  assert.equal(empty.status, 400);
  assert.deepEqual(Object.keys(empty.json.errors).sort(), ['address_line', 'city', 'location', 'title', 'type']);

  const noPhoto = await api('POST', '/api/listings', { cookie: alice, body: form(SHOP, []) });
  assert.match(noPhoto.json.errors.photos, /at least one photo/);
  const gif = await api('POST', '/api/listings', { cookie: alice, body: form(SHOP, [{ data: Buffer.from('GIF89a....'), type: 'image/gif', name: 'x.gif' }]) });
  assert.match(gif.json.errors.photos, /JPG or PNG/);
  const six = await api('POST', '/api/listings', { cookie: alice, body: form(SHOP, Array(6).fill(makeJpeg())) });
  assert.equal(six.status, 400);
  assert.match(six.json.errors.photos, /up to 5/);
  const png = await api('POST', '/api/listings', { cookie: alice, body: form(HOME, [{ data: makePng({ text: true }), type: 'image/png', name: 'h.png' }], { rent: '' }) });
  assert.match(png.json.errors.rent, /monthly rent/);

  assert.equal((await storedPhotos()).length, before);
  assert.equal((await api('GET', '/api/my/listings', { cookie: alice })).json.listings.length, 1);
});

test('only the admin reviews; approving puts it on the public map without the owner details', async () => {
  const alice = await login('alice');
  assert.equal((await api('GET', '/api/admin/listings', { cookie: alice })).status, 403);
  assert.equal((await api('POST', `/api/admin/listings/${aliceShopId}/approve`, { cookie: alice })).status, 403);

  const admin = await login('admin');
  assert.equal((await api('GET', '/api/me', { cookie: admin })).json.user.isAdmin, true);
  const queue = (await api('GET', '/api/admin/listings?status=pending', { cookie: admin })).json.listings;
  assert.deepEqual(queue.map((x) => [x.id, x.owner.email]), [[aliceShopId, 'alice@example.com']]);

  const ok = await api('POST', `/api/admin/listings/${aliceShopId}/approve`, { cookie: admin });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.listing.status, 'approved');
  assert.equal((await api('POST', `/api/admin/listings/${aliceShopId}/approve`, { cookie: admin })).status, 409);

  const pub = (await api('GET', '/api/listings')).json.listings;
  assert.deepEqual(pub.map((x) => x.id), [aliceShopId]);
  assert.equal(pub[0].owner, undefined);
  assert.ok(!JSON.stringify(pub).includes('alice@example.com'));
  assert.equal((await fetch(`${origin}${pub[0].photos[0].url}`)).status, 200);
  assert.equal((await api('GET', `/api/listings/${aliceShopId}`)).json.listing.title, 'Sri Sai Hardware');
});

test('rejecting needs a reason the owner can read; editing sends it back for review', async () => {
  const alice = await login('alice');
  const admin = await login('admin');
  const home = (await api('POST', '/api/listings', { cookie: alice, body: form(HOME) })).json.listing;

  assert.equal((await api('POST', `/api/admin/listings/${home.id}/reject`, { cookie: admin, body: {} })).status, 400);
  const rej = await api('POST', `/api/admin/listings/${home.id}/reject`, { cookie: admin, body: { reason: 'The photo is blurry. Add a clear photo of the front.' } });
  assert.equal(rej.status, 200);
  const mine = (await api('GET', '/api/my/listings', { cookie: alice })).json.listings.find((x) => x.id === home.id);
  assert.equal(mine.status, 'rejected');
  assert.match(mine.reject_reason, /blurry/);

  const edited = await api('PUT', `/api/listings/${home.id}`, {
    cookie: alice,
    body: form({ ...HOME, title: '2BHK flat near Benz Circle', keep_photos: String(home.photos[0].id) }, [makeJpeg()]),
  });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.listing.status, 'pending');
  assert.equal(edited.json.listing.reject_reason, null);
  assert.equal(edited.json.listing.title, '2BHK flat near Benz Circle');
  assert.equal(edited.json.listing.photos.length, 2);

  // editing a live listing takes it off the map until it is approved again
  const live = await api('PUT', `/api/listings/${aliceShopId}`, { cookie: alice, body: form({ ...SHOP, keep_photos: '' }) });
  assert.equal(live.json.listing.status, 'pending');
  assert.deepEqual((await api('GET', '/api/listings')).json.listings, []);

  // the admin can take a live listing down, with a reason
  await api('POST', `/api/admin/listings/${aliceShopId}/approve`, { cookie: admin });
  const down = await api('POST', `/api/admin/listings/${aliceShopId}/reject`, { cookie: admin, body: { reason: 'The shop has closed.' } });
  assert.equal(down.json.listing.status, 'rejected');
  assert.deepEqual((await api('GET', '/api/listings')).json.listings, []);
});

test('nobody can edit or delete someone else\'s listing; deleting removes the photos', async () => {
  const alice = await login('alice');
  const bob = await login('bob');
  const admin = await login('admin');
  assert.equal((await api('PUT', `/api/listings/${aliceShopId}`, { cookie: bob, body: form(SHOP) })).status, 404);
  assert.equal((await api('DELETE', `/api/listings/${aliceShopId}`, { cookie: bob })).status, 404);

  const shop = (await api('GET', `/api/listings/${aliceShopId}`, { cookie: alice })).json.listing;
  const before = (await storedPhotos()).length;
  assert.equal((await api('DELETE', `/api/listings/${aliceShopId}`, { cookie: alice })).status, 204);
  assert.equal((await storedPhotos()).length, before - shop.photos.length);
  assert.equal((await fetch(`${origin}${shop.photos[0].url}`, { headers: { cookie: alice } })).status, 404);

  const bobs = (await api('POST', '/api/listings', { cookie: bob, body: form({ ...SHOP, title: 'Bob Tea Stall', type: 'other', category: 'Tea stall' }) })).json.listing;
  assert.equal((await api('DELETE', `/api/listings/${bobs.id}`, { cookie: admin })).status, 204);
});

test('the public map can be filtered by kind of place', async () => {
  const alice = await login('alice');
  const admin = await login('admin');
  const shop = (await api('POST', '/api/listings', { cookie: alice, body: form(SHOP) })).json.listing;
  const home = (await api('POST', '/api/listings', { cookie: alice, body: form(HOME) })).json.listing;
  for (const l of [shop, home]) await api('POST', `/api/admin/listings/${l.id}/approve`, { cookie: admin });
  const homes = (await api('GET', '/api/listings?type=home')).json.listings;
  assert.ok(homes.length >= 1 && homes.every((x) => x.type === 'home'));
  assert.equal(homes.find((x) => x.id === home.id).rent, 12000);
  assert.equal((await api('GET', '/api/listings?type=car')).status, 400);
});

test('will not start on a port another program already answers on, even one listening on every address', async () => {
  // e.g. a FastAPI dev server on 0.0.0.0:8000. On Windows a second program can still bind 127.0.0.1:8000
  // and would silently take localhost traffic away from it.
  const net = require('node:net');
  const other = net.createServer((s) => { s.on('error', () => {}); s.end('another app'); });
  const port = await freePort();
  await new Promise((r) => other.listen(port, '0.0.0.0', r));
  let started = null;
  let error = null;
  try {
    started = await startServer({
      databaseUrl: pg.url, port,
      config: { clientId: 'cid', clientSecret: 'csecret', redirectUri: `http://localhost:${port}${CALLBACK}`, uploadsDir: uploads },
    });
  } catch (e) {
    error = e;
  } finally {
    await started?.close();
    await new Promise((r) => other.close(r));
  }
  assert.match(error?.message || 'it started anyway', /port \d+ is busy/);
});

test('a photo an older version saved as a file still shows, and the importer moves it into the database', async () => {
  const alice = await login('alice');
  const l = (await api('POST', '/api/listings', { cookie: alice, body: form({ ...SHOP, title: 'Old Photo Shop' }) })).json.listing;
  const [{ id, file, data }] = (await sql.query('SELECT id, file, data FROM listing_photos WHERE listing_id = $1', [l.id])).rows;
  // what an older LaneMap left behind: the bytes in the uploads folder, nothing in the row
  fs.writeFileSync(path.join(uploads, file), data);
  await sql.query('UPDATE listing_photos SET data = NULL WHERE id = $1', [id]);
  const photo = async () => {
    const r = await fetch(`${origin}${l.photos[0].url}`, { headers: { cookie: alice } });
    return { status: r.status, type: r.headers.get('content-type'), bytes: Buffer.from(await r.arrayBuffer()) };
  };
  let got = await photo();
  assert.equal(got.status, 200);
  assert.ok(got.bytes.equals(data));

  assert.deepEqual(await importPhotos(sql, uploads), { imported: 1, missing: [] });
  fs.rmSync(path.join(uploads, file));
  got = await photo();
  assert.equal(got.status, 200);
  assert.equal(got.type, 'image/jpeg');
  assert.ok(got.bytes.equals(data));
  assert.deepEqual(await importPhotos(sql, uploads), { imported: 0, missing: [] }, 'running it again changes nothing');

  await sql.query('UPDATE listing_photos SET data = NULL WHERE id = $1', [id]);
  assert.deepEqual(await importPhotos(sql, uploads), { imported: 0, missing: [file] }, 'a lost file is named, not fatal');
  assert.equal((await api('DELETE', `/api/listings/${l.id}`, { cookie: alice })).status, 204);
});

test('signing out ends the session', async () => {
  const alice = await login('alice');
  assert.equal((await api('POST', '/auth/logout', { cookie: alice })).status, 204);
  assert.equal((await api('GET', '/api/me', { cookie: alice })).json.user, null);
  assert.equal((await api('POST', '/api/listings', { cookie: alice, body: form(SHOP) })).status, 401);
});
