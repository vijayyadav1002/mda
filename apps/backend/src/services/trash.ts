import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { db } from '../db/index.js';
import { config } from '../config.js';
import { indexFile } from './media-indexer/index.js';
import { attachTags, upsertTag } from './tags.js';

/**
 * Soft-delete trash bin. Deleted files/folders are moved (renamed) into a
 * hidden `.trash` directory inside the media library — dotfiles are ignored
 * by the indexer, the filesystem watcher, and the directory tree, and staying
 * on the same filesystem keeps the move an O(1) rename. Items are restorable
 * until they are explicitly purged or expire (config.trashRetentionDays).
 */

export type PreservedTagsMap = Record<string, string[]>;

export type TrashItemRow = {
  id: number;
  original_path: string;
  trash_path: string;
  file_name: string;
  file_size: string | null;
  mime_type: string | null;
  item_type: 'file' | 'folder';
  thumbnail_path: string | null;
  preserved_tags: PreservedTagsMap | null;
  deleted_by: number | null;
  deleted_at: Date;
};

export const getTrashDir = () => path.join(path.resolve(config.mediaLibraryPath), '.trash');

const uniqueTrashName = (name: string) =>
  `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${name}`;

export async function moveToTrash(options: {
  originalPath: string;
  itemType: 'file' | 'folder';
  fileName: string;
  fileSize?: string | number | null;
  mimeType?: string | null;
  thumbnailPath?: string | null;
  preservedTags?: PreservedTagsMap | null;
  deletedBy: number;
}): Promise<TrashItemRow> {
  const trashDir = getTrashDir();
  await fs.mkdir(trashDir, { recursive: true });

  const trashPath = path.join(trashDir, uniqueTrashName(options.fileName));
  await fs.rename(options.originalPath, trashPath);

  const hasPreservedTags =
    options.preservedTags && Object.keys(options.preservedTags).length > 0;

  const result = await db.query(
    `INSERT INTO trash_items (original_path, trash_path, file_name, file_size, mime_type, item_type, thumbnail_path, preserved_tags, deleted_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      options.originalPath,
      trashPath,
      options.fileName,
      options.fileSize ?? null,
      options.mimeType ?? null,
      options.itemType,
      options.thumbnailPath ?? null,
      hasPreservedTags ? JSON.stringify(options.preservedTags) : null,
      options.deletedBy
    ]
  );
  return result.rows[0];
}

const removeTrashItemThumbnail = async (item: TrashItemRow) => {
  if (!item.thumbnail_path) return;
  await fs.unlink(item.thumbnail_path).catch(() => {});
};

export async function listTrashItems(): Promise<TrashItemRow[]> {
  const result = await db.query('SELECT * FROM trash_items ORDER BY deleted_at DESC');
  return result.rows;
}

const getTrashItem = async (id: number): Promise<TrashItemRow> => {
  const result = await db.query('SELECT * FROM trash_items WHERE id = $1', [id]);
  if (result.rows.length === 0) throw new Error('Trash item not found');
  return result.rows[0];
};

// Re-index every media file inside a restored folder
async function reindexFolder(dirPath: string): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await reindexFolder(fullPath);
    } else if (entry.isFile()) {
      await indexFile(fullPath).catch(() => {});
    }
  }
}

async function restorePreservedTags(
  itemType: 'file' | 'folder',
  restoredRootPath: string,
  preservedTags: PreservedTagsMap | null | undefined
): Promise<void> {
  if (!preservedTags || typeof preservedTags !== 'object') return;
  const entries = Object.entries(preservedTags).filter(
    ([, names]) => Array.isArray(names) && names.length > 0
  );
  if (entries.length === 0) return;

  const uniqueTagNames = new Set<string>();
  const pathToTagNames = new Map<string, string[]>();

  for (const [relPath, names] of entries) {
    const filePath =
      itemType === 'file' && relPath === ''
        ? restoredRootPath
        : path.join(restoredRootPath, ...relPath.split('/'));
    pathToTagNames.set(filePath, names);
    for (const name of names) {
      uniqueTagNames.add(name);
    }
  }

  const filePaths = Array.from(pathToTagNames.keys());
  if (filePaths.length === 0) return;

  const assetsResult = await db.query(
    'SELECT id, file_path FROM media_assets WHERE file_path = ANY($1::text[])',
    [filePaths]
  );
  if (assetsResult.rows.length === 0) return;

  const tagIdByName = new Map<string, number>();
  for (const name of uniqueTagNames) {
    try {
      const tag = await upsertTag(name);
      tagIdByName.set(name, tag.id);
    } catch {
      // Ignore invalid tag names if any existed in legacy metadata
    }
  }

  for (const row of assetsResult.rows) {
    const names = pathToTagNames.get(row.file_path) ?? [];
    const tagIds = names
      .map((name) => tagIdByName.get(name))
      .filter((id): id is number => typeof id === 'number');
    if (tagIds.length > 0) {
      await attachTags([row.id], tagIds);
    }
  }
}

/** Move an item back to its original location (or a "(restored)" sibling on conflict). */
export async function restoreTrashItem(id: number): Promise<string> {
  const item = await getTrashItem(id);

  let targetPath = item.original_path;
  await fs.mkdir(path.dirname(targetPath), { recursive: true });

  // Original name taken again? Restore under a suffixed name instead.
  try {
    await fs.access(targetPath);
    const ext = item.item_type === 'file' ? path.extname(targetPath) : '';
    const base = ext ? targetPath.slice(0, -ext.length) : targetPath;
    targetPath = `${base} (restored ${Date.now()})${ext}`;
  } catch {
    // Target free — restore in place.
  }

  await fs.rename(item.trash_path, targetPath);
  await db.query('DELETE FROM trash_items WHERE id = $1', [id]);

  if (item.item_type === 'file') {
    await indexFile(targetPath).catch(() => {});
    // Reattach the preserved thumbnail so the restored file shows instantly.
    if (item.thumbnail_path && targetPath === item.original_path) {
      try {
        await fs.access(item.thumbnail_path);
        await db.query(
          'UPDATE media_assets SET thumbnail_path = $1 WHERE file_path = $2 AND thumbnail_path IS NULL',
          [item.thumbnail_path, targetPath]
        );
      } catch {
        // Thumbnail no longer on disk — it will regenerate on demand.
      }
    }
  } else {
    await reindexFolder(targetPath);
  }

  await restorePreservedTags(item.item_type, targetPath, item.preserved_tags);

  return targetPath;
}

/** Permanently delete a trash item from disk and the trash register. */
export async function purgeTrashItem(id: number): Promise<void> {
  const item = await getTrashItem(id);
  await fs.rm(item.trash_path, { recursive: true, force: true });
  await removeTrashItemThumbnail(item);
  await db.query('DELETE FROM trash_items WHERE id = $1', [id]);
}

/** Permanently delete everything in the trash. Returns purged count. */
export async function emptyTrash(): Promise<number> {
  const items = await listTrashItems();
  for (const item of items) {
    await fs.rm(item.trash_path, { recursive: true, force: true }).catch(() => {});
    await removeTrashItemThumbnail(item);
  }
  await db.query('DELETE FROM trash_items');
  return items.length;
}

/** Purge items older than the retention window (default 30 days). */
export async function purgeExpiredTrash(): Promise<number> {
  const result = await db.query(
    `SELECT * FROM trash_items WHERE deleted_at < NOW() - ($1 || ' days')::interval`,
    [config.trashRetentionDays]
  );
  for (const item of result.rows as TrashItemRow[]) {
    await fs.rm(item.trash_path, { recursive: true, force: true }).catch(() => {});
    await removeTrashItemThumbnail(item);
    await db.query('DELETE FROM trash_items WHERE id = $1', [item.id]);
  }
  if (result.rows.length > 0) {
    console.log(`[Trash] Purged ${result.rows.length} expired item(s) (retention ${config.trashRetentionDays} days)`);
  }
  return result.rows.length;
}
