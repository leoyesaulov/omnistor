/**
 * The JWT rejection matrix, plus the configuration controls that must never
 * silently degrade into "allow everyone".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { DatabaseSync } from 'node:sqlite';
import { createAuthenticator, verifyAccessToken, type AccessVerifyOptions } from '../src/auth.ts';
import type { Db } from '../src/db.ts';
import { ConfigError, loadConfig, normalizeEmail } from '../src/config.ts';
import { ApiError } from '../src/http.ts';

const ISSUER = 'https://team.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const EMAIL = 'alice@example.com';

const keys = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256', { extractable: true });

function opts(extra: Partial<AccessVerifyOptions> = {}): AccessVerifyOptions {
  return {
    key: keys.publicKey,
    issuer: ISSUER,
    audience: AUD,
    allowedEmails: new Set([EMAIL]),
    ...extra,
  };
}

async function sign(claims: Record<string, unknown>, o: {
  alg?: string;
  key?: typeof keys.privateKey;
  iss?: string | null;
  aud?: string | null;
  exp?: string | number;
  iat?: number;
} = {}): Promise<string> {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: o.alg ?? 'RS256' });
  if (o.iss !== null) jwt.setIssuer(o.iss ?? ISSUER);
  if (o.aud !== null) jwt.setAudience(o.aud ?? AUD);
  jwt.setIssuedAt(o.iat ?? Math.floor(Date.now() / 1000));
  jwt.setExpirationTime(o.exp ?? '10m');
  return jwt.sign(o.key ?? keys.privateKey);
}

async function rejects(token: string | undefined | null, o: AccessVerifyOptions = opts()): Promise<ApiError> {
  try {
    await verifyAccessToken(token, o);
  } catch (err) {
    assert.ok(err instanceof ApiError, `expected ApiError, got ${String(err)}`);
    return err;
  }
  throw new assert.AssertionError({ message: 'expected verifyAccessToken to reject, but it resolved' });
}

test('accepts a well-formed assertion and normalizes the email', async () => {
  const token = await sign({ email: ' ALICE@Example.COM ', name: 'Alice' });
  const identity = await verifyAccessToken(token, opts());
  assert.equal(identity.email, EMAIL);
  assert.equal(identity.displayName, 'Alice');
});

test('rejects a token minted for a different Access application (wrong aud)', async () => {
  const token = await sign({ email: EMAIL }, { aud: 'b'.repeat(64) });
  const err = await rejects(token);
  assert.equal(err.code, 'unauthorized');
});

test('rejects a token from a different Cloudflare team (wrong iss)', async () => {
  const token = await sign({ email: EMAIL }, { iss: 'https://evil.cloudflareaccess.com' });
  assert.equal((await rejects(token)).code, 'unauthorized');
});

test('rejects a token with no issuer or audience at all', async () => {
  assert.equal((await rejects(await sign({ email: EMAIL }, { iss: null }))).code, 'unauthorized');
  assert.equal((await rejects(await sign({ email: EMAIL }, { aud: null }))).code, 'unauthorized');
});

test('rejects alg: none', async () => {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    email: EMAIL,
    iss: ISSUER,
    aud: AUD,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 600,
  })).toString('base64url');
  assert.equal((await rejects(`${header}.${payload}.`)).code, 'unauthorized');
});

test('rejects an HMAC-signed token (RSA-to-HMAC confusion)', async () => {
  const jwk = await exportJWK(keys.publicKey);
  const secret = new TextEncoder().encode(JSON.stringify(jwk));
  const token = await new SignJWT({ email: EMAIL })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(secret);
  assert.equal((await rejects(token)).code, 'unauthorized');
});

test('rejects a signature from an unknown key', async () => {
  const token = await sign({ email: EMAIL }, { key: other.privateKey });
  assert.equal((await rejects(token)).code, 'unauthorized');
});

test('rejects an expired token', async () => {
  const past = Math.floor(Date.now() / 1000) - 7200;
  const token = await sign({ email: EMAIL }, { iat: past, exp: past + 60 });
  assert.equal((await rejects(token)).code, 'unauthorized');
});

test('rejects a token that is not yet valid', async () => {
  const future = Math.floor(Date.now() / 1000) + 7200;
  const token = await new SignJWT({ email: EMAIL })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(ISSUER)
    .setAudience(AUD)
    .setIssuedAt(future)
    .setNotBefore(future)
    .setExpirationTime(future + 600)
    .sign(keys.privateKey);
  assert.equal((await rejects(token)).code, 'unauthorized');
});

test('rejects a token with no exp claim', async () => {
  const token = await new SignJWT({ email: EMAIL })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(ISSUER)
    .setAudience(AUD)
    .setIssuedAt()
    .sign(keys.privateKey);
  assert.equal((await rejects(token)).code, 'unauthorized');
});

test('rejects a token with a missing or unusable email claim', async () => {
  assert.equal((await rejects(await sign({}))).code, 'unauthorized');
  assert.equal((await rejects(await sign({ email: '' }))).code, 'unauthorized');
  assert.equal((await rejects(await sign({ email: 'not-an-email' }))).code, 'unauthorized');
  assert.equal((await rejects(await sign({ email: 42 }))).code, 'unauthorized');
});

test('rejects a valid token whose email is not on the server allowlist', async () => {
  const token = await sign({ email: 'stranger@example.com' });
  const err = await rejects(token);
  assert.equal(err.code, 'forbidden');
});

test('rejects a missing assertion', async () => {
  assert.equal((await rejects(undefined)).code, 'unauthorized');
  assert.equal((await rejects('')).code, 'unauthorized');
  assert.equal((await rejects('   ')).code, 'unauthorized');
  assert.equal((await rejects('garbage')).code, 'unauthorized');
});

test('the allowlist compares NFC-normalized lowercase addresses', async () => {
  const composed = 'alic\u00e9@example.com';     // e-acute as a single code point
  const decomposed = 'alice\u0301@example.com';  // e + combining acute accent
  assert.notEqual(composed, decomposed);
  assert.equal(normalizeEmail(decomposed.toUpperCase()), composed);

  const token = await sign({ email: decomposed.toUpperCase() });
  const identity = await verifyAccessToken(token, opts({ allowedEmails: new Set([composed]) }));
  assert.equal(identity.email, composed);
});

/* ---------- configuration controls ---------- */

