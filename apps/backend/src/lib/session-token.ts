import type { FastifyRequest } from 'fastify';
import { db } from '../db/index.js';

export interface SessionUser {
  id: number;
  username: string;
  role: string;
  token_version: number;
}

export interface SessionJwtPayload {
  id: number;
  username: string;
  role: string;
  tokenVersion: number;
}

export type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[] }>;

export function buildSessionTokenPayload(user: {
  id: number;
  username: string;
  role: string;
  token_version: number;
}): SessionJwtPayload {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    tokenVersion: user.token_version,
  };
}

export function isValidTokenVersionClaim(tokenVersion: unknown): tokenVersion is number {
  return typeof tokenVersion === 'number' && Number.isInteger(tokenVersion) && tokenVersion >= 1;
}

export async function verifySessionUser(
  request: FastifyRequest,
  queryFn: QueryFn = (text, params) => db.query(text, params)
): Promise<SessionUser | null> {
  try {
    await request.jwtVerify();
    const payload = request.user as { id?: unknown; tokenVersion?: unknown };
    if (!isValidTokenVersionClaim(payload.tokenVersion)) {
      return null;
    }
    const result = await queryFn(
      'SELECT id, username, role, token_version FROM users WHERE id = $1',
      [payload.id]
    );
    if (result.rows.length === 0) {
      return null;
    }
    const user = result.rows[0] as SessionUser;
    if (user.token_version !== payload.tokenVersion) {
      return null;
    }
    return user;
  } catch {
    return null;
  }
}
