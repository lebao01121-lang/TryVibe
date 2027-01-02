import { clamp, lerp } from '@atelier/contracts';
import type { RawPoseLandmarkLike } from './oneEuroFilter';
import type {
  GarmentSleeveStyle,
  NormalizedGarmentBounds,
  NormalizedPoseLandmark,
  TryOnGarmentSlot,
} from './types';

export type LiveGarmentFitMode = 'slim' | 'regular' | 'relaxed';

export interface GarmentAlphaProfile {
  bounds: { x0: number; y0: number; x1: number; y1: number };
  collarY: number;
  shoulderY: number;
  waistY: number;
  hemY: number;
  shoulderX0: number;
  shoulderX1: number;
  waistX0: number;
  waistX1: number;
  hemX0: number;
  hemX1: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface AspectCoverCropRect {
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
}

export interface Point3D extends Point2D {
  z: number;
  visibility: number;
}

export interface GarmentAnchorRigGeometry {
  shoulderLeft: Point2D;
  shoulderRight: Point2D;
  hipLeft: Point2D;
  hipRight: Point2D;
  neckCenter: Point2D;
  sleeveLeftTip: Point2D;
  sleeveRightTip: Point2D;
  garmentBounds: NormalizedGarmentBounds;
}

export interface LiveGarmentRigLayerLike {
  productId?: string;
  variantId?: string;
  name?: string;
  slot: TryOnGarmentSlot;
  zOrder?: number;
  sleeveStyle?: GarmentSleeveStyle;
  garmentRgbaDataUrl: string;
  model3dUrl?: string | null;
  /** Color of the chosen variant, for `.glb` models that were made in another color */
  colorHex?: string;
  anchorRig?: GarmentAnchorRigGeometry;
  meshGrid?: { cols: number; rows: number };
  luminanceMean?: number;
}

export interface TorsoTransformMetrics {
  canvasW: number;
  canvasH: number;
  isValid: boolean;
  confidence: number;
  /** Screen-left shoulder (smaller X in canvas space) */
  shoulderLeft: Point3D;
  /** Screen-right shoulder (larger X in canvas space) */
  shoulderRight: Point3D;
  shoulderCenter: Point2D;
  shoulderWidth: number;
  shoulderRollRad: number;
  /** 3D yaw angle in radians derived from left/right shoulder Z difference */
  yawRad: number;
  /** Foreshortening factor cos(yaw) clamped to [0.58, 1.0] */
  yawForeshortening: number;
  hipLeft: Point3D;
  hipRight: Point3D;
  hipCenter: Point2D;
  hipWidth: number;
  waistCenter: Point2D;
  waistWidth: number;
  torsoHeight: number;
  /** Screen-left elbow & wrist (paired with shoulderLeft) */
  elbowLeft: Point3D;
  wristLeft: Point3D;
  /** Screen-right elbow & wrist (paired with shoulderRight) */
  elbowRight: Point3D;
  wristRight: Point3D;
  leftUpperArmVec: Point2D;
  rightUpperArmVec: Point2D;
  leftForearmVec: Point2D;
  rightForearmVec: Point2D;
  kneeLeft: Point3D | null;
  kneeRight: Point3D | null;
  ankleLeft: Point3D | null;
  ankleRight: Point3D | null;
  nose: Point3D;
  chin: Point2D;
  headRadius: number;
  chestPlaneZ: number;
}

export interface GarmentMeshGridDynamics {
  /** Horizontal shoulder sway velocity in canvas pixels/frame (for subtle hem inertia) */
  swayVelocityX?: number;
  /** Elapsed clock time in seconds (for micro cloth breathing) */
  timeSec?: number;
}

export interface SubdividedGarmentGrid {
  slot: TryOnGarmentSlot;
  cols: number;
  rows: number;
  vertices: Point2D[];
  uvs: Array<{ u: number; v: number }>;
  triangles: Array<[number, number, number]>;
}

export interface RenderLiveFrameOptions {
  /** Mirror webcam video & landmarks horizontally like a real mirror. Default: true */
  mirrorX?: boolean;
  /** Elapsed timestamp in ms (e.g. `performance.now()`) for crossfade & hem physics */
  timestampMs?: number;
  /** When true, skips garment overlay to display raw mirrored webcam for instant before/after compare */
  showOriginalOnly?: boolean;
  /** Crossfade duration on Hot-Swap in ms (clamped to <= 290ms). Default: 240 */
  crossfadeDurationMs?: number;
  /** Enable foreground arm/forearm and face/chin occlusion pass. Default: true */
  enableOcclusion?: boolean;
  /** Enable ambient room luminance color matching. Default: true */
  enableLightingMatch?: boolean;
  /** Skip `remapLandmarksForAspectCover` when landmarks are already in aspect-cover canvas coordinates */
  landmarksAlreadyAspectCovered?: boolean;
  /** User-selected fit preset (`slim` = 0.94, `regular` = 1.0, `relaxed` = 1.08) */
  fitMode?: LiveGarmentFitMode;
  /** Optional metric 3D MediaPipe `worldLandmarks` in meters for true 3D torso yaw/pitch */
  worldLandmarks?: ReadonlyArray<NormalizedPoseLandmark | RawPoseLandmarkLike> | null;
}

export interface RecorderMimeSelection {
  mimeType: string;
  extension: 'mp4' | 'webm';
}

export interface CanvasVideoRecorderOptions {
  fps?: number;
  maxDurationMs?: number;
  videoBitsPerSecond?: number;
  onProgress?: (elapsedMs: number, progress: number) => void;
}

export interface RecordedCanvasVideoResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  durationMs: number;
  sizeBytes: number;
}

export interface CanvasVideoRecorderHandle {
  readonly mimeType: string;
  readonly extension: 'mp4' | 'webm';
  start: () => void;
  stop: () => Promise<RecordedCanvasVideoResult>;
  cancel: () => void;
}

export const SLOT_Z_ORDER: Record<TryOnGarmentSlot, number> = {
  lower: 1,
  onePiece: 2,
  upper: 3,
  outerwear: 4,
};

const RECORDER_MIME_CANDIDATES: ReadonlyArray<RecorderMimeSelection> = [
  { mimeType: 'video/mp4;codecs=avc1.42E01E', extension: 'mp4' },
  { mimeType: 'video/mp4', extension: 'mp4' },
  { mimeType: 'video/webm;codecs=vp9', extension: 'webm' },
  { mimeType: 'video/webm;codecs=vp8', extension: 'webm' },
  { mimeType: 'video/webm', extension: 'webm' },
];

const DEFAULT_GARMENT_BOUNDS: NormalizedGarmentBounds = {
  x0: 0.08,
  y0: 0.06,
  x1: 0.92,
  y1: 0.94,
};

export function resolveGarmentFitScale(fitMode?: LiveGarmentFitMode): number {
  if (fitMode === 'slim') return 0.94;
  if (fitMode === 'relaxed') return 1.08;
  return 1.0;
}

/**
 * Measures tight opaque pixel bounds (`alpha >= 40`) and horizontal opaque spans at
 * shoulder (`8%..20%`), waist (`42%..54%`), and hem (`86%..98%`) bands so narrow-bodice
 * garments with wide transparent margins never squish or drop +80px below shoulders.
 */
export function scanGarmentAlphaProfileFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): GarmentAlphaProfile {
  const w = Math.floor(width);
  const h = Math.floor(height);
  const fallback: GarmentAlphaProfile = {
    bounds: { ...DEFAULT_GARMENT_BOUNDS },
    collarY: 0.086,
    shoulderY: 0.174,
    waistY: 0.482,
    hemY: 0.887,
    shoulderX0: DEFAULT_GARMENT_BOUNDS.x0,
    shoulderX1: DEFAULT_GARMENT_BOUNDS.x1,
    waistX0: DEFAULT_GARMENT_BOUNDS.x0,
    waistX1: DEFAULT_GARMENT_BOUNDS.x1,
    hemX0: DEFAULT_GARMENT_BOUNDS.x0,
    hemX1: DEFAULT_GARMENT_BOUNDS.x1,
  };
  if (w < 2 || h < 2 || rgba.length < w * h * 4) {
    return fallback;
  }

  const rowMinX = new Int32Array(h).fill(w);
  const rowMaxX = new Int32Array(h).fill(-1);
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;

  for (let y = 0; y < h; y += 1) {
    const rowBase = y * w * 4;
    let rMin = w;
    let rMax = -1;
    for (let x = 0; x < w; x += 1) {
      if ((rgba[rowBase + x * 4 + 3] ?? 0) >= 40) {
        if (x < rMin) rMin = x;
        if (x > rMax) rMax = x;
      }
    }
    if (rMax >= rMin) {
      rowMinX[y] = rMin;
      rowMaxX[y] = rMax;
      if (rMin < minX) minX = rMin;
      if (rMax > maxX) maxX = rMax;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) {
    return fallback;
  }

  const x0 = clamp(minX / w, 0, 1);
  const x1 = clamp((maxX + 1) / w, Math.min(1, x0 + 1 / w), 1);
  const y0 = clamp(minY / h, 0, 1);
  const y1 = clamp((maxY + 1) / h, Math.min(1, y0 + 1 / h), 1);
  const opaqueH = Math.max(1 / h, y1 - y0);
  const rowSpan = Math.max(1, maxY - minY);

  const measureBand = (t0: number, t1: number): [number, number] => {
    const yStart = clamp(Math.floor(minY + rowSpan * t0), minY, maxY);
    const yEnd = clamp(Math.ceil(minY + rowSpan * t1), yStart, maxY);
    let bMin = w;
    let bMax = -1;
    for (let y = yStart; y <= yEnd; y += 1) {
      const rMin = rowMinX[y]!;
      const rMax = rowMaxX[y]!;
      if (rMax >= rMin) {
        if (rMin < bMin) bMin = rMin;
        if (rMax > bMax) bMax = rMax;
      }
    }
    if (bMax < bMin) return [x0, x1];
    const bx0 = clamp(bMin / w, x0, x1);
    const bx1 = clamp((bMax + 1) / w, Math.min(x1, bx0 + 1 / w), x1);
    return [bx0, bx1];
  };

  const [shoulderX0, shoulderX1] = measureBand(0.08, 0.2);
  const [waistX0, waistX1] = measureBand(0.42, 0.54);
  const [hemX0, hemX1] = measureBand(0.86, 0.98);

  return {
    bounds: { x0, y0, x1, y1 },
    collarY: clamp(y0 + opaqueH * 0.03, y0, y1),
    shoulderY: clamp(y0 + opaqueH * 0.13, y0, y1),
    waistY: clamp(y0 + opaqueH * 0.48, y0, y1),
    hemY: clamp(y0 + opaqueH * 0.94, y0, y1),
    shoulderX0,
    shoulderX1,
    waistX0,
    waistX1,
    hemX0,
    hemX1,
  };
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (Math.abs(edge1 - edge0) < 1e-6) {
    return x < edge0 ? 0 : 1;
  }
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Single source of truth for aspect-cover cropping of a webcam video frame (`srcW x srcH`)
 * into a target portrait/landscape canvas (`canvasW x canvasH`).
 * Reused identically by `drawAspectCoverVideo` and `remapLandmarksForAspectCover`.
 */
export function computeAspectCoverCrop(
  srcW: number,
  srcH: number,
  canvasW: number,
  canvasH: number,
): AspectCoverCropRect {
  const safeSrcW = Math.max(1, Number.isFinite(srcW) ? srcW : 1);
  const safeSrcH = Math.max(1, Number.isFinite(srcH) ? srcH : 1);
  const safeCanvasW = Math.max(1, Number.isFinite(canvasW) ? canvasW : 1);
  const safeCanvasH = Math.max(1, Number.isFinite(canvasH) ? canvasH : 1);

  const targetAspect = safeCanvasW / safeCanvasH;
  const srcAspect = safeSrcW / safeSrcH;

  let cropW = safeSrcW;
  let cropH = safeSrcH;
  if (Math.abs(srcAspect - targetAspect) > 1e-4) {
    if (srcAspect > targetAspect) {
      cropW = Math.max(1, Math.min(safeSrcW, Math.round(safeSrcH * targetAspect)));
    } else {
      cropH = Math.max(1, Math.min(safeSrcH, Math.round(safeSrcW / targetAspect)));
    }
  }

  const cropX = Math.max(0, Math.round((safeSrcW - cropW) * 0.5));
  const cropY = Math.max(0, Math.round((safeSrcH - cropH) * 0.35));

  return { cropX, cropY, cropW, cropH };
}

/**
 * Remaps MediaPipe Pose landmarks from full raw video `[0..1]` space (e.g. 16:9 `1280x720`)
 * into the aspect-cover cropped canvas `[0..1]` space (e.g. 3:4 `768x1024`), preserving
 * `visibility` and scaling `z` by `srcW / cropW` to keep 3D yaw geometry undistorted.
 */
export function remapLandmarksForAspectCover<
  T extends { x: number; y: number; z?: number; visibility?: number },
>(
  landmarks: ReadonlyArray<T>,
  srcW: number,
  srcH: number,
  canvasW: number,
  canvasH: number,
): NormalizedPoseLandmark[] {
  if (!landmarks || landmarks.length === 0) return [];
  if (
    !Number.isFinite(srcW) ||
    !Number.isFinite(srcH) ||
    srcW <= 0 ||
    srcH <= 0 ||
    !Number.isFinite(canvasW) ||
    !Number.isFinite(canvasH) ||
    canvasW <= 0 ||
    canvasH <= 0
  ) {
    return landmarks.map((lm) => ({
      x: Number.isFinite(lm.x) ? lm.x : 0.5,
      y: Number.isFinite(lm.y) ? lm.y : 0.5,
      z: Number.isFinite(lm.z) ? lm.z! : 0,
      visibility:
        typeof lm.visibility === 'number' && Number.isFinite(lm.visibility)
          ? lm.visibility
          : 0.85,
    }));
  }

  const { cropX, cropY, cropW, cropH } = computeAspectCoverCrop(
    srcW,
    srcH,
    canvasW,
    canvasH,
  );
  const zScale = srcW / Math.max(1, cropW);

  return landmarks.map((lm) => {
    const nx = Number.isFinite(lm.x) ? (lm.x * srcW - cropX) / cropW : 0.5;
    const ny = Number.isFinite(lm.y) ? (lm.y * srcH - cropY) / cropH : 0.5;
    const nz = Number.isFinite(lm.z) ? lm.z! * zScale : 0;
    return {
      x: nx,
      y: ny,
      z: nz,
      visibility:
        typeof lm.visibility === 'number' && Number.isFinite(lm.visibility)
          ? lm.visibility
          : 0.85,
    };
  });
}

/**
 * Normalizes garment `luminanceMean` onto the canonical `0..255` sRGB luminance scale.
 * Automatically converts `0..1` normalized ratios (`raw > 0 && raw <= 1.0`) to `raw * 255`,
 * falls back to `155` for `undefined`, `NaN`, non-finite, or negative inputs.
 */
export function normalizeGarmentLuminanceMean(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 155;
  }
  if (raw > 0 && raw <= 1.0) {
    return clamp(raw * 255, 0, 255);
  }
  return clamp(raw, 0, 255);
}

/**
 * Pure, Node-testable client-side exterior studio-white background removal via
 * strict border-seeded BFS flood-fill + 2-pass feathered edge.
 *
 * - Runs ONLY on opaque images (`>= 98%` pixels with `alpha >= 250`) whose outer borders
 *   exhibit a bright, low-saturation studio background (`r,g,b >= 228` and `max-min <= 26`).
 * - Because flood-fill starts strictly from the 4 outer borders, interior white fabrics
 *   (e.g. `Áo Sơ Mi Oxford Trắng Non-Iron`) are NEVER punched through.
 * - Mutates `rgba` in-place and returns `true` when exterior background pixels were keyed.
 */
export function keyBorderWhiteBackgroundRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): boolean {
  const w = Math.floor(width);
  const h = Math.floor(height);
  const totalPixels = w * h;
  if (w < 4 || h < 4 || rgba.length < totalPixels * 4) {
    return false;
  }

  // 1. Only process opaque images (>= 98% pixels alpha >= 250); already-cutout RGBA PNGs pass through untouched
  let opaqueCount = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if ((rgba[i * 4 + 3] ?? 0) >= 250) {
      opaqueCount += 1;
    }
  }
  if (opaqueCount / totalPixels < 0.98) {
    return false;
  }

  const isStudioBorderWhite = (r: number, g: number, b: number): boolean => {
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    return minC >= 228 && maxC - minC <= 26;
  };

  // 2. Inspect 4 outer border edges & seed BFS strictly from qualifying border pixels
  const bgMask = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let head = 0;
  let tail = 0;
  let borderTotal = 0;
  let borderWhiteCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;

  const trySeedBorder = (x: number, y: number) => {
    const idx = y * w + x;
    if (bgMask[idx] === 1) return;
    borderTotal += 1;
    const off = idx * 4;
    const r = rgba[off] ?? 0;
    const g = rgba[off + 1] ?? 0;
    const b = rgba[off + 2] ?? 0;
    if (isStudioBorderWhite(r, g, b)) {
      borderWhiteCount += 1;
      sumR += r;
      sumG += g;
      sumB += b;
      bgMask[idx] = 1;
      queue[tail] = idx;
      tail += 1;
    }
  };

  for (let x = 0; x < w; x += 1) {
    trySeedBorder(x, 0);
    trySeedBorder(x, h - 1);
  }
  for (let y = 1; y < h - 1; y += 1) {
    trySeedBorder(0, y);
    trySeedBorder(w - 1, y);
  }

  // Require clear bright studio background presence along outer borders (>= 45%)
  if (borderWhiteCount === 0 || borderWhiteCount / Math.max(1, borderTotal) < 0.45) {
    return false;
  }

  const bgR = sumR / borderWhiteCount;
  const bgG = sumG / borderWhiteCount;
  const bgB = sumB / borderWhiteCount;

  // 3. Fast 4-connected BFS flood-fill from border seeds ONLY
  while (head < tail) {
    const cur = queue[head]!;
    head += 1;
    const cx = cur % w;
    const cy = (cur - cx) / w;
    const curOff = cur * 4;
    const pr = rgba[curOff] ?? 255;
    const pg = rgba[curOff + 1] ?? 255;
    const pb = rgba[curOff + 2] ?? 255;

    const visitNeighbor = (nx: number, ny: number) => {
      const nIdx = ny * w + nx;
      if (bgMask[nIdx] === 1) return;
      const off = nIdx * 4;
      const r = rgba[off] ?? 0;
      const g = rgba[off + 1] ?? 0;
      const b = rgba[off + 2] ?? 0;
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      const sat = maxC - minC;

      const strictStudio = minC >= 228 && sat <= 26;
      const softStudioShadow =
        !strictStudio &&
        minC >= 218 &&
        sat <= 28 &&
        Math.abs(r - bgR) <= 32 &&
        Math.abs(g - bgG) <= 32 &&
        Math.abs(b - bgB) <= 32 &&
        Math.abs(r - pr) + Math.abs(g - pg) + Math.abs(b - pb) <= 36;

      if (strictStudio || softStudioShadow) {
        bgMask[nIdx] = 1;
        queue[tail] = nIdx;
        tail += 1;
      }
    };

    if (cx > 0) visitNeighbor(cx - 1, cy);
    if (cx + 1 < w) visitNeighbor(cx + 1, cy);
    if (cy > 0) visitNeighbor(cx, cy - 1);
    if (cy + 1 < h) visitNeighbor(cx, cy + 1);
  }

  // Guard against erasing an entirely blank/white image
  const bgCount = tail;
  if (bgCount === 0 || bgCount / totalPixels >= 0.98) {
    return false;
  }

  // 4. Zero out exterior studio background alpha
  for (let i = 0; i < totalPixels; i += 1) {
    if (bgMask[i] === 1) {
      rgba[i * 4 + 3] = 0;
    }
  }

  // 5. Smooth 2-pass feathered edge along the keyed garment silhouette boundary
  const ring1 = new Uint8Array(totalPixels);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    for (let x = 0; x < w; x += 1) {
      const idx = rowOff + x;
      if (bgMask[idx] === 1) continue;

      let bgNeighbors4 = 0;
      if (x > 0 && bgMask[idx - 1] === 1) bgNeighbors4 += 1;
      if (x + 1 < w && bgMask[idx + 1] === 1) bgNeighbors4 += 1;
      if (y > 0 && bgMask[idx - w] === 1) bgNeighbors4 += 1;
      if (y + 1 < h && bgMask[idx + w] === 1) bgNeighbors4 += 1;

      if (bgNeighbors4 > 0) {
        ring1[idx] = 1;
        const off = idx * 4;
        const r = rgba[off] ?? 0;
        const g = rgba[off + 1] ?? 0;
        const b = rgba[off + 2] ?? 0;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const isBrightFringe = minC >= 205 && maxC - minC <= 32;
        const baseScale = lerp(0.68, 0.24, bgNeighbors4 / 4);
        const featherScale = isBrightFringe ? baseScale * 0.62 : baseScale;
        rgba[off + 3] = Math.round((rgba[off + 3] ?? 255) * featherScale);
      }
    }
  }

  // Pass 2: gentle outer feather on pixels bordering ring1 for smooth Safari/Chrome compositing
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    for (let x = 0; x < w; x += 1) {
      const idx = rowOff + x;
      if (bgMask[idx] === 1 || ring1[idx] === 1) continue;

      let ring1Neighbors4 = 0;
      if (x > 0 && ring1[idx - 1] === 1) ring1Neighbors4 += 1;
      if (x + 1 < w && ring1[idx + 1] === 1) ring1Neighbors4 += 1;
      if (y > 0 && ring1[idx - w] === 1) ring1Neighbors4 += 1;
      if (y + 1 < h && ring1[idx + w] === 1) ring1Neighbors4 += 1;

      if (ring1Neighbors4 > 0) {
        const off = idx * 4;
        const featherScale = lerp(0.95, 0.82, ring1Neighbors4 / 4);
        rgba[off + 3] = Math.round((rgba[off + 3] ?? 255) * featherScale);
      }
    }
  }

  return true;
}

