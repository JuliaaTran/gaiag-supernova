import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { sign, verify } from 'hono/jwt';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { pocJwtOptions } from '../dist/poc-jwt.js';

const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, '127.0.0.1', 'Use a dedicated local PoC database');
assert.ok(['/xh_poc_local', '/xh_poc_test'].includes(db.pathname), 'Unexpected PoC database');
const read = (path) => readFile(new URL(`../database/${path}`, import.meta.url), 'utf8');
const passwords = JSON.parse(await read('private/credentials.json'));
const { users, classes, groups, items, tasks } = JSON.parse(await read('fixtures/manifest.json'));
const queries = await Promise.all([
  read('queries/01_membership.sql'), read('queries/02_task_scope.sql'), read('queries/03_wallet_snapshot.sql'),
]);
const pool = new Pool({ connectionString: db.href, connectionTimeoutMillis: 2000, query_timeout: 2000 });
const secret = randomBytes(32).toString('hex');
const app = createApp(async () => { await pool.query('SELECT 1'); }, secret, pool);
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
const log = (message) => console.log(new Date().toISOString(), message);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function snapshot() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const rows = (await client.query(queries[2])).rows;
    const ledger = (await client.query('SELECT * FROM xh_poc.ledger ORDER BY id')).rows;
    const ownership = (await client.query('SELECT * FROM xh_poc.ownership ORDER BY id')).rows;
    const requests = (await client.query('SELECT * FROM xh_poc.idempotency_requests ORDER BY actor_id, operation, request_key')).rows;
    assert.ok(rows.length > 0 && rows.every((row) => row.balanced), 'Wallet invariant failed');
    return { sha256: digest({ rows, ledger, ownership, requests }), wallets: rows.length,
      ledger: ledger.length, ownership: ownership.length, idempotency: requests.length };
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}

try {
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { token, body, key } = {}) => fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(key && { 'Idempotency-Key': key }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6000),
  });

  assert.equal((await request('/ready')).status, 200);
  const memberships = (await pool.query(queries[0])).rows;
  const taskScopes = (await pool.query(queries[1])).rows;
  const member = (username, groupId) => memberships.find((row) => row.username === username && row.group_id === groupId);
  const targetGroup = groups['group-01'];
  assert.equal(member('student-01', targetGroup.group_id)?.can_spend, true);
  assert.equal(member('student-02', targetGroup.group_id)?.can_spend, false);
  assert.equal(member('student-06', groups['group-02'].group_id)?.can_spend, true);
  assert.equal(member('student-06', targetGroup.group_id), undefined);
  const scopedTask = (code, classId, recipient) => taskScopes.some((row) =>
    row.task_code === code && row.class_id === classId && row.recipient === recipient);
  assert.ok(scopedTask('task-a-01', classes['class-a'], 'student-01'));
  assert.ok(scopedTask('task-b-01', classes['class-b'], 'student-b01'));
  log('Fixture scope verified with Minh’s membership and task queries.');

  const tokens = {};
  for (const username of ['student-01', 'student-02', 'student-06', 'teacher-a']) {
    const response = await request('/poc/auth', { body: { username, password: passwords[username] } });
    assert.equal(response.status, 200);
    const data = (await response.json()).data;
    tokens[username] = data.access_token;
    let claims;
    try { claims = await verify(data.access_token, secret, pocJwtOptions); }
    catch { throw new Error('Fixture login issued an invalid JWT'); }
    assert.equal(claims.sub, users[username].user_id);
    log(`Login ${username}: 200 with a verified JWT.`);
  }

  const ranking = (slug) => `/poc/leaderboard?class_id=${classes[slug]}`;
  const baseline = await snapshot();
  const expired = await sign({ sub: users['student-01'].user_id, iss: pocJwtOptions.iss,
    aud: pocJwtOptions.aud, exp: Math.floor(Date.now() / 1000) - 60 }, secret, pocJwtOptions.alg);
  for (const [name, token] of [['missing', undefined], ['invalid', 'invalid-token'], ['expired', expired]]) {
    const response = await request(ranking('class-a'), { token });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'UNAUTHORIZED');
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    log(`JWT ${name}: 401 UNAUTHORIZED.`);
  }

  const allowed = await request(ranking('class-a'), { token: tokens['student-01'] });
  assert.equal(allowed.status, 200);
  assert.ok(Array.isArray((await allowed.json()).data.entries));
  log('student-01 reads own class-a: 200.');

  const credit = (task) => ({ task_instance_id:tasks[task].task_instance_id, recipient_id:tasks[task].recipient_id });
  const spend = { wallet_id:targetGroup.wallet_id, item_id:items['item-01'].item_id };
  const deniedCases = [
    ['student reads class-b', 'student-01', ranking('class-b')],
    ['student attempts self-credit', 'student-01', '/poc/wallet/credit', credit('task-a-01')],
    ['student writes class-b', 'student-01', '/poc/wallet/credit', credit('task-b-01')],
    ['teacher writes outside assigned class', 'teacher-a', '/poc/wallet/credit', credit('task-b-01')],
    ['group member without can_spend', 'student-02', '/poc/wallet/spend', spend],
    ['member of a different group with can_spend there', 'student-06', '/poc/wallet/spend', spend],
  ];

  for (const [label, username, path, body] of deniedCases) {
    const before = await snapshot();
    const response = await request(path, { token:tokens[username], body, key:body ? randomUUID() : undefined });
    const error = await response.json();
    assert.equal(response.status, 403, label);
    assert.equal(error.error.code, 'FORBIDDEN', label);
    assert.equal(Object.hasOwn(error, 'data'), false, label);
    assert.equal(response.headers.get('cache-control'), 'no-store', label);
    const after = await snapshot();
    log(`${label}: 403 FORBIDDEN; before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
    assert.deepEqual(after, before, label);
  }

  assert.deepEqual(await snapshot(), baseline, 'The suite must leave the fixture unchanged');
  log('RESULT: B-02 local PASS. JWT, class and group fixture cases verified. Cloud E-B02: NOT_RUN.');
} finally {
  try {
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } finally {
    await pool.end();
  }
}
