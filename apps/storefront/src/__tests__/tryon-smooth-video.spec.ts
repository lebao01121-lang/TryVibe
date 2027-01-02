import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TryOnGarmentCategory } from '@atelier/contracts';
import * as THREE from 'three';
import { setStoredSession } from '../lib/api-client';
import {
  OneEuroScalarFilter,
  PoseLandmarkSmoother,
} from '../features/virtual-tryon/vton/oneEuroFilter';
import {
  buildSubdividedGarmentGrid,
  computeAspectCoverCrop,
  computeTorsoTransformFromLandmarks,
  createCanvasVideoRecorder,
  keyBorderWhiteBackgroundRgba,
  normalizeGarmentLuminanceMean,
  pickBestRecorderMimeType,
  remapLandmarksForAspectCover,
  type LiveGarmentRigLayerLike,
} from '../features/virtual-tryon/vton/liveGarmentMeshRenderer';
import {
  buildVolumetric3DGarmentGeometry,
  scanGarmentAlphaProfileFromRgba,
} from '../features/virtual-tryon/vton';
import {
  aimGarmentArm,
  readGarmentArmRig,
} from '../features/virtual-tryon/vton/threeLiveGarmentEngine';
import {
  TryOnSynthesisError,
  fetchLiveGarmentRig,
  fetchTryOnCapabilities,
  fetchTryOnDepthMap,
} from '../features/virtual-tryon/vton/tryOnSynthesisClient';
import type {
  NormalizedPoseLandmark,
  TryOnSynthesisGarmentInput,
} from '../features/virtual-tryon/vton/types';

function createSyntheticPose33(
  overrides: Partial<Record<number, Partial<NormalizedPoseLandmark>>> = {},
): NormalizedPoseLandmark[] {
  const pts: NormalizedPoseLandmark[] = Array.from({ length: 33 }, () => ({
    x: 0.5,
    y: 0.5,
    z: 0,
    visibility: 0.2,
  }));

  pts[0] = { x: 0.5, y: 0.16, z: -0.05, visibility: 0.96 };
  pts[7] = { x: 0.44, y: 0.16, z: 0.01, visibility: 0.9 };
  pts[8] = { x: 0.56, y: 0.16, z: 0.01, visibility: 0.9 };
  pts[9] = { x: 0.48, y: 0.19, z: -0.04, visibility: 0.92 };
  pts[10] = { x: 0.52, y: 0.19, z: -0.04, visibility: 0.92 };
  pts[11] = { x: 0.35, y: 0.3, z: 0, visibility: 0.97 };
  pts[12] = { x: 0.65, y: 0.3, z: 0, visibility: 0.97 };
  pts[13] = { x: 0.28, y: 0.48, z: 0.01, visibility: 0.92 };
  pts[14] = { x: 0.72, y: 0.48, z: 0.01, visibility: 0.92 };
  pts[15] = { x: 0.27, y: 0.64, z: -0.02, visibility: 0.88 };
  pts[16] = { x: 0.73, y: 0.64, z: -0.02, visibility: 0.88 };
  pts[23] = { x: 0.4, y: 0.66, z: 0.01, visibility: 0.95 };
  pts[24] = { x: 0.6, y: 0.66, z: 0.01, visibility: 0.95 };
  pts[25] = { x: 0.41, y: 0.82, z: 0.02, visibility: 0.85 };
  pts[26] = { x: 0.59, y: 0.82, z: 0.02, visibility: 0.85 };
  pts[27] = { x: 0.42, y: 0.95, z: 0.03, visibility: 0.82 };
  pts[28] = { x: 0.58, y: 0.95, z: 0.03, visibility: 0.82 };

  for (const [idxStr, patch] of Object.entries(overrides)) {
    const idx = Number(idxStr);
    if (patch && pts[idx]) {
      pts[idx] = { ...pts[idx]!, ...patch };
    }
  }
  return pts;
}

function createSampleRig(
  slot: LiveGarmentRigLayerLike['slot'] = 'upper',
  sleeveStyle: LiveGarmentRigLayerLike['sleeveStyle'] = 'short_sleeve',
): LiveGarmentRigLayerLike {
  return {
    productId: `prod-${slot}`,
    variantId: `var-${slot}`,
    name: `Sample ${slot}`,
    slot,
    zOrder: slot === 'lower' ? 1 : slot === 'onePiece' ? 2 : slot === 'upper' ? 3 : 4,
    sleeveStyle,
    garmentRgbaDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
    anchorRig: {
      shoulderLeft: { x: 0.25, y: 0.16 },
      shoulderRight: { x: 0.75, y: 0.16 },
      hipLeft: { x: 0.3, y: 0.88 },
      hipRight: { x: 0.7, y: 0.88 },
      neckCenter: { x: 0.5, y: 0.1 },
      sleeveLeftTip: { x: 0.1, y: 0.45 },
      sleeveRightTip: { x: 0.9, y: 0.45 },
      garmentBounds: { x0: 0.1, y0: 0.08, x1: 0.9, y1: 0.92 },
    },
    meshGrid: { cols: 10, rows: 14 },
    luminanceMean: 162,
  };
}

function createGarmentInput(
  id: string,
  slot: TryOnSynthesisGarmentInput['slot'],
): TryOnSynthesisGarmentInput {
  return {
    productId: id,
    variantId: `${id}-v1`,
    slot,
    garmentCategory:
      slot === 'lower'
        ? TryOnGarmentCategory.LOWER
        : slot === 'onePiece'
          ? TryOnGarmentCategory.OVERALL
          : TryOnGarmentCategory.UPPER,
    name: `TryVibe ${slot}`,
    garmentImageUrl: `/images/products/${id}.webp`,
    colorHex: '#EBCF8F',
    colorName: 'Kem Ngà',
  };
}

describe('OneEuroScalarFilter & PoseLandmarkSmoother', () => {
  it('suppresses high-frequency jitter when stationary and responds rapidly to movement', () => {
    const filter = new OneEuroScalarFilter({
      minCutoff: 1.1,
      beta: 0.015,
      dCutoff: 1.0,
    });

    // Initial sample passes through cleanly
    assert.equal(filter.filter(0.5, 0), 0.5);

    // Feed alternating +/-0.02 jitter at 60 FPS (16.67ms step)
    const rawErrors: number[] = [];
    const filteredErrors: number[] = [];
    for (let i = 1; i <= 40; i += 1) {
      const jitter = i % 2 === 0 ? 0.02 : -0.02;
      const raw = 0.5 + jitter;
      const out = filter.filter(raw, i * 16.6667);
      if (i > 10) {
        rawErrors.push(Math.abs(raw - 0.5));
        filteredErrors.push(Math.abs(out - 0.5));
      }
    }
    const meanRaw = rawErrors.reduce((a, b) => a + b, 0) / rawErrors.length;
    const meanFiltered =
      filteredErrors.reduce((a, b) => a + b, 0) / filteredErrors.length;
    assert.ok(
      meanFiltered < meanRaw * 0.4,
      `Expected >60% jitter reduction, got raw=${meanRaw.toFixed(4)} vs filtered=${meanFiltered.toFixed(4)}`,
    );

    // Fast movement ramp should track with low lag
    let tracked = 0.5;
    for (let i = 41; i <= 65; i += 1) {
      tracked = filter.filter(0.85, i * 16.6667);
    }
    assert.ok(
      Math.abs(tracked - 0.85) < 0.03,
      `Expected fast convergence near 0.85, got ${tracked.toFixed(4)}`,
    );

    // reset() restores first-sample passthrough behavior
    filter.reset();
    assert.equal(filter.filter(0.12, 2000), 0.12);
  });

  it('smooths all 33 MediaPipe pose landmarks and auto-resets cleanly on reset() or long pauses', () => {
    const smoother = new PoseLandmarkSmoother({
      minCutoff: 1.1,
      beta: 0.015,
      dCutoff: 1.0,
    });
    const pose0 = createSyntheticPose33();
    const out0 = smoother.smooth(pose0, 100);
    assert.equal(out0.length, 33);
    assert.equal(out0[11]!.x, 0.35);
    assert.equal(out0[11]!.visibility, 0.97);

    // Small single-frame spike gets damped
    const noisyPose = createSyntheticPose33({
      11: { x: 0.42, y: 0.35, z: -0.08, visibility: 1.4 },
    });
    const out1 = smoother.smooth(noisyPose, 116.67);
    assert.ok(out1[11]!.x > 0.35 && out1[11]!.x < 0.4);
    assert.ok(out1[11]!.visibility <= 1 && out1[11]!.visibility >= 0);

    // Explicit reset() snaps directly to new landmark coordinates
    smoother.reset();
    const snapped = smoother.smooth(
      createSyntheticPose33({ 11: { x: 0.25 } }),
      133.34,
    );
    assert.equal(snapped[11]!.x, 0.25);

    // Long frame gap (>650ms) auto-resets without stale drag
    const resumed = smoother.smooth(
      createSyntheticPose33({ 11: { x: 0.48 } }),
      2000,
    );
    assert.equal(resumed[11]!.x, 0.48);
  });
});

