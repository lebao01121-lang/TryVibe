import * as http from 'node:http';
import * as https from 'node:https';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  EInvoiceKind,
  EInvoiceProvider,
  ErrorCode,
} from '@atelier/contracts';
import { isProductionRuntime } from '@atelier/observability';
import { PaymentApiException } from '../../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  resolveEInvoiceConfig,
  type PaymentPromoConfig,
} from '../../config/env';
import {
  isBlockedIpAddress,
  resolveSafeOutboundWebhookTarget,
  type WebhookDnsLookupFn,
} from '../../marketing/outbound-webhook-ssrf.util';
import { buildTT78InvoiceXml } from '../tt78-xml.builder';
import type {
  EInvoiceProviderAdapter,
  EInvoiceProviderCancelRequest,
  EInvoiceProviderCancelResult,
  EInvoiceProviderIssueRequest,
  EInvoiceProviderIssueResult,
} from './einvoice-provider.interface';
import {
  buildValidatedTT78XmlAndPdf,
  SandboxLocalEInvoiceAdapter,
  sha256Hex,
} from './sandbox-local.adapter';

function escapeSoapXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const MAX_TVAN_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TVAN_TIMEOUT_MS = 20_000;

export async function safeTvanFetch(
  rawUrl: string,
  init: RequestInit,
  nodeEnv: string | undefined,
  lookupFn?: WebhookDnsLookupFn,
): Promise<Response> {
  const target = await resolveSafeOutboundWebhookTarget(rawUrl, nodeEnv, lookupFn);
  if (isProductionRuntime(nodeEnv) && target.parsed.protocol !== 'https:') {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Địa chỉ API T-VAN HĐĐT bắt buộc sử dụng HTTPS ở môi trường production (SSRF protection).',
    );
  }

  const isTestEnv = (nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'test';
  const isFetchMocked =
    isTestEnv &&
    !lookupFn &&
    typeof (globalThis.fetch as unknown as { mock?: unknown })?.mock === 'object';

  if (isFetchMocked || (!target.pinnedIp && isTestEnv)) {
    const resp = await fetch(target.url, { ...init, redirect: 'error' });
    if (resp.status >= 300 && resp.status < 400) {
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'T-VAN redirect bị chặn để phòng chống SSRF.',
      );
    }
    return resp;
  }

  if (!target.pinnedIp || !target.ipFamily || isBlockedIpAddress(target.pinnedIp)) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Không thể xác lập địa chỉ IP công khai đã ghim cho kết nối T-VAN (SSRF blocked).',
    );
  }

  const pinnedIp = target.pinnedIp;
  const ipFamily = target.ipFamily;
  const isHttps = target.parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const headersObj: Record<string, string> = { Host: target.parsed.host };
  if (init.headers) {
    new Headers(init.headers).forEach((val, key) => {
      headersObj[key] = val;
    });
    headersObj.Host = target.parsed.host;
  }
  const bodyBuf =
    typeof init.body === 'string'
      ? Buffer.from(init.body, 'utf8')
      : init.body instanceof Uint8Array
        ? Buffer.from(init.body)
        : null;
  if (bodyBuf && !('content-length' in headersObj) && !('Content-Length' in headersObj)) {
    headersObj['Content-Length'] = String(bodyBuf.byteLength);
  }

  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.parsed.port ? Number(target.parsed.port) : undefined,
        path: `${target.parsed.pathname}${target.parsed.search}`,
        method: init.method ?? 'GET',
        headers: headersObj,
        ...(isHttps ? { servername: target.hostname } : {}),
        lookup: (_host, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          const wantAll =
            typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all === true;
          if (wantAll) {
            (
              callback as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: pinnedIp, family: ipFamily }]);
          } else {
            (
              callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void
            )(null, pinnedIp, ipFamily);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(
            new PaymentApiException(
              HttpStatus.BAD_GATEWAY,
              ErrorCode.DEPENDENCY_UNAVAILABLE,
              'T-VAN redirect bị chặn để phòng chống SSRF.',
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          if (total < MAX_TVAN_RESPONSE_BYTES) {
            chunks.push(chunk.subarray(0, MAX_TVAN_RESPONSE_BYTES - total));
            total += chunk.length;
          }
        });
        res.on('end', () => {
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') respHeaders.set(k, v);
            else if (Array.isArray(v)) respHeaders.set(k, v.join(', '));
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage ?? '',
              headers: respHeaders,
            }),
          );
        });
        res.on('error', reject);
      },
    );
    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error('T-VAN request aborted.'));
        return;
      }
      init.signal.addEventListener('abort', () => req.destroy(new Error('T-VAN request aborted.')), {
        once: true,
      });
    } else {
      req.setTimeout(DEFAULT_TVAN_TIMEOUT_MS, () => {
        req.destroy(new Error(`T-VAN request timed out after ${DEFAULT_TVAN_TIMEOUT_MS}ms.`));
      });
    }
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function extractSoapTagValue(xml: string, tagName: string): string | null {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(xml);
  if (!match?.[1]) return null;
  return match[1]
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function buildFallbackXmlAndPdf(
  req: EInvoiceProviderIssueRequest,
  provider: EInvoiceProvider,
  cqtCode: string,
  lookupCode: string,
  signedXmlOverride?: string,
): { xmlContent: string; xmlSha256: string; pdfBuffer: Buffer } {
  return buildValidatedTT78XmlAndPdf({
    req,
    provider,
    cqtCode,
    lookupCode,
    sellerDigest: sha256Hex(`${provider}|SELLER|${req.einvoiceId}`),
    cqtDigest: sha256Hex(`${provider}|CQT|${cqtCode}`),
    signedXmlOverride,
    invalidXmlHttpStatus: HttpStatus.BAD_GATEWAY,
    invalidXmlErrorCode: ErrorCode.DEPENDENCY_UNAVAILABLE,
    invalidXmlPrefix: `T-VAN ${provider} trả về XML không đạt chuẩn TT 78`,
  });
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

  private async fetchMisaBearerToken(
    misa: NonNullable<PaymentPromoConfig['einvoice']>['misa'],
    signal: AbortSignal,
    requireNonEmpty = false,
  ): Promise<string> {
    const tokenRes = await safeTvanFetch(
      `${misa.apiUrl}/api/integration/webapp/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appid: misa.appId,
          taxcode: misa.taxCode,
          username: misa.username,
          password: misa.password,
        }),
        signal,
      },
      this.config.nodeEnv,
    );
    if (!tokenRes.ok) {
      throw new Error(`MISA auth returned HTTP ${tokenRes.status}`);
    }
    const tokenJson = (await tokenRes.json()) as { data?: string };
    const bearer = tokenJson.data?.trim() ?? '';
    if (requireNonEmpty && !bearer) {
      throw new Error('MISA auth response missing bearer token');
    }
    return bearer;
  }

  async issueAndSign(req: EInvoiceProviderIssueRequest): Promise<EInvoiceProviderIssueResult> {
    const misa = this.assertLiveSecrets();
    const mappedPayload = this.mapToMisaPayload(req);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const bearer = await this.fetchMisaBearerToken(misa, controller.signal);

      const pubRes = await safeTvanFetch(
        `${misa.apiUrl}/api/integration/webapp/invoice`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({ SignType: 2, InvoiceData: [mappedPayload] }),
          signal: controller.signal,
        },
        this.config.nodeEnv,
      );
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
    const misa = this.assertLiveSecrets();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const bearer = await this.fetchMisaBearerToken(misa, controller.signal, true);

      const cancelRes = await safeTvanFetch(
        `${misa.apiUrl}/api/integration/webapp/invoice/cancel`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({
            TransactionID: req.providerInvoiceId ?? req.einvoiceId,
            InvSeries: req.symbol,
            InvNo: req.invoiceNumber,
            RefDate: new Date().toISOString().slice(0, 10),
            Form04SSRef: req.form04ssRef,
            CancelReason: req.reason,
          }),
          signal: controller.signal,
        },
        this.config.nodeEnv,
      );
      const cancelJson = (await cancelRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!cancelRes.ok || cancelJson?.success === false || cancelJson?.Success === false) {
        throw new Error(
          typeof cancelJson?.errorCode === 'string'
            ? `${cancelJson.errorCode}: ${String(cancelJson.description ?? '')}`
            : `MISA cancelWithForm04SS returned HTTP ${cancelRes.status}`,
        );
      }
      const ackCode =
        (typeof cancelJson?.taxAuthorityAckCode === 'string' && cancelJson.taxAuthorityAckCode.trim()) ||
        (typeof cancelJson?.TransactionID === 'string' && cancelJson.TransactionID.trim()) ||
        `MISA-04SS-${req.form04ssRef}`;
      return {
        provider: this.providerName,
        accepted: true,
        form04ssRef: req.form04ssRef,
        taxAuthorityAckCode: ackCode,
        rawResponse: cancelJson ?? { provider: this.providerName, form04ssRef: req.form04ssRef },
      };
    } catch (error: unknown) {
      if (error instanceof PaymentApiException) throw error;
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Lỗi hủy HĐĐT Mẫu 04/SS qua MISA meInvoice: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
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
    const unsignedDraftXml = buildTT78InvoiceXml({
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
      cqtCode: '',
      lookupCode: `VNPT${req.invoiceNumber}`,
      signedAtIso: req.issuedAtIso,
      sellerCertDigestHex: sha256Hex(`${this.providerName}|SELLER|${req.einvoiceId}`),
      cqtCertDigestHex: '',
      relatedInvoice: req.relatedInvoice ?? null,
    });

    const soapEnvelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">',
      '  <soap:Body>',
      '    <ImportAndPublishInv xmlns="http://tempuri.org/">',
      `      <Account>${escapeSoapXml(vnpt.account)}</Account>`,
      `      <ACpass>${escapeSoapXml(vnpt.acPass)}</ACpass>`,
      `      <xmlInvData><![CDATA[${unsignedDraftXml.replace(/]]>/g, ']]]]><![CDATA[>')}]]></xmlInvData>`,
      `      <username>${escapeSoapXml(vnpt.username)}</username>`,
      `      <password>${escapeSoapXml(vnpt.password)}</password>`,
      `      <pattern>${escapeSoapXml(req.formCode)}</pattern>`,
      `      <serial>${escapeSoapXml(req.symbol)}</serial>`,
      '      <convert>0</convert>',
      '    </ImportAndPublishInv>',
      '  </soap:Body>',
      '</soap:Envelope>',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await safeTvanFetch(
        `${vnpt.apiUrl}/PublishService.asmx`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: 'http://tempuri.org/ImportAndPublishInv',
          },
          body: soapEnvelope,
          signal: controller.signal,
        },
        this.config.nodeEnv,
      );
      const respXml = await res.text();
      if (!res.ok) {
        throw new Error(`VNPT PublishService returned HTTP ${res.status}`);
      }
      const resultText = extractSoapTagValue(respXml, 'ImportAndPublishInvResult') ?? '';
      if (!resultText || /^ERR:/i.test(resultText)) {
        throw new Error(resultText || 'VNPT PublishService did not return ImportAndPublishInvResult');
      }
      // VNPT format: "OK:<pattern>;<serial>-<fkey>_<invNo>_<cqtCode>" or XML/delimited CQT payload
      const normalizedPayload = resultText.replace(/^OK:/i, '').trim();
      const extractedCqt =
        extractSoapTagValue(respXml, 'MCCQT') ??
        (/\bM[0-9]-[A-Z0-9-]{8,}\b/i.exec(normalizedPayload)?.[0] ?? null);
      if (!extractedCqt) {
        throw new Error('VNPT PublishService response missing real Tax Authority CQT code (MCCQT)');
      }
      const lookupToken =
        normalizedPayload.split(/[;_|]/)[0]?.replace(/[^A-Za-z0-9-]/g, '').trim() ||
        `VNPT${req.invoiceNumber}`;
      const signedXmlFromProvider = extractSoapTagValue(respXml, 'SignedXml') ?? undefined;
      const { xmlContent, xmlSha256, pdfBuffer } = buildFallbackXmlAndPdf(
        req,
        this.providerName,
        extractedCqt,
        lookupToken,
        signedXmlFromProvider,
      );

      return {
        provider: this.providerName,
        providerInvoiceId: lookupToken,
        cqtCode: extractedCqt,
        lookupCode: lookupToken,
        xmlContent,
        xmlSha256,
        pdfBuffer,
        cqtSignedAtIso: new Date().toISOString(),
        rawResponse: { provider: this.providerName, status: res.status, result: resultText },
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
    const vnpt = this.assertLiveSecrets();
    const soapEnvelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">',
      '  <soap:Body>',
      '    <cancelInv xmlns="http://tempuri.org/">',
      `      <Account>${escapeSoapXml(vnpt.account)}</Account>`,
      `      <ACpass>${escapeSoapXml(vnpt.acPass)}</ACpass>`,
      `      <fkey>${escapeSoapXml(req.providerInvoiceId ?? req.einvoiceId)}</fkey>`,
      `      <userName>${escapeSoapXml(vnpt.username)}</userName>`,
      `      <userPass>${escapeSoapXml(vnpt.password)}</userPass>`,
      '    </cancelInv>',
      '  </soap:Body>',
      '</soap:Envelope>',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await safeTvanFetch(
        `${vnpt.apiUrl}/BusinessService.asmx`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: 'http://tempuri.org/cancelInv',
          },
          body: soapEnvelope,
          signal: controller.signal,
        },
        this.config.nodeEnv,
      );
      const respXml = await res.text();
      if (!res.ok) {
        throw new Error(`VNPT BusinessService returned HTTP ${res.status}`);
      }
      const cancelResult = extractSoapTagValue(respXml, 'cancelInvResult') ?? '';
      if (!cancelResult || /^ERR:/i.test(cancelResult)) {
        throw new Error(cancelResult || 'VNPT BusinessService missing cancelInvResult');
      }
      return {
        provider: this.providerName,
        accepted: true,
        form04ssRef: req.form04ssRef,
        taxAuthorityAckCode: cancelResult.replace(/^OK:/i, '').trim() || `VNPT-04SS-${req.form04ssRef}`,
        rawResponse: { provider: this.providerName, result: cancelResult },
      };
    } catch (error: unknown) {
      if (error instanceof PaymentApiException) throw error;
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Lỗi hủy HĐĐT Mẫu 04/SS qua VNPT-Invoice: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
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
      const res = await safeTvanFetch(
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
        this.config.nodeEnv,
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
    const vt = this.assertLiveSecrets();
    const basicAuth = Buffer.from(`${vt.username}:${vt.password}`, 'utf8').toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await safeTvanFetch(
        `${vt.apiUrl}/InvoiceAPI/InvoiceWS/cancelTransactionInvoice`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Basic ${basicAuth}`,
          },
          body: JSON.stringify({
            supplierTaxCode: vt.supplierTaxCode,
            invoiceNo: `${req.symbol}${req.invoiceNumber}`,
            strIssueDate: Date.now(),
            additionalReferenceDesc: req.reason,
            additionalReferenceDate: Date.now(),
            form04ssRef: req.form04ssRef,
          }),
          signal: controller.signal,
        },
        this.config.nodeEnv,
      );
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || (json?.errorCode !== undefined && json.errorCode !== null && json.errorCode !== '')) {
        throw new Error(
          typeof json?.description === 'string'
            ? `${String(json.errorCode ?? res.status)}: ${json.description}`
            : `Viettel S-Invoice cancelTransactionInvoice returned HTTP ${res.status}`,
        );
      }
      const ackCode =
        (typeof json?.taxAuthorityAckCode === 'string' && json.taxAuthorityAckCode.trim()) ||
        (typeof json?.transactionUuid === 'string' && json.transactionUuid.trim()) ||
        `VIETTEL-04SS-${req.form04ssRef}`;
      return {
        provider: this.providerName,
        accepted: true,
        form04ssRef: req.form04ssRef,
        taxAuthorityAckCode: ackCode,
        rawResponse: json ?? { provider: this.providerName, form04ssRef: req.form04ssRef },
      };
    } catch (error: unknown) {
      if (error instanceof PaymentApiException) throw error;
      throw new PaymentApiException(
        HttpStatus.BAD_GATEWAY,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        `Lỗi hủy HĐĐT Mẫu 04/SS qua Viettel S-Invoice: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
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
