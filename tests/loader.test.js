// Phase 1 — CONFIG + defensive loader
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sm = require('../shopmap.js');

const ROOT = path.join(__dirname, '..');
const HEADER =
  'row_id,recorded_time,shop_name_board,is_target,category,distance_from_target_m,' +
  'has_permanent_board,board_condition,listed_on_gmaps,gmaps_name,pin_check,' +
  'review_count,has_phone_listed,landmark_note,source,close_time';
const PROFILE_HEADER =
  'owner_name,board_name,proposed_title,shop_no,road,landmark,locality,city,state,' +
  'pincode,phone,primary_category,open_time,close_time,has_permanent_board,description,plus_code';

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

test('clean turns blanks and NA spellings into null and trims real values', () => {
  assert.equal(sm.clean(undefined), null);
  assert.equal(sm.clean('   '), null);
  assert.equal(sm.clean('NA'), null);
  assert.equal(sm.clean('n/a'), null);
  assert.equal(sm.clean('-'), null);
  assert.equal(sm.clean('  Opp. SBI ATM '), 'Opp. SBI ATM');
  assert.equal(sm.clean('none'), 'none'); // a real board_condition value, not unknown
});

test('parseInteger: whole numbers parse, unknown is null, garbage is INVALID', () => {
  assert.equal(sm.parseInteger('19'), 19);
  assert.equal(sm.parseInteger(' 27 '), 27);
  assert.equal(sm.parseInteger('0'), 0);
  assert.equal(sm.parseInteger('-12'), -12);
  assert.equal(sm.parseInteger('NA'), null);
  assert.equal(sm.parseInteger(''), null);
  assert.equal(sm.parseInteger('many'), sm.INVALID);
  assert.equal(sm.parseInteger('18.5'), sm.INVALID);
});

test('parseHHMM returns minutes since midnight and rejects impossible times', () => {
  assert.equal(sm.parseHHMM('18:42'), 1122);
  assert.equal(sm.parseHHMM('9:05'), 545);
  assert.equal(sm.parseHHMM('21.15'), 1275);
  assert.equal(sm.parseHHMM('24:00'), 1440);
  assert.equal(sm.parseHHMM('NA'), null);
  assert.equal(sm.parseHHMM('25:99'), sm.INVALID);
  assert.equal(sm.parseHHMM('18:60'), sm.INVALID);
  assert.equal(sm.parseHHMM('1842'), sm.INVALID);
});

test('parseYesNo accepts common spellings and flags anything else', () => {
  for (const v of ['yes', 'Y', 'TRUE', '1']) assert.equal(sm.parseYesNo(v), true, v);
  for (const v of ['no', 'N', 'false', '0']) assert.equal(sm.parseYesNo(v), false, v);
  assert.equal(sm.parseYesNo('NA'), null);
  assert.equal(sm.parseYesNo('maybe'), sm.INVALID);
});

test('parseCsv handles quoted commas, escaped quotes, CRLF, a BOM, and reports start lines', () => {
  const recs = sm.parseCsv('﻿a,b\r\n1,"x, y"\r\n2,"say ""hi"""\r\n3,"two\nlines"\n4,z\n');
  assert.deepEqual(recs, [
    { line: 1, endLine: 1, fields: ['a', 'b'] },
    { line: 2, endLine: 2, fields: ['1', 'x, y'] },
    { line: 3, endLine: 3, fields: ['2', 'say "hi"'] },
    { line: 4, endLine: 5, fields: ['3', 'two\nlines'] },
    { line: 6, endLine: 6, fields: ['4', 'z'] },
  ]);
});

