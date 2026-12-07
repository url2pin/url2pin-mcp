// The two editions of the hosted server (hosted/editions.js): /mcp is the one listed in directories
// and must never offer a tool that makes an image; /all/mcp has everything.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { createApp, ALL_TOOLS_PATH } from '../hosted/app.js';
import { deriveKey, seal } from '../hosted/seal.js';
import { toolsForEdition, IMAGE_TOOLS, DIRECTORY_DESCRIPTIONS, DIRECTORY_INSTRUCTIONS } from '../hosted/editions.js';
import { buildTools } from '../src/tools.js';

const SECRET = 'edition-secret-edition-secret-edition-1234';
const KEY = `u2p_live_${'e'.repeat(48)}`;
const REDIRECT = 'https://assistant.example/callback';

function fakeApi() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (init.headers?.['x-api-key'] !== KEY) return json(401, { code: 'invalid_api_key' });
    if (u.pathname === '/api/v1/account/usage') return json(200, { plan: 'creator', pins_used: 1, pins_limit: 250, pins_remaining: 249 });
    if (u.pathname === '/api/v1/pins/drafts') return json(200, { pins: [] });
    if (u.pathname === '/api/v1/pins/generate') return json(202, { job_id: 'job-1' });
    if (u.pathname.startsWith('/api/v1/pins/status/')) return json(200, { status: 'ready', pins: [{ imageUrl: 'https://img/1.png', title: 'T' }] });
    return json(404, {});
  };
  return { calls, fetchImpl };
}

async function start() {
  const api = fakeApi();
  const port = crypto.randomInt(20000, 60000);
  const app = createApp({ publicUrl: `http://127.0.0.1:${port}`, tokenSecret: SECRET, consentUrl: 'https://url2pin.example/connect', apiUrl: 'https://api.fake', allowedHosts: ['127.0.0.1'], rateLimits: false, fetchImpl: api.fetchImpl });
  const server = await new Promise((resolve) => { const s = app.listen(port, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${port}`;
  const access = seal(deriveKey(SECRET), 'access', { c: 'client', k: KEY }, { ttlSeconds: 600 });
  const connect = async (path) => {
    const c = new Client({ name: 'edition-test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}`), { requestInit: { headers: { Authorization: `Bearer ${access}` } } }));
    return c;
  };
  return { base, api, connect, close: () => new Promise((r) => server.close(r)) };
}

// Words that tell an assistant how to behave, which a directory description must not contain.
const BEHAVIOUR = /\b(confirm|ask the person|before calling|you must|you should|always call|never call|use it to|make sure to)\b/i;

test('the directory edition (/mcp) offers eight tools and none of them makes an image', async () => {
  const s = await start();
  try {
    const c = await s.connect('/mcp');
    const tools = (await c.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ['cancel_scheduled', 'create_board', 'list_boards', 'list_drafts', 'list_scheduled', 'pins_left', 'schedule_pins', 'suggest_boards']);
    for (const t of tools) {
      assert.ok(t.title, `${t.name} has a title`);
      assert.ok(t.annotations?.readOnlyHint === true || t.annotations?.destructiveHint !== undefined, `${t.name} says whether it only reads or can change things`);
      for (const gone of IMAGE_TOOLS) assert.ok(!t.description.includes(gone), `${t.name} does not mention ${gone}`);
      assert.ok(!/\bAI images?\b|generat(e|es|ing) (an? )?(image|pin)/i.test(t.description), `${t.name} does not describe making images`);
      assert.ok(!BEHAVIOUR.test(t.description), `${t.name} describes what it does, not how the assistant should behave: ${t.description.match(BEHAVIOUR)?.[0]}`);
    }
    assert.equal(tools.filter((t) => t.annotations.readOnlyHint !== true).length, 3, 'three tools change things: create a board, schedule, cancel');
    const instructions = c.getInstructions();
    for (const gone of IMAGE_TOOLS) assert.ok(!instructions.includes(gone));
    assert.equal(instructions, DIRECTORY_INSTRUCTIONS);
    assert.ok(!BEHAVIOUR.test(instructions));
    await c.close();
  } finally {
    await s.close();
  }
});

test('the directory edition refuses the pin-making tools even when asked for them by name', async () => {
  const s = await start();
  try {
    const c = await s.connect('/mcp');
    for (const name of IMAGE_TOOLS) {
      let refused = false;
      try {
        const r = await c.callTool({ name, arguments: name === 'generate_pins' ? { url: 'https://a.example/p' } : { job_id: 'job-1' } });
        refused = r.isError === true;
      } catch {
        refused = true;
      }
      assert.equal(refused, true, `${name} is not callable on /mcp`);
    }
    assert.ok(!s.api.calls.some((x) => x.includes('/pins/generate') || x.includes('/pins/status/')), 'nothing reached the pin-making API');
    await c.close();
  } finally {
    await s.close();
  }
});

