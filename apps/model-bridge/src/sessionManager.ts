import {
  DEFAULT_SIM_CONFIG,
  SimulationEngine,
  sanitizeAction,
  type AIStylePresetId,
  type AgentAction,
  type BombStatus,
  type DecisionTrace,
  type GodStructuredObservation,
  type ObservationAccessMode,
  type ReplayLog,
  type SimConfig,
  type SpatialAudioStimulus,
  type Team,
  type TeamProfile,
  type TeamStructuredObservation,
  type VisualThemeId,
  type WorldState,
} from '@sandbox/sim-core';
import { BotMatchOrchestrator, createTeamProfile } from '@sandbox/ai-bots';
import {
  encodeBinaryRgbFrame,
  type AgentActionMessage,
  type AgentRewardBreakdown,
  type BinaryRgbFramePacket,
  type BotRecorderStepObsMessage,
  type BridgeMatchSummary,
  type CentralizedStepObsMessage,
  type ClientMessage,
  type CloseMatchMessage,
  type ControlMode,
  type CreateMatchMessage,
  type DecentralizedStepObsMessage,
  type ExportReplayMessage,
  type GetSummaryMessage,
  type MultimodalConfig,
  type RegisterAgentMessage,
  type RegisterTeamMessage,
  type ResetMessage,
  type SerializedMultimodalObservation,
  type SerializedObservation,
  type ServerMessage,
  type StepActionsMessage,
  type StepInfo,
  type StepRecordMessage,
} from './protocol.js';
import { RewardTracker, type StrideRewardResult } from './rewards.js';
import {
  normalizeAvailableThemes,
  normalizeVisualTheme,
  pickThemeForRound,
  renderHeadlessFirstPersonRgb,
} from './visualThemePalettes.js';

const VALID_PRESETS = new Set<AIStylePresetId>([
  'random',
  'casual',
  'skilled',
  'mechanical',
  'strategic',
  'structured',
  'adaptive',
]);

const VALID_ACCESS_MODES = new Set<ObservationAccessMode>([
  'god_structured',
  'team_structured',
  'multimodal_nonintrusive',
]);

export interface ClientConnection {
  readonly id: string;
  readonly supportsBinary: boolean;
  sendJson(msg: ServerMessage): void;
  sendBinary?(buf: Buffer): void;
}

interface ClientBinding {
  client: ClientConnection;
  role: 'team' | 'agent' | 'recorder';
  team?: Team;
  agentIds: number[];
  accessMode: ObservationAccessMode;
  binaryFrames: boolean;
  modelName: string;
}

interface ResolvedMultimodalConfig {
  width: number;
  height: number;
  sampleRate: number;
  binaryFrames: boolean;
  syntheticHeadlessRgb: boolean;
}

interface MatchSession {
  readonly matchId: string;
  readonly creatorClientId: string;
  creatorConnected: boolean;
  readonly mode: ControlMode;
  defaultAccessMode: ObservationAccessMode;
  visualTheme: VisualThemeId;
  activeVisualTheme: VisualThemeId;
  randomizeThemePerRound: boolean;
  availableThemes: VisualThemeId[];
  themesVisited: Set<VisualThemeId>;
  recordedAgentIds: number[];
  includeStructuredObs: boolean;
  includeTeacherActions: boolean;
  decisionStride: number;
  maxTicks: number;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  ctProfile: TeamProfile;
  tProfile: TeamProfile;
  engine: SimulationEngine;
  orchestrator: BotMatchOrchestrator;
  teacherOrchestrator: BotMatchOrchestrator | null;
  rewardTracker: RewardTracker;
  autoStart: boolean;
  expectedTeams: Set<Team>;
  expectedAgentIds: Set<number>;
  multimodal: ResolvedMultimodalConfig;
  bindingsByClientId: Map<string, ClientBinding>;
  teamOwnerClientId: Map<Team, string>;
  seatOwnerClientId: Map<number, string>;
  pendingActions: Map<number, AgentAction>;
  submittedClients: Set<string>;
  externalFrames: Map<number, { width: number; height: number; channels: 3 | 4; pixels: Uint8Array }>;
  episodeActive: boolean;
  episodeDone: boolean;
  ticksSimulated: number;
  decisionSteps: number;
  startNs: bigint;
  lastRound: number;
  lastBombStatus: BombStatus;
  bombPlants: number;
  bombDefuses: number;
  bombExplosions: number;
  lastTraces: Record<number, DecisionTrace>;
  nextBinaryFrameId: number;
}

function normalizePreset(raw: AIStylePresetId | undefined, fallback: AIStylePresetId): AIStylePresetId {
  if (raw && VALID_PRESETS.has(raw)) return raw;
  return fallback;
}

function normalizeAccessMode(
  raw: ObservationAccessMode | undefined,
  fallback: ObservationAccessMode,
): ObservationAccessMode {
  if (raw && VALID_ACCESS_MODES.has(raw)) return raw;
  return fallback;
}

function normalizeMultimodal(cfg?: MultimodalConfig): ResolvedMultimodalConfig {
  const width = Math.max(4, Math.min(1024, Math.floor(cfg?.width ?? 64)));
  const height = Math.max(4, Math.min(1024, Math.floor(cfg?.height ?? 36)));
  const sampleRate = Math.max(8000, Math.min(96000, Math.floor(cfg?.sampleRate ?? 22050)));
  const implicitHeadlessRgb =
    cfg !== undefined &&
    (cfg.width !== undefined || cfg.height !== undefined || Boolean(cfg.binaryFrames));
  return {
    width,
    height,
    sampleRate,
    binaryFrames: Boolean(cfg?.binaryFrames),
    syntheticHeadlessRgb:
      cfg?.syntheticHeadlessRgb !== undefined ? Boolean(cfg.syntheticHeadlessRgb) : implicitHeadlessRgb,
  };
}

