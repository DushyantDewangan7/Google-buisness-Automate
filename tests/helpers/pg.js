// Test utility: a real, throwaway Postgres for the suite (embedded-postgres), or TEST_DATABASE_URL if set.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startTestPostgres() {
  if (process.env.TEST_DATABASE_URL) return { url: process.env.TEST_DATABASE_URL, stop: async () => {} };
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-pg-'));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: dir, user: 'shopmap', password: 'shopmap', port, persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], // like production (docker postgres is UTF8), not the OS code page
    onLog: () => {}, onError: () => {},
  });
  await server.initialise();
  await server.start();
  await server.createDatabase('shopmap_test');
  return {
    url: `postgres://shopmap:shopmap@localhost:${port}/shopmap_test`,
    stop: async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { startTestPostgres, freePort };
