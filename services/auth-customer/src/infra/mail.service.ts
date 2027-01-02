import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { ErrorCode } from '@atelier/contracts';
import { resolveReachableStorefrontBaseUrl } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import {
  AUTH_CONFIG_TOKEN,
  DEFAULT_SMTP_FROM,
  type AuthCustomerConfig,
} from '../config/env';

export const ALLOWED_PROD_LIVE_SMTP_PORTS: ReadonlySet<number> = new Set([25, 465, 587, 2525]);
const BLOCKED_INTERNAL_INFRA_PORTS: ReadonlySet<number> = new Set([
  5432, 6379, 5672, 15672, 9000, 9001, 7700, 9200, 11211, 27017,
]);

function isBlockedIpv4Octets(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function expandIpv6ToWords(ip: string): number[] | null {
  const zoneStripped = ip.split('%')[0]!.toLowerCase();
  let normalized = zoneStripped;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Parts = normalized
      .slice(lastColon + 1)
      .split('.')
      .map((p) => Number.parseInt(p, 10));
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16);
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const words = full.map((h) => Number.parseInt(h, 16));
  return words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff) ? null : words;
}

export function isPrivateOrReservedSmtpIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(trimmed.split('%')[0] ?? '');
  if (version === 4) {
    const octets = trimmed.split('.').map((p) => Number.parseInt(p, 10));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    return isBlockedIpv4Octets(octets[0]!, octets[1]!);
  }
  if (version === 6) {
    if (trimmed.includes('%')) return true;
    const words = expandIpv6ToWords(trimmed);
    if (!words) return true;
    const allZeroPrefix = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
    if (allZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
      return true; // :: and ::1
    }
    if (allZeroPrefix && (words[5] === 0xffff || words[5] === 0)) {
      const a = (words[6]! >> 8) & 0xff;
      const b = words[6]! & 0xff;
      return isBlockedIpv4Octets(a, b);
    }
    const w0 = words[0]!;
    return (
      (w0 & 0xfe00) === 0xfc00 || // fc00::/7 unique local
      (w0 & 0xffc0) === 0xfe80 || // fe80::/10 link-local
      (w0 & 0xff00) === 0xff00 || // ff00::/8 multicast
      (w0 === 0x2001 && words[1] === 0x0db8) // 2001:db8::/32 documentation
    );
  }
  return true;
}

export type SmtpDnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<Array<{ address: string; family?: number }>>;

export function assertPublicLiveSmtpHostAndPortSync(
  smtpHost: string,
  smtpPort: number,
  isProduction = false,
): string {
  const cleaned = smtpHost.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!cleaned || /[\s/@\\?&#]/.test(cleaned)) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Địa chỉ máy chủ LIVE_SMTP không hợp lệ.',
    );
  }
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Cổng máy chủ LIVE_SMTP không hợp lệ.',
    );
  }
  if (
    BLOCKED_INTERNAL_INFRA_PORTS.has(smtpPort) ||
    (smtpPort >= 4000 && smtpPort <= 4019) ||
    (isProduction && !ALLOWED_PROD_LIVE_SMTP_PORTS.has(smtpPort))
  ) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Cổng LIVE_SMTP không nằm trong danh sách cổng gửi thư công cộng được phép (25, 465, 587, 2525).',
    );
  }

  const ipVer = net.isIP(cleaned.split('%')[0] ?? '');
  if (ipVer !== 0) {
    if (isPrivateOrReservedSmtpIp(cleaned)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Máy chủ LIVE_SMTP không được trỏ tới địa chỉ IP nội bộ, loopback hoặc metadata.',
      );
    }
    return cleaned;
  }

  if (
    !cleaned.includes('.') ||
    cleaned === 'localhost' ||
    cleaned.endsWith('.localhost') ||
    cleaned.endsWith('.local') ||
    cleaned.endsWith('.internal') ||
    cleaned.endsWith('.home.arpa') ||
    cleaned.endsWith('.lan') ||
    cleaned.endsWith('.corp') ||
    cleaned.endsWith('.svc.cluster.local')
  ) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Máy chủ LIVE_SMTP không được phép sử dụng tên miền nội bộ hoặc đơn nhãn.',
    );
  }
  return cleaned;
}

