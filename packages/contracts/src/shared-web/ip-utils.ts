export type IpFamily = 0 | 4 | 6;

export interface ClientIpRequestLike {
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string } | null;
  ip?: string;
}

const IPV4_MAPPED_PREFIX = '::ffff:';

function isValidIpv4Literal(candidate: string): boolean {
  const parts = candidate.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) {
      return false;
    }
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return false;
  }
  return true;
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  if (!isValidIpv4Literal(ip)) return null;
  const parts = ip.split('.');
  return (
    (BigInt(Number.parseInt(parts[0]!, 10)) << 24n) |
    (BigInt(Number.parseInt(parts[1]!, 10)) << 16n) |
    (BigInt(Number.parseInt(parts[2]!, 10)) << 8n) |
    BigInt(Number.parseInt(parts[3]!, 10))
  );
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (!ip.includes(':')) return null;
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4Int = parseIpv4ToBigInt(working.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = Number((v4Int >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4Int & 0xffffn).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    if (left.some((g) => g.length === 0) || right.some((g) => g.length === 0)) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = working.split(':');
    if (groups.length !== 8 || groups.some((g) => g.length === 0)) {
      return null;
    }
  }

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

export function detectIpFamily(candidate: string): IpFamily {
  if (isValidIpv4Literal(candidate)) return 4;
  if (parseIpv6ToBigInt(candidate) !== null) return 6;
  return 0;
}

/**
 * Normalizes an IPv4/IPv6 literal (stripping whitespace, brackets, IPv6 zone IDs,
 * and unwrapping IPv4-mapped IPv6 addresses like `::ffff:127.0.0.1` or `::ffff:7f00:1`).
 * Returns `null` when the value is not a valid IP literal.
 */
export function normalizeIpAddress(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx >= 0) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  if (lower.startsWith(IPV4_MAPPED_PREFIX)) {
    const tail = cleaned.slice(IPV4_MAPPED_PREFIX.length);
    if (isValidIpv4Literal(tail)) {
      return tail;
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }

  const family = detectIpFamily(cleaned);
  if (family === 4) return cleaned;
  if (family === 6) return lower;
  return null;
}

export function isIpInCidr(
  rawIp: string | undefined | null,
  rawCidr: string | undefined | null,
): boolean {
  const normalizedIp = normalizeIpAddress(rawIp);
  if (!normalizedIp || !rawCidr || typeof rawCidr !== 'string') return false;
  const trimmedCidr = rawCidr.trim();
  if (!trimmedCidr) return false;

  const slashIdx = trimmedCidr.indexOf('/');
  const cidrAddr = normalizeIpAddress(
    slashIdx >= 0 ? trimmedCidr.slice(0, slashIdx) : trimmedCidr,
  );
  if (!cidrAddr) return false;

  const ipFamily = detectIpFamily(normalizedIp);
  const cidrFamily = detectIpFamily(cidrAddr);
  if (ipFamily === 0 || ipFamily !== cidrFamily) return false;

  const totalBits = ipFamily === 4 ? 32 : 128;
  const rawPrefix = slashIdx >= 0 ? trimmedCidr.slice(slashIdx + 1).trim() : undefined;
  if (rawPrefix !== undefined && !/^\d+$/.test(rawPrefix)) return false;
  const prefix = rawPrefix === undefined ? totalBits : Number.parseInt(rawPrefix, 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > totalBits) return false;
  if (prefix === 0) return true;

  const ipVal = ipFamily === 4 ? parseIpv4ToBigInt(normalizedIp) : parseIpv6ToBigInt(normalizedIp);
  const netVal =
    cidrFamily === 4 ? parseIpv4ToBigInt(cidrAddr) : parseIpv6ToBigInt(cidrAddr);
  if (ipVal === null || netVal === null) return false;

  const shift = BigInt(totalBits - prefix);
  return (ipVal >> shift) === (netVal >> shift);
}

export function parseTrustProxyCidrs(raw: string | undefined | null): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const entries: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const slashIdx = trimmed.indexOf('/');
    const rawAddr = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
    const normalizedAddr = normalizeIpAddress(rawAddr);
    if (!normalizedAddr) continue;
    const family = detectIpFamily(normalizedAddr);
    if (slashIdx < 0) {
      entries.push(normalizedAddr);
      continue;
    }
    const rawPrefix = trimmed.slice(slashIdx + 1).trim();
    if (!/^\d+$/.test(rawPrefix)) continue;
    const prefix = Number.parseInt(rawPrefix, 10);
    const maxBits = family === 4 ? 32 : 128;
    if (prefix >= 0 && prefix <= maxBits) {
      entries.push(`${normalizedAddr}/${prefix}`);
    }
  }
  return Array.from(new Set(entries));
}

