import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Static guard: every PL/pgSQL DO block in the schema must use PostgreSQL
// dollar-quoting (DO $$ ... END $$;). A single "$" makes db:migrate fail with
// a syntax error and prevents the backend from booting.
describe('migrate SQL_SCHEMA dollar-quoting', () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, 'migrate.ts'), 'utf8');
  const match = source.match(/const SQL_SCHEMA = `([\s\S]*?)\n`;/);
  const sql = match?.[1] ?? '';
  const lines = sql.split('\n');
  const openers = lines.filter((l) => /^\s*DO\b/.test(l));
  const closers = lines.filter((l) => /^\s*END\s*\$/.test(l));

  it('extracts SQL_SCHEMA', () => {
    assert.ok(match, 'SQL_SCHEMA template literal not found in migrate.ts');
  });

  it('opens every DO block with $$', () => {
    assert.ok(openers.length > 0, 'expected at least one DO block');
    for (const line of openers) {
      assert.match(line, /^\s*DO\s+\$\$\s*$/, `invalid DO dollar-quote: ${JSON.stringify(line)}`);
    }
  });

  it('closes every DO block with END $$;', () => {
    assert.equal(closers.length, openers.length, 'DO/END block count mismatch');
    for (const line of closers) {
      assert.match(line, /^\s*END\s+\$\$\s*;\s*$/, `invalid END dollar-quote: ${JSON.stringify(line)}`);
    }
  });

  it('adds token_version to existing users tables', () => {
    assert.match(sql, /ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1/);
  });
});
