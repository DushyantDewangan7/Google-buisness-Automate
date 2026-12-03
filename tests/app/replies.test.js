const test = require('node:test');
const assert = require('node:assert/strict');
const { starsOf, validateRules, pickReply, fillTemplate, triage } = require('../../app/replies.js');

const review = (over = {}) => ({
  reviewId: 'r1',
  reviewer: { displayName: 'Ravi Kumar' },
  starRating: 'FIVE',
  comment: 'Good service',
  createTime: '2026-12-03T10:00:00Z',
  updateTime: '2026-12-03T10:00:00Z',
  ...over,
});

test("reads Google's star words as numbers; anything else is 0", () => {
  assert.deepEqual(['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'STAR_RATING_UNSPECIFIED', undefined].map(starsOf), [1, 2, 3, 4, 5, 0, 0]);
});

test('fills {name}, {first_name}, {business} and {stars}; an anonymous reviewer becomes "there"', () => {
  const t = 'Thank you {first_name} ({name}) for {stars} stars at {business}!';
  assert.equal(fillTemplate(t, { review: review(), business: 'Sri Sai Hardware' }), 'Thank you Ravi (Ravi Kumar) for 5 stars at Sri Sai Hardware!');
  assert.equal(fillTemplate('Hi {first_name}', { review: review({ reviewer: { isAnonymous: true } }), business: 'X' }), 'Hi there');
  assert.equal(fillTemplate('Hi {unknown}', { review: review(), business: 'X' }), 'Hi {unknown}');
});

test('per-star mode uses the template for that star; same mode uses one template for every star', () => {
  const perStar = { mode: 'per_star', templates: { 1: 'Sorry', 2: 'Sorry too', 3: 'Thanks', 4: 'Thanks!', 5: 'Thanks a lot!' } };
  assert.equal(pickReply(perStar, review({ starRating: 'ONE' })), 'Sorry');
  assert.equal(pickReply(perStar, review({ starRating: 'FIVE' })), 'Thanks a lot!');
  const same = { mode: 'same', templates: { all: 'Thank you {first_name}' } };
  assert.equal(pickReply(same, review({ starRating: 'TWO' })), 'Thank you {first_name}');
  assert.equal(pickReply({ mode: 'per_star', templates: { 1: '', 5: 'x' } }, review({ starRating: 'ONE' })), null);
});

test('validateRules keeps trimmed templates, checks mode and length, needs one reply to switch on, and checks replies first unless told not to', () => {
  const ok = validateRules({ mode: 'per_star', enabled: true, review_first: false, reply_older: false, templates: { 1: '  Sorry {first_name}  ', 5: 'Thanks', 9: 'ignored' } });
  assert.deepEqual(ok.errors, {});
  assert.deepEqual(ok.value, { mode: 'per_star', enabled: true, review_first: false, reply_older: false, templates: { 1: 'Sorry {first_name}', 2: '', 3: '', 4: '', 5: 'Thanks' } });

  const same = validateRules({ mode: 'same', templates: { all: 'Hi' } });
  assert.deepEqual(same.value.templates, { all: 'Hi' });
  assert.equal(same.value.review_first, true, 'checking replies first is the safe default');
  assert.match(validateRules({ mode: 'weird', templates: {} }).errors.mode, /one reply for every star|each star/);
  assert.match(validateRules({ mode: 'per_star', enabled: true, templates: {} }).errors.templates, /at least one/);
  assert.match(validateRules({ mode: 'same', enabled: true, templates: { all: 'x'.repeat(4001) } }).errors.templates, /4000/);
});

const RULES = { enabled: true, review_first: false, reply_older: false, enabled_at: '2026-12-03T09:00:00Z', mode: 'per_star', templates: { 1: 'Sorry {first_name}, please call us.', 2: '', 3: 'Thanks', 4: 'Thanks', 5: 'Thank you {first_name}!' } };
const T = (r, rules = RULES, settled = new Set()) => triage(rules, r, { business: 'Sri Sai Hardware', settled });

test('triage posts the star reply for a new review when auto-reply is on and checking first is off', () => {
  assert.deepEqual(T(review()), { action: 'post', reply: 'Thank you Ravi!', reason: null });
});

test('triage skips: already answered on Google, already handled here, auto-reply off, or older than switching on', () => {
  assert.equal(T(review({ reviewReply: { comment: 'Hi' } })).action, 'skip');
  assert.equal(T(review(), RULES, new Set(['r1'])).action, 'skip');
  assert.equal(T(review(), { ...RULES, enabled: false }).action, 'skip');
  assert.equal(T(review({ createTime: '2026-12-01T09:00:00Z' })).action, 'skip');
  assert.equal(T(review({ createTime: '2026-12-01T09:00:00Z' }), { ...RULES, reply_older: true }).action, 'post');
});

test('triage waits for the owner: no reply set for that star, an angry or legal word, or checking first is on', () => {
  const blank = T(review({ starRating: 'TWO' }));
  assert.deepEqual([blank.action, blank.reply], ['queue', '']);
  assert.match(blank.reason, /No reply is set for 2-star reviews/);

  const legal = T(review({ starRating: 'ONE', comment: 'They cheated me, I want a REFUND or I go to consumer court' }));
  assert.equal(legal.action, 'queue');
  assert.equal(legal.reply, 'Sorry Ravi, please call us.');
  assert.match(legal.reason, /refund|court|cheat/i);

  const checkFirst = T(review(), { ...RULES, review_first: true });
  assert.deepEqual([checkFirst.action, checkFirst.reply], ['queue', 'Thank you Ravi!']);
  assert.match(checkFirst.reason, /check/i);
});
