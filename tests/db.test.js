// Postgres persistence — runs against a real Postgres (embedded-postgres, or TEST_DATABASE_URL).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const sm = require('../shopmap.js');
const db = require('../db.js');
const { startTestPostgres, freePort } = require('./helpers/pg.js');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const LANE = path.join(FIX, 'lane.csv');
const GOOD = path.join(FIX, 'good_profile.csv');
const AWFUL = path.join(FIX, 'awful_profile.csv');
const BAD_ROWS = path.join(__dirname, 'bad_rows.csv');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-'));

let server;
let client;

test.before(async () => {
  server = await startTestPostgres();
  client = new Client({ connectionString: server.url });
  await client.connect();
  await db.migrate(client);
});

test.after(async () => {
  if (client) await client.end();
  if (server) await server.stop();
});

const runCount = async () => Number((await client.query('select count(*) from runs')).rows[0].count);

// env values of null are removed, so a developer's own DATABASE_URL never leaks into a test.
const cli = (args, env) => {
  const childEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) if (v === null) delete childEnv[k];
  return spawnSync(process.execPath, ['shopmap.js', ...args], { cwd: ROOT, encoding: 'utf8', env: childEnv });
};
const emptyEnvFile = () => {
  const p = path.join(tmpDir(), '.env');
  fs.writeFileSync(p, '');
  return p;
};

test('migrate is idempotent and creates the tables', async () => {
  await db.migrate(client);
  const { rows } = await client.query("select table_name from information_schema.tables where table_schema = 'public'");
  const names = rows.map((r) => r.table_name);
  for (const t of ['runs', 'street_rows', 'skipped_rows', 'target_profiles', 'findings']) assert.ok(names.includes(t), t);
});

test('saveRun stores the run, typed rows, skipped rows, profile and findings', async () => {
  const id = await db.saveRun(client, sm.buildReport({ dataFile: BAD_ROWS, targetFile: AWFUL }));
  assert.equal(typeof id, 'number');
  const q = async (sql) => (await client.query(sql, [id])).rows;

  const [run] = await q('select usable_count, skipped_count, street, config, sheet from runs where id = $1');
  assert.equal(run.usable_count, 3);
  assert.equal(run.skipped_count, 6);
  assert.equal(run.street.median_reviews.n, 1);
  assert.equal(run.config.MAX_SAFE_NAME_WORDS, 5);
  assert.equal(run.sheet.title, 'Sri Sai Hardware');

  const rows = await q(
    'select row_id, recorded_time::text, close_time::text, review_count, is_target from street_rows where run_id = $1 order by line'
  );
  assert.deepEqual(rows, [
    { row_id: '1', recorded_time: '18:42:00', close_time: '21:15:00', review_count: 19, is_target: true },
    { row_id: '2', recorded_time: '18:45:00', close_time: '20:30:00', review_count: 27, is_target: false },
    { row_id: '8', recorded_time: '19:02:00', close_time: '20:45:00', review_count: null, is_target: false },
  ]);

  const skipped = await q('select line, reason from skipped_rows where run_id = $1 order by line');
  assert.deepEqual(skipped.map((s) => s.line), [4, 5, 6, 7, 8, 9]);
  assert.match(skipped[1].reason, /review_count "many"/);

  const [profile] = await q('select proposed_title, pincode, landmark, has_permanent_board from target_profiles where run_id = $1');
  assert.deepEqual(profile, {
    proposed_title: 'Sri Sai Hardware Best Cheap Paints Vijayawada',
    pincode: '52001',
    landmark: null,
    has_permanent_board: true,
  });

  const findings = await q('select code, severity, fix from findings where run_id = $1 order by position');
  assert.deepEqual(findings.map((f) => f.code), [
    'TITLE_STUFFING', 'BOARD_MISMATCH', 'PINCODE', 'LANDMARK', 'DESCRIPTION_TOO_LONG', 'DESCRIPTION_HAS_PHONE',
  ]);
  assert.match(findings[0].fix, /Sri Sai Hardware/);
});

test('saveRun keeps 24:00 and after-midnight close times as typed', async () => {
  const dir = tmpDir();
  const data = path.join(dir, 'd.csv');
  fs.writeFileSync(
    data,
    fs.readFileSync(LANE, 'utf8').split('\n')[0] + '\n' +
      '1,18:42,A,yes,x,0,yes,painted,no,NA,NA,NA,NA,l,observed,24:00\n' +
      '2,18:44,B,no,x,9,yes,painted,yes,B,on_door,3,yes,l,observed,00:30\n'
  );
  const id = await db.saveRun(client, sm.buildReport({ dataFile: data, targetFile: GOOD }));
  const { rows } = await client.query('select close_time::text as c from street_rows where run_id = $1 order by line', [id]);
  assert.deepEqual(rows.map((r) => r.c), ['24:00:00', '00:30:00']);
});

test('saveRun is all-or-nothing: a bad row leaves no partial run behind', async () => {
  const before = await runCount();
  const report = sm.buildReport({ dataFile: BAD_ROWS, targetFile: AWFUL });
  report.rows[1].row_id = null; // violates NOT NULL on the second street row
  await assert.rejects(db.saveRun(client, report));
  assert.equal(await runCount(), before);
  assert.equal((await client.query('select 1 as ok')).rows[0].ok, 1); // connection still usable
});

