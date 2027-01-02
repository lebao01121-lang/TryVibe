import * as crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  AuditActorType,
  type AuditActorType as AuditActorTypeValue,
  type AuditChainVerifyResultDto,
  type AuditLogDto,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { DatabaseService } from '../infra/database.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AUDIT_GENESIS_HASH = '0'.repeat(64);
export const AUDIT_HASH_VERSION = 1;
export const AUDIT_VERIFY_DEFAULT_LIMIT = 5_000;
export const AUDIT_VERIFY_MAX_LIMIT = 10_000;

export interface AuditEntryHashInput {
  hashVersion?: number;
  chainSeq: number | string;
  prevHash: string;
  id: string;
  actorType: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  beforeJsonb: Record<string, unknown> | null;
  afterJsonb: Record<string, unknown> | null;
  metadataJsonb: Record<string, unknown> | null;
  correlationId: string | null;
  ipAddress: string | null;
  createdAtIso: string;
}

function unwrapToJson(value: unknown, depth = 0): unknown {
  if (
    depth < 8 &&
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    const converted = (value as { toJSON: () => unknown }).toJSON();
    if (converted !== value) {
      return unwrapToJson(converted, depth + 1);
    }
  }
  return value;
}

export function canonicalStableJson(rawValue: unknown): string {
  const value = unwrapToJson(rawValue);
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => {
        const resolved = unwrapToJson(item);
        return resolved === undefined ||
          typeof resolved === 'function' ||
          typeof resolved === 'symbol'
          ? 'null'
          : canonicalStableJson(resolved);
      })
      .join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const pairs: string[] = [];
    for (const k of keys) {
      const resolved = unwrapToJson(rec[k]);
      if (
        resolved !== undefined &&
        typeof resolved !== 'function' &&
        typeof resolved !== 'symbol'
      ) {
        pairs.push(`${JSON.stringify(k)}:${canonicalStableJson(resolved)}`);
      }
    }
    return `{${pairs.join(',')}}`;
  }
  return 'null';
}

