// Test utility: a stateful stand-in for Google's token/userinfo endpoints and the Business Profile APIs
// (Account Management v1, Business Information v1, Verifications v1, My Business v4 reviews + localPosts).
// Shapes follow Google's published REST references. Nothing here talks to Google.
const http = require('node:http');

function startFakeBusiness({ verificationsOff = false } = {}) {
  const requests = [];
  const state = {
    tokens: new Map(), // refresh token -> { email }
    nextToken: 1,
    accounts: [{ name: 'accounts/1', accountName: 'Ravi Kumar', type: 'PERSONAL' }],
    locations: [
      {
        name: 'locations/111',
        title: 'Sri Sai Hardware',
        storefrontAddress: { regionCode: 'IN', locality: 'Vijayawada', postalCode: '520001', addressLines: ['27-14-5, GS Raju Road'] },
        metadata: { placeId: 'ChIJ111', mapsUri: 'https://maps.google.com/?cid=111' },
        account: 'accounts/1',
      },
    ],
    vom: { 'locations/111': { hasVoiceOfMerchant: true } },
    verifications: { 'locations/111': [{ name: 'locations/111/verifications/v1', method: 'ADDRESS', state: 'COMPLETED', createTime: '2026-11-01T00:00:00Z' }] },
    reviews: {
      'accounts/1/locations/111': [
        { reviewId: 'r-new', reviewer: { displayName: 'Lakshmi Devi' }, starRating: 'FIVE', comment: 'Great shop', createTime: '2026-12-03T10:00:00Z', updateTime: '2026-12-03T10:00:00Z' },
        { reviewId: 'r-bad', reviewer: { displayName: 'Suresh' }, starRating: 'ONE', comment: 'Closed early', createTime: '2026-12-03T11:00:00Z', updateTime: '2026-12-03T11:00:00Z' },
        { reviewId: 'r-old', reviewer: { isAnonymous: true }, starRating: 'FOUR', createTime: '2026-11-01T10:00:00Z', updateTime: '2026-11-01T10:00:00Z' },
        { reviewId: 'r-done', reviewer: { displayName: 'Kiran' }, starRating: 'THREE', comment: 'Ok', createTime: '2026-12-03T09:30:00Z', updateTime: '2026-12-03T09:30:00Z', reviewReply: { comment: 'Thanks Kiran', updateTime: '2026-12-03T09:40:00Z' } },
      ],
    },
    posts: { 'accounts/1/locations/111': [] },
    failReplyFor: new Set(),
    created: 0,
  };
  for (const list of Object.values(state.reviews)) {
    for (const r of list) r.name = `accounts/1/locations/111/reviews/${r.reviewId}`;
  }

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://fake');
    const p = url.pathname;
    requests.push({ method: req.method, path: p, query: Object.fromEntries(url.searchParams), body });
    const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const notFound = () => json(404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
    const parsed = () => { try { return JSON.parse(body || '{}'); } catch { return {}; } };

    if (req.method === 'POST' && p === '/token') {
      const f = Object.fromEntries(new URLSearchParams(body));
      if (f.grant_type === 'authorization_code' && f.code === 'biz-code') {
        const rt = `rt-${state.nextToken++}`;
        state.tokens.set(rt, { email: 'owner@example.com' });
        return json(200, { access_token: `at-${state.nextToken++}`, expires_in: 3599, refresh_token: rt, scope: 'openid email https://www.googleapis.com/auth/business.manage', token_type: 'Bearer' });
      }
      if (f.grant_type === 'authorization_code' && f.code === 'no-scope') {
        return json(200, { access_token: `at-${state.nextToken++}`, expires_in: 3599, refresh_token: 'rt-x', scope: 'openid email', token_type: 'Bearer' });
      }
      if (f.grant_type === 'refresh_token' && state.tokens.has(f.refresh_token)) {
        return json(200, { access_token: `at-${state.nextToken++}`, expires_in: 3599, token_type: 'Bearer' });
      }
      return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
    }
    if (!/^Bearer at-\d+$/.test(req.headers.authorization || '')) {
      return json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } });
    }
    if (p === '/userinfo') return json(200, { sub: 'g-owner', email: 'owner@example.com', email_verified: true, name: 'Ravi Kumar' });

    // Account Management
    if (req.method === 'GET' && p === '/accounts/v1/accounts') return json(200, { accounts: state.accounts });

    // Business Information
    let m;
    if (req.method === 'GET' && (m = p.match(/^\/info\/v1\/(accounts\/\d+)\/locations$/))) {
      return json(200, { locations: state.locations.filter((l) => l.account === m[1]).map(({ account, ...l }) => l) });
    }
    if (req.method === 'POST' && (m = p.match(/^\/info\/v1\/(accounts\/\d+)\/locations$/))) {
      const loc = parsed();
      if (!loc.title || !loc.categories || !loc.categories.primaryCategory) {
        return json(400, { error: { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.mybusiness.v1.ValidationError', errorDetails: [{ code: 3, field: 'categories.primary_category', message: 'Primary category is required' }] }] } });
      }
      if (url.searchParams.get('validateOnly') === 'true') return json(200, {});
      const created = { ...loc, name: `locations/9${++state.created}`, metadata: { placeId: null, mapsUri: null } };
      state.locations.push({ ...created, account: m[1] });
      state.vom[created.name] = { hasVoiceOfMerchant: false, verify: { hasPendingVerification: false } };
      state.verifications[created.name] = [];
      state.reviews[`${m[1]}/${created.name}`] = [];
      state.posts[`${m[1]}/${created.name}`] = [];
      return json(200, created);
    }
    if (req.method === 'GET' && p === '/info/v1/categories') {
      // Like Google: the filter must be displayName (capital N) = one word, or several words in quotes
      const filter = url.searchParams.get('filter') || '';
      const m = filter.match(/^displayName="([^"]*)"$/) || filter.match(/^displayName=(\S*)$/);
      if (filter && !m) {
        return json(400, { error: { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'filter', description: 'displayName is the only supported filter' }] }] } });
      }
      const all = [
        { name: 'categories/gcid:hardware_store', displayName: 'Hardware store' },
        { name: 'categories/gcid:paint_store', displayName: 'Paint store' },
        { name: 'categories/gcid:grocery_store', displayName: 'Grocery store' },
        { name: 'categories/gcid:banquet_hall', displayName: 'Banquet hall' },
        { name: 'categories/gcid:restaurant', displayName: 'Restaurant' },
        { name: 'categories/gcid:restaurant_supply_store', displayName: 'Restaurant supply store' },
        // like Google's many "<cuisine> restaurant" types, which bury plain "Restaurant" pages deep
        ...Array.from({ length: 150 }, (_, i) => ({ name: `categories/gcid:cuisine_${i}`, displayName: `Cuisine ${String(i).padStart(3, '0')} restaurant` })),
      ];
      // Like Google: alphabetical, paged (pageSize up to 100; the page token is the offset here)
      const words = (m ? m[1] : '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = all.filter((c) => words.every((w) => c.displayName.toLowerCase().includes(w)))
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
      const size = Math.min(Number(url.searchParams.get('pageSize')) || 100, 100);
      const from = Number(url.searchParams.get('pageToken')) || 0;
      const next = from + size < hits.length ? String(from + size) : undefined;
      return json(200, { categories: hits.slice(from, from + size), ...(next ? { nextPageToken: next } : {}) });
    }

    // Verifications
    if (p.startsWith('/verify/') && verificationsOff) {
      return json(403, { error: { code: 403, message: 'My Business Verifications API has not been used in project 123 before or it is disabled.', status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', metadata: { service: 'mybusinessverifications.googleapis.com' } }] } });
    }
    if (req.method === 'GET' && (m = p.match(/^\/verify\/v1\/(locations\/\d+)\/VoiceOfMerchantState$/))) {
      return state.vom[m[1]] ? json(200, state.vom[m[1]]) : notFound();
    }
    if (req.method === 'GET' && (m = p.match(/^\/verify\/v1\/(locations\/\d+)\/verifications$/))) {
      return json(200, { verifications: state.verifications[m[1]] || [] });
    }
    if (req.method === 'POST' && (m = p.match(/^\/verify\/v1\/(locations\/\d+):fetchVerificationOptions$/))) {
      return json(200, { options: [
        { verificationMethod: 'SMS', phoneNumber: '+91 98765 43210' },
        { verificationMethod: 'ADDRESS', addressData: { business: 'New Shop', address: { addressLines: ['1 Road'], locality: 'Vijayawada' } } },
      ] });
    }
    if (req.method === 'POST' && (m = p.match(/^\/verify\/v1\/(locations\/\d+):verify$/))) {
      const b = parsed();
      const v = { name: `${m[1]}/verifications/v${(state.verifications[m[1]] || []).length + 1}`, method: b.method, state: 'PENDING', createTime: '2026-12-03T12:00:00Z' };
      (state.verifications[m[1]] ||= []).push(v);
      state.vom[m[1]] = { hasVoiceOfMerchant: false, verify: { hasPendingVerification: true } };
      return json(200, { verification: v });
    }
    if (req.method === 'POST' && (m = p.match(/^\/verify\/v1\/(locations\/\d+)\/verifications\/(v\d+):complete$/))) {
      const b = parsed();
      if (b.pin !== '12345') return json(400, { error: { code: 400, message: 'The PIN is not correct.', status: 'INVALID_ARGUMENT' } });
      const v = (state.verifications[m[1]] || []).find((x) => x.name.endsWith(m[2]));
      v.state = 'COMPLETED';
      state.vom[m[1]] = { hasVoiceOfMerchant: true };
      return json(200, { verification: v });
    }

    // v4 reviews and posts
    if (req.method === 'GET' && (m = p.match(/^\/v4\/(accounts\/\d+\/locations\/\d+)\/reviews$/))) {
      const list = state.reviews[m[1]];
      return list ? json(200, { reviews: list, averageRating: 3.25, totalReviewCount: list.length }) : notFound();
    }
    if (req.method === 'PUT' && (m = p.match(/^\/v4\/(accounts\/\d+\/locations\/\d+)\/reviews\/([\w-]+)\/reply$/))) {
      const r = (state.reviews[m[1]] || []).find((x) => x.reviewId === m[2]);
      if (!r) return notFound();
      if (state.failReplyFor.has(m[2])) return json(500, { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } });
      r.reviewReply = { comment: parsed().comment, updateTime: '2026-12-03T12:00:00Z' };
      return json(200, r.reviewReply);
    }
    if (req.method === 'DELETE' && (m = p.match(/^\/v4\/(accounts\/\d+\/locations\/\d+)\/reviews\/([\w-]+)\/reply$/))) {
      const r = (state.reviews[m[1]] || []).find((x) => x.reviewId === m[2]);
      if (!r) return notFound();
      delete r.reviewReply;
      return json(200, {});
    }
    if (req.method === 'GET' && (m = p.match(/^\/v4\/(accounts\/\d+\/locations\/\d+)\/localPosts$/))) {
      return json(200, { localPosts: state.posts[m[1]] || [] });
    }
    if (req.method === 'POST' && (m = p.match(/^\/v4\/(accounts\/\d+\/locations\/\d+)\/localPosts$/))) {
      const post = { ...parsed(), name: `${m[1]}/localPosts/p${(state.posts[m[1]] || []).length + 1}`, state: 'LIVE', createTime: '2026-12-03T12:00:00Z', searchUrl: 'https://local.google.com/place?id=1' };
      (state.posts[m[1]] ||= []).push(post);
      return json(200, post);
    }
    if (req.method === 'DELETE' && (m = p.match(/^\/v4\/(accounts\/\d+\/locations\/\d+)\/localPosts\/(p\d+)$/))) {
      const list = state.posts[m[1]] || [];
      const i = list.findIndex((x) => x.name.endsWith(`/${m[2]}`));
      if (i < 0) return notFound();
      list.splice(i, 1);
      return json(200, {});
    }
    return notFound();
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      state,
      requests,
      endpoints: {
        auth: `${base}/auth`, token: `${base}/token`, userinfo: `${base}/userinfo`,
        accounts: `${base}/accounts/v1`, info: `${base}/info/v1`, verify: `${base}/verify/v1`, v4: `${base}/v4`,
      },
      close: () => new Promise((r) => server.close(r)),
    });
  }));
}

module.exports = { startFakeBusiness };
