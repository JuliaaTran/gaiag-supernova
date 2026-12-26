import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { cleanExpiredMedia } from '../dist/poc-media-cleanup.js';
import { createR2MediaStore, finalMediaKey, pendingMediaKey } from '../dist/poc-media-store.js';

const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, '127.0.0.1');
assert.equal(db.pathname, '/xh_b06_test', 'Use a fresh local xh_b06_test fixture');
const read = (path) => readFile(new URL(`../database/${path}`, import.meta.url), 'utf8');
const passwords = JSON.parse(await read('private/credentials.json'));
const fixture = JSON.parse(await read('fixtures/manifest.json'));
const pool = new Pool({ connectionString: db.href, connectionTimeoutMillis: 2000, query_timeout: 2000 });
const objects = new Map();
let copies = 0;
let sourceChanged = false;
const storage = {
  async signUpload(key) { return `https://storage.invalid/${key}`; },
  async signRead(key) { return `https://storage.invalid/${key}`; },
  async head(key) { return objects.get(key); },
  async copy(source, target, etag) {
    const object = objects.get(source);
    if (sourceChanged || !object || object.etag !== etag) return false;
    objects.set(target, { ...object });
    copies++;
    return true;
  },
  async remove(key) { objects.delete(key); },
};

const log = (message) => console.log(new Date().toISOString(), message);
const origin = 'http://localhost:5173';
const app = createApp(async () => {}, randomBytes(32).toString('hex'), pool, storage, [origin]);
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
try {
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(path, { method = 'GET', token, body } = {}, status, code) {
    const res = await fetch(base + path, { method, headers: {
      ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }),
    }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, status, path);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const shape = await res.json();
    if (code) assert.equal(shape.error.code, code, path);
    return shape.data;
  }

  // Exercise the real signer offline with throwaway inputs. No request goes to R2 here.
  const signer = createR2MediaStore({ R2_ACCOUNT_ID: '0'.repeat(32), R2_BUCKET_NAME: 'poc-test',
    R2_ACCESS_KEY_ID: 'unused-test-key', R2_SECRET_ACCESS_KEY: 'unused-test-secret' });
  const issued = new Date();
  const signedPut = new URL(await signer.signUpload('poc/b06/pending/test.png', 102400, issued));
  const signedGet = new URL(await signer.signRead('poc/b06/ready/test.png', issued));
  assert.equal(signedPut.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(signedGet.searchParams.get('X-Amz-Expires'), '300');
  const signedHeaders = signedPut.searchParams.get('X-Amz-SignedHeaders').split(';');
  assert.ok(signedHeaders.includes('content-type') && signedHeaders.includes('content-length'));
  log('Offline SDK signing PASS: PUT signs Content-Type and Content-Length; both URLs expire after 300s.');

  for (const [candidate, expected] of [[origin, origin], ['https://unlisted.invalid', null]]) {
    const res = await fetch(base + '/poc/uploads/presign', { method: 'OPTIONS', headers: { Origin: candidate,
      'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    assert.equal(res.headers.get('access-control-allow-origin'), expected);
  }
  log('API CORS preflight PASS: origin allowlist; R2 bucket CORS not exercised.');

  const tokens = {};
  for (const name of ['student-01', 'student-02', 'teacher-a', 'student-b01']) {
    const data = await call('/poc/auth', { method: 'POST', body: { username: name, password: passwords[name] } }, 200);
    tokens[name] = data.access_token;
  }
  const owner = tokens['student-01'];
  const body = { class_id: fixture.classes['class-a'], group_id: fixture.groups['group-01'].group_id,
    content_type: 'image/png', size_bytes: 102400 };
  const presign = (token, input = body, status = 201, code) =>
    call('/poc/uploads/presign', { method: 'POST', token, body: input }, status, code);
  const finalize = (id, token, status = 200, code) =>
    call(`/poc/uploads/${id}/finalize`, { method: 'POST', token }, status, code);
  const readUrl = (id, token, status = 200, code) => call(`/poc/uploads/${id}/read-url`, { token }, status, code);
  const png = { size: 102400, contentType: 'image/png', etag: 'fixture-etag' };

  await presign(undefined, body, 401, 'UNAUTHORIZED');
  await presign(owner, { ...body, size_bytes: 5000001 }, 413, 'FILE_TOO_LARGE');
  await presign(owner, { ...body, content_type: 'text/plain' }, 400, 'VALIDATION_ERROR');
  await presign(owner, { ...body, group_id: fixture.groups['group-02'].group_id }, 403, 'FORBIDDEN');
  await presign(owner, { ...body, class_id: fixture.classes['class-b'] }, 403, 'FORBIDDEN');
  log('Presign boundaries PASS: missing token, oversize, wrong MIME, cross-group and cross-class.');

  const { media_id: id, required_headers } = await presign(owner);
  assert.deepEqual(required_headers, { 'Content-Type': 'image/png' });
  await readUrl(id, owner, 409, 'UPLOAD_NOT_READY');
  await finalize(id, owner, 409, 'UPLOAD_NOT_READY');
  await finalize(id, tokens['student-02'], 404, 'NOT_FOUND');
  objects.set(pendingMediaKey(id), { ...png, size: 5000001 });
  await finalize(id, owner, 413, 'FILE_TOO_LARGE');
  objects.set(pendingMediaKey(id), { ...png, size: 102401 });
  await finalize(id, owner, 409, 'UPLOAD_METADATA_MISMATCH');
  objects.set(pendingMediaKey(id), png);
  sourceChanged = true;
  await finalize(id, owner, 409, 'UPLOAD_METADATA_MISMATCH');
  sourceChanged = false;

  const ready = await finalize(id, owner);
  assert.deepEqual(ready, { media_id: id, state: 'READY' });
  assert.deepEqual(await finalize(id, owner), ready);
  assert.equal(copies, 1);
  assert.equal(objects.has(pendingMediaKey(id)), false);
  assert.equal(objects.has(finalMediaKey(id)), true);
  assert.ok((await readUrl(id, owner)).read_url);
  assert.ok((await readUrl(id, tokens['teacher-a'])).read_url);
  await readUrl(id, tokens['student-02'], 404, 'NOT_FOUND');
  await readUrl(id, tokens['student-b01'], 404, 'NOT_FOUND');
  log('Finalize/read PASS: absent upload, oversized object, metadata mismatch, changed source, replay and media permissions.');

  const { media_id: orphan } = await presign(owner);
  objects.set(pendingMediaKey(orphan), png);
  objects.set(finalMediaKey(orphan), png);
  // Simulate a PUT that completed after the first pending deletion on the READY upload.
  objects.set(pendingMediaKey(id), png);
  await pool.query(`UPDATE xh_poc.media SET created_at = now() - interval '10 minutes',
    expires_at = now() - interval '2 minutes' WHERE id = ANY($1::uuid[])`, [[id, orphan]]);
  await finalize(orphan, owner, 409, 'UPLOAD_EXPIRED');
  assert.deepEqual(await finalize(id, owner), ready);
  assert.equal(await cleanExpiredMedia(pool, storage), true);
  assert.equal(await cleanExpiredMedia(pool, storage), true);
  assert.equal(await cleanExpiredMedia(pool, storage), false);
  assert.equal(objects.has(pendingMediaKey(id)), false);
  assert.equal(objects.has(finalMediaKey(id)), true);
  assert.equal(objects.has(pendingMediaKey(orphan)), false);
  assert.equal(objects.has(finalMediaKey(orphan)), false);
  const rows = (await pool.query('SELECT id, state, cleaned_at FROM xh_poc.media WHERE id = ANY($1::uuid[])', [[id, orphan]])).rows;
  assert.equal(rows.find((row) => row.id === id).state, 'READY');
  assert.equal(rows.find((row) => row.id === orphan).state, 'EXPIRED');
  assert.ok(rows.every((row) => row.cleaned_at));
  log('Cleanup PASS: expired pending/orphan files removed, READY file kept, repeat is a no-op.');
  log('RESULT: B-06 local API + PostgreSQL + storage double PASS. Live R2/CORS/unsigned GET/expired and tampered URL NOT_RUN. No deploy.');
} finally {
  try {
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } finally { await pool.end(); }
}
