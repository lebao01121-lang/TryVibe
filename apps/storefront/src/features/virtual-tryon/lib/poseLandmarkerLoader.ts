'use client';

import { installMediaPipeConsoleGuard } from './mediapipeConsoleGuard';

export interface RawMediaPipeLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

export interface LightweightPoseHandle {
  detectForVideo: (
    image: HTMLVideoElement | HTMLCanvasElement,
    timestampMs: number,
  ) => {
    landmarks?: RawMediaPipeLandmark[][];
    worldLandmarks?: RawMediaPipeLandmark[][];
  };
  close?: () => void;
}

export interface CreateVideoPoseLandmarkerOptions {
  minConfidence?: number;
  timeoutMs?: number;
}

const LOCAL_POSE_WASM_URL = '/models/wasm';
const LOCAL_POSE_MODEL_URL = '/models/pose_landmarker_lite.task';
const DEFAULT_MIN_CONFIDENCE = 0.48;
const DEFAULT_TIMEOUT_MS = 6000;

/**
 * Loads MediaPipe PoseLandmarker strictly from local `/models/` assets (zero external CDN),
 * preferring the GPU delegate with automatic CPU fallback and a bounded startup timeout.
 */
export async function createVideoPoseLandmarkerSafe(
  options: CreateVideoPoseLandmarkerOptions = {},
): Promise<LightweightPoseHandle | null> {
  if (typeof window === 'undefined') return null;
  installMediaPipeConsoleGuard();

  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timedOut = false;
  let timerId: number | null = null;

  const loader = (async (): Promise<LightweightPoseHandle | null> => {
    try {
      const vision = await import('@mediapipe/tasks-vision');
      const fileset = await vision.FilesetResolver.forVisionTasks(
        LOCAL_POSE_WASM_URL,
      );
      if (timedOut) return null;

      for (const delegate of ['GPU', 'CPU'] as const) {
        try {
          const detector = await vision.PoseLandmarker.createFromOptions(
            fileset,
            {
              baseOptions: { modelAssetPath: LOCAL_POSE_MODEL_URL, delegate },
              runningMode: 'VIDEO',
              numPoses: 1,
              minPoseDetectionConfidence: minConfidence,
              minPosePresenceConfidence: minConfidence,
              minTrackingConfidence: minConfidence,
            },
          );
          if (timedOut) {
            detector.close?.();
            return null;
          }
          return detector as unknown as LightweightPoseHandle;
        } catch {
          // Retry with CPU delegate when GPU WebGL delegate is unavailable
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      if (timerId !== null) window.clearTimeout(timerId);
    }
  })();

  const timeout = new Promise<null>((resolve) => {
    timerId = window.setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, timeoutMs);
  });

  return Promise.race([loader, timeout]);
}
