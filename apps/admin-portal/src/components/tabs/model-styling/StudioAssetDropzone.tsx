'use client';

import {
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  resolveStudioAssetUrl,
  uploadStudioAsset,
  type StudioAssetPurpose,
  type UploadedStudioAssetDto,
} from '@/lib/admin-model-styling-api';

export interface StudioAssetDropzoneProps {
  label: string;
  assetPurpose: StudioAssetPurpose;
  value: string | null | undefined;
  onChange: (url: string, meta?: UploadedStudioAssetDto) => void;
  onClear?: () => void;
  accept?: string;
  hintVi?: string;
  requireAlphaWarning?: boolean;
  checkerboardPreview?: boolean;
  darkMode?: boolean;
  compact?: boolean;
  disabled?: boolean;
}

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024; // 12MB safety cap

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể đọc dữ liệu ảnh từ thiết bị.'));
      }
    };
    reader.onerror = () => {
      reject(new Error('Đọc tệp ảnh thất bại. Vui lòng thử lại.'));
    };
    reader.readAsDataURL(file);
  });
}

export function StudioAssetDropzone({
  label,
  assetPurpose,
  value,
  onChange,
  onClear,
  accept = 'image/png,image/webp,image/jpeg',
  hintVi,
  requireAlphaWarning = false,
  checkerboardPreview = false,
  darkMode = false,
  compact = false,
  disabled = false,
}: StudioAssetDropzoneProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastMeta, setLastMeta] = useState<UploadedStudioAssetDto | null>(null);

  const resolvedPreview = resolveStudioAssetUrl(value);

  const handleFile = async (file: File | null | undefined) => {
    if (!file || disabled) return;
    setErrorMsg(null);

    if (!file.type.startsWith('image/')) {
      setErrorMsg('Chỉ chấp nhận tệp ảnh (PNG, WebP hoặc JPG).');
      return;
    }

    if (requireAlphaWarning && file.type !== 'image/png' && file.type !== 'image/webp') {
      setErrorMsg(
        'Mặt nạ bàn tay bắt buộc dùng tệp PNG/WebP có kênh trong suốt (Alpha).',
      );
      return;
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      setErrorMsg('Dung lượng ảnh vượt quá 12 MB. Vui lòng tối ưu kích thước ảnh.');
      return;
    }

    setUploading(true);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const res = await uploadStudioAsset({
        assetPurpose,
        fileName: file.name,
        imageBase64: dataUrl,
      });

      if (!res.ok || !res.data?.url) {
        setErrorMsg(
          res.error?.message ||
            'Không thể tải ảnh lên kho lưu trữ ảnh sản phẩm. Vui lòng kiểm tra kết nối máy chủ.',
        );
        return;
      }

      if (requireAlphaWarning && res.data.hasAlpha === false) {
        setErrorMsg(
          'Cảnh báo: Tệp vừa tải lên không phát hiện kênh trong suốt (Alpha). Vui lòng tải bản PNG nền trong suốt để che đúng phần ngón tay.',
        );
      }

      setLastMeta(res.data);
      onChange(res.data.url, res.data);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Lỗi không xác định khi tải ảnh lên.',
      );
    } finally {
      setUploading(false);
      if (inputRef.current) {
        inputRef.current.value = '';
      }
    }
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    void handleFile(file);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!disabled) setDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    const file = event.dataTransfer.files?.[0];
    void handleFile(file);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label
          htmlFor={inputId}
          className={`text-xs font-semibold ${
            'text-[var(--adm-text)]'
          }`}
        >
          {label}
        </label>
        <span
          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
            'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
          }`}
        >
          Kho ảnh sản phẩm
        </span>
      </div>

      {requireAlphaWarning ? (
        <p className="rounded-xl border border-amber-500/35 bg-amber-500/15 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">
          Yêu cầu bắt buộc: tệp <strong>PNG có nền trong suốt</strong>{' '}
          chỉ giữ phần bàn tay/ngón tay để lớp mặt nạ đè tự nhiên lên quai túi.
        </p>
      ) : null}

      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => {
          if (!disabled && !uploading) inputRef.current?.click();
        }}
        onKeyDown={(event) => {
          if (
            !disabled &&
            !uploading &&
            (event.key === 'Enter' || event.key === ' ')
          ) {
            event.preventDefault();
            inputRef.current?.click();
          }
        }}
        className={`relative flex items-center gap-3 rounded-2xl border border-dashed transition-colors ${
          compact ? 'p-2.5' : 'p-3'
        } ${
          disabled
            ? 'cursor-not-allowed opacity-55'
            : 'cursor-pointer'
        } ${
          dragging
            ? 'border-[var(--adm-text)] bg-[var(--adm-surface-subtle)]'
            : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] hover:border-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
        }`}
      >
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          accept={accept}
          disabled={disabled || uploading}
          onChange={handleInputChange}
          className="sr-only"
        />

        {resolvedPreview ? (
          <div
            className={`relative shrink-0 overflow-hidden rounded-xl border border-[var(--adm-border-strong)] ${
              compact ? 'h-14 w-11' : 'h-20 w-16'
            }`}
            style={
              checkerboardPreview || requireAlphaWarning
                ? {
                    backgroundImage:
                      'linear-gradient(45deg, #E4E4E7 25%, transparent 25%), linear-gradient(-45deg, #E4E4E7 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #E4E4E7 75%), linear-gradient(-45deg, transparent 75%, #E4E4E7 75%)',
                    backgroundSize: '12px 12px',
                    backgroundPosition: '0 0, 0 6px, 6px -6px, -6px 0px',
                    backgroundColor: '#F4F4F5',
                  }
                : undefined
            }
          >
            <img
              src={resolvedPreview}
              alt={label}
              className="h-full w-full object-cover"
            />
          </div>
        ) : (
          <div
            className={`flex shrink-0 items-center justify-center rounded-xl border border-[var(--adm-border)] font-mono text-[10px] ${
              compact ? 'h-14 w-11' : 'h-20 w-16'
            } ${
              'bg-[var(--adm-surface)] text-[var(--adm-text)]'
            }`}
          >
            {uploading ? '...' : '3:4'}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <p
            className={`text-xs font-medium ${
              'text-[var(--adm-text)]'
            }`}
          >
            {uploading
              ? 'Đang tải lên kho lưu trữ ảnh...'
              : resolvedPreview
                ? 'Kéo thả hoặc nhấp để thay thế ảnh'
                : 'Kéo thả ảnh vào đây hoặc nhấp chọn tệp'}
          </p>
          {hintVi ? (
            <p
              className={`mt-0.5 text-[11px] ${
                'text-[var(--adm-text-muted)]'
              }`}
            >
              {hintVi}
            </p>
          ) : null}
          {value ? (
            <p
              title={value}
              className={`mt-1 max-w-[260px] truncate font-mono text-[10px] ${
                'text-[var(--adm-text)]'
              }`}
            >
              {value}
            </p>
          ) : null}
          {lastMeta?.width && lastMeta?.height ? (
            <p className="mt-0.5 font-mono text-[10px] text-emerald-600 tabular-nums dark:text-emerald-300">
              {lastMeta.width}×{lastMeta.height}px
              {lastMeta.hasAlpha ? ' · Nền trong suốt' : ''}
            </p>
          ) : null}
        </div>

        {value && onClear && !disabled ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setLastMeta(null);
              setErrorMsg(null);
              onClear();
            }}
            className="shrink-0 rounded-full border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[10.5px] font-medium text-rose-700 transition hover:bg-rose-500/25 dark:text-rose-300"
          >
            Gỡ ảnh
          </button>
        ) : null}
      </div>

      {errorMsg ? (
        <p
          role="alert"
          className={`text-[11px] font-medium ${
            darkMode ? 'text-rose-300' : 'text-rose-700'
          }`}
        >
          {errorMsg}
        </p>
      ) : null}
    </div>
  );
}
