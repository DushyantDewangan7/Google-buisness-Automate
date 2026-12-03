'use strict';
/*
 * The "Google Business" part of LaneMap, for signed-in users:
 *   connect the Google account that manages their businesses (tokens sealed with TOKEN_ENCRYPTION_KEY),
 *   see each business and whether Google has verified it (and verify it with the code Google sends),
 *   put an approved LaneMap shop on Google Maps,
 *   answer reviews by hand or automatically (a reply for each star rating, or one for all),
 *   and post offers and updates.
 * Every call uses the user's own connection: one user can never reach another user's connection or queue.
 */
const express = require('express');
const store = require('./store.js');
const { createSecretBox } = require('./secretbox.js');
const { createBusinessApi, BusinessApiError, splitName, locationFromListing, verificationSummary } = require('./business.js');
const { createTokenSource } = require('./connections.js');
const { validateRules, starsOf, reviewerName, MAX_REPLY } = require('./replies.js');
const { validatePost } = require('./posts.js');
const { runRule } = require('./autoreply.js');

const json = express.json({ limit: '64kb' });
const VERIFY_METHODS = ['SMS', 'PHONE_CALL', 'EMAIL', 'ADDRESS'];
const CATEGORY = /^categories\/gcid:[a-z0-9_]+$/;
const PART = /^[A-Za-z0-9_-]+$/;
const STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
  'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
];

const idOf = (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const clip = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '');
/** Today's date in India, which is what an offer's start and end dates mean. */
const indiaToday = (now = Date.now()) => new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);

/** Business features need TOKEN_ENCRYPTION_KEY. Returns { ready, reason, deps, saveConnection }. */
function createBusiness({ db, config }) {
  let box;
  try {
    box = createSecretBox(config.tokenKey);
  } catch (e) {
    return { ready: false, reason: e.message, deps: null, saveConnection: null };
  }
  const deps = {
    api: createBusinessApi({ endpoints: config.business }),
    tokens: createTokenSource({ db, box, creds: { clientId: config.clientId, clientSecret: config.clientSecret }, endpoints: config.business }),
  };
  /** After Google's consent screen: keep the connection, tokens sealed. */
  async function saveConnection(userId, { email, tokens }) {
    return store.saveConnection(db, userId, {
      email,
      refreshToken: box.seal(tokens.refresh_token),
      accessToken: box.seal(tokens.access_token),
      expiresAt: new Date(Date.now() + tokens.expires_in * 1000),
    });
  }
  return { ready: true, reason: null, deps, saveConnection };
}

// ---------- what the page gets ----------

function presentReview(r, item) {
  return {
    id: r.reviewId,
    reviewer: reviewerName(r),
    photo: (r.reviewer && r.reviewer.profilePhotoUrl) || null,
    stars: starsOf(r.starRating) || null,
    comment: r.comment || null,
    created: r.createTime || null,
    updated: r.updateTime || null,
    reply: (r.reviewReply && r.reviewReply.comment) || null,
    reply_time: (r.reviewReply && r.reviewReply.updateTime) || null,
    handled: item ? item.status : null,
  };
}

function presentItem(i) {
  return {
    id: i.id, review_id: i.review_id, reviewer: i.reviewer, stars: i.stars, review_text: i.review_text, review_time: i.review_time,
    reply: i.reply, status: i.status, reason: i.reason, error: i.error, updated_at: i.updated_at,
  };
}

function presentPost(p) {
  return {
    name: p.name,
    topicType: p.topicType,
    summary: p.summary || '',
    state: p.state || null,
    createTime: p.createTime || null,
    searchUrl: p.searchUrl || null,
    event: p.event || null,
    offer: p.offer || null,
    callToAction: p.callToAction || null,
    photo: ((p.media || [])[0] || {}).googleUrl || ((p.media || [])[0] || {}).sourceUrl || null,
  };
}

