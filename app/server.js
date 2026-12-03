'use strict';
/*
 * The listings app server: pages, Google sign-in, the listings API, the admin review API, photos,
 * and the Google Business page (connect, verify, reviews with star-based auto-reply, offers and updates).
 * Run with `npm run app` (starts a local Postgres when DATABASE_URL is not set) or `node app/server.js`.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const util = require('node:util');
const express = require('express');
const multer = require('multer');
const store = require('./store.js');
const photos = require('./photos.js');
const { validateListing, TYPES } = require('./listings.js');
const { GOOGLE, SignInError, createGoogleSignIn } = require('./auth.js');
const { GOOGLE_APIS } = require('./business.js');
const { createBusiness, mountBusiness } = require('./business-routes.js');
const { startAutoReplies, runAll } = require('./autoreply.js');

const MAX_PHOTOS = 5;
const MAX_PHOTO_MB = 8;
const DEFAULT_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const REVIEW_STATUSES = ['pending', 'approved', 'rejected'];
const PUBLIC_DIR = path.join(__dirname, 'public');
const PAGES = { '/': 'index.html', '/post': 'post.html', '/mine': 'mine.html', '/admin': 'admin.html', '/business': 'business.html' };
const DEFAULT_AUTO_REPLY_MINUTES = 15;
const VENDOR = {
  '/vendor/leaflet': path.dirname(require.resolve('leaflet/dist/leaflet.js')),
  '/vendor/fonts': path.join(path.dirname(require.resolve('@fontsource/hind-guntur/package.json')), 'files'),
};

// ---------- config ----------

function buildConfig(c) {
  const redirect = new URL(c.redirectUri);
  const tileUrl = c.tileUrl || DEFAULT_TILES;
  const tileProbe = new URL(tileUrl.replace(/\{s\}/g, 'a').replace(/\{[^}]+\}/g, '0'));
  return {
    clientId: c.clientId,
    clientSecret: c.clientSecret,
    redirectUri: c.redirectUri,
    origin: redirect.origin,
    callbackPath: redirect.pathname,
    secure: redirect.protocol === 'https:',
    adminEmail: (c.adminEmail || '').trim().toLowerCase() || null,
    appName: c.appName || 'LaneMap',
    tileUrl,
    tileSource: tileUrl.includes('{s}') ? `${tileProbe.protocol}//*.${tileProbe.host.split('.').slice(1).join('.')}` : tileProbe.origin,
    endpoints: { ...GOOGLE, ...(c.endpoints || {}) },
    // Google Business Profile: the connect flow's OAuth endpoints and the Business Profile APIs.
    business: { ...GOOGLE, ...GOOGLE_APIS, ...(c.endpoints || {}), ...(c.businessEndpoints || {}) },
    tokenKey: c.tokenKey || null,
    autoReplyMinutes: c.autoReplyMinutes === undefined || c.autoReplyMinutes === null ? DEFAULT_AUTO_REPLY_MINUTES : Number(c.autoReplyMinutes),
    uploadsDir: c.uploadsDir,
    cronSecret: c.cronSecret || null,
  };
}

// ---------- small helpers ----------

function readCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(name, value, { maxAge, secure }) {
  return [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, secure ? 'Secure' : null]
    .filter(Boolean)
    .join('; ');
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function messagePage(appName, title, message, back = { href: '/', label: 'Back to the map' }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · ${escapeHtml(appName)}</title><link rel="stylesheet" href="/css/app.css"></head>
<body class="page-message"><main class="message"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<p><a class="button" href="${escapeHtml(back.href)}">${escapeHtml(back.label)}</a></p></main></body></html>`;
}

const idParam = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

async function removeFiles(dir, files) {
  await Promise.all(files.map((f) => fs.promises.rm(path.join(dir, f), { force: true }).catch(() => {})));
}

/** What a viewer may see of a listing: owner details for the admin only; review status for owner and admin. */
function present(l, viewer) {
  const isOwner = Boolean(viewer.user && viewer.user.id === l.owner_id);
  const out = {
    id: l.id, type: l.type, title: l.title, lat: l.lat, lng: l.lng,
    address_line: l.address_line, landmark: l.landmark, city: l.city, pincode: l.pincode,
    description: l.description, phone: l.phone, rent: l.rent, bedrooms: l.bedrooms,
    category: l.category, hours: l.hours,
    photos: l.photos.map((p) => ({ id: p.id, url: `/photos/${p.id}` })),
    created_at: l.created_at, updated_at: l.updated_at,
  };
  if (isOwner || viewer.isAdmin) {
    Object.assign(out, { status: l.status, reject_reason: l.reject_reason, reviewed_at: l.reviewed_at, mine: isOwner, google_location: l.google_location || null });
  }
  if (viewer.isAdmin) out.owner = { name: l.owner_name, email: l.owner_email };
  return out;
}

