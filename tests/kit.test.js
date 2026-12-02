// Phase 4 — Kit: terminal summary + HTML + CLI
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sm = require('../shopmap.js');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const LANE = path.join(FIX, 'lane.csv');
const GOOD = path.join(FIX, 'good_profile.csv');
const AWFUL = path.join(FIX, 'awful_profile.csv');
const BAD_ROWS = path.join(__dirname, 'bad_rows.csv');
const tmpOut = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-')), 'kit.html');

test('waLink makes wa.me links for Indian mobiles only', () => {
  assert.equal(sm.waLink('9876543210'), 'https://wa.me/919876543210');
  assert.equal(sm.waLink('98765 43210'), 'https://wa.me/919876543210');
  assert.equal(sm.waLink('+91 98765-43210'), 'https://wa.me/919876543210');
  assert.equal(sm.waLink('0866 2345678'), null); // landline
  assert.equal(sm.waLink('12345'), null);
  assert.equal(sm.waLink(null), null);
});

test('buildReport on a clean profile: no findings, sheet keeps his title and builds the WhatsApp link', () => {
  const r = sm.buildReport({ dataFile: LANE, targetFile: GOOD, config: sm.CONFIG });
  assert.deepEqual(r.findings, []);
  assert.equal(r.sheet.title, 'Sri Sai Hardware Stores');
  assert.equal(r.sheet.title_changed, false);
  assert.equal(r.sheet.hours, '09:30–21:15');
  assert.equal(r.sheet.whatsapp, 'https://wa.me/919876543210');
  assert.equal(r.street.median_reviews.value, 18.5);
});

test('buildReport on the awful profile recommends the board name as title', () => {
  const r = sm.buildReport({ dataFile: LANE, targetFile: AWFUL, config: sm.CONFIG });
  assert.equal(r.findings.length, 6);
  assert.equal(r.sheet.title, 'Sri Sai Hardware');
  assert.equal(r.sheet.title_changed, true);
});

test('terminal summary shows the lane with n, the goal and the closing-hour gap', () => {
  const out = sm.renderTerminal(sm.buildReport({ dataFile: LANE, targetFile: GOOD, config: sm.CONFIG }));
  assert.match(out, /5 of 8/);
  assert.match(out, /18\.5 \(n=4\)/);
  assert.match(out, /goal: 23 reviews/);
  assert.match(out, /21:15 \(n=5\) → he closes 21:15, same time as the lane/); // profile 21:15 beats his row's 22:00
  assert.match(out, /9 usable \/ 0 skipped/);
});

test('terminal summary calls out a late-closing advantage', () => {
  const late = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-')), 'late.csv');
  fs.writeFileSync(late, fs.readFileSync(GOOD, 'utf8').replace(',09:30,21:15,', ',09:30,22:00,'));
  const out = sm.renderTerminal(sm.buildReport({ dataFile: LANE, targetFile: late, config: sm.CONFIG }));
  assert.match(out, /he closes 22:00, 45 min later — an advantage/);
});

test('terminal summary says "too few to compare" instead of a median of one or two shops', () => {
  const out = sm.renderTerminal(sm.buildReport({ dataFile: BAD_ROWS, targetFile: GOOD, config: sm.CONFIG }));
  assert.match(out, /reviews:.*too few to compare \(n=1\)/i);
  assert.match(out, /closing time:.*too few to compare \(n=2\)/i);
});

test('terminal summary lists findings with their fixes, and skipped rows with lines', () => {
  const out = sm.renderTerminal(sm.buildReport({ dataFile: BAD_ROWS, targetFile: AWFUL, config: sm.CONFIG }));
  assert.match(out, /6 findings \(2 high, 4 medium\)/);
  assert.match(out, /\[HIGH\] TITLE_STUFFING/);
  assert.match(out, /Fix: Use only the name on the board: "Sri Sai Hardware"/);
  assert.match(out, /line 5: review_count "many"/);
});

test('HTML kit is self-contained, A4-friendly, and escapes what was typed into the CSVs', () => {
  const r = sm.buildReport({ dataFile: LANE, targetFile: GOOD, config: sm.CONFIG });
  r.profile.proposed_title = '<script>alert(1)</script>';
  r.sheet.title = '<script>alert(1)</script>';
  const html = sm.renderHtml(r);
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /@page\s*\{[^}]*A4/);
  assert.doesNotMatch(html, /<script|<link|https?:\/\/(?!wa\.me)/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('HTML kit has the five sections and the shot list don\'ts', () => {
  const html = sm.renderHtml(sm.buildReport({ dataFile: BAD_ROWS, targetFile: AWFUL, config: sm.CONFIG }));
  for (const h of ['The lane', 'Before you publish', 'Copy-paste sheet', '30-second video shot list', 'Skipped rows']) {
    assert.ok(html.includes(`>${h}<`), h);
  }
  assert.match(html, /Aadhaar/);
  assert.match(html, /line 4/);
});

test('CLI writes the kit and prints the summary', () => {
  const out = tmpOut();
  const res = spawnSync(process.execPath, ['shopmap.js', '--data', LANE, '--target', AWFUL, '--out', out, '--no-db'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /BEFORE YOU PUBLISH — 6 findings/);
  assert.match(res.stdout, /Wrote /);
  assert.match(fs.readFileSync(out, 'utf8'), /Sri Sai Hardware/);
});

test('CLI exits 1 without writing a kit when the data file is missing', () => {
  const out = tmpOut();
  const res = spawnSync(process.execPath, ['shopmap.js', '--data', 'no-such-file.csv', '--out', out, '--no-db'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /no-such-file\.csv not found/);
  assert.equal(fs.existsSync(out), false);
});

test('CLI rejects unknown arguments with usage and exit 2', () => {
  const res = spawnSync(process.execPath, ['shopmap.js', '--bogus'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Usage:/);
});

test('review #2: the NO_PROFILE finding says why the profile was refused', () => {
  const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shopmap-')), 't.csv');
  fs.writeFileSync(bad, fs.readFileSync(GOOD, 'utf8').replace('"Opp. test transformer, near test ATM"', 'Opp. test transformer, near test ATM'));
  const r = sm.buildReport({ dataFile: LANE, targetFile: bad, config: sm.CONFIG });
  assert.equal(r.findings[0].code, 'NO_PROFILE');
  assert.match(r.findings[0].what, /unquoted comma/);
});
