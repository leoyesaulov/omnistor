/**
 * The LAN credential end to end: enrol, claim, authenticate, revoke.
 *
 * These harnesses deliberately run with no dev bypass and no Access, which is
 * the only configuration where the cookie path is the *only* way in — so a
 * passing request here proves the session actually authenticated something
 * rather than riding on the bypass.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, type Harness, ALICE, BOB } from './_harness.ts';
import { ensureUser, run } from '../src/db.ts';
import { SESSION_COOKIE, mintEnrollment, newLanToken, parseCookie } from '../src/lan.ts';
import type { LanSessionDTO, MeDTO } from '../src/types.ts';

const LAN = 'https://lan.example.test';

function lanHarness(overrides: Record<string, string | undefined> = {}): Promise<Harness> {
  return makeHarness({
    DEV_BYPASS_EMAIL: undefined,
    LAN_BASE_URL: LAN,
    PUBLIC_BASE_URL: 'https://cloud.example.test',
    ALLOWED_EMAILS: [ALICE, BOB].join(','),
    ...overrides,
  });
}

/** Mints a handoff the way `POST /api/lan/sessions` would, for a known user. */
function enrol(h: Harness, email: string): string {
  const user = ensureUser(h.server.db, email, email.split('@')[0] ?? email, false);
  return mintEnrollment(h.server.db, Number(user.id), Date.now());
}

async function claim(h: Harness, token: string): Promise<Response> {
  return h.anon(`/lan/claim?t=${token}`, { redirect: 'manual' });
}

function cookieFrom(res: Response): string {
  const set = res.headers.getSetCookie();
  assert.equal(set.length, 1, 'claim must set exactly one cookie');
  const token = parseCookie(set[0]!, SESSION_COOKIE);
  assert.ok(token !== null, `expected a ${SESSION_COOKIE} cookie, got ${set[0]}`);
  return `${SESSION_COOKIE}=${token}`;
}

test('a claimed enrollment authenticates as the enrolling user', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const res = await claim(h, enrol(h, ALICE));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');

  const cookie = cookieFrom(res);
  const me = await h.anon('/api/me', { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json() as MeDTO).email, ALICE);
});

test('the cookie carries the attributes the __Host- prefix requires', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const header = (await claim(h, enrol(h, ALICE))).headers.getSetCookie()[0] ?? '';
  assert.match(header, /^__Host-/);
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Path=\//);
  // A Domain attribute would let the cookie reach the public origin, where it
  // could be replayed past Access. The prefix forbids it; assert it anyway.
  assert.doesNotMatch(header, /Domain=/i);
});

test('without the cookie there is no way in at all', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  assert.equal((await h.anon('/api/me')).status, 401);
});

test('an enrollment is single use', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const token = enrol(h, ALICE);
  assert.equal((await claim(h, token)).status, 303);
  assert.equal((await claim(h, token)).status, 410);
});

test('an expired enrollment is refused', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const token = enrol(h, ALICE);
  run(h.server.db, 'UPDATE lan_enrollments SET expires_at = ?', [Date.now() - 1]);
  assert.equal((await claim(h, token)).status, 410);
});

test('an unknown handoff token is indistinguishable from an expired one', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  assert.equal((await claim(h, newLanToken())).status, 410);
  assert.equal((await claim(h, 'not-a-token')).status, 410);
});

test('a revoked device stops authenticating', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const cookie = cookieFrom(await claim(h, enrol(h, ALICE)));

  const listed = await h.anon('/api/lan/sessions', { headers: { cookie } });
  assert.equal(listed.status, 200);
  const { sessions } = await listed.json() as { sessions: LanSessionDTO[] };
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.current, true, 'the session making the request must be marked current');

  const del = await h.anon(`/api/lan/sessions/${sessions[0]!.id}`, {
    method: 'DELETE',
    headers: { cookie, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(del.status, 204);
  assert.equal((await h.anon('/api/me', { headers: { cookie } })).status, 401);
});

test('one user cannot revoke another user device', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const aliceCookie = cookieFrom(await claim(h, enrol(h, ALICE)));
  const bobCookie = cookieFrom(await claim(h, enrol(h, BOB)));

  const { sessions } = await (await h.anon('/api/lan/sessions', { headers: { cookie: aliceCookie } })).json() as { sessions: LanSessionDTO[] };

  const res = await h.anon(`/api/lan/sessions/${sessions[0]!.id}`, {
    method: 'DELETE',
    headers: { cookie: bobCookie, 'sec-fetch-site': 'same-origin' },
  });
  // Not 403: someone else's id and a nonexistent id must look the same.
  assert.equal(res.status, 404);
  assert.equal((await h.anon('/api/me', { headers: { cookie: aliceCookie } })).status, 200);
});

test('removing an email from ALLOWED_EMAILS kills its existing sessions', async (t) => {
  // The allowlist is the revocation lever that works without touching the
  // Cloudflare dashboard, so a stored session must never outlive it. Here the
  // session is minted for a user who is not on the list.
  const h = await lanHarness({ ALLOWED_EMAILS: BOB });
  t.after(() => h.close());

  const cookie = cookieFrom(await claim(h, enrol(h, ALICE)));
  assert.equal((await h.anon('/api/me', { headers: { cookie } })).status, 401);
});

test('a session that is actually used has its expiry slid forward', async (t) => {
  const h = await lanHarness({ LAN_SESSION_TTL_DAYS: '30' });
  t.after(() => h.close());

  const cookie = cookieFrom(await claim(h, enrol(h, ALICE)));
  const expiry = (): number => {
    const row = h.server.db.prepare('SELECT expires_at FROM lan_sessions LIMIT 1').get() as { expires_at: number };
    return Number(row.expires_at);
  };

  const before = expiry();
  // A fresh session is deliberately NOT touched on every request — that would
  // be a DB write per chunk PUT. Backdate it past the touch interval first.
  assert.equal((await h.anon('/api/me', { headers: { cookie } })).status, 200);
  assert.equal(expiry(), before, 'a recently seen session must not be rewritten');

  run(h.server.db, 'UPDATE lan_sessions SET last_seen_at = ?', [Date.now() - 3 * 60 * 60 * 1000]);
  assert.equal((await h.anon('/api/me', { headers: { cookie } })).status, 200);
  assert.ok(expiry() > before, 'a stale session must be slid forward on use');
});

test('the expiry is authoritative even if the cookie is kept', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const cookie = cookieFrom(await claim(h, enrol(h, ALICE)));
  run(h.server.db, 'UPDATE lan_sessions SET expires_at = ?', [Date.now() - 1]);
  assert.equal((await h.anon('/api/me', { headers: { cookie } })).status, 401);
});

test('/api/me advertises the LAN origin so the client never guesses it', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const cookie = cookieFrom(await claim(h, enrol(h, ALICE)));
  const me = await (await h.anon('/api/me', { headers: { cookie } })).json() as MeDTO;
  assert.equal(me.lanBaseUrl, LAN);
});

test('the bootstrap endpoint says where to enrol and nothing else', async (t) => {
  const h = await lanHarness();
  t.after(() => h.close());

  const res = await h.anon('/lan/bootstrap');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { publicBaseUrl: 'https://cloud.example.test' });
});

test('with no LAN ingress configured the handoff routes do not exist', async (t) => {
  const h = await makeHarness();
  t.after(() => h.close());

  assert.equal((await h.anon(`/lan/claim?t=${newLanToken()}`)).status, 404);
  assert.equal((await h.getJson<MeDTO>('/api/me')).lanBaseUrl, null);
});
