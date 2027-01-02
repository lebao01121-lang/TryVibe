import * as THREE from 'three';
import { getGltfLoader } from '@/lib/gltf-loader';
import { clamp, lerp } from '@atelier/contracts';
import { disposeObject3D, type DisposableObject3D } from '@atelier/motion-kit';
import { CANONICAL_MALE_AVATAR_GLB_URL } from '@/lib/media-url';
import type { RawPoseLandmarkLike } from './oneEuroFilter';
import type {
  GarmentSleeveStyle,
  NormalizedGarmentBounds,
  NormalizedPoseLandmark,
  TryOnGarmentSlot,
} from './types';
import {
  LiveGarmentMeshRenderer,
  SLOT_Z_ORDER,
  computeAspectCoverCrop,
  computeTorsoTransformFromLandmarks,
  normalizeGarmentLuminanceMean,
  prepareGarmentTextureSource,
  remapLandmarksForAspectCover,
  resolveGarmentFitScale,
  sampleAmbientRgbFromCanvas,
  type GarmentAlphaProfile,
  type GarmentMeshGridDynamics,
  type LiveGarmentFitMode,
  type LiveGarmentRigLayerLike,
  type RenderLiveFrameOptions,
  type TorsoTransformMetrics,
} from './liveGarmentMeshRenderer';

export interface LiveMirrorCanvasRenderer {
  readonly backend: 'three3d' | 'canvas2d';
  renderToCanvas(
    videoEl: HTMLVideoElement,
    landmarks: ReadonlyArray<NormalizedPoseLandmark> | null | undefined,
    layers: ReadonlyArray<LiveGarmentRigLayerLike>,
    opts?: RenderLiveFrameOptions,
  ): TorsoTransformMetrics | null;
  dispose(): void;
}

export interface Volumetric3DGarmentMeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
  cols: number;
  rows: number;
}

const VOLUMETRIC_COLS = 16;
const VOLUMETRIC_ROWS = 20;
const CAMERA_FOV_DEG = 34;
const MAX_TEXTURE_LRU = 16;
const MAX_GLB_LRU = 12;

const FALLBACK_BOUNDS: NormalizedGarmentBounds = {
  x0: 0.08,
  y0: 0.06,
  x1: 0.92,
  y1: 0.94,
};

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (Math.abs(edge1 - edge0) < 1e-6) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function resolveTorso3DAngles(
  pose: TorsoTransformMetrics,
  worldLandmarks?: ReadonlyArray<NormalizedPoseLandmark | RawPoseLandmarkLike> | null,
): { yawRad: number; pitchRad: number } {
  let yawRad = pose.yawRad;
  let pitchRad = clamp(
    ((pose.hipLeft.z + pose.hipRight.z) * 0.5 - pose.chestPlaneZ) * 0.85,
    -0.32,
    0.32,
  );

  if (!worldLandmarks || worldLandmarks.length < 25) {
    return { yawRad, pitchRad };
  }

  const w11 = worldLandmarks[11];
  const w12 = worldLandmarks[12];
  const w23 = worldLandmarks[23];
  const w24 = worldLandmarks[24];

  if (
    w11 &&
    w12 &&
    Number.isFinite(w11.x) &&
    Number.isFinite(w12.x) &&
    typeof w11.z === 'number' &&
    Number.isFinite(w11.z) &&
    typeof w12.z === 'number' &&
    Number.isFinite(w12.z) &&
    (w11.visibility ?? 0.8) >= 0.35 &&
    (w12.visibility ?? 0.8) >= 0.35
  ) {
    const dxMetric = Math.max(0.14, Math.abs(w12.x - w11.x));
    const dzMetric = Math.abs(w11.z - w12.z);
    const metricMag = Math.atan2(dzMetric, dxMetric);
    const poseDz = pose.shoulderLeft.z - pose.shoulderRight.z;
    const sign =
      Math.abs(poseDz) > 1e-4
        ? Math.sign(poseDz)
        : Math.sign(w11.z - w12.z);
    yawRad = clamp(lerp(pose.yawRad, sign * metricMag, 0.68), -0.85, 0.85);

    if (
      w23 &&
      w24 &&
      Number.isFinite(w23.y) &&
      Number.isFinite(w24.y) &&
      typeof w23.z === 'number' &&
      Number.isFinite(w23.z) &&
      typeof w24.z === 'number' &&
      Number.isFinite(w24.z)
    ) {
      const shMidY = (w11.y + w12.y) * 0.5;
      const shMidZ = (w11.z + w12.z) * 0.5;
      const hipMidY = (w23.y + w24.y) * 0.5;
      const hipMidZ = (w23.z + w24.z) * 0.5;
      const dyMetric = Math.max(0.18, Math.abs(hipMidY - shMidY));
      pitchRad = clamp(Math.atan2(hipMidZ - shMidZ, dyMetric), -0.45, 0.45);
    }
  }

  return { yawRad, pitchRad };
}

interface GarmentArmBone {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  /** Next joint, in this bone's own space */
  tip: THREE.Vector3;
}

/** Arm joints added by `scripts/blender/build-avatar-and-templates.py` (Mixamo bone names) */
export interface GarmentArmRig {
  /** Shoulder line as MediaPipe would mark it on this body, and its height above the hips */
  shoulderCenter: THREE.Vector3;
  shoulderWidth: number;
  torsoHeight: number;
  /** Upper arm, then forearm */
  left: GarmentArmBone[];
  right: GarmentArmBone[];
}

// MediaPipe marks shoulders a little inside and above the joints (shares of the joint distance, from 17 store photos)
const LANDMARK_SHOULDER_SPAN = 0.93;
const LANDMARK_SHOULDER_RISE = 0.056;
const ARM_RIG_BONE_RE = /^(?:mixamorig:?)?(Hips|(?:Left|Right)(?:Arm|ForeArm|Hand))$/;

export function readGarmentArmRig(root: THREE.Object3D): GarmentArmRig | null {
  const bones = new Map<string, THREE.Object3D>();
  root.traverse((node) => {
    const name = ARM_RIG_BONE_RE.exec(node.name)?.[1];
    if (name) bones.set(name, node);
  });
  if (bones.size !== 7) return null;

  const segment = (from: string, to: string): GarmentArmBone => {
    const bone = bones.get(from)!;
    return { bone, restQuat: bone.quaternion.clone(), tip: bones.get(to)!.position.clone() };
  };
  const jointPosition = (name: string) => bones.get(name)!.getWorldPosition(new THREE.Vector3());
  const leftShoulder = jointPosition('LeftArm');
  const rightShoulder = jointPosition('RightArm');
  const jointDistance = leftShoulder.distanceTo(rightShoulder);
  const shoulderCenter = leftShoulder.clone().lerp(rightShoulder, 0.5);
  shoulderCenter.y += jointDistance * LANDMARK_SHOULDER_RISE;
  return {
    shoulderCenter,
    shoulderWidth: jointDistance * LANDMARK_SHOULDER_SPAN,
    torsoHeight: shoulderCenter.y - jointPosition('Hips').y,
    left: [segment('LeftArm', 'LeftForeArm'), segment('LeftForeArm', 'LeftHand')],
    right: [segment('RightArm', 'RightForeArm'), segment('RightForeArm', 'RightHand')],
  };
}

/**
 * Bends one sleeve so its elbow and wrist land on the customer's (`joints`: shoulder, elbow, wrist in
 * canvas pixels). A slightly shorter or longer arm resizes the sleeve; an arm that looks much shorter
 * leans towards or away from the camera.
 */
export function aimGarmentArm(
  pivot: THREE.Object3D,
  arm: ReadonlyArray<GarmentArmBone>,
  joints: ReadonlyArray<{ x: number; y: number; z: number }>,
): void {
  const toModel = pivot.quaternion.clone().invert();
  const view = new THREE.Vector3(0, 0, 1).applyQuaternion(toModel).divide(pivot.scale);
  let parentSize = 1;
  arm.forEach(({ bone, restQuat, tip }, i) => {
    const target = joints[i + 1]!;
    const head = bone.getWorldPosition(new THREE.Vector3());
    const dir = new THREE.Vector3(target.x - head.x, -target.y - head.y, 0)
      .applyQuaternion(toModel)
      .divide(pivot.scale);
    // Drop the depth we do not know, then add back only what the visible length cannot explain
    dir.addScaledVector(view, -dir.dot(view) / view.lengthSq());
    const flat = dir.length();
    const size = clamp(flat / tip.length(), 0.8, 1.12);
    const lean = Math.sqrt(Math.max(0, (size * tip.length()) ** 2 - flat * flat));
    dir.addScaledVector(view, (target.z <= joints[i]!.z ? lean : -lean) / view.length());

    const parentQuat = new THREE.Quaternion();
    for (let node = bone.parent; node && node !== pivot; node = node.parent) {
      parentQuat.premultiply(node.quaternion);
    }
    dir.applyQuaternion(parentQuat.invert()).normalize();
    bone.quaternion
      .setFromUnitVectors(tip.clone().applyQuaternion(restQuat).normalize(), dir)
      .multiply(restQuat);
    bone.scale.setScalar(size / parentSize);
    parentSize = size;
  });
}

