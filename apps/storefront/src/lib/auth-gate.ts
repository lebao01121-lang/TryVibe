import {
  GUEST_DWELL_STORAGE_KEY,
  GUEST_GATE_COOKIE_NAME,
  OutfitSlot,
  PENDING_INTENT_STORAGE_KEY,
  PENDING_INTENT_TTL_MS,
  PendingServiceIntentSchema as ContractsPendingServiceIntentSchema,
  advanceActiveDwellState,
  applySoftOnceExtension,
  asRecord,
  createInitialGuestDwellState,
  getEffectiveLimitSec,
  hasControlChars,
  isAuthGateWhitelistedPath as isContractsAuthGateWhitelistedPath,
  isSearchOrSocialCrawler,
  normalizeAuthGatePathname as normalizePathname,
  parseAuthGateMode,
  parseGuestBrowseLimitSec,
  sanitizeGuestDwellState,
  type AuthGateMode,
  type GuestDwellState,
  type PendingServiceIntent as ContractsPendingServiceIntent,
} from '@atelier/contracts';
import { getStoredSession } from './api-client';
import { rewriteMinioUrlsDeep } from './media-url';

export {
  GUEST_DWELL_STORAGE_KEY,
  PENDING_INTENT_STORAGE_KEY,
  PENDING_INTENT_TTL_MS,
  advanceActiveDwellState,
  applySoftOnceExtension,
  createInitialGuestDwellState,
  getEffectiveLimitSec,
  isSearchOrSocialCrawler,
  normalizePathname,
  parseAuthGateMode,
  parseGuestBrowseLimitSec,
  sanitizeGuestDwellState,
  type AuthGateMode,
  type GuestDwellState,
};

export const MODEL_STYLING_DRAFT_STORAGE_KEY = 'tv_model_styling_draft_v1';
export const PENDING_INTENT_CONSUMED_STORAGE_KEY = 'tv_pending_intent_consumed_v1';

export interface ModelStylingSnapshotSlot {
  productId: string;
  skuId: string | null;
  sizeCode: string | null;
  colorName: string | null;
  checkedForCart: boolean;
}

export interface ModelStylingSnapshot {
  activePresetId: string | null;
  activeStudioModelId: string | null;
  activeModelGender: 'FEMALE' | 'MALE';
  genderSwitchMode: 'AUTO' | 'PINNED';
  viewSide: 'FRONT' | 'BACK';
  slots: Partial<Record<OutfitSlot, ModelStylingSnapshotSlot>>;
  returnPath: string;
  createdAt: number;
}

interface ModelStylingPendingIntentBase {
  intentToken?: string;
  snapshot: ModelStylingSnapshot;
  comboHash?: string | null;
  productTitle?: string;
  thumbnailUrl?: string;
  modelLabel?: string;
  returnPath: string;
  createdAt: number;
}

export interface PendingModelStylingRenderComboIntent
  extends ModelStylingPendingIntentBase {
  type: 'MODEL_STYLING_RENDER_COMBO';
  qualityMode?: 'fast' | 'hd';
  forceRerender?: boolean;
}

export interface PendingModelStylingAddBundleCartIntent
  extends ModelStylingPendingIntentBase {
  type: 'MODEL_STYLING_ADD_BUNDLE_CART';
  packagingOptionId?: string | null;
  giftNote?: string | null;
  checkedCount?: number;
  openCartDrawer?: boolean;
}

export interface PendingModelStylingSaveOutfitIntent
  extends ModelStylingPendingIntentBase {
  type: 'MODEL_STYLING_SAVE_OUTFIT';
  titleVi?: string;
  noteVi?: string | null;
  occasion?: string | null;
  previewImageUrl?: string | null;
}

export interface PendingModelStylingPersonalTryOnIntent
  extends ModelStylingPendingIntentBase {
  type: 'MODEL_STYLING_PERSONAL_TRYON';
  itemCount?: number;
}

export type ModelStylingPendingServiceIntent =
  | PendingModelStylingRenderComboIntent
  | PendingModelStylingAddBundleCartIntent
  | PendingModelStylingSaveOutfitIntent
  | PendingModelStylingPersonalTryOnIntent;