export async function assertPublicLiveSmtpTarget(
  smtpHost: string,
  smtpPort: number,
  options: {
    isProduction?: boolean;
    lookupFn?: SmtpDnsLookupFn;
    allowUnresolvedInMockTest?: boolean;
  } = {},
): Promise<void> {
  const cleaned = assertPublicLiveSmtpHostAndPortSync(
    smtpHost,
    smtpPort,
    Boolean(options.isProduction),
  );
  if (net.isIP(cleaned) !== 0) {
    return;
  }
  const lookup: SmtpDnsLookupFn = options.lookupFn ?? dns.lookup;
  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookup(cleaned, { all: true, verbatim: true });
  } catch {
    if (options.allowUnresolvedInMockTest && !options.isProduction) {
      return;
    }
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Không thể phân giải DNS cho máy chủ LIVE_SMTP đã nhập.',
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Máy chủ LIVE_SMTP không có bản ghi DNS hợp lệ.',
    );
  }
  for (const rec of records) {
    if (!rec?.address || isPrivateOrReservedSmtpIp(rec.address)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Máy chủ LIVE_SMTP phân giải về địa chỉ IP nội bộ hoặc bị cấm.',
      );
    }
  }
}

function isLocalSmtpHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === 'mailpit'
  );
}

function sanitizeHeaderToken(raw: string | undefined): string {
  return (raw ?? '').replace(/[\r\n"<>]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function formatRuntimeSmtpFrom(params: {
  fromName?: string;
  fromEmail?: string;
  smtpUser?: string;
  fallbackFrom?: string;
}): string {
  const cleanName = sanitizeHeaderToken(params.fromName);
  const cleanEmail = (params.fromEmail ?? '').replace(/[\r\n<>]/g, '').trim();
  if (cleanName && cleanEmail) {
    return `${cleanName} <${cleanEmail}>`;
  }
  if (cleanEmail) {
    return cleanEmail;
  }
  if (params.smtpUser && params.smtpUser.trim().includes('@')) {
    return cleanName
      ? `${cleanName} <${params.smtpUser.trim()}>`
      : params.smtpUser.trim();
  }
  return params.fallbackFrom?.trim() || DEFAULT_SMTP_FROM;
}

export interface RuntimeSmtpApplyInput {
  emailMode: 'LOCAL_MAILBOX' | 'LIVE_SMTP';
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPass?: string;
  smtpFromName?: string;
  smtpFromEmail?: string;
  publicStorefrontUrl?: string | null;
}

export interface VerifyAndSendTestEmailParams {
  recipientEmail: string;
  candidateConfig?: RuntimeSmtpApplyInput;
  transportFactory?: typeof nodemailer.createTransport;
  lookupFn?: SmtpDnsLookupFn;
}

export interface VerifyAndSendTestEmailResult {
  ok: boolean;
  latencyMs: number;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  from: string;
  recipientEmail: string;
  summaryVi: string;
  errorDetail: string | null;
}

function normalizeSmtpPasswordForHost(
  host: string,
  rawPass: string | undefined,
): string | undefined {
  const trimmed = rawPass?.trim();
  if (!trimmed) return undefined;
  if (/(?:^|\.)(?:gmail|googlemail)\.com$/i.test(host.trim())) {
    return trimmed.replace(/\s+/g, '');
  }
  return trimmed;
}

function buildNodemailerTransport(
  params: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
  },
  factory: typeof nodemailer.createTransport = nodemailer.createTransport,
): { transporter: nodemailer.Transporter; hasAuth: boolean } {
  const normalizedPass = normalizeSmtpPasswordForHost(params.host, params.pass);
  const hasAuth = Boolean(params.user && normalizedPass);
  const useLocalMailpitMode = !hasAuth && isLocalSmtpHost(params.host);

  const transporter = factory({
    host: params.host,
    port: params.port,
    secure: useLocalMailpitMode ? false : params.secure,
    ...(useLocalMailpitMode ? { ignoreTLS: true } : { requireTLS: !params.secure }),
    ...(hasAuth ? { auth: { user: params.user, pass: normalizedPass } } : {}),
    connectionTimeout: useLocalMailpitMode ? 5000 : 12000,
    greetingTimeout: useLocalMailpitMode ? 5000 : 12000,
    socketTimeout: useLocalMailpitMode ? 8000 : 15000,
  });

  return { transporter, hasAuth };
}

@Injectable()
export class MailService {
  private readonly logger = createLogger('@atelier/auth-customer:mail');
  private transporter: nodemailer.Transporter;
  private smtpAuthConfigured: boolean;
  private transportFactory: typeof nodemailer.createTransport = nodemailer.createTransport;
  private readonly initialLocalHost: string;
  private readonly initialLocalPort: number;
  private activeEmailMode: 'LOCAL_MAILBOX' | 'LIVE_SMTP';
  private configuredPublicStorefrontUrl: string | null = null;

