import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createClientSecret, loadCredentials, requestToken } from '../tools/apple-ads/lib/auth.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const ids = { clientId: 'client-invented', teamId: 'team-invented', keyId: 'key-invented' };
const now = new Date('2030-03-10T12:00:00Z');

function home({ mode = 0o600, key = privateKey.export({ type: 'sec1', format: 'pem' }), data = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-auth-'));
  fs.writeFileSync(path.join(dir, 'key.pem'), key);
  fs.chmodSync(path.join(dir, 'key.pem'), mode);
  fs.writeFileSync(path.join(dir, 'credentials.json'), typeof data === 'string' ? data : JSON.stringify({ ...ids, privateKeyPath: 'key.pem', ...data }));
  return { APPLE_ADS_HOME: dir };
}

test('ads auth: the client secret is an ES256 JWT that the public key verifies', () => {
  const [header, claims, signature] = createClientSecret({ ...ids, privateKey }, now).split('.');
  const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString());
  assert.deepEqual(decode(header), { alg: 'ES256', kid: 'key-invented' });
  const iat = now.getTime() / 1000;
  assert.deepEqual(decode(claims), { iss: 'team-invented', sub: 'client-invented', aud: 'https://appleid.apple.com', iat, exp: iat + 300 });
  const key = { key: publicKey, dsaEncoding: 'ieee-p1363' };
  assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), key, Buffer.from(signature, 'base64url')));
});

test('ads auth: credentials load, with the key path relative to the folder', () => {
  const credentials = loadCredentials(home({ data: { adAccountId: 700001 } }));
  assert.equal(credentials.clientId, 'client-invented');
  assert.equal(credentials.adAccountId, '700001');
  assert.equal(credentials.privateKey.type, 'private');
});

test('ads auth: allowWriteRoles is off by default and accepts only true or false', () => {
  assert.equal(loadCredentials(home()).allowWriteRoles, false);
  for (const value of [true, false]) assert.equal(loadCredentials(home({ data: { allowWriteRoles: value } })).allowWriteRoles, value);
  for (const value of ['hush', 'true', 1, 0, null, ['hush'], { hush: true }]) {
    assert.throws(
      () => loadCredentials(home({ data: { allowWriteRoles: value } })),
      (error) => /credentials\.json: "allowWriteRoles" must be true or false, without quotes\.$/.test(error.message) && !error.message.includes('hush'),
    );
  }
});

test('ads auth: a key that others can read is refused', { skip: process.platform === 'win32' }, () => {
  assert.throws(() => loadCredentials(home({ mode: 0o640 })), /open to other users.*chmod 600/);
  assert.throws(() => loadCredentials(home({ mode: 0o604 })), /open to other users/);
  assert.ok(loadCredentials(home({ mode: 0o400 })));
});

test('ads auth: setup errors say what to fix and quote no content', () => {
  assert.throws(() => loadCredentials({ APPLE_ADS_HOME: '/nonexistent' }), /credentials\.json not found.*Setup/);
  assert.throws(() => loadCredentials(home({ data: { keyId: undefined } })), /"keyId" is missing/);
  assert.throws(() => loadCredentials(home({ data: { privateKeyPath: 'other.pem' } })), /other\.pem not found/);
  const check = (options, message) =>
    assert.throws(
      () => loadCredentials(home(options)),
      (error) => message.test(error.message) && !error.message.includes('hush'),
    );
  check({ data: 'hush {' }, /cannot be read as JSON/);
  check({ key: 'hush' }, /not a readable private key/);
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'sec1', format: 'pem' });
  check({ key: p384 }, /not a prime256v1/);
});

test('ads auth: the token request is a form post, and a refusal hides the secret', async () => {
  const credentials = { ...ids, privateKey };
  let sent;
  const ok = async (url, options) => {
    sent = { url, options };
    return Response.json({ access_token: 'token-invented', expires_in: 3600 });
  };
  const result = await requestToken({ credentials, fetch: ok, now: () => now });
  assert.deepEqual(result, { token: 'token-invented', expiresAt: now.getTime() + 3_600_000 });
  assert.equal(sent.url, 'https://appleid.apple.com/auth/oauth2/token');
  assert.equal(sent.options.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(sent.options.redirect, 'error', 'the token request must not follow redirects');
  const form = new URLSearchParams(sent.options.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('scope'), 'searchadsorg');
  assert.equal(form.get('client_id'), 'client-invented');

  const refuse = async (_, options) => Response.json({ error: 'invalid_client', echo: options.body }, { status: 400 });
  await assert.rejects(requestToken({ credentials, fetch: refuse, now: () => now }), (error) => {
    assert.match(error.message, /HTTP 400 \(invalid_client\)/);
    assert.doesNotMatch(error.message, /eyJ|client_secret/);
    return true;
  });
});
