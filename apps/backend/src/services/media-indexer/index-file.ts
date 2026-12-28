import fs from 'fs/promises';
import path from 'node:path';
import { db } from '../../db/index.js';
import { addToThumbnailQueue } from '../queue/index.js';
import { classifyFile } from '../file-types.js';
import { resolveCaptureDateAuto, updateCaptureDateForAsset } from '../capture-date/index.js';

export type IndexFileResult = 'indexed' | 'up_to_date' | 'thumbnail_requeued' | 'unsupported';
export type IndexOptions = {
  queueThumbnails?: boolean;
  requeueMissingThumbnails?: boolean;
};

export const normalizeIndexOptions = (options?: IndexOptions) => ({
  queueThumbnails: options?.queueThumbnails ?? true,
  requeueMissingThumbnails: options?.requeueMissingThumbnails ?? true
});

export async function indexFile(filePath: string, options: IndexOptions = {}): Promise<IndexFileResult> {
  try {
    const { queueThumbnails, requeueMissingThumbnails } = normalizeIndexOptions(options);

    // Check if file exists
    let stats;
    try {
      stats = await fs.stat(filePath);
    } catch {
      console.log(`File no longer exists: ${filePath}`);
      return 'up_to_date';
    }

    const fileName = path.basename(filePath);
    const classification = classifyFile(fileName);
    const currentMtimeMs = Math.trunc(stats.mtimeMs);
    const currentSize = stats.size;

    // Check if already indexed and up to date
    const existing = await db.query(
      'SELECT id, file_size, file_mtime_ms, updated_at, thumbnail_path, captured_at FROM media_assets WHERE file_path = $1',
      [filePath]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      const storedSize = Number(row.file_size);
      const storedMtimeMs = row.file_mtime_ms != null ? Number(row.file_mtime_ms) : null;

      let isUpToDate: boolean;
      if (storedMtimeMs !== null) {
        isUpToDate = storedMtimeMs === currentMtimeMs && storedSize === currentSize;
      } else {
        // Legacy row created before file_mtime_ms existed: avoid mass re-indexing
        // unchanged files on upgrade, and backfill file_mtime_ms in place.
        const existingUpdated = new Date(row.updated_at);
        isUpToDate = storedSize === currentSize && existingUpdated >= stats.mtime;
        if (isUpToDate) {
          await db.query(
            'UPDATE media_assets SET file_mtime_ms = $1 WHERE id = $2',
            [currentMtimeMs, row.id]
          );
        }
      }

      if (isUpToDate) {
        // Backfill missing capture dates without forcing a re-index.
        if (!row.captured_at) {
          await updateCaptureDateForAsset(row.id, filePath);
        }
        // Backfill missing thumbnails without forcing a re-index.
        const thumbPath = row.thumbnail_path as string | null;
        let hasUsableThumbnail = false;
        if (thumbPath) {
          try {
            const thumbStat = await fs.stat(thumbPath);
            hasUsableThumbnail = thumbStat.size > 0;
          } catch {
            hasUsableThumbnail = false;
          }
        }

        if (!hasUsableThumbnail && requeueMissingThumbnails) {
          try {
            if (classification.canThumbnail) {
              await addToThumbnailQueue({
                filePath,
                assetId: String(row.id),
                mediaType: classification.category === 'video' ? 'video' : 'image'
              });
              return 'thumbnail_requeued';
            }
          } catch (e: any) {
            console.warn(`⚠️  Failed to re-queue thumbnail job for ${path.basename(filePath)}: ${e?.message ?? String(e)}`);
            return 'up_to_date';
          }
        }
        return 'up_to_date';
      }

      // File was modified on disk: remove stale thumbnail and update the row in place
      // so media_assets.id (and its media_asset_tags associations) are preserved.
      if (row.thumbnail_path) {
        try {
          await fs.unlink(row.thumbnail_path);
        } catch {
          // Thumbnail may not exist, that's ok
        }
      }

      const captureDate = await resolveCaptureDateAuto(filePath, { mtime: stats.mtime, birthtime: stats.birthtime });
      await db.query(
        `UPDATE media_assets
         SET file_name = $1,
             file_size = $2,
             file_mtime_ms = $3,
             mime_type = $4,
             width = NULL,
             height = NULL,
             duration = NULL,
             thumbnail_path = NULL,
             transcoded_path = NULL,
             captured_at = $5,
             captured_at_precision = $6,
             captured_at_source = $7,
             indexed_at = NOW(),
             updated_at = NOW()
         WHERE id = $8`,
        [
          fileName,
          currentSize,
          currentMtimeMs,
          classification.mimeType,
          captureDate.capturedAt,
          captureDate.precision,
          captureDate.source,
          row.id
        ]
      );

      if (queueThumbnails && classification.canThumbnail) {
        try {
          await addToThumbnailQueue({
            filePath,
            assetId: row.id,
            mediaType: classification.category === 'video' ? 'video' : 'image'
          });
        } catch (e: any) {
          console.warn(`⚠️  Failed to queue thumbnail job for ${fileName}: ${e?.message ?? String(e)}`);
        }
      }

      const queueLabel = queueThumbnails ? 'queued for processing' : 'thumbnail deferred';
      console.log(`✓ Re-indexed in place: ${fileName} (${queueLabel})`);
      return 'indexed';
    }

    // Insert into database (without transcoded path - will be generated on-demand)
    const captureDate = await resolveCaptureDateAuto(filePath, { mtime: stats.mtime, birthtime: stats.birthtime });
    const result = await db.query(
      `INSERT INTO media_assets
       (file_path, file_name, file_size, file_mtime_ms, mime_type, thumbnail_path, captured_at, captured_at_precision, captured_at_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [filePath, fileName, currentSize, currentMtimeMs, classification.mimeType, null, captureDate.capturedAt, captureDate.precision, captureDate.source]
    );

    const assetId = result.rows[0].id;

    // Queue thumbnail generation with priority (images first, videos second)
    if (queueThumbnails && classification.canThumbnail) {
      try {
        await addToThumbnailQueue({
          filePath,
          assetId,
          mediaType: classification.category === 'video' ? 'video' : 'image'
        });
      } catch (e: any) {
        console.warn(`⚠️  Failed to queue thumbnail job for ${fileName}: ${e?.message ?? String(e)}`);
      }
    }

    const queueLabel = queueThumbnails ? 'queued for processing' : 'thumbnail deferred';
    console.log(`✓ Indexed: ${fileName} (${queueLabel})`);
    return 'indexed';
  } catch (error) {
    console.error('Error indexing file:', filePath, error);
    throw error; // Re-throw so watcher can log it properly
  }
}
