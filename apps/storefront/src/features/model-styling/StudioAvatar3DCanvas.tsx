'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { OutfitSlot } from '@atelier/contracts';
import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { getGltfLoader } from '@/lib/gltf-loader';
import {
  CANONICAL_MALE_AVATAR_GLB_URL,
  resolveActive3DStageLayers,
  type CameraFraming,
  type LightingMoodPreset,
  type ModelStageSide,
  type Resolved3DStageGarmentLayer,
  type UnifiedSlotsMap,
} from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

declare global {
  interface Window {
    __TRYVIBE_SET_3D_YAW_DEG?: (deg: number) => void;
  }
}

export interface StudioAvatar3DCanvasProps {
  slotsMap: UnifiedSlotsMap;
  cameraFraming: CameraFraming;
  lightingMood: LightingMoodPreset;
  viewSide: ModelStageSide;
  avatarGlbUrl?: string;
  onSwitchToPhotoMode?: () => void;
  className?: string;
}

interface AvatarMoodLightSpec {
  skyHex: number;
  groundHex: number;
  hemiIntensity: number;
  keyHex: number;
  keyIntensity: number;
  fillHex: number;
  fillIntensity: number;
  rimHex: number;
  rimIntensity: number;
  footHex: number;
  footIntensity: number;
  podiumHex: number;
  rimMetalHex: number;
}

const AVATAR_LIGHT_PRESETS: Record<LightingMoodPreset, AvatarMoodLightSpec> = {
  DAYLIGHT: {
    skyHex: 0xffffff,
    groundHex: 0x6a707a,
    hemiIntensity: 0.68,
    keyHex: 0xffffff,
    keyIntensity: 1.14,
    fillHex: 0xf4f7fc,
    fillIntensity: 0.52,
    rimHex: 0xf0f5ff,
    rimIntensity: 0.64,
    footHex: 0xf8fafc,
    footIntensity: 0.28,
    podiumHex: 0x42464f,
    rimMetalHex: 0xf5f8fc,
  },
  COOL_STUDIO: {
    skyHex: 0xf4f8ff,
    groundHex: 0x5c6678,
    hemiIntensity: 0.68,
    keyHex: 0xf5f9ff,
    keyIntensity: 1.12,
    fillHex: 0xe6f0ff,
    fillIntensity: 0.52,
    rimHex: 0xc8dfff,
    rimIntensity: 0.68,
    footHex: 0xebf3ff,
    footIntensity: 0.26,
    podiumHex: 0x333c4a,
    rimMetalHex: 0xd6e7ff,
  },
  WARM_ATELIER: {
    skyHex: 0xfffdf9,
    groundHex: 0x6b6762,
    hemiIntensity: 0.68,
    keyHex: 0xfffcf6,
    keyIntensity: 1.12,
    fillHex: 0xf6f8fb,
    fillIntensity: 0.52,
    rimHex: 0xfaf3e6,
    rimIntensity: 0.62,
    footHex: 0xfdf9f2,
    footIntensity: 0.26,
    podiumHex: 0x3c3732,
    rimMetalHex: 0xf0dab4,
  },
  EVENING_GLOW: {
    skyHex: 0xfdf7f0,
    groundHex: 0x59515b,
    hemiIntensity: 0.62,
    keyHex: 0xfff3e4,
    keyIntensity: 1.06,
    fillHex: 0xeee7f0,
    fillIntensity: 0.48,
    rimHex: 0xe3c6d2,
    rimIntensity: 0.68,
    footHex: 0xffebd6,
    footIntensity: 0.24,
    podiumHex: 0x322b37,
    rimMetalHex: 0xe2be98,
  },
};

const STAGE_CAMERA_FOV_DEG = 32;
const STAGE_HALF_FOV_TAN = Math.tan(
  THREE.MathUtils.degToRad(STAGE_CAMERA_FOV_DEG / 2),
);

function computeViewportSafeFraming(heightPx: number): {
  yOffsetPx: number;
  fullDist: number;
  midDist: number;
} {
  const h = Math.max(240, heightPx);
  const topHudPx = Math.min(112, Math.round(h * 0.165));
  const bottomDockPx = Math.min(160, Math.round(h * 0.235));
  const safeH = Math.max(180, h - topHudPx - bottomDockPx);
  const safeFraction = safeH / h;
  const safeCenterPx = topHudPx + safeH / 2;
  const yOffsetPx = Math.round(h / 2 - safeCenterPx);
  const fullDist = 2.06 / 2 / (safeFraction * STAGE_HALF_FOV_TAN) + 0.3;
  const midDist = 1.24 / 2 / (safeFraction * STAGE_HALF_FOV_TAN) + 0.25;
  return { yOffsetPx, fullDist, midDist };
}

