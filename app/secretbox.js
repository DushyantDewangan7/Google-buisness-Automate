'use strict';
/*
 * Encrypts what must not sit in the database as plain text (Google refresh tokens).
 * AES-256-GCM with a fresh 12-byte nonce per value; the 32-byte key is SHA-256 of TOKEN_ENCRYPTION_KEY,
 * so any long random string works as the key. Sealed form: "v1." + base64url(nonce | tag | ciphertext).
 */
const crypto = require('node:crypto');

const PREFIX = 'v1.';

function createSecretBox(secret) {
  if (!secret) throw new Error('TOKEN_ENCRYPTION_KEY is not set in .env: it is needed to store Google sign-ins safely.');
  if (String(secret).length < 16) throw new Error('TOKEN_ENCRYPTION_KEY must be at least 16 characters long.');
  const key = crypto.createHash('sha256').update(String(secret)).digest();

  function seal(text) {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
  }

  function open(sealed) {
    try {
      if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) throw new Error('bad prefix');
      const raw = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
      if (raw.length < 29) throw new Error('too short');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('A saved Google connection could not be opened (was TOKEN_ENCRYPTION_KEY changed?). Connect the account again.');
    }
  }

  return { seal, open };
}

module.exports = { createSecretBox };
