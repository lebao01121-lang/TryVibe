import { createHmac, randomUUID } from 'node:crypto';
import {
  CHAT_PAYLOAD_ENC_PREFIX,
  type ChatCryptoEngine,
} from '@atelier/ai-harness';
import {
  ChannelCustomerIdentityLinkSchema,
  ChatMessageVisibility,
  OmnichannelPlatform,
  ResolveCrossChannelIdentityResponseSchema,
  computePhashHammingDistance,
  computePhashLshBands,
  normalizeOmnichannelPlatform,
  normalizePhashHex64,
  type ChannelCustomerIdentityLink,
  type ResolveCrossChannelIdentityResponse,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import type { CopilotRagService, RagVectorDbClient } from './rag-service.js';
import { parsePgTextArray, toIsoString } from './shared/bff-order-stock-hydrator.js';

const MAX_IDENTITY_BLIND_HASHES_PER_ROW = 64;
const DEFAULT_PHASH_LSH_MAX_HAMMING = 6;
const DEFAULT_PHASH_LSH_SEARCH_LIMIT = 20;
const SHREDDED_ATTACHMENT_SENTINEL = '__SHREDDED__';

interface ChannelCustomerIdentityDbRow {
  id: string;
  source_platform: string;
  external_sender_hash: string;
  sender_display_name_enc: string | null;
  identity_blind_hashes: string[] | string | null;
  linked_user_id: string | null;
  session_count: number | string;
  first_seen_at: string | Date;
  last_seen_at: string | Date;
  created_at: string | Date;
  updated_at: string | Date;
}

interface PhashLshCandidateDbRow {
  attachment_id: string;
  session_id: string;
  session_code: string | null;
  source_platform: string | null;
  order_code: string | null;
  external_order_sn: string | null;
  attachment_type: string;
  phash_hex: string;
  phash_lsh_bands: string[] | string | null;
  forensics_verdict: string;
  created_at: string | Date;
}

export interface ResolveOmnichannelIdentityInput {
  sourcePlatform: OmnichannelPlatform | string;
  /** Pre-hashed sender hash (16..128 chars) OR omit when `externalSenderId` is provided. */
  externalSenderHash?: string | null;
  /** Raw platform sender ID (hashed in RAM via HMAC-SHA256; NEVER persisted as plaintext). */
  externalSenderId?: string | null;
  /** Already AES-256-GCM encrypted display name (`enc:v1:...`). */
  senderDisplayNameEnc?: string | null;
  /** Raw sender display name (encrypted in RAM via ChatCryptoEngine; NEVER persisted as plaintext). */
  senderDisplayName?: string | null;
  /** Optional pre-computed blind index hashes (`HMAC-SHA256`). */
  identityBlindHashes?: readonly string[];
  linkedUserId?: string | null;
  userId?: string | null;
  /** Raw in-memory identifiers canonicalized & hashed with HMAC-SHA256 (NEVER persisted in plaintext). */
  phone?: string | null;
  phones?: readonly string[];
  email?: string | null;
  emails?: readonly string[];
  bankAccount?: string | null;
  bankAccounts?: readonly string[];
  externalOrderSn?: string | null;
  externalOrderSns?: readonly string[];
  incrementSessionCount?: boolean;
}

export interface FindNearDuplicatePhashLshParams {
  phashHex: string;
  excludeSessionId?: string;
  excludeAttachmentId?: string;
  maxHammingDistance?: number;
  limit?: number;
}

export interface PhashLshNearDuplicateMatch {
  attachmentId: string;
  sessionId: string;
  sessionCode: string | null;
  sourcePlatform: OmnichannelPlatform;
  orderCode: string | null;
  externalOrderSn: string | null;
  attachmentType: string;
  phashHex: string;
  hammingDistance: number;
  matchedLshBands: string[];
  forensicsVerdict: string;
  createdAt: string;
}

/**
 * Canonicalizes Vietnamese & international phone numbers in memory into E.164 format.
 * Examples:
 * - `'0901234567'`      -> `'+84901234567'`
 * - `'0901 234 567'`    -> `'+84901234567'`
 * - `'+84 901-234-567'` -> `'+84901234567'`
 * - `'84901234567'`     -> `'+84901234567'`
 */
export function canonicalizeOmnichannelPhone(rawPhone: string | null | undefined): string | null {
  if (typeof rawPhone !== 'string') return null;
  const trimmed = rawPhone.trim();
  if (!trimmed) return null;

  const hasPlusPrefix = trimmed.startsWith('+');
  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;

  if (digits.startsWith('0084') && (digits.length === 13 || digits.length === 14)) {
    digits = digits.slice(2);
  }

  if (digits.startsWith('0') && (digits.length === 10 || digits.length === 11)) {
    return `+84${digits.slice(1)}`;
  }

  if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12)) {
    return `+${digits}`;
  }

  if (hasPlusPrefix && digits.length >= 8 && digits.length <= 15) {
    return `+${digits}`;
  }

  return null;
}

