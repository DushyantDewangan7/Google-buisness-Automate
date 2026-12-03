const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeBusiness } = require('../helpers/fakeBusiness.js');
const { createBusinessApi, BusinessApiError, toV4, locationFromListing, verificationSummary } = require('../../app/business.js');

const TOKEN = 'at-1';

test('toV4 nests a location under its account; anything malformed is refused', () => {
  assert.equal(toV4('accounts/1', 'locations/111'), 'accounts/1/locations/111');
  assert.throws(() => toV4('accounts/1', 'locations/../x'), BusinessApiError);
  assert.throws(() => toV4('nope', 'locations/1'), BusinessApiError);
});

test('lists every location of every account, each with its full accounts/…/locations/… name', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const locs = await api.listLocations(TOKEN);
  assert.equal(locs.length, 1);
  assert.equal(locs[0].name, 'accounts/1/locations/111');
  assert.equal(locs[0].title, 'Sri Sai Hardware');
  assert.equal(locs[0].account, 'accounts/1');
  assert.equal(locs[0].accountName, 'Ravi Kumar');
  assert.match(locs[0].address, /GS Raju Road.*Vijayawada.*520001/);
  assert.equal(locs[0].mapsUri, 'https://maps.google.com/?cid=111');
  const call = g.requests.find((r) => r.path === '/info/v1/accounts/1/locations');
  assert.match(call.query.readMask, /title/);
});

test('searches Google categories by name for India', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const cats = await api.searchCategories(TOKEN, 'hardware');
  assert.deepEqual(cats, [{ name: 'categories/gcid:hardware_store', displayName: 'Hardware store' }]);
  const call = g.requests.find((r) => r.path === '/info/v1/categories');
  assert.equal(call.query.regionCode, 'IN');
  // Google accepts only `displayName` (capital N); several words must be in quotes
  assert.equal(call.query.filter, 'displayName="hardware"');
  assert.deepEqual(await api.searchCategories(TOKEN, 'hardware store'), [{ name: 'categories/gcid:hardware_store', displayName: 'Hardware store' }]);
  assert.equal(g.requests.filter((r) => r.path === '/info/v1/categories')[1].query.filter, 'displayName="hardware store"');
});

test('a phrase Google does not know is searched word by word, so a LaneMap category still finds Google ones', async (t) => {
  // LaneMap categories are free text ("Hardware, paints and pipes", "Funtion hall"); Google matches the whole phrase
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  assert.deepEqual((await api.searchCategories(TOKEN, 'Hardware, paints and pipes')).map((c) => c.displayName), ['Hardware store', 'Paint store']);
  assert.deepEqual((await api.searchCategories(TOKEN, 'Funtion hall')).map((c) => c.displayName), ['Banquet hall']);
  const filters = g.requests.filter((r) => r.path === '/info/v1/categories').map((r) => r.query.filter);
  assert.ok(!filters.includes('displayName="and"'), 'little words like "and" are not searched');
  assert.ok(filters.includes('displayName="paint"'), 'a plural is searched as its singular: Google has "Paint store", not "Paints"');
});

test('a common word puts the exact category first, even when Google lists it pages deep', async (t) => {
  // Google lists matches alphabetically, 100 a page: "Restaurant" comes after every "… restaurant" (#296 of 399 for India)
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const cats = await api.searchCategories(TOKEN, 'Restaurant');
  assert.deepEqual(cats.slice(0, 3).map((c) => c.displayName), ['Restaurant', 'Restaurant supply store', 'Cuisine 000 restaurant']);
  assert.equal(cats.length, 20);
  const calls = g.requests.filter((r) => r.path === '/info/v1/categories');
  assert.equal(calls.length, 2, 'stops reading pages once the exact name is found');
  assert.equal(calls[1].query.pageToken, '100');
});

test('builds a Google location from an approved LaneMap shop and creates it', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const listing = {
    title: 'Sri Sai Hardware', lat: 16.5193, lng: 80.6305, address_line: '27-14-5, GS Raju Road', landmark: 'Opposite Babai Hotel',
    city: 'Vijayawada', pincode: '520001', phone: '9876543210', description: 'Paints and pipes.', type: 'shop',
  };
  const body = locationFromListing(listing, { category: 'categories/gcid:hardware_store', state: 'Andhra Pradesh' });
  assert.deepEqual(body, {
    title: 'Sri Sai Hardware',
    languageCode: 'en',
    storefrontAddress: { regionCode: 'IN', languageCode: 'en', postalCode: '520001', administrativeArea: 'Andhra Pradesh', locality: 'Vijayawada', addressLines: ['27-14-5, GS Raju Road', 'Opposite Babai Hotel'] },
    latlng: { latitude: 16.5193, longitude: 80.6305 },
    phoneNumbers: { primaryPhone: '+91 98765 43210' },
    categories: { primaryCategory: { name: 'categories/gcid:hardware_store' } },
    profile: { description: 'Paints and pipes.' },
  });
  const created = await api.createLocation(TOKEN, 'accounts/1', body, { requestId: 'lanemap-7' });
  assert.equal(created.name, 'accounts/1/locations/91');
  const call = g.requests.find((r) => r.method === 'POST' && r.path === '/info/v1/accounts/1/locations');
  assert.equal(call.query.requestId, 'lanemap-7');
  assert.equal(JSON.parse(call.body).title, 'Sri Sai Hardware');
});

