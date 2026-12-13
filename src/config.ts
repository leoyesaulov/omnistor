/**
 * Environment parsing. Fails fast and loudly: a misconfigured file host is a
 * security incident waiting to happen, so every ambiguity is an error rather
 * than a default that silently weakens a control.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Config {
  nodeEnv: string;
  isProduction: boolean;

  port: number;
  host: string;

  dataDir: string;
  blobsDir: string;
  tmpDir: string;
  dbPath: string;
  sentinelPath: string;
  webDir: string;

  /** Bare Access team hostname, e.g. `myteam.cloudflareaccess.com`. */
  teamDomain: string | null;
  accessIssuer: string | null;
  accessAud: string | null;
  jwksUrl: string | null;

  /** Independent second gate. Empty set means "no allowlist configured". */
  allowedEmails: Set<string>;
  adminEmails: Set<string>;

  publicBaseUrl: string;
  /**
   * Origin of the direct-LAN ingress, or `null` when there is no LAN path and
   * cloudflared is the only way in.
   */
  lanBaseUrl: string | null;
  /**
   * Origins accepted as the `Origin` of a mutating request. Derived from the
   * base URLs above rather than configured separately, so the CSRF allowlist
   * cannot drift from the origins actually served.
   */
  trustedOrigins: Set<string>;
  /** Sliding lifetime of a LAN session, in days. */
  lanSessionTtlDays: number;

  maxFileSize: number;
  perUserQuotaBytes: number | null;
  /** Cap on the logical bytes stored across every user, or `null` for none. */
  storageQuotaBytes: number | null;
  minFreeBytes: number;
  chunkSize: number;
  maxInflightUploads: number;

  devBypassEmail: string | null;
  requireVolumeSentinel: boolean;
}

export type Env = Record<string, string | undefined>;

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

/** Lowercase + NFC so an address is a stable primary key everywhere. */
export function normalizeEmail(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase();
}

function parseEmailList(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const email = normalizeEmail(part);
    if (email.length > 0) out.add(email);
  }
  return out;
}

const SIZE_RE = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?$/;

