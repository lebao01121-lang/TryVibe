'use client';

import {
  sessionPersonStore,
  type SessionPersonFrameStore,
} from './sessionPersonStore';
import {
  TRYON_SESSION_TTL_MS,
  type LightingPresetId,
  type SessionPersonFrame,
  type TryOnCapabilitiesState,
  type TryOnDragGarmentPayload,
} from './types';

export const TRYVIBE_GARMENT_MIME = 'application/x-tryvibe-garment';
export const MAX_COMPARE_SAVED_LOOKS = 3;

export type PipMirrorMode = 'auto' | 'live_webrtc' | 'offline_hd';

/**
 * RAM-only ephemeral saved look (strictly respects 15-minute privacy TTL;
 * NEVER persisted to localStorage or sessionStorage). Shared seamlessly
 * between `FloatingTryOnPiP`, `LiveVideoMirrorSlot`, and `VirtualTryOnModal`'s
 * `CompactCompareBar` (`0/3` tray).
 */
export interface SharedSavedTryOnLook {
  id: string;
  title: string;
  subtitle: string;
  priceVnd: number;
  resultDataUrl: string;
  createdAt: number;
  expiresAt: number;
  garmentSummary: string;
  source?: 'live_video' | 'static_tryon';
  productId?: string;
  variantId?: string;
  skuId?: string;
  slug?: string;
}

export interface PipMirrorSnapshot {
  isOpen: boolean;
  isMinimized: boolean;
  /** Live-Video-First mode: `'auto'` activates live WebRTC whenever `capabilities.streamVtonAvailable === true` */
  mode: PipMirrorMode;
  liveActive: boolean;
  activeGarment: TryOnDragGarmentPayload | null;
  personFrame: SessionPersonFrame | null;
  privacyConsent: boolean;
  resultDataUrl: string | null;
  providerBadge: string | null;
  lightingPreset: LightingPresetId;
  synthesizing: boolean;
  progressPct: number;
  stageLabel: string;
  errorMessage: string | null;
  capabilities: TryOnCapabilitiesState | null;
  /** RAM-only 0/3 compare tray looks (15-min auto-purge TTL, zero disk persistence) */
  savedLooks: SharedSavedTryOnLook[];
  /** Monotonic version bumped whenever a garment is swapped via PiP drag/drop or + Thử Ngay */
  swapNonce: number;
}

const INITIAL_STATE: PipMirrorSnapshot = {
  isOpen: false,
  isMinimized: false,
  mode: 'auto',
  liveActive: false,
  activeGarment: null,
  personFrame: null,
  privacyConsent: false,
  resultDataUrl: null,
  providerBadge: null,
  lightingPreset: 'atelier',
  synthesizing: false,
  progressPct: 0,
  stageLabel: '',
  errorMessage: null,
  capabilities: null,
  savedLooks: [],
  swapNonce: 0,
};

type Listener = (state: PipMirrorSnapshot) => void;

export class PipMirrorStore {
  private state: PipMirrorSnapshot = { ...INITIAL_STATE };
  private listeners = new Set<Listener>();
  private ttlTimer: ReturnType<typeof setTimeout> | null = null;
  private portraitExpiresAt: number | null = null;

  constructor(personStore: SessionPersonFrameStore = sessionPersonStore) {
    personStore.subscribe((reason) => {
      if (reason === 'expired' || reason === 'manual_clear') {
        this.purgePortraitState(true);
      }
    });
  }

  private syncPortraitExpiry(
    personFrame: SessionPersonFrame | null,
    resultDataUrl: string | null,
  ): void {
    if (personFrame) {
      const now = Date.now();
      const capturedAt = Number.isFinite(personFrame.capturedAt)
        ? personFrame.capturedAt
        : now;
      this.portraitExpiresAt =
        Number.isFinite(personFrame.expiresAt) && personFrame.expiresAt > 0
          ? personFrame.expiresAt
          : capturedAt + TRYON_SESSION_TTL_MS;
    } else if (resultDataUrl) {
      this.portraitExpiresAt =
        this.portraitExpiresAt ?? Date.now() + TRYON_SESSION_TTL_MS;
    } else {
      this.portraitExpiresAt = null;
    }
  }

  private purgePortraitState(shouldEmit: boolean): boolean {
    if (
      this.state.personFrame === null &&
      this.state.resultDataUrl === null &&
      this.portraitExpiresAt === null
    ) {
      return false;
    }
    this.portraitExpiresAt = null;
    this.state = {
      ...this.state,
      personFrame: null,
      resultDataUrl: null,
      providerBadge: null,
      synthesizing: false,
    };
    this.scheduleNextExpiryTimer();
    if (shouldEmit) {
      this.emit();
    }
    return true;
  }

