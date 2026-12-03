'use strict';
/*
 * Postgres storage for the listings app: users, sessions, listings and their photos.
 * Every function takes a pg Pool (or Client) as its first argument.
 */
const crypto = require('node:crypto');

const MIGRATION_LOCK = 72_401_118;
const SESSION_DAYS = 30;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_users (
  id            BIGSERIAL PRIMARY KEY,
  google_sub    TEXT NOT NULL UNIQUE,
  email         TEXT NOT NULL,
  name          TEXT,
  picture       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS app_sessions_user_idx ON app_sessions (user_id);

CREATE TABLE IF NOT EXISTS listings (
  id            BIGSERIAL PRIMARY KEY,
  owner_id      BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  type          TEXT NOT NULL CHECK (type IN ('shop', 'home', 'other')),
  title         TEXT NOT NULL,
  lat           DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng           DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  address_line  TEXT NOT NULL,
  landmark      TEXT,
  city          TEXT NOT NULL,
  pincode       TEXT,
  description   TEXT,
  phone         TEXT,
  rent          INTEGER CHECK (rent > 0),
  bedrooms      INTEGER CHECK (bedrooms BETWEEN 0 AND 20),
  category      TEXT,
  hours         TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reject_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS listings_status_type_idx ON listings (status, type);
CREATE INDEX IF NOT EXISTS listings_owner_idx ON listings (owner_id);

CREATE TABLE IF NOT EXISTS listing_photos (
  id         BIGSERIAL PRIMARY KEY,
  listing_id BIGINT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  file       TEXT NOT NULL UNIQUE,
  position   INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS listing_photos_listing_idx ON listing_photos (listing_id, position);
-- The photo itself (Vercel keeps no files). NULL only for photos an older version saved in the uploads folder.
ALTER TABLE listing_photos ADD COLUMN IF NOT EXISTS data BYTEA;

-- Google Business Profile: a user's connected Google accounts (tokens sealed with TOKEN_ENCRYPTION_KEY).
CREATE TABLE IF NOT EXISTS business_connections (
  id                BIGSERIAL PRIMARY KEY,
  user_id           BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  google_email      TEXT NOT NULL,
  refresh_token     TEXT NOT NULL,
  access_token      TEXT,
  access_expires_at TIMESTAMPTZ,
  status            TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'reconnect')),
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, google_email)
);

-- Auto-reply settings for one business (location is the full accounts/…/locations/… name).
CREATE TABLE IF NOT EXISTS reply_rules (
  connection_id BIGINT NOT NULL REFERENCES business_connections(id) ON DELETE CASCADE,
  location      TEXT NOT NULL,
  business      TEXT,
  mode          TEXT NOT NULL CHECK (mode IN ('per_star', 'same')),
  templates     JSONB NOT NULL,
  enabled       BOOLEAN NOT NULL DEFAULT false,
  review_first  BOOLEAN NOT NULL DEFAULT true,
  reply_older   BOOLEAN NOT NULL DEFAULT false,
  enabled_at    TIMESTAMPTZ,
  last_run_at   TIMESTAMPTZ,
  last_error    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, location)
);

-- Every review this app handled, once: posted, waiting for the owner (queued), skipped, or failed.
CREATE TABLE IF NOT EXISTS review_replies (
  id            BIGSERIAL PRIMARY KEY,
  connection_id BIGINT NOT NULL REFERENCES business_connections(id) ON DELETE CASCADE,
  location      TEXT NOT NULL,
  review_id     TEXT NOT NULL,
  reviewer      TEXT,
  stars         INTEGER,
  review_text   TEXT,
  review_time   TIMESTAMPTZ,
  reply         TEXT,
  status        TEXT NOT NULL CHECK (status IN ('queued', 'posted', 'skipped', 'failed')),
  reason        TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (location, review_id)
);
CREATE INDEX IF NOT EXISTS review_replies_queue_idx ON review_replies (connection_id, location, status);

