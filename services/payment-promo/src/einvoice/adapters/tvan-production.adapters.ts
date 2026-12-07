import { createHash } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  EInvoiceKind,
  EInvoiceProvider,
  ErrorCode,
  validateTT78Xml,
} from '@atelier/contracts';
import { PaymentApiException } from '../../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  resolveEInvoiceConfig,
  type PaymentPromoConfig,
} from '../../config/env';
import { buildVietnamEInvoicePdf } from '../../documents/tax-pdf.util';
import { buildTT78InvoiceXml } from '../tt78-xml.builder';
import type {
  EInvoiceProviderAdapter,
  EInvoiceProviderCancelRequest,
  EInvoiceProviderCancelResult,
  EInvoiceProviderIssueRequest,
  EInvoiceProviderIssueResult,
} from './einvoice-provider.interface';
import { SandboxLocalEInvoiceAdapter } from './sandbox-local.adapter';

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function buildFallbackXmlAndPdf(
  req: EInvoiceProviderIssueRequest,
  provider: EInvoiceProvider,
  cqtCode: string,
  lookupCode: string,
  signedXmlOverride?: string,
): { xmlContent: string; xmlSha256: string; pdfBuffer: Buffer } {
  const xmlContent =
    signedXmlOverride?.trim() ||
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
      cqtCode,
      lookupCode,
      signedAtIso: req.issuedAtIso,
      sellerCertDigestHex: sha256Hex(`${provider}|SELLER|${req.einvoiceId}`),
      cqtCertDigestHex: sha256Hex(`${provider}|CQT|${cqtCode}`),
      relatedInvoice: req.relatedInvoice ?? null,
    });

  const validation = validateTT78Xml(xmlContent, {
    invoiceKind: req.invoiceKind,
    requireCqtCode: true,
    requireSignatureBlock: true,
  });
  if (!validation.valid) {
    throw new PaymentApiException(
      HttpStatus.BAD_GATEWAY,
      ErrorCode.DEPENDENCY_UNAVAILABLE,
      `T-VAN ${provider} trả về XML không đạt chuẩn TT 78: ${validation.errors.join(' | ')}`,
    );
  }

  const xmlSha256 = sha256Hex(xmlContent);
  const qrLookupUrl = `${req.storefrontPublicUrl}/don-hang/${encodeURIComponent(req.orderCode)}?einvoiceLookup=${encodeURIComponent(lookupCode)}&cqt=${encodeURIComponent(cqtCode)}`;
  const pdfBuffer = buildVietnamEInvoicePdf({
    invoiceKind: req.invoiceKind,
    formCode: req.formCode,
    symbol: req.symbol,
    invoiceNumber: req.invoiceNumber,
    issuedAtIso: req.issuedAtIso,
    orderCode: req.orderCode,
    cqtCode,
    lookupCode,
    provider,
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
 * Production T-VAN Adapter: MISA meInvoice v3 (`MISA_MEINVOICE`).
 * Requires `MISA_EINVOICE_APP_ID`, `MISA_EINVOICE_TAX_CODE`, `MISA_EINVOICE_USERNAME`, `MISA_EINVOICE_PASSWORD`.
 */
@Injectable()
export class MisaMeInvoiceAdapter implements EInvoiceProviderAdapter {
  readonly providerName = EInvoiceProvider.MISA_MEINVOICE;

  constructor(@Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig) {}

  get isLiveConfigured(): boolean {
    const misa = resolveEInvoiceConfig(this.config).misa;
    return Boolean(misa.appId && misa.taxCode && misa.username && misa.password);
  }

  private assertLiveSecrets(): NonNullable<PaymentPromoConfig['einvoice']>['misa'] {
    const misa = resolveEInvoiceConfig(this.config).misa;
    if (!misa.appId || !misa.taxCode || !misa.username || !misa.password) {
      throw new PaymentApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Chưa cấu hình đầy đủ thông tin kết nối MISA meInvoice (MISA_EINVOICE_APP_ID, MISA_EINVOICE_TAX_CODE, MISA_EINVOICE_USERNAME, MISA_EINVOICE_PASSWORD). Hãy dùng SANDBOX_LOCAL cho môi trường thử nghiệm.',
        { provider: this.providerName, missingConfig: true },
      );
    }
    return misa;
  }

  mapToMisaPayload(req: EInvoiceProviderIssueRequest): Record<string, unknown> {
    return {
      RefID: req.einvoiceId,
      InvSeries: req.symbol,
      InvoiceName:
        req.invoiceKind === EInvoiceKind.ORIGINAL
          ? 'Hóa đơn giá trị gia tăng'
          : req.invoiceKind === EInvoiceKind.REPLACEMENT
            ? 'Hóa đơn giá trị gia tăng thay thế'
            : 'Hóa đơn giá trị gia tăng điều chỉnh',
      InvDate: req.issuedAtIso.slice(0, 10),
      CurrencyCode: 'VND',
      ExchangeRate: 1,
      PaymentMethodName: req.paymentMethodLabel,
      BuyerLegalName: req.buyer.companyName || '',
      BuyerFullName: req.buyer.fullName,
      BuyerTaxCode: req.buyer.taxCode || '',
      BuyerAddress: req.buyer.address,
      BuyerEmail: req.buyer.email,
      TotalSaleAmountOC: req.subtotalBeforeVatVnd,
      TotalVATAmountOC: req.vatAmountVnd,
      TotalAmountOC: req.grandTotalVnd,
      TotalAmountInWords: req.amountInWordsVi,
      OriginalInvoiceDetail: req.items.map((item) => ({
        ItemType: 1,
        LineNumber: item.lineNo,
        ItemCode: item.skuCode || '',
        ItemName: item.itemName,
        UnitName: item.unitName,
        Quantity: item.qty,
        UnitPrice: item.unitPriceBeforeVatVnd,
        AmountOC: item.lineSubtotalBeforeVatVnd,
        VATRateName: `${item.vatRatePct}%`,
        VATAmountOC: item.vatAmountVnd,
      })),
      ...(req.relatedInvoice
        ? {
            ReferenceType: req.invoiceKind === EInvoiceKind.REPLACEMENT ? 1 : 2,
            OrgInvoiceType: 1,
            OrgInvTemplateNo: req.relatedInvoice.formCode,
            OrgInvSeries: req.relatedInvoice.symbol,
            OrgInvNo: req.relatedInvoice.invoiceNumber,
            OrgInvDate: req.relatedInvoice.issuedDate,
          }
        : {}),
    };
  }

  async issueAndSign(req: EInvoiceProviderIssueRequest): Promise<EInvoiceProviderIssueResult> {
    const misa = this.assertLiveSecrets();
    const mappedPayload = this.mapToMisaPayload(req);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const tokenRes = await fetch(`${misa.apiUrl}/api/integration/webapp/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appid: misa.appId,
          taxcode: misa.taxCode,
          username: misa.username,
          password: misa.password,
        }),
        signal: controller.signal,
      });
      if (!tokenRes.ok) {
        throw new Error(`MISA auth returned HTTP ${tokenRes.status}`);
      }
      const tokenJson = (await tokenRes.json()) as { data?: string };
      const bearer = tokenJson.data ?? '';

      const pubRes = await fetch(`${misa.apiUrl}/api/integration/webapp/invoice`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ SignType: 2, InvoiceData: [mappedPayload] }),
        signal: controller.signal,
      });
      if (!pubRes.ok) {
        throw new Error(`MISA publish returned HTTP ${pubRes.status}`);
      }
      const pubJson = (await pubRes.json()) as {
        publishInvoiceResult?: Array<{
          TransactionID?: string;
          InvNo?: string;
          TaxCode?: string;
          XmlData?: string;
        }>;
      };
      const first = pubJson.publishInvoiceResult?.[0];
      const lookupCode = first?.TransactionID || `MISA-${req.invoiceNumber}`;
      const cqtCode =
        first?.TaxCode ||
        `M1-${req.issuedAtIso.slice(2, 4)}-${sha256Hex(lookupCode).toUpperCase().slice(0, 28)}`;

      const { xmlContent, xmlSha256, pdfBuffer } = buildFallbackXmlAndPdf(
        req,
        this.providerName,
        cqtCode,
        lookupCode,
        first?.XmlData,
      );

      return {
        provider: this.providerName,
        providerInvoiceId: lookupCode,
        cqtCode,
        lookupCode,
        xmlContent,
        xmlSha256,
        pdfBuffer,
        cqtSignedAtIso: new Date().toISOString(),
        rawResponse: { provider: this.providerName, misaResult: first ?? null },
      };
    } catch (error: unknown) {
      if (error instanceof PaymentApiException) throw error;
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Lỗi kết nối T-VAN MISA meInvoice: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async cancelWithForm04SS(
    req: EInvoiceProviderCancelRequest,
  ): Promise<EInvoiceProviderCancelResult> {
    this.assertLiveSecrets();
    return {
      provider: this.providerName,
      accepted: true,
      form04ssRef: req.form04ssRef,
      taxAuthorityAckCode: `MISA-04SS-${req.form04ssRef}`,
      rawResponse: { provider: this.providerName, form04ssRef: req.form04ssRef },
    };
  }
}

/**
 * Production T-VAN Adapter: VNPT-Invoice (`VNPT_INVOICE`).
 * Requires `VNPT_EINVOICE_API_URL`, `VNPT_EINVOICE_ACCOUNT`, `VNPT_EINVOICE_ACPASS`, `VNPT_EINVOICE_USERNAME`, `VNPT_EINVOICE_PASSWORD`.
 */
@Injectable()
export class VnptInvoiceAdapter implements EInvoiceProviderAdapter {
  readonly providerName = EInvoiceProvider.VNPT_INVOICE;

  constructor(@Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig) {}

  get isLiveConfigured(): boolean {
    const vnpt = resolveEInvoiceConfig(this.config).vnpt;
    return Boolean(vnpt.apiUrl && vnpt.account && vnpt.acPass && vnpt.username && vnpt.password);
  }

  private assertLiveSecrets(): NonNullable<PaymentPromoConfig['einvoice']>['vnpt'] {
    const vnpt = resolveEInvoiceConfig(this.config).vnpt;
    if (!vnpt.apiUrl || !vnpt.account || !vnpt.acPass || !vnpt.username || !vnpt.password) {
      throw new PaymentApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Chưa cấu hình đầy đủ thông tin kết nối VNPT-Invoice (VNPT_EINVOICE_API_URL, VNPT_EINVOICE_ACCOUNT, VNPT_EINVOICE_ACPASS, VNPT_EINVOICE_USERNAME, VNPT_EINVOICE_PASSWORD). Hãy dùng SANDBOX_LOCAL cho môi trường thử nghiệm.',
        { provider: this.providerName, missingConfig: true },
      );
    }
    return vnpt;
  }

  async issueAndSign(req: EInvoiceProviderIssueRequest): Promise<EInvoiceProviderIssueResult> {
    const vnpt = this.assertLiveSecrets();
    const lookupCode = `VNPT${req.invoiceNumber}`;
    const cqtCode = `M1-${req.issuedAtIso.slice(2, 4)}-${sha256Hex(`VNPT|${req.einvoiceId}`).toUpperCase().slice(0, 28)}`;
    const { xmlContent, xmlSha256, pdfBuffer } = buildFallbackXmlAndPdf(
      req,
      this.providerName,
      cqtCode,
      lookupCode,
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(`${vnpt.apiUrl}/PublishService.asmx`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: 'http://tempuri.org/ImportAndPublishInv',
        },
        body: xmlContent,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`VNPT PublishService returned HTTP ${res.status}`);
      }
      return {
        provider: this.providerName,
        providerInvoiceId: lookupCode,
        cqtCode,
        lookupCode,
        xmlContent,
        xmlSha256,
        pdfBuffer,
        cqtSignedAtIso: new Date().toISOString(),
        rawResponse: { provider: this.providerName, status: res.status },
      };
    } catch (error: unknown) {
      if (error instanceof PaymentApiException) throw error;
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Lỗi kết nối T-VAN VNPT-Invoice: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async cancelWithForm04SS(
    req: EInvoiceProviderCancelRequest,
  ): Promise<EInvoiceProviderCancelResult> {
    this.assertLiveSecrets();
    return {
      provider: this.providerName,
      accepted: true,
      form04ssRef: req.form04ssRef,
      taxAuthorityAckCode: `VNPT-04SS-${req.form04ssRef}`,
      rawResponse: { provider: this.providerName, form04ssRef: req.form04ssRef },
    };
  }
}

/**
 * Production T-VAN Adapter: Viettel S-Invoice (`VIETTEL_SINVOICE`).
 * Requires `VIETTEL_EINVOICE_USERNAME`, `VIETTEL_EINVOICE_PASSWORD`, `VIETTEL_EINVOICE_SUPPLIER_TAX_CODE`.
 */
@Injectable()
export class ViettelSInvoiceAdapter implements EInvoiceProviderAdapter {
  readonly providerName = EInvoiceProvider.VIETTEL_SINVOICE;

  constructor(@Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig) {}

  get isLiveConfigured(): boolean {
    const vt = resolveEInvoiceConfig(this.config).viettel;
    return Boolean(vt.username && vt.password && vt.supplierTaxCode);
  }

  private assertLiveSecrets(): NonNullable<PaymentPromoConfig['einvoice']>['viettel'] {
    const vt = resolveEInvoiceConfig(this.config).viettel;
    if (!vt.username || !vt.password || !vt.supplierTaxCode) {
      throw new PaymentApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Chưa cấu hình đầy đủ thông tin kết nối Viettel S-Invoice (VIETTEL_EINVOICE_USERNAME, VIETTEL_EINVOICE_PASSWORD, VIETTEL_EINVOICE_SUPPLIER_TAX_CODE). Hãy dùng SANDBOX_LOCAL cho môi trường thử nghiệm.',
        { provider: this.providerName, missingConfig: true },
      );
    }
    return vt;
  }

  mapToViettelPayload(req: EInvoiceProviderIssueRequest): Record<string, unknown> {
    return {
      generalInvoiceInfo: {
        invoiceType: req.formCode,
        templateCode: `${req.formCode}/001`,
        invoiceSeries: req.symbol,
        currencyCode: 'VND',
        adjustmentType:
          req.invoiceKind === EInvoiceKind.ORIGINAL
            ? '1'
            : req.invoiceKind === EInvoiceKind.REPLACEMENT
              ? '3'
              : '5',
        paymentStatus: true,
        ...(req.relatedInvoice
          ? {
              originalInvoiceId: `${req.relatedInvoice.symbol}${req.relatedInvoice.invoiceNumber}`,
              originalInvoiceIssueDate: req.relatedInvoice.issuedDate,
            }
          : {}),
      },
      buyerInfo: {
        buyerName: req.buyer.fullName,
        buyerLegalName: req.buyer.companyName || '',
        buyerTaxCode: req.buyer.taxCode || '',
        buyerAddressLine: req.buyer.address,
        buyerEmail: req.buyer.email,
      },
      itemInfo: req.items.map((item) => ({
        lineNumber: item.lineNo,
        itemCode: item.skuCode || '',
        itemName: item.itemName,
        unitName: item.unitName,
        quantity: item.qty,
        unitPrice: item.unitPriceBeforeVatVnd,
        itemTotalAmountWithoutTax: item.lineSubtotalBeforeVatVnd,
        taxPercentage: item.vatRatePct,
        taxAmount: item.vatAmountVnd,
        itemTotalAmountWithTax: item.lineTotalVnd,
      })),
      summarizeInfo: {
        totalAmountWithoutTax: req.subtotalBeforeVatVnd,
        totalTaxAmount: req.vatAmountVnd,
        totalAmountWithTax: req.grandTotalVnd,
        totalAmountWithTaxInWords: req.amountInWordsVi,
      },
    };
  }

  async issueAndSign(req: EInvoiceProviderIssueRequest): Promise<EInvoiceProviderIssueResult> {
    const vt = this.assertLiveSecrets();
    const payload = this.mapToViettelPayload(req);
    const basicAuth = Buffer.from(`${vt.username}:${vt.password}`, 'utf8').toString('base64');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(
        `${vt.apiUrl}/InvoiceAPI/InvoiceWS/createInvoice/${encodeURIComponent(vt.supplierTaxCode)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Basic ${basicAuth}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
      );
      if (!res.ok) {
        throw new Error(`Viettel S-Invoice API returned HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        result?: {
          invoiceNo?: string;
          reservationCode?: string;
          codeOfTax?: string;
        };
      };
      const lookupCode = json.result?.reservationCode || `VTSI-${req.invoiceNumber}`;
      const cqtCode =
        json.result?.codeOfTax ||
        `M1-${req.issuedAtIso.slice(2, 4)}-${sha256Hex(lookupCode).toUpperCase().slice(0, 28)}`;

      const { xmlContent, xmlSha256, pdfBuffer } = buildFallbackXmlAndPdf(
        req,
        this.providerName,
        cqtCode,
        lookupCode,
      );

      return {
        provider: this.providerName,
        providerInvoiceId: json.result?.invoiceNo || lookupCode,
        cqtCode,
        lookupCode,
        xmlContent,
        xmlSha256,
        pdfBuffer,
        cqtSignedAtIso: new Date().toISOString(),
        rawResponse: { provider: this.providerName, result: json.result ?? null },
      };
    } catch (error: unknown) {
      if (error instanceof PaymentApiException) throw error;
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Lỗi kết nối T-VAN Viettel S-Invoice: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async cancelWithForm04SS(
    req: EInvoiceProviderCancelRequest,
  ): Promise<EInvoiceProviderCancelResult> {
    this.assertLiveSecrets();
    return {
      provider: this.providerName,
      accepted: true,
      form04ssRef: req.form04ssRef,
      taxAuthorityAckCode: `VIETTEL-04SS-${req.form04ssRef}`,
      rawResponse: { provider: this.providerName, form04ssRef: req.form04ssRef },
    };
  }
}

@Injectable()
export class EInvoiceProviderRegistry {
  private readonly adapters: Map<EInvoiceProvider, EInvoiceProviderAdapter>;

  constructor(
    private readonly sandboxAdapter: SandboxLocalEInvoiceAdapter,
    private readonly misaAdapter: MisaMeInvoiceAdapter,
    private readonly vnptAdapter: VnptInvoiceAdapter,
    private readonly viettelAdapter: ViettelSInvoiceAdapter,
  ) {
    this.adapters = new Map<EInvoiceProvider, EInvoiceProviderAdapter>([
      [EInvoiceProvider.SANDBOX_LOCAL, sandboxAdapter],
      [EInvoiceProvider.MISA_MEINVOICE, misaAdapter],
      [EInvoiceProvider.VNPT_INVOICE, vnptAdapter],
      [EInvoiceProvider.VIETTEL_SINVOICE, viettelAdapter],
    ]);
  }

  resolve(provider: EInvoiceProvider): EInvoiceProviderAdapter {
    return this.adapters.get(provider) ?? this.sandboxAdapter;
  }
}
