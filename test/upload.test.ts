/**
 * The chunked upload protocol: out-of-order chunks, resume after a drop, and
 * every way a lying `size` could try to overrun something.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  ADMIN,
  ALICE,
  BOB,
  createUpload,
  fillBytes,
  makeHarness,
  putChunk,
  uploadFile,
  type UploadTicket,
} from './_harness.ts';
import type { CompleteUploadResponse, MeDTO, NodeDTO } from '../src/types.ts';

const CHUNK = 64 * 1024;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('chunks may arrive out of order and in parallel', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(CHUNK * 3 + 1234);
  const created = await createUpload(h, { name: 'ooo.bin', parentId: 'root-shared', size: bytes.length });
  assert.equal(created.status, 201);
  const ticket = await created.json() as UploadTicket;
  assert.equal(ticket.chunkSize, CHUNK);
  assert.equal(ticket.chunkCount, 4);

  // Reverse order, all three middle chunks concurrently.
  await Promise.all([3, 2, 1].map((i) => putChunk(h, ticket, i, bytes)));
  const partial = await h.getJson<UploadTicket>(`/api/uploads/${ticket.uploadId}`);
  assert.deepEqual(partial.received, [1, 2, 3]);

  assert.equal((await putChunk(h, ticket, 0, bytes)).status, 200);

  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(done.status, 201);
  const payload = await done.json() as CompleteUploadResponse;
  assert.equal(payload.node.size, bytes.length);

  const dl = await h.req(`/api/nodes/${payload.node.id}/download`);
  const got = new Uint8Array(await dl.arrayBuffer());
  assert.equal(sha256(got), sha256(bytes), 'downloaded bytes must match what was uploaded');
});

test('a dropped connection resumes from the server-held mask', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(CHUNK * 5);
  const ticket = await (await createUpload(h, { name: 'resume.bin', parentId: 'root-shared', size: bytes.length })).json() as UploadTicket;
  assert.equal(ticket.chunkCount, 5);

  // The client gets through two chunks and then the tab dies.
  await putChunk(h, ticket, 0, bytes);
  await putChunk(h, ticket, 3, bytes);

  // A fresh client asks what the server already holds.
  const resumed = await h.getJson<UploadTicket>(`/api/uploads/${ticket.uploadId}`);
  assert.deepEqual(resumed.received, [0, 3]);
  assert.equal(resumed.chunkCount, 5);

  // Completing early must fail rather than produce a truncated file.
  const early = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(early.status, 400);
  assert.match((await early.json() as { error: { message: string } }).error.message, /incomplete/);

  const missing = [...Array(resumed.chunkCount).keys()].filter((i) => !resumed.received.includes(i));
  assert.deepEqual(missing, [1, 2, 4]);
  for (const i of missing) assert.equal((await putChunk(h, resumed, i, bytes)).status, 200);

  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(done.status, 201);
  const node = (await done.json() as CompleteUploadResponse).node;
  const got = new Uint8Array(await (await h.req(`/api/nodes/${node.id}/download`)).arrayBuffer());
  assert.equal(sha256(got), sha256(bytes));
});

test('re-sending a chunk is idempotent', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(CHUNK + 10);
  const ticket = await (await createUpload(h, { name: 'idem.bin', parentId: 'root-shared', size: bytes.length })).json() as UploadTicket;
  for (const i of [0, 0, 1, 1, 0]) assert.equal((await putChunk(h, ticket, i, bytes)).status, 200);
  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(done.status, 201);
  const node = (await done.json() as CompleteUploadResponse).node;
  const got = new Uint8Array(await (await h.req(`/api/nodes/${node.id}/download`)).arrayBuffer());
  assert.equal(sha256(got), sha256(bytes));
});

test('a chunk whose length disagrees with the declared size is rejected', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const ticket = await (await createUpload(h, { name: 'liar.bin', parentId: 'root-shared', size: 1000 })).json() as UploadTicket;
  assert.equal(ticket.chunkCount, 1);

  // Too many bytes: would overrun the staging file.
  const tooBig = await h.req(`/api/uploads/${ticket.uploadId}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: fillBytes(2000),
  });
  assert.equal(tooBig.status, 413);

  // Too few bytes: would leave a hole.
  const tooSmall = await h.req(`/api/uploads/${ticket.uploadId}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: fillBytes(999),
  });
  assert.equal(tooSmall.status, 400);

  // An index past the declared chunk count has nowhere to go.
  const outOfRange = await h.req(`/api/uploads/${ticket.uploadId}/1`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: fillBytes(10),
  });
  assert.equal(outOfRange.status, 400);
});

test('complete refuses when the staged size disagrees with the declaration', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(5000);
  const ticket = await (await createUpload(h, { name: 'tampered.bin', parentId: 'root-shared', size: bytes.length })).json() as UploadTicket;
  assert.equal((await putChunk(h, ticket, 0, bytes)).status, 200);

  // Simulate the staging file being truncated underneath us.
  fs.truncateSync(path.join(h.dataDir, 'tmp', `${ticket.uploadId}.part`), 100);

  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(done.status, 400);
  assert.match((await done.json() as { error: { message: string } }).error.message, /does not match the declared/);
});

test('a declared size over MAX_FILE_SIZE is refused before anything is staged', async (t) => {
  const h = await makeHarness({ MAX_FILE_SIZE: '1MiB' });
  t.after(() => h.close());

  const res = await createUpload(h, { name: 'huge.bin', parentId: 'root-shared', size: 2 * 1024 * 1024 });
  assert.equal(res.status, 413);
  assert.equal((await res.json() as { error: { code: string } }).error.code, 'too_large');
  assert.deepEqual(fs.readdirSync(path.join(h.dataDir, 'tmp')), []);
});

test('a declared size over the per-user quota is refused', async (t) => {
  const h = await makeHarness({ PER_USER_QUOTA_BYTES: '200000' });
  t.after(() => h.close());

  await uploadFile(h, { name: 'first.bin', parentId: 'root-shared', bytes: fillBytes(150000) });
  const me = await h.getJson<MeDTO>('/api/me');
  assert.equal(me.usage.bytes, 150000);
  assert.equal(me.usage.quotaBytes, 200000);

  const res = await createUpload(h, { name: 'second.bin', parentId: 'root-shared', size: 100000 });
  assert.equal(res.status, 413);
  assert.equal((await res.json() as { error: { code: string } }).error.code, 'quota_exceeded');

  // Bob's quota is his own.
  assert.equal((await createUpload(h, { name: 'bobs.bin', parentId: 'root-shared', size: 100000, email: BOB })).status, 201);
});

test('the disk guard refuses uploads below MIN_FREE_BYTES', async (t) => {
  const h = await makeHarness({ MIN_FREE_BYTES: '1024GiB' });
  t.after(() => h.close());

  const res = await createUpload(h, { name: 'nospace.bin', parentId: 'root-shared', size: 10 });
  assert.equal(res.status, 507);
  assert.equal((await res.json() as { error: { code: string } }).error.code, 'insufficient_storage');
});

/* ---------- server-wide storage cap and the shared-volume disk guard ---------- */

function errorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

test('the server-wide storage cap counts every user, not just the uploader', async (t) => {
  const h = await makeHarness({ STORAGE_QUOTA_BYTES: '200000' });
  t.after(() => h.close());

  // Bob fills most of the server; Alice has stored nothing herself.
  await uploadFile(h, { name: 'bobs.bin', parentId: 'root-shared', bytes: fillBytes(150000), email: BOB });

  const res = await createUpload(h, { name: 'alices.bin', parentId: 'root-shared', size: 60000 });
  assert.equal(res.status, 507);
  assert.equal(errorCode(await res.json()), 'storage_full');
  assert.deepEqual(fs.readdirSync(path.join(h.dataDir, 'tmp')), [], 'a refused upload must not leave a staging file');

  // Exactly filling the cap is allowed.
  assert.equal((await createUpload(h, { name: 'fits.bin', parentId: 'root-shared', size: 50000 })).status, 201);
});

test('deduplicated copies still count against the storage cap', async (t) => {
  const h = await makeHarness({ STORAGE_QUOTA_BYTES: '250000' });
  t.after(() => h.close());

  const bytes = fillBytes(100000, 3);
  await uploadFile(h, { name: 'one.bin', parentId: 'root-shared', bytes });
  await uploadFile(h, { name: 'two.bin', parentId: 'root-shared', bytes, email: BOB });

  const res = await createUpload(h, { name: 'three.bin', parentId: 'root-shared', size: 60000 });
  assert.equal(res.status, 507);
  assert.equal(errorCode(await res.json()), 'storage_full');
});

test('in-flight uploads reserve their full size against the storage cap', async (t) => {
  const h = await makeHarness({ STORAGE_QUOTA_BYTES: '200000' });
  t.after(() => h.close());

  // Started, not a byte sent: still holds its whole declared size.
  const started = await createUpload(h, { name: 'pending.bin', parentId: 'root-shared', size: 150000 });
  assert.equal(started.status, 201);
  const ticket = await started.json() as UploadTicket;

  const res = await createUpload(h, { name: 'late.bin', parentId: 'root-shared', size: 60000, email: BOB });
  assert.equal(res.status, 507);
  assert.equal(errorCode(await res.json()), 'storage_full');

  // Cancelling releases the reservation.
  assert.equal((await h.del(`/api/uploads/${ticket.uploadId}`)).status, 204);
  assert.equal((await createUpload(h, { name: 'late.bin', parentId: 'root-shared', size: 60000, email: BOB })).status, 201);
});

