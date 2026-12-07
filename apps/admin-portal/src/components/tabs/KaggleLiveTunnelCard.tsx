'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AdminLiveVideoTunnelStatusSchema,
  Role,
  formatRoleLabelVi,
  getRoleDescriptionVi,
  type AdminLiveVideoTunnelProvider,
  type AdminLiveVideoTunnelStatus,
  type AdminLiveVideoTunnelUpdateRequest,
} from '@atelier/contracts';
import { RefreshIcon, SparklesIcon } from '@/components/AdminIcons';
import { emitPortalToast } from '@/components/PortalToastBanner';
import { adminFetch } from '@/lib/api-client';

export interface KaggleLiveTunnelCardProps {
  roles: readonly Role[];
}

interface ParsedKaggleEnvPreview {
  remoteStreamVtonUrl: string;
  remoteStreamVtonSecret: string;
  liveVideoProvider: AdminLiveVideoTunnelProvider | null;
  detectedKeysCount: number;
}

const LIVE_VIDEO_TUNNEL_ENDPOINT = '/bff/v1/admin/ai-ops/live-video-tunnel';

const ALLOWED_HTTPS_TUNNEL_SUFFIXES = [
  '.trycloudflare.com',
  '.modal.run',
  '.ngrok-free.app',
  '.ngrok.app',
] as const;

export function maskSecretPreview(rawSecret: string | null | undefined): string | null {
  const trimmed = (rawSecret ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  const commentIdx = trimmed.indexOf(' #');
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

export function parseKaggleRawEnvBlock(rawBlock: string): ParsedKaggleEnvPreview {
  let remoteStreamVtonUrl = '';
  let remoteStreamVtonSecret = '';
  let liveVideoProvider: AdminLiveVideoTunnelProvider | null = null;
  let detectedKeysCount = 0;

  const lines = rawBlock.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const normalizedLine = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;
    const eqIdx = normalizedLine.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = normalizedLine.slice(0, eqIdx).trim().toUpperCase();
    const val = stripSurroundingQuotes(normalizedLine.slice(eqIdx + 1));

    if (key === 'REMOTE_STREAM_VTON_URL') {
      remoteStreamVtonUrl = val;
      detectedKeysCount += 1;
    } else if (key === 'REMOTE_STREAM_VTON_SECRET') {
      remoteStreamVtonSecret = val;
      detectedKeysCount += 1;
    } else if (key === 'TRYON_LIVE_VIDEO_PROVIDER') {
      if (
        val === 'remote_gpu' ||
        val === 'disabled' ||
        val === 'auto' ||
        val === 'decart_lucy' ||
        val === 'fal_lucy'
      ) {
        liveVideoProvider = val;
      }
      detectedKeysCount += 1;
    }
  }

  // Fallback extraction if operator copied banner output lines from Cell 4
  if (!remoteStreamVtonUrl) {
    const urlMatch = rawBlock.match(
      /https:\/\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:trycloudflare\.com|modal\.run|ngrok-free\.app|ngrok\.app)/i,
    );
    if (urlMatch?.[0]) {
      remoteStreamVtonUrl = urlMatch[0].trim();
    }
  }

  return {
    remoteStreamVtonUrl,
    remoteStreamVtonSecret,
    liveVideoProvider,
    detectedKeysCount,
  };
}

function inspectTunnelUrlHost(rawUrl: string): {
  valid: boolean;
  label: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, label: 'Chưa nhập URL đường hầm' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      return {
        valid: false,
        label: 'URL không được chứa thông tin đăng nhập nhúng',
      };
    }
    const hostname = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === 'http:' &&
      (hostname === '127.0.0.1' || hostname === 'localhost') &&
      parsed.port === '4029'
    ) {
      return { valid: true, label: 'Local Dev Video Worker (:4029)' };
    }
    if (
      parsed.protocol === 'https:' &&
      ALLOWED_HTTPS_TUNNEL_SUFFIXES.some((sfx) => hostname.endsWith(sfx))
    ) {
      return { valid: true, label: `HTTPS Tunnel (${hostname})` };
    }
    return {
      valid: false,
      label:
        'Chỉ cho phép https://*.trycloudflare.com, *.modal.run, *.ngrok-free.app, *.ngrok.app hoặc http://127.0.0.1:4029',
    };
  } catch {
    return { valid: false, label: 'Định dạng URL chưa hợp lệ' };
  }
}

