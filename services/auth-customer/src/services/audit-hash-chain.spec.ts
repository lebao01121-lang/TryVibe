import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditActorType, ErrorCode } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import {
  DEFAULT_INTERNAL_SERVICE_SECRET,
  loadAuthCustomerConfig,
  type AuthCustomerConfig,
} from '../config/env';
import { InternalAuthController } from '../controllers/internal-auth.controller';
import type { DatabaseService } from '../infra/database.service';
import { MailService } from '../infra/mail.service';
import type { CustomerService } from './customer.service';
import {
  AUDIT_GENESIS_HASH,
  AuditService,
  canonicalStableJson,
  computeAuditEntryHash,
} from './audit.service';

function wrapDb(client: AtelierDbClient): DatabaseService {
  return {
    mode: client.mode,
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as DatabaseService;
}

function createTempPglite(prefix: string): {
  tempRoot: string;
  init: () => Promise<AtelierDbClient>;
} {
  const tempRoot = path.resolve(
    __dirname,
    `../../../../.project-data/tmp/${prefix}-${crypto.randomUUID().slice(0, 8)}`,
  );
  return {
    tempRoot,
    init: async () => {
      fs.mkdirSync(tempRoot, { recursive: true });
      const client = await createIsolatedPgClient({
        databaseUrl: `postgresql://127.0.0.1:5432/${prefix}`,
        dbName: prefix,
        dataDirRoot: tempRoot,
        forcePglite: true,
      });
      const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
      // Run twice to guarantee full idempotency on PG16 & PGlite
      await client.exec(schemaSql);
      await client.exec(schemaSql);
      return client;
    },
  };
}

describe('AuditService SHA-256 Tamper-Evident Hash Chain & Guest Order OTP Email (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let auditService: AuditService;

  beforeAll(async () => {
    const setup = createTempPglite('pglite-audit-chain');
    tempRoot = setup.tempRoot;
    pgClient = await setup.init();
    auditService = new AuditService(wrapDb(pgClient));
  }, 60_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('produces deterministic canonicalStableJson regardless of key insertion order', () => {
    const a = { z: 1, a: { c: true, b: [3, { y: 'hi', x: null }] }, omitMe: undefined };
    const b = { a: { b: [3, { x: null, y: 'hi' }], c: true }, z: 1 };
    expect(canonicalStableJson(a)).toBe(canonicalStableJson(b));
    expect(canonicalStableJson(a)).toBe('{"a":{"b":[3,{"x":null,"y":"hi"}],"c":true},"z":1}');

    const hashA = computeAuditEntryHash({
      chainSeq: 1,
      prevHash: AUDIT_GENESIS_HASH,
      id: 'id-1',
      actorType: AuditActorType.USER,
      actorId: null,
      actorEmail: 'admin@tryvibe.vn',
      action: 'TEST',
      resourceType: 'chat_session',
      resourceId: 'sess-1',
      beforeJsonb: { b: 2, a: 1 },
      afterJsonb: { d: 4, c: 3 },
      metadataJsonb: { y: 'y', x: 'x' },
      correlationId: 'corr-1',
      ipAddress: '127.0.0.1',
      createdAtIso: '2026-12-17T09:00:00.123Z',
    });
    const hashB = computeAuditEntryHash({
      chainSeq: 1,
      prevHash: AUDIT_GENESIS_HASH,
      id: 'id-1',
      actorType: AuditActorType.USER,
      actorId: null,
      actorEmail: 'admin@tryvibe.vn',
      action: 'TEST',
      resourceType: 'chat_session',
      resourceId: 'sess-1',
      beforeJsonb: { a: 1, b: 2 },
      afterJsonb: { c: 3, d: 4 },
      metadataJsonb: { x: 'x', y: 'y' },
      correlationId: 'corr-1',
      ipAddress: '127.0.0.1',
      createdAtIso: '2026-12-17T09:00:00.123Z',
    });
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  it('records hash-chained audit logs, counts legacy unchained rows, and verifies full & windowed chain integrity', async () => {
    // Insert 2 legacy unchained rows (chain_seq IS NULL) directly to simulate pre-upgrade records
    await pgClient.query(
      `INSERT INTO audit_logs (
         id, actor_id, actor_email, actor_type, action, resource_type, resource_id,
         before_jsonb, after_jsonb, metadata_jsonb, correlation_id, ip_address, created_at
       ) VALUES
       ($1, NULL, 'legacy@tryvibe.vn', 'SYSTEM', 'LEGACY_BOOT_1', 'system', 'sys-1', NULL, '{"ok":true}'::jsonb, '{}'::jsonb, 'corr-leg-1', '127.0.0.1', NOW()),
       ($2, NULL, 'legacy@tryvibe.vn', 'SYSTEM', 'LEGACY_BOOT_2', 'system', 'sys-2', NULL, '{"ok":true}'::jsonb, '{}'::jsonb, 'corr-leg-2', '127.0.0.1', NOW())`,
      [crypto.randomUUID(), crypto.randomUUID()],
    );

    const row1 = await auditService.record({
      actorId: crypto.randomUUID(),
      actorEmail: 'superadmin@tryvibe.vn',
      actorType: AuditActorType.USER,
      action: 'CHATBOT_PII_UNMASKED',
      resourceType: 'chat_session',
      resourceId: 'sess-101',
      beforeJsonb: { zKey: 'before', aKey: 1 },
      afterJsonb: { reason: 'Kiểm tra khiếu nại chuyển khoản', mfaVerified: true },
      metadata: { nested: { b: 2, a: 1 }, omitted: undefined },
      correlationId: 'corr-001',
      ipAddress: '10.0.0.1',
    });

    const row2 = await auditService.record({
      actorId: 'non-uuid-copilot-agent',
      actorEmail: null,
      actorType: AuditActorType.AI_COPILOT,
      action: 'RECEIPT_FORENSICS_FLAGGED',
      resourceType: 'chat_attachment',
      resourceId: 'att-202',
      beforeJsonb: null,
      afterJsonb: { verdict: 'EXIF_SUSPICIOUS', flags: ['photoshop'] },
      metadata: { sessionId: 'sess-101' },
      correlationId: 'corr-002',
      ipAddress: '10.0.0.2',
    });

    const row3 = await auditService.record({
      actorId: crypto.randomUUID(),
      actorEmail: 'superadmin@tryvibe.vn',
      actorType: AuditActorType.USER,
      action: 'CHATBOT_PII_CRYPTO_SHREDDED',
      resourceType: 'chat_session',
      resourceId: 'sess-101',
      beforeJsonb: { dekStatus: 'ACTIVE' },
      afterJsonb: { dekStatus: 'SHREDDED', purgedAttachments: 1 },
      correlationId: 'corr-003',
      ipAddress: '10.0.0.1',
    });

    expect(row1.chainSeq).toBe(1);
    expect(row1.prevHash).toBe(AUDIT_GENESIS_HASH);
    expect(row1.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row1.hashVersion).toBe(1);

    expect(row2.chainSeq).toBe(2);
    expect(row2.prevHash).toBe(row1.entryHash);

    expect(row3.chainSeq).toBe(3);
    expect(row3.prevHash).toBe(row2.entryHash);

    // Full chain verification
    const fullCheck = await auditService.verifyChainIntegrity();
    expect(fullCheck.valid).toBe(true);
    expect(fullCheck.checkedCount).toBe(3);
    expect(fullCheck.legacyUnchainedCount).toBe(2);
    expect(fullCheck.headSeq).toBe(3);
    expect(fullCheck.headHash).toBe(row3.entryHash);
    expect(fullCheck.firstBrokenSeq).toBeNull();
    expect(fullCheck.firstBrokenId).toBeNull();
    expect(fullCheck.brokenReason).toBeNull();

    // Windowed verification (last 2 rows anchored to row1.entryHash)
    const windowedCheck = await auditService.verifyChainIntegrity({ limit: 2 });
    expect(windowedCheck.valid).toBe(true);
    expect(windowedCheck.checkedCount).toBe(2);
    expect(windowedCheck.legacyUnchainedCount).toBe(2);
    expect(windowedCheck.headSeq).toBe(3);
    expect(windowedCheck.headHash).toBe(row3.entryHash);
  });

  it('enforces append-only immutability trigger rejecting UPDATE and DELETE on audit_logs', async () => {
    const rec = await auditService.record({
      actorType: AuditActorType.SYSTEM,
      action: 'IMMUTABILITY_TEST',
      resourceType: 'audit_logs',
      resourceId: 'target-1',
    });

    await expect(
      pgClient.query(`UPDATE audit_logs SET action = 'TAMPERED' WHERE id = $1`, [rec.id]),
    ).rejects.toThrow(/strictly append-only/i);

    await expect(
      pgClient.query(`DELETE FROM audit_logs WHERE id = $1`, [rec.id]),
    ).rejects.toThrow(/strictly append-only/i);
  });

  it('detects rogue DB tampering when trigger is bypassed and pinpoints exact firstBrokenSeq and firstBrokenId', async () => {
    const tamperSetup = createTempPglite('pglite-audit-tamper');
    const tamperClient = await tamperSetup.init();
    const tamperAudit = new AuditService(wrapDb(tamperClient));

    try {
      const e1 = await tamperAudit.record({
        actorType: AuditActorType.USER,
        actorEmail: 'admin@tryvibe.vn',
        action: 'ORDER_REFUND_APPROVED',
        resourceType: 'refund',
        resourceId: 'ref-1',
        afterJsonb: { amountVnd: 250_000 },
      });
      const e2 = await tamperAudit.record({
        actorType: AuditActorType.USER,
        actorEmail: 'admin@tryvibe.vn',
        action: 'ORDER_REFUND_APPROVED',
        resourceType: 'refund',
        resourceId: 'ref-2',
        afterJsonb: { amountVnd: 500_000 },
      });
      const e3 = await tamperAudit.record({
        actorType: AuditActorType.USER,
        actorEmail: 'admin@tryvibe.vn',
        action: 'CHATBOT_PII_UNMASKED',
        resourceType: 'chat_session',
        resourceId: 'sess-9',
        afterJsonb: { reason: 'Audit check' },
      });

      const cleanBefore = await tamperAudit.verifyChainIntegrity();
      expect(cleanBefore.valid).toBe(true);
      expect(cleanBefore.checkedCount).toBe(3);

      // Simulate rogue DBA dropping trigger and mutating historical row #2's after_jsonb
      await tamperClient.exec(`DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs;`);
      await tamperClient.query(
        `UPDATE audit_logs SET after_jsonb = '{"amountVnd": 5000000}'::jsonb WHERE id = $1`,
        [e2.id],
      );

      const tamperedJsonbResult = await tamperAudit.verifyChainIntegrity();
      expect(tamperedJsonbResult.valid).toBe(false);
      expect(tamperedJsonbResult.firstBrokenSeq).toBe(2);
      expect(tamperedJsonbResult.firstBrokenId).toBe(e2.id);
      expect(tamperedJsonbResult.brokenReason).toMatch(/hash mismatch|tampering/i);
      expect(tamperedJsonbResult.headSeq).toBe(3);
      expect(tamperedJsonbResult.headHash).toBe(e3.entryHash);

      // Also test mutating row #1's action -> pinpoints seq 1 first
      await tamperClient.query(
        `UPDATE audit_logs SET action = 'FORGED_ACTION' WHERE id = $1`,
        [e1.id],
      );
      const tamperedActionResult = await tamperAudit.verifyChainIntegrity();
      expect(tamperedActionResult.valid).toBe(false);
      expect(tamperedActionResult.firstBrokenSeq).toBe(1);
      expect(tamperedActionResult.firstBrokenId).toBe(e1.id);
    } finally {
      await tamperClient.close();
      fs.rmSync(tamperSetup.tempRoot, { recursive: true, force: true });
    }
  });

  it('sends branded guest order OTP email via MailService and enforces internal secret & Zod validation on InternalAuthController', async () => {
    const config: AuthCustomerConfig = loadAuthCustomerConfig();
    const mailService = new MailService(config);
    const sendMailSpy = vi.fn().mockResolvedValue({ messageId: 'msg-otp-1' });
    (mailService as unknown as { transporter: { sendMail: typeof sendMailSpy } }).transporter = {
      sendMail: sendMailSpy,
    };

    await mailService.sendGuestOrderOtpEmail({
      to: 'guest@example.com',
      orderCode: 'ORD-2026-0099',
      otp: '482910',
      ttlSeconds: 300,
    });

    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    const mailArgs = sendMailSpy.mock.calls[0][0] as {
      to: string;
      subject: string;
      text: string;
      html: string;
    };
    expect(mailArgs.to).toBe('guest@example.com');
    expect(mailArgs.subject).toContain('ORD-2026-0099');
    expect(mailArgs.subject).toContain('482910');
    expect(mailArgs.text).toContain('482910');
    expect(mailArgs.text).toMatch(/không chia sẻ/i);
    expect(mailArgs.html).toContain('ORD-2026-0099');
    expect(mailArgs.html).toContain('482910');

    const controller = new InternalAuthController(
      config,
      {} as unknown as CustomerService,
      auditService,
      mailService,
    );

    const makeReq = (secret?: string): Request =>
      ({
        headers: secret ? { 'x-internal-secret': secret } : {},
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      }) as unknown as Request;

    // 1) Missing secret -> 403 FORBIDDEN
    await expect(
      controller.sendGuestOrderOtpEmail(
        { email: 'guest@example.com', orderCode: 'ORD-2026-0099', otp: '482910' },
        makeReq(),
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });

    // 2) Wrong secret -> 403 FORBIDDEN
    await expect(
      controller.sendGuestOrderOtpEmail(
        { email: 'guest@example.com', orderCode: 'ORD-2026-0099', otp: '482910' },
        makeReq('wrong-secret'),
      ),
    ).rejects.toBeInstanceOf(ApiDomainException);

    // 3) Invalid 6-digit OTP -> 400 VALIDATION_ERROR
    const validSecret = config.security.internalServiceSecret || DEFAULT_INTERNAL_SERVICE_SECRET;
    await expect(
      controller.sendGuestOrderOtpEmail(
        { email: 'guest@example.com', orderCode: 'ORD-2026-0099', otp: '12AB56' },
        makeReq(validSecret),
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });

    // 4) Valid request -> 200 OK & dispatches MailService
    const okRes = await controller.sendGuestOrderOtpEmail(
      { email: 'guest@example.com', orderCode: 'ORD-2026-0099', otp: '654321', ttlSeconds: 240 },
      makeReq(validSecret),
    );
    expect(okRes.success).toBe(true);
    expect(okRes.data).toEqual({
      sent: true,
      orderCode: 'ORD-2026-0099',
      ttlSeconds: 240,
    });
    expect(sendMailSpy).toHaveBeenCalledTimes(2);
  });

  it('[B5] canonicalStableJson invokes .toJSON() for Date & custom objects and preserves SHA-256 hash parity across JSONB round-trip', async () => {
    const occurredAt = new Date('2026-12-17T10:30:45.678Z');
    const customSerializable = {
      secretInternal: 'ignored',
      toJSON: () => ({ z: 2, a: 'serialized-ok', at: occurredAt }),
    };
    const invalidDate = new Date('not-a-valid-date');

    expect(canonicalStableJson(occurredAt)).toBe('"2026-12-17T10:30:45.678Z"');
    expect(canonicalStableJson(invalidDate)).toBe('null');
    expect(canonicalStableJson(customSerializable)).toBe(
      '{"a":"serialized-ok","at":"2026-12-17T10:30:45.678Z","z":2}',
    );
    expect(
      canonicalStableJson({
        when: occurredAt,
        obj: customSerializable,
        dropMe: { toJSON: () => undefined },
      }),
    ).toBe(
      canonicalStableJson(
        JSON.parse(
          JSON.stringify({
            when: occurredAt,
            obj: customSerializable,
            dropMe: { toJSON: () => undefined },
          }),
        ),
      ),
    );

    // Record into real PGlite DB with Date & custom .toJSON() objects and verify hash chain integrity after JSONB readback
    const dateSetup = createTempPglite('pglite-audit-tojson');
    const dateClient = await dateSetup.init();
    const dateAudit = new AuditService(wrapDb(dateClient));
    try {
      const recorded = await dateAudit.record({
        actorType: AuditActorType.USER,
        actorEmail: 'admin@tryvibe.vn',
        action: 'DATE_TOJSON_PARITY_TEST',
        resourceType: 'session',
        resourceId: 'sess-date-1',
        beforeJsonb: { expiresAt: occurredAt, nested: customSerializable },
        afterJsonb: { updatedAt: occurredAt, items: [occurredAt, customSerializable] },
        metadata: { requestedAt: occurredAt },
      });
      expect(recorded.chainSeq).toBe(1);

      const check = await dateAudit.verifyChainIntegrity();
      expect(check.valid).toBe(true);
      expect(check.checkedCount).toBe(1);
      expect(check.headSeq).toBe(1);
      expect(check.headHash).toBe(recorded.entryHash);
    } finally {
      await dateClient.close();
      fs.rmSync(dateSetup.tempRoot, { recursive: true, force: true });
    }
  });

  it('[B5] wraps verifyChainIntegrity() in a transaction (with REPEATABLE READ READ ONLY on postgres), supports tx executor in record(), and enforces bounded default limit', async () => {
    // 1. Verify postgres mode runs SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY inside db.transaction(...)
    const executedSql: string[] = [];
    let txCalls = 0;
    const mockPgDb = {
      mode: 'postgres' as const,
      isReady: () => true,
      query: vi.fn(async () => {
        throw new Error('verifyChainIntegrity must not run top-level queries outside transaction');
      }),
      transaction: vi.fn(async <T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> => {
        txCalls += 1;
        const tx: AtelierDbExecutor = {
          query: async <R = Record<string, unknown>>(sql: string) => {
            executedSql.push(sql.trim());
            if (sql.includes('audit_log_chain_head')) {
              return { rows: [{ last_seq: 0, last_hash: AUDIT_GENESIS_HASH }] as unknown as R[], rowCount: 1 };
            }
            if (sql.includes('COUNT(*)')) {
              return { rows: [{ cnt: 0 }] as unknown as R[], rowCount: 1 };
            }
            return { rows: [] as R[], rowCount: 0 };
          },
          exec: async () => undefined,
        };
        return fn(tx);
      }),
    } as unknown as DatabaseService;

    const pgAudit = new AuditService(mockPgDb);
    const pgCheck = await pgAudit.verifyChainIntegrity();
    expect(pgCheck.valid).toBe(true);
    expect(txCalls).toBe(1);
    expect(executedSql[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

    // 2. Verify record() works cleanly inside an external tx executor and rolls back cleanly on failure
    const txSetup = createTempPglite('pglite-audit-tx');
    const txClient = await txSetup.init();
    const txAudit = new AuditService(wrapDb(txClient));
    try {
      await txClient.transaction(async (tx) => {
        await txAudit.record(
          {
            actorType: AuditActorType.SYSTEM,
            action: 'TX_COMMITTED_ENTRY',
            resourceType: 'test',
            resourceId: 'ok-1',
          },
          tx,
        );
      });

      await expect(
        txClient.transaction(async (tx) => {
          await txAudit.record(
            {
              actorType: AuditActorType.SYSTEM,
              action: 'TX_ROLLED_BACK_ENTRY',
              resourceType: 'test',
              resourceId: 'rollback-1',
            },
            tx,
          );
          throw new Error('simulated business rollback');
        }),
      ).rejects.toThrow(/simulated business rollback/);

      // Passing client (with .transaction method) as executor is safely wrapped in a transaction
      await txAudit.record(
        {
          actorType: AuditActorType.SYSTEM,
          action: 'GUARDED_POOL_EXECUTOR_ENTRY',
          resourceType: 'test',
          resourceId: 'ok-2',
        },
        txClient,
      );

      const finalCheck = await txAudit.verifyChainIntegrity();
      expect(finalCheck.valid).toBe(true);
      expect(finalCheck.checkedCount).toBe(2);
      expect(finalCheck.headSeq).toBe(2);
    } finally {
      await txClient.close();
      fs.rmSync(txSetup.tempRoot, { recursive: true, force: true });
    }
  });
});
