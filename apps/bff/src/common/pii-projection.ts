import { ChatProofViewLevel, Role, type JwtAccessPayload } from '@atelier/contracts';
import { redactBffLayer5Fields } from './sanitize';

export const SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE =
  /^chat-proofs\/original\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.(?:webp|png)$/;

const ADMIN_AREA_PREFIX_RE =
  /^(?:phường|p\.|xã|thị\s*trấn|tt\.|quận|q\.|huyện|h\.|thị\s*xã|tx\.|thành\s*phố|tp\.?|tỉnh|ward|district|province|city)\b/iu;

export const ADMIN_RAW_STORAGE_STRIP_KEYS: ReadonlySet<string> = new Set([
  'originalprivateobjectkey',
  'original_private_object_key',
  'originalprivatebucket',
  'original_private_bucket',
  'minioobjectkey',
  'minio_object_key',
  'miniobucket',
  'minio_bucket',
]);

export const UNMASKED_CRYPTO_PII_STRIP_KEYS: ReadonlySet<string> = new Set([
  'contentencryptedref',
  'content_encrypted_ref',
  'contentunmasked',
  'content_unmasked',
  'sessionkeysalt',
  'session_key_salt',
  'contentenc',
  'content_enc',
  'titleenc',
  'title_enc',
  'lastmessagepreviewenc',
  'last_message_preview_enc',
  'searchblindhashes',
  'search_blind_hashes',
  'sessionblindhashes',
  'session_blind_hashes',
  'whispermetadataenc',
  'whisper_metadata_enc',
]);

export const PARTIAL_STAFF_PHONE_KEYS: ReadonlySet<string> = new Set([
  'phone',
  'customerphone',
  'customer_phone',
  'buyerphone',
  'buyer_phone',
  'recipientphone',
  'recipient_phone',
  'contactphone',
  'contact_phone',
  'maskedphone',
  'masked_phone',
]);

export const PARTIAL_STAFF_EMAIL_KEYS: ReadonlySet<string> = new Set([
  'email',
  'customeremail',
  'customer_email',
  'buyeremail',
  'buyer_email',
  'recipientemail',
  'recipient_email',
  'contactemail',
  'contact_email',
  'maskedemail',
  'masked_email',
]);

export const PARTIAL_STAFF_TAX_CODE_KEYS: ReadonlySet<string> = new Set([
  'buyertaxcode',
  'buyer_tax_code',
  'customertaxcode',
  'customer_tax_code',
  'maskedtaxcode',
  'masked_tax_code',
]);

export const PARTIAL_STAFF_ADDRESS_KEYS: ReadonlySet<string> = new Set([
  'address',
  'shippingaddress',
  'shipping_address',
  'buyeraddress',
  'buyer_address',
  'customeraddress',
  'customer_address',
  'recipientaddress',
  'recipient_address',
  'billingaddress',
  'billing_address',
  'fulladdress',
  'full_address',
  'taxaddress',
  'tax_address',
  'street',
  'streetaddress',
  'street_address',
  'streetline',
  'street_line',
  'detailaddress',
  'detail_address',
  'addressline',
  'address_line',
  'addressline1',
  'address_line1',
  'addressline2',
  'address_line2',
  'housenumber',
  'house_number',
  'maskedaddress',
  'masked_address',
]);

export const PARTIAL_STAFF_ACCOUNT_KEYS: ReadonlySet<string> = new Set([
  'bankaccount',
  'bank_account',
  'accountno',
  'account_no',
  'senderaccount',
  'sender_account',
  'customeraccount',
  'customer_account',
  'cardnumber',
  'card_number',
]);

export function maskStaffPhoneMiddle(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed || /\*{3,}/.test(trimmed)) {
    return trimmed;
  }
  let normalized = trimmed.replace(/[^\d+]/g, '');
  if (normalized.startsWith('+84') && normalized.length >= 11) {
    normalized = `0${normalized.slice(3)}`;
  } else if (normalized.startsWith('84') && normalized.length === 11) {
    normalized = `0${normalized.slice(2)}`;
  }
  const digits = normalized.replace(/\D/g, '');
  if (!digits) {
    return trimmed.includes('*') ? trimmed : '***';
  }
  if (digits.length < 7) {
    return `***${digits.slice(-2)}`;
  }
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

