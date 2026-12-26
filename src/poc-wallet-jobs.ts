import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { creditWallet } from './poc-credit.js';

type DueJob = { business_key: string; task_instance_id: string; recipient_id: string };

export async function runDueWalletJob(pool: Pool, actorId: string, businessKey?: string): Promise<boolean> {
  const client = await pool.connect();
  let discardConnection = false;

  try {
    await client.query('BEGIN');
    const job = (await client.query<DueJob>(`
      SELECT job.business_key, job.task_instance_id, job.recipient_id
      FROM xh_poc.job_occurrences AS job
      JOIN xh_poc.task_instances AS task ON task.id = job.task_instance_id
      JOIN xh_poc.class_memberships AS membership ON membership.class_id = task.class_id
      WHERE job.status = 'pending' AND job.due_at <= now()
        AND membership.user_id = $1 AND membership.role = 'TEACHER'
        AND ($2::text IS NULL OR job.business_key = $2)
      ORDER BY job.due_at, job.business_key
      LIMIT 1 FOR UPDATE OF job SKIP LOCKED
    `, [actorId, businessKey ?? null])).rows[0];

    if (job) {
      await client.query('SAVEPOINT job_credit');
      const credit = await creditWallet(client, {
        actorId, ids: [job.task_instance_id, job.recipient_id], key: `job:${randomUUID()}`,
      }, job.business_key);

      // A manual award for the same assignment already fulfilled the job.
      if (credit.status !== 200) {
        if (credit.body.error.code !== 'REWARD_ALREADY_GRANTED') {
          throw new Error('Scheduled wallet credit did not complete.');
        }
        await client.query('ROLLBACK TO SAVEPOINT job_credit');
      }

      await client.query(`
        UPDATE xh_poc.job_occurrences SET status = 'done', completed_at = now()
        WHERE business_key = $1
      `, [job.business_key]);
    }

    await client.query('COMMIT');
    return Boolean(job);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discardConnection = true; }
    throw error;
  } finally {
    client.release(discardConnection);
  }
}

export function startWalletJobWorker(pool: Pool, actorId: string) {
  const poll = async () => {
    try {
      for (let batch = 0; batch < 20; batch++) {
        if (!await runDueWalletJob(pool, actorId)) break;
      }
    } catch {
      console.warn('PoC wallet job polling failed. Pending jobs will be retried.');
    } finally {
      setTimeout(poll, 5_000).unref();
    }
  };

  void poll();
}
