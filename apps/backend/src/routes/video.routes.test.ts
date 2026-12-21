import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import videoRoutes from './video.routes.js';

async function buildApp(user?: { id: number; role: string }) {
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    if (user) {
      (request as any).user = user;
    }
  });
  await app.register(videoRoutes);
  return app;
}

describe('DELETE /video/:id/cleanup role check', () => {
  it('rejects readonly users with 403', async () => {
    const app = await buildApp({ id: 2, role: 'readonly' });
    try {
      const res = await app.inject({ method: 'DELETE', url: '/video/1/cleanup' });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: 'Forbidden' });
    } finally {
      await app.close();
    }
  });

  it('rejects unauthenticated requests with 403 when user is absent', async () => {
    const app = await buildApp(undefined);
    try {
      const res = await app.inject({ method: 'DELETE', url: '/video/1/cleanup' });
      assert.equal(res.statusCode, 403);
    } finally {
      await app.close();
    }
  });

  it('rejects editor users with 403', async () => {
    const app = await buildApp({ id: 3, role: 'editor' });
    try {
      const res = await app.inject({ method: 'DELETE', url: '/video/1/cleanup' });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: 'Forbidden' });
    } finally {
      await app.close();
    }
  });

  it('allows admin past the role gate', async () => {
    const app = await buildApp({ id: 1, role: 'admin' });
    try {
      // Invalid asset id triggers 400 right after the role check, proving role gate passed
      const res = await app.inject({ method: 'DELETE', url: '/video/not-a-number/cleanup' });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: 'Invalid asset id' });
    } finally {
      await app.close();
    }
  });
});
