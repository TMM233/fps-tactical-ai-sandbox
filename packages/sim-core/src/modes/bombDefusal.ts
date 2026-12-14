import type { AgentAction } from '../types/action.js';
import type { SimConfig, Team, Vec3 } from '../types/common.js';
import type { MapBackend } from '../types/map.js';
import type { AgentState, WorldState } from '../types/world.js';
import { cloneVec3, dist2D, dist3D, yawToTarget } from '../math/vec.js';
import { ARMOR_ABSORPTION_RATIO } from '../mechanics/combat.js';
import { SOUND_RADII } from '../mechanics/sound.js';
import type { SoundEmitFn } from '../mechanics/sound.js';

export const PLANT_SECONDS = 3.2;
export const DEFUSE_SECONDS = 10.0;
export const KIT_DEFUSE_SECONDS = 5.0;
export const BOMB_FUSE_SECONDS = 40.0;
export const BOMB_BLAST_RADIUS = 18.0;
export const ROUND_END_DELAY_SECONDS = 4.0;

export const BOMB_PICKUP_RADIUS = 1.4;
export const BOMB_DEFUSE_RADIUS = 2.4;
export const BOMB_INTERACT_MAX_SPEED = 1.2;

export type BombKillCallback = (victim: AgentState, weapon: 'bomb') => void;

/**
 * Returns `'A'`, `'B'`, or `null` depending on whether `pos` lies inside a map bomb site volume.
 */
export function isInsideBombSite(pos: Readonly<Vec3>, map: MapBackend): 'A' | 'B' | null {
  const sites = map.def.bombSites;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i]!;
    if (
      pos.x >= s.min.x &&
      pos.x <= s.max.x &&
      pos.z >= s.min.z &&
      pos.z <= s.max.z &&
      pos.y >= s.min.y - 0.35 &&
      pos.y <= s.max.y + 0.5
    ) {
      return s.id;
    }
  }
  return null;
}

function finishBombRound(
  world: WorldState,
  winner: Team,
  reason: string,
  config: SimConfig,
): void {
  world.score[winner] += 1;
  world.roundWinner = winner;
  world.roundEndReason = reason;

  const winTarget = Math.ceil(config.maxRounds / 2) + (config.maxRounds % 2 === 0 ? 1 : 0);
  if (
    world.score.CT >= winTarget ||
    world.score.T >= winTarget ||
    world.round >= config.maxRounds
  ) {
    world.phase = 'match_end';
    world.phaseTimer = 0;
    world.matchWinner =
      world.score.CT > world.score.T
        ? 'CT'
        : world.score.T > world.score.CT
          ? 'T'
          : 'draw';
  } else {
    world.phase = 'round_end';
    world.phaseTimer = ROUND_END_DELAY_SECONDS;
  }
}

function findAgentById(agents: readonly AgentState[], id: number | null): AgentState | undefined {
  if (id === null) return undefined;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    if (a.id === id) return a;
  }
  return undefined;
}

function canDefuseBomb(
  agent: AgentState,
  action: AgentAction | undefined,
  bombPos: Readonly<Vec3>,
): boolean {
  if (!agent.alive || agent.team !== 'CT') return false;
  if (!action?.interact || !agent.grounded) return false;
  const speed2D = Math.hypot(agent.vel.x, agent.vel.z);
  if (speed2D > BOMB_INTERACT_MAX_SPEED) return false;
  if (dist2D(agent.pos, bombPos) > BOMB_DEFUSE_RADIUS) return false;
  if (Math.abs(agent.pos.y - bombPos.y) > 1.8) return false;
  return true;
}

/**
 * Advances Bomb Defusal rules for one tick:
 * - Syncs carried bomb position & drops on carrier death.
 * - Lets alive T within 1.4m pick up dropped bomb.
 * - Processes planting (3.2s inside A/B, grounded, speed <= 1.2 m/s), emitting plant_start/plant_complete.
 * - Processes planted bomb fuse (40s) + 1Hz bomb_tick sound + single-defuser CT defusal (5s kit / 10s no kit).
 * - Processes explosion blast damage/kills within BOMB_BLAST_RADIUS (18m).
 * - Evaluates elimination and timer expiration rules (after plant, T elimination does NOT end the round).
 */
