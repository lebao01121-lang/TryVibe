import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAdminTimeRangeVi } from '@atelier/ai-harness';
import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  BRAND_IDENTITY,
  BiGmroiBand,
  CopilotActionCardType,
  CopilotChartType,
  CopilotGroundingStatus,
  ErrorCode,
  McpToolName,
  Role,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-admin-governance-dod`;
}

function decodeTestJwtPayload(authHeader: string): {
  sub: string;
  roles: Role[];
  mfaVerified: boolean;
} | null {
  const raw = authHeader.replace(/^Bearer\s+/i, '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const roles = Array.isArray(parsed.roles)
      ? (parsed.roles as Role[])
      : [];
    return {
      sub: typeof parsed.sub === 'string' ? parsed.sub : 'anon',
      roles,
      mfaVerified: parsed.mfaVerified === true,
    };
  } catch {
    return null;
  }
}

async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const FORBIDDEN_LAYER5_COST_KEYS_RE =
  /^gmroi$|supplier_?gmroi|wac|cogs|landed_?cost|cost_?price|unit_?cost|gross_?profit|net_?profit|gross_?margin|contribution_?margin|inventory_?value|aging_?value/i;

function collectMatchingKeys(
  value: unknown,
  pattern: RegExp,
  currentPath = '',
): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      collectMatchingKeys(item, pattern, `${currentPath}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = currentPath ? `${currentPath}.${k}` : k;
    if (pattern.test(k)) {
      hits.push(nextPath);
    }
    hits.push(...collectMatchingKeys(v, pattern, nextPath));
  }
  return hits;
}

interface SimulatedAuditLogEntry {
  id: string;
  actorId: string;
  action: 'ADMIN_AI_PROPOSAL_APPROVED' | 'ADMIN_AI_PROPOSAL_REJECTED';
  resourceId: string;
  beforeJsonb: Record<string, unknown>;
  afterJsonb: Record<string, unknown>;
}

