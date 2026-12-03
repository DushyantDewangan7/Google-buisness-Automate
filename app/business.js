'use strict';
/*
 * Google Business Profile APIs for the LaneMap "Google Business" page, called with the connected owner's token.
 *   Account Management v1  accounts
 *   Business Information v1 locations (list, create), categories
 *   Verifications v1        VoiceOfMerchantState, verifications, fetchVerificationOptions, verify, complete
 *   My Business v4          reviews (list, reply, delete reply), localPosts (list, create, delete)
 * Inside LaneMap a location is always named in full: accounts/123/locations/456.
 */

const GOOGLE_APIS = {
  accounts: 'https://mybusinessaccountmanagement.googleapis.com/v1',
  info: 'https://mybusinessbusinessinformation.googleapis.com/v1',
  verify: 'https://mybusinessverifications.googleapis.com/v1',
  v4: 'https://mybusiness.googleapis.com/v4',
};
const READ_MASK = 'name,title,storefrontAddress,metadata,phoneNumbers,categories';
/** Words a category search skips when it tries a phrase word by word. */
const LITTLE_WORDS = new Set(['and', 'the', 'for', 'with', 'near', 'all', 'our', 'any']);
const MAX_PAGES = 25;
const API_NAMES = {
  'mybusinessverifications.googleapis.com': 'My Business Verifications API',
  'mybusinessaccountmanagement.googleapis.com': 'My Business Account Management API',
  'mybusinessbusinessinformation.googleapis.com': 'My Business Business Information API',
  'mybusiness.googleapis.com': 'Google My Business API',
};

