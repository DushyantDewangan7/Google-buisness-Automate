'use strict';
/*
 * Review reply rules: which reply a review gets, by its star rating.
 * mode 'per_star': templates { 1..5 } (a blank star is left for the owner to answer by hand)
 * mode 'same':     templates { all }   (one reply for every star)
 * Placeholders: {name} {first_name} {business} {stars}.
 */

const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const MAX_REPLY = 4000; // Google's limit for a review reply
const MODES = ['per_star', 'same'];

const starsOf = (rating) => STARS[rating] || 0;

function reviewerName(review) {
  const r = (review && review.reviewer) || {};
  if (r.isAnonymous || !r.displayName || !String(r.displayName).trim()) return null;
  return String(r.displayName).trim();
}

function fillTemplate(template, { review, business }) {
  const name = reviewerName(review);
  const values = {
    name: name || 'there',
    first_name: name ? name.split(/\s+/)[0] : 'there',
    business: business || 'us',
    stars: String(starsOf(review && review.starRating)),
  };
  return String(template).replace(/\{(\w+)\}/g, (whole, key) => (key in values ? values[key] : whole));
}

function pickReply(rules, review) {
  const t = (rules && rules.templates) || {};
  const text = rules && rules.mode === 'same' ? t.all : t[starsOf(review && review.starRating)];
  return text && String(text).trim() ? String(text) : null;
}

function validateRules(input) {
  const errors = {};
  const mode = input && input.mode;
  if (!MODES.includes(mode)) errors.mode = 'Choose "one reply for every star" or "a reply for each star".';
  const raw = (input && input.templates) || {};
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const templates = mode === 'same' ? { all: clean(raw.all) } : { 1: clean(raw[1]), 2: clean(raw[2]), 3: clean(raw[3]), 4: clean(raw[4]), 5: clean(raw[5]) };
  const texts = Object.values(templates);
  if (texts.some((t) => t.length > MAX_REPLY)) errors.templates = `A reply can be at most ${MAX_REPLY} characters.`;
  const enabled = input && input.enabled === true;
  if (!errors.templates && enabled && !texts.some(Boolean)) errors.templates = 'Write at least one reply before switching auto-reply on.';
  return {
    value: { mode, enabled, review_first: !(input && input.review_first === false), reply_older: Boolean(input && input.reply_older === true), templates },
    errors,
  };
}

// Words that mean a person should answer, not a template (English, plus common Indian usage).
const ESCALATE = /\b(refund|money back|lawyer|legal|sue|court|police|fir|scam|fraud|cheat(?:ed|ing)?|consumer forum|complaint)\b/i;

/**
 * What to do with one review: { action: 'skip' | 'queue' | 'post', reply, reason }.
 * rules: { enabled, review_first, reply_older, enabled_at, mode, templates }
 * settled: Set of review ids this app already handled for the location (posted, queued, skipped or failed).
 */
function triage(rules, review, { business, settled } = {}) {
  const skip = (reason) => ({ action: 'skip', reply: null, reason });
  if (!review) return skip('No review.');
  if (review.reviewReply && review.reviewReply.comment) return skip('Already answered on Google.');
  if (settled && settled.has(review.reviewId)) return skip('Already handled here.');
  if (!rules || !rules.enabled) return skip('Auto-reply is off.');
  if (!rules.reply_older && rules.enabled_at) {
    const created = Date.parse(review.createTime || review.updateTime || '');
    if (!(created >= Date.parse(rules.enabled_at))) return skip('Older than when auto-reply was switched on.');
  }
  const template = pickReply(rules, review);
  if (!template) return { action: 'queue', reply: '', reason: `No reply is set for ${starsOf(review.starRating)}-star reviews. Write one yourself.` };
  const reply = fillTemplate(template, { review, business });
  const word = String(review.comment || '').match(ESCALATE);
  if (word) return { action: 'queue', reply, reason: `The review mentions "${word[0]}". Check the reply yourself.` };
  if (rules.review_first) return { action: 'queue', reply, reason: 'You check replies before they go out.' };
  return { action: 'post', reply, reason: null };
}

module.exports = { STARS, MAX_REPLY, MODES, ESCALATE, starsOf, fillTemplate, pickReply, validateRules, triage, reviewerName };
