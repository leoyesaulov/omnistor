/**
 * The ONLY unauthenticated router. Mounted before the auth middleware.
 *
 * It must never read an identity and never list a directory. Shares target
 * single files in this version, so there is no listing here to leak. Every
 * response is `private, no-store` — otherwise Cloudflare's cache could keep
 * serving a file after the share expired or was revoked.
 */
import { Hono } from 'hono';
import type { AppCtx } from '../auth.ts';
import { get, run, type Db } from '../db.ts';
import { ApiError, SHARE_TOKEN_RE, escapeHtml, formatBytes } from '../http.ts';
import { serveFile } from './download.ts';

/**
 * Cap on simultaneous anonymous streams, so a share link cannot be used as a
 * free CDN or to pin every file descriptor the process has.
 */
export const MAX_CONCURRENT_PUBLIC_STREAMS = 16;

const NO_STORE = {
  'Cache-Control': 'private, no-store, max-age=0, must-revalidate',
  Pragma: 'no-cache',
};

interface ShareTarget {
  token: string;
  expires_at: number | null;
  max_downloads: number | null;
  download_count: number;
  node_id: string;
  name: string;
  size: number | null;
  blob_hash: string | null;
  kind: string;
}

function lookup(db: Db, token: string): ShareTarget | undefined {
  return get<ShareTarget>(
    db,
    `SELECT s.token, s.expires_at, s.max_downloads, s.download_count,
            n.id AS node_id, n.name, n.size, n.blob_hash, n.kind
     FROM shares s JOIN nodes n ON n.id = s.node_id
     WHERE s.token = ?`,
    [token],
  );
}

function usable(share: ShareTarget, now: number): boolean {
  if (share.expires_at !== null && Number(share.expires_at) <= now) return false;
  if (share.max_downloads !== null && Number(share.download_count) >= Number(share.max_downloads)) return false;
  return true;
}

function requireToken(raw: string | undefined): string {
  if (typeof raw !== 'string' || !SHARE_TOKEN_RE.test(raw)) throw new ApiError('not_found', 'no such share');
  return raw;
}

/**
 * Check-and-increment in a single statement, which SQLite executes
 * atomically. Two concurrent requests against a `max_downloads = 1` share
 * therefore cannot both succeed.
 */
export function consumeDownload(db: Db, token: string, now: number): boolean {
  const res = run(
    db,
    `UPDATE shares SET download_count = download_count + 1
     WHERE token = ?
       AND (expires_at IS NULL OR expires_at > ?)
       AND (max_downloads IS NULL OR download_count < max_downloads)`,
    [token, now],
  );
  return res.changes === 1;
}

function landingPage(name: string, size: number | null, token: string): string {
  // The one place untrusted text reaches HTML in this app.
  const safeName = escapeHtml(name);
  const safeToken = escapeHtml(token);
  const sizeText = size === null ? '' : `<p class="meta">${escapeHtml(formatBytes(size))}</p>`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Shared file</title>
<style>
:root { color-scheme: light dark; --fg: #16181d; --bg: #f6f7f9; --card: #fff; --muted: #5c6370; --accent: #2f6feb; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8eaed; --bg: #14161a; --card: #1d2026; --muted: #9aa3b2; --accent: #5b8def; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
       font: 16px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: var(--fg); background: var(--bg); }
main { background: var(--card); border-radius: 14px; padding: 32px; max-width: 30rem; width: 100%;
       box-shadow: 0 1px 3px rgba(0,0,0,.12), 0 8px 24px rgba(0,0,0,.08); text-align: center; }
h1 { font-size: 1.05rem; font-weight: 600; margin: 0 0 4px; word-break: break-word; }
.meta { color: var(--muted); font-size: .875rem; margin: 0 0 24px; }
.eyebrow { color: var(--muted); font-size: .75rem; letter-spacing: .08em; text-transform: uppercase; margin: 0 0 16px; }
a.btn { display: inline-block; background: var(--accent); color: #fff; text-decoration: none;
        padding: 11px 26px; border-radius: 8px; font-weight: 600; }
footer { color: var(--muted); font-size: .75rem; margin-top: 24px; }
</style>
</head><body><main>
<p class="eyebrow">Shared with you</p>
<h1>${safeName}</h1>
${sizeText}
<a class="btn" href="/s/${safeToken}/dl" rel="nofollow noopener">Download</a>
<footer>This link may expire or stop working after a set number of downloads.</footer>
</main></body></html>`;
}

export function publicRoutes(ctx: AppCtx): Hono {
  const app = new Hono();
  const { db, cfg } = ctx;
  let activeStreams = 0;

  // Belt and braces: nothing under /s/* may ever be cached by the edge.
  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(NO_STORE)) c.res.headers.set(k, v);
  });

  app.get('/:token', (c) => {
    const token = requireToken(c.req.param('token'));
    const share = lookup(db, token);
    if (share === undefined) throw new ApiError('not_found', 'no such share');
    if (!usable(share, Date.now())) throw new ApiError('gone', 'this share link is no longer available');

    return c.html(landingPage(share.name, share.size === null ? null : Number(share.size), token), 200, {
      // No scripts at all on this page, so lock it down to styles only.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
  });

  app.on(['GET', 'HEAD'], '/:token/dl', (c) => {
    const token = requireToken(c.req.param('token'));
    const share = lookup(db, token);
    if (share === undefined) throw new ApiError('not_found', 'no such share');
    if (share.kind !== 'file' || share.blob_hash === null) throw new ApiError('gone', 'this share no longer points at a file');

    const now = Date.now();
    if (c.req.method === 'HEAD') {
      // A HEAD does not consume a download.
      if (!usable(share, now)) throw new ApiError('gone', 'this share link is no longer available');
    } else {
      if (activeStreams >= MAX_CONCURRENT_PUBLIC_STREAMS) {
        throw new ApiError('rate_limited', 'too many downloads in progress; try again shortly');
      }
      if (!consumeDownload(db, token, now)) throw new ApiError('gone', 'this share link is no longer available');
    }

    const counted = c.req.method !== 'HEAD';
    let released = false;
    const release = (): void => {
      if (released || !counted) return;
      released = true;
      activeStreams = Math.max(0, activeStreams - 1);
    };
    if (counted) activeStreams++;
    try {
      return serveFile(cfg, { name: share.name, size: Number(share.size ?? 0), hash: share.blob_hash }, {
        method: c.req.method,
        rangeHeader: c.req.header('range'),
        extraHeaders: NO_STORE,
        onFinish: release,
      });
    } catch (err) {
      release();
      throw err;
    }
  });

  return app;
}