/** Accepts plain byte counts and human suffixes (`50GiB`, `512m`, `1024`). */
export function parseSize(raw: string): number | null {
  const m = SIZE_RE.exec(raw.trim().toLowerCase());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return null;
  const unit = m[2] ?? 'b';
  const mult = unit.startsWith('t') ? 1024 * GiB
    : unit.startsWith('g') ? GiB
      : unit.startsWith('m') ? MiB
        : unit.startsWith('k') ? KiB
          : 1;
  const bytes = Math.floor(n * mult);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function isTruthy(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** `example.cloudflareaccess.com` from anything the operator might paste. */
function normalizeTeamDomain(raw: string): string {
  let d = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  const slash = d.indexOf('/');
  if (slash !== -1) d = d.slice(0, slash);
  if (d.length > 0 && !d.includes('.')) d = `${d}.cloudflareaccess.com`;
  return d;
}

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];

  const nodeEnv = (env.NODE_ENV ?? 'development').trim();
  const isProduction = nodeEnv === 'production';

  const devBypassRaw = (env.DEV_BYPASS_EMAIL ?? '').trim();
  const devBypassEmail = devBypassRaw.length > 0 ? normalizeEmail(devBypassRaw) : null;

  // Non-negotiable: the dev bypass can never exist in a production process.
  if (devBypassEmail !== null && isProduction) {
    throw new ConfigError([
      'DEV_BYPASS_EMAIL is set while NODE_ENV=production. The authentication ' +
      'bypass must never be reachable in a deployed container. Unset DEV_BYPASS_EMAIL.',
    ]);
  }

  let port = 8787;
  if (env.PORT !== undefined && env.PORT.trim() !== '') {
    const p = Number(env.PORT);
    if (!Number.isInteger(p) || p < 0 || p > 65535) problems.push(`PORT must be an integer 0-65535, got ${JSON.stringify(env.PORT)}`);
    else port = p;
  }

  const dataDir = path.resolve((env.DATA_DIR ?? '/data').trim() || '/data');

  const teamRaw = (env.CF_ACCESS_TEAM_DOMAIN ?? '').trim();
  const teamDomain = teamRaw.length > 0 ? normalizeTeamDomain(teamRaw) : null;
  if (teamRaw.length > 0 && (teamDomain === null || teamDomain.length === 0 || /[^a-z0-9.\-]/.test(teamDomain))) {
    problems.push(`CF_ACCESS_TEAM_DOMAIN is not a plausible hostname: ${JSON.stringify(teamRaw)}`);
  }

  const audRaw = (env.CF_ACCESS_AUD ?? '').trim();
  const accessAud = audRaw.length > 0 ? audRaw : null;
  if (accessAud !== null && !/^[A-Za-z0-9_.\-]{16,200}$/.test(accessAud)) {
    problems.push('CF_ACCESS_AUD does not look like an Access AUD tag (expected a long hex/alphanumeric string)');
  }

  // In production, a missing Access config must be fatal. Treating it as
  // "no verification configured" would mean allow-everyone on a public host.
  if (isProduction && devBypassEmail === null) {
    if (teamDomain === null) problems.push('CF_ACCESS_TEAM_DOMAIN is required when NODE_ENV=production (refusing to run with JWT verification disabled)');
    if (accessAud === null) problems.push('CF_ACCESS_AUD is required when NODE_ENV=production (refusing to run with JWT verification disabled)');
  }
  if ((teamDomain === null) !== (accessAud === null) && !(teamDomain === null && accessAud === null)) {
    problems.push('CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set together');
  }

  const allowedEmails = parseEmailList(env.ALLOWED_EMAILS);
  const adminEmails = parseEmailList(env.ADMIN_EMAILS);
  if (isProduction && allowedEmails.size === 0) {
    problems.push('ALLOWED_EMAILS must list at least one address when NODE_ENV=production');
  }
  // Make `DEV_BYPASS_EMAIL` usable without also editing the allowlist.
  if (devBypassEmail !== null && allowedEmails.size > 0) allowedEmails.add(devBypassEmail);

  /** Absolute http(s), normalized to origin + path with no trailing slash. */
  function normalizeBaseUrl(name: string, raw: string): string | null {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
      return u.origin + u.pathname.replace(/\/+$/, '');
    } catch {
      problems.push(`${name} must be an absolute http(s) URL, got ${JSON.stringify(raw)}`);
      return null;
    }
  }

  let publicBaseUrl = (env.PUBLIC_BASE_URL ?? '').trim();
  if (publicBaseUrl === '') {
    publicBaseUrl = `http://127.0.0.1:${port}`;
  } else {
    // Keep the raw value on failure; `problems` is already non-empty so we
    // throw before anyone can read it.
    publicBaseUrl = normalizeBaseUrl('PUBLIC_BASE_URL', publicBaseUrl) ?? publicBaseUrl;
  }

  // The direct-LAN ingress. Unset is the default and means cloudflared stays
  // the only way in.
  const lanRaw = (env.LAN_BASE_URL ?? '').trim();
  let lanBaseUrl: string | null = null;
  if (lanRaw !== '') {
    lanBaseUrl = normalizeBaseUrl('LAN_BASE_URL', lanRaw);
    // A `__Host-` cookie requires `Secure`, which a browser will not honour on
    // a plain-HTTP origin: the LAN session would silently never stick. Refuse
    // at startup rather than ship a login that does nothing.
    if (lanBaseUrl !== null && new URL(lanBaseUrl).protocol !== 'https:') {
      problems.push(`LAN_BASE_URL must be https, got ${JSON.stringify(lanRaw)} (a __Host- session cookie cannot be set over plain HTTP)`);
    }
  }

  let lanSessionTtlDays = 30;
  const ttlRaw = (env.LAN_SESSION_TTL_DAYS ?? '').trim();
  if (ttlRaw !== '') {
    const v = Number(ttlRaw);
    if (!Number.isInteger(v) || v < 1 || v > 400) problems.push('LAN_SESSION_TTL_DAYS must be an integer 1-400');
    else lanSessionTtlDays = v;
  }

  function size(name: string, fallback: number, min: number, max: number): number {
    const raw = (env[name] ?? '').trim();
    if (raw === '') return fallback;
    const v = parseSize(raw);
    if (v === null) { problems.push(`${name} must be a byte count, optionally suffixed (e.g. 50GiB), got ${JSON.stringify(raw)}`); return fallback; }
    if (v < min || v > max) { problems.push(`${name} must be between ${min} and ${max} bytes, got ${v}`); return fallback; }
    return v;
  }

  const maxFileSize = size('MAX_FILE_SIZE', 50 * GiB, 1, 1024 * GiB);
  const minFreeBytes = size('MIN_FREE_BYTES', 5 * GiB, 0, 1024 * GiB);
  // Two independent ceilings, and the lower one is not the obvious one:
  //   * the Cloudflare edge caps a request body at 100 MB, so a chunk over
  //     that breaks uploads through the tunnel and only through the tunnel;
  //   * routes/uploads.ts buffers a whole chunk in memory before its
  //     positional write, so chunk x CHUNK_CONCURRENCY has to fit the
  //     container's mem_limit.
  // 32 MiB keeps the per-request rate limiter from becoming the bottleneck on
  // a fast LAN link (20 req/s x 32 MiB is well clear of 2.5 GbE) while 6
  // concurrent chunks still only reach ~192 MiB in flight.
  const chunkSize = size('CHUNK_SIZE', 32 * MiB, 64 * KiB, 95 * MiB);

  let perUserQuotaBytes: number | null = null;
  const quotaRaw = (env.PER_USER_QUOTA_BYTES ?? '').trim();
  if (quotaRaw !== '') {
    const v = parseSize(quotaRaw);
    if (v === null || v <= 0) problems.push(`PER_USER_QUOTA_BYTES must be a positive byte count or blank for unlimited, got ${JSON.stringify(quotaRaw)}`);
    else perUserQuotaBytes = v;
  }

  let storageQuotaBytes: number | null = null;
  const storageQuotaRaw = (env.STORAGE_QUOTA_BYTES ?? '').trim();
  if (storageQuotaRaw !== '') {
    const v = parseSize(storageQuotaRaw);
    if (v === null || v <= 0) problems.push(`STORAGE_QUOTA_BYTES must be a positive byte count or blank for unlimited, got ${JSON.stringify(storageQuotaRaw)}`);
    else storageQuotaBytes = v;
  }

  let maxInflightUploads = 64;
  const inflightRaw = (env.MAX_INFLIGHT_UPLOADS ?? '').trim();
  if (inflightRaw !== '') {
    const v = Number(inflightRaw);
    if (!Number.isInteger(v) || v < 1 || v > 10000) problems.push('MAX_INFLIGHT_UPLOADS must be an integer 1-10000');
    else maxInflightUploads = v;
  }

  if (problems.length > 0) throw new ConfigError(problems);

  const webDir = path.resolve((env.WEB_DIR ?? '').trim() || path.join(import.meta.dirname, '..', 'web', 'dist'));

  // Derived, never configured: every origin we serve is an origin we trust as
  // the `Origin` of our own mutating requests, and nothing else is.
  const trustedOrigins = new Set<string>([new URL(publicBaseUrl).origin]);
  if (lanBaseUrl !== null) trustedOrigins.add(new URL(lanBaseUrl).origin);

  return {
    nodeEnv,
    isProduction,
    port,
    host: (env.HOST ?? '0.0.0.0').trim() || '0.0.0.0',
    dataDir,
    blobsDir: path.join(dataDir, 'blobs'),
    tmpDir: path.join(dataDir, 'tmp'),
    dbPath: path.join(dataDir, 'omnistor.db'),
    sentinelPath: path.join(dataDir, '.omnistor-volume'),
    webDir,
    teamDomain,
    accessIssuer: teamDomain === null ? null : `https://${teamDomain}`,
    accessAud,
    jwksUrl: teamDomain === null ? null : `https://${teamDomain}/cdn-cgi/access/certs`,
    allowedEmails,
    adminEmails,
    publicBaseUrl,
    lanBaseUrl,
    trustedOrigins,
    lanSessionTtlDays,
    maxFileSize,
    perUserQuotaBytes,
    storageQuotaBytes,
    minFreeBytes,
    chunkSize,
    maxInflightUploads,
    devBypassEmail,
    requireVolumeSentinel: isTruthy(env.REQUIRE_VOLUME_SENTINEL),
  };
}

