/**
 * Background cleanup: abandoned upload staging and orphaned blobs.
 *
 * Runs once at startup and then hourly. The interval is `unref()`ed so it
 * never holds the process (or a test run) open.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';
import { all, countReferences, run, type Db } from './db.ts';
import { sweepLanExpired } from './lan.ts';
import { stagingPath } from './blobs.ts';
import { UUID_RE } from './http.ts';

export const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface SweepReport {
  uploadsDropped: number;
  stagingFilesRemoved: number;
  orphanBlobsRemoved: number;
  /** Expired LAN sessions and unclaimed enrollment handoffs. */
  lanRowsDropped: number;
}

/** Drops `uploads` rows (and their staging files) older than the cutoff. */
async function sweepUploads(cfg: Config, db: Db, cutoff: number): Promise<number> {
  const rows = all<{ id: string }>(db, 'SELECT id FROM uploads WHERE created_at < ?', [cutoff]);
  for (const row of rows) {
    try {
      await fsp.rm(stagingPath(cfg, row.id), { force: true });
    } catch { /* nothing to remove */ }
    run(db, 'DELETE FROM uploads WHERE id = ?', [row.id]);
  }
  return rows.length;
}

/** Removes `.part` files with no `uploads` row backing them. */
async function sweepStaging(cfg: Config, db: Db, cutoff: number): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fsp.readdir(cfg.tmpDir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.part')) continue;
    const id = entry.slice(0, -'.part'.length);
    if (!UUID_RE.test(id)) continue;
    const full = path.join(cfg.tmpDir, entry);
    let st: fs.Stats;
    try {
      st = await fsp.stat(full);
    } catch {
      continue;
    }
    if (st.mtimeMs >= cutoff) continue;
    const known = all<{ id: string }>(db, 'SELECT id FROM uploads WHERE id = ?', [id]);
    if (known.length > 0) continue;
    try {
      await fsp.rm(full, { force: true });
      removed++;
    } catch { /* raced with another sweep */ }
  }
  return removed;
}

/** Removes blob files no `nodes` row references any more. */
async function sweepOrphanBlobs(cfg: Config, db: Db, cutoff: number): Promise<number> {
  let removed = 0;
  let level1: string[];
  try {
    level1 = await fsp.readdir(cfg.blobsDir);
  } catch {
    return 0;
  }
  for (const a of level1) {
    if (!/^[0-9a-f]{2}$/.test(a)) continue;
    let level2: string[];
    try {
      level2 = await fsp.readdir(path.join(cfg.blobsDir, a));
    } catch {
      continue;
    }
    for (const b of level2) {
      if (!/^[0-9a-f]{2}$/.test(b)) continue;
      const dir = path.join(cfg.blobsDir, a, b);
      let files: string[];
      try {
        files = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const name of files) {
        if (!/^[0-9a-f]{64}$/.test(name) || !name.startsWith(a + b)) continue;
        const full = path.join(dir, name);
        let st: fs.Stats;
        try {
          st = await fsp.stat(full);
        } catch {
          continue;
        }
        // Only consider blobs that have been sitting unreferenced for a
        // while, so a blob in the middle of being adopted is never removed.
        if (st.mtimeMs >= cutoff) continue;
        if (countReferences(db, name) > 0) continue;
        try {
          await fsp.rm(full, { force: true });
          removed++;
        } catch { /* raced */ }
      }
    }
  }
  return removed;
}

export async function sweepOnce(cfg: Config, db: Db, now = Date.now()): Promise<SweepReport> {
  const cutoff = now - ABANDONED_AFTER_MS;
  const report: SweepReport = {
    uploadsDropped: await sweepUploads(cfg, db, cutoff),
    stagingFilesRemoved: await sweepStaging(cfg, db, cutoff),
    orphanBlobsRemoved: await sweepOrphanBlobs(cfg, db, cutoff),
    // Not cutoff-based: these rows carry their own expiry, so `now` is the
    // only thing that decides.
    lanRowsDropped: sweepLanExpired(db, now),
  };
  if (report.uploadsDropped > 0 || report.stagingFilesRemoved > 0 || report.orphanBlobsRemoved > 0 || report.lanRowsDropped > 0) {
    console.log('[omnistor] sweep', report);
  }
  return report;
}

export interface Sweeper {
  stop(): void;
  runNow(): Promise<SweepReport>;
}

export function startSweeper(cfg: Config, db: Db, intervalMs = SWEEP_INTERVAL_MS): Sweeper {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await sweepOnce(cfg, db);
    } catch (err) {
      console.error('[omnistor] sweep failed', (err as Error).message);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  // Never keep the event loop (or a test process) alive for a sweep.
  timer.unref();
  return {
    stop: () => clearInterval(timer),
    runNow: () => sweepOnce(cfg, db),
  };
}
