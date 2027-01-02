import * as dns from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { HttpStatus } from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import { PaymentApiException } from '../common/payment-api.exception';

const BLOCKED_WEBHOOK_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  '0.0.0.0',
]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return isBlockedIpv4(cleaned);
  }
  if (ipVersion === 6) {
    const noZone = cleaned.split('%')[0] ?? cleaned;
    if (noZone === '::' || noZone === '::1') {
      return true;
    }
    const v4MappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(noZone);
    if (v4MappedDotted?.[1]) {
      return isBlockedIpv4(v4MappedDotted[1]);
    }
    const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(noZone);
    if (v4MappedHex?.[1] && v4MappedHex?.[2]) {
      const hi = Number.parseInt(v4MappedHex[1], 16);
      const lo = Number.parseInt(v4MappedHex[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(v4);
    }
    const firstHextetHex = noZone.split(':')[0] || '0';
    const firstHextet = Number.parseInt(firstHextetHex, 16);
    if (Number.isNaN(firstHextet)) {
      return true;
    }
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    if (noZone.startsWith('0:') || noZone.startsWith('100::') || noZone.startsWith('2001:db8:')) {
      return true;
    }
    return false;
  }
  return true;
}

export interface ResolvedWebhookTarget {
  url: string;
  parsed: URL;
  hostname: string;
  pinnedIp: string | null;
  ipFamily: 4 | 6 | null;
}

export type WebhookDnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const DEFAULT_WEBHOOK_DNS_LOOKUP: WebhookDnsLookupFn = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true });

export async function resolveSafeOutboundWebhookTarget(
  rawUrl: string,
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
  lookupFn: WebhookDnsLookupFn = DEFAULT_WEBHOOK_DNS_LOOKUP,
): Promise<ResolvedWebhookTarget> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'webhookTargetUrl không phải URL hợp lệ. / Invalid webhookTargetUrl.',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Giao thức "${parsed.protocol}" không được phép cho outbound webhook (chỉ chấp nhận http/https). / Disallowed webhook protocol.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'webhookTargetUrl không được chứa thông tin xác thực trong URL. / Embedded credentials in webhook URL are not allowed.',
    );
  }

  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'webhookTargetUrl thiếu tên miền đích. / Missing webhook hostname.',
    );
  }

  if (
    BLOCKED_WEBHOOK_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Không được phép gửi outbound webhook tới địa chỉ nội bộ hoặc loopback (SSRF blocked). / Disallowed internal webhook target.',
    );
  }

  const literalIpFamily = net.isIP(host);
  if (literalIpFamily !== 0) {
    if (isBlockedIpAddress(host)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không được phép gửi outbound webhook tới địa chỉ IP nội bộ/private/link-local (SSRF blocked). / Disallowed private IP webhook target.',
      );
    }
    return {
      url: parsed.toString(),
      parsed,
      hostname: host,
      pinnedIp: host,
      ipFamily: literalIpFamily === 6 ? 6 : 4,
    };
  }

  let pinnedIp: string | null = null;
  let ipFamily: 4 | 6 | null = null;
  try {
    const resolved = await lookupFn(host);
    if (resolved.length === 0) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không thể phân giải địa chỉ IP công khai cho webhookTargetUrl. / Unable to resolve public IP for webhook target.',
      );
    }
    for (const entry of resolved) {
      if (isBlockedIpAddress(entry.address)) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Tên miền đích phân giải về địa chỉ IP nội bộ/private/link-local (SSRF blocked). / Webhook target resolves to blocked IP.',
        );
      }
    }
    pinnedIp = resolved[0]!.address;
    ipFamily = resolved[0]!.family === 6 ? 6 : 4;
  } catch (error: unknown) {
    if (error instanceof PaymentApiException) {
      throw error;
    }
    if (nodeEnv.trim().toLowerCase() !== 'test') {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không thể phân giải DNS cho webhookTargetUrl. / Failed to resolve webhook hostname.',
      );
    }
  }

  return { url: parsed.toString(), parsed, hostname: host, pinnedIp, ipFamily };
}

export interface PinnedWebhookResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

const MAX_WEBHOOK_RESPONSE_BYTES = 65_536;

export async function dispatchPinnedOutboundWebhook(
  target: ResolvedWebhookTarget,
  params: {
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
    nodeEnv?: string;
  },
): Promise<PinnedWebhookResponse> {
  const isTestEnv = (params.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'test';
  const isFetchMocked =
    isTestEnv && typeof (globalThis.fetch as unknown as { mock?: unknown })?.mock === 'object';

  if (isFetchMocked) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    try {
      const resp = await fetch(target.url, {
        method: 'POST',
        headers: params.headers,
        body: params.body,
        redirect: 'error',
        signal: controller.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        throw new Error('Webhook redirect blocked (SSRF protection).');
      }
      return resp;
    } finally {
      clearTimeout(timer);
    }
  }

  if (!target.pinnedIp || !target.ipFamily || isBlockedIpAddress(target.pinnedIp)) {
    throw new Error('Outbound webhook blocked: missing or unsafe pinned IP.');
  }

  const pinnedIp = target.pinnedIp;
  const ipFamily = target.ipFamily;
  const isHttps = target.parsed.protocol === 'https:';
  const transport = isHttps ? https : http;

  return new Promise<PinnedWebhookResponse>((resolve, reject) => {
    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.parsed.port ? Number(target.parsed.port) : undefined,
        path: `${target.parsed.pathname}${target.parsed.search}`,
        method: 'POST',
        headers: {
          ...params.headers,
          'Content-Length': String(Buffer.byteLength(params.body, 'utf8')),
        },
        ...(isHttps ? { servername: target.hostname } : {}),
        lookup: (_host, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          const wantAll =
            typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all === true;
          if (wantAll) {
            (
              callback as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: pinnedIp, family: ipFamily }]);
          } else {
            (
              callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void
            )(null, pinnedIp, ipFamily);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error(`Webhook redirect HTTP ${status} blocked (SSRF protection).`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          if (total < MAX_WEBHOOK_RESPONSE_BYTES) {
            const slice = chunk.subarray(0, MAX_WEBHOOK_RESPONSE_BYTES - total);
            chunks.push(slice);
            total += slice.length;
          }
        });
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => JSON.parse(rawText),
          });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(params.timeoutMs, () => {
      req.destroy(new Error(`Outbound webhook timed out after ${params.timeoutMs}ms.`));
    });
    req.on('error', reject);
    req.write(params.body);
    req.end();
  });
}