const QUICK_ANGLE_PRESETS = [
  { deg: 0, labelVi: '0° Chính diện' },
  { deg: 45, labelVi: '45° Nghiêng' },
  { deg: 180, labelVi: '180° Sau lưng' },
] as const;

const SLOT_POLYGON_OFFSET: Partial<Record<OutfitSlot, number>> = {
  [OutfitSlot.SOCKS]: -1,
  [OutfitSlot.TOP]: -2,
  [OutfitSlot.ONE_PIECE]: -2,
  [OutfitSlot.FOOTWEAR]: -2,
  [OutfitSlot.HEADWEAR]: -2,
  [OutfitSlot.BOTTOM]: -3,
  [OutfitSlot.ACCESSORY]: -4,
  [OutfitSlot.OUTERWEAR]: -5,
};

// shortcut: 96-entry in-memory GLB template cache (<80MB), upgrade to IndexedDB cache if catalog exceeds 300 active 3D items per session
const MAX_GLB_CACHE_ENTRIES = 96;
const glbTemplateCache = new Map<string, THREE.Group>();
const glbInflightLoads = new Map<string, Promise<THREE.Group>>();

interface TextureColorStats {
  srgbLum: number;
  linearR: number;
  linearG: number;
  linearB: number;
}

let sharedSwatchProbeCtx: CanvasRenderingContext2D | null = null;

function srgbByteToLinear(byteVal: number): number {
  const s = byteVal / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function measureTextureColorStats(
  texture: THREE.Texture | null | undefined,
): TextureColorStats | null {
  if (!texture?.image || typeof document === 'undefined') return null;
  try {
    if (!sharedSwatchProbeCtx) {
      const c = document.createElement('canvas');
      c.width = 8;
      c.height = 8;
      sharedSwatchProbeCtx = c.getContext('2d', { willReadFrequently: true });
    }
    const ctx = sharedSwatchProbeCtx;
    if (!ctx) return null;
    ctx.clearRect(0, 0, 8, 8);
    ctx.drawImage(texture.image as CanvasImageSource, 0, 0, 8, 8);
    const data = ctx.getImageData(0, 0, 8, 8).data;
    let sumSr = 0;
    let sumSg = 0;
    let sumSb = 0;
    let sumLr = 0;
    let sumLg = 0;
    let sumLb = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i + 3] ?? 255) < 32) continue;
      const r = data[i] ?? 128;
      const g = data[i + 1] ?? 128;
      const b = data[i + 2] ?? 128;
      sumSr += r / 255;
      sumSg += g / 255;
      sumSb += b / 255;
      sumLr += srgbByteToLinear(r);
      sumLg += srgbByteToLinear(g);
      sumLb += srgbByteToLinear(b);
      count += 1;
    }
    if (count === 0) return null;
    const sr = sumSr / count;
    const sg = sumSg / count;
    const sb = sumSb / count;
    return {
      srgbLum: 0.2126 * sr + 0.7152 * sg + 0.0722 * sb,
      linearR: sumLr / count,
      linearG: sumLg / count,
      linearB: sumLb / count,
    };
  } catch {
    return null;
  }
}

function parseHexSrgbLuminance(hex: string): number | null {
  const clean = hex.trim().replace(/^#/, '');
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean;
  if (full.length !== 6) return null;
  const num = Number.parseInt(full, 16);
  if (!Number.isFinite(num)) return null;
  const r = ((num >> 16) & 255) / 255;
  const g = ((num >> 8) & 255) / 255;
  const b = (num & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function prepareLoadedTemplate(root: THREE.Group, isGarment: boolean): THREE.Group {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.frustumCulled = false;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const rawMat of mats) {
      if (!rawMat) continue;
      const stdMat = rawMat as THREE.MeshStandardMaterial;
      if (stdMat.map) {
        stdMat.map.colorSpace = THREE.SRGBColorSpace;
        if (isGarment && !stdMat.userData?.texStats) {
          stdMat.userData = {
            ...stdMat.userData,
            texStats: measureTextureColorStats(stdMat.map),
          };
        }
      }
      if (isGarment) {
        stdMat.side = THREE.DoubleSide;
      }
      stdMat.needsUpdate = true;
    }
  });
  return root;
}

export function clearStudioGlbTemplateCache(): void {
  glbTemplateCache.clear();
  glbInflightLoads.clear();
}

