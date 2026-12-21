import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSessionTokenPayload,
  verifySessionUser,
  type QueryFn,
} from './session-token.js';
import { db } from '../db/index.js';
import { authMutationResolvers } from '../graphql/resolvers/auth.resolvers.js';

function makeRequest(payload: Record<string, unknown>): any {
  return {
    user: payload,
    jwtVerify: async () => payload,
  };
}

describe('session versioning', () => {
  it('embeds tokenVersion in JWT payload', () => {
    const payload = buildSessionTokenPayload({
      id: 7,
      username: 'vijay',
      role: 'admin',
      token_version: 3,
    });
    assert.deepEqual(payload, {
      id: 7,
      username: 'vijay',
      role: 'admin',
      tokenVersion: 3,
    });
  });

  it('accepts token when tokenVersion matches DB token_version', async () => {
    const queryFn: QueryFn = async () => ({
      rows: [{ id: 7, username: 'vijay', role: 'admin', token_version: 2 }],
    });
    const user = await verifySessionUser(makeRequest({ id: 7, tokenVersion: 2 }), queryFn);
    assert.deepEqual(user, { id: 7, username: 'vijay', role: 'admin', token_version: 2 });
  });

  it('rejects legacy tokens missing tokenVersion without querying DB', async () => {
    let called = false;
    const queryFn: QueryFn = async () => {
      called = true;
      return { rows: [{ id: 7, username: 'vijay', role: 'admin', token_version: 1 }] };
    };
    const user = await verifySessionUser(makeRequest({ id: 7 }), queryFn);
    assert.equal(user, null);
    assert.equal(called, false);
  });

  it('rejects token when DB token_version was incremented on logout', async () => {
    let dbVersion = 1;
    const queryFn: QueryFn = async () => ({
      rows: [{ id: 7, username: 'vijay', role: 'admin', token_version: dbVersion }],
    });

    const tokenPayload = { id: 7, tokenVersion: 1 };
    assert.ok(await verifySessionUser(makeRequest(tokenPayload), queryFn));

    // Simulate logout incrementing token_version in DB
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const queryMock = mock.method(db, 'query', async (text: string, params?: unknown[]) => {
      queries.push({ text, params });
      if (text.includes('token_version = token_version + 1')) {
        dbVersion += 1;
      }
      return { rows: [], rowCount: 1 } as any;
    });

    let clearedCookie: string | null = null;
    try {
      const ok = await authMutationResolvers.logout(null, null, {
        request: { protocol: 'https' } as any,
        reply: {
          clearCookie: (name: string) => {
            clearedCookie = name;
          },
        } as any,
        user: { id: 7, username: 'vijay', role: 'admin', token_version: 1 },
      });
      assert.equal(ok, true);
    } finally {
      queryMock.mock.restore();
    }

    assert.equal(clearedCookie, 'mda_session');
    assert.ok(
      queries.some((q) => q.text.includes('UPDATE users SET token_version = token_version + 1') && q.params?.[0] === 7),
      'expected logout to increment token_version'
    );

    // Old token is now rejected
    const afterLogout = await verifySessionUser(makeRequest(tokenPayload), queryFn);
    assert.equal(afterLogout, null);
  });
});
