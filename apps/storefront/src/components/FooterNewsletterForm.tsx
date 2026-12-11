'use client';

import { useState, type FormEvent } from 'react';
import { apiFetch } from '@/lib/api-client';
import { emitPixelEvent } from '@/lib/attribution';

export function FooterNewsletterForm() {
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes('@')) {
      setStatus({
        kind: 'error',
        text: 'Vui lòng nhập địa chỉ email hợp lệ.',
      });
      return;
    }

    setSubmitting(true);
    setStatus(null);

    const res = await apiFetch<{ subscribed?: boolean; message?: string }>(
      '/bff/v1/storefront/newsletter',
      {
        method: 'POST',
        skipAuthRefresh: true,
        timeoutMs: 6000,
        body: JSON.stringify({
          email: trimmed,
          source: 'footer',
        }),
      },
    );

    setSubmitting(false);

    if (res.ok) {
      setEmail('');
      setStatus({
        kind: 'success',
        text:
          res.data?.message ||
          'Cảm ơn bạn đã đăng ký bản tin TryVibe! Ưu đãi mới nhất sẽ được gửi tới hộp thư của bạn.',
      });
      void emitPixelEvent({ eventName: 'Lead' });
    } else {
      setStatus({
        kind: 'error',
        text:
          res.error?.message ||
          'Chưa thể đăng ký bản tin lúc này. Vui lòng thử lại sau ít phút.',
      });
    }
  };

  return (
    <div
      data-testid="footer-newsletter-section"
      className="rounded-2xl border border-[#B08A4A]/25 bg-[#241A15]/85 p-5"
    >
      <p className="atelier-eyebrow text-[#EBCF8F]">Bản tin TryVibe</p>
      <p className="mt-2 text-xs leading-relaxed text-[#FBF7EF]/75">
        Nhận lời mời sớm cho BST mới, khung giờ Flash Sale giới hạn và đặc quyền
        thành viên Quiet Luxury.
      </p>

      <form
        onSubmit={handleSubmit}
        className="mt-3.5 flex flex-col gap-2 sm:flex-row"
      >
        <input
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="Email của bạn..."
          aria-label="Email đăng ký bản tin TryVibe"
          data-testid="footer-newsletter-email"
          className="min-w-0 flex-1 rounded-full border border-[#B08A4A]/40 bg-[#1C1410] px-4 py-2 text-xs text-[#FBF7EF] placeholder-[#FBF7EF]/45 outline-none focus:border-[#EBCF8F]"
        />
        <button
          type="submit"
          disabled={submitting}
          data-testid="footer-newsletter-submit"
          className="shrink-0 rounded-full bg-[#B08A4A] px-5 py-2 text-[11px] font-medium uppercase tracking-[0.16em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F] disabled:opacity-50"
        >
          {submitting ? 'Đang gửi...' : 'Đăng ký'}
        </button>
      </form>

      {status ? (
        <p
          role="status"
          data-testid="footer-newsletter-status"
          className={`mt-2.5 text-[11px] leading-relaxed ${
            status.kind === 'success' ? 'text-[#EBCF8F]' : 'text-red-300'
          }`}
        >
          {status.text}
        </p>
      ) : null}
    </div>
  );
}