export type ModelStylingPendingIntentType =
  ModelStylingPendingServiceIntent['type'];

export type PendingServiceIntent =
  | ContractsPendingServiceIntent
  | ModelStylingPendingServiceIntent;

export const MODEL_STYLING_PENDING_INTENT_TYPES: ReadonlySet<string> = new Set<
  ModelStylingPendingIntentType
>([
  'MODEL_STYLING_RENDER_COMBO',
  'MODEL_STYLING_ADD_BUNDLE_CART',
  'MODEL_STYLING_SAVE_OUTFIT',
  'MODEL_STYLING_PERSONAL_TRYON',
]);

export function isModelStylingPendingIntent(
  intent: PendingServiceIntent | null | undefined,
): intent is ModelStylingPendingServiceIntent {
  return Boolean(intent && MODEL_STYLING_PENDING_INTENT_TYPES.has(intent.type));
}

const VALID_OUTFIT_SLOTS: readonly OutfitSlot[] = [
  OutfitSlot.HEADWEAR,
  OutfitSlot.TOP,
  OutfitSlot.BOTTOM,
  OutfitSlot.ONE_PIECE,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
  OutfitSlot.COMPANION,
];

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return readOptionalNonEmptyString(value);
}

function readPositiveTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.trunc(value);
}

export function parseModelStylingSnapshot(
  raw: unknown,
): ModelStylingSnapshot | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const activeModelGender =
    obj.activeModelGender === 'MALE'
      ? 'MALE'
      : obj.activeModelGender === 'FEMALE'
        ? 'FEMALE'
        : null;
  const genderSwitchMode =
    obj.genderSwitchMode === 'PINNED'
      ? 'PINNED'
      : obj.genderSwitchMode === 'AUTO'
        ? 'AUTO'
        : null;
  const viewSide =
    obj.viewSide === 'BACK'
      ? 'BACK'
      : obj.viewSide === 'FRONT'
        ? 'FRONT'
        : null;
  const returnPath = readOptionalNonEmptyString(obj.returnPath);
  const createdAt = readPositiveTimestamp(obj.createdAt);
  const slotsObj = asRecord(obj.slots);

  if (
    !activeModelGender ||
    !genderSwitchMode ||
    !viewSide ||
    !returnPath ||
    createdAt === null ||
    !slotsObj
  ) {
    return null;
  }

  const slots: Partial<Record<OutfitSlot, ModelStylingSnapshotSlot>> = {};
  for (const slot of VALID_OUTFIT_SLOTS) {
    const rawSlot = slotsObj[slot];
    if (rawSlot === undefined) continue;
    const slotRec = asRecord(rawSlot);
    if (!slotRec) return null;
    const productId = readOptionalNonEmptyString(slotRec.productId);
    if (!productId || typeof slotRec.checkedForCart !== 'boolean') {
      return null;
    }
    const skuId = readNullableString(slotRec.skuId);
    const sizeCode = readNullableString(slotRec.sizeCode);
    const colorName = readNullableString(slotRec.colorName);
    slots[slot] = {
      productId,
      skuId: skuId ?? null,
      sizeCode: sizeCode ?? null,
      colorName: colorName ?? null,
      checkedForCart: slotRec.checkedForCart,
    };
  }

  return {
    activePresetId: readNullableString(obj.activePresetId) ?? null,
    activeStudioModelId: readNullableString(obj.activeStudioModelId) ?? null,
    activeModelGender,
    genderSwitchMode,
    viewSide,
    slots,
    returnPath,
    createdAt,
  };
}

