import { Hono } from 'hono';
import type { AppCtx, AuthEnv } from '../auth.ts';
import { rootsFor } from '../acl.ts';
import { totalUsageBytes, usageBytes } from '../db.ts';
import type { MeDTO } from '../types.ts';

export function meRoutes(ctx: AppCtx): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/me', (c) => {
    const actor = c.get('actor');
    const body: MeDTO = {
      email: actor.email,
      displayName: actor.displayName,
      isAdmin: actor.isAdmin,
      roots: rootsFor(actor),
      usage: {
        bytes: usageBytes(ctx.db, actor.id),
        quotaBytes: ctx.cfg.perUserQuotaBytes,
      },
      limits: {
        maxFileSize: ctx.cfg.maxFileSize,
        chunkSize: ctx.cfg.chunkSize,
      },
      // Server-wide figures are operator information, not every user's business.
      storage: actor.isAdmin
        ? { usedBytes: totalUsageBytes(ctx.db), quotaBytes: ctx.cfg.storageQuotaBytes }
        : null,
      lanBaseUrl: ctx.cfg.lanBaseUrl,
    };
    return c.json(body);
  });

  return app;
}
