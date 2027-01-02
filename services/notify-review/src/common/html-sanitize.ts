import { BadRequestException } from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';

const ALLOWED_TAGS = new Set([
  'a', 'article', 'b', 'blockquote', 'br', 'center', 'code', 'div', 'em',
  'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img',
  'li', 'ol', 'p', 'pre', 's', 'section', 'small', 'span', 'strong', 'sub',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

const DROP_CONTENT_TAGS = new Set([
  'script', 'style', 'svg', 'math', 'iframe', 'object', 'embed',
  'applet', 'noscript', 'template', 'textarea', 'title', 'xmp',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp']);

const GLOBAL_ATTRS = new Set(['style', 'align', 'valign', 'width', 'height', 'dir', 'title', 'role']);
const TAG_ATTRS: Record<string, ReadonlySet<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height', 'border']),
  table: new Set(['cellpadding', 'cellspacing', 'border', 'bgcolor']),
  tr: new Set(['bgcolor']),
  td: new Set(['colspan', 'rowspan', 'bgcolor']),
  th: new Set(['colspan', 'rowspan', 'bgcolor']),
};

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function safeFromCodePoint(code: number): string {
  if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return '';
  }
  return String.fromCodePoint(code);
}

function decodeHtmlEntities(value: string): string {
  let current = value;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current
      .replace(/&#x([0-9a-f]{1,8});?/gi, (_, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)))
      .replace(/&#([0-9]{1,10});?/g, (_, dec: string) => safeFromCodePoint(Number.parseInt(dec, 10)))
      .replace(/&colon;/gi, ':')
      .replace(/&tab;/gi, '\t')
      .replace(/&newline;/gi, '\n')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&');
    if (next === current) break;
    current = next;
  }
  return current;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isSafeRelativePath(url: string, prefixes: readonly string[]): boolean {
  if (url.startsWith('//') || url.includes('\\') || url.includes('..') || /\s/.test(url) || hasAsciiControlChar(url)) {
    return false;
  }
  return prefixes.some((p) => url.startsWith(p) && url.length > p.length);
}

function sanitizeAttributeUrl(rawValue: string, allowMailto: boolean): string | null {
  const decoded = decodeHtmlEntities(rawValue).trim();
  if (!decoded || hasAsciiControlChar(decoded) || decoded.includes('\\') || decoded.startsWith('//') || /\s/.test(decoded)) {
    return null;
  }
  if (isSafeRelativePath(decoded, ['/storage/', '/media/'])) {
    return decoded;
  }
  try {
    const parsed = new URL(decoded);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return !parsed.username && !parsed.password && parsed.hostname.length > 0 ? decoded : null;
    }
    if (allowMailto && parsed.protocol === 'mailto:' && parsed.pathname.includes('@')) {
      return decoded;
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeInlineStyle(rawValue: string): string | null {
  const decoded = decodeHtmlEntities(rawValue).trim();
  if (!decoded || hasAsciiControlChar(decoded)) return null;
  const cleaned = decoded
    .split(';')
    .map((decl) => decl.trim())
    .filter((decl) => {
      if (!decl || !decl.includes(':')) return false;
      const lower = decl.toLowerCase();
      return !(
        lower.includes('expression(') ||
        lower.includes('url(') ||
        lower.includes('@import') ||
        lower.includes('javascript:') ||
        lower.includes('vbscript:') ||
        lower.includes('data:') ||
        lower.includes('behavior:') ||
        lower.includes('-moz-binding')
      );
    })
    .join(';');
  return cleaned || null;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function findClosingTagEnd(html: string, from: number, tagName: string): number {
  const lower = html.toLowerCase();
  const needle = `</${tagName}`;
  let idx = lower.indexOf(needle, from);
  while (idx !== -1) {
    const after = idx + needle.length;
    const nextCode = after < html.length ? html.charCodeAt(after) : 62;
    if (nextCode === 62 || isWhitespace(nextCode) || nextCode === 47) {
      const gt = html.indexOf('>', after);
      return gt === -1 ? html.length : gt + 1;
    }
    idx = lower.indexOf(needle, after);
  }
  return -1;
}

/**
 * Strict state-machine HTML tokenizer + allowlist sanitizer for marketing broadcast emails.
 * Zero regex tag-matching; neutralizes quoted-`>` breakouts, `<svg/onload>`, entity-encoded URIs,
 * nested `<<script>>` evasion, and unquoted event attributes.
 */
export function sanitizeMarketingHtml(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';

  const len = rawHtml.length;
  let i = 0;
  let out = '';

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      out += rawHtml.slice(i);
      break;
    }
    if (lt > i) out += rawHtml.slice(i, lt);

    // Comments `<!-- ... -->` and declarations `<!...>` / processing instructions `<?...?>`
    if (rawHtml.startsWith('<!--', lt)) {
      const end = rawHtml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    const nextCode = lt + 1 < len ? rawHtml.charCodeAt(lt + 1) : 0;
    if (nextCode === 33 || nextCode === 63) {
      const gt = rawHtml.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    let p = lt + 1;
    const isClosing = p < len && rawHtml.charCodeAt(p) === 47;
    if (isClosing) p += 1;

    if (p >= len || !isAsciiLetter(rawHtml.charCodeAt(p))) {
      out += '&lt;';
      i = lt + 1;
      continue;
    }

    const nameStart = p;
    while (p < len && isTagNameChar(rawHtml.charCodeAt(p))) p += 1;
    const tagName = rawHtml.slice(nameStart, p).toLowerCase();

    // Parse attributes with proper quote state machine; abort malformed tags on unquoted `<`
    const attrs: Array<[string, string]> = [];
    let selfClosing = false;
    let malformedAtLt = -1;

    while (p < len) {
      while (p < len && isWhitespace(rawHtml.charCodeAt(p))) p += 1;
      if (p >= len) break;
      const ch = rawHtml.charCodeAt(p);
      if (ch === 62) { // `>`
        p += 1;
        break;
      }
      if (ch === 47) { // `/`
        if (p + 1 < len && rawHtml.charCodeAt(p + 1) === 62) {
          selfClosing = true;
        }
        p += 1;
        continue;
      }
      if (ch === 60) { // unquoted `<` inside tag -> malformed nested tag
        malformedAtLt = p;
        break;
      }

      const attrStart = p;
      while (p < len) {
        const c = rawHtml.charCodeAt(p);
        if (isWhitespace(c) || c === 61 || c === 62 || c === 47 || c === 60) break;
        p += 1;
      }
      const attrName = rawHtml.slice(attrStart, p).toLowerCase();
      let attrVal = '';

      while (p < len && isWhitespace(rawHtml.charCodeAt(p))) p += 1;
      if (p < len && rawHtml.charCodeAt(p) === 61) { // `=`
        p += 1;
        while (p < len && isWhitespace(rawHtml.charCodeAt(p))) p += 1;
        if (p < len && (rawHtml.charCodeAt(p) === 34 || rawHtml.charCodeAt(p) === 39)) {
          const quote = rawHtml.charCodeAt(p);
          p += 1;
          const valStart = p;
          while (p < len && rawHtml.charCodeAt(p) !== quote) p += 1;
          attrVal = rawHtml.slice(valStart, p);
          if (p < len) p += 1;
        } else {
          const valStart = p;
          while (p < len) {
            const c = rawHtml.charCodeAt(p);
            if (isWhitespace(c) || c === 62 || c === 60) break;
            p += 1;
          }
          attrVal = rawHtml.slice(valStart, p);
        }
      }
      if (attrName) attrs.push([attrName, attrVal]);
    }

    if (malformedAtLt !== -1) {
      out += '&lt;' + rawHtml.slice(lt + 1, malformedAtLt);
      i = malformedAtLt;
      continue;
    }

    i = p;

    if (DROP_CONTENT_TAGS.has(tagName)) {
      if (!isClosing && !selfClosing && tagName !== 'embed') {
        const closeEnd = findClosingTagEnd(rawHtml, i, tagName);
        if (closeEnd !== -1) {
          i = closeEnd;
        } else if (RAW_TEXT_TAGS.has(tagName)) {
          i = len;
        }
      }
      continue;
    }

    if (!ALLOWED_TAGS.has(tagName)) continue;

    if (isClosing) {
      if (!VOID_TAGS.has(tagName)) out += `</${tagName}>`;
      continue;
    }

    const tagSpecific = TAG_ATTRS[tagName];
    const safeAttrs: string[] = [];
    for (const [name, rawVal] of attrs) {
      if (name.startsWith('on')) continue;
      if (!GLOBAL_ATTRS.has(name) && !tagSpecific?.has(name)) continue;

      if (name === 'href') {
        const safeUrl = sanitizeAttributeUrl(rawVal, true);
        if (safeUrl) safeAttrs.push(`href="${escapeAttr(safeUrl)}"`);
      } else if (name === 'src') {
        const safeUrl = sanitizeAttributeUrl(rawVal, false);
        if (safeUrl) safeAttrs.push(`src="${escapeAttr(safeUrl)}"`);
      } else if (name === 'style') {
        const safeStyle = sanitizeInlineStyle(rawVal);
        if (safeStyle) safeAttrs.push(`style="${escapeAttr(safeStyle)}"`);
      } else if (name === 'target') {
        const t = rawVal.trim().toLowerCase();
        if (t === '_blank' || t === '_self') safeAttrs.push(`target="${t}"`);
      } else {
        safeAttrs.push(`${name}="${escapeAttr(decodeHtmlEntities(rawVal))}"`);
      }
    }

    const attrStr = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
    out += VOID_TAGS.has(tagName) ? `<${tagName}${attrStr} />` : `<${tagName}${attrStr}>`;
  }

  return out.trim();
}

/**
 * Strictly validates and returns an `http:` or `https:` URL string, or `null` if invalid/unsafe.
 */
export function sanitizeSafeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || hasAsciiControlChar(trimmed) || trimmed.includes('\\') || /\s/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return null;
    }
    return parsed.hostname.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Validates `packPhotoUrl` for order-packed email rendering: strictly `/storage/`, `/media/`, or valid `https://`.
 */
export function sanitizePackPhotoUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || hasAsciiControlChar(trimmed) || trimmed.includes('\\') || /\s/.test(trimmed)) {
    return null;
  }
  if (isSafeRelativePath(trimmed, ['/storage/', '/media/'])) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.hostname.length > 0) {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Validates marketing broadcast CTA URL at creation time (strictly `http:` or `https:`).
 */
export function assertValidMarketingCtaUrl(rawUrl: string | null | undefined): string | null {
  if (rawUrl === null || rawUrl === undefined) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const safe = sanitizeSafeHttpUrl(trimmed);
  if (!safe) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'ctaUrl must be a valid http:// or https:// URL.',
      details: { ctaUrl: trimmed.slice(0, 120) },
    });
  }
  return safe;
}

/**
 * Sanitizes product image URLs used in marketing emails (`http:`, `https:`, or safe internal media paths).
 */
export function sanitizeMarketingImageUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || hasAsciiControlChar(trimmed)) return null;
  if (isSafeRelativePath(trimmed, ['/storage/', '/media/', '/images/', '/uploads/'])) {
    return trimmed;
  }
  return sanitizeSafeHttpUrl(trimmed);
}
