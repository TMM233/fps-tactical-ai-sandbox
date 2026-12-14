import {
  UTILITY_MAX_PER_KIND,
  UTILITY_MAX_TOTAL,
  UTILITY_VALUE_PRIORITY,
} from '../types/common.js';
import type { UtilityId, Vec3 } from '../types/common.js';
import { getEffectiveSmokeOpaqueRadius, type MapBackend } from '../types/map.js';
import type {
  AgentState,
  DroppedUtility,
  ExplosionEffectEvent,
  FireZone,
  FlashEffectEvent,
  SmokeCloud,
  ThrownProjectile,
} from '../types/world.js';
import {
  add3,
  clamp,
  cloneVec3,
  dist2D,
  dist3D,
  dot3,
  forward2D,
  len3,
  lerp,
  lookDir,
  scale3,
  solveBallisticThrow,
  solveSkyFlashThrow,
  solveThroughDoorFlashThrow,
  sub3,
  yawToTarget,
} from '../math/vec.js';
import type { BallisticThrowSolution } from '../math/vec.js';
import { getAgentEyePos, getAgentHeight } from './movement.js';
import { SOUND_RADII } from './sound.js';
import type { SoundEmitFn } from './sound.js';
import { isUtilityId } from './weapons.js';

export { solveBallisticThrow, solveSkyFlashThrow, solveThroughDoorFlashThrow };
export type { BallisticThrowSolution };

export const SMOKE_RADIUS = 3.6;
export const SMOKE_DURATION = 18;
export const SMOKE_BLOOM_SECONDS = 0.6;
/** Fallback ceiling in seconds; normal smokes settle and bloom on walkable ground much sooner. */
export const SMOKE_FUSE_SECONDS = 4.5;

export const FLASH_MAX_RADIUS = 28;
export const FLASH_FUSE_SECONDS = 1.4;
export const FLASH_MAX_BLIND_SECONDS = 3.2;

export const MOLOTOV_FUSE_SECONDS = 2.0;
export const MOLOTOV_RADIUS = 3.4;
export const MOLOTOV_DURATION = 7.0;
export const MOLOTOV_DPS = 38;

export const HE_FUSE_SECONDS = 1.6;
export const HE_BLAST_RADIUS = 6.8;
export const HE_MAX_DAMAGE = 78;

export const UTILITY_THROW_SPEED = 18.2;
export const UTILITY_THROW_UP_BOOST = 3.0;
export const UTILITY_GRAVITY = 10.6;
export const UTILITY_COOLDOWN = 0.8;

export const UTILITY_PICKUP_RADIUS = 1.4;
export const UTILITY_DROP_PICKUP_DELAY_TICKS = 32; // 0.5s self-repick delay
export const UTILITY_TEAMMATE_PICKUP_DELAY_TICKS = 4; // ~62ms pass handoff delay

const FIRE_ARMOR_ABSORB_RATIO = 0.25;
const HE_ARMOR_ABSORB_RATIO = 0.35;
const HE_WALL_OCCLUSION_FACTOR = 0.3; // 70% damage reduction behind solid wall

export type UtilityInventorySlice = Pick<
  AgentState,
  'smokes' | 'flashes' | 'molotovs' | 'hes'
>;

export type UtilityKillCallback = (
  owner: AgentState | null,
  victim: AgentState,
  weapon: 'molotov' | 'he',
) => void;

export type UtilityDamageCallback = (
  owner: AgentState,
  victim: AgentState,
  actualHpDamage: number,
  weapon: 'molotov' | 'he',
) => void;

export interface UpdateUtilitiesResult {
  flashes: FlashEffectEvent[];
  explosions: ExplosionEffectEvent[];
}

export interface UtilityPickupRecord {
  agentId: number;
  kind: UtilityId;
}

/** Returns the count of a specific utility kind currently carried by an agent. */
export function getUtilityCount(agent: UtilityInventorySlice, kind: UtilityId): number {
  switch (kind) {
    case 'smoke':
      return agent.smokes;
    case 'flash':
      return agent.flashes;
    case 'molotov':
      return agent.molotovs;
    case 'he':
      return agent.hes;
  }
}

