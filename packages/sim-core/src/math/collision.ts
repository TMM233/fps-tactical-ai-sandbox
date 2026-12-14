import type { HitRegion, Vec3 } from '../types/common.js';
import { clamp } from './vec.js';

export interface AABBHit {
  t: number;
  normal: Vec3;
}

export interface SphereHit {
  t: number;
  tExit: number;
  normal: Vec3;
}

export interface LocalHitboxDef {
  readonly region: HitRegion;
  readonly priority: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface AgentHitResult {
  t: number;
  point: Vec3;
  normal: Vec3;
  region: HitRegion;
}

export interface CirclePushResult {
  x: number;
  z: number;
  collided: boolean;
}

const EPS = 1e-10;

/**
 * Standing multi-hitbox layout in agent-local space (feet at y = 0, facing -Z, right = +X).
 * Capsule radius = 0.36m, standing height = 1.80m (eye 1.62m).
 * Higher priority wins when a single bullet penetrates an arm into chest/head.
 */
export const STANDING_HITBOXES: readonly LocalHitboxDef[] = Object.freeze([
  { region: 'head', priority: 4, minX: -0.14, maxX: 0.14, minY: 1.48, maxY: 1.80, minZ: -0.14, maxZ: 0.14 },
  { region: 'chest', priority: 3, minX: -0.22, maxX: 0.22, minY: 1.06, maxY: 1.48, minZ: -0.17, maxZ: 0.17 },
  { region: 'abdomen', priority: 2, minX: -0.20, maxX: 0.20, minY: 0.74, maxY: 1.06, minZ: -0.16, maxZ: 0.16 },
  { region: 'limb', priority: 1, minX: -0.22, maxX: 0.22, minY: 0.00, maxY: 0.74, minZ: -0.16, maxZ: 0.16 },
  { region: 'limb', priority: 1, minX: -0.34, maxX: -0.22, minY: 0.84, maxY: 1.42, minZ: -0.13, maxZ: 0.13 },
  { region: 'limb', priority: 1, minX: 0.22, maxX: 0.34, minY: 0.84, maxY: 1.42, minZ: -0.13, maxZ: 0.13 },
]);

/**
 * Crouched multi-hitbox layout in agent-local space (feet at y = 0, height = 1.25m, eye = 1.10m).
 */
export const CROUCHED_HITBOXES: readonly LocalHitboxDef[] = Object.freeze([
  { region: 'head', priority: 4, minX: -0.14, maxX: 0.14, minY: 0.96, maxY: 1.25, minZ: -0.14, maxZ: 0.14 },
  { region: 'chest', priority: 3, minX: -0.23, maxX: 0.23, minY: 0.64, maxY: 0.96, minZ: -0.18, maxZ: 0.18 },
  { region: 'abdomen', priority: 2, minX: -0.22, maxX: 0.22, minY: 0.38, maxY: 0.64, minZ: -0.18, maxZ: 0.18 },
  { region: 'limb', priority: 1, minX: -0.24, maxX: 0.24, minY: 0.00, maxY: 0.38, minZ: -0.20, maxZ: 0.20 },
  { region: 'limb', priority: 1, minX: -0.34, maxX: -0.23, minY: 0.54, maxY: 0.92, minZ: -0.14, maxZ: 0.14 },
  { region: 'limb', priority: 1, minX: 0.23, maxX: 0.34, minY: 0.54, maxY: 0.92, minZ: -0.14, maxZ: 0.14 },
]);

/**
 * Scalar slab-method ray-AABB intersection helper.
 * Returns entering distance `t` in [0, maxDistance] or -1 if no hit.
 * Writes hit normal into caller-supplied outNormal if provided (zero allocation in hot loops).
 */
export function rayIntersectAABBScalar(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  maxDistance: number,
  outNormal?: Vec3,
): number {
  let tMin = -Infinity;
  let tMax = maxDistance;
  let hitAxis = -1;
  let hitSign = 0;

  // X slab
  if (Math.abs(dx) < EPS) {
    if (ox < minX || ox > maxX) return -1;
  } else {
    const invD = 1 / dx;
    let t1 = (minX - ox) * invD;
    let t2 = (maxX - ox) * invD;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      hitAxis = 0;
      hitSign = sign;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1;
  }

  // Y slab
  if (Math.abs(dy) < EPS) {
    if (oy < minY || oy > maxY) return -1;
  } else {
    const invD = 1 / dy;
    let t1 = (minY - oy) * invD;
    let t2 = (maxY - oy) * invD;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      hitAxis = 1;
      hitSign = sign;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1;
  }

  // Z slab
  if (Math.abs(dz) < EPS) {
    if (oz < minZ || oz > maxZ) return -1;
  } else {
    const invD = 1 / dz;
    let t1 = (minZ - oz) * invD;
    let t2 = (maxZ - oz) * invD;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      hitAxis = 2;
      hitSign = sign;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1;
  }

  // Ray starts outside and box is completely behind ray, or starts on exiting face moving away.
  if (tMax <= 1e-6 || tMin > maxDistance) return -1;

  if (tMin >= 0) {
    if (outNormal) {
      outNormal.x = hitAxis === 0 ? hitSign : 0;
      outNormal.y = hitAxis === 1 ? hitSign : 0;
      outNormal.z = hitAxis === 2 ? hitSign : 0;
    }
    return tMin;
  }

  // Origin is strictly inside the box and moving inward: hit at t = 0.
  if (outNormal) {
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len > EPS) {
      outNormal.x = -dx / len;
      outNormal.y = -dy / len;
      outNormal.z = -dz / len;
    } else {
      outNormal.x = 0;
      outNormal.y = 1;
      outNormal.z = 0;
    }
  }
  return 0;
}

