import {
  MAX_TURN_PITCH_PER_TICK,
  MAX_TURN_YAW_PER_TICK,
  TICK_RATE,
  UTILITY_MAX_PER_KIND,
  UTILITY_MAX_TOTAL,
  cloneEmptyAction,
  sanitizeAction,
  solveBallisticThrow,
  solveSkyFlashThrow,
  solveThroughDoorFlashThrow,
  type AgentAction,
  type AgentController,
  type AgentDecisionResult,
  type BeliefEntry,
  type BeliefState,
  type BombSiteDef,
  type DecisionTrace,
  type EquipSlot,
  type FlashCallout,
  type HeardSoundInfo,
  type MapMetadata,
  type RoleAssignment,
  type SelfStructuredState,
  type SightlineHint,
  type Team,
  type TeamEvent,
  type TeamPlan,
  type TeamProfile,
  type TeamStructuredObservation,
  type UtilityId,
  type UtilityLineup,
  type Vec3,
  type VisibleEnemyInfo,
  type ZoneId,
} from '@sandbox/sim-core';
import { AiRng } from '../rng.js';
import {
  cloneVec3,
  distanceXZ,
  findNavPathDetailed,
  findNearestNavNode,
  findZoneCenter,
  type NavAvoidHazards,
} from '../nav/astar.js';
import { computeCornerSeamPreAim } from './preAim.js';
import {
  canEnemyPhysicallyBeAt,
  earliestEnemyArrivalSec,
  getRoundElapsedSeconds,
  isLikelyAllySoundTrail,
  isUtilityTimelyForContact,
  predictEnemyFrontlinePos,
} from './timingModel.js';

const CONTESTED_UTILITY_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'SITE_A',
  'SITE_B',
  'A_LONG',
  'A_SHORT',
  'A_DOORS',
  'B_TUNNEL',
  'MID',
  'CT_MID',
]);

const UTILITY_WALL_CLEARANCE_MIN = 5.5;
const FLASH_WALL_CLEARANCE_MAX = 10.5;
const FREEHAND_MOLOTOV_HE_MIN_DIST = 8.5;
const FREEHAND_MOLOTOV_HE_TEAMMATE_RADIUS = 5.5;
const FREEHAND_UTILITY_COOLDOWN_MIN_TICKS = Math.round(4.5 * TICK_RATE); // >= 4.5s between improvised throws
const FREEHAND_UTILITY_COOLDOWN_MAX_TICKS = Math.round(6.8 * TICK_RATE);
const FLASH_STAGGER_RADIUS = 14.0;
const FLASH_STAGGER_WINDOW_TICKS = Math.round(2.0 * TICK_RATE); // 2.0s anti-overlap chain flash window
const SMOKE_OVERLAP_RADIUS = 4.5;
const FIRE_OVERLAP_RADIUS = 4.0;
const FIRE_EVADE_MARGIN = 0.9;
const FIRE_EVADE_MAX_Y_DIFF = 1.3;
const FLASH_FUSE_TICKS = Math.round(1.4 * TICK_RATE); // 90 ticks (exact 1.40s fuse)
const FLASH_DODGE_LEAD_TICKS = 28; // ~0.44s pre-pop reaction window
const FLASH_DODGE_FOV_RAD = (78 * Math.PI) / 180;
const FLASH_DODGE_TURN_RAD = (125 * Math.PI) / 180;
const OWN_FLASH_TURN_LEAD_TICKS = 30; // final ~0.47s before own flash pops (yaw + look down)
const OWN_FLASH_TURN_TRAIL_TICKS = 4;
const ANTI_SELF_FLASH_TURN_RAD = (130 * Math.PI) / 180;
const REFRAG_SWING_TICKS = Math.round(2.2 * TICK_RATE); // ~141 ticks
const AWP_CLOSE_RANGE_METERS = 7.5;

const STUCK_WINDOW_TICKS = 48; // ~0.75s rolling progress check (fast reaction without false triggers)
const STUCK_MIN_DISP_RUN_METERS = 0.42;
const STUCK_MIN_DISP_WALK_METERS = 0.22;
const STUCK_BLOCK_NODE_TICKS = 192; // 3.0s blacklist
const STUCK_ESCAPE_TICKS = 38; // ~0.60s open-sector escape steer (clears 2.8m stone cubes!)

const SWIPE_MAX_YAW_PER_TICK = 0.115; // ~422 deg/s fast arm swipe
const SWIPE_MAX_PITCH_PER_TICK = 0.055;
const OFF_ANGLE_INNER_RAD = (20 * Math.PI) / 180;
const OFF_ANGLE_WIDE_RAD = (45 * Math.PI) / 180;
const OFF_ANGLE_FLANK_RAD = (135 * Math.PI) / 180;
const FLICK_OVERSHOOT_THRESHOLD_RAD = (25 * Math.PI) / 180;
const MICRO_SWAY_ERR_THRESHOLD_RAD = (8 * Math.PI) / 180;

type AimMode = 'nav' | 'combat' | 'swipe';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function wrapAngle(rad: number): number {
  let a = (rad + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

function desiredYaw(from: Vec3, to: Vec3): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

function desiredPitch(fromEye: Vec3, toTarget: Vec3): number {
  const horiz = Math.hypot(toTarget.x - fromEye.x, toTarget.z - fromEye.z);
  return Math.atan2(toTarget.y - fromEye.y, Math.max(0.001, horiz));
}

function worldDirToLocalMove(
  wx: number,
  wz: number,
  yaw: number,
): { moveForward: number; moveRight: number } {
  const len = Math.hypot(wx, wz);
  if (len < 1e-6) return { moveForward: 0, moveRight: 0 };
  const nx = wx / len;
  const nz = wz / len;
  const sinY = Math.sin(yaw);
  const cosY = Math.cos(yaw);
  const moveForward = nx * -sinY + nz * -cosY;
  const moveRight = nx * cosY + nz * -sinY;
  const mag = Math.hypot(moveForward, moveRight);
  if (mag > 1) {
    return { moveForward: moveForward / mag, moveRight: moveRight / mag };
  }
  return { moveForward, moveRight };
}

function slotForUtility(kind: UtilityId): EquipSlot {
  if (kind === 'smoke') return 4;
  if (kind === 'flash') return 5;
  if (kind === 'molotov') return 6;
  return 7;
}

function utilityForSlot(slot: EquipSlot): UtilityId | null {
  if (slot === 4) return 'smoke';
  if (slot === 5) return 'flash';
  if (slot === 6) return 'molotov';
  if (slot === 7) return 'he';
  return null;
}

function countSelfUtility(self: SelfStructuredState, kind: UtilityId): number {
  if (kind === 'smoke') return self.smokes;
  if (kind === 'flash') return self.flashes;
  if (kind === 'molotov') return self.molotovs;
  return self.hes;
}

function totalSelfUtility(self: SelfStructuredState): number {
  return self.smokes + self.flashes + self.molotovs + self.hes;
}

/**
 * Contextually chooses between:
 * - **Low Through-Door Flash (`door_low`)**: when throwing through low doorway lintels or roofed tunnels
 *   (B Doors 3.4m, Mid Double Doors 3.6m, B Tunnel 3.6m, B Window 3.8m, A Doors 4.8-5.2m) so the flash
 *   sails cleanly UNDER the door header instead of bouncing back off the lintel.
 * - **High Sky Pop-Flash (`sky_high`)**: when throwing across open-sky lanes or uphill over ramps/parapets
 *   (e.g. Mid -> A Short, A Long -> Site A, A Short -> Site A, open Site B) so the flash detonates cleanly
 *   in mid-air above the target.
 */
function solveContextualFlashThrow(
  eyePos: Readonly<Vec3>,
  selfPos: Readonly<Vec3>,
  selfZone: ZoneId,
  targetPos: Readonly<Vec3>,
  mapMeta: MapMetadata,
): { yaw: number; pitch: number; mode: 'door_low' | 'sky_high' } {
  const targetZone = resolveZoneAtPos(mapMeta, targetPos);
  const horizDist = distanceXZ(selfPos, targetPos);

  const isBTunnel = selfZone === 'B_TUNNEL' || targetZone === 'B_TUNNEL';
  const isMidDoors =
    (selfZone === 'MID' && targetZone === 'CT_MID') ||
    (selfZone === 'CT_MID' && targetZone === 'MID');
  const isBDoorsOrWindow =
    (selfZone === 'SITE_B' && (targetZone === 'CT_MID' || targetZone === 'CT_SPAWN')) ||
    ((selfZone === 'CT_MID' || selfZone === 'CT_SPAWN') && targetZone === 'SITE_B');
  const isADoors = selfZone === 'A_DOORS' || targetZone === 'A_DOORS';
  const isCloseCtAArch =
    ((selfZone === 'CT_SPAWN' && targetZone === 'SITE_A') ||
      (selfZone === 'SITE_A' && targetZone === 'CT_SPAWN')) &&
    horizDist <= 9.5;

  // ONLY use low through-door flash when close (<= 9.5m) or physically inside tight doorway/tunnel zones
  // (B_TUNNEL / A_DOORS), with pitch strictly clamped to [+0.08, +0.22] so low flashes fly cleanly at
  // chest/head height without bouncing off the floor into the thrower's face! Open Mid uses sky_high!
  const inTightDoorwayZone = selfZone === 'B_TUNNEL' || selfZone === 'A_DOORS';
  const closeDoorwayThrow =
    horizDist <= 9.5 && (isBTunnel || isMidDoors || isBDoorsOrWindow || isADoors || isCloseCtAArch);

  if (inTightDoorwayZone || closeDoorwayThrow) {
    const ceilingY = isBDoorsOrWindow
      ? 3.3
      : isBTunnel || isMidDoors
        ? 3.5
        : isADoors
          ? 4.6
          : 5.5;
    const sol = solveThroughDoorFlashThrow(eyePos, targetPos, ceilingY);
    return {
      yaw: sol.yaw,
      pitch: clamp(sol.pitch, 0.08, 0.22),
      mode: 'door_low',
    };
  }

  const sol = solveSkyFlashThrow(eyePos, targetPos);
  const closeFlatOpen = horizDist < 9.5 && targetPos.y <= selfPos.y + 0.5;
  return {
    yaw: sol.yaw,
    pitch: clamp(sol.pitch, 0.22, closeFlatOpen ? 0.36 : 1.08),
    mode: 'sky_high',
  };
}

function segmentDistXZ(a: Vec3, b: Vec3, p: Vec3): number {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq < 1e-6) return Math.hypot(p.x - a.x, p.z - a.z);
  const t = clamp(((p.x - a.x) * abx + (p.z - a.z) * abz) / abLenSq, 0, 1);
  const cx = a.x + abx * t;
  const cz = a.z + abz * t;
  return Math.hypot(p.x - cx, p.z - cz);
}

function resolveZoneAtPos(mapMeta: MapMetadata, pos: Vec3): ZoneId {
  for (let i = 0; i < mapMeta.zones.length; i++) {
    const z = mapMeta.zones[i];
    if (
      pos.x >= z.min.x &&
      pos.x <= z.max.x &&
      pos.z >= z.min.z &&
      pos.z <= z.max.z &&
      pos.y >= z.min.y - 1.5 &&
      pos.y <= z.max.y + 1.5
    ) {
      return z.id;
    }
  }
  let best: ZoneId = 'MID';
  let bestDist = Infinity;
  for (let i = 0; i < mapMeta.zones.length; i++) {
    const z = mapMeta.zones[i];
    const d = distanceXZ(pos, z.center);
    if (d < bestDist) {
      bestDist = d;
      best = z.id;
    }
  }
  return best;
}

function getBombSiteCenter(mapMeta: MapMetadata, site: 'A' | 'B'): Vec3 {
  const def = mapMeta.bombSites.find((s) => s.id === site);
  if (def) return cloneVec3(def.center);
  return findZoneCenter(mapMeta, site === 'A' ? 'SITE_A' : 'SITE_B');
}

function isInsideBombSite(pos: Vec3, site: BombSiteDef): boolean {
  // Strictly INSET from sim-core's exact bomb site AABB so the carrier NEVER stops on the
  // outer boundary where sim-core rejects planting (prevents 0%-progress plant deadlocks!).
  const insetX = Math.min(0.45, Math.max(0.15, (site.max.x - site.min.x) * 0.1));
  const insetZ = Math.min(0.45, Math.max(0.15, (site.max.z - site.min.z) * 0.1));
  return (
    pos.x >= site.min.x + insetX &&
    pos.x <= site.max.x - insetX &&
    pos.z >= site.min.z + insetZ &&
    pos.z <= site.max.z - insetZ &&
    pos.y >= site.min.y - 0.25 &&
    pos.y <= site.max.y + 0.35
  );
}

function zoneAudioKey(zoneId: ZoneId): number {
  let hash = 0;
  for (let i = 0; i < zoneId.length; i++) {
    hash = (hash * 31 + zoneId.charCodeAt(i)) | 0;
  }
  return -(1000 + (Math.abs(hash) % 9000));
}

function extractIglTag(plan?: TeamPlan): string | null {
  if (!plan?.reason) return null;
  const match = plan.reason.match(/\[IGL [^\]]+\]/u);
  return match ? match[0] : null;
}

function rayIdxForBearing(bearing: number, yaw: number, count = 16): number {
  const rel = wrapAngle(bearing - yaw);
  const norm = rel < 0 ? rel + 2 * Math.PI : rel;
  return Math.round((norm / (2 * Math.PI)) * count) % count;
}

function hasUtilityWallClearance(
  obs: TeamStructuredObservation,
  throwYaw: number,
  centerMinDist = UTILITY_WALL_CLEARANCE_MIN,
  sideMinDist = UTILITY_WALL_CLEARANCE_MIN,
): boolean {
  const rays = obs.localRayDistances;
  if (!rays || rays.length < 16) return true;
  const centerIdx = rayIdxForBearing(throwYaw, obs.self.yaw, rays.length);
  const leftIdx = (centerIdx + 1) % rays.length;
  const rightIdx = (centerIdx + rays.length - 1) % rays.length;
  return (
    rays[centerIdx] >= centerMinDist &&
    rays[leftIdx] >= sideMinDist &&
    rays[rightIdx] >= sideMinDist
  );
}

function hasForwardWallClearance(
  obs: TeamStructuredObservation,
  centerMinDist = UTILITY_WALL_CLEARANCE_MIN,
  sideMinDist = UTILITY_WALL_CLEARANCE_MIN,
): boolean {
  const rays = obs.localRayDistances;
  if (!rays || rays.length < 16) return true;
  return rays[0] >= centerMinDist && rays[1] >= sideMinDist && rays[15] >= sideMinDist;
}

/**
 * Strict freehand (non-lineup) utility safety gate:
 * - Flash (slot 5): requires forward/throw ray >= min(targetDist * 0.8, 10.5) (min 5.5m) so it won't bounce off near walls.
 * - Molotov (slot 6) & HE (slot 7): requires targetDist >= 8.5m, NO alive teammate within 5.5m of targetPos,
 *   and clear ray along throw yaw >= targetDist - 0.8m (no wall bounce-back self-burn / teamkill!).
 * - Smoke (slot 4): requires near-wall clearance >= 5.5m.
 */
function isFreehandUtilitySafe(
  obs: TeamStructuredObservation,
  slot: EquipSlot,
  targetPos: Vec3,
  throwYaw: number,
  checkForwardRay = false,
  throwPitch = 0,
  minMolotovHeDist = FREEHAND_MOLOTOV_HE_MIN_DIST,
): { safe: boolean; reason: string } {
  const targetDist = distanceXZ(obs.self.pos, targetPos);

  if (slot === 6 || slot === 7) {
    if (targetDist < minMolotovHeDist) {
      return {
        safe: false,
        reason: `Aborted freehand ${slot === 6 ? 'molotov' : 'HE'} (target ${targetDist.toFixed(1)}m < ${minMolotovHeDist.toFixed(1)}m self-damage floor)`,
      };
    }
    for (let i = 0; i < obs.teammates.length; i++) {
      const mate = obs.teammates[i];
      if (mate.alive && distanceXZ(mate.pos, targetPos) < FREEHAND_MOLOTOV_HE_TEAMMATE_RADIUS) {
        return {
          safe: false,
          reason: `Aborted freehand ${slot === 6 ? 'molotov' : 'HE'} (alive teammate #${mate.id} within 5.5m of target)`,
        };
      }
    }
    const reqCenter = Math.min(24.0, Math.max(UTILITY_WALL_CLEARANCE_MIN, targetDist - 0.8));
    const reqSide = Math.min(3.5, reqCenter);
    const yawClear = hasUtilityWallClearance(obs, throwYaw, reqCenter, reqSide);
    const fwdClear = !checkForwardRay || hasForwardWallClearance(obs, reqCenter, reqSide);
    if (!yawClear || !fwdClear) {
      return {
        safe: false,
        reason: `Aborted freehand ${slot === 6 ? 'molotov' : 'HE'} (ray obstacle < ${reqCenter.toFixed(1)}m wall bounce risk)`,
      };
    }
    return { safe: true, reason: 'ok' };
  }

  if (slot === 5) {
    // High-arc sky pop-flashes (>= 22 deg) soar over low ramps, crates, and parapets
    // (e.g. Mid -> A Short), EXCEPT inside roofed B_TUNNEL where overhead beams (y=5.4m)
    // and exit lintel (y=3.6m) deflect high flashes back into the thrower's face!
    const isHighSkyFlash = throwPitch >= 0.38 && obs.self.zoneId !== 'B_TUNNEL';
    const reqCenter = isHighSkyFlash
      ? 3.0
      : Math.max(UTILITY_WALL_CLEARANCE_MIN, Math.min(targetDist * 0.8, FLASH_WALL_CLEARANCE_MAX));
    const reqSide = isHighSkyFlash ? 2.4 : UTILITY_WALL_CLEARANCE_MIN;
    const yawClear = hasUtilityWallClearance(obs, throwYaw, reqCenter, reqSide);
    const fwdClear = !checkForwardRay || hasForwardWallClearance(obs, reqCenter, reqSide);
    if (!yawClear || !fwdClear) {
      return {
        safe: false,
        reason: `Aborted freehand flash (ray clearance < ${reqCenter.toFixed(1)}m near-wall bounce risk)`,
      };
    }
    return { safe: true, reason: 'ok' };
  }

  // Smoke (slot 4)
  const reqSide = 4.0;
  const yawClear = hasUtilityWallClearance(obs, throwYaw, UTILITY_WALL_CLEARANCE_MIN, reqSide);
  const fwdClear = !checkForwardRay || hasForwardWallClearance(obs, UTILITY_WALL_CLEARANCE_MIN, reqSide);
  if (!yawClear || !fwdClear) {
    return {
      safe: false,
      reason: 'Aborted freehand smoke (<5.5m near-wall obstacle)',
    };
  }
  return { safe: true, reason: 'ok' };
}

function isFlashStaggerLocked(
  plan: TeamPlan | undefined,
  targetPos: Vec3,
  tick: number,
  selfTeam: TeamStructuredObservation['self']['team'],
): boolean {
  const callouts = plan?.activeFlashCallouts;
  if (!callouts || callouts.length === 0) return false;
  for (let i = 0; i < callouts.length; i++) {
    const c = callouts[i];
    if (c.team !== selfTeam || tick < c.availableAtTick) continue;
    if (
      distanceXZ(targetPos, c.estimatedPopPos) < FLASH_STAGGER_RADIUS &&
      tick < c.estimatedPopTick + FLASH_STAGGER_WINDOW_TICKS
    ) {
      return true;
    }
  }
  return false;
}

function isSmokeOverlapping(
  obs: TeamStructuredObservation,
  targetPos: Vec3,
  smokeFirstSeenSimTime?: ReadonlyMap<number, number>,
): boolean {
  for (let i = 0; i < obs.visibleSmokes.length; i++) {
    const sm = obs.visibleSmokes[i];
    if (distanceXZ(targetPos, sm.pos) < SMOKE_OVERLAP_RADIUS) {
      // Allow layered re-smoke when existing smoke is about to fade (age >= 13.8s)!
      const firstSeen = smokeFirstSeenSimTime?.get(sm.id);
      const ageSec = firstSeen !== undefined ? Math.max(0, obs.simTime - firstSeen) : 0;
      if (ageSec >= 13.8) continue;
      return true;
    }
  }
  return false;
}

function isFireOverlapping(obs: TeamStructuredObservation, targetPos: Vec3): boolean {
  for (let i = 0; i < obs.visibleFires.length; i++) {
    if (distanceXZ(targetPos, obs.visibleFires[i].pos) < FIRE_OVERLAP_RADIUS) {
      return true;
    }
  }
  return false;
}

function estimateFlashPopPos(selfPos: Vec3, targetPos: Vec3): Vec3 {
  const d = distanceXZ(selfPos, targetPos);
  if (d <= 20) return { x: targetPos.x, y: targetPos.y + 1.8, z: targetPos.z };
  const scale = 18 / Math.max(1, d);
  return {
    x: selfPos.x + (targetPos.x - selfPos.x) * scale,
    y: selfPos.y + 2.0,
    z: selfPos.z + (targetPos.z - selfPos.z) * scale,
  };
}

export class V0BotController implements AgentController {
  readonly agentId: number;
  readonly controllerKind = 'bot_v0' as const;

  private profile: TeamProfile;
  private rng: AiRng;
  private beliefState: BeliefState;
  private pendingTeamEvents: TeamEvent[] = [];

  private lastRound = -1;
  private lastTick = -1;
  private wasAlive = true;
  private roundStartRemaining = 115;

  // Reaction tracking, smoke mental countdown & linear belief decay
  private enemyFirstSeenTick = new Map<number, number>();
  private enemyLastSeenTick = new Map<number, number>();
  private enemyAcquireAngleOffset = new Map<number, number>();
  private beliefBaseConf = new Map<number, number>();
  private smokeFirstSeenSimTime = new Map<number, number>();

  // Humanized low-eDPI damped mouse kinematics + silky-smooth walking crosshair filter
  private aimYawVel = 0;
  private aimPitchVel = 0;
  private microSwayPhase = 0;
  private flickOvershootYaw = 0;
  private flickOvershootTargetId: number | null = null;
  private activeTargetId: number | null = null;
  private navSmoothYaw: number | null = null;
  private navSmoothPitch: number | null = null;
  private cachedNavSeamYaw: number | null = null;
  private cachedNavSeamPitch = 0;
  private cachedNavBaseYaw: number | null = null;
  private nextNavSeamTick = 0;

  // World-space holding-angle aim latch (breaks 64Hz body-relative ray feedback oscillation!)
  private holdLockedYaw: number | null = null;
  private holdLockedPitch: number | null = null;
  private holdAnchorPos: Vec3 | null = null;
  private holdAnchorBaseYaw: number | null = null;
  private holdAnchorSource: string | null = null;
  private holdLockedAtTick = -999;
  private holdWallCheckDone = false;
  private backstabSnapUntilTick = -1;
  private backstabSnapPos: Vec3 | null = null;

  // Trade-frag (refrag + contact-swing) tracking
  private prevTeammates = new Map<
    number,
    { alive: boolean; hp: number; pos: Vec3; yaw: number; zoneId: ZoneId }
  >();
  private refragUntilTick = -1;
  private refragTargetPos: Vec3 | null = null;
  private refragAimPos: Vec3 | null = null;
  private refragDeadMateId: number | null = null;
  private refragDeadMatePos: Vec3 | null = null;
  private refragPendingUntilTick = -1;

  // Non-suicidal engagement state (tuck cover -> wait for ally -> sync double peek / fall back)
  private tuckWaitUntilTick = -1;
  private tuckLastThreatPos: Vec3 | null = null;
  private doublePeekUntilTick = -1;
  private fallBackUntilTick = -1;
  private lastBackupEmitTick = -999;
  private rememberedAwps = new Map<number, { pos: Vec3; untilTick: number }>();

  // Cover jiggle-peek / info-peeking (`info_jiggle_peek`)
  private infoPeekPhase: 'idle' | 'peek_out' | 'snap_back' = 'idle';
  private infoPeekTicksLeft = 0;
  private infoPeekDir: -1 | 1 = 1;
  private nextInfoPeekTick = 0;
  private infoPeekSpottedCount = 0;

  // Aim jitter, burst control & AWP close-range swap
  private aimJitterYaw = 0;
  private aimJitterPitch = 0;
  private nextAimJitterTick = 0;
  private burstTickCounter = 0;
  private combatCrouchStartTick = -1;
  private combatCrouchUntilTick = -1;
  private combatCrouchCooldownUntilTick = -1;
  private lastCombatTargetId: number | null = null;
  private combatStrafeDir = 1;
  private switchedFromAwp = false;
  private lastScopePulseTick = -999;
  private lastAwpShotTick = -999;
  private prevAwpAmmo = -1;
  private prevCombatAmmo = -1;
  private prevCombatWeapon: string | null = null;
  private combatPressureTargetId: number | null = null;
  private combatPressureLastSeenTick = -999;
  private combatTargetFirstShotTick = -1;
  private combatTargetShotsFired = 0;
  private combatPressureOriginPos: Vec3 | null = null;
  private repositionAngleStartTick = -1;
  private repositionAngleUntilTick = -1;
  private repositionAngleSide: -1 | 1 = 1;
  private repositionAngleForwardBias = 0;
  private repositionAngleMode: 'widen' | 'retreat_cover' = 'widen';
  private repositionAngleCooldownUntilTick = -1;

  // Zero-stuck A* path cache, rolling progress window, node blacklist & open-ray escape
  private cachedPath: Vec3[] = [];
  private cachedPathNodeIds: number[] = [];
  private cachedPathTarget: Vec3 | null = null;
  private pathIndex = 0;

  private navProgressSamples: Array<{ tick: number; pos: Vec3; walking: boolean }> = [];
  private blockedNavNodes = new Map<number, number>(); // nodeId -> expireTick
  private stuckEscapeUntilTick = -1;
  private stuckEscapeDir: { x: number; z: number } = { x: 0, z: -1 };
  private lastAvoidSign: -1 | 1 = 1;
  private lastStuckTriggerTick = -999;
  private stuckFlipParity: -1 | 1 = 1;
  private tradePullActive = false;
  private universalStallSamples: Array<{ tick: number; pos: Vec3; spd: number }> = [];
  private universalEscapeUntilTick = -1;
  private universalEscapeDir: { x: number; z: number } = { x: 0, z: -1 };

  // Utility state machine, lineups, anti-self-flash & teammate backflash dodge/reswing
  private utilityPhase: 'idle' | 'equipping' | 'throwing' | 'returning' = 'idle';
  private utilitySlot: EquipSlot = 4;
  private utilityTargetPos: Vec3 | null = null;
  private utilityExplicitYaw: number | null = null;
  private utilityExplicitPitch: number | null = null;
  private utilityIsCounterClear = false;
  private utilityIsDefuseDenial = false;
  private utilityIsPickupDenial = false;
  private utilityActiveLineupId: string | null = null;
  private utilityTimeoutTick = 0;
  private utilityThrowTicksLeft = 0;
  private utilityCooldownUntilTick = 0;
  private freehandUtilityCooldownUntilTick = 0;
  private nextUtilityCheckTick = 0;
  private thrownLineupIds = new Set<string>();

  private ownFlashPopTick = -1;
  private flashAvoidYaw = 0;
  private flashThrownAtTick = -999;
  private reswingAfterFlashPos: Vec3 | null = null;
  private reswingAfterFlashUntilTick = -1;

  // Fire / smoke-escape hysteresis & CT tap-defuse bait state
  private evadeFireUntilTick = -1;
  private evadeFirePos: Vec3 | null = null;
  private evadeFireRadius = 2.8;
  private smokeEscapeUntilTick = -1;
  private smokeEscapePos: Vec3 | null = null;
  private smokeEscapeRadius = 3.6;
  private smokeEscapeAnchorPos: Vec3 | null = null;
  private smokeEscapeAnchorTick = -1;
  private smokeEscapeFallbackNode: Vec3 | null = null;
  private smokeEscapeSidestepUntilTick = -1;
  private smokeEscapeSidestepYaw = 0;
  private smokeEscapeRetryCount = 0;
  private hasFakeDefusedThisRound = false;
  private fakeDefuseTapTicksLeft = 0;
  private fakeDefuseBaitUntilTick = -1;

  private lastPlanId = '';
  private lastPlanName = '';
  private plantZeroProgressTicks = 0;
  private forcePlantCenterUntilTick = -1;
  private defuseZeroProgressTicks = 0;
  private coverHugActive = false;

  constructor(agentId: number, profile: TeamProfile, seed: number) {
    this.agentId = agentId;
    this.profile = {
      ...profile,
      decision: { ...profile.decision },
      team: { ...profile.team },
      individual: { ...profile.individual },
    };
    this.rng = new AiRng(seed);
    this.beliefState = this.createEmptyBeliefState();
  }

  private createEmptyBeliefState(): BeliefState {
    return {
      agentId: this.agentId,
      updatedAtTick: 0,
      enemyBeliefs: [],
      clearedZones: [],
      currentPlanSummary: 'Initializing',
      lastPlanCancelReason: null,
    };
  }

  setProfile(profile: TeamProfile): void {
    this.profile = {
      ...profile,
      decision: { ...profile.decision },
      team: { ...profile.team },
      individual: { ...profile.individual },
    };
  }

  getBeliefState(): BeliefState {
    return {
      ...this.beliefState,
      enemyBeliefs: this.beliefState.enemyBeliefs.map((b) => ({ ...b, pos: cloneVec3(b.pos) })),
      clearedZones: this.beliefState.clearedZones.map((c) => ({ ...c })),
    };
  }

  /**
   * Drains bot-emitted legal team events (flash_callout, utility_spent, backup_requested)
   * so BotMatchOrchestrator can route them strictly into this bot's own TeamController.
   */
  drainPendingTeamEvents(): TeamEvent[] {
    if (this.pendingTeamEvents.length === 0) return [];
    const out = this.pendingTeamEvents;
    this.pendingTeamEvents = [];
    return out;
  }

  private emitTeamEvent(ev: TeamEvent): void {
    this.pendingTeamEvents.push(ev);
  }

  reset(seed: number): void {
    this.rng = new AiRng(seed);
    this.lastRound = -1;
    this.lastTick = -1;
    this.wasAlive = true;
    this.pendingTeamEvents = [];
    this.resetRoundState();
  }

  private resetRoundState(): void {
    this.beliefState = this.createEmptyBeliefState();
    this.enemyFirstSeenTick.clear();
    this.enemyLastSeenTick.clear();
    this.enemyAcquireAngleOffset.clear();
    this.beliefBaseConf.clear();
    this.smokeFirstSeenSimTime.clear();
    this.prevTeammates.clear();
    this.refragUntilTick = -1;
    this.refragTargetPos = null;
    this.refragAimPos = null;
    this.refragDeadMateId = null;
    this.refragDeadMatePos = null;
    this.refragPendingUntilTick = -1;

    this.tuckWaitUntilTick = -1;
    this.tuckLastThreatPos = null;
    this.doublePeekUntilTick = -1;
    this.fallBackUntilTick = -1;
    this.lastBackupEmitTick = -999;
    this.rememberedAwps.clear();

    this.infoPeekPhase = 'idle';
    this.infoPeekTicksLeft = 0;
    this.infoPeekDir = 1;
    this.nextInfoPeekTick = 0;
    this.infoPeekSpottedCount = 0;

    this.aimYawVel = 0;
    this.aimPitchVel = 0;
    this.microSwayPhase = this.rng.range(0, Math.PI * 2);
    this.flickOvershootYaw = 0;
    this.flickOvershootTargetId = null;
    this.activeTargetId = null;
    this.navSmoothYaw = null;
    this.navSmoothPitch = null;
    this.cachedNavSeamYaw = null;
    this.cachedNavSeamPitch = 0;
    this.cachedNavBaseYaw = null;
    this.nextNavSeamTick = 0;
    this.clearHoldAimLock();
    this.backstabSnapUntilTick = -1;
    this.backstabSnapPos = null;

    this.aimJitterYaw = 0;
    this.aimJitterPitch = 0;
    this.nextAimJitterTick = 0;
    this.burstTickCounter = 0;
    this.combatCrouchStartTick = -1;
    this.combatCrouchUntilTick = -1;
    this.combatCrouchCooldownUntilTick = -1;
    this.lastCombatTargetId = null;
    this.combatStrafeDir = this.rng.chance(0.5) ? 1 : -1;
    this.switchedFromAwp = false;
    this.lastScopePulseTick = -999;
    this.lastAwpShotTick = -999;
    this.prevAwpAmmo = -1;
    this.prevCombatAmmo = -1;
    this.prevCombatWeapon = null;
    this.combatPressureTargetId = null;
    this.combatPressureLastSeenTick = -999;
    this.combatTargetFirstShotTick = -1;
    this.combatTargetShotsFired = 0;
    this.combatPressureOriginPos = null;
    this.repositionAngleStartTick = -1;
    this.repositionAngleUntilTick = -1;
    this.repositionAngleSide = 1;
    this.repositionAngleForwardBias = 0;
    this.repositionAngleMode = 'widen';
    this.repositionAngleCooldownUntilTick = -1;

    this.cachedPath = [];
    this.cachedPathNodeIds = [];
    this.cachedPathTarget = null;
    this.pathIndex = 0;
    this.navProgressSamples = [];
    this.blockedNavNodes.clear();
    this.stuckEscapeUntilTick = -1;
    this.lastAvoidSign = 1;
    this.lastStuckTriggerTick = -999;
    this.stuckFlipParity = 1;
    this.tradePullActive = false;
    this.universalStallSamples = [];
    this.universalEscapeUntilTick = -1;

    this.utilityPhase = 'idle';
    this.utilityTargetPos = null;
    this.utilityExplicitYaw = null;
    this.utilityExplicitPitch = null;
    this.utilityIsCounterClear = false;
    this.utilityIsDefuseDenial = false;
    this.utilityIsPickupDenial = false;
    this.utilityActiveLineupId = null;
    this.utilityTimeoutTick = 0;
    this.utilityThrowTicksLeft = 0;
    this.utilityCooldownUntilTick = 0;
    this.freehandUtilityCooldownUntilTick = 0;
    this.nextUtilityCheckTick = 0;
    this.thrownLineupIds.clear();

    this.ownFlashPopTick = -1;
    this.flashAvoidYaw = 0;
    this.flashThrownAtTick = -999;
    this.reswingAfterFlashPos = null;
    this.reswingAfterFlashUntilTick = -1;

    this.evadeFireUntilTick = -1;
    this.evadeFirePos = null;
    this.evadeFireRadius = 2.8;
    this.smokeEscapeUntilTick = -1;
    this.smokeEscapePos = null;
    this.smokeEscapeRadius = 3.6;
    this.smokeEscapeAnchorPos = null;
    this.smokeEscapeAnchorTick = -1;
    this.smokeEscapeFallbackNode = null;
    this.smokeEscapeSidestepUntilTick = -1;
    this.smokeEscapeSidestepYaw = 0;
    this.smokeEscapeRetryCount = 0;
    this.hasFakeDefusedThisRound = false;
    this.fakeDefuseTapTicksLeft = 0;
    this.fakeDefuseBaitUntilTick = -1;
    this.roundStartRemaining = 115;

    this.lastPlanId = '';
    this.lastPlanName = '';
    this.plantZeroProgressTicks = 0;
    this.forcePlantCenterUntilTick = -1;
    this.defuseZeroProgressTicks = 0;
    this.coverHugActive = false;
  }

