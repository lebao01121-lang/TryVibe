import type { NormalizedPoseLandmark } from './types';

export interface OneEuroFilterOptions {
  /** Minimum cutoff frequency (Hz) — lower values suppress jitter more strongly when still. Default: 1.1 */
  minCutoff?: number;
  /** Speed coefficient — higher values reduce lag during rapid movement. Default: 0.015 */
  beta?: number;
  /** Cutoff frequency (Hz) for derivative low-pass filter. Default: 1.0 */
  dCutoff?: number;
}

export interface RawPoseLandmarkLike {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

export interface PoseLandmarkSmootherOptions extends OneEuroFilterOptions {
  /** Number of landmarks to pre-allocate filters for (MediaPipe Pose = 33). */
  landmarkCount?: number;
  /** Separate cutoff (Hz) for landmark visibility confidence smoothing. Default: 2.0 */
  visibilityCutoff?: number;
  /** Auto-reset filter state when frame gap exceeds this threshold (ms). Default: 650 */
  resetGapMs?: number;
}

function computeSmoothingAlpha(dtSeconds: number, cutoffHz: number): number {
  const safeDt = Math.max(1 / 240, Math.min(0.25, dtSeconds));
  const safeCutoff = Math.max(1e-4, cutoffHz);
  const tau = 1 / (2 * Math.PI * safeCutoff);
  return 1 / (1 + tau / safeDt);
}

/**
 * Scalar One-Euro low-pass adaptive filter (Casiez et al., CHI 2012).
 * Eliminates high-frequency landmark jitter when standing still while keeping
 * near-zero phase lag during fast arm/body movement at 30–60 FPS.
 */
export class OneEuroScalarFilter {
  private readonly minCutoff: number;
  private readonly beta: number;
  private readonly dCutoff: number;

  private initialized = false;
  private prevValue = 0;
  private prevDeriv = 0;
  private prevTimestampMs = 0;

  constructor(options: OneEuroFilterOptions = {}) {
    this.minCutoff =
      typeof options.minCutoff === 'number' &&
      Number.isFinite(options.minCutoff) &&
      options.minCutoff > 0
        ? options.minCutoff
        : 1.1;
    this.beta =
      typeof options.beta === 'number' &&
      Number.isFinite(options.beta) &&
      options.beta >= 0
        ? options.beta
        : 0.015;
    this.dCutoff =
      typeof options.dCutoff === 'number' &&
      Number.isFinite(options.dCutoff) &&
      options.dCutoff > 0
        ? options.dCutoff
        : 1.0;
  }

  public filter(value: number, timestampMs: number): number {
    if (!Number.isFinite(value)) {
      return this.initialized ? this.prevValue : 0;
    }

    const ts = Number.isFinite(timestampMs) ? timestampMs : this.prevTimestampMs + 16.6667;
    if (!this.initialized) {
      this.initialized = true;
      this.prevValue = value;
      this.prevDeriv = 0;
      this.prevTimestampMs = ts;
      return value;
    }

    const rawDtMs = ts - this.prevTimestampMs;
    const dtSeconds =
      rawDtMs > 0 && Number.isFinite(rawDtMs)
        ? Math.max(1 / 240, Math.min(0.25, rawDtMs / 1000))
        : 1 / 60;

    const rawDeriv = (value - this.prevValue) / dtSeconds;
    const alphaD = computeSmoothingAlpha(dtSeconds, this.dCutoff);
    const filteredDeriv = alphaD * rawDeriv + (1 - alphaD) * this.prevDeriv;

    const adaptiveCutoff = this.minCutoff + this.beta * Math.abs(filteredDeriv);
    const alpha = computeSmoothingAlpha(dtSeconds, adaptiveCutoff);
    const filteredValue = alpha * value + (1 - alpha) * this.prevValue;

    this.prevValue = filteredValue;
    this.prevDeriv = filteredDeriv;
    this.prevTimestampMs = ts;
    return filteredValue;
  }

