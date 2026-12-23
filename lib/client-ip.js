'use strict';

const net = require('net');

/**
 * Normalizes an IP string (strips IPv6-mapped ::ffff: prefix and trims whitespace).
 */
function normalizeIp(ip) {
  let clean = String(ip || '').trim();
  if (!clean) return '';
  // Handle IPv6 with zone index or port brackets if ever passed
  if (clean.startsWith('[') && clean.includes(']')) {
    clean = clean.slice(1, clean.indexOf(']'));
  }
  clean = clean.replace(/^::ffff:/i, '').trim();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);
  return clean;
}

/**
 * Checks if two IP addresses are equal (normalizing IPv6-mapped IPv4).
 */
function isIpEqual(ip1, ip2) {
  if (!ip1 || !ip2) return false;
  const c1 = normalizeIp(ip1).toLowerCase();
  const c2 = normalizeIp(ip2).toLowerCase();
  return Boolean(c1 && c2 && c1 === c2);
}

/**
 * Converts an IPv4 string to an unsigned 32-bit integer, or null if invalid.
 */
function ipv4ToUint32(ip) {
  const clean = normalizeIp(ip);
  if (net.isIP(clean) !== 4) return null;
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

/**
 * Checks whether an IPv4/IPv6 matches an entry or CIDR notation.
 */
function matchIpOrCidr(ip, rule) {
  const target = normalizeIp(ip).toLowerCase();
  const cleanRule = String(rule || '').trim();
  if (!target || !cleanRule) return false;

  if (!cleanRule.includes('/')) {
    return target === normalizeIp(cleanRule).toLowerCase();
  }

  const [netAddrRaw, prefixRaw] = cleanRule.split('/');
  const netAddr = normalizeIp(netAddrRaw);
  const prefix = Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0) return false;

  const ip4 = ipv4ToUint32(target);
  const net4 = ipv4ToUint32(netAddr);
  if (ip4 !== null && net4 !== null && prefix <= 32) {
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    return (ip4 & mask) === (net4 & mask);
  }
  return false;
}

/**
 * Returns true for loopback, link-local, and RFC1918/ULA private network addresses
 * (used strictly to recognize internal reverse-proxy hops when TRUST_PROXY/RENDER is enabled).
 */
function isInternalOrLoopbackIp(ip) {
  const clean = normalizeIp(ip).toLowerCase();
  if (!clean || !net.isIP(clean)) return false;

  if (net.isIP(clean) === 4) {
    const n = ipv4ToUint32(clean);
    if (n === null) return false;
    // 127.0.0.0/8 (loopback)
    if ((n & 0xff000000) >>> 0 === 0x7f000000) return true;
    // 10.0.0.0/8 (RFC1918)
    if ((n & 0xff000000) >>> 0 === 0x0a000000) return true;
    // 172.16.0.0/12 (RFC1918)
    if ((n & 0xfff00000) >>> 0 === 0xac100000) return true;
    // 192.168.0.0/16 (RFC1918)
    if ((n & 0xffff0000) >>> 0 === 0xc0a80000) return true;
    // 169.254.0.0/16 (link-local)
    if ((n & 0xffff0000) >>> 0 === 0xa9fe0000) return true;
    // 100.64.0.0/10 (CGNAT / internal cloud proxy meshes like Render)
    if ((n & 0xffc00000) >>> 0 === 0x64400000) return true;
    return false;
  }

  // IPv6 loopback (::1), ULA (fc00::/7), link-local (fe80::/10)
  if (clean === '::1') return true;
  if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
  if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) return true;
  return false;
}

/**
 * Determines whether the immediate TCP peer (socket.remoteAddress) is a configured trusted proxy.
 */
function isTrustedProxySocket(socketIp, env = process.env) {
  const cleanSocket = normalizeIp(socketIp);
  if (!cleanSocket || !net.isIP(cleanSocket)) return false;

  // Explicit opt-out overrides everything
  if (String(env.TRUST_PROXY || '').toLowerCase() === 'false') {
    return false;
  }

  const configuredProxies = String(env.TRUSTED_PROXIES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (configuredProxies.length > 0) {
    return configuredProxies.some((rule) => matchIpOrCidr(cleanSocket, rule));
  }

  const isRenderEnv = String(env.RENDER || '').toLowerCase() === 'true'
    || Boolean(env.RENDER_EXTERNAL_URL || env.RENDER_SERVICE_ID);
  const trustProxy = String(env.TRUST_PROXY || '').toLowerCase() === 'true' || isRenderEnv;

  if (!trustProxy) {
    return false;
  }

  // Behind Render / local reverse proxy: only trust internal/loopback proxy hops, never arbitrary public sockets.
  return isInternalOrLoopbackIp(cleanSocket);
}

/**
 * Resolves the verified client IP address.
 * - Direct connections from untrusted sockets NEVER honor X-Forwarded-For or CF-Connecting-IP.
 * - Behind a trusted proxy (Render / TRUSTED_PROXIES), walks X-Forwarded-For from RIGHT to LEFT
 *   so client-injected leftmost spoofed headers cannot bypass IP whitelisting.
 */
function getClientIp(request, env = process.env) {
  const socketIp = normalizeIp(request?.socket?.remoteAddress || '') || '127.0.0.1';

  if (!isTrustedProxySocket(socketIp, env)) {
    return socketIp;
  }

  const configuredProxies = String(env.TRUSTED_PROXIES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isTrustedHop = (hopIp) => {
    if (configuredProxies.length > 0 && configuredProxies.some((rule) => matchIpOrCidr(hopIp, rule))) {
      return true;
    }
    return isInternalOrLoopbackIp(hopIp);
  };

  // Optional Cloudflare header only when explicitly enabled AND TRUSTED_PROXIES restricts upstream
  if (String(env.TRUST_CLOUDFLARE || '').toLowerCase() === 'true' && configuredProxies.length > 0) {
    const cfIp = normalizeIp(request?.headers?.['cf-connecting-ip'] || '');
    if (cfIp && net.isIP(cfIp) && !isInternalOrLoopbackIp(cfIp)) {
      return cfIp;
    }
  }

  const forwarded = request?.headers?.['x-forwarded-for'];
  if (forwarded && typeof forwarded === 'string') {
    const hops = forwarded
      .split(',')
      .map((p) => normalizeIp(p))
      .filter((p) => p && net.isIP(p));

    // Walk RIGHT to LEFT and return the rightmost non-proxy/non-internal IP appended by Render's trusted edge.
    // Attackers can only prepend entries to the left; they cannot forge hops added downstream by the proxy.
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      if (!isTrustedHop(hops[i])) {
        return hops[i];
      }
    }
  }

  return socketIp;
}

/**
 * Verifies if the resolved client IP is included in the approved whitelist.
 * Strict zero-bypass: if allowedIps is empty or clientIp is invalid, NEVER allow requests.
 */
function verifyIpWhitelisted(clientIp, allowedIps = []) {
  if (!Array.isArray(allowedIps) || allowedIps.length === 0) return false;
  const cleanClient = normalizeIp(clientIp).toLowerCase();
  if (!cleanClient || !net.isIP(cleanClient)) return false;
  return allowedIps.some((allowed) => {
    const cleanAllowed = normalizeIp(allowed).toLowerCase();
    return Boolean(cleanAllowed) && net.isIP(cleanAllowed) && cleanAllowed === cleanClient;
  });
}

module.exports = {
  normalizeIp,
  isIpEqual,
  isInternalOrLoopbackIp,
  isTrustedProxySocket,
  getClientIp,
  verifyIpWhitelisted,
};
