import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { indexFile } from '../services/media-indexer/index.js';
import { resolveWithinRoot } from '../lib/media-path.js';
import { truncateFileName } from '../lib/truncate-filename.js';

async function drainPartStream(stream: NodeJS.ReadableStream): Promise<void> {
  if ((stream as any).readableEnded || (stream as any).destroyed) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      stream.off('end', done);
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', done);
    stream.resume();
  });
}

export default async function uploadRoutes(fastify: FastifyInstance) {
  // Upload endpoint
  fastify.post('/api/upload', { config: { rateLimit: { max: 100, timeWindow: '1 minute' } } }, async (request, reply) => {
    const user = request.user as { role: string };
    if (!['admin', 'editor'].includes(user.role)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const { targetPath: rawTargetPath } = request.query as { targetPath?: string };
    const rootPath = path.resolve(config.mediaLibraryPath);
    let targetDir = rootPath;

    if (rawTargetPath) {
      const resolved = resolveWithinRoot(rootPath, rawTargetPath);
      if (resolved === null) {
        return reply.code(400).send({ error: 'Invalid target path' });
      }
      targetDir = resolved;
    }

    try {
      const stat = await fs.promises.stat(targetDir);
      if (!stat.isDirectory()) {
        return reply.code(400).send({ error: 'Target path is not a directory' });
      }
    } catch {
      return reply.code(400).send({ error: 'Target directory does not exist' });
    }

    const uploaded: { fileName: string; filePath: string }[] = [];
    let conflictFileName: string | null = null;

    const parts = request.parts();
    for await (const part of parts) {
      if (part.type !== 'file') continue;

      if (conflictFileName !== null) {
        await drainPartStream(part.file);
        continue;
      }

      const safeName = truncateFileName(part.filename);
      const destPath = path.join(targetDir, safeName);

      // Atomic exclusive create ('wx') prevents silent overwrites and concurrent upload races.
      let fileHandle: fs.promises.FileHandle;
      try {
        fileHandle = await fs.promises.open(destPath, 'wx');
      } catch (err: any) {
        await drainPartStream(part.file);
        if (err?.code === 'EEXIST') {
          conflictFileName = safeName;
          continue;
        }
        throw err;
      }

      try {
        const writeStream = fileHandle.createWriteStream({ autoClose: true });
        await pipeline(part.file, writeStream);
        uploaded.push({ fileName: safeName, filePath: destPath });
      } catch (err) {
        await fileHandle.close().catch(() => {});
        await fs.promises.unlink(destPath).catch(() => {});
        throw err;
      }
    }

    if (conflictFileName !== null) {
      for (const { filePath } of uploaded) {
        try {
          await indexFile(filePath, { queueThumbnails: true });
        } catch (err) {
          fastify.log.warn(`Failed to index uploaded file ${filePath}: ${err}`);
        }
      }
      return reply.code(409).send({ error: `File "${conflictFileName}" already exists` });
    }

    if (uploaded.length === 0) {
      return reply.code(400).send({ error: 'No file provided' });
    }

    for (const { filePath } of uploaded) {
      try {
        await indexFile(filePath, { queueThumbnails: true });
      } catch (err) {
        fastify.log.warn(`Failed to index uploaded file ${filePath}: ${err}`);
      }
    }

    return reply.send({ success: true, files: uploaded });
  });
}