ALTER TABLE listings ADD COLUMN IF NOT EXISTS google_location TEXT;
`;

const FIELDS = [
  'type', 'title', 'lat', 'lng', 'address_line', 'landmark', 'city', 'pincode', 'description',
  'phone', 'rent', 'bedrooms', 'category', 'hours',
];

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function migrate(db) {
  const { rows } = await db.query('SHOW server_encoding');
  if (rows[0].server_encoding !== 'UTF8') {
    throw new Error(
      `this database's encoding is ${rows[0].server_encoding}, which cannot store Telugu names. ` +
        "Use a UTF8 database, e.g. CREATE DATABASE shopmap ENCODING 'UTF8' TEMPLATE template0;"
    );
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await client.query(SCHEMA);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function transaction(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- users and sessions ----------

async function upsertUser(db, { sub, email, name, picture }) {
  const { rows } = await db.query(
    `INSERT INTO app_users (google_sub, email, name, picture) VALUES ($1, $2, $3, $4)
     ON CONFLICT (google_sub) DO UPDATE
       SET email = EXCLUDED.email, name = EXCLUDED.name, picture = EXCLUDED.picture, last_login_at = now()
     RETURNING id, email, name, picture`,
    [sub, email, name || null, picture || null]
  );
  return { ...rows[0], id: Number(rows[0].id) };
}

/** Returns the raw session token for the cookie; only its hash is stored. */
async function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query('DELETE FROM app_sessions WHERE expires_at < now()');
  await db.query(
    `INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
    [hashToken(token), userId, SESSION_DAYS]
  );
  return token;
}

async function userForSession(db, token) {
  if (!token) return null;
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.name, u.picture FROM app_sessions s JOIN app_users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)]
  );
  return rows.length ? { ...rows[0], id: Number(rows[0].id) } : null;
}

async function deleteSession(db, token) {
  if (token) await db.query('DELETE FROM app_sessions WHERE token_hash = $1', [hashToken(token)]);
}

// ---------- listings ----------

const LISTING_SELECT = `
  SELECT l.*, u.name AS owner_name, u.email AS owner_email,
         COALESCE(json_agg(json_build_object('id', p.id, 'file', p.file) ORDER BY p.position, p.id)
                  FILTER (WHERE p.id IS NOT NULL), '[]') AS photos
    FROM listings l
    JOIN app_users u ON u.id = l.owner_id
    LEFT JOIN listing_photos p ON p.listing_id = l.id`;

function toListing(row) {
  return {
    ...row,
    id: Number(row.id),
    owner_id: Number(row.owner_id),
    photos: row.photos.map((p) => ({ id: Number(p.id), file: p.file })),
  };
}

async function getListing(db, id) {
  const { rows } = await db.query(`${LISTING_SELECT} WHERE l.id = $1 GROUP BY l.id, u.id`, [id]);
  return rows.length ? toListing(rows[0]) : null;
}

async function queryListings(db, where, params, order = 'l.updated_at DESC') {
  const { rows } = await db.query(`${LISTING_SELECT} WHERE ${where} GROUP BY l.id, u.id ORDER BY ${order}`, params);
  return rows.map(toListing);
}

const listPublic = (db, type) =>
  type
    ? queryListings(db, "l.status = 'approved' AND l.type = $1", [type])
    : queryListings(db, "l.status = 'approved'", []);
const listMine = (db, ownerId) => queryListings(db, 'l.owner_id = $1', [ownerId]);
const listForAdmin = (db, status) =>
  queryListings(db, 'l.status = $1', [status], status === 'pending' ? 'l.updated_at ASC' : 'l.updated_at DESC');

/** `photos` are { file, data }: a unique name (its extension gives the image type) and the cleaned bytes. */
async function insertPhotos(client, listingId, photos, startAt) {
  for (const [i, p] of photos.entries()) {
    await client.query('INSERT INTO listing_photos (listing_id, file, data, position) VALUES ($1, $2, $3, $4)', [listingId, p.file, p.data, startAt + i]);
  }
}

async function createListing(db, ownerId, value, files) {
  const id = await transaction(db, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO listings (owner_id, ${FIELDS.join(', ')})
       VALUES ($1, ${FIELDS.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
      [ownerId, ...FIELDS.map((f) => value[f])]
    );
    await insertPhotos(client, rows[0].id, files, 0);
    return rows[0].id;
  });
  return getListing(db, id);
}

/**
 * Owner edit: new values, keep the listed photo ids, add new photos ({ file, data }); the listing goes back to review.
 * Returns { listing, removedFiles } (removed photo names, for any old copies in the uploads folder) or null when the listing is not this owner's.
 * Throws { code: 'PHOTO_COUNT' } when the result would have no photos or more than `maxPhotos`.
 */
async function updateListing(db, id, ownerId, value, keepIds, newPhotos, maxPhotos) {
  const removedFiles = await transaction(db, async (client) => {
    const owned = await client.query('SELECT id FROM listings WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, ownerId]);
    if (!owned.rows.length) return null;
    const { rows: photos } = await client.query('SELECT id, file FROM listing_photos WHERE listing_id = $1 ORDER BY position, id', [id]);
    const keep = photos.filter((p) => keepIds.includes(Number(p.id)));
    if (keep.length + newPhotos.length < 1 || keep.length + newPhotos.length > maxPhotos) {
      throw Object.assign(new Error('photo count'), { code: 'PHOTO_COUNT' });
    }
    const drop = photos.filter((p) => !keep.includes(p));
    if (drop.length) await client.query('DELETE FROM listing_photos WHERE id = ANY($1::bigint[])', [drop.map((p) => p.id)]);
    for (const [i, p] of keep.entries()) await client.query('UPDATE listing_photos SET position = $2 WHERE id = $1', [p.id, i]);
    await insertPhotos(client, id, newPhotos, keep.length);
    await client.query(
      `UPDATE listings SET ${FIELDS.map((f, i) => `${f} = $${i + 2}`).join(', ')},
              status = 'pending', reject_reason = NULL, reviewed_at = NULL, updated_at = now()
        WHERE id = $1`,
      [id, ...FIELDS.map((f) => value[f])]
    );
    return drop.map((p) => p.file);
  });
  if (removedFiles === null) return null;
  return { listing: await getListing(db, id), removedFiles };
}

/** Delete a listing (owner, or anyone when ownerId is null = admin). Returns its photo names (for old copies in the uploads folder), or null. */
async function deleteListing(db, id, ownerId) {
  return transaction(db, async (client) => {
    const target = await client.query(
      ownerId === null
        ? 'SELECT id FROM listings WHERE id = $1 FOR UPDATE'
        : 'SELECT id FROM listings WHERE id = $1 AND owner_id = $2 FOR UPDATE',
      ownerId === null ? [id] : [id, ownerId]
    );
    if (!target.rows.length) return null;
    const { rows } = await client.query('SELECT file FROM listing_photos WHERE listing_id = $1', [id]);
    await client.query('DELETE FROM listings WHERE id = $1', [id]); // photos go with it (ON DELETE CASCADE)
    return rows.map((r) => r.file);
  });
}

/** Admin review. Returns the listing, null when missing, or 'conflict' when the move is not allowed. */
async function review(db, id, status, reason) {
  const from = status === 'approved' ? ['pending'] : ['pending', 'approved'];
  const { rows } = await db.query(
    `UPDATE listings SET status = $2, reject_reason = $3, reviewed_at = now()
      WHERE id = $1 AND status = ANY($4::text[]) RETURNING id`,
    [id, status, reason, from]
  );
  if (rows.length) return getListing(db, id);
  return (await getListing(db, id)) ? 'conflict' : null;
}

async function photoById(db, photoId) {
  const { rows } = await db.query(
    `SELECT p.file, p.data, l.status, l.owner_id FROM listing_photos p JOIN listings l ON l.id = p.listing_id WHERE p.id = $1`,
    [photoId]
  );
  return rows.length ? { ...rows[0], owner_id: Number(rows[0].owner_id) } : null;
}

// ---------- Google Business connections ----------

const CONNECTION_COLS = 'id, user_id, google_email, refresh_token, access_token, access_expires_at, status, last_error, created_at, updated_at';
const toConnection = (r) => (r ? { ...r, id: Number(r.id), user_id: Number(r.user_id) } : null);

/** Save (or refresh) a user's connection to a Google account; tokens arrive already sealed. */
async function saveConnection(db, userId, { email, refreshToken, accessToken, expiresAt }) {
  const { rows } = await db.query(
    `INSERT INTO business_connections (user_id, google_email, refresh_token, access_token, access_expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, google_email) DO UPDATE
       SET refresh_token = EXCLUDED.refresh_token, access_token = EXCLUDED.access_token,
           access_expires_at = EXCLUDED.access_expires_at, status = 'ok', last_error = NULL, updated_at = now()
     RETURNING ${CONNECTION_COLS}`,
    [userId, email, refreshToken, accessToken, expiresAt]
  );
  return toConnection(rows[0]);
}

async function listConnections(db, userId) {
  const { rows } = await db.query(`SELECT ${CONNECTION_COLS} FROM business_connections WHERE user_id = $1 ORDER BY id`, [userId]);
  return rows.map(toConnection);
}

/** One connection; with userId it must belong to that user. */
async function getConnection(db, id, userId = null) {
  const { rows } = await db.query(
    `SELECT ${CONNECTION_COLS} FROM business_connections WHERE id = $1 AND ($2::bigint IS NULL OR user_id = $2)`,
    [id, userId]
  );
  return toConnection(rows[0]);
}

async function saveAccessToken(db, id, { accessToken, expiresAt, refreshToken = null }) {
  await db.query(
    `UPDATE business_connections SET access_token = $2, access_expires_at = $3,
            refresh_token = COALESCE($4, refresh_token), status = 'ok', last_error = NULL, updated_at = now()
      WHERE id = $1`,
    [id, accessToken, expiresAt, refreshToken]
  );
}

async function markConnection(db, id, status, error) {
  await db.query('UPDATE business_connections SET status = $2, last_error = $3, updated_at = now() WHERE id = $1', [id, status, error || null]);
}

async function deleteConnection(db, id, userId) {
  const { rowCount } = await db.query('DELETE FROM business_connections WHERE id = $1 AND user_id = $2', [id, userId]);
  return rowCount > 0;
}

// ---------- reply rules ----------

const RULE_COLS = 'connection_id, location, business, mode, templates, enabled, review_first, reply_older, enabled_at, last_run_at, last_error, updated_at';
const toRules = (r) => (r ? { ...r, connection_id: Number(r.connection_id) } : null);

async function getRules(db, connectionId, location) {
  const { rows } = await db.query(`SELECT ${RULE_COLS} FROM reply_rules WHERE connection_id = $1 AND location = $2`, [connectionId, location]);
  return toRules(rows[0]);
}

/** Save rules; enabled_at moves to now() whenever auto-reply goes from off to on, so old reviews are left alone. */
async function saveRules(db, connectionId, location, business, v) {
  const { rows } = await db.query(
    `INSERT INTO reply_rules (connection_id, location, business, mode, templates, enabled, review_first, reply_older, enabled_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $6 THEN now() END)
     ON CONFLICT (connection_id, location) DO UPDATE
       SET business = EXCLUDED.business, mode = EXCLUDED.mode, templates = EXCLUDED.templates,
           review_first = EXCLUDED.review_first, reply_older = EXCLUDED.reply_older,
           enabled_at = CASE WHEN EXCLUDED.enabled AND NOT reply_rules.enabled THEN now()
                             WHEN EXCLUDED.enabled THEN reply_rules.enabled_at END,
           enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING ${RULE_COLS}`,
    [connectionId, location, business || null, v.mode, JSON.stringify(v.templates), v.enabled, v.review_first, v.reply_older]
  );
  return toRules(rows[0]);
}

/** Every switched-on rule whose connection still works (for the background job). */
async function enabledRules(db) {
  const { rows } = await db.query(
    `SELECT ${RULE_COLS.split(', ').map((c) => `r.${c}`).join(', ')}
       FROM reply_rules r JOIN business_connections c ON c.id = r.connection_id
      WHERE r.enabled AND c.status = 'ok' ORDER BY r.connection_id, r.location`
  );
  return rows.map(toRules);
}

async function markRulesRun(db, connectionId, location, error) {
  await db.query('UPDATE reply_rules SET last_run_at = now(), last_error = $3 WHERE connection_id = $1 AND location = $2', [connectionId, location, error || null]);
}

// ---------- handled reviews ----------

const toItem = (r) => (r ? { ...r, id: Number(r.id), connection_id: Number(r.connection_id) } : null);

async function handledReviewIds(db, location) {
  const { rows } = await db.query('SELECT review_id FROM review_replies WHERE location = $1', [location]);
  return new Set(rows.map((r) => r.review_id));
}

/** Record a review once. Returns the new row, or null when it was already recorded. */
async function recordReview(db, item) {
  const { rows } = await db.query(
    `INSERT INTO review_replies (connection_id, location, review_id, reviewer, stars, review_text, review_time, reply, status, reason, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (location, review_id) DO NOTHING RETURNING *`,
    [item.connection_id, item.location, item.review_id, item.reviewer, item.stars, item.review_text, item.review_time,
      item.reply, item.status, item.reason || null, item.error || null]
  );
  return toItem(rows[0]);
}

async function updateReviewItem(db, id, { status, reply, error = null }) {
  const { rows } = await db.query(
    `UPDATE review_replies SET status = $2, reply = COALESCE($3, reply), error = $4, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, status, reply ?? null, error]
  );
  return toItem(rows[0]);
}