export function maskStaffAddressWardDistrictProvince(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (trimmed.startsWith('***')) {
    const afterStars = trimmed.replace(/^\*+\s*,?\s*/, '').trim();
    return afterStars || trimmed;
  }
  if (trimmed.includes('***')) {
    return trimmed;
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 4) {
    return parts.slice(-3).join(', ');
  }
  if (parts.length === 3) {
    return ADMIN_AREA_PREFIX_RE.test(parts[0] ?? '')
      ? parts.join(', ')
      : parts.slice(1).join(', ');
  }
  if (parts.length === 2) {
    return ADMIN_AREA_PREFIX_RE.test(parts[0] ?? '')
      ? parts.join(', ')
      : parts[1] ?? '*** (Đã ẩn số nhà/đường)';
  }
  const adminTail =
    /((?:Phường|Xã|Thị\s+trấn|Quận|Huyện|Thị\s+xã|Thành\s+phố|TP\.?|Tỉnh)\s+.+)$/iu.exec(
      trimmed,
    );
  return adminTail?.[1]?.trim() ?? '*** (Đã ẩn số nhà/đường)';
}

export function maskStaffBankAccountLast4(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('****')) {
    return trimmed;
  }
  const cleaned = trimmed.replace(/\s+/g, '');
  return cleaned.length <= 4 ? `****${cleaned}` : `****${cleaned.slice(-4)}`;
}

export function maskStaffEmailMiddle(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('***')) {
    return trimmed;
  }
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) {
    return '***';
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

export function maskStaffTaxCodeMiddle(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('***')) {
    return trimmed;
  }
  if (trimmed.length <= 5) {
    return `***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-3)}`;
}

export function buildAdminAttachmentImageUrl(sessionId: string, attachmentId: string): string {
  return `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/image`;
}

export function buildAdminAttachmentOriginalImageUrl(
  sessionId: string,
  attachmentId: string,
): string {
  return `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/original-image`;
}

export function stripUnmaskedPiiFields<T>(
  payload: T,
  seen: WeakSet<object> = new WeakSet<object>(),
): T {
  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return payload;
  }
  if (payload instanceof Date) {
    return new Date(payload.getTime()) as unknown as T;
  }
  if (seen.has(payload)) {
    return undefined as unknown as T;
  }
  seen.add(payload);
  try {
    if (Array.isArray(payload)) {
      return payload.map((item) => stripUnmaskedPiiFields(item, seen)) as unknown as T;
    }
    const rec = payload as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rec)) {
      if (UNMASKED_CRYPTO_PII_STRIP_KEYS.has(key.toLowerCase())) {
        continue;
      }
      cleaned[key] = stripUnmaskedPiiFields(value, seen);
    }
    return cleaned as T;
  } finally {
    seen.delete(payload);
  }
}

function isShreddedAdminAttachmentRecord(rec: Record<string, unknown>): boolean {
  return (
    (typeof rec.imageUrl === 'string' && rec.imageUrl.trim() === '') ||
    rec.minioObjectKey === '__SHREDDED__' ||
    rec.minio_object_key === '__SHREDDED__' ||
    rec.originalPrivateObjectKey === '__SHREDDED__' ||
    rec.original_private_object_key === '__SHREDDED__'
  );
}

function isAttachmentCandidateRecord(rec: Record<string, unknown>): boolean {
  const hasId =
    (typeof rec.id === 'string' && rec.id.trim().length > 0) ||
    (typeof rec.attachmentId === 'string' && rec.attachmentId.trim().length > 0);
  if (!hasId) {
    return false;
  }
  return Boolean(
    rec.attachmentType !== undefined ||
      rec.imageCategory !== undefined ||
      rec.category !== undefined ||
      rec.imageUrl !== undefined ||
      rec.redactedUrl !== undefined ||
      rec.originalPrivateObjectKey !== undefined ||
      rec.original_private_object_key !== undefined ||
      rec.minioObjectKey !== undefined ||
      rec.minio_object_key !== undefined ||
      rec.forensicsVerdict !== undefined,
  );
}

