'use strict';

const crypto = require('crypto');

const PREFIX_V2 = 'enc:gcm:v2:'; // Primary key from KYC_ENCRYPTION_KEY env var
const PREFIX_V1 = 'enc:gcm:v1:'; // Fallback HKDF key from APP_SECRET env var

function parseEnvKeyBytes(rawKey) {
  const val = String(rawKey || '').trim();
  if (!val) return null;
  if (/^[a-f0-9]{64}$/i.test(val)) {
    return Buffer.from(val, 'hex');
  }
  if (/^[A-Za-z0-9+/=]{43,44}$/.test(val)) {
    const buf = Buffer.from(val, 'base64');
    if (buf.length === 32) return buf;
  }
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(val, 'utf8'), Buffer.alloc(0), Buffer.from('exchange:kyc-aes-256-gcm:v2'), 32),
  );
}

function getAppSecretKeyBytes(appSecret) {
  const sec = String(appSecret || process.env.APP_SECRET || '').trim();
  if (!sec) return null;
  const ikm = /^[a-f0-9]{64}$/i.test(sec) ? Buffer.from(sec, 'hex') : Buffer.from(sec, 'utf8');
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), Buffer.from('exchange:kyc-aes-256-gcm:v1'), 32),
  );
}

function resolveEncryptionKey(appSecret) {
  const dedicated = parseEnvKeyBytes(process.env.KYC_ENCRYPTION_KEY);
  if (dedicated) return { version: 'v2', key: dedicated };
  const derived = getAppSecretKeyBytes(appSecret);
  if (derived) return { version: 'v1', key: derived };
  throw new Error('KYC encryption key unavailable. Set KYC_ENCRYPTION_KEY or APP_SECRET in environment.');
}

function isEncryptedKycValue(value) {
  if (typeof value !== 'string') return false;
  return value.startsWith(PREFIX_V2) || value.startsWith(PREFIX_V1);
}

function encryptKycValue(plaintext, appSecret) {
  const str = String(plaintext || '');
  if (!str) return '';
  if (isEncryptedKycValue(str)) return str;

  const { version, key } = resolveEncryptionKey(appSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const prefix = version === 'v2' ? PREFIX_V2 : PREFIX_V1;
  return `${prefix}${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

function decryptKycValue(stored, appSecret) {
  if (stored === null || stored === undefined) return '';
  const str = String(stored);
  if (!str) return '';

  // Legacy plaintext compatibility only if row wasn't migrated yet
  if (!isEncryptedKycValue(str)) {
    return str;
  }

  let version = 'v1';
  let payload = '';
  if (str.startsWith(PREFIX_V2)) {
    version = 'v2';
    payload = str.slice(PREFIX_V2.length);
  } else {
    version = 'v1';
    payload = str.slice(PREFIX_V1.length);
  }

  const parts = payload.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted KYC payload format.');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[1], 'hex');
  const ciphertext = Buffer.from(parts[2], 'hex');

  const key = version === 'v2'
    ? parseEnvKeyBytes(process.env.KYC_ENCRYPTION_KEY)
    : getAppSecretKeyBytes(appSecret);
  if (!key) {
    throw new Error(`Missing KYC decryption key (${version}). Configure KYC_ENCRYPTION_KEY / APP_SECRET.`);
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function maskAadhaar(aadhaar) {
  const digits = String(aadhaar || '').replace(/\D/g, '');
  if (digits.length < 4) return 'XXXX-XXXX-XXXX';
  return `XXXX-XXXX-${digits.slice(-4)}`;
}

function maskPan(pan) {
  const clean = String(pan || '').trim().toUpperCase();
  if (clean.length !== 10) return 'XXXXXXXXXX';
  return `${clean.slice(0, 2)}XXXXX${clean.slice(-3)}`;
}

module.exports = {
  isEncryptedKycValue,
  encryptKycValue,
  decryptKycValue,
  maskAadhaar,
  maskPan,
};