/** A catalog model comes in one color: repaint it when the variant picked by the customer clearly differs. */
function paintVariantColor(materials: THREE.MeshStandardMaterial[], colorHex: string): void {
  const fabric = materials.find((mat) => mat.map?.image);
  const probe = document.createElement('canvas');
  probe.width = 1;
  probe.height = 1;
  const ctx = probe.getContext('2d');
  if (!fabric || !ctx) return;
  ctx.drawImage(fabric.map!.image as CanvasImageSource, 0, 0, 1, 1);
  const own = ctx.getImageData(0, 0, 1, 1).data;
  const wanted = new THREE.Color(colorHex);
  const wantedRgb = wanted.getHex(THREE.SRGBColorSpace);
  if ([16, 8, 0].every((shift, i) => Math.abs(((wantedRgb >> shift) & 255) - own[i]!) <= 64)) return;
  for (const mat of materials) {
    mat.map = null;
    mat.color.copy(wanted).multiplyScalar(mat === fabric ? 1 : 0.86); // collars and cuffs a shade darker
    mat.needsUpdate = true;
  }
}

/**
 * Pure, Node-testable 3D volumetric garment mesh builder (`16x20` curved elliptic shell).
 * Produces real 3D `(x, y, z)` positions in pixel-metric camera space (`+Z` toward viewer),
 * smooth analytic 3D surface normals, row-wise adaptive `GarmentAlphaProfile` UVs,
 * 4 slot-specific 3D templates (`upper`, `outerwear`, `onePiece`, `lower`), and true
 * 3-layer Z-shell separation so multi-garment outfits never z-fight or collapse when arms move.
 */
