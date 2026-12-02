#!/usr/bin/env node
'use strict';
/*
 * ShopMap Ready
 * Reads a hand-collected street audit of one commercial lane (data.csv) and one
 * shopkeeper's draft profile (target_profile.csv), and prints a Google Business
 * Profile launch kit: terminal summary + output/launch_kit.html.
 *
 * One file, four marked sections:
 *   PHASE 1 — CONFIG + defensive loader
 *   PHASE 2 — Street analyzer
 *   PHASE 3 — Pre-flight readiness check
 *   PHASE 4 — Kit (terminal + HTML) and CLI
 *
 * It publishes nothing. It prints text a human pastes.
 */

const fs = require('node:fs');
const path = require('node:path');

// =====================================================================
// CONFIG — every threshold lives here and nowhere else.
// =====================================================================
const CONFIG = {
  MAX_SAFE_NAME_WORDS: 5,
  BANNED_TITLE_TERMS: ['best', 'top', 'cheap', 'no.1', 'near', '24/7', 'original', 'famous'],
  BOARD_MATCH_MIN: 0.7,
  LATE_HOUR_ADVANTAGE_MIN: 30,
  REVIEW_TARGET_MULTIPLIER: 1.2,
  MAX_DESCRIPTION_CHARS: 750,
  MIN_SAMPLE_FOR_MEDIAN: 3,
  RISKY_BOARDS: ['flex', 'distributor_brand', 'none', 'handwritten'],
  MIN_LANDMARK_CHARS: 10,
  LATE_NIGHT_ROLLOVER: '04:00', // close times before this count as "after midnight"
};

// =====================================================================
// PHASE 1 — Defensive loader
// Usable row = has row_id, shop_name_board, listed_on_gmaps. Everything else
// optional. Unknown is null, never 0. Nothing throws: unusable rows go to
// `skipped` as { line, reason } in plain English.
// =====================================================================

const INVALID = Symbol('INVALID');

const DATA_COLUMNS = [
  'row_id', 'recorded_time', 'shop_name_board', 'is_target', 'category',
  'distance_from_target_m', 'has_permanent_board', 'board_condition',
  'listed_on_gmaps', 'gmaps_name', 'pin_check', 'review_count',
  'has_phone_listed', 'landmark_note', 'source', 'close_time',
];
const REQUIRED_COLUMNS = ['row_id', 'shop_name_board', 'listed_on_gmaps'];
const TEXT_COLUMNS = ['row_id', 'shop_name_board', 'category', 'gmaps_name', 'landmark_note'];
const TIME_COLUMNS = ['recorded_time', 'close_time'];
const YESNO_COLUMNS = ['is_target', 'has_permanent_board', 'listed_on_gmaps', 'has_phone_listed'];
const COUNT_COLUMNS = ['distance_from_target_m', 'review_count'];
const ENUMS = {
  board_condition: ['painted', 'flex', 'distributor_brand', 'handwritten', 'none'],
  pin_check: ['on_door', 'same_building', 'wrong_block', 'no_pin'],
  source: ['observed', 'maps_lookup', 'asked_owner'],
};

const PROFILE_COLUMNS = [
  'owner_name', 'board_name', 'proposed_title', 'shop_no', 'road', 'landmark',
  'locality', 'city', 'state', 'pincode', 'phone', 'primary_category',
  'open_time', 'close_time', 'has_permanent_board', 'description', 'plus_code',
];

const NA_SPELLINGS = new Set(['', 'na', 'n/a', 'n.a.', '-', '--', 'null', 'nil']);
const YES = new Set(['yes', 'y', 'true', '1']);
const NO = new Set(['no', 'n', 'false', '0']);

/** Trimmed string, or null for blank / NA. "none" is a real value, not unknown. */
function clean(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  return NA_SPELLINGS.has(s.toLowerCase()) ? null : s;
}

/** Whole number, null if unknown, INVALID if present but not a whole number. */
function parseInteger(raw) {
  const s = clean(raw);
  if (s === null) return null;
  return /^[+-]?\d+$/.test(s) ? Number(s) : INVALID;
}

/**
 * Minutes since midnight from 24-hour "HH:MM" (or "HH.MM"); "24:00" = 1440.
 * Seconds, as Google Sheets and Excel export them ("18:42:00"), are accepted and dropped.
 */
function parseHHMM(raw) {
  const s = clean(raw);
  if (s === null) return null;
  const m = /^(\d{1,2})[:.](\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return INVALID;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = m[3] === undefined ? 0 : Number(m[3]);
  if (sec > 59) return INVALID;
  if (h === 24 && min === 0 && sec === 0) return 1440;
  if (h > 23 || min > 59) return INVALID;
  return h * 60 + min;
}

function parseYesNo(raw) {
  const s = clean(raw);
  if (s === null) return null;
  const k = s.toLowerCase();
  if (YES.has(k)) return true;
  if (NO.has(k)) return false;
  return INVALID;
}

/**
 * RFC-4180-style CSV. Returns [{ line, endLine, fields }]: the 1-based physical lines the
 * record starts and ends on. A record still inside quotes at the end of the text has `unclosed: true`.
 */
function parseCsv(text, firstLine = 1) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const records = [];
  let fields = [];
  let field = '';
  let inQuotes = false;
  let line = firstLine;
  let start = firstLine;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      if (c === '\r' || c === '\n') {
        field += '\n';
        line++;
        i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field.trim() === '') { field = ''; inQuotes = true; i++; continue; }
    if (c === ',') { fields.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      fields.push(field);
      records.push({ line: start, endLine: line, fields });
      fields = [];
      field = '';
      if (c === '\r' && text[i + 1] === '\n') i++;
      i++;
      line++;
      start = line;
      continue;
    }
    field += c;
    i++;
  }
  if (field !== '' || fields.length > 0 || inQuotes) {
    fields.push(field);
    records.push(inQuotes ? { line: start, endLine: line, fields, unclosed: true } : { line: start, endLine: line, fields });
  }
  return records;
}

