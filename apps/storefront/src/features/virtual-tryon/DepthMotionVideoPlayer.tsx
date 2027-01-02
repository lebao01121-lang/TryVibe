'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import {
  createCanvasVideoRecorder,
  pickBestRecorderMimeType,
  type CanvasVideoRecorderHandle,
} from './vton/liveGarmentMeshRenderer';
import type { MotionReelPreset } from './vton/tryOnSynthesisClient';
import { LIGHTING_PRESET_META, type LightingPresetId } from './vton/types';

export interface DepthMotionVideoPlayerProps {
  /** HD CatVTON try-on still result URL or Data URL */
  imageUrl: string;
  /** 8-bit grayscale depth map Data URL from `Depth-Anything-V2` */
  depthMapDataUrl: string;
  /** 8-bit feathered cloth mask Data URL (strictly excludes face/hair/hands) */
  clothMaskDataUrl: string;
  /** Optional 8-bit foreground subject mask Data URL for crisp 3D background separation */
  personMaskDataUrl?: string | null;
  /** Optional backend label e.g. `depth_anything_v2_onnx` */
  depthBackend?: string;
  /** Active preset controlled by parent or internal */
  preset?: MotionReelPreset;
  onPresetChange?: (preset: MotionReelPreset) => void;
  /** Active lighting preset matching HD stage */
  lightingPreset?: LightingPresetId;
  /** Optional callback to switch back to static HD comparison view */
  onBackToStill?: () => void;
}

const CANVAS_W = 768;
const CANVAS_H = 1024;
const EXPORT_DURATION_MS = 3500;

const DEPTH_PRESET_OPTIONS: ReadonlyArray<{
  id: MotionReelPreset;
  label: string;
  subtitle: string;
  shaderIndex: number;
  testId: string;
}> = [
  {
    id: 'editorial_sway',
    label: 'Catwalk Nhẹ',
    subtitle: 'Lắc ngang mềm & độ rũ vải tự nhiên',
    shaderIndex: 0,
    testId: 'depth-motion-preset-editorial-sway',
  },
  {
    id: 'runway_zoom',
    label: 'Zoom Runway',
    subtitle: 'Tiến nhẹ sân khấu 3D',
    shaderIndex: 1,
    testId: 'depth-motion-preset-runway-zoom',
  },
  {
    id: 'gentle_breeze',
    label: 'Gió Nhẹ Mềm Vải',
    subtitle: 'Nếp vải bay · Gương mặt sắc nét',
    shaderIndex: 2,
    testId: 'depth-motion-preset-gentle-breeze',
  },
  {
    id: 'depth_orbit',
    label: 'Xoay 3D 15°',
    subtitle: 'Xoay nổi 3D · Kéo chuột để nghiêng',
    shaderIndex: 3,
    testId: 'depth-motion-preset-depth-orbit',
  },
];

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 1.0 - (aPos.y * 0.5 + 0.5));
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

uniform sampler2D uImage;
uniform sampler2D uDepth;
uniform sampler2D uClothMask;
uniform sampler2D uPersonMask;
uniform float uTime;
uniform int uPreset;
uniform vec2 uPointer;
uniform float uBrightness;
uniform float uContrast;
uniform float uWarmth;

in vec2 vUv;
out vec4 outColor;

vec2 computeCameraOffset(float t, int preset, vec2 pointer) {
  float loopPhase = t * 1.7951958; // 2*PI / 3.5s seamless loop
  if (preset == 0) {
    // editorial_sway
    return vec2(sin(loopPhase) * 0.022, sin(loopPhase * 2.0) * 0.0055);
  }
  if (preset == 1) {
    // runway_zoom
    return vec2(sin(loopPhase) * 0.011, cos(loopPhase) * 0.009);
  }
  if (preset == 2) {
    // gentle_breeze (steady camera, rich cloth-only wave)
    return vec2(sin(loopPhase) * 0.008, sin(loopPhase * 2.0) * 0.003);
  }
  // depth_orbit (15-degree smooth 3D orbit + interactive pointer tilt)
  vec2 autoOrbit = vec2(sin(loopPhase) * 0.036, cos(loopPhase) * 0.014);
  return autoOrbit + pointer * vec2(0.032, 0.018);
}

