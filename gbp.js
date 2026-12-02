'use strict';
/*
 * Google Business Profile — READ-ONLY.
 *
 * Signs in with the OAuth client in .env (PKCE + state), keeps the token in Postgres,
 * lists the locations the signed-in Google account manages, and pulls one location
 * into a target-profile CSV so the pre-flight checks can run on what is live.
 *
 * Nothing here creates, edits or publishes anything on Google. The core tool
 * (shopmap.js on the CSVs) never needs this file.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const SCOPE = 'https://www.googleapis.com/auth/business.manage';
const ENDPOINTS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  accounts: 'https://mybusinessaccountmanagement.googleapis.com/v1',
  info: 'https://mybusinessbusinessinformation.googleapis.com/v1',
};
const READ_MASK = 'name,title,storefrontAddress,phoneNumbers,categories,regularHours,profile,metadata';
const API_ACCESS_FORM = 'https://developers.google.com/my-business/content/prereqs';
const MAX_PAGES = 50;
const REFRESH_MARGIN_MS = 60_000;

class GbpError extends Error {}

// ---------- OAuth ----------

/** PKCE S256 code challenge (RFC 7636). */
function challengeFor(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url'); // 43 unreserved chars
  return { verifier, challenge: challengeFor(verifier) };
}

function readCredentials(env = process.env) {
  const keys = ['GBP_OAUTH_CLIENT_ID', 'GBP_OAUTH_CLIENT_SECRET', 'GBP_OAUTH_REDIRECT_URI'];
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) return { error: `missing ${missing.join(', ')} in .env` };
  return { clientId: env.GBP_OAUTH_CLIENT_ID, clientSecret: env.GBP_OAUTH_CLIENT_SECRET, redirectUri: env.GBP_OAUTH_REDIRECT_URI };
}

function buildAuthUrl({ clientId, redirectUri, state, challenge }, endpoints = ENDPOINTS) {
  const u = new URL(endpoints.auth);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

/**
 * Listen on the redirect URI (loopback only) until Google sends the browser back.
 * Resolves with the authorization code; rejects on a wrong state, declined consent,
 * a busy port or a timeout. "localhost" listens on both 127.0.0.1 and ::1.
 */
function waitForCode({ redirectUri, state, timeoutMs = 300_000, onReady = () => {} }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(redirectUri);
    } catch {
      reject(new GbpError(`GBP_OAUTH_REDIRECT_URI is not a URL: ${redirectUri}`));
      return;
    }
    const loopback = { localhost: ['127.0.0.1', '::1'], '127.0.0.1': ['127.0.0.1'], '[::1]': ['::1'] };
    if (target.protocol !== 'http:' || !loopback[target.hostname]) {
      reject(new GbpError(`GBP_OAUTH_REDIRECT_URI must be http://localhost:<port>/... so this tool can catch Google's redirect (got ${redirectUri})`));
      return;
    }
    const port = Number(target.port || 80);
    const servers = [];
    let settled = false;
    let timer;

    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of servers) s.close();
      if (error) reject(error);
      else resolve(code);
    };

    const handler = (req, res) => {
      const url = new URL(req.url, redirectUri);
      const page = (status, msg) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end(`<!DOCTYPE html><meta charset="utf-8"><title>ShopMap Ready</title><p style="font:16px system-ui;margin:2em">${msg}</p>`);
      };
      if (url.pathname !== target.pathname) {
        res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' });
        res.end('Not found');
        return;
      }
      const declined = url.searchParams.get('error');
      if (declined) {
        page(400, 'Sign-in was cancelled. You can close this tab.');
        finish(new GbpError(`Google sign-in did not complete (${declined})`));
        return;
      }
      if (url.searchParams.get('state') !== state) {
        page(400, 'This sign-in link is stale. Run gbp:auth again.');
        finish(new GbpError('state mismatch on the Google callback — run gbp:auth again'));
        return;
      }
      const code = url.searchParams.get('code');
      if (!code) {
        page(400, 'Google did not send a code. Run gbp:auth again.');
        finish(new GbpError('Google redirected back without a code'));
        return;
      }
      page(200, 'Signed in. You can close this tab and go back to the terminal.');
      finish(null, code);
    };

    const listen = (host) =>
      new Promise((ok, fail) => {
        const s = http.createServer(handler);
        s.once('error', fail);
        s.listen(port, host, () => {
          servers.push(s);
          ok();
        });
      });

    (async () => {
      const hosts = loopback[target.hostname];
      for (const [i, host] of hosts.entries()) {
        try {
          await listen(host);
        } catch (e) {
          if (e.code === 'EADDRINUSE') {
            finish(new GbpError(`port ${port} is busy — stop whatever runs there (the app that owns this redirect URI?) and run gbp:auth again`));
            return;
          }
          if (i > 0) continue; // no IPv6 loopback on this machine: IPv4 is enough
          finish(e);
          return;
        }
      }
      timer = setTimeout(
        () => finish(new GbpError(`no answer from Google after ${Math.round(timeoutMs / 1000)}s — run gbp:auth again`)),
        timeoutMs
      );
      onReady();
    })();
  });
}