describe('Admin AI Copilot Phase 3 End-to-End Acceptance Suite (DoD 1 -> DoD 4)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `admin-governance-dod-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'c3-phase3-governance-secret';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let mcpBaseUrl: string;

  // Simulated Transactional Databases (MUST stay 0 during all AI chat turns!)
  const inventoryDbPurchaseOrders: Array<Record<string, unknown>> = [];
  const inventoryDbStockTransfers: Array<Record<string, unknown>> = [];
  const paymentDbPromotions: Array<Record<string, unknown>> = [];
  const paymentDbRefundsAndEinvoices: Array<Record<string, unknown>> = [];
  const catalogDbProductUpdates: Array<Record<string, unknown>> = [];
  const auditLogsTable: SimulatedAuditLogEntry[] = [];

  let bffAutonomousWriteAttemptsDuringChat = 0;
  let zeroOrderWindowActive = false;

  const SKU_BLAZER_FAST = 'AT-BLAZER-LINEN-M';
  const SKU_SILK_AGING = 'AT-SILK-AGING-S';
  const SUPPLIER_SILK_ID = '22222222-2222-4222-8222-222222222222';

  const APPROVAL_ROLES_BY_TYPE: Readonly<Record<string, readonly Role[]>> = {
    [AdminAiProposalType.RESTOCK_PO]: [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER],
    [AdminAiProposalType.STOCK_TRANSFER]: [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER],
    [AdminAiProposalType.PROMOTION_CLEARANCE]: [Role.SUPER_ADMIN],
    [AdminAiProposalType.RMA_REFUND_RESOLUTION]: [Role.SUPER_ADMIN],
    [AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE]: [
      Role.SUPER_ADMIN,
      Role.CATALOG_AI_OPERATOR,
    ],
  };

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });

    mockBffServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      const body = method !== 'GET' ? await readBodyJson(req) : {};
      const caller = decodeTestJwtPayload(String(req.headers.authorization ?? ''));

      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      // =======================================================================
      // Simulated BFF HITL Executor Endpoints (`/api/v1/admin/ai-proposals/:id/{approve,reject}`)
      // =======================================================================
      const hitlMatch =
        /^\/api\/v1\/admin\/ai-proposals\/([^/]+)\/(approve|reject)$/.exec(
          url.pathname,
        );
      if (method === 'POST' && hitlMatch) {
        const proposalId = decodeURIComponent(hitlMatch[1]!);
        const action = hitlMatch[2] as 'approve' | 'reject';

        if (!caller) {
          res.statusCode = 401;
          res.end(
            JSON.stringify({
              success: false,
              error: { code: ErrorCode.UNAUTHORIZED, message: 'Missing JWT.' },
            }),
          );
          return;
        }

        // Block CUSTOMER & ORDER_STAFF strictly with 403 Forbidden (DoD 3)
        if (
          caller.roles.includes(Role.CUSTOMER) ||
          caller.roles.includes(Role.ORDER_STAFF)
        ) {
          res.statusCode = 403;
          res.end(
            JSON.stringify({
              success: false,
              error: {
                code: ErrorCode.FORBIDDEN,
                message: 'Role is forbidden from approving or rejecting AI proposals.',
              },
            }),
          );
          return;
        }

        // Fetch proposal from :4010 internal endpoint
        const propGet = await fetch(
          `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}`,
          { headers: { 'x-internal-secret': internalSecret } },
        );
        if (!propGet.ok) {
          res.statusCode = propGet.status;
          res.end(await propGet.text());
          return;
        }
        const propData = (
          (await propGet.json()) as { data: Record<string, unknown> }
        ).data;
        const proposalType = String(propData.proposalType);
        const allowedRoles = APPROVAL_ROLES_BY_TYPE[proposalType] ?? [
          Role.SUPER_ADMIN,
        ];
        if (!caller.roles.some((r) => allowedRoles.includes(r))) {
          res.statusCode = 403;
          res.end(
            JSON.stringify({
              success: false,
              error: { code: ErrorCode.FORBIDDEN, message: 'Role mismatch.' },
            }),
          );
          return;
        }

        // Double-approval / double-handling guard -> 409 Conflict
        if (propData.status !== AdminAiProposalStatus.PENDING_ADMIN_APPROVAL) {
          res.statusCode = 409;
          res.end(
            JSON.stringify({
              success: false,
              error: {
                code: ErrorCode.CONFLICT,
                message: 'Proposal already processed.',
              },
            }),
          );
          return;
        }

        if (action === 'reject') {
          const reason =
            typeof body.reason === 'string' && body.reason.trim()
              ? body.reason.trim()
              : 'Quản trị viên từ chối đề xuất.';
          const auditId = `aud_rej_${randomUUID().slice(0, 8)}`;
          auditLogsTable.push({
            id: auditId,
            actorId: caller.sub,
            action: 'ADMIN_AI_PROPOSAL_REJECTED',
            resourceId: proposalId,
            beforeJsonb: propData,
            afterJsonb: {
              proposalId,
              status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
              rejectionReason: reason,
            },
          });

          const patchRes = await fetch(
            `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}/status`,
            {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-secret': internalSecret,
              },
              body: JSON.stringify({
                status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
                rejectedByUserId: caller.sub,
                rejectionReason: reason,
                auditLogId: auditId,
              }),
            },
          );
          res.statusCode = patchRes.status;
          res.end(await patchRes.text());
          return;
        }

        // Mandatory 2FA check when requires2fa === true
        if (propData.requires2fa === true && !caller.mfaVerified) {
          const otpCode = typeof body.otpCode === 'string' ? body.otpCode.trim() : '';
          if (otpCode !== '246810') {
            res.statusCode = 403;
            res.end(
              JSON.stringify({
                success: false,
                error: {
                  code: ErrorCode.MFA_REQUIRED,
                  message: '2FA verification required.',
                },
              }),
            );
            return;
          }
        }

        const editedParams =
          body.editedParams && typeof body.editedParams === 'object'
            ? (body.editedParams as Record<string, unknown>)
            : {};
        const execPayload = {
          ...((propData.executionPayload as Record<string, unknown>) ?? {}),
          ...editedParams,
        };

        let executedEntityType = 'entity';
        let executedEntityId = `ent_${randomUUID().slice(0, 8)}`;
        let executedEntityCode = executedEntityId.toUpperCase();
        const extraFields: Record<string, unknown> = {};

        if (proposalType === AdminAiProposalType.RESTOCK_PO) {
          const qty = Number(editedParams.quantity ?? execPayload.quantity ?? 20);
          executedEntityType = 'purchase_order';
          executedEntityId = `po_${randomUUID().slice(0, 8)}`;
          executedEntityCode = 'PO-20261221-8801';
          inventoryDbPurchaseOrders.push({
            poId: executedEntityId,
            poNumber: executedEntityCode,
            orderedQty: qty,
            warehouseCode: execPayload.warehouseCode,
            createdBy: caller.sub,
          });
          extraFields.poId = executedEntityId;
          extraFields.poNumber = executedEntityCode;
          extraFields.zaloPdfEndpoint = `/api/v1/admin/procurement/purchase-orders/${executedEntityId}/zalo-sheet?format=pdf`;
          extraFields.zaloPngEndpoint = `/api/v1/admin/procurement/purchase-orders/${executedEntityId}/zalo-sheet?format=png`;
        } else if (proposalType === AdminAiProposalType.PROMOTION_CLEARANCE) {
          const discountPercent = Number(
            editedParams.discountPercent ?? execPayload.discountPercent ?? 15,
          );
          executedEntityType = 'promotion';
          executedEntityId = `prm_${randomUUID().slice(0, 8)}`;
          executedEntityCode = String(execPayload.code ?? 'CLR15-HITL');
          paymentDbPromotions.push({
            promotionId: executedEntityId,
            code: executedEntityCode,
            discountPercent,
            status: 'ACTIVE',
          });
        } else if (proposalType === AdminAiProposalType.STOCK_TRANSFER) {
          executedEntityType = 'warehouse_transfer_order';
          executedEntityId = `trf_${randomUUID().slice(0, 8)}`;
          executedEntityCode = 'TRF-20261221-01';
          inventoryDbStockTransfers.push({
            transferId: executedEntityId,
            transferCode: executedEntityCode,
            transferQty: Number(editedParams.transferQty ?? execPayload.transferQty ?? 6),
            status: 'IN_TRANSIT',
          });
        } else if (proposalType === AdminAiProposalType.RMA_REFUND_RESOLUTION) {
          executedEntityType = 'payment_refund';
          executedEntityId = `rfnd_${randomUUID().slice(0, 8)}`;
          executedEntityCode = 'RFND-1C26TTR-7701';
          paymentDbRefundsAndEinvoices.push({
            refundId: executedEntityId,
            orderCode: execPayload.orderCode,
            refundAmountVnd: execPayload.refundAmountVnd,
            einvoiceSeriesSymbol: '1C26TTR',
          });
        } else if (proposalType === AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE) {
          if (execPayload.governanceTarget === 'RAG_POLICY_RULE') {
            const ragRes = await fetch(`${mcpBaseUrl}/internal/rag/documents`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-internal-secret': internalSecret,
              },
              body: JSON.stringify({
                title: String(execPayload.ragRuleTitle ?? propData.title),
                content: String(execPayload.ragRuleContent ?? propData.summary),
                category: String(execPayload.ragCategory ?? 'operations_sop'),
                updatedBy: caller.sub,
              }),
            });
            const ragJson = (await ragRes.json()) as {
              data: { document: { id: string } };
            };
            executedEntityType = 'rag_document';
            executedEntityId = ragJson.data.document.id;
            executedEntityCode = executedEntityId;
          } else {
            executedEntityType = 'sku';
            executedEntityId = String(execPayload.skuCode ?? 'SKU-QC-01');
            executedEntityCode = executedEntityId;
            catalogDbProductUpdates.push({
              skuCode: executedEntityCode,
              visibilityStatus: execPayload.targetVisibilityStatus,
            });
          }
        }

        const auditId = `aud_app_${randomUUID().slice(0, 8)}`;
        auditLogsTable.push({
          id: auditId,
          actorId: caller.sub,
          action: 'ADMIN_AI_PROPOSAL_APPROVED',
          resourceId: proposalId,
          beforeJsonb: propData,
          afterJsonb: {
            proposalId,
            status: AdminAiProposalStatus.APPROVED_EXECUTED,
            executedEntityType,
            executedEntityId,
            executedEntityCode,
            editedParams,
          },
        });

        const lockRes = await fetch(
          `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}/status`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-secret': internalSecret,
            },
            body: JSON.stringify({
              status: AdminAiProposalStatus.APPROVED_EXECUTED,
              approvedByUserId: caller.sub,
              approvedByRole: caller.roles[0],
              executedEntityType,
              executedEntityId,
              executedEntityCode,
              auditLogId: auditId,
              ...(Object.keys(editedParams).length > 0 ? { editedParams } : {}),
            }),
          },
        );
        const lockedJson = (await lockRes.json()) as {
          data?: Record<string, unknown>;
        };
        res.statusCode = lockRes.status;
        res.end(
          JSON.stringify({
            success: lockRes.ok,
            data: {
              ...(lockedJson.data ?? {}),
              ...extraFields,
              auditLogId: auditId,
            },
          }),
        );
        return;
      }

      // Count any autonomous non-GET requests emitted by mcp-copilot during chat turns
      if (method !== 'GET' && !url.pathname.startsWith('/internal/realtime/')) {
        bffAutonomousWriteAttemptsDuringChat += 1;
      }

      // =======================================================================
      // Read-Only BI & Operational Upstream Endpoints on BFF (:4000)
      // =======================================================================
      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/revenue-pnl-chart') {
        if (
          !caller ||
          caller.roles.includes(Role.CUSTOMER) ||
          caller.roles.includes(Role.ORDER_STAFF)
        ) {
          res.statusCode = caller ? 403 : 401;
          res.end(
            JSON.stringify({
              success: false,
              error: { code: ErrorCode.FORBIDDEN, message: 'Blocked from P&L API.' },
            }),
          );
          return;
        }
        // Return 404 here so AdminBiHitlService exercises its 7-day Asia/Ho_Chi_Minh continuous builder against pnl-waterfall
        res.statusCode = 404;
        res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/top-selling-products') {
        if (!caller || caller.roles.includes(Role.CUSTOMER)) {
          res.statusCode = caller ? 403 : 401;
          res.end(
            JSON.stringify({
              success: false,
              error: { code: ErrorCode.FORBIDDEN, message: 'Customer blocked.' },
            }),
          );
          return;
        }
        if (zeroOrderWindowActive) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: {
                totalValidOrders: 0,
                totalUnitsSold: 0,
                totalNetRevenueVnd: 0,
                items: [],
              },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              totalValidOrders: 19,
              totalUnitsSold: 31,
              totalNetRevenueVnd: 55_800_000,
              items: [
                {
                  skuId: 'sku-blazer-m',
                  skuCode: SKU_BLAZER_FAST,
                  productId: 'prod-blazer-linen',
                  productName: 'Áo Blazer Linen Dáng Suông',
                  categoryName: 'Áo khoác',
                  sizeCode: 'M',
                  unitsSold: 21,
                  orderCount: 13,
                  netRevenueVnd: 37_800_000,
                  realizedCogsVnd: 13_440_000,
                  grossProfitVnd: 24_360_000,
                  grossMarginPct: 64.44,
                  availableQty: 3,
                  ropUnits: 14,
                },
                {
                  skuId: 'sku-silk-s',
                  skuCode: 'AT-SILK-SHIRT-S',
                  productId: 'prod-silk-shirt',
                  productName: 'Áo Sơ Mi Lụa Tơ Tằm',
                  categoryName: 'Áo sơ mi',
                  sizeCode: 'S',
                  unitsSold: 10,
                  orderCount: 6,
                  netRevenueVnd: 18_000_000,
                  realizedCogsVnd: 7_200_000,
                  grossProfitVnd: 10_800_000,
                  grossMarginPct: 60.0,
                  availableQty: 26,
                  ropUnits: 8,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/pnl-waterfall') {
        const dateFrom = url.searchParams.get('dateFrom') ?? '2026-12-14';
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              totalValidOrders: 34,
              gmvVnd: 72_000_000,
              discountVnd: 5_000_000,
              refundRmaVnd: 3_000_000,
              netRevenueVnd: 64_000_000,
              realizedCogsVnd: 25_600_000,
              grossProfitVnd: 38_400_000,
              dailySeries: [
                {
                  date: dateFrom,
                  netRevenueVnd: 18_500_000,
                  grossProfitVnd: 11_100_000,
                  orderCount: 9,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/nhap-ai-inputs') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-blazer-m',
                  skuCode: SKU_BLAZER_FAST,
                  productId: 'prod-blazer-linen',
                  productName: 'Áo Blazer Linen Dáng Suông',
                  sizeCode: 'M',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 3,
                  inTransitQty: 0,
                  openPoQty: 0,
                  avgDailySales: 3.5,
                  sigmaDailyDemand: 0.8,
                  ropUnits: 14,
                  doiDays: 0.9,
                  strPct: 84.0,
                  leadTimeDays: 5,
                  zScore: 1.65,
                  gmroi: 3.4,
                  gmroiBand: BiGmroiBand.EXCELLENT,
                  weightedAvgCostVnd: 640_000,
                  tryonCount7d: 28,
                  tryonToCartRatePct: 48,
                  tryonToOrderRatePct: 21,
                  suppliers: [
                    {
                      supplierId: SUPPLIER_SILK_ID,
                      supplierCode: 'SUP-LINEN-HN',
                      supplierName: 'Xưởng May Linen Hà Nội (SLA A)',
                      slaTier: 'A',
                      onTimeInFullPct: 98.5,
                      leadTimeDays: 5,
                      moq: 20,
                      isPreferred: true,
                      apBalanceDueVnd: 20_000_000,
                      apCreditLimitVnd: 400_000_000,
                      priceTiers: [{ minQty: 20, maxQty: 200, unitCostVnd: 610_000 }],
                    },
                  ],
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/inventory-health') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-silk-aging-s',
                  skuCode: SKU_SILK_AGING,
                  productId: 'prod-silk-aging',
                  productName: 'Đầm Lụa Tơ Tằm Phối Nơ',
                  sizeCode: 'S',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 14,
                  strPct: 14.0,
                  doiDays: 118,
                  agingQty: {
                    days0To30: 0,
                    days31To60: 0,
                    days61To90: 6,
                    days90Plus: 8,
                  },
                  gmroi: 0.82,
                  gmroiBand: BiGmroiBand.LOW,
                  deadStockClearanceCandidate: true,
                  weightedAvgCostVnd: 920_000,
                  retailPriceVnd: 1_600_000,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/inventory/stock-levels') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-blazer-m',
                  skuCode: SKU_BLAZER_FAST,
                  productName: 'Áo Blazer Linen Dáng Suông',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 24,
                },
                {
                  skuId: 'sku-blazer-m',
                  skuCode: SKU_BLAZER_FAST,
                  productName: 'Áo Blazer Linen Dáng Suông',
                  warehouseCode: 'WH_HCM_FLAGSHIP',
                  availableQty: 2,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/orders') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'ord-7701-id',
                  orderCode: 'ORD-7701',
                  grandTotalVnd: 1_750_000,
                  status: 'DELIVERED',
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET') {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: { items: [] } }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }));
    });

    await new Promise<void>((resolveListen) => {
      mockBffServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const bffAddr = mockBffServer.address() as AddressInfo;
    mockBffUrl = `http://127.0.0.1:${bffAddr.port}`;

    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: mockBffUrl,
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_governance_dod',
        ollamaOfflineMode: true,
        allowUnsignedTestJwt: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: 'c3-governance-dod-aes256gcm-key',
        piiRetentionIntervalMs: 0,
      },
      { disableHttpRealtimeCallback: true },
    );

    await app.ragService.initPersistence();
    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const mcpAddr = app.server.address() as AddressInfo;
    mcpBaseUrl = `http://127.0.0.1:${mcpAddr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      app.server.close(() => resolveClose());
    });
    await app.close();
    await new Promise<void>((resolveClose) => {
      mockBffServer.close(() => resolveClose());
    });
    rmSync(testDataDir, { recursive: true, force: true });
  });

  async function createAdminMcpSession(jwt: string): Promise<string> {
    const res = await fetch(`${mcpBaseUrl}/internal/copilot/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: jwt,
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({ title: 'Phiên điều hành DoD 1-4' }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: { session: { id: string } } };
    return json.data.session.id;
  }

  async function sendSessionTurn(
    sessionId: string,
    message: string,
    jwt: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(
      `${mcpBaseUrl}/internal/copilot/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: jwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ message }),
      },
    );
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  it('DoD 1: handles exact Vietnamese typo query "trong 3 ngày gần đây sản phẩn nào bán chạy nhất" (including 0-order window) and "xuất biểu đồ doanh thu tuần vừa rồi" on ADMIN_MCP session with TOOL_GROUNDED & inline chartPayload', async () => {
    const superJwt = makeUnsignedTestJwt({
      sub: 'super-admin-dod1',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });
    const sessionId = await createAdminMcpSession(superJwt);

    // 1.1 Exact typo prompt: "trong 3 ngày gần đây sản phẩn nào bán chạy nhất"
    const expected3d = parseAdminTimeRangeVi(
      'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
    );
    expect(expected3d.daysCount).toBe(3);
    expect(expected3d.fromIso.endsWith('+07:00')).toBe(true);

    const topTurn = await sendSessionTurn(
      sessionId,
      'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
      superJwt,
    );
    expect(topTurn.status).toBe(200);
    const topData = topTurn.body.data as Record<string, unknown>;
    const topResp = (topData.chatResponse ?? topData.response) as Record<
      string,
      unknown
    >;
    expect(topResp.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    const topReply = String(topResp.reply);
    expect(topReply).toContain(SKU_BLAZER_FAST);
    expect(topReply).not.toContain('NO_GROUNDED_EVIDENCE');
    expect(topReply).not.toContain('chưa có trong cẩm nang tư vấn');

    const topTraces = topResp.toolTraces as Array<Record<string, unknown>>;
    expect(topTraces[0]?.toolName).toBe(
      McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
    );
    const topChart = topResp.chartPayload as Record<string, unknown>;
    expect(topChart.chartType).toBe(CopilotChartType.HORIZONTAL_BAR);
    expect(topChart.fromIso).toBe(expected3d.fromIso);
    expect(topChart.toIso).toBe(expected3d.toIso);

    // 1.2 Zero-order window still returns TOOL_GROUNDED without NO_GROUNDED_EVIDENCE or retail fallback
    zeroOrderWindowActive = true;
    try {
      const zeroTurn = await sendSessionTurn(
        sessionId,
        'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
        superJwt,
      );
      expect(zeroTurn.status).toBe(200);
      const zeroData = zeroTurn.body.data as Record<string, unknown>;
      const zeroResp = (zeroData.chatResponse ?? zeroData.response) as Record<
        string,
        unknown
      >;
      expect(zeroResp.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
      const zeroReply = String(zeroResp.reply);
      expect(zeroReply).not.toContain('NO_GROUNDED_EVIDENCE');
      expect(zeroReply).not.toContain('chưa có trong cẩm nang tư vấn');
      const zeroChart = zeroResp.chartPayload as Record<string, unknown>;
      expect((zeroChart.points as unknown[]).length).toBe(0);
    } finally {
      zeroOrderWindowActive = false;
    }

    // 1.3 Exact revenue chart prompt: "xuất biểu đồ doanh thu tuần vừa rồi"
    const revTurn = await sendSessionTurn(
      sessionId,
      'xuất biểu đồ doanh thu tuần vừa rồi',
      superJwt,
    );
    expect(revTurn.status).toBe(200);
    const revData = revTurn.body.data as Record<string, unknown>;
    const revResp = (revData.chatResponse ?? revData.response) as Record<
      string,
      unknown
    >;
    expect(revResp.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    const revTraces = revResp.toolTraces as Array<Record<string, unknown>>;
    expect(revTraces[0]?.toolName).toBe(McpToolName.ADMIN_GET_REVENUE_PNL_CHART);

    const revChart = revResp.chartPayload as Record<string, unknown>;
    expect(revChart.chartType).toBe(CopilotChartType.COMBO_BAR_LINE);
    expect((revChart.points as unknown[]).length).toBe(7);
    const revReply = String(revResp.reply);
    expect(revReply).toContain('64.000.000₫');
    expect(revReply).toContain('38.400.000₫');
  });

  it('DoD 2: enforces 100% HITL Zero Autonomous Mutation across all 5 proposals, executes real mutations ONLY after SUPER_ADMIN + 2FA approval, blocks 2nd approval with 409 Conflict, records audit_logs, and preserves state + chartPayload across F5 reload', async () => {
    bffAutonomousWriteAttemptsDuringChat = 0;
    inventoryDbPurchaseOrders.length = 0;
    inventoryDbStockTransfers.length = 0;
    paymentDbPromotions.length = 0;
    paymentDbRefundsAndEinvoices.length = 0;
    catalogDbProductUpdates.length = 0;
    auditLogsTable.length = 0;

    const superNoMfaJwt = makeUnsignedTestJwt({
      sub: 'super-admin-dod2',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: false,
    });
    const superMfaJwt = makeUnsignedTestJwt({
      sub: 'super-admin-dod2',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });
    const sessionId = await createAdminMcpSession(superMfaJwt);

    // Include an inline BI chart in the same session to verify F5 preserves BOTH chartPayload and HITL cards
    await sendSessionTurn(
      sessionId,
      'xuất biểu đồ doanh thu tuần vừa rồi',
      superMfaJwt,
    );

    const proposalPrompts = [
      {
        prompt: 'lập đơn nhập bù cho các mẫu bán chạy sắp hết',
        expectedCardType: CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL,
      },
      {
        prompt: 'tạo mã giảm giá 15% xả hàng tồn lâu',
        expectedCardType: CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL,
      },
      {
        prompt: `đề xuất chuyển kho 6 sản phẩm ${SKU_BLAZER_FAST} từ kho Hà Nội sang kho HCM`,
        expectedCardType: CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL,
      },
      {
        prompt: 'đề xuất hoàn tiền kèm điều chỉnh hóa đơn 1C26TTR cho đơn ORD-7701',
        expectedCardType: CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL,
      },
      {
        prompt: 'đề xuất bổ sung quy tắc RAG bảo quản lụa giặt tay nước lạnh dưới 30 độ',
        expectedCardType: CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL,
      },
    ] as const;

    const createdCards: Array<Record<string, unknown>> = [];

    for (const item of proposalPrompts) {
      const turn = await sendSessionTurn(sessionId, item.prompt, superMfaJwt);
      expect(turn.status).toBe(200);
      const turnData = turn.body.data as Record<string, unknown>;
      const resp = (turnData.chatResponse ?? turnData.response) as Record<
        string,
        unknown
      >;
      const reply = String(resp.reply);
      // AI speech MUST NOT falsely claim autonomous execution before Admin approval
      expect(reply).not.toMatch(
        /đã kích hoạt mã giảm giá|đã thực hiện hoàn tiền xong|hệ thống đã tự động thực thi/i,
      );

      const cards = resp.actionCards as Array<Record<string, unknown>>;
      expect(cards.length).toBe(1);
      const card = cards[0]!;
      expect(card.type).toBe(item.expectedCardType);
      expect(card.status).toBe(AdminAiProposalStatus.PENDING_ADMIN_APPROVAL);
      const payload = card.payload as Record<string, unknown>;
      const impact = payload.impactSimulation as Record<string, unknown>;
      expect(Array.isArray(impact.metrics)).toBe(true);
      expect((impact.metrics as unknown[]).length).toBeGreaterThan(0);
      createdCards.push(card);
    }

    // HARD PROOF BEFORE APPROVAL: ZERO writes to any transactional service / DB!
    expect(bffAutonomousWriteAttemptsDuringChat).toBe(0);
    expect(inventoryDbPurchaseOrders).toHaveLength(0);
    expect(paymentDbPromotions).toHaveLength(0);
    expect(inventoryDbStockTransfers).toHaveLength(0);
    expect(paymentDbRefundsAndEinvoices).toHaveLength(0);
    expect(catalogDbProductUpdates).toHaveLength(0);

    const poCard = createdCards[0]!;
    const promoCard = createdCards[1]!;
    const transferCard = createdCards[2]!;
    const rmaCard = createdCards[3]!;
    const ragCard = createdCards[4]!;

    // 2.1 Approving requires2fa=true proposal WITHOUT 2FA is blocked 403 MFA_REQUIRED (0 PO created!)
    const missing2faRes = await fetch(
      `${mockBffUrl}${String(poCard.approveEndpoint)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: superNoMfaJwt,
        },
        body: JSON.stringify({ editedParams: { quantity: 36 } }),
      },
    );
    expect(missing2faRes.status).toBe(403);
    expect(inventoryDbPurchaseOrders).toHaveLength(0);

    // 2.2 Approve RESTOCK_PO with SUPER_ADMIN + inline 2FA OTP ('246810') + edited quantity=36
    const approvePoRes = await fetch(
      `${mockBffUrl}${String(poCard.approveEndpoint)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: superNoMfaJwt,
        },
        body: JSON.stringify({
          editedParams: { quantity: 36 },
          otpCode: '246810',
          otpMethod: 'TOTP',
        }),
      },
    );
    expect(approvePoRes.status).toBe(200);
    const approvePoJson = (await approvePoRes.json()) as {
      data: Record<string, unknown>;
    };
    expect(approvePoJson.data.status).toBe(
      AdminAiProposalStatus.APPROVED_EXECUTED,
    );
    expect(approvePoJson.data.executedEntityCode).toBe('PO-20261221-8801');
    expect(String(approvePoJson.data.zaloPdfEndpoint)).toContain('format=pdf');
    expect(String(approvePoJson.data.zaloPngEndpoint)).toContain('format=png');
    expect(inventoryDbPurchaseOrders).toHaveLength(1);
    expect(inventoryDbPurchaseOrders[0]?.orderedQty).toBe(36);

    // 2.3 Duplicate 2nd approve on RESTOCK_PO MUST return 409 Conflict & create 0 duplicate POs!
    const dupPoApproveRes = await fetch(
      `${mockBffUrl}${String(poCard.approveEndpoint)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: superMfaJwt,
        },
        body: JSON.stringify({}),
      },
    );
    expect(dupPoApproveRes.status).toBe(409);
    expect(inventoryDbPurchaseOrders).toHaveLength(1);

    // 2.4 Approve PROMOTION_CLEARANCE, RMA_REFUND_RESOLUTION & CATALOG_OR_RAG_GOVERNANCE
    for (const cardToApprove of [promoCard, rmaCard, ragCard]) {
      const appRes = await fetch(
        `${mockBffUrl}${String(cardToApprove.approveEndpoint)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: superMfaJwt,
          },
          body: JSON.stringify({}),
        },
      );
      expect(appRes.status).toBe(200);
    }
    expect(paymentDbPromotions).toHaveLength(1);
    expect(paymentDbPromotions[0]?.discountPercent).toBe(15);
    expect(paymentDbRefundsAndEinvoices).toHaveLength(1);
    expect(paymentDbRefundsAndEinvoices[0]?.einvoiceSeriesSymbol).toBe('1C26TTR');

    // 2.5 Reject STOCK_TRANSFER -> closes REJECTED_BY_ADMIN, 0 stock transfers created, logs audit, 409 on replay
    const rejectTrfRes = await fetch(
      `${mockBffUrl}${String(transferCard.rejectEndpoint)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: superMfaJwt,
        },
        body: JSON.stringify({ reason: 'Giữ tồn tại kho Hà Nội cho đơn đặt trước.' }),
      },
    );
    expect(rejectTrfRes.status).toBe(200);
    expect(inventoryDbStockTransfers).toHaveLength(0);

    const replayAfterRejectRes = await fetch(
      `${mockBffUrl}${String(transferCard.approveEndpoint)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: superMfaJwt,
        },
        body: JSON.stringify({}),
      },
    );
    expect(replayAfterRejectRes.status).toBe(409);

    // Verify Audit Trail recorded 4 approvals + 1 rejection
    expect(
      auditLogsTable.filter((a) => a.action === 'ADMIN_AI_PROPOSAL_APPROVED'),
    ).toHaveLength(4);
    expect(
      auditLogsTable.filter((a) => a.action === 'ADMIN_AI_PROPOSAL_REJECTED'),
    ).toHaveLength(1);

    // 2.6 Simulate F5 Browser Reload (`GET /internal/copilot/sessions/:sessionId`)
    const reloadRes = await fetch(
      `${mcpBaseUrl}/internal/copilot/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: {
          Authorization: superMfaJwt,
          'x-internal-secret': internalSecret,
        },
      },
    );
    expect(reloadRes.status).toBe(200);
    const reloadJson = (await reloadRes.json()) as {
      data: { messages: Array<Record<string, unknown>> };
    };
    const assistantMsgs = reloadJson.data.messages.filter(
      (m) => m.senderType === 'AI_ASSISTANT',
    );
    expect(assistantMsgs).toHaveLength(6);

    // Chart turn preserved across F5
    expect(
      (assistantMsgs[0]?.chartPayload as Record<string, unknown>)?.chartType,
    ).toBe(CopilotChartType.COMBO_BAR_LINE);

    // Approved PO proposal card preserved across F5 with PO code & auditLogId
    const reloadedPoCard = (
      assistantMsgs[1]?.actionCards as Array<Record<string, unknown>>
    )[0]!;
    expect(reloadedPoCard.status).toBe(AdminAiProposalStatus.APPROVED_EXECUTED);
    const reloadedPoPayload = reloadedPoCard.payload as Record<string, unknown>;
    expect(reloadedPoPayload.executedEntityCode).toBe('PO-20261221-8801');
    expect(typeof reloadedPoPayload.auditLogId).toBe('string');

    // Rejected Transfer proposal card preserved across F5
    const reloadedTrfCard = (
      assistantMsgs[3]?.actionCards as Array<Record<string, unknown>>
    )[0]!;
    expect(reloadedTrfCard.status).toBe(AdminAiProposalStatus.REJECTED_BY_ADMIN);
  });

  it('DoD 3: blocks CUSTOMER and ORDER_STAFF (401/403) on P&L API & proposal approval, and strips 100% Moving WAC / COGS / Gross Margin for CATALOG_AI_OPERATOR', async () => {
    const customerJwt = makeUnsignedTestJwt({
      sub: 'cust-dod3',
      roles: [Role.CUSTOMER],
    });
    const orderStaffJwt = makeUnsignedTestJwt({
      sub: 'staff-dod3',
      roles: [Role.ORDER_STAFF],
    });
    const catalogOpJwt = makeUnsignedTestJwt({
      sub: 'cat-op-dod3',
      roles: [Role.CATALOG_AI_OPERATOR],
    });

    // 3.1 Unauthenticated (401), CUSTOMER (403) & ORDER_STAFF (403) blocked on BFF P&L chart API
    const unauthPnl = await fetch(`${mockBffUrl}/api/v1/admin/bi/revenue-pnl-chart`);
    expect(unauthPnl.status).toBe(401);

    for (const blockedJwt of [customerJwt, orderStaffJwt]) {
      const bffPnl = await fetch(
        `${mockBffUrl}/api/v1/admin/bi/revenue-pnl-chart`,
        { headers: { Authorization: blockedJwt } },
      );
      expect(bffPnl.status).toBe(403);

      const mcpPnl = await fetch(`${mcpBaseUrl}/v1/copilot/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: blockedJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({
          message: 'xuất biểu đồ doanh thu tuần vừa rồi',
          portal: 'ADMIN_PORTAL',
        }),
      });
      expect(mcpPnl.status).toBe(403);

      const bffApprove = await fetch(
        `${mockBffUrl}/api/v1/admin/ai-proposals/prop_any/approve`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: blockedJwt,
          },
          body: JSON.stringify({}),
        },
      );
      expect(bffApprove.status).toBe(403);
    }

    // 3.2 CATALOG_AI_OPERATOR receives BI & Promotion Proposal with ZERO Moving WAC / COGS / Gross Margin
    for (const prompt of [
      'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
      'xuất biểu đồ doanh thu tuần vừa rồi',
      'tạo mã giảm giá 15% xả hàng tồn lâu',
    ]) {
      const catRes = await fetch(`${mcpBaseUrl}/v1/copilot/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: catalogOpJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ message: prompt, portal: 'ADMIN_PORTAL' }),
      });
      expect(catRes.status).toBe(200);
      const catJson = (await catRes.json()) as { data: Record<string, unknown> };
      expect(
        collectMatchingKeys(catJson.data, FORBIDDEN_LAYER5_COST_KEYS_RE),
      ).toEqual([]);
      const replyText = String(catJson.data.reply);
      // Must NOT leak COGS (13.440.000 / 25.600.000), WAC (640.000 / 920.000), or Gross Profit (24.360.000 / 38.400.000)
      for (const secretNumber of [
        '13.440.000',
        '24.360.000',
        '25.600.000',
        '38.400.000',
        '640.000',
        '920.000',
      ]) {
        expect(replyText).not.toContain(secretNumber);
      }
    }
  });

  it('DoD 4: confirms transactionalDbConnections === 0 on /health & /ready and zero base-model / internal tech token leaks in replies', async () => {
    const healthRes = await fetch(`${mcpBaseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
    };
    expect(healthJson.metadata?.transactionalDbConnections).toBe(0);

    const readyRes = await fetch(`${mcpBaseUrl}/ready`);
    const readyJson = (await readyRes.json()) as {
      transactionalDbConnections?: number;
      metadata?: { transactionalDbConnections?: number };
    };
    expect(readyJson.transactionalDbConnections).toBe(0);
    expect(readyJson.metadata?.transactionalDbConnections).toBe(0);

    // Brand identity & zero tech/model leak check on Admin reply text
    expect(BRAND_IDENTITY.aiAssistantName).toBe('TryVibe Fashion Store AI');
    const superJwt = makeUnsignedTestJwt({
      sub: 'super-admin-dod4',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });
    const chatRes = await fetch(`${mcpBaseUrl}/v1/copilot/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: superJwt,
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({
        message: 'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
        portal: 'ADMIN_PORTAL',
      }),
    });
    expect(chatRes.status).toBe(200);
    const reply = String(
      ((await chatRes.json()) as { data: { reply: string } }).data.reply,
    );
    expect(reply).not.toMatch(
      /qwen|llama|deepseek|mistral|ollama|NO_GROUNDED_EVIDENCE|ai_muted/i,
    );
  });

  it('DoD 5: excludes ADMIN_MCP sessions from ChatLifecycleScheduler sweeps and self-heals stuck AGENT_HANDLING / ai_muted / handover_locked_one_way sessions on "xuất doanh thu hôm nay"', async () => {
    const superJwt = makeUnsignedTestJwt({
      sub: 'super-admin-dod5',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });
    const sessionId = await createAdminMcpSession(superJwt);
    const db = await app.ragService.getRagDbClient();

    // (a) Simulate an ADMIN_MCP session idle for > 45 minutes with high AI confidence + pre-queued idle job
    await db.query(
      `UPDATE chat_sessions
       SET status = 'ACTIVE',
           last_ai_confidence = 0.96,
           last_message_at = NOW() - INTERVAL '45 minutes',
           updated_at = NOW() - INTERVAL '45 minutes'
       WHERE id = $1`,
      [sessionId],
    );
    await app.chatLifecycleScheduler.scheduleActiveIdleJob(
      sessionId,
      Date.now() - 45 * 60_000,
    );

    const sweepResult = await app.chatLifecycleScheduler.runSweepNow(Date.now());
    expect(sweepResult.activeIdleAutoClosed).toBe(0);

    const afterSweep = await db.query<{ status: string; closed_at: string | null }>(
      'SELECT status, closed_at FROM chat_sessions WHERE id = $1',
      [sessionId],
    );
    expect(afterSweep.rows[0]?.status).toBe('ACTIVE');
    expect(afterSweep.rows[0]?.closed_at).toBeNull();

    // (b) Contaminate the ADMIN_MCP session with CSKH AGENT_HANDLING + ai_muted + handover_locked_one_way + Redis one-way lock
    await db.query(
      `UPDATE chat_sessions
       SET status = 'AGENT_HANDLING',
           ai_muted = TRUE,
           handover_locked_one_way = TRUE,
           handover_lock_reason = 'Simulated CSKH direct push lock',
           assigned_agent_id = 'bd950725-71be-43ff-98b0-a945e5083531',
           assigned_agent_name = 'Staff Agent',
           awaiting_staff_reply = TRUE,
           unread_staff_count = 6,
           updated_at = NOW()
       WHERE id = $1`,
      [sessionId],
    );
    await app.redisCache.setHandoverOneWayLock(
      sessionId,
      'Simulated Redis handover lock',
    );
    expect(await app.redisCache.isHandoverOneWayLocked(sessionId)).toBe(true);

    // Send exact prompt "xuất doanh thu hôm nay" -> must self-heal and return full revenue + chartPayload!
    const turn = await sendSessionTurn(
      sessionId,
      'xuất doanh thu hôm nay',
      superJwt,
    );
    expect(turn.status).toBe(200);
    const data = turn.body.data as Record<string, unknown>;
    expect(data.skippedLlm).toBe(false);
    expect(data.aiMuted).toBe(false);
    expect(data.assistantMessage).not.toBeNull();

    const healedSession = data.session as Record<string, unknown>;
    expect(healedSession.status).toBe('ACTIVE');
    expect(healedSession.aiMuted).toBe(false);
    expect(healedSession.handoverLockedOneWay).toBe(false);
    expect(healedSession.assignedAgentId ?? null).toBeNull();
    expect(healedSession.unreadStaffCount ?? 0).toBe(0);
    expect(await app.redisCache.isHandoverOneWayLocked(sessionId)).toBe(false);

    const chatResponse = data.chatResponse as Record<string, unknown>;
    expect(chatResponse).toBeTruthy();
    expect(String(chatResponse.reply ?? '').trim().length).toBeGreaterThan(0);
    expect(chatResponse.groundingStatus).toBe(
      CopilotGroundingStatus.TOOL_GROUNDED,
    );
    const chart = chatResponse.chartPayload as Record<string, unknown>;
    expect(chart?.chartType).toBe(CopilotChartType.COMBO_BAR_LINE);
  });
});
