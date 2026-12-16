/**
 * HTTP plumbing: the JSON error envelope, Range parsing, RFC 5987 filename
 * encoding, security headers, the CSRF content-type guard and a per-IP token
 * bucket.
 */
import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Config } from './config.ts';
import type { ApiErrorBody, ApiErrorCode } from './types.ts';

const STATUS_FOR_CODE: Record<ApiErrorCode, ContentfulStatusCode> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  invalid: 400,
  too_large: 413,
  quota_exceeded: 413,
  insufficient_storage: 507,
  storage_full: 507,
  rate_limited: 429,
  gone: 410,
  internal: 500,
};

export function statusForCode(code: ApiErrorCode): ContentfulStatusCode {
  return STATUS_FOR_CODE[code] ?? 500;
}

export class ApiError extends Error {
  code: ApiErrorCode;
  status: ContentfulStatusCode;
  constructor(code: ApiErrorCode, message: string, status?: ContentfulStatusCode) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status ?? statusForCode(code);
  }
}

export function errorBody(code: ApiErrorCode, message: string): ApiErrorBody {
  return { error: { code, message } };
}

export function jsonError(c: Context, code: ApiErrorCode, message: string): Response {
  return c.json(errorBody(code, message), statusForCode(code));
}

/** Hono `onError` handler: never leak an internal message or a stack. */
export function onError(err: Error, c: Context): Response {
  if (err instanceof ApiError) {
    return c.json(errorBody(err.code, err.message), err.status);
  }
  const anyErr = err as { status?: number; getResponse?: () => Response };
  if (typeof anyErr.getResponse === 'function' && typeof anyErr.status === 'number') {
    const code: ApiErrorCode = anyErr.status === 404 ? 'not_found'
      : anyErr.status === 401 ? 'unauthorized'
        : anyErr.status === 413 ? 'too_large'
          : 'invalid';
    return c.json(errorBody(code, err.message || 'request rejected'), anyErr.status as ContentfulStatusCode);
  }
  console.error('[omnistor] unhandled error', {
    path: new URL(c.req.url).pathname,
    message: err.message,
    stack: err.stack,
  });
  return c.json(errorBody('internal', 'internal error'), 500);
}

export function onNotFound(c: Context): Response {
  return c.json(errorBody('not_found', 'no such endpoint'), 404);
}

/* ---------- identifiers and names ---------- */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const ROOT_ID_RE = /^root-(shared|u[1-9][0-9]{0,15})$/;
/** 32 random bytes, base64url, unpadded. */
export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_FILENAME_RE = /[\u0000-\u001f\u007f"\\/]/g;
const NON_ASCII_PRINTABLE_RE = /[^\u0020-\u007e]/g;

/** Node ids are either a UUID we minted or one of the known root ids. */
export function isNodeId(raw: unknown): raw is string {
  return typeof raw === 'string' && (UUID_RE.test(raw) || ROOT_ID_RE.test(raw));
}

export function requireNodeId(raw: unknown, what = 'id'): string {
  if (!isNodeId(raw)) throw new ApiError('invalid', `${what} is not a valid node id`);
  return raw;
}

export function requireUuid(raw: unknown, what = 'id'): string {
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw new ApiError('invalid', `${what} is not a valid id`);
  return raw.toLowerCase();
}

export const MAX_NAME_LENGTH = 255;

/**
 * Names live in the database only; they never become filesystem paths. This
 * validation exists for UI sanity and header safety, not for traversal
 * defence — there is no path for a name to be injected into.
 */
export function validateName(raw: unknown): string {
  if (typeof raw !== 'string') throw new ApiError('invalid', 'name must be a string');
  const name = raw.normalize('NFC').trim();
  if (name.length === 0) throw new ApiError('invalid', 'name must not be empty');
  if (name.length > MAX_NAME_LENGTH) throw new ApiError('invalid', `name must be at most ${MAX_NAME_LENGTH} characters`);
  if (name === '.' || name === '..') throw new ApiError('invalid', 'name must not be "." or ".."');
  if (name.includes('/') || name.includes('\\')) throw new ApiError('invalid', 'name must not contain a path separator');
  if (CONTROL_CHARS_RE.test(name)) throw new ApiError('invalid', 'name must not contain control characters');
  return name;
}

/* ---------- Content-Disposition ---------- */

/** Replaces everything that could break out of a header or a quoted-string. */
export function sanitizeDownloadName(raw: string): string {
  const cleaned = raw.normalize('NFC').replace(UNSAFE_FILENAME_RE, '_').trim();
  return cleaned.length > 0 ? cleaned.slice(0, MAX_NAME_LENGTH) : 'download';
}

/** RFC 5987 / RFC 8187 `ext-value`. */
export function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*!]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Always `attachment`. The ASCII fallback is a quoted-string with every
 * dangerous byte already replaced and the UTF-8 form is percent-encoded, so a
 * name containing a double quote or a newline cannot inject a header.
 */
