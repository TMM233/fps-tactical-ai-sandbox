import {
  BUILTIN_MAP_CATALOG,
  DEFAULT_SIM_CONFIG,
  SimulationEngine,
  TICK_RATE,
  cloneEmptyAction,
  createMapBackend,
  isBuyItemId,
  sanitizeAction,
  type AIStylePresetId,
  type AgentAction,
  type AgentState,
  type BuiltinMapId,
  type BuyItemId,
  type DecisionTrace,
  type DroppedUtility,
  type EquipSlot,
  type ExplosionEffectEvent,
  type FireZone,
  type FlashEffectEvent,
  type GodStructuredObservation,
  type MapDefinition,
  type MapMetadata,
  type ObservationAccessMode,
  type ShotTracer,
  type SimConfig,
  type SmokeCloud,
  type SpatialAudioStimulus,
  type Team,
  type TeamControllerSnapshot,
  type TeamProfile,
  type TeamStructuredObservation,
  type ThrownProjectile,
  type Vec3,
  type WorldState,
} from '@sandbox/sim-core';
import {
  BotMatchOrchestrator,
  PRESET_LIST,
  V0BotController,
  cloneVec3,
  createTeamProfile,
  distanceXZ,
  hashSeed,
} from '@sandbox/ai-bots';
import {
  DEFAULT_LAN_ROOM_CONFIG,
  HUMAN_COMMANDER_ORDER_LABELS,
  isHumanCommanderOrderKind,
  type ActiveCommanderOverride,
  type ClientTeamChoice,
  type CommanderCalloutPayload,
  type FairSelfRenderState,
  type FairVisibleActorRenderState,
  type FairVisualSnapshot,
  type HumanCommanderOrder,
  type HumanRole,
  type IglOrderForHuman,
  type LanPlayerSummary,
  type LanRoomConfig,
  type LanRoomState,
  type LanRoomSummary,
  type LanSeatSlot,
  type RoomStatus,
  type ScoreboardPlayerEntry,
  type ServerToClientMessage,
  type TeamAliveCounts,
  type TickFrameMessage,
} from './protocol.js';
import {
  buildHumanCommanderOverride,
  buildIglOrderForHuman,
  summarizeCommanderOrder,
} from './commander.js';

const VALID_PRESETS: ReadonlySet<AIStylePresetId> = new Set(PRESET_LIST.map((p) => p.id));
const VALID_ACCESS_MODES: ReadonlySet<ObservationAccessMode> = new Set([
  'god_structured',
  'team_structured',
  'multimodal_nonintrusive',
]);

const confirmedBuiltinMaps = new Set<BuiltinMapId>();

/**
 * Returns all built-in map IDs from `BUILTIN_MAP_CATALOG` currently registered
 * and loadable via `@sandbox/sim-core` `createMapBackend`.
 */
export function listRegisteredBuiltinMapIds(): BuiltinMapId[] {
  const available: BuiltinMapId[] = [];
  for (const entry of BUILTIN_MAP_CATALOG) {
    if (confirmedBuiltinMaps.has(entry.id)) {
      available.push(entry.id);
      continue;
    }
    try {
      createMapBackend(entry.id);
      confirmedBuiltinMaps.add(entry.id);
      available.push(entry.id);
    } catch {
      // Map is listed in catalog but not registered in @sandbox/sim-core yet
    }
  }
  return available;
}

/**
 * Safely validates a requested `mapId` against `@sandbox/sim-core` (`createMapBackend`
 * and `BUILTIN_MAP_CATALOG`) without mutating room state or throwing.
 */
export function validateMapId(
  mapId: unknown,
): { ok: true; mapId: string } | { ok: false; code: 'INVALID_MAP' | 'MAP_NOT_AVAILABLE'; message: string } {
  if (typeof mapId !== 'string' || mapId.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_MAP',
      message: 'mapId must be a non-empty string.',
    };
  }
  const trimmed = mapId.trim();
  try {
    createMapBackend(trimmed);
    const builtin = BUILTIN_MAP_CATALOG.find((m) => m.id === trimmed);
    if (builtin) {
      confirmedBuiltinMaps.add(builtin.id);
    }
    return { ok: true, mapId: trimmed };
  } catch {
    const catalogEntry = BUILTIN_MAP_CATALOG.find((m) => m.id === trimmed);
    const available = listRegisteredBuiltinMapIds();
    const availableText = available.length > 0 ? available.join(', ') : DEFAULT_LAN_ROOM_CONFIG.mapId;
    if (catalogEntry) {
      return {
        ok: false,
        code: 'MAP_NOT_AVAILABLE',
        message: `Map "${catalogEntry.name}" (${trimmed}) is not registered in @sandbox/sim-core yet. Available maps: ${availableText}.`,
      };
    }
    return {
      ok: false,
      code: 'INVALID_MAP',
      message: `Unknown mapId "${trimmed}". Available maps: ${availableText}.`,
    };
  }
}

const INPUT_STALE_TIMEOUT_MS = 1200;
const LOOP_SLICE_MS = 4;
const MAX_ACCUM_ELAPSED_MS = 100;
const BACKPRESSURE_LIMIT_BYTES = 512 * 1024;

export interface RoomClientTransport {
  readonly clientId: string;
  sendJson(message: ServerToClientMessage): void;
  sendRaw(serializedJson: string): void;
  isOpen(): boolean;
  bufferedAmount(): number;
}

interface HeldInputState {
  moveForward: number;
  moveRight: number;
  walk: boolean;
  crouch: boolean;
  fire: boolean;
  interact: boolean;
}

interface ClientSession {
  readonly clientId: string;
  readonly transport: RoomClientTransport;
  playerName: string;
  team: ClientTeamChoice;
  seatIndex: number | null;
  agentId: number | null;
  humanRole: HumanRole;
  accessMode: ObservationAccessMode;
  connectedAtMs: number;
  heldInput: HeldInputState;
  pendingTurnYaw: number;
  pendingTurnPitch: number;
  pendingJump: boolean;
  pendingReload: boolean;
  pendingDropUtility: boolean;
  pendingScope: boolean;
  pendingEquipSlot: EquipSlot | 0;
  pendingBuyItem: BuyItemId | undefined;
  lastInputReceivedMs: number;
  lastInputSeq?: number;
  lastProcessedInputSeq?: number;
  spectateAgentId: number | null;
  deadSinceTick: number | null;
}

