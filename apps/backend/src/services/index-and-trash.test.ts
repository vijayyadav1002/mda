import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { config } from '../config.js';
import { db } from '../db/index.js';
// Prevent BullMQ/ioredis from keeping test process alive when Redis is not running
import { redis } from './redis.js';
import { thumbnailQueue, compressionQueue, encodingQueue, mediaRefreshQueue } from './queue/index.js';
import { indexFile } from './media-indexer/index-file.js';
import { pruneDeletedFiles } from './media-indexer/library-scan.js';
import { restoreTrashItem, type TrashItemRow } from './trash.js';
import { mediaMutationResolvers } from '../graphql/resolvers/media.resolvers.js';
import { directoryMutationResolvers } from '../graphql/resolvers/directory.resolvers.js';

interface FakeAsset {
  id: number;
  file_path: string;
  file_name: string;
  file_size: number;
  file_mtime_ms: number | null;
  mime_type: string;
  thumbnail_path: string | null;
  transcoded_path: string | null;
  captured_at: Date | null;
  updated_at: Date;
  created_at: Date;
  indexed_at: Date;
}

/**
 * Minimal in-memory DB stub supporting the SQL queries used by indexFile,
 * pruneDeletedFiles, tags, trash, and delete resolvers.
 */
function createFakeDb() {
  let nextAssetId = 1;
  let nextTagId = 1;
  let nextTrashId = 1;

  const assets = new Map<number, FakeAsset>();
  const tags = new Map<number, { id: number; name: string; created_at: Date }>();
  const assetTags = new Set<string>(); // "${assetId}:${tagId}"
  const trashItems = new Map<number, TrashItemRow>();

  const query = async (sql: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> => {
    const q = sql.trim().replace(/\s+/g, ' ');

    if (q.startsWith('INSERT INTO audit_logs')) {
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('SELECT value FROM app_settings')) {
      return { rows: [], rowCount: 0 };
    }

    // media_assets lookups
    if (q.startsWith('SELECT id, file_size, file_mtime_ms, updated_at, thumbnail_path, captured_at FROM media_assets WHERE file_path = $1')) {
      const found = [...assets.values()].filter((a) => a.file_path === params[0]);
      return { rows: found, rowCount: found.length };
    }
    if (q.startsWith('SELECT * FROM media_assets WHERE id = $1')) {
      const a = assets.get(Number(params[0]));
      return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
    }
    if (q.startsWith('SELECT * FROM media_assets WHERE starts_with')) {
      const prefix = `${params[0]}/`;
      const found = [...assets.values()].filter((a) => a.file_path.startsWith(prefix));
      return { rows: found, rowCount: found.length };
    }
    if (q.startsWith('SELECT id, file_path, thumbnail_path, transcoded_path FROM media_assets WHERE starts_with')) {
      const prefix = `${params[0]}/`;
      const found = [...assets.values()].filter((a) => a.file_path.startsWith(prefix));
      return { rows: found, rowCount: found.length };
    }
    if (q.startsWith('SELECT id, file_path FROM media_assets WHERE file_path = ANY($1::text[])')) {
      const set = new Set<string>(params[0]);
      const found = [...assets.values()].filter((a) => set.has(a.file_path));
      return { rows: found, rowCount: found.length };
    }

    // media_assets insert
    if (q.startsWith('INSERT INTO media_assets')) {
      const id = nextAssetId++;
      const now = new Date();
      const row: FakeAsset = {
        id,
        file_path: params[0],
        file_name: params[1],
        file_size: Number(params[2]),
        file_mtime_ms: params[3] != null ? Number(params[3]) : null,
        mime_type: params[4],
        thumbnail_path: params[5],
        transcoded_path: null,
        captured_at: params[6] ?? null,
        indexed_at: now,
        created_at: now,
        updated_at: now,
      };
      assets.set(id, row);
      return { rows: [{ id }], rowCount: 1 };
    }

    // media_assets updates
    if (q.startsWith('UPDATE media_assets SET file_mtime_ms = $1 WHERE id = $2')) {
      const a = assets.get(Number(params[1]));
      if (a) a.file_mtime_ms = Number(params[0]);
      return { rows: [], rowCount: a ? 1 : 0 };
    }
    if (q.startsWith('UPDATE media_assets SET file_name = $1, file_size = $2, file_mtime_ms = $3')) {
      const a = assets.get(Number(params[7]));
      if (a) {
        a.file_name = params[0];
        a.file_size = Number(params[1]);
        a.file_mtime_ms = Number(params[2]);
        a.mime_type = params[3];
        a.thumbnail_path = null;
        a.transcoded_path = null;
        a.captured_at = params[4];
        a.updated_at = new Date();
      }
      return { rows: [], rowCount: a ? 1 : 0 };
    }
    if (q.startsWith('UPDATE media_assets SET captured_at = $1')) {
      const a = assets.get(Number(params[3]));
      if (a) a.captured_at = params[0];
      return { rows: [], rowCount: a ? 1 : 0 };
    }

    // media_assets deletes (cascade media_asset_tags just like Postgres ON DELETE CASCADE)
    if (q.startsWith('DELETE FROM media_assets WHERE id = $1')) {
      const id = Number(params[0]);
      const existed = assets.delete(id);
      for (const key of [...assetTags]) {
        if (key.startsWith(`${id}:`)) assetTags.delete(key);
      }
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    if (q.startsWith('DELETE FROM media_assets WHERE id = ANY($1::int[])')) {
      let count = 0;
      for (const id of params[0] as number[]) {
        if (assets.delete(id)) count++;
        for (const key of [...assetTags]) {
          if (key.startsWith(`${id}:`)) assetTags.delete(key);
        }
      }
      return { rows: [], rowCount: count };
    }
    if (q.startsWith('DELETE FROM media_assets WHERE starts_with')) {
      const prefix = `${params[0]}/`;
      let count = 0;
      for (const [id, a] of [...assets.entries()]) {
        if (a.file_path.startsWith(prefix)) {
          assets.delete(id);
          count++;
          for (const key of [...assetTags]) {
            if (key.startsWith(`${id}:`)) assetTags.delete(key);
          }
        }
      }
      return { rows: [], rowCount: count };
    }

    // tags & media_asset_tags
    if (q.startsWith('INSERT INTO tags (name) VALUES ($1)')) {
      const name = params[0] as string;
      let existing = [...tags.values()].find((t) => t.name === name);
      if (!existing) {
        existing = { id: nextTagId++, name, created_at: new Date() };
        tags.set(existing.id, existing);
      }
      return { rows: [existing], rowCount: 1 };
    }
    if (q.startsWith('INSERT INTO media_asset_tags')) {
      for (let i = 0; i < params.length; i += 2) {
        assetTags.add(`${params[i]}:${params[i + 1]}`);
      }
      return { rows: [], rowCount: params.length / 2 };
    }
    if (q.startsWith('SELECT mat.media_asset_id AS asset_id, t.id, t.name, t.created_at FROM media_asset_tags')) {
      const ids = new Set<number>(params[0]);
      const rows: any[] = [];
      for (const key of assetTags) {
        const [aId, tId] = key.split(':').map(Number);
        if (ids.has(aId)) {
          const tag = tags.get(tId);
          if (tag) rows.push({ asset_id: aId, id: tag.id, name: tag.name, created_at: tag.created_at });
        }
      }
      rows.sort((a, b) => a.name.localeCompare(b.name));
      return { rows, rowCount: rows.length };
    }

    // trash_items
    if (q.startsWith('INSERT INTO trash_items')) {
      const id = nextTrashId++;
      const row: TrashItemRow = {
        id,
        original_path: params[0],
        trash_path: params[1],
        file_name: params[2],
        file_size: params[3] != null ? String(params[3]) : null,
        mime_type: params[4],
        item_type: params[5],
        thumbnail_path: params[6],
        preserved_tags: params[7] ? JSON.parse(params[7]) : null,
        deleted_by: params[8],
        deleted_at: new Date(),
      };
      trashItems.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('SELECT * FROM trash_items WHERE id = $1')) {
      const item = trashItems.get(Number(params[0]));
      return { rows: item ? [item] : [], rowCount: item ? 1 : 0 };
    }
    if (q.startsWith('DELETE FROM trash_items WHERE id = $1')) {
      const ok = trashItems.delete(Number(params[0]));
      return { rows: [], rowCount: ok ? 1 : 0 };
    }

    throw new Error(`Unhandled fakeDb SQL: ${q}`);
  };

  return { assets, tags, assetTags, trashItems, query };
}

const adminCtx = {
  user: { id: 1, username: 'admin', role: 'admin' as const },
} as any;

describe('Index correctness, library pruning, and Trash/restore tag preservation', () => {
  let tmpDir: string;
  const origMediaPath = config.mediaLibraryPath;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mda-index-trash-'));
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

  it('indexFile updates changed files in place, preserving id and tags even when mtime moves into the past', async () => {
    const fake = createFakeDb();
    mock.method(db, 'query', fake.query as any);

    const filePath = path.join(tmpDir, 'note.txt');
    await fs.writeFile(filePath, 'v1-content');

    const first = await indexFile(filePath, { queueThumbnails: false, requeueMissingThumbnails: false });
    assert.equal(first, 'indexed');
    assert.equal(fake.assets.size, 1);
    const originalAsset = [...fake.assets.values()][0];
    assert.ok(originalAsset.file_mtime_ms !== null);

    // Attach a tag to the indexed asset
    const tagRes = await fake.query('INSERT INTO tags (name) VALUES ($1) RETURNING *', ['important']);
    await fake.query('INSERT INTO media_asset_tags (media_asset_id, tag_id) VALUES ($1, $2)', [
      originalAsset.id,
      tagRes.rows[0].id,
    ]);

    // Unchanged file is skipped
    const second = await indexFile(filePath, { queueThumbnails: false, requeueMissingThumbnails: false });
    assert.equal(second, 'up_to_date');

    // Replace file with different size AND an older mtime (e.g. cp -p / rsync)
    await fs.writeFile(filePath, 'v2-longer-content');
    const pastDate = new Date(Date.now() - 86_400_000);
    await fs.utimes(filePath, pastDate, pastDate);

    const third = await indexFile(filePath, { queueThumbnails: false, requeueMissingThumbnails: false });
    assert.equal(third, 'indexed');

    // Row id MUST be preserved (updated in place) and tags MUST remain intact
    assert.equal(fake.assets.size, 1);
    const updatedAsset = fake.assets.get(originalAsset.id)!;
    assert.ok(updatedAsset);
    assert.equal(updatedAsset.file_size, 'v2-longer-content'.length);
    assert.equal(updatedAsset.file_mtime_ms, Math.trunc((await fs.stat(filePath)).mtimeMs));
    assert.ok(fake.assetTags.has(`${originalAsset.id}:${tagRes.rows[0].id}`));
  });

  it('pruneDeletedFiles removes confirmed ENOENT rows under root while preserving existing and out-of-root rows', async () => {
    const fake = createFakeDb();
    mock.method(db, 'query', fake.query as any);

    const presentFile = path.join(tmpDir, 'present.txt');
    const unscannedExisting = path.join(tmpDir, 'still-here.txt');
    const deletedFile = path.join(tmpDir, 'gone.txt');
    const outsideFile = path.join(os.tmpdir(), 'outside-root-file.txt');

    await fs.writeFile(presentFile, 'ok');
    await fs.writeFile(unscannedExisting, 'ok');
    await fs.writeFile(deletedFile, 'bye');

    for (const p of [presentFile, unscannedExisting, deletedFile]) {
      await indexFile(p, { queueThumbnails: false, requeueMissingThumbnails: false });
    }
    // Insert an out-of-root asset directly
    await fake.query(
      'INSERT INTO media_assets (file_path, file_name, file_size, file_mtime_ms, mime_type, thumbnail_path, captured_at, captured_at_precision, captured_at_source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [outsideFile, 'outside-root-file.txt', 10, 1234, 'text/plain', null, null, null, null]
    );

    // Delete only deletedFile from disk
    await fs.unlink(deletedFile);

    // Only presentFile is in scannedFiles; unscannedExisting simulates a file skipped by maxDepth/transient error
    const pruned = await pruneDeletedFiles(tmpDir, new Set([presentFile]));
    assert.equal(pruned, 1);

    const remainingPaths = [...fake.assets.values()].map((a) => a.file_path).sort();
    assert.deepEqual(remainingPaths, [outsideFile, presentFile, unscannedExisting].sort());
  });

  it('preserves tags across Trash and restore for a single file (including conflict-renamed restore)', async () => {
    const fake = createFakeDb();
    mock.method(db, 'query', fake.query as any);

    const filePath = path.join(tmpDir, 'vacation.txt');
    await fs.writeFile(filePath, 'beach');
    await indexFile(filePath, { queueThumbnails: false, requeueMissingThumbnails: false });
    const asset = [...fake.assets.values()][0];

    const t1 = (await fake.query('INSERT INTO tags (name) VALUES ($1) RETURNING *', ['summer'])).rows[0];
    const t2 = (await fake.query('INSERT INTO tags (name) VALUES ($1) RETURNING *', ['travel'])).rows[0];
    await fake.query('INSERT INTO media_asset_tags (media_asset_id, tag_id) VALUES ($1, $2, $3, $4)', [
      asset.id, t1.id, asset.id, t2.id,
    ]);

    // Soft-delete file -> cascades media_asset_tags, saves preserved_tags in trash_items
    await mediaMutationResolvers.deleteMediaAsset(null, { id: String(asset.id) }, adminCtx);
    assert.equal(fake.assets.size, 0);
    assert.equal(fake.assetTags.size, 0);
    assert.equal(fake.trashItems.size, 1);
    const trashItem = [...fake.trashItems.values()][0];
    assert.deepEqual(trashItem.preserved_tags, { '': ['summer', 'travel'] });

    // Create a conflicting file at the original path so restore uses a "(restored ...)" suffix
    await fs.writeFile(filePath, 'new-occupant');

    const restoredPath = await restoreTrashItem(trashItem.id);
    assert.notEqual(restoredPath, filePath);
    assert.match(restoredPath, /\(restored \d+\)\.txt$/);

    const restoredAsset = [...fake.assets.values()].find((a) => a.file_path === restoredPath);
    assert.ok(restoredAsset);
    assert.ok(fake.assetTags.has(`${restoredAsset.id}:${t1.id}`));
    assert.ok(fake.assetTags.has(`${restoredAsset.id}:${t2.id}`));
  });

  it('preserves tags across Trash and restore for a nested folder', async () => {
    const fake = createFakeDb();
    mock.method(db, 'query', fake.query as any);

    const folderPath = path.join(tmpDir, 'trip_100%');
    const nestedDir = path.join(folderPath, 'day1');
    await fs.mkdir(nestedDir, { recursive: true });
    const fileA = path.join(folderPath, 'cover.txt');
    const fileB = path.join(nestedDir, 'diary.txt');
    await fs.writeFile(fileA, 'cover');
    await fs.writeFile(fileB, 'diary');

    await indexFile(fileA, { queueThumbnails: false, requeueMissingThumbnails: false });
    await indexFile(fileB, { queueThumbnails: false, requeueMissingThumbnails: false });

    const assetA = [...fake.assets.values()].find((a) => a.file_path === fileA)!;
    const assetB = [...fake.assets.values()].find((a) => a.file_path === fileB)!;
    const tagFav = (await fake.query('INSERT INTO tags (name) VALUES ($1) RETURNING *', ['favorites'])).rows[0];
    const tagJournal = (await fake.query('INSERT INTO tags (name) VALUES ($1) RETURNING *', ['journal'])).rows[0];
    await fake.query('INSERT INTO media_asset_tags (media_asset_id, tag_id) VALUES ($1, $2)', [assetA.id, tagFav.id]);
    await fake.query('INSERT INTO media_asset_tags (media_asset_id, tag_id) VALUES ($1, $2)', [assetB.id, tagJournal.id]);

    // Soft-delete folder
    await directoryMutationResolvers.deleteFolder(null, { path: folderPath }, adminCtx);
    assert.equal(fake.assets.size, 0);
    assert.equal(fake.assetTags.size, 0);
    const trashItem = [...fake.trashItems.values()][0];
    assert.deepEqual(trashItem.preserved_tags, {
      'cover.txt': ['favorites'],
      'day1/diary.txt': ['journal'],
    });

    // Restore folder
    const restoredFolder = await restoreTrashItem(trashItem.id);
    assert.equal(restoredFolder, folderPath);

    const restoredA = [...fake.assets.values()].find((a) => a.file_path === fileA)!;
    const restoredB = [...fake.assets.values()].find((a) => a.file_path === fileB)!;
    assert.ok(restoredA && restoredB);
    assert.ok(fake.assetTags.has(`${restoredA.id}:${tagFav.id}`));
    assert.ok(fake.assetTags.has(`${restoredB.id}:${tagJournal.id}`));
  });

  it('indexFile backfills file_mtime_ms in place for legacy pre-PR-2 rows without wiping thumbnails', async () => {
    const fake = createFakeDb();
    mock.method(db, 'query', fake.query as any);

    const filePath = path.join(tmpDir, 'legacy.txt');
    const thumbPath = path.join(tmpDir, 'legacy.thumb.jpg');
    await fs.writeFile(filePath, 'legacy-data');
    await fs.writeFile(thumbPath, 'thumb-bytes');
    const stat = await fs.stat(filePath);

    // Seed a legacy row with file_mtime_ms = null and updated_at >= mtime
    fake.assets.set(99, {
      id: 99,
      file_path: filePath,
      file_name: 'legacy.txt',
      file_size: stat.size,
      file_mtime_ms: null,
      mime_type: 'text/plain',
      thumbnail_path: thumbPath,
      transcoded_path: null,
      captured_at: new Date(),
      indexed_at: new Date(Date.now() + 5000),
      created_at: new Date(Date.now() + 5000),
      updated_at: new Date(Date.now() + 5000),
    });

    const res = await indexFile(filePath, { queueThumbnails: false, requeueMissingThumbnails: false });
    assert.equal(res, 'up_to_date');
    assert.equal(fake.assets.get(99)?.file_mtime_ms, Math.trunc(stat.mtimeMs));
    assert.equal(fake.assets.get(99)?.thumbnail_path, thumbPath);
  });
});