describe('liveGarmentMeshRenderer — pure geometry, subdivided 10x14 grid & recorder mime selection', () => {
  it('computes accurate torso metrics, 3D yaw foreshortening, roll angle, and arm vectors', () => {
    const pose = createSyntheticPose33({
      11: { x: 0.35, y: 0.3, z: -0.14 },
      12: { x: 0.65, y: 0.33, z: 0.14 },
    });
    const metrics = computeTorsoTransformFromLandmarks(pose, 768, 1024);

    assert.equal(metrics.isValid, true);
    assert.ok(Math.abs(metrics.shoulderCenter.x - 384) < 1e-3);
    assert.ok(Math.abs(metrics.shoulderCenter.y - 0.315 * 1024) < 1e-3);
    assert.ok(metrics.shoulderWidth > 220 && metrics.shoulderWidth < 250);
    assert.ok(metrics.torsoHeight > 300 && metrics.torsoHeight < 420);
    assert.ok(metrics.hipWidth > 140 && metrics.hipWidth < 170);
    assert.ok(
      metrics.shoulderRollRad > 0.05 && metrics.shoulderRollRad < 0.25,
      `Expected slight clockwise roll, got ${metrics.shoulderRollRad}`,
    );
    assert.ok(
      Math.abs(metrics.yawRad) > 0.4,
      `Expected pronounced 3D yaw, got ${metrics.yawRad}`,
    );
    assert.ok(
      metrics.yawForeshortening < 0.95 && metrics.yawForeshortening >= 0.58,
    );
    assert.ok(metrics.leftUpperArmVec.y > 100);
    assert.ok(metrics.rightUpperArmVec.y > 100);

    // Swapped MediaPipe selfie coordinates still yield upright roll in (-pi/2, pi/2)
    const selfiePose = createSyntheticPose33({
      11: { x: 0.65, y: 0.3, z: 0 },
      12: { x: 0.35, y: 0.3, z: 0 },
    });
    const selfieMetrics = computeTorsoTransformFromLandmarks(selfiePose, 768, 1024);
    assert.equal(selfieMetrics.isValid, true);
    assert.ok(Math.abs(selfieMetrics.shoulderRollRad) < 0.05);
    assert.ok(selfieMetrics.shoulderLeft.x < selfieMetrics.shoulderRight.x);

    // Insufficient landmarks return safe invalid fallback
    const emptyMetrics = computeTorsoTransformFromLandmarks([], 768, 1024);
    assert.equal(emptyMetrics.isValid, false);
    assert.ok(Number.isFinite(emptyMetrics.shoulderWidth));
  });

  it('builds a 10x14 subdivided garment grid with slot anatomy, sleeve articulation, and hem sway inertia', () => {
    const poseResting = computeTorsoTransformFromLandmarks(
      createSyntheticPose33(),
      768,
      1024,
    );
    const upperRig = createSampleRig('upper', 'long_sleeve');
    const upperGrid = buildSubdividedGarmentGrid(upperRig, poseResting, 10, 14);

    assert.equal(upperGrid.cols, 10);
    assert.equal(upperGrid.rows, 14);
    assert.equal(upperGrid.vertices.length, 11 * 15);
    assert.equal(upperGrid.uvs.length, 11 * 15);
    assert.equal(upperGrid.triangles.length, 10 * 14 * 2);

    for (const uv of upperGrid.uvs) {
      assert.ok(uv.u >= 0.1 - 1e-6 && uv.u <= 0.9 + 1e-6);
      assert.ok(uv.v >= 0.08 - 1e-6 && uv.v <= 0.92 + 1e-6);
    }
    for (const v of upperGrid.vertices) {
      assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y));
    }

    // Slot geometry checks: onePiece drapes lower than upper; lower starts below shoulders
    const onePieceGrid = buildSubdividedGarmentGrid(
      createSampleRig('onePiece', 'short_sleeve'),
      poseResting,
      10,
      14,
    );
    const lowerGrid = buildSubdividedGarmentGrid(
      createSampleRig('lower', 'sleeveless'),
      poseResting,
      10,
      14,
    );
    const upperHemY = upperGrid.vertices[14 * 11 + 5]!.y;
    const dressHemY = onePieceGrid.vertices[14 * 11 + 5]!.y;
    const lowerTopY = lowerGrid.vertices[5]!.y;
    assert.ok(
      dressHemY > upperHemY + 80,
      `Expected onePiece hem (${dressHemY}) lower than upper hem (${upperHemY})`,
    );
    assert.ok(
      lowerTopY > poseResting.shoulderCenter.y + 150,
      `Expected lower top (${lowerTopY}) anchored near waist/hip below shoulder (${poseResting.shoulderCenter.y})`,
    );

    // Sleeve articulation: raising left arm lifts outer left sleeve vertices upward
    const poseRaisedLeft = computeTorsoTransformFromLandmarks(
      createSyntheticPose33({
        13: { x: 0.18, y: 0.24, z: 0 },
        15: { x: 0.14, y: 0.14, z: -0.02 },
      }),
      768,
      1024,
    );
    const raisedGrid = buildSubdividedGarmentGrid(
      upperRig,
      poseRaisedLeft,
      10,
      14,
    );
    const sleeveTipIdx = 6 * 11 + 0;
    assert.ok(
      raisedGrid.vertices[sleeveTipIdx]!.y < upperGrid.vertices[sleeveTipIdx]!.y - 40,
      'Expected raised upper-arm vector to lift sleeve vertices upward',
    );

    // Hem inertia: positive rightward sway velocity lags bottom hem left (-X) while collar stays anchored
    const swayingGrid = buildSubdividedGarmentGrid(upperRig, poseResting, 10, 14, {
      swayVelocityX: 18,
      timeSec: 0,
    });
    const stillGrid = buildSubdividedGarmentGrid(upperRig, poseResting, 10, 14, {
      swayVelocityX: 0,
      timeSec: 0,
    });
    const collarDeltaX = Math.abs(
      swayingGrid.vertices[5]!.x - stillGrid.vertices[5]!.x,
    );
    const hemDeltaX =
      swayingGrid.vertices[14 * 11 + 5]!.x - stillGrid.vertices[14 * 11 + 5]!.x;
    assert.ok(collarDeltaX < 1e-3, 'Collar row must stay anchored during sway');
    assert.ok(hemDeltaX < -8, `Expected negative hem lag on +X sway, got ${hemDeltaX}`);
  });

  it('selects optimal MediaRecorder MIME type in Safari MP4 -> VP9 -> VP8 -> WebM priority order', () => {
    const safari = pickBestRecorderMimeType(
      (mime) => mime === 'video/mp4;codecs=avc1.42E01E' || mime === 'video/mp4',
    );
    assert.deepEqual(safari, {
      mimeType: 'video/mp4;codecs=avc1.42E01E',
      extension: 'mp4',
    });

    const safariPlain = pickBestRecorderMimeType((mime) => mime === 'video/mp4');
    assert.deepEqual(safariPlain, {
      mimeType: 'video/mp4',
      extension: 'mp4',
    });

    const chromeVp9 = pickBestRecorderMimeType(
      (mime) => mime === 'video/webm;codecs=vp9' || mime === 'video/webm;codecs=vp8',
    );
    assert.deepEqual(chromeVp9, {
      mimeType: 'video/webm;codecs=vp9',
      extension: 'webm',
    });

    const chromeVp8 = pickBestRecorderMimeType(
      (mime) => mime === 'video/webm;codecs=vp8',
    );
    assert.deepEqual(chromeVp8, {
      mimeType: 'video/webm;codecs=vp8',
      extension: 'webm',
    });

    const none = pickBestRecorderMimeType(() => false);
    assert.equal(none, null);
  });

  it('computes single-source aspect-cover crop and remaps 16:9 / 4:3 / portrait landmarks without distortion', () => {
    // 1. 16:9 MacBook webcam (1280x720) -> 3:4 portrait canvas (768x1024)
    const crop169 = computeAspectCoverCrop(1280, 720, 768, 1024);
    assert.deepEqual(crop169, {
      cropX: 370,
      cropY: 0,
      cropW: 540,
      cropH: 720,
    });

    const pose169 = createSyntheticPose33({
      11: { x: 0.4, y: 0.3, z: -0.06, visibility: 0.96 },
      12: { x: 0.6, y: 0.3, z: 0.06, visibility: 0.94 },
    });
    const remapped169 = remapLandmarksForAspectCover(
      pose169,
      1280,
      720,
      768,
      1024,
    );

    const expectedScaleX = 1280 / 540;
    const rawShoulderSpan = pose169[12]!.x - pose169[11]!.x;
    const remappedShoulderSpan = remapped169[12]!.x - remapped169[11]!.x;
    assert.ok(
      Math.abs(remappedShoulderSpan - rawShoulderSpan * expectedScaleX) < 1e-6,
      `Expected shoulder span to expand by 1280/540, got ${remappedShoulderSpan}`,
    );
    // Center X stays centered, Y stays identical when cropY=0 & cropH=srcH
    assert.ok(Math.abs(remapped169[0]!.x - 0.5) < 1e-6);
    assert.ok(Math.abs(remapped169[11]!.y - 0.3) < 1e-6);
    // Z scales by srcW / cropW so 3D yaw angle atan2(dz, dx) is preserved exactly
    assert.ok(Math.abs(remapped169[11]!.z - -0.06 * expectedScaleX) < 1e-6);
    assert.equal(remapped169[11]!.visibility, 0.96);
    assert.equal(remapped169[12]!.visibility, 0.94);

    // Torso solver on remapped landmarks yields accurate expanded pixel width & identical yaw angle
    const rawTorso = computeTorsoTransformFromLandmarks(pose169, 768, 1024);
    const remappedTorso = computeTorsoTransformFromLandmarks(
      remapped169,
      768,
      1024,
    );
    assert.ok(
      Math.abs(remappedTorso.shoulderWidth - rawTorso.shoulderWidth * expectedScaleX) <
        1e-2,
    );
    assert.ok(Math.abs(remappedTorso.yawRad - rawTorso.yawRad) < 1e-4);

    // 2. 4:3 webcam (640x480) -> 3:4 portrait canvas (768x1024)
    const crop43 = computeAspectCoverCrop(640, 480, 768, 1024);
    assert.deepEqual(crop43, {
      cropX: 140,
      cropY: 0,
      cropW: 360,
      cropH: 480,
    });
    const remapped43 = remapLandmarksForAspectCover(pose169, 640, 480, 768, 1024);
    assert.ok(
      Math.abs(
        remapped43[12]!.x - remapped43[11]!.x - rawShoulderSpan * (640 / 360),
      ) < 1e-6,
    );

    // 3. Matching 3:4 portrait (768x1024) -> exact identity passthrough
    const cropPortrait = computeAspectCoverCrop(768, 1024, 768, 1024);
    assert.deepEqual(cropPortrait, {
      cropX: 0,
      cropY: 0,
      cropW: 768,
      cropH: 1024,
    });
    const remappedPortrait = remapLandmarksForAspectCover(
      pose169,
      768,
      1024,
      768,
      1024,
    );
    assert.ok(Math.abs(remappedPortrait[11]!.x - pose169[11]!.x) < 1e-6);
    assert.ok(Math.abs(remappedPortrait[11]!.y - pose169[11]!.y) < 1e-6);
    assert.ok(Math.abs(remappedPortrait[11]!.z - pose169[11]!.z) < 1e-6);

    // 4. Taller 9:16 portrait (720x1280) -> vertical aspect-cover crop
    const crop916 = computeAspectCoverCrop(720, 1280, 768, 1024);
    assert.deepEqual(crop916, {
      cropX: 0,
      cropY: 112,
      cropW: 720,
      cropH: 960,
    });
    const remapped916 = remapLandmarksForAspectCover(
      pose169,
      720,
      1280,
      768,
      1024,
    );
    assert.ok(Math.abs(remapped916[11]!.x - pose169[11]!.x) < 1e-6);
    assert.ok(
      Math.abs(remapped916[11]!.y - (pose169[11]!.y * 1280 - 112) / 960) < 1e-6,
    );
  });

  it('keys exterior studio-white border background via BFS while preserving interior white silk shirt pixels', () => {
    const w = 32;
    const h = 32;
    const rgba = new Uint8ClampedArray(w * h * 4);

    // Fill entire canvas with bright studio white (#FCFBF9) opaque pixels
    for (let i = 0; i < w * h; i += 1) {
      rgba[i * 4] = 252;
      rgba[i * 4 + 1] = 251;
      rgba[i * 4 + 2] = 249;
      rgba[i * 4 + 3] = 255;
    }

    // Paint a centered garment box [8..23, 6..25]:
    // 1px seam/shadow border (175, 165, 155) + pure white silk shirt interior (255, 254, 252)
    for (let y = 6; y <= 25; y += 1) {
      for (let x = 8; x <= 23; x += 1) {
        const off = (y * w + x) * 4;
        const onOutline = x === 8 || x === 23 || y === 6 || y === 25;
        if (onOutline) {
          rgba[off] = 175;
          rgba[off + 1] = 165;
          rgba[off + 2] = 155;
          rgba[off + 3] = 255;
        } else {
          // Pure white silk interior — MUST NOT be punched through!
          rgba[off] = 255;
          rgba[off + 1] = 254;
          rgba[off + 2] = 252;
          rgba[off + 3] = 255;
        }
      }
    }

    const keyed = keyBorderWhiteBackgroundRgba(rgba, w, h);
    assert.equal(keyed, true);

    // Corners & outer studio background must be fully transparent (alpha = 0)
    assert.equal(rgba[(0 * w + 0) * 4 + 3], 0);
    assert.equal(rgba[(3 * w + 3) * 4 + 3], 0);
    assert.equal(rgba[(31 * w + 31) * 4 + 3], 0);

    // Garment seam outline should be smoothly feathered (0 < alpha < 255)
    const outlineAlpha = rgba[(12 * w + 8) * 4 + 3]!;
    assert.ok(
      outlineAlpha > 0 && outlineAlpha < 255,
      `Expected smooth feathered outline alpha, got ${outlineAlpha}`,
    );

    // Interior white silk shirt core must stay 100% opaque (alpha === 255)!
    assert.equal(rgba[(15 * w + 15) * 4 + 3], 255);
    assert.equal(rgba[(12 * w + 16) * 4 + 3], 255);
    assert.equal(rgba[(20 * w + 12) * 4 + 3], 255);

    // Already-cutout RGBA image (<98% opaque) must NOT be re-keyed
    const alreadyCutout = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      alreadyCutout[i * 4] = 255;
      alreadyCutout[i * 4 + 1] = 255;
      alreadyCutout[i * 4 + 2] = 255;
      alreadyCutout[i * 4 + 3] = i < w * 4 ? 0 : 255;
    }
    assert.equal(keyBorderWhiteBackgroundRgba(alreadyCutout, w, h), false);

    // Dark outdoor/lifestyle border image must NOT be keyed
    const darkBg = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      darkBg[i * 4] = 40;
      darkBg[i * 4 + 1] = 35;
      darkBg[i * 4 + 2] = 30;
      darkBg[i * 4 + 3] = 255;
    }
    assert.equal(keyBorderWhiteBackgroundRgba(darkBg, w, h), false);

    // Completely blank all-white canvas must safely refuse to erase 100% of pixels
    const allWhite = new Uint8ClampedArray(w * h * 4).fill(255);
    assert.equal(keyBorderWhiteBackgroundRgba(allWhite, w, h), false);
    assert.equal(allWhite[3], 255);
  });

  it('normalizes garment luminanceMean consistently across 0..1, 0..255, undefined, and NaN inputs', () => {
    assert.equal(normalizeGarmentLuminanceMean(undefined), 155);
    assert.equal(normalizeGarmentLuminanceMean(Number.NaN), 155);
    assert.equal(normalizeGarmentLuminanceMean(Number.POSITIVE_INFINITY), 155);
    assert.equal(normalizeGarmentLuminanceMean(-12), 155);
    assert.equal(normalizeGarmentLuminanceMean(0), 0);
    assert.ok(Math.abs(normalizeGarmentLuminanceMean(0.5) - 127.5) < 1e-6);
    assert.ok(Math.abs(normalizeGarmentLuminanceMean(0.84) - 214.2) < 1e-6);
    assert.equal(normalizeGarmentLuminanceMean(1.0), 255);
    assert.equal(normalizeGarmentLuminanceMean(162), 162);
    assert.equal(normalizeGarmentLuminanceMean(310), 255);
  });

  it('starts MediaRecorder with 250ms timeslice, flushes via requestData() before stop(), and returns non-empty MP4 Blob', async () => {
    const originalMediaRecorder = globalThis.MediaRecorder;
    const callOrder: string[] = [];
    let capturedTimeslice: number | undefined;
    let trackStopped = false;

    class MockSafariMediaRecorder {
      public static isTypeSupported(mime: string): boolean {
        return mime === 'video/mp4;codecs=avc1.42E01E' || mime === 'video/mp4';
      }

      public state: 'inactive' | 'recording' | 'paused' = 'inactive';
      public mimeType: string;
      public ondataavailable: ((event: BlobEvent) => void) | null = null;
      public onstop: (() => void) | null = null;
      public onerror: (() => void) | null = null;

      constructor(_stream: MediaStream, opts?: MediaRecorderOptions) {
        this.mimeType = opts?.mimeType || 'video/mp4;codecs=avc1.42E01E';
      }

      public start(timeslice?: number): void {
        this.state = 'recording';
        capturedTimeslice = timeslice;
        callOrder.push(`start(${timeslice ?? 'none'})`);
      }

      public requestData(): void {
        callOrder.push('requestData');
        this.ondataavailable?.({
          data: new Blob([new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])], {
            type: this.mimeType,
          }),
        } as BlobEvent);
      }

      public stop(): void {
        callOrder.push('stop');
        this.state = 'inactive';
        queueMicrotask(() => {
          this.onstop?.();
        });
      }
    }

    try {
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
        MockSafariMediaRecorder;

      const fakeCanvas = {
        captureStream: () => ({
          getTracks: () => [
            {
              stop: () => {
                trackStopped = true;
              },
            },
          ],
        }),
      } as unknown as HTMLCanvasElement;

      const handle = createCanvasVideoRecorder(fakeCanvas, {
        fps: 30,
        maxDurationMs: 4000,
      });

      assert.equal(handle.mimeType, 'video/mp4;codecs=avc1.42E01E');
      assert.equal(handle.extension, 'mp4');

      handle.start();
      const recorded = await handle.stop();

      assert.equal(capturedTimeslice, 250);
      assert.deepEqual(callOrder, ['start(250)', 'requestData', 'stop']);
      assert.equal(recorded.extension, 'mp4');
      assert.equal(recorded.mimeType, 'video/mp4;codecs=avc1.42E01E');
      assert.ok(recorded.sizeBytes > 0, 'Expected non-empty flushed MP4 Blob');
      assert.equal(recorded.blob.size, recorded.sizeBytes);
      assert.equal(trackStopped, true);
    } finally {
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
        originalMediaRecorder;
    }
  });
});

