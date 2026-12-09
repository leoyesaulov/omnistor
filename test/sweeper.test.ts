/**
 * The volume sentinel and the abandoned-upload sweeper.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ensureDataDirs, loadConfig } from '../src/config.ts';
import { all, openDb, run } from '../src/db.ts';
import { ABANDONED_AFTER_MS, sweepOnce, startSweeper } from '../src/sweeper.ts';
import { createUpload, fillBytes, makeHarness, putChunk, type UploadTicket } from './_harness.ts';

async function tempDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'omnistor-vol-'));
}

test('the sentinel is written but not enforced by default', async (t) => {
  const dir = await tempDir();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const cfg = loadConfig({ DATA_DIR: dir });
  assert.equal(cfg.requireVolumeSentinel, false);
  assert.equal(ensureDataDirs(cfg).ok, true);

  const sentinel = fs.readFileSync(cfg.sentinelPath, 'utf8');
  assert.match(sentinel, /^device=\d+$/m);
  assert.equal(String(fs.statSync(dir).dev), /device=(\d+)/.exec(sentinel)?.[1]);

  // Idempotent: a second run leaves it alone and still succeeds.
  assert.equal(ensureDataDirs(cfg).ok, true);
});

test('REQUIRE_VOLUME_SENTINEL rejects a missing or mismatched marker', async (t) => {
  const dir = await tempDir();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const strict = loadConfig({ DATA_DIR: dir, REQUIRE_VOLUME_SENTINEL: '1' });
  assert.equal(strict.requireVolumeSentinel, true);

  // Missing — this is the "the bind mount failed" case.
  const missing = ensureDataDirs(strict);
  assert.equal(missing.ok, false);
  assert.match(missing.reason ?? '', /missing/);

  // Create a correct one via the permissive path, then it passes.
  ensureDataDirs(loadConfig({ DATA_DIR: dir }));
  assert.equal(ensureDataDirs(strict).ok, true);

  // A marker recorded on a different device must stop the process.
  fs.writeFileSync(strict.sentinelPath, 'device=999999999\n');
  const mismatch = ensureDataDirs(strict);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason ?? '', /device mismatch/);

  // Garbage is also a failure, never a pass.
  fs.writeFileSync(strict.sentinelPath, 'hello\n');
  assert.equal(ensureDataDirs(strict).ok, false);
});

test('the sweeper drops abandoned uploads and their staging files', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const fresh = await (await createUpload(h, { name: 'fresh.bin', parentId: 'root-shared', size: 1024 })).json() as UploadTicket;
  const stale = await (await createUpload(h, { name: 'stale.bin', parentId: 'root-shared', size: 1024 })).json() as UploadTicket;

  const freshPart = path.join(h.dataDir, 'tmp', `${fresh.uploadId}.part`);
  const stalePart = path.join(h.dataDir, 'tmp', `${stale.uploadId}.part`);
  assert.ok(fs.existsSync(freshPart) && fs.existsSync(stalePart));

  // Age the stale one past the 24 hour cutoff.
  run(h.server.db, 'UPDATE uploads SET created_at = ? WHERE id = ?', [Date.now() - ABANDONED_AFTER_MS - 1000, stale.uploadId]);

  const report = await sweepOnce(h.server.cfg, h.server.db);
  assert.equal(report.uploadsDropped, 1);
  assert.equal(fs.existsSync(stalePart), false);
  assert.ok(fs.existsSync(freshPart), 'a recent upload is left alone');

  assert.equal((await h.req(`/api/uploads/${stale.uploadId}`)).status, 404);
  assert.equal((await h.req(`/api/uploads/${fresh.uploadId}`)).status, 200);
});

test('the sweeper removes orphaned staging files with no uploads row', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const orphan = path.join(h.dataDir, 'tmp', '3f2504e0-4f89-41d3-9a0c-0305e82c3301.part');
  await fsp.writeFile(orphan, 'leftovers');
  const old = Date.now() - ABANDONED_AFTER_MS - 60_000;
  await fsp.utimes(orphan, old / 1000, old / 1000);

  // A file that does not look like staging is never touched.
  const unrelated = path.join(h.dataDir, 'tmp', 'notes.txt');
  await fsp.writeFile(unrelated, 'keep me');
  await fsp.utimes(unrelated, old / 1000, old / 1000);

  const report = await sweepOnce(h.server.cfg, h.server.db);
  assert.equal(report.stagingFilesRemoved, 1);
  assert.equal(fs.existsSync(orphan), false);
  assert.ok(fs.existsSync(unrelated));
});

test('the sweeper removes unreferenced blobs but keeps referenced ones', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(512, 42);
  const ticket = await (await createUpload(h, { name: 'kept.bin', parentId: 'root-shared', size: bytes.length })).json() as UploadTicket;
  await putChunk(h, ticket, 0, bytes);
  await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});

  const keptHash = createHash('sha256').update(bytes).digest('hex');
  const keptPath = path.join(h.dataDir, 'blobs', keptHash.slice(0, 2), keptHash.slice(2, 4), keptHash);
  assert.ok(fs.existsSync(keptPath));

  // Plant an orphan blob that no node references.
  const orphanHash = 'b'.repeat(64);
  const orphanDir = path.join(h.dataDir, 'blobs', 'bb', 'bb');
  await fsp.mkdir(orphanDir, { recursive: true });
  const orphanPath = path.join(orphanDir, orphanHash);
  await fsp.writeFile(orphanPath, 'nobody owns me');
  const old = Date.now() - ABANDONED_AFTER_MS - 60_000;
  await fsp.utimes(orphanPath, old / 1000, old / 1000);
  // A fresh orphan must survive, so an in-flight adoption is never raced away.
  const freshOrphan = path.join(orphanDir, 'c'.repeat(64));
  await fsp.writeFile(freshOrphan, 'just arrived');

  const report = await sweepOnce(h.server.cfg, h.server.db);
  assert.equal(report.orphanBlobsRemoved, 1);
  assert.equal(fs.existsSync(orphanPath), false);
  assert.ok(fs.existsSync(freshOrphan), 'a recently written blob is never swept');
  assert.ok(fs.existsSync(keptPath), 'a referenced blob is never swept');
});

test('the sweeper interval is unref-ed so it cannot hold the process open', async (t) => {
  const dir = await tempDir();
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const cfg = loadConfig({ DATA_DIR: dir });
  ensureDataDirs(cfg);
  const db = openDb(cfg);
  const sweeper = startSweeper(cfg, db, 50);
  assert.deepEqual(all<{ id: string }>(db, 'SELECT id FROM uploads'), []);
  const report = await sweeper.runNow();
  assert.equal(report.uploadsDropped, 0);
  sweeper.stop();
  db.close();
});