/** Sets the count of a specific utility kind on an agent (clamped >= 0). */
export function setUtilityCount(
  agent: UtilityInventorySlice,
  kind: UtilityId,
  count: number,
): void {
  const clean = Math.max(0, Math.floor(count));
  switch (kind) {
    case 'smoke':
      agent.smokes = clean;
      break;
    case 'flash':
      agent.flashes = clean;
      break;
    case 'molotov':
      agent.molotovs = clean;
      break;
    case 'he':
      agent.hes = clean;
      break;
  }
}

/** Returns the total number of utilities carried across all 4 kinds. */
export function getTotalUtilityCount(agent: UtilityInventorySlice): number {
  return agent.smokes + agent.flashes + agent.molotovs + agent.hes;
}

/**
 * Enforces CS competitive utility caps:
 * per-kind cap (`smoke<=1, molotov<=1, he<=1, flash<=2`) AND total cap (`<= 4`).
 */
export function canPickupUtility(agent: UtilityInventorySlice, kind: UtilityId): boolean {
  return (
    getUtilityCount(agent, kind) < UTILITY_MAX_PER_KIND[kind] &&
    getTotalUtilityCount(agent) < UTILITY_MAX_TOTAL
  );
}

/**
 * Returns the highest-value utility currently carried following strict priority:
 * `smoke > molotov > he > flash`.
 */
export function getHighestValueUtility(agent: UtilityInventorySlice): UtilityId | null {
  for (let i = 0; i < UTILITY_VALUE_PRIORITY.length; i++) {
    const kind = UTILITY_VALUE_PRIORITY[i]!;
    if (getUtilityCount(agent, kind) > 0) {
      return kind;
    }
  }
  return null;
}

function fuseForUtility(kind: UtilityId): number {
  switch (kind) {
    case 'smoke':
      return SMOKE_FUSE_SECONDS;
    case 'flash':
      return FLASH_FUSE_SECONDS;
    case 'molotov':
      return MOLOTOV_FUSE_SECONDS;
    case 'he':
      return HE_FUSE_SECONDS;
  }
}

/**
 * Throws any of the 4 competitive utilities (`smoke | flash | molotov | he`)
 * if inventory & cooldown allow. Appends the projectile into `projectiles`.
 */
export function throwUtility(
  agent: AgentState,
  kind: UtilityId,
  projectiles: ThrownProjectile[],
  nextId: number,
  emitSound?: SoundEmitFn,
): ThrownProjectile | null {
  if (!agent.alive || agent.utilityCooldown > 0) return null;

  const curr = getUtilityCount(agent, kind);
  if (curr <= 0) return null;
  setUtilityCount(agent, kind, curr - 1);

  agent.utilityCooldown = UTILITY_COOLDOWN;

  const dir = lookDir(agent.yaw, agent.pitch);
  const eye = getAgentEyePos(agent);
  const spawnPos: Vec3 = {
    x: eye.x + dir.x * 0.25,
    y: eye.y + dir.y * 0.25,
    z: eye.z + dir.z * 0.25,
  };
  const vel: Vec3 = {
    x: dir.x * UTILITY_THROW_SPEED + agent.vel.x * 0.35,
    y: dir.y * UTILITY_THROW_SPEED + UTILITY_THROW_UP_BOOST + agent.vel.y * 0.2,
    z: dir.z * UTILITY_THROW_SPEED + agent.vel.z * 0.35,
  };

  const proj: ThrownProjectile = {
    id: nextId,
    kind,
    ownerId: agent.id,
    team: agent.team,
    pos: spawnPos,
    vel,
    fuseRemaining: fuseForUtility(kind),
    bounces: 0,
  };
  projectiles.push(proj);

  if (emitSound) {
    emitSound({
      kind: 'utility_bounce',
      sourceAgentId: agent.id,
      sourceTeam: agent.team,
      pos: cloneVec3(spawnPos),
      radius: 8,
      loudness: 0.25,
    });
  }

  return proj;
}

