'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Role,
  formatRoleLabelVi,
  getRoleDescriptionVi,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveEcgIcon,
  LiveFunnelStageBar,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { adminFetch } from '@/lib/api-client';
import { formatDateTimeVi } from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '@/components/PortalToastBanner';

export interface AiOpsHealthTabProps {
  roles: readonly Role[];
  mfaVerified: boolean;
}

type NodeHealthStatus = 'UP' | 'DEGRADED' | 'DOWN';

interface ClusterNodeHealth {
  name: string;
  port?: number | string;
  status: NodeHealthStatus;
  latencyMs?: number;
  details?: Record<string, unknown>;
}

interface OllamaClusterSummary {
  reachable?: boolean;
  baseUrl?: string;
  activeMainModel?: string;
  activeEmbedModel?: string;
  loadedModels?: string[];
}

interface HealthClusterPayload {
  checkedAt?: string;
  overallStatus?: NodeHealthStatus;
  services?: ClusterNodeHealth[];
  infra?: ClusterNodeHealth[];
  ollama?: OllamaClusterSummary;
}

interface DlqMessageItem {
  routingKey?: string;
  correlationId?: string | null;
  retryCount?: number;
  failureReason?: string | null;
  payload?: unknown;
}

interface DlqQueueEntry {
  name: string;
  messageCount: number;
  state?: string;
  messages?: DlqMessageItem[];
}

interface DlqListPayload {
  queues?: DlqQueueEntry[];
  source?: string;
}

interface RmaExchangeRow {
  productId: string;
  productName?: string;
  skuCode?: string;
  totalRmas?: number;
  sizeExchangeCount?: number;
  sizeExchangeRatePct?: number;
  returnRatePct?: number;
  dominantReasonCode?: string;
}

interface LocalAiFunnelSummary {
  provider?: string;
  badge?: string;
  activeMainModel?: string;
  activeFastModel?: string;
  activeEmbedModel?: string;
  embedDim?: number;
  loadedModels?: string[];
  avgTokensPerSec?: number;
  totalPromptTokens?: number;
  totalEvalTokens?: number;
  localInferenceCostUsd?: number;
  fallbackMode?: boolean;
}

interface CopilotFeedbackSummary {
  total?: number;
  thumbsUp?: number;
  thumbsDown?: number;
  upCount?: number;
  downCount?: number;
  up?: number;
  down?: number;
  satisfactionPct?: number;
  satisfactionRatePct?: number;
  recentReasons?: string[];
}

interface TryOnProviderBreakdown {
  FAL_CATVTON?: number;
  HF_GRADIO_VTON?: number;
  SMART_POSE_WARP?: number;
  PHOTOMETRIC_INPAINT?: number;
  MOCK?: number;
  CACHE_HIT?: number;
  [key: string]: number | undefined;
}

interface AiFunnelPayload {
  localAi?: LocalAiFunnelSummary;
  funnel?: {
    rackOrOutfitInteractions?: number;
    tryOnModalOpens?: number;
    tryOnCompleted?: number;
    tryOnMockCount?: number;
    tryOnFalCount?: number;
    tryOnHfGradioCount?: number;
    tryOnSmartPoseWarpCount?: number;
    tryOnPhotometricInpaintCount?: number;
    tryOnCacheHitCount?: number;
    addToCartAfterTryOn?: number;
    paidOrders?: number;
  };
  tryon?: {
    totalSessions?: number;
    completedSessions?: number;
    mockCount?: number;
    falCount?: number;
    falCatvtonCount?: number;
    hfGradioCount?: number;
    hfGradioVtonCount?: number;
    smartPoseWarpCount?: number;
    photometricInpaintCount?: number;
    cacheHitCount?: number;
    providerBreakdown?: TryOnProviderBreakdown;
    openModalSignals?: number;
    addToCartAfterTryOnSignals?: number;
    cacheHitSavingsPct?: number;
    estimatedTotalCostUsd?: number;
  };
  tryonProviderBreakdown?: TryOnProviderBreakdown;
  providerBreakdown?: TryOnProviderBreakdown;
  orders?: {
    totalOrders?: number;
    paidOrders?: number;
    deliveredOrders?: number;
    totalRmas?: number;
  };
  payments?: {
    succeededCharges?: number;
    totalPaidVnd?: number;
    totalRefundedVnd?: number;
  };
  copilot?: {
    totalChatTurns?: number;
    semanticCacheHits?: number;
    semanticCacheHitRatePct?: number;
    promptInjectionsBlocked?: number;
    rbacDenials?: number;
    aiProvider?: string;
    modelUsed?: string;
    embedModel?: string;
    tokensPerSec?: number;
    costUsd?: number;
    feedbackSummary?: CopilotFeedbackSummary;
    copilotFeedback?: CopilotFeedbackSummary;
    thumbsUp?: number;
    thumbsDown?: number;
    upCount?: number;
    downCount?: number;
    satisfactionPct?: number;
    satisfactionRatePct?: number;
    recentReasons?: string[];
  };
  feedbackSummary?: CopilotFeedbackSummary;
  copilotFeedbackSummary?: CopilotFeedbackSummary;
  copilotFeedback?: CopilotFeedbackSummary;
  copilotSatisfaction?: CopilotFeedbackSummary;
  inventory?: {
    lowStockCount?: number;
    outOfStockCount?: number;
    activeReservationsCount?: number;
    pendingAiDraftPosCount?: number;
  };
  estimatedAiCostPerOrderUsd?: number;
  cacheHitSavingsPct?: number;
  rmaSizeExchangeByProduct?: RmaExchangeRow[];
}

const DEFAULT_DLQ_NAMES = [
  'order.saga.dlq',
  'payment.webhook.dlq',
  'notify.zns.dlq',
  'tryon.jobs.dlq',
] as const;

const DLQ_QUEUE_LABELS_VI: Readonly<
  Record<string, { titleVi: string; subtitleVi: string }>
> = {
  'order.saga.dlq': {
    titleVi: 'Hàng đợi Xử lý Đơn hàng & Giữ tồn kho',
    subtitleVi: 'Đồng bộ trạng thái đặt đơn, giữ hàng và tạo vận đơn giao nhận',
  },
  'payment.webhook.dlq': {
    titleVi: 'Hàng đợi Đối soát Tín hiệu Ngân hàng & VietQR',
    subtitleVi: 'Khớp tự động các khoản tiền chuyển khoản báo có về đơn hàng',
  },
  'notify.zns.dlq': {
    titleVi: 'Hàng đợi Gửi Tin nhắn Zalo ZNS & Email Khách hàng',
    subtitleVi: 'Gửi biên lai, mã xác thực bảo mật và thông báo hành trình đơn',
  },
  'tryon.jobs.dlq': {
    titleVi: 'Hàng đợi Tiến trình Kết xuất Thử đồ AI',
    subtitleVi: 'Xử lý dựng ảnh ghép trang phục trực tuyến cho khách trên cửa hàng',
  },
};