test("Google's field errors on create come back in plain words", async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  await assert.rejects(api.createLocation(TOKEN, 'accounts/1', { title: 'x' }), (e) => e instanceof BusinessApiError && /Primary category is required/.test(e.message) && e.status === 400);
});

test('verification: state, options, start by SMS, finish with the PIN', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const created = await api.createLocation(TOKEN, 'accounts/1', { title: 'New Shop', categories: { primaryCategory: { name: 'categories/gcid:paint_store' } } });

  let v = await api.verification(TOKEN, created.name);
  assert.equal(verificationSummary(v).state, 'unverified');
  const options = await api.verificationOptions(TOKEN, created.name);
  assert.deepEqual(options.map((o) => o.verificationMethod), ['SMS', 'ADDRESS']);

  const started = await api.startVerification(TOKEN, created.name, { method: 'SMS', phoneNumber: '+91 98765 43210' });
  assert.equal(started.state, 'PENDING');
  v = await api.verification(TOKEN, created.name);
  assert.equal(verificationSummary(v).state, 'pending');
  assert.deepEqual(JSON.parse(g.requests.find((r) => r.path.endsWith(':verify')).body), { method: 'SMS', phoneNumber: '+91 98765 43210', languageCode: 'en' });

  await assert.rejects(api.completeVerification(TOKEN, started.name, '00000'), /PIN is not correct/);
  await api.completeVerification(TOKEN, started.name, '12345');
  assert.equal(verificationSummary(await api.verification(TOKEN, created.name)).state, 'verified');
  assert.equal(verificationSummary(await api.verification(TOKEN, 'accounts/1/locations/111')).state, 'verified');
});

test('when the Verifications API is switched off, the message says which API to enable', async (t) => {
  const g = await startFakeBusiness({ verificationsOff: true });
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  await assert.rejects(api.verification(TOKEN, 'accounts/1/locations/111'), (e) => e.code === 'API_OFF' && /My Business Verifications API/.test(e.message));
});

test('reviews: list with stars as numbers, reply, then remove the reply', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const { reviews, average, total } = await api.listReviews(TOKEN, 'accounts/1/locations/111');
  assert.equal(total, 4);
  assert.equal(average, 3.25);
  assert.deepEqual(reviews.map((r) => r.reviewId), ['r-new', 'r-bad', 'r-old', 'r-done']);
  assert.equal(g.requests.find((r) => r.path.endsWith('/reviews')).query.orderBy, 'updateTime desc');

  await api.reply(TOKEN, 'accounts/1/locations/111', 'r-new', 'Thank you Lakshmi!');
  const put = g.requests.find((r) => r.method === 'PUT');
  assert.equal(put.path, '/v4/accounts/1/locations/111/reviews/r-new/reply');
  assert.deepEqual(JSON.parse(put.body), { comment: 'Thank you Lakshmi!' });
  await api.deleteReply(TOKEN, 'accounts/1/locations/111', 'r-new');
  assert.ok(!g.state.reviews['accounts/1/locations/111'][0].reviewReply);
  await assert.rejects(api.reply(TOKEN, 'accounts/1/locations/111', '../x', 'hi'), BusinessApiError);
});

test('posts: create, list and delete', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  const post = await api.createPost(TOKEN, 'accounts/1/locations/111', { languageCode: 'en', summary: 'Diwali sale', topicType: 'STANDARD' });
  assert.equal(post.name, 'accounts/1/locations/111/localPosts/p1');
  assert.equal((await api.listPosts(TOKEN, 'accounts/1/locations/111')).length, 1);
  await api.deletePost(TOKEN, post.name);
  assert.equal((await api.listPosts(TOKEN, 'accounts/1/locations/111')).length, 0);
  await assert.rejects(api.deletePost(TOKEN, 'accounts/2/locations/111/localPosts/../../x'), BusinessApiError);
});

test('a rejected sign-in (401) asks to connect again', async (t) => {
  const g = await startFakeBusiness();
  t.after(g.close);
  const api = createBusinessApi({ endpoints: g.endpoints });
  await assert.rejects(api.listLocations('bad-token'), (e) => e.code === 'RECONNECT' && /Connect/.test(e.message));
});
