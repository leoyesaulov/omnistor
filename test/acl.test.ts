/**
 * Authorization isolation, in both directions, through the real HTTP surface.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, ALICE, BOB, fillBytes, makeHarness, uploadFile, type Harness } from './_harness.ts';
import type { MeDTO, NodeDTO } from '../src/types.ts';

interface Listing { node: NodeDTO; children: NodeDTO[]; canWrite: boolean; breadcrumbs: { id: string }[] }

async function homeOf(h: Harness, email: string): Promise<string> {
  const me = await h.getJson<MeDTO>('/api/me', email);
  const home = me.roots.find((r) => r.kind === 'home');
  assert.ok(home, 'every user has a home root');
  return home.id;
}

test('a user home root is visible to its owner only', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const aliceHome = await homeOf(h, ALICE);
  const bobHome = await homeOf(h, BOB);
  assert.notEqual(aliceHome, bobHome);

  assert.equal((await h.req(`/api/nodes/${bobHome}/children`, {}, ALICE)).status, 404);
  assert.equal((await h.req(`/api/nodes/${aliceHome}/children`, {}, BOB)).status, 404);
  assert.equal((await h.req(`/api/nodes/${bobHome}/children`, {}, BOB)).status, 200);
});

test('an admin cannot read another user private home either', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bobHome = await homeOf(h, BOB);
  const secret = await uploadFile(h, { name: 'diary.txt', parentId: bobHome, bytes: fillBytes(64), email: BOB });

  const me = await h.getJson<MeDTO>('/api/me', ADMIN);
  assert.equal(me.isAdmin, true, 'ADMIN_EMAILS must make this caller an admin');

  assert.equal((await h.req(`/api/nodes/${bobHome}/children`, {}, ADMIN)).status, 404);
  assert.equal((await h.req(`/api/nodes/${secret.id}/download`, {}, ADMIN)).status, 404);
  assert.equal((await h.del(`/api/nodes/${secret.id}`, ADMIN)).status, 404);
  assert.equal((await h.req(`/api/nodes/${secret.id}/download`, {}, BOB)).status, 200);
});

test('a private file never shows up in another user search results', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bobHome = await homeOf(h, BOB);
  await uploadFile(h, { name: 'needle-private.txt', parentId: bobHome, bytes: fillBytes(32), email: BOB });
  await uploadFile(h, { name: 'needle-shared.txt', parentId: 'root-shared', bytes: fillBytes(32), email: BOB });

  const bobHits = await h.getJson<NodeDTO[]>('/api/search?q=needle', BOB);
  assert.deepEqual(bobHits.map((n) => n.name).sort(), ['needle-private.txt', 'needle-shared.txt']);

  const aliceHits = await h.getJson<NodeDTO[]>('/api/search?q=needle', ALICE);
  assert.deepEqual(aliceHits.map((n) => n.name), ['needle-shared.txt']);
});

test('anyone may read and upload in shared, but only the owner or an admin may modify', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const file = await uploadFile(h, { name: 'alice-note.txt', parentId: 'root-shared', bytes: fillBytes(100), email: ALICE });

  // Bob can see and download it.
  const listing = await h.getJson<Listing>('/api/nodes/root-shared/children', BOB);
  assert.equal(listing.canWrite, true);
  assert.ok(listing.children.some((c) => c.id === file.id));
  assert.equal((await h.req(`/api/nodes/${file.id}/download`, {}, BOB)).status, 200);

  // ... but not rename, move or delete it.
  assert.equal((await h.patchJson(`/api/nodes/${file.id}`, { name: 'hijacked.txt' }, BOB)).status, 403);
  assert.equal((await h.del(`/api/nodes/${file.id}`, BOB)).status, 403);

  // The owner can.
  assert.equal((await h.patchJson(`/api/nodes/${file.id}`, { name: 'renamed.txt' }, ALICE)).status, 200);

  // And so can an admin.
  assert.equal((await h.del(`/api/nodes/${file.id}`, ADMIN)).status, 204);
  assert.equal((await h.req(`/api/nodes/${file.id}/download`, {}, ALICE)).status, 404);
});

test('a root folder cannot be renamed, moved or deleted', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const aliceHome = await homeOf(h, ALICE);
  for (const email of [ALICE, ADMIN]) {
    assert.equal((await h.patchJson('/api/nodes/root-shared', { name: 'Mine' }, email)).status, 403);
    assert.equal((await h.del('/api/nodes/root-shared', email)).status, 403);
  }
  assert.equal((await h.del(`/api/nodes/${aliceHome}`, ALICE)).status, 403);
});

test('a file moved from a private home into shared becomes readable, and vice versa', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const aliceHome = await homeOf(h, ALICE);
  const file = await uploadFile(h, { name: 'moving.bin', parentId: aliceHome, bytes: fillBytes(50), email: ALICE });
  assert.equal((await h.req(`/api/nodes/${file.id}/download`, {}, BOB)).status, 404);

  const moved = await h.patchJson(`/api/nodes/${file.id}`, { parentId: 'root-shared' }, ALICE);
  assert.equal(moved.status, 200);
  assert.equal((await moved.json() as NodeDTO).root, 'shared');
  assert.equal((await h.req(`/api/nodes/${file.id}/download`, {}, BOB)).status, 200);

  // Back into the private home: Bob loses access again.
  assert.equal((await h.patchJson(`/api/nodes/${file.id}`, { parentId: aliceHome }, ALICE)).status, 200);
  assert.equal((await h.req(`/api/nodes/${file.id}/download`, {}, BOB)).status, 404);
});

test('moving a subtree into another root rewrites root on every descendant', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const aliceHome = await homeOf(h, ALICE);
  const folder = await (await h.postJson('/api/nodes', { name: 'Trip', parentId: aliceHome })).json() as NodeDTO;
  const inner = await (await h.postJson('/api/nodes', { name: 'Day1', parentId: folder.id })).json() as NodeDTO;
  const leaf = await uploadFile(h, { name: 'photo.bin', parentId: inner.id, bytes: fillBytes(20) });

  assert.equal((await h.req(`/api/nodes/${leaf.id}/download`, {}, BOB)).status, 404);
  assert.equal((await h.patchJson(`/api/nodes/${folder.id}`, { parentId: 'root-shared' })).status, 200);

  const after = await h.getJson<Listing>(`/api/nodes/${inner.id}/children`, BOB);
  assert.equal(after.node.root, 'shared');
  assert.equal((await h.req(`/api/nodes/${leaf.id}/download`, {}, BOB)).status, 200);
});

test('a non-allowlisted identity is refused everywhere', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  for (const path of ['/api/me', '/api/nodes/root-shared/children', '/api/shares']) {
    const res = await h.req(path, {}, 'stranger@example.com');
    assert.equal(res.status, 403, path);
  }
});

test('unknown or malformed node ids never reveal whether they exist', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  assert.equal((await h.req('/api/nodes/root-u9999/children')).status, 404);
  assert.equal((await h.req('/api/nodes/00000000-0000-4000-8000-000000000000/children')).status, 404);
  assert.equal((await h.req('/api/nodes/not-an-id/children')).status, 400);
});
