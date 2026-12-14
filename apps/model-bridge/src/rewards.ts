import type { BombStatus, MatchPhase, Team, WorldState } from '@sandbox/sim-core';
import type { AgentRewardBreakdown, RewardWeights } from './protocol.js';

export const DEFAULT_REWARD_WEIGHTS: Readonly<RewardWeights> = Object.freeze({
  damageDealt: 0.01,
  damageTaken: 0.0,
  kill: 1.0,
  headshotBonus: 0.2,
  death: -1.0,
  bombPlant: 2.0,
  bombDefuse: 2.5,
  roundWin: 5.0,
  roundLoss: -5.0,
  stepAlive: 0.0,
});

export function resolveRewardWeights(override?: Partial<RewardWeights>): RewardWeights {
  if (!override) return { ...DEFAULT_REWARD_WEIGHTS };
  const num = (v: number | undefined, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return {
    damageDealt: num(override.damageDealt, DEFAULT_REWARD_WEIGHTS.damageDealt),
    damageTaken: num(override.damageTaken, DEFAULT_REWARD_WEIGHTS.damageTaken),
    kill: num(override.kill, DEFAULT_REWARD_WEIGHTS.kill),
    headshotBonus: num(override.headshotBonus, DEFAULT_REWARD_WEIGHTS.headshotBonus),
    death: num(override.death, DEFAULT_REWARD_WEIGHTS.death),
    bombPlant: num(override.bombPlant, DEFAULT_REWARD_WEIGHTS.bombPlant),
    bombDefuse: num(override.bombDefuse, DEFAULT_REWARD_WEIGHTS.bombDefuse),
    roundWin: num(override.roundWin, DEFAULT_REWARD_WEIGHTS.roundWin),
    roundLoss: num(override.roundLoss, DEFAULT_REWARD_WEIGHTS.roundLoss),
    stepAlive: num(override.stepAlive, DEFAULT_REWARD_WEIGHTS.stepAlive),
  };
}

interface AgentSnap {
  team: Team;
  alive: boolean;
  hp: number;
  kills: number;
  deaths: number;
}

interface WorldSnap {
  tick: number;
  round: number;
  phase: MatchPhase;
  bombStatus: BombStatus;
  bombPlanterId: number | null;
  bombCarrierId: number | null;
  bombDefuserId: number | null;
  agents: Map<number, AgentSnap>;
}

export interface StrideRewardResult {
  rewardsByAgentId: Record<string, number>;
  teamRewards: { CT: number; T: number };
  breakdownByAgentId: Record<string, AgentRewardBreakdown>;
}

function createEmptyBreakdown(): AgentRewardBreakdown {
  return {
    damageDealtHp: 0,
    damageTakenHp: 0,
    kills: 0,
    headshots: 0,
    deaths: 0,
    bombPlants: 0,
    bombDefuses: 0,
    roundWins: 0,
    roundLosses: 0,
    total: 0,
  };
}

function captureWorldSnap(world: WorldState): WorldSnap {
  const agents = new Map<number, AgentSnap>();
  for (let i = 0; i < world.agents.length; i++) {
    const a = world.agents[i]!;
    agents.set(a.id, {
      team: a.team,
      alive: a.alive,
      hp: a.hp,
      kills: a.kills,
      deaths: a.deaths,
    });
  }
  return {
    tick: world.tick,
    round: world.round,
    phase: world.phase,
    bombStatus: world.bomb.status,
    bombPlanterId: world.bomb.planterId,
    bombCarrierId: world.bomb.carrierId,
    bombDefuserId: world.bomb.defuserId,
    agents,
  };
}

/**
 * Tracks dense + sparse RL rewards per agent and per team across simulation ticks.
 *
 * Per-agent reward combines:
 * - Dense combat feedback (`damageDealt`, `damageTaken`, optional `stepAlive`)
 * - Sparse combat events (`kill`, `headshotBonus`, `death`)
 * - Objective completion (`bombPlant`, `bombDefuse`)
 * - Round / match outcome (`roundWin`, `roundLoss`)
 *
 * `teamReward` is computed as the mean per-agent reward on that team so reward magnitude
 * remains scale-invariant across 1v1..5v5 team sizes.
 */
export class RewardTracker {
  private readonly weights: RewardWeights;
  private prev: WorldSnap | null = null;
  private strideAcc = new Map<number, AgentRewardBreakdown>();
  private strideStepAlive = new Map<number, number>();
  private cumulativeAgent = new Map<number, number>();
  private cumulativeTeam: { CT: number; T: number } = { CT: 0, T: 0 };

  constructor(weights?: Partial<RewardWeights>) {
    this.weights = resolveRewardWeights(weights);
  }

  getWeights(): RewardWeights {
    return { ...this.weights };
  }

  reset(initialWorld: WorldState): void {
    this.prev = captureWorldSnap(initialWorld);
    this.strideAcc.clear();
    this.strideStepAlive.clear();
    this.cumulativeAgent.clear();
    this.cumulativeTeam = { CT: 0, T: 0 };
    for (let i = 0; i < initialWorld.agents.length; i++) {
      this.cumulativeAgent.set(initialWorld.agents[i]!.id, 0);
    }
  }

  beginStride(agentIds: readonly number[]): void {
    this.strideAcc.clear();
    this.strideStepAlive.clear();
    for (let i = 0; i < agentIds.length; i++) {
      const id = agentIds[i]!;
      this.strideAcc.set(id, createEmptyBreakdown());
      this.strideStepAlive.set(id, 0);
    }
  }

  private getAcc(agentId: number): AgentRewardBreakdown {
    let acc = this.strideAcc.get(agentId);
    if (!acc) {
      acc = createEmptyBreakdown();
      this.strideAcc.set(agentId, acc);
    }
    return acc;
  }

  /**
   * Consumes one simulation tick transition (`prev -> nextWorld`) and accumulates
   * exact combat, objective, and round outcome signals into the current stride.
   */
  recordTick(nextWorld: WorldState): void {
    const prev = this.prev;
    if (!prev) {
      this.prev = captureWorldSnap(nextWorld);
      return;
    }

    // Round reset boundary: never attribute respawn HP/alive transitions as combat events.
    if (nextWorld.round !== prev.round) {
      this.prev = captureWorldSnap(nextWorld);
      return;
    }

    const teamById = new Map<number, Team>();
    for (let i = 0; i < nextWorld.agents.length; i++) {
      const a = nextWorld.agents[i]!;
      teamById.set(a.id, a.team);
      if (this.weights.stepAlive !== 0 && a.alive && nextWorld.phase === 'live') {
        this.strideStepAlive.set(a.id, (this.strideStepAlive.get(a.id) ?? 0) + 1);
      }
    }

    // 1. Damage taken & attributed enemy damage dealt
    for (let i = 0; i < nextWorld.agents.length; i++) {
      const v = nextWorld.agents[i]!;
      const prevV = prev.agents.get(v.id);
      if (!prevV || !prevV.alive) continue;

      const hpLost = Math.max(0, prevV.hp - v.hp);
      if (hpLost > 0) {
        const victimAcc = this.getAcc(v.id);
        victimAcc.damageTakenHp += hpLost;

        const attackers = this.findEnemyDamageDealers(nextWorld, v.id, v.team, v.pos, teamById);
        if (attackers.length > 0) {
          const share = hpLost / attackers.length;
          for (let j = 0; j < attackers.length; j++) {
            const attackerId = attackers[j]!;
            this.getAcc(attackerId).damageDealtHp += share;
          }
        }
      }

      // 2. Death event
      if (!v.alive) {
        this.getAcc(v.id).deaths += 1;
      }
    }

    // 3. Kills & Headshots from current tick's kill feed
    for (let i = 0; i < nextWorld.killFeed.length; i++) {
      const item = nextWorld.killFeed[i]!;
      if (item.tick !== nextWorld.tick) continue;
      if (item.killerId === null) continue;
      const killerTeam = teamById.get(item.killerId);
      const victimTeam = teamById.get(item.victimId);
      if (!killerTeam || !victimTeam || killerTeam === victimTeam) continue;

      const killerAcc = this.getAcc(item.killerId);
      killerAcc.kills += 1;
      if (item.headshot) {
        killerAcc.headshots += 1;
      }
    }

    // 4. Objective completions: bomb plant / bomb defuse
    if (prev.bombStatus !== 'planted' && nextWorld.bomb.status === 'planted') {
      const planterId = prev.bombPlanterId ?? prev.bombCarrierId;
      if (planterId !== null && teamById.get(planterId) === 'T') {
        this.getAcc(planterId).bombPlants += 1;
      }
    }
    if (prev.bombStatus !== 'defused' && nextWorld.bomb.status === 'defused') {
      const defuserId = prev.bombDefuserId;
      if (defuserId !== null && teamById.get(defuserId) === 'CT') {
        this.getAcc(defuserId).bombDefuses += 1;
      }
    }

    // 5. Round win/loss (or TDM match end)
    if (
      prev.phase === 'live' &&
      (nextWorld.phase === 'round_end' || nextWorld.phase === 'match_end')
    ) {
      const winner = nextWorld.mode === 'tdm' ? nextWorld.matchWinner : nextWorld.roundWinner;
      if (winner === 'CT' || winner === 'T') {
        for (let i = 0; i < nextWorld.agents.length; i++) {
          const a = nextWorld.agents[i]!;
          const acc = this.getAcc(a.id);
          if (a.team === winner) {
            acc.roundWins += 1;
          } else {
            acc.roundLosses += 1;
          }
        }
      }
    }

    this.prev = captureWorldSnap(nextWorld);
  }

  finishStride(teamByAgentId: ReadonlyMap<number, Team>): StrideRewardResult {
    const rewardsByAgentId: Record<string, number> = {};
    const breakdownByAgentId: Record<string, AgentRewardBreakdown> = {};

    let ctSum = 0;
    let ctCount = 0;
    let tSum = 0;
    let tCount = 0;

    for (const [agentId, team] of teamByAgentId.entries()) {
      const acc = this.getAcc(agentId);
      const aliveTicks = this.strideStepAlive.get(agentId) ?? 0;

      const total =
        acc.damageDealtHp * this.weights.damageDealt +
        acc.damageTakenHp * this.weights.damageTaken +
        acc.kills * this.weights.kill +
        acc.headshots * this.weights.headshotBonus +
        acc.deaths * this.weights.death +
        acc.bombPlants * this.weights.bombPlant +
        acc.bombDefuses * this.weights.bombDefuse +
        acc.roundWins * this.weights.roundWin +
        acc.roundLosses * this.weights.roundLoss +
        aliveTicks * this.weights.stepAlive;

      // Avoid -0 and tiny floating point noise
      const cleanTotal = Math.abs(total) < 1e-12 ? 0 : Math.round(total * 1e6) / 1e6;
      acc.total = cleanTotal;

      const key = String(agentId);
      rewardsByAgentId[key] = cleanTotal;
      breakdownByAgentId[key] = { ...acc };

      this.cumulativeAgent.set(agentId, (this.cumulativeAgent.get(agentId) ?? 0) + cleanTotal);

      if (team === 'CT') {
        ctSum += cleanTotal;
        ctCount += 1;
      } else {
        tSum += cleanTotal;
        tCount += 1;
      }
    }

    const ctMean = ctCount > 0 ? Math.round((ctSum / ctCount) * 1e6) / 1e6 : 0;
    const tMean = tCount > 0 ? Math.round((tSum / tCount) * 1e6) / 1e6 : 0;

    this.cumulativeTeam.CT += ctMean;
    this.cumulativeTeam.T += tMean;

    return {
      rewardsByAgentId,
      teamRewards: { CT: ctMean, T: tMean },
      breakdownByAgentId,
    };
  }

  getCumulativeStats(): {
    cumulativeRewards: Record<string, number>;
    cumulativeTeamRewards: { CT: number; T: number };
  } {
    const cumulativeRewards: Record<string, number> = {};
    for (const [id, val] of this.cumulativeAgent.entries()) {
      cumulativeRewards[String(id)] = Math.round(val * 1e6) / 1e6;
    }
    return {
      cumulativeRewards,
      cumulativeTeamRewards: {
        CT: Math.round(this.cumulativeTeam.CT * 1e6) / 1e6,
        T: Math.round(this.cumulativeTeam.T * 1e6) / 1e6,
      },
    };
  }

  private findEnemyDamageDealers(
    world: WorldState,
    victimId: number,
    victimTeam: Team,
    victimPos: { x: number; y: number; z: number },
    teamById: ReadonlyMap<number, Team>,
  ): number[] {
    const found = new Set<number>();

    // 1. Direct bullet tracers hitting victim on this tick
    for (let i = 0; i < world.recentTracers.length; i++) {
      const tr = world.recentTracers[i]!;
      if (tr.tick !== world.tick) continue;
      if (tr.hitAgentId === victimId && tr.team !== victimTeam) {
        found.add(tr.shooterId);
      }
    }
    if (found.size > 0) return Array.from(found);

    // 2. HE explosions on this tick within blast radius
    for (let i = 0; i < world.recentExplosions.length; i++) {
      const exp = world.recentExplosions[i]!;
      if (exp.tick !== world.tick || exp.team === victimTeam) continue;
      const dx = exp.pos.x - victimPos.x;
      const dy = exp.pos.y - victimPos.y;
      const dz = exp.pos.z - victimPos.z;
      const maxR = exp.radius + 1.0;
      if (dx * dx + dy * dy + dz * dz <= maxR * maxR) {
        found.add(exp.ownerId);
      }
    }
    if (found.size > 0) return Array.from(found);

    // 3. Active enemy molotov / incendiary fire zones overlapping victim
    for (let i = 0; i < world.fires.length; i++) {
      const f = world.fires[i]!;
      if (f.team === victimTeam || f.remainingSeconds <= 0) continue;
      const dx = f.pos.x - victimPos.x;
      const dz = f.pos.z - victimPos.z;
      const maxR = f.radius + 1.0;
      if (dx * dx + dz * dz <= maxR * maxR) {
        found.add(f.ownerId);
      }
    }
    if (found.size > 0) return Array.from(found);

    // 4. Fallback: killFeed attribution on this tick
    for (let i = 0; i < world.killFeed.length; i++) {
      const item = world.killFeed[i]!;
      if (item.tick !== world.tick || item.victimId !== victimId || item.killerId === null) continue;
      const killerTeam = teamById.get(item.killerId);
      if (killerTeam && killerTeam !== victimTeam) {
        found.add(item.killerId);
      }
    }
    return Array.from(found);
  }
}