export function isIpInTrustedProxies(
  ip: string | undefined | null,
  trustedCidrs: readonly string[] | undefined,
): boolean {
  if (!ip || !trustedCidrs || trustedCidrs.length === 0) return false;
  return trustedCidrs.some((cidr) => isIpInCidr(ip, cidr));
}

export function extractTrustedClientIp(
  req: ClientIpRequestLike,
  trustedCidrs?: readonly string[],
): string {
  const rawPeer = req.socket?.remoteAddress || req.ip || '127.0.0.1';
  const peerIp = normalizeIpAddress(rawPeer) ?? (rawPeer.trim() || '127.0.0.1');
  if (!isIpInTrustedProxies(peerIp, trustedCidrs)) {
    return peerIp.slice(0, 64);
  }

  const rawXff = req.headers?.['x-forwarded-for'];
  const xffString = Array.isArray(rawXff)
    ? rawXff.join(',')
    : typeof rawXff === 'string'
      ? rawXff
      : '';
  if (!xffString.trim()) {
    return peerIp.slice(0, 64);
  }

  const hops: string[] = [];
  for (const part of xffString.split(',')) {
    const normalized = normalizeIpAddress(part);
    if (normalized) hops.push(normalized);
  }
  if (hops.length === 0) return peerIp.slice(0, 64);

  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i]!;
    if (!isIpInTrustedProxies(hop, trustedCidrs)) {
      return hop.slice(0, 64);
    }
  }
  return (hops[0] ?? peerIp).slice(0, 64);
}

/**
 * Canonical SSRF guard covering RFC1918, loopback, 0.0.0.0/8, CGNAT (100.64.0.0/10),
 * cloud metadata / link-local (169.254.0.0/16 & fe80::/10), benchmark (198.18.0.0/15),
 * documentation/TEST-NET (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32),
 * multicast/reserved (224.0.0.0/4+, ff00::/8), ULA (fc00::/7), NAT64 (64:ff9b::/96),
 * IPv4-mapped/compatible IPv6 (`::ffff:...`), and non-standard octal/hex/integer IP literals.
 */
export function isPrivateOrReservedIpAddress(rawIp: string | undefined | null): boolean {
  if (!rawIp || typeof rawIp !== 'string') return true;
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!cleaned) return true;

  // Non-standard integer/hex/octal IP encodings (e.g. 0x7f000001, 2130706433, 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(cleaned)) return true;
  if (/^\d+(?:\.\d+){1,3}$/.test(cleaned) && !isValidIpv4Literal(cleaned)) return true;
  if (/^0x[0-9a-f]+(?:\.[0-9a-fx]+)+$/i.test(cleaned)) return true;

  const normalized = normalizeIpAddress(cleaned);
  if (!normalized) {
    if (cleaned.startsWith(IPV4_MAPPED_PREFIX)) return true;
    return false;
  }

  if (isValidIpv4Literal(normalized)) {
    const parts = normalized.split('.').map((p) => Number.parseInt(p, 10));
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    const c = parts[2] ?? 0;
    return (
      a === 0 || // 0.0.0.0/8
      a === 10 || // 10.0.0.0/8 RFC1918
      a === 127 || // 127.0.0.0/8 loopback
      (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
      (a === 169 && b === 254) || // 169.254.0.0/16 cloud metadata / link-local
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 RFC1918
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 & 192.0.2.0/24
      (a === 192 && b === 168) || // 192.168.0.0/16 RFC1918
      (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmark
      (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
      a >= 224 // multicast & future reserved
    );
  }

  const v6 = parseIpv6ToBigInt(normalized);
  if (v6 === null) return false;
  if (v6 === 0n || v6 === 1n) return true; // :: and ::1

  // IPv4-compatible / IPv4-mapped / IPv4-translated embedded low-32-bit ranges
  if ((v6 >> 32n) === 0n || (v6 >> 32n) === 0xffffn) {
    const low32 = Number(v6 & 0xffffffffn) >>> 0;
    const v4 = `${(low32 >>> 24) & 0xff}.${(low32 >>> 16) & 0xff}.${(low32 >>> 8) & 0xff}.${low32 & 0xff}`;
    return isPrivateOrReservedIpAddress(v4);
  }

  return (
    isIpInCidr(normalized, 'fc00::/7') || // Unique Local (fc00::/7)
    isIpInCidr(normalized, 'fe80::/10') || // Link-Local (fe80::/10)
    isIpInCidr(normalized, 'ff00::/8') || // Multicast (ff00::/8)
    isIpInCidr(normalized, '64:ff9b::/96') || // NAT64 well-known prefix
    isIpInCidr(normalized, '64:ff9b:1::/48') || // NAT64 local-use
    isIpInCidr(normalized, '100::/64') || // Discard-Only (RFC 6666)
    isIpInCidr(normalized, '2001:db8::/32') // Documentation (RFC 3849)
  );
}