function readLandmarkPoint(
  landmarks: ReadonlyArray<NormalizedPoseLandmark>,
  index: number,
  canvasW: number,
  canvasH: number,
  mirrorX: boolean,
): Point3D | null {
  const lm = landmarks[index];
  if (!lm || !Number.isFinite(lm.x) || !Number.isFinite(lm.y)) {
    return null;
  }
  const nx = mirrorX ? 1 - lm.x : lm.x;
  return {
    x: nx * canvasW,
    y: lm.y * canvasH,
    z: Number.isFinite(lm.z) ? lm.z : 0,
    visibility: clamp(lm.visibility ?? 0.85, 0, 1),
  };
}

/**
 * Pure geometry solver extracting shoulder center, shoulder width, torso height,
 * shoulder roll angle, 3D yaw foreshortening, hip width, and articulated arm vectors
 * from 33 MediaPipe Pose landmarks (unit-testable in pure Node without WebGL/DOM).
 */
export function computeTorsoTransformFromLandmarks(
  landmarks: ReadonlyArray<NormalizedPoseLandmark>,
  canvasW: number,
  canvasH: number,
  options: { mirrorX?: boolean } = {},
): TorsoTransformMetrics {
  const safeW = Math.max(64, Number.isFinite(canvasW) ? canvasW : 768);
  const safeH = Math.max(64, Number.isFinite(canvasH) ? canvasH : 1024);
  const mirrorX = Boolean(options.mirrorX);

  const fallbackLeftShoulder: Point3D = {
    x: safeW * 0.34,
    y: safeH * 0.34,
    z: 0,
    visibility: 0,
  };
  const fallbackRightShoulder: Point3D = {
    x: safeW * 0.66,
    y: safeH * 0.34,
    z: 0,
    visibility: 0,
  };

  const raw11 = readLandmarkPoint(landmarks, 11, safeW, safeH, mirrorX);
  const raw12 = readLandmarkPoint(landmarks, 12, safeW, safeH, mirrorX);

  if (!raw11 || !raw12) {
    const shWidth = safeW * 0.32;
    const torsoH = safeH * 0.36;
    const shCenter = { x: safeW * 0.5, y: safeH * 0.34 };
    const hipCenter = { x: safeW * 0.5, y: safeH * 0.7 };
    return {
      canvasW: safeW,
      canvasH: safeH,
      isValid: false,
      confidence: 0,
      shoulderLeft: fallbackLeftShoulder,
      shoulderRight: fallbackRightShoulder,
      shoulderCenter: shCenter,
      shoulderWidth: shWidth,
      shoulderRollRad: 0,
      yawRad: 0,
      yawForeshortening: 1,
      hipLeft: { x: safeW * 0.39, y: hipCenter.y, z: 0, visibility: 0 },
      hipRight: { x: safeW * 0.61, y: hipCenter.y, z: 0, visibility: 0 },
      hipCenter,
      hipWidth: shWidth * 0.72,
      waistCenter: { x: safeW * 0.5, y: shCenter.y + torsoH * 0.62 },
      waistWidth: shWidth * 0.68,
      torsoHeight: torsoH,
      elbowLeft: { x: safeW * 0.27, y: safeH * 0.52, z: 0.02, visibility: 0 },
      wristLeft: { x: safeW * 0.28, y: safeH * 0.68, z: 0.02, visibility: 0 },
      elbowRight: { x: safeW * 0.73, y: safeH * 0.52, z: 0.02, visibility: 0 },
      wristRight: { x: safeW * 0.72, y: safeH * 0.68, z: 0.02, visibility: 0 },
      leftUpperArmVec: { x: -shWidth * 0.22, y: torsoH * 0.5 },
      rightUpperArmVec: { x: shWidth * 0.22, y: torsoH * 0.5 },
      leftForearmVec: { x: shWidth * 0.04, y: torsoH * 0.45 },
      rightForearmVec: { x: -shWidth * 0.04, y: torsoH * 0.45 },
      kneeLeft: null,
      kneeRight: null,
      ankleLeft: null,
      ankleRight: null,
      nose: { x: safeW * 0.5, y: safeH * 0.19, z: -0.04, visibility: 0 },
      chin: { x: safeW * 0.5, y: safeH * 0.25 },
      headRadius: shWidth * 0.34,
      chestPlaneZ: 0,
    };
  }

  // Order anatomical sides into screen-left vs screen-right so geometry never flips 180°
  const swapped = raw11.x > raw12.x;
  const shoulderLeft = swapped ? raw12 : raw11;
  const shoulderRight = swapped ? raw11 : raw12;

  const rawElbowLeft = readLandmarkPoint(
    landmarks,
    swapped ? 14 : 13,
    safeW,
    safeH,
    mirrorX,
  );
  const rawElbowRight = readLandmarkPoint(
    landmarks,
    swapped ? 13 : 14,
    safeW,
    safeH,
    mirrorX,
  );
  const rawWristLeft = readLandmarkPoint(
    landmarks,
    swapped ? 16 : 15,
    safeW,
    safeH,
    mirrorX,
  );
  const rawWristRight = readLandmarkPoint(
    landmarks,
    swapped ? 15 : 16,
    safeW,
    safeH,
    mirrorX,
  );
  const rawHipLeft = readLandmarkPoint(
    landmarks,
    swapped ? 24 : 23,
    safeW,
    safeH,
    mirrorX,
  );
  const rawHipRight = readLandmarkPoint(
    landmarks,
    swapped ? 23 : 24,
    safeW,
    safeH,
    mirrorX,
  );
  const rawKneeLeft = readLandmarkPoint(
    landmarks,
    swapped ? 26 : 25,
    safeW,
    safeH,
    mirrorX,
  );
  const rawKneeRight = readLandmarkPoint(
    landmarks,
    swapped ? 25 : 26,
    safeW,
    safeH,
    mirrorX,
  );
  const rawAnkleLeft = readLandmarkPoint(
    landmarks,
    swapped ? 28 : 27,
    safeW,
    safeH,
    mirrorX,
  );
  const rawAnkleRight = readLandmarkPoint(
    landmarks,
    swapped ? 27 : 28,
    safeW,
    safeH,
    mirrorX,
  );

  const shoulderDx = shoulderRight.x - shoulderLeft.x;
  const shoulderDy = shoulderRight.y - shoulderLeft.y;
  const shoulderWidth = Math.max(24, Math.hypot(shoulderDx, shoulderDy));
  const shoulderCenter: Point2D = {
    x: (shoulderLeft.x + shoulderRight.x) * 0.5,
    y: (shoulderLeft.y + shoulderRight.y) * 0.5,
  };
  const shoulderRollRad = clamp(
    Math.atan2(shoulderDy, Math.max(1e-3, shoulderDx)),
    -0.75,
    0.75,
  );

  // 3D yaw from normalized Z depth difference between left & right shoulders
  const normShoulderSpan = Math.max(0.08, Math.abs(shoulderDx / safeW));
  const rawYaw = Math.atan2(
    shoulderLeft.z - shoulderRight.z,
    normShoulderSpan,
  );
  const yawRad = clamp(rawYaw, -0.82, 0.82);
  const yawForeshortening = clamp(Math.cos(yawRad), 0.58, 1.0);

  // Perpendicular down-spine axis rotated by shoulder roll
  const spineDownX = -Math.sin(shoulderRollRad);
  const spineDownY = Math.cos(shoulderRollRad);

  const hipsReliable =
    Boolean(rawHipLeft && rawHipRight) &&
    (rawHipLeft?.visibility ?? 0) >= 0.35 &&
    (rawHipRight?.visibility ?? 0) >= 0.35 &&
    ((rawHipLeft?.y ?? 0) + (rawHipRight?.y ?? 0)) * 0.5 >
      shoulderCenter.y + shoulderWidth * 0.45;

  const estimatedTorsoH = shoulderWidth * 1.34;
  const hipLeft: Point3D = hipsReliable
    ? rawHipLeft!
    : {
        x:
          shoulderCenter.x +
          spineDownX * estimatedTorsoH -
          Math.cos(shoulderRollRad) * shoulderWidth * 0.38,
        y:
          shoulderCenter.y +
          spineDownY * estimatedTorsoH -
          Math.sin(shoulderRollRad) * shoulderWidth * 0.38,
        z: (shoulderLeft.z + shoulderRight.z) * 0.5,
        visibility: 0.2,
      };

  const hipRight: Point3D = hipsReliable
    ? rawHipRight!
    : {
        x:
          shoulderCenter.x +
          spineDownX * estimatedTorsoH +
          Math.cos(shoulderRollRad) * shoulderWidth * 0.38,
        y:
          shoulderCenter.y +
          spineDownY * estimatedTorsoH +
          Math.sin(shoulderRollRad) * shoulderWidth * 0.38,
        z: (shoulderLeft.z + shoulderRight.z) * 0.5,
        visibility: 0.2,
      };

  const hipCenter: Point2D = {
    x: (hipLeft.x + hipRight.x) * 0.5,
    y: (hipLeft.y + hipRight.y) * 0.5,
  };
  const rawHipWidth = Math.hypot(hipRight.x - hipLeft.x, hipRight.y - hipLeft.y);
  const hipWidth = clamp(
    rawHipWidth,
    shoulderWidth * 0.52,
    shoulderWidth * 1.28,
  );
  const torsoHeight = clamp(
    Math.hypot(hipCenter.x - shoulderCenter.x, hipCenter.y - shoulderCenter.y),
    shoulderWidth * 0.85,
    shoulderWidth * 2.15,
  );

  const waistCenter: Point2D = {
    x: lerp(shoulderCenter.x, hipCenter.x, 0.64),
    y: lerp(shoulderCenter.y, hipCenter.y, 0.64),
  };
  const waistWidth = lerp(shoulderWidth * 0.82, hipWidth * 0.94, 0.5);

  const defaultElbowLeft: Point3D = {
    x: shoulderLeft.x - shoulderWidth * 0.2 + spineDownX * torsoHeight * 0.52,
    y: shoulderLeft.y + spineDownY * torsoHeight * 0.52,
    z: shoulderLeft.z + 0.02,
    visibility: 0.2,
  };
  const defaultElbowRight: Point3D = {
    x: shoulderRight.x + shoulderWidth * 0.2 + spineDownX * torsoHeight * 0.52,
    y: shoulderRight.y + spineDownY * torsoHeight * 0.52,
    z: shoulderRight.z + 0.02,
    visibility: 0.2,
  };

  const elbowLeft =
    rawElbowLeft && rawElbowLeft.visibility >= 0.3
      ? rawElbowLeft
      : defaultElbowLeft;
  const elbowRight =
    rawElbowRight && rawElbowRight.visibility >= 0.3
      ? rawElbowRight
      : defaultElbowRight;

  const defaultWristLeft: Point3D = {
    x: elbowLeft.x + spineDownX * torsoHeight * 0.44,
    y: elbowLeft.y + spineDownY * torsoHeight * 0.44,
    z: elbowLeft.z,
    visibility: 0.2,
  };
  const defaultWristRight: Point3D = {
    x: elbowRight.x + spineDownX * torsoHeight * 0.44,
    y: elbowRight.y + spineDownY * torsoHeight * 0.44,
    z: elbowRight.z,
    visibility: 0.2,
  };

  const wristLeft =
    rawWristLeft && rawWristLeft.visibility >= 0.3
      ? rawWristLeft
      : defaultWristLeft;
  const wristRight =
    rawWristRight && rawWristRight.visibility >= 0.3
      ? rawWristRight
      : defaultWristRight;

  const leftUpperArmVec: Point2D = {
    x: elbowLeft.x - shoulderLeft.x,
    y: elbowLeft.y - shoulderLeft.y,
  };
  const rightUpperArmVec: Point2D = {
    x: elbowRight.x - shoulderRight.x,
    y: elbowRight.y - shoulderRight.y,
  };
  const leftForearmVec: Point2D = {
    x: wristLeft.x - elbowLeft.x,
    y: wristLeft.y - elbowLeft.y,
  };
  const rightForearmVec: Point2D = {
    x: wristRight.x - elbowRight.x,
    y: wristRight.y - elbowRight.y,
  };

  // Head / chin metrics for crisp face occlusion
  const rawNose = readLandmarkPoint(landmarks, 0, safeW, safeH, mirrorX);
  const rawEarL = readLandmarkPoint(landmarks, 7, safeW, safeH, mirrorX);
  const rawEarR = readLandmarkPoint(landmarks, 8, safeW, safeH, mirrorX);
  const rawMouthL = readLandmarkPoint(landmarks, 9, safeW, safeH, mirrorX);
  const rawMouthR = readLandmarkPoint(landmarks, 10, safeW, safeH, mirrorX);

  const nose: Point3D = rawNose ?? {
    x: shoulderCenter.x - spineDownX * shoulderWidth * 0.56,
    y: shoulderCenter.y - spineDownY * shoulderWidth * 0.56,
    z: (shoulderLeft.z + shoulderRight.z) * 0.5 - 0.04,
    visibility: 0.4,
  };

  const mouthCenter: Point2D =
    rawMouthL && rawMouthR
      ? {
          x: (rawMouthL.x + rawMouthR.x) * 0.5,
          y: (rawMouthL.y + rawMouthR.y) * 0.5,
        }
      : {
          x: nose.x + spineDownX * shoulderWidth * 0.14,
          y: nose.y + spineDownY * shoulderWidth * 0.14,
        };

  const chin: Point2D = {
    x: mouthCenter.x + (mouthCenter.x - nose.x) * 0.95,
    y: Math.min(
      shoulderCenter.y - shoulderWidth * 0.1,
      mouthCenter.y + Math.max(shoulderWidth * 0.1, (mouthCenter.y - nose.y) * 1.15),
    ),
  };

  const earDist =
    rawEarL && rawEarR
      ? Math.hypot(rawEarR.x - rawEarL.x, rawEarR.y - rawEarL.y)
      : shoulderWidth * 0.52;
  const headRadius = clamp(earDist * 0.62, shoulderWidth * 0.24, shoulderWidth * 0.46);

  const chestPlaneZ = (shoulderLeft.z + shoulderRight.z) * 0.5;
  const confidence = Math.min(shoulderLeft.visibility, shoulderRight.visibility);

  return {
    canvasW: safeW,
    canvasH: safeH,
    isValid: confidence >= 0.35 && shoulderWidth >= 28,
    confidence,
    shoulderLeft,
    shoulderRight,
    shoulderCenter,
    shoulderWidth,
    shoulderRollRad,
    yawRad,
    yawForeshortening,
    hipLeft,
    hipRight,
    hipCenter,
    hipWidth,
    waistCenter,
    waistWidth,
    torsoHeight,
    elbowLeft,
    wristLeft,
    elbowRight,
    wristRight,
    leftUpperArmVec,
    rightUpperArmVec,
    leftForearmVec,
    rightForearmVec,
    kneeLeft: rawKneeLeft && rawKneeLeft.visibility >= 0.35 ? rawKneeLeft : null,
    kneeRight: rawKneeRight && rawKneeRight.visibility >= 0.35 ? rawKneeRight : null,
    ankleLeft: rawAnkleLeft && rawAnkleLeft.visibility >= 0.35 ? rawAnkleLeft : null,
    ankleRight: rawAnkleRight && rawAnkleRight.visibility >= 0.35 ? rawAnkleRight : null,
    nose,
    chin,
    headRadius,
    chestPlaneZ,
  };
}

