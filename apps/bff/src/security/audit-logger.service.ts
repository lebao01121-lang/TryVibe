import { Inject, Injectable } from '@nestjs/common';
import { AuditActorType } from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { HttpProxyService } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';

export interface RecordAuditEntryInput {
  actorId: string;
  actorEmail?: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  beforeJsonb?: Record<string, unknown> | null;
  afterJsonb?: Record<string, unknown> | null;
  correlationId: string;
  ipAddress?: string;
  extraMetadata?: Record<string, unknown>;
  /** When true, throws an error if the audit_logs write fails (used for mandatory security gates like 2FA PII unmask). */
  throwOnError?: boolean;
}

@Injectable()
export class AuditLoggerService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  async record(entry: RecordAuditEntryInput): Promise<string | null> {
    const beforeJsonb = entry.beforeJsonb ?? null;
    const afterJsonb = entry.afterJsonb ?? null;

    const payload = {
      actorId: entry.actorId,
      actorEmail: entry.actorEmail ?? null,
      actorType: AuditActorType.USER,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      beforeJsonb,
      afterJsonb,
      correlationId: entry.correlationId,
      ipAddress: entry.ipAddress ?? null,
      metadata: {
        ...(entry.extraMetadata ?? {}),
        beforeJsonb,
        afterJsonb,
      },
    };

    try {
      const res = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.authCustomerUrl}/v1/internal/audit-logs`,
        body: payload,
        correlationId: entry.correlationId,
        timeoutMs: 3000,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });

      if (!res.ok) {
        this.logger.warn(
          {
            status: res.status,
            action: entry.action,
            resourceType: entry.resourceType,
            resourceId: entry.resourceId,
            correlationId: entry.correlationId,
          },
          'Audit log downstream write returned non-2xx',
        );
        if (entry.throwOnError) {
          throw new Error(`Audit log write failed with status ${res.status} for ${entry.action}`);
        }
        return null;
      }

      const bodyObj =
        res.body && typeof res.body === 'object' && !Array.isArray(res.body)
          ? (res.body as Record<string, unknown>)
          : null;
      const dataObj =
        bodyObj?.data && typeof bodyObj.data === 'object' && !Array.isArray(bodyObj.data)
          ? (bodyObj.data as Record<string, unknown>)
          : bodyObj;
      return typeof dataObj?.id === 'string' && dataObj.id.trim().length > 0
        ? dataObj.id.trim()
        : null;
    } catch (error) {
      this.logger.warn(
        {
          action: entry.action,
          correlationId: entry.correlationId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to forward audit log to auth-customer',
      );
      if (entry.throwOnError) {
        throw error;
      }
      return null;
    }
  }
}
