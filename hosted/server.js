#!/usr/bin/env node
// Starts the hosted URL2Pin MCP server. Settings come from the environment:
//
//   MCP_TOKEN_SECRET   required, 32+ random characters. Changing it signs every connection out.
//   PUBLIC_URL         where this server is reached. Default https://mcp.url2pin.com
//   PORT               default 8787 (Render sets this itself)
//   CONSENT_URL        the approval page. Default https://url2pin.com/connect
//   URL2PIN_API_URL    the URL2Pin API. Default: the live one
//   ALLOWED_ORIGINS    comma-separated sites that may call /connect. Default: url2pin.com
//   URL2PIN_WAIT_SECONDS how long generate_pins waits before handing back a job to check. Default 25
//   ALLOWED_HOSTS      comma-separated extra Host names to answer to. On Render the service's own
//                      onrender.com name (RENDER_EXTERNAL_HOSTNAME) is added by itself.

import { createApp } from './app.js';
import { MIN_SECRET_LENGTH } from './seal.js';

const env = process.env;
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

const tokenSecret = String(env.MCP_TOKEN_SECRET || '');
if (tokenSecret.length < MIN_SECRET_LENGTH) {
  console.error(`url2pin-mcp hosted: MCP_TOKEN_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters. Not starting.`);
  process.exit(1);
}

const publicUrl = env.PUBLIC_URL || 'https://mcp.url2pin.com';
const app = createApp({
  publicUrl,
  tokenSecret,
  consentUrl: env.CONSENT_URL || undefined,
  apiUrl: env.URL2PIN_API_URL || undefined,
  waitSeconds: Number(env.URL2PIN_WAIT_SECONDS) > 0 ? Number(env.URL2PIN_WAIT_SECONDS) : undefined,
  allowedOrigins: list(env.ALLOWED_ORIGINS).length ? list(env.ALLOWED_ORIGINS) : undefined,
  allowedHosts: [...new Set([new URL(publicUrl).hostname, ...list(env.RENDER_EXTERNAL_HOSTNAME), ...list(env.ALLOWED_HOSTS)])],
});

const port = Number(env.PORT) || 8787;
app.listen(port, '0.0.0.0', () => console.log(`url2pin-mcp hosted: listening on ${port} for ${publicUrl}`));
