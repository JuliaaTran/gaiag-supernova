import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { createApp } from './app.js';

const connectionString = process.env.DATABASE_URL?.trim();
const pool = connectionString
  ? new Pool({
      connectionString,
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    })
  : undefined;

// An idle connection can fail during a DB outage. Keep the HTTP server running.
pool?.on('error', () => {
  console.warn('An idle PostgreSQL connection was lost.');
});

const app = createApp(async () => {
  if (!pool) {
    throw new Error('DATABASE_URL is not configured.');
  }

  await pool.query('SELECT 1');
}, process.env.JWT_SECRET, pool);

const port = Number(process.env.PORT) || 3000;
serve({ fetch: app.fetch, port }, ({ port: listeningPort }) => {
  console.log(`HTTP server listening on port ${listeningPort}.`);
});
