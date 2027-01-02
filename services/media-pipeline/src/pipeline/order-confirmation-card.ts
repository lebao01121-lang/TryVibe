import sharp from 'sharp';
import { escapeXml } from '@atelier/contracts';
import { encodeIsoQrMatrix, renderQrSvgPath, type QrMatrix } from './qr-encoder';

export const ORDER_CONFIRMATION_CARD_WIDTH = 960;
export const ORDER_CONFIRMATION_CARD_HEIGHT = 1280;
export const ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS = 5;

export interface OrderConfirmationCardLineItem {
  skuCode?: string | null;
  productName: string;
  colorName?: string | null;
  sizeCode?: string | null;
  qty: number;
  unitPriceVnd: number;
}

export interface OrderConfirmationCardInput {
  orderCode: string;
  orderType?: 'RESERVE_IN_STORE' | 'STANDARD_ORDER' | string | null;
  customerName?: string | null;
  maskedCustomerPhone?: string | null;
  statusLabelVi?: string | null;
  paymentMethodLabelVi?: string | null;
  pickupWarehouseName?: string | null;
  pickupWarehouseCode?: string | null;
  pickupAddressVi?: string | null;
  items: OrderConfirmationCardLineItem[];
  grandTotalVnd: number;
  depositRequiredVnd?: number | null;
  reservationExpiresAt?: string | null;
  trackingUrl?: string | null;
  receiptNumber?: string | null;
  createdAt?: string | null;
}

export interface OrderConfirmationCardSvgBuildResult {
  svg: string;
  qrMatrix: QrMatrix;
  qrTargetUrl: string;
  visibleItems: OrderConfirmationCardLineItem[];
  overflowItemCount: number;
  depositDisplayText: string;
  grandTotalDisplayText: string;
}

export interface OrderConfirmationCardRenderResult {
  buffer: Buffer;
  pngBase64: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  sizeBytes: number;
  qrVersion: number;
  qrMatrixSize: number;
  qrTargetUrl: string;
}

function formatNumberVi(amount: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(amount) ? amount : 0));
  return safe.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatVndCurrency(amount: number): string {
  return `${formatNumberVi(amount)} VNĐ`;
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function wrapText(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return [];
  }
  const words = normalized.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!word) continue;
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= maxCharsPerLine) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) {
        break;
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === 0) {
    return [];
  }
  const lastIdx = lines.length - 1;
  if (lines[lastIdx].length > maxCharsPerLine) {
    lines[lastIdx] = `${lines[lastIdx].slice(0, Math.max(1, maxCharsPerLine - 1))}…`;
  }
  return lines;
}