/**
 * Computes normalized flash blindness in [0, 1] for an agent given a flash detonation,
 * aligned with authentic CS2 3D look-angle attenuation brackets:
 * - Solid walls fully block flashbangs (returns 0; smoke does not block flash).
 * - 0°–53°  (`dot >= 0.60`): 100% full blind (~3.2s total, ~1.6s solid pure-white plateau).
 * - 53°–72° (`0.31 <= dot < 0.60`): CS2 side-glance reduction (`1.00 -> 0.55`).
 * - 72°–101° (`-0.19 < dot < 0.31`): strong partial-turn dodge (`0.55 -> 0.125`, drops below solid-white plateau).
 * - ≥101°   (`dot <= -0.19`): full back-turn dodge (`0.125`, brief ~0.40s dim flash).
 */
export function computeFlashBlindness(
  agent: Pick<AgentState, 'pos' | 'yaw' | 'pitch' | 'crouched'>,
  flashPos: Readonly<Vec3>,
  map: MapBackend,
): number {
  const eye = getAgentEyePos(agent);
  const toFlash = sub3(flashPos, eye);
  const dist = len3(toFlash);
  if (dist > FLASH_MAX_RADIUS) return 0;

  // Solid walls completely occlude flashbangs (smoke does not block flash)
  if (dist > 0.1 && !map.hasLineOfSight(eye, flashPos)) {
    return 0;
  }

  // Close-to-mid range (<= 10m) retains full strength; falls off smoothly to FLASH_MAX_RADIUS
  const distNorm = clamp((dist - 10) / (FLASH_MAX_RADIUS - 10), 0, 1);
  const distAtten = lerp(1.0, 0.25, distNorm);

  const look = lookDir(agent.yaw, agent.pitch);
  const flashDir = dist > 1e-5 ? scale3(toFlash, 1 / dist) : look;
  const facingDot = dot3(look, flashDir); // [-1, 1]

  // Authentic CS2 4-zone angle attenuation: 53° (cos≈0.60), 72° (cos≈0.31), 101° (cos≈-0.19)
  let angleFactor: number;
  if (facingDot >= 0.6) {
    angleFactor = 1.0;
  } else if (facingDot >= 0.31) {
    const t = (facingDot - 0.31) / (0.6 - 0.31);
    angleFactor = lerp(0.55, 1.0, t);
  } else if (facingDot > -0.19) {
    const t = (facingDot + 0.19) / (0.31 + 0.19);
    angleFactor = lerp(0.125, 0.55, Math.pow(t, 1.35));
  } else {
    angleFactor = 0.125;
  }

  return clamp(distAtten * angleFactor, 0, 1);
}

function findAgentById(agents: readonly AgentState[], id: number): AgentState | null {
  for (let i = 0; i < agents.length; i++) {
    if (agents[i]!.id === id) return agents[i]!;
  }
  return null;
}

function applyUtilityDamage(
  victim: AgentState,
  owner: AgentState | null,
  rawDamage: number,
  armorRatio: number,
  hazardPos: Readonly<Vec3>,
  weapon: 'molotov' | 'he',
  tick: number,
  onUtilityKill?: UtilityKillCallback,
  onUtilityDamage?: UtilityDamageCallback,
): void {
  if (!victim.alive || victim.spawnProtection > 0 || rawDamage <= 0) return;

  const hpBefore = victim.hp;
  const armorAbsorb = Math.min(victim.armor, rawDamage * armorRatio);
  const hpDamage = rawDamage - armorAbsorb;
  const actualHpDamage = Math.min(hpBefore, hpDamage);

  victim.armor = Math.max(0, victim.armor - armorAbsorb);
  victim.hp = Math.max(0, victim.hp - hpDamage);
  victim.lastHurtTick = tick;
  victim.lastHurtFromAngle = yawToTarget(victim.pos, hazardPos);

  if (owner && owner.team !== victim.team && actualHpDamage > 0) {
    owner.damageDealt += actualHpDamage;
    if (onUtilityDamage) {
      onUtilityDamage(owner, victim, actualHpDamage, weapon);
    }
  }

  if (victim.hp <= 0) {
    victim.hp = 0;
    victim.alive = false;
    victim.deaths += 1;
    if (owner && owner.team !== victim.team) {
      owner.kills += 1;
    }
    if (onUtilityKill) {
      onUtilityKill(owner, victim, weapon);
    }
  }
}