  private updateBeliefs(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    plan?: TeamPlan,
  ): void {
    const tick = obs.tick;
    const decayTicks = Math.max(TICK_RATE, Math.round(this.profile.decision.memoryDecaySeconds * TICK_RATE));
    const commDelaySec = this.profile.team.communicationDelayMs / 1000;

    const byTarget = new Map<number, BeliefEntry>();
    for (let i = 0; i < this.beliefState.enemyBeliefs.length; i++) {
      const entry = this.beliefState.enemyBeliefs[i];
      const baseConf = this.beliefBaseConf.get(entry.targetId) ?? entry.confidence;
      const ageTicks = Math.max(0, tick - entry.lastUpdatedTick);
      const decayFactor = Math.max(0, 1 - ageTicks / decayTicks);
      const nextConf = baseConf * decayFactor;
      if (nextConf > 0.05 && ageTicks <= decayTicks) {
        byTarget.set(entry.targetId, {
          ...entry,
          confidence: Math.round(nextConf * 1000) / 1000,
        });
      } else {
        this.beliefBaseConf.delete(entry.targetId);
      }
    }

    for (const [id, entry] of this.rememberedAwps.entries()) {
      if (tick > entry.untilTick) {
        this.rememberedAwps.delete(id);
      }
    }

    for (let i = 0; i < obs.visibleEnemies.length; i++) {
      const e = obs.visibleEnemies[i];
      if (e.weapon === 'awp') {
        this.rememberedAwps.set(e.id, {
          pos: cloneVec3(e.pos),
          untilTick: tick + 12 * TICK_RATE,
        });
      }
      this.beliefBaseConf.set(e.id, 1.0);
      byTarget.set(e.id, {
        targetId: e.id,
        pos: cloneVec3(e.pos),
        zoneId: e.zoneId,
        lastUpdatedTick: tick,
        source: 'self_vision',
        confidence: 1.0,
      });
    }

    const enemyTeam: Team = obs.self.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = getRoundElapsedSeconds(obs, this.roundStartRemaining);

    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.ageSeconds > 2.2 || s.intensity < 0.25) continue;
      if (
        s.kind !== 'gunshot' &&
        s.kind !== 'footstep' &&
        s.kind !== 'reload' &&
        s.kind !== 'plant_start' &&
        s.kind !== 'plant_complete' &&
        s.kind !== 'defuse_start'
      ) {
        continue;
      }
      if (isLikelyAllySoundTrail(s.estimatedPos, s.kind, s.ageSeconds, obs.self.pos, obs.teammates)) {
        continue;
      }
      if (
        (s.kind === 'footstep' || s.kind === 'reload') &&
        obs.gameMode === 'bomb_defusal' &&
        roundElapsed < 25 &&
        !canEnemyPhysicallyBeAt(mapMeta, enemyTeam, s.estimatedPos, roundElapsed, 0.8)
      ) {
        continue;
      }

