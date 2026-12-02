'use strict';
/*
 * `npm run app`: start the listings app on the sign-in return address (localhost:8000).
 * Without DATABASE_URL it starts a local Postgres that keeps its data in .pgdata-app/ between runs.
 */
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const root = path.join(__dirname, '..');

async function startLocalPostgres() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const dir = path.join(root, '.pgdata-app');
  const port = Number(process.env.DEV_PG_PORT || 54329);
  const pg = new EmbeddedPostgres({
    databaseDir: dir, user: 'lanemap', password: 'lanemap', port, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
  });
  const fresh = !fs.existsSync(path.join(dir, 'PG_VERSION'));
  if (fresh) await pg.initialise();
  await pg.start();
  if (fresh) await pg.createDatabase('lanemap');
  const stop = async () => {
    await pg.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Local database running (data kept in .pgdata-app/, port ${port}).`);
  return `postgres://lanemap:lanemap@localhost:${port}/lanemap`;
}

(async () => {
  const envFile = process.env.ENV_FILE || path.join(root, '.env');
  if (fs.existsSync(envFile)) {
    for (const [k, v] of Object.entries(util.parseEnv(fs.readFileSync(envFile, 'utf8')))) {
      if (process.env[k] === undefined) process.env[k] = v;
    }
  }
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = await startLocalPostgres();
  await require('./server.js').main();
})().catch((e) => {
  console.error(`Could not start: ${e.message}`);
  process.exit(1);
});
