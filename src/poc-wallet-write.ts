import { createHash } from 'node:crypto';
import type { Handler } from 'hono';
import type { Pool, PoolClient } from 'pg';
import { isPocUuid } from './poc-ids.js';
import type { PocJwtEnv } from './poc-jwt.js';

type WalletOperation = 'credit' | 'spend';
export type WalletWriteRequest = { actorId: string; ids: [string, string]; key: string };
type ErrorBody = { error: { code: string; message: string } };
export type WalletError = { status: 403 | 404 | 409; body: ErrorBody };
export type WalletResult<T> = { status: 200; body: { data: T } } | WalletError;

export function walletError(status: WalletError['status'], code: string, message: string): WalletError {
  return { status, body: { error: { code, message } } };
}

const inProgress = () => walletError(409, 'IDEMPOTENCY_IN_PROGRESS', 'The wallet request is still processing.');

// Call only after authorizing access to the resource, inside its write transaction.
export async function withWalletIdempotency<T>(
  client: PoolClient,
  operation: WalletOperation,
  { actorId, key, ids }: WalletWriteRequest,
  write: () => Promise<WalletResult<T>>,
): Promise<WalletResult<T>> {
  const lock = (await client.query<{ acquired: boolean }>(`
    SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired
  `, [JSON.stringify([actorId, operation, key])])).rows[0];
  if (!lock.acquired) return inProgress();

  const requestKey = [actorId, operation, key];
  const payloadHash = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  const previous = (await client.query<{
    payload_hash: string; http_status: number | null; response_body: { data: T } | null;
  }>(`
    SELECT payload_hash, http_status, response_body FROM xh_poc.idempotency_requests
    WHERE actor_id = $1 AND operation = $2 AND request_key = $3
  `, requestKey)).rows[0];

  if (previous) {
    if (previous.payload_hash !== payloadHash) {
      return walletError(409, 'IDEMPOTENCY_KEY_REUSED', 'The key was used for a different request.');
    }
    if (previous.http_status === 200 && previous.response_body) {
      return { status: 200, body: previous.response_body };
    }
    return inProgress();
  }

  await client.query(`
    INSERT INTO xh_poc.idempotency_requests (actor_id, operation, request_key, payload_hash)
    VALUES ($1, $2, $3, $4)
  `, [...requestKey, payloadHash]);

  const result = await write();
  if (result.status !== 200) return result;

  await client.query(`
    UPDATE xh_poc.idempotency_requests SET http_status = 200, response_body = $4
    WHERE actor_id = $1 AND operation = $2 AND request_key = $3
  `, [...requestKey, JSON.stringify(result.body)]);
  return result;
}

export function createWalletWrite<T>(
  pool: Pool | undefined,
  fields: [string, string],
  validationMessage: string,
  unavailableMessage: string,
  execute: (client: PoolClient, request: WalletWriteRequest) => Promise<WalletResult<T>>,
): Handler<PocJwtEnv> {
  return async (c) => {
    const actorId = c.get('userId');
    if (!isPocUuid(actorId)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'A valid access token is required.' } }, 401);
    }

    const contentType = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    const input = contentType === 'application/json'
      ? await c.req.json<Record<string, unknown>>().catch(() => null)
      : null;
    const first = input?.[fields[0]];
    const second = input?.[fields[1]];
    const key = c.req.header('Idempotency-Key');
    if (!input || Object.keys(input).length !== 2 || !isPocUuid(first) || !isPocUuid(second) ||
        !key || !/^[!-~]{1,128}$/.test(key)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: validationMessage } }, 400);
    }

    let client: PoolClient | undefined;
    let transactionOpen = false;
    let discardConnection = false;
    try {
      if (!pool) throw new Error('Database is not configured.');
      client = await pool.connect();
      transactionOpen = true;
      await client.query('BEGIN');
      const result = await execute(client, {
        actorId, key, ids: [first.toLowerCase(), second.toLowerCase()],
      });
      await client.query(result.status === 200 ? 'COMMIT' : 'ROLLBACK');
      transactionOpen = false;
      return c.json(result.body, result.status);
    } catch {
      if (transactionOpen && client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discardConnection = true;
        }
      }
      return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: unavailableMessage } }, 503);
    } finally {
      client?.release(discardConnection);
    }
  };
}
