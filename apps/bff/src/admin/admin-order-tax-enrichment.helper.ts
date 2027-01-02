import { asRecord, type JwtAccessPayload } from '@atelier/contracts';
import type { HttpProxyService, ProxyResponseResult } from '../common/http-proxy.service';
import type { BffConfig } from '../config/env';

interface ReceiptBadgeSummary {
  hasSoftReceipt: boolean;
  receiptNumber: string | null;
}

interface EInvoiceBadgeSummary {
  einvoiceStatus: string | null;
  einvoiceNumber: string | null;
}

const EINVOICE_STATUS_PRIORITY: Readonly<Record<string, number>> = {
  ISSUED_CQT_GRANTED: 6,
  ISSUED: 5,
  ADJUSTED: 4,
  REPLACED: 4,
  PENDING_CQT: 3,
  SIGNING: 2,
  DRAFT: 1,
  REJECTED_CQT: 1,
  CANCELLED: 0,
};

export function isNestRouteMissing404(upstream: ProxyResponseResult): boolean {
  if (upstream.status !== 404) return false;
  const rec = asRecord(upstream.body);
  const errObj = asRecord(rec?.error);
  if (typeof errObj?.code === 'string') return false;
  const msg = typeof rec?.message === 'string' ? rec.message : '';
  return msg.startsWith('Cannot ') || rec?.error === 'Not Found';
}

export function normalizeRmaForwardBody(
  body: unknown,
  extraFields: Record<string, unknown> = {},
): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) return { ...extraFields };

  const out: Record<string, unknown> = { ...rec, ...extraFields };
  if (typeof out.type !== 'string' && typeof rec.rmaType === 'string' && rec.rmaType.trim()) {
    out.type = rec.rmaType.trim().toUpperCase();
  }
  const rawTracking =
    typeof rec.returnTrackingNumber === 'string'
      ? rec.returnTrackingNumber.trim()
      : typeof rec.returnTrackingCode === 'string'
        ? rec.returnTrackingCode.trim()
        : null;
  if (rawTracking) {
    out.returnTrackingNumber = rawTracking;
    if (out.returnTrackingCode === undefined) {
      out.returnTrackingCode = rawTracking;
    }
  } else if (rec.returnTrackingNumber === null) {
    out.returnTrackingNumber = null;
  }

  if (typeof rec.returnCarrierCode === 'string') {
    const trimmedCarrier = rec.returnCarrierCode.trim();
    out.returnCarrierCode = trimmedCarrier || null;
  } else if (rec.returnCarrierCode === null) {
    out.returnCarrierCode = null;
  }
  return out;
}

function extractItemsAndTotal(body: unknown): {
  items: Array<Record<string, unknown>>;
  total: number;
} {
  const root = asRecord(body);
  const dataVal = root ? root.data : body;
  if (Array.isArray(dataVal)) {
    const items = dataVal.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)));
    const meta = asRecord(root?.meta);
    const total = typeof meta?.total === 'number' ? meta.total : items.length;
    return { items, total };
  }
  const dataObj = asRecord(dataVal);
  const rawArr = Array.isArray(dataObj?.items) ? dataObj.items : [];
  const items = rawArr.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)));
  const meta = asRecord(root?.meta);
  const total =
    typeof dataObj?.total === 'number'
      ? dataObj.total
      : typeof meta?.total === 'number'
        ? meta.total
        : items.length;
  return { items, total };
}

function formatEinvoiceDisplayNumber(row: Record<string, unknown>): string | null {
  const num = typeof row.invoiceNumber === 'string' ? row.invoiceNumber.trim() : '';
  const sym = typeof row.symbol === 'string' ? row.symbol.trim() : '';
  if (sym && num) return `${sym}-${num}`;
  return num || null;
}

function pickPreferredEinvoice(
  current: EInvoiceBadgeSummary | undefined,
  candidateRow: Record<string, unknown>,
): EInvoiceBadgeSummary {
  const status = typeof candidateRow.status === 'string' ? candidateRow.status.trim() : '';
  const next: EInvoiceBadgeSummary = {
    einvoiceStatus: status || null,
    einvoiceNumber: formatEinvoiceDisplayNumber(candidateRow),
  };
  if (!current?.einvoiceStatus) return next;
  const curRank = EINVOICE_STATUS_PRIORITY[current.einvoiceStatus] ?? 0;
  const nextRank = EINVOICE_STATUS_PRIORITY[status] ?? 0;
  return nextRank >= curRank ? next : current;
}

