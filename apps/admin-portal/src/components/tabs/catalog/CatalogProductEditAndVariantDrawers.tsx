'use client';

import type { FormEvent, ReactNode } from 'react';
import {
  ALL_SIZE_CODES,
  ExchangePolicy,
  FitType,
  Gender,
  ProductStatus,
  SizeCode,
  StretchLevel,
  TryOnGarmentCategory,
  WarrantyPolicy,
  sortByNaturalSizeOrder,
  type BrandDto,
  type BrandProductLineDto,
  type SizeMeasurementRow,
} from '@atelier/contracts';
import { AdminModalShell } from '../../AdminModalShell';
import type { OrderedCategoryHierarchyRow } from './catalog-styling-meta-utils';
import {
  ProductSizeMeasurementsSection,
  type SizeChartWithRowsOption,
} from './ProductSizeMeasurementsSection';
import {
  SpuPrimaryMediaFields,
  SpuYaMePolicyFields,
} from './ProductSkuMatrixAndReviewsPanels';

export interface ProductEditFormState {
  id: string;
  name: string;
  subtitle: string;
  categorySlug: string;
  brandId: string;
  productLineId: string;
  sizeChartId: string;
  basePriceVnd: string;
  salePriceVnd: string;
  costPriceVnd: string;
  lookbookMainUrl: string;
  rackFrontUrl: string;
  rackBackUrl: string;
  tryonFlatAssetUrl: string;
  description: string;
  fabricComposition: string;
  fabricWeight: string;
  fitCode: string | null;
  fitType: FitType;
  stretchLevel: StretchLevel;
  gender: Gender;
  packQty: string;
  volumeMl: string;
  physicalWidthCm: string;
  warrantyDays: string;
  warrantyPolicy: WarrantyPolicy;
  exchangePolicy: ExchangePolicy;
  isTryonEnabled: boolean;
  tryonGarmentCategory: TryOnGarmentCategory;
  model3dUrl: string | null;
  fitCalibrationNote: string;
  status: ProductStatus;
  activeSizeCodes: string[];
  initialSizeChartId: string;
  initialFitType: FitType;
  initialCategorySlug: string;
  productSizeChartRows: SizeMeasurementRow[];
  sizeMeasurementsOverride: SizeMeasurementRow[] | null;
}

export interface VariantCreateFormState {
  productId: string;
  productName: string;
  colorName: string;
  colorHex: string;
  sizeCode: SizeCode;
  skuCode: string;
  priceVnd: string;
  costPriceVnd: string;
  barcode: string;
  weightGrams: string;
  lookbookMainUrl: string;
  rackFrontUrl: string;
  rackBackUrl: string;
  isActive: boolean;
}

export type SizeChartSummaryOption = SizeChartWithRowsOption;

const SIZE_OPTIONS: readonly string[] = sortByNaturalSizeOrder(
  Array.from(new Set<string>([...ALL_SIZE_CODES, '3PACK', '5PACK'])),
  (code) => code,
);

export function isPerfumeCategorySlug(slug: string | null | undefined): boolean {
  return /nuoc-hoa|perfume|edp/i.test(slug ?? '');
}

export interface CatalogProductEditAndVariantDrawersProps {
  darkMode: boolean;
  canWriteCatalog: boolean;
  showCostPrice: boolean;
  editingProduct: ProductEditFormState | null;
  setEditingProduct: (next: ProductEditFormState | null) => void;
  savingProductEdit: boolean;
  onSaveProductEdit: (event: FormEvent<HTMLFormElement>) => void;
  variantForm: VariantCreateFormState | null;
  setVariantForm: (
    updater:
      | VariantCreateFormState
      | null
      | ((prev: VariantCreateFormState | null) => VariantCreateFormState | null),
  ) => void;
  savingVariant: boolean;
  onSaveNewVariant: (event: FormEvent<HTMLFormElement>) => void;
  categoryRows: readonly OrderedCategoryHierarchyRow[];
  brands: readonly BrandDto[];
  productLines: readonly BrandProductLineDto[];
  productLineById: ReadonlyMap<string, BrandProductLineDto>;
  sizeCharts: readonly SizeChartSummaryOption[];
  inputCls: string;
  subCardCls: string;
  secondaryCls: string;
  mutedCls: string;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
  editGlbSlot?: ReactNode;
}

