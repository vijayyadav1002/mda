import type { FastifyRequest, FastifyReply } from 'fastify';
import { verifySessionUser, type SessionUser } from '../lib/session-token.js';

export interface GraphQLContext {
  request: FastifyRequest;
  reply: FastifyReply;
  user?: SessionUser | null;
}

export async function buildContext(request: FastifyRequest, reply: FastifyReply): Promise<GraphQLContext> {
  const user = await verifySessionUser(request);

  return {
    request,
    reply,
    user
  };
}
