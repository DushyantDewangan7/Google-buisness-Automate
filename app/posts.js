'use strict';
/*
 * Google Business posts from the LaneMap form.
 *   kind 'update' → topicType STANDARD: text, optional button (Learn more, Book, Order, Buy, Sign up, Call) and photo.
 *   kind 'offer'  → topicType OFFER: title (≤ 58), dates, optional times, coupon, redeem link, terms, photo.
 * Google takes no button on an offer, and fetches a photo itself, so a photo must be a public https address.
 */

const BUTTONS = ['LEARN_MORE', 'BOOK', 'ORDER', 'SHOP', 'SIGN_UP', 'CALL'];
const MAX_SUMMARY = 1500;
const MAX_TITLE = 58;

const text = (v) => (typeof v === 'string' ? v.trim() : '');

function webLink(v) {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function publicPhoto(v) {
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.|\[::1\])/.test(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function day(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(v));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { iso: m[0], value: { year: y, month: mo, day: d } };
}

function clock(v) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text(v));
  return m ? { minutes: Number(m[1]) * 60 + Number(m[2]), value: { hours: Number(m[1]), minutes: Number(m[2]), seconds: 0, nanos: 0 } } : null;
}

/** input: the form fields; today: 'YYYY-MM-DD' in the business's own timezone. → { value: localPost body, errors } */
function validatePost(input = {}, { today } = {}) {
  const errors = {};
  const kind = input.kind;
  if (kind !== 'update' && kind !== 'offer') {
    errors.kind = 'Choose an update or an offer.';
    return { value: null, errors };
  }

  const summary = text(input.summary);
  if (!summary) errors.summary = kind === 'offer' ? 'Write the offer details.' : 'Write what is new.';
  else if (summary.length > MAX_SUMMARY) errors.summary = `Keep it to ${MAX_SUMMARY} characters.`;

  const post = { languageCode: 'en', summary, topicType: kind === 'offer' ? 'OFFER' : 'STANDARD' };

  if (text(input.photo_url)) {
    const photo = publicPhoto(text(input.photo_url));
    if (!photo) errors.photo_url = 'Google fetches the photo itself, so give a public https address (or leave it blank).';
    else post.media = [{ mediaFormat: 'PHOTO', sourceUrl: photo }];
  }

  if (kind === 'update') {
    const button = text(input.button);
    if (button) {
      if (!BUTTONS.includes(button)) errors.button = 'Choose a button from the list.';
      else if (button === 'CALL') post.callToAction = { actionType: 'CALL' };
      else {
        const url = webLink(text(input.url));
        if (!url) errors.url = 'This button needs a web link, like https://yourshop.in/order.';
        else post.callToAction = { actionType: button, url };
      }
    }
    return { value: reorder(post), errors };
  }

  // offer
  const title = text(input.title);
  if (!title) errors.title = 'Give the offer a title, like "Diwali 20% off".';
  else if (title.length > MAX_TITLE) errors.title = `Keep the title to ${MAX_TITLE} characters.`;

  const start = day(input.start_date);
  const end = day(input.end_date);
  if (!start) errors.start_date = 'Choose the start date.';
  if (!end) errors.end_date = 'Choose the end date.';
  if (start && end && end.iso < start.iso) errors.end_date = 'The end date must be on or after the start date.';
  else if (end && today && end.iso < today) errors.end_date = 'This end date is in the past.';

  const startTime = text(input.start_time) ? clock(input.start_time) : null;
  const endTime = text(input.end_time) ? clock(input.end_time) : null;
  if (text(input.start_time) && !startTime) errors.start_time = 'Use a time like 09:00.';
  if (text(input.end_time) && !endTime) errors.end_time = 'Use a time like 21:30.';
  if (start && end && start.iso === end.iso && startTime && endTime && endTime.minutes <= startTime.minutes) {
    errors.end_time = 'On a one-day offer the end time must be after the start time.';
  }

  const schedule = {};
  if (start) schedule.startDate = start.value;
  if (end) schedule.endDate = end.value;
  if (startTime) schedule.startTime = startTime.value;
  if (endTime) schedule.endTime = endTime.value;
  post.event = { title, schedule };

  const offer = {};
  if (text(input.coupon)) offer.couponCode = text(input.coupon).slice(0, 60);
  if (text(input.redeem_url)) {
    const url = webLink(text(input.redeem_url));
    if (!url) errors.redeem_url = 'Give a web link, like https://yourshop.in/offer.';
    else offer.redeemOnlineUrl = url;
  }
  if (text(input.terms)) offer.termsConditions = text(input.terms).slice(0, MAX_SUMMARY);
  if (Object.keys(offer).length) post.offer = offer;

  return { value: reorder(post), errors };
}

// Stable key order (summary first), which keeps request bodies easy to read in logs and tests.
function reorder(p) {
  const out = { languageCode: p.languageCode, summary: p.summary, topicType: p.topicType };
  for (const k of ['event', 'offer', 'callToAction', 'media']) if (p[k]) out[k] = p[k];
  return out;
}

module.exports = { BUTTONS, MAX_SUMMARY, MAX_TITLE, validatePost };
