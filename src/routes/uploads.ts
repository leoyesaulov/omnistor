/**
 * Chunked upload. The Cloudflare edge caps a single request body at 100 MB,
 * so a plain multipart POST dies there; chunking is the upload path, not a
 * workaround, and it buys resumability and parallelism.
 *
 * Writes are positional rather than appended, which makes the protocol
 * tolerant of reordering and retries — what actually matters on a flaky
 * connection.
 */
import { Hono } from 'hono';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AppCtx, AuthEnv } from '../auth.ts';
import { assertCan } from '../acl.ts';
import {
  childByName,
  depthOf,
  get,
  inflightReservedBytes,
  newNodeId,
  nodeDtoRow,
  run,
  totalUsageBytes,
  tx,
  usageBytes,
  type Db,
  type UploadRow,
} from '../db.ts';
import { adoptStaged, createStaging, freeSpace, hashFile, removeStaging, stagingPath } from '../blobs.ts';
import { ApiError, readJsonObject, requireNodeId, requireUuid, validateName } from '../http.ts';
import { MAX_DEPTH, toNodeDTO } from './nodes.ts';
import type { CompleteUploadResponse, UploadTicketDTO } from '../types.ts';

/* ---------- received-chunk bitmask ---------- */

export function maskBytes(chunkCount: number): number {
  return Math.ceil(chunkCount / 8);
}

export function hasBit(mask: Uint8Array, index: number): boolean {
  const byte = mask[index >> 3];
  if (byte === undefined) return false;
  return (byte & (1 << (index & 7))) !== 0;
}

export function setBit(mask: Uint8Array, index: number): void {
  const i = index >> 3;
  if (i < mask.length) mask[i] = (mask[i] as number) | (1 << (index & 7));
}

export function receivedIndices(mask: Uint8Array, chunkCount: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < chunkCount; i++) if (hasBit(mask, i)) out.push(i);
  return out;
}

export function maskComplete(mask: Uint8Array, chunkCount: number): boolean {
  for (let i = 0; i < chunkCount; i++) if (!hasBit(mask, i)) return false;
  return true;
}

function toMask(raw: unknown, chunkCount: number): Uint8Array {
  const want = maskBytes(chunkCount);
  if (raw instanceof Uint8Array) {
    if (raw.length === want) return Uint8Array.from(raw);
    const out = new Uint8Array(want);
    out.set(raw.subarray(0, Math.min(raw.length, want)));
    return out;
  }
  return new Uint8Array(want);
}

/** Byte count the given chunk index must carry, exactly. */
export function expectedChunkLength(index: number, chunkSize: number, totalSize: number): number {
  const start = index * chunkSize;
  return Math.min(chunkSize, totalSize - start);
}

/* ---------- routes ---------- */

function loadUpload(db: Db, id: string, userId: number): UploadRow {
  const row = get<UploadRow>(db, 'SELECT * FROM uploads WHERE id = ?', [id]);
  // Not-found rather than forbidden: an upload id belonging to someone else
  // must not be distinguishable from one that never existed.
  if (row === undefined || Number(row.user_id) !== userId) throw new ApiError('not_found', 'no such upload');
  return row;
}

function ticketFor(row: UploadRow): UploadTicketDTO {
  const chunkCount = Number(row.chunk_count);
  return {
    uploadId: row.id,
    chunkSize: Number(row.chunk_size),
    chunkCount,
    received: receivedIndices(toMask(row.received_mask, chunkCount), chunkCount),
  };
}