test('stop-test: bad_rows.csv keeps the 3 good rows and skips the 6 broken ones by line', () => {
  const r = sm.loadRows(path.join(ROOT, 'tests', 'bad_rows.csv'));
  assert.deepEqual(r.rows.map((x) => x.row_id), ['1', '2', '8']);
  assert.deepEqual(r.skipped.map((s) => s.line), [4, 5, 6, 7, 8, 9]);
  const reason = (line) => r.skipped.find((s) => s.line === line).reason;
  assert.match(reason(4), /listed_on_gmaps/);
  assert.match(reason(5), /review_count "many"/);
  assert.match(reason(6), /distance_from_target_m "-12".*negative/);
  assert.match(reason(7), /recorded_time "25:99"/);
  assert.match(reason(8), /7 of 16 columns/);
  assert.match(reason(9), /blank line/i);
});

test('loaded rows carry parsed types', () => {
  const r = sm.loadRows(path.join(ROOT, 'tests', 'bad_rows.csv'));
  const a = r.rows[0];
  assert.equal(a.line, 2);
  assert.equal(a.is_target, true);
  assert.equal(a.recorded_time, 1122);
  assert.equal(a.distance_from_target_m, 0);
  assert.equal(a.review_count, 19);
  assert.equal(a.listed_on_gmaps, true);
  assert.equal(a.close_time, 1275);
  assert.equal(a.board_condition, 'painted');
  assert.equal(a.landmark_note, 'Opp. test transformer, near test ATM');
  assert.equal(r.target, a);
});

test('unknown is null, never 0', () => {
  const p = tmpFile('d.csv', `${HEADER}\n1,18:42,Shop,yes,x,NA,NA,NA,no,NA,NA,NA,NA,NA,observed,NA\n`);
  const r = sm.loadRows(p);
  assert.equal(r.skipped.length, 0);
  const row = r.rows[0];
  assert.equal(row.review_count, null);
  assert.equal(row.distance_from_target_m, null);
  assert.equal(row.has_permanent_board, null);
  assert.equal(row.close_time, null);
});

test('enum values are normalised; unknown enum values skip the row', () => {
  const p = tmpFile(
    'd.csv',
    `${HEADER}\n` +
      `1,18:42,Shop A,yes,x,0,yes,Distributor Brand,yes,A, Same-Building ,3,yes,l,Maps Lookup,NA\n` +
      `2,18:43,Shop B,no,x,5,yes,plastic,yes,B,on_door,3,yes,l,observed,NA\n`
  );
  const r = sm.loadRows(p);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].board_condition, 'distributor_brand');
  assert.equal(r.rows[0].pin_check, 'same_building');
  assert.equal(r.rows[0].source, 'maps_lookup');
  assert.equal(r.skipped[0].line, 3);
  assert.match(r.skipped[0].reason, /board_condition "plastic"/);
});

test('a duplicate row_id skips the later row', () => {
  const p = tmpFile(
    'd.csv',
    `${HEADER}\n1,18:42,A,yes,x,0,yes,painted,yes,A,on_door,3,yes,l,observed,NA\n` +
      `1,18:44,B,no,x,9,yes,painted,yes,B,on_door,3,yes,l,observed,NA\n`
  );
  const r = sm.loadRows(p);
  assert.deepEqual(r.rows.map((x) => x.shop_name_board), ['A']);
  assert.equal(r.skipped[0].line, 3);
  assert.match(r.skipped[0].reason, /row_id "1".*line 2/);
});

test('no target row warns and leaves target null', () => {
  const p = tmpFile('d.csv', `${HEADER}\n1,18:42,A,no,x,0,yes,painted,yes,A,on_door,3,yes,l,observed,NA\n`);
  const r = sm.loadRows(p);
  assert.equal(r.target, null);
  assert.ok(r.warnings.some((w) => /no row has is_target=yes/i.test(w)), r.warnings.join('|'));
});

test('several target rows warn and use the first', () => {
  const p = tmpFile(
    'd.csv',
    `${HEADER}\n1,18:42,A,yes,x,0,yes,painted,yes,A,on_door,3,yes,l,observed,NA\n` +
      `2,18:44,B,yes,x,9,yes,painted,yes,B,on_door,3,yes,l,observed,NA\n`
  );
  const r = sm.loadRows(p);
  assert.equal(r.target.row_id, '1');
  assert.ok(r.warnings.some((w) => /2 rows have is_target=yes.*lines 2, 3/.test(w)), r.warnings.join('|'));
});