export interface JoinSeatOptions {
  playerName?: string;
  team?: ClientTeamChoice;
  seatIndex?: number | 'auto';
  humanRole?: HumanRole;
  accessMode?: ObservationAccessMode;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function createIdleHeldInput(): HeldInputState {
  return {
    moveForward: 0,
    moveRight: 0,
    walk: false,
    crouch: false,
    fire: false,
    interact: false,
  };
}

function isValidPreset(value: unknown): value is AIStylePresetId {
  return typeof value === 'string' && VALID_PRESETS.has(value as AIStylePresetId);
}

function isValidAccessMode(value: unknown): value is ObservationAccessMode {
  return typeof value === 'string' && VALID_ACCESS_MODES.has(value as ObservationAccessMode);
}

function normalizeRoomConfig(
  base: LanRoomConfig,
  override?: Partial<LanRoomConfig>,
): LanRoomConfig {
  const merged = { ...base, ...(override ?? {}) };
  return {
    mode: merged.mode === 'tdm' ? 'tdm' : 'bomb_defusal',
    mapId:
      typeof merged.mapId === 'string' && merged.mapId.trim().length > 0
        ? merged.mapId.trim()
        : DEFAULT_LAN_ROOM_CONFIG.mapId,
    teamSize: clamp(
      Math.floor(Number.isFinite(merged.teamSize) ? merged.teamSize : DEFAULT_LAN_ROOM_CONFIG.teamSize),
      1,
      5,
    ),
    ctPreset: isValidPreset(merged.ctPreset) ? merged.ctPreset : base.ctPreset,
    tPreset: isValidPreset(merged.tPreset) ? merged.tPreset : base.tPreset,
    seed: (Number.isFinite(merged.seed) ? merged.seed : base.seed) >>> 0,
    timeScale: clamp(
      Number.isFinite(merged.timeScale) ? merged.timeScale : base.timeScale,
      0.25,
      4,
    ),
    maxRounds: clamp(
      Math.floor(Number.isFinite(merged.maxRounds) ? merged.maxRounds : base.maxRounds),
      1,
      30,
    ),
    roundTimeSeconds: clamp(
      Number.isFinite(merged.roundTimeSeconds) ? merged.roundTimeSeconds : base.roundTimeSeconds,
      15,
      300,
    ),
    tdmScoreLimit: clamp(
      Math.floor(Number.isFinite(merged.tdmScoreLimit) ? merged.tdmScoreLimit : base.tdmScoreLimit),
      5,
      200,
    ),
    tdmTimeLimitSeconds: clamp(
      Number.isFinite(merged.tdmTimeLimitSeconds)
        ? merged.tdmTimeLimitSeconds
        : base.tdmTimeLimitSeconds,
      30,
      900,
    ),
    broadcastIntervalTicks: clamp(
      Math.floor(
        Number.isFinite(merged.broadcastIntervalTicks)
          ? merged.broadcastIntervalTicks
          : base.broadcastIntervalTicks,
      ),
      1,
      16,
    ),
    allowPlayerGodMode: Boolean(merged.allowPlayerGodMode),
  };
}

function toSimConfig(roomCfg: LanRoomConfig): SimConfig {
  return {
    ...DEFAULT_SIM_CONFIG,
    seed: roomCfg.seed,
    mode: roomCfg.mode,
    mapId: roomCfg.mapId,
    teamSize: roomCfg.teamSize,
    tickRate: TICK_RATE,
    maxRounds: roomCfg.maxRounds,
    roundTimeSeconds: roomCfg.roundTimeSeconds,
    tdmScoreLimit: roomCfg.tdmScoreLimit,
    tdmTimeLimitSeconds: roomCfg.tdmTimeLimitSeconds,
    recordReplay: false,
  };
}

function seatToAgentId(team: Team, seatIndex: number, teamSize: number): number {
  return team === 'CT' ? seatIndex : teamSize + seatIndex;
}

function sanitizePlayerName(raw: string | undefined, fallbackId: string): string {
  const cleaned = (raw ?? '').trim().slice(0, 28);
  return cleaned.length > 0 ? cleaned : `Player-${fallbackId.slice(-4)}`;
}

function getEyePos(pos: Vec3, crouched: boolean): Vec3 {
  return {
    x: pos.x,
    y: pos.y + (crouched ? 1.15 : 1.62),
    z: pos.z,
  };
}

function dist3DSq(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Authoritative multiplayer LAN room wrapping `@sandbox/sim-core` (`SimulationEngine`)
 * and `@sandbox/ai-bots` (`BotMatchOrchestrator`).
 *
 * Supports mixed N-human + M-bot rosters, Human Commander tactical overrides,
 * Human Member real-time advisory IGL orders, fixed-timestep 64Hz simulation with
 * configurable timeScale, and strictly fairness-filtered per-client tick broadcasts.
 */
export class LanRoom {
  public readonly roomId: string;
  private config: LanRoomConfig;
  private status: RoomStatus = 'lobby';
  private paused = false;

  private engine: SimulationEngine;
  private orchestrator: BotMatchOrchestrator;
  private ctProfile: TeamProfile;
  private tProfile: TeamProfile;
  private fallbackBots = new Map<number, { team: Team; controller: V0BotController }>();

  private clients = new Map<string, ClientSession>();
  private hostClientId: string | null = null;

  private activeCommanders: Record<Team, ActiveCommanderOverride | null> = {
    CT: null,
    T: null,
  };

  private lastTraces: Record<number, DecisionTrace> = {};
  private lastTeamSnapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot };
  private lastTrackedRound = -1;

  // Broadcast batching buffers across ticks between 32Hz sync frames
  private ticksSinceBroadcast = 0;
  private pendingAudioStimuli: SpatialAudioStimulus[] = [];
  private pendingTracers: ShotTracer[] = [];
  private pendingFlashes: FlashEffectEvent[] = [];
  private pendingExplosions: ExplosionEffectEvent[] = [];
  private seenFlashIds = new Set<number>();
  private seenExplosionIds = new Set<number>();

  // Fixed-timestep 64Hz loop scheduler
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private lastLoopNowMs = 0;
  private accumulatorMs = 0;

  constructor(roomId: string, initialConfig?: Partial<LanRoomConfig>) {
    this.roomId = roomId;
    const normalized = normalizeRoomConfig(DEFAULT_LAN_ROOM_CONFIG, initialConfig);
    const mapCheck = validateMapId(normalized.mapId);
    this.config = mapCheck.ok
      ? { ...normalized, mapId: mapCheck.mapId }
      : { ...normalized, mapId: DEFAULT_LAN_ROOM_CONFIG.mapId };
    this.engine = new SimulationEngine(toSimConfig(this.config));
    this.ctProfile = createTeamProfile(this.config.ctPreset, 'CT');
    this.tProfile = createTeamProfile(this.config.tPreset, 'T');
    this.orchestrator = new BotMatchOrchestrator({
      mapMeta: this.engine.mapMeta,
      ctProfile: this.ctProfile,
      tProfile: this.tProfile,
      seed: this.engine.config.seed,
      humanAgentIds: [],
    });
    this.lastTeamSnapshots = {
      CT: this.orchestrator.getTeamController('CT').getSnapshot(),
      T: this.orchestrator.getTeamController('T').getSnapshot(),
    };
    this.lastTrackedRound = this.engine.getWorldState().round;
  }

  public get clientCount(): number {
    return this.clients.size;
  }

  public getConfig(): LanRoomConfig {
    return { ...this.config };
  }

  public getMapDefinition(): MapDefinition {
    return this.engine.map.def;
  }

  public getMapMetadata(): MapMetadata {
    return this.engine.mapMeta;
  }

  public getSummary(): LanRoomSummary {
    const world = this.engine.getWorldState();
    let humanCount = 0;
    let spectatorCount = 0;
    for (const c of this.clients.values()) {
      if (c.team === 'SPECTATOR') {
        spectatorCount += 1;
      } else {
        humanCount += 1;
      }
    }
    const totalSeats = this.config.teamSize * 2;
    return {
      roomId: this.roomId,
      status: this.status,
      mode: this.config.mode,
      mapId: this.config.mapId,
      teamSize: this.config.teamSize,
      humanCount,
      spectatorCount,
      botCount: Math.max(0, totalSeats - humanCount),
      tick: world.tick,
      round: world.round,
      score: { CT: world.score.CT, T: world.score.T },
    };
  }

  public getState(): LanRoomState {
    const world = this.engine.getWorldState();
    const aliveByAgentId = new Map<number, boolean>();
    for (const a of world.agents) {
      aliveByAgentId.set(a.id, a.alive);
    }

    const buildTeamSeats = (team: Team): LanSeatSlot[] => {
      const preset = team === 'CT' ? this.config.ctPreset : this.config.tPreset;
      const slots: LanSeatSlot[] = [];
      for (let seatIndex = 0; seatIndex < this.config.teamSize; seatIndex++) {
        const agentId = seatToAgentId(team, seatIndex, this.config.teamSize);
        const occupant = this.findSeatOccupant(team, seatIndex);
        if (occupant) {
          slots.push({
            team,
            seatIndex,
            agentId,
            occupantKind: 'human',
            clientId: occupant.clientId,
            playerName: occupant.playerName,
            humanRole: occupant.humanRole,
            accessMode: occupant.accessMode,
            aiPreset: preset,
            alive: aliveByAgentId.get(agentId) ?? true,
          });
        } else {
          slots.push({
            team,
            seatIndex,
            agentId,
            occupantKind: 'bot',
            clientId: null,
            playerName: `${team}-${seatIndex + 1} [BOT ${preset}]`,
            humanRole: null,
            accessMode: null,
            aiPreset: preset,
            alive: aliveByAgentId.get(agentId) ?? true,
          });
        }
      }
      return slots;
    };

    const players: LanPlayerSummary[] = [];
    for (const c of this.clients.values()) {
      players.push(this.toPlayerSummary(c));
    }
    players.sort((a, b) => a.connectedAtMs - b.connectedAtMs);

    return {
      roomId: this.roomId,
      status: this.status,
      paused: this.paused,
      tick: world.tick,
      simTime: world.simTime,
      round: world.round,
      phase: world.phase,
      score: { CT: world.score.CT, T: world.score.T },
      config: { ...this.config },
      hostClientId: this.hostClientId,
      seats: {
        CT: buildTeamSeats('CT'),
        T: buildTeamSeats('T'),
      },
      players,
      activeCommanders: {
        CT: this.activeCommanders.CT ? { ...this.activeCommanders.CT } : null,
        T: this.activeCommanders.T ? { ...this.activeCommanders.T } : null,
      },
      availablePresets: PRESET_LIST.map((p) => p.id),
      availableMaps: listRegisteredBuiltinMapIds(),
      mapCatalog: BUILTIN_MAP_CATALOG,
    };
  }

  public addClient(
    transport: RoomClientTransport,
    options: JoinSeatOptions = {},
  ): { ok: true; selfPlayer: LanPlayerSummary } | { ok: false; code: string; message: string } {
    const clientId = transport.clientId;
    if (this.clients.has(clientId)) {
      return { ok: false, code: 'ALREADY_IN_ROOM', message: 'Client is already in this room.' };
    }

    const playerName = sanitizePlayerName(options.playerName, clientId);
    const humanRole: HumanRole = options.humanRole === 'commander' ? 'commander' : 'member';

    const assignment = this.resolveSeatAssignment(
      clientId,
      options.team,
      options.seatIndex,
      options.team === undefined,
    );
    if (!assignment.ok) {
      return assignment;
    }

    const accessMode = this.resolveAccessMode(assignment.team, options.accessMode);
    const session: ClientSession = {
      clientId,
      transport,
      playerName,
      team: assignment.team,
      seatIndex: assignment.seatIndex,
      agentId: assignment.agentId,
      humanRole,
      accessMode,
      connectedAtMs: Date.now(),
      heldInput: createIdleHeldInput(),
      pendingTurnYaw: 0,
      pendingTurnPitch: 0,
      pendingJump: false,
      pendingReload: false,
      pendingDropUtility: false,
      pendingScope: false,
      pendingEquipSlot: 0,
      pendingBuyItem: undefined,
      lastInputReceivedMs: 0,
      spectateAgentId: null,
      deadSinceTick: null,
    };

    this.clients.set(clientId, session);
    if (this.hostClientId === null) {
      this.hostClientId = clientId;
    }

    this.syncOrchestratorHumanIds();

    const selfPlayer = this.toPlayerSummary(session);
    const roomState = this.getState();

    // Send full room_joined handshake with map geometry & metadata to joining client
    transport.sendJson({
      type: 'room_joined',
      clientId,
      room: roomState,
      mapDef: this.engine.map.def,
      mapMeta: this.engine.mapMeta,
      selfPlayer,
    });

    // Notify everyone else of updated lobby/roster state
    this.broadcastRoomState(clientId);

    // If match is already live or paused mid-match, send an immediate snapshot to the joiner
    if (this.status === 'live' || this.status === 'paused') {
      this.sendTickFrameToClient(session, this.engine.getWorldState(), null);
      if (this.status === 'live' && !this.paused) {
        this.ensureLoopRunning();
      }
    }

    return { ok: true, selfPlayer };
  }

  public removeClient(clientId: string): boolean {
    const session = this.clients.get(clientId);
    if (!session) return false;

    const prevTeam = session.team;
    this.clients.delete(clientId);

    if (prevTeam === 'CT' || prevTeam === 'T') {
      const active = this.activeCommanders[prevTeam];
      if (active && active.commanderClientId === clientId) {
        this.activeCommanders[prevTeam] = null;
      }
    }

    if (this.hostClientId === clientId) {
      const next = this.clients.values().next();
      this.hostClientId = next.done ? null : next.value.clientId;
    }

    this.syncOrchestratorHumanIds();

    if (this.clients.size === 0) {
      this.stopLoop();
      if (this.status === 'live') {
        this.paused = true;
        this.status = 'paused';
      }
    } else {
      this.broadcastRoomState();
    }

    return true;
  }

  public configureRoom(
    partial: Partial<LanRoomConfig>,
  ): { ok: true } | { ok: false; code: string; message: string } {
    if (partial.ctPreset !== undefined && !isValidPreset(partial.ctPreset)) {
      return {
        ok: false,
        code: 'INVALID_PRESET',
        message: `Unknown CT preset "${String(partial.ctPreset)}".`,
      };
    }
    if (partial.tPreset !== undefined && !isValidPreset(partial.tPreset)) {
      return {
        ok: false,
        code: 'INVALID_PRESET',
        message: `Unknown T preset "${String(partial.tPreset)}".`,
      };
    }

    let validatedMapId: string | undefined;
    if (partial.mapId !== undefined) {
      const mapCheck = validateMapId(partial.mapId);
      if (!mapCheck.ok) {
        return mapCheck;
      }
      validatedMapId = mapCheck.mapId;
    }

    const prev = this.config;
    const next = normalizeRoomConfig(prev, {
      ...partial,
      ...(validatedMapId !== undefined ? { mapId: validatedMapId } : {}),
    });
    const requiresEngineReset =
      next.mode !== prev.mode ||
      next.mapId !== prev.mapId ||
      next.teamSize !== prev.teamSize ||
      next.seed !== prev.seed ||
      next.maxRounds !== prev.maxRounds ||
      next.roundTimeSeconds !== prev.roundTimeSeconds ||
      next.tdmScoreLimit !== prev.tdmScoreLimit ||
      next.tdmTimeLimitSeconds !== prev.tdmTimeLimitSeconds;
    const mapChanged = next.mapId !== prev.mapId;
    const presetsChanged = next.ctPreset !== prev.ctPreset || next.tPreset !== prev.tPreset;

    this.config = next;

    // Enforce player access mode fairness if allowPlayerGodMode toggled off
    if (!next.allowPlayerGodMode) {
      for (const client of this.clients.values()) {
        if (client.team !== 'SPECTATOR' && client.accessMode === 'god_structured') {
          client.accessMode = 'team_structured';
        }
      }
    }

    if (requiresEngineReset) {
      try {
        this.reconcileSeatsForTeamSize(next.teamSize);
        this.resetEngineAndOrchestrator(next.seed);
      } catch (err) {
        this.config = prev;
        return {
          ok: false,
          code: 'MAP_LOAD_FAILED',
          message: err instanceof Error ? err.message : `Failed to load map "${next.mapId}".`,
        };
      }
      if (this.status === 'match_end') {
        this.status = 'lobby';
        this.paused = false;
      }
      if (mapChanged) {
        this.broadcastMapDefinition();
      }
      this.broadcastRoomState(undefined, mapChanged);
      if (this.status === 'live' || this.status === 'paused') {
        this.broadcastTickFrames(this.engine.getWorldState());
      }
      return { ok: true };
    }

    if (presetsChanged) {
      this.ctProfile = createTeamProfile(this.config.ctPreset, 'CT');
      this.tProfile = createTeamProfile(this.config.tPreset, 'T');
      this.orchestrator.setProfiles(this.ctProfile, this.tProfile);
      for (const rec of this.fallbackBots.values()) {
        rec.controller.setProfile(rec.team === 'CT' ? this.ctProfile : this.tProfile);
      }
    }

    this.broadcastRoomState();
    return { ok: true };
  }

  public selectSeat(
    clientId: string,
    team: ClientTeamChoice,
    seatIndex?: number | 'auto',
    humanRole?: HumanRole,
    accessMode?: ObservationAccessMode,
    playerName?: string,
  ): { ok: true } | { ok: false; code: string; message: string } {
    const client = this.clients.get(clientId);
    if (!client) {
      return { ok: false, code: 'NOT_IN_ROOM', message: 'Client is not in this room.' };
    }

    if (team !== 'CT' && team !== 'T' && team !== 'SPECTATOR') {
      return { ok: false, code: 'INVALID_TEAM', message: 'Team must be CT, T, or SPECTATOR.' };
    }

    const assignment = this.resolveSeatAssignment(clientId, team, seatIndex, false);
    if (!assignment.ok) {
      return assignment;
    }

    const prevTeam = client.team;
    if ((prevTeam === 'CT' || prevTeam === 'T') && prevTeam !== assignment.team) {
      const active = this.activeCommanders[prevTeam];
      if (active && active.commanderClientId === clientId) {
        this.activeCommanders[prevTeam] = null;
      }
    }

    client.team = assignment.team;
    client.seatIndex = assignment.seatIndex;
    client.agentId = assignment.agentId;
    if (playerName !== undefined) {
      client.playerName = sanitizePlayerName(playerName, clientId);
    }
    if (humanRole === 'commander' || humanRole === 'member') {
      client.humanRole = humanRole;
    }
    client.accessMode = this.resolveAccessMode(
      assignment.team,
      accessMode ?? (prevTeam === assignment.team ? client.accessMode : undefined),
    );
    this.clearClientInput(client);

    this.syncOrchestratorHumanIds();
    this.broadcastRoomState();

    if (this.status === 'live' || this.status === 'paused') {
      this.sendTickFrameToClient(client, this.engine.getWorldState(), null);
    }
    return { ok: true };
  }

  public setHumanRole(
    clientId: string,
    humanRole: HumanRole,
  ): { ok: true } | { ok: false; code: string; message: string } {
    const client = this.clients.get(clientId);
    if (!client) {
      return { ok: false, code: 'NOT_IN_ROOM', message: 'Client is not in this room.' };
    }
    if (humanRole !== 'commander' && humanRole !== 'member') {
      return { ok: false, code: 'INVALID_ROLE', message: 'humanRole must be commander or member.' };
    }

    if (
      client.humanRole === 'commander' &&
      humanRole === 'member' &&
      (client.team === 'CT' || client.team === 'T')
    ) {
      const active = this.activeCommanders[client.team];
      if (active && active.commanderClientId === clientId) {
        this.activeCommanders[client.team] = null;
      }
    }

    client.humanRole = humanRole;
    this.broadcastRoomState();
    return { ok: true };
  }

  public setAccessMode(
    clientId: string,
    accessMode: ObservationAccessMode,
  ): { ok: true } | { ok: false; code: string; message: string } {
    const client = this.clients.get(clientId);
    if (!client) {
      return { ok: false, code: 'NOT_IN_ROOM', message: 'Client is not in this room.' };
    }
    if (!isValidAccessMode(accessMode)) {
      return {
        ok: false,
        code: 'INVALID_ACCESS_MODE',
        message: 'accessMode must be god_structured, team_structured, or multimodal_nonintrusive.',
      };
    }

    if (
      accessMode === 'god_structured' &&
      client.team !== 'SPECTATOR' &&
      !this.config.allowPlayerGodMode
    ) {
      return {
        ok: false,
        code: 'FAIRNESS_RESTRICTED',
        message:
          'Active CT/T players must use team_structured or multimodal_nonintrusive unless allowPlayerGodMode is enabled.',
      };
    }

    client.accessMode = accessMode;
    this.broadcastRoomState();
    if (this.status === 'live' || this.status === 'paused') {
      this.sendTickFrameToClient(client, this.engine.getWorldState(), null);
    }
    return { ok: true };
  }

  public startMatch(): { ok: true } {
    if (this.status === 'match_end') {
      this.resetEngineAndOrchestrator(this.config.seed);
    }
    this.status = 'live';
    this.paused = false;
    this.broadcastRoomState();
    this.broadcastTickFrames(this.engine.getWorldState());
    this.ensureLoopRunning();
    return { ok: true };
  }

  public setPaused(paused: boolean): { ok: true } {
    this.paused = Boolean(paused);
    if (this.status === 'live' && this.paused) {
      this.status = 'paused';
      this.stopLoop();
    } else if (this.status === 'paused' && !this.paused) {
      this.status = 'live';
      this.ensureLoopRunning();
    }
    this.broadcastRoomState();
    return { ok: true };
  }

  public setTimeScale(timeScale: number): { ok: true } {
    this.config = normalizeRoomConfig(this.config, { timeScale });
    this.broadcastRoomState();
    return { ok: true };
  }

  public stepTicks(steps = 1): { ok: true; tick: number } {
    const count = clamp(Math.floor(Number.isFinite(steps) ? steps : 1), 1, 64);
    if (this.status === 'lobby') {
      this.status = 'paused';
      this.paused = true;
      this.broadcastRoomState();
    }

    for (let i = 0; i < count; i++) {
      const ended = this.stepSimulationOneTick(true);
      if (ended) break;
    }

    return { ok: true, tick: this.engine.getWorldState().tick };
  }

  public resetMatch(
    seed?: number,
    configOverride?: Partial<LanRoomConfig>,
  ): { ok: true } | { ok: false; code: string; message: string } {
    let validatedMapId: string | undefined;
    if (configOverride) {
      if (configOverride.ctPreset !== undefined && !isValidPreset(configOverride.ctPreset)) {
        return {
          ok: false,
          code: 'INVALID_PRESET',
          message: `Unknown CT preset "${String(configOverride.ctPreset)}".`,
        };
      }
      if (configOverride.tPreset !== undefined && !isValidPreset(configOverride.tPreset)) {
        return {
          ok: false,
          code: 'INVALID_PRESET',
          message: `Unknown T preset "${String(configOverride.tPreset)}".`,
        };
      }
      if (configOverride.mapId !== undefined) {
        const mapCheck = validateMapId(configOverride.mapId);
        if (!mapCheck.ok) {
          return mapCheck;
        }
        validatedMapId = mapCheck.mapId;
      }
    }

    const prevCfg = this.config;
    const prevMapId = prevCfg.mapId;
    const nextCfg = normalizeRoomConfig(prevCfg, {
      ...(configOverride ?? {}),
      ...(validatedMapId !== undefined ? { mapId: validatedMapId } : {}),
      ...(seed !== undefined ? { seed } : {}),
    });
    const mapChanged = nextCfg.mapId !== prevMapId;
    this.config = nextCfg;
    try {
      this.reconcileSeatsForTeamSize(this.config.teamSize);
      this.resetEngineAndOrchestrator(this.config.seed);
    } catch (err) {
      this.config = prevCfg;
      return {
        ok: false,
        code: 'MAP_LOAD_FAILED',
        message: err instanceof Error ? err.message : `Failed to load map "${nextCfg.mapId}".`,
      };
    }

    if (this.status === 'match_end') {
      this.status = 'live';
      this.paused = false;
    }

    if (mapChanged) {
      this.broadcastMapDefinition();
    }
    this.broadcastRoomState(undefined, mapChanged);
    this.broadcastTickFrames(this.engine.getWorldState());

    if (this.status === 'live' && !this.paused && this.clients.size > 0) {
      this.ensureLoopRunning();
    }

    return { ok: true };
  }

  public handlePlayerInput(
    clientId: string,
    rawAction: Partial<AgentAction>,
    seq?: number,
  ): { ok: true } | { ok: false; code: string; message: string } {
    const client = this.clients.get(clientId);
    if (!client) {
      return { ok: false, code: 'NOT_IN_ROOM', message: 'Client is not in this room.' };
    }
    if (client.agentId === null || client.team === 'SPECTATOR') {
      return {
        ok: false,
        code: 'SPECTATOR_NO_INPUT',
        message: 'Spectators cannot submit AgentAction inputs.',
      };
    }

    if (rawAction.moveForward !== undefined && Number.isFinite(rawAction.moveForward)) {
      client.heldInput.moveForward = clamp(rawAction.moveForward, -1, 1);
    }
    if (rawAction.moveRight !== undefined && Number.isFinite(rawAction.moveRight)) {
      client.heldInput.moveRight = clamp(rawAction.moveRight, -1, 1);
    }
    if (rawAction.walk !== undefined) {
      client.heldInput.walk = Boolean(rawAction.walk);
    }
    if (rawAction.crouch !== undefined) {
      client.heldInput.crouch = Boolean(rawAction.crouch);
    }
    if (rawAction.fire !== undefined) {
      client.heldInput.fire = Boolean(rawAction.fire);
    }
    if (rawAction.interact !== undefined) {
      client.heldInput.interact = Boolean(rawAction.interact);
    }

    // Accumulate angular deltas across bursts; zeroed once consumed by a sim tick
    if (rawAction.turnYaw !== undefined && Number.isFinite(rawAction.turnYaw)) {
      client.pendingTurnYaw += rawAction.turnYaw;
    }
    if (rawAction.turnPitch !== undefined && Number.isFinite(rawAction.turnPitch)) {
      client.pendingTurnPitch += rawAction.turnPitch;
    }

    // Latch one-shot impulse actions until next sim tick
    if (rawAction.jump) {
      client.pendingJump = true;
    }
    if (rawAction.reload) {
      client.pendingReload = true;
    }
    if (rawAction.dropUtility) {
      client.pendingDropUtility = true;
    }
    if (rawAction.scope) {
      client.pendingScope = true;
    }
    if (isBuyItemId(rawAction.buyItem)) {
      client.pendingBuyItem = rawAction.buyItem;
    }
    if (
      rawAction.equipSlot === 1 ||
      rawAction.equipSlot === 2 ||
      rawAction.equipSlot === 3 ||
      rawAction.equipSlot === 4 ||
      rawAction.equipSlot === 5 ||
      rawAction.equipSlot === 6 ||
      rawAction.equipSlot === 7
    ) {
      client.pendingEquipSlot = rawAction.equipSlot;
    }

    client.lastInputReceivedMs = Date.now();
    if (seq !== undefined && Number.isFinite(seq)) {
      client.lastInputSeq = seq;
    }

    return { ok: true };
  }

  public handleCommanderOrder(
    clientId: string,
    rawOrder: HumanCommanderOrder,
  ): { ok: true; callout: CommanderCalloutPayload } | { ok: false; code: string; message: string } {
    const client = this.clients.get(clientId);
    if (!client) {
      return { ok: false, code: 'NOT_IN_ROOM', message: 'Client is not in this room.' };
    }
    if (client.team !== 'CT' && client.team !== 'T') {
      return {
        ok: false,
        code: 'COMMANDER_REQUIRES_TEAM',
        message: 'Spectators cannot issue team commander orders.',
      };
    }
    if (client.humanRole !== 'commander') {
      return {
        ok: false,
        code: 'NOT_COMMANDER',
        message: 'Switch humanRole to "commander" before issuing commander_order.',
      };
    }
    if (!rawOrder || !isHumanCommanderOrderKind(rawOrder.kind)) {
      return {
        ok: false,
        code: 'INVALID_COMMANDER_ORDER',
        message: `Unknown HumanCommanderOrder kind "${String(rawOrder?.kind)}".`,
      };
    }

    const world = this.engine.getWorldState();
    const cleanOrder: HumanCommanderOrder = {
      kind: rawOrder.kind,
      ...(typeof rawOrder.note === 'string' && rawOrder.note.trim().length > 0
        ? { note: rawOrder.note.trim().slice(0, 120) }
        : {}),
      ...(rawOrder.targetZone ? { targetZone: rawOrder.targetZone } : {}),
    };

    const team = client.team;
    const label = HUMAN_COMMANDER_ORDER_LABELS[cleanOrder.kind];

    if (cleanOrder.kind === 'auto_igl') {
      this.activeCommanders[team] = null;
    } else {
      this.activeCommanders[team] = {
        team,
        order: cleanOrder,
        commanderClientId: client.clientId,
        commanderName: client.playerName,
        commanderAgentId: client.agentId,
        issuedAtTick: world.tick,
        issuedAtSimTime: world.simTime,
        round: world.round,
        label,
      };
    }

    const callout: CommanderCalloutPayload = {
      team,
      order: cleanOrder,
      commanderClientId: client.clientId,
      commanderName: client.playerName,
      commanderAgentId: client.agentId,
      tick: world.tick,
      simTime: world.simTime,
      label,
      summary: summarizeCommanderOrder(team, cleanOrder, client.playerName),
    };

    // Broadcast callout ONLY to teammates on the commander's team + god_structured spectators!
    const serializedCallout = JSON.stringify({
      type: 'commander_callout',
      callout,
    } satisfies ServerToClientMessage);

    for (const recipient of this.clients.values()) {
      if (!recipient.transport.isOpen()) continue;
      if (recipient.team === team || recipient.accessMode === 'god_structured') {
        recipient.transport.sendRaw(serializedCallout);
      }
    }

    this.broadcastRoomState();
    return { ok: true, callout };
  }

  public dispose(): void {
    this.stopLoop();
    this.clients.clear();
  }

  // ==================== INTERNAL SIMULATION LOOP ====================

  private ensureLoopRunning(): void {
    if (this.loopTimer !== null) return;
    this.lastLoopNowMs = performance.now();
    this.accumulatorMs = 0;

    this.loopTimer = setInterval(() => {
      if (this.status !== 'live' || this.paused || this.clients.size === 0) {
        this.lastLoopNowMs = performance.now();
        this.accumulatorMs = 0;
        return;
      }

      const nowMs = performance.now();
      const rawElapsed = Math.max(0, nowMs - this.lastLoopNowMs);
      this.lastLoopNowMs = nowMs;

      const clampedElapsed = Math.min(rawElapsed, MAX_ACCUM_ELAPSED_MS);
      const timeScale = this.config.timeScale;
      const tickDurationMs = 1000 / TICK_RATE;
      this.accumulatorMs += clampedElapsed * timeScale;

      const maxStepsPerSlice = Math.max(4, Math.ceil(timeScale * 4));
      let stepped = 0;

      while (this.accumulatorMs >= tickDurationMs && stepped < maxStepsPerSlice) {
        this.accumulatorMs -= tickDurationMs;
        stepped += 1;
        const ended = this.stepSimulationOneTick(false);
        if (ended) {
          this.accumulatorMs = 0;
          break;
        }
      }
    }, LOOP_SLICE_MS);
  }

  private stopLoop(): void {
    if (this.loopTimer !== null) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    this.accumulatorMs = 0;
  }

  private stepSimulationOneTick(forceBroadcast: boolean): boolean {
    const worldBefore = this.engine.getWorldState();
    if (worldBefore.phase === 'match_end') {
      this.status = 'match_end';
      this.paused = false;
      this.stopLoop();
      this.broadcastRoomState();
      return true;
    }

    // Clear previous round's tactical overrides cleanly on round transition
    if (this.lastTrackedRound !== -1 && worldBefore.round !== this.lastTrackedRound) {
      this.activeCommanders.CT = null;
      this.activeCommanders.T = null;
      this.lastTrackedRound = worldBefore.round;
    } else if (this.lastTrackedRound === -1) {
      this.lastTrackedRound = worldBefore.round;
    }

    const agentIds = this.engine.getAgentIds();
    const observationsByAgentId = new Map<number, TeamStructuredObservation>();
    const ctObs: TeamStructuredObservation[] = [];
    const tObs: TeamStructuredObservation[] = [];

    for (let i = 0; i < agentIds.length; i++) {
      const id = agentIds[i]!;
      const obs = this.engine.getTeamStructuredObservation(id);
      observationsByAgentId.set(id, obs);
      if (obs.self.team === 'CT') {
        ctObs.push(obs);
      } else {
        tObs.push(obs);
      }
    }

    const realHumanSet = this.getHumanAgentIdSet();
    const realHumanIds = Array.from(realHumanSet);

    // Mask bot IDs on commander-overridden teams so orchestrator updates team AI
    // memory/assessments without executing stale un-overridden bot decisions.
    const maskedHumanIds = [...realHumanIds];
    const overrideCT =
      this.activeCommanders.CT && this.activeCommanders.CT.order.kind !== 'auto_igl'
        ? this.activeCommanders.CT
        : null;
    const overrideT =
      this.activeCommanders.T && this.activeCommanders.T.order.kind !== 'auto_igl'
        ? this.activeCommanders.T
        : null;

    if (overrideCT) {
      for (const obs of ctObs) {
        if (!realHumanSet.has(obs.self.id)) {
          maskedHumanIds.push(obs.self.id);
        }
      }
    }
    if (overrideT) {
      for (const obs of tObs) {
        if (!realHumanSet.has(obs.self.id)) {
          maskedHumanIds.push(obs.self.id);
        }
      }
    }

    this.orchestrator.setHumanAgentIds(maskedHumanIds);
    const botStep = this.orchestrator.stepBots(observationsByAgentId);
    this.orchestrator.setHumanAgentIds(realHumanIds);

    const actions: Record<number, AgentAction> = { ...botStep.actions };
    const traces: Record<number, DecisionTrace> = { ...botStep.traces };
    const teamSnapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot } = {
      CT: botStep.teamSnapshots.CT,
      T: botStep.teamSnapshots.T,
    };

    // Apply Human Commander tactical overrides strictly per-team (zero cross-team leaks)
    if (overrideCT && ctObs.length > 0) {
      this.runOverriddenTeamBots(
        'CT',
        overrideCT,
        ctObs,
        realHumanSet,
        teamSnapshots,
        actions,
        traces,
        worldBefore.tick,
      );
    }
    if (overrideT && tObs.length > 0) {
      this.runOverriddenTeamBots(
        'T',
        overrideT,
        tObs,
        realHumanSet,
        teamSnapshots,
        actions,
        traces,
        worldBefore.tick,
      );
    }

    // Consume live human AgentAction inputs for all seated human players
    const nowMs = Date.now();
    for (const client of this.clients.values()) {
      if (client.agentId === null || (client.team !== 'CT' && client.team !== 'T')) {
        continue;
      }
      const obs = observationsByAgentId.get(client.agentId);
      if (!obs) continue;

      actions[client.agentId] = this.consumeHumanAction(client, nowMs);

      const teamSnap = client.team === 'CT' ? teamSnapshots.CT : teamSnapshots.T;
      const assigned = teamSnap.assignments.find((a) => a.agentId === client.agentId);
      const roleLabel = client.humanRole === 'commander' ? 'Human Commander' : 'Human Member';

      traces[client.agentId] = {
        tick: obs.tick + 1,
        agentId: client.agentId,
        team: client.team,
        role: assigned?.role ?? 'entry',
        planName: teamSnap.plan.name,
        activeBehavior: client.humanRole === 'commander' ? 'human_commander' : 'human_member',
        targetZone: assigned?.targetZone ?? obs.self.zoneId,
        targetPos: assigned ? cloneVec3(assigned.targetPos) : cloneVec3(obs.self.pos),
        visibleEnemyCount: obs.visibleEnemies.length,
        heardSoundCount: obs.heardSounds.length,
        beliefCount: 0,
        reason: `${roleLabel} (${client.playerName}) direct FPS control`,
      };
    }

    const stepResult = this.engine.step(actions, traces);
    this.lastTraces = traces;
    this.lastTeamSnapshots = teamSnapshots;

    // Accumulate transient audio & FX across ticks between network broadcasts
    for (let i = 0; i < stepResult.audioStimuli.length; i++) {
      this.pendingAudioStimuli.push(stepResult.audioStimuli[i]!);
    }

    const worldAfter = this.engine.getWorldState();
    this.collectNewTransientFx(worldAfter);

    this.ticksSinceBroadcast += 1;

    const roundOrPhaseChanged =
      worldAfter.round !== worldBefore.round || worldAfter.phase !== worldBefore.phase;
    const killFeedChanged = worldAfter.killFeed.length !== worldBefore.killFeed.length;
    const shouldBroadcast =
      forceBroadcast ||
      worldAfter.tick === 1 ||
      roundOrPhaseChanged ||
      killFeedChanged ||
      this.ticksSinceBroadcast >= this.config.broadcastIntervalTicks;

    if (worldAfter.phase === 'match_end') {
      this.status = 'match_end';
      this.paused = false;
      this.stopLoop();
      this.broadcastTickFrames(worldAfter);
      this.broadcastRoomState();
      return true;
    }

    if (shouldBroadcast) {
      this.broadcastTickFrames(worldAfter);
    }
    if (roundOrPhaseChanged) {
      this.broadcastRoomState();
    }

    return false;
  }

