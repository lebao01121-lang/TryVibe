'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useMotionState } from '@atelier/motion-kit';

export function LookbookAutoTour() {
  const pathname = usePathname();
  const { cameraActive, introActive } = useMotionState();

  if (pathname !== '/') {
    return null;
  }

  return (
    <>
      <div className="letterbox" aria-hidden="true">
        <i />
        <i />
      </div>

      {!cameraActive && !introActive ? (
        <Link
          href="/cam-hung"
          id="autoplay"
          data-testid="home-lookbook-tour-pill"
          className="autoplay"
          aria-label="Khám phá Lookbook & Cảm hứng TryVibe"
        >
          <span className="autoplay__dot" />
          <span className="autoplay__txt">Lookbook Tour</span>
        </Link>
      ) : null}
    </>
  );
}
