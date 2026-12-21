import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  LoginRateLimiter,
  LOGIN_RATE_LIMIT_MAX,
  TOO_MANY_LOGIN_ATTEMPTS_MESSAGE,
  loginRateLimiter,
} from './login-rate-limit.js';
import { toPublicAuthError } from './graphql-error-formatter.js';
import { authMutationResolvers } from '../graphql/resolvers/auth.resolvers.js';

describe('LoginRateLimiter', () => {
  beforeEach(() => {
    loginRateLimiter.reset();
  });

  it('allows up to max attempts in the window and blocks the next', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({ max: 10, windowMs: 60_000, now: () => now });

    for (let i = 0; i < 10; i += 1) {
      assert.equal(limiter.consume('192.168.1.50').allowed, true);
    }

    const blocked = limiter.consume('192.168.1.50');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterMs > 0);

    // Other IPs remain unaffected
    assert.equal(limiter.consume('192.168.1.51').allowed, true);

    // After window expires, attempts are allowed again
    now += 60_001;
    assert.equal(limiter.consume('192.168.1.50').allowed, true);
  });

  it('preserves the rate-limit error message in toPublicAuthError', () => {
    const err = new Error(TOO_MANY_LOGIN_ATTEMPTS_MESSAGE);
    assert.equal(toPublicAuthError(err).message, TOO_MANY_LOGIN_ATTEMPTS_MESSAGE);
  });

  it('blocks authMutationResolvers.login after threshold without hitting DB', async () => {
    const ip = '10.0.0.99';
    for (let i = 0; i < LOGIN_RATE_LIMIT_MAX; i += 1) {
      loginRateLimiter.consume(ip);
    }

    const fakeContext: any = {
      request: { ip, log: { error: () => {} } },
      reply: {},
      user: null,
    };

    await assert.rejects(
      () => authMutationResolvers.login(null, { username: 'admin', password: 'wrong' }, fakeContext),
      (err: Error) => err.message === TOO_MANY_LOGIN_ATTEMPTS_MESSAGE
    );
  });
});
