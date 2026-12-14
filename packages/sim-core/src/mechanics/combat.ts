import type { HitRegion, Vec3, WeaponId } from '../types/common.js';
import type {
  MapBackend,
  MapDefinition,
  MaterialKind,
  SmokeOccluder,
} from '../types/map.js';
import type { AgentState, ShotTracer } from '../types/world.js';
import type { SeededRng } from '../math/rng.js';
import { rayIntersectAgent } from '../math/collision.js';
import { add3, clamp, cloneVec3, lookDir, scale3, yawToTarget } from '../math/vec.js';
import {
  COUNTER_STRAFE_SPEED_THRESHOLD,
  getAgentEyePos,
  RUN_SPEED,
} from './movement.js';
import { SOUND_RADII } from './sound.js';
import type { SoundEmitFn } from './sound.js';
import { isWeaponId, WEAPON_SPECS } from './weapons.js';
import type { WeaponSpec } from './weapons.js';

export const ARMOR_ABSORPTION_RATIO = 0.35;
export const AWP_SCOPED_BASE_SPREAD = 0.001;
export const AWP_NOSCOPE_BASE_SPREAD = 0.042;
export const MAX_BULLET_PENETRATIONS = 2;
export const MIN_PENETRATION_DAMAGE_SCALE = 0.14;

export interface MaterialPenetrationSpec {
  readonly resistance: number;
  readonly entryLoss: number;
}

/**
 * CS2-inspired material penetration resistance table.
 * Lower resistance & entryLoss allow bullets to punch cleanly through doors and crate edges,
 * while thick sandstone/concrete/metal walls still block shots reliably.
 */
export const MATERIAL_PENETRATION: Readonly<Record<MaterialKind, MaterialPenetrationSpec>> =
  Object.freeze({
    wood: Object.freeze({ resistance: 0.8, entryLoss: 0.14 }),
    crate: Object.freeze({ resistance: 1.25, entryLoss: 0.22 }),
    sandstone: Object.freeze({ resistance: 2.5, entryLoss: 0.3 }),
    concrete: Object.freeze({ resistance: 2.75, entryLoss: 0.34 }),
    metal: Object.freeze({ resistance: 3.6, entryLoss: 0.42 }),
  });

export interface HitEvent {
  tick: number;
  simTime: number;
  attackerId: number;
  victimId: number;
  weapon: WeaponId;
  region: HitRegion;
  rawDamage: number;
  hpDamage: number;
  actualHpDamage?: number;
  armorDamage: number;
  killed: boolean;
  headshot: boolean;
  hitPos: Vec3;
  wallbang?: boolean;
  penetrations?: number;
}

export interface FireActionResult {
  fired: boolean;
  tracer: ShotTracer | null;
  hitEvents: HitEvent[];
  killedIds: number[];
}

/**
 * Computes angular bullet spread (radians std dev) based on stance, speed,
 * counter-strafe readiness, airborne state, and accumulated recoil.
 */
export function computeWeaponSpread(agent: AgentState, spec: WeaponSpec): number {
  if (spec.id === 'knife') return 0;

  const speed2D = Math.sqrt(agent.vel.x * agent.vel.x + agent.vel.z * agent.vel.z);
  const crouchScale = agent.crouched && agent.grounded ? 0.72 : 1.0;

  const moveFactor =
    agent.counterStrafeReady && agent.grounded
      ? 0
      : clamp(
          (speed2D - COUNTER_STRAFE_SPEED_THRESHOLD) /
            (RUN_SPEED - COUNTER_STRAFE_SPEED_THRESHOLD),
          0,
          1.35,
        );

  const baseSpread =
    spec.id === 'awp'
      ? agent.scopeLevel > 0
        ? AWP_SCOPED_BASE_SPREAD
        : AWP_NOSCOPE_BASE_SPREAD
      : spec.baseSpread;

  const airPenalty = agent.grounded ? 0 : 0.085;
  return (
    baseSpread * crouchScale +
    moveFactor * spec.moveSpreadPenalty +
    airPenalty +
    agent.recoilAccum * 0.65
  );
}

/**
 * Decays per-tick weapon cooldowns, recoil accumulation, and spawn protection,
 * and updates `agent.spreadCurrent` for observation/HUD display.
 */