export function updateBombDefusalMode(
  world: WorldState,
  actions: Readonly<Record<number, AgentAction>>,
  map: MapBackend,
  dt: number,
  config: SimConfig,
  emitSound?: SoundEmitFn,
  onKill?: BombKillCallback,
): void {
  if (world.phase !== 'live' || dt <= 0) return;

  const bomb = world.bomb;

  if (bomb.status === 'carried') {
    const carrier = findAgentById(world.agents, bomb.carrierId);

    if (!carrier || !carrier.alive) {
      if (carrier) {
        carrier.hasBomb = false;
        const dropY = map.groundHeight(carrier.pos.x, carrier.pos.z, carrier.pos.y);
        bomb.pos = { x: carrier.pos.x, y: dropY, z: carrier.pos.z };
      }
      bomb.status = 'dropped';
      bomb.carrierId = null;
      bomb.plantProgress = 0;
      bomb.planterId = null;
      bomb.site = null;
    } else {
      carrier.hasBomb = true;
      bomb.pos = cloneVec3(carrier.pos);

      const act = actions[carrier.id];
      const site = isInsideBombSite(carrier.pos, map);
      const speed2D = Math.hypot(carrier.vel.x, carrier.vel.z);
      const canPlant =
        Boolean(act?.interact) &&
        site !== null &&
        carrier.grounded &&
        speed2D <= BOMB_INTERACT_MAX_SPEED;

      if (canPlant) {
        if (bomb.planterId !== carrier.id) {
          bomb.planterId = carrier.id;
          bomb.site = site;
          if (emitSound) {
            emitSound({
              kind: 'plant_start',
              sourceAgentId: carrier.id,
              sourceTeam: 'T',
              pos: cloneVec3(carrier.pos),
              radius: SOUND_RADII.plant_start,
              loudness: 0.85,
            });
          }
        }

        bomb.site = site;
        bomb.plantProgress = Math.min(1, bomb.plantProgress + dt / PLANT_SECONDS);

        if (bomb.plantProgress >= 1) {
          const plantY = map.groundHeight(carrier.pos.x, carrier.pos.z, carrier.pos.y);
          bomb.status = 'planted';
          bomb.carrierId = null;
          bomb.planterId = null;
          bomb.plantProgress = 1;
          bomb.site = site;
          bomb.pos = { x: carrier.pos.x, y: plantY, z: carrier.pos.z };
          bomb.fuseRemaining = BOMB_FUSE_SECONDS;
          bomb.lastTickSecond = Math.floor(BOMB_FUSE_SECONDS);
          bomb.defuseProgress = 0;
          bomb.defuserId = null;
          carrier.hasBomb = false;

          if (emitSound) {
            emitSound({
              kind: 'plant_complete',
              sourceAgentId: carrier.id,
              sourceTeam: 'T',
              pos: cloneVec3(bomb.pos),
              radius: SOUND_RADII.plant_complete,
              loudness: 0.95,
            });
          }
        }
      } else {
        bomb.plantProgress = 0;
        bomb.planterId = null;
        bomb.site = null;
      }
    }
  } else if (bomb.status === 'dropped') {
    for (let i = 0; i < world.agents.length; i++) {
      const a = world.agents[i]!;
      if (!a.alive || a.team !== 'T') continue;
      if (
        dist2D(a.pos, bomb.pos) <= BOMB_PICKUP_RADIUS &&
        Math.abs(a.pos.y - bomb.pos.y) <= 1.5
      ) {
        bomb.status = 'carried';
        bomb.carrierId = a.id;
        bomb.pos = cloneVec3(a.pos);
        bomb.plantProgress = 0;
        bomb.planterId = null;
        bomb.site = null;
        a.hasBomb = true;
        break;
      }
    }
  } else if (bomb.status === 'planted') {
    bomb.fuseRemaining = Math.max(0, bomb.fuseRemaining - dt);

    // Emit 1Hz bomb_tick sound while armed
    const currentSecond = Math.floor(bomb.fuseRemaining);
    if (bomb.fuseRemaining > 0 && currentSecond < bomb.lastTickSecond) {
      bomb.lastTickSecond = currentSecond;
      if (emitSound) {
        emitSound({
          kind: 'bomb_tick',
          sourceAgentId: null,
          sourceTeam: null,
          pos: cloneVec3(bomb.pos),
          radius: SOUND_RADII.bomb_tick,
          loudness: 0.7,
        });
      }
    }

    // Validate existing active defuser (strictly 1 defuser at a time)
    let activeDefuser = findAgentById(world.agents, bomb.defuserId);
    if (activeDefuser && !canDefuseBomb(activeDefuser, actions[activeDefuser.id], bomb.pos)) {
      activeDefuser = undefined;
      bomb.defuserId = null;
      bomb.defuseProgress = 0;
    }

    // Acquire new defuser if none currently active
    if (!activeDefuser) {
      let bestCandidate: AgentState | undefined;
      let bestDist = Infinity;
      for (let i = 0; i < world.agents.length; i++) {
        const a = world.agents[i]!;
        if (!canDefuseBomb(a, actions[a.id], bomb.pos)) continue;
        const d = dist2D(a.pos, bomb.pos);
        if (d < bestDist) {
          bestDist = d;
          bestCandidate = a;
        }
      }
      if (bestCandidate) {
        activeDefuser = bestCandidate;
        bomb.defuserId = bestCandidate.id;
        bomb.defuseProgress = 0;
        if (emitSound) {
          emitSound({
            kind: 'defuse_start',
            sourceAgentId: bestCandidate.id,
            sourceTeam: 'CT',
            pos: cloneVec3(bomb.pos),
            radius: SOUND_RADII.defuse_start,
            loudness: 0.8,
          });
        }
      }
    }

    // Advance defuse progress
    if (activeDefuser) {
      const defuseDuration = activeDefuser.hasDefuseKit ? KIT_DEFUSE_SECONDS : DEFUSE_SECONDS;
      bomb.defuseProgress = Math.min(1, bomb.defuseProgress + dt / defuseDuration);
      if (bomb.defuseProgress >= 1) {
        bomb.status = 'defused';
        bomb.defuserId = null;
        bomb.defuseProgress = 1;
        finishBombRound(world, 'CT', 'bomb_defused', config);
        return;
      }
    }

    // Detonate when fuse expires
    if (bomb.fuseRemaining <= 0) {
      bomb.status = 'exploded';
      bomb.defuserId = null;
      bomb.defuseProgress = 0;

      for (let i = 0; i < world.agents.length; i++) {
        const a = world.agents[i]!;
        if (!a.alive) continue;
        const d = dist3D(a.pos, bomb.pos);
        if (d > BOMB_BLAST_RADIUS) continue;

        const rawDamage = 260 * (1 - 0.7 * (d / BOMB_BLAST_RADIUS));
        const armorDamage = Math.min(a.armor, rawDamage * ARMOR_ABSORPTION_RATIO);
        const hpDamage = rawDamage - armorDamage;

        a.armor = Math.max(0, a.armor - armorDamage);
        a.hp = Math.max(0, a.hp - hpDamage);
        a.lastHurtTick = world.tick;
        a.lastHurtFromAngle = yawToTarget(a.pos, bomb.pos);

        if (a.hp <= 0) {
          a.hp = 0;
          a.alive = false;
          a.deaths += 1;
          if (onKill) {
            onKill(a, 'bomb');
          }
        }
      }

      finishBombRound(world, 'T', 'bomb_exploded', config);
      return;
    }
  }

  // Round timer only runs while bomb is not planted
  if (bomb.status !== 'planted') {
    world.roundTimeRemaining = Math.max(0, world.roundTimeRemaining - dt);
  }

  // Count living agents per side
  let aliveCT = 0;
  let aliveT = 0;
  for (let i = 0; i < world.agents.length; i++) {
    const a = world.agents[i]!;
    if (!a.alive) continue;
    if (a.team === 'CT') aliveCT += 1;
    else aliveT += 1;
  }

  if (bomb.status === 'planted') {
    // Once planted, killing all T does NOT end the round — CT must still defuse!
    if (aliveCT === 0) {
      finishBombRound(world, 'T', 'ct_eliminated', config);
      return;
    }
  } else {
    if (aliveT === 0) {
      finishBombRound(world, 'CT', 't_eliminated', config);
      return;
    }
    if (aliveCT === 0) {
      finishBombRound(world, 'T', 'ct_eliminated', config);
      return;
    }
    if (world.roundTimeRemaining <= 0) {
      finishBombRound(world, 'CT', 'time_expired', config);
    }
  }
}
