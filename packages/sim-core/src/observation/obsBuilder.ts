import { TICK_RATE } from '../types/common.js';
import type { Team, UtilityId, Vec3, ZoneId } from '../types/common.js';
import type { DecisionTrace } from '../types/ai.js';
import {
  getEffectiveSmokeOpaqueRadius,
  type MapBackend,
  type MapMetadata,
  type SmokeOccluder,
} from '../types/map.js';
import type {
  AccessModeDescriptor,
  DamageIndicator,
  GodStructuredObservation,
  HeardSoundInfo,
  MultimodalNonIntrusiveObservation,
  ObjectivePublicInfo,
  RadarBlip,
  SelfStructuredState,
  SharedTeamIntelEntry,
  TeamStructuredObservation,
  TeammateStructuredInfo,
  VisibleEnemyInfo,
} from '../types/observation.js';
import type { AgentState, GunState, WorldState } from '../types/world.js';
import type { SeededRng } from '../math/rng.js';
import {
  TWO_PI,
  angleDiff,
  clamp,
  cloneVec3,
  dist2D,
  dist3D,
  forward2D,
  right2D,
  yawToTarget,
} from '../math/vec.js';
import { getAgentEyePos } from '../mechanics/movement.js';
import type { SoundBus } from '../mechanics/sound.js';
import { isWeaponId } from '../mechanics/weapons.js';

export const AGENT_FOV_RAD = (100 * Math.PI) / 180;
export const MAX_VISION_RANGE = 65;
export const SMOKE_INSIDE_VISION_RANGE = 2.0;
export const DAMAGE_INDICATOR_SECONDS = 0.8;

export const TEAM_INTEL_DELAY_SECONDS = 0.22;
export const TEAM_INTEL_EXPIRY_SECONDS = 8.0;
export const LOCAL_RAY_COUNT = 16;
export const LOCAL_RAY_MAX_DIST = 25;
export const SMOKE_PROXIMITY_VISIBLE_DIST = 6.0;
export const FIRE_PROXIMITY_VISIBLE_DIST = 8.0;
export const DROPPED_UTILITY_PROXIMITY_VISIBLE_DIST = 4.0;

export const ACCESS_MODE_DESCRIPTORS: readonly AccessModeDescriptor[] = Object.freeze([
  Object.freeze({
    mode: 'god_structured',
    label: 'God Structured (Oracle)',
    description: 'Omniscient WorldState + DecisionTraces for analytics, replay review, and oracle teachers.',
  }),
  Object.freeze({
    mode: 'team_structured',
    label: 'Team Structured (Fair)',
    description: 'Strictly fair FOV, wall/smoke LOS, occluded audio, delayed team comms, and legal objective info.',
  }),
  Object.freeze({
    mode: 'multimodal_nonintrusive',
    label: 'Multimodal Non-Intrusive',
    description: 'Raw first-person RGB pixels and spatial stereo PCM audio only; zero structured world coordinates.',
  }),
]);

interface StoredIntelReport {
  targetId: number;
  pos: Vec3;
  zoneId: ZoneId;
  reportedByAgentId: number;
  observedTick: number;
  availableTick: number;
  expiresAtTick: number;
}

/**
 * Instance-scoped per-team delayed communication buffer (zero global mutable state).
 * Enemy sightings become available to teammates after ~220ms comms delay and decay over 8 seconds.
 */
export class TeamIntelBuffer {
  private readonly byTeam: Record<Team, Map<number, StoredIntelReport[]>> = {
    CT: new Map(),
    T: new Map(),
  };

  reset(): void {
    this.byTeam.CT.clear();
    this.byTeam.T.clear();
  }

  recordSighting(
    reportingTeam: Team,
    reportedByAgentId: number,
    targetId: number,
    pos: Readonly<Vec3>,
    zoneId: ZoneId,
    tick: number,
    tickRate: number = TICK_RATE,
  ): void {
    const delayTicks = Math.max(1, Math.round(TEAM_INTEL_DELAY_SECONDS * tickRate));
    const expiryTicks = Math.max(delayTicks + 1, Math.round(TEAM_INTEL_EXPIRY_SECONDS * tickRate));

    const entry: StoredIntelReport = {
      targetId,
      pos: cloneVec3(pos),
      zoneId,
      reportedByAgentId,
      observedTick: tick,
      availableTick: tick + delayTicks,
      expiresAtTick: tick + expiryTicks,
    };

    const teamMap = this.byTeam[reportingTeam];
    let queue = teamMap.get(targetId);
    if (!queue) {
      queue = [];
      teamMap.set(targetId, queue);
    }

    // Deduplicate same-tick reports from multiple teammates spotting the same target
    if (queue.length > 0 && queue[queue.length - 1]!.observedTick === tick) {
      queue[queue.length - 1] = entry;
    } else {
      queue.push(entry);
    }

    this.compactQueue(queue, tick);
  }

