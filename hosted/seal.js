// Sealed values for the hosted server: everything it hands out (client ids, pending sign-in
// requests, authorization codes, access and refresh tokens) is an encrypted, authenticated blob that
// only this server can open. Nothing is stored, so there is no database to leak and no table to keep
// in step with the main app.
//
// AES-256-GCM with a key derived from MCP_TOKEN_SECRET. Each blob carries its type and, when it has
// one, its expiry; opening checks both, so a refresh token can never be used as an access token and an
// authorization code can never be used as either.

import crypto from 'node:crypto';

const VERSION = 'v1';
export const MIN_SECRET_LENGTH = 32;

export function deriveKey(secret) {
  const s = String(secret || '');
  if (s.length < MIN_SECRET_LENGTH) throw new Error(`MCP_TOKEN_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  // The label ties the key to this use, so the same secret reused elsewhere would not open these blobs.
  return crypto.createHmac('sha256', s).update('url2pin-mcp-hosted/seal/v1').digest();
}

/**
 * @param {Buffer} key from deriveKey
 * @param {string} type one short word, e.g. 'client', 'request', 'code', 'access', 'refresh'
 * @param {object} data JSON-serialisable
 * @param {{ ttlSeconds?: number, now?: number }} [opts] no ttl = never expires
 */
export function seal(key, type, data, { ttlSeconds, now = Date.now() } = {}) {
  const body = { t: type, d: data };
  if (ttlSeconds > 0) body.e = Math.floor(now / 1000) + Math.floor(ttlSeconds);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(body), 'utf8'), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url')}`;
}

/**
 * Returns the data, or null for anything that is not a live blob of exactly this type: wrong key,
 * edited, truncated, another type, or expired. Never throws.
 */
export function open(key, type, sealed, { now = Date.now() } = {}) {
  try {
    const s = String(sealed || '');
    if (!s.startsWith(`${VERSION}.`) || s.length > 8192) return null;
    const raw = Buffer.from(s.slice(VERSION.length + 1), 'base64url');
    if (raw.length < 12 + 16 + 2) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const body = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    if (!body || body.t !== type) return null;
    if (body.e !== undefined && !(Number(body.e) > Math.floor(now / 1000))) return null;
    return body.d ?? null;
  } catch {
    return null;
  }
}

/** Seconds since epoch at which a sealed blob expires, or undefined. For AuthInfo.expiresAt. */
export function expiryOf(key, type, sealed) {
  try {
    const raw = Buffer.from(String(sealed).slice(VERSION.length + 1), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const body = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    return body?.t === type && body.e !== undefined ? Number(body.e) : undefined;
  } catch {
    return undefined;
  }
}

export const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