/** Fast slab-method ray-AABB intersection with hit distance and outward normal. */
export function rayIntersectAABB(
  origin: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  min: Readonly<Vec3>,
  max: Readonly<Vec3>,
  maxDistance: number,
): AABBHit | null {
  const normal: Vec3 = { x: 0, y: 0, z: 0 };
  const t = rayIntersectAABBScalar(
    origin.x,
    origin.y,
    origin.z,
    dir.x,
    dir.y,
    dir.z,
    min.x,
    min.y,
    min.z,
    max.x,
    max.y,
    max.z,
    maxDistance,
    normal,
  );
  if (t < 0) return null;
  return { t, normal };
}

/** Allocation-free boolean ray-AABB intersection test for LOS checks. */
export function rayHitsAABB(
  origin: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  min: Readonly<Vec3>,
  max: Readonly<Vec3>,
  maxDistance: number,
): boolean {
  return (
    rayIntersectAABBScalar(
      origin.x,
      origin.y,
      origin.z,
      dir.x,
      dir.y,
      dir.z,
      min.x,
      min.y,
      min.z,
      max.x,
      max.y,
      max.z,
      maxDistance,
    ) >= 0
  );
}

/**
 * Scalar ray-sphere intersection returning entering distance `t` in [0, maxDistance] or -1.
 * If the ray origin lies inside the sphere, returns 0 (smoke occludes from inside).
 */
export function rayIntersectSphereScalar(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  maxDistance: number,
): number {
  if (radius <= 0) return -1;
  const ocx = ox - cx;
  const ocy = oy - cy;
  const ocz = oz - cz;
  const a = dx * dx + dy * dy + dz * dz;
  if (a < EPS) return -1;
  const halfB = ocx * dx + ocy * dy + ocz * dz;
  const c = ocx * ocx + ocy * ocy + ocz * ocz - radius * radius;
  const disc = halfB * halfB - a * c;
  if (disc < 0) return -1;
  const sqrtDisc = Math.sqrt(disc);
  const invA = 1 / a;
  const t0 = (-halfB - sqrtDisc) * invA;
  const t1 = (-halfB + sqrtDisc) * invA;
  if (t1 < 0 || t0 > maxDistance) return -1;
  return t0 >= 0 ? t0 : 0;
}

/** Ray-sphere intersection (used for smoke cloud occlusion). */
export function rayIntersectSphere(
  origin: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  center: Readonly<Vec3>,
  radius: number,
  maxDistance: number,
): SphereHit | null {
  if (radius <= 0) return null;
  const ocx = origin.x - center.x;
  const ocy = origin.y - center.y;
  const ocz = origin.z - center.z;
  const a = dir.x * dir.x + dir.y * dir.y + dir.z * dir.z;
  if (a < EPS) return null;
  const halfB = ocx * dir.x + ocy * dir.y + ocz * dir.z;
  const c = ocx * ocx + ocy * ocy + ocz * ocz - radius * radius;
  const disc = halfB * halfB - a * c;
  if (disc < 0) return null;
  const sqrtDisc = Math.sqrt(disc);
  const invA = 1 / a;
  const t0 = (-halfB - sqrtDisc) * invA;
  const t1 = (-halfB + sqrtDisc) * invA;
  if (t1 < 0 || t0 > maxDistance) return null;

  const t = t0 >= 0 ? t0 : 0;
  const hx = origin.x + dir.x * t - center.x;
  const hy = origin.y + dir.y * t - center.y;
  const hz = origin.z + dir.z * t - center.z;
  const nLen = Math.sqrt(hx * hx + hy * hy + hz * hz);
  const normal: Vec3 =
    nLen > EPS
      ? { x: hx / nLen, y: hy / nLen, z: hz / nLen }
      : { x: 0, y: 1, z: 0 };

  return { t, tExit: t1, normal };
}

