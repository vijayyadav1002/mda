import type { FastifyReply, FastifyRequest } from 'fastify';
import { verifySessionUser } from './session-token.js';

export async function requireUser(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const user = await verifySessionUser(request);
  if (!user) {
    reply.code(401).send({ error: 'Unauthorized' });
    return false;
  }
  request.user = user;
  return true;
}