describe('tryOnSynthesisClient — fetchLiveGarmentRig, fetchTryOnDepthMap & MPS capabilities', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setStoredSession(null);
  });

  afterEach(() => {
    setStoredSession(null);
    globalThis.fetch = originalFetch;
  });

  it('enforces privacyConsent and normalizes Z-ordered multi-layer rigs in fetchLiveGarmentRig', async () => {
    await assert.rejects(
      fetchLiveGarmentRig({
        garments: [createGarmentInput('shirt-01', 'upper')],
        privacyConsent: false,
      }),
      (err: unknown) =>
        err instanceof TryOnSynthesisError &&
        err.code === 'PRIVACY_CONSENT_REQUIRED',
    );

    let capturedUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            ok: true,
            engine: 'SELF_HOSTED_COREML_RIG',
            latencyMs: 68,
            zeroPiiRamOnly: true,
            // Deliberately unsorted zOrder to verify ascending client sort
            layers: [
              {
                productId: 'coat-01',
                slot: 'outerwear',
                zOrder: 4,
                sleeveStyle: 'long_sleeve',
                garmentRgbaDataUrl: 'data:image/png;base64,AAA=',
                meshGrid: { cols: 10, rows: 14 },
                luminanceMean: 140,
                anchorRig: {
                  shoulderLeft: { x: 0.24, y: 0.15 },
                  shoulderRight: { x: 0.76, y: 0.15 },
                  hipLeft: { x: 0.28, y: 0.9 },
                  hipRight: { x: 0.72, y: 0.9 },
                  neckCenter: { x: 0.5, y: 0.1 },
                  sleeveLeftTip: { x: 0.08, y: 0.72 },
                  sleeveRightTip: { x: 0.92, y: 0.72 },
                  garmentBounds: { x0: 0.08, y0: 0.06, x1: 0.92, y1: 0.94 },
                },
              },
              {
                productId: 'pants-01',
                slot: 'lower',
                zOrder: 1,
                sleeveStyle: 'sleeveless',
                garmentRgbaDataUrl: 'data:image/png;base64,BBB=',
                meshGrid: { cols: 10, rows: 14 },
                luminanceMean: 0.72,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const res = await fetchLiveGarmentRig({
      garments: [
        createGarmentInput('coat-01', 'outerwear'),
        createGarmentInput('pants-01', 'lower'),
      ],
      privacyConsent: true,
    });

    assert.ok(capturedUrl.includes('/bff/v1/storefront/tryon/live-garment-rig'));
    assert.equal(res.ok, true);
    assert.equal(res.engine, 'SELF_HOSTED_COREML_RIG');
    assert.equal(res.zeroPiiRamOnly, true);
    assert.equal(res.layers.length, 2);
    assert.equal(res.layers[0]!.slot, 'lower');
    assert.equal(res.layers[0]!.zOrder, 1);
    assert.ok(Math.abs(res.layers[0]!.luminanceMean - 0.72 * 255) < 1e-4);
    assert.equal(res.layers[1]!.slot, 'outerwear');
    assert.equal(res.layers[1]!.zOrder, 4);
    assert.equal(res.layers[1]!.luminanceMean, 140);
    assert.equal(res.primaryRig?.slot, 'lower');
  });

  it('fetches and validates 3D Depth-Anything-V2 depth map + cloth mask in fetchTryOnDepthMap', async () => {
    await assert.rejects(
      fetchTryOnDepthMap({
        imageDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
        privacyConsent: false,
      }),
      (err: unknown) =>
        err instanceof TryOnSynthesisError &&
        err.code === 'PRIVACY_CONSENT_REQUIRED',
    );

    let capturedUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            ok: true,
            depthMapDataUrl: 'data:image/png;base64,DEPTH_PNG_BASE64',
            clothMaskDataUrl: 'data:image/png;base64,CLOTH_MASK_BASE64',
            personMaskDataUrl: 'data:image/png;base64,PERSON_MASK_BASE64',
            width: 384,
            height: 512,
            depthBackend: 'depth_anything_v2_onnx',
            latencyMs: 145,
            zeroPiiRamOnly: true,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const depth = await fetchTryOnDepthMap({
      imageDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
      clothType: 'upper',
      privacyConsent: true,
    });

    assert.ok(capturedUrl.includes('/bff/v1/storefront/tryon/depth-map'));
    assert.equal(depth.ok, true);
    assert.equal(depth.width, 384);
    assert.equal(depth.height, 512);
    assert.equal(depth.depthBackend, 'depth_anything_v2_onnx');
    assert.equal(depth.zeroPiiRamOnly, true);
    assert.ok(depth.depthMapDataUrl.startsWith('data:image/png;base64,'));
    assert.ok(depth.clothMaskDataUrl.startsWith('data:image/png;base64,'));
    assert.ok(depth.personMaskDataUrl.startsWith('data:image/png;base64,'));

    // Rejects invalid non-image output
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            ok: true,
            depthMapDataUrl: 'https://evil.example/depth.png',
            clothMaskDataUrl: 'data:image/png;base64,OK',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    await assert.rejects(
      fetchTryOnDepthMap({
        imageDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
        privacyConsent: true,
      }),
      (err: unknown) =>
        err instanceof TryOnSynthesisError &&
        err.code === 'DEPTH_MAP_INVALID_OUTPUT',
    );
  });

  it('hydrates smoothLiveMirror60Fps, depth3dVideoReady, and deviceBackend in fetchTryOnCapabilities', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            activeTier: 'TIER1_ZEROGPU_FREE',
            realtimeVideoAvailable: false,
            hdImageVtonAvailable: true,
            activeProviders: ['local_catvton'],
            requiresPrivacyConsent: true,
            securityShieldsActive: ['StrictAutoPurge15Min'],
            localWorkerOnline: true,
            weightsReady: true,
            smoothLiveMirror60Fps: true,
            depth3dVideoReady: true,
            deviceBackend: 'mps',
            gpuName: 'Apple Silicon MPS (arm64 Unified Memory)',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const caps = await fetchTryOnCapabilities(undefined, { force: true });
    assert.equal(caps.smoothLiveMirror60Fps, true);
    assert.equal(caps.depth3dVideoReady, true);
    assert.equal(caps.deviceBackend, 'mps');
    assert.equal(caps.localWorkerOnline, true);
    assert.equal(caps.weightsReady, true);
  });
});