function isPointInsideAnySmoke(
  pos: Readonly<Vec3>,
  smokes: readonly SmokeCloud[],
  extraRadius: number,
): boolean {
  for (let i = 0; i < smokes.length; i++) {
    const s = smokes[i]!;
    const d2d = dist2D(pos, s.pos);
    const dy = Math.abs(pos.y - s.pos.y);
    if (d2d <= s.radius + extraRadius && dy <= s.radius + 2.0) {
      return true;
    }
  }
  return false;
}

/**
 * Advances all 4 thrown utility types (smoke, flash, molotov, HE), blooms/expires smokes,
 * extinguishes overlapping fires via blooming smokes, applies Molotov fire DPS & HE blast damage,
 * applies wall-occluded & look-angle flash blindness, decays `agent.flashBlindness` &
 * `agent.utilityCooldown`, and refreshes `agent.inSmoke`.
 *
 * Returns newly popped `{ flashes, explosions }` for this tick.
 */
export function updateUtilities(
  projectiles: ThrownProjectile[],
  smokes: SmokeCloud[],
  fires: FireZone[],
  agents: AgentState[],
  map: MapBackend,
  dt: number,
  tick: number,
  simTime: number,
  emitSound?: SoundEmitFn,
  onUtilityKill?: UtilityKillCallback,
  onUtilityDamage?: UtilityDamageCallback,
): UpdateUtilitiesResult {
  void simTime;
  const poppedFlashes: FlashEffectEvent[] = [];
  const poppedExplosions: ExplosionEffectEvent[] = [];
  if (dt <= 0) {
    return { flashes: poppedFlashes, explosions: poppedExplosions };
  }

  // 1. Decay existing agent flash blindness & utility cooldown smoothly
  const blindDecay = dt / FLASH_MAX_BLIND_SECONDS;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    if (a.flashBlindness > 0) {
      a.flashBlindness = Math.max(0, a.flashBlindness - blindDecay);
    }
    if (a.utilityCooldown > 0) {
      a.utilityCooldown = Math.max(0, a.utilityCooldown - dt);
    }
  }

  // 2. Step projectiles & resolve detonations
  for (let i = projectiles.length - 1; i >= 0; i--) {
    const p = projectiles[i]!;
    p.vel.y -= UTILITY_GRAVITY * dt;

    const stepX = p.vel.x * dt;
    const stepY = p.vel.y * dt;
    const stepZ = p.vel.z * dt;
    const stepDist = Math.sqrt(stepX * stepX + stepY * stepY + stepZ * stepZ);

    let hitFloorSurface = false;

    if (stepDist > 1e-6) {
      const inv = 1 / stepDist;
      const hit = map.raycast(
        p.pos,
        { x: stepX * inv, y: stepY * inv, z: stepZ * inv },
        stepDist + 0.08,
      );

      if (hit.hit) {
        p.pos = add3(hit.point, scale3(hit.normal, 0.09));
        const vn = dot3(p.vel, hit.normal);
        const isFloorLike = hit.normal.y > 0.6;
        const isTallWallRoof = p.kind === 'smoke' && isFloorLike && hit.point.y > 3.6;
        if (isFloorLike && !isTallWallRoof) {
          hitFloorSurface = true;
        }
        const isSmoke = p.kind === 'smoke';
        const restitution = isTallWallRoof
          ? 0.55
          : isFloorLike
            ? isSmoke
              ? 0.25
              : 0.32
            : 0.44;
        const tangentialDamp = isTallWallRoof
          ? 0.96
          : isFloorLike
            ? isSmoke
              ? 0.58
              : 0.72
            : 0.85;

        const tx = p.vel.x - vn * hit.normal.x;
        const ty = p.vel.y - vn * hit.normal.y;
        const tz = p.vel.z - vn * hit.normal.z;

        p.vel.x = tx * tangentialDamp - vn * restitution * hit.normal.x;
        p.vel.y = ty * tangentialDamp - vn * restitution * hit.normal.y;
        p.vel.z = tz * tangentialDamp - vn * restitution * hit.normal.z;

        p.bounces += 1;
        if (emitSound && Math.abs(vn) > 0.8 && !(p.kind === 'molotov' && isFloorLike)) {
          emitSound({
            kind: 'utility_bounce',
            sourceAgentId: p.ownerId,
            sourceTeam: p.team,
            pos: cloneVec3(p.pos),
            radius: SOUND_RADII.utility_bounce,
            loudness: 0.55,
          });
        }
      } else {
        p.pos.x += stepX;
        p.pos.y += stepY;
        p.pos.z += stepZ;
      }
    }

    // Clamp above ground surface (cap probe height to walkable floor range <= 3.6m so tall wall/lintel tops
    // never trick a smoke grenade into thinking it is grounded on a 8.4m wall roof!)
    const floorProbeY = p.kind === 'smoke' ? Math.min(p.pos.y, 3.6) : p.pos.y;
    const gh = map.groundHeight(p.pos.x, p.pos.z, floorProbeY);
    if (p.pos.y < gh + 0.08) {
      p.pos.y = gh + 0.08;
      hitFloorSurface = true;
      const isSmoke = p.kind === 'smoke';
      if (p.vel.y < -0.5) {
        p.vel.y = -p.vel.y * (isSmoke ? 0.25 : 0.32);
        const damp = isSmoke ? 0.58 : 0.72;
        p.vel.x *= damp;
        p.vel.z *= damp;
        p.bounces += 1;
      } else {
        p.vel.y = 0;
        const slideDamp = isSmoke ? 0.74 : 0.78;
        p.vel.x *= slideDamp;
        p.vel.z *= slideDamp;
      }
    }

    p.fuseRemaining -= dt;
    const speed = len3(p.vel);
    // Smoke MUST be actually touching/settled on walkable ground (never mid-air after a wall bounce,
    // and never perched on top of a tall wall/lintel!).
    const onWalkableFloor = hitFloorSurface || p.pos.y <= gh + 0.22;
    const smokeSettled =
      p.bounces >= 1 &&
      onWalkableFloor &&
      p.pos.y <= gh + 0.26 &&
      Math.abs(p.vel.y) < 0.85 &&
      speed < 1.65;
    const smokeSafetyBloom =
      (p.fuseRemaining <= 0 && onWalkableFloor && p.pos.y <= gh + 0.45) ||
      p.fuseRemaining <= -2.0;

    if (p.kind === 'smoke' && (smokeSettled || smokeSafetyBloom)) {
      const groundFloorY = map.groundHeight(p.pos.x, p.pos.z, 3.6);
      const smokePos: Vec3 = {
        x: p.pos.x,
        y: groundFloorY + 0.85,
        z: p.pos.z,
      };
      smokes.push({
        id: p.id,
        ownerId: p.ownerId,
        pos: smokePos,
        radius: SMOKE_RADIUS * 0.25,
        remainingSeconds: SMOKE_DURATION,
        bloomProgress: 0,
      });

      if (emitSound) {
        emitSound({
          kind: 'smoke_bloom',
          sourceAgentId: p.ownerId,
          sourceTeam: p.team,
          pos: cloneVec3(smokePos),
          radius: SOUND_RADII.smoke_bloom,
          loudness: 0.85,
        });
      }
      projectiles.splice(i, 1);
    } else if (p.kind === 'flash' && p.fuseRemaining <= 0) {
      const flashEvent: FlashEffectEvent = {
        id: p.id,
        tick,
        ownerId: p.ownerId,
        pos: cloneVec3(p.pos),
      };
      poppedFlashes.push(flashEvent);

      if (emitSound) {
        emitSound({
          kind: 'flash_pop',
          sourceAgentId: p.ownerId,
          sourceTeam: p.team,
          pos: cloneVec3(p.pos),
          radius: SOUND_RADII.flash_pop,
          loudness: 0.95,
        });
      }

      for (let aIdx = 0; aIdx < agents.length; aIdx++) {
        const agent = agents[aIdx]!;
        if (!agent.alive) continue;
        const blind = computeFlashBlindness(agent, p.pos, map);
        if (blind > agent.flashBlindness) {
          agent.flashBlindness = blind;
        }
      }

      projectiles.splice(i, 1);
    } else if (p.kind === 'molotov' && (hitFloorSurface || p.fuseRemaining <= 0)) {
      const firePos: Vec3 = {
        x: p.pos.x,
        y: gh,
        z: p.pos.z,
      };
      // Molotov fizzles immediately if landing inside an active smoke cloud
      if (isPointInsideAnySmoke(firePos, smokes, 1.0)) {
        if (emitSound) {
          emitSound({
            kind: 'smoke_extinguish',
            sourceAgentId: p.ownerId,
            sourceTeam: p.team,
            pos: cloneVec3(firePos),
            radius: SOUND_RADII.smoke_extinguish,
            loudness: 0.8,
          });
        }
      } else {
        fires.push({
          id: p.id,
          ownerId: p.ownerId,
          team: p.team,
          pos: firePos,
          radius: MOLOTOV_RADIUS,
          remainingSeconds: MOLOTOV_DURATION,
        });
        if (emitSound) {
          emitSound({
            kind: 'molotov_ignite',
            sourceAgentId: p.ownerId,
            sourceTeam: p.team,
            pos: cloneVec3(firePos),
            radius: SOUND_RADII.molotov_ignite,
            loudness: 0.88,
          });
        }
      }
      projectiles.splice(i, 1);
    } else if (p.kind === 'he' && p.fuseRemaining <= 0) {
      const blastPos = cloneVec3(p.pos);
      const explosionEvent: ExplosionEffectEvent = {
        id: p.id,
        tick,
        ownerId: p.ownerId,
        team: p.team,
        pos: blastPos,
        radius: HE_BLAST_RADIUS,
      };
      poppedExplosions.push(explosionEvent);

      if (emitSound) {
        emitSound({
          kind: 'he_explode',
          sourceAgentId: p.ownerId,
          sourceTeam: p.team,
          pos: cloneVec3(blastPos),
          radius: SOUND_RADII.he_explode,
          loudness: 1.0,
        });
      }

      const owner = findAgentById(agents, p.ownerId);
      for (let aIdx = 0; aIdx < agents.length; aIdx++) {
        const victim = agents[aIdx]!;
        if (!victim.alive || victim.spawnProtection > 0) continue;
        const h = getAgentHeight(victim.crouched);
        const torso: Vec3 = {
          x: victim.pos.x,
          y: victim.pos.y + h * 0.55,
          z: victim.pos.z,
        };
        const dist = dist3D(blastPos, torso);
        if (dist >= HE_BLAST_RADIUS) continue;

        const eye = getAgentEyePos(victim);
        const hasLos =
          map.hasLineOfSight(blastPos, torso) || map.hasLineOfSight(blastPos, eye);
        const occFactor = hasLos ? 1.0 : HE_WALL_OCCLUSION_FACTOR;
        const falloff = Math.pow(clamp(1 - dist / HE_BLAST_RADIUS, 0, 1), 1.2);
        const rawDamage = HE_MAX_DAMAGE * falloff * occFactor;

        applyUtilityDamage(
          victim,
          owner,
          rawDamage,
          HE_ARMOR_ABSORB_RATIO,
          blastPos,
          'he',
          tick,
          onUtilityKill,
          onUtilityDamage,
        );
      }

      projectiles.splice(i, 1);
    }
  }

  // 3. Bloom & expire active smoke clouds
  for (let i = smokes.length - 1; i >= 0; i--) {
    const s = smokes[i]!;
    s.remainingSeconds -= dt;
    if (s.remainingSeconds <= 0) {
      smokes.splice(i, 1);
      continue;
    }
    if (s.bloomProgress < 1) {
      s.bloomProgress = Math.min(1, s.bloomProgress + dt / SMOKE_BLOOM_SECONDS);
      s.radius = SMOKE_RADIUS * (0.25 + 0.75 * s.bloomProgress);
    }
  }

  // 4. Smoke extinguishes overlapping fire zones (once bloomProgress >= 0.35)
  for (let fIdx = fires.length - 1; fIdx >= 0; fIdx--) {
    const fire = fires[fIdx]!;
    let extinguished = false;
    for (let sIdx = 0; sIdx < smokes.length; sIdx++) {
      const s = smokes[sIdx]!;
      if (s.bloomProgress < 0.35) continue;
      const d2d = dist2D(s.pos, fire.pos);
      const dy = Math.abs(s.pos.y - fire.pos.y);
      if (d2d <= s.radius + fire.radius * 0.65 && dy <= s.radius + 2.0) {
        extinguished = true;
        break;
      }
    }
    if (extinguished) {
      if (emitSound) {
        emitSound({
          kind: 'smoke_extinguish',
          sourceAgentId: fire.ownerId,
          sourceTeam: fire.team,
          pos: cloneVec3(fire.pos),
          radius: SOUND_RADII.smoke_extinguish,
          loudness: 0.85,
        });
      }
      fires.splice(fIdx, 1);
    }
  }

  // 5. Tick active fire zones & apply burn DPS
  for (let fIdx = fires.length - 1; fIdx >= 0; fIdx--) {
    const fire = fires[fIdx]!;
    fire.remainingSeconds -= dt;
    if (fire.remainingSeconds <= 0) {
      fires.splice(fIdx, 1);
      continue;
    }

    const owner = findAgentById(agents, fire.ownerId);
    const tickDamage = MOLOTOV_DPS * dt;
    for (let aIdx = 0; aIdx < agents.length; aIdx++) {
      const victim = agents[aIdx]!;
      if (!victim.alive || victim.spawnProtection > 0) continue;
      if (
        dist2D(victim.pos, fire.pos) <= fire.radius &&
        Math.abs(victim.pos.y - fire.pos.y) <= 1.2
      ) {
        applyUtilityDamage(
          victim,
          owner,
          tickDamage,
          FIRE_ARMOR_ABSORB_RATIO,
          fire.pos,
          'molotov',
          tick,
          onUtilityKill,
          onUtilityDamage,
        );
      }
    }
  }

  // 6. Refresh agent.inSmoke flags (triggered only inside the dense smoke core, NOT the wispy outer edge!)
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    if (!a.alive || smokes.length === 0) {
      a.inSmoke = false;
      continue;
    }
    const eye = getAgentEyePos(a);
    let inside = false;
    for (let sIdx = 0; sIdx < smokes.length; sIdx++) {
      const s = smokes[sIdx]!;
      const coreBlindR = getEffectiveSmokeOpaqueRadius(s) * 1.04;
      if (coreBlindR <= 0.1) continue;
      const dx = eye.x - s.pos.x;
      const dy = eye.y - s.pos.y;
      const dz = eye.z - s.pos.z;
      if (dx * dx + dy * dy + dz * dz <= coreBlindR * coreBlindR) {
        inside = true;
        break;
      }
    }
    a.inSmoke = inside;
  }

  return { flashes: poppedFlashes, explosions: poppedExplosions };
}

