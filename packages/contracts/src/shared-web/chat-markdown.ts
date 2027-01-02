import { hasControlChars } from './common-utils';

export type ChatMarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: Array<{ index: string; text: string }> }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' };

export type ChatMarkdownInlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'boldItalic'; children: ChatMarkdownInlineToken[] }
  | { type: 'strong'; children: ChatMarkdownInlineToken[] }
  | { type: 'em'; children: ChatMarkdownInlineToken[] }
  | { type: 'link'; label: string; href: string; external: boolean };

const SAFE_RELATIVE_BASE_ORIGIN = 'https://tryvibe.local';

const INLINE_TOKEN_SOURCE =
  '(`[^`\\n]+`|\\*\\*\\*[^*\\n]+?\\*\\*\\*|\\*\\*[^*\\n]+?\\*\\*|__[^_\\n]+?__|\\[[^\\]\\n]+\\]\\([^)\\n]+\\)|\\*[^*\\n]+?\\*|(?<![\\p{L}\\p{N}])_[^_\\n]+?_(?![\\p{L}\\p{N}]))';

/** SEC-18: rejects control chars, backslash authority (/\evil, /%5Cevil), protocol-relative //, and non-http(s) schemes. */
export function isSafeHref(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  if (hasControlChars(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed)) return false;

  if (trimmed.startsWith('/')) {
    if (
      trimmed.startsWith('//') ||
      trimmed.includes('\\') ||
      /%5c/i.test(trimmed)
    ) {
      return false;
    }
    try {
      const parsed = new URL(trimmed, SAFE_RELATIVE_BASE_ORIGIN);
      return (
        parsed.origin === SAFE_RELATIVE_BASE_ORIGIN &&
        parsed.pathname.startsWith('/') &&
        !parsed.pathname.startsWith('//')
      );
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return (
    cells.length >= 2 &&
    cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, '')))
  );
}

function looksLikeTableHeader(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|') && splitTableRow(trimmed).length >= 2;
}

function isHorizontalRule(line: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(line.trim());
}

function parseUnorderedItem(line: string): string | null {
  const match = line.match(/^\s*(?:[-*•])\s+(.+)$/);
  return match ? match[1]!.trim() : null;
}

function parseOrderedItem(
  line: string,
): { index: string; text: string } | null {
  const match = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
  return match ? { index: match[1]!, text: match[2]!.trim() } : null;
}

function parseHeading(line: string): { level: number; text: string } | null {
  const match = line.match(/^\s*(#{1,3})\s+(.+?)\s*#*$/);
  return match ? { level: match[1]!.length, text: match[2]!.trim() } : null;
}

function parseBlockquote(line: string): string | null {
  const match = line.match(/^\s*>\s?(.*)$/);
  return match ? match[1]!.trim() : null;
}

export function parseMarkdownBlocks(raw: string): ChatMarkdownBlock[] {
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks: ChatMarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    const heading = parseHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, text: heading.text });
      i += 1;
      continue;
    }

    if (
      i + 1 < lines.length &&
      looksLikeTableHeader(line) &&
      isTableSeparatorLine(lines[i + 1]!)
    ) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes('|')) break;
        const cells = splitTableRow(rowLine);
        if (cells.length === 0) break;
        rows.push(cells);
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    const quoteLine = parseBlockquote(line);
    if (quoteLine !== null) {
      const quoteLines: string[] = [quoteLine];
      i += 1;
      while (i < lines.length) {
        const next = parseBlockquote(lines[i]!);
        if (next === null) break;
        quoteLines.push(next);
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    const ulFirst = parseUnorderedItem(line);
    if (ulFirst !== null) {
      const items: string[] = [ulFirst];
      i += 1;
      while (i < lines.length) {
        const next = parseUnorderedItem(lines[i]!);
        if (next === null) break;
        items.push(next);
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    const olFirst = parseOrderedItem(line);
    if (olFirst !== null) {
      const items: Array<{ index: string; text: string }> = [olFirst];
      i += 1;
      while (i < lines.length) {
        const next = parseOrderedItem(lines[i]!);
        if (next === null) break;
        items.push(next);
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const paragraphLines: string[] = [line.trimEnd()];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i]!;
      if (
        !nextLine.trim() ||
        isHorizontalRule(nextLine) ||
        parseHeading(nextLine) !== null ||
        parseUnorderedItem(nextLine) !== null ||
        parseOrderedItem(nextLine) !== null ||
        parseBlockquote(nextLine) !== null ||
        (i + 1 < lines.length &&
          looksLikeTableHeader(nextLine) &&
          isTableSeparatorLine(lines[i + 1]!))
      ) {
        break;
      }
      paragraphLines.push(nextLine.trimEnd());
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paragraphLines });
  }

  return blocks;
}

export function tokenizeInlineMarkdown(text: string): ChatMarkdownInlineToken[] {
  const tokens: ChatMarkdownInlineToken[] = [];
  const regex = new RegExp(INLINE_TOKEN_SOURCE, 'gu');
  let lastIndex = 0;

  let match = regex.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }

    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      tokens.push({ type: 'code', text: token.slice(1, -1) });
    } else if (
      token.startsWith('***') &&
      token.endsWith('***') &&
      token.length > 6
    ) {
      tokens.push({
        type: 'boldItalic',
        children: tokenizeInlineMarkdown(token.slice(3, -3)),
      });
    } else if (
      ((token.startsWith('**') && token.endsWith('**')) ||
        (token.startsWith('__') && token.endsWith('__'))) &&
      token.length > 4
    ) {
      tokens.push({
        type: 'strong',
        children: tokenizeInlineMarkdown(token.slice(2, -2)),
      });
    } else if (
      ((token.startsWith('*') && token.endsWith('*')) ||
        (token.startsWith('_') && token.endsWith('_'))) &&
      token.length > 2
    ) {
      tokens.push({
        type: 'em',
        children: tokenizeInlineMarkdown(token.slice(1, -1)),
      });
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)$/);
      if (linkMatch && isSafeHref(linkMatch[2]!)) {
        const href = linkMatch[2]!.trim();
        tokens.push({
          type: 'link',
          label: linkMatch[1]!,
          href,
          external: href.startsWith('http://') || href.startsWith('https://'),
        });
      } else {
        tokens.push({ type: 'text', text: token });
      }
    } else {
      tokens.push({ type: 'text', text: token });
    }

    lastIndex = regex.lastIndex;
    match = regex.exec(text);
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return tokens;
}