function formatExpiryVi(rawIso: string | null | undefined): string | null {
  if (!rawIso || !rawIso.trim()) {
    return null;
  }
  const trimmed = rawIso.trim();
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return truncateText(trimmed, 42);
  }
  try {
    const formatter = new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${formatter.format(parsed)} (GMT+7)`;
  } catch {
    return parsed.toISOString().replace('T', ' ').slice(0, 16);
  }
}

function resolveQrTargetUrl(orderCode: string, trackingUrl?: string | null): string {
  const trimmed = trackingUrl?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed;
  }
  return `/tra-cuu-don-hang?code=${encodeURIComponent(orderCode.trim() || 'ORDER')}`;
}

/**
 * Pure SVG builder for the 960x1280 Quiet Luxury Order Confirmation Card (`0 MB VRAM`, pure CPU).
 * Reuses the exact TryVibe palette (`#FBF7EF` / `#1C1410` / `#B08A4A`) and ISO/IEC 18004 QR encoder.
 */
export function buildOrderConfirmationCardSvg(
  input: OrderConfirmationCardInput,
): OrderConfirmationCardSvgBuildResult {
  const W = ORDER_CONFIRMATION_CARD_WIDTH;
  const H = ORDER_CONFIRMATION_CARD_HEIGHT;

  const orderCodeClean = truncateText(input.orderCode || 'ORD-TRYVIBE', 42);
  const isReservation =
    (input.orderType ?? '').toString().trim().toUpperCase() === 'RESERVE_IN_STORE' ||
    Boolean(input.pickupWarehouseName?.trim());

  const customerNameClean = truncateText(input.customerName?.trim() || 'Quý khách TryVibe', 34);
  const maskedPhoneClean = input.maskedCustomerPhone?.trim()
    ? truncateText(input.maskedCustomerPhone.trim(), 24)
    : null;
  const statusLabelClean = truncateText(
    input.statusLabelVi?.trim() ||
      (isReservation ? 'Đang giữ hàng tại Showroom' : 'Đã xác nhận đơn hàng'),
    44,
  );
  const paymentMethodClean = truncateText(
    input.paymentMethodLabelVi?.trim() ||
      (isReservation ? 'Đặt giữ tại Showroom (0 VNĐ)' : 'Thanh toán đơn hàng'),
    46,
  );

  const normalizedItems = (Array.isArray(input.items) ? input.items : []).map((item) => ({
    skuCode: item.skuCode?.trim() || null,
    productName: item.productName?.trim() || 'Sản phẩm TryVibe',
    colorName: item.colorName?.trim() || null,
    sizeCode: item.sizeCode?.trim() || null,
    qty: Math.max(1, Math.round(Number.isFinite(item.qty) ? item.qty : 1)),
    unitPriceVnd: Math.max(0, Math.round(Number.isFinite(item.unitPriceVnd) ? item.unitPriceVnd : 0)),
  }));

  const visibleItems = normalizedItems.slice(0, ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS);
  const overflowItemCount = Math.max(
    0,
    normalizedItems.length - ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS,
  );

  const safeGrandTotal = Math.max(
    0,
    Math.round(Number.isFinite(input.grandTotalVnd) ? input.grandTotalVnd : 0),
  );
  const safeDeposit = Math.max(
    0,
    Math.round(
      input.depositRequiredVnd !== undefined &&
        input.depositRequiredVnd !== null &&
        Number.isFinite(input.depositRequiredVnd)
        ? input.depositRequiredVnd
        : 0,
    ),
  );

  const grandTotalDisplayText = formatVndCurrency(safeGrandTotal);
  const depositDisplayText = `Số tiền đặt trước: ${formatNumberVi(safeDeposit)} VNĐ`;
  const formattedExpiry = formatExpiryVi(input.reservationExpiresAt);
  const qrTargetUrl = resolveQrTargetUrl(orderCodeClean, input.trackingUrl);

  const qrMatrix = encodeIsoQrMatrix(qrTargetUrl);
  const qrSizePx = 212;
  const qrX = 104;
  const qrY = 949;
  const qrSvg = renderQrSvgPath(qrMatrix, {
    x: qrX,
    y: qrY,
    pixelSize: qrSizePx,
    quietZoneModules: 4,
    darkColor: '#1C1410',
    lightColor: '#FFFFFF',
  });

  // Showroom / Fulfillment block
  const branchNameRaw = input.pickupWarehouseName?.trim() || 'Showroom TryVibe';
  const branchCodeTag = input.pickupWarehouseCode?.trim()
    ? ` (${input.pickupWarehouseCode.trim().toUpperCase()})`
    : '';
  const branchHeaderLine = truncateText(`${branchNameRaw}${branchCodeTag}`, 56);
  const branchAddressLines = input.pickupAddressVi?.trim()
    ? wrapText(input.pickupAddressVi.trim(), 66, 2)
    : [];

  const fulfillmentBlockSvg = isReservation
    ? `
      <!-- Showroom Pickup Block (RESERVE_IN_STORE) -->
      <rect x="76" y="274" width="808" height="118" rx="10" fill="#FFFFFF" stroke="#B08A4A" stroke-width="1.5" />
      <rect x="76" y="274" width="8" height="118" rx="4" fill="#B08A4A" />
      <text x="104" y="301" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" letter-spacing="2" fill="#8A672C">SHOWROOM GIỮ HÀNG &amp; NHẬN TRỰC TIẾP</text>
      <text x="104" y="330" font-family="Georgia, 'Times New Roman', serif" font-size="21" font-weight="700" fill="#1C1410">${escapeXml(branchHeaderLine)}</text>
      ${
        branchAddressLines.length > 0
          ? branchAddressLines
              .map(
                (line, idx) =>
                  `<text x="104" y="${356 + idx * 21}" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="#4E3E32">${escapeXml(line)}</text>`,
              )
              .join('\n')
          : `<text x="104" y="356" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="#4E3E32">${escapeXml(statusLabelClean)}</text>`
      }
    `
    : `
      <!-- Standard Order Fulfillment Block -->
      <rect x="76" y="274" width="808" height="118" rx="10" fill="#FFFFFF" stroke="#D8C49E" stroke-width="1.5" />
      <rect x="76" y="274" width="8" height="118" rx="4" fill="#1C1410" />
      <text x="104" y="301" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" letter-spacing="2" fill="#8A672C">TRẠNG THÁI &amp; PHƯƠNG THỨC THANH TOÁN</text>
      <text x="104" y="332" font-family="Georgia, 'Times New Roman', serif" font-size="21" font-weight="700" fill="#1C1410">${escapeXml(statusLabelClean)}</text>
      <text x="104" y="362" font-family="Arial, Helvetica, sans-serif" font-size="16" fill="#4E3E32">${escapeXml(paymentMethodClean)}</text>
    `;

  // Line items table rows (max 5 visible rows + overflow indicator)
  const itemRowStartY = 478;
  const itemRowHeight = 46;
  const itemRowsSvg = visibleItems
    .map((item, idx) => {
      const y = itemRowStartY + idx * itemRowHeight;
      const bgFill = idx % 2 === 0 ? '#FFFFFF' : '#F8F2E7';
      const variantLabel = [item.colorName, item.sizeCode].filter(Boolean).join(' · ') || '—';
      const lineTotal = formatVndCurrency(item.unitPriceVnd * item.qty);
      const nameText = truncateText(item.productName, 34);
      const skuSubtext = item.skuCode ? truncateText(item.skuCode, 28) : null;

      return `
        <rect x="76" y="${y}" width="808" height="${itemRowHeight}" fill="${bgFill}" />
        <line x1="76" y1="${y + itemRowHeight}" x2="884" y2="${y + itemRowHeight}" stroke="#E6DAC4" stroke-width="1" />
        <text x="94" y="${skuSubtext ? y + 20 : y + 28}" font-family="Arial, Helvetica, sans-serif" font-size="16" font-weight="700" fill="#1C1410">${escapeXml(nameText)}</text>
        ${
          skuSubtext
            ? `<text x="94" y="${y + 38}" font-family="'Courier New', monospace" font-size="12" fill="#7A634C">SKU: ${escapeXml(skuSubtext)}</text>`
            : ''
        }
        <text x="514" y="${y + 28}" font-family="Arial, Helvetica, sans-serif" font-size="14" fill="#4E3E32">${escapeXml(truncateText(variantLabel, 19))}</text>
        <text x="688" y="${y + 28}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="15" font-weight="700" fill="#1C1410">x${item.qty}</text>
        <text x="866" y="${y + 28}" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="15" font-weight="700" fill="#1C1410">${escapeXml(lineTotal)}</text>
      `;
    })
    .join('\n');

  const overflowBannerSvg =
    overflowItemCount > 0
      ? `
        <rect x="76" y="${itemRowStartY + ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS * itemRowHeight + 6}" width="808" height="30" rx="6" fill="#F2E7D3" />
        <text x="${W / 2}" y="${itemRowStartY + ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS * itemRowHeight + 26}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" fill="#8A672C">+${overflowItemCount} sản phẩm khác trong đơn hàng (quét mã QR để xem đầy đủ)</text>
      `
      : '';

  const expiryOrNoteSvg = formattedExpiry
    ? `
      <text x="102" y="894" font-family="Arial, Helvetica, sans-serif" font-size="15" font-weight="700" fill="#7A2E2E">Hạn giữ hàng tại Showroom: ${escapeXml(formattedExpiry)}</text>
    `
    : input.receiptNumber?.trim()
      ? `
        <text x="102" y="894" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="#4E3E32">Biên lai điện tử: ${escapeXml(truncateText(input.receiptNumber.trim(), 48))}</text>
      `
      : `
        <text x="102" y="894" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="#4E3E32">${escapeXml(paymentMethodClean)}</text>
      `;

  const qrGuidanceLines = isReservation
    ? wrapText(
        'Xuất trình mã đơn hàng hoặc mã QR này tại quầy Showroom để thử đồ trực tiếp và thanh toán sau khi hài lòng.',
        46,
        3,
      )
    : wrapText(
        'Quét mã QR bằng camera điện thoại để theo dõi trạng thái xử lý, biên lai và vận chuyển thời gian thực.',
        46,
        3,
      );

  const qrGuidanceSvg = qrGuidanceLines
    .map(
      (line, idx) =>
        `<text x="344" y="${1066 + idx * 24}" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="#DFD1BC">${escapeXml(line)}</text>`,
    )
    .join('\n');

  const displayUrlShort = truncateText(qrTargetUrl, 48);

  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
      <!-- Outer Espresso Frame -->
      <rect x="0" y="0" width="${W}" height="${H}" fill="#1C1410" />
      <!-- Warm Ivory Quiet Luxury Canvas -->
      <rect x="24" y="24" width="${W - 48}" height="${H - 48}" rx="14" fill="#FBF7EF" />
      <!-- Double Antique Brass Accent Frame -->
      <rect x="38" y="38" width="${W - 76}" height="${H - 76}" rx="10" fill="none" stroke="#B08A4A" stroke-width="2.5" />
      <rect x="46" y="46" width="${W - 92}" height="${H - 92}" rx="8" fill="none" stroke="#B08A4A" stroke-width="1" stroke-opacity="0.55" />

      <!-- Header Brand -->
      <text x="${W / 2}" y="96" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="28" font-weight="700" letter-spacing="6" fill="#8A672C">TRYVIBE FASHION STORE</text>
      <line x1="210" y1="112" x2="452" y2="112" stroke="#D8C49E" stroke-width="1.2" />
      <polygon points="480,106 487,112 480,118 473,112" fill="#B08A4A" />
      <line x1="508" y1="112" x2="750" y2="112" stroke="#D8C49E" stroke-width="1.2" />

      <!-- Success Badge Pill -->
      <rect x="148" y="128" width="664" height="48" rx="24" fill="#1C1410" />
      <rect x="152" y="132" width="656" height="40" rx="20" fill="none" stroke="#B08A4A" stroke-width="1.5" />
      <text x="${W / 2}" y="159" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" letter-spacing="2" fill="#F3DFB6">THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG</text>

      <!-- Order Code & Customer Metadata Row -->
      <rect x="76" y="192" width="808" height="66" rx="10" fill="#F4ECE0" stroke="#D8C49E" stroke-width="1.2" />
      <text x="98" y="216" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" letter-spacing="1.5" fill="#7A634C">MÃ ĐƠN HÀNG</text>
      <text x="98" y="246" font-family="'Courier New', monospace" font-size="25" font-weight="700" letter-spacing="1" fill="#1C1410">${escapeXml(orderCodeClean)}</text>
      <text x="862" y="220" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="17" font-weight="700" fill="#1C1410">${escapeXml(customerNameClean)}</text>
      <text x="862" y="244" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="14" fill="#6B5847">${escapeXml(maskedPhoneClean ?? statusLabelClean)}</text>

      ${fulfillmentBlockSvg}

      <!-- Line Items Section -->
      <text x="76" y="426" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" letter-spacing="2" fill="#8A672C">CHI TIẾT SẢN PHẨM</text>
      <text x="884" y="426" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="14" fill="#6B5847">Tổng ${normalizedItems.length} dòng sản phẩm</text>

      <!-- Table Header Bar -->
      <rect x="76" y="440" width="808" height="38" rx="6" fill="#1C1410" />
      <text x="94" y="464" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" fill="#F3DFB6">Sản phẩm</text>
      <text x="514" y="464" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" fill="#F3DFB6">Phân loại</text>
      <text x="688" y="464" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" fill="#F3DFB6">SL</text>
      <text x="866" y="464" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" fill="#F3DFB6">Thành tiền</text>

      <!-- Table Outer Stroke & Rows -->
      <rect x="76" y="478" width="808" height="${Math.max(1, visibleItems.length) * itemRowHeight}" fill="#FFFFFF" stroke="#D8C49E" stroke-width="1" />
      ${itemRowsSvg}
      ${overflowBannerSvg}

      <!-- Financial & Deposit Summary Card -->
      <rect x="76" y="756" width="808" height="160" rx="12" fill="#F4ECE0" stroke="#B08A4A" stroke-width="1.8" />
      <text x="102" y="796" font-family="Arial, Helvetica, sans-serif" font-size="19" font-weight="700" fill="#4E3E32">Tổng giá trị đơn hàng</text>
      <text x="858" y="799" text-anchor="end" font-family="Arial, Helvetica, sans-serif" font-size="30" font-weight="800" fill="#1C1410">${escapeXml(grandTotalDisplayText)}</text>
      <line x1="102" y1="814" x2="858" y2="814" stroke="#D8C49E" stroke-width="1.2" />

      <!-- Highlighted Deposit Pill -->
      <rect x="102" y="828" width="756" height="42" rx="8" fill="#1C1410" />
      <rect x="105" y="831" width="750" height="36" rx="6" fill="none" stroke="#B08A4A" stroke-width="1.2" />
      <text x="${W / 2}" y="856" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" letter-spacing="0.8" fill="#F3DFB6">${escapeXml(depositDisplayText)}</text>

      ${expiryOrNoteSvg}

      <!-- Luxury QR Code Card -->
      <rect x="76" y="934" width="808" height="242" rx="14" fill="#1C1410" />
      <rect x="82" y="940" width="796" height="230" rx="10" fill="none" stroke="#B08A4A" stroke-width="1.5" />
      ${qrSvg}
      <text x="344" y="990" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700" letter-spacing="2.5" fill="#B08A4A">TRA CỨU ĐƠN HÀNG 24/7</text>
      <text x="344" y="1028" font-family="Georgia, 'Times New Roman', serif" font-size="25" font-weight="700" fill="#FBF7EF">Quét mã để TRA CỨU ĐƠN HÀNG</text>
      ${qrGuidanceSvg}
      <rect x="344" y="1124" width="510" height="32" rx="6" fill="#2A201A" stroke="#8A672C" stroke-width="1" />
      <text x="358" y="1145" font-family="'Courier New', monospace" font-size="13" fill="#E6CFA3">${escapeXml(displayUrlShort)}</text>

      <!-- Footer -->
      <line x1="96" y1="1196" x2="${W - 96}" y2="1196" stroke="#D8C49E" stroke-width="1" />
      <text x="${W / 2}" y="1220" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="14" letter-spacing="2.5" fill="#6B5847">TRYVIBE FASHION STORE · QUIET LUXURY O2O · HỖ TRỢ KHÁCH HÀNG</text>
    </svg>
  `;

  return {
    svg,
    qrMatrix,
    qrTargetUrl,
    visibleItems,
    overflowItemCount,
    depositDisplayText,
    grandTotalDisplayText,
  };
}

/**
 * Renders the 960x1280 PNG Order Confirmation Card using pure CPU `sharp` (0 MB VRAM).
 */
export async function renderOrderConfirmationCardPng(
  input: OrderConfirmationCardInput,
): Promise<OrderConfirmationCardRenderResult> {
  const built = buildOrderConfirmationCardSvg(input);
  const rendered = await sharp(Buffer.from(built.svg, 'utf8'))
    .png({ compressionLevel: 7 })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: rendered.data,
    pngBase64: rendered.data.toString('base64'),
    mimeType: 'image/png',
    width: rendered.info.width,
    height: rendered.info.height,
    sizeBytes: rendered.data.length,
    qrVersion: built.qrMatrix.version,
    qrMatrixSize: built.qrMatrix.size,
    qrTargetUrl: built.qrTargetUrl,
  };
}
