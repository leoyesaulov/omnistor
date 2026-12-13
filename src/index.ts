/**
 * Bootstrap: wiring, the static SPA, security headers and graceful shutdown.
 *
 * Route order matters and is deliberate:
 *   1. /healthz          liveness, unauthenticated, reveals nothing
 *   2. /s/*              the public share router — mounted BEFORE auth
 *   3. /lan/*            the LAN enrollment handoff — also before auth, and
 *                        deliberately outside /api/* so the CSRF guard does
 *                        not refuse the cross-origin navigation that lands here
 *   4. /api/*            CSRF guard → rate limit → auth → handlers
 *   5. everything else   the SPA
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import { ensureDataDirs, enforceDataDirs, loadConfig, type Config, type Env } from './config.ts';
import { openDb, type Db } from './db.ts';
import { createAuthenticator, requireAuth, type AppCtx, type Authenticator } from './auth.ts';
import { actionLog, bodyTypeGuard, createRateLimiter, onError, onNotFound, securityHeaders, SPA_CSP } from './http.ts';
import { startSweeper, type Sweeper } from './sweeper.ts';
import { meRoutes } from './routes/me.ts';
import { nodeRoutes } from './routes/nodes.ts';
import { uploadRoutes } from './routes/uploads.ts';
import { downloadRoutes } from './routes/download.ts';
import { shareRoutes } from './routes/shares.ts';
import { publicRoutes } from './routes/public.ts';
import { lanPublicRoutes, lanRoutes } from './routes/lan.ts';

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/vnd.microsoft.icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Minimal static server for the built SPA. The requested path is resolved and
 * then checked to still live under `webDir`, so a crafted URL cannot escape.
 */
function staticFile(webDir: string, urlPath: string): { file: string; type: string } | null {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (rel.includes('\0')) return null;
  const resolved = path.resolve(webDir, `.${path.posix.normalize(rel)}`);
  if (resolved !== webDir && !resolved.startsWith(webDir + path.sep)) return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  return { file: resolved, type: STATIC_TYPES[path.extname(resolved).toLowerCase()] ?? 'application/octet-stream' };
}

export function createApp(ctx: AppCtx): Hono {
  const { cfg, db, auth } = ctx;
  const app = new Hono();

  app.onError(onError);
  app.notFound(onNotFound);
  app.use('*', securityHeaders());

  // 1 — liveness. No identity, no data, no DB.
  app.get('/healthz', (c) => c.json({ ok: true }));

  // 2 — the public share router. Tighter limiter: this is the one surface an
  // anonymous caller can reach, so token enumeration is throttled here.
  const publicLimiter = createRateLimiter({ capacity: 30, refillPerSecond: 0.5 });
  app.use('/s/*', publicLimiter.middleware);
  app.route('/s', publicRoutes(ctx));

  // 3 — the LAN enrollment handoff. Anonymous by construction: the handoff
  // token in the URL *is* the credential, so this gets the tight public
  // limiter rather than the API's, and a wrong guess costs a token.
  if (cfg.lanBaseUrl !== null) {
    const lanLimiter = createRateLimiter({ capacity: 30, refillPerSecond: 0.5 });
    app.use('/lan/*', lanLimiter.middleware);
    app.route('/lan', lanPublicRoutes(ctx));
  }

  // 4 — the authenticated API.
  const apiLimiter = createRateLimiter({ capacity: 600, refillPerSecond: 20 });
  app.use('/api/*', bodyTypeGuard(cfg));
  app.use('/api/*', apiLimiter.middleware);
  // Outside requireAuth, so rejected requests are logged too. Records email +
  // action + node id, never a token or a JWT.
  app.use('/api/*', actionLog({ actorEmail: (c) => (c.get('actor') as { email?: string } | undefined)?.email }));
  app.use('/api/*', requireAuth(cfg, db, auth));
  app.route('/api', meRoutes(ctx));
  app.route('/api', nodeRoutes(ctx));
  app.route('/api', uploadRoutes(ctx));
  app.route('/api', downloadRoutes(ctx));
  app.route('/api', shareRoutes(ctx));
  app.route('/api', lanRoutes(ctx));

  // 5 — the SPA. Access gates this path at the edge in production.
  app.on(['GET', 'HEAD'], '/*', (c) => {
    const urlPath = new URL(c.req.url).pathname;
    // An unmatched API, share or LAN path is a 404, never the SPA shell. For
    // /lan/* that matters most when no LAN ingress is configured and the
    // router above was never mounted: serving the app shell there would look
    // like a working enrollment link.
    if (urlPath === '/api' || urlPath.startsWith('/api/')
      || urlPath === '/s' || urlPath.startsWith('/s/')
      || urlPath === '/lan' || urlPath.startsWith('/lan/')) {
      return onNotFound(c);
    }
    const direct = staticFile(cfg.webDir, urlPath);
    const target = direct ?? staticFile(cfg.webDir, '/index.html');
    if (target === null) return onNotFound(c);

    const headers = new Headers({
      'Content-Type': target.type,
      'Content-Security-Policy': SPA_CSP,
      'Cache-Control': direct !== null && urlPath !== '/' && !urlPath.endsWith('.html')
        ? 'private, max-age=3600'
        : 'private, no-store',
    });
    const st = fs.statSync(target.file);
    headers.set('Content-Length', String(st.size));
    if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers });
    const body = Readable.toWeb(fs.createReadStream(target.file)) as unknown as ReadableStream<Uint8Array>;
    return new Response(body, { status: 200, headers });
  });

  return app;
}