export function contentDisposition(rawName: string): string {
  const safe = sanitizeDownloadName(rawName);
  const ascii = safe.replace(NON_ASCII_PRINTABLE_RE, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/* ---------- Range ---------- */

export interface ByteRange {
  start: number;
  end: number;
  length: number;
}

export type RangeResult =
  | { kind: 'none' }
  | { kind: 'ok'; range: ByteRange }
  | { kind: 'unsatisfiable' };

/**
 * Single-range `bytes=` parsing. A multi-range request is answered with the
 * whole entity, which RFC 9110 explicitly permits.
 */
export function parseRange(header: string | undefined | null, size: number): RangeResult {
  if (header === undefined || header === null || header.trim() === '') return { kind: 'none' };
  const m = /^bytes=(.*)$/i.exec(header.trim());
  if (m === null) return { kind: 'none' };
  const specs = (m[1] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (specs.length !== 1) return { kind: 'none' };
  const parts = /^(\d*)-(\d*)$/.exec(specs[0] as string);
  if (parts === null) return { kind: 'none' };
  const rawStart = parts[1] ?? '';
  const rawEnd = parts[2] ?? '';
  if (rawStart === '' && rawEnd === '') return { kind: 'none' };

  let start: number;
  let end: number;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return { kind: 'unsatisfiable' };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isSafeInteger(start) || start < 0) return { kind: 'unsatisfiable' };
    if (rawEnd === '') {
      end = size - 1;
    } else {
      end = Number(rawEnd);
      if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' };
      if (end > size - 1) end = size - 1;
    }
  }
  if (size === 0 || start > size - 1) return { kind: 'unsatisfiable' };
  return { kind: 'ok', range: { start, end, length: end - start + 1 } };
}

/* ---------- headers ---------- */

export const SPA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'self'",
].join('; ');

export const DOWNLOAD_CSP = "default-src 'none'; sandbox";

/** Applied to every response, including errors and the public share routes. */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('X-Frame-Options', 'DENY');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    h.set('X-Permitted-Cross-Domain-Policies', 'none');
    if (!h.has('Content-Security-Policy')) h.set('Content-Security-Policy', SPA_CSP);
    if (!h.has('Cache-Control')) h.set('Cache-Control', 'private, no-store');
  };
}

/** Headers shared by every byte-serving response, authenticated or public. */
export function downloadHeaders(name: string): Record<string, string> {
  return {
    // The stored mime is never echoed: a user-uploaded text/html would then
    // execute with same-origin access to the app and everyone's session.
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': contentDisposition(name),
    'Content-Security-Policy': DOWNLOAD_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  };
}

/* ---------- CSRF ---------- */

