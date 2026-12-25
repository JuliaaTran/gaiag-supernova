import { verify as verifyPassword } from 'argon2';
import type { Handler } from 'hono';
import { sign } from 'hono/jwt';
import type { Pool } from 'pg';
import { hasPocJwtSecret, pocJwtOptions, type PocJwtEnv } from './poc-jwt.js';

type FixtureAccount = {
  id: string;
  password_hash: string;
  role: 'TEACHER' | 'STUDENT';
};

const tokenLifetimeSeconds = 3_600;

export function createPocLogin(pool: Pool | undefined, secret: string | undefined): Handler<PocJwtEnv> {
  return async (c) => {
    c.header('Cache-Control', 'no-store');

    const contentType = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    const input = contentType === 'application/json'
      ? await c.req.json<{ username?: unknown; password?: unknown }>().catch(() => null)
      : null;

    if (!input || Object.keys(input).length !== 2 ||
        typeof input.username !== 'string' || !input.username.trim() ||
        typeof input.password !== 'string' || !input.password) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Username and password are required.' } }, 400);
    }

    if (!pool || !hasPocJwtSecret(secret)) {
      return c.json({ error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication is unavailable.' } }, 503);
    }

    try {
      // The PoC fixture assigns exactly one class membership to each account.
      const { rows } = await pool.query<FixtureAccount>(`
        SELECT u.id, u.password_hash, cm.role
        FROM xh_poc.users u
        JOIN xh_poc.class_memberships cm ON cm.user_id = u.id
        WHERE u.username = $1
        LIMIT 2
      `, [input.username]);

      if (rows.length !== 1 || !(await verifyPassword(rows[0].password_hash, input.password))) {
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Invalid username or password.' } }, 401);
      }

      const { id, role } = rows[0];
      const token = await sign({
        sub: id,
        iss: pocJwtOptions.iss,
        aud: pocJwtOptions.aud,
        exp: Math.floor(Date.now() / 1_000) + tokenLifetimeSeconds,
      }, secret, pocJwtOptions.alg);

      return c.json({ data: { access_token: token, user_id: id, role, expires_in: tokenLifetimeSeconds } });
    } catch {
      return c.json({ error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication is unavailable.' } }, 503);
    }
  };
}