  getSnapshot(): PipMirrorSnapshot {
    this.pruneExpiredLooks(false);
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.state;
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private scheduleNextExpiryTimer(): void {
    if (this.ttlTimer !== null) {
      clearTimeout(this.ttlTimer);
      this.ttlTimer = null;
    }
    const deadlines: number[] = this.state.savedLooks.map((l) => l.expiresAt);
    if (
      (this.state.personFrame !== null || this.state.resultDataUrl !== null) &&
      this.portraitExpiresAt !== null
    ) {
      deadlines.push(this.portraitExpiresAt);
    }
    if (deadlines.length === 0) return;
    const earliest = Math.min(...deadlines);
    const delayMs = Math.max(25, earliest - Date.now() + 25);
    this.ttlTimer = setTimeout(() => {
      this.pruneExpiredLooks(true);
    }, delayMs);
    this.ttlTimer.unref?.();
  }

  pruneExpiredLooks(shouldEmit = true): boolean {
    const now = Date.now();
    const alive = this.state.savedLooks.filter((look) => look.expiresAt > now);
    const looksChanged = alive.length !== this.state.savedLooks.length;
    const portraitExpired =
      (this.state.personFrame !== null || this.state.resultDataUrl !== null) &&
      this.portraitExpiresAt !== null &&
      this.portraitExpiresAt <= now;

    if (!looksChanged && !portraitExpired) {
      return false;
    }
    if (portraitExpired) {
      this.portraitExpiresAt = null;
    }
    this.state = {
      ...this.state,
      ...(looksChanged ? { savedLooks: alive } : {}),
      ...(portraitExpired
        ? {
            personFrame: null,
            resultDataUrl: null,
            providerBadge: null,
            synthesizing: false,
          }
        : {}),
    };
    this.scheduleNextExpiryTimer();
    if (shouldEmit) {
      this.emit();
    }
    return true;
  }

  pushSavedLook(
    look: Omit<SharedSavedTryOnLook, 'expiresAt'> & { expiresAt?: number },
  ): { looks: SharedSavedTryOnLook[]; added: SharedSavedTryOnLook; replacedOldest: boolean } {
    this.pruneExpiredLooks(false);
    const createdAt = look.createdAt || Date.now();
    const entry: SharedSavedTryOnLook = {
      ...look,
      createdAt,
      expiresAt: look.expiresAt ?? createdAt + TRYON_SESSION_TTL_MS,
    };
    const filtered = this.state.savedLooks.filter((item) => item.id !== entry.id);
    const replacedOldest = filtered.length >= MAX_COMPARE_SAVED_LOOKS;
    const nextLooks = [entry, ...filtered].slice(0, MAX_COMPARE_SAVED_LOOKS);
    this.state = {
      ...this.state,
      savedLooks: nextLooks,
    };
    this.scheduleNextExpiryTimer();
    this.emit();
    return { looks: nextLooks, added: entry, replacedOldest };
  }

  removeSavedLook(id: string): void {
    const nextLooks = this.state.savedLooks.filter((item) => item.id !== id);
    if (nextLooks.length === this.state.savedLooks.length) return;
    this.state = {
      ...this.state,
      savedLooks: nextLooks,
    };
    this.scheduleNextExpiryTimer();
    this.emit();
  }

  clearSavedLooks(): void {
    if (this.state.savedLooks.length === 0) return;
    this.state = {
      ...this.state,
      savedLooks: [],
    };
    this.scheduleNextExpiryTimer();
    this.emit();
  }

  patch(partial: Partial<PipMirrorSnapshot>): void {
    this.state = {
      ...this.state,
      ...partial,
    };
    if (
      partial.personFrame !== undefined ||
      partial.resultDataUrl !== undefined
    ) {
      this.syncPortraitExpiry(this.state.personFrame, this.state.resultDataUrl);
    }
    if (
      partial.savedLooks !== undefined ||
      partial.personFrame !== undefined ||
      partial.resultDataUrl !== undefined
    ) {
      this.scheduleNextExpiryTimer();
    }
    this.emit();
  }

  minimizeFromModal(params: {
    activeGarment: TryOnDragGarmentPayload | null;
    personFrame: SessionPersonFrame | null;
    privacyConsent: boolean;
    resultDataUrl: string | null;
    providerBadge: string | null;
    lightingPreset: LightingPresetId;
    capabilities: TryOnCapabilitiesState | null;
    mode?: PipMirrorMode;
  }): void {
    const resolvedMode: PipMirrorMode =
      params.mode ??
      (params.capabilities?.streamVtonAvailable ? 'live_webrtc' : 'auto');
    this.state = {
      ...this.state,
      isOpen: true,
      isMinimized: true,
      mode: resolvedMode,
      liveActive: false,
      activeGarment: params.activeGarment,
      personFrame: params.personFrame,
      privacyConsent: params.privacyConsent,
      resultDataUrl: params.resultDataUrl,
      providerBadge: params.providerBadge,
      lightingPreset: params.lightingPreset,
      capabilities: params.capabilities,
      synthesizing: false,
      errorMessage: null,
    };
    this.syncPortraitExpiry(params.personFrame, params.resultDataUrl);
    this.scheduleNextExpiryTimer();
    this.emit();
  }

  openOrSwapInPip(garment: TryOnDragGarmentPayload): void {
    this.state = {
      ...this.state,
      isOpen: true,
      isMinimized: true,
      activeGarment: garment,
      errorMessage: null,
      swapNonce: this.state.swapNonce + 1,
    };
    this.emit();
  }

  closePip(): void {
    this.portraitExpiresAt = null;
    this.state = {
      ...this.state,
      isOpen: false,
      isMinimized: false,
      liveActive: false,
      personFrame: null,
      resultDataUrl: null,
      providerBadge: null,
      privacyConsent: false,
      synthesizing: false,
      errorMessage: null,
    };
    this.scheduleNextExpiryTimer();
    this.emit();
  }
}

export const pipMirrorStore = new PipMirrorStore();

/**
 * Serializes a TryVibe garment into HTML5 DataTransfer for drag-and-drop into
 * FloatingTryOnPiP or MirrorGarmentDropZone (`application/x-tryvibe-garment`).
 */
export function attachTryVibeGarmentDragData(
  dataTransfer: DataTransfer | null | undefined,
  payload: TryOnDragGarmentPayload,
): void {
  if (!dataTransfer) return;
  try {
    const serialized = JSON.stringify(payload);
    dataTransfer.setData(TRYVIBE_GARMENT_MIME, serialized);
    dataTransfer.setData('text/plain', payload.name);
    if (payload.imageUrl) {
      dataTransfer.setData('text/uri-list', payload.imageUrl);
    }
    dataTransfer.effectAllowed = 'copy';
  } catch {
    // Ignore restricted drag environments
  }
}

/**
 * Parses a dragged TryVibe garment payload from an HTML5 DragEvent DataTransfer.
 */
export function parseTryVibeGarmentDragData(
  dataTransfer: DataTransfer | null | undefined,
): TryOnDragGarmentPayload | null {
  if (!dataTransfer) return null;
  try {
    const raw = dataTransfer.getData(TRYVIBE_GARMENT_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TryOnDragGarmentPayload> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.productId !== 'string' ||
      parsed.productId.trim().length === 0 ||
      typeof parsed.name !== 'string' ||
      parsed.name.trim().length === 0
    ) {
      return null;
    }
    return {
      productId: parsed.productId.trim(),
      variantId: typeof parsed.variantId === 'string' ? parsed.variantId : undefined,
      skuId: typeof parsed.skuId === 'string' ? parsed.skuId : undefined,
      slug: typeof parsed.slug === 'string' ? parsed.slug : undefined,
      name: parsed.name.trim(),
      imageUrl: typeof parsed.imageUrl === 'string' ? parsed.imageUrl : '',
      garmentRgbaDataUrl:
        typeof parsed.garmentRgbaDataUrl === 'string'
          ? parsed.garmentRgbaDataUrl
          : undefined,
      garmentStudioDataUrl:
        typeof parsed.garmentStudioDataUrl === 'string'
          ? parsed.garmentStudioDataUrl
          : undefined,
      sleeveStyle:
        parsed.sleeveStyle === 'short_sleeve' ||
        parsed.sleeveStyle === 'long_sleeve' ||
        parsed.sleeveStyle === 'sleeveless'
          ? parsed.sleeveStyle
          : undefined,
      garmentBounds:
        parsed.garmentBounds &&
        typeof parsed.garmentBounds === 'object' &&
        typeof parsed.garmentBounds.x0 === 'number' &&
        typeof parsed.garmentBounds.y0 === 'number' &&
        typeof parsed.garmentBounds.x1 === 'number' &&
        typeof parsed.garmentBounds.y1 === 'number'
          ? {
              x0: parsed.garmentBounds.x0,
              y0: parsed.garmentBounds.y0,
              x1: parsed.garmentBounds.x1,
              y1: parsed.garmentBounds.y1,
            }
          : undefined,
      colorName: typeof parsed.colorName === 'string' ? parsed.colorName : undefined,
      colorHex: typeof parsed.colorHex === 'string' ? parsed.colorHex : undefined,
      priceVnd:
        typeof parsed.priceVnd === 'number' && Number.isFinite(parsed.priceVnd)
          ? parsed.priceVnd
          : undefined,
      slot: parsed.slot,
      garmentCategory: parsed.garmentCategory,
    };
  } catch {
    return null;
  }
}
