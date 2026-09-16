import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GraphQLError } from 'graphql';
import { graphqlErrorFormatter, toPublicAuthError } from './graphql-error-formatter.js';

function silentLog() {
  return { info() {}, error() {} };
}

describe('graphqlErrorFormatter', () => {
  it('returns only the error message for a failed login, without stack, path, or input', () => {
    const secretPassword = 'super-secret-password';
    const error = new GraphQLError('Invalid credentials', {
      path: ['login'],
      originalError: new Error('Invalid credentials'),
      extensions: {
        code: 'INTERNAL_SERVER_ERROR',
        stacktrace: [
          'Error: Invalid credentials',
          '    at Object.login (apps/backend/src/graphql/resolvers/auth.resolvers.ts:69:13)',
        ],
        exception: {
          username: 'admin',
          password: secretPassword,
        },
      },
    });

    const { statusCode, response } = graphqlErrorFormatter(
      { data: { login: null }, errors: [error] },
      { reply: { log: silentLog() } },
    );

    assert.equal(statusCode, 200);
    assert.deepEqual(response, {
      data: { login: null },
      errors: [{ message: 'Invalid credentials' }],
    });
    assert.equal('path' in response.errors[0], false);
    assert.equal('locations' in response.errors[0], false);
    assert.equal('extensions' in response.errors[0], false);
    assert.equal(JSON.stringify(response).includes(secretPassword), false);
    assert.equal(JSON.stringify(response).includes('auth.resolvers.ts'), false);
  });

  it('does not echo request variables attached to the error', () => {
    const error = new GraphQLError('Invalid credentials') as GraphQLError & {
      request?: { variables: { username: string; password: string } };
    };
    error.request = { variables: { username: 'alice', password: 'hunter2' } };

    const { response } = graphqlErrorFormatter(
      { errors: [error] },
      { app: { log: silentLog() } },
    );

    const body = JSON.stringify(response);
    assert.equal(body.includes('alice'), false);
    assert.equal(body.includes('hunter2'), false);
    assert.deepEqual(response.errors, [{ message: 'Invalid credentials' }]);
  });
});

describe('toPublicAuthError', () => {
  it('keeps known auth failure messages', () => {
    const invalid = new Error('Invalid credentials');
    assert.equal(toPublicAuthError(invalid), invalid);
    const exists = new Error('Admin already exists. Please login.');
    assert.equal(toPublicAuthError(exists), exists);
  });

  it('hides unexpected server errors', () => {
    const dbError = new Error('password authentication failed for user "postgres"');
    const publicError = toPublicAuthError(dbError);
    assert.equal(publicError.message, 'Authentication failed');
    assert.equal(publicError.message.includes('postgres'), false);
  });
});