float computeZoomFactor(float t, int preset) {
  float loopPhase = t * 1.7951958;
  if (preset == 1) {
    return 0.945 - (0.5 - 0.5 * cos(loopPhase)) * 0.042;
  }
  if (preset == 3) {
    return 0.932;
  }
  return 0.958 - sin(loopPhase) * 0.006;
}

void main() {
  float zoom = computeZoomFactor(uTime, uPreset);
  vec2 baseUv = (vUv - 0.5) * zoom + 0.5;
  vec2 camShift = computeCameraOffset(uTime, uPreset, uPointer);

  // 3-step relief depth refinement for ghost-free 3D parallax
  float d0 = texture(uDepth, clamp(baseUv, 0.002, 0.998)).r;
  float p0 = texture(uPersonMask, clamp(baseUv, 0.002, 0.998)).r;
  float depthWeight0 = mix(d0 * 0.55, d0, smoothstep(0.1, 0.85, p0));
  vec2 uv1 = clamp(baseUv - camShift * (depthWeight0 - 0.45), 0.002, 0.998);

  float d1 = texture(uDepth, uv1).r;
  float dBlend = mix(d0, d1, 0.58);
  vec2 uv2 = clamp(baseUv - camShift * (dBlend - 0.45), 0.002, 0.998);

  float d2 = texture(uDepth, uv2).r;
  vec2 finalUv = clamp(baseUv - camShift * (mix(dBlend, d2, 0.4) - 0.45), 0.002, 0.998);

  // Cloth-only harmonic breeze ripple (strictly 0 on face, hair, hands & background)
  float clothMask = smoothstep(0.08, 0.88, texture(uClothMask, finalUv).r);
  float drapeFactor = smoothstep(0.16, 0.92, finalUv.y);
  float breezeAmp = (uPreset == 2) ? 0.0068 : (uPreset == 0) ? 0.0038 : 0.0026;
  float loopPhase = uTime * 1.7951958;
  float waveA = sin(finalUv.y * 16.0 - loopPhase * 2.0 + finalUv.x * 5.2);
  float waveB = cos(finalUv.x * 11.5 - loopPhase + finalUv.y * 4.0);
  float waveCombined = (waveA * 0.68 + waveB * 0.32);

  vec2 clothShift = vec2(
    waveCombined * breezeAmp * clothMask * (0.4 + 0.6 * drapeFactor),
    waveB * breezeAmp * 0.36 * clothMask * drapeFactor
  );
  vec2 sampleUv = clamp(finalUv + clothShift, 0.002, 0.998);

  // Prevent background bleed into cloth rim if shifted outside cloth mask
  float shiftedCloth = texture(uClothMask, sampleUv).r;
  sampleUv = mix(finalUv, sampleUv, smoothstep(0.05, 0.45, shiftedCloth));

  vec3 color = texture(uImage, sampleUv).rgb;

  // Subtle fabric fold specular highlight ONLY inside cloth mask
  float foldLight = 1.0 + waveCombined * 0.032 * clothMask * drapeFactor;
  color *= foldLight;

  // Lighting preset harmonization (preserved in exported MP4/WebM!)
  color = (color - 0.5) * uContrast + 0.5;
  color *= uBrightness;
  color.r = clamp(color.r + uWarmth * 0.35, 0.0, 1.0);
  color.b = clamp(color.b - uWarmth * 0.25, 0.0, 1.0);

  outColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

interface LoadedTextureImage {
  image: HTMLImageElement;
  objectUrl: string | null;
}

function decodeImageElement(
  src: string,
  crossOrigin?: string,
): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) {
      img.crossOrigin = crossOrigin;
    }
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(new Error(`Không thể nạp lớp kết cấu 3D: ${src.slice(0, 40)}`));
    img.src = src;
  });
}

