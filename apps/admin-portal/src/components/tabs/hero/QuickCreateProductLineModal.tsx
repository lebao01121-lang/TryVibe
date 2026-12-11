'use client';

import { useState, type FormEvent } from 'react';
import {
  BrandProductLineStatus,
  BrandType,
  type BrandDto,
  type BrandProductLineDto,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';
import {
  BRAND_TYPE_LABELS,
  buildCanonicalProductLineUrl,
  buildProductLineCode,
  slugifyVi,
} from './hero-merchandising-utils';

export interface QuickCreateProductLineModalProps {
  brand: BrandDto;
  darkMode: boolean;
  onClose: () => void;
  onCreated: (line: BrandProductLineDto) => void;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
}

function unwrapLineDto(data: unknown): BrandProductLineDto | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  if (rec.item && typeof rec.item === 'object') {
    return rec.item as BrandProductLineDto;
  }
  if (rec.line && typeof rec.line === 'object') {
    return rec.line as BrandProductLineDto;
  }
  if (typeof rec.id === 'string' && typeof rec.slug === 'string') {
    return data as BrandProductLineDto;
  }
  return null;
}

export function QuickCreateProductLineModal({
  brand,
  darkMode,
  onClose,
  onCreated,
  onNotify,
}: QuickCreateProductLineModalProps) {
  const [nameVi, setNameVi] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [code, setCode] = useState('');
  const [codeTouched, setCodeTouched] = useState(false);
  const [signatureMaterial, setSignatureMaterial] = useState('');
  const [storyVi, setStoryVi] = useState('');
  const [enable3dRack, setEnable3dRack] = useState(true);
  const [status, setStatus] = useState<BrandProductLineStatus>(
    BrandProductLineStatus.ACTIVE,
  );
  const [ngayHetHan, setNgayHetHan] = useState('');
  const [licensorName, setLicensorName] = useState('');
  const [saving, setSaving] = useState(false);

  const needsCopyrightPrompt = brand.brandType !== BrandType.IN_HOUSE_ATELIER;
  const effectiveSlug = slug.trim() || slugifyVi(nameVi);
  const effectiveCode =
    code.trim().toUpperCase() || buildProductLineCode(brand.slug, nameVi);
  const previewCanonicalUrl = buildCanonicalProductLineUrl(
    brand.slug,
    effectiveSlug,
  );

  const handleNameChange = (nextName: string) => {
    setNameVi(nextName);
    if (!slugTouched) {
      setSlug(slugifyVi(nextName));
    }
    if (!codeTouched) {
      setCode(buildProductLineCode(brand.slug, nextName));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();

    const trimmedName = nameVi.trim();
    if (trimmedName.length < 2 || !effectiveSlug) {
      onNotify({
        kind: 'error',
        title: 'THIẾU TÊN DÒNG SẢN PHẨM',
        message: 'Vui lòng nhập tên dòng sản phẩm hợp lệ (tối thiểu 2 ký tự).',
      });
      return;
    }

    const payload: Record<string, unknown> = {
      brandId: brand.id,
      nameVi: trimmedName,
      slug: effectiveSlug,
      code: effectiveCode,
      signatureMaterial: signatureMaterial.trim() || null,
      storyVi: storyVi.trim() || null,
      enable3dRack,
      status,
      lookbookMoodPreset: 'ATELIER_GOLD',
    };

    if (ngayHetHan.trim()) {
      const parsed = new Date(`${ngayHetHan.trim()}T23:59:59+07:00`);
      if (!Number.isNaN(parsed.getTime())) {
        payload.ngayHetHan = parsed.toISOString();
      }
    }
    if (licensorName.trim()) {
      payload.licensorName = licensorName.trim();
    }

    setSaving(true);
    const res = await adminFetch<unknown>('/api/v1/admin/product-lines', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setSaving(false);

    if (res.ok) {
      const created = unwrapLineDto(res.data);
      if (created) {
        onNotify({
          kind: 'success',
          title: 'ĐÃ TẠO DÒNG SẢN PHẨM MỚI',
          message: `Đã tạo "${created.nameVi}" thuộc ${brand.name} và tự động chọn vào Hero.`,
        });
        onCreated(created);
        return;
      }
    }

    onNotify({
      kind: 'error',
      title: 'TẠO DÒNG SẢN PHẨM THẤT BẠI',
      message:
        res.error?.message ||
        'Không thể tạo dòng sản phẩm mới. Vui lòng kiểm tra mã / slug có bị trùng không.',
    });
  };

  const cardCls = darkMode
    ? 'border-[#B08A4A]/40 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/30 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const secondaryCls = darkMode ? 'text-[#DFD2C2]' : 'text-[#5C4B41]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]';

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-modal-layer="nested"
      data-testid="quick-create-product-line-modal"
      aria-label="Tạo nhanh Dòng sản phẩm"
      className="fixed inset-0 z-[85] flex items-center justify-center bg-[#0D0805]/75 p-4 sm:p-6 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        className={`flex max-h-[86vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl border shadow-2xl ${cardCls}`}
      >
        {/* Pinned Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Tạo nhanh Dòng sản phẩm · {brand.name}
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Thêm Dòng sản phẩm cho {brand.name}
            </h3>
            <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
              Loại thương hiệu: {BRAND_TYPE_LABELS[brand.brandType]} · Xuất xứ:{' '}
              {brand.originCountry || 'Việt Nam'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs transition-colors hover:border-[#B08A4A]"
          >
            Đóng ✕
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="adm-modal-scroll min-h-0 flex-1 space-y-3.5 overflow-y-auto overscroll-contain px-6 py-4 text-xs">
          <label className="block">
            <span className={secondaryCls}>Tên dòng sản phẩm (Tiếng Việt) *</span>
            <input
              type="text"
              required
              autoFocus
              value={nameVi}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder="VD: Dòng Lụa Tơ Tằm & Linen Hữu Cơ"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className={secondaryCls}>Đường dẫn Slug *</span>
              <input
                type="text"
                required
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value);
                }}
                placeholder="lua-to-tam-linen-huu-co"
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={secondaryCls}>Mã dòng sản phẩm (Code)</span>
              <input
                type="text"
                value={code}
                onChange={(e) => {
                  setCodeTouched(true);
                  setCode(e.target.value.toUpperCase());
                }}
                placeholder="TVA-SILK-LINEN"
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </label>
          </div>

          <div className={`rounded-xl border px-3.5 py-2 font-mono text-[11px] ${subCardCls}`}>
            <span className={mutedCls}>URL chuẩn Storefront: </span>
            <strong className={goldTextCls}>{previewCanonicalUrl}</strong>
          </div>

          <label className="block">
            <span className={secondaryCls}>Chất liệu đặc trưng</span>
            <input
              type="text"
              value={signatureMaterial}
              onChange={(e) => setSignatureMaterial(e.target.value)}
              placeholder="VD: 100% Lụa Tơ Tằm Bảo Lộc 19 Momme & Linen Bỉ"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className={secondaryCls}>Câu chuyện dòng sản phẩm</span>
            <textarea
              rows={2}
              value={storyVi}
              onChange={(e) => setStoryVi(e.target.value)}
              placeholder="Mô tả ngắn gọn triết lý cắt may và cảm hứng bộ sưu tập..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className={secondaryCls}>Trạng thái hiển thị</span>
              <select
                value={status}
                onChange={(e) =>
                  setStatus(e.target.value as BrandProductLineStatus)
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value={BrandProductLineStatus.ACTIVE}>
                  Đang hoạt động (ACTIVE)
                </option>
                <option value={BrandProductLineStatus.DRAFT}>
                  Bản nháp (DRAFT)
                </option>
              </select>
            </label>

            <label className="flex cursor-pointer items-center gap-2 self-end pb-2">
              <input
                type="checkbox"
                checked={enable3dRack}
                onChange={(e) => setEnable3dRack(e.target.checked)}
                className="accent-[#B08A4A]"
              />
              <span>Bật giá treo 3D riêng trên trang Dòng SP</span>
            </label>
          </div>

          {needsCopyrightPrompt ? (
            <div
              className={`space-y-2.5 rounded-2xl border p-3.5 ${
                darkMode
                  ? 'border-amber-500/40 bg-amber-950/25'
                  : 'border-amber-400/50 bg-amber-50/75'
              }`}
            >
              <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                Thông tin Bản quyền / Hợp đồng cấp phép ({BRAND_TYPE_LABELS[brand.brandType]})
              </p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="block">
                  <span className={secondaryCls}>Ngày hết hạn bản quyền</span>
                  <input
                    type="date"
                    value={ngayHetHan}
                    onChange={(e) => setNgayHetHan(e.target.value)}
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>
                <label className="block">
                  <span className={secondaryCls}>Đơn vị cấp phép</span>
                  <input
                    type="text"
                    value={licensorName}
                    onChange={(e) => setLicensorName(e.target.value)}
                    placeholder={`VD: ${brand.name} Licensing`}
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                  />
                </label>
              </div>
            </div>
          ) : null}
        </div>

        {/* Pinned Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#B08A4A]/20 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs transition-colors hover:border-[#B08A4A]"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={saving}
            data-testid="quick-create-line-submit"
            className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
              darkMode
                ? 'bg-[#EBCF8F] text-[#1C1410]'
                : 'bg-[#1C1410] text-[#EBCF8F]'
            }`}
          >
            {saving ? 'Đang tạo...' : 'Tạo & Chọn ngay'}
          </button>
        </div>
      </form>
    </div>
  );
}