function resolveRecordedAgentIds(
  requested: readonly number[] | undefined,
  validIds: readonly number[],
): number[] {
  if (!requested || requested.length === 0) {
    return [...validIds];
  }
  const validSet = new Set<number>(validIds);
  const seen = new Set<number>();
  const out: number[] = [];
  for (let i = 0; i < requested.length; i++) {
    const id = requested[i]!;
    if (validSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length > 0 ? out : [...validIds];
}

function resolveActiveThemeForRound(
  baseTheme: VisualThemeId,
  randomizeThemePerRound: boolean,
  seed: number,
  round: number,
  availableThemes: readonly VisualThemeId[],
): VisualThemeId {
  if (!randomizeThemePerRound) return baseTheme;
  return pickThemeForRound(seed, round, availableThemes);
}

/**
 * Manages concurrent live headless matches bridging external RL/AI model clients
 * (`centralized_team`, `decentralized_agents`, and `bot_recorder`) with
 * `SimulationEngine`, `BotMatchOrchestrator`, and the 8-style headless RGB theme engine.
 */
export class ModelBridgeSessionManager {
  private sessions = new Map<string, MatchSession>();
  private clientSessions = new Map<string, Set<string>>();
  private nextMatchSeq = 1;

  getActiveMatchCount(): number {
    return this.sessions.size;
  }

  getMatchIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  /**
   * Optional hook allowing an external renderer (e.g. headless Chromium / Three.js)
   * to attach a rendered first-person RGB/RGBA frame for `multimodal_nonintrusive` clients.
   */
  attachExternalRgbFrame(matchId: string, packet: BinaryRgbFramePacket): boolean {
    const session = this.sessions.get(matchId);
    if (!session) return false;
    session.externalFrames.set(packet.agentId, {
      width: packet.width,
      height: packet.height,
      channels: packet.channels,
      pixels: new Uint8Array(packet.pixels),
    });
    return true;
  }

  handleMessage(client: ClientConnection, msg: ClientMessage): void {
    switch (msg.type) {
      case 'ping':
        client.sendJson({
          type: 'pong',
          ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
          serverTimeMs: Date.now(),
        });
        return;
      case 'create_match':
        this.handleCreateMatch(client, msg);
        return;
      case 'register_team':
        this.handleRegisterTeam(client, msg);
        return;
      case 'register_agent':
        this.handleRegisterAgent(client, msg);
        return;
      case 'reset':
        this.handleReset(client, msg);
        return;
      case 'step_actions':
        this.handleStepActions(client, msg);
        return;
      case 'step_record':
        this.handleStepRecord(client, msg);
        return;
      case 'agent_action':
        this.handleAgentAction(client, msg);
        return;
      case 'get_summary':
        this.handleGetSummary(client, msg);
        return;
      case 'export_replay':
        this.handleExportReplay(client, msg);
        return;
      case 'close_match':
        this.handleCloseMatch(client, msg);
        return;
      default: {
        const unknownType = (msg as { type?: string }).type ?? 'unknown';
        this.sendError(client, 'UNKNOWN_MESSAGE', `Unsupported message type: ${unknownType}`);
      }
    }
  }

  handleDisconnect(clientId: string): void {
    const linkedMatches = this.clientSessions.get(clientId);
    if (!linkedMatches) return;
    this.clientSessions.delete(clientId);

    for (const matchId of linkedMatches) {
      const session = this.sessions.get(matchId);
      if (!session) continue;

      if (session.creatorClientId === clientId) {
        session.creatorConnected = false;
      }

      const binding = session.bindingsByClientId.get(clientId);
      if (binding) {
        session.bindingsByClientId.delete(clientId);
        session.submittedClients.delete(clientId);
        if (binding.role === 'team' && binding.team !== undefined) {
          if (session.teamOwnerClientId.get(binding.team) === clientId) {
            session.teamOwnerClientId.delete(binding.team);
          }
        }
        if (binding.role !== 'recorder') {
          for (const id of binding.agentIds) {
            if (session.seatOwnerClientId.get(id) === clientId) {
              session.seatOwnerClientId.delete(id);
            }
            session.pendingActions.delete(id);
          }
          // Return released seats cleanly to Rule Bots
          session.orchestrator.setHumanAgentIds(this.getExternalAgentIds(session));
        }

        // Prevent remaining active clients from stalling if they already submitted this tick
        if (
          session.episodeActive &&
          !session.episodeDone &&
          session.bindingsByClientId.size > 0 &&
          session.submittedClients.size >= session.bindingsByClientId.size
        ) {
          this.advanceStride(session);
        }
      }

      if (session.bindingsByClientId.size === 0 && !session.creatorConnected) {
        this.sessions.delete(matchId);
      }
    }
  }

  private linkClientToMatch(clientId: string, matchId: string): void {
    let set = this.clientSessions.get(clientId);
    if (!set) {
      set = new Set<string>();
      this.clientSessions.set(clientId, set);
    }
    set.add(matchId);
  }

  private sendError(
    client: ClientConnection,
    code: string,
    message: string,
    requestId?: string,
    matchId?: string,
  ): void {
    client.sendJson({
      type: 'error',
      ...(requestId !== undefined ? { requestId } : {}),
      ...(matchId !== undefined ? { matchId } : {}),
      code,
      message,
    });
  }

  private handleCreateMatch(client: ClientConnection, msg: CreateMatchMessage): void {
    if (
      msg.mode !== 'centralized_team' &&
      msg.mode !== 'decentralized_agents' &&
      msg.mode !== 'bot_recorder'
    ) {
      this.sendError(
        client,
        'INVALID_MODE',
        `mode must be 'centralized_team', 'decentralized_agents', or 'bot_recorder'`,
        msg.requestId,
      );
      return;
    }

    const matchId =
      msg.matchId && msg.matchId.trim().length > 0
        ? msg.matchId.trim()
        : `match_${this.nextMatchSeq++}`;

    if (this.sessions.has(matchId)) {
      this.sendError(
        client,
        'MATCH_EXISTS',
        `Match '${matchId}' already exists`,
        msg.requestId,
        matchId,
      );
      return;
    }

    const defaultAccessMode = normalizeAccessMode(msg.accessMode, 'team_structured');
    const decisionStride = Math.max(1, Math.floor(msg.decisionStride ?? 4));
    const maxTicks = Math.max(0, Math.floor(msg.maxTicks ?? 0));
    const ctPreset = normalizePreset(msg.ctPreset, 'structured');
    const tPreset = normalizePreset(msg.tPreset, 'adaptive');
    const ctProfile = createTeamProfile(ctPreset, 'CT');
    const tProfile = createTeamProfile(tPreset, 'T');

    const visualTheme = normalizeVisualTheme(msg.visualTheme, 'sandstone');
    const randomizeThemePerRound = Boolean(msg.randomizeThemePerRound);
    const availableThemes = normalizeAvailableThemes(msg.availableThemes);

    const simConfig: Partial<SimConfig> = {
      ...DEFAULT_SIM_CONFIG,
      recordReplay: false,
      ...(msg.config ?? {}),
    };

    let engine: SimulationEngine;
    try {
      engine = new SimulationEngine(simConfig);
    } catch (err) {
      this.sendError(
        client,
        'INVALID_CONFIG',
        err instanceof Error ? err.message : String(err),
        msg.requestId,
        matchId,
      );
      return;
    }

    const resolvedConfig = engine.config;
    const orchestrator = new BotMatchOrchestrator({
      mapMeta: engine.mapMeta,
      ctProfile,
      tProfile,
      seed: resolvedConfig.seed,
      humanAgentIds: [],
    });

    const includeTeacherActions = msg.mode === 'bot_recorder' || Boolean(msg.includeTeacherActions);
    const teacherOrchestrator =
      includeTeacherActions && msg.mode !== 'bot_recorder'
        ? new BotMatchOrchestrator({
            mapMeta: engine.mapMeta,
            ctProfile,
            tProfile,
            seed: resolvedConfig.seed,
            humanAgentIds: [],
          })
        : null;

    const initialWorld = engine.getWorldState();
    const activeVisualTheme = resolveActiveThemeForRound(
      visualTheme,
      randomizeThemePerRound,
      resolvedConfig.seed,
      initialWorld.round,
      availableThemes,
    );

    const rewardTracker = new RewardTracker(msg.rewardConfig);
    rewardTracker.reset(initialWorld);

    const expectedTeams = new Set<Team>();
    const expectedAgentIds = new Set<number>();
    const validIds = engine.getAgentIds();
    const validAgentIdSet = new Set<number>(validIds);

    if (msg.mode === 'centralized_team') {
      if (msg.expectedTeams && msg.expectedTeams.length > 0) {
        for (const t of msg.expectedTeams) {
          if (t === 'CT' || t === 'T') expectedTeams.add(t);
        }
      } else if (msg.autoStart) {
        expectedTeams.add('T');
      }
    } else if (msg.mode === 'decentralized_agents' && msg.expectedAgentIds && msg.expectedAgentIds.length > 0) {
      for (const id of msg.expectedAgentIds) {
        if (validAgentIdSet.has(id)) expectedAgentIds.add(id);
      }
    }

    const multimodal = normalizeMultimodal(msg.multimodal);
    const recordedAgentIds = resolveRecordedAgentIds(msg.recordedAgentIds, validIds);
    const includeStructuredObs =
      msg.includeStructuredObs !== undefined ? Boolean(msg.includeStructuredObs) : true;

    const session: MatchSession = {
      matchId,
      creatorClientId: client.id,
      creatorConnected: true,
      mode: msg.mode,
      defaultAccessMode,
      visualTheme,
      activeVisualTheme,
      randomizeThemePerRound,
      availableThemes,
      themesVisited: new Set<VisualThemeId>([activeVisualTheme]),
      recordedAgentIds,
      includeStructuredObs,
      includeTeacherActions,
      decisionStride,
      maxTicks,
      ctPreset,
      tPreset,
      ctProfile,
      tProfile,
      engine,
      orchestrator,
      teacherOrchestrator,
      rewardTracker,
      autoStart: Boolean(msg.autoStart),
      expectedTeams,
      expectedAgentIds,
      multimodal,
      bindingsByClientId: new Map(),
      teamOwnerClientId: new Map(),
      seatOwnerClientId: new Map(),
      pendingActions: new Map(),
      submittedClients: new Set(),
      externalFrames: new Map(),
      episodeActive: false,
      episodeDone: false,
      ticksSimulated: 0,
      decisionSteps: 0,
      startNs: process.hrtime.bigint(),
      lastRound: initialWorld.round,
      lastBombStatus: initialWorld.bomb.status,
      bombPlants: 0,
      bombDefuses: 0,
      bombExplosions: 0,
      lastTraces: {},
      nextBinaryFrameId: 1,
    };

    if (session.mode === 'bot_recorder') {
      session.bindingsByClientId.set(client.id, {
        client,
        role: 'recorder',
        agentIds: [...session.recordedAgentIds],
        accessMode: session.defaultAccessMode,
        binaryFrames: Boolean(session.multimodal.binaryFrames && client.supportsBinary),
        modelName: 'bot-dataset-recorder',
      });
    }

    this.sessions.set(matchId, session);
    this.linkClientToMatch(client.id, matchId);

    client.sendJson({
      type: 'match_created',
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      matchId,
      mode: session.mode,
      accessMode: session.defaultAccessMode,
      mapId: resolvedConfig.mapId,
      visualTheme: session.visualTheme,
      activeVisualTheme: session.activeVisualTheme,
      randomizeThemePerRound: session.randomizeThemePerRound,
      availableThemes: [...session.availableThemes],
      decisionStride: session.decisionStride,
      maxTicks: session.maxTicks,
      config: resolvedConfig,
      ctPreset: session.ctPreset,
      tPreset: session.tPreset,
      agentIds: {
        CT: engine.getAgentIds('CT'),
        T: engine.getAgentIds('T'),
        all: validIds,
      },
    });

    if (session.mode === 'bot_recorder' && session.autoStart) {
      this.startFreshEpisode(session);
    }
  }

  private handleRegisterTeam(client: ClientConnection, msg: RegisterTeamMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    if (session.mode !== 'centralized_team') {
      this.sendError(
        client,
        'INVALID_MODE',
        `register_team is only valid for 'centralized_team' matches`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (msg.team !== 'CT' && msg.team !== 'T') {
      this.sendError(client, 'INVALID_TEAM', `team must be 'CT' or 'T'`, msg.requestId, msg.matchId);
      return;
    }
    const existingOwner = session.teamOwnerClientId.get(msg.team);
    if (existingOwner && existingOwner !== client.id) {
      this.sendError(
        client,
        'TEAM_ALREADY_CLAIMED',
        `Team ${msg.team} is already controlled by another client`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    const prevBinding = session.bindingsByClientId.get(client.id);
    if (prevBinding && prevBinding.team !== msg.team) {
      this.sendError(
        client,
        'CLIENT_ALREADY_REGISTERED',
        `Client already controls team ${prevBinding.team} in match ${msg.matchId}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const agentIds = session.engine.getAgentIds(msg.team);
    const accessMode = normalizeAccessMode(msg.accessMode, session.defaultAccessMode);
    const binaryFrames = Boolean(
      (msg.binaryFrames ?? session.multimodal.binaryFrames) && client.supportsBinary,
    );

    const binding: ClientBinding = {
      client,
      role: 'team',
      team: msg.team,
      agentIds,
      accessMode,
      binaryFrames,
      modelName: msg.modelName ?? `team-${msg.team}-model`,
    };

    session.bindingsByClientId.set(client.id, binding);
    session.teamOwnerClientId.set(msg.team, client.id);
    for (const id of agentIds) {
      session.seatOwnerClientId.set(id, client.id);
    }
    this.linkClientToMatch(client.id, session.matchId);
    session.orchestrator.setHumanAgentIds(this.getExternalAgentIds(session));

    const waiting = this.computeWaitingState(session);
    const readyToStep = waiting.teams.length === 0 && waiting.agentIds.length === 0;

    client.sendJson({
      type: 'registered',
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      matchId: session.matchId,
      role: 'team',
      team: msg.team,
      agentIds,
      accessMode,
      readyToStep,
      waitingFor: waiting,
    });

    if (session.autoStart && readyToStep && !session.episodeActive) {
      this.startFreshEpisode(session);
    }
  }

  private handleRegisterAgent(client: ClientConnection, msg: RegisterAgentMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    if (session.mode !== 'decentralized_agents') {
      this.sendError(
        client,
        'INVALID_MODE',
        `register_agent is only valid for 'decentralized_agents' matches`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const validIds = session.engine.getAgentIds();
    if (!Number.isInteger(msg.agentId) || !validIds.includes(msg.agentId)) {
      this.sendError(
        client,
        'INVALID_AGENT_ID',
        `agentId ${msg.agentId} is not valid for match ${msg.matchId} (valid: ${validIds.join(', ')})`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const existingOwner = session.seatOwnerClientId.get(msg.agentId);
    if (existingOwner && existingOwner !== client.id) {
      this.sendError(
        client,
        'SEAT_ALREADY_CLAIMED',
        `Agent seat ${msg.agentId} is already controlled by another client`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    const prevBinding = session.bindingsByClientId.get(client.id);
    if (prevBinding && prevBinding.agentIds[0] !== msg.agentId) {
      this.sendError(
        client,
        'CLIENT_ALREADY_REGISTERED',
        `Decentralized client already controls agent ${prevBinding.agentIds[0]}; open a separate connection per seat`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const ctIds = session.engine.getAgentIds('CT');
    const team: Team = ctIds.includes(msg.agentId) ? 'CT' : 'T';
    const accessMode = normalizeAccessMode(msg.accessMode, session.defaultAccessMode);
    const binaryFrames = Boolean(
      (msg.binaryFrames ?? session.multimodal.binaryFrames) && client.supportsBinary,
    );

    const binding: ClientBinding = {
      client,
      role: 'agent',
      team,
      agentIds: [msg.agentId],
      accessMode,
      binaryFrames,
      modelName: msg.modelName ?? `agent-${msg.agentId}-model`,
    };

    session.bindingsByClientId.set(client.id, binding);
    session.seatOwnerClientId.set(msg.agentId, client.id);
    this.linkClientToMatch(client.id, session.matchId);
    session.orchestrator.setHumanAgentIds(this.getExternalAgentIds(session));

    const waiting = this.computeWaitingState(session);
    const readyToStep = waiting.teams.length === 0 && waiting.agentIds.length === 0;

    client.sendJson({
      type: 'registered',
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      matchId: session.matchId,
      role: 'agent',
      team,
      agentIds: [msg.agentId],
      accessMode,
      readyToStep,
      waitingFor: waiting,
    });

    if (session.autoStart && readyToStep && !session.episodeActive) {
      this.startFreshEpisode(session);
    }
  }

  private handleReset(client: ClientConnection, msg: ResetMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }

    if (msg.decisionStride !== undefined) {
      session.decisionStride = Math.max(1, Math.floor(msg.decisionStride));
    }
    if (msg.maxTicks !== undefined) {
      session.maxTicks = Math.max(0, Math.floor(msg.maxTicks));
    }
    if (msg.ctPreset !== undefined) {
      session.ctPreset = normalizePreset(msg.ctPreset, session.ctPreset);
      session.ctProfile = createTeamProfile(session.ctPreset, 'CT');
    }
    if (msg.tPreset !== undefined) {
      session.tPreset = normalizePreset(msg.tPreset, session.tPreset);
      session.tProfile = createTeamProfile(session.tPreset, 'T');
    }
    if (msg.visualTheme !== undefined) {
      session.visualTheme = normalizeVisualTheme(msg.visualTheme, session.visualTheme);
    }
    if (msg.randomizeThemePerRound !== undefined) {
      session.randomizeThemePerRound = Boolean(msg.randomizeThemePerRound);
    }
    if (msg.availableThemes !== undefined) {
      session.availableThemes = normalizeAvailableThemes(msg.availableThemes);
    }
    if (msg.includeStructuredObs !== undefined) {
      session.includeStructuredObs = Boolean(msg.includeStructuredObs);
    }
    if (msg.includeTeacherActions !== undefined && session.mode !== 'bot_recorder') {
      session.includeTeacherActions = Boolean(msg.includeTeacherActions);
      if (session.includeTeacherActions && !session.teacherOrchestrator) {
        session.teacherOrchestrator = new BotMatchOrchestrator({
          mapMeta: session.engine.mapMeta,
          ctProfile: session.ctProfile,
          tProfile: session.tProfile,
          seed: session.engine.config.seed,
          humanAgentIds: [],
        });
      }
    }
    if (msg.multimodal !== undefined) {
      session.multimodal = normalizeMultimodal(msg.multimodal);
    }

    try {
      session.engine.reset(msg.seed, msg.config);
    } catch (err) {
      this.sendError(
        client,
        'INVALID_CONFIG',
        err instanceof Error ? err.message : String(err),
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    // Refresh team/recorder seat lists in case teamSize or recordedAgentIds changed
    if (session.mode === 'centralized_team') {
      session.seatOwnerClientId.clear();
      for (const binding of session.bindingsByClientId.values()) {
        if (binding.team !== undefined) {
          binding.agentIds = session.engine.getAgentIds(binding.team);
          for (const id of binding.agentIds) {
            session.seatOwnerClientId.set(id, binding.client.id);
          }
        }
      }
    } else if (session.mode === 'bot_recorder') {
      const validIds = session.engine.getAgentIds();
      session.recordedAgentIds = resolveRecordedAgentIds(
        msg.recordedAgentIds ?? session.recordedAgentIds,
        validIds,
      );
      if (!session.bindingsByClientId.has(client.id)) {
        session.bindingsByClientId.set(client.id, {
          client,
          role: 'recorder',
          agentIds: [...session.recordedAgentIds],
          accessMode: session.defaultAccessMode,
          binaryFrames: Boolean(session.multimodal.binaryFrames && client.supportsBinary),
          modelName: 'bot-dataset-recorder',
        });
        this.linkClientToMatch(client.id, session.matchId);
      } else {
        const b = session.bindingsByClientId.get(client.id)!;
        b.agentIds = [...session.recordedAgentIds];
        b.binaryFrames = Boolean(session.multimodal.binaryFrames && client.supportsBinary);
      }
    }

    this.startFreshEpisode(session);
  }

  private handleStepRecord(client: ClientConnection, msg: StepRecordMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    if (session.mode !== 'bot_recorder') {
      this.sendError(
        client,
        'INVALID_MODE',
        `'step_record' is only valid for 'bot_recorder' matches`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    const binding = session.bindingsByClientId.get(client.id);
    if (!binding || binding.role !== 'recorder') {
      this.sendError(
        client,
        'NOT_REGISTERED',
        `Client is not registered as recorder in match ${msg.matchId}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (!session.episodeActive) {
      this.sendError(
        client,
        'EPISODE_NOT_STARTED',
        `Episode has not started yet; send 'reset' first`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (session.episodeDone) {
      this.sendError(
        client,
        'EPISODE_DONE',
        `Episode already finished; send 'reset' to start a new episode`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const currentTick = session.engine.getWorldState().tick;
    if (msg.tick !== undefined && msg.tick !== currentTick) {
      this.sendError(
        client,
        'TICK_MISMATCH',
        `Expected step_record for tick ${currentTick}, received tick ${msg.tick}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    session.submittedClients.add(client.id);
    if (session.submittedClients.size >= session.bindingsByClientId.size) {
      this.advanceStride(session);
    }
  }

  private handleStepActions(client: ClientConnection, msg: StepActionsMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    // Convenience: allow empty `step_actions` to advance `bot_recorder` sessions too
    if (session.mode === 'bot_recorder') {
      this.handleStepRecord(client, {
        type: 'step_record',
        ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
        matchId: msg.matchId,
        ...(msg.tick !== undefined ? { tick: msg.tick } : {}),
      });
      return;
    }
    if (session.mode !== 'centralized_team') {
      this.sendError(
        client,
        'INVALID_MODE',
        `Use 'agent_action' for 'decentralized_agents' matches`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    const binding = session.bindingsByClientId.get(client.id);
    if (!binding || binding.role !== 'team') {
      this.sendError(
        client,
        'NOT_REGISTERED',
        `Client is not registered to a team in match ${msg.matchId}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (!session.episodeActive) {
      this.sendError(
        client,
        'EPISODE_NOT_STARTED',
        `Episode has not started yet; send 'reset' or wait for expected registrations`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (session.episodeDone) {
      this.sendError(
        client,
        'EPISODE_DONE',
        `Episode already finished; send 'reset' to start a new episode`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const currentTick = session.engine.getWorldState().tick;
    if (msg.tick !== undefined && msg.tick !== currentTick) {
      this.sendError(
        client,
        'TICK_MISMATCH',
        `Expected action for tick ${currentTick}, received tick ${msg.tick}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const rawActions = msg.actions ?? {};
    for (const id of binding.agentIds) {
      const raw = rawActions[String(id)] ?? (rawActions as Record<number, Partial<AgentAction>>)[id];
      session.pendingActions.set(id, sanitizeAction(raw));
    }
    session.submittedClients.add(client.id);

    if (session.submittedClients.size >= session.bindingsByClientId.size) {
      this.advanceStride(session);
    }
  }

  private handleAgentAction(client: ClientConnection, msg: AgentActionMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    if (session.mode !== 'decentralized_agents') {
      this.sendError(
        client,
        'INVALID_MODE',
        `Use 'step_actions' for 'centralized_team' matches`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    const binding = session.bindingsByClientId.get(client.id);
    if (!binding || binding.role !== 'agent' || binding.agentIds[0] !== msg.agentId) {
      this.sendError(
        client,
        'SEAT_NOT_OWNED',
        `Client does not control agent seat ${msg.agentId} in match ${msg.matchId}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (!session.episodeActive) {
      this.sendError(
        client,
        'EPISODE_NOT_STARTED',
        `Episode has not started yet; send 'reset' or wait for all expected agents`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }
    if (session.episodeDone) {
      this.sendError(
        client,
        'EPISODE_DONE',
        `Episode already finished; send 'reset' to start a new episode`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    const currentTick = session.engine.getWorldState().tick;
    if (msg.tick !== undefined && msg.tick !== currentTick) {
      this.sendError(
        client,
        'TICK_MISMATCH',
        `Expected action for tick ${currentTick}, received tick ${msg.tick}`,
        msg.requestId,
        msg.matchId,
      );
      return;
    }

    session.pendingActions.set(msg.agentId, sanitizeAction(msg.action));
    session.submittedClients.add(client.id);

    if (session.submittedClients.size >= session.bindingsByClientId.size) {
      this.advanceStride(session);
    }
  }

  private handleGetSummary(client: ClientConnection, msg: GetSummaryMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    client.sendJson({
      type: 'match_summary',
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      matchId: session.matchId,
      summary: this.buildMatchSummary(session),
    });
  }

  private handleExportReplay(client: ClientConnection, msg: ExportReplayMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    const replay: ReplayLog = session.engine.exportReplay({
      CT: session.ctProfile,
      T: session.tProfile,
    });
    client.sendJson({
      type: 'export_replay',
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      matchId: session.matchId,
      replay,
    });
  }

  private handleCloseMatch(client: ClientConnection, msg: CloseMatchMessage): void {
    const session = this.sessions.get(msg.matchId);
    if (!session) {
      this.sendError(client, 'MATCH_NOT_FOUND', `Unknown matchId: ${msg.matchId}`, msg.requestId, msg.matchId);
      return;
    }
    this.sessions.delete(msg.matchId);
    client.sendJson({
      type: 'match_closed',
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      matchId: msg.matchId,
    });
  }

  private getExternalAgentIds(session: MatchSession): number[] {
    return Array.from(session.seatOwnerClientId.keys()).sort((a, b) => a - b);
  }

  private getBotAgentIds(session: MatchSession): number[] {
    const all = session.engine.getAgentIds();
    const out: number[] = [];
    for (let i = 0; i < all.length; i++) {
      const id = all[i]!;
      if (!session.seatOwnerClientId.has(id)) {
        out.push(id);
      }
    }
    return out;
  }

  private computeWaitingState(session: MatchSession): { teams: Team[]; agentIds: number[] } {
    const missingTeams: Team[] = [];
    for (const t of session.expectedTeams) {
      if (!session.teamOwnerClientId.has(t)) missingTeams.push(t);
    }
    const missingAgents: number[] = [];
    for (const id of session.expectedAgentIds) {
      if (!session.seatOwnerClientId.has(id)) missingAgents.push(id);
    }
    missingAgents.sort((a, b) => a - b);
    return { teams: missingTeams, agentIds: missingAgents };
  }

  private startFreshEpisode(session: MatchSession): void {
    const resolvedConfig = session.engine.config;
    const externalIds = this.getExternalAgentIds(session);

    session.orchestrator.reset(
      resolvedConfig.seed,
      session.engine.mapMeta,
      session.ctProfile,
      session.tProfile,
      externalIds,
    );
    if (session.teacherOrchestrator) {
      session.teacherOrchestrator.reset(
        resolvedConfig.seed,
        session.engine.mapMeta,
        session.ctProfile,
        session.tProfile,
        [],
      );
    }

    const world = session.engine.getWorldState();
    session.activeVisualTheme = resolveActiveThemeForRound(
      session.visualTheme,
      session.randomizeThemePerRound,
      resolvedConfig.seed,
      world.round,
      session.availableThemes,
    );
    session.themesVisited = new Set<VisualThemeId>([session.activeVisualTheme]);

    session.rewardTracker.reset(world);
    session.pendingActions.clear();
    session.submittedClients.clear();
    session.episodeActive = true;
    session.episodeDone = false;
    session.ticksSimulated = 0;
    session.decisionSteps = 0;
    session.startNs = process.hrtime.bigint();
    session.lastRound = world.round;
    session.lastBombStatus = world.bomb.status;
    session.bombPlants = 0;
    session.bombDefuses = 0;
    session.bombExplosions = 0;
    session.lastTraces = {};

    const zeroRewards: Record<string, number> = {};
    const zeroBreakdowns: Record<string, AgentRewardBreakdown> = {};
    for (let i = 0; i < world.agents.length; i++) {
      const key = String(world.agents[i]!.id);
      zeroRewards[key] = 0;
      zeroBreakdowns[key] = {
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

    this.dispatchStepObservations(
      session,
      world,
      {
        rewardsByAgentId: zeroRewards,
        teamRewards: { CT: 0, T: 0 },
        breakdownByAgentId: zeroBreakdowns,
      },
      [],
      0,
      false,
      false,
      undefined,
      undefined,
    );
  }

  private advanceStride(session: MatchSession): void {
    const allIds = session.engine.getAgentIds();
    const ctIds = session.engine.getAgentIds('CT');
    const tIds = session.engine.getAgentIds('T');
    const ctHasBots = session.mode === 'bot_recorder' || ctIds.some((id) => !session.seatOwnerClientId.has(id));
    const tHasBots = session.mode === 'bot_recorder' || tIds.some((id) => !session.seatOwnerClientId.has(id));
    const anyBots = ctHasBots || tHasBots;
    const needShadowTeacher =
      session.includeTeacherActions &&
      session.mode !== 'bot_recorder' &&
      session.teacherOrchestrator !== null;

    session.rewardTracker.beginStride(allIds);

    const strideAudioStimuli: SpatialAudioStimulus[] = [];
    const obsMap = new Map<number, TeamStructuredObservation>();
    const allObsMap = new Map<number, TeamStructuredObservation>();
    let decisionTickTeacherActions: Record<number, AgentAction> | undefined;
    let ticksAdvanced = 0;
    let lastStateHash: string | undefined;
    let latestWorld = session.engine.getWorldState();
    let terminated = latestWorld.phase === 'match_end';
    let truncated = false;

    for (let k = 0; k < session.decisionStride; k++) {
      if (terminated || truncated) break;

      const mergedActions: Record<number, Partial<AgentAction>> = {};
      let traces: Record<number, DecisionTrace> = {};

      if (anyBots || needShadowTeacher) {
        obsMap.clear();
        allObsMap.clear();
        const collectCt = ctHasBots || needShadowTeacher;
        const collectT = tHasBots || needShadowTeacher;
        if (collectCt) {
          for (let i = 0; i < ctIds.length; i++) {
            const id = ctIds[i]!;
            const o = session.engine.getTeamStructuredObservation(id);
            if (ctHasBots) obsMap.set(id, o);
            if (needShadowTeacher) allObsMap.set(id, o);
          }
        }
        if (collectT) {
          for (let i = 0; i < tIds.length; i++) {
            const id = tIds[i]!;
            const o = session.engine.getTeamStructuredObservation(id);
            if (tHasBots) obsMap.set(id, o);
            if (needShadowTeacher) allObsMap.set(id, o);
          }
        }
        if (anyBots) {
          const botOutput = session.orchestrator.stepBots(obsMap);
          Object.assign(mergedActions, botOutput.actions);
          traces = botOutput.traces;
          if (k === 0 && session.mode === 'bot_recorder') {
            decisionTickTeacherActions = { ...botOutput.actions };
          }
        }
        if (needShadowTeacher && session.teacherOrchestrator) {
          const teacherOut = session.teacherOrchestrator.stepBots(allObsMap);
          if (k === 0) {
            decisionTickTeacherActions = { ...teacherOut.actions };
          }
        }
      }

      // Apply external model actions (strictly overriding only externally bound seats)
      if (session.mode !== 'bot_recorder') {
        for (const [agentId, action] of session.pendingActions.entries()) {
          if (k === 0) {
            mergedActions[agentId] = action;
          } else {
            // Avoid repeating one-shot utility drops on subsequent inner ticks of a stride
            mergedActions[agentId] = action.dropUtility ? { ...action, dropUtility: false } : action;
          }
        }
      }

      const stepRes = session.engine.step(mergedActions, traces);
      session.lastTraces = traces;
      if (stepRes.stateHash !== undefined) {
        lastStateHash = stepRes.stateHash;
      }
      if (stepRes.audioStimuli.length > 0) {
        for (let i = 0; i < stepRes.audioStimuli.length; i++) {
          strideAudioStimuli.push(stepRes.audioStimuli[i]!);
        }
      }

      latestWorld = session.engine.getWorldState();
      session.rewardTracker.recordTick(latestWorld);
      this.updateRoundAndBombCounters(session, latestWorld);

      ticksAdvanced += 1;
      session.ticksSimulated += 1;

      if (latestWorld.phase === 'match_end') {
        terminated = true;
        break;
      }
      if (session.maxTicks > 0 && session.ticksSimulated >= session.maxTicks) {
        truncated = true;
        break;
      }
    }

    session.decisionSteps += 1;
    session.pendingActions.clear();
    session.submittedClients.clear();
    session.episodeDone = terminated || truncated;

    const teamByAgentId = new Map<number, Team>();
    for (let i = 0; i < latestWorld.agents.length; i++) {
      const a = latestWorld.agents[i]!;
      teamByAgentId.set(a.id, a.team);
    }
    const strideRewards = session.rewardTracker.finishStride(teamByAgentId);

    this.dispatchStepObservations(
      session,
      latestWorld,
      strideRewards,
      strideAudioStimuli,
      ticksAdvanced,
      terminated,
      truncated,
      lastStateHash,
      decisionTickTeacherActions,
    );
  }

  private updateRoundAndBombCounters(session: MatchSession, world: WorldState): void {
    if (world.round !== session.lastRound) {
      session.lastRound = world.round;
      session.lastBombStatus = world.bomb.status;
      if (session.randomizeThemePerRound) {
        session.activeVisualTheme = pickThemeForRound(
          session.engine.config.seed,
          world.round,
          session.availableThemes,
        );
        session.themesVisited.add(session.activeVisualTheme);
      }
      return;
    }
    if (world.bomb.status !== session.lastBombStatus) {
      if (world.bomb.status === 'planted') session.bombPlants += 1;
      else if (world.bomb.status === 'defused') session.bombDefuses += 1;
      else if (world.bomb.status === 'exploded') session.bombExplosions += 1;
      session.lastBombStatus = world.bomb.status;
    }
  }

  private dispatchStepObservations(
    session: MatchSession,
    world: WorldState,
    strideRewards: StrideRewardResult,
    strideAudioStimuli: SpatialAudioStimulus[],
    ticksAdvanced: number,
    terminated: boolean,
    truncated: boolean,
    stateHash: string | undefined,
    teacherActionsById: Record<number, AgentAction> | undefined,
  ): void {
    const done = terminated || truncated;
    const externalIds = this.getExternalAgentIds(session);
    const botIds = this.getBotAgentIds(session);

    const agentById = new Map<number, (typeof world.agents)[number]>();
    for (let i = 0; i < world.agents.length; i++) {
      const a = world.agents[i]!;
      agentById.set(a.id, a);
    }

    // Lazily cached God observation if any binding requests `god_structured`
    let cachedGodObs: GodStructuredObservation | null = null;
    const getGodObs = (): GodStructuredObservation => {
      if (!cachedGodObs) {
        cachedGodObs = session.engine.getGodObservation(session.lastTraces);
      }
      return cachedGodObs;
    };

    for (const binding of session.bindingsByClientId.values()) {
      const binaryPacketsToSend: Buffer[] = [];

      const buildObsForSeat = (
        agentId: number,
      ): { obs: SerializedObservation; teamObs?: TeamStructuredObservation } => {
        if (binding.accessMode === 'god_structured') {
          return { obs: getGodObs() };
        }
        if (binding.accessMode === 'team_structured') {
          const teamObs = session.engine.getTeamStructuredObservation(agentId);
          return { obs: teamObs, teamObs };
        }
        // `multimodal_nonintrusive` — zero structured enemy/teammate/world coordinates!
        const ext = session.externalFrames.get(agentId);
        let width = session.multimodal.width;
        let height = session.multimodal.height;
        let channels: 3 | 4 = 3;
        let rgbBytes: Uint8ClampedArray | null = null;

        if (ext) {
          width = ext.width;
          height = ext.height;
          channels = ext.channels;
          rgbBytes = new Uint8ClampedArray(ext.pixels);
          session.externalFrames.delete(agentId);
        } else if (session.multimodal.syntheticHeadlessRgb) {
          const observer = agentById.get(agentId);
          if (observer) {
            rgbBytes = renderHeadlessFirstPersonRgb(
              session.engine.map,
              world,
              observer,
              width,
              height,
              session.activeVisualTheme,
              world.mapId,
            );
            channels = 3;
          }
        }

        const shell = session.engine.createMultimodalObservationShell(
          agentId,
          width,
          height,
          rgbBytes,
          null,
          session.multimodal.sampleRate,
        );

        let rgbEncoding: 'none' | 'base64' | 'binary_frame' = 'none';
        let rgbFrameBase64: string | null = null;
        let binaryFrameId: number | undefined;

        if (shell.rgbFrame !== null) {
          if (binding.binaryFrames && binding.client.sendBinary) {
            rgbEncoding = 'binary_frame';
            binaryFrameId = session.nextBinaryFrameId++;
            binaryPacketsToSend.push(
              encodeBinaryRgbFrame({
                tick: shell.tick,
                agentId,
                width: shell.width,
                height: shell.height,
                channels,
                flags: 0,
                pixels: new Uint8Array(
                  shell.rgbFrame.buffer,
                  shell.rgbFrame.byteOffset,
                  shell.rgbFrame.byteLength,
                ),
              }),
            );
          } else {
            rgbEncoding = 'base64';
            rgbFrameBase64 = Buffer.from(
              shell.rgbFrame.buffer,
              shell.rgbFrame.byteOffset,
              shell.rgbFrame.byteLength,
            ).toString('base64');
          }
        }

        const serialized: SerializedMultimodalObservation = {
          accessMode: 'multimodal_nonintrusive',
          tick: shell.tick,
          simTime: shell.simTime,
          width: shell.width,
          height: shell.height,
          sampleRate: shell.sampleRate,
          channels,
          rgbEncoding,
          rgbFrameBase64,
          audioEncoding: 'none',
          audioStereoPcmBase64: null,
          audioStimuli: strideAudioStimuli,
          ...(binaryFrameId !== undefined ? { binaryFrameId } : {}),
        };
        return { obs: serialized };
      };

      const scopedBreakdowns: Record<string, AgentRewardBreakdown> = {};
      for (const id of binding.agentIds) {
        const key = String(id);
        const bd = strideRewards.breakdownByAgentId[key];
        if (bd) scopedBreakdowns[key] = bd;
      }

      if (binding.role === 'recorder') {
        const agentsObs: Record<string, SerializedObservation> = {};
        const structuredAgents: Record<string, TeamStructuredObservation> = {};
        const rewardsMap: Record<string, number> = {};
        const teacherMap: Record<string, AgentAction> = {};
        const teamStructuredList: TeamStructuredObservation[] = [];

        for (const id of binding.agentIds) {
          const key = String(id);
          const built = buildObsForSeat(id);
          agentsObs[key] = built.obs;
          if (built.teamObs) {
            teamStructuredList.push(built.teamObs);
          } else if (session.includeStructuredObs) {
            const sObs = session.engine.getTeamStructuredObservation(id);
            structuredAgents[key] = sObs;
            teamStructuredList.push(sObs);
          }
          rewardsMap[key] = strideRewards.rewardsByAgentId[key] ?? 0;
          if (teacherActionsById && teacherActionsById[id]) {
            teacherMap[key] = teacherActionsById[id]!;
          }
        }

        const info = this.buildStepInfo(
          session,
          world,
          binding.accessMode,
          teamStructuredList,
          scopedBreakdowns,
          ticksAdvanced,
          stateHash,
          externalIds,
          botIds,
        );

        const msg: BotRecorderStepObsMessage = {
          type: 'step_obs',
          mode: 'bot_recorder',
          matchId: session.matchId,
          tick: world.tick,
          simTime: world.simTime,
          done,
          truncated,
          accessMode: binding.accessMode,
          agents: agentsObs,
          ...(Object.keys(structuredAgents).length > 0 ? { structuredAgents } : {}),
          ...(teacherActionsById ? { teacherActions: teacherMap } : {}),
          rewards: rewardsMap,
          teamRewards: { CT: strideRewards.teamRewards.CT, T: strideRewards.teamRewards.T },
          info,
        };
        binding.client.sendJson(msg);
      } else if (binding.role === 'team' && binding.team !== undefined) {
        const agentsObs: Record<string, SerializedObservation> = {};
        const teamRewardsMap: Record<string, number> = {};
        const teacherMap: Record<string, AgentAction> = {};
        const teamStructuredList: TeamStructuredObservation[] = [];

        for (const id of binding.agentIds) {
          const key = String(id);
          const built = buildObsForSeat(id);
          agentsObs[key] = built.obs;
          if (built.teamObs) teamStructuredList.push(built.teamObs);
          teamRewardsMap[key] = strideRewards.rewardsByAgentId[key] ?? 0;
          if (teacherActionsById && teacherActionsById[id]) {
            teacherMap[key] = teacherActionsById[id]!;
          }
        }

        const info = this.buildStepInfo(
          session,
          world,
          binding.accessMode,
          teamStructuredList,
          scopedBreakdowns,
          ticksAdvanced,
          stateHash,
          externalIds,
          botIds,
        );

        const msg: CentralizedStepObsMessage = {
          type: 'step_obs',
          mode: 'centralized_team',
          matchId: session.matchId,
          tick: world.tick,
          simTime: world.simTime,
          done,
          truncated,
          team: binding.team,
          accessMode: binding.accessMode,
          agents: agentsObs,
          ...(teacherActionsById ? { teacherActions: teacherMap } : {}),
          rewards: teamRewardsMap,
          teamReward: strideRewards.teamRewards[binding.team],
          info,
        };
        binding.client.sendJson(msg);
      } else if (binding.team !== undefined) {
        const agentId = binding.agentIds[0]!;
        const key = String(agentId);
        const built = buildObsForSeat(agentId);
        const teamStructuredList = built.teamObs ? [built.teamObs] : [];

        const info = this.buildStepInfo(
          session,
          world,
          binding.accessMode,
          teamStructuredList,
          scopedBreakdowns,
          ticksAdvanced,
          stateHash,
          externalIds,
          botIds,
        );

        const msg: DecentralizedStepObsMessage = {
          type: 'step_obs',
          mode: 'decentralized_agents',
          matchId: session.matchId,
          tick: world.tick,
          simTime: world.simTime,
          done,
          truncated,
          agentId,
          team: binding.team,
          accessMode: binding.accessMode,
          obs: built.obs,
          ...(teacherActionsById && teacherActionsById[agentId]
            ? { teacherAction: teacherActionsById[agentId] }
            : {}),
          reward: strideRewards.rewardsByAgentId[key] ?? 0,
          teamReward: strideRewards.teamRewards[binding.team],
          info,
        };
        binding.client.sendJson(msg);
      }

      if (binaryPacketsToSend.length > 0 && binding.client.sendBinary) {
        for (let i = 0; i < binaryPacketsToSend.length; i++) {
          binding.client.sendBinary(binaryPacketsToSend[i]!);
        }
      }
    }
  }

  private buildStepInfo(
    session: MatchSession,
    world: WorldState,
    accessMode: ObservationAccessMode,
    legalTeamObs: readonly TeamStructuredObservation[],
    scopedBreakdowns: Record<string, AgentRewardBreakdown>,
    ticksAdvanced: number,
    stateHash: string | undefined,
    externalIds: number[],
    botIds: number[],
  ): StepInfo {
    const base: StepInfo = {
      mapId: world.mapId,
      activeVisualTheme: session.activeVisualTheme,
      round: world.round,
      phase: world.phase,
      roundTimeRemaining: world.roundTimeRemaining,
      score: { CT: world.score.CT, T: world.score.T },
      roundWinner: world.roundWinner,
      roundEndReason: world.roundEndReason,
      matchWinner: world.matchWinner,
      decisionStride: session.decisionStride,
      ticksAdvanced,
      ...(stateHash !== undefined ? { stateHash } : {}),
      rewardBreakdown: scopedBreakdowns,
      externalControlledAgentIds: externalIds,
      botControlledAgentIds: botIds,
    };

    // Enforce strict access-mode information barriers on bomb objective metadata
    if (accessMode === 'god_structured') {
      base.bombStatus = world.bomb.status;
      base.bombSite = world.bomb.site;
    } else if (accessMode === 'team_structured' && legalTeamObs.length > 0) {
      let legalStatus: BombStatus = legalTeamObs[0]!.objective.bombStatus;
      let legalSite: 'A' | 'B' | null = legalTeamObs[0]!.objective.bombSite;
      for (let i = 1; i < legalTeamObs.length; i++) {
        const obj = legalTeamObs[i]!.objective;
        if (
          obj.bombStatus === 'dropped' ||
          obj.bombStatus === 'planted' ||
          obj.bombStatus === 'defused' ||
          obj.bombStatus === 'exploded'
        ) {
          legalStatus = obj.bombStatus;
        }
        if (obj.bombSite !== null) {
          legalSite = obj.bombSite;
        }
      }
      base.bombStatus = legalStatus;
      base.bombSite = legalSite;
    }
    // `multimodal_nonintrusive`: intentionally omit bombStatus & bombSite

    return base;
  }

  private buildMatchSummary(session: MatchSession): BridgeMatchSummary {
    const world = session.engine.getWorldState();
    const cfg = session.engine.config;
    const elapsedMs = Number(process.hrtime.bigint() - session.startNs) / 1e6;
    const ticksPerSecond = elapsedMs > 0 ? (session.ticksSimulated / elapsedMs) * 1000 : 0;
    const realtimeMultiplier = ticksPerSecond / cfg.tickRate;

    let ctKills = 0;
    let tKills = 0;
    for (let i = 0; i < world.agents.length; i++) {
      const a = world.agents[i]!;
      if (a.team === 'CT') ctKills += a.kills;
      else tKills += a.kills;
    }

    const roundsCompleted =
      world.phase === 'match_end' || world.phase === 'round_end'
        ? world.round
        : Math.max(0, world.round - 1);

    const cum = session.rewardTracker.getCumulativeStats();

    return {
      matchId: session.matchId,
      controlMode: session.mode,
      accessMode: session.defaultAccessMode,
      decisionStride: session.decisionStride,
      seed: cfg.seed,
      gameMode: cfg.mode,
      mapId: cfg.mapId,
      visualTheme: session.visualTheme,
      activeVisualTheme: session.activeVisualTheme,
      randomizeThemePerRound: session.randomizeThemePerRound,
      themesVisited: Array.from(session.themesVisited),
      teamSize: cfg.teamSize,
      tickRate: cfg.tickRate,
      ctPreset: session.ctPreset,
      tPreset: session.tPreset,
      ticksSimulated: session.ticksSimulated,
      decisionSteps: session.decisionSteps,
      simSeconds: session.ticksSimulated / cfg.tickRate,
      elapsedMs,
      ticksPerSecond,
      realtimeMultiplier,
      roundsCompleted,
      finalRound: world.round,
      finalPhase: world.phase,
      matchWinner: world.matchWinner,
      score: { CT: world.score.CT, T: world.score.T },
      totalKills: ctKills + tKills,
      ctKills,
      tKills,
      bombPlants: session.bombPlants,
      bombDefuses: session.bombDefuses,
      bombExplosions: session.bombExplosions,
      cumulativeRewards: cum.cumulativeRewards,
      cumulativeTeamRewards: cum.cumulativeTeamRewards,
      externalControlledAgentIds: this.getExternalAgentIds(session),
      botControlledAgentIds: this.getBotAgentIds(session),
      finalStateHash: session.engine.computeStateHash(),
    };
  }
}