test('DEV_BYPASS_EMAIL is fatal when NODE_ENV=production', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', DEV_BYPASS_EMAIL: EMAIL, DATA_DIR: '/tmp/none' }),
    (err: unknown) => err instanceof ConfigError && /DEV_BYPASS_EMAIL/.test((err as Error).message),
  );
});

test('production without Access configuration is fatal, never allow-everyone', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', ALLOWED_EMAILS: EMAIL, DATA_DIR: '/tmp/none' }),
    (err: unknown) => err instanceof ConfigError
      && /CF_ACCESS_TEAM_DOMAIN is required/.test((err as Error).message)
      && /CF_ACCESS_AUD is required/.test((err as Error).message),
  );
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', ALLOWED_EMAILS: EMAIL, CF_ACCESS_TEAM_DOMAIN: 'team', DATA_DIR: '/tmp/none' }),
    (err: unknown) => err instanceof ConfigError && /CF_ACCESS_AUD/.test((err as Error).message),
  );
});

test('production requires a non-empty ALLOWED_EMAILS allowlist', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'production',
      CF_ACCESS_TEAM_DOMAIN: 'team',
      CF_ACCESS_AUD: AUD,
      DATA_DIR: '/tmp/none',
    }),
    (err: unknown) => err instanceof ConfigError && /ALLOWED_EMAILS/.test((err as Error).message),
  );
});

test('a complete production configuration pins issuer, audience and JWKS url', () => {
  const cfg = loadConfig({
    NODE_ENV: 'production',
    CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com/',
    CF_ACCESS_AUD: AUD,
    ALLOWED_EMAILS: `${EMAIL}, BOB@Example.com `,
    ADMIN_EMAILS: EMAIL,
    PUBLIC_BASE_URL: 'https://cloud.omniserv.me/',
    DATA_DIR: '/tmp/none',
  });
  assert.equal(cfg.accessIssuer, ISSUER);
  assert.equal(cfg.jwksUrl, 'https://team.cloudflareaccess.com/cdn-cgi/access/certs');
  assert.equal(cfg.accessAud, AUD);
  assert.deepEqual([...cfg.allowedEmails].sort(), [EMAIL, 'bob@example.com']);
  assert.equal(cfg.publicBaseUrl, 'https://cloud.omniserv.me');
  assert.equal(cfg.devBypassEmail, null);
});

test('a bare team name is expanded to the cloudflareaccess.com host', () => {
  const cfg = loadConfig({ CF_ACCESS_TEAM_DOMAIN: 'myteam', CF_ACCESS_AUD: AUD, DATA_DIR: '/tmp/none' });
  assert.equal(cfg.accessIssuer, 'https://myteam.cloudflareaccess.com');
});

test('nonsense sizes and ports are rejected rather than defaulted', () => {
  assert.throws(() => loadConfig({ PORT: 'eighty', DATA_DIR: '/tmp/none' }), ConfigError);
  assert.throws(() => loadConfig({ MAX_FILE_SIZE: 'lots', DATA_DIR: '/tmp/none' }), ConfigError);
  assert.throws(() => loadConfig({ CHUNK_SIZE: '512MiB', DATA_DIR: '/tmp/none' }), ConfigError);
  assert.throws(() => loadConfig({ PER_USER_QUOTA_BYTES: '-5', DATA_DIR: '/tmp/none' }), ConfigError);
});