const UNCLOSED_QUOTE =
  'unclosed quote — a value opens with " but never closes, so this row cannot be read; the lines after it are read on their own';

function isBlank(fields) {
  return fields.every((f) => f.trim() === '');
}

function readText(file) {
  try {
    return { text: fs.readFileSync(file, 'utf8') };
  } catch (e) {
    return { error: `${file} not found or unreadable (${e.code || e.message})` };
  }
}

/** Parse one CSV row (object keyed by header) into typed values, or explain why not. */
function parseRow(raw) {
  const row = {};
  const bad = (col, why) => ({ problem: `${col} "${String(raw[col]).trim()}" ${why}` });

  for (const col of REQUIRED_COLUMNS) {
    if (clean(raw[col]) === null) return { problem: `${col} is empty — it is required` };
  }
  for (const col of TEXT_COLUMNS) row[col] = clean(raw[col]);
  for (const col of TIME_COLUMNS) {
    const v = parseHHMM(raw[col]);
    if (v === INVALID) return bad(col, 'is not a 24-hour HH:MM time');
    row[col] = v;
  }
  for (const col of YESNO_COLUMNS) {
    const v = parseYesNo(raw[col]);
    if (v === INVALID) return bad(col, 'is not yes/no');
    row[col] = v;
  }
  for (const col of COUNT_COLUMNS) {
    const v = parseInteger(raw[col]);
    if (v === INVALID) return bad(col, 'is not a whole number');
    if (v !== null && v < 0) return bad(col, 'is negative');
    row[col] = v;
  }
  for (const [col, allowed] of Object.entries(ENUMS)) {
    const s = clean(raw[col]);
    if (s === null) { row[col] = null; continue; }
    const k = s.toLowerCase().replace(/[\s-]+/g, '_');
    if (!allowed.includes(k)) return bad(col, `is not one of ${allowed.join(' / ')}`);
    row[col] = k;
  }
  row.is_target = row.is_target === true; // blank is_target = not his shop
  return { row };
}

/** Load data.csv. Returns { rows, skipped, warnings, target }. Never throws. */
function loadRows(file) {
  const out = { rows: [], skipped: [], warnings: [], target: null, error: null };
  const { text, error } = readText(file);
  if (error) { out.error = error; out.warnings.push(`data file ${error}`); return out; }

  const records = parseCsv(text);
  while (records.length && isBlank(records[records.length - 1].fields)) records.pop();
  if (!records.length) { out.warnings.push(`${file} is empty — no header row`); return out; }

  const header = records.shift().fields.map((h) => h.trim().toLowerCase());
  const missingRequired = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missingRequired.length) {
    out.warnings.push(`header is missing column(s) ${missingRequired.join(', ')} — no row is usable without them`);
  }
  const missingOptional = DATA_COLUMNS.filter((c) => !REQUIRED_COLUMNS.includes(c) && !header.includes(c));
  if (missingOptional.length) {
    out.warnings.push(`header has no ${missingOptional.join(', ')} column — treated as NA for every row`);
  }
  const unknown = header.filter((h) => h && !DATA_COLUMNS.includes(h));
  if (unknown.length) out.warnings.push(`ignoring unknown column(s): ${unknown.join(', ')}`);

  const physical = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  const seenIds = new Map();
  const queue = [...records];
  while (queue.length) {
    const rec = queue.shift();
    if (rec.endLine > rec.line && (rec.unclosed || rec.fields.length !== header.length)) {
      // A quote that never closed swallowed the lines after it: report this row, re-read the rest.
      out.skipped.push({ line: rec.line, reason: UNCLOSED_QUOTE });
      const again = parseCsv(physical.slice(rec.line, rec.endLine).join('\n'), rec.line + 1);
      if (!queue.length) while (again.length && isBlank(again[again.length - 1].fields)) again.pop();
      queue.unshift(...again);
      continue;
    }
    if (isBlank(rec.fields)) {
      out.skipped.push({ line: rec.line, reason: 'blank line' });
      continue;
    }
    if (rec.fields.length !== header.length) {
      out.skipped.push({
        line: rec.line,
        reason: rec.fields.length < header.length
          ? `has ${rec.fields.length} of ${header.length} columns — the row looks cut off`
          : `has ${rec.fields.length} columns but the header has ${header.length} — probably an unquoted comma`,
      });
      continue;
    }
    const raw = Object.fromEntries(header.map((h, i) => [h, rec.fields[i]]));
    const { row, problem } = parseRow(raw);
    if (problem) {
      out.skipped.push({ line: rec.line, reason: problem });
      continue;
    }
    if (seenIds.has(row.row_id)) {
      out.skipped.push({ line: rec.line, reason: `row_id "${row.row_id}" is already used on line ${seenIds.get(row.row_id)}` });
      continue;
    }
    seenIds.set(row.row_id, rec.line);
    row.line = rec.line;
    out.rows.push(row);
  }

  const targets = out.rows.filter((r) => r.is_target);
  if (targets.length === 0) {
    out.warnings.push('no row has is_target=yes — the lane is summarised but nothing is compared to his shop');
  } else {
    if (targets.length > 1) {
      out.warnings.push(
        `${targets.length} rows have is_target=yes (lines ${targets.map((t) => t.line).join(', ')}) — using the first`
      );
    }
    out.target = targets[0];
  }
  return out;
}

/**
 * Load target_profile.csv (one header, one row). Returns { profile, warnings, error }.
 * profile is null (and error says why) when there is no usable row. Never throws.
 */