  constructor(@Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig) {
    const { host, port, secure, user, pass } = this.config.smtp;
    this.initialLocalHost = isLocalSmtpHost(host) ? host : '127.0.0.1';
    this.initialLocalPort = isLocalSmtpHost(host) ? port : 1025;
    this.activeEmailMode = isLocalSmtpHost(host) ? 'LOCAL_MAILBOX' : 'LIVE_SMTP';
    const built = buildNodemailerTransport({ host, port, secure, user, pass });
    this.transporter = built.transporter;
    this.smtpAuthConfigured = built.hasAuth;
  }

  private isProductionEnv(): boolean {
    const cfgNodeEnv = (this.config.nodeEnv ?? '').trim().toLowerCase();
    const envNodeEnv = (process.env.NODE_ENV ?? '').trim().toLowerCase();
    const appEnv = (process.env.APP_ENV ?? '').trim().toLowerCase();
    return cfgNodeEnv === 'production' || envNodeEnv === 'production' || appEnv === 'production';
  }

  private async sendMailWithDevMailpitFallback(
    mailOptions: nodemailer.SendMailOptions,
    logContext: Record<string, unknown>,
    successMessage: string,
  ): Promise<void> {
    try {
      await this.transporter.sendMail(mailOptions);
      this.logger.info(
        {
          ...logContext,
          smtpHost: this.config.smtp.host,
          smtpPort: this.config.smtp.port,
          smtpSecure: this.config.smtp.secure,
          smtpAuthConfigured: this.smtpAuthConfigured,
        },
        successMessage,
      );
      return;
    } catch (primaryError) {
      if (this.isProductionEnv() || isLocalSmtpHost(this.config.smtp.host)) {
        throw primaryError;
      }

      const fallbackHost = this.initialLocalHost || '127.0.0.1';
      const fallbackPort = this.initialLocalPort || 1025;
      const rawErrMsg =
        primaryError instanceof Error ? primaryError.message : String(primaryError);
      const scrubbedErrMsg = this.config.smtp.pass
        ? rawErrMsg.split(this.config.smtp.pass).join('[REDACTED]')
        : rawErrMsg;

      this.logger.warn(
        {
          ...logContext,
          primarySmtpHost: this.config.smtp.host,
          primarySmtpPort: this.config.smtp.port,
          fallbackSmtpHost: fallbackHost,
          fallbackSmtpPort: fallbackPort,
          primaryError: scrubbedErrMsg.slice(0, 300),
        },
        'External SMTP send failed in non-production; falling back to local Mailpit (127.0.0.1:1025)',
      );

      const { transporter: mailpitTransporter } = buildNodemailerTransport(
        {
          host: fallbackHost,
          port: fallbackPort,
          secure: false,
        },
        this.transportFactory,
      );

      try {
        await mailpitTransporter.sendMail(mailOptions);
        this.logger.info(
          {
            ...logContext,
            smtpHost: fallbackHost,
            smtpPort: fallbackPort,
            smtpSecure: false,
            smtpAuthConfigured: false,
            mailpitFallback: true,
          },
          `${successMessage} (local Mailpit fallback)`,
        );
      } finally {
        if (typeof (mailpitTransporter as { close?: unknown }).close === 'function') {
          try {
            mailpitTransporter.close();
          } catch {
            // Ignore close errors on temporary fallback transporter
          }
        }
      }
    }
  }

  private resolveTransportParams(input: RuntimeSmtpApplyInput): {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    from: string;
  } {
    if (input.emailMode === 'LOCAL_MAILBOX') {
      const candidateHost = input.smtpHost?.trim() || this.initialLocalHost;
      const host = isLocalSmtpHost(candidateHost) ? candidateHost : this.initialLocalHost;
      const port =
        isLocalSmtpHost(candidateHost) && Number.isInteger(input.smtpPort) && input.smtpPort > 0
          ? input.smtpPort
          : this.initialLocalPort;
      const from = formatRuntimeSmtpFrom({
        fromName: input.smtpFromName,
        fromEmail: input.smtpFromEmail,
        fallbackFrom: this.config.smtp.from,
      });
      return {
        host,
        port,
        secure: false,
        from,
      };
    }

    const host = input.smtpHost.trim() || 'smtp.gmail.com';
    const port = Number.isInteger(input.smtpPort) && input.smtpPort > 0 ? input.smtpPort : 465;
    const secure = Boolean(input.smtpSecure);
    const user = input.smtpUser?.trim() || undefined;
    const pass = normalizeSmtpPasswordForHost(host, input.smtpPass);
    const from = formatRuntimeSmtpFrom({
      fromName: input.smtpFromName,
      fromEmail: input.smtpFromEmail,
      smtpUser: user,
      fallbackFrom: this.config.smtp.from,
    });

    return {
      host,
      port,
      secure,
      ...(user ? { user } : {}),
      ...(pass ? { pass } : {}),
      from,
    };
  }