/**
 * Drops an agent's single highest-value UNUSED carried utility on death following strict
 * priority `smoke > molotov > he > flash`, then zeros out all remaining carried utility
 * counts on the corpse so a dead agent can NEVER drop more than 1 utility (and drops 0
 * if all utilities were already used).
 */
export function dropHighestValueUtility(
  agent: AgentState,
  droppedUtilities: DroppedUtility[],
  nextId: number,
  tick: number,
  map: MapBackend,
  emitSound?: SoundEmitFn,
): DroppedUtility | null {
  const kind = getHighestValueUtility(agent);
  // Zero corpse utility inventory unconditionally so already-dead bodies can never double-drop
  agent.smokes = 0;
  agent.molotovs = 0;
  agent.hes = 0;
  agent.flashes = 0;
  if (!kind) return null;

  const gh = map.groundHeight(agent.pos.x, agent.pos.z, agent.pos.y);
  const dropPos: Vec3 = {
    x: agent.pos.x,
    y: gh,
    z: agent.pos.z,
  };

  const dropped: DroppedUtility = {
    id: nextId,
    kind,
    pos: dropPos,
    droppedByAgentId: agent.id,
    droppedAtTick: tick,
    source: 'death',
  };
  droppedUtilities.push(dropped);

  if (emitSound) {
    emitSound({
      kind: 'utility_drop',
      sourceAgentId: agent.id,
      sourceTeam: agent.team,
      pos: cloneVec3(dropPos),
      radius: SOUND_RADII.utility_drop,
      loudness: 0.45,
    });
  }

  return dropped;
}

