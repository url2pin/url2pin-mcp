// The hosted server, end to end on a local port: a real MCP client (the SDK's own, the same sign-in
// code assistants use) registers, is sent to the approval page, gets tokens and calls tools. The
// URL2Pin API is a fake, so nothing here touches a real account.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { createApp } from '../hosted/app.js';
import { deriveKey, seal, open } from '../hosted/seal.js';
import { isAllowedRedirectUri } from '../hosted/provider.js';
import { createProvider, ACCESS_TTL_SECONDS, REFRESH_TTL_SECONDS, CODE_TTL_SECONDS, REQUEST_TTL_SECONDS } from '../hosted/provider.js';

const SECRET = 'test-secret-test-secret-test-secret-123456';
const GOOD_KEY = `u2p_live_${'a'.repeat(48)}`;
const OTHER_KEY = `u2p_live_${'b'.repeat(48)}`;
const CONSENT = 'https://url2pin.example/connect';
const REDIRECT = 'https://assistant.example/callback';

/** A fake URL2Pin API. `live` is the set of keys it accepts; delete one to model "key removed". */
function fakeApi() {
  const live = new Set([GOOD_KEY, OTHER_KEY]);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const apiKey = init.headers?.['x-api-key'];
    calls.push({ path: u.pathname, apiKey, method: init.method });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (!live.has(apiKey)) return json(401, { error: 'Invalid or missing API key.', code: 'invalid_api_key' });
    if (u.pathname === '/api/v1/account/usage') {
      return json(200, { plan: apiKey === GOOD_KEY ? 'creator' : 'starter', pins_used: 12, pins_limit: 250, pins_remaining: 238 });
    }
    if (u.pathname === '/api/v1/boards') return json(200, { accounts: [{ account_id: 'acc-1', account_name: 'Home Finds', boards: [{ id: '111', name: 'Kitchen' }] }] });
    return json(404, { error: 'not found' });
  };
  return { live, calls, fetchImpl };
}

async function start(opts = {}) {
  const api = fakeApi();
  let app;
  const server = await new Promise((resolve) => {
    // The public URL is only known once the port is, so listen first on a throwaway app.
    const s = crypto.randomInt(20000, 60000);
    app = createApp({
      publicUrl: `http://127.0.0.1:${s}`,
      tokenSecret: SECRET,
      consentUrl: CONSENT,
      apiUrl: 'https://api.fake',
      allowedOrigins: ['https://url2pin.example'],
      allowedHosts: ['127.0.0.1'],
      rateLimits: false,
      fetchImpl: api.fetchImpl,
      ...opts,
    });
    const srv = app.listen(s, '127.0.0.1', () => resolve(srv));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, api, close: () => new Promise((r) => server.close(r)) };
}

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

async function register(base, extra = {}) {
  const r = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test Assistant', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...extra }),
  });
  return { status: r.status, json: await r.json() };
}

/** Runs register -> authorize -> approve by hand and returns everything a test might poke at. */
async function connect(base, { apiKey = GOOD_KEY, state = 'st-1' } = {}) {
  const reg = await register(base);
  assert.equal(reg.status, 201);
  const clientId = reg.json.client_id;
  const p = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256', state, scope: 'pins', resource: `${base}/mcp` });
  const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
  assert.equal(a.status, 302);
  const consent = new URL(a.headers.get('location'));
  assert.equal(consent.origin + consent.pathname, CONSENT);
  const request = consent.searchParams.get('request');
  const ap = await fetch(`${base}/connect/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request, api_key: apiKey }) });
  const apJson = await ap.json();
  return { clientId, request, ...p, approveStatus: ap.status, approve: apJson, code: apJson.redirect_to ? new URL(apJson.redirect_to).searchParams.get('code') : null };
}

const token = (base, params) =>
  fetch(`${base}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) }).then(async (r) => ({ status: r.status, json: await r.json() }));