const RMA_REASON_LABELS_VI: Readonly<Record<string, string>> = {
  SIZE_TOO_SMALL: 'Mặc bị chật so với số đo',
  SIZE_TOO_LARGE: 'Mặc bị rộng so với số đo',
  SIZE_MISMATCH: 'Không vừa kích cỡ đã chọn',
  WRONG_SIZE: 'Giao nhầm kích cỡ',
  WRONG_ITEM: 'Giao nhầm mẫu sản phẩm',
  DEFECTIVE: 'Lỗi đường may / chất liệu',
  QUALITY_ISSUE: 'Chưa hài lòng chất vải',
  COLOR_DIFF: 'Màu thực tế lệch ảnh',
  CHANGED_MIND: 'Khách đổi ý chọn mẫu khác',
  WARRANTY_REPAIR: 'Bảo hành sửa chữa 365 ngày',
};

function formatDlqQueueTitleVi(queueName: string): {
  titleVi: string;
  subtitleVi: string;
} {
  const known = DLQ_QUEUE_LABELS_VI[queueName];
  if (known) return known;
  return {
    titleVi: 'Hàng đợi xử lý tác vụ nền hệ thống',
    subtitleVi: 'Đồng bộ sự kiện tự động giữa các phân hệ',
  };
}

function formatDominantReasonVi(rawCode: string | undefined): string {
  const cleaned = String(rawCode ?? '').trim();
  if (!cleaned) return 'Chưa phát sinh';
  const upper = cleaned.toUpperCase();
  return RMA_REASON_LABELS_VI[upper] ?? 'Đổi kích cỡ theo nhu cầu khách';
}

function normalizeStatus(raw: unknown): NodeHealthStatus {
  const s = String(raw ?? '').toUpperCase();
  if (s === 'UP' || s === 'OK' || s === 'HEALTHY') return 'UP';
  if (s === 'DEGRADED' || s === 'WARN') return 'DEGRADED';
  return 'DOWN';
}

const STATUS_PILL_STYLE: Record<NodeHealthStatus, string> = {
  UP: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  DEGRADED: 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  DOWN: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
};

const STATUS_LABEL_VI: Record<NodeHealthStatus, string> = {
  UP: 'Hoạt động tốt',
  DEGRADED: 'Phản hồi chậm',
  DOWN: 'Ngưng kết nối',
};

function formatInfraNodeNameVi(rawName: string): string {
  const lower = rawName.toLowerCase();
  if (lower.includes('postgres')) {
    return 'Hệ quản trị cơ sở dữ liệu trung tâm (10 phân vùng độc lập)';
  }
  if (lower.includes('minio') || lower.includes('s3') || lower.includes(':9000')) {
    return 'Kho lưu trữ hình ảnh & tư liệu sản phẩm';
  }
  if (lower.includes('ollama')) {
    return 'Động cơ AI nội bộ tại cửa hàng';
  }
  return rawName;
}

function servicesListCountUp(services: ClusterNodeHealth[]): NodeHealthStatus {
  if (services.length === 0) return 'UP';
  const up = services.filter((s) => normalizeStatus(s.status) === 'UP').length;
  if (up === services.length) return 'UP';
  return up > 0 ? 'DEGRADED' : 'DOWN';
}

function formatDateTime(iso: string | undefined): string {
  return formatDateTimeVi(iso, { variant: 'noYearSeconds' });
}

