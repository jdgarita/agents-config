// Credentials, the signed client secret (JWT) and the access token.
// Nothing here is ever printed or saved: errors name files and fields only.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AUDIENCE = 'https://appleid.apple.com';
export const TOKEN_URL = 'https://appleid.apple.com/auth/oauth2/token';
const JWT_LIFETIME_SECONDS = 300;

const userHome = (env) => env.HOME || os.homedir();

export const adsHome = (env) => path.resolve(env.APPLE_ADS_HOME || path.join(userHome(env), '.apple-ads'));

export function loadCredentials(env) {
  const home = adsHome(env);
  const file = path.join(home, 'credentials.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${file} not found. Follow "Setup" in the tool's README.md.`);
    // The parser's own message quotes the file, so it is not repeated here.
    throw new Error(`${file} cannot be read as JSON.`);
  }
  for (const key of ['clientId', 'teamId', 'keyId', 'privateKeyPath']) {
    if (typeof data?.[key] !== 'string' || data[key].trim() === '') throw new Error(`${file}: "${key}" is missing.`);
  }
  const { allowWriteRoles = false } = data;
  if (typeof allowWriteRoles !== 'boolean') throw new Error(`${file}: "allowWriteRoles" must be true or false, without quotes.`);
  const adAccountId = data.adAccountId === undefined || data.adAccountId === null ? null : String(data.adAccountId);
  const keyFile = path.resolve(home, data.privateKeyPath.replace(/^~(?=\/)/, userHome(env)));
  return { clientId: data.clientId, teamId: data.teamId, keyId: data.keyId, adAccountId, allowWriteRoles, privateKey: loadPrivateKey(keyFile) };
}

function loadPrivateKey(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new Error(`Private key ${file} not found. Check "privateKeyPath" in credentials.json.`);
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error(`Private key ${file} is open to other users of this machine. Run: chmod 600 "${file}"`);
  }
  let key;
  try {
    key = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not a readable private key in PEM format.`);
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error(`${file} is not a prime256v1 (P-256) key. Follow "Setup" in the tool's README.md.`);
  }
  return key;
}

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function createClientSecret({ clientId, teamId, keyId, privateKey }, now) {
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: 'ES256', kid: keyId };
  const claims = { iss: teamId, sub: clientId, aud: AUDIENCE, iat, exp: iat + JWT_LIFETIME_SECONDS };
  const data = `${encode(header)}.${encode(claims)}`;
  const signature = crypto.sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${data}.${signature.toString('base64url')}`;
}

// Returns { token, expiresAt (ms) }.
export async function requestToken({ credentials, fetch, now }) {
  const started = now();
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: credentials.clientId,
        client_secret: createClientSecret(credentials, started),
        scope: 'searchadsorg',
      }).toString(),
      redirect: 'error',
    });
  } catch {
    throw new Error('Could not reach appleid.apple.com to request a token.');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    // Only OAuth's short error code is repeated, never the rest of the answer.
    const code = /^[a-z_]{1,40}$/.test(body?.error ?? '') ? ` (${body.error})` : '';
    throw new Error(
      `Apple refused the credentials: HTTP ${response.status}${code}. Check clientId, teamId and keyId in credentials.json, that the public key uploaded to Apple Ads belongs to this private key, and this machine's clock.`,
    );
  }
  if (typeof body?.access_token !== 'string') throw new Error('Apple answered the token request without a token.');
  return { token: body.access_token, expiresAt: started.getTime() + (Number(body.expires_in) || 3600) * 1000 };
}
