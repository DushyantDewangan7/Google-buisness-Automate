// Phase 3 — Pre-flight readiness check
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const sm = require('../shopmap.js');

const FIX = path.join(__dirname, 'fixtures');
const good = () => sm.loadTargetProfile(path.join(FIX, 'good_profile.csv')).profile;
const awful = () => sm.loadTargetProfile(path.join(FIX, 'awful_profile.csv')).profile;
const paintedStreet = { target_vs_street: { present: true, board_condition: 'painted' } };
const codes = (findings) => findings.map((f) => f.code).sort();

test('similarity matches Python difflib.SequenceMatcher ratios', () => {
  // Oracle values computed with CPython difflib.SequenceMatcher(None, a, b).ratio()
  const cases = [
    ['sri sai hardware', 'sri sai hardware best cheap paints vijayawada', 0.52459],
    ['sri sai hardware', 'sri sai hardware stores', 0.820513],
    ['sri sai hardware', 'sai paints & hardware', 0.648649],
    ['lakshmi general stores', 'sri lakshmi general store', 0.893617],
    ['abcd', 'dcba', 0.25],
    ['test hardware', 'test hardware', 1.0],
  ];
  for (const [a, b, want] of cases) assert.ok(Math.abs(sm.similarity(a, b) - want) < 1e-5, `${a} / ${b}: ${sm.similarity(a, b)}`);
});

test('stop-test: the deliberately awful profile returns 6 findings, high severity first', () => {
  const f = sm.checkProfile(awful(), paintedStreet, sm.CONFIG);
  assert.deepEqual(codes(f), [
    'BOARD_MISMATCH', 'DESCRIPTION_HAS_PHONE', 'DESCRIPTION_TOO_LONG', 'LANDMARK', 'PINCODE', 'TITLE_STUFFING',
  ]);
  assert.deepEqual(f.map((x) => x.severity), ['high', 'high', 'medium', 'medium', 'medium', 'medium']);
});

test('every finding carries code, severity, what, why and a plain-language fix', () => {
  for (const x of sm.checkProfile(awful(), paintedStreet, sm.CONFIG)) {
    assert.ok(['high', 'medium', 'low'].includes(x.severity), x.code);
    for (const k of ['code', 'what', 'why', 'fix']) assert.ok(typeof x[k] === 'string' && x[k].length > 10 || k === 'code', `${x.code}.${k}`);
  }
});

test('a clean profile with a painted board has no findings', () => {
  assert.deepEqual(sm.checkProfile(good(), paintedStreet, sm.CONFIG), []);
});

test('call test #4: MAX_SAFE_NAME_WORDS 5 → 3 makes a 4-word title a finding', () => {
  const three = { ...sm.CONFIG, MAX_SAFE_NAME_WORDS: 3 };
  // his board itself has 4 words: the name may stay, but now it is flagged for a careful video
  const f = sm.checkProfile(good(), paintedStreet, three);
  assert.deepEqual(codes(f), ['TITLE_WORDS_ON_BOARD']);
  assert.match(f[0].what, /4 words/);
  // a title that adds a word to a 3-word board is stuffing
  const p = good();
  p.board_name = 'Sri Sai Hardware';
  const g = sm.checkProfile(p, paintedStreet, three);
  assert.ok(g.some((x) => x.code === 'TITLE_STUFFING' && /4 words/.test(x.what)), codes(g).join());
});

test('title stuffing fix points at the board name', () => {
  const f = sm.checkProfile(awful(), paintedStreet, sm.CONFIG).find((x) => x.code === 'TITLE_STUFFING');
  assert.match(f.fix, /Sri Sai Hardware/);
  assert.match(f.what, /"best"/);
});

test('board vs title uses BOARD_MATCH_MIN and ignores case and spacing', () => {
  const p = good();
  p.board_name = 'Sri Sai Hardware';
  p.proposed_title = 'Sai Paints & Hardware'; // 0.6486 < 0.70
  assert.deepEqual(codes(sm.checkProfile(p, paintedStreet, sm.CONFIG)), ['BOARD_MISMATCH']);
  p.proposed_title = 'Sri Sai Hardware Stores'; // 0.8205
  assert.deepEqual(sm.checkProfile(p, paintedStreet, sm.CONFIG), []);
  p.board_name = 'SRI SAI  HARDWARE';
  p.proposed_title = 'Sri Sai Hardware';
  assert.deepEqual(sm.checkProfile(p, paintedStreet, sm.CONFIG), []);
});

test('no permanent board, or not recorded, is high severity', () => {
  for (const v of [false, null]) {
    const p = good();
    p.has_permanent_board = v;
    const f = sm.checkProfile(p, paintedStreet, sm.CONFIG);
    assert.deepEqual(codes(f), ['NO_PERMANENT_BOARD'], String(v));
    assert.equal(f[0].severity, 'high');
  }
});

