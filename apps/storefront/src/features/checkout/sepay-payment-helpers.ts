import { copyTextWithFallback, type OrderDTO } from '@atelier/contracts';

export { copyTextWithFallback };

export const PENDING_PAYMENT_STORAGE_KEY = 'atelier_pending_payment_v1';

export const DEFAULT_SEPAY_BANK_FALLBACK = {
  bankBin: '970422',
  bankCode: 'MB',
  bankName: 'MB Bank',
  accountNo: '0000000000',
  accountName: 'TRYVIBE FASHION STORE',
} as const;

export interface PendingPaymentBankInfo {
  bankBin?: string | null;
  bankCode?: string | null;
  bankName?: string | null;
  accountNo?: string | null;
  accountName?: string | null;
}

export interface PendingPaymentContext {
  orderId?: string;
  orderCode?: string;
  provider?: string;
  amountVnd?: number;
  sepayQrImageUrl?: string | null;
  qrDataUrl?: string | null;
  vietQrPayload?: string | null;
  transferContent?: string | null;
  providerMode?: string | null;
  expiresAt?: string | null;
  bankInfo?: PendingPaymentBankInfo | null;
  createdAt?: string;
}

export type ExtendedPaymentIntent = NonNullable<OrderDTO['paymentIntent']> & {
  qrDataUrl?: string | null;
  qrImageUrl?: string | null;
  qrSvgDataUrl?: string | null;
  rawQrSvgDataUrl?: string | null;
  rawQrPngDataUrl?: string | null;
  bankCode?: string | null;
  bankName?: string | null;
  bankBin?: string | null;
  accountNo?: string | null;
  accountName?: string | null;
};

export interface ResolvedSePayBankDetails {
  bankName: string;
  bankShortName: string;
  bankSubtitle: string | null;
  bankCode: string;
  bankBin: string;
  bankDisplay: string;
  accountNo: string;
  accountName: string;
}

type SePayBankSource =
  | (Partial<PendingPaymentBankInfo> & {
      bankInfo?: PendingPaymentBankInfo | null;
    })
  | null
  | undefined;

export function resolveSePayBankDetails(
  source: SePayBankSource,
): ResolvedSePayBankDetails {
  const bankInfo = source?.bankInfo ?? null;
  const rawBankName =
    bankInfo?.bankName?.trim() ||
    source?.bankName?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.bankName;
  const bankCode = (
    bankInfo?.bankCode?.trim() ||
    source?.bankCode?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.bankCode
  ).toUpperCase();
  const bankBin =
    bankInfo?.bankBin?.trim() ||
    source?.bankBin?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.bankBin;
  const accountNo =
    bankInfo?.accountNo?.trim() ||
    source?.accountNo?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.accountNo;
  const accountName = (
    bankInfo?.accountName?.trim() ||
    source?.accountName?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.accountName
  ).toUpperCase();

  const parenMatch = /^([^(]+?)\s*\(([^)]+)\)\s*$/.exec(rawBankName);
  const bankShortName = parenMatch?.[1]?.trim() || rawBankName;
  const rawParen = parenMatch?.[2]?.trim() || null;
  const bankSubtitle =
    rawParen &&
    rawParen.toUpperCase() !== bankCode &&
    !rawParen.includes(bankBin)
      ? rawParen
      : null;

  const metaParts: string[] = [];
  if (bankCode && !bankShortName.toUpperCase().includes(`(${bankCode})`)) {
    metaParts.push(bankCode);
  }
  if (bankBin && !bankShortName.includes(bankBin)) {
    metaParts.push(bankBin);
  }
  const bankDisplay =
    metaParts.length > 0
      ? `${bankShortName} (${metaParts.join(' · ')})`
      : bankShortName;

  return {
    bankName: rawBankName,
    bankShortName,
    bankSubtitle,
    bankCode,
    bankBin,
    bankDisplay,
    accountNo,
    accountName,
  };
}

export function buildSePayQrUrl(params: {
  accountNo: string;
  bankCode: string;
  amountVnd: number;
  transferContent: string;
}): string {
  const qs = new URLSearchParams({
    acc: params.accountNo,
    bank: params.bankCode,
    amount: String(Math.max(0, Math.round(params.amountVnd))),
    des: params.transferContent,
    template: 'compact',
  });
  return `https://qr.sepay.vn/img?${qs.toString()}`;
}

export function resolveSePayQrCandidates(
  intent: ExtendedPaymentIntent | null | undefined,
  bank: Pick<ResolvedSePayBankDetails, 'accountNo' | 'bankCode'>,
  amountVnd: number,
  transferContent: string,
): Array<{ url: string; source: 'SEPAY_CDN' | 'LOCAL_EMVCO' }> {
  const candidates: Array<{ url: string; source: 'SEPAY_CDN' | 'LOCAL_EMVCO' }> = [];
  const seen = new Set<string>();
  const push = (
    url: string | null | undefined,
    source: 'SEPAY_CDN' | 'LOCAL_EMVCO',
  ) => {
    const clean = url?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ url: clean, source });
  };

  if (intent?.sepayQrImageUrl?.trim()) {
    push(intent.sepayQrImageUrl, 'SEPAY_CDN');
  } else if (bank.accountNo && bank.bankCode) {
    push(
      buildSePayQrUrl({
        accountNo: bank.accountNo,
        bankCode: bank.bankCode,
        amountVnd,
        transferContent,
      }),
      'SEPAY_CDN',
    );
  }

  push(intent?.qrDataUrl, 'LOCAL_EMVCO');
  push(intent?.rawQrPngDataUrl, 'LOCAL_EMVCO');
  push(intent?.rawQrSvgDataUrl, 'LOCAL_EMVCO');
  push(intent?.vietQrImageUrl, 'LOCAL_EMVCO');
  push(intent?.qrSvgDataUrl, 'LOCAL_EMVCO');
  push(intent?.qrImageUrl, 'LOCAL_EMVCO');

  return candidates;
}

export function formatPaymentProviderLabel(
  provider: string | null | undefined,
): string {
  switch ((provider || '').toUpperCase()) {
    case 'VNPAY':
      return 'VNPay (ATM / QR / Thẻ Quốc tế)';
    case 'MOMO':
      return 'Ví điện tử MoMo';
    case 'VIETQR':
    case 'SEPAY':
      return 'Chuyển khoản QR tự động · SePay MB Bank';
    case 'PAYOS':
      return 'VietQR · PayOS';
    default:
      return provider || 'Cổng thanh toán TryVibe';
  }
}

export function isSePayProviderName(
  provider: string | null | undefined,
): boolean {
  const upper = (provider || '').toUpperCase();
  return upper === 'VIETQR' || upper === 'SEPAY';
}

export function readPendingPaymentStorage(): PendingPaymentContext | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_PAYMENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingPaymentContext;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearPendingPaymentStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_PAYMENT_STORAGE_KEY);
  } catch {
    // Ignore private-mode storage restrictions
  }
}