async function postForm(url, fields, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
  } catch (e) {
    throw new GbpError(`could not reach Google (${(e.cause && e.cause.code) || e.message})`);
  }
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

function toToken(json, now, previous = null) {
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token || (previous && previous.refresh_token) || null,
    scope: json.scope || (previous && previous.scope) || null,
    expires_at: new Date(now + Number(json.expires_in || 0) * 1000),
  };
}

async function exchangeCode({ code, verifier, creds, endpoints = ENDPOINTS, now = Date.now(), fetchImpl = fetch }) {
  const r = await postForm(endpoints.token, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: creds.redirectUri,
  }, fetchImpl);
  if (!r.ok || !r.json.access_token) {
    throw new GbpError(`Google refused the sign-in code: ${r.json.error_description || r.json.error || `HTTP ${r.status}`}`);
  }
  return toToken(r.json, now);
}

/** Return a usable token, refreshing it when it expires within a minute. */
async function freshToken(token, { creds, endpoints = ENDPOINTS, now = Date.now(), fetchImpl = fetch }) {
  if (new Date(token.expires_at).getTime() - REFRESH_MARGIN_MS > now) return { token, refreshed: false };
  if (!token.refresh_token) {
    throw new GbpError('the saved Google sign-in has expired and has no refresh token — run `node shopmap.js gbp:auth` again');
  }
  const r = await postForm(endpoints.token, {
    grant_type: 'refresh_token',
    refresh_token: token.refresh_token,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
  }, fetchImpl);
  if (!r.ok || !r.json.access_token) {
    throw new GbpError(
      `Google refused to refresh the sign-in (${r.json.error_description || r.json.error || `HTTP ${r.status}`}) — run \`node shopmap.js gbp:auth\` again`
    );
  }
  return { token: toToken(r.json, now, token), refreshed: true };
}

// ---------- Business Profile API (reads only) ----------

/** Turn a Google API error into what to do next, in plain words. */
function explainApiError(status, body) {
  const err = (body && body.error) || {};
  const msg = err.message || '';
  const details = Array.isArray(err.details) ? err.details : [];
  const reasons = details.map((d) => d.reason).filter(Boolean);
  const quotaZero = details.some((d) => d.metadata && String(d.metadata.quota_limit_value) === '0');

  if (status === 401) return 'Google rejected the saved sign-in (401). Run `node shopmap.js gbp:auth` again.';
  if (status === 429 && quotaZero) {
    return `This Cloud project's Business Profile API quota is 0 requests per minute: API access has not been approved for it yet. Request it at ${API_ACCESS_FORM}; until then the CSV workflow is the way. (${msg})`;
  }
  if (status === 429) return `Google rate-limited the request (429). Wait a minute and retry. (${msg})`;
  if (status === 403 && (reasons.includes('SERVICE_DISABLED') || /has not been used|is disabled/i.test(msg))) {
    return `The Business Profile APIs are switched off in this Cloud project. Enable "My Business Account Management API" and "My Business Business Information API", then retry. (${msg})`;
  }
  if (status === 403) return `Google refused (403): ${msg || 'permission denied'}. The signed-in Google account must own or manage the profile.`;
  if (status === 404) {
    return `Google found nothing there (404): ${msg || 'not found'}. Location names look like locations/1234567890 — list them with gbp:locations.`;
  }
  return `Google API error ${status}: ${msg || 'no details'}`;
}

async function apiGet(url, accessToken, { fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(url, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } });
  } catch (e) {
    throw new GbpError(`could not reach Google (${(e.cause && e.cause.code) || e.message})`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new GbpError(explainApiError(res.status, json));
  return json;
}

async function pagedGet(url, key, accessToken, opts) {
  const items = [];
  let pageToken = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const u = new URL(url);
    if (pageToken) u.searchParams.set('pageToken', pageToken);
    const body = await apiGet(u, accessToken, opts);
    items.push(...(body[key] || []));
    pageToken = body.nextPageToken;
    if (!pageToken) break;
  }
  return items;
}

