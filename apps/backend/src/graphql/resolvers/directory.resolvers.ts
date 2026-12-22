import { db } from '../../db/index.js';
import { logAudit } from '../../services/audit.js';
import { moveToTrash, type PreservedTagsMap } from '../../services/trash.js';
import { cleanupDeletedAssetCaches } from '../../services/media-cleanup.js';
import { indexFile } from '../../services/media-indexer/index.js';
import { updateCaptureDateForAsset } from '../../services/capture-date/index.js';
import { getTagsForAssets } from '../../services/tags.js';
import { assertDestinationDoesNotExist, normalizePrefixForStartsWith } from '../../lib/fs-safety.js';
import type { GraphQLContext } from '../context.js';
import {
  buildDuplicatePath,
  collectIndexableFiles,
  resolveLibraryPath,
  buildDirectoryNode
} from '../helpers/directory-tree.js';
import { mapMediaAssetRow } from '../helpers/media-mappers.js';
import fs from 'fs/promises';
import path from 'path';
import { config } from '../../config.js';

/**
 * Rename/move a directory on disk and rewrite all descendant media_assets
 * paths in a single transactional bulk SQL UPDATE. Rolls back the filesystem
 * rename if the database update fails.
 *
 * Returns the descendant assets (id + new path) so callers can refresh
 * path-derived metadata such as capture dates.
 */
async function moveFolderAtomic(
  oldFolderPath: string,
  newFolderPath: string
): Promise<{ id: number; file_path: string }[]> {
  const oldPrefix = normalizePrefixForStartsWith(oldFolderPath);
  const newPrefix = normalizePrefixForStartsWith(newFolderPath);

  const rollbackFsRename = () =>
    fs.rename(newFolderPath, oldFolderPath).catch((rollbackErr) => {
      console.error(
        `Failed to roll back folder rename from ${newFolderPath} to ${oldFolderPath}:`,
        rollbackErr
      );
    });

  await fs.rename(oldFolderPath, newFolderPath);

  let client;
  try {
    client = await db.connect();
  } catch (connectError) {
    // The folder is already at the new path; without a connection nothing was
    // written to the DB, so put it back to keep disk and media_assets in sync.
    await rollbackFsRename();
    throw connectError;
  }

  try {
    await client.query('BEGIN');
    const updateResult = await client.query(
      `UPDATE media_assets
       SET file_path = $2 || substring(file_path FROM char_length($1) + 1),
           updated_at = NOW()
       WHERE starts_with(file_path, $1 || '/')
       RETURNING id, file_path`,
      [oldPrefix, newPrefix]
    );
    await client.query('COMMIT');
    return (updateResult.rows ?? []) as { id: number; file_path: string }[];
  } catch (dbError) {
    await client.query('ROLLBACK').catch(() => {});
    await rollbackFsRename();
    throw dbError;
  } finally {
    client.release();
  }
}

/**
 * Recompute capture dates for assets whose folder was renamed or moved, using
 * the same per-asset logic as file rename/move. A folder rename/move does not
 * change file mtime, so indexFile would otherwise never refresh these dates.
 * Runs after the path UPDATE commits; failures are logged, not thrown, matching
 * updateCaptureDateForAsset's best-effort behaviour.
 */
async function refreshCaptureDatesForMovedAssets(
  assets: { id: number; file_path: string }[]
): Promise<void> {
  for (const asset of assets) {
    await updateCaptureDateForAsset(asset.id, asset.file_path);
  }
}

export const directoryQueryResolvers = {
  directoryTree: async (_: any, __: any, context: GraphQLContext) => {
    if (!context.user) throw new Error('Unauthorized');
    const rootPath = resolveLibraryPath(null);
    return buildDirectoryNode(rootPath);
  },

  directoryNode: async (_: any, args: { path?: string | null }, context: GraphQLContext) => {
    if (!context.user) throw new Error('Unauthorized');
    const targetPath = resolveLibraryPath(args.path ?? null);
    return buildDirectoryNode(targetPath);
  }
};