export function buildVolumetric3DGarmentGeometry(
  layer: LiveGarmentRigLayerLike,
  pose: TorsoTransformMetrics,
  opts?: {
    fitMode?: LiveGarmentFitMode;
    worldLandmarks?: ReadonlyArray<NormalizedPoseLandmark | RawPoseLandmarkLike> | null;
    alphaProfile?: GarmentAlphaProfile | null;
    dynamics?: GarmentMeshGridDynamics;
    zLayerIndex?: number;
  },
): Volumetric3DGarmentMeshData {
  const cols = VOLUMETRIC_COLS;
  const rows = VOLUMETRIC_ROWS;
  const stride = cols + 1;
  const vertCount = stride * (rows + 1);

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices = new Uint16Array(cols * rows * 6);

  const slot: TryOnGarmentSlot = layer.slot ?? 'upper';
  const sleeveStyle: GarmentSleeveStyle = layer.sleeveStyle ?? 'short_sleeve';
  const fitScale = resolveGarmentFitScale(opts?.fitMode);
  const shW = Math.max(24, pose.shoulderWidth);
  const alpha = opts?.alphaProfile ?? null;
  const bounds = alpha?.bounds ?? layer.anchorRig?.garmentBounds ?? FALLBACK_BOUNDS;

  const { yawRad, pitchRad } = resolveTorso3DAngles(pose, opts?.worldLandmarks);
  const cosRoll = Math.cos(pose.shoulderRollRad);
  const sinRoll = Math.sin(pose.shoulderRollRad);
  const axisRightX = cosRoll;
  const axisRightY = sinRoll;
  const axisDownX = -sinRoll;
  const axisDownY = cosRoll;

  const cosYaw = Math.cos(yawRad);
  const sinYaw = Math.sin(yawRad);
  const cosPitch = Math.cos(pitchRad);
  const sinPitch = Math.sin(pitchRad);

  const swayVelX = clamp(opts?.dynamics?.swayVelocityX ?? 0, -28, 28);
  const timeSec = Number.isFinite(opts?.dynamics?.timeSec)
    ? (opts?.dynamics?.timeSec ?? 0)
    : 0;

  // True 3-layer Z-shell separation (+Z toward mirror camera)
  const slotZOffset =
    (slot === 'lower'
      ? -0.025
      : slot === 'onePiece'
        ? 0
        : slot === 'upper'
          ? 0.015
          : 0.048) *
      shW +
    (opts?.zLayerIndex ?? 0) * 0.006 * shW;

  const structBreadth = slot === 'outerwear' ? 1.07 : 1.0;
  const chestDepth =
    shW *
    (slot === 'outerwear'
      ? 0.3
      : slot === 'onePiece'
        ? 0.26
        : slot === 'lower'
          ? 0.22
          : 0.25) *
    fitScale;

  const isSleevedUpper =
    (slot === 'upper' || slot === 'outerwear' || slot === 'onePiece') &&
    sleeveStyle !== 'sleeveless';
  const leftSleeveEdge = isSleevedUpper ? 0.2 : 0;
  const rightSleeveEdge = isSleevedUpper ? 0.8 : 1;
  const sleeveReach = sleeveStyle === 'long_sleeve' ? 0.96 : 0.48;

  // Outward-clamped upper-arm & forearm projections in torso frame (prevents chest collapse when holding phone)
  const rawLArmR =
    pose.leftUpperArmVec.x * axisRightX + pose.leftUpperArmVec.y * axisRightY;
  const rawLArmD =
    pose.leftUpperArmVec.x * axisDownX + pose.leftUpperArmVec.y * axisDownY;
  const clampedLArmR = Math.min(rawLArmR, -shW * 0.16);
  const clampedLForeR = Math.min(
    pose.leftForearmVec.x * axisRightX + pose.leftForearmVec.y * axisRightY,
    0,
  );
  const rawLForeD =
    pose.leftForearmVec.x * axisDownX + pose.leftForearmVec.y * axisDownY;

  const rawRArmR =
    pose.rightUpperArmVec.x * axisRightX + pose.rightUpperArmVec.y * axisRightY;
  const rawRArmD =
    pose.rightUpperArmVec.x * axisDownX + pose.rightUpperArmVec.y * axisDownY;
  const clampedRArmR = Math.max(rawRArmR, shW * 0.16);
  const clampedRForeR = Math.max(
    pose.rightForearmVec.x * axisRightX + pose.rightForearmVec.y * axisRightY,
    0,
  );
  const rawRForeD =
    pose.rightForearmVec.x * axisDownX + pose.rightForearmVec.y * axisDownY;

  const lowerBottomY = (() => {
    if (pose.ankleLeft && pose.ankleRight) {
      return (pose.ankleLeft.y + pose.ankleRight.y) * 0.5;
    }
    if (pose.kneeLeft && pose.kneeRight) {
      const kneeY = (pose.kneeLeft.y + pose.kneeRight.y) * 0.5;
      return kneeY + (kneeY - pose.hipCenter.y) * 0.72;
    }
    return pose.hipCenter.y + pose.torsoHeight * 1.24;
  })();

  const onePieceBottomY = (() => {
    if (pose.kneeLeft && pose.kneeRight) {
      return (pose.kneeLeft.y + pose.kneeRight.y) * 0.5 + pose.torsoHeight * 0.16;
    }
    return pose.hipCenter.y + pose.torsoHeight * 0.9;
  })();

  const shoulderAnchorV = 0.14;
  const resolveUvV = (vNorm: number): number => {
    if (!alpha) return lerp(bounds.y0, bounds.y1, vNorm);
    if (vNorm <= shoulderAnchorV) {
      return lerp(alpha.bounds.y0, alpha.shoulderY, vNorm / shoulderAnchorV);
    }
    if (vNorm <= 0.48) {
      return lerp(
        alpha.shoulderY,
        alpha.waistY,
        (vNorm - shoulderAnchorV) / (0.48 - shoulderAnchorV),
      );
    }
    return lerp(alpha.waistY, alpha.bounds.y1, (vNorm - 0.48) / 0.52);
  };

  for (let r = 0; r <= rows; r += 1) {
    const vNorm = r / rows;
    const uvV = clamp(resolveUvV(vNorm), 0, 1);

    const rowUvX0 = alpha
      ? vNorm <= 0.48
        ? lerp(alpha.shoulderX0, alpha.waistX0, smoothstep(0.08, 0.48, vNorm))
        : lerp(alpha.waistX0, alpha.hemX0, smoothstep(0.48, 0.94, vNorm))
      : bounds.x0;
    const rowUvX1 = alpha
      ? vNorm <= 0.48
        ? lerp(alpha.shoulderX1, alpha.waistX1, smoothstep(0.08, 0.48, vNorm))
        : lerp(alpha.waistX1, alpha.hemX1, smoothstep(0.48, 0.94, vNorm))
      : bounds.x1;

    for (let c = 0; c <= cols; c += 1) {
      const uNorm = c / cols;
      const vIdx = r * stride + c;
      uvs[vIdx * 2] = clamp(lerp(rowUvX0, rowUvX1, uNorm), 0, 1);
      uvs[vIdx * 2 + 1] = uvV;

      const centeredU = uNorm - 0.5;
      const theta = centeredU * 2 * (0.56 * Math.PI); // [-0.56*PI, +0.56*PI] front + curved side ribs

      let centerX = pose.shoulderCenter.x;
      let centerY = pose.shoulderCenter.y;
      let localX = 0;
      let localY = 0;
      let localZ = 0;
      let spineDist = 0;

      if (slot === 'lower') {
        const topCenterX = pose.hipCenter.x - axisDownX * pose.torsoHeight * 0.14;
        const topCenterY = pose.hipCenter.y - axisDownY * pose.torsoHeight * 0.14;
        const totalDrop = Math.max(pose.torsoHeight * 0.88, lowerBottomY - topCenterY);
        spineDist = totalDrop * vNorm;
        centerX = topCenterX + axisDownX * spineDist;
        centerY = topCenterY + axisDownY * spineDist;

        const pelvisSpan = pose.hipWidth * 1.26 * fitScale;
        const hemSpan = pose.hipWidth * 1.48 * fitScale;
        const halfWidth = lerp(pelvisSpan, hemSpan, vNorm) * 0.5;

        const legSplitT = smoothstep(0.22, 0.44, vNorm);
        const pelvisX = Math.sin(theta) * halfWidth;
        const pelvisZ = Math.cos(theta) * chestDepth;

        // Articulated dual 3D leg tubes along hip -> knee -> ankle
        const isLeftLeg = uNorm < 0.5;
        const legLocalU = isLeftLeg ? uNorm / 0.5 : (uNorm - 0.5) / 0.5;
        const legTheta = (legLocalU - 0.5) * 2 * (0.52 * Math.PI);
        const hipJoint = isLeftLeg ? pose.hipLeft : pose.hipRight;
        const kneeJoint = isLeftLeg ? pose.kneeLeft : pose.kneeRight;
        const ankleJoint = isLeftLeg ? pose.ankleLeft : pose.ankleRight;

        let legCenterOffsetR = (isLeftLeg ? -1 : 1) * halfWidth * 0.46;
        if (kneeJoint) {
          const jointTargetX = ankleJoint && vNorm > 0.62
            ? lerp(kneeJoint.x, ankleJoint.x, (vNorm - 0.62) / 0.38)
            : lerp(hipJoint.x, kneeJoint.x, clamp((vNorm - 0.14) / 0.48, 0, 1));
          const jointTargetY = ankleJoint && vNorm > 0.62
            ? lerp(kneeJoint.y, ankleJoint.y, (vNorm - 0.62) / 0.38)
            : lerp(hipJoint.y, kneeJoint.y, clamp((vNorm - 0.14) / 0.48, 0, 1));
          legCenterOffsetR =
            (jointTargetX - centerX) * axisRightX +
            (jointTargetY - centerY) * axisRightY;
        }
        const legRadius = halfWidth * 0.52;
        const legX = legCenterOffsetR + Math.sin(legTheta) * legRadius;
        const inseamIndent =
          Math.exp(-Math.pow(centeredU / 0.06, 2)) * chestDepth * 0.34;
        const legZ =
          Math.cos(legTheta) * chestDepth * 0.88 - inseamIndent;

        const drapeFold =
          legSplitT *
          shW *
          0.018 *
          Math.cos(centeredU * Math.PI * 4.0 + timeSec * 1.5);

        localX = lerp(pelvisX, legX, legSplitT);
        localZ = lerp(pelvisZ, legZ, legSplitT) + drapeFold + slotZOffset;
      } else {
        const collarFrac = alpha
          ? clamp(
              (alpha.shoulderY - alpha.bounds.y0) /
                Math.max(0.18, alpha.bounds.y1 - alpha.bounds.y0),
              0.04,
              0.22,
            )
          : 0.09;
        const topRise =
          shW *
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

        // Anchor vNorm = shoulderAnchorV (~0.13..0.14, alpha.shoulderY) directly to pose.shoulderCenter!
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
        spineDist = Math.hypot(centerX - topCenterX, centerY - topCenterY);

        const topSpan =
          shW * (isSleevedUpper ? 1.32 : 1.15) * structBreadth * fitScale;
        const bustSpan = shW * 1.08 * structBreadth * fitScale;
        const waistSpan =
          pose.waistWidth *
          (slot === 'onePiece' ? 1.1 : 1.16) *
          structBreadth *
          fitScale;
        const bottomSpan =
          slot === 'onePiece'
            ? Math.max(pose.hipWidth * 1.64, shW * 1.3) * fitScale
            : Math.max(pose.hipWidth * 1.22, shW * 0.98) *
              structBreadth *
              fitScale;

        let rowHalfWidth: number;
        let rowDepth: number;
        if (slot === 'onePiece') {
          // Fitted 3D bust -> tapered 3D waist -> flared 3D A-line skirt cone
          if (vNorm <= 0.24) {
            rowHalfWidth = lerp(topSpan, bustSpan, vNorm / 0.24) * 0.5;
            rowDepth = lerp(chestDepth * 0.94, chestDepth * 1.05, vNorm / 0.24);
          } else if (vNorm <= 0.48) {
            const tW = (vNorm - 0.24) / 0.24;
            rowHalfWidth = lerp(bustSpan, waistSpan, tW) * 0.5;
            rowDepth = lerp(chestDepth * 1.05, chestDepth * 0.84, tW);
          } else {
            const skirtT = smoothstep(0.48, 1.0, vNorm);
            rowHalfWidth = lerp(waistSpan, bottomSpan, skirtT) * 0.5;
            rowDepth = chestDepth * (0.84 + 0.54 * skirtT);
          }
        } else {
          if (vNorm <= 0.54) {
            rowHalfWidth = lerp(topSpan, waistSpan, vNorm / 0.54) * 0.5;
            rowDepth = lerp(chestDepth, chestDepth * 0.9, vNorm / 0.54);
          } else {
            const tH = (vNorm - 0.54) / 0.46;
            rowHalfWidth = lerp(waistSpan, bottomSpan, tH) * 0.5;
            rowDepth = lerp(chestDepth * 0.9, chestDepth * 0.94, tH);
          }
        }

        // 3D collar scoop (suppressed on high-collar garments where collarFrac > 0.10) + shoulder caps
        const neckZone =
          (1 - smoothstep(0, shoulderAnchorV, vNorm)) *
          Math.exp(-Math.pow(centeredU / 0.17, 2));
        const scoopScale = alpha && collarFrac > 0.1 ? 0 : 1;
        const neckScoopY = neckZone * shW * 0.052 * scoopScale;
        const neckScoopZ = -neckZone * chestDepth * 0.2;

        const shoulderCapT =
          (1 - smoothstep(0, shoulderAnchorV, vNorm)) *
          smoothstep(0.26, 0.5, Math.abs(centeredU));
        const shoulderCapDropY =
          shoulderCapT * topRise * (slot === 'outerwear' ? 0.35 : 0.55);
        const shoulderCapDomeZ =
          -Math.pow(1 - smoothstep(0, shoulderAnchorV, vNorm), 2) * chestDepth * 0.24;

        // Outerwear structured lapel ridges + harmonic cloth drape folds
        const lapelRelief =
          slot === 'outerwear'
            ? (1 -
                smoothstep(
                  0.035,
                  0.13,
                  Math.abs(Math.abs(centeredU) - 0.095),
                )) *
              (1 - smoothstep(0.54, 0.86, vNorm)) *
              shW *
              0.024
            : 0;

        const foldWeight = smoothstep(slot === 'onePiece' ? 0.38 : 0.52, 1.0, vNorm);
        const foldFreq = slot === 'onePiece' ? 5.0 : 3.5;
        const drapeFoldZ =
          foldWeight *
          shW *
          (slot === 'onePiece' ? 0.036 : 0.02) *
          Math.cos(centeredU * Math.PI * foldFreq + timeSec * 1.6);

        localX = Math.sin(theta) * rowHalfWidth;
        localY = neckScoopY + shoulderCapDropY;
        localZ =
          Math.cos(theta) * rowDepth +
          neckScoopZ +
          shoulderCapDomeZ +
          lapelRelief +
          drapeFoldZ +
          slotZOffset;

        // Tubular 3D upper-arm sleeves starting below shoulder line (onePiece tapers off by vNorm=0.34 so waist never balloons!)
        const maxSleeveV = slot === 'onePiece' ? 0.34 : 0.82;
        if (isSleevedUpper && vNorm > shoulderAnchorV && vNorm <= maxSleeveV) {
          const sleeveRowProgress = clamp(
            (vNorm - shoulderAnchorV) / Math.max(0.16, maxSleeveV - shoulderAnchorV),
            0,
            1,
          );
          const onePieceWaistTaper =
            slot === 'onePiece' ? 1 - smoothstep(0.22, 0.34, vNorm) : 1;
          const armParam = clamp(sleeveRowProgress * sleeveReach, 0, 1);
          const upperPart = Math.min(1, armParam * 1.32);
          const forePart = Math.max(0, (armParam - 0.56) / 0.44);
          const cuffRadius = shW * (slot === 'outerwear' ? 0.19 : 0.15) * fitScale;
          const torsoFlankHalfW =
            lerp(shW * 0.54, waistSpan * 0.46, clamp(vNorm / 0.52, 0, 1)) *
            structBreadth *
            fitScale;

          if (uNorm < leftSleeveEdge) {
            const sleeveWeight = smoothstep(leftSleeveEdge, 0, uNorm);
            const armLen = Math.max(1, Math.hypot(clampedLArmR, rawLArmD));
            let perpR = -rawLArmD / armLen;
            let perpD = clampedLArmR / armLen;
            if (perpR > 0) {
              perpR = -perpR;
              perpD = -perpD;
            }
            const shRelR =
              (pose.shoulderLeft.x - centerX) * axisRightX +
              (pose.shoulderLeft.y - centerY) * axisRightY;
            const shRelD =
              (pose.shoulderLeft.x - centerX) * axisDownX +
              (pose.shoulderLeft.y - centerY) * axisDownY;

            const targetLocalX =
              shRelR +
              clampedLArmR * upperPart +
              clampedLForeR * forePart * 0.5 +
              perpR * cuffRadius * (sleeveWeight - 0.3);
            const targetLocalY =
              shRelD +
              rawLArmD * upperPart +
              rawLForeD * forePart * 0.5 +
              perpD * cuffRadius * (sleeveWeight - 0.3);
            const tubeZ =
              Math.sin(clamp(sleeveWeight, 0.08, 0.96) * Math.PI) *
                cuffRadius *
                0.85 +
              slotZOffset;

            const blend =
              sleeveWeight *
              onePieceWaistTaper *
              smoothstep(0.0, 0.28, sleeveRowProgress);
            localX = Math.min(lerp(localX, targetLocalX, blend), -torsoFlankHalfW);
            localY = lerp(localY, targetLocalY, blend);
            localZ = lerp(localZ, tubeZ, blend * 0.65);
          } else if (uNorm > rightSleeveEdge) {
            const sleeveWeight = smoothstep(rightSleeveEdge, 1, uNorm);
            const armLen = Math.max(1, Math.hypot(clampedRArmR, rawRArmD));
            let perpR = rawRArmD / armLen;
            let perpD = -clampedRArmR / armLen;
            if (perpR < 0) {
              perpR = -perpR;
              perpD = -perpD;
            }
            const shRelR =
              (pose.shoulderRight.x - centerX) * axisRightX +
              (pose.shoulderRight.y - centerY) * axisRightY;
            const shRelD =
              (pose.shoulderRight.x - centerX) * axisDownX +
              (pose.shoulderRight.y - centerY) * axisDownY;

            const targetLocalX =
              shRelR +
              clampedRArmR * upperPart +
              clampedRForeR * forePart * 0.5 +
              perpR * cuffRadius * (sleeveWeight - 0.3);
            const targetLocalY =
              shRelD +
              rawRArmD * upperPart +
              rawRForeD * forePart * 0.5 +
              perpD * cuffRadius * (sleeveWeight - 0.3);
            const tubeZ =
              Math.sin(clamp(sleeveWeight, 0.08, 0.96) * Math.PI) *
                cuffRadius *
                0.85 +
              slotZOffset;

            const blend =
              sleeveWeight *
              onePieceWaistTaper *
              smoothstep(0.0, 0.28, sleeveRowProgress);
            localX = Math.max(lerp(localX, targetLocalX, blend), torsoFlankHalfW);
            localY = lerp(localY, targetLocalY, blend);
            localZ = lerp(localZ, tubeZ, blend * 0.65);
          }
        }
      }

      // 3D Yaw + Pitch rotation of volumetric shell around spine centerline
      const yawX = localX * cosYaw - localZ * sinYaw;
      const yawZ = localX * sinYaw + localZ * cosYaw;
      const pitchY = localY + spineDist * (cosPitch - 1) - yawZ * sinPitch * 0.25;
      const pitchZ = yawZ * cosPitch + spineDist * sinPitch * 0.32;

      // Dynamic pendulum hem sway inertia
      const hemWeight = smoothstep(
        slot === 'onePiece' ? 0.4 : slot === 'lower' ? 0.32 : 0.55,
        1.0,
        vNorm,
      );
      const inertiaFactor = slot === 'onePiece' ? 1.85 : 1.2;
      const swayOffsetX =
        -swayVelX * hemWeight * hemWeight * inertiaFactor +
        Math.sin(timeSec * 2.3 + uNorm * 4.8 + vNorm * 2.6) * hemWeight * 1.25;
      const swayOffsetY =
        Math.cos(timeSec * 1.8 + uNorm * 3.8) * hemWeight * 0.6;

      const worldX =
        centerX + axisRightX * yawX + axisDownX * pitchY + swayOffsetX;
      const worldY =
        centerY + axisRightY * yawX + axisDownY * pitchY + swayOffsetY;

      const pOff = vIdx * 3;
      positions[pOff] = worldX;
      positions[pOff + 1] = worldY;
      positions[pOff + 2] = pitchZ;
    }
  }

  // Smooth analytic 3D vertex normals via central surface tangents dP/du x dP/dv
  for (let r = 0; r <= rows; r += 1) {
    const rPrev = Math.max(0, r - 1);
    const rNext = Math.min(rows, r + 1);
    for (let c = 0; c <= cols; c += 1) {
      const cPrev = Math.max(0, c - 1);
      const cNext = Math.min(cols, c + 1);

      const iL = (r * stride + cPrev) * 3;
      const iR = (r * stride + cNext) * 3;
      const iU = (rPrev * stride + c) * 3;
      const iD = (rNext * stride + c) * 3;

      const ux = positions[iR]! - positions[iL]!;
      const uy = positions[iR + 1]! - positions[iL + 1]!;
      const uz = positions[iR + 2]! - positions[iL + 2]!;

      const vx = positions[iD]! - positions[iU]!;
      const vy = positions[iD + 1]! - positions[iU + 1]!;
      const vz = positions[iD + 2]! - positions[iU + 2]!;

      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-5) {
        nx /= len;
        ny /= len;
        nz /= len;
      } else {
        nx = 0;
        ny = 0;
        nz = 1;
      }

      const nOff = (r * stride + c) * 3;
      normals[nOff] = nx;
      normals[nOff + 1] = ny;
      normals[nOff + 2] = nz;
    }
  }

  let iPtr = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const i00 = r * stride + c;
      const i10 = i00 + 1;
      const i01 = i00 + stride;
      const i11 = i01 + 1;
      indices[iPtr] = i00;
      indices[iPtr + 1] = i10;
      indices[iPtr + 2] = i11;
      indices[iPtr + 3] = i00;
      indices[iPtr + 4] = i11;
      indices[iPtr + 5] = i01;
      iPtr += 6;
    }
  }

  return { positions, normals, uvs, indices, cols, rows };
}