/** Every location of every account the signed-in Google user can see: [{ account, location }]. */
async function listLocations(accessToken, { endpoints = ENDPOINTS, fetchImpl = fetch } = {}) {
  const accountsUrl = new URL(`${endpoints.accounts}/accounts`);
  accountsUrl.searchParams.set('pageSize', '20');
  const accounts = await pagedGet(accountsUrl, 'accounts', accessToken, { fetchImpl });
  const out = [];
  for (const account of accounts) {
    const u = new URL(`${endpoints.info}/${account.name}/locations`);
    u.searchParams.set('readMask', READ_MASK);
    u.searchParams.set('pageSize', '100');
    for (const location of await pagedGet(u, 'locations', accessToken, { fetchImpl })) out.push({ account, location });
  }
  return out;
}

async function getLocation(name, accessToken, { endpoints = ENDPOINTS, fetchImpl = fetch } = {}) {
  if (!/^locations\/\d+$/.test(String(name))) {
    throw new GbpError(`"${name}" is not a location name like locations/1234567890 — list them with gbp:locations`);
  }
  const u = new URL(`${endpoints.info}/${name}`);
  u.searchParams.set('readMask', READ_MASK);
  return apiGet(u, accessToken, { fetchImpl });
}

// ---------- mapping a live location onto the target profile ----------

const pad2 = (n) => String(n || 0).padStart(2, '0');

const minutesOf = (t) => ((t && t.hours) || 0) * 60 + ((t && t.minutes) || 0);
const hhmm = (min) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;

/**
 * His usual day: per open day, the first opening and the last closing (a lunch break
 * 09:00-13:00 + 16:00-21:30 is a 09:00-21:30 day; a close on the next day counts as
 * after midnight). Then the pattern used on most days (first seen wins a tie).
 */
