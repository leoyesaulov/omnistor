/**
 * Shared test harness: each test file gets its own temp DATA_DIR and an
 * in-process server on an ephemeral port, authenticated through the dev
 * bypass so a test can act as several different users.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer, type RunningServer } from '../src/index.ts';

export const ALICE = 'alice@example.com';
export const BOB = 'bob@example.com';
export const ADMIN = 'admin@example.com';
export const OUTSIDER = 'nobody@example.com';

export interface Harness {
  server: RunningServer;
  base: string;
  dataDir: string;
  /** Request as `email` (default: Alice). */
  req(pathname: string, init?: RequestInit, email?: string): Promise<Response>;
  /**
   * Identified, but with none of the headers a browser would attach to prove
   * same-origin. Exercises the fail-closed branch of `bodyTypeGuard`.
   */
  reqRaw(pathname: string, init?: RequestInit, email?: string): Promise<Response>;
  /** Request with no identity at all — for the public routes. */
  anon(pathname: string, init?: RequestInit): Promise<Response>;
  getJson<T>(pathname: string, email?: string): Promise<T>;
  postJson(pathname: string, body: unknown, email?: string): Promise<Response>;
  patchJson(pathname: string, body: unknown, email?: string): Promise<Response>;
  del(pathname: string, email?: string): Promise<Response>;
  close(): Promise<void>;
}

export type EnvOverrides = Record<string, string | undefined>;

export async function makeHarness(overrides: EnvOverrides = {}): Promise<Harness> {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnistor-test-'));
  const env: EnvOverrides = {
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DEV_BYPASS_EMAIL: ALICE,
    ALLOWED_EMAILS: [ALICE, BOB, ADMIN].join(','),
    ADMIN_EMAILS: ADMIN,
    PUBLIC_BASE_URL: 'http://omnistor.test',
    CHUNK_SIZE: '64KiB',
    MIN_FREE_BYTES: '0',
    ...overrides,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }

  const server = await startServer(env, { enforce: false });
  const base = server.baseUrl;

  const reqRaw = (pathname: string, init: RequestInit = {}, email: string = ALICE): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set('X-Dev-Email', email);
    return fetch(base + pathname, { ...init, headers });
  };

  const req = (pathname: string, init: RequestInit = {}, email: string = ALICE): Promise<Response> => {
    const headers = new Headers(init.headers);
    // Deliberate, not incidental: `bodyTypeGuard` fails closed on a mutating
    // request that proves nothing about its origin, and a browser always
    // sends this. Stating it here keeps the harness an honest browser stand-in
    // instead of quietly exempting every test from the CSRF rule.
    if (!headers.has('sec-fetch-site')) headers.set('Sec-Fetch-Site', 'same-origin');
    return reqRaw(pathname, { ...init, headers }, email);
  };

  const bodyInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  return {
    server,
    base,
    dataDir,
    req,
    reqRaw,
    anon: (pathname, init = {}) => fetch(base + pathname, init),
    getJson: async <T>(pathname: string, email?: string): Promise<T> => {
      const res = await req(pathname, {}, email);
      return await res.json() as T;
    },
    postJson: (pathname, body, email) => req(pathname, bodyInit('POST', body), email),
    patchJson: (pathname, body, email) => req(pathname, bodyInit('PATCH', body), email),
    del: (pathname, email) => req(pathname, { method: 'DELETE' }, email),
    close: async () => {
      server.close();
      await fsp.rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** Deterministic pseudo-random bytes so a test can assert on content. */
export function fillBytes(n: number, seed = 7): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = (x >>> 16) & 0xff;
  }
  return out;
}

export interface UploadTicket {
  uploadId: string;
  chunkSize: number;
  chunkCount: number;
  received: number[];
}

export async function createUpload(
  h: Harness,
  opts: { name: string; parentId: string; size: number; mime?: string; email?: string },
): Promise<Response> {
  return h.postJson('/api/uploads', {
    name: opts.name,
    parentId: opts.parentId,
    size: opts.size,
    mime: opts.mime ?? null,
  }, opts.email);
}

export function putChunk(
  h: Harness,
  ticket: UploadTicket,
  index: number,
  bytes: Uint8Array,
  email?: string,
): Promise<Response> {
  const start = index * ticket.chunkSize;
  const end = Math.min(start + ticket.chunkSize, bytes.length);
  return h.req(`/api/uploads/${ticket.uploadId}/${index}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes.slice(start, end),
  }, email);
}

/** Full happy-path upload; returns the created node DTO. */
export async function uploadFile(
  h: Harness,
  opts: { name: string; parentId: string; bytes: Uint8Array; email?: string; order?: number[]; mime?: string },
): Promise<{ id: string; name: string; size: number | null; [k: string]: unknown }> {
  const created = await createUpload(h, {
    name: opts.name,
    parentId: opts.parentId,
    size: opts.bytes.length,
    ...(opts.mime !== undefined ? { mime: opts.mime } : {}),
    ...(opts.email !== undefined ? { email: opts.email } : {}),
  });
  if (created.status !== 201) throw new Error(`createUpload failed: ${created.status} ${await created.text()}`);
  const ticket = await created.json() as UploadTicket;
  const order = opts.order ?? [...Array(ticket.chunkCount).keys()];
  for (const index of order) {
    const res = await putChunk(h, ticket, index, opts.bytes, opts.email);
    if (res.status !== 200) throw new Error(`putChunk ${index} failed: ${res.status} ${await res.text()}`);
  }
  const done = await h.postJson(`/api/uploads/${ticket.uploadId}/complete`, {}, opts.email);
  if (done.status !== 201) throw new Error(`complete failed: ${done.status} ${await done.text()}`);
  const payload = await done.json() as { node: { id: string; name: string; size: number | null } };
  return payload.node;
}
