import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertDestinationDoesNotExist, normalizePrefixForStartsWith } from './fs-safety.js';

describe('normalizePrefixForStartsWith', () => {
  it('strips trailing slashes while preserving special LIKE characters literally', () => {
    assert.equal(normalizePrefixForStartsWith('/media/photos/'), '/media/photos');
    assert.equal(normalizePrefixForStartsWith('/media/100%_test_dir/'), '/media/100%_test_dir');
    assert.equal(normalizePrefixForStartsWith('/'), '');
  });
});

describe('assertDestinationDoesNotExist', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mda-fs-safety-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('allows moving to a path that does not exist', async () => {
    const src = path.join(tmpDir, 'a.txt');
    const dst = path.join(tmpDir, 'b.txt');
    await fs.writeFile(src, 'hello');
    await assert.doesNotReject(() => assertDestinationDoesNotExist(src, dst));
  });

  it('allows exact same path as a no-op', async () => {
    const src = path.join(tmpDir, 'a.txt');
    await fs.writeFile(src, 'hello');
    await assert.doesNotReject(() => assertDestinationDoesNotExist(src, src));
  });

  it('rejects when destination file already exists', async () => {
    const src = path.join(tmpDir, 'a.txt');
    const dst = path.join(tmpDir, 'b.txt');
    await fs.writeFile(src, 'one');
    await fs.writeFile(dst, 'two');
    await assert.rejects(
      () => assertDestinationDoesNotExist(src, dst, 'File exists'),
      /File exists/
    );
  });

  it('rejects when destination directory already exists', async () => {
    const src = path.join(tmpDir, 'dir-a');
    const dst = path.join(tmpDir, 'dir-b');
    await fs.mkdir(src);
    await fs.mkdir(dst);
    await assert.rejects(
      () => assertDestinationDoesNotExist(src, dst, 'Folder exists'),
      /Folder exists/
    );
  });
});
