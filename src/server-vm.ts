import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { startPoolMetrics } from './poc-pool-metrics.js';
import { createApp } from './app.js';
import { isPocUuid } from './poc-ids.js';
import { startMediaCleanup } from './poc-media-cleanup.js';
import { createR2MediaStore } from './poc-media-store.js';
import { startWalletJobWorker } from './poc-wallet-jobs.js';

const connectionString = process.env.DATABASE_URL?.trim();
const pool = connectionString
  ? new Pool({
      connectionString,
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    })
  : undefined;

if (pool && process.env.POC_POOL_METRICS === 'true') startPoolMetrics(pool);

// An idle connection can fail during a DB outage. Keep the HTTP server running.
pool?.on('error', () => {
  console.warn('An idle PostgreSQL connection was lost.');
});

const mediaStore = createR2MediaStore(process.env);
const allowedOrigins = process.env.POC_FE_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean);
const app = createApp(async () => {
  if (!pool) {
    throw new Error('DATABASE_URL is not configured.');
  }

  await pool.query('SELECT 1');
}, process.env.JWT_SECRET, pool, mediaStore, allowedOrigins, {
  runId: process.env.POC_FIXTURE_RUN_ID,
  classId: process.env.POC_FIXTURE_CLASS_ID,
});

const port = Number(process.env.PORT) || 3000;
const workerEnabled = process.env.POC_JOB_WORKER_ENABLED === 'true';
const jobActorId = process.env.POC_JOB_ACTOR_ID;
if (workerEnabled && (!pool || !isPocUuid(jobActorId))) {
  throw new Error('The PoC job worker requires DATABASE_URL and a valid POC_JOB_ACTOR_ID.');
}

serve({ fetch: app.fetch, port }, ({ port: listeningPort }) => {
  console.log(`HTTP server listening on port ${listeningPort}.`);
  if (workerEnabled && pool && isPocUuid(jobActorId)) startWalletJobWorker(pool, jobActorId);
  if (pool && mediaStore && process.env.POC_MEDIA_CLEANUP_ENABLED === 'true') startMediaCleanup(pool, mediaStore);
});
