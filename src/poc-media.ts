import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Pool, PoolClient } from 'pg';
import { isPocUuid } from './poc-ids.js';
import type { PocJwtEnv } from './poc-jwt.js';
import { finalMediaKey, mediaContentType, mediaMaxBytes, mediaUrlSeconds, pendingMediaKey,
  type MediaStore } from './poc-media-store.js';

type MediaRow = {
  id: string; class_id: string; group_id: string | null; owner_user_id: string;
  pending_key: string; final_key: string | null; content_type: string; size_bytes: number;
  state: 'PENDING' | 'READY' | 'EXPIRED'; expired: boolean;
};

function fail(c: Context<PocJwtEnv>, status: 400 | 401 | 403 | 404 | 409 | 413 | 503, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

const notFound = (c: Context<PocJwtEnv>) => fail(c, 404, 'NOT_FOUND', 'Media not found.');
const notReady = (c: Context<PocJwtEnv>) => fail(c, 409, 'UPLOAD_NOT_READY', 'Upload is not ready.');
const mismatch = (c: Context<PocJwtEnv>) => fail(c, 409, 'UPLOAD_METADATA_MISMATCH', 'Uploaded object metadata does not match.');
const unavailable = (c: Context<PocJwtEnv>) => fail(c, 503, 'SERVICE_UNAVAILABLE', 'Media storage is unavailable.');
const expiry = (issuedAt: Date) => new Date(issuedAt.getTime() + mediaUrlSeconds * 1000);
const finalized = (c: Context<PocJwtEnv>, id: string) => c.json({ data: { media_id: id, state: 'READY' } });

async function membership(db: Pick<Pool, 'query'>, actor: string, classId: string, groupId: string | null) {
  const result = await db.query<{ role: string; in_group: boolean }>(`
    SELECT cm.role, ($3::uuid IS NULL OR EXISTS (
      SELECT 1 FROM xh_poc.group_memberships gm
      WHERE gm.class_id = cm.class_id AND gm.user_id = cm.user_id AND gm.group_id = $3
    )) AS in_group
    FROM xh_poc.class_memberships cm WHERE cm.user_id = $1 AND cm.class_id = $2
  `, [actor, classId, groupId]);
  return result.rows[0];
}

export async function mediaTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}

export function createPocMedia(pool: Pool | undefined, store: MediaStore | undefined) {
  const app = new Hono<PocJwtEnv>();
  app.use('*', async (c, next) => {
    if (!isPocUuid(c.get('userId'))) {
      c.header('WWW-Authenticate', 'Bearer');
      return fail(c, 401, 'UNAUTHORIZED', 'A valid access token is required.');
    }
    await next();
  });

  app.post('/presign', async (c) => {
    const json = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
    const input = json ? await c.req.json<Record<string, unknown>>().catch(() => null) : null;
    if (!input || !Object.keys(input).every((key) => ['class_id', 'group_id', 'content_type', 'size_bytes'].includes(key)) ||
        !isPocUuid(input.class_id) || (input.group_id !== undefined && !isPocUuid(input.group_id)) ||
        input.content_type !== mediaContentType || typeof input.size_bytes !== 'number' ||
        !Number.isSafeInteger(input.size_bytes) || input.size_bytes < 1) {
      return fail(c, 400, 'VALIDATION_ERROR', 'A class, PNG content type and positive file size are required.');
    }
    if (input.size_bytes > mediaMaxBytes) return fail(c, 413, 'FILE_TOO_LARGE', 'File exceeds 5000000 bytes.');
    if (!pool || !store) return unavailable(c);

    try {
      const actor = c.get('userId');
      const group = input.group_id ?? null;
      const member = await membership(pool, actor, input.class_id, group);
      if (!member?.in_group) return fail(c, 403, 'FORBIDDEN', 'You do not have access to this class or group.');
      const id = randomUUID();
      const key = pendingMediaKey(id);
      const issuedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
      const expires = expiry(issuedAt);
      const url = await store.signUpload(key, input.size_bytes, issuedAt);
      await pool.query(`
        INSERT INTO xh_poc.media (id, class_id, group_id, owner_user_id, pending_key, content_type, size_bytes, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [id, input.class_id, group, actor, key, mediaContentType, input.size_bytes, expires]);
      return c.json({ data: { media_id: id, upload_url: url,
        required_headers: { 'Content-Type': mediaContentType }, expires_at: expires.toISOString() } }, 201);
    } catch { return unavailable(c); }
  });

  app.post('/:media_id/finalize', async (c) => {
    const id = c.req.param('media_id');
    if (!isPocUuid(id)) return fail(c, 400, 'VALIDATION_ERROR', 'A valid media ID is required.');
    if (!pool || !store) return unavailable(c);

    try {
      let pendingToRemove: string | undefined;
      const result = await mediaTransaction(pool, async (client) => {
        const media = (await client.query<MediaRow>(`
          SELECT *, expires_at <= clock_timestamp() AS expired FROM xh_poc.media WHERE id = $1 FOR UPDATE
        `, [id])).rows[0];
        const actor = c.get('userId');
        if (!media || media.owner_user_id !== actor ||
            !(await membership(client, actor, media.class_id, media.group_id))?.in_group) return notFound(c);
        if (media.state === 'READY') return finalized(c, media.id);
        if (media.expired || media.state === 'EXPIRED') {
          return fail(c, 409, 'UPLOAD_EXPIRED', 'Upload has expired.');
        }

        const pending = await store.head(media.pending_key);
        if (!pending) return notReady(c);
        if (pending.size !== undefined && pending.size > mediaMaxBytes) {
          return fail(c, 413, 'FILE_TOO_LARGE', 'File exceeds 5000000 bytes.');
        }
        if (pending.size !== media.size_bytes || pending.contentType !== media.content_type || !pending.etag) {
          return mismatch(c);
        }
        const target = finalMediaKey(media.id);
        if (!await store.copy(media.pending_key, target, pending.etag)) return mismatch(c);
        const copied = await store.head(target);
        if (copied?.size !== media.size_bytes || copied.contentType !== media.content_type) return mismatch(c);
        await client.query(`
          UPDATE xh_poc.media SET final_key = $2, state = 'READY', ready_at = now() WHERE id = $1
        `, [media.id, target]);
        pendingToRemove = media.pending_key;
        return finalized(c, media.id);
      });
      if (pendingToRemove) {
        // Sweep again after URL expiry in case an outstanding PUT recreates this object.
        try { await store.remove(pendingToRemove); } catch { /* Background cleanup will retry. */ }
      }
      return result;
    } catch { return unavailable(c); }
  });

  app.get('/:media_id/read-url', async (c) => {
    const id = c.req.param('media_id');
    if (!isPocUuid(id)) return fail(c, 400, 'VALIDATION_ERROR', 'A valid media ID is required.');
    if (!pool || !store) return unavailable(c);

    try {
      const media = (await pool.query<MediaRow>('SELECT * FROM xh_poc.media WHERE id = $1', [id])).rows[0];
      if (!media) return notFound(c);
      const actor = c.get('userId');
      const member = await membership(pool, actor, media.class_id, media.group_id);
      if (!(member?.role === 'TEACHER' || (media.owner_user_id === actor && member?.in_group))) return notFound(c);
      if (media.state !== 'READY' || !media.final_key) return notReady(c);
      const issuedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
      const url = await store.signRead(media.final_key, issuedAt);
      return c.json({ data: { read_url: url, expires_at: expiry(issuedAt).toISOString() } });
    } catch { return unavailable(c); }
  });

  return app;
}
