import type { Handler } from 'hono';
import type { Pool } from 'pg';
import { isPocUuid } from './poc-ids.js';
import type { PocJwtEnv } from './poc-jwt.js';

type LeaderboardRow = {
  recipient_id: string | null;
  total_earned: string | null;
};

export function createPocLeaderboard(pool: Pool | undefined): Handler<PocJwtEnv> {
  return async (c) => {
    const query = new URL(c.req.url).searchParams;
    const classId = query.get('class_id');
    if (query.size !== 1 || !isPocUuid(classId)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'A single class_id UUID is required.' } }, 400);
    }

    const userId = c.get('userId');
    if (!isPocUuid(userId)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'A valid access token is required.' } }, 401);
    }

    if (!pool) {
      return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Leaderboard is unavailable.' } }, 503);
    }

    try {
      // A left join preserves an authorized membership when the ranking is empty.
      const { rows } = await pool.query<LeaderboardRow>(`
        SELECT ranking.recipient_id, ranking.total_earned
        FROM xh_poc.class_memberships AS membership
        LEFT JOIN xh_poc.leaderboard AS ranking ON ranking.class_id = membership.class_id
        WHERE membership.class_id = $1 AND membership.user_id = $2
        ORDER BY ranking.total_earned DESC, ranking.recipient_id ASC
      `, [classId, userId]);

      if (rows.length === 0) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'You do not have access to this class.' } }, 403);
      }

      const entries: { recipient_id: string; total_earned: number }[] = [];
      for (const row of rows) {
        if (row.recipient_id === null) continue;

        const points = Number(row.total_earned);
        if (row.total_earned === null || !Number.isSafeInteger(points)) {
          return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Could not read leaderboard totals.' } }, 500);
        }
        entries.push({ recipient_id: row.recipient_id, total_earned: points });
      }

      return c.json({ data: { entries } });
    } catch {
      return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Leaderboard is unavailable.' } }, 503);
    }
  };
}
