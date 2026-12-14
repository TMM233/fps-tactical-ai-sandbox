import type { MapMetadata, TeamStructuredObservation, Vec3 } from '@sandbox/sim-core';

const TWO_PI = Math.PI * 2;
const NEAR_WALL_MAX_DIST = 14.0;
const SEAM_DEPTH_JUMP_MIN = 3.5;
const FAR_CORRIDOR_MIN_DIST = 5.0;
const SEAM_MAX_BASE_ANGLE_RAD = (55 * Math.PI) / 180;
const WALL_STARE_MAX_DIST = 2.6;
const UNCONDITIONAL_WALL_STARE_DIST = 2.4;
const OPEN_RAY_MIN_DIST = 4.5;
const WALL_STARE_SWEEP_MAX_RAD = (135 * Math.PI) / 180;
const MIN_PITCH_DIST = 4.0;
const MAX_PREAIM_PITCH = 0.35;
const STANDING_EYE_HEIGHT = 1.62;
const CROUCHED_EYE_HEIGHT = 1.1;
const TARGET_HEAD_HEIGHT = 1.56;

export interface CornerSeamPreAimResult {
  yaw: number;
  pitch: number;
  seamFound: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function wrapAngle(rad: number): number {
  let a = (rad + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
}

function rayIdxForAngle(angle: number, selfYaw: number, rayCount: number): number {
  const rel = wrapAngle(angle - selfYaw);
  const norm = rel < 0 ? rel + TWO_PI : rel;
  return Math.round((norm / TWO_PI) * rayCount) % rayCount;
}

function estimateProjectedGroundY(
  obs: TeamStructuredObservation,
  mapMeta: MapMetadata,
  yaw: number,
  seamDist: number,
): number {
  const self = obs.self;
  const zones = mapMeta.zones;
  if (!zones || zones.length === 0) return self.pos.y;

  const probeDist = Math.min(Math.max(5.0, seamDist * 0.65), 14.0);
  const probeX = self.pos.x - Math.sin(yaw) * probeDist;
  const probeZ = self.pos.z - Math.cos(yaw) * probeDist;

  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (
      z.id !== self.zoneId &&
      probeX >= z.min.x &&
      probeX <= z.max.x &&
      probeZ >= z.min.z &&
      probeZ <= z.max.z
    ) {
      return z.center.y;
    }
  }
  return self.pos.y;
}

/**
 * Pro-CS wall-corner seam pre-aiming strictly from legal 16-ray `obs.localRayDistances` + `mapMeta`:
 * 1. Detects depth-discontinuity wall-corner seams (near wall < 14m adjacent to deep corridor >= near + 3.5m & >= 5m)
 *    and places the crosshair on the open gap edge (~30% from wall ray toward corridor ray, scaled by `aimSkill`).
 * 2. Anti-Wall-Stare Guard: if no seam exists and `baseYaw` points into a close wall (< 2.6m),
 *    sweeps to the nearest open corridor ray (>= 4.5m) within +/-75 deg.
 * 3. Head-Level Pitch: aligns crosshair to true enemy head elevation across ramps/platforms.
 */
export function computeCornerSeamPreAim(
  obs: TeamStructuredObservation,
  mapMeta: MapMetadata,
  expectedThreatPos: Vec3 | null,
  fallbackYaw: number,
  aimSkill: number,
  prevLockedYaw?: number | null,
): CornerSeamPreAimResult {
  const self = obs.self;
  const clampedSkill = clamp(Number.isFinite(aimSkill) ? aimSkill : 0.5, 0, 1);
  const safeFallbackYaw = wrapAngle(Number.isFinite(fallbackYaw) ? fallbackYaw : self.yaw);
  const hasPrevLock =
    prevLockedYaw !== undefined && prevLockedYaw !== null && Number.isFinite(prevLockedYaw);
  const safePrevLock = hasPrevLock ? wrapAngle(prevLockedYaw) : 0;

  // 1. Expected threat bearing & elevation
  const threatHorizDist =
    expectedThreatPos !== null
      ? Math.hypot(expectedThreatPos.x - self.pos.x, expectedThreatPos.z - self.pos.z)
      : null;

  const baseYaw =
    expectedThreatPos !== null && threatHorizDist !== null && threatHorizDist >= 0.05
      ? wrapAngle(
          Math.atan2(-(expectedThreatPos.x - self.pos.x), -(expectedThreatPos.z - self.pos.z)),
        )
      : safeFallbackYaw;

  const selfEyeY = self.pos.y + (self.crouched ? CROUCHED_EYE_HEIGHT : STANDING_EYE_HEIGHT);

  const rays = obs.localRayDistances;
  const rayCount = rays ? rays.length : 0;

  let chosenYaw = baseYaw;
  let seamFound = false;
  let seamDist =
    threatHorizDist !== null && threatHorizDist >= 0.05 ? Math.max(MIN_PITCH_DIST, threatHorizDist) : 12.0;

  if (rayCount >= 4) {
    const rayStep = TWO_PI / rayCount;
    const baseRayIdx = rayIdxForAngle(baseYaw, self.yaw, rayCount);
    const rawBaseDist = rays[baseRayIdx] ?? 0;
    const rayDistAtBase = Number.isFinite(rawBaseDist) ? rawBaseDist : 0;
    const baseIsBlocked = rayDistAtBase < NEAR_WALL_MAX_DIST;

    // High-skill (0.8-0.9) hugs corner tightly (~28.6%-31.2% = ~6.4-7.0 deg past corner ray);
    // low-skill (0.25-0.45) drifts looser (~40%-45.5% = ~9-10.2 deg into corridor).
    const seamFraction = 0.26 + (1 - clampedSkill) * 0.26;

    // 2. Depth-discontinuity wall-corner seam scan across all adjacent ray pairs (i, (i + 1) % N)
    let bestScore = -Infinity;
    let bestAngleFromBase = Infinity;
    let bestAngleFromSelf = Infinity;
    let bestSeam: {
      yaw: number;
      nearIdx: number;
      nearDist: number;
      farDist: number;
    } | null = null;

    for (let i = 0; i < rayCount; i++) {
      const j = (i + 1) % rayCount;
      const dI = Number.isFinite(rays[i]) ? rays[i] : 0;
      const dJ = Number.isFinite(rays[j]) ? rays[j] : 0;
      if (dI === dJ) continue;

      let nearIdx: number;
      let nearDist: number;
      let farDist: number;
      let stepDir: 1 | -1; // +1 = CCW from near wall toward open corridor, -1 = CW

      if (dI < dJ) {
        nearIdx = i;
        nearDist = dI;
        farDist = dJ;
        stepDir = 1;
      } else {
        nearIdx = j;
        nearDist = dJ;
        farDist = dI;
        stepDir = -1;
      }

      if (
        nearDist >= NEAR_WALL_MAX_DIST ||
        farDist < FAR_CORRIDOR_MIN_DIST ||
        farDist < nearDist + SEAM_DEPTH_JUMP_MIN
      ) {
        continue;
      }

      // When standing right beside a close crate/wall (<2.4m), widen slightly into the open gap (0.54 = ~12.1 deg)
      // so the crosshair clears the close cover face smoothly instead of triggering a discontinuous 22.5 deg wall-stare snap!
      const effectiveFraction =
        nearDist < UNCONDITIONAL_WALL_STARE_DIST ? Math.max(seamFraction, 0.54) : seamFraction;

      const nearAngle = wrapAngle(self.yaw + nearIdx * rayStep);
      const seamYaw = wrapAngle(nearAngle + stepDir * rayStep * effectiveFraction);
      const angleFromBase = Math.abs(wrapAngle(seamYaw - baseYaw));
      if (angleFromBase > SEAM_MAX_BASE_ANGLE_RAD) {
        continue;
      }

      // Direction from seam toward the occluding near wall is -stepDir.
      const wallSideSign = -stepDir;
      const threatFromSeam = wrapAngle(baseYaw - seamYaw);
      const occludedBehindWall = threatFromSeam * wallSideSign > 0;

      const anglePenalty = (angleFromBase / SEAM_MAX_BASE_ANGLE_RAD) * 5.0;
      const occlusionBonus = occludedBehindWall ? (baseIsBlocked ? 2.2 : 1.4) : 0;
      const corridorDepthBonus = Math.min(farDist, 25.0) * 0.08;
      const jumpSharpnessBonus = Math.min(farDist - nearDist, 15.0) * 0.04;
      const nearCornerBonus =
        clamp((NEAR_WALL_MAX_DIST - nearDist) / NEAR_WALL_MAX_DIST, 0, 1) * 0.25;

      // Continuity hysteresis bonus: prevents symmetric left/right corridor wall seams from flipping +/-30 deg!
      let continuityBonus = 0;
      if (hasPrevLock) {
        const angleFromPrev = Math.abs(wrapAngle(seamYaw - safePrevLock));
        if (angleFromPrev <= 0.38) {
          continuityBonus = 1.65 * (1 - angleFromPrev / 0.38);
        }
      }

      const score =
        -anglePenalty +
        occlusionBonus +
        corridorDepthBonus +
        jumpSharpnessBonus +
        nearCornerBonus +
        continuityBonus;

      const angleFromSelf = Math.abs(wrapAngle(seamYaw - self.yaw));
      const isBetter =
        score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 &&
          (angleFromBase < bestAngleFromBase - 1e-9 ||
            (Math.abs(angleFromBase - bestAngleFromBase) <= 1e-9 &&
              angleFromSelf < bestAngleFromSelf - 1e-9)));

      if (isBetter) {
        bestScore = score;
        bestAngleFromBase = angleFromBase;
        bestAngleFromSelf = angleFromSelf;
        bestSeam = { yaw: seamYaw, nearIdx, nearDist, farDist };
      }
    }

    if (bestSeam !== null) {
      chosenYaw = bestSeam.yaw;
      seamFound = true;
      if (threatHorizDist !== null && threatHorizDist >= 0.05) {
        seamDist = Math.max(
          MIN_PITCH_DIST,
          Math.min(bestSeam.farDist, Math.max(bestSeam.nearDist + 1.5, threatHorizDist)),
        );
      } else {
        seamDist = Math.max(
          MIN_PITCH_DIST,
          Math.min(bestSeam.farDist, Math.max(bestSeam.nearDist + 2.5, bestSeam.farDist * 0.75)),
        );
      }
    } else {
      seamDist =
        threatHorizDist !== null && threatHorizDist >= 0.05
          ? Math.max(MIN_PITCH_DIST, threatHorizDist)
          : Math.max(MIN_PITCH_DIST, rayDistAtBase);
    }

    // 3. Anti-Wall-Stare Guard:
    // If no seam was found (or chosenYaw points into a close wall ray that is NOT our own valid seam's nearIdx),
    // shift onto the nearest open corridor ray (>= 4.5m) sweeping up to +/-135 deg!
    const chosenRayIdx = rayIdxForAngle(chosenYaw, self.yaw, rayCount);
    const rawChosenDist = rays[chosenRayIdx] ?? 0;
    const rayDistAtChosen = Number.isFinite(rawChosenDist) ? rawChosenDist : 0;
    const wallStareThreshold = seamFound ? UNCONDITIONAL_WALL_STARE_DIST : WALL_STARE_MAX_DIST;
    const ownValidSeamEdge = bestSeam !== null && chosenRayIdx === bestSeam.nearIdx;

    if (!ownValidSeamEdge && rayDistAtChosen < wallStareThreshold) {
      let bestOpenYaw: number | null = null;
      let bestOpenAngle = Infinity;
      let bestOpenDist = -Infinity;

      for (let i = 0; i < rayCount; i++) {
        const d = Number.isFinite(rays[i]) ? rays[i] : 0;
        if (d < OPEN_RAY_MIN_DIST) continue;
        const rayYaw = wrapAngle(self.yaw + i * rayStep);
        const angleFromBase = Math.abs(wrapAngle(rayYaw - baseYaw));
        if (angleFromBase > WALL_STARE_SWEEP_MAX_RAD) continue;

        if (
          angleFromBase < bestOpenAngle - 1e-9 ||
          (Math.abs(angleFromBase - bestOpenAngle) <= 1e-9 && d > bestOpenDist + 1e-9)
        ) {
          bestOpenAngle = angleFromBase;
          bestOpenDist = d;
          bestOpenYaw = rayYaw;
        }
      }

      if (bestOpenYaw !== null) {
        chosenYaw = bestOpenYaw;
        seamFound = false;
        seamDist =
          threatHorizDist !== null && threatHorizDist >= 0.05
            ? Math.max(MIN_PITCH_DIST, Math.min(bestOpenDist, threatHorizDist))
            : Math.max(MIN_PITCH_DIST, bestOpenDist);
      }
    }
  }

  // 4. Head-Level Pitch Calculation
  const targetGroundY =
    expectedThreatPos !== null
      ? expectedThreatPos.y
      : estimateProjectedGroundY(obs, mapMeta, chosenYaw, seamDist);
  const targetHeadY = targetGroundY + TARGET_HEAD_HEIGHT;
  const pitch = clamp(
    Math.atan2(targetHeadY - selfEyeY, Math.max(MIN_PITCH_DIST, seamDist)),
    -MAX_PREAIM_PITCH,
    MAX_PREAIM_PITCH,
  );

  return {
    yaw: chosenYaw,
    pitch,
    seamFound,
  };
}
