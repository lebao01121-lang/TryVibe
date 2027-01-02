import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
  CHAT_INTEGRITY_GENESIS_HASH,
  hashBlindIndexToken,
  maskPii,
  redactRestrictedFields,
  type ChatCryptoEngine,
} from '@atelier/ai-harness';
import {
  ChatMessageVisibility,
  DisputeDossierAttachmentEvidenceSchema,
  DisputeDossierTranscriptEntrySchema,
  ErrorCode,
  FraudClusterRiskLevel,
  FraudLinkSignalType,
  FraudLinkedSessionNodeSchema,
  FraudRingClusterAlertSchema,
  OmnichannelPlatform,
  Role,
  SignedDisputeDossierSchema,
  computePhashHammingDistance,
  computePhashLshBands,
  normalizeOmnichannelPlatform,
  normalizePhashHex64,
  type DisputeDossierAttachmentEvidence,
  type DisputeDossierTranscriptEntry,
  type FraudLinkedSessionNode,
  type FraudRingClusterAlert,
  type SignedDisputeDossier,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import {
  ChatSessionError,
  type ChatSessionService,
} from './chat-session-service.js';
import {
  parseJsonObject,
  parsePgTextArray,
  toIsoString,
} from './shared/bff-order-stock-hydrator.js';
import {
  OmnichannelIdentityService,
  canonicalizeOmnichannelBankAccountTokens,
  canonicalizeOmnichannelEmail,
  canonicalizeOmnichannelPhone,
} from './omnichannel-identity.service.js';
import type { CopilotRagService, RagVectorDbClient } from './rag-service.js';

const SHREDDED_ATTACHMENT_SENTINEL = '__SHREDDED__';
const FRAUD_PHASH_MAX_HAMMING_DISTANCE = 6;
const FRAUD_PHASH_CANDIDATE_LIMIT = 200;
const FRAUD_IDENTITY_CANDIDATE_LIMIT = 80;
const FRAUD_CLUSTER_WARM_CACHE_MAX_ENTRIES = 256;
const FRAUD_CLUSTER_WARM_CACHE_TTL_MS = 15_000;
const CHAT_DECRYPT_INTEGRITY_PLACEHOLDER_VI =
  '[Không thể xác thực toàn vẹn nội dung tin nhắn]';

// Strict Vietnamese mobile & landline phone matcher (0[35789]xxxxxxxx, +84[35789]xxxxxxxx, 02xxxxxxxxx)
const STRICT_VN_PHONE_EXTRACT_RE =
  /(?<![\p{L}\p{N}])((?:\+?84|0)[\s.-]?(?:[35789]\d(?:[\s.-]?\d){7}|2\d(?:[\s.-]?\d){8}))(?![\p{L}\p{N}])/gu;

// Strict email matcher
const STRICT_EMAIL_EXTRACT_RE =
  /(?<![\p{L}\p{N}._%+-])([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![\p{L}\p{N}])/gu;

// Explicit bank / refund account context keyword followed by 6..24 digits (with optional space/dot/hyphen separators)
const BANK_CONTEXT_ACCOUNT_RE =
  /(?:stk|số\s*tài\s*khoản|so\s*tai\s*khoan|tài\s*khoản|tai\s*khoan|account(?:\s*no|\s*number)?|acct|bank|ngân\s*hàng|ngan\s*hang|techcombank|tcb|vietcombank|vcb|mbbank|mb\s*bank|acb|bidv|vietinbank|ctg|tpbank|tpb|vpbank|vpb|sacombank|stb|agribank|vib|shinhan|hdbank|hd\s*bank|ocb|msb|seabank|lpbank)[^\p{N}\n]{0,32}(\d(?:[\s.-]?\d){5,23})(?![\p{N}])/giu;

// Standalone long account digit sequence (10..20 contiguous digits, excluding phones)
const STANDALONE_LONG_ACCOUNT_DIGITS_RE = /(?<![\p{L}\p{N}])(\d{10,20})(?![\p{L}\p{N}])/gu;

// Layer-5 restricted cost terms defense-in-depth scrubbing inside public legal dossiers
const LAYER5_COST_LEAK_GUARD_RE =
  /\b(?:wac|cogs|cost_price|unit_cost|import_cost|giá\s*vốn|gia\s*von|lợi\s*nhuận\s*gộp|biên\s*lãi\s*ròng)\s*[:=]\s*[^\s,;]+/giu;

const STRUCTURED_BANK_ACCOUNT_KEYS: ReadonlySet<string> = new Set([
  'bankaccount',
  'bankaccountnumber',
  'accountnumber',
  'accountno',
  'refundbankaccount',
  'recipientaccount',
  'beneficiaryaccount',
  'senderaccount',
  'stk',
]);

const STRUCTURED_PHONE_KEYS: ReadonlySet<string> = new Set([
  'phone',
  'phonenumber',
  'customerphone',
  'recipientphone',
  'senderphone',
  'mobile',
]);

const STRUCTURED_EMAIL_KEYS: ReadonlySet<string> = new Set([
  'email',
  'customeremail',
  'recipientemail',
]);

export interface HighSpecificityIdentityMaterials {
  phones: string[];
  emails: string[];
  bankAccounts: string[];
}

export interface GenerateSignedDisputeDossierInput {
  sessionId: string;
  generatedByUserId: string;
  orderStatus?: string | null;
  shipmentStatus?: string | null;
  trackingCode?: string | null;
}

export interface VerifySignedDisputeDossierResult {
  valid: boolean;
  dossierCode: string;
  payloadSha256Matches: boolean;
  hmacSignatureMatches: boolean;
  transcriptChainValid: boolean;
  tamperedReason: string | null;
  verifiedAt: string;
}

interface TargetSessionDbRow {
  id: string;
  session_code: string;
  channel: string;
  source_platform: string | null;
  user_id: string | null;
  guest_session_id: string | null;
  external_thread_id: string | null;
  attributed_order_code: string | null;
  external_order_sn: string | null;
  session_key_salt: string | null;
  encryption_version: number | string | null;
  crypto_shredded_at: string | Date | null;
  dek_shredded_at: string | Date | null;
  fraud_cluster_risk: string | null;
  session_blind_hashes: string[] | string | null;
  verified_order_context_jsonb: unknown;
  erp_receipt_cross_check_jsonb: unknown;
  created_at: string | Date;
}

interface SessionAttachmentDbRow {
  id: string;
  session_id: string;
  attachment_type: string;
  order_code: string | null;
  minio_object_key: string;
  phash_hex: string;
  phash_lsh_bands: string[] | string | null;
  forensics_verdict: string;
  exif_suspicious: boolean;
  amount_discrepancy_vnd: number | string | null;
  reconciliation_diff_vnd?: number | string | null;
  ocr_extracted_jsonb: unknown;
  receipt_extraction_jsonb: unknown;
  created_at: string | Date;
}

interface SessionMessageDbRow {
  id: string;
  session_id: string;
  seq_no: number | string;
  sender_type: string;
  visibility: string | null;
  content_redacted: string;
  content_enc: string | null;
  encryption_version: number | string | null;
  prev_integrity_hash: string | null;
  integrity_hash: string | null;
  created_at: string | Date;
}

interface PhashCandidateJoinDbRow {
  attachment_id: string;
  session_id: string;
  phash_hex: string;
  phash_lsh_bands: string[] | string | null;
  session_code: string | null;
  source_platform: string | null;
  order_code: string | null;
  external_order_sn: string | null;
  session_created_at: string | Date;
}

interface IdentityRow {
  id: string;
  source_platform: string;
  external_sender_hash: string;
  identity_blind_hashes: string[] | string | null;
  linked_user_id: string | null;
}

interface CandidateSessionDbRow {
  id: string;
  session_code: string | null;
  source_platform: string | null;
  user_id: string | null;
  guest_session_id: string | null;
  external_thread_id: string | null;
  attributed_order_code: string | null;
  external_order_sn: string | null;
  session_blind_hashes: string[] | string | null;
  created_at: string | Date;
}

interface StoredDisputeDossierDbRow {
  id: string;
  dossier_code: string;
  session_id: string;
  chain_valid: boolean;
  chain_head_hash: string | null;
  payload_sha256: string;
  hmac_signature_hex: string;
}

function pushUnique(target: string[], seen: Set<string>, value: string | null | undefined): void {
  if (!value) return;
  const clean = value.trim();
  if (!clean || seen.has(clean)) return;
  seen.add(clean);
  target.push(clean);
}

/**
 * Deterministic recursive key-sorting JSON serializer for cryptographic sealing (`CHK-16`).
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const sortedKeys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    const entries = sortedKeys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJsonStringify(rec[k])}`,
    );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

function constantTimeHex64Equals(actualHex: string, expectedHex: string): boolean {
  if (
    typeof actualHex !== 'string' ||
    typeof expectedHex !== 'string' ||
    !/^[0-9a-fA-F]{64}$/.test(actualHex.trim()) ||
    !/^[0-9a-fA-F]{64}$/.test(expectedHex.trim())
  ) {
    return false;
  }
  const bufA = Buffer.from(actualHex.trim().toLowerCase(), 'hex');
  const bufB = Buffer.from(expectedHex.trim().toLowerCase(), 'hex');
  if (bufA.length !== 32 || bufB.length !== 32) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Extracts ONLY high-specificity identity & refund-bank identifiers in RAM:
 * - Vietnamese / E.164 phone numbers
 * - Email addresses
 * - Bank account / STK numbers (explicitly labeled 6..24 digits OR standalone 10..20 digit account numbers)
 *
 * Strictly ignores generic Vietnamese words ("áo", "blazer", "kem", "size", "M", "không"),
 * fashion product prices (e.g. 590000, 1190000), and 4-digit suffixes (`tel4`) to guarantee
 * 0% false-positive fraud links between unrelated shoppers.
 */
export function extractHighSpecificityIdentityMaterials(inputs: {
  texts?: readonly (string | null | undefined)[];
  structuredJsonPayloads?: readonly unknown[];
}): HighSpecificityIdentityMaterials {
  const phones: string[] = [];
  const phoneSeen = new Set<string>();
  const phoneDigitVariants = new Set<string>();

  const emails: string[] = [];
  const emailSeen = new Set<string>();

  const bankAccounts: string[] = [];
  const bankSeen = new Set<string>();

  const recordPhone = (rawPhone: string) => {
    const e164 = canonicalizeOmnichannelPhone(rawPhone);
    if (!e164) return;
    pushUnique(phones, phoneSeen, e164);
    const digitsOnly = e164.replace(/\D/g, '');
    phoneDigitVariants.add(digitsOnly);
    if (digitsOnly.startsWith('84')) {
      phoneDigitVariants.add(`0${digitsOnly.slice(2)}`);
    }
  };

  const recordEmail = (rawEmail: string) => {
    const email = canonicalizeOmnichannelEmail(rawEmail);
    if (email) {
      pushUnique(emails, emailSeen, email);
    }
  };

  const recordBankDigits = (rawBank: string, allowPhoneShapedBank: boolean) => {
    const digits = rawBank.replace(/\D/g, '');
    if (digits.length < 6 || digits.length > 24) {
      return;
    }
    if (!allowPhoneShapedBank && phoneDigitVariants.has(digits)) {
      return;
    }
    if (
      !allowPhoneShapedBank &&
      canonicalizeOmnichannelPhone(digits) !== null &&
      (digits.startsWith('0') || digits.startsWith('84'))
    ) {
      recordPhone(digits);
      return;
    }
    pushUnique(bankAccounts, bankSeen, digits);
  };

  const inspectStructuredObject = (node: unknown, depth = 0): void => {
    if (!node || depth > 4 || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) {
        inspectStructuredObject(item, depth + 1);
      }
      return;
    }
    for (const [rawKey, rawVal] of Object.entries(node as Record<string, unknown>)) {
      const normKey = rawKey.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      if (typeof rawVal === 'string' && rawVal.trim()) {
        if (STRUCTURED_BANK_ACCOUNT_KEYS.has(normKey)) {
          recordBankDigits(rawVal, true);
        } else if (STRUCTURED_PHONE_KEYS.has(normKey)) {
          recordPhone(rawVal);
        } else if (STRUCTURED_EMAIL_KEYS.has(normKey)) {
          recordEmail(rawVal);
        } else if (
          normKey === 'rawtext' ||
          normKey === 'ocrtext' ||
          normKey === 'summaryvi' ||
          normKey === 'note'
        ) {
          scanFreeText(rawVal);
        }
      } else if (rawVal && typeof rawVal === 'object') {
        inspectStructuredObject(rawVal, depth + 1);
      }
    }
  };

  const scanFreeText = (rawText: string) => {
    const normalized = rawText.normalize('NFC');
    if (!normalized.trim()) return;

    for (const match of normalized.matchAll(STRICT_VN_PHONE_EXTRACT_RE)) {
      if (match[1]) {
        recordPhone(match[1]);
      }
    }

    for (const match of normalized.matchAll(STRICT_EMAIL_EXTRACT_RE)) {
      if (match[1]) {
        recordEmail(match[1]);
      }
    }

    for (const match of normalized.matchAll(BANK_CONTEXT_ACCOUNT_RE)) {
      if (match[1]) {
        recordBankDigits(match[1], true);
      }
    }

    for (const match of normalized.matchAll(STANDALONE_LONG_ACCOUNT_DIGITS_RE)) {
      if (match[1]) {
        recordBankDigits(match[1], false);
      }
    }
  };

  for (const txt of inputs.texts ?? []) {
    if (typeof txt === 'string' && txt.trim()) {
      scanFreeText(txt);
    }
  }

  for (const payload of inputs.structuredJsonPayloads ?? []) {
    const obj = parseJsonObject(payload);
    if (obj) {
      inspectStructuredObject(obj, 0);
    }
  }

  return {
    phones,
    emails,
    bankAccounts,
  };
}

/**
 * Builds deduplicated Zero-PII `HMAC-SHA256` blind index hashes (both 64-char omnichannel
 * identity hashes and 32-char high-specificity session blind hashes) from extracted
 * phones, emails, and refund bank accounts (`0%` generic dictionary words).
 */
export function buildHighSpecificityBlindLookupHashes(params: {
  materials: HighSpecificityIdentityMaterials;
  identityService: OmnichannelIdentityService;
  cryptoEngine: ChatCryptoEngine;
  extraOmnichannelIdentityHashes?: readonly string[];
}): {
  omnichannel64Hashes: string[];
  sessionLookupHashes: string[];
  canonicalEntityHashGroups: string[][];
} {
  const { materials, identityService, cryptoEngine } = params;
  const omnichannel64Hashes: string[] = [];
  const omniSeen = new Set<string>();
  const sessionLookupHashes: string[] = [];
  const sessionSeen = new Set<string>();
  const canonicalEntityHashGroups: string[][] = [];

  for (const e164 of materials.phones) {
    const localZero = e164.startsWith('+84') ? `0${e164.slice(3)}` : e164;
    const h64 = identityService.hashCanonicalIdentifierToken(`phone:${e164}`);
    const h32E164 = hashBlindIndexToken(e164, cryptoEngine.blindIndexSecret);
    const h32Local = hashBlindIndexToken(localZero, cryptoEngine.blindIndexSecret);
    pushUnique(omnichannel64Hashes, omniSeen, h64);
    pushUnique(sessionLookupHashes, sessionSeen, h64);
    pushUnique(sessionLookupHashes, sessionSeen, h32E164);
    pushUnique(sessionLookupHashes, sessionSeen, h32Local);
    canonicalEntityHashGroups.push(Array.from(new Set([h64, h32E164, h32Local])));
  }

  for (const email of materials.emails) {
    const h64 = identityService.hashCanonicalIdentifierToken(`email:${email}`);
    const h32 = hashBlindIndexToken(email, cryptoEngine.blindIndexSecret);
    pushUnique(omnichannel64Hashes, omniSeen, h64);
    pushUnique(sessionLookupHashes, sessionSeen, h64);
    pushUnique(sessionLookupHashes, sessionSeen, h32);
    canonicalEntityHashGroups.push(Array.from(new Set([h64, h32])));
  }

  for (const bankDigits of materials.bankAccounts) {
    const group: string[] = [];
    for (const bankTok of canonicalizeOmnichannelBankAccountTokens(bankDigits)) {
      const h64 = identityService.hashCanonicalIdentifierToken(bankTok);
      pushUnique(omnichannel64Hashes, omniSeen, h64);
      pushUnique(sessionLookupHashes, sessionSeen, h64);
      group.push(h64);
    }
    const h32Digits = hashBlindIndexToken(bankDigits, cryptoEngine.blindIndexSecret);
    pushUnique(sessionLookupHashes, sessionSeen, h32Digits);
    group.push(h32Digits);
    canonicalEntityHashGroups.push(Array.from(new Set(group)));
  }

  const coveredHashes = new Set<string>(sessionLookupHashes);
  for (const rawExtra of params.extraOmnichannelIdentityHashes ?? []) {
    const clean = rawExtra.trim().toLowerCase();
    if (!/^[0-9a-f]{16,128}$/.test(clean)) continue;
    pushUnique(omnichannel64Hashes, omniSeen, clean);
    pushUnique(sessionLookupHashes, sessionSeen, clean);
    if (!coveredHashes.has(clean)) {
      coveredHashes.add(clean);
      canonicalEntityHashGroups.push([clean]);
    }
  }

  return {
    omnichannel64Hashes,
    sessionLookupHashes,
    canonicalEntityHashGroups,
  };
}

function buildCanonicalDossierSignableObject(d: {
  dossierId: string;
  dossierCode: string;
  sessionId: string;
  sessionCode: string;
  sourcePlatform: OmnichannelPlatform;
  orderCode?: string | null;
  externalOrderSn?: string | null;
  orderStatus?: string | null;
  shipmentStatus?: string | null;
  trackingCode?: string | null;
  transcriptEntries: readonly DisputeDossierTranscriptEntry[];
  attachmentEvidences: readonly DisputeDossierAttachmentEvidence[];
  chainValid: boolean;
  chainHeadHash?: string | null;
  generatedByUserId: string;
  generatedAt: string;
}): Record<string, unknown> {
  return {
    dossierId: d.dossierId,
    dossierCode: d.dossierCode,
    sessionId: d.sessionId,
    sessionCode: d.sessionCode,
    sourcePlatform: d.sourcePlatform,
    orderCode: d.orderCode ?? null,
    externalOrderSn: d.externalOrderSn ?? null,
    orderStatus: d.orderStatus ?? null,
    shipmentStatus: d.shipmentStatus ?? null,
    trackingCode: d.trackingCode ?? null,
    transcriptEntries: d.transcriptEntries.map((t) => ({
      seqNo: t.seqNo,
      senderType: t.senderType,
      contentRedacted: t.contentRedacted,
      integrityHash: t.integrityHash ?? null,
      prevIntegrityHash: t.prevIntegrityHash ?? null,
      createdAt: t.createdAt,
    })),
    attachmentEvidences: d.attachmentEvidences.map((a) => ({
      attachmentId: a.attachmentId,
      attachmentType: a.attachmentType,
      phashHex: a.phashHex,
      forensicsVerdict: a.forensicsVerdict,
      exifSuspicious: Boolean(a.exifSuspicious),
      amountDiscrepancyVnd: a.amountDiscrepancyVnd ?? null,
      cielabChromaDeltaE: a.cielabChromaDeltaE ?? null,
      localizedElaRatio: a.localizedElaRatio ?? null,
      createdAt: a.createdAt,
    })),
    chainValid: Boolean(d.chainValid),
    chainHeadHash: d.chainHeadHash ?? null,
    generatedByUserId: d.generatedByUserId,
    generatedAt: d.generatedAt,
  };
}

export function buildExpectedQrVerificationPayload(params: {
  dossierCode: string;
  sessionCode: string;
  payloadSha256: string;
  hmacSignatureHex: string;
}): string {
  return `tryvibe://dispute-dossier/v1?code=${params.dossierCode}&session=${params.sessionCode}&sha256=${params.payloadSha256.slice(0, 24)}&hmac=${params.hmacSignatureHex.slice(0, 24)}`;
}

function generateDossierCode(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `DOS-${y}${m}${d}-${suffix}`;
}

function isSameBuyerAccountOnSamePlatform(
  target: {
    sourcePlatform: OmnichannelPlatform;
    userId: string | null;
    guestSessionId: string | null;
    externalThreadId: string | null;
  },
  candidate: {
    sourcePlatform: OmnichannelPlatform;
    userId: string | null;
    guestSessionId: string | null;
    externalThreadId: string | null;
  },
): boolean {
  if (target.sourcePlatform !== candidate.sourcePlatform) {
    return false;
  }
  if (target.userId && candidate.userId && target.userId === candidate.userId) {
    return true;
  }
  if (
    target.externalThreadId &&
    candidate.externalThreadId &&
    target.externalThreadId === candidate.externalThreadId
  ) {
    return true;
  }
  if (
    !target.userId &&
    !candidate.userId &&
    target.guestSessionId &&
    candidate.guestSessionId &&
    target.guestSessionId === candidate.guestSessionId
  ) {
    return true;
  }
  return false;
}

function sanitizePublicTranscriptTextForLegalDossier(rawText: string): string {
  const piiMasked = maskPii(rawText);
  return piiMasked.replace(LAYER5_COST_LEAK_GUARD_RE, '[REDACTED_INTERNAL_COST]');
}

function extractDamageForensicsMetricsFromOcrJson(rawOcrJson: unknown): {
  cielabChromaDeltaE: number | null;
  localizedElaRatio: number | null;
} {
  const ocrObj = parseJsonObject(rawOcrJson);
  if (!ocrObj) {
    return { cielabChromaDeltaE: null, localizedElaRatio: null };
  }
  const nestedRaw =
    ocrObj.damageProofForensics && typeof ocrObj.damageProofForensics === 'object'
      ? (ocrObj.damageProofForensics as Record<string, unknown>)
      : ocrObj;
  const redacted = redactRestrictedFields({ ...nestedRaw }, [Role.CUSTOMER]);
  const deltaE =
    typeof redacted.cielabChromaDeltaE === 'number' &&
    Number.isFinite(redacted.cielabChromaDeltaE) &&
    redacted.cielabChromaDeltaE >= 0
      ? Number(redacted.cielabChromaDeltaE)
      : null;
  const elaRatio =
    typeof redacted.localizedElaRatio === 'number' &&
    Number.isFinite(redacted.localizedElaRatio) &&
    redacted.localizedElaRatio >= 0
      ? Number(redacted.localizedElaRatio)
      : null;
  return {
    cielabChromaDeltaE: deltaE,
    localizedElaRatio: elaRatio,
  };
}

/**
 * Stage U4 (`CHK-15` & `CHK-16`):
 * - Cross-Platform Zero-PII Fraud Ring Graph (`< 5 ms` 8-Band LSH GIN + Blind Index)
 * - Cryptographically Sealed `HMAC-SHA256` Legal Dispute Evidence Dossier Generator & Verifier
 *
 * Strictly bound to `rag_vector_db` (`transactionalDbConnections === 0`).
 */
export class FraudRingAndDossierService {
  private readonly cryptoEngine: ChatCryptoEngine;
  private readonly dossierSigningKey: Buffer;
  private fraudGraphEpoch = 1;
  private readonly warmClusterCache = new Map<
    string,
    { epoch: number; expiresAtMs: number; alert: FraudRingClusterAlert }
  >();

  constructor(
    private readonly ragService: CopilotRagService,
    private readonly chatSessionService: ChatSessionService,
    private readonly identityService: OmnichannelIdentityService,
    private readonly logger?: Logger,
  ) {
    this.cryptoEngine = chatSessionService.getChatCryptoEngine();
    this.dossierSigningKey = createHmac('sha256', this.cryptoEngine.integritySecret)
      .update('tryvibe:dispute-dossier:hmac-key:v1', 'utf8')
      .digest();
    this.identityService.setGraphMutationListener(() => {
      this.invalidateGraphCache();
    });
  }

  /**
   * Bumps the global fraud-graph epoch and clears cached cluster evaluations whenever
   * any session attachment, cross-channel identity, or PII/bank blind hash mutates.
   */
  public invalidateGraphCache(): void {
    this.fraudGraphEpoch += 1;
    this.warmClusterCache.clear();
  }

  private async getDb(): Promise<RagVectorDbClient> {
    return this.ragService.getRagDbClient();
  }

  private deriveSessionDekIfActive(sessionRow: TargetSessionDbRow): {
    cryptoShredded: boolean;
    dek: Buffer | null;
  } {
    const cryptoShredded = Boolean(
      sessionRow.crypto_shredded_at || sessionRow.dek_shredded_at,
    );
    if (cryptoShredded) {
      return { cryptoShredded: true, dek: null };
    }
    const salt = sessionRow.session_key_salt?.trim() || '';
    if (!salt) {
      return { cryptoShredded: false, dek: null };
    }
    try {
      return {
        cryptoShredded: false,
        dek: this.cryptoEngine.deriveSessionDek(salt),
      };
    } catch {
      return { cryptoShredded: false, dek: null };
    }
  }

  private decryptPublicMessagePlaintextInRam(
    msgRow: SessionMessageDbRow,
    cryptoCtx: { cryptoShredded: boolean; dek: Buffer | null },
  ): string {
    if (cryptoCtx.cryptoShredded) {
      return CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI;
    }
    if (typeof msgRow.content_enc === 'string' && msgRow.content_enc.length > 0) {
      if (!cryptoCtx.dek) {
        return CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI;
      }
      const decrypted = this.cryptoEngine.decryptPayload({
        ciphertext: msgRow.content_enc,
        dek: cryptoCtx.dek,
        aadContext: {
          sessionId: String(msgRow.session_id),
          targetType: 'chat_message',
          recordId: String(msgRow.id),
          senderRole: String(msgRow.sender_type),
          visibility: ChatMessageVisibility.PUBLIC,
        },
        cryptoShredded: false,
      });
      if (decrypted.ok) {
        return decrypted.plaintext;
      }
      return decrypted.error === 'CRYPTO_SHREDDED'
        ? CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI
        : CHAT_DECRYPT_INTEGRITY_PLACEHOLDER_VI;
    }
    return String(msgRow.content_redacted ?? '');
  }

  private async resolveOwnIdentityBlindHashes(
    db: RagVectorDbClient,
    sessionRow: TargetSessionDbRow,
    sourcePlatform: OmnichannelPlatform,
  ): Promise<{
    ownIdentityIds: Set<string>;
    ownSenderHashes: Set<string>;
    inheritedIdentityBlindHashes: string[];
  }> {
    const ownIdentityIds = new Set<string>();
    const ownSenderHashes = new Set<string>();
    const inheritedSet = new Set<string>();

    const cleanThreadId = sessionRow.external_thread_id?.trim() || '';
    const senderHashCandidates: string[] = [];
    if (cleanThreadId) {
      const derivedHash = this.identityService.hashExternalSenderId(
        sourcePlatform,
        cleanThreadId,
      );
      senderHashCandidates.push(derivedHash);
      ownSenderHashes.add(`${sourcePlatform}:${derivedHash}`);
      if (/^[0-9a-fA-F]{16,64}$/.test(cleanThreadId)) {
        const lowerRaw = cleanThreadId.toLowerCase();
        senderHashCandidates.push(lowerRaw);
        ownSenderHashes.add(`${sourcePlatform}:${lowerRaw}`);
      }
    }

    const cleanUserId = sessionRow.user_id?.trim() || null;
    const cleanOrderSn = sessionRow.external_order_sn?.trim() || null;
    const seedOrderHashes = cleanOrderSn
      ? this.identityService.buildIdentityBlindHashesFromRaw({
          externalOrderSn: cleanOrderSn,
        })
      : [];

    if (
      senderHashCandidates.length === 0 &&
      !cleanUserId &&
      seedOrderHashes.length === 0
    ) {
      return {
        ownIdentityIds,
        ownSenderHashes,
        inheritedIdentityBlindHashes: [],
      };
    }

    const whereParts: string[] = [];
    const params: unknown[] = [];

    if (senderHashCandidates.length > 0) {
      params.push(sourcePlatform, senderHashCandidates);
      whereParts.push(
        `(source_platform = $${params.length - 1} AND external_sender_hash = ANY($${params.length}::text[]))`,
      );
    }
    if (cleanUserId) {
      params.push(cleanUserId);
      whereParts.push(`linked_user_id = $${params.length}`);
    }
    if (seedOrderHashes.length > 0) {
      params.push(seedOrderHashes);
      whereParts.push(`identity_blind_hashes && $${params.length}::text[]`);
    }

    const res = await db.query<IdentityRow>(
      `SELECT id, source_platform, external_sender_hash, identity_blind_hashes, linked_user_id
       FROM channel_customer_identities
       WHERE ${whereParts.join(' OR ')}
       LIMIT 20`,
      params,
    );

    const userSelfHash = cleanUserId
      ? this.identityService.hashCanonicalIdentifierToken(`user:${cleanUserId}`)
      : null;

    for (const row of res.rows) {
      const rowPlat = normalizeOmnichannelPlatform(row.source_platform);
      const isOwnSender =
        rowPlat === sourcePlatform &&
        senderHashCandidates.includes(String(row.external_sender_hash).toLowerCase());
      const isOwnUser =
        Boolean(cleanUserId) &&
        rowPlat === sourcePlatform &&
        row.linked_user_id === cleanUserId;
      if (isOwnSender || isOwnUser) {
        ownIdentityIds.add(String(row.id));
        ownSenderHashes.add(
          `${rowPlat}:${String(row.external_sender_hash).toLowerCase()}`,
        );
      }
      for (const h of parsePgTextArray(row.identity_blind_hashes)) {
        const cleanH = h.trim().toLowerCase();
        if (cleanH && cleanH !== userSelfHash) {
          inheritedSet.add(cleanH);
        }
      }
    }

    return {
      ownIdentityIds,
      ownSenderHashes,
      inheritedIdentityBlindHashes: Array.from(inheritedSet),
    };
  }

  /**
   * `CHK-15`: Evaluates the Cross-Platform Zero-PII Fraud Ring Graph for `sessionId`
   * combining:
   * - Signal 1 (`PHASH_IMAGE_REUSE`): single batched 8-Band LSH GIN query (`idx_chat_receipt_phash_lsh_gin`) + exact Hamming `<= 6`.
   * - Signal 2 (`SHARED_BLIND_IDENTITY_HASH`): Zero-PII `HMAC-SHA256` phone / email / refund-bank (STK) blind index overlap across distinct buyer accounts or platforms.
   *
   * Uses flat parameterized GIN queries (`&& $n::text[]`) plus epoch-invalidated warm caching so
   * warm queries complete in `< 1 ms` (`<< 5 ms` target) while immediately reflecting any cross-platform mutation.
   * HITL-only advisory (`hitlAdvisoryOnly: true`) — never auto-bans customers.
   */
  public async evaluateSessionFraudRingCluster(
    sessionId: string,
  ): Promise<FraudRingClusterAlert> {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      throw new ChatSessionError(
        400,
        ErrorCode.VALIDATION_ERROR,
        'sessionId không hợp lệ khi phân tích cụm gian lận.',
      );
    }

    const t0 = performance.now();
    const snapshotEpoch = this.fraudGraphEpoch;
    const cached = this.warmClusterCache.get(cleanSessionId);
    if (
      cached &&
      cached.epoch === snapshotEpoch &&
      Date.now() <= cached.expiresAtMs
    ) {
      const warmLatencyMs = Number((performance.now() - t0).toFixed(3));
      return FraudRingClusterAlertSchema.parse({
        ...cached.alert,
        queryLatencyMs: warmLatencyMs,
        detectedAt: new Date().toISOString(),
      });
    }

    const db = await this.getDb();

    const [sessRes, attRes] = await Promise.all([
      db.query<TargetSessionDbRow>(
        `SELECT id, session_code, channel, source_platform, user_id, guest_session_id,
                external_thread_id, attributed_order_code, external_order_sn,
                session_key_salt, encryption_version, crypto_shredded_at,
                dek_shredded_at, fraud_cluster_risk, session_blind_hashes,
                verified_order_context_jsonb, erp_receipt_cross_check_jsonb, created_at
         FROM chat_sessions
         WHERE id = $1`,
        [cleanSessionId],
      ),
      db.query<SessionAttachmentDbRow>(
        `SELECT id, session_id, attachment_type, order_code, minio_object_key,
                phash_hex, phash_lsh_bands, forensics_verdict, exif_suspicious,
                amount_discrepancy_vnd, ocr_extracted_jsonb, receipt_extraction_jsonb,
                created_at
         FROM chat_receipt_attachments
         WHERE session_id = $1
           AND minio_object_key <> $2
         ORDER BY created_at ASC`,
        [cleanSessionId, SHREDDED_ATTACHMENT_SENTINEL],
      ),
    ]);

    const targetSession = sessRes.rows[0];
    if (!targetSession) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${cleanSessionId}".`,
      );
    }

    const targetPlatform = normalizeOmnichannelPlatform(
      targetSession.source_platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const targetBuyerMeta = {
      sourcePlatform: targetPlatform,
      userId: targetSession.user_id?.trim() || null,
      guestSessionId: targetSession.guest_session_id?.trim() || null,
      externalThreadId: targetSession.external_thread_id?.trim() || null,
    };

    const validSourceAttachments: Array<{
      id: string;
      phashHex: string;
      bands: string[];
      bandSet: Set<string>;
    }> = [];
    const unionLshBandSet = new Set<string>();
    const structuredAttachmentPayloads: unknown[] = [];

    for (const att of attRes.rows) {
      if (att.ocr_extracted_jsonb) {
        structuredAttachmentPayloads.push(att.ocr_extracted_jsonb);
      }
      if (att.receipt_extraction_jsonb) {
        structuredAttachmentPayloads.push(att.receipt_extraction_jsonb);
      }
      const normHex = normalizePhashHex64(att.phash_hex);
      if (!normHex) continue;
      const storedBands = parsePgTextArray(att.phash_lsh_bands);
      const bands =
        storedBands.length > 0 ? storedBands : computePhashLshBands(normHex);
      if (bands.length === 0) continue;
      for (const b of bands) {
        unionLshBandSet.add(b);
      }
      validSourceAttachments.push({
        id: String(att.id),
        phashHex: normHex,
        bands,
        bandSet: new Set(bands),
      });
    }
    const batchedSourceBands = Array.from(unionLshBandSet);

    const extractedMaterials = extractHighSpecificityIdentityMaterials({
      structuredJsonPayloads: structuredAttachmentPayloads,
    });

    const ownIdentityResolution = await this.resolveOwnIdentityBlindHashes(
      db,
      targetSession,
      targetPlatform,
    );

    const persisted64IdentityHashes = parsePgTextArray(
      targetSession.session_blind_hashes,
    )
      .map((h) => h.trim().toLowerCase())
      .filter((h) => /^[0-9a-f]{64}$/.test(h));

    const {
      omnichannel64Hashes,
      sessionLookupHashes,
      canonicalEntityHashGroups,
    } = buildHighSpecificityBlindLookupHashes({
      materials: extractedMaterials,
      identityService: this.identityService,
      cryptoEngine: this.cryptoEngine,
      extraOmnichannelIdentityHashes: [
        ...persisted64IdentityHashes,
        ...ownIdentityResolution.inheritedIdentityBlindHashes,
      ],
    });

    const [phashCandidatesRes, matchedIdentitiesRes] = await Promise.all([
      batchedSourceBands.length > 0
        ? db.query<PhashCandidateJoinDbRow>(
            `SELECT
               a.id AS attachment_id,
               a.session_id,
               a.phash_hex,
               a.phash_lsh_bands,
               s.session_code,
               COALESCE(s.source_platform, 'WEB_STOREFRONT') AS source_platform,
               COALESCE(a.order_code, s.attributed_order_code) AS order_code,
               s.external_order_sn,
               s.created_at AS session_created_at
             FROM chat_receipt_attachments a
             INNER JOIN chat_sessions s ON s.id = a.session_id
             WHERE a.session_id <> $1
               AND a.minio_object_key <> $2
               AND a.phash_lsh_bands && $3::text[]
             ORDER BY a.created_at DESC
             LIMIT $4`,
            [
              cleanSessionId,
              SHREDDED_ATTACHMENT_SENTINEL,
              batchedSourceBands,
              FRAUD_PHASH_CANDIDATE_LIMIT,
            ],
          )
        : Promise.resolve({ rows: [] as PhashCandidateJoinDbRow[] }),
      omnichannel64Hashes.length > 0
        ? db.query<IdentityRow>(
            `SELECT id, source_platform, external_sender_hash, identity_blind_hashes, linked_user_id
             FROM channel_customer_identities
             WHERE identity_blind_hashes && $1::text[]
             ORDER BY last_seen_at DESC
             LIMIT 50`,
            [omnichannel64Hashes],
          )
        : Promise.resolve({ rows: [] as IdentityRow[] }),
    ]);

    const phashCandidateRows = phashCandidatesRes.rows;
    const matchedIdentityRows = matchedIdentitiesRes.rows;

    const matchedCciBySenderKey = new Map<string, Set<string>>();
    const matchedCciByUserId = new Map<string, Set<string>>();
    const extraSenderTagsForGin: string[] = [];
    const omni64Set = new Set(omnichannel64Hashes);

    for (const cci of matchedIdentityRows) {
      const cciPlat = normalizeOmnichannelPlatform(cci.source_platform);
      const cciSenderHash = String(cci.external_sender_hash).trim().toLowerCase();
      const senderKey = `${cciPlat}:${cciSenderHash}`;
      if (
        ownIdentityResolution.ownIdentityIds.has(String(cci.id)) ||
        ownIdentityResolution.ownSenderHashes.has(senderKey)
      ) {
        continue;
      }

      const overlappingHashes = parsePgTextArray(cci.identity_blind_hashes)
        .map((h) => h.trim().toLowerCase())
        .filter((h) => omni64Set.has(h));
      if (overlappingHashes.length === 0) {
        continue;
      }

      const existingForSender = matchedCciBySenderKey.get(senderKey) ?? new Set<string>();
      for (const h of overlappingHashes) existingForSender.add(h);
      matchedCciBySenderKey.set(senderKey, existingForSender);
      extraSenderTagsForGin.push(`cci_sender:${cciSenderHash}`);

      if (cci.linked_user_id && cci.linked_user_id.trim()) {
        const uid = cci.linked_user_id.trim();
        const existingForUid = matchedCciByUserId.get(uid) ?? new Set<string>();
        for (const h of overlappingHashes) existingForUid.add(h);
        matchedCciByUserId.set(uid, existingForUid);
      }
    }

    const combinedSessionGinTokens = Array.from(
      new Set([...sessionLookupHashes, ...extraSenderTagsForGin]),
    );
    const matchedLinkedUserIds = Array.from(matchedCciByUserId.keys());

    let candidateIdentitySessions: CandidateSessionDbRow[] = [];
    if (combinedSessionGinTokens.length > 0 || matchedLinkedUserIds.length > 0) {
      const orClauses: string[] = [];
      const sqlParams: unknown[] = [cleanSessionId];
      if (combinedSessionGinTokens.length > 0) {
        sqlParams.push(combinedSessionGinTokens);
        orClauses.push(`s.session_blind_hashes && $${sqlParams.length}::text[]`);
      }
      if (matchedLinkedUserIds.length > 0) {
        sqlParams.push(matchedLinkedUserIds);
        orClauses.push(`s.user_id = ANY($${sqlParams.length}::text[])`);
      }
      const candSessRes = await db.query<CandidateSessionDbRow>(
        `SELECT s.id, s.session_code, s.source_platform, s.user_id, s.guest_session_id,
                s.external_thread_id, s.attributed_order_code, s.external_order_sn,
                s.session_blind_hashes, s.created_at
         FROM chat_sessions s
         WHERE s.id <> $1
           AND (${orClauses.join(' OR ')})
         ORDER BY s.created_at DESC
         LIMIT $${sqlParams.length + 1}`,
        [...sqlParams, FRAUD_IDENTITY_CANDIDATE_LIMIT],
      );
      candidateIdentitySessions = candSessRes.rows;
    }

    // Merge Signal 1 + Signal 2 per linked sessionId
    interface MutableLinkedAccumulator {
      sessionId: string;
      sessionCode: string | null;
      sourcePlatform: OmnichannelPlatform;
      orderCode: string | null;
      externalOrderSn: string | null;
      createdAt: string;
      hasImageReuse: boolean;
      minPhashHammingDistance: number | null;
      matchedLshBands: Set<string>;
      matchedEntityGroupIndices: Set<number>;
    }

    const linkedMap = new Map<string, MutableLinkedAccumulator>();
    const reusedAttachmentIds = new Set<string>();

    // Process Signal 1 (`PHASH_IMAGE_REUSE`)
    for (const cand of phashCandidateRows) {
      const candHex = normalizePhashHex64(cand.phash_hex);
      if (!candHex) continue;

      let bestDist = 65;
      const matchedBandsForCand = new Set<string>();
      const rawCandBands = parsePgTextArray(cand.phash_lsh_bands);
      const candBands =
        rawCandBands.length > 0 ? rawCandBands : computePhashLshBands(candHex);

      for (const src of validSourceAttachments) {
        const dist = computePhashHammingDistance(src.phashHex, candHex);
        if (dist <= FRAUD_PHASH_MAX_HAMMING_DISTANCE) {
          if (dist < bestDist) {
            bestDist = dist;
          }
          for (const b of candBands) {
            if (src.bandSet.has(b)) {
              matchedBandsForCand.add(b);
            }
          }
        }
      }

      if (bestDist > FRAUD_PHASH_MAX_HAMMING_DISTANCE) {
        continue;
      }

      reusedAttachmentIds.add(String(cand.attachment_id));
      const linkedSid = String(cand.session_id);
      const candPlat = normalizeOmnichannelPlatform(
        cand.source_platform,
        OmnichannelPlatform.WEB_STOREFRONT,
      );
      const existingNode = linkedMap.get(linkedSid);
      if (!existingNode) {
        linkedMap.set(linkedSid, {
          sessionId: linkedSid,
          sessionCode: cand.session_code ? String(cand.session_code) : null,
          sourcePlatform: candPlat,
          orderCode: cand.order_code ? String(cand.order_code) : null,
          externalOrderSn: cand.external_order_sn
            ? String(cand.external_order_sn)
            : null,
          createdAt: toIsoString(cand.session_created_at),
          hasImageReuse: true,
          minPhashHammingDistance: bestDist,
          matchedLshBands: matchedBandsForCand,
          matchedEntityGroupIndices: new Set<number>(),
        });
      } else {
        existingNode.hasImageReuse = true;
        existingNode.minPhashHammingDistance =
          existingNode.minPhashHammingDistance === null
            ? bestDist
            : Math.min(existingNode.minPhashHammingDistance, bestDist);
        for (const b of matchedBandsForCand) {
          existingNode.matchedLshBands.add(b);
        }
        if (!existingNode.orderCode && cand.order_code) {
          existingNode.orderCode = String(cand.order_code);
        }
      }
    }

    // Process Signal 2 (`SHARED_BLIND_IDENTITY_HASH`)
    const globalMatchedEntityGroups = new Set<number>();

    for (const candSess of candidateIdentitySessions) {
      const candPlat = normalizeOmnichannelPlatform(
        candSess.source_platform,
        OmnichannelPlatform.WEB_STOREFRONT,
      );
      const candBuyerMeta = {
        sourcePlatform: candPlat,
        userId: candSess.user_id?.trim() || null,
        guestSessionId: candSess.guest_session_id?.trim() || null,
        externalThreadId: candSess.external_thread_id?.trim() || null,
      };

      if (isSameBuyerAccountOnSamePlatform(targetBuyerMeta, candBuyerMeta)) {
        continue;
      }

      const candBlindSet = new Set(
        parsePgTextArray(candSess.session_blind_hashes).map((h) =>
          h.trim().toLowerCase(),
        ),
      );

      // Augment with hashes matched via `channel_customer_identities` for this candidate session
      if (candBuyerMeta.userId && matchedCciByUserId.has(candBuyerMeta.userId)) {
        for (const h of matchedCciByUserId.get(candBuyerMeta.userId)!) {
          candBlindSet.add(h);
        }
      }
      if (candBuyerMeta.externalThreadId) {
        const derivedCandSenderHash = this.identityService.hashExternalSenderId(
          candPlat,
          candBuyerMeta.externalThreadId,
        );
        const senderKeyDerived = `${candPlat}:${derivedCandSenderHash}`;
        if (matchedCciBySenderKey.has(senderKeyDerived)) {
          for (const h of matchedCciBySenderKey.get(senderKeyDerived)!) {
            candBlindSet.add(h);
          }
        }
        const rawKey = `${candPlat}:${candBuyerMeta.externalThreadId.toLowerCase()}`;
        if (matchedCciBySenderKey.has(rawKey)) {
          for (const h of matchedCciBySenderKey.get(rawKey)!) {
            candBlindSet.add(h);
          }
        }
      }

      const matchedGroupIndices = new Set<number>();
      canonicalEntityHashGroups.forEach((group, idx) => {
        if (group.some((hashTok) => candBlindSet.has(hashTok))) {
          matchedGroupIndices.add(idx);
          globalMatchedEntityGroups.add(idx);
        }
      });

      if (matchedGroupIndices.size === 0) {
        continue;
      }

      const linkedSid = String(candSess.id);
      const existingNode = linkedMap.get(linkedSid);
      if (!existingNode) {
        linkedMap.set(linkedSid, {
          sessionId: linkedSid,
          sessionCode: candSess.session_code ? String(candSess.session_code) : null,
          sourcePlatform: candPlat,
          orderCode: candSess.attributed_order_code
            ? String(candSess.attributed_order_code)
            : null,
          externalOrderSn: candSess.external_order_sn
            ? String(candSess.external_order_sn)
            : null,
          createdAt: toIsoString(candSess.created_at),
          hasImageReuse: false,
          minPhashHammingDistance: null,
          matchedLshBands: new Set<string>(),
          matchedEntityGroupIndices: matchedGroupIndices,
        });
      } else {
        for (const gIdx of matchedGroupIndices) {
          existingNode.matchedEntityGroupIndices.add(gIdx);
        }
      }
    }

    const linkedSessions: FraudLinkedSessionNode[] = Array.from(linkedMap.values())
      .map((acc) => {
        const sharedCount = acc.matchedEntityGroupIndices.size;
        const linkSignalType =
          acc.hasImageReuse && sharedCount > 0
            ? FraudLinkSignalType.BOTH_IMAGE_AND_IDENTITY
            : acc.hasImageReuse
              ? FraudLinkSignalType.PHASH_IMAGE_REUSE
              : FraudLinkSignalType.SHARED_BLIND_IDENTITY_HASH;

        return FraudLinkedSessionNodeSchema.parse({
          sessionId: acc.sessionId,
          sessionCode: acc.sessionCode,
          sourcePlatform: acc.sourcePlatform,
          orderCode: acc.orderCode,
          externalOrderSn: acc.externalOrderSn,
          linkSignalType,
          minPhashHammingDistance: acc.minPhashHammingDistance,
          matchedLshBands: Array.from(acc.matchedLshBands).sort().slice(0, 8),
          sharedBlindHashCount: sharedCount,
          createdAt: acc.createdAt,
        });
      })
      .sort((a, b) => {
        const rank = (sig: FraudLinkSignalType): number =>
          sig === FraudLinkSignalType.BOTH_IMAGE_AND_IDENTITY
            ? 0
            : sig === FraudLinkSignalType.PHASH_IMAGE_REUSE
              ? 1
              : 2;
        const rDiff = rank(a.linkSignalType) - rank(b.linkSignalType);
        if (rDiff !== 0) return rDiff;
        const distA = a.minPhashHammingDistance ?? 99;
        const distB = b.minPhashHammingDistance ?? 99;
        if (distA !== distB) return distA - distB;
        if (a.sharedBlindHashCount !== b.sharedBlindHashCount) {
          return b.sharedBlindHashCount - a.sharedBlindHashCount;
        }
        return Date.parse(b.createdAt) - Date.parse(a.createdAt);
      });

    const platformSet = new Set<OmnichannelPlatform>([targetPlatform]);
    let hasBothSignalNode = false;
    let globalMinHamming: number | null = null;

    for (const node of linkedSessions) {
      platformSet.add(node.sourcePlatform);
      if (node.linkSignalType === FraudLinkSignalType.BOTH_IMAGE_AND_IDENTITY) {
        hasBothSignalNode = true;
      }
      if (node.minPhashHammingDistance !== null && node.minPhashHammingDistance !== undefined) {
        globalMinHamming =
          globalMinHamming === null
            ? node.minPhashHammingDistance
            : Math.min(globalMinHamming, node.minPhashHammingDistance);
      }
    }

    const platformsInvolved = Array.from(platformSet);
    const distinctPlatformCount = platformsInvolved.length;
    const linkedSessionCount = linkedSessions.length;
    const reusedAttachmentCount = reusedAttachmentIds.size;
    const sharedIdentityHashCount = globalMatchedEntityGroups.size;

    const riskLevel: FraudClusterRiskLevel =
      linkedSessionCount === 0
        ? FraudClusterRiskLevel.NONE
        : reusedAttachmentCount >= 1 ||
            hasBothSignalNode ||
            (distinctPlatformCount >= 2 && linkedSessionCount >= 1)
          ? FraudClusterRiskLevel.HIGH_CLUSTER_RISK
          : FraudClusterRiskLevel.WATCH;

    const queryLatencyMs = Number((performance.now() - t0).toFixed(3));

    const currentStoredRisk = String(
      targetSession.fraud_cluster_risk ?? FraudClusterRiskLevel.NONE,
    )
      .trim()
      .toUpperCase();
    if (currentStoredRisk !== riskLevel) {
      await db.query(
        `UPDATE chat_sessions
         SET fraud_cluster_risk = $2
         WHERE id = $1`,
        [cleanSessionId, riskLevel],
      );
    }

    const summaryVi = this.buildFraudClusterSummaryVi({
      riskLevel,
      targetPlatform,
      platformsInvolved,
      distinctPlatformCount,
      linkedSessionCount,
      reusedAttachmentCount,
      globalMinHamming,
      sharedIdentityHashCount,
    });

    const parsedAlert = FraudRingClusterAlertSchema.parse({
      sessionId: cleanSessionId,
      riskLevel,
      distinctPlatformCount,
      platformsInvolved,
      linkedSessionCount,
      linkedSessions,
      reusedAttachmentCount,
      sharedIdentityHashCount,
      summaryVi,
      hitlAdvisoryOnly: true,
      queryLatencyMs,
      detectedAt: new Date().toISOString(),
    });

    if (this.fraudGraphEpoch === snapshotEpoch) {
      if (this.warmClusterCache.size >= FRAUD_CLUSTER_WARM_CACHE_MAX_ENTRIES) {
        const oldestKey = this.warmClusterCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.warmClusterCache.delete(oldestKey);
        }
      }
      this.warmClusterCache.set(cleanSessionId, {
        epoch: snapshotEpoch,
        expiresAtMs: Date.now() + FRAUD_CLUSTER_WARM_CACHE_TTL_MS,
        alert: parsedAlert,
      });
    }

    return parsedAlert;
  }

  private buildFraudClusterSummaryVi(params: {
    riskLevel: FraudClusterRiskLevel;
    targetPlatform: OmnichannelPlatform;
    platformsInvolved: readonly OmnichannelPlatform[];
    distinctPlatformCount: number;
    linkedSessionCount: number;
    reusedAttachmentCount: number;
    globalMinHamming: number | null;
    sharedIdentityHashCount: number;
  }): string {
    if (params.riskLevel === FraudClusterRiskLevel.NONE) {
      return 'Không phát hiện cụm liên kết gian lận xuyên sàn hoặc trùng biến thể ảnh chứng từ (8-Band LSH pHash & Zero-PII Blind Index sạch).';
    }

    const signalDescriptions: string[] = [];
    if (params.reusedAttachmentCount >= 1) {
      const hammingClause =
        params.globalMinHamming !== null
          ? ` (Hamming = ${params.globalMinHamming} bit)`
          : '';
      signalDescriptions.push(
        `trùng biến thể ảnh chứng từ${hammingClause} (${params.reusedAttachmentCount} tệp)`,
      );
    }
    if (params.sharedIdentityHashCount >= 1) {
      signalDescriptions.push(
        `chia sẻ ${params.sharedIdentityHashCount} mã băm định danh/tài khoản nhận hoàn tiền Zero-PII`,
      );
    }

    if (params.riskLevel === FraudClusterRiskLevel.HIGH_CLUSTER_RISK) {
      const scopeClause =
        params.distinctPlatformCount >= 2
          ? `xuyên ${params.distinctPlatformCount} kênh (${params.platformsInvolved.join(', ')})`
          : `trên kênh ${params.targetPlatform} (${params.linkedSessionCount} phiên liên kết)`;
      return `Phát hiện cụm liên kết nghi vấn ${scopeClause}: ${signalDescriptions.join(' và ')} — cảnh báo tham mưu HITL cho chuyên viên CSKH đối soát (không tự động khóa khách).`.slice(
        0,
        1000,
      );
    }

    return `Cảnh báo theo dõi trên kênh ${params.targetPlatform}: phát hiện ${params.linkedSessionCount} phiên từ tài khoản khác ${signalDescriptions.join(' và ')} — tham mưu chuyên viên CSKH kiểm tra HITL.`.slice(
      0,
      1000,
    );
  }

  private extractFallbackOrderStatusFromSessionRow(
    row: TargetSessionDbRow,
  ): string | null {
    const verifiedCtx = parseJsonObject(row.verified_order_context_jsonb);
    if (verifiedCtx && typeof verifiedCtx.orderStatus === 'string' && verifiedCtx.orderStatus.trim()) {
      return verifiedCtx.orderStatus.trim().slice(0, 64);
    }
    const erpCtx = parseJsonObject(row.erp_receipt_cross_check_jsonb);
    if (erpCtx && typeof erpCtx.orderStatus === 'string' && erpCtx.orderStatus.trim()) {
      return erpCtx.orderStatus.trim().slice(0, 64);
    }
    return null;
  }

  /**
   * `CHK-16`: Generates a cryptographically sealed (`SHA-256` + `HMAC-SHA256`) Dispute Evidence Dossier:
   * - Runs live session hash-chain integrity check (`chainValid`, `chainHeadHash`)
   * - Exports ONLY `PUBLIC` messages (`0%` `INTERNAL_WHISPER` leakage, `0%` Layer-5 cost fields, PII-masked)
   * - Includes attachment forensics (`pHash`, `forensicsVerdict`, `exifSuspicious`, `amountDiscrepancyVnd`, `cielabChromaDeltaE`, `localizedElaRatio`)
   * - Embeds live `fraudClusterAlert` & offline vector QR payload (`tryvibe://dispute-dossier/v1?...`)
   * - Persists idempotently to `chat_dispute_dossiers`
   */
  public async generateSignedDisputeDossier(
    input: GenerateSignedDisputeDossierInput,
  ): Promise<SignedDisputeDossier> {
    const cleanSessionId = input.sessionId.trim();
    const generatedByUserId = input.generatedByUserId.trim();
    if (!cleanSessionId || !generatedByUserId) {
      throw new ChatSessionError(
        400,
        ErrorCode.VALIDATION_ERROR,
        'sessionId và generatedByUserId là bắt buộc khi khởi tạo Hồ sơ Pháp chứng Tranh chấp.',
      );
    }

    const db = await this.getDb();
    const [sessRes, allMsgsRes, attRes, integrityAudit, fraudClusterAlert] =
      await Promise.all([
        db.query<TargetSessionDbRow>(
          `SELECT id, session_code, channel, source_platform, user_id, guest_session_id,
                  external_thread_id, attributed_order_code, external_order_sn,
                  session_key_salt, encryption_version, crypto_shredded_at,
                  dek_shredded_at, fraud_cluster_risk, session_blind_hashes,
                  verified_order_context_jsonb, erp_receipt_cross_check_jsonb, created_at
           FROM chat_sessions
           WHERE id = $1`,
          [cleanSessionId],
        ),
        db.query<SessionMessageDbRow>(
          `SELECT id, session_id, seq_no, sender_type, visibility,
                  content_redacted, content_enc, encryption_version,
                  prev_integrity_hash, integrity_hash, created_at
           FROM chat_messages
           WHERE session_id = $1
           ORDER BY seq_no ASC`,
          [cleanSessionId],
        ),
        db.query<SessionAttachmentDbRow>(
          `SELECT id, session_id, attachment_type, order_code, minio_object_key,
                  phash_hex, phash_lsh_bands, forensics_verdict, exif_suspicious,
                  amount_discrepancy_vnd, reconciliation_diff_vnd,
                  ocr_extracted_jsonb, receipt_extraction_jsonb, created_at
           FROM chat_receipt_attachments
           WHERE session_id = $1
           ORDER BY created_at ASC`,
          [cleanSessionId],
        ),
        this.chatSessionService.verifySessionIntegrity(cleanSessionId),
        this.evaluateSessionFraudRingCluster(cleanSessionId),
      ]);

    const sessionRow = sessRes.rows[0];
    if (!sessionRow) {
      throw new ChatSessionError(
        404,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiên trò chuyện "${cleanSessionId}".`,
      );
    }

    const sourcePlatform = normalizeOmnichannelPlatform(
      sessionRow.source_platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const cryptoCtx = this.deriveSessionDekIfActive(sessionRow);

    // STRICT VISIBILITY FILTER: 100% PUBLIC messages only (0% INTERNAL_WHISPER!)
    const transcriptEntries: DisputeDossierTranscriptEntry[] = [];
    for (const msg of allMsgsRes.rows) {
      const visibility = String(msg.visibility ?? ChatMessageVisibility.PUBLIC)
        .trim()
        .toUpperCase();
      if (visibility === ChatMessageVisibility.INTERNAL_WHISPER) {
        continue;
      }

      const rawDecrypted = this.decryptPublicMessagePlaintextInRam(msg, cryptoCtx);
      const sanitizedRedacted = sanitizePublicTranscriptTextForLegalDossier(rawDecrypted);

      transcriptEntries.push(
        DisputeDossierTranscriptEntrySchema.parse({
          seqNo: Math.max(1, Math.round(Number(msg.seq_no))),
          senderType: String(msg.sender_type || 'USER').trim().slice(0, 64),
          contentRedacted: sanitizedRedacted,
          integrityHash: msg.integrity_hash ? String(msg.integrity_hash).trim() : null,
          prevIntegrityHash: msg.prev_integrity_hash
            ? String(msg.prev_integrity_hash).trim()
            : null,
          createdAt: toIsoString(msg.created_at),
        }),
      );
    }

    let firstAttachmentOrderCode: string | null = null;
    const attachmentEvidences: DisputeDossierAttachmentEvidence[] = [];
    for (const att of attRes.rows) {
      if (!firstAttachmentOrderCode && att.order_code && att.order_code.trim()) {
        firstAttachmentOrderCode = att.order_code.trim().slice(0, 64);
      }
      if (att.minio_object_key === SHREDDED_ATTACHMENT_SENTINEL) {
        continue;
      }

      const rawDiscrepancy =
        att.amount_discrepancy_vnd !== null && att.amount_discrepancy_vnd !== undefined
          ? Number(att.amount_discrepancy_vnd)
          : att.reconciliation_diff_vnd !== null &&
              att.reconciliation_diff_vnd !== undefined
            ? Number(att.reconciliation_diff_vnd)
            : null;
      const amountDiscrepancyVnd =
        rawDiscrepancy !== null && Number.isFinite(rawDiscrepancy)
          ? Math.round(rawDiscrepancy)
          : null;

      const { cielabChromaDeltaE, localizedElaRatio } =
        extractDamageForensicsMetricsFromOcrJson(att.ocr_extracted_jsonb);

      attachmentEvidences.push(
        DisputeDossierAttachmentEvidenceSchema.parse({
          attachmentId: String(att.id),
          attachmentType: String(att.attachment_type || 'RECEIPT').trim().slice(0, 64),
          phashHex: String(att.phash_hex || '0000000000000000')
            .trim()
            .toLowerCase()
            .slice(0, 32),
          forensicsVerdict: String(att.forensics_verdict || 'CLEAN')
            .trim()
            .slice(0, 64),
          exifSuspicious: Boolean(att.exif_suspicious),
          amountDiscrepancyVnd,
          cielabChromaDeltaE,
          localizedElaRatio,
          createdAt: toIsoString(att.created_at),
        }),
      );
    }

    const lastStoredMessage =
      allMsgsRes.rows.length > 0
        ? allMsgsRes.rows[allMsgsRes.rows.length - 1]
        : null;
    const chainHeadHash = lastStoredMessage?.integrity_hash
      ? String(lastStoredMessage.integrity_hash).trim().slice(0, 128)
      : null;
    const chainValid = Boolean(integrityAudit.valid);

    const dossierId = `dd_${randomUUID()}`;
    const now = new Date();
    const dossierCode = generateDossierCode(now);
    const generatedAt = now.toISOString();
    const sessionCode = String(sessionRow.session_code || sessionRow.id)
      .trim()
      .slice(0, 64);
    const orderCode =
      (sessionRow.attributed_order_code && sessionRow.attributed_order_code.trim()
        ? sessionRow.attributed_order_code.trim().slice(0, 64)
        : null) ?? firstAttachmentOrderCode;
    const externalOrderSn =
      sessionRow.external_order_sn && sessionRow.external_order_sn.trim()
        ? sessionRow.external_order_sn.trim().slice(0, 96)
        : null;
    const orderStatus =
      (input.orderStatus && input.orderStatus.trim()
        ? input.orderStatus.trim().slice(0, 64)
        : null) ?? this.extractFallbackOrderStatusFromSessionRow(sessionRow);
    const shipmentStatus =
      input.shipmentStatus && input.shipmentStatus.trim()
        ? input.shipmentStatus.trim().slice(0, 64)
        : null;
    const trackingCode =
      input.trackingCode && input.trackingCode.trim()
        ? input.trackingCode.trim().slice(0, 96)
        : null;

    const canonicalSignable = buildCanonicalDossierSignableObject({
      dossierId,
      dossierCode,
      sessionId: cleanSessionId,
      sessionCode,
      sourcePlatform,
      orderCode,
      externalOrderSn,
      orderStatus,
      shipmentStatus,
      trackingCode,
      transcriptEntries,
      attachmentEvidences,
      chainValid,
      chainHeadHash,
      generatedByUserId,
      generatedAt,
    });
    const canonicalPayloadString = canonicalJsonStringify(canonicalSignable);
    const payloadSha256 = createHash('sha256')
      .update(canonicalPayloadString, 'utf8')
      .digest('hex');
    const hmacSignatureHex = createHmac('sha256', this.dossierSigningKey)
      .update(canonicalPayloadString, 'utf8')
      .digest('hex');

    const qrVerificationPayload = buildExpectedQrVerificationPayload({
      dossierCode,
      sessionCode,
      payloadSha256,
      hmacSignatureHex,
    });

    const signedDossier = SignedDisputeDossierSchema.parse({
      dossierId,
      dossierCode,
      sessionId: cleanSessionId,
      sessionCode,
      sourcePlatform,
      orderCode,
      externalOrderSn,
      orderStatus,
      shipmentStatus,
      trackingCode,
      transcriptEntries,
      attachmentEvidences,
      fraudClusterAlert,
      chainValid,
      chainHeadHash,
      payloadSha256,
      hmacSignatureHex,
      qrVerificationPayload,
      generatedByUserId,
      generatedAt,
    });

    await db.query(
      `INSERT INTO chat_dispute_dossiers (
         id, dossier_code, session_id, source_platform,
         order_code, external_order_sn, chain_valid, chain_head_hash,
         payload_sha256, hmac_signature_hex, dossier_jsonb,
         generated_by_user_id, created_at
       )
       VALUES (
         $1, $2, $3, $4,
         $5, $6, $7, $8,
         $9, $10, $11::jsonb,
         $12, $13::timestamptz
       )`,
      [
        signedDossier.dossierId,
        signedDossier.dossierCode,
        signedDossier.sessionId,
        signedDossier.sourcePlatform,
        signedDossier.orderCode,
        signedDossier.externalOrderSn,
        signedDossier.chainValid,
        signedDossier.chainHeadHash,
        signedDossier.payloadSha256,
        signedDossier.hmacSignatureHex,
        JSON.stringify(signedDossier),
        signedDossier.generatedByUserId,
        signedDossier.generatedAt,
      ],
    );

    this.logger?.info(
      {
        dossierId: signedDossier.dossierId,
        dossierCode: signedDossier.dossierCode,
        sessionId: signedDossier.sessionId,
        sourcePlatform: signedDossier.sourcePlatform,
        transcriptEntryCount: signedDossier.transcriptEntries.length,
        attachmentEvidenceCount: signedDossier.attachmentEvidences.length,
        chainValid: signedDossier.chainValid,
      },
      'Generated cryptographically sealed HMAC-SHA256 dispute dossier (CHK-16)',
    );

    return signedDossier;
  }

  /**
   * `CHK-16`: Verifies a `SignedDisputeDossier` against any 1-character tampering in
   * transcript text, amounts, order code, `pHash`, forensic metrics, hash chain, or signature:
   * - Recomputes canonical sorted-key JSON `payloadSha256` & `hmacSignatureHex` via `crypto.timingSafeEqual`
   * - Verifies `transcriptEntries` sequence monotonicity & hash-link continuity
   * - Cross-checks stored `chat_dispute_dossiers` seal and live `chat_messages` public hash chain when present in DB
   */
  public async verifySignedDisputeDossier(
    dossierInput: SignedDisputeDossier | Record<string, unknown>,
  ): Promise<VerifySignedDisputeDossierResult> {
    const verifiedAt = new Date().toISOString();
    const rec = dossierInput as Record<string, unknown>;
    const dossierCode =
      typeof rec.dossierCode === 'string' && rec.dossierCode.trim()
        ? rec.dossierCode.trim().slice(0, 64)
        : 'UNKNOWN_DOSSIER';

    const rawTranscript = Array.isArray(rec.transcriptEntries)
      ? rec.transcriptEntries
      : null;
    const rawAttachments = Array.isArray(rec.attachmentEvidences)
      ? rec.attachmentEvidences
      : null;

    if (
      typeof rec.dossierId !== 'string' ||
      !rec.dossierId.trim() ||
      typeof rec.dossierCode !== 'string' ||
      !rec.dossierCode.trim() ||
      typeof rec.sessionId !== 'string' ||
      !rec.sessionId.trim() ||
      typeof rec.sessionCode !== 'string' ||
      !rec.sessionCode.trim() ||
      typeof rec.generatedByUserId !== 'string' ||
      !rec.generatedByUserId.trim() ||
      typeof rec.generatedAt !== 'string' ||
      !rec.generatedAt.trim() ||
      !rawTranscript ||
      !rawAttachments
    ) {
      return {
        valid: false,
        dossierCode,
        payloadSha256Matches: false,
        hmacSignatureMatches: false,
        transcriptChainValid: false,
        tamperedReason: 'MALFORMED_DOSSIER_PAYLOAD: Thiếu trường bắt buộc của hồ sơ pháp chứng.',
        verifiedAt,
      };
    }

    const parsedTranscripts: DisputeDossierTranscriptEntry[] = [];
    for (const item of rawTranscript) {
      const parsed = DisputeDossierTranscriptEntrySchema.safeParse(item);
      if (!parsed.success) {
        return {
          valid: false,
          dossierCode,
          payloadSha256Matches: false,
          hmacSignatureMatches: false,
          transcriptChainValid: false,
          tamperedReason:
            'MALFORMED_TRANSCRIPT_ENTRY: Cấu trúc bản ghi hội thoại trong hồ sơ không hợp lệ.',
          verifiedAt,
        };
      }
      parsedTranscripts.push(parsed.data);
    }

    const parsedAttachments: DisputeDossierAttachmentEvidence[] = [];
    for (const item of rawAttachments) {
      const parsed = DisputeDossierAttachmentEvidenceSchema.safeParse(item);
      if (!parsed.success) {
        return {
          valid: false,
          dossierCode,
          payloadSha256Matches: false,
          hmacSignatureMatches: false,
          transcriptChainValid: false,
          tamperedReason:
            'MALFORMED_ATTACHMENT_EVIDENCE: Cấu trúc bằng chứng ảnh/chứng từ trong hồ sơ không hợp lệ.',
          verifiedAt,
        };
      }
      parsedAttachments.push(parsed.data);
    }

    const sourcePlatform = normalizeOmnichannelPlatform(
      typeof rec.sourcePlatform === 'string' ? rec.sourcePlatform : null,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const chainValidFlag = Boolean(rec.chainValid);
    const chainHeadHash =
      typeof rec.chainHeadHash === 'string' && rec.chainHeadHash.trim()
        ? rec.chainHeadHash.trim()
        : null;

    const canonicalSignable = buildCanonicalDossierSignableObject({
      dossierId: rec.dossierId.trim(),
      dossierCode: rec.dossierCode.trim(),
      sessionId: rec.sessionId.trim(),
      sessionCode: rec.sessionCode.trim(),
      sourcePlatform,
      orderCode: typeof rec.orderCode === 'string' ? rec.orderCode.trim() : null,
      externalOrderSn:
        typeof rec.externalOrderSn === 'string' ? rec.externalOrderSn.trim() : null,
      orderStatus: typeof rec.orderStatus === 'string' ? rec.orderStatus.trim() : null,
      shipmentStatus:
        typeof rec.shipmentStatus === 'string' ? rec.shipmentStatus.trim() : null,
      trackingCode:
        typeof rec.trackingCode === 'string' ? rec.trackingCode.trim() : null,
      transcriptEntries: parsedTranscripts,
      attachmentEvidences: parsedAttachments,
      chainValid: chainValidFlag,
      chainHeadHash,
      generatedByUserId: rec.generatedByUserId.trim(),
      generatedAt: rec.generatedAt.trim(),
    });

    const canonicalPayloadString = canonicalJsonStringify(canonicalSignable);
    const expectedPayloadSha256 = createHash('sha256')
      .update(canonicalPayloadString, 'utf8')
      .digest('hex');
    const expectedHmacSignatureHex = createHmac('sha256', this.dossierSigningKey)
      .update(canonicalPayloadString, 'utf8')
      .digest('hex');

    const providedPayloadSha256 =
      typeof rec.payloadSha256 === 'string' ? rec.payloadSha256.trim() : '';
    const providedHmacSignatureHex =
      typeof rec.hmacSignatureHex === 'string' ? rec.hmacSignatureHex.trim() : '';

    const payloadSha256Matches = constantTimeHex64Equals(
      providedPayloadSha256,
      expectedPayloadSha256,
    );
    const hmacSignatureMatches = constantTimeHex64Equals(
      providedHmacSignatureHex,
      expectedHmacSignatureHex,
    );

    // 1) Structural transcript hash-chain validation
    let transcriptChainValid = chainValidFlag;
    let chainTamperedReason: string | null = chainValidFlag
      ? null
      : 'SESSION_HASH_CHAIN_INVALID: Hồ sơ được ghi nhận ở trạng thái chuỗi băm không toàn vẹn (chainValid = false).';

    if (transcriptChainValid) {
      let prevEntry: DisputeDossierTranscriptEntry | null = null;
      for (const entry of parsedTranscripts) {
        if (!entry.integrityHash || !entry.prevIntegrityHash) {
          transcriptChainValid = false;
          chainTamperedReason = `TRANSCRIPT_HASH_MISSING: Thiếu mã băm toàn vẹn tại tin nhắn seqNo=${entry.seqNo}.`;
          break;
        }
        if (
          entry.seqNo === 1 &&
          entry.prevIntegrityHash !== CHAT_INTEGRITY_GENESIS_HASH
        ) {
          transcriptChainValid = false;
          chainTamperedReason =
            'TRANSCRIPT_GENESIS_BROKEN: Tin nhắn đầu tiên (seqNo=1) không nối về mốc GENESIS.';
          break;
        }
        if (prevEntry) {
          if (entry.seqNo <= prevEntry.seqNo) {
            transcriptChainValid = false;
            chainTamperedReason = `TRANSCRIPT_SEQUENCE_ORDER_INVALID: Thứ tự seqNo không tăng nghiêm ngặt (${prevEntry.seqNo} -> ${entry.seqNo}).`;
            break;
          }
          // Consecutive seqNo entries (no excluded INTERNAL_WHISPER in between) MUST chain directly
          if (
            entry.seqNo === prevEntry.seqNo + 1 &&
            entry.prevIntegrityHash !== prevEntry.integrityHash
          ) {
            transcriptChainValid = false;
            chainTamperedReason = `TRANSCRIPT_CHAIN_LINK_BROKEN: Liên kết băm bị đứt giữa seqNo=${prevEntry.seqNo} và seqNo=${entry.seqNo}.`;
            break;
          }
        }
        prevEntry = entry;
      }

      if (transcriptChainValid && parsedTranscripts.length > 0 && !chainHeadHash) {
        transcriptChainValid = false;
        chainTamperedReason =
          'CHAIN_HEAD_HASH_MISSING: Hồ sơ có tin nhắn nhưng thiếu chainHeadHash.';
      }
    }

    // 2) QR verification payload consistency check
    let qrTamperedReason: string | null = null;
    if (typeof rec.qrVerificationPayload === 'string' && rec.qrVerificationPayload.trim()) {
      const expectedQr = buildExpectedQrVerificationPayload({
        dossierCode: rec.dossierCode.trim(),
        sessionCode: rec.sessionCode.trim(),
        payloadSha256: expectedPayloadSha256,
        hmacSignatureHex: expectedHmacSignatureHex,
      });
      if (rec.qrVerificationPayload.trim() !== expectedQr) {
        qrTamperedReason =
          'QR_VERIFICATION_PAYLOAD_MISMATCH: Chuỗi QR niêm phong không khớp với mã băm SHA-256 / chữ ký HMAC-SHA256 của hồ sơ.';
      }
    }

    // 3) Cross-check against stored `chat_dispute_dossiers` & live `chat_messages` if present in DB
    let dbTamperedReason: string | null = null;
    const db = await this.getDb();
    const [storedDossierRes, liveSessionCheckRes] = await Promise.all([
      db.query<StoredDisputeDossierDbRow>(
        `SELECT id, dossier_code, session_id, chain_valid, chain_head_hash,
                payload_sha256, hmac_signature_hex
         FROM chat_dispute_dossiers
         WHERE id = $1 OR dossier_code = $2
         LIMIT 1`,
        [rec.dossierId.trim(), rec.dossierCode.trim()],
      ),
      db.query<{ id: string; crypto_shredded_at: string | Date | null; dek_shredded_at: string | Date | null }>(
        `SELECT id, crypto_shredded_at, dek_shredded_at
         FROM chat_sessions
         WHERE id = $1`,
        [rec.sessionId.trim()],
      ),
    ]);

    const storedDossier = storedDossierRes.rows[0] ?? null;
    if (storedDossier) {
      const storedShaMatches = constantTimeHex64Equals(
        expectedPayloadSha256,
        storedDossier.payload_sha256,
      );
      const storedHmacMatches = constantTimeHex64Equals(
        expectedHmacSignatureHex,
        storedDossier.hmac_signature_hex,
      );
      if (!storedShaMatches || !storedHmacMatches) {
        dbTamperedReason =
          'PAYLOAD_MODIFIED_AFTER_SEALING: Dữ liệu hồ sơ không khớp với bản niêm phong gốc đã lưu trong sổ cái pháp chứng (chat_dispute_dossiers).';
      }
    }

    const liveSess = liveSessionCheckRes.rows[0] ?? null;
    if (liveSess && transcriptChainValid && !liveSess.crypto_shredded_at && !liveSess.dek_shredded_at) {
      const [liveAudit, liveMsgsRes] = await Promise.all([
        this.chatSessionService.verifySessionIntegrity(rec.sessionId.trim()),
        db.query<{
          seq_no: number | string;
          visibility: string | null;
          integrity_hash: string | null;
        }>(
          `SELECT seq_no, visibility, integrity_hash
           FROM chat_messages
           WHERE session_id = $1
           ORDER BY seq_no ASC`,
          [rec.sessionId.trim()],
        ),
      ]);

      if (!liveAudit.valid) {
        transcriptChainValid = false;
        chainTamperedReason = `LIVE_SESSION_CHAIN_TAMPERED: Chuỗi băm gốc trong CSDL của phiên đã bị xâm phạm (${liveAudit.reason}).`;
      } else {
        const dbMsgBySeq = new Map<
          number,
          { visibility: string; integrityHash: string | null }
        >();
        for (const m of liveMsgsRes.rows) {
          dbMsgBySeq.set(Math.round(Number(m.seq_no)), {
            visibility: String(m.visibility ?? ChatMessageVisibility.PUBLIC)
              .trim()
              .toUpperCase(),
            integrityHash: m.integrity_hash ? String(m.integrity_hash).trim() : null,
          });
        }

        for (const entry of parsedTranscripts) {
          const liveMsg = dbMsgBySeq.get(entry.seqNo);
          if (!liveMsg) {
            transcriptChainValid = false;
            chainTamperedReason = `TRANSCRIPT_ROW_NOT_IN_CHAIN: Tin nhắn seqNo=${entry.seqNo} không tồn tại trong chuỗi băm phiên gốc.`;
            break;
          }
          if (liveMsg.visibility === ChatMessageVisibility.INTERNAL_WHISPER) {
            transcriptChainValid = false;
            chainTamperedReason = `INTERNAL_WHISPER_LEAK_DETECTED: Phát hiện tin nhắn nội bộ INTERNAL_WHISPER tại seqNo=${entry.seqNo} bị chèn trái phép vào hồ sơ.`;
            break;
          }
          if (liveMsg.integrityHash !== (entry.integrityHash ?? null)) {
            transcriptChainValid = false;
            chainTamperedReason = `TRANSCRIPT_HASH_MISMATCH_WITH_DB: Mã băm integrityHash tại seqNo=${entry.seqNo} không khớp sổ cái gốc.`;
            break;
          }
        }
      }
    }

    let tamperedReason: string | null = null;
    if (!payloadSha256Matches && !hmacSignatureMatches) {
      tamperedReason =
        dbTamperedReason ??
        'PAYLOAD_AND_HMAC_TAMPERED: Nội dung hồ sơ đã bị chỉnh sửa sau khi ký (SHA-256 & chữ ký HMAC-SHA256 đều không khớp).';
    } else if (!payloadSha256Matches) {
      tamperedReason =
        'PAYLOAD_SHA256_MISMATCH: Mã băm SHA-256 của dữ liệu hồ sơ không khớp với nội dung chuẩn hóa.';
    } else if (!hmacSignatureMatches) {
      tamperedReason =
        'HMAC_SIGNATURE_MISMATCH: Chữ ký mật mã HMAC-SHA256 không hợp lệ (nghi vấn giả mạo chữ ký hoặc sửa đổi trái phép).';
    } else if (!transcriptChainValid) {
      tamperedReason =
        chainTamperedReason ??
        'TRANSCRIPT_HASH_CHAIN_INVALID: Chuỗi băm liên hoàn của hội thoại không hợp lệ.';
    } else if (dbTamperedReason) {
      tamperedReason = dbTamperedReason;
    } else if (qrTamperedReason) {
      tamperedReason = qrTamperedReason;
    }

    const valid =
      payloadSha256Matches &&
      hmacSignatureMatches &&
      transcriptChainValid &&
      tamperedReason === null;

    return {
      valid,
      dossierCode,
      payloadSha256Matches,
      hmacSignatureMatches,
      transcriptChainValid,
      tamperedReason,
      verifiedAt,
    };
  }
}