  /** Removes intel for an eliminated target so stale pre-death callouts do not persist. */
  clearTarget(targetId: number): void {
    this.byTeam.CT.delete(targetId);
    this.byTeam.T.delete(targetId);
  }

  /** Compacts expired and superseded reports up to `currentTick`. */
  prune(currentTick: number): void {
    const teams: readonly Team[] = ['CT', 'T'];
    for (let t = 0; t < teams.length; t++) {
      const teamMap = this.byTeam[teams[t]!];
      for (const [targetId, queue] of teamMap.entries()) {
        this.compactQueue(queue, currentTick);
        if (queue.length === 0) {
          teamMap.delete(targetId);
        }
      }
    }
  }

  /**
   * Returns strictly available (`availableTick <= currentTick`) and unexpired reports
   * for `team`, with decaying confidence over `TEAM_INTEL_EXPIRY_SECONDS`.
   */
  getAvailableIntel(
    team: Team,
    currentTick: number,
    tickRate: number = TICK_RATE,
  ): SharedTeamIntelEntry[] {
    const teamMap = this.byTeam[team];
    const out: SharedTeamIntelEntry[] = [];

    for (const queue of teamMap.values()) {
      let newestAvailable: StoredIntelReport | undefined;
      for (let i = 0; i < queue.length; i++) {
        const rep = queue[i]!;
        if (rep.availableTick <= currentTick && rep.expiresAtTick >= currentTick) {
          if (!newestAvailable || rep.observedTick > newestAvailable.observedTick) {
            newestAvailable = rep;
          }
        }
      }

      if (newestAvailable) {
        const ageSeconds = Math.max(0, (currentTick - newestAvailable.observedTick) / tickRate);
        const confidence = clamp(1 - ageSeconds / TEAM_INTEL_EXPIRY_SECONDS, 0.05, 1);
        out.push({
          targetId: newestAvailable.targetId,
          pos: cloneVec3(newestAvailable.pos),
          zoneId: newestAvailable.zoneId,
          reportedByAgentId: newestAvailable.reportedByAgentId,
          observedTick: newestAvailable.observedTick,
          availableTick: newestAvailable.availableTick,
          ageSeconds,
          confidence,
        });
      }
    }

    out.sort((a, b) =>
      b.observedTick !== a.observedTick
        ? b.observedTick - a.observedTick
        : a.targetId - b.targetId,
    );
    return out;
  }

  private compactQueue(queue: StoredIntelReport[], currentTick: number): void {
    let newestAvail: StoredIntelReport | undefined;
    const pending: StoredIntelReport[] = [];

    for (let i = 0; i < queue.length; i++) {
      const rep = queue[i]!;
      if (rep.expiresAtTick < currentTick) continue;
      if (rep.availableTick <= currentTick) {
        if (!newestAvail || rep.observedTick > newestAvail.observedTick) {
          newestAvail = rep;
        }
      } else {
        pending.push(rep);
      }
    }

    queue.length = 0;
    if (newestAvail) {
      queue.push(newestAvail);
    }
    for (let i = 0; i < pending.length; i++) {
      queue.push(pending[i]!);
    }
  }
}

function getActiveSmokeOccluders(world: WorldState): SmokeOccluder[] {
  const out: SmokeOccluder[] = [];
  for (let i = 0; i < world.smokes.length; i++) {
    const s = world.smokes[i]!;
    if (s.remainingSeconds > 0 && s.radius > 0.05) {
      out.push(s);
    }
  }
  return out;
}

function isEyeInsideSmoke(
  observer: AgentState,
  eyePos: Readonly<Vec3>,
  smokes: readonly SmokeOccluder[],
): boolean {
  if (observer.inSmoke) return true;
  for (let i = 0; i < smokes.length; i++) {
    const s = smokes[i]!;
    const effR = getEffectiveSmokeOpaqueRadius(s) * 1.04;
    if (effR <= 0.1) continue;
    const dx = eyePos.x - s.pos.x;
    const dy = eyePos.y - s.pos.y;
    const dz = eyePos.z - s.pos.z;
    if (dx * dx + dy * dy + dz * dz <= effR * effR) {
      return true;
    }
  }
  return false;
}

