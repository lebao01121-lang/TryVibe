import { randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  asRecord,
  AbuseRestrictionLevel,
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  CHAT_SOCKET_EVENTS,
  ChatAttachmentTypeSchema,
  ChatChannel,
  ChatComplaintCategorySchema,
  ChatErpVerificationStatus,
  ChatHandoverEventType,
  ChatImageProofCategory,
  ChatImageProofCategorySchema,
  ChatProofViewLevel,
  ChatSessionStatus,
  createApiErrorResponse,
  createApiResponse,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileRecommendedAction,
  DualTierChatProofStoreResponseSchema,
  ErpReceiptCrossCheckMatchStatus,
  ErrorCode,
  ExtractedPurchaseReferencesSchema,
  extractPurchaseReferences,
  FollowUpReceiptReconciliationSchema,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptForensicsVerdictSchema,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  ReceiptSemanticExtractionSchema,
  Role,
  type AbuseStrikeSnapshot,
  type ChatComplaintCategory,
  type ChatSilentErpContext,
  type CustomerOrderProfile,
  type ErpReceiptCrossCheck,
  type ExtractedPurchaseReferences,
  type FollowUpReceiptReconciliation,
  type JwtAccessPayload,
  type OrderPaymentReconciliation,
  type ReceiptSemanticExtraction,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  collectRawRequestBody,
  isPayloadTooLargeError,
  type HttpProxyService,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import type { BffConfig } from '../config/env';
import {
  recordChatEventForReplay,
  type RealtimeGateway,
  type RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import type { AuthenticatedRequest } from '../security/auth-types';
import type { GuestOrderTokenService } from '../security/guest-order-token.service';
import {
  isFraudForensicsVerdict,
  isPenalizedLegitimacyVerdict,
  type ProgressiveAbuseGuardService,
} from '../security/progressive-abuse-guard.service';
import type { CustomerOrderLegitimacyService } from './customer-order-legitimacy.service';
import type { OrderProofVerificationService } from './order-proof-verification.service';
import type { ReceiptErpCrossCheckService } from './receipt-erp-crosscheck.service';
import { sanitizeStorefrontChatPayload } from './storefront-bff.controller';
import {
  extractGuestOrderToken,
  extractStorefrontInboxUnreadSyncPayload,
  isTransientForensicsFailure,
  isUpstreamTimeoutFailure,
  sha256Hex,
  stripPiiUnmaskedKeys,
  timingSafeStringEqual,
  type StorefrontIdentityResolution,
} from './storefront-chat-guest.helper';

const STOREFRONT_CHAT_ATTACHMENT_RATE_LIMIT = 5;
const STOREFRONT_CHAT_ATTACHMENT_RATE_WINDOW_SECONDS = 60;
const MAX_CHAT_ATTACHMENTS_PER_SESSION = 6;
export const ORDER_CODE_IN_TEXT_RE = /\b(ORD-[A-Z0-9-]{3,})\b/i;

const MAX_CHAT_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_CHAT_MULTIPART_BYTES = MAX_CHAT_ATTACHMENT_BYTES + 256 * 1024;
const SAFE_CHAT_RECEIPT_OBJECT_KEY_RE =
  /^(?:chat-receipts|chat-proofs\/redacted)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.(?:png|webp)$/;
const SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE =
  /^chat-proofs\/original\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.(?:webp|png)$/;

const NON_ESCALATING_FORENSICS_VERDICTS: ReadonlySet<string> = new Set([
  ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
  ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
  ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
  ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
  ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
  ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
  ReceiptForensicsVerdict.AMOUNT_MISMATCH,
  ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
]);

const RAW_CCCD_QR_PAYLOAD_RE = /^\s*\d{12}\|/;
const MEDIA_SANITIZE_TIMEOUT_MS = 8_000;
const AI_TRYON_FORENSICS_TIMEOUT_MS = 25_000;
const FRIENDLY_IMAGE_BUSY_ERROR_VI =
  'Hệ thống kiểm tra ảnh đang bận, Quý khách vui lòng thử lại sau vài giây hoặc nhắn trực tiếp mã đơn hàng (VD: ORD-...) để TryVibe AI kiểm tra ngay nhé.';

interface SafeCskhVisualMetadata {
  imageCategory?: ChatImageProofCategory;
  piiRedacted?: boolean;
  redactedRegions?: string[];
  redactedFields?: string[];
  isIncompleteOrCropped?: boolean;
  ocrAmountVnd?: number | null;
  extractedOrderRefs?: string[];
  matchedOrderCode?: string | null;
  reconciliationDiffVnd?: number | null;
  badgeLabelVi?: string | null;
  detectedRotationDeg?: number;
  detectedQrPayloads?: string[];
  extractedReferences?: ExtractedPurchaseReferences | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
}

function addUniqueString(target: string[], raw: unknown): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

function filterSafeQrPayloads(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const val of values) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (RAW_CCCD_QR_PAYLOAD_RE.test(trimmed)) {
      addUniqueString(out, 'VIETNAM_CCCD_QR_REDACTED');
    } else {
      addUniqueString(out, trimmed);
    }
  }
  return out;
}

function hasExtractedPurchaseReferences(
  refs: ExtractedPurchaseReferences | null | undefined,
): boolean {
  if (!refs) return false;
  return (
    refs.orderCodes.length > 0 ||
    refs.compactOrderCodes.length > 0 ||
    refs.receiptNumbers.length > 0 ||
    refs.compactReceiptNumbers.length > 0 ||
    refs.einvoiceNumbers.length > 0 ||
    refs.compactEinvoiceNumbers.length > 0 ||
    refs.receiptVerifyTokens.length > 0 ||
    (refs.verificationShortCodes?.length ?? 0) > 0
  );
}

function mergeExtractedPurchaseReferences(
  primary: ExtractedPurchaseReferences | null | undefined,
  secondary: ExtractedPurchaseReferences | null | undefined,
): ExtractedPurchaseReferences | null {
  if (!primary && !secondary) {
    return null;
  }
  const orderCodes: string[] = [];
  const compactOrderCodes: string[] = [];
  const receiptNumbers: string[] = [];
  const compactReceiptNumbers: string[] = [];
  const einvoiceNumbers: string[] = [];
  const compactEinvoiceNumbers: string[] = [];
  const receiptVerifyTokens: string[] = [];
  const verificationShortCodes: string[] = [];

  for (const src of [primary, secondary]) {
    if (!src) continue;
    src.orderCodes.forEach((v) => addUniqueString(orderCodes, v));
    src.compactOrderCodes.forEach((v) => addUniqueString(compactOrderCodes, v));
    src.receiptNumbers.forEach((v) => addUniqueString(receiptNumbers, v));
    src.compactReceiptNumbers.forEach((v) => addUniqueString(compactReceiptNumbers, v));
    src.einvoiceNumbers.forEach((v) => addUniqueString(einvoiceNumbers, v));
    src.compactEinvoiceNumbers.forEach((v) => addUniqueString(compactEinvoiceNumbers, v));
    src.receiptVerifyTokens.forEach((v) => addUniqueString(receiptVerifyTokens, v));
    (src.verificationShortCodes ?? []).forEach((v) =>
      addUniqueString(verificationShortCodes, v),
    );
  }

  return ExtractedPurchaseReferencesSchema.parse({
    orderCodes,
    compactOrderCodes,
    receiptNumbers,
    compactReceiptNumbers,
    einvoiceNumbers,
    compactEinvoiceNumbers,
    receiptVerifyTokens,
    verificationShortCodes,
    transferContentSnippet:
      primary?.transferContentSnippet ?? secondary?.transferContentSnippet ?? null,
    extractedAmountVnd: primary?.extractedAmountVnd ?? secondary?.extractedAmountVnd ?? null,
  });
}

const FOLLOW_UP_RECONCILABLE_VERDICTS: ReadonlySet<string> = new Set([
  ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
  ReceiptForensicsVerdict.AMOUNT_MISMATCH,
  ReceiptForensicsVerdict.CLEAN,
  ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
]);

function isNonEscalatingForensicsVerdict(verdict: string | null | undefined): boolean {
  return Boolean(verdict && NON_ESCALATING_FORENSICS_VERDICTS.has(verdict.trim().toUpperCase()));
}

type DetectedChatImage = {
  valid: true;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
};

function detectImageMagicBytes(buf: Buffer): DetectedChatImage | { valid: false } {
  if (buf.length < 12) {
    return { valid: false };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { valid: true, mimeType: 'image/png', ext: 'png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { valid: true, mimeType: 'image/webp', ext: 'webp' };
  }
  return { valid: false };
}

function parseMultipartUpload(
  rawBody: Buffer,
  contentType: string,
): {
  file: { buffer: Buffer; fileName: string; mimeType?: string } | null;
  fields: Record<string, string>;
} {
  const fields: Record<string, string> = {};
  let file: { buffer: Buffer; fileName: string; mimeType?: string } | null = null;

  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) {
    return { file, fields };
  }

  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');
  let cursor = rawBody.indexOf(delimiter);

  while (cursor !== -1) {
    const partStart = cursor + delimiter.length;
    if (rawBody[partStart] === 0x2d && rawBody[partStart + 1] === 0x2d) {
      break;
    }
    const nextBoundaryIdx = rawBody.indexOf(delimiter, partStart);
    if (nextBoundaryIdx === -1) {
      break;
    }

    const headerOffset =
      rawBody[partStart] === 0x0d && rawBody[partStart + 1] === 0x0a
        ? partStart + 2
        : partStart;
    const sepIdx = rawBody.indexOf(headerSep, headerOffset);
    if (sepIdx !== -1 && sepIdx < nextBoundaryIdx) {
      const headersText = rawBody.subarray(headerOffset, sepIdx).toString('utf8');
      const dispMatch = /filename="([^"]*)"/i.exec(headersText);
      const nameMatch = /\bname="([^"]*)"/i.exec(headersText);
      const fieldName = nameMatch?.[1]?.trim() ?? '';

      let dataEnd = nextBoundaryIdx;
      if (dataEnd >= 2 && rawBody[dataEnd - 2] === 0x0d && rawBody[dataEnd - 1] === 0x0a) {
        dataEnd -= 2;
      }
      const partBuffer = rawBody.subarray(sepIdx + 4, dataEnd);

      const isFilePart =
        Boolean(dispMatch) || fieldName === 'file' || fieldName === 'image';
      if (isFilePart && !file) {
        const typeMatch = /content-type:\s*([^\r\n;]+)/i.exec(headersText);
        file = {
          buffer: partBuffer,
          fileName: dispMatch?.[1]?.trim() || 'chat-attachment.jpg',
          mimeType: typeMatch?.[1]?.trim().toLowerCase(),
        };
      } else if (!isFilePart && fieldName) {
        fields[fieldName] = partBuffer.toString('utf8').trim();
      }
    }

    cursor = nextBoundaryIdx;
  }

  return { file, fields };
}

function decodeBase64Payload(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUriMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(trimmed);
  const b64 = (dataUriMatch ? dataUriMatch[2] : trimmed).replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

function buildStorefrontAttachmentImageUrl(sessionId: string, attachmentId: string): string {
  return `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/image`;
}

function isShreddedAttachmentRecord(rec: Record<string, unknown>): boolean {
  return (
    (typeof rec.imageUrl === 'string' && rec.imageUrl.trim() === '') ||
    rec.minioObjectKey === '__SHREDDED__' ||
    rec.minio_object_key === '__SHREDDED__'
  );
}

function rewriteStorefrontAttachmentList(rawList: unknown, sessionId: string): unknown {
  if (!Array.isArray(rawList)) {
    return rawList;
  }
  return rawList.map((entry) => {
    const rec = asRecord(entry);
    if (!rec) return entry;
    const attId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null;
    if (!attId) return rec;
    if (isShreddedAttachmentRecord(rec)) {
      return {
        ...rec,
        imageUrl: '',
        redactedUrl: '',
      };
    }
    const safeUrl = buildStorefrontAttachmentImageUrl(sessionId, attId);
    return {
      ...rec,
      imageUrl: safeUrl,
      redactedUrl: safeUrl,
    };
  });
}

export function rewriteStorefrontSessionAttachmentUrls(payload: unknown, sessionId: string): unknown {
  const root = asRecord(payload);
  if (!root) {
    return payload;
  }
  const rewriteObj = (obj: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...obj };
    const singleAttachment = asRecord(next.attachment);
    if (singleAttachment && typeof singleAttachment.id === 'string' && singleAttachment.id.trim()) {
      const isShredded = isShreddedAttachmentRecord(singleAttachment);
      const safeUrl = isShredded
        ? ''
        : buildStorefrontAttachmentImageUrl(sessionId, singleAttachment.id.trim());
      next.attachment = {
        ...singleAttachment,
        imageUrl: safeUrl,
        redactedUrl: safeUrl,
      };
    }
    if (Array.isArray(next.attachments)) {
      next.attachments = rewriteStorefrontAttachmentList(next.attachments, sessionId);
    }
    const singleMessage = asRecord(next.message);
    if (singleMessage && Array.isArray(singleMessage.attachments)) {
      next.message = {
        ...singleMessage,
        attachments: rewriteStorefrontAttachmentList(singleMessage.attachments, sessionId),
      };
    }
    if (Array.isArray(next.messages)) {
      next.messages = next.messages.map((msg) => {
        const msgRec = asRecord(msg);
        if (!msgRec || !Array.isArray(msgRec.attachments)) {
          return msg;
        }
        return {
          ...msgRec,
          attachments: rewriteStorefrontAttachmentList(msgRec.attachments, sessionId),
        };
      });
    }
    return next;
  };

  const dataObj = asRecord(root.data);
  if (dataObj) {
    return {
      ...root,
      data: rewriteObj(dataObj),
    };
  }
  return rewriteObj(root);
}