test('a run with no target profile saves without a profile row', async () => {
  const id = await db.saveRun(client, sm.buildReport({ dataFile: LANE, targetFile: path.join(tmpDir(), 'missing.csv') }));
  const { rows } = await client.query('select count(*)::int as n from target_profiles where run_id = $1', [id]);
  assert.equal(rows[0].n, 0);
  const f = await client.query('select code from findings where run_id = $1', [id]);
  assert.deepEqual(f.rows.map((r) => r.code), ['NO_PROFILE']);
});

test('listRuns returns newest first with finding counts', async () => {
  const a = await db.saveRun(client, sm.buildReport({ dataFile: LANE, targetFile: GOOD }));
  const b = await db.saveRun(client, sm.buildReport({ dataFile: LANE, targetFile: AWFUL }));
  const runs = await db.listRuns(client, 2);
  assert.deepEqual(
    runs.map((r) => [r.id, r.usable_count, r.findings, r.high]),
    [[b, 9, 6, 2], [a, 9, 0, 0]]
  );
});

test('--env-file loads DATABASE_URL from the named file', async () => {
  const envFile = path.join(tmpDir(), 'custom.env');
  fs.writeFileSync(envFile, `DATABASE_URL=${server.url}\n`);
  const res = cli(['--data', LANE, '--target', GOOD, '--out', path.join(tmpDir(), 'kit.html'), '--env-file', envFile], {
    DATABASE_URL: null,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Saved run #\d+ to Postgres/);
});

test('CLI saves each run to Postgres when DATABASE_URL is set', async () => {
  const before = await runCount();
  const res = cli(['--data', LANE, '--target', GOOD, '--out', path.join(tmpDir(), 'kit.html')], { DATABASE_URL: server.url });
  assert.equal(res.status, 0, res.stderr);
  const m = /Saved run #(\d+) to Postgres/.exec(res.stdout);
  assert.ok(m, res.stdout.slice(-400));
  assert.equal(await runCount(), before + 1);
  const { rows } = await client.query('select data_file from runs where id = $1', [Number(m[1])]);
  assert.equal(rows[0].data_file, LANE);
});

test('CLI still writes the kit and exits 0 when Postgres is unreachable', async () => {
  const out = path.join(tmpDir(), 'kit.html');
  const port = await freePort(); // nothing listens here
  const res = cli(['--data', LANE, '--target', GOOD, '--out', out], { DATABASE_URL: `postgres://x:y@127.0.0.1:${port}/none` });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /could not save this run/);
  assert.ok(fs.existsSync(out));
});

test('CLI without DATABASE_URL says the run was not saved', () => {
  const res = cli(['--data', LANE, '--target', GOOD, '--out', path.join(tmpDir(), 'kit.html'), '--env-file', emptyEnvFile()], {
    DATABASE_URL: null,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /DATABASE_URL not set — this run was not saved/);
});

test('`runs` lists saved runs; without DATABASE_URL it exits 1 with a hint', async () => {
  const id = await db.saveRun(client, sm.buildReport({ dataFile: LANE, targetFile: AWFUL }));
  const res = cli(['runs'], { DATABASE_URL: server.url });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`#${id} .*9 usable / 0 skipped .*6 findings \\(2 high\\)`));

  const none = cli(['runs', '--env-file', emptyEnvFile()], { DATABASE_URL: null });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /DATABASE_URL/);
});

// ---- final-review fixes ----

test('review #5: a Telugu board survives load, checks, HTML and Postgres unchanged', async () => {
  const dir = tmpDir();
  const telugu = 'శ్రీ సాయి హార్డ్‌వేర్';
  const data = path.join(dir, 'd.csv');
  fs.writeFileSync(
    data,
    fs.readFileSync(LANE, 'utf8').split('\n')[0] + '\n' +
      `1,18:42,${telugu},yes,hardware,0,yes,painted,no,NA,NA,NA,NA,ఎస్‌బిఐ ఏటీఎం ఎదురుగా,observed,21:15\n`
  );
  const target = path.join(dir, 't.csv');
  fs.writeFileSync(target, fs.readFileSync(GOOD, 'utf8').replaceAll('Sri Sai Hardware Stores', telugu));
  const report = sm.buildReport({ dataFile: data, targetFile: target });
  assert.deepEqual(report.findings, []);
  assert.ok(sm.renderHtml(report).includes(telugu));
  const id = await db.saveRun(client, report);
  const { rows } = await client.query(
    'select s.shop_name_board, s.landmark_note, p.board_name from street_rows s join target_profiles p using (run_id) where run_id = $1',
    [id]
  );
  assert.deepEqual(rows[0], { shop_name_board: telugu, landmark_note: 'ఎస్‌బిఐ ఏటీఎం ఎదురుగా', board_name: telugu });
});

test('review #5: migrate refuses a database that cannot store Telugu, in plain words', async () => {
  await client.query("CREATE DATABASE shopmap_win1252 ENCODING 'WIN1252' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'");
  const url = new URL(server.url);
  url.pathname = '/shopmap_win1252';
  await assert.rejects(
    db.withClient(url.toString(), (c) => db.migrate(c)),
    /encoding is WIN1252.*UTF8/s
  );
});