export function AiOpsHealthTab({ roles, mfaVerified }: AiOpsHealthTabProps) {
  const [cluster, setCluster] = useState<HealthClusterPayload | null>(null);
  const [dlqQueues, setDlqQueues] = useState<DlqQueueEntry[]>([]);
  const [funnel, setFunnel] = useState<AiFunnelPayload | null>(null);

  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [expandedPayloadKey, setExpandedPayloadKey] = useState<string | null>(
    null,
  );
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const canManageDlq = roles.includes(Role.SUPER_ADMIN) && mfaVerified;
  const canReadClusterAndDlq =
    roles.includes(Role.SUPER_ADMIN) || roles.includes(Role.WAREHOUSE_MANAGER);

  const loadOpsData = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);

    const [healthRes, dlqRes, aiHealthRes] = await Promise.all([
      canReadClusterAndDlq
        ? adminFetch<HealthClusterPayload>('/api/v1/admin/ops/health-cluster', {
            timeoutMs: 15_000,
          })
        : Promise.resolve(null),
      canReadClusterAndDlq
        ? adminFetch<DlqListPayload>('/api/v1/admin/ops/dlq', {
            timeoutMs: 10_000,
          })
        : Promise.resolve(null),
      adminFetch<AiFunnelPayload>('/api/v1/admin/ops/ai-health', {
        timeoutMs: 12_000,
      }),
    ]);

    let funnelRes = aiHealthRes;
    if (!aiHealthRes.ok && aiHealthRes.status === 404) {
      funnelRes = await adminFetch<AiFunnelPayload>(
        '/api/v1/admin/ops/ai-funnel',
        {
          timeoutMs: 12_000,
        },
      );
    }

    if (healthRes?.ok && healthRes.data) {
      setCluster(healthRes.data);
    }
    if (dlqRes?.ok && dlqRes.data) {
      const incoming = Array.isArray(dlqRes.data.queues)
        ? dlqRes.data.queues
        : [];
      const mergedMap = new Map<string, DlqQueueEntry>();
      for (const name of DEFAULT_DLQ_NAMES) {
        mergedMap.set(name, {
          name,
          messageCount: 0,
          state: 'running',
          messages: [],
        });
      }
      for (const q of incoming) {
        mergedMap.set(q.name, q);
      }
      setDlqQueues(Array.from(mergedMap.values()));
    } else {
      setDlqQueues((prev) =>
        prev.length === 0
          ? DEFAULT_DLQ_NAMES.map((name) => ({
              name,
              messageCount: 0,
              state: 'unavailable',
              messages: [],
            }))
          : prev,
      );
    }
    if (funnelRes.ok && funnelRes.data) {
      setFunnel(funnelRes.data);
    }

    if (canReadClusterAndDlq && !healthRes?.ok && !funnelRes.ok) {
      setErrorBanner(
        healthRes?.error?.message ||
          'Chưa thể kết nối dịch vụ giám sát cụm hệ thống.',
      );
    } else if (!canReadClusterAndDlq && !funnelRes.ok) {
      setErrorBanner(
        funnelRes.error?.message ||
          'Chưa thể kết nối chỉ số vận hành AI nội bộ.',
      );
    }
    setLoading(false);
  }, [canReadClusterAndDlq]);

  useEffect(() => {
    void loadOpsData();
  }, [loadOpsData]);

  const handleDlqReplay = async (queueName: string) => {
    if (!canManageDlq) return;
    setBusyAction(`replay-${queueName}`);
    const res = await adminFetch<{ replayedCount?: number }>(
      `/api/v1/admin/ops/dlq/${encodeURIComponent(queueName)}/replay`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ XỬ LÝ LẠI HÀNG ĐỢI',
        message: `Đã đẩy xử lý lại ${res.data?.replayedCount ?? 1} bản ghi từ ${queueName} và lưu nhật ký kiểm toán.`,
      });
      await loadOpsData();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'XỬ LÝ LẠI THẤT BẠI',
        message: res.error?.message || `Không thể đẩy xử lý lại hàng đợi ${queueName}.`,
      });
    }
    setBusyAction(null);
  };

  const handleDlqPurge = async (queueName: string) => {
    if (!canManageDlq) return;
    setBusyAction(`purge-${queueName}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/ops/dlq/${encodeURIComponent(queueName)}/purge`,
      { method: 'DELETE' },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ DỌN HÀNG ĐỢI LỖI',
        message: `Đã dọn sạch bản ghi lỗi trong ${queueName} và lưu nhật ký kiểm toán.`,
      });
      await loadOpsData();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'DỌN HÀNG ĐỢI THẤT BẠI',
        message: res.error?.message || `Không thể dọn sạch hàng đợi ${queueName}.`,
      });
    }
    setBusyAction(null);
  };

  // Resolved Local Ollama AI status merging health-cluster + ai-funnel
  const localAiStatus = useMemo(() => {
    const infraOllama = (cluster?.infra ?? []).find((n) =>
      n.name.toLowerCase().includes('ollama'),
    );
    const olCluster = cluster?.ollama;
    const olFunnel = funnel?.localAi;

    const reachable =
      olCluster?.reachable ??
      (infraOllama ? normalizeStatus(infraOllama.status) === 'UP' : false);
    const baseUrl =
      olCluster?.baseUrl ??
      (typeof infraOllama?.details?.baseUrl === 'string'
        ? infraOllama.details.baseUrl
        : 'http://127.0.0.1:11434');
    const activeMainModel =
      olFunnel?.activeMainModel ??
      olCluster?.activeMainModel ??
      funnel?.copilot?.modelUsed ??
      'qwen3.5:4b';
    const activeFastModel = olFunnel?.activeFastModel ?? 'qwen3.5:4b';
    const activeEmbedModel =
      olFunnel?.activeEmbedModel ??
      olCluster?.activeEmbedModel ??
      funnel?.copilot?.embedModel ??
      'nomic-embed-text';
    const embedDim = olFunnel?.embedDim ?? 768;
    const loadedModels =
      olFunnel?.loadedModels && olFunnel.loadedModels.length > 0
        ? olFunnel.loadedModels
        : olCluster?.loadedModels && olCluster.loadedModels.length > 0
          ? olCluster.loadedModels
          : Array.isArray(infraOllama?.details?.loadedModels)
            ? (infraOllama.details.loadedModels as string[])
            : [];
    const avgTokensPerSec =
      olFunnel?.avgTokensPerSec ?? funnel?.copilot?.tokensPerSec ?? 0;
    const totalPromptTokens = olFunnel?.totalPromptTokens ?? 0;
    const totalEvalTokens = olFunnel?.totalEvalTokens ?? 0;
    const localCostUsd = olFunnel?.localInferenceCostUsd ?? 0;
    const latencyMs = infraOllama?.latencyMs;

    return {
      reachable,
      status: (reachable ? 'UP' : 'DOWN') as NodeHealthStatus,
      baseUrl,
      activeMainModel,
      activeFastModel,
      activeEmbedModel,
      embedDim,
      loadedModels,
      avgTokensPerSec,
      totalPromptTokens,
      totalEvalTokens,
      localCostUsd,
      latencyMs,
      badge:
        olFunnel?.badge || 'AI nội bộ · Qwen 2.5 · 0₫ chi phí · Bảo mật tại chỗ',
    };
  }, [cluster, funnel]);

  // Ensure PostgreSQL 16 (:5432), Product Image Storage (:9000), and Ollama (:11434) appear cleanly in Vietnamese
  const infraNodes = useMemo(() => {
    const raw = cluster?.infra ?? [];
    const list: ClusterNodeHealth[] = [...raw];
    const overallSt = cluster?.overallStatus
      ? normalizeStatus(cluster.overallStatus)
      : servicesListCountUp(cluster?.services ?? []);
    if (!list.some((n) => n.name.toLowerCase().includes('postgres'))) {
      list.unshift({
        name: 'Hệ quản trị cơ sở dữ liệu trung tâm (10 phân vùng độc lập)',
        port: 5432,
        status: overallSt,
      });
    }
    if (
      !list.some(
        (n) =>
          n.name.toLowerCase().includes('minio') ||
          n.name.toLowerCase().includes(':9000'),
      )
    ) {
      list.splice(1, 0, {
        name: 'Kho lưu trữ hình ảnh & tư liệu sản phẩm',
        port: 9000,
        status: overallSt,
      });
    }
    if (!list.some((n) => n.name.toLowerCase().includes('ollama'))) {
      list.push({
        name: 'Động cơ AI nội bộ tại cửa hàng',
        port: 11434,
        status: localAiStatus.status,
        latencyMs: localAiStatus.latencyMs,
      });
    }
    return list;
  }, [cluster, localAiStatus.latencyMs, localAiStatus.status]);

  const tryOnProviderBreakdown = useMemo(() => {
    const f = funnel?.funnel;
    const t = funnel?.tryon;
    const pb =
      t?.providerBreakdown ??
      funnel?.tryonProviderBreakdown ??
      funnel?.providerBreakdown ??
      {};

    const falCatvton = Number(
      pb.FAL_CATVTON ?? t?.falCatvtonCount ?? t?.falCount ?? f?.tryOnFalCount ?? 0,
    );
    const hfGradioVton = Number(
      pb.HF_GRADIO_VTON ??
        t?.hfGradioVtonCount ??
        t?.hfGradioCount ??
        f?.tryOnHfGradioCount ??
        0,
    );
    const smartPoseWarp = Number(
      pb.SMART_POSE_WARP ??
        t?.smartPoseWarpCount ??
        f?.tryOnSmartPoseWarpCount ??
        0,
    );
    const photometricInpaint = Number(
      pb.PHOTOMETRIC_INPAINT ??
        t?.photometricInpaintCount ??
        f?.tryOnPhotometricInpaintCount ??
        0,
    );
    const mock = Number(pb.MOCK ?? t?.mockCount ?? f?.tryOnMockCount ?? 0);
    const cacheHit = Number(
      pb.CACHE_HIT ?? t?.cacheHitCount ?? f?.tryOnCacheHitCount ?? 0,
    );

    const tiers = [
      {
        key: 'FAL_CATVTON',
        label: 'Dựng ảnh GPU Đám mây',
        subtitle: 'Tầng khuếch tán vải độ phân giải cao',
        count: falCatvton,
        costTag: 'GPU trả phí',
        barCls: 'bg-[var(--adm-text)]',
        badgeCls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
      },
      {
        key: 'HF_GRADIO_VTON',
        label: 'Không gian GPU Cộng đồng',
        subtitle: 'Tầng thử đồ đám mây dự phòng',
        count: hfGradioVton,
        costTag: 'GPU cộng đồng',
        barCls: 'bg-zinc-500',
        badgeCls: 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300',
      },
      {
        key: 'SMART_POSE_WARP',
        label: 'Khớp Dáng Thông Minh Nội Bộ',
        subtitle: 'Biến đổi trang phục theo khung xương tại chỗ',
        count: smartPoseWarp,
        costTag: '0₫ Nội bộ',
        barCls: 'bg-blue-700',
        badgeCls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
      },
      {
        key: 'PHOTOMETRIC_INPAINT',
        label: 'Hòa Sáng Quang Học Nội Bộ',
        subtitle: 'Cân bằng ánh sáng và nếp vải tại chỗ',
        count: photometricInpaint,
        costTag: '0₫ Nội bộ',
        barCls: 'bg-zinc-600',
        badgeCls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
      },
      {
        key: 'MOCK',
        label: 'Ảnh Xem Trước Nhanh',
        subtitle: 'Ghép mẫu tham chiếu tức thì',
        count: mock,
        costTag: '0₫ Xem trước',
        barCls: 'bg-zinc-500',
        badgeCls: 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
      },
      {
        key: 'CACHE_HIT',
        label: 'Bộ Đệm Ảnh Đã Kết Xuất',
        subtitle: 'Tái sử dụng kết quả trùng khớp dưới 1 giây',
        count: cacheHit,
        costTag: '0₫ · < 1s',
        barCls: 'bg-emerald-600',
        badgeCls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
      },
    ];

    const total = tiers.reduce((sum, item) => sum + item.count, 0);
    return {
      total,
      tiers: tiers.map((item) => ({
        ...item,
        pct: total > 0 ? Math.round((item.count / total) * 100) : 0,
      })),
      counts: {
        falCatvton,
        hfGradioVton,
        smartPoseWarp,
        photometricInpaint,
        mock,
        cacheHit,
      },
    };
  }, [funnel]);

  const copilotFeedback = useMemo(() => {
    const raw =
      funnel?.copilot?.copilotFeedback ??
      funnel?.copilot?.feedbackSummary ??
      funnel?.copilotFeedback ??
      funnel?.copilotFeedbackSummary ??
      funnel?.copilotSatisfaction ??
      funnel?.feedbackSummary;
    const thumbsUp = Number(
      raw?.thumbsUp ??
        raw?.upCount ??
        raw?.up ??
        funnel?.copilot?.thumbsUp ??
        funnel?.copilot?.upCount ??
        0,
    );
    const thumbsDown = Number(
      raw?.thumbsDown ??
        raw?.downCount ??
        raw?.down ??
        funnel?.copilot?.thumbsDown ??
        funnel?.copilot?.downCount ??
        0,
    );
    const total = Number(raw?.total ?? thumbsUp + thumbsDown);
    const rawPct =
      raw?.satisfactionPct ??
      raw?.satisfactionRatePct ??
      funnel?.copilot?.satisfactionPct ??
      funnel?.copilot?.satisfactionRatePct;
    const satisfactionPct =
      typeof rawPct === 'number' && Number.isFinite(rawPct)
        ? rawPct
        : total > 0
          ? Number(((thumbsUp / total) * 100).toFixed(1))
          : 0;
    const rawReasons =
      Array.isArray(raw?.recentReasons)
        ? raw.recentReasons
        : Array.isArray(funnel?.copilot?.recentReasons)
          ? funnel.copilot.recentReasons
          : [];
    const recentReasons = rawReasons
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      .slice(0, 3);

    return {
      total,
      thumbsUp,
      thumbsDown,
      satisfactionPct,
      recentReasons,
    };
  }, [funnel]);

  const funnelSteps = useMemo(() => {
    const f = funnel?.funnel;
    const t = funnel?.tryon;
    const o = funnel?.orders;
    const pc = tryOnProviderBreakdown.counts;

    const modalOpens = f?.tryOnModalOpens ?? t?.openModalSignals ?? 0;
    const rackInteractions =
      f?.rackOrOutfitInteractions ?? Math.max(modalOpens, 1);
    const completed = f?.tryOnCompleted ?? t?.completedSessions ?? 0;
    const addToCart =
      f?.addToCartAfterTryOn ?? t?.addToCartAfterTryOnSignals ?? 0;
    const paidOrders =
      f?.paidOrders ?? o?.paidOrders ?? funnel?.payments?.succeededCharges ?? 0;

    const maxVal = Math.max(
      rackInteractions,
      modalOpens,
      completed,
      addToCart,
      paidOrders,
      1,
    );

    return [
      {
        label: '1. Tương tác Gợi ý Phối đồ',
        value: rackInteractions,
        pct: Math.round((rackInteractions / maxVal) * 100),
        detail: 'Điểm khởi phát hành trình thử dáng',
      },
      {
        label: '2. Mở phòng Thử đồ AI',
        value: modalOpens,
        pct: Math.round((modalOpens / maxVal) * 100),
        detail: 'Khách nhấn mở khung thử đồ trực tuyến',
      },
      {
        label: '3. Hoàn tất dựng ảnh Thử đồ',
        value: completed,
        pct: Math.round((completed / maxVal) * 100),
        detail: `GPU đám mây: ${pc.falCatvton + pc.hfGradioVton} · Xử lý nội bộ: ${pc.smartPoseWarp + pc.photometricInpaint} · Xem trước: ${pc.mock} · Bộ đệm: ${pc.cacheHit}`,
      },
      {
        label: '4. Thêm vào giỏ sau khi Thử đồ',
        value: addToCart,
        pct: Math.round((addToCart / maxVal) * 100),
        detail: 'Khách chọn mua ngay từ kết quả thử dáng',
      },
      {
        label: '5. Đơn hàng thanh toán thành công',
        value: paidOrders,
        pct: Math.round((paidOrders / maxVal) * 100),
        detail: 'Chuyển đổi thành doanh thu thực tế',
      },
    ];
  }, [funnel, tryOnProviderBreakdown.counts]);

  const servicesList = cluster?.services ?? [];
  const upCount = servicesList.filter(
    (s) => normalizeStatus(s.status) === 'UP',
  ).length;
  const rmaRows = useMemo(
    () => funnel?.rmaSizeExchangeByProduct ?? [],
    [funnel?.rmaSizeExchangeByProduct],
  );
  const rmaRowsPag = usePagination(rmaRows, {
    defaultPageSize: 15,
  });
  const cacheSavingsPct =
    funnel?.cacheHitSavingsPct ?? funnel?.tryon?.cacheHitSavingsPct ?? 0;
  const estAiCostPerOrder = funnel?.estimatedAiCostPerOrderUsd ?? 0;

  const overallClusterSt = cluster?.overallStatus
    ? normalizeStatus(cluster.overallStatus)
    : servicesListCountUp(servicesList);

  return (
    <div className="space-y-5">
      {/* Compact ~56px Top Page Header + Storage & DB Pills */}
      <header className="flex min-h-[56px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-base font-semibold tracking-tight text-[var(--adm-text)]">
            Giám sát Hạ tầng, CSDL &amp; Động cơ AI
          </h2>
          <LiveEcgIcon size={18} color="#059669" />
          <span
            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${STATUS_PILL_STYLE[overallClusterSt]}`}
          >
            {STATUS_LABEL_VI[overallClusterSt]} · {upCount}/{servicesList.length || 12} dịch vụ
          </span>
          <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            Cơ sở dữ liệu trung tâm · 10 phân vùng độc lập
          </span>
          <span className="rounded-full border border-blue-500/35 bg-blue-500/15 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
            Kho lưu trữ ảnh sản phẩm trực tuyến
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-[var(--adm-text-muted)]">
            Cập nhật: {formatDateTime(cluster?.checkedAt)}
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadOpsData()}
            className="rounded-xl bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
          >
            {loading ? 'Đang kiểm tra...' : 'Kiểm tra lại'}
          </button>
        </div>
      </header>

      {errorBanner ? (
        <div
          role="alert"
          className="rounded-2xl border border-rose-500/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-300"
        >
          {errorBanner}
        </div>
      ) : null}

      {/* 0. Prominent Local AI · Ollama Qwen 2.5 Status Card */}
      <section className="rounded-2xl border border-white/10 bg-[#111214] p-5 text-white shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-[#202227] px-3.5 py-1 text-[11px] font-medium text-zinc-100">
              <span className="relative flex h-2 w-2 items-center justify-center">
                {localAiStatus.reachable ? (
                  <span
                    aria-hidden="true"
                    className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
                  />
                ) : null}
                <span
                  className={`relative h-2 w-2 rounded-full ${
                    localAiStatus.reachable ? 'bg-emerald-400' : 'bg-rose-400'
                  }`}
                />
              </span>
              {localAiStatus.badge}
            </span>
            <h3 className="font-editorial mt-2 text-xl font-semibold text-white">
              Động cơ AI Nội Bộ · Trợ lý Quản trị &amp; Tìm kiếm Ngữ nghĩa
            </h3>
            <p className="mt-1 font-mono text-xs text-zinc-400">
              Địa chỉ nội bộ: {localAiStatus.baseUrl} · Không tốn khóa ngoài · 100% dữ liệu giữ tại máy chủ cửa hàng
            </p>
          </div>

          <div className="flex items-center gap-2.5">
            <span
              className={`rounded-full border px-3.5 py-1.5 text-[11px] font-semibold ${
                STATUS_PILL_STYLE[localAiStatus.status]
              }`}
            >
              AI Nội bộ: {STATUS_LABEL_VI[localAiStatus.status]}
              {typeof localAiStatus.latencyMs === 'number'
                ? ` · ${Math.round(localAiStatus.latencyMs)} ms`
                : ''}
            </span>
          </div>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="rounded-xl border border-white/10 bg-[#17181C] p-3.5">
            <p className="text-[10px] uppercase tracking-[0.14em] text-zinc-400">
              Mô hình suy luận chính
            </p>
            <p className="mt-1 font-mono text-base font-semibold text-white">
              {localAiStatus.activeMainModel}
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-400">
              Trợ lý điều hành &amp; tra cứu công cụ
            </p>
          </div>

          <div className="rounded-xl border border-white/10 bg-[#17181C] p-3.5">
            <p className="text-[10px] uppercase tracking-[0.14em] text-zinc-400">
              Mô hình phản hồi nhanh
            </p>
            <p className="mt-1 font-mono text-base font-semibold text-white">
              {localAiStatus.activeFastModel}
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-400">
              Phân tích sắc thái &amp; phân loại hội thoại
            </p>
          </div>

          <div className="rounded-xl border border-white/10 bg-[#17181C] p-3.5">
            <p className="text-[10px] uppercase tracking-[0.14em] text-zinc-400">
              Mô hình nhúng tri thức
            </p>
            <p className="mt-1 font-mono text-base font-semibold text-white">
              {localAiStatus.activeEmbedModel}
            </p>
            <p className="mt-0.5 font-mono text-[11px] text-zinc-300">
              Vector {localAiStatus.embedDim} chiều · PostgreSQL pgvector
            </p>
          </div>

          <div className="rounded-xl border border-white/10 bg-[#17181C] p-3.5">
            <p className="text-[10px] uppercase tracking-[0.14em] text-zinc-400">
              Tốc độ phản hồi
            </p>
            <p className="mt-1 font-mono text-base font-semibold text-emerald-300">
              {localAiStatus.avgTokensPerSec > 0
                ? `${localAiStatus.avgTokensPerSec.toFixed(1)} từ/giây`
                : 'Sẵn sàng'}
            </p>
            <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
              {localAiStatus.totalPromptTokens} → {localAiStatus.totalEvalTokens} đơn vị từ
            </p>
          </div>

          <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/50 p-3.5">
            <p className="text-[10px] uppercase tracking-[0.14em] text-emerald-200">
              Chi phí suy luận nội bộ
            </p>
            <p className="mt-1 font-mono text-lg font-bold text-emerald-300">
              0₫
            </p>
            <p className="mt-0.5 text-[11px] text-emerald-100/80">
              Miễn phí 100% · Bảo mật ngoại tuyến
            </p>
          </div>
        </div>

        {/* Loaded Models Chip List */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/10 pt-3.5 text-xs">
          <span className="text-[11px] font-medium text-zinc-400">
            Mô hình đang sẵn sàng ({localAiStatus.loadedModels.length}):
          </span>
          {localAiStatus.loadedModels.length > 0 ? (
            localAiStatus.loadedModels.map((modelName) => (
              <span
                key={modelName}
                className="rounded-full border border-white/15 bg-[#202227] px-3 py-0.5 font-mono text-[11px] text-zinc-100"
              >
                {modelName}
              </span>
            ))
          ) : (
            <span className="text-[11px] text-zinc-400">
              Đang chờ động cơ AI nội bộ (:11434) báo cáo danh sách mô hình
            </span>
          )}
        </div>
      </section>

      {/* 1. Dynamic Service Cluster Health Grid & PostgreSQL 16 / Storage Strip */}
      <section className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] pb-3.5">
          <div>
            <h3 className="text-sm font-semibold text-[var(--adm-text)]">
              Trạng thái Cụm {cluster?.services?.length || 12} Dịch vụ Nghiệp vụ (
              <AnimatedTelemetryNumber value={upCount} />/{servicesList.length || 12} hoạt động tốt)
            </h3>
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              Đo độ trễ kết nối trực tiếp từng phân hệ bán hàng, kho vận, thanh toán, chăm sóc khách hàng và thử đồ AI.
            </p>
          </div>
          <span
            className={`rounded-full border px-3 py-1 text-[11px] font-semibold ${STATUS_PILL_STYLE[overallClusterSt]}`}
          >
            Toàn cụm: {STATUS_LABEL_VI[overallClusterSt]}
          </span>
        </div>

        {/* Service Health Grid */}
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {servicesList.length === 0 ? (
            <p className="col-span-full rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-6 text-center text-xs text-[var(--adm-text-muted)]">
              {loading
                ? 'Đang kiểm tra trạng thái các dịch vụ nghiệp vụ...'
                : 'Chưa nhận được phản hồi trạng thái cụm dịch vụ.'}
            </p>
          ) : (
            servicesList.map((svc) => {
              const st = normalizeStatus(svc.status);
              const latencyPct =
                typeof svc.latencyMs === 'number'
                  ? Math.min(100, Math.max(8, Math.round((svc.latencyMs / 350) * 100)))
                  : st === 'UP'
                    ? 16
                    : 0;
              return (
                <article
                  key={`${svc.name}-${svc.port ?? ''}`}
                  className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-mono font-semibold text-[var(--adm-text)]">
                      <span className="relative flex h-2 w-2 items-center justify-center">
                        {st === 'UP' ? (
                          <span
                            aria-hidden="true"
                            className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-500/70"
                          />
                        ) : null}
                        <span
                          className={`relative h-1.5 w-1.5 rounded-full ${
                            st === 'UP'
                              ? 'bg-emerald-500'
                              : st === 'DEGRADED'
                                ? 'bg-amber-500'
                                : 'bg-rose-500'
                          }`}
                        />
                      </span>
                      {svc.name}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${STATUS_PILL_STYLE[st]}`}
                    >
                      {STATUS_LABEL_VI[st]}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-[var(--adm-text-muted)]">
                    <span>Cổng :{svc.port ?? '—'}</span>
                    <span className="font-semibold text-[var(--adm-text)]">
                      {typeof svc.latencyMs === 'number'
                        ? `${Math.round(svc.latencyMs)} ms`
                        : '—'}
                    </span>
                  </div>
                  <div className="mt-2">
                    <LiveStreamProgressBar
                      percent={latencyPct}
                      tone={
                        st === 'DOWN'
                          ? 'crimson'
                          : st === 'DEGRADED' || (svc.latencyMs ?? 0) > 250
                            ? 'amber'
                            : 'emerald'
                      }
                      height="xs"
                      ariaLabel={`Độ trễ ${svc.name}`}
                    />
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Database & Storage Infrastructure Strip */}
        <div className="mt-4 border-t border-[var(--adm-border)] pt-4">
          <p className="text-[11px] font-semibold text-[var(--adm-text)]">
            Hạ tầng Cơ sở dữ liệu &amp; Kho lưu trữ lõi
          </p>
          <div className="mt-2.5 grid gap-2.5 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-2.5 text-xs">
              <div>
                <p className="font-semibold text-[var(--adm-text)]">
                  Hệ quản trị cơ sở dữ liệu trung tâm (10 phân vùng độc lập)
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                  Cô lập quyền truy cập riêng cho từng phân hệ đơn hàng, tồn kho, sản phẩm và tài chính
                </p>
              </div>
              <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${STATUS_PILL_STYLE[overallClusterSt]}`}>
                {STATUS_LABEL_VI[overallClusterSt]}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-xl border border-blue-500/35 bg-blue-500/15 px-3.5 py-2.5 text-xs">
              <div>
                <p className="font-semibold text-[var(--adm-text)]">
                  Kho lưu trữ hình ảnh &amp; tư liệu sản phẩm
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                  Lưu trữ ảnh gốc sản phẩm, bộ phối người mẫu, biên lai thanh toán và video trang chủ
                </p>
              </div>
              <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${STATUS_PILL_STYLE[overallClusterSt]}`}>
                {STATUS_LABEL_VI[overallClusterSt]}
              </span>
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {infraNodes.map((node) => {
              const st = normalizeStatus(node.status);
              const displayName = formatInfraNodeNameVi(node.name);
              return (
                <span
                  key={node.name}
                  className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1 text-[11px] ${STATUS_PILL_STYLE[st]}`}
                >
                  <strong>{displayName}</strong>
                  <span>· {STATUS_LABEL_VI[st]}</span>
                  {typeof node.latencyMs === 'number' ? (
                    <span className="font-mono opacity-80">
                      {Math.round(node.latencyMs)} ms
                    </span>
                  ) : null}
                </span>
              );
            })}
          </div>
        </div>
      </section>

      {/* 2. Dead-Letter Queue Operational Console */}
      <section className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--adm-border)] pb-3.5">
          <div>
            <h3 className="text-sm font-semibold text-[var(--adm-text)]">
              Quản trị Hàng đợi Tác vụ Lỗi &amp; Đẩy xử lý lại
            </h3>
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              Theo dõi các bản tin cần xử lý lại của đơn hàng, đối soát thanh toán, thông báo khách hàng và tiến trình thử đồ. Quyền thao tác dành riêng cho{' '}
              <strong title={getRoleDescriptionVi(Role.SUPER_ADMIN)}>
                {formatRoleLabelVi(Role.SUPER_ADMIN)}
              </strong>{' '}
              đã xác thực bảo mật 2 lớp.
            </p>
          </div>

          {!canManageDlq ? (
            <span
              title={getRoleDescriptionVi(Role.SUPER_ADMIN)}
              className="rounded-full border border-rose-500/35 bg-rose-500/15 px-3.5 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300"
            >
              Chế độ chỉ xem · Cần {formatRoleLabelVi(Role.SUPER_ADMIN)} xác thực 2 lớp để thao tác
            </span>
          ) : (
            <span
              title={getRoleDescriptionVi(Role.SUPER_ADMIN)}
              className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300"
            >
              {formatRoleLabelVi(Role.SUPER_ADMIN)} · Đã mở khóa xác thực 2 lớp
            </span>
          )}
        </div>

        <div className="mt-4 grid gap-3.5 lg:grid-cols-2">
          {dlqQueues.map((queue) => {
            const messages = queue.messages ?? [];
            const hasErrors = queue.messageCount > 0 || messages.length > 0;
            const queueMetaVi = formatDlqQueueTitleVi(queue.name);
            const queueStateVi =
              queue.state === 'running'
                ? 'Hoạt động tốt'
                : queue.state === 'unavailable'
                  ? 'Ngưng kết nối'
                  : (queue.state ?? 'Hoạt động tốt');

            return (
              <article
                key={queue.name}
                className={`rounded-2xl border p-4 text-xs ${
                  hasErrors
                    ? 'border-amber-500/35 bg-[var(--adm-surface)]'
                    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold text-[var(--adm-text)]">
                      {queueMetaVi.titleVi}
                    </p>
                    <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                      {queueMetaVi.subtitleVi}
                    </p>
                    <p className="mt-1 text-[11px] text-[var(--adm-text-muted)]">
                      Trạng thái: {queueStateVi} · Bản tin chờ xử lý lại:{' '}
                      <strong
                        className={
                          hasErrors
                            ? 'text-rose-700 dark:text-rose-300'
                            : 'text-emerald-700 dark:text-emerald-300'
                        }
                      >
                        {queue.messageCount}
                      </strong>
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={
                        !canManageDlq ||
                        busyAction === `replay-${queue.name}` ||
                        !hasErrors
                      }
                      onClick={() => void handleDlqReplay(queue.name)}
                      className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-surface)] disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      {busyAction === `replay-${queue.name}`
                        ? 'Đang đẩy lại...'
                        : 'Đẩy xử lý lại'}
                    </button>
                    <button
                      type="button"
                      disabled={
                        !canManageDlq ||
                        busyAction === `purge-${queue.name}` ||
                        !hasErrors
                      }
                      onClick={() => void handleDlqPurge(queue.name)}
                      className="rounded-full border border-rose-500/35 px-3.5 py-1.5 text-[11px] font-medium text-rose-700 hover:bg-rose-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-35 dark:text-rose-300"
                    >
                      {busyAction === `purge-${queue.name}`
                        ? 'Đang xóa...'
                        : 'Dọn bản ghi lỗi'}
                    </button>
                  </div>
                </div>

                {messages.length > 0 ? (
                  <DlqMessagesList
                    queueName={queue.name}
                    messages={messages}
                    expandedPayloadKey={expandedPayloadKey}
                    onToggleExpand={(key) =>
                      setExpandedPayloadKey(expandedPayloadKey === key ? null : key)
                    }
                  />
                ) : null}
              </article>
            );
          })}
        </div>
      </section>

      {/* 3. Commerce & AI Ops Telemetry Funnel */}
      <section className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--adm-border)] pb-3.5">
          <div>
            <h3 className="text-sm font-semibold text-[var(--adm-text)]">
              Phễu Chuyển Đổi Thử Đồ AI, Hiệu Suất Trợ Lý &amp; Tỷ Lệ Đổi Cỡ
            </h3>
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              Đo lường hiệu quả chuyển đổi từ phòng thử đồ trực tuyến đến đơn hàng hoàn tất và cảnh báo lệch phom cỡ.
            </p>
          </div>
        </div>

        {/* KPI Cards */}
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="rounded-xl border border-white/10 bg-[#111214] p-4 text-white">
            <p className="text-[10px] uppercase tracking-[0.14em] text-zinc-400">
              Chi phí AI ước tính / Đơn
            </p>
            <p className="font-editorial adm-tabular mt-1.5 text-3xl font-semibold text-white">
              ${estAiCostPerOrder.toFixed(4)}
            </p>
            <p className="mt-1 text-[11px] text-zinc-400">
              Thử đồ trực tuyến + AI nội bộ 0₫
            </p>
          </div>

          <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/12 p-4">
            <p className="text-[10px] uppercase tracking-[0.14em] text-emerald-700 dark:text-emerald-300">
              Tỷ lệ tái sử dụng ảnh đệm
            </p>
            <p className="font-editorial mt-1.5 text-4xl text-[var(--adm-text)]">
              {cacheSavingsPct.toFixed(1)}%
            </p>
            <p className="mt-1 text-[11px] text-emerald-700 dark:text-emerald-300">
              Tiết kiệm tài nguyên xử lý · Phản hồi dưới 1 giây
            </p>
          </div>

          <div
            data-testid="copilot-satisfaction-kpi"
            className="rounded-2xl border border-emerald-500/35 bg-[var(--adm-surface-subtle)] p-4"
          >
            <p className="text-[10px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
              Mức hài lòng Trợ lý Quản trị
            </p>
            <p className="font-editorial mt-1.5 text-4xl text-[var(--adm-text)]">
              {copilotFeedback.total > 0
                ? `${copilotFeedback.satisfactionPct.toFixed(1)}%`
                : '0.0%'}
            </p>
            <p className="mt-1 text-[11px] text-[var(--adm-text-muted)]">
              Hữu ích: {copilotFeedback.thumbsUp} · Chưa đạt: {copilotFeedback.thumbsDown} ·{' '}
              {copilotFeedback.total > 0
                ? `${copilotFeedback.total} đánh giá`
                : 'Chưa có đánh giá'}
            </p>
            {copilotFeedback.recentReasons.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {copilotFeedback.recentReasons.map((reason, idx) => (
                  <span
                    key={`${reason}-${idx}`}
                    className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 text-[10px] text-[var(--adm-text-muted)]"
                  >
                    {reason}
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
            <p className="text-[10px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
              Lá chắn An toàn Trợ lý AI
            </p>
            <p className="font-editorial mt-1.5 text-4xl text-[var(--adm-text)]">
              {funnel?.copilot?.promptInjectionsBlocked ?? 0} chặn ·{' '}
              {funnel?.copilot?.rbacDenials ?? 0} từ chối quyền
            </p>
            <p className="mt-1 text-[11px] text-[var(--adm-text-muted)]">
              {funnel?.copilot?.totalChatTurns ?? 0} lượt hội thoại · Đệm ngữ nghĩa{' '}
              {(funnel?.copilot?.semanticCacheHitRatePct ?? 0).toFixed(0)}%
            </p>
          </div>

          <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
            <p className="text-[10px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
              Cảnh báo Tồn kho &amp; Nháp nhập hàng
            </p>
            <p className="font-editorial mt-1.5 text-4xl text-[var(--adm-text)]">
              {funnel?.inventory?.lowStockCount ?? 0} sắp hết
            </p>
            <p className="mt-1 text-[11px] text-[var(--adm-text-muted)]">
              {funnel?.inventory?.activeReservationsCount ?? 0} giữ chỗ giỏ hàng ·{' '}
              {funnel?.inventory?.pendingAiDraftPosCount ?? 0} phiếu Nháp AI đề xuất
            </p>
          </div>
        </div>

        {/* Try-On Provider Tiers Breakdown (All 6 Real Provider Tiers) */}
        <div
          data-testid="tryon-provider-breakdown"
          className="mt-5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] font-semibold text-[var(--adm-text)]">
              Phân bổ 6 Tầng Kết Xuất Thử Đồ AI
            </p>
            <span className="font-mono text-[11px] text-[var(--adm-text-muted)]">
              Tổng phiên đã xử lý:{' '}
              <strong className="text-[var(--adm-text)]">
                {tryOnProviderBreakdown.total}
              </strong>
            </span>
          </div>

          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {tryOnProviderBreakdown.tiers.map((tier) => (
              <div
                key={tier.key}
                data-testid={`tryon-provider-tier-${tier.key}`}
                className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-bold text-[var(--adm-text)]">
                    {tier.label}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${tier.badgeCls}`}
                  >
                    {tier.costTag}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                  {tier.subtitle}
                </p>
                <div className="mt-2 flex items-baseline justify-between font-mono">
                  <strong className="text-lg text-[var(--adm-text)]">
                    <AnimatedTelemetryNumber value={tier.count} />
                  </strong>
                  <span className="text-[11px] text-[var(--adm-text-muted)]">
                    <AnimatedTelemetryNumber value={tier.pct} format="percent" />
                  </span>
                </div>
                <div className="mt-1.5">
                  <LiveStreamProgressBar
                    percent={Math.max(tier.pct, tier.count > 0 ? 6 : 0)}
                    tone={
                      tier.key === 'CACHE_HIT'
                        ? 'emerald'
                        : tier.key === 'FAL_CATVTON'
                          ? 'gold'
                          : 'amber'
                    }
                    height="xs"
                    ariaLabel={`${tier.label}: ${tier.pct}%`}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Visual 5-Step AI Conversion Funnel Bars */}
        <div className="mt-6 space-y-3">
          <p className="text-[11px] font-semibold text-[var(--adm-text)]">
            Phễu Chuyển đổi Khách hàng từ Phối đồ &amp; Thử dáng sang Đơn thanh toán
          </p>
          <LiveFunnelStageBar
            unitLabel="sự kiện"
            stages={funnelSteps.map((step, idx) => ({
              id: `funnel-${idx}`,
              stepNumber: idx + 1,
              label: step.label.replace(/^\d+\.\s*/, ''),
              count: step.value,
              ratePct: step.pct,
              subLabel: step.detail,
              tone:
                idx === 4
                  ? 'emerald'
                  : idx === 0
                    ? 'espresso'
                    : idx === 1 || idx === 2
                      ? 'gold'
                      : 'amber',
            }))}
          />
        </div>

        {/* RMA Size-Exchange Rate by Product Table */}
        <div className="mt-6 border-t border-[var(--adm-border)] pt-5">
          <p className="text-[11px] font-semibold text-[var(--adm-text)]">
            Tỷ lệ Đổi cỡ sau mua theo Sản phẩm
          </p>

          <div className="mt-3 overflow-hidden rounded-2xl border border-[var(--adm-border)]">
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="px-4 py-2.5">Sản phẩm / Mã hàng</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right">Số phiếu đổi trả</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right">Tỷ lệ đổi cỡ</th>
                    <th className="whitespace-nowrap px-4 py-2.5">Nguyên nhân chính</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {rmaRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="px-4 py-6 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Chưa có số liệu đổi cỡ theo sản phẩm trong kỳ thống kê hiện tại.
                      </td>
                    </tr>
                  ) : (
                    rmaRowsPag.paginatedItems.map((row) => {
                      const prodTitle = row.productName || row.productId.slice(0, 12);
                      return (
                      <tr key={`${row.productId}-${row.skuCode ?? ''}`}>
                        <td className="px-4 py-2.5 font-medium text-[var(--adm-text)]">
                          <div className="flex items-center gap-2">
                            <span className="max-w-[260px] truncate" title={prodTitle}>
                              {prodTitle}
                            </span>
                            {row.skuCode ? (
                              <span className="shrink-0 whitespace-nowrap font-mono text-[10px] text-[var(--adm-text-muted)]">
                                · {row.skuCode}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums">
                          {row.totalRmas ?? row.sizeExchangeCount ?? 0}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text-muted)]">
                          {(
                            row.sizeExchangeRatePct ??
                            row.returnRatePct ??
                            0
                          ).toFixed(1)}
                          %
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-[11.5px] text-[var(--adm-text-muted)]">
                          {formatDominantReasonVi(row.dominantReasonCode)}
                        </td>
                      </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={rmaRowsPag.page}
              pageSize={rmaRowsPag.pageSize}
              totalItems={rmaRowsPag.totalItems}
              onPageChange={rmaRowsPag.setPage}
              onPageSizeChange={rmaRowsPag.setPageSize}
              pageSizeOptions={rmaRowsPag.pageSizeOptions}
              itemLabel="sản phẩm"
              loading={loading}
            />
          </div>
        </div>
      </section>
    </div>
  );
}

interface DlqMessagesListProps {
  queueName: string;
  messages: readonly DlqMessageItem[];
  expandedPayloadKey: string | null;
  onToggleExpand: (key: string) => void;
}

function DlqMessagesList({
  queueName,
  messages,
  expandedPayloadKey,
  onToggleExpand,
}: DlqMessagesListProps) {
  const pag = usePagination(messages, { defaultPageSize: 10 });

  return (
    <div className="mt-3 space-y-2 border-t border-[var(--adm-border)] pt-3">
      {pag.paginatedItems.map((msg, idx) => {
        const globalIdx = pag.startIndex + idx;
        const key = `${queueName}-${globalIdx}`;
        const expanded = expandedPayloadKey === key;
        return (
          <div
            key={key}
            className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px]">
              <span className="max-w-[220px] truncate text-[var(--adm-text-muted)]" title={msg.correlationId ?? '—'}>
                Mã đối chiếu: {msg.correlationId ?? '—'}
              </span>
              <span className="whitespace-nowrap text-rose-700 tabular-nums dark:text-rose-300">
                Thử lại: {msg.retryCount ?? 0} ·{' '}
                {msg.failureReason ?? 'Chưa rõ nguyên nhân'}
              </span>
            </div>

            <button
              type="button"
              onClick={() => onToggleExpand(key)}
              className="mt-1.5 text-[11px] font-medium text-[var(--adm-text)] underline underline-offset-4"
            >
              {expanded ? 'Ẩn dữ liệu đối chiếu' : 'Xem dữ liệu đối chiếu'}
            </button>

            {expanded ? (
                <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-[#111214] p-3 font-mono text-[10px] text-zinc-100">
                {JSON.stringify(msg.payload ?? msg, null, 2)}
              </pre>
            ) : null}
          </div>
        );
      })}
      <div className="overflow-hidden rounded-xl border border-[var(--adm-border)]">
        <PaginationBar
          page={pag.page}
          pageSize={pag.pageSize}
          totalItems={pag.totalItems}
          onPageChange={pag.setPage}
          onPageSizeChange={pag.setPageSize}
          pageSizeOptions={pag.pageSizeOptions}
          itemLabel="bản tin lỗi"
          compact
        />
      </div>
    </div>
  );
}
