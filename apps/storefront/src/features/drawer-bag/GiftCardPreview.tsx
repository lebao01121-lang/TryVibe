'use client';

import { useId } from 'react';

export interface GiftCardPreviewProps {
  note: string;
  visible?: boolean;
  inline?: boolean;
  onChange?: (nextValue: string) => void;
  maxLength?: number;
}

/**
 * Unified sharp YaMe gift card preview & editable studio handwritten card.
 */
export function GiftCardPreview({
  note,
  visible = true,
  inline = true,
  onChange,
  maxLength = 140,
}: GiftCardPreviewProps) {
  const inputId = useId();
  const trimmed = note.trim();
  const isEmpty = trimmed.length === 0;

  if (onChange) {
    return (
      <div data-testid="studio-gift-card" className="space-y-2">
        <div className="flex items-center justify-between">
          <label
            htmlFor={inputId}
            className="text-[11px] font-medium tracking-[0.16em] uppercase text-[#111111]"
          >
            Lời nhắn thiệp quà tặng
          </label>
          <span className="font-mono text-[11px] tabular-nums text-[#666660]">
            {note.length}/{maxLength}
          </span>
        </div>

        <div className="relative rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-3">
          <div className="relative rounded-none border border-[#202020]/20 bg-[#FFFFFF] px-4 py-3">
            <div className="flex items-center justify-between border-b border-[#EEEEEE] pb-1.5">
              <span className="text-[10px] font-semibold tracking-[0.18em] uppercase text-[#666660]">
                GIFT CARD · TRYVIBE MEN
              </span>
              <span className="text-[11px] font-semibold tracking-[0.12em] text-[#111111]">
                T&amp;V
              </span>
            </div>
            <textarea
              id={inputId}
              data-testid="studio-gift-note-input"
              rows={2}
              maxLength={maxLength}
              value={note}
              onChange={(event) =>
                onChange(event.target.value.slice(0, maxLength))
              }
              placeholder="Chúc anh luôn phong độ và vững bước trên mọi hành trình..."
              aria-label="Lời nhắn thiệp viết tay"
              className="mt-2 w-full resize-none border-0 bg-transparent p-0 text-[18px] leading-snug text-[#111111] outline-none"
              style={{
                fontFamily: 'var(--cursive, var(--font-dancing-script), cursive)',
              }}
            />
            <div className="mt-1 flex items-center justify-between text-[10px] text-[#666660]">
              <span>Thiệp giấy mỹ thuật tối giản</span>
              <span className="font-medium text-[#111111]">— TryVibe</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      aria-hidden={inline ? undefined : true}
      className="order__card relative mx-auto flex w-full max-w-[380px] flex-col rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 text-[#111111]"
      style={{
        aspectRatio: '3 / 2',
        opacity: visible ? 1 : 0.6,
      }}
    >
      <span
        className="pointer-events-none absolute inset-[10px] rounded-none border border-[#E5E5E3]"
        aria-hidden="true"
      />
      <span className="order__mono text-center text-base font-semibold tracking-[0.14em] text-[#111111]">
        T<span className="mx-0.5 text-xs font-normal text-[#666660]">&amp;</span>V
      </span>
      <p
        id={inline ? undefined : 'odCard'}
        className={`my-2 flex flex-1 items-center justify-center overflow-hidden text-center text-[clamp(16px,1.7vw,21px)] leading-snug break-words ${
          isEmpty ? 'is-empty text-[#666660] opacity-75' : 'text-[#111111]'
        }`}
        style={{
          fontFamily: 'var(--cursive, var(--font-dancing-script), cursive)',
        }}
      >
        {isEmpty ? 'Viết vài dòng gửi tặng người nhận…' : note}
      </p>
      <span className="order__sign text-right text-xs text-[#666660]">
        — TryVibe Fashion Store
      </span>
    </div>
  );
}
