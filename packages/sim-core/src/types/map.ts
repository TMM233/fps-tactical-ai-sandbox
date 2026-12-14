import type { Team, UtilityId, Vec3, ZoneId } from './common.js';

export type MaterialKind = 'sandstone' | 'wood' | 'crate' | 'metal' | 'concrete';

export interface BoxCollider {
  id: string;
  min: Vec3;
  max: Vec3;
  material: MaterialKind;
  blocksSight: boolean;
  blocksMove: boolean;
}

export interface RampCollider {
  id: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  yAtMin: number;
  yAtMax: number;
  axis: 'x' | 'z';
  material: MaterialKind;
}

export interface ZoneVolume {
  id: ZoneId;
  label: string;
  min: Vec3;
  max: Vec3;
  center: Vec3;
  neighbors: ZoneId[];
  tacticalPoints: Vec3[];
}

export interface NavNode {
  id: number;
  pos: Vec3;
  zoneId: ZoneId;
  neighbors: number[];
  isCover?: boolean;
}

export interface BombSiteDef {
  id: 'A' | 'B';
  zoneId: ZoneId;
  min: Vec3;
  max: Vec3;
  center: Vec3;
}

export interface SpawnPoint {
  pos: Vec3;
  yaw: number;
  zoneId: ZoneId;
}

export interface SightlineHint {
  fromZone: ZoneId;
  toZone: ZoneId;
  fromPos: Vec3;
  lookPoint: Vec3;
}

export type UtilityLineupPurpose =
  | 'isolate_choke'
  | 'clear_cover'
  | 'pop_flash'
  | 'anti_rush'
  | 'post_plant_seal'
  | 'retake_clear';

export interface UtilityLineup {
  id: string;
  name: string;
  side: Team;
  utility: UtilityId;
  standPos: Vec3;
  aimYaw: number;
  aimPitch: number;
  targetZone: ZoneId;
  targetPos: Vec3;
  purpose: UtilityLineupPurpose;
  /** Optional tactical execute group (e.g., 'T_Execute_B', 'T_Split_A', 'CT_Hold_B') */
  executeGroup?: string;
}

export interface MapBounds {
  min: Vec3;
  max: Vec3;
}

export interface MapDefinition {
  id: string;
  name: string;
  bounds: MapBounds;
  floorY: number;
  boxes: BoxCollider[];
  ramps: RampCollider[];
  zones: ZoneVolume[];
  navNodes: NavNode[];
  bombSites: BombSiteDef[];
  ctSpawns: SpawnPoint[];
  tSpawns: SpawnPoint[];
  tdmSpawns: SpawnPoint[];
  sightlines: SightlineHint[];
  lineups?: UtilityLineup[];
}

/**
 * Static public map metadata shared with Bots, HUD, and RL wrappers.
 */
export interface MapMetadata {
  id: string;
  name: string;
  bounds: MapBounds;
  zones: ZoneVolume[];
  navNodes: NavNode[];
  bombSites: BombSiteDef[];
  sightlines: SightlineHint[];
  lineups?: UtilityLineup[];
}

export interface RaycastHit {
  hit: boolean;
  distance: number;
  point: Vec3;
  normal: Vec3;
  material?: MaterialKind;
  blockedBySmoke?: boolean;
}

/**
 * Dense opaque inner core ratio of a bloomed smoke cloud (`0.78 * 3.6m ≈ 2.81m`, i.e. 5.6m opaque diameter).
 * The outer rim (`0.78 R .. 1.00 R`, ~0.8m wide) is translucent wispy smoke edge where silhouettes & grazing
 * sightlines can still spot enemies — matching real CS2 smoke edges instead of a hard solid wall!
 */
export const SMOKE_OPAQUE_CORE_RATIO = 0.78;
/** Final dissipation window (seconds) during which a smoke thins out & becomes see-through like CS2. */
export const SMOKE_FADE_OUT_SECONDS = 2.2;

export interface SmokeOccluder {
  pos: Vec3;
  radius: number;
  remainingSeconds?: number;
  bloomProgress?: number;
}

/**
 * Returns the effective opaque LOS-blocking core radius of a smoke cloud.
 * - Full bloom: `radius * SMOKE_OPAQUE_CORE_RATIO` (seals 2–5m chokes while keeping the outer ~0.8m edge see-through).
 * - Last `SMOKE_FADE_OUT_SECONDS` (2.2s): smoothly shrinks & turns completely transparent below `0.25` fade factor (~0.55s left).
 */
export function getEffectiveSmokeOpaqueRadius(s: Readonly<SmokeOccluder>): number {
  if (s.radius <= 0.05) return 0;
  let fadeFactor = 1;
  if (s.remainingSeconds !== undefined && s.remainingSeconds < SMOKE_FADE_OUT_SECONDS) {
    fadeFactor = Math.max(0, Math.min(1, s.remainingSeconds / SMOKE_FADE_OUT_SECONDS));
    if (fadeFactor <= 0.25) return 0;
  }
  return s.radius * SMOKE_OPAQUE_CORE_RATIO * Math.sqrt(fadeFactor);
}

export interface MapBackend {
  readonly def: MapDefinition;
  readonly metadata: MapMetadata;
  raycast(
    origin: Vec3,
    dir: Vec3,
    maxDistance: number,
    smokes?: readonly SmokeOccluder[],
  ): RaycastHit;
  hasLineOfSight(
    from: Vec3,
    to: Vec3,
    smokes?: readonly SmokeOccluder[],
  ): boolean;
  groundHeight(x: number, z: number, currentY: number): number;
  resolveHorizontalMove(
    pos: Vec3,
    deltaX: number,
    deltaZ: number,
    radius: number,
    height: number,
  ): Vec3;
  zoneAt(pos: Vec3): ZoneId;
  nearestNavNode(pos: Vec3): NavNode;
}
