import type {
  EquipSlot,
  GameMode,
  HitRegion,
  PrimaryWeaponId,
  SoundKind,
  Team,
  UtilityId,
  Vec3,
  WeaponId,
  ZoneId,
} from './common.js';

export type MatchPhase = 'live' | 'round_end' | 'match_end';
export type BombStatus = 'carried' | 'dropped' | 'planted' | 'defused' | 'exploded';

export interface GunState {
  ammo: number;
  reserve: number;
  cooldown: number;
  reloadLeft: number;
}

export interface AgentState {
  id: number;
  name: string;
  team: Team;
  alive: boolean;
  pos: Vec3;
  vel: Vec3;
  yaw: number; // radians, 0 looks along -Z, positive turns left (CCW in XZ)
  pitch: number; // radians, positive looks up
  crouched: boolean;
  walking: boolean;
  grounded: boolean;
  hp: number;
  armor: number;
  activeSlot: EquipSlot;
  primaryWeapon: PrimaryWeaponId;
  activeWeapon: WeaponId | UtilityId;
  scopeLevel: 0 | 1 | 2; // 0 = hipfire, 1 = 1st zoom (~2.25x), 2 = 2nd zoom (~5x)
  guns: Record<WeaponId, GunState>;
  smokes: number;
  flashes: number;
  molotovs: number;
  hes: number;
  utilityCooldown: number;
  flashBlindness: number; // 0..1
  inSmoke: boolean;
  hasBomb: boolean;
  hasDefuseKit: boolean;
  kills: number;
  assists: number;
  deaths: number;
  damageDealt: number;
  respawnTimer: number;
  spawnProtection: number;
  lastShotTick: number;
  lastHurtTick: number;
  lastHurtFromAngle: number; // world bearing from victim to attacker
  recoilAccum: number;
  spreadCurrent: number;
  counterStrafeReady: boolean;
  zoneId: ZoneId;
  footstepTimer: number;
}

export interface BombWorldState {
  status: BombStatus;
  carrierId: number | null;
  pos: Vec3;
  site: 'A' | 'B' | null;
  plantProgress: number; // 0..1
  planterId: number | null;
  defuseProgress: number; // 0..1
  defuserId: number | null;
  fuseRemaining: number; // seconds
  lastTickSecond: number;
}

export interface ThrownProjectile {
  id: number;
  kind: UtilityId;
  ownerId: number;
  team: Team;
  pos: Vec3;
  vel: Vec3;
  fuseRemaining: number;
  bounces: number;
}

export interface SmokeCloud {
  id: number;
  ownerId: number;
  pos: Vec3;
  radius: number;
  remainingSeconds: number;
  bloomProgress: number; // 0..1
}

export interface FlashEffectEvent {
  id: number;
  tick: number;
  ownerId: number;
  pos: Vec3;
}

export interface FireZone {
  id: number;
  ownerId: number;
  team: Team;
  pos: Vec3;
  radius: number;
  remainingSeconds: number;
}

export interface ExplosionEffectEvent {
  id: number;
  tick: number;
  ownerId: number;
  team: Team;
  pos: Vec3;
  radius: number;
}

export interface DroppedUtility {
  id: number;
  kind: UtilityId;
  pos: Vec3;
  droppedByAgentId: number;
  droppedAtTick: number;
  source: 'death' | 'teammate_pass';
}

export interface WorldSoundEvent {
  id: number;
  tick: number;
  simTime: number;
  kind: SoundKind;
  sourceAgentId: number | null;
  sourceTeam: Team | null;
  pos: Vec3;
  radius: number;
  loudness: number; // 0..1
}

export interface ShotTracer {
  tick: number;
  shooterId: number;
  team: Team;
  weapon: WeaponId;
  from: Vec3;
  to: Vec3;
  hitAgentId: number | null;
  hitRegion?: HitRegion;
  headshot: boolean;
}

export interface KillFeedItem {
  tick: number;
  simTime: number;
  killerId: number | null;
  killerName: string;
  victimId: number;
  victimName: string;
  weapon: WeaponId | 'bomb' | 'he' | 'molotov';
  headshot: boolean;
}

export interface WorldState {
  tick: number;
  simTime: number;
  mode: GameMode;
  mapId: string;
  phase: MatchPhase;
  round: number;
  roundTimeRemaining: number;
  phaseTimer: number;
  score: { CT: number; T: number };
  roundWinner: Team | 'draw' | null;
  roundEndReason: string;
  matchWinner: Team | 'draw' | null;
  agents: AgentState[];
  bomb: BombWorldState;
  projectiles: ThrownProjectile[];
  smokes: SmokeCloud[];
  fires: FireZone[];
  droppedUtilities: DroppedUtility[];
  recentFlashes: FlashEffectEvent[];
  recentExplosions: ExplosionEffectEvent[];
  recentSounds: WorldSoundEvent[];
  recentTracers: ShotTracer[];
  killFeed: KillFeedItem[];
}