function loadCachedGlbGroup(url: string, isGarment: boolean): Promise<THREE.Group> {
  const cached = glbTemplateCache.get(url);
  if (cached) {
    return Promise.resolve(cached);
  }
  const inflight = glbInflightLoads.get(url);
  if (inflight) {
    return inflight;
  }

  const promise = new Promise<THREE.Group>((resolve, reject) => {
    getGltfLoader().load(
      url,
      (gltf) => {
        const prepared = prepareLoadedTemplate(gltf.scene, isGarment);
        if (glbTemplateCache.size >= MAX_GLB_CACHE_ENTRIES) {
          const oldestKey = glbTemplateCache.keys().next().value;
          if (oldestKey) {
            glbTemplateCache.delete(oldestKey);
          }
        }
        glbTemplateCache.set(url, prepared);
        glbInflightLoads.delete(url);
        resolve(prepared);
      },
      undefined,
      (err) => {
        glbInflightLoads.delete(url);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });

  glbInflightLoads.set(url, promise);
  return promise;
}

function isHardwareOrSoleMaterial(mat: THREE.MeshStandardMaterial): boolean {
  const name = (mat.name || '').toLowerCase();
  if (
    name.startsWith('sole_') ||
    name.startsWith('buckle_') ||
    name.startsWith('metal_') ||
    name.startsWith('hardware_') ||
    name.startsWith('zipper_')
  ) {
    return true;
  }
  return typeof mat.metalness === 'number' && mat.metalness >= 0.35;
}

function applySlotPolygonOffsetAndVariantColor(
  group: THREE.Group,
  layer: Resolved3DStageGarmentLayer,
): THREE.Group {
  const factor = SLOT_POLYGON_OFFSET[layer.slot] ?? -2;
  const targetHex = layer.colorHex;
  const targetSrgbLum = targetHex ? parseHexSrgbLuminance(targetHex) : null;
  const targetLinear =
    targetHex && targetSrgbLum !== null ? new THREE.Color(targetHex) : null;

  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const cloneMat = (mat: THREE.Material): THREE.Material => {
      const cloned = mat.clone() as THREE.MeshStandardMaterial;
      cloned.polygonOffset = true;
      cloned.polygonOffsetFactor = factor;
      cloned.polygonOffsetUnits = factor;

      if (
        targetLinear &&
        targetSrgbLum !== null &&
        cloned.color &&
        !isHardwareOrSoleMaterial(cloned)
      ) {
        const isTrim = (cloned.name || '').toLowerCase().startsWith('trim_');
        const stats = (mat.userData?.texStats ?? null) as TextureColorStats | null;
        const shouldRecolor =
          layer.isColorVariantOverride ||
          (stats !== null && Math.abs(targetSrgbLum - stats.srgbLum) > 0.165);

        if (shouldRecolor) {
          const trimScale = isTrim ? 0.86 : 1;
          const tr = targetLinear.r * trimScale;
          const tg = targetLinear.g * trimScale;
          const tb = targetLinear.b * trimScale;

          if (cloned.map && stats) {
            if (stats.srgbLum < 0.14 && targetSrgbLum > 0.45) {
              cloned.map = null;
              cloned.color.setRGB(tr, tg, tb);
            } else {
              const clampMul = (v: number) => Math.max(0.08, Math.min(4.8, v));
              cloned.color.setRGB(
                clampMul(tr / Math.max(0.035, stats.linearR)),
                clampMul(tg / Math.max(0.035, stats.linearG)),
                clampMul(tb / Math.max(0.035, stats.linearB)),
              );
            }
          } else if (!cloned.map) {
            cloned.color.setRGB(tr, tg, tb);
          }
          cloned.needsUpdate = true;
        }
      }

      return cloned;
    };
    mesh.material = Array.isArray(mesh.material)
      ? mesh.material.map(cloneMat)
      : cloneMat(mesh.material);
  });
  return group;
}

function disposeClonedSlotMaterials(group: THREE.Group): void {
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      mat?.dispose();
    }
  });
}

function normalizeDeg360(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const mod = ((Math.round(deg) % 360) + 360) % 360;
  return mod === 360 ? 0 : mod;
}