/** True when JWT verification is active (i.e. not running on the dev bypass). */
export function accessConfigured(cfg: Config): boolean {
  return cfg.jwksUrl !== null && cfg.accessIssuer !== null && cfg.accessAud !== null;
}

export interface SentinelResult {
  ok: boolean;
  reason?: string;
}

/**
 * Creates the data directory tree and reconciles the volume sentinel.
 *
 * The sentinel records the filesystem device id of `DATA_DIR`. If the host
 * bind mount silently failed, the device id changes (or the marker is absent)
 * and we must refuse to write to the wrong filesystem.
 */
export function ensureDataDirs(cfg: Config): SentinelResult {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o750 });
  fs.mkdirSync(cfg.blobsDir, { recursive: true, mode: 0o750 });
  fs.mkdirSync(cfg.tmpDir, { recursive: true, mode: 0o750 });

  const deviceId = String(fs.statSync(cfg.dataDir).dev);

  let existing: string | null = null;
  try {
    existing = fs.readFileSync(cfg.sentinelPath, 'utf8');
  } catch {
    existing = null;
  }

  if (cfg.requireVolumeSentinel) {
    if (existing === null) {
      return { ok: false, reason: `volume sentinel ${cfg.sentinelPath} is missing` };
    }
    const recorded = /^device=(\d+)$/m.exec(existing.trim())?.[1];
    if (recorded === undefined) {
      return { ok: false, reason: `volume sentinel ${cfg.sentinelPath} is unreadable (no device= line)` };
    }
    if (recorded !== deviceId) {
      return { ok: false, reason: `volume sentinel device mismatch: sentinel records device ${recorded} but ${cfg.dataDir} is on device ${deviceId}` };
    }
    return { ok: true };
  }

  if (existing === null) {
    try {
      fs.writeFileSync(cfg.sentinelPath, `device=${deviceId}\ncreated=${new Date().toISOString()}\n`, { mode: 0o640 });
    } catch {
      // Best effort only; the sentinel is not enforced in this mode.
    }
  }
  return { ok: true };
}

/** Enforcing wrapper used by the real bootstrap; exits rather than corrupting data. */
export function enforceDataDirs(cfg: Config): void {
  const res = ensureDataDirs(cfg);
  if (!res.ok) {
    console.error('');
    console.error('========================================================================');
    console.error('  FATAL: refusing to start — the data volume does not look right.');
    console.error(`  ${res.reason}`);
    console.error('');
    console.error('  This usually means the host bind mount failed and DATA_DIR is now a');
    console.error('  plain directory on the root filesystem. Writing there would split the');
    console.error('  data set and fill the root partition.');
    console.error('');
    console.error('  Fix the mount, then recreate the marker with:');
    console.error(`    printf 'device=%s\\n' "$(stat -c %d ${cfg.dataDir})" > ${cfg.sentinelPath}`);
    console.error('========================================================================');
    console.error('');
    process.exit(1);
  }
}
