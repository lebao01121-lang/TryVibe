/**
 * PII masking & verification helpers for Public Order Lookup (`GET /v1/orders/public/lookup`).
 */

export function normalizePhoneForCompare(phone: string | null | undefined): string {
  if (!phone) {
    return '';
  }
  const digits = phone.replace(/[^0-9]/g, '');
  if (digits.startsWith('84') && digits.length >= 10) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

export function normalizeEmailForCompare(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

export function maskPhoneNumber(phone: string | null | undefined): string | null {
  const clean = (phone ?? '').trim();
  if (!clean) {
    return null;
  }
  const digits = clean.replace(/[^0-9]/g, '');
  if (digits.length < 6) {
    return '***';
  }
  return `${digits.slice(0, 3)}***${digits.slice(-3)}`;
}

export function maskEmailAddress(email: string | null | undefined): string | null {
  const clean = (email ?? '').trim();
  if (!clean || !clean.includes('@')) {
    return null;
  }
  const [local, domain] = clean.split('@');
  if (!local || !domain) {
    return null;
  }
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export function maskRecipientName(name: string | null | undefined): string {
  const clean = (name ?? '').trim();
  if (!clean) {
    return 'Khách hàng Atelier';
  }
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    const word = parts[0]!;
    return word.length <= 2 ? `${word[0]}*` : `${word.slice(0, 2)}***`;
  }
  return parts
    .map((part, idx) => {
      if (idx === 0 || idx === parts.length - 1) {
        return part.length <= 1 ? '*' : `${part[0]}***`;
      }
      return '***';
    })
    .join(' ');
}

export function maskStreetLine(street: string | null | undefined): string {
  const clean = (street ?? '').trim();
  if (!clean) {
    return '***';
  }
  if (clean.length <= 6) {
    return '***';
  }
  return `${clean.slice(0, 4)}***${clean.slice(-3)}`;
}