describe('Zero-3P offline mirror routing, Safari HUD performance, One-Euro calibration & Volumetric 3D garment geometry', () => {
  it('enforces offline local-only MediaPipe loader, smooth-first routing/fallbacks, currentTime guard, blur-free live HUD, and 3D mirror UI controls', () => {
    const storefrontRoot = path.resolve(process.cwd());
    const mirrorSrc = fs.readFileSync(
      path.join(
        storefrontRoot,
        'src/features/virtual-tryon/LiveVideoMirrorSlot.tsx',
      ),
      'utf8',
    );
    const modalSrc = fs.readFileSync(
      path.join(
        storefrontRoot,
        'src/features/virtual-tryon/VirtualTryOnModal.tsx',
      ),
      'utf8',
    );
    const loaderSrc = fs.readFileSync(
      path.join(
        storefrontRoot,
        'src/features/virtual-tryon/lib/poseLandmarkerLoader.ts',
      ),
      'utf8',
    );
    const cameraSrc = fs.readFileSync(
      path.join(
        storefrontRoot,
        'src/features/virtual-tryon/SmartMirrorCamera.tsx',
      ),
      'utf8',
    );

    // 0. Legacy flat 2D webglLiveGarmentRenderer.ts must be deleted from disk
    assert.equal(
      fs.existsSync(
        path.join(
          storefrontRoot,
          'src/features/virtual-tryon/vton/webglLiveGarmentRenderer.ts',
        ),
      ),
      false,
      'Legacy flat 2D webglLiveGarmentRenderer.ts must no longer exist on disk',
    );

    // 1. 100% local-only poseLandmarkerLoader (zero CDN URLs, GPU -> CPU fallback)
    assert.equal(/jsdelivr|googleapis/i.test(loaderSrc), false);
    assert.ok(loaderSrc.includes("'/models/wasm'"));
    assert.ok(loaderSrc.includes("'/models/pose_landmarker_lite.task'"));
    assert.ok(loaderSrc.includes("'GPU'") && loaderSrc.includes("'CPU'"));
    assert.equal(/jsdelivr|googleapis/i.test(mirrorSrc), false);
    assert.equal(/jsdelivr|googleapis/i.test(cameraSrc), false);
    assert.ok(cameraSrc.includes("from './lib/poseLandmarkerLoader'"));
    assert.ok(cameraSrc.includes('detectForVideo(probeCanvas, detectTs)'));

    // 2. smoothLiveAvailable is decoupled from !streamAvailable & preferSmoothLocalFirst routes local-first
    assert.match(
      mirrorSrc,
      /const smoothLiveAvailable = Boolean\(\s*canUseLocalCpuLive && capabilities\?\.smoothLiveMirror60Fps !== false,?\s*\);/,
    );
    assert.match(
      mirrorSrc,
      /const preferSmoothLocalFirst = Boolean\(\s*smoothLiveAvailable && \(capabilities\?\.selfHostedOnly \|\| !streamAvailable\),?\s*\);/,
    );

    // 3. All Cloud WebRTC fallback catches prefer handleStartSmoothLiveMirror()
    const cloudFnStart = mirrorSrc.indexOf('const handleStartCloudWebRtcStream');
    const cloudFnEnd = mirrorSrc.indexOf('const handleHotSwapClick');
    assert.ok(cloudFnStart > 0 && cloudFnEnd > cloudFnStart);
    const cloudFnBody = mirrorSrc.slice(cloudFnStart, cloudFnEnd);
    assert.ok(
      cloudFnBody.includes('smoothLiveAvailable') &&
        cloudFnBody.includes('handleStartSmoothLiveMirror()'),
      'Cloud WebRTC fallback path must prefer handleStartSmoothLiveMirror() when smoothLiveAvailable is true',
    );
    assert.equal(
      /void handleStartLocalCpuLiveMirror\(\);/.test(cloudFnBody),
      false,
      'Cloud WebRTC fallback catches must not unconditionally bypass handleStartSmoothLiveMirror()',
    );

    // 4. videoEl.currentTime guard + worldLandmarks + fitMode passed in live smooth loop
    assert.ok(
      mirrorSrc.includes('videoEl.currentTime !== lastPoseVideoTime'),
      'Smooth RAF loop must guard pose inference with videoEl.currentTime',
    );
    assert.ok(
      mirrorSrc.includes('poseRes.worldLandmarks?.[0] ?? null') &&
        mirrorSrc.includes('fitMode: fitModeRef.current') &&
        mirrorSrc.includes('worldLandmarks:'),
      'Smooth RAF loop must forward worldLandmarks and fitModeRef.current into renderToCanvas',
    );

    // 5. No backdrop-blur-* on active streaming / isSmoothLive HUD overlays & Zero-HUD while recording
    const phaseAStart = mirrorSrc.indexOf('PHASE A: Live / Connecting HUD');
    const phaseBStart = mirrorSrc.indexOf('PHASE B: Cloud Provider Setup Guide');
    assert.ok(phaseAStart > 0 && phaseBStart > phaseAStart);
    const phaseAHud = mirrorSrc.slice(phaseAStart, phaseBStart);
    assert.equal(
      phaseAHud.includes('backdrop-blur-'),
      false,
      'Live smooth HUD overlays must not use backdrop-blur-* (stalls Safari 60 FPS WebGL2 compositor)',
    );
    assert.ok(
      phaseAHud.includes('smoothRecording ? null :'),
      'All floating HUD pills inside 3:4 mirror viewport must hide while smoothRecording is true',
    );
    assert.equal(
      phaseAHud.includes('Hot-Swap · Kéo thả ảnh'),
      false,
      'Bulky bottom Hot-Swap rail must be moved outside the 3:4 mirror stage container',
    );
    assert.ok(
      mirrorSrc.includes('data-testid="live-mirror-external-dock"'),
      'External control dock must render below the 3:4 mirror viewport',
    );

    // 6. Full-screen AnywearSilhouetteGate must NOT render over active live streams
    assert.equal(
      mirrorSrc.includes('<AnywearSilhouetteGate'),
      false,
      'LiveVideoMirrorSlot must not overlay full-screen AnywearSilhouetteGate over active live streams',
    );
    assert.ok(
      mirrorSrc.includes('isActiveLiveStream && poseTooClose'),
      'Active live streams should render a compact non-blocking too-close pill instead',
    );

    // 7. Bug #1 source fix in VirtualTryOnModal + model3dUrl + Fit presets + 2.5s stillness Auto-HD (default OFF) + 5s/10s/15s recording
    assert.ok(
      modalSrc.includes("customMeta?.garmentRgbaDataUrl?.startsWith('data:image/')") &&
        modalSrc.includes('model3dUrl: product.model3dUrl ?? null'),
      'VirtualTryOnModal must only set garmentRgbaDataUrl for data:image/ URLs and propagate model3dUrl',
    );
    assert.equal(
      modalSrc.includes('customMeta?.garmentRgbaDataUrl ||\n        variant?.tryonFlatPreviewUrl'),
      false,
      'VirtualTryOnModal must never put catalog HTTP/storage URLs into garmentRgbaDataUrl',
    );
    assert.ok(
      mirrorSrc.includes("{ id: 'slim', label: 'Ôm' }") &&
        mirrorSrc.includes("{ id: 'regular', label: 'Vừa' }") &&
        mirrorSrc.includes("{ id: 'relaxed', label: 'Rộng' }"),
      'LiveVideoMirrorSlot must expose 1-click Ôm / Vừa / Rộng fit presets',
    );
    assert.ok(
      mirrorSrc.includes('const [autoHdOnStillness, setAutoHdOnStillness] = useState<boolean>(false)') &&
        mirrorSrc.includes('const AUTO_HD_STILLNESS_MS = 2500') &&
        mirrorSrc.includes('const AUTO_HD_DISPLACEMENT_MAX = 0.008') &&
        mirrorSrc.includes('Tự dệt HD 2,5s'),
      'LiveVideoMirrorSlot must expose optional 2500ms (<0.008) stillness Auto-HD toggle defaulted to OFF',
    );
    assert.ok(
      mirrorSrc.includes('const RECORD_DURATION_OPTIONS = [5, 10, 15] as const') &&
        mirrorSrc.includes('recordDurationSec * 1000'),
      'LiveVideoMirrorSlot must support 5s / 10s / 15s canvas video recording durations',
    );
  });

  it('recalibrated PoseLandmarkSmoother (1.8 / 6.5 / 1.5) tracks [0..1] steps within <=4 frames and attenuates stationary jitter by >60%', () => {
    const smoother = new PoseLandmarkSmoother({
      minCutoff: 1.8,
      beta: 6.5,
      dCutoff: 1.5,
    });

    // Establish baseline at x = 0.35
    const basePose = createSyntheticPose33({ 11: { x: 0.35, y: 0.3 } });
    const first = smoother.smooth(basePose, 0);
    assert.equal(first[11]!.x, 0.35);

    // Step jump +0.30 in normalized [0..1] space at 60 FPS (16.6667ms/frame)
    const steppedPose = createSyntheticPose33({ 11: { x: 0.65, y: 0.3 } });
    let after4FramesX = 0.35;
    for (let f = 1; f <= 4; f += 1) {
      after4FramesX = smoother.smooth(steppedPose, f * 16.6667)[11]!.x;
    }
    const stepProgress = (after4FramesX - 0.35) / 0.3;
    assert.ok(
      stepProgress >= 0.85,
      `Expected >=85% step convergence within 4 frames, got ${(stepProgress * 100).toFixed(1)}%`,
    );

    // Stationary jitter test with fresh smoother instance
    const jitterSmoother = new PoseLandmarkSmoother({
      minCutoff: 1.8,
      beta: 6.5,
      dCutoff: 1.5,
    });
    jitterSmoother.smooth(createSyntheticPose33({ 11: { x: 0.5 } }), 0);

    const rawErrs: number[] = [];
    const filtErrs: number[] = [];
    for (let i = 1; i <= 40; i += 1) {
      const jitter = i % 2 === 0 ? 0.008 : -0.008;
      const rawX = 0.5 + jitter;
      const outX = jitterSmoother.smooth(
        createSyntheticPose33({ 11: { x: rawX } }),
        i * 16.6667,
      )[11]!.x;
      if (i > 10) {
        rawErrs.push(Math.abs(rawX - 0.5));
        filtErrs.push(Math.abs(outX - 0.5));
      }
    }
    const meanRaw = rawErrs.reduce((a, b) => a + b, 0) / rawErrs.length;
    const meanFilt = filtErrs.reduce((a, b) => a + b, 0) / filtErrs.length;
    assert.ok(
      meanFilt < meanRaw * 0.4,
      `Expected >60% stationary jitter attenuation, got raw=${meanRaw.toFixed(5)} vs filtered=${meanFilt.toFixed(5)}`,
    );
  });

  it('extracts exact tight collar, narrow bodice shoulder, and wider flared skirt spans via scanGarmentAlphaProfileFromRgba on a 128x170 dress with 68% transparent margins', () => {
    const w = 128;
    const h = 170;
    const rgba = new Uint8ClampedArray(w * h * 4);
    let opaqueCount = 0;

    // Paint tall narrow dress: y in [17..152], top bodice x in [0.38..0.62], lower skirt x in [0.25..0.75]
    const yStart = 17;
    const yEnd = 152;
    for (let y = yStart; y <= yEnd; y += 1) {
      const t = (y - yStart) / (yEnd - yStart);
      const normX0 = t < 0.42 ? 0.38 : 0.38 - ((t - 0.42) / 0.58) * 0.13;
      const normX1 = t < 0.42 ? 0.62 : 0.62 + ((t - 0.42) / 0.58) * 0.13;
      const px0 = Math.round(normX0 * (w - 1));
      const px1 = Math.round(normX1 * (w - 1));
      for (let x = px0; x <= px1; x += 1) {
        const off = (y * w + x) * 4;
        rgba[off] = 228;
        rgba[off + 1] = 198;
        rgba[off + 2] = 148;
        rgba[off + 3] = 255;
        opaqueCount += 1;
      }
    }

    const transparentRatio = 1 - opaqueCount / (w * h);
    assert.ok(
      transparentRatio >= 0.65,
      `Expected ~68% transparent margins, got ${(transparentRatio * 100).toFixed(1)}%`,
    );

    const profile = scanGarmentAlphaProfileFromRgba(rgba, w, h);
    assert.ok(Math.abs(profile.bounds.y0 - yStart / h) < 0.025);
    assert.ok(Math.abs(profile.bounds.y1 - yEnd / h) < 0.025);
    assert.ok(
      profile.collarY >= profile.bounds.y0 - 0.01 &&
        profile.collarY <= profile.bounds.y0 + 0.08,
      `Expected tight collarY near top of opaque bodice, got ${profile.collarY}`,
    );
    assert.ok(
      Math.abs(profile.shoulderX0 - 0.38) < 0.035 &&
        Math.abs(profile.shoulderX1 - 0.62) < 0.035,
      `Expected tight bodice shoulder span ~[0.38, 0.62], got [${profile.shoulderX0.toFixed(3)}, ${profile.shoulderX1.toFixed(3)}]`,
    );
    assert.ok(
      Math.abs(profile.hemX0 - 0.25) < 0.04 &&
        Math.abs(profile.hemX1 - 0.75) < 0.04,
      `Expected wider skirt hem span ~[0.25, 0.75], got [${profile.hemX0.toFixed(3)}, ${profile.hemX1.toFixed(3)}]`,
    );
    assert.ok(
      profile.hemX1 - profile.hemX0 > profile.shoulderX1 - profile.shoulderX0 + 0.18,
    );
  });

  it('builds true volumetric 3D garment geometry with Z-depth >30px, full-shoulder narrow-dress mapping, chest stability with raised forearms, 3-layer Z-separation, and fitMode scaling', () => {
    const canvasW = 576;
    const canvasH = 768;
    const poseResting = computeTorsoTransformFromLandmarks(
      createSyntheticPose33(),
      canvasW,
      canvasH,
    );

    const measureMesh = (mesh: ReturnType<typeof buildVolumetric3DGarmentGeometry>) => {
      const vCount = mesh.positions.length / 3;
      assert.ok(vCount > 50 && mesh.normals.length === mesh.positions.length);
      assert.equal(mesh.uvs.length, vCount * 2);
      assert.ok(mesh.indices.length >= mesh.cols * mesh.rows * 6);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      let sumZ = 0;
      let curvedNormals = 0;
      for (let i = 0; i < vCount; i += 1) {
        const x = mesh.positions[i * 3]!;
        const y = mesh.positions[i * 3 + 1]!;
        const z = mesh.positions[i * 3 + 2]!;
        const nx = mesh.normals[i * 3]!;
        const ny = mesh.normals[i * 3 + 1]!;
        const nz = mesh.normals[i * 3 + 2]!;
        assert.ok(
          Number.isFinite(x) &&
            Number.isFinite(y) &&
            Number.isFinite(z) &&
            Number.isFinite(nx) &&
            Number.isFinite(ny) &&
            Number.isFinite(nz),
        );
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
        sumZ += z;
        if (Math.abs(nx) > 0.18) curvedNormals += 1;
      }
      return {
        minX,
        maxX,
        minY,
        maxY,
        minZ,
        maxZ,
        width: maxX - minX,
        depthZ: maxZ - minZ,
        meanZ: sumZ / vCount,
        curvedNormals,
      };
    };

    // (a) Real 3D Z depth (maxZ - minZ > 30 px) and curved non-flat 3D normals
    const upperRig = createSampleRig('upper', 'short_sleeve');
    const upperMesh = buildVolumetric3DGarmentGeometry(upperRig, poseResting);
    const upperStats = measureMesh(upperMesh);
    assert.ok(
      upperStats.depthZ > 30,
      `Expected volumetric 3D Z depth > 30px, got ${upperStats.depthZ.toFixed(2)}px`,
    );
    assert.ok(
      upperStats.curvedNormals >= 16,
      `Expected curved side-rib 3D normals, got ${upperStats.curvedNormals}`,
    );

    // (b) Narrow-bodice dress (68% transparent margins) spans full shoulder width without +80px collar drop
    const w = 128;
    const h = 170;
    const dressRgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 17; y <= 152; y += 1) {
      const t = (y - 17) / 135;
      const x0 = Math.round((t < 0.42 ? 0.38 : 0.25) * (w - 1));
      const x1 = Math.round((t < 0.42 ? 0.62 : 0.75) * (w - 1));
      for (let x = x0; x <= x1; x += 1) {
        const off = (y * w + x) * 4;
        dressRgba[off] = 230;
        dressRgba[off + 1] = 200;
        dressRgba[off + 2] = 150;
        dressRgba[off + 3] = 255;
      }
    }
    const narrowProfile = scanGarmentAlphaProfileFromRgba(dressRgba, w, h);
    const dressMesh = buildVolumetric3DGarmentGeometry(
      createSampleRig('onePiece', 'sleeveless'),
      poseResting,
      { alphaProfile: narrowProfile },
    );
    const dressStats = measureMesh(dressMesh);
    assert.ok(
      dressStats.minY <= poseResting.shoulderCenter.y + 28,
      `Expected collar anchored near shoulders (<= ${poseResting.shoulderCenter.y + 28}), got minY=${dressStats.minY.toFixed(1)}`,
    );
    const shRow = Math.round(0.13 * dressMesh.rows);
    const midCol = Math.floor(dressMesh.cols / 2);
    const strideCols = dressMesh.cols + 1;
    const topCollarRowY = dressMesh.positions[(0 * strideCols + midCol) * 3 + 1]!;
    const shoulderRowY =
      dressMesh.positions[(shRow * strideCols + midCol) * 3 + 1]!;
    assert.ok(
      topCollarRowY < poseResting.shoulderCenter.y,
      `Expected collar top row r=0 (${topCollarRowY.toFixed(1)}) above shoulderCenter.y (${poseResting.shoulderCenter.y.toFixed(1)})`,
    );
    assert.ok(
      Math.abs(shoulderRowY - poseResting.shoulderCenter.y) <= 14,
      `Expected shoulder row r=${shRow} (${shoulderRowY.toFixed(1)}) within ±14px of shoulderCenter.y (${poseResting.shoulderCenter.y.toFixed(1)})`,
    );
    let shoulderBandMinX = Infinity;
    let shoulderBandMaxX = -Infinity;
    for (let i = 0; i < dressMesh.positions.length / 3; i += 1) {
      const vx = dressMesh.positions[i * 3]!;
      const vy = dressMesh.positions[i * 3 + 1]!;
      if (
        vy >= poseResting.shoulderCenter.y - 25 &&
        vy <= poseResting.shoulderCenter.y + 65
      ) {
        shoulderBandMinX = Math.min(shoulderBandMinX, vx);
        shoulderBandMaxX = Math.max(shoulderBandMaxX, vx);
      }
    }
    assert.ok(
      shoulderBandMaxX - shoulderBandMinX >= poseResting.shoulderWidth * 0.9,
      `Expected narrow-bodice dress to span full user shoulder width (${poseResting.shoulderWidth.toFixed(1)}px), got ${(shoulderBandMaxX - shoulderBandMinX).toFixed(1)}px`,
    );

    // (c) Raising forearms in front of chest (holding phone) does NOT collapse torso chest width
    const posePhoneInFront = computeTorsoTransformFromLandmarks(
      createSyntheticPose33({
        13: { x: 0.41, y: 0.46, z: -0.08 },
        14: { x: 0.59, y: 0.46, z: -0.08 },
        15: { x: 0.47, y: 0.4, z: -0.22 },
        16: { x: 0.53, y: 0.4, z: -0.22 },
      }),
      canvasW,
      canvasH,
    );
    const raisedForearmsMesh = buildVolumetric3DGarmentGeometry(
      upperRig,
      posePhoneInFront,
    );
    let chestMinX = Infinity;
    let chestMaxX = -Infinity;
    for (let i = 0; i < raisedForearmsMesh.positions.length / 3; i += 1) {
      const vx = raisedForearmsMesh.positions[i * 3]!;
      const vy = raisedForearmsMesh.positions[i * 3 + 1]!;
      if (
        vy >= posePhoneInFront.shoulderCenter.y &&
        vy <= posePhoneInFront.shoulderCenter.y + 115
      ) {
        chestMinX = Math.min(chestMinX, vx);
        chestMaxX = Math.max(chestMaxX, vx);
      }
    }
    assert.ok(
      chestMaxX - chestMinX >= posePhoneInFront.shoulderWidth * 0.92,
      `Expected torso chest width (${(chestMaxX - chestMinX).toFixed(1)}px) not to collapse below shoulder width (${posePhoneInFront.shoulderWidth.toFixed(1)}px) when forearms cross chest`,
    );

    // (d) 3-layer Z-separation: outerwear mean Z > upper mean Z > lower mean Z
    const lowerStats = measureMesh(
      buildVolumetric3DGarmentGeometry(
        createSampleRig('lower', 'sleeveless'),
        poseResting,
      ),
    );
    const outerStats = measureMesh(
      buildVolumetric3DGarmentGeometry(
        createSampleRig('outerwear', 'long_sleeve'),
        poseResting,
      ),
    );
    assert.ok(
      outerStats.meanZ > upperStats.meanZ && upperStats.meanZ > lowerStats.meanZ,
      `Expected 3-layer Z order outerwear (${outerStats.meanZ.toFixed(2)}) > upper (${upperStats.meanZ.toFixed(2)}) > lower (${lowerStats.meanZ.toFixed(2)})`,
    );

    // (e) fitMode scaling: relaxed width > regular width > slim width
    const slimStats = measureMesh(
      buildVolumetric3DGarmentGeometry(upperRig, poseResting, { fitMode: 'slim' }),
    );
    const regularStats = measureMesh(
      buildVolumetric3DGarmentGeometry(upperRig, poseResting, {
        fitMode: 'regular',
      }),
    );
    const relaxedStats = measureMesh(
      buildVolumetric3DGarmentGeometry(upperRig, poseResting, {
        fitMode: 'relaxed',
      }),
    );
    assert.ok(
      relaxedStats.width > regularStats.width &&
        regularStats.width > slimStats.width,
      `Expected fitMode width scaling relaxed (${relaxedStats.width.toFixed(1)}) > regular (${regularStats.width.toFixed(1)}) > slim (${slimStats.width.toFixed(1)})`,
    );
  });
});

