import type { Pool } from 'pg';
import { mediaTransaction } from './poc-media.js';
import { finalMediaKey, type MediaStore } from './poc-media-store.js';

export async function cleanExpiredMedia(pool: Pool, store: MediaStore): Promise<boolean> {
  return mediaTransaction(pool, async (client) => {
    const row = (await client.query<{ id: string; pending_key: string; state: string }>(`
      SELECT id, pending_key, state FROM xh_poc.media
      WHERE cleaned_at IS NULL AND expires_at < clock_timestamp() - interval '1 minute'
      ORDER BY expires_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    `)).rows[0];
    if (!row) return false;

    await store.remove(row.pending_key);
    // A copy that succeeded before a DB failure may have left an unlinked final object.
    if (row.state !== 'READY') await store.remove(finalMediaKey(row.id));
    await client.query(`
      UPDATE xh_poc.media
      SET cleaned_at = now(), state = CASE WHEN state = 'READY' THEN 'READY' ELSE 'EXPIRED' END
      WHERE id = $1
    `, [row.id]);
    return true;
  });
}

export function startMediaCleanup(pool: Pool, store: MediaStore) {
  const poll = async () => {
    try {
      for (let count = 0; count < 20; count++) {
        if (!await cleanExpiredMedia(pool, store)) break;
      }
    } catch {
      console.warn('PoC media cleanup failed and will retry.');
    } finally { setTimeout(poll, 60_000).unref(); }
  };
  void poll();
}
