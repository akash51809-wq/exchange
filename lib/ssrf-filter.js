'use strict';

const dns = require('dns').promises;
const net = require('net');

/**
 * Check if an IPv4 address is in a private, loopback, or reserved range.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
    return true; // Malformed IP is treated as unsafe
  }

  const [b0, b1] = parts;

  // 0.0.0.0/8 (Current network)
  if (b0 === 0) return true;

  // 10.0.0.0/8 (Private A)
  if (b0 === 10) return true;

  // 127.0.0.0/8 (Loopback)
  if (b0 === 127) return true;

  // 100.64.0.0/10 (Carrier-grade NAT)
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;

  // 169.254.0.0/16 (Link-local & Cloud Metadata 169.254.169.254)
  if (b0 === 169 && b1 === 254) return true;

  // 172.16.0.0/12 (Private B: 172.16 - 172.31)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;

  // 192.0.0.0/24 (IETF Protocol Assignments)
  if (b0 === 192 && b1 === 0 && parts[2] === 0) return true;

  // 192.0.2.0/24 (TEST-NET-1)
  if (b0 === 192 && b1 === 0 && parts[2] === 2) return true;

  // 192.168.0.0/16 (Private C)
  if (b0 === 192 && b1 === 168) return true;

  // 198.18.0.0/15 (Network benchmark)
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;

  // 198.51.100.0/24 (TEST-NET-2)
  if (b0 === 198 && b1 === 51 && parts[2] === 100) return true;

  // 203.0.113.0/24 (TEST-NET-3)
  if (b0 === 203 && b1 === 0 && parts[2] === 113) return true;

  // 224.0.0.0/4 (Multicast: 224 - 239)
  if (b0 >= 224 && b0 <= 239) return true;

  // 240.0.0.0/4 (Reserved / Future use: 240 - 255)
  if (b0 >= 240) return true;

  return false;
}

/**
 * Parse an IPv6 address (handling :: compression and embedded IPv4) into 8 16-bit hextets.
 * Returns null if invalid.
 */
function parseIpv6Hextets(ip) {
  let clean = String(ip || '').toLowerCase().trim();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);
  if (!net.isIPv6(clean)) return null;

  // Handle embedded IPv4 in trailing segment (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:127.0.0.1)
  const lastColon = clean.lastIndexOf(':');
  const tail = clean.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4Parts = tail.split('.').map((p) => parseInt(p, 10));
    if (v4Parts.length !== 4 || v4Parts.some((n) => isNaN(n) || n < 0 || n > 255)) return null;
    const h1 = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
    const h2 = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    clean = clean.slice(0, lastColon + 1) + h1 + ':' + h2;
  }

  const dblIdx = clean.indexOf('::');
  let headParts = [];
  let tailParts = [];
  if (dblIdx !== -1) {
    const head = clean.slice(0, dblIdx);
    const rest = clean.slice(dblIdx + 2);
    headParts = head ? head.split(':') : [];
    tailParts = rest ? rest.split(':') : [];
    const fill = 8 - (headParts.length + tailParts.length);
    if (fill < 1) return null;
    const full = [...headParts, ...Array(fill).fill('0'), ...tailParts];
    return full.map((h) => parseInt(h, 16));
  }
  const parts = clean.split(':');
  if (parts.length !== 8) return null;
  return parts.map((h) => parseInt(h, 16));
}

/**
 * Check if an IPv6 address is in a private, loopback, transition, or reserved range.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIpv6(ip) {
  const hextets = parseIpv6Hextets(ip);
  if (!hextets || hextets.length !== 8) return true; // Malformed -> treat as unsafe

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  const allZeroPrefix = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;

  // ::/128 (Unspecified) and ::1/128 (Loopback) and ::/96 (IPv4-compatible IPv6)
  if (allZeroPrefix && h5 === 0) {
    if (h6 === 0 && (h7 === 0 || h7 === 1)) return true;
    const v4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isPrivateIpv4(v4);
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (allZeroPrefix && h5 === 0xffff) {
    const v4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isPrivateIpv4(v4);
  }

  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (h0 === 0x0064 && h1 === 0xff9b) {
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      const v4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
      return isPrivateIpv4(v4);
    }
    if (h2 === 1) return true;
  }

  // 100::/64 (Discard-Only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;

  // 2001::/32 (Teredo tunneling), 2001:2::/48 (Benchmarking), 2001:db8::/32 (Documentation)
  if (h0 === 0x2001) {
    if (h1 === 0 || (h1 === 2 && h2 === 0) || h1 === 0x0db8) return true;
  }

  // 2002::/16 (6to4 tunneling) -> check embedded IPv4
  if (h0 === 0x2002) {
    const v4 = `${(h1 >> 8) & 0xff}.${h1 & 0xff}.${(h2 >> 8) & 0xff}.${h2 & 0xff}`;
    if (isPrivateIpv4(v4)) return true;
  }

  // fc00::/7 (Unique Local Address)
  if ((h0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-Local) and fec0::/10 (Deprecated Site-Local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Check if an IP address (v4 or v6) is private or reserved.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const cleanIp = ip.trim();

  if (net.isIPv4(cleanIp)) {
    return isPrivateIpv4(cleanIp);
  }
  if (net.isIPv6(cleanIp)) {
    return isPrivateIpv6(cleanIp);
  }

  // Not a standard IP format
  return true;
}

/**
 * Known internal hostnames and metadata endpoints that must be strictly forbidden.
 */
