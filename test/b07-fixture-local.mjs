import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hash } from 'argon2';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';

const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, '127.0.0.1');
assert.equal(db.pathname, '/xh_b07_test', 'Use a fresh local xh_b07_test database');
const pool = new Pool({ connectionString: db.href, max: 8, connectionTimeoutMillis: 3000, query_timeout: 10000 });
const log = (message) => console.log(new Date().toISOString(), message);

try {
  const version = (await pool.query('SHOW server_version')).rows[0].server_version;
  assert.equal((await pool.query("SELECT to_regnamespace('xh_poc') AS schema")).rows[0].schema, null,
    'Use a fresh database without the xh_poc schema');
  await pool.query(await readFile(new URL('../database/schema.sql', import.meta.url), 'utf8'));

  const classId = randomUUID();
  const otherClass = randomUUID();
  const student = randomUUID();
  const second = randomUUID();
  const outsider = randomUUID();
  const teacher = randomUUID();
  const password = randomBytes(24).toString('hex');
  const passwordHash = await hash(password);
  const runId = `local-b07-${randomUUID()}`;
  const secret = randomBytes(32).toString('hex');
  const task = randomUUID();
  await pool.query("INSERT INTO xh_poc.classes (id, code) VALUES ($1, 'class-load'), ($2, 'class-demo')", [classId, otherClass]);
  await pool.query(`INSERT INTO xh_poc.users (id, username, password_hash) VALUES
    ($1, 'load-a', $5), ($2, 'load-b', $5), ($3, 'demo-a', $5), ($4, 'load-teacher', $5)`,
  [student, second, outsider, teacher, passwordHash]);
  await pool.query(`INSERT INTO xh_poc.class_memberships (class_id, user_id, role) VALUES
    ($1, $3, 'STUDENT'), ($1, $4, 'STUDENT'), ($2, $5, 'STUDENT'), ($1, $6, 'TEACHER')`,
  [classId, otherClass, student, second, outsider, teacher]);
  await pool.query('INSERT INTO xh_poc.wallets (class_id, owner_user_id) VALUES ($1, $2), ($3, $4)',
    [classId, student, otherClass, outsider]);
  await pool.query("INSERT INTO xh_poc.task_instances (id, class_id, code, reward_points) VALUES ($1, $2, 'baseline', 10)", [task, classId]);
  await pool.query('INSERT INTO xh_poc.task_assignments (task_instance_id, recipient_id, class_id) VALUES ($1, $2, $3)', [task, student, classId]);

  const app = (run) => createApp(async () => {}, secret, pool, undefined, [], run);
  const active = app({ runId, classId });
  const disabled = app();
  const reuseInAnotherRun = app({ runId: `${runId}-next`, classId });
  async function post(path, body, { server = active, token, key } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (key !== undefined) headers['Idempotency-Key'] = key;
    const response = await server.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() };
  }
  async function login(username) {
    const result = await post('/poc/auth', { username, password });
    assert.equal(result.status, 200);
    return result.body.data.access_token;
  }
  const [ownerToken, secondToken, outsiderToken, teacherToken] = await Promise.all(
    ['load-a', 'load-b', 'demo-a', 'load-teacher'].map(login));
  const credit = await post('/poc/wallet/credit', { task_instance_id: task, recipient_id: student },
    { token: teacherToken, key: 'b07-baseline' });
  assert.equal(credit.status, 200);
  assert.equal(credit.body.data.balance, 10);

  async function snapshot() {
    const wallets = (await pool.query('SELECT * FROM xh_poc.wallets ORDER BY id')).rows;
    const ledger = (await pool.query('SELECT * FROM xh_poc.ledger ORDER BY id')).rows;
    const requests = (await pool.query('SELECT * FROM xh_poc.idempotency_requests ORDER BY actor_id, operation, request_key')).rows;
    return { wallets, ledger, requests };
  }
  const before = await snapshot();
  const body = { class_id: classId, event_type: 'load_probe' };
  const key = 'same-request';
  const call = (token, requestKey, input = body, server = active) =>
    post('/poc/fixture/events', input, { token, key: requestKey, server });
  const expect = (result, status, code) => {
    assert.equal(result.status, status);
    if (code) assert.equal(result.body.error.code, code);
  };

  log(`PostgreSQL ${version}; run_id=${runId}; database=xh_b07_test`);
  expect(await call(undefined, key), 401, 'UNAUTHORIZED');
  expect(await call(outsiderToken, key), 403, 'FORBIDDEN');
  expect(await call(teacherToken, key), 403, 'FORBIDDEN');
  expect(await call(ownerToken, key, { ...body, class_id: otherClass }), 403, 'FORBIDDEN');
  expect(await call(ownerToken, key, body, disabled), 403, 'FORBIDDEN');
  expect(await call(ownerToken, undefined), 400, 'VALIDATION_ERROR');
  expect(await call(ownerToken, 'invalid key'), 400, 'VALIDATION_ERROR');
  expect(await call(ownerToken, key, { ...body, event_type: 'other' }), 400, 'VALIDATION_ERROR');
  expect(await call(ownerToken, key, { ...body, run_id: 'client-value' }), 400, 'VALIDATION_ERROR');
  assert.equal((await pool.query('SELECT id FROM xh_poc.fixture_events')).rowCount, 0);
  log('PASS unauthorized 401, wrong actor/class/role or disabled run 403, invalid input 400; zero fixture rows.');

  const concurrent = await Promise.all(Array.from({ length: 20 }, () => call(ownerToken, key)));
  const first = concurrent[0];
  expect(first, 201);
  for (const reply of concurrent) assert.deepEqual(reply, first);
  assert.deepEqual(await call(ownerToken, key), first);
  expect(await call(ownerToken, key, body, reuseInAnotherRun), 409, 'IDEMPOTENCY_KEY_REUSED');
  log(`PASS 20 concurrent requests and one retry returned 201 with one event_id=${first.body.data.event_id}; cross-run key reuse returned 409.`);

  const other = await call(secondToken, key);
  expect(other, 201);
  assert.notEqual(other.body.data.event_id, first.body.data.event_id);
  const { rows } = await pool.query(`SELECT id, actor_id, class_id, run_id, request_key, event_type
    FROM xh_poc.fixture_events`);
  assert.equal(rows.length, 2);
  for (const [actor, result] of [[student, first], [second, other]]) {
    assert.deepEqual(rows.find((row) => row.actor_id === actor), {
      id: result.body.data.event_id, actor_id: actor, class_id: classId, run_id: runId,
      request_key: key, event_type: 'load_probe',
    });
  }
  assert.deepEqual(await snapshot(), before);
  log('PASS 2 independent actors created exactly 2 fixture rows with server run_id.');
  log('PASS full wallet, ledger and wallet idempotency snapshots unchanged; 2 wallets, 1 ledger row, credited balance 10.');
} finally {
  await pool.end();
}
