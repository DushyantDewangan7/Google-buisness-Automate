'use strict';
/*
 * "Sign in with Google" (OpenID Connect authorization-code flow with PKCE).
 * Sign-in asks only for the basic profile: openid, email, profile. Uses the OAuth client from .env.
 * "Connect Google Business" is a second flow on the same client and return address: it asks for
 * business.manage with offline access, and is told apart from sign-in by the state it carries.
 */
const crypto = require('node:crypto');
const { pkcePair } = require('../gbp.js');

const GOOGLE = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
};
const SCOPES = 'openid email profile';
const BUSINESS_SCOPE = 'https://www.googleapis.com/auth/business.manage';
const CONNECT_SCOPES = `openid email ${BUSINESS_SCOPE}`;
const STATE_TTL_MS = 10 * 60_000;

class SignInError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Only same-site paths: "/post" yes; "//evil", "https://evil", "/\evil" fall back to "/". */
function safeNext(next) {
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//')) return '/';
  if (/[\\\u0000-\u001f]/.test(next)) return '/';
  return next;
}

function sameString(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createGoogleSignIn({ clientId, clientSecret, redirectUri, endpoints = GOOGLE, connectEndpoints = null, fetchImpl = fetch }) {
  const pending = new Map(); // state → { verifier, next, expires, purpose, userId }
  const forConnect = { ...endpoints, ...(connectEndpoints || {}) };

  function sweep(now) {
    for (const [state, entry] of pending) if (entry.expires < now) pending.delete(state);
  }

  /**
   * Returns { url, state }: send the browser to url, and remember state in a cookie.
   * With { connectFor: userId } it asks to manage that user's Google Business Profile (offline access, so
   * replies can be posted while nobody is signed in) instead of plain sign-in.
   */
  function start(next, { connectFor = null } = {}) {
    const now = Date.now();
    sweep(now);
    const state = crypto.randomBytes(32).toString('base64url');
    const { verifier, challenge } = pkcePair();
    const purpose = connectFor ? 'connect' : 'signin';
    pending.set(state, { verifier, next: safeNext(next), expires: now + STATE_TTL_MS, purpose, userId: connectFor });
    const url = new URL(purpose === 'connect' ? forConnect.auth : endpoints.auth);
    const params = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: purpose === 'connect' ? CONNECT_SCOPES : SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: purpose === 'connect' ? 'consent select_account' : 'select_account',
    };
    if (purpose === 'connect') params.access_type = 'offline';
    url.search = new URLSearchParams(params).toString();
    return { url: url.toString(), state };
  }

  /** Which flow a returning state belongs to ('signin', 'connect' or null when unknown). */
  function purposeOf(state) {
    const entry = state ? pending.get(state) : null;
    return entry ? entry.purpose : null;
  }

  function cancel(state) {
    if (state) pending.delete(state);
  }

  async function call(url, init) {
    try {
      const res = await fetchImpl(url, init);
      return { res, json: await res.json().catch(() => ({})) };
    } catch {
      throw new SignInError(502, 'Could not reach Google. Check the internet connection and try again.');
    }
  }

  /**
   * Google sent the browser back: check it is the same flow, then ask Google who this is.
   * Sign-in → { purpose: 'signin', user, next }.
   * Connect → { purpose: 'connect', userId, email, tokens: { access_token, refresh_token, expires_in }, next }.
   */
  async function finish({ state, code, cookieState, currentUserId = null }) {
    const entry = state ? pending.get(state) : null;
    if (!entry || entry.expires < Date.now() || !cookieState || !sameString(cookieState, state) || !code) {
      throw new SignInError(400, 'This sign-in has expired or was started in another browser. Start again from the app.');
    }
    pending.delete(state);
    if (entry.purpose === 'connect') {
      // Checked before the code is used: a connection only ever lands on the LaneMap account that asked for it.
      if (!currentUserId || currentUserId !== entry.userId) {
        throw new SignInError(403, 'This connection was started from a different LaneMap account. Sign in with that account and connect again.');
      }
      return finishConnect(entry, code);
    }

    const token = await call(endpoints.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: entry.verifier,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
      }).toString(),
    });
    if (!token.res.ok || !token.json.access_token) {
      throw new SignInError(502, `Google did not accept this sign-in (${token.json.error || `HTTP ${token.res.status}`}). Start again.`);
    }

    const info = await call(endpoints.userinfo, { headers: { authorization: `Bearer ${token.json.access_token}` } });
    if (!info.res.ok || !info.json.sub || !info.json.email) {
      throw new SignInError(502, 'Google did not share the account details. Start again.');
    }
    if (info.json.email_verified !== true && info.json.email_verified !== 'true') {
      throw new SignInError(403, "This Google account's email address is not verified. Verify it with Google, then sign in again.");
    }
    return {
      purpose: 'signin',
      user: { sub: String(info.json.sub), email: String(info.json.email), name: info.json.name || null, picture: info.json.picture || null },
      next: entry.next,
    };
  }

  async function finishConnect(entry, code) {
    const token = await call(forConnect.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, code_verifier: entry.verifier,
        client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
      }).toString(),
    });
    if (!token.res.ok || !token.json.access_token) {
      throw new SignInError(502, `Google did not accept the connection (${token.json.error || `HTTP ${token.res.status}`}). Start again.`);
    }
    const granted = String(token.json.scope || '').split(/\s+/);
    if (!granted.includes(BUSINESS_SCOPE)) {
      throw new SignInError(403, 'Google did not give permission to manage the Business Profile. Connect again and tick the box that lets LaneMap manage your business.');
    }
    if (!token.json.refresh_token) {
      throw new SignInError(502, 'Google did not give lasting access. Remove LaneMap under "Third-party apps" in your Google account, then connect again.');
    }
    const info = await call(forConnect.userinfo, { headers: { authorization: `Bearer ${token.json.access_token}` } });
    if (!info.res.ok || !info.json.email) throw new SignInError(502, 'Google did not share which account this is. Connect again.');
    return {
      purpose: 'connect',
      userId: entry.userId,
      email: String(info.json.email),
      tokens: { access_token: token.json.access_token, refresh_token: token.json.refresh_token, expires_in: Number(token.json.expires_in || 3600) },
      next: entry.next,
    };
  }

  return { start, finish, cancel, purposeOf };
}

module.exports = { GOOGLE, SCOPES, CONNECT_SCOPES, BUSINESS_SCOPE, SignInError, safeNext, createGoogleSignIn };
