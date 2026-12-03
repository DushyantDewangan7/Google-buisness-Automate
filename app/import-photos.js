'use strict';
/*
 * Moves photos an older LaneMap saved in the uploads folder into the database, where the app now keeps them
 * (Vercel keeps no files). Safe to run again: only photos still missing from the database are read.
 *
 *   npm run app:import-photos      (reads DATABASE_URL and UPLOADS_DIR from .env; uploads/ by default)
 */
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

/** Returns { imported, missing }: how many photos moved in, and the names of files that were not in `dir`. */
async function importPhotos(db, dir) {
  const { rows } = await db.query('SELECT id, file FROM listing_photos WHERE data IS NULL ORDER BY id');
  const missing = [];
  let imported = 0;
  for (const { id, file } of rows) {
    let data;
    try {
      data = fs.readFileSync(path.join(dir, path.basename(file)));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      missing.push(file);
      continue;
    }
    await db.query('UPDATE listing_photos SET data = $2 WHERE id = $1 AND data IS NULL', [id, data]);
    imported++;
  }
  return { imported, missing };
}

async function main() {
  const root = path.join(__dirname, '..');
  const envFile = process.env.ENV_FILE || path.join(root, '.env');
  const env = { ...(fs.existsSync(envFile) ? util.parseEnv(fs.readFileSync(envFile, 'utf8')) : {}), ...process.env };
  if (!env.DATABASE_URL) {
    console.error('Set DATABASE_URL (in .env or the environment) to the database the photos belong to.');
    process.exitCode = 1;
    return;
  }
  const dir = env.UPLOADS_DIR || path.join(root, 'uploads');
  const { Pool } = require('pg');
  const db = new Pool({ connectionString: env.DATABASE_URL, max: 1 });
  try {
    const { imported, missing } = await importPhotos(db, dir);
    console.log(`Moved ${imported} photo(s) from ${dir} into the database.`);
    if (missing.length) console.log(`Not found in that folder (these places show no photo until they are edited): ${missing.join(', ')}`);
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`Could not import photos: ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { importPhotos };
