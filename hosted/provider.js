// The sign-in side of the hosted URL2Pin MCP server (OAuth 2.1 with PKCE, as MCP clients expect).
//
// How a connection is made:
//   1. The assistant (Claude, ChatGPT...) registers itself and sends the person to /authorize.
//   2. authorize() sends their browser to the URL2Pin approval page (url2pin.com/connect), where they
//      are signed in to URL2Pin as usual and see who is asking and what it may do.
//   3. On "Allow", that page creates an ordinary URL2Pin API key for the account (the same kind the
//      person can create and delete by hand in My account) and passes it to approve() below.
//   4. approve() checks the key really works, then gives the assistant a short-lived code, which it
//      swaps for tokens. The key travels inside those tokens, encrypted, and is never shown to anyone.
//
// What this buys:
//   - The main URL2Pin backend is not changed at all. The hosted server reaches it only through the
//     public /api/v1 routes, with exactly the powers of an API key (pins, boards, schedule; never
//     billing, never account settings).
//   - The person can cut the connection at any time by deleting the key in My account.
//   - This server stores nothing. See seal.js.

import { InvalidGrantError, InvalidTokenError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { seal, open, expiryOf, sha256 } from './seal.js';

export const ACCESS_TTL_SECONDS = 60 * 60; // 1 hour
export const REFRESH_TTL_SECONDS = 180 * 24 * 60 * 60; // 180 days, renewed on every refresh
export const CODE_TTL_SECONDS = 5 * 60;
// Long enough for someone who has to sign in, or create a URL2Pin account, on the way.
export const REQUEST_TTL_SECONDS = 30 * 60;
export const SCOPE = 'pins';

const MAX_REDIRECT_URIS = 5;
const MAX_NAME = 80;
const API_KEY_RE = /^u2p_live_[0-9a-f]{48}$/;

/**
 * Where an assistant may ask to be sent back to. The approval page on url2pin.com navigates the
 * person's browser to this address, so anything a browser would RUN there instead of opening
 * (javascript:, data:, ...) must never be accepted. Allowed: https anywhere, http on this computer
 * only (local apps), and an app's own scheme such as cursor:// or claude://.
 */
const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'view-source:', 'ftp:', 'ws:', 'wss:']);
export function isAllowedRedirectUri(uri) {
  let u;
  try {
    u = new URL(String(uri));
  } catch {
    return false;
  }
  if (String(uri).length > 300 || u.hash) return false;
  if (u.protocol === 'https:') return Boolean(u.hostname);
  if (u.protocol === 'http:') return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !BLOCKED_SCHEMES.has(u.protocol);
}

const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);

/** Only what the approval page needs, and only web addresses a person could recognise. */
function redirectHost(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.host : `${u.protocol}//${u.host || u.pathname}`;
  } catch {
    return '';
  }
}

/**
 * @param {object} o
 * @param {Buffer} o.key sealing key (seal.js deriveKey)
 * @param {string} o.consentUrl the approval page, e.g. https://url2pin.com/connect
 * @param {(apiKey: string) => Promise<boolean>} o.checkApiKey true when URL2Pin accepts the key
 * @param {() => number} [o.now]
 */
