import type {
  AIStylePresetId,
  AgentAction,
  BombStatus,
  BuiltinMapId,
  GameMode,
  GodStructuredObservation,
  MatchPhase,
  ObservationAccessMode,
  ReplayLog,
  SimConfig,
  SpatialAudioStimulus,
  Team,
  TeamStructuredObservation,
  VisualThemeId,
} from '@sandbox/sim-core';

export { BUILTIN_MAP_CATALOG, VISUAL_THEME_IDS } from '@sandbox/sim-core';
export type { BuiltinMapId, VisualThemeId } from '@sandbox/sim-core';

export const PROTOCOL_VERSION = '1.0' as const;
export const DEFAULT_BRIDGE_PORT = 8766;
export const DEFAULT_TCP_PORT = 8767;

/**
 * Three first-class external model & dataset control modes:
 * - `centralized_team`: 1 model connection controls an entire team (e.g., all 5 seats of CT or T)
 *   via batched `step_obs` -> `step_actions`.
 * - `decentralized_agents`: Up to 5 (or 10 across both teams) independent model connections each
 *   bind to a single agent seat, receiving strictly isolated per-seat `step_obs` -> `agent_action`.
 * - `bot_recorder`: Internal `BotMatchOrchestrator` drives ALL agents cleanly while emitting
 *   causally aligned `(obs, RGB frame, teacherActions, rewards, mapId, activeVisualTheme)`
 *   for multi-map, multi-style RL/BC pretraining dataset recording.
 */
export type ControlMode = 'centralized_team' | 'decentralized_agents' | 'bot_recorder';

/**
 * Session-level visual theme, domain randomization, and dataset recording options.
 */
export interface SessionConfig {
  /** Base visual style for headless RGB rendering (default: `'sandstone'`). */
  visualTheme?: VisualThemeId;
  /**
   * When true, deterministically rotates `activeVisualTheme` per round using
   * `(seed, round)` across `availableThemes` (or all 8 `VISUAL_THEME_IDS`).
   */
  randomizeThemePerRound?: boolean;
  /** Optional theme subset filter for domain randomization. */
  availableThemes?: readonly VisualThemeId[];
  /** Optional subset of agent IDs to record in `bot_recorder` mode (default: all agents). */
  recordedAgentIds?: number[];
  /**
   * In `bot_recorder` mode with `multimodal_nonintrusive`, also attach `structuredAgents`
   * (`TeamStructuredObservation`) alongside rendered RGB frames (default: true).
   */
  includeStructuredObs?: boolean;
  /**
   * Emit rule-bot `teacherActions` on each step (always enabled in `bot_recorder`;
   * optional for DAgger / imitation learning in other modes).
   */
  includeTeacherActions?: boolean;
}

/**
 * Configurable RL reward shaping weights.
 */
export interface RewardWeights {
  /** Reward per 1 HP of damage dealt to enemies (default: 0.01 -> +1.0 per 100 damage). */
  damageDealt: number;
  /** Penalty per 1 HP of damage taken (default: 0.0). */
  damageTaken: number;
  /** Reward per enemy elimination (default: 1.0). */
  kill: number;
  /** Extra bonus on headshot kill (default: 0.2). */
  headshotBonus: number;
  /** Penalty on death (default: -1.0). */
  death: number;
  /** Reward for completing a bomb plant (default: 2.0). */
  bombPlant: number;
  /** Reward for completing a bomb defusal (default: 2.5). */
  bombDefuse: number;
  /** Team-wide reward on winning a round (or TDM match) (default: 5.0). */
  roundWin: number;
  /** Team-wide penalty on losing a round (or TDM match) (default: -5.0). */
  roundLoss: number;
  /** Optional per-sim-tick shaping reward/penalty while alive (default: 0.0). */
  stepAlive: number;
}

export interface AgentRewardBreakdown {
  damageDealtHp: number;
  damageTakenHp: number;
  kills: number;
  headshots: number;
  deaths: number;
  bombPlants: number;
  bombDefuses: number;
  roundWins: number;
  roundLosses: number;
  total: number;
}

/**
 * Multimodal observation configuration for `multimodal_nonintrusive` access mode.
 */
export interface MultimodalConfig {
  width?: number;
  height?: number;
  sampleRate?: number;
  /** If true, sends RGB frames as raw binary WebSocket frames (`FRM1` header) instead of base64. */
  binaryFrames?: boolean;
  /**
   * When true in headless mode (no GPU browser attached), synthesizes a lightweight
   * non-intrusive depth/lighting RGB sensor strip from local raycast + flash/smoke state
   * for testing end-to-end pixel/binary pipelines.
   */
  syntheticHeadlessRgb?: boolean;
}

