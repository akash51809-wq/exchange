'use strict';

const crypto = require('crypto');

const API_TOKEN_REGEX = /^[a-zA-Z0-9_\-]{8,128}$/;

/**
 * Generates a high-entropy Buyer API token (plaintext shown to user ONLY once).
 */
function generateRawApiToken() {
  return `tok_${crypto.randomBytes(24).toString('hex')}`;
}

/**
 * Computes the deterministic SHA-256 hex digest stored in the database.
 */
function hashApiToken(rawToken) {
  const clean = String(rawToken || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(clean, 'utf8').digest('hex');
}

/**
 * Non-secret masked preview (safe to store in DB and show in lists).
 */
function getApiTokenPrefix(rawToken) {
  const clean = String(rawToken || '').trim();
  if (!clean) return '';
  if (clean.length <= 12) return `${clean.slice(0, 4)}****`;
  return `${clean.slice(0, 10)}...${clean.slice(-4)}`;
}

/**
 * Timing-safe equality helper for SHA-256 hex digests.
 */
function timingSafeHexEqual(a, b) {
  const s1 = String(a || '').trim().toLowerCase();
  const s2 = String(b || '').trim().toLowerCase();
  if (!s1 || !s2 || s1.length !== s2.length) return false;
  return crypto.timingSafeEqual(Buffer.from(s1, 'utf8'), Buffer.from(s2, 'utf8'));
}

module.exports = {
  API_TOKEN_REGEX,
  generateRawApiToken,
  hashApiToken,
  getApiTokenPrefix,
  timingSafeHexEqual,
};
