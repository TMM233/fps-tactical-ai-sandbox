import {
  DEFAULT_SIM_CONFIG,
  SimulationEngine,
  cloneEmptyAction,
  type AIStylePresetId,
  type AgentAction,
  type BombStatus,
  type GameMode,
  type MatchPhase,
  type ReplayLog,
  type SimConfig,
  type Team,
  type TeamProfile,
  type TeamStructuredObservation,
} from '@sandbox/sim-core';
import { BotMatchOrchestrator, createTeamProfile } from '@sandbox/ai-bots';

export interface HeadlessMatchOptions {
  seed?: number;
  mode?: GameMode;
  mapId?: string;
  teamSize?: number;
  maxTicks?: number;
  maxRounds?: number;
  roundTimeSeconds?: number;
  tdmScoreLimit?: number;
  tdmTimeLimitSeconds?: number;
  ctPreset?: AIStylePresetId;
  tPreset?: AIStylePresetId;
  ctProfile?: TeamProfile;
  tProfile?: TeamProfile;
  recordReplay?: boolean;
  replayHashInterval?: number;
  includeReplay?: boolean;
  /**
   * When true (default), runs full `BotMatchOrchestrator` + `TeamStructuredObservation` loop.
   * When false, skips AI & observation generation and steps `SimulationEngine` with simple
   * deterministic patrol actions to measure raw physics/engine throughput.
   */
  useBots?: boolean;
  config?: Partial<SimConfig>;
}

export interface HeadlessMatchSummary {
  seed: number;
  mode: GameMode;
  mapId: string;
  teamSize: number;
  tickRate: number;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  useBots: boolean;
  ticksSimulated: number;
  simSeconds: number;
  elapsedMs: number;
  ticksPerSecond: number;
  realtimeMultiplier: number;
  roundsCompleted: number;
  finalRound: number;
  finalPhase: MatchPhase;
  matchWinner: Team | 'draw' | null;
  score: { CT: number; T: number };
  totalKills: number;
  ctKills: number;
  tKills: number;
  bombPlants: number;
  bombDefuses: number;
  bombExplosions: number;
  smokesThrown: number;
  flashesThrown: number;
  finalStateHash: string;
  replay?: ReplayLog;
}

/**
 * Runs a complete deterministic headless tactical FPS match using `SimulationEngine`
 * and (by default) `BotMatchOrchestrator`, returning throughput and combat/objective telemetry.
 */