const FULLSCREEN_QUAD_VS = /* glsl */ `
uniform vec4 uCrop;
uniform float uMirror;
varying vec2 vVidUv;
varying vec2 vScrUv;
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
  vScrUv = vec2(position.x * 0.5 + 0.5, 0.5 - position.y * 0.5);
  float mx = mix(vScrUv.x, 1.0 - vScrUv.x, uMirror);
  vVidUv = vec2(uCrop.x + mx * uCrop.z, uCrop.y + vScrUv.y * uCrop.w);
}
`;

const BG_VIDEO_FS = /* glsl */ `
precision highp float;
uniform sampler2D uVideoTex;
varying vec2 vVidUv;
void main() {
  gl_FragColor = vec4(texture2D(uVideoTex, vVidUv).rgb, 1.0);
}
`;

const OCCLUSION_HAND_CHIN_FS = /* glsl */ `
precision highp float;
uniform sampler2D uVideoTex;
uniform vec2 uSize;
uniform vec4 uHandL;
uniform vec4 uHandR;
uniform vec2 uHandRad;
uniform vec4 uFace;
uniform vec2 uFaceRot;
varying vec2 vVidUv;
varying vec2 vScrUv;

float sdCapsule(vec2 p, vec2 a, vec2 b, float r) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

void main() {
  vec2 px = vScrUv * uSize;
  float mask = 0.0;

  if (uHandRad.x > 0.0) {
    float f = max(3.0, uHandRad.x * 0.22);
    mask = max(mask, 1.0 - smoothstep(-f * 0.4, f * 0.6, sdCapsule(px, uHandL.xy, uHandL.zw, uHandRad.x)));
  }
  if (uHandRad.y > 0.0) {
    float f = max(3.0, uHandRad.y * 0.22);
    mask = max(mask, 1.0 - smoothstep(-f * 0.4, f * 0.6, sdCapsule(px, uHandR.xy, uHandR.zw, uHandRad.y)));
  }
  if (uFace.z > 0.0 && uFace.w > 0.0) {
    vec2 dp = px - uFace.xy;
    vec2 loc = vec2(dp.x * uFaceRot.x + dp.y * uFaceRot.y, -dp.x * uFaceRot.y + dp.y * uFaceRot.x);
    float minR = min(uFace.z, uFace.w);
    float f = max(4.0, minR * 0.14);
    mask = max(mask, 1.0 - smoothstep(-f * 0.5, f * 0.5, (length(loc / uFace.zw) - 1.0) * minR));
  }

  if (mask < 0.005) discard;
  gl_FragColor = vec4(texture2D(uVideoTex, vVidUv).rgb, mask);
}
`;