const FORBIDDEN_BODY_TYPES = ['multipart/form-data', 'application/x-www-form-urlencoded'];
const ALLOWED_BODY_TYPES = ['application/json', 'application/octet-stream'];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF, without a token.
 *
 * Every ingress presents an ambient credential: Access sets `CF_Authorization`
 * at the edge and converts it into the JWT header, and the LAN path carries its
 * own session cookie. So a cross-site request would arrive already
 * authenticated, and each mutating request has to prove it originated from an
 * origin we serve. Three independent checks do that, and none of them depends
 * on which ingress the request came through:
 *
 *  1. An allowlisted `Content-Type` on `POST`. An empty one used to pass, which
 *     let a cross-origin `fetch(url, {method:'POST', mode:'no-cors'})` through
 *     as a simple request — no preflight to answer, no `Content-Type` to
 *     reject — and reach bodyless endpoints such as
 *     `POST /api/uploads/:id/complete`. `PUT`/`PATCH`/`DELETE` may still omit
 *     the header: they can never be simple cross-origin requests, so a forged
 *     one always faces a preflight we never answer.
 *  2. A present `Origin` must be one of ours. An allowlist, not a comparison
 *     with `Host`, because which `Host` reaches the app is a property of the
 *     proxy in front of it rather than of the request.
 *  3. With neither `Origin` nor `Sec-Fetch-Site` we fail closed. Browsers have
 *     sent `Origin` on every non-GET fetch/XHR for years, so the only callers
 *     refused are non-browsers — which hold no ambient credential to abuse.
 */
export function bodyTypeGuard(cfg: Config): MiddlewareHandler {
  return async (c, next) => {
    const unsafe = !SAFE_METHODS.has(c.req.method);

    if (unsafe) {
      const ct = ((c.req.header('content-type') ?? '').toLowerCase().split(';')[0] ?? '').trim();
      if (FORBIDDEN_BODY_TYPES.includes(ct)) {
        return c.json(errorBody('invalid', `content-type ${ct} is not accepted`), 415);
      }
      if (ct === '' && c.req.method === 'POST') {
        return c.json(errorBody('invalid', 'POST requires an explicit content-type'), 415);
      }
      if (ct !== '' && !ALLOWED_BODY_TYPES.includes(ct)) {
        return c.json(errorBody('invalid', `content-type ${ct} is not accepted`), 415);
      }
    }

    // Deliberately every method, safe ones included: a cross-site GET of a
    // download URL leaks a file just as effectively as a cross-site POST.
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      return c.json(errorBody('forbidden', 'cross-site requests are not accepted'), 403);
    }

    if (unsafe) {
      const origin = c.req.header('origin');
      const originTrusted = origin !== undefined && cfg.trustedOrigins.has(origin);
      if (origin !== undefined && !originTrusted) {
        return c.json(errorBody('forbidden', 'cross-site requests are not accepted'), 403);
      }
      // Safe methods keep tolerating both headers being absent, because a
      // plain `curl` GET is a legitimate way to fetch a download URL. A
      // mutating call has no such excuse.
      if (site === undefined && !originTrusted) {
        return c.json(errorBody('forbidden', 'a same-origin Origin or Sec-Fetch-Site header is required'), 403);
      }
    }

    await next();
  };
}

/* ---------- rate limiting ---------- */

/**
 * The peer address, for rate-limit keying only.
 *
 * This is the one place that must trust the ingress, because only the proxy
 * holding the socket knows who the peer is. Both of ours sanitize first: the
 * Cloudflare edge overwrites `CF-Connecting-IP` unconditionally, and the LAN
 * proxy overwrites `X-Forwarded-For` with the socket peer and strips
 * `CF-Connecting-IP`. `X-Real-IP` is no longer consulted at all — nothing in
 * the stack sets it, so trusting it only ever meant trusting the caller; it
 * was harmless purely because `CF-Connecting-IP` always won ahead of it.
 */
export function clientIp(c: Context): string {
  const cf = (c.req.header('cf-connecting-ip') ?? '').trim();
  if (cf !== '') return cf;
  const forwarded = ((c.req.header('x-forwarded-for') ?? '').split(',')[0] ?? '').trim();
  return forwarded !== '' ? forwarded : 'unknown';
}