function preserveReceiptExtractionOnAttachmentPayload(
  payload: unknown,
  receiptExtraction: ReceiptSemanticExtraction | null,
  syncedFields: {
    extractedAmountVnd: number | null;
    extractedOrderCode: string | null;
    extractedTxRef: string | null;
  },
  stage2Metadata?: {
    erpReceiptCrossCheck: ErpReceiptCrossCheck | null;
    abuseStrikeSnapshot: AbuseStrikeSnapshot | null;
    customerOrderProfile?: CustomerOrderProfile | null;
    visualMetadata?: SafeCskhVisualMetadata;
  },
): unknown {
  const root = asRecord(payload);
  if (!root) {
    return payload;
  }

  const visual = stage2Metadata?.visualMetadata;
  const applyVisualFieldsToAttachment = (
    att: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (!visual) {
      return att;
    }
    return {
      ...att,
      ...(visual.imageCategory && att.imageCategory === undefined
        ? { imageCategory: visual.imageCategory }
        : {}),
      ...(visual.piiRedacted !== undefined && att.piiRedacted === undefined
        ? { piiRedacted: visual.piiRedacted }
        : {}),
      ...(visual.redactedRegions &&
      visual.redactedRegions.length > 0 &&
      att.redactedRegions === undefined
        ? { redactedRegions: visual.redactedRegions }
        : {}),
      ...(visual.redactedFields &&
      visual.redactedFields.length > 0 &&
      att.redactedFields === undefined
        ? { redactedFields: visual.redactedFields }
        : {}),
      ...(visual.isIncompleteOrCropped !== undefined && att.isIncompleteOrCropped === undefined
        ? { isIncompleteOrCropped: visual.isIncompleteOrCropped }
        : {}),
      ...(visual.ocrAmountVnd !== undefined && att.ocrAmountVnd === undefined
        ? { ocrAmountVnd: visual.ocrAmountVnd }
        : {}),
      ...(visual.extractedOrderRefs &&
      visual.extractedOrderRefs.length > 0 &&
      att.extractedOrderRefs === undefined
        ? { extractedOrderRefs: visual.extractedOrderRefs }
        : {}),
      ...(visual.matchedOrderCode !== undefined && att.matchedOrderCode === undefined
        ? { matchedOrderCode: visual.matchedOrderCode }
        : {}),
      ...(visual.reconciliationDiffVnd !== undefined && att.reconciliationDiffVnd === undefined
        ? { reconciliationDiffVnd: visual.reconciliationDiffVnd }
        : {}),
      ...(visual.badgeLabelVi !== undefined && att.badgeLabelVi === undefined
        ? { badgeLabelVi: visual.badgeLabelVi }
        : {}),
      ...(visual.detectedRotationDeg !== undefined && att.detectedRotationDeg === undefined
        ? { detectedRotationDeg: visual.detectedRotationDeg }
        : {}),
      ...(visual.detectedQrPayloads &&
      visual.detectedQrPayloads.length > 0 &&
      att.detectedQrPayloads === undefined
        ? { detectedQrPayloads: visual.detectedQrPayloads }
        : {}),
      ...(visual.extractedReferences && att.extractedReferences === undefined
        ? { extractedReferences: visual.extractedReferences }
        : {}),
      ...(visual.verifiedOrderContext && att.verifiedOrderContext === undefined
        ? { verifiedOrderContext: visual.verifiedOrderContext }
        : {}),
    };
  };

  const resolveExtraction = (existing: unknown): ReceiptSemanticExtraction | null => {
    if (existing !== undefined && existing !== null) {
      const parsed = ReceiptSemanticExtractionSchema.safeParse(existing);
      if (parsed.success) {
        return parsed.data;
      }
    }
    return receiptExtraction;
  };

  const enrichObj = (obj: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...obj };
    const singleAttachment = asRecord(next.attachment);
    if (singleAttachment) {
      const effectiveExtraction = resolveExtraction(singleAttachment.receiptExtraction);
      next.attachment = applyVisualFieldsToAttachment({
        ...singleAttachment,
        ...(effectiveExtraction ? { receiptExtraction: effectiveExtraction } : {}),
        ...(stage2Metadata?.erpReceiptCrossCheck
          ? { erpReceiptCrossCheck: stage2Metadata.erpReceiptCrossCheck }
          : {}),
      });
    }

    const singleMessage = asRecord(next.message);
    if (singleMessage && Array.isArray(singleMessage.attachments)) {
      const targetAttId =
        typeof singleAttachment?.id === 'string' && singleAttachment.id.trim()
          ? singleAttachment.id.trim()
          : null;
      next.message = {
        ...singleMessage,
        attachments: singleMessage.attachments.map((entry) => {
          const rec = asRecord(entry);
          if (!rec) return entry;
          if (
            targetAttId &&
            typeof rec.id === 'string' &&
            rec.id.trim() &&
            rec.id.trim() !== targetAttId
          ) {
            return rec;
          }
          const effectiveExtraction = resolveExtraction(rec.receiptExtraction);
          return applyVisualFieldsToAttachment({
            ...rec,
            ...(effectiveExtraction ? { receiptExtraction: effectiveExtraction } : {}),
          });
        }),
      };
    }

    if (
      syncedFields.extractedAmountVnd !== null &&
      (next.extractedAmountVnd === undefined || next.extractedAmountVnd === null)
    ) {
      next.extractedAmountVnd = syncedFields.extractedAmountVnd;
    }
    if (
      syncedFields.extractedOrderCode !== null &&
      (next.extractedOrderCode === undefined || next.extractedOrderCode === null)
    ) {
      next.extractedOrderCode = syncedFields.extractedOrderCode;
    }
    if (
      syncedFields.extractedTxRef !== null &&
      (next.extractedTxRef === undefined || next.extractedTxRef === null)
    ) {
      next.extractedTxRef = syncedFields.extractedTxRef;
    }
    if (stage2Metadata?.erpReceiptCrossCheck) {
      next.erpReceiptCrossCheck = stage2Metadata.erpReceiptCrossCheck;
    }
    if (visual?.imageCategory && next.imageCategory === undefined) {
      next.imageCategory = visual.imageCategory;
    }
    if (visual?.piiRedacted !== undefined && next.piiRedacted === undefined) {
      next.piiRedacted = visual.piiRedacted;
    }
    if (visual?.redactedRegions && next.redactedRegions === undefined) {
      next.redactedRegions = visual.redactedRegions;
    }
    if (visual?.detectedRotationDeg !== undefined && next.detectedRotationDeg === undefined) {
      next.detectedRotationDeg = visual.detectedRotationDeg;
    }
    if (visual?.detectedQrPayloads && next.detectedQrPayloads === undefined) {
      next.detectedQrPayloads = visual.detectedQrPayloads;
    }
    if (visual?.extractedReferences && next.extractedReferences === undefined) {
      next.extractedReferences = visual.extractedReferences;
    }
    if (visual?.verifiedOrderContext && next.verifiedOrderContext === undefined) {
      next.verifiedOrderContext = visual.verifiedOrderContext;
    }
    if (
      stage2Metadata?.abuseStrikeSnapshot ||
      stage2Metadata?.customerOrderProfile ||
      visual?.verifiedOrderContext
    ) {
      if (stage2Metadata?.abuseStrikeSnapshot) {
        next.abuseStrikeSnapshot = stage2Metadata.abuseStrikeSnapshot;
      }
      if (stage2Metadata?.customerOrderProfile) {
        if (next.customerOrderProfile === undefined) {
          next.customerOrderProfile = stage2Metadata.customerOrderProfile;
        }
        if (next.legitimacyVerdict === undefined) {
          next.legitimacyVerdict = stage2Metadata.customerOrderProfile.legitimacyVerdict;
        }
      }
      const sessionObj = asRecord(next.session);
      if (sessionObj) {
        next.session = {
          ...sessionObj,
          ...(stage2Metadata?.abuseStrikeSnapshot
            ? { abuseStrikeSnapshot: stage2Metadata.abuseStrikeSnapshot }
            : {}),
          ...(stage2Metadata?.erpReceiptCrossCheck
            ? { erpReceiptCrossCheck: stage2Metadata.erpReceiptCrossCheck }
            : {}),
          ...(stage2Metadata?.customerOrderProfile &&
          sessionObj.customerOrderProfile === undefined
            ? { customerOrderProfile: stage2Metadata.customerOrderProfile }
            : {}),
          ...(stage2Metadata?.customerOrderProfile &&
          sessionObj.legitimacyVerdict === undefined
            ? { legitimacyVerdict: stage2Metadata.customerOrderProfile.legitimacyVerdict }
            : {}),
          ...(visual?.verifiedOrderContext && sessionObj.verifiedOrderContext === undefined
            ? { verifiedOrderContext: visual.verifiedOrderContext }
            : {}),
        };
      }
    }
    return next;
  };

  const dataObj = asRecord(root.data);
  if (dataObj) {
    return {
      ...root,
      data: enrichObj(dataObj),
    };
  }
  return enrichObj(root);
}


export function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  return asRecord(rec.data) ?? rec;
}

export function extractOrderCodeFromText(text?: string | null): string | null {
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }
  const refs = extractPurchaseReferences(text);
  const hyphenatedCandidate = refs.orderCodes.find((code) => code.includes('-'));
  if (hyphenatedCandidate) {
    return hyphenatedCandidate.trim().toUpperCase();
  }
  if (refs.orderCodes[0]) {
    return refs.orderCodes[0].trim().toUpperCase();
  }
  const match = ORDER_CODE_IN_TEXT_RE.exec(text);
  return match?.[1] ? match[1].trim().toUpperCase() : null;
}

export function normalizeOptionalOrderCode(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length >= 4 ? trimmed : null;
}

function mergeAttachmentRecords(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined && value !== null) {
      merged[key] = value;
    } else if (merged[key] === undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function extractValidReceiptAmountVnd(att: Record<string, unknown>): number | null {
  const receiptExtractionRec = asRecord(att.receiptExtraction) ?? asRecord(att.receipt_extraction);
  if (
    typeof receiptExtractionRec?.extractedAmountVnd === 'number' &&
    Number.isFinite(receiptExtractionRec.extractedAmountVnd) &&
    receiptExtractionRec.extractedAmountVnd > 0
  ) {
    return Math.round(receiptExtractionRec.extractedAmountVnd);
  }
  const ocrRec = asRecord(att.ocrExtracted) ?? asRecord(att.ocr_extracted);
  if (
    typeof ocrRec?.detectedAmountVnd === 'number' &&
    Number.isFinite(ocrRec.detectedAmountVnd) &&
    ocrRec.detectedAmountVnd > 0
  ) {
    return Math.round(ocrRec.detectedAmountVnd);
  }
  return null;
}

function extractSessionAbuseRestrictionLevel(sessionObj: Record<string, unknown>): string {
  const snapshotRec = asRecord(sessionObj.abuseStrikeSnapshot);
  const summaryRec = asRecord(sessionObj.receiptVerificationSummary);
  const candidates = [
    sessionObj.abuseRestrictionLevel,
    sessionObj.abuse_restriction_level,
    snapshotRec?.restrictionLevel,
    summaryRec?.abuseRestrictionLevel,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      const normalized = candidate.trim().toUpperCase();
      if (
        normalized === AbuseRestrictionLevel.SESSION_LOCKED ||
        normalized === AbuseRestrictionLevel.UPLOAD_COOLDOWN
      ) {
        return normalized;
      }
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().toUpperCase();
    }
  }
  return AbuseRestrictionLevel.NONE;
}

interface PriorBankReceiptCandidate {
  attachmentId: string;
  attachmentRecord: Record<string, unknown>;
  extractedAmountVnd: number;
}

function extractPriorBankReceiptForFollowUp(payload: unknown): PriorBankReceiptCandidate | null {
  const detailData = extractDataObject(payload);
  if (!detailData) {
    return null;
  }
  const sessionObj = asRecord(detailData.session) ?? detailData;
  const sessionStatus =
    typeof sessionObj.status === 'string' ? sessionObj.status.trim().toUpperCase() : '';
  if (sessionStatus !== ChatSessionStatus.WAITING_EVIDENCE) {
    return null;
  }

  const sessionAbuseLevel = extractSessionAbuseRestrictionLevel(sessionObj);
  if (
    sessionAbuseLevel === AbuseRestrictionLevel.SESSION_LOCKED ||
    sessionAbuseLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN
  ) {
    return null;
  }

  const byId = new Map<
    string,
    { rec: Record<string, unknown>; order: number; createdAtMs: number | null }
  >();
  let orderCursor = 0;

  const ingestList = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const item of list) {
      const rec = asRecord(item);
      if (!rec) continue;
      const attId = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!attId) continue;

      const existing = byId.get(attId);
      const merged = existing ? mergeAttachmentRecords(existing.rec, rec) : { ...rec };
      const rawCreatedAt = merged.createdAt ?? merged.created_at;
      const parsedMs =
        typeof rawCreatedAt === 'string' && rawCreatedAt.trim().length > 0
          ? Date.parse(rawCreatedAt)
          : Number.NaN;
      const createdAtMs = Number.isFinite(parsedMs) ? parsedMs : (existing?.createdAtMs ?? null);
      byId.set(attId, {
        rec: merged,
        order: existing ? existing.order : orderCursor++,
        createdAtMs,
      });
    }
  };

  if (Array.isArray(detailData.messages)) {
    for (const msg of detailData.messages) {
      const msgRec = asRecord(msg);
      if (msgRec && Array.isArray(msgRec.attachments)) {
        ingestList(msgRec.attachments);
      }
    }
  }
  if (sessionObj !== detailData && Array.isArray(sessionObj.attachments)) {
    ingestList(sessionObj.attachments);
  }
  if (Array.isArray(detailData.attachments)) {
    ingestList(detailData.attachments);
  }

  let best: {
    candidate: PriorBankReceiptCandidate;
    order: number;
    createdAtMs: number | null;
  } | null = null;

  for (const [attachmentId, entry] of byId.entries()) {
    const rec = entry.rec;
    const rawType =
      typeof rec.attachmentType === 'string'
        ? rec.attachmentType
        : typeof rec.attachment_type === 'string'
          ? rec.attachment_type
          : '';
    if (rawType.trim().toUpperCase() !== 'BANK_RECEIPT') {
      continue;
    }

    const rawVerdict =
      typeof rec.forensicsVerdict === 'string'
        ? rec.forensicsVerdict
        : typeof rec.forensics_verdict === 'string'
          ? rec.forensics_verdict
          : '';
    if (!FOLLOW_UP_RECONCILABLE_VERDICTS.has(rawVerdict.trim().toUpperCase())) {
      continue;
    }

    const extractedAmountVnd = extractValidReceiptAmountVnd(rec);
    if (extractedAmountVnd === null || extractedAmountVnd <= 0) {
      continue;
    }

    const isNewer =
      !best ||
      (entry.createdAtMs !== null &&
        best.createdAtMs !== null &&
        entry.createdAtMs > best.createdAtMs) ||
      ((entry.createdAtMs === null ||
        best.createdAtMs === null ||
        entry.createdAtMs === best.createdAtMs) &&
        entry.order > best.order);

    if (isNewer) {
      best = {
        candidate: {
          attachmentId,
          attachmentRecord: rec,
          extractedAmountVnd,
        },
        order: entry.order,
        createdAtMs: entry.createdAtMs,
      };
    }
  }

  return best ? best.candidate : null;
}

function buildFollowUpReceiptExtraction(
  att: Record<string, unknown>,
  candidateOrderCode: string,
  extractedAmountVnd: number,
): ReceiptSemanticExtraction {
  const rawExtraction = asRecord(att.receiptExtraction) ?? asRecord(att.receipt_extraction);
  const rawOcr = asRecord(att.ocrExtracted) ?? asRecord(att.ocr_extracted);
  const parsedExisting = rawExtraction
    ? ReceiptSemanticExtractionSchema.safeParse(rawExtraction)
    : null;
  const existing = parsedExisting?.success ? parsedExisting.data : null;

  const pickString = (primary: unknown, secondary: unknown, maxLen: number): string | null => {
    const raw =
      typeof primary === 'string' && primary.trim().length > 0
        ? primary.trim()
        : typeof secondary === 'string' && secondary.trim().length > 0
          ? secondary.trim()
          : null;
    return raw ? raw.slice(0, maxLen) : null;
  };

  const existingOrderCode =
    normalizeOptionalOrderCode(existing?.extractedOrderCode) ??
    normalizeOptionalOrderCode(rawExtraction?.extractedOrderCode) ??
    normalizeOptionalOrderCode(rawOcr?.detectedOrderCode);

  const rawLast4 = pickString(
    existing?.receiverAccountLast4,
    rawExtraction?.receiverAccountLast4,
    4,
  );
  const receiverAccountLast4 = rawLast4 && /^\d{4}$/.test(rawLast4) ? rawLast4 : null;

  const semanticSignals = existing?.semanticSignals
    ? [...existing.semanticSignals]
    : Array.isArray(rawExtraction?.semanticSignals)
      ? rawExtraction.semanticSignals.filter((s): s is string => typeof s === 'string')
      : [];

  const missingRequiredFields = existing?.missingRequiredFields
    ? existing.missingRequiredFields.filter(
        (f) => f !== ReceiptMissingRequiredField.ORDER_OR_TX_REF,
      )
    : [];

  return {
    isFinancialReceipt: true,
    documentClass: existing?.documentClass ?? ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
    receiptConfidence:
      existing?.receiptConfidence ??
      (typeof rawExtraction?.receiptConfidence === 'number' &&
      Number.isFinite(rawExtraction.receiptConfidence) &&
      rawExtraction.receiptConfidence >= 0 &&
      rawExtraction.receiptConfidence <= 1
        ? rawExtraction.receiptConfidence
        : 0.9),
    semanticSignals,
    extractedAmountVnd,
    amountRawText: pickString(existing?.amountRawText, rawExtraction?.amountRawText, 64),
    currency: existing?.currency ?? 'VND',
    extractedOrderCode: existingOrderCode ?? candidateOrderCode,
    transactionRef: pickString(
      existing?.transactionRef ?? rawExtraction?.transactionRef,
      rawOcr?.detectedTxRef,
      64,
    ),
    bankOrWalletName: pickString(
      existing?.bankOrWalletName ?? rawExtraction?.bankOrWalletName,
      rawOcr?.detectedBankName,
      64,
    ),
    receiverNameHint: pickString(existing?.receiverNameHint, rawExtraction?.receiverNameHint, 120),
    receiverAccountLast4,
    transactionTimestampText: pickString(
      existing?.transactionTimestampText,
      rawExtraction?.transactionTimestampText,
      64,
    ),
    missingRequiredFields,
  };
}

function extractAttachmentCountFromSessionPayload(payload: unknown): number | null {
  const dataObj = extractDataObject(payload);
  if (!dataObj) {
    return null;
  }
  if (Array.isArray(dataObj.attachments)) {
    return dataObj.attachments.length;
  }
  if (typeof dataObj.attachmentCount === 'number' && Number.isFinite(dataObj.attachmentCount)) {
    return Math.max(0, Math.floor(dataObj.attachmentCount));
  }
  const sessionObj = asRecord(dataObj.session);
  if (
    sessionObj &&
    typeof sessionObj.attachmentCount === 'number' &&
    Number.isFinite(sessionObj.attachmentCount)
  ) {
    return Math.max(0, Math.floor(sessionObj.attachmentCount));
  }
  return null;
}

