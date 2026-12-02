'use strict';
/*
 * Postgres persistence for ShopMap Ready.
 * Every CLI run is one row in `runs`, with the typed street rows, the skipped rows,
 * his profile and the findings hanging off it — so a re-run after fixing the profile
 * sits next to the first one and the two can be compared.
 * The CSV files stay the input; Postgres is the record of each run.
 */
const { Client } = require('pg');

const MIGRATION_LOCK = 72_401_117; // arbitrary constant: serialises concurrent first runs

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id            BIGSERIAL PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  data_file     TEXT NOT NULL,
  target_file   TEXT NOT NULL,
  usable_count  INTEGER NOT NULL,
  skipped_count INTEGER NOT NULL,
  config        JSONB NOT NULL,
  street        JSONB NOT NULL,
  sheet         JSONB,
  warnings      JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS runs_created_at_idx ON runs (created_at DESC);

CREATE TABLE IF NOT EXISTS street_rows (
  run_id                 BIGINT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  line                   INTEGER NOT NULL,
  row_id                 TEXT NOT NULL,
  recorded_time          TIME,
  shop_name_board        TEXT NOT NULL,
  is_target              BOOLEAN NOT NULL,
  category               TEXT,
  distance_from_target_m INTEGER CHECK (distance_from_target_m >= 0),
  has_permanent_board    BOOLEAN,
  board_condition        TEXT CHECK (board_condition IN ('painted', 'flex', 'distributor_brand', 'handwritten', 'none')),
  listed_on_gmaps        BOOLEAN NOT NULL,
  gmaps_name             TEXT,
  pin_check              TEXT CHECK (pin_check IN ('on_door', 'same_building', 'wrong_block', 'no_pin')),
  review_count           INTEGER CHECK (review_count >= 0),
  has_phone_listed       BOOLEAN,
  landmark_note          TEXT,
  source                 TEXT CHECK (source IN ('observed', 'maps_lookup', 'asked_owner')),
  close_time             TIME,
  PRIMARY KEY (run_id, row_id)
);

CREATE TABLE IF NOT EXISTS skipped_rows (
  run_id BIGINT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  line   INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, line)
);

CREATE TABLE IF NOT EXISTS target_profiles (
  run_id              BIGINT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  owner_name          TEXT,
  board_name          TEXT,
  proposed_title      TEXT,
  shop_no             TEXT,
  road                TEXT,
  landmark            TEXT,
  locality            TEXT,
  city                TEXT,
  state               TEXT,
  pincode             TEXT,
  phone               TEXT,
  primary_category    TEXT,
  open_time           TEXT,
  close_time          TEXT,
  has_permanent_board BOOLEAN,
  description         TEXT,
  plus_code           TEXT
);

CREATE TABLE IF NOT EXISTS findings (
  run_id   BIGINT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  code     TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  what     TEXT NOT NULL,
  why      TEXT NOT NULL,
  fix      TEXT NOT NULL,
  PRIMARY KEY (run_id, position)
);

-- Google Business Profile sign-in (read-only scope). Holds a refresh token: keep this database private.
CREATE TABLE IF NOT EXISTS gbp_tokens (
  id            BIGSERIAL PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  client_id     TEXT NOT NULL,
  scope         TEXT,
  access_token  TEXT NOT NULL,
  refresh_token TEXT,
  expires_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS gbp_tokens_client_idx ON gbp_tokens (client_id, id DESC);
`;

const ROW_COLUMNS = [
  'line', 'row_id', 'recorded_time', 'shop_name_board', 'is_target', 'category',
  'distance_from_target_m', 'has_permanent_board', 'board_condition', 'listed_on_gmaps',
  'gmaps_name', 'pin_check', 'review_count', 'has_phone_listed', 'landmark_note', 'source', 'close_time',
];
const PROFILE_COLUMNS = [
  'owner_name', 'board_name', 'proposed_title', 'shop_no', 'road', 'landmark', 'locality', 'city',
  'state', 'pincode', 'phone', 'primary_category', 'open_time', 'close_time', 'has_permanent_board',
  'description', 'plus_code',
];
const TIME_COLUMNS = new Set(['recorded_time', 'close_time']);

const placeholders = (n, from = 1) => Array.from({ length: n }, (_, i) => `$${i + from}`).join(', ');

/** Minutes since midnight → Postgres TIME text. 1440 stays "24:00" (valid in Postgres). */
function minutesToTime(min) {
  if (min === null || min === undefined) return null;
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

async function withClient(url, fn) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  client.on('error', () => {}); // a dropped connection surfaces through the pending query instead
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Create the tables if they are missing. Safe to run on every start, and from two processes at once. */
async function migrate(client) {
  const { rows } = await client.query('SHOW server_encoding');
  const encoding = rows[0].server_encoding;
  if (encoding !== 'UTF8') {
    throw new Error(
      `this database's encoding is ${encoding}, which cannot store Telugu shop names. ` +
        "Use a UTF8 database, e.g. CREATE DATABASE shopmap ENCODING 'UTF8' TEMPLATE template0; (docker compose up -d gives one)."
    );
  }
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await client.query(SCHEMA);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

