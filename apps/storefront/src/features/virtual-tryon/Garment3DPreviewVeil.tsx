'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { OpticalBlurVeil, type OpticalBlurVeilProps } from './OpticalBlurVeil';
import { ThreeLiveGarmentRenderer } from './vton/threeLiveGarmentEngine';
import type { SessionPersonFrame, TryOnSynthesisGarmentInput } from './vton/types';

interface Garment3DPreviewVeilProps extends OpticalBlurVeilProps {
  personFrame: SessionPersonFrame;
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>;
}

/**
 * Waiting veil that shows the chosen tops in 3D on the customer's photo as soon as the models arrive.
 * It stays a plain blur when the photo has no detected pose, or a model is missing or has no arm bones.
 */
export function Garment3DPreviewVeil({ personFrame, garments, ...veilProps }: Garment3DPreviewVeilProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [ready, setReady] = useState(false);
  const layers = useMemo(
    () =>
      garments
        .filter((g) => g.model3dUrl && (g.slot === 'upper' || g.slot === 'outerwear'))
        .map(({ slot, model3dUrl, colorHex }) => ({ slot, model3dUrl, colorHex, garmentRgbaDataUrl: '' })),
    [garments],
  );
  const canPreview = veilProps.visible && !personFrame.isPoseGuessed && layers.length > 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canPreview || !canvas) return undefined;
    let renderer: ThreeLiveGarmentRenderer;
    try {
      renderer = new ThreeLiveGarmentRenderer(canvas);
    } catch {
      return undefined;
    }

    let rafId = 0;
    const photo = new Image();
    const draw = () => {
      const pose = renderer.renderToCanvas(photo, personFrame.poseLandmarks, layers, {
        mirrorX: false,
        landmarksAlreadyAspectCovered: true,
        fitMode: 'relaxed', // hides more of the clothes already in the photo
      });
      if (!pose?.isValid) return;
      if (renderer.previewState === 'READY') setReady(true);
      else if (renderer.previewState === 'LOADING') rafId = window.requestAnimationFrame(draw);
    };
    photo.onload = draw;
    photo.src = personFrame.dataUrl;

    return () => {
      photo.onload = null;
      window.cancelAnimationFrame(rafId);
      renderer.dispose();
      setReady(false);
    };
  }, [canPreview, layers, personFrame]);

  return (
    <>
      {canPreview ? (
        <canvas
          ref={canvasRef}
          width={768}
          height={1024}
          data-testid="tryon-3d-preview"
          data-ready={ready}
          role="img"
          aria-label="Xem trước 3D áo đã chọn trên ảnh của bạn"
          aria-hidden={!ready}
          className={`absolute inset-0 z-20 h-full w-full object-cover transition-opacity duration-300 ${
            ready ? 'opacity-100' : 'opacity-0'
          }`}
        />
      ) : null}
      <OpticalBlurVeil
        {...veilProps}
        preview3d={ready}
        badgeLabel={ready ? 'Xem trước 3D' : veilProps.badgeLabel}
      />
    </>
  );
}
