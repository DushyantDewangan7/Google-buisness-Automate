'use strict';
/*
 * The auto-reply job. For every business with auto-reply switched on: read its newest reviews,
 * decide each one (app/replies.js triage), post the star reply or put it in the owner's queue,
 * and record every review once so nothing is answered twice.
 * A review is recorded *before* its reply is sent: if two runs overlap, only one of them gets the row.
 */
const store = require('./store.js');
const { triage, starsOf, reviewerName } = require('./replies.js');

async function runRule(db, rule, { api, tokens }) {
  const counts = { posted: 0, queued: 0, failed: 0, skipped: 0, error: null };
  const conn = await store.getConnection(db, rule.connection_id);
  if (!conn) return counts;
  try {
    await tokens.withToken(conn, async (token) => {
      const { reviews } = await api.listReviews(token, rule.location);
      const settled = await store.handledReviewIds(db, rule.location);
      for (const review of reviews) {
        const decision = triage(rule, review, { business: rule.business, settled });
        if (decision.action === 'skip') {
          counts.skipped++;
          continue;
        }
        const item = {
          connection_id: conn.id, location: rule.location, review_id: review.reviewId,
          reviewer: reviewerName(review), stars: starsOf(review.starRating) || null,
          review_text: review.comment || null, review_time: review.createTime || review.updateTime || null,
          reply: decision.reply,
        };
        if (decision.action === 'queue') {
          if (await store.recordReview(db, { ...item, status: 'queued', reason: decision.reason })) counts.queued++;
          continue;
        }
        const row = await store.recordReview(db, { ...item, status: 'queued', reason: 'Sending…' });
        if (!row) continue; // another run has it
        try {
          await api.reply(token, rule.location, review.reviewId, decision.reply);
          await store.updateReviewItem(db, row.id, { status: 'posted' });
          counts.posted++;
        } catch (e) {
          await store.updateReviewItem(db, row.id, { status: 'failed', error: e.message });
          counts.failed++;
          if (e.code === 'RECONNECT') throw e;
        }
      }
    });
    await store.markRulesRun(db, rule.connection_id, rule.location, null);
  } catch (e) {
    counts.error = e.message;
    await store.markRulesRun(db, rule.connection_id, rule.location, e.message);
  }
  return counts;
}

async function runAll(db, deps) {
  const summary = { rules: 0, posted: 0, queued: 0, failed: 0, errors: 0 };
  for (const rule of await store.enabledRules(db)) {
    const c = await runRule(db, rule, deps);
    summary.rules++;
    summary.posted += c.posted;
    summary.queued += c.queued;
    summary.failed += c.failed;
    if (c.error) summary.errors++;
  }
  return summary;
}

/** Check every `everyMs` (first check after `firstMs`). Returns stop(). Never overlaps itself. */
function startAutoReplies(db, deps, { everyMs = 15 * 60_000, firstMs = 30_000, log = console } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const s = await runAll(db, deps);
      if (s.posted || s.queued || s.failed || s.errors) {
        log.log(`Auto-reply: ${s.posted} posted, ${s.queued} waiting for the owner, ${s.failed} failed, ${s.errors} businesses with errors.`);
      }
    } catch (e) {
      log.error(`Auto-reply check failed: ${e.message}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, firstMs);
  const timer = setInterval(tick, everyMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

module.exports = { runRule, runAll, startAutoReplies };
