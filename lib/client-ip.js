'use strict';

/**
 * Checks if two IP addresses are equal (normalizing IPv6-mapped IPv4).
 */
function isIpEqual(ip1, ip2) {
  if (!ip1 || !ip2) return false;
  const c1 = String(ip1).replace(/^::ffff:/, '').trim().toLowerCase();
  const c2 = String(ip2).replace(/^::ffff:/, '').trim().toLowerCase();
  return c1 === c2;
}

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/i, '').trim();
}

/**
 * Resolves the client IP address from request headers or socket.
 */
function getClientIp(request) {
  const net = require('net');
  const cfIp = normalizeIp(request?.headers?.['cf-connecting-ip'] || '');
  if (cfIp && net.isIP(cfIp)) return cfIp;

  const forwarded = request?.headers?.['x-forwarded-for'];
  if (forwarded && typeof forwarded === 'string') {
    const parts = forwarded
      .split(',')
      .map((p) => normalizeIp(p))
      .filter((p) => p && net.isIP(p));
    if (parts.length > 0) return parts[0];
  }

  return normalizeIp(request?.socket?.remoteAddress || '') || '127.0.0.1';
}

/**
 * Verifies if the resolved client IP is included in the approved whitelist.
 * Strict zero-bypass: if allowedIps is empty, NEVER allow requests.
 */
function verifyIpWhitelisted(clientIp, allowedIps = []) {
  if (!Array.isArray(allowedIps) || allowedIps.length === 0) return false;
  const cleanClient = normalizeIp(clientIp).toLowerCase();
  if (!cleanClient) return false;
  return allowedIps.some((allowed) => {
    const cleanAllowed = normalizeIp(allowed).toLowerCase();
    return Boolean(cleanAllowed) && cleanAllowed === cleanClient;
  });
}

module.exports = {
  getClientIp,
  verifyIpWhitelisted,
  isIpEqual,
};