export function CatalogProductEditAndVariantDrawers({
  darkMode,
  canWriteCatalog,
  showCostPrice,
  editingProduct,
  setEditingProduct,
  savingProductEdit,
  onSaveProductEdit,
  variantForm,
  setVariantForm,
  savingVariant,
  onSaveNewVariant,
  categoryRows,
  brands,
  productLines,
  productLineById,
  sizeCharts,
  inputCls,
  subCardCls,
  secondaryCls,
  mutedCls,
  onNotify,
  editGlbSlot,
}: CatalogProductEditAndVariantDrawersProps) {
  return (
    <>
      <AdminModalShell
        open={Boolean(editingProduct)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chỉnh sửa sản phẩm"
        maxWidthClassName="max-w-3xl"
        eyebrow=""
        title={
          editingProduct ? `Chỉnh sửa sản phẩm: ${editingProduct.name}` : ''
        }
        onClose={() => setEditingProduct(null)}
        onSubmit={onSaveProductEdit}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu cập nhật lên :3000"
        submittingLabel="Đang lưu..."
        submitting={savingProductEdit}
      >
        {editingProduct ? (
          <div className="flex-1 overflow-y-auto px-6 py-5">
            <div className="grid gap-4 text-xs sm:grid-cols-2">
              <label className="sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Tên sản phẩm hiển thị trên :3000 *
                </span>
                <input
                  type="text"
                  required
                  value={editingProduct.name}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      name: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Điểm nhấn ngắn dưới tên sản phẩm
                </span>
                <input
                  type="text"
                  value={editingProduct.subtitle}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      subtitle: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Danh mục trên Menu :3000
                </span>
                <select
                  value={editingProduct.categorySlug}
                  onChange={(e) => {
                    const nextSlug = e.target.value;
                    setEditingProduct({
                      ...editingProduct,
                      categorySlug: nextSlug,
                      volumeMl: isPerfumeCategorySlug(nextSlug)
                        ? editingProduct.volumeMl
                        : '',
                    });
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  {categoryRows.map((row) => (
                    <option key={row.category.slug} value={row.category.slug}>
                      {row.selectLabel}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Trạng thái kệ :3000
                </span>
                <select
                  value={editingProduct.status}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      status: e.target.value as ProductStatus,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value={ProductStatus.PUBLISHED}>
                    Đang bán trên :3000
                  </option>
                  <option value={ProductStatus.DRAFT}>Bản nháp ẩn</option>
                  <option value={ProductStatus.ARCHIVED}>Đã lưu trữ</option>
                </select>
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Giá niêm yết gốc (VND)
                </span>
                <input
                  type="number"
                  min={0}
                  value={editingProduct.basePriceVnd}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      basePriceVnd: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                />
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Giá bán thực tế trên :3000 (VND)
                </span>
                <input
                  type="number"
                  min={0}
                  value={editingProduct.salePriceVnd}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      salePriceVnd: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                />
              </label>

              {showCostPrice ? (
                <label className="sm:col-span-2">
                  <span className={`font-medium ${secondaryCls}`}>
                    Giá vốn nhập (VND)
                  </span>
                  <input
                    type="number"
                    min={0}
                    value={editingProduct.costPriceVnd}
                    onChange={(e) =>
                      setEditingProduct({
                        ...editingProduct,
                        costPriceVnd: e.target.value,
                      })
                    }
                    placeholder="Giữ nguyên nếu để trống"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                  />
                </label>
              ) : null}

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Thương hiệu
                </span>
                <select
                  value={editingProduct.brandId}
                  onChange={(e) => {
                    const nextBrandId = e.target.value;
                    const currentLine = editingProduct.productLineId
                      ? productLineById.get(editingProduct.productLineId)
                      : null;
                    const keepLine =
                      currentLine &&
                      (!nextBrandId || currentLine.brandId === nextBrandId);
                    setEditingProduct({
                      ...editingProduct,
                      brandId: nextBrandId,
                      productLineId: keepLine
                        ? editingProduct.productLineId
                        : '',
                    });
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value="">-- Mặc định thương hiệu TryVibe --</option>
                  {brands.map((brand) => (
                    <option key={brand.id} value={brand.id}>
                      {brand.name}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Dòng thiết kế
                </span>
                <select
                  data-testid="catalog-edit-spu-product-line-select"
                  value={editingProduct.productLineId}
                  onChange={(e) => {
                    const nextLineId = e.target.value;
                    const matched = nextLineId
                      ? productLineById.get(nextLineId)
                      : null;
                    setEditingProduct({
                      ...editingProduct,
                      productLineId: nextLineId,
                      brandId: matched?.brandId ?? editingProduct.brandId,
                    });
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value="">-- Chưa gắn Dòng thiết kế --</option>
                  {productLines
                    .filter(
                      (line) =>
                        !editingProduct.brandId ||
                        line.brandId === editingProduct.brandId,
                    )
                    .map((line) => (
                      <option key={line.id} value={line.id}>
                        {line.nameVi} ({line.code})
                      </option>
                    ))}
                </select>
              </label>

              <label className="sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Bảng thông số kích cỡ
                </span>
                <select
                  data-testid="edit-spu-size-chart-select"
                  value={editingProduct.sizeChartId}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      sizeChartId: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value="">-- Tự khớp theo danh mục --</option>
                  {sizeCharts.map((chart) => (
                    <option key={chart.id} value={chart.id}>
                      {chart.name}
                    </option>
                  ))}
                </select>
              </label>

              <div className="sm:col-span-2">
                <ProductSizeMeasurementsSection
                  defaultOpen
                  canWrite={canWriteCatalog}
                  overrideRows={editingProduct.sizeMeasurementsOverride}
                  onChangeOverride={(next) =>
                    setEditingProduct({
                      ...editingProduct,
                      sizeMeasurementsOverride: next,
                    })
                  }
                  productSizeChartRows={editingProduct.productSizeChartRows}
                  useProductSizeChartDirect={
                    editingProduct.sizeChartId ===
                      editingProduct.initialSizeChartId &&
                    editingProduct.fitType === editingProduct.initialFitType &&
                    editingProduct.categorySlug ===
                      editingProduct.initialCategorySlug
                  }
                  selectedSizeChartId={editingProduct.sizeChartId}
                  sizeCharts={sizeCharts}
                  fitCode={editingProduct.fitCode}
                  fitType={editingProduct.fitType}
                  categorySlug={editingProduct.categorySlug}
                  productName={editingProduct.name}
                  tryonGarmentCategory={editingProduct.tryonGarmentCategory}
                  activeSizeCodes={editingProduct.activeSizeCodes}
                  volumeMl={
                    editingProduct.volumeMl.trim()
                      ? Number(editingProduct.volumeMl)
                      : null
                  }
                  physicalWidthCm={
                    editingProduct.physicalWidthCm.trim()
                      ? Number(editingProduct.physicalWidthCm)
                      : null
                  }
                  inputCls={inputCls}
                  subCardCls={subCardCls}
                  mutedCls={mutedCls}
                />
              </div>

              <div className="sm:col-span-2">
                <SpuPrimaryMediaFields
                  idPrefix="edit-spu"
                  lookbookMainUrl={editingProduct.lookbookMainUrl}
                  rackFrontUrl={editingProduct.rackFrontUrl}
                  rackBackUrl={editingProduct.rackBackUrl}
                  tryonFlatAssetUrl={editingProduct.tryonFlatAssetUrl}
                  inputCls={inputCls}
                  subCardCls={subCardCls}
                  secondaryCls={secondaryCls}
                  canWrite={canWriteCatalog}
                  onNotify={onNotify}
                  onChange={(patch) =>
                    setEditingProduct({ ...editingProduct, ...patch })
                  }
                />
              </div>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Thành phần chất liệu vải
                </span>
                <input
                  type="text"
                  value={editingProduct.fabricComposition}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      fabricComposition: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Định lượng vải (vd: 240gsm)
                </span>
                <input
                  type="text"
                  value={editingProduct.fabricWeight}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      fabricWeight: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Độ co giãn vải
                </span>
                <select
                  value={editingProduct.stretchLevel}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      stretchLevel: e.target.value as StretchLevel,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value={StretchLevel.NONE}>Không co giãn</option>
                  <option value={StretchLevel.LIGHT}>Co giãn nhẹ</option>
                  <option value={StretchLevel.HIGH}>Co giãn cao</option>
                </select>
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Giới tính áp dụng
                </span>
                <select
                  value={editingProduct.gender}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      gender: e.target.value as Gender,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value={Gender.MEN}>Nam</option>
                  <option value={Gender.UNISEX}>Phi giới tính (Unisex)</option>
                </select>
              </label>

              <SpuYaMePolicyFields
                fitType={editingProduct.fitType}
                packQty={editingProduct.packQty}
                volumeMl={editingProduct.volumeMl}
                physicalWidthCm={editingProduct.physicalWidthCm}
                warrantyDays={editingProduct.warrantyDays}
                warrantyPolicy={editingProduct.warrantyPolicy}
                exchangePolicy={editingProduct.exchangePolicy}
                showVolumeMl
                inputCls={inputCls}
                secondaryCls={secondaryCls}
                onChange={(patch) =>
                  setEditingProduct({ ...editingProduct, ...patch })
                }
              />

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Vùng trang phục Phòng thử đồ AI
                </span>
                <select
                  value={editingProduct.tryonGarmentCategory}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      tryonGarmentCategory: e.target
                        .value as TryOnGarmentCategory,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value={TryOnGarmentCategory.UPPER}>
                    Thân trên (Áo / Áo khoác)
                  </option>
                  <option value={TryOnGarmentCategory.LOWER}>
                    Thân dưới (Quần)
                  </option>
                  <option value={TryOnGarmentCategory.OVERALL}>
                    Nguyên bộ (Set đồ)
                  </option>
                  <option value={TryOnGarmentCategory.NONE}>
                    Không dùng thử đồ AI
                  </option>
                </select>
              </label>

              <label className="sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Mô tả chi tiết thiết kế &amp; công năng
                </span>
                <textarea
                  rows={3}
                  value={editingProduct.description}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      description: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Ghi chú tư vấn chọn cỡ cho khách hàng
                </span>
                <input
                  type="text"
                  value={editingProduct.fitCalibrationNote}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      fitCalibrationNote: e.target.value,
                    })
                  }
                  placeholder="VD: Phom chuẩn dễ mặc; khách thích mặc rộng thoải mái có thể tăng 1 cỡ"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="flex cursor-pointer items-center gap-2 sm:col-span-2">
                <input
                  type="checkbox"
                  checked={editingProduct.isTryonEnabled}
                  onChange={(e) =>
                    setEditingProduct({
                      ...editingProduct,
                      isTryonEnabled: e.target.checked,
                    })
                  }
                  className="accent-[var(--adm-text)]"
                />
                <span>Bật Phòng thử đồ ảo AI trên trang sản phẩm :3000</span>
              </label>

              {editGlbSlot}
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      <AdminModalShell
        open={Boolean(variantForm)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thêm Màu và Kích cỡ mới"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title={
          variantForm ? `Thêm Màu / Size — ${variantForm.productName}` : ''
        }
        headerExtra={
          <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
            Tải bộ ảnh thật cho màu sắc mới để khách bấm đổi chấm màu trên
            :3000 thấy ngay ảnh tương ứng.
          </p>
        }
        onClose={() => setVariantForm(null)}
        onSubmit={onSaveNewVariant}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu Màu / Size lên :3000"
        submittingLabel="Đang tạo..."
        submitting={savingVariant}
      >
        {variantForm ? (
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
            <div className="grid gap-3.5 sm:grid-cols-2">
              <label className="sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Mã SKU *</span>
                <input
                  type="text"
                  required
                  value={variantForm.skuCode}
                  onChange={(e) =>
                    setVariantForm({
                      ...variantForm,
                      skuCode: e.target.value.toUpperCase(),
                    })
                  }
                  placeholder="TV-COOLMAX-DEN-L"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Tên màu sắc hiển thị :3000 *
                </span>
                <input
                  type="text"
                  required
                  value={variantForm.colorName}
                  onChange={(e) =>
                    setVariantForm({
                      ...variantForm,
                      colorName: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Mã chấm màu trên :3000
                </span>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    type="color"
                    aria-label="Chọn mã màu"
                    value={
                      /^#[0-9a-fA-F]{6}$/.test(variantForm.colorHex)
                        ? variantForm.colorHex
                        : '#111111'
                    }
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        colorHex: e.target.value,
                      })
                    }
                    className="h-9 w-10 rounded-lg border border-[var(--adm-border-strong)]"
                  />
                  <input
                    type="text"
                    value={variantForm.colorHex}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        colorHex: e.target.value,
                      })
                    }
                    className={`min-w-0 flex-1 rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                  />
                </div>
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Kích cỡ *
                </span>
                <select
                  value={variantForm.sizeCode}
                  onChange={(e) =>
                    setVariantForm({
                      ...variantForm,
                      sizeCode: e.target.value as SizeCode,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  {SIZE_OPTIONS.map((sz) => (
                    <option key={sz} value={sz}>
                      {sz}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Giá bán trên :3000 (VND) *
                </span>
                <input
                  type="number"
                  required
                  min={0}
                  value={variantForm.priceVnd}
                  onChange={(e) =>
                    setVariantForm({
                      ...variantForm,
                      priceVnd: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                />
              </label>

              {showCostPrice ? (
                <label>
                  <span className={`font-medium ${secondaryCls}`}>
                    Giá vốn nhập (VND)
                  </span>
                  <input
                    type="number"
                    min={0}
                    value={variantForm.costPriceVnd}
                    onChange={(e) =>
                      setVariantForm({
                        ...variantForm,
                        costPriceVnd: e.target.value,
                      })
                    }
                    placeholder="Tùy chọn"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                  />
                </label>
              ) : null}

              <label>
                <span className={`font-medium ${secondaryCls}`}>
                  Trọng lượng đóng gói (gram)
                </span>
                <input
                  type="number"
                  min={0}
                  value={variantForm.weightGrams}
                  onChange={(e) =>
                    setVariantForm({
                      ...variantForm,
                      weightGrams: e.target.value,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                />
              </label>

              <label className={showCostPrice ? '' : 'sm:col-span-2'}>
                <span className={`font-medium ${secondaryCls}`}>
                  Mã vạch sản phẩm
                </span>
                <input
                  type="text"
                  value={variantForm.barcode}
                  onChange={(e) =>
                    setVariantForm({ ...variantForm, barcode: e.target.value })
                  }
                  placeholder="Tùy chọn"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <p className="font-semibold">
                Bộ 3 ảnh thật của màu &ldquo;{variantForm.colorName}&rdquo; trên
                kệ :3000
              </p>
              <SpuPrimaryMediaFields
                idPrefix="variant-media"
                hideTryonSlot
                compact
                lookbookMainUrl={variantForm.lookbookMainUrl}
                rackFrontUrl={variantForm.rackFrontUrl}
                rackBackUrl={variantForm.rackBackUrl}
                inputCls={inputCls}
                subCardCls={subCardCls}
                secondaryCls={secondaryCls}
                canWrite={canWriteCatalog}
                onNotify={onNotify}
                onChange={(patch) =>
                  setVariantForm((prev) =>
                    prev
                      ? {
                          ...prev,
                          ...(patch.lookbookMainUrl !== undefined
                            ? { lookbookMainUrl: patch.lookbookMainUrl }
                            : {}),
                          ...(patch.rackFrontUrl !== undefined
                            ? { rackFrontUrl: patch.rackFrontUrl }
                            : {}),
                          ...(patch.rackBackUrl !== undefined
                            ? { rackBackUrl: patch.rackBackUrl }
                            : {}),
                        }
                      : prev,
                  )
                }
              />
            </div>
          </div>
        ) : null}
      </AdminModalShell>
    </>
  );
}
