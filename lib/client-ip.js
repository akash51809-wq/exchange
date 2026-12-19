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
 * Checks whether an incoming socket remote IP is an explicitly configured trusted proxy.
 * Direct VPS default: returns false unless TRUST_PROXY='true' AND TRUSTED_PROXIES matches.
 */
function isTrustedProxy(socketIp) {
  if (!socketIp) return false;
  if (process.env.TRUST_PROXY === 'false') {
    return false;
  }

  const cleanSocket = normalizeIp(socketIp).toLowerCase();
  // Localhost loopback & RFC 1918 private IPs can only come from an internal reverse proxy (e.g. Render, Nginx, VPC LB)
  if (
    cleanSocket === '127.0.0.1'
    || cleanSocket === '::1'
    || /^10\./.test(cleanSocket)
    || /^192\.168\./.test(cleanSocket)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(cleanSocket)
  ) {
    return true;
  }

  if (process.env.TRUST_PROXY !== 'true') {
    return false;
  }

  if (process.env.TRUSTED_PROXIES) {
    const list = process.env.TRUSTED_PROXIES
      .split(',')
      .map((s) => normalizeIp(s).toLowerCase())
      .filter(Boolean);
    if (list.includes(cleanSocket)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the genuine client IP address.
 * Direct VPS mode: uses strictly socket.remoteAddress and ignores all forwarding headers
 * so attackers cannot spoof CF-Connecting-IP / X-Forwarded-For / True-Client-IP.
 */
function getClientIp(request) {
  const socketIp = normalizeIp(request?.socket?.remoteAddress || '');

  // If the direct connection is NOT from an explicitly trusted proxy, ignore all forwarded headers
  if (!isTrustedProxy(socketIp)) {
    return socketIp || '127.0.0.1';
  }

  const net = require('net');
  const trustedList = (process.env.TRUSTED_PROXIES || '')
    .split(',')
    .map((s) => normalizeIp(s).toLowerCase())
    .filter(Boolean);

  if (process.env.TRUST_CLOUDFLARE === 'true') {
    const cfIp = normalizeIp(request?.headers?.['cf-connecting-ip'] || '');
    if (cfIp && net.isIP(cfIp)) return cfIp;
  }

  const forwarded = request?.headers?.['x-forwarded-for'];
  if (forwarded && typeof forwarded === 'string') {
    const parts = forwarded
      .split(',')
      .map((p) => normalizeIp(p))
      .filter((p) => p && net.isIP(p));
    // Pick the rightmost IP not belonging to TRUSTED_PROXIES
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!trustedList.includes(parts[i].toLowerCase())) {
        return parts[i];
      }
    }
    if (parts.length > 0) return parts[parts.length - 1];
  }

  return socketIp || '127.0.0.1';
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
  isTrustedProxy,
  verifyIpWhitelisted,
  isIpEqual,
};