  public reset(): void {
    this.initialized = false;
    this.prevValue = 0;
    this.prevDeriv = 0;
    this.prevTimestampMs = 0;
  }
}

interface LandmarkFilterQuad {
  x: OneEuroScalarFilter;
  y: OneEuroScalarFilter;
  z: OneEuroScalarFilter;
  visibility: OneEuroScalarFilter;
}

/**
 * Multi-landmark One-Euro smoother for all 33 MediaPipe PoseLandmarker points
 * `(x, y, z, visibility)` with automatic discontinuity reset after camera pauses.
 */
export class PoseLandmarkSmoother {
  private readonly minCutoff: number;
  private readonly beta: number;
  private readonly dCutoff: number;
  private readonly visibilityCutoff: number;
  private readonly resetGapMs: number;
  private filters: LandmarkFilterQuad[];
  private lastTimestampMs: number | null = null;

  constructor(options: PoseLandmarkSmootherOptions = {}) {
    this.minCutoff = options.minCutoff ?? 1.1;
    this.beta = options.beta ?? 0.015;
    this.dCutoff = options.dCutoff ?? 1.0;
    this.visibilityCutoff = options.visibilityCutoff ?? 2.0;
    this.resetGapMs = options.resetGapMs ?? 650;

    const count = Math.max(1, Math.min(64, Math.floor(options.landmarkCount ?? 33)));
    this.filters = Array.from({ length: count }, () => this.createQuad());
  }

  private createQuad(): LandmarkFilterQuad {
    return {
      x: new OneEuroScalarFilter({
        minCutoff: this.minCutoff,
        beta: this.beta,
        dCutoff: this.dCutoff,
      }),
      y: new OneEuroScalarFilter({
        minCutoff: this.minCutoff,
        beta: this.beta,
        dCutoff: this.dCutoff,
      }),
      z: new OneEuroScalarFilter({
        minCutoff: Math.max(0.6, this.minCutoff * 0.8),
        beta: this.beta,
        dCutoff: this.dCutoff,
      }),
      visibility: new OneEuroScalarFilter({
        minCutoff: this.visibilityCutoff,
        beta: 0.005,
        dCutoff: this.dCutoff,
      }),
    };
  }

  public smooth(
    landmarks: ReadonlyArray<RawPoseLandmarkLike>,
    timestampMs: number,
  ): NormalizedPoseLandmark[] {
    if (!landmarks || landmarks.length === 0) {
      return [];
    }

    const ts = Number.isFinite(timestampMs) ? timestampMs : Date.now();
    if (
      this.lastTimestampMs !== null &&
      (ts - this.lastTimestampMs > this.resetGapMs || ts < this.lastTimestampMs - 50)
    ) {
      this.reset();
    }
    this.lastTimestampMs = ts;

    while (this.filters.length < landmarks.length) {
      this.filters.push(this.createQuad());
    }

    const out: NormalizedPoseLandmark[] = new Array(landmarks.length);
    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i]!;
      const quad = this.filters[i]!;

      const rawX = Number.isFinite(lm.x) ? lm.x : 0.5;
      const rawY = Number.isFinite(lm.y) ? lm.y : 0.5;
      const rawZ = typeof lm.z === 'number' && Number.isFinite(lm.z) ? lm.z : 0;
      const rawVis =
        typeof lm.visibility === 'number' && Number.isFinite(lm.visibility)
          ? Math.max(0, Math.min(1, lm.visibility))
          : 0.85;

      const sx = quad.x.filter(rawX, ts);
      const sy = quad.y.filter(rawY, ts);
      const sz = quad.z.filter(rawZ, ts);
      const sVis = quad.visibility.filter(rawVis, ts);

      out[i] = {
        x: Math.max(-0.25, Math.min(1.25, sx)),
        y: Math.max(-0.25, Math.min(1.25, sy)),
        z: sz,
        visibility: Math.max(0, Math.min(1, sVis)),
      };
    }

    return out;
  }

  public reset(): void {
    this.lastTimestampMs = null;
    for (let i = 0; i < this.filters.length; i += 1) {
      const quad = this.filters[i]!;
      quad.x.reset();
      quad.y.reset();
      quad.z.reset();
      quad.visibility.reset();
    }
  }
}