function loadTargetProfile(file) {
  const warnings = [];
  const refuse = (why) => {
    warnings.push(`target profile ${why}`);
    return { profile: null, warnings, error: why };
  };
  const { text, error } = readText(file);
  if (error) return refuse(error);

  const records = parseCsv(text).filter((r) => !isBlank(r.fields));
  if (records.length < 2) return refuse(`${file} has no profile row under the header — fill it in with him at the shop`);
  const header = records[0].fields.map((h) => h.trim().toLowerCase());
  const missing = PROFILE_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) warnings.push(`target profile has no ${missing.join(', ')} column — treated as blank`);
  if (records.length > 2) {
    warnings.push(`${file} has ${records.length - 1} profile rows — using the first (line ${records[1].line})`);
  }

  const rec = records[1];
  const fields = [...rec.fields];
  while (fields.length > header.length && fields[fields.length - 1].trim() === '') fields.pop(); // trailing comma
  if (fields.length !== header.length) {
    return refuse(
      `row (line ${rec.line}) has ${rec.fields.length} values but the header has ${header.length}` +
        (fields.length > header.length
          ? ' — probably an unquoted comma (landmark or description?). Put "double quotes" around any value that contains a comma.'
          : ' — the row looks cut off.')
    );
  }
  const profile = {};
  for (const col of PROFILE_COLUMNS) {
    const i = header.indexOf(col);
    profile[col] = i >= 0 ? clean(fields[i]) : null;
  }
  const board = parseYesNo(profile.has_permanent_board);
  if (board === INVALID) {
    warnings.push(`target profile has_permanent_board "${profile.has_permanent_board}" is not yes/no — treated as unknown`);
    profile.has_permanent_board = null;
  } else {
    profile.has_permanent_board = board;
  }
  return { profile, warnings };
}

// =====================================================================
// PHASE 2 — Street analyzer
// Only what the columns honestly support. Lane figures are about his
// neighbours (every row except his); his own row feeds target_vs_street.
// Medians carry n, and below MIN_SAMPLE_FOR_MEDIAN there is no median.
// =====================================================================

