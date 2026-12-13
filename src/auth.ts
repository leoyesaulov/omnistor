/**
 * Identity. Cloudflare Access authenticates; it does not authorize. This
 * module re-derives the identity from the signed assertion itself and then
 * applies our own allowlist as an independent second gate.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { MiddlewareHandler } from 'hono';
import { accessConfigured, normalizeEmail, type Config } from './config.ts';
import { ensureUser, type Db, type UserRow } from './db.ts';
import type { FreeSpace } from './blobs.ts';
import { ApiError } from './http.ts';
import { identifyFromCookie } from './lan.ts';

export const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';
export const DEV_EMAIL_HEADER = 'x-dev-email';

export interface Identity {
  email: string;
  displayName: string;
}

export interface Actor {
  id: number;
  email: string;
  displayName: string;
  isAdmin: boolean;
}

/** Either a resolver (the live JWKS) or a single key, for unit tests. */
export type VerificationKey = JWTVerifyGetKey | CryptoKey | Uint8Array;

export interface AccessVerifyOptions {
  key: VerificationKey;
  /** `https://<team>.cloudflareaccess.com` — pins the Cloudflare team. */
  issuer: string;
  /** The exact Access application AUD tag — pins *this* app. */
  audience: string;
  /** Empty or null means no allowlist is configured (dev only). */
  allowedEmails?: Set<string> | null;
  clockToleranceSeconds?: number;
}

function extractEmail(payload: Record<string, unknown>): string | null {
  const raw = payload['email'] ?? payload['identity_nonce_email'] ?? null;
  if (typeof raw !== 'string') return null;
  const email = normalizeEmail(raw);
  if (email.length === 0 || !email.includes('@')) return null;
  return email;
}

function displayNameFor(payload: Record<string, unknown>, email: string): string {
  const name = payload['name'] ?? payload['given_name'] ?? null;
  if (typeof name === 'string' && name.trim() !== '') return name.trim().slice(0, 120);
  return email.split('@')[0] ?? email;
}

/**
 * Verifies a Cloudflare Access assertion.
 *
 * `algorithms: ['RS256']` is pinned so the token cannot choose — that is what
 * blocks `alg: none` and RSA-to-HMAC confusion. `issuer` and `audience` are
 * both required: `iss` pins the team, `aud` stops a token minted for a
 * different, less protected app in the same team from being replayed here.
 */
export async function verifyAccessToken(token: string | undefined | null, opts: AccessVerifyOptions): Promise<Identity> {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new ApiError('unauthorized', 'missing Cloudflare Access assertion');
  }
  let payload: Record<string, unknown>;
  try {
    const result = await jwtVerify(token.trim(), opts.key as JWTVerifyGetKey, {
      algorithms: ['RS256'],
      issuer: opts.issuer,
      audience: opts.audience,
      requiredClaims: ['exp', 'iat'],
      clockTolerance: opts.clockToleranceSeconds ?? 5,
    });
    payload = result.payload as unknown as Record<string, unknown>;
  } catch (err) {
    throw new ApiError('unauthorized', `access assertion rejected: ${(err as Error).message}`);
  }

  const email = extractEmail(payload);
  if (email === null) throw new ApiError('unauthorized', 'access assertion has no usable email claim');

  const allow = opts.allowedEmails;
  if (allow != null && allow.size > 0 && !allow.has(email)) {
    // Independent of the Access policy on purpose: widening the dashboard
    // policy by accident must not widen access to this app.
    throw new ApiError('forbidden', 'this account is not on the server allowlist');
  }

  return { email, displayName: displayNameFor(payload, email) };
}

export interface Authenticator {
  /** Resolves the caller's identity from request headers alone. */
  identify(headers: Headers): Promise<Identity>;
  mode: 'access' | 'access+lan' | 'lan' | 'dev-bypass';
}

