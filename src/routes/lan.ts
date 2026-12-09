/**
 * The LAN enrollment handoff.
 *
 * Split into two routers because they sit on opposite sides of the auth
 * boundary, and the public half must also sit outside `/api/*`: arriving at
 * the claim URL is a top-level *cross-origin* navigation (from the public
 * origin to the LAN origin), so it carries `Sec-Fetch-Site: cross-site` and
 * the CSRF guard on `/api/*` would — correctly — refuse it.
 */
import { Hono } from 'hono';
import type { AppCtx, AuthEnv } from '../auth.ts';
import { ApiError } from '../http.ts';
import {
  claimEnrollment,
  createSession,
  currentSessionId,
  deviceLabel,
  listSessions,
  mintEnrollment,
  revokeSession,
  sessionCookie,
} from '../lan.ts';
import type { LanSessionDTO } from '../types.ts';

/** Authenticated half: mounted under `/api`, behind Access or an existing session. */
export function lanRoutes(ctx: AppCtx): Hono<AuthEnv> {
  const { cfg, db } = ctx;
  const app = new Hono<AuthEnv>();

  app.post('/lan/sessions', (c) => {
    const actor = c.get('actor');
    if (cfg.lanBaseUrl === null) throw new ApiError('not_found', 'no LAN ingress is configured');
    const token = mintEnrollment(db, actor.id, Date.now());
    // The token travels in the URL because it has to survive a navigation to
    // a different origin. That is safe only because it is single-use and lives
    // for two minutes; `redactPath` keeps it out of the action log.
    return c.json({ handoffUrl: `${cfg.lanBaseUrl}/lan/claim?t=${token}` }, 201);
  });

  app.get('/lan/sessions', (c) => {
    const actor = c.get('actor');
    const current = currentSessionId(db, c.req.raw.headers);
    const body: LanSessionDTO[] = listSessions(db, actor.id, Date.now()).map((s) => ({
      ...s,
      current: s.id === current,
    }));
    return c.json({ sessions: body });
  });

  app.delete('/lan/sessions/:id', (c) => {
    const actor = c.get('actor');
    const id = c.req.param('id');
    // Scoped to the owner inside the statement, so a wrong id and someone
    // else's id are indistinguishable from out here.
    if (!revokeSession(db, actor.id, id)) throw new ApiError('not_found', 'no such device');
    return c.body(null, 204);
  });

  return app;
}

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

function page(title: string, message: string, where: string): string {
  // No interpolation of anything caller-controlled: every string below is a
  // literal chosen here, and `where` is the configured public base URL.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh;
         display: grid; place-items: center; background: #14161a; color: #e8eaed; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  code { background: #23262b; padding: .15em .4em; border-radius: .25rem; }
</style></head>
<body><main><h1>${title}</h1><p>${message}</p><p><code>${where}</code></p></main></body></html>`;
}

/**
 * Unauthenticated half: mounted at `/lan`, ahead of the SPA catch-all.
 *
 * `/lan/claim` is the only endpoint in the app that accepts a credential in a
 * URL, and it immediately exchanges it for a cookie and redirects, so the
 * token never survives in history as something reusable.
 */
export function lanPublicRoutes(ctx: AppCtx): Hono {
  const { cfg, db } = ctx;
  const app = new Hono();

  app.get('/claim', (c) => {
    if (cfg.lanBaseUrl === null) throw new ApiError('not_found', 'no LAN ingress is configured');

    const token = c.req.query('t') ?? '';
    const userId = claimEnrollment(db, token, Date.now());
    if (userId === null) {
      // Expired, already used, or never existed — all the same answer, and
      // all fixed the same way.
      return c.html(
        page(
          'This link has expired',
          'Enrollment links are valid for two minutes and can only be used once. Open the app on the public address and choose “Enable fast local access” again.',
          cfg.publicBaseUrl,
        ),
        410,
        { 'Content-Security-Policy': PAGE_CSP },
      );
    }

    const label = deviceLabel(c.req.header('user-agent'));
    // A fresh token, not the handoff one: what travelled through a URL never
    // becomes the long-lived credential.
    const { token: session } = createSession(db, cfg, userId, label, Date.now());
    c.header('Set-Cookie', sessionCookie(session));
    return c.redirect('/', 303);
  });

  app.get('/bootstrap', (c) => {
    // Deliberately says nothing about who is enrolled or whether a session
    // exists; it exists so an unenrolled device can explain itself.
    return c.json({ publicBaseUrl: cfg.publicBaseUrl });
  });

  return app;
}
