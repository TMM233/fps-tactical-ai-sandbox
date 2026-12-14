import type {
  AIStylePresetId,
  AgentAction,
  BombStatus,
  BuiltinMapId,
  DroppedUtility,
  EquipSlot,
  ExplosionEffectEvent,
  FireZone,
  FlashEffectEvent,
  GameMode,
  GodStructuredObservation,
  KillFeedItem,
  MapCatalogEntry,
  MapDefinition,
  MapMetadata,
  MatchPhase,
  ObservationAccessMode,
  ShotTracer,
  SmokeCloud,
  SpatialAudioStimulus,
  TacticalDirective,
  TacticalRole,
  Team,
  TeamControllerSnapshot,
  TeamStructuredObservation,
  ThrownProjectile,
  UtilityId,
  Vec3,
  WeaponId,
  ZoneId,
} from '@sandbox/sim-core';

export const LAN_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_LAN_PORT = 8765;
export const DEFAULT_ROOM_ID = 'default';

export type ClientTeamChoice = Team | 'SPECTATOR';
export type HumanRole = 'commander' | 'member';
export type RoomStatus = 'lobby' | 'live' | 'paused' | 'match_end';

/**
 * Canonical tactical override orders issued by a Human Commander (`humanRole === 'commander'`)
 * to steer their team's AI coordination and broadcast callouts to teammates.
 */
export type HumanCommanderOrderKind =
  | 'execute_a'
  | 'execute_b'
  | 'fake_a_hit_b'
  | 'mid_control'
  | 'silent_contact'
  | 'default_probe'
  | 'stack_a'
  | 'stack_b'
  | 'sync_retake'
  | 'lock_crossfire'
  | 'collapse_pinch'
  | 'space_create_push'
  | 'drop_smoke_to_me'
  | 'regroup_on_me'
  | 'auto_igl';

export const HUMAN_COMMANDER_ORDER_KINDS: readonly HumanCommanderOrderKind[] = Object.freeze([
  'execute_a',
  'execute_b',
  'fake_a_hit_b',
  'mid_control',
  'silent_contact',
  'default_probe',
  'stack_a',
  'stack_b',
  'sync_retake',
  'lock_crossfire',
  'collapse_pinch',
  'space_create_push',
  'drop_smoke_to_me',
  'regroup_on_me',
  'auto_igl',
]);

export const HUMAN_COMMANDER_ORDER_LABELS: Readonly<Record<HumanCommanderOrderKind, string>> =
  Object.freeze({
    execute_a: 'Execute A',
    execute_b: 'Execute B',
    fake_a_hit_b: 'Fake A -> Hit B',
    mid_control: 'Mid Control',
    silent_contact: 'Silent Contact',
    default_probe: 'Default Probe',
    stack_a: 'Stack A',
    stack_b: 'Stack B',
    sync_retake: 'Sync Retake',
    lock_crossfire: 'Lock Crossfire',
    collapse_pinch: 'Collapse Pinch',
    space_create_push: 'Space-Create Push',
    drop_smoke_to_me: 'Drop Smoke To Me',
    regroup_on_me: 'Regroup On Me',
    auto_igl: 'Auto AI IGL',
  });

export function isHumanCommanderOrderKind(value: unknown): value is HumanCommanderOrderKind {
  return (
    typeof value === 'string' &&
    (HUMAN_COMMANDER_ORDER_KINDS as readonly string[]).includes(value)
  );
}

export interface HumanCommanderOrder {
  kind: HumanCommanderOrderKind;
  /** Optional freeform tactical note shown in teammate HUD callouts */
  note?: string;
  /** Optional explicit zone hint for zone-flexible orders */
  targetZone?: ZoneId;
}

export interface ActiveCommanderOverride {
  team: Team;
  order: HumanCommanderOrder;
  commanderClientId: string;
  commanderName: string;
  commanderAgentId: number | null;
  issuedAtTick: number;
  issuedAtSimTime: number;
  round: number;
  label: string;
}

export interface CommanderCalloutPayload {
  team: Team;
  order: HumanCommanderOrder;
  commanderClientId: string;
  commanderName: string;
  commanderAgentId: number | null;
  tick: number;
  simTime: number;
  label: string;
  summary: string;
}

/**
 * Real-time IGL tactical order delivered to Human Squad Members (`humanRole === 'member'`).
 * Purely advisory — the human player remains 100% free to follow or ignore it.
 */