export function createAuthenticator(cfg: Config, db: Db): Authenticator {
  if (cfg.devBypassEmail !== null) {
    if (cfg.isProduction) {
      // Defence in depth: config.ts already refuses this combination.
      throw new Error('refusing to build a dev-bypass authenticator with NODE_ENV=production');
    }
    const fallback = cfg.devBypassEmail;
    const allow = cfg.allowedEmails;
    console.warn(`[omnistor] DEV BYPASS ACTIVE — requests are authenticated as ${fallback} (NODE_ENV=${cfg.nodeEnv})`);
    return {
      mode: 'dev-bypass',
      identify: async (headers) => {
        const raw = headers.get(DEV_EMAIL_HEADER);
        const email = normalizeEmail(raw !== null && raw.trim() !== '' ? raw : fallback);
        if (email.length === 0 || !email.includes('@')) throw new ApiError('unauthorized', 'dev bypass: invalid email');
        if (allow.size > 0 && !allow.has(email)) throw new ApiError('forbidden', 'this account is not on the server allowlist');
        return { email, displayName: email.split('@')[0] ?? email };
      },
    };
  }

  if (!accessConfigured(cfg)) {
    if (cfg.lanBaseUrl === null) {
      throw new Error('Cloudflare Access is not configured and no dev bypass is set; refusing to serve unauthenticated');
    }
    // LAN sessions without Access is a coherent thing to run locally, but as a
    // deployment it is a dead end: enrollment is bootstrapped from an
    // Access-authenticated request, so there would be no way to admit a first
    // device. Refuse it as the misconfiguration it is.
    if (cfg.isProduction) {
      throw new Error('LAN_BASE_URL is set but Cloudflare Access is not configured; there would be no way to enrol a first device');
    }
    return {
      mode: 'lan',
      identify: async (headers) => {
        const viaCookie = identifyFromCookie(db, cfg, headers, Date.now());
        if (viaCookie === null) throw new ApiError('unauthorized', 'no valid LAN session');
        return viaCookie;
      },
    };
  }

  const jwks = createRemoteJWKSet(new URL(cfg.jwksUrl as string));
  const opts: AccessVerifyOptions = {
    key: jwks,
    issuer: cfg.accessIssuer as string,
    audience: cfg.accessAud as string,
    allowedEmails: cfg.allowedEmails,
  };

  const lanEnabled = cfg.lanBaseUrl !== null;

  return {
    mode: lanEnabled ? 'access+lan' : 'access',
    /**
     * Access first, then a LAN session.
     *
     * Cloudflare's own `CF_Authorization` cookie is still ignored — it is
     * attached by the browser on any navigation, whereas the header is
     * injected by Access itself, and that distinction is what makes the header
     * trustworthy. A LAN session cookie is different in kind: we minted it, we
     * store only its hash, and we verify it against our own table, so it is a
     * bearer token we can actually check rather than one we must take on
     * trust. Accepting it widens *where* a known user may connect from, never
     * *who* may connect.
     *
     * Neither branch consults the ingress. There is no header that could
     * honestly answer "did this arrive over the LAN?", because cloudflared
     * forwards whatever the client sent.
     */
    identify: async (headers) => {
      const assertion = headers.get(ACCESS_JWT_HEADER);
      const viaCookie = (): Identity | null => (lanEnabled ? identifyFromCookie(db, cfg, headers, Date.now()) : null);

      if (assertion !== null && assertion.trim() !== '') {
        try {
          return await verifyAccessToken(assertion, opts);
        } catch (err) {
          const session = viaCookie();
          if (session !== null) return session;
          throw err;
        }
      }

      const session = viaCookie();
      if (session !== null) return session;
      // Fall through to the canonical Access failure, so a caller cannot tell
      // which of the two credentials we were hoping for.
      return await verifyAccessToken(assertion, opts);
    },
  };
}

export function resolveActor(db: Db, cfg: Config, identity: Identity): Actor {
  const isAdmin = cfg.adminEmails.has(identity.email);
  const user: UserRow = ensureUser(db, identity.email, identity.displayName, isAdmin);
  return {
    id: Number(user.id),
    email: user.email,
    displayName: user.display_name,
    isAdmin: Number(user.is_admin) === 1,
  };
}

export interface AuthEnv {
  Variables: { actor: Actor };
}

/** Hono middleware: every `/api/*` route runs behind this. */
export function requireAuth(cfg: Config, db: Db, auth: Authenticator): MiddlewareHandler {
  return async (c, next) => {
    const identity = await auth.identify(c.req.raw.headers);
    c.set('actor', resolveActor(db, cfg, identity));
    await next();
  };
}

/** Everything a route handler needs that is not request-scoped. */
export interface AppCtx {
  cfg: Config;
  db: Db;
  auth: Authenticator;
  /**
   * Free-space probe for the data volume. Optional and read per call, so a
   * test can swap it on a running server; absent means the real `statfs`.
   */
  freeSpace?: (cfg: Config) => FreeSpace;
}
