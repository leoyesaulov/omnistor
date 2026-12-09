/**
 * Share management (authenticated). The unauthenticated side lives in
 * `public.ts`.
 */
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { AppCtx, AuthEnv } from '../auth.ts';
import { assertCan } from '../acl.ts';
import { all, get, nodeDtoRow, run, type Db } from '../db.ts';
import { ApiError, SHARE_TOKEN_RE, optionalInt, readJsonObject, requireNodeId } from '../http.ts';
import type { ShareDTO } from '../types.ts';

/** 32 bytes = 256 bits of entropy; lookup is by primary key, so no timing signal. */
export function newShareToken(): string {
  return randomBytes(32).toString('base64url');
}

export function shareUrl(publicBaseUrl: string, token: string): string {
  return `${publicBaseUrl}/s/${token}`;
}

const MAX_EXPIRES_IN = 365 * 24 * 3600;

interface ShareJoinRow {
  token: string;
  node_id: string;
  created_at: number;
  expires_at: number | null;
  max_downloads: number | null;
  download_count: number;
  node_name: string;
}

function toShareDTO(base: string, row: ShareJoinRow): ShareDTO {
  return {
    token: row.token,
    url: shareUrl(base, row.token),
    nodeId: row.node_id,
    nodeName: row.node_name,
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    maxDownloads: row.max_downloads === null ? null : Number(row.max_downloads),
    downloadCount: Number(row.download_count),
  };
}

function shareJoin(db: Db, token: string): ShareJoinRow | undefined {
  return get<ShareJoinRow>(
    db,
    `SELECT s.token, s.node_id, s.created_at, s.expires_at, s.max_downloads, s.download_count, n.name AS node_name
     FROM shares s JOIN nodes n ON n.id = s.node_id WHERE s.token = ?`,
    [token],
  );
}

export function shareRoutes(ctx: AppCtx): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, cfg } = ctx;

  app.post('/shares', async (c) => {
    const actor = c.get('actor');
    const body = await readJsonObject(c);
    const nodeId = requireNodeId(body['nodeId'], 'nodeId');

    const row = nodeDtoRow(db, nodeId);
    if (row === undefined) throw new ApiError('not_found', 'no such node');
    // Read access at creation time is the gate; the share then stands on its
    // own until it expires, is exhausted, or is revoked.
    assertCan(actor, row, 'read');
    if (row.kind !== 'file') throw new ApiError('invalid', 'only files can be shared in this version');

    const expiresIn = optionalInt(body['expiresIn'], 'expiresIn', 1, MAX_EXPIRES_IN);
    const maxDownloads = optionalInt(body['maxDownloads'], 'maxDownloads', 1, 1_000_000);

    const now = Date.now();
    const token = newShareToken();
    run(
      db,
      `INSERT INTO shares (token, node_id, created_by, created_at, expires_at, max_downloads, download_count)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      [token, nodeId, actor.id, now, expiresIn === null ? null : now + expiresIn * 1000, maxDownloads],
    );

    const created = shareJoin(db, token);
    if (created === undefined) throw new ApiError('internal', 'share creation failed');
    return c.json(toShareDTO(cfg.publicBaseUrl, created), 201);
  });

  app.get('/shares', (c) => {
    const actor = c.get('actor');
    const rows = all<ShareJoinRow>(
      db,
      `SELECT s.token, s.node_id, s.created_at, s.expires_at, s.max_downloads, s.download_count, n.name AS node_name
       FROM shares s JOIN nodes n ON n.id = s.node_id
       WHERE s.created_by = ?
       ORDER BY s.created_at DESC`,
      [actor.id],
    );
    return c.json(rows.map((r) => toShareDTO(cfg.publicBaseUrl, r)));
  });

  app.delete('/shares/:token', (c) => {
    const actor = c.get('actor');
    const token = c.req.param('token');
    if (!SHARE_TOKEN_RE.test(token)) throw new ApiError('invalid', 'not a valid share token');

    const row = get<{ created_by: number }>(db, 'SELECT created_by FROM shares WHERE token = ?', [token]);
    if (row === undefined) throw new ApiError('not_found', 'no such share');
    if (Number(row.created_by) !== actor.id && !actor.isAdmin) throw new ApiError('forbidden', 'only the creator (or an admin) may revoke this share');

    run(db, 'DELETE FROM shares WHERE token = ?', [token]);
    return c.body(null, 204);
  });

  return app;
}
