/**
 * LAN sessions: the second credential.
 *
 * The app is reachable two ways — through Cloudflare Access over the tunnel,
 * and directly over the LAN. Access cannot vouch for the second path, so a
 * device enrols itself *from* the first: while authenticated at the public
 * origin a user mints a short-lived, single-use handoff token and is redirected
 * to the LAN origin, which exchanges it for a session cookie.
 *
 * The important property is that nothing here trusts the network. A session is
 * a bearer token we verify against our own table, so the app never has to ask
 * "which ingress did this arrive from" — a question no header can answer
 * honestly, since cloudflared forwards whatever the client sent.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Config } from './config.ts';
import { all, get, run, type Db } from './db.ts';
import type { Identity } from './auth.ts';

/**
 * The `__Host-` prefix makes `Secure`, `Path=/` and the absence of `Domain`
 * invariants the browser enforces, rather than properties of our own
 * correctness. It also pins the cookie to this exact host, so a LAN session
 * can never be sent to the public origin and replayed past Access.
 */
export const SESSION_COOKIE = '__Host-omnistor_sess';

/** A handoff is used within seconds of being minted or not at all. */
export const ENROLLMENT_TTL_MS = 120_000;

/**
 * Browser-side lifetime is deliberately long and dumb; the authoritative
 * expiry lives in the row, so revocation is a `DELETE` and does not depend on
 * the client honouring anything.
 */
const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 3600;

/**
 * How stale `last_seen_at` may get before we write it again. Without this the
 * sliding expiry would mean a DB write per request, and the upload path issues
 * hundreds of chunk PUTs per second on a fast link.
 */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** 32 bytes = 256 bits. Lookup is by an indexed hash, so there is no timing signal. */
export function newLanToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Only the hash is ever stored, so a database read does not yield credentials. */
export function hashToken(token: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(token, 'utf8').digest());
}

/** Tokens are base64url of 32 bytes; anything else is rejected before a query. */
export const LAN_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Minimal `Cookie:` parser — no dependency, and we only ever want one name. */
export function parseCookie(header: string | null | undefined, name: string): string | null {
  if (typeof header !== 'string' || header === '') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value === '' ? null : value;
  }
  return null;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
}

/** Clears the cookie with the same attributes the browser matched it on. */
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

/**
 * A coarse device label for the revocation list. Deliberately lossy: enough to
 * recognise your own phone, not enough to be a fingerprint worth storing.
 */
export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? '').slice(0, 400);
  const os = /Android/i.test(ua) ? 'Android'
    : /iPhone|iPad|iOS/i.test(ua) ? 'iOS'
      : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
        : /Windows/i.test(ua) ? 'Windows'
          : /Linux/i.test(ua) ? 'Linux'
            : 'unknown device';
  const browser = /Edg\//i.test(ua) ? 'Edge'
    : /OPR\//i.test(ua) ? 'Opera'
      : /Chrome\//i.test(ua) ? 'Chrome'
        : /Firefox\//i.test(ua) ? 'Firefox'
          : /Safari\//i.test(ua) ? 'Safari'
            : null;
  return browser === null ? os : `${browser} on ${os}`;
}

/* ---------- enrollment (minted at the public origin) ---------- */

export function mintEnrollment(db: Db, userId: number, now: number): string {
  const token = newLanToken();
  run(
    db,
    `INSERT INTO lan_enrollments (token_hash, user_id, created_at, expires_at, claimed_at)
     VALUES (?, ?, ?, ?, NULL)`,
    [hashToken(token), userId, now, now + ENROLLMENT_TTL_MS],
  );
  return token;
}

/**
 * Burns the handoff token and returns whose it was.
 *
 * Single-use is enforced by the `WHERE claimed_at IS NULL` on the update
 * itself, which SQLite applies atomically — two concurrent claims of the same
 * token cannot both see `changes === 1`. Same shape as `consumeDownload` in
 * `routes/public.ts`.
 */