/** A handled review, only if its connection belongs to userId. */
async function getReviewItem(db, id, userId) {
  const { rows } = await db.query(
    `SELECT i.* FROM review_replies i JOIN business_connections c ON c.id = i.connection_id WHERE i.id = $1 AND c.user_id = $2`,
    [id, userId]
  );
  return toItem(rows[0]);
}

async function reviewItems(db, connectionId, location) {
  const { rows } = await db.query(
    `SELECT * FROM review_replies WHERE connection_id = $1 AND location = $2
      ORDER BY CASE status WHEN 'queued' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END, review_time DESC NULLS LAST, id DESC LIMIT 200`,
    [connectionId, location]
  );
  return rows.map(toItem);
}

/** The owner replied by hand: remember it as posted (replacing a queued or failed draft). */
async function recordManualReply(db, item) {
  const { rows } = await db.query(
    `INSERT INTO review_replies (connection_id, location, review_id, reviewer, stars, review_text, review_time, reply, status, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'posted', 'Written by hand.')
     ON CONFLICT (location, review_id) DO UPDATE
       SET reply = EXCLUDED.reply, status = 'posted', reason = EXCLUDED.reason, error = NULL, updated_at = now()
     RETURNING *`,
    [item.connection_id, item.location, item.review_id, item.reviewer, item.stars, item.review_text, item.review_time, item.reply]
  );
  return toItem(rows[0]);
}

