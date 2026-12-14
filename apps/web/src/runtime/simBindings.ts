import {
  DEFAULT_SIM_CONFIG,
  ReplayPlayer,
  SimulationEngine,
  cloneEmptyAction,
  sanitizeAction,
  type AIStylePresetId,
  type AgentAction,
  type DecisionTrace,
  type GodStructuredObservation,
  type ISimulationEngine,
  type MapDefinition,
  type MultimodalNonIntrusiveObservation,
  type ReplayLog,
  type SimConfig,
  type SpatialAudioStimulus,
  type Team,
  type TeamControllerSnapshot,
  type TeamEvent,
  type TeamProfile,
  type TeamStructuredObservation,
} from '@sandbox/sim-core';
import {
  BotMatchOrchestrator,
  V0BotController,
  createTeamProfile,
  hashSeed,
} from '@sandbox/ai-bots';
import {
  HUMAN_COMMANDER_ORDER_LABELS,
  type ActiveCommanderOverride,
  type HumanCommanderOrder,
  type IglOrderForHuman,
} from '@sandbox/lan-server/protocol';
import {
  buildLocalHumanCommanderOverride,
  buildLocalIglOrderForHuman,
  summarizeCommanderOrderLocal,
} from './commanderLocal.js';

export interface SetMapIdResult {
  mapId: string;
  mapDef: MapDefinition;
  fallbackUsed: boolean;
  note?: string;
}

export interface SandboxRuntime {
  readonly isFallbackPreview: boolean;
  reset(
    config: SimConfig,
    ctPreset: AIStylePresetId,
    tPreset: AIStylePresetId,
    humanControlledAgentId: number | null,
  ): void;
  getMapId(): string;
  setMapId(mapId: string): SetMapIdResult;
  setHumanControlledAgent(agentId: number | null): void;
  issueHumanCommanderOrder(
    team: Team,
    order: HumanCommanderOrder,
    callerAgentId: number | null,
    commanderName?: string,
  ): { summary: string; activeOverride: ActiveCommanderOverride | null };
  getActiveCommanderOverride(team: Team): ActiveCommanderOverride | null;
  getIglOrderForHuman(agentId: number): IglOrderForHuman | null;
  stepOneTick(humanAction?: AgentAction): void;
  getConfig(): SimConfig;
  getMapDefinition(): MapDefinition;
  getGodObservation(): GodStructuredObservation;
  getTeamStructuredObservation(agentId: number): TeamStructuredObservation;
  getTeamSnapshots(): { CT: TeamControllerSnapshot; T: TeamControllerSnapshot } | null;
  getLastAudioStimuli(): SpatialAudioStimulus[];
  createMultimodalObservationShell(
    agentId: number,
    width: number,
    height: number,
    rgbFrame: Uint8ClampedArray | null,
    audioStereoPcm: Float32Array | null,
    sampleRate: number,
  ): MultimodalNonIntrusiveObservation;
  exportReplay(): ReplayLog;
  loadReplay(replay: ReplayLog): void;
  isReplayMode(): boolean;
  getReplayProgress(): { currentTick: number; totalTicks: number };
  restartReplay(): void;
  exitReplay(): void;
}

export function createSandboxRuntime(): SandboxRuntime {
  return new RealSandboxRuntime();
}

/**
 * Production browser runtime backed by real deterministic `@sandbox/sim-core`
 * (`SimulationEngine` + `ReplayPlayer`) and `@sandbox/ai-bots` (`BotMatchOrchestrator`).
 * Supports all 3 observation access modes (`god_structured`, `team_structured`,
 * `multimodal_nonintrusive`), human takeover, replay export/import, and time scaling.
 */
class RealSandboxRuntime implements SandboxRuntime {
  public readonly isFallbackPreview = false;

  private engine: SimulationEngine;
  private orchestrator: BotMatchOrchestrator;
  private ctPreset: AIStylePresetId = 'strategic';
  private tPreset: AIStylePresetId = 'strategic';
  private ctProfile: TeamProfile;
  private tProfile: TeamProfile;
  private humanAgentId: number | null = null;

