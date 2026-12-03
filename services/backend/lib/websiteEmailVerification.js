const crypto = require('node:crypto');
const { SUPABASE_SERVER_KEY } = require('../db/supabase');

function getEncryptionKey() {
  if (!SUPABASE_SERVER_KEY) throw new Error('Website email verification encryption is not configured.');
  return crypto.createHash('sha256')
    .update(`orvexa-website-email-verification-v1:${SUPABASE_SERVER_KEY}`)
    .digest();
}

function encryptVerificationUrl(url) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(url, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

function decryptVerificationUrl(value) {
  const [version, ivValue, tagValue, ciphertextValue, ...extra] = String(value || '').split('.');
  if (version !== 'v1' || !ivValue || !tagValue || !ciphertextValue || extra.length) {
    throw new Error('Stored email verification link is invalid.');
  }

  const iv = Buffer.from(ivValue, 'base64url');
  const authTag = Buffer.from(tagValue, 'base64url');
  const ciphertext = Buffer.from(ciphertextValue, 'base64url');
  if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Stored email verification link is invalid.');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

module.exports = { decryptVerificationUrl, encryptVerificationUrl };