export function uploadRoutes(ctx: AppCtx): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, cfg } = ctx;
  // Looked up per call rather than captured, so a test can stub it on a live server.
  const probeFree = (): number => (ctx.freeSpace ?? freeSpace)(cfg).freeBytes;

  app.post('/uploads', async (c) => {
    const actor = c.get('actor');
    const body = await readJsonObject(c);
    const name = validateName(body['name']);
    const parentId = requireNodeId(body['parentId'], 'parentId');

    const rawSize = body['size'];
    if (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0) {
      throw new ApiError('invalid', 'size must be a non-negative integer');
    }
    if (rawSize > cfg.maxFileSize) throw new ApiError('too_large', `file exceeds the ${cfg.maxFileSize} byte limit`);

    const rawMime = body['mime'];
    const mime = typeof rawMime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(rawMime) ? rawMime.slice(0, 160) : null;

    const parent = nodeDtoRow(db, parentId);
    if (parent === undefined) throw new ApiError('not_found', 'no such folder');
    assertCan(actor, parent, 'read');
    assertCan(actor, parent, 'write');
    if (depthOf(db, parentId) + 1 > MAX_DEPTH) throw new ApiError('invalid', `folders may not nest deeper than ${MAX_DEPTH}`);
    if (childByName(db, parentId, name) !== undefined) throw new ApiError('conflict', 'an item with that name already exists here');

    if (cfg.perUserQuotaBytes !== null) {
      const used = usageBytes(db, actor.id);
      if (used + rawSize > cfg.perUserQuotaBytes) {
        throw new ApiError('quota_exceeded', `upload would exceed your ${cfg.perUserQuotaBytes} byte quota`);
      }
    }

    // Everything from here to the INSERT is synchronous, so two concurrent
    // starts cannot both pass a reservation check that only one of them fits.
    // Each in-flight upload is charged at its full declared size: staging
    // files are sparse, so the disk has not actually reserved those bytes.
    const reserved = inflightReservedBytes(db);

    if (cfg.storageQuotaBytes !== null) {
      if (totalUsageBytes(db) + reserved + rawSize > cfg.storageQuotaBytes) {
        throw new ApiError('storage_full', `upload would exceed the server's ${cfg.storageQuotaBytes} byte storage limit`);
      }
    }

    // Disk guard: a full volume can wedge services that have nothing to do
    // with this app, so refuse before writing rather than after.
    if (probeFree() - reserved - rawSize < cfg.minFreeBytes) {
      throw new ApiError('insufficient_storage', 'not enough free space on the volume');
    }

    const inflight = get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM uploads WHERE user_id = ?', [actor.id]);
    if (Number(inflight?.n ?? 0) >= cfg.maxInflightUploads) {
      throw new ApiError('rate_limited', 'too many uploads in flight; finish or cancel some first');
    }

    const id = randomUUID();
    const chunkSize = cfg.chunkSize;
    const chunkCount = Math.ceil(rawSize / chunkSize);
    createStaging(cfg, id, rawSize);

    try {
      run(
        db,
        `INSERT INTO uploads (id, user_id, parent_id, root, name, mime, total_size, chunk_size, chunk_count, received_mask, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, actor.id, parentId, parent.root, name, mime, rawSize, chunkSize, chunkCount, new Uint8Array(maskBytes(chunkCount)), Date.now()],
      );
    } catch (err) {
      await removeStaging(cfg, id);
      throw err;
    }

    const ticket: UploadTicketDTO = { uploadId: id, chunkSize, chunkCount, received: [] };
    return c.json(ticket, 201);
  });

  app.get('/uploads/:id', (c) => {
    const actor = c.get('actor');
    const id = requireUuid(c.req.param('id'), 'uploadId');
    return c.json(ticketFor(loadUpload(db, id, actor.id)));
  });

  app.put('/uploads/:id/:index', async (c) => {
    const actor = c.get('actor');
    const id = requireUuid(c.req.param('id'), 'uploadId');
    const row = loadUpload(db, id, actor.id);

    const chunkCount = Number(row.chunk_count);
    const chunkSize = Number(row.chunk_size);
    const totalSize = Number(row.total_size);

    const rawIndex = c.req.param('index');
    if (!/^\d{1,9}$/.test(rawIndex)) throw new ApiError('invalid', 'chunk index must be a non-negative integer');
    const index = Number(rawIndex);
    if (index >= chunkCount) throw new ApiError('invalid', `chunk index out of range (0..${chunkCount - 1})`);

    const expected = expectedChunkLength(index, chunkSize, totalSize);

    // Reject on the declared length before reading a byte, so an oversized
    // body cannot be buffered at all.
    const declared = c.req.header('content-length');
    if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > expected) {
      throw new ApiError('too_large', `chunk ${index} must be exactly ${expected} bytes`);
    }

    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (buf.byteLength !== expected) {
      // This is also what stops a lying `size`: every chunk length is derived
      // from the declaration, so bytes can never overrun the staging file.
      throw new ApiError('invalid', `chunk ${index} must be exactly ${expected} bytes, got ${buf.byteLength}`);
    }

    // The volume is shared with other services, so free space can vanish
    // mid-upload. Refuse the chunk but keep the upload: the client retries
    // or resumes once space comes back.
    if (probeFree() - buf.byteLength < cfg.minFreeBytes) {
      throw new ApiError('insufficient_storage', 'not enough free space on the volume; retry this chunk later');
    }

    const fh = await fsp.open(stagingPath(cfg, id), 'r+');
    try {
      await fh.write(buf, 0, buf.byteLength, index * chunkSize);
    } finally {
      await fh.close();
    }

    // Read-modify-write of the mask with no await in between, so parallel
    // chunk PUTs in this single-threaded process cannot lose a bit.
    const fresh = get<UploadRow>(db, 'SELECT * FROM uploads WHERE id = ?', [id]);
    if (fresh === undefined) throw new ApiError('not_found', 'upload was cancelled');
    const mask = toMask(fresh.received_mask, chunkCount);
    setBit(mask, index);
    run(db, 'UPDATE uploads SET received_mask = ? WHERE id = ?', [mask, id]);

    return c.json({ index, received: receivedIndices(mask, chunkCount).length, chunkCount });
  });

  app.post('/uploads/:id/complete', async (c) => {
    const actor = c.get('actor');
    const id = requireUuid(c.req.param('id'), 'uploadId');
    const row = loadUpload(db, id, actor.id);

    const chunkCount = Number(row.chunk_count);
    const totalSize = Number(row.total_size);
    const mask = toMask(row.received_mask, chunkCount);
    if (!maskComplete(mask, chunkCount)) {
      const missing: number[] = [];
      for (let i = 0; i < chunkCount; i++) if (!hasBit(mask, i)) missing.push(i);
      throw new ApiError('invalid', `upload incomplete: ${missing.length} chunk(s) missing`);
    }

    const staging = stagingPath(cfg, id);
    let staged: fs.Stats;
    try {
      staged = fs.statSync(staging);
    } catch {
      throw new ApiError('not_found', 'staging file is gone; restart the upload');
    }
    if (staged.size !== totalSize) {
      throw new ApiError('invalid', `staged size ${staged.size} does not match the declared ${totalSize}`);
    }

    const parent = nodeDtoRow(db, row.parent_id);
    if (parent === undefined) throw new ApiError('not_found', 'the destination folder no longer exists');
    assertCan(actor, parent, 'read');
    assertCan(actor, parent, 'write');

    const hash = await hashFile(staging);
    const deduplicated = await adoptStaged(cfg, staging, hash);

    const now = Date.now();
    const nodeId = newNodeId();
    try {
      tx(db, () => {
        run(
          db,
          `INSERT INTO nodes (id, parent_id, root, name, kind, blob_hash, size, mime, owner_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?, ?, ?)`,
          [nodeId, row.parent_id, parent.root, row.name, hash, totalSize, row.mime, actor.id, now, now],
        );
        run(db, 'DELETE FROM uploads WHERE id = ?', [id]);
      });
    } catch (err) {
      const msg = (err as Error).message ?? '';
      if (msg.includes('UNIQUE constraint failed')) throw new ApiError('conflict', 'an item with that name already exists here');
      throw err;
    }

    const body: CompleteUploadResponse = { node: toNodeDTO(nodeDtoRow(db, nodeId)!, actor), deduplicated };
    return c.json(body, 201);
  });

  app.delete('/uploads/:id', async (c) => {
    const actor = c.get('actor');
    const id = requireUuid(c.req.param('id'), 'uploadId');
    loadUpload(db, id, actor.id);
    run(db, 'DELETE FROM uploads WHERE id = ?', [id]);
    await removeStaging(cfg, id);
    return c.body(null, 204);
  });

  return app;
}
