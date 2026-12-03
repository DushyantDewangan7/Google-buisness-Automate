'use strict';
/*
 * Access tokens for a connected Google Business account: reuse the saved one while it is fresh,
 * otherwise refresh it with the sealed refresh token and save the new one.
 * When Google refuses the refresh (revoked, or the 7-day limit Google puts on apps still in "Testing"),
 * the connection is marked "connect again".
 */
const store = require('./store.js');
const { BusinessApiError } = require('./business.js');

const MARGIN_MS = 5 * 60_000;
const RECONNECT_MESSAGE =
  'Google ended this connection (it was removed, or Google limits apps still in testing to 7 days). Connect the Google account again.';

function createTokenSource({ db, box, creds, endpoints, fetchImpl = fetch, now = () => Date.now() }) {
  async function tokenFor(conn) {
    if (conn.status === 'reconnect') throw new BusinessApiError(conn.last_error || RECONNECT_MESSAGE, { status: 409, code: 'RECONNECT' });
    const expires = conn.access_expires_at ? new Date(conn.access_expires_at).getTime() : 0;
    if (conn.access_token && expires - MARGIN_MS > now()) return box.open(conn.access_token);

    let res;
    try {
      res = await fetchImpl(endpoints.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', refresh_token: box.open(conn.refresh_token), client_id: creds.clientId, client_secret: creds.clientSecret,
        }).toString(),
      });
    } catch (e) {
      throw new BusinessApiError(`Could not reach Google (${(e.cause && e.cause.code) || e.message}).`, { status: 502, code: 'NETWORK' });
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      if (json.error === 'invalid_grant' || json.error === 'unauthorized_client') {
        await store.markConnection(db, conn.id, 'reconnect', RECONNECT_MESSAGE);
        conn.status = 'reconnect';
        throw new BusinessApiError(RECONNECT_MESSAGE, { status: 409, code: 'RECONNECT' });
      }
      throw new BusinessApiError(`Google did not renew the connection (${json.error || `HTTP ${res.status}`}). Try again in a minute.`, { status: 502, code: 'GOOGLE' });
    }
    const expiresAt = new Date(now() + Number(json.expires_in || 3600) * 1000);
    const sealed = box.seal(json.access_token);
    await store.saveAccessToken(db, conn.id, { accessToken: sealed, expiresAt, refreshToken: json.refresh_token ? box.seal(json.refresh_token) : null });
    Object.assign(conn, { access_token: sealed, access_expires_at: expiresAt });
    return json.access_token;
  }

  /** Run fn(token); a 401 from Google marks the connection "connect again". */
  async function withToken(conn, fn) {
    const token = await tokenFor(conn);
    try {
      return await fn(token);
    } catch (e) {
      if (e && e.code === 'RECONNECT') {
        await store.markConnection(db, conn.id, 'reconnect', e.message);
        conn.status = 'reconnect';
      }
      throw e;
    }
  }

  return { tokenFor, withToken };
}

module.exports = { createTokenSource, RECONNECT_MESSAGE };
