import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { resolveWithinRoot } from '../lib/media-path.js';
import { truncateFileName } from '../lib/truncate-filename.js';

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

    const parts = request.parts();
    for await (const part of parts) {
      if (part.type !== 'file') continue;

      let safeName: string;
      try {
        safeName = truncateFileName(part.filename);
      } catch {
        part.file.resume();
        return reply.code(400).send({ error: 'Invalid filename' });
      }

      const destPath = resolveWithinRoot(targetDir, path.join(targetDir, safeName));
      if (destPath === null || destPath === targetDir || resolveWithinRoot(rootPath, destPath) === null) {
        part.file.resume();
        return reply.code(400).send({ error: 'Invalid destination path' });
      }

      await pipeline(part.file, fs.createWriteStream(destPath));
      uploaded.push({ fileName: safeName, filePath: destPath });
    }

    if (uploaded.length === 0) {
      return reply.code(400).send({ error: 'No file provided' });
    }

    const { indexFile } = await import('../services/media-indexer/index.js');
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