function extractTargetOrderRecords(payload: unknown): Array<Record<string, unknown>> {
  const root = asRecord(payload);
  if (!root) return [];
  const dataVal = root.data;
  if (Array.isArray(dataVal)) {
    return dataVal.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)));
  }
  const dataObj = asRecord(dataVal);
  if (!dataObj) return [];
  if (Array.isArray(dataObj.items)) {
    return dataObj.items.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)));
  }
  if (typeof dataObj.orderCode === 'string' && dataObj.orderCode.trim()) {
    return [dataObj];
  }
  return [];
}

async function runBoundedParallel<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  for (let idx = 0; idx < items.length; idx += concurrency) {
    await Promise.all(items.slice(idx, idx + concurrency).map((item) => worker(item)));
  }
}

export async function enrichOrdersPayloadWithTaxBadges(
  payload: unknown,
  proxy: HttpProxyService,
  config: BffConfig,
  user: JwtAccessPayload,
  correlationId: string,
): Promise<unknown> {
  const orders = extractTargetOrderRecords(payload).filter((ord) => {
    const code = typeof ord.orderCode === 'string' ? ord.orderCode.trim() : '';
    return (
      code.length > 0 &&
      (ord.hasSoftReceipt === undefined || ord.einvoiceStatus === undefined)
    );
  });
  if (orders.length === 0) return payload;

  const extraHeaders: Record<string, string> = {
    'x-user-id': user.sub,
    'x-user-email': user.email,
    'x-actor-roles': user.roles.join(','),
    'x-internal-secret': config.internalServiceSecret,
  };
  const safeTaxGet = (url: string): Promise<ProxyResponseResult | null> =>
    Promise.resolve(
      proxy.request({
        method: 'GET',
        url,
        correlationId,
        timeoutMs: 3_500,
        extraHeaders,
      }),
    ).catch(() => null);

  const receiptsByCode = new Map<string, ReceiptBadgeSummary>();
  const einvoicesByCode = new Map<string, EInvoiceBadgeSummary>();
  let receiptsEndpointValid = false;
  let einvoicesEndpointValid = false;

  const fetchByOrderReceipt = async (code: string): Promise<void> => {
    const res = await safeTaxGet(
      `${config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(code)}`,
    );
    if (!res?.ok) return;
    const { items } = extractItemsAndTotal(res.body);
    const valid = items.filter(
      (r) => typeof r.receiptNumber === 'string' && typeof r.orderCode === 'string',
    );
    if (items.length === 0 || valid.length > 0) {
      receiptsEndpointValid = true;
      const first = valid[0];
      receiptsByCode.set(code.toUpperCase(), {
        hasSoftReceipt: valid.length > 0,
        receiptNumber: first && typeof first.receiptNumber === 'string' ? first.receiptNumber : null,
      });
    }
  };

  const fetchByOrderEinvoice = async (code: string): Promise<void> => {
    const res = await safeTaxGet(
      `${config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(code)}`,
    );
    if (!res?.ok) return;
    const { items } = extractItemsAndTotal(res.body);
    const valid = items.filter(
      (e) =>
        typeof e.orderCode === 'string' &&
        typeof e.status === 'string' &&
        (typeof e.symbol === 'string' || typeof e.invoiceKind === 'string' || 'invoiceNumber' in e),
    );
    if (items.length === 0 || valid.length > 0) {
      einvoicesEndpointValid = true;
      let summary: EInvoiceBadgeSummary | undefined;
      for (const row of valid) {
        summary = pickPreferredEinvoice(summary, row);
      }
      einvoicesByCode.set(
        code.toUpperCase(),
        summary ?? { einvoiceStatus: null, einvoiceNumber: null },
      );
    }
  };

  const uniqueCodes = Array.from(
    new Set(orders.map((o) => String(o.orderCode).trim())),
  );
  await runBoundedParallel(uniqueCodes, 8, async (code) => {
    await Promise.all([fetchByOrderReceipt(code), fetchByOrderEinvoice(code)]);
  });

  for (const ord of orders) {
    const codeKey = String(ord.orderCode).trim().toUpperCase();
    if (receiptsEndpointValid) {
      const recMatch = receiptsByCode.get(codeKey);
      if (ord.hasSoftReceipt === undefined) {
        ord.hasSoftReceipt = Boolean(recMatch?.hasSoftReceipt);
      }
      if (ord.receiptNumber === undefined) {
        ord.receiptNumber = recMatch?.receiptNumber ?? null;
      }
    }
    if (einvoicesEndpointValid) {
      const einvMatch = einvoicesByCode.get(codeKey);
      if (ord.einvoiceStatus === undefined) {
        ord.einvoiceStatus = einvMatch?.einvoiceStatus ?? null;
      }
      if (ord.einvoiceNumber === undefined) {
        ord.einvoiceNumber = einvMatch?.einvoiceNumber ?? null;
      }
    }
  }

  return payload;
}
