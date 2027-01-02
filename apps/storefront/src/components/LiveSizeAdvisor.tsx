'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { YAME_FIT_LABELS_VI, normalizeYaMeFitType, type ProductSpuDto } from '@atelier/contracts';
import {
  AnatomicalFitVisualizer,
  BODY_FIT_PREFERENCE_OPTIONS,
  BODY_PROFILE_UPDATED_EVENT,
  CANONICAL_SIZE_CODES,
  isCanonicalSizeCode,
  loadSharedBodyProfile,
  recommendMensEuShoeSize,
  recommendMensWaistSize,
  saveSharedBodyProfile,
  type BodyProfileFitPreference,
  type CanonicalSizeCode,
  type ExtendedSizeRecommendResponse,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { apiFetch } from '@/lib/api-client';

export interface LiveSizeAdvisorProps {
  products: ProductSpuDto[];
  lockedProduct?: ProductSpuDto;
  selectedSize?: CanonicalSizeCode;
  onSelectSize?: (size: CanonicalSizeCode) => void;
  onRecommendedSize?: (
    size: CanonicalSizeCode,
    response: ExtendedSizeRecommendResponse,
  ) => void;
  embedded?: boolean;
}

export function LiveSizeAdvisor({
  products,
  lockedProduct,
  selectedSize,
  onSelectSize,
  onRecommendedSize,
  embedded = false,
}: LiveSizeAdvisorProps) {
  const activeProducts = lockedProduct ? [lockedProduct] : products;
  const [selectedSlug, setSelectedSlug] = useState(
    lockedProduct?.slug ?? products[0]?.slug ?? '',
  );
  const [savedProfile, setSavedProfile] = useState<SharedBodyProfileV1 | null>(
    null,
  );
  const [formOpen, setFormOpen] = useState(false);
  const [showOptional, setShowOptional] = useState(false);
  const [heightCm, setHeightCm] = useState(172);
  const [weightKg, setWeightKg] = useState(66);
  const [chestCm, setChestCm] = useState('');
  const [waistCm, setWaistCm] = useState('');
  const [footLengthCm, setFootLengthCm] = useState('26.0');
  const [fitPreference, setFitPreference] =
    useState<BodyProfileFitPreference>('TRUE_TO_SIZE');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ExtendedSizeRecommendResponse | null>(
    null,
  );
  const [previewSize, setPreviewSize] = useState<CanonicalSizeCode>('L');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const targetProduct =
    lockedProduct ??
    activeProducts.find((p) => p.slug === selectedSlug) ??
    activeProducts[0] ??
    null;
  const targetProductId = targetProduct?.id ?? null;
  const targetProductRef = useRef<ProductSpuDto | null>(targetProduct);
  targetProductRef.current = targetProduct;

  const requestRecommendation = useCallback(
    async (
      product: ProductSpuDto,
      profileInput: {
        heightCm: number;
        weightKg: number;
        chestCm?: number;
        waistCm?: number;
        footLengthCm?: number;
        fitPreference: BodyProfileFitPreference;
      },
      persistProfile: boolean,
    ) => {
      setLoading(true);
      setErrorMessage(null);

      const payload: Record<string, unknown> = {
        productId: product.id,
        productSlug: product.slug,
        slug: product.slug,
        heightCm: profileInput.heightCm,
        weightKg: profileInput.weightKg,
        fitPreference: profileInput.fitPreference,
      };
      if (profileInput.chestCm && profileInput.chestCm >= 70) {
        payload.chestCm = profileInput.chestCm;
        payload.bustCm = profileInput.chestCm;
      }
      if (profileInput.waistCm && profileInput.waistCm >= 55) {
        payload.waistCm = profileInput.waistCm;
      }

      const res = await apiFetch<ExtendedSizeRecommendResponse>(
        '/bff/v1/storefront/size-recommend',
        {
          method: 'POST',
          skipAuthRefresh: true,
          body: JSON.stringify(payload),
        },
      );

      if (res.ok && res.data) {
        const recSize: CanonicalSizeCode = isCanonicalSizeCode(
          res.data.recommendedSize,
        )
          ? res.data.recommendedSize
          : 'L';
        setResult(res.data);
        setPreviewSize(recSize);

        if (persistProfile) {
          const waistCode = recommendMensWaistSize(
            profileInput.waistCm,
            profileInput.weightKg,
          );
          const shoeCode =
            profileInput.footLengthCm && profileInput.footLengthCm >= 22
              ? recommendMensEuShoeSize(profileInput.footLengthCm)
              : undefined;
          const nextProfile: SharedBodyProfileV1 = {
            heightCm: profileInput.heightCm,
            weightKg: profileInput.weightKg,
            ...(profileInput.chestCm ? { chestCm: profileInput.chestCm } : {}),
            ...(profileInput.waistCm ? { waistCm: profileInput.waistCm } : {}),
            ...(profileInput.footLengthCm
              ? { footLengthCm: profileInput.footLengthCm }
              : {}),
            fitPreference: profileInput.fitPreference,
            recommendedSize: recSize,
            recommendedWaistSize: waistCode,
            ...(shoeCode ? { recommendedShoeSize: shoeCode } : {}),
            updatedAt: Date.now(),
          };
          saveSharedBodyProfile(nextProfile);
          setSavedProfile(nextProfile);
          setFormOpen(false);
        }

        onRecommendedSize?.(recSize, res.data);
      } else {
        setResult(null);
        setErrorMessage(
          res.error?.message ||
            'Chưa thể kết nối hệ thống tư vấn size để tính cỡ trang phục từ bảng số đo thực tế.',
        );
      }

      setLoading(false);
    },
    [onRecommendedSize],
  );

  useEffect(() => {
    const syncFromStorage = () => {
      const existing = loadSharedBodyProfile();
      setSavedProfile(existing);
      if (existing) {
        setHeightCm(existing.heightCm);
        setWeightKg(existing.weightKg);
        setChestCm(existing.chestCm ? String(existing.chestCm) : '');
        setWaistCm(existing.waistCm ? String(existing.waistCm) : '');
        if (existing.footLengthCm) {
          setFootLengthCm(String(existing.footLengthCm));
        }
        setFitPreference(existing.fitPreference);
        const currentTarget = targetProductRef.current;
        if (currentTarget) {
          void requestRecommendation(currentTarget, existing, false);
        }
      }
    };

    syncFromStorage();

    const onProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SharedBodyProfileV1>).detail;
      const latest = detail ?? loadSharedBodyProfile();
      if (!latest) return;
      setSavedProfile(latest);
      setHeightCm(latest.heightCm);
      setWeightKg(latest.weightKg);
      setChestCm(latest.chestCm ? String(latest.chestCm) : '');
      setWaistCm(latest.waistCm ? String(latest.waistCm) : '');
      if (latest.footLengthCm) setFootLengthCm(String(latest.footLengthCm));
      setFitPreference(latest.fitPreference);
    };

    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
    return () => {
      window.removeEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
    };
  }, [requestRecommendation, targetProductId]);

  useEffect(() => {
    if (selectedSize) setPreviewSize(selectedSize);
  }, [selectedSize]);

  const handleCalculateSize = async () => {
    if (!targetProduct) return;
    const parsedChest = chestCm ? Number(chestCm) : undefined;
    const parsedWaist = waistCm ? Number(waistCm) : undefined;
    const parsedFoot = footLengthCm ? Number(footLengthCm) : undefined;

    await requestRecommendation(
      targetProduct,
      {
        heightCm,
        weightKg,
        chestCm:
          parsedChest && Number.isFinite(parsedChest) && parsedChest >= 70
            ? parsedChest
            : undefined,
        waistCm:
          parsedWaist && Number.isFinite(parsedWaist) && parsedWaist >= 55
            ? parsedWaist
            : undefined,
        footLengthCm:
          parsedFoot && Number.isFinite(parsedFoot) && parsedFoot >= 22
            ? parsedFoot
            : undefined,
        fitPreference,
      },
      true,
    );
  };

  const recommendedCanonical: CanonicalSizeCode =
    result && isCanonicalSizeCode(result.recommendedSize)
      ? result.recommendedSize
      : 'L';

  const availableSizesForProduct = targetProduct
    ? CANONICAL_SIZE_CODES.map((code) => ({
        sizeCode: code,
        inStock: targetProduct.variants.some((v) =>
          v.skus.some((s) => s.sizeCode === code && s.inStock),
        ),
      }))
    : undefined;

  const waistPreview = recommendMensWaistSize(
    waistCm ? Number(waistCm) : undefined,
    weightKg,
  );
  const shoePreview = recommendMensEuShoeSize(Number(footLengthCm) || 26);

  return (
    <section
      data-testid="live-size-advisor"
      className={
        embedded
          ? 'rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-5'
          : 'border-y border-[#E5E5E3] bg-[#F6F6F5] py-12'
      }
    >
      <div className={embedded ? 'space-y-4' : 'mx-auto max-w-[1200px] px-5 lg:px-[50px]'}>
        <div
          className={
            embedded ? 'space-y-4' : 'grid gap-8 lg:grid-cols-[1.02fr_1.08fr]'
          }
        >
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
              Cố vấn Size Nam · Phom F1–F5 · Quần 29–36 · Giày 39–45
            </p>
            <h2
              className={`mt-1.5 font-semibold tracking-tight text-[#111111] ${
                embedded ? 'text-xl sm:text-2xl' : 'text-2xl lg:text-3xl'
              }`}
            >
              Trạm đo phom Nam 4 vùng &amp; quy đổi đa danh mục
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-[#666660] sm:text-sm">
              Nhập chiều cao, cân nặng và chiều dài bàn chân để đồng bộ Size Áo/Short (S–XXL), Quần Jeans/Tây (29–36) và Giày/Dép Nam (39–45).
            </p>

            {!savedProfile && !formOpen ? (
              <div className="mt-5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5">
                <p className="text-xs leading-relaxed text-[#666660]">
                  Bạn chưa lưu hồ sơ số đo Nam. Nhấn bên dưới để tính kích cỡ chuẩn cho{' '}
                  <strong className="text-[#111111]">
                    Vai · Ngực · Lưng quần · Bàn chân
                  </strong>
                  .
                </p>
                <button
                  type="button"
                  data-testid="live-size-advisor-cta"
                  onClick={() => setFormOpen(true)}
                  className="mt-4 h-[44px] w-full cursor-pointer rounded-none bg-[#1C2024] px-5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Tính chuẩn Size Nam trong 5 giây
                </button>
              </div>
            ) : null}

            {savedProfile && !formOpen ? (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-3 text-xs">
                <div className="text-[#111111]">
                  <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666660]">
                    Hồ sơ số đo Nam của bạn
                  </span>
                  <p className="mt-0.5 font-mono font-semibold tabular-nums text-[#111111]">
                    {savedProfile.heightCm}cm · {savedProfile.weightKg}kg · Quần{' '}
                    {savedProfile.recommendedWaistSize ?? waistPreview} · Giày{' '}
                    {savedProfile.recommendedShoeSize ?? shoePreview}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="live-size-advisor-edit-btn"
                  onClick={() => setFormOpen(true)}
                  className="cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-3.5 py-1.5 text-[11px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                >
                  Chỉnh số đo
                </button>
              </div>
            ) : null}

            {formOpen ? (
              <div
                data-testid="live-size-advisor-form"
                className="mt-5 space-y-4 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5"
              >
                {!lockedProduct && activeProducts.length > 1 ? (
                  <div>
                    <label
                      htmlFor="advisor-product"
                      className="block text-xs font-semibold uppercase tracking-[0.12em] text-[#666660]"
                    >
                      Chọn thiết kế cần đối chiếu
                    </label>
                    <select
                      id="advisor-product"
                      value={selectedSlug}
                      onChange={(event) => {
                        setSelectedSlug(event.target.value);
                        setResult(null);
                      }}
                      className="mt-1.5 h-[42px] w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-3 text-sm text-[#111111] outline-none focus:border-[#111111]"
                    >
                      {activeProducts.map((product) => (
                        <option key={product.slug} value={product.slug}>
                          {product.name} (
                          {YAME_FIT_LABELS_VI[normalizeYaMeFitType(product.fitType)]})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-3.5">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="advisor-height" className="font-medium text-[#666660]">
                        Chiều cao Nam
                      </label>
                      <span className="font-mono font-semibold tabular-nums text-[#111111]">
                        {heightCm} cm
                      </span>
                    </div>
                    <input
                      id="advisor-height"
                      data-testid="live-size-height-slider"
                      type="range"
                      min={155}
                      max={195}
                      value={heightCm}
                      onChange={(event) => setHeightCm(Number(event.target.value))}
                      className="mt-2 w-full accent-[#1C2024]"
                    />
                  </div>

                  <div className="rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-3.5">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="advisor-weight" className="font-medium text-[#666660]">
                        Cân nặng
                      </label>
                      <span className="font-mono font-semibold tabular-nums text-[#111111]">
                        {weightKg} kg
                      </span>
                    </div>
                    <input
                      id="advisor-weight"
                      data-testid="live-size-weight-slider"
                      type="range"
                      min={48}
                      max={105}
                      value={weightKg}
                      onChange={(event) => setWeightKg(Number(event.target.value))}
                      className="mt-2 w-full accent-[#1C2024]"
                    />
                  </div>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setShowOptional((prev) => !prev)}
                    className="cursor-pointer text-xs font-medium text-[#111111] underline underline-offset-4 hover:text-[#666660]"
                  >
                    {showOptional
                      ? 'Ẩn thông số Ngực · Lưng quần · Dài chân'
                      : '+ Bổ sung Vòng ngực · Lưng quần (29–36) · Dài chân (Giày 39–45)'}
                  </button>
                  {showOptional ? (
                    <div className="mt-2.5 grid grid-cols-3 gap-2.5">
                      <label className="text-[11px] text-[#666660]">
                        Vòng ngực (cm)
                        <input
                          type="number"
                          min={75}
                          max={135}
                          placeholder="VD: 96"
                          value={chestCm}
                          onChange={(e) => setChestCm(e.target.value)}
                          className="mt-1 w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#111111] outline-none focus:border-[#111111]"
                        />
                      </label>
                      <label className="text-[11px] text-[#666660]">
                        Lưng quần (cm)
                        <input
                          type="number"
                          min={64}
                          max={115}
                          placeholder="VD: 80"
                          value={waistCm}
                          onChange={(e) => setWaistCm(e.target.value)}
                          className="mt-1 w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#111111] outline-none focus:border-[#111111]"
                        />
                      </label>
                      <label className="text-[11px] text-[#666660]">
                        Dài bàn chân (cm)
                        <input
                          type="number"
                          step="0.5"
                          min={23}
                          max={30}
                          placeholder="26.0"
                          value={footLengthCm}
                          onChange={(e) => setFootLengthCm(e.target.value)}
                          className="mt-1 w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#111111] outline-none focus:border-[#111111]"
                        />
                      </label>
                    </div>
                  ) : null}
                </div>

                <div>
                  <p className="text-xs font-medium text-[#666660]">
                    Gu phom Nam ưu tiên (F1–F5)
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {BODY_FIT_PREFERENCE_OPTIONS.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setFitPreference(option.value)}
                        className={`cursor-pointer rounded-none border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                          fitPreference === option.value
                            ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                            : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="live-size-submit-btn"
                    disabled={loading}
                    onClick={() => void handleCalculateSize()}
                    className="h-[42px] flex-1 cursor-pointer rounded-none bg-[#1C2024] px-4 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                  >
                    {loading
                      ? 'Đang phân tích phom Nam...'
                      : 'Tính & Lưu Size Nam của tôi'}
                  </button>
                  {savedProfile ? (
                    <button
                      type="button"
                      onClick={() => setFormOpen(false)}
                      className="h-[42px] cursor-pointer rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-4 text-xs font-medium text-[#666660] hover:border-[#111111] hover:text-[#111111]"
                    >
                      Hủy
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex flex-col justify-between rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 text-[#111111]">
            {!result && !errorMessage ? (
              <div className="my-auto py-6 text-center">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                  Chưa có kết quả tính toán
                </p>
                <h3 className="mt-2 text-2xl font-semibold text-[#111111]">
                  Nhập số đo để đồng bộ Size Áo · Quần · Giày
                </h3>
                <p className="mx-auto mt-2.5 max-w-md text-xs leading-relaxed text-[#666660]">
                  Ước tính nhanh hiện tại: Quần Jeans/Tây{' '}
                  <strong className="tabular-nums text-[#111111]">
                    Size {waistPreview}
                  </strong>{' '}
                  · Giày Nam{' '}
                  <strong className="tabular-nums text-[#111111]">
                    Size {shoePreview}
                  </strong>
                  .
                </p>
              </div>
            ) : errorMessage ? (
              <div className="my-auto rounded-none border border-[#C81E1E]/25 bg-[#FEF2F2] p-5 text-sm text-[#C81E1E]">
                <p className="font-semibold uppercase tracking-[0.12em]">
                  Thông báo kết nối
                </p>
                <p className="mt-2 text-xs leading-relaxed text-[#111111]">
                  {errorMessage}
                </p>
              </div>
            ) : result ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-end justify-between gap-2 border-b border-[#E5E5E3] pb-3.5">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#15803D]">
                      Đề xuất thực tế theo phom Nam F1–F5
                    </p>
                    <h3
                      data-testid="live-size-recommended-result"
                      className="mt-1 text-3xl font-bold text-[#111111]"
                    >
                      Áo/Short {result.recommendedSize} · Quần {waistPreview} · Giày {shoePreview}
                    </h3>
                  </div>
                  <p className="font-mono text-sm font-semibold tabular-nums text-[#15803D]">
                    Tin cậy {Math.round(result.confidence * 100)}/100
                  </p>
                </div>

                <AnatomicalFitVisualizer
                  recommendedSize={recommendedCanonical}
                  selectedSize={previewSize}
                  onSelectSize={(nextSize) => {
                    setPreviewSize(nextSize);
                    onSelectSize?.(nextSize);
                  }}
                  fitZones={result.fitZones}
                  allSizesFitZones={result.allSizesFitZones}
                  availableSizes={availableSizesForProduct}
                  estimatedMeasurements={result.estimatedMeasurements}
                  rationaleVi={result.rationaleVi}
                  crowdAdjusted={Boolean(result.crowdAdjusted)}
                  crowdAdjustmentReason={result.crowdAdjustmentReason ?? null}
                  theme="light"
                  compact={embedded}
                />

                {result.fitNotes.length > 0 ? (
                  <ul className="space-y-1 text-xs text-[#666660]">
                    {result.fitNotes.slice(0, 3).map((note) => (
                      <li key={note}>• {note}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