function formatCheckedTimeVi(iso: string | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      day: '2-digit',
      month: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 19);
  }
}

function normalizeTunnelStatus(raw: unknown): AdminLiveVideoTunnelStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = AdminLiveVideoTunnelStatusSchema.safeParse(raw);
  if (parsed.success) return parsed.data;

  const candidate = raw as Partial<AdminLiveVideoTunnelStatus>;
  if (typeof candidate.healthy === 'boolean' && typeof candidate.configured === 'boolean') {
    return {
      ok: Boolean(candidate.ok ?? true),
      configured: candidate.configured,
      liveVideoProvider: candidate.liveVideoProvider ?? 'disabled',
      remoteStreamVtonUrl: candidate.remoteStreamVtonUrl ?? null,
      secretConfigured: Boolean(candidate.secretConfigured),
      secretMasked: candidate.secretMasked ?? null,
      healthy: candidate.healthy,
      gpuName: candidate.gpuName ?? null,
      gpuCount: candidate.gpuCount,
      vramTotalGb: candidate.vramTotalGb,
      dualGpuActive: candidate.dualGpuActive,
      occlusionMaskReady: candidate.occlusionMaskReady,
      lcmLoraLoaded: candidate.lcmLoraLoaded,
      frameTunnelReady: candidate.frameTunnelReady,
      latencyMs: candidate.latencyMs ?? null,
      checkedAt: candidate.checkedAt || new Date().toISOString(),
      persistedToEnv: candidate.persistedToEnv,
      message: candidate.message ?? null,
    };
  }
  return null;
}

