import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AdminLiveVideoTunnelProviderSchema,
  AdminLiveVideoTunnelStatusSchema,
  AdminLiveVideoTunnelUpdateRequestSchema,
  createApiErrorResponse,
  ErrorCode,
  Permission,
  Role,
  type AdminLiveVideoTunnelProvider,
  type AdminLiveVideoTunnelStatus,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request } from 'express';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import { CurrentUser, RequireAnyPermission } from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';

export const LIVE_VIDEO_TUNNEL_ENV_FILE_PATH_TOKEN =
  'LIVE_VIDEO_TUNNEL_ENV_FILE_PATH_TOKEN';

const LIVE_VIDEO_TUNNEL_HEALTH_TIMEOUT_MS = 5_000;
const INTERNAL_HOT_RELOAD_TIMEOUT_MS = 3_000;

const ALLOWED_AI_OPS_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
]);

const ALLOWED_HTTPS_TUNNEL_SUFFIXES = [
  '.trycloudflare.com',
  '.modal.run',
  '.ngrok-free.app',
  '.ngrok.app',
] as const;

const SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ParsedLiveVideoEnvBlock {
  remoteStreamVtonUrl?: string;
  remoteStreamVtonSecret?: string;
  liveVideoProvider?: AdminLiveVideoTunnelProvider;
}

export type TunnelUrlValidationResult =
  | { ok: true; normalizedUrl: string }
  | { ok: false; reason: string };

export interface TunnelHealthProbeResult {
  healthy: boolean;
  latencyMs: number | null;
  gpuName?: string | null;
  gpuCount?: number;
  vramTotalGb?: number;
  dualGpuActive?: boolean;
  occlusionMaskReady?: boolean;
  lcmLoraLoaded?: boolean;
  frameTunnelReady?: boolean;
  errorReason?: string;
}

function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

export function normalizeAdminLiveVideoProvider(
  raw: string | undefined,
  strict = false,
): AdminLiveVideoTunnelProvider | null {
  if (raw === undefined) {
    return strict ? null : 'auto';
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return strict ? null : 'auto';
  }
  if (
    normalized === 'disabled' ||
    normalized === 'none' ||
    normalized === 'off' ||
    normalized === 'false'
  ) {
    return 'disabled';
  }
  if (normalized === 'decart_lucy' || normalized === 'decart') {
    return 'decart_lucy';
  }
  if (
    normalized === 'fal_lucy' ||
    normalized === 'fal_realtime' ||
    normalized === 'fal'
  ) {
    return 'fal_lucy';
  }
  if (normalized === 'remote_gpu') {
    return 'remote_gpu';
  }
  if (normalized === 'auto') {
    return 'auto';
  }
  const parsed = AdminLiveVideoTunnelProviderSchema.safeParse(normalized);
  if (parsed.success) {
    return parsed.data;
  }
  return strict ? null : 'auto';
}

export function parseRawLiveVideoEnvBlock(
  rawEnvBlock: string,
): { ok: true; data: ParsedLiveVideoEnvBlock } | { ok: false; reason: string } {
  const result: ParsedLiveVideoEnvBlock = {};
  const lines = rawEnvBlock.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIdx).trim();
    const value = stripMatchingQuotes(withoutExport.slice(eqIdx + 1));

    if (key === 'REMOTE_STREAM_VTON_URL') {
      result.remoteStreamVtonUrl = value;
    } else if (key === 'REMOTE_STREAM_VTON_SECRET') {
      result.remoteStreamVtonSecret = value;
    } else if (key === 'TRYON_LIVE_VIDEO_PROVIDER') {
      const provider = normalizeAdminLiveVideoProvider(value, true);
      if (!provider) {
        return {
          ok: false,
          reason: `Giá trị TRYON_LIVE_VIDEO_PROVIDER="${value}" không hợp lệ (chỉ chấp nhận remote_gpu | disabled | auto | decart_lucy | fal_lucy).`,
        };
      }
      result.liveVideoProvider = provider;
    }
  }

  return { ok: true, data: result };
}

function isBlockedPrivateOrInternalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === '0.0.0.0' ||
    lower === '[::]' ||
    lower === '[::1]' ||
    lower === '::' ||
    lower === '::1' ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) {
    return false;
  }
  const octets = [
    Number.parseInt(ipv4Match[1] ?? '0', 10),
    Number.parseInt(ipv4Match[2] ?? '0', 10),
    Number.parseInt(ipv4Match[3] ?? '0', 10),
    Number.parseInt(ipv4Match[4] ?? '0', 10),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0] = octets;
  // Loopback 127.0.0.0/8, Wildcard 0.0.0.0/8, Private 10.0.0.0/8, Link-local/Metadata 169.254.0.0/16,
  // Private 172.16.0.0/12, Private 192.168.0.0/16
  if (a === 127 || a === 0 || a === 10) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return true; // Reject all raw IPv4 literals on HTTPS tunnel URLs
}

export function validateLiveVideoTunnelUrl(
  rawUrl: string,
  options?: { nodeEnv?: string },
): TunnelUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: 'URL tunnel không được để trống.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: 'Định dạng REMOTE_STREAM_VTON_URL không hợp lệ.',
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      reason:
        'REMOTE_STREAM_VTON_URL không được chứa thông tin xác thực (username/password) trong URL.',
    };
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    return {
      ok: false,
      reason:
        'REMOTE_STREAM_VTON_URL không được chứa query string hoặc hash fragment.',
    };
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    return {
      ok: false,
      reason:
        'REMOTE_STREAM_VTON_URL chỉ chấp nhận origin gốc (không chấp nhận đường dẫn con).',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.endsWith('.')) {
    return {
      ok: false,
      reason: 'Hostname của tunnel không hợp lệ.',
    };
  }

  const effectiveNodeEnv = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development')
    .trim()
    .toLowerCase();

  // Allow local dev video worker ONLY on http://127.0.0.1:4029 or http://localhost:4029 outside production
  if (parsed.protocol === 'http:') {
    if (effectiveNodeEnv === 'production') {
      return {
        ok: false,
        reason:
          'Chặn SSRF (Production): Không cho phép kết nối HTTP loopback (127.0.0.1:4029 / localhost:4029) trong môi trường production; bắt buộc dùng HTTPS tunnel hợp lệ.',
      };
    }
    if (
      (hostname === '127.0.0.1' || hostname === 'localhost') &&
      parsed.port === '4029'
    ) {
      return {
        ok: true,
        normalizedUrl: `http://${hostname}:4029`,
      };
    }
    return {
      ok: false,
      reason:
        'Giao thức HTTP chỉ cho phép duy nhất cổng local video worker http://127.0.0.1:4029 hoặc http://localhost:4029 (chặn toàn bộ cổng nội bộ DB/Redis/MinIO/Ollama và IP nội bộ).',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'REMOTE_STREAM_VTON_URL bắt buộc dùng giao thức https://.',
    };
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    return {
      ok: false,
      reason: 'Tunnel HTTPS công khai không được chỉ định cổng nội bộ tùy chỉnh.',
    };
  }

  if (
    hostname === 'localhost' ||
    hostname.startsWith('[') ||
    isBlockedPrivateOrInternalHost(hostname)
  ) {
    return {
      ok: false,
      reason:
        'Chặn SSRF: Không cho phép trỏ tunnel vào địa chỉ IP nội bộ, loopback hoặc cloud metadata.',
    };
  }

  const matchedSuffix = ALLOWED_HTTPS_TUNNEL_SUFFIXES.find((suffix) =>
    hostname.endsWith(suffix),
  );
  if (!matchedSuffix) {
    return {
      ok: false,
      reason:
        'Chặn SSRF: Chỉ chấp nhận domain tunnel thuộc *.trycloudflare.com, *.modal.run, *.ngrok-free.app, *.ngrok.app hoặc local dev http://127.0.0.1:4029.',
    };
  }

  const prefix = hostname.slice(0, hostname.length - matchedSuffix.length);
  const labels = prefix.split('.');
  if (
    !prefix ||
    labels.length === 0 ||
    labels.some((label) => !SUBDOMAIN_LABEL_RE.test(label))
  ) {
    return {
      ok: false,
      reason: 'Subdomain của tunnel không hợp lệ.',
    };
  }

  return {
    ok: true,
    normalizedUrl: `https://${hostname}`,
  };
}

export function maskLiveVideoTunnelSecret(secret: string | undefined): {
  secretConfigured: boolean;
  secretMasked: string | null;
} {
  const trimmed = (secret ?? '').trim();
  if (!trimmed) {
    return { secretConfigured: false, secretMasked: null };
  }
  if (trimmed.length <= 4) {
    return { secretConfigured: true, secretMasked: '••••' };
  }
  return {
    secretConfigured: true,
    secretMasked: `••••${trimmed.slice(-4)}`,
  };
}

