import { createHash } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  EInvoiceProvider,
  ErrorCode,
  validateTT78Xml,
} from '@atelier/contracts';
import { PaymentApiException } from '../../common/payment-api.exception';
import { buildVietnamEInvoicePdf } from '../../documents/tax-pdf.util';
import { buildTT78InvoiceXml } from '../tt78-xml.builder';
import type {
  EInvoiceProviderAdapter,
  EInvoiceProviderCancelRequest,
  EInvoiceProviderCancelResult,
  EInvoiceProviderIssueRequest,
  EInvoiceProviderIssueResult,
} from './einvoice-provider.interface';

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function buildValidatedTT78XmlAndPdf(params: {
  req: EInvoiceProviderIssueRequest;
  provider: EInvoiceProvider;
  cqtCode: string;
  lookupCode: string;
  sellerDigest: string;
  cqtDigest: string;
  signedXmlOverride?: string;
  invalidXmlHttpStatus?: HttpStatus;
  invalidXmlErrorCode?: ErrorCode;
  invalidXmlPrefix?: string;
}): { xmlContent: string; xmlSha256: string; pdfBuffer: Buffer } {
  const { req } = params;
  const xmlContent =
    params.signedXmlOverride?.trim() ||
    buildTT78InvoiceXml({
      invoiceKind: req.invoiceKind,
      formCode: req.formCode,
      symbol: req.symbol,
      invoiceNumber: req.invoiceNumber,
      issuedDate: req.issuedAtIso.slice(0, 10),
      paymentMethodLabel: req.paymentMethodLabel,
      seller: req.seller,
      buyer: req.buyer,
      items: req.items,
      subtotalBeforeVatVnd: req.subtotalBeforeVatVnd,
      discountTotalVnd: req.discountTotalVnd,
      shippingFeeBeforeVatVnd: req.shippingFeeBeforeVatVnd,
      vatRatePct: req.vatRatePct,
      vatAmountVnd: req.vatAmountVnd,
      grandTotalVnd: req.grandTotalVnd,
      amountInWordsVi: req.amountInWordsVi,
      cqtCode: params.cqtCode,
      lookupCode: params.lookupCode,
      signedAtIso: req.issuedAtIso,
      sellerCertDigestHex: params.sellerDigest,
      cqtCertDigestHex: params.cqtDigest,
      relatedInvoice: req.relatedInvoice ?? null,
    });

  const validation = validateTT78Xml(xmlContent, {
    invoiceKind: req.invoiceKind,
    requireCqtCode: true,
    requireSignatureBlock: true,
  });
  if (!validation.valid) {
    throw new PaymentApiException(
      params.invalidXmlHttpStatus ?? HttpStatus.INTERNAL_SERVER_ERROR,
      params.invalidXmlErrorCode ?? ErrorCode.INTERNAL_ERROR,
      `${params.invalidXmlPrefix ?? 'XML HĐĐT TT 78 sinh ra không vượt qua kiểm định cấu trúc'}: ${validation.errors.join(' | ')}`,
      { errors: validation.errors },
    );
  }

  const xmlSha256 = sha256Hex(xmlContent);
  const qrLookupUrl = `${req.storefrontPublicUrl}/don-hang/${encodeURIComponent(req.orderCode)}?einvoiceLookup=${encodeURIComponent(params.lookupCode)}&cqt=${encodeURIComponent(params.cqtCode)}`;

  const pdfBuffer = buildVietnamEInvoicePdf({
    invoiceKind: req.invoiceKind,
    formCode: req.formCode,
    symbol: req.symbol,
    invoiceNumber: req.invoiceNumber,
    issuedAtIso: req.issuedAtIso,
    orderCode: req.orderCode,
    cqtCode: params.cqtCode,
    lookupCode: params.lookupCode,
    provider: params.provider,
    sellerLegalName: req.seller.legalName,
    sellerTaxCode: req.seller.taxCode,
    sellerAddress: req.seller.address,
    sellerBankAccount: req.seller.bankAccount ?? null,
    buyerType: req.buyer.buyerType,
    buyerCompanyName: req.buyer.companyName ?? null,
    buyerFullName: req.buyer.fullName,
    buyerTaxCode: req.buyer.taxCode ?? null,
    buyerAddress: req.buyer.address,
    buyerEmail: req.buyer.email,
    paymentMethodLabel: req.paymentMethodLabel,
    subtotalBeforeVatVnd: req.subtotalBeforeVatVnd,
    discountTotalVnd: req.discountTotalVnd,
    shippingFeeBeforeVatVnd: req.shippingFeeBeforeVatVnd,
    vatRatePct: req.vatRatePct,
    vatAmountVnd: req.vatAmountVnd,
    grandTotalVnd: req.grandTotalVnd,
    amountInWordsVi: req.amountInWordsVi,
    parentRef: req.relatedInvoice
      ? {
          symbol: req.relatedInvoice.symbol,
          invoiceNumber: req.relatedInvoice.invoiceNumber,
          issuedDate: req.relatedInvoice.issuedDate,
          reason: req.relatedInvoice.note ?? null,
        }
      : null,
    qrLookupUrl,
    xmlSha256,
    items: req.items,
  });

  return { xmlContent, xmlSha256, pdfBuffer };
}