/** Minutes → "HH:MM" (wraps past midnight). */
function fmtHHMM(min) {
  if (min === null || min === undefined) return null;
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** A shop that shuts at 00:30 closes later than one at 23:00, not earlier. */
function rollover(min, config) {
  const cutoff = parseHHMM(config.LATE_NIGHT_ROLLOVER);
  return typeof cutoff === 'number' && min < cutoff ? min + 1440 : min;
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function sampleMedian(values, config) {
  const n = values.length;
  const enough = n >= config.MIN_SAMPLE_FOR_MEDIAN;
  return { value: enough ? median(values) : null, n, enough };
}

/** ceil() without float creep: 25 * 1.2 = 30.000000000000004 must give 30. */
function ceilSafe(x) {
  return Math.ceil(Number(x.toFixed(9)));
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function containsWord(haystack, needle) {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegex(needle)}(?=$|[^\\p{L}\\p{N}])`, 'u').test(haystack);
}

/** Why a business title reads as keyword-stuffed: [{ kind: words|term|city, key, count, text }]. */
function titleIssues(title, config, city) {
  const t = clean(title);
  if (t === null) return [];
  const issues = [];
  const words = t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (words.length > config.MAX_SAFE_NAME_WORDS) {
    issues.push({ kind: 'words', count: words.length, text: `${words.length} words (safe limit is ${config.MAX_SAFE_NAME_WORDS})` });
  }
  const lower = t.toLowerCase();
  for (const term of config.BANNED_TITLE_TERMS) {
    const key = term.toLowerCase();
    if (containsWord(lower, key)) issues.push({ kind: 'term', key, text: `contains "${term}"` });
  }
  const c = clean(city);
  if (c && containsWord(lower, c.toLowerCase())) {
    issues.push({ kind: 'city', key: c.toLowerCase(), text: `contains the city name "${c}"` });
  }
  return issues;
}

/** The same, as plain-language reasons. [] = looks fine. */
function titleProblems(title, config, city) {
  return titleIssues(title, config, city).map((i) => i.text);
}

/**
 * analyzeStreet(rows, config, { city, targetProfile }) → lane summary + his position in it.
 */
function analyzeStreet(rows, config = CONFIG, opts = {}) {
  const target = rows.find((r) => r.is_target) || null;
  const others = rows.filter((r) => r !== target);

  const listedCount = others.filter((r) => r.listed_on_gmaps === true).length;
  const listed = { count: listedCount, of: others.length, rate: others.length ? listedCount / others.length : null };

  const boards = others.filter((r) => r.board_condition !== null);
  const riskyBy = {};
  for (const r of boards) {
    if (config.RISKY_BOARDS.includes(r.board_condition)) riskyBy[r.board_condition] = (riskyBy[r.board_condition] || 0) + 1;
  }
  const risky_boards = {
    count: Object.values(riskyBy).reduce((a, b) => a + b, 0),
    of: boards.length,
    by: riskyBy,
  };

  const pinBy = { on_door: 0, same_building: 0, wrong_block: 0, no_pin: 0, unknown: 0 };
  for (const r of others) pinBy[r.pin_check ?? 'unknown']++;
  const pin_problems = { by: pinBy, problems: pinBy.wrong_block + pinBy.no_pin };

  const median_reviews = sampleMedian(
    others.map((r) => r.review_count).filter((v) => v !== null),
    config
  );

  const median_close_time = sampleMedian(
    others.map((r) => r.close_time).filter((v) => v !== null).map((v) => rollover(v, config)),
    config
  );
  if (median_close_time.value !== null) median_close_time.value = Math.round(median_close_time.value);

  const named = others.filter((r) => r.gmaps_name !== null);
  const stuffed = named.filter((r) => titleProblems(r.gmaps_name, config, opts.city).length > 0);
  const keyword_stuffed = { count: stuffed.length, of: named.length, names: stuffed.map((r) => r.gmaps_name) };

  let target_vs_street = {
    present: false, shop_name: null, listed: null, board_condition: null, pin_check: null,
    close_time: null, close_gap_min: null, closes_later: null,
    review_count: null, review_goal: null, reviews_needed: null,
  };
  if (target) {
    const profileClose = opts.targetProfile ? parseHHMM(opts.targetProfile.close_time) : null;
    const closeRaw = typeof profileClose === 'number' ? profileClose : target.close_time;
    const close = closeRaw === null ? null : rollover(closeRaw, config);
    const gap = close !== null && median_close_time.enough ? close - median_close_time.value : null;
    const goal = median_reviews.enough ? ceilSafe(median_reviews.value * config.REVIEW_TARGET_MULTIPLIER) : null;
    target_vs_street = {
      present: true,
      shop_name: target.shop_name_board,
      listed: target.listed_on_gmaps,
      board_condition: target.board_condition,
      pin_check: target.pin_check,
      close_time: close,
      close_gap_min: gap,
      closes_later: gap === null ? null : gap >= config.LATE_HOUR_ADVANTAGE_MIN,
      review_count: target.review_count,
      review_goal: goal,
      reviews_needed: goal !== null && target.review_count !== null ? Math.max(0, goal - target.review_count) : null,
    };
  }

  return {
    total_rows: rows.length,
    listed,
    risky_boards,
    pin_problems,
    median_reviews,
    median_close_time,
    keyword_stuffed,
    target_vs_street,
  };
}

// =====================================================================
// PHASE 3 — Pre-flight readiness check
// Seven deterministic checks on his one profile. Each finding carries a
// plain-language fix — that is the part the shopkeeper reads.
// =====================================================================

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

/** Longest common substring of a and b: [i, j, k], earliest i then earliest j on ties (as difflib). */
function longestMatch(a, b) {
  let best = [0, 0, 0];
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best[2]) best = [i - cur[j], j - cur[j], cur[j]];
      }
    }
    prev = cur;
  }
  return best;
}

function matchingChars(a, b) {
  const [i, j, k] = longestMatch(a, b);
  if (k === 0) return 0;
  return k + matchingChars(a.slice(0, i), b.slice(0, j)) + matchingChars(a.slice(i + k), b.slice(j + k));
}

/** Same ratio as Python's difflib.SequenceMatcher(None, a, b).ratio() for short strings. */
function similarity(a, b) {
  if (!a.length && !b.length) return 1;
  return (2 * matchingChars(a, b)) / (a.length + b.length);
}

const normName = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

const BOARD_LABELS = {
  flex: 'a flex banner',
  distributor_brand: "distributor-branded (a company's logo is bigger than his name)",
  handwritten: 'handwritten',
  none: 'no board seen',
};

function finding(code, severity, what, why, fix) {
  return { code, severity, what, why, fix };
}

function checkTitle(p, config) {
  const board = p.board_name;
  const useBoard = board ? `: "${board}"` : '';
  if (p.proposed_title === null) {
    return [finding('TITLE_MISSING', 'high',
      'No proposed business name on the profile sheet.',
      'Google needs the business name exactly as customers see it at the shop.',
      `Use the name painted on the board${useBoard}.`)];
  }
  const issues = titleIssues(p.proposed_title, config, p.city);
  if (!issues.length) return [];
  // A word that is really painted on his board is part of his real-world name, not stuffing.
  const boardIssues = titleIssues(p.board_name, config, p.city);
  const onBoard = (i) =>
    boardIssues.some((b) => b.kind === i.kind && (i.kind === 'words' ? b.count >= i.count : b.key === i.key));
  const added = issues.filter((i) => !onBoard(i));
  const painted = issues.filter(onBoard);
  const out = [];
  if (added.length) {
    out.push(finding('TITLE_STUFFING', 'high',
      `Proposed name "${p.proposed_title}" — ${added.map((i) => i.text).join('; ')}.`,
      "Google's rules say the name must be the shop's real-world name. Extra words like \"best\", place names or product lists are a common reason profiles get suspended.",
      `Use only the name on the board${useBoard}. Put products (paints, pipes, tools) in the category and description instead.`));
  }
  if (painted.length) {
    out.push(finding('TITLE_WORDS_ON_BOARD', 'medium',
      `"${p.board_name}" ${painted.map((i) => i.text).join('; ')} — and it is painted that way on his board.`,
      'Words that are part of the real-world name are allowed, but names like this get a closer look, and the reviewer will compare them with the board.',
      'Keep it only if it is exactly what the board says. In the verification video, show the whole board so every word can be read.'));
  }
  return out;
}

function checkBoardVsTitle(p, config) {
  if (p.board_name === null || p.proposed_title === null) return [];
  const ratio = similarity(normName(p.board_name), normName(p.proposed_title));
  if (ratio >= config.BOARD_MATCH_MIN) return [];
  return [finding('BOARD_MISMATCH', 'high',
    `The board says "${p.board_name}" but the proposed name is "${p.proposed_title}" (${Math.round(ratio * 100)}% similar; needs ${Math.round(config.BOARD_MATCH_MIN * 100)}%).`,
    'In the verification video Google compares the profile name with the signboard. If they do not match, verification can fail.',
    `Make the profile name match the board: "${p.board_name}". If the board itself is wrong, fix the board before verifying.`)];
}

function checkSignage(p, street, config) {
  if (p.has_permanent_board !== true) {
    const notRecorded = p.has_permanent_board === null;
    return [finding('NO_PERMANENT_BOARD', 'high',
      notRecorded ? 'Whether the shop has a permanent signboard was not recorded.' : 'The shop has no permanent signboard.',
      'Video verification asks you to show the business name on signage at the shop. Without a permanent board there is nothing to film that proves the name.',
      notRecorded
        ? 'Check the shop front and record yes/no. If there is no permanent board, put one up before recording the verification video.'
        : 'Put up a painted or printed board with exactly the business name before recording the verification video.')];
  }
  const observed = street && street.target_vs_street ? street.target_vs_street.board_condition : null;
  if (observed && config.RISKY_BOARDS.includes(observed)) {
    return [finding('SIGNAGE_RISKY', 'medium',
      `His board was logged on the walk as ${BOARD_LABELS[observed] || observed}.`,
      'Temporary or brand-dominated boards are harder to match to the profile name on video.',
      'In the video, hold the camera steady on his shop name for 3 seconds. If the name is small or missing, add a painted name board first.')];
  }
  return [];
}

const TWENTY_FOUR_HOURS = /24\s*(x\s*7|\/\s*7|h\b|hrs?\b|hours?\b)|round the clock/i;

function checkHours(p) {
  const why = 'Wrong hours send customers to a closed shutter, and they leave 1-star reviews. Claiming 24 hours when the shop shuts invites edits and reports.';
  const fix = 'Ask him what time he really opens and shuts on a normal day and enter it as HH:MM — 21:15, not 21:00.';
  const hours = (what) => [finding('HOURS', 'medium', what, why, fix)];
  if (p.open_time === null || p.close_time === null) return hours('Opening or closing time is missing.');
  if (TWENTY_FOUR_HOURS.test(p.open_time) || TWENTY_FOUR_HOURS.test(p.close_time)) {
    return hours(`Hours claim 24-hour opening ("${p.open_time}" to "${p.close_time}").`);
  }
  const open = parseHHMM(p.open_time);
  const close = parseHHMM(p.close_time);
  for (const [raw, v] of [[p.open_time, open], [p.close_time, close]]) {
    if (v === INVALID) return hours(`"${raw}" is not a 24-hour time like 09:30 or 21:15.`);
  }
  if (open === close || (open === 0 && close === 1440)) {
    return hours(open === close ? `Opening and closing time are both ${p.open_time}.` : 'Hours claim 24-hour opening (00:00 to 24:00).');
  }
  return [];
}

function checkPincode(p) {
  if (p.pincode !== null && /^[1-9][0-9]{5}$/.test(p.pincode)) return [];
  return [finding('PINCODE', 'medium',
    p.pincode === null ? 'PIN code is missing.' : `PIN code "${p.pincode}" is not a valid Indian PIN (6 digits, first digit 1-9).`,
    'A wrong PIN puts the address in the wrong area or gets it rejected.',
    'Copy the 6-digit PIN from an electricity bill or a parcel label at the shop.')];
}

function checkLandmark(p, config) {
  const lm = p.landmark;
  if (lm !== null && lm.length >= config.MIN_LANDMARK_CHARS) return [];
  return [finding('LANDMARK', 'medium',
    lm === null ? 'No landmark in the address.' : `Landmark "${lm}" is too short to find the shop (${lm.length} characters; aim for ${config.MIN_LANDMARK_CHARS}+).`,
    "In Indian addresses the landmark is how customers — and Google's reviewers — find the right door. Vague landmarks lead to wrong pins.",
    'Add something visible from the door, e.g. "Opp. transformer, near SBI ATM".')];
}

const PHONE_IN_TEXT = /(?:\d[\s-]?){9}\d/;

function checkDescription(p, config) {
  const d = p.description;
  if (d === null) return [];
  const out = [];
  if (d.length > config.MAX_DESCRIPTION_CHARS) {
    out.push(finding('DESCRIPTION_TOO_LONG', 'medium',
      `Description is ${d.length} characters; the limit is ${config.MAX_DESCRIPTION_CHARS}.`,
      "Google's form will not take a longer description.",
      `Cut it to ${config.MAX_DESCRIPTION_CHARS} characters: what he sells, since when, and one line about service.`));
  }
  if (PHONE_IN_TEXT.test(d)) {
    out.push(finding('DESCRIPTION_HAS_PHONE', 'medium',
      'Description contains a phone number.',
      'Phone numbers and links are not allowed in the description, so it can be rejected. The phone has its own field.',
      'Delete the number from the description; enter it only in the phone field.'));
  }
  return out;
}

/** checkProfile(profile, street, config) → [{ code, severity, what, why, fix }], high severity first. */
function checkProfile(profile, street, config = CONFIG) {
  if (!profile) {
    return [finding('NO_PROFILE', 'high',
      'No target profile was loaded.',
      'Without his draft profile there is nothing to check before he publishes.',
      'Fill target_profile.csv with him at the shop, then run this again.')];
  }
  const findings = [
    ...checkTitle(profile, config),
    ...checkBoardVsTitle(profile, config),
    ...checkSignage(profile, street, config),
    ...checkHours(profile),
    ...checkPincode(profile),
    ...checkLandmark(profile, config),
    ...checkDescription(profile, config),
  ];
  return findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

// =====================================================================
// PHASE 4 — Kit (terminal summary + HTML) and CLI
// =====================================================================

/** wa.me link for an Indian mobile (10 digits starting 6-9, optional 91). Landlines get none. */
function waLink(phone) {
  const s = clean(phone);
  if (s === null) return null;
  let d = s.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  return /^[6-9]\d{9}$/.test(d) ? `https://wa.me/91${d}` : null;
}

const TITLE_CODES = ['TITLE_STUFFING', 'BOARD_MISMATCH', 'TITLE_MISSING'];

/** The copy-paste profile sheet: what he should actually type into Google. */
function buildSheet(p, findings) {
  if (!p) return null;
  const titleFlagged = findings.some((f) => TITLE_CODES.includes(f.code));
  const useBoard = titleFlagged && p.board_name !== null;
  const open = parseHHMM(p.open_time);
  const close = parseHHMM(p.close_time);
  const hoursOk = !findings.some((f) => f.code === 'HOURS') && typeof open === 'number' && typeof close === 'number';
  return {
    title: useBoard ? p.board_name : (p.proposed_title ?? p.board_name),
    title_changed: Boolean(useBoard && p.board_name !== p.proposed_title),
    shop_no: p.shop_no,
    road: p.road,
    landmark: p.landmark,
    locality: p.locality,
    city: p.city,
    state: p.state,
    pincode: p.pincode,
    category: p.primary_category,
    hours: hoursOk ? `${fmtHHMM(open)}–${fmtHHMM(close)}` : null,
    phone: p.phone,
    whatsapp: waLink(p.phone),
    plus_code: p.plus_code,
  };
}

/** The 30-second verification video, personalised with his road, landmark and board. */
function shotList(p) {
  const road = (p && p.road) || 'the road name board';
  const landmark = (p && p.landmark) || 'the nearest landmark';
  const board = (p && p.board_name) || 'his shop name';
  return {
    shots: [
      { at: '0–10s', what: `Street sign or ${road}, then pan across the neighbours on both sides and ${landmark}.` },
      { at: '10–20s', what: `Walk up to the board and hold steady on "${board}", then the entrance.` },
      { at: '20–35s', what: 'Inside: the shutter or keys, the counter, and a printed invoice or bill book with the shop name.' },
    ],
    donts: [
      'No customer faces.',
      'No PAN or Aadhaar card on screen.',
      'No pre-recorded or edited clips: one continuous take, recorded live.',
    ],
  };
}

/** Load → analyze → check. Everything the terminal, the HTML and the database need. */
function buildReport({ dataFile, targetFile, config = CONFIG }) {
  const data = loadRows(dataFile);
  const target = loadTargetProfile(targetFile);
  const profile = target.profile;
  const street = analyzeStreet(data.rows, config, { city: profile ? profile.city : null, targetProfile: profile });
  const findings = checkProfile(profile, street, config);
  if (!profile && target.error) {
    findings[0] = { ...findings[0], what: `No target profile was loaded: ${target.error}` };
  }
  return {
    generated_at: new Date().toISOString(),
    data_file: dataFile,
    target_file: targetFile,
    data_error: data.error,
    rows: data.rows,
    skipped: data.skipped,
    warnings: [...data.warnings, ...target.warnings],
    profile,
    street,
    findings,
    sheet: buildSheet(profile, findings),
    shots: shotList(profile),
    config,
  };
}

// ---- shared wording for terminal and HTML ----

const pct = (rate) => (rate === null ? '' : ` (${Math.round(rate * 100)}%)`);
const describeMedian = (m, fmt = String) => (m.enough ? `${fmt(m.value)} (n=${m.n})` : `too few to compare (n=${m.n})`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const orMissing = (v) => (v === null || v === undefined ? '— (missing)' : String(v));

function laneLines(r) {
  const s = r.street;
  const t = s.target_vs_street;
  const his = t.present ? ` — his shop: ${t.listed === true ? 'listed' : t.listed === false ? 'NOT listed' : 'unknown'}` : '';
  const riskyBy = Object.entries(s.risky_boards.by).map(([k, v]) => `${k} ${v}`).join(', ');
  const pin = s.pin_problems.by;

  let goal = '';
  if (t.review_goal !== null) {
    goal = ` → his goal: ${t.review_goal} reviews`;
    if (t.review_count !== null) goal += ` (has ${t.review_count}, needs ${t.reviews_needed} more)`;
  }

  let gap = '';
  if (t.close_gap_min !== null) {
    const g = t.close_gap_min;
    gap = ` → he closes ${fmtHHMM(t.close_time)}, ${g === 0 ? 'same time as the lane' : `${Math.abs(g)} min ${g > 0 ? 'later' : 'earlier'}`}`;
    if (t.closes_later) gap += ' — an advantage: put his real closing time on the profile';
  }

  const stuffed = s.keyword_stuffed;
  return [
    ['On Google Maps', `${s.listed.count} of ${s.listed.of} neighbours${pct(s.listed.rate)}${his}`],
    ['Risky boards', `${s.risky_boards.count} of ${s.risky_boards.of}${riskyBy ? ` (${riskyBy})` : ''}`],
    ['Pin problems', `${s.pin_problems.problems} (wrong_block ${pin.wrong_block}, no_pin ${pin.no_pin}) · on_door ${pin.on_door} · same_building ${pin.same_building} · not checked ${pin.unknown}`],
    ['Median reviews', `${describeMedian(s.median_reviews)}${goal}`],
    ['Median closing time', `${describeMedian(s.median_close_time, fmtHHMM)}${gap}`],
    ['Keyword-stuffed Maps names', `${stuffed.count} of ${stuffed.of}${stuffed.names.length ? `: ${stuffed.names.map((n) => `"${n}"`).join(', ')}` : ''}`],
  ];
}

function findingsHeadline(findings) {
  if (!findings.length) return 'no findings — the seven checks found nothing obvious';
  const counts = ['high', 'medium', 'low']
    .map((sev) => [sev, findings.filter((f) => f.severity === sev).length])
    .filter(([, n]) => n > 0)
    .map(([sev, n]) => `${n} ${sev}`)
    .join(', ');
  return `${plural(findings.length, 'finding')} (${counts})`;
}

function sheetLines(sheet) {
  if (!sheet) return [['Profile', 'No target profile loaded — fill target_profile.csv with him at the shop.']];
  return [
    ['Business name', `${orMissing(sheet.title)}${sheet.title_changed ? '   (changed from his proposed name — see findings)' : ''}`],
    ['Shop no. / building', orMissing(sheet.shop_no)],
    ['Road', orMissing(sheet.road)],
    ['Landmark', orMissing(sheet.landmark)],
    ['Locality / area', orMissing(sheet.locality)],
    ['City', orMissing(sheet.city)],
    ['State', orMissing(sheet.state)],
    ['PIN code', orMissing(sheet.pincode)],
    ['Primary category', orMissing(sheet.category)],
    ['Hours (every open day)', sheet.hours ?? '— fix the hours finding first'],
    ['Phone', orMissing(sheet.phone)],
    ['WhatsApp link', sheet.whatsapp ?? '— not a mobile number'],
    ['Plus Code', sheet.plus_code ?? '— not recorded: in Google Maps, long-press his door and copy the Plus Code'],
  ];
}

function renderTerminal(r) {
  const L = [];
  const name = (r.profile && r.profile.board_name) || r.street.target_vs_street.shop_name || 'his shop';
  L.push(`ShopMap Ready — launch kit for ${name}`);
  L.push(`${r.data_file}: ${r.rows.length} usable / ${r.skipped.length} skipped · profile: ${r.target_file}`);

  L.push('', 'THE LANE');
  for (const [k, v] of laneLines(r)) L.push(`  ${`${k}:`.padEnd(28)}${v}`);

  L.push('', `BEFORE YOU PUBLISH — ${findingsHeadline(r.findings)}`);
  for (const f of r.findings) {
    L.push(`  [${f.severity.toUpperCase()}] ${f.code} — ${f.what}`);
    L.push(`         Why: ${f.why}`);
    L.push(`         Fix: ${f.fix}`);
  }

  L.push('', 'COPY-PASTE SHEET');
  for (const [k, v] of sheetLines(r.sheet)) L.push(`  ${`${k}:`.padEnd(24)}${v}`);

  L.push('', '30-SECOND VIDEO SHOT LIST');
  for (const s of r.shots.shots) L.push(`  ${s.at.padEnd(8)}${s.what}`);
  L.push(`  Don't: ${r.shots.donts.join(' ')}`);

  L.push('', `SKIPPED ROWS (${r.skipped.length})`);
  if (!r.skipped.length) L.push('  none — every row was usable');
  for (const s of r.skipped) L.push(`  line ${s.line}: ${s.reason}`);

  if (r.warnings.length) {
    L.push('', 'WARNINGS');
    for (const w of r.warnings) L.push(`  ${w}`);
  }
  return L.join('\n');
}

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function renderHtml(r) {
  const name = (r.profile && r.profile.board_name) || r.street.target_vs_street.shop_name || 'his shop';
  const rows = (pairs) => pairs.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('\n');
  const sheetRows = sheetLines(r.sheet)
    .map(([k, v]) =>
      k === 'WhatsApp link' && r.sheet && r.sheet.whatsapp
        ? `<tr><th>${esc(k)}</th><td><a href="${esc(v)}">${esc(v)}</a></td></tr>`
        : `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
    .join('\n');
  const findings = r.findings.length
    ? r.findings.map((f) => `<div class="finding ${esc(f.severity)}">
  <p><span class="tag ${esc(f.severity)}">${esc(f.severity.toUpperCase())}</span> <b>${esc(f.what)}</b></p>
  <p class="why">${esc(f.why)}</p>
  <p class="fix">Fix: ${esc(f.fix)}</p>
</div>`).join('\n')
    : '<p class="ok">The seven checks found nothing obvious. That reduces risk; it guarantees nothing.</p>';
  const skipped = r.skipped.length
    ? `<table>${r.skipped.map((s) => `<tr><th>line ${esc(s.line)}</th><td>${esc(s.reason)}</td></tr>`).join('\n')}</table>`
    : '<p>None — every row was usable.</p>';
  const warnings = r.warnings.length
    ? `<section><h2>Warnings</h2><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></section>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Launch kit — ${esc(name)}</title>
<style>
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
body { font: 10.5pt/1.45 "Segoe UI", system-ui, -apple-system, Roboto, "Noto Sans", "Noto Sans Telugu", sans-serif; color: #1d1d1b; max-width: 182mm; margin: 0 auto; padding: 8mm 4mm; }
header { border-bottom: 2px solid #1d1d1b; padding-bottom: 6px; margin-bottom: 12px; }
h1 { font-size: 18pt; margin: 0; }
.meta { color: #555; font-size: 9pt; margin: 2px 0 0; }
h2 { font-size: 12.5pt; margin: 18px 0 8px; border-left: 4px solid #1d1d1b; padding-left: 8px; }
section { break-inside: avoid-page; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 4px 6px; border-bottom: 1px solid #ddd; vertical-align: top; text-align: left; }
th { width: 32%; color: #444; font-weight: 600; }
.copy td { font-family: ui-monospace, Consolas, "Courier New", monospace; }
.finding { border: 1px solid #ccc; border-left-width: 5px; padding: 4px 10px; margin: 6px 0; break-inside: avoid; }
.finding p { margin: 4px 0; }
.finding.high { border-left-color: #b3261e; } .finding.medium { border-left-color: #b86e00; } .finding.low { border-left-color: #777; }
.tag { font: 700 8pt/1 sans-serif; letter-spacing: .04em; padding: 2px 5px; border-radius: 3px; color: #fff; }
.tag.high { background: #b3261e; } .tag.medium { background: #b86e00; } .tag.low { background: #777; }
.why { color: #444; }
.fix { font-weight: 600; }
.ok { color: #2e6b30; font-weight: 600; }
ol.shots li { margin: 3px 0; }
.at { display: inline-block; min-width: 4.5em; font-weight: 700; }
footer { margin-top: 18px; color: #666; font-size: 8.5pt; border-top: 1px solid #ccc; padding-top: 6px; }
@media print { a { color: inherit; text-decoration: none; } }
</style>
</head>
<body>
<header>
<h1>Google Business Profile launch kit — ${esc(name)}</h1>
<p class="meta">${esc(r.data_file)}: ${esc(r.rows.length)} usable / ${esc(r.skipped.length)} skipped · generated ${esc(r.generated_at.slice(0, 16).replace('T', ' '))} UTC</p>
</header>

<section>
<h2>The lane</h2>
<table>
${rows(laneLines(r))}
</table>
</section>

<section>
<h2>Before you publish</h2>
<p><b>${esc(findingsHeadline(r.findings))}</b></p>
${findings}
</section>

<section>
<h2>Copy-paste sheet</h2>
<table class="copy">
${sheetRows}
</table>
</section>

<section>
<h2>30-second video shot list</h2>
<ol class="shots">
${r.shots.shots.map((s) => `<li><span class="at">${esc(s.at)}</span> ${esc(s.what)}</li>`).join('\n')}
</ol>
<p><b>Don't:</b> ${esc(r.shots.donts.join(' '))}</p>
</section>

<section>
<h2>Skipped rows</h2>
${skipped}
</section>
${warnings}
<footer>Printed by ShopMap Ready. It publishes nothing: everything here is text a person pastes into Google. It reduces obvious causes of rejection; it cannot predict Google's decisions.</footer>
</body>
</html>
`;
}

// ---- CLI ----

const USAGE = `Usage:
  node shopmap.js [--data data.csv] [--target target_profile.csv] [--out output/launch_kit.html] [--no-db]
  node shopmap.js runs [--limit 10]          list runs saved in Postgres
  node shopmap.js gbp:auth                   sign in to Google Business Profile (this tool only reads)
  node shopmap.js gbp:locations              list profiles the signed-in account manages
  node shopmap.js gbp:pull locations/<id> [--target target_profile.csv] [--out target_profile.gbp.csv]
Common: [--env-file .env]  (default: .env next to shopmap.js; variables already set win)`;

const COMMANDS = ['runs', 'gbp:auth', 'gbp:locations', 'gbp:pull'];

function parseArgs(argv) {
  const args = {
    command: null, positional: null, data: 'data.csv', target: 'target_profile.csv', out: null,
    db: true, envFile: path.join(__dirname, '.env'), limit: 10,
  };
  const takesValue = { '--data': 'data', '--target': 'target', '--out': 'out', '--env-file': 'envFile', '--limit': 'limit' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (takesValue[a]) {
      if (argv[i + 1] === undefined) return { error: `${a} needs a value` };
      args[takesValue[a]] = argv[++i];
    } else if (a === '--no-db') args.db = false;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (i === 0 && COMMANDS.includes(a)) args.command = a;
    else if (i === 1 && args.command === 'gbp:pull' && !a.startsWith('-')) args.positional = a;
    else return { error: `unknown argument: ${a}` };
  }
  const limit = parseInteger(String(args.limit));
  if (typeof limit !== 'number' || limit < 1) return { error: `--limit must be a whole number above 0` };
  args.limit = limit;
  return args;
}

/** Load KEY=value pairs from an env file. Variables already in the environment win. */
function loadEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const [k, v] of Object.entries(require('node:util').parseEnv(text))) {
    if (!(k in process.env)) process.env[k] = v;
  }
}

async function saveToPostgres(report) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.log('\nPostgres: DATABASE_URL not set — this run was not saved (add it to .env, or pass --no-db).');
    return;
  }
  try {
    const db = require('./db.js');
    const id = await db.withClient(url, async (client) => {
      await db.migrate(client);
      return db.saveRun(client, report);
    });
    console.log(`\nSaved run #${id} to Postgres.`);
  } catch (e) {
    console.error(`\nPostgres: could not save this run (${e.message || e.code || e}). The kit above is still valid.`);
  }
}

async function listSavedRuns(limit) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL not set — add it to .env to keep a history of runs.');
    return 1;
  }
  try {
    const db = require('./db.js');
    const runs = await db.withClient(url, async (client) => {
      await db.migrate(client);
      return db.listRuns(client, limit);
    });
    if (!runs.length) console.log('No runs saved yet.');
    for (const r of runs) {
      const when = r.created_at.toISOString().slice(0, 16).replace('T', ' ');
      console.log(`#${r.id}  ${when} UTC  ${r.data_file}: ${r.usable_count} usable / ${r.skipped_count} skipped  ·  ${plural(r.findings, 'finding')} (${r.high} high)`);
    }
    return 0;
  } catch (e) {
    console.error(`Postgres: ${e.message || e.code || e}`);
    return 1;
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.error) { console.error(`${args.error}\n${USAGE}`); return 2; }
  if (args.help) { console.log(USAGE); return 0; }
  loadEnvFile(args.envFile);

  if (args.command === 'runs') return listSavedRuns(args.limit);
  if (args.command === 'gbp:pull' && !args.positional) {
    console.error(`gbp:pull needs a location name, e.g. gbp:pull locations/1234567890\n${USAGE}`);
    return 2;
  }
  if (args.command && args.command.startsWith('gbp:')) {
    return require('./gbp.js').runCommand(args.command, { positional: args.positional, target: args.target, out: args.out });
  }

  args.out = args.out || path.join('output', 'launch_kit.html');
  const report = buildReport({ dataFile: args.data, targetFile: args.target, config: CONFIG });
  if (report.data_error) { console.error(`Cannot build the kit: data file ${report.data_error}`); return 1; }

  console.log(renderTerminal(report));
  try {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, renderHtml(report));
    console.log(`\nWrote ${args.out}`);
  } catch (e) {
    console.error(`Could not write ${args.out}: ${e.message}`);
    return 1;
  }
  if (args.db) await saveToPostgres(report);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = {
  CONFIG,
  INVALID,
  PROFILE_COLUMNS,
  clean,
  parseInteger,
  parseHHMM,
  parseYesNo,
  parseCsv,
  loadRows,
  loadTargetProfile,
  fmtHHMM,
  titleProblems,
  analyzeStreet,
  similarity,
  checkProfile,
  waLink,
  buildReport,
  renderTerminal,
  renderHtml,
  main,
};