function typicalHours(periods) {
  if (!Array.isArray(periods) || !periods.length) return null;
  const days = new Map();
  for (const p of periods) {
    const open = minutesOf(p.openTime);
    let close = minutesOf(p.closeTime);
    if (p.closeDay && p.openDay && p.closeDay !== p.openDay) close += 1440;
    const d = days.get(p.openDay) || { open: Infinity, close: -Infinity };
    days.set(p.openDay, { open: Math.min(d.open, open), close: Math.max(d.close, close) });
  }
  const counts = new Map();
  for (const { open, close } of days.values()) {
    const k = `${hhmm(open)}|${close === 1440 ? '24:00' : hhmm(close % 1440)}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const [open, close] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0].split('|');
  return { open, close };
}

const text = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const first = (...vals) => vals.find((v) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')) ?? null;

/**
 * Google wins for what the listing holds (title, address, phone, category, hours, description);
 * the walk wins for what only standing at the shop can tell (board, signage, owner, Plus Code, landmark).
 */
function locationToProfile(loc, fieldwork) {
  const fw = fieldwork || {};
  const a = loc.storefrontAddress || {};
  const lines = (a.addressLines || []).map(text).filter(Boolean);
  const hours = typicalHours(loc.regularHours && loc.regularHours.periods);
  const category = loc.categories && loc.categories.primaryCategory && loc.categories.primaryCategory.displayName;
  return {
    owner_name: first(fw.owner_name),
    board_name: first(fw.board_name),
    proposed_title: first(text(loc.title), fw.proposed_title),
    shop_no: lines.length ? null : first(fw.shop_no), // Google's first address line already carries it
    road: lines.length ? lines[0] : first(fw.road),
    landmark: first(fw.landmark, lines.slice(1).join(', ') || null),
    locality: first(text(a.sublocality), fw.locality),
    city: first(text(a.locality), fw.city),
    state: first(text(a.administrativeArea), fw.state),
    pincode: first(text(a.postalCode), fw.pincode),
    phone: first(text(loc.phoneNumbers && loc.phoneNumbers.primaryPhone), fw.phone),
    primary_category: first(text(category), fw.primary_category),
    open_time: hours ? hours.open : first(fw.open_time),
    close_time: hours ? hours.close : first(fw.close_time),
    has_permanent_board: typeof fw.has_permanent_board === 'boolean' ? fw.has_permanent_board : null,
    description: first(text(loc.profile && loc.profile.description), fw.description),
    plus_code: first(fw.plus_code),
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return 'NA';
  if (v === true) return 'yes';
  if (v === false) return 'no';
  const s = String(v);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeProfileCsv(profile, file) {
  const { PROFILE_COLUMNS } = require('./shopmap.js');
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, `${PROFILE_COLUMNS.join(',')}\n${PROFILE_COLUMNS.map((c) => csvCell(profile[c])).join(',')}\n`);
}

// ---------- commands ----------

async function savedAccessToken(db, client, creds, ctx) {
  const saved = await db.latestGbpToken(client, creds.clientId);
  if (!saved) throw new GbpError('no Google sign-in saved yet — run `node shopmap.js gbp:auth` first');
  const { token, refreshed } = await freshToken(saved, { creds, endpoints: ctx.endpoints, now: Date.now(), fetchImpl: ctx.fetchImpl });
  if (refreshed) await db.updateGbpToken(client, saved.id, token);
  return token.access_token;
}

async function cmdAuth(db, client, creds, ctx) {
  const { verifier, challenge } = pkcePair();
  const state = crypto.randomBytes(16).toString('hex');
  const url = buildAuthUrl({ ...creds, state, challenge }, ctx.endpoints);
  const code = await waitForCode({
    redirectUri: creds.redirectUri,
    state,
    timeoutMs: ctx.timeoutMs,
    onReady: () => {
      ctx.log("Open this link in a browser signed in to the Google account that owns or manages the shop's profile:");
      ctx.log(url);
      ctx.log(`Waiting for Google to send the browser back to ${creds.redirectUri} ...`);
    },
  });
  const token = await exchangeCode({ code, verifier, creds, endpoints: ctx.endpoints, now: Date.now(), fetchImpl: ctx.fetchImpl });
  await db.saveGbpToken(client, creds.clientId, token);
  ctx.log(`Signed in. Saved to Postgres${token.refresh_token ? ' with a refresh token' : ' without a refresh token (sign in again after it expires)'}.`);
  ctx.log('Next: node shopmap.js gbp:locations');
  return 0;
}

async function cmdLocations(db, client, creds, ctx) {
  const accessToken = await savedAccessToken(db, client, creds, ctx);
  const list = await listLocations(accessToken, ctx);
  if (!list.length) {
    ctx.log('No locations under this Google account. If he has not started a profile yet, the CSV workflow is the way.');
    return 0;
  }
  for (const { account, location } of list) {
    const a = location.storefrontAddress || {};
    const where = [...(a.addressLines || []), a.locality, a.postalCode].filter(Boolean).join(', ');
    ctx.log(`${location.name}  "${location.title || '(no name)'}"  ${where}  [${account.accountName || account.name}]`);
  }
  ctx.log('\nPull one into a profile CSV: node shopmap.js gbp:pull locations/<id>');
  return 0;
}

async function cmdPull(db, client, creds, ctx, args) {
  if (!args.positional) throw new GbpError('gbp:pull needs a location name, e.g. gbp:pull locations/1234567890');
  const accessToken = await savedAccessToken(db, client, creds, ctx);
  const loc = await getLocation(args.positional, accessToken, ctx);
  const { loadTargetProfile } = require('./shopmap.js');
  const walk = args.target ? loadTargetProfile(args.target) : { profile: null, warnings: [] };
  for (const w of walk.warnings) ctx.log(`Note: ${w}`);
  const out = args.out || 'target_profile.gbp.csv';
  writeProfileCsv(locationToProfile(loc, walk.profile), out);
  ctx.log(`Wrote ${out}: ${loc.name} ("${loc.title || 'no name'}") merged with the walk's ${args.target || '(no profile CSV)'}.`);
  ctx.log(`Check it: node shopmap.js --target ${out}`);
  return 0;
}

const HANDLERS = { 'gbp:auth': cmdAuth, 'gbp:locations': cmdLocations, 'gbp:pull': cmdPull };

/** Run one gbp:* command. Returns an exit code; never throws. */
async function runCommand(command, args = {}, opts = {}) {
  const ctx = {
    env: opts.env || process.env,
    log: opts.log || console.log,
    error: opts.error || console.error,
    endpoints: opts.endpoints || ENDPOINTS,
    fetchImpl: opts.fetchImpl || fetch,
    timeoutMs: opts.timeoutMs ?? 300_000,
  };
  const handler = HANDLERS[command];
  if (!handler) {
    ctx.error(`unknown command: ${command}`);
    return 2;
  }
  const creds = readCredentials(ctx.env);
  if (creds.error) {
    ctx.error(`Google Business Profile: ${creds.error} (see .env.example)`);
    return 1;
  }
  if (!ctx.env.DATABASE_URL) {
    ctx.error('Google Business Profile: the sign-in is kept in Postgres — set DATABASE_URL in .env first.');
    return 1;
  }
  const db = require('./db.js');
  try {
    return await db.withClient(ctx.env.DATABASE_URL, async (client) => {
      await db.migrate(client);
      return handler(db, client, creds, ctx, args);
    });
  } catch (e) {
    ctx.error(`Google Business Profile: ${e.message || e.code || e}`);
    return 1;
  }
}

module.exports = {
  SCOPE, ENDPOINTS, READ_MASK, GbpError,
  challengeFor, pkcePair, readCredentials, buildAuthUrl, waitForCode,
  exchangeCode, freshToken, explainApiError, listLocations, getLocation,
  locationToProfile, writeProfileCsv, runCommand,
};
