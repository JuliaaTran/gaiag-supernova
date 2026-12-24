import type { Pool, PoolClient } from 'pg';
import { createWalletWrite, walletError, withWalletIdempotency, type WalletResult, type WalletWriteRequest } from './poc-wallet-write.js';

type SpendData = { ledger_id: string; ownership_id: string; balance: number; delta: number };
type WalletOwner = { class_id: string; owner_user_id: string | null; owner_group_id: string | null };

async function spendWallet(client: PoolClient, request: WalletWriteRequest): Promise<WalletResult<SpendData>> {
  const { actorId, ids: [walletId, itemId], key } = request;
  const wallet = (await client.query<WalletOwner>(`
    SELECT class_id, owner_user_id, owner_group_id
    FROM xh_poc.wallets WHERE id = $1 FOR KEY SHARE
  `, [walletId])).rows[0];

  if (!wallet) return walletError(404, 'NOT_FOUND', 'Wallet not found.');

  const membership = (await client.query(`
    SELECT 1 FROM xh_poc.class_memberships WHERE class_id = $1 AND user_id = $2 FOR SHARE
  `, [wallet.class_id, actorId])).rows[0];

  const groupOwner = wallet.owner_group_id !== null;
  const groupPermission = membership && groupOwner && (await client.query(`
    SELECT 1 FROM xh_poc.group_memberships
    WHERE class_id = $1 AND group_id = $2 AND user_id = $3 AND can_spend
    FOR SHARE
  `, [wallet.class_id, wallet.owner_group_id, actorId])).rows[0];

  if (!membership || (groupOwner ? !groupPermission : wallet.owner_user_id !== actorId)) {
    return walletError(403, 'FORBIDDEN', 'You cannot spend from this wallet.');
  }

  return withWalletIdempotency<SpendData>(client, 'spend', request, async () => {
    const item = (await client.query<{ price_points: number }>(`
      SELECT price_points FROM xh_poc.items
      WHERE id = $1 AND class_id = $2 AND scope = $3 AND active FOR SHARE
    `, [itemId, wallet.class_id, groupOwner ? 'group' : 'personal'])).rows[0];

    if (!item) return walletError(404, 'NOT_FOUND', 'Item not found for this wallet.');

    const debit = (await client.query<{ balance: number }>(`
      UPDATE xh_poc.wallets SET balance = balance - $2
      WHERE id = $1 AND balance >= $2 RETURNING balance
    `, [walletId, item.price_points])).rows[0];

    if (!debit) return walletError(409, 'INSUFFICIENT_BALANCE', 'The wallet has insufficient points.');

    const delta = -item.price_points;
    const ledger = (await client.query<{ id: string }>(`
      INSERT INTO xh_poc.ledger (class_id, wallet_id, actor_id, operation, request_key, delta, item_id)
      VALUES ($1, $2, $3, 'spend', $4, $5, $6) RETURNING id
    `, [wallet.class_id, walletId, actorId, key, delta, itemId])).rows[0];
    const ownership = (await client.query<{ id: string }>(`
      INSERT INTO xh_poc.ownership (ledger_id, wallet_id, item_id) VALUES ($1, $2, $3) RETURNING id
    `, [ledger.id, walletId, itemId])).rows[0];

    return { status: 200, body: { data: {
      ledger_id: ledger.id, ownership_id: ownership.id, balance: debit.balance, delta,
    } } };
  });
}

export function createPocSpend(pool: Pool | undefined) {
  return createWalletWrite(pool, ['wallet_id', 'item_id'],
    'Wallet, item and idempotency key are required.', 'Wallet spend is unavailable.', spendWallet);
}