export interface IglOrderForHuman {
  agentId: number;
  team: Team;
  source: 'ai_igl' | 'human_commander';
  commanderName?: string;
  role: TacticalRole;
  targetZone: ZoneId;
  targetPos: Vec3;
  taskLabel: string;
  tacticalDirective?: TacticalDirective;
  directiveSide?: -1 | 1;
  lineupId?: string;
  reservedUtility?: UtilityId;
  dropUtilityKind?: UtilityId;
  dropToAgentId?: number;
  engagementPosture?: 'aggressive' | 'balanced' | 'preserve_life';
  planId: string;
  planName: string;
  planReason: string;
  objectiveSummary: string;
  targetSite: 'A' | 'B' | null;
  executeSyncReady?: boolean;
  updatedAtTick: number;
}

export interface LanRoomConfig {
  mode: GameMode;
  mapId: string;
  teamSize: number; // 1..5
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  seed: number;
  timeScale: number; // 0.25..4
  maxRounds: number;
  roundTimeSeconds: number;
  tdmScoreLimit: number;
  tdmTimeLimitSeconds: number;
  /** Network tick broadcast cadence in sim ticks (default 2 = 32Hz sync @ 64Hz sim) */
  broadcastIntervalTicks: number;
  /** If false (default), active CT/T players cannot escalate to god_structured */
  allowPlayerGodMode: boolean;
}

export const DEFAULT_LAN_ROOM_CONFIG: Readonly<LanRoomConfig> = Object.freeze({
  mode: 'bomb_defusal',
  mapId: 'sandstone_dual',
  teamSize: 5,
  ctPreset: 'strategic',
  tPreset: 'strategic',
  seed: 20261213,
  timeScale: 1,
  maxRounds: 12,
  roundTimeSeconds: 115,
  tdmScoreLimit: 50,
  tdmTimeLimitSeconds: 300,
  broadcastIntervalTicks: 2,
  allowPlayerGodMode: false,
});

export interface LanSeatSlot {
  team: Team;
  seatIndex: number; // 0..teamSize-1
  agentId: number; // CT: 0..teamSize-1, T: teamSize..2*teamSize-1
  occupantKind: 'human' | 'bot';
  clientId: string | null;
  playerName: string;
  humanRole: HumanRole | null;
  accessMode: ObservationAccessMode | null;
  aiPreset: AIStylePresetId;
  alive: boolean;
}

export interface LanPlayerSummary {
  clientId: string;
  playerName: string;
  team: ClientTeamChoice;
  seatIndex: number | null;
  agentId: number | null;
  humanRole: HumanRole;
  accessMode: ObservationAccessMode;
  isHost: boolean;
  connectedAtMs: number;
}

export interface LanRoomSummary {
  roomId: string;
  status: RoomStatus;
  mode: GameMode;
  mapId: string;
  teamSize: number;
  humanCount: number;
  spectatorCount: number;
  botCount: number;
  tick: number;
  round: number;
  score: { CT: number; T: number };
}

export interface LanRoomState {
  roomId: string;
  status: RoomStatus;
  paused: boolean;
  tick: number;
  simTime: number;
  round: number;
  phase: MatchPhase;
  score: { CT: number; T: number };
  config: LanRoomConfig;
  hostClientId: string | null;
  seats: {
    CT: LanSeatSlot[];
    T: LanSeatSlot[];
  };
  players: LanPlayerSummary[];
  activeCommanders: {
    CT: ActiveCommanderOverride | null;
    T: ActiveCommanderOverride | null;
  };
  availablePresets: AIStylePresetId[];
  /** Currently registered built-in map IDs loadable by this server */
  availableMaps?: BuiltinMapId[];
  /** Built-in map catalog metadata from `@sandbox/sim-core` */
  mapCatalog?: readonly MapCatalogEntry[];
}

export interface FairVisibleActorRenderState {
  id: number;
  name: string;
  team: Team;
  alive: boolean;
  pos: Vec3;
  vel: Vec3;
  yaw: number;
  pitch: number;
  crouched: boolean;
  activeSlot: EquipSlot;
  activeWeapon: WeaponId | UtilityId;
  hasBomb: boolean;
  /** Included for teammates only; omitted for visible opponents */
  hp?: number;
  lastShotTick?: number;
}

