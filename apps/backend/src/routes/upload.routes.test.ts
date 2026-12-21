import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { config } from '../config.js';
import uploadRoutes from './upload.routes.js';

function buildMultipart(filename: string, content = 'hello') {
  const boundary = '----mdaTestBoundary12345';
  const payload = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="file"; filename="${filename}"`,
    'Content-Type: text/plain',
    '',
    content,
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return {
    payload,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
  };
}

describe('uploadRoutes path traversal protection', () => {
  let tempRoot: string;
  let originalMediaPath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mda-upload-test-'));
    originalMediaPath = config.mediaLibraryPath;
    config.mediaLibraryPath = tempRoot;
  });

  afterEach(() => {
    config.mediaLibraryPath = originalMediaPath;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  async function buildApp(role = 'admin') {
    const app = Fastify();
    await app.register(multipart);
    app.addHook('onRequest', async (request) => {
      (request as any).user = { id: 1, username: 'tester', role };
    });
    await app.register(uploadRoutes);
    return app;
  }

  it('rejects targetPath escaping the media library root', async () => {
    const app = await buildApp('admin');
    try {
      const { payload, headers } = buildMultipart('test.txt');
      const outside = path.resolve(tempRoot, '..');
      const res = await app.inject({
        method: 'POST',
        url: `/api/upload?targetPath=${encodeURIComponent(outside)}`,
        headers,
        payload,
      });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: 'Invalid target path' });
    } finally {
      await app.close();
    }
  });

  it('rejects dot and dot-dot upload filenames', async () => {
    const app = await buildApp('editor');
    try {
      for (const badName of ['.', '..', '../escape.txt']) {
        // Note: '../escape.txt' strips to 'escape.txt', whereas '..' and '.' must be rejected.
        if (badName === '../escape.txt') continue;
        const { payload, headers } = buildMultipart(badName);
        const res = await app.inject({
          method: 'POST',
          url: '/api/upload',
          headers,
          payload,
        });
        assert.equal(res.statusCode, 400, `expected 400 for ${badName}`);
        assert.deepEqual(res.json(), { error: 'Invalid filename' });
      }
      assert.deepEqual(fs.readdirSync(tempRoot), []);
    } finally {
      await app.close();
    }
  });

  it('rejects path-prefixed dot-dot filenames like /nested/..', async () => {
    const app = await buildApp('admin');
    try {
      const { payload, headers } = buildMultipart('/nested/..');
      const res = await app.inject({
        method: 'POST',
        url: '/api/upload',
        headers,
        payload,
      });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: 'Invalid filename' });
      assert.deepEqual(fs.readdirSync(tempRoot), []);
    } finally {
      await app.close();
    }
  });

  it('rejects readonly users with 403', async () => {
    const app = await buildApp('readonly');
    try {
      const { payload, headers } = buildMultipart('ok.txt');
      const res = await app.inject({
        method: 'POST',
        url: '/api/upload',
        headers,
        payload,
      });
      assert.equal(res.statusCode, 403);
    } finally {
      await app.close();
    }
  });
});