/**
 * Computes strictly fair direct line-of-sight enemy visibility for `observer`:
 * - Alive enemies only
 * - Observer must be alive and not fully flash-blinded (`flashBlindness < 0.85`)
 * - Smoke-exit vision asymmetry:
 *   * Inside smoke (`observer.inSmoke` or eye within `0.96 * radius`): max vision range collapses to `2.0m`.
 *   * Outside smoke: also probes target's leading front-body & shoulder points so an enemy
 *     exiting smoke is spotted before their eye clears the smoke sphere.
 * - Within `AGENT_FOV_RAD / 2` horizontal cone around `observer.yaw`
 * - Unobstructed wall + smoke LOS to target head or body
 */
export function findVisibleEnemies(
  observer: AgentState,
  world: WorldState,
  map: MapBackend,
  activeSmokes?: readonly SmokeOccluder[],
): VisibleEnemyInfo[] {
  if (!observer.alive || observer.flashBlindness >= 0.85) {
    return [];
  }

  const smokes = activeSmokes ?? getActiveSmokeOccluders(world);
  const eyePos = getAgentEyePos(observer);
  const observerInSmoke = isEyeInsideSmoke(observer, eyePos, smokes);
  const maxRange = observerInSmoke ? SMOKE_INSIDE_VISION_RANGE : MAX_VISION_RANGE;
  const losSmokes = observerInSmoke ? undefined : smokes;
  const halfFov = AGENT_FOV_RAD * 0.5;
  const visible: VisibleEnemyInfo[] = [];

  for (let i = 0; i < world.agents.length; i++) {
    const target = world.agents[i]!;
    if (!target.alive || target.team === observer.team) continue;

    const distance = dist3D(observer.pos, target.pos);
    if (distance > maxRange) continue;

    const horizDist = dist2D(observer.pos, target.pos);
    const relativeBearing =
      horizDist > 1e-4 ? angleDiff(observer.yaw, yawToTarget(observer.pos, target.pos)) : 0;
    if (Math.abs(relativeBearing) > halfFov) continue;

    const headY = target.crouched ? 1.1 : 1.62;
    const chestY = target.crouched ? 0.78 : 1.24;
    const armY = target.crouched ? 0.74 : 1.16;
    const headPos: Vec3 = { x: target.pos.x, y: target.pos.y + headY, z: target.pos.z };
    const chestPos: Vec3 = { x: target.pos.x, y: target.pos.y + chestY, z: target.pos.z };

    const headVisible = map.hasLineOfSight(eyePos, headPos, losSmokes);
    const centerBodyVisible = map.hasLineOfSight(eyePos, chestPos, losSmokes);
    let bodyVisible = centerBodyVisible;
    let visibleAimPoint: Vec3 | undefined = centerBodyVisible
      ? cloneVec3(chestPos)
      : headVisible
        ? cloneVec3(headPos)
        : undefined;
    let exposedRegion: 'head' | 'chest' | 'limb' = centerBodyVisible
      ? 'chest'
      : headVisible
        ? 'head'
        : 'limb';

    // Check exposed arms/shoulders (aligned to real STANDING/CROUCHED limb hitboxes at localX = ±0.28)
    // plus leading front-chest silhouette for smoke-exit vision asymmetry.
    if (!observerInSmoke && !centerBodyVisible) {
      const fwd = forward2D(target.yaw);
      const right = right2D(target.yaw);
      const leftArm: Vec3 = {
        x: target.pos.x - right.x * 0.28,
        y: target.pos.y + armY,
        z: target.pos.z - right.z * 0.28,
      };
      const rightArm: Vec3 = {
        x: target.pos.x + right.x * 0.28,
        y: target.pos.y + armY,
        z: target.pos.z + right.z * 0.28,
      };
      const frontChest: Vec3 = {
        x: target.pos.x + fwd.x * 0.32,
        y: target.pos.y + chestY,
        z: target.pos.z + fwd.z * 0.32,
      };
      const frontVisible = map.hasLineOfSight(eyePos, frontChest, smokes);
      const leftArmVisible = map.hasLineOfSight(eyePos, leftArm, smokes);
      const rightArmVisible = map.hasLineOfSight(eyePos, rightArm, smokes);

      if (frontVisible || leftArmVisible || rightArmVisible) {
        bodyVisible = true;
        if (!headVisible) {
          if (frontVisible) {
            visibleAimPoint = cloneVec3(chestPos);
            exposedRegion = 'chest';
          } else if (leftArmVisible && !rightArmVisible) {
            visibleAimPoint = cloneVec3(leftArm);
            exposedRegion = 'limb';
          } else if (rightArmVisible && !leftArmVisible) {
            visibleAimPoint = cloneVec3(rightArm);
            exposedRegion = 'limb';
          } else {
            // Both arms visible (e.g. narrow pillar blocking center) — pick closer arm
            const leftDist = dist3D(eyePos, leftArm);
            const rightDist = dist3D(eyePos, rightArm);
            visibleAimPoint = cloneVec3(leftDist <= rightDist ? leftArm : rightArm);
            exposedRegion = 'limb';
          }
        }
      }
    }

    if (!headVisible && !bodyVisible) continue;

    visible.push({
      id: target.id,
      pos: cloneVec3(target.pos),
      vel: cloneVec3(target.vel),
      distance,
      relativeBearing,
      crouched: target.crouched,
      weapon: target.activeWeapon,
      headVisible,
      bodyVisible,
      visibleAimPoint,
      exposedRegion,
      zoneId: target.zoneId,
    });
  }

  visible.sort((a, b) => (a.distance !== b.distance ? a.distance - b.distance : a.id - b.id));
  return visible;
}

