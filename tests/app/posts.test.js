const test = require('node:test');
const assert = require('node:assert/strict');
const { validatePost } = require('../../app/posts.js');

const TODAY = '2026-12-03';

test('an update becomes a STANDARD post, with an optional button and photo', () => {
  const { value, errors } = validatePost({ kind: 'update', summary: '  New stock of Asian Paints arrived.  ', button: 'LEARN_MORE', url: 'https://example.com/paints', photo_url: 'https://example.com/p.jpg' }, { today: TODAY });
  assert.deepEqual(errors, {});
  assert.deepEqual(value, {
    languageCode: 'en',
    summary: 'New stock of Asian Paints arrived.',
    topicType: 'STANDARD',
    callToAction: { actionType: 'LEARN_MORE', url: 'https://example.com/paints' },
    media: [{ mediaFormat: 'PHOTO', sourceUrl: 'https://example.com/p.jpg' }],
  });
  assert.deepEqual(validatePost({ kind: 'update', summary: 'Open on Sunday', button: 'CALL' }, { today: TODAY }).value.callToAction, { actionType: 'CALL' });
  assert.equal(validatePost({ kind: 'update', summary: 'Hi', button: '' }, { today: TODAY }).value.callToAction, undefined);
});

test('update checks: text needed, at most 1500 characters, a button other than Call needs a web link', () => {
  assert.match(validatePost({ kind: 'update', summary: ' ' }, { today: TODAY }).errors.summary, /Write/);
  assert.match(validatePost({ kind: 'update', summary: 'x'.repeat(1501) }, { today: TODAY }).errors.summary, /1500/);
  assert.match(validatePost({ kind: 'update', summary: 'Hi', button: 'ORDER' }, { today: TODAY }).errors.url, /link/);
  assert.match(validatePost({ kind: 'update', summary: 'Hi', button: 'ORDER', url: 'javascript:alert(1)' }, { today: TODAY }).errors.url, /link/);
  assert.match(validatePost({ kind: 'update', summary: 'Hi', button: 'DANCE' }, { today: TODAY }).errors.button, /button/);
  assert.match(validatePost({ kind: 'update', summary: 'Hi', photo_url: 'http://localhost:8001/photos/1' }, { today: TODAY }).errors.photo_url, /public https/);
});

test('an offer becomes an OFFER post with its title, dates, times, coupon, link and terms', () => {
  const { value, errors } = validatePost({
    kind: 'offer', title: 'Diwali 20% off', summary: '20% off on all paints', start_date: '2026-12-05', end_date: '2026-12-10',
    start_time: '09:00', end_time: '21:30', coupon: 'DIWALI20', redeem_url: 'https://example.com/offer', terms: 'One per customer.',
  }, { today: TODAY });
  assert.deepEqual(errors, {});
  assert.deepEqual(value, {
    languageCode: 'en',
    summary: '20% off on all paints',
    topicType: 'OFFER',
    event: {
      title: 'Diwali 20% off',
      schedule: {
        startDate: { year: 2026, month: 12, day: 5 }, endDate: { year: 2026, month: 12, day: 10 },
        startTime: { hours: 9, minutes: 0, seconds: 0, nanos: 0 }, endTime: { hours: 21, minutes: 30, seconds: 0, nanos: 0 },
      },
    },
    offer: { couponCode: 'DIWALI20', redeemOnlineUrl: 'https://example.com/offer', termsConditions: 'One per customer.' },
  });
  const plain = validatePost({ kind: 'offer', title: 'Sale', summary: 'Sale', start_date: '2026-12-03', end_date: '2026-12-03' }, { today: TODAY });
  assert.deepEqual(plain.errors, {});
  assert.equal(plain.value.offer, undefined);
  assert.deepEqual(Object.keys(plain.value.event.schedule), ['startDate', 'endDate']);
});

test('offer checks: title up to 58, both dates, end not before start or today, end time after start time on one day', () => {
  const base = { kind: 'offer', summary: 'x', title: 'T', start_date: '2026-12-05', end_date: '2026-12-10' };
  const err = (over) => validatePost({ ...base, ...over }, { today: TODAY }).errors;
  assert.match(err({ title: '' }).title, /title/i);
  assert.match(err({ title: 'x'.repeat(59) }).title, /58/);
  assert.match(err({ start_date: '' }).start_date, /date/);
  assert.match(err({ end_date: '2026-13-40' }).end_date, /date/);
  assert.match(err({ end_date: '2026-12-04' }).end_date, /on or after/);
  assert.match(err({ start_date: '2026-11-01', end_date: '2026-12-01' }).end_date, /past/);
  assert.match(err({ start_date: '2026-12-05', end_date: '2026-12-05', start_time: '18:00', end_time: '09:00' }).end_time, /after/);
  assert.match(err({ start_time: '25:00' }).start_time, /time/);
  assert.match(err({ redeem_url: 'ftp://x' }).redeem_url, /link/);
  assert.match(validatePost({ kind: 'event' }, { today: TODAY }).errors.kind, /update or an offer/);
});