/**
 * Canonicalizes an email address in memory (trimmed lowercase).
 */
export function canonicalizeOmnichannelEmail(rawEmail: string | null | undefined): string | null {
  if (typeof rawEmail !== 'string') return null;
  const clean = rawEmail.trim().toLowerCase();
  if (!clean || clean.length > 255) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) return null;
  return clean;
}

/**
 * Canonicalizes bank account strings in memory into normalized digit tokens:
 * full account digits (`bank:<digits>`) plus suffix last-8 (`bank_last8:<last8>`)
 * so masked/partial OCR bank accounts and full refund bank accounts match cleanly.
 */
export function canonicalizeOmnichannelBankAccountTokens(
  rawAccount: string | null | undefined,
): string[] {
  if (typeof rawAccount !== 'string') return [];
  const digits = rawAccount.replace(/\D/g, '');
  if (digits.length < 6 || digits.length > 24) {
    return [];
  }
  const tokens = [`bank:${digits}`];
  if (digits.length >= 8) {
    tokens.push(`bank_last8:${digits.slice(-8)}`);
  }
  return tokens;
}

/**
 * Canonicalizes external marketplace order SNs in memory into uppercase tokens.
 * When prefixed with `SHP-` / `TTS-` / `ZLO-` / `FBM-`, emits both the prefixed and
 * unprefixed SN tokens (>= 8 chars) so webhook order SNs and mirrored order codes link.
 */
