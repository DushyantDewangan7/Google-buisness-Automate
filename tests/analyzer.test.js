// Phase 2 — Street analyzer. Expected values are hand-computed from tests/fixtures/lane.csv:
// 1 target + 8 neighbours. Neighbour reviews 40,12,7,25 → sorted 7,12,25,40 → median 18.5 (n=4).
// Neighbour close times 21:00, 21:30, 20:45, 21:15, 00:30(+24h) → median 21:15 (n=5). Target closes 22:00.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const sm = require('../shopmap.js');

const LANE = path.join(__dirname, 'fixtures', 'lane.csv');
const laneRows = () => sm.loadRows(LANE).rows;

test('titleProblems flags word count, banned terms and the city name', () => {
  const p = sm.titleProblems('Sri Sai Hardware Best Cheap Paints Vijayawada', sm.CONFIG, 'Vijayawada');
  const all = p.join(' | ');
  assert.match(all, /7 words/);
  assert.match(all, /"best"/);
  assert.match(all, /"cheap"/);
  assert.match(all, /Vijayawada/);
});

test('titleProblems matches banned terms as whole words only, including no.1 and 24/7', () => {
  assert.deepEqual(sm.titleProblems('Topaz Traders', sm.CONFIG, 'Vijayawada'), []);
  assert.deepEqual(sm.titleProblems('Sri Sai Hardware', sm.CONFIG, null), []);
  assert.match(sm.titleProblems('No.1 Paints', sm.CONFIG, null).join(), /"no\.1"/);
  assert.match(sm.titleProblems('Open 24/7 Store', sm.CONFIG, null).join(), /"24\/7"/);
});

test('titleProblems word limit follows CONFIG', () => {
  const cfg = { ...sm.CONFIG, MAX_SAFE_NAME_WORDS: 3 };
  assert.deepEqual(sm.titleProblems('Sri Sai Hardware Stores', sm.CONFIG, null), []);
  assert.match(sm.titleProblems('Sri Sai Hardware Stores', cfg, null).join(), /4 words/);
});

test('listed rate counts neighbours on Maps, excluding his row', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, { city: 'Vijayawada' });
  assert.deepEqual(s.listed, { count: 5, of: 8, rate: 0.625 });
});

test('risky boards are counted by kind', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, {});
  assert.equal(s.risky_boards.count, 5);
  assert.equal(s.risky_boards.of, 8);
  assert.deepEqual(s.risky_boards.by, { flex: 2, distributor_brand: 1, none: 1, handwritten: 1 });
});

test('pin problems are counted per bucket; wrong_block + no_pin are the problems', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, {});
  assert.deepEqual(s.pin_problems.by, { on_door: 2, same_building: 1, wrong_block: 1, no_pin: 1, unknown: 3 });
  assert.equal(s.pin_problems.problems, 2);
});

test('median reviews is a median of neighbours, carried with n', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, {});
  assert.deepEqual(s.median_reviews, { value: 18.5, n: 4, enough: true });
});

test('median close time rolls after-midnight closers forward, neighbours only', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, {});
  assert.deepEqual(s.median_close_time, { value: 1275, n: 5, enough: true });
  assert.equal(sm.fmtHHMM(s.median_close_time.value), '21:15');
});

test('keyword-stuffed neighbour Maps names are counted', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, { city: 'Vijayawada' });
  assert.equal(s.keyword_stuffed.count, 2);
  assert.equal(s.keyword_stuffed.of, 5);
  assert.deepEqual(s.keyword_stuffed.names, ['Shop Two Best Hardware Vijayawada', 'Shop Six Cheap Pipes']);
});

test('target vs street: listed, late-hour advantage and review goal', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, {});
  assert.deepEqual(s.target_vs_street, {
    present: true,
    shop_name: 'Target Hardware',
    listed: false,
    board_condition: 'painted',
    pin_check: null,
    close_time: 1320,
    close_gap_min: 45,
    closes_later: true,
    review_count: null,
    review_goal: 23, // ceil(18.5 * 1.2 = 22.2)
    reviews_needed: null, // unknown reviews are not zero reviews
  });
});

test('his profile close time beats his row; a 15-minute gap is not an advantage', () => {
  const s = sm.analyzeStreet(laneRows(), sm.CONFIG, { targetProfile: { close_time: '21:30' } });
  assert.equal(s.target_vs_street.close_time, 1290);
  assert.equal(s.target_vs_street.close_gap_min, 15);
  assert.equal(s.target_vs_street.closes_later, false);
});

test('review goal has no floating-point creep: median 25 x 1.2 is 30, not 31', () => {
  const rows = laneRows();
  for (const r of rows) if (!r.is_target && r.review_count !== null) r.review_count = 25;
  rows[0].review_count = 22;
  const s = sm.analyzeStreet(rows, sm.CONFIG, {});
  assert.equal(s.target_vs_street.review_goal, 30);
  assert.equal(s.target_vs_street.reviews_needed, 8);
});

test('deleting review counts shifts the median, drops n, and goes "too few" below the minimum', () => {
  const rows = laneRows();
  rows.find((r) => r.row_id === '2').review_count = null; // drop the 40
  let s = sm.analyzeStreet(rows, sm.CONFIG, {});
  assert.deepEqual(s.median_reviews, { value: 12, n: 3, enough: true });

  rows.find((r) => r.row_id === '3').review_count = null; // drop the 12 → n=2
  s = sm.analyzeStreet(rows, sm.CONFIG, {});
  assert.deepEqual(s.median_reviews, { value: null, n: 2, enough: false });
  assert.equal(s.target_vs_street.review_goal, null);
});

test('no target row and no rows at all still analyse without crashing', () => {
  const rows = laneRows().filter((r) => !r.is_target);
  const s = sm.analyzeStreet(rows, sm.CONFIG, {});
  assert.equal(s.target_vs_street.present, false);
  assert.equal(s.listed.of, 8);

  const empty = sm.analyzeStreet([], sm.CONFIG, {});
  assert.deepEqual(empty.listed, { count: 0, of: 0, rate: null });
  assert.equal(empty.median_reviews.enough, false);
  assert.equal(empty.median_close_time.enough, false);
  assert.equal(empty.target_vs_street.present, false);
});