export interface FairSelfRenderState {
  id: number;
  name: string;
  team: Team;
  alive: boolean;
  pos: Vec3;
  vel: Vec3;
  yaw: number;
  pitch: number;
  crouched: boolean;
  walking: boolean;
  grounded: boolean;
  hp: number;
  armor: number;
  activeSlot: EquipSlot;
  activeWeapon: WeaponId | UtilityId;
  scopeLevel?: 0 | 1 | 2;
  ammo: number;
  reserve: number;
  reloading: boolean;
  reloadLeft: number;
  smokes: number;
  flashes: number;
  molotovs: number;
  hes: number;
  flashBlindness: number;
  inSmoke: boolean;
  hasBomb: boolean;
  hasDefuseKit: boolean;
  kills: number;
  assists: number;
  deaths: number;
  damageDealt: number;
  lastShotTick: number;
  spreadCurrent: number;
  zoneId: ZoneId;
}

export interface ScoreboardPlayerEntry {
  id: number;
  name: string;
  team: Team;
  alive: boolean;
  kills: number;
  assists: number;
  deaths: number;
  damageDealt: number;
  /** Included ONLY for teammates or god_structured spectators (zero enemy HP leak) */
  hp?: number;
  /** Included ONLY for teammates or god_structured spectators */
  weapon?: WeaponId | UtilityId;
  hasBomb?: boolean;
}

export interface TeamAliveCounts {
  CT: number;
  T: number;
  ctTotal: number;
  tTotal: number;
}

/**
 * Strictly fair visual render snapshot sent to playing clients:
 * - Never includes non-visible opponents or hidden enemy bomb positions.
 * - `team_structured`: strictly filtered to FoW-legal visible entities + team state.
 * - `multimodal_nonintrusive`: first-person visible physical scene state from player's eyes.
 */
export interface FairVisualSnapshot {
  kind: 'team_structured' | 'multimodal_nonintrusive';
  tick: number;
  simTime: number;
  mode: GameMode;
  mapId: string;
  phase: MatchPhase;
  round: number;
  roundTimeRemaining: number;
  phaseTimer?: number;
  score: { CT: number; T: number };
  aliveCounts: TeamAliveCounts;
  scoreboard: ScoreboardPlayerEntry[];
  roundWinner: Team | 'draw' | null;
  roundEndReason: string;
  matchWinner: Team | 'draw' | null;
  self: FairSelfRenderState;
  teammates: FairVisibleActorRenderState[];
  visibleEnemies: FairVisibleActorRenderState[];
  bomb: {
    status: BombStatus;
    site: 'A' | 'B' | null;
    knownPos: Vec3 | null;
    plantProgress: number;
    defuseProgress: number;
    fuseRemaining: number | null;
  };
  smokes: SmokeCloud[];
  fires: FireZone[];
  droppedUtilities: DroppedUtility[];
  projectiles: ThrownProjectile[];
  recentTracers: ShotTracer[];
  recentFlashes: FlashEffectEvent[];
  recentExplosions: ExplosionEffectEvent[];
  killFeed: KillFeedItem[];
}

// ==================== CLIENT -> SERVER MESSAGES ====================

export interface ListRoomsMessage {
  type: 'list_rooms';
}

export interface CreateRoomMessage {
  type: 'create_room';
  roomId?: string;
  config?: Partial<LanRoomConfig>;
  playerName?: string;
  team?: ClientTeamChoice;
  seatIndex?: number | 'auto';
  humanRole?: HumanRole;
  accessMode?: ObservationAccessMode;
}

export interface JoinRoomMessage {
  type: 'join_room';
  /** Defaults to DEFAULT_ROOM_ID ('default') for 1-click LAN join */
  roomId?: string;
  playerName: string;
  team?: ClientTeamChoice;
  seatIndex?: number | 'auto';
  humanRole?: HumanRole;
  accessMode?: ObservationAccessMode;
}

export interface LeaveRoomMessage {
  type: 'leave_room';
}

export interface ConfigureRoomMessage {
  type: 'configure_room';
  config: Partial<LanRoomConfig>;
}

export interface SelectSeatMessage {
  type: 'select_seat';
  team: ClientTeamChoice;
  seatIndex?: number | 'auto';
  humanRole?: HumanRole;
  accessMode?: ObservationAccessMode;
  playerName?: string;
}

export interface SetHumanRoleMessage {
  type: 'set_human_role';
  humanRole: HumanRole;
}

export interface SetAccessModeMessage {
  type: 'set_access_mode';
  accessMode: ObservationAccessMode;
}

export interface StartMatchMessage {
  type: 'start_match';
}

export interface PauseMatchMessage {
  type: 'pause_match';
  paused: boolean;
}

export interface SetTimeScaleMessage {
  type: 'set_time_scale';
  timeScale: number;
}

export interface StepTickMessage {
  type: 'step_tick';
  steps?: number;
}

