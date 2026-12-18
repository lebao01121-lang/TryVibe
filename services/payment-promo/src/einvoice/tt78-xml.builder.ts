import { EInvoiceKind, numberToVietnameseDongWords } from '@atelier/contracts';

export interface TT78XmlLineItemInput {
  lineNo: number;
  skuCode?: string | null;
  itemName: string;
  unitName: string;
  qty: number;
  unitPriceBeforeVatVnd: number;
  discountAllocatedVnd: number;
  lineSubtotalBeforeVatVnd: number;
  vatRatePct: number;
  vatAmountVnd: number;
  lineTotalVnd: number;
}

export interface TT78XmlRelatedInvoiceInput {
  formCode: string;
  symbol: string;
  invoiceNumber: string;
  issuedDate: string; // YYYY-MM-DD
  note?: string | null;
}

export interface TT78XmlBuildInput {
  invoiceKind: EInvoiceKind;
  formCode: string;
  symbol: string;
  invoiceNumber: string;
  issuedDate: string; // YYYY-MM-DD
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
  amountInWordsVi?: string;
  cqtCode: string;
  lookupCode: string;
  signedAtIso: string;
  sellerCertDigestHex: string;
  cqtCertDigestHex: string;
  relatedInvoice?: TT78XmlRelatedInvoiceInput | null;
}

function escapeXml(raw: string | number | null | undefined): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveInvoiceTitleVi(kind: EInvoiceKind): string {
  switch (kind) {
    case EInvoiceKind.ADJUSTMENT_DECREASE:
      return 'Hóa đơn giá trị gia tăng điều chỉnh giảm';
    case EInvoiceKind.ADJUSTMENT_INCREASE:
      return 'Hóa đơn giá trị gia tăng điều chỉnh tăng';
    case EInvoiceKind.REPLACEMENT:
      return 'Hóa đơn giá trị gia tăng thay thế';
    case EInvoiceKind.ORIGINAL:
    default:
      return 'Hóa đơn giá trị gia tăng';
  }
}

/**
 * Generates a fully compliant Circular 78/2021/TT-BTC Vietnamese VAT E-Invoice XML document.
 */
