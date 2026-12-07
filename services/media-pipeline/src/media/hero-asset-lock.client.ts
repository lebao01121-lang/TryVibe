import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '@atelier/observability';
import {
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';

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

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function unwrapEnvelope(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw);
  if (!rec) return {};
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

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
    const empty: AssetCampaignUsageResult = {
      assetId,
      inUse: false,
      activeOrScheduledCount: 0,
      campaignId: null,
      campaignName: null,
      endsAt: null,
      slotIds: [],
      slots: [],
    };

    const baseUrl = this.config.infra.paymentPromoServiceUrl?.trim();
    if (!baseUrl) {
      return empty;
    }

    const url = `${baseUrl}/internal/marketing/hero-slots/asset-usage/${encodeURIComponent(assetId)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger.warn(
          { assetId, url, status: response.status },
          'payment-promo asset-usage check returned non-2xx status',
        );
        return empty;
      }

      const rawJson = (await response.json()) as unknown;
      const payload = unwrapEnvelope(rawJson);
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
        if (status !== 'ACTIVE' && status !== 'SCHEDULED') {
          continue;
        }
        const slotId =
          typeof s.slotId === 'string'
            ? s.slotId
            : typeof s.id === 'string'
              ? s.id
              : '';
        if (!slotId) continue;
        activeSlots.push({
          slotId,
          campaignId: typeof s.campaignId === 'string' ? s.campaignId : null,
          campaignName: typeof s.campaignName === 'string' ? s.campaignName : null,
          status,
          endsAt: typeof s.endsAt === 'string' ? s.endsAt : null,
          mediaRole: typeof s.mediaRole === 'string' ? s.mediaRole : null,
        });
      }

      const explicitSlotIds = Array.isArray(payload.slotIds)
        ? payload.slotIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : [];
      const slotIds =
        activeSlots.length > 0
          ? activeSlots.map((s) => s.slotId)
          : explicitSlotIds;
      const inUse =
        activeSlots.length > 0 ||
        (payload.inUse === true && slotIds.length > 0) ||
        Number(payload.activeOrScheduledCount ?? 0) > 0;

      const primarySlot = activeSlots[0];
      const campaignId =
        primarySlot?.campaignId ??
        (typeof payload.campaignId === 'string' ? payload.campaignId : null);
      const campaignName =
        primarySlot?.campaignName ??
        (typeof payload.campaignName === 'string' ? payload.campaignName : null);
      const endsAt =
        primarySlot?.endsAt ??
        (typeof payload.endsAt === 'string' ? payload.endsAt : null);

      return {
        assetId,
        inUse,
        activeOrScheduledCount:
          activeSlots.length > 0
            ? activeSlots.length
            : Number(payload.activeOrScheduledCount ?? slotIds.length),
        campaignId,
        campaignName,
        endsAt,
        slotIds,
        slots: activeSlots,
      };
    } catch (err: unknown) {
      this.logger.warn(
        {
          assetId,
          url,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to contact payment-promo for hero-slot asset-usage check',
      );
      return empty;
    } finally {
      clearTimeout(timeout);
    }
  }

  async notifyAssetDeleted(
    assetId: string,
    opts: {
      deletedBy?: string | null;
      force?: boolean;
      correlationId?: string;
    } = {},
  ): Promise<OnAssetDeletedCallbackResult> {
    const empty: OnAssetDeletedCallbackResult = {
      assetId,
      affectedSlotIds: [],
      pausedSlotIds: [],
      fallbackPosterSlotIds: [],
      callbackSucceeded: false,
    };

    const baseUrl = this.config.infra.paymentPromoServiceUrl?.trim();
    if (!baseUrl) {
      return empty;
    }

    const url = `${baseUrl}/internal/marketing/hero-slots/on-asset-deleted`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          ...(opts.correlationId ? { 'x-correlation-id': opts.correlationId } : {}),
        },
        body: JSON.stringify({
          assetId,
          deletedBy: opts.deletedBy ?? null,
          force: opts.force === true,
          forced: opts.force === true,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger.warn(
          { assetId, url, status: response.status },
          'payment-promo on-asset-deleted callback returned non-2xx status',
        );
        return empty;
      }

      const rawJson = (await response.json()) as unknown;
      const payload = unwrapEnvelope(rawJson);
      const toStringArr = (v: unknown): string[] =>
        Array.isArray(v)
          ? v.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : [];

      return {
        assetId,
        affectedSlotIds: toStringArr(payload.affectedSlotIds),
        pausedSlotIds: toStringArr(payload.pausedSlotIds),
        fallbackPosterSlotIds: toStringArr(payload.fallbackPosterSlotIds),
        callbackSucceeded: true,
      };
    } catch (err: unknown) {
      this.logger.warn(
        {
          assetId,
          url,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to invoke payment-promo on-asset-deleted callback',
      );
      return empty;
    } finally {
      clearTimeout(timeout);
    }
  }
}