async function tokensFor(base, opts) {
  const c = await connect(base, opts);
  const t = await token(base, { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId, redirect_uri: REDIRECT });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  return { ...c, tokens: t.json };
}

async function mcpClient(base, accessToken) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

/* ---------------------------------------------------------------- sealing */

test('seal: opens only with the same secret, the same type, and before expiry', () => {
  const k = deriveKey(SECRET);
  const now = Date.parse('2026-12-07T12:00:00Z');
  const s = seal(k, 'access', { k: GOOD_KEY }, { ttlSeconds: 60, now });
  assert.deepEqual(open(k, 'access', s, { now }), { k: GOOD_KEY });
  assert.equal(open(k, 'refresh', s, { now }), null, 'another type');
  assert.equal(open(k, 'access', s, { now: now + 61_000 }), null, 'expired');
  assert.equal(open(deriveKey(`${SECRET}x`), 'access', s, { now }), null, 'another secret');
  assert.equal(open(k, 'access', `${s.slice(0, -3)}abc`, { now }), null, 'edited');
  assert.equal(open(k, 'access', '', { now }), null);
  assert.equal(open(k, 'access', 'v1.', { now }), null);
  assert.ok(!s.includes('u2p_live_') && !Buffer.from(s.slice(3), 'base64url').toString('latin1').includes('u2p_live_'), 'the key is not readable in the token');
  assert.throws(() => deriveKey('short'), /at least 32/);
});

test('seal: two seals of the same data differ (fresh nonce every time)', () => {
  const k = deriveKey(SECRET);
  assert.notEqual(seal(k, 'access', { a: 1 }), seal(k, 'access', { a: 1 }));
});

/* ----------------------------------------------------- discovery + register */

test('discovery documents point at this server and say sign-in is required', async () => {
  const s = await start();
  try {
    const as = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer.replace(/\/$/, ''), s.base);
    assert.equal(as.authorization_endpoint, `${s.base}/authorize`);
    assert.equal(as.token_endpoint, `${s.base}/token`);
    assert.equal(as.registration_endpoint, `${s.base}/register`);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.ok(as.grant_types_supported.includes('refresh_token'));

    const pr = await (await fetch(`${s.base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(pr.resource, `${s.base}/mcp`);
    assert.equal(pr.authorization_servers[0].replace(/\/$/, ''), s.base);

    const noToken = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(noToken.status, 401);
    assert.match(noToken.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.equal(s.api.calls.length, 0, 'no call to URL2Pin without a token');
  } finally {
    await s.close();
  }
});

test('health, home, and unsupported methods', async () => {
  const s = await start();
  try {
    assert.equal((await (await fetch(`${s.base}/healthz`)).json()).ok, true);
    const home = await fetch(`${s.base}/`, { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal((await fetch(`${s.base}/mcp`)).status, 405);
    assert.equal((await fetch(`${s.base}/mcp`, { method: 'DELETE' })).status, 405);
    // fetch does not let a test set the Host header, so this one goes out by hand.
    const port = Number(new URL(s.base).port);
    const byHost = (path) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
    });
    assert.equal(await byHost('/.well-known/oauth-authorization-server'), 403, 'a request for another host name is refused');
    assert.equal(await byHost('/mcp'), 403);
    assert.equal(await byHost('/healthz'), 200, 'the health check answers whatever name it is called by');
  } finally {
    await s.close();
  }
});

test('register: a client id that only this server can read; bad redirect lists are refused', async () => {
  const s = await start();
  try {
    const ok = await register(s.base, { client_name: '<b>Claude</b>\n' });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.client_name, 'bClaude/b', 'markup characters are stripped from the name');
    assert.equal(ok.json.client_secret, undefined, 'public client: no secret');
    assert.ok(ok.json.client_id.startsWith('v1.'));

    assert.equal((await register(s.base, { redirect_uris: [] })).status, 400);
    assert.equal((await register(s.base, { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://a.example/${i}`) })).status, 400);

    const conf = await register(s.base, { token_endpoint_auth_method: 'client_secret_post' });
    assert.equal(conf.status, 201);
    assert.ok(conf.json.client_secret, 'a confidential client gets a secret');
  } finally {
    await s.close();
  }
});

