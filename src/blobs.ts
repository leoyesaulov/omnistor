/**
 * Content-addressed storage: `blobs/<first2>/<next2>/<sha256hex>`.
 *
 * The filesystem layer never sees a user-controlled string. A blob path is
 * derived only from a 64-hex-digit SHA-256 validated here, and staging files
 * are `tmp/<uuid>.part`, so there is nowhere for `../` to be injected.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Config } from './config.ts';
import { countReferences, type Db } from './db.ts';
import { ApiError, SHA256_RE, UUID_RE } from './http.ts';

export function isHash(raw: unknown): raw is string {
  return typeof raw === 'string' && SHA256_RE.test(raw);
}

export function assertHash(raw: unknown): string {
  if (!isHash(raw)) throw new ApiError('invalid', 'not a valid content hash');
  return raw;
}

/** Absolute path for a blob. Validates the hash before building the path. */
export function blobPath(cfg: Config, hash: string): string {
  const h = assertHash(hash);
  return path.join(cfg.blobsDir, h.slice(0, 2), h.slice(2, 4), h);
}

/** Absolute path for an upload's staging file. Validates the id as a UUID. */
export function stagingPath(cfg: Config, uploadId: string): string {
  if (!UUID_RE.test(uploadId)) throw new ApiError('invalid', 'not a valid upload id');
  return path.join(cfg.tmpDir, `${uploadId.toLowerCase()}.part`);
}

export async function blobExists(cfg: Config, hash: string): Promise<boolean> {
  try {
    const st = await fsp.stat(blobPath(cfg, hash));
    return st.isFile();
  } catch {
    return false;
  }
}

export function blobSizeSync(cfg: Config, hash: string): number | null {
  try {
    return fs.statSync(blobPath(cfg, hash)).size;
  } catch {
    return null;
  }
}

/** Streams SHA-256 over a file without holding it in memory. */
export async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}

/**
 * Moves a finished staging file into the content-addressed store.
 * Returns true when the bytes already existed and staging was simply dropped.
 */
export async function adoptStaged(cfg: Config, staging: string, hash: string): Promise<boolean> {
  const target = blobPath(cfg, hash);
  if (await blobExists(cfg, hash)) {
    await fsp.rm(staging, { force: true });
    return true;
  }
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
  try {
    await fsp.rename(staging, target);
  } catch (err) {
    // Cross-device or a racing writer that got there first.
    if (await blobExists(cfg, hash)) {
      await fsp.rm(staging, { force: true });
      return true;
    }
    const code = (err as { code?: string }).code;
    if (code === 'EXDEV') {
      await fsp.copyFile(staging, target);
      await fsp.rm(staging, { force: true });
      return false;
    }
    throw err;
  }
  try {
    await fsp.chmod(target, 0o640);
  } catch { /* best effort */ }
  return false;
}

/**
 * Unlinks a blob only when no `nodes` row references it any more. The count
 * must be taken after the row deletion has committed.
 */
export async function unlinkIfUnreferenced(db: Db, cfg: Config, hash: string): Promise<boolean> {
  if (!isHash(hash)) return false;
  if (countReferences(db, hash) > 0) return false;
  try {
    await fsp.rm(blobPath(cfg, hash), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Creates a sparse staging file of exactly `size` bytes. */
export function createStaging(cfg: Config, uploadId: string, size: number): string {
  const p = stagingPath(cfg, uploadId);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o750 });
  const fd = fs.openSync(p, 'w', 0o640);
  try {
    fs.ftruncateSync(fd, size);
  } finally {
    fs.closeSync(fd);
  }
  return p;
}

export async function removeStaging(cfg: Config, uploadId: string): Promise<void> {
  try {
    await fsp.rm(stagingPath(cfg, uploadId), { force: true });
  } catch { /* already gone */ }
}

export interface FreeSpace {
  freeBytes: number;
  totalBytes: number;
}

export function freeSpace(cfg: Config): FreeSpace {
  const st = fs.statfsSync(cfg.dataDir);
  const bsize = Number(st.bsize);
  return {
    freeBytes: Number(st.bavail) * bsize,
    totalBytes: Number(st.blocks) * bsize,
  };
}
