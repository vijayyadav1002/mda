import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { resolveJwtSecret } from './config.js';

describe('resolveJwtSecret', () => {
  it('rejects missing, empty, or whitespace-only values', () => {
    assert.throws(() => resolveJwtSecret(undefined), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret(''), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('   '), /JWT_SECRET/);
  });

  it('rejects default placeholder values', () => {
    assert.throws(() => resolveJwtSecret('your-secret-key-change-this'), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('your-secret-key-change-this-in-production'), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('changeme'), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('CHANGE-ME'), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('replace-with-strong-random-jwt-secret'), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('Replace-With-Strong-Random-JWT-Secret'), /JWT_SECRET/);
  });

  it('returns trimmed valid secret', () => {
    assert.equal(
      resolveJwtSecret('  a-very-strong-random-jwt-secret-value  '),
      'a-very-strong-random-jwt-secret-value'
    );
  });

  it('fails fast on module import when JWT_SECRET is missing', () => {
    const backendDir = path.resolve(import.meta.dirname, '..');
    const env = { ...process.env };
    delete env.JWT_SECRET;

    assert.throws(
      () => {
        execFileSync(process.execPath, ['--import', 'tsx', '-e', "import './src/config.ts'"], {
          cwd: backendDir,
          env,
          stdio: 'pipe',
        });
      },
      (err: any) => {
        const stderr = String(err?.stderr ?? '');
        return err?.status !== 0 && stderr.includes('JWT_SECRET');
      }
    );
  });
});
