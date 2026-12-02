// Test utility: a local stand-in for Google's OAuth token endpoint and the Business Profile APIs.
// Responses mirror the documented shapes (token response, Account, Location, google.rpc error body).
const http = require('node:http');

const LOCATION = {
  name: 'locations/111',
  title: 'Sri Sai Hardware Best Paints Vijayawada',
  storefrontAddress: {
    regionCode: 'IN',
    languageCode: 'en',
    postalCode: '520002',
    administrativeArea: 'Andhra Pradesh',
    locality: 'Vijayawada',
    sublocality: 'Test Nagar',
    addressLines: ['12-3-45, Test Road', 'Near test water tank'],
  },
  phoneNumbers: { primaryPhone: '098765 43210' },
  categories: { primaryCategory: { name: 'categories/gcid:hardware_store', displayName: 'Hardware store' } },
  regularHours: {
    periods: [
      { openDay: 'MONDAY', openTime: { hours: 9, minutes: 30 }, closeDay: 'MONDAY', closeTime: { hours: 21, minutes: 15 } },
      { openDay: 'TUESDAY', openTime: { hours: 9, minutes: 30 }, closeDay: 'TUESDAY', closeTime: { hours: 21, minutes: 15 } },
      { openDay: 'SUNDAY', openTime: { hours: 10 }, closeDay: 'SUNDAY', closeTime: { hours: 13 } },
    ],
  },
  profile: { description: 'Hardware, paints and plumbing for Test Road.' },
  metadata: { hasGoogleUpdated: false, canDelete: true, placeId: 'ChIJtest', mapsUri: 'https://maps.google.com/maps?cid=1' },
};

const QUOTA_ZERO = {
  error: {
    code: 429,
    message: "Quota exceeded for quota metric 'Requests' and limit 'Requests per minute' of service 'mybusinessaccountmanagement.googleapis.com' for consumer 'project_number:000'.",
    status: 'RESOURCE_EXHAUSTED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'RATE_LIMIT_EXCEEDED',
      domain: 'googleapis.com',
      metadata: { quota_limit_value: '0', quota_metric: 'mybusinessaccountmanagement.googleapis.com/default_requests', service: 'mybusinessaccountmanagement.googleapis.com' },
    }],
  },
};

async function startFakeGoogle({ mode = 'ok' } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://fake');
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
    const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const authed = /^Bearer at-\d+$/.test(req.headers.authorization || '');

    if (req.method === 'POST' && url.pathname === '/token') {
      const f = Object.fromEntries(new URLSearchParams(body));
      if (f.grant_type === 'authorization_code' && f.code === 'good-code') {
        return json(200, { access_token: 'at-1', expires_in: 3599, refresh_token: 'rt-1', scope: 'https://www.googleapis.com/auth/business.manage', token_type: 'Bearer' });
      }
      if (f.grant_type === 'refresh_token' && f.refresh_token === 'rt-1') {
        return json(200, { access_token: 'at-2', expires_in: 3599, scope: 'https://www.googleapis.com/auth/business.manage', token_type: 'Bearer' });
      }
      return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
    }
    if (mode === 'quota0') return json(429, QUOTA_ZERO);
    if (!authed) return json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } });

    if (url.pathname === '/accounts/v1/accounts') {
      if (url.searchParams.get('pageToken') === 'p2') {
        return json(200, { accounts: [{ name: 'accounts/2', accountName: 'Second', type: 'LOCATION_GROUP' }] });
      }
      return json(200, { accounts: [{ name: 'accounts/1', accountName: 'Test Owner', type: 'PERSONAL' }], nextPageToken: 'p2' });
    }
    if (url.pathname === '/info/v1/accounts/1/locations') {
      if (url.searchParams.get('pageToken') === 'L2') {
        return json(200, { locations: [{ name: 'locations/222', title: 'Second Shop', storefrontAddress: { addressLines: ['1 Other Road'], locality: 'Vijayawada', postalCode: '520001' } }] });
      }
      return json(200, { locations: [LOCATION], nextPageToken: 'L2' });
    }
    if (url.pathname === '/info/v1/accounts/2/locations') return json(200, {});
    if (url.pathname === '/info/v1/locations/111') return json(200, LOCATION);
    return json(404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    requests,
    endpoints: { auth: `${base}/auth`, token: `${base}/token`, accounts: `${base}/accounts/v1`, info: `${base}/info/v1` },
    close: () => new Promise((r) => server.close(r)),
  };
}

module.exports = { startFakeGoogle, LOCATION, QUOTA_ZERO };