function parseModelStylingPendingIntent(
  raw: unknown,
): ModelStylingPendingServiceIntent | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (!MODEL_STYLING_PENDING_INTENT_TYPES.has(type)) {
    return null;
  }

  const snapshot = parseModelStylingSnapshot(obj.snapshot);
  const returnPath = readOptionalNonEmptyString(obj.returnPath);
  const createdAt = readPositiveTimestamp(obj.createdAt);
  if (!snapshot || !returnPath || createdAt === null) {
    return null;
  }

  const intentToken = readOptionalNonEmptyString(obj.intentToken);
  const comboHash = readNullableString(obj.comboHash);
  const productTitle = readOptionalNonEmptyString(obj.productTitle);
  const thumbnailUrl = readOptionalNonEmptyString(obj.thumbnailUrl);
  const modelLabel = readOptionalNonEmptyString(obj.modelLabel);

  const base: ModelStylingPendingIntentBase = {
    ...(intentToken ? { intentToken } : {}),
    snapshot,
    ...(comboHash !== undefined ? { comboHash } : {}),
    ...(productTitle ? { productTitle } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    returnPath,
    createdAt,
  };

  switch (type as ModelStylingPendingIntentType) {
    case 'MODEL_STYLING_RENDER_COMBO': {
      const qualityMode =
        obj.qualityMode === 'hd' || obj.qualityMode === 'fast'
          ? obj.qualityMode
          : undefined;
      return {
        ...base,
        type: 'MODEL_STYLING_RENDER_COMBO',
        ...(qualityMode ? { qualityMode } : {}),
        ...(typeof obj.forceRerender === 'boolean'
          ? { forceRerender: obj.forceRerender }
          : {}),
      };
    }

    case 'MODEL_STYLING_ADD_BUNDLE_CART': {
      const packagingOptionId = readNullableString(obj.packagingOptionId);
      const giftNote =
        obj.giftNote === null
          ? null
          : typeof obj.giftNote === 'string'
            ? obj.giftNote.slice(0, 140)
            : undefined;
      const checkedCount =
        typeof obj.checkedCount === 'number' &&
        Number.isFinite(obj.checkedCount) &&
        obj.checkedCount >= 0
          ? Math.min(20, Math.trunc(obj.checkedCount))
          : undefined;
      return {
        ...base,
        type: 'MODEL_STYLING_ADD_BUNDLE_CART',
        ...(packagingOptionId !== undefined ? { packagingOptionId } : {}),
        ...(giftNote !== undefined ? { giftNote } : {}),
        ...(checkedCount !== undefined ? { checkedCount } : {}),
        ...(typeof obj.openCartDrawer === 'boolean'
          ? { openCartDrawer: obj.openCartDrawer }
          : {}),
      };
    }

    case 'MODEL_STYLING_SAVE_OUTFIT': {
      const titleVi = readOptionalNonEmptyString(obj.titleVi)?.slice(0, 160);
      const noteVi =
        obj.noteVi === null
          ? null
          : typeof obj.noteVi === 'string'
            ? obj.noteVi.slice(0, 400)
            : undefined;
      const occasion = readNullableString(obj.occasion);
      const previewImageUrl = readNullableString(obj.previewImageUrl);
      return {
        ...base,
        type: 'MODEL_STYLING_SAVE_OUTFIT',
        ...(titleVi ? { titleVi } : {}),
        ...(noteVi !== undefined ? { noteVi } : {}),
        ...(occasion !== undefined ? { occasion } : {}),
        ...(previewImageUrl !== undefined ? { previewImageUrl } : {}),
      };
    }

    case 'MODEL_STYLING_PERSONAL_TRYON': {
      const itemCount =
        typeof obj.itemCount === 'number' &&
        Number.isFinite(obj.itemCount) &&
        obj.itemCount >= 0
          ? Math.min(10, Math.trunc(obj.itemCount))
          : undefined;
      return {
        ...base,
        type: 'MODEL_STYLING_PERSONAL_TRYON',
        ...(itemCount !== undefined ? { itemCount } : {}),
      };
    }
  }
}

export function parseStorefrontPendingServiceIntent(
  raw: unknown,
): PendingServiceIntent | null {
  const modelStylingIntent = parseModelStylingPendingIntent(raw);
  if (modelStylingIntent) {
    return rewriteMinioUrlsDeep(modelStylingIntent);
  }
  const legacy = ContractsPendingServiceIntentSchema.safeParse(raw);
  return legacy.success ? rewriteMinioUrlsDeep(legacy.data) : null;
}