/**
 * Computes a subdivided `(cols + 1) x (rows + 1)` garment deformation grid (default 10x14)
 * with anatomical slot-aware draping (`upper`, `lower`, `onePiece`, `outerwear`),
 * 3D yaw perspective skew, sleeve articulation along upper-arm/forearm vectors,
 * and dynamic hem inertia while swaying. Pure math — unit-testable in Node without WebGL!
 */
export function buildSubdividedGarmentGrid(
  rig: Pick<LiveGarmentRigLayerLike, 'slot' | 'sleeveStyle' | 'anchorRig' | 'meshGrid'>,
  pose: TorsoTransformMetrics,
  cols = 10,
  rows = 14,
  dynamics: GarmentMeshGridDynamics = {},
  fitOpts?: {
    fitMode?: LiveGarmentFitMode;
    alphaProfile?: GarmentAlphaProfile | null;
  },
): SubdividedGarmentGrid {
  const safeCols = Math.max(2, Math.min(24, Math.floor(cols)));
  const safeRows = Math.max(2, Math.min(32, Math.floor(rows)));
  const slot: TryOnGarmentSlot = rig.slot ?? 'upper';
  const sleeveStyle: GarmentSleeveStyle = rig.sleeveStyle ?? 'short_sleeve';
  const fitScale = resolveGarmentFitScale(fitOpts?.fitMode);
  const alphaProf = fitOpts?.alphaProfile ?? null;
  const bounds = alphaProf?.bounds ?? rig.anchorRig?.garmentBounds ?? DEFAULT_GARMENT_BOUNDS;

  const cosRoll = Math.cos(pose.shoulderRollRad);
  const sinRoll = Math.sin(pose.shoulderRollRad);
  // Unit vectors along shoulder (right) and down spine
  const axisRightX = cosRoll;
  const axisRightY = sinRoll;
  const axisDownX = -sinRoll;
  const axisDownY = cosRoll;

  const swayVelX = clamp(dynamics.swayVelocityX ?? 0, -28, 28);
  const timeSec = Number.isFinite(dynamics.timeSec) ? (dynamics.timeSec ?? 0) : 0;
  const yawSin = Math.sin(pose.yawRad);

  const vertexCount = (safeCols + 1) * (safeRows + 1);
  const vertices: Point2D[] = new Array(vertexCount);
  const uvs: Array<{ u: number; v: number }> = new Array(vertexCount);

  const isSleevedUpper =
    (slot === 'upper' || slot === 'outerwear' || slot === 'onePiece') &&
    sleeveStyle !== 'sleeveless';

  // Sleeve boundary columns in normalized [0..1] garment space
  const leftSleeveEdge = isSleevedUpper
    ? clamp(
        rig.anchorRig?.shoulderLeft?.x !== undefined
          ? (rig.anchorRig.shoulderLeft.x - bounds.x0) /
              Math.max(0.05, bounds.x1 - bounds.x0)
          : 0.24,
        0.14,
        0.34,
      )
    : 0;
  const rightSleeveEdge = isSleevedUpper
    ? clamp(
        rig.anchorRig?.shoulderRight?.x !== undefined
          ? (rig.anchorRig.shoulderRight.x - bounds.x0) /
              Math.max(0.05, bounds.x1 - bounds.x0)
          : 0.76,
        0.66,
        0.86,
      )
    : 1;

  // Determine vertical anchor spans per garment slot
  const lowerBottomY = (() => {
    if (pose.ankleLeft && pose.ankleRight) {
      return (pose.ankleLeft.y + pose.ankleRight.y) * 0.5;
    }
    if (pose.kneeLeft && pose.kneeRight) {
      const kneeY = (pose.kneeLeft.y + pose.kneeRight.y) * 0.5;
      return kneeY + (kneeY - pose.hipCenter.y) * 0.72;
    }
    return pose.hipCenter.y + pose.torsoHeight * 1.22;
  })();

  const onePieceBottomY = (() => {
    if (pose.kneeLeft && pose.kneeRight) {
      return (pose.kneeLeft.y + pose.kneeRight.y) * 0.5 + pose.torsoHeight * 0.14;
    }
    return pose.hipCenter.y + pose.torsoHeight * 0.88;
  })();

  const sleeveReach = sleeveStyle === 'long_sleeve' ? 1.0 : 0.48;

  const shoulderAnchorV = 0.14;
  const resolveUvV = (vNorm: number): number => {
    if (!alphaProf) return lerp(bounds.y0, bounds.y1, vNorm);
    if (vNorm <= shoulderAnchorV) {
      return lerp(alphaProf.bounds.y0, alphaProf.shoulderY, vNorm / shoulderAnchorV);
    }
    if (vNorm <= 0.48) {
      return lerp(
        alphaProf.shoulderY,
        alphaProf.waistY,
        (vNorm - shoulderAnchorV) / (0.48 - shoulderAnchorV),
      );
    }
    return lerp(alphaProf.waistY, alphaProf.bounds.y1, (vNorm - 0.48) / 0.52);
  };

  for (let r = 0; r <= safeRows; r += 1) {
    const vNorm = r / safeRows;
    const uvV = clamp(resolveUvV(vNorm), 0, 1);
    const rowX0 = alphaProf
      ? vNorm <= 0.48
        ? lerp(alphaProf.shoulderX0, alphaProf.waistX0, smoothstep(0.1, 0.48, vNorm))
        : lerp(alphaProf.waistX0, alphaProf.hemX0, smoothstep(0.48, 0.94, vNorm))
      : bounds.x0;
    const rowX1 = alphaProf
      ? vNorm <= 0.48
        ? lerp(alphaProf.shoulderX1, alphaProf.waistX1, smoothstep(0.1, 0.48, vNorm))
        : lerp(alphaProf.waistX1, alphaProf.hemX1, smoothstep(0.48, 0.94, vNorm))
      : bounds.x1;

    for (let c = 0; c <= safeCols; c += 1) {
      const uNorm = c / safeCols;
      const uvU = lerp(rowX0, rowX1, uNorm);
      const idx = r * (safeCols + 1) + c;
      uvs[idx] = { u: uvU, v: uvV };

      const centeredU = uNorm - 0.5; // [-0.5, +0.5]
      // Perspective depth skew from 3D yaw (farther side compresses slightly)
      const yawDepthScale = 1 + yawSin * centeredU * 0.26;
      const yawDropPx = yawSin * centeredU * pose.shoulderWidth * 0.06;

      let x = pose.shoulderCenter.x;
      let y = pose.shoulderCenter.y;

      if (slot === 'lower') {
        // Waist/hip anchored trousers or skirt
        const topCenterX = pose.hipCenter.x - axisDownX * pose.torsoHeight * 0.14;
        const topCenterY = pose.hipCenter.y - axisDownY * pose.torsoHeight * 0.14;
        const totalDrop = Math.max(pose.torsoHeight * 0.85, lowerBottomY - topCenterY);
        const waistSpan = pose.hipWidth * 1.24 * fitScale;
        const hemSpan = pose.hipWidth * 1.46 * fitScale;
        const halfWidth = lerp(waistSpan, hemSpan, vNorm) * 0.5 * yawDepthScale;

        const centerX = topCenterX + axisDownX * totalDrop * vNorm;
        const centerY = topCenterY + axisDownY * totalDrop * vNorm;

        const hemWeight = smoothstep(0.35, 1.0, vNorm);
        const inertiaX =
          -swayVelX * hemWeight * hemWeight * 1.25 +
          Math.sin(timeSec * 2.1 + uNorm * 4.5) * hemWeight * 1.4;

        x = centerX + axisRightX * (centeredU * 2 * halfWidth) + inertiaX;
        y = centerY + axisRightY * (centeredU * 2 * halfWidth) + yawDropPx;
      } else {
        // Upper / Outerwear / One-Piece torso core anchored at vNorm = shoulderAnchorV -> pose.shoulderCenter
        const collarFrac = alphaProf
          ? clamp(
              (alphaProf.shoulderY - alphaProf.bounds.y0) /
                Math.max(0.18, alphaProf.bounds.y1 - alphaProf.bounds.y0),
              0.04,
              0.22,
            )
          : 0.09;
        const topRise =
          pose.shoulderWidth *
          clamp(
            collarFrac * 1.65,
            slot === 'outerwear' ? 0.14 : 0.11,
            0.26,
          );
        const topCenterX = pose.shoulderCenter.x - axisDownX * topRise;
        const topCenterY = pose.shoulderCenter.y - axisDownY * topRise;

        const torsoBottomMult =
          slot === 'outerwear' ? 1.18 : slot === 'upper' ? 1.08 : 1.0;
        const bodyDropFromShoulder =
          slot === 'onePiece'
            ? Math.max(pose.torsoHeight * 1.56, onePieceBottomY - pose.shoulderCenter.y)
            : pose.torsoHeight * torsoBottomMult;

        const widthBoost = (slot === 'outerwear' ? 1.16 : 1.06) * fitScale;
        const topSpan = pose.shoulderWidth * (isSleevedUpper ? 1.38 : 1.12) * widthBoost;
        const midSpan = pose.waistWidth * 1.18 * widthBoost;
        const bottomSpan =
          slot === 'onePiece'
            ? pose.hipWidth * 1.56 * fitScale
            : Math.max(pose.hipWidth * 1.24, pose.shoulderWidth * 0.98) * widthBoost;

        let rowHalfWidth: number;
        if (vNorm <= 0.55) {
          rowHalfWidth = lerp(topSpan, midSpan, vNorm / 0.55) * 0.5;
        } else {
          rowHalfWidth = lerp(midSpan, bottomSpan, (vNorm - 0.55) / 0.45) * 0.5;
        }
        rowHalfWidth *= yawDepthScale;

        let centerX: number;
        let centerY: number;
        if (vNorm <= shoulderAnchorV) {
          const collarT = vNorm / shoulderAnchorV;
          centerX = lerp(topCenterX, pose.shoulderCenter.x, collarT);
          centerY = lerp(topCenterY, pose.shoulderCenter.y, collarT);
        } else {
          const bodyT = (vNorm - shoulderAnchorV) / (1 - shoulderAnchorV);
          const hipPivot = slot === 'onePiece' ? 0.48 : 0.9;
          const hipBlend = clamp(bodyT / hipPivot, 0, 1.35);
          const extraSkirtDrop =
            slot === 'onePiece'
              ? Math.max(0, bodyT - hipPivot) *
                ((bodyDropFromShoulder - pose.torsoHeight) / (1 - hipPivot))
              : (bodyDropFromShoulder - pose.torsoHeight) * bodyT;
          centerX =
            pose.shoulderCenter.x +
            (pose.hipCenter.x - pose.shoulderCenter.x) * Math.min(1, hipBlend) +
            axisDownX * extraSkirtDrop;
          centerY =
            pose.shoulderCenter.y +
            (pose.hipCenter.y - pose.shoulderCenter.y) * Math.min(1, hipBlend) +
            axisDownY * extraSkirtDrop;
        }

        // Collar curve subtly scoops center neckline (suppressed on high-collar garments)
        const scoopScale = alphaProf && collarFrac > 0.1 ? 0 : 1;
        const neckScoop =
          (1 - smoothstep(0, shoulderAnchorV, vNorm)) *
          Math.exp(-Math.pow(centeredU / 0.18, 2)) *
          pose.shoulderWidth *
          0.055 *
          scoopScale;

        x = centerX + axisRightX * (centeredU * 2 * rowHalfWidth);
        y = centerY + axisRightY * (centeredU * 2 * rowHalfWidth) + neckScoop + yawDropPx;

        // Articulated sleeve warp along upper-arm + forearm vectors
        const maxSleeveV = slot === 'onePiece' ? 0.34 : 0.86;
        if (isSleevedUpper && vNorm > shoulderAnchorV && vNorm <= maxSleeveV) {
          const sleeveRowProgress = clamp(
            (vNorm - shoulderAnchorV) / Math.max(0.16, maxSleeveV - shoulderAnchorV),
            0,
            1,
          );
          const onePieceWaistTaper =
            slot === 'onePiece' ? 1 - smoothstep(0.22, 0.34, vNorm) : 1;

          if (uNorm < leftSleeveEdge) {
            const sleeveWeight = smoothstep(leftSleeveEdge, 0, uNorm);
            const armParam = clamp(sleeveRowProgress * sleeveReach, 0, 1);
            const upperPart = Math.min(1, armParam * 1.35);
            const forearmPart = Math.max(0, (armParam - 0.55) / 0.45);
            const cuffWidth = pose.shoulderWidth * (slot === 'outerwear' ? 0.22 : 0.17);
            const perpLen = Math.max(
              1,
              Math.hypot(pose.leftUpperArmVec.x, pose.leftUpperArmVec.y),
            );
            let armPerpX = -pose.leftUpperArmVec.y / perpLen;
            let armPerpY = pose.leftUpperArmVec.x / perpLen;
            // Orient outer sleeve edge away from torso center
            if (
              armPerpX * (pose.shoulderLeft.x - pose.shoulderCenter.x) +
                armPerpY * (pose.shoulderLeft.y - pose.waistCenter.y) <
              0
            ) {
              armPerpX = -armPerpX;
              armPerpY = -armPerpY;
            }

            const sleeveTargetX =
              pose.shoulderLeft.x +
              pose.leftUpperArmVec.x * upperPart +
              pose.leftForearmVec.x * forearmPart * 0.72 +
              armPerpX * cuffWidth * (sleeveWeight - 0.35);
            const sleeveTargetY =
              pose.shoulderLeft.y +
              pose.leftUpperArmVec.y * upperPart +
              pose.leftForearmVec.y * forearmPart * 0.72 +
              armPerpY * cuffWidth * (sleeveWeight - 0.35);

            const blend =
              sleeveWeight *
              onePieceWaistTaper *
              (0.45 + 0.55 * smoothstep(0.05, 0.35, sleeveRowProgress));
            x = lerp(x, sleeveTargetX, blend);
            y = lerp(y, sleeveTargetY, blend);
          } else if (uNorm > rightSleeveEdge) {
            const sleeveWeight = smoothstep(rightSleeveEdge, 1, uNorm);
            const armParam = clamp(sleeveRowProgress * sleeveReach, 0, 1);
            const upperPart = Math.min(1, armParam * 1.35);
            const forearmPart = Math.max(0, (armParam - 0.55) / 0.45);
            const cuffWidth = pose.shoulderWidth * (slot === 'outerwear' ? 0.22 : 0.17);
            const perpLen = Math.max(
              1,
              Math.hypot(pose.rightUpperArmVec.x, pose.rightUpperArmVec.y),
            );
            let armPerpX = pose.rightUpperArmVec.y / perpLen;
            let armPerpY = -pose.rightUpperArmVec.x / perpLen;
            // Orient outer sleeve edge away from torso center
            if (
              armPerpX * (pose.shoulderRight.x - pose.shoulderCenter.x) +
                armPerpY * (pose.shoulderRight.y - pose.waistCenter.y) <
              0
            ) {
              armPerpX = -armPerpX;
              armPerpY = -armPerpY;
            }

            const sleeveTargetX =
              pose.shoulderRight.x +
              pose.rightUpperArmVec.x * upperPart +
              pose.rightForearmVec.x * forearmPart * 0.72 +
              armPerpX * cuffWidth * (sleeveWeight - 0.35);
            const sleeveTargetY =
              pose.shoulderRight.y +
              pose.rightUpperArmVec.y * upperPart +
              pose.rightForearmVec.y * forearmPart * 0.72 +
              armPerpY * cuffWidth * (sleeveWeight - 0.35);

            const blend =
              sleeveWeight *
              onePieceWaistTaper *
              (0.45 + 0.55 * smoothstep(0.05, 0.35, sleeveRowProgress));
            x = lerp(x, sleeveTargetX, blend);
            y = lerp(y, sleeveTargetY, blend);
          }
        }

        // Dynamic hem inertia & gentle drape lag when swaying
        const hemWeight = smoothstep(slot === 'onePiece' ? 0.42 : 0.56, 1.0, vNorm);
        if (hemWeight > 0) {
          const inertiaFactor = slot === 'onePiece' ? 1.85 : 1.15;
          const hemLagX = -swayVelX * hemWeight * hemWeight * inertiaFactor;
          const microWaveX =
            Math.sin(timeSec * 2.4 + uNorm * 5.2 + vNorm * 3.1) * hemWeight * 1.35;
          const microWaveY =
            Math.cos(timeSec * 1.9 + uNorm * 4.0) * hemWeight * 0.7;
          x += hemLagX + microWaveX;
          y += microWaveY;
        }
      }

      vertices[idx] = { x, y };
    }
  }

  const triangles: Array<[number, number, number]> = [];
  const stride = safeCols + 1;
  for (let r = 0; r < safeRows; r += 1) {
    for (let c = 0; c < safeCols; c += 1) {
      const i00 = r * stride + c;
      const i10 = i00 + 1;
      const i01 = (r + 1) * stride + c;
      const i11 = i01 + 1;
      triangles.push([i00, i10, i11]);
      triangles.push([i00, i11, i01]);
    }
  }

  return {
    slot,
    cols: safeCols,
    rows: safeRows,
    vertices,
    uvs,
    triangles,
  };
}