export function decayWeaponTimers(agent: AgentState, dt: number): void {
  if (dt <= 0) return;

  const activeWeaponId = isWeaponId(agent.activeWeapon) ? agent.activeWeapon : null;
  const activeCooldownBefore = activeWeaponId ? agent.guns[activeWeaponId].cooldown : 0;

  const weaponIds: readonly WeaponId[] = ['ak47', 'm4a1', 'awp', 'usp', 'knife'];
  for (let i = 0; i < weaponIds.length; i++) {
    const gun = agent.guns[weaponIds[i]!];
    if (gun.cooldown > 0) {
      gun.cooldown = Math.max(0, gun.cooldown - dt);
    }
  }

  const activeSpec = activeWeaponId ? WEAPON_SPECS[activeWeaponId] : WEAPON_SPECS.usp;

  // Only decay recoil for time elapsed AFTER the active weapon's shot cooldown finishes
  // so sustained full-auto spray accumulates recoil smoothly while burst pauses recover cleanly.
  if (agent.recoilAccum > 0) {
    const recoveryDt = Math.max(0, dt - activeCooldownBefore);
    if (recoveryDt > 0) {
      agent.recoilAccum = Math.max(
        0,
        agent.recoilAccum - activeSpec.recoilDecayPerSec * recoveryDt,
      );
    }
  }
  if (agent.spawnProtection > 0) {
    agent.spawnProtection = Math.max(0, agent.spawnProtection - dt);
  }

  agent.spreadCurrent = computeWeaponSpread(agent, activeSpec);
}

/** Initiates a manual or automatic reload if active weapon can be reloaded. */
export function startReload(agent: AgentState, emitSound?: SoundEmitFn): boolean {
  if (!agent.alive || !isWeaponId(agent.activeWeapon)) return false;
  const weapon = agent.activeWeapon;
  if (weapon === 'knife') return false;

  const spec = WEAPON_SPECS[weapon];
  const gun = agent.guns[weapon];
  if (gun.reloadLeft > 0 || gun.ammo >= spec.magazine || gun.reserve <= 0) {
    return false;
  }

  gun.reloadLeft = spec.reloadSeconds;
  agent.scopeLevel = 0;
  if (emitSound) {
    emitSound({
      kind: 'reload',
      sourceAgentId: agent.id,
      sourceTeam: agent.team,
      pos: cloneVec3(agent.pos),
      radius: SOUND_RADII.reload,
      loudness: 0.6,
    });
  }
  return true;
}

/**
 * Advances active weapon reload timer and transfers reserve ammo upon completion.
 * Optionally initiates reload if `requestReload` is true.
 */
export function resolveReload(
  agent: AgentState,
  dt: number,
  emitSound?: SoundEmitFn,
  requestReload = false,
): boolean {
  if (!agent.alive || !isWeaponId(agent.activeWeapon)) return false;
  const weapon = agent.activeWeapon;
  if (weapon === 'knife') return false;

  const spec = WEAPON_SPECS[weapon];
  const gun = agent.guns[weapon];

  if (requestReload && gun.reloadLeft <= 0) {
    startReload(agent, emitSound);
  }

  if (gun.reloadLeft <= 0) return false;

  gun.reloadLeft -= dt;
  if (gun.reloadLeft <= 0) {
    const needed = Math.max(0, spec.magazine - gun.ammo);
    const loaded = Math.min(needed, gun.reserve);
    gun.ammo += loaded;
    gun.reserve -= loaded;
    gun.reloadLeft = 0;
    return true;
  }
  return false;
}

function regionMultiplier(spec: WeaponSpec, region: HitRegion): number {
  switch (region) {
    case 'head':
      return spec.headMultiplier;
    case 'chest':
      return spec.chestMultiplier;
    case 'abdomen':
      return spec.abdomenMultiplier;
    case 'limb':
      return spec.limbMultiplier;
  }
}

const PENETRATION_PROBE_STEP = 0.12;
const PENETRATION_EXIT_PUSH = 0.03;
const PENETRATION_MAX_DEPTH_CAP = 2.6;
const SOLID_EPS = 1e-4;

/**
 * Checks whether a 3D point lies inside sight-blocking solid geometry (boxes, ramp wedges,
 * below the map floor, or outside map bounds). When overlapping multiple colliders, returns
 * the highest-resistance MaterialKind so thin wood frames abutting thick stone walls cannot
 * be exploited to bypass stone resistance.
 */