/** Save one report (from shopmap.buildReport) in a single transaction. Returns the run id. */
async function saveRun(client, report) {
  await client.query('BEGIN');
  try {
    const { rows } = await client.query(
      `INSERT INTO runs (data_file, target_file, usable_count, skipped_count, config, street, sheet, warnings)
       VALUES (${placeholders(8)}) RETURNING id`,
      [
        report.data_file,
        report.target_file,
        report.rows.length,
        report.skipped.length,
        JSON.stringify(report.config),
        JSON.stringify(report.street),
        report.sheet ? JSON.stringify(report.sheet) : null,
        JSON.stringify(report.warnings),
      ]
    );
    const runId = rows[0].id;

    for (const r of report.rows) {
      await client.query(
        `INSERT INTO street_rows (run_id, ${ROW_COLUMNS.join(', ')}) VALUES (${placeholders(ROW_COLUMNS.length + 1)})`,
        [runId, ...ROW_COLUMNS.map((c) => (TIME_COLUMNS.has(c) ? minutesToTime(r[c]) : r[c]))]
      );
    }
    for (const s of report.skipped) {
      await client.query('INSERT INTO skipped_rows (run_id, line, reason) VALUES ($1, $2, $3)', [runId, s.line, s.reason]);
    }
    if (report.profile) {
      await client.query(
        `INSERT INTO target_profiles (run_id, ${PROFILE_COLUMNS.join(', ')}) VALUES (${placeholders(PROFILE_COLUMNS.length + 1)})`,
        [runId, ...PROFILE_COLUMNS.map((c) => report.profile[c])]
      );
    }
    for (const [i, f] of report.findings.entries()) {
      await client.query(
        'INSERT INTO findings (run_id, position, code, severity, what, why, fix) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [runId, i, f.code, f.severity, f.what, f.why, f.fix]
      );
    }
    await client.query('COMMIT');
    return Number(runId);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

/** Most recent runs first, with how many findings each had. */
async function listRuns(client, limit = 10) {
  const { rows } = await client.query(
    `SELECT r.id, r.created_at, r.data_file, r.target_file, r.usable_count, r.skipped_count,
            count(f.run_id)::int AS findings,
            count(f.run_id) FILTER (WHERE f.severity = 'high')::int AS high
       FROM runs r
       LEFT JOIN findings f ON f.run_id = r.id
      GROUP BY r.id
      ORDER BY r.id DESC
      LIMIT $1`,
    [limit]
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

async function saveGbpToken(client, clientId, t) {
  const { rows } = await client.query(
    'INSERT INTO gbp_tokens (client_id, scope, access_token, refresh_token, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [clientId, t.scope, t.access_token, t.refresh_token, t.expires_at]
  );
  return Number(rows[0].id);
}

async function latestGbpToken(client, clientId) {
  const { rows } = await client.query(
    'SELECT id, scope, access_token, refresh_token, expires_at FROM gbp_tokens WHERE client_id = $1 ORDER BY id DESC LIMIT 1',
    [clientId]
  );
  return rows.length ? { ...rows[0], id: Number(rows[0].id) } : null;
}

async function updateGbpToken(client, id, t) {
  await client.query(
    'UPDATE gbp_tokens SET scope = $2, access_token = $3, refresh_token = $4, expires_at = $5 WHERE id = $1',
    [id, t.scope, t.access_token, t.refresh_token, t.expires_at]
  );
}

module.exports = {
  SCHEMA, withClient, migrate, saveRun, listRuns, minutesToTime,
  saveGbpToken, latestGbpToken, updateGbpToken,
};