test('redirect addresses: never something a browser would run instead of open', async () => {
  for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect', 'http://localhost:6274/oauth/callback', 'http://127.0.0.1:33418/cb', 'cursor://anysphere.cursor-mcp/oauth/callback', 'claude://callback']) {
    assert.equal(isAllowedRedirectUri(ok), true, ok);
  }
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)//', 'data:text/html,<script>alert(1)</script>', 'vbscript:x', 'file:///etc/passwd', 'blob:https://x/y', 'http://evil.example/cb', 'https://', 'not a url', '', 'https://ok.example/cb#frag', 'https://ok.example/' + 'a'.repeat(300)]) {
    assert.equal(isAllowedRedirectUri(bad), false, bad);
  }
  const s = await start();
  try {
    for (const bad of ['javascript:alert(document.cookie)', 'data:text/html,hi', 'http://evil.example/cb']) {
      assert.equal((await register(s.base, { redirect_uris: [bad] })).status, 400, bad);
      assert.equal((await register(s.base, { redirect_uris: [REDIRECT, bad] })).status, 400, 'one bad address refuses the whole registration');
    }
  } finally {
    await s.close();
  }
});

/* ----------------------------------------------------------- authorize */

test('authorize refuses an unknown client and an unregistered redirect without redirecting', async () => {
  const s = await start();
  try {
    const p = pkce();
    const base = { response_type: 'code', code_challenge: p.challenge, code_challenge_method: 'S256' };
    const unknown = await fetch(`${s.base}/authorize?${new URLSearchParams({ ...base, client_id: 'v1.nope', redirect_uri: REDIRECT })}`, { redirect: 'manual' });
    assert.equal(unknown.status, 400);
    const reg = await register(s.base);
    const evil = await fetch(`${s.base}/authorize?${new URLSearchParams({ ...base, client_id: reg.json.client_id, redirect_uri: 'https://evil.example/cb' })}`, { redirect: 'manual' });
    assert.equal(evil.status, 400);
    assert.equal(evil.headers.get('location'), null);
    // No PKCE challenge: the error goes back to the registered redirect, never a code.
    const noPkce = await fetch(`${s.base}/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.json.client_id, redirect_uri: REDIRECT })}`, { redirect: 'manual' });
    assert.equal(noPkce.status, 302);
    const back = new URL(noPkce.headers.get('location'));
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get('error'), 'invalid_request');
    assert.equal(back.searchParams.get('code'), null);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------- approval page API */

test('approval page: shows who is asking; allow gives a code with the state; deny gives access_denied', async () => {
  const s = await start();
  try {
    const c = await connect(s.base, { state: 'xyz' });
    const info = await fetch(`${s.base}/connect/request?request=${encodeURIComponent(c.request)}`, { headers: { Origin: 'https://url2pin.example' } });
    assert.equal(info.status, 200);
    assert.equal(info.headers.get('access-control-allow-origin'), 'https://url2pin.example');
    assert.deepEqual(await info.json(), { client_name: 'Test Assistant', redirect_host: 'assistant.example' });

    assert.equal(c.approveStatus, 200);
    const back = new URL(c.approve.redirect_to);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get('state'), 'xyz');
    assert.ok(c.code);
    assert.ok(!c.approve.redirect_to.includes('u2p_live_'), 'the API key is never in the address');

    const d = await fetch(`${s.base}/connect/deny`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: c.request }) });
    const dj = await d.json();
    const denied = new URL(dj.redirect_to);
    assert.equal(denied.searchParams.get('error'), 'access_denied');
    assert.equal(denied.searchParams.get('state'), 'xyz');
    assert.equal(denied.searchParams.get('code'), null);
  } finally {
    await s.close();
  }
});