interface ThreeTexEntry {
  url: string;
  image: HTMLImageElement;
  texture: THREE.Texture | null;
  alphaProfile: GarmentAlphaProfile | null;
  loaded: boolean;
  failed: boolean;
}

interface GlbCacheEntry {
  url: string;
  pivot: THREE.Group;
  modelRoot: THREE.Object3D | null;
  rawWidth: number;
  rawHeight: number;
  rawCenter: THREE.Vector3;
  rawMaxY: number;
  armRig: GarmentArmRig | null;
  materials: THREE.Material[];
  loaded: boolean;
  failed: boolean;
}

interface TemplateMeshSlotNode {
  geometry: THREE.BufferGeometry;
  posAttr: THREE.BufferAttribute;
  normAttr: THREE.BufferAttribute;
  uvAttr: THREE.BufferAttribute;
  material: THREE.MeshStandardMaterial;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  indexedReady: boolean;
}

interface SlotCrossfadeState {
  currentKey: string;
  currentTexUrl: string;
  currentGlbUrl: string | null;
  prevTexUrl: string | null;
  prevGlbUrl: string | null;
  startedAtMs: number;
}

/**
 * 60 FPS Three.js 3D Volumetric + `.glb` PBR Live Mirror Renderer:
 * - `preserveDrawingBuffer: true` for Safari `toDataURL` & `MediaRecorder` `captureStream(30)`
 * - Perspective 3D camera (`FOV 34°`, `depthTest/depthWrite: true`) aligned 1:1 at `z = 0`
 * - Dual-mode `.glb` via `GLTFLoader` (12-entry LRU) + automatic 3D volumetric template mesh
 * - Ambient room lighting tinting `HemisphereLight` + key/rim `DirectionalLight`s
 * - Compact wrist/palm (`wrist -> palm`, `10..24px`) + chin foreground occlusion shader pass
 */
export class ThreeLiveGarmentRenderer implements LiveMirrorCanvasRenderer {
  public readonly backend = 'three3d' as const;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly orthoCam: THREE.OrthographicCamera;
  private readonly perspCam: THREE.PerspectiveCamera;
  private readonly bgScene: THREE.Scene;
  private readonly garmentScene: THREE.Scene;
  private readonly occScene: THREE.Scene;

  private readonly quadGeo: THREE.PlaneGeometry;
  private readonly bgMat: THREE.ShaderMaterial;
  private readonly occMat: THREE.ShaderMaterial;
  private sourceTex: THREE.Texture | null = null;

  private readonly hemiLight: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;

  private readonly templatePool: TemplateMeshSlotNode[] = [];
  private readonly glbStageGroup = new THREE.Group();
  private readonly textureCache = new Map<string, ThreeTexEntry>();
  private readonly glbCache = new Map<string, GlbCacheEntry>();
  private readonly slotCrossfade = new Map<TryOnGarmentSlot, SlotCrossfadeState>();