const FORBIDDEN_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'instance-data',
  'metadata.google.internal',
  'metadata',
]);

const FORBIDDEN_TLDS = ['.local', '.internal', '.lan', '.corp', '.home', '.onion'];

/**
 * Validate that a URL is a safe, publicly reachable HTTP/HTTPS URL and not an internal/private target (SSRF prevention).
 *
 * @param {string} urlStr - The target URL to check
 * @returns {Promise<{ safe: boolean, error?: string, parsedUrl?: URL }>}
 */
async function validateSafePublicUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') {
    return { safe: false, error: 'URL is required.' };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr.trim());
  } catch {
    return { safe: false, error: 'Invalid URL format. Must begin with http:// or https://' };
  }

  // Protocol check: Only http and https are allowed
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { safe: false, error: `Invalid URL protocol "${parsedUrl.protocol}". Only HTTP and HTTPS are permitted.` };
  }

  const rawHost = parsedUrl.hostname.toLowerCase().trim();
  const hostname = (rawHost.startsWith('[') && rawHost.endsWith(']')) ? rawHost.slice(1, -1) : rawHost;
  if (!hostname) {
    return { safe: false, error: 'URL must contain a valid hostname.' };
  }

  // Check forbidden hostname / TLD
  if (FORBIDDEN_HOSTNAMES.has(hostname)) {
    return { safe: false, error: 'Access to local or cloud metadata endpoints is strictly forbidden.' };
  }

  for (const tld of FORBIDDEN_TLDS) {
    if (hostname.endsWith(tld)) {
      return { safe: false, error: `Access to internal domain (*${tld}) is forbidden.` };
    }
  }

  // Check direct IP address input
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      return { safe: false, error: 'Access to private, loopback, or cloud internal IP addresses is forbidden.' };
    }
    return { safe: true, parsedUrl };
  }

  // Perform DNS lookup to detect DNS-rebinding or hostnames resolving to private IPs (e.g. localtest.me, 127.0.0.1.nip.io)
  try {
    const resolved = await dns.lookup(hostname, { all: true });
    if (!resolved || resolved.length === 0) {
      return { safe: false, error: `Unable to resolve host: ${hostname}` };
    }

    for (const record of resolved) {
      if (isPrivateIp(record.address)) {
        return {
          safe: false,
          error: `Domain "${hostname}" resolves to a restricted internal IP address (${record.address}). Access denied.`,
        };
      }
    }
  } catch (dnsErr) {
    return { safe: false, error: `DNS resolution failed for hostname "${hostname}": ${dnsErr.message}` };
  }

  return { safe: true, parsedUrl };
}

/**
 * Asserts that the URL is safe, throwing an error if it is not.
 * @param {string} urlStr
 * @returns {Promise<URL>}
 */
async function assertSafePublicUrl(urlStr) {
  const result = await validateSafePublicUrl(urlStr);
  if (!result.safe) {
    const err = new Error(result.error || 'Access to internal or restricted network endpoints is forbidden.');
    err.statusCode = 400;
    throw err;
  }
  return result.parsedUrl;
}

/**
 * Fetch wrapper that validates target URL and strictly blocks HTTP redirects
 * (redirect: 'manual') to prevent 30x redirect-based SSRF bypasses.
 */
async function safeFetch(urlStr, options = {}) {
  await assertSafePublicUrl(urlStr);
  const res = await fetch(urlStr, {
    ...options,
    redirect: 'manual',
  });
  if (res.status >= 300 && res.status < 400) {
    const err = new Error(`Blocked HTTP redirect (${res.status}) for SSRF protection.`);
    err.statusCode = 400;
    throw err;
  }
  return res;
}

module.exports = {
  isPrivateIp,
  isPrivateIpv4,
  isPrivateIpv6,
  validateSafePublicUrl,
  assertSafePublicUrl,
  safeFetch,
};