export function createProvider({ key, consentUrl, checkApiKey, now = () => Date.now() }) {
  // Best effort only (one process, lost on restart): a code is single use. PKCE is what actually
  // protects a code; this just refuses an honest client's accidental replay.
  const usedCodes = new Map();
  const markUsed = (code) => {
    const t = now();
    for (const [k, exp] of usedCodes) if (exp < t) usedCodes.delete(k);
    usedCodes.set(sha256(code), t + CODE_TTL_SECONDS * 1000);
  };

  const clientsStore = {
    getClient(clientId) {
      const c = open(key, 'client', clientId, { now: now() });
      if (!c) return undefined;
      return {
        client_id: clientId,
        client_id_issued_at: c.iat,
        client_name: c.n,
        redirect_uris: c.r,
        token_endpoint_auth_method: c.m,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...(c.s ? { client_secret: c.s, client_secret_expires_at: c.se || 0 } : {}),
      };
    },
    registerClient(client) {
      const uris = Array.isArray(client.redirect_uris) ? client.redirect_uris.map(String) : [];
      if (!uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every(isAllowedRedirectUri)) {
        throw new InvalidRequestError('redirect_uris must list 1 to 5 https URLs (or http on localhost, or an app scheme)');
      }
      const iat = Math.floor(now() / 1000);
      const data = { n: clean(client.client_name, MAX_NAME) || 'An app', r: uris, m: client.token_endpoint_auth_method || 'client_secret_post', iat };
      if (client.client_secret) {
        data.s = client.client_secret;
        data.se = client.client_secret_expires_at || 0;
      }
      const clientId = seal(key, 'client', data, { now: now() });
      return { ...client, client_id: clientId, client_id_issued_at: iat, client_name: data.n, redirect_uris: uris };
    },
  };

  function issueTokens(clientId, apiKey) {
    const data = { c: sha256(clientId), k: apiKey };
    return {
      access_token: seal(key, 'access', data, { ttlSeconds: ACCESS_TTL_SECONDS, now: now() }),
      token_type: 'bearer',
      expires_in: ACCESS_TTL_SECONDS,
      scope: SCOPE,
      refresh_token: seal(key, 'refresh', data, { ttlSeconds: REFRESH_TTL_SECONDS, now: now() }),
    };
  }

  const provider = {
    get clientsStore() {
      return clientsStore;
    },

    /** Step 2: hand the browser to the approval page with the request sealed in the address. */
    async authorize(client, params, res) {
      const request = seal(
        key,
        'request',
        { c: client.client_id, ru: params.redirectUri, cc: params.codeChallenge, st: params.state, rs: params.resource ? String(params.resource) : undefined },
        { ttlSeconds: REQUEST_TTL_SECONDS, now: now() }
      );
      const u = new URL(consentUrl);
      u.searchParams.set('request', request);
      res.redirect(302, u.toString());
    },

    async challengeForAuthorizationCode(client, code) {
      const d = open(key, 'code', code, { now: now() });
      if (!d || d.c !== sha256(client.client_id)) throw new InvalidGrantError('Invalid or expired authorization code');
      return d.cc;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const d = open(key, 'code', code, { now: now() });
      if (!d || d.c !== sha256(client.client_id)) throw new InvalidGrantError('Invalid or expired authorization code');
      if (redirectUri !== undefined && redirectUri !== d.ru) throw new InvalidGrantError('redirect_uri does not match the authorization request');
      if (usedCodes.has(sha256(code))) throw new InvalidGrantError('Authorization code already used');
      markUsed(code);
      return issueTokens(client.client_id, d.k);
    },

    async exchangeRefreshToken(client, refreshToken) {
      const d = open(key, 'refresh', refreshToken, { now: now() });
      if (!d || d.c !== sha256(client.client_id)) throw new InvalidGrantError('Invalid or expired refresh token');
      return issueTokens(client.client_id, d.k);
    },

    async verifyAccessToken(token) {
      const d = open(key, 'access', token, { now: now() });
      if (!d) throw new InvalidTokenError('Invalid or expired access token');
      return { token, clientId: d.c, scopes: [SCOPE], expiresAt: expiryOf(key, 'access', token), extra: { apiKey: d.k } };
    },
  };

  /** What the approval page shows. Null when the request is invalid or older than 15 minutes. */
  function describeRequest(request) {
    const d = open(key, 'request', request, { now: now() });
    if (!d) return null;
    const client = clientsStore.getClient(d.c);
    if (!client) return null;
    return { client_name: client.client_name, redirect_host: redirectHost(d.ru) };
  }

  function redirectTo(d, params) {
    const u = new URL(d.ru);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    if (d.st !== undefined) u.searchParams.set('state', d.st);
    return u.toString();
  }

  /** Step 4. Returns { redirect_to } or { error }. */
  async function approve(request, apiKey) {
    const d = open(key, 'request', request, { now: now() });
    if (!d || !clientsStore.getClient(d.c)) return { error: 'expired', message: 'This request has expired. Start again from the app you are connecting.' };
    const k = String(apiKey || '').trim();
    if (!API_KEY_RE.test(k) || !(await checkApiKey(k))) return { error: 'bad_key', message: 'URL2Pin did not accept the connection. Please try again.' };
    const code = seal(key, 'code', { c: sha256(d.c), cc: d.cc, ru: d.ru, k }, { ttlSeconds: CODE_TTL_SECONDS, now: now() });
    return { redirect_to: redirectTo(d, { code }) };
  }

  function deny(request) {
    const d = open(key, 'request', request, { now: now() });
    if (!d || !clientsStore.getClient(d.c)) return { error: 'expired', message: 'This request has expired.' };
    return { redirect_to: redirectTo(d, { error: 'access_denied', error_description: 'The person did not allow the connection.' }) };
  }

  return { provider, describeRequest, approve, deny };
}