/**
 * Multi-hitbox ray-agent intersection (head / chest / abdomen / limb) oriented by agent yaw.
 * Performs a fast bounding-box early reject before checking individual hitboxes.
 * When a single shot passes through an arm into chest/head, prioritizes the higher-value region.
 */
export function rayIntersectAgent(
  origin: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  agentPos: Readonly<Vec3>,
  agentYaw: number,
  crouched: boolean,
  maxDistance: number,
): AgentHitResult | null {
  const relOx = origin.x - agentPos.x;
  const relOy = origin.y - agentPos.y;
  const relOz = origin.z - agentPos.z;

  const cosY = Math.cos(agentYaw);
  const sinY = Math.sin(agentYaw);

  // Transform ray into agent-local XZ frame (right = +X, backward = +Z, forward = -Z)
  const lox = relOx * cosY - relOz * sinY;
  const loy = relOy;
  const loz = relOx * sinY + relOz * cosY;

  const ldx = dir.x * cosY - dir.z * sinY;
  const ldy = dir.y;
  const ldz = dir.x * sinY + dir.z * cosY;

  const maxH = crouched ? 1.25 : 1.80;

  // Fast outer-envelope reject
  const broadT = rayIntersectAABBScalar(
    lox,
    loy,
    loz,
    ldx,
    ldy,
    ldz,
    -0.36,
    0,
    -0.22,
    0.36,
    maxH,
    0.22,
    maxDistance,
  );
  if (broadT < 0) return null;

  const boxes = crouched ? CROUCHED_HITBOXES : STANDING_HITBOXES;
  const tmpNormal: Vec3 = { x: 0, y: 0, z: 0 };

  let bestT = Infinity;
  let bestPriority = -1;
  let bestRegion: HitRegion = 'limb';
  let bestNx = 0;
  let bestNy = 1;
  let bestNz = 0;

  for (let i = 0; i < boxes.length; i++) {
    const hb = boxes[i]!;
    const t = rayIntersectAABBScalar(
      lox,
      loy,
      loz,
      ldx,
      ldy,
      ldz,
      hb.minX,
      hb.minY,
      hb.minZ,
      hb.maxX,
      hb.maxY,
      hb.maxZ,
      maxDistance,
      tmpNormal,
    );
    if (t < 0) continue;

    if (hb.priority > bestPriority || (hb.priority === bestPriority && t < bestT)) {
      bestPriority = hb.priority;
      bestT = t;
      bestRegion = hb.region;
      bestNx = tmpNormal.x;
      bestNy = tmpNormal.y;
      bestNz = tmpNormal.z;
    }
  }

  if (bestPriority < 0) return null;

  // Rotate local hit normal back to world space
  const worldNormal: Vec3 = {
    x: bestNx * cosY + bestNz * sinY,
    y: bestNy,
    z: -bestNx * sinY + bestNz * cosY,
  };

  return {
    t: bestT,
    point: {
      x: origin.x + dir.x * bestT,
      y: origin.y + dir.y * bestT,
      z: origin.z + dir.z * bestT,
    },
    normal: worldNormal,
    region: bestRegion,
  };
}

/**
 * Horizontal circle-vs-AABB push-out collision resolution in XZ plane.
 * Handles both exterior edge/corner overlap and interior containment via minimum penetration axis.
 */
export function resolveCircleVsAABB2D(
  cx: number,
  cz: number,
  radius: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): CirclePushResult {
  const closestX = clamp(cx, minX, maxX);
  const closestZ = clamp(cz, minZ, maxZ);
  const dx = cx - closestX;
  const dz = cz - closestZ;
  const distSq = dx * dx + dz * dz;

  if (distSq >= radius * radius) {
    return { x: cx, z: cz, collided: false };
  }

  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq);
    const push = radius - dist;
    const inv = 1 / dist;
    return {
      x: cx + dx * inv * push,
      z: cz + dz * inv * push,
      collided: true,
    };
  }

  // Circle center is inside the AABB: push out toward nearest face
  const penLeft = cx - minX;
  const penRight = maxX - cx;
  const penMinZ = cz - minZ;
  const penMaxZ = maxZ - cz;

  let minPen = penLeft;
  let outX = minX - radius;
  let outZ = cz;

  if (penRight < minPen) {
    minPen = penRight;
    outX = maxX + radius;
    outZ = cz;
  }
  if (penMinZ < minPen) {
    minPen = penMinZ;
    outX = cx;
    outZ = minZ - radius;
  }
  if (penMaxZ < minPen) {
    outX = cx;
    outZ = maxZ + radius;
  }

  return { x: outX, z: outZ, collided: true };
}
