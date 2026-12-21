import fs from 'fs/promises';
import path from 'node:path';
import { config } from '../../config.js';
import { db } from '../../db/index.js';
import { normalizePrefixForStartsWith } from '../../lib/fs-safety.js';
import { cleanupDeletedAssetCaches } from '../media-cleanup.js';
import { scanDirectory } from './directory-scan.js';
import { indexFile, normalizeIndexOptions, type IndexOptions } from './index-file.js';

/**
 * Remove indexed media_assets rows under `rootDir` whose files are absent from
 * `scannedFiles` and confirmed missing on disk (ENOENT/ENOTDIR). Rows outside
 * `rootDir` or inaccessible due to transient I/O errors are left untouched.
 */
export async function pruneDeletedFiles(rootDir: string, scannedFiles: Set<string>): Promise<number> {
  const prefix = normalizePrefixForStartsWith(rootDir);
  const indexedResult = await db.query(
    `SELECT id, file_path, thumbnail_path, transcoded_path
     FROM media_assets
     WHERE starts_with(file_path, $1 || '/')`,
    [prefix]
  );

  const missingRows: {
    id: number;
    file_path: string;
    thumbnail_path: string | null;
    transcoded_path: string | null;
  }[] = [];

  for (const row of indexedResult.rows) {
    if (scannedFiles.has(row.file_path)) continue;

    try {
      await fs.lstat(row.file_path);
      // File still exists on disk (e.g. skipped by maxDepth or transient readdir error) — keep it.
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        missingRows.push(row);
      }
    }
  }

  if (missingRows.length === 0) return 0;

  const missingIds = missingRows.map((row) => row.id);
  await db.query('DELETE FROM media_assets WHERE id = ANY($1::int[])', [missingIds]);

  for (const row of missingRows) {
    await cleanupDeletedAssetCaches(row, { removeTranscoded: false }).catch(() => {});
  }

  return missingRows.length;
}

export async function indexMediaLibrary(options: IndexOptions = {}) {
  try {
    const mediaPath = path.resolve(config.mediaLibraryPath);

    // Ensure media library path exists
    try {
      await fs.access(mediaPath);
    } catch {
      console.warn(`Media library path does not exist: ${mediaPath}`);
      return;
    }

    // Ensure thumbnail cache directory exists
    await fs.mkdir(config.thumbnailCachePath, { recursive: true });

    const files = await scanDirectory(mediaPath);
    console.log(`Found ${files.length} media files to index`);

    let indexedCount = 0;
    let upToDateCount = 0;
    let requeuedCount = 0;
    let unsupportedCount = 0;
    let failedCount = 0;

    const normalizedOptions = normalizeIndexOptions({
      queueThumbnails: options.queueThumbnails ?? !config.thumbnailsOnDemand,
      requeueMissingThumbnails: options.requeueMissingThumbnails ?? !config.thumbnailsOnDemand
    });

    for (const filePath of files) {
      try {
        const result = await indexFile(filePath, normalizedOptions);
        if (result === 'indexed') indexedCount += 1;
        if (result === 'up_to_date') upToDateCount += 1;
        if (result === 'thumbnail_requeued') requeuedCount += 1;
        if (result === 'unsupported') unsupportedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    const prunedCount = await pruneDeletedFiles(mediaPath, new Set(files));

    console.log(`Initial media indexing completed (indexed=${indexedCount}, unchanged=${upToDateCount}, requeued=${requeuedCount}, pruned=${prunedCount}, unsupported=${unsupportedCount}, failed=${failedCount})`);
  } catch (error) {
    console.error('Error indexing media library:', error);
    throw error;
  }
}