// ---------- app ----------

function createApp({ db, config: rawConfig }) {
  const config = buildConfig(rawConfig);
  const signIn = createGoogleSignIn({
    clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri,
    endpoints: config.endpoints, connectEndpoints: config.business,
  });
  const business = createBusiness({ db, config });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  const csp = [
    "default-src 'self'",
    `img-src 'self' data: blob: ${config.tileSource} https://*.googleusercontent.com`,
    "connect-src 'self' https://nominatim.openstreetmap.org",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin', // OSM tiles need the Referer
      'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
    });
    next();
  });

  // Sign-in cookies belong to one host name: send 127.0.0.1 visitors to the configured one.
  const canonicalHost = new URL(config.origin).host;
  app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.headers.host && req.headers.host !== canonicalHost) {
      return res.redirect(302, `${config.origin}${req.originalUrl}`);
    }
    next();
  });

  // Who is asking
  app.use(async (req, res, next) => {
    try {
      req.cookies = readCookies(req);
      req.user = await store.userForSession(db, req.cookies.sid);
      req.isAdmin = Boolean(req.user && config.adminEmail && req.user.email.toLowerCase() === config.adminEmail);
      next();
    } catch (e) {
      next(e);
    }
  });

  // Anything that changes data must come from this app's own pages.
  app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.get('origin') !== config.origin) return res.status(403).json({ error: 'This request did not come from the app. Reload the page and try again.' });
    next();
  });

  const viewer = (req) => ({ user: req.user, isAdmin: req.isAdmin });
  const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Sign in with Google first.' }));
  const requireAdmin = (req, res, next) => (req.isAdmin ? next() : res.status(403).json({ error: 'Only the admin can do this.' }));

  const uploader = multer({
    storage: multer.memoryStorage(),
    limits: { files: MAX_PHOTOS, fileSize: MAX_PHOTO_MB * 1024 * 1024, fields: 40, fieldSize: 8 * 1024, parts: 60 },
  }).array('photos', MAX_PHOTOS);
  const upload = (req, res, next) =>
    uploader(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? `Each photo must be under ${MAX_PHOTO_MB} MB.`
          : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
            ? `Add up to ${MAX_PHOTOS} photos.`
            : 'The form could not be read. Reload the page and try again.';
        return res.status(400).json({ errors: { photos: message } });
      }
      next(err);
    });

  /** Validate fields and clean photos; returns { value, cleaned, errors }. */
  function readListingForm(req, { photosRequired }) {
    const { value, errors } = validateListing(req.body || {});
    const files = req.files || [];
    let cleaned = [];
    if (photosRequired && !files.length) errors.photos = 'Add at least one photo of the place.';
    try {
      cleaned = files.map((f) => photos.cleanPhoto(f.buffer));
    } catch (e) {
      if (!(e instanceof photos.PhotoError)) throw e;
      errors.photos = e.message;
    }
    return { value, cleaned, errors };
  }

  // ---------- pages and static files ----------

  for (const [route, file] of Object.entries(PAGES)) app.get(route, (req, res) => res.sendFile(file, { root: PUBLIC_DIR }));
  for (const [route, dir] of Object.entries(VENDOR)) app.use(route, express.static(dir, { maxAge: '7d', index: false }));
  app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));

  // ---------- sign-in ----------

  app.get('/auth/google', (req, res) => {
    const { url, state } = signIn.start(req.query.next);
    res.append('Set-Cookie', cookie('oauth_state', state, { maxAge: 600, secure: config.secure }));
    res.redirect(302, url);
  });

  // One return address for both flows: plain sign-in, and "Connect Google Business" (told apart by the state).
  app.get(config.callbackPath, async (req, res, next) => {
    res.append('Set-Cookie', cookie('oauth_state', '', { maxAge: 0, secure: config.secure }));
    const state = String(req.query.state || '');
    const connecting = signIn.purposeOf(state) === 'connect';
    if (req.query.error) {
      signIn.cancel(state);
      return res.redirect(302, connecting ? '/business?connect=cancelled' : '/?signin=cancelled');
    }
    try {
      const result = await signIn.finish({
        state, code: String(req.query.code || ''), cookieState: req.cookies.oauth_state, currentUserId: req.user ? req.user.id : null,
      });
      if (result.purpose === 'connect') {
        await business.saveConnection(req.user.id, result);
        return res.redirect(302, result.next);
      }
      const { user, next: to } = result;
      const saved = await store.upsertUser(db, user);
      const token = await store.createSession(db, saved.id);
      res.append('Set-Cookie', cookie('sid', token, { maxAge: 30 * 24 * 3600, secure: config.secure }));
      res.redirect(302, to);
    } catch (e) {
      if (!(e instanceof SignInError)) return next(e);
      const page = connecting
        ? messagePage(config.appName, 'Connecting Google Business did not work', e.message, { href: '/business', label: 'Back to Google Business' })
        : messagePage(config.appName, 'Sign-in did not work', e.message);
      res.status(e.status).type('html').send(page);
    }
  });

  app.post('/auth/logout', async (req, res) => {
    await store.deleteSession(db, req.cookies.sid);
    res.append('Set-Cookie', cookie('sid', '', { maxAge: 0, secure: config.secure }));
    res.status(204).end();
  });

  // ---------- API ----------

  app.get('/api/me', (req, res) => {
    res.json({
      user: req.user ? { id: req.user.id, name: req.user.name, email: req.user.email, picture: req.user.picture, isAdmin: req.isAdmin } : null,
      app: { name: config.appName, tileUrl: config.tileUrl, adminConfigured: Boolean(config.adminEmail), maxPhotos: MAX_PHOTOS, types: TYPES },
    });
  });

  app.get('/api/listings', async (req, res) => {
    const type = req.query.type ? String(req.query.type) : null;
    if (type && !Object.hasOwn(TYPES, type)) return res.status(400).json({ error: 'Unknown kind of place.' });
    const rows = await store.listPublic(db, type);
    res.json({ listings: rows.map((l) => present(l, viewer(req))) });
  });

  app.get('/api/listings/:id', async (req, res) => {
    const id = idParam(req.params.id);
    const l = id && (await store.getListing(db, id));
    const allowed = l && (l.status === 'approved' || req.isAdmin || (req.user && req.user.id === l.owner_id));
    if (!allowed) return res.status(404).json({ error: 'This listing does not exist or is not on the map.' });
    res.json({ listing: present(l, viewer(req)) });
  });

  app.get('/api/my/listings', requireUser, async (req, res) => {
    const rows = await store.listMine(db, req.user.id);
    res.json({ listings: rows.map((l) => present(l, viewer(req))) });
  });

  app.post('/api/listings', requireUser, upload, async (req, res) => {
    const { value, cleaned, errors } = readListingForm(req, { photosRequired: true });
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    const listing = await store.createListing(db, req.user.id, value, cleaned.map(photos.newPhoto));
    res.status(201).json({ listing: present(listing, viewer(req)) });
  });

  app.put('/api/listings/:id', requireUser, upload, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'This listing does not exist.' });
    const { value, cleaned, errors } = readListingForm(req, { photosRequired: false });
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    const keep = String(req.body.keep_photos || '').split(',').map((s) => idParam(s.trim())).filter(Boolean);
    let result;
    try {
      result = await store.updateListing(db, id, req.user.id, value, keep, cleaned.map(photos.newPhoto), MAX_PHOTOS);
    } catch (e) {
      if (e.code === 'PHOTO_COUNT') return res.status(400).json({ errors: { photos: `A listing needs 1 to ${MAX_PHOTOS} photos.` } });
      throw e;
    }
    if (!result) return res.status(404).json({ error: 'This listing does not exist.' });
    await removeFiles(config.uploadsDir, result.removedFiles); // copies an older version left in the uploads folder
    res.json({ listing: present(result.listing, viewer(req)) });
  });

  app.delete('/api/listings/:id', requireUser, async (req, res) => {
    const id = idParam(req.params.id);
    const files = id && (await store.deleteListing(db, id, req.isAdmin ? null : req.user.id));
    if (!files) return res.status(404).json({ error: 'This listing does not exist.' });
    await removeFiles(config.uploadsDir, files);
    res.status(204).end();
  });

  app.get('/api/admin/listings', requireUser, requireAdmin, async (req, res) => {
    const status = req.query.status ? String(req.query.status) : 'pending';
    if (!REVIEW_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status.' });
    const rows = await store.listForAdmin(db, status);
    res.json({ listings: rows.map((l) => present(l, viewer(req))) });
  });

  app.post('/api/admin/listings/:id/approve', requireUser, requireAdmin, async (req, res) => {
    const id = idParam(req.params.id);
    const out = id && (await store.review(db, id, 'approved', null));
    if (!out) return res.status(404).json({ error: 'This listing does not exist.' });
    if (out === 'conflict') return res.status(409).json({ error: 'Only listings waiting for review can be approved.' });
    res.json({ listing: present(out, viewer(req)) });
  });

  app.post('/api/admin/listings/:id/reject', requireUser, requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
    const id = idParam(req.params.id);
    const reason = String((req.body && req.body.reason) || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if ([...reason].length < 3 || [...reason].length > 300) {
      return res.status(400).json({ errors: { reason: 'Write a short reason (3 to 300 characters) so the owner knows what to fix.' } });
    }
    const out = id && (await store.review(db, id, 'rejected', reason));
    if (!out) return res.status(404).json({ error: 'This listing does not exist.' });
    if (out === 'conflict') return res.status(409).json({ error: 'This listing is already not approved.' });
    res.json({ listing: present(out, viewer(req)) });
  });

  // ---------- photos ----------

  app.get('/photos/:id', async (req, res) => {
    const id = idParam(req.params.id);
    const p = id && (await store.photoById(db, id));
    const allowed = p && (p.status === 'approved' || req.isAdmin || (req.user && req.user.id === p.owner_id));
    if (!allowed) return res.status(404).type('text').send('Photo not found.');
    const cache = p.status === 'approved' ? 'public, max-age=3600' : 'private, no-store';
    if (p.data) return res.type(path.extname(p.file)).set('Cache-Control', cache).send(p.data);
    // saved as a file by an older version (until `npm run app:import-photos` moves it into the database)
    res.sendFile(p.file, { root: config.uploadsDir, headers: { 'Cache-Control': cache } }, (err) => {
      if (err && !res.headersSent) res.status(404).type('text').send('Photo not found.');
    });
  });

  // ---------- Google Business ----------

  mountBusiness(app, {
    db, config, business, signIn, requireUser,
    setStateCookie: (res, state) => res.append('Set-Cookie', cookie('oauth_state', state, { maxAge: 600, secure: config.secure })),
    messagePage: (title, message, back) => messagePage(config.appName, title, message, back),
  });
  app.locals.business = business;

  // Auto-reply on Vercel: Vercel Cron calls this with "Authorization: Bearer <CRON_SECRET>" (see vercel.json).
  // `npm run app` checks on a timer instead (startServer).
  app.get('/api/cron/auto-reply', async (req, res) => {
    const want = config.cronSecret ? Buffer.from(`Bearer ${config.cronSecret}`) : null;
    const got = Buffer.from(String(req.get('authorization') || ''));
    if (!want || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(401).json({ error: 'Not allowed.' });
    if (!business.ready) return res.json({ ran: false, reason: business.reason });
    res.json({ ran: true, ...(await runAll(db, business.deps)) });
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return;
    res.status(500).json({ error: 'Something went wrong on our side. Try again in a minute.' });
  });

  return app;
}

// ---------- start ----------

/** True when something accepts a TCP connection on host:port within half a second. */
function answers(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.unref();
    socket.on('error', () => resolve(false)); // resolve only counts once; later errors are ignored
    socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
    // close politely (FIN, not a reset) so the other app sees an ordinary empty connection
    socket.once('connect', () => { socket.setTimeout(0); socket.end(); resolve(true); });
  });
}

