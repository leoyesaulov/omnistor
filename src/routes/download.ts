/**
 * Authenticated byte serving.
 *
 * Everything here is `attachment` + `application/octet-stream`, never the
 * stored mime: a friend's `cute-cat.html` served as text/html from our origin
 * would execute with same-origin access to the app and everyone's session.
 */
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { AppCtx, AuthEnv } from '../auth.ts';
import { assertCan } from '../acl.ts';
import { nodeDtoRow } from '../db.ts';
import { blobPath } from '../blobs.ts';
import { ApiError, downloadHeaders, errorBody, parseRange, requireNodeId } from '../http.ts';
import type { Config } from '../config.ts';

export interface FileSubject {
  name: string;
  size: number;
  hash: string;
}

/**
 * Builds the streaming response, shared by the authenticated and public
 * download paths so the two cannot drift apart on content-safety headers.
 */
export function serveFile(cfg: Config, subject: FileSubject, opts: {
  method: string;
  rangeHeader?: string | undefined;
  ifNoneMatch?: string | undefined;
  extraHeaders?: Record<string, string>;
  /** Called exactly once when the response body is done (or never started). */
  onFinish?: () => void;
}): Response {
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    opts.onFinish?.();
  };
  const file = blobPath(cfg, subject.hash);
  let actualSize: number;
  try {
    actualSize = fs.statSync(file).size;
  } catch {
    finish();
    throw new ApiError('not_found', 'the stored bytes for this file are missing');
  }
  const size = Math.min(actualSize, subject.size);
  const etag = `"${subject.hash}"`;

  const headers = new Headers({ ...downloadHeaders(subject.name), ...(opts.extraHeaders ?? {}) });
  headers.set('ETag', etag);

  if (opts.ifNoneMatch !== undefined && opts.ifNoneMatch.split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) {
    finish();
    return new Response(null, { status: 304, headers });
  }

  const parsed = parseRange(opts.rangeHeader, size);
  if (parsed.kind === 'unsatisfiable') {
    finish();
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify(errorBody('invalid', 'requested range is not satisfiable')), { status: 416, headers });
  }

  const range = parsed.kind === 'ok' ? parsed.range : { start: 0, end: Math.max(0, size - 1), length: size };
  const status = parsed.kind === 'ok' ? 206 : 200;
  if (parsed.kind === 'ok') headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  headers.set('Content-Length', String(range.length));

  if (opts.method === 'HEAD') {
    finish();
    return new Response(null, { status, headers });
  }

  if (size === 0) {
    finish();
    return new Response(new Uint8Array(0), { status, headers });
  }

  const stream = fs.createReadStream(file, { start: range.start, end: range.end });
  stream.once('close', finish);
  stream.once('error', finish);
  const body = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}

export function downloadRoutes(ctx: AppCtx): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, cfg } = ctx;

  app.on(['GET', 'HEAD'], '/nodes/:id/download', (c) => {
    const actor = c.get('actor');
    const id = requireNodeId(c.req.param('id'));
    const row = nodeDtoRow(db, id);
    if (row === undefined) throw new ApiError('not_found', 'no such node');
    assertCan(actor, row, 'read');
    if (row.kind !== 'file' || row.blob_hash === null) throw new ApiError('invalid', 'only files can be downloaded');

    return serveFile(cfg, { name: row.name, size: Number(row.size ?? 0), hash: row.blob_hash }, {
      method: c.req.method,
      rangeHeader: c.req.header('range'),
      ifNoneMatch: c.req.header('if-none-match'),
    });
  });

  return app;
}