/**
 * Generates an official-format 34-character Vietnam Tax Authority (CQT) code:
 * `M1-26-` (6 chars) + 28 uppercase hex chars = 34 chars exact.
 */
export function buildSandboxCqtCode(
  symbol: string,
  invoiceNumber: string,
  year2: string,
  seed: string,
): string {
  const hash = sha256Hex(`CQT|${symbol}|${invoiceNumber}|${seed}`).toUpperCase();
  return `M1-${year2}-${hash.slice(0, 28)}`;
}

/**
 * Offline-safe `SANDBOX_LOCAL` Circular 78/2021/TT-BTC E-Invoice Adapter.
 * Generates genuine TT 78 XML (verified via `validateTT78Xml`), 34-char CQT code,
 * SHA-256 digest, lookup code, and formal Vietnamese GTGT `%PDF-1.4` with ISO/IEC 18004 QR.
 */
@Injectable()
export class SandboxLocalEInvoiceAdapter implements EInvoiceProviderAdapter {
  readonly providerName = EInvoiceProvider.SANDBOX_LOCAL;
  readonly isLiveConfigured = true;

  async issueAndSign(
    req: EInvoiceProviderIssueRequest,
  ): Promise<EInvoiceProviderIssueResult> {
    const year2 = req.issuedAtIso.slice(2, 4) || '26';
    const cqtCode = buildSandboxCqtCode(req.symbol, req.invoiceNumber, year2, req.einvoiceId);
    const lookupDigest = sha256Hex(`LOOKUP|${req.einvoiceId}|${cqtCode}`).toUpperCase();
    const lookupCode = `TV${year2}${lookupDigest.slice(0, 10)}`;
    const sellerDigest = sha256Hex(
      `SELLER_SIG|${req.seller.taxCode}|${req.symbol}|${req.invoiceNumber}|${req.grandTotalVnd}`,
    );
    const cqtDigest = sha256Hex(`CQT_SIG|${cqtCode}|${req.issuedAtIso}`);

    const { xmlContent, xmlSha256, pdfBuffer } = buildValidatedTT78XmlAndPdf({
      req,
      provider: this.providerName,
      cqtCode,
      lookupCode,
      sellerDigest,
      cqtDigest,
    });

    return {
      provider: this.providerName,
      providerInvoiceId: `SBX-${req.symbol}-${req.invoiceNumber}`,
      cqtCode,
      lookupCode,
      xmlContent,
      xmlSha256,
      pdfBuffer,
      cqtSignedAtIso: req.issuedAtIso,
      rawResponse: {
        mode: 'SANDBOX_LOCAL',
        tt78Validated: true,
        cqtCodeLength: cqtCode.length,
        lookupCode,
        xmlSha256,
      },
    };
  }

  async cancelWithForm04SS(
    req: EInvoiceProviderCancelRequest,
  ): Promise<EInvoiceProviderCancelResult> {
    const ackHash = sha256Hex(
      `04SS|${req.symbol}|${req.invoiceNumber}|${req.form04ssRef}|${req.cancelledAtIso}`,
    )
      .toUpperCase()
      .slice(0, 16);
    const ackCode = `TB04SS-${ackHash}`;
    return {
      provider: this.providerName,
      accepted: true,
      form04ssRef: req.form04ssRef,
      taxAuthorityAckCode: ackCode,
      rawResponse: {
        mode: 'SANDBOX_LOCAL',
        form: '04/SS-HDDT',
        form04ssRef: req.form04ssRef,
        taxAuthorityAckCode: ackCode,
        reason: req.reason,
        cancelledAt: req.cancelledAtIso,
      },
    };
  }
}
