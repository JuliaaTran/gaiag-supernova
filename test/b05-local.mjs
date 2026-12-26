import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { runDueWalletJob } from '../dist/poc-wallet-jobs.js';

const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, '127.0.0.1');
assert.equal(db.pathname, '/xh_b05_test', 'Use a fresh dedicated xh_b05_test database');
const read = (path) => readFile(new URL(`../database/${path}`, import.meta.url), 'utf8');
const credentials = JSON.parse(await read('private/credentials.json'));
const fixture = JSON.parse(await read('fixtures/manifest.json'));
const pool = new Pool({ connectionString: db.href, connectionTimeoutMillis: 2000, query_timeout: 2000 });
const secret = randomBytes(32).toString('hex');
const teacher = fixture.users['teacher-a'].user_id;
const wallet = fixture.groups['group-02'].wallet_id;
const job = fixture.tasks['task-a-job'];
const jobWallet = Object.values(fixture.users).find((user) => user.user_id === job.recipient_id).wallet_id;
const spend = { wallet_id: wallet, item_id: fixture.items['item-01'].item_id };
const timeoutKey = randomUUID();
const log = (label, data) => console.log(new Date().toISOString(), label, JSON.stringify(data));
let heldResponse;
let releaseResponse;
let worker;
const gate = new Promise((resolve) => { releaseResponse = resolve; });
const app = createApp(async () => { await pool.query('SELECT 1'); }, secret, pool);
const server = serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
  const response = await app.fetch(request);
  // Hold only the first response for this key, after the real handler has committed.
  if (request.headers.get('Idempotency-Key') === timeoutKey && !heldResponse) {
    heldResponse = { status: response.status, body: await response.clone().json() };
    await gate;
  }
  return response;
} });

async function snapshot(walletId) {
  return (await pool.query(`
    SELECT w.balance, w.opening_balance, w.expected_balance, w.entries, w.purchases,
      (SELECT count(*)::int FROM xh_poc.idempotency_requests) AS keys,
      (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id), '[]')
       FROM xh_poc.ledger l WHERE l.wallet_id = w.wallet_id) AS ledger,
      (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id), '[]')
       FROM xh_poc.ownership o WHERE o.wallet_id = w.wallet_id) AS ownership
    FROM xh_poc.wallet_audit w WHERE w.wallet_id = $1
  `, [walletId])).rows[0];
}

async function jobState() {
  return (await pool.query(`
    SELECT j.status, j.completed_at, j.due_at <= now() AS due,
      (SELECT count(*)::int FROM xh_poc.ledger WHERE business_key = j.business_key) AS effects
    FROM xh_poc.job_occurrences j WHERE j.business_key = 'job-01'
  `)).rows[0];
}

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(label);
}

async function startWorker() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  worker = spawn(process.execPath, ['dist/server-vm.js'], {
    windowsHide: true, stdio: 'ignore', env: { ...process.env, PORT: String(port), JWT_SECRET: secret,
      POC_JOB_WORKER_ENABLED: 'true', POC_JOB_ACTOR_ID: teacher },
  });
  await waitFor(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(500) })).status === 200; }
    catch { return false; }
  }, 'Worker process did not start');
  return worker.pid;
}

async function stopWorker() {
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    const exited = once(worker, 'exit');
    worker.kill();
    await exited;
  }
  worker = undefined;
}