function presentOption(o) {
  const a = (o.addressData && o.addressData.address) || null;
  const e = o.emailData || null;
  return {
    method: o.verificationMethod,
    phone: o.phoneNumber || null,
    email: e ? `${e.user || '…'}@${e.domain}` : null,
    email_editable: Boolean(e && e.isUserNameEditable),
    address: a ? [...(a.addressLines || []), a.locality, a.postalCode].filter(Boolean).join(', ') : null,
  };
}

const DEFAULT_RULES = {
  mode: 'per_star', templates: { 1: '', 2: '', 3: '', 4: '', 5: '' }, enabled: false, review_first: true, reply_older: false,
  enabled_at: null, last_run_at: null, last_error: null, business: null,
};

function presentRules(r) {
  if (!r) return DEFAULT_RULES;
  return {
    mode: r.mode, templates: r.templates, enabled: r.enabled, review_first: r.review_first, reply_older: r.reply_older,
    enabled_at: r.enabled_at, last_run_at: r.last_run_at, last_error: r.last_error, business: r.business,
  };
}

// ---------- routes ----------

function mountBusiness(app, { db, config, business, signIn, requireUser, setStateCookie, messagePage }) {
  const { deps } = business;
  const minutes = config.autoReplyMinutes;

  const needReady = (req, res, next) => (business.ready ? next() : res.status(503).json({ error: business.reason }));

  async function connectionFor(req, res, raw) {
    const id = idOf(raw);
    const conn = id && (await store.getConnection(db, id, req.user.id));
    if (!conn) res.status(404).json({ error: 'This Google connection does not exist any more. Reload the page.' });
    return conn || null;
  }

  function locationOf(res, raw) {
    try {
      return splitName(raw).full;
    } catch (e) {
      res.status(400).json({ error: e.message });
      return null;
    }
  }

  /** Run fn(token, conn) with the user's own connection; Google's refusals become clear JSON answers. */
  async function withGoogle(req, res, connectionId, fn) {
    const conn = await connectionFor(req, res, connectionId);
    if (!conn) return;
    try {
      await deps.tokens.withToken(conn, (token) => fn(token, conn));
    } catch (e) {
      if (!(e instanceof BusinessApiError)) throw e;
      if (!res.headersSent) res.status(e.status).json({ error: e.message, code: e.code });
    }
  }

  // ---- connect ----

  app.get('/business/connect', (req, res) => {
    if (!req.user) return res.redirect(302, `/auth/google?next=${encodeURIComponent('/business')}`);
    if (!business.ready) {
      return res.status(503).type('html').send(messagePage('Google Business is not set up yet', business.reason, { href: '/business', label: 'Back' }));
    }
    const { url, state } = signIn.start('/business?connected=1', { connectFor: req.user.id });
    setStateCookie(res, state);
    res.redirect(302, url);
  });

  app.get('/api/business', requireUser, async (req, res) => {
    if (!business.ready) {
      return res.json({ ready: false, reason: business.reason, connections: [], accounts: [], locations: [], states: STATES, autoReplyMinutes: minutes });
    }
    const connections = [];
    const accounts = [];
    const locations = [];
    for (const c of await store.listConnections(db, req.user.id)) {
      const out = { id: c.id, email: c.google_email, status: c.status, error: c.status === 'reconnect' ? c.last_error : null, connected_at: c.created_at };
      if (c.status === 'ok') {
        try {
          const found = await deps.tokens.withToken(c, (t) => deps.api.listAccountsAndLocations(t));
          for (const a of found.accounts) accounts.push({ connection: c.id, ...a });
          for (const l of found.locations) {
            const rules = await store.getRules(db, c.id, l.name);
            locations.push({ ...l, connection: c.id, connectionEmail: c.google_email, autoReply: Boolean(rules && rules.enabled) });
          }
        } catch (e) {
          if (!(e instanceof BusinessApiError)) throw e;
          Object.assign(out, { status: c.status, error: e.message });
        }
      }
      connections.push(out);
    }
    res.json({ ready: true, connections, accounts, locations, states: STATES, autoReplyMinutes: minutes });
  });

  app.delete('/api/business/connections/:id', requireUser, async (req, res) => {
    const id = idOf(req.params.id);
    if (!id || !(await store.deleteConnection(db, id, req.user.id))) return res.status(404).json({ error: 'This Google connection does not exist any more.' });
    res.status(204).end();
  });

  // ---- categories (for putting a place on Google Maps) ----

  app.get('/api/business/categories', requireUser, needReady, async (req, res) => {
    await withGoogle(req, res, req.query.connection, async (token) => {
      res.json({ categories: await deps.api.searchCategories(token, String(req.query.q || '')) });
    });
  });

  // ---- reviews ----

  app.get('/api/business/reviews', requireUser, needReady, async (req, res) => {
    const loc = locationOf(res, req.query.location);
    if (!loc) return;
    await withGoogle(req, res, req.query.connection, async (token, conn) => {
      const { reviews, average, total } = await deps.api.listReviews(token, loc);
      const items = await store.reviewItems(db, conn.id, loc);
      const byReview = new Map(items.map((i) => [i.review_id, i]));
      res.json({
        average, total,
        reviews: reviews.map((r) => presentReview(r, byReview.get(r.reviewId))),
        queue: items.filter((i) => i.status === 'queued' || i.status === 'failed').map(presentItem),
        history: items.filter((i) => i.status === 'posted' || i.status === 'skipped').slice(0, 50).map(presentItem),
      });
    });
  });

  function replyText(res, raw) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) res.status(400).json({ error: 'Write a reply first.' });
    else if (text.length > MAX_REPLY) res.status(400).json({ error: `A reply can be at most ${MAX_REPLY} characters.` });
    else return text;
    return null;
  }

  app.post('/api/business/reviews/reply', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const loc = locationOf(res, b.location);
    if (!loc) return;
    if (!PART.test(String(b.review || ''))) return res.status(400).json({ error: 'That review is not valid. Reload the page.' });
    const text = replyText(res, b.reply);
    if (!text) return;
    await withGoogle(req, res, b.connection, async (token, conn) => {
      await deps.api.reply(token, loc, b.review, text);
      const stars = Number(b.stars);
      const when = b.review_time && !Number.isNaN(Date.parse(b.review_time)) ? new Date(b.review_time) : null;
      await store.recordManualReply(db, {
        connection_id: conn.id, location: loc, review_id: b.review, reply: text,
        reviewer: clip(b.reviewer, 100) || null, stars: stars >= 1 && stars <= 5 ? Math.round(stars) : null,
        review_text: clip(b.review_text, MAX_REPLY) || null, review_time: when,
      });
      res.json({ ok: true });
    });
  });

  app.delete('/api/business/reviews/reply', requireUser, needReady, async (req, res) => {
    const loc = locationOf(res, req.query.location);
    if (!loc) return;
    const review = String(req.query.review || '');
    if (!PART.test(review)) return res.status(400).json({ error: 'That review is not valid. Reload the page.' });
    await withGoogle(req, res, req.query.connection, async (token, conn) => {
      await deps.api.deleteReply(token, loc, review);
      await store.forgetReview(db, conn.id, loc, review);
      res.status(204).end();
    });
  });

  // ---- auto-reply rules and the queue ----

  app.get('/api/business/rules', requireUser, needReady, async (req, res) => {
    const loc = locationOf(res, req.query.location);
    if (!loc) return;
    const conn = await connectionFor(req, res, req.query.connection);
    if (!conn) return;
    res.json({ rules: presentRules(await store.getRules(db, conn.id, loc)), autoReplyMinutes: minutes });
  });

  app.put('/api/business/rules', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const loc = locationOf(res, b.location);
    if (!loc) return;
    const conn = await connectionFor(req, res, b.connection);
    if (!conn) return;
    const { value, errors } = validateRules(b);
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    const saved = await store.saveRules(db, conn.id, loc, clip(b.business, 120) || null, value);
    res.json({ rules: presentRules(saved) });
  });

  app.post('/api/business/rules/run', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const loc = locationOf(res, b.location);
    if (!loc) return;
    const conn = await connectionFor(req, res, b.connection);
    if (!conn) return;
    const rule = await store.getRules(db, conn.id, loc);
    if (!rule || !rule.enabled) return res.status(409).json({ error: 'Switch auto-reply on and save it first.' });
    const counts = await runRule(db, rule, deps);
    if (counts.error) return res.status(502).json({ ...counts, error: counts.error });
    res.json(counts);
  });

  app.post('/api/business/queue/:id/approve', requireUser, needReady, json, async (req, res) => {
    const id = idOf(req.params.id);
    const item = id && (await store.getReviewItem(db, id, req.user.id));
    if (!item) return res.status(404).json({ error: 'This review is not in your list. Reload the page.' });
    if (item.status !== 'queued' && item.status !== 'failed') return res.status(409).json({ error: 'This review was already answered or skipped.' });
    const edited = req.body && typeof req.body.reply === 'string' && req.body.reply.trim() ? req.body.reply : item.reply;
    const text = replyText(res, edited);
    if (!text) return;
    const conn = await store.getConnection(db, item.connection_id, req.user.id);
    const claimed = await store.claimReviewItem(db, id, req.user.id, 'posted');
    if (claimed === 'gone') return res.status(404).json({ error: 'This review is not in your list. Reload the page.' });
    if (claimed === 'done') return res.status(409).json({ error: 'This review was already answered or skipped.' });
    try {
      await deps.tokens.withToken(conn, (token) => deps.api.reply(token, item.location, item.review_id, text));
    } catch (e) {
      await store.updateReviewItem(db, id, { status: 'failed', error: e.message });
      if (!(e instanceof BusinessApiError)) throw e;
      return res.status(e.status).json({ error: e.message, code: e.code });
    }
    res.json({ item: presentItem(await store.updateReviewItem(db, id, { status: 'posted', reply: text })) });
  });

  app.post('/api/business/queue/:id/skip', requireUser, needReady, async (req, res) => {
    const id = idOf(req.params.id);
    const claimed = id ? await store.claimReviewItem(db, id, req.user.id, 'skipped') : 'gone';
    if (claimed === 'gone') return res.status(404).json({ error: 'This review is not in your list. Reload the page.' });
    if (claimed === 'done') return res.status(409).json({ error: 'This review was already answered or skipped.' });
    res.json({ item: presentItem(claimed) });
  });

  // ---- offers and updates ----

  app.get('/api/business/posts', requireUser, needReady, async (req, res) => {
    const loc = locationOf(res, req.query.location);
    if (!loc) return;
    await withGoogle(req, res, req.query.connection, async (token) => {
      res.json({ posts: (await deps.api.listPosts(token, loc)).map(presentPost) });
    });
  });

  app.post('/api/business/posts', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const loc = locationOf(res, b.location);
    if (!loc) return;
    const { value, errors } = validatePost(b, { today: indiaToday() });
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    await withGoogle(req, res, b.connection, async (token) => {
      res.status(201).json({ post: presentPost(await deps.api.createPost(token, loc, value)) });
    });
  });

  app.delete('/api/business/posts', requireUser, needReady, async (req, res) => {
    await withGoogle(req, res, req.query.connection, async (token) => {
      await deps.api.deletePost(token, String(req.query.name || ''));
      res.status(204).end();
    });
  });

  // ---- verification ----

  app.get('/api/business/verification', requireUser, needReady, async (req, res) => {
    const loc = locationOf(res, req.query.location);
    if (!loc) return;
    await withGoogle(req, res, req.query.connection, async (token) => {
      const summary = verificationSummary(await deps.api.verification(token, loc));
      let options = [];
      let optionsError = null;
      if (summary.state === 'unverified' || summary.state === 'pending') {
        try {
          options = (await deps.api.verificationOptions(token, loc)).map(presentOption).filter((o) => VERIFY_METHODS.includes(o.method));
        } catch (e) {
          if (!(e instanceof BusinessApiError) || e.code === 'RECONNECT') throw e;
          optionsError = e.message;
        }
      }
      const p = summary.pending;
      res.json({
        state: summary.state, label: summary.label,
        pending: p ? { name: p.name, method: p.method || null, createTime: p.createTime || null } : null,
        options, optionsError,
      });
    });
  });

  app.post('/api/business/verification/start', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const loc = locationOf(res, b.location);
    if (!loc) return;
    if (!VERIFY_METHODS.includes(b.method)) return res.status(400).json({ error: 'Choose how Google should send the code.' });
    await withGoogle(req, res, b.connection, async (token) => {
      const option = (await deps.api.verificationOptions(token, loc)).find((o) => o.verificationMethod === b.method);
      if (!option) return res.status(400).json({ error: 'Google does not offer that way for this business. Reload the page.' });
      const request = { method: b.method };
      if (b.method === 'SMS' || b.method === 'PHONE_CALL') request.phoneNumber = option.phoneNumber;
      if (b.method === 'EMAIL') {
        const e = option.emailData || {};
        const user = e.isUserNameEditable ? clip(b.email_user, 64) : e.user;
        if (!user || !/^[A-Za-z0-9._%+-]+$/.test(user)) return res.status(400).json({ error: 'Enter the part of the email address before the @.' });
        request.emailAddress = `${user}@${e.domain}`;
      }
      if (b.method === 'ADDRESS' && clip(b.contact_name, 80)) request.mailerContact = clip(b.contact_name, 80);
      const v = await deps.api.startVerification(token, loc, request);
      res.json({ verification: { name: v.name, method: v.method || b.method, state: v.state || null } });
    });
  });

  app.post('/api/business/verification/complete', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const loc = locationOf(res, b.location);
    if (!loc) return;
    const pin = String(b.pin || '').replace(/\s+/g, '');
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'Enter the PIN Google sent you (usually 5 or 6 digits).' });
    const bare = splitName(loc).location;
    const v = String(b.verification || '');
    if (!v.startsWith(`${bare}/verifications/`)) return res.status(400).json({ error: 'That verification is not for this business. Reload the page.' });
    await withGoogle(req, res, b.connection, async (token) => {
      const done = await deps.api.completeVerification(token, v, pin);
      res.json({ verification: { name: done.name || v, state: done.state || null } });
    });
  });

  // ---- an approved LaneMap place → a business on Google Maps ----

  app.post('/api/listings/:id/google', requireUser, needReady, json, async (req, res) => {
    const b = req.body || {};
    const id = idOf(req.params.id);
    const l = id && (await store.getListing(db, id));
    if (!l || l.owner_id !== req.user.id) return res.status(404).json({ error: 'This listing does not exist.' });
    if (l.type === 'home') return res.status(409).json({ error: 'Homes for rent cannot be businesses on Google Maps. Shops and other places can.' });
    if (l.status !== 'approved') return res.status(409).json({ error: 'Only approved places can be put on Google Maps. Wait for the admin to approve it.' });
    if (l.google_location) return res.status(409).json({ error: 'This place is already on Google.' });
    const errors = {};
    if (!CATEGORY.test(String(b.category || ''))) errors.category = 'Choose a category from the list.';
    if (!/^accounts\/\d+$/.test(String(b.account || ''))) errors.account = 'Choose the Google account to add it to.';
    if (!STATES.includes(b.state)) errors.state = 'Choose the state the place is in.';
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    await withGoogle(req, res, b.connection, async (token) => {
      const created = await deps.api.createLocation(token, b.account, locationFromListing(l, { category: b.category, state: b.state }), {
        requestId: `lanemap-listing-${l.id}`,
      });
      await store.setGoogleLocation(db, l.id, req.user.id, created.name);
      res.status(201).json({ location: { ...created, connection: idOf(b.connection) } });
    });
  });
}

module.exports = { createBusiness, mountBusiness, STATES, indiaToday };
