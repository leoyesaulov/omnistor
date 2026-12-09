/**
 * The unauthenticated surface: expiry, the transactional download counter
 * under concurrency, revocation, and the content-safety headers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALICE, BOB, fillBytes, makeHarness, uploadFile, type Harness } from './_harness.ts';
import { run } from '../src/db.ts';
import type { MeDTO, ShareDTO } from '../src/types.ts';

async function share(h: Harness, nodeId: string, body: Record<string, unknown> = {}, email?: string): Promise<ShareDTO> {
  const res = await h.postJson('/api/shares', { nodeId, ...body }, email);
  assert.equal(res.status, 201, `share creation failed: ${res.status}`);
  return await res.json() as ShareDTO;
}

test('a share link works with no identity at all and returns the bytes', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(4096, 3);
  const node = await uploadFile(h, { name: 'public.bin', parentId: 'root-shared', bytes });
  const s = await share(h, node.id);

  assert.equal(s.url, `http://omnistor.test/s/${s.token}`);
  assert.equal(s.token.length, 43, 'a 32-byte base64url token is 43 characters');
  assert.match(s.token, /^[A-Za-z0-9_-]+$/);

  const landing = await h.anon(`/s/${s.token}`);
  assert.equal(landing.status, 200);
  assert.match(landing.headers.get('content-type') ?? '', /text\/html/);
  assert.match(landing.headers.get('cache-control') ?? '', /no-store/);

  const dl = await h.anon(`/s/${s.token}/dl`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.match(dl.headers.get('cache-control') ?? '', /no-store/);
  assert.equal(dl.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await dl.arrayBuffer()).byteLength, bytes.length);
});

test('the landing page HTML-escapes the filename and carries no script', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const hostile = 'a"><img src=x onerror=alert(1)>.txt';
  const node = await uploadFile(h, { name: hostile, parentId: 'root-shared', bytes: fillBytes(10) });
  const s = await share(h, node.id);

  const html = await (await h.anon(`/s/${s.token}`)).text();
  assert.ok(!html.includes('<img'), 'the raw tag must not survive');
  assert.ok(html.includes('a&quot;&gt;&lt;img src=x onerror=alert(1)&gt;.txt'));
  assert.ok(!/<script/i.test(html), 'the landing page has no scripts of its own either');
  assert.match(
    (await h.anon(`/s/${s.token}`)).headers.get('content-security-policy') ?? '',
    /default-src 'none'/,
  );
});

test('an uploaded HTML file still downloads as an attachment, never as text/html', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const payload = new TextEncoder().encode('<html><script>alert(document.cookie)</script></html>');
  const node = await uploadFile(h, { name: 'cute-cat.html', parentId: 'root-shared', bytes: payload, mime: 'text/html' });

  for (const res of [
    await h.req(`/api/nodes/${node.id}/download`),
    await h.anon(`/s/${(await share(h, node.id)).token}/dl`),
  ]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    await res.arrayBuffer();
  }
});

test('a filename containing a double quote cannot inject a header', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'in"voice.pdf', parentId: 'root-shared', bytes: fillBytes(10) });
  const res = await h.req(`/api/nodes/${node.id}/download`);
  const cd = res.headers.get('content-disposition') ?? '';
  await res.arrayBuffer();

  assert.equal(cd, `attachment; filename="in_voice.pdf"; filename*=UTF-8''in_voice.pdf`);
  assert.equal(cd.split('"').length - 1, 2, 'exactly one quoted-string, so no escape hatch');
  assert.ok(!cd.includes('\r') && !cd.includes('\n'));
});

test('max_downloads is enforced exactly once under concurrent requests', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'onetime.bin', parentId: 'root-shared', bytes: fillBytes(2048) });
  const s = await share(h, node.id, { maxDownloads: 1 });

  const results = await Promise.all(
    Array.from({ length: 8 }, () => h.anon(`/s/${s.token}/dl`).then(async (r) => {
      await r.arrayBuffer();
      return r.status;
    })),
  );
  assert.equal(results.filter((x) => x === 200).length, 1, `exactly one download may succeed, got ${results.join(',')}`);
  assert.equal(results.filter((x) => x === 410).length, 7);

  // The landing page reports the link as gone too.
  assert.equal((await h.anon(`/s/${s.token}`)).status, 410);

  const mine = await h.getJson<ShareDTO[]>('/api/shares');
  assert.equal(mine[0]?.downloadCount, 1, 'the counter never overshoots the limit');
});

test('a larger max_downloads is consumed one request at a time', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'threeshot.bin', parentId: 'root-shared', bytes: fillBytes(64) });
  const s = await share(h, node.id, { maxDownloads: 3 });

  const results = await Promise.all(
    Array.from({ length: 10 }, () => h.anon(`/s/${s.token}/dl`).then(async (r) => {
      await r.arrayBuffer();
      return r.status;
    })),
  );
  assert.equal(results.filter((x) => x === 200).length, 3);
  assert.equal(results.filter((x) => x === 410).length, 7);
});

test('a HEAD request does not consume a download', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'headcheck.bin', parentId: 'root-shared', bytes: fillBytes(100) });
  const s = await share(h, node.id, { maxDownloads: 1 });

  const head = await h.anon(`/s/${s.token}/dl`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '100');

  assert.equal((await h.getJson<ShareDTO[]>('/api/shares'))[0]?.downloadCount, 0);
  const dl = await h.anon(`/s/${s.token}/dl`);
  assert.equal(dl.status, 200);
  await dl.arrayBuffer();
  assert.equal((await h.anon(`/s/${s.token}/dl`, { method: 'HEAD' })).status, 410);
});

test('a Range request counts as one download and serves a partial body', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bytes = fillBytes(5000, 9);
  const node = await uploadFile(h, { name: 'ranged.bin', parentId: 'root-shared', bytes });
  const s = await share(h, node.id);

  const res = await h.anon(`/s/${s.token}/dl`, { headers: { range: 'bytes=100-199' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 100-199/5000');
  const got = new Uint8Array(await res.arrayBuffer());
  assert.equal(got.length, 100);
  assert.deepEqual([...got], [...bytes.slice(100, 200)]);
  assert.equal((await h.getJson<ShareDTO[]>('/api/shares'))[0]?.downloadCount, 1);

  const bad = await h.anon(`/s/${s.token}/dl`, { headers: { range: 'bytes=99999-' } });
  assert.equal(bad.status, 416);
  await bad.arrayBuffer();
});

test('an expired share is gone, not merely unlisted', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'expiring.bin', parentId: 'root-shared', bytes: fillBytes(64) });
  const s = await share(h, node.id, { expiresIn: 3600 });
  assert.ok(s.expiresAt !== null && s.expiresAt > Date.now());
  assert.equal((await h.anon(`/s/${s.token}`)).status, 200);

  // Reach into the database rather than sleeping an hour.
  run(h.server.db, 'UPDATE shares SET expires_at = ? WHERE token = ?', [Date.now() - 1000, s.token]);

  assert.equal((await h.anon(`/s/${s.token}`)).status, 410);
  assert.equal((await h.anon(`/s/${s.token}/dl`)).status, 410);
  assert.equal((await h.anon(`/s/${s.token}/dl`, { method: 'HEAD' })).status, 410);
});

test('revoking a share kills the link immediately with a 404', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'revoke.bin', parentId: 'root-shared', bytes: fillBytes(64) });
  const s = await share(h, node.id);
  assert.equal((await h.anon(`/s/${s.token}/dl`)).status, 200);

  assert.equal((await h.del(`/api/shares/${s.token}`)).status, 204);
  assert.equal((await h.anon(`/s/${s.token}`)).status, 404);
  assert.equal((await h.anon(`/s/${s.token}/dl`)).status, 404);
  assert.deepEqual(await h.getJson<ShareDTO[]>('/api/shares'), []);
});

test('deleting the node cascades the share away', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'cascade.bin', parentId: 'root-shared', bytes: fillBytes(64) });
  const s = await share(h, node.id);
  assert.equal((await h.del(`/api/nodes/${node.id}`)).status, 204);

  assert.equal((await h.anon(`/s/${s.token}`)).status, 404);
  assert.deepEqual(await h.getJson<ShareDTO[]>('/api/shares'), []);
});

test('only the creator or an admin may revoke a share', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'whose.bin', parentId: 'root-shared', bytes: fillBytes(64) });
  const s = await share(h, node.id, {}, ALICE);

  assert.equal((await h.del(`/api/shares/${s.token}`, BOB)).status, 403);
  assert.deepEqual(await h.getJson<ShareDTO[]>('/api/shares', BOB), [], 'Bob sees only his own shares');
  assert.equal((await h.del(`/api/shares/${s.token}`, ALICE)).status, 204);
});

test('a share cannot be created for something you cannot read', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const bobHome = (await h.getJson<MeDTO>('/api/me', BOB)).roots.find((r) => r.kind === 'home');
  assert.ok(bobHome);
  const secret = await uploadFile(h, { name: 'secret.bin', parentId: bobHome.id, bytes: fillBytes(64), email: BOB });

  assert.equal((await h.postJson('/api/shares', { nodeId: secret.id }, ALICE)).status, 404);
  assert.equal((await h.postJson('/api/shares', { nodeId: secret.id }, BOB)).status, 201);
});

test('folders cannot be shared in this version', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  assert.equal((await h.postJson('/api/shares', { nodeId: 'root-shared' })).status, 400);
  const folder = await (await h.postJson('/api/nodes', { name: 'Box', parentId: 'root-shared' })).json() as { id: string };
  assert.equal((await h.postJson('/api/shares', { nodeId: folder.id })).status, 400);
});

test('a malformed or unknown share token is a flat 404', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  for (const token of ['short', 'A'.repeat(43), '../../etc/passwd', '%2e%2e%2fomnistor.db', 'a'.repeat(200)]) {
    const res = await h.anon(`/s/${encodeURIComponent(token)}`);
    assert.equal(res.status, 404, `token ${token}`);
    const dl = await h.anon(`/s/${encodeURIComponent(token)}/dl`);
    assert.equal(dl.status, 404, `token ${token} /dl`);
  }
});

test('the public router never requires or reads an identity', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'noauth.bin', parentId: 'root-shared', bytes: fillBytes(32) });
  const s = await share(h, node.id);

  // A bogus Access assertion and a non-allowlisted dev email are both ignored.
  const res = await h.anon(`/s/${s.token}/dl`, {
    headers: {
      'Cf-Access-Jwt-Assertion': 'not.a.token',
      'X-Dev-Email': 'stranger@example.com',
    },
  });
  assert.equal(res.status, 200);
  await res.arrayBuffer();

  // Meanwhile the API still refuses that identity.
  assert.equal((await h.req('/api/me', {}, 'stranger@example.com')).status, 403);
});

test('expiresIn and maxDownloads are validated', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const node = await uploadFile(h, { name: 'validate.bin', parentId: 'root-shared', bytes: fillBytes(16) });
  for (const body of [{ expiresIn: 0 }, { expiresIn: -5 }, { expiresIn: 1.5 }, { maxDownloads: 0 }, { maxDownloads: '3' }]) {
    const res = await h.postJson('/api/shares', { nodeId: node.id, ...body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  // null means "no limit" and is accepted.
  assert.equal((await h.postJson('/api/shares', { nodeId: node.id, expiresIn: null, maxDownloads: null })).status, 201);
});