/**
 * Wire-safe serialized form of `MultimodalNonIntrusiveObservation` plus optional
 * spatial audio stimuli for external non-intrusive audio renderers.
 * Strictly zero structured enemy/teammate/world coordinates are included.
 */
export interface SerializedMultimodalObservation {
  accessMode: 'multimodal_nonintrusive';
  tick: number;
  simTime: number;
  width: number;
  height: number;
  sampleRate: number;
  channels: 3 | 4;
  rgbEncoding: 'none' | 'base64' | 'binary_frame';
  rgbFrameBase64?: string | null;
  audioEncoding: 'none' | 'base64';
  audioStereoPcmBase64?: string | null;
  audioStimuli: SpatialAudioStimulus[];
  binaryFrameId?: number;
}

export type SerializedObservation =
  | GodStructuredObservation
  | TeamStructuredObservation
  | SerializedMultimodalObservation;

export interface StepInfo {
  mapId: string;
  activeVisualTheme: VisualThemeId;
  round: number;
  phase: MatchPhase;
  roundTimeRemaining: number;
  score: { CT: number; T: number };
  roundWinner: Team | 'draw' | null;
  roundEndReason: string;
  matchWinner: Team | 'draw' | null;
  decisionStride: number;
  ticksAdvanced: number;
  /** Legally filtered bomb status (omitted in `multimodal_nonintrusive`). */
  bombStatus?: BombStatus;
  /** Legally filtered bomb site (never leaks hidden T plant site to CT; omitted in multimodal). */
  bombSite?: 'A' | 'B' | null;
  stateHash?: string;
  /** Per-agent reward breakdown strictly scoped to the recipient's own seat(s). */
  rewardBreakdown?: Record<string, AgentRewardBreakdown>;
  externalControlledAgentIds: number[];
  botControlledAgentIds: number[];
}

export interface BridgeMatchSummary {
  matchId: string;
  controlMode: ControlMode;
  accessMode: ObservationAccessMode;
  decisionStride: number;
  seed: number;
  gameMode: GameMode;
  mapId: string;
  visualTheme: VisualThemeId;
  activeVisualTheme: VisualThemeId;
  randomizeThemePerRound: boolean;
  themesVisited: VisualThemeId[];
  teamSize: number;
  tickRate: number;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  ticksSimulated: number;
  decisionSteps: number;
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
  cumulativeRewards: Record<string, number>;
  cumulativeTeamRewards: { CT: number; T: number };
  externalControlledAgentIds: number[];
  botControlledAgentIds: number[];
  finalStateHash: string;
}

// ============================================================================
// Client -> Server Messages
// ============================================================================

export interface CreateMatchMessage extends SessionConfig {
  type: 'create_match';
  requestId?: string;
  matchId?: string;
  mode: ControlMode;
  accessMode?: ObservationAccessMode;
  decisionStride?: number;
  /** Optional tick limit per episode (0 or omitted = run until `match_end`). */
  maxTicks?: number;
  config?: Partial<SimConfig>;
  ctPreset?: AIStylePresetId;
  tPreset?: AIStylePresetId;
  rewardConfig?: Partial<RewardWeights>;
  /**
   * When true, automatically sends initial `step_obs` once all `expectedTeams` or
   * `expectedAgentIds` have registered. Default: false (caller sends `reset` to start).
   */
  autoStart?: boolean;
  expectedTeams?: Team[];
  expectedAgentIds?: number[];
  multimodal?: MultimodalConfig;
}

export interface RegisterTeamMessage {
  type: 'register_team';
  requestId?: string;
  matchId: string;
  team: Team;
  accessMode?: ObservationAccessMode;
  modelName?: string;
  binaryFrames?: boolean;
}

export interface RegisterAgentMessage {
  type: 'register_agent';
  requestId?: string;
  matchId: string;
  agentId: number;
  accessMode?: ObservationAccessMode;
  modelName?: string;
  binaryFrames?: boolean;
}

export interface ResetMessage extends SessionConfig {
  type: 'reset';
  requestId?: string;
  matchId: string;
  seed?: number;
  config?: Partial<SimConfig>;
  ctPreset?: AIStylePresetId;
  tPreset?: AIStylePresetId;
  decisionStride?: number;
  maxTicks?: number;
  multimodal?: MultimodalConfig;
}

