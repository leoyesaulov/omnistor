/**
 * Deploy configuration: the key list, the GitHub workflow that feeds it, and
 * the precedence deploy/env.sh renders (non-empty override file > environment).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');

interface KeySpec { key: string; kind: 'secret' | 'public'; scopes: string[] }

function readKeys(): KeySpec[] {
  return fs.readFileSync(path.join(ROOT, 'deploy', 'env.keys'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
    .map((l) => {
      const [key, kind, scope] = l.split(/\s+/);
      assert.ok(kind === 'secret' || kind === 'public', `bad kind for ${key}: ${kind}`);
      return { key: key!, kind, scopes: scope!.split(',') };
    });
}

test('the deploy workflow maps exactly the keys in deploy/env.keys, secrets from secrets and the rest from vars', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy.yml'), 'utf8');
  const mapped = new Map<string, string>();
  for (const m of wf.matchAll(/^\s+([A-Z][A-Z0-9_]*):\s+\$\{\{\s*(secrets|vars)\.([A-Z][A-Z0-9_]*)\s*\}\}\s*$/gm)) {
    assert.equal(m[1], m[3], `${m[1]} is mapped from a differently named ${m[2]}.${m[3]}`);
    mapped.set(m[1]!, m[2]!);
  }
  const keys = readKeys();
  assert.deepEqual([...mapped.keys()].sort(), keys.map((k) => k.key).sort());
  for (const k of keys) {
    assert.equal(mapped.get(k.key), k.kind === 'secret' ? 'secrets' : 'vars', `${k.key} should come from ${k.kind === 'secret' ? 'secrets' : 'vars'}`);
  }
});

test('every variable the app reads is either renderable for the app or pinned by compose', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'config.ts'), 'utf8');
  const read = new Set([...src.matchAll(/(?:env\.|size\(')([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!));
  // Set in docker-compose.yml `environment:` and so beyond any rendered value,
  // or (DEV_BYPASS_EMAIL) deliberately impossible to inject into a deploy.
  const pinned = new Set(['NODE_ENV', 'DATA_DIR', 'REQUIRE_VOLUME_SENTINEL', 'LAN_BASE_URL', 'DEV_BYPASS_EMAIL']);
  const appKeys = new Set(readKeys().filter((k) => k.scopes.includes('app')).map((k) => k.key));
  const missing = [...read].filter((k) => !appKeys.has(k) && !pinned.has(k));
  assert.deepEqual(missing, [], 'add these to deploy/env.keys (scope app) and to the deploy workflow');
});

test('the auth bypass and the compose-pinned values can never be rendered', () => {
  const keys = new Set(readKeys().map((k) => k.key));
  for (const k of ['DEV_BYPASS_EMAIL', 'NODE_ENV', 'DATA_DIR', 'REQUIRE_VOLUME_SENTINEL']) {
    assert.ok(!keys.has(k), `${k} must not be in deploy/env.keys`);
  }
});

function render(override: string | null, env: Record<string, string>, extraEnv: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnistor-render-'));
  const overrideFile = path.join(dir, 'override.env');
  if (override !== null) fs.writeFileSync(overrideFile, override);
  // A clean environment: only PATH/HOME and what the test passes, so nothing
  // from the machine running the tests can leak into the result.
  const res = spawnSync('bash', [path.join(ROOT, 'deploy', 'env.sh'), 'render'], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, OMNISTOR_RENDER_DIR: dir, OMNISTOR_OVERRIDE_FILE: overrideFile, ...env, ...extraEnv },
    encoding: 'utf8',
  });
  const read = (name: string): string | null => {
    const p = path.join(dir, name);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  };
  const out = { status: res.status, stdout: res.stdout, stderr: res.stderr, compose: read('.env.compose'), app: read('.env.app'), dir };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

test('render: a non-empty override wins, an empty one falls through to the environment', () => {
  const r = render(
    'HOST_DATA_DIR=/srv/omnistor\nPUBLIC_BASE_URL=\nCF_ACCESS_AUD="from-override-file"\n',
    { HOST_DATA_DIR: '/from/runner', PUBLIC_BASE_URL: 'https://runner.example', CF_ACCESS_AUD: 'from-runner', TUNNEL_TOKEN: 'tok' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.compose!, /^HOST_DATA_DIR='\/srv\/omnistor'$/m);
  assert.match(r.compose!, /^PUBLIC_BASE_URL='https:\/\/runner\.example'$/m);
  assert.match(r.compose!, /^CF_ACCESS_AUD='from-override-file'$/m);
  // Values never reach the log, only names and sources.
  assert.ok(!r.stdout.includes('from-override-file') && !r.stdout.includes('tok\n'));
  assert.match(r.stdout, /HOST_DATA_DIR\s+public\s+from override/);
  assert.match(r.stdout, /PUBLIC_BASE_URL\s+public\s+from environment/);
});

test('render: with no override file the environment alone is used, and unset keys are left out', () => {
  const r = render(null, { HOST_DATA_DIR: '/data/dir', COMPOSE_PROFILES: 'tunnel' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.compose!, /^HOST_DATA_DIR='\/data\/dir'$/m);
  assert.match(r.compose!, /^COMPOSE_PROFILES='tunnel'$/m);
  assert.doesNotMatch(r.compose!, /MAX_FILE_SIZE/);
});

test('render: the app file carries app keys only, so ingress tokens never reach the app', () => {
  const r = render(null, { CF_ACCESS_AUD: 'aud', TUNNEL_TOKEN: 'tunnel-secret', CF_DNS_API_TOKEN: 'dns-secret', HOST_DATA_DIR: '/d', MAX_FILE_SIZE: '1GiB' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.app!, /^CF_ACCESS_AUD='aud'$/m);
  assert.match(r.app!, /^MAX_FILE_SIZE='1GiB'$/m);
  assert.doesNotMatch(r.app!, /TUNNEL_TOKEN|CF_DNS_API_TOKEN|HOST_DATA_DIR/);
  assert.match(r.compose!, /^TUNNEL_TOKEN='tunnel-secret'$/m);
});

test('render: keys outside deploy/env.keys are dropped, DEV_BYPASS_EMAIL included', () => {
  const r = render('DEV_BYPASS_EMAIL=me@example.com\nSOMETHING_ELSE=1\n', { DEV_BYPASS_EMAIL: 'me@example.com', NODE_ENV: 'development' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.compose!, /DEV_BYPASS_EMAIL|NODE_ENV|SOMETHING_ELSE/);
  assert.match(r.stderr, /ignored \(not in deploy\/env\.keys\): DEV_BYPASS_EMAIL SOMETHING_ELSE/);
});

test('render: a value that cannot be written literally fails the render and leaves no file', () => {
  const r = render(null, { CF_ACCESS_AUD: "it's" });
  assert.notEqual(r.status, 0);
  assert.equal(r.compose, null);
  assert.equal(r.app, null);
  assert.doesNotMatch(r.stderr, /it's/);
});

test('render: a `$` in a value is kept literally (single-quoted for Compose)', () => {
  const r = render(null, { TUNNEL_TOKEN: 'abc$HOME${X}def' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.compose!, /^TUNNEL_TOKEN='abc\$HOME\$\{X\}def'$/m);
});
