import type {
  EquipSlot,
  GameMode,
  ObservationAccessMode,
  SoundKind,
  Team,
  UtilityId,
  Vec3,
  WeaponId,
  ZoneId,
} from './common.js';
import type { MapMetadata } from './map.js';
import type { BombStatus, MatchPhase, WorldState } from './world.js';
import type { DecisionTrace } from './ai.js';

export interface SelfStructuredState {
  id: number;
  name: string;
  team: Team;
  alive: boolean;
  pos: Vec3;
  vel: Vec3;
  speed2D: number;
  counterStrafeReady: boolean;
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
  spreadCurrent: number;
  zoneId: ZoneId;
}

export interface VisibleEnemyInfo {
  id: number;
  pos: Vec3;
  vel: Vec3;
  distance: number;
  relativeBearing: number; // radians relative to observer yaw
  crouched: boolean;
  weapon: WeaponId | UtilityId;
  headVisible: boolean;
  bodyVisible: boolean;
  /** Strictly fair unobstructed visible body-part point (head, center chest, or exposed arm/shoulder) */
  visibleAimPoint?: Vec3;
  /** Which region of the enemy is cleanly visible without wall obstruction */
  exposedRegion?: 'head' | 'chest' | 'limb';
  zoneId: ZoneId;
}

export interface TeammateStructuredInfo {
  id: number;
  name: string;
  alive: boolean;
  pos: Vec3;
  yaw: number;
  hp: number;
  hasBomb: boolean;
  reloading: boolean;
  zoneId: ZoneId;
  assignedRole?: string;
}

export interface HeardSoundInfo {
  id: number;
  tick: number;
  ageSeconds: number;
  kind: SoundKind;
  relativeBearing: number; // angle from listener yaw
  estimatedDistance: number;
  estimatedPos: Vec3; // approximate directional source pos (with realistic distance noise)
  intensity: number; // 0..1
}

export interface SharedTeamIntelEntry {
  targetId: number;
  pos: Vec3;
  zoneId: ZoneId;
  reportedByAgentId: number;
  observedTick: number;
  availableTick: number;
  ageSeconds: number;
  confidence: number; // 0..1 decays over time
}

export interface RadarBlip {
  kind:
    | 'self'
    | 'teammate'
    | 'enemy_spotted'
    | 'enemy_reported'
    | 'sound'
    | 'bomb'
    | 'smoke'
    | 'fire'
    | 'dropped_utility';
  pos: Vec3;
  yaw?: number;
  radius?: number;
  confidence: number;
  label?: string;
}

export interface DamageIndicator {
  active: boolean;
  relativeBearing: number; // direction toward attacker relative to self yaw
  intensity: number; // 0..1 fades over ~0.8s
}

export interface ObjectivePublicInfo {
  bombStatus: BombStatus;
  bombSite: 'A' | 'B' | null;
  /** Only populated when legally known (carried by own team, seen on ground, or planted). */
  knownBombPos: Vec3 | null;
  plantProgress: number;
  defuseProgress: number;
  fuseRemaining: number | null; // exact only if known or coarse estimate
}

/**
 * Mode 1: God Structured Observation (omniscient oracle access).
 */
export interface GodStructuredObservation {
  accessMode: 'god_structured';
  tick: number;
  simTime: number;
  world: WorldState;
  mapMeta: MapMetadata;
  traces: Record<number, DecisionTrace>;
}

/**
 * Mode 2: Team Structured Observation.
 * Strictly obeys game fairness rules (no hidden enemies) while delivering
 * all legally obtainable visual/auditory/team info in ready-to-use structured form.
 */
export interface TeamStructuredObservation {
  accessMode: 'team_structured';
  tick: number;
  simTime: number;
  gameMode: GameMode;
  phase: MatchPhase;
  round: number;
  roundTimeRemaining: number;
  score: { CT: number; T: number };
  /** Legal public CS top-HUD scoreboard alive counts per team */
  aliveCounts?: { CT: number; T: number };
  self: SelfStructuredState;
  visibleEnemies: VisibleEnemyInfo[];
  teammates: TeammateStructuredInfo[];
  heardSounds: HeardSoundInfo[];
  teamIntel: SharedTeamIntelEntry[];
  visibleSmokes: Array<{ id: number; pos: Vec3; radius: number }>;
  visibleFires: Array<{ id: number; pos: Vec3; radius: number; remainingSeconds: number }>;
  visibleDroppedUtilities: Array<{ id: number; kind: UtilityId; pos: Vec3 }>;
  objective: ObjectivePublicInfo;
  radarBlips: RadarBlip[];
  damageIndicator: DamageIndicator;
  /** 16-ray horizontal depth scan around yaw for obstacle/cover awareness */
  localRayDistances: number[];
}

/**
 * Spatial audio stimulus consumed exclusively by the non-intrusive audio renderer
 * (WebAudio spatial synthesizer / PCM mixer). Never passed directly to a multimodal agent.
 */
export interface SpatialAudioStimulus {
  id: number;
  tick: number;
  kind: SoundKind;
  worldPos: Vec3;
  gain: number;
  maxDistance: number;
}

/**
 * Mode 3: Multimodal Non-Intrusive Observation.
 * Zero structured enemy/teammate/sound coordinates — ONLY raw RGB pixels + audio waveform.
 */
export interface MultimodalNonIntrusiveObservation {
  accessMode: 'multimodal_nonintrusive';
  tick: number;
  simTime: number;
  width: number;
  height: number;
  /** RGBA/RGB pixel buffer captured from the rendered first-person viewport */
  rgbFrame: Uint8ClampedArray | null;
  /** Stereo interleaved audio samples synthesized from spatial sound engine */
  audioStereoPcm: Float32Array | null;
  sampleRate: number;
}

export type AnyObservation =
  | GodStructuredObservation
  | TeamStructuredObservation
  | MultimodalNonIntrusiveObservation;

export interface AccessModeDescriptor {
  mode: ObservationAccessMode;
  label: string;
  description: string;
}
