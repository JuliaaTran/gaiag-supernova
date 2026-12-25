import { createMiddleware } from 'hono/factory';
import { verify } from 'hono/jwt';

export type PocJwtEnv = {
  Variables: { userId: string };
};

export const pocJwtOptions = {
  alg: 'HS256',
  iss: 'gaiag-supernova',
  aud: 'xhdev-13-poc',
} as const;

export function hasPocJwtSecret(secret: string | undefined): secret is string {
  return typeof secret === 'string' && Buffer.byteLength(secret) >= 32;
}

export function requirePocJwt(secret: string | undefined) {
  return createMiddleware<PocJwtEnv>(async (c, next) => {
    c.header('Cache-Control', 'no-store');

    const unauthorized = () => {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'A valid access token is required.' } }, 401);
    };

    const token = /^Bearer ([^\s,]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!token) {
      return unauthorized();
    }

    if (!hasPocJwtSecret(secret)) {
      return c.json({ error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication is unavailable.' } }, 503);
    }

    try {
      const payload = await verify(token, secret, pocJwtOptions);

      if (typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp) ||
          typeof payload.sub !== 'string' || !payload.sub.trim()) {
        return unauthorized();
      }

      // Resolve roles and class/group access from PostgreSQL before applying permissions.
      c.set('userId', payload.sub);
    } catch {
      return unauthorized();
    }

    await next();
  });
}
