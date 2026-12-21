/** Keep in sync with apps/backend/src/lib/truncate-filename.ts */

const MAX_FILENAME_BYTES = 255;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function baseName(fileName: string): string {
  if (fileName.includes('\0')) {
    throw new Error('Invalid filename');
  }
  const stripped = fileName.replace(/^.*[/\\]/, '');
  if (!stripped || stripped === '.' || stripped === '..' || /[/\\]/.test(stripped)) {
    throw new Error('Invalid filename');
  }
  return stripped;
}

export function truncateFileName(fileName: string): string {
  const base = baseName(fileName);
  if (utf8ByteLength(base) <= MAX_FILENAME_BYTES) return base;

  const lastDot = base.lastIndexOf('.');
  const hasExt = lastDot > 0;
  const ext = hasExt ? base.slice(lastDot) : '';
  const stem = hasExt ? base.slice(0, lastDot) : base;
  const extBytes = utf8ByteLength(ext);

  const result =
    extBytes >= MAX_FILENAME_BYTES
      ? truncateUtf8(base, MAX_FILENAME_BYTES)
      : truncateUtf8(stem, MAX_FILENAME_BYTES - extBytes) + ext;

  if (!result || result === '.' || result === '..') {
    throw new Error('Invalid filename');
  }
  return result;
}

export function toTruncatedUploadFile(file: File): File {
  const name = truncateFileName(file.name);
  if (name === file.name) return file;
  return new File([file], name, { type: file.type, lastModified: file.lastModified });
}