  /**
   * Hot-swaps the active SMTP transporter and `this.config.smtp` in 0ms without service restart.
   */
  applyRuntimeSmtpConfig(
    input: RuntimeSmtpApplyInput,
    transportFactory: typeof nodemailer.createTransport = nodemailer.createTransport,
  ): void {
    if (input.emailMode === 'LIVE_SMTP') {
      assertPublicLiveSmtpHostAndPortSync(
        input.smtpHost.trim() || 'smtp.gmail.com',
        Number.isInteger(input.smtpPort) && input.smtpPort > 0 ? input.smtpPort : 465,
        this.isProductionEnv(),
      );
    }
    this.activeEmailMode = input.emailMode;
    this.transportFactory = transportFactory;
    const next = this.resolveTransportParams(input);
    const built = buildNodemailerTransport(next, transportFactory);
    const previous = this.transporter;

    this.config.smtp.host = next.host;
    this.config.smtp.port = next.port;
    this.config.smtp.secure = next.secure;
    if (next.user) {
      this.config.smtp.user = next.user;
    } else {
      delete this.config.smtp.user;
    }
    if (next.pass) {
      this.config.smtp.pass = next.pass;
    } else {
      delete this.config.smtp.pass;
    }
    this.config.smtp.from = next.from;

    if (input.publicStorefrontUrl !== undefined) {
      this.configuredPublicStorefrontUrl = input.publicStorefrontUrl?.trim() || null;
    }

    this.transporter = built.transporter;
    this.smtpAuthConfigured = built.hasAuth;

    if (previous && typeof (previous as { close?: unknown }).close === 'function') {
      try {
        previous.close();
      } catch {
        // Ignore non-fatal cleanup errors on previous connection pool
      }
    }

    this.logger.info(
      {
        emailMode: input.emailMode,
        smtpHost: next.host,
        smtpPort: next.port,
        smtpSecure: next.secure,
        smtpAuthConfigured: this.smtpAuthConfigured,
        from: next.from,
      },
      'Hot-applied runtime SMTP configuration (0ms restart)',
    );
  }

  /**
   * Verifies a candidate (or active) SMTP configuration using an isolated temporary transporter
   * and delivers a real test email without mutating the live active transporter on failure.
   */
  async verifyAndSendTestEmail(
    params: VerifyAndSendTestEmailParams,
  ): Promise<VerifyAndSendTestEmailResult> {
    const startedAt = Date.now();
    const recipientEmail = params.recipientEmail.trim().toLowerCase();
    const resolved = params.candidateConfig
      ? this.resolveTransportParams(params.candidateConfig)
      : {
          host: this.config.smtp.host,
          port: this.config.smtp.port,
          secure: this.config.smtp.secure,
          user: this.config.smtp.user,
          pass: this.config.smtp.pass,
          from: this.config.smtp.from,
        };

    const effectiveEmailMode = params.candidateConfig?.emailMode ?? this.activeEmailMode;
    if (effectiveEmailMode === 'LIVE_SMTP') {
      await assertPublicLiveSmtpTarget(resolved.host, resolved.port, {
        isProduction: this.isProductionEnv(),
        lookupFn: params.lookupFn,
        allowUnresolvedInMockTest: Boolean(params.transportFactory) && !params.lookupFn,
      });
    }

    if (
      params.candidateConfig?.emailMode === 'LIVE_SMTP' &&
      (!resolved.user || !resolved.pass)
    ) {
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        smtpHost: resolved.host,
        smtpPort: resolved.port,
        smtpSecure: resolved.secure,
        from: resolved.from,
        recipientEmail,
        summaryVi:
          'Chưa đủ thông tin đăng nhập Email (thiếu địa chỉ Email gửi đi hoặc Mật khẩu ứng dụng).',
        errorDetail: 'MISSING_SMTP_CREDENTIALS',
      };
    }

    const { transporter: tempTransporter } = buildNodemailerTransport(
      resolved,
      params.transportFactory,
    );