export function StudioAvatar3DCanvas({
  slotsMap,
  cameraFraming,
  lightingMood,
  viewSide,
  avatarGlbUrl = CANONICAL_MALE_AVATAR_GLB_URL,
  onSwitchToPhotoMode,
  className = '',
}: StudioAvatar3DCanvasProps) {
  const stagePlan = useMemo(
    () => resolveActive3DStageLayers(slotsMap, avatarGlbUrl),
    [avatarGlbUrl, slotsMap],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [webglFailed, setWebglFailed] = useState(false);
  const [avatarStatus, setAvatarStatus] = useState<'LOADING' | 'LOADED' | 'ERROR'>(
    'LOADING',
  );
  const [loadedGarmentCount, setLoadedGarmentCount] = useState(0);
  const [settledGarments, setSettledGarments] = useState(false);
  const [failedTitles, setFailedTitles] = useState<string[]>([]);
  const [displayYawDeg, setDisplayYawDeg] = useState<number>(
    viewSide === 'BACK' ? 180 : 0,
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  const rigRef = useRef<{
    turntable: THREE.Group | null;
    avatarMount: THREE.Group | null;
    garmentsMount: THREE.Group | null;
    activeGarmentClones: THREE.Group[];
    targetYawRad: number;
    currentYawRad: number;
    targetPitchRad: number;
    currentPitchRad: number;
    zoomOffset: number;
    baseFullDist: number;
    baseMidDist: number;
    framing: CameraFraming;
    mood: LightingMoodPreset;
    wake?: () => void;
    snapYawDeg?: (deg: number) => void;
  }>({
    turntable: null,
    avatarMount: null,
    garmentsMount: null,
    activeGarmentClones: [],
    targetYawRad: viewSide === 'BACK' ? Math.PI : 0,
    currentYawRad: viewSide === 'BACK' ? Math.PI : 0,
    targetPitchRad: 0,
    currentPitchRad: 0,
    zoomOffset: 0,
    baseFullDist: 5.86,
    baseMidDist: 3.6,
    framing: cameraFraming,
    mood: lightingMood,
  });

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    lastX: number;
    lastY: number;
  }>({ active: false, pointerId: -1, lastX: 0, lastY: 0 });

  rigRef.current.framing = cameraFraming;
  rigRef.current.mood = lightingMood;

  // Sync external Trước / Sau flip button to 0° / 180° rotation
  useEffect(() => {
    const nextDeg = viewSide === 'BACK' ? 180 : 0;
    rigRef.current.targetYawRad = THREE.MathUtils.degToRad(nextDeg);
    setDisplayYawDeg(nextDeg);
    rigRef.current.wake?.();
  }, [viewSide]);

  useEffect(() => {
    rigRef.current.wake?.();
  }, [cameraFraming, lightingMood]);

  // Boot Three.js WebGL stage, luxury circular podium, 3-point PBR studio rig & window.__TRYVIBE_SET_3D_YAW_DEG
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas || typeof window === 'undefined') return undefined;

    const rig = rigRef.current;
    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true,
      });
    } catch {
      setWebglFailed(true);
      return undefined;
    }

    setWebglFailed(false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 0.95;

    const scene = new THREE.Scene();
    // Tight near/far (0.45m..18m) preserves 24-bit depth resolution -> zero Z-fighting across +1.8..+14mm garment shells
    const camera = new THREE.PerspectiveCamera(
      STAGE_CAMERA_FOV_DEG,
      1,
      0.45,
      18,
    );

    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];
    const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => (
      geometries.push(g),
      g
    );
    const trackMat = <T extends THREE.Material>(m: T): T => (
      materials.push(m),
      m
    );

    const initLight = AVATAR_LIGHT_PRESETS[rig.mood];

    const turntable = new THREE.Group();
    turntable.rotation.y = rig.currentYawRad;
    scene.add(turntable);

    // Circular luxury 3D studio podium positioned directly below feet y = 0.000
    const podiumMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: initLight.podiumHex,
        roughness: 0.38,
        metalness: 0.24,
      }),
    );
    const rimMetalMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: initLight.rimMetalHex,
        roughness: 0.22,
        metalness: 0.88,
      }),
    );
    const contactShadowMat = trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x050506,
        transparent: true,
        opacity: 0.38,
        depthWrite: false,
      }),
    );

    const upperPlinth = new THREE.Mesh(
      trackGeo(new THREE.CylinderGeometry(0.56, 0.59, 0.048, 64)),
      podiumMat,
    );
    upperPlinth.position.set(0, -0.025, 0);
    const lowerPlinth = new THREE.Mesh(
      trackGeo(new THREE.CylinderGeometry(0.69, 0.73, 0.052, 64)),
      podiumMat,
    );
    lowerPlinth.position.set(0, -0.075, 0);
    const upperRim = new THREE.Mesh(
      trackGeo(new THREE.TorusGeometry(0.562, 0.008, 14, 64)),
      rimMetalMat,
    );
    upperRim.rotation.x = Math.PI / 2;
    upperRim.position.set(0, -0.002, 0);
    const lowerRim = new THREE.Mesh(
      trackGeo(new THREE.TorusGeometry(0.692, 0.006, 12, 64)),
      rimMetalMat,
    );
    lowerRim.rotation.x = Math.PI / 2;
    lowerRim.position.set(0, -0.05, 0);
    const footShadowDisc = new THREE.Mesh(
      trackGeo(new THREE.CircleGeometry(0.28, 40)),
      contactShadowMat,
    );
    footShadowDisc.rotation.x = -Math.PI / 2;
    footShadowDisc.position.set(0, 0.0004, 0.02);
    turntable.add(upperPlinth, lowerPlinth, upperRim, lowerRim, footShadowDisc);

    const avatarMount = new THREE.Group();
    const garmentsMount = new THREE.Group();
    turntable.add(avatarMount, garmentsMount);

    rig.turntable = turntable;
    rig.avatarMount = avatarMount;
    rig.garmentsMount = garmentsMount;

    // 3-Point + Hemisphere + Footlight Studio Rig (stays in camera hall space so 0°, 45°, and 180° back views are all crisply lit)
    const hemiLight = new THREE.HemisphereLight(
      initLight.skyHex,
      initLight.groundHex,
      initLight.hemiIntensity,
    );
    hemiLight.position.set(0, 3.2, 0);
    const keyLight = new THREE.DirectionalLight(
      initLight.keyHex,
      initLight.keyIntensity,
    );
    keyLight.position.set(1.75, 2.85, 3.25);
    const fillLight = new THREE.DirectionalLight(
      initLight.fillHex,
      initLight.fillIntensity,
    );
    fillLight.position.set(-2.15, 1.95, 2.45);
    const rimLight = new THREE.DirectionalLight(
      initLight.rimHex,
      initLight.rimIntensity,
    );
    rimLight.position.set(0, 2.45, -3.1);
    const footLight = new THREE.PointLight(
      initLight.footHex,
      initLight.footIntensity,
      5.5,
      1.5,
    );
    footLight.position.set(0, 0.35, 1.65);
    scene.add(hemiLight, keyLight, fillLight, rimLight, footLight);

    const initFraming = computeViewportSafeFraming(container.clientHeight || 768);
    rig.baseFullDist = initFraming.fullDist;
    rig.baseMidDist = initFraming.midDist;

    let curDist =
      (rig.framing === 'MID' ? rig.baseMidDist : rig.baseFullDist) +
      rig.zoomOffset;
    let curLookY = rig.framing === 'MID' ? 1.26 : 0.85;
    let curCamY = rig.framing === 'MID' ? 1.32 : 1.0;
    let appliedMood: LightingMoodPreset = rig.mood;

    const syncViewportSize = () => {
      if (!renderer) return;
      const w = Math.max(1, container.clientWidth);
      const h = Math.max(1, container.clientHeight);
      const nextFraming = computeViewportSafeFraming(h);
      rig.baseFullDist = nextFraming.fullDist;
      rig.baseMidDist = nextFraming.midDist;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.setViewOffset(w, h, 0, nextFraming.yOffsetPx, w, h);
      camera.updateProjectionMatrix();
    };
    syncViewportSize();

    const applyLightingIfChanged = () => {
      if (appliedMood === rig.mood) return;
      appliedMood = rig.mood;
      const spec = AVATAR_LIGHT_PRESETS[appliedMood];
      hemiLight.color.setHex(spec.skyHex);
      hemiLight.groundColor.setHex(spec.groundHex);
      hemiLight.intensity = spec.hemiIntensity;
      keyLight.color.setHex(spec.keyHex);
      keyLight.intensity = spec.keyIntensity;
      fillLight.color.setHex(spec.fillHex);
      fillLight.intensity = spec.fillIntensity;
      rimLight.color.setHex(spec.rimHex);
      rimLight.intensity = spec.rimIntensity;
      footLight.color.setHex(spec.footHex);
      footLight.intensity = spec.footIntensity;
      podiumMat.color.setHex(spec.podiumHex);
      rimMetalMat.color.setHex(spec.rimMetalHex);
    };

    const renderImmediate = () => {
      if (!renderer) return;
      applyLightingIfChanged();
      turntable.rotation.y = rig.currentYawRad;
      const camZ = Math.cos(rig.currentPitchRad) * curDist;
      const pitchOffset = Math.sin(rig.currentPitchRad) * curDist * 0.45;
      camera.position.set(0, curCamY + pitchOffset, camZ);
      camera.lookAt(0, curLookY, 0);
      renderer.render(scene, camera);
    };

    let rafId = 0;
    let running = false;

    const tick = () => {
      if (!renderer) {
        running = false;
        return;
      }
      const targetDist = Math.max(
        2.1,
        Math.min(
          8.4,
          (rig.framing === 'MID' ? rig.baseMidDist : rig.baseFullDist) +
            rig.zoomOffset,
        ),
      );
      const targetLookY = rig.framing === 'MID' ? 1.26 : 0.85;
      const targetCamY = rig.framing === 'MID' ? 1.32 : 1.0;

      rig.currentYawRad += (rig.targetYawRad - rig.currentYawRad) * 0.16;
      rig.currentPitchRad += (rig.targetPitchRad - rig.currentPitchRad) * 0.16;
      curDist += (targetDist - curDist) * 0.14;
      curLookY += (targetLookY - curLookY) * 0.14;
      curCamY += (targetCamY - curCamY) * 0.14;

      renderImmediate();

      const settled =
        Math.abs(rig.targetYawRad - rig.currentYawRad) < 0.0006 &&
        Math.abs(rig.targetPitchRad - rig.currentPitchRad) < 0.0006 &&
        Math.abs(targetDist - curDist) < 0.001 &&
        Math.abs(targetLookY - curLookY) < 0.001 &&
        appliedMood === rig.mood;

      if (settled) {
        rig.currentYawRad = rig.targetYawRad;
        rig.currentPitchRad = rig.targetPitchRad;
        curDist = targetDist;
        curLookY = targetLookY;
        curCamY = targetCamY;
        renderImmediate();
        running = false;
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const wake = () => {
      if (!running && document.visibilityState !== 'hidden') {
        running = true;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const snapYawDeg = (deg: number) => {
      const safeDeg = Number.isFinite(deg) ? deg : 0;
      const rad = THREE.MathUtils.degToRad(safeDeg);
      rig.targetYawRad = rad;
      rig.currentYawRad = rad;
      rig.targetPitchRad = 0;
      rig.currentPitchRad = 0;
      curDist = Math.max(
        2.1,
        Math.min(
          8.4,
          (rig.framing === 'MID' ? rig.baseMidDist : rig.baseFullDist) +
            rig.zoomOffset,
        ),
      );
      curLookY = rig.framing === 'MID' ? 1.26 : 0.85;
      curCamY = rig.framing === 'MID' ? 1.32 : 1.0;
      const norm = normalizeDeg360(safeDeg);
      container.setAttribute('data-yaw-deg', String(norm));
      setDisplayYawDeg(norm);
      renderImmediate();
    };

    rig.wake = wake;
    rig.snapYawDeg = snapYawDeg;
    window.__TRYVIBE_SET_3D_YAW_DEG = snapYawDeg;

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncViewportSize();
            renderImmediate();
          })
        : null;
    resizeObserver?.observe(container);

    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && running) {
        window.cancelAnimationFrame(rafId);
        running = false;
      } else {
        wake();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    renderImmediate();

    return () => {
      delete rig.wake;
      delete rig.snapYawDeg;
      if (window.__TRYVIBE_SET_3D_YAW_DEG === snapYawDeg) {
        delete window.__TRYVIBE_SET_3D_YAW_DEG;
      }
      window.cancelAnimationFrame(rafId);
      running = false;
      resizeObserver?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      for (const clone of rig.activeGarmentClones) {
        disposeClonedSlotMaterials(clone);
      }
      rig.activeGarmentClones = [];
      rig.turntable = null;
      rig.avatarMount = null;
      rig.garmentsMount = null;
      geometries.forEach((g) => g.dispose());
      materials.forEach((m) => m.dispose());
      renderer?.dispose();
    };
  }, []);

  // Load canonical 178cm/70kg Male Avatar GLB into avatarMount
  useEffect(() => {
    let cancelled = false;
    setAvatarStatus('LOADING');

    loadCachedGlbGroup(stagePlan.avatarGlbUrl, false)
      .then((template) => {
        if (cancelled) return;
        const avatarMount = rigRef.current.avatarMount;
        if (avatarMount) {
          avatarMount.clear();
          avatarMount.add(cloneSkinned(template));
        }
        setAvatarStatus('LOADED');
        rigRef.current.wake?.();
      })
      .catch(() => {
        if (cancelled) return;
        setAvatarStatus('ERROR');
      });

    return () => {
      cancelled = true;
    };
  }, [stagePlan.avatarGlbUrl, reloadNonce]);

  // Mount/swap all active wearable garment GLB layers & sync selected SKU color (< 50ms instant swap from Map<string, THREE.Group>)
  const layersSignature = useMemo(
    () =>
      stagePlan.visibleLayers
        .map(
          (l) =>
            `${l.slot}:${l.productId}:${l.model3dUrl}:${l.colorName ?? ''}:${l.colorHex ?? ''}:${l.isColorVariantOverride ? '1' : '0'}`,
        )
        .join('|'),
    [stagePlan.visibleLayers],
  );

  useEffect(() => {
    let cancelled = false;
    setSettledGarments(false);

    const layers = stagePlan.visibleLayers;
    if (layers.length === 0) {
      const mount = rigRef.current.garmentsMount;
      if (mount) {
        mount.clear();
      }
      for (const oldClone of rigRef.current.activeGarmentClones) {
        disposeClonedSlotMaterials(oldClone);
      }
      rigRef.current.activeGarmentClones = [];
      setLoadedGarmentCount(0);
      setFailedTitles([]);
      setSettledGarments(true);
      rigRef.current.wake?.();
      return undefined;
    }

    Promise.allSettled(
      layers.map(async (layer) => {
        const template = await loadCachedGlbGroup(layer.model3dUrl, true);
        return { layer, template };
      }),
    ).then((results) => {
      if (cancelled) return;
      const mount = rigRef.current.garmentsMount;
      if (mount) {
        mount.clear();
      }
      for (const oldClone of rigRef.current.activeGarmentClones) {
        disposeClonedSlotMaterials(oldClone);
      }

      const nextClones: THREE.Group[] = [];
      const failed: string[] = [];
      for (let idx = 0; idx < results.length; idx += 1) {
        const res = results[idx]!;
        const targetLayer = layers[idx]!;
        if (res.status === 'fulfilled') {
          const cloned = applySlotPolygonOffsetAndVariantColor(
            cloneSkinned(res.value.template) as THREE.Group,
            targetLayer,
          );
          cloned.name = `slot-${targetLayer.slot}-${targetLayer.slug}`;
          mount?.add(cloned);
          nextClones.push(cloned);
        } else {
          failed.push(targetLayer.title);
        }
      }

      rigRef.current.activeGarmentClones = nextClones;
      setLoadedGarmentCount(nextClones.length);
      setFailedTitles(failed);
      setSettledGarments(true);
      rigRef.current.wake?.();
    });

    return () => {
      cancelled = true;
    };
  }, [layersSignature, reloadNonce, stagePlan.visibleLayers]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      dragRef.current = {
        active: true,
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastY: event.clientY,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    [],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag.active || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.lastX;
      const dy = event.clientY - drag.lastY;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;

      rigRef.current.targetYawRad += dx * 0.0095;
      rigRef.current.targetPitchRad = Math.max(
        -0.2,
        Math.min(0.22, rigRef.current.targetPitchRad + dy * 0.004),
      );
      setDisplayYawDeg(
        normalizeDeg360(THREE.MathUtils.radToDeg(rigRef.current.targetYawRad)),
      );
      rigRef.current.wake?.();
    },
    [],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragRef.current.pointerId === event.pointerId) {
        dragRef.current.active = false;
        dragRef.current.pointerId = -1;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    },
    [],
  );

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    rigRef.current.zoomOffset = Math.max(
      -0.95,
      Math.min(1.05, rigRef.current.zoomOffset + event.deltaY * 0.0014),
    );
    rigRef.current.wake?.();
  }, []);

  const handleSelectAngle = useCallback((deg: number) => {
    if (rigRef.current.snapYawDeg) {
      rigRef.current.snapYawDeg(deg);
      return;
    }
    rigRef.current.targetYawRad = THREE.MathUtils.degToRad(deg);
    rigRef.current.targetPitchRad = 0;
    setDisplayYawDeg(normalizeDeg360(deg));
    rigRef.current.wake?.();
  }, []);

  const totalLoadedGlbCount =
    (avatarStatus === 'LOADED' ? 1 : 0) + loadedGarmentCount;
  const is3DReady =
    !webglFailed && avatarStatus === 'LOADED' && settledGarments;

  const missingOrPendingNames = useMemo(() => {
    const names = [
      ...stagePlan.pendingGlbCards.map((c) => c.title),
      ...failedTitles,
    ];
    return Array.from(new Set(names));
  }, [failedTitles, stagePlan.pendingGlbCards]);

  return (
    <div
      ref={containerRef}
      data-testid="studio-avatar-3d-stage"
      data-3d-ready={is3DReady ? 'true' : 'false'}
      data-avatar-loaded={avatarStatus === 'LOADED' ? 'true' : 'false'}
      data-loaded-glb-count={String(totalLoadedGlbCount)}
      data-expected-glb-count={String(1 + stagePlan.visibleLayers.length)}
      data-yaw-deg={String(displayYawDeg)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onWheel={handleWheel}
      onDoubleClick={() => handleSelectAngle(0)}
      className={`relative h-full w-full cursor-grab touch-none select-none active:cursor-grabbing ${className}`.trim()}
    >
      <canvas
        ref={canvasRef}
        data-testid="studio-avatar-3d-canvas"
        className="block h-full w-full"
      />

      {/* Quick 360° Angle Presets Pill Bar (0° · 45° · 180°) */}
      <div
        data-testid="avatar-3d-angle-controls"
        onPointerDown={(e) => e.stopPropagation()}
        className="pointer-events-auto absolute top-13 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[#FFFFFF]/24 bg-[#111214]/84 px-2 py-1 text-[10.5px] text-[#E5E5E5] shadow-[0_10px_24px_-10px_rgba(0,0,0,0.85)] backdrop-blur-md"
      >
        {QUICK_ANGLE_PRESETS.map((preset) => {
          const active = Math.abs(displayYawDeg - preset.deg) <= 6;
          return (
            <button
              key={preset.deg}
              type="button"
              data-testid={`avatar-3d-angle-btn-${preset.deg}`}
              aria-pressed={active}
              onClick={() => handleSelectAngle(preset.deg)}
              className={`cursor-pointer rounded-full px-2 py-0.5 font-medium whitespace-nowrap transition-colors ${
                active
                  ? 'bg-[#FFFFFF] font-semibold text-[#111111]'
                  : 'text-[#E5E5E5]/82 hover:bg-[#27272A] hover:text-[#FFFFFF]'
              }`}
            >
              {preset.labelVi}
            </button>
          );
        })}
        <span className="hidden pl-1 pr-0.5 text-[9.5px] text-[#A1A1AA] sm:inline">
          · Kéo để xoay 360°
        </span>
      </div>

      {/* Loading Indicator while Avatar or Garment GLBs stream in (docked neatly under angle controls, never colliding with bottom dock) */}
      {!webglFailed && (avatarStatus === 'LOADING' || !settledGarments) ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="avatar-3d-loading-pill"
          className="pointer-events-none absolute inset-x-0 top-[84px] z-20 flex justify-center px-4"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-[#FFFFFF]/40 bg-[#111214]/90 px-3 py-1 text-[10.5px] font-medium text-[#FFFFFF] backdrop-blur-md">
            <span className={styles.silkSpinner} aria-hidden="true" />
            <span>
              Đang đồng bộ mô hình 3D ({totalLoadedGlbCount}/
              {1 + stagePlan.visibleLayers.length} lớp)...
            </span>
          </div>
        </div>
      ) : null}

      {/* Transparent Physical Occlusion Notice (docked at top-[84px] above cap crown so bottom dock & shoes stay 100% unobstructed) */}
      {is3DReady && stagePlan.occludedLayers.length > 0 ? (
        <div
          data-testid="avatar-3d-occlusion-note"
          className="pointer-events-none absolute inset-x-0 top-[84px] z-20 flex justify-center px-4"
        >
          <div className="inline-flex max-w-[460px] items-center gap-1.5 truncate rounded-full border border-[#FFFFFF]/24 bg-[#111214]/86 px-3 py-0.5 text-[10px] text-[#D4D4D8] backdrop-blur-md">
            <span aria-hidden="true" className="text-[#FFFFFF]">
              ◎
            </span>
            <span className="truncate">
              {stagePlan.occludedLayers
                .map((entry) => `${entry.title}: ${entry.reasonVi}`)
                .join(' · ')}
            </span>
          </div>
        </div>
      ) : null}

      {/* Non-blocking Notice if specific garment .glb is still exporting */}
      {is3DReady && missingOrPendingNames.length > 0 ? (
        <div
          role="status"
          data-testid="avatar-3d-pending-glb-notice"
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute top-[112px] left-1/2 z-20 flex max-w-[460px] -translate-x-1/2 items-center gap-2 rounded-full border border-[#FFFFFF]/28 bg-[#111214]/90 px-3 py-1 text-[10px] text-[#E5E5E5] backdrop-blur-md"
        >
          <span className="truncate">
            Đang hoàn tất tệp 3D cho:{' '}
            {missingOrPendingNames.slice(0, 2).join(', ')}
            {missingOrPendingNames.length > 2
              ? ` (+${missingOrPendingNames.length - 2})`
              : ''}
          </span>
          <button
            type="button"
            onClick={() => {
              clearStudioGlbTemplateCache();
              setReloadNonce((n) => n + 1);
            }}
            className="shrink-0 cursor-pointer rounded-full border border-[#FFFFFF]/45 px-2 py-0.5 text-[9.5px] font-medium whitespace-nowrap text-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
          >
            Tải lại 3D
          </button>
        </div>
      ) : null}

      {/* Full Graceful Fallback Banner if WebGL unavailable or Base Avatar GLB not yet published */}
      {webglFailed || avatarStatus === 'ERROR' ? (
        <div
          role="alert"
          data-testid="avatar-3d-fallback-banner"
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute inset-0 z-25 flex items-center justify-center p-6"
        >
          <div
            className={`${styles.floatingGlassCard} flex max-w-md flex-col items-center gap-3 p-5 text-center text-[#FFFFFF]`}
          >
            <p className="text-sm font-semibold">
              {webglFailed
                ? 'Thiết bị hiện tại chưa bật tăng tốc đồ họa WebGL 3D'
                : 'Mô hình Người mẫu 3D đang được đồng bộ từ xưởng Studio'}
            </p>
            <p className="text-xs leading-relaxed text-[#D4D4D8]">
              Bạn có thể chuyển sang chế độ Ảnh Studio sắc nét ngay lúc này hoặc
              bấm thử tải lại mô hình 3D sau giây lát.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {onSwitchToPhotoMode ? (
                <button
                  type="button"
                  data-testid="avatar-3d-fallback-photo-btn"
                  onClick={onSwitchToPhotoMode}
                  className="cursor-pointer rounded-full bg-[#FFFFFF] px-3.5 py-1.5 text-xs font-semibold text-[#111111] transition-colors hover:bg-[#E5E5E5]"
                >
                  Chuyển sang Ảnh Studio
                </button>
              ) : null}
              <button
                type="button"
                data-testid="avatar-3d-retry-btn"
                onClick={() => {
                  clearStudioGlbTemplateCache();
                  setReloadNonce((n) => n + 1);
                }}
                className="cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#18181B] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF]"
              >
                Thử tải lại 3D
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