/**
 * Records all newly observed direct enemy sightings into each team's delayed intel buffer.
 */
export function recordTeamVisionIntel(
  world: WorldState,
  map: MapBackend,
  teamIntel: TeamIntelBuffer,
  tickRate: number = TICK_RATE,
): void {
  const activeSmokes = getActiveSmokeOccluders(world);
  for (let i = 0; i < world.agents.length; i++) {
    const observer = world.agents[i]!;
    if (!observer.alive || observer.flashBlindness >= 0.85) continue;

    const spotted = findVisibleEnemies(observer, world, map, activeSmokes);
    for (let j = 0; j < spotted.length; j++) {
      const e = spotted[j]!;
      teamIntel.recordSighting(
        observer.team,
        observer.id,
        e.id,
        e.pos,
        e.zoneId,
        world.tick,
        tickRate,
      );
    }
  }
}

function cloneGuns(guns: AgentState['guns']): AgentState['guns'] {
  const cloneGun = (g: GunState): GunState => ({
    ammo: g.ammo,
    reserve: g.reserve,
    cooldown: g.cooldown,
    reloadLeft: g.reloadLeft,
  });
  return {
    ak47: cloneGun(guns.ak47),
    m4a1: cloneGun(guns.m4a1),
    awp: cloneGun(guns.awp),
    usp: cloneGun(guns.usp),
    knife: cloneGun(guns.knife),
  };
}

function cloneAgentState(a: AgentState): AgentState {
  return {
    ...a,
    pos: cloneVec3(a.pos),
    vel: cloneVec3(a.vel),
    guns: cloneGuns(a.guns),
  };
}

/** Produces a completely detached deep copy of `WorldState` for safe snapshots. */
export function cloneWorldState(world: WorldState): WorldState {
  return {
    tick: world.tick,
    simTime: world.simTime,
    mode: world.mode,
    mapId: world.mapId,
    phase: world.phase,
    round: world.round,
    roundTimeRemaining: world.roundTimeRemaining,
    phaseTimer: world.phaseTimer,
    score: { CT: world.score.CT, T: world.score.T },
    roundWinner: world.roundWinner,
    roundEndReason: world.roundEndReason,
    matchWinner: world.matchWinner,
    agents: world.agents.map(cloneAgentState),
    bomb: {
      ...world.bomb,
      pos: cloneVec3(world.bomb.pos),
    },
    projectiles: world.projectiles.map((p) => ({
      ...p,
      pos: cloneVec3(p.pos),
      vel: cloneVec3(p.vel),
    })),
    smokes: world.smokes.map((s) => ({
      ...s,
      pos: cloneVec3(s.pos),
    })),
    fires: world.fires.map((f) => ({
      ...f,
      pos: cloneVec3(f.pos),
    })),
    droppedUtilities: world.droppedUtilities.map((d) => ({
      ...d,
      pos: cloneVec3(d.pos),
    })),
    recentFlashes: world.recentFlashes.map((f) => ({
      ...f,
      pos: cloneVec3(f.pos),
    })),
    recentExplosions: world.recentExplosions.map((e) => ({
      ...e,
      pos: cloneVec3(e.pos),
    })),
    recentSounds: world.recentSounds.map((s) => ({
      ...s,
      pos: cloneVec3(s.pos),
    })),
    recentTracers: world.recentTracers.map((t) => ({
      ...t,
      from: cloneVec3(t.from),
      to: cloneVec3(t.to),
    })),
    killFeed: world.killFeed.map((k) => ({ ...k })),
  };
}