/**
 * Picks the highest-compatibility browser video codec for RAM-only canvas recording:
 * Safari macOS (`video/mp4;codecs=avc1.42E01E` / `video/mp4`) -> Chromium VP9 -> VP8 -> WebM.
 */
export function pickBestRecorderMimeType(
  isTypeSupported?: (mimeType: string) => boolean,
): RecorderMimeSelection | null {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function'
      ? (mime: string) => {
          try {
            return MediaRecorder.isTypeSupported(mime);
          } catch {
            return false;
          }
        }
      : null);

  if (!checker) {
    return null;
  }

  for (const candidate of RECORDER_MIME_CANDIDATES) {
    if (checker(candidate.mimeType)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Creates a RAM-only `MediaRecorder` attached to a live `<canvas>` (30 FPS, default 5s cap)
 * with guaranteed track + timer cleanup on stop/cancel.
 */
export function createCanvasVideoRecorder(
  canvas: HTMLCanvasElement,
  options: CanvasVideoRecorderOptions = {},
): CanvasVideoRecorderHandle {
  if (
    typeof MediaRecorder === 'undefined' ||
    typeof canvas.captureStream !== 'function'
  ) {
    throw new Error(
      'Trình duyệt hiện tại chưa hỗ trợ xuất video trực tiếp từ khung hình.',
    );
  }

  const fps = clamp(options.fps ?? 30, 12, 60);
  const maxDurationMs = Math.max(1000, Math.min(15_000, options.maxDurationMs ?? 5000));
  const videoBitsPerSecond = options.videoBitsPerSecond ?? 4_500_000;

  const picked = pickBestRecorderMimeType() ?? {
    mimeType: 'video/webm',
    extension: 'webm' as const,
  };

  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let chunks: BlobPart[] = [];
  let startedAt = 0;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  let stoppedPromise: Promise<RecordedCanvasVideoResult> | null = null;
  let resolveStop: ((res: RecordedCanvasVideoResult) => void) | null = null;
  let rejectStop: ((err: Error) => void) | null = null;
  let cancelled = false;

  const releaseResources = () => {
    if (stopTimer !== null) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    if (progressTimer !== null) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // Ignore already stopped stream tracks
        }
      });
      stream = null;
    }
  };

  const stopRecorderSafely = () => {
    if (!recorder || recorder.state === 'inactive') return;
    try {
      if (
        recorder.state === 'recording' &&
        typeof recorder.requestData === 'function'
      ) {
        recorder.requestData();
      }
    } catch {
      // Safari/WebKit may throw InvalidStateError if track already ended
    }
    try {
      recorder.stop();
    } catch {
      // Ignore stop race
    }
  };

  const start = () => {
    if (recorder) return;
    cancelled = false;
    chunks = [];
    stream = canvas.captureStream(fps);
    const recorderOpts: MediaRecorderOptions = {
      videoBitsPerSecond,
      ...(picked.mimeType ? { mimeType: picked.mimeType } : {}),
    };
    try {
      recorder = new MediaRecorder(stream, recorderOpts);
    } catch {
      recorder = new MediaRecorder(stream);
    }

    stoppedPromise = new Promise<RecordedCanvasVideoResult>((resolve, reject) => {
      resolveStop = resolve;
      rejectStop = reject;
    });
    // Prevent unhandled rejection warnings if cancel() is invoked before stop() is awaited
    stoppedPromise.catch(() => {});

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    recorder.onerror = () => {
      releaseResources();
      rejectStop?.(new Error('Không thể ghi hình video từ khung thử đồ lúc này.'));
    };

    recorder.onstop = () => {
      const durationMs = Math.max(100, Date.now() - startedAt);
      const finalMime = recorder?.mimeType || picked.mimeType || 'video/webm';
      const finalExt: 'mp4' | 'webm' = finalMime.toLowerCase().includes('mp4')
        ? 'mp4'
        : picked.extension;
      releaseResources();
      if (cancelled) {
        chunks = [];
        return;
      }
      const blob = new Blob(chunks, { type: finalMime });
      chunks = [];
      options.onProgress?.(Math.min(maxDurationMs, durationMs), 1);
      resolveStop?.({
        blob,
        mimeType: finalMime,
        extension: finalExt,
        durationMs,
        sizeBytes: blob.size,
      });
    };

    startedAt = Date.now();
    // 250ms timeslice ensures Safari MediaRecorder flushes fragmented MP4 chunks reliably
    recorder.start(250);
    options.onProgress?.(0, 0);

    progressTimer = setInterval(() => {
      const elapsed = Math.min(maxDurationMs, Date.now() - startedAt);
      options.onProgress?.(elapsed, clamp(elapsed / maxDurationMs, 0, 1));
    }, 80);

    stopTimer = setTimeout(() => {
      stopRecorderSafely();
    }, maxDurationMs);
  };

  const stop = async (): Promise<RecordedCanvasVideoResult> => {
    if (!recorder || !stoppedPromise) {
      throw new Error('Trình quay video chưa được bắt đầu.');
    }
    stopRecorderSafely();
    return stoppedPromise;
  };

  const cancel = () => {
    cancelled = true;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignore cancel stop errors
      }
    }
    releaseResources();
    chunks = [];
    rejectStop?.(new Error('Đã hủy quay video.'));
  };

  return {
    mimeType: picked.mimeType,
    extension: picked.extension,
    start,
    stop,
    cancel,
  };
}

