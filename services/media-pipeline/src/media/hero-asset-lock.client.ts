import { Inject, Injectable } from '@nestjs/common';
import { asRecord } from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import {
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';
import { callInternalAssetLock, toStringArr } from './internal-asset-lock';

export interface ActiveHeroSlotUsageItem {
  slotId: string;
  campaignId: string | null;
  campaignName: string | null;
  status: string;
  endsAt: string | null;
  mediaRole?: string | null;
}

export interface AssetCampaignUsageResult {
  assetId: string;
  inUse: boolean;
  activeOrScheduledCount: number;
  campaignId: string | null;
  campaignName: string | null;
  endsAt: string | null;
  slotIds: string[];
  slots: ActiveHeroSlotUsageItem[];
}

export interface OnAssetDeletedCallbackResult {
  assetId: string;
  affectedSlotIds: string[];
  pausedSlotIds: string[];
  fallbackPosterSlotIds: string[];
  callbackSucceeded: boolean;
}

const HERO_LOCK_TIMEOUT_MS = 4000;
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

@Injectable()
export class HeroAssetLockClient {
  private readonly logger = createLogger(SERVICE_NAME);

  constructor(
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig,
  ) {}

  async checkAssetUsage(
    assetId: string,
    correlationId?: string,
  ): Promise<AssetCampaignUsageResult> {
    const payload = await callInternalAssetLock({
      baseUrl: this.config.infra.paymentPromoServiceUrl,
      path: `/internal/marketing/hero-slots/asset-usage/${encodeURIComponent(assetId)}`,
      method: 'GET',
      secret: this.config.internalServiceSecret,
      correlationId,
      timeoutMs: HERO_LOCK_TIMEOUT_MS,
      assetId,
      label: 'payment-promo hero-slot asset-usage check',
      logger: this.logger,
    });
    if (!payload) {
      return {
        assetId,
        inUse: false,
        activeOrScheduledCount: 0,
        campaignId: null,
        campaignName: null,
        endsAt: null,
        slotIds: [],
        slots: [],
      };
    }

    const rawSlots = Array.isArray(payload.slots)
      ? payload.slots
      : Array.isArray(payload.usages)
        ? payload.usages
        : [];

    const activeSlots: ActiveHeroSlotUsageItem[] = [];
    for (const item of rawSlots) {
      const s = asRecord(item);
      if (!s) continue;
      const status = typeof s.status === 'string' ? s.status.toUpperCase() : 'ACTIVE';
      if (status !== 'ACTIVE' && status !== 'SCHEDULED') continue;
      const slotId = strOrNull(s.slotId) ?? strOrNull(s.id) ?? '';
      if (!slotId) continue;
      activeSlots.push({
        slotId,
        campaignId: strOrNull(s.campaignId),
        campaignName: strOrNull(s.campaignName),
        status,
        endsAt: strOrNull(s.endsAt),
        mediaRole: strOrNull(s.mediaRole),
      });
    }

    const slotIds =
      activeSlots.length > 0 ? activeSlots.map((s) => s.slotId) : toStringArr(payload.slotIds);
    const inUse =
      activeSlots.length > 0 ||
      (payload.inUse === true && slotIds.length > 0) ||
      Number(payload.activeOrScheduledCount ?? 0) > 0;
    const primarySlot = activeSlots[0];

    return {
      assetId,
      inUse,
      activeOrScheduledCount:
        activeSlots.length > 0
          ? activeSlots.length
          : Number(payload.activeOrScheduledCount ?? slotIds.length),
      campaignId: primarySlot?.campaignId ?? strOrNull(payload.campaignId),
      campaignName: primarySlot?.campaignName ?? strOrNull(payload.campaignName),
      endsAt: primarySlot?.endsAt ?? strOrNull(payload.endsAt),
      slotIds,
      slots: activeSlots,
    };
  }

  async notifyAssetDeleted(
    assetId: string,
    opts: {
      deletedBy?: string | null;
      force?: boolean;
      correlationId?: string;
    } = {},
  ): Promise<OnAssetDeletedCallbackResult> {
    const payload = await callInternalAssetLock({
      baseUrl: this.config.infra.paymentPromoServiceUrl,
      path: '/internal/marketing/hero-slots/on-asset-deleted',
      method: 'POST',
      body: {
        assetId,
        deletedBy: opts.deletedBy ?? null,
        force: opts.force === true,
        forced: opts.force === true,
      },
      secret: this.config.internalServiceSecret,
      correlationId: opts.correlationId,
      timeoutMs: HERO_LOCK_TIMEOUT_MS,
      assetId,
      label: 'payment-promo on-asset-deleted callback',
      logger: this.logger,
    });

    return {
      assetId,
      affectedSlotIds: toStringArr(payload?.affectedSlotIds),
      pausedSlotIds: toStringArr(payload?.pausedSlotIds),
      fallbackPosterSlotIds: toStringArr(payload?.fallbackPosterSlotIds),
      callbackSucceeded: payload !== null,
    };
  }
}
