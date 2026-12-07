'use client';

import { Fragment, type ReactNode } from 'react';

export interface StorefrontChatMarkdownProps {
  content: string;
  tone?: 'assistant' | 'human' | 'error';
  className?: string;
}

type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: Array<{ index: string; text: string }> }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' };

function isSafeHref(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return stripped.split('|').map((cell) => cell.trim());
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
  if (!trimmed.includes('|')) return false;
  return splitTableRow(trimmed).length >= 2;
}

function isHorizontalRule(line: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(line.trim());
}

function parseUnorderedItem(line: string): string | null {
  const match = line.match(/^\s*(?:[-*•])\s+(.+)$/);
  return match ? match[1].trim() : null;
}

function parseOrderedItem(
  line: string,
): { index: string; text: string } | null {
  const match = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
  return match ? { index: match[1], text: match[2].trim() } : null;
}

function parseHeading(line: string): { level: number; text: string } | null {
  const match = line.match(/^\s*(#{1,3})\s+(.+?)\s*#*$/);
  if (!match) return null;
  return { level: match[1].length, text: match[2].trim() };
}

function parseBlockquote(line: string): string | null {
  const match = line.match(/^\s*>\s?(.*)$/);
  return match ? match[1].trim() : null;
}

function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Heading (#, ##, ###)
    const heading = parseHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, text: heading.text });
      i += 1;
      continue;
    }

    // Markdown table (header + separator + rows)
    if (
      i + 1 < lines.length &&
      looksLikeTableHeader(line) &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes('|')) break;
        const cells = splitTableRow(rowLine);
        if (cells.length === 0) break;
        rows.push(cells);
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    const quoteLine = parseBlockquote(line);
    if (quoteLine !== null) {
      const quoteLines: string[] = [quoteLine];
      i += 1;
      while (i < lines.length) {
        const nextQuote = parseBlockquote(lines[i]);
        if (nextQuote === null) break;
        quoteLines.push(nextQuote);
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    const ulFirst = parseUnorderedItem(line);
    if (ulFirst !== null) {
      const items: string[] = [ulFirst];
      i += 1;
      while (i < lines.length) {
        const nextUl = parseUnorderedItem(lines[i]);
        if (nextUl === null) break;
        items.push(nextUl);
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    const olFirst = parseOrderedItem(line);
    if (olFirst !== null) {
      const items: Array<{ index: string; text: string }> = [olFirst];
      i += 1;
      while (i < lines.length) {
        const nextOl = parseOrderedItem(lines[i]);
        if (nextOl === null) break;
        items.push(nextOl);
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph: collect contiguous non-block lines
    const paragraphLines: string[] = [line.trimEnd()];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i];
      if (!nextLine.trim()) break;
      if (
        isHorizontalRule(nextLine) ||
        parseHeading(nextLine) !== null ||
        parseUnorderedItem(nextLine) !== null ||
        parseOrderedItem(nextLine) !== null ||
        parseBlockquote(nextLine) !== null ||
        (i + 1 < lines.length &&
          looksLikeTableHeader(nextLine) &&
          isTableSeparatorLine(lines[i + 1]))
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

const INLINE_TOKEN_PATTERN =
  /(`[^`\n]+`|\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|__[^_\n]+?__|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+?\*|(?<![\p{L}\p{N}])_[^_\n]+?_(?![\p{L}\p{N}]))/gu;

function renderInlineMarkdown(
  text: string,
  tone: 'assistant' | 'human' | 'error',
  keyPrefix: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const regex = new RegExp(INLINE_TOKEN_PATTERN.source, 'gu');
  let lastIndex = 0;
  let tokenIdx = 0;

  const strongClass =
    tone === 'error'
      ? 'font-semibold text-[#7A2222]'
      : tone === 'human'
        ? 'font-semibold text-[#0F2B1F]'
        : 'font-semibold text-[#1C1410]';

  const codeClass =
    tone === 'error'
      ? 'rounded-md border border-[#8B2E2E]/25 bg-[#FCEAE8] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#7A2222]'
      : tone === 'human'
        ? 'rounded-md border border-emerald-700/20 bg-emerald-100/70 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-950'
        : 'rounded-md border border-[#E6DAC6] bg-[#F4EBDA]/85 px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#6B4E23]';

  let match: RegExpExecArray | null = regex.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${tokenIdx}`;
    tokenIdx += 1;

    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      nodes.push(
        <code key={key} className={codeClass}>
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      token.startsWith('***') &&
      token.endsWith('***') &&
      token.length > 6
    ) {
      nodes.push(
        <strong key={key} className={`${strongClass} italic`}>
          {renderInlineMarkdown(token.slice(3, -3), tone, key)}
        </strong>,
      );
    } else if (
      ((token.startsWith('**') && token.endsWith('**')) ||
        (token.startsWith('__') && token.endsWith('__'))) &&
      token.length > 4
    ) {
      nodes.push(
        <strong key={key} className={strongClass}>
          {renderInlineMarkdown(token.slice(2, -2), tone, key)}
        </strong>,
      );
    } else if (
      ((token.startsWith('*') && token.endsWith('*')) ||
        (token.startsWith('_') && token.endsWith('_'))) &&
      token.length > 2
    ) {
      nodes.push(
        <em key={key} className="italic">
          {renderInlineMarkdown(token.slice(1, -1), tone, key)}
        </em>,
      );
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)$/);
      if (linkMatch && isSafeHref(linkMatch[2])) {
        const label = linkMatch[1];
        const href = linkMatch[2].trim();
        const isExternal = href.startsWith('http://') || href.startsWith('https://');
        nodes.push(
          <a
            key={key}
            href={href}
            {...(isExternal
              ? { target: '_blank', rel: 'noopener noreferrer' }
              : {})}
            className="font-medium underline decoration-[#B08A4A]/70 underline-offset-2 transition-colors hover:text-[#8A672C]"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = regex.lastIndex;
    match = regex.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export function StorefrontChatMarkdown({
  content,
  tone = 'assistant',
  className = '',
}: StorefrontChatMarkdownProps) {
  const blocks = parseMarkdownBlocks(content);

  if (blocks.length === 0) {
    return null;
  }

  const bulletColorClass =
    tone === 'error'
      ? 'bg-[#8B2E2E]/70'
      : tone === 'human'
        ? 'bg-emerald-700/80'
        : 'bg-[#B08A4A]';

  const olNumberClass =
    tone === 'error'
      ? 'text-[#8B2E2E]'
      : tone === 'human'
        ? 'text-emerald-800'
        : 'text-[#8A672C]';

  return (
    <div
      data-testid="storefront-chat-markdown"
      className={`space-y-2 text-[13px] leading-[1.6] ${className}`}
    >
      {blocks.map((block, blockIdx) => {
        const blockKey = `blk-${blockIdx}`;

        switch (block.type) {
          case 'hr':
            return (
              <hr
                key={blockKey}
                className="my-2 border-0 border-t border-[#E6DAC6]"
              />
            );

          case 'heading': {
            const sizeClass =
              block.level === 1
                ? 'font-editorial text-[16px] font-medium tracking-[0.01em] text-[#1C1410]'
                : block.level === 2
                  ? 'text-[13.5px] font-semibold tracking-[0.01em] text-[#1C1410]'
                  : 'text-[12.5px] font-semibold uppercase tracking-[0.08em] text-[#8A672C]';
            return (
              <p key={blockKey} className={`pt-0.5 ${sizeClass}`}>
                {renderInlineMarkdown(block.text, tone, blockKey)}
              </p>
            );
          }

          case 'blockquote':
            return (
              <blockquote
                key={blockKey}
                className="border-l-2 border-[#B08A4A]/70 pl-3 text-[12.5px] italic text-[#5C4B41]"
              >
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={`${blockKey}-q-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, tone, `${blockKey}-q-${lineIdx}`)}
                  </Fragment>
                ))}
              </blockquote>
            );

          case 'ul':
            return (
              <ul key={blockKey} className="space-y-1.5 pl-0.5">
                {block.items.map((item, itemIdx) => (
                  <li
                    key={`${blockKey}-ul-${itemIdx}`}
                    className="flex items-start gap-2"
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-[8px] h-1.5 w-1.5 shrink-0 rounded-full ${bulletColorClass}`}
                    />
                    <span className="min-w-0 flex-1">
                      {renderInlineMarkdown(
                        item,
                        tone,
                        `${blockKey}-ul-${itemIdx}`,
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            );

          case 'ol':
            return (
              <ol key={blockKey} className="space-y-1.5 pl-0.5">
                {block.items.map((item, itemIdx) => (
                  <li
                    key={`${blockKey}-ol-${itemIdx}`}
                    className="flex items-start gap-2"
                  >
                    <span
                      className={`mt-[1px] shrink-0 font-mono text-[11px] font-semibold tabular-nums ${olNumberClass}`}
                    >
                      {item.index}.
                    </span>
                    <span className="min-w-0 flex-1">
                      {renderInlineMarkdown(
                        item.text,
                        tone,
                        `${blockKey}-ol-${itemIdx}`,
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            );

          case 'table':
            return (
              <div
                key={blockKey}
                className="sf-chat-scroll my-1.5 w-full overflow-x-auto rounded-xl border border-[#E6DAC6] bg-[#FBF7EF]/75"
              >
                <table className="w-full min-w-[320px] border-collapse text-left text-[11.5px] tabular-nums">
                  <thead>
                    <tr className="border-b border-[#E6DAC6] bg-[#F4EBDA]">
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={`${blockKey}-th-${hIdx}`}
                          className="whitespace-nowrap px-2.5 py-1.5 text-[10.5px] font-semibold tracking-[0.06em] text-[#5C462A]"
                        >
                          {renderInlineMarkdown(
                            header,
                            tone,
                            `${blockKey}-th-${hIdx}`,
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={`${blockKey}-tr-${rIdx}`}
                        className="border-b border-[#E6DAC6]/75 last:border-b-0 odd:bg-white/75 even:bg-[#FBF7EF]/55"
                      >
                        {block.headers.map((_, cIdx) => (
                          <td
                            key={`${blockKey}-td-${rIdx}-${cIdx}`}
                            className="px-2.5 py-1.5 align-top text-[#2B2019]"
                          >
                            {renderInlineMarkdown(
                              row[cIdx] ?? '',
                              tone,
                              `${blockKey}-td-${rIdx}-${cIdx}`,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'paragraph':
          default:
            return (
              <p key={blockKey} className="break-words">
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={`${blockKey}-p-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, tone, `${blockKey}-p-${lineIdx}`)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
