'use client';

import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { CameraFraming, LightingMoodPreset } from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

export interface StudioStage3DBackdropProps {
  lightingMood: LightingMoodPreset;
  cameraFraming?: CameraFraming;
  className?: string;
}

interface Mood3DConfig {
  wallHex: number;
  floorHex: number;
  podiumHex: number;
  rimMetalHex: number;
  keyHex: number;
  rimLightHex: number;
  footLightHex: number;
  ambientHex: number;
  fogHex: number;
  keyIntensity: number;
}

const LIGHTING_MOOD_CLASS_MAP: Record<LightingMoodPreset, string> = {
  WARM_ATELIER: styles.lightingWarmAtelier,
  DAYLIGHT: styles.lightingDaylight,
  COOL_STUDIO: styles.lightingCoolStudio,
  EVENING_GLOW: styles.lightingEveningGlow,
};

const MOOD_3D_PRESETS: Record<LightingMoodPreset, Mood3DConfig> = {
  WARM_ATELIER: {
    wallHex: 0x242220,
    floorHex: 0x181716,
    podiumHex: 0x3b3631,
    rimMetalHex: 0xf0dab4,
    keyHex: 0xfff0d4,
    rimLightHex: 0xf3d49b,
    footLightHex: 0xffe8bf,
    ambientHex: 0x665c51,
    fogHex: 0x151413,
    keyIntensity: 30,
  },
  DAYLIGHT: {
    wallHex: 0x303238,
    floorHex: 0x202226,
    podiumHex: 0x454850,
    rimMetalHex: 0xf7f9fd,
    keyHex: 0xffffff,
    rimLightHex: 0xe6f0ff,
    footLightHex: 0xf7faff,
    ambientHex: 0x767a84,
    fogHex: 0x202126,
    keyIntensity: 34,
  },
  COOL_STUDIO: {
    wallHex: 0x212730,
    floorHex: 0x151920,
    podiumHex: 0x353e4c,
    rimMetalHex: 0xd9e9ff,
    keyHex: 0xe4f0ff,
    rimLightHex: 0x99c2ff,
    footLightHex: 0xd0e4ff,
    ambientHex: 0x566478,
    fogHex: 0x14181f,
    keyIntensity: 32,
  },
  EVENING_GLOW: {
    wallHex: 0x1a171c,
    floorHex: 0x100f12,
    podiumHex: 0x332c38,
    rimMetalHex: 0xe2be98,
    keyHex: 0xffc88a,
    rimLightHex: 0xc4869b,
    footLightHex: 0xffbe7a,
    ambientHex: 0x4e4049,
    fogHex: 0x0d0c10,
    keyIntensity: 26,
  },
};

const LOUVER_INDICES = [-4, -3, -2, -1, 1, 2, 3, 4] as const;
const MAX_PARALLAX_YAW_RAD = Math.PI / 10; // ±18°