export const directoryMutationResolvers = {
  createTextFile: async (
    _: any,
    args: { parentPath?: string | null; name: string },
    context: GraphQLContext
  ) => {
    if (!context.user || !['admin', 'editor'].includes(context.user.role)) {
      throw new Error('Admin or Editor access required');
    }

    const name = (args.name ?? '').trim();
    if (!name || /[/\\]/.test(name) || name.includes('..') || name.startsWith('.')) {
      throw new Error('Invalid file name');
    }
    const ext = path.extname(name).toLowerCase();
    if (!['.txt', '.md', '.markdown'].includes(ext)) {
      throw new Error('Only .txt, .md, and .markdown files can be created');
    }

    const parentPath = resolveLibraryPath(args.parentPath ?? null);
    const parentStat = await fs.stat(parentPath);
    if (!parentStat.isDirectory()) {
      throw new Error('Parent path is not a directory');
    }

    const newFilePath = path.join(parentPath, name);
    const rootPath = path.resolve(config.mediaLibraryPath);
    if (!newFilePath.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error('Invalid file path');
    }

    // 'wx' fails if the file already exists — no silent overwrite
    try {
      await fs.writeFile(newFilePath, '', { flag: 'wx' });
    } catch (err: any) {
      if (err?.code === 'EEXIST') throw new Error('A file with that name already exists');
      throw err;
    }

    await indexFile(newFilePath);

    const created = await db.query('SELECT * FROM media_assets WHERE file_path = $1', [newFilePath]);
    if (created.rows.length === 0) {
      throw new Error('File was created but could not be indexed');
    }

    await logAudit(context.user.id, 'CREATE_FILE', 'media_asset', created.rows[0].id, {
      path: newFilePath
    });

    return mapMediaAssetRow(created.rows[0]);
  },

  createFolder: async (
    _: any,
    args: { parentPath?: string | null; name: string },
    context: GraphQLContext
  ) => {
    if (!context.user || !['admin', 'editor'].includes(context.user.role)) {
      throw new Error('Admin or Editor access required');
    }

    if (!args.name || /[/\\]/.test(args.name) || args.name.startsWith('.')) {
      throw new Error('Invalid folder name');
    }

    const parentPath = resolveLibraryPath(args.parentPath ?? null);
    const newFolderPath = path.join(parentPath, args.name);

    // Ensure new path is still within library
    const rootPath = path.resolve(config.mediaLibraryPath);
    if (newFolderPath !== rootPath && !newFolderPath.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error('Invalid directory path');
    }

    await fs.mkdir(newFolderPath);

    await logAudit(context.user.id, 'CREATE_FOLDER', 'directory', undefined, {
      path: newFolderPath
    });

    return {
      name: args.name,
      path: newFolderPath,
      type: 'directory',
      children: []
    };
  },

  deleteFolder: async (
    _: any,
    args: { path: string },
    context: GraphQLContext
  ) => {
    if (!context.user || !['admin', 'editor'].includes(context.user.role)) {
      throw new Error('Admin or Editor access required');
    }

    const targetPath = resolveLibraryPath(args.path);
    const rootPath = path.resolve(config.mediaLibraryPath);

    if (targetPath === rootPath) {
      throw new Error('Cannot delete the root library folder');
    }

    const targetPrefix = normalizePrefixForStartsWith(targetPath);

    // Find all media assets within this folder
    const assetsResult = await db.query(
      `SELECT * FROM media_assets WHERE starts_with(file_path, $1 || '/')`,
      [targetPrefix]
    );

    // Snapshot tags before deleting DB rows so restore can re-attach them.
    const preservedTags: PreservedTagsMap = {};
    if (assetsResult.rows.length > 0) {
      const assetIds = assetsResult.rows.map((a) => a.id);
      const tagsByAsset = await getTagsForAssets(assetIds);
      for (const asset of assetsResult.rows) {
        const tags = tagsByAsset.get(asset.id);
        if (tags && tags.length > 0) {
          const relPath = path.relative(targetPath, asset.file_path).split(path.sep).join('/');
          preservedTags[relPath] = tags.map((t) => t.name);
        }
      }
    }

    // Soft delete: move the whole folder to the trash bin first so DB rows are
    // not removed if the filesystem move fails.
    await moveToTrash({
      originalPath: targetPath,
      itemType: 'folder',
      fileName: path.basename(targetPath),
      preservedTags: Object.keys(preservedTags).length > 0 ? preservedTags : null,
      deletedBy: context.user.id
    });

    // Clean up caches for each asset
    for (const asset of assetsResult.rows) {
      await cleanupDeletedAssetCaches(asset, { removeTranscoded: true }).catch(() => {});
    }

    // Remove assets from database
    if (assetsResult.rows.length > 0) {
      await db.query(
        `DELETE FROM media_assets WHERE starts_with(file_path, $1 || '/')`,
        [targetPrefix]
      );
    }

    await logAudit(context.user.id, 'DELETE_FOLDER', 'directory', undefined, {
      path: targetPath,
      movedToTrash: true,
      assetsDeleted: assetsResult.rows.length
    });

    return true;
  },

  renameFolder: async (
    _: any,
    args: { path: string; newName: string },
    context: GraphQLContext
  ) => {
    if (!context.user || !['admin', 'editor'].includes(context.user.role)) {
      throw new Error('Admin or Editor access required');
    }

    if (!args.newName || /[/\\]/.test(args.newName) || args.newName.startsWith('.')) {
      throw new Error('Invalid folder name');
    }

    const targetPath = resolveLibraryPath(args.path);
    const targetStat = await fs.stat(targetPath);
    if (!targetStat.isDirectory()) {
      throw new Error('Path is not a directory');
    }
    const rootPath = path.resolve(config.mediaLibraryPath);

    if (targetPath === rootPath) {
      throw new Error('Cannot rename the root library folder');
    }

    const parentDir = path.dirname(targetPath);
    const newFolderPath = path.join(parentDir, args.newName);

    if (!newFolderPath.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error('Invalid directory path');
    }

    if (newFolderPath === targetPath) {
      return {
        name: args.newName,
        path: newFolderPath,
        type: 'directory',
        children: []
      };
    }

    await assertDestinationDoesNotExist(
      targetPath,
      newFolderPath,
      'A file or folder with that name already exists'
    );

    const movedAssets = await moveFolderAtomic(targetPath, newFolderPath);
    await refreshCaptureDatesForMovedAssets(movedAssets);

    await logAudit(context.user.id, 'RENAME_FOLDER', 'directory', undefined, {
      oldPath: targetPath,
      newPath: newFolderPath,
      assetsUpdated: movedAssets.length
    });

    return {
      name: args.newName,
      path: newFolderPath,
      type: 'directory',
      children: []
    };
  },

  moveFolder: async (
    _: any,
    args: { path: string; destinationFolder: string },
    context: GraphQLContext
  ) => {
    if (!context.user || !['admin', 'editor'].includes(context.user.role)) {
      throw new Error('Admin or Editor access required');
    }

    const sourcePath = resolveLibraryPath(args.path);
    const sourceStat = await fs.stat(sourcePath);
    if (!sourceStat.isDirectory()) {
      throw new Error('Path is not a directory');
    }

    const destParent = resolveLibraryPath(args.destinationFolder);
    const destStat = await fs.stat(destParent);
    if (!destStat.isDirectory()) {
      throw new Error('Destination is not a directory');
    }

    const rootPath = path.resolve(config.mediaLibraryPath);
    if (sourcePath === rootPath) {
      throw new Error('Cannot move the root library folder');
    }

    const folderName = path.basename(sourcePath);
    const newFolderPath = path.join(destParent, folderName);

    if (newFolderPath === sourcePath || newFolderPath.startsWith(`${sourcePath}${path.sep}`)) {
      throw new Error('Cannot move folder into itself');
    }
    if (!newFolderPath.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error('Invalid destination path');
    }

    await assertDestinationDoesNotExist(
      sourcePath,
      newFolderPath,
      'A file or folder with that name already exists in the destination folder'
    );

    const movedAssets = await moveFolderAtomic(sourcePath, newFolderPath);
    await refreshCaptureDatesForMovedAssets(movedAssets);

    await logAudit(context.user.id, 'MOVE_FOLDER', 'directory', undefined, {
      oldPath: sourcePath,
      newPath: newFolderPath,
      assetsUpdated: movedAssets.length
    });

    return {
      name: folderName,
      path: newFolderPath,
      type: 'directory',
      children: []
    };
  },

  duplicateFolder: async (
    _: any,
    args: { path: string; destinationFolder?: string | null },
    context: GraphQLContext
  ) => {
    if (!context.user || !['admin', 'editor'].includes(context.user.role)) {
      throw new Error('Admin or Editor access required');
    }

    const sourcePath = resolveLibraryPath(args.path);
    const sourceStat = await fs.stat(sourcePath);
    if (!sourceStat.isDirectory()) {
      throw new Error('Path is not a directory');
    }

    const rootPath = path.resolve(config.mediaLibraryPath);
    if (sourcePath === rootPath) {
      throw new Error('Cannot duplicate the root library folder');
    }

    const destinationDir = args.destinationFolder
      ? resolveLibraryPath(args.destinationFolder)
      : path.dirname(sourcePath);
    const destinationStat = await fs.stat(destinationDir);
    if (!destinationStat.isDirectory()) {
      throw new Error('Destination is not a directory');
    }

    const duplicatePath = await buildDuplicatePath(destinationDir, path.basename(sourcePath), { preserveExtension: false });
    if (duplicatePath === sourcePath || duplicatePath.startsWith(`${sourcePath}${path.sep}`)) {
      throw new Error('Cannot duplicate folder into itself');
    }

    await fs.cp(sourcePath, duplicatePath, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });

    const copiedFiles = await collectIndexableFiles(duplicatePath);
    for (const filePath of copiedFiles) {
      await indexFile(filePath);
    }

    await logAudit(context.user.id, 'DUPLICATE_FOLDER', 'directory', undefined, {
      sourcePath,
      duplicatePath,
      filesCopied: copiedFiles.length
    });

    return buildDirectoryNode(duplicatePath);
  }
};