function projectSingleAttachmentByRole(
  rec: Record<string, unknown>,
  isSuperAdmin: boolean,
  fallbackSessionId?: string,
): Record<string, unknown> {
  const attId =
    (typeof rec.id === 'string' && rec.id.trim()) ||
    (typeof rec.attachmentId === 'string' && rec.attachmentId.trim()) ||
    '';
  const sessionId =
    fallbackSessionId ||
    (typeof rec.sessionId === 'string' && rec.sessionId.trim()) ||
    (typeof rec.session_id === 'string' && rec.session_id.trim()) ||
    '';

  const rawCat = String(rec.imageCategory ?? rec.category ?? '')
    .trim()
    .toUpperCase();
  const isSensitiveId = rawCat === 'SENSITIVE_ID_CARD';
  const isShredded = isShreddedAdminAttachmentRecord(rec);
  const rawOrigKey =
    (typeof rec.originalPrivateObjectKey === 'string' && rec.originalPrivateObjectKey.trim()) ||
    (typeof rec.original_private_object_key === 'string' &&
      rec.original_private_object_key.trim()) ||
    '';
  const hasValidOriginal =
    !isSensitiveId &&
    !isShredded &&
    (SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(rawOrigKey) ||
      rec.hasOriginalProof === true ||
      rec.hasOriginalForSuperAdmin === true);

  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (ADMIN_RAW_STORAGE_STRIP_KEYS.has(k.toLowerCase())) {
      continue;
    }
    cleaned[k] = v;
  }

  const redactedUrl =
    isShredded || !attId || !sessionId
      ? isShredded
        ? ''
        : typeof rec.imageUrl === 'string'
          ? rec.imageUrl
          : ''
      : buildAdminAttachmentImageUrl(sessionId, attId);

  if (isSuperAdmin) {
    if (isShredded) {
      return {
        ...cleaned,
        imageUrl: '',
        originalImageUrl: null,
        hasOriginalProof: false,
        viewLevel: 'LEGACY_REDACTED_ONLY',
        isRedactedForViewer: true,
      };
    }
    if (isSensitiveId) {
      return {
        ...cleaned,
        imageUrl: redactedUrl,
        originalImageUrl: null,
        hasOriginalProof: false,
        viewLevel: 'PARTIAL_STAFF_REDACTED',
        isRedactedForViewer: true,
      };
    }
    if (hasValidOriginal && attId && sessionId) {
      const originalUrl = buildAdminAttachmentOriginalImageUrl(sessionId, attId);
      return {
        ...cleaned,
        imageUrl: originalUrl,
        originalImageUrl: originalUrl,
        redactedUrl,
        hasOriginalProof: true,
        viewLevel: 'FULL_UNREDACTED',
        isRedactedForViewer: false,
        badgeLabelVi:
          typeof cleaned.badgeLabelVi === 'string' &&
          cleaned.badgeLabelVi.includes('Quyền Admin')
            ? cleaned.badgeLabelVi
            : '👁️ Hiển thị đầy đủ (Quyền Admin) · CSKH đã che SĐT, Địa chỉ',
      };
    }
    return {
      ...cleaned,
      imageUrl: redactedUrl,
      originalImageUrl: null,
      hasOriginalProof: false,
      viewLevel: 'LEGACY_REDACTED_ONLY',
      isRedactedForViewer: true,
    };
  }

  delete cleaned.hasOriginalForSuperAdmin;
  delete cleaned.has_original_for_super_admin;
  return {
    ...cleaned,
    imageUrl: redactedUrl,
    originalImageUrl: null,
    hasOriginalProof: false,
    viewLevel: 'PARTIAL_STAFF_REDACTED',
    isRedactedForViewer: true,
    badgeLabelVi: isSensitiveId
      ? '🔒 Đã tự động che giấy tờ tùy thân (CCCD/Thẻ)'
      : '🔒 Đã che một phần PII (Chế độ CSKH)',
  };
}