export interface StepActionsMessage {
  type: 'step_actions';
  requestId?: string;
  matchId: string;
  tick?: number;
  actions: Record<string, Partial<AgentAction>>;
}

export interface StepRecordMessage {
  type: 'step_record';
  requestId?: string;
  matchId: string;
  tick?: number;
}

export interface AgentActionMessage {
  type: 'agent_action';
  requestId?: string;
  matchId: string;
  agentId: number;
  tick?: number;
  action: Partial<AgentAction>;
}

export interface GetSummaryMessage {
  type: 'get_summary';
  requestId?: string;
  matchId: string;
}

export interface ExportReplayMessage {
  type: 'export_replay';
  requestId?: string;
  matchId: string;
}

export interface CloseMatchMessage {
  type: 'close_match';
  requestId?: string;
  matchId: string;
}

export interface PingMessage {
  type: 'ping';
  requestId?: string;
}

export type ClientMessage =
  | CreateMatchMessage
  | RegisterTeamMessage
  | RegisterAgentMessage
  | ResetMessage
  | StepActionsMessage
  | StepRecordMessage
  | AgentActionMessage
  | GetSummaryMessage
  | ExportReplayMessage
  | CloseMatchMessage
  | PingMessage;

// ============================================================================
// Server -> Client Messages
// ============================================================================

export interface WelcomeMessage {
  type: 'welcome';
  protocolVersion: typeof PROTOCOL_VERSION;
  serverCapabilities: {
    controlModes: ControlMode[];
    accessModes: ObservationAccessMode[];
    visualThemes: VisualThemeId[];
    builtinMaps: BuiltinMapId[];
    binaryRgbFrames: boolean;
    transports: Array<'ws' | 'tcp_ndjson'>;
  };
}

export interface MatchCreatedMessage {
  type: 'match_created';
  requestId?: string;
  matchId: string;
  mode: ControlMode;
  accessMode: ObservationAccessMode;
  mapId: string;
  visualTheme: VisualThemeId;
  activeVisualTheme: VisualThemeId;
  randomizeThemePerRound: boolean;
  availableThemes: VisualThemeId[];
  decisionStride: number;
  maxTicks: number;
  config: SimConfig;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  agentIds: {
    CT: number[];
    T: number[];
    all: number[];
  };
}

export interface RegisteredMessage {
  type: 'registered';
  requestId?: string;
  matchId: string;
  role: 'team' | 'agent' | 'recorder';
  team?: Team;
  agentIds: number[];
  accessMode: ObservationAccessMode;
  readyToStep: boolean;
  waitingFor: {
    teams: Team[];
    agentIds: number[];
  };
}

export interface CentralizedStepObsMessage {
  type: 'step_obs';
  mode: 'centralized_team';
  matchId: string;
  tick: number;
  simTime: number;
  done: boolean;
  truncated: boolean;
  team: Team;
  accessMode: ObservationAccessMode;
  agents: Record<string, SerializedObservation>;
  teacherActions?: Record<string, AgentAction>;
  rewards: Record<string, number>;
  teamReward: number;
  info: StepInfo;
}

export interface DecentralizedStepObsMessage {
  type: 'step_obs';
  mode: 'decentralized_agents';
  matchId: string;
  tick: number;
  simTime: number;
  done: boolean;
  truncated: boolean;
  agentId: number;
  team: Team;
  accessMode: ObservationAccessMode;
  obs: SerializedObservation;
  teacherAction?: AgentAction;
  reward: number;
  teamReward: number;
  info: StepInfo;
}

export interface BotRecorderStepObsMessage {
  type: 'step_obs';
  mode: 'bot_recorder';
  matchId: string;
  tick: number;
  simTime: number;
  done: boolean;
  truncated: boolean;
  accessMode: ObservationAccessMode;
  agents: Record<string, SerializedObservation>;
  /** Paired structured observations when recording multimodal RGB + structured state together. */
  structuredAgents?: Record<string, TeamStructuredObservation>;
  /** Exact rule-bot actions executed on the decision tick that led into this observation. */
  teacherActions?: Record<string, AgentAction>;
  rewards: Record<string, number>;
  teamRewards: { CT: number; T: number };
  info: StepInfo;
}

export type StepObsMessage =
  | CentralizedStepObsMessage
  | DecentralizedStepObsMessage
  | BotRecorderStepObsMessage;