  private runOverriddenTeamBots(
    team: Team,
    override: ActiveCommanderOverride,
    teamObs: TeamStructuredObservation[],
    realHumanSet: ReadonlySet<number>,
    teamSnapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot },
    actions: Record<number, AgentAction>,
    traces: Record<number, DecisionTrace>,
    tick: number,
  ): void {
    const baseSnap = team === 'CT' ? teamSnapshots.CT : teamSnapshots.T;
    const overrideRes = buildHumanCommanderOverride(
      team,
      override,
      teamObs,
      baseSnap,
      this.engine.mapMeta,
      tick,
    );
    const assignmentById = new Map(overrideRes.assignments.map((a) => [a.agentId, a]));
    const emittedEvents = [];

    for (const obs of teamObs) {
      const id = obs.self.id;
      if (realHumanSet.has(id)) continue;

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

    if (emittedEvents.length > 0) {
      this.orchestrator
        .getTeamController(team)
        .updateMemory(emittedEvents, teamObs[0]!.tick, teamObs[0]!.simTime);
    }

    teamSnapshots[team] = overrideRes.snapshot;
  }

  private getOrCreateFallbackBot(agentId: number, team: Team): V0BotController {
    const existing = this.fallbackBots.get(agentId);
    if (existing && existing.team === team) {
      return existing.controller;
    }
    const profile = team === 'CT' ? this.ctProfile : this.tProfile;
    const botSeed = hashSeed(this.config.seed, team === 'CT' ? 3001 : 4002, agentId);
    const controller = new V0BotController(agentId, profile, botSeed);
    this.fallbackBots.set(agentId, { team, controller });
    return controller;
  }

  private collectNewTransientFx(world: WorldState): void {
    for (const tracer of world.recentTracers) {
      if (tracer.tick === world.tick) {
        this.pendingTracers.push({
          ...tracer,
          from: cloneVec3(tracer.from),
          to: cloneVec3(tracer.to),
        });
      }
    }
    for (const flash of world.recentFlashes) {
      if (!this.seenFlashIds.has(flash.id)) {
        this.seenFlashIds.add(flash.id);
        this.pendingFlashes.push({ ...flash, pos: cloneVec3(flash.pos) });
      }
    }
    for (const exp of world.recentExplosions) {
      if (!this.seenExplosionIds.has(exp.id)) {
        this.seenExplosionIds.add(exp.id);
        this.pendingExplosions.push({ ...exp, pos: cloneVec3(exp.pos) });
      }
    }
  }

  private clearBroadcastBuffers(): void {
    this.ticksSinceBroadcast = 0;
    this.pendingAudioStimuli = [];
    this.pendingTracers = [];
    this.pendingFlashes = [];
    this.pendingExplosions = [];
    if (this.seenFlashIds.size > 256) {
      this.seenFlashIds.clear();
    }
    if (this.seenExplosionIds.size > 256) {
      this.seenExplosionIds.clear();
    }
  }

  // ==================== FILTERED BROADCASTS ====================

  private broadcastMapDefinition(excludeClientId?: string): void {
    if (this.clients.size === 0) return;
    const msg: ServerToClientMessage = {
      type: 'map_definition',
      roomId: this.roomId,
      mapId: this.engine.map.def.id,
      mapDef: this.engine.map.def,
      mapMeta: this.engine.mapMeta,
    };
    const serialized = JSON.stringify(msg);
    for (const client of this.clients.values()) {
      if (excludeClientId && client.clientId === excludeClientId) continue;
      if (!client.transport.isOpen()) continue;
      client.transport.sendRaw(serialized);
    }
  }

  private broadcastRoomState(excludeClientId?: string, includeMap = false): void {
    if (this.clients.size === 0) return;
    const msg: ServerToClientMessage = {
      type: 'room_state',
      room: this.getState(),
      ...(includeMap
        ? {
            mapDef: this.engine.map.def,
            mapMeta: this.engine.mapMeta,
          }
        : {}),
    };
    const serialized = JSON.stringify(msg);
    for (const client of this.clients.values()) {
      if (excludeClientId && client.clientId === excludeClientId) continue;
      if (!client.transport.isOpen()) continue;
      client.transport.sendRaw(serialized);
    }
  }

  /**
   * Cycles a dead player's first-person spectator target strictly among ALIVE teammates on their own team.
   * Never exposes opponent POV (100% Fog-of-War fair).
   */
  public cycleSpectateTeammate(clientId: string, direction: 1 | -1): void {
    const client = this.clients.get(clientId);
    if (!client || client.agentId === null || client.team === 'SPECTATOR') return;
    const world = this.engine.getWorldState();
    const ownAgent = world.agents.find((a) => a.id === client.agentId);
    if (!ownAgent || ownAgent.alive) {
      client.spectateAgentId = null;
      client.deadSinceTick = null;
      return;
    }

    const aliveMates = world.agents
      .filter((a) => a.team === ownAgent.team && a.alive && a.id !== ownAgent.id)
      .sort((a, b) => a.id - b.id);
    if (aliveMates.length === 0) {
      client.spectateAgentId = null;
      return;
    }

    // Immediate switch (bypass remaining death-cam beat when player manually clicks)
    client.deadSinceTick = -9999;
    const curIdx = aliveMates.findIndex((a) => a.id === client.spectateAgentId);
    const nextIdx =
      curIdx < 0
        ? direction > 0
          ? 0
          : aliveMates.length - 1
        : (curIdx + direction + aliveMates.length) % aliveMates.length;
    client.spectateAgentId = aliveMates[nextIdx]!.id;
  }

  private broadcastTickFrames(world: WorldState): void {
    if (this.clients.size === 0) {
      this.clearBroadcastBuffers();
      return;
    }

    // Lazily build GodStructuredObservation ONCE only if at least one god_structured client is present
    let cachedGodObs: GodStructuredObservation | null = null;
    for (const client of this.clients.values()) {
      if (client.accessMode === 'god_structured') {
        cachedGodObs = this.engine.getGodObservation(this.lastTraces);
        break;
      }
    }

    for (const client of this.clients.values()) {
      this.sendTickFrameToClient(client, world, cachedGodObs);
    }

    this.clearBroadcastBuffers();
  }

  private sendTickFrameToClient(
    client: ClientSession,
    world: WorldState,
    cachedGodObs: GodStructuredObservation | null,
  ): void {
    if (!client.transport.isOpen()) return;
    if (client.transport.bufferedAmount() > BACKPRESSURE_LIMIT_BYTES) {
      return;
    }

    if (client.accessMode === 'god_structured') {
      const godObs = cachedGodObs ?? this.engine.getGodObservation(this.lastTraces);
      const frame: TickFrameMessage = {
        type: 'tick_frame',
        roomId: this.roomId,
        tick: world.tick,
        simTime: world.simTime,
        paused: this.paused,
        timeScale: this.config.timeScale,
        lastProcessedInputSeq: client.lastProcessedInputSeq,
        accessMode: 'god_structured',
        controlledAgentId: client.agentId,
        humanRole: client.humanRole,
        audioStimuli: this.pendingAudioStimuli,
        godObs,
        teamSnapshots: this.lastTeamSnapshots,
      };
      client.transport.sendJson(frame);
      return;
    }

    // Strictly fair observation path for `team_structured` & `multimodal_nonintrusive`
    const allIds = this.engine.getAgentIds();
    const focalAgentId =
      client.agentId !== null && allIds.includes(client.agentId)
        ? client.agentId
        : (allIds[0] ?? 0);

    // CS2-style fair teammate death-spectating:
    // When the player's own seat is dead, linger ~0.85s (54 ticks) on death-cam then auto-switch
    // to an alive teammate's 1P POV (and failover cleanly if that teammate dies).
    const ownWorldAgent = world.agents.find((a) => a.id === focalAgentId);
    const selfAlive = Boolean(ownWorldAgent?.alive);
    let viewAgentId = focalAgentId;
    if (ownWorldAgent) {
      if (ownWorldAgent.alive) {
        client.spectateAgentId = null;
        client.deadSinceTick = null;
      } else {
        if (client.deadSinceTick === null) {
          client.deadSinceTick = world.tick;
        }
        const aliveMates = world.agents
          .filter((a) => a.team === ownWorldAgent.team && a.alive && a.id !== ownWorldAgent.id)
          .sort((a, b) => a.id - b.id);

        if (aliveMates.length === 0) {
          client.spectateAgentId = null;
        } else {
          const currentValid =
            client.spectateAgentId !== null &&
            aliveMates.some((m) => m.id === client.spectateAgentId);
          if (!currentValid) {
            const ticksDead = world.tick - client.deadSinceTick;
            // Immediately failover if previously spectating a teammate who just died, or after 0.85s beat
            if (client.spectateAgentId !== null || ticksDead >= 54) {
              client.spectateAgentId = aliveMates[0]!.id;
            }
          }
          if (client.spectateAgentId !== null) {
            viewAgentId = client.spectateAgentId;
          }
        }
      }
    }

    const teamObs = this.engine.getTeamStructuredObservation(viewAgentId);
    const ownTeam = ownWorldAgent?.team ?? teamObs.self.team;
    const ownTeamSnapshot = this.lastTeamSnapshots[ownTeam];
    const activeCommanderOrder = this.activeCommanders[ownTeam];

    const iglOrderForHuman: IglOrderForHuman | null =
      client.humanRole === 'member' && selfAlive
        ? buildIglOrderForHuman(
            focalAgentId,
            ownTeam,
            ownTeamSnapshot,
            activeCommanderOrder,
            world.tick,
          )
        : null;

    const fairAudio = this.filterAudioStimuliForPlayer(teamObs, this.pendingAudioStimuli);
    const visualSnapshot = this.buildFairVisualSnapshot(
      client.accessMode,
      world,
      teamObs,
    );

    const frame: TickFrameMessage = {
      type: 'tick_frame',
      roomId: this.roomId,
      tick: world.tick,
      simTime: world.simTime,
      paused: this.paused,
      timeScale: this.config.timeScale,
      lastProcessedInputSeq: client.lastProcessedInputSeq,
      accessMode: client.accessMode,
      controlledAgentId: client.agentId,
      spectatingAgentId: viewAgentId !== focalAgentId ? viewAgentId : null,
      selfAlive,
      humanRole: client.humanRole,
      audioStimuli: fairAudio,
      teamObs,
      ownTeamSnapshot,
      iglOrderForHuman,
      activeCommanderOrder,
      visualSnapshot,
    };
    client.transport.sendJson(frame);
  }

  private filterAudioStimuliForPlayer(
    teamObs: TeamStructuredObservation,
    stimuli: readonly SpatialAudioStimulus[],
  ): SpatialAudioStimulus[] {
    if (stimuli.length === 0) return [];
    const listenerPos = teamObs.self.pos;
    const out: SpatialAudioStimulus[] = [];
    for (let i = 0; i < stimuli.length; i++) {
      const s = stimuli[i]!;
      if (s.kind === 'plant_complete') {
        out.push(s);
        continue;
      }
      const maxD = Math.max(1, s.maxDistance * 1.05);
      if (dist3DSq(listenerPos, s.worldPos) <= maxD * maxD) {
        out.push(s);
      }
    }
    return out;
  }

  private buildFairVisualSnapshot(
    accessMode: 'team_structured' | 'multimodal_nonintrusive',
    world: WorldState,
    teamObs: TeamStructuredObservation,
  ): FairVisualSnapshot {
    const worldAgentById = new Map<number, AgentState>();
    for (const a of world.agents) {
      worldAgentById.set(a.id, a);
    }

    const selfWorld = worldAgentById.get(teamObs.self.id);
    const selfState: FairSelfRenderState = {
      id: teamObs.self.id,
      name: teamObs.self.name,
      team: teamObs.self.team,
      alive: teamObs.self.alive,
      pos: cloneVec3(teamObs.self.pos),
      vel: cloneVec3(teamObs.self.vel),
      yaw: teamObs.self.yaw,
      pitch: teamObs.self.pitch,
      crouched: teamObs.self.crouched,
      walking: teamObs.self.walking,
      grounded: teamObs.self.grounded,
      hp: teamObs.self.hp,
      armor: teamObs.self.armor,
      activeSlot: teamObs.self.activeSlot,
      activeWeapon: teamObs.self.activeWeapon,
      scopeLevel: teamObs.self.scopeLevel,
      ammo: teamObs.self.ammo,
      reserve: teamObs.self.reserve,
      reloading: teamObs.self.reloading,
      reloadLeft: teamObs.self.reloadLeft,
      smokes: teamObs.self.smokes,
      flashes: teamObs.self.flashes,
      molotovs: teamObs.self.molotovs,
      hes: teamObs.self.hes,
      flashBlindness: teamObs.self.flashBlindness,
      inSmoke: teamObs.self.inSmoke,
      hasBomb: teamObs.self.hasBomb,
      hasDefuseKit: teamObs.self.hasDefuseKit,
      kills: selfWorld?.kills ?? 0,
      assists: selfWorld?.assists ?? 0,
      deaths: selfWorld?.deaths ?? 0,
      damageDealt: selfWorld?.damageDealt ?? 0,
      lastShotTick: selfWorld?.lastShotTick ?? -1000,
      spreadCurrent: teamObs.self.spreadCurrent,
      zoneId: teamObs.self.zoneId,
    };

    const ownTeamIds = new Set<number>([teamObs.self.id]);
    const teammates: FairVisibleActorRenderState[] = [];
    for (const mate of teamObs.teammates) {
      ownTeamIds.add(mate.id);
      if (!mate.alive || mate.id === teamObs.self.id) continue;
      const wMate = worldAgentById.get(mate.id);
      teammates.push({
        id: mate.id,
        name: mate.name,
        team: teamObs.self.team,
        alive: true,
        pos: cloneVec3(mate.pos),
        vel: wMate ? cloneVec3(wMate.vel) : { x: 0, y: 0, z: 0 },
        yaw: mate.yaw,
        pitch: wMate?.pitch ?? 0,
        crouched: wMate?.crouched ?? false,
        activeSlot: wMate?.activeSlot ?? 1,
        activeWeapon: wMate?.activeWeapon ?? (teamObs.self.team === 'CT' ? 'm4a1' : 'ak47'),
        hasBomb: mate.hasBomb,
        hp: mate.hp,
        lastShotTick: wMate?.lastShotTick,
      });
    }

    // STRICT FAIRNESS: ONLY directly visible enemies from teamObs.visibleEnemies!
    const enemyTeam: Team = teamObs.self.team === 'CT' ? 'T' : 'CT';
    const visibleEnemyIds = new Set<number>();
    const visibleEnemies: FairVisibleActorRenderState[] = [];
    for (const enemy of teamObs.visibleEnemies) {
      visibleEnemyIds.add(enemy.id);
      const wEnemy = worldAgentById.get(enemy.id);
      visibleEnemies.push({
        id: enemy.id,
        name: wEnemy?.name ?? `${enemyTeam}-${enemy.id}`,
        team: enemyTeam,
        alive: true,
        pos: cloneVec3(enemy.pos),
        vel: cloneVec3(enemy.vel),
        yaw: wEnemy?.yaw ?? 0,
        pitch: wEnemy?.pitch ?? 0,
        crouched: enemy.crouched,
        activeSlot: wEnemy?.activeSlot ?? 1,
        activeWeapon: enemy.weapon,
        hasBomb: wEnemy?.hasBomb ?? false,
        lastShotTick: wEnemy?.lastShotTick,
      });
    }

    const visibleSmokeIds = new Set(teamObs.visibleSmokes.map((s) => s.id));
    const smokes: SmokeCloud[] = world.smokes
      .filter((s) => visibleSmokeIds.has(s.id))
      .map((s) => ({ ...s, pos: cloneVec3(s.pos) }));

    const visibleFireIds = new Set(teamObs.visibleFires.map((f) => f.id));
    const fires: FireZone[] = world.fires
      .filter((f) => visibleFireIds.has(f.id))
      .map((f) => ({ ...f, pos: cloneVec3(f.pos) }));

    const visibleDropIds = new Set(teamObs.visibleDroppedUtilities.map((d) => d.id));
    const droppedUtilities: DroppedUtility[] = world.droppedUtilities
      .filter((d) => visibleDropIds.has(d.id))
      .map((d) => ({ ...d, pos: cloneVec3(d.pos) }));

    const eyePos = getEyePos(teamObs.self.pos, teamObs.self.crouched);
    const projectiles: ThrownProjectile[] = world.projectiles
      .filter(
        (p) =>
          p.team === teamObs.self.team ||
          (teamObs.self.alive && this.engine.map.hasLineOfSight(eyePos, p.pos, world.smokes)),
      )
      .map((p) => ({ ...p, pos: cloneVec3(p.pos), vel: cloneVec3(p.vel) }));

    const recentTracers: ShotTracer[] = this.pendingTracers.filter((tr) => {
      if (ownTeamIds.has(tr.shooterId) || visibleEnemyIds.has(tr.shooterId)) {
        return true;
      }
      if (accessMode === 'multimodal_nonintrusive' && teamObs.self.alive) {
        return this.engine.map.hasLineOfSight(eyePos, tr.to, world.smokes);
      }
      return false;
    });

    const recentFlashes: FlashEffectEvent[] = this.pendingFlashes.filter(
      (f) =>
        distanceXZ(teamObs.self.pos, f.pos) <= 14 ||
        (teamObs.self.alive && this.engine.map.hasLineOfSight(eyePos, f.pos, world.smokes)),
    );

    const recentExplosions: ExplosionEffectEvent[] = this.pendingExplosions.filter(
      (e) =>
        distanceXZ(teamObs.self.pos, e.pos) <= 16 ||
        (teamObs.self.alive && this.engine.map.hasLineOfSight(eyePos, e.pos, world.smokes)),
    );

    // Public CS2 match scoreboard & alive counts (strictly fair: enemy hp/weapon/bomb omitted!)
    const aliveCounts: TeamAliveCounts = { CT: 0, T: 0, ctTotal: 0, tTotal: 0 };
    const scoreboard: ScoreboardPlayerEntry[] = [];
    for (const a of world.agents) {
      if (a.team === 'CT') {
        aliveCounts.ctTotal += 1;
        if (a.alive) aliveCounts.CT += 1;
      } else {
        aliveCounts.tTotal += 1;
        if (a.alive) aliveCounts.T += 1;
      }
      const isTeammate = a.team === teamObs.self.team;
      scoreboard.push({
        id: a.id,
        name: a.name,
        team: a.team,
        alive: a.alive,
        kills: a.kills,
        assists: a.assists,
        deaths: a.deaths,
        damageDealt: Math.round(a.damageDealt),
        ...(isTeammate ? { hp: Math.ceil(a.hp), weapon: a.activeWeapon, hasBomb: a.hasBomb } : {}),
      });
    }

    return {
      kind: accessMode,
      tick: world.tick,
      simTime: world.simTime,
      mode: world.mode,
      mapId: world.mapId,
      phase: world.phase,
      round: world.round,
      roundTimeRemaining: world.roundTimeRemaining,
      phaseTimer: world.phaseTimer,
      score: { CT: world.score.CT, T: world.score.T },
      aliveCounts,
      scoreboard,
      roundWinner: world.roundWinner,
      roundEndReason: world.roundEndReason,
      matchWinner: world.matchWinner,
      self: selfState,
      teammates,
      visibleEnemies,
      bomb: {
        status: teamObs.objective.bombStatus,
        site: teamObs.objective.bombSite,
        knownPos: teamObs.objective.knownBombPos ? cloneVec3(teamObs.objective.knownBombPos) : null,
        plantProgress: teamObs.objective.plantProgress,
        defuseProgress: teamObs.objective.defuseProgress,
        fuseRemaining: teamObs.objective.fuseRemaining,
      },
      smokes,
      fires,
      droppedUtilities,
      projectiles,
      recentTracers,
      recentFlashes,
      recentExplosions,
      killFeed: world.killFeed,
    };
  }

  // ==================== HELPERS ====================

  private resetEngineAndOrchestrator(seed: number): void {
    this.engine.reset(seed, toSimConfig(this.config));
    this.ctProfile = createTeamProfile(this.config.ctPreset, 'CT');
    this.tProfile = createTeamProfile(this.config.tPreset, 'T');

    const humanIds = Array.from(this.getHumanAgentIdSet());
    this.orchestrator.reset(
      this.engine.config.seed,
      this.engine.mapMeta,
      this.ctProfile,
      this.tProfile,
      humanIds,
    );
    this.fallbackBots.clear();
    this.activeCommanders.CT = null;
    this.activeCommanders.T = null;
    this.lastTraces = {};
    this.lastTeamSnapshots = {
      CT: this.orchestrator.getTeamController('CT').getSnapshot(),
      T: this.orchestrator.getTeamController('T').getSnapshot(),
    };
    this.lastTrackedRound = this.engine.getWorldState().round;
    this.seenFlashIds.clear();
    this.seenExplosionIds.clear();
    this.clearBroadcastBuffers();
    for (const c of this.clients.values()) {
      this.clearClientInput(c);
    }
  }

  private reconcileSeatsForTeamSize(newTeamSize: number): void {
    const takenCT = new Set<number>();
    const takenT = new Set<number>();

    // First keep valid seats within newTeamSize
    for (const c of this.clients.values()) {
      if (c.team === 'CT' && c.seatIndex !== null && c.seatIndex < newTeamSize) {
        takenCT.add(c.seatIndex);
        c.agentId = seatToAgentId('CT', c.seatIndex, newTeamSize);
      } else if (c.team === 'T' && c.seatIndex !== null && c.seatIndex < newTeamSize) {
        takenT.add(c.seatIndex);
        c.agentId = seatToAgentId('T', c.seatIndex, newTeamSize);
      }
    }

    // Relocate any overflow seats or move to SPECTATOR
    for (const c of this.clients.values()) {
      if ((c.team === 'CT' || c.team === 'T') && (c.seatIndex === null || c.seatIndex >= newTeamSize)) {
        const taken = c.team === 'CT' ? takenCT : takenT;
        let openSeat: number | null = null;
        for (let s = 0; s < newTeamSize; s++) {
          if (!taken.has(s)) {
            openSeat = s;
            break;
          }
        }
        if (openSeat !== null) {
          taken.add(openSeat);
          c.seatIndex = openSeat;
          c.agentId = seatToAgentId(c.team, openSeat, newTeamSize);
        } else {
          c.team = 'SPECTATOR';
          c.seatIndex = null;
          c.agentId = null;
          c.accessMode = 'god_structured';
        }
      }
    }
  }

  private resolveSeatAssignment(
    clientId: string,
    requestedTeam: ClientTeamChoice | undefined,
    requestedSeat: number | 'auto' | undefined,
    allowAutoFallbackTeam: boolean,
  ):
    | { ok: true; team: ClientTeamChoice; seatIndex: number | null; agentId: number | null }
    | { ok: false; code: string; message: string } {
    if (requestedTeam === 'SPECTATOR') {
      return { ok: true, team: 'SPECTATOR', seatIndex: null, agentId: null };
    }

    const pickOpenSeat = (team: Team): number | null => {
      const existing = this.clients.get(clientId);
      if (
        existing &&
        existing.team === team &&
        existing.seatIndex !== null &&
        existing.seatIndex < this.config.teamSize
      ) {
        return existing.seatIndex;
      }
      for (let s = 0; s < this.config.teamSize; s++) {
        const occ = this.findSeatOccupant(team, s);
        if (!occ || occ.clientId === clientId) {
          return s;
        }
      }
      return null;
    };

    if (requestedTeam === undefined) {
      // Auto-balance: prefer team with fewer humans, falling back to spectator if full
      const ctHumans = this.countTeamHumans('CT', clientId);
      const tHumans = this.countTeamHumans('T', clientId);
      const order: Team[] = ctHumans <= tHumans ? ['CT', 'T'] : ['T', 'CT'];
      for (const team of order) {
        const open = pickOpenSeat(team);
        if (open !== null) {
          return {
            ok: true,
            team,
            seatIndex: open,
            agentId: seatToAgentId(team, open, this.config.teamSize),
          };
        }
      }
      return { ok: true, team: 'SPECTATOR', seatIndex: null, agentId: null };
    }

    if (requestedSeat === undefined || requestedSeat === 'auto') {
      const open = pickOpenSeat(requestedTeam);
      if (open !== null) {
        return {
          ok: true,
          team: requestedTeam,
          seatIndex: open,
          agentId: seatToAgentId(requestedTeam, open, this.config.teamSize),
        };
      }
      if (allowAutoFallbackTeam) {
        const altTeam: Team = requestedTeam === 'CT' ? 'T' : 'CT';
        const altOpen = pickOpenSeat(altTeam);
        if (altOpen !== null) {
          return {
            ok: true,
            team: altTeam,
            seatIndex: altOpen,
            agentId: seatToAgentId(altTeam, altOpen, this.config.teamSize),
          };
        }
        return { ok: true, team: 'SPECTATOR', seatIndex: null, agentId: null };
      }
      return {
        ok: false,
        code: 'SEAT_FULL',
        message: `All ${this.config.teamSize} seats on team ${requestedTeam} are occupied.`,
      };
    }

    if (
      !Number.isInteger(requestedSeat) ||
      requestedSeat < 0 ||
      requestedSeat >= this.config.teamSize
    ) {
      return {
        ok: false,
        code: 'INVALID_SEAT',
        message: `seatIndex must be an integer in 0..${this.config.teamSize - 1}.`,
      };
    }

    const occupant = this.findSeatOccupant(requestedTeam, requestedSeat);
    if (occupant && occupant.clientId !== clientId) {
      return {
        ok: false,
        code: 'SEAT_OCCUPIED',
        message: `Seat ${requestedTeam}#${requestedSeat} is occupied by ${occupant.playerName}.`,
      };
    }

    return {
      ok: true,
      team: requestedTeam,
      seatIndex: requestedSeat,
      agentId: seatToAgentId(requestedTeam, requestedSeat, this.config.teamSize),
    };
  }

  private resolveAccessMode(
    team: ClientTeamChoice,
    requested: ObservationAccessMode | undefined,
  ): ObservationAccessMode {
    if (team === 'SPECTATOR') {
      return requested && isValidAccessMode(requested) ? requested : 'god_structured';
    }
    if (requested && isValidAccessMode(requested)) {
      if (requested === 'god_structured' && !this.config.allowPlayerGodMode) {
        return 'team_structured';
      }
      return requested;
    }
    return 'multimodal_nonintrusive';
  }

  private findSeatOccupant(team: Team, seatIndex: number): ClientSession | undefined {
    for (const c of this.clients.values()) {
      if (c.team === team && c.seatIndex === seatIndex) {
        return c;
      }
    }
    return undefined;
  }

  private countTeamHumans(team: Team, excludeClientId?: string): number {
    let count = 0;
    for (const c of this.clients.values()) {
      if (c.clientId === excludeClientId) continue;
      if (c.team === team) count += 1;
    }
    return count;
  }

  private getHumanAgentIdSet(): Set<number> {
    const set = new Set<number>();
    for (const c of this.clients.values()) {
      if (c.agentId !== null && (c.team === 'CT' || c.team === 'T')) {
        set.add(c.agentId);
      }
    }
    return set;
  }

  private syncOrchestratorHumanIds(): void {
    this.orchestrator.setHumanAgentIds(Array.from(this.getHumanAgentIdSet()));
  }

  private consumeHumanAction(client: ClientSession, nowMs: number): AgentAction {
    const hasPendingImpulse =
      client.pendingTurnYaw !== 0 ||
      client.pendingTurnPitch !== 0 ||
      client.pendingJump ||
      client.pendingReload ||
      client.pendingDropUtility ||
      client.pendingScope ||
      client.pendingEquipSlot !== 0 ||
      client.pendingBuyItem !== undefined;

    const stale =
      client.lastInputReceivedMs === 0 || nowMs - client.lastInputReceivedMs > INPUT_STALE_TIMEOUT_MS;

    const action: AgentAction =
      stale && !hasPendingImpulse
        ? cloneEmptyAction()
        : sanitizeAction({
            moveForward: stale ? 0 : client.heldInput.moveForward,
            moveRight: stale ? 0 : client.heldInput.moveRight,
            walk: stale ? false : client.heldInput.walk,
            crouch: stale ? false : client.heldInput.crouch,
            fire: stale ? false : client.heldInput.fire,
            interact: stale ? false : client.heldInput.interact,
            turnYaw: client.pendingTurnYaw,
            turnPitch: client.pendingTurnPitch,
            jump: client.pendingJump,
            reload: client.pendingReload,
            dropUtility: client.pendingDropUtility,
            scope: client.pendingScope,
            equipSlot: client.pendingEquipSlot,
            ...(client.pendingBuyItem ? { buyItem: client.pendingBuyItem } : {}),
          });

    if (stale) {
      client.heldInput = createIdleHeldInput();
    }

    client.pendingTurnYaw = 0;
    client.pendingTurnPitch = 0;
    client.pendingJump = false;
    client.pendingReload = false;
    client.pendingDropUtility = false;
    client.pendingScope = false;
    client.pendingEquipSlot = 0;
    client.pendingBuyItem = undefined;
    client.lastProcessedInputSeq = client.lastInputSeq;

    return action;
  }

  private clearClientInput(client: ClientSession): void {
    client.heldInput = createIdleHeldInput();
    client.pendingTurnYaw = 0;
    client.pendingTurnPitch = 0;
    client.pendingJump = false;
    client.pendingReload = false;
    client.pendingDropUtility = false;
    client.pendingScope = false;
    client.pendingEquipSlot = 0;
    client.pendingBuyItem = undefined;
    client.lastInputReceivedMs = 0;
    client.spectateAgentId = null;
    client.deadSinceTick = null;
  }

  private toPlayerSummary(c: ClientSession): LanPlayerSummary {
    return {
      clientId: c.clientId,
      playerName: c.playerName,
      team: c.team,
      seatIndex: c.seatIndex,
      agentId: c.agentId,
      humanRole: c.humanRole,
      accessMode: c.accessMode,
      isHost: c.clientId === this.hostClientId,
      connectedAtMs: c.connectedAtMs,
    };
  }
}