export interface ResetMatchMessage {
  type: 'reset_match';
  seed?: number;
  config?: Partial<LanRoomConfig>;
}

export interface PlayerInputMessage {
  type: 'input';
  action: Partial<AgentAction>;
  seq?: number;
}

export interface CommanderOrderMessage {
  type: 'commander_order';
  order: HumanCommanderOrder;
}

/** Alias supported seamlessly alongside `commander_order` */
export interface HumanIglCommandMessage {
  type: 'human_igl_command';
  order: HumanCommanderOrder;
}

export interface PingMessage {
  type: 'ping';
  clientTimeMs: number;
}

export interface SpectateCycleMessage {
  type: 'spectate_cycle';
  direction: 1 | -1;
}

export type ClientToServerMessage =
  | ListRoomsMessage
  | CreateRoomMessage
  | JoinRoomMessage
  | LeaveRoomMessage
  | ConfigureRoomMessage
  | SelectSeatMessage
  | SetHumanRoleMessage
  | SetAccessModeMessage
  | StartMatchMessage
  | PauseMatchMessage
  | SetTimeScaleMessage
  | StepTickMessage
  | ResetMatchMessage
  | PlayerInputMessage
  | CommanderOrderMessage
  | HumanIglCommandMessage
  | SpectateCycleMessage
  | PingMessage;

// ==================== SERVER -> CLIENT MESSAGES ====================

export interface WelcomeMessage {
  type: 'welcome';
  protocolVersion: typeof LAN_PROTOCOL_VERSION;
  clientId: string;
  serverTimeMs: number;
  lanUrls: string[];
  rooms: LanRoomSummary[];
}

export interface RoomListMessage {
  type: 'room_list';
  rooms: LanRoomSummary[];
}

export interface RoomJoinedMessage {
  type: 'room_joined';
  clientId: string;
  room: LanRoomState;
  mapDef: MapDefinition;
  mapMeta: MapMetadata;
  selfPlayer: LanPlayerSummary;
}

export interface RoomStateMessage {
  type: 'room_state';
  room: LanRoomState;
  mapDef?: MapDefinition;
  mapMeta?: MapMetadata;
}

export interface MapDefinitionMessage {
  type: 'map_definition';
  roomId: string;
  mapId: string;
  mapDef: MapDefinition;
  mapMeta: MapMetadata;
}

export interface CommanderCalloutMessage {
  type: 'commander_callout';
  callout: CommanderCalloutPayload;
}

export interface TickFrameMessage {
  type: 'tick_frame';
  roomId: string;
  tick: number;
  simTime: number;
  paused: boolean;
  timeScale: number;
  lastProcessedInputSeq?: number;
  accessMode: ObservationAccessMode;
  controlledAgentId: number | null;
  /** When the player's own agent is dead, holds the alive teammate ID being observed (strictly same team). */
  spectatingAgentId?: number | null;
  /** Alive status of the player's own controlled seat (distinct from spectated teammate's alive flag). */
  selfAlive?: boolean;
  humanRole: HumanRole;
  audioStimuli: SpatialAudioStimulus[];
  /** Populated ONLY for `god_structured` clients */
  godObs?: GodStructuredObservation;
  /** Populated ONLY for `god_structured` clients */
  teamSnapshots?: {
    CT: TeamControllerSnapshot;
    T: TeamControllerSnapshot;
  };
  /** Populated for `team_structured` & `multimodal_nonintrusive` playing clients (strictly fair!) */
  teamObs?: TeamStructuredObservation;
  /** Strictly own-team tactical snapshot (never opponent team!) */
  ownTeamSnapshot?: TeamControllerSnapshot;
  /** Advisory AI/Commander IGL order for Human Squad Members (`humanRole === 'member'`) */
  iglOrderForHuman?: IglOrderForHuman | null;
  /** Active human commander tactical override for the client's team, if any */
  activeCommanderOrder?: ActiveCommanderOverride | null;
  /** Strictly filtered visual render state for `team_structured` or `multimodal_nonintrusive` */
  visualSnapshot?: FairVisualSnapshot;
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export interface PongMessage {
  type: 'pong';
  clientTimeMs: number;
  serverTimeMs: number;
}

export type ServerToClientMessage =
  | WelcomeMessage
  | RoomListMessage
  | RoomJoinedMessage
  | RoomStateMessage
  | MapDefinitionMessage
  | CommanderCalloutMessage
  | TickFrameMessage
  | ErrorMessage
  | PongMessage;