  private liveTraces: Record<number, DecisionTrace> = {};
  private liveTeamSnapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot } | null = null;
  private liveMatchEnded = false;
  private activeCommanders: Record<Team, ActiveCommanderOverride | null> = { CT: null, T: null };
  private fallbackBots = new Map<number, { team: Team; controller: V0BotController }>();
  private lastTrackedRound = -1;

  private replayPlayer: ReplayPlayer | null = null;
  private loadedReplay: ReplayLog | null = null;
  private replayTraces: Record<number, DecisionTrace> = {};

  private lastAudioStimuli: SpatialAudioStimulus[] = [];

  constructor() {
    this.engine = new SimulationEngine(DEFAULT_SIM_CONFIG);
    this.ctProfile = createTeamProfile('strategic', 'CT');
    this.tProfile = createTeamProfile('strategic', 'T');
    this.orchestrator = new BotMatchOrchestrator({
      mapMeta: this.engine.mapMeta,
      ctProfile: this.ctProfile,
      tProfile: this.tProfile,
      seed: this.engine.config.seed,
      humanAgentIds: [],
    });

    this.reset(DEFAULT_SIM_CONFIG, 'strategic', 'strategic', null);
  }

  public reset(
    config: SimConfig,
    ctPreset: AIStylePresetId,
    tPreset: AIStylePresetId,
    humanControlledAgentId: number | null,
  ): void {
    // Exit any active replay playback cleanly
    this.replayPlayer = null;
    this.loadedReplay = null;
    this.replayTraces = {};

    this.humanAgentId = humanControlledAgentId;
    this.ctPreset = ctPreset;
    this.tPreset = tPreset;
    this.liveMatchEnded = false;
    this.liveTraces = {};
    this.lastAudioStimuli = [];
    this.activeCommanders = { CT: null, T: null };
    this.fallbackBots.clear();

    // Reset deterministic simulation engine (with safe fallback to sandstone_dual if mapId isn't registered yet)
    const targetConfig: SimConfig = {
      ...config,
      mapId: config.mapId || DEFAULT_SIM_CONFIG.mapId,
    };
    try {
      this.engine.reset(targetConfig.seed, targetConfig);
    } catch (err) {
      console.warn(
        `[SandboxRuntime] Map "${targetConfig.mapId}" unavailable in @sandbox/sim-core; falling back to "sandstone_dual".`,
        err,
      );
      this.engine.reset(targetConfig.seed, {
        ...targetConfig,
        mapId: DEFAULT_SIM_CONFIG.mapId,
      });
    }
    this.lastTrackedRound = this.engine.getWorldState().round;
    this.ctProfile = createTeamProfile(ctPreset, 'CT');
    this.tProfile = createTeamProfile(tPreset, 'T');

    const humanIds = humanControlledAgentId !== null ? [humanControlledAgentId] : [];
    this.orchestrator.reset(
      this.engine.config.seed,
      this.engine.mapMeta,
      this.ctProfile,
      this.tProfile,
      humanIds,
    );

    // Capture initial tick-0 team snapshots & validate initial observations without mutating tick 0
    this.liveTeamSnapshots = {
      CT: this.orchestrator.getTeamController('CT').getSnapshot(),
      T: this.orchestrator.getTeamController('T').getSnapshot(),
    };

    const initialIds = this.engine.getAgentIds();
    if (initialIds.length > 0) {
      this.engine.getTeamStructuredObservation(initialIds[0]!);
    }
    this.engine.getGodObservation(this.liveTraces);
  }

  public getMapId(): string {
    return this.getActiveEngine().config.mapId;
  }

  public setMapId(mapId: string): SetMapIdResult {
    const requested = mapId.trim() || DEFAULT_SIM_CONFIG.mapId;
    const nextCfg: SimConfig = {
      ...this.engine.config,
      mapId: requested,
    };
    this.reset(nextCfg, this.ctPreset, this.tPreset, this.humanAgentId);
    const actualMapId = this.engine.config.mapId;
    const fallbackUsed = actualMapId !== requested;
    return {
      mapId: actualMapId,
      mapDef: this.engine.map.def,
      fallbackUsed,
      note: fallbackUsed
        ? `Map "${requested}" is not registered yet in @sandbox/sim-core — fell back to "${actualMapId}".`
        : undefined,
    };
  }

  public setHumanControlledAgent(agentId: number | null): void {
    this.humanAgentId = agentId;
    this.orchestrator.setHumanAgentIds(agentId !== null ? [agentId] : []);
  }

  public issueHumanCommanderOrder(
    team: Team,
    order: HumanCommanderOrder,
    callerAgentId: number | null,
    commanderName = 'You',
  ): { summary: string; activeOverride: ActiveCommanderOverride | null } {
    const world = this.engine.getWorldState();
    const summary = summarizeCommanderOrderLocal(order, commanderName, true, team);

    if (order.kind === 'auto_igl') {
      this.activeCommanders[team] = null;
      return { summary, activeOverride: null };
    }

    const override: ActiveCommanderOverride = {
      team,
      order: { ...order },
      commanderClientId: 'local_human',
      commanderName,
      commanderAgentId: callerAgentId,
      issuedAtTick: world.tick,
      issuedAtSimTime: world.simTime,
      round: world.round,
      label: HUMAN_COMMANDER_ORDER_LABELS[order.kind],
    };
    this.activeCommanders[team] = override;

    // Immediately reflect override in liveTeamSnapshots so Inspector/HUD updates even while paused
    if (this.liveTeamSnapshots) {
      const teamIds = this.engine.getAgentIds(team);
      const teamObs = teamIds.map((id) => this.engine.getTeamStructuredObservation(id));
      if (teamObs.length > 0) {
        const res = buildLocalHumanCommanderOverride(
          team,
          override,
          teamObs,
          this.liveTeamSnapshots[team],
          this.engine.mapMeta,
          world.tick,
        );
        this.liveTeamSnapshots = {
          ...this.liveTeamSnapshots,
          [team]: res.snapshot,
        };
      }
    }

    return { summary, activeOverride: override };
  }

  public getActiveCommanderOverride(team: Team): ActiveCommanderOverride | null {
    return this.activeCommanders[team];
  }

  public getIglOrderForHuman(agentId: number): IglOrderForHuman | null {
    if (this.replayPlayer !== null || !this.liveTeamSnapshots) return null;
    const world = this.engine.getWorldState();
    const agent = world.agents.find((a) => a.id === agentId);
    if (!agent) return null;
    const team = agent.team;
    return buildLocalIglOrderForHuman(
      agentId,
      team,
      this.liveTeamSnapshots[team],
      this.activeCommanders[team],
      world.tick,
    );
  }

  public stepOneTick(humanAction?: AgentAction): void {
    // 1. Replay playback mode
    if (this.replayPlayer !== null) {
      if (this.replayPlayer.isFinished()) {
        this.lastAudioStimuli = [];
        return;
      }

      const stepResult = this.replayPlayer.stepNext();
      if (stepResult === null) {
        this.lastAudioStimuli = [];
        return;
      }

      this.lastAudioStimuli = stepResult.audioStimuli;
      const frameTraces = this.replayPlayer.getCurrentTraces();
      if (Object.keys(frameTraces).length > 0) {
        this.replayTraces = frameTraces;
      }
      return;
    }

    // 2. Live simulation mode
    if (this.liveMatchEnded) {
      this.lastAudioStimuli = [];
      return;
    }

    const agentIds = this.engine.getAgentIds();
    if (agentIds.length === 0) {
      this.lastAudioStimuli = [];
      return;
    }

    const observationsByAgentId = new Map<number, TeamStructuredObservation>();
    for (let i = 0; i < agentIds.length; i++) {
      const id = agentIds[i]!;
      const obs = this.engine.getTeamStructuredObservation(id);
      if (i === 0 && obs.phase === 'match_end') {
        this.liveMatchEnded = true;
        this.lastAudioStimuli = [];
        return;
      }
      observationsByAgentId.set(id, obs);
    }

    // Reset active commander overrides automatically on new round transition
    const currentRound = this.engine.getWorldState().round;
    if (currentRound !== this.lastTrackedRound) {
      this.lastTrackedRound = currentRound;
      this.activeCommanders = { CT: null, T: null };
    }

    const botStep = this.orchestrator.stepBots(observationsByAgentId);
    const actions: Record<number, AgentAction> = { ...botStep.actions };
    const traces: Record<number, DecisionTrace> = { ...botStep.traces };
    const teamSnapshots = {
      CT: botStep.teamSnapshots.CT,
      T: botStep.teamSnapshots.T,
    };

    const humanSet = new Set<number>(this.humanAgentId !== null ? [this.humanAgentId] : []);
    const ctObs: TeamStructuredObservation[] = [];
    const tObs: TeamStructuredObservation[] = [];
    for (const obs of observationsByAgentId.values()) {
      if (obs.self.team === 'CT') ctObs.push(obs);
      else tObs.push(obs);
    }

    const currentTick = this.engine.getWorldState().tick;
    if (this.activeCommanders.CT && ctObs.length > 0) {
      this.runOverriddenTeamBots(
        'CT',
        this.activeCommanders.CT,
        ctObs,
        humanSet,
        teamSnapshots,
        actions,
        traces,
        currentTick,
      );
    }
    if (this.activeCommanders.T && tObs.length > 0) {
      this.runOverriddenTeamBots(
        'T',
        this.activeCommanders.T,
        tObs,
        humanSet,
        teamSnapshots,
        actions,
        traces,
        currentTick,
      );
    }

    if (this.humanAgentId !== null && observationsByAgentId.has(this.humanAgentId)) {
      const humanObs = observationsByAgentId.get(this.humanAgentId)!;
      actions[this.humanAgentId] = humanAction ? sanitizeAction(humanAction) : cloneEmptyAction();

      const teamSnap = humanObs.self.team === 'CT' ? teamSnapshots.CT : teamSnapshots.T;
      const assignedRole =
        teamSnap.assignments.find((a) => a.agentId === this.humanAgentId)?.role ?? 'entry';

      traces[this.humanAgentId] = {
        tick: humanObs.tick + 1,
        agentId: this.humanAgentId,
        team: humanObs.self.team,
        role: assignedRole,
        planName: 'Human Direct Control',
        activeBehavior: 'human_input',
        targetZone: humanObs.self.zoneId,
        targetPos: { ...humanObs.self.pos },
        visibleEnemyCount: humanObs.visibleEnemies.length,
        heardSoundCount: humanObs.heardSounds.length,
        beliefCount: 0,
        reason: 'Canonical AgentAction driven by human FPS input.',
      };
    }

    const stepResult = this.engine.step(actions, traces);
    this.liveTraces = traces;
    this.liveTeamSnapshots = teamSnapshots;
    this.lastAudioStimuli = stepResult.audioStimuli;
  }

  private runOverriddenTeamBots(
    team: Team,
    override: ActiveCommanderOverride,
    teamObs: TeamStructuredObservation[],
    humanSet: ReadonlySet<number>,
    teamSnapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot },
    actions: Record<number, AgentAction>,
    traces: Record<number, DecisionTrace>,
    tick: number,
  ): void {
    const baseSnap = teamSnapshots[team];
    const overrideRes = buildLocalHumanCommanderOverride(
      team,
      override,
      teamObs,
      baseSnap,
      this.engine.mapMeta,
      tick,
    );
    const assignmentById = new Map(overrideRes.assignments.map((a) => [a.agentId, a]));
    const emittedEvents: TeamEvent[] = [];

    for (const obs of teamObs) {
      const id = obs.self.id;
      if (humanSet.has(id)) continue;

      const bot = this.orchestrator.getBotController(id) ?? this.getOrCreateFallbackBot(id, team);
      const assignment = assignmentById.get(id);
      const res = bot.decide(obs, this.engine.mapMeta, assignment, overrideRes.plan);
      actions[id] = res.action;
      if (res.trace) {
        traces[id] = res.trace;
      }
      const pending = bot.drainPendingTeamEvents();
      if (pending.length > 0) {
        emittedEvents.push(...pending);
      }
    }

    if (emittedEvents.length > 0 && teamObs[0]) {
      this.orchestrator
        .getTeamController(team)
        .updateMemory(emittedEvents, teamObs[0].tick, teamObs[0].simTime);
    }

    teamSnapshots[team] = overrideRes.snapshot;
  }

  private getOrCreateFallbackBot(agentId: number, team: Team): V0BotController {
    const existing = this.fallbackBots.get(agentId);
    if (existing && existing.team === team) {
      return existing.controller;
    }
    const profile = team === 'CT' ? this.ctProfile : this.tProfile;
    const botSeed = hashSeed(this.engine.config.seed, team === 'CT' ? 3001 : 4002, agentId);
    const controller = new V0BotController(agentId, profile, botSeed);
    this.fallbackBots.set(agentId, { team, controller });
    return controller;
  }

  public getConfig(): SimConfig {
    return this.getActiveEngine().config;
  }

  public getMapDefinition(): MapDefinition {
    return this.getActiveEngine().map.def;
  }

  public getGodObservation(): GodStructuredObservation {
    if (this.replayPlayer !== null) {
      return this.replayPlayer.getEngine().getGodObservation(this.replayTraces);
    }
    return this.engine.getGodObservation(this.liveTraces);
  }

  public getTeamStructuredObservation(agentId: number): TeamStructuredObservation {
    const active = this.getActiveEngine();
    const ids = active.getAgentIds();
    const resolvedId = ids.includes(agentId) ? agentId : ids[0]!;
    return active.getTeamStructuredObservation(resolvedId);
  }

  public getTeamSnapshots(): { CT: TeamControllerSnapshot; T: TeamControllerSnapshot } | null {
    if (this.replayPlayer !== null) {
      return null;
    }
    return this.liveTeamSnapshots;
  }

  public getLastAudioStimuli(): SpatialAudioStimulus[] {
    return this.lastAudioStimuli;
  }

  public createMultimodalObservationShell(
    agentId: number,
    width: number,
    height: number,
    rgbFrame: Uint8ClampedArray | null,
    audioStereoPcm: Float32Array | null,
    sampleRate: number,
  ): MultimodalNonIntrusiveObservation {
    return this.getActiveEngine().createMultimodalObservationShell(
      agentId,
      width,
      height,
      rgbFrame,
      audioStereoPcm,
      sampleRate,
    );
  }

  public exportReplay(): ReplayLog {
    if (this.replayPlayer !== null && this.loadedReplay !== null) {
      return this.loadedReplay;
    }
    return this.engine.exportReplay({
      CT: this.ctProfile,
      T: this.tProfile,
    });
  }

  public loadReplay(replay: ReplayLog): void {
    this.loadedReplay = replay;
    this.replayPlayer = new ReplayPlayer(replay, (cfg) => new SimulationEngine(cfg));
    this.replayTraces = this.replayPlayer.getCurrentTraces();
    this.lastAudioStimuli = [];
  }

  public isReplayMode(): boolean {
    return this.replayPlayer !== null;
  }

  public getReplayProgress(): { currentTick: number; totalTicks: number } {
    if (this.replayPlayer === null) {
      return { currentTick: 0, totalTicks: 0 };
    }
    return this.replayPlayer.getProgress();
  }

  public restartReplay(): void {
    if (this.replayPlayer === null) return;
    this.replayPlayer.restart();
    this.replayTraces = this.replayPlayer.getCurrentTraces();
    this.lastAudioStimuli = [];
  }

  public exitReplay(): void {
    this.replayPlayer = null;
    this.loadedReplay = null;
    this.replayTraces = {};
    this.lastAudioStimuli = this.engine.getAudioStimuliForTick();
  }

  private getActiveEngine(): ISimulationEngine {
    return this.replayPlayer !== null ? this.replayPlayer.getEngine() : this.engine;
  }
}