export interface Bootstrapped {
  /** The live context handed to every route; tests may stub `ctx.freeSpace`. */
  ctx: AppCtx;
  cfg: Config;
  db: Db;
  auth: Authenticator;
  app: Hono;
  sweeper: Sweeper;
  close(): void;
}

/**
 * Builds everything but does not listen. `enforce` controls whether a bad
 * volume sentinel exits the process (production) or is merely reported (tests).
 */
export function bootstrap(env: Env = process.env, opts: { enforce?: boolean } = {}): Bootstrapped {
  const cfg = loadConfig(env);
  if (opts.enforce === false) ensureDataDirs(cfg);
  else enforceDataDirs(cfg);

  const db = openDb(cfg);
  const auth = createAuthenticator(cfg, db);
  const ctx: AppCtx = { cfg, db, auth };
  const app = createApp(ctx);
  const sweeper = startSweeper(cfg, db);

  return {
    ctx,
    cfg,
    db,
    auth,
    app,
    sweeper,
    close: () => {
      sweeper.stop();
      try { db.close(); } catch { /* already closed */ }
    },
  };
}

export interface RunningServer extends Bootstrapped {
  server: ServerType;
  port: number;
  baseUrl: string;
}

export function startServer(env: Env = process.env, opts: { enforce?: boolean } = {}): Promise<RunningServer> {
  const boot = bootstrap(env, opts);
  return new Promise<RunningServer>((resolve, reject) => {
    let server: ServerType;
    try {
      server = serve({ fetch: boot.app.fetch, port: boot.cfg.port, hostname: boot.cfg.host }, (info) => {
        const port = info.port;
        resolve({
          ...boot,
          server,
          port,
          baseUrl: `http://127.0.0.1:${port}`,
          close: () => {
            boot.close();
            server.close();
          },
        });
      });
    } catch (err) {
      boot.close();
      reject(err as Error);
      return;
    }
    server.on('error', (err) => {
      boot.close();
      reject(err);
    });
  });
}

async function main(): Promise<void> {
  const running = await startServer(process.env);
  const { cfg } = running;
  console.log(`[omnistor] listening on ${cfg.host}:${running.port} (NODE_ENV=${cfg.nodeEnv}, auth=${running.auth.mode})`);
  console.log(`[omnistor] data dir ${cfg.dataDir}, chunk ${cfg.chunkSize} B, max file ${cfg.maxFileSize} B, storage cap ${cfg.storageQuotaBytes === null ? 'unlimited' : `${cfg.storageQuotaBytes} B`}`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[omnistor] ${signal} received, shutting down`);
    running.server.close(() => {
      running.close();
      process.exit(0);
    });
    // Do not hang forever on a stuck download.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (invokedDirectly) {
  main().catch((err: Error) => {
    console.error(`[omnistor] failed to start: ${err.message}`);
    process.exit(1);
  });
}