try {
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}, signal = AbortSignal.timeout(6000)) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal,
  });

  const before = await snapshot(wallet);
  assert.equal(before.balance, 100);
  assert.equal(before.keys, 0);
  assert.equal(before.ledger.length, 0);
  assert.equal((await jobState()).status, 'pending');
  const login = await post('/poc/auth', { username: 'student-06', password: credentials['student-06'] });
  assert.equal(login.status, 200);
  const bearer = `Bearer ${(await login.json()).data.access_token}`;
  const buy = (key, signal) => post('/poc/wallet/spend', spend, { Authorization: bearer, 'Idempotency-Key': key }, signal);

  // The test-only trigger proves debit and ledger insert were visible inside the failed transaction.
  await pool.query(`
    CREATE SEQUENCE xh_poc.b05_fault_seen;
    CREATE FUNCTION xh_poc.b05_fault_at_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM xh_poc.wallets WHERE id = NEW.wallet_id AND balance = 90)
         AND EXISTS (SELECT 1 FROM xh_poc.ledger WHERE id = NEW.ledger_id AND delta = -10) THEN
        PERFORM nextval('xh_poc.b05_fault_seen');
      END IF;
      RAISE EXCEPTION 'B05 fixture-only ownership failure';
    END;
    $$;
    CREATE TRIGGER b05_fault BEFORE INSERT ON xh_poc.ownership
      FOR EACH ROW EXECUTE FUNCTION xh_poc.b05_fault_at_ownership();
  `);
  const failedKey = randomUUID();
  try {
    const failed = await buy(failedKey);
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).error.code, 'SERVICE_UNAVAILABLE');
    assert.equal((await pool.query('SELECT is_called FROM xh_poc.b05_fault_seen')).rows[0].is_called, true);
    assert.deepEqual(await snapshot(wallet), before);
    log('Rollback PASS', { status: failed.status, debitAndLedgerSeenInsideTransaction: true, before, after: await snapshot(wallet) });
  } finally {
    await pool.query('DROP TRIGGER b05_fault ON xh_poc.ownership; DROP FUNCTION xh_poc.b05_fault_at_ownership(); DROP SEQUENCE xh_poc.b05_fault_seen');
  }

  await assert.rejects(buy(timeoutKey, AbortSignal.timeout(1500)), { name: 'TimeoutError' });
  await waitFor(() => Boolean(heldResponse), 'Original spend did not finish');
  assert.equal(heldResponse.status, 200);
  const committed = await snapshot(wallet);
  assert.equal(committed.balance, 90);
  assert.equal(committed.ledger.length, 1);
  assert.equal(committed.ownership.length, 1);
  releaseResponse();
  const replay = await buy(timeoutKey);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), heldResponse.body);
  assert.deepEqual(await snapshot(wallet), committed);
  log('Timeout/retry PASS', { client: 'TimeoutError', originalCommitted: true, replay: 200,
    sameResponse: true, before, afterOriginalAndReplay: committed });

  const jobBefore = await snapshot(jobWallet);
  await pool.query("UPDATE xh_poc.job_occurrences SET due_at = now() + interval '5 seconds' WHERE business_key = 'job-01'");
  const oldPid = await startWorker();
  assert.equal((await jobState()).due, false);
  await stopWorker();
  await waitFor(async () => (await jobState()).due, 'Job did not become due while the worker was stopped');
  assert.equal((await jobState()).status, 'pending');
  assert.equal((await jobState()).effects, 0);
  const newPid = await startWorker();
  await waitFor(async () => (await jobState()).status === 'done', 'Restarted worker did not catch up');
  const processed = await jobState();
  const afterJob = await snapshot(jobWallet);
  assert.equal(processed.effects, 1);
  assert.equal(afterJob.balance, jobBefore.balance + job.reward_points);
  assert.equal(afterJob.ledger.length, jobBefore.ledger.length + 1);
  assert.equal(await runDueWalletJob(pool, teacher, 'job-01'), false);
  assert.equal(await runDueWalletJob(pool, teacher, 'job-01'), false);
  assert.deepEqual(await jobState(), processed);
  assert.deepEqual(await snapshot(jobWallet), afterJob);
  log('Job restart/replay PASS', { previousPid: oldPid, restartedPid: newPid, businessKey: 'job-01',
    before: jobBefore, after: afterJob, processed, repeatCalls: 2 });
  log('RESULT: E-B05 local PASS', { deployment: 'NOT_RUN' });
} finally {
  releaseResponse();
  await stopWorker();
  if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await pool.end();
}
