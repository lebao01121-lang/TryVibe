'use client';

import { useGSAP } from '@gsap/react';
import { useEffect, useRef, useState } from 'react';
import type { CampaignHero } from '@atelier/contracts';
import { useMotionState } from '@atelier/motion-kit';
import { MagneticButton } from '@/components/motion/MagneticButton';
import { SplitShimmerText } from '@/components/motion/SplitShimmerText';
import { getStoredSession } from '@/lib/api-client';
import { requireStorefrontAuthForService } from '@/lib/auth-gate';
import type { StorefrontHeroView } from '@/lib/bootstrap';
import { ensureGsapRegistered, gsap } from '@/lib/gsap-setup';

export interface HeroEditorialProps {
  hero: StorefrontHeroView | CampaignHero;
  tagline?: string;
}

const DEFAULT_RETAIL_EYEBROW =
  'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI · HÀ NỘI';
const DEFAULT_RETAIL_LEAD =
  'Tuyển chọn thiết kế lụa tơ tằm và linen hữu cơ may sẵn chuẩn phom dáng Việt — ướm thử dáng thật bằng AI trước khi đặt mua.';
const DEFAULT_RETAIL_SERVICE_NOTE =
  'Sẵn size XS–XL · Đổi size miễn phí 7–14 ngày · Xóa ảnh AI sau 15 phút';
const BESPOKE_COPY_RE = /may\s*đo|đặt\s*may|xưởng\s*may|nhà\s*mốt|fashion\s*atelier/i;

function normalizeMediaUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/bff/') ||
    trimmed.startsWith('/api/')
  ) {
    return trimmed;
  }
  return null;
}

export function HeroEditorial({ hero }: HeroEditorialProps) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const { cameraActive, reducedMotion } = useMotionState();

  const videoWebmSrc = normalizeMediaUrl(hero.videoWebmUrl);
  const videoMp4Src = normalizeMediaUrl(hero.videoMp4Url);
  const hasFashionVideo = Boolean(videoWebmSrc || videoMp4Src);

  // Defer optional ambient video hydration until browser idle post-LCP
  useEffect(() => {
    if (!hasFashionVideo || typeof window === 'undefined') return undefined;
    const win = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(() => setVideoReady(true), {
        timeout: 400,
      });
      return () => {
        win.cancelIdleCallback?.(idleId);
      };
    }

    const timerId = window.setTimeout(() => setVideoReady(true), 180);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [hasFashionVideo]);

  useGSAP(
    () => {
      ensureGsapRegistered();
      if (reducedMotion || cameraActive) return;

      const tl = gsap.timeline({
        scrollTrigger: {
          trigger: sectionRef.current,
          start: 'top top',
          end: 'bottom top',
          scrub: true,
        },
      });

      tl.to('.hero__film', { scale: 1.18, yPercent: 8, ease: 'none' }, 0)
        .to(
          '.hero__lead, .hero__actions',
          { yPercent: -24, opacity: 0, ease: 'none' },
          0,
        )
        .to(
          '.hero__title .ch',
          {
            yPercent: (index: number) => -36 - index * 10,
            opacity: 0,
            stagger: 0.02,
            ease: 'none',
          },
          0,
        );
    },
    {
      scope: sectionRef,
      dependencies: [reducedMotion, cameraActive],
      revertOnUpdate: true,
    },
  );

  const posterSrc = normalizeMediaUrl(hero.posterUrl);
  const safeTitle = hero.title.normalize('NFC');
  const safeEyebrow = (
    BESPOKE_COPY_RE.test(hero.eyebrow) ? DEFAULT_RETAIL_EYEBROW : hero.eyebrow
  ).normalize('NFC');
  const safeLead = BESPOKE_COPY_RE.test(hero.lead)
    ? DEFAULT_RETAIL_LEAD
    : hero.lead;
  const safeServiceNote = BESPOKE_COPY_RE.test(hero.serviceNote)
    ? DEFAULT_RETAIL_SERVICE_NOTE
    : hero.serviceNote;
  const primaryCtaLabel =
    !hero.primaryCtaLabel ||
    BESPOKE_COPY_RE.test(hero.primaryCtaLabel) ||
    hero.primaryCtaLabel === 'Khám phá bộ sưu tập'
      ? 'Mua sắm ngay'
      : hero.primaryCtaLabel;

  const shouldShowVideo =
    hasFashionVideo &&
    videoReady &&
    !videoFailed &&
    !reducedMotion &&
    !cameraActive;

  return (
    <section
      ref={sectionRef}
      className="hero"
      id="top"
      data-nav-theme="dark"
    >
      <div className="hero__window">
        <div className="hero__film">
          {posterSrc ? (
            <img
              src={posterSrc}
              alt={`${safeTitle} — ${safeEyebrow}`}
              width={1920}
              height={1080}
              fetchPriority="high"
              decoding="async"
              className="hero__kenburns h-full w-full object-cover object-[68%_32%]"
            />
          ) : (
            <div
              aria-hidden="true"
              className="h-full w-full bg-[radial-gradient(ellipse_at_74%_36%,rgba(235,207,143,0.34),rgba(176,138,74,0.14)_34%,rgba(43,32,25,0.94)_70%,#1C1410_100%)]"
            />
          )}
        </div>

        {shouldShowVideo ? (
          <video
            className="hero__film"
            id="heroFilm"
            autoPlay
            muted
            playsInline
            loop
            preload="none"
            poster={posterSrc ?? undefined}
            onError={() => setVideoFailed(true)}
          >
            {videoWebmSrc ? (
              <source src={videoWebmSrc} type="video/webm" />
            ) : null}
            {videoMp4Src ? (
              <source src={videoMp4Src} type="video/mp4" />
            ) : null}
          </video>
        ) : null}

        <div className="hero__veil" />
      </div>

      <div className="hero__copy">
        <p className="eyebrow">{safeEyebrow}</p>

        <SplitShimmerText
          text={safeTitle}
          as="h1"
          className="hero__title shimmer"
        />

        <p className="hero__lead">{safeLead}</p>

        <div className="hero__actions">
          <MagneticButton
            href="/bo-suu-tap"
            className="btn btn--gold"
            cursorLabel="Mua sắm"
          >
            {primaryCtaLabel}
          </MagneticButton>
          <MagneticButton
            href="/thu-do-ai"
            className="inline-flex items-center gap-2 rounded-full border border-[#EBCF8F]/60 bg-[#1C1410]/45 px-7 py-3.5 text-[11px] font-medium uppercase tracking-[0.2em] text-[#EBCF8F] backdrop-blur-sm transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F]/15"
            cursorLabel="Thử AI"
            onClick={(event) => {
              if (!getStoredSession()?.accessToken) {
                event.preventDefault();
                requireStorefrontAuthForService({
                  type: 'OPEN_TRYON',
                  mode: 'PAGE',
                  returnPath: '/thu-do-ai',
                  createdAt: Date.now(),
                });
              }
            }}
          >
            Thử đồ AI
          </MagneticButton>
          <span className="hero__note">{safeServiceNote}</span>
        </div>
      </div>

      <div className="hero__scroll" aria-hidden="true">
        <span />
        Cuộn xuống
      </div>
    </section>
  );
}
