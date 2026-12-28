import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Strip a trailing slash so `starts_with(file_path, $1 || '/')` matches
 * children cleanly for both normal directories (`/media/a`) and root (`/`).
 */
export function normalizePrefixForStartsWith(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return resolved.endsWith('/') ? resolved.slice(0, -1) : resolved;
}

/**
 * Reject a rename/move if `destPath` already exists on disk as a different
 * file or folder. Allows exact same-path no-ops and case-only renames of the
 * same inode on case-insensitive filesystems (macOS APFS/HFS+, SMB, FAT).
 */
export async function assertDestinationDoesNotExist(
  sourcePath: string,
  destPath: string,
  errorMessage = 'A file or folder already exists at the destination path'
): Promise<void> {
  if (sourcePath === destPath) return;

  let destStat;
  try {
    destStat = await fs.lstat(destPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }

  // Case-only rename on a case-insensitive filesystem resolves to the same inode.
  if (sourcePath.toLowerCase() === destPath.toLowerCase()) {
    try {
      const sourceStat = await fs.lstat(sourcePath);
      if (
        sourceStat.ino !== 0 &&
        sourceStat.dev === destStat.dev &&
        sourceStat.ino === destStat.ino
      ) {
        return;
      }
    } catch {
      // Fall through to conflict error if source cannot be inspected.
    }
  }

  throw new Error(errorMessage);
}