export function projectChatProofAndOrderByRole<T>(
  payload: T,
  userOrRoles: Pick<JwtAccessPayload, 'roles'> | readonly Role[],
  options?: { sessionId?: string; preserveRoleCostAccess?: boolean },
): T {
  const roles: readonly Role[] = Array.isArray(userOrRoles)
    ? userOrRoles
    : (userOrRoles as Pick<JwtAccessPayload, 'roles'>).roles;
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const stripped = stripUnmaskedPiiFields(payload);
  const seen = new WeakSet<object>();

  const visit = (value: unknown, currentSessionId?: string): unknown => {
    if (value === null || value === undefined || typeof value !== 'object') {
      return value;
    }
    if (value instanceof Date) {
      return new Date(value.getTime());
    }
    if (seen.has(value)) {
      return undefined;
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => visit(item, currentSessionId));
      }
      const rec = value as Record<string, unknown>;
      const nestedSession =
        rec.session && typeof rec.session === 'object' && !Array.isArray(rec.session)
          ? (rec.session as Record<string, unknown>)
          : null;
      const effectiveSessionId =
        currentSessionId ||
        (typeof rec.sessionId === 'string' && rec.sessionId.trim()) ||
        (typeof nestedSession?.id === 'string' && nestedSession.id.trim()) ||
        (rec.sessionCode !== undefined && typeof rec.id === 'string' ? rec.id.trim() : '') ||
        undefined;

      if (isAttachmentCandidateRecord(rec)) {
        const projectedAtt = projectSingleAttachmentByRole(
          rec,
          isSuperAdmin,
          effectiveSessionId,
        );
        const outAtt: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(projectedAtt)) {
          const lower = k.toLowerCase();
          if (!isSuperAdmin && PARTIAL_STAFF_PHONE_KEYS.has(lower)) {
            outAtt[k] = maskStaffPhoneMiddle(v);
          } else if (!isSuperAdmin && PARTIAL_STAFF_EMAIL_KEYS.has(lower)) {
            outAtt[k] = maskStaffEmailMiddle(v);
          } else if (!isSuperAdmin && PARTIAL_STAFF_TAX_CODE_KEYS.has(lower)) {
            outAtt[k] = maskStaffTaxCodeMiddle(v);
          } else if (!isSuperAdmin && PARTIAL_STAFF_ADDRESS_KEYS.has(lower)) {
            outAtt[k] =
              typeof v === 'string'
                ? maskStaffAddressWardDistrictProvince(v)
                : visit(v, effectiveSessionId);
          } else if (!isSuperAdmin && PARTIAL_STAFF_ACCOUNT_KEYS.has(lower)) {
            outAtt[k] = maskStaffBankAccountLast4(v);
          } else {
            outAtt[k] = visit(v, effectiveSessionId);
          }
        }
        return outAtt;
      }

      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(rec)) {
        const lower = key.toLowerCase();
        if (ADMIN_RAW_STORAGE_STRIP_KEYS.has(lower)) {
          continue;
        }
        if (!isSuperAdmin) {
          if (
            lower === 'originalimageurl' ||
            lower === 'original_image_url' ||
            lower === 'xmlcontent' ||
            lower === 'xml_content'
          ) {
            out[key] = null;
            continue;
          }
          if (
            lower === 'hasoriginalforsuperadmin' ||
            lower === 'has_original_for_super_admin'
          ) {
            continue;
          }
          if (lower === 'visibilitylevel' || lower === 'visibility_level') {
            out[key] = ChatProofViewLevel.PARTIAL_STAFF_REDACTED;
            continue;
          }
          if (PARTIAL_STAFF_PHONE_KEYS.has(lower)) {
            out[key] = maskStaffPhoneMiddle(entry);
            continue;
          }
          if (PARTIAL_STAFF_EMAIL_KEYS.has(lower)) {
            out[key] = maskStaffEmailMiddle(entry);
            continue;
          }
          if (PARTIAL_STAFF_TAX_CODE_KEYS.has(lower)) {
            out[key] = maskStaffTaxCodeMiddle(entry);
            continue;
          }
          if (PARTIAL_STAFF_ADDRESS_KEYS.has(lower)) {
            out[key] =
              typeof entry === 'string'
                ? maskStaffAddressWardDistrictProvince(entry)
                : visit(entry, effectiveSessionId);
            continue;
          }
          if (PARTIAL_STAFF_ACCOUNT_KEYS.has(lower)) {
            out[key] = maskStaffBankAccountLast4(entry);
            continue;
          }
        }
        out[key] = visit(entry, effectiveSessionId);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  };

  const projected = visit(stripped, options?.sessionId) as T;
  if (isSuperAdmin) {
    return projected;
  }
  return redactBffLayer5Fields(
    projected,
    options?.preserveRoleCostAccess ? roles : [Role.ORDER_STAFF],
  );
}

export function projectAdminOrderPiiByUser<T>(payload: T, user: JwtAccessPayload): T {
  const effectiveRoles =
    user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified === true
      ? user.roles
      : user.roles.filter((r) => r !== Role.SUPER_ADMIN);
  return projectChatProofAndOrderByRole(
    redactBffLayer5Fields(payload, user.roles, user.permissions),
    effectiveRoles,
    { preserveRoleCostAccess: true },
  );
}