class BusinessApiError extends Error {
  constructor(message, { status = 502, code = 'GOOGLE' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ID = /^\d+$/;
const PART = /^[A-Za-z0-9_-]+$/;

function toV4(account, location) {
  const a = /^accounts\/(\d+)$/.exec(String(account || ''));
  const l = /^locations\/(\d+)$/.exec(String(location || ''));
  if (!a || !l) throw new BusinessApiError('That business is not one of yours. Reload the page.', { status: 400, code: 'BAD_NAME' });
  return `accounts/${a[1]}/locations/${l[1]}`;
}

/** "accounts/1/locations/111" → { account: "accounts/1", location: "locations/111" }; throws if malformed. */
function splitName(full) {
  const m = /^accounts\/(\d+)\/locations\/(\d+)$/.exec(String(full || ''));
  if (!m || !ID.test(m[1]) || !ID.test(m[2])) throw new BusinessApiError('That business is not one of yours. Reload the page.', { status: 400, code: 'BAD_NAME' });
  return { account: `accounts/${m[1]}`, location: `locations/${m[2]}`, full: `accounts/${m[1]}/locations/${m[2]}` };
}

function part(value, what) {
  if (!PART.test(String(value || ''))) throw new BusinessApiError(`That ${what} is not valid. Reload the page.`, { status: 400, code: 'BAD_NAME' });
  return String(value);
}

/** Google's error body → a message that says what to do. */
function explain(status, body) {
  const err = (body && body.error) || {};
  const msg = err.message || '';
  const details = Array.isArray(err.details) ? err.details : [];
  const info = details.find((d) => d.reason) || {};
  const service = (info.metadata && info.metadata.service) || (msg.match(/([a-z]+\.googleapis\.com)/) || [])[1];
  const fieldErrors = details.flatMap((d) => d.errorDetails || d.fieldViolations || []).map((f) => f.message || f.description).filter(Boolean);

  if (status === 401) return new BusinessApiError('Google no longer accepts this connection. Connect the Google account again.', { status: 409, code: 'RECONNECT' });
  if (status === 403 && (info.reason === 'SERVICE_DISABLED' || /has not been used|is disabled/i.test(msg))) {
    const name = API_NAMES[service] || service || 'the Business Profile API';
    return new BusinessApiError(`The ${name} is switched off in the Google Cloud project. Enable it in Google Cloud (APIs & Services → Library), wait a few minutes, then try again.`, { status: 503, code: 'API_OFF' });
  }
  if (status === 429) return new BusinessApiError('Google says there were too many requests. Wait a minute and try again.', { status: 429, code: 'RATE' });
  if (status === 403) return new BusinessApiError(`Google refused: ${msg || 'permission denied'}. The connected Google account must own or manage this business.`, { status: 403, code: 'FORBIDDEN' });
  if (status === 404) return new BusinessApiError('Google could not find that business, review or post. It may have been removed; reload the page.', { status: 404, code: 'NOT_FOUND' });
  if (status === 400) return new BusinessApiError(`Google did not accept it: ${fieldErrors.length ? fieldErrors.join('; ') : msg || 'invalid request'}`, { status: 400, code: 'INVALID' });
  return new BusinessApiError(`Google had a problem (${status}${msg ? `: ${msg}` : ''}). Try again in a minute.`, { status: 502, code: 'GOOGLE' });
}

function createBusinessApi({ endpoints = {}, fetchImpl = fetch } = {}) {
  const ep = { ...GOOGLE_APIS, ...endpoints };

  async function call(method, url, token, body) {
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new BusinessApiError(`Could not reach Google (${(e.cause && e.cause.code) || e.message}). Check the internet connection.`, { status: 502, code: 'NETWORK' });
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw explain(res.status, json);
    return json;
  }

  async function paged(url, key, token) {
    const items = [];
    let pageToken = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const u = new URL(url);
      if (pageToken) u.searchParams.set('pageToken', pageToken);
      const body = await call('GET', u, token);
      items.push(...(body[key] || []));
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return items;
  }

  async function listAccounts(token) {
    const u = new URL(`${ep.accounts}/accounts`);
    u.searchParams.set('pageSize', '20');
    return paged(u, 'accounts', token);
  }

  /** Every account the token can manage, and every business in them: { accounts, locations }. */
  async function listAccountsAndLocations(token) {
    const accounts = (await listAccounts(token)).filter((a) => /^accounts\/\d+$/.test(a.name || ''));
    const locations = [];
    for (const account of accounts) {
      const u = new URL(`${ep.info}/${account.name}/locations`);
      u.searchParams.set('readMask', READ_MASK);
      u.searchParams.set('pageSize', '100');
      for (const loc of await paged(u, 'locations', token)) {
        if (!/^locations\/\d+$/.test(loc.name || '')) continue;
        locations.push(present(account, loc));
      }
    }
    return { accounts: accounts.map((a) => ({ name: a.name, accountName: a.accountName || null })), locations };
  }

  async function listLocations(token) {
    return (await listAccountsAndLocations(token)).locations;
  }

  /**
   * Google's categories whose names contain `text`, up to `pages` pages of 100. Google lists them alphabetically,
   * so a common word buries its own category ("Restaurant" is #296 of 399): stop once the exact name shows up.
   */
  async function categoryPages(token, text, pages) {
    const want = text.toLowerCase();
    const found = [];
    let pageToken = '';
    for (let page = 0; page < pages; page++) {
      const u = new URL(`${ep.info}/categories`);
      // Google accepts only `displayName` (capital N); the quotes let several words through ("hardware store")
      const params = { regionCode: 'IN', languageCode: 'en', view: 'BASIC', pageSize: '100', filter: `displayName="${text}"` };
      if (pageToken) params.pageToken = pageToken;
      u.search = new URLSearchParams(params).toString();
      const body = await call('GET', u, token);
      found.push(...(body.categories || []));
      pageToken = body.nextPageToken || '';
      if (!pageToken || found.some((c) => String(c.displayName).toLowerCase() === want)) break;
    }
    return found;
  }

  /** 0 the name itself, 1 starts with it, 2 a word starts with it, 3 anywhere else. */
  function closeness(name, text) {
    const n = String(name).toLowerCase();
    const t = text.toLowerCase();
    if (n === t) return 0;
    if (n.startsWith(t)) return 1;
    return n.split(/\s+/).some((w) => w.startsWith(t)) ? 2 : 3;
  }

  async function searchCategories(token, query) {
    const q = String(query || '').replace(/["\\]/g, '').trim().slice(0, 60);
    if (q.length < 2) return [];
    const found = (await categoryPages(token, q, 5)).map((c, i) => ({ c, i, w: 0, r: closeness(c.displayName, q) }));
    if (!found.length) {
      // Google matches the whole phrase, and LaneMap categories are free text ("Hardware, paints and pipes",
      // "Funtion hall"): try the words one by one, plurals as singular (Google has "Paint store", not "Paints").
      const words = [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 3 && !LITTLE_WORDS.has(w))
        .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)))]
        .filter((w) => w !== q.toLowerCase())
        .slice(0, 4);
      for (const [w, word] of words.entries()) {
        (await categoryPages(token, word, 2)).forEach((c, i) => found.push({ c, i, w, r: closeness(c.displayName, word) }));
      }
    }
    const best = new Map(); // a category found by two words keeps its closest match
    for (const f of found) {
      const b = best.get(f.c.name);
      if (!b || f.r < b.r || (f.r === b.r && f.w < b.w)) best.set(f.c.name, f);
    }
    return [...best.values()]
      .sort((a, b) => a.r - b.r || a.w - b.w || a.i - b.i)
      .slice(0, 20)
      .map(({ c }) => ({ name: c.name, displayName: c.displayName }));
  }

  async function createLocation(token, account, location, { requestId, validateOnly = false } = {}) {
    if (!/^accounts\/\d+$/.test(String(account || ''))) throw new BusinessApiError('Choose the Google account to add it to.', { status: 400, code: 'BAD_NAME' });
    const u = new URL(`${ep.info}/${account}/locations`);
    if (requestId) u.searchParams.set('requestId', requestId);
    if (validateOnly) u.searchParams.set('validateOnly', 'true');
    const loc = await call('POST', u, token, location);
    return validateOnly ? null : present({ name: account }, loc);
  }

  // ---- verification ----

  async function verification(token, full) {
    const { location } = splitName(full);
    const vom = await call('GET', `${ep.verify}/${location}/VoiceOfMerchantState`, token);
    const list = await call('GET', `${ep.verify}/${location}/verifications`, token);
    return { vom, verifications: list.verifications || [] };
  }

  async function verificationOptions(token, full) {
    const { location } = splitName(full);
    const body = await call('POST', `${ep.verify}/${location}:fetchVerificationOptions`, token, { languageCode: 'en' });
    return body.options || [];
  }

  async function startVerification(token, full, request) {
    const { location } = splitName(full);
    const body = await call('POST', `${ep.verify}/${location}:verify`, token, { ...request, languageCode: 'en' });
    return body.verification || {};
  }

  async function completeVerification(token, verificationName, pin) {
    const m = /^locations\/(\d+)\/verifications\/([A-Za-z0-9_-]+)$/.exec(String(verificationName || ''));
    if (!m) throw new BusinessApiError('That verification is not valid. Reload the page.', { status: 400, code: 'BAD_NAME' });
    const body = await call('POST', `${ep.verify}/${verificationName}:complete`, token, { pin: String(pin || '').trim() });
    return body.verification || {};
  }

  // ---- reviews ----

  async function listReviews(token, full, { limit = 50 } = {}) {
    const { full: name } = splitName(full);
    const u = new URL(`${ep.v4}/${name}/reviews`);
    u.searchParams.set('pageSize', String(Math.min(limit, 50)));
    u.searchParams.set('orderBy', 'updateTime desc');
    const body = await call('GET', u, token);
    return { reviews: body.reviews || [], average: body.averageRating ?? null, total: body.totalReviewCount ?? (body.reviews || []).length };
  }

  async function reply(token, full, reviewId, comment) {
    const { full: name } = splitName(full);
    return call('PUT', `${ep.v4}/${name}/reviews/${part(reviewId, 'review')}/reply`, token, { comment: String(comment) });
  }

  async function deleteReply(token, full, reviewId) {
    const { full: name } = splitName(full);
    return call('DELETE', `${ep.v4}/${name}/reviews/${part(reviewId, 'review')}/reply`, token);
  }

  // ---- posts (offers and updates) ----

  async function listPosts(token, full) {
    const { full: name } = splitName(full);
    const u = new URL(`${ep.v4}/${name}/localPosts`);
    u.searchParams.set('pageSize', '100');
    return paged(u, 'localPosts', token);
  }

  async function createPost(token, full, post) {
    const { full: name } = splitName(full);
    return call('POST', `${ep.v4}/${name}/localPosts`, token, post);
  }

  async function deletePost(token, postName) {
    const m = /^(accounts\/\d+\/locations\/\d+)\/localPosts\/([A-Za-z0-9_-]+)$/.exec(String(postName || ''));
    if (!m) throw new BusinessApiError('That post is not valid. Reload the page.', { status: 400, code: 'BAD_NAME' });
    return call('DELETE', `${ep.v4}/${postName}`, token);
  }

  return {
    listAccounts, listAccountsAndLocations, listLocations, searchCategories, createLocation,
    verification, verificationOptions, startVerification, completeVerification,
    listReviews, reply, deleteReply, listPosts, createPost, deletePost,
  };
}

function present(account, loc) {
  const a = loc.storefrontAddress || {};
  const address = [...(a.addressLines || []), a.sublocality, a.locality, a.postalCode].filter(Boolean).join(', ');
  const meta = loc.metadata || {};
  return {
    name: toV4(account.name, loc.name),
    account: account.name,
    accountName: account.accountName || null,
    title: loc.title || '(no name)',
    address: address || null,
    category: (loc.categories && loc.categories.primaryCategory && loc.categories.primaryCategory.displayName) || null,
    phone: (loc.phoneNumbers && loc.phoneNumbers.primaryPhone) || null,
    mapsUri: meta.mapsUri || null,
    placeId: meta.placeId || null,
  };
}

/** A LaneMap listing → the Location body Google's create call takes. */
function locationFromListing(l, { category, state } = {}) {
  const lines = [l.address_line, l.landmark].map((x) => (x || '').trim()).filter(Boolean);
  const body = {
    title: l.title,
    languageCode: 'en',
    storefrontAddress: {
      regionCode: 'IN',
      languageCode: 'en',
      ...(l.pincode ? { postalCode: l.pincode } : {}),
      ...(state ? { administrativeArea: state } : {}),
      locality: l.city,
      addressLines: lines,
    },
    latlng: { latitude: Number(l.lat), longitude: Number(l.lng) },
  };
  if (l.phone) {
    const d = String(l.phone).replace(/\D/g, '').slice(-10);
    body.phoneNumbers = { primaryPhone: `+91 ${d.slice(0, 5)} ${d.slice(5)}` };
  }
  body.categories = { primaryCategory: { name: category } };
  if (l.description) body.profile = { description: String(l.description).slice(0, 750) };
  return body;
}

/** VoiceOfMerchantState + verifications → { state, label, pending } for the page. */
function verificationSummary({ vom = {}, verifications = [] } = {}) {
  const pending = verifications.find((v) => v.state === 'PENDING') || null;
  if (vom.hasVoiceOfMerchant) return { state: 'verified', label: 'Verified on Google', pending: null };
  if (pending || (vom.verify && vom.verify.hasPendingVerification)) {
    return { state: 'pending', label: 'Verification started: enter the code when it arrives', pending };
  }
  if (vom.waitForVoiceOfMerchant) return { state: 'waiting', label: 'Google is reviewing it: this can take a few days', pending: null };
  if (vom.resolveOwnershipConflict) return { state: 'conflict', label: 'Someone else already manages this business on Google', pending: null };
  if (vom.complyWithGuidelines) return { state: 'suspended', label: 'Google says it breaks their guidelines', pending: null };
  return { state: 'unverified', label: 'Not verified yet', pending: null };
}

module.exports = { GOOGLE_APIS, BusinessApiError, createBusinessApi, toV4, splitName, locationFromListing, verificationSummary, explain };