export function computeAuditEntryHash(input: AuditEntryHashInput): string {
  const version = input.hashVersion ?? AUDIT_HASH_VERSION;
  const canonicalBefore =
    input.beforeJsonb === null ? 'null' : canonicalStableJson(input.beforeJsonb);
  const canonicalAfter =
    input.afterJsonb === null ? 'null' : canonicalStableJson(input.afterJsonb);
  const canonicalMetadata = canonicalStableJson(input.metadataJsonb ?? {});
  const payload = [
    `v${version}`,
    String(input.chainSeq),
    input.prevHash,
    input.id,
    input.actorType,
    input.actorId ?? '',
    input.actorEmail ?? '',
    input.action,
    input.resourceType,
    input.resourceId ?? '',
    canonicalBefore,
    canonicalAfter,
    canonicalMetadata,
    input.correlationId ?? '',
    input.ipAddress ?? '',
    input.createdAtIso,
  ].join('|');
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export interface AuditLogViewDto extends AuditLogDto {
  beforeJsonb: Record<string, unknown> | null;
  afterJsonb: Record<string, unknown> | null;
  targetType: string;
  targetId: string | null;
  metadataJson: Record<string, unknown>;
}

export interface RecordAuditLogParams {
  actorId?: string | null;
  actorEmail?: string | null;
  actorType: AuditActorTypeValue;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  beforeJsonb?: Record<string, unknown> | null;
  afterJsonb?: Record<string, unknown> | null;
  metadata?: Record<string, unknown>;
  correlationId?: string | null;
  ipAddress?: string | null;
}

export interface ListAuditLogsQuery {
  action?: string;
  actor?: string;
  actorType?: string;
  resourceType?: string;
  correlationId?: string;
  search?: string;
  q?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
  offset?: number;
}

export interface PaginatedAuditLogsView {
  items: AuditLogViewDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

interface AuditLogRow {
  id: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_type: AuditActorTypeValue;
  action: string;
  resource_type: string;
  resource_id: string | null;
  before_jsonb: Record<string, unknown> | null;
  after_jsonb: Record<string, unknown> | null;
  metadata_jsonb: Record<string, unknown> | null;
  correlation_id: string | null;
  ip_address: string | null;
  chain_seq: string | number | null;
  prev_hash: string | null;
  entry_hash: string | null;
  hash_version: number | string | null;
  created_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function mapAuditRow(row: AuditLogRow): AuditLogViewDto {
  const beforeJsonb = parseJsonObject(row.before_jsonb);
  const afterJsonb = parseJsonObject(row.after_jsonb);
  const baseMetadata = parseJsonObject(row.metadata_jsonb) ?? {};

  const metadata: Record<string, unknown> = {
    ...baseMetadata,
    ...(beforeJsonb !== null ? { beforeJsonb } : {}),
    ...(afterJsonb !== null ? { afterJsonb } : {}),
  };

  const chainSeq =
    row.chain_seq !== null && row.chain_seq !== undefined ? Number(row.chain_seq) : null;
  const hashVersion =
    row.hash_version !== null && row.hash_version !== undefined ? Number(row.hash_version) : null;

  return {
    id: row.id,
    actorId: row.actor_id,
    actorEmail: row.actor_email ?? null,
    actorType: row.actor_type,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    targetType: row.resource_type,
    targetId: row.resource_id,
    beforeJsonb,
    afterJsonb,
    correlationId: row.correlation_id,
    ipAddress: row.ip_address ?? null,
    metadata,
    metadataJson: metadata,
    chainSeq,
    prevHash: row.prev_hash ?? null,
    entryHash: row.entry_hash ?? null,
    hashVersion,
    createdAt: toIsoString(row.created_at),
  };
}

@Injectable()
export class AuditService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Append a hash-chained audit record.
   * When an external `executor` is passed, it MUST be an active transaction (`tx`) so the
   * `SELECT ... FOR UPDATE` lock on `audit_log_chain_head` spans the insert and head update.
   * If a pool/client executor exposing `.transaction(...)` is mistakenly passed, this guard
   * transparently wraps it in a transaction so hash chain monotonicity is never violated.
   */
  async record(
    params: RecordAuditLogParams,
    executor?: AtelierDbExecutor,
  ): Promise<AuditLogViewDto> {
    if (executor) {
      const maybeTransactional = executor as AtelierDbExecutor & {
        transaction?: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => Promise<T>;
      };
      if (typeof maybeTransactional.transaction === 'function') {
        return maybeTransactional.transaction((tx) => this.recordInExecutor(params, tx));
      }
      return this.recordInExecutor(params, executor);
    }
    return this.db.transaction((tx) => this.recordInExecutor(params, tx));
  }

  private async recordInExecutor(
    params: RecordAuditLogParams,
    runner: AtelierDbExecutor,
  ): Promise<AuditLogViewDto> {
    const id = crypto.randomUUID();
    const rawActorId = params.actorId?.trim() || null;
    const validActorUuid = rawActorId && UUID_REGEX.test(rawActorId) ? rawActorId : null;
    const actorEmail = params.actorEmail ?? null;
    const actorType = params.actorType ?? AuditActorType.SYSTEM;
    const resourceId = params.resourceId ?? null;
    const beforeObj =
      params.beforeJsonb !== undefined && params.beforeJsonb !== null ? params.beforeJsonb : null;
    const afterObj =
      params.afterJsonb !== undefined && params.afterJsonb !== null ? params.afterJsonb : null;
    const metadata: Record<string, unknown> = {
      ...(params.metadata ?? {}),
      ...(rawActorId && !validActorUuid ? { rawActorId } : {}),
    };
    const correlationId = params.correlationId ?? null;
    const ipAddress = params.ipAddress ?? null;
    const createdAtIso = new Date().toISOString();

    let headRes = await runner.query<{ last_seq: string | number; last_hash: string }>(
      `SELECT last_seq, last_hash FROM audit_log_chain_head WHERE id = 1 FOR UPDATE`,
    );
    if (headRes.rows.length === 0) {
      await runner.query(
        `INSERT INTO audit_log_chain_head (id, last_seq, last_hash)
         VALUES (1, 0, $1)
         ON CONFLICT (id) DO NOTHING`,
        [AUDIT_GENESIS_HASH],
      );
      headRes = await runner.query<{ last_seq: string | number; last_hash: string }>(
        `SELECT last_seq, last_hash FROM audit_log_chain_head WHERE id = 1 FOR UPDATE`,
      );
    }

    const headRow = headRes.rows[0];
    const prevHash = headRow?.last_hash ?? AUDIT_GENESIS_HASH;
    const nextSeq = Number(headRow?.last_seq ?? 0) + 1;

    const entryHash = computeAuditEntryHash({
      hashVersion: AUDIT_HASH_VERSION,
      chainSeq: nextSeq,
      prevHash,
      id,
      actorType,
      actorId: validActorUuid,
      actorEmail,
      action: params.action,
      resourceType: params.resourceType,
      resourceId,
      beforeJsonb: beforeObj,
      afterJsonb: afterObj,
      metadataJsonb: metadata,
      correlationId,
      ipAddress,
      createdAtIso,
    });

    const res = await runner.query<AuditLogRow>(
      `INSERT INTO audit_logs (
        id, actor_id, actor_email, actor_type, action, resource_type, resource_id,
        before_jsonb, after_jsonb, metadata_jsonb, correlation_id, ip_address,
        chain_seq, prev_hash, entry_hash, hash_version, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8::jsonb, $9::jsonb, $10::jsonb, $11, $12,
        $13, $14, $15, $16, $17::timestamptz
      )
      RETURNING *`,
      [
        id,
        validActorUuid,
        actorEmail,
        actorType,
        params.action,
        params.resourceType,
        resourceId,
        beforeObj !== null ? JSON.stringify(beforeObj) : null,
        afterObj !== null ? JSON.stringify(afterObj) : null,
        JSON.stringify(metadata),
        correlationId,
        ipAddress,
        nextSeq,
        prevHash,
        entryHash,
        AUDIT_HASH_VERSION,
        createdAtIso,
      ],
    );

    await runner.query(
      `UPDATE audit_log_chain_head SET last_seq = $1, last_hash = $2 WHERE id = 1`,
      [nextSeq, entryHash],
    );

    return mapAuditRow(res.rows[0]);
  }

  async verifyChainIntegrity(
    options: { limit?: number } = {},
  ): Promise<AuditChainVerifyResultDto> {
    const verifiedAt = new Date().toISOString();
    const effectiveLimit =
      options.limit !== undefined && Number.isFinite(Number(options.limit))
        ? Math.min(Math.max(Math.trunc(Number(options.limit)), 1), AUDIT_VERIFY_MAX_LIMIT)
        : AUDIT_VERIFY_DEFAULT_LIMIT;

    return this.db.transaction(async (tx) => {
      if (this.db.mode === 'postgres') {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      }

      const legacyRes = await tx.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE chain_seq IS NULL`,
      );
      const headRes = await tx.query<{ last_seq: string | number; last_hash: string }>(
        `SELECT last_seq, last_hash FROM audit_log_chain_head WHERE id = 1`,
      );
      const totalChainedRes = await tx.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE chain_seq IS NOT NULL`,
      );

      const legacyUnchainedCount = Number(legacyRes.rows[0]?.cnt ?? 0);
      const headSeq = Number(headRes.rows[0]?.last_seq ?? 0);
      const headHash = headRes.rows[0]?.last_hash ?? AUDIT_GENESIS_HASH;
      const totalChained = Number(totalChainedRes.rows[0]?.cnt ?? 0);

      if (totalChained === 0) {
        if (headSeq !== 0 || headHash !== AUDIT_GENESIS_HASH) {
          return {
            valid: false,
            checkedCount: 0,
            legacyUnchainedCount,
            headSeq,
            headHash,
            firstBrokenSeq: headSeq,
            firstBrokenId: null,
            brokenReason: 'Chain head does not match empty chained audit_logs table',
            verifiedAt,
          };
        }
        return {
          valid: true,
          checkedCount: 0,
          legacyUnchainedCount,
          headSeq,
          headHash,
          firstBrokenSeq: null,
          firstBrokenId: null,
          brokenReason: null,
          verifiedAt,
        };
      }

      let rows: AuditLogRow[];
      let expectedSeq = 1;
      let expectedPrevHash = AUDIT_GENESIS_HASH;

      if (effectiveLimit < totalChained) {
        const subRes = await tx.query<AuditLogRow>(
          `SELECT * FROM (
             SELECT * FROM audit_logs
             WHERE chain_seq IS NOT NULL
             ORDER BY chain_seq DESC
             LIMIT $1
           ) sub
           ORDER BY chain_seq ASC`,
          [effectiveLimit],
        );
        rows = subRes.rows;

        if (rows.length > 0) {
          const firstSeq = Number(rows[0].chain_seq);
          const anchorRes = await tx.query<{
            chain_seq: string | number;
            entry_hash: string | null;
          }>(
            `SELECT chain_seq, entry_hash
             FROM audit_logs
             WHERE chain_seq IS NOT NULL AND chain_seq < $1
             ORDER BY chain_seq DESC
             LIMIT 1`,
            [firstSeq],
          );
          if (anchorRes.rows.length > 0) {
            expectedSeq = Number(anchorRes.rows[0].chain_seq) + 1;
            expectedPrevHash = anchorRes.rows[0].entry_hash ?? '';
          }
        }
      } else {
        const allRes = await tx.query<AuditLogRow>(
          `SELECT * FROM audit_logs
           WHERE chain_seq IS NOT NULL
           ORDER BY chain_seq ASC`,
        );
        rows = allRes.rows;
      }

      if (rows.length === 0) {
        return {
          valid: false,
          checkedCount: 0,
          legacyUnchainedCount,
          headSeq,
          headHash,
          firstBrokenSeq: headSeq,
          firstBrokenId: null,
          brokenReason: 'Unable to load chained audit_logs rows within verification snapshot',
          verifiedAt,
        };
      }

      let checkedCount = 0;
      for (const row of rows) {
        checkedCount += 1;
        const rowSeq = Number(row.chain_seq);

        if (rowSeq !== expectedSeq) {
          return {
            valid: false,
            checkedCount,
            legacyUnchainedCount,
            headSeq,
            headHash,
            firstBrokenSeq: rowSeq,
            firstBrokenId: row.id,
            brokenReason: `Chain sequence gap detected: expected chain_seq ${expectedSeq}, found ${rowSeq}`,
            verifiedAt,
          };
        }

        if (!row.prev_hash || row.prev_hash !== expectedPrevHash) {
          return {
            valid: false,
            checkedCount,
            legacyUnchainedCount,
            headSeq,
            headHash,
            firstBrokenSeq: rowSeq,
            firstBrokenId: row.id,
            brokenReason: `Previous hash mismatch at chain_seq ${rowSeq}`,
            verifiedAt,
          };
        }

        const recomputed = computeAuditEntryHash({
          hashVersion:
            row.hash_version !== null && row.hash_version !== undefined
              ? Number(row.hash_version)
              : AUDIT_HASH_VERSION,
          chainSeq: rowSeq,
          prevHash: row.prev_hash,
          id: row.id,
          actorType: row.actor_type,
          actorId: row.actor_id,
          actorEmail: row.actor_email ?? null,
          action: row.action,
          resourceType: row.resource_type,
          resourceId: row.resource_id ?? null,
          beforeJsonb: parseJsonObject(row.before_jsonb),
          afterJsonb: parseJsonObject(row.after_jsonb),
          metadataJsonb: parseJsonObject(row.metadata_jsonb) ?? {},
          correlationId: row.correlation_id ?? null,
          ipAddress: row.ip_address ?? null,
          createdAtIso: toIsoString(row.created_at),
        });

        if (!row.entry_hash || row.entry_hash !== recomputed) {
          return {
            valid: false,
            checkedCount,
            legacyUnchainedCount,
            headSeq,
            headHash,
            firstBrokenSeq: rowSeq,
            firstBrokenId: row.id,
            brokenReason: `Entry SHA-256 hash mismatch (tampering detected) at chain_seq ${rowSeq}`,
            verifiedAt,
          };
        }

        expectedPrevHash = row.entry_hash;
        expectedSeq = rowSeq + 1;
      }

      const lastRow = rows[rows.length - 1];
      const lastRowSeq = Number(lastRow.chain_seq);
      if (lastRowSeq !== headSeq || lastRow.entry_hash !== headHash) {
        return {
          valid: false,
          checkedCount,
          legacyUnchainedCount,
          headSeq,
          headHash,
          firstBrokenSeq: headSeq,
          firstBrokenId: lastRow.id,
          brokenReason: `Chain head mismatch: head (${headSeq}) does not match latest audit_logs row (${lastRowSeq})`,
          verifiedAt,
        };
      }

      return {
        valid: true,
        checkedCount,
        legacyUnchainedCount,
        headSeq,
        headHash,
        firstBrokenSeq: null,
        firstBrokenId: null,
        brokenReason: null,
        verifiedAt,
      };
    });
  }

  async list(query: ListAuditLogsQuery = {}): Promise<AuditLogViewDto[]> {
    const result = await this.listPaginated(query);
    return result.items;
  }

  async listPaginated(query: ListAuditLogsQuery = {}): Promise<PaginatedAuditLogsView> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.action && query.action.trim()) {
      params.push(`%${query.action.trim()}%`);
      conditions.push(`action ILIKE $${params.length}`);
    }

    if (query.actor && query.actor.trim()) {
      params.push(`%${query.actor.trim()}%`);
      const p = `$${params.length}`;
      conditions.push(`(COALESCE(actor_email, '') ILIKE ${p} OR COALESCE(actor_id::text, '') ILIKE ${p})`);
    }

    if (query.actorType && query.actorType.trim()) {
      params.push(query.actorType.trim());
      conditions.push(`UPPER(actor_type) = UPPER($${params.length})`);
    }

    if (query.resourceType && query.resourceType.trim()) {
      params.push(`%${query.resourceType.trim()}%`);
      conditions.push(`resource_type ILIKE $${params.length}`);
    }

    if (query.correlationId && query.correlationId.trim()) {
      params.push(query.correlationId.trim());
      conditions.push(`correlation_id = $${params.length}`);
    }

    const searchText = (query.search ?? query.q ?? '').trim();
    if (searchText) {
      params.push(`%${searchText}%`);
      const p = `$${params.length}`;
      conditions.push(
        `(action ILIKE ${p} OR resource_type ILIKE ${p} OR COALESCE(resource_id, '') ILIKE ${p} OR COALESCE(actor_email, '') ILIKE ${p} OR COALESCE(actor_id::text, '') ILIKE ${p} OR COALESCE(correlation_id, '') ILIKE ${p})`,
      );
    }

    if (query.from && query.from.trim()) {
      const fromDate = new Date(query.from.trim());
      if (!Number.isNaN(fromDate.getTime())) {
        params.push(fromDate.toISOString());
        conditions.push(`created_at >= $${params.length}::timestamptz`);
      }
    }

    if (query.to && query.to.trim()) {
      const rawTo = query.to.trim();
      const normalizedTo = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? `${rawTo}T23:59:59.999Z`
        : rawTo;
      const toDate = new Date(normalizedTo);
      if (!Number.isNaN(toDate.getTime())) {
        params.push(toDate.toISOString());
        conditions.push(`created_at <= $${params.length}::timestamptz`);
      }
    }

    const limit = Math.min(Math.max(Number(query.limit ?? 25) || 25, 1), 200);
    const hasExplicitPage = query.page !== undefined && Number.isFinite(Number(query.page));
    const page = hasExplicitPage
      ? Math.max(1, Math.trunc(Number(query.page)))
      : Math.max(1, Math.floor((Number(query.offset ?? 0) || 0) / limit) + 1);
    const offset = hasExplicitPage
      ? (page - 1) * limit
      : Math.max(Number(query.offset ?? 0) || 0, 0);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await this.db.query<{ total: string | number }>(
      `SELECT COUNT(*)::int AS total FROM audit_logs ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const dataParams = [...params, limit, offset];
    const limitParam = `$${dataParams.length - 1}`;
    const offsetParam = `$${dataParams.length}`;

    const sql = `
      SELECT *
      FROM audit_logs
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT ${limitParam}
      OFFSET ${offsetParam}
    `;

    const res = await this.db.query<AuditLogRow>(sql, dataParams);
    const items = res.rows.map(mapAuditRow);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }
}
