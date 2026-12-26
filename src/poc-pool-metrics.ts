import type { Pool, PoolClient } from 'pg';
import { performance } from 'node:perf_hooks';

type ConnectCallback = Parameters<Pool['connect']>[0];

// Opt-in observation only. Preserve pg's promise and callback connect APIs.
export function startPoolMetrics(pool: Pool, intervalMs = 5000) {
  const connect = pool.connect.bind(pool);
  const active = new Set<PoolClient>();
  let peakActive = 0, peakWaiting = 0;
  let count = 0, errors = 0, timeouts = 0, maxMs = 0;
  let samples: number[] = [];
  let windowStart = new Date().toISOString();

  function observe() {
    peakActive = Math.max(peakActive, active.size);
    peakWaiting = Math.max(peakWaiting, pool.waitingCount);
  }

  pool.on('acquire', (client) => { active.add(client); observe(); });
  pool.on('release', (_error, client) => { active.delete(client); observe(); });
  pool.on('remove', (client) => { active.delete(client); observe(); });

  function record(start: number, error?: unknown) {
    if (error) {
      errors++;
      // pg-pool's queue timeout and connection-establishment timeout.
      if (error instanceof Error &&
          /^(timeout exceeded when trying to connect|Connection terminated due to connection timeout)$/.test(error.message)) {
        timeouts++;
      }
    } else {
      const ms = performance.now() - start;
      count++;
      maxMs = Math.max(maxMs, ms);
      if (samples.length < 10000) samples.push(ms);
    }
    observe();
  }

  function measuredConnect(): Promise<PoolClient>;
  function measuredConnect(cb: ConnectCallback): void;
  function measuredConnect(cb?: ConnectCallback): Promise<PoolClient> | void {
    const start = performance.now();
    if (cb) {
      connect((err, client, done) => {
        record(start, err);
        cb(err, client, done);
      });
      observe();
      return;
    }
    const pending = connect();
    observe();
    return pending.then(
      client => { record(start); return client; },
      error => { record(start, error); throw error; },
    );
  }
  pool.connect = measuredConnect;

  function flush() {
    const now = new Date().toISOString();
    observe();
    samples.sort((a, b) => a - b);
    const percentile = (p: number) => count > 0 && samples.length === count
      ? Number(samples[Math.ceil(p * count) - 1].toFixed(3)) : null;
    console.log(JSON.stringify({
      metric: 'poc_db_pool', window_start: windowStart, timestamp: now,
      max_connections: pool.options.max, total: pool.totalCount,
      active: active.size, idle: pool.idleCount, waiting: pool.waitingCount,
      peak_active: peakActive, peak_waiting: peakWaiting,
      acquisition_count: count, acquisition_errors: errors, acquisition_timeouts: timeouts,
      acquisition_p50_ms: percentile(0.50), acquisition_p95_ms: percentile(0.95),
      acquisition_max_ms: count ? Number(maxMs.toFixed(3)) : null,
      acquisition_samples_complete: samples.length === count,
    }));
    windowStart = now;
    count = errors = timeouts = maxMs = 0;
    samples = [];
    peakActive = active.size;
    peakWaiting = pool.waitingCount;
  }
  const timer = setInterval(flush, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); flush(); };
}
