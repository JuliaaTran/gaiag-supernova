import type { Pool, PoolClient } from 'pg';
import { createWalletWrite, walletError, withWalletIdempotency, type WalletResult, type WalletWriteRequest } from './poc-wallet-write.js';

type CreditData = { ledger_id: string; wallet_id: string; balance: number; delta: number };

export async function creditWallet(
  client: PoolClient, request: WalletWriteRequest, businessKey: string | null = null,
): Promise<WalletResult<CreditData>> {
  const { actorId, ids: [taskId, recipientId], key } = request;
  const task = (await client.query<{ class_id: string; reward_points: number }>(`
    SELECT class_id, reward_points
    FROM xh_poc.task_instances WHERE id = $1 FOR SHARE
  `, [taskId])).rows[0];

  if (!task) return walletError(404, 'NOT_FOUND', 'Task not found.');

  const membership = (await client.query<{ role: string }>(`
    SELECT role FROM xh_poc.class_memberships
    WHERE class_id = $1 AND user_id = $2 FOR SHARE
  `, [task.class_id, actorId])).rows[0];

  if (membership?.role !== 'TEACHER') {
    return walletError(403, 'FORBIDDEN', 'You cannot award points for this task.');
  }

  const wallet = (await client.query<{ id: string }>(`
    SELECT wallet.id
    FROM xh_poc.task_assignments AS assignment
    JOIN xh_poc.wallets AS wallet
      ON wallet.class_id = assignment.class_id AND wallet.owner_user_id = assignment.recipient_id
    WHERE assignment.task_instance_id = $1 AND assignment.recipient_id = $2
    FOR SHARE OF assignment
  `, [taskId, recipientId])).rows[0];

  if (!wallet) return walletError(404, 'NOT_FOUND', 'Task assignment not found.');

  return withWalletIdempotency<CreditData>(client, 'credit', request, async () => {
    const award = (await client.query<CreditData>(`
      WITH awarded AS (
        INSERT INTO xh_poc.ledger
          (class_id, wallet_id, actor_id, operation, request_key, delta, task_instance_id, recipient_id, business_key)
        VALUES ($1, $2, $3, 'credit', $4, $5, $6, $7, $8)
        ON CONFLICT (task_instance_id, recipient_id) DO NOTHING
        RETURNING id, wallet_id, delta
      )
      UPDATE xh_poc.wallets AS wallet
      SET balance = wallet.balance + awarded.delta
      FROM awarded WHERE wallet.id = awarded.wallet_id
      RETURNING awarded.id AS ledger_id, wallet.id AS wallet_id, wallet.balance, awarded.delta
    `, [task.class_id, wallet.id, actorId, key, task.reward_points, taskId, recipientId, businessKey])).rows[0];

    return award
      ? { status: 200, body: { data: award } }
      : walletError(409, 'REWARD_ALREADY_GRANTED', 'This task was already awarded to the recipient.');
  });
}

export function createPocCredit(pool: Pool | undefined) {
  return createWalletWrite(pool, ['task_instance_id', 'recipient_id'],
    'Task, recipient and idempotency key are required.', 'Wallet credit is unavailable.', creditWallet);
}