async function loadTextureImage(
  src: string,
  signal?: AbortSignal,
): Promise<LoadedTextureImage> {
  if (src.startsWith('data:') || src.startsWith('blob:')) {
    const image = await decodeImageElement(src);
    return { image, objectUrl: null };
  }

  // Fetch non-data/non-blob URLs (e.g. `/storage/atelier-private-tryon/...`) via same-origin
  // fetch -> Blob -> ObjectURL so WebGL2 `texImage2D` and `canvas.captureStream(30)` stay 100%
  // untainted on Safari & Chrome with zero CORS/SecurityError risk.
  try {
    const res = await fetch(src, {
      credentials: 'same-origin',
      ...(signal ? { signal } : {}),
    });
    if (res.ok) {
      const blob = await res.blob();
      if (signal?.aborted) {
        throw new Error('Đã hủy nạp lớp kết cấu 3D');
      }
      const objectUrl = URL.createObjectURL(blob);
      try {
        const image = await decodeImageElement(objectUrl);
        return { image, objectUrl };
      } catch (decodeErr) {
        URL.revokeObjectURL(objectUrl);
        throw decodeErr;
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    // Fall back to direct anonymous Image load if fetch fails
  }

  const image = await decodeImageElement(src, 'anonymous');
  return { image, objectUrl: null };
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function uploadTexture(
  gl: WebGL2RenderingContext,
  unit: number,
  source: TexImageSource | Uint8Array,
  isSolidFallback = false,
): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  if (isSolidFallback && source instanceof Uint8Array) {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      source,
    );
  } else {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      source as TexImageSource,
    );
  }
  return tex;
}

/**
 * Real-time 60 FPS 3D Depth-Parallax Lookbook Video Player:
 * - WebGL2 `Depth-Anything-V2` 3-step relief parallax + `SegFormer` cloth-only breeze wave
 * - 4 presets (`editorial_sway`, `runway_zoom`, `gentle_breeze`, interactive `depth_orbit`)
 * - Graceful Canvas2D fallback when WebGL2 is unavailable
 * - 1-click RAM-only `30 FPS` `.mp4`/`.webm` seamless 3.5s video export
 */
