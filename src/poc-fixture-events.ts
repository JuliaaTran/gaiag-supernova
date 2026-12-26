import type { Handler } from 'hono';
import type { Pool } from 'pg';
import { isPocUuid } from './poc-ids.js';
import type { PocJwtEnv } from './poc-jwt.js';

export type PocFixtureRun = { runId?: string; classId?: string };

export function createPocFixtureEvent(pool: Pool | undefined, run?: PocFixtureRun): Handler<PocJwtEnv> {
  const runId = run?.runId?.trim();
  const loadClassId = run?.classId?.trim().toLowerCase();

  return async (c) => {
    const actorId = c.get('userId');
    if (!isPocUuid(actorId)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'A valid access token is required.' } }, 401);
    }

    const forbidden = () => c.json({ error: { code: 'FORBIDDEN', message: 'Fixture writes are restricted to the active load class.' } }, 403);
    if (!runId || !isPocUuid(loadClassId)) return forbidden();

    const contentType = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    const input = contentType === 'application/json'
      ? await c.req.json<Record<string, unknown>>().catch(() => null)
      : null;
    const classId = input?.class_id;
    const eventType = input?.event_type;
    const key = c.req.header('Idempotency-Key');
    if (!input || Object.keys(input).length !== 2 || !isPocUuid(classId) || eventType !== 'load_probe' ||
        !key || !/^[!-~]{1,128}$/.test(key)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'A class_id UUID, load_probe event and Idempotency-Key are required.' } }, 400);
    }
    if (classId.toLowerCase() !== loadClassId) return forbidden();

    const unavailable = () => c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Fixture events are unavailable.' } }, 503);
    if (!pool) return unavailable();

    try {
      const inserted = (await pool.query<{ id: string }>(`
        INSERT INTO xh_poc.fixture_events (run_id, actor_id, class_id, request_key, event_type)
        SELECT $1, membership.user_id, membership.class_id, $4, $5
        FROM xh_poc.class_memberships AS membership
        WHERE membership.user_id = $2 AND membership.class_id = $3 AND membership.role = 'STUDENT'
        ON CONFLICT (actor_id, request_key) DO NOTHING
        RETURNING id
      `, [runId, actorId, loadClassId, key, eventType])).rows[0];
      if (inserted) return c.json({ data: { event_id: inserted.id } }, 201);

      // A separate statement sees the winning concurrent insert after ON CONFLICT waits for it.
      const result = (await pool.query<{ id: string | null; matches: boolean | null }>(`
        SELECT event.id, (event.run_id = $1 AND event.class_id = $3 AND event.event_type = $5) AS matches
        FROM xh_poc.class_memberships AS membership
        LEFT JOIN xh_poc.fixture_events AS event ON event.actor_id = membership.user_id AND event.request_key = $4
        WHERE membership.user_id = $2 AND membership.class_id = $3 AND membership.role = 'STUDENT'
      `, [runId, actorId, loadClassId, key, eventType])).rows[0];
      if (!result) return forbidden();
      if (!result.id) return unavailable();
      if (!result.matches) {
        return c.json({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'Use a new key for a different fixture event or run.' } }, 409);
      }
      return c.json({ data: { event_id: result.id } }, 201);
    } catch {
      return unavailable();
    }
  };
}