function solidMaterialAt(
  def: MapDefinition,
  x: number,
  y: number,
  z: number,
): MaterialKind | 'void' | null {
  const bounds = def.bounds;
  if (
    y <= def.floorY + SOLID_EPS ||
    x <= bounds.min.x + SOLID_EPS ||
    x >= bounds.max.x - SOLID_EPS ||
    z <= bounds.min.z + SOLID_EPS ||
    z >= bounds.max.z - SOLID_EPS ||
    y >= bounds.max.y - SOLID_EPS
  ) {
    return 'void';
  }

  let bestMat: MaterialKind | null = null;
  let bestRes = -1;

  const boxes = def.boxes;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (!b.blocksSight) continue;
    if (
      x >= b.min.x - SOLID_EPS &&
      x <= b.max.x + SOLID_EPS &&
      y >= b.min.y - SOLID_EPS &&
      y <= b.max.y + SOLID_EPS &&
      z >= b.min.z - SOLID_EPS &&
      z <= b.max.z + SOLID_EPS
    ) {
      const res = MATERIAL_PENETRATION[b.material].resistance;
      if (res > bestRes) {
        bestRes = res;
        bestMat = b.material;
      }
    }
  }

  const ramps = def.ramps;
  for (let i = 0; i < ramps.length; i++) {
    const r = ramps[i]!;
    if (
      x >= r.minX - SOLID_EPS &&
      x <= r.maxX + SOLID_EPS &&
      z >= r.minZ - SOLID_EPS &&
      z <= r.maxZ + SOLID_EPS
    ) {
      const span = r.axis === 'x' ? r.maxX - r.minX : r.maxZ - r.minZ;
      const t =
        span > 1e-6
          ? clamp((r.axis === 'x' ? x - r.minX : z - r.minZ) / span, 0, 1)
          : 0;
      const topY = r.yAtMin + (r.yAtMax - r.yAtMin) * t;
      if (y <= topY + SOLID_EPS) {
        const res = MATERIAL_PENETRATION[r.material].resistance;
        if (res > bestRes) {
          bestRes = res;
          bestMat = r.material;
        }
      }
    }
  }

  return bestMat;
}

interface PenetrationExit {
  exitPoint: Vec3;
  thickness: number;
  materialSpec: MaterialPenetrationSpec;
}

/**
 * Probes forward from a bullet entry point through solid geometry to find an exact exit point
 * (sub-centimeter accuracy via 5-step binary search over the 0.12m exit interval).
 * Returns null if the surface is too thick or exits outside playable bounds/under the floor.
 */
function findPenetrationExit(
  def: MapDefinition,
  entryPoint: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  initialMaterial: MaterialKind,
  penetrationPower: number,
  remainingAfterHit: number,
): PenetrationExit | null {
  let effMat = MATERIAL_PENETRATION[initialMaterial];
  const rangeCap = Math.min(PENETRATION_MAX_DEPTH_CAP, remainingAfterHit - 0.05);
  if (rangeCap <= 0.01) return null;

  let maxProbeDepth = Math.min(rangeCap, (penetrationPower / effMat.resistance) * 0.92);
  if (maxProbeDepth <= 0.01) return null;

  const ex = entryPoint.x;
  const ey = entryPoint.y;
  const ez = entryPoint.z;
  const dx = dir.x;
  const dy = dir.y;
  const dz = dir.z;

  const startOffset = 0.004;
  const startMat = solidMaterialAt(
    def,
    ex + dx * startOffset,
    ey + dy * startOffset,
    ez + dz * startOffset,
  );
  if (startMat === 'void') return null;

  let exitD = -1;
  if (startMat === null) {
    // Razor-thin corner graze: already back in open air within 4mm
    exitD = startOffset;
  } else {
    const smSpec = MATERIAL_PENETRATION[startMat];
    if (smSpec.resistance > effMat.resistance) {
      effMat = smSpec;
      maxProbeDepth = Math.min(rangeCap, (penetrationPower / effMat.resistance) * 0.92);
    }

    let prevInsideD = startOffset;
    let probeD = 0;

    while (probeD < maxProbeDepth) {
      probeD = Math.min(probeD + PENETRATION_PROBE_STEP, maxProbeDepth);
      const m = solidMaterialAt(def, ex + dx * probeD, ey + dy * probeD, ez + dz * probeD);
      if (m === 'void') {
        return null;
      }
      if (m === null) {
        // Binary search [prevInsideD, probeD] in 5 iterations (~3.7mm precision)
        let lo = prevInsideD;
        let hi = probeD;
        for (let iter = 0; iter < 5; iter++) {
          const mid = (lo + hi) * 0.5;
          const mm = solidMaterialAt(def, ex + dx * mid, ey + dy * mid, ez + dz * mid);
          if (mm === 'void') {
            return null;
          }
          if (mm === null) {
            hi = mid;
          } else {
            lo = mid;
            const mmSpec = MATERIAL_PENETRATION[mm];
            if (mmSpec.resistance > effMat.resistance) {
              effMat = mmSpec;
              maxProbeDepth = Math.min(
                rangeCap,
                (penetrationPower / effMat.resistance) * 0.92,
              );
            }
          }
        }
        exitD = hi;
        break;
      }

      const mSpec = MATERIAL_PENETRATION[m];
      if (mSpec.resistance > effMat.resistance) {
        effMat = mSpec;
        maxProbeDepth = Math.min(rangeCap, (penetrationPower / effMat.resistance) * 0.92);
        if (probeD > maxProbeDepth) {
          return null;
        }
      }
      prevInsideD = probeD;
    }
  }

  if (exitD < 0 || exitD > maxProbeDepth + 1e-4) {
    return null;
  }

  return {
    exitPoint: {
      x: ex + dx * exitD,
      y: ey + dy * exitD,
      z: ez + dz * exitD,
    },
    thickness: exitD,
    materialSpec: effMat,
  };
}