export function DepthMotionVideoPlayer({
  imageUrl,
  depthMapDataUrl,
  clothMaskDataUrl,
  personMaskDataUrl,
  depthBackend = 'depth_anything_v2_onnx',
  preset: controlledPreset,
  onPresetChange,
  lightingPreset = 'atelier',
  onBackToStill,
}: DepthMotionVideoPlayerProps) {
  const [internalPreset, setInternalPreset] = useState<MotionReelPreset>(
    controlledPreset ?? 'editorial_sway',
  );
  const activePreset = controlledPreset ?? internalPreset;

  const [isPlaying, setIsPlaying] = useState(true);
  const [renderEngine, setRenderEngine] = useState<'webgl2' | 'canvas2d'>('webgl2');
  const [ready, setReady] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProgressPct, setExportProgressPct] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activePresetRef = useRef<MotionReelPreset>(activePreset);
  activePresetRef.current = activePreset;
  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;
  const lightingPresetRef = useRef<LightingPresetId>(lightingPreset);
  lightingPresetRef.current = lightingPreset;

  const pointerTargetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pointerSmoothRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const draggingRef = useRef(false);
  const clockSecRef = useRef(0);
  const recorderRef = useRef<CanvasVideoRecorderHandle | null>(null);
  const createdObjectUrlsRef = useRef<Set<string>>(new Set());

  const bestMime = pickBestRecorderMimeType();
  const exportExtLabel = bestMime?.extension === 'mp4' ? '.mp4' : '.webm';

  const handleSelectPreset = useCallback(
    (next: MotionReelPreset) => {
      setInternalPreset(next);
      onPresetChange?.(next);
    },
    [onPresetChange],
  );

  // Sync controlled preset changes
  useEffect(() => {
    if (controlledPreset) {
      setInternalPreset(controlledPreset);
    }
  }, [controlledPreset]);

  // Main WebGL2 (with Canvas2D fallback) 60 FPS render loop + strict cleanup
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const trackedObjectUrls = createdObjectUrlsRef.current;
    let cancelled = false;
    const abortController = new AbortController();
    const effectObjectUrls: string[] = [];
    let rafId: number | null = null;
    let gl: WebGL2RenderingContext | null = null;
    let program: WebGLProgram | null = null;
    let vao: WebGLVertexArrayObject | null = null;
    let vbo: WebGLBuffer | null = null;
    const textures: WebGLTexture[] = [];

    const trackLoadedTexture = (
      loaded: LoadedTextureImage | null,
    ): HTMLImageElement | null => {
      if (!loaded) return null;
      if (loaded.objectUrl) {
        if (cancelled) {
          try {
            URL.revokeObjectURL(loaded.objectUrl);
          } catch {
            // Ignore revoke cleanup errors
          }
          return null;
        }
        effectObjectUrls.push(loaded.objectUrl);
        trackedObjectUrls.add(loaded.objectUrl);
      }
      return loaded.image;
    };

    const setup = async () => {
      setReady(false);
      let mainImg: HTMLImageElement | null = null;
      let depthImg: HTMLImageElement | null = null;
      let clothImg: HTMLImageElement | null = null;
      let personImg: HTMLImageElement | null = null;

      try {
        const loadedMain = await loadTextureImage(imageUrl, abortController.signal);
        mainImg = trackLoadedTexture(loadedMain);
        const [loadedDepth, loadedCloth, loadedPerson] = await Promise.all([
          loadTextureImage(depthMapDataUrl, abortController.signal).catch(() => null),
          loadTextureImage(clothMaskDataUrl, abortController.signal).catch(() => null),
          personMaskDataUrl
            ? loadTextureImage(personMaskDataUrl, abortController.signal).catch(
                () => null,
              )
            : Promise.resolve(null),
        ]);
        depthImg = trackLoadedTexture(loadedDepth);
        clothImg = trackLoadedTexture(loadedCloth);
        personImg = trackLoadedTexture(loadedPerson);
      } catch {
        return;
      }

      if (cancelled || !mainImg) return;

      // Attempt WebGL2 context first
      try {
        gl = canvas.getContext('webgl2', {
          alpha: false,
          antialias: true,
          preserveDrawingBuffer: true,
          powerPreference: 'high-performance',
        });
      } catch {
        gl = null;
      }

      if (gl) {
        const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
        if (vs && fs) {
          program = gl.createProgram();
          if (program) {
            gl.attachShader(program, vs);
            gl.attachShader(program, fs);
            gl.linkProgram(program);
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
              gl.deleteProgram(program);
              program = null;
            }
          }
        } else {
          if (vs) gl.deleteShader(vs);
          if (fs) gl.deleteShader(fs);
        }
      }

      if (gl && program) {
        setRenderEngine('webgl2');
        gl.useProgram(program);

        vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(
          gl.ARRAY_BUFFER,
          new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
          gl.STATIC_DRAW,
        );
        const posLoc = gl.getAttribLocation(program, 'aPos');
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

        const tImg = uploadTexture(gl, 0, mainImg);
        const tDepth = depthImg
          ? uploadTexture(gl, 1, depthImg)
          : uploadTexture(gl, 1, new Uint8Array([128, 128, 128, 255]), true);
        const tCloth = clothImg
          ? uploadTexture(gl, 2, clothImg)
          : uploadTexture(gl, 2, new Uint8Array([180, 180, 180, 255]), true);
        const tPerson = personImg
          ? uploadTexture(gl, 3, personImg)
          : uploadTexture(gl, 3, new Uint8Array([255, 255, 255, 255]), true);

        [tImg, tDepth, tCloth, tPerson].forEach((t) => {
          if (t) textures.push(t);
        });

        gl.uniform1i(gl.getUniformLocation(program, 'uImage'), 0);
        gl.uniform1i(gl.getUniformLocation(program, 'uDepth'), 1);
        gl.uniform1i(gl.getUniformLocation(program, 'uClothMask'), 2);
        gl.uniform1i(gl.getUniformLocation(program, 'uPersonMask'), 3);

        const uTimeLoc = gl.getUniformLocation(program, 'uTime');
        const uPresetLoc = gl.getUniformLocation(program, 'uPreset');
        const uPointerLoc = gl.getUniformLocation(program, 'uPointer');
        const uBrightnessLoc = gl.getUniformLocation(program, 'uBrightness');
        const uContrastLoc = gl.getUniformLocation(program, 'uContrast');
        const uWarmthLoc = gl.getUniformLocation(program, 'uWarmth');

        setReady(true);

        let lastFrameMs = performance.now();
        const renderWebGlFrame = (nowMs: number) => {
          if (cancelled || !gl || !program) return;
          const dtSec = Math.min(0.08, Math.max(0, (nowMs - lastFrameMs) / 1000));
          lastFrameMs = nowMs;
          if (isPlayingRef.current) {
            clockSecRef.current = (clockSecRef.current + dtSec) % 3500;
          }

          pointerSmoothRef.current.x +=
            (pointerTargetRef.current.x - pointerSmoothRef.current.x) * 0.14;
          pointerSmoothRef.current.y +=
            (pointerTargetRef.current.y - pointerSmoothRef.current.y) * 0.14;

          const presetMeta =
            DEPTH_PRESET_OPTIONS.find((p) => p.id === activePresetRef.current) ??
            DEPTH_PRESET_OPTIONS[0]!;
          const lightMeta =
            LIGHTING_PRESET_META[lightingPresetRef.current] ??
            LIGHTING_PRESET_META.atelier;

          gl.viewport(0, 0, CANVAS_W, CANVAS_H);
          gl.useProgram(program);
          gl.bindVertexArray(vao);
          gl.uniform1f(uTimeLoc, clockSecRef.current);
          gl.uniform1i(uPresetLoc, presetMeta.shaderIndex);
          gl.uniform2f(
            uPointerLoc,
            pointerSmoothRef.current.x,
            pointerSmoothRef.current.y,
          );
          gl.uniform1f(uBrightnessLoc, lightMeta.brightness);
          gl.uniform1f(uContrastLoc, lightMeta.contrast);
          gl.uniform1f(uWarmthLoc, lightMeta.warmthShift);
          gl.drawArrays(gl.TRIANGLES, 0, 6);

          rafId = window.requestAnimationFrame(renderWebGlFrame);
        };

        rafId = window.requestAnimationFrame(renderWebGlFrame);
        return;
      }

      // Graceful Canvas2D 60 FPS fallback when WebGL2 is unavailable
      setRenderEngine('canvas2d');
      const ctx2d = canvas.getContext('2d');
      if (!ctx2d) return;
      setReady(true);

      let lastFrameMs = performance.now();
      const render2dFrame = (nowMs: number) => {
        if (cancelled) return;
        const dtSec = Math.min(0.08, Math.max(0, (nowMs - lastFrameMs) / 1000));
        lastFrameMs = nowMs;
        if (isPlayingRef.current) {
          clockSecRef.current = (clockSecRef.current + dtSec) % 3500;
        }
        pointerSmoothRef.current.x +=
          (pointerTargetRef.current.x - pointerSmoothRef.current.x) * 0.14;
        pointerSmoothRef.current.y +=
          (pointerTargetRef.current.y - pointerSmoothRef.current.y) * 0.14;

        const phase = clockSecRef.current * 1.7951958;
        const p = activePresetRef.current;
        const scale =
          p === 'runway_zoom'
            ? 1.04 + (0.5 - 0.5 * Math.cos(phase)) * 0.045
            : 1.045;
        const tx =
          p === 'depth_orbit'
            ? Math.sin(phase) * 18 + pointerSmoothRef.current.x * 20
            : Math.sin(phase) * (p === 'gentle_breeze' ? 5 : 11);
        const ty =
          p === 'depth_orbit'
            ? Math.cos(phase) * 7 + pointerSmoothRef.current.y * 10
            : Math.sin(phase * 2) * 3.5;

        ctx2d.save();
        ctx2d.clearRect(0, 0, CANVAS_W, CANVAS_H);
        ctx2d.translate(CANVAS_W * 0.5 + tx, CANVAS_H * 0.5 + ty);
        ctx2d.scale(scale, scale);
        ctx2d.drawImage(mainImg, -CANVAS_W * 0.5, -CANVAS_H * 0.5, CANVAS_W, CANVAS_H);
        ctx2d.restore();

        rafId = window.requestAnimationFrame(render2dFrame);
      };

      rafId = window.requestAnimationFrame(render2dFrame);
    };

    void setup();

    return () => {
      cancelled = true;
      abortController.abort();
      effectObjectUrls.forEach((u) => {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // Ignore revoke cleanup errors
        }
        trackedObjectUrls.delete(u);
      });
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (recorderRef.current) {
        recorderRef.current.cancel();
        recorderRef.current = null;
      }
      if (gl) {
        textures.forEach((tex) => {
          try {
            gl?.deleteTexture(tex);
          } catch {
            // Ignore cleanup errors
          }
        });
        if (vbo) gl.deleteBuffer(vbo);
        if (vao) gl.deleteVertexArray(vao);
        if (program) gl.deleteProgram(program);
        try {
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch {
          // Ignore WEBGL_lose_context errors
        }
      }
    };
  }, [clothMaskDataUrl, depthMapDataUrl, imageUrl, personMaskDataUrl]);

  // Revoke any object URLs on unmount
  useEffect(() => {
    const urls = createdObjectUrlsRef.current;
    return () => {
      urls.forEach((u) => {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // Ignore revoke errors
        }
      });
      urls.clear();
    };
  }, []);

  const handleExportVideo = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas || exporting) return;

    try {
      setExporting(true);
      setExportProgressPct(0);
      // Reset loop phase & ensure playback runs smoothly during export
      clockSecRef.current = 0;
      setIsPlaying(true);

      const recorder = createCanvasVideoRecorder(canvas, {
        fps: 30,
        maxDurationMs: EXPORT_DURATION_MS,
        onProgress: (_elapsed, progress) => {
          setExportProgressPct(Math.round(progress * 100));
        },
      });
      recorderRef.current = recorder;
      recorder.start();

      // Wait for full 3.5s seamless loop auto-stop
      const recorded = await new Promise<
        Awaited<ReturnType<CanvasVideoRecorderHandle['stop']>>
      >((resolve, reject) => {
        window.setTimeout(() => {
          recorder.stop().then(resolve, reject);
        }, EXPORT_DURATION_MS + 60);
      });

      if (recorderRef.current === recorder) {
        recorderRef.current = null;
      }

      if (recorded.sizeBytes <= 0) {
        throw new Error('Dữ liệu video xuất ra trống — vui lòng thử lại.');
      }

      const blobUrl = URL.createObjectURL(recorded.blob);
      createdObjectUrlsRef.current.add(blobUrl);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `tryvibe-3d-lookbook-${activePresetRef.current}.${recorded.extension}`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);

      window.setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
        createdObjectUrlsRef.current.delete(blobUrl);
      }, 2500);

      showAtelierToast(
        `Đã xuất Video 3D mượt 30 FPS (.${recorded.extension}) · 0₫ RAM-only!`,
        'gold',
      );
    } catch (err) {
      showAtelierToast(
        err instanceof Error
          ? err.message
          : 'Không thể xuất video 30 FPS trên trình duyệt này.',
        'warning',
      );
    } finally {
      setExporting(false);
      setExportProgressPct(0);
    }
  }, [exporting]);

  const updatePointerTilt = useCallback(
    (clientX: number, clientY: number, rect: DOMRect) => {
      const nx = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      const ny = ((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
      pointerTargetRef.current = {
        x: Math.max(-1, Math.min(1, nx)),
        y: Math.max(-1, Math.min(1, ny)),
      };
    },
    [],
  );

  return (
    <div
      data-testid="depth-motion-video-player"
      data-render-engine={renderEngine}
      data-motion-preset={activePreset}
      className="relative flex aspect-[3/4] h-full max-h-full max-w-full flex-col justify-between overflow-hidden rounded-2xl border border-[#FFFFFF]/60 bg-[#111214] text-[#FFFFFF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)] select-none"
      onPointerDown={(e) => {
        draggingRef.current = true;
        updatePointerTilt(
          e.clientX,
          e.clientY,
          e.currentTarget.getBoundingClientRect(),
        );
      }}
      onPointerMove={(e) => {
        if (draggingRef.current || activePreset === 'depth_orbit') {
          updatePointerTilt(
            e.clientX,
            e.clientY,
            e.currentTarget.getBoundingClientRect(),
          );
        }
      }}
      onPointerUp={() => {
        draggingRef.current = false;
      }}
      onPointerLeave={() => {
        draggingRef.current = false;
        pointerTargetRef.current = { x: 0, y: 0 };
      }}
    >
      <canvas
        ref={canvasRef}
        width={CANVAS_W}
        height={CANVAS_H}
        data-testid="depth-motion-canvas"
        className="absolute inset-0 h-full w-full object-cover"
      />

      {/* Top HUD */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-1.5 p-3">
        <span
          data-testid="depth-motion-engine-badge"
          className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/65 bg-[#111214]/85 px-2.5 py-1 font-mono text-[9.5px] font-semibold tracking-[0.04em] whitespace-nowrap text-[#FFFFFF] shadow-md backdrop-blur-md"
        >
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
          <span>
            3D DEPTH 60 FPS · {renderEngine === 'webgl2' ? 'WebGL2' : '2D'} · 0₫
          </span>
        </span>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="depth-motion-play-pause-btn"
            aria-label={isPlaying ? 'Tạm dừng chuyển động 3D' : 'Phát chuyển động 3D'}
            onClick={() => setIsPlaying((prev) => !prev)}
            className="cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#111214]/85 px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[#FFFFFF] backdrop-blur-md transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
          >
            {isPlaying ? '⏸ Tạm dừng' : '▶ Phát tiếp'}
          </button>

          {onBackToStill ? (
            <button
              type="button"
              data-testid="depth-motion-back-still-btn"
              onClick={onBackToStill}
              className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#111214]/85 px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[#E5E5E5] backdrop-blur-md hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
            >
              Ảnh Tĩnh HD
            </button>
          ) : null}
        </div>
      </div>

      {/* Interactive Orbit Hint */}
      {activePreset === 'depth_orbit' && ready ? (
        <div className="pointer-events-none relative z-20 mx-auto rounded-full border border-[#FFFFFF]/35 bg-[#111214]/72 px-3 py-0.5 text-[10px] text-[#E5E5E5] backdrop-blur-xs">
          Rê chuột hoặc chạm kéo để xoay góc nhìn 3D 15°
        </div>
      ) : null}

      {/* Bottom Preset Pills + 30 FPS Export Button */}
      <div className="relative z-20 m-3 space-y-2 rounded-xl border border-[#FFFFFF]/40 bg-[#111214]/88 p-2.5 backdrop-blur-md">
        <div
          role="group"
          aria-label="Chọn hiệu ứng 3D Depth Lookbook"
          className="flex flex-wrap items-center gap-1"
        >
          {DEPTH_PRESET_OPTIONS.map((opt) => {
            const selected = activePreset === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={opt.testId}
                aria-pressed={selected}
                title={opt.subtitle}
                onClick={() => handleSelectPreset(opt.id)}
                className={`cursor-pointer rounded-full border px-2.5 py-1 text-[10px] font-medium whitespace-nowrap transition-all ${
                  selected
                    ? 'border-[#FFFFFF] bg-[#FFFFFF] hover:bg-[#E5E5E5] font-semibold text-[#111111]'
                    : 'border-[#FFFFFF]/35 bg-[#18181B] text-[#FFFFFF]/85 hover:border-[#FFFFFF]/70 hover:text-[#FFFFFF]'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <span className="font-mono text-[9.5px] whitespace-nowrap tabular-nums text-[#E5E5E5]/78">
            {depthBackend === 'depth_anything_v2_onnx'
              ? 'Depth-Anything-V2 · RAM Only'
              : '3D Silhouette Depth · RAM Only'}
          </span>

          <button
            type="button"
            data-testid="depth-motion-export-video-btn"
            disabled={!ready || exporting}
            onClick={() => void handleExportVideo()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-3 py-1.5 text-[10.5px] font-semibold whitespace-nowrap text-[#111111] shadow-md transition-all hover:brightness-105 disabled:cursor-wait disabled:opacity-70"
          >
            {exporting ? (
              <>
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[#111111]/30 border-t-[#111111]"
                />
                <span className="tabular-nums">
                  Đang xuất 30 FPS... {exportProgressPct}%
                </span>
              </>
            ) : (
              <span>⬇ Xuất Video Mượt 30 FPS ({exportExtLabel})</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