/**
 * Voluntarily drops 1 unit of the agent's active utility (or highest-value utility
 * if holding a weapon) 1.1m ahead on walkable ground for a teammate to pick up.
 * Automatically switches agent back to slot 1 if the dropped slot is now empty.
 */
export function dropActiveUtility(
  agent: AgentState,
  droppedUtilities: DroppedUtility[],
  nextId: number,
  tick: number,
  map: MapBackend,
  emitSound?: SoundEmitFn,
): DroppedUtility | null {
  if (!agent.alive) return null;

  let kind: UtilityId | null = null;
  if (isUtilityId(agent.activeWeapon) && getUtilityCount(agent, agent.activeWeapon) > 0) {
    kind = agent.activeWeapon;
  } else {
    kind = getHighestValueUtility(agent);
  }
  if (!kind) return null;

  const remaining = getUtilityCount(agent, kind) - 1;
  setUtilityCount(agent, kind, remaining);

  const fwd = forward2D(agent.yaw);
  const resolved = map.resolveHorizontalMove(
    agent.pos,
    fwd.x * 1.1,
    fwd.z * 1.1,
    0.25,
    0.5,
  );
  const gh = map.groundHeight(resolved.x, resolved.z, resolved.y);
  const dropPos: Vec3 = {
    x: resolved.x,
    y: gh,
    z: resolved.z,
  };

  if (agent.activeWeapon === kind && remaining <= 0) {
    agent.activeSlot = 1;
    agent.activeWeapon = agent.primaryWeapon;
  }

  const dropped: DroppedUtility = {
    id: nextId,
    kind,
    pos: dropPos,
    droppedByAgentId: agent.id,
    droppedAtTick: tick,
    source: 'teammate_pass',
  };
  droppedUtilities.push(dropped);

  if (emitSound) {
    emitSound({
      kind: 'utility_drop',
      sourceAgentId: agent.id,
      sourceTeam: agent.team,
      pos: cloneVec3(dropPos),
      radius: SOUND_RADII.utility_drop,
      loudness: 0.45,
    });
  }

  return dropped;
}