test('his observed flex/distributor/handwritten board is a medium signage risk', () => {
  for (const board of ['flex', 'distributor_brand', 'handwritten']) {
    const f = sm.checkProfile(good(), { target_vs_street: { present: true, board_condition: board } }, sm.CONFIG);
    assert.deepEqual(codes(f), ['SIGNAGE_RISKY'], board);
    assert.equal(f[0].severity, 'medium');
  }
  assert.deepEqual(sm.checkProfile(good(), null, sm.CONFIG), []);
});

test('hours: missing, equal, 24h claims and impossible times are findings; overnight is fine', () => {
  const hours = (open, close) => {
    const p = good();
    p.open_time = open;
    p.close_time = close;
    return codes(sm.checkProfile(p, paintedStreet, sm.CONFIG));
  };
  assert.deepEqual(hours(null, '21:15'), ['HOURS']);
  assert.deepEqual(hours('09:30', null), ['HOURS']);
  assert.deepEqual(hours('10:00', '10:00'), ['HOURS']);
  assert.deepEqual(hours('24 hours', '24 hours'), ['HOURS']);
  assert.deepEqual(hours('00:00', '24:00'), ['HOURS']);
  assert.deepEqual(hours('09:30', '25:00'), ['HOURS']);
  assert.deepEqual(hours('09:30', '21:15'), []);
  assert.deepEqual(hours('18:00', '01:00'), []);
});

test('PIN code must be 6 digits not starting with 0', () => {
  const pin = (v) => {
    const p = good();
    p.pincode = v;
    return codes(sm.checkProfile(p, paintedStreet, sm.CONFIG));
  };
  assert.deepEqual(pin('520001'), []);
  for (const bad of ['52001', '020001', '5200 01', '5200011', null]) assert.deepEqual(pin(bad), ['PINCODE'], String(bad));
});

test('landmark must exist and be at least MIN_LANDMARK_CHARS long', () => {
  const lm = (v) => {
    const p = good();
    p.landmark = v;
    return codes(sm.checkProfile(p, paintedStreet, sm.CONFIG));
  };
  assert.deepEqual(lm(null), ['LANDMARK']);
  assert.deepEqual(lm('Opp ATM'), ['LANDMARK']); // 7 chars
  assert.deepEqual(lm('Opp. SBI ATM'), []); // 12 chars
});

test('description: over MAX_DESCRIPTION_CHARS, or a phone number in any common spacing', () => {
  const desc = (v) => {
    const p = good();
    p.description = v;
    return codes(sm.checkProfile(p, paintedStreet, sm.CONFIG));
  };
  assert.deepEqual(desc('x'.repeat(751)), ['DESCRIPTION_TOO_LONG']);
  assert.deepEqual(desc('x'.repeat(750)), []);
  assert.deepEqual(desc('Call 9876543210 for paints'), ['DESCRIPTION_HAS_PHONE']);
  assert.deepEqual(desc('Call 98765 43210'), ['DESCRIPTION_HAS_PHONE']);
  assert.deepEqual(desc('Call +91-98765-43210'), ['DESCRIPTION_HAS_PHONE']);
  assert.deepEqual(desc('Since 2009, open 7 days a week'), []);
  assert.deepEqual(desc(null), []);
});

test('a missing title is a finding; a missing profile is one finding, not a crash', () => {
  const p = good();
  p.proposed_title = null;
  assert.deepEqual(codes(sm.checkProfile(p, paintedStreet, sm.CONFIG)), ['TITLE_MISSING']);
  assert.deepEqual(codes(sm.checkProfile(null, paintedStreet, sm.CONFIG)), ['NO_PROFILE']);
});

// ---- final-review fixes ----

test('review #3: words that are really on his board are not called stuffing', () => {
  for (const name of ['Famous Bakery', 'Vijayawada Paints', 'Sri Lakshmi Venkateswara General Hardware Stores']) {
    const p = good();
    p.board_name = name;
    p.proposed_title = name;
    const f = sm.checkProfile(p, paintedStreet, sm.CONFIG);
    assert.deepEqual(codes(f), ['TITLE_WORDS_ON_BOARD'], name);
    assert.equal(f[0].severity, 'medium');
    assert.doesNotMatch(f[0].fix, /Use only the name on the board/);
  }
});

test('review #3: stuffing added on top of a board word is still stuffing, naming only the added words', () => {
  const p = good();
  p.board_name = 'Famous Bakery';
  p.proposed_title = 'Famous Bakery Best Cakes';
  const stuffing = sm.checkProfile(p, paintedStreet, sm.CONFIG).find((x) => x.code === 'TITLE_STUFFING');
  assert.ok(stuffing);
  assert.match(stuffing.what, /"best"/);
  assert.doesNotMatch(stuffing.what, /"famous"/i);
});

test('review #4: profile hours with seconds are not a finding', () => {
  const p = good();
  p.open_time = '09:30:00';
  p.close_time = '21:15:00';
  assert.deepEqual(sm.checkProfile(p, paintedStreet, sm.CONFIG), []);
});