describe('ThreeLiveGarmentRenderer camera picture', () => {
  it('uses a video texture: a plain one has no size for <video> and paints the mirror black', () => {
    const engineSrc = fs.readFileSync(
      path.resolve('src/features/virtual-tryon/vton/threeLiveGarmentEngine.ts'),
      'utf8',
    );
    assert.match(engineSrc, /new THREE\.VideoTexture\(/);
    assert.doesNotMatch(engineSrc, /sourceTex\.colorSpace/);
  });
});

describe('3D garment arm bones', () => {
  // Same joints as the models exported by scripts/blender/build-avatar-and-templates.py, in meters
  const SHOULDER = [0.195, 1.392] as const;
  const ELBOW = [0.274, 1.15] as const;
  const WRIST = [0.318, 0.905] as const;

  function createRiggedModel(): THREE.Object3D {
    const root = new THREE.Group();
    const hips = new THREE.Bone();
    hips.name = 'Hips';
    hips.position.set(0, 0.925, 0);
    root.add(hips);
    for (const [prefix, side] of [
      ['Left', 1],
      ['Right', -1],
    ] as const) {
      let parent: THREE.Object3D = hips;
      const joints = [SHOULDER, ELBOW, WRIST].map(([x, y]) => new THREE.Vector3(side * x, y, 0));
      ['Arm', 'ForeArm', 'Hand'].forEach((part, i) => {
        const bone = new THREE.Bone();
        bone.name = prefix + part;
        root.updateMatrixWorld(true);
        bone.position.copy(parent.worldToLocal(joints[i]!.clone()));
        const next = joints[i + 1];
        if (next) {
          const along = next.clone().sub(joints[i]!).normalize();
          const worldQuat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), along);
          bone.quaternion.copy(parent.getWorldQuaternion(new THREE.Quaternion()).invert()).multiply(worldQuat);
        }
        parent.add(bone);
        parent = bone;
      });
    }
    root.updateMatrixWorld(true);
    return root;
  }

  it('reads the joints, and ignores a model without them', () => {
    const rig = readGarmentArmRig(createRiggedModel());
    assert.ok(rig);
    assert.equal(rig.left.length, 2);
    assert.ok(Math.abs(rig.left[0]!.tip.length() - Math.hypot(0.079, 0.242)) < 1e-6);
    assert.ok(rig.shoulderCenter.y > SHOULDER[1] && rig.shoulderWidth < 2 * SHOULDER[0]);

    const broken = createRiggedModel();
    broken.getObjectByName('RightHand')!.removeFromParent();
    assert.equal(readGarmentArmRig(broken), null);
  });

  it('puts the sleeve elbow and wrist on the customer in every pose, even on a leaning, turned body', () => {
    const root = createRiggedModel();
    const rig = readGarmentArmRig(root)!;
    root.position.copy(rig.shoulderCenter).negate();
    const pivot = new THREE.Group();
    pivot.add(root);
    pivot.position.set(384, -350, 3);
    pivot.scale.set(560, 600, 560);
    pivot.rotation.set(0.1, -0.15, 0.08, 'YXZ');
    pivot.updateMatrixWorld(true);

    const at = (name: string) => root.getObjectByName(name)!.getWorldPosition(new THREE.Vector3());
    const poses: Record<string, [number, number, number][]> = {
      'arms down': [[35, 140, 0.05], [15, 145, -0.05]],
      'hands on hips': [[95, 95, 0.05], [-90, 95, -0.05]],
      'arms raised': [[75, -115, 0], [5, -140, 0]],
      'hand near the camera': [[40, 125, -0.1], [-45, -40, -0.6]],
    };
    for (const [pose, [upper, fore]] of Object.entries(poses)) {
      for (const [side, prefix, arm] of [
        [1, 'Left', rig.left],
        [-1, 'Right', rig.right],
      ] as const) {
        const start = at(`${prefix}Arm`);
        const shoulder = { x: start.x, y: -start.y, z: 0 };
        const elbow = { x: shoulder.x + side * upper![0], y: shoulder.y + upper![1], z: upper![2] };
        const wrist = { x: elbow.x + side * fore![0], y: elbow.y + fore![1], z: fore![2] };
        aimGarmentArm(pivot, arm, [shoulder, elbow, wrist]);
        for (const [joint, target] of [['ForeArm', elbow], ['Hand', wrist]] as const) {
          const got = at(prefix + joint);
          const off = Math.hypot(got.x - target.x, -got.y - target.y);
          assert.ok(off < 0.5, `${pose}: ${prefix}${joint} is ${off.toFixed(1)}px away`);
        }
        if (pose === 'hand near the camera') {
          assert.ok(at(`${prefix}Hand`).z > at(`${prefix}ForeArm`).z + 60, 'forearm must reach forward');
        }
      }
    }
  });
});