/** The reply was deleted on Google: the review counts as unanswered again. */
async function forgetReview(db, connectionId, location, reviewId) {
  await db.query('DELETE FROM review_replies WHERE connection_id = $1 AND location = $2 AND review_id = $3', [connectionId, location, reviewId]);
}

/**
 * Take a waiting (queued or failed) review for sending: marks it posted in one step, so two clicks cannot both send.
 * Returns the row, 'gone' when it is not this user's, or 'done' when it was already handled.
 */
async function claimReviewItem(db, id, userId, to = 'posted') {
  const { rows } = await db.query(
    `UPDATE review_replies i SET status = $3, error = NULL, updated_at = now()
       FROM business_connections c
      WHERE i.id = $1 AND c.id = i.connection_id AND c.user_id = $2 AND i.status IN ('queued', 'failed')
      RETURNING i.*`,
    [id, userId, to]
  );
  if (rows.length) return toItem(rows[0]);
  return (await getReviewItem(db, id, userId)) ? 'done' : 'gone';
}

/** Link an approved LaneMap listing to the Google business made from it (only once). */
async function setGoogleLocation(db, listingId, ownerId, location) {
  const { rowCount } = await db.query(
    'UPDATE listings SET google_location = $3 WHERE id = $1 AND owner_id = $2 AND google_location IS NULL',
    [listingId, ownerId, location]
  );
  return rowCount > 0;
}

module.exports = {
  SCHEMA, migrate, upsertUser, createSession, userForSession, deleteSession,
  getListing, listPublic, listMine, listForAdmin, createListing, updateListing, deleteListing,
  review, photoById,
  saveConnection, listConnections, getConnection, saveAccessToken, markConnection, deleteConnection,
  getRules, saveRules, enabledRules, markRulesRun,
  handledReviewIds, recordReview, updateReviewItem, getReviewItem, reviewItems,
  recordManualReply, forgetReview, claimReviewItem, setGoogleLocation,
};
