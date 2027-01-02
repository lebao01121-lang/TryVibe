'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type AtelierToastTone = 'gold' | 'success' | 'warning' | 'error';

export interface AtelierToastDetail {
  message: string;
  tone?: AtelierToastTone;
  durationMs?: number;
}

interface ToastItem {
  id: string;
  message: string;
  tone: AtelierToastTone;
}

export const ATELIER_TOAST_EVENT = 'atelier:toast';

const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_DURATION_MS = 3600;
let toastSequence = 0;

export function showAtelierToast(
  message: string,
  tone: AtelierToastTone = 'gold',
  durationMs = DEFAULT_DURATION_MS,
): void {
  if (typeof window === 'undefined' || !message.trim()) {
    return;
  }
  const detail: AtelierToastDetail = {
    message: message.normalize('NFC').trim(),
    tone,
    durationMs,
  };
  window.dispatchEvent(
    new CustomEvent<AtelierToastDetail>(ATELIER_TOAST_EVENT, { detail }),
  );
}

const TONE_STYLES: Record<
  AtelierToastTone,
  { border: string; dot: string; label: string }
> = {
  gold: {
    border: 'border-white/15 bg-[#111111]/95 text-[#FFFFFF]',
    dot: 'bg-[#FFFFFF]',
    label: 'TryVibe Fashion Store',
  },
  success: {
    border: 'border-[#15803D]/55 bg-[#111111]/95 text-[#FFFFFF]',
    dot: 'bg-[#22C55E]',
    label: 'Hoàn tất',
  },
  warning: {
    border: 'border-amber-400/55 bg-[#18181B]/95 text-[#FFFFFF]',
    dot: 'bg-amber-400',
    label: 'Lưu ý',
  },
  error: {
    border: 'border-[#C81E1E]/70 bg-[#18181B]/95 text-[#FFFFFF]',
    dot: 'bg-[#EF4444]',
    label: 'Thông báo',
  },
};

export function AtelierToastProvider() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    let isMounted = true;
    const timers = timersRef.current;
    const scheduleMicrotask = (fn: () => void) => {
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(fn);
      } else {
        void Promise.resolve().then(fn);
      }
    };

    const handleToastEvent = (event: Event) => {
      const custom = event as CustomEvent<AtelierToastDetail>;
      const rawMessage = custom.detail?.message;
      if (!rawMessage || typeof rawMessage !== 'string') return;

      const tone: AtelierToastTone = custom.detail?.tone ?? 'gold';
      const durationMs = Math.max(
        1800,
        Math.min(10000, custom.detail?.durationMs ?? DEFAULT_DURATION_MS),
      );
      toastSequence += 1;
      const id = `toast-${Date.now()}-${toastSequence.toString(36)}`;

      // Defer setState to a microtask so dispatching a toast synchronously
      // never updates AtelierToastProvider while another component is rendering.
      scheduleMicrotask(() => {
        if (!isMounted) return;

        setToasts((prev) => {
          const next = [
            ...prev,
            { id, message: rawMessage.normalize('NFC'), tone },
          ];
          if (next.length > MAX_VISIBLE_TOASTS) {
            const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
            evicted.forEach((item) => {
              const oldTimer = timersRef.current.get(item.id);
              if (oldTimer !== undefined) {
                window.clearTimeout(oldTimer);
                timersRef.current.delete(item.id);
              }
            });
            return next.slice(-MAX_VISIBLE_TOASTS);
          }
          return next;
        });

        const timer = window.setTimeout(() => {
          timersRef.current.delete(id);
          setToasts((prev) => prev.filter((item) => item.id !== id));
        }, durationMs);
        timersRef.current.set(id, timer);
      });
    };

    window.addEventListener(ATELIER_TOAST_EVENT, handleToastEvent);
    return () => {
      isMounted = false;
      window.removeEventListener(ATELIER_TOAST_EVENT, handleToastEvent);
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  if (toasts.length === 0) {
    return null;
  }

  return (
    <div
      className="pointer-events-none fixed bottom-[94px] left-1/2 z-[1050] flex w-[min(92vw,420px)] -translate-x-1/2 flex-col gap-2.5"
      role="status"
      aria-live="polite"
      aria-atomic="false"
    >
      {toasts.map((toast) => {
        const style = TONE_STYLES[toast.tone] ?? TONE_STYLES.gold;
        return (
          <div
            key={toast.id}
            className={`pointer-events-auto flex items-start justify-between gap-3 rounded-xl border px-4 py-3.5 shadow-[0_18px_46px_-18px_rgba(17,17,17,0.55)] backdrop-blur-md transition-all ${style.border}`}
          >
            <div className="flex items-start gap-2.5">
              <span
                className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${style.dot}`}
                aria-hidden="true"
              />
              <div>
                <p className="text-[10px] tracking-[0.2em] uppercase text-white/65">
                  {style.label}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-[#FFFFFF]">
                  {toast.message}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              aria-label="Đóng thông báo"
              className="shrink-0 rounded-full px-1.5 py-0.5 text-xs text-white/65 transition-colors hover:text-[#FFFFFF]"
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