export interface StorefrontChatProofContext {
  config: BffConfig;
  proxy: HttpProxyService;
  redis: BffRedisService;
  logger: Logger;
  realtimeGateway: RealtimeGateway;
  rootRealtimeGateway: RootRealtimeGateway;
  guestOrderTokenService: GuestOrderTokenService;
  receiptCrossCheck: ReceiptErpCrossCheckService;
  abuseGuard: ProgressiveAbuseGuardService;
  orderProofVerification: OrderProofVerificationService;
  customerOrderLegitimacy: CustomerOrderLegitimacyService;
  resolveStorefrontIdentity: (
    req: AuthenticatedRequest,
    body?: unknown,
    query?: Record<string, unknown>,
  ) => Promise<StorefrontIdentityResolution>;
  buildInternalHeaders: (
    user: JwtAccessPayload | null,
    guestSessionId: string,
    clientIp: string,
  ) => Record<string, string>;
  enforceChatRateLimit: (
    req: Request,
    res: Response,
    user: JwtAccessPayload | null,
    guestSessionId: string,
    clientIp: string,
    correlationId: string,
  ) => Promise<boolean>;
  enforceDedicatedRateLimit: (params: {
    req: Request;
    res: Response;
    user: JwtAccessPayload | null;
    guestSessionId: string;
    clientIp: string;
    correlationId: string;
    bucket: string;
    limit: number;
    windowSeconds: number;
    errorMessage: (retryAfterSeconds: number) => string;
  }) => Promise<boolean>;
  sendSafeMcpProxyResponse: (
    res: Response,
    upstream: ProxyResponseResult,
    correlationId: string,
    transform?: (payload: unknown) => unknown,
  ) => void;
}

export async function executeReconcileOrderPayment(
  ctx: StorefrontChatProofContext,
  orderCode: string,
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await ctx.resolveStorefrontIdentity(req);
    const normalizedOrderCode = orderCode.trim().toUpperCase();

    if (!normalizedOrderCode || normalizedOrderCode.length < 4) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đơn hàng không hợp lệ.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    let orderData: Record<string, unknown> | null = null;
    let rmaList: Record<string, unknown>[] | null = null;

    if (user) {
      const customerOrderHeaders: Record<string, string | undefined> = {
        'x-user-id': user.sub,
        'x-user-roles': Role.CUSTOMER,
        'x-actor-roles': Role.CUSTOMER,
        'x-portal-scope': 'STOREFRONT',
        'x-user-email': user.email,
        'x-loyalty-tier': user.loyaltyTier,
        'x-client-ip': clientIp,
        'x-correlation-id': correlationId,
      };
      const orderRes = await ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(normalizedOrderCode)}`,
        req,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: customerOrderHeaders,
      });
      if (!orderRes.ok) {
        res.setHeader('Cache-Control', 'no-store');
        ctx.proxy.sendProxyResponse(res, orderRes, (payload) =>
          stripStorefrontSensitiveFields(payload),
        );
        return;
      }
      orderData = extractDataObject(orderRes.body) ?? {};

      const rmaRes = await ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(normalizedOrderCode)}/rma`,
        req,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: customerOrderHeaders,
      });
      if (rmaRes.ok) {
        const rawRma = (asRecord(rmaRes.body)?.data ?? rmaRes.body) as unknown;
        if (Array.isArray(rawRma)) {
          rmaList = rawRma.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
        } else if (asRecord(rawRma) && Array.isArray(asRecord(rawRma)?.items)) {
          rmaList = (asRecord(rawRma)!.items as unknown[]).filter(
            (item): item is Record<string, unknown> => Boolean(asRecord(item)),
          );
        }
      }
    } else {
      const rawToken = extractGuestOrderToken(req);
      if (!rawToken) {
        res.status(HttpStatus.UNAUTHORIZED).json({
          code: 'GUEST_ORDER_TOKEN_REQUIRED',
          ...createApiErrorResponse(
            ErrorCode.UNAUTHORIZED,
            'Vui lòng xác thực mã OTP đơn hàng trong khung chat để đối soát thanh toán.',
            { reason: 'GUEST_ORDER_TOKEN_REQUIRED' },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }

      const verified = ctx.guestOrderTokenService.verify(rawToken);
      if (!verified) {
        res.status(HttpStatus.UNAUTHORIZED).json({
          code: 'GUEST_ORDER_TOKEN_INVALID',
          ...createApiErrorResponse(
            ErrorCode.UNAUTHORIZED,
            'Phiên xác thực đơn hàng đã hết hạn hoặc không hợp lệ. Vui lòng xác thực lại mã OTP.',
            { reason: 'GUEST_ORDER_TOKEN_INVALID' },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }

      if (
        !timingSafeStringEqual(verified.ord, normalizedOrderCode) ||
        !timingSafeStringEqual(verified.sub, guestSessionId)
      ) {
        res.status(HttpStatus.FORBIDDEN).json({
          code: 'GUEST_ORDER_SCOPE_MISMATCH',
          ...createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Phiên khách vãng lai chỉ được phép đối soát đúng mã đơn hàng đã xác thực OTP.',
            {
              reason: 'GUEST_ORDER_SCOPE_MISMATCH',
              requestedOrderCode: normalizedOrderCode,
            },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }

      // Token verified strictly for (guestSessionId, normalizedOrderCode): fetch order payload internally
      const einvoiceRes = await ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/internal/orders/${encodeURIComponent(normalizedOrderCode)}/einvoice-payload`,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      });
      if (einvoiceRes.ok) {
        orderData = extractDataObject(einvoiceRes.body) ?? {};
      } else {
        const fallbackOrderRes = await ctx.proxy.request({
          method: 'GET',
          url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(normalizedOrderCode)}`,
          correlationId,
          timeoutMs: 10_000,
          extraHeaders: {
            'x-internal-secret': ctx.config.internalServiceSecret,
            'x-actor-roles': Role.ORDER_STAFF,
          },
        });
        if (!fallbackOrderRes.ok) {
          res.status(HttpStatus.NOT_FOUND).json(
            createApiErrorResponse(
              ErrorCode.NOT_FOUND,
              `Không tìm thấy dữ liệu đơn hàng ${normalizedOrderCode}.`,
              undefined,
              { correlationId, service: ctx.config.serviceName },
            ),
          );
          return;
        }
        orderData = extractDataObject(fallbackOrderRes.body) ?? {};
      }
    }

    // Fetch payment status & ledger transactions gracefully (tolerate non-SePay methods)
    const [sepayRes, txRes] = await Promise.all([
      ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.paymentPromoServiceUrl}/v1/payments/sepay/status/${encodeURIComponent(normalizedOrderCode)}`,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
          'x-actor-roles': Role.ORDER_STAFF,
        },
      }),
      ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.paymentPromoServiceUrl}/v1/payments/transactions/${encodeURIComponent(normalizedOrderCode)}`,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      }),
    ]);

    const sepayData = sepayRes.ok ? (extractDataObject(sepayRes.body) ?? {}) : {};
    const txRaw = txRes.ok ? ((asRecord(txRes.body)?.data ?? txRes.body) as unknown) : null;
    const txItems: Record<string, unknown>[] = Array.isArray(txRaw)
      ? txRaw.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
      : asRecord(txRaw) && Array.isArray(asRecord(txRaw)?.items)
        ? (asRecord(txRaw)!.items as unknown[]).filter(
            (item): item is Record<string, unknown> => Boolean(asRecord(item)),
          )
        : [];

    const expectedAmountRaw = Number(
      orderData.grandTotalVnd ??
        orderData.totalAmountVnd ??
        orderData.grand_total_vnd ??
        sepayData.amountVnd ??
        0,
    );
    const expectedAmountVnd =
      Number.isFinite(expectedAmountRaw) && expectedAmountRaw > 0
        ? Math.round(expectedAmountRaw)
        : 0;

    const chargeTxs = txItems.filter(
      (tx) => String(tx.txType ?? tx.tx_type ?? 'CHARGE').toUpperCase() === 'CHARGE',
    );
    const settledChargeSum = chargeTxs.reduce((sum, tx) => {
      const st = String(tx.status ?? '').toUpperCase();
      if (st === 'SUCCEEDED' || st === 'LATE_SUCCEEDED' || st === 'REFUNDED') {
        const amt = Number(tx.amountVnd ?? tx.amount_vnd ?? 0);
        return sum + (Number.isFinite(amt) && amt > 0 ? Math.round(amt) : 0);
      }
      return sum;
    }, 0);

    const paidAmountVnd =
      settledChargeSum > 0
        ? settledChargeSum
        : sepayData.paid === true
          ? Math.max(0, Math.round(Number(sepayData.amountVnd ?? expectedAmountVnd) || 0))
          : 0;

    const discrepancyVnd = paidAmountVnd - expectedAmountVnd;
    const orderStatus = String(orderData.status ?? orderData.orderStatus ?? 'UNKNOWN').toUpperCase();
    const paymentMethodRaw =
      orderData.paymentMethod ?? orderData.payment_method ?? sepayData.provider ?? null;
    const paymentMethod =
      typeof paymentMethodRaw === 'string' && paymentMethodRaw.trim()
        ? paymentMethodRaw.trim().toUpperCase()
        : null;

    const latestChargeStatus =
      chargeTxs.length > 0 ? String(chargeTxs[0].status ?? '').toUpperCase() : null;
    const paymentStatus = String(
      sepayData.status ??
        latestChargeStatus ??
        (paidAmountVnd > 0 ? 'SUCCEEDED' : 'UNPAID'),
    ).toUpperCase();

    const isLatePaymentNeedsRefund =
      orderStatus === 'LATE_PAYMENT_NEEDS_REFUND' || paymentStatus === 'LATE_SUCCEEDED';
    const sepaySyncedNow = Boolean(sepayData.sepaySyncedNow);

    const rmaSummary = rmaList
      ? {
          count: rmaList.length,
          latestStatus:
            rmaList.length > 0 && typeof rmaList[0]?.status === 'string'
              ? String(rmaList[0].status)
              : null,
        }
      : null;

    let recommendedAction = 'AWAIT_PAYMENT_OR_UPLOAD_RECEIPT';
    if (isLatePaymentNeedsRefund) {
      recommendedAction = 'ESCALATE_REFUND_REVIEW';
    } else if (expectedAmountVnd > 0 && paidAmountVnd > expectedAmountVnd) {
      recommendedAction = 'ESCALATE_OVERPAYMENT_REFUND';
    } else if (paidAmountVnd > 0 && paidAmountVnd < expectedAmountVnd) {
      recommendedAction = 'REQUEST_REMAINING_TRANSFER_OR_ESCALATE';
    } else if (expectedAmountVnd > 0 && paidAmountVnd === expectedAmountVnd) {
      recommendedAction = 'PAYMENT_CONFIRMED_NO_ACTION';
    } else if (paymentMethod === 'COD') {
      recommendedAction = 'COD_PAY_ON_DELIVERY';
    }

    const reconciliation: OrderPaymentReconciliation = {
      orderCode: normalizedOrderCode,
      orderStatus,
      paymentMethod,
      paymentStatus,
      expectedAmountVnd,
      paidAmountVnd,
      discrepancyVnd,
      isLatePaymentNeedsRefund,
      sepaySyncedNow,
      rmaSummary,
      recommendedAction,
    };

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      stripStorefrontSensitiveFields(
        createApiResponse(reconciliation, {
          correlationId,
          service: ctx.config.serviceName,
        }),
      ),
    );
}