interface TextureCacheEntry {
  url: string;
  image: HTMLImageElement;
  /** Prepared drawable source (either `image` directly or border-keyed offscreen canvas) */
  source: HTMLImageElement | HTMLCanvasElement;
  /** Cached tight opaque alpha profile for row-wise UV & collar anchoring */
  alphaProfile: GarmentAlphaProfile | null;
  /** Cached lighting-adjusted offscreen canvas keyed by quantized `(brightnessBucket, warmthBucket)` */
  litCanvas: HTMLCanvasElement | null;
  litKey: string;
  lastLitUpdateFrame: number;
  width: number;
  height: number;
  loaded: boolean;
  failed: boolean;
  borderKeyed: boolean;
}

function disposeTextureEntry(entry: TextureCacheEntry): void {
  if (entry.litCanvas) {
    entry.litCanvas.width = 0;
    entry.litCanvas.height = 0;
    entry.litCanvas = null;
  }
  if (entry.source !== entry.image && 'width' in entry.source && 'height' in entry.source) {
    entry.source.width = 0;
    entry.source.height = 0;
  }
}

interface CrossfadeSlotState {
  currentUrl: string;
  prevUrl: string | null;
  startedAtMs: number;
}

function drawTexturedTriangle(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement | HTMLCanvasElement,
  sx0: number,
  sy0: number,
  sx1: number,
  sy1: number,
  sx2: number,
  sy2: number,
  dx0: number,
  dy0: number,
  dx1: number,
  dy1: number,
  dx2: number,
  dy2: number,
): void {
  const denom = (sx1 - sx0) * (sy2 - sy0) - (sx2 - sx0) * (sy1 - sy0);
  if (Math.abs(denom) < 1e-4) return;

  const invDet = 1 / denom;
  const a = ((dx1 - dx0) * (sy2 - sy0) - (dx2 - dx0) * (sy1 - sy0)) * invDet;
  const b = ((dy1 - dy0) * (sy2 - sy0) - (dy2 - dy0) * (sy1 - sy0)) * invDet;
  const c = ((dx2 - dx0) * (sx1 - sx0) - (dx1 - dx0) * (sx2 - sx0)) * invDet;
  const d = ((dy2 - dy0) * (sx1 - sx0) - (dy1 - dy0) * (sx2 - sx0)) * invDet;
  const e = dx0 - a * sx0 - c * sy0;
  const f = dy0 - b * sx0 - d * sy0;

  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d) ||
    !Number.isFinite(e) ||
    !Number.isFinite(f)
  ) {
    return;
  }

  // Subtle ~0.45px outward seam expansion eliminates Safari Canvas2D hairline cracks between adjacent mesh triangles
  const cx = (dx0 + dx1 + dx2) / 3;
  const cy = (dy0 + dy1 + dy2) / 3;
  const expand = (px: number, py: number): [number, number] => {
    const vx = px - cx;
    const vy = py - cy;
    const len = Math.hypot(vx, vy);
    if (len < 1e-3) return [px, py];
    const pad = 0.45 / len;
    return [px + vx * pad, py + vy * pad];
  };

  const [ex0, ey0] = expand(dx0, dy0);
  const [ex1, ey1] = expand(dx1, dy1);
  const [ex2, ey2] = expand(dx2, dy2);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex0, ey0);
  ctx.lineTo(ex1, ey1);
  ctx.lineTo(ex2, ey2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

function drawCapsulePath(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const angle = Math.atan2(dy, dx);
  ctx.beginPath();
  ctx.arc(x0, y0, radius, angle + Math.PI * 0.5, angle + Math.PI * 1.5);
  ctx.arc(x1, y1, radius, angle - Math.PI * 0.5, angle + Math.PI * 0.5);
  ctx.closePath();
}

function drawAspectCoverVideo(
  ctx: CanvasRenderingContext2D,
  videoEl: HTMLVideoElement,
  canvasW: number,
  canvasH: number,
  mirrorX: boolean,
): void {
  const srcW = videoEl.videoWidth;
  const srcH = videoEl.videoHeight;
  if (srcW <= 0 || srcH <= 0) return;

  const { cropX, cropY, cropW, cropH } = computeAspectCoverCrop(
    srcW,
    srcH,
    canvasW,
    canvasH,
  );

  ctx.save();
  if (mirrorX) {
    ctx.translate(canvasW, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(videoEl, cropX, cropY, cropW, cropH, 0, 0, canvasW, canvasH);
  ctx.restore();
}

export interface PreparedGarmentTextureSource {
  source: HTMLImageElement | HTMLCanvasElement;
  width: number;
  height: number;
  borderKeyed: boolean;
  alphaProfile: GarmentAlphaProfile | null;
}

/**
 * Single-pass offscreen garment texture preparation (max 768px):
 * runs studio-white exterior border BFS keying AND scans tight `GarmentAlphaProfile`
 * in one `getImageData` readback. Safe against CORS-tainted or headless environments.
 */
export function prepareGarmentTextureSource(
  img: HTMLImageElement,
): PreparedGarmentTextureSource {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (typeof document === 'undefined' || w < 4 || h < 4) {
    return {
      source: img,
      width: Math.max(0, w),
      height: Math.max(0, h),
      borderKeyed: false,
      alphaProfile: null,
    };
  }
  try {
    const scale = Math.min(1, 768 / Math.max(w, h));
    const kw = Math.max(4, Math.round(w * scale));
    const kh = Math.max(4, Math.round(h * scale));
    const workCanvas = document.createElement('canvas');
    workCanvas.width = kw;
    workCanvas.height = kh;
    const kCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    if (!kCtx) {
      return { source: img, width: w, height: h, borderKeyed: false, alphaProfile: null };
    }
    kCtx.drawImage(img, 0, 0, kw, kh);
    const imgData = kCtx.getImageData(0, 0, kw, kh);
    const borderKeyed = keyBorderWhiteBackgroundRgba(imgData.data, kw, kh);
    const alphaProfile = scanGarmentAlphaProfileFromRgba(imgData.data, kw, kh);
    if (borderKeyed) {
      kCtx.putImageData(imgData, 0, 0);
      return {
        source: workCanvas,
        width: kw,
        height: kh,
        borderKeyed: true,
        alphaProfile,
      };
    }
    workCanvas.width = 0;
    workCanvas.height = 0;
    return { source: img, width: w, height: h, borderKeyed: false, alphaProfile };
  } catch {
    return { source: img, width: w, height: h, borderKeyed: false, alphaProfile: null };
  }
}

/**
 * One-time exterior studio-white background removal into an offscreen canvas (max 768px)
 * for opaque garment images. Returns `null` when image already has alpha, fails CORS, or is non-studio.
 */
export function keyGarmentImageBorder(img: HTMLImageElement): HTMLCanvasElement | null {
  const prepared = prepareGarmentTextureSource(img);
  return prepared.borderKeyed && prepared.source !== img
    ? (prepared.source as HTMLCanvasElement)
    : null;
}

/**
 * Samples mean RGB from a 24x32 probe canvas for ambient room lighting matching.
 */
export function sampleAmbientRgbFromCanvas(
  probeCanvas: HTMLCanvasElement,
  source: CanvasImageSource,
  crop?: AspectCoverCropRect,
): [number, number, number] | null {
  const pCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
  if (!pCtx) return null;
  try {
    if (crop) {
      pCtx.drawImage(source, crop.cropX, crop.cropY, crop.cropW, crop.cropH, 0, 0, 24, 32);
    } else {
      pCtx.drawImage(source, 0, 0, 24, 32);
    }
    const { data } = pCtx.getImageData(0, 0, 24, 32);
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    const count = data.length >> 2;
    if (count === 0) return null;
    for (let i = 0; i < data.length; i += 4) {
      rSum += data[i] ?? 0;
      gSum += data[i + 1] ?? 0;
      bSum += data[i + 2] ?? 0;
    }
    return [rSum / count, gSum / count, bSum / count];
  } catch {
    return null;
  }
}

/**
 * High-speed 30–60 FPS 2D/Affine-Mesh AR Live Mirror renderer with:
 * - Zero-allocation reusable offscreen buffers
 * - Z-ordered multi-layer subdivided garment warping (`lower -> onePiece -> upper -> outerwear`)
 * - Live room luminance & warmth matching (sampled every 30 frames)
 * - `<300ms` crossfade Hot-Swap transitions
 * - Foreground forearm/hand & face/chin occlusion pass
 */
export class LiveGarmentMeshRenderer {
  private readonly textureCache = new Map<string, TextureCacheEntry>();
  private readonly slotCrossfade = new Map<TryOnGarmentSlot, CrossfadeSlotState>();
  private frameCounter = 0;
  private ambientLuma = 148;
  private ambientRgb: [number, number, number] = [152, 148, 144];
  private lastShoulderCenterX: number | null = null;
  private smoothedSwayVelX = 0;
  private videoScratchCanvas: HTMLCanvasElement | null = null;
  private probeCanvas: HTMLCanvasElement | null = null;

  private ensureScratchCanvas(w: number, h: number): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    if (!this.videoScratchCanvas) {
      this.videoScratchCanvas = document.createElement('canvas');
    }
    if (this.videoScratchCanvas.width !== w || this.videoScratchCanvas.height !== h) {
      this.videoScratchCanvas.width = w;
      this.videoScratchCanvas.height = h;
    }
    return this.videoScratchCanvas;
  }

  private sampleRoomLighting(videoSource: CanvasImageSource): void {
    if (typeof document === 'undefined') return;
    if (!this.probeCanvas) {
      this.probeCanvas = document.createElement('canvas');
      this.probeCanvas.width = 24;
      this.probeCanvas.height = 32;
    }
    const sampled = sampleAmbientRgbFromCanvas(this.probeCanvas, videoSource);
    if (!sampled) return;
    const [mr, mg, mb] = sampled;
    this.ambientRgb = [
      lerp(this.ambientRgb[0], mr, 0.28),
      lerp(this.ambientRgb[1], mg, 0.28),
      lerp(this.ambientRgb[2], mb, 0.28),
    ];
    this.ambientLuma = lerp(this.ambientLuma, 0.299 * mr + 0.587 * mg + 0.114 * mb, 0.28);
  }

  public preloadLayerTexture(url: string): TextureCacheEntry | null {
    const trimmed = url.trim();
    if (!trimmed || typeof Image === 'undefined') return null;
    const existing = this.textureCache.get(trimmed);
    if (existing) return existing;

    const img = new Image();
    if (!trimmed.startsWith('data:') && !trimmed.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    const entry: TextureCacheEntry = {
      url: trimmed,
      image: img,
      source: img,
      alphaProfile: null,
      litCanvas: null,
      litKey: '',
      lastLitUpdateFrame: -100,
      width: 0,
      height: 0,
      loaded: false,
      failed: false,
      borderKeyed: false,
    };
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w <= 0 || h <= 0) {
        entry.failed = true;
        return;
      }
      const prepared = prepareGarmentTextureSource(img);
      entry.source = prepared.source;
      entry.width = prepared.width;
      entry.height = prepared.height;
      entry.borderKeyed = prepared.borderKeyed;
      entry.alphaProfile = prepared.alphaProfile;
      entry.loaded = true;
    };
    img.onerror = () => {
      entry.failed = true;
    };
    img.src = trimmed;

    // Bound texture cache to 16 garments in RAM and release evicted backing canvases
    if (this.textureCache.size >= 16) {
      const oldest = this.textureCache.keys().next().value;
      if (oldest) {
        const evicted = this.textureCache.get(oldest);
        if (evicted) disposeTextureEntry(evicted);
        this.textureCache.delete(oldest);
      }
    }
    this.textureCache.set(trimmed, entry);
    return entry;
  }

  private drawWarpedLayer(
    ctx: CanvasRenderingContext2D,
    layer: LiveGarmentRigLayerLike,
    texture: TextureCacheEntry,
    grid: SubdividedGarmentGrid,
    alpha: number,
    enableLightingMatch: boolean,
  ): void {
    if (!texture.loaded || alpha <= 0.01) return;
    const imgW = texture.width || texture.image.naturalWidth || texture.image.width;
    const imgH = texture.height || texture.image.naturalHeight || texture.image.height;
    if (imgW <= 0 || imgH <= 0) return;

    // Safari 60 FPS optimization: NEVER apply `ctx.filter` inside the 280-triangle loop!
    // Pre-bake room brightness/warmth into a single cached offscreen `litCanvas` keyed by
    // quantized `(brightnessBucket, warmthBucket)` at most once every 6 frames.
    let drawSource: HTMLImageElement | HTMLCanvasElement = texture.source;
    if (enableLightingMatch && typeof document !== 'undefined') {
      const garmentMean = clamp(
        normalizeGarmentLuminanceMean(layer.luminanceMean),
        65,
        225,
      );
      const brightnessRatio = clamp(
        1.0 + ((this.ambientLuma - garmentMean) / 255) * 0.48,
        0.74,
        1.22,
      );
      const warmthRatio = clamp(
        (this.ambientRgb[0] - this.ambientRgb[2]) / 255,
        -0.12,
        0.16,
      );
      const brightnessBucket = Math.round(brightnessRatio * 20);
      const warmthBucket = Math.round(warmthRatio * 25);
      const litKey = `${brightnessBucket}:${warmthBucket}`;
      const isNeutral = brightnessBucket === 20 && warmthBucket === 0;

      if (!isNeutral) {
        const shouldRefreshLit =
          !texture.litCanvas ||
          (texture.litKey !== litKey &&
            (texture.lastLitUpdateFrame < 0 ||
              this.frameCounter - texture.lastLitUpdateFrame >= 6));

        if (shouldRefreshLit) {
          if (!texture.litCanvas) {
            texture.litCanvas = document.createElement('canvas');
          }
          if (texture.litCanvas.width !== imgW || texture.litCanvas.height !== imgH) {
            texture.litCanvas.width = imgW;
            texture.litCanvas.height = imgH;
          }
          const lCtx = texture.litCanvas.getContext('2d');
          if (lCtx) {
            const qBright = brightnessBucket / 20;
            const qWarmth = warmthBucket / 25;
            const sepiaAmt = qWarmth > 0.03 ? clamp(qWarmth * 0.65, 0, 0.14) : 0;
            const saturateAmt = clamp(1.0 + qWarmth * 0.3, 0.9, 1.12);

            lCtx.save();
            lCtx.clearRect(0, 0, imgW, imgH);
            if ('filter' in lCtx) {
              lCtx.filter = `brightness(${qBright.toFixed(3)}) contrast(1.02) saturate(${saturateAmt.toFixed(3)})${
                sepiaAmt > 0.005 ? ` sepia(${sepiaAmt.toFixed(3)})` : ''
              }`;
            }
            lCtx.drawImage(texture.source, 0, 0, imgW, imgH);
            lCtx.restore();
            texture.litKey = litKey;
            texture.lastLitUpdateFrame = this.frameCounter;
          }
        }

        if (texture.litCanvas && texture.litKey !== '') {
          drawSource = texture.litCanvas;
        }
      }
    }

    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    if ('filter' in ctx) {
      ctx.filter = 'none';
    }

    const { vertices, uvs, triangles } = grid;
    for (let i = 0; i < triangles.length; i += 1) {
      const [i0, i1, i2] = triangles[i]!;
      const v0 = vertices[i0]!;
      const v1 = vertices[i1]!;
      const v2 = vertices[i2]!;
      const uv0 = uvs[i0]!;
      const uv1 = uvs[i1]!;
      const uv2 = uvs[i2]!;

      drawTexturedTriangle(
        ctx,
        drawSource,
        uv0.u * imgW,
        uv0.v * imgH,
        uv1.u * imgW,
        uv1.v * imgH,
        uv2.u * imgW,
        uv2.v * imgH,
        v0.x,
        v0.y,
        v1.x,
        v1.y,
        v2.x,
        v2.y,
      );
    }

    ctx.restore();
  }

  private drawForegroundOcclusionPass(
    ctx: CanvasRenderingContext2D,
    videoSnapshot: HTMLCanvasElement,
    pose: TorsoTransformMetrics,
  ): void {
    // Compact wrist -> palm capsules ONLY (never 46px elbow-to-wrist capsules carving chest!)
    const handRadius = clamp(pose.shoulderWidth * 0.068, 10, 24);
    const zThreshold = pose.chestPlaneZ - 0.035;

    if (pose.wristLeft.visibility >= 0.45 && pose.wristLeft.z < zThreshold) {
      const palmX = pose.wristLeft.x + pose.leftForearmVec.x * 0.32;
      const palmY = pose.wristLeft.y + pose.leftForearmVec.y * 0.32;
      ctx.save();
      drawCapsulePath(
        ctx,
        pose.wristLeft.x,
        pose.wristLeft.y,
        palmX,
        palmY,
        handRadius,
      );
      ctx.clip();
      ctx.drawImage(videoSnapshot, 0, 0);
      ctx.restore();
    }

    if (pose.wristRight.visibility >= 0.45 && pose.wristRight.z < zThreshold) {
      const palmX = pose.wristRight.x + pose.rightForearmVec.x * 0.32;
      const palmY = pose.wristRight.y + pose.rightForearmVec.y * 0.32;
      ctx.save();
      drawCapsulePath(
        ctx,
        pose.wristRight.x,
        pose.wristRight.y,
        palmX,
        palmY,
        handRadius,
      );
      ctx.clip();
      ctx.drawImage(videoSnapshot, 0, 0);
      ctx.restore();
    }

    // Crisp face, jawline & chin occlusion strictly above chin / high-standing collar line
    if (pose.nose.visibility >= 0.4) {
      const collarCeilingY = Math.min(
        pose.chin.y + pose.shoulderWidth * 0.04,
        pose.shoulderCenter.y - pose.shoulderWidth * 0.12,
      );
      const faceCenterX = lerp(pose.nose.x, pose.chin.x, 0.32);
      const faceCenterY = Math.min(
        collarCeilingY - 10,
        pose.shoulderCenter.y - pose.shoulderWidth * 0.24,
        lerp(pose.nose.y, pose.chin.y, 0.2),
      );
      const rx = pose.headRadius * 0.98;
      const ry = clamp(
        Math.min(pose.headRadius * 1.18, collarCeilingY - faceCenterY),
        10,
        pose.headRadius * 1.22,
      );
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(
        faceCenterX,
        faceCenterY,
        rx,
        ry,
        pose.shoulderRollRad,
        0,
        Math.PI * 2,
      );
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(videoSnapshot, 0, 0);
      ctx.restore();
    }
  }

  /**
   * Renders one complete 30–60 FPS frame:
   * mirrored webcam -> Z-ordered affine garment grids -> room light matching
   * -> `<300ms` Hot-Swap crossfade -> foreground arm/face occlusion.
   */
  public renderFrame(
    ctx: CanvasRenderingContext2D,
    videoEl: HTMLVideoElement,
    landmarks: ReadonlyArray<NormalizedPoseLandmark> | null | undefined,
    layers: ReadonlyArray<LiveGarmentRigLayerLike>,
    opts: RenderLiveFrameOptions = {},
  ): TorsoTransformMetrics | null {
    const canvasW = ctx.canvas.width;
    const canvasH = ctx.canvas.height;
    if (canvasW <= 0 || canvasH <= 0) return null;

    const mirrorX = opts.mirrorX ?? true;
    const nowMs =
      opts.timestampMs ??
      (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const crossfadeDurationMs = clamp(opts.crossfadeDurationMs ?? 240, 80, 290);
    const enableOcclusion = opts.enableOcclusion ?? true;
    const enableLightingMatch = opts.enableLightingMatch ?? true;

    this.frameCounter += 1;

    // Render base mirrored webcam frame into reusable scratch buffer (also feeds occlusion pass)
    const scratch = this.ensureScratchCanvas(canvasW, canvasH);
    const scratchCtx = scratch?.getContext('2d') ?? null;

    if (scratch && scratchCtx) {
      drawAspectCoverVideo(scratchCtx, videoEl, canvasW, canvasH, mirrorX);
      ctx.drawImage(scratch, 0, 0);
      if (enableLightingMatch && this.frameCounter % 30 === 1) {
        this.sampleRoomLighting(scratch);
      }
    } else {
      drawAspectCoverVideo(ctx, videoEl, canvasW, canvasH, mirrorX);
      if (enableLightingMatch && this.frameCounter % 30 === 1) {
        this.sampleRoomLighting(videoEl);
      }
    }

    if (opts.showOriginalOnly || !landmarks || landmarks.length < 13 || layers.length === 0) {
      return null;
    }

    // Remap MediaPipe landmarks from raw webcam aspect (e.g. 16:9 1280x720) into
    // the exact aspect-cover cropped canvas coordinates unless caller already remapped them.
    const remappedLandmarks =
      !opts.landmarksAlreadyAspectCovered &&
      videoEl.videoWidth > 0 &&
      videoEl.videoHeight > 0
        ? remapLandmarksForAspectCover(
            landmarks,
            videoEl.videoWidth,
            videoEl.videoHeight,
            canvasW,
            canvasH,
          )
        : landmarks;

    const pose = computeTorsoTransformFromLandmarks(
      remappedLandmarks,
      canvasW,
      canvasH,
      { mirrorX },
    );
    if (!pose.isValid) {
      return pose;
    }

    // Track horizontal sway velocity for realistic dynamic hem inertia
    if (this.lastShoulderCenterX !== null) {
      const rawVelX = pose.shoulderCenter.x - this.lastShoulderCenterX;
      this.smoothedSwayVelX = lerp(this.smoothedSwayVelX, rawVelX, 0.22);
    }
    this.lastShoulderCenterX = pose.shoulderCenter.x;

    // Sort layers strictly ascending by Z-order: lower(1) -> onePiece(2) -> upper(3) -> outerwear(4)
    const sortedLayers = [...layers].sort(
      (a, b) => (a.zOrder ?? SLOT_Z_ORDER[a.slot] ?? 3) - (b.zOrder ?? SLOT_Z_ORDER[b.slot] ?? 3),
    );

    const dynamics: GarmentMeshGridDynamics = {
      swayVelocityX: this.smoothedSwayVelX,
      timeSec: nowMs * 0.001,
    };

    for (let i = 0; i < sortedLayers.length; i += 1) {
      const layer = sortedLayers[i]!;
      const url = layer.garmentRgbaDataUrl?.trim();
      if (!url) continue;

      const texture = this.preloadLayerTexture(url);
      if (!texture) continue;

      // Track <300ms crossfade on Hot-Swap per garment slot
      let fadeState = this.slotCrossfade.get(layer.slot);
      if (!fadeState) {
        fadeState = {
          currentUrl: url,
          prevUrl: null,
          startedAtMs: nowMs - crossfadeDurationMs,
        };
        this.slotCrossfade.set(layer.slot, fadeState);
      } else if (fadeState.currentUrl !== url) {
        fadeState.prevUrl = fadeState.currentUrl;
        fadeState.currentUrl = url;
        fadeState.startedAtMs = nowMs;
      }

      // Cap Canvas 2D fallback mesh density to 6x8 (~66% fewer ctx.clip triangles vs 16x20 Three.js 3D)
      const cols = Math.min(layer.meshGrid?.cols ?? 10, 6);
      const rows = Math.min(layer.meshGrid?.rows ?? 14, 8);
      const grid = buildSubdividedGarmentGrid(layer, pose, cols, rows, dynamics, {
        fitMode: opts.fitMode,
        alphaProfile: texture.alphaProfile,
      });

      const elapsed = nowMs - fadeState.startedAtMs;
      const t = clamp(elapsed / crossfadeDurationMs, 0, 1);

      if (fadeState.prevUrl && t < 1) {
        const prevTex = this.preloadLayerTexture(fadeState.prevUrl);
        if (prevTex?.loaded) {
          this.drawWarpedLayer(
            ctx,
            layer,
            prevTex,
            grid,
            texture.loaded ? 1 - t : 1,
            enableLightingMatch,
          );
        }
        if (texture.loaded) {
          this.drawWarpedLayer(ctx, layer, texture, grid, t, enableLightingMatch);
        }
      } else {
        if (fadeState.prevUrl && t >= 1) {
          fadeState.prevUrl = null;
        }
        if (texture.loaded) {
          this.drawWarpedLayer(ctx, layer, texture, grid, 1, enableLightingMatch);
        }
      }
    }

    if (enableOcclusion && scratch) {
      this.drawForegroundOcclusionPass(ctx, scratch, pose);
    }

    return pose;
  }

  public resetMotionState(): void {
    this.lastShoulderCenterX = null;
    this.smoothedSwayVelX = 0;
  }

  public dispose(): void {
    this.textureCache.forEach((entry) => disposeTextureEntry(entry));
    this.textureCache.clear();
    this.slotCrossfade.clear();
    this.lastShoulderCenterX = null;
    this.smoothedSwayVelX = 0;
    if (this.videoScratchCanvas) {
      this.videoScratchCanvas.width = 0;
      this.videoScratchCanvas.height = 0;
      this.videoScratchCanvas = null;
    }
    if (this.probeCanvas) {
      this.probeCanvas.width = 0;
      this.probeCanvas.height = 0;
      this.probeCanvas = null;
    }
  }
}

const sharedDefaultRenderer = new LiveGarmentMeshRenderer();

/**
 * Functional helper delegating to a reusable `LiveGarmentMeshRenderer` instance.
 */
export function renderFrame(
  ctx: CanvasRenderingContext2D,
  videoEl: HTMLVideoElement,
  landmarks: ReadonlyArray<NormalizedPoseLandmark> | null | undefined,
  layers: ReadonlyArray<LiveGarmentRigLayerLike>,
  opts: RenderLiveFrameOptions = {},
): TorsoTransformMetrics | null {
  return sharedDefaultRenderer.renderFrame(ctx, videoEl, landmarks, layers, opts);
}
