'use strict';
/*
 * "Sign in with Google" (OpenID Connect authorization-code flow with PKCE).
 * Asks only for the basic profile: openid, email, profile. Uses the OAuth client from .env.
 */
const crypto = require('node:crypto');
const { pkcePair } = require('../gbp.js');

const GOOGLE = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
};
const SCOPES = 'openid email profile';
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

function createGoogleSignIn({ clientId, clientSecret, redirectUri, endpoints = GOOGLE, fetchImpl = fetch }) {
  const pending = new Map(); // state → { verifier, next, expires }

  function sweep(now) {
    for (const [state, entry] of pending) if (entry.expires < now) pending.delete(state);
  }

  /** Returns { url, state }: send the browser to url, and remember state in a cookie. */
  function start(next) {
    const now = Date.now();
    sweep(now);
    const state = crypto.randomBytes(32).toString('base64url');
    const { verifier, challenge } = pkcePair();
    pending.set(state, { verifier, next: safeNext(next), expires: now + STATE_TTL_MS });
    const url = new URL(endpoints.auth);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return { url: url.toString(), state };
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

  /** Google sent the browser back: check it is the same sign-in, then ask Google who this is. */
  async function finish({ state, code, cookieState }) {
    const entry = state ? pending.get(state) : null;
    if (!entry || entry.expires < Date.now() || !cookieState || !sameString(cookieState, state) || !code) {
      throw new SignInError(400, 'This sign-in has expired or was started in another browser. Start again from the app.');
    }
    pending.delete(state);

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
      user: { sub: String(info.json.sub), email: String(info.json.email), name: info.json.name || null, picture: info.json.picture || null },
      next: entry.next,
    };
  }

  return { start, finish, cancel };
}

module.exports = { GOOGLE, SCOPES, SignInError, safeNext, createGoogleSignIn };