export async function processUploadSessionAttachment(
  ctx: StorefrontChatProofContext,
  params: {
  trimmedId: string;
  actorKey: string;
  correlationId: string;
  clientIp: string;
  user: JwtAccessPayload | null;
  guestSessionId: string;
  req: AuthenticatedRequest;
  res: Response;
}): Promise<void> {
  const { trimmedId, actorKey, correlationId, clientIp, user, guestSessionId, req, res } =
    params;

  // Dedicated tighter attachment bucket: 5 req / 60s per user/guest
  const attachRateAllowed = await ctx.enforceDedicatedRateLimit({
    req,
    res,
    user,
    guestSessionId,
    clientIp,
    correlationId,
    bucket: 'storefront_chat_attachments',
    limit: STOREFRONT_CHAT_ATTACHMENT_RATE_LIMIT,
    windowSeconds: STOREFRONT_CHAT_ATTACHMENT_RATE_WINDOW_SECONDS,
    errorMessage: (retryAfter) =>
      `Bạn đang tải ảnh đính kèm quá nhanh (giới hạn ${STOREFRONT_CHAT_ATTACHMENT_RATE_LIMIT} ảnh/phút). Vui lòng thử lại sau ${retryAfter} giây.`,
  });
  if (!attachRateAllowed) return;

  const allowed = await ctx.enforceChatRateLimit(
    req,
    res,
    user,
    guestSessionId,
    clientIp,
    correlationId,
  );
  if (!allowed) return;

  if (!trimmedId) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Mã phiên trò chuyện không hợp lệ.',
        undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const contentType = String(req.headers['content-type'] ?? 'application/json');
  const lowerContentType = contentType.toLowerCase();

  let fileBuffer: Buffer | null = null;
  let fileName = `chat-attachment-${randomUUID().slice(0, 8)}.jpg`;
  let rawAttachmentType = 'AUTO';
  let rawOrderCode: string | undefined;
  let rawCaption: string | undefined;
  let rawComplaintCategory: string | undefined;

  if (lowerContentType.includes('multipart/form-data')) {
    let rawBody: Buffer;
    try {
      rawBody = await collectRawRequestBody(req, MAX_CHAT_MULTIPART_BYTES);
    } catch (err) {
      if (isPayloadTooLargeError(err)) {
        res.status(HttpStatus.PAYLOAD_TOO_LARGE).json({
          code: 'PAYLOAD_TOO_LARGE',
          ...createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Ảnh đính kèm vượt quá giới hạn tối đa 5MB.',
            { reason: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_CHAT_ATTACHMENT_BYTES },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }
      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'UPLOAD_STREAM_ABORTED',
        ...createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Kết nối tải ảnh bị gián đoạn trước khi hoàn tất. Vui lòng thử lại.',
          { reason: 'UPLOAD_STREAM_ABORTED' },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }
    const parsedMultipart = parseMultipartUpload(rawBody, contentType);
    if (!parsedMultipart.file || parsedMultipart.file.buffer.length === 0) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Không tìm thấy tệp ảnh hợp lệ trong yêu cầu multipart/form-data.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }
    fileBuffer = parsedMultipart.file.buffer;
    fileName = parsedMultipart.file.fileName || fileName;
    rawAttachmentType = parsedMultipart.fields.attachmentType || rawAttachmentType;
    rawOrderCode = parsedMultipart.fields.orderCode || undefined;
    rawCaption = parsedMultipart.fields.caption || undefined;
    rawComplaintCategory = parsedMultipart.fields.complaintCategory || undefined;
  } else {
    const bodyRec = asRecord(req.body) ?? {};
    const rawB64 =
      typeof bodyRec.fileBase64 === 'string'
        ? bodyRec.fileBase64
        : typeof bodyRec.imageBase64 === 'string'
          ? bodyRec.imageBase64
          : typeof bodyRec.dataUrl === 'string'
            ? bodyRec.dataUrl
            : '';
    if (!rawB64.trim()) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng tải ảnh dạng multipart/form-data (trường "file") hoặc JSON kèm "fileBase64".',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }
    fileBuffer = decodeBase64Payload(rawB64);
    if (typeof bodyRec.fileName === 'string' && bodyRec.fileName.trim()) {
      fileName = bodyRec.fileName.trim();
    }
    if (typeof bodyRec.attachmentType === 'string' && bodyRec.attachmentType.trim()) {
      rawAttachmentType = bodyRec.attachmentType.trim();
    }
    if (typeof bodyRec.orderCode === 'string' && bodyRec.orderCode.trim()) {
      rawOrderCode = bodyRec.orderCode.trim();
    }
    if (typeof bodyRec.caption === 'string' && bodyRec.caption.trim()) {
      rawCaption = bodyRec.caption.trim();
    }
    if (typeof bodyRec.complaintCategory === 'string' && bodyRec.complaintCategory.trim()) {
      rawComplaintCategory = bodyRec.complaintCategory.trim();
    }
  }

  if (!fileBuffer || fileBuffer.length === 0) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Tệp ảnh đính kèm rỗng.',
        undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  if (fileBuffer.length > MAX_CHAT_ATTACHMENT_BYTES) {
    res.status(HttpStatus.PAYLOAD_TOO_LARGE).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Ảnh đính kèm vượt quá giới hạn tối đa 5MB.',
        { sizeBytes: fileBuffer.length, maxBytes: MAX_CHAT_ATTACHMENT_BYTES },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  // Strict Magic Bytes verification (JPEG / PNG / WebP ONLY)
  const detected = detectImageMagicBytes(fileBuffer);
  if (!detected.valid) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.INVALID_MAGIC_BYTES,
        'Tệp đính kèm không hợp lệ: chữ ký nhị phân (Magic Bytes) không khớp JPEG, PNG hoặc WebP thực.',
        { reason: 'INVALID_MAGIC_BYTES' },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const parsedType = ChatAttachmentTypeSchema.safeParse(rawAttachmentType.trim().toUpperCase());
  if (!parsedType.success) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Loại ảnh đính kèm phải là AUTO, BANK_RECEIPT hoặc DAMAGE_PROOF.',
        { issues: parsedType.error.issues },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }
  const attachmentType = parsedType.data;
  const parsedComplaintCat = rawComplaintCategory
    ? ChatComplaintCategorySchema.safeParse(rawComplaintCategory.trim().toUpperCase())
    : null;
  const complaintCategory: ChatComplaintCategory | undefined = parsedComplaintCat?.success
    ? parsedComplaintCat.data
    : undefined;
  let orderCode = rawOrderCode ? rawOrderCode.trim().toUpperCase() : undefined;
  const caption = rawCaption ? rawCaption.trim().slice(0, 500) : undefined;

  // For Guest uploads, verify scoped guest order token:
  // - BANK_RECEIPT requires a valid token scoped to (guestSessionId, sessionId, orderCode).
  // - DAMAGE_PROOF allows upload without token, but silent ERP lookup is ONLY allowed
  //   when a valid scoped token matches the requested orderCode (prevents order total IDOR).
  if (!user) {
    const rawToken = extractGuestOrderToken(req);
    if (attachmentType === 'BANK_RECEIPT') {
      const verifiedToken = ctx.guestOrderTokenService.verify(rawToken, {
        guestSessionId,
        sessionId: trimmedId,
        ...(orderCode ? { orderCode } : {}),
      });
      if (!verifiedToken) {
        res.status(HttpStatus.FORBIDDEN).json({
          code: 'GUEST_ORDER_SCOPE_MISMATCH',
          ...createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Vui lòng xác thực OTP đơn hàng trong khung chat trước khi tải lên biên lai chuyển khoản.',
            { reason: 'GUEST_ORDER_SCOPE_MISMATCH' },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }
      if (!orderCode) {
        orderCode = verifiedToken.ord;
      }
    }
  }

  // 0. Pre-auth session existence & ownership verification BEFORE invoking CPU OCR or writing MinIO
  const accessQs = buildCanonicalQueryString({
    ...(user ? { userId: user.sub } : {}),
    guestSessionId,
  });
  const accessRes = await ctx.proxy.request({
    method: 'GET',
    url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(trimmedId)}/access-check${accessQs ? `?${accessQs}` : ''}`,
    req: user ? req : undefined,
    correlationId,
    timeoutMs: 5_000,
    extraHeaders: ctx.buildInternalHeaders(user, guestSessionId, clientIp),
  });

  if (!accessRes.ok) {
    res.setHeader('Cache-Control', 'no-store');
    if (accessRes.status === HttpStatus.NOT_FOUND) {
      res.status(HttpStatus.NOT_FOUND).json(
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Không tìm thấy phiên trò chuyện.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }
    if (
      accessRes.status === HttpStatus.FORBIDDEN ||
      accessRes.status === HttpStatus.UNAUTHORIZED
    ) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền tải ảnh đính kèm lên phiên trò chuyện này.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }
    ctx.sendSafeMcpProxyResponse(res, accessRes, correlationId, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
    return;
  }

  const accessData = extractDataObject(accessRes.body);
  if (!accessData || accessData.exists === false) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.NOT_FOUND).json(
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        'Không tìm thấy phiên trò chuyện.',
        undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const isSessionOwner = accessData.authorized === true || accessData.allowed === true;
  const accessChannel =
    typeof accessData.channel === 'string' && accessData.channel.trim()
      ? accessData.channel.trim().toUpperCase()
      : null;
  if (!isSessionOwner || (accessChannel && accessChannel !== ChatChannel.STOREFRONT)) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.FORBIDDEN).json(
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền tải ảnh đính kèm lên phiên trò chuyện này.',
        undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  // 0b. Enforce max 6 attachments per session BEFORE invoking CPU OCR!
  let existingAttachmentCount: number | null =
    typeof accessData.attachmentCount === 'number' && Number.isFinite(accessData.attachmentCount)
      ? Math.max(0, Math.floor(accessData.attachmentCount))
      : typeof accessData.attachmentsCount === 'number' &&
          Number.isFinite(accessData.attachmentsCount)
        ? Math.max(0, Math.floor(accessData.attachmentsCount))
        : null;
  if (existingAttachmentCount === null) {
    const sessionDetailRes = await ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}${accessQs ? `?${accessQs}` : ''}`,
      req: user ? req : undefined,
      correlationId,
      timeoutMs: 4_000,
      extraHeaders: ctx.buildInternalHeaders(user, guestSessionId, clientIp),
    });
    if (sessionDetailRes.ok) {
      existingAttachmentCount = extractAttachmentCountFromSessionPayload(sessionDetailRes.body);
    }
  }
  if (
    existingAttachmentCount !== null &&
    existingAttachmentCount >= MAX_CHAT_ATTACHMENTS_PER_SESSION
  ) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.BAD_REQUEST).json({
      code: 'MAX_SESSION_ATTACHMENTS_EXCEEDED',
      ...createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        `Phiên trò chuyện đã đạt giới hạn tối đa ${MAX_CHAT_ATTACHMENTS_PER_SESSION} ảnh đính kèm. Vui lòng chờ chuyên viên kiểm tra các ảnh đã gửi.`,
        {
          reason: 'MAX_SESSION_ATTACHMENTS_EXCEEDED',
          maxAttachments: MAX_CHAT_ATTACHMENTS_PER_SESSION,
          currentCount: existingAttachmentCount,
        },
        { correlationId, service: ctx.config.serviceName },
      ),
    });
    return;
  }

  const attachmentId = randomUUID();
  const safeSessionId = trimmedId.replace(/[^A-Za-z0-9._-]/g, '_');
  const storeObjectKey = `chat-receipts/${safeSessionId}/${attachmentId}.png`;
  const storeOriginalObjectKey = `chat-proofs/original/${safeSessionId}/${attachmentId}.webp`;

  // 0c. DB-First Customer Order Legitimacy Pre-Check STRICTLY BEFORE media-pipeline & CPU OCR!
  const priorUploadAbuseSnapshot = await ctx.abuseGuard.getSnapshot(actorKey, trimmedId);
  const rawGuestTokenForAttachment = !user ? extractGuestOrderToken(req) : null;
  const verifiedGuestOrderForAttachment =
    rawGuestTokenForAttachment && !user
      ? ctx.guestOrderTokenService.verify(rawGuestTokenForAttachment, {
          guestSessionId,
          sessionId: trimmedId,
        })
      : null;
  const captionRefsForLegitimacy =
    caption || orderCode
      ? extractPurchaseReferences([caption, orderCode].filter(Boolean).join(' '))
      : null;

  let customerOrderProfile: CustomerOrderProfile | null =
    await ctx.customerOrderLegitimacy.evaluate({
      user,
      verifiedGuestOrder: verifiedGuestOrderForAttachment,
      action: 'UPLOAD_ATTACHMENT',
      message: caption ?? null,
      complaintCategory,
      candidateOrderCode: orderCode ?? null,
      extractedReferences: captionRefsForLegitimacy,
      existingAbuseSnapshot: priorUploadAbuseSnapshot,
      req,
      clientIp,
      correlationId,
    });

  let pendingFirstLegitimacyStrike = false;
  if (
    customerOrderProfile &&
    isPenalizedLegitimacyVerdict(customerOrderProfile.legitimacyVerdict)
  ) {
    if (priorUploadAbuseSnapshot.strikeCount >= 1) {
      // Repeat 0-order / unowned-order upload AFTER prior WARN:
      // Escalate immediately to UPLOAD_COOLDOWN / SESSION_LOCKED + audit_logs
      // with ZERO calls to media-pipeline (:4003) and ZERO calls to ai-tryon (:4009)!
      const escalatedSnapshot = await ctx.abuseGuard.recordLegitimacyAbuseSignal({
        actorKey,
        sessionId: trimmedId,
        verdict: customerOrderProfile.legitimacyVerdict,
        action: 'UPLOAD_ATTACHMENT',
        reasonCode: customerOrderProfile.legitimacyReasonCode,
        correlationId,
      });
      const blockedProfile: CustomerOrderProfile = {
        ...customerOrderProfile,
        legitimacyVerdict: CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD,
        recommendedAction: CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN,
      };
      throw ctx.abuseGuard.buildRestrictionHttpException(
        escalatedSnapshot,
        'UPLOAD_ATTACHMENT',
        {
          legitimacyVerdict: blockedProfile.legitimacyVerdict,
          customerOrderProfile: blockedProfile,
        },
      );
    }
    pendingFirstLegitimacyStrike = true;
  }

  // 1A. Media Pipeline pre-sanitization (sharp EXIF/GPS strip + multi-angle QR + Gaussian blur — STRICT FAIL-CLOSED)
  let sanitizedBuffer: Buffer | null = null;
  let mimeForForensics: string = detected.mimeType;
  let mediaPiiRedacted = false;
  let mediaImageCategory: ChatImageProofCategory | null = null;
  let mediaRotationDeg = 0;
  let mediaQrPayloads: string[] = [];
  let mediaReceiptVerifyTokens: string[] = [];
  let mediaExtractedOrderCodes: string[] = [];
  let mediaExtractedReceiptNumbers: string[] = [];
  let mediaRedactedRegions: string[] = [];

  try {
    const sanitizeRes = await ctx.proxy.request({
      method: 'POST',
      url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/chat-sanitize`,
      body: {
        imageBase64: fileBuffer.toString('base64'),
        fileName,
        mimeType: detected.mimeType,
      },
      correlationId,
      timeoutMs: MEDIA_SANITIZE_TIMEOUT_MS,
      extraHeaders: {
        'x-internal-secret': ctx.config.internalServiceSecret,
      },
    });
    if (sanitizeRes.ok) {
      const sanitizeData = extractDataObject(sanitizeRes.body) ?? {};
      const rawSanitizedB64 =
        typeof sanitizeData.sanitizedImageBase64 === 'string' &&
        sanitizeData.sanitizedImageBase64.trim().length > 0
          ? sanitizeData.sanitizedImageBase64.trim()
          : null;
      if (rawSanitizedB64) {
        const decodedSanitized = decodeBase64Payload(rawSanitizedB64);
        if (decodedSanitized.length >= 12) {
          sanitizedBuffer = decodedSanitized;
          mimeForForensics =
            typeof sanitizeData.mimeType === 'string' && sanitizeData.mimeType.trim()
              ? sanitizeData.mimeType.trim()
              : 'image/png';
        }
      }
      if (sanitizeData.piiRedacted === true) {
        mediaPiiRedacted = true;
      }
      const parsedMediaCat =
        typeof sanitizeData.imageCategory === 'string'
          ? ChatImageProofCategorySchema.safeParse(sanitizeData.imageCategory.trim().toUpperCase())
          : null;
      if (parsedMediaCat?.success) {
        mediaImageCategory = parsedMediaCat.data;
      }
      if (
        typeof sanitizeData.detectedRotationDeg === 'number' &&
        Number.isFinite(sanitizeData.detectedRotationDeg)
      ) {
        mediaRotationDeg = Math.round(sanitizeData.detectedRotationDeg);
      }
      if (Array.isArray(sanitizeData.detectedQrPayloads)) {
        mediaQrPayloads = filterSafeQrPayloads(sanitizeData.detectedQrPayloads);
      }
      if (Array.isArray(sanitizeData.receiptVerifyTokens)) {
        mediaReceiptVerifyTokens = sanitizeData.receiptVerifyTokens
          .filter((t): t is string => typeof t === 'string' && t.trim().length >= 8)
          .map((t) => t.trim());
      }
      if (Array.isArray(sanitizeData.extractedOrderCodes)) {
        mediaExtractedOrderCodes = sanitizeData.extractedOrderCodes
          .filter((c): c is string => typeof c === 'string' && c.trim().length >= 4)
          .map((c) => c.trim().toUpperCase());
      }
      if (Array.isArray(sanitizeData.extractedReceiptNumbers)) {
        mediaExtractedReceiptNumbers = sanitizeData.extractedReceiptNumbers
          .filter((r): r is string => typeof r === 'string' && r.trim().length >= 4)
          .map((r) => r.trim().toUpperCase());
      }
      if (Array.isArray(sanitizeData.redactedRegions)) {
        mediaRedactedRegions = sanitizeData.redactedRegions
          .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
          .map((r) => r.trim());
      }
    }
  } catch (sanitizeErr) {
    ctx.logger.warn(
      {
        sessionId: trimmedId,
        correlationId,
        err: sanitizeErr instanceof Error ? sanitizeErr.message : String(sanitizeErr),
      },
      'media-pipeline chat-sanitize unavailable; blocking unsanitized attachment persistence fail-closed',
    );
  }

  if (!sanitizedBuffer) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
      createApiErrorResponse(
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        FRIENDLY_IMAGE_BUSY_ERROR_VI,
        {
          reason: 'MEDIA_PII_SANITIZE_UNAVAILABLE',
          ...(customerOrderProfile
            ? {
                customerOrderProfile,
                legitimacyVerdict: customerOrderProfile.legitimacyVerdict,
              }
            : {}),
        },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const bufferForForensics: Buffer = sanitizedBuffer;

  // 1B. CPU-only Forensics & Visual PII Redaction on ai-tryon:4009
  let forensicsRes: ProxyResponseResult | null = null;
  let forensicsError: unknown = null;
  try {
    forensicsRes = await ctx.proxy.request({
      method: 'POST',
      url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/receipt`,
      body: {
        fileBase64: bufferForForensics.toString('base64'),
        fileName,
        mimeType: mimeForForensics,
        attachmentType,
        storeObjectKey,
        storeOriginalObjectKey,
      },
      correlationId,
      timeoutMs: AI_TRYON_FORENSICS_TIMEOUT_MS,
      extraHeaders: {
        'x-internal-secret': ctx.config.internalServiceSecret,
      },
    });
  } catch (forensicsErr) {
    forensicsError = forensicsErr;
    ctx.logger.warn(
      {
        sessionId: trimmedId,
        correlationId,
        err: forensicsErr instanceof Error ? forensicsErr.message : String(forensicsErr),
      },
      'ai-tryon forensics threw an error; evaluating PII-safe and DB-first graceful fallback',
    );
  }

  let aiTryonFallbackOffline = false;
  let forensicsData: Record<string, unknown>;
  if (!forensicsRes || !forensicsRes.ok) {
    if (
      mediaImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD &&
      mediaPiiRedacted
    ) {
      forensicsData = {
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: storeObjectKey,
        mimeType: mimeForForensics,
        byteSize: bufferForForensics.length,
        phashHex: sha256Hex(bufferForForensics.toString('base64')).slice(0, 16),
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.FALLBACK_OFFLINE,
        ocrExtracted: {
          detectedAmountVnd: null,
          detectedOrderCode: null,
          detectedBankName: null,
          detectedTxRef: null,
          maskedAccountHints: [],
        },
        redactedBoxCount: Math.max(1, mediaRedactedRegions.length),
        forensicsVerdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
        imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
        piiRedacted: true,
        redactedRegions:
          mediaRedactedRegions.length > 0 ? mediaRedactedRegions : ['QR_ID', 'CARD_SURFACE'],
        detectedRotationDeg: mediaRotationDeg,
        detectedQrPayloads:
          mediaQrPayloads.length > 0 ? mediaQrPayloads : ['VIETNAM_CCCD_QR_REDACTED'],
      };
    } else if (
      user &&
      customerOrderProfile &&
      customerOrderProfile.totalOrders >= 1 &&
      isTransientForensicsFailure(forensicsRes, forensicsError)
    ) {
      // Graceful Fallback for authenticated customers with real orders (T2):
      // NEVER return raw HTTP 504 English timeout! Preserve customerOrderProfile so MCP
      // replies warmly in Vietnamese and offers 1-3 real recent orders for 1-tap selection.
      aiTryonFallbackOffline = true;
      if (
        customerOrderProfile.legitimacyVerdict !==
        CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER
      ) {
        customerOrderProfile = {
          ...customerOrderProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
          recommendedAction: CustomerOrderProfileRecommendedAction.SUGGEST_PICK_EXISTING_ORDER,
        };
      }
      forensicsData = {
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: storeObjectKey,
        mimeType: mimeForForensics,
        byteSize: bufferForForensics.length,
        phashHex: sha256Hex(bufferForForensics.toString('base64')).slice(0, 16),
        exifSuspicious: false,
        exifFlags: ['OCR_OFFLINE_FALLBACK'],
        ocrMode: ReceiptOcrMode.FALLBACK_OFFLINE,
        ocrExtracted: {
          detectedAmountVnd: null,
          detectedOrderCode: orderCode ?? null,
          detectedBankName: null,
          detectedTxRef: null,
          maskedAccountHints: [],
        },
        redactedBoxCount: mediaPiiRedacted ? Math.max(1, mediaRedactedRegions.length) : 0,
        forensicsVerdict: ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
        imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
        piiRedacted: mediaPiiRedacted,
        redactedRegions: mediaRedactedRegions,
        detectedRotationDeg: mediaRotationDeg,
        detectedQrPayloads: mediaQrPayloads,
      };
    } else {
      res.setHeader('Cache-Control', 'no-store');
      if (isUpstreamTimeoutFailure(forensicsRes, forensicsError)) {
        res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
          createApiErrorResponse(
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            FRIENDLY_IMAGE_BUSY_ERROR_VI,
            {
              reason: 'IMAGE_FORENSICS_TIMEOUT',
              ...(customerOrderProfile
                ? {
                    customerOrderProfile,
                    legitimacyVerdict: customerOrderProfile.legitimacyVerdict,
                  }
                : {}),
            },
            { correlationId, service: ctx.config.serviceName },
          ),
        );
      } else if (forensicsRes) {
        if (forensicsRes.status >= 500 || forensicsRes.status === 0) {
          res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
            createApiErrorResponse(
              ErrorCode.DEPENDENCY_UNAVAILABLE,
              FRIENDLY_IMAGE_BUSY_ERROR_VI,
              { reason: 'IMAGE_FORENSICS_UNAVAILABLE' },
              { correlationId, service: ctx.config.serviceName },
            ),
          );
        } else {
          ctx.proxy.sendProxyResponse(res, forensicsRes, (payload) =>
            stripStorefrontSensitiveFields(payload),
          );
        }
      } else {
        res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
          createApiErrorResponse(
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            FRIENDLY_IMAGE_BUSY_ERROR_VI,
            { reason: 'IMAGE_FORENSICS_UNAVAILABLE' },
            { correlationId, service: ctx.config.serviceName },
          ),
        );
      }
      return;
    }
  } else {
    forensicsData = extractDataObject(forensicsRes.body) ?? {};
  }

  let storedObjectKey =
    typeof forensicsData.minioObjectKey === 'string' && forensicsData.minioObjectKey.trim()
      ? forensicsData.minioObjectKey.trim()
      : storeObjectKey;
  const forensicsQualityIssue =
    forensicsData.qualityIssue === 'BLURRY' ||
    forensicsData.qualityIssue === 'TOO_DARK' ||
    forensicsData.qualityIssue === 'BLANK'
      ? forensicsData.qualityIssue
      : null;
  const forensicsQualityScore =
    typeof forensicsData.qualityScore === 'number' && Number.isFinite(forensicsData.qualityScore)
      ? forensicsData.qualityScore
      : null;
  const rawVerdictFromAi =
    typeof forensicsData.forensicsVerdict === 'string' && forensicsData.forensicsVerdict.trim()
      ? forensicsData.forensicsVerdict.trim().toUpperCase()
      : undefined;
  const parsedVerdictFromAi = rawVerdictFromAi
    ? ReceiptForensicsVerdictSchema.safeParse(rawVerdictFromAi)
    : null;
  const forensicsVerdictFromAi = parsedVerdictFromAi?.success
    ? parsedVerdictFromAi.data
    : undefined;

  const rawAiCategory =
    typeof forensicsData.imageCategory === 'string' && forensicsData.imageCategory.trim()
      ? forensicsData.imageCategory.trim().toUpperCase()
      : undefined;
  const parsedAiCategory = rawAiCategory
    ? ChatImageProofCategorySchema.safeParse(rawAiCategory)
    : null;
  const aiImageCategory: ChatImageProofCategory | null = parsedAiCategory?.success
    ? parsedAiCategory.data
    : null;

  // Security fail-safe: once either media-pipeline or ai-tryon detects SENSITIVE_ID_CARD, never downgrade!
  let effectiveImageCategory: ChatImageProofCategory | undefined =
    mediaImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    aiImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    forensicsVerdictFromAi === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED
      ? ChatImageProofCategory.SENSITIVE_ID_CARD
      : (aiImageCategory ?? mediaImageCategory ?? undefined);

  let isSensitiveIdCard =
    effectiveImageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD;

  const rawOriginalKeyCandidate =
    (typeof forensicsData.originalPrivateObjectKey === 'string' &&
      forensicsData.originalPrivateObjectKey.trim()) ||
    (typeof forensicsData.original_private_object_key === 'string' &&
      forensicsData.original_private_object_key.trim()) ||
    null;

  // 1C. Dual-Tier `atelier-documents` Proof Storage via media-pipeline (:4003 POST /internal/media/chat-dual-store)
  let dualStoreSucceeded = false;
  let dualStoreRedactedBucket: string | null = null;
  let dualStoreOriginalBucket: string | null = null;
  let dualStoreOriginalKey: string | null = null;

  try {
    const shouldStoreOriginalInMedia =
      !isSensitiveIdCard &&
      effectiveImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF;
    const preferredOrigKeyForDualStore = shouldStoreOriginalInMedia
      ? (rawOriginalKeyCandidate &&
        SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(rawOriginalKeyCandidate)
          ? rawOriginalKeyCandidate
          : storeOriginalObjectKey)
      : null;

    const dualStoreRes = await ctx.proxy.request({
      method: 'POST',
      url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/chat-dual-store`,
      body: {
        imageBase64: shouldStoreOriginalInMedia
          ? fileBuffer.toString('base64')
          : bufferForForensics.toString('base64'),
        redactedImageBase64: bufferForForensics.toString('base64'),
        fileName,
        mimeType: detected.mimeType,
        sessionId: trimmedId,
        attachmentId,
        orderCode: orderCode ?? null,
        imageCategoryHint: effectiveImageCategory ?? null,
        storeDualOriginal: shouldStoreOriginalInMedia,
        storeObjectKey: storedObjectKey,
        ...(preferredOrigKeyForDualStore
          ? { storeOriginalObjectKey: preferredOrigKeyForDualStore }
          : {}),
        redactedRegions: [
          ...mediaRedactedRegions,
          ...(Array.isArray(forensicsData.redactedRegions)
            ? forensicsData.redactedRegions.map(String)
            : []),
        ],
      },
      correlationId,
      timeoutMs: MEDIA_SANITIZE_TIMEOUT_MS,
      extraHeaders: {
        'x-internal-secret': ctx.config.internalServiceSecret,
      },
    });

    if (dualStoreRes.ok) {
      const parsedDualStore = DualTierChatProofStoreResponseSchema.safeParse(
        extractDataObject(dualStoreRes.body) ?? {},
      );
      if (parsedDualStore.success) {
        dualStoreSucceeded = true;
        const ds = parsedDualStore.data;
        if (ds.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD) {
          isSensitiveIdCard = true;
          effectiveImageCategory = ChatImageProofCategory.SENSITIVE_ID_CARD;
        } else if (!effectiveImageCategory) {
          effectiveImageCategory = ds.imageCategory;
        }
        if (ds.piiRedacted) {
          mediaPiiRedacted = true;
        }
        if (ds.detectedRotationDeg !== 0 && mediaRotationDeg === 0) {
          mediaRotationDeg = ds.detectedRotationDeg;
        }
        ds.redactedRegions.forEach((r) => addUniqueString(mediaRedactedRegions, r));
        filterSafeQrPayloads(ds.detectedQrPayloads).forEach((q) =>
          addUniqueString(mediaQrPayloads, q),
        );
        ds.receiptVerifyTokens.forEach((t) => addUniqueString(mediaReceiptVerifyTokens, t));
        ds.extractedOrderCodes.forEach((c) =>
          addUniqueString(mediaExtractedOrderCodes, c.toUpperCase()),
        );
        ds.extractedReceiptNumbers.forEach((r) =>
          addUniqueString(mediaExtractedReceiptNumbers, r.toUpperCase()),
        );
        if (SAFE_CHAT_RECEIPT_OBJECT_KEY_RE.test(ds.redactedObjectKey)) {
          storedObjectKey = ds.redactedObjectKey;
          dualStoreRedactedBucket = ds.redactedBucket;
        }
        if (
          !isSensitiveIdCard &&
          ds.originalPrivateObjectKey &&
          SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(ds.originalPrivateObjectKey)
        ) {
          dualStoreOriginalKey = ds.originalPrivateObjectKey;
          dualStoreOriginalBucket =
            ds.originalPrivateBucket || CHAT_PRIVATE_DOCUMENTS_BUCKET;
        }
      }
    }
  } catch (dualStoreErr) {
    ctx.logger.warn(
      {
        sessionId: trimmedId,
        correlationId,
        err: dualStoreErr instanceof Error ? dualStoreErr.message : String(dualStoreErr),
      },
      'media-pipeline chat-dual-store unavailable; falling back to forensics storage metadata',
    );
  }

  // Hard Ethical & Privacy Rule: SENSITIVE_ID_CARD MUST NEVER store an original unredacted copy!
  if (
    isSensitiveIdCard &&
    rawOriginalKeyCandidate &&
    SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(rawOriginalKeyCandidate)
  ) {
    void ctx.proxy
      .request({
        method: 'DELETE',
        url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/original-proof-object?key=${encodeURIComponent(rawOriginalKeyCandidate)}`,
        correlationId,
        timeoutMs: 6_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      })
      .catch(() => undefined);
    void ctx.proxy
      .request({
        method: 'DELETE',
        url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(CHAT_PRIVATE_DOCUMENTS_BUCKET)}&objectKey=${encodeURIComponent(rawOriginalKeyCandidate)}`,
        correlationId,
        timeoutMs: 6_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      })
      .catch(() => undefined);
  }

  const effectiveOriginalKeyCandidate = dualStoreOriginalKey ?? rawOriginalKeyCandidate;
  const storedOriginalObjectKey: string | null =
    !isSensitiveIdCard &&
    effectiveImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
    effectiveOriginalKeyCandidate &&
    SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(effectiveOriginalKeyCandidate)
      ? effectiveOriginalKeyCandidate
      : null;
  const storedOriginalBucket: string | null = storedOriginalObjectKey
    ? dualStoreOriginalBucket ||
      (typeof forensicsData.originalPrivateBucket === 'string' &&
        forensicsData.originalPrivateBucket.trim()) ||
      (typeof forensicsData.original_private_bucket === 'string' &&
        forensicsData.original_private_bucket.trim()) ||
      CHAT_PRIVATE_DOCUMENTS_BUCKET
    : null;

  const effectiveRedactedRegions: string[] = [];
  for (const region of [
    ...mediaRedactedRegions,
    ...(Array.isArray(forensicsData.redactedRegions) ? forensicsData.redactedRegions : []),
  ]) {
    addUniqueString(effectiveRedactedRegions, region);
  }

  const effectiveRedactedFields: string[] = [];
  for (const field of [
    ...(Array.isArray(forensicsData.redactedFields) ? forensicsData.redactedFields : []),
    ...(Array.isArray(forensicsData.redacted_fields) ? forensicsData.redacted_fields : []),
    ...effectiveRedactedRegions,
  ]) {
    addUniqueString(effectiveRedactedFields, field);
  }

  const effectivePiiRedacted: boolean =
    mediaPiiRedacted ||
    forensicsData.piiRedacted === true ||
    effectiveRedactedRegions.length > 0 ||
    Number(forensicsData.redactedBoxCount ?? 0) > 0;

  const effectiveRotationDeg: number =
    typeof forensicsData.detectedRotationDeg === 'number' &&
    Number.isFinite(forensicsData.detectedRotationDeg) &&
    forensicsData.detectedRotationDeg !== 0
      ? Math.round(forensicsData.detectedRotationDeg)
      : mediaRotationDeg;

  const effectiveQrPayloads: string[] = filterSafeQrPayloads([
    ...mediaQrPayloads,
    ...(Array.isArray(forensicsData.detectedQrPayloads) ? forensicsData.detectedQrPayloads : []),
  ]);

  const parsedReceiptExtraction =
    forensicsData.receiptExtraction !== undefined && forensicsData.receiptExtraction !== null
      ? ReceiptSemanticExtractionSchema.safeParse(forensicsData.receiptExtraction)
      : null;
  const receiptExtraction: ReceiptSemanticExtraction | null = parsedReceiptExtraction?.success
    ? parsedReceiptExtraction.data
    : null;

  const parsedAiRefs =
    forensicsData.extractedReferences !== undefined && forensicsData.extractedReferences !== null
      ? ExtractedPurchaseReferencesSchema.safeParse(forensicsData.extractedReferences)
      : null;
  const aiExtractedRefs: ExtractedPurchaseReferences | null = parsedAiRefs?.success
    ? parsedAiRefs.data
    : null;

  const qrBasedRefs =
    !isSensitiveIdCard &&
    (effectiveQrPayloads.length > 0 ||
      mediaReceiptVerifyTokens.length > 0 ||
      mediaExtractedOrderCodes.length > 0 ||
      mediaExtractedReceiptNumbers.length > 0)
      ? extractPurchaseReferences(
          [...mediaExtractedOrderCodes, ...mediaExtractedReceiptNumbers].join(' '),
          [
            ...effectiveQrPayloads,
            ...mediaReceiptVerifyTokens.map((t) => `/bien-lai/${t}`),
          ],
        )
      : null;

  const mergedExtractedReferences: ExtractedPurchaseReferences | null = isSensitiveIdCard
    ? null
    : mergeExtractedPurchaseReferences(aiExtractedRefs, qrBasedRefs);

  const rawOcrExtracted = asRecord(forensicsData.ocrExtracted);
  const legacyAmountVnd =
    typeof rawOcrExtracted?.detectedAmountVnd === 'number' &&
    Number.isFinite(rawOcrExtracted.detectedAmountVnd)
      ? Math.max(0, Math.round(rawOcrExtracted.detectedAmountVnd))
      : typeof forensicsData.extractedAmountVnd === 'number' &&
          Number.isFinite(forensicsData.extractedAmountVnd)
        ? Math.max(0, Math.round(forensicsData.extractedAmountVnd))
        : null;
  const syncedExtractedAmountVnd =
    legacyAmountVnd ??
    receiptExtraction?.extractedAmountVnd ??
    mergedExtractedReferences?.extractedAmountVnd ??
    null;

  const legacyOrderCode =
    (typeof rawOcrExtracted?.detectedOrderCode === 'string' &&
      rawOcrExtracted.detectedOrderCode.trim()) ||
    (typeof forensicsData.extractedOrderCode === 'string' &&
      forensicsData.extractedOrderCode.trim()) ||
    null;
  const syncedExtractedOrderCode =
    legacyOrderCode ??
    receiptExtraction?.extractedOrderCode ??
    mergedExtractedReferences?.orderCodes[0] ??
    null;

  const legacyTxRef =
    (typeof rawOcrExtracted?.detectedTxRef === 'string' &&
      rawOcrExtracted.detectedTxRef.trim()) ||
    (typeof forensicsData.extractedTxRef === 'string' &&
      forensicsData.extractedTxRef.trim()) ||
    null;
  const syncedExtractedTxRef = legacyTxRef ?? receiptExtraction?.transactionRef ?? null;

  const syncedDetectedBankName =
    (typeof rawOcrExtracted?.detectedBankName === 'string' &&
      rawOcrExtracted.detectedBankName.trim()) ||
    receiptExtraction?.bankOrWalletName ||
    null;

  const syncedOcrExtracted = {
    detectedAmountVnd: syncedExtractedAmountVnd,
    detectedOrderCode: syncedExtractedOrderCode,
    detectedBankName: syncedDetectedBankName,
    detectedTxRef: syncedExtractedTxRef,
    maskedAccountHints: Array.isArray(rawOcrExtracted?.maskedAccountHints)
      ? rawOcrExtracted.maskedAccountHints.map(String)
      : [],
  };

  const cleanupOrphanedReceiptObject = async (): Promise<void> => {
    if (aiTryonFallbackOffline && !dualStoreSucceeded) {
      return;
    }
    if (SAFE_CHAT_RECEIPT_OBJECT_KEY_RE.test(storedObjectKey)) {
      if (!aiTryonFallbackOffline) {
        try {
          const delRes = await ctx.proxy.request({
            method: 'DELETE',
            url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/receipt-object?key=${encodeURIComponent(storedObjectKey)}`,
            correlationId,
            timeoutMs: 8_000,
            extraHeaders: {
              'x-internal-secret': ctx.config.internalServiceSecret,
            },
          });
          if (!delRes.ok && delRes.status !== HttpStatus.NOT_FOUND) {
            ctx.logger.warn(
              {
                sessionId: trimmedId,
                objectKey: storedObjectKey,
                status: delRes.status,
                correlationId,
              },
              'Failed to clean up orphaned receipt object from private MinIO after attachment persistence failure',
            );
          }
        } catch (cleanupErr) {
          ctx.logger.warn(
            {
              sessionId: trimmedId,
              objectKey: storedObjectKey,
              correlationId,
              err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            },
            'Exception while cleaning up orphaned receipt object from private MinIO',
          );
        }
      }
      if (dualStoreSucceeded) {
        try {
          await ctx.proxy.request({
            method: 'DELETE',
            url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(dualStoreRedactedBucket || 'atelier-private-tryon')}&objectKey=${encodeURIComponent(storedObjectKey)}`,
            correlationId,
            timeoutMs: 8_000,
            extraHeaders: {
              'x-internal-secret': ctx.config.internalServiceSecret,
            },
          });
        } catch {
          // Non-fatal orphan cleanup
        }
      }
    }
    if (
      storedOriginalObjectKey &&
      SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(storedOriginalObjectKey)
    ) {
      try {
        await ctx.proxy.request({
          method: 'DELETE',
          url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/original-proof-object?key=${encodeURIComponent(storedOriginalObjectKey)}`,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: {
            'x-internal-secret': ctx.config.internalServiceSecret,
          },
        });
      } catch {
        // Non-fatal orphan cleanup
      }
      try {
        await ctx.proxy.request({
          method: 'DELETE',
          url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(storedOriginalBucket || CHAT_PRIVATE_DOCUMENTS_BUCKET)}&objectKey=${encodeURIComponent(storedOriginalObjectKey)}`,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: {
            'x-internal-secret': ctx.config.internalServiceSecret,
          },
        });
      } catch {
        // Non-fatal orphan cleanup
      }
    }
  };

  // 2. Stage-2 Zero-Trust ERP Receipt Cross-Check, Order Proof Verification & Abuse Guard (ZERO IDOR!)
  let finalVerdict: ReceiptForensicsVerdict | undefined = isSensitiveIdCard
    ? ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED
    : forensicsVerdictFromAi;
  let erpReceiptCrossCheck: ErpReceiptCrossCheck | null = null;
  let abuseStrikeSnapshot: AbuseStrikeSnapshot | null = null;
  let silentErpContext: ChatSilentErpContext | null = null;
  let verifiedOrderContext: VerifiedOrderProofContext | null = null;
  let expectedAmountVnd: number | null = null;
  let suppressAdminEscalation = isSensitiveIdCard || aiTryonFallbackOffline;

  const shouldRunBankReceiptCrossCheck =
    !isSensitiveIdCard &&
    !aiTryonFallbackOffline &&
    (attachmentType === 'BANK_RECEIPT' ||
      (attachmentType === 'AUTO' &&
        effectiveImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
        receiptExtraction !== null));

  const shouldRunOrderProofVerification =
    Boolean(user) &&
    !isSensitiveIdCard &&
    !aiTryonFallbackOffline &&
    (customerOrderProfile === null || customerOrderProfile.totalOrders >= 1) &&
    (effectiveImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF ||
      hasExtractedPurchaseReferences(mergedExtractedReferences));

  if (shouldRunOrderProofVerification && user) {
    try {
      const proofVerification = await ctx.orderProofVerification.verifyOrderProof({
        actor: {
          userId: user.sub,
          email: user.email,
          loyaltyTier: user.loyaltyTier,
          roles: user.roles,
        },
        extractedReferences: mergedExtractedReferences,
        extractedAmountVnd:
          syncedExtractedAmountVnd ?? mergedExtractedReferences?.extractedAmountVnd ?? null,
        rawText: [caption, syncedExtractedOrderCode].filter(Boolean).join(' '),
        qrPayloads: [
          ...effectiveQrPayloads,
          ...mediaReceiptVerifyTokens.map((t) => `/bien-lai/${t}`),
        ],
        orderCodeHint: orderCode ?? null,
        req,
        clientIp,
        correlationId,
      });
      verifiedOrderContext = proofVerification.verifiedOrderContext;
      if (
        verifiedOrderContext.matched &&
        verifiedOrderContext.orderCode &&
        !orderCode
      ) {
        orderCode = verifiedOrderContext.orderCode;
      }
      if (verifiedOrderContext.matched && customerOrderProfile) {
        customerOrderProfile = {
          ...customerOrderProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
          legitimacyReasonCode: 'VERIFIED_ORDER_PROOF_MATCHED',
          recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
        };
        pendingFirstLegitimacyStrike = false;
      }
    } catch (proofErr) {
      ctx.logger.warn(
        {
          sessionId: trimmedId,
          correlationId,
          err: proofErr instanceof Error ? proofErr.message : String(proofErr),
        },
        'Non-fatal error verifying purchase proof during chat attachment upload',
      );
    }
  }

  if (shouldRunBankReceiptCrossCheck) {
    const crossCheckResult = await ctx.receiptCrossCheck.evaluateBankReceiptCrossCheck({
      attachmentType: 'BANK_RECEIPT',
      aiVerdict: forensicsVerdictFromAi,
      receiptExtraction,
      ocrExtracted: syncedOcrExtracted,
      transferContentHint:
        mergedExtractedReferences?.transferContentSnippet ?? caption ?? null,
      extractedReceiptNumberHint:
        mergedExtractedReferences?.compactReceiptNumbers[0] ??
        mergedExtractedReferences?.receiptNumbers[0] ??
        null,
      verifiedSessionOrderCode: orderCode ?? null,
      sessionId: trimmedId,
      req,
      user,
      guestSessionId,
      actorKeyHash: ctx.abuseGuard.hashActorKey(actorKey),
      clientIp,
      correlationId,
      exifSuspicious: Boolean(forensicsData.exifSuspicious),
    });

    finalVerdict = crossCheckResult.finalVerdict;
    erpReceiptCrossCheck = crossCheckResult.erpReceiptCrossCheck;
    silentErpContext = crossCheckResult.silentErpContext;
    expectedAmountVnd = crossCheckResult.expectedAmountVnd;

    if (
      !silentErpContext &&
      orderCode &&
      finalVerdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR
    ) {
      silentErpContext = await resolveSilentErpOrderContext(ctx, {
        orderCode,
        sessionId: trimmedId,
        req,
        user,
        guestSessionId,
        clientIp,
        correlationId,
      });
      expectedAmountVnd =
        typeof silentErpContext?.orderTotalVnd === 'number'
          ? silentErpContext.orderTotalVnd
          : null;
    }

    abuseStrikeSnapshot = await ctx.abuseGuard.recordAttachmentVerdictOutcome({
      actorKey,
      sessionId: trimmedId,
      attachmentType: 'BANK_RECEIPT',
      verdict: finalVerdict,
      matchStatus: erpReceiptCrossCheck.matchStatus,
      reasonCode: erpReceiptCrossCheck.reasonCode ?? finalVerdict,
      correlationId,
    });

    const isActionableVerifiedMatch =
      finalVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH &&
      erpReceiptCrossCheck.matchStatus === ErpReceiptCrossCheckMatchStatus.EXACT_MATCH &&
      crossCheckResult.shouldEscalate &&
      abuseStrikeSnapshot.restrictionLevel !== AbuseRestrictionLevel.SESSION_LOCKED;
    suppressAdminEscalation = !isActionableVerifiedMatch;
  } else if (!isSensitiveIdCard && !aiTryonFallbackOffline) {
    silentErpContext = orderCode
      ? await resolveSilentErpOrderContext(ctx, {
          orderCode,
          sessionId: trimmedId,
          req,
          user,
          guestSessionId,
          clientIp,
          correlationId,
        })
      : null;
    expectedAmountVnd =
      typeof silentErpContext?.orderTotalVnd === 'number'
        ? silentErpContext.orderTotalVnd
        : typeof verifiedOrderContext?.grandTotalVnd === 'number'
          ? verifiedOrderContext.grandTotalVnd
          : null;
    abuseStrikeSnapshot = await ctx.abuseGuard.getSnapshot(actorKey, trimmedId);
  } else {
    abuseStrikeSnapshot = await ctx.abuseGuard.getSnapshot(actorKey, trimmedId);
  }

  const isLegitimacySuppressed = Boolean(
    customerOrderProfile &&
      isPenalizedLegitimacyVerdict(customerOrderProfile.legitimacyVerdict),
  );
  if (isLegitimacySuppressed) {
    suppressAdminEscalation = true;
    if (
      pendingFirstLegitimacyStrike &&
      customerOrderProfile &&
      (!abuseStrikeSnapshot ||
        abuseStrikeSnapshot.strikeCount <= priorUploadAbuseSnapshot.strikeCount)
    ) {
      abuseStrikeSnapshot = await ctx.abuseGuard.recordLegitimacyAbuseSignal({
        actorKey,
        sessionId: trimmedId,
        verdict: customerOrderProfile.legitimacyVerdict,
        action: 'UPLOAD_ATTACHMENT',
        reasonCode: customerOrderProfile.legitimacyReasonCode,
        correlationId,
      });
    }
  }

  const extractedOrderRefs: string[] = [];
  if (!isSensitiveIdCard) {
    addUniqueString(extractedOrderRefs, syncedExtractedOrderCode);
    if (mergedExtractedReferences) {
      mergedExtractedReferences.orderCodes.forEach((v) =>
        addUniqueString(extractedOrderRefs, v),
      );
      mergedExtractedReferences.receiptNumbers.forEach((v) =>
        addUniqueString(extractedOrderRefs, v),
      );
      mergedExtractedReferences.einvoiceNumbers.forEach((v) =>
        addUniqueString(extractedOrderRefs, v),
      );
      (mergedExtractedReferences.verificationShortCodes ?? []).forEach((v) =>
        addUniqueString(extractedOrderRefs, v),
      );
    }
  }

  const hasValidProofAnchorAndAmount =
    !isSensitiveIdCard &&
    (extractedOrderRefs.length > 0 || Boolean(syncedExtractedTxRef)) &&
    syncedExtractedAmountVnd !== null;
  const rawIncompleteFlag =
    typeof forensicsData.isIncompleteOrCropped === 'boolean'
      ? forensicsData.isIncompleteOrCropped
      : typeof forensicsData.is_incomplete_or_cropped === 'boolean'
        ? forensicsData.is_incomplete_or_cropped
        : undefined;
  const isIncompleteOrCropped: boolean = isSensitiveIdCard
    ? false
    : hasValidProofAnchorAndAmount
      ? false
      : rawIncompleteFlag !== undefined
        ? rawIncompleteFlag
        : finalVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT &&
          extractedOrderRefs.length === 0 &&
          !syncedExtractedTxRef &&
          syncedExtractedAmountVnd === null;

  const matchedOrderCode: string | null = isSensitiveIdCard
    ? null
    : (verifiedOrderContext?.matched && verifiedOrderContext.orderCode
        ? verifiedOrderContext.orderCode
        : erpReceiptCrossCheck?.matchedOrderCode ??
          silentErpContext?.orderCode ??
          orderCode ??
          null);

  const authoritativePaidForDiffVnd: number | null =
    typeof silentErpContext?.paidAmountVnd === 'number' && silentErpContext.paidAmountVnd > 0
      ? silentErpContext.paidAmountVnd
      : expectedAmountVnd;
  const reconciliationDiffVnd: number | null = isSensitiveIdCard
    ? null
    : typeof verifiedOrderContext?.amountDiffVnd === 'number'
      ? verifiedOrderContext.amountDiffVnd
      : typeof erpReceiptCrossCheck?.amountDeltaVnd === 'number'
        ? erpReceiptCrossCheck.amountDeltaVnd
        : syncedExtractedAmountVnd !== null && authoritativePaidForDiffVnd !== null
          ? Math.round(syncedExtractedAmountVnd - authoritativePaidForDiffVnd)
          : null;

  const badgeLabelVi: string | null = isSensitiveIdCard
    ? '🔒 Đã tự động che giấy tờ tùy thân (CCCD/Thẻ)'
    : effectiveImageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
      ? isIncompleteOrCropped
        ? '⚠️ Chứng từ thiếu mã giao dịch hoặc số tiền'
        : reconciliationDiffVnd === 0
          ? '✓ Chứng từ hợp lệ · Khớp 0₫'
          : typeof reconciliationDiffVnd === 'number'
            ? reconciliationDiffVnd > 0
              ? `Chênh lệch +${reconciliationDiffVnd.toLocaleString('vi-VN')}₫`
              : `Chênh lệch ${reconciliationDiffVnd.toLocaleString('vi-VN')}₫`
            : '🧾 Chứng từ thanh toán / Biên lai TryVibe'
      : effectiveImageCategory === ChatImageProofCategory.GARMENT_PHOTO
        ? '👗 Ảnh sản phẩm / trang phục'
        : null;

  // 3. Persist attachment + pHash duplicate check + smart quality/escalation triage in mcp-copilot
  let mcpRes: ProxyResponseResult;
  try {
    mcpRes = await ctx.proxy.request({
      method: 'POST',
      url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/attachments`,
      req: user ? req : undefined,
      body: {
        attachmentId,
        attachmentType,
        orderCode: orderCode ?? null,
        caption: caption ?? null,
        ...(complaintCategory ? { complaintCategory } : {}),
        minioBucket:
          dualStoreRedactedBucket ||
          (typeof forensicsData.minioBucket === 'string' && forensicsData.minioBucket.trim()
            ? forensicsData.minioBucket.trim()
            : 'atelier-private-tryon'),
        minioObjectKey: storedObjectKey,
        redactedUrl: buildStorefrontAttachmentImageUrl(trimmedId, attachmentId),
        originalPrivateObjectKey: isSensitiveIdCard ? null : storedOriginalObjectKey,
        originalPrivateBucket: isSensitiveIdCard ? null : storedOriginalBucket,
        viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
        hasOriginalProof: !isSensitiveIdCard && Boolean(storedOriginalObjectKey),
        mimeType:
          typeof forensicsData.mimeType === 'string' && forensicsData.mimeType.trim()
            ? forensicsData.mimeType.trim()
            : 'image/png',
        byteSize:
          Number(forensicsData.byteSize ?? bufferForForensics.length) ||
          bufferForForensics.length,
        phashHex: typeof forensicsData.phashHex === 'string' ? forensicsData.phashHex : '',
        exifSuspicious: Boolean(forensicsData.exifSuspicious),
        exifFlags: Array.isArray(forensicsData.exifFlags) ? forensicsData.exifFlags : [],
        qualityIssue: forensicsQualityIssue,
        qualityScore: forensicsQualityScore,
        ...(finalVerdict ? { forensicsVerdict: finalVerdict } : {}),
        ...(effectiveImageCategory ? { imageCategory: effectiveImageCategory } : {}),
        piiRedacted: effectivePiiRedacted,
        redactedRegions: effectiveRedactedRegions,
        redactedFields: effectiveRedactedFields,
        isIncompleteOrCropped,
        ocrAmountVnd: syncedExtractedAmountVnd,
        extractedOrderRefs,
        matchedOrderCode,
        reconciliationDiffVnd,
        badgeLabelVi,
        detectedRotationDeg: effectiveRotationDeg,
        detectedQrPayloads: effectiveQrPayloads,
        ...(mergedExtractedReferences
          ? { extractedReferences: mergedExtractedReferences }
          : {}),
        ...(verifiedOrderContext ? { verifiedOrderContext } : {}),
        ...(customerOrderProfile
          ? {
              customerOrderProfile,
              legitimacyVerdict: customerOrderProfile.legitimacyVerdict,
            }
          : {}),
        ocrMode: typeof forensicsData.ocrMode === 'string' ? forensicsData.ocrMode : 'SKIPPED',
        ocrExtracted: syncedOcrExtracted,
        ...(receiptExtraction ? { receiptExtraction } : {}),
        ...(erpReceiptCrossCheck ? { erpReceiptCrossCheck } : {}),
        ...(abuseStrikeSnapshot ? { abuseStrikeSnapshot } : {}),
        ...(shouldRunBankReceiptCrossCheck
          ? {
              suppressAdminEscalation,
              closeSessionAsAbuse:
                abuseStrikeSnapshot?.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED,
              stage2AbuseProtection: true,
            }
          : isSensitiveIdCard || isLegitimacySuppressed || aiTryonFallbackOffline
            ? { suppressAdminEscalation: true }
            : {}),
        ...(syncedExtractedAmountVnd !== null
          ? { extractedAmountVnd: syncedExtractedAmountVnd }
          : {}),
        ...(syncedExtractedOrderCode !== null
          ? { extractedOrderCode: syncedExtractedOrderCode }
          : {}),
        ...(syncedExtractedTxRef !== null ? { extractedTxRef: syncedExtractedTxRef } : {}),
        redactedBoxCount:
          Number(forensicsData.redactedBoxCount ?? effectiveRedactedRegions.length) || 0,
        expectedAmountVnd,
        ...(silentErpContext
          ? {
              erpContext: silentErpContext,
              orderStatus: silentErpContext.orderStatus ?? null,
              paymentStatus: silentErpContext.paymentStatus ?? null,
              orderTotalVnd: silentErpContext.orderTotalVnd ?? null,
              erpVerificationStatus: silentErpContext.erpVerificationStatus,
            }
          : {}),
        guestSessionId,
        ...(user ? { userId: user.sub } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: ctx.buildInternalHeaders(user, guestSessionId, clientIp),
    });
  } catch (persistErr) {
    await cleanupOrphanedReceiptObject();
    throw persistErr;
  }

  if (!mcpRes.ok) {
    await cleanupOrphanedReceiptObject();
  }

  let effectiveAbuseSnapshot: AbuseStrikeSnapshot | null = abuseStrikeSnapshot;
  let effectiveSuppressAdminEscalation = suppressAdminEscalation;

  if (mcpRes.ok) {
    const dataObj = extractDataObject(mcpRes.body) ?? {};
    const alreadyBroadcasted = Boolean(dataObj.realtimeBroadcasted);
    const rewrittenData =
      asRecord(rewriteStorefrontSessionAttachmentUrls(dataObj, trimmedId)) ?? dataObj;
    const persistedAttachment = asRecord(rewrittenData.attachment);
    const persistedVerdict =
      typeof persistedAttachment?.forensicsVerdict === 'string' &&
      persistedAttachment.forensicsVerdict.trim()
        ? persistedAttachment.forensicsVerdict.trim().toUpperCase()
        : '';

    // If mcp-copilot detected pHash DUPLICATE_RECEIPT (<= 6) post-upload when pre-MCP verdict
    // wasn't already a fraud verdict: immediately record +2 fraud strike, suppress admin escalation,
    // and non-fatally sync updated abuseStrikeSnapshot back to mcp-copilot!
    if (
      shouldRunBankReceiptCrossCheck &&
      persistedVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT &&
      !isFraudForensicsVerdict(finalVerdict)
    ) {
      effectiveSuppressAdminEscalation = true;
      effectiveAbuseSnapshot = await ctx.abuseGuard.recordAttachmentVerdictOutcome({
        actorKey,
        sessionId: trimmedId,
        attachmentType: 'BANK_RECEIPT',
        verdict: ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
        matchStatus: erpReceiptCrossCheck?.matchStatus ?? null,
        reasonCode: 'PHASH_DUPLICATE_RECEIPT',
        correlationId,
      });

      try {
        await ctx.proxy.request({
          method: 'POST',
          url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/abuse-state`,
          req: user ? req : undefined,
          body: {
            abuseStrikeSnapshot: effectiveAbuseSnapshot,
            closeSessionAsAbuse:
              effectiveAbuseSnapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED,
            reason: 'PHASH_DUPLICATE_RECEIPT',
          },
          correlationId,
          timeoutMs: 5_000,
          extraHeaders: ctx.buildInternalHeaders(user, guestSessionId, clientIp),
        });
      } catch (syncErr) {
        ctx.logger.warn(
          {
            sessionId: trimmedId,
            correlationId,
            err: syncErr instanceof Error ? syncErr.message : String(syncErr),
          },
          'Non-fatal failure syncing post-pHash duplicate abuse state to mcp-copilot',
        );
      }
    }

    if (!alreadyBroadcasted) {
      const timestamp = new Date().toISOString();
      const createdMessage = asRecord(rewrittenData.message);
      const sessionObj = asRecord(rewrittenData.session);
      const effectiveVerdict = persistedVerdict || finalVerdict || '';
      const isSessionLocked =
        effectiveAbuseSnapshot?.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED;
      const isAlreadyPaidInErp =
        erpReceiptCrossCheck?.matchStatus ===
        ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP;
      const mcpAbuseLevel =
        typeof sessionObj?.abuseRestrictionLevel === 'string' &&
        sessionObj.abuseRestrictionLevel.trim()
          ? sessionObj.abuseRestrictionLevel.trim().toUpperCase()
          : null;
      const isFraudOrAbuseBlocked =
        isSessionLocked ||
        isFraudForensicsVerdict(effectiveVerdict) ||
        effectiveVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
        (effectiveAbuseSnapshot !== null &&
          effectiveAbuseSnapshot.restrictionLevel !== AbuseRestrictionLevel.NONE) ||
        (mcpAbuseLevel !== null && mcpAbuseLevel !== AbuseRestrictionLevel.NONE);
      const isSensitiveVerdict =
        isSensitiveIdCard ||
        effectiveVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;
      const isLegitimateMcpEscalation =
        !isSensitiveVerdict &&
        !isLegitimacySuppressed &&
        !aiTryonFallbackOffline &&
        !isFraudOrAbuseBlocked &&
        !isAlreadyPaidInErp &&
        rewrittenData.autoEscalated === true &&
        sessionObj?.status === ChatSessionStatus.ESCALATED_TO_HUMAN;
      const isSuppressedEscalation =
        isSensitiveVerdict ||
        isLegitimacySuppressed ||
        aiTryonFallbackOffline ||
        (!isLegitimateMcpEscalation &&
          (effectiveSuppressAdminEscalation ||
            isSessionLocked ||
            isNonEscalatingForensicsVerdict(effectiveVerdict) ||
            (shouldRunBankReceiptCrossCheck &&
              effectiveVerdict !== ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH)));
      // Smart Handover: NEVER escalate to admin:chat-queue unless mcp-copilot explicitly returned autoEscalated === true!
      const shouldEscalateToAgents =
        !isSensitiveVerdict &&
        !isSuppressedEscalation &&
        rewrittenData.autoEscalated === true;

      const broadcastStatus = isSessionLocked
        ? ChatSessionStatus.FLAGGED_ABUSE
        : isAlreadyPaidInErp
          ? ChatSessionStatus.AUTO_RESOLVED
          : isSensitiveVerdict
            ? typeof sessionObj?.status === 'string'
              ? sessionObj.status
              : ChatSessionStatus.ACTIVE
            : isLegitimateMcpEscalation
              ? ChatSessionStatus.ESCALATED_TO_HUMAN
              : isSuppressedEscalation && shouldRunBankReceiptCrossCheck
                ? ChatSessionStatus.WAITING_EVIDENCE
                : typeof sessionObj?.status === 'string'
                  ? sessionObj.status
                  : typeof rewrittenData.status === 'string'
                    ? rewrittenData.status
                    : ChatSessionStatus.ACTIVE;

      const broadcastAiMuted = isSessionLocked
        ? true
        : isSensitiveVerdict || isSuppressedEscalation || !shouldEscalateToAgents
          ? Boolean(sessionObj?.aiMuted === true)
          : Boolean(sessionObj?.aiMuted ?? rewrittenData.aiMuted ?? false);

      const unreadSync = extractStorefrontInboxUnreadSyncPayload(rewrittenData, sessionObj);
      const hasUnreadSyncForAdminQueue =
        !isSensitiveVerdict &&
        !isSuppressedEscalation &&
        !isSessionLocked &&
        ((typeof unreadSync.unreadStaffCount === 'number' &&
          unreadSync.unreadStaffCount > 0) ||
          unreadSync.awaitingStaffReply === true);
      const notifyAdminForAttachmentMessage =
        shouldEscalateToAgents || hasUnreadSyncForAdminQueue;

      if (createdMessage) {
        const hasOrigFlag = !isSensitiveIdCard && Boolean(storedOriginalObjectKey);
        const broadcastMessage: Record<string, unknown> = hasOrigFlag && Array.isArray(createdMessage.attachments)
          ? {
              ...createdMessage,
              attachments: createdMessage.attachments.map((entry) => {
                const rec = asRecord(entry);
                if (!rec) return entry;
                return {
                  ...rec,
                  hasOriginalProof: true,
                  ...(effectiveImageCategory && rec.imageCategory === undefined
                    ? { imageCategory: effectiveImageCategory }
                    : {}),
                };
              }),
            }
          : createdMessage;
        const msgEventData = await recordChatEventForReplay(
          trimmedId,
          CHAT_SOCKET_EVENTS.MESSAGE,
          {
            channel: ChatChannel.STOREFRONT,
            status: broadcastStatus,
            aiMuted: broadcastAiMuted,
            message: broadcastMessage,
            ...(notifyAdminForAttachmentMessage ? unreadSync : {}),
            timestamp,
          },
          { notifyAdminQueue: notifyAdminForAttachmentMessage, redisOverride: ctx.redis },
        );
        ctx.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.MESSAGE,
          msgEventData,
          { notifyAdminQueue: notifyAdminForAttachmentMessage },
        );
        ctx.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.MESSAGE,
          msgEventData,
          { notifyAdminQueue: notifyAdminForAttachmentMessage },
        );
      } else if (hasUnreadSyncForAdminQueue) {
        const unreadEventData = await recordChatEventForReplay(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
          {
            channel: ChatChannel.STOREFRONT,
            status: broadcastStatus,
            unreadStaffCount: unreadSync.unreadStaffCount ?? 0,
            awaitingStaffReply: unreadSync.awaitingStaffReply ?? true,
            ...(unreadSync.lastMessagePreview !== undefined
              ? { lastMessagePreview: unreadSync.lastMessagePreview }
              : {}),
            ...(unreadSync.lastCustomerMessageAt !== undefined
              ? { lastCustomerMessageAt: unreadSync.lastCustomerMessageAt }
              : {}),
            ...(unreadSync.tabCounts ? { tabCounts: unreadSync.tabCounts } : {}),
            timestamp,
          },
          {
            notifyAdminQueue: true,
            broadcastToSessionRoom: false,
            redisOverride: ctx.redis,
          },
        );
        ctx.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
          unreadEventData,
          { notifyAdminQueue: true, broadcastToSessionRoom: false },
        );
        ctx.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
          unreadEventData,
          { notifyAdminQueue: true, broadcastToSessionRoom: false },
        );
      }

      // Only emit an agent escalation alert when mcp-copilot explicitly returned autoEscalated === true
      // and the attachment is not suppressed/sensitive/fraudulent.
      if (shouldEscalateToAgents) {
        const handoverEventObj = asRecord(rewrittenData.handoverEvent);
        const resolvedEscalationReason =
          (typeof handoverEventObj?.reason === 'string' && handoverEventObj.reason.trim()) ||
          (typeof sessionObj?.handoverLockReason === 'string' &&
            sessionObj.handoverLockReason.trim()) ||
          (typeof rewrittenData.escalationReason === 'string' &&
            rewrittenData.escalationReason.trim()) ||
          'Khách hàng tải lên minh chứng / biên lai chuyển khoản cần chuyên viên đối soát';
        const handoverEventData = await recordChatEventForReplay(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          {
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: Boolean(sessionObj?.aiMuted ?? rewrittenData.aiMuted ?? false),
            eventType:
              typeof handoverEventObj?.eventType === 'string' && handoverEventObj.eventType.trim()
                ? handoverEventObj.eventType.trim()
                : ChatHandoverEventType.AUTO_FRUSTRATION_RMA,
            reason: resolvedEscalationReason,
            ...(typeof sessionObj?.priorityTier === 'string'
              ? { priorityTier: sessionObj.priorityTier }
              : {}),
            ...(typeof sessionObj?.priorityScore === 'number'
              ? { priorityScore: sessionObj.priorityScore }
              : {}),
            ...(typeof sessionObj?.slaDueAt === 'string'
              ? { slaDueAt: sessionObj.slaDueAt }
              : {}),
            ...unreadSync,
            timestamp,
          },
          { notifyAdminQueue: true, redisOverride: ctx.redis },
        );
        ctx.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          handoverEventData,
          { notifyAdminQueue: true },
        );
        ctx.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          handoverEventData,
          { notifyAdminQueue: true },
        );
      }
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  ctx.sendSafeMcpProxyResponse(res, mcpRes, correlationId, (payload) => {
    const sanitized = rewriteStorefrontSessionAttachmentUrls(
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
      trimmedId,
    );
    if (!mcpRes.ok) {
      return sanitized;
    }
    return preserveReceiptExtractionOnAttachmentPayload(
      sanitized,
      receiptExtraction,
      {
        extractedAmountVnd: syncedExtractedAmountVnd,
        extractedOrderCode: syncedExtractedOrderCode,
        extractedTxRef: syncedExtractedTxRef,
      },
      {
        erpReceiptCrossCheck,
        abuseStrikeSnapshot: effectiveAbuseSnapshot,
        customerOrderProfile,
        visualMetadata: {
          imageCategory: effectiveImageCategory,
          piiRedacted: effectivePiiRedacted,
          redactedRegions: effectiveRedactedRegions,
          redactedFields: effectiveRedactedFields,
          isIncompleteOrCropped,
          ocrAmountVnd: syncedExtractedAmountVnd,
          extractedOrderRefs,
          matchedOrderCode,
          reconciliationDiffVnd,
          badgeLabelVi,
          detectedRotationDeg: effectiveRotationDeg,
          detectedQrPayloads: effectiveQrPayloads,
          extractedReferences: mergedExtractedReferences,
          verifiedOrderContext: verifiedOrderContext
            ? { ...verifiedOrderContext, appliedRuleIds: [] }
            : null,
        },
      },
    );
  });
}


export async function executeStreamSessionAttachmentImage(
  ctx: StorefrontChatProofContext,
  id: string,
  attId: string,
  query: Record<string, unknown>,
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await ctx.resolveStorefrontIdentity(req, undefined, query);

    const trimmedId = id.trim();
    const trimmedAttId = attId.trim();
    if (!trimmedId || !trimmedAttId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên hoặc mã ảnh đính kèm không hợp lệ.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const qs = buildCanonicalQueryString({
      ...(user ? { userId: user.sub } : {}),
      guestSessionId,
    });
    const metaRes = await ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/attachments/${encodeURIComponent(trimmedAttId)}${qs ? `?${qs}` : ''}`,
      req: user ? req : undefined,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: ctx.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    if (!metaRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      ctx.sendSafeMcpProxyResponse(res, metaRes, correlationId, (payload) =>
        sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
      );
      return;
    }

    const metaData = extractDataObject(metaRes.body);
    const attachmentObj = asRecord(metaData?.attachment);
    const rawKey =
      (typeof metaData?.minioObjectKey === 'string' && metaData.minioObjectKey.trim()) ||
      (typeof metaData?.minio_object_key === 'string' && metaData.minio_object_key.trim()) ||
      (typeof attachmentObj?.minioObjectKey === 'string' && attachmentObj.minioObjectKey.trim()) ||
      (typeof attachmentObj?.minio_object_key === 'string' &&
        attachmentObj.minio_object_key.trim()) ||
      '';

    if (!SAFE_CHAT_RECEIPT_OBJECT_KEY_RE.test(rawKey)) {
      res.status(HttpStatus.NOT_FOUND).json(
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Không tìm thấy đường dẫn lưu trữ hợp lệ cho ảnh đính kèm.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const rawBucket =
      (typeof metaData?.minioBucket === 'string' && metaData.minioBucket.trim()) ||
      (typeof metaData?.minio_bucket === 'string' && metaData.minio_bucket.trim()) ||
      (typeof attachmentObj?.minioBucket === 'string' && attachmentObj.minioBucket.trim()) ||
      (typeof attachmentObj?.minio_bucket === 'string' && attachmentObj.minio_bucket.trim()) ||
      'atelier-private-tryon';
    const safeRedactedBucket =
      rawBucket === CHAT_PRIVATE_DOCUMENTS_BUCKET || rawBucket === 'atelier-private-tryon'
        ? rawBucket
        : 'atelier-private-tryon';

    const fetchFromMediaPipeline = () =>
      ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(safeRedactedBucket)}&objectKey=${encodeURIComponent(rawKey)}`,
        binary: true,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      });
    const fetchFromAiTryon = () =>
      ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/receipt-object?key=${encodeURIComponent(rawKey)}`,
        binary: true,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      });

    const preferMediaFirst = rawKey.startsWith('chat-proofs/redacted/');
    let imgRes = await (preferMediaFirst ? fetchFromMediaPipeline() : fetchFromAiTryon()).catch(
      () => null,
    );
    if (!imgRes || !imgRes.ok) {
      const fallbackRes = await (preferMediaFirst
        ? fetchFromAiTryon()
        : fetchFromMediaPipeline()
      ).catch(() => null);
      if (fallbackRes && (fallbackRes.ok || !imgRes)) {
        imgRes = fallbackRes;
      }
    }

    if (!imgRes || !imgRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      if (imgRes) {
        ctx.proxy.sendProxyResponse(res, imgRes);
      } else {
        res.status(HttpStatus.NOT_FOUND).json(
          createApiErrorResponse(
            ErrorCode.NOT_FOUND,
            'Không tìm thấy ảnh đính kèm đã che PII trong kho lưu trữ.',
            undefined,
            { correlationId, service: ctx.config.serviceName },
          ),
        );
      }
      return;
    }

    const pngBuffer =
      imgRes.rawBuffer ??
      (Buffer.isBuffer(imgRes.body) ? imgRes.body : Buffer.from(String(imgRes.body ?? ''), 'binary'));
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(HttpStatus.OK).send(pngBuffer);
}

export async function tryReconcileFollowUpReceipt(
  ctx: StorefrontChatProofContext,
  params: {
  sessionId: string;
  candidateOrderCode: string;
  actorKey: string;
  req: AuthenticatedRequest;
  user: JwtAccessPayload | null;
  guestSessionId: string;
  clientIp: string;
  correlationId: string;
  internalHeaders: Record<string, string>;
}): Promise<{
  reconciliation: FollowUpReceiptReconciliation;
  silentErpContext: ChatSilentErpContext | null;
} | null> {
  try {
    const currentActorSnapshot = await ctx.abuseGuard.getSnapshot(
      params.actorKey,
      params.sessionId,
    );
    if (
      currentActorSnapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED ||
      currentActorSnapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN
    ) {
      return null;
    }

    const sessionQs = buildCanonicalQueryString({
      ...(params.user ? { userId: params.user.sub } : {}),
      guestSessionId: params.guestSessionId,
    });

    const sessionDetailRes = await ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(params.sessionId)}${sessionQs ? `?${sessionQs}` : ''}`,
      req: params.user ? params.req : undefined,
      correlationId: params.correlationId,
      timeoutMs: 5_000,
      extraHeaders: params.internalHeaders,
    });

    if (!sessionDetailRes.ok) {
      return null;
    }

    const priorReceipt = extractPriorBankReceiptForFollowUp(sessionDetailRes.body);
    if (!priorReceipt) {
      return null;
    }

    const priorAtt = priorReceipt.attachmentRecord;
    const receiptExtraction = buildFollowUpReceiptExtraction(
      priorAtt,
      params.candidateOrderCode,
      priorReceipt.extractedAmountVnd,
    );
    const priorOcrRec = asRecord(priorAtt.ocrExtracted) ?? asRecord(priorAtt.ocr_extracted);
    const priorOcrForCrossCheck = {
      detectedAmountVnd: priorReceipt.extractedAmountVnd,
      detectedOrderCode:
        normalizeOptionalOrderCode(priorOcrRec?.detectedOrderCode) ?? params.candidateOrderCode,
      detectedBankName:
        receiptExtraction.bankOrWalletName ??
        (typeof priorOcrRec?.detectedBankName === 'string' ? priorOcrRec.detectedBankName : null),
      detectedTxRef:
        receiptExtraction.transactionRef ??
        (typeof priorOcrRec?.detectedTxRef === 'string' ? priorOcrRec.detectedTxRef : null),
    };

    const priorExifSuspicious =
      priorAtt.exifSuspicious === true || priorAtt.exif_suspicious === true;
    const priorDuplicateOfId =
      (typeof priorAtt.duplicateOfAttachmentId === 'string' &&
        priorAtt.duplicateOfAttachmentId.trim().length > 0) ||
      (typeof priorAtt.duplicate_of_attachment_id === 'string' &&
        priorAtt.duplicate_of_attachment_id.trim().length > 0);
    const baseVerdict: ReceiptForensicsVerdict = priorExifSuspicious
      ? ReceiptForensicsVerdict.EXIF_SUSPICIOUS
      : priorDuplicateOfId
        ? ReceiptForensicsVerdict.DUPLICATE_RECEIPT
        : ReceiptForensicsVerdict.CLEAN;

    const crossCheckResult = await ctx.receiptCrossCheck.evaluateBankReceiptCrossCheck({
      attachmentType: 'BANK_RECEIPT',
      aiVerdict: baseVerdict,
      receiptExtraction,
      ocrExtracted: priorOcrForCrossCheck,
      verifiedSessionOrderCode: params.candidateOrderCode,
      sessionId: params.sessionId,
      req: params.req,
      user: params.user,
      guestSessionId: params.guestSessionId,
      actorKeyHash: ctx.abuseGuard.hashActorKey(params.actorKey),
      clientIp: params.clientIp,
      correlationId: params.correlationId,
      exifSuspicious: priorExifSuspicious,
    });

    let abuseStrikeSnapshot: AbuseStrikeSnapshot | undefined;
    let suppressAdminEscalation: boolean;
    let closeSessionAsAbuse: boolean;

    if (isFraudForensicsVerdict(crossCheckResult.finalVerdict)) {
      abuseStrikeSnapshot = await ctx.abuseGuard.recordAttachmentVerdictOutcome({
        actorKey: params.actorKey,
        sessionId: params.sessionId,
        attachmentType: 'BANK_RECEIPT',
        verdict: crossCheckResult.finalVerdict,
        matchStatus: crossCheckResult.erpReceiptCrossCheck.matchStatus,
        reasonCode:
          crossCheckResult.erpReceiptCrossCheck.reasonCode ?? crossCheckResult.finalVerdict,
        correlationId: params.correlationId,
      });
      suppressAdminEscalation = true;
      closeSessionAsAbuse =
        abuseStrikeSnapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED;
    } else {
      const isActionableVerifiedMatch =
        crossCheckResult.finalVerdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH &&
        crossCheckResult.erpReceiptCrossCheck.matchStatus ===
          ErpReceiptCrossCheckMatchStatus.EXACT_MATCH &&
        crossCheckResult.shouldEscalate;
      suppressAdminEscalation = !isActionableVerifiedMatch;
      closeSessionAsAbuse = false;
    }

    const candidateReconciliation: FollowUpReceiptReconciliation = {
      attachmentId: priorReceipt.attachmentId,
      finalVerdict: crossCheckResult.finalVerdict,
      erpReceiptCrossCheck: crossCheckResult.erpReceiptCrossCheck,
      ...(abuseStrikeSnapshot ? { abuseStrikeSnapshot } : {}),
      suppressAdminEscalation,
      closeSessionAsAbuse,
      extractedOrderCode: params.candidateOrderCode,
    };

    const validated = FollowUpReceiptReconciliationSchema.safeParse(candidateReconciliation);
    if (!validated.success) {
      ctx.logger.warn(
        {
          sessionId: params.sessionId,
          correlationId: params.correlationId,
          issues: validated.error.issues,
        },
        'Follow-up receipt reconciliation payload failed contract validation; skipping',
      );
      return null;
    }

    const verifiedExpectedTotal = crossCheckResult.erpReceiptCrossCheck.expectedOrderTotalVnd;
    const reconciledSilentErpContext: ChatSilentErpContext | null =
      crossCheckResult.silentErpContext
        ? {
            ...crossCheckResult.silentErpContext,
            ...(verifiedExpectedTotal !== null
              ? { orderTotalVnd: verifiedExpectedTotal }
              : {}),
          }
        : null;

    return {
      reconciliation: validated.data,
      silentErpContext: reconciledSilentErpContext,
    };
  } catch (err) {
    ctx.logger.warn(
      {
        sessionId: params.sessionId,
        correlationId: params.correlationId,
        err: err instanceof Error ? err.message : String(err),
      },
      'Non-fatal error during follow-up text receipt reconciliation; forwarding normal message',
    );
    return null;
  }
}

/**
 * Silent Zero-Trust ERP/OMS cross-check helper (ZERO IDOR):
 * - Authenticated CUSTOMER: ownership-verified lookup ONLY via `order-rma:4006/v1/orders/:code`
 *   forwarding caller Bearer JWT + `x-user-id`. If non-2xx, immediately returns `null`.
 * - GUEST: requires strictly verified `x-guest-order-token` matching `(guestSessionId, sessionId, orderCode)`.
 *   If missing/mismatched/expired, immediately returns `null`.
 * - Only AFTER order ownership succeeds does it silently query `payment-promo:4007` reconciliation endpoints.
 */
export async function resolveSilentErpOrderContext(
  ctx: StorefrontChatProofContext,
  params: {
  orderCode: string;
  sessionId: string;
  req: AuthenticatedRequest;
  user: JwtAccessPayload | null;
  guestSessionId: string;
  clientIp: string;
  correlationId: string;
}): Promise<ChatSilentErpContext | null> {
  const normalizedOrderCode = normalizeOptionalOrderCode(params.orderCode);
  if (!normalizedOrderCode) {
    return null;
  }

  try {
    let orderData: Record<string, unknown> | null = null;
    let verifiedBy: 'AUTHENTICATED_USER' | 'GUEST_OTP_TOKEN';

    if (params.user) {
      const orderRes = await ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(normalizedOrderCode)}`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: 4_000,
        extraHeaders: {
          'x-user-id': params.user.sub,
          'x-user-roles': Role.CUSTOMER,
          'x-actor-roles': Role.CUSTOMER,
          'x-portal-scope': 'STOREFRONT',
          'x-user-email': params.user.email,
          'x-loyalty-tier': params.user.loyaltyTier,
          'x-client-ip': params.clientIp,
          'x-correlation-id': params.correlationId,
        },
      });
      if (!orderRes.ok) {
        return null;
      }
      const extracted = extractDataObject(orderRes.body) ?? {};
      orderData = asRecord(extracted.order) ?? extracted;
      verifiedBy = 'AUTHENTICATED_USER';
    } else {
      const rawToken = extractGuestOrderToken(params.req);
      if (!rawToken) {
        return null;
      }
      const verified = ctx.guestOrderTokenService.verify(rawToken, {
        guestSessionId: params.guestSessionId,
        sessionId: params.sessionId,
        orderCode: normalizedOrderCode,
      });
      if (
        !verified ||
        !timingSafeStringEqual(verified.ord, normalizedOrderCode) ||
        !timingSafeStringEqual(verified.sub, params.guestSessionId)
      ) {
        return null;
      }
      verifiedBy = 'GUEST_OTP_TOKEN';

      const einvoiceRes = await ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/internal/orders/${encodeURIComponent(normalizedOrderCode)}/einvoice-payload`,
        correlationId: params.correlationId,
        timeoutMs: 4_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      });
      if (einvoiceRes.ok) {
        const extracted = extractDataObject(einvoiceRes.body) ?? {};
        orderData = asRecord(extracted.order) ?? extracted;
      } else {
        const fallbackOrderRes = await ctx.proxy.request({
          method: 'GET',
          url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(normalizedOrderCode)}`,
          correlationId: params.correlationId,
          timeoutMs: 4_000,
          extraHeaders: {
            'x-internal-secret': ctx.config.internalServiceSecret,
            'x-actor-roles': Role.ORDER_STAFF,
          },
        });
        if (!fallbackOrderRes.ok) {
          return {
            orderCode: normalizedOrderCode,
            orderStatus: null,
            paymentStatus: null,
            orderTotalVnd: null,
            erpVerificationStatus: ChatErpVerificationStatus.UNVERIFIED,
            verifiedBy,
          };
        }
        const extracted = extractDataObject(fallbackOrderRes.body) ?? {};
        orderData = asRecord(extracted.order) ?? extracted;
      }
    }

    const [sepaySettled, txSettled] = await Promise.allSettled([
      ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.paymentPromoServiceUrl}/v1/payments/sepay/status/${encodeURIComponent(normalizedOrderCode)}`,
        correlationId: params.correlationId,
        timeoutMs: 4_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
          'x-actor-roles': Role.ORDER_STAFF,
        },
      }),
      ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.paymentPromoServiceUrl}/v1/payments/transactions/${encodeURIComponent(normalizedOrderCode)}`,
        correlationId: params.correlationId,
        timeoutMs: 4_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      }),
    ]);

    const sepayRes = sepaySettled.status === 'fulfilled' ? sepaySettled.value : null;
    const txRes = txSettled.status === 'fulfilled' ? txSettled.value : null;
    const sepayData = sepayRes?.ok ? (extractDataObject(sepayRes.body) ?? {}) : {};
    const txRaw = txRes?.ok ? ((asRecord(txRes.body)?.data ?? txRes.body) as unknown) : null;
    const txItems: Record<string, unknown>[] = Array.isArray(txRaw)
      ? txRaw.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
      : asRecord(txRaw) && Array.isArray(asRecord(txRaw)?.items)
        ? (asRecord(txRaw)!.items as unknown[]).filter(
            (item): item is Record<string, unknown> => Boolean(asRecord(item)),
          )
        : [];

    const rawTotal = Number(
      orderData.grandTotalVnd ??
        orderData.totalAmountVnd ??
        orderData.grand_total_vnd ??
        orderData.totalVnd ??
        orderData.finalTotalVnd ??
        orderData.total_amount_vnd ??
        sepayData.amountVnd,
    );
    const orderTotalVnd =
      Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.round(rawTotal) : null;

    const chargeTxs = txItems.filter(
      (tx) => String(tx.txType ?? tx.tx_type ?? 'CHARGE').toUpperCase() === 'CHARGE',
    );
    const settledChargeSum = chargeTxs.reduce((sum, tx) => {
      const st = String(tx.status ?? '').toUpperCase();
      if (
        st === 'PAID' ||
        st === 'SETTLED' ||
        st === 'SUCCEEDED' ||
        st === 'LATE_SUCCEEDED' ||
        st === 'REFUNDED'
      ) {
        const amt = Number(tx.amountVnd ?? tx.amount_vnd ?? 0);
        return sum + (Number.isFinite(amt) && amt > 0 ? Math.round(amt) : 0);
      }
      return sum;
    }, 0);

    const paidAmountVnd =
      settledChargeSum > 0
        ? settledChargeSum
        : sepayData.paid === true
          ? Math.max(0, Math.round(Number(sepayData.amountVnd ?? orderTotalVnd ?? 0) || 0))
          : 0;
    const discrepancyVnd =
      orderTotalVnd !== null ? paidAmountVnd - orderTotalVnd : null;

    const rawOrderStatus = orderData.status ?? orderData.orderStatus;
    const orderStatus =
      typeof rawOrderStatus === 'string' && rawOrderStatus.trim()
        ? rawOrderStatus.trim().toUpperCase()
        : null;

    const rawPaymentMethod =
      orderData.paymentMethod ?? orderData.payment_method ?? sepayData.provider ?? null;
    const paymentMethod =
      typeof rawPaymentMethod === 'string' && rawPaymentMethod.trim()
        ? rawPaymentMethod.trim().toUpperCase()
        : null;

    const latestChargeStatus =
      chargeTxs.length > 0 && typeof chargeTxs[0]?.status === 'string'
        ? chargeTxs[0].status.trim().toUpperCase()
        : null;
    const orderPaymentStatusRaw = orderData.paymentStatus ?? orderData.payment_status;
    const orderPaymentStatus =
      typeof orderPaymentStatusRaw === 'string' && orderPaymentStatusRaw.trim()
        ? orderPaymentStatusRaw.trim().toUpperCase()
        : null;
    const sepayStatusRaw =
      typeof sepayData.status === 'string' && sepayData.status.trim()
        ? sepayData.status.trim().toUpperCase()
        : null;

    const paymentStatus =
      sepayStatusRaw ??
      latestChargeStatus ??
      (sepayData.paid === true || paidAmountVnd > 0
        ? 'PAID'
        : orderPaymentStatus ?? (sepayRes?.ok || txRes?.ok ? 'UNPAID' : null));

    const isPaidStatus =
      paymentStatus === 'PAID' ||
      paymentStatus === 'SETTLED' ||
      paymentStatus === 'SUCCEEDED' ||
      paymentStatus === 'LATE_SUCCEEDED' ||
      sepayData.paid === true ||
      (orderTotalVnd !== null && orderTotalVnd > 0 && paidAmountVnd >= orderTotalVnd);
    const isCancelledOrLateRefund =
      orderStatus === 'CANCELLED' || orderStatus === 'LATE_PAYMENT_NEEDS_REFUND';
    const isLatePaymentNeedsRefund =
      orderStatus === 'LATE_PAYMENT_NEEDS_REFUND' || paymentStatus === 'LATE_SUCCEEDED';

    let erpVerificationStatus: ChatErpVerificationStatus =
      ChatErpVerificationStatus.UNVERIFIED;
    if (isPaidStatus && isCancelledOrLateRefund) {
      erpVerificationStatus = ChatErpVerificationStatus.PAID_BUT_CANCELLED;
    } else if (
      orderTotalVnd !== null &&
      orderTotalVnd > 0 &&
      paidAmountVnd > 0 &&
      paidAmountVnd !== orderTotalVnd
    ) {
      erpVerificationStatus = ChatErpVerificationStatus.AMOUNT_MISMATCH;
    } else if (isPaidStatus && orderStatus && !isCancelledOrLateRefund) {
      erpVerificationStatus = ChatErpVerificationStatus.MATCHED_OK;
    }

    return {
      orderCode: normalizedOrderCode,
      orderStatus,
      paymentMethod,
      paymentStatus,
      orderTotalVnd,
      paidAmountVnd,
      discrepancyVnd,
      isLatePaymentNeedsRefund,
      sepaySyncedNow: Boolean(sepayData.sepaySyncedNow),
      erpVerificationStatus,
      verifiedBy,
    };
  } catch {
    return null;
  }
}