test('blank PER_USER_QUOTA_BYTES means unlimited', () => {
  assert.equal(loadConfig({ PER_USER_QUOTA_BYTES: '', DATA_DIR: '/tmp/none' }).perUserQuotaBytes, null);
  assert.equal(loadConfig({ PER_USER_QUOTA_BYTES: '2GiB', DATA_DIR: '/tmp/none' }).perUserQuotaBytes, 2 * 1024 ** 3);
});

test('STORAGE_QUOTA_BYTES: blank is unlimited, sizes parse, nonsense is fatal', () => {
  assert.equal(loadConfig({ DATA_DIR: '/tmp/none' }).storageQuotaBytes, null);
  assert.equal(loadConfig({ STORAGE_QUOTA_BYTES: '  ', DATA_DIR: '/tmp/none' }).storageQuotaBytes, null);
  assert.equal(loadConfig({ STORAGE_QUOTA_BYTES: '2GiB', DATA_DIR: '/tmp/none' }).storageQuotaBytes, 2 * 1024 ** 3);
  assert.equal(loadConfig({ STORAGE_QUOTA_BYTES: '123456', DATA_DIR: '/tmp/none' }).storageQuotaBytes, 123456);
  for (const bad of ['lots', '-5', '0', '1.5 parsecs']) {
    assert.throws(
      () => loadConfig({ STORAGE_QUOTA_BYTES: bad, DATA_DIR: '/tmp/none' }),
      (err: unknown) => err instanceof ConfigError && err.problems.some((p) => p.startsWith('STORAGE_QUOTA_BYTES must be a positive byte count')),
      `STORAGE_QUOTA_BYTES=${bad} must be rejected`,
    );
  }
});

/* ---------- which credentials the authenticator will accept ---------- */

const LAN_ORIGIN = 'https://lan.example.test';
const ACCESS_ENV = {
  CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
  CF_ACCESS_AUD: AUD,
};

/** `identify` is never called in these, so a scratch DB is enough. */
function scratchDb(): Db {
  return new DatabaseSync(':memory:');
}

test('a LAN ingress alongside Access reports both credentials', () => {
  const cfg = loadConfig({ ...ACCESS_ENV, LAN_BASE_URL: LAN_ORIGIN, ALLOWED_EMAILS: EMAIL });
  assert.equal(createAuthenticator(cfg, scratchDb()).mode, 'access+lan');
});

test('Access alone is still plain access mode', () => {
  const cfg = loadConfig({ ...ACCESS_ENV, ALLOWED_EMAILS: EMAIL });
  assert.equal(createAuthenticator(cfg, scratchDb()).mode, 'access');
});

test('a LAN ingress alone is enough to serve, but only outside production', () => {
  const cfg = loadConfig({ LAN_BASE_URL: LAN_ORIGIN, ALLOWED_EMAILS: EMAIL });
  assert.equal(createAuthenticator(cfg, scratchDb()).mode, 'lan');
});

test('neither Access nor a LAN ingress nor a bypass refuses to serve', () => {
  const cfg = loadConfig({ ALLOWED_EMAILS: EMAIL });
  assert.throws(
    () => createAuthenticator(cfg, scratchDb()),
    /refusing to serve unauthenticated/,
  );
});

test('a production deployment with only a LAN ingress is refused', () => {
  // Enrollment is bootstrapped from an Access-authenticated request, so this
  // configuration could never admit a first device.
  const cfg = {
    ...loadConfig({ LAN_BASE_URL: LAN_ORIGIN, ALLOWED_EMAILS: EMAIL }),
    isProduction: true,
  };
  assert.throws(
    () => createAuthenticator(cfg, scratchDb()),
    /no way to enrol a first device/,
  );
});

test('LAN_BASE_URL must be https or startup fails', () => {
  // A __Host- cookie cannot be set over plain HTTP, so the session would
  // silently never stick.
  assert.throws(
    () => loadConfig({ ...ACCESS_ENV, LAN_BASE_URL: 'http://lan.example.test', ALLOWED_EMAILS: EMAIL }),
    (err: unknown) => err instanceof ConfigError && err.problems.some((p) => /LAN_BASE_URL must be https/.test(p)),
  );
});

test('both served origins are trusted, and nothing else is', () => {
  const cfg = loadConfig({
    ...ACCESS_ENV,
    PUBLIC_BASE_URL: 'https://cloud.example.test',
    LAN_BASE_URL: LAN_ORIGIN,
    ALLOWED_EMAILS: EMAIL,
  });
  assert.deepEqual(cfg.trustedOrigins, new Set(['https://cloud.example.test', LAN_ORIGIN]));
});