    try {
      if (typeof tempTransporter.verify === 'function') {
        await tempTransporter.verify();
      }

      const subject = '[TryVibe Fashion Store] Kiểm tra kết nối Email Hệ thống thành công';
      const text = [
        'Xin chào Chủ đại lý,',
        '',
        'Đây là thư kiểm tra tự động từ Trung tâm Cài đặt & Kết nối Đại lý (TryVibe Fashion Store).',
        `Máy chủ gửi thư (${resolved.host}:${resolved.port}) đã hoạt động thông suốt và sẵn sàng gửi mã bảo mật OTP 2FA, khôi phục mật khẩu và biên lai điện tử.`,
        '',
        'Trân trọng,',
        'TryVibe Fashion Store',
      ].join('\n');

      const html = [
        '<div style="font-family:Inter,Arial,sans-serif;max-width:540px;margin:0 auto;padding:28px;border:1px solid #d6c5a7;border-radius:12px;background:#fbf7ef;color:#1c1410">',
        '<p style="letter-spacing:0.18em;font-size:11px;text-transform:uppercase;color:#8a672c;margin:0 0 10px">TryVibe Fashion Store · Kiểm tra kết nối Email</p>',
        '<h2 style="font-size:21px;font-weight:600;margin:0 0 12px;color:#1c1410">Kết nối Email Hệ thống thành công!</h2>',
        `<p style="font-size:14px;line-height:1.65;margin:0 0 14px;color:#3d2f27">Hệ thống đã xác thực và gửi thư thử thành công qua máy chủ <strong>${escapeHtml(resolved.host)}:${resolved.port}</strong>.</p>`,
        '<p style="font-size:13px;color:#6b5b4c;line-height:1.55;margin:0">Bạn có thể yên tâm bấm Lưu cấu hình để kích hoạt gửi mã OTP 2FA và thông báo đơn hàng tự động.</p>',
        '</div>',
      ].join('');

      await tempTransporter.sendMail({
        from: resolved.from,
        to: recipientEmail,
        subject,
        text,
        html,
      });

      const latencyMs = Math.max(1, Date.now() - startedAt);
      return {
        ok: true,
        latencyMs,
        smtpHost: resolved.host,
        smtpPort: resolved.port,
        smtpSecure: resolved.secure,
        from: resolved.from,
        recipientEmail,
        summaryVi: `Đã kết nối máy chủ ${resolved.host}:${resolved.port} và gửi thư kiểm tra thành công tới ${recipientEmail}.`,
        errorDetail: null,
      };
    } catch (error) {
      if (error instanceof ApiDomainException) {
        throw error;
      }
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const rawMessage = error instanceof Error ? error.message : String(error);
      const scrubbedMessage = [resolved.pass, params.candidateConfig?.smtpPass?.trim()]
        .filter((s): s is string => Boolean(s))
        .reduce((acc, secret) => acc.split(secret).join('[REDACTED]'), rawMessage);
      const isGoogleBadCreds =
        /535[- ]5\.7\.8|Username and Password not accepted|BadCredentials/i.test(rawMessage) &&
        /gmail|google/i.test(resolved.host);
      const prodErrorCode = isGoogleBadCreds || /\b535\b|authentication|badcredentials|invalid login/i.test(rawMessage)
        ? 'SMTP_AUTH_FAILED'
        : /ETIMEDOUT|timeout/i.test(rawMessage)
          ? 'SMTP_CONNECTION_TIMEOUT'
          : /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH/i.test(rawMessage)
            ? 'SMTP_HOST_UNREACHABLE'
            : 'SMTP_PROBE_FAILED';
      return {
        ok: false,
        latencyMs,
        smtpHost: resolved.host,
        smtpPort: resolved.port,
        smtpSecure: resolved.secure,
        from: resolved.from,
        recipientEmail,
        summaryVi: isGoogleBadCreds
          ? 'Google từ chối đăng nhập (535-5.7.8): Mật khẩu ứng dụng 16 ký tự đã hết hiệu lực hoặc chưa đúng. Hãy tạo mã Mật khẩu ứng dụng mới trong Tài khoản Google (Bảo mật -> Xác minh 2 bước -> Mật khẩu ứng dụng) rồi dán lại.'
          : 'Không thể kết nối hoặc gửi thư qua máy chủ Email đã nhập. Vui lòng kiểm tra lại máy chủ, cổng và Mật khẩu ứng dụng.',
        errorDetail: this.isProductionEnv() ? prodErrorCode : scrubbedMessage.slice(0, 300),
      };
    } finally {
      if (typeof (tempTransporter as { close?: unknown }).close === 'function') {
        try {
          tempTransporter.close();
        } catch {
          // Ignore close error on temporary probe transporter
        }
      }
    }
  }

  async sendEmailOtp(params: {
    to: string;
    fullName: string;
    otpCode: string;
    purpose: string;
  }): Promise<void> {
    const { to, fullName, otpCode, purpose } = params;
    const subject = `[TryVibe Fashion Store] Mã xác thực 2FA: ${otpCode}`;
    const text = [
      `Xin chào ${fullName},`,
      '',
      `Mã xác thực OTP 6 chữ số của bạn (${purpose}) tại TryVibe Fashion Store là: ${otpCode}`,
      '',
      'Mã OTP có hiệu lực trong vòng 5 phút (300 giây).',
      'Vui lòng không chia sẻ mã này với bất kỳ ai để đảm bảo an toàn tài khoản.',
      '',
      'Trân trọng,',
      'TryVibe Fashion Store Security Team',
    ].join('\n');

    const html = [
      '<div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e5e5;border-radius:8px;color:#171717">',
      '<p style="letter-spacing:0.18em;font-size:12px;text-transform:uppercase;color:#737373;margin:0 0 12px">TryVibe Fashion Store · Bảo mật 2 lớp (2FA)</p>',
      `<h2 style="font-size:20px;font-weight:600;margin:0 0 12px">Xin chào ${escapeHtml(fullName)},</h2>`,
      `<p style="font-size:14px;line-height:1.6;margin:0 0 16px">Đây là mã xác thực 6 chữ số dành cho phiên đăng nhập (${escapeHtml(purpose)}) của bạn:</p>`,
      `<div style="font-size:32px;font-weight:700;letter-spacing:0.28em;text-align:center;padding:16px 20px;background:#faf8f5;border:1px solid #d6cfc7;border-radius:6px;margin:0 0 16px">${escapeHtml(otpCode)}</div>`,
      '<p style="font-size:13px;color:#525252;line-height:1.5;margin:0">Mã có hiệu lực trong <strong>5 phút</strong>. Nếu bạn không yêu cầu mã này, hãy đổi mật khẩu ngay lập tức.</p>',
      '</div>',
    ].join('');

    await this.sendMailWithDevMailpitFallback(
      {
        from: this.config.smtp.from,
        to,
        subject,
        text,
        html,
      },
      { to, purpose },
      'Sent 2FA Email OTP via SMTP',
    );
  }

  async sendPasswordResetEmail(params: {
    to: string;
    fullName: string;
    otpCode: string;
    resetLink: string;
    ttlMinutes: number;
  }): Promise<void> {
    const { to, fullName, otpCode, resetLink, ttlMinutes } = params;
    const subject = `[TryVibe Fashion Store] Mã khôi phục mật khẩu: ${otpCode}`;
    const text = [
      `Xin chào ${fullName},`,
      '',
      'Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản TryVibe Fashion Store của bạn.',
      `Mã khôi phục 6 chữ số của bạn là: ${otpCode}`,
      '',
      `Hoặc mở trực tiếp liên kết đặt lại mật khẩu: ${resetLink}`,
      '',
      `Mã khôi phục có hiệu lực trong ${ttlMinutes} phút và chỉ sử dụng một lần.`,
      'Nếu bạn không thực hiện yêu cầu này, vui lòng bỏ qua email này.',
      '',
      'Trân trọng,',
      'TryVibe Fashion Store Security Team',
    ].join('\n');

    const html = [
      '<div style="font-family:Inter,Arial,sans-serif;max-width:540px;margin:0 auto;padding:28px;border:1px solid #d6c5a7;border-radius:12px;background:#fbf7ef;color:#1c1410">',
      '<p style="letter-spacing:0.18em;font-size:11px;text-transform:uppercase;color:#8a672c;margin:0 0 10px">TryVibe Fashion Store · Khôi phục mật khẩu</p>',
      `<h2 style="font-size:22px;font-weight:600;margin:0 0 12px;color:#1c1410">Xin chào ${escapeHtml(fullName)},</h2>`,
      '<p style="font-size:14px;line-height:1.65;margin:0 0 16px;color:#3d2f27">Sử dụng mã OTP 6 chữ số dưới đây tại trang <strong>/quen-mat-khau</strong> để đặt lại mật khẩu tài khoản của bạn:</p>',
      `<div style="font-size:34px;font-weight:700;letter-spacing:0.28em;text-align:center;padding:18px 20px;background:#ffffff;border:1px solid #b08a4a;border-radius:10px;color:#1c1410;margin:0 0 18px">${escapeHtml(otpCode)}</div>`,
      `<p style="text-align:center;margin:0 0 18px"><a href="${escapeHtml(resetLink)}" style="display:inline-block;padding:12px 24px;border-radius:999px;background:#1c1410;color:#ebcf8f;text-decoration:none;font-size:13px;font-weight:600;letter-spacing:0.08em">Mở trang Đặt lại mật khẩu</a></p>`,
      `<p style="font-size:13px;color:#6b5b4c;line-height:1.55;margin:0">Mã có hiệu lực trong <strong>${ttlMinutes} phút</strong> và chỉ dùng 1 lần. Khi đặt lại mật khẩu thành công, toàn bộ phiên đăng nhập cũ sẽ tự động đăng xuất.</p>`,
      '</div>',
    ].join('');

    await this.sendMailWithDevMailpitFallback(
      {
        from: this.config.smtp.from,
        to,
        subject,
        text,
        html,
      },
      { to, ttlMinutes },
      'Sent Password Reset HTML email via SMTP',
    );
  }

  async sendGuestOrderOtpEmail(params: {
    to: string;
    orderCode: string;
    otp: string;
    ttlSeconds: number;
  }): Promise<void> {
    const { to, orderCode, otp, ttlSeconds } = params;
    const ttlMinutes = Math.max(1, Math.round(ttlSeconds / 60));
    const subject = `[TryVibe Fashion Store] Mã xác thực đơn hàng ${orderCode}: ${otp}`;
    const text = [
      'Xin chào Quý khách,',
      '',
      `Chúng tôi nhận được yêu cầu xác thực quyền tra cứu đơn hàng ${orderCode} trên kênh CSKH TryVibe.`,
      `Mã OTP 6 chữ số của bạn là: ${otp}`,
      '',
      `Mã có hiệu lực trong vòng ${ttlMinutes} phút (${ttlSeconds} giây) và chỉ sử dụng một lần.`,
      'CẢNH BÁO BẢO MẬT: Tuyệt đối KHÔNG chia sẻ mã OTP này cho bất kỳ ai (kể cả nhân viên).',
      'Nếu bạn không yêu cầu tra cứu đơn hàng này, vui lòng bỏ qua email.',
      '',
      'Trân trọng,',
      'TryVibe Fashion Store CSKH & Bảo mật',
    ].join('\n');

    const html = [
      '<div style="font-family:Inter,Arial,sans-serif;max-width:540px;margin:0 auto;padding:28px;border:1px solid #d6c5a7;border-radius:12px;background:#fbf7ef;color:#1c1410">',
      '<p style="letter-spacing:0.18em;font-size:11px;text-transform:uppercase;color:#8a672c;margin:0 0 10px">TryVibe Fashion Store · Xác thực đơn hàng</p>',
      '<h2 style="font-size:21px;font-weight:600;margin:0 0 12px;color:#1c1410">Xác nhận quyền tra cứu đơn hàng</h2>',
      `<p style="font-size:14px;line-height:1.65;margin:0 0 16px;color:#3d2f27">Nhập mã OTP 6 chữ số dưới đây trong khung chat CSKH để xác thực đơn hàng <strong>${escapeHtml(orderCode)}</strong>:</p>`,
      `<div style="font-size:34px;font-weight:700;letter-spacing:0.28em;text-align:center;padding:18px 20px;background:#ffffff;border:1px solid #b08a4a;border-radius:10px;color:#1c1410;margin:0 0 18px">${escapeHtml(otp)}</div>`,
      `<p style="font-size:13px;color:#6b5b4c;line-height:1.55;margin:0 0 10px">Mã có hiệu lực trong <strong>${ttlMinutes} phút (${ttlSeconds} giây)</strong> và chỉ dùng 1 lần.</p>`,
      '<p style="font-size:12px;color:#8a2c2c;line-height:1.5;margin:0;padding:10px 12px;background:#fff5f5;border:1px solid #f0caca;border-radius:8px"><strong>Lưu ý bảo mật:</strong> Tuyệt đối không chia sẻ mã OTP này với bất kỳ ai. Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email.</p>',
      '</div>',
    ].join('');

    await this.sendMailWithDevMailpitFallback(
      {
        from: this.config.smtp.from,
        to,
        subject,
        text,
        html,
      },
      { to, orderCode, ttlSeconds },
      'Sent Guest Order OTP email via SMTP',
    );
  }

  resolveStorefrontBaseUrl(): string {
    return resolveReachableStorefrontBaseUrl({
      configuredPublicUrl: this.configuredPublicStorefrontUrl,
      envStorefrontUrl:
        process.env.PUBLIC_STOREFRONT_URL?.trim() ||
        process.env.STOREFRONT_URL?.trim() ||
        process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim() ||
        this.config.oauth.storefrontRedirectBase,
    });
  }

  async sendPasswordChangedConfirmationEmail(params: {
    to: string;
    fullName: string;
    changedAtIso?: string;
    maskedIp?: string | null;
    flowLabelVi: string;
  }): Promise<void> {
    const greetingName = params.fullName?.trim() || 'Quý khách';
    const parsedDate = params.changedAtIso ? new Date(params.changedAtIso) : new Date();
    const validDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
    const changedAtVi = validDate.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    const safeMaskedIp = params.maskedIp?.trim() || 'Không xác định';
    const resetUrl = `${this.resolveStorefrontBaseUrl()}/quen-mat-khau`;
    const subject =
      '[TryVibe Fashion Store] Thông báo bảo mật: Mật khẩu tài khoản đã được thay đổi';

    const text = [
      `Xin chào ${greetingName},`,
      '',
      'Mật khẩu tài khoản TryVibe Fashion Store của bạn vừa được cập nhật thành công.',
      `- Phương thức thực hiện: ${params.flowLabelVi}`,
      `- Thời điểm (Giờ Việt Nam): ${changedAtVi}`,
      `- Địa chỉ IP ghi nhận: ${safeMaskedIp}`,
      '- Phiên đăng nhập: Toàn bộ phiên đăng nhập cũ trên các thiết bị khác đã được thu hồi tự động.',
      '',
      `CẢNH BÁO BẢO MẬT: Nếu bạn KHÔNG thực hiện thao tác này, vui lòng đặt lại mật khẩu ngay lập tức tại ${resetUrl} và liên hệ bộ phận Bảo mật & CSKH TryVibe Fashion Store.`,
      '',
      'Trân trọng,',
      'TryVibe Fashion Store Security Team',
    ].join('\n');

    const html = [
      '<div style="font-family:Inter,Arial,sans-serif;max-width:540px;margin:0 auto;padding:28px;border:1px solid #d6c5a7;border-radius:12px;background:#fbf7ef;color:#1c1410">',
      '<p style="letter-spacing:0.18em;font-size:11px;text-transform:uppercase;color:#8a672c;margin:0 0 10px">TryVibe Fashion Store · Cảnh báo &amp; Xác nhận Bảo mật</p>',
      `<h2 style="font-size:21px;font-weight:600;margin:0 0 12px;color:#1c1410">Xin chào ${escapeHtml(greetingName)},</h2>`,
      '<p style="font-size:14px;line-height:1.65;margin:0 0 16px;color:#3d2f27">Mật khẩu tài khoản TryVibe Fashion Store của bạn vừa được thay đổi thành công. Để bảo vệ an toàn, toàn bộ phiên đăng nhập cũ trên các thiết bị khác đã được tự động đăng xuất.</p>',
      '<div style="padding:14px 16px;background:#f4ebda;border:1px solid #dfcfaf;border-radius:8px;margin:0 0 16px;font-size:13px;line-height:1.65;color:#3d2f27">',
      `<p style="margin:0"><strong>Phương thức cập nhật:</strong> ${escapeHtml(params.flowLabelVi)}</p>`,
      `<p style="margin:4px 0 0"><strong>Thời điểm ghi nhận:</strong> ${escapeHtml(changedAtVi)} (Giờ Việt Nam)</p>`,
      `<p style="margin:4px 0 0"><strong>Địa chỉ IP:</strong> <span style="font-family:monospace">${escapeHtml(safeMaskedIp)}</span></p>`,
      '</div>',
      `<p style="font-size:12px;color:#8a2c2c;line-height:1.55;margin:0;padding:12px 14px;background:#fff5f5;border:1px solid #f0caca;border-radius:8px"><strong>Cảnh báo bảo mật:</strong> Nếu bạn <strong>không</strong> thực hiện thay đổi này, vui lòng <a href="${escapeHtml(resetUrl)}" style="color:#8a2c2c;font-weight:600">khôi phục lại mật khẩu ngay tại đây</a> và liên hệ bộ phận CSKH TryVibe Fashion Store để khóa bảo vệ tài khoản.</p>`,
      '</div>',
    ].join('');

    await this.sendMailWithDevMailpitFallback(
      {
        from: this.config.smtp.from,
        to: params.to,
        subject,
        text,
        html,
      },
      { to: params.to, flowLabelVi: params.flowLabelVi },
      'Sent Password Changed security confirmation email via SMTP',
    );
  }
}

export function maskClientIpForSecurityEmail(rawIp?: string | null): string {
  const cleaned = (rawIp ?? '').trim().replace(/^::ffff:/i, '');
  if (!cleaned) return 'Không xác định';
  const v4 = cleaned.split('.');
  if (v4.length === 4 && v4.every((part) => /^\d{1,3}$/.test(part))) {
    return `${v4[0]}.${v4[1]}.${v4[2]}.***`;
  }
  if (cleaned.includes(':')) {
    const groups = cleaned.split(':').filter(Boolean);
    return groups.length >= 2 ? `${groups.slice(0, 2).join(':')}:****` : '::***';
  }
  return 'Không xác định';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