export interface MatchSummaryMessage {
  type: 'match_summary';
  requestId?: string;
  matchId: string;
  summary: BridgeMatchSummary;
}

export interface ExportReplayResponseMessage {
  type: 'export_replay';
  requestId?: string;
  matchId: string;
  replay: ReplayLog;
}

export interface MatchClosedMessage {
  type: 'match_closed';
  requestId?: string;
  matchId: string;
}

export interface PongMessage {
  type: 'pong';
  requestId?: string;
  serverTimeMs: number;
}

export interface ErrorMessage {
  type: 'error';
  requestId?: string;
  matchId?: string;
  code: string;
  message: string;
}

export type ServerMessage =
  | WelcomeMessage
  | MatchCreatedMessage
  | RegisteredMessage
  | StepObsMessage
  | MatchSummaryMessage
  | ExportReplayResponseMessage
  | MatchClosedMessage
  | PongMessage
  | ErrorMessage;

// ============================================================================
// Binary RGB Frame Wire Codec (Optional high-throughput multimodal channel)
// Layout (16-byte little-endian header + raw RGB/RGBA pixels):
//   [0..3]   Magic ASCII "FRM1" (0x46, 0x52, 0x4D, 0x31)
//   [4..7]   tick (uint32LE)
//   [8..9]   agentId (uint16LE)
//   [10..11] width (uint16LE)
//   [12..13] height (uint16LE)
//   [14]     channels (uint8: 3=RGB, 4=RGBA)
//   [15]     flags (uint8: 0=raw)
//   [16..]   pixel bytes (width * height * channels)
// ============================================================================

export const BINARY_FRAME_HEADER_BYTES = 16;
export const BINARY_FRAME_MAGIC = 0x314d5246; // 'FRM1' little-endian

export interface BinaryRgbFramePacket {
  tick: number;
  agentId: number;
  width: number;
  height: number;
  channels: 3 | 4;
  flags: number;
  pixels: Uint8Array;
}

export function encodeBinaryRgbFrame(packet: BinaryRgbFramePacket): Buffer {
  const expectedLen = packet.width * packet.height * packet.channels;
  if (packet.pixels.byteLength !== expectedLen) {
    throw new Error(
      `Binary RGB pixel buffer length mismatch: got ${packet.pixels.byteLength}, expected ${expectedLen}`,
    );
  }
  const buf = Buffer.allocUnsafe(BINARY_FRAME_HEADER_BYTES + expectedLen);
  buf.writeUInt32LE(BINARY_FRAME_MAGIC, 0);
  buf.writeUInt32LE(packet.tick >>> 0, 4);
  buf.writeUInt16LE(packet.agentId & 0xffff, 8);
  buf.writeUInt16LE(packet.width & 0xffff, 10);
  buf.writeUInt16LE(packet.height & 0xffff, 12);
  buf.writeUInt8(packet.channels, 14);
  buf.writeUInt8(packet.flags & 0xff, 15);
  buf.set(packet.pixels, BINARY_FRAME_HEADER_BYTES);
  return buf;
}

export function decodeBinaryRgbFrame(buf: Buffer | Uint8Array): BinaryRgbFramePacket {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.byteLength < BINARY_FRAME_HEADER_BYTES) {
    throw new Error(`Binary frame too short: ${view.byteLength} bytes`);
  }
  const magic = view.readUInt32LE(0);
  if (magic !== BINARY_FRAME_MAGIC) {
    throw new Error(`Invalid binary frame magic: 0x${magic.toString(16)}`);
  }
  const tick = view.readUInt32LE(4);
  const agentId = view.readUInt16LE(8);
  const width = view.readUInt16LE(10);
  const height = view.readUInt16LE(12);
  const rawChannels = view.readUInt8(14);
  if (rawChannels !== 3 && rawChannels !== 4) {
    throw new Error(`Unsupported binary frame channels: ${rawChannels}`);
  }
  const flags = view.readUInt8(15);
  const expectedLen = width * height * rawChannels;
  const payload = view.subarray(BINARY_FRAME_HEADER_BYTES);
  if (payload.byteLength !== expectedLen) {
    throw new Error(
      `Binary frame payload length mismatch: got ${payload.byteLength}, expected ${expectedLen}`,
    );
  }
  return {
    tick,
    agentId,
    width,
    height,
    channels: rawChannels,
    flags,
    pixels: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
  };
}