test('with no drafts the directory edition points to the URL2Pin app, not to a tool it does not have', async () => {
  const s = await start();
  try {
    const dir = await s.connect('/mcp');
    const d = await dir.callTool({ name: 'list_drafts', arguments: {} });
    assert.match(d.content[0].text, /Make pins in URL2Pin at https:\/\/url2pin\.com\/urltopin/);
    assert.ok(!d.content[0].text.includes('generate_pins'));
    await dir.close();
    const all = await s.connect(ALL_TOOLS_PATH);
    const a = await all.callTool({ name: 'list_drafts', arguments: {} });
    assert.match(a.content[0].text, /generate_pins/);
    await all.close();
  } finally {
    await s.close();
  }
});

test('the full edition (/all/mcp) has all ten tools and can make pins', async () => {
  const s = await start();
  try {
    const c = await s.connect(ALL_TOOLS_PATH);
    const tools = (await c.listTools()).tools;
    assert.equal(tools.length, 10);
    assert.ok(IMAGE_TOOLS.every((n) => tools.some((t) => t.name === n)));
    const r = await c.callTool({ name: 'generate_pins', arguments: { url: 'https://a.example/p', count: 1 } });
    assert.equal(r.isError, false);
    assert.match(r.content[0].text, /1 pin ready/);
    assert.match(c.getInstructions(), /generate_pins/);
    await c.close();
  } finally {
    await s.close();
  }
});

test('each address has its own sign-in document naming exactly that address', async () => {
  const s = await start();
  try {
    const dir = await (await fetch(`${s.base}/.well-known/oauth-protected-resource/mcp`)).json();
    const all = await (await fetch(`${s.base}/.well-known/oauth-protected-resource${ALL_TOOLS_PATH}`)).json();
    assert.equal(dir.resource, `${s.base}/mcp`);
    assert.equal(all.resource, `${s.base}${ALL_TOOLS_PATH}`);
    assert.equal(all.authorization_servers[0].replace(/\/$/, ''), s.base);
    for (const path of ['/mcp', ALL_TOOLS_PATH]) {
      const r = await fetch(`${s.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
      assert.equal(r.status, 401);
      assert.ok(r.headers.get('www-authenticate').includes(`/.well-known/oauth-protected-resource${path}"`), `${path} points at its own document`);
      assert.equal((await fetch(`${s.base}${path}`)).status, 405);
    }
  } finally {
    await s.close();
  }
});

test("the SDK client's own sign-in works against the full edition's address too", async () => {
  const s = await start();
  try {
    const store = {};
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
    const url = new URL(`${s.base}${ALL_TOOLS_PATH}`);
    const first = new StreamableHTTPClientTransport(url, { authProvider });
    await assert.rejects(() => new Client({ name: 'sdk', version: '1' }).connect(first), UnauthorizedError);
    const a = await fetch(store.authUrl, { redirect: 'manual' });
    const request = new URL(a.headers.get('location')).searchParams.get('request');
    const ap = await (await fetch(`${s.base}/connect/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request, api_key: KEY }) })).json();
    await first.finishAuth(new URL(ap.redirect_to).searchParams.get('code'));
    const client = new Client({ name: 'sdk', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider }));
    assert.equal((await client.listTools()).tools.length, 10);
    await client.close();
  } finally {
    await s.close();
  }
});

test('toolsForEdition leaves the shared tools untouched and only swaps what it says it swaps', () => {
  const tools = buildTools({ get: async () => ({ ok: true, json: {} }), post: async () => ({ ok: true, json: {} }) });
  const before = JSON.stringify(tools.map((t) => [t.name, t.description]));
  const dir = toolsForEdition(tools, 'directory');
  assert.equal(JSON.stringify(tools.map((t) => [t.name, t.description])), before, 'the shared list is not changed in place');
  assert.equal(toolsForEdition(tools, 'all'), tools);
  for (const t of dir) {
    const original = tools.find((x) => x.name === t.name);
    assert.equal(t.description, DIRECTORY_DESCRIPTIONS[t.name] || original.description);
    assert.equal(t.inputSchema, original.inputSchema, 'inputs are identical in both editions');
    assert.equal(t.annotations, original.annotations);
  }
  for (const name of Object.keys(DIRECTORY_DESCRIPTIONS)) assert.ok(tools.some((t) => t.name === name), `${name} exists`);
});
