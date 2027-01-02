'use client';

export {
  ALL_OMNICHANNEL_PLATFORMS,
  normalizeAbuseStrikeSnapshot,
  normalizeCompensationResult,
  normalizeCustomerLegitimacyVerdict,
  normalizeCustomerOrderProfile,
  normalizeCustomerOrderSnapshotItem,
  normalizeErpReceiptCrossCheck,
  normalizeExtractedPurchaseReferences,
  normalizeHandoverSummaryCard,
  normalizeReceiptSemanticExtraction,
  normalizeReceiptVerificationSummary,
  normalizeRecommendedResolution,
  normalizeSizeExchangeSessionContext,
  normalizeSuggestedPolicy,
  normalizeVerifiedOrderProofContext,
} from '@atelier/contracts';
export {
  formatVnd,
  maskOrderStaffPhoneMiddle,
  maskOrderStaffStreetAddress,
} from '@/lib/admin-format';
export * from './chatbot-permissions-sla';
export * from './chatbot-badges-vi';
export * from './chatbot-session-normalizers';
