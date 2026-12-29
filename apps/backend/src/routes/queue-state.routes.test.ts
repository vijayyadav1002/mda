import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import queueStateRoutes, { QUEUE_STATE_BODY_LIMIT_BYTES } from './queue-state.routes.js';
import { redis } from '../services/redis.js';

async function buildApp() {
  const app = Fastify({ bodyLimit: 50 * 1024 * 1024 });
  app.addHook('onRequest', async (request) => {
    (request as any).user = { id: '42', role: 'editor' };
  });
  await app.register(queueStateRoutes);
  return app;
}

describe('PUT /api/queue-state body size limit', () => {
  it('rejects payloads larger than QUEUE_STATE_BODY_LIMIT_BYTES with 413', async () => {
    const app = await buildApp();
    try {
      const oversized = JSON.stringify({ queue: ['x'.repeat(QUEUE_STATE_BODY_LIMIT_BYTES + 1024)] });
      const res = await app.inject({
        method: 'PUT',
        url: '/api/queue-state',
        headers: { 'content-type': 'application/json' },
        payload: oversized,
      });
      assert.equal(res.statusCode, 413);
    } finally {
      await app.close();
    }
  });

  it('accepts payloads within the body size limit', async () => {
    const app = await buildApp();
    const setMock = mock.method(redis, 'set', async () => 'OK' as any);
    try {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/queue-state',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ queue: [{ id: 'job-1', status: 'done' }] }),
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { ok: true });
      assert.equal(setMock.mock.callCount(), 1);
    } finally {
      setMock.mock.restore();
      await app.close();
    }
  });
});