test('approval page: another website cannot call it from a browser', async () => {
  const s = await start();
  try {
    const pre = await fetch(`${s.base}/connect/approve`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
    const ok = await fetch(`${s.base}/connect/approve`, { method: 'OPTIONS', headers: { Origin: 'https://url2pin.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://url2pin.example');
  } finally {
    await s.close();
  }
});

test('approve refuses a key URL2Pin does not accept, a malformed key, and a made-up or expired request', async () => {
  const s = await start();
  try {
    const revoked = `u2p_live_${'c'.repeat(48)}`;
    const bad = await connect(s.base, { apiKey: revoked });
    assert.equal(bad.approveStatus, 400);
    assert.equal(bad.approve.error, 'bad_key');
    assert.equal(bad.approve.redirect_to, undefined);

    const malformed = await connect(s.base, { apiKey: 'not-a-key' });
    assert.equal(malformed.approve.error, 'bad_key');
    assert.ok(!s.api.calls.some((c) => c.apiKey === 'not-a-key'), 'a malformed key is not even sent to URL2Pin');

    const made = await fetch(`${s.base}/connect/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: 'v1.AAAA', api_key: GOOD_KEY }) });
    assert.equal(made.status, 410);
    assert.equal((await fetch(`${s.base}/connect/request?request=v1.AAAA`)).status, 410);
    assert.equal((await fetch(`${s.base}/connect/request`)).status, 410);
  } finally {
    await s.close();
  }

  // Expiry, with a clock we control.
  let t = Date.parse('2026-12-07T12:00:00Z');
  const { provider, approve, describeRequest } = createProvider({ key: deriveKey(SECRET), consentUrl: CONSENT, checkApiKey: async () => true, now: () => t });
  const client = provider.clientsStore.registerClient({ client_name: 'X', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
  let location;
  await provider.authorize(client, { redirectUri: REDIRECT, codeChallenge: 'cc', state: 's' }, { redirect: (_c, l) => { location = l; } });
  const request = new URL(location).searchParams.get('request');
  assert.ok(describeRequest(request));
  t += (REQUEST_TTL_SECONDS + 1) * 1000;
  assert.equal(describeRequest(request), null);
  assert.equal((await approve(request, GOOD_KEY)).error, 'expired');
});

/* ------------------------------------------------------------- tokens */

test('token: a code works once, only with its PKCE verifier, client and redirect', async () => {
  const s = await start();
  try {
    const c = await connect(s.base);
    const wrongVerifier = await token(s.base, { grant_type: 'authorization_code', code: c.code, code_verifier: pkce().verifier, client_id: c.clientId, redirect_uri: REDIRECT });
    assert.equal(wrongVerifier.status, 400);
    assert.equal(wrongVerifier.json.error, 'invalid_grant');

    const other = await register(s.base, { client_name: 'Other' });
    const wrongClient = await token(s.base, { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: other.json.client_id, redirect_uri: REDIRECT });
    assert.equal(wrongClient.status, 400);

    const wrongRedirect = await token(s.base, { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId, redirect_uri: 'https://assistant.example/other' });
    assert.equal(wrongRedirect.status, 400);

    const good = await token(s.base, { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId, redirect_uri: REDIRECT });
    assert.equal(good.status, 200);
    assert.equal(good.json.token_type, 'bearer');
    assert.equal(good.json.expires_in, ACCESS_TTL_SECONDS);
    assert.ok(good.json.refresh_token);
    assert.ok(!JSON.stringify(good.json).includes('u2p_live_'));

    const again = await token(s.base, { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId, redirect_uri: REDIRECT });
    assert.equal(again.status, 400, 'a code cannot be used twice');

    const asRefresh = await token(s.base, { grant_type: 'refresh_token', refresh_token: good.json.access_token, client_id: c.clientId });
    assert.equal(asRefresh.status, 400, 'an access token is not a refresh token');
    const refreshed = await token(s.base, { grant_type: 'refresh_token', refresh_token: good.json.refresh_token, client_id: c.clientId });
    assert.equal(refreshed.status, 200);
    const stolen = await token(s.base, { grant_type: 'refresh_token', refresh_token: good.json.refresh_token, client_id: other.json.client_id });
    assert.equal(stolen.status, 400, 'a refresh token only works for the client it was given to');
  } finally {
    await s.close();
  }
});

test('token lifetimes: code 5 minutes, access 1 hour, refresh 180 days', async () => {
  let t = Date.parse('2026-12-07T12:00:00Z');
  const { provider, approve } = createProvider({ key: deriveKey(SECRET), consentUrl: CONSENT, checkApiKey: async () => true, now: () => t });
  const client = provider.clientsStore.registerClient({ client_name: 'X', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
  const newCode = async () => {
    let location;
    await provider.authorize(client, { redirectUri: REDIRECT, codeChallenge: 'cc' }, { redirect: (_c, l) => { location = l; } });
    const out = await approve(new URL(location).searchParams.get('request'), GOOD_KEY);
    return new URL(out.redirect_to).searchParams.get('code');
  };
  const late = await newCode();
  t += (CODE_TTL_SECONDS + 1) * 1000;
  await assert.rejects(() => provider.exchangeAuthorizationCode(client, late), /Invalid or expired/);

  const tokens = await provider.exchangeAuthorizationCode(client, await newCode());
  const info = await provider.verifyAccessToken(tokens.access_token);
  assert.equal(info.extra.apiKey, GOOD_KEY);
  assert.equal(info.expiresAt, Math.floor(t / 1000) + ACCESS_TTL_SECONDS);
  await assert.rejects(() => provider.verifyAccessToken(tokens.refresh_token), /Invalid or expired/, 'a refresh token is not an access token');
  t += (ACCESS_TTL_SECONDS + 1) * 1000;
  await assert.rejects(() => provider.verifyAccessToken(tokens.access_token), /Invalid or expired/);
  const again = await provider.exchangeRefreshToken(client, tokens.refresh_token);
  assert.equal((await provider.verifyAccessToken(again.access_token)).extra.apiKey, GOOD_KEY);
  t += (REFRESH_TTL_SECONDS + 1) * 1000;
  await assert.rejects(() => provider.exchangeRefreshToken(client, tokens.refresh_token), /Invalid or expired/);
});

/* ---------------------------------------------------------------- tools */

test('a signed-in client sees the tools and each person reaches only their own account', async () => {
  const s = await start();
  try {
    const a = await tokensFor(s.base, { apiKey: GOOD_KEY });
    const b = await tokensFor(s.base, { apiKey: OTHER_KEY });
    const ca = await mcpClient(s.base, a.tokens.access_token);
    const cb = await mcpClient(s.base, b.tokens.access_token);

    const tools = (await ca.listTools()).tools;
    assert.equal(tools.length, 8, 'the directory edition, see hosted-editions.test.js');
    for (const t of tools) {
      assert.ok(t.title, `${t.name} has a title`);
      assert.ok(t.annotations && (t.annotations.readOnlyHint === true || t.annotations.destructiveHint !== undefined), `${t.name} says whether it only reads or can change things`);
    }

    const ra = await ca.callTool({ name: 'pins_left', arguments: {} });
    const rb = await cb.callTool({ name: 'pins_left', arguments: {} });
    assert.match(ra.content[0].text, /Plan: creator/);
    assert.match(rb.content[0].text, /Plan: starter/);
    const boards = await ca.callTool({ name: 'list_boards', arguments: {} });
    assert.match(boards.content[0].text, /Kitchen/);
    assert.ok(!JSON.stringify([ra, rb, boards, tools]).includes('u2p_live_'), 'no tool ever returns the key');
    await ca.close();
    await cb.close();
  } finally {
    await s.close();
  }
});

test('a wrong, edited or refresh token is refused before anything reaches URL2Pin', async () => {
  const s = await start();
  try {
    const a = await tokensFor(s.base);
    const before = s.api.calls.length;
    const post = (tok) => fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal((await post('nonsense')).status, 401);
    assert.equal((await post(`${a.tokens.access_token.slice(0, -4)}AAAA`)).status, 401);
    assert.equal((await post(a.tokens.refresh_token)).status, 401);
    assert.equal((await post(GOOD_KEY)).status, 401, 'a raw API key is not a token here');
    // A token made with another secret (another deployment, or a guess).
    const forged = seal(deriveKey('another-secret-another-secret-another-123'), 'access', { c: 'x', k: GOOD_KEY }, { ttlSeconds: 3600 });
    assert.equal((await post(forged)).status, 401);
    assert.equal(s.api.calls.length, before);
  } finally {
    await s.close();
  }
});

test('deleting the key in My account ends the connection, and the tool says to connect again', async () => {
  const s = await start();
  try {
    const a = await tokensFor(s.base);
    const c = await mcpClient(s.base, a.tokens.access_token);
    assert.match((await c.callTool({ name: 'pins_left', arguments: {} })).content[0].text, /Plan: creator/);
    s.api.live.delete(GOOD_KEY);
    const r = await c.callTool({ name: 'pins_left', arguments: {} });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /no longer connected/);
    assert.ok(!/URL2PIN_API_KEY/.test(r.content[0].text), 'no advice about environment variables on the hosted server');
    await c.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------- the SDK client's own sign-in */

test("the SDK client's built-in sign-in works against this server (discovery, register, PKCE, token, refresh)", async () => {
  const s = await start();
  try {
    const store = { client: undefined, tokens: undefined, verifier: undefined, authUrl: undefined };
    const authProvider = {
      get redirectUrl() { return REDIRECT; },
      get clientMetadata() { return { client_name: 'SDK Client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }; },
      clientInformation: () => store.client,
      saveClientInformation: (c) => { store.client = c; },
      tokens: () => store.tokens,
      saveTokens: (t) => { store.tokens = t; },
      redirectToAuthorization: (u) => { store.authUrl = u; },
      saveCodeVerifier: (v) => { store.verifier = v; },
      codeVerifier: () => store.verifier,
    };
    const url = new URL(`${s.base}/mcp`);
    const first = new StreamableHTTPClientTransport(url, { authProvider });
    await assert.rejects(() => new Client({ name: 'sdk', version: '1' }).connect(first), UnauthorizedError);
    assert.ok(store.authUrl, 'the client was sent to sign in');
    assert.equal(store.authUrl.origin + store.authUrl.pathname, `${s.base}/authorize`);

    // The person's browser: follow to the approval page, press Allow.
    const a = await fetch(store.authUrl, { redirect: 'manual' });
    const request = new URL(a.headers.get('location')).searchParams.get('request');
    const ap = await (await fetch(`${s.base}/connect/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request, api_key: GOOD_KEY }) })).json();
    const code = new URL(ap.redirect_to).searchParams.get('code');

    await first.finishAuth(code);
    assert.ok(store.tokens?.access_token && store.tokens?.refresh_token);

    const client = new Client({ name: 'sdk', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider }));
    assert.match((await client.callTool({ name: 'pins_left', arguments: {} })).content[0].text, /Plan: creator/);
    await client.close();

    // An expired or damaged access token: the client refreshes by itself and carries on.
    const oldRefresh = store.tokens.refresh_token;
    store.tokens = { ...store.tokens, access_token: 'v1.expired' };
    const again = new Client({ name: 'sdk', version: '1' });
    await again.connect(new StreamableHTTPClientTransport(url, { authProvider }));
    assert.match((await again.callTool({ name: 'pins_left', arguments: {} })).content[0].text, /Plan: creator/);
    assert.notEqual(store.tokens.access_token, 'v1.expired');
    assert.ok(oldRefresh);
    await again.close();
  } finally {
    await s.close();
  }
});