test('/me reports server storage to admins only', async (t) => {
  const h = await makeHarness({ STORAGE_QUOTA_BYTES: '1MiB' });
  t.after(() => h.close());

  await uploadFile(h, { name: 'a.bin', parentId: 'root-shared', bytes: fillBytes(1000) });
  await uploadFile(h, { name: 'b.bin', parentId: 'root-shared', bytes: fillBytes(2000, 9), email: BOB });

  const admin = await h.getJson<MeDTO>('/api/me', ADMIN);
  assert.equal(admin.isAdmin, true);
  assert.deepEqual(admin.storage, { usedBytes: 3000, quotaBytes: 1024 * 1024 });

  const alice = await h.getJson<MeDTO>('/api/me');
  assert.equal(alice.isAdmin, false);
  assert.equal(alice.storage, null);
});

test('/me reports a null storage cap to admins when none is set', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const admin = await h.getJson<MeDTO>('/api/me', ADMIN);
  assert.deepEqual(admin.storage, { usedBytes: 0, quotaBytes: null });
});

test('concurrent upload starts cannot jointly overcommit free space', async (t) => {
  const floor = 100000;
  const h = await makeHarness({ MIN_FREE_BYTES: String(floor) });
  t.after(() => h.close());
  // Room above the floor for one 100 000-byte upload, not two.
  h.server.ctx.freeSpace = () => ({ freeBytes: floor + 150000, totalBytes: 10 * floor });

  const results = await Promise.all([
    createUpload(h, { name: 'one.bin', parentId: 'root-shared', size: 100000 }),
    createUpload(h, { name: 'two.bin', parentId: 'root-shared', size: 100000, email: BOB }),
  ]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 507]);
  const refused = results.find((r) => r.status === 507)!;
  assert.equal(errorCode(await refused.json()), 'insufficient_storage');
});

test('a chunk is refused while free space is below the floor, and the upload resumes after', async (t) => {
  const floor = 1024 * 1024;
  const h = await makeHarness({ MIN_FREE_BYTES: String(floor) });
  t.after(() => h.close());
  let free = 100 * floor;
  h.server.ctx.freeSpace = () => ({ freeBytes: free, totalBytes: 1000 * floor });

  const bytes = fillBytes(CHUNK * 2, 5);
  const created = await createUpload(h, { name: 'squeezed.bin', parentId: 'root-shared', size: bytes.length });
  assert.equal(created.status, 201);
  const ticket = await created.json() as UploadTicket;
  assert.equal((await putChunk(h, ticket, 0, bytes)).status, 200);

  // Another tenant of the volume eats the headroom mid-upload.
  free = floor + CHUNK - 1;
  const refused = await putChunk(h, ticket, 1, bytes);
  assert.equal(refused.status, 507);
  assert.equal(errorCode(await refused.json()), 'insufficient_storage');

  const status = await h.getJson<UploadTicket>(`/api/uploads/${ticket.uploadId}`);
  assert.deepEqual(status.received, [0], 'the refused chunk must not be marked received');
  assert.ok(fs.existsSync(path.join(h.dataDir, 'tmp', `${ticket.uploadId}.part`)), 'staging must survive for a resume');

  free = 100 * floor;
  assert.equal((await putChunk(h, ticket, 1, bytes)).status, 200);
  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(done.status, 201);
  const dl = await h.req(`/api/nodes/${(await done.json() as CompleteUploadResponse).node.id}/download`);
  assert.equal(sha256(new Uint8Array(await dl.arrayBuffer())), sha256(bytes));
});

test('identical bytes are stored once and reported as deduplicated', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(3000, 11);
  const first = await createUpload(h, { name: 'a.bin', parentId: 'root-shared', size: bytes.length });
  const t1 = await first.json() as UploadTicket;
  await putChunk(h, t1, 0, bytes);
  const r1 = await (await h.postJson(`/api/uploads/${t1.uploadId}/complete`, {})).json() as CompleteUploadResponse;
  assert.equal(r1.deduplicated, false);

  const t2 = await (await createUpload(h, { name: 'b.bin', parentId: 'root-shared', size: bytes.length, email: BOB })).json() as UploadTicket;
  await putChunk(h, t2, 0, bytes, BOB);
  const r2 = await (await h.postJson(`/api/uploads/${t2.uploadId}/complete`, {}, BOB)).json() as CompleteUploadResponse;
  assert.equal(r2.deduplicated, true);

  const hash = sha256(bytes);
  const blob = path.join(h.dataDir, 'blobs', hash.slice(0, 2), hash.slice(2, 4), hash);
  assert.equal(fs.statSync(blob).size, bytes.length);

  // Deleting one node must not take the other's bytes with it.
  assert.equal((await h.del(`/api/nodes/${r1.node.id}`)).status, 204);
  assert.ok(fs.existsSync(blob), 'the blob is still referenced by the second node');
  assert.equal((await h.req(`/api/nodes/${r2.node.id}/download`, {}, BOB)).status, 200);

  assert.equal((await h.del(`/api/nodes/${r2.node.id}`, BOB)).status, 204);
  assert.equal(fs.existsSync(blob), false, 'the blob is unlinked once the refcount hits zero');
});

