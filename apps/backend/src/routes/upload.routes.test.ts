import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { config } from '../config.js';
import { db } from '../db/index.js';
// Prevent BullMQ/ioredis from keeping test process alive when Redis is not running
import { redis } from '../services/redis.js';
import { thumbnailQueue, compressionQueue, encodingQueue, mediaRefreshQueue } from '../services/queue/index.js';
import uploadRoutes from './upload.routes.js';

function buildMultipartPayload(boundary: string, files: { name: string; content: string }[]) {
  const chunks: string[] = [];
  for (const file of files) {
    chunks.push(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${file.name}"\r\n` +
      `Content-Type: text/plain\r\n\r\n` +
      `${file.content}\r\n`
    );
  }
  chunks.push(`--${boundary}--\r\n`);
  return chunks.join('');
}

describe('uploadRoutes overwrite protection', () => {
  let tmpDir: string;
  const origMediaPath = config.mediaLibraryPath;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mda-upload-test-'));
    config.mediaLibraryPath = tmpDir;

    // Stub db.query so post-upload indexFile does not require a live Postgres server
    mock.method(db, 'query', async () => ({ rows: [{ id: 1 }], rowCount: 1 }) as any);
  });

  afterEach(async () => {
    mock.restoreAll();
    config.mediaLibraryPath = origMediaPath;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  before(() => {
    for (const q of [thumbnailQueue, compressionQueue, encodingQueue, mediaRefreshQueue]) {
      const conn = (q as any).backend?.connection;
      if (conn?._client) {
        conn._client.options.retryStrategy = () => null;
        conn._client.disconnect(false);
      }
    }
    redis.disconnect(false);
  });

  after(() => {
    for (const q of [thumbnailQueue, compressionQueue, encodingQueue, mediaRefreshQueue]) {
      const conn = (q as any).backend?.connection;
      if (conn?._client) {
        conn._client.options.retryStrategy = () => null;
        conn._client.disconnect(false);
      }
    }
    redis.disconnect(false);
  });

  async function buildApp() {
    const app = Fastify();
    await app.register(multipart);
    app.addHook('preHandler', async (request) => {
      (request as any).user = { id: 1, role: 'editor' };
    });
    await app.register(uploadRoutes);
    return app;
  }

  it('uploads a new file and returns 200', async () => {
    const app = await buildApp();
    try {
      const boundary = '----mdaTestBoundary1';
      const payload = buildMultipartPayload(boundary, [{ name: 'notes.txt', content: 'original content' }]);

      const res = await app.inject({
        method: 'POST',
        url: '/api/upload',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      });

      assert.equal(res.statusCode, 200);
      const written = await fs.readFile(path.join(tmpDir, 'notes.txt'), 'utf8');
      assert.equal(written, 'original content');
    } finally {
      await app.close();
    }
  });

  it('returns 409 Conflict and preserves existing file without hanging the stream', async () => {
    const existingPath = path.join(tmpDir, 'photo.txt');
    await fs.writeFile(existingPath, 'do-not-overwrite');

    const app = await buildApp();
    try {
      const boundary = '----mdaTestBoundary2';
      const payload = buildMultipartPayload(boundary, [
        { name: 'photo.txt', content: 'x'.repeat(128 * 1024) },
      ]);

      const res = await app.inject({
        method: 'POST',
        url: '/api/upload',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      });

      assert.equal(res.statusCode, 409);
      const body = res.json();
      assert.match(body.error, /already exists/i);

      const intact = await fs.readFile(existingPath, 'utf8');
      assert.equal(intact, 'do-not-overwrite');
    } finally {
      await app.close();
    }
  });

  it('prevents concurrent uploads of the same filename from clobbering each other', async () => {
    const app = await buildApp();
    try {
      const b1 = '----mdaRace1';
      const b2 = '----mdaRace2';
      const [res1, res2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/upload',
          headers: { 'content-type': `multipart/form-data; boundary=${b1}` },
          payload: buildMultipartPayload(b1, [{ name: 'race.txt', content: 'payload-one' }]),
        }),
        app.inject({
          method: 'POST',
          url: '/api/upload',
          headers: { 'content-type': `multipart/form-data; boundary=${b2}` },
          payload: buildMultipartPayload(b2, [{ name: 'race.txt', content: 'payload-two' }]),
        }),
      ]);

      const statuses = [res1.statusCode, res2.statusCode].sort();
      assert.deepEqual(statuses, [200, 409]);

      const written = await fs.readFile(path.join(tmpDir, 'race.txt'), 'utf8');
      assert.ok(written === 'payload-one' || written === 'payload-two');
    } finally {
      await app.close();
    }
  });
});