async function startServer({ databaseUrl, config, port, host }) {
  const { Pool } = require('pg');
  const db = new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
  db.on('error', () => {}); // a dropped idle connection surfaces through the next query instead
  await store.migrate(db);
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const app = createApp({ db, config });
  const built = buildConfig(config);
  const hosts = host ? [host] : ['127.0.0.1', '::1'];
  const busy = new Error(`port ${port} is busy — stop the other app using it (the sign-in return address needs this port)`);
  // Windows lets us bind 127.0.0.1:port even when another app listens on 0.0.0.0:port, and we would then take its
  // localhost traffic. So first ask: does anything already answer there?
  for (const h of hosts) {
    if (await answers(port, h)) {
      await db.end();
      throw busy;
    }
  }
  const servers = [];
  for (const h of hosts) {
    const server = http.createServer(app);
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, h, resolve);
      });
      servers.push(server);
    } catch (e) {
      if (h === '::1' && (e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT')) continue; // no IPv6 loopback
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      await db.end();
      if (e.code === 'EADDRINUSE') throw busy;
      throw e;
    }
  }
  // Auto-reply: check every switched-on business for new reviews every few minutes (0 = never).
  const { business } = app.locals;
  const stopAutoReplies = business.ready && built.autoReplyMinutes > 0
    ? startAutoReplies(db, business.deps, { everyMs: built.autoReplyMinutes * 60_000 })
    : null;
  return {
    url: built.origin,
    close: async () => {
      if (stopAutoReplies) stopAutoReplies();
      await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); })));
      await db.end();
    },
  };
}

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const values = util.parseEnv(fs.readFileSync(file, 'utf8'));
  for (const [k, v] of Object.entries(values)) if (process.env[k] === undefined) process.env[k] = v;
}