function cloneDecisionTrace(trace: DecisionTrace): DecisionTrace {
  const cloned: DecisionTrace = {
    ...trace,
    targetPos: trace.targetPos ? cloneVec3(trace.targetPos) : null,
  };
  if (trace.beliefSnapshot) {
    cloned.beliefSnapshot = trace.beliefSnapshot.map((b) => ({
      ...b,
      pos: cloneVec3(b.pos),
    }));
  }
  return cloned;
}

/**
 * Mode 1: God Structured Observation (omniscient safe-cloned snapshot).
 */
export function buildGodObservation(
  world: WorldState,
  mapMeta: MapMetadata,
  traces: Readonly<Record<number, DecisionTrace>> = {},
): GodStructuredObservation {
  const clonedTraces: Record<number, DecisionTrace> = {};
  const keys = Object.keys(traces);
  for (let i = 0; i < keys.length; i++) {
    const id = Number(keys[i]);
    const tr = traces[id];
    if (tr) {
      clonedTraces[id] = cloneDecisionTrace(tr);
    }
  }

  return {
    accessMode: 'god_structured',
    tick: world.tick,
    simTime: world.simTime,
    world: cloneWorldState(world),
    mapMeta,
    traces: clonedTraces,
  };
}

/**
 * Mode 2: Team Structured Observation.
 * Strictly enforces competitive fairness rules:
 * - FOV + wall/smoke LOS for visible enemies and smokes
 * - Wall-attenuated directional audio via SoundBus (excluding self's own footsteps/reloads)
 * - Delayed per-team comms intel (availableTick <= tick)
 * - Legal public/team objective state (NEVER leaks hidden T bomb carrier to CT)
 */