function scrubSecretFromMessage(raw: string, secret: string | undefined): string {
  const trimmedSecret = (secret ?? '').trim();
  if (!trimmedSecret || trimmedSecret.length < 4) {
    return raw;
  }
  return raw.split(trimmedSecret).join('[REDACTED]');
}

function formatEnvFileValue(rawValue: string): string {
  const sanitized = rawValue.replace(/[\r\n]+/g, '').trim();
  if (!sanitized) {
    return '';
  }
  if (/[\s#"']/.test(sanitized)) {
    const escaped = sanitized.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return sanitized;
}

export async function upsertLiveVideoTunnelEnvFile(
  envFilePath: string,
  values: {
    liveVideoProvider: AdminLiveVideoTunnelProvider;
    remoteStreamVtonUrl: string;
    remoteStreamVtonSecret: string;
  },
): Promise<void> {
  const updates: Readonly<Record<string, string>> = {
    TRYON_LIVE_VIDEO_PROVIDER: values.liveVideoProvider,
    REMOTE_STREAM_VTON_URL: values.remoteStreamVtonUrl,
    REMOTE_STREAM_VTON_SECRET: values.remoteStreamVtonSecret,
  };

  await fs.mkdir(path.dirname(envFilePath), { recursive: true });

  let existingContent = '';
  try {
    existingContent = await fs.readFile(envFilePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  const seenKeys = new Set<string>();

  const nextLines = lines.map((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    const key = match?.[1];
    if (!key || !(key in updates)) {
      return line;
    }
    seenKeys.add(key);
    return `${key}=${formatEnvFileValue(updates[key] ?? '')}`;
  });

  // Remove trailing empty line momentarily so appended keys sit cleanly at EOF
  const hadTrailingNewline =
    nextLines.length > 0 && nextLines[nextLines.length - 1] === '';
  if (hadTrailingNewline) {
    nextLines.pop();
  }

  for (const [key, val] of Object.entries(updates)) {
    if (!seenKeys.has(key)) {
      nextLines.push(`${key}=${formatEnvFileValue(val)}`);
    }
  }

  const finalContent = `${nextLines.join(eol)}${eol}`;
  await fs.writeFile(envFilePath, finalContent, 'utf8');
}

function resolveDefaultWorkspaceEnvPath(): string {
  let current = __dirname;
  for (let i = 0; i < 6; i += 1) {
    const parent = path.dirname(current);
    if (path.basename(current) === 'apps') {
      return path.join(parent, '.env');
    }
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return path.resolve(__dirname, '../../../../.env');
}

function asOptionalBool(val: unknown): boolean | undefined {
  return typeof val === 'boolean' ? val : undefined;
}

function asOptionalNonNegativeNumber(val: unknown): number | undefined {
  const num = typeof val === 'number' ? val : Number.NaN;
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function asOptionalNonNegativeInt(val: unknown): number | undefined {
  const num = typeof val === 'number' ? val : Number.NaN;
  return Number.isInteger(num) && num >= 0 ? num : undefined;
}

@Controller(['bff/v1/admin/ai-ops', 'api/v1/admin/ai-ops'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminLiveVideoTunnelController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Optional() @Inject(AuditLoggerService) private readonly audit?: AuditLoggerService,
    @Optional()
    @Inject(LIVE_VIDEO_TUNNEL_ENV_FILE_PATH_TOKEN)
    private readonly envFilePathOverride?: string,
  ) {}

  @Get('live-video-tunnel')
  @Header('Cache-Control', 'no-store')
  @RequireAnyPermission(
    Permission.CATALOG_AI_APPROVE,
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async getLiveVideoTunnelStatus(
    @Req() req: Request,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<Record<string, unknown>> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    this.assertAiOpsOperatorAccess(user, correlationId);

    const currentProvider =
      normalizeAdminLiveVideoProvider(process.env.TRYON_LIVE_VIDEO_PROVIDER, false) ??
      'auto';
    const currentUrl = (process.env.REMOTE_STREAM_VTON_URL ?? '').trim();
    const currentSecret = (process.env.REMOTE_STREAM_VTON_SECRET ?? '').trim();

    const status = await this.buildTunnelStatus({
      liveVideoProvider: currentProvider,
      remoteStreamVtonUrl: currentUrl,
      remoteStreamVtonSecret: currentSecret,
    });

    return {
      ...status,
      success: true,
      data: status,
      error: null,
      meta: {
        correlationId,
        timestamp: status.checkedAt,
        service: this.config.serviceName,
      },
    };
  }

  @Put('live-video-tunnel')
  @Header('Cache-Control', 'no-store')
  @RequireAnyPermission(
    Permission.CATALOG_AI_APPROVE,
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async updateLiveVideoTunnel(
    @Body() body: unknown,
    @Req() req: Request,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<Record<string, unknown>> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    this.assertAiOpsOperatorAccess(user, correlationId);

    const parsedBody = AdminLiveVideoTunnelUpdateRequestSchema.safeParse(body ?? {});
    if (!parsedBody.success) {
      throw new HttpException(
        {
          ...createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Dữ liệu cấu hình Live Video Tunnel không hợp lệ.',
            { issues: parsedBody.error.issues },
            { correlationId, service: this.config.serviceName },
          ),
          ok: false,
          code: ErrorCode.VALIDATION_ERROR,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    let parsedEnvBlock: ParsedLiveVideoEnvBlock = {};
    if (parsedBody.data.rawEnvBlock !== undefined) {
      const blockOutcome = parseRawLiveVideoEnvBlock(parsedBody.data.rawEnvBlock);
      if (!blockOutcome.ok) {
        throw new HttpException(
          {
            ...createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              blockOutcome.reason,
              { field: 'rawEnvBlock' },
              { correlationId, service: this.config.serviceName },
            ),
            ok: false,
            code: ErrorCode.VALIDATION_ERROR,
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      parsedEnvBlock = blockOutcome.data;
    }

    const rawCandidateUrl =
      parsedBody.data.remoteStreamVtonUrl !== undefined
        ? parsedBody.data.remoteStreamVtonUrl.trim()
        : parsedEnvBlock.remoteStreamVtonUrl !== undefined
          ? parsedEnvBlock.remoteStreamVtonUrl.trim()
          : (process.env.REMOTE_STREAM_VTON_URL ?? '').trim();

    let validatedUrl = '';
    if (rawCandidateUrl.length > 0) {
      const urlCheck = validateLiveVideoTunnelUrl(rawCandidateUrl, {
        nodeEnv: this.config.nodeEnv,
      });
      if (!urlCheck.ok) {
        const baseError = createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          urlCheck.reason,
          { code: 'SSRF_BLOCKED_TUNNEL_HOST' },
          { correlationId, service: this.config.serviceName },
        );
        throw new HttpException(
          {
            ...baseError,
            ok: false,
            code: 'SSRF_BLOCKED_TUNNEL_HOST',
            errorCode: 'SSRF_BLOCKED_TUNNEL_HOST',
            error: {
              ...baseError.error,
              code: 'SSRF_BLOCKED_TUNNEL_HOST',
            },
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      validatedUrl = urlCheck.normalizedUrl;
    }

    const nextSecret =
      parsedBody.data.remoteStreamVtonSecret !== undefined
        ? parsedBody.data.remoteStreamVtonSecret.trim()
        : parsedEnvBlock.remoteStreamVtonSecret !== undefined
          ? parsedEnvBlock.remoteStreamVtonSecret.trim()
          : (process.env.REMOTE_STREAM_VTON_SECRET ?? '').trim();

    const explicitProvider =
      parsedBody.data.liveVideoProvider ?? parsedEnvBlock.liveVideoProvider;
    const urlProvidedInRequest =
      parsedBody.data.remoteStreamVtonUrl !== undefined ||
      parsedEnvBlock.remoteStreamVtonUrl !== undefined;
    const nextProvider: AdminLiveVideoTunnelProvider =
      explicitProvider ??
      (urlProvidedInRequest && validatedUrl.length > 0
        ? 'remote_gpu'
        : normalizeAdminLiveVideoProvider(
            process.env.TRYON_LIVE_VIDEO_PROVIDER,
            false,
          ) ?? 'auto');

    // 1. Hot-update BFF process memory immediately (0 restart required)
    process.env.REMOTE_STREAM_VTON_URL = validatedUrl;
    process.env.REMOTE_STREAM_VTON_SECRET = nextSecret;
    process.env.TRYON_LIVE_VIDEO_PROVIDER = nextProvider;

    // 2. Push runtime config to ai-tryon (:4009) best-effort non-fatal
    await this.pushRuntimeTunnelConfigToAiTryon({
      liveVideoProvider: nextProvider,
      remoteStreamVtonUrl: validatedUrl,
      remoteStreamVtonSecret: nextSecret,
      correlationId,
    });

    // 3. Persist safely to target .env file if requested
    let persistedToEnv = false;
    if (parsedBody.data.persistToEnv === true) {
      const targetEnvPath = this.resolveTargetEnvFilePath();
      await upsertLiveVideoTunnelEnvFile(targetEnvPath, {
        liveVideoProvider: nextProvider,
        remoteStreamVtonUrl: validatedUrl,
        remoteStreamVtonSecret: nextSecret,
      });
      persistedToEnv = true;
    }

    // 4. Probe <remoteStreamVtonUrl>/health (5_000 ms timeout) and build validated response
    const status = await this.buildTunnelStatus({
      liveVideoProvider: nextProvider,
      remoteStreamVtonUrl: validatedUrl,
      remoteStreamVtonSecret: nextSecret,
      persistedToEnv,
    });

    // Best-effort audit record with strictly masked secret
    if (this.audit) {
      void this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'AI_OPS_LIVE_VIDEO_TUNNEL_UPDATED',
        resourceType: 'AI_LIVE_VIDEO_TUNNEL',
        resourceId: 'live-video-tunnel',
        afterJsonb: {
          liveVideoProvider: status.liveVideoProvider,
          remoteStreamVtonUrl: status.remoteStreamVtonUrl,
          secretConfigured: status.secretConfigured,
          secretMasked: status.secretMasked,
          healthy: status.healthy,
          persistedToEnv,
        },
        correlationId,
      });
    }

    return {
      ...status,
      success: true,
      data: status,
      error: null,
      meta: {
        correlationId,
        timestamp: status.checkedAt,
        service: this.config.serviceName,
      },
    };
  }

  private assertAiOpsOperatorAccess(
    user: JwtAccessPayload | undefined,
    correlationId: string,
  ): void {
    if (!user) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          'Yêu cầu đăng nhập Admin Portal để cấu hình AI Live Video Tunnel.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.UNAUTHORIZED,
      );
    }

    const hasAllowedRole = user.roles.some((role) => ALLOWED_AI_OPS_ROLES.has(role));
    if (!hasAllowedRole) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN và CATALOG_AI_OPERATOR mới được phép quản trị kết nối Kaggle Live Video Tunnel.',
          {
            roles: user.roles,
            allowedRoles: [Role.SUPER_ADMIN, Role.CATALOG_AI_OPERATOR],
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    if (user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          'SUPER_ADMIN bắt buộc xác thực 2FA (mfaVerified) trước khi thay đổi cấu hình AI Ops.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private resolveTargetEnvFilePath(): string {
    if (this.envFilePathOverride && this.envFilePathOverride.trim().length > 0) {
      return this.envFilePathOverride.trim();
    }
    if (this.config.nodeEnv === 'test') {
      throw new Error(
        'Refusing to mutate workspace root .env during tests without LIVE_VIDEO_TUNNEL_ENV_FILE_PATH_TOKEN override.',
      );
    }
    return resolveDefaultWorkspaceEnvPath();
  }

  private async pushRuntimeTunnelConfigToAiTryon(params: {
    liveVideoProvider: AdminLiveVideoTunnelProvider;
    remoteStreamVtonUrl: string;
    remoteStreamVtonSecret: string;
    correlationId: string;
  }): Promise<void> {
    const baseUrl = this.config.aiTryonServiceUrl.replace(/\/+$/, '');
    try {
      await fetch(`${baseUrl}/v1/internal/runtime-config/live-video-tunnel`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Internal-Service-Secret': this.config.internalServiceSecret,
          'x-internal-secret': this.config.internalServiceSecret,
          'X-Correlation-Id': params.correlationId,
        },
        body: JSON.stringify({
          liveVideoProvider: params.liveVideoProvider,
          remoteStreamVtonUrl: params.remoteStreamVtonUrl,
          remoteStreamVtonSecret: params.remoteStreamVtonSecret,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(INTERNAL_HOT_RELOAD_TIMEOUT_MS),
      });
    } catch {
      // Best-effort non-fatal if ai-tryon (:4009) is offline
    }
  }

  private async probeTunnelHealth(
    validatedTunnelUrl: string,
    secretForScrubbing?: string,
  ): Promise<TunnelHealthProbeResult> {
    const startedAt = Date.now();
    try {
      const resp = await fetch(`${validatedTunnelUrl}/health`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'ngrok-skip-browser-warning': 'true',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(LIVE_VIDEO_TUNNEL_HEALTH_TIMEOUT_MS),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const rawText = await resp.text();
      let parsed: Record<string, unknown> = {};
      if (rawText.trim().length > 0) {
        try {
          const candidate = JSON.parse(rawText) as unknown;
          if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
            const root = candidate as Record<string, unknown>;
            parsed =
              root.data && typeof root.data === 'object' && !Array.isArray(root.data)
                ? (root.data as Record<string, unknown>)
                : root;
          }
        } catch {
          parsed = {};
        }
      }

      if (!resp.ok) {
        return {
          healthy: false,
          latencyMs,
          errorReason: `Tunnel trả về HTTP ${resp.status} khi kiểm tra /health.`,
        };
      }

      const explicitOk =
        typeof parsed.ok === 'boolean'
          ? parsed.ok
          : typeof parsed.healthy === 'boolean'
            ? parsed.healthy
            : typeof parsed.status === 'string'
              ? ['ok', 'up', 'healthy', 'ready'].includes(
                  parsed.status.trim().toLowerCase(),
                )
              : true;

      const gpuNameRaw =
        parsed.gpuName ?? parsed.gpu_name ?? parsed.deviceName ?? parsed.device_name;
      const gpuName =
        typeof gpuNameRaw === 'string' && gpuNameRaw.trim().length > 0
          ? scrubSecretFromMessage(gpuNameRaw.trim(), secretForScrubbing)
          : null;

      const gpuCount = asOptionalNonNegativeInt(
        parsed.gpuCount ?? parsed.gpu_count ?? parsed.numGpus ?? parsed.num_gpus,
      );

      const vramDirectGb = asOptionalNonNegativeNumber(
        parsed.vramTotalGb ?? parsed.vram_total_gb,
      );
      const vramMb = asOptionalNonNegativeNumber(
        parsed.vramTotalMb ?? parsed.vram_total_mb,
      );
      const vramTotalGb =
        vramDirectGb ??
        (vramMb !== undefined ? Math.round((vramMb / 1024) * 100) / 100 : undefined);

      const dualGpuActive = asOptionalBool(
        parsed.dualGpuActive ?? parsed.dual_gpu_active,
      );
      const occlusionMaskReady = asOptionalBool(
        parsed.occlusionMaskReady ?? parsed.occlusion_mask_ready,
      );
      const lcmLoraLoaded = asOptionalBool(
        parsed.lcmLoraLoaded ??
          parsed.lcm_lora_loaded ??
          parsed.loraLoaded ??
          parsed.lora_loaded,
      );
      const frameTunnelReady = asOptionalBool(
        parsed.frameTunnelReady ?? parsed.frame_tunnel_ready ?? parsed.ready,
      );

      return {
        healthy: explicitOk,
        latencyMs,
        gpuName,
        ...(gpuCount !== undefined ? { gpuCount } : {}),
        ...(vramTotalGb !== undefined ? { vramTotalGb } : {}),
        ...(dualGpuActive !== undefined ? { dualGpuActive } : {}),
        ...(occlusionMaskReady !== undefined ? { occlusionMaskReady } : {}),
        ...(lcmLoraLoaded !== undefined ? { lcmLoraLoaded } : {}),
        ...(frameTunnelReady !== undefined ? { frameTunnelReady } : {}),
        ...(explicitOk
          ? {}
          : { errorReason: 'Worker GPU phản hồi nhưng chưa sẵn sàng xử lý khung hình.' }),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const rawErr =
        error instanceof Error ? error.message : 'Không thể kết nối tới tunnel /health';
      return {
        healthy: false,
        latencyMs,
        errorReason: `Không thể kết nối tới ${validatedTunnelUrl}/health (${scrubSecretFromMessage(rawErr, secretForScrubbing).slice(0, 120)}).`,
      };
    }
  }

  private async buildTunnelStatus(params: {
    liveVideoProvider: AdminLiveVideoTunnelProvider;
    remoteStreamVtonUrl: string;
    remoteStreamVtonSecret: string;
    persistedToEnv?: boolean;
  }): Promise<AdminLiveVideoTunnelStatus> {
    const checkedAt = new Date().toISOString();
    const { secretConfigured, secretMasked } = maskLiveVideoTunnelSecret(
      params.remoteStreamVtonSecret,
    );

    const rawUrl = params.remoteStreamVtonUrl.trim();
    if (!rawUrl) {
      const unconfiguredStatus: AdminLiveVideoTunnelStatus = {
        ok: true,
        configured: false,
        liveVideoProvider: params.liveVideoProvider,
        remoteStreamVtonUrl: null,
        secretConfigured,
        secretMasked,
        healthy: false,
        gpuName: null,
        latencyMs: null,
        checkedAt,
        ...(params.persistedToEnv !== undefined
          ? { persistedToEnv: params.persistedToEnv }
          : {}),
        message:
          params.liveVideoProvider === 'disabled'
            ? 'Đã tắt chế độ Gương Video Động. Hệ thống đang dùng Ảnh HD Offline RTX 3050 Ti 0đ.'
            : 'Chưa cấu hình REMOTE_STREAM_VTON_URL. Dán khối biến môi trường từ Kaggle Dual-T4 Notebook để kết nối tức thì.',
      };
      return AdminLiveVideoTunnelStatusSchema.parse(unconfiguredStatus);
    }

    const urlValidation = validateLiveVideoTunnelUrl(rawUrl, {
      nodeEnv: this.config.nodeEnv,
    });
    if (!urlValidation.ok) {
      const invalidStoredStatus: AdminLiveVideoTunnelStatus = {
        ok: true,
        configured: false,
        liveVideoProvider: params.liveVideoProvider,
        remoteStreamVtonUrl: null,
        secretConfigured,
        secretMasked,
        healthy: false,
        gpuName: null,
        latencyMs: null,
        checkedAt,
        ...(params.persistedToEnv !== undefined
          ? { persistedToEnv: params.persistedToEnv }
          : {}),
        message: scrubSecretFromMessage(
          urlValidation.reason,
          params.remoteStreamVtonSecret,
        ),
      };
      return AdminLiveVideoTunnelStatusSchema.parse(invalidStoredStatus);
    }

    const probe = await this.probeTunnelHealth(
      urlValidation.normalizedUrl,
      params.remoteStreamVtonSecret,
    );

    const message = probe.healthy
      ? `Đã kết nối Live Video Tunnel thành công${probe.gpuName ? ` (${probe.gpuName}${probe.gpuCount && probe.gpuCount > 1 ? ` ×${probe.gpuCount}` : ''})` : ''} — độ trễ ${probe.latencyMs ?? 0}ms.`
      : (probe.errorReason ??
        'Tunnel đã lưu nhưng hiện không phản hồi /health. Storefront sẽ tự động dùng Ảnh HD Offline RTX 3050 Ti 0đ.');

    const candidateStatus: AdminLiveVideoTunnelStatus = {
      ok: true,
      configured: true,
      liveVideoProvider: params.liveVideoProvider,
      remoteStreamVtonUrl: urlValidation.normalizedUrl,
      secretConfigured,
      secretMasked,
      healthy: probe.healthy,
      gpuName: probe.gpuName ?? null,
      ...(probe.gpuCount !== undefined ? { gpuCount: probe.gpuCount } : {}),
      ...(probe.vramTotalGb !== undefined ? { vramTotalGb: probe.vramTotalGb } : {}),
      ...(probe.dualGpuActive !== undefined
        ? { dualGpuActive: probe.dualGpuActive }
        : {}),
      ...(probe.occlusionMaskReady !== undefined
        ? { occlusionMaskReady: probe.occlusionMaskReady }
        : {}),
      ...(probe.lcmLoraLoaded !== undefined
        ? { lcmLoraLoaded: probe.lcmLoraLoaded }
        : {}),
      ...(probe.frameTunnelReady !== undefined
        ? { frameTunnelReady: probe.frameTunnelReady }
        : {}),
      latencyMs: probe.latencyMs,
      checkedAt,
      ...(params.persistedToEnv !== undefined
        ? { persistedToEnv: params.persistedToEnv }
        : {}),
      message: scrubSecretFromMessage(message, params.remoteStreamVtonSecret),
    };

    return AdminLiveVideoTunnelStatusSchema.parse(candidateStatus);
  }
}