  private lastW = 0;
  private lastH = 0;
  private frameCounter = 0;
  private ambientLuma = 148;
  private ambientRgb: [number, number, number] = [152, 148, 144];
  private lastShoulderCenterX: number | null = null;
  private smoothedSwayVelX = 0;
  private probeCanvas: HTMLCanvasElement | null = null;
  private contextLost = false;
  private disposed = false;

  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  private readonly onContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
  };

  constructor(private readonly canvasEl: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas: canvasEl,
      alpha: false,
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.autoClear = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // The lights below return about 57% of a fabric's own brightness; bring it back without burning out white
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.75;
    canvasEl.addEventListener('webglcontextlost', this.onContextLost, false);

    this.orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.perspCam = new THREE.PerspectiveCamera(CAMERA_FOV_DEG, 0.75, 10, 8000);

    this.bgScene = new THREE.Scene();
    this.garmentScene = new THREE.Scene();
    this.occScene = new THREE.Scene();
    this.garmentScene.add(this.glbStageGroup);

    this.quadGeo = new THREE.PlaneGeometry(2, 2);

    this.bgMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: BG_VIDEO_FS,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uVideoTex: { value: null },
        uCrop: { value: new THREE.Vector4(0, 0, 1, 1) },
        uMirror: { value: 1 },
      },
    });
    const bgMesh = new THREE.Mesh(this.quadGeo, this.bgMat);
    bgMesh.frustumCulled = false;
    this.bgScene.add(bgMesh);

    this.occMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: OCCLUSION_HAND_CHIN_FS,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      uniforms: {
        uVideoTex: { value: null },
        uCrop: { value: new THREE.Vector4(0, 0, 1, 1) },
        uMirror: { value: 1 },
        uSize: { value: new THREE.Vector2(768, 1024) },
        uHandL: { value: new THREE.Vector4(0, 0, 0, 0) },
        uHandR: { value: new THREE.Vector4(0, 0, 0, 0) },
        uHandRad: { value: new THREE.Vector2(0, 0) },
        uFace: { value: new THREE.Vector4(0, 0, 0, 0) },
        uFaceRot: { value: new THREE.Vector2(1, 0) },
      },
    });
    const occMesh = new THREE.Mesh(this.quadGeo, this.occMat);
    occMesh.frustumCulled = false;
    this.occScene.add(occMesh);

    this.hemiLight = new THREE.HemisphereLight(0xfffaf2, 0x43352b, 1.15);
    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.12);
    this.keyLight.position.set(-0.38, 0.52, 0.92);
    this.rimLight = new THREE.DirectionalLight(0xf6e2c3, 0.42);
    this.rimLight.position.set(0.48, 0.28, 0.55);
    this.garmentScene.add(this.hemiLight, this.keyLight, this.rimLight);
  }

  private syncCameraAndViewport(canvasW: number, canvasH: number): void {
    if (canvasW === this.lastW && canvasH === this.lastH) return;
    this.lastW = canvasW;
    this.lastH = canvasH;
    this.renderer.setSize(canvasW, canvasH, false);

    const fovRad = (CAMERA_FOV_DEG * Math.PI) / 180;
    const camDist = (canvasH * 0.5) / Math.tan(fovRad * 0.5);
    this.perspCam.aspect = canvasW / Math.max(1, canvasH);
    this.perspCam.near = Math.max(8, camDist * 0.04);
    this.perspCam.far = camDist * 4.5;
    this.perspCam.position.set(canvasW * 0.5, -canvasH * 0.5, camDist);
    this.perspCam.lookAt(canvasW * 0.5, -canvasH * 0.5, 0);
    this.perspCam.updateProjectionMatrix();
  }

  private uploadSourceFrame(source: HTMLVideoElement | HTMLImageElement): void {
    if (this.sourceTex?.image !== source) {
      this.sourceTex?.dispose();
      // A plain Texture reads the size of a <video> from its `width` attribute, which is usually missing.
      // No color space either: the shaders copy these pixels to the screen as they are.
      this.sourceTex =
        'videoWidth' in source ? new THREE.VideoTexture(source) : new THREE.Texture(source);
      this.sourceTex.minFilter = THREE.LinearFilter;
      this.sourceTex.flipY = false;
      this.sourceTex.generateMipmaps = false;
      this.bgMat.uniforms.uVideoTex!.value = this.sourceTex;
      this.occMat.uniforms.uVideoTex!.value = this.sourceTex;
    }
    this.sourceTex.needsUpdate = true;
  }

  private acquireTemplateSlotNode(poolIdx: number): TemplateMeshSlotNode {
    while (this.templatePool.length <= poolIdx) {
      const vertCount = (VOLUMETRIC_COLS + 1) * (VOLUMETRIC_ROWS + 1);
      const geometry = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(new Float32Array(vertCount * 3), 3);
      const normAttr = new THREE.BufferAttribute(new Float32Array(vertCount * 3), 3);
      const uvAttr = new THREE.BufferAttribute(new Float32Array(vertCount * 2), 2);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      normAttr.setUsage(THREE.DynamicDrawUsage);
      uvAttr.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('position', posAttr);
      geometry.setAttribute('normal', normAttr);
      geometry.setAttribute('uv', uvAttr);

      const material = new THREE.MeshStandardMaterial({
        roughness: 0.78,
        metalness: 0.04,
        transparent: true,
        alphaTest: 0.03,
        side: THREE.DoubleSide,
        depthTest: true,
        depthWrite: true,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.garmentScene.add(mesh);

      this.templatePool.push({
        geometry,
        posAttr,
        normAttr,
        uvAttr,
        material,
        mesh,
        indexedReady: false,
      });
    }
    return this.templatePool[poolIdx]!;
  }

  private releaseTexEntry(entry: ThreeTexEntry): void {
    if (entry.texture) {
      entry.texture.dispose();
      entry.texture = null;
    }
  }

  private getOrLoadTexture(url: string): ThreeTexEntry | null {
    const trimmed = url.trim();
    if (!trimmed || typeof Image === 'undefined') return null;
    const hit = this.textureCache.get(trimmed);
    if (hit) {
      this.textureCache.delete(trimmed);
      this.textureCache.set(trimmed, hit);
      return hit;
    }

    const img = new Image();
    if (!trimmed.startsWith('data:') && !trimmed.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    const entry: ThreeTexEntry = {
      url: trimmed,
      image: img,
      texture: null,
      alphaProfile: null,
      loaded: false,
      failed: false,
    };

    img.onload = () => {
      if (this.disposed) return;
      if ((img.naturalWidth || img.width) <= 0 || (img.naturalHeight || img.height) <= 0) {
        entry.failed = true;
        return;
      }
      const prepared = prepareGarmentTextureSource(img);
      const tex = new THREE.Texture(prepared.source);
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.flipY = false;
      tex.generateMipmaps = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;

      entry.texture = tex;
      entry.alphaProfile = prepared.alphaProfile;
      entry.loaded = true;
    };
    img.onerror = () => {
      entry.failed = true;
    };
    img.src = trimmed;

    if (this.textureCache.size >= MAX_TEXTURE_LRU) {
      const oldest = this.textureCache.keys().next().value;
      if (oldest !== undefined) {
        const evicted = this.textureCache.get(oldest);
        if (evicted) this.releaseTexEntry(evicted);
        this.textureCache.delete(oldest);
      }
    }
    this.textureCache.set(trimmed, entry);
    return entry;
  }

  private releaseGlbEntry(entry: GlbCacheEntry): void {
    this.glbStageGroup.remove(entry.pivot);
    disposeObject3D(entry.pivot as unknown as DisposableObject3D);
    entry.modelRoot = null;
    entry.materials = [];
  }

  private getOrLoadGlb(url: string, colorHex = ''): GlbCacheEntry | null {
    const trimmed = url.trim();
    if (!trimmed || typeof window === 'undefined') return null;
    const cacheKey = trimmed + colorHex;
    const hit = this.glbCache.get(cacheKey);
    if (hit) {
      this.glbCache.delete(cacheKey);
      this.glbCache.set(cacheKey, hit);
      return hit;
    }

    const pivot = new THREE.Group();
    pivot.visible = false;
    this.glbStageGroup.add(pivot);

    const entry: GlbCacheEntry = {
      url: trimmed,
      pivot,
      modelRoot: null,
      rawWidth: 1,
      rawHeight: 1,
      rawCenter: new THREE.Vector3(),
      rawMaxY: 0.5,
      armRig: null,
      materials: [],
      loaded: false,
      failed: false,
    };

    getGltfLoader().load(
      trimmed,
      (gltf) => {
        if (this.disposed) {
          disposeObject3D(gltf.scene as unknown as DisposableObject3D);
          return;
        }
        const root = gltf.scene;
        root.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(root);
        if (box.isEmpty()) {
          entry.failed = true;
          return;
        }
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        entry.rawWidth = Math.max(1e-3, size.x);
        entry.rawHeight = Math.max(1e-3, size.y);
        entry.rawCenter.copy(center);
        entry.rawMaxY = box.max.y;

        entry.armRig = readGarmentArmRig(root);
        // Shift model inside pivot so its shoulder line (or top collar center without a rig) is at local (0, 0, 0)
        if (entry.armRig) root.position.copy(entry.armRig.shoulderCenter).negate();
        else root.position.set(-center.x, -box.max.y, -center.z);

        const mats = new Set<THREE.Material>();
        root.traverse((node) => {
          const meshNode = node as THREE.Mesh;
          if (meshNode.isMesh && meshNode.material) {
            meshNode.frustumCulled = false; // culling bounds ignore raised arms
            const list = Array.isArray(meshNode.material)
              ? meshNode.material
              : [meshNode.material];
            for (const m of list) {
              m.side = THREE.DoubleSide;
              m.depthTest = true;
              m.depthWrite = true;
              mats.add(m);
            }
          }
        });

        entry.materials = Array.from(mats);
        if (colorHex) paintVariantColor(entry.materials as THREE.MeshStandardMaterial[], colorHex);
        entry.modelRoot = root;
        pivot.add(root);
        entry.loaded = true;
      },
      undefined,
      () => {
        entry.failed = true;
      },
    );

    if (this.glbCache.size >= MAX_GLB_LRU) {
      const oldest = this.glbCache.keys().next().value;
      if (oldest !== undefined) {
        const evicted = this.glbCache.get(oldest);
        if (evicted) this.releaseGlbEntry(evicted);
        this.glbCache.delete(oldest);
      }
    }
    this.glbCache.set(cacheKey, entry);
    return entry;
  }

  private updateTemplateNodeFromMeshData(
    node: TemplateMeshSlotNode,
    meshData: Volumetric3DGarmentMeshData,
    tex: THREE.Texture,
    opacity: number,
    layer: LiveGarmentRigLayerLike,
    enableLighting: boolean,
  ): void {
    const srcPos = meshData.positions;
    const srcNorm = meshData.normals;
    const dstPos = node.posAttr.array as Float32Array;
    const dstNorm = node.normAttr.array as Float32Array;
    const vertCount = srcPos.length / 3;

    // Convert canvas-downward Y to right-handed Three.js +Y up world space
    for (let i = 0; i < vertCount; i += 1) {
      const o = i * 3;
      dstPos[o] = srcPos[o]!;
      dstPos[o + 1] = -srcPos[o + 1]!;
      dstPos[o + 2] = srcPos[o + 2]!;

      dstNorm[o] = srcNorm[o]!;
      dstNorm[o + 1] = -srcNorm[o + 1]!;
      dstNorm[o + 2] = srcNorm[o + 2]!;
    }
    (node.uvAttr.array as Float32Array).set(meshData.uvs);

    if (!node.indexedReady) {
      const srcIdx = meshData.indices;
      const flipped = new Uint16Array(srcIdx.length);
      for (let i = 0; i < srcIdx.length; i += 3) {
        flipped[i] = srcIdx[i]!;
        flipped[i + 1] = srcIdx[i + 2]!;
        flipped[i + 2] = srcIdx[i + 1]!;
      }
      node.geometry.setIndex(new THREE.BufferAttribute(flipped, 1));
      node.indexedReady = true;
    }

    node.posAttr.needsUpdate = true;
    node.normAttr.needsUpdate = true;
    node.uvAttr.needsUpdate = true;

    const mean = clamp(normalizeGarmentLuminanceMean(layer.luminanceMean), 65, 225);
    const bright = enableLighting
      ? clamp(1 + ((this.ambientLuma - mean) / 255) * 0.42, 0.78, 1.2)
      : 1;
    const warmth = enableLighting
      ? clamp((this.ambientRgb[0] - this.ambientRgb[2]) / 255, -0.1, 0.14)
      : 0;

    node.material.map = tex;
    node.material.color.setRGB(
      clamp(bright * (1 + warmth * 0.25), 0.7, 1.25),
      clamp(bright, 0.7, 1.22),
      clamp(bright * (1 - warmth * 0.25), 0.7, 1.25),
    );
    node.material.opacity = clamp(opacity, 0, 1);
    node.material.depthWrite = opacity >= 0.55;
    node.material.needsUpdate = true;
    node.mesh.renderOrder = SLOT_Z_ORDER[layer.slot] ?? 3;
    node.mesh.visible = opacity > 0.01;
  }

  private positionAndPoseGlbEntry(
    entry: GlbCacheEntry,
    layer: LiveGarmentRigLayerLike,
    pose: TorsoTransformMetrics,
    fitMode: LiveGarmentFitMode | undefined,
    worldLandmarks:
      | ReadonlyArray<NormalizedPoseLandmark | RawPoseLandmarkLike>
      | null
      | undefined,
    opacity: number,
  ): void {
    const fitScale = resolveGarmentFitScale(fitMode);
    const shW = Math.max(24, pose.shoulderWidth);
    const slot = layer.slot ?? 'upper';
    const angles = resolveTorso3DAngles(pose, worldLandmarks);
    // A still photo has no metric landmarks, and yaw from image depth alone overshoots about twofold
    const yawRad = worldLandmarks ? angles.yawRad : angles.yawRad * 0.5;

    const widthMult =
      slot === 'outerwear' ? 1.38 : slot === 'lower' ? 1.18 : 1.28;
    const targetSpan = (slot === 'lower' ? pose.hipWidth : shW) * widthMult * fitScale;
    const uniformScale = targetSpan / Math.max(1e-3, entry.rawWidth);

    const slotZOffset =
      (slot === 'lower'
        ? -0.025
        : slot === 'onePiece'
          ? 0
          : slot === 'upper'
            ? 0.015
            : 0.048) * shW;

    const topRise = slot === 'outerwear' ? shW * 0.14 : shW * 0.11;
    const anchorX =
      slot === 'lower'
        ? pose.hipCenter.x + Math.sin(pose.shoulderRollRad) * pose.torsoHeight * 0.14
        : pose.shoulderCenter.x + Math.sin(pose.shoulderRollRad) * topRise;
    const anchorYDown =
      slot === 'lower'
        ? pose.hipCenter.y - Math.cos(pose.shoulderRollRad) * pose.torsoHeight * 0.14
        : pose.shoulderCenter.y - Math.cos(pose.shoulderRollRad) * topRise;

    let rollRad = pose.shoulderRollRad;
    if (entry.armRig) {
      // Lean with the spine: following tilted shoulders would swing the hem away from the hips
      rollRad = Math.atan2(
        pose.shoulderCenter.x - pose.hipCenter.x,
        pose.hipCenter.y - pose.shoulderCenter.y,
      );
      const { shoulderWidth, torsoHeight } = entry.armRig;
      const heightScale = pose.torsoHeight / torsoHeight;
      // Yaw is a rough guess, so a turned body must not stretch or squeeze the garment too far
      const widthScale =
        fitScale *
        clamp(
          shW / (shoulderWidth * Math.cos(yawRad)),
          heightScale * 0.88,
          heightScale * 1.15,
        );
      entry.pivot.position.set(pose.shoulderCenter.x, -pose.shoulderCenter.y, slotZOffset);
      entry.pivot.scale.set(widthScale, heightScale, widthScale);
    } else {
      entry.pivot.position.set(anchorX, -anchorYDown, slotZOffset);
      entry.pivot.scale.setScalar(uniformScale);
    }

    // Right-handed Three.js orientation (+X right, +Y up, +Z toward camera)
    this.tmpEuler.set(angles.pitchRad, -yawRad, -rollRad, 'YXZ');
    entry.pivot.quaternion.setFromEuler(this.tmpEuler);

    if (entry.armRig) {
      // The model faces the camera, so its right arm is on the left of the screen
      aimGarmentArm(entry.pivot, entry.armRig.right, [pose.shoulderLeft, pose.elbowLeft, pose.wristLeft]);
      aimGarmentArm(entry.pivot, entry.armRig.left, [pose.shoulderRight, pose.elbowRight, pose.wristRight]);
    }

    const clampedAlpha = clamp(opacity, 0, 1);
    for (const mat of entry.materials) {
      mat.transparent = clampedAlpha < 0.995;
      mat.opacity = clampedAlpha;
      mat.alphaTest = 0.03;
    }
    // On every node: three.js sorts by the innermost Group, so an order on the pivot alone is ignored
    const drawOrder = layer.zOrder ?? SLOT_Z_ORDER[slot] ?? 3;
    entry.modelRoot!.traverse((node) => {
      node.renderOrder = drawOrder;
    });
    entry.pivot.visible = clampedAlpha > 0.01;
  }

  /** For still previews. `UNAVAILABLE`: a 3D file failed, or has no arm bones to follow the customer's arms. */
  public get previewState(): 'LOADING' | 'READY' | 'UNAVAILABLE' {
    const entries = [...this.glbCache.values()];
    if (entries.some((entry) => entry.failed || (entry.loaded && !entry.armRig))) return 'UNAVAILABLE';
    return entries.every((entry) => entry.loaded) ? 'READY' : 'LOADING';
  }

  public renderToCanvas(
    source: HTMLVideoElement | HTMLImageElement,
    landmarks: ReadonlyArray<NormalizedPoseLandmark> | null | undefined,
    layers: ReadonlyArray<LiveGarmentRigLayerLike>,
    opts: RenderLiveFrameOptions = {},
  ): TorsoTransformMetrics | null {
    if (this.disposed || this.contextLost) return null;
    const gl = this.renderer.getContext();
    if (!gl || gl.isContextLost()) return null;

    const canvasW = this.canvasEl.width;
    const canvasH = this.canvasEl.height;
    const isVideo = 'videoWidth' in source;
    const srcW = isVideo ? source.videoWidth : source.naturalWidth;
    const srcH = isVideo ? source.videoHeight : source.naturalHeight;
    if (
      canvasW <= 0 ||
      canvasH <= 0 ||
      srcW <= 0 ||
      srcH <= 0 ||
      (isVideo && source.readyState < 2)
    ) {
      return null;
    }

    this.syncCameraAndViewport(canvasW, canvasH);

    const mirrorX = opts.mirrorX ?? true;
    const mirrorFlag = mirrorX ? 1 : 0;
    const nowMs =
      opts.timestampMs ??
      (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const fadeDur = clamp(opts.crossfadeDurationMs ?? 240, 80, 290);
    const enableOcclusion = opts.enableOcclusion ?? true;
    const enableLighting = opts.enableLightingMatch ?? true;
    this.frameCounter += 1;

    const crop = computeAspectCoverCrop(srcW, srcH, canvasW, canvasH);
    const cropU = crop.cropX / srcW;
    const cropV = crop.cropY / srcH;
    const cropW = crop.cropW / srcW;
    const cropH = crop.cropH / srcH;

    // Pass 1: Mirrored aspect-cover webcam background quad
    this.uploadSourceFrame(source);
    (this.bgMat.uniforms.uCrop!.value as THREE.Vector4).set(
      cropU,
      cropV,
      cropW,
      cropH,
    );
    this.bgMat.uniforms.uMirror!.value = mirrorFlag;

    this.renderer.clear(true, true, true);
    this.renderer.render(this.bgScene, this.orthoCam);

    // Ambient room lighting probe every 30 frames -> tints Three.js 3D lights
    if (enableLighting && this.frameCounter % 30 === 1 && typeof document !== 'undefined') {
      if (!this.probeCanvas) {
        this.probeCanvas = document.createElement('canvas');
        this.probeCanvas.width = 24;
        this.probeCanvas.height = 32;
      }
      const rgb = sampleAmbientRgbFromCanvas(this.probeCanvas, source, crop);
      if (rgb) {
        this.ambientRgb = [
          lerp(this.ambientRgb[0], rgb[0], 0.28),
          lerp(this.ambientRgb[1], rgb[1], 0.28),
          lerp(this.ambientRgb[2], rgb[2], 0.28),
        ];
        this.ambientLuma = lerp(
          this.ambientLuma,
          0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2],
          0.28,
        );
        const nr = clamp(0.75 + (this.ambientRgb[0] / 255) * 0.35, 0.78, 1.15);
        const ng = clamp(0.75 + (this.ambientRgb[1] / 255) * 0.35, 0.78, 1.15);
        const nb = clamp(0.75 + (this.ambientRgb[2] / 255) * 0.35, 0.78, 1.15);
        this.hemiLight.color.setRGB(nr, ng, nb);
        this.keyLight.color.setRGB(nr, ng, nb);
        this.hemiLight.intensity = clamp(0.88 + (this.ambientLuma / 255) * 0.48, 0.85, 1.35);
      }
    }

    // Hide all pooled 3D meshes & GLB pivots prior to visibility assignment
    for (const node of this.templatePool) node.mesh.visible = false;
    this.glbCache.forEach((entry) => {
      entry.pivot.visible = false;
    });

    if (
      opts.showOriginalOnly ||
      !landmarks ||
      landmarks.length < 13 ||
      layers.length === 0
    ) {
      return null;
    }

    const effLm = opts.landmarksAlreadyAspectCovered
      ? landmarks
      : remapLandmarksForAspectCover(landmarks, srcW, srcH, canvasW, canvasH);
    const pose = computeTorsoTransformFromLandmarks(effLm, canvasW, canvasH, {
      mirrorX,
    });
    if (!pose.isValid) return pose;

    if (this.lastShoulderCenterX !== null) {
      this.smoothedSwayVelX = lerp(
        this.smoothedSwayVelX,
        pose.shoulderCenter.x - this.lastShoulderCenterX,
        0.22,
      );
    }
    this.lastShoulderCenterX = pose.shoulderCenter.x;

    // Pass 2: Z-ordered 3D volumetric garments & dual-mode .glb PBR assets
    const sorted = [...layers].sort(
      (a, b) =>
        (a.zOrder ?? SLOT_Z_ORDER[a.slot] ?? 3) -
        (b.zOrder ?? SLOT_Z_ORDER[b.slot] ?? 3),
    );
    const dynamics: GarmentMeshGridDynamics = {
      swayVelocityX: this.smoothedSwayVelX,
      timeSec: nowMs * 0.001,
    };

    let templateDrawIdx = 0;
    let riggedDrawn = false;
    for (let zIdx = 0; zIdx < sorted.length; zIdx += 1) {
      const layer = sorted[zIdx]!;
      const texUrl = layer.garmentRgbaDataUrl?.trim() ?? '';
      const glbUrl = layer.model3dUrl?.trim() || null;
      if (!texUrl && !glbUrl) continue;

      const assetKey = `${glbUrl ?? ''}||${texUrl}`;
      let fade = this.slotCrossfade.get(layer.slot);
      if (!fade) {
        fade = {
          currentKey: assetKey,
          currentTexUrl: texUrl,
          currentGlbUrl: glbUrl,
          prevTexUrl: null,
          prevGlbUrl: null,
          startedAtMs: nowMs - fadeDur,
        };
        this.slotCrossfade.set(layer.slot, fade);
      } else if (fade.currentKey !== assetKey) {
        fade.prevTexUrl = fade.currentTexUrl;
        fade.prevGlbUrl = fade.currentGlbUrl;
        fade.currentKey = assetKey;
        fade.currentTexUrl = texUrl;
        fade.currentGlbUrl = glbUrl;
        fade.startedAtMs = nowMs;
      }

      const t = clamp((nowMs - fade.startedAtMs) / fadeDur, 0, 1);
      if (t >= 1) {
        fade.prevTexUrl = null;
        fade.prevGlbUrl = null;
      }

      const drawAsset = (
        targetGlbUrl: string | null,
        targetTexUrl: string,
        alpha: number,
      ): boolean => {
        if (alpha <= 0.01) return false;
        if (targetGlbUrl) {
          const glbEntry = this.getOrLoadGlb(targetGlbUrl, layer.colorHex);
          if (glbEntry && glbEntry.loaded && !glbEntry.failed) {
            this.positionAndPoseGlbEntry(
              glbEntry,
              layer,
              pose,
              opts.fitMode,
              opts.worldLandmarks,
              alpha,
            );
            riggedDrawn ||= glbEntry.armRig !== null;
            return true;
          }
        }
        if (!targetTexUrl) return false;
        const texEntry = this.getOrLoadTexture(targetTexUrl);
        if (!texEntry || !texEntry.loaded || !texEntry.texture) return false;

        const meshData = buildVolumetric3DGarmentGeometry(layer, pose, {
          fitMode: opts.fitMode,
          worldLandmarks: opts.worldLandmarks,
          alphaProfile: texEntry.alphaProfile,
          dynamics,
          zLayerIndex: zIdx,
        });
        const slotNode = this.acquireTemplateSlotNode(templateDrawIdx);
        templateDrawIdx += 1;
        this.updateTemplateNodeFromMeshData(
          slotNode,
          meshData,
          texEntry.texture,
          alpha,
          layer,
          enableLighting,
        );
        return true;
      };

      const hasPrev = Boolean(fade.prevGlbUrl || fade.prevTexUrl) && t < 1;
      const curReady =
        (glbUrl && this.getOrLoadGlb(glbUrl, layer.colorHex)?.loaded) ||
        (texUrl && this.getOrLoadTexture(texUrl)?.loaded);

      if (hasPrev) {
        drawAsset(fade.prevGlbUrl, fade.prevTexUrl ?? '', curReady ? 1 - t : 1);
      }
      drawAsset(glbUrl, texUrl, hasPrev ? t : 1);
    }

    // An unseen body in the same pose hides what is behind the customer: back of the collar, jacket lining.
    // Flat template layers are blended after it and would lose the parts it covers, so they go without.
    const body =
      riggedDrawn && templateDrawIdx === 0 ? this.getOrLoadGlb(CANONICAL_MALE_AVATAR_GLB_URL) : null;
    if (body?.loaded) {
      this.positionAndPoseGlbEntry(
        body,
        { slot: 'upper', zOrder: SLOT_Z_ORDER.upper - 0.5, garmentRgbaDataUrl: '' },
        pose,
        opts.fitMode,
        opts.worldLandmarks,
        1,
      );
      for (const mat of body.materials) mat.colorWrite = false;
    }

    this.renderer.clearDepth();
    this.renderer.render(this.garmentScene, this.perspCam);

    // Pass 3: Foreground compact wrist/palm & chin occlusion (preserves 100% of 3D chest!)
    if (enableOcclusion) {
      const handRad = clamp(pose.shoulderWidth * 0.068, 10, 24);
      const zTh = pose.chestPlaneZ - 0.035;
      const lOn = pose.wristLeft.visibility >= 0.45 && pose.wristLeft.z < zTh;
      const rOn = pose.wristRight.visibility >= 0.45 && pose.wristRight.z < zTh;
      const fOn = pose.nose.visibility >= 0.4;

      if (lOn || rOn || fOn) {
        const collarCeilingY = Math.min(
          pose.chin.y + pose.shoulderWidth * 0.04,
          pose.shoulderCenter.y - pose.shoulderWidth * 0.12,
        );
        const fCx = lerp(pose.nose.x, pose.chin.x, 0.32);
        const fCy = Math.min(
          collarCeilingY - 10,
          pose.shoulderCenter.y - pose.shoulderWidth * 0.24,
          lerp(pose.nose.y, pose.chin.y, 0.2),
        );
        const fRx = pose.headRadius * 0.98;
        const fRy = clamp(
          Math.min(pose.headRadius * 1.18, collarCeilingY - fCy),
          10,
          pose.headRadius * 1.22,
        );

        (this.occMat.uniforms.uCrop!.value as THREE.Vector4).set(
          cropU,
          cropV,
          cropW,
          cropH,
        );
        this.occMat.uniforms.uMirror!.value = mirrorFlag;
        (this.occMat.uniforms.uSize!.value as THREE.Vector2).set(canvasW, canvasH);
        (this.occMat.uniforms.uHandL!.value as THREE.Vector4).set(
          pose.wristLeft.x,
          pose.wristLeft.y,
          pose.wristLeft.x + pose.leftForearmVec.x * 0.32,
          pose.wristLeft.y + pose.leftForearmVec.y * 0.32,
        );
        (this.occMat.uniforms.uHandR!.value as THREE.Vector4).set(
          pose.wristRight.x,
          pose.wristRight.y,
          pose.wristRight.x + pose.rightForearmVec.x * 0.32,
          pose.wristRight.y + pose.rightForearmVec.y * 0.32,
        );
        (this.occMat.uniforms.uHandRad!.value as THREE.Vector2).set(
          lOn ? handRad : 0,
          rOn ? handRad : 0,
        );
        (this.occMat.uniforms.uFace!.value as THREE.Vector4).set(
          fCx,
          fCy,
          fOn ? fRx : 0,
          fOn ? fRy : 0,
        );
        (this.occMat.uniforms.uFaceRot!.value as THREE.Vector2).set(
          Math.cos(pose.shoulderRollRad),
          Math.sin(pose.shoulderRollRad),
        );

        this.renderer.render(this.occScene, this.orthoCam);
      }
    }

    return pose;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvasEl.removeEventListener('webglcontextlost', this.onContextLost, false);

    this.textureCache.forEach((entry) => this.releaseTexEntry(entry));
    this.textureCache.clear();

    this.glbCache.forEach((entry) => this.releaseGlbEntry(entry));
    this.glbCache.clear();

    for (const node of this.templatePool) {
      this.garmentScene.remove(node.mesh);
      node.geometry.dispose();
      node.material.dispose();
    }
    this.templatePool.length = 0;

    this.quadGeo.dispose();
    this.bgMat.dispose();
    this.occMat.dispose();
    this.sourceTex?.dispose();
    this.slotCrossfade.clear();
    this.lastShoulderCenterX = null;
    this.smoothedSwayVelX = 0;

    if (this.probeCanvas) {
      this.probeCanvas.width = 0;
      this.probeCanvas.height = 0;
      this.probeCanvas = null;
    }

    this.renderer.dispose();
  }
}

/**
 * Prefers Three.js 3D volumetric + `.glb` PBR renderer (`backend: 'three3d'`)
 * and falls back seamlessly to a cached Canvas 2D adapter (`backend: 'canvas2d'`).
 */
export function createOptimalLiveGarmentRenderer(
  canvasEl: HTMLCanvasElement,
): LiveMirrorCanvasRenderer {
  try {
    return new ThreeLiveGarmentRenderer(canvasEl);
  } catch {
    const fallback = new LiveGarmentMeshRenderer();
    const ctx = canvasEl.getContext('2d');
    return {
      backend: 'canvas2d',
      renderToCanvas: (videoEl, landmarks, layers, opts) =>
        ctx ? fallback.renderFrame(ctx, videoEl, landmarks, layers, opts) : null,
      dispose: () => fallback.dispose(),
    };
  }
}