/**
 * Lets nearby alive agents pick up ground utilities within `UTILITY_PICKUP_RADIUS`
 * subject to per-kind & total capacity caps (`canPickupUtility`) and self-drop delay
 * (`UTILITY_DROP_PICKUP_DELAY_TICKS` for the same dropper; 4 ticks for teammate pass).
 */
export function pickupNearbyUtilities(
  agents: AgentState[],
  droppedUtilities: DroppedUtility[],
  tick: number,
  emitSound?: SoundEmitFn,
): UtilityPickupRecord[] {
  const picked: UtilityPickupRecord[] = [];
  if (droppedUtilities.length === 0) return picked;

  for (let i = droppedUtilities.length - 1; i >= 0; i--) {
    const item = droppedUtilities[i]!;
    let bestAgent: AgentState | null = null;
    let bestDist = UTILITY_PICKUP_RADIUS + 1e-6;

    for (let aIdx = 0; aIdx < agents.length; aIdx++) {
      const a = agents[aIdx]!;
      if (!a.alive) continue;
      if (!canPickupUtility(a, item.kind)) continue;

      const ageTicks = tick - item.droppedAtTick;
      const minDelay =
        a.id === item.droppedByAgentId
          ? UTILITY_DROP_PICKUP_DELAY_TICKS
          : item.source === 'teammate_pass'
            ? UTILITY_TEAMMATE_PICKUP_DELAY_TICKS
            : 0;
      if (ageTicks < minDelay) continue;

      if (Math.abs(a.pos.y - item.pos.y) > 1.3) continue;
      const d = dist2D(a.pos, item.pos);
      if (d < bestDist) {
        bestDist = d;
        bestAgent = a;
      }
    }

    if (bestAgent) {
      setUtilityCount(bestAgent, item.kind, getUtilityCount(bestAgent, item.kind) + 1);
      picked.push({ agentId: bestAgent.id, kind: item.kind });

      if (emitSound) {
        emitSound({
          kind: 'utility_pickup',
          sourceAgentId: bestAgent.id,
          sourceTeam: bestAgent.team,
          pos: cloneVec3(item.pos),
          radius: SOUND_RADII.utility_pickup,
          loudness: 0.4,
        });
      }

      droppedUtilities.splice(i, 1);
    }
  }

  return picked;
}