export function buildTT78InvoiceXml(input: TT78XmlBuildInput): string {
  const vatRateLabel = `${input.vatRatePct}%`;
  const amountWords =
    input.amountInWordsVi?.trim() || numberToVietnameseDongWords(input.grandTotalVnd);

  const relatedBlock =
    input.invoiceKind !== EInvoiceKind.ORIGINAL && input.relatedInvoice
      ? [
          '      <TTHDLQuan>',
          `        <TCHDon>${input.invoiceKind === EInvoiceKind.REPLACEMENT ? '1' : '2'}</TCHDon>`,
          '        <LHDCLQuan>1</LHDCLQuan>',
          `        <KHMSHDCLQuan>${escapeXml(input.relatedInvoice.formCode)}</KHMSHDCLQuan>`,
          `        <KHHDCLQuan>${escapeXml(input.relatedInvoice.symbol)}</KHHDCLQuan>`,
          `        <SHDCLQuan>${escapeXml(input.relatedInvoice.invoiceNumber)}</SHDCLQuan>`,
          `        <NLHDCLQuan>${escapeXml(input.relatedInvoice.issuedDate.slice(0, 10))}</NLHDCLQuan>`,
          `        <GChu>${escapeXml(input.relatedInvoice.note || 'Điều chỉnh/thay thế theo NĐ 123/2020/NĐ-CP')}</GChu>`,
          '      </TTHDLQuan>',
        ].join('\n')
      : '';

  const itemXmlBlocks: string[] = input.items.map((item) => {
    const lines = [
      '        <HHDVu>',
      '          <TChat>1</TChat>',
      `          <STT>${item.lineNo}</STT>`,
    ];
    if (item.skuCode) {
      lines.push(`          <MHHDVu>${escapeXml(item.skuCode)}</MHHDVu>`);
    }
    lines.push(
      `          <THHDVu>${escapeXml(item.itemName)}</THHDVu>`,
      `          <DVTinh>${escapeXml(item.unitName || 'Chiếc')}</DVTinh>`,
      `          <SLuong>${item.qty}</SLuong>`,
      `          <DGia>${Math.round(item.unitPriceBeforeVatVnd)}</DGia>`,
      `          <STCKhau>${Math.round(item.discountAllocatedVnd)}</STCKhau>`,
      `          <ThTien>${Math.round(item.lineSubtotalBeforeVatVnd)}</ThTien>`,
      `          <TSuat>${escapeXml(`${item.vatRatePct}%`)}</TSuat>`,
      `          <TThue>${Math.round(item.vatAmountVnd)}</TThue>`,
      '        </HHDVu>',
    );
    return lines.join('\n');
  });

  if (input.shippingFeeBeforeVatVnd !== 0) {
    const itemsVatSum = input.items.reduce((acc, l) => acc + Math.round(l.vatAmountVnd), 0);
    const shippingVat = Math.round(input.vatAmountVnd) - itemsVatSum;
    const shipLineNo = input.items.length + 1;
    itemXmlBlocks.push(
      [
        '        <HHDVu>',
        '          <TChat>1</TChat>',
        `          <STT>${shipLineNo}</STT>`,
        '          <MHHDVu>SHIPPING</MHHDVu>',
        '          <THHDVu>Phí vận chuyển / Giao hàng</THHDVu>',
        '          <DVTinh>Chuyến</DVTinh>',
        `          <SLuong>${input.shippingFeeBeforeVatVnd < 0 ? -1 : 1}</SLuong>`,
        `          <DGia>${Math.abs(Math.round(input.shippingFeeBeforeVatVnd))}</DGia>`,
        '          <STCKhau>0</STCKhau>',
        `          <ThTien>${Math.round(input.shippingFeeBeforeVatVnd)}</ThTien>`,
        `          <TSuat>${escapeXml(vatRateLabel)}</TSuat>`,
        `          <TThue>${shippingVat}</TThue>`,
        '        </HHDVu>',
      ].join('\n'),
    );
  }

  const buyerCompanyOrName =
    input.buyer.buyerType === 'CORPORATE' && input.buyer.companyName?.trim()
      ? input.buyer.companyName.trim()
      : input.buyer.fullName.trim() || 'Khách lẻ không lấy tên đơn vị';

  const buyerTaxLine =
    input.buyer.taxCode && input.buyer.taxCode.trim().length > 0
      ? `        <MST>${escapeXml(input.buyer.taxCode.trim())}</MST>\n`
      : '';

  const sellerBankLine =
    input.seller.bankAccount && input.seller.bankAccount.trim().length > 0
      ? `        <STKNHang>${escapeXml(input.seller.bankAccount.trim())}</STKNHang>\n`
      : '';

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<HDon>',
    '  <DLHDon Id="ID1">',
    '    <TTChung>',
    '      <PBan>2.0.1</PBan>',
    `      <THDon>${escapeXml(resolveInvoiceTitleVi(input.invoiceKind))}</THDon>`,
    `      <KHMSHDon>${escapeXml(input.formCode)}</KHMSHDon>`,
    `      <KHHDon>${escapeXml(input.symbol)}</KHHDon>`,
    `      <SHDon>${escapeXml(input.invoiceNumber)}</SHDon>`,
    `      <NLap>${escapeXml(input.issuedDate.slice(0, 10))}</NLap>`,
    '      <DVTTe>VND</DVTTe>',
    '      <TGia>1</TGia>',
    `      <HTTToan>${escapeXml(input.paymentMethodLabel || 'TM/CK')}</HTTToan>`,
    ...(relatedBlock ? [relatedBlock] : []),
    '      <TTKhac>',
    '        <TTin>',
    '          <TTruong>MaTraCuu</TTruong>',
    '          <KDLieu>string</KDLieu>',
    `          <DLieu>${escapeXml(input.lookupCode)}</DLieu>`,
    '        </TTin>',
    '      </TTKhac>',
    '    </TTChung>',
    '    <NDHDon>',
    '      <NBan>',
    `        <Ten>${escapeXml(input.seller.legalName)}</Ten>`,
    `        <MST>${escapeXml(input.seller.taxCode)}</MST>`,
    `        <DChi>${escapeXml(input.seller.address)}</DChi>`,
    `${sellerBankLine}      </NBan>`,
    '      <NMua>',
    `        <Ten>${escapeXml(buyerCompanyOrName)}</Ten>`,
    `        <HVTNMHang>${escapeXml(input.buyer.fullName || buyerCompanyOrName)}</HVTNMHang>`,
    `${buyerTaxLine}        <DChi>${escapeXml(input.buyer.address || 'Việt Nam')}</DChi>`,
    `        <DCTDTu>${escapeXml(input.buyer.email)}</DCTDTu>`,
    '      </NMua>',
    '      <DSHHDVu>',
    ...itemXmlBlocks,
    '      </DSHHDVu>',
    '      <TToan>',
    '        <THTTLTSuat>',
    '          <LTSuat>',
    `            <TSuat>${escapeXml(vatRateLabel)}</TSuat>`,
    `            <ThTien>${Math.round(input.subtotalBeforeVatVnd)}</ThTien>`,
    `            <TThue>${Math.round(input.vatAmountVnd)}</TThue>`,
    '          </LTSuat>',
    '        </THTTLTSuat>',
    `        <TgTCThue>${Math.round(input.subtotalBeforeVatVnd)}</TgTCThue>`,
    `        <TgTThue>${Math.round(input.vatAmountVnd)}</TgTThue>`,
    `        <TTCKTMai>${Math.round(input.discountTotalVnd)}</TTCKTMai>`,
    `        <TgTTTBSo>${Math.round(input.grandTotalVnd)}</TgTTTBSo>`,
    `        <TgTTTBChu>${escapeXml(amountWords)}</TgTTTBChu>`,
    '      </TToan>',
    '    </NDHDon>',
    '  </DLHDon>',
    `  <MCCQT>${escapeXml(input.cqtCode)}</MCCQT>`,
    '  <DSCKS>',
    '    <NBan>',
    '      <Signature Id="SellerSignature">',
    '        <SignedInfo>',
    `          <DigestValue>${escapeXml(input.sellerCertDigestHex)}</DigestValue>`,
    '        </SignedInfo>',
    `        <SigningTime>${escapeXml(input.signedAtIso)}</SigningTime>`,
    `        <Signer>${escapeXml(input.seller.legalName)}</Signer>`,
    '      </Signature>',
    '    </NBan>',
    '    <CQT>',
    '      <Signature Id="TaxAuthoritySignature">',
    '        <SignedInfo>',
    `          <DigestValue>${escapeXml(input.cqtCertDigestHex)}</DigestValue>`,
    '        </SignedInfo>',
    `        <SigningTime>${escapeXml(input.signedAtIso)}</SigningTime>`,
    '        <Signer>TỔNG CỤC THUẾ VIỆT NAM</Signer>',
    '      </Signature>',
    '    </CQT>',
    '  </DSCKS>',
    '</HDon>',
  ].join('\n');
}