export function KaggleLiveTunnelCard({ roles }: KaggleLiveTunnelCardProps) {
  const [status, setStatus] = useState<AdminLiveVideoTunnelStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyMode, setBusyMode] = useState<'activate' | 'disable' | null>(null);
  const [rawEnvBlock, setRawEnvBlock] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [persistToEnv, setPersistToEnv] = useState(true);
  const [guideOpen, setGuideOpen] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const canManageTunnel =
    roles.includes(Role.SUPER_ADMIN) ||
    roles.includes(Role.CATALOG_AI_OPERATOR);

  const loadTunnelStatus = useCallback(async (manualRefresh = false) => {
    setLoading(true);
    setInlineError(null);

    const res = await adminFetch<AdminLiveVideoTunnelStatus>(
      LIVE_VIDEO_TUNNEL_ENDPOINT,
      { timeoutMs: 10_000 },
    );

    if (res.ok && res.data) {
      const normalized = normalizeTunnelStatus(res.data);
      if (normalized) {
        setStatus(normalized);
        if (normalized.remoteStreamVtonUrl) {
          setUrlInput((prev) =>
            prev.trim().length > 0 ? prev : normalized.remoteStreamVtonUrl ?? '',
          );
        }
      }
      if (manualRefresh) {
        emitPortalToast({
          kind: 'info',
          title: 'ĐÃ LÀM MỚI TRẠNG THÁI TUNNEL',
          message:
            normalized?.healthy && normalized.configured
              ? `Đường hầm GPU đang hoạt động (${normalized.gpuName || 'Remote GPU'}${
                  typeof normalized.latencyMs === 'number'
                    ? ` · ${Math.round(normalized.latencyMs)} ms`
                    : ''
                }).`
              : 'Đang ở chế độ Ảnh Tĩnh HD Local (0đ) hoặc chưa mở đường hầm từ xa.',
        });
      }
    } else if (manualRefresh) {
      const errMsg =
        res.error?.message ||
        'Không thể truy vấn trạng thái đường hầm Live Video từ BFF.';
      setInlineError(errMsg);
      emitPortalToast({
        kind: 'error',
        title: 'KHÔNG THỂ KIỂM TRA TUNNEL',
        message: errMsg,
      });
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    void loadTunnelStatus(false);
  }, [loadTunnelStatus]);

  const parsedFromRaw = useMemo(
    () => parseKaggleRawEnvBlock(rawEnvBlock),
    [rawEnvBlock],
  );

  const effectiveUrl = useMemo(
    () => (urlInput.trim() || parsedFromRaw.remoteStreamVtonUrl || '').trim(),
    [urlInput, parsedFromRaw.remoteStreamVtonUrl],
  );

  const effectiveSecret = useMemo(
    () =>
      (secretInput.trim() || parsedFromRaw.remoteStreamVtonSecret || '').trim(),
    [secretInput, parsedFromRaw.remoteStreamVtonSecret],
  );

  const urlHostCheck = useMemo(
    () => inspectTunnelUrlHost(effectiveUrl),
    [effectiveUrl],
  );

  const previewSecretMasked = useMemo(
    () => maskSecretPreview(effectiveSecret) ?? status?.secretMasked ?? null,
    [effectiveSecret, status?.secretMasked],
  );

  const handleRawPasteChange = (nextValue: string) => {
    setRawEnvBlock(nextValue);
    setInlineError(null);
    const extracted = parseKaggleRawEnvBlock(nextValue);
    if (extracted.remoteStreamVtonUrl) {
      setUrlInput(extracted.remoteStreamVtonUrl);
    }
    if (extracted.remoteStreamVtonSecret) {
      setSecretInput(extracted.remoteStreamVtonSecret);
    }
  };

  const handleActivateTunnel = async () => {
    if (!canManageTunnel || busyMode !== null) return;
    setInlineError(null);

    if (!effectiveUrl && !rawEnvBlock.trim()) {
      const msg =
        'Vui lòng dán khối cấu hình Cell 4 từ Kaggle hoặc nhập URL đường hầm HTTPS trước khi kích hoạt.';
      setInlineError(msg);
      emitPortalToast({
        kind: 'error',
        title: 'THIẾU URL ĐƯỜNG HẦM',
        message: msg,
      });
      return;
    }

    const rawConsistentWithInputs =
      rawEnvBlock.trim().length > 0 &&
      (!parsedFromRaw.remoteStreamVtonUrl ||
        parsedFromRaw.remoteStreamVtonUrl === effectiveUrl) &&
      (!parsedFromRaw.remoteStreamVtonSecret ||
        parsedFromRaw.remoteStreamVtonSecret === effectiveSecret);

    const requestBody: AdminLiveVideoTunnelUpdateRequest = {
      ...(rawConsistentWithInputs ? { rawEnvBlock: rawEnvBlock.trim() } : {}),
      remoteStreamVtonUrl: effectiveUrl,
      ...(effectiveSecret ? { remoteStreamVtonSecret: effectiveSecret } : {}),
      liveVideoProvider: 'remote_gpu',
      persistToEnv,
    };

    setBusyMode('activate');
    const res = await adminFetch<AdminLiveVideoTunnelStatus>(
      LIVE_VIDEO_TUNNEL_ENDPOINT,
      {
        method: 'PUT',
        body: JSON.stringify(requestBody),
        timeoutMs: 15_000,
      },
    );

    if (res.ok && res.data) {
      const normalized = normalizeTunnelStatus(res.data);
      if (normalized) {
        setStatus(normalized);
        if (normalized.remoteStreamVtonUrl) {
          setUrlInput(normalized.remoteStreamVtonUrl);
        }
      }

      if (normalized?.healthy) {
        emitPortalToast({
          kind: 'success',
          title: 'KÍCH HOẠT NÓNG KAGGLE T4×2 THÀNH CÔNG',
          message:
            normalized.message ||
            `Đang phát trực tiếp qua ${normalized.gpuName || 'Remote GPU'}${
              typeof normalized.latencyMs === 'number'
                ? ` (${Math.round(normalized.latencyMs)} ms)`
                : ''
            }.`,
        });
      } else {
        const warnMsg =
          normalized?.message ||
          'Đã cập nhật cấu hình nhưng /health trên worker GPU từ xa chưa phản hồi. Hãy kiểm tra Cell 4 trên Kaggle.';
        setInlineError(warnMsg);
        emitPortalToast({
          kind: 'error',
          title: 'WORKER /HEALTH CHƯA PHẢN HỒI',
          message: warnMsg,
        });
      }
    } else {
      const errMsg =
        res.error?.message ||
        'Không thể kích hoạt đường hầm GPU từ xa. Vui lòng kiểm tra định dạng URL hoặc quyền truy cập.';
      setInlineError(errMsg);
      emitPortalToast({
        kind: 'error',
        title: 'KÍCH HOẠT ĐƯỜNG HẦM THẤT BẠI',
        message: errMsg,
      });
    }
    setBusyMode(null);
  };

  const handleDisableTunnel = async () => {
    if (!canManageTunnel || busyMode !== null) return;
    setInlineError(null);

    const requestBody: AdminLiveVideoTunnelUpdateRequest = {
      liveVideoProvider: 'disabled',
      remoteStreamVtonUrl: '',
      persistToEnv,
    };

    setBusyMode('disable');
    const res = await adminFetch<AdminLiveVideoTunnelStatus>(
      LIVE_VIDEO_TUNNEL_ENDPOINT,
      {
        method: 'PUT',
        body: JSON.stringify(requestBody),
        timeoutMs: 12_000,
      },
    );

    if (res.ok) {
      const normalized = normalizeTunnelStatus(res.data);
      if (normalized) {
        setStatus(normalized);
      } else {
        setStatus((prev) => ({
          ok: true,
          configured: false,
          liveVideoProvider: 'disabled',
          remoteStreamVtonUrl: null,
          secretConfigured: prev?.secretConfigured ?? false,
          secretMasked: prev?.secretMasked ?? null,
          healthy: false,
          checkedAt: new Date().toISOString(),
          persistedToEnv: persistToEnv,
          message: 'Đã chuyển về chế độ Ảnh Tĩnh HD Local (0đ).',
        }));
      }
      setRawEnvBlock('');
      setUrlInput('');
      setSecretInput('');

      emitPortalToast({
        kind: 'info',
        title: 'ĐÃ NGẮT ĐƯỜNG HẦM · OFFLINE HD 0Đ',
        message:
          normalized?.message ||
          'Đã ngắt kết nối GPU từ xa. Storefront vận hành 100% Ảnh Tĩnh HD Local (RTX 3050 Ti · 0đ) an toàn tuyệt đối.',
      });
    } else {
      const errMsg =
        res.error?.message ||
        'Không thể chuyển cấu hình về chế độ Ảnh Tĩnh HD Local.';
      setInlineError(errMsg);
      emitPortalToast({
        kind: 'error',
        title: 'LỖI NGẮT ĐƯỜNG HẦM',
        message: errMsg,
      });
    }
    setBusyMode(null);
  };

  const isRemoteLive = Boolean(
    status?.configured &&
      status?.healthy &&
      status.liveVideoProvider !== 'disabled',
  );
  const isConfiguredUnhealthy = Boolean(
    status?.configured &&
      !status?.healthy &&
      status.liveVideoProvider !== 'disabled',
  );

  const formattedGpuLabel = useMemo(() => {
    if (!status?.gpuName) {
      return isRemoteLive ? '2x Tesla T4' : 'Chưa gắn GPU từ xa';
    }
    if (
      typeof status.gpuCount === 'number' &&
      status.gpuCount >= 2 &&
      !/^\d+\s*x\s/i.test(status.gpuName)
    ) {
      return `${status.gpuCount}x ${status.gpuName}`;
    }
    return status.gpuName;
  }, [isRemoteLive, status?.gpuCount, status?.gpuName]);

  const formattedVramLabel = useMemo(() => {
    if (typeof status?.vramTotalGb === 'number' && status.vramTotalGb > 0) {
      return `${status.vramTotalGb} GB VRAM`;
    }
    return isRemoteLive ? '32 GB VRAM' : 'Local 4 GB (Offline HD)';
  }, [isRemoteLive, status?.vramTotalGb]);

  return (
    <section
      data-testid="kaggle-tunnel-card"
      className="rounded-3xl border border-[#B08A4A]/45 bg-white p-6 shadow-sm"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/20 pb-5">
        <div className="max-w-3xl">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#B08A4A]/45 bg-[#1C1410] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#EBCF8F]">
              <SparklesIcon size={12} />
              1-Click Hot-Connect · Zero Restart
            </span>
            <span
              data-testid="kaggle-tunnel-status-badge"
              className={`inline-flex items-center gap-2 whitespace-nowrap rounded-full border px-3.5 py-1 font-mono text-[11px] font-semibold ${
                isRemoteLive
                  ? 'border-[#2E6B47]/50 bg-[#EBF9F1] text-[#1E4B32]'
                  : 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]'
              }`}
            >
              <span className="relative flex h-2 w-2 items-center justify-center">
                {isRemoteLive ? (
                  <span
                    aria-hidden="true"
                    className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-500/70"
                  />
                ) : null}
                <span
                  className={`relative h-2 w-2 rounded-full ${
                    isRemoteLive ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
              </span>
              {isRemoteLive
                ? 'ĐANG PHÁT TRỰC TIẾP (REMOTE GPU)'
                : 'CHƯA KẾT NỐI · OFFLINE HD 0đ'}
            </span>

            {isConfiguredUnhealthy ? (
              <span className="whitespace-nowrap rounded-full border border-[#8B2E2E]/45 bg-[#FFF5F4] px-3 py-1 font-mono text-[10px] font-semibold text-[#8B2E2E]">
                MẤT TÍN HIỆU /HEALTH · TỰ ĐỘNG DỰ PHÒNG HD LOCAL
              </span>
            ) : null}
          </div>

          <h2 className="font-editorial mt-2.5 text-3xl text-[#1C1410]">
            Đường Hầm Nóng Gương Video Động AI · Kaggle Free{' '}
            <span className="text-[#8A672C]">T4 × 2 (32 GB VRAM · 0₫)</span>
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[#7A6A5B]">
            Dán trực tiếp khối <code>.env</code> từ <strong>Cell 4</strong> của
            notebook Kaggle để kích hoạt tức thì Gương Video AI thời gian thực
            trên Storefront (<code>:3000</code>) qua cổng{' '}
            <code>:4000 → :4009</code> mà không cần khởi động lại bất kỳ tiến
            trình nào. Kiểm tra lúc:{' '}
            <span className="whitespace-nowrap font-mono tabular-nums text-[#1C1410]">
              {formatCheckedTimeVi(status?.checkedAt)}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {!canManageTunnel ? (
            <span
              title={`${getRoleDescriptionVi(Role.SUPER_ADMIN)} / ${getRoleDescriptionVi(Role.CATALOG_AI_OPERATOR)}`}
              className="whitespace-nowrap rounded-full border border-[#8B2E2E]/40 bg-[#FFF5F4] px-3.5 py-1.5 text-[11px] font-medium text-[#8B2E2E]"
            >
              CHỈ ĐỌC · Cần {formatRoleLabelVi(Role.SUPER_ADMIN)} hoặc{' '}
              {formatRoleLabelVi(Role.CATALOG_AI_OPERATOR)}
            </span>
          ) : null}

          <button
            type="button"
            data-testid="kaggle-tunnel-refresh-btn"
            disabled={loading || busyMode !== null}
            onClick={() => void loadTunnelStatus(true)}
            aria-label="Làm mới trạng thái đường hầm GPU từ xa"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-4 py-2 text-xs font-medium text-[#1C1410] transition hover:bg-[#F4EBDA] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshIcon
              size={14}
              className={loading ? 'animate-spin' : undefined}
            />
            {loading ? 'Đang kiểm tra...' : 'Làm mới /health'}
          </button>
        </div>
      </div>

      {/* Live Hardware Telemetry Strip */}
      <div className="mt-5 rounded-2xl border border-[#B08A4A]/35 bg-[#1C1410] p-4 text-[#FBF7EF]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/20 pb-3">
          <span className="font-mono text-[10px] uppercase tracking-[0.15em] text-[#EBCF8F]">
            Thông số Phần cứng &amp; Bảo mật Đường hầm Thực tế (/health Probe)
          </span>
          {status?.remoteStreamVtonUrl ? (
            <span
              title={status.remoteStreamVtonUrl}
              className="max-w-[340px] truncate font-mono text-[11px] text-[#EBCF8F]/90"
            >
              Endpoint: {status.remoteStreamVtonUrl}
            </span>
          ) : (
            <span className="font-mono text-[11px] text-[#FBF7EF]/60">
              Endpoint: Chưa cấu hình URL từ xa (Mặc định Local RTX 3050 Ti)
            </span>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {/* gpuName */}
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[#EBCF8F]/40 bg-[#2A1E17] px-3 py-1 font-mono text-[11px] text-[#EBCF8F] tabular-nums">
            <span className="text-[#FBF7EF]/65">GPU:</span>
            <strong>{formattedGpuLabel}</strong>
          </span>

          {/* vramTotalGb */}
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[#EBCF8F]/40 bg-[#2A1E17] px-3 py-1 font-mono text-[11px] text-[#FBF7EF] tabular-nums">
            <strong>{formattedVramLabel}</strong>
          </span>

          {/* dualGpuActive */}
          <span
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 font-mono text-[11px] ${
              status?.dualGpuActive
                ? 'border-emerald-400/50 bg-[#1B2C22] text-emerald-300'
                : 'border-[#B08A4A]/25 bg-[#241A14] text-[#FBF7EF]/60'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.dualGpuActive ? 'bg-emerald-400' : 'bg-[#7A6A5B]'
              }`}
            />
            Dual-GPU Song Song
          </span>

          {/* occlusionMaskReady */}
          <span
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 font-mono text-[11px] ${
              status?.occlusionMaskReady
                ? 'border-emerald-400/50 bg-[#1B2C22] text-emerald-300'
                : 'border-[#B08A4A]/25 bg-[#241A14] text-[#FBF7EF]/60'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.occlusionMaskReady ? 'bg-emerald-400' : 'bg-[#7A6A5B]'
              }`}
            />
            SegFormer Bám Dáng &amp; Giữ Tay
          </span>

          {/* lcmLoraLoaded */}
          <span
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 font-mono text-[11px] ${
              status?.lcmLoraLoaded
                ? 'border-emerald-400/50 bg-[#1B2C22] text-emerald-300'
                : 'border-[#B08A4A]/25 bg-[#241A14] text-[#FBF7EF]/60'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.lcmLoraLoaded ? 'bg-emerald-400' : 'bg-[#7A6A5B]'
              }`}
            />
            LCM 4-Bước
          </span>

          {/* latencyMs */}
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[#B08A4A]/35 bg-[#241A14] px-3 py-1 font-mono text-[11px] text-[#EBCF8F] tabular-nums">
            <span className="text-[#FBF7EF]/65">Độ trễ:</span>
            <strong>
              {typeof status?.latencyMs === 'number'
                ? `${Math.round(status.latencyMs)} ms`
                : '— ms'}
            </strong>
          </span>

          {/* secretMasked */}
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[#B08A4A]/35 bg-[#241A14] px-3 py-1 font-mono text-[11px] text-[#FBF7EF] tabular-nums">
            <span className="text-[#FBF7EF]/65">HMAC Secret:</span>
            <strong className="text-[#EBCF8F]">
              {previewSecretMasked ?? 'Chưa khóa'}
            </strong>
          </span>
        </div>
      </div>

      {inlineError ? (
        <div
          role="alert"
          className="mt-4 rounded-2xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-4 py-3 text-xs text-[#8B2E2E]"
        >
          {inlineError}
        </div>
      ) : null}

      {/* Form Grid: 1-Click Raw .env Paste Box + Dedicated URL & Secret Inputs */}
      <div className="mt-5 grid gap-5 lg:grid-cols-12">
        {/* Left: 1-Click Raw .env Paste Box */}
        <div className="lg:col-span-7">
          <label
            htmlFor="kaggle-tunnel-raw-paste-input"
            className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]"
          >
            Ô Dán Nhanh 1-Click Khối <code>.env</code> Từ Cell 4 Kaggle
          </label>
          <p className="mt-0.5 text-[11px] text-[#7A6A5B]">
            Sao chép nguyên cụm 3–4 dòng kết quả ở cuối Cell 4 rồi dán vào đây —
            hệ thống tự tách URL &amp; che mật khẩu khóa HMAC ngay lập tức.
          </p>
          <textarea
            id="kaggle-tunnel-raw-paste-input"
            data-testid="kaggle-tunnel-raw-paste"
            rows={4}
            disabled={!canManageTunnel || busyMode !== null}
            value={rawEnvBlock}
            onChange={(e) => handleRawPasteChange(e.target.value)}
            placeholder={
              'TRYON_LIVE_VIDEO_PROVIDER=remote_gpu\nREMOTE_STREAM_VTON_URL=https://xxxx.trycloudflare.com\nREMOTE_STREAM_VTON_SECRET=...\nTRYON_STREAM_MAX_SECONDS=40'
            }
            className="mt-2 w-full rounded-2xl border border-[#B08A4A]/40 bg-[#FBF7EF] p-3.5 font-mono text-xs leading-relaxed text-[#1C1410] placeholder:text-[#7A6A5B]/55 focus:border-[#8A672C] focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
          />

          {/* Live Client Preview Strip */}
          {rawEnvBlock.trim() || effectiveUrl || effectiveSecret ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-[#B08A4A]/30 bg-[#FBF7EF]/85 px-3 py-2 text-[11px]">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[#8A672C]">
                Xem trước bóc tách:
              </span>
              <span
                title={effectiveUrl || 'Chưa nhận diện được URL'}
                className="max-w-[260px] truncate rounded-full border border-[#B08A4A]/35 bg-white px-2.5 py-0.5 font-mono text-[10px] text-[#1C1410]"
              >
                URL: {effectiveUrl || '—'}
              </span>
              <span className="whitespace-nowrap rounded-full border border-[#B08A4A]/35 bg-white px-2.5 py-0.5 font-mono text-[10px] text-[#1C1410] tabular-nums">
                Secret: {maskSecretPreview(effectiveSecret) ?? status?.secretMasked ?? '—'}
              </span>
              {effectiveUrl ? (
                <span
                  className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${
                    urlHostCheck.valid
                      ? 'border-[#2E6B47]/40 bg-[#EBF9F1] text-[#1E4B32]'
                      : 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]'
                  }`}
                >
                  {urlHostCheck.label}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Right: Dedicated URL & Secret Inputs */}
        <div className="space-y-3.5 lg:col-span-5">
          <div>
            <label
              htmlFor="kaggle-tunnel-url-field"
              className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]"
            >
              Hoặc Nhập Riêng URL Đường Hầm HTTPS
            </label>
            <input
              id="kaggle-tunnel-url-field"
              data-testid="kaggle-tunnel-url-input"
              type="url"
              disabled={!canManageTunnel || busyMode !== null}
              value={urlInput}
              onChange={(e) => {
                setUrlInput(e.target.value);
                setInlineError(null);
              }}
              placeholder="https://xxxx.trycloudflare.com"
              className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/40 bg-[#FBF7EF] px-3.5 py-2.5 font-mono text-xs text-[#1C1410] placeholder:text-[#7A6A5B]/55 focus:border-[#8A672C] focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
            />
          </div>

          <div>
            <label
              htmlFor="kaggle-tunnel-secret-field"
              className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]"
            >
              Khóa Bí Mật Worker (<code>REMOTE_STREAM_VTON_SECRET</code>)
            </label>
            <input
              id="kaggle-tunnel-secret-field"
              data-testid="kaggle-tunnel-secret-input"
              type="password"
              autoComplete="off"
              disabled={!canManageTunnel || busyMode !== null}
              value={secretInput}
              onChange={(e) => {
                setSecretInput(e.target.value);
                setInlineError(null);
              }}
              placeholder={
                status?.secretConfigured && status.secretMasked
                  ? `Đang lưu (${status.secretMasked}) — dán khóa mới nếu đổi phiên`
                  : 'Khóa hex 256-bit từ Cell 4 Kaggle'
              }
              className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/40 bg-[#FBF7EF] px-3.5 py-2.5 font-mono text-xs text-[#1C1410] placeholder:text-[#7A6A5B]/60 focus:border-[#8A672C] focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
            />
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 px-3.5 py-2.5 text-xs text-[#1C1410]">
            <input
              type="checkbox"
              data-testid="kaggle-tunnel-persist-checkbox"
              checked={persistToEnv}
              disabled={!canManageTunnel || busyMode !== null}
              onChange={(e) => setPersistToEnv(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#1C1410] disabled:cursor-not-allowed"
            />
            <span>
              <strong className="font-medium">
                Lưu đồng bộ vào tệp .env gốc (persistToEnv)
              </strong>
              <span className="mt-0.5 block text-[11px] text-[#7A6A5B]">
                Giữ nguyên cấu hình qua các lần khởi động lại BFF về sau (bảo
                toàn mọi chú thích &amp; biến khác).
              </span>
            </span>
          </label>
        </div>
      </div>

      {/* Action Bar + Collapsible 3-Step Guide Trigger */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#B08A4A]/20 pt-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            data-testid="kaggle-tunnel-activate-btn"
            disabled={!canManageTunnel || busyMode !== null}
            onClick={() => void handleActivateTunnel()}
            className="shrink-0 whitespace-nowrap rounded-full bg-[#1C1410] px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#EBCF8F] shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busyMode === 'activate'
              ? 'Đang kiểm tra /health & kích hoạt...'
              : 'Kiểm tra /health & Kích hoạt nóng'}
          </button>

          <button
            type="button"
            data-testid="kaggle-tunnel-disable-btn"
            disabled={!canManageTunnel || busyMode !== null}
            onClick={() => void handleDisableTunnel()}
            className="shrink-0 whitespace-nowrap rounded-full border border-[#8A672C]/50 bg-[#FBF7EF] px-4 py-2.5 text-xs font-medium text-[#5C4B41] transition hover:border-[#1C1410] hover:bg-[#F4EBDA] hover:text-[#1C1410] disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busyMode === 'disable'
              ? 'Đang ngắt đường hầm...'
              : 'Ngắt đường hầm · Về Ảnh Tĩnh HD Local (0đ)'}
          </button>
        </div>

        <button
          type="button"
          data-testid="kaggle-tunnel-guide-toggle"
          aria-expanded={guideOpen}
          onClick={() => setGuideOpen((prev) => !prev)}
          className="shrink-0 whitespace-nowrap text-xs font-medium text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
        >
          {guideOpen
            ? 'Ẩn hướng dẫn nhanh 3 bước Kaggle T4 × 2'
            : 'Hướng dẫn 3 bước mở Kaggle GPU T4 × 2 miễn phí (0đ)'}
        </button>
      </div>

      {/* Collapsible 3-Step Quick Guide */}
      {guideOpen ? (
        <div
          data-testid="kaggle-tunnel-guide-panel"
          className="mt-4 grid gap-3 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 text-xs text-[#5C4B41] md:grid-cols-3"
        >
          <div className="rounded-xl border border-[#B08A4A]/20 bg-white p-3.5">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
              Bước 1 · Import Notebook 1-Click
            </p>
            <p className="mt-1 leading-relaxed text-[#1C1410]">
              Mở <code>kaggle.com/code</code> → chọn{' '}
              <strong>File → Import Notebook</strong> và tải lên tệp{' '}
              <code className="break-all text-[#8A672C]">
                ml/vton-video/TryVibe_Live_Video_Worker_Kaggle_T4.ipynb
              </code>
              .
            </p>
          </div>

          <div className="rounded-xl border border-[#B08A4A]/20 bg-white p-3.5">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
              Bước 2 · Bật GPU T4 × 2 (30h/tuần · 0đ)
            </p>
            <p className="mt-1 leading-relaxed text-[#1C1410]">
              Tại cột <strong>Settings</strong> bên phải, chọn Accelerator{' '}
              <strong>GPU T4 x2</strong> (<code>32 GB VRAM</code>,{' '}
              <code>30h/tuần miễn phí</code>, <code>0đ</code>), bật{' '}
              <strong>Internet: ON</strong> rồi nhấn <strong>Run All</strong>.
            </p>
          </div>

          <div className="rounded-xl border border-[#B08A4A]/20 bg-white p-3.5">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
              Bước 3 · Dán Khối .env &amp; Ngắt Khi Dừng
            </p>
            <p className="mt-1 leading-relaxed text-[#1C1410]">
              Sao chép 4 dòng ở cuối <strong>Cell 4</strong> dán vào ô trên và
              bấm <strong>Kiểm tra /health &amp; Kích hoạt nóng</strong>. Khi
              tắt máy ảo Kaggle, bấm{' '}
              <strong>Ngắt đường hầm · Về Ảnh Tĩnh HD Local (0đ)</strong>.
            </p>
          </div>
        </div>
      ) : null}
    </section>
  );
}