/** The settings the app cannot start without. */
const REQUIRED_ENV = ['GBP_OAUTH_CLIENT_ID', 'GBP_OAUTH_CLIENT_SECRET', 'GBP_OAUTH_REDIRECT_URI', 'DATABASE_URL'];

/** The app's config from environment variables (.env locally, Project Settings on Vercel), and which required ones are missing. */
function configFromEnv(env, root = path.join(__dirname, '..')) {
  return {
    missing: REQUIRED_ENV.filter((k) => !env[k]),
    config: {
      clientId: env.GBP_OAUTH_CLIENT_ID,
      clientSecret: env.GBP_OAUTH_CLIENT_SECRET,
      redirectUri: env.GBP_OAUTH_REDIRECT_URI,
      adminEmail: env.ADMIN_EMAIL,
      appName: env.APP_NAME,
      tileUrl: env.MAP_TILE_URL,
      uploadsDir: env.UPLOADS_DIR || path.join(root, 'uploads'),
      tokenKey: env.TOKEN_ENCRYPTION_KEY,
      autoReplyMinutes: env.AUTO_REPLY_MINUTES === undefined ? undefined : Number(env.AUTO_REPLY_MINUTES),
      cronSecret: env.CRON_SECRET,
    },
  };
}

async function main() {
  const root = path.join(__dirname, '..');
  loadEnv(process.env.ENV_FILE || path.join(root, '.env'));
  const env = process.env;
  const { config, missing } = configFromEnv(env, root);
  if (missing.length) {
    console.error(`Missing ${missing.join(', ')} in .env (or run \`npm run app\`, which starts a local database).`);
    process.exitCode = 1;
    return;
  }
  const redirect = new URL(env.GBP_OAUTH_REDIRECT_URI);
  const port = Number(redirect.port || (redirect.protocol === 'https:' ? 443 : 80));
  try {
    const { url } = await startServer({ databaseUrl: env.DATABASE_URL, config, port, host: env.HOST });
    console.log(`${config.appName || 'LaneMap'} is running at ${url}/`);
    if (!env.ADMIN_EMAIL) console.log('ADMIN_EMAIL is not set in .env, so nobody can approve listings yet. Add ADMIN_EMAIL=<your Google email> and restart.');
    else console.log(`Admin: ${env.ADMIN_EMAIL} (open ${url}/admin after signing in)`);
    if (!env.TOKEN_ENCRYPTION_KEY) console.log('TOKEN_ENCRYPTION_KEY is not set in .env, so the Google Business page is switched off.');
  } catch (e) {
    console.error(`Could not start: ${e.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { createApp, startServer, buildConfig, configFromEnv, REQUIRED_ENV, present, main };