test('a missing data file returns a warning instead of throwing', () => {
  const r = sm.loadRows(path.join(os.tmpdir(), 'definitely-not-here-shopmap.csv'));
  assert.deepEqual(r.rows, []);
  assert.ok(r.warnings.some((w) => /not found/.test(w)));
});

test('a header missing a required column warns', () => {
  const p = tmpFile('d.csv', 'row_id,shop_name_board\n1,A\n');
  const r = sm.loadRows(p);
  assert.ok(r.warnings.some((w) => /missing column.*listed_on_gmaps/.test(w)), r.warnings.join('|'));
  assert.equal(r.rows.length, 0);
});

test('trailing blank lines are ignored; interior comma-only rows count as blank', () => {
  const p = tmpFile(
    'd.csv',
    `${HEADER}\n1,18:42,A,yes,x,0,yes,painted,yes,A,on_door,3,yes,l,observed,NA\n,,,,,\n` +
      `2,18:44,B,no,x,9,yes,painted,yes,B,on_door,3,yes,l,observed,NA\n\n\n`
  );
  const r = sm.loadRows(p);
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.skipped.map((s) => s.line), [3]);
  assert.match(r.skipped[0].reason, /blank line/i);
});

test('loadTargetProfile reads one row, NA becomes null, has_permanent_board is a boolean', () => {
  const p = tmpFile(
    't.csv',
    `${PROFILE_HEADER}\nTest Owner,Test Hardware,Test Hardware,12-3,Test Road,"Opp. test tank, lane 2",` +
      `Test Nagar,Vijayawada,Andhra Pradesh,520001,9876543210,Hardware store,09:30,21:15,yes,NA,NA\n`
  );
  const { profile, warnings } = sm.loadTargetProfile(p);
  assert.deepEqual(warnings, []);
  assert.equal(profile.board_name, 'Test Hardware');
  assert.equal(profile.landmark, 'Opp. test tank, lane 2');
  assert.equal(profile.pincode, '520001');
  assert.equal(profile.has_permanent_board, true);
  assert.equal(profile.description, null);
  assert.equal(profile.plus_code, null);
});

test('loadTargetProfile: missing file, empty file, extra rows and bad yes/no warn without throwing', () => {
  const missing = sm.loadTargetProfile(path.join(os.tmpdir(), 'nope-shopmap-target.csv'));
  assert.equal(missing.profile, null);
  assert.ok(missing.warnings.some((w) => /not found/.test(w)));

  const empty = sm.loadTargetProfile(tmpFile('t.csv', `${PROFILE_HEADER}\n`));
  assert.equal(empty.profile, null);
  assert.ok(empty.warnings.some((w) => /no profile row/i.test(w)));

  const two = sm.loadTargetProfile(
    tmpFile('t.csv', `${PROFILE_HEADER}\nA,B,B,1,r,l,x,c,s,520001,1,c,09:00,21:00,maybe,d,NA\nC,D,D,2,r,l,x,c,s,520001,1,c,09:00,21:00,yes,d,NA\n`)
  );
  assert.equal(two.profile.owner_name, 'A');
  assert.equal(two.profile.has_permanent_board, null);
  assert.ok(two.warnings.some((w) => /using the first/i.test(w)), two.warnings.join('|'));
  assert.ok(two.warnings.some((w) => /has_permanent_board "maybe"/.test(w)), two.warnings.join('|'));
});

test('CLI stop-test: exit 0, prints usable/skipped counts with line numbers and reasons', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-')), 'kit.html');
  const res = spawnSync(process.execPath, ['shopmap.js', '--data', 'tests/bad_rows.csv', '--no-db', '--out', out], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /3 usable \/ 6 skipped/);
  assert.match(res.stdout, /line 4: .*listed_on_gmaps/);
  assert.match(res.stdout, /line 9: .*blank line/i);
});