      const sZone = resolveZoneAtPos(mapMeta, s.estimatedPos);
      const synthId = zoneAudioKey(sZone);
      const conf = clamp(
        s.intensity *
          (s.kind === 'gunshot' || s.kind === 'plant_start' || s.kind === 'defuse_start' ? 0.9 : 0.72),
        0.2,
        0.9,
      );
      const existing = byTarget.get(synthId);
      if (!existing || existing.confidence <= conf || tick - existing.lastUpdatedTick > 16) {
        const updatedTick = Math.max(0, tick - Math.round(s.ageSeconds * TICK_RATE));
        const ageFactor = Math.max(0, 1 - Math.max(0, tick - updatedTick) / decayTicks);
        this.beliefBaseConf.set(synthId, conf);
        byTarget.set(synthId, {
          targetId: synthId,
          pos: cloneVec3(s.estimatedPos),
          zoneId: sZone,
          lastUpdatedTick: updatedTick,
          source: 'self_audio',
          confidence: Math.round(conf * ageFactor * 1000) / 1000,
        });
      }
    }

    for (let i = 0; i < obs.teamIntel.length; i++) {
      const intel = obs.teamIntel[i];
      if (tick < intel.availableTick) continue;
      if (intel.ageSeconds < commDelaySec * 0.5 && intel.reportedByAgentId !== this.agentId) {
        continue;
      }
      if (intel.confidence <= 0.05) continue;

      const existing = byTarget.get(intel.targetId);
      const teamConf = clamp(intel.confidence * 0.85, 0.1, 0.9);
      if (
        !existing ||
        (existing.source !== 'self_vision' && intel.observedTick >= existing.lastUpdatedTick) ||
        tick - existing.lastUpdatedTick > 24
      ) {
        this.beliefBaseConf.set(intel.targetId, teamConf);
        byTarget.set(intel.targetId, {
          targetId: intel.targetId,
          pos: cloneVec3(intel.pos),
          zoneId: intel.zoneId,
          lastUpdatedTick: intel.observedTick,
          source: 'team_comms',
          confidence: Math.round(teamConf * 1000) / 1000,
        });
      }
    }

    const selfZone = obs.self.zoneId;
    const hasThreatInSelfZone =
      obs.visibleEnemies.some((e) => e.zoneId === selfZone) ||
      Array.from(byTarget.values()).some(
        (b) => b.zoneId === selfZone && tick - b.lastUpdatedTick < TICK_RATE * 2,
      );
    const prunedCleared = this.beliefState.clearedZones.filter(
      (c) => tick - c.clearedAtTick <= decayTicks && c.zoneId !== selfZone,
    );
    if (!hasThreatInSelfZone) {
      prunedCleared.push({ zoneId: selfZone, clearedAtTick: tick });
    }

    if (plan) {
      if (this.lastPlanId && this.lastPlanId !== plan.id && this.lastPlanName !== plan.name) {
        this.beliefState.lastPlanCancelReason = plan.reason;
      }
      this.lastPlanId = plan.id;
      this.lastPlanName = plan.name;
      this.beliefState.currentPlanSummary = `${plan.name}: ${plan.objectiveSummary}`;
    }

    const sortedBeliefs = Array.from(byTarget.values()).sort((a, b) => {
      if (Math.abs(b.confidence - a.confidence) > 1e-6) return b.confidence - a.confidence;
      return b.lastUpdatedTick - a.lastUpdatedTick;
    });

    this.beliefState.updatedAtTick = tick;
    this.beliefState.enemyBeliefs = sortedBeliefs.slice(0, 12);
    this.beliefState.clearedZones = prunedCleared;
  }

  private findBestKillerPosNear(obs: TeamStructuredObservation, anchorPos: Vec3): Vec3 | null {
    const tick = obs.tick;
    let killerPos: Vec3 | null = null;
    let bestScore = -1;

    // 1. Freshest available teamIntel near the dead teammate (highest accuracy — dead ally's last contact!)
    for (let i = 0; i < obs.teamIntel.length; i++) {
      const intel = obs.teamIntel[i];
      if (tick < intel.availableTick) continue;
      const ageTicks = tick - intel.observedTick;
      if (ageTicks > 160 || intel.confidence < 0.3) continue;
      const d = distanceXZ(anchorPos, intel.pos);
      if (d <= 24.0) {
        const score = 3.2 + intel.confidence - ageTicks / 160 - d / 24.0;
        if (score > bestScore) {
          bestScore = score;
          killerPos = intel.pos;
        }
      }
    }

    // 2. Freshest gunshot sound near the dead teammate
    for (let s = 0; s < obs.heardSounds.length; s++) {
      const snd = obs.heardSounds[s];
      if (snd.ageSeconds > 2.0) continue;
      if (snd.kind !== 'gunshot' && snd.kind !== 'footstep') continue;
      if (isLikelyAllySoundTrail(snd.estimatedPos, snd.kind, snd.ageSeconds, obs.self.pos, obs.teammates)) {
        continue;
      }
      const d = distanceXZ(anchorPos, snd.estimatedPos);
      if (snd.kind === 'gunshot' && d <= 24.0) {
        const score = 2.8 + snd.intensity - snd.ageSeconds * 0.6 - d / 24.0;
        if (score > bestScore) {
          bestScore = score;
          killerPos = snd.estimatedPos;
        }
      } else if (snd.kind === 'footstep' && snd.ageSeconds <= 1.5 && d <= 16.0) {
        const score = 1.4 * snd.intensity - d / 16.0;
        if (score > bestScore) {
          bestScore = score;
          killerPos = snd.estimatedPos;
        }
      }
    }

    // 3. Per-bot enemy beliefs near the dead teammate
    for (let b = 0; b < this.beliefState.enemyBeliefs.length; b++) {
      const bel = this.beliefState.enemyBeliefs[b];
      const d = distanceXZ(anchorPos, bel.pos);
      if (d <= 22.0 && bel.confidence >= 0.35) {
        const score = bel.confidence * 2.2 - d / 22.0;
        if (score > bestScore) {
          bestScore = score;
          killerPos = bel.pos;
        }
      }
    }

    return killerPos;
  }

  private updateSmokeMemory(obs: TeamStructuredObservation): void {
    const activeIds = new Set<number>();
    for (let i = 0; i < obs.visibleSmokes.length; i++) {
      const sm = obs.visibleSmokes[i];
      activeIds.add(sm.id);
      if (!this.smokeFirstSeenSimTime.has(sm.id)) {
        this.smokeFirstSeenSimTime.set(sm.id, obs.simTime);
      }
    }
    for (const id of this.smokeFirstSeenSimTime.keys()) {
      if (!activeIds.has(id)) {
        this.smokeFirstSeenSimTime.delete(id);
      }
    }
  }

  private getSmokeAgeSec(smokeId: number, simTime: number): number {
    const first = this.smokeFirstSeenSimTime.get(smokeId);
    return first === undefined ? 0 : Math.max(0, simTime - first);
  }

  private hasRecentFlashPop(obs: TeamStructuredObservation, plan?: TeamPlan): boolean {
    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.kind === 'flash_pop' && s.ageSeconds <= 2.0) return true;
    }
    const windowTicks = Math.round(2.0 * TICK_RATE);
    const callouts = plan?.activeFlashCallouts;
    if (callouts) {
      for (let i = 0; i < callouts.length; i++) {
        const c = callouts[i];
        if (
          c.team === obs.self.team &&
          obs.tick >= c.estimatedPopTick &&
          obs.tick - c.estimatedPopTick <= windowTicks
        ) {
          return true;
        }
      }
    }
    if (this.flashThrownAtTick >= 0) {
      const ownPop = this.flashThrownAtTick + FLASH_FUSE_TICKS;
      if (obs.tick >= ownPop && obs.tick - ownPop <= windowTicks) {
        return true;
      }
    }
    return false;
  }

  private computeSwingPastPos(mateAnchorPos: Vec3, killerPos: Vec3): Vec3 {
    const dx = killerPos.x - mateAnchorPos.x;
    const dz = killerPos.z - mateAnchorPos.z;
    const dLen = Math.hypot(dx, dz);
    if (dLen < 0.1) return cloneVec3(killerPos);
    const step = Math.min(2.5, dLen * 0.6);
    return {
      x: mateAnchorPos.x + (dx / dLen) * step,
      y: mateAnchorPos.y,
      z: mateAnchorPos.z + (dz / dLen) * step,
    };
  }

  private updateTeammateRefragTracker(obs: TeamStructuredObservation): void {
    const tick = obs.tick;
    for (let i = 0; i < obs.teammates.length; i++) {
      const mate = obs.teammates[i];
      const prev = this.prevTeammates.get(mate.id);
      const mateJustDied = Boolean(prev && prev.alive && !mate.alive);
      const mateTookHeavyContact = Boolean(
        prev && prev.alive && mate.alive && prev.hp - mate.hp >= 20,
      );

      if (prev && (mateJustDied || mateTookHeavyContact)) {
        const anchorPos = mateJustDied ? prev.pos : mate.pos;
        const distToMate = distanceXZ(obs.self.pos, anchorPos);
        const maxTriggerDist = mateJustDied ? 15.0 : 12.0;
        if (distToMate <= maxTriggerDist) {
          const killerPos = this.findBestKillerPosNear(obs, anchorPos);
          this.refragDeadMateId = mate.id;
          this.refragDeadMatePos = cloneVec3(anchorPos);

          if (killerPos !== null) {
            this.refragUntilTick = tick + REFRAG_SWING_TICKS;
            this.refragTargetPos = this.computeSwingPastPos(anchorPos, killerPos);
            this.refragAimPos = cloneVec3(killerPos);
            this.refragPendingUntilTick = -1;
            this.cachedPath = [];
          } else if (mateJustDied) {
            // Delayed teamIntel may arrive within ~0.5s (communicationDelayMs) — keep pending hook!
            this.refragPendingUntilTick = tick + 32;
          }
        }
      }

      this.prevTeammates.set(mate.id, {
        alive: mate.alive,
        hp: mate.hp,
        pos: cloneVec3(mate.pos),
        yaw: mate.yaw,
        zoneId: mate.zoneId,
      });
    }

    // Catch delayed teamIntel / gunshot arriving right after teammate death
    if (
      this.refragTargetPos === null &&
      this.refragDeadMatePos !== null &&
      tick < this.refragPendingUntilTick
    ) {
      const delayedKiller = this.findBestKillerPosNear(obs, this.refragDeadMatePos);
      if (delayedKiller !== null) {
        this.refragUntilTick = tick + REFRAG_SWING_TICKS;
        this.refragTargetPos = this.computeSwingPastPos(this.refragDeadMatePos, delayedKiller);
        this.refragAimPos = cloneVec3(delayedKiller);
        this.refragPendingUntilTick = -1;
        this.cachedPath = [];
      }
    }

    // Continuously refine refrag aim bearing toward freshest teamIntel / gunshot near fallen/contacted ally
    if (this.refragTargetPos !== null) {
      if (tick >= this.refragUntilTick || distanceXZ(obs.self.pos, this.refragTargetPos) < 1.8) {
        this.refragUntilTick = -1;
        this.refragTargetPos = null;
        this.refragAimPos = null;
        this.refragDeadMateId = null;
        this.refragDeadMatePos = null;
        this.refragPendingUntilTick = -1;
      } else {
        const anchor = this.refragDeadMatePos ?? this.refragTargetPos;
        const fresher = this.findBestKillerPosNear(obs, anchor);
        if (fresher !== null) {
          this.refragAimPos = cloneVec3(fresher);
          const nextSwing = this.computeSwingPastPos(anchor, fresher);
          if (distanceXZ(this.refragTargetPos, nextSwing) > 2.2) {
            this.refragTargetPos = nextSwing;
          }
        }
      }
    }
  }

  private updateReactionTimers(obs: TeamStructuredObservation): void {
    const tick = obs.tick;
    const visibleIds = new Set<number>();
    for (let i = 0; i < obs.visibleEnemies.length; i++) {
      const enemy = obs.visibleEnemies[i];
      const id = enemy.id;
      visibleIds.add(id);
      if (!this.enemyFirstSeenTick.has(id)) {
        this.enemyFirstSeenTick.set(id, tick);
        const yawToEnemy = desiredYaw(obs.self.pos, enemy.pos);
        const initialAngleOffset = Math.abs(wrapAngle(yawToEnemy - obs.self.yaw));
        this.enemyAcquireAngleOffset.set(id, initialAngleOffset);
      }
      this.enemyLastSeenTick.set(id, tick);
    }

    for (const [id, lastTick] of this.enemyLastSeenTick.entries()) {
      if (!visibleIds.has(id) && tick - lastTick > 42) {
        this.enemyFirstSeenTick.delete(id);
        this.enemyLastSeenTick.delete(id);
        this.enemyAcquireAngleOffset.delete(id);
      }
    }
  }

  private computeOffAngleReactionTicks(
    obs: TeamStructuredObservation,
    target: VisibleEnemyInfo,
  ): number {
    const baseMs = this.profile.individual.reactionDelayMs;
    const initialOffset =
      this.enemyAcquireAngleOffset.get(target.id) ??
      Math.abs(wrapAngle(desiredYaw(obs.self.pos, target.pos) - obs.self.yaw));

    let offAnglePenaltyMs = 0;
    if (initialOffset > OFF_ANGLE_WIDE_RAD) {
      const t = clamp(
        (initialOffset - OFF_ANGLE_WIDE_RAD) / (OFF_ANGLE_FLANK_RAD - OFF_ANGLE_WIDE_RAD),
        0,
        1,
      );
      offAnglePenaltyMs = 100 + t * 120;
    } else if (initialOffset > OFF_ANGLE_INNER_RAD) {
      const t = (initialOffset - OFF_ANGLE_INNER_RAD) / (OFF_ANGLE_WIDE_RAD - OFF_ANGLE_INNER_RAD);
      offAnglePenaltyMs = t * 100;
    }

    const totalMs = baseMs + offAnglePenaltyMs;
    return Math.max(1, Math.round((totalMs / 1000) * TICK_RATE));
  }

  private pickCombatTarget(obs: TeamStructuredObservation): VisibleEnemyInfo | null {
    if (obs.visibleEnemies.length === 0) return null;
    let best = obs.visibleEnemies[0];
    let bestScore = Infinity;
    for (let i = 0; i < obs.visibleEnemies.length; i++) {
      const e = obs.visibleEnemies[i];
      const anglePenalty = Math.abs(e.relativeBearing) * 6.0;
      const visBonus = e.headVisible ? -1.5 : 0;
      const stickBonus = e.id === this.lastCombatTargetId ? -2.0 : 0;
      const score = e.distance + anglePenalty + visBonus + stickBonus;
      if (score < bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  }

  private decayAimVelocity(): void {
    this.aimYawVel *= 0.72;
    this.aimPitchVel *= 0.72;
    if (Math.abs(this.aimYawVel) < 1e-4) this.aimYawVel = 0;
    if (Math.abs(this.aimPitchVel) < 1e-4) this.aimPitchVel = 0;
  }

  private clearHoldAimLock(): void {
    this.holdLockedYaw = null;
    this.holdLockedPitch = null;
    this.holdAnchorPos = null;
    this.holdAnchorBaseYaw = null;
    this.holdAnchorSource = null;
    this.holdLockedAtTick = -999;
    this.holdWallCheckDone = false;
  }

  private static holdSourcePriority(source: string | null): number {
    if (!source) return 0;
    if (source === 'watch' || source === 'smoke' || source === 'backstab') return 3;
    if (source === 'sound' || source === 'wait_ally' || source === 'bait') return 2;
    if (source === 'belief') return 1;
    return 0;
  }

  /**
   * World-space holding-angle aim latch (rock-steady pro-CS crosshair while holding an angle!):
   * Computes `computeCornerSeamPreAim` ONCE per holding anchor and latches the resulting WORLD yaw/pitch,
   * breaking the 64Hz body-relative ray feedback loop that otherwise causes high-frequency crate-edge twitching
   * and symmetric +/-30 deg corridor flipping.
   * Re-evaluates ONLY when:
   * - Not yet locked or `urgentOverride` is true;
   * - Agent moved > 0.45m from `holdAnchorPos`;
   * - Threat upgraded to a higher-priority source;
   * - Underlying threat bearing shifted > 0.24 rad (~14 deg) after 48-tick dwell (or > 0.38 rad immediately).
   * Performs at most ONE post-settle close-wall sanity nudge (`holdWallCheckDone`) so bots never stare at wood.
   */
  private resolveHoldPreAim(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    expectedThreatPos: Vec3 | null,
    fallbackYaw: number,
    aimSkill: number,
    sourceKey: string,
    urgentOverride = false,
  ): { yaw: number; pitch: number } {
    const self = obs.self;
    const baseYaw =
      expectedThreatPos !== null && distanceXZ(self.pos, expectedThreatPos) >= 0.05
        ? desiredYaw(self.pos, expectedThreatPos)
        : wrapAngle(fallbackYaw);

    if (
      !urgentOverride &&
      this.holdLockedYaw !== null &&
      this.holdLockedPitch !== null &&
      this.holdAnchorPos !== null &&
      this.holdAnchorBaseYaw !== null
    ) {
      const posMoved = distanceXZ(self.pos, this.holdAnchorPos);
      const baseShift = Math.abs(wrapAngle(baseYaw - this.holdAnchorBaseYaw));
      const heldTicks = obs.tick - this.holdLockedAtTick;
      const curPrio = V0BotController.holdSourcePriority(this.holdAnchorSource);
      const newPrio = V0BotController.holdSourcePriority(sourceKey);
      const sourceUpgraded = newPrio > curPrio;
      const shiftThreshold = heldTicks < 48 && newPrio <= curPrio ? 0.38 : 0.24;

      if (posMoved <= 0.45 && !sourceUpgraded && baseShift <= shiftThreshold) {
        // One-shot post-settle close-wall sanity check (runs at most once per lock -> zero feedback loop!)
        if (
          !this.holdWallCheckDone &&
          Math.abs(wrapAngle(this.holdLockedYaw - self.yaw)) < 0.06
        ) {
          this.holdWallCheckDone = true;
          const rays = obs.localRayDistances;
          if (rays && rays.length >= 16 && (rays[0] ?? 99) < 2.2) {
            const rayStep = (Math.PI * 2) / rays.length;
            const leftOpen = (rays[1] ?? 0) >= 4.5;
            const rightOpen = (rays[rays.length - 1] ?? 0) >= 4.5;
            if (leftOpen || rightOpen) {
              const leftYaw = wrapAngle(self.yaw + 0.24);
              const rightYaw = wrapAngle(self.yaw - 0.24);
              const pickLeft =
                leftOpen &&
                (!rightOpen ||
                  Math.abs(wrapAngle(leftYaw - this.holdAnchorBaseYaw)) <=
                    Math.abs(wrapAngle(rightYaw - this.holdAnchorBaseYaw)));
              this.holdLockedYaw = pickLeft ? leftYaw : rightYaw;
            } else {
              let bestYaw: number | null = null;
              let bestErr = Infinity;
              for (const idx of [2, 3, 4, rays.length - 2, rays.length - 3, rays.length - 4]) {
                if ((rays[idx] ?? 0) < 4.5) continue;
                const candYaw = wrapAngle(self.yaw + idx * rayStep);
                const err = Math.abs(wrapAngle(candYaw - this.holdAnchorBaseYaw));
                if (err < bestErr) {
                  bestErr = err;
                  bestYaw = candYaw;
                }
              }
              if (bestYaw !== null) {
                this.holdLockedYaw = bestYaw;
              }
            }
          }
        }
        return { yaw: this.holdLockedYaw, pitch: this.holdLockedPitch };
      }
    }

    const preAim = computeCornerSeamPreAim(
      obs,
      mapMeta,
      expectedThreatPos,
      fallbackYaw,
      aimSkill,
      this.holdLockedYaw,
    );
    this.holdLockedYaw = preAim.yaw;
    this.holdLockedPitch = preAim.pitch;
    this.holdAnchorPos = cloneVec3(self.pos);
    this.holdAnchorBaseYaw = baseYaw;
    this.holdAnchorSource = sourceKey;
    this.holdLockedAtTick = obs.tick;
    this.holdWallCheckDone = false;
    return { yaw: preAim.yaw, pitch: preAim.pitch };
  }

  private computeTurnDelta(
    currentYaw: number,
    currentPitch: number,
    targetYaw: number,
    targetPitch: number,
    mode: AimMode,
    combatTargetId?: number,
  ): { turnYaw: number; turnPitch: number; yawErr: number; pitchErr: number } {
    const aimSkill = this.profile.individual.aimSkill;
    const navSkill = this.profile.individual.navigationSkill;

    const clampedTargetPitch = clamp(targetPitch, -1.25, 1.25);
    const trueYawErr = wrapAngle(targetYaw - currentYaw);
    const truePitchErr = clampedTargetPitch - currentPitch;

    let maxYaw: number;
    let maxPitch: number;
    let kpYaw: number;
    let kpPitch: number;
    let maxAccelYaw: number;
    let maxAccelPitch: number;
    let damping: number;

    if (mode === 'swipe') {
      maxYaw = Math.min(SWIPE_MAX_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK);
      maxPitch = Math.min(SWIPE_MAX_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK);
      kpYaw = 0.3;
      kpPitch = 0.22;
      maxAccelYaw = 0.028;
      maxAccelPitch = 0.018;
      damping = 0.86;
    } else if (mode === 'combat') {
      maxYaw = Math.min(0.055 + aimSkill * 0.055, MAX_TURN_YAW_PER_TICK);
      maxPitch = Math.min(0.036 + aimSkill * 0.032, MAX_TURN_PITCH_PER_TICK);
      kpYaw = 0.22 + aimSkill * 0.04;
      kpPitch = 0.2 + aimSkill * 0.04;
      maxAccelYaw = 0.017 + aimSkill * 0.009;
      maxAccelPitch = 0.012 + aimSkill * 0.006;
      damping = 0.85;
    } else {
      // Silky-smooth critically-damped walking/navigation crosshair glide (ZERO sinusoidal sway!)
      maxYaw = Math.min(0.036 + navSkill * 0.016, MAX_TURN_YAW_PER_TICK);
      maxPitch = Math.min(0.018 + navSkill * 0.006, MAX_TURN_PITCH_PER_TICK);
      kpYaw = 0.1;
      kpPitch = 0.08;
      maxAccelYaw = 0.0055;
      maxAccelPitch = 0.0035;
      damping = 0.62;
    }

    if (mode === 'nav') {
      this.flickOvershootYaw = 0;
      const desiredYawVel = clamp(trueYawErr * kpYaw, -maxYaw, maxYaw);
      const desiredPitchVel = clamp(truePitchErr * kpPitch, -maxPitch, maxPitch);
      const deadYaw = Math.abs(trueYawErr) < 0.022;
      const deadPitch = Math.abs(truePitchErr) < 0.015;

      const goalYawVel = deadYaw
        ? this.aimYawVel * 0.5
        : desiredYawVel * (1 - damping) + this.aimYawVel * damping;
      const goalPitchVel = deadPitch
        ? this.aimPitchVel * 0.5
        : desiredPitchVel * (1 - damping) + this.aimPitchVel * damping;

      const yawStep = clamp(goalYawVel - this.aimYawVel, -maxAccelYaw, maxAccelYaw);
      const pitchStep = clamp(goalPitchVel - this.aimPitchVel, -maxAccelPitch, maxAccelPitch);
      this.aimYawVel = clamp(this.aimYawVel + yawStep, -maxYaw, maxYaw);
      this.aimPitchVel = clamp(this.aimPitchVel + pitchStep, -maxPitch, maxPitch);

      if (deadYaw && Math.abs(this.aimYawVel) < 0.0005) this.aimYawVel = 0;
      if (deadPitch && Math.abs(this.aimPitchVel) < 0.0005) this.aimPitchVel = 0;

      return {
        turnYaw: this.aimYawVel,
        turnPitch: this.aimPitchVel,
        yawErr: trueYawErr,
        pitchErr: truePitchErr,
      };
    }

    if (mode === 'combat' && combatTargetId !== undefined) {
      if (
        this.flickOvershootTargetId !== combatTargetId &&
        Math.abs(trueYawErr) > FLICK_OVERSHOOT_THRESHOLD_RAD
      ) {
        this.flickOvershootTargetId = combatTargetId;
        this.flickOvershootYaw = Math.sign(trueYawErr) * (0.022 + (1 - aimSkill) * 0.048);
      }
      if (
        this.flickOvershootYaw !== 0 &&
        Math.abs(wrapAngle(targetYaw + this.flickOvershootYaw - currentYaw)) < 0.045
      ) {
        this.flickOvershootYaw = 0;
      }
    } else if (mode !== 'combat') {
      this.flickOvershootYaw = 0;
    }

    const effectiveYawErr =
      mode === 'combat' && this.flickOvershootYaw !== 0
        ? wrapAngle(targetYaw + this.flickOvershootYaw - currentYaw)
        : trueYawErr;

    const desiredYawVel = clamp(effectiveYawErr * kpYaw, -maxYaw, maxYaw);
    const desiredPitchVel = clamp(truePitchErr * kpPitch, -maxPitch, maxPitch);

    const dampedYawVel = this.aimYawVel * damping;
    const dampedPitchVel = this.aimPitchVel * damping;

    const yawDelta = clamp(desiredYawVel - dampedYawVel, -maxAccelYaw, maxAccelYaw);
    const pitchDelta = clamp(desiredPitchVel - dampedPitchVel, -maxAccelPitch, maxAccelPitch);

    this.aimYawVel = clamp(dampedYawVel + yawDelta, -maxYaw, maxYaw);
    this.aimPitchVel = clamp(dampedPitchVel + pitchDelta, -maxPitch, maxPitch);

    this.microSwayPhase += 0.11;
    let swayYaw = 0;
    let swayPitch = 0;
    if (mode !== 'swipe' && Math.abs(trueYawErr) < MICRO_SWAY_ERR_THRESHOLD_RAD) {
      const swayMag = (1 - aimSkill) * (mode === 'combat' ? 0.002 : 0.0011);
      swayYaw = Math.sin(this.microSwayPhase) * swayMag;
      swayPitch = Math.cos(this.microSwayPhase * 0.73) * swayMag * 0.6;
    }

    const turnYaw = clamp(this.aimYawVel + swayYaw, -maxYaw, maxYaw);
    const turnPitch = clamp(this.aimPitchVel + swayPitch, -maxPitch, maxPitch);

    return { turnYaw, turnPitch, yawErr: trueYawErr, pitchErr: truePitchErr };
  }

  private findIncomingTeamFlash(
    obs: TeamStructuredObservation,
    plan?: TeamPlan,
  ): FlashCallout | null {
    const callouts = plan?.activeFlashCallouts;
    if (!callouts || callouts.length === 0) return null;

    let best: FlashCallout | null = null;
    let soonest = Infinity;
    for (let i = 0; i < callouts.length; i++) {
      const c = callouts[i];
      if (c.team !== obs.self.team || c.throwerId === this.agentId) continue;
      if (obs.tick < c.availableAtTick) continue;
      const ticksUntilPop = c.estimatedPopTick - obs.tick;
      if (ticksUntilPop <= 0 || ticksUntilPop > FLASH_DODGE_LEAD_TICKS) continue;
      if (distanceXZ(obs.self.pos, c.estimatedPopPos) > 24.0) continue;
      const yawToFlash = desiredYaw(obs.self.pos, c.estimatedPopPos);
      if (Math.abs(wrapAngle(yawToFlash - obs.self.yaw)) >= FLASH_DODGE_FOV_RAD) continue;
      if (ticksUntilPop < soonest) {
        soonest = ticksUntilPop;
        best = c;
      }
    }
    return best;
  }

  private nearestAliveTeammate(obs: TeamStructuredObservation): {
    id: number;
    pos: Vec3;
    dist: number;
    zoneId: ZoneId;
  } | null {
    let best: { id: number; pos: Vec3; dist: number; zoneId: ZoneId } | null = null;
    for (let i = 0; i < obs.teammates.length; i++) {
      const m = obs.teammates[i];
      if (!m.alive) continue;
      const d = distanceXZ(obs.self.pos, m.pos);
      if (!best || d < best.dist) {
        best = { id: m.id, pos: cloneVec3(m.pos), dist: d, zoneId: m.zoneId };
      }
    }
    return best;
  }

  /**
   * Distance-scaled escape feasibility check strictly from legal 16-ray `obs.localRayDistances`:
   * - `< 9.5m`: `maxCoverDist = 2.6m` (close range: unless right beside a corner, commit!)
   * - `9.5–18m`: `maxCoverDist = 4.8m`
   * - `18–28m`: `maxCoverDist = 7.4m` (medium-long: retreating to cover is genuinely survivable!)
   * - `>= 28m`: `maxCoverDist = 9.8m` (long range: easily back up behind wall/ramp/ridge & wait for allies!)
   * Also inspects rear/back-diagonal cover (`±135°`, `180°`) at `>= 18m` while requiring an open retreat ray >= 3.0m.
   */
  private canSafelyDisengage(obs: TeamStructuredObservation, threatYaw: number): boolean {
    let closestEnemyDist = Infinity;
    for (let i = 0; i < obs.visibleEnemies.length; i++) {
      const d = obs.visibleEnemies[i].distance;
      if (d < closestEnemyDist) closestEnemyDist = d;
    }

    const rays = obs.localRayDistances;
    if (!rays || rays.length < 16) return false;
    const n = rays.length;
    const threatIdx = rayIdxForBearing(threatYaw, obs.self.yaw, n);

    const maxCoverDist =
      closestEnemyDist < 9.5
        ? 2.6
        : closestEnemyDist < 18.0
          ? 4.8
          : closestEnemyDist < 28.0
            ? 7.4
            : 9.8;

    const lateralOffsets = [3, 4, 5, 11, 12, 13]; // +/-67.5, +/-90, +/-112.5 deg
    const rearOffsets = [6, 8, 10]; // +135, 180, -135 deg
    const coverOffsets =
      closestEnemyDist >= 18.0 ? [...lateralOffsets, ...rearOffsets] : lateralOffsets;

    let hasRearOpen = false;
    for (let i = 0; i < rearOffsets.length; i++) {
      if ((rays[(threatIdx + rearOffsets[i]) % n] ?? 0) >= 3.0) {
        hasRearOpen = true;
        break;
      }
    }

    for (let i = 0; i < coverOffsets.length; i++) {
      const off = coverOffsets[i];
      const coverDist = rays[(threatIdx + off) % n] ?? Infinity;
      if (coverDist <= maxCoverDist) {
        if (hasRearOpen) return true;
        const adjPlus = off + 1;
        const adjMinus = off - 1;
        if (adjPlus >= 3 && adjPlus <= 13 && (rays[(threatIdx + adjPlus) % n] ?? 0) >= 3.0) {
          return true;
        }
        if (adjMinus >= 3 && adjMinus <= 13 && (rays[(threatIdx + adjMinus) % n] ?? 0) >= 3.0) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Picks the best perpendicular sidestep direction (`-1` left / `+1` right relative to `enemyBearing`)
   * for `combat_reposition_angle` strictly from legal `obs.localRayDistances`:
   * - Normal duel: step AWAY from the blocking wall corner into clear lateral space (>=1.6m) that opens
   *   the forward-diagonal sightline (+/-45 deg, +/-22.5 deg) toward the enemy!
   * - Dangerous duel (hp < 45, 2+ enemies, or rifle vs >=18m AWP): step toward the cover/retreat side
   *   so the bot disengages cleanly and re-peeks from a fresh angle or waits for teammates.
   */
  private chooseRepositionAngleDir(
    obs: TeamStructuredObservation,
    target: VisibleEnemyInfo,
  ): { side: -1 | 1; forwardBias: number; mode: 'widen' | 'retreat_cover' } {
    const self = obs.self;
    const enemyBearing = desiredYaw(self.pos, target.pos);
    const rays = obs.localRayDistances;
    const dangerousToWiden =
      self.hp < 45 ||
      obs.visibleEnemies.length >= 2 ||
      (self.activeWeapon !== 'awp' && target.weapon === 'awp' && target.distance >= 18.0);

    if (!rays || rays.length < 16) {
      return {
        side: this.combatStrafeDir >= 0 ? 1 : -1,
        forwardBias: dangerousToWiden ? -0.32 : 0.15,
        mode: dangerousToWiden ? 'retreat_cover' : 'widen',
      };
    }

    const n = rays.length;
    const enemyIdx = rayIdxForBearing(enemyBearing, self.yaw, n);

    const leftLatMain = rays[(enemyIdx + 4) % n] ?? 0; // +90 deg (left)
    const rightLatMain = rays[(enemyIdx + 12) % n] ?? 0; // -90 deg (right)
    const leftLatMin = Math.min(leftLatMain, rays[(enemyIdx + 3) % n] ?? 99);
    const rightLatMin = Math.min(rightLatMain, rays[(enemyIdx + 13) % n] ?? 99);
    const leftFwd45 = rays[(enemyIdx + 2) % n] ?? 0;
    const rightFwd45 = rays[(enemyIdx + 14) % n] ?? 0;
    const leftFwd22 = rays[(enemyIdx + 1) % n] ?? 0;
    const rightFwd22 = rays[(enemyIdx + 15) % n] ?? 0;
    const leftRear135 = rays[(enemyIdx + 6) % n] ?? 0;
    const rightRear135 = rays[(enemyIdx + 10) % n] ?? 0;
    const frontClear = rays[enemyIdx] ?? 0;

    if (dangerousToWiden) {
      let leftScore =
        (leftLatMain >= 1.6 ? 3.5 : -10.0) +
        Math.min(leftRear135, 8.0) * 0.7 -
        Math.min(leftFwd22, 10.0) * 0.45;
      let rightScore =
        (rightLatMain >= 1.6 ? 3.5 : -10.0) +
        Math.min(rightRear135, 8.0) * 0.7 -
        Math.min(rightFwd22, 10.0) * 0.45;
      if (leftLatMin < 1.2) leftScore -= 5.0;
      if (rightLatMin < 1.2) rightScore -= 5.0;
      return {
        side: leftScore >= rightScore ? -1 : 1,
        forwardBias: -0.32,
        mode: 'retreat_cover',
      };
    }

    let leftScore =
      (leftLatMain >= 1.6 ? 4.0 : -12.0) +
      Math.min(leftLatMain, 7.0) * 0.55 +
      Math.min(leftFwd45, 16.0) * 1.15 +
      Math.min(leftFwd22, 16.0) * 0.95;
    let rightScore =
      (rightLatMain >= 1.6 ? 4.0 : -12.0) +
      Math.min(rightLatMain, 7.0) * 0.55 +
      Math.min(rightFwd45, 16.0) * 1.15 +
      Math.min(rightFwd22, 16.0) * 0.95;
    if (leftLatMin < 1.2) leftScore -= 4.0;
    if (rightLatMin < 1.2) rightScore -= 4.0;

    const side: -1 | 1 = leftScore >= rightScore ? -1 : 1;
    const forwardBias = frontClear >= 3.5 && target.distance > 10.0 ? 0.2 : 0.0;
    return { side, forwardBias, mode: 'widen' };
  }

  /**
   * Rising-edge-safe AWP scoping discipline (`0 -> 1 -> 2 -> 0`):
   * Enforces a >= 2-tick gap between scope pulses so sim-core's rising-edge detector cycles cleanly.
   */
  private applyAwpScopeDiscipline(
    obs: TeamStructuredObservation,
    action: AgentAction,
    wantScoped: boolean,
  ): void {
    const self = obs.self;
    if (self.activeWeapon !== 'awp' || self.reloading || action.reload || action.equipSlot !== 0) {
      return;
    }
    const scopeLevel = self.scopeLevel ?? 0;
    const canPulse = obs.tick - this.lastScopePulseTick >= 2;
    if (wantScoped && scopeLevel === 0 && canPulse) {
      action.scope = true;
      this.lastScopePulseTick = obs.tick;
    } else if (!wantScoped && scopeLevel > 0 && canPulse) {
      action.scope = true;
      this.lastScopePulseTick = obs.tick;
    }
  }

  private scheduleNextInfoPeek(currentTick: number): void {
    const skillFactor = clamp(
      this.profile.decision.flexibility * 0.55 + this.profile.individual.aimSkill * 0.45,
      0,
      1,
    );
    // 2.8s-4.6s (180-295 ticks) deterministic cadence, tighter for higher flexibility & aimSkill
    const minDelay = Math.round(235 - skillFactor * 55); // 180..235
    const maxDelay = Math.round(295 - skillFactor * 55); // 240..295
    this.nextInfoPeekTick = currentTick + this.rng.int(minDelay, maxDelay);
  }

  private cancelInfoPeek(): void {
    this.infoPeekPhase = 'idle';
    this.infoPeekTicksLeft = 0;
    this.infoPeekSpottedCount = 0;
  }

  private detectInfoPeekCoverDir(obs: TeamStructuredObservation): -1 | 1 | null {
    const rays = obs.localRayDistances;
    if (!rays || rays.length < 16) return null;
    const leftWall = rays[4] ?? 99;
    const rightWall = rays[12] ?? 99;
    const frontLeft = rays[2] ?? 0;
    const frontRight = rays[14] ?? 0;

    // Left wall cover (<= 4.0m) with open right seam (>= 5.0m right, >= 4.5m front-right) -> peek right (+1)
    const leftCoverOpenRight = leftWall <= 4.0 && rightWall >= 5.0 && frontRight >= 4.5;
    // Right wall cover (<= 4.0m) with open left seam (>= 5.0m left, >= 4.5m front-left) -> peek left (-1)
    const rightCoverOpenLeft = rightWall <= 4.0 && leftWall >= 5.0 && frontLeft >= 4.5;

    if (leftCoverOpenRight && !rightCoverOpenLeft) return 1;
    if (rightCoverOpenLeft && !leftCoverOpenRight) return -1;
    if (leftCoverOpenRight && rightCoverOpenLeft) {
      return leftWall <= rightWall ? 1 : -1;
    }
    return null;
  }

  private findRememberedAwpThreat(
    obs: TeamStructuredObservation,
    minDist = 18.0,
    maxDist = 45.0,
  ): { id: number; pos: Vec3; dist: number } | null {
    let best: { id: number; pos: Vec3; dist: number } | null = null;
    for (const [id, entry] of this.rememberedAwps.entries()) {
      if (obs.tick > entry.untilTick) {
        this.rememberedAwps.delete(id);
        continue;
      }
      const d = distanceXZ(obs.self.pos, entry.pos);
      if (d >= minDist && d <= maxDist && (!best || d < best.dist)) {
        best = { id, pos: entry.pos, dist: d };
      }
    }
    return best;
  }

  /**
   * Fluid 4-way duel selector (`engage` / `push_catch` / `tuck_cover` / `fall_back_regroup`):
   * Weighs Win Confidence against distance-scaled cover retreat reachability:
   * - Caught in Open (`!canSafelyDisengage`): NEVER turn & run — commit to `engage` (or `push_catch` with clear advantage).
   * - Aggressive Push-Catch (`push_catch`): advance between bursts to finish isolated/vulnerable non-AWP targets when holding clear advantage.
   * - Confident Stand-Duel (`engage`): ready AWP vs single rifle, 2v1 buddy trade advantage, or strong win confidence.
   * - Smart Retreat to Cover (`tuck_cover` / `fall_back_regroup`): rifle vs long-range AWP, outnumbered/low-HP, isolated tag-and-tuck, or low-confidence long-range duel.
   */
  private chooseEngagementDecision(
    obs: TeamStructuredObservation,
    target: VisibleEnemyInfo,
    assignment?: RoleAssignment,
  ): 'engage' | 'push_catch' | 'tuck_cover' | 'fall_back_regroup' {
    const self = obs.self;
    const posture = assignment?.engagementPosture ?? 'balanced';
    const nearestAlly = this.nearestAliveTeammate(obs);
    const allyDist = nearestAlly ? nearestAlly.dist : 99;
    const enemyCount = obs.visibleEnemies.length;
    const aimSkill = this.profile.individual.aimSkill;
    const coord = this.profile.team.coordination;

    const enemyVulnerableWeapon =
      target.weapon === 'smoke' ||
      target.weapon === 'flash' ||
      target.weapon === 'molotov' ||
      target.weapon === 'he' ||
      target.weapon === 'knife';
    const teamManAdv = obs.aliveCounts
      ? self.team === 'CT'
        ? obs.aliveCounts.CT - obs.aliveCounts.T
        : obs.aliveCounts.T - obs.aliveCounts.CT
      : 0;
    const pushCatchEligible =
      self.activeWeapon !== 'awp' &&
      enemyCount === 1 &&
      target.weapon !== 'awp' &&
      target.distance >= 9.0 &&
      target.distance <= 22.0 &&
      self.hp >= 65 &&
      self.ammo >= 8 &&
      posture !== 'preserve_life' &&
      (enemyVulnerableWeapon ||
        allyDist <= 12.0 ||
        (aimSkill >= 0.72 && (posture === 'aggressive' || teamManAdv >= 1)));

    // Mandatory commit overrides (hard crunch, aggressive space-create, active synced double-peek, point-blank duel)
    const hardCrunch =
      (obs.gameMode === 'bomb_defusal' &&
        obs.objective.bombStatus === 'planted' &&
        obs.objective.fuseRemaining !== null &&
        obs.objective.fuseRemaining < 15.0) ||
      obs.roundTimeRemaining < 20.0;

    if (
      hardCrunch ||
      posture === 'aggressive' ||
      assignment?.tacticalDirective === 'space_create_wide' ||
      obs.tick < this.doublePeekUntilTick ||
      target.distance < 8.5
    ) {
      return pushCatchEligible && target.distance >= 10.0 && posture === 'aggressive'
        ? 'push_catch'
        : 'engage';
    }

    // Rule 1: Caught wide in the open (no reachable distance-scaled cover) -> MUST commit!
    const threatYaw = desiredYaw(self.pos, target.pos);
    if (!this.canSafelyDisengage(obs, threatYaw)) {
      return pushCatchEligible && enemyVulnerableWeapon ? 'push_catch' : 'engage';
    }

    const isLongRangeVsAwp =
      self.activeWeapon !== 'awp' && target.weapon === 'awp' && target.distance >= 18.0;
    const awpConfidentStand =
      self.activeWeapon === 'awp' &&
      enemyCount === 1 &&
      self.hp >= 55 &&
      target.distance >= 15.0 &&
      (this.lastAwpShotTick < 0 || obs.tick - this.lastAwpShotTick > 86);

    let engageScore = 0.65 + aimSkill * 0.45 + (self.hp / 100) * 0.35;
    if (awpConfidentStand) engageScore += 0.55;
    if (enemyCount === 1 && !isLongRangeVsAwp && self.hp >= 75 && aimSkill >= 0.72) {
      engageScore += 0.25;
    }
    if (enemyCount >= 2) engageScore -= 0.75 * (enemyCount - 1);
    if (self.hp < 52) engageScore -= 0.5;
    if (self.ammo <= 5) engageScore -= 0.45;
    if (self.hasBomb) engageScore -= 0.35;
    if (posture === 'preserve_life') engageScore -= 0.55;
    if (allyDist <= 11.0 && !(isLongRangeVsAwp && target.distance >= 22.0)) engageScore += 0.45;

    let tuckScore = 0.25 + coord * 0.25;
    if (enemyCount >= 2) tuckScore += 0.6;
    if (self.hp < 55) tuckScore += 0.45;
    if (self.ammo <= 5) tuckScore += 0.5;
    if (posture === 'preserve_life') tuckScore += 0.55;
    if (allyDist > 11.0 && allyDist <= 22.0) tuckScore += 0.35;
    if (self.hasBomb) tuckScore += 0.25;
    if (target.distance >= 20.0 && !awpConfidentStand) tuckScore += 0.25;

    let fallBackScore = 0.1 + coord * 0.2;
    if (allyDist > 18.0 && nearestAlly !== null) {
      fallBackScore += 0.55;
      if (enemyCount >= 2) fallBackScore += 0.75;
      if (self.hp < 48) fallBackScore += 0.65;
      if (self.hasBomb) fallBackScore += 0.4;
      if (posture === 'preserve_life') fallBackScore += 0.45;
      if (target.distance >= 20.0 && !awpConfidentStand) fallBackScore += 0.2;
    }

    // Rule 3: Avoid dry long-range coin-flip duels against a spotted enemy AWP (>= 18m)!
    if (isLongRangeVsAwp) {
      engageScore -= target.distance >= 26.0 ? 1.55 : 1.15;
      tuckScore += 1.15;
      fallBackScore += 0.85;
    }

    // Rule 2: Cover reachable + isolated (> 11m from nearest alive buddy) -> after brief tag burst (>= 14 ticks),
    // heavily prefer tucking cover / grouping for buddy double-peek over coin-flipping a solo 1v1!
    if (nearestAlly !== null && allyDist > 11.0 && this.burstTickCounter >= 14) {
      engageScore -= 0.65;
      tuckScore += 0.85 + coord * 0.25;
      if (allyDist > 18.0) {
        fallBackScore += 1.05 + coord * 0.25;
      }
    }

    if (fallBackScore > engageScore && fallBackScore >= tuckScore) {
      return 'fall_back_regroup';
    }
    if (tuckScore > engageScore) {
      return 'tuck_cover';
    }
    if (pushCatchEligible && (enemyVulnerableWeapon || (allyDist <= 12.0 && target.distance >= 11.0))) {
      return 'push_catch';
    }
    return 'engage';
  }

  private findFreshestHostileSound(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
  ): HeardSoundInfo | null {
    const enemyTeam: Team = obs.self.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = getRoundElapsedSeconds(obs, this.roundStartRemaining);
    let best: HeardSoundInfo | null = null;
    let bestScore = -1;
    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.ageSeconds > 1.8 || s.intensity < 0.3) continue;
      if (
        s.kind !== 'gunshot' &&
        s.kind !== 'footstep' &&
        s.kind !== 'reload' &&
        s.kind !== 'plant_start' &&
        s.kind !== 'plant_complete' &&
        s.kind !== 'defuse_start'
      ) {
        continue;
      }
      if (isLikelyAllySoundTrail(s.estimatedPos, s.kind, s.ageSeconds, obs.self.pos, obs.teammates)) {
        continue;
      }
      if (
        (s.kind === 'footstep' || s.kind === 'reload') &&
        obs.gameMode === 'bomb_defusal' &&
        roundElapsed < 25 &&
        !canEnemyPhysicallyBeAt(mapMeta, enemyTeam, s.estimatedPos, roundElapsed, 0.8)
      ) {
        continue;
      }
      const kindBonus =
        s.kind === 'gunshot' || s.kind === 'plant_start' || s.kind === 'defuse_start' ? 0.5 : 0.2;
      const score = s.intensity + kindBonus - s.ageSeconds * 0.35;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }

  private findRushingFootstepSound(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
  ): HeardSoundInfo | null {
    const enemyTeam: Team = obs.self.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = getRoundElapsedSeconds(obs, this.roundStartRemaining);
    let best: HeardSoundInfo | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.kind !== 'footstep' || s.ageSeconds > 1.2 || s.intensity < 0.35) continue;
      if (isLikelyAllySoundTrail(s.estimatedPos, s.kind, s.ageSeconds, obs.self.pos, obs.teammates)) {
        continue;
      }
      if (
        obs.gameMode === 'bomb_defusal' &&
        roundElapsed < 25 &&
        !canEnemyPhysicallyBeAt(mapMeta, enemyTeam, s.estimatedPos, roundElapsed, 0.8)
      ) {
        continue;
      }
      const dist = distanceXZ(obs.self.pos, s.estimatedPos);
      if (dist < 14.0 && dist >= 4.0 && dist < bestDist) {
        bestDist = dist;
        best = s;
      }
    }
    return best;
  }

  private findDefuseStartSound(obs: TeamStructuredObservation): HeardSoundInfo | null {
    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.kind === 'defuse_start' && s.ageSeconds <= 3.5) {
        return s;
      }
    }
    return null;
  }

  /**
   * Anti-Backstab Audio Check for crossfire / watchPos guards:
   * Returns a fresh hostile footstep/gunshot (<= 0.8s, <= 15m, not ally sound trail) heard
   * behind or to the side (> 65 deg from current facing or watchPos bearing) so a guarding CT never gets shot in the back!
   */
  private findBackstabAudioSound(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    watchPos: Vec3,
  ): HeardSoundInfo | null {
    const enemyTeam: Team = obs.self.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = getRoundElapsedSeconds(obs, this.roundStartRemaining);
    const watchYaw = desiredYaw(obs.self.pos, watchPos);
    const minAngleRad = (65 * Math.PI) / 180;
    let best: HeardSoundInfo | null = null;
    let bestScore = -1;

    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.kind !== 'footstep' && s.kind !== 'gunshot') continue;
      if (s.ageSeconds > 0.8 || s.intensity < 0.25) continue;
      if (isLikelyAllySoundTrail(s.estimatedPos, s.kind, s.ageSeconds, obs.self.pos, obs.teammates)) {
        continue;
      }
      if (
        s.kind === 'footstep' &&
        obs.gameMode === 'bomb_defusal' &&
        roundElapsed < 25 &&
        !canEnemyPhysicallyBeAt(mapMeta, enemyTeam, s.estimatedPos, roundElapsed, 0.8)
      ) {
        continue;
      }
      const dist = distanceXZ(obs.self.pos, s.estimatedPos);
      if (dist > 15.0) continue;
      const soundYaw = desiredYaw(obs.self.pos, s.estimatedPos);
      const angleFromFacing = Math.abs(wrapAngle(soundYaw - obs.self.yaw));
      const angleFromWatch = Math.abs(wrapAngle(soundYaw - watchYaw));
      if (angleFromFacing <= minAngleRad && angleFromWatch <= minAngleRad) continue;

      const score = (1 - s.ageSeconds / 0.8) * 1.4 + (1 - dist / 15.0) + (s.kind === 'gunshot' ? 0.6 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }

  /**
   * Dropped-Bomb Pickup Denial Utility (`CT_Guard_Dropped_Bomb`):
   * When guarding a dropped C4 (`assignment.watchPos`) at 6–22m and carrying Molotov (preferred) or HE,
   * lob directly onto `watchPos` when an enemy approaches (<=6m visible), footsteps occur (<=5.5m, <=0.6s),
   * or a smoke pops on the bomb (<=4.5m) to deny ninja-grabs!
   */
  private tryStartDroppedBombDenialUtility(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    eyePos: Vec3,
    assignment: RoleAssignment | undefined,
    plan: TeamPlan | undefined,
    action: AgentAction,
  ): AgentDecisionResult | null {
    if (
      plan?.name !== 'CT_Guard_Dropped_Bomb' ||
      !assignment?.watchPos ||
      this.utilityPhase !== 'idle' ||
      obs.self.reloading ||
      obs.tick < this.freehandUtilityCooldownUntilTick ||
      (obs.self.molotovs <= 0 && obs.self.hes <= 0)
    ) {
      return null;
    }

    const self = obs.self;
    const watchPos = assignment.watchPos;
    const distToWatch = distanceXZ(self.pos, watchPos);
    if (distToWatch < 6.0 || distToWatch > 22.0) {
      return null;
    }

    let hasVisibleEnemyNearBomb = false;
    let closestVisibleDist = Infinity;
    for (let i = 0; i < obs.visibleEnemies.length; i++) {
      const e = obs.visibleEnemies[i];
      if (e.distance < closestVisibleDist) closestVisibleDist = e.distance;
      if (distanceXZ(e.pos, watchPos) <= 6.0) {
        hasVisibleEnemyNearBomb = true;
      }
    }
    if (obs.visibleEnemies.length > 0 && closestVisibleDist < 9.0) {
      return null; // Point-blank duel: never pull grenade pin in enemy's face!
    }

    let hasFootstepNearBomb = false;
    for (let i = 0; i < obs.heardSounds.length; i++) {
      const s = obs.heardSounds[i];
      if (s.kind !== 'footstep' || s.ageSeconds > 0.6) continue;
      if (distanceXZ(s.estimatedPos, watchPos) > 5.5) continue;
      if (isLikelyAllySoundTrail(s.estimatedPos, s.kind, s.ageSeconds, self.pos, obs.teammates)) {
        continue;
      }
      hasFootstepNearBomb = true;
      break;
    }

    let hasSmokeOnBomb = false;
    for (let i = 0; i < obs.visibleSmokes.length; i++) {
      if (distanceXZ(obs.visibleSmokes[i].pos, watchPos) <= 4.5) {
        hasSmokeOnBomb = true;
        break;
      }
    }

    if (!hasVisibleEnemyNearBomb && !hasFootstepNearBomb && !hasSmokeOnBomb) {
      return null;
    }

    const triggerDesc = hasVisibleEnemyNearBomb
      ? 'enemy spotted near dropped C4'
      : hasFootstepNearBomb
        ? 'enemy footsteps near dropped C4'
        : 'T smoke popped on dropped C4';

    const denialKinds: UtilityId[] = ['molotov', 'he'];
    for (let i = 0; i < denialKinds.length; i++) {
      const dKind = denialKinds[i];
      if (countSelfUtility(self, dKind) <= 0) continue;
      if (dKind === 'molotov' && isFireOverlapping(obs, watchPos)) continue;
      if (
        dKind === 'he' &&
        !hasVisibleEnemyNearBomb &&
        !hasFootstepNearBomb &&
        isFireOverlapping(obs, watchPos)
      ) {
        continue;
      }

      const dSlot = slotForUtility(dKind);
      const uphillLoft = watchPos.y > self.pos.y + 0.6 ? 0.65 : 0;
      const loftTarget =
        uphillLoft > 0 ? { x: watchPos.x, y: watchPos.y + uphillLoft, z: watchPos.z } : watchPos;
      const sol = solveBallisticThrow(eyePos, loftTarget);
      const tYaw = sol ? sol.yaw : desiredYaw(self.pos, watchPos);
      const tPitch = sol ? clamp(sol.pitch, -0.35, 1.02) : 0.16;

      if (!isFreehandUtilitySafe(obs, dSlot, watchPos, tYaw, false, tPitch, 6.0).safe) {
        continue;
      }

      this.cancelInfoPeek();
      this.coverHugActive = false;
      this.utilitySlot = dSlot;
      this.utilityTargetPos = cloneVec3(watchPos);
      this.utilityExplicitYaw = tYaw;
      this.utilityExplicitPitch = tPitch;
      this.utilityIsCounterClear = false;
      this.utilityIsDefuseDenial = false;
      this.utilityIsPickupDenial = true;
      this.utilityActiveLineupId = null;
      this.utilityPhase = 'equipping';
      this.utilityTimeoutTick = obs.tick + 44;
      action.equipSlot = dSlot;
      const turn = this.computeTurnDelta(self.yaw, self.pitch, tYaw, tPitch, 'combat');
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;
      this.navProgressSamples = [];

      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'utility_equip',
          resolveZoneAtPos(mapMeta, watchPos),
          watchPos,
          `Dropped-bomb denial (${triggerDesc}) — lobbing ${dKind} onto C4 (${distToWatch.toFixed(1)}m)`,
        ),
      };
    }

    return null;
  }

  private findStrongestNearbyBelief(obs: TeamStructuredObservation, maxDist: number): BeliefEntry | null {
    let best: BeliefEntry | null = null;
    let bestScore = -1;
    for (let i = 0; i < this.beliefState.enemyBeliefs.length; i++) {
      const b = this.beliefState.enemyBeliefs[i];
      if (b.confidence < 0.35) continue;
      const dist = distanceXZ(obs.self.pos, b.pos);
      if (dist > maxDist) continue;
      const score = b.confidence * 2.0 - dist / maxDist;
      if (score > bestScore) {
        bestScore = score;
        best = b;
      }
    }
    return best;
  }

  private findClusteredBeliefForHe(obs: TeamStructuredObservation): Vec3 | null {
    const beliefs = this.beliefState.enemyBeliefs;
    for (let i = 0; i < beliefs.length; i++) {
      const b = beliefs[i];
      if (b.confidence < 0.45) continue;
      const dist = distanceXZ(obs.self.pos, b.pos);
      if (dist < FREEHAND_MOLOTOV_HE_MIN_DIST || dist > 23.0) continue;
      // High priority if 2+ beliefs clustered within 6m, OR strong stationary belief behind cover
      let clusterCount = 1;
      for (let j = 0; j < beliefs.length; j++) {
        if (i !== j && distanceXZ(b.pos, beliefs[j].pos) <= 6.0) clusterCount++;
      }
      if (clusterCount >= 2 || b.confidence >= 0.72) {
        return b.pos;
      }
    }
    return null;
  }

  private findHazardFire(
    obs: TeamStructuredObservation,
  ): TeamStructuredObservation['visibleFires'][number] | null {
    let closest: TeamStructuredObservation['visibleFires'][number] | null = null;
    let closestDist = Infinity;
    for (let i = 0; i < obs.visibleFires.length; i++) {
      const fire = obs.visibleFires[i];
      if (Math.abs(obs.self.pos.y - fire.pos.y) > FIRE_EVADE_MAX_Y_DIFF) continue;
      const d = distanceXZ(obs.self.pos, fire.pos);
      if (d < fire.radius + FIRE_EVADE_MARGIN && d < closestDist) {
        closestDist = d;
        closest = fire;
      }
    }
    return closest;
  }

  /**
   * Picks the clearest localRayDistances direction pointing AWAY from active FireZone(s),
   * avoiding walls and avoiding stepping into any adjacent overlapping fire.
   */
  private computeFireEscapeYaw(
    obs: TeamStructuredObservation,
    hazardFire: TeamStructuredObservation['visibleFires'][number],
  ): number {
    const awayX = obs.self.pos.x - hazardFire.pos.x;
    const awayZ = obs.self.pos.z - hazardFire.pos.z;
    const awayLen = Math.hypot(awayX, awayZ);
    const awayYaw =
      awayLen >= 0.05
        ? Math.atan2(-awayX, -awayZ)
        : wrapAngle(obs.self.yaw + Math.PI);

    const rays = obs.localRayDistances;
    if (!rays || rays.length < 16) {
      return awayYaw;
    }

    let bestYaw = awayYaw;
    let bestScore = -Infinity;

    for (let i = 0; i < rays.length; i++) {
      const rayDist = rays[i] ?? 0;
      const rayYaw = wrapAngle(obs.self.yaw + (i / rays.length) * 2 * Math.PI);
      const awayAlign = Math.cos(wrapAngle(rayYaw - awayYaw)); // +1 directly away, -1 into fire

      // Probe 2.5m along this candidate ray to avoid running into another fire patch
      const probeX = obs.self.pos.x - Math.sin(rayYaw) * 2.5;
      const probeZ = obs.self.pos.z - Math.cos(rayYaw) * 2.5;
      let entersOtherFire = false;
      for (let f = 0; f < obs.visibleFires.length; f++) {
        const other = obs.visibleFires[f];
        if (Math.abs(obs.self.pos.y - other.pos.y) > FIRE_EVADE_MAX_Y_DIFF) continue;
        if (Math.hypot(probeX - other.pos.x, probeZ - other.pos.z) < other.radius + 0.4) {
          entersOtherFire = true;
          break;
        }
      }

      let score = awayAlign * 5.0 + Math.min(rayDist, 10.0) * 0.85;
      if (rayDist < 1.2) score -= 14.0;
      else if (rayDist < 2.2) score -= 4.0;
      if (entersOtherFire) score -= 4.5;

      if (score > bestScore) {
        bestScore = score;
        bestYaw = rayYaw;
      }
    }

    return bestYaw;
  }

  private findContainingSmoke(
    obs: TeamStructuredObservation,
  ): TeamStructuredObservation['visibleSmokes'][number] | null {
    let closest: TeamStructuredObservation['visibleSmokes'][number] | null = null;
    let closestDist = Infinity;
    for (let i = 0; i < obs.visibleSmokes.length; i++) {
      const sm = obs.visibleSmokes[i];
      const d = distanceXZ(obs.self.pos, sm.pos);
      if (d <= sm.radius + 1.2 && d < closestDist) {
        closestDist = d;
        closest = sm;
      }
    }
    return closest;
  }

  /**
   * Computes the safest unobstructed horizontal escape bearing out of a containing smoke cloud:
   * - Blends vector away from smoke center with own spawn-side safety bias (`CT -> -Z`, `T -> +Z`).
   * - Picks the clearest `localRayDistances` escape ray within +/-75 deg of the safe exit vector
   *   (falling back to all rays only if every +/-75 deg ray is wall-blocked), avoiding active fires.
   */
  private computeSmokeEscapeYaw(
    obs: TeamStructuredObservation,
    smoke: TeamStructuredObservation['visibleSmokes'][number] | null,
  ): number {
    const self = obs.self;
    const spawnBiasZ = self.team === 'CT' ? -1.0 : 1.0;

    let awayDirX = 0;
    let awayDirZ = 0;
    if (smoke) {
      const dx = self.pos.x - smoke.pos.x;
      const dz = self.pos.z - smoke.pos.z;
      const len = Math.hypot(dx, dz);
      if (len >= 0.15) {
        awayDirX = dx / len;
        awayDirZ = dz / len;
      }
    }

    const safeX = awayDirX * 0.65;
    const safeZ = awayDirZ * 0.65 + spawnBiasZ * 0.55;
    const safeYaw =
      Math.hypot(safeX, safeZ) >= 0.05
        ? Math.atan2(-safeX, -safeZ)
        : Math.atan2(0, -spawnBiasZ);

    const rays = obs.localRayDistances;
    if (!rays || rays.length < 16) {
      return safeYaw;
    }

    const coneRad = (75 * Math.PI) / 180;
    const pickBest = (restrictToCone: boolean): { yaw: number; bestRayDist: number; score: number } => {
      let bestYaw = safeYaw;
      let bestScore = -Infinity;
      let bestRayDist = 0;

      for (let i = 0; i < rays.length; i++) {
        const rayDist = rays[i] ?? 0;
        const rayYaw = wrapAngle(self.yaw + (i / rays.length) * 2 * Math.PI);
        const relAngle = Math.abs(wrapAngle(rayYaw - safeYaw));
        if (restrictToCone && relAngle > coneRad) continue;

        const align = Math.cos(relAngle);
        const probeX = self.pos.x - Math.sin(rayYaw) * 2.2;
        const probeZ = self.pos.z - Math.cos(rayYaw) * 2.2;

        let entersFire = false;
        for (let f = 0; f < obs.visibleFires.length; f++) {
          const fire = obs.visibleFires[f];
          if (Math.abs(self.pos.y - fire.pos.y) > FIRE_EVADE_MAX_Y_DIFF) continue;
          if (Math.hypot(probeX - fire.pos.x, probeZ - fire.pos.z) < fire.radius + 0.6) {
            entersFire = true;
            break;
          }
        }

        let entersOtherSmoke = false;
        for (let s = 0; s < obs.visibleSmokes.length; s++) {
          const other = obs.visibleSmokes[s];
          if (smoke && other.id === smoke.id) continue;
          if (Math.hypot(probeX - other.pos.x, probeZ - other.pos.z) < other.radius + 0.4) {
            entersOtherSmoke = true;
            break;
          }
        }

        let score = align * 4.5 + Math.min(rayDist, 9.0) * 0.85;
        if (rayDist < 1.2) score -= 14.0;
        else if (rayDist < 2.2) score -= 4.0;
        if (entersFire) score -= 10.0;
        if (entersOtherSmoke) score -= 4.0;

        if (score > bestScore) {
          bestScore = score;
          bestYaw = rayYaw;
          bestRayDist = rayDist;
        }
      }

      return { yaw: bestYaw, bestRayDist, score: bestScore };
    };

    const conePick = pickBest(true);
    if (conePick.bestRayDist >= 1.4 && conePick.score > -4.0) {
      return conePick.yaw;
    }
    return pickBest(false).yaw;
  }

  /**
   * Finds the best walkable `mapMeta.navNodes` position outside the containing smoke sphere
   * (preferring own spawn side, avoiding active fires, and penalizing the same blocked waist-high crate bearing).
   */
  private findNearestSmokeExitNavNode(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    smokeCenter: Vec3 | null,
    smokeRadius: number,
    blockedDirYaw: number,
  ): Vec3 | null {
    const self = obs.self;
    const spawnSignZ = self.team === 'CT' ? -1 : 1;
    let bestPos: Vec3 | null = null;
    let bestScore = -Infinity;

    for (let i = 0; i < mapMeta.navNodes.length; i++) {
      const node = mapMeta.navNodes[i];
      if (Math.abs(node.pos.y - self.pos.y) > 2.4) continue;
      const distSelf = distanceXZ(self.pos, node.pos);
      if (distSelf < 1.5 || distSelf > 22.0) continue;
      if (smokeCenter && distanceXZ(node.pos, smokeCenter) < smokeRadius + 1.4) continue;

      let insideFire = false;
      for (let f = 0; f < obs.visibleFires.length; f++) {
        const fire = obs.visibleFires[f];
        if (Math.abs(node.pos.y - fire.pos.y) > FIRE_EVADE_MAX_Y_DIFF) continue;
        if (distanceXZ(node.pos, fire.pos) < fire.radius + 1.2) {
          insideFire = true;
          break;
        }
      }
      if (insideFire) continue;

      const bearingToNode = desiredYaw(self.pos, node.pos);
      const blockedAlign = Math.cos(wrapAngle(bearingToNode - blockedDirYaw));
      const spawnBonus = (node.pos.z - self.pos.z) * spawnSignZ * 0.25;
      let score = -distSelf + spawnBonus;
      if (blockedAlign > 0.72) score -= 6.0;

      if (score > bestScore) {
        bestScore = score;
        bestPos = node.pos;
      }
    }

    return bestPos ? cloneVec3(bestPos) : null;
  }

  private findRelevantSightline(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    preferredTargetZone: ZoneId | null,
  ): SightlineHint | null {
    let best: SightlineHint | null = null;
    let bestScore = Infinity;
    for (let i = 0; i < mapMeta.sightlines.length; i++) {
      const hint = mapMeta.sightlines[i];
      if (hint.fromZone !== obs.self.zoneId) continue;
      const d = distanceXZ(obs.self.pos, hint.fromPos);
      if (d > 9.5) continue;
      const zoneBonus = preferredTargetZone && hint.toZone === preferredTargetZone ? -4.0 : 0;
      const score = d + zoneBonus;
      if (score < bestScore) {
        bestScore = score;
        best = hint;
      }
    }
    return best;
  }

  private getActiveBlockedNodeIds(tick: number): Set<number> {
    const active = new Set<number>();
    for (const [id, expireTick] of this.blockedNavNodes.entries()) {
      if (tick >= expireTick) {
        this.blockedNavNodes.delete(id);
      } else {
        active.add(id);
      }
    }
    return active;
  }

  private getNavigationWaypoint(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    dest: Vec3,
    avoidHazards?: NavAvoidHazards,
  ): { waypoint: Vec3; nodeId: number } {
    const blocked = this.getActiveBlockedNodeIds(obs.tick);
    const currentNodeId = this.cachedPathNodeIds[this.pathIndex] ?? -1;
    const currentNodeInvalid = currentNodeId >= 0 && blocked.has(currentNodeId);

    // Check if an active smoke or fire hazard appeared directly onto our remaining cached path
    let pathBlockedByHazard = false;
    if (
      avoidHazards &&
      this.cachedPath.length > 0 &&
      this.pathIndex < this.cachedPath.length
    ) {
      const checkHazards = (vols?: ReadonlyArray<{ pos: Vec3; radius: number }>): boolean => {
        if (!vols || vols.length === 0) return false;
        const limit = Math.min(this.cachedPath.length, this.pathIndex + 4);
        for (let k = this.pathIndex; k < limit; k++) {
          const wp = this.cachedPath[k];
          for (let h = 0; h < vols.length; h++) {
            const vol = vols[h];
            if (distanceXZ(wp, vol.pos) < vol.radius + 1.0 && distanceXZ(dest, vol.pos) >= vol.radius + 1.2) {
              return true;
            }
          }
        }
        return false;
      };
      pathBlockedByHazard =
        checkHazards(avoidHazards.fires) || checkHazards(avoidHazards.smokes);
    }

    // NEVER run unconditional periodic A* recomputation (prevents yo-yo pathIndex=0 resets!).
    // Recompute ONLY when: (a) path empty/exhausted, (b) targetPos shifted > 1.8m,
    // (c) current waypoint is blacklisted/invalid, (d) fresh hazard appeared on remaining path, or (e) stuckRecovery cleared cache.
    const needRecompute =
      this.cachedPath.length === 0 ||
      this.pathIndex >= this.cachedPath.length ||
      this.cachedPathTarget === null ||
      distanceXZ(this.cachedPathTarget, dest) > 1.8 ||
      currentNodeInvalid ||
      pathBlockedByHazard;

    if (needRecompute) {
      const res = findNavPathDetailed(mapMeta, obs.self.pos, dest, {
        yaw: obs.self.yaw,
        localRayDistances: obs.localRayDistances,
        blockedNodeIds: blocked.size > 0 ? blocked : undefined,
        avoidHazards,
      });
      this.cachedPath = res.waypoints;
      this.cachedPathNodeIds = res.nodeIds;
      this.cachedPathTarget = cloneVec3(dest);
      this.pathIndex = 0;
    }

    while (
      this.pathIndex < this.cachedPath.length - 1 &&
      distanceXZ(obs.self.pos, this.cachedPath[this.pathIndex]) < 1.1 &&
      Math.abs(obs.self.pos.y - this.cachedPath[this.pathIndex].y) < 0.7
    ) {
      this.pathIndex++;
    }

    return {
      waypoint: this.cachedPath[this.pathIndex] ?? dest,
      nodeId: this.cachedPathNodeIds[this.pathIndex] ?? -1,
    };
  }

  /**
   * Obstacle-aware tangential local steering + visible fire avoidance.
   * Checks the exact ray closest to desired movement bearing and blends tangential steering
   * toward whichever adjacent ray (+/-22.5 deg, +/-45 deg) has greater wall clearance!
   */
  private computeSteeredMove(
    obs: TeamStructuredObservation,
    wp: Vec3,
    allowFireDetour: boolean,
  ): { moveForward: number; moveRight: number } {
    let dx = wp.x - obs.self.pos.x;
    let dz = wp.z - obs.self.pos.z;
    const distToWp = Math.hypot(dx, dz);
    if (distToWp < 1e-5) return { moveForward: 0, moveRight: 0 };

    // Avoid walking straight into visible molotov fire unless in hard crunch.
    if (allowFireDetour && obs.visibleFires.length > 0) {
      for (let i = 0; i < obs.visibleFires.length; i++) {
        const fire = obs.visibleFires[i];
        const dFire = distanceXZ(obs.self.pos, fire.pos);
        if (dFire < fire.radius + 1.4) {
          const rx = obs.self.pos.x - fire.pos.x;
          const rz = obs.self.pos.z - fire.pos.z;
          const rLen = Math.max(0.1, Math.hypot(rx, rz));
          dx += (rx / rLen) * 3.0;
          dz += (rz / rLen) * 3.0;
        }
      }
    }

    const rays = obs.localRayDistances;
    if (rays && rays.length >= 16 && distToWp > 0.55) {
      const moveBearing = Math.atan2(-dx, -dz);
      const rIdx = rayIdxForBearing(moveBearing, obs.self.yaw, rays.length);
      const rayDist = rays[rIdx] ?? 12;
      const leftShoulder = rays[(rIdx + 1) % 16] ?? 12;
      const rightShoulder = rays[(rIdx + 15) % 16] ?? 12;

      if (rayDist < 1.05 || leftShoulder < 0.72 || rightShoulder < 0.72) {
        const leftClear =
          (rays[(rIdx + 1) % 16] ?? 0) * 0.45 +
          (rays[(rIdx + 2) % 16] ?? 0) * 0.35 +
          (rays[(rIdx + 3) % 16] ?? 0) * 0.2;
        const rightClear =
          (rays[(rIdx + 15) % 16] ?? 0) * 0.45 +
          (rays[(rIdx + 14) % 16] ?? 0) * 0.35 +
          (rays[(rIdx + 13) % 16] ?? 0) * 0.2;
        // Hysteresis prevents dead-center jitter when facing a symmetric stone crate!
        let avoidSign: -1 | 1;
        if (Math.abs(leftClear - rightClear) < 0.45) {
          avoidSign = this.lastAvoidSign;
        } else {
          avoidSign = leftClear > rightClear ? 1 : -1;
        }
        this.lastAvoidSign = avoidSign;
        const worstClear = Math.min(rayDist, leftShoulder * 1.15, rightShoulder * 1.15);
        const severity = clamp((1.05 - worstClear) / 0.65, 0.38, 1.0);
        const steeredBearing = moveBearing + avoidSign * (0.68 + severity * 0.58);
        dx = -Math.sin(steeredBearing);
        dz = -Math.cos(steeredBearing);
      }
    }

    return worldDirToLocalMove(dx, dz, obs.self.yaw);
  }

  /**
   * Computes a safe cover-tuck movement vector (for `combat_reload_cover` and `combat_tuck_cover`)
   * that ducks into an OPEN lateral/rear pocket adjacent to cover — NEVER sprinting face-first
   * into a wall that is already < 1.0m away!
   */
  private computeSafeTuckCoverMove(
    obs: TeamStructuredObservation,
  ): { moveForward: number; moveRight: number } {
    const rays = obs.localRayDistances;
    if (!rays || rays.length < 16) {
      return { moveForward: -0.65, moveRight: this.combatStrafeDir * 0.75 };
    }

    // Candidate indices: lateral & rear hemisphere relative to enemy-facing self.yaw
    // 4=left(90°), 5=112.5°, 6=135°, 7=157.5°, 8=back(180°), 9=202.5°, 10=225°, 11=247.5°, 12=right(270°)
    const candidates = [4, 5, 6, 7, 8, 9, 10, 11, 12];
    let bestIdx = 8;
    let bestScore = -Infinity;

    for (let c = 0; c < candidates.length; c++) {
      const idx = candidates[c]!;
      const d = rays[idx] ?? 0;
      const dL = rays[(idx + 1) % 16] ?? 0;
      const dR = rays[(idx + 15) % 16] ?? 0;
      const corridorMin = Math.min(d, dL * 1.18, dR * 1.18);

      // Heavily penalize running into a close wall (< 1.15m)
      if (d < 0.85) {
        const fallbackScore = d - 20;
        if (fallbackScore > bestScore) {
          bestScore = fallbackScore;
          bestIdx = idx;
        }
        continue;
      }

      // Ideal CS2 cover tuck: open space to slide into (d >= 1.4m) right past a nearby wall corner!
      const isLeftSide = idx < 8;
      const frontCoverWall = isLeftSide
        ? Math.min(rays[2] ?? 12, rays[3] ?? 12)
        : idx > 8
          ? Math.min(rays[13] ?? 12, rays[14] ?? 12)
          : Math.min(rays[3] ?? 12, rays[13] ?? 12);
      const coverCornerBonus = frontCoverWall < 3.2 ? 2.2 : 0;
      const lateralBonus = idx >= 5 && idx <= 11 ? 0.6 : 0.2;
      const openScore = Math.min(d, 5.5) * 0.75 + Math.min(corridorMin, 3.5) * 0.55;
      const score = openScore + coverCornerBonus + lateralBonus;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    const relAngle = (bestIdx / 16) * Math.PI * 2;
    // In local agent coordinates: relAngle=0 is forward (+moveForward), PI/2 is left (-moveRight)
    const moveForward = Math.cos(relAngle);
    const moveRight = -Math.sin(relAngle);
    return { moveForward, moveRight };
  }

  /**
   * Picks the safest wide open escape bearing from 16-ray Lidar using 3-ray sector minimum clearance
   * so stuck-recovery NEVER picks a narrow crack aimed back into a crate or doorway corner.
   */
  private pickWideOpenEscapeAngle(
    obs: TeamStructuredObservation,
    preferredDest: Vec3 | null,
    avoidBearing: number | null,
  ): number {
    const rays = obs.localRayDistances;
    const destBearing = preferredDest ? desiredYaw(obs.self.pos, preferredDest) : obs.self.yaw;
    let bestRayAngle = wrapAngle(obs.self.yaw + this.stuckFlipParity * Math.PI * 0.65);
    let bestRayScore = -Infinity;

    if (rays && rays.length >= 16) {
      for (let i = 0; i < rays.length; i++) {
        const d = rays[i] ?? 0;
        const dL = rays[(i + 1) % 16] ?? 0;
        const dR = rays[(i + 15) % 16] ?? 0;
        const sectorMin = Math.min(d, dL, dR);
        if (d < 1.15) continue;

        const rayYaw = wrapAngle(obs.self.yaw + (i / rays.length) * 2 * Math.PI);
        // Strongly avoid the exact direction that just stalled!
        let awayFromBlocked = 0;
        if (avoidBearing !== null) {
          const dotBlocked = Math.cos(wrapAngle(rayYaw - avoidBearing));
          if (dotBlocked > 0.78) continue;
          awayFromBlocked = (1 - dotBlocked) * 0.85;
        }
        const alignToDest = Math.cos(wrapAngle(rayYaw - destBearing));
        const parityBias =
          Math.sin(wrapAngle(rayYaw - destBearing)) * this.stuckFlipParity * 0.65;
        const score =
          Math.min(sectorMin, 6.0) * 1.25 +
          Math.min(d, 8.0) * 0.55 +
          alignToDest * 0.7 +
          awayFromBlocked +
          parityBias;

        if (score > bestRayScore) {
          bestRayScore = score;
          bestRayAngle = rayYaw;
        }
      }
    }
    return bestRayAngle;
  }

  /**
   * Rolling 1.12s (72-tick) walking-aware stuck detection with 3.0s non-choke node blacklist and
   * 0.40s (26-tick) open-ray escape steering toward the clearest ray direction!
   */
  private updateZeroStuckRecovery(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    dest: Vec3,
    currentNodeId: number,
    activelyNavigating: boolean,
    action: AgentAction,
  ): boolean {
    if (obs.tick < this.stuckEscapeUntilTick) {
      const escapeLocal = worldDirToLocalMove(
        this.stuckEscapeDir.x,
        this.stuckEscapeDir.z,
        obs.self.yaw,
      );
      action.moveForward = escapeLocal.moveForward;
      action.moveRight = escapeLocal.moveRight;
      action.walk = false;
      return true;
    }

    if (!activelyNavigating) {
      this.navProgressSamples = [];
      return false;
    }

    const walkingNow = obs.self.walking || action.walk;
    this.navProgressSamples.push({
      tick: obs.tick,
      pos: cloneVec3(obs.self.pos),
      walking: walkingNow,
    });
    while (
      this.navProgressSamples.length > 2 &&
      obs.tick - this.navProgressSamples[0].tick > STUCK_WINDOW_TICKS + 6
    ) {
      this.navProgressSamples.shift();
    }

    const oldest = this.navProgressSamples[0];
    if (!oldest || obs.tick - oldest.tick < STUCK_WINDOW_TICKS) {
      return false;
    }

    let walkSamples = 0;
    for (let i = 0; i < this.navProgressSamples.length; i++) {
      if (this.navProgressSamples[i].walking) walkSamples++;
    }
    const wasQuietWalking =
      walkingNow || walkSamples >= Math.ceil(this.navProgressSamples.length * 0.5);
    const minDisp = wasQuietWalking ? STUCK_MIN_DISP_WALK_METERS : STUCK_MIN_DISP_RUN_METERS;

    const displacement = distanceXZ(obs.self.pos, oldest.pos);
    if (displacement >= minDisp) {
      return false;
    }

    // STUCK DETECTED! Blacklist non-choke nodes (degree > 2) for 3.0s, recompute A*, and steer along clearest open ray!
    // NEVER blacklist narrow choke nodes whose neighbors.length <= 2 (like B Tunnel exit!).
    const expireTick = obs.tick + STUCK_BLOCK_NODE_TICKS;
    if (currentNodeId >= 0) {
      const curNode = mapMeta.navNodes.find((n) => n.id === currentNodeId);
      if (curNode && curNode.neighbors.length > 2) {
        this.blockedNavNodes.set(currentNodeId, expireTick);
      }
    }
    const nearNode = findNearestNavNode(mapMeta, obs.self.pos);
    if (nearNode && distanceXZ(obs.self.pos, nearNode.pos) < 3.0 && nearNode.neighbors.length > 2) {
      this.blockedNavNodes.set(nearNode.id, expireTick);
    }
    this.cachedPath = [];
    this.cachedPathNodeIds = [];
    this.navProgressSamples = [];

    // Flip preferred escape hemisphere on consecutive stalls so symmetric crates never cause ping-pong!
    if (obs.tick - this.lastStuckTriggerTick < 256) {
      this.stuckFlipParity = this.stuckFlipParity > 0 ? -1 : 1;
    }
    this.lastStuckTriggerTick = obs.tick;

    const bestRayAngle = this.pickWideOpenEscapeAngle(obs, dest, desiredYaw(obs.self.pos, dest));

    this.stuckEscapeDir = { x: -Math.sin(bestRayAngle), z: -Math.cos(bestRayAngle) };
    this.stuckEscapeUntilTick = obs.tick + STUCK_ESCAPE_TICKS;
    const escapeLocal = worldDirToLocalMove(
      this.stuckEscapeDir.x,
      this.stuckEscapeDir.z,
      obs.self.yaw,
    );
    action.moveForward = escapeLocal.moveForward;
    action.moveRight = escapeLocal.moveRight;
    action.walk = false;
    return true;
  }

  private buildTrace(
    obs: TeamStructuredObservation,
    assignment: RoleAssignment | undefined,
    plan: TeamPlan | undefined,
    activeBehavior: string,
    targetZone: ZoneId | null,
    targetPos: Vec3 | null,
    reason: string,
  ): DecisionTrace {
    const iglTag = extractIglTag(plan);
    const fullReason =
      iglTag && !reason.includes('[IGL ') ? `${reason} ${iglTag}` : reason;

    return {
      tick: obs.tick,
      agentId: this.agentId,
      team: obs.self.team,
      role: assignment?.role ?? 'skirmisher',
      planName: plan?.name ?? 'Independent',
      activeBehavior,
      targetZone,
      targetPos: targetPos ? cloneVec3(targetPos) : null,
      visibleEnemyCount: obs.visibleEnemies.length,
      heardSoundCount: obs.heardSounds.length,
      beliefCount: this.beliefState.enemyBeliefs.length,
      reason: fullReason,
      beliefSnapshot: this.beliefState.enemyBeliefs
        .slice(0, 5)
        .map((b) => ({ ...b, pos: cloneVec3(b.pos) })),
    };
  }

  private releaseUtilityAction(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    slot: EquipSlot,
    targetPos: Vec3,
    throwYaw: number,
    isLineup: boolean,
  ): void {
    const uKind = utilityForSlot(slot) ?? 'smoke';
    const targetZone = resolveZoneAtPos(mapMeta, targetPos);

    this.emitTeamEvent({
      tick: obs.tick,
      simTime: obs.simTime,
      agentId: this.agentId,
      kind: 'utility_spent',
      pos: cloneVec3(targetPos),
      zoneId: targetZone,
      utilityKind: uKind,
      reason: isLineup ? `lineup:${this.utilityActiveLineupId ?? 'ok'}` : 'freehand',
      confidence: 1.0,
    });

    if (this.utilityActiveLineupId) {
      this.thrownLineupIds.add(this.utilityActiveLineupId);
    }

    if (!isLineup) {
      this.freehandUtilityCooldownUntilTick = Math.max(
        this.freehandUtilityCooldownUntilTick,
        obs.tick + this.rng.int(FREEHAND_UTILITY_COOLDOWN_MIN_TICKS, FREEHAND_UTILITY_COOLDOWN_MAX_TICKS),
      );
    }

    if (slot === 5) {
      const popPos = isLineup ? cloneVec3(targetPos) : estimateFlashPopPos(obs.self.pos, targetPos);
      const estPopTick = obs.tick + FLASH_FUSE_TICKS;
      this.emitTeamEvent({
        tick: obs.tick,
        simTime: obs.simTime,
        agentId: this.agentId,
        kind: 'flash_callout',
        pos: popPos,
        zoneId: targetZone,
        utilityKind: 'flash',
        estimatedPopTick: estPopTick,
        confidence: 1.0,
      });

      this.flashThrownAtTick = obs.tick;
      // Exact 1.40s (90-tick) flash fuse: stay combat-ready until [popTick - 24, popTick + 4]!
      this.ownFlashPopTick = estPopTick;
      const side = this.combatStrafeDir >= 0 ? 1 : -1;
      this.flashAvoidYaw = wrapAngle(throwYaw + side * ANTI_SELF_FLASH_TURN_RAD);
      this.utilityPhase = 'returning';
      this.utilityActiveLineupId = null;
      this.utilityExplicitYaw = null;
      this.utilityExplicitPitch = null;
      this.utilityCooldownUntilTick = obs.tick + this.rng.int(340, 620);
    }
  }

  decide(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    assignment?: RoleAssignment,
    plan?: TeamPlan,
  ): AgentDecisionResult {
    const res = this.decideCore(obs, mapMeta, assignment, plan);
    this.applyUniversalAntiWallStuck(obs, mapMeta, res);
    return res;
  }

  /**
   * Universal final-stage anti-wall-jam & wall-slide guard covering ALL 40+ AI behaviors
   * (including combat tuck/reload, refrag_swing, fall_back_regroup, step_out_of_smoke, trade_follow):
   * 1. Instant 3-ray wall-slide: if commanded movement pushes straight into a wall (< 0.72m),
   *    deflects smoothly onto the nearest open tangential ray (>= 1.25m).
   * 2. Universal 0.69s (44-tick) hard-jam detector: if commanding movement while average speed
   *    stays < 0.75 m/s and net displacement < 0.30m, commits a 36-tick open-sector escape!
   */
  private applyUniversalAntiWallStuck(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    res: AgentDecisionResult,
  ): void {
    const self = obs.self;
    const act = res.action;
    if (!self.alive || (obs.phase !== 'live' && obs.phase !== 'round_end') || act.interact) {
      this.universalStallSamples = [];
      this.universalEscapeUntilTick = -1;
      return;
    }

    const mvMag = Math.hypot(act.moveForward, act.moveRight);
    const rays = obs.localRayDistances;

    // Active universal escape window: keep sliding off the wall even while returning fire,
    // unless deliberately stopping to counter-strafe/spray in open space away from walls.
    if (obs.tick < this.universalEscapeUntilTick) {
      const minRay = rays && rays.length > 0 ? Math.min(...rays) : 12;
      const openHardDuel = act.fire && obs.visibleEnemies.length > 0 && mvMag < 0.35 && minRay > 0.9;
      if (!openHardDuel) {
        const esc = worldDirToLocalMove(
          this.universalEscapeDir.x,
          this.universalEscapeDir.z,
          self.yaw,
        );
        act.moveForward = esc.moveForward;
        act.moveRight = esc.moveRight;
        act.walk = false;
        act.crouch = false;
        return;
      }
    }

    if (mvMag < 0.3) {
      this.universalStallSamples = [];
      return;
    }

    // World bearing of commanded movement vector
    const fwdX = -Math.sin(self.yaw);
    const fwdZ = -Math.cos(self.yaw);
    const rightX = Math.cos(self.yaw);
    const rightZ = -Math.sin(self.yaw);
    const wishX = fwdX * act.moveForward + rightX * act.moveRight;
    const wishZ = fwdZ * act.moveForward + rightZ * act.moveRight;
    const wishBearing = Math.atan2(-wishX, -wishZ);

    // Layer 1: Instant 3-ray wall-slide deflection whenever pushing face-first into a wall/crate!
    if (rays && rays.length >= 16) {
      const rIdx = rayIdxForBearing(wishBearing, self.yaw, rays.length);
      const centerD = rays[rIdx] ?? 12;
      const leftD = rays[(rIdx + 1) % 16] ?? 12;
      const rightD = rays[(rIdx + 15) % 16] ?? 12;
      if (centerD < 0.72 || leftD < 0.48 || rightD < 0.48) {
        // Pick closest open tangential ray within +/-4 steps (+/-90 deg)
        let slideIdx = -1;
        let bestSlideScore = -Infinity;
        for (let step = 1; step <= 5; step++) {
          for (const sign of [this.lastAvoidSign, -this.lastAvoidSign] as const) {
            const idx = (rIdx + sign * step + 16) % 16;
            const d = rays[idx] ?? 0;
            if (d < 1.15) continue;
            const dAdj1 = rays[(idx + 1) % 16] ?? 0;
            const dAdj2 = rays[(idx + 15) % 16] ?? 0;
            const score =
              Math.min(d, 5.0) +
              Math.min(dAdj1, dAdj2, 3.0) * 0.6 -
              step * 0.55 +
              (sign === this.lastAvoidSign ? 0.25 : 0);
            if (score > bestSlideScore) {
              bestSlideScore = score;
              slideIdx = idx;
            }
          }
        }
        if (slideIdx >= 0) {
          const slideYaw = wrapAngle(self.yaw + (slideIdx / 16) * Math.PI * 2);
          const slideLocal = worldDirToLocalMove(-Math.sin(slideYaw), -Math.cos(slideYaw), self.yaw);
          act.moveForward = slideLocal.moveForward * Math.min(1, mvMag);
          act.moveRight = slideLocal.moveRight * Math.min(1, mvMag);
        }
      }
    }

    // Layer 2: Universal 42-tick (0.66s) low-speed hard-jam & corner-oscillation watchdog.
    // Never wipe samples on crouch or transient single-bullet shots while commanding full movement
    // (otherwise combat_tuck_cover / recover_bomb ping-pong resets the timer every ~16 ticks!).
    const stationarySprayDuel =
      act.fire && obs.visibleEnemies.length > 0 && (act.crouch || mvMag < 0.45);
    if (stationarySprayDuel) {
      this.universalStallSamples = [];
      return;
    }

    this.universalStallSamples.push({
      tick: obs.tick,
      pos: cloneVec3(self.pos),
      spd: self.speed2D,
    });
    while (
      this.universalStallSamples.length > 2 &&
      obs.tick - this.universalStallSamples[0]!.tick > 44
    ) {
      this.universalStallSamples.shift();
    }

    const oldest = this.universalStallSamples[0];
    if (!oldest || obs.tick - oldest.tick < 42) {
      return;
    }

    const disp = distanceXZ(self.pos, oldest.pos);
    let sumSpd = 0;
    for (let i = 0; i < this.universalStallSamples.length; i++) {
      sumSpd += this.universalStallSamples[i]!.spd;
    }
    const avgSpd = sumSpd / this.universalStallSamples.length;

    if (disp < 0.36 && avgSpd < 1.15) {
      if (obs.tick - this.lastStuckTriggerTick < 256) {
        this.stuckFlipParity = this.stuckFlipParity > 0 ? -1 : 1;
      }
      this.lastStuckTriggerTick = obs.tick;
      this.universalStallSamples = [];
      this.cachedPath = [];
      this.cachedPathNodeIds = [];

      const nearNode = findNearestNavNode(mapMeta, self.pos);
      if (nearNode && distanceXZ(self.pos, nearNode.pos) < 2.6 && nearNode.neighbors.length > 2) {
        this.blockedNavNodes.set(nearNode.id, obs.tick + STUCK_BLOCK_NODE_TICKS);
      }

      const escapeAngle = this.pickWideOpenEscapeAngle(obs, res.trace?.targetPos ?? null, wishBearing);
      this.universalEscapeDir = { x: -Math.sin(escapeAngle), z: -Math.cos(escapeAngle) };
      this.universalEscapeUntilTick = obs.tick + 40;
      const esc = worldDirToLocalMove(
        this.universalEscapeDir.x,
        this.universalEscapeDir.z,
        self.yaw,
      );
      act.moveForward = esc.moveForward;
      act.moveRight = esc.moveRight;
      act.walk = false;
      act.crouch = false;
    }
  }

  /**
   * CS2-style post-round ('round_end') free movement & exit-frag behavior:
   * 1. Visible enemy -> equip gun, aim & strafe for exit frag / self-defense (`post_round_hunt`).
   * 2. Nearby dropped utility -> jog over to loot/save (`post_round_loot`).
   * 3. Clear area -> pull out knife, smoothly cruise open corridors/site with celebratory hops (`post_round_roam`).
   */
  private decidePostRound(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    assignment: RoleAssignment | undefined,
    plan: TeamPlan | undefined,
    fallbackZone: ZoneId,
    fallbackPos: Vec3,
  ): AgentDecisionResult {
    const action = cloneEmptyAction();
    const self = obs.self;
    const eyePos: Vec3 = {
      x: self.pos.x,
      y: self.pos.y + (self.crouched ? 1.1 : 1.62),
      z: self.pos.z,
    };

    // 1. Visible surviving opponent -> hunt exit frag / defend self!
    if (obs.visibleEnemies.length > 0) {
      let target = obs.visibleEnemies[0]!;
      for (let i = 1; i < obs.visibleEnemies.length; i++) {
        if (obs.visibleEnemies[i]!.distance < target.distance) {
          target = obs.visibleEnemies[i]!;
        }
      }
      if (self.activeSlot !== 1 && self.activeSlot !== 2) {
        action.equipSlot = 1;
      } else if (self.activeSlot === 1 && self.ammo <= 0 && self.reserve <= 0) {
        action.equipSlot = 2;
      } else if (self.ammo <= 0 && self.reserve > 0 && !self.reloading) {
        action.reload = true;
      }

      const aimPoint: Vec3 = target.visibleAimPoint
        ? cloneVec3(target.visibleAimPoint)
        : {
            x: target.pos.x,
            y: target.pos.y + (target.crouched ? 0.88 : 1.38),
            z: target.pos.z,
          };
      const tYaw = desiredYaw(self.pos, aimPoint);
      const tPitch = clamp(desiredPitch(eyePos, aimPoint), -0.55, 0.55);
      const turn = this.computeTurnDelta(self.yaw, self.pitch, tYaw, tPitch, 'combat', target.id);
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;

      const strafeSign = ((Math.floor(obs.tick / 26) + this.agentId) % 2 === 0 ? 1 : -1);
      action.moveRight = strafeSign * 0.72;
      action.moveForward = target.distance > 11 ? 0.55 : -0.15;

      const aligned = Math.abs(turn.yawErr) < 0.14 && Math.abs(turn.pitchErr) < 0.14;
      if (aligned && action.equipSlot === 0 && !self.reloading && self.ammo > 0) {
        action.fire = true;
      }
      return {
        action,
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'post_round_hunt',
          target.zoneId,
          cloneVec3(target.pos),
          `Post-round exit-frag duel vs #${target.id}`,
        ),
      };
    }

    // 2. Nearby dropped utility worth saving (< 9.0m)
    if (totalSelfUtility(self) < UTILITY_MAX_TOTAL && obs.visibleDroppedUtilities.length > 0) {
      let bestDrop = null as (typeof obs.visibleDroppedUtilities)[number] | null;
      let bestDist = 9.0;
      for (let i = 0; i < obs.visibleDroppedUtilities.length; i++) {
        const drop = obs.visibleDroppedUtilities[i]!;
        if (countSelfUtility(self, drop.kind) >= UTILITY_MAX_PER_KIND[drop.kind]) continue;
        const d = distanceXZ(self.pos, drop.pos);
        if (d < bestDist) {
          bestDist = d;
          bestDrop = drop;
        }
      }
      if (bestDrop) {
        const steered = this.computeSteeredMove(obs, bestDrop.pos, false);
        action.moveForward = steered.moveForward;
        action.moveRight = steered.moveRight;
        const tYaw = desiredYaw(self.pos, bestDrop.pos);
        const turn = this.computeTurnDelta(self.yaw, self.pitch, tYaw, -0.06, 'nav');
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        return {
          action,
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'post_round_loot',
            self.zoneId,
            cloneVec3(bestDrop.pos),
            `Post-round looting dropped ${bestDrop.kind}`,
          ),
        };
      }
    }

    // 3. Classic CS2 post-round knife-out free jog & celebratory bhop!
    const recentCloseHostile = obs.heardSounds.find(
      (s) => s.ageSeconds < 1.5 && s.estimatedDistance < 12 && (s.kind === 'gunshot' || s.kind === 'footstep'),
    );
    if (!recentCloseHostile && self.activeSlot !== 3) {
      action.equipSlot = 3;
    } else if (recentCloseHostile && self.activeSlot !== 1 && self.activeSlot !== 2) {
      action.equipSlot = 1;
    }

    // Pick a smooth open roam heading: prefer open forward corridor/neighbor node without running into walls
    const rays = obs.localRayDistances;
    let roamYaw = self.yaw;
    if (rays && rays.length >= 16) {
      let bestScore = -Infinity;
      let bestIdx = 0;
      const swayPref = Math.sin(obs.tick * 0.018 + this.agentId * 1.9) * 0.55;
      for (let i = 0; i < 16; i++) {
        const relAng = wrapAngle((i / 16) * Math.PI * 2);
        if (Math.abs(relAng) > 1.75) continue; // keep natural forward-ish arc unless boxed in
        const dCenter = rays[i] ?? 0;
        const dMinAdj = Math.min(dCenter, rays[(i + 1) % 16] ?? 0, rays[(i + 15) % 16] ?? 0);
        const score =
          Math.min(dCenter, 9.0) * 0.65 +
          Math.min(dMinAdj, 6.0) * 0.9 -
          Math.abs(wrapAngle(relAng - swayPref)) * 1.4;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if ((rays[bestIdx] ?? 0) < 1.8) {
        roamYaw = this.pickWideOpenEscapeAngle(obs, fallbackPos, self.yaw);
      } else {
        roamYaw = wrapAngle(self.yaw + (bestIdx / 16) * Math.PI * 2);
      }
    }

    const mv = worldDirToLocalMove(-Math.sin(roamYaw), -Math.cos(roamYaw), self.yaw);
    action.moveForward = mv.moveForward;
    action.moveRight = mv.moveRight;

    const lookYaw = recentCloseHostile
      ? wrapAngle(self.yaw + recentCloseHostile.relativeBearing)
      : wrapAngle(roamYaw + Math.sin(obs.tick * 0.04 + this.agentId * 2.1) * 0.24);
    const turn = this.computeTurnDelta(self.yaw, self.pitch, lookYaw, 0.0, 'nav');
    action.turnYaw = turn.turnYaw;
    action.turnPitch = turn.turnPitch;

    // Periodic celebratory CS bhop jump during knife-out post-round roam
    const hopCadence = 54 + (this.agentId % 4) * 7;
    if (
      !recentCloseHostile &&
      self.grounded &&
      self.speed2D > 2.4 &&
      (obs.tick + this.agentId * 13) % hopCadence === 0
    ) {
      action.jump = true;
    }

    return {
      action,
      trace: this.buildTrace(
        obs,
        assignment,
        plan,
        'post_round_roam',
        self.zoneId,
        fallbackPos,
        'Post-round free movement (CS2 round_end)',
      ),
    };
  }

  private decideCore(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    assignment?: RoleAssignment,
    plan?: TeamPlan,
  ): AgentDecisionResult {
    const isNewRoundTransition =
      this.lastRound !== -1 && (obs.round !== this.lastRound || obs.tick < this.lastTick);
    const isInitialRoundStart = this.lastRound === -1 && obs.tick <= 16;
    if (isNewRoundTransition || (!this.wasAlive && obs.self.alive)) {
      this.resetRoundState();
    }
    if (
      (isNewRoundTransition || isInitialRoundStart) &&
      obs.gameMode === 'bomb_defusal' &&
      obs.objective.bombStatus !== 'planted' &&
      obs.roundTimeRemaining > 10
    ) {
      this.roundStartRemaining = Math.max(
        15,
        Math.round(obs.roundTimeRemaining + (isInitialRoundStart ? obs.simTime : 0)),
      );
    } else if (
      obs.gameMode === 'bomb_defusal' &&
      obs.objective.bombStatus !== 'planted' &&
      obs.roundTimeRemaining > this.roundStartRemaining
    ) {
      this.roundStartRemaining = Math.ceil(obs.roundTimeRemaining);
    }
    this.lastRound = obs.round;
    this.lastTick = obs.tick;
    this.wasAlive = obs.self.alive;

    const action = cloneEmptyAction();
    const fallbackZone: ZoneId = assignment?.targetZone ?? obs.self.zoneId;
    const fallbackPos: Vec3 = assignment?.targetPos
      ? cloneVec3(assignment.targetPos)
      : findZoneCenter(mapMeta, fallbackZone);

    if (!obs.self.alive || obs.phase === 'match_end') {
      this.aimYawVel = 0;
      this.aimPitchVel = 0;
      this.activeTargetId = null;
      this.flickOvershootYaw = 0;
      this.flickOvershootTargetId = null;
      this.navSmoothYaw = null;
      this.navSmoothPitch = null;
      this.cachedNavSeamYaw = null;
      this.cachedNavBaseYaw = null;
      this.nextNavSeamTick = 0;
      this.combatCrouchStartTick = -1;
      this.combatCrouchUntilTick = -1;
      this.combatCrouchCooldownUntilTick = -1;
      this.lastScopePulseTick = -999;
      this.infoPeekPhase = 'idle';
      this.infoPeekTicksLeft = 0;
      this.infoPeekDir = 1;
      this.nextInfoPeekTick = 0;
      this.infoPeekSpottedCount = 0;
      this.navProgressSamples = [];
      const behavior = !obs.self.alive ? 'dead' : 'round_idle';
      const reason = !obs.self.alive
        ? 'Agent eliminated — awaiting next round'
        : `Match phase is ${obs.phase}`;
      return {
        action,
        trace: this.buildTrace(obs, assignment, plan, behavior, fallbackZone, fallbackPos, reason),
      };
    }

    // Authentic CS2 post-round free-play ('round_end'):
    // Alive bots never freeze like statues — they hunt visible saving enemies for exit frags,
    // loot nearby dropped utilities, or pull out their knife to jog/bhop smoothly around the site!
    if (obs.phase === 'round_end') {
      return this.decidePostRound(obs, mapMeta, assignment, plan, fallbackZone, fallbackPos);
    }

    // Step 1: Update belief state, smoke countdown memory, trade-frag tracker, and reaction timers strictly from obs + mapMeta.
    this.updateSmokeMemory(obs);
    this.updateBeliefs(obs, mapMeta, plan);
    this.updateTeammateRefragTracker(obs);
    this.updateReactionTimers(obs);

    const self = obs.self;
    let ammoDroppedThisTick = 0;
    if (
      this.prevCombatWeapon === self.activeWeapon &&
      this.prevCombatAmmo > 0 &&
      self.ammo < this.prevCombatAmmo
    ) {
      ammoDroppedThisTick = this.prevCombatAmmo - self.ammo;
    }
    this.prevCombatAmmo = self.ammo;
    this.prevCombatWeapon = self.activeWeapon;

    if (self.activeWeapon === 'awp') {
      if (
        this.prevAwpAmmo > 0 &&
        self.ammo < this.prevAwpAmmo &&
        (this.lastAwpShotTick < 0 || obs.tick - this.lastAwpShotTick > 4)
      ) {
        this.lastAwpShotTick = obs.tick - 1;
      }
      this.prevAwpAmmo = self.ammo;
    } else {
      this.prevAwpAmmo = -1;
    }
    const enemyTeam: Team = self.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = getRoundElapsedSeconds(obs, this.roundStartRemaining);
    const recentFlashPop = this.hasRecentFlashPop(obs, plan);
    const inOwnSpawn =
      (self.team === 'T' && self.zoneId === 'T_SPAWN') ||
      (self.team === 'CT' && self.zoneId === 'CT_SPAWN');
    const eyePos: Vec3 = {
      x: self.pos.x,
      y: self.pos.y + (self.crouched ? 1.15 : 1.62),
      z: self.pos.z,
    };

    const aimSkill = this.profile.individual.aimSkill;
    const navSkill = this.profile.individual.navigationSkill;
    const errorRate = this.profile.individual.decisionErrorRate;

    let targetZone: ZoneId = fallbackZone;
    let targetPos: Vec3 = fallbackPos;

    // Expire own flash pop timer immediately once flash_pop heard or window passed
    if (this.ownFlashPopTick >= 0) {
      const ownFlashPopped = obs.heardSounds.some(
        (s) => s.kind === 'flash_pop' && s.tick >= this.flashThrownAtTick,
      );
      if (ownFlashPopped || obs.tick > this.ownFlashPopTick + OWN_FLASH_TURN_TRAIL_TICKS) {
        this.ownFlashPopTick = -1;
      }
    }

    let hazardFire = this.findHazardFire(obs);
    if (hazardFire !== null) {
      this.evadeFireUntilTick = obs.tick + 28;
      this.evadeFirePos = cloneVec3(hazardFire.pos);
      this.evadeFireRadius = hazardFire.radius;
    } else if (obs.tick < this.evadeFireUntilTick && this.evadeFirePos !== null) {
      // Hysteresis latch: keep sprinting cleanly outside fire.radius + 1.8m while fire remains active!
      const matchingFire = obs.visibleFires.find(
        (f) =>
          Math.abs(self.pos.y - f.pos.y) <= FIRE_EVADE_MAX_Y_DIFF &&
          distanceXZ(f.pos, this.evadeFirePos!) <= f.radius + 1.5,
      );
      if (matchingFire && distanceXZ(self.pos, matchingFire.pos) < matchingFire.radius + 1.8) {
        hazardFire = matchingFire;
      } else {
        this.evadeFireUntilTick = -1;
        this.evadeFirePos = null;
      }
    }

    // Step 2: Autonomous Teammate Flash Callout Reaction (`dodge_backflash` vs `combat_tank_flash_hold`)!
    // NEVER drop an active plant or defuse for a teammate flash (treat as activelyEngaged -> stick & tank!).
    const incomingFlash = this.findIncomingTeamFlash(obs, plan);
    const activePlanting =
      obs.gameMode === 'bomb_defusal' &&
      self.team === 'T' &&
      self.hasBomb &&
      obs.objective.bombStatus === 'carried' &&
      obs.objective.plantProgress > 0 &&
      mapMeta.bombSites.some((site) => isInsideBombSite(self.pos, site));
    const activeDefusing =
      obs.gameMode === 'bomb_defusal' &&
      self.team === 'CT' &&
      obs.objective.bombStatus === 'planted' &&
      obs.objective.knownBombPos !== null &&
      obs.objective.defuseProgress > 0 &&
      distanceXZ(self.pos, obs.objective.knownBombPos) <= 2.05 &&
      Math.abs(self.pos.y - obs.objective.knownBombPos.y) <= 1.5;
    const activelyEngaged =
      obs.visibleEnemies.length > 0 ||
      obs.damageIndicator.active ||
      activePlanting ||
      activeDefusing;
    let tankingFlashThisTick = false;

    if (incomingFlash && hazardFire === null) {
      if (activelyEngaged) {
        // Actively engaged: TANK the flash and keep crosshair locked forward shooting!
        tankingFlashThisTick = true;
      } else {
        // Unengaged: dodge backflash (~125 deg swipe away) and arm immediate pop_flash_reswing!
        const flashYaw = desiredYaw(self.pos, incomingFlash.estimatedPopPos);
        const side = this.combatStrafeDir >= 0 ? 1 : -1;
        const dodgeYaw = wrapAngle(flashYaw + side * FLASH_DODGE_TURN_RAD);
        const turn = this.computeTurnDelta(self.yaw, self.pitch, dodgeYaw, 0, 'swipe');
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        this.reswingAfterFlashPos = cloneVec3(incomingFlash.estimatedPopPos);
        this.reswingAfterFlashUntilTick = incomingFlash.estimatedPopTick + 45;
        this.cancelInfoPeek();
        this.navProgressSamples = [];
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'dodge_backflash',
            resolveZoneAtPos(mapMeta, incomingFlash.estimatedPopPos),
            incomingFlash.estimatedPopPos,
            `Dodging teammate #${incomingFlash.throwerId} pop-flash (${incomingFlash.estimatedPopTick - obs.tick} ticks to pop) before reswing`,
          ),
        };
      }
    }

    // Step 2.5: HIGHEST-PRIORITY `evade_fire` (above bomb, combat, react_damage, utility & holding!)
    // Immediately sprint along clearest localRayDistances direction pointing AWAY from active FireZone!
    if (hazardFire !== null) {
      this.cancelInfoPeek();
      if (this.utilityPhase !== 'idle') {
        this.utilityPhase = 'idle';
        this.utilityIsCounterClear = false;
        this.utilityActiveLineupId = null;
        this.utilityExplicitYaw = null;
        this.utilityExplicitPitch = null;
      }
      if (self.activeSlot >= 4) {
        action.equipSlot = 1;
      }

      const escapeYaw = this.computeFireEscapeYaw(obs, hazardFire);
      const escapeMove = worldDirToLocalMove(
        -Math.sin(escapeYaw),
        -Math.cos(escapeYaw),
        self.yaw,
      );
      action.moveForward = escapeMove.moveForward;
      action.moveRight = escapeMove.moveRight;
      action.walk = false;
      action.crouch = false;
      this.applyAwpScopeDiscipline(obs, action, false);
      this.navProgressSamples = [];

      const threatDuringEvade = this.pickCombatTarget(obs);
      const lookYaw = threatDuringEvade ? desiredYaw(self.pos, threatDuringEvade.pos) : escapeYaw;
      const turn = this.computeTurnDelta(self.yaw, self.pitch, lookYaw, 0, 'combat');
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;

      const distToFire = distanceXZ(self.pos, hazardFire.pos);
      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'evade_fire',
          resolveZoneAtPos(mapMeta, self.pos),
          hazardFire.pos,
          `Evading active fire (${distToFire.toFixed(1)}m from center, r=${hazardFire.radius.toFixed(1)}m) — sprinting along clearest escape ray`,
        ),
      };
    }

    // Step 3: Bomb Objective Priority (Planting / Defusing when at objective).
    if (obs.gameMode === 'bomb_defusal') {
      if (self.team === 'T' && self.hasBomb && obs.objective.bombStatus === 'carried') {
        const preferredSiteId: 'A' | 'B' | null =
          plan?.targetSite ??
          (assignment?.targetZone === 'SITE_A'
            ? 'A'
            : assignment?.targetZone === 'SITE_B'
              ? 'B'
              : null);

        let insideSite: BombSiteDef | undefined;
        for (let i = 0; i < mapMeta.bombSites.length; i++) {
          const site = mapMeta.bombSites[i];
          if (isInsideBombSite(self.pos, site)) {
            const skipForFake =
              plan?.name === 'T_Fake_A_Hit_B' &&
              preferredSiteId !== null &&
              site.id !== preferredSiteId &&
              obs.roundTimeRemaining > 45;
            if (!skipForFake) {
              insideSite = site;
              break;
            }
          }
        }

        if (insideSite) {
          if (obs.objective.plantProgress > 0.01) {
            this.plantZeroProgressTicks = 0;
            this.forcePlantCenterUntilTick = -1;
          }
          const forcingCenterMove =
            obs.objective.plantProgress <= 0.001 && obs.tick < this.forcePlantCenterUntilTick;
          const canPlantNow =
            !forcingCenterMove &&
            (obs.visibleEnemies.length === 0 ||
              obs.objective.plantProgress > 0.35 ||
              obs.roundTimeRemaining < 12.0);

          if (forcingCenterMove) {
            targetZone = insideSite.zoneId;
            targetPos = cloneVec3(insideSite.center);
          } else if (canPlantNow) {
            this.plantZeroProgressTicks++;
            // Self-healing persistent plant watchdog: if >24 ticks (~0.38s) passed with 0% progress (e.g. slope/edge
            // or non-grounded), walk cleanly toward site.center for 24 ticks (~0.38s) before attempting to plant again!
            if (obs.objective.plantProgress <= 0.001 && this.plantZeroProgressTicks > 24) {
              this.plantZeroProgressTicks = 0;
              this.forcePlantCenterUntilTick = obs.tick + 24;
              targetZone = insideSite.zoneId;
              targetPos = cloneVec3(insideSite.center);
            } else {
              action.interact = true;
              action.crouch = true;
              this.cancelInfoPeek();
              this.navProgressSamples = [];
              const watchBelief = this.findStrongestNearbyBelief(obs, 30);
              if (watchBelief) {
                const preAim =
                  obs.visibleEnemies.length === 0
                    ? this.resolveHoldPreAim(
                        obs,
                        mapMeta,
                        watchBelief.pos,
                        desiredYaw(self.pos, watchBelief.pos),
                        aimSkill,
                        'objective',
                      )
                    : { yaw: desiredYaw(self.pos, watchBelief.pos), pitch: 0 };
                const turn = this.computeTurnDelta(
                  self.yaw,
                  self.pitch,
                  preAim.yaw,
                  preAim.pitch,
                  'nav',
                );
                action.turnYaw = turn.turnYaw;
                action.turnPitch = turn.turnPitch;
              } else {
                this.decayAimVelocity();
              }
              const reason = `Carrier inside ${insideSite.zoneId} (${(obs.objective.plantProgress * 100).toFixed(0)}% planted) — holding interact to plant`;
              return {
                action: sanitizeAction(action),
                trace: this.buildTrace(
                  obs,
                  assignment,
                  plan,
                  'planting_bomb',
                  insideSite.zoneId,
                  insideSite.center,
                  reason,
                ),
              };
            }
          }
        } else {
          this.plantZeroProgressTicks = 0;
        }
        if (
          !insideSite &&
          preferredSiteId &&
          plan?.name !== 'T_Default_Control' &&
          plan?.name !== 'T_Execute_Stage' &&
          plan?.name !== 'T_Fake_A_Hit_B'
        ) {
          const site = mapMeta.bombSites.find((s) => s.id === preferredSiteId);
          if (site) {
            targetZone = site.zoneId;
            targetPos = cloneVec3(site.center);
          }
        }
      }

      if (
        self.team === 'T' &&
        obs.objective.bombStatus === 'dropped' &&
        obs.objective.knownBombPos !== null &&
        assignment?.role === 'carrier'
      ) {
        targetPos = cloneVec3(obs.objective.knownBombPos);
        targetZone = resolveZoneAtPos(mapMeta, targetPos);
      }

      if (
        self.team === 'CT' &&
        obs.objective.bombStatus === 'planted' &&
        obs.objective.knownBombPos !== null
      ) {
        const bombPos = obs.objective.knownBombPos;
        const bombZone: ZoneId =
          obs.objective.bombSite === 'A'
            ? 'SITE_A'
            : obs.objective.bombSite === 'B'
              ? 'SITE_B'
              : resolveZoneAtPos(mapMeta, bombPos);

        const distToBomb = distanceXZ(self.pos, bombPos);
        let closerAliveAlly = false;
        for (let i = 0; i < obs.teammates.length; i++) {
          const mate = obs.teammates[i];
          if (mate.alive && distanceXZ(mate.pos, bombPos) + 1.0 < distToBomb) {
            closerAliveAlly = true;
            break;
          }
        }
        const isRetakeStaging = plan?.name === 'CT_Retake_Stage';
        const inDefuseEnvelope =
          distToBomb <= 2.05 && Math.abs(self.pos.y - bombPos.y) <= 1.5;
        const isDefuser =
          assignment?.role === 'defuser' ||
          (!isRetakeStaging && !closerAliveAlly) ||
          inDefuseEnvelope;

        if (isDefuser) {
          if (!isRetakeStaging || inDefuseEnvelope) {
            targetZone = bombZone;
            targetPos = cloneVec3(bombPos);
          }

          if (inDefuseEnvelope) {
            if (obs.objective.defuseProgress > 0.01) {
              this.defuseZeroProgressTicks = 0;
            }
            const aliveTCount = obs.aliveCounts?.T ?? 1;
            const stickThreshold = self.hasDefuseKit ? 7.5 : 12.5;
            const timeCritical =
              obs.objective.fuseRemaining !== null &&
              obs.objective.fuseRemaining <= stickThreshold;
            const safeFakeFuse = self.hasDefuseKit ? 13.5 : 18.5;

            // CT Tap-Defuse Bait (`defuse_fake_bait`):
            // When alive Ts remain, no smoke cover, and fuse has ample margin, tap bomb for 10 ticks (0.16s)
            // to emit `defuse_start`, then release, stand up, and hold the threat seam for 2.35s to kill swinging Ts!
            if (this.fakeDefuseTapTicksLeft > 0) {
              if (obs.visibleEnemies.length > 0 || timeCritical || aliveTCount === 0) {
                this.fakeDefuseTapTicksLeft = 0;
                this.hasFakeDefusedThisRound = true;
              } else {
                this.fakeDefuseTapTicksLeft--;
                if (this.fakeDefuseTapTicksLeft <= 0) {
                  this.hasFakeDefusedThisRound = true;
                  this.fakeDefuseBaitUntilTick = obs.tick + 150; // 2.35s bait hold
                }
                action.interact = true;
                action.crouch = true;
                this.cancelInfoPeek();
                this.navProgressSamples = [];
                const watchBelief = this.findStrongestNearbyBelief(obs, 30);
                const preAim = this.resolveHoldPreAim(
                  obs,
                  mapMeta,
                  watchBelief?.pos ?? null,
                  watchBelief ? desiredYaw(self.pos, watchBelief.pos) : self.yaw,
                  aimSkill,
                  'bait',
                );
                const turn = this.computeTurnDelta(self.yaw, self.pitch, preAim.yaw, preAim.pitch, 'nav');
                action.turnYaw = turn.turnYaw;
                action.turnPitch = turn.turnPitch;
                return {
                  action: sanitizeAction(action),
                  trace: this.buildTrace(
                    obs,
                    assignment,
                    plan,
                    'defuse_fake_bait',
                    bombZone,
                    bombPos,
                    `Tapping bomb on ${bombZone} (fake defuse bait) to draw out swinging Ts`,
                  ),
                };
              }
            }

            if (obs.tick < this.fakeDefuseBaitUntilTick) {
              if (
                obs.visibleEnemies.length > 0 ||
                aliveTCount === 0 ||
                (obs.objective.fuseRemaining ?? 0) < (self.hasDefuseKit ? 9.0 : 14.0)
              ) {
                this.fakeDefuseBaitUntilTick = -1;
              } else {
                // Release interact, stand up, and pre-aim strongest threat seam!
                action.interact = false;
                action.crouch = false;
                this.cancelInfoPeek();
                this.navProgressSamples = [];
                const watchBelief = this.findStrongestNearbyBelief(obs, 32);
                const baitSound = this.findFreshestHostileSound(obs, mapMeta);
                const baitThreat =
                  watchBelief?.pos ??
                  baitSound?.estimatedPos ??
                  this.findRelevantSightline(obs, mapMeta, null)?.lookPoint ??
                  null;
                const baitFallbackYaw = baitThreat ? desiredYaw(self.pos, baitThreat) : self.yaw;
                const preAim = this.resolveHoldPreAim(
                  obs,
                  mapMeta,
                  baitThreat,
                  baitFallbackYaw,
                  aimSkill,
                  'bait',
                );
                const turn = this.computeTurnDelta(self.yaw, self.pitch, preAim.yaw, preAim.pitch, 'combat');
                action.turnYaw = turn.turnYaw;
                action.turnPitch = turn.turnPitch;
                if (self.activeWeapon === 'awp') {
                  this.applyAwpScopeDiscipline(obs, action, true);
                }
                return {
                  action: sanitizeAction(action),
                  trace: this.buildTrace(
                    obs,
                    assignment,
                    plan,
                    'defuse_fake_bait',
                    bombZone,
                    bombPos,
                    `Holding off fake-defuse tap on ${bombZone} — pre-aimed on threat seam to punish T swing`,
                  ),
                };
              }
            }

            const shouldStartFakeDefuse =
              !this.hasFakeDefusedThisRound &&
              obs.objective.defuseProgress <= 0.001 &&
              aliveTCount > 0 &&
              obs.visibleEnemies.length === 0 &&
              !self.inSmoke &&
              (obs.objective.fuseRemaining ?? 0) >= safeFakeFuse;

            if (shouldStartFakeDefuse) {
              this.fakeDefuseTapTicksLeft = 9; // tick 1 of 10 (0.16s tap -> emits defuse_start)
              action.interact = true;
              action.crouch = true;
              this.cancelInfoPeek();
              this.navProgressSamples = [];
              const watchBelief = this.findStrongestNearbyBelief(obs, 30);
              const preAim = this.resolveHoldPreAim(
                obs,
                mapMeta,
                watchBelief?.pos ?? null,
                watchBelief ? desiredYaw(self.pos, watchBelief.pos) : self.yaw,
                aimSkill,
                'bait',
              );
              const turn = this.computeTurnDelta(self.yaw, self.pitch, preAim.yaw, preAim.pitch, 'nav');
              action.turnYaw = turn.turnYaw;
              action.turnPitch = turn.turnPitch;
              return {
                action: sanitizeAction(action),
                trace: this.buildTrace(
                  obs,
                  assignment,
                  plan,
                  'defuse_fake_bait',
                  bombZone,
                  bombPos,
                  `Starting 0.16s fake-defuse tap on ${bombZone} (fuse ${obs.objective.fuseRemaining?.toFixed(1)}s) to bait Ts`,
                ),
              };
            }

            const shouldDefuse =
              obs.visibleEnemies.length === 0 ||
              timeCritical ||
              obs.objective.defuseProgress > 0.55;

            if (shouldDefuse) {
              this.defuseZeroProgressTicks++;
              if (obs.objective.defuseProgress <= 0.001 && this.defuseZeroProgressTicks > 24) {
                this.defuseZeroProgressTicks = 0;
                targetZone = bombZone;
                targetPos = cloneVec3(bombPos);
              } else {
                action.interact = true;
                action.crouch = true;
                this.cancelInfoPeek();
                this.navProgressSamples = [];
                const watchBelief = this.findStrongestNearbyBelief(obs, 30);
                if (watchBelief) {
                  const preAim =
                    obs.visibleEnemies.length === 0
                      ? this.resolveHoldPreAim(
                          obs,
                          mapMeta,
                          watchBelief.pos,
                          desiredYaw(self.pos, watchBelief.pos),
                          aimSkill,
                          'objective',
                        )
                      : { yaw: desiredYaw(self.pos, watchBelief.pos), pitch: 0 };
                  const turn = this.computeTurnDelta(
                    self.yaw,
                    self.pitch,
                    preAim.yaw,
                    preAim.pitch,
                    'nav',
                  );
                  action.turnYaw = turn.turnYaw;
                  action.turnPitch = turn.turnPitch;
                } else {
                  this.decayAimVelocity();
                }
                const reason = timeCritical
                  ? `Critical fuse (${obs.objective.fuseRemaining?.toFixed(1)}s) — sticking defuse on ${bombZone}`
                  : `Site clear at ${bombZone} (${(obs.objective.defuseProgress * 100).toFixed(0)}% defused) — holding interact to defuse`;
                return {
                  action: sanitizeAction(action),
                  trace: this.buildTrace(
                    obs,
                    assignment,
                    plan,
                    'defusing_bomb',
                    bombZone,
                    bombPos,
                    reason,
                  ),
                };
              }
            }
          } else {
            this.defuseZeroProgressTicks = 0;
          }
        }
      }
    }

    // Step 4: Flash blindness defensive fallback (unless actively tanking/close duel).
    const combatTarget = this.pickCombatTarget(obs);
    if (self.flashBlindness > 0.55 && (!combatTarget || combatTarget.distance > 4.5)) {
      this.cancelInfoPeek();
      this.applyAwpScopeDiscipline(obs, action, false);
      action.moveForward = -0.85;
      action.moveRight = this.combatStrafeDir * 0.5;
      this.navProgressSamples = [];
      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'flashed_retreat',
          targetZone,
          targetPos,
          `Flash blinded (${(self.flashBlindness * 100).toFixed(0)}%) — retreating toward cover`,
        ),
      };
    }

    // Step 4.5: `step_out_of_smoke` Escape for Holding / Engulfed Bots (`self.inSmoke === true`)!
    // Never sit blind inside a smoke cloud for 8-17s getting farmed via Smoke-Exit Vision Asymmetry.
    // Exits away from smoke center biased toward own spawn side (`CT -> -Z`, `T -> +Z`) along the clearest
    // +/-75 deg ray until `!self.inSmoke` + 1.2m clearance (unless sticking plant/defuse or <4m close duel).
    const stickingPlantOrDefuse =
      obs.objective.plantProgress > 0.001 || obs.objective.defuseProgress > 0.001;
    const inCloseEmergencyFight = combatTarget !== null && combatTarget.distance < 4.0;
    const smokeUrgentObjCrunch =
      obs.gameMode === 'bomb_defusal' &&
      ((self.team === 'CT' &&
        obs.objective.bombStatus === 'planted' &&
        assignment?.role === 'defuser' &&
        (obs.objective.fuseRemaining ?? 40) <= (self.hasDefuseKit ? 9.5 : 14.5)) ||
        (self.team === 'T' &&
          self.hasBomb &&
          obs.objective.bombStatus === 'carried' &&
          obs.roundTimeRemaining < 18.0));

    let activeSmokeEscape: TeamStructuredObservation['visibleSmokes'][number] | null = null;
    if (self.inSmoke) {
      activeSmokeEscape = this.findContainingSmoke(obs);
      this.smokeEscapeUntilTick = obs.tick + 40;
      if (activeSmokeEscape) {
        this.smokeEscapePos = cloneVec3(activeSmokeEscape.pos);
        this.smokeEscapeRadius = activeSmokeEscape.radius;
      }
    } else if (obs.tick < this.smokeEscapeUntilTick && this.smokeEscapePos !== null) {
      const matchingSmoke = obs.visibleSmokes.find(
        (sm) => distanceXZ(sm.pos, this.smokeEscapePos!) <= sm.radius + 1.5,
      );
      if (matchingSmoke && distanceXZ(self.pos, matchingSmoke.pos) < matchingSmoke.radius + 1.2) {
        activeSmokeEscape = matchingSmoke;
      } else {
        this.smokeEscapeUntilTick = -1;
        this.smokeEscapePos = null;
      }
    }

    const shouldStepOutOfSmoke =
      (self.inSmoke || activeSmokeEscape !== null) &&
      !stickingPlantOrDefuse &&
      !inCloseEmergencyFight &&
      !smokeUrgentObjCrunch;

    if (!shouldStepOutOfSmoke) {
      this.smokeEscapeAnchorPos = null;
      this.smokeEscapeAnchorTick = -1;
      this.smokeEscapeFallbackNode = null;
      this.smokeEscapeSidestepUntilTick = -1;
      this.smokeEscapeRetryCount = 0;
    } else {
      this.cancelInfoPeek();
      this.coverHugActive = false;
      this.applyAwpScopeDiscipline(obs, action, false);
      if (this.utilityPhase !== 'idle' && this.utilityPhase !== 'returning') {
        this.utilityPhase = 'idle';
        this.utilityIsCounterClear = false;
        this.utilityIsDefuseDenial = false;
        this.utilityIsPickupDenial = false;
        this.utilityActiveLineupId = null;
        this.utilityExplicitYaw = null;
        this.utilityExplicitPitch = null;
      }
      if (self.activeSlot >= 4) {
        action.equipSlot = 1;
      }

      const smokeRefCenter = activeSmokeEscape?.pos ?? this.smokeEscapePos;
      const smokeRefRadius = activeSmokeEscape?.radius ?? this.smokeEscapeRadius;
      const baseEscapeYaw = this.computeSmokeEscapeYaw(obs, activeSmokeEscape);

      // Waist-high cover / corner snag detector (`0.375s` / 24-tick progress watchdog):
      // Eye-height localRayDistances (y=1.55m) shoot over waist-high boxes (h=1.40m). If displacement < 0.35m
      // over 24 ticks, peel off at alternating +/-105 deg and route via A* to the nearest walkable navNode outside smoke!
      if (this.smokeEscapeAnchorPos === null || this.smokeEscapeAnchorTick < 0) {
        this.smokeEscapeAnchorPos = cloneVec3(self.pos);
        this.smokeEscapeAnchorTick = obs.tick;
      } else {
        const disp = distanceXZ(self.pos, this.smokeEscapeAnchorPos);
        if (disp >= 0.45) {
          this.smokeEscapeAnchorPos = cloneVec3(self.pos);
          this.smokeEscapeAnchorTick = obs.tick;
        } else if (obs.tick - this.smokeEscapeAnchorTick >= 24 && disp < 0.35) {
          this.smokeEscapeRetryCount++;
          this.smokeEscapeAnchorPos = cloneVec3(self.pos);
          this.smokeEscapeAnchorTick = obs.tick;
          this.cachedPath = [];
          this.cachedPathNodeIds = [];
          const sideSign = this.smokeEscapeRetryCount % 2 === 1 ? 1 : -1;
          this.smokeEscapeSidestepYaw = wrapAngle(baseEscapeYaw + sideSign * ((105 * Math.PI) / 180));
          this.smokeEscapeSidestepUntilTick = obs.tick + 18;
          this.smokeEscapeFallbackNode = this.findNearestSmokeExitNavNode(
            obs,
            mapMeta,
            smokeRefCenter,
            smokeRefRadius,
            baseEscapeYaw,
          );
        }
      }

      let activeEscapeYaw = baseEscapeYaw;
      if (obs.tick < this.smokeEscapeSidestepUntilTick) {
        activeEscapeYaw = this.smokeEscapeSidestepYaw;
        const peelMove = worldDirToLocalMove(
          -Math.sin(activeEscapeYaw),
          -Math.cos(activeEscapeYaw),
          self.yaw,
        );
        action.moveForward = peelMove.moveForward;
        action.moveRight = peelMove.moveRight;
        action.walk = false;
      } else if (this.smokeEscapeFallbackNode !== null) {
        const { waypoint, nodeId } = this.getNavigationWaypoint(
          obs,
          mapMeta,
          this.smokeEscapeFallbackNode,
          obs.visibleFires.length > 0 ? { fires: obs.visibleFires } : undefined,
        );
        activeEscapeYaw = desiredYaw(self.pos, waypoint);
        const steered = this.computeSteeredMove(obs, waypoint, true);
        action.moveForward = steered.moveForward;
        action.moveRight = steered.moveRight;
        action.walk = false;
        this.updateZeroStuckRecovery(obs, mapMeta, this.smokeEscapeFallbackNode, nodeId, true, action);
      } else {
        const escapeMove = worldDirToLocalMove(
          -Math.sin(baseEscapeYaw),
          -Math.cos(baseEscapeYaw),
          self.yaw,
        );
        action.moveForward = escapeMove.moveForward;
        action.moveRight = escapeMove.moveRight;
        action.walk = false;
        this.navProgressSamples = [];
      }

      const smokeAimTarget =
        combatTarget?.pos ??
        activeSmokeEscape?.pos ??
        this.smokeEscapePos ??
        assignment?.watchPos ??
        null;
      const smokeAimFallback = smokeAimTarget
        ? desiredYaw(self.pos, smokeAimTarget)
        : wrapAngle(activeEscapeYaw + Math.PI);
      const preAim = computeCornerSeamPreAim(
        obs,
        mapMeta,
        smokeAimTarget,
        smokeAimFallback,
        aimSkill,
      );
      const turn = this.computeTurnDelta(
        self.yaw,
        self.pitch,
        preAim.yaw,
        preAim.pitch,
        combatTarget ? 'combat' : 'nav',
      );
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;

      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'step_out_of_smoke',
          targetZone,
          this.smokeEscapeFallbackNode ?? activeSmokeEscape?.pos ?? this.smokeEscapePos ?? targetPos,
          this.smokeEscapeFallbackNode !== null
            ? 'Blocked inside smoke by low cover — routing via A* / sidestep around obstacle to exit smoke'
            : self.inSmoke
              ? 'Engulfed in smoke — stepping cleanly out toward safe spawn/cover side (+1.2m clearance)'
              : 'Clearing smoke edge (+1.2m hysteresis) to avoid Smoke-Exit Vision Asymmetry',
        ),
      };
    }

    // Step 5: Combat Engagement + Non-Suicidal Utility Selector when an enemy is visible!
    // Allow an in-progress dropped-bomb denial throw (Molotov/HE) to finish cleanly if enemy is >= 8.5m away.
    const finishingPickupDenial =
      this.utilityIsPickupDenial &&
      this.utilityPhase !== 'idle' &&
      combatTarget !== null &&
      combatTarget.distance >= 8.5;
    if (combatTarget && !finishingPickupDenial) {
      this.navProgressSamples = [];
      this.coverHugActive = false;
      this.clearHoldAimLock();
      this.backstabSnapUntilTick = -1;
      this.backstabSnapPos = null;

      // Dropped-Bomb Pickup Denial Utility (visible enemy <= 6m of dropped C4, safe distance >= 9m)
      const visibleBombDenial = this.tryStartDroppedBombDenialUtility(
        obs,
        mapMeta,
        eyePos,
        assignment,
        plan,
        action,
      );
      if (visibleBombDenial) {
        return visibleBombDenial;
      }

      // Cover jiggle-peek CRITICAL SURVIVAL ABORT:
      // If info-peeking spots >=2 enemies, a long-range AWP (>=16m), or isolated preserve_life contact,
      // IMMEDIATELY snap back behind cover & alert the IGL instead of stopping to dry-duel to death!
      if (this.infoPeekPhase !== 'idle') {
        const peekHardCrunch =
          (obs.gameMode === 'bomb_defusal' &&
            obs.objective.bombStatus === 'planted' &&
            obs.objective.fuseRemaining !== null &&
            obs.objective.fuseRemaining < 15.0) ||
          obs.roundTimeRemaining < 20.0;
        const spottedMulti = obs.visibleEnemies.length >= 2;
        const spottedLongAwp =
          self.activeWeapon !== 'awp' &&
          obs.visibleEnemies.some((e) => e.weapon === 'awp' && e.distance >= 16.0);
        const nearestAlly = this.nearestAliveTeammate(obs);
        const isolatedPreserve =
          (nearestAlly ? nearestAlly.dist : 99) > 11.0 &&
          assignment?.engagementPosture === 'preserve_life';

        if (
          !peekHardCrunch &&
          (spottedMulti ||
            spottedLongAwp ||
            isolatedPreserve ||
            (this.infoPeekPhase === 'snap_back' && this.infoPeekSpottedCount >= 2))
        ) {
          this.infoPeekSpottedCount = Math.max(this.infoPeekSpottedCount, obs.visibleEnemies.length);
          if (this.infoPeekPhase === 'peek_out') {
            this.infoPeekPhase = 'snap_back';
            this.infoPeekTicksLeft = 18;
          } else {
            this.infoPeekTicksLeft--;
            if (this.infoPeekTicksLeft <= 0) {
              this.cancelInfoPeek();
              this.scheduleNextInfoPeek(obs.tick);
            }
          }

          if (obs.tick - this.lastBackupEmitTick >= 224) {
            this.lastBackupEmitTick = obs.tick;
            this.emitTeamEvent({
              tick: obs.tick,
              simTime: obs.simTime,
              agentId: this.agentId,
              kind: 'backup_requested',
              pos: cloneVec3(self.pos),
              zoneId: self.zoneId,
              reason: `Info-peek spotted ${this.infoPeekSpottedCount} enemies — snapping back behind cover & alerting IGL`,
              confidence: 0.95,
            });
          }

          action.moveForward = 0;
          action.moveRight = -this.infoPeekDir * 0.95;
          action.walk = false;
          this.applyAwpScopeDiscipline(obs, action, false);
          const headTarget: Vec3 = {
            x: combatTarget.pos.x,
            y: combatTarget.pos.y + (combatTarget.crouched ? 1.15 : 1.56),
            z: combatTarget.pos.z,
          };
          const turn = this.computeTurnDelta(
            self.yaw,
            self.pitch,
            desiredYaw(self.pos, combatTarget.pos),
            clamp(desiredPitch(eyePos, headTarget), -0.35, 0.35),
            'combat',
          );
          action.turnYaw = turn.turnYaw;
          action.turnPitch = turn.turnPitch;

          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              'info_jiggle_peek',
              combatTarget.zoneId,
              combatTarget.pos,
              `Info-peek spotted ${this.infoPeekSpottedCount} enemies — snapping back behind cover & alerting IGL`,
            ),
          };
        }

        // Single non-AWP enemy when buddy nearby or aggressive/crunch -> cancel peek and engage/trade normally!
        this.cancelInfoPeek();
        this.scheduleNextInfoPeek(obs.tick);
      }

      if (this.utilityPhase !== 'idle' && combatTarget.distance < 16) {
        this.utilityPhase = 'idle';
        this.utilityIsCounterClear = false;
        this.utilityIsDefuseDenial = false;
        this.utilityIsPickupDenial = false;
        this.utilityActiveLineupId = null;
        this.utilityCooldownUntilTick = obs.tick + 128;
      }
      if (
        combatTarget.distance < 7.5 &&
        this.ownFlashPopTick >= 0 &&
        obs.tick >= this.ownFlashPopTick - OWN_FLASH_TURN_LEAD_TICKS
      ) {
        this.ownFlashPopTick = -1;
      }

      if (combatTarget.id !== this.activeTargetId) {
        this.activeTargetId = combatTarget.id;
        const yawToNew = desiredYaw(self.pos, combatTarget.pos);
        const angleToNew = Math.abs(wrapAngle(yawToNew - self.yaw));
        if (!this.enemyAcquireAngleOffset.has(combatTarget.id)) {
          this.enemyAcquireAngleOffset.set(combatTarget.id, angleToNew);
        }
      }

      const firstSeen = this.enemyFirstSeenTick.get(combatTarget.id) ?? obs.tick;
      const reactionTicks = this.computeOffAngleReactionTicks(obs, combatTarget);
      const elapsedTicks = obs.tick - firstSeen;

      if (obs.tick >= this.nextAimJitterTick || this.lastCombatTargetId !== combatTarget.id) {
        const baseJitter = (1 - aimSkill) * 0.085 + errorRate * 0.045 + self.flashBlindness * 0.14;
        this.aimJitterYaw = clamp(this.rng.gaussian(0, baseJitter), -0.22, 0.22);
        this.aimJitterPitch = clamp(this.rng.gaussian(0, baseJitter * 0.55), -0.12, 0.12);
        this.nextAimJitterTick = obs.tick + this.rng.int(6, 12);
        if (this.lastCombatTargetId !== combatTarget.id) {
          this.burstTickCounter = 0;
          this.lastCombatTargetId = combatTarget.id;
        }
      }

      // Track per-target unrewarded combat pressure for `combat_reposition_angle` (resets on target change or >12t gap)
      if (combatTarget.id !== this.combatPressureTargetId) {
        this.combatPressureTargetId = combatTarget.id;
        this.combatTargetFirstShotTick = -1;
        this.combatTargetShotsFired = 0;
        this.combatPressureOriginPos = cloneVec3(self.pos);
        this.repositionAngleUntilTick = -1;
      }
      this.combatPressureLastSeenTick = obs.tick;
      if (this.combatPressureOriginPos && distanceXZ(self.pos, this.combatPressureOriginPos) > 2.2) {
        this.combatPressureOriginPos = cloneVec3(self.pos);
      }
      if (ammoDroppedThisTick > 0) {
        this.combatTargetShotsFired += ammoDroppedThisTick;
        if (this.combatTargetFirstShotTick < 0) {
          this.combatTargetFirstShotTick = obs.tick - 1;
        }
      }

      const leadSec = aimSkill * 0.035;
      const enemyBearing = desiredYaw(self.pos, combatTarget.pos);

      // Flexible, Unobstructed Combat Aiming (`visibleAimPoint` + `exposedRegion` + non-locked human drift):
      // 1. Exposed Arm / Limb (`exposedRegion === 'limb'`): aim directly at unobstructed `visibleAimPoint`
      //    (real arm hitbox) instead of thick solid wall masonry (falling back to lidar open-side bias if absent).
      // 2. Head-Glitch (`headVisible && !bodyVisible` or `exposedRegion === 'head'`): aim cleanly at `visibleAimPoint` (head).
      // 3. Chest / Full Visible: NEVER hard-lock rigidly to dead-center torso; rifles/pistols smoothly strive between
      //    upper-chest (~1.26m) & head (~1.56m) scaled by aimSkill + recoil + subtle +/-0.06m human drift,
      //    while AWP strives cleanly for center/upper chest without robotic pixel-lock!
      const isLimbOnly =
        combatTarget.exposedRegion === 'limb' ||
        (!combatTarget.headVisible && combatTarget.bodyVisible);
      const isHeadGlitch =
        combatTarget.exposedRegion === 'head' ||
        (combatTarget.headVisible && !combatTarget.bodyVisible);

      let aimPoint: Vec3;
      if (combatTarget.exposedRegion === 'limb' && combatTarget.visibleAimPoint) {
        aimPoint = {
          x: combatTarget.visibleAimPoint.x + combatTarget.vel.x * leadSec,
          y: combatTarget.visibleAimPoint.y,
          z: combatTarget.visibleAimPoint.z + combatTarget.vel.z * leadSec,
        };
      } else if (isHeadGlitch && combatTarget.visibleAimPoint) {
        aimPoint = {
          x: combatTarget.visibleAimPoint.x + combatTarget.vel.x * leadSec,
          y: combatTarget.visibleAimPoint.y,
          z: combatTarget.visibleAimPoint.z + combatTarget.vel.z * leadSec,
        };
      } else if (isLimbOnly) {
        // Fallback when `visibleAimPoint` is not supplied: probe left (+22.5 deg) vs right (-22.5 deg) rays
        // and shift 0.22m laterally toward the open corner edge where the enemy's arm/shoulder pokes out!
        let edgeBiasX = 0;
        let edgeBiasZ = 0;
        if (obs.localRayDistances && obs.localRayDistances.length >= 16) {
          const rays = obs.localRayDistances;
          const n = rays.length;
          const enemyIdx = rayIdxForBearing(enemyBearing, self.yaw, n);
          const leftRayDist = rays[(enemyIdx + 1) % n] ?? 0;
          const rightRayDist = rays[(enemyIdx + n - 1) % n] ?? 0;
          if (Math.abs(leftRayDist - rightRayDist) >= 1.2) {
            const openSide = leftRayDist > rightRayDist ? -1 : 1; // -1 = left, +1 = right
            edgeBiasX = openSide * Math.cos(enemyBearing) * 0.22;
            edgeBiasZ = openSide * -Math.sin(enemyBearing) * 0.22;
          }
        }
        aimPoint = {
          x: combatTarget.pos.x + combatTarget.vel.x * leadSec + edgeBiasX,
          y: combatTarget.pos.y + (combatTarget.crouched ? 0.85 : 1.18),
          z: combatTarget.pos.z + combatTarget.vel.z * leadSec + edgeBiasZ,
        };
      } else {
        // Full / chest visible: flexible non-locked tracking with subtle deterministic human sway (+/-0.06m)
        const driftPhase = obs.tick * 0.09 + this.agentId * 1.73 + combatTarget.id * 0.91;
        const lateralDrift = Math.sin(driftPhase) * (0.045 + (1 - aimSkill) * 0.025);
        const vertDrift = Math.cos(driftPhase * 0.77) * (0.04 + (1 - aimSkill) * 0.025);
        const driftX = Math.cos(enemyBearing) * lateralDrift;
        const driftZ = -Math.sin(enemyBearing) * lateralDrift;

        let targetHeight: number;
        if (self.activeWeapon === 'awp') {
          // AWP strives smoothly for center/upper chest when chest is visible (1-shot kill reliability)
          targetHeight = (combatTarget.crouched ? 0.9 : 1.24) + vertDrift * 0.7;
        } else {
          // Rifles & USP strive naturally between upper-chest (~1.26m) & head (~1.56m) by skill + recoil pull-down
          const headBias = combatTarget.headVisible
            ? clamp((aimSkill - 0.35) / 0.55 - self.spreadCurrent * 4.5, 0, 1)
            : 0;
          targetHeight = combatTarget.crouched
            ? 0.88 + headBias * 0.27 + vertDrift * 0.7
            : 1.26 + headBias * 0.3 + vertDrift;
        }

        const baseAnchor = combatTarget.visibleAimPoint ?? combatTarget.pos;
        aimPoint = {
          x: baseAnchor.x + combatTarget.vel.x * leadSec + driftX,
          y: combatTarget.pos.y + targetHeight,
          z: baseAnchor.z + combatTarget.vel.z * leadSec + driftZ,
        };
      }

      const targetYaw = desiredYaw(self.pos, aimPoint) + this.aimJitterYaw;
      const targetPitch = desiredPitch(eyePos, aimPoint) + this.aimJitterPitch;

      // Reaction delay phase
      if (elapsedTicks < reactionTicks) {
        if (elapsedTicks >= Math.floor(reactionTicks * 0.65)) {
          const turn = this.computeTurnDelta(self.yaw, self.pitch, targetYaw, targetPitch, 'nav');
          action.turnYaw = turn.turnYaw;
          action.turnPitch = turn.turnPitch;
          if (self.activeWeapon === 'awp' && combatTarget.distance >= 7.5) {
            this.applyAwpScopeDiscipline(obs, action, true);
          }
        } else {
          this.decayAimVelocity();
        }
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            tankingFlashThisTick ? 'combat_tank_flash_hold' : 'combat_reacting',
            combatTarget.zoneId,
            combatTarget.pos,
            `Spotted enemy #${combatTarget.id} at ${combatTarget.distance.toFixed(1)}m — reacting (${elapsedTicks}/${reactionTicks} ticks)`,
          ),
        };
      }

      // Ensure firearm equipped
      if (self.activeSlot >= 3) {
        action.equipSlot = 1;
        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          targetYaw,
          targetPitch,
          'combat',
          combatTarget.id,
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_equip_primary',
            combatTarget.zoneId,
            combatTarget.pos,
            `Enemy #${combatTarget.id} visible while holding slot ${self.activeSlot} — switching to primary`,
          ),
        };
      }

      // AWP close-range pistol swap
      if (
        self.activeWeapon === 'awp' &&
        self.activeSlot === 1 &&
        combatTarget.distance < AWP_CLOSE_RANGE_METERS
      ) {
        action.equipSlot = 2;
        this.switchedFromAwp = true;
        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          targetYaw,
          targetPitch,
          'combat',
          combatTarget.id,
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        action.moveRight = this.combatStrafeDir * 0.7;
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_awp_switch_pistol',
            combatTarget.zoneId,
            combatTarget.pos,
            `Enemy #${combatTarget.id} inside ${AWP_CLOSE_RANGE_METERS}m while holding AWP — switching to pistol (slot 2)`,
          ),
        };
      }

      // High-priority `combat_reload_cover`: if caught reloading in enemy LOS, immediately sprint behind nearest cover!
      if (self.reloading) {
        this.combatCrouchStartTick = -1;
        this.combatCrouchUntilTick = -1;
        this.applyAwpScopeDiscipline(obs, action, false);
        const tuckMove = this.computeSafeTuckCoverMove(obs);
        action.moveForward = tuckMove.moveForward;
        action.moveRight = tuckMove.moveRight;
        action.walk = false;
        const turn = this.computeTurnDelta(self.yaw, self.pitch, targetYaw, targetPitch, 'combat', combatTarget.id);
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_reload_cover',
            combatTarget.zoneId,
            combatTarget.pos,
            `Caught reloading in LOS of enemy #${combatTarget.id} — sprinting behind cover`,
          ),
        };
      }

      // Empty magazine in combat: swap to USP-S immediately at <15m / caught in open / injured / 0 reserve;
      // otherwise tuck behind cover FIRST before pressing reload (zero open-LOS reload deaths!).
      if (self.ammo <= 0) {
        const threatYawForEmpty = desiredYaw(self.pos, combatTarget.pos);
        const canTuckCover = this.canSafelyDisengage(obs, threatYawForEmpty);
        const swapToPistol =
          self.activeSlot === 1 &&
          (self.reserve <= 0 || !canTuckCover || combatTarget.distance < 15.0 || self.hp < 55);

        if (swapToPistol) {
          action.equipSlot = 2;
          const turn = this.computeTurnDelta(self.yaw, self.pitch, targetYaw, targetPitch, 'combat', combatTarget.id);
          action.turnYaw = turn.turnYaw;
          action.turnPitch = turn.turnPitch;
          action.moveRight = this.combatStrafeDir * 0.7;
          action.walk = false;
          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              'combat_switch_pistol',
              combatTarget.zoneId,
              combatTarget.pos,
              `Primary empty vs enemy #${combatTarget.id} (${combatTarget.distance.toFixed(1)}m) — switching to pistol`,
            ),
          };
        }

        if (canTuckCover && self.reserve > 0) {
          this.combatCrouchStartTick = -1;
          this.combatCrouchUntilTick = -1;
          this.applyAwpScopeDiscipline(obs, action, false);
          const tuckMove = this.computeSafeTuckCoverMove(obs);
          action.moveForward = tuckMove.moveForward;
          action.moveRight = tuckMove.moveRight;
          action.walk = false;
          this.tuckWaitUntilTick = obs.tick + 115;
          this.tuckLastThreatPos = cloneVec3(combatTarget.pos);
          const turn = this.computeTurnDelta(self.yaw, self.pitch, targetYaw, targetPitch, 'combat', combatTarget.id);
          action.turnYaw = turn.turnYaw;
          action.turnPitch = turn.turnPitch;
          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              'combat_tuck_cover',
              combatTarget.zoneId,
              combatTarget.pos,
              `Empty magazine at ${combatTarget.distance.toFixed(1)}m — tucking behind cover before reloading`,
            ),
          };
        }

        const turn = this.computeTurnDelta(self.yaw, self.pitch, targetYaw, targetPitch, 'nav');
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        action.moveForward = -0.6;
        action.moveRight = this.combatStrafeDir * 0.75;
        if (self.reserve > 0) {
          action.reload = true;
          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              'combat_reload',
              combatTarget.zoneId,
              combatTarget.pos,
              `Out of ammo against enemy #${combatTarget.id} — reloading while evading`,
            ),
          };
        }
      }

      const turn = this.computeTurnDelta(
        self.yaw,
        self.pitch,
        targetYaw,
        targetPitch,
        'combat',
        combatTarget.id,
      );
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;

      // Anti-Turret Obstructed-Shot Reposition (`combat_reposition_angle`):
      // Never sit frozen scoping/firing into a blocking wall corner when shooting an edge-exposed arm/shoulder
      // or stalled duel without killing the enemy! Unscope AWP, sidestep to clear the obstruction (or retreat to cover
      // if low-HP / outnumbered / vs long AWP), keep crosshair glued on target, and stop early if head clears after >=16t.
      if (
        obs.tick < this.repositionAngleUntilTick &&
        combatTarget.headVisible &&
        obs.tick - this.repositionAngleStartTick >= 16
      ) {
        this.repositionAngleUntilTick = -1;
      }

      if (
        obs.tick >= this.repositionAngleUntilTick &&
        obs.tick >= this.repositionAngleCooldownUntilTick &&
        !stickingPlantOrDefuse &&
        combatTarget.distance >= 4.0
      ) {
        const isAwp = self.activeWeapon === 'awp';
        const isPartialEdgePeek =
          combatTarget.exposedRegion === 'limb' ||
          (!combatTarget.headVisible && combatTarget.bodyVisible);
        const shootingTicks =
          this.combatTargetFirstShotTick >= 0 ? obs.tick - this.combatTargetFirstShotTick : 0;
        const nearSameSpot =
          !this.combatPressureOriginPos ||
          distanceXZ(self.pos, this.combatPressureOriginPos) <= 2.2;

        const partialEdgeStalled = isPartialEdgePeek
          ? isAwp
            ? this.combatTargetShotsFired >= 1
            : this.combatTargetShotsFired >= 5 ||
              (this.combatTargetShotsFired >= 2 && shootingTicks >= 42)
          : false;
        const turretDuelStalled = isAwp
          ? this.combatTargetShotsFired >= 2 && self.speed2D < 1.2
          : (this.combatTargetShotsFired >= 10 ||
              (this.combatTargetShotsFired >= 6 && shootingTicks >= 70)) &&
            nearSameSpot;

        if (partialEdgeStalled || turretDuelStalled) {
          const picked = this.chooseRepositionAngleDir(obs, combatTarget);
          const dur = this.rng.int(26, 38);
          this.repositionAngleSide = picked.side;
          this.repositionAngleForwardBias = picked.forwardBias;
          this.repositionAngleMode = picked.mode;
          this.repositionAngleStartTick = obs.tick;
          this.repositionAngleUntilTick = obs.tick + dur;
          this.repositionAngleCooldownUntilTick = this.repositionAngleUntilTick + 70;
          this.combatTargetShotsFired = 0;
          this.combatTargetFirstShotTick = -1;
          this.combatPressureOriginPos = cloneVec3(self.pos);
        }
      }

      if (obs.tick < this.repositionAngleUntilTick) {
        this.combatCrouchStartTick = -1;
        this.combatCrouchUntilTick = -1;
        action.crouch = false;
        action.fire = false;
        action.walk = false;
        this.applyAwpScopeDiscipline(obs, action, false);

        const perpX = this.repositionAngleSide * Math.cos(enemyBearing);
        const perpZ = this.repositionAngleSide * -Math.sin(enemyBearing);
        const fwdX = -Math.sin(enemyBearing);
        const fwdZ = -Math.cos(enemyBearing);
        const moveWorldX = perpX * 0.92 + fwdX * this.repositionAngleForwardBias;
        const moveWorldZ = perpZ * 0.92 + fwdZ * this.repositionAngleForwardBias;
        const localMove = worldDirToLocalMove(moveWorldX, moveWorldZ, self.yaw);
        action.moveForward = localMove.moveForward;
        action.moveRight = localMove.moveRight;

        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_reposition_angle',
            combatTarget.zoneId,
            combatTarget.pos,
            this.repositionAngleMode === 'retreat_cover'
              ? `Obstructed/stalled duel vs enemy #${combatTarget.id} — unscoping & repositioning toward cover`
              : `Obstructed/stalled duel vs enemy #${combatTarget.id} — sidestepping ${this.repositionAngleSide > 0 ? 'right' : 'left'} to clear angle`,
          ),
        };
      }

      // AWP Shoot-and-Bolt-Reposition (`awp_bolt_reposition`):
      // During the ~1.35s (86-tick) bolt-action recovery window at >= 11m, unscope & duck behind cover
      // instead of standing frozen in the open while cycling the bolt!
      const awpInBoltRecovery =
        self.activeWeapon === 'awp' &&
        this.lastAwpShotTick >= 0 &&
        obs.tick - this.lastAwpShotTick > 0 &&
        obs.tick - this.lastAwpShotTick <= 86;
      if (
        awpInBoltRecovery &&
        combatTarget.distance >= 11.0 &&
        this.canSafelyDisengage(obs, desiredYaw(self.pos, combatTarget.pos))
      ) {
        this.combatCrouchStartTick = -1;
        this.combatCrouchUntilTick = -1;
        this.applyAwpScopeDiscipline(obs, action, false);
        const rays = obs.localRayDistances;
        const leftWall = rays && rays.length >= 16 ? Math.min(rays[3], rays[4]) : 5;
        const rightWall = rays && rays.length >= 16 ? Math.min(rays[12], rays[13]) : 5;
        const coverSide = leftWall <= rightWall ? -1 : 1;
        action.moveForward = -0.75;
        action.moveRight = coverSide * 0.85;
        action.walk = false;
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'awp_bolt_reposition',
            combatTarget.zoneId,
            combatTarget.pos,
            `Cycling AWP bolt (${obs.tick - this.lastAwpShotTick}/86 ticks) — unscoping & repositioning to cover`,
          ),
        };
      }

      // Fluid 4-way engagement selector (`engage` / `push_catch` / `tuck_cover` / `fall_back_regroup`)
      const engageChoice = this.chooseEngagementDecision(obs, combatTarget, assignment);
      if (engageChoice === 'fall_back_regroup') {
        this.combatCrouchStartTick = -1;
        this.combatCrouchUntilTick = -1;
        this.applyAwpScopeDiscipline(obs, action, false);
        const nearestAlly = this.nearestAliveTeammate(obs);
        const retreatDest = nearestAlly
          ? nearestAlly.pos
          : findZoneCenter(mapMeta, self.team === 'CT' ? 'CT_SPAWN' : 'T_SPAWN');
        const { waypoint } = this.getNavigationWaypoint(obs, mapMeta, retreatDest);
        const steered = this.computeSteeredMove(obs, waypoint, true);
        action.moveForward = steered.moveForward;
        action.moveRight = steered.moveRight;
        this.fallBackUntilTick = obs.tick + 120;
        if (obs.tick - this.lastBackupEmitTick >= 224) {
          this.lastBackupEmitTick = obs.tick;
          this.emitTeamEvent({
            tick: obs.tick,
            simTime: obs.simTime,
            agentId: this.agentId,
            kind: 'backup_requested',
            pos: cloneVec3(self.pos),
            zoneId: self.zoneId,
            reason: `Isolated & outnumbered (${obs.visibleEnemies.length} enemies, ${self.hp} HP) — falling back to regroup`,
            confidence: 0.9,
          });
        }
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_fall_back_regroup',
            resolveZoneAtPos(mapMeta, retreatDest),
            retreatDest,
            `Isolated (${obs.visibleEnemies.length} enemies, ${self.hp} HP) — falling back to regroup with ally`,
          ),
        };
      }

      if (engageChoice === 'tuck_cover') {
        this.combatCrouchStartTick = -1;
        this.combatCrouchUntilTick = -1;
        this.applyAwpScopeDiscipline(obs, action, false);
        // Duck cleanly along an OPEN lateral/rear pocket behind cover (NEVER wedging into an adjacent wall!)
        const tuckMove = this.computeSafeTuckCoverMove(obs);
        action.moveForward = tuckMove.moveForward;
        action.moveRight = tuckMove.moveRight;
        this.tuckWaitUntilTick = obs.tick + 115; // ~1.8s hold behind cover waiting for ally
        this.tuckLastThreatPos = cloneVec3(combatTarget.pos);
        if (obs.tick - this.lastBackupEmitTick >= 224) {
          this.lastBackupEmitTick = obs.tick;
          this.emitTeamEvent({
            tick: obs.tick,
            simTime: obs.simTime,
            agentId: this.agentId,
            kind: 'backup_requested',
            pos: cloneVec3(self.pos),
            zoneId: self.zoneId,
            reason: `Unfavorable fight (${obs.visibleEnemies.length} enemies, ${self.hp} HP) — tucking cover & requesting double-peek`,
            confidence: 0.9,
          });
        }
        // Brief suppressive tag shot if already aligned while breaking LOS (NEVER hipfire unscoped AWP!)
        if (
          !self.reloading &&
          self.ammo > 0 &&
          Math.abs(turn.yawErr) < 0.09 &&
          this.burstTickCounter < 2 &&
          (self.activeWeapon !== 'awp' || (self.scopeLevel ?? 0) > 0)
        ) {
          action.fire = true;
          this.burstTickCounter++;
        }
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_tuck_cover',
            combatTarget.zoneId,
            combatTarget.pos,
            `Unfavorable engagement (${obs.visibleEnemies.length} enemies, ${self.hp} HP) — tucking to cover & requesting ally backup`,
          ),
        };
      }

      // Commander directive `space_create_wide`: clearance-gated wide swing to drag defender crosshairs!
      // Only wide-swing at close/mid range (< 18m) when the swing lane is unobstructed (never slam into walls/doorframes!).
      const wideSide = assignment?.directiveSide ?? 1;
      const wideRays = obs.localRayDistances;
      const wideClear =
        !wideRays ||
        wideRays.length < 16 ||
        ((wideRays[0] ?? 0) >= 2.0 &&
          ((wideSide > 0 ? wideRays[12] : wideRays[4]) ?? 0) >= 2.2 &&
          ((wideSide > 0 ? wideRays[14] : wideRays[2]) ?? 0) >= 1.8);
      if (
        assignment?.tacticalDirective === 'space_create_wide' &&
        self.activeWeapon !== 'awp' &&
        combatTarget.distance > 4.0 &&
        combatTarget.distance < 18.0 &&
        wideClear
      ) {
        action.moveForward = 0.6;
        action.moveRight = wideSide * 0.85;
        if (self.grounded && self.speed2D > 2.2 && obs.tick % 24 < 2) {
          action.jump = true;
        }
        const aligned = Math.abs(turn.yawErr) <= 0.16 && Math.abs(turn.pitchErr) <= 0.28;
        if (!self.reloading && self.ammo > 0 && aligned) {
          action.fire = true;
        }
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            tankingFlashThisTick ? 'combat_tank_flash_hold' : 'space_create_wide',
            combatTarget.zoneId,
            combatTarget.pos,
            `Executing wide space-create swing (side ${wideSide > 0 ? 'R' : 'L'}) to drag crosshair for trade follow`,
          ),
        };
      }

      // Counter-strafe braking if moving too fast at mid/long range
      const needCounterStrafe =
        combatTarget.distance > 5.0 &&
        !self.counterStrafeReady &&
        self.speed2D > 0.35;

      if (needCounterStrafe) {
        const brake = worldDirToLocalMove(-self.vel.x, -self.vel.z, self.yaw);
        action.moveForward = brake.moveForward;
        action.moveRight = brake.moveRight;
        if (self.activeWeapon === 'awp') {
          this.applyAwpScopeDiscipline(obs, action, combatTarget.distance >= 7.5);
        }
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            tankingFlashThisTick ? 'combat_tank_flash_hold' : 'combat_counter_strafe',
            combatTarget.zoneId,
            combatTarget.pos,
            `Counter-strafing (speed ${self.speed2D.toFixed(1)}m/s) before firing at enemy #${combatTarget.id}`,
          ),
        };
      }

      // AWP Scoping Discipline in active combat:
      // Scope in at >= 7.5m and wait 1 tick when unscoped so AWP fires with pinpoint 0.001 accuracy!
      if (self.activeWeapon === 'awp') {
        this.applyAwpScopeDiscipline(obs, action, combatTarget.distance >= 7.5);
      }
      const waitingForAwpScope =
        self.activeWeapon === 'awp' &&
        combatTarget.distance >= 7.5 &&
        (self.scopeLevel ?? 0) === 0;

      // Burst discipline by weapon & range
      let burstOn = 7;
      let burstOff = 9;
      if (self.activeWeapon === 'awp') {
        burstOn = 2;
        burstOff = 24;
      } else if (self.activeWeapon === 'usp') {
        burstOn = 2;
        burstOff = 7;
      } else if (combatTarget.distance < 8.5) {
        burstOn = 16;
        burstOff = 6;
      } else if (combatTarget.distance > 22) {
        burstOn = 4;
        burstOff = 11;
      }

      const cycleLen = burstOn + burstOff;
      const inBurstWindow = this.burstTickCounter % cycleLen < burstOn;
      if (!waitingForAwpScope) {
        this.burstTickCounter++;
      }

      const fireYawTol =
        Math.atan2(0.85, Math.max(2.0, combatTarget.distance)) + 0.05 + (1 - aimSkill) * 0.09;
      const firePitchTol = 0.24 + (1 - aimSkill) * 0.08;
      const aligned = Math.abs(turn.yawErr) <= fireYawTol && Math.abs(turn.pitchErr) <= firePitchTol;

      const midRangeCrouchEligible =
        aimSkill >= 0.55 &&
        combatTarget.distance > 7.5 &&
        combatTarget.distance < 19 &&
        self.activeWeapon !== 'awp';

      let holdingCommittedCrouch =
        midRangeCrouchEligible && obs.tick < this.combatCrouchUntilTick;

      if (holdingCommittedCrouch) {
        const crouchSprayTicks =
          this.combatCrouchStartTick >= 0 ? obs.tick - this.combatCrouchStartTick : 0;
        if (
          self.reloading ||
          self.ammo <= 0 ||
          self.spreadCurrent >= 0.055 ||
          crouchSprayTicks >= 45
        ) {
          this.combatCrouchStartTick = -1;
          this.combatCrouchUntilTick = -1;
          this.combatCrouchCooldownUntilTick = Math.max(
            this.combatCrouchCooldownUntilTick,
            obs.tick + 104,
          );
          holdingCommittedCrouch = false;
        }
      }

      if (holdingCommittedCrouch) {
        action.crouch = true;
        if (!self.reloading && self.ammo > 0 && aligned) {
          action.fire = true;
          if (this.combatTargetFirstShotTick < 0) {
            this.combatTargetFirstShotTick = obs.tick;
          }
        }
      } else if (!waitingForAwpScope && !self.reloading && self.ammo > 0 && inBurstWindow && aligned) {
        action.fire = true;
        if (this.combatTargetFirstShotTick < 0) {
          this.combatTargetFirstShotTick = obs.tick;
        }
        if (self.activeWeapon === 'awp') {
          this.lastAwpShotTick = obs.tick;
        }
        if (
          midRangeCrouchEligible &&
          obs.tick >= this.combatCrouchCooldownUntilTick &&
          this.burstTickCounter >= 12 &&
          this.rng.chance(0.06)
        ) {
          const crouchDuration = this.rng.int(44, 68);
          this.combatCrouchStartTick = obs.tick;
          this.combatCrouchUntilTick = obs.tick + crouchDuration;
          this.combatCrouchCooldownUntilTick = this.combatCrouchUntilTick + 104;
          action.crouch = true;
        }
      } else if (!waitingForAwpScope && !inBurstWindow && combatTarget.distance < 24) {
        if (this.burstTickCounter % cycleLen === burstOn) {
          this.combatStrafeDir = this.rng.chance(0.5) ? 1 : -1;
        }
        if (engageChoice === 'push_catch' && combatTarget.distance > 6.5) {
          action.moveForward = 0.85;
          action.moveRight = this.combatStrafeDir * 0.45;
          action.walk = false;
        } else {
          action.moveRight = this.combatStrafeDir * 0.6;
        }
      }

      const fireStatus = action.fire
        ? holdingCommittedCrouch
          ? 'crouch-spraying'
          : 'firing burst'
        : waitingForAwpScope
          ? 'scoping AWP'
          : !aligned
            ? 'aligning crosshair'
            : engageChoice === 'push_catch'
              ? 'pushing to finish'
              : 'recoil reset pause';
      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          tankingFlashThisTick
            ? 'combat_tank_flash_hold'
            : engageChoice === 'push_catch'
              ? 'combat_push_catch'
              : 'combat_engage',
          combatTarget.zoneId,
          combatTarget.pos,
          tankingFlashThisTick
            ? `Tanking teammate flash while engaging enemy #${combatTarget.id} (${fireStatus})`
            : `Engaging enemy #${combatTarget.id} at ${combatTarget.distance.toFixed(1)}m (${fireStatus})`,
        ),
      };
    }

    // No enemy visible: reset burst & active target state (preserve crouch cooldown across brief LOS breaks).
    if (this.lastCombatTargetId !== null) {
      this.navSmoothYaw = self.yaw;
      this.navSmoothPitch = self.pitch;
      this.cachedNavSeamYaw = null;
      this.cachedNavBaseYaw = null;
      this.nextNavSeamTick = 0;
    }
    this.burstTickCounter = 0;
    if (this.combatCrouchUntilTick >= 0) {
      this.combatCrouchCooldownUntilTick = Math.max(
        this.combatCrouchCooldownUntilTick,
        obs.tick + 104,
      );
      this.combatCrouchStartTick = -1;
      this.combatCrouchUntilTick = -1;
    }
    this.lastCombatTargetId = null;
    this.activeTargetId = null;
    this.flickOvershootYaw = 0;
    this.flickOvershootTargetId = null;
    if (this.combatPressureTargetId !== null && obs.tick - this.combatPressureLastSeenTick > 12) {
      this.combatPressureTargetId = null;
      this.combatTargetFirstShotTick = -1;
      this.combatTargetShotsFired = 0;
      this.combatPressureOriginPos = null;
      this.repositionAngleUntilTick = -1;
    }

    // Step 5b: Anti-Self-Flash Detonation-Window Discipline!
    // Exact 1.40s (90-tick) fuse: stay combat-ready until [ownFlashPopTick - 24, ownFlashPopTick + 4],
    // swipe ~130 deg away ONLY during the real detonation window, and snap back immediately on flash_pop!
    if (
      this.ownFlashPopTick >= 0 &&
      obs.tick >= this.ownFlashPopTick - OWN_FLASH_TURN_LEAD_TICKS &&
      obs.tick <= this.ownFlashPopTick + OWN_FLASH_TURN_TRAIL_TICKS
    ) {
      if (self.activeSlot >= 4) {
        action.equipSlot = 1;
      }
      // Swipe ~130 deg away AND pitch downward (-0.78 rad) so overhead sky flashes cannot blind thrower
      const turn = this.computeTurnDelta(self.yaw, self.pitch, this.flashAvoidYaw, -0.78, 'swipe');
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;
      action.moveForward = -0.25;
      this.cancelInfoPeek();
      this.navProgressSamples = [];
      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'anti_self_flash',
          targetZone,
          targetPos,
          `Turning away ~130° during real flash pop window (${this.ownFlashPopTick - obs.tick} ticks to pop) to avoid self-blindness`,
        ),
      };
    }

    // Step 5c: PROMOTED High-Priority `refrag_swing` (below ONLY evade_fire, urgent plant/defuse crunch, & active combat!)
    // Immediately drops passive holds / utility throws, equips primary, and swings aimed at killer's teamIntel/gunshot bearing!
    const isRefragActive = obs.tick < this.refragUntilTick && this.refragTargetPos !== null;
    const urgentObjectiveCrunch =
      obs.gameMode === 'bomb_defusal' &&
      ((self.team === 'CT' &&
        obs.objective.bombStatus === 'planted' &&
        assignment?.role === 'defuser' &&
        (obs.objective.fuseRemaining ?? 40) <= (self.hasDefuseKit ? 9.5 : 14.5)) ||
        (self.team === 'T' &&
          self.hasBomb &&
          obs.objective.bombStatus === 'carried' &&
          obs.roundTimeRemaining < 18.0));

    if (isRefragActive && !urgentObjectiveCrunch && this.refragTargetPos !== null) {
      this.cancelInfoPeek();
      if (this.utilityPhase !== 'idle') {
        this.utilityPhase = 'idle';
        this.utilityIsCounterClear = false;
        this.utilityActiveLineupId = null;
        this.utilityExplicitYaw = null;
        this.utilityExplicitPitch = null;
      }
      if (self.activeSlot >= 4) {
        action.equipSlot = 1;
      }

      const refragPos = this.refragTargetPos;
      const refragAim = this.refragAimPos ?? refragPos;
      const { waypoint, nodeId } = this.getNavigationWaypoint(obs, mapMeta, refragPos);
      const steered = this.computeSteeredMove(obs, waypoint, true);
      action.moveForward = steered.moveForward;
      action.moveRight = steered.moveRight;
      action.walk = false;
      this.applyAwpScopeDiscipline(obs, action, false);
      this.updateZeroStuckRecovery(obs, mapMeta, refragPos, nodeId, true, action);

      // Aim along wall-corner seam toward the freshest killer teamIntel/gunshot bearing at head height (never staring at walls/corpse!)
      const preAim = computeCornerSeamPreAim(
        obs,
        mapMeta,
        refragAim,
        desiredYaw(self.pos, refragAim),
        aimSkill,
      );
      const turn = this.computeTurnDelta(
        self.yaw,
        self.pitch,
        preAim.yaw,
        preAim.pitch,
        'combat',
      );
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;

      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'refrag_swing',
          resolveZoneAtPos(mapMeta, refragAim),
          refragAim,
          `Teammate #${this.refragDeadMateId ?? '?'} fell nearby — immediate refrag_swing aimed at killer bearing`,
        ),
      };
    }

    // Step 5d: Pop-Flash Reswing right after dodging a teammate's pop-flash!
    if (obs.tick < this.reswingAfterFlashUntilTick && this.reswingAfterFlashPos !== null) {
      const reswingTarget = this.reswingAfterFlashPos;
      const { waypoint } = this.getNavigationWaypoint(obs, mapMeta, reswingTarget);
      const steered = this.computeSteeredMove(obs, waypoint, true);
      action.moveForward = steered.moveForward;
      action.moveRight = steered.moveRight;
      action.walk = false;
      this.applyAwpScopeDiscipline(obs, action, false);
      const preAim = computeCornerSeamPreAim(
        obs,
        mapMeta,
        reswingTarget,
        desiredYaw(self.pos, reswingTarget),
        aimSkill,
      );
      const turn = this.computeTurnDelta(
        self.yaw,
        self.pitch,
        preAim.yaw,
        preAim.pitch,
        'combat',
      );
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;
      if (distanceXZ(self.pos, reswingTarget) < 2.5) {
        this.reswingAfterFlashUntilTick = -1;
      }
      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'pop_flash_reswing',
          resolveZoneAtPos(mapMeta, reswingTarget),
          reswingTarget,
          'Teammate flash popped — reswinging aggressively to capitalize on blinded enemies',
        ),
      };
    }

    // Step 5d-0: PROMOTED Post-Plant Defuse-Denial Molotov/HE + `swing_on_defuse` (above `combat_wait_for_ally` & periodic utility!)
    if (
      obs.gameMode === 'bomb_defusal' &&
      self.team === 'T' &&
      obs.objective.bombStatus === 'planted' &&
      this.utilityPhase === 'idle'
    ) {
      const defuseSound = this.findDefuseStartSound(obs);
      if (defuseSound) {
        const swingTarget = obs.objective.knownBombPos ?? defuseSound.estimatedPos;
        const distToBomb = distanceXZ(self.pos, swingTarget);

        // Inferno Defuse-Denial Molotov / HE: lob onto bomb at 7.0-20.0m (works even through smoke!)
        if (
          obs.objective.knownBombPos !== null &&
          !self.reloading &&
          distToBomb >= 7.0 &&
          distToBomb <= 20.0 &&
          (self.molotovs > 0 || self.hes > 0)
        ) {
          const denialKinds: UtilityId[] = ['molotov', 'he'];
          for (let dIdx = 0; dIdx < denialKinds.length; dIdx++) {
            const dKind = denialKinds[dIdx];
            if (countSelfUtility(self, dKind) <= 0) continue;
            if (dKind === 'molotov' && isFireOverlapping(obs, swingTarget)) continue;
            const dSlot = slotForUtility(dKind);
            const uphillLoft = swingTarget.y > self.pos.y + 0.6 ? 0.65 : 0;
            const loftTarget =
              uphillLoft > 0
                ? { x: swingTarget.x, y: swingTarget.y + uphillLoft, z: swingTarget.z }
                : swingTarget;
            const sol = solveBallisticThrow(eyePos, loftTarget);
            const tYaw = sol ? sol.yaw : desiredYaw(self.pos, swingTarget);
            const tPitch = sol ? clamp(sol.pitch, -0.35, 1.02) : 0.16;
            if (isFreehandUtilitySafe(obs, dSlot, swingTarget, tYaw, false, tPitch, 7.0).safe) {
              this.cancelInfoPeek();
              this.utilitySlot = dSlot;
              this.utilityTargetPos = cloneVec3(swingTarget);
              this.utilityExplicitYaw = tYaw;
              this.utilityExplicitPitch = tPitch;
              this.utilityIsCounterClear = false;
              this.utilityIsDefuseDenial = true;
              this.utilityActiveLineupId = null;
              this.utilityPhase = 'equipping';
              this.utilityTimeoutTick = obs.tick + 44;
              action.equipSlot = dSlot;
              const turn = this.computeTurnDelta(self.yaw, self.pitch, tYaw, tPitch, 'combat');
              action.turnYaw = turn.turnYaw;
              action.turnPitch = turn.turnPitch;
              this.navProgressSamples = [];
              return {
                action: sanitizeAction(action),
                trace: this.buildTrace(
                  obs,
                  assignment,
                  plan,
                  'utility_equip',
                  resolveZoneAtPos(mapMeta, swingTarget),
                  swingTarget,
                  `Heard defuse_start — lobbing defuse-denial ${dKind} onto planted bomb (${distToBomb.toFixed(1)}m)`,
                ),
              };
            }
          }
        }

        this.cancelInfoPeek();
        const antiFakeDelay =
          (obs.objective.fuseRemaining ?? 40) > 13.0 && defuseSound.ageSeconds < 0.65;
        if (antiFakeDelay) {
          // Counter CT tap-defuse fakes: brief 0.65s discipline check while pre-aimed on bomb seam before full swing!
          action.moveForward = 0;
          action.moveRight = 0;
          action.walk = false;
          this.navProgressSamples = [];
        } else {
          const { waypoint, nodeId } = this.getNavigationWaypoint(obs, mapMeta, swingTarget);
          const steered = this.computeSteeredMove(obs, waypoint, false);
          action.moveForward = steered.moveForward;
          action.moveRight = steered.moveRight;
          action.walk = false;
          this.updateZeroStuckRecovery(obs, mapMeta, swingTarget, nodeId, true, action);
        }
        this.applyAwpScopeDiscipline(obs, action, false);

        const preAim = computeCornerSeamPreAim(
          obs,
          mapMeta,
          swingTarget,
          desiredYaw(self.pos, swingTarget),
          aimSkill,
        );
        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          preAim.yaw,
          preAim.pitch,
          'combat',
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;

        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'swing_on_defuse',
            resolveZoneAtPos(mapMeta, swingTarget),
            swingTarget,
            antiFakeDelay
              ? 'Heard defuse_start — brief 0.65s anti-fake discipline check before committing swing'
              : 'Heard defuse_start sound — swinging aggressively to deny CT defuse',
          ),
        };
      }
    }

    // Step 5d-1: Dropped-Bomb Pickup Denial Utility (`CT_Guard_Dropped_Bomb` — footsteps <=5.5m or smoke <=4.5m on C4)
    const nonVisBombDenial = this.tryStartDroppedBombDenialUtility(
      obs,
      mapMeta,
      eyePos,
      assignment,
      plan,
      action,
    );
    if (nonVisBombDenial) {
      return nonVisBombDenial;
    }

    // Step 5d: Tuck Cover Wait-for-Ally -> Synchronized Double-Peek (skipped while completing an active utility throw)!
    const awpThreatForCounter =
      self.activeWeapon !== 'awp' &&
      this.utilityPhase === 'idle' &&
      !inOwnSpawn &&
      !self.reloading &&
      obs.tick >= this.utilityCooldownUntilTick &&
      obs.tick >= this.freehandUtilityCooldownUntilTick &&
      (self.smokes > 0 || self.flashes > 0)
        ? this.findRememberedAwpThreat(obs, 18.0, 45.0)
        : null;

    let canThrowAntiAwpUtilNow = false;
    if (awpThreatForCounter !== null) {
      const toAwpScaleSmoke = Math.min(1, 17.5 / Math.max(1, awpThreatForCounter.dist));
      const smokePos: Vec3 = {
        x: self.pos.x + (awpThreatForCounter.pos.x - self.pos.x) * toAwpScaleSmoke,
        y: awpThreatForCounter.pos.y,
        z: self.pos.z + (awpThreatForCounter.pos.z - self.pos.z) * toAwpScaleSmoke,
      };
      const smokeYaw = desiredYaw(self.pos, smokePos);
      const smokeReady =
        self.smokes > 0 &&
        !isSmokeOverlapping(obs, smokePos, this.smokeFirstSeenSimTime) &&
        isUtilityTimelyForContact(mapMeta, enemyTeam, 'smoke', smokePos, roundElapsed, false) &&
        isFreehandUtilitySafe(obs, 4, smokePos, smokeYaw, false, 0.16).safe;

      const toAwpScaleFlash = Math.min(1, 20.0 / Math.max(1, awpThreatForCounter.dist));
      const flashPos: Vec3 = {
        x: self.pos.x + (awpThreatForCounter.pos.x - self.pos.x) * toAwpScaleFlash,
        y: awpThreatForCounter.pos.y,
        z: self.pos.z + (awpThreatForCounter.pos.z - self.pos.z) * toAwpScaleFlash,
      };
      const flashSol = solveContextualFlashThrow(eyePos, self.pos, self.zoneId, flashPos, mapMeta);
      const flashPitch = flashSol.pitch;
      const flashReady =
        self.flashes > 0 &&
        !isFlashStaggerLocked(plan, flashPos, obs.tick, self.team) &&
        isUtilityTimelyForContact(mapMeta, enemyTeam, 'flash', flashPos, roundElapsed, false) &&
        isFreehandUtilitySafe(obs, 5, flashPos, flashSol.yaw, false, flashPitch).safe;

      canThrowAntiAwpUtilNow = smokeReady || flashReady;
    }

    if (
      this.utilityPhase === 'idle' &&
      !canThrowAntiAwpUtilNow &&
      obs.tick < this.tuckWaitUntilTick &&
      this.tuckLastThreatPos !== null
    ) {
      const nearestAlly = this.nearestAliveTeammate(obs);
      const mustActNow =
        !nearestAlly ||
        (obs.gameMode === 'bomb_defusal' &&
          ((self.team === 'T' &&
            obs.objective.bombStatus !== 'planted' &&
            obs.roundTimeRemaining < 30) ||
            (self.team === 'CT' &&
              obs.objective.bombStatus === 'planted' &&
              (obs.objective.fuseRemaining ?? 40) < 18)));
      if (mustActNow) {
        // Last survivor (no alive teammates!) or clock-critical: cancel wait immediately!
        this.tuckWaitUntilTick = -1;
      } else if (nearestAlly.dist <= 13.0) {
        // Ally arrived! Launch synchronized double-peek!
        this.tuckWaitUntilTick = -1;
        this.doublePeekUntilTick = obs.tick + 55;
      } else {
        this.navProgressSamples = [];
        const preAim = this.resolveHoldPreAim(
          obs,
          mapMeta,
          this.tuckLastThreatPos,
          desiredYaw(self.pos, this.tuckLastThreatPos),
          aimSkill,
          'wait_ally',
        );
        if (this.navSmoothYaw === null || this.navSmoothPitch === null) {
          this.navSmoothYaw = self.yaw;
          this.navSmoothPitch = self.pitch;
        }
        this.navSmoothYaw = wrapAngle(
          this.navSmoothYaw + wrapAngle(preAim.yaw - this.navSmoothYaw) * 0.22,
        );
        this.navSmoothPitch = this.navSmoothPitch + (preAim.pitch - this.navSmoothPitch) * 0.16;
        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          this.navSmoothYaw,
          this.navSmoothPitch,
          'nav',
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        const waitReloadThresh = self.activeWeapon === 'awp' ? 1 : 8;
        if (!self.reloading && self.activeSlot === 1 && self.ammo <= waitReloadThresh && self.reserve > 0) {
          action.reload = true;
        } else if (self.activeWeapon === 'awp') {
          // Hold the corner angle pre-scoped while waiting for ally backup (pro AWPer discipline!)
          this.applyAwpScopeDiscipline(obs, action, true);
        }
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'combat_wait_for_ally',
            resolveZoneAtPos(mapMeta, this.tuckLastThreatPos),
            this.tuckLastThreatPos,
            'Holding behind cover after tucking — waiting for ally within 13m for double-peek',
          ),
        };
      }
    }

    if (
      this.utilityPhase === 'idle' &&
      !canThrowAntiAwpUtilNow &&
      obs.tick < this.doublePeekUntilTick &&
      this.tuckLastThreatPos !== null
    ) {
      const { waypoint } = this.getNavigationWaypoint(obs, mapMeta, this.tuckLastThreatPos);
      const steered = this.computeSteeredMove(obs, waypoint, true);
      action.moveForward = steered.moveForward;
      action.moveRight = steered.moveRight;
      action.walk = false;
      this.applyAwpScopeDiscipline(obs, action, false);
      const preAim = computeCornerSeamPreAim(
        obs,
        mapMeta,
        this.tuckLastThreatPos,
        desiredYaw(self.pos, this.tuckLastThreatPos),
        aimSkill,
      );
      const turn = this.computeTurnDelta(
        self.yaw,
        self.pitch,
        preAim.yaw,
        preAim.pitch,
        'combat',
      );
      action.turnYaw = turn.turnYaw;
      action.turnPitch = turn.turnPitch;
      if (distanceXZ(self.pos, this.tuckLastThreatPos) < 2.2) {
        this.doublePeekUntilTick = -1;
      }
      return {
        action: sanitizeAction(action),
        trace: this.buildTrace(
          obs,
          assignment,
          plan,
          'combat_sync_double_peek',
          resolveZoneAtPos(mapMeta, this.tuckLastThreatPos),
          this.tuckLastThreatPos,
          'Ally in trade range — executing synchronized double-peek on last threat',
        ),
      };
    }

    // Step 5e: Teammate Utility Drop Passing (`dropUtilityKind` + `dropToAgentId`)!
    if (
      assignment?.dropUtilityKind &&
      assignment.dropToAgentId !== undefined &&
      countSelfUtility(self, assignment.dropUtilityKind) > 0
    ) {
      const recipient = obs.teammates.find((m) => m.id === assignment.dropToAgentId && m.alive);
      if (recipient) {
        const distToRecipient = distanceXZ(self.pos, recipient.pos);
        const dropSlot = slotForUtility(assignment.dropUtilityKind);
        if (distToRecipient <= 3.5) {
          this.navProgressSamples = [];
          const turn = this.computeTurnDelta(
            self.yaw,
            self.pitch,
            desiredYaw(self.pos, recipient.pos),
            0,
            'nav',
          );
          action.turnYaw = turn.turnYaw;
          action.turnPitch = turn.turnPitch;
          if (self.activeSlot === dropSlot) {
            action.dropUtility = true;
            this.emitTeamEvent({
              tick: obs.tick,
              simTime: obs.simTime,
              agentId: this.agentId,
              kind: 'utility_spent',
              pos: cloneVec3(self.pos),
              zoneId: self.zoneId,
              utilityKind: assignment.dropUtilityKind,
              reason: `dropped_to:${recipient.id}`,
              confidence: 1.0,
            });
          } else {
            action.equipSlot = dropSlot;
          }
          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              'pass_utility',
              recipient.zoneId,
              recipient.pos,
              `Passing ${assignment.dropUtilityKind} to teammate #${recipient.id}`,
            ),
          };
        }
        targetPos = cloneVec3(recipient.pos);
        targetZone = recipient.zoneId;
      }
    }

    // Step 6: Utility Throw State Machine (All 4 Utilities: Smoke=4, Flash=5, Molotov=6, HE=7)
    if (this.utilityPhase !== 'idle') {
      this.cancelInfoPeek();
      if (this.utilityPhase === 'returning') {
        action.equipSlot = 1;
        this.utilityPhase = 'idle';
        this.utilityIsCounterClear = false;
        this.utilityIsDefuseDenial = false;
        this.utilityIsPickupDenial = false;
        this.utilityActiveLineupId = null;
        this.utilityExplicitYaw = null;
        this.utilityExplicitPitch = null;
        this.utilityCooldownUntilTick = obs.tick + this.rng.int(340, 620);
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            'utility_recover_primary',
            targetZone,
            targetPos,
            'Utility thrown — switching back to primary weapon (slot 1)',
          ),
        };
      }

      if (obs.tick > this.utilityTimeoutTick || !this.utilityTargetPos) {
        action.equipSlot = 1;
        this.utilityPhase = 'idle';
        this.utilityIsCounterClear = false;
        this.utilityIsDefuseDenial = false;
        this.utilityIsPickupDenial = false;
        this.utilityActiveLineupId = null;
        this.utilityExplicitYaw = null;
        this.utilityExplicitPitch = null;
        this.utilityCooldownUntilTick = obs.tick + 128;
      } else {
        const isLineup = this.utilityActiveLineupId !== null;
        let throwYaw = this.utilityExplicitYaw ?? desiredYaw(self.pos, this.utilityTargetPos);
        let throwPitch =
          this.utilityExplicitPitch ??
          (this.utilitySlot === 5 ? (self.zoneId === 'B_TUNNEL' ? 0.14 : 0.42) : 0.16);
        if (!isLineup && this.utilityExplicitPitch === null) {
          if (this.utilitySlot === 5) {
            const sol = solveContextualFlashThrow(
              eyePos,
              self.pos,
              self.zoneId,
              this.utilityTargetPos,
              mapMeta,
            );
            throwYaw = sol.yaw;
            throwPitch = sol.pitch;
          } else {
            const uphillLoft = this.utilityTargetPos.y > self.pos.y + 0.6 ? 0.65 : 0;
            const aimPt =
              uphillLoft > 0
                ? { x: this.utilityTargetPos.x, y: this.utilityTargetPos.y + uphillLoft, z: this.utilityTargetPos.z }
                : this.utilityTargetPos;
            const sol = solveBallisticThrow(eyePos, aimPt);
            if (sol) {
              throwYaw = sol.yaw;
              throwPitch = clamp(sol.pitch, -0.4, 1.02);
            }
          }
        }

        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          throwYaw,
          throwPitch,
          this.utilityIsCounterClear ||
            this.utilityIsPickupDenial ||
            this.utilityIsDefuseDenial ||
            (this.utilitySlot === 5 && !isLineup)
            ? 'combat'
            : 'nav',
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;

        // Freehand safety check (wall clearance + molotov/HE >= 8.5m [7.0m defuse denial, 6.0m dropped-C4 denial] & no teammate < 5.5m!)
        const minDenialDist = this.utilityIsPickupDenial
          ? 6.0
          : this.utilityIsDefuseDenial
            ? 7.0
            : FREEHAND_MOLOTOV_HE_MIN_DIST;
        const freehandSafety = isLineup
          ? { safe: true, reason: 'ok' }
          : isFreehandUtilitySafe(
              obs,
              this.utilitySlot,
              this.utilityTargetPos,
              throwYaw,
              false,
              throwPitch,
              minDenialDist,
            );
        const staggerBlocked =
          (this.utilitySlot === 5 &&
            isFlashStaggerLocked(plan, this.utilityTargetPos, obs.tick, self.team)) ||
          (this.utilitySlot === 4 &&
            isSmokeOverlapping(obs, this.utilityTargetPos, this.smokeFirstSeenSimTime)) ||
          (this.utilitySlot === 6 && isFireOverlapping(obs, this.utilityTargetPos));

        if (!freehandSafety.safe || staggerBlocked) {
          action.equipSlot = 1;
          this.utilityPhase = 'idle';
          this.utilityIsCounterClear = false;
          this.utilityIsDefuseDenial = false;
          this.utilityIsPickupDenial = false;
          this.utilityActiveLineupId = null;
          this.utilityExplicitYaw = null;
          this.utilityExplicitPitch = null;
          this.utilityCooldownUntilTick = obs.tick + 96;
          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              'utility_abort_unsafe',
              targetZone,
              this.utilityTargetPos,
              !freehandSafety.safe
                ? freehandSafety.reason
                : 'Staggering utility (active teammate flash/smoke/fire already covers target)',
            ),
          };
        }

        const releasePitch = self.pitch + action.turnPitch;
        const flashFloorPitchOk =
          this.utilitySlot !== 5 || isLineup || throwPitch < 0.08 || (self.pitch >= 0.075 && releasePitch >= 0.078);
        const pitchTol = this.utilitySlot === 5 && !isLineup ? 0.025 : isLineup ? 0.05 : 0.08;
        const alignedForThrow =
          Math.abs(turn.yawErr) <= (isLineup ? 0.08 : 0.14) &&
          Math.abs(turn.pitchErr) <= pitchTol &&
          flashFloorPitchOk;

        if (this.utilityPhase === 'equipping') {
          if (self.activeSlot === this.utilitySlot) {
            // Barrier sync wait for coordinated multi-bot lineup_execute!
            if (
              isLineup &&
              assignment?.tacticalDirective === 'lineup_execute' &&
              plan?.executeSyncReady === false
            ) {
              this.navProgressSamples = [];
              return {
                action: sanitizeAction(action),
                trace: this.buildTrace(
                  obs,
                  assignment,
                  plan,
                  'lineup_sync_wait',
                  targetZone,
                  this.utilityTargetPos,
                  `Holding lineup ${this.utilityActiveLineupId} at standPos awaiting IGL executeSyncReady`,
                ),
              };
            }

            if (!alignedForThrow) {
              this.navProgressSamples = [];
              return {
                action: sanitizeAction(action),
                trace: this.buildTrace(
                  obs,
                  assignment,
                  plan,
                  'utility_aim',
                  targetZone,
                  this.utilityTargetPos,
                  `Aligning ${utilityForSlot(this.utilitySlot) ?? 'utility'} trajectory`,
                ),
              };
            }
            const releaseSafety = isLineup
              ? { safe: true, reason: 'ok' }
              : isFreehandUtilitySafe(
                  obs,
                  this.utilitySlot,
                  this.utilityTargetPos,
                  throwYaw,
                  true,
                  throwPitch,
                  minDenialDist,
                );
            if (!releaseSafety.safe) {
              action.equipSlot = 1;
              this.utilityPhase = 'idle';
              this.utilityIsCounterClear = false;
              this.utilityIsDefuseDenial = false;
              this.utilityIsPickupDenial = false;
              this.utilityActiveLineupId = null;
              this.utilityCooldownUntilTick = obs.tick + 96;
              return {
                action: sanitizeAction(action),
                trace: this.buildTrace(
                  obs,
                  assignment,
                  plan,
                  'utility_abort_unsafe',
                  targetZone,
                  this.utilityTargetPos,
                  releaseSafety.reason,
                ),
              };
            }

            const lineupIdForTrace = this.utilityActiveLineupId;
            // Transition straight to 'returning' on the release tick — sim-core throws & immediately
            // auto-equips slot 1 on this tick, preventing +1t negligent primary hipfire bullets!
            this.utilityPhase = 'returning';
            this.utilityThrowTicksLeft = 0;
            this.utilityIsDefuseDenial = false;
            this.utilityIsPickupDenial = false;
            action.fire = true;
            this.releaseUtilityAction(obs, mapMeta, this.utilitySlot, this.utilityTargetPos, throwYaw, isLineup);

            const behavior = isLineup
              ? 'lineup_throw'
              : this.utilityIsCounterClear
                ? 'counter_clear_flash'
                : 'utility_throw';
            return {
              action: sanitizeAction(action),
              trace: this.buildTrace(
                obs,
                assignment,
                plan,
                behavior,
                targetZone,
                this.utilityTargetPos,
                isLineup
                  ? `Throwing verified lineup ${lineupIdForTrace} (${utilityForSlot(this.utilitySlot)})`
                  : `Throwing ${utilityForSlot(this.utilitySlot)} toward ${targetZone}`,
              ),
            };
          }
          action.equipSlot = this.utilitySlot;
          return {
            action: sanitizeAction(action),
            trace: this.buildTrace(
              obs,
              assignment,
              plan,
              this.utilityIsCounterClear ? 'counter_clear_flash' : 'utility_equip',
              targetZone,
              this.utilityTargetPos,
              `Equipping ${utilityForSlot(this.utilitySlot)} (slot ${this.utilitySlot})`,
            ),
          };
        }

        if (this.utilityPhase === 'throwing') {
          if (self.activeSlot === this.utilitySlot) {
            action.fire = true;
            this.utilityThrowTicksLeft--;
            if (this.utilityThrowTicksLeft <= 0) {
              this.utilityPhase = 'returning';
            }
            return {
              action: sanitizeAction(action),
              trace: this.buildTrace(
                obs,
                assignment,
                plan,
                'utility_throw',
                targetZone,
                this.utilityTargetPos,
                `Releasing ${utilityForSlot(this.utilitySlot)}`,
              ),
            };
          }
          this.utilityPhase = 'returning';
        }
      }
    }

    // Ensure primary is equipped if holding grenade or after AWP pistol swap
    const closeBeliefForSwap = this.findStrongestNearbyBelief(obs, 11.0);
    if (self.activeSlot >= 4) {
      action.equipSlot = 1;
    } else if (this.switchedFromAwp && self.activeSlot === 2 && !self.reloading && !closeBeliefForSwap) {
      action.equipSlot = 1;
      this.switchedFromAwp = false;
    }

    // Step 6b: Commander-Assigned Lineup Execution (`lineup_execute` / `defensive_plug_choke` / `post_plant_seal`)!
    // Strict <= 0.55m standPos tolerance so bots walk cleanly around crates/cover to the exact physics-verified spot!
    let isLineupStandApproach = false;
    const isLayeredReSmoke = Boolean(assignment?.taskLabel?.includes('Re-smoke'));
    if (
      !isRefragActive &&
      assignment?.lineupId &&
      (!this.thrownLineupIds.has(assignment.lineupId) || isLayeredReSmoke) &&
      (assignment.tacticalDirective === 'lineup_execute' ||
        assignment.tacticalDirective === 'defensive_plug_choke' ||
        assignment.tacticalDirective === 'post_plant_seal')
    ) {
      const lineup: UtilityLineup | undefined = mapMeta.lineups?.find(
        (l) => l.id === assignment.lineupId,
      );
      if (lineup && countSelfUtility(self, lineup.utility) > 0) {
        const distToStand = distanceXZ(self.pos, lineup.standPos);
        if (distToStand <= 0.55) {
          const slot = slotForUtility(lineup.utility);
          const flashTooEarly =
            slot === 5 &&
            !isUtilityTimelyForContact(
              mapMeta,
              enemyTeam,
              'flash',
              lineup.targetPos,
              roundElapsed,
              obs.visibleEnemies.length > 0,
            );
          const overlapBlocked =
            flashTooEarly ||
            (slot === 5 && isFlashStaggerLocked(plan, lineup.targetPos, obs.tick, self.team)) ||
            (slot === 4 && isSmokeOverlapping(obs, lineup.targetPos, this.smokeFirstSeenSimTime)) ||
            (slot === 6 && isFireOverlapping(obs, lineup.targetPos));

          if (!overlapBlocked) {
            this.utilitySlot = slot;
            this.utilityTargetPos = cloneVec3(lineup.targetPos);
            this.utilityExplicitYaw = lineup.aimYaw;
            this.utilityExplicitPitch = lineup.aimPitch;
            this.utilityIsCounterClear = false;
            this.utilityIsDefuseDenial = false;
            this.utilityIsPickupDenial = false;
            this.utilityActiveLineupId = lineup.id;
            this.utilityPhase = 'equipping';
            this.utilityTimeoutTick = obs.tick + 190;
            action.equipSlot = slot;
            if (self.speed2D > 0.35) {
              const brake = worldDirToLocalMove(-self.vel.x, -self.vel.z, self.yaw);
              action.moveForward = brake.moveForward;
              action.moveRight = brake.moveRight;
            }
            const turn = this.computeTurnDelta(self.yaw, self.pitch, lineup.aimYaw, lineup.aimPitch, 'nav');
            action.turnYaw = turn.turnYaw;
            action.turnPitch = turn.turnPitch;
            this.navProgressSamples = [];
            return {
              action: sanitizeAction(action),
              trace: this.buildTrace(
                obs,
                assignment,
                plan,
                plan?.executeSyncReady === false && assignment.tacticalDirective === 'lineup_execute'
                  ? 'lineup_sync_wait'
                  : 'lineup_equip',
                lineup.targetZone,
                lineup.targetPos,
                `At standPos for lineup ${lineup.name} (${lineup.utility})`,
              ),
            };
          }
        } else {
          targetPos = cloneVec3(lineup.standPos);
          targetZone = resolveZoneAtPos(mapMeta, lineup.standPos);
          isLineupStandApproach = true;
        }
      }
    }

    // Step 6c: Freehand Utility Improvisation (all 4 utilities via solveBallisticThrow, strict >=4.5s cooldown & FF safety!)
    if (
      !isRefragActive &&
      this.utilityPhase === 'idle' &&
      obs.tick >= this.utilityCooldownUntilTick &&
      obs.tick >= this.freehandUtilityCooldownUntilTick &&
      !self.reloading &&
      totalSelfUtility(self) > 0
    ) {
      const startFreehand = (
        kind: UtilityId,
        aimTarget: Vec3,
        isCounterClear: boolean,
        desc: string,
        allowReservedEmergency = false,
      ): AgentDecisionResult | null => {
        if (countSelfUtility(self, kind) <= 0) return null;
        if (!allowReservedEmergency && assignment?.reservedUtility === kind) return null;

        // Never throw blind freehand flashes/smokes while inside own spawn unless an enemy is directly visible!
        if (inOwnSpawn && (kind === 'flash' || kind === 'smoke') && obs.visibleEnemies.length === 0) {
          return null;
        }

        // Pro-CS utility timing gate: never waste blind utility seconds before the enemy wave can arrive!
        if (
          !isUtilityTimelyForContact(
            mapMeta,
            enemyTeam,
            kind,
            aimTarget,
            roundElapsed,
            obs.visibleEnemies.length > 0,
          )
        ) {
          return null;
        }

        const slot = slotForUtility(kind);
        if (slot === 5 && isFlashStaggerLocked(plan, aimTarget, obs.tick, self.team)) return null;
        if (slot === 4 && isSmokeOverlapping(obs, aimTarget, this.smokeFirstSeenSimTime)) return null;
        if (slot === 6 && isFireOverlapping(obs, aimTarget)) return null;

        let tYaw: number;
        let tPitch: number;
        if (slot === 5) {
          const sol = solveContextualFlashThrow(eyePos, self.pos, self.zoneId, aimTarget, mapMeta);
          tYaw = sol.yaw;
          tPitch = sol.pitch;
          // Skip speculative/blind freehand flashes when an unengaged ally sits 4-14m directly inside our +/-28 deg forward cone!
          if (!isCounterClear) {
            const allyConeRad = (28 * Math.PI) / 180;
            for (let mIdx = 0; mIdx < obs.teammates.length; mIdx++) {
              const mate = obs.teammates[mIdx];
              if (!mate.alive) continue;
              const mateDist = distanceXZ(self.pos, mate.pos);
              if (mateDist >= 4.0 && mateDist <= 14.0) {
                const mateYaw = desiredYaw(self.pos, mate.pos);
                if (Math.abs(wrapAngle(mateYaw - tYaw)) <= allyConeRad) {
                  return null;
                }
              }
            }
          }
        } else {
          const uphillLoft = aimTarget.y > self.pos.y + 0.6 ? 0.65 : 0;
          const loftedTarget =
            uphillLoft > 0
              ? { x: aimTarget.x, y: aimTarget.y + uphillLoft, z: aimTarget.z }
              : aimTarget;
          const sol = solveBallisticThrow(eyePos, loftedTarget);
          tYaw = sol ? sol.yaw : desiredYaw(self.pos, aimTarget);
          tPitch = sol ? clamp(sol.pitch, -0.35, 1.02) : 0.16;
        }

        if (!isFreehandUtilitySafe(obs, slot, aimTarget, tYaw, false, tPitch).safe) return null;

        this.utilitySlot = slot;
        this.utilityTargetPos = cloneVec3(aimTarget);
        this.utilityExplicitYaw = tYaw;
        this.utilityExplicitPitch = tPitch;
        this.utilityIsCounterClear = isCounterClear;
        this.utilityActiveLineupId = null;
        this.utilityPhase = 'equipping';
        this.utilityTimeoutTick = obs.tick + (slot === 5 ? 56 : 44);
        action.equipSlot = slot;
        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          tYaw,
          tPitch,
          isCounterClear ? 'combat' : 'nav',
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        return {
          action: sanitizeAction(action),
          trace: this.buildTrace(
            obs,
            assignment,
            plan,
            isCounterClear ? 'counter_clear_flash' : 'utility_equip',
            targetZone,
            aimTarget,
            desc,
          ),
        };
      };

      // Priority A0: Anti-AWP Counter-Utility — smoke off or pop-flash a spotted long-range AWP (>= 18m) before re-peeking!
      if (awpThreatForCounter !== null) {
        const smokeScale = Math.min(1, 17.5 / Math.max(1, awpThreatForCounter.dist));
        const smokeAim: Vec3 = {
          x: self.pos.x + (awpThreatForCounter.pos.x - self.pos.x) * smokeScale,
          y: awpThreatForCounter.pos.y,
          z: self.pos.z + (awpThreatForCounter.pos.z - self.pos.z) * smokeScale,
        };
        const smokeStarted = startFreehand(
          'smoke',
          smokeAim,
          false,
          `Smoking spotted long-range AWP sightline (${awpThreatForCounter.dist.toFixed(1)}m) before re-peeking`,
          true,
        );
        if (smokeStarted) return smokeStarted;

        const flashScale = Math.min(1, 20.0 / Math.max(1, awpThreatForCounter.dist));
        const flashAim: Vec3 = {
          x: self.pos.x + (awpThreatForCounter.pos.x - self.pos.x) * flashScale,
          y: awpThreatForCounter.pos.y,
          z: self.pos.z + (awpThreatForCounter.pos.z - self.pos.z) * flashScale,
        };
        const flashStarted = startFreehand(
          'flash',
          flashAim,
          true,
          `Pop-flashing spotted long-range AWP (${awpThreatForCounter.dist.toFixed(1)}m) before re-peeking`,
          true,
        );
        if (flashStarted) return flashStarted;
      }

      // Priority A: Defensive Anti-Rush Molotov / Counter-Clear Flash on close rushing footsteps (<14m)!
      const isDefender = self.team === 'CT' || plan?.name === 'T_PostPlant_Crossfire';
      const rushingFootstep = isDefender ? this.findRushingFootstepSound(obs, mapMeta) : null;
      const incomingPushBelief = isDefender ? this.findStrongestNearbyBelief(obs, 18.0) : null;
      const counterClearTarget =
        rushingFootstep?.estimatedPos ??
        (incomingPushBelief &&
        incomingPushBelief.confidence >= 0.6 &&
        distanceXZ(self.pos, incomingPushBelief.pos) >= 7.0
          ? incomingPushBelief.pos
          : null);

      if (counterClearTarget !== null) {
        // Emergency anti-rush: prefer flash for counter-clear or molotov to halt rush!
        const flashStarted = startFreehand(
          'flash',
          counterClearTarget,
          true,
          `Counter-clear flash toward rushing push (${distanceXZ(self.pos, counterClearTarget).toFixed(1)}m)`,
          true,
        );
        if (flashStarted) return flashStarted;

        const mollyStarted = startFreehand(
          'molotov',
          counterClearTarget,
          true,
          `Anti-rush molotov halting push (${distanceXZ(self.pos, counterClearTarget).toFixed(1)}m)`,
          true,
        );
        if (mollyStarted) return mollyStarted;
      }

      // Priority B: Periodic freehand utility (HE on clustered beliefs, defuse smoke, execute flash/molly)
      if (obs.tick >= this.nextUtilityCheckTick) {
        this.nextUtilityCheckTick = obs.tick + 16;

        // CT defuser throwing smoke cover onto planted bomb before sticking defuse (only if Ts remain alive!)
        if (
          plan?.name === 'CT_Retake_Execute' &&
          assignment?.role === 'defuser' &&
          (obs.aliveCounts?.T ?? 1) > 0 &&
          self.smokes > 0 &&
          obs.objective.knownBombPos &&
          distanceXZ(self.pos, obs.objective.knownBombPos) >= 6.0 &&
          distanceXZ(self.pos, obs.objective.knownBombPos) <= 15.0
        ) {
          const started = startFreehand(
            'smoke',
            obs.objective.knownBombPos,
            false,
            'Defuser smoking planted bomb for retake cover',
            true,
          );
          if (started) return started;
        }

        // HE grenade on clustered/pinned enemy beliefs!
        if (self.hes > 0) {
          const heTarget = this.findClusteredBeliefForHe(obs);
          if (heTarget) {
            const started = startFreehand(
              'he',
              heTarget,
              false,
              'Throwing ballistic HE grenade at enemy cluster/cover',
              true,
            );
            if (started) return started;
          }
        }

        const isCoordinatedExec =
          plan?.name === 'CT_Retake_Execute' ||
          plan?.name === 'T_Split_A' ||
          plan?.name === 'T_Execute_B' ||
          plan?.name === 'CT_Long_Control_311' ||
          plan?.name === 'T_Fake_A_Hit_B';

        const siteTarget = plan?.targetSite ? getBombSiteCenter(mapMeta, plan.targetSite) : targetPos;
        const nearbyBelief = this.findStrongestNearbyBelief(obs, 24);
        const distToTarget = distanceXZ(self.pos, siteTarget);
        const approachingChoke =
          !inOwnSpawn &&
          isCoordinatedExec &&
          CONTESTED_UTILITY_ZONES.has(targetZone) &&
          distToTarget >= 8.5 &&
          distToTarget <= 22.0;
        const beliefInRange =
          nearbyBelief !== null &&
          distanceXZ(self.pos, nearbyBelief.pos) >= 8.5 &&
          distanceXZ(self.pos, nearbyBelief.pos) <= 24.0 &&
          (!inOwnSpawn || distanceXZ(self.pos, nearbyBelief.pos) <= 14.0);

        if (approachingChoke || beliefInRange) {
          const roleBoost =
            isCoordinatedExec && (assignment?.role === 'support' || assignment?.role === 'rotator')
              ? 0.42
              : isCoordinatedExec
                ? 0.18
                : 0;
          const utilProb = clamp(
            0.06 +
              this.profile.team.coordination * 0.2 +
              navSkill * 0.1 +
              (beliefInRange ? 0.15 : 0) +
              roleBoost,
            0.04,
            0.82,
          );
          if (this.rng.chance(utilProb)) {
            const aimTarget = beliefInRange && nearbyBelief ? nearbyBelief.pos : siteTarget;
            const order: UtilityId[] =
              beliefInRange || isCoordinatedExec
                ? ['flash', 'molotov', 'smoke', 'he']
                : ['smoke', 'flash', 'molotov', 'he'];
            for (let k = 0; k < order.length; k++) {
              const started = startFreehand(
                order[k],
                aimTarget,
                false,
                `Freehand ${order[k]} toward ${plan?.name ?? targetZone}`,
                false,
              );
              if (started) return started;
            }
          }
        }
      }
    }

    // Step 7: Safe tactical reload when out of sight, low on ammo, AND behind cover (<3.4m) or >=18m clear of beliefs!
    const closeBelief = this.findStrongestNearbyBelief(obs, 9.0);
    const farBelief = this.findStrongestNearbyBelief(obs, 18.0);
    const reloadRays = obs.localRayDistances;
    const minLateralCoverRay =
      reloadRays && reloadRays.length >= 16
        ? Math.min(reloadRays[3] ?? 99, reloadRays[4] ?? 99, reloadRays[12] ?? 99, reloadRays[13] ?? 99)
        : 99;
    const hasCoverOrClearReload = minLateralCoverRay < 3.4 || !farBelief;
    const oppReloadThresh = self.activeWeapon === 'awp' ? 1 : 7;
    if (
      !isRefragActive &&
      !self.reloading &&
      self.activeSlot === 1 &&
      self.reserve > 0 &&
      self.ammo <= oppReloadThresh &&
      !closeBelief &&
      hasCoverOrClearReload
    ) {
      action.reload = true;
    }

    // Step 10: Opportunistic nearby dropped utility pickup (< 2.8m, if capacity allows).
    if (totalSelfUtility(self) < UTILITY_MAX_TOTAL && obs.visibleDroppedUtilities.length > 0) {
      for (let i = 0; i < obs.visibleDroppedUtilities.length; i++) {
        const drop = obs.visibleDroppedUtilities[i];
        if (
          countSelfUtility(self, drop.kind) < UTILITY_MAX_PER_KIND[drop.kind] &&
          distanceXZ(self.pos, drop.pos) <= 2.8
        ) {
          targetPos = cloneVec3(drop.pos);
          break;
        }
      }
    }

    // Step 11: Fall-back regroup override if recently disengaged from unfavorable fight.
    if (obs.tick < this.fallBackUntilTick) {
      const ally = this.nearestAliveTeammate(obs);
      if (ally && ally.dist > 5.0) {
        targetPos = ally.pos;
        targetZone = ally.zoneId;
      } else {
        this.fallBackUntilTick = -1;
      }
    }

    // Step 12: Staging Discipline, Commander Directives, Sound/Belief Awareness & Zero-Stuck Navigation!
    const isStagingPlan =
      plan?.name === 'CT_Retake_Stage' || plan?.name === 'T_Execute_Stage';
    const urgentTime =
      (obs.gameMode === 'bomb_defusal' &&
        obs.objective.bombStatus === 'planted' &&
        (obs.objective.fuseRemaining ?? 30) < 16) ||
      obs.roundTimeRemaining < 22;

    // Universal 3.5-8.5m buddy trade spacing with hysteresis (ONLY follows a lead buddy closer to objective!)
    if (assignment?.tacticalDirective === 'trade_follow') {
      const ownSpawnZone: ZoneId = self.team === 'T' ? 'T_SPAWN' : 'CT_SPAWN';
      const selfDistToObj = distanceXZ(self.pos, targetPos);
      let leadBuddyPos: Vec3 | null = null;
      let leadBuddyDist = Infinity;
      for (let i = 0; i < obs.teammates.length; i++) {
        const mate = obs.teammates[i];
        if (!mate.alive || mate.zoneId === ownSpawnZone) continue;
        const d = distanceXZ(self.pos, mate.pos);
        const mateCloserToObj = distanceXZ(mate.pos, targetPos) + 1.2 < selfDistToObj;
        if (d >= 3.5 && d <= 14.0 && mateCloserToObj && d < leadBuddyDist) {
          leadBuddyDist = d;
          leadBuddyPos = mate.pos;
        }
      }
      if (!leadBuddyPos || selfDistToObj <= 6.0 || leadBuddyDist < 6.8) {
        this.tradePullActive = false;
      } else if (leadBuddyDist > 9.2) {
        this.tradePullActive = true;
      }
      if (this.tradePullActive && leadBuddyPos && selfDistToObj > 6.0) {
        // Pull tight behind lead buddy (~5.0m) to stay inside the 3.5-8.5m instant-refrag window!
        const dx = self.pos.x - leadBuddyPos.x;
        const dz = self.pos.z - leadBuddyPos.z;
        const len = Math.max(0.1, Math.hypot(dx, dz));
        targetPos = {
          x: leadBuddyPos.x + (dx / len) * 5.0,
          y: leadBuddyPos.y,
          z: leadBuddyPos.z + (dz / len) * 5.0,
        };
      }
    } else {
      this.tradePullActive = false;
    }

    const freshSound = this.findFreshestHostileSound(obs, mapMeta);
    const activeBelief = this.findStrongestNearbyBelief(obs, 26);
    const distToDest = distanceXZ(self.pos, targetPos);

    let activeBehavior = 'navigate_objective';
    let reason = assignment
      ? `${assignment.taskLabel} (${targetZone})`
      : `Advancing to ${targetZone}`;

    if (
      obs.gameMode === 'bomb_defusal' &&
      self.team === 'CT' &&
      obs.objective.bombStatus === 'planted' &&
      assignment?.role === 'defuser' &&
      !isStagingPlan
    ) {
      activeBehavior = 'move_to_defuse';
      reason = `Moving urgently to planted bomb at ${targetZone} (${distToDest.toFixed(1)}m away)`;
    } else if (
      obs.gameMode === 'bomb_defusal' &&
      self.team === 'T' &&
      obs.objective.bombStatus === 'dropped' &&
      assignment?.role === 'carrier'
    ) {
      activeBehavior = 'recover_bomb';
      reason = `Retrieving dropped bomb at ${targetZone} (${distToDest.toFixed(1)}m away)`;
    }

    // Build hazard avoidance volumes for A*: always avoid fires; avoid fresh smokes (<13.5s) unless urgent/flashed/refrag!
    const freshAvoidSmokes =
      !urgentTime && !recentFlashPop && !isRefragActive
        ? obs.visibleSmokes.filter((sm) => this.getSmokeAgeSec(sm.id, obs.simTime) < 13.5)
        : [];
    const navAvoidHazards: NavAvoidHazards | undefined =
      obs.visibleFires.length > 0 || freshAvoidSmokes.length > 0
        ? {
            fires: obs.visibleFires.length > 0 ? obs.visibleFires : undefined,
            smokes: freshAvoidSmokes.length > 0 ? freshAvoidSmokes : undefined,
          }
        : undefined;

    let nextWaypoint: Vec3 | null = null;
    let smokeHoldTarget: Vec3 | null = null;
    const isExactObjectiveApproach =
      activeBehavior === 'recover_bomb' ||
      activeBehavior === 'move_to_defuse' ||
      (self.hasBomb &&
        obs.objective.bombStatus === 'carried' &&
        (targetZone === 'SITE_A' || targetZone === 'SITE_B'));
    const stopRadius = isLineupStandApproach
      ? 0.45
      : isExactObjectiveApproach
        ? 0.55
        : isStagingPlan
          ? 2.2
          : 1.75;

    // `CT_Guard_Dropped_Bomb` Lidar Cover-Hug anchor check:
    // Prevent bots from standing exposed in open roads OR oscillating back out into open roads after hugging cover!
    const isGuardDroppedBomb =
      plan?.name === 'CT_Guard_Dropped_Bomb' && assignment?.watchPos !== undefined;
    const distToGuardAnchor = assignment ? distanceXZ(self.pos, assignment.targetPos) : distToDest;
    const guardRays = obs.localRayDistances;
    let minGuardRayDist = 99;
    if (guardRays && guardRays.length >= 16) {
      for (let r = 0; r < guardRays.length; r++) {
        if (guardRays[r] < minGuardRayDist) minGuardRayDist = guardRays[r];
      }
    }
    let guardAnchorHolding = false;
    if (isGuardDroppedBomb && distToGuardAnchor <= 3.0) {
      if (minGuardRayDist <= 2.2) {
        guardAnchorHolding = true;
        if (minGuardRayDist <= 1.7) {
          this.coverHugActive = false;
        }
      } else if (distToGuardAnchor <= 2.6 || this.coverHugActive) {
        guardAnchorHolding = true;
        this.coverHugActive = true;
      }
    } else {
      this.coverHugActive = false;
    }

    const activelyNavigating = distToDest > stopRadius && (!guardAnchorHolding || isLineupStandApproach);

    // Check if `targetPos` itself lies inside an active FireZone -> pause safely outside at `fire.radius + 2.0m` (`hold_outside_fire`)!
    let blockingTargetFire: TeamStructuredObservation['visibleFires'][number] | null = null;
    if (activelyNavigating && !urgentTime && obs.visibleFires.length > 0) {
      for (let f = 0; f < obs.visibleFires.length; f++) {
        const fire = obs.visibleFires[f];
        if (
          Math.abs(targetPos.y - fire.pos.y) <= FIRE_EVADE_MAX_Y_DIFF &&
          distanceXZ(targetPos, fire.pos) < fire.radius + 1.2 &&
          distanceXZ(self.pos, fire.pos) <= fire.radius + 3.2
        ) {
          blockingTargetFire = fire;
          break;
        }
      }
    }

    if (blockingTargetFire !== null) {
      this.updateZeroStuckRecovery(obs, mapMeta, targetPos, -1, false, action);
      action.moveForward = 0;
      action.moveRight = 0;
      action.walk = false;
      this.navProgressSamples = [];
      activeBehavior = 'hold_outside_fire';
      reason = `Holding safely outside burning ${targetZone} (${distanceXZ(self.pos, blockingTargetFire.pos).toFixed(1)}m from fire) until flames clear`;
    } else if (activelyNavigating) {
      let directLineupClear = false;
      if (isLineupStandApproach && distToDest <= 1.6) {
        const rays = obs.localRayDistances;
        if (!rays || rays.length < 16) {
          directLineupClear = true;
        } else {
          const toStandYaw = desiredYaw(self.pos, targetPos);
          const idx = rayIdxForBearing(toStandYaw, self.yaw, rays.length);
          directLineupClear = (rays[idx] ?? 0) >= distToDest - 0.1;
        }
      }
      const nav =
        (isExactObjectiveApproach && distToDest <= 3.5) || directLineupClear
          ? { waypoint: targetPos, nodeId: -1 }
          : this.getNavigationWaypoint(obs, mapMeta, targetPos, navAvoidHazards);
      nextWaypoint = nav.waypoint;

      // Inferno Smoke-Respect Discipline: NEVER dry-walk blindly through a fresh smoke (<13.5s) unless urgent/flashed/refrag!
      let blockingFreshSmoke: { smoke: TeamStructuredObservation['visibleSmokes'][number]; ageSec: number } | null =
        null;
      if (!urgentTime && !isRefragActive && !self.inSmoke && !recentFlashPop && freshAvoidSmokes.length > 0) {
        for (let sIdx = 0; sIdx < freshAvoidSmokes.length; sIdx++) {
          const sm = freshAvoidSmokes[sIdx];
          const ageSec = this.getSmokeAgeSec(sm.id, obs.simTime);
          if (ageSec >= 13.5) continue;
          const distSelfToSmoke = distanceXZ(self.pos, sm.pos);
          const segDist = segmentDistXZ(self.pos, nav.waypoint, sm.pos);
          const entersSmokeZone =
            segDist < sm.radius + 1.5 &&
            (distSelfToSmoke <= sm.radius + 3.2 || distanceXZ(nav.waypoint, sm.pos) < sm.radius + 1.5);
          if (entersSmokeZone && distSelfToSmoke <= sm.radius + 3.5) {
            blockingFreshSmoke = { smoke: sm, ageSec };
            break;
          }
        }
      }

      if (blockingFreshSmoke !== null) {
        const sm = blockingFreshSmoke.smoke;
        const aggressiveSmokePush =
          assignment?.engagementPosture === 'aggressive' ||
          assignment?.role === 'entry' ||
          assignment?.role === 'support';

        // If carrying a flash as aggressive/entry/support, pop-flash through/over the smoke first before pushing!
        if (
          aggressiveSmokePush &&
          self.flashes > 0 &&
          this.utilityPhase === 'idle' &&
          !self.reloading &&
          !inOwnSpawn &&
          obs.tick >= this.utilityCooldownUntilTick &&
          obs.tick >= this.freehandUtilityCooldownUntilTick
        ) {
          const toSmokeX = sm.pos.x - self.pos.x;
          const toSmokeZ = sm.pos.z - self.pos.z;
          const toSmokeLen = Math.max(0.1, Math.hypot(toSmokeX, toSmokeZ));
          const flashTarget: Vec3 = {
            x: sm.pos.x + (toSmokeX / toSmokeLen) * 2.5,
            y: sm.pos.y,
            z: sm.pos.z + (toSmokeZ / toSmokeLen) * 2.5,
          };
          const flashSol = solveContextualFlashThrow(eyePos, self.pos, self.zoneId, flashTarget, mapMeta);
          if (
            !isFlashStaggerLocked(plan, flashTarget, obs.tick, self.team) &&
            isUtilityTimelyForContact(mapMeta, enemyTeam, 'flash', flashTarget, roundElapsed, false) &&
            isFreehandUtilitySafe(obs, 5, flashTarget, flashSol.yaw, false, flashSol.pitch).safe
          ) {
            this.cancelInfoPeek();
            this.utilitySlot = 5;
            this.utilityTargetPos = cloneVec3(flashTarget);
            this.utilityExplicitYaw = flashSol.yaw;
            this.utilityExplicitPitch = flashSol.pitch;
            this.utilityIsCounterClear = false;
            this.utilityIsDefuseDenial = false;
            this.utilityActiveLineupId = null;
            this.utilityPhase = 'equipping';
            this.utilityTimeoutTick = obs.tick + 56;
            action.equipSlot = 5;
            const turn = this.computeTurnDelta(self.yaw, self.pitch, flashSol.yaw, flashSol.pitch, 'nav');
            action.turnYaw = turn.turnYaw;
            action.turnPitch = turn.turnPitch;
            this.navProgressSamples = [];
            return {
              action: sanitizeAction(action),
              trace: this.buildTrace(
                obs,
                assignment,
                plan,
                'utility_equip',
                targetZone,
                flashTarget,
                `Pop-flashing through fresh smoke (${blockingFreshSmoke.ageSec.toFixed(1)}s) before pushing ${targetZone}`,
              ),
            };
          }
        }

        // Otherwise stop cleanly outside the smoke edge and pre-aim the smoke seam!
        this.updateZeroStuckRecovery(obs, mapMeta, targetPos, -1, false, action);
        action.moveForward = 0;
        action.moveRight = 0;
        action.walk = false;
        this.navProgressSamples = [];
        smokeHoldTarget = sm.pos;
        activeBehavior = 'respect_smoke_hold';
        reason = `Respecting fresh smoke (${blockingFreshSmoke.ageSec.toFixed(1)}s) outside ${targetZone} — pre-aimed on smoke edge`;
      } else {
        const steered = this.computeSteeredMove(obs, nav.waypoint, !urgentTime);
        action.moveForward = steered.moveForward;
        action.moveRight = steered.moveRight;

        // Apply commander tactical directives during approach (clearance-gated so bots never strafe into walls!)
        const strafeRays = obs.localRayDistances;
        if (assignment?.tacticalDirective === 'space_create_wide' && distToDest < 14.0) {
          const side = assignment.directiveSide ?? 1;
          const sideRayDist =
            strafeRays && strafeRays.length >= 16
              ? ((side > 0 ? strafeRays[12] : strafeRays[4]) ?? 0)
              : 99;
          if (sideRayDist >= 2.6) {
            action.moveRight = clamp(action.moveRight + side * 0.45, -1, 1);
          }
          action.walk = false;
          activeBehavior = 'space_create_wide';
        } else if (assignment?.tacticalDirective === 'trade_follow' && distToDest < 14.0) {
          const side = assignment.directiveSide ?? -1;
          const sideRayDist =
            strafeRays && strafeRays.length >= 16
              ? ((side > 0 ? strafeRays[12] : strafeRays[4]) ?? 0)
              : 99;
          const diagRayDist =
            strafeRays && strafeRays.length >= 16
              ? ((side > 0 ? strafeRays[14] : strafeRays[2]) ?? 0)
              : 99;
          if (sideRayDist >= 2.8 && diagRayDist >= 2.2) {
            action.moveRight = clamp(action.moveRight + side * 0.25, -1, 1);
          }
          action.walk = false;
          activeBehavior = 'trade_follow';
        } else if (assignment?.tacticalDirective === 'contact_explode' && !urgentTime && !freshSound && !activeBelief) {
          action.walk = true;
        }

        if (isLineupStandApproach && distToDest <= 1.25) {
          // Precision step onto exact verified lineup standPos (<=0.55m) without overshooting!
          action.walk = true;
        } else if (isStagingPlan && distToDest <= 7.5 && !urgentTime) {
          action.walk = true;
          activeBehavior = 'staging_approach';
          reason = `Quiet-walking into staging angle at ${targetZone} (${distToDest.toFixed(1)}m away) awaiting execute`;
        }

        if (this.updateZeroStuckRecovery(obs, mapMeta, targetPos, nav.nodeId, true, action)) {
          activeBehavior = 'stuck_recovery';
          reason = 'Navigation stalled — blacklisting node for 3.0s & steering along clearest open ray';
        }
      }
    } else {
      this.updateZeroStuckRecovery(obs, mapMeta, targetPos, -1, false, action);
      if (isStagingPlan) {
        activeBehavior = 'staging_hold';
        reason = `Holding staging angle at ${targetZone} pre-aimed on Site ${plan?.targetSite ?? '?'} awaiting execute`;
      } else if (assignment?.tacticalDirective === 'hold_and_bait') {
        activeBehavior = 'hold_and_bait';
        reason = `Holding disciplined crossfire in ${targetZone} (${assignment.taskLabel})`;
      } else {
        activeBehavior = 'hold_angle';
        reason = assignment
          ? `Holding ${targetZone} (${assignment.taskLabel})`
          : `Holding tactical angle in ${targetZone}`;
      }

      // Never Stand in the Open Road — Lidar Cover-Hug Micro-Adjust (`CT_Guard_Dropped_Bomb`):
      // Gently step toward closest lateral/rear wall (60-165 deg relative to watchPos, <=6.5m) until minRayDist <= 1.7m,
      // clamped <= 3.0m from assignment.targetPos and keeping the watchPos ray open (>= 3.2m)!
      if (
        this.coverHugActive &&
        isGuardDroppedBomb &&
        assignment?.watchPos &&
        guardRays &&
        guardRays.length >= 16
      ) {
        const watchYaw = desiredYaw(self.pos, assignment.watchPos);
        const watchRayIdx = rayIdxForBearing(watchYaw, self.yaw, guardRays.length);
        const watchRayDist = guardRays[watchRayIdx] ?? 0;

        if (minGuardRayDist <= 1.7 || distToGuardAnchor >= 2.95 || watchRayDist < 3.2) {
          this.coverHugActive = false;
        } else {
          const minRelRad = (60 * Math.PI) / 180;
          const maxRelRad = (165 * Math.PI) / 180;
          let bestCoverYaw: number | null = null;
          let bestCoverDist = Infinity;

          for (let r = 0; r < guardRays.length; r++) {
            const d = guardRays[r];
            if (d > 6.5 || d < 0.7) continue;
            const rayYaw = wrapAngle(self.yaw + (r / guardRays.length) * 2 * Math.PI);
            const relWatch = Math.abs(wrapAngle(rayYaw - watchYaw));
            if (relWatch < minRelRad || relWatch > maxRelRad) continue;
            const stepPos: Vec3 = {
              x: self.pos.x - Math.sin(rayYaw) * 0.5,
              y: self.pos.y,
              z: self.pos.z - Math.cos(rayYaw) * 0.5,
            };
            if (distanceXZ(stepPos, assignment.targetPos) > 3.0) continue;
            if (d < bestCoverDist) {
              bestCoverDist = d;
              bestCoverYaw = rayYaw;
            }
          }

          if (bestCoverYaw !== null) {
            const hugMove = worldDirToLocalMove(
              -Math.sin(bestCoverYaw),
              -Math.cos(bestCoverYaw),
              self.yaw,
            );
            action.moveForward = clamp(hugMove.moveForward * 0.65, -1, 1);
            action.moveRight = clamp(hugMove.moveRight * 0.65, -1, 1);
            action.walk = true;
            this.navProgressSamples = [];
            activeBehavior = 'hold_and_bait';
            reason = `Lidar cover-hug micro-adjust (${minGuardRayDist.toFixed(1)}m -> <=1.7m) guarding dropped bomb`;
          } else {
            this.coverHugActive = false;
          }
        }
      }
    }

    let expectedThreatPos: Vec3 | null = null;
    let fallbackLookYaw: number | null = null;
    let holdSourceKey = 'fallback';
    let isBackstabSnap = false;
    const hasWatchPosAnchor =
      assignment?.watchPos !== undefined && distanceXZ(self.pos, assignment.targetPos) <= 3.0;

    if (obs.damageIndicator.active) {
      fallbackLookYaw = wrapAngle(self.yaw + obs.damageIndicator.relativeBearing);
      holdSourceKey = 'backstab';
      activeBehavior = 'react_damage';
      reason = 'Taking unseen fire — turning smoothly toward damage indicator bearing';
    } else if (smokeHoldTarget !== null) {
      expectedThreatPos = smokeHoldTarget;
      fallbackLookYaw = desiredYaw(self.pos, smokeHoldTarget);
      holdSourceKey = 'smoke';
    } else if (hasWatchPosAnchor && assignment?.watchPos) {
      // High-priority crossfire pre-aim on `assignment.watchPos` WITH 0.50s latched anti-backstab audio override!
      const backstabSound = this.findBackstabAudioSound(obs, mapMeta, assignment.watchPos);
      if (backstabSound) {
        this.backstabSnapUntilTick = obs.tick + 32;
        this.backstabSnapPos = cloneVec3(backstabSound.estimatedPos);
        expectedThreatPos = this.backstabSnapPos;
        fallbackLookYaw = desiredYaw(self.pos, this.backstabSnapPos);
        holdSourceKey = 'backstab';
        isBackstabSnap = true;
        reason = `Anti-backstab snap: heard ${backstabSound.kind} (${distanceXZ(self.pos, backstabSound.estimatedPos).toFixed(1)}m) behind/beside guard angle`;
      } else if (obs.tick < this.backstabSnapUntilTick && this.backstabSnapPos !== null) {
        expectedThreatPos = this.backstabSnapPos;
        fallbackLookYaw = desiredYaw(self.pos, this.backstabSnapPos);
        holdSourceKey = 'backstab';
        isBackstabSnap = true;
        reason = 'Anti-backstab hold: checking rear/flank audio threat before resuming watchPos';
      } else {
        this.backstabSnapUntilTick = -1;
        this.backstabSnapPos = null;
        expectedThreatPos = assignment.watchPos;
        fallbackLookYaw = desiredYaw(self.pos, assignment.watchPos);
        holdSourceKey = 'watch';
        if ((activeBehavior === 'hold_angle' || activeBehavior === 'hold_and_bait') && !this.coverHugActive) {
          reason =
            plan?.name === 'CT_Guard_Dropped_Bomb'
              ? `Holding dropped-bomb crossfire pre-aimed on watchPos (${assignment.taskLabel})`
              : `Holding ${targetZone} pre-aimed on assigned watchPos (${assignment.taskLabel})`;
        }
      }
    } else if (freshSound) {
      expectedThreatPos = freshSound.estimatedPos;
      fallbackLookYaw = desiredYaw(self.pos, freshSound.estimatedPos);
      holdSourceKey = 'sound';
      const soundDist = distanceXZ(self.pos, freshSound.estimatedPos);
      if (
        !urgentTime &&
        soundDist < 18 &&
        activeBehavior !== 'move_to_defuse' &&
        assignment?.engagementPosture !== 'aggressive'
      ) {
        action.walk = true;
      }
      if (activeBehavior === 'navigate_objective' || activeBehavior === 'hold_angle') {
        activeBehavior = 'investigate_sound';
      }
      reason = `Heard ${freshSound.kind} (${soundDist.toFixed(1)}m, intensity ${freshSound.intensity.toFixed(2)}) — orienting toward sound${action.walk ? ' while quiet-walking' : ''}`;
    } else if (activeBelief) {
      expectedThreatPos = activeBelief.pos;
      fallbackLookYaw = desiredYaw(self.pos, activeBelief.pos);
      holdSourceKey = 'belief';
      const beliefDist = distanceXZ(self.pos, activeBelief.pos);
      if (
        !urgentTime &&
        beliefDist < 16 &&
        activeBehavior !== 'move_to_defuse' &&
        assignment?.engagementPosture !== 'aggressive'
      ) {
        action.walk = true;
      }
      if (activeBehavior === 'hold_angle' || activeBehavior === 'hold_and_bait') {
        reason = `Holding ${targetZone} pre-aimed on ${activeBelief.source} belief in ${activeBelief.zoneId}`;
      } else if (activeBehavior === 'navigate_objective') {
        activeBehavior = 'cautious_advance';
        reason = `Approaching ${targetZone} aware of enemy belief in ${activeBelief.zoneId}${action.walk ? ' (quiet walk)' : ''}`;
      }
    } else if (isStagingPlan && plan?.targetSite && activeBehavior === 'staging_hold') {
      const siteCenter = getBombSiteCenter(mapMeta, plan.targetSite);
      expectedThreatPos = siteCenter;
      fallbackLookYaw = desiredYaw(self.pos, siteCenter);
      holdSourceKey = 'stage';
    } else {
      const approachWatchPos =
        assignment?.watchPos !== undefined && distanceXZ(self.pos, assignment.targetPos) <= 8.0
          ? assignment.watchPos
          : null;
      const sightline =
        !approachWatchPos && navSkill >= 0.45
          ? this.findRelevantSightline(obs, mapMeta, targetZone)
          : null;
      const timingFrontline =
        !approachWatchPos && !sightline
          ? predictEnemyFrontlinePos(mapMeta, enemyTeam, self.pos, roundElapsed)
          : null;
      if (approachWatchPos) {
        expectedThreatPos = approachWatchPos;
        fallbackLookYaw = desiredYaw(self.pos, approachWatchPos);
        holdSourceKey = 'watch';
      } else if (sightline) {
        // SightlineHint.lookPoint already bakes ~1.5m eye height above floor; convert to floor-referenced threatPos.
        expectedThreatPos = {
          x: sightline.lookPoint.x,
          y: sightline.lookPoint.y - 1.5,
          z: sightline.lookPoint.z,
        };
        fallbackLookYaw = desiredYaw(self.pos, sightline.lookPoint);
        holdSourceKey = 'sightline';
        if (activeBehavior === 'hold_angle' || activeBehavior === 'hold_and_bait') {
          reason = `Pre-aiming sightline ${sightline.fromZone} -> ${sightline.toZone}`;
        }
      } else if (timingFrontline) {
        // Pro-CS timing wave pre-aim: orient toward the choke where the enemy speed wave is just arriving!
        expectedThreatPos = timingFrontline;
        fallbackLookYaw = desiredYaw(self.pos, timingFrontline);
        holdSourceKey = 'frontline';
      } else if (nextWaypoint) {
        // Slice the pie around upcoming corners: look ahead to next path node when approaching a corner waypoint.
        const aheadWaypoint =
          distanceXZ(self.pos, nextWaypoint) < 3.5 && this.pathIndex + 1 < this.cachedPath.length
            ? this.cachedPath[this.pathIndex + 1]
            : nextWaypoint;
        expectedThreatPos = aheadWaypoint;
        fallbackLookYaw = desiredYaw(self.pos, aheadWaypoint);
      } else {
        const currentZone = mapMeta.zones.find((z) => z.id === self.zoneId);
        const watchZone = currentZone?.neighbors[0];
        if (watchZone) {
          const watchCenter = findZoneCenter(mapMeta, watchZone);
          expectedThreatPos = watchCenter;
          fallbackLookYaw = desiredYaw(self.pos, watchCenter);
        } else {
          fallbackLookYaw = self.yaw;
        }
      }
    }

    // Pro-CS opening sprint-out discipline: sprint briskly out of safe spawn/routes before enemy arrival wave!
    if (
      obs.gameMode === 'bomb_defusal' &&
      obs.visibleEnemies.length === 0 &&
      roundElapsed + 1.8 < earliestEnemyArrivalSec(mapMeta, enemyTeam, self.pos)
    ) {
      action.walk = false;
    }

    // Pro-CS Cover Jiggle-Peek / Info-Peeking (`info_jiggle_peek`):
    // Periodically shoulder-peek past lateral cover while holding `hold_angle` / `hold_and_bait`
    // to gather visual intel for the IGL and snap right back behind cover!
    // Disabled for T post-plant once fuse < 22s (play the bomb, zero ego-peeking!).
    const earlySafeOpening =
      obs.gameMode === 'bomb_defusal' &&
      roundElapsed < earliestEnemyArrivalSec(mapMeta, enemyTeam, self.pos) - 1.5;
    const tPostPlantPlayBomb =
      obs.gameMode === 'bomb_defusal' &&
      self.team === 'T' &&
      obs.objective.bombStatus === 'planted' &&
      (obs.objective.fuseRemaining ?? 40) < 22.0;
    const peekBlocked =
      self.activeWeapon === 'awp' ||
      obs.damageIndicator.active ||
      isBackstabSnap ||
      this.coverHugActive ||
      isGuardDroppedBomb ||
      isStagingPlan ||
      self.reloading ||
      this.utilityPhase !== 'idle' ||
      self.flashBlindness > 0.25 ||
      earlySafeOpening ||
      tPostPlantPlayBomb ||
      smokeHoldTarget !== null ||
      blockingTargetFire !== null ||
      distToDest > 6.5;

    if (peekBlocked) {
      if (this.infoPeekPhase !== 'idle') {
        this.cancelInfoPeek();
      }
    } else if (this.infoPeekPhase === 'idle') {
      const canTriggerPeek =
        (activeBehavior === 'hold_angle' || activeBehavior === 'hold_and_bait') &&
        obs.visibleEnemies.length === 0 &&
        obs.tick >= this.nextInfoPeekTick;
      if (canTriggerPeek) {
        const peekDir = this.detectInfoPeekCoverDir(obs);
        if (peekDir !== null) {
          this.infoPeekPhase = 'peek_out';
          this.infoPeekTicksLeft = 16;
          this.infoPeekDir = peekDir;
          this.infoPeekSpottedCount = 0;
        }
      }
    }

    if (this.infoPeekPhase !== 'idle') {
      this.navProgressSamples = [];
      action.moveForward = 0;
      action.walk = false;
      activeBehavior = 'info_jiggle_peek';

      if (this.infoPeekPhase === 'peek_out') {
        action.moveRight = this.infoPeekDir * 0.95;
        reason = `Jiggle-peeking ${this.infoPeekDir > 0 ? 'right' : 'left'} past cover seam in ${targetZone} for visual intel`;
        this.infoPeekTicksLeft--;
        if (this.infoPeekTicksLeft <= 0) {
          this.infoPeekPhase = 'snap_back';
          this.infoPeekTicksLeft = 18;
        }
      } else {
        action.moveRight = -this.infoPeekDir * 0.95;
        reason =
          this.infoPeekSpottedCount > 0
            ? `Info-peek spotted ${this.infoPeekSpottedCount} enemies — snapping back behind cover & alerting IGL`
            : `Snapping back behind cover after info-peek in ${targetZone}`;
        this.infoPeekTicksLeft--;
        if (this.infoPeekTicksLeft <= 0) {
          this.cancelInfoPeek();
          this.scheduleNextInfoPeek(obs.tick);
        }
      }
    }

    if (fallbackLookYaw !== null) {
      if (obs.damageIndicator.active || isBackstabSnap) {
        const preAim = obs.damageIndicator.active
          ? (() => {
              this.clearHoldAimLock();
              return computeCornerSeamPreAim(
                obs,
                mapMeta,
                expectedThreatPos,
                fallbackLookYaw,
                aimSkill,
              );
            })()
          : this.resolveHoldPreAim(
              obs,
              mapMeta,
              expectedThreatPos,
              fallbackLookYaw,
              aimSkill,
              'backstab',
            );
        const turn = this.computeTurnDelta(self.yaw, self.pitch, preAim.yaw, preAim.pitch, 'combat');
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
        this.navSmoothYaw = preAim.yaw;
        this.navSmoothPitch = preAim.pitch;
      } else {
        // Silky-smooth walking & rock-steady holding crosshair placement:
        // - While actively navigating, refresh discrete 16-ray seam target only every 14 ticks (~0.22s)
        //   with continuity hysteresis (`prevLockedYaw`), keep pitch calm (+/-0.09 unless elevated belief),
        //   and pass through an exponential low-pass filter (alphaYaw=0.14, alphaPitch=0.10).
        // - While holding still, use world-space `resolveHoldPreAim` latch (breaks 64Hz body-relative ray
        //   feedback loops & symmetric corridor flipping -> rock-steady pro-CS angle holding!).
        const isMovingNow = activelyNavigating && smokeHoldTarget === null && blockingTargetFire === null;
        let rawYaw: number;
        let rawPitch: number;

        if (isMovingNow) {
          this.clearHoldAimLock();
          const baseShifted =
            this.cachedNavBaseYaw === null ||
            Math.abs(wrapAngle(fallbackLookYaw - this.cachedNavBaseYaw)) > 0.35;
          if (this.cachedNavSeamYaw === null || obs.tick >= this.nextNavSeamTick || baseShifted) {
            const preAim = computeCornerSeamPreAim(
              obs,
              mapMeta,
              expectedThreatPos,
              fallbackLookYaw,
              aimSkill,
              this.cachedNavSeamYaw,
            );
            const hasElevatedBelief =
              activeBelief !== null && Math.abs(activeBelief.pos.y - self.pos.y) > 0.6;
            this.cachedNavSeamYaw = preAim.yaw;
            this.cachedNavSeamPitch = hasElevatedBelief
              ? preAim.pitch
              : clamp(preAim.pitch, -0.09, 0.09);
            this.cachedNavBaseYaw = fallbackLookYaw;
            this.nextNavSeamTick = obs.tick + 14;
          }
          rawYaw = this.cachedNavSeamYaw;
          rawPitch = this.cachedNavSeamPitch;
        } else {
          const preAim = this.resolveHoldPreAim(
            obs,
            mapMeta,
            expectedThreatPos,
            fallbackLookYaw,
            aimSkill,
            holdSourceKey,
          );
          rawYaw = preAim.yaw;
          rawPitch = preAim.pitch;
          this.cachedNavSeamYaw = rawYaw;
          this.cachedNavSeamPitch = rawPitch;
          this.cachedNavBaseYaw = fallbackLookYaw;
        }

        if (this.navSmoothYaw === null || this.navSmoothPitch === null) {
          this.navSmoothYaw = self.yaw;
          this.navSmoothPitch = self.pitch;
        }
        const alphaYaw = isMovingNow ? 0.14 : 0.22;
        const alphaPitch = isMovingNow ? 0.1 : 0.16;
        this.navSmoothYaw = wrapAngle(
          this.navSmoothYaw + wrapAngle(rawYaw - this.navSmoothYaw) * alphaYaw,
        );
        this.navSmoothPitch = this.navSmoothPitch + (rawPitch - this.navSmoothPitch) * alphaPitch;

        const turn = this.computeTurnDelta(
          self.yaw,
          self.pitch,
          this.navSmoothYaw,
          this.navSmoothPitch,
          'nav',
        );
        action.turnYaw = turn.turnYaw;
        action.turnPitch = turn.turnPitch;
      }
    } else {
      this.decayAimVelocity();
    }

    // Pro-CS AWP Scoping Discipline in Step 12:
    // - Unscope when fast-rotating/sprinting (> 4.5m) or long-distance `contact_explode` walks so AWP never crawls at 2.2 m/s!
    // - Open scope reliably whenever holding ANY sightline angle (`hold_angle`, `hold_and_bait`,
    //   `staging_hold`, `respect_smoke_hold`, `hold_outside_fire`, `react_damage`, stationary `investigate_sound`)
    //   or creeping the final <= 4.5m onto a holding spot facing an open sightline (`frontRay >= 6.5m`)!
    if (self.activeWeapon === 'awp') {
      const frontRay = obs.localRayDistances && obs.localRayDistances.length >= 16
        ? (obs.localRayDistances[0] ?? 12)
        : 12;
      const isStationaryHold =
        activeBehavior === 'hold_angle' ||
        activeBehavior === 'hold_and_bait' ||
        activeBehavior === 'staging_hold' ||
        activeBehavior === 'respect_smoke_hold' ||
        activeBehavior === 'hold_outside_fire' ||
        activeBehavior === 'react_damage' ||
        (activeBehavior === 'investigate_sound' && (!activelyNavigating || distToDest <= 4.5));
      const isScopedCreepIntoAngle =
        (activeBehavior === 'cautious_advance' ||
          activeBehavior === 'staging_approach' ||
          activeBehavior === 'navigate_objective') &&
        distToDest <= 4.5 &&
        frontRay >= 6.5;

      if (
        activeBehavior === 'info_jiggle_peek' ||
        activeBehavior === 'stuck_recovery' ||
        (activelyNavigating && distToDest > 4.5 && !isStationaryHold && !isScopedCreepIntoAngle)
      ) {
        this.applyAwpScopeDiscipline(obs, action, false);
      } else if (isStationaryHold || isScopedCreepIntoAngle) {
        this.applyAwpScopeDiscipline(obs, action, true);
      }
    }

    return {
      action: sanitizeAction(action),
      trace: this.buildTrace(obs, assignment, plan, activeBehavior, targetZone, targetPos, reason),
    };
  }
}
