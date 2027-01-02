'use client';

import { Fragment, type ReactNode } from 'react';
import {
  isSafeHref,
  parseMarkdownBlocks,
  tokenizeInlineMarkdown,
  type ChatMarkdownInlineToken,
} from '@atelier/contracts';

export { isSafeHref };

export interface StorefrontChatMarkdownProps {
  content: string;
  tone?: 'assistant' | 'human' | 'error';
  className?: string;
}

function renderInlineTokens(
  tokens: ChatMarkdownInlineToken[],
  tone: 'assistant' | 'human' | 'error',
  keyPrefix: string,
): ReactNode[] {
  const strongClass =
    tone === 'error'
      ? 'font-semibold text-[#C81E1E]'
      : tone === 'human'
        ? 'font-semibold text-[#15803D]'
        : 'font-semibold text-[#111111]';

  const codeClass =
    tone === 'error'
      ? 'rounded-md border border-[#C81E1E]/25 bg-[#FEF2F2] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#C81E1E]'
      : tone === 'human'
        ? 'rounded-md border border-emerald-700/20 bg-emerald-100/70 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-950'
        : 'rounded-md border border-[#E5E5E3] bg-[#F6F6F5] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#111111]';

  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'code':
        return (
          <code key={key} className={codeClass}>
            {token.text}
          </code>
        );
      case 'boldItalic':
        return (
          <strong key={key} className={`${strongClass} italic`}>
            {renderInlineTokens(token.children, tone, key)}
          </strong>
        );
      case 'strong':
        return (
          <strong key={key} className={strongClass}>
            {renderInlineTokens(token.children, tone, key)}
          </strong>
        );
      case 'em':
        return (
          <em key={key} className="italic">
            {renderInlineTokens(token.children, tone, key)}
          </em>
        );
      case 'link':
        return (
          <a
            key={key}
            href={token.href}
            {...(token.external
              ? { target: '_blank', rel: 'noopener noreferrer' }
              : {})}
            className="font-medium underline decoration-[#111111]/45 underline-offset-2 transition-colors hover:text-[#666660]"
          >
            {token.label}
          </a>
        );
      case 'text':
      default:
        return token.text;
    }
  });
}

function renderInlineMarkdown(
  text: string,
  tone: 'assistant' | 'human' | 'error',
  keyPrefix: string,
): ReactNode[] {
  return renderInlineTokens(tokenizeInlineMarkdown(text), tone, keyPrefix);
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
      ? 'bg-[#C81E1E]/75'
      : tone === 'human'
        ? 'bg-emerald-700/80'
        : 'bg-[#111111]';

  const olNumberClass =
    tone === 'error'
      ? 'text-[#C81E1E]'
      : tone === 'human'
        ? 'text-emerald-800'
        : 'text-[#111111]';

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
                className="my-2 border-0 border-t border-[#E5E5E3]"
              />
            );

          case 'heading': {
            const sizeClass =
              block.level === 1
                ? 'text-[15.5px] font-semibold tracking-tight text-[#111111]'
                : block.level === 2
                  ? 'text-[13.5px] font-semibold tracking-[0.01em] text-[#111111]'
                  : 'text-[12px] font-semibold uppercase tracking-[0.08em] text-[#666660]';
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
                className="border-l-2 border-[#111111]/35 pl-3 text-[12.5px] italic text-[#666660]"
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
                className="sf-chat-scroll my-1.5 w-full overflow-x-auto rounded-lg border border-[#E5E5E3] bg-[#FFFFFF]"
              >
                <table className="w-full min-w-[320px] border-collapse text-left text-[11.5px] tabular-nums">
                  <thead>
                    <tr className="border-b border-[#E5E5E3] bg-[#F6F6F5]">
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={`${blockKey}-th-${hIdx}`}
                          className="whitespace-nowrap px-2.5 py-1.5 text-[10.5px] font-semibold tracking-[0.06em] text-[#111111]"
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
                        className="border-b border-[#E5E5E3] last:border-b-0 odd:bg-[#FFFFFF] even:bg-[#F6F6F5]/65"
                      >
                        {block.headers.map((_, cIdx) => (
                          <td
                            key={`${blockKey}-td-${rIdx}-${cIdx}`}
                            className="px-2.5 py-1.5 align-top text-[#111111]"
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