export function canonicalizeOmnichannelOrderSnTokens(
  rawSn: string | null | undefined,
): string[] {
  if (typeof rawSn !== 'string') return [];
  const cleaned = rawSn
    .trim()
    .toUpperCase()
    .replace(/^#+/, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
  if (cleaned.length < 4 || cleaned.length > 96 || !/\d/.test(cleaned)) {
    return [];
  }
  const tokens = [`ext_order:${cleaned}`];
  const prefixMatch = /^(?:SHP|TTS|ZLO|ZOA|FBM)-([A-Z0-9-]{8,})$/.exec(cleaned);
  if (prefixMatch?.[1]) {
    tokens.push(`ext_order:${prefixMatch[1]}`);
  }
  return tokens;
}

/**
 * Stage U1 (`CHK-02` & `CHK-04`):
 * - Zero-PII Cross-Channel Blind-Index Identity Linking on `channel_customer_identities`
 * - 8-Band LSH `pHash` GIN Near-Duplicate Lookup on `chat_receipt_attachments`
 *
 * Strictly bound to `rag_vector_db` (`transactionalDbConnections === 0`).
 */
export class OmnichannelIdentityService {
  private onGraphMutatedListener: (() => void) | null = null;

  constructor(
    private readonly ragService: CopilotRagService,
    private readonly cryptoEngine: ChatCryptoEngine,
    private readonly logger?: Logger,
  ) {}

  public setGraphMutationListener(listener: (() => void) | null): void {
    this.onGraphMutatedListener = listener;
  }

  private async getDb(): Promise<RagVectorDbClient> {
    return this.ragService.getRagDbClient();
  }

  private hmacBlindHex64(domainedPayload: string): string {
    return createHmac('sha256', this.cryptoEngine.blindIndexSecret)
      .update(domainedPayload, 'utf8')
      .digest('hex');
  }

  /**
   * Computes a deterministic 64-char `HMAC-SHA256` sender hash for `(sourcePlatform, rawExternalSenderId)`.
   * Never persists or logs raw external sender IDs.
   */
  public hashExternalSenderId(
    sourcePlatform: OmnichannelPlatform | string,
    rawExternalSenderId: string,
  ): string {
    const platform = normalizeOmnichannelPlatform(sourcePlatform);
    const cleanSender = rawExternalSenderId.trim();
    if (!cleanSender) {
      throw new Error('rawExternalSenderId cannot be empty when computing externalSenderHash.');
    }
    return this.hmacBlindHex64(
      `tryvibe:omnichannel:sender:v1:${platform}:${cleanSender}`,
    );
  }

  /**
   * Computes a deterministic 64-char `HMAC-SHA256` blind hash for a canonical cross-channel identifier token.
   */
  public hashCanonicalIdentifierToken(canonicalToken: string): string {
    return this.hmacBlindHex64(`tryvibe:omnichannel:identity:v1:${canonicalToken}`);
  }

  /**
   * Canonicalizes raw in-memory identifiers (VN phone, email, bank account, userId, externalOrderSn)
   * and returns deduplicated `HMAC-SHA256` blind hashes (`0%` plaintext).
   */
  public buildIdentityBlindHashesFromRaw(input: {
    phone?: string | null;
    phones?: readonly string[];
    email?: string | null;
    emails?: readonly string[];
    bankAccount?: string | null;
    bankAccounts?: readonly string[];
    userId?: string | null;
    externalOrderSn?: string | null;
    externalOrderSns?: readonly string[];
    precomputedHashes?: readonly string[];
  }): string[] {
    const canonicalTokens: string[] = [];
    const pushUnique = (tok: string | null | undefined) => {
      if (tok && !canonicalTokens.includes(tok)) {
        canonicalTokens.push(tok);
      }
    };

    const allPhones = [
      ...(input.phone ? [input.phone] : []),
      ...(input.phones ?? []),
    ];
    for (const rawPhone of allPhones) {
      const e164 = canonicalizeOmnichannelPhone(rawPhone);
      if (e164) {
        pushUnique(`phone:${e164}`);
      }
    }

    const allEmails = [
      ...(input.email ? [input.email] : []),
      ...(input.emails ?? []),
    ];
    for (const rawEmail of allEmails) {
      const email = canonicalizeOmnichannelEmail(rawEmail);
      if (email) {
        pushUnique(`email:${email}`);
      }
    }

    const allBanks = [
      ...(input.bankAccount ? [input.bankAccount] : []),
      ...(input.bankAccounts ?? []),
    ];
    for (const rawBank of allBanks) {
      for (const bankTok of canonicalizeOmnichannelBankAccountTokens(rawBank)) {
        pushUnique(bankTok);
      }
    }

    if (typeof input.userId === 'string' && input.userId.trim()) {
      pushUnique(`user:${input.userId.trim()}`);
    }

    const allOrderSns = [
      ...(input.externalOrderSn ? [input.externalOrderSn] : []),
      ...(input.externalOrderSns ?? []),
    ];
    for (const rawSn of allOrderSns) {
      for (const snTok of canonicalizeOmnichannelOrderSnTokens(rawSn)) {
        pushUnique(snTok);
      }
    }

    const hashes: string[] = [];
    const seen = new Set<string>();
    const addHash = (h: string) => {
      const clean = h.trim().toLowerCase();
      if (clean.length >= 16 && clean.length <= 128 && !seen.has(clean)) {
        seen.add(clean);
        hashes.push(clean);
      }
    };

    for (const pre of input.precomputedHashes ?? []) {
      if (typeof pre === 'string' && /^[0-9a-fA-F]{16,128}$/.test(pre.trim())) {
        addHash(pre);
      }
    }

    for (const tok of canonicalTokens) {
      addHash(this.hashCanonicalIdentifierToken(tok));
    }

    return hashes.slice(0, MAX_IDENTITY_BLIND_HASHES_PER_ROW);
  }

  private deriveIdentitySaltHex(
    sourcePlatform: OmnichannelPlatform,
    externalSenderHash: string,
  ): string {
    return this.hmacBlindHex64(
      `tryvibe:omnichannel:name-salt:v1:${sourcePlatform}:${externalSenderHash}`,
    );
  }

  /**
   * Encrypts a customer display name in RAM via `ChatCryptoEngine` (AES-256-GCM + AAD)
   * so ZERO plaintext display names ever touch `channel_customer_identities`.
   */
  public encryptSenderDisplayName(
    sourcePlatform: OmnichannelPlatform,
    externalSenderHash: string,
    rawDisplayName: string,
  ): string | null {
    const trimmed = rawDisplayName.trim().slice(0, 160);
    if (!trimmed) return null;
    const saltHex = this.deriveIdentitySaltHex(sourcePlatform, externalSenderHash);
    return this.cryptoEngine.encryptPayload({
      plaintext: trimmed,
      sessionKeySalt: saltHex,
      aadContext: {
        sessionId: `cci:${sourcePlatform}:${externalSenderHash}`,
        targetType: 'channel_customer_identity_name',
        recordId: externalSenderHash,
        senderRole: 'USER',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      },
    });
  }

  /**
   * Decrypts `senderDisplayNameEnc` in RAM only for authorized internal workflows.
   */
  public decryptSenderDisplayName(params: {
    sourcePlatform: OmnichannelPlatform;
    externalSenderHash: string;
    senderDisplayNameEnc: string | null | undefined;
  }): string | null {
    if (
      !params.senderDisplayNameEnc ||
      !params.senderDisplayNameEnc.startsWith(CHAT_PAYLOAD_ENC_PREFIX)
    ) {
      return null;
    }
    const saltHex = this.deriveIdentitySaltHex(
      params.sourcePlatform,
      params.externalSenderHash,
    );
    const decrypted = this.cryptoEngine.decryptPayload({
      ciphertext: params.senderDisplayNameEnc,
      sessionKeySalt: saltHex,
      aadContext: {
        sessionId: `cci:${params.sourcePlatform}:${params.externalSenderHash}`,
        targetType: 'channel_customer_identity_name',
        recordId: params.externalSenderHash,
        senderRole: 'USER',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      },
    });
    return decrypted.ok ? decrypted.plaintext : null;
  }

  private resolveNormalizedSenderHash(
    platform: OmnichannelPlatform,
    input: ResolveOmnichannelIdentityInput,
  ): string {
    const explicitHash =
      typeof input.externalSenderHash === 'string'
        ? input.externalSenderHash.trim()
        : '';
    if (explicitHash) {
      if (/^[0-9a-fA-F]{16,64}$/.test(explicitHash)) {
        return explicitHash.toLowerCase();
      }
      // Defense-in-depth: if caller passed a non-hex or >64-char value in externalSenderHash,
      // hash it with HMAC-SHA256 so raw sender IDs never touch disk and VARCHAR(64) never overflows.
      return this.hashExternalSenderId(platform, explicitHash);
    }

    const rawSenderId =
      typeof input.externalSenderId === 'string' ? input.externalSenderId.trim() : '';
    if (!rawSenderId) {
      throw new Error(
        'ResolveOmnichannelIdentityInput requires either externalSenderHash or externalSenderId.',
      );
    }
    return this.hashExternalSenderId(platform, rawSenderId);
  }

  private resolveEncryptedDisplayName(
    platform: OmnichannelPlatform,
    senderHash: string,
    input: ResolveOmnichannelIdentityInput,
  ): string | null {
    if (
      typeof input.senderDisplayNameEnc === 'string' &&
      input.senderDisplayNameEnc.trim()
    ) {
      const candidate = input.senderDisplayNameEnc.trim();
      if (candidate.startsWith(CHAT_PAYLOAD_ENC_PREFIX)) {
        return candidate;
      }
      // Defense-in-depth: never persist unencrypted text even if passed in senderDisplayNameEnc
      return this.encryptSenderDisplayName(platform, senderHash, candidate);
    }
    if (typeof input.senderDisplayName === 'string' && input.senderDisplayName.trim()) {
      return this.encryptSenderDisplayName(
        platform,
        senderHash,
        input.senderDisplayName,
      );
    }
    return null;
  }

  private mapIdentityRow(
    row: ChannelCustomerIdentityDbRow,
  ): ChannelCustomerIdentityLink {
    return ChannelCustomerIdentityLinkSchema.parse({
      id: String(row.id),
      sourcePlatform: normalizeOmnichannelPlatform(row.source_platform),
      externalSenderHash: String(row.external_sender_hash),
      senderDisplayNameEnc: row.sender_display_name_enc
        ? String(row.sender_display_name_enc)
        : null,
      identityBlindHashes: parsePgTextArray(row.identity_blind_hashes),
      linkedUserId: row.linked_user_id ? String(row.linked_user_id) : null,
      sessionCount: Math.max(0, Math.round(Number(row.session_count ?? 1))),
      firstSeenAt: toIsoString(row.first_seen_at),
      lastSeenAt: toIsoString(row.last_seen_at),
    });
  }

  /**
   * Upserts a Zero-PII `(source_platform, external_sender_hash)` record in `channel_customer_identities`
   * and queries `identity_blind_hashes && $1::text[]` (hitting `idx_channel_customer_identities_blind_gin`)
   * to resolve linked customer identities across all 5 omnichannel platforms.
   */
  public async resolveCrossChannelIdentity(
    input: ResolveOmnichannelIdentityInput,
  ): Promise<ResolveCrossChannelIdentityResponse> {
    const platform = normalizeOmnichannelPlatform(input.sourcePlatform);
    const senderHash = this.resolveNormalizedSenderHash(platform, input);
    const displayNameEnc = this.resolveEncryptedDisplayName(
      platform,
      senderHash,
      input,
    );
    const effectiveUserId =
      (typeof input.linkedUserId === 'string' && input.linkedUserId.trim()) ||
      (typeof input.userId === 'string' && input.userId.trim()) ||
      null;

    const incomingBlindHashes = this.buildIdentityBlindHashesFromRaw({
      phone: input.phone,
      phones: input.phones,
      email: input.email,
      emails: input.emails,
      bankAccount: input.bankAccount,
      bankAccounts: input.bankAccounts,
      userId: effectiveUserId,
      externalOrderSn: input.externalOrderSn,
      externalOrderSns: input.externalOrderSns,
      precomputedHashes: input.identityBlindHashes,
    });
    const incrementDelta = input.incrementSessionCount === false ? 0 : 1;

    const db = await this.getDb();
    const { upsertedRow, relatedRows } = await db.transaction(async (tx) => {
      const existingRes = await tx.query<ChannelCustomerIdentityDbRow>(
        `SELECT *
         FROM channel_customer_identities
         WHERE source_platform = $1
           AND external_sender_hash = $2
         FOR UPDATE`,
        [platform, senderHash],
      );
      const existing = existingRes.rows[0] ?? null;

      const mergedBlindHashes = Array.from(
        new Set([
          ...(existing ? parsePgTextArray(existing.identity_blind_hashes) : []),
          ...incomingBlindHashes,
        ]),
      ).slice(0, MAX_IDENTITY_BLIND_HASHES_PER_ROW);

      const mergedLinkedUserId =
        effectiveUserId ?? (existing?.linked_user_id ? String(existing.linked_user_id) : null);
      const mergedDisplayNameEnc =
        displayNameEnc ??
        (existing?.sender_display_name_enc
          ? String(existing.sender_display_name_enc)
          : null);

      let currentRow: ChannelCustomerIdentityDbRow;
      if (existing) {
        const updateRes = await tx.query<ChannelCustomerIdentityDbRow>(
          `UPDATE channel_customer_identities
           SET sender_display_name_enc = $2,
               identity_blind_hashes = $3::text[],
               linked_user_id = $4,
               session_count = GREATEST(1, session_count + $5),
               last_seen_at = NOW(),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            existing.id,
            mergedDisplayNameEnc,
            mergedBlindHashes,
            mergedLinkedUserId,
            incrementDelta,
          ],
        );
        currentRow = updateRes.rows[0]!;
      } else {
        const newId = `cci_${randomUUID()}`;
        const insertRes = await tx.query<ChannelCustomerIdentityDbRow>(
          `INSERT INTO channel_customer_identities (
             id, source_platform, external_sender_hash, sender_display_name_enc,
             identity_blind_hashes, linked_user_id, session_count,
             first_seen_at, last_seen_at, created_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4,
             $5::text[], $6, 1,
             NOW(), NOW(), NOW(), NOW()
           )
           RETURNING *`,
          [
            newId,
            platform,
            senderHash,
            mergedDisplayNameEnc,
            mergedBlindHashes,
            mergedLinkedUserId,
          ],
        );
        currentRow = insertRes.rows[0]!;
      }

      let matchedRelated: ChannelCustomerIdentityDbRow[] = [];
      if (mergedBlindHashes.length > 0 && mergedLinkedUserId) {
        const relRes = await tx.query<ChannelCustomerIdentityDbRow>(
          `SELECT *
           FROM channel_customer_identities
           WHERE id <> $1
             AND (
               identity_blind_hashes && $2::text[]
               OR linked_user_id = $3
             )
           ORDER BY last_seen_at DESC
           LIMIT 50`,
          [currentRow.id, mergedBlindHashes, mergedLinkedUserId],
        );
        matchedRelated = relRes.rows;
      } else if (mergedBlindHashes.length > 0) {
        const relRes = await tx.query<ChannelCustomerIdentityDbRow>(
          `SELECT *
           FROM channel_customer_identities
           WHERE id <> $1
             AND identity_blind_hashes && $2::text[]
           ORDER BY last_seen_at DESC
           LIMIT 50`,
          [currentRow.id, mergedBlindHashes],
        );
        matchedRelated = relRes.rows;
      } else if (mergedLinkedUserId) {
        const relRes = await tx.query<ChannelCustomerIdentityDbRow>(
          `SELECT *
           FROM channel_customer_identities
           WHERE id <> $1
             AND linked_user_id = $2
           ORDER BY last_seen_at DESC
           LIMIT 50`,
          [currentRow.id, mergedLinkedUserId],
        );
        matchedRelated = relRes.rows;
      }

      return {
        upsertedRow: currentRow,
        relatedRows: matchedRelated,
      };
    });

    this.onGraphMutatedListener?.();

    const identity = this.mapIdentityRow(upsertedRow);
    const relatedIdentities = relatedRows.map((row) => this.mapIdentityRow(row));

    const linkedPlatformSet = new Set<OmnichannelPlatform>([identity.sourcePlatform]);
    const linkedUserIdSet = new Set<string>();
    if (identity.linkedUserId) {
      linkedUserIdSet.add(identity.linkedUserId);
    }

    const myHashSet = new Set<string>(identity.identityBlindHashes);
    const matchedHashSet = new Set<string>();

    for (const rel of relatedIdentities) {
      linkedPlatformSet.add(rel.sourcePlatform);
      if (rel.linkedUserId) {
        linkedUserIdSet.add(rel.linkedUserId);
      }
      for (const h of rel.identityBlindHashes) {
        if (myHashSet.has(h)) {
          matchedHashSet.add(h);
        }
      }
    }

    const isReturningCrossChannelCustomer = relatedIdentities.some(
      (rel) => rel.sourcePlatform !== identity.sourcePlatform,
    );

    return ResolveCrossChannelIdentityResponseSchema.parse({
      identity,
      relatedIdentities,
      linkedPlatforms: Array.from(linkedPlatformSet),
      linkedUserIds: Array.from(linkedUserIdSet),
      matchedBlindHashCount: matchedHashSet.size,
      isReturningCrossChannelCustomer,
    });
  }

  /**
   * 8-Band LSH GIN Near-Duplicate Perceptual Hash Lookup (`CHK-04` / `BN-06`).
   *
   * 1. Computes `bands = computePhashLshBands(phashHex)` (`['b0:xx'..'b7:xx']`).
   * 2. Queries `chat_receipt_attachments` joined with `chat_sessions` via
   *    `WHERE a.phash_lsh_bands && $1::text[]` (hitting `idx_chat_receipt_phash_lsh_gin`).
   * 3. Filters exact 64-bit `computePhashHammingDistance(phashHex, row.phash_hex) <= maxHammingDistance` (default `6`).
   * 4. Returns matches sorted by `(hammingDistance ASC, createdAt DESC)`.
   */
  public async findNearDuplicateAttachmentsByPhashLsh(
    params: FindNearDuplicatePhashLshParams,
  ): Promise<PhashLshNearDuplicateMatch[]> {
    const normalizedQueryPhash = normalizePhashHex64(params.phashHex);
    if (!normalizedQueryPhash) {
      return [];
    }
    const queryBands = computePhashLshBands(normalizedQueryPhash);
    if (queryBands.length === 0) {
      return [];
    }

    const maxHamming =
      params.maxHammingDistance !== undefined &&
      Number.isFinite(params.maxHammingDistance)
        ? Math.max(0, Math.min(64, Math.floor(params.maxHammingDistance)))
        : DEFAULT_PHASH_LSH_MAX_HAMMING;
    const limit =
      params.limit !== undefined && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(100, Math.floor(params.limit)))
        : DEFAULT_PHASH_LSH_SEARCH_LIMIT;
    const candidateLimit = Math.max(200, limit * 10);

    const excludeSessionId = params.excludeSessionId?.trim() || null;
    const excludeAttachmentId = params.excludeAttachmentId?.trim() || null;

    const sqlParams: unknown[] = [queryBands, SHREDDED_ATTACHMENT_SENTINEL];
    const whereClauses: string[] = [
      'a.phash_lsh_bands && $1::text[]',
      'a.minio_object_key <> $2',
    ];
    if (excludeSessionId) {
      sqlParams.push(excludeSessionId);
      whereClauses.push(`a.session_id <> $${sqlParams.length}`);
    }
    if (excludeAttachmentId) {
      sqlParams.push(excludeAttachmentId);
      whereClauses.push(`a.id <> $${sqlParams.length}`);
    }
    sqlParams.push(candidateLimit);
    const limitParamIdx = sqlParams.length;

    const db = await this.getDb();
    const res = await db.query<PhashLshCandidateDbRow>(
      `SELECT
         a.id AS attachment_id,
         a.session_id,
         s.session_code,
         COALESCE(s.source_platform, 'WEB_STOREFRONT') AS source_platform,
         COALESCE(a.order_code, s.attributed_order_code) AS order_code,
         s.external_order_sn,
         a.attachment_type,
         a.phash_hex,
         a.phash_lsh_bands,
         a.forensics_verdict,
         a.created_at
       FROM chat_receipt_attachments a
       INNER JOIN chat_sessions s ON s.id = a.session_id
       WHERE ${whereClauses.join('\n         AND ')}
       ORDER BY a.created_at DESC
       LIMIT $${limitParamIdx}`,
      sqlParams,
    );

    const queryBandSet = new Set<string>(queryBands);
    const matches: PhashLshNearDuplicateMatch[] = [];

    for (const row of res.rows) {
      const dist = computePhashHammingDistance(normalizedQueryPhash, row.phash_hex);
      if (dist > maxHamming) {
        continue;
      }
      const rowBands = parsePgTextArray(row.phash_lsh_bands);
      const effectiveRowBands =
        rowBands.length > 0 ? rowBands : computePhashLshBands(row.phash_hex);
      const matchedLshBands = effectiveRowBands.filter((b) => queryBandSet.has(b));

      matches.push({
        attachmentId: String(row.attachment_id),
        sessionId: String(row.session_id),
        sessionCode: row.session_code ? String(row.session_code) : null,
        sourcePlatform: normalizeOmnichannelPlatform(
          row.source_platform,
          OmnichannelPlatform.WEB_STOREFRONT,
        ),
        orderCode: row.order_code ? String(row.order_code) : null,
        externalOrderSn: row.external_order_sn ? String(row.external_order_sn) : null,
        attachmentType: String(row.attachment_type),
        phashHex: String(row.phash_hex).trim().toLowerCase(),
        hammingDistance: dist,
        matchedLshBands,
        forensicsVerdict: String(row.forensics_verdict || 'CLEAN'),
        createdAt: toIsoString(row.created_at),
      });
    }

    matches.sort((a, b) => {
      if (a.hammingDistance !== b.hammingDistance) {
        return a.hammingDistance - b.hammingDistance;
      }
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });

    this.logger?.debug?.(
      {
        candidateCount: res.rows.length,
        matchedCount: matches.length,
        maxHamming,
      },
      'Completed 8-Band LSH GIN near-duplicate pHash lookup',
    );

    return matches.slice(0, limit);
  }
}
