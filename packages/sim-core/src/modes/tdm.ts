import type { SimConfig, Team } from '../types/common.js';
import type { MapBackend, SpawnPoint } from '../types/map.js';
import type { AgentState, WorldState } from '../types/world.js';
import type { SeededRng } from '../math/rng.js';
import { cloneVec3, dist3D } from '../math/vec.js';
import { computeWeaponSpread } from '../mechanics/combat.js';
import { WEAPON_SPECS, createInitialGuns, resolveEquipSlot } from '../mechanics/weapons.js';

export const RESPAWN_DELAY_SECONDS = 3.0;
export const SPAWN_PROTECTION_SECONDS = 1.5;

/**
 * Deterministically selects the TDM spawn point maximizing minimum distance to all alive enemies,
 * with a mild anti-stacking adjustment for occupied teammate spawns and a tiny deterministic
 * RNG tie-break.
 */
export function chooseSafeTdmSpawn(
  team: Team,
  agents: readonly AgentState[],
  map: MapBackend,
  rng: SeededRng,
): SpawnPoint {
  const candidates =
    map.def.tdmSpawns.length > 0
      ? map.def.tdmSpawns
      : team === 'CT'
        ? map.def.ctSpawns
        : map.def.tSpawns;

  if (candidates.length === 0) {
    const fallbackPos = { x: 0, y: map.def.floorY, z: 0 };
    return {
      pos: fallbackPos,
      yaw: 0,
      zoneId: map.zoneAt(fallbackPos),
    };
  }

  let bestSpawn = candidates[0]!;
  let bestScore = -Infinity;

  for (let i = 0; i < candidates.length; i++) {
    const sp = candidates[i]!;
    let minEnemyDist = Infinity;
    let minAllyDist = Infinity;

    for (let j = 0; j < agents.length; j++) {
      const a = agents[j]!;
      if (!a.alive) continue;
      const d = dist3D(sp.pos, a.pos);
      if (a.team !== team) {
        if (d < minEnemyDist) minEnemyDist = d;
      } else {
        if (d < minAllyDist) minAllyDist = d;
      }
    }

    let score = Number.isFinite(minEnemyDist)
      ? minEnemyDist
      : Number.isFinite(minAllyDist)
        ? minAllyDist
        : 10;

    if (minAllyDist < 1.2) {
      score -= 1.0;
    }

    score += rng.range(0, 0.25);

    if (score > bestScore) {
      bestScore = score;
      bestSpawn = sp;
    }
  }

  return bestSpawn;
}

function respawnTdmAgent(
  agent: AgentState,
  agents: readonly AgentState[],
  map: MapBackend,
  rng: SeededRng,
): void {
  const sp = chooseSafeTdmSpawn(agent.team, agents, map, rng);
  agent.alive = true;
  agent.pos = cloneVec3(sp.pos);
  agent.vel = { x: 0, y: 0, z: 0 };
  agent.yaw = sp.yaw;
  agent.pitch = 0;
  agent.crouched = false;
  agent.walking = false;
  agent.grounded = true;
  agent.hp = 100;
  agent.armor = 100;
  agent.activeSlot = 1;
  agent.activeWeapon = resolveEquipSlot(agent, 1);
  agent.scopeLevel = 0;
  agent.guns = createInitialGuns();
  agent.smokes = 1;
  agent.flashes = 1;
  agent.molotovs = 1;
  agent.hes = 1;
  agent.utilityCooldown = 0;
  agent.flashBlindness = 0;
  agent.inSmoke = false;
  agent.hasBomb = false;
  agent.respawnTimer = 0;
  agent.spawnProtection = SPAWN_PROTECTION_SECONDS;
  agent.recoilAccum = 0;
  agent.counterStrafeReady = true;
  agent.spreadCurrent = computeWeaponSpread(agent, WEAPON_SPECS[agent.primaryWeapon]);
  agent.zoneId = map.zoneAt(agent.pos);
  agent.footstepTimer = 0;
  agent.lastHurtTick = -1000;
}

/**
 * Advances Team Deathmatch rules for one tick:
 * - Processes dead agent respawn timers and spawns them safely with full loadout & spawn protection.
 * - Decrements match timer.
 * - Evaluates score-limit and time-limit victory conditions.
 */
export function updateTdmMode(
  world: WorldState,
  map: MapBackend,
  rng: SeededRng,
  dt: number,
  config: SimConfig,
): void {
  if (world.phase !== 'live' || dt <= 0) return;

  for (let i = 0; i < world.agents.length; i++) {
    const agent = world.agents[i]!;
    if (!agent.alive) {
      agent.respawnTimer -= dt;
      if (agent.respawnTimer <= 0) {
        respawnTdmAgent(agent, world.agents, map, rng);
      }
    }
  }

  world.roundTimeRemaining = Math.max(0, world.roundTimeRemaining - dt);

  // Keep TDM ground clean: expire dropped utilities after 20s and cap total ground drops at 8
  const dropExpireTicks = Math.round(20 * config.tickRate);
  if (world.droppedUtilities.length > 0) {
    for (let i = world.droppedUtilities.length - 1; i >= 0; i--) {
      if (world.tick - world.droppedUtilities[i]!.droppedAtTick > dropExpireTicks) {
        world.droppedUtilities.splice(i, 1);
      }
    }
    if (world.droppedUtilities.length > 8) {
      world.droppedUtilities.splice(0, world.droppedUtilities.length - 8);
    }
  }

  if (world.score.CT >= config.tdmScoreLimit || world.score.T >= config.tdmScoreLimit) {
    const winner: Team | 'draw' =
      world.score.CT > world.score.T
        ? 'CT'
        : world.score.T > world.score.CT
          ? 'T'
          : 'draw';
    world.phase = 'match_end';
    world.phaseTimer = 0;
    world.roundWinner = winner;
    world.matchWinner = winner;
    world.roundEndReason = 'score_limit';
    return;
  }

  if (world.roundTimeRemaining <= 0) {
    const winner: Team | 'draw' =
      world.score.CT > world.score.T
        ? 'CT'
        : world.score.T > world.score.CT
          ? 'T'
          : 'draw';
    world.phase = 'match_end';
    world.phaseTimer = 0;
    world.roundWinner = winner;
    world.matchWinner = winner;
    world.roundEndReason = 'time_limit';
  }
}
