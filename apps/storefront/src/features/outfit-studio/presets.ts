export interface RealMensLookbookPresetAsset {
  readonly code: string;
  readonly labelVi: string;
  readonly occasionVi: string;
  readonly frontImageUrl: string;
  readonly thumbnailUrl: string;
  readonly primaryGarmentUrl: string;
  readonly secondaryGarmentUrl: string;
}

export const YAME_REAL_MENS_LOOKBOOK_PRESETS: readonly RealMensLookbookPresetAsset[] = [
  {
    code: 'PRESET_CONG_SO_NAM_01',
    labelVi: 'Công Sở CEO',
    occasionVi: 'Công sở & Gặp gỡ',
    frontImageUrl: '/studio-looks/preset-cong-so-ceo.webp',
    thumbnailUrl: '/studio-looks/preset-cong-so-ceo-thumb.webp',
    primaryGarmentUrl: '/products/ao-so-mi-nam-oxford-tay-dai-1.webp',
    secondaryGarmentUrl: '/products/quan-tay-nam-xep-ly-tailored-1.webp',
  },
  {
    code: 'PRESET_DAO_PHO_NAM_01',
    labelVi: 'Dạo Phố Weekend',
    occasionVi: 'Dạo phố cuối tuần',
    frontImageUrl: '/studio-looks/preset-dao-pho-weekend.webp',
    thumbnailUrl: '/studio-looks/preset-dao-pho-weekend-thumb.webp',
    primaryGarmentUrl: '/products/ao-polo-det-kim-bong-ai-cap-1.webp',
    secondaryGarmentUrl: '/products/quan-jeans-nam-slim-co-gian-1.webp',
  },
  {
    code: 'PRESET_TIEC_TOI_NAM_01',
    labelVi: 'Thể Thao Active',
    occasionVi: 'Thể thao & Năng động',
    frontImageUrl: '/studio-looks/preset-the-thao-active.webp',
    thumbnailUrl: '/studio-looks/preset-the-thao-active-thumb.webp',
    primaryGarmentUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
    secondaryGarmentUrl: '/products/quan-short-nam-the-thao-quickdry-1.webp',
  },
  {
    code: 'PRESET_RESORT_NAM_01',
    labelVi: 'Du Lịch Outdoor',
    occasionVi: 'Du lịch & Di chuyển',
    frontImageUrl: '/studio-looks/preset-du-lich-outdoor.webp',
    thumbnailUrl: '/studio-looks/preset-du-lich-outdoor-thumb.webp',
    primaryGarmentUrl: '/products/ao-khoac-gio-nam-truot-nuoc-1.webp',
    secondaryGarmentUrl: '/products/quan-dai-nam-cargo-ripstop-1.webp',
  },
] as const;

export interface EditorialStoryCopyInput {
  customerName?: string | null;
  heightCm: number;
  weightKg: number;
  fitPreference: string;
  activeLookLabel: string;
  occasionLabel: string;
  slotNames: readonly string[];
  fabricHighlights: readonly string[];
  comboDiscountPct: number;
  variationSeed?: number;
}

function describeFitPreferenceVi(fitPreference: string): string {
  const normalized = fitPreference.trim().toLowerCase();
  if (
    normalized.includes('slim') ||
    normalized.includes('f1') ||
    normalized.includes('f2') ||
    normalized.includes('ôm')
  ) {
    return 'ôm gọn tôn vai ngực (F1–F2)';
  }
  if (
    normalized.includes('relax') ||
    normalized.includes('loose') ||
    normalized.includes('boxy') ||
    normalized.includes('f4') ||
    normalized.includes('f5')
  ) {
    return 'rộng phóng khoáng chuẩn Boxy (F4–F5)';
  }
  return 'suông tiêu chuẩn nam giới Việt (F3 Regular)';
}

function sanitizeUniqueTextList(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function buildEditorialStoryCopy(input: EditorialStoryCopyInput): string {
  const cleanName = input.customerName?.trim();
  const safeHeight =
    Number.isFinite(input.heightCm) && input.heightCm > 0
      ? Math.round(input.heightCm)
      : 172;
  const safeWeight =
    Number.isFinite(input.weightKg) && input.weightKg > 0
      ? Math.round(input.weightKg)
      : 66;
  const fitPhrase = describeFitPreferenceVi(input.fitPreference);
  const lookLabel = input.activeLookLabel.trim() || 'Bản Phối Nam TryVibe';
  const occasion = input.occasionLabel.trim() || 'nhịp sống thường nhật';
  const pieces = sanitizeUniqueTextList(input.slotNames);
  const fabrics = sanitizeUniqueTextList(input.fabricHighlights);
  const safeComboPct =
    Number.isFinite(input.comboDiscountPct) && input.comboDiscountPct > 0
      ? Math.round(input.comboDiscountPct)
      : 0;

  const piecesLine =
    pieces.length > 0
      ? pieces.join(' · ')
      : 'các thiết kế nam tuyển chọn từ TryVibe Fashion Store';
  const fabricLine =
    fabrics.length > 0
      ? fabrics.slice(0, 3).join(', ')
      : 'Cotton Compact 2 chiều, Pique thoáng khí và Denim co giãn bền phom';

  const opener = cleanName
    ? `Dành riêng cho ${cleanName}, bản phối “${lookLabel}” được hiệu chỉnh gọn gàng cho ${occasion.toLowerCase()}.`
    : `Bản phối “${lookLabel}” mang tinh thần tối giản hiện đại dành cho phái mạnh trong ${occasion.toLowerCase()}.`;

  const proportionLine = `Trên vóc dáng ${safeHeight} cm · ${safeWeight} kg với gu mặc ${fitPhrase}, từng món trang phục (${piecesLine}) cân bằng tỷ lệ vai, lưng và ống quần.`;
  const textureLine = `Chất liệu chủ đạo ${fabricLine} giữ bề mặt đứng phom, thoáng mát và bền màu suốt 365 ngày sử dụng.`;
  const privilegeLine =
    safeComboPct > 0
      ? `Ưu đãi phối bộ: giảm ngay -${safeComboPct}% khi đặt trọn bộ cùng chính sách Miễn phí ship toàn quốc từ 50.000₫.`
      : `Gợi ý phối đồ: kết hợp từ 2–3 món (Áo, Quần, Giày/Phụ kiện hoặc Nước hoa EDP) để mở khóa ưu đãi Combo Set.`;

  return `${opener}\n\n${proportionLine}\n\n${textureLine}\n\n${privilegeLine}`;
}