/**
 * Resolves a single weapon fire action: ammo check, spread + recoil perturbation,
 * deterministic multi-surface CS2 bullet penetration (wallbang through doors/crates/thin
 * wall corners up to 2 surfaces), multi-hitbox agent intersection, armor absorption
 * (35% up to armor), fair spawn protection, sound emission, and tracer/hit generation.
 *
 * Note: Bullets penetrate smoke clouds (realistic tactical FPS behavior), while
 * `smokes` is accepted in the signature for future smoke-interaction hooks.
 */
export function resolveFireAction(
  agent: AgentState,
  allAgents: readonly AgentState[],
  map: MapBackend,
  smokes: readonly SmokeOccluder[],
  rng: SeededRng,
  tick: number,
  simTime: number,
  emitSound?: SoundEmitFn,
): FireActionResult {
  const empty: FireActionResult = {
    fired: false,
    tracer: null,
    hitEvents: [],
    killedIds: [],
  };

  if (!agent.alive || !isWeaponId(agent.activeWeapon)) {
    return empty;
  }

  const weapon = agent.activeWeapon;
  const spec = WEAPON_SPECS[weapon];
  const gun = agent.guns[weapon];

  if (gun.cooldown > 0 || gun.reloadLeft > 0) {
    return empty;
  }

  if (weapon !== 'knife' && gun.ammo <= 0) {
    if (gun.reserve > 0) {
      startReload(agent, emitSound);
    }
    return empty;
  }

  // Consume ammo & set fire cooldown
  if (weapon !== 'knife') {
    gun.ammo -= 1;
  }
  gun.cooldown = spec.fireInterval;
  agent.lastShotTick = tick;

  const spread = computeWeaponSpread(agent, spec);
  agent.spreadCurrent = spread;

  // Bolt-action unscope immediately after firing AWP
  if (weapon === 'awp') {
    agent.scopeLevel = 0;
  }

  // Perturb shot angle deterministically using Gaussian spread + upward recoil kick
  const spreadYaw = spread > 0 ? rng.gaussian() * spread : 0;
  const spreadPitch =
    (spread > 0 ? rng.gaussian() * spread : 0) + agent.recoilAccum * 0.35;
  const shotDir = lookDir(
    agent.yaw + spreadYaw,
    clamp(agent.pitch + spreadPitch, -1.5, 1.5),
  );

  agent.recoilAccum = Math.min(spec.recoilMax, agent.recoilAccum + spec.recoilPerShot);

  const origin = getAgentEyePos(agent);

  // Emit weapon audio
  if (emitSound) {
    emitSound({
      kind: 'gunshot',
      sourceAgentId: agent.id,
      sourceTeam: agent.team,
      pos: cloneVec3(origin),
      radius: spec.soundRadius,
      loudness: weapon === 'knife' ? 0.35 : weapon === 'awp' ? 1.0 : 0.92,
    });
  }

  // Multi-surface hitscan with CS2 bullet penetration (smokes do not stop bullets)
  void smokes;
  const hitEvents: HitEvent[] = [];
  const killedIds: number[] = [];

  let segOrigin: Vec3 = origin;
  let remainingRange = spec.range;
  let damageScale = 1.0;
  let penetrations = 0;
  let finalEndPoint: Vec3 = add3(origin, scale3(shotDir, spec.range));

  while (remainingRange > 0.05) {
    const wallHit = map.raycast(segOrigin, shotDir, remainingRange);
    const segMaxDist = wallHit.hit ? wallHit.distance : remainingRange;

    // Test all living opposing agents along current open segment [0, segMaxDist)
    let bestTarget: AgentState | null = null;
    let bestHit: ReturnType<typeof rayIntersectAgent> = null;
    let bestT = segMaxDist;

    for (let i = 0; i < allAgents.length; i++) {
      const candidate = allAgents[i]!;
      if (!candidate.alive || candidate.id === agent.id || candidate.team === agent.team) {
        continue;
      }
      const hit = rayIntersectAgent(
        segOrigin,
        shotDir,
        candidate.pos,
        candidate.yaw,
        candidate.crouched,
        bestT,
      );
      if (hit && hit.t < bestT) {
        bestT = hit.t;
        bestHit = hit;
        bestTarget = candidate;
      }
    }

    if (bestTarget && bestHit) {
      const headshot = bestHit.region === 'head';
      const rawDamage =
        spec.damage * regionMultiplier(spec, bestHit.region) * damageScale;

      let hpDamage = 0;
      let actualHpDamage = 0;
      let armorDamage = 0;
      let killed = false;

      // Fair spawn protection prevents damage while still registering visual tracer contact
      if (bestTarget.spawnProtection <= 0) {
        const hpBefore = bestTarget.hp;
        armorDamage = Math.min(bestTarget.armor, rawDamage * ARMOR_ABSORPTION_RATIO);
        hpDamage = rawDamage - armorDamage;
        actualHpDamage = Math.min(hpBefore, hpDamage);

        bestTarget.armor = Math.max(0, bestTarget.armor - armorDamage);
        bestTarget.hp = Math.max(0, bestTarget.hp - hpDamage);
        bestTarget.lastHurtTick = tick;
        bestTarget.lastHurtFromAngle = yawToTarget(bestTarget.pos, agent.pos);

        if (actualHpDamage > 0 && bestTarget.team !== agent.team) {
          agent.damageDealt += actualHpDamage;
        }

        if (bestTarget.hp <= 0) {
          bestTarget.hp = 0;
          bestTarget.alive = false;
          bestTarget.scopeLevel = 0;
          bestTarget.deaths += 1;
          agent.kills += 1;
          killed = true;
          killedIds.push(bestTarget.id);
        }
      }

      hitEvents.push({
        tick,
        simTime,
        attackerId: agent.id,
        victimId: bestTarget.id,
        weapon,
        region: bestHit.region,
        rawDamage,
        hpDamage,
        actualHpDamage,
        armorDamage,
        killed,
        headshot,
        hitPos: bestHit.point,
        wallbang: penetrations > 0,
        penetrations,
      });

      const tracer: ShotTracer = {
        tick,
        shooterId: agent.id,
        team: agent.team,
        weapon,
        from: origin,
        to: bestHit.point,
        hitAgentId: bestTarget.id,
        hitRegion: bestHit.region,
        headshot,
      };

      return { fired: true, tracer, hitEvents, killedIds };
    }

    if (!wallHit.hit) {
      finalEndPoint = add3(segOrigin, scale3(shotDir, remainingRange));
      break;
    }

    finalEndPoint = wallHit.point;

    if (spec.penetrationPower <= 0 || penetrations >= MAX_BULLET_PENETRATIONS) {
      break;
    }

    const pen = findPenetrationExit(
      map.def,
      wallHit.point,
      shotDir,
      wallHit.material ?? 'sandstone',
      spec.penetrationPower,
      remainingRange - wallHit.distance,
    );
    if (!pen) {
      break;
    }

    const nextScale =
      damageScale * (1 - pen.materialSpec.entryLoss) -
      pen.thickness * (pen.materialSpec.resistance / spec.penetrationPower) * 0.44;
    if (nextScale < MIN_PENETRATION_DAMAGE_SCALE) {
      break;
    }

    const advance = wallHit.distance + pen.thickness + PENETRATION_EXIT_PUSH;
    remainingRange -= advance;
    damageScale = nextScale;
    penetrations += 1;
    segOrigin = add3(pen.exitPoint, scale3(shotDir, PENETRATION_EXIT_PUSH));

    if (remainingRange <= 0.05) {
      finalEndPoint = pen.exitPoint;
      break;
    }
  }

  const tracer: ShotTracer = {
    tick,
    shooterId: agent.id,
    team: agent.team,
    weapon,
    from: origin,
    to: finalEndPoint,
    hitAgentId: null,
    headshot: false,
  };

  return { fired: true, tracer, hitEvents, killedIds };
}