export function StudioStage3DBackdrop({
  lightingMood,
  cameraFraming = 'FULL',
  className = '',
}: StudioStage3DBackdropProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetControlRef = useRef<{
    mood: LightingMoodPreset;
    framing: CameraFraming;
    wake?: () => void;
  }>({ mood: lightingMood, framing: cameraFraming });

  targetControlRef.current.mood = lightingMood;
  targetControlRef.current.framing = cameraFraming;

  useEffect(() => {
    targetControlRef.current.wake?.();
  }, [lightingMood, cameraFraming]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    const canvas = canvasRef.current;
    const ctrl = targetControlRef.current;
    if (!wrapper || !canvas || typeof window === 'undefined') return undefined;

    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      return undefined;
    }

    const initialMood = MOOD_3D_PRESETS[ctrl.mood];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;

    const scene = new THREE.Scene();
    const fog = new THREE.Fog(initialMood.fogHex, 5.2, 13.2);
    scene.fog = fog;

    const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 28);
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];
    const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => (geometries.push(g), g);
    const trackMat = <T extends THREE.Material>(m: T): T => (materials.push(m), m);

    const wallMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: initialMood.wallHex,
        roughness: 0.84,
        metalness: 0.08,
        side: THREE.BackSide,
      }),
    );
    const floorMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: initialMood.floorHex,
        roughness: 0.34,
        metalness: 0.26,
      }),
    );
    const podiumMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: initialMood.podiumHex,
        roughness: 0.42,
        metalness: 0.22,
      }),
    );
    const rimMetalMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: initialMood.rimMetalHex,
        roughness: 0.22,
        metalness: 0.88,
      }),
    );

    const cove = new THREE.Mesh(
      trackGeo(new THREE.CylinderGeometry(5.5, 5.5, 6.8, 48, 1, true, Math.PI * 0.6, Math.PI * 0.8)),
      wallMat,
    );
    cove.position.set(0, 1.35, 0);
    scene.add(cove);

    const louverGeo = trackGeo(new THREE.BoxGeometry(0.11, 5.4, 0.28));
    for (const idx of LOUVER_INDICES) {
      const angle = idx * 0.165;
      const louver = new THREE.Mesh(louverGeo, podiumMat);
      louver.position.set(Math.sin(angle) * 4.45, 1.05, -Math.cos(angle) * 4.45 + 0.55);
      louver.rotation.y = -angle;
      scene.add(louver);
    }

    const floor = new THREE.Mesh(trackGeo(new THREE.CircleGeometry(7.2, 48)), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -1.52;
    scene.add(floor);

    const plinthLower = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(1.52, 1.62, 0.11, 56)), podiumMat);
    plinthLower.position.set(0, -1.465, 0);
    const plinthUpper = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(1.26, 1.33, 0.09, 56)), podiumMat);
    plinthUpper.position.set(0, -1.365, 0);
    const rimUpper = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(1.265, 0.016, 16, 64)), rimMetalMat);
    rimUpper.rotation.x = Math.PI / 2;
    rimUpper.position.set(0, -1.32, 0);
    const rimLower = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(1.525, 0.012, 12, 64)), rimMetalMat);
    rimLower.rotation.x = Math.PI / 2;
    rimLower.position.set(0, -1.41, 0);
    scene.add(plinthLower, plinthUpper, rimUpper, rimLower);

    const keySpot = new THREE.SpotLight(initialMood.keyHex, initialMood.keyIntensity, 14, 0.58, 0.75, 1.35);
    keySpot.position.set(0.4, 3.85, 2.9);
    keySpot.target.position.set(0, -0.35, 0);
    const rimDir = new THREE.DirectionalLight(initialMood.rimLightHex, 1.65);
    rimDir.position.set(-3.2, 2.6, -2.2);
    const footPoint = new THREE.PointLight(initialMood.footLightHex, 4.8, 6.2, 1.45);
    footPoint.position.set(0, -1.04, 1.55);
    const ambient = new THREE.AmbientLight(initialMood.ambientHex, 1.35);
    scene.add(keySpot, keySpot.target, rimDir, footPoint, ambient);

    const hostEl = wrapper.parentElement ?? wrapper;
    let pointerYaw = 0;
    let pointerPitch = 0;
    let curYaw = 0;
    let curPitch = 0;
    let curDist = ctrl.framing === 'MID' ? 3.55 : 4.45;
    let curLookY = ctrl.framing === 'MID' ? 0.28 : -0.22;
    let rafId = 0;
    const scratchColor = new THREE.Color();

    const syncSize = () => {
      const w = Math.max(1, wrapper.clientWidth);
      const h = Math.max(1, wrapper.clientHeight);
      renderer?.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    syncSize();

    const tick = () => {
      rafId = 0;
      const cfg = MOOD_3D_PRESETS[ctrl.mood];
      const targetDist = ctrl.framing === 'MID' ? 3.55 : 4.45;
      const targetLookY = ctrl.framing === 'MID' ? 0.28 : -0.22;

      curYaw += (pointerYaw - curYaw) * 0.11;
      curPitch += (pointerPitch - curPitch) * 0.11;
      curDist += (targetDist - curDist) * 0.1;
      curLookY += (targetLookY - curLookY) * 0.1;
      keySpot.intensity += (cfg.keyIntensity - keySpot.intensity) * 0.1;

      const lerpHex = (c: THREE.Color, hex: number) => {
        scratchColor.setHex(hex);
        const delta =
          Math.abs(c.r - scratchColor.r) +
          Math.abs(c.g - scratchColor.g) +
          Math.abs(c.b - scratchColor.b);
        c.lerp(scratchColor, 0.1);
        return delta;
      };

      const colorDelta =
        lerpHex(wallMat.color, cfg.wallHex) +
        lerpHex(floorMat.color, cfg.floorHex) +
        lerpHex(podiumMat.color, cfg.podiumHex) +
        lerpHex(rimMetalMat.color, cfg.rimMetalHex) +
        lerpHex(keySpot.color, cfg.keyHex) +
        lerpHex(rimDir.color, cfg.rimLightHex) +
        lerpHex(footPoint.color, cfg.footLightHex) +
        lerpHex(ambient.color, cfg.ambientHex) +
        lerpHex(fog.color, cfg.fogHex);

      camera.position.set(
        Math.sin(curYaw) * curDist,
        0.18 + curPitch * 0.55,
        Math.cos(curYaw) * curDist,
      );
      camera.lookAt(0, curLookY, 0);
      hostEl.style.setProperty('--stage-parallax-x', `${(-curYaw * 26).toFixed(2)}px`);
      hostEl.style.setProperty('--stage-parallax-y', `${(curPitch * 10).toFixed(2)}px`);
      renderer?.render(scene, camera);

      const motionDelta =
        Math.abs(pointerYaw - curYaw) +
        Math.abs(pointerPitch - curPitch) +
        Math.abs(targetDist - curDist) +
        Math.abs(targetLookY - curLookY) +
        Math.abs(cfg.keyIntensity - keySpot.intensity) * 0.02 +
        colorDelta;

      if (motionDelta > 0.00045) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const wakeLoop = () => {
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    ctrl.wake = wakeLoop;
    wakeLoop();

    const onPointerMove = (ev: PointerEvent) => {
      const rect = hostEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = Math.max(-1, Math.min(1, ((ev.clientX - rect.left) / rect.width) * 2 - 1));
      const ny = Math.max(-1, Math.min(1, ((ev.clientY - rect.top) / rect.height) * 2 - 1));
      pointerYaw = nx * MAX_PARALLAX_YAW_RAD;
      pointerPitch = -ny * 0.16;
      wakeLoop();
    };
    const onPointerLeave = () => {
      pointerYaw = 0;
      pointerPitch = 0;
      wakeLoop();
    };
    const onResize = () => {
      syncSize();
      wakeLoop();
    };

    hostEl.addEventListener('pointermove', onPointerMove, { passive: true });
    hostEl.addEventListener('pointerleave', onPointerLeave, { passive: true });
    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(wrapper);
    window.addEventListener('resize', onResize);

    return () => {
      ctrl.wake = undefined;
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      hostEl.removeEventListener('pointermove', onPointerMove);
      hostEl.removeEventListener('pointerleave', onPointerLeave);
      hostEl.style.removeProperty('--stage-parallax-x');
      hostEl.style.removeProperty('--stage-parallax-y');
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      for (const geo of geometries) geo.dispose();
      for (const mat of materials) mat.dispose();
      renderer?.dispose();
    };
  }, []);

  const lightingClass =
    LIGHTING_MOOD_CLASS_MAP[lightingMood] ?? styles.lightingWarmAtelier;

  return (
    <div
      ref={wrapperRef}
      data-testid="full-bleed-studio-backdrop"
      data-stage-3d="true"
      data-lighting-mood={lightingMood}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 z-0 overflow-hidden ${lightingClass} ${className}`.trim()}
    >
      <div className={`${styles.hallBackdropBase} ${lightingClass}`} />
      <canvas
        ref={canvasRef}
        data-testid="studio-stage-3d-canvas"
        className="relative z-[2] block h-full w-full"
      />
      <div className="pointer-events-none absolute inset-0 z-[4] bg-[linear-gradient(180deg,rgba(0,0,0,0.3)_0%,rgba(0,0,0,0)_16%,rgba(0,0,0,0)_78%,rgba(0,0,0,0.48)_100%)]" />
    </div>
  );
}
