/**
 * The CSRF guard. Both ingresses hand the app an ambient credential — Access
 * converts its cookie into the JWT header at the edge, the LAN path carries a
 * session cookie — so a cross-site request arrives already authenticated and
 * `bodyTypeGuard` is the only thing standing between it and a mutation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, ALICE, type Harness } from './_harness.ts';

const SHARED = 'root-shared';

test('POST with no content-type is refused', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  // The regression this exists for: a cross-origin
  // `fetch(url, {method:'POST', mode:'no-cors'})` sends no content-type and
  // needs no preflight, so an empty one passing made every bodyless POST
  // reachable cross-site.
  const res = await h.req('/api/nodes', { method: 'POST' });
  assert.equal(res.status, 415);
});

test('POST /api/uploads/:id/complete cannot be driven as a simple request', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  const created = await h.postJson('/api/uploads', {
    name: 'victim.bin', parentId: SHARED, size: 10, mime: null,
  });
  assert.equal(created.status, 201);
  const { uploadId } = await created.json() as { uploadId: string };

  // This endpoint reads no body at all, which is exactly why an absent
  // content-type must not be a way in.
  const res = await h.req(`/api/uploads/${uploadId}/complete`, { method: 'POST' });
  assert.equal(res.status, 415);
});

test('a content-type outside the allowlist is refused', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  for (const ct of ['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded']) {
    const res = await h.req('/api/nodes', {
      method: 'POST',
      headers: { 'content-type': ct },
      body: 'x',
    });
    assert.equal(res.status, 415, `content-type ${ct} must be refused`);
  }
});

test('DELETE may still omit a content-type', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  // Deliberate: DELETE can never be a cross-origin simple request, so a
  // forged one always faces a preflight we never answer. The client and the
  // harness both rely on being able to omit the header.
  const created = await h.postJson('/api/nodes', { name: 'doomed', parentId: SHARED });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };

  assert.equal((await h.del(`/api/nodes/${id}`)).status, 204);
});

test('an untrusted Origin is refused, a served one is accepted', async (t) => {
  const h = await makeHarness({ PUBLIC_BASE_URL: 'https://cloud.example.test' });
  t.after(() => h.close());

  const attempt = (origin: string): Promise<Response> => h.req('/api/nodes', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ name: `f-${origin.length}`, parentId: SHARED }),
  });

  assert.equal((await attempt('https://evil.example')).status, 403);
  assert.equal((await attempt('https://cloud.example.test')).status, 201);
});

test('the LAN origin is trusted once LAN_BASE_URL is set', async (t) => {
  const h = await makeHarness({
    PUBLIC_BASE_URL: 'https://cloud.example.test',
    LAN_BASE_URL: 'https://lan.example.test',
  });
  t.after(() => h.close());

  const res = await h.req('/api/nodes', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://lan.example.test' },
    body: JSON.stringify({ name: 'from-lan', parentId: SHARED }),
  });
  assert.equal(res.status, 201);
});

test('an explicit cross-site Sec-Fetch-Site is refused on reads too', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  // Not just mutations: a cross-site GET of a download URL leaks a file.
  const res = await h.req('/api/me', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(res.status, 403);
});

test('a mutating request proving nothing about its origin fails closed', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  // Neither Origin nor Sec-Fetch-Site. `reqRaw` is identified, so this is the
  // guard refusing on its own, not an auth failure — and the guard is mounted
  // ahead of requireAuth precisely so it answers first.
  const res = await h.reqRaw('/api/nodes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'forged', parentId: SHARED }),
  }, ALICE);
  assert.equal(res.status, 403);
});

test('a read with neither signal is still allowed', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  // A plain curl GET of a download URL is legitimate; only mutations fail closed.
  assert.equal((await h.reqRaw('/api/me')).status, 200);
});

test('a LAN origin on a non-standard port is trusted only if the port is configured', async (t) => {
  // The browser puts the port in Origin, so LAN_BASE_URL must carry it too.
  // Deriving the origin from the hostname alone would 403 every mutation on a
  // deployment that publishes 8443 instead of 443.
  const withPort = await makeHarness({
    PUBLIC_BASE_URL: 'https://cloud.example.test',
    LAN_BASE_URL: 'https://lan.example.test:8443',
  });
  t.after(() => withPort.close());

  const post = (h: Harness, origin: string, name: string): Promise<Response> => h.req('/api/nodes', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ name, parentId: SHARED }),
  });

  assert.equal((await post(withPort, 'https://lan.example.test:8443', 'ported-ok')).status, 201);
  // The portless spelling is a different origin, and must not be trusted.
  assert.equal((await post(withPort, 'https://lan.example.test', 'portless')).status, 403);

  const withoutPort = await makeHarness({
    PUBLIC_BASE_URL: 'https://cloud.example.test',
    LAN_BASE_URL: 'https://lan.example.test',
  });
  t.after(() => withoutPort.close());
  assert.equal((await post(withoutPort, 'https://lan.example.test:8443', 'ported-bad')).status, 403);
});