test('a zero-byte file needs no chunks', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const ticket = await (await createUpload(h, { name: 'empty.txt', parentId: 'root-shared', size: 0 })).json() as UploadTicket;
  assert.equal(ticket.chunkCount, 0);
  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {});
  assert.equal(done.status, 201);
  const node = (await done.json() as CompleteUploadResponse).node;
  assert.equal(node.size, 0);
  const dl = await h.req(`/api/nodes/${node.id}/download`);
  assert.equal(dl.status, 200);
  assert.equal((await dl.arrayBuffer()).byteLength, 0);
});

test('an upload belongs to its creator alone', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(1000);
  const ticket = await (await createUpload(h, { name: 'mine.bin', parentId: 'root-shared', size: bytes.length })).json() as UploadTicket;

  assert.equal((await putChunk(h, ticket, 0, bytes, BOB)).status, 404);
  assert.equal((await h.req(`/api/uploads/${ticket.uploadId}`, {}, BOB)).status, 404);
  assert.equal((await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {}, BOB)).status, 404);
  assert.equal((await h.del(`/api/uploads/${ticket.uploadId}`, BOB)).status, 404);

  assert.equal((await h.req(`/api/uploads/${ticket.uploadId}`, {}, ALICE)).status, 200);
});

test('aborting an upload removes its staging file', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const ticket = await (await createUpload(h, { name: 'abort.bin', parentId: 'root-shared', size: 4096 })).json() as UploadTicket;
  const staging = path.join(h.dataDir, 'tmp', `${ticket.uploadId}.part`);
  assert.ok(fs.existsSync(staging));

  assert.equal((await h.del(`/api/uploads/${ticket.uploadId}`)).status, 204);
  assert.equal(fs.existsSync(staging), false);
  assert.equal((await h.req(`/api/uploads/${ticket.uploadId}`)).status, 404);
});

test('the in-flight upload count is capped per user', async (t) => {
  const h = await makeHarness({ MAX_INFLIGHT_UPLOADS: '2' });
  t.after(() => h.close());

  assert.equal((await createUpload(h, { name: 'u1.bin', parentId: 'root-shared', size: 10 })).status, 201);
  assert.equal((await createUpload(h, { name: 'u2.bin', parentId: 'root-shared', size: 10 })).status, 201);
  const third = await createUpload(h, { name: 'u3.bin', parentId: 'root-shared', size: 10 });
  assert.equal(third.status, 429);
  // Bob is unaffected.
  assert.equal((await createUpload(h, { name: 'u4.bin', parentId: 'root-shared', size: 10, email: BOB })).status, 201);
});

test('duplicate names in the same folder are a conflict, not an overwrite', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  await uploadFile(h, { name: 'dup.bin', parentId: 'root-shared', bytes: fillBytes(10) });
  assert.equal((await createUpload(h, { name: 'dup.bin', parentId: 'root-shared', size: 10 })).status, 409);
  assert.equal((await h.postJson('/api/nodes', { name: 'dup.bin', parentId: 'root-shared' })).status, 409);

  // The same name in a different folder is fine.
  const folder = await (await h.postJson('/api/nodes', { name: 'Sub', parentId: 'root-shared' })).json() as NodeDTO;
  assert.equal((await createUpload(h, { name: 'dup.bin', parentId: folder.id, size: 10 })).status, 201);
});

test('uploading into a folder you cannot write is refused', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bobHome = (await h.getJson<MeDTO>('/api/me', BOB)).roots.find((r) => r.kind === 'home');
  assert.ok(bobHome);
  assert.equal((await createUpload(h, { name: 'sneaky.bin', parentId: bobHome.id, size: 10, email: ALICE })).status, 404);

  // Uploading into a file rather than a folder is invalid.
  const file = await uploadFile(h, { name: 'target.bin', parentId: 'root-shared', bytes: fillBytes(10) });
  assert.equal((await createUpload(h, { name: 'x.bin', parentId: file.id, size: 10 })).status, 400);
});

test('a negative or non-integer size is rejected', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  for (const size of [-1, 1.5, Number.NaN, Number.MAX_VALUE]) {
    const res = await h.postJson('/api/uploads', { name: 'bad.bin', parentId: 'root-shared', size });
    assert.equal(res.status, 400, `size ${String(size)} must be rejected`);
  }
  assert.equal((await h.postJson('/api/uploads', { name: 'bad.bin', parentId: 'root-shared', size: '100' })).status, 400);
});
