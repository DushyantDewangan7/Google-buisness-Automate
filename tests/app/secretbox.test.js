const test = require('node:test');
const assert = require('node:assert/strict');
const { createSecretBox } = require('../../app/secretbox.js');

test('seals and opens a Google refresh token; the sealed text does not contain it', () => {
  const box = createSecretBox('a-long-test-key-that-is-not-real-0123456789');
  const sealed = box.seal('1//0g-refresh-token');
  assert.ok(sealed.startsWith('v1.'), sealed);
  assert.ok(!sealed.includes('refresh-token'));
  assert.equal(box.open(sealed), '1//0g-refresh-token');
});

test('sealing the same text twice gives different results (fresh nonce each time)', () => {
  const box = createSecretBox('a-long-test-key-that-is-not-real-0123456789');
  assert.notEqual(box.seal('same'), box.seal('same'));
});

test('a different key, or tampered text, cannot open it', () => {
  const sealed = createSecretBox('a-long-test-key-that-is-not-real-0123456789').seal('secret');
  assert.throws(() => createSecretBox('another-long-test-key-not-real-9876543210').open(sealed), /could not be opened/);
  const bytes = Buffer.from(sealed.slice(3), 'base64url');
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => createSecretBox('a-long-test-key-that-is-not-real-0123456789').open(`v1.${bytes.toString('base64url')}`), /could not be opened/);
  assert.throws(() => createSecretBox('a-long-test-key-that-is-not-real-0123456789').open('garbage'), /could not be opened/);
});

test('refuses a missing or short key, in plain words', () => {
  assert.throws(() => createSecretBox(''), /TOKEN_ENCRYPTION_KEY/);
  assert.throws(() => createSecretBox('short'), /at least 16/);
});
