// The hosted URL2Pin MCP server: the tools of the npm package (src/tools.js), reachable over HTTPS with
// sign-in, for assistants that cannot run a local server (Claude and ChatGPT on the web and phone).
// Two editions at two addresses, see editions.js. server.js starts it; this file builds the app so
// tests can run it on any port.

import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createClient, DEFAULT_API_URL, VERSION } from '../src/client.js';
import { buildTools } from '../src/tools.js';
import { deriveKey } from './seal.js';
import { createProvider, SCOPE } from './provider.js';
import { toolsForEdition, DIRECTORY_INSTRUCTIONS } from './editions.js';

/** Where the edition with every tool lives (editions.js). */
export const ALL_TOOLS_PATH = '/all/mcp';

export const INSTRUCTIONS =
  'URL2Pin turns product and blog links into Pinterest pins and schedules them. ' +
  'Typical flow: generate_pins (about a minute per pin; call check_pins until the pins are ready), then schedule_pins. ' +
  'schedule_pins picks the best board for each pin by itself when no board_id is given (sure matches only), ' +
  'and creates one new board for pins that fit none (new_board_if_none: false turns that off). ' +
  'suggest_boards shows the picks without scheduling. Confirm the times with the person before schedule_pins.';

const RECONNECT =
  'URL2Pin is no longer connected (the connection was removed in URL2Pin, under My account, API keys). Disconnect URL2Pin in this app and connect it again.';

/**
 * The API client for one signed-in person. A rejected key here means the person deleted the
 * connection's key in My account, so the tools say "connect again" instead of the local server's
 * advice about an environment variable.
 */
export function hostedClient({ apiKey, apiUrl, fetchImpl }) {
  const inner = createClient({ apiKey, apiUrl, fetchImpl });
  const fix = (r) => (r.status === 401 ? { ok: false, status: 403, json: { error: RECONNECT, code: 'connection_removed' } } : r);
  return { get: async (p) => fix(await inner.get(p)), post: async (p, b) => fix(await inner.post(p, b)) };
}

function buildMcpServer(client, waitSeconds, edition) {
  const server = new McpServer({ name: 'url2pin', version: VERSION }, { instructions: edition === 'all' ? INSTRUCTIONS : DIRECTORY_INSTRUCTIONS });
  for (const t of toolsForEdition(buildTools(client, { waitSeconds }), edition)) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations },
      async (args) => {
        try {
          const { text, isError } = await t.handler(args || {});
          return { content: [{ type: 'text', text }], isError };
        } catch (e) {
          return { content: [{ type: 'text', text: `Something went wrong: ${e?.message || e}` }], isError: true };
        }
      }
    );
  }
  return server;
}

/**
 * @param {object} o
 * @param {string} o.publicUrl where this server is reached, e.g. https://mcp.url2pin.com
 * @param {string} o.tokenSecret MCP_TOKEN_SECRET (32+ characters)
 * @param {string} [o.consentUrl] the approval page on the URL2Pin site
 * @param {string} [o.apiUrl] the URL2Pin API
 * @param {string[]} [o.allowedOrigins] sites allowed to call /connect (the URL2Pin web app)
 * @param {string[]} [o.allowedHosts] Host headers this server answers to
 * @param {number} [o.waitSeconds] how long generate_pins waits before handing back a job to check
 * @param {boolean} [o.rateLimits] false in tests
 */
