import { Hono } from 'hono';
import type { Pool } from 'pg';
import { createPocLogin } from './poc-auth.js';
import { createPocCredit } from './poc-credit.js';
import { requirePocJwt, type PocJwtEnv } from './poc-jwt.js';
import { createPocLeaderboard } from './poc-leaderboard.js';
import { createPocSpend } from './poc-spend.js';

export function createApp(checkDatabase: () => Promise<void>, jwtSecret?: string, pool?: Pool) {
  const app = new Hono<PocJwtEnv>();
  const requireJwt = requirePocJwt(jwtSecret);

  app.use('/poc/leaderboard', requireJwt);
  app.use('/poc/wallet/credit', requireJwt);
  app.use('/poc/wallet/spend', requireJwt);
  app.post('/poc/auth', createPocLogin(pool, jwtSecret));
  app.get('/poc/leaderboard', createPocLeaderboard(pool));
  app.post('/poc/wallet/credit', createPocCredit(pool));
  app.post('/poc/wallet/spend', createPocSpend(pool));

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
