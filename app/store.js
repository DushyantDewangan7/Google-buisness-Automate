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

async function insertPhotos(client, listingId, files, startAt) {
  for (const [i, file] of files.entries()) {
    await client.query('INSERT INTO listing_photos (listing_id, file, position) VALUES ($1, $2, $3)', [listingId, file, startAt + i]);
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
 * Owner edit: new values, keep the listed photo ids, add new files; the listing goes back to review.
 * Returns { listing, removedFiles } or null when the listing is not this owner's.
 * Throws { code: 'PHOTO_COUNT' } when the result would have no photos or more than `maxPhotos`.
 */
async function updateListing(db, id, ownerId, value, keepIds, newFiles, maxPhotos) {
  const removedFiles = await transaction(db, async (client) => {
    const owned = await client.query('SELECT id FROM listings WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, ownerId]);
    if (!owned.rows.length) return null;
    const { rows: photos } = await client.query('SELECT id, file FROM listing_photos WHERE listing_id = $1 ORDER BY position, id', [id]);
    const keep = photos.filter((p) => keepIds.includes(Number(p.id)));
    if (keep.length + newFiles.length < 1 || keep.length + newFiles.length > maxPhotos) {
      throw Object.assign(new Error('photo count'), { code: 'PHOTO_COUNT' });
    }
    const drop = photos.filter((p) => !keep.includes(p));
    if (drop.length) await client.query('DELETE FROM listing_photos WHERE id = ANY($1::bigint[])', [drop.map((p) => p.id)]);
    for (const [i, p] of keep.entries()) await client.query('UPDATE listing_photos SET position = $2 WHERE id = $1', [p.id, i]);
    await insertPhotos(client, id, newFiles, keep.length);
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

/** Delete a listing (owner, or anyone when ownerId is null = admin). Returns its photo files, or null. */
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
    `SELECT p.file, l.status, l.owner_id FROM listing_photos p JOIN listings l ON l.id = p.listing_id WHERE p.id = $1`,
    [photoId]
  );
  return rows.length ? { ...rows[0], owner_id: Number(rows[0].owner_id) } : null;
}

module.exports = {
  SCHEMA, migrate, upsertUser, createSession, userForSession, deleteSession,
  getListing, listPublic, listMine, listForAdmin, createListing, updateListing, deleteListing,
  review, photoById,
};