export function createApp({
  publicUrl,
  tokenSecret,
  consentUrl = 'https://url2pin.com/connect',
  apiUrl = DEFAULT_API_URL,
  allowedOrigins = ['https://url2pin.com', 'https://www.url2pin.com'],
  allowedHosts,
  // Shorter than the local server (50): over the internet a long silent request is the fragile part, so
  // generate_pins answers within about half a minute and the assistant calls check_pins for the rest.
  waitSeconds = 25,
  rateLimits = true,
  fetchImpl = globalThis.fetch,
  now,
}) {
  const base = new URL(publicUrl);
  const mcpUrl = new URL('/mcp', base);
  const key = deriveKey(tokenSecret);

  const checkApiKey = async (apiKey) => {
    const r = await createClient({ apiKey, apiUrl, fetchImpl }).get('/api/v1/account/usage');
    return r.ok === true;
  };
  const { provider, describeRequest, approve, deny } = createProvider({ key, consentUrl, checkApiKey, now });

  const app = express();
  // One proxy in front (Render), so rate limits count the real visitor and not the proxy.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // The host's health check calls the machine directly, not by its public name, so it is answered
  // before the Host check. It says nothing but 'up' and the version.
  app.get('/healthz', (_req, res) => res.json({ ok: true, version: VERSION }));
  // Everything else answers only to this server's own names; the body is not read for other hosts.
  app.use(hostHeaderValidation(allowedHosts || [base.hostname]));
  app.use(express.json());

  const limit = (max, windowMs) => (rateLimits ? rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false }) : (_req, _res, next) => next());

  app.get('/', (_req, res) => res.redirect(302, 'https://url2pin.com/help'));

  // Sign-in endpoints and their discovery documents (register, authorize, token).
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: base,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: 'URL2Pin',
      serviceDocumentationUrl: new URL('https://url2pin.com/help'),
      clientRegistrationOptions: { clientIdGeneration: false, ...(rateLimits ? {} : { rateLimit: false }) },
      ...(rateLimits ? {} : { authorizationOptions: { rateLimit: false }, tokenOptions: { rateLimit: false } }),
    })
  );

  // The second address needs its own "where do I sign in" document: a client checks that the document
  // names the exact address it is connecting to. (mcpAuthRouter above publishes the one for /mcp.)
  app.get(`/.well-known/oauth-protected-resource${ALL_TOOLS_PATH}`, cors(), (_req, res) => {
    res.json({
      resource: new URL(ALL_TOOLS_PATH, base).href,
      authorization_servers: [base.href],
      scopes_supported: [SCOPE],
      resource_name: 'URL2Pin (all tools)',
      resource_documentation: 'https://url2pin.com/help',
    });
  });

  // The approval page on url2pin.com talks to these three. Only that site may call them from a browser.
  const connectCors = cors({ origin: allowedOrigins, methods: ['GET', 'POST'], allowedHeaders: ['Content-Type'] });
  app.options('/connect/{*any}', connectCors);
  app.get('/connect/request', connectCors, limit(120, 15 * 60 * 1000), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const info = describeRequest(req.query.request);
    if (!info) return res.status(410).json({ error: 'expired', message: 'This request has expired. Start again from the app you are connecting.' });
    return res.json(info);
  });
  app.post('/connect/approve', connectCors, limit(30, 15 * 60 * 1000), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const out = await approve(req.body?.request, req.body?.api_key);
    return res.status(out.error ? (out.error === 'expired' ? 410 : 400) : 200).json(out);
  });
  app.post('/connect/deny', connectCors, limit(60, 15 * 60 * 1000), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const out = deny(req.body?.request);
    return res.status(out.error ? 410 : 200).json(out);
  });

  // The MCP endpoints themselves (see editions.js): /mcp is the directory edition, /all/mcp has every
  // tool. Stateless: every request brings its token, so any instance can answer. The same sign-in
  // serves both; what differs is only which tools are offered.
  const notAllowed = (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  const mount = (path, edition) => {
    const url = new URL(path, base);
    const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(url) });
    app.post(path, limit(600, 15 * 60 * 1000), bearer, async (req, res) => {
      const client = hostedClient({ apiKey: req.auth.extra.apiKey, apiUrl, fetchImpl });
      const server = buildMcpServer(client, waitSeconds, edition);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch {
        if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    });
    app.get(path, notAllowed);
    app.delete(path, notAllowed);
  };
  mount('/mcp', 'directory');
  mount(ALL_TOOLS_PATH, 'all');

  return app;
}
