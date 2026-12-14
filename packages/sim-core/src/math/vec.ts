import type { Vec2, Vec3 } from '../types/common.js';

export const TWO_PI = Math.PI * 2;
export const HALF_PI = Math.PI * 0.5;

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Wraps an angle in radians into (-PI, PI]. */
export function wrapAngle(rad: number): number {
  let a = (rad + Math.PI) % TWO_PI;
  if (a <= 0) a += TWO_PI;
  return a - Math.PI;
}

/** Shortest signed angular difference from `from` to `to` in (-PI, PI]. */
export function angleDiff(from: number, to: number): number {
  return wrapAngle(to - from);
}

export function vec2(x: number, z: number): Vec2 {
  return { x, z };
}

export function vec3(x: number, y: number, z: number): Vec3 {
  return { x, y, z };
}

export function cloneVec3(v: Readonly<Vec3>): Vec3 {
  return { x: v.x, y: v.y, z: v.z };
}

export function add3(a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub3(a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale3(v: Readonly<Vec3>, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
}

export function dot3(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross3(a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function lenSq3(v: Readonly<Vec3>): number {
  return v.x * v.x + v.y * v.y + v.z * v.z;
}

export function len3(v: Readonly<Vec3>): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

export function normalize3(v: Readonly<Vec3>): Vec3 {
  const l = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  if (l < 1e-12) return { x: 0, y: 0, z: -1 };
  const inv = 1 / l;
  return { x: v.x * inv, y: v.y * inv, z: v.z * inv };
}

export function distSq3D(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  return dx * dx + dy * dy + dz * dz;
}

export function dist3D(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function distSq2D(
  a: Readonly<{ x: number; z: number }>,
  b: Readonly<{ x: number; z: number }>,
): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  return dx * dx + dz * dz;
}

export function dist2D(
  a: Readonly<{ x: number; z: number }>,
  b: Readonly<{ x: number; z: number }>,
): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  return Math.sqrt(dx * dx + dz * dz);
}

export function len2D(x: number, z: number): number {
  return Math.sqrt(x * x + z * z);
}

export function dot2D(ax: number, az: number, bx: number, bz: number): number {
  return ax * bx + az * bz;
}

/**
 * Three.js right-handed Y-up look vector.
 * yaw = 0 faces -Z; positive yaw turns LEFT (CCW in XZ); positive pitch looks UP.
 */
export function lookDir(yaw: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch);
  return {
    x: -Math.sin(yaw) * cp,
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * cp,
  };
}

/** Horizontal forward unit vector in XZ for given yaw. */
export function forward2D(yaw: number): Vec2 {
  return {
    x: -Math.sin(yaw),
    z: -Math.cos(yaw),
  };
}

/** Horizontal right unit vector in XZ for given yaw. */
export function right2D(yaw: number): Vec2 {
  return {
    x: Math.cos(yaw),
    z: -Math.sin(yaw),
  };
}

/** Desired yaw from `from` looking toward `to` under right-handed Y-up convention. */
export function yawToTarget(
  from: Readonly<{ x: number; z: number }>,
  to: Readonly<{ x: number; z: number }>,
): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

/** Desired pitch from `from` looking toward `to` (positive looks up). */
export function pitchToTarget(from: Readonly<Vec3>, to: Readonly<Vec3>): number {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const horiz = Math.sqrt(dx * dx + dz * dz);
  return Math.atan2(dy, horiz);
}

export interface BallisticThrowSolution {
  yaw: number;
  pitch: number;
  flightSeconds: number;
}

const DEFAULT_THROW_SPEED = 18.2;
const DEFAULT_THROW_GRAVITY = 10.6;
const DEFAULT_THROW_UP_BOOST = 3.0;
const DEFAULT_THROW_SPAWN_OFFSET = 0.25;
const DEFAULT_FLASH_FUSE_SECONDS = 1.4;

/**
 * Analytical/numerical ballistic throw solver matching `throwUtility` kinematics
 * (forward throwSpeed + vertical up-boost + muzzle spawn offset).
 * Returns yaw & pitch clamped within [-1.2, 1.2] to land near `targetPos`, with
 * graceful max-range fallback pitch if `targetPos` lies beyond direct ballistic arc.
 */
export function solveBallisticThrow(
  fromEye: Readonly<Vec3>,
  targetPos: Readonly<Vec3>,
  throwSpeed = DEFAULT_THROW_SPEED,
  gravity = DEFAULT_THROW_GRAVITY,
): BallisticThrowSolution | null {
  if (throwSpeed <= 0.1 || gravity <= 0.1) return null;

  const dx = targetPos.x - fromEye.x;
  const dz = targetPos.z - fromEye.z;
  const horizDist = Math.sqrt(dx * dx + dz * dz);
  const yaw = horizDist > 1e-6 ? yawToTarget(fromEye, targetPos) : 0;

  if (horizDist < 0.35) {
    return { yaw, pitch: -1.1, flightSeconds: 0.2 };
  }

  const evalY = (pitch: number): { y: number; t: number } => {
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const vHoriz = Math.max(0.05, throwSpeed * cp);
    const dHoriz = Math.max(0, horizDist - DEFAULT_THROW_SPAWN_OFFSET * cp);
    const t = dHoriz / vHoriz;
    const y0 = fromEye.y + DEFAULT_THROW_SPAWN_OFFSET * sp;
    const vy0 = throwSpeed * sp + DEFAULT_THROW_UP_BOOST;
    return {
      y: y0 + vy0 * t - 0.5 * gravity * t * t,
      t,
    };
  };

  // Scan [-1.2, 1.2] to locate the peak reachable elevation and lower-arc root
  const minPitch = -1.2;
  const maxPitch = 1.2;
  const samples = 48;
  let bestPeakPitch = 0.55;
  let bestPeakY = -Infinity;

  let prevPitch = minPitch;
  let prevDiff = evalY(minPitch).y - targetPos.y;
  let bracketLo = minPitch;
  let bracketHi = maxPitch;
  let foundRoot = false;

  for (let i = 0; i <= samples; i++) {
    const p = minPitch + ((maxPitch - minPitch) * i) / samples;
    const res = evalY(p);
    if (res.y > bestPeakY) {
      bestPeakY = res.y;
      bestPeakPitch = p;
    }
    const diff = res.y - targetPos.y;
    if (!foundRoot && i > 0 && prevDiff <= 0 && diff >= 0) {
      bracketLo = prevPitch;
      bracketHi = p;
      foundRoot = true;
    }
    prevPitch = p;
    prevDiff = diff;
  }

  if (foundRoot) {
    // Bisect to < 1e-6 precision on the faster direct lower-arc branch
    let lo = bracketLo;
    let hi = bracketHi;
    for (let iter = 0; iter < 24; iter++) {
      const mid = 0.5 * (lo + hi);
      if (evalY(mid).y - targetPos.y < 0) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const finalPitch = clamp(0.5 * (lo + hi), minPitch, maxPitch);
    const finalEval = evalY(finalPitch);
    return {
      yaw,
      pitch: finalPitch,
      flightSeconds: finalEval.t,
    };
  }

  // Fallback: if even minimum pitch overshoots (target steep below), use minPitch;
  // if target is beyond max range, use peak-reach pitch.
  const fallbackPitch =
    evalY(minPitch).y > targetPos.y
      ? minPitch
      : clamp(bestPeakPitch, minPitch, maxPitch);
  const fallbackEval = evalY(fallbackPitch);
  return {
    yaw,
    pitch: fallbackPitch,
    flightSeconds: fallbackEval.t,
  };
}

/**
 * Solves a high-arc mid-air sky pop-flash trajectory that detonates cleanly in mid-air
 * at `t = fuseSeconds` (~1.4s) above `targetFloorPos` WITHOUT needing any wall bounce.
 * Guarantees mid-flight vertical clearance over slopes/ramps/parapets (e.g. Mid -> A Short).
 */
export function solveSkyFlashThrow(
  fromEye: Readonly<Vec3>,
  targetFloorPos: Readonly<Vec3>,
  desiredPopHeightAboveFloor = 2.8,
  fuseSeconds = DEFAULT_FLASH_FUSE_SECONDS,
  throwSpeed = DEFAULT_THROW_SPEED,
  gravity = DEFAULT_THROW_GRAVITY,
): BallisticThrowSolution {
  const dx = targetFloorPos.x - fromEye.x;
  const dz = targetFloorPos.z - fromEye.z;
  const horizDist = Math.sqrt(dx * dx + dz * dz);
  const yaw = horizDist > 1e-6 ? yawToTarget(fromEye, targetFloorPos) : 0;

  const targetPopY = Math.max(targetFloorPos.y + desiredPopHeightAboveFloor, fromEye.y + 1.4);
  const minPopY = targetFloorPos.y + 1.6;
  const maxEffectivePopY = targetFloorPos.y + 4.4;
  const minMidClearY = Math.max(fromEye.y + 0.4, targetFloorPos.y + 1.4);
  const maxReachHoriz = throwSpeed * 0.96 * fuseSeconds;
  const desiredHoriz = clamp(horizDist, 9.5, maxReachHoriz);

  const minPitch = 0.22; // >= +12.6 deg: never throw a low floor-skimming flash
  const maxPitch = 0.85; // keep sky pop-flashes in optimal blinding altitude (not 10m+ stratosphere)
  const samples = 64;

  let bestPitch = 0.42;
  let bestCost = Infinity;

  for (let i = 0; i <= samples; i++) {
    const p = minPitch + ((maxPitch - minPitch) * i) / samples;
    const cp = Math.cos(p);
    const sp = Math.sin(p);
    const y0 = fromEye.y + DEFAULT_THROW_SPAWN_OFFSET * sp;
    const vy0 = throwSpeed * sp + DEFAULT_THROW_UP_BOOST;

    const popHoriz = DEFAULT_THROW_SPAWN_OFFSET * cp + throwSpeed * cp * fuseSeconds;
    const popY = y0 + vy0 * fuseSeconds - 0.5 * gravity * fuseSeconds * fuseSeconds;

    const tMid = fuseSeconds * 0.45;
    const midY = y0 + vy0 * tMid - 0.5 * gravity * tMid * tMid;

    let cost = Math.abs(popHoriz - desiredHoriz) * 0.85;

    // Strongly forbid low/floor pops or stratosphere pops (> 4.4m above target floor)
    if (popY < minPopY) {
      cost += 40 + (minPopY - popY) * 14;
    } else if (popY > maxEffectivePopY) {
      cost += (popY - maxEffectivePopY) * 4.5;
    } else {
      cost += Math.abs(popY - targetPopY) * 1.1;
    }

    if (midY < minMidClearY) {
      cost += 28 + (minMidClearY - midY) * 10;
    }

    if (cost < bestCost) {
      bestCost = cost;
      bestPitch = p;
    }
  }

  return {
    yaw,
    pitch: bestPitch,
    flightSeconds: fuseSeconds,
  };
}

/**
 * Solves a low/flat through-door flashbang trajectory that sails cleanly beneath low doorway
 * lintels (e.g., B Doors 3.4m, Mid Doors 3.6m, B Tunnel Exit 3.6m, B Window 3.8m, A Doors 5.2m)
 * without smacking the overhead arch and bouncing back into the thrower's face.
 */
export function solveThroughDoorFlashThrow(
  fromEye: Readonly<Vec3>,
  targetFloorPos: Readonly<Vec3>,
  ceilingClearanceY = 3.4,
  fuseSeconds = DEFAULT_FLASH_FUSE_SECONDS,
  throwSpeed = DEFAULT_THROW_SPEED,
  gravity = DEFAULT_THROW_GRAVITY,
): BallisticThrowSolution {
  const dx = targetFloorPos.x - fromEye.x;
  const dz = targetFloorPos.z - fromEye.z;
  const horizDist = Math.sqrt(dx * dx + dz * dz);
  const yaw = horizDist > 1e-6 ? yawToTarget(fromEye, targetFloorPos) : 0;

  const maxAllowedPeakY = Math.max(fromEye.y + 0.35, ceilingClearanceY - 0.35);
  const desiredPitchLo = -0.04;
  const desiredPitchHi = 0.16;
  const samples = 32;

  let bestPitch = 0.04;
  let bestScore = -Infinity;

  for (let i = 0; i <= samples; i++) {
    const p = desiredPitchLo + ((desiredPitchHi - desiredPitchLo) * i) / samples;
    const sp = Math.sin(p);
    const y0 = fromEye.y + DEFAULT_THROW_SPAWN_OFFSET * sp;
    const vy0 = throwSpeed * sp + DEFAULT_THROW_UP_BOOST;
    // Peak height of parabola occurs at tPeak = max(0, vy0 / gravity)
    const tPeak = clamp(vy0 / gravity, 0, fuseSeconds);
    const peakY = y0 + vy0 * tPeak - 0.5 * gravity * tPeak * tPeak;
    const midT = Math.min(fuseSeconds * 0.55, Math.max(0.25, horizDist / Math.max(4, throwSpeed * Math.cos(p))));
    const passY = y0 + vy0 * midT - 0.5 * gravity * midT * midT;

    // Prefer the highest pitch that STILL clears safely beneath the doorway lintel
    const lintelViolation = Math.max(0, peakY - maxAllowedPeakY);
    const floorPenalty = Math.max(0, targetFloorPos.y + 0.55 - passY);
    const score = p * 2.0 - lintelViolation * 25.0 - floorPenalty * 8.0;
    if (score > bestScore) {
      bestScore = score;
      bestPitch = p;
    }
  }

  return {
    yaw,
    pitch: clamp(bestPitch, desiredPitchLo, desiredPitchHi),
    flightSeconds: fuseSeconds,
  };
}
