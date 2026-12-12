import * as net from 'node:net';

export interface ClientIpRequestLike {
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string } | null;
  ip?: string;
}

export interface LoadTestBypassConfigLike {
  nodeEnv: string;
  allowLoadTestBypass?: boolean;
}

const IPV4_MAPPED_PREFIX = '::ffff:';

/**
 * Normalizes an IPv4/IPv6 literal (stripping whitespace, brackets, IPv6 zone IDs,
 * and unwrapping IPv4-mapped IPv6 addresses like `::ffff:127.0.0.1`).
 * Returns `null` when the value is not a valid IP literal.
 */
export function normalizeIpAddress(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  let cleaned = raw.trim();
  if (!cleaned) {
    return null;
  }
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx > 0) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (cleaned.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)) {
    const candidateV4 = cleaned.slice(IPV4_MAPPED_PREFIX.length);
    if (net.isIPv4(candidateV4)) {
      return candidateV4;
    }
  }
  const family = net.isIP(cleaned);
  if (family === 4) {
    return cleaned;
  }
  if (family === 6) {
    return cleaned.toLowerCase();
  }
  return null;
}

export function parseTrustProxyCidrs(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') {
    return [];
  }
  const entries: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const [rawAddr, rawPrefix] = trimmed.split('/');
    const normalizedAddr = normalizeIpAddress(rawAddr);
    if (!normalizedAddr) {
      continue;
    }
    const family = net.isIP(normalizedAddr);
    if (rawPrefix === undefined) {
      entries.push(normalizedAddr);
      continue;
    }
    const prefix = Number.parseInt(rawPrefix, 10);
    const maxBits = family === 4 ? 32 : 128;
    if (Number.isInteger(prefix) && prefix >= 0 && prefix <= maxBits) {
      entries.push(`${normalizedAddr}/${prefix}`);
    }
  }
  return Array.from(new Set(entries));
}

function ipv4ToBigInt(ip: string): bigint {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return (
    (BigInt(octets[0] ?? 0) << 24n) |
    (BigInt(octets[1] ?? 0) << 16n) |
    (BigInt(octets[2] ?? 0) << 8n) |
    BigInt(octets[3] ?? 0)
  );
}

function ipv6ToBigInt(ip: string): bigint | null {
  let working = ip.toLowerCase();
  // Expand embedded IPv4 tail if present (e.g., ::ffff:10.0.0.1 or 64:ff9b::192.0.2.33)
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const tailV4 = working.slice(lastColon + 1);
    if (!net.isIPv4(tailV4)) {
      return null;
    }
    const v4Int = ipv4ToBigInt(tailV4);
    const hi = Number((v4Int >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4Int & 0xffffn).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) {
      return null;
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = working.split(':');
  }

  if (groups.length !== 8) {
    return null;
  }

  let result = 0n;
  for (const group of groups) {
    const val = Number.parseInt(group || '0', 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
      return null;
    }
    result = (result << 16n) | BigInt(val);
  }
  return result;
}

export function isIpInCidr(ip: string, cidrOrIp: string): boolean {
  const normalizedIp = normalizeIpAddress(ip);
  if (!normalizedIp) {
    return false;
  }
  const [rawNet, rawPrefix] = cidrOrIp.trim().split('/');
  const normalizedNet = normalizeIpAddress(rawNet);
  if (!normalizedNet) {
    return false;
  }

  const ipFamily = net.isIP(normalizedIp);
  const netFamily = net.isIP(normalizedNet);
  if (ipFamily === 0 || ipFamily !== netFamily) {
    return false;
  }

  const totalBits = ipFamily === 4 ? 32 : 128;
  const prefix =
    rawPrefix === undefined ? totalBits : Number.parseInt(rawPrefix, 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > totalBits) {
    return false;
  }
  if (prefix === 0) {
    return true;
  }

  if (ipFamily === 4) {
    const shift = BigInt(32 - prefix);
    return (ipv4ToBigInt(normalizedIp) >> shift) === (ipv4ToBigInt(normalizedNet) >> shift);
  }

  const ipVal = ipv6ToBigInt(normalizedIp);
  const netVal = ipv6ToBigInt(normalizedNet);
  if (ipVal === null || netVal === null) {
    return false;
  }
  const shift = BigInt(128 - prefix);
  return (ipVal >> shift) === (netVal >> shift);
}

export function isIpInTrustedProxies(
  ip: string,
  trustedCidrs: readonly string[] | undefined,
): boolean {
  if (!trustedCidrs || trustedCidrs.length === 0) {
    return false;
  }
  return trustedCidrs.some((cidr) => isIpInCidr(ip, cidr));
}

/**
 * Extracts the verified client IP address while preventing `X-Forwarded-For` spoofing:
 * - Only trusts `X-Forwarded-For` when the direct socket peer (`req.socket.remoteAddress`)
 *   is explicitly listed in `trustedCidrs` (`TRUST_PROXY_CIDRS`).
 * - When the direct peer is NOT a trusted proxy (default), returns the direct peer IP
 *   and ignores any client-supplied `X-Forwarded-For` header.
 * - When the direct peer IS a trusted proxy, traverses `X-Forwarded-For` from right to left
 *   and returns the right-most untrusted hop.
 */
export function extractTrustedClientIp(
  req: ClientIpRequestLike,
  trustedCidrs?: readonly string[],
): string {
  const rawPeer = req.socket?.remoteAddress || req.ip || '127.0.0.1';
  const peerIp = normalizeIpAddress(rawPeer) ?? rawPeer.trim() ?? '127.0.0.1';

  if (!isIpInTrustedProxies(peerIp, trustedCidrs)) {
    return peerIp;
  }

  const rawXff = req.headers?.['x-forwarded-for'];
  const xffString = Array.isArray(rawXff)
    ? rawXff.join(',')
    : typeof rawXff === 'string'
      ? rawXff
      : '';

  if (!xffString.trim()) {
    return peerIp;
  }

  const hops: string[] = [];
  for (const part of xffString.split(',')) {
    const normalized = normalizeIpAddress(part);
    if (normalized) {
      hops.push(normalized);
    }
  }

  if (hops.length === 0) {
    return peerIp;
  }

  // Pick the right-most untrusted hop (closest non-proxy hop to our edge)
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i]!;
    if (!isIpInTrustedProxies(hop, trustedCidrs)) {
      return hop;
    }
  }

  return hops[0] ?? peerIp;
}

/**
 * Rate-limit `x-load-test-bypass: 1` is ONLY honored when `NODE_ENV === 'test'`
 * or when `ALLOW_LOAD_TEST_BYPASS=true` is explicitly configured in a non-production environment.
 */
export function isLoadTestBypassAllowed(config: LoadTestBypassConfigLike): boolean {
  const env = (config.nodeEnv || '').trim().toLowerCase();
  if (env === 'production') {
    return false;
  }
  if (env === 'test') {
    return true;
  }
  if (config.allowLoadTestBypass === true) {
    return true;
  }
  return (process.env.ALLOW_LOAD_TEST_BYPASS ?? '').trim().toLowerCase() === 'true';
}