export interface RateLimitOptions {
  /** Bucket capacity (burst size). */
  capacity: number;
  /** Tokens added per second. */
  refillPerSecond: number;
  /** Hard cap on tracked keys; the table is swept when exceeded. */
  maxKeys?: number;
  now?: () => number;
}

interface Bucket {
  tokens: number;
  updated: number;
}

export interface RateLimiter {
  middleware: MiddlewareHandler;
  /** Remaining tokens, or null when the request must be rejected. */
  take(key: string, cost?: number): number | null;
  reset(): void;
}

export function createRateLimiter(opts: RateLimitOptions): RateLimiter {
  const { capacity, refillPerSecond } = opts;
  const maxKeys = opts.maxKeys ?? 20_000;
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, Bucket>();

  function sweep(t: number): void {
    const fullAfter = (capacity / refillPerSecond) * 1000;
    for (const [k, b] of buckets) {
      if (t - b.updated > fullAfter) buckets.delete(k);
    }
    if (buckets.size > maxKeys) buckets.clear();
  }

  function take(key: string, cost = 1): number | null {
    const t = now();
    if (buckets.size > maxKeys) sweep(t);
    let b = buckets.get(key);
    if (b === undefined) {
      b = { tokens: capacity, updated: t };
      buckets.set(key, b);
    } else {
      const elapsed = Math.max(0, t - b.updated) / 1000;
      b.tokens = Math.min(capacity, b.tokens + elapsed * refillPerSecond);
      b.updated = t;
    }
    if (b.tokens < cost) return null;
    b.tokens -= cost;
    return b.tokens;
  }

  const middleware: MiddlewareHandler = async (c, next) => {
    const left = take(clientIp(c));
    if (left === null) {
      c.header('Retry-After', String(Math.max(1, Math.ceil(1 / refillPerSecond))));
      return c.json(errorBody('rate_limited', 'too many requests'), 429);
    }
    await next();
  };

  return { middleware, take, reset: () => buckets.clear() };
}

/* ---------- misc ---------- */

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i] ?? 'B'}`;
}

/** Parses a JSON body, rejecting anything that is not a plain object. */
export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    throw new ApiError('invalid', 'body must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError('invalid', 'body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function optionalInt(value: unknown, what: string, min: number, max: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new ApiError('invalid', `${what} must be an integer`);
  if (value < min || value > max) throw new ApiError('invalid', `${what} must be between ${min} and ${max}`);
  return value;
}

/* ---------- structured logging ---------- */

/**
 * Replaces the share token in a path with a placeholder. Logs record what
 * happened and to which node — never a bearer value such as a share token or
 * a JWT, which would make the log itself a credential store.
 */
export function redactPath(pathname: string): string {
  return pathname
    .replace(/\/(api\/shares|s)\/[A-Za-z0-9_-]{8,}/g, '/$1/:token')
    // The LAN handoff token rides in a query parameter. Callers pass a bare
    // pathname today, so this is belt and braces against a future one that
    // passes path + search and quietly turns the log into a credential store.
    .replace(/([?&]t=)[A-Za-z0-9_-]+/g, '$1:token')
    .slice(0, 300);
}

export interface ActionLogOptions {
  /** Reads the acting email from the context once auth has run. */
  actorEmail?: (c: Context) => string | undefined;
  log?: (line: Record<string, unknown>) => void;
}

/** Logs mutating requests (and failures) as one structured line each. */
export function actionLog(opts: ActionLogOptions = {}): MiddlewareHandler {
  const emit = opts.log ?? ((line) => console.log(`[omnistor] ${JSON.stringify(line)}`));
  return async (c, next) => {
    const started = Date.now();
    await next();
    const mutating = !SAFE_METHODS.has(c.req.method);
    if (!mutating && c.res.status < 400) return;
    emit({
      at: new Date(started).toISOString(),
      method: c.req.method,
      path: redactPath(new URL(c.req.url).pathname),
      status: c.res.status,
      ms: Date.now() - started,
      email: opts.actorEmail?.(c) ?? null,
      node: c.req.param('id') ?? null,
      ip: clientIp(c),
    });
  };
}
