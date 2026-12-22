import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { config } from '../../config.js';
import { db } from '../../db/index.js';
import { SQL_SCHEMA } from '../../db/migrate.js';
import { redis } from '../../services/redis.js';
import { thumbnailQueue, compressionQueue, encodingQueue, mediaRefreshQueue } from '../../services/queue/index.js';
import { authMutationResolvers } from './auth.resolvers.js';
import { directoryMutationResolvers } from './directory.resolvers.js';
import { mediaMutationResolvers, mediaQueryResolvers } from './media.resolvers.js';
import { buildDirectoryNode } from '../helpers/directory-tree.js';

const adminCtx = {
  user: { id: 1, username: 'admin', role: 'admin' as const },
} as any;

describe('Data safety: overwrite protection, starts_with, bulk folder UPDATE, and deleteUser', () => {
  let tmpDir: string;
  const origMediaPath = config.mediaLibraryPath;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mda-data-safety-'));
    config.mediaLibraryPath = tmpDir;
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

  it('renameMediaAsset rejects when destination file already exists', async () => {
    const fileA = path.join(tmpDir, 'a.txt');
    const fileB = path.join(tmpDir, 'b.txt');
    await fs.writeFile(fileA, 'content-a');
    await fs.writeFile(fileB, 'content-b');

    mock.method(db, 'query', async () => ({
      rows: [{
        id: 10,
        file_path: fileA,
        file_name: 'a.txt',
        file_size: 9,
        mime_type: 'text/plain',
        indexed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      }],
      rowCount: 1,
    }) as any);

    await assert.rejects(
      () => mediaMutationResolvers.renameMediaAsset(null, { id: '10', newName: 'b.txt' }, adminCtx),
      /already exists/i
    );

    assert.equal(await fs.readFile(fileA, 'utf8'), 'content-a');
    assert.equal(await fs.readFile(fileB, 'utf8'), 'content-b');
  });

  it('renameMediaAsset allows renaming to the exact same name as a no-op', async () => {
    const fileA = path.join(tmpDir, 'a.txt');
    await fs.writeFile(fileA, 'content-a');

    mock.method(db, 'query', async () => ({
      rows: [{
        id: 10,
        file_path: fileA,
        file_name: 'a.txt',
        file_size: 9,
        mime_type: 'text/plain',
        indexed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      }],
      rowCount: 1,
    }) as any);

    const res = await mediaMutationResolvers.renameMediaAsset(null, { id: '10', newName: 'a.txt' }, adminCtx);
    assert.equal(res.filePath, fileA);
    assert.equal(await fs.readFile(fileA, 'utf8'), 'content-a');
  });

  it('moveMediaAsset rejects when destination file already exists', async () => {
    const dirA = path.join(tmpDir, 'dirA');
    const dirB = path.join(tmpDir, 'dirB');
    await fs.mkdir(dirA);
    await fs.mkdir(dirB);
    const src = path.join(dirA, 'pic.txt');
    const dst = path.join(dirB, 'pic.txt');
    await fs.writeFile(src, 'from-a');
    await fs.writeFile(dst, 'existing-b');

    mock.method(db, 'query', async () => ({
      rows: [{
        id: 11,
        file_path: src,
        file_name: 'pic.txt',
        file_size: 6,
        mime_type: 'text/plain',
        indexed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      }],
      rowCount: 1,
    }) as any);

    await assert.rejects(
      () => mediaMutationResolvers.moveMediaAsset(null, { id: '11', newPath: dst }, adminCtx),
      /already exists/i
    );

    assert.equal(await fs.readFile(src, 'utf8'), 'from-a');
    assert.equal(await fs.readFile(dst, 'utf8'), 'existing-b');
  });

  it('renameFolder rejects when destination folder already exists', async () => {
    const folderA = path.join(tmpDir, 'folderA');
    const folderB = path.join(tmpDir, 'folderB');
    await fs.mkdir(folderA);
    await fs.mkdir(folderB);

    await assert.rejects(
      () => directoryMutationResolvers.renameFolder(null, { path: folderA, newName: 'folderB' }, adminCtx),
      /already exists/i
    );
  });

  it('moveFolder rejects when destination folder already exists or moving into descendant', async () => {
    const folderA = path.join(tmpDir, 'folderA');
    const child = path.join(folderA, 'child');
    const dest = path.join(tmpDir, 'dest');
    const existingConflict = path.join(dest, 'folderA');
    await fs.mkdir(child, { recursive: true });
    await fs.mkdir(existingConflict, { recursive: true });

    await assert.rejects(
      () => directoryMutationResolvers.moveFolder(null, { path: folderA, destinationFolder: child }, adminCtx),
      /Cannot move folder into itself/i
    );

    await assert.rejects(
      () => directoryMutationResolvers.moveFolder(null, { path: folderA, destinationFolder: dest }, adminCtx),
      /already exists/i
    );
  });

  it('renameFolder executes a single transactional bulk SQL UPDATE with starts_with and rolls back fs rename on DB failure', async () => {
    const folderA = path.join(tmpDir, '100%_raw');
    await fs.mkdir(folderA);
    await fs.writeFile(path.join(folderA, 'doc.txt'), 'hello');

    const executed: { sql: string; params?: any[] }[] = [];
    const fakeClient = {
      query: async (sql: string, params?: any[]) => {
        executed.push({ sql, params });
        return { rows: [], rowCount: 3 };
      },
      release: () => {},
    };
    mock.method(db, 'connect', async () => fakeClient as any);
    mock.method(db, 'query', async () => ({ rows: [], rowCount: 1 }) as any);

    const renamed = await directoryMutationResolvers.renameFolder(
      null,
      { path: folderA, newName: 'clean_dir' },
      adminCtx
    );

    const newPath = path.join(tmpDir, 'clean_dir');
    assert.equal(renamed.path, newPath);
    assert.equal(await fs.readFile(path.join(newPath, 'doc.txt'), 'utf8'), 'hello');

    // Verify single BEGIN -> bulk UPDATE (using starts_with, no LIKE) -> COMMIT
    assert.equal(executed[0].sql, 'BEGIN');
    assert.match(executed[1].sql, /UPDATE media_assets/i);
    assert.match(executed[1].sql, /starts_with\(file_path,\s*\$1 \|\| '\/'\)/i);
    assert.doesNotMatch(executed[1].sql, /\bLIKE\b/i);
    assert.deepEqual(executed[1].params, [folderA, newPath]);
    assert.equal(executed[2].sql, 'COMMIT');

    // Now simulate DB error during moveFolder and verify fs rename rolls back
    const destParent = path.join(tmpDir, 'target');
    await fs.mkdir(destParent);
    const failingClient = {
      query: async (sql: string) => {
        if (sql.includes('UPDATE media_assets')) throw new Error('simulated DB failure');
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    mock.restoreAll();
    mock.method(db, 'connect', async () => failingClient as any);

    await assert.rejects(
      () => directoryMutationResolvers.moveFolder(null, { path: newPath, destinationFolder: destParent }, adminCtx),
      /simulated DB failure/
    );

    // Folder must be rolled back to its original location on disk
    assert.equal(await fs.readFile(path.join(newPath, 'doc.txt'), 'utf8'), 'hello');
    await assert.rejects(() => fs.access(path.join(destParent, 'clean_dir')), /ENOENT/);
  });

  it('renameFolder and moveFolder recompute capture dates for descendant assets at their new paths', async () => {
    // Fake DB rows keyed by current path, updated by the bulk folder UPDATE,
    // so capture-date writes can be checked against the path each asset has.
    const assets = new Map<number, { file_path: string; captured: { at: Date; source: string } | null }>();
    const seed = (id: number, filePath: string) => assets.set(id, { file_path: filePath, captured: null });

    mock.method(db, 'connect', async () => ({
      query: async (sql: string, params?: any[]) => {
        if (!sql.includes('UPDATE media_assets')) return { rows: [], rowCount: 0 };
        assert.match(sql, /RETURNING id, file_path/);
        const [oldPrefix, newPrefix] = params!;
        const rows: { id: number; file_path: string }[] = [];
        for (const [id, a] of assets) {
          if (a.file_path.startsWith(oldPrefix + '/')) {
            a.file_path = newPrefix + a.file_path.slice(oldPrefix.length);
            rows.push({ id, file_path: a.file_path });
          }
        }
        return { rows, rowCount: rows.length };
      },
      release: () => {},
    }) as any);
    mock.method(db, 'query', async (sql: string, params: any[] = []) => {
      if (sql.includes('SET captured_at')) {
        const a = assets.get(Number(params[3]));
        assert.ok(a, 'capture date written for unknown asset');
        a!.captured = { at: params[0], source: params[2] };
      }
      return { rows: [], rowCount: 1 } as any;
    });

    const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()];

    // renameFolder: media/2020-01-01 -> media/2021-06-15 (reviewer scenario)
    const dated = path.join(tmpDir, '2020-01-01');
    await fs.mkdir(path.join(dated, 'sub'), { recursive: true });
    await fs.writeFile(path.join(dated, 'a.txt'), 'a');
    await fs.writeFile(path.join(dated, 'sub', 'b.txt'), 'b');
    seed(1, path.join(dated, 'a.txt'));
    seed(2, path.join(dated, 'sub', 'b.txt'));

    await directoryMutationResolvers.renameFolder(null, { path: dated, newName: '2021-06-15' }, adminCtx);
    const renamed = path.join(tmpDir, '2021-06-15');
    for (const id of [1, 2]) {
      const a = assets.get(id)!;
      assert.ok(a.file_path.startsWith(renamed + '/'));
      assert.ok(a.captured, 'asset ' + id + ' capture date not recomputed after renameFolder');
      assert.equal(a.captured!.source, 'folder');
      assert.deepEqual(ymd(a.captured!.at), [2021, 6, 15]);
    }

    // moveFolder: undated folder moved into a dated folder picks up that date
    const plain = path.join(tmpDir, 'trip');
    await fs.mkdir(plain);
    await fs.writeFile(path.join(plain, 'c.txt'), 'c');
    seed(3, path.join(plain, 'c.txt'));
    const destParent = path.join(tmpDir, '2022-03-04');
    await fs.mkdir(destParent);

    await directoryMutationResolvers.moveFolder(null, { path: plain, destinationFolder: destParent }, adminCtx);
    const moved = assets.get(3)!;
    assert.equal(moved.file_path, path.join(destParent, 'trip', 'c.txt'));
    assert.ok(moved.captured, 'asset 3 capture date not recomputed after moveFolder');
    assert.equal(moved.captured!.source, 'folder');
    assert.deepEqual(ymd(moved.captured!.at), [2022, 3, 4]);
  });

  it('renameFolder rolls back the filesystem rename when db.connect() fails', async () => {
    const folderA = path.join(tmpDir, 'folderA');
    await fs.mkdir(folderA);
    await fs.writeFile(path.join(folderA, 'doc.txt'), 'hello');

    mock.method(db, 'connect', async () => {
      throw new Error('simulated connect failure');
    });

    await assert.rejects(
      () => directoryMutationResolvers.renameFolder(null, { path: folderA, newName: 'folderB' }, adminCtx),
      /simulated connect failure/
    );

    assert.equal(await fs.readFile(path.join(folderA, 'doc.txt'), 'utf8'), 'hello');
    await assert.rejects(() => fs.access(path.join(tmpDir, 'folderB')), /ENOENT/);
  });

  it('directory-tree and scoped search use starts_with instead of unescaped LIKE for folders with % and _', async () => {
    const specialDir = path.join(tmpDir, '2026_100%_trip');
    await fs.mkdir(specialDir);

    const seenQueries: { sql: string; params: any[] }[] = [];
    mock.method(db, 'query', async (sql: string, params: any[] = []) => {
      seenQueries.push({ sql, params });
      if (sql.includes('SUM(file_size)')) return { rows: [{ total: '0' }], rowCount: 1 } as any;
      return { rows: [], rowCount: 0 } as any;
    });

    await buildDirectoryNode(specialDir);
    const sizeQuery = seenQueries.find((q) => q.sql.includes('SUM(file_size)'));
    assert.ok(sizeQuery);
    assert.match(sizeQuery.sql, /starts_with\(file_path,\s*\$1 \|\| '\/'\)/);
    assert.doesNotMatch(sizeQuery.sql, /\bLIKE\b/i);
    assert.deepEqual(sizeQuery.params, [specialDir]);

    seenQueries.length = 0;
    await mediaQueryResolvers.search(null, { term: 'photo', path: specialDir }, adminCtx);
    const searchQuery = seenQueries.find((q) => q.sql.includes('SELECT * FROM media_assets'));
    assert.ok(searchQuery);
    assert.match(searchQuery.sql, /starts_with\(file_path,\s*\$\d+ \|\| '\/'\)/);
    assert.ok(searchQuery.params.includes(specialDir));
  });

  it('deleteUser deletes user cleanly and migration enforces ON DELETE SET NULL for audit_logs and trash_items', async () => {
    assert.match(SQL_SCHEMA, /deleted_by INTEGER REFERENCES users\(id\) ON DELETE SET NULL/);
    assert.match(SQL_SCHEMA, /user_id INTEGER REFERENCES users\(id\) ON DELETE SET NULL/);
    assert.match(SQL_SCHEMA, /confdeltype <> 'n'/);

    const queries: { sql: string; params: any[] }[] = [];
    mock.method(db, 'query', async (sql: string, params: any[] = []) => {
      queries.push({ sql, params });
      if (sql.startsWith('DELETE FROM users')) return { rows: [{ id: 2 }], rowCount: 1 } as any;
      return { rows: [], rowCount: 1 } as any;
    });

    const ok = await authMutationResolvers.deleteUser(null, { id: '2' }, adminCtx);
    assert.equal(ok, true);
    assert.equal(queries[0].sql, 'DELETE FROM users WHERE id = $1 RETURNING id');
    assert.deepEqual(queries[0].params, [2]);

    await assert.rejects(
      () => authMutationResolvers.deleteUser(null, { id: '1' }, adminCtx),
      /Cannot delete yourself/i
    );
    await assert.rejects(
      () => authMutationResolvers.deleteUser(null, { id: 'not-a-number' }, adminCtx),
      /Invalid user id/i
    );
  });
});