let intentTokenCounter = 0;
const consumedModelStylingTokensMemory = new Set<string>();
const MAX_CONSUMED_TOKENS_STORED = 32;

export function generatePendingIntentToken(): string {
  if (
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  intentTokenCounter += 1;
  return `tv-intent-${Date.now().toString(36)}-${intentTokenCounter}`;
}

function readConsumedIntentTokensFromStorage(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(
      PENDING_INTENT_CONSUMED_STORAGE_KEY,
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is string =>
        typeof entry === 'string' && entry.trim().length > 0,
    );
  } catch {
    return [];
  }
}

function hasConsumedModelStylingToken(token: string): boolean {
  if (consumedModelStylingTokensMemory.has(token)) {
    return true;
  }
  const stored = readConsumedIntentTokensFromStorage();
  if (stored.includes(token)) {
    consumedModelStylingTokensMemory.add(token);
    return true;
  }
  return false;
}

function markModelStylingTokenConsumed(token: string): void {
  consumedModelStylingTokensMemory.add(token);
  if (typeof window === 'undefined') return;
  try {
    const existing = readConsumedIntentTokensFromStorage().filter(
      (entry) => entry !== token,
    );
    existing.push(token);
    const trimmed = existing.slice(-MAX_CONSUMED_TOKENS_STORED);
    window.sessionStorage.setItem(
      PENDING_INTENT_CONSUMED_STORAGE_KEY,
      JSON.stringify(trimmed),
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function clearConsumedModelStylingIntentLedger(): void {
  consumedModelStylingTokensMemory.clear();
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_INTENT_CONSUMED_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export const LEGACY_GUEST_CART_KEYS = [
  'atelier_cached_cart_v1',
  'atelier_guest_cart_v1',
  'tv_guest_cart_v1',
] as const;

export const AUTH_GATE_OPEN_EVENT = 'atelier:auth-gate-open';
export const OPEN_STYLIST_CHAT_EVENT = 'atelier:open-stylist-chat';
export const MODEL_STYLING_REPLAY_READY_EVENT =
  'atelier:model-styling-replay-ready';

export interface ModelStylingReplayReadyDetail {
  intentToken?: string;
  type?: ModelStylingPendingIntentType;
  source: 'INTENT' | 'DWELL_DRAFT';
}

export type AuthGateTriggerReason = 'DWELL_TIMEOUT' | 'SERVICE_ACTION';

export interface AuthGateOpenRequestDetail {
  reason: AuthGateTriggerReason;
  intent?: PendingServiceIntent | null;
}

const PROTECTED_SERVICE_ROUTE_PREFIXES = [
  '/gio-hang',
  '/thanh-toan',
  '/thu-do-ai',
  '/phoi-do',
  '/tai-khoan',
] as const;

export function getGuestBrowseLimitSec(): number {
  return parseGuestBrowseLimitSec(process.env.NEXT_PUBLIC_GUEST_BROWSE_LIMIT_SEC);
}

export function getAuthGateMode(): AuthGateMode {
  return parseAuthGateMode(process.env.NEXT_PUBLIC_AUTH_GATE_MODE);
}

/**
 * Absolute Whitelist routes that are NEVER blocked by the 90-120s dwell gate
 * or by Next.js protected-service middleware (delegates core contract whitelist
 * + Storefront PWA `/offline`, `/manifest.webmanifest`, `/.well-known/`).
 */
export function isAuthGateWhitelistedPath(pathname: string): boolean {
  const path = normalizePathname(pathname);
  if (path === '/oauth' || path.startsWith('/oauth/')) return false;
  if (
    path === '/offline' ||
    path === '/manifest.webmanifest' ||
    path.startsWith('/.well-known/')
  ) {
    return true;
  }
  return isContractsAuthGateWhitelistedPath(path);
}

export function isProtectedServicePath(pathname: string): boolean {
  const path = normalizePathname(pathname);
  if (isAuthGateWhitelistedPath(path)) {
    return false;
  }
  return PROTECTED_SERVICE_ROUTE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

export function hasGuestGateCookie(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return new RegExp(`(?:^|;\\s*)${GUEST_GATE_COOKIE_NAME}=1(?:;|$)`).test(
      document.cookie,
    );
  } catch {
    return false;
  }
}

export function setGuestGateCookie(): void {
  if (typeof document === 'undefined') return;
  try {
    const secureFlag =
      typeof window !== 'undefined' && window.location.protocol === 'https:'
        ? '; Secure'
        : '';
    document.cookie = `${GUEST_GATE_COOKIE_NAME}=1; Max-Age=86400; Path=/; SameSite=Lax${secureFlag}`;
  } catch {
    // Ignore restricted cookie contexts
  }
}

export function clearGuestGateCookie(): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${GUEST_GATE_COOKIE_NAME}=; Max-Age=0; Path=/; SameSite=Lax`;
  } catch {
    // Ignore restricted cookie contexts
  }
}

export function readGuestDwellState(nowMs: number = Date.now()): GuestDwellState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(GUEST_DWELL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const valid = sanitizeGuestDwellState(parsed, nowMs);
    if (!valid) {
      window.localStorage.removeItem(GUEST_DWELL_STORAGE_KEY);
      return null;
    }
    return valid;
  } catch {
    return null;
  }
}

export function writeGuestDwellState(state: GuestDwellState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GUEST_DWELL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearGuestDwellState(): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(GUEST_DWELL_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  clearGuestGateCookie();
}

export function savePendingServiceIntent(
  intent: ModelStylingPendingServiceIntent,
): ModelStylingPendingServiceIntent & { intentToken: string };
export function savePendingServiceIntent(
  intent: ContractsPendingServiceIntent,
): ContractsPendingServiceIntent;
export function savePendingServiceIntent(
  intent: PendingServiceIntent,
): PendingServiceIntent;
export function savePendingServiceIntent(
  intent: PendingServiceIntent,
): PendingServiceIntent {
  const prepared: PendingServiceIntent = isModelStylingPendingIntent(intent)
    ? {
        ...intent,
        intentToken:
          intent.intentToken && intent.intentToken.trim().length > 0
            ? intent.intentToken.trim()
            : generatePendingIntentToken(),
      }
    : intent;

  const parsed = parseStorefrontPendingServiceIntent(prepared);
  if (!parsed) {
    throw new Error('Invalid PendingServiceIntent payload.');
  }
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(
        PENDING_INTENT_STORAGE_KEY,
        JSON.stringify(parsed),
      );
    } catch {
      // Ignore sessionStorage errors
    }
  }
  return parsed;
}

export function readPendingServiceIntent(
  nowMs: number = Date.now(),
): PendingServiceIntent | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_INTENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = parseStorefrontPendingServiceIntent(JSON.parse(raw));
    if (!parsed) {
      window.sessionStorage.removeItem(PENDING_INTENT_STORAGE_KEY);
      return null;
    }
    if (nowMs - parsed.createdAt > PENDING_INTENT_TTL_MS) {
      window.sessionStorage.removeItem(PENDING_INTENT_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function consumePendingServiceIntent(
  nowMs: number = Date.now(),
): PendingServiceIntent | null {
  const intent = readPendingServiceIntent(nowMs);
  clearPendingServiceIntent();
  return intent;
}

/**
 * Single-use, React-StrictMode-safe consumer for the 4 Model Styling intents
 * stored in `tv_pending_intent_v1` (15-minute hard TTL).
 * - Leaves non-ModelStyling intents untouched.
 * - Uses both an in-memory Set and `sessionStorage` consumed-token ledger so
 *   double-mounted StrictMode effects can NEVER replay the same intent twice.
 */
export function consumePendingModelStylingIntentOnce(
  expectedToken?: string,
  nowMs: number = Date.now(),
): ModelStylingPendingServiceIntent | null {
  const intent = readPendingServiceIntent(nowMs);
  if (!intent || !isModelStylingPendingIntent(intent)) {
    return null;
  }

  const token =
    intent.intentToken && intent.intentToken.trim().length > 0
      ? intent.intentToken.trim()
      : `${intent.type}:${intent.createdAt}`;

  if (expectedToken && expectedToken.trim().length > 0 && token !== expectedToken.trim()) {
    return null;
  }

  if (nowMs - intent.createdAt > PENDING_INTENT_TTL_MS) {
    clearPendingServiceIntent();
    return null;
  }

  if (hasConsumedModelStylingToken(token)) {
    clearPendingServiceIntent();
    return null;
  }

  markModelStylingTokenConsumed(token);
  clearPendingServiceIntent();
  return {
    ...intent,
    intentToken: token,
  };
}

export function clearPendingServiceIntent(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_INTENT_STORAGE_KEY);
  } catch {
    // Ignore sessionStorage errors
  }
}

export function saveModelStylingDraftSnapshot(
  snapshot: ModelStylingSnapshot,
): ModelStylingSnapshot {
  const parsed = parseModelStylingSnapshot(snapshot);
  if (!parsed) {
    throw new Error('Invalid ModelStylingSnapshot payload.');
  }
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(
        MODEL_STYLING_DRAFT_STORAGE_KEY,
        JSON.stringify(parsed),
      );
    } catch {
      // Ignore sessionStorage errors
    }
  }
  return parsed;
}

export function readModelStylingDraftSnapshot(
  nowMs: number = Date.now(),
): ModelStylingSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(MODEL_STYLING_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = parseModelStylingSnapshot(JSON.parse(raw));
    if (!parsed) {
      window.sessionStorage.removeItem(MODEL_STYLING_DRAFT_STORAGE_KEY);
      return null;
    }
    if (nowMs - parsed.createdAt > PENDING_INTENT_TTL_MS) {
      window.sessionStorage.removeItem(MODEL_STYLING_DRAFT_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function consumeModelStylingDraftSnapshot(
  nowMs: number = Date.now(),
): ModelStylingSnapshot | null {
  const snapshot = readModelStylingDraftSnapshot(nowMs);
  clearModelStylingDraftSnapshot();
  return snapshot;
}

export function clearModelStylingDraftSnapshot(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(MODEL_STYLING_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore sessionStorage errors
  }
}

export function dispatchModelStylingReplayReady(
  detail: ModelStylingReplayReadyDetail,
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<ModelStylingReplayReadyDetail>(
      MODEL_STYLING_REPLAY_READY_EVENT,
      { detail },
    ),
  );
}

export function purgeLegacyGuestCartStorage(): void {
  if (typeof window === 'undefined') return;
  for (const key of LEGACY_GUEST_CART_KEYS) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage errors
    }
  }
}

const SAFE_CALLBACK_BASE_ORIGIN = 'https://tryvibe.local';

export function isSafeRelativeStorefrontPath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (hasControlChars(raw)) return false;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed) ||
    hasControlChars(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed, SAFE_CALLBACK_BASE_ORIGIN);
    return (
      parsed.origin === SAFE_CALLBACK_BASE_ORIGIN &&
      parsed.pathname.startsWith('/') &&
      !parsed.pathname.startsWith('//')
    );
  } catch {
    return false;
  }
}

export function getCurrentReturnPath(): string {
  if (typeof window === 'undefined') return '/';
  const raw = `${window.location.pathname}${window.location.search}`;
  return sanitizeCallbackPath(raw, '/');
}

export function sanitizeCallbackPath(
  raw: string | null | undefined,
  fallback = '/tai-khoan',
): string {
  if (typeof raw !== 'string') return fallback;
  if (hasControlChars(raw)) return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed) ||
    hasControlChars(trimmed)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, SAFE_CALLBACK_BASE_ORIGIN);
    if (
      parsed.origin !== SAFE_CALLBACK_BASE_ORIGIN ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//')
    ) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

export function sanitizeSafeCtaUrl(
  raw: string | null | undefined,
  fallback = '/khuyen-mai',
): string {
  if (typeof raw !== 'string' || hasControlChars(raw)) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\\') || /%5c/i.test(trimmed)) {
    return fallback;
  }
  if (trimmed.startsWith('/')) {
    return sanitizeCallbackPath(trimmed, fallback);
  }
  if (trimmed.toLowerCase().startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === 'https:' &&
        Boolean(parsed.hostname) &&
        !parsed.username &&
        !parsed.password
      ) {
        return parsed.toString();
      }
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export function hasCsrfSessionHintCookie(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return /(?:^|;\s*)atelier_csrf_token=[^;]+/.test(document.cookie);
  } catch {
    return false;
  }
}

export function dispatchAuthGateOpen(detail: AuthGateOpenRequestDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<AuthGateOpenRequestDetail>(AUTH_GATE_OPEN_EVENT, {
      detail,
    }),
  );
}

export function dispatchOpenStylistChat(initialPrompt?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ initialPrompt?: string }>(OPEN_STYLIST_CHAT_EVENT, {
      detail: { initialPrompt },
    }),
  );
}

/**
 * Imperative guard usable from ANY client component or action helper without
 * requiring hook wiring:
 * - If authenticated -> invokes `callbackIfAuthenticated()` immediately.
 * - If unauthenticated -> blocks original action, persists `intent` to
 *   `sessionStorage` (`tv_pending_intent_v1`, 15m TTL) and opens AtelierAuthGateModal.
 */
export function requireStorefrontAuthForService<T = void>(
  intent: PendingServiceIntent,
  callbackIfAuthenticated?: () => T,
): T | false {
  const session = getStoredSession();
  if (session?.accessToken) {
    return callbackIfAuthenticated ? callbackIfAuthenticated() : (undefined as T);
  }
  purgeLegacyGuestCartStorage();
  const saved = savePendingServiceIntent(intent);
  dispatchAuthGateOpen({ reason: 'SERVICE_ACTION', intent: saved });
  return false;
}

export function describePendingIntentForGate(
  intent: PendingServiceIntent | null | undefined,
): {
  headline: string;
  description: string;
  actionBadge: string;
} {
  if (!intent) {
    return {
      headline: 'Đăng nhập thành viên TryVibe',
      description:
        'Đăng nhập hoặc tạo tài khoản miễn phí để tiếp tục sử dụng dịch vụ mua sắm và cá nhân hóa của TryVibe.',
      actionBadge: 'Quyền lợi thành viên',
    };
  }

  switch (intent.type) {
    case 'ADD_TO_CART':
      return {
        headline: 'Đăng nhập để lưu thiết kế vào giỏ hàng',
        description:
          'Đăng nhập thành viên TryVibe để lưu thiết kế này vào giỏ hàng của bạn. Hệ thống sẽ tự động thêm ngay sau khi xác thực.',
        actionBadge: 'Thêm vào giỏ hàng',
      };
    case 'ADD_OUTFIT_BUNDLE':
      return {
        headline: 'Đăng nhập để thêm trọn bộ phối vào giỏ',
        description:
          'Đăng nhập thành viên TryVibe để lưu bộ phối đồ kèm ưu đãi Combo vào giỏ hàng cá nhân của bạn.',
        actionBadge: `Thêm bộ phối (${intent.items.length} món)`,
      };
    case 'BUY_NOW':
      return {
        headline: 'Đăng nhập để tiến hành Mua ngay',
        description:
          'Đăng nhập hoặc tạo tài khoản TryVibe trong giây lát để giữ tồn kho và chuyển thẳng đến bước thanh toán an toàn.',
        actionBadge: 'Mua ngay · Thanh toán',
      };
    case 'OPEN_TRYON': {
      const lineName = intent.productLineName?.trim();
      if (lineName) {
        return {
          headline: `Đăng nhập để ướm thử ${lineName}`,
          description: `Đăng nhập thành viên TryVibe để mở Phòng Thử Đồ AI với trọn bộ thiết kế ${lineName}`,
          actionBadge: 'Phòng Thử Đồ AI · Trọn dòng',
        };
      }
      return {
        headline: 'Đăng nhập để mở Phòng Thử Đồ AI',
        description:
          'Phòng Thử Đồ AI TryVibe bảo vệ riêng tư tuyệt đối, tự xóa ảnh sau 15 phút và gắn hạn mức cá nhân theo tài khoản thành viên của bạn.',
        actionBadge: 'Phòng Thử Đồ AI',
      };
    }
    case 'OPEN_OUTFIT_BUILDER':
      return {
        headline: 'Đăng nhập để sử dụng Phòng Phối Đồ Mix & Match',
        description:
          'Tạo tài khoản thành viên TryVibe để phối đồ Mix & Match, lưu bộ sưu tập cá nhân và nhận ưu đãi Combo Set.',
        actionBadge: 'Phối đồ Mix & Match',
      };
    case 'TOGGLE_WISHLIST':
      return {
        headline: 'Đăng nhập để lưu thiết kế Yêu thích',
        description:
          'Lưu lại thiết kế bạn yêu thích và nhận thông báo ngay khi có ưu đãi giảm giá hoặc hàng về lại size của bạn.',
        actionBadge: 'Danh sách Yêu thích',
      };
    case 'OPEN_STYLIST_CHAT':
      return {
        headline: 'Đăng nhập để trò chuyện cùng AI Stylist',
        description:
          'AI Stylist & Chuyên viên TryVibe sẽ tư vấn size, phối đồ và hỗ trợ đơn hàng dựa trên hồ sơ thành viên của bạn.',
        actionBadge: 'AI Stylist Tư Vấn',
      };
    case 'MODEL_STYLING_RENDER_COMBO':
      return {
        headline: 'Đăng nhập để AI kết xuất bộ tự phối của bạn',
        description:
          'Toàn bộ 5 khe trang phục, người mẫu và kích cỡ bạn vừa chọn đã được giữ nguyên. Đăng nhập để AI kết xuất ngay trên người mẫu.',
        actionBadge: 'AI Kết xuất · Phối đồ Người mẫu',
      };
    case 'MODEL_STYLING_ADD_BUNDLE_CART': {
      const count =
        typeof intent.checkedCount === 'number' && intent.checkedCount > 0
          ? intent.checkedCount
          : Object.values(intent.snapshot.slots).filter(
              (slot) => slot?.checkedForCart,
            ).length;
      return {
        headline: 'Đăng nhập để thêm trọn bộ phối vào giỏ hàng',
        description:
          'Đăng nhập thành viên TryVibe để tự động thêm đúng các món và kích cỡ bạn đã chọn kèm ưu đãi Combo vào giỏ hàng cá nhân.',
        actionBadge:
          count > 0 ? `Thêm bộ phối (${count} món)` : 'Thêm bộ phối vào giỏ',
      };
    }
    case 'MODEL_STYLING_SAVE_OUTFIT':
      return {
        headline: 'Đăng nhập để lưu bộ tự phối vào Tủ đồ',
        description:
          'Lưu lại tổ hợp trang phục trên người mẫu vào Tủ đồ TryVibe để mặc lại trong 1 chạm trên mọi thiết bị.',
        actionBadge: 'Lưu bộ tự phối',
      };
    case 'MODEL_STYLING_PERSONAL_TRYON':
      return {
        headline: 'Đăng nhập để ướm thử cả bộ lên ảnh của bạn',
        description:
          'Phòng Thử Đồ AI riêng tư tự xóa ảnh sau 15 phút. Sau khi đăng nhập, trọn bộ trang phục đang phối sẽ mở sẵn để bạn ướm thử ngay.',
        actionBadge: 'Ướm thử cả bộ AI',
      };
    case 'OPEN_CART_DRAWER':
    default:
      return {
        headline: 'Đăng nhập để xem Giỏ hàng của bạn',
        description:
          'Giỏ hàng TryVibe được đồng bộ an toàn theo tài khoản thành viên trên mọi thiết bị của bạn.',
        actionBadge: 'Giỏ hàng cá nhân',
      };
  }
}