export function claimEnrollment(db: Db, token: string, now: number): number | null {
  if (!LAN_TOKEN_RE.test(token)) return null;
  const hash = hashToken(token);
  const res = run(
    db,
    `UPDATE lan_enrollments SET claimed_at = ?
     WHERE token_hash = ? AND claimed_at IS NULL AND expires_at > ?`,
    [now, hash, now],
  );
  if (res.changes !== 1) return null;
  const row = get<{ user_id: number }>(db, 'SELECT user_id FROM lan_enrollments WHERE token_hash = ?', [hash]);
  return row === undefined ? null : Number(row.user_id);
}

/* ---------- sessions (held at the LAN origin) ---------- */

export interface LanSession {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export function createSession(
  db: Db,
  cfg: Config,
  userId: number,
  label: string,
  now: number,
): { id: string; token: string } {
  const id = randomUUID();
  const token = newLanToken();
  run(
    db,
    `INSERT INTO lan_sessions (id, token_hash, user_id, label, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, hashToken(token), userId, label.slice(0, 120), now, now, now + cfg.lanSessionTtlDays * 24 * 3600 * 1000],
  );
  return { id, token };
}

/**
 * Resolves a session cookie to an identity, or `null` if there is no usable
 * session. Returning `null` rather than throwing lets the caller fall back to
 * the Access path and report a single, uninformative failure.
 *
 * The allowlist is re-checked here on every request, not just at enrollment.
 * `verifyAccessToken` does the same, and for the same reason: `ALLOWED_EMAILS`
 * is the revocation lever that works without touching the Cloudflare
 * dashboard, so a long-lived session row must never outlive it.
 */
export function identifyFromCookie(db: Db, cfg: Config, headers: Headers, now: number): Identity | null {
  if (cfg.lanBaseUrl === null) return null;
  const token = parseCookie(headers.get('cookie'), SESSION_COOKIE);
  if (token === null || !LAN_TOKEN_RE.test(token)) return null;

  const row = get<{ id: string; email: string; display_name: string; last_seen_at: number }>(
    db,
    `SELECT s.id AS id, u.email AS email, u.display_name AS display_name, s.last_seen_at AS last_seen_at
       FROM lan_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`,
    [hashToken(token), now],
  );
  if (row === undefined) return null;

  if (cfg.allowedEmails.size > 0 && !cfg.allowedEmails.has(row.email)) return null;

  // Slide the expiry, but only when it has actually drifted — see
  // TOUCH_INTERVAL_MS.
  if (now - Number(row.last_seen_at) > TOUCH_INTERVAL_MS) {
    run(
      db,
      'UPDATE lan_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?',
      [now, now + cfg.lanSessionTtlDays * 24 * 3600 * 1000, row.id],
    );
  }

  return { email: row.email, displayName: row.display_name };
}

export function listSessions(db: Db, userId: number, now: number): LanSession[] {
  const rows = all<{ id: string; label: string; created_at: number; last_seen_at: number; expires_at: number }>(
    db,
    `SELECT id, label, created_at, last_seen_at, expires_at FROM lan_sessions
      WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC`,
    [userId, now],
  );
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    createdAt: Number(r.created_at),
    lastSeenAt: Number(r.last_seen_at),
    expiresAt: Number(r.expires_at),
  }));
}

/** Scoped to the owner, so one user can never revoke another's device. */
export function revokeSession(db: Db, userId: number, id: string): boolean {
  return run(db, 'DELETE FROM lan_sessions WHERE id = ? AND user_id = ?', [id, userId]).changes === 1;
}

/** Called from the hourly sweeper; expired rows are dead weight, not state. */
export function sweepLanExpired(db: Db, now: number): number {
  const sessions = run(db, 'DELETE FROM lan_sessions WHERE expires_at <= ?', [now]).changes;
  const enrollments = run(db, 'DELETE FROM lan_enrollments WHERE expires_at <= ?', [now]).changes;
  return sessions + enrollments;
}

/**
 * The id of the session that authenticated this request, if any. Used only to
 * mark "this device" in the revocation list, so a user does not have to guess
 * which row is the one they are looking at.
 */
export function currentSessionId(db: Db, headers: Headers): string | null {
  const token = parseCookie(headers.get('cookie'), SESSION_COOKIE);
  if (token === null || !LAN_TOKEN_RE.test(token)) return null;
  const row = get<{ id: string }>(db, 'SELECT id FROM lan_sessions WHERE token_hash = ?', [hashToken(token)]);
  return row === undefined ? null : row.id;
}