// ---- final-review fixes ----

test('review #1: an unclosed quote skips its own row and the rows after it are still read', () => {
  const p = tmpFile(
    'd.csv',
    `${HEADER}\n1,18:42,A,yes,x,0,yes,painted,yes,A,on_door,3,yes,"Opp. SBI ATM,observed,NA\n` +
      '2,18:44,B,no,x,9,yes,painted,yes,B,on_door,3,yes,l,observed,NA\n' +
      '3,18:46,C,no,x,12,yes,painted,yes,C,on_door,5,yes,l,observed,NA\n' +
      '4,18:48,D,no,x,15,yes,painted,yes,D,on_door,7,yes,l,observed,NA\n'
  );
  const r = sm.loadRows(p);
  assert.deepEqual(r.rows.map((x) => x.row_id), ['2', '3', '4']);
  assert.deepEqual(r.rows.map((x) => x.line), [3, 4, 5]);
  assert.deepEqual(r.skipped.map((s) => s.line), [2]);
  assert.match(r.skipped[0].reason, /unclosed quote/i);
});

test('review #1: a quoted landmark that really spans two lines still loads', () => {
  const p = tmpFile(
    'd.csv',
    `${HEADER}\n1,18:42,A,yes,x,0,yes,painted,yes,A,on_door,3,yes,"Opp. SBI ATM,\nnear tank",observed,NA\n` +
      '2,18:44,B,no,x,9,yes,painted,yes,B,on_door,3,yes,l,observed,NA\n'
  );
  const r = sm.loadRows(p);
  assert.deepEqual(r.rows.map((x) => [x.row_id, x.line]), [['1', 2], ['2', 4]]);
  assert.equal(r.rows[0].landmark_note, 'Opp. SBI ATM,\nnear tank');
  assert.deepEqual(r.skipped, []);
});

test('review #2: a profile row with an unquoted comma is refused with the reason, not shifted', () => {
  const p = tmpFile(
    't.csv',
    `${PROFILE_HEADER}\nTest Owner,Test Hardware,Test Hardware,12-3,Test Road,Opp. transformer, near SBI ATM,Test Nagar,` +
      'Vijayawada,Andhra Pradesh,520001,9876543210,Hardware store,09:30,21:15,yes,Hardware and paints since 2009,NA\n'
  );
  const { profile, warnings, error } = sm.loadTargetProfile(p);
  assert.equal(profile, null);
  assert.match(error, /18 values but the header has 17.*unquoted comma/i);
  assert.ok(warnings.some((w) => /unquoted comma/.test(w)), warnings.join('|'));
});

test('review #2: a profile row that only has a trailing comma still loads', () => {
  const p = tmpFile(
    't.csv',
    `${PROFILE_HEADER}\nTest Owner,Test Hardware,Test Hardware,12-3,Test Road,"Opp. test tank, lane 2",` +
      'Test Nagar,Vijayawada,Andhra Pradesh,520001,9876543210,Hardware store,09:30,21:15,yes,NA,NA,\n'
  );
  const { profile, warnings } = sm.loadTargetProfile(p);
  assert.deepEqual(warnings, []);
  assert.equal(profile.pincode, '520001');
});

test('review #4: times exported with seconds (Google Sheets / Excel) are read', () => {
  assert.equal(sm.parseHHMM('18:42:00'), 1122);
  assert.equal(sm.parseHHMM('21:15:30'), 1275);
  assert.equal(sm.parseHHMM('18:42:60'), sm.INVALID);
  const p = tmpFile('d.csv', `${HEADER}\n1,18:42:00,A,yes,x,0,yes,painted,yes,A,on_door,3,yes,l,observed,21:15:00\n`);
  const r = sm.loadRows(p);
  assert.deepEqual(r.skipped, []);
  assert.equal(r.rows[0].close_time, 1275);
});
