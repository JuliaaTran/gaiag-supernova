import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sign } from 'hono/jwt';
import { createApp } from '../dist/app.js';

const secret = randomBytes(32).toString('hex');
const app = createApp(async () => {}, secret);
const claims = { iss: 'gaiag-supernova', aud: 'xhdev-13-poc', sub: '101cac30-6d3a-53dc-810f-6a69d8299f14' };
const protectedRoutes = [
  { method: 'GET', path: '/poc/leaderboard?class_id=4ae8f30d-37e0-568b-80c1-5e3dd913fb25', downstreamStatus: 503 },
  { method: 'POST', path: '/poc/wallet/credit', downstreamStatus: 503,
    payload: { task_instance_id: 'a0088a09-f57a-50aa-a989-d9b1997afade', recipient_id: claims.sub } },
  { method: 'POST', path: '/poc/wallet/spend', downstreamStatus: 503,
    payload: { wallet_id: 'd964226b-0ef5-53e6-a2a3-ec089c2068d2', item_id: '78515cee-68a6-5626-8439-5ff60cf4e152' } },
];
let server;
let baseUrl;

before(async () => {
  baseUrl = await new Promise((resolve, reject) => {
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, ({ port }) => {
      resolve(`http://127.0.0.1:${port}`);
    });
    server.once('error', reject);
  });
});

after(async () => {
  if (server?.listening) {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

for (const { method, path, downstreamStatus, payload } of protectedRoutes) {
  test(`${method} ${path} checks JWT before handling the request`, async (t) => {
    const future = { ...claims, exp: Math.floor(Date.now() / 1000) + 60 };
    const tokens = [
      { name: 'missing token', value: undefined },
      { name: 'malformed token', value: 'invalid-token' },
      { name: 'incorrect signature', value: await sign(future, randomBytes(32).toString('hex'), 'HS256') },
      { name: 'expired token', value: await sign({ ...future, exp: future.exp - 120 }, secret, 'HS256') },
      { name: 'missing expiry', value: await sign(claims, secret, 'HS256') },
    ];

    for (const { name, value } of tokens) {
      await t.test(`${name} returns 401`, async () => {
        const headers = value === undefined ? {} : { Authorization: `Bearer ${value}` };
        const response = await fetch(`${baseUrl}${path}`, { method, headers });

        assert.equal(response.status, 401);
        assert.equal(response.headers.get('www-authenticate'), 'Bearer');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await response.json(), {
          error: { code: 'UNAUTHORIZED', message: 'A valid access token is required.' },
        });
      });
    }

    await t.test(`valid token reaches the downstream response (${downstreamStatus})`, async () => {
      const token = await sign(future, secret, 'HS256');
      const body = payload ? JSON.stringify(payload) : undefined;
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'jwt-test' },
        body,
      });

      assert.equal(response.status, downstreamStatus);
      await response.text();
    });
  });
}
