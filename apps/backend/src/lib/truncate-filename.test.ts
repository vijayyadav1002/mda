import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { truncateFileName } from './truncate-filename.js';

const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

describe('truncateFileName', () => {
  it('leaves names at or under 255 bytes unchanged', () => {
    assert.equal(truncateFileName('photo.jpg'), 'photo.jpg');
    const exact = `${'a'.repeat(251)}.jpg`;
    assert.equal(utf8Bytes(exact), 255);
    assert.equal(truncateFileName(exact), exact);
  });

  it('truncates the stem and keeps the extension when over 255 bytes', () => {
    const name = `${'a'.repeat(252)}.jpg`;
    assert.equal(utf8Bytes(name), 256);
    const result = truncateFileName(name);
    assert.equal(result, `${'a'.repeat(251)}.jpg`);
    assert.equal(utf8Bytes(result), 255);
  });

  it('does not split a multi-byte character', () => {
    const name = `${'本'.repeat(90)}.jpg`;
    const result = truncateFileName(name);
    assert.equal(result.endsWith('.jpg'), true);
    assert.equal(result.includes('\uFFFD'), false);
    assert.ok(utf8Bytes(result) <= 255);
    assert.equal(result, `${'本'.repeat(83)}.jpg`);
    assert.equal(utf8Bytes(result), 253);
  });

  it('strips directory components before truncating', () => {
    const result = truncateFileName(`/tmp/${'a'.repeat(252)}.png`);
    assert.equal(result, `${'a'.repeat(251)}.png`);
    assert.doesNotMatch(result, /[/\\]/);
  });

  it('truncates the whole name when the extension itself exceeds 255 bytes', () => {
    const name = `file.${'x'.repeat(260)}`;
    const result = truncateFileName(name);
    assert.equal(utf8Bytes(result), 255);
    assert.equal(result, `file.${'x'.repeat(250)}`);
  });

  it('rejects dot, dot-dot, trailing-slash, empty, and null-byte filenames', () => {
    for (const bad of ['.', '..', '/foo/..', 'a\\..', 'dir/', '', 'photo.jpg\0.png']) {
      assert.throws(() => truncateFileName(bad), /Invalid filename/, `expected rejection for ${JSON.stringify(bad)}`);
    }
  });
});
