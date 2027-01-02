import { createHash } from 'node:crypto';
import {
  InventoryLedgerReason,
  SizeCode,
  SupplierStatus,
  WarehouseType,
  type WarehouseType as WarehouseTypeValue,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';

export const SUPPLIER_A_ID = '11111111-1111-4111-8111-111111111101';
export const SUPPLIER_B_ID = '22222222-2222-4222-8222-222222222202';
export const SUPPLIER_C_ID = '33333333-3333-4333-8333-333333333303';
export const PARTNER_CONTACT_EMAIL = 'lebao2004.1@gmail.com';

export interface SupplierSeedSpec {
  id: string;
  code: string;
  name: string;
  supplierTaxType: 'VAT_ENTERPRISE' | 'HOUSEHOLD_WORKSHOP';
  legalName: string;
  taxCode: string;
  zaloPhone: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  address: string;
  bankBin: string;
  bankName: string;
  bankBranch: string;
  bankAccountNo: string;
  bankAccountHolder: string;
  contractNo: string;
  contractValidFrom: string;
  contractValidUntil: string;
  paymentTermCode: string;
  paymentTermsDays: number;
  leadTimeDays: number;
  defectRatePct: number;
  otifTargetPct: number;
  slaTier: 'A' | 'B' | 'C' | 'D';
}

export const SUPPLIERS_SEED: readonly SupplierSeedSpec[] = [
  {
    id: SUPPLIER_A_ID,
    code: 'SUP-A-TECHKNIT',
    name: 'YaMe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)',
    supplierTaxType: 'VAT_ENTERPRISE',
    legalName: 'Công ty TNHH Dệt Kim Kỹ Thuật Nam Việt Partner A',
    taxCode: '5801428910',
    zaloPhone: '0901112233',
    contactName: 'Nguyễn Minh Quân',
    contactEmail: PARTNER_CONTACT_EMAIL,
    contactPhone: '0901112233',
    address: 'KCN Tân Tạo, Quận Bình Tân, TP. Hồ Chí Minh',
    bankBin: '970436',
    bankName: 'Vietcombank',
    bankBranch: 'Chi nhánh Nam Sài Gòn',
    bankAccountNo: '0561000889911',
    bankAccountHolder: 'CONG TY TNHH DET KIM KY THUAT NAM VIET PARTNER A',
    contractNo: 'HD-B2B-2026-KNIT-01',
    contractValidFrom: '2026-01-01',
    contractValidUntil: '2027-12-31',
    paymentTermCode: '30_70',
    paymentTermsDays: 30,
    leadTimeDays: 5,
    defectRatePct: 1.2,
    otifTargetPct: 96.0,
    slaTier: 'A',
  },
  {
    id: SUPPLIER_B_ID,
    code: 'SUP-B-DENIM',
    name: 'Xưởng May Denim & Quần Âu Nam Sài Gòn (Hộ KD)',
    supplierTaxType: 'HOUSEHOLD_WORKSHOP',
    legalName: 'Hộ Kinh Doanh Xưởng May Denim & Quần Âu Nam Sài Gòn',
    taxCode: '0109283746',
    zaloPhone: '0903334455',
    contactName: 'Trần Quốc Tuấn',
    contactEmail: PARTNER_CONTACT_EMAIL,
    contactPhone: '0903334455',
    address: 'KCN Quang Minh, Huyện Mê Linh, TP. Hà Nội',
    bankBin: '970407',
    bankName: 'Techcombank',
    bankBranch: 'Chi nhánh Hoàn Kiếm',
    bankAccountNo: '19036888990022',
    bankAccountHolder: 'TRAN QUOC TUAN',
    contractNo: 'HD-B2B-2026-DENIM-02',
    contractValidFrom: '2026-01-01',
    contractValidUntil: '2027-12-31',
    paymentTermCode: 'COD_B2B',
    paymentTermsDays: 7,
    leadTimeDays: 7,
    defectRatePct: 2.1,
    otifTargetPct: 94.0,
    slaTier: 'B',
  },
  {
    id: SUPPLIER_C_ID,
    code: 'SUP-C-GEAR',
    name: 'YaMe Footwear, Leather & Fragrance Partner C',
    supplierTaxType: 'VAT_ENTERPRISE',
    legalName: 'Công ty TNHH Giày Da & Phụ Kiện Nam Đông Nam',
    taxCode: '0316549872',
    zaloPhone: '0907778899',
    contactName: 'Lê Hoàng Khánh',
    contactEmail: PARTNER_CONTACT_EMAIL,
    contactPhone: '0907778899',
    address: 'Lô C4 KCN Tân Bình, Quận Tân Phú, TP. Hồ Chí Minh',
    bankBin: '970416',
    bankName: 'ACB',
    bankBranch: 'Chi nhánh Sài Gòn',
    bankAccountNo: '228866990011',
    bankAccountHolder: 'CONG TY TNHH GIAY DA PHU KIEN NAM DONG NAM',
    contractNo: 'HD-B2B-2026-GEAR-03',
    contractValidFrom: '2026-01-01',
    contractValidUntil: '2027-12-31',
    paymentTermCode: 'NET_15',
    paymentTermsDays: 15,
    leadTimeDays: 6,
    defectRatePct: 0.9,
    otifTargetPct: 97.0,
    slaTier: 'A',
  },
] as const;

/**
 * Matches the EXACT deterministic UUID formula from
 * `services/catalog-lookbook/src/seed/catalog-seed.ts` so all 100 SKU UUIDs
 * and 12 Product UUIDs align 1:1 across isolated databases.
 */
export function catalogDeterministicUuid(seedKey: string): string {
  const hex = createHash('sha256').update(`atelier-catalog-v3:${seedKey}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

export function inventoryDeterministicUuid(seedKey: string): string {
  const hex = createHash('sha256').update(`atelier-inventory-v3:${seedKey}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

const SIZES_ALPHA: readonly SizeCode[] = [
  SizeCode.S,
  SizeCode.M,
  SizeCode.L,
  SizeCode.XL,
  SizeCode.XXL,
];
const SIZES_WAIST: readonly SizeCode[] = [
  SizeCode.W29,
  SizeCode.W30,
  SizeCode.W31,
  SizeCode.W32,
  SizeCode.W33,
  SizeCode.W34,
  SizeCode.W36,
];
const SIZES_SHOES: readonly SizeCode[] = [
  SizeCode.EU39,
  SizeCode.EU40,
  SizeCode.EU41,
  SizeCode.EU42,
  SizeCode.EU43,
  SizeCode.EU44,
];
const SIZES_SANDALS: readonly SizeCode[] = [
  SizeCode.SANDAL_40_41,
  SizeCode.SANDAL_42_43,
  SizeCode.SANDAL_44_45,
];

interface CatalogSeedProductRef {
  slug: string;
  skuPrefix?: string;
  sizes?: readonly SizeCode[];
  variantCount: number;
  seedCostVnd: number;
  supplierId: string;
}

const CATALOG_PRODUCTS_REF: readonly CatalogSeedProductRef[] = [
  { slug: 'ao-thun-nam-coolmax-co-tron', skuPrefix: 'AOTHNA', variantCount: 2, seedCostVnd: 118_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-polo-det-kim-bong-ai-cap', skuPrefix: 'AOPODE', variantCount: 2, seedCostVnd: 145_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-thun-nam-henley-waffle', skuPrefix: 'ATHENW', variantCount: 1, seedCostVnd: 185_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-tank-top-nam-the-thao-dry', skuPrefix: 'ATANKD', variantCount: 1, seedCostVnd: 68_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-so-mi-nam-oxford-tay-dai', skuPrefix: 'AOSOMI', variantCount: 2, seedCostVnd: 132_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-so-mi-nam-linen-co-cuban', skuPrefix: 'ASMCUB', variantCount: 2, seedCostVnd: 135_000, supplierId: SUPPLIER_B_ID },
  { slug: 'ao-so-mi-tay-ngan-oxford-soc-weekend', skuPrefix: 'ASMWKD', variantCount: 1, seedCostVnd: 148_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-khoac-gio-nam-truot-nuoc', skuPrefix: 'AOKHGI', variantCount: 2, seedCostVnd: 255_000, supplierId: SUPPLIER_C_ID },
  { slug: 'ao-khoac-bomber-nam-du-2-lop', skuPrefix: 'AOKHBO', variantCount: 1, seedCostVnd: 238_000, supplierId: SUPPLIER_C_ID },
  { slug: 'ao-blazer-linen-dang-suong', skuPrefix: 'AOBLLI', variantCount: 2, seedCostVnd: 245_000, supplierId: SUPPLIER_B_ID },
  { slug: 'ao-khoac-hoodie-nam-french-terry', skuPrefix: 'AOKHHO', variantCount: 1, seedCostVnd: 288_000, supplierId: SUPPLIER_A_ID },
  { slug: 'quan-jeans-nam-slim-co-gian', skuPrefix: 'QUJENA', sizes: SIZES_WAIST, variantCount: 2, seedCostVnd: 182_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-jeans-nam-baggy-selvedge', skuPrefix: 'QJBAGY', sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 196_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-jeans-ong-dung-scafe-stayfresh', skuPrefix: 'QJSCAF', sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 238_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-dai-nam-cargo-ripstop', skuPrefix: 'QUDANA', sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 210_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-dai-nam-jogger-tech-flex', skuPrefix: 'QDJOGT', variantCount: 1, seedCostVnd: 180_000, supplierId: SUPPLIER_A_ID },
  { slug: 'quan-tay-nam-xep-ly-tailored', skuPrefix: 'QUTANA', sizes: SIZES_WAIST, variantCount: 2, seedCostVnd: 148_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-tay-nam-ong-rong-easycare', skuPrefix: 'QTONGR', sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 184_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-short-nam-kaki-co-gian', skuPrefix: 'QUSHNA', variantCount: 2, seedCostVnd: 155_000, supplierId: SUPPLIER_B_ID },
  { slug: 'quan-short-nam-the-thao-quickdry', skuPrefix: 'QSTHQD', variantCount: 1, seedCostVnd: 122_000, supplierId: SUPPLIER_A_ID },
  { slug: 'giay-sneaker-nam-da-minimal', skuPrefix: 'GISNNA', sizes: SIZES_SHOES, variantCount: 1, seedCostVnd: 195_000, supplierId: SUPPLIER_C_ID },
  { slug: 'giay-loafer-nam-da-bo-penny', skuPrefix: 'GILONA', sizes: SIZES_SHOES, variantCount: 1, seedCostVnd: 310_000, supplierId: SUPPLIER_C_ID },
  { slug: 'dep-nam-eva-nguyen-khoi-sieu-nhe', skuPrefix: 'DENAEV', sizes: SIZES_SANDALS, variantCount: 1, seedCostVnd: 68_000, supplierId: SUPPLIER_C_ID },
  { slug: 'dep-de-trau-nam-two-strap-y2010', skuPrefix: 'DEDETR', sizes: SIZES_SANDALS, variantCount: 1, seedCostVnd: 128_000, supplierId: SUPPLIER_C_ID },
  { slug: 'nuoc-hoa-nam-edp-no01-woody-vetiver', skuPrefix: 'NHNO01', sizes: [SizeCode.VOL_8ML, SizeCode.VOL_50ML], variantCount: 1, seedCostVnd: 92_000, supplierId: SUPPLIER_C_ID },
  { slug: 'nuoc-hoa-nam-edp-no07-citrus-marine', skuPrefix: 'NHNO07', sizes: [SizeCode.VOL_8ML, SizeCode.VOL_50ML], variantCount: 1, seedCostVnd: 92_000, supplierId: SUPPLIER_C_ID },
  { slug: 'nuoc-hoa-nam-edp-no04-woody-amber', skuPrefix: 'NHNO04', sizes: [SizeCode.VOL_8ML, SizeCode.VOL_50ML], variantCount: 1, seedCostVnd: 92_000, supplierId: SUPPLIER_C_ID },
  { slug: 'balo-laptop-nam-chong-tham-156', skuPrefix: 'BALANA', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 340_000, supplierId: SUPPLIER_C_ID },
  { slug: 'balo-essential-truot-nuoc-y2010', skuPrefix: 'BAESTR', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 138_000, supplierId: SUPPLIER_C_ID },
  { slug: 'tui-deo-cheo-nam-crossbody-cordura', skuPrefix: 'TUDECH', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 105_000, supplierId: SUPPLIER_C_ID },
  { slug: 'vi-da-nam-rfid-minimal-bifold', skuPrefix: 'VIDANA', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 148_000, supplierId: SUPPLIER_C_ID },
  { slug: 'vi-cardholder-nhom-rfid-y2010', skuPrefix: 'VICANH', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 84_000, supplierId: SUPPLIER_C_ID },
  { slug: 'that-lung-da-khoa-dong', skuPrefix: 'TLDKD', sizes: [SizeCode.FREESIZE], variantCount: 2, seedCostVnd: 138_000, supplierId: SUPPLIER_C_ID },
  { slug: 'non-luoi-trai-nam-cotton-twill', skuPrefix: 'NOLUTR', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 88_000, supplierId: SUPPLIER_A_ID },
  { slug: 'non-bucket-outdoor-chong-nang-y2010', skuPrefix: 'NOBUOU', sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 88_000, supplierId: SUPPLIER_A_ID },
  { slug: 'tat-nam-khu-mui-bamboo-combo', skuPrefix: 'TANAKH', sizes: [SizeCode.COMBO_3, SizeCode.COMBO_5], variantCount: 1, seedCostVnd: 36_000, supplierId: SUPPLIER_A_ID },
  { slug: 'vo-the-thao-chong-truot-beginner', skuPrefix: 'VOTHTH', sizes: [SizeCode.COMBO_3, SizeCode.COMBO_5], variantCount: 1, seedCostVnd: 42_000, supplierId: SUPPLIER_A_ID },
  { slug: 'quan-lot-nam-boxer-modal-combo-3', skuPrefix: 'QULONA', variantCount: 1, seedCostVnd: 82_000, supplierId: SUPPLIER_A_ID },
  { slug: 'combo-3-quan-lot-boxer-the-thao-seamless', skuPrefix: 'CO3QUL', variantCount: 1, seedCostVnd: 96_000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-thun-co-tron-cotton-2c-seventy-seven", skuPrefix: "YMS01", variantCount: 1, seedCostVnd: 93000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-thun-boxy-graphic-no-style", skuPrefix: "YMS02", variantCount: 1, seedCostVnd: 107000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-thun-cloudtouch-mem-min-weekend", skuPrefix: "YMS03", variantCount: 1, seedCostVnd: 118000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-polo-airdry-thoang-khi-seventy-seven", skuPrefix: "YMS04", variantCount: 1, seedCostVnd: 143000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-polo-pique-co-dien-non-branded", skuPrefix: "YMS05", variantCount: 1, seedCostVnd: 143000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-tank-top-running-airdry-beginner", skuPrefix: "YMS06", variantCount: 1, seedCostVnd: 71000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-tank-top-rib-cotton-seventy-seven", skuPrefix: "YMS07", variantCount: 1, seedCostVnd: 71000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-thun-det-kim-co-polo-the-ceo", skuPrefix: "YMS08", variantCount: 1, seedCostVnd: 197000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-thun-det-kim-ribbed-the-weekend", skuPrefix: "YMS09", variantCount: 1, seedCostVnd: 197000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-thun-det-kim-sweater-ngan-tay-seventy-seven", skuPrefix: "YMS10", variantCount: 1, seedCostVnd: 197000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-so-mi-tay-ngan-easycare-seventy-seven", skuPrefix: "YMS11", variantCount: 1, seedCostVnd: 129000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-so-mi-tay-ngan-form-rong-no-style", skuPrefix: "YMS12", variantCount: 1, seedCostVnd: 129000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-so-mi-tay-dai-bamboo-chong-nhan-the-ceo", skuPrefix: "YMS13", variantCount: 1, seedCostVnd: 125000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-so-mi-tay-dai-poplin-non-branded", skuPrefix: "YMS14", variantCount: 1, seedCostVnd: 154000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-so-mi-tay-dai-flannel-khoac-ngoai-no-style", skuPrefix: "YMS15", variantCount: 1, seedCostVnd: 154000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-du-the-thao-sieu-nhe-beginner", skuPrefix: "YMS16", variantCount: 1, seedCostVnd: 237000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-thun-anti-uv-non-branded", skuPrefix: "YMS17", variantCount: 1, seedCostVnd: 237000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-sweater-zip-cotton-weekend", skuPrefix: "YMS18", variantCount: 1, seedCostVnd: 237000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-jean-trucker-denim-no-style", skuPrefix: "YMS19", variantCount: 1, seedCostVnd: 215000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-kaki-workwear-durabletex-seventy-seven", skuPrefix: "YMS20", variantCount: 1, seedCostVnd: 251000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-canvas-overshirt-weekend", skuPrefix: "YMS21", variantCount: 1, seedCostVnd: 287000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-blazer-smart-suit-the-ceo", skuPrefix: "YMS22", variantCount: 1, seedCostVnd: 251000, supplierId: SUPPLIER_A_ID },
  { slug: "ao-khoac-cardigan-det-kim-non-branded", skuPrefix: "YMS23", variantCount: 1, seedCostVnd: 251000, supplierId: SUPPLIER_A_ID },
  { slug: "quan-jeans-regular-original-non-branded", skuPrefix: "YMS24", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 237000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-jeans-slim-den-tuyen-the-ceo", skuPrefix: "YMS25", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 251000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-jeans-loose-ong-suong-no-style", skuPrefix: "YMS26", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 179000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-jeans-ong-rong-wash-vintage-weekend", skuPrefix: "YMS27", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 179000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-jeans-flexfit-co-gian-4c-the-ceo", skuPrefix: "YMS28", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 237000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-jeans-cooltouch-thoang-mat-non-branded", skuPrefix: "YMS29", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 215000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-dai-lung-thun-easy-ankle-weekend", skuPrefix: "YMS30", variantCount: 1, seedCostVnd: 71000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-jogger-running-flexfit-beginner", skuPrefix: "YMS31", variantCount: 1, seedCostVnd: 165000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-dai-kaki-chinos-ong-dung-the-ceo", skuPrefix: "YMS32", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 179000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-dai-kaki-durabletex-non-branded", skuPrefix: "YMS33", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 179000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-tay-smart-fit-cap-an-the-ceo", skuPrefix: "YMS34", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 143000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-tay-ong-dung-anti-wrinkle-non-branded", skuPrefix: "YMS35", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 143000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-tay-ong-suong-relaxed-the-ceo", skuPrefix: "YMS36", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 143000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-tay-pleated-ankle-seventy-seven", skuPrefix: "YMS37", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 179000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-short-gym-2-lop-airdry-beginner", skuPrefix: "YMS38", variantCount: 1, seedCostVnd: 129000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-short-thun-french-terry-weekend", skuPrefix: "YMS39", variantCount: 1, seedCostVnd: 107000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-short-jeans-denim-wash-no-style", skuPrefix: "YMS40", sizes: SIZES_WAIST, variantCount: 1, seedCostVnd: 179000, supplierId: SUPPLIER_B_ID },
  { slug: "quan-short-kaki-chinos-lung-gai-weekend", skuPrefix: "YMS41", variantCount: 1, seedCostVnd: 161000, supplierId: SUPPLIER_B_ID },
  { slug: "giay-tay-oxford-derby-da-bo-the-ceo", skuPrefix: "YMS42", sizes: SIZES_SHOES, variantCount: 1, seedCostVnd: 211000, supplierId: SUPPLIER_C_ID },
  { slug: "dep-quai-ngang-cloud-foam-weekend", skuPrefix: "YMS43", sizes: SIZES_SANDALS, variantCount: 1, seedCostVnd: 103000, supplierId: SUPPLIER_C_ID },
  { slug: "nuoc-hoa-nam-edp-no09-fresh-bergamot", skuPrefix: "YMS44", sizes: [SizeCode.VOL_8ML, SizeCode.VOL_50ML], variantCount: 1, seedCostVnd: 64000, supplierId: SUPPLIER_C_ID },
  { slug: "balo-campus-da-nang-chong-tham-seventy-seven", skuPrefix: "YMS45", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 143000, supplierId: SUPPLIER_C_ID },
  { slug: "tui-messenger-laptop-14-y2010", skuPrefix: "YMS46", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 71000, supplierId: SUPPLIER_C_ID },
  { slug: "tui-tote-canvas-minimal-no-style", skuPrefix: "YMS47", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 35000, supplierId: SUPPLIER_C_ID },
  { slug: "vi-da-dang-dung-da-bo-rfid-y2010", skuPrefix: "YMS48", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 57000, supplierId: SUPPLIER_C_ID },
  { slug: "that-lung-da-bo-khoa-tu-dong-y2010", skuPrefix: "YMS49", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 103000, supplierId: SUPPLIER_C_ID },
  { slug: "that-lung-vai-du-tactical-non-branded", skuPrefix: "YMS50", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 71000, supplierId: SUPPLIER_C_ID },
  { slug: "quan-lot-boxer-soi-tre-khang-khuan-y2010", skuPrefix: "YMS51", variantCount: 1, seedCostVnd: 100000, supplierId: SUPPLIER_C_ID },
  { slug: "vo-co-ngan-khang-khuan-ghep-don-non-branded", skuPrefix: "YMS52", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 17000, supplierId: SUPPLIER_C_ID },
  { slug: "vo-cong-thai-hoc-running-beginner", skuPrefix: "YMS53", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 17000, supplierId: SUPPLIER_C_ID },
  { slug: "non-dad-hat-theu-minimal-the-beginner", skuPrefix: "YMS54", sizes: [SizeCode.FREESIZE], variantCount: 1, seedCostVnd: 71000, supplierId: SUPPLIER_C_ID },
] as const;

export interface WarehouseSeedSpec {
  id: string;
  code: 'HN_ATELIER' | 'HCM_SHOWROOM' | 'CENTRAL_WH';
  name: string;
  type: WarehouseTypeValue;
  provinceCode: string;
  city: string;
  provinceCity: string;
  districtName: string;
  address: string;
  streetAddress: string;
  googleMapsUrl: string | null;
  latitude: number;
  longitude: number;
  openingHoursVi: string;
  hotline: string;
  isPublicShowroom: boolean;
  supports2hDelivery: boolean;
  priority: number;
}

export const WAREHOUSES_SEED: readonly WarehouseSeedSpec[] = [
  {
    id: inventoryDeterministicUuid('warehouse:HN_ATELIER'),
    code: 'HN_ATELIER',
    name: 'Atelier Flagship Hà Nội',
    type: WarehouseType.SHOWROOM,
    provinceCode: 'HN',
    city: 'Hà Nội',
    provinceCity: 'Hà Nội',
    districtName: 'Quận Hoàn Kiếm',
    address: '28 Phố Tràng Tiền, Quận Hoàn Kiếm, Hà Nội',
    streetAddress: '28 Phố Tràng Tiền, Quận Hoàn Kiếm, Hà Nội',
    googleMapsUrl: 'https://maps.google.com/?q=21.0245,105.8565',
    latitude: 21.0245,
    longitude: 105.8565,
    openingHoursVi: '09:00 – 21:30 hằng ngày',
    hotline: '024 3939 6868',
    isPublicShowroom: true,
    supports2hDelivery: true,
    priority: 1,
  },
  {
    id: inventoryDeterministicUuid('warehouse:HCM_SHOWROOM'),
    code: 'HCM_SHOWROOM',
    name: 'Showroom Thảo Điền TP.HCM',
    type: WarehouseType.SHOWROOM,
    provinceCode: 'HCM',
    city: 'TP. Hồ Chí Minh',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'TP. Thủ Đức',
    address: '14 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM',
    streetAddress: '14 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM',
    googleMapsUrl: 'https://maps.google.com/?q=10.8049,106.7347',
    latitude: 10.8049,
    longitude: 106.7347,
    openingHoursVi: '09:00 – 21:30 hằng ngày',
    hotline: '028 3899 6868',
    isPublicShowroom: true,
    supports2hDelivery: true,
    priority: 2,
  },
  {
    id: inventoryDeterministicUuid('warehouse:CENTRAL_WH'),
    code: 'CENTRAL_WH',
    name: 'Kho Trung Tâm Miền Bắc',
    type: WarehouseType.CENTRAL,
    provinceCode: 'HN',
    city: 'Hà Nội',
    provinceCity: 'Hà Nội',
    districtName: 'Quận Long Biên',
    address: 'Khu Công Nghiệp Long Biên, Quận Long Biên, Hà Nội',
    streetAddress: 'Khu Công Nghiệp Long Biên, Quận Long Biên, Hà Nội',
    googleMapsUrl: null,
    latitude: 21.0362,
    longitude: 105.9083,
    openingHoursVi: '08:00 – 17:30 (Thứ 2 – Thứ 7)',
    hotline: '024 3939 6800',
    isPublicShowroom: false,
    supports2hDelivery: false,
    priority: 3,
  },
] as const;

export interface SeedSkuSpec {
  skuId: string;
  productId: string;
  skuCode: string;
  slug: string;
  variantIndex: number;
  sizeCode: SizeCode;
  hnQty: number;
  hcmQty: number;
  centralQty: number;
  safetyThreshold: number;
  seedCostVnd: number;
  supplierId: string;
}

const LOW_STOCK_KEYS = new Set<string>([
  'ao-blazer-linen-dang-suong:0:XL',
  'ao-thun-nam-coolmax-co-tron:0:XXL',
]);

/**
 * Phase 5 flagship Size M SKUs seeded at available_qty = 2, safety_threshold = 10
 * so MCP Copilot demand-signal restock PO workflows trigger deterministically.
 */
const FLAGSHIP_LOW_STOCK_M_KEYS = new Set<string>([
  'ao-polo-det-kim-bong-ai-cap:0:M', // AT-AOPODE-C1-M
  'ao-blazer-linen-dang-suong:0:M', // AT-AOBLLI-C1-M
]);

const OUT_OF_STOCK_KEYS = new Set<string>(['ao-polo-det-kim-bong-ai-cap:0:XL']);

export function buildSeedSkuSpecs(): SeedSkuSpec[] {
  const specs: SeedSkuSpec[] = [];
  let seq = 0;

  for (const prod of CATALOG_PRODUCTS_REF) {
    const productId = catalogDeterministicUuid(`product:${prod.slug}`);
    const slugCode =
      prod.skuPrefix ??
      prod.slug
        .split('-')
        .slice(0, 3)
        .map((seg) => seg.slice(0, 2).toUpperCase())
        .join('');
    const sizes = prod.sizes ?? SIZES_ALPHA;

    for (let vIdx = 0; vIdx < prod.variantCount; vIdx += 1) {
      for (const sizeCode of sizes) {
        const skuId = catalogDeterministicUuid(`sku:${prod.slug}:${vIdx}:${sizeCode}`);
        const skuCode = `AT-${slugCode}-C${vIdx + 1}-${sizeCode}`;
        const key = `${prod.slug}:${vIdx}:${sizeCode}`;

        let hnQty: number;
        let hcmQty: number;
        let centralQty: number;
        let safetyThreshold = 3;

        if (OUT_OF_STOCK_KEYS.has(key)) {
          hnQty = 0;
          hcmQty = 0;
          centralQty = 0;
        } else if (FLAGSHIP_LOW_STOCK_M_KEYS.has(key)) {
          hnQty = 2;
          hcmQty = 0;
          centralQty = 0;
          safetyThreshold = 10;
        } else if (LOW_STOCK_KEYS.has(key)) {
          hnQty = 2;
          hcmQty = 0;
          centralQty = 0;
        } else {
          // Deterministic healthy stock total in [15..25] distributed across HN_ATELIER, CENTRAL_WH, HCM_SHOWROOM
          const totalHealthy = 15 + (seq % 11); // 15..25
          hnQty = Math.min(10, Math.max(6, Math.floor(totalHealthy * 0.45)));
          hcmQty = seq % 3 === 0 ? 3 : 2;
          centralQty = Math.max(0, totalHealthy - hnQty - hcmQty);
        }

        specs.push({
          skuId,
          productId,
          skuCode,
          slug: prod.slug,
          variantIndex: vIdx,
          sizeCode,
          hnQty,
          hcmQty,
          centralQty,
          safetyThreshold,
          seedCostVnd: prod.seedCostVnd,
          supplierId: prod.supplierId,
        });
        seq += 1;
      }
    }
  }

  return specs;
}

export interface InventorySeedSummary {
  skipped: boolean;
  warehousesCount: number;
  suppliersCount: number;
  skusCount: number;
  stockLevelRows: number;
  lowStockSkus: number;
  outOfStockSkus: number;
}

async function seedSuppliersIdempotent(db: AtelierDbClient): Promise<number> {
  let created = 0;
  for (const sup of SUPPLIERS_SEED) {
    const kycDocs = JSON.stringify([
      {
        docType: 'BUSINESS_LICENSE',
        fileName: `${sup.code.toLowerCase()}-license.pdf`,
        docNo: `GPKD-${sup.taxCode}`,
        verified: true,
        url: `https://atelier.local/kyc/${sup.code.toLowerCase()}-license.pdf`,
      },
      {
        docType: 'TAX_CERTIFICATE',
        fileName: `${sup.code.toLowerCase()}-tax.pdf`,
        docNo: sup.taxCode,
        verified: true,
        url: `https://atelier.local/kyc/${sup.code.toLowerCase()}-tax.pdf`,
      },
    ]);

    const res = await db.query<{ id: string }>(
      `INSERT INTO suppliers (
        id, code, name, contact_name, contact_email, contact_phone, address,
        lead_time_days, payment_terms_days, defect_rate_pct, status, is_active,
        supplier_tax_type, legal_name, tax_code, zalo_phone, kyc_status, kyc_docs_jsonb,
        bank_bin, bank_name, bank_branch, bank_account_no, bank_account_holder,
        contract_no, contract_valid_from, contract_valid_until,
        payment_term_code, otif_target_pct, sla_tier,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8::int, $9::int, $10::numeric, $11, TRUE,
        $12, $13, $14, $15, 'VERIFIED', $16::jsonb,
        $17, $18, $19, $20, $21,
        $22, $23, $24,
        $25, $26::numeric, $27,
        NOW(), NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        contact_name = COALESCE(suppliers.contact_name, EXCLUDED.contact_name),
        contact_email = CASE
          WHEN suppliers.contact_email IS NULL
            OR TRIM(suppliers.contact_email) = ''
            OR LOWER(suppliers.contact_email) LIKE '%@atelier.local'
          THEN EXCLUDED.contact_email
          ELSE suppliers.contact_email
        END,
        contact_phone = COALESCE(suppliers.contact_phone, EXCLUDED.contact_phone),
        address = COALESCE(suppliers.address, EXCLUDED.address),
        lead_time_days = EXCLUDED.lead_time_days,
        payment_terms_days = COALESCE(suppliers.payment_terms_days, EXCLUDED.payment_terms_days),
        supplier_tax_type = COALESCE(NULLIF(suppliers.supplier_tax_type, ''), EXCLUDED.supplier_tax_type),
        legal_name = COALESCE(suppliers.legal_name, EXCLUDED.legal_name),
        tax_code = COALESCE(suppliers.tax_code, EXCLUDED.tax_code),
        zalo_phone = COALESCE(suppliers.zalo_phone, EXCLUDED.zalo_phone),
        kyc_status = CASE WHEN suppliers.kyc_status = 'PENDING' THEN EXCLUDED.kyc_status ELSE suppliers.kyc_status END,
        kyc_docs_jsonb = CASE WHEN suppliers.kyc_docs_jsonb = '[]'::jsonb THEN EXCLUDED.kyc_docs_jsonb ELSE suppliers.kyc_docs_jsonb END,
        bank_bin = COALESCE(suppliers.bank_bin, EXCLUDED.bank_bin),
        bank_name = COALESCE(suppliers.bank_name, EXCLUDED.bank_name),
        bank_branch = COALESCE(suppliers.bank_branch, EXCLUDED.bank_branch),
        bank_account_no = COALESCE(suppliers.bank_account_no, EXCLUDED.bank_account_no),
        bank_account_holder = COALESCE(suppliers.bank_account_holder, EXCLUDED.bank_account_holder),
        contract_no = COALESCE(suppliers.contract_no, EXCLUDED.contract_no),
        contract_valid_from = COALESCE(suppliers.contract_valid_from, EXCLUDED.contract_valid_from),
        contract_valid_until = COALESCE(suppliers.contract_valid_until, EXCLUDED.contract_valid_until),
        payment_term_code = COALESCE(NULLIF(suppliers.payment_term_code, ''), EXCLUDED.payment_term_code),
        otif_target_pct = COALESCE(suppliers.otif_target_pct, EXCLUDED.otif_target_pct),
        sla_tier = COALESCE(NULLIF(suppliers.sla_tier, ''), EXCLUDED.sla_tier),
        updated_at = NOW()
      RETURNING id`,
      [
        sup.id,
        sup.code,
        sup.name,
        sup.contactName,
        sup.contactEmail,
        sup.contactPhone,
        sup.address,
        sup.leadTimeDays,
        sup.paymentTermsDays,
        sup.defectRatePct,
        SupplierStatus.ACTIVE,
        sup.supplierTaxType,
        sup.legalName,
        sup.taxCode,
        sup.zaloPhone,
        kycDocs,
        sup.bankBin,
        sup.bankName,
        sup.bankBranch,
        sup.bankAccountNo,
        sup.bankAccountHolder,
        sup.contractNo,
        sup.contractValidFrom,
        sup.contractValidUntil,
        sup.paymentTermCode,
        sup.otifTargetPct,
        sup.slaTier,
      ],
    );
    if (res.rows.length > 0) {
      created += 1;
    }
  }
  return created;
}

async function seedB2bCatalogRfqSlaIdempotent(
  db: AtelierDbClient,
  allSkus: readonly SeedSkuSpec[],
): Promise<void> {
  const leadTimeBySupplier = new Map<string, number>();
  for (const sup of SUPPLIERS_SEED) {
    leadTimeBySupplier.set(sup.id, sup.leadTimeDays);
  }

  // 1. Seed supplier_sku_catalog & MOQ supplier_price_tiers for seeded SKUs (idempotent)
  for (const sku of allSkus) {
    const catalogId = inventoryDeterministicUuid(`b2b:catalog:${sku.supplierId}:${sku.skuId}`);
    const leadTimeDays = leadTimeBySupplier.get(sku.supplierId) ?? 7;
    const baseCost = Math.max(0, Math.round(sku.seedCostVnd));

    const catRes = await db.query<{ id: string }>(
      `INSERT INTO supplier_sku_catalog (
        id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code,
        moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active, notes,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        10, $7::bigint, $8::int, TRUE, TRUE, 'Bảng giá hợp đồng khung B2B 2026',
        NOW(), NOW()
      )
      ON CONFLICT (supplier_id, sku_id) DO UPDATE SET
        sku_code = EXCLUDED.sku_code,
        supplier_sku_code = EXCLUDED.supplier_sku_code
      RETURNING id`,
      [
        catalogId,
        sku.supplierId,
        sku.skuId,
        sku.skuCode,
        sku.productId,
        `VN-${sku.skuCode}`,
        baseCost,
        leadTimeDays,
      ],
    );

    const effectiveCatalogId = catRes.rows[0]?.id ?? catalogId;
    const tier1Cost = baseCost;
    const tier2Cost = Math.round(baseCost * 0.95);
    const tier3Cost = Math.round(baseCost * 0.9);
    const tiers: Array<{ minQty: number; maxQty: number | null; unitCostVnd: number }> = [
      { minQty: 10, maxQty: 29, unitCostVnd: tier1Cost },
      { minQty: 30, maxQty: 99, unitCostVnd: tier2Cost },
      { minQty: 100, maxQty: null, unitCostVnd: tier3Cost },
    ];

    for (const tier of tiers) {
      const tierId = inventoryDeterministicUuid(
        `b2b:tier:${effectiveCatalogId}:${tier.minQty}`,
      );
      await db.query(
        `INSERT INTO supplier_price_tiers (
          id, catalog_item_id, min_qty, max_qty, unit_cost_vnd, valid_from, valid_until, created_at
        ) VALUES ($1, $2, $3::int, $4::int, $5::bigint, '2026-01-01', '2027-12-31', NOW())
        ON CONFLICT (catalog_item_id, min_qty) DO NOTHING`,
        [tierId, effectiveCatalogId, tier.minQty, tier.maxQty, tier.unitCostVnd],
      );
    }

    // Dual-source flagship low-stock Size M SKUs (AT-AOBLLI-C1-M & AT-AOPODE-C1-M)
    // to SUPPLIER_A_ID (Tier A, OTIF 97.5%, 5-day lead time) so NHAP_AI v2's genuine
    // SLA+OTIF+lead-time ranking deterministically picks SUPPLIER_A_ID with MOQ tier pricing.
    const skuKey = `${sku.slug}:${sku.variantIndex}:${sku.sizeCode}`;
    if (FLAGSHIP_LOW_STOCK_M_KEYS.has(skuKey) && sku.supplierId !== SUPPLIER_A_ID) {
      const dualCatalogId = inventoryDeterministicUuid(
        `b2b:catalog:${SUPPLIER_A_ID}:${sku.skuId}`,
      );
      const supALeadTimeDays = leadTimeBySupplier.get(SUPPLIER_A_ID) ?? 5;
      const dualCatRes = await db.query<{ id: string }>(
        `INSERT INTO supplier_sku_catalog (
          id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code,
          moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active, notes,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          10, $7::bigint, $8::int, TRUE, TRUE, 'Bảng giá ưu tiên Flagship B2B 2026 (Dual-Source Tier A)',
          NOW(), NOW()
        )
        ON CONFLICT (supplier_id, sku_id) DO UPDATE SET
          is_preferred = TRUE,
          is_active = TRUE,
          lead_time_days = EXCLUDED.lead_time_days,
          updated_at = NOW()
        RETURNING id`,
        [
          dualCatalogId,
          SUPPLIER_A_ID,
          sku.skuId,
          sku.skuCode,
          sku.productId,
          `VN-A-${sku.skuCode}`,
          baseCost,
          supALeadTimeDays,
        ],
      );

      const effectiveDualCatalogId = dualCatRes.rows[0]?.id ?? dualCatalogId;
      for (const tier of tiers) {
        const dualTierId = inventoryDeterministicUuid(
          `b2b:tier:${effectiveDualCatalogId}:${tier.minQty}`,
        );
        await db.query(
          `INSERT INTO supplier_price_tiers (
            id, catalog_item_id, min_qty, max_qty, unit_cost_vnd, valid_from, valid_until, created_at
          ) VALUES ($1, $2, $3::int, $4::int, $5::bigint, '2026-01-01', '2027-12-31', NOW())
          ON CONFLICT (catalog_item_id, min_qty) DO NOTHING`,
          [dualTierId, effectiveDualCatalogId, tier.minQty, tier.maxQty, tier.unitCostVnd],
        );
      }
    }
  }

  // 2. Seed 1 sample open RFQ (RFQ-2026-SEED01) targeting SUPPLIER_A & SUPPLIER_B
  const centralWhRes = await db.query<{ id: string }>(
    `SELECT id FROM warehouses WHERE code = 'CENTRAL_WH' LIMIT 1`,
  );
  const centralWhId = centralWhRes.rows[0]?.id;
  if (centralWhId && allSkus.length >= 2) {
    const sampleRfqId = inventoryDeterministicUuid('b2b:rfq:RFQ-2026-SEED01');
    const oxfordSku =
      allSkus.find((s) => s.slug === 'ao-so-mi-nam-oxford-tay-dai' && s.sizeCode === SizeCode.M) ??
      allSkus[0];
    const blazerSku =
      allSkus.find((s) => s.slug === 'ao-blazer-linen-dang-suong' && s.sizeCode === SizeCode.M) ??
      allSkus[1];

    const targetSuppliersJson = JSON.stringify([SUPPLIER_A_ID, SUPPLIER_B_ID]);
    const rfqInserted = await db.query<{ id: string }>(
      `INSERT INTO rfq_requests (
        id, rfq_number, title, warehouse_id, status, target_supplier_ids_jsonb,
        response_deadline, expected_delivery_date, payment_term_code, notes,
        created_by, published_at, created_at, updated_at
      ) VALUES (
        $1, 'RFQ-2026-SEED01', 'Báo giá tái nhập Áo Sơ Mi Oxford & Blazer Nam The CEO',
        $2, 'RFQ_OPEN', $3::jsonb,
        NOW() + INTERVAL '14 days', '2026-12-20', 'NET_30',
        'Yêu cầu báo giá theo bậc số lượng MOQ và cam kết tiến độ giao Kho Trung Tâm.',
        'system-seed', NOW(), NOW(), NOW()
      )
      ON CONFLICT (rfq_number) DO NOTHING
      RETURNING id`,
      [sampleRfqId, centralWhId, targetSuppliersJson],
    );

    if (rfqInserted.rows.length > 0) {
      const rfqSeedItems = [
        { sku: oxfordSku, qty: 40, specs: 'Cotton Oxford chống nhăn Easy-Care 165gsm, đóng túi zip từng chiếc' },
        { sku: blazerSku, qty: 30, specs: 'Tropical Wool-Blend 260gsm dựng vai chuẩn phom F3 Regular' },
      ];
      for (const item of rfqSeedItems) {
        const rfqItemId = inventoryDeterministicUuid(
          `b2b:rfq-item:RFQ-2026-SEED01:${item.sku.skuId}`,
        );
        await db.query(
          `INSERT INTO rfq_items (
            id, rfq_id, sku_id, sku_code, product_id, product_name,
            requested_qty, target_unit_cost_vnd, specs_note
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::int, $8::bigint, $9)
          ON CONFLICT (id) DO NOTHING`,
          [
            rfqItemId,
            sampleRfqId,
            item.sku.skuId,
            item.sku.skuCode,
            item.sku.productId,
            item.sku.slug,
            item.qty,
            item.sku.seedCostVnd,
            item.specs,
          ],
        );
      }
    }
  }

  // 3. Seed SLA baseline snapshot for each supplier for the current period_ym (idempotent)
  const periodYm = new Date().toISOString().slice(0, 7);
  for (const sup of SUPPLIERS_SEED) {
    const snapId = inventoryDeterministicUuid(`b2b:sla:${sup.id}:${periodYm}`);
    const baselineOtif = sup.slaTier === 'A' ? 97.5 : 94.0;
    const baselineFill = sup.slaTier === 'A' ? 98.5 : 95.5;
    await db.query(
      `INSERT INTO supplier_sla_snapshots (
        id, supplier_id, period_ym,
        total_pos_evaluated, on_time_pos, in_full_pos, otif_pos,
        on_time_in_full_pct, fill_rate_pct, defect_rate_pct, post_sale_rma_defect_pct,
        avg_lead_time_days, lead_time_variance_days, computed_tier, metrics_jsonb,
        computed_at, created_at
      ) VALUES (
        $1, $2, $3,
        0, 0, 0, 0,
        $4::numeric, $5::numeric, $6::numeric, 0,
        $7::numeric, 0, $8, $9::jsonb,
        NOW(), NOW()
      )
      ON CONFLICT (supplier_id, period_ym) DO NOTHING`,
      [
        snapId,
        sup.id,
        periodYm,
        baselineOtif,
        baselineFill,
        sup.defectRatePct,
        sup.leadTimeDays,
        sup.slaTier,
        JSON.stringify({ source: 'SEED_BASELINE', otifTargetPct: sup.otifTargetPct }),
      ],
    );
  }
}

async function backfillValuationsAndLotsIdempotent(
  db: AtelierDbClient,
  allSkus: readonly SeedSkuSpec[],
): Promise<void> {
  const costBySkuId = new Map<string, { seedCostVnd: number; supplierId: string; skuCode: string }>();
  for (const spec of allSkus) {
    costBySkuId.set(spec.skuId, {
      seedCostVnd: spec.seedCostVnd,
      supplierId: spec.supplierId,
      skuCode: spec.skuCode,
    });
  }

  const missingRows = await db.query<{
    sku_id: string;
    warehouse_id: string;
    sku_code: string | null;
    warehouse_code: string;
    on_hand_qty: number | string;
  }>(
    `SELECT sl.sku_id,
            sl.warehouse_id,
            sl.sku_code,
            w.code AS warehouse_code,
            (sl.available_qty + sl.reserved_qty + sl.committed_qty)::int AS on_hand_qty
     FROM stock_levels sl
     INNER JOIN warehouses w ON w.id = sl.warehouse_id
     LEFT JOIN sku_valuations sv
       ON sv.sku_id = sl.sku_id AND sv.warehouse_id = sl.warehouse_id
     WHERE sv.sku_id IS NULL`,
  );

  for (const row of missingRows.rows) {
    const meta = costBySkuId.get(row.sku_id);
    let unitCost = meta?.seedCostVnd;
    if (unitCost === undefined) {
      const catCostRes = await db.query<{ cost_vnd: string | number }>(
        `SELECT COALESCE(
           (SELECT base_unit_cost_vnd FROM supplier_sku_catalog WHERE sku_id = $1 AND is_active = TRUE ORDER BY is_preferred DESC, updated_at DESC LIMIT 1),
           (SELECT landed_unit_cost_vnd FROM goods_receipt_items WHERE sku_id = $1 AND landed_unit_cost_vnd > 0 ORDER BY created_at DESC LIMIT 1),
           (SELECT unit_cost_vnd FROM purchase_order_items WHERE sku_id = $1 AND unit_cost_vnd > 0 ORDER BY created_at DESC LIMIT 1),
           0
         )::bigint AS cost_vnd`,
        [row.sku_id],
      );
      unitCost = Math.max(0, Math.round(Number(catCostRes.rows[0]?.cost_vnd ?? 0)));
    }
    const supplierId = meta?.supplierId ?? SUPPLIER_A_ID;
    const skuCode = row.sku_code ?? meta?.skuCode ?? row.sku_id.slice(0, 12).toUpperCase();
    const onHand = Math.max(0, Number(row.on_hand_qty ?? 0));
    const totalVal = onHand * unitCost;
    const batchCode = `SEED-${skuCode.replace(/[^A-Z0-9-]/gi, '').slice(0, 24)}-${row.warehouse_code.slice(0, 6)}`.slice(0, 64);

    await db.query(
      `INSERT INTO sku_valuations (
        sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
        total_inventory_value_vnd, last_grn_unit_cost_vnd,
        first_inbound_at, last_inbound_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $4, NOW(), NOW(), NOW())
      ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
      [row.sku_id, row.warehouse_id, onHand, unitCost, totalVal],
    );

    if (onHand > 0) {
      const lotId = inventoryDeterministicUuid(`lot:seed:${row.sku_id}:${row.warehouse_id}`);
      await db.query(
        `INSERT INTO inventory_cost_lots (
          lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
          batch_code, received_at, initial_qty, remaining_qty,
          landed_unit_cost_vnd, created_at
        ) VALUES ($1, $2, $3, NULL, $4, $5, NOW(), $6, $6, $7, NOW())
        ON CONFLICT (lot_id) DO NOTHING`,
        [lotId, row.sku_id, row.warehouse_id, supplierId, batchCode, onHand, unitCost],
      );
    }

    await db.query(
      `UPDATE inventory_ledger
       SET unit_cost_vnd = $3::bigint,
           total_value_vnd = delta_available::bigint * $3::bigint,
           wac_after_vnd = $3::bigint,
           batch_code = COALESCE(batch_code, $4),
           reference_type = COALESCE(reference_type, 'INITIAL_SEED')
       WHERE sku_id = $1
         AND warehouse_id = $2
         AND reason = 'INITIAL_SEED'
         AND unit_cost_vnd = 0
         AND total_value_vnd = 0`,
      [row.sku_id, row.warehouse_id, unitCost, batchCode],
    );
  }
}

async function executeInventorySeedInternal(
  db: AtelierDbClient,
  options: { force?: boolean } = {},
): Promise<InventorySeedSummary> {
  const existingSuppliersCheck = await db.query<{ cnt: string | number }>(
    'SELECT COUNT(*)::int AS cnt FROM suppliers',
  );
  const hadSuppliersBefore = Number(existingSuppliersCheck.rows[0]?.cnt ?? 0);
  await seedSuppliersIdempotent(db);

  const whCheck = await db.query<{ cnt: string | number }>(
    'SELECT COUNT(*)::int AS cnt FROM warehouses',
  );
  const existingWh = Number(whCheck.rows[0]?.cnt ?? 0);

  const stockCheck = await db.query<{ cnt: string | number }>(
    'SELECT COUNT(DISTINCT sku_id)::int AS cnt FROM stock_levels',
  );
  const existingDistinctSkus = Number(stockCheck.rows[0]?.cnt ?? 0);

  const allSkus = buildSeedSkuSpecs();

  if (
    !options.force &&
    existingWh >= WAREHOUSES_SEED.length &&
    existingDistinctSkus >= allSkus.length
  ) {
    // One-time idempotent Phase 5 upgrade for pre-existing Phase 4 DBs:
    // ensure flagship Size M SKUs have safety_threshold = 10 & available_qty = 2.
    if (hadSuppliersBefore === 0) {
      const hnRes = await db.query<{ id: string }>(
        "SELECT id FROM warehouses WHERE code = 'HN_ATELIER' LIMIT 1",
      );
      const hnId = hnRes.rows[0]?.id;
      for (const spec of allSkus) {
        if (!FLAGSHIP_LOW_STOCK_M_KEYS.has(`${spec.slug}:${spec.variantIndex}:${spec.sizeCode}`)) {
          continue;
        }
        await db.query(
          `UPDATE stock_levels
           SET safety_threshold = 10,
               available_qty = CASE WHEN warehouse_id = $2 THEN 2 ELSE 0 END,
               updated_at = NOW()
           WHERE sku_id = $1`,
          [spec.skuId, hnId ?? ''],
        );
      }
    }

    // Idempotently backfill showroom geo metadata for existing seeded warehouses
    for (const wh of WAREHOUSES_SEED) {
      await db.query(
        `UPDATE warehouses
         SET is_public_showroom = CASE
               WHEN type = 'SHOWROOM' AND is_public_showroom = FALSE
                 AND (latitude IS NULL OR longitude IS NULL OR TRIM(province_city) = '' OR TRIM(district_name) = '')
               THEN $2
               ELSE is_public_showroom
             END,
             province_city = COALESCE(NULLIF(TRIM(province_city), ''), $3),
             district_name = COALESCE(NULLIF(TRIM(district_name), ''), $4),
             street_address = COALESCE(NULLIF(TRIM(street_address), ''), $5),
             google_maps_url = COALESCE(NULLIF(TRIM(google_maps_url), ''), $6),
             latitude = COALESCE(latitude, $7::double precision),
             longitude = COALESCE(longitude, $8::double precision),
             opening_hours_vi = COALESCE(NULLIF(TRIM(opening_hours_vi), ''), $9),
             hotline = COALESCE(NULLIF(TRIM(hotline), ''), $10),
             updated_at = NOW()
         WHERE code = $1`,
        [
          wh.code,
          wh.isPublicShowroom,
          wh.provinceCity,
          wh.districtName,
          wh.streetAddress,
          wh.googleMapsUrl,
          wh.latitude,
          wh.longitude,
          wh.openingHoursVi,
          wh.hotline,
        ],
      );
    }

    await backfillValuationsAndLotsIdempotent(db, allSkus);
    await seedB2bCatalogRfqSlaIdempotent(db, allSkus);

    return {
      skipped: true,
      warehousesCount: existingWh,
      suppliersCount: SUPPLIERS_SEED.length,
      skusCount: existingDistinctSkus,
      stockLevelRows: existingDistinctSkus * 2,
      lowStockSkus: LOW_STOCK_KEYS.size + FLAGSHIP_LOW_STOCK_M_KEYS.size,
      outOfStockSkus: OUT_OF_STOCK_KEYS.size,
    };
  }

  for (const wh of WAREHOUSES_SEED) {
    await db.query(
      `INSERT INTO warehouses (
        id, code, name, type, province_code, city, address,
        supports_2h_delivery, priority, is_active,
        is_public_showroom, province_city, district_name, street_address,
        google_maps_url, latitude, longitude, opening_hours_vi, hotline,
        created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, TRUE,
        $10, $11, $12, $13,
        $14, $15::double precision, $16::double precision, $17, $18,
        NOW()
      )
      ON CONFLICT (code) DO UPDATE SET
        name = EXCLUDED.name,
        city = EXCLUDED.city,
        address = EXCLUDED.address,
        supports_2h_delivery = EXCLUDED.supports_2h_delivery,
        priority = EXCLUDED.priority,
        is_public_showroom = CASE
          WHEN warehouses.type = 'SHOWROOM' AND warehouses.is_public_showroom = FALSE
            AND (warehouses.latitude IS NULL OR warehouses.longitude IS NULL OR TRIM(warehouses.province_city) = '' OR TRIM(warehouses.district_name) = '')
          THEN EXCLUDED.is_public_showroom
          ELSE warehouses.is_public_showroom
        END,
        province_city = COALESCE(NULLIF(TRIM(warehouses.province_city), ''), EXCLUDED.province_city),
        district_name = COALESCE(NULLIF(TRIM(warehouses.district_name), ''), EXCLUDED.district_name),
        street_address = COALESCE(NULLIF(TRIM(warehouses.street_address), ''), EXCLUDED.street_address),
        google_maps_url = COALESCE(NULLIF(TRIM(warehouses.google_maps_url), ''), EXCLUDED.google_maps_url),
        latitude = COALESCE(warehouses.latitude, EXCLUDED.latitude),
        longitude = COALESCE(warehouses.longitude, EXCLUDED.longitude),
        opening_hours_vi = COALESCE(NULLIF(TRIM(warehouses.opening_hours_vi), ''), EXCLUDED.opening_hours_vi),
        hotline = COALESCE(NULLIF(TRIM(warehouses.hotline), ''), EXCLUDED.hotline),
        updated_at = NOW()`,
      [
        wh.id,
        wh.code,
        wh.name,
        wh.type,
        wh.provinceCode,
        wh.city,
        wh.address,
        wh.supports2hDelivery,
        wh.priority,
        wh.isPublicShowroom,
        wh.provinceCity,
        wh.districtName,
        wh.streetAddress,
        wh.googleMapsUrl,
        wh.latitude,
        wh.longitude,
        wh.openingHoursVi,
        wh.hotline,
      ],
    );
  }

  const whIdByCode = new Map<string, string>();
  const whRows = await db.query<{ id: string; code: string }>('SELECT id, code FROM warehouses');
  for (const row of whRows.rows) {
    whIdByCode.set(row.code, row.id);
  }

  const hnId = whIdByCode.get('HN_ATELIER')!;
  const hcmId = whIdByCode.get('HCM_SHOWROOM')!;
  const centralId = whIdByCode.get('CENTRAL_WH')!;

  let stockLevelRows = 0;

  for (const sku of allSkus) {
    const placements: Array<{ warehouseId: string; code: string; qty: number }> = [
      { warehouseId: hnId, code: 'HN_ATELIER', qty: sku.hnQty },
      { warehouseId: centralId, code: 'CENTRAL_WH', qty: sku.centralQty },
    ];
    if (sku.hcmQty > 0) {
      placements.push({ warehouseId: hcmId, code: 'HCM_SHOWROOM', qty: sku.hcmQty });
    }

    for (const placement of placements) {
      const inserted = await db.query<{ sku_id: string }>(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, 1, NOW())
        ON CONFLICT (sku_id, warehouse_id) DO NOTHING
        RETURNING sku_id`,
        [
          sku.skuId,
          placement.warehouseId,
          sku.productId,
          sku.skuCode,
          placement.qty,
          sku.safetyThreshold,
        ],
      );

      if (inserted.rows.length === 0) {
        await db.query(
          `UPDATE stock_levels
           SET sku_code = $3, product_id = $4
           WHERE sku_id = $1 AND warehouse_id = $2
             AND (sku_code IS DISTINCT FROM $3 OR product_id IS DISTINCT FROM $4)`,
          [sku.skuId, placement.warehouseId, sku.skuCode, sku.productId],
        );
      } else {
        stockLevelRows += 1;
        const ledgerId = inventoryDeterministicUuid(
          `ledger:seed:${sku.skuId}:${placement.code}`,
        );
        const seedBatchCode = `SEED-${sku.skuCode.replace(/[^A-Z0-9-]/gi, '').slice(0, 24)}-${placement.code.slice(0, 6)}`.slice(0, 64);
        const seedLineValue = placement.qty * sku.seedCostVnd;
        await db.query(
          `INSERT INTO inventory_ledger (
            id, sku_id, warehouse_id, delta_available, delta_reserved, delta_committed,
            delta_damaged, delta_in_transit, balance_available_after, before_qty, after_qty,
            unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
            reason, reference_type, reference_id, note, created_at
          ) VALUES ($1, $2, $3, $4, 0, 0, 0, 0, $4, 0, $4, $5, $6, $5, $7, $8, 'INITIAL_SEED', $9, $10, NOW())
          ON CONFLICT (id) DO NOTHING`,
          [
            ledgerId,
            sku.skuId,
            placement.warehouseId,
            placement.qty,
            sku.seedCostVnd,
            seedLineValue,
            seedBatchCode,
            InventoryLedgerReason.INITIAL_SEED,
            'SEED_INITIAL_V3',
            `Khởi tạo tồn kho ${sku.skuCode} tại ${placement.code}`,
          ],
        );
      }
    }
  }

  await backfillValuationsAndLotsIdempotent(db, allSkus);
  await seedB2bCatalogRfqSlaIdempotent(db, allSkus);

  return {
    skipped: false,
    warehousesCount: WAREHOUSES_SEED.length,
    suppliersCount: SUPPLIERS_SEED.length,
    skusCount: allSkus.length,
    stockLevelRows,
    lowStockSkus: LOW_STOCK_KEYS.size + FLAGSHIP_LOW_STOCK_M_KEYS.size,
    outOfStockSkus: OUT_OF_STOCK_KEYS.size,
  };
}

export async function seedInventoryDatabase(db: AtelierDbClient): Promise<InventorySeedSummary> {
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    throw new Error(
      '[seedInventoryDatabase] Refusing to seed demo inventory fixtures outside test environments (NODE_ENV=test / VITEST).',
    );
  }
  return executeInventorySeedInternal(db);
}
