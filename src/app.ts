import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Pool } from 'pg';
import { createPocLogin } from './poc-auth.js';
import { createPocCredit } from './poc-credit.js';
import { createPocFixtureEvent, type PocFixtureRun } from './poc-fixture-events.js';
import { requirePocJwt, type PocJwtEnv } from './poc-jwt.js';
import { createPocLeaderboard } from './poc-leaderboard.js';
import { createPocMedia } from './poc-media.js';
import type { MediaStore } from './poc-media-store.js';
import { createPocSpend } from './poc-spend.js';

export function createApp(checkDatabase: () => Promise<void>, jwtSecret?: string, pool?: Pool,
  mediaStore?: MediaStore, allowedOrigins: string[] = [], fixtureRun?: PocFixtureRun) {
  const app = new Hono<PocJwtEnv>();
  const requireJwt = requirePocJwt(jwtSecret);

  if (allowedOrigins.length) {
    app.use('/poc/*', cors({ origin: (origin) => allowedOrigins.includes(origin) ? origin : undefined,
      allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'] }));
  }
  app.use('/poc/leaderboard', requireJwt);
  app.use('/poc/wallet/credit', requireJwt);
  app.use('/poc/wallet/spend', requireJwt);
  app.use('/poc/uploads/*', requireJwt);
  app.use('/poc/fixture/events', requireJwt);
  app.post('/poc/auth', createPocLogin(pool, jwtSecret));
  app.get('/poc/leaderboard', createPocLeaderboard(pool));
  app.post('/poc/wallet/credit', createPocCredit(pool));
  app.post('/poc/wallet/spend', createPocSpend(pool));
  app.post('/poc/fixture/events', createPocFixtureEvent(pool, fixtureRun));
  app.route('/poc/uploads', createPocMedia(pool, mediaStore));

  app.get('/health', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ status: 'ok' });
  });

  app.get('/ready', async (c) => {
    c.header('Cache-Control', 'no-store');

    try {
      await checkDatabase();
      return c.json({ status: 'ready' });
    } catch {
      return c.json({ status: 'not_ready' }, 503);
    }
  });

  return app;
}