export function buildTeamStructuredObservation(
  world: WorldState,
  agentId: number,
  map: MapBackend,
  soundBus: SoundBus,
  teamIntel: TeamIntelBuffer,
  rng: SeededRng,
  tickRate: number = TICK_RATE,
): TeamStructuredObservation {
  const agent = world.agents.find((a) => a.id === agentId);
  if (!agent) {
    throw new Error(`Unknown agentId: ${agentId}`);
  }

  const activeSmokes = agent.alive ? getActiveSmokeOccluders(world) : [];
  const eyePos = getAgentEyePos(agent);
  const halfFov = AGENT_FOV_RAD * 0.5;

  // 1. Self state
  const activeGun = isWeaponId(agent.activeWeapon) ? agent.guns[agent.activeWeapon] : null;
  const self: SelfStructuredState = {
    id: agent.id,
    name: agent.name,
    team: agent.team,
    alive: agent.alive,
    pos: cloneVec3(agent.pos),
    vel: cloneVec3(agent.vel),
    speed2D: Math.hypot(agent.vel.x, agent.vel.z),
    counterStrafeReady: agent.counterStrafeReady,
    yaw: agent.yaw,
    pitch: agent.pitch,
    crouched: agent.crouched,
    walking: agent.walking,
    grounded: agent.grounded,
    hp: agent.hp,
    armor: agent.armor,
    activeSlot: agent.activeSlot,
    activeWeapon: agent.activeWeapon,
    scopeLevel: agent.scopeLevel,
    ammo: activeGun ? activeGun.ammo : 0,
    reserve: activeGun ? activeGun.reserve : 0,
    reloading: activeGun ? activeGun.reloadLeft > 0 : false,
    reloadLeft: activeGun ? activeGun.reloadLeft : 0,
    smokes: agent.smokes,
    flashes: agent.flashes,
    molotovs: agent.molotovs,
    hes: agent.hes,
    flashBlindness: agent.flashBlindness,
    inSmoke: agent.inSmoke,
    hasBomb: agent.hasBomb,
    hasDefuseKit: agent.hasDefuseKit,
    spreadCurrent: agent.spreadCurrent,
    zoneId: agent.zoneId,
  };

  // 2. Visible enemies (strict FOV + range + flash + wall/smoke LOS)
  const visibleEnemies = findVisibleEnemies(agent, world, map, activeSmokes);
  const visibleEnemyIds = new Set<number>();
  for (let i = 0; i < visibleEnemies.length; i++) {
    visibleEnemyIds.add(visibleEnemies[i]!.id);
  }

  // 3. Teammates (own team only) & legal public aliveCounts
  const teammates: TeammateStructuredInfo[] = [];
  const aliveById = new Map<number, boolean>();
  let aliveCT = 0;
  let aliveT = 0;
  for (let i = 0; i < world.agents.length; i++) {
    const other = world.agents[i]!;
    aliveById.set(other.id, other.alive);
    if (other.alive) {
      if (other.team === 'CT') aliveCT += 1;
      else aliveT += 1;
    }
    if (other.team !== agent.team || other.id === agent.id) continue;
    const otherGun = isWeaponId(other.activeWeapon) ? other.guns[other.activeWeapon] : null;
    teammates.push({
      id: other.id,
      name: other.name,
      alive: other.alive,
      pos: cloneVec3(other.pos),
      yaw: other.yaw,
      hp: other.hp,
      hasBomb: other.hasBomb,
      reloading: otherGun ? otherGun.reloadLeft > 0 : false,
      zoneId: other.zoneId,
    });
  }
  const aliveCounts = { CT: aliveCT, T: aliveT };

  // 4. Heard sounds (non-mutating deterministic fork keyed by tick & agentId; skipped when dead)
  let heardSounds: HeardSoundInfo[];
  if (agent.alive) {
    const querySalt = (Math.imul(world.tick + 1, 2654435761) ^ Math.imul(agent.id + 1, 2246822519)) >>> 0;
    const queryRng = rng.fork(querySalt);
    heardSounds = soundBus.getSoundsForListener(eyePos, agent.yaw, map, world.tick, queryRng, {
      excludeAgentId: agent.id,
      tickRate,
    });
  } else {
    heardSounds = [];
  }

  // 5. Delayed shared team intel (own team only, availableTick <= tick, living targets)
  const rawTeamIntel = teamIntel.getAvailableIntel(agent.team, world.tick, tickRate);
  const sharedIntel: SharedTeamIntelEntry[] = [];
  for (let i = 0; i < rawTeamIntel.length; i++) {
    const entry = rawTeamIntel[i]!;
    if (aliveById.get(entry.targetId) === false) continue;
    sharedIntel.push(entry);
  }

  // 6. Visible smoke clouds, fire zones, and dropped utilities (skipped when dead)
  const observerInSmoke = agent.alive ? isEyeInsideSmoke(agent, eyePos, activeSmokes) : false;
  const effectiveVisionRange = observerInSmoke ? SMOKE_INSIDE_VISION_RANGE : MAX_VISION_RANGE;
  const losSmokes = observerInSmoke ? undefined : activeSmokes;

  const visibleSmokes: Array<{ id: number; pos: Vec3; radius: number }> = [];
  const visibleFires: Array<{ id: number; pos: Vec3; radius: number; remainingSeconds: number }> = [];
  const visibleDroppedUtilities: Array<{ id: number; kind: UtilityId; pos: Vec3 }> = [];

  if (agent.alive && agent.flashBlindness < 0.85) {
    for (let i = 0; i < world.smokes.length; i++) {
      const s = world.smokes[i]!;
      if (s.remainingSeconds <= 0 || s.radius <= 0.05) continue;
      const dist = dist3D(eyePos, s.pos);
      if (dist <= SMOKE_PROXIMITY_VISIBLE_DIST) {
        visibleSmokes.push({ id: s.id, pos: cloneVec3(s.pos), radius: s.radius });
        continue;
      }
      if (dist > effectiveVisionRange) continue;
      const rel = Math.abs(angleDiff(agent.yaw, yawToTarget(agent.pos, s.pos)));
      if (rel <= halfFov && map.hasLineOfSight(eyePos, s.pos)) {
        visibleSmokes.push({ id: s.id, pos: cloneVec3(s.pos), radius: s.radius });
      }
    }

    for (let i = 0; i < world.fires.length; i++) {
      const f = world.fires[i]!;
      if (f.remainingSeconds <= 0) continue;
      const dist = dist3D(eyePos, f.pos);
      if (dist <= FIRE_PROXIMITY_VISIBLE_DIST) {
        visibleFires.push({
          id: f.id,
          pos: cloneVec3(f.pos),
          radius: f.radius,
          remainingSeconds: f.remainingSeconds,
        });
        continue;
      }
      if (dist > effectiveVisionRange) continue;
      const rel = Math.abs(angleDiff(agent.yaw, yawToTarget(agent.pos, f.pos)));
      const fireSightTarget: Vec3 = { x: f.pos.x, y: f.pos.y + 0.4, z: f.pos.z };
      if (rel <= halfFov && map.hasLineOfSight(eyePos, fireSightTarget, losSmokes)) {
        visibleFires.push({
          id: f.id,
          pos: cloneVec3(f.pos),
          radius: f.radius,
          remainingSeconds: f.remainingSeconds,
        });
      }
    }

    for (let i = 0; i < world.droppedUtilities.length; i++) {
      const d = world.droppedUtilities[i]!;
      const dist = dist3D(eyePos, d.pos);
      const utilSightTarget: Vec3 = { x: d.pos.x, y: d.pos.y + 0.25, z: d.pos.z };
      if (dist <= DROPPED_UTILITY_PROXIMITY_VISIBLE_DIST) {
        if (map.hasLineOfSight(eyePos, utilSightTarget)) {
          visibleDroppedUtilities.push({ id: d.id, kind: d.kind, pos: cloneVec3(d.pos) });
        }
        continue;
      }
      if (dist > effectiveVisionRange) continue;
      const rel = Math.abs(angleDiff(agent.yaw, yawToTarget(agent.pos, d.pos)));
      if (rel <= halfFov && map.hasLineOfSight(eyePos, utilSightTarget, losSmokes)) {
        visibleDroppedUtilities.push({ id: d.id, kind: d.kind, pos: cloneVec3(d.pos) });
      }
    }
  }

  // 7. Legal objective info (ZERO hidden bomb carrier leaks to CT!)
  const bomb = world.bomb;
  let knownBombPos: Vec3 | null = null;
  let visibleBombSite: 'A' | 'B' | null = null;
  let visiblePlantProgress = 0;
  let visibleDefuseProgress = 0;
  let visibleFuseRemaining: number | null = null;

  if (world.mode === 'bomb_defusal') {
    const isPlantedOrAfter =
      bomb.status === 'planted' || bomb.status === 'defused' || bomb.status === 'exploded';

    if (isPlantedOrAfter) {
      knownBombPos = cloneVec3(bomb.pos);
      visibleBombSite = bomb.site;
      visiblePlantProgress = 1;
      visibleDefuseProgress =
        bomb.status === 'defused' ? 1 : agent.team === 'CT' ? bomb.defuseProgress : 0;
      visibleFuseRemaining = bomb.status === 'planted' ? bomb.fuseRemaining : null;
    } else if (bomb.status === 'carried') {
      if (agent.team === 'T') {
        knownBombPos = cloneVec3(bomb.pos);
        visibleBombSite = bomb.site;
        visiblePlantProgress = bomb.plantProgress;
      }
    } else if (bomb.status === 'dropped') {
      if (agent.team === 'T') {
        knownBombPos = cloneVec3(bomb.pos);
      } else if (agent.alive && agent.flashBlindness < 0.85) {
        const bombDist = dist3D(eyePos, bomb.pos);
        const bombBearing = Math.abs(angleDiff(agent.yaw, yawToTarget(agent.pos, bomb.pos)));
        const bombSightTarget: Vec3 = { x: bomb.pos.x, y: bomb.pos.y + 0.25, z: bomb.pos.z };
        if (
          bombDist <= effectiveVisionRange &&
          bombBearing <= halfFov &&
          map.hasLineOfSight(eyePos, bombSightTarget, losSmokes)
        ) {
          knownBombPos = cloneVec3(bomb.pos);
        }
      }
    }
  }

  const maskedBombStatus =
    world.mode === 'bomb_defusal' &&
    agent.team === 'CT' &&
    bomb.status === 'dropped' &&
    knownBombPos === null
      ? 'carried'
      : bomb.status;

  const objective: ObjectivePublicInfo = {
    bombStatus: maskedBombStatus,
    bombSite: visibleBombSite,
    knownBombPos,
    plantProgress: visiblePlantProgress,
    defuseProgress: visibleDefuseProgress,
    fuseRemaining: visibleFuseRemaining,
  };

  // 8. Radar blips (composed STRICTLY from already-filtered legal observations)
  const radarBlips: RadarBlip[] = [
    {
      kind: 'self',
      pos: cloneVec3(self.pos),
      yaw: self.yaw,
      confidence: 1,
      label: self.name,
    },
  ];

  for (let i = 0; i < teammates.length; i++) {
    const tm = teammates[i]!;
    if (!tm.alive) continue;
    radarBlips.push({
      kind: 'teammate',
      pos: cloneVec3(tm.pos),
      yaw: tm.yaw,
      confidence: 1,
      label: tm.name,
    });
  }

  for (let i = 0; i < visibleEnemies.length; i++) {
    const e = visibleEnemies[i]!;
    radarBlips.push({
      kind: 'enemy_spotted',
      pos: cloneVec3(e.pos),
      confidence: 1,
    });
  }

  for (let i = 0; i < sharedIntel.length; i++) {
    const intel = sharedIntel[i]!;
    if (visibleEnemyIds.has(intel.targetId)) continue;
    radarBlips.push({
      kind: 'enemy_reported',
      pos: cloneVec3(intel.pos),
      confidence: intel.confidence,
    });
  }

  let soundBlipsAdded = 0;
  for (let i = 0; i < heardSounds.length && soundBlipsAdded < 6; i++) {
    const s = heardSounds[i]!;
    if (s.ageSeconds > 1.2 || s.intensity < 0.35) continue;
    radarBlips.push({
      kind: 'sound',
      pos: cloneVec3(s.estimatedPos),
      radius: Math.max(1.5, s.estimatedDistance * 0.15),
      confidence: s.intensity,
      label: s.kind,
    });
    soundBlipsAdded += 1;
  }

  if (objective.knownBombPos) {
    radarBlips.push({
      kind: 'bomb',
      pos: cloneVec3(objective.knownBombPos),
      confidence: 1,
      label: objective.bombSite ? `Site ${objective.bombSite}` : 'C4',
    });
  }

  for (let i = 0; i < visibleSmokes.length; i++) {
    const sm = visibleSmokes[i]!;
    radarBlips.push({
      kind: 'smoke',
      pos: cloneVec3(sm.pos),
      radius: sm.radius,
      confidence: 0.9,
    });
  }

  for (let i = 0; i < visibleFires.length; i++) {
    const fire = visibleFires[i]!;
    radarBlips.push({
      kind: 'fire',
      pos: cloneVec3(fire.pos),
      radius: fire.radius,
      confidence: 0.95,
    });
  }

  for (let i = 0; i < visibleDroppedUtilities.length; i++) {
    const du = visibleDroppedUtilities[i]!;
    radarBlips.push({
      kind: 'dropped_utility',
      pos: cloneVec3(du.pos),
      confidence: 0.9,
      label: du.kind,
    });
  }

  // 9. Damage indicator (active for DAMAGE_INDICATOR_SECONDS after last hit)
  const hurtAgeTicks = world.tick - agent.lastHurtTick;
  const maxHurtTicks = DAMAGE_INDICATOR_SECONDS * tickRate;
  const dmgActive =
    agent.alive &&
    agent.lastHurtTick >= 0 &&
    hurtAgeTicks >= 0 &&
    hurtAgeTicks <= maxHurtTicks;
  const damageIndicator: DamageIndicator = {
    active: dmgActive,
    relativeBearing: dmgActive ? angleDiff(agent.yaw, agent.lastHurtFromAngle) : 0,
    intensity: dmgActive ? clamp(1 - hurtAgeTicks / maxHurtTicks, 0, 1) : 0,
  };

  // 10. 16-ray horizontal obstacle/cover scan evenly spaced CCW around self.yaw (skipped when dead)
  let localRayDistances: number[];
  if (agent.alive) {
    localRayDistances = new Array<number>(LOCAL_RAY_COUNT);
    const rayOrigin: Vec3 = {
      x: agent.pos.x,
      y: agent.pos.y + (agent.crouched ? 0.8 : 1.0),
      z: agent.pos.z,
    };
    for (let i = 0; i < LOCAL_RAY_COUNT; i++) {
      const angle = agent.yaw + (i / LOCAL_RAY_COUNT) * TWO_PI;
      const hit = map.raycast(
        rayOrigin,
        { x: -Math.sin(angle), y: 0, z: -Math.cos(angle) },
        LOCAL_RAY_MAX_DIST,
      );
      localRayDistances[i] = hit.hit ? hit.distance : LOCAL_RAY_MAX_DIST;
    }
  } else {
    localRayDistances = [];
  }

  return {
    accessMode: 'team_structured',
    tick: world.tick,
    simTime: world.simTime,
    gameMode: world.mode,
    phase: world.phase,
    round: world.round,
    roundTimeRemaining: world.roundTimeRemaining,
    score: { CT: world.score.CT, T: world.score.T },
    aliveCounts,
    self,
    visibleEnemies,
    teammates,
    heardSounds,
    teamIntel: sharedIntel,
    visibleSmokes,
    visibleFires,
    visibleDroppedUtilities,
    objective,
    radarBlips,
    damageIndicator,
    localRayDistances,
  };
}

/**
 * Mode 3: Multimodal Non-Intrusive Observation container.
 * Strictly holds ONLY raw sensory buffers (RGB pixels + stereo PCM audio) —
 * ZERO structured entity, teammate, enemy, objective, or sound coordinates.
 */
export function createMultimodalObservationShell(
  tick: number,
  simTime: number,
  width: number,
  height: number,
  rgbFrame: Uint8ClampedArray | null,
  audioStereoPcm: Float32Array | null,
  sampleRate: number,
): MultimodalNonIntrusiveObservation {
  return {
    accessMode: 'multimodal_nonintrusive',
    tick,
    simTime,
    width,
    height,
    rgbFrame,
    audioStereoPcm,
    sampleRate,
  };
}
