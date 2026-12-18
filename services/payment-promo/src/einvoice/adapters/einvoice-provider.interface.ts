import type { EInvoiceKind, EInvoiceProvider } from '@atelier/contracts';
import type { TT78XmlLineItemInput, TT78XmlRelatedInvoiceInput } from '../tt78-xml.builder';

export interface EInvoiceProviderIssueRequest {
  einvoiceId: string;
  orderId: string;
  orderCode: string;
  invoiceKind: EInvoiceKind;
  formCode: string;
  symbol: string;
  invoiceNumber: string;
  issuedAtIso: string;
  paymentMethodLabel: string;
  seller: {
    legalName: string;
    taxCode: string;
    address: string;
    bankAccount?: string | null;
  };
  buyer: {
    buyerType: 'PERSONAL' | 'CORPORATE';
    companyName?: string | null;
    fullName: string;
    taxCode?: string | null;
    address: string;
    email: string;
  };
  items: TT78XmlLineItemInput[];
  subtotalBeforeVatVnd: number;
  discountTotalVnd: number;
  shippingFeeBeforeVatVnd: number;
  vatRatePct: number;
  vatAmountVnd: number;
  grandTotalVnd: number;
  amountInWordsVi: string;
  relatedInvoice?: TT78XmlRelatedInvoiceInput | null;
  storefrontPublicUrl: string;
}

export interface EInvoiceProviderIssueResult {
  provider: EInvoiceProvider;
  providerInvoiceId: string;
  cqtCode: string;
  lookupCode: string;
  xmlContent: string;
  xmlSha256: string;
  pdfBuffer: Buffer;
  cqtSignedAtIso: string;
  rawResponse: Record<string, unknown>;
}

export interface EInvoiceProviderCancelRequest {
  einvoiceId: string;
  providerInvoiceId: string | null;
  formCode: string;
  symbol: string;
  invoiceNumber: string;
  cqtCode: string | null;
  form04ssRef: string;
  reason: string;
  cancelledAtIso: string;
}

export interface EInvoiceProviderCancelResult {
  provider: EInvoiceProvider;
  accepted: boolean;
  form04ssRef: string;
  taxAuthorityAckCode: string;
  rawResponse: Record<string, unknown>;
}

export interface EInvoiceProviderAdapter {
  readonly providerName: EInvoiceProvider;
  readonly isLiveConfigured: boolean;
  issueAndSign(req: EInvoiceProviderIssueRequest): Promise<EInvoiceProviderIssueResult>;
  cancelWithForm04SS(req: EInvoiceProviderCancelRequest): Promise<EInvoiceProviderCancelResult>;
}