export function runHeadlessMatch(options: HeadlessMatchOptions = {}): HeadlessMatchSummary {
  const includeReplay = Boolean(options.includeReplay);
  const recordReplay = options.recordReplay ?? includeReplay;
  const useBots = options.useBots ?? true;
  const maxTicks = Math.max(1, Math.floor(options.maxTicks ?? 3200));

  const mergedConfig: Partial<SimConfig> = {
    ...DEFAULT_SIM_CONFIG,
    ...(options.config ?? {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(options.mapId !== undefined ? { mapId: options.mapId } : {}),
    ...(options.teamSize !== undefined ? { teamSize: options.teamSize } : {}),
    ...(options.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
    ...(options.roundTimeSeconds !== undefined
      ? { roundTimeSeconds: options.roundTimeSeconds }
      : {}),
    ...(options.tdmScoreLimit !== undefined ? { tdmScoreLimit: options.tdmScoreLimit } : {}),
    ...(options.tdmTimeLimitSeconds !== undefined
      ? { tdmTimeLimitSeconds: options.tdmTimeLimitSeconds }
      : {}),
    ...(options.replayHashInterval !== undefined
      ? { replayHashInterval: options.replayHashInterval }
      : {}),
    recordReplay,
  };

  const engine = new SimulationEngine(mergedConfig);
  const resolvedConfig = engine.config;

  const ctPreset: AIStylePresetId = options.ctProfile?.presetId ?? options.ctPreset ?? 'structured';
  const tPreset: AIStylePresetId = options.tProfile?.presetId ?? options.tPreset ?? 'adaptive';
  const ctProfile = options.ctProfile ?? createTeamProfile(ctPreset, 'CT');
  const tProfile = options.tProfile ?? createTeamProfile(tPreset, 'T');

  const orchestrator = useBots
    ? new BotMatchOrchestrator({
        mapMeta: engine.mapMeta,
        ctProfile,
        tProfile,
        seed: resolvedConfig.seed,
      })
    : null;

  const agentIds = engine.getAgentIds();
  const initialWorld = engine.getWorldState();

  let prevRound = initialWorld.round;
  let prevBombStatus: BombStatus = initialWorld.bomb.status;
  const prevAlive = new Map<number, boolean>();
  const prevSmokes = new Map<number, number>();
  const prevFlashes = new Map<number, number>();

  for (let i = 0; i < initialWorld.agents.length; i++) {
    const a = initialWorld.agents[i]!;
    prevAlive.set(a.id, a.alive);
    prevSmokes.set(a.id, a.smokes);
    prevFlashes.set(a.id, a.flashes);
  }

  let bombPlants = 0;
  let bombDefuses = 0;
  let bombExplosions = 0;
  let smokesThrown = 0;
  let flashesThrown = 0;
  let ticksSimulated = 0;

  // Pre-allocate simple deterministic action buffers for engine-only benchmarking
  const simpleActions: Record<number, AgentAction> = {};
  if (!useBots) {
    for (let i = 0; i < agentIds.length; i++) {
      simpleActions[agentIds[i]!] = cloneEmptyAction();
    }
  }

  const obsMap = new Map<number, TeamStructuredObservation>();
  const startNs = process.hrtime.bigint();

  if (useBots && orchestrator !== null) {
    for (let tick = 0; tick < maxTicks; tick++) {
      obsMap.clear();
      let firstObs: TeamStructuredObservation | undefined;

      for (let i = 0; i < agentIds.length; i++) {
        const id = agentIds[i]!;
        const obs = engine.getTeamStructuredObservation(id);
        obsMap.set(id, obs);
        if (i === 0) firstObs = obs;
      }

      if (firstObs) {
        if (firstObs.round !== prevRound) {
          prevRound = firstObs.round;
          prevBombStatus = firstObs.objective.bombStatus;
          for (let i = 0; i < agentIds.length; i++) {
            const id = agentIds[i]!;
            const obs = obsMap.get(id)!;
            prevAlive.set(id, obs.self.alive);
            prevSmokes.set(id, obs.self.smokes);
            prevFlashes.set(id, obs.self.flashes);
          }
        } else {
          const curBomb = firstObs.objective.bombStatus;
          if (curBomb !== prevBombStatus) {
            if (curBomb === 'planted') bombPlants += 1;
            else if (curBomb === 'defused') bombDefuses += 1;
            else if (curBomb === 'exploded') bombExplosions += 1;
            prevBombStatus = curBomb;
          }

          for (let i = 0; i < agentIds.length; i++) {
            const id = agentIds[i]!;
            const obs = obsMap.get(id)!;
            const wasAlive = prevAlive.get(id) ?? false;
            if (wasAlive) {
              const ps = prevSmokes.get(id) ?? obs.self.smokes;
              const pf = prevFlashes.get(id) ?? obs.self.flashes;
              if (obs.self.smokes < ps) smokesThrown += ps - obs.self.smokes;
              if (obs.self.flashes < pf) flashesThrown += pf - obs.self.flashes;
            }
            prevAlive.set(id, obs.self.alive);
            prevSmokes.set(id, obs.self.smokes);
            prevFlashes.set(id, obs.self.flashes);
          }
        }

        if (firstObs.phase === 'match_end') {
          break;
        }
      }

      const botOutput = orchestrator.stepBots(obsMap);
      engine.step(botOutput.actions, botOutput.traces);
      ticksSimulated += 1;
    }
  } else {
    for (let tick = 0; tick < maxTicks; tick++) {
      const cycle = tick & 127;
      const moveForward = cycle < 64 ? 0.65 : -0.65;
      const moveRight = cycle < 32 || cycle >= 96 ? 0.25 : -0.25;
      const yawStep = cycle === 63 || cycle === 127 ? 0.22 : 0.015;

      for (let i = 0; i < agentIds.length; i++) {
        const act = simpleActions[agentIds[i]!]!;
        act.moveForward = moveForward;
        act.moveRight = (i & 1) === 0 ? moveRight : -moveRight;
        act.turnYaw = (i & 1) === 0 ? yawStep : -yawStep;
      }

      engine.step(simpleActions);
      ticksSimulated += 1;

      if ((ticksSimulated & 63) === 0 && engine.getWorldState().phase === 'match_end') {
        break;
      }
    }
  }

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;

  // Capture final state transitions & aggregate stats in a single post-loop read
  const finalWorld = engine.getWorldState();
  if (useBots && finalWorld.round === prevRound) {
    if (finalWorld.bomb.status !== prevBombStatus) {
      if (finalWorld.bomb.status === 'planted') bombPlants += 1;
      else if (finalWorld.bomb.status === 'defused') bombDefuses += 1;
      else if (finalWorld.bomb.status === 'exploded') bombExplosions += 1;
    }
    for (let i = 0; i < finalWorld.agents.length; i++) {
      const a = finalWorld.agents[i]!;
      const wasAlive = prevAlive.get(a.id) ?? false;
      if (wasAlive) {
        const ps = prevSmokes.get(a.id) ?? a.smokes;
        const pf = prevFlashes.get(a.id) ?? a.flashes;
        if (a.smokes < ps) smokesThrown += ps - a.smokes;
        if (a.flashes < pf) flashesThrown += pf - a.flashes;
      }
    }
  }

  let ctKills = 0;
  let tKills = 0;
  for (let i = 0; i < finalWorld.agents.length; i++) {
    const a = finalWorld.agents[i]!;
    if (a.team === 'CT') ctKills += a.kills;
    else tKills += a.kills;
  }

  const ticksPerSecond = elapsedMs > 0 ? (ticksSimulated / elapsedMs) * 1000 : 0;
  const realtimeMultiplier = ticksPerSecond / resolvedConfig.tickRate;
  const roundsCompleted =
    finalWorld.phase === 'match_end' || finalWorld.phase === 'round_end'
      ? finalWorld.round
      : Math.max(0, finalWorld.round - 1);

  const summary: HeadlessMatchSummary = {
    seed: resolvedConfig.seed,
    mode: resolvedConfig.mode,
    mapId: resolvedConfig.mapId,
    teamSize: resolvedConfig.teamSize,
    tickRate: resolvedConfig.tickRate,
    ctPreset,
    tPreset,
    useBots,
    ticksSimulated,
    simSeconds: ticksSimulated / resolvedConfig.tickRate,
    elapsedMs,
    ticksPerSecond,
    realtimeMultiplier,
    roundsCompleted,
    finalRound: finalWorld.round,
    finalPhase: finalWorld.phase,
    matchWinner: finalWorld.matchWinner,
    score: { CT: finalWorld.score.CT, T: finalWorld.score.T },
    totalKills: ctKills + tKills,
    ctKills,
    tKills,
    bombPlants,
    bombDefuses,
    bombExplosions,
    smokesThrown,
    flashesThrown,
    finalStateHash: engine.computeStateHash(),
  };

  if (includeReplay) {
    summary.replay = engine.exportReplay({
      CT: ctProfile,
      T: tProfile,
    });
  }

  return summary;
}
