import {
  TICK_RATE,
  UTILITY_MAX_PER_KIND,
  UTILITY_MAX_TOTAL,
  type FlashCallout,
  type MapMetadata,
  type RoleAssignment,
  type TacticalDirective,
  type TacticalRole,
  type Team,
  type TeamAssessment,
  type TeamController,
  type TeamControllerSnapshot,
  type TeamEvent,
  type TeamPlan,
  type TeamProfile,
  type TeamStructuredObservation,
  type UtilityId,
  type UtilityLineup,
  type UtilityReservation,
  type Vec3,
  type ZoneId,
} from '@sandbox/sim-core';
import { AiRng, hashSeed } from '../rng.js';
import { cloneVec3, distanceXZ, findZoneCenter } from '../nav/astar.js';
import {
  estimateSitePresence,
  zoneToSector,
  type MapSector,
  type OwnUtilityFootprint,
  type SitePresenceEstimate,
  type VisualContactMemory,
} from './sitePresence.js';
import {
  canEnemyPhysicallyBeAt,
  earliestEnemyArrivalSec,
  getRoundElapsedSeconds as getTimingRoundElapsed,
  isLikelyAllySoundTrail,
} from './timingModel.js';

const ALL_ZONES: readonly ZoneId[] = [
  'T_SPAWN',
  'CT_SPAWN',
  'T_MID',
  'MID',
  'CT_MID',
  'A_DOORS',
  'A_LONG',
  'A_SHORT',
  'SITE_A',
  'B_TUNNEL',
  'SITE_B',
];

const A_SIDE_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'A_DOORS',
  'A_LONG',
  'A_SHORT',
  'SITE_A',
]);

const B_SIDE_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>(['B_TUNNEL', 'SITE_B']);

const T_ANTI_AWP_LONG_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'A_LONG',
  'MID',
  'CT_MID',
  'SITE_A',
]);

const CT_ANTI_AWP_LONG_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'MID',
  'A_LONG',
  'T_MID',
]);

const CT_ANTI_AWP_AFFECTED_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'A_LONG',
  'MID',
  'CT_MID',
  'SITE_A',
]);

const CONTESTABLE_ZONES: readonly ZoneId[] = [
  'A_DOORS',
  'A_LONG',
  'A_SHORT',
  'SITE_A',
  'T_MID',
  'MID',
  'CT_MID',
  'B_TUNNEL',
  'SITE_B',
];

const EFFECTIVE_RUN_SPEED = 4.2; // conservative m/s accounting for corners & ramps
const TWO_PI = Math.PI * 2;

const DROPPED_BOMB_FLANK_TABLE: Record<
  ZoneId,
  { flanks: readonly [ZoneId, ZoneId]; secondary: ZoneId }
> = {
  A_LONG: { flanks: ['A_SHORT', 'CT_MID'], secondary: 'SITE_A' },
  A_DOORS: { flanks: ['A_SHORT', 'CT_MID'], secondary: 'SITE_A' },
  A_SHORT: { flanks: ['A_LONG', 'CT_MID'], secondary: 'SITE_A' },
  SITE_A: { flanks: ['A_LONG', 'CT_MID'], secondary: 'SITE_A' },
  B_TUNNEL: { flanks: ['CT_MID', 'MID'], secondary: 'SITE_B' },
  SITE_B: { flanks: ['CT_MID', 'MID'], secondary: 'SITE_B' },
  MID: { flanks: ['A_SHORT', 'B_TUNNEL'], secondary: 'CT_MID' },
  T_MID: { flanks: ['A_SHORT', 'B_TUNNEL'], secondary: 'CT_MID' },
  T_SPAWN: { flanks: ['A_SHORT', 'B_TUNNEL'], secondary: 'CT_MID' },
  CT_MID: { flanks: ['MID', 'A_SHORT'], secondary: 'B_TUNNEL' },
  CT_SPAWN: { flanks: ['MID', 'A_SHORT'], secondary: 'B_TUNNEL' },
};

interface MemoryRecord {
  key: string;
  kind: TeamEvent['kind'];
  zoneId: ZoneId;
  pos?: Vec3;
  targetId?: number;
  reporterId: number;
  observedTick: number;
  observedSimTime: number;
  availableSimTime: number;
  confidence: number;
}

interface PlanSlot {
  role: TacticalRole;
  zone: ZoneId;
  taskLabel: string;
  preferSiteCenter?: boolean;
  edgeToward?: Vec3;
  exactPos?: Vec3;
  watchPos?: Vec3;
  minSpacing?: number;
  directive?: TacticalDirective;
  posture?: 'aggressive' | 'balanced' | 'preserve_life';
}

interface LaneIntelSummary {
  threat: number;
  distinctEnemies: number;
  bombSpotted: boolean;
  recentlyCleared: boolean;
}

interface PendingBackup {
  agentId: number;
  pos: Vec3;
  zoneId: ZoneId;
  expiresAtSimTime: number;
}

interface TrackedEnemySighting {
  pos: Vec3;
  distance: number;
  observerId: number;
  lastTick: number;
  wasShotAt: boolean;
}

interface LoneEnemyPinpoint {
  pos: Vec3;
  zoneId: ZoneId;
  source: string;
  isDefuseStart: boolean;
  isDirectVision: boolean;
}

interface KnownEnemyAwp {
  enemyId: number;
  zoneId: ZoneId;
  pos: Vec3;
  simTime: number;
}

interface ActiveInfoPunish {
  targetEnemyId: number;
  sector: MapSector;
  zoneId: ZoneId;
  pos: Vec3;
  startedAtSimTime: number;
  expiresAtSimTime: number;
  lastSeenSimTime: number;
}

interface ActiveHeavyPushDefense {
  sector: MapSector;
  count: number;
  observedAtSimTime: number;
}

interface SpottedDroppedBomb {
  pos: Vec3;
  zoneId: ZoneId;
  lastConfirmedSimTime: number;
  lastConfirmedTick: number;
  reporterId: number;
}

type CtRetakePattern = 'split_pincer' | 'three_prong_surround' | 'fast_group_flash';

interface CoverGuardCandidate {
  pos: Vec3;
  zoneId: ZoneId;
  isCover: boolean;
  isTactical: boolean;
  baseScore: number;
  dist: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= TWO_PI;
  while (a < -Math.PI) a += TWO_PI;
  return a;
}

function angleDiff(from: number, to: number): number {
  return normalizeAngle(to - from);
}

function yawToTargetXZ(from: Readonly<Vec3>, to: Readonly<Vec3>): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

function segmentIntersectsCircleXZ(
  a: Readonly<Vec3>,
  b: Readonly<Vec3>,
  c: Readonly<Vec3>,
  radius: number,
): boolean {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq <= 1e-6) {
    return distanceXZ(a, c) <= radius;
  }
  const t = clamp(((c.x - a.x) * abx + (c.z - a.z) * abz) / abLenSq, 0, 1);
  const closestX = a.x + abx * t;
  const closestZ = a.z + abz * t;
  return Math.hypot(closestX - c.x, closestZ - c.z) <= radius;
}

function sampleLocalRayAtYaw(
  selfYaw: number,
  localRayDistances: readonly number[],
  targetYaw: number,
): number {
  const n = localRayDistances.length;
  if (n === 0) return 0;
  let rel = (targetYaw - selfYaw) % TWO_PI;
  if (rel < 0) rel += TWO_PI;
  const idx = Math.round((rel / TWO_PI) * n) % n;
  return localRayDistances[idx] ?? 0;
}

function getConnectedZones(mapMeta: MapMetadata, zoneId: ZoneId): Set<ZoneId> {
  const connected = new Set<ZoneId>([zoneId]);
  if (mapMeta.navNodes.length === 0) return connected;
  const byId = new Map<number, (typeof mapMeta.navNodes)[number]>();
  for (let i = 0; i < mapMeta.navNodes.length; i++) {
    byId.set(mapMeta.navNodes[i].id, mapMeta.navNodes[i]);
  }
  for (let i = 0; i < mapMeta.navNodes.length; i++) {
    const n = mapMeta.navNodes[i];
    if (n.zoneId !== zoneId) continue;
    for (let k = 0; k < n.neighbors.length; k++) {
      const nb = byId.get(n.neighbors[k]);
      if (nb) connected.add(nb.zoneId);
    }
  }
  return connected;
}

function minDistToZoneEdgeXZ(mapMeta: MapMetadata, zoneId: ZoneId, pos: Readonly<Vec3>): number {
  const zDef = mapMeta.zones.find((z) => z.id === zoneId);
  if (!zDef) return 5.0;
  return Math.min(
    Math.abs(pos.x - zDef.min.x),
    Math.abs(zDef.max.x - pos.x),
    Math.abs(pos.z - zDef.min.z),
    Math.abs(zDef.max.z - pos.z),
  );
}

/**
 * Selects cover-prioritized crossfire guard positions around a spotted dropped C4.
 * Strictly avoids standing on top of the bomb (< 5.0m) or exposed open-road mid-lane nodes,
 * prefers CT-safe side (`p.z <= bombPos.z + 3.5`), elevation, `isCover` / `tacticalPoints`,
 * wall/edge proximity, and 65°-135° angular separation between Guard #1 and Guard #2!
 */
function pickDroppedBombCrossfirePositions(
  mapMeta: MapMetadata,
  bombPos: Vec3,
  bombZone: ZoneId,
  count: number,
): Array<{ pos: Vec3; zoneId: ZoneId; isCover: boolean; isTactical: boolean }> {
  const connectedZones = getConnectedZones(mapMeta, bombZone);

  const buildCandidates = (minDist: number, maxDist: number): CoverGuardCandidate[] => {
    const raw: CoverGuardCandidate[] = [];

    const addCandidate = (
      pos: Vec3,
      zoneId: ZoneId,
      isCover: boolean,
      isTactical: boolean,
    ): void => {
      const dist = distanceXZ(pos, bombPos);
      if (dist < minDist || dist > maxDist) return;
      // Merge near-duplicate points (<= 1.2m) while preserving combined cover/tactical tags
      for (let i = 0; i < raw.length; i++) {
        if (distanceXZ(raw[i].pos, pos) <= 1.2) {
          if (isCover) raw[i].isCover = true;
          if (isTactical) raw[i].isTactical = true;
          return;
        }
      }
      raw.push({ pos: cloneVec3(pos), zoneId, isCover, isTactical, baseScore: 0, dist });
    };

    for (let i = 0; i < mapMeta.navNodes.length; i++) {
      const n = mapMeta.navNodes[i];
      addCandidate(n.pos, n.zoneId, Boolean(n.isCover), false);
    }
    for (let z = 0; z < mapMeta.zones.length; z++) {
      const zone = mapMeta.zones[z];
      for (let t = 0; t < zone.tacticalPoints.length; t++) {
        addCandidate(zone.tacticalPoints[t], zone.id, false, true);
      }
    }

    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      let score = 0;
      if (c.isCover) score += 45;
      if (c.isTactical) score += 28;

      // CT-safe side (North / -Z relative to bomb so Ts from South/+Z cannot easily backstab)
      if (c.pos.z <= bombPos.z + 3.5) {
        score += 22;
      } else if (c.pos.z > bombPos.z + 5.5) {
        score -= 25;
      }

      // Elevation advantage
      if (c.pos.y >= bombPos.y + 0.4) {
        score += 12;
      }

      // Wall/edge cover proximity vs exposed open road penalty
      const edgeDist = minDistToZoneEdgeXZ(mapMeta, c.zoneId, c.pos);
      if (edgeDist <= 3.5) {
        score += 10;
      } else if (!c.isCover && !c.isTactical) {
        score -= 20;
      }

      // Direct navGraph corridor connectivity (prefer real sightline lanes over wall-separated zones)
      if (connectedZones.has(c.zoneId)) {
        score += 18;
      } else {
        score -= 18;
      }

      // Ideal hold distance 8.5-13.5m (never right on top of the bomb)
      score -= Math.abs(c.dist - 10.5) * 1.6;
      if (c.dist < 7.0) score -= 6;

      c.baseScore = score;
    }

    // Prefer connected-zone candidates whenever enough exist so we never pick behind solid walls
    const connectedPool = raw.filter((c) => connectedZones.has(c.zoneId));
    return connectedPool.length >= Math.max(2, count) ? connectedPool : raw;
  };

  let pool = buildCandidates(5.5, 16.5);
  if (pool.length < count) {
    pool = buildCandidates(5.0, 22.0);
  }

  const picked: CoverGuardCandidate[] = [];
  const compareCandidates = (a: CoverGuardCandidate, b: CoverGuardCandidate, sa: number, sb: number): number => {
    if (Math.abs(sb - sa) > 1e-6) return sb - sa;
    if (Math.abs(a.dist - b.dist) > 1e-6) return a.dist - b.dist;
    if (Math.abs(a.pos.x - b.pos.x) > 1e-6) return a.pos.x - b.pos.x;
    return a.pos.z - b.pos.z;
  };

  // Guard #1: highest base cover/positioning score
  if (pool.length > 0 && count >= 1) {
    let best = pool[0];
    for (let i = 1; i < pool.length; i++) {
      if (compareCandidates(pool[i], best, pool[i].baseScore, best.baseScore) < 0) {
        best = pool[i];
      }
    }
    picked.push(best);
  }

  // Guard #2 (and #3 if needed): maximize baseScore + crossfire angular separation [65°, 135°]
  while (picked.length < count && pool.length > picked.length) {
    const g1 = picked[0];
    const b1 = Math.atan2(g1.pos.x - bombPos.x, g1.pos.z - bombPos.z);

    const selectNext = (minDistBetweenGuards: number): CoverGuardCandidate | null => {
      let best: CoverGuardCandidate | null = null;
      let bestTotal = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i];
        let tooClose = false;
        for (let p = 0; p < picked.length; p++) {
          if (distanceXZ(c.pos, picked[p].pos) < minDistBetweenGuards) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;

        const bc = Math.atan2(c.pos.x - bombPos.x, c.pos.z - bombPos.z);
        const sep = Math.abs(angleDiff(b1, bc));
        let angBonus = 0;
        if (sep >= 1.13 && sep <= 2.36) {
          // Ideal 65°-135° crossfire angle!
          angBonus = 40;
        } else if (sep < 0.7) {
          // Stacked angle (<40°): terrible crossfire!
          angBonus = -45;
        } else if (sep > 2.705) {
          // Dead-opposite (>155°): risk of shooting/flashing into teammate's face!
          angBonus = -25;
        } else {
          angBonus = 8;
        }
        const total = c.baseScore + angBonus;
        if (best === null || compareCandidates(c, best, total, bestTotal) < 0) {
          best = c;
          bestTotal = total;
        }
      }
      return best;
    };

    const next = selectNext(5.0) ?? selectNext(3.2);
    if (!next) break;
    picked.push(next);
  }

  // Emergency fallback for ultra-minimal mock maps with zero navNodes/tacticalPoints in range
  const fallbackOffsets: Array<[number, number]> = [
    [-7.0, -7.0],
    [7.0, -7.0],
    [0.0, -9.5],
  ];
  while (picked.length < count) {
    const [ox, oz] = fallbackOffsets[picked.length % fallbackOffsets.length];
    const p: Vec3 = { x: bombPos.x + ox, y: bombPos.y, z: bombPos.z + oz };
    picked.push({
      pos: p,
      zoneId: resolveZoneAtPos(mapMeta, p),
      isCover: false,
      isTactical: false,
      baseScore: 0,
      dist: distanceXZ(p, bombPos),
    });
  }

  return picked.map((p) => ({
    pos: cloneVec3(p.pos),
    zoneId: p.zoneId,
    isCover: p.isCover,
    isTactical: p.isTactical,
  }));
}

/**
 * Picks the strongest cover / tacticalPoint guard spot inside `zoneId` for an anti-flank or
 * deep-choke CT defender, avoiding exposed open road and already-used teammate spots.
 */
function pickZoneCoverGuardPos(
  mapMeta: MapMetadata,
  zoneId: ZoneId,
  usedPositions: readonly Vec3[],
  options: { preferCtSide?: boolean; biasToward?: Vec3; minSpacing?: number } = {},
): Vec3 {
  const minSpacing = options.minSpacing ?? 4.5;
  const preferCtSide = options.preferCtSide ?? true;
  const zDef = mapMeta.zones.find((z) => z.id === zoneId);
  const zCenter = zDef ? zDef.center : findZoneCenter(mapMeta, zoneId);

  const cands: Array<{ pos: Vec3; isCover: boolean; isTactical: boolean; score: number }> = [];
  const add = (pos: Vec3, isCover: boolean, isTactical: boolean): void => {
    for (let i = 0; i < cands.length; i++) {
      if (distanceXZ(cands[i].pos, pos) <= 1.2) {
        if (isCover) cands[i].isCover = true;
        if (isTactical) cands[i].isTactical = true;
        return;
      }
    }
    cands.push({ pos: cloneVec3(pos), isCover, isTactical, score: 0 });
  };

  for (let i = 0; i < mapMeta.navNodes.length; i++) {
    const n = mapMeta.navNodes[i];
    if (n.zoneId === zoneId) add(n.pos, Boolean(n.isCover), false);
  }
  if (zDef) {
    for (let i = 0; i < zDef.tacticalPoints.length; i++) {
      add(zDef.tacticalPoints[i], false, true);
    }
  }
  if (cands.length === 0) {
    return pickSpreadZonePos(mapMeta, zoneId, usedPositions, 0, {
      edgeToward: options.biasToward,
      minSpacing,
    });
  }

  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    let score = 0;
    if (c.isCover) score += 45;
    if (c.isTactical) score += 28;
    if (preferCtSide) {
      if (c.pos.z <= zCenter.z + 2.5) score += 18;
      else if (c.pos.z > zCenter.z + 5.0) score -= 18;
    }
    const edgeDist = minDistToZoneEdgeXZ(mapMeta, zoneId, c.pos);
    if (edgeDist <= 3.5) score += 10;
    else if (!c.isCover && !c.isTactical) score -= 20;
    if (options.biasToward) {
      score -= distanceXZ(c.pos, options.biasToward) * 0.45;
    }
    const sep = minDistanceToUsed(c.pos, usedPositions);
    if (sep < minSpacing) {
      score -= (minSpacing - sep) * 18;
    }
    c.score = score;
  }

  cands.sort(
    (a, b) =>
      b.score - a.score ||
      a.pos.x - b.pos.x ||
      a.pos.z - b.pos.z,
  );
  return cloneVec3(cands[0].pos);
}

/**
 * Computes the threat approach choke point that an anti-flank CT inside `flankZone`
 * should pre-aim (`watchPos`) to catch Ts wrapping behind the bomb guards.
 */
function getFlankApproachWatchPos(
  mapMeta: MapMetadata,
  flankZone: ZoneId,
  guardPos: Vec3,
  bombZone: ZoneId,
  bombPos: Vec3,
): Vec3 {
  if (flankZone === 'A_SHORT') {
    const zDef = mapMeta.zones.find((z) => z.id === 'A_SHORT');
    if (zDef) {
      return {
        x: zDef.center.x,
        y: zDef.center.y,
        z: Math.min(zDef.max.z - 2.0, zDef.center.z + 10.0),
      };
    }
    return findZoneCenter(mapMeta, 'MID');
  }
  if (flankZone === 'CT_MID') {
    const midCenter = findZoneCenter(mapMeta, 'MID');
    if (distanceXZ(midCenter, bombPos) > 4.0) {
      return midCenter;
    }
    const zDef = mapMeta.zones.find((z) => z.id === 'CT_MID');
    if (zDef) {
      return { x: zDef.center.x, y: zDef.center.y, z: zDef.max.z - 1.0 };
    }
    return midCenter;
  }
  if (flankZone === 'MID') {
    return findZoneCenter(mapMeta, 'T_MID');
  }
  if (flankZone === 'A_LONG') {
    return findZoneCenter(mapMeta, 'A_DOORS');
  }
  if (flankZone === 'B_TUNNEL') {
    const zDef = mapMeta.zones.find((z) => z.id === 'B_TUNNEL');
    if (zDef) {
      return { x: zDef.center.x, y: zDef.center.y, z: Math.min(zDef.max.z - 2.0, zDef.center.z + 7.0) };
    }
    return findZoneCenter(mapMeta, 'T_SPAWN');
  }
  if (flankZone === 'SITE_A') {
    if (A_SIDE_ZONES.has(bombZone) && distanceXZ(guardPos, bombPos) <= 22.0) {
      return cloneVec3(bombPos);
    }
    return findZoneCenter(mapMeta, 'A_LONG');
  }
  if (flankZone === 'SITE_B') {
    if (B_SIDE_ZONES.has(bombZone) && distanceXZ(guardPos, bombPos) <= 22.0) {
      return cloneVec3(bombPos);
    }
    return findZoneCenter(mapMeta, 'B_TUNNEL');
  }
  return cloneVec3(bombPos);
}

function countAgentUtility(obs: TeamStructuredObservation, kind: UtilityId): number {
  const s = obs.self;
  if (kind === 'smoke') return s.smokes;
  if (kind === 'flash') return s.flashes;
  if (kind === 'molotov') return s.molotovs;
  return s.hes;
}

function countTotalUtility(obs: TeamStructuredObservation): number {
  const s = obs.self;
  return s.smokes + s.flashes + s.molotovs + s.hes;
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
  let bestZone: ZoneId = 'MID';
  let bestDist = Infinity;
  for (let i = 0; i < mapMeta.zones.length; i++) {
    const z = mapMeta.zones[i];
    const d = distanceXZ(pos, z.center);
    if (d < bestDist) {
      bestDist = d;
      bestZone = z.id;
    }
  }
  return bestZone;
}

function getBombSiteCenter(mapMeta: MapMetadata, site: 'A' | 'B'): Vec3 {
  const def = mapMeta.bombSites.find((s) => s.id === site);
  if (def) return cloneVec3(def.center);
  return findZoneCenter(mapMeta, site === 'A' ? 'SITE_A' : 'SITE_B');
}

/**
 * Returns the walkable tactical point or navNode inside `prongZone` closest to `siteCenter`,
 * representing the physical choke/doorway mouth through which a retake prong enters the site.
 */
function getProngExitPos(mapMeta: MapMetadata, prongZone: ZoneId, siteCenter: Vec3): Vec3 {
  let bestPos: Vec3 | null = null;
  let bestDist = Infinity;

  const zone = mapMeta.zones.find((z) => z.id === prongZone);
  if (zone) {
    for (let i = 0; i < zone.tacticalPoints.length; i++) {
      const tp = zone.tacticalPoints[i];
      const d = distanceXZ(tp, siteCenter);
      if (d < bestDist) {
        bestDist = d;
        bestPos = tp;
      }
    }
  }
  for (let i = 0; i < mapMeta.navNodes.length; i++) {
    const n = mapMeta.navNodes[i];
    if (n.zoneId !== prongZone) continue;
    const d = distanceXZ(n.pos, siteCenter);
    if (d < bestDist) {
      bestDist = d;
      bestPos = n.pos;
    }
  }
  return bestPos ? cloneVec3(bestPos) : findZoneCenter(mapMeta, prongZone);
}

function collectZoneCandidates(
  mapMeta: MapMetadata,
  zoneId: ZoneId,
  preferSiteCenter: boolean,
): Vec3[] {
  const candidates: Vec3[] = [];
  if (preferSiteCenter && (zoneId === 'SITE_A' || zoneId === 'SITE_B')) {
    candidates.push(getBombSiteCenter(mapMeta, zoneId === 'SITE_A' ? 'A' : 'B'));
  }

  const zone = mapMeta.zones.find((z) => z.id === zoneId);
  if (zone) {
    for (let i = 0; i < zone.tacticalPoints.length; i++) {
      candidates.push(cloneVec3(zone.tacticalPoints[i]));
    }
  }

  const zoneNodes = mapMeta.navNodes.filter((n) => n.zoneId === zoneId);
  for (let i = 0; i < zoneNodes.length; i++) {
    if (zoneNodes[i].isCover) candidates.push(cloneVec3(zoneNodes[i].pos));
  }
  for (let i = 0; i < zoneNodes.length; i++) {
    if (!zoneNodes[i].isCover) candidates.push(cloneVec3(zoneNodes[i].pos));
  }

  if (candidates.length === 0) {
    candidates.push(findZoneCenter(mapMeta, zoneId));
  }
  return candidates;
}

function minDistanceToUsed(pos: Vec3, usedPositions: readonly Vec3[]): number {
  if (usedPositions.length === 0) return Infinity;
  let minD = Infinity;
  for (let i = 0; i < usedPositions.length; i++) {
    const d = distanceXZ(pos, usedPositions[i]);
    if (d < minD) minD = d;
  }
  return minD;
}

/**
 * Picks a deterministic walkable post-plant defender position strictly within `maxRadius`
 * of `anchorPos` (and within `siteMaxRadius` of `siteCenter`), preferring `preferredZone`
 * or points biased toward `biasToward` (e.g., B-Tunnel mouth, inside B-Doors, A-Short top, A-Long ramp top).
 */
function pickTightPostPlantPos(
  mapMeta: MapMetadata,
  anchorPos: Vec3,
  siteCenter: Vec3,
  siteZone: ZoneId,
  preferredZone: ZoneId,
  usedPositions: readonly Vec3[],
  options: {
    biasToward?: Vec3;
    maxRadius?: number;
    siteMaxRadius?: number;
    minSpacing?: number;
    slotIndex?: number;
  } = {},
): Vec3 {
  const maxRadius = options.maxRadius ?? 15.0;
  const siteMaxRadius = options.siteMaxRadius ?? 15.5;
  const minSpacing = options.minSpacing ?? 3.0;
  const biasToward = options.biasToward ?? findZoneCenter(mapMeta, preferredZone);

  const inRadius = (p: Vec3): boolean =>
    distanceXZ(p, anchorPos) <= maxRadius && distanceXZ(p, siteCenter) <= siteMaxRadius;

  const preferredCandidates: Vec3[] = [];
  const nearbyCandidates: Vec3[] = [];

  const prefZoneDef = mapMeta.zones.find((z) => z.id === preferredZone);
  if (prefZoneDef) {
    for (let i = 0; i < prefZoneDef.tacticalPoints.length; i++) {
      const tp = prefZoneDef.tacticalPoints[i];
      if (inRadius(tp)) preferredCandidates.push(cloneVec3(tp));
    }
  }
  const siteZoneDef = mapMeta.zones.find((z) => z.id === siteZone);
  if (siteZoneDef) {
    for (let i = 0; i < siteZoneDef.tacticalPoints.length; i++) {
      const tp = siteZoneDef.tacticalPoints[i];
      if (inRadius(tp)) {
        if (preferredZone === siteZone) {
          preferredCandidates.push(cloneVec3(tp));
        } else {
          nearbyCandidates.push(cloneVec3(tp));
        }
      }
    }
  }

  for (let i = 0; i < mapMeta.navNodes.length; i++) {
    const n = mapMeta.navNodes[i];
    if (!inRadius(n.pos)) continue;
    if (n.zoneId === preferredZone) {
      preferredCandidates.push(cloneVec3(n.pos));
    } else if (n.zoneId === siteZone || preferredZone !== siteZone) {
      nearbyCandidates.push(cloneVec3(n.pos));
    }
  }

  const pickFromPool = (pool: Vec3[]): Vec3 | null => {
    if (pool.length === 0) return null;
    if (options.biasToward || preferredZone !== siteZone) {
      pool.sort((a, b) => distanceXZ(a, biasToward) - distanceXZ(b, biasToward));
    } else if ((options.slotIndex ?? 0) > 0 && pool.length > 1) {
      const shift = (options.slotIndex ?? 0) % pool.length;
      const rotated = pool.slice(shift).concat(pool.slice(0, shift));
      pool.length = 0;
      pool.push(...rotated);
    }
    for (let i = 0; i < pool.length; i++) {
      if (minDistanceToUsed(pool[i], usedPositions) >= minSpacing) {
        return cloneVec3(pool[i]);
      }
    }
    return null;
  };

  const fromPref = pickFromPool(preferredCandidates);
  if (fromPref) return fromPref;

  const fromNearby = pickFromPool(nearbyCandidates);
  if (fromNearby) return fromNearby;

  const allPool = preferredCandidates.concat(nearbyCandidates);
  if (allPool.length > 0) {
    let best = allPool[0];
    let bestSep = minDistanceToUsed(best, usedPositions);
    for (let i = 1; i < allPool.length; i++) {
      const sep = minDistanceToUsed(allPool[i], usedPositions);
      if (sep > bestSep + 1e-6) {
        bestSep = sep;
        best = allPool[i];
      }
    }
    return cloneVec3(best);
  }

  // Fallback for sparse mock maps: deterministic tight crossfire ring strictly <= 10m of anchorPos
  const ringOffsets: Array<[number, number]> = [
    [4.2, -3.5],
    [-4.2, -3.5],
    [4.0, 3.8],
    [-4.0, 3.8],
    [0.0, -5.2],
  ];
  const [ox, oz] = ringOffsets[(options.slotIndex ?? 0) % ringOffsets.length];
  let px = anchorPos.x + ox;
  let pz = anchorPos.z + oz;
  if (siteZoneDef) {
    px = clamp(px, siteZoneDef.min.x + 1.5, siteZoneDef.max.x - 1.5);
    pz = clamp(pz, siteZoneDef.min.z + 1.5, siteZoneDef.max.z - 1.5);
  }
  return { x: px, y: anchorPos.y, z: pz };
}

function pickSpreadZonePos(
  mapMeta: MapMetadata,
  zoneId: ZoneId,
  usedPositions: readonly Vec3[],
  slotIndex: number,
  options: {
    preferSiteCenter?: boolean;
    edgeToward?: Vec3;
    minSpacing?: number;
  } = {},
): Vec3 {
  const minSpacing = options.minSpacing ?? 2.8;
  const candidates = collectZoneCandidates(mapMeta, zoneId, Boolean(options.preferSiteCenter));

  if (options.edgeToward) {
    const toward = options.edgeToward;
    candidates.sort((a, b) => distanceXZ(a, toward) - distanceXZ(b, toward));
  } else if (slotIndex > 0 && candidates.length > 1 && !options.preferSiteCenter) {
    const shift = slotIndex % candidates.length;
    const rotated = candidates.slice(shift).concat(candidates.slice(0, shift));
    candidates.length = 0;
    candidates.push(...rotated);
  }

  for (let i = 0; i < candidates.length; i++) {
    if (minDistanceToUsed(candidates[i], usedPositions) >= minSpacing) {
      return cloneVec3(candidates[i]);
    }
  }

  let best = candidates[0];
  let bestSep = minDistanceToUsed(best, usedPositions);
  for (let i = 1; i < candidates.length; i++) {
    const sep = minDistanceToUsed(candidates[i], usedPositions);
    if (sep > bestSep + 1e-6) {
      bestSep = sep;
      best = candidates[i];
    }
  }

  if (bestSep < minSpacing) {
    const zone = mapMeta.zones.find((z) => z.id === zoneId);
    if (zone) {
      const spanX = zone.max.x - zone.min.x;
      const spanZ = zone.max.z - zone.min.z;
      if (spanX >= 5 || spanZ >= 5) {
        const marginX = Math.min(2.0, spanX * 0.15);
        const marginZ = Math.min(2.0, spanZ * 0.15);
        const offsets: Array<[number, number]> = [
          [3.4, 0],
          [-3.4, 0],
          [0, 3.4],
          [0, -3.4],
          [3.0, 3.0],
          [-3.0, -3.0],
          [3.0, -3.0],
          [-3.0, 3.0],
        ];
        for (let i = 0; i < offsets.length; i++) {
          const [ox, oz] = offsets[(i + slotIndex) % offsets.length];
          const probe: Vec3 = {
            x: clamp(best.x + ox, zone.min.x + marginX, zone.max.x - marginX),
            y: best.y,
            z: clamp(best.z + oz, zone.min.z + marginZ, zone.max.z - marginZ),
          };
          const sep = minDistanceToUsed(probe, usedPositions);
          if (sep > bestSep + 0.25) {
            bestSep = sep;
            best = probe;
            if (bestSep >= minSpacing) break;
          }
        }
      }
    }
  }

  return cloneVec3(best);
}

function getNeighborZone(mapMeta: MapMetadata, zoneId: ZoneId, fallback: ZoneId): ZoneId {
  const z = mapMeta.zones.find((item) => item.id === zoneId);
  if (!z || z.neighbors.length === 0) return fallback;
  const preferred = z.neighbors.find((n) => n !== 'CT_SPAWN' && n !== 'T_SPAWN');
  return preferred ?? z.neighbors[0];
}

function stripIglTag(text: string): string {
  return text.replace(/\s*·?\s*\[IGL [^\]]+\]$/u, '').trim();
}

function stripDropTag(text: string): string {
  return text.replace(/\s*\(drop [^)]+\)$/u, '').trim();
}

function stripInfoReadTag(text: string): string {
  return text.replace(/\s*\[Info-read: [^\]]+\]/gu, '').trim();
}

export class V0TeamController implements TeamController {
  readonly team: Team;
  private _profile: TeamProfile;
  private mapMeta: MapMetadata;
  private rng: AiRng;
  private baseSeed: number;

  // Explicit persistent IGL identity (dead IGL continues commanding from comms)
  private iglAgentId: number | null = null;
  private iglAlive = true;

  // Cross-round T tendency memory (persists across rounds within a match; cleared on reset)
  private roundAttackHistory: Array<'A' | 'B'> = [];
  private currentRoundObservedAttackSite: 'A' | 'B' | null = null;

  // Shared team memory, 4-channel presence estimator & utility footprints
  private memory = new Map<string, MemoryRecord>();
  private reportCooldownByKey = new Map<string, number>();
  private lastAllyAlive = new Map<number, { alive: boolean; zoneId: ZoneId; pos: Vec3 }>();
  private lastAllyUtilCounts = new Map<
    number,
    { smoke: number; flash: number; molotov: number; he: number }
  >();
  private zoneClearedAtSimTime = new Map<ZoneId, number>();
  private ownUtilityFootprints: OwnUtilityFootprint[] = [];
  private inferredEliminatedEnemyIds = new Set<number>();
  private prevSpottedEnemies = new Map<number, TrackedEnemySighting>();
  private prevAllyAmmo = new Map<number, number>();
  private allyLastFiredTick = new Map<number, number>();
  private loneEnemyPinpoint: LoneEnemyPinpoint | null = null;
  private knownEnemyAwp: KnownEnemyAwp | null = null;
  private ownAwpAgentIds = new Set<number>();
  private activeInfoPunish: ActiveInfoPunish | null = null;
  private activeHeavyPushDefense: ActiveHeavyPushDefense | null = null;
  private spottedDroppedBomb: SpottedDroppedBomb | null = null;
  private lastSectorNonSingleCueSimTime: Record<MapSector, number> = {
    A: -999,
    MID: -999,
    B: -999,
  };
  private currentPresence: SitePresenceEstimate = {
    estA: 0,
    estMid: 0,
    estB: 0,
    visualA: 0,
    visualMid: 0,
    visualB: 0,
    cueCountA: 0,
    cueCountMid: 0,
    cueCountB: 0,
    weakestSite: 'A',
    summary: 'Est[A:0.0 M:0.0 B:0.0]',
  };

  // Commander utility reservations, barrier sync, flash callouts, and backup requests
  private reservations: UtilityReservation[] = [];
  private reservationsDirty = false;
  private executeSyncReady = true;
  private executeSyncStartSimTime = -1;
  private activeFlashCallouts: FlashCallout[] = [];
  private nextFlashCalloutId = 0;
  private pendingBackup: PendingBackup | null = null;
  private recentUtilityDropToAgent = new Map<number, number>();
  private smokeFirstSeenSimTime = new Map<number, number>();
  private inFlightOwnSmokes: Array<{ pos: Vec3; simTime: number; zoneId: ZoneId }> = [];
  private resmokeChokeZones = new Set<ZoneId>();
  private lastCtChokeSignature = '';

  // Entry style & clock-crunch state
  private inTimeCrunch = false;
  private currentEntryStyle: 'lineup_execute' | 'space_create' | 'contact_explode' | 'methodical_clear' =
    'methodical_clear';
  private currentDirectiveSide: -1 | 1 = 1;

  private lastRound = -1;
  private lastTick = -1;
  private lastPhase = '';
  private lastIngestedRound = -1;
  private lastIngestedTick = -1;
  private lastEvaluatedRound = -1;
  private lastEvaluatedTick = -1;
  private memoryDirty = true;

  private roundStartSimTime: number | null = null;
  private roundStartRemaining = 115;
  private lastThreatSimTimeA = 0;
  private lastThreatSimTimeB = 0;
  private lastPlanEvalSimTime = -999;
  private lastRoleAssignSimTime = -999;

  // Multi-stage tactical timers & CT multi-prong retake state
  private retakeStageStartSimTime = -1;
  private currentRetakePattern: CtRetakePattern = 'split_pincer';
  private currentRetakeSite: 'A' | 'B' | null = null;
  private retakeProngByAgent = new Map<number, ZoneId>();
  private retakeProngReached = new Set<number>();
  private tExecuteStageStartSimTime = -1;
  private tFakeStartSimTime = -1;
  private tDefaultCommitDelaySec = 15;
  private lastTdmRegroupSwitchSimTime = -999;
  private lastAliveAlliesCount = 5;

  private lastAssignedPlanKey = '';
  private lastAssignedAliveSignature = '';
  private lastMandatorySignature = '';

  private currentAssessment: TeamAssessment;
  private currentPlan: TeamPlan;
  private currentAssignments: RoleAssignment[] = [];
  private assignmentsByAgent = new Map<number, RoleAssignment>();

  constructor(team: Team, profile: TeamProfile, mapMeta: MapMetadata, seed: number) {
    this.team = team;
    this._profile = {
      ...profile,
      side: team,
      decision: { ...profile.decision },
      team: { ...profile.team },
      individual: { ...profile.individual },
    };
    this.mapMeta = mapMeta;
    this.baseSeed = seed >>> 0;
    this.rng = new AiRng(hashSeed(this.baseSeed, team === 'CT' ? 11 : 22));

    this.currentAssessment = {
      tick: 0,
      aliveAllies: 0,
      estimatedAliveEnemies: 0,
      zoneThreat: {},
      primaryThreatZone: null,
      bombStatusSummary: 'Initializing · Est[A:0.0 M:0.0 B:0.0] · [IGL alive]',
      timePressure: 0,
    };

    this.currentPlan = {
      id: 'init',
      name: team === 'CT' ? 'CT_Default_212' : 'T_Default_Control',
      targetSite: null,
      objectiveSummary: 'Awaiting round start',
      selectedAtTick: 0,
      reason: 'Initial default stance before first observation [IGL alive]',
      replanCount: 0,
      reservations: [],
      executeSyncReady: true,
      activeFlashCallouts: [],
    };
  }

  get profile(): TeamProfile {
    return this._profile;
  }

  getIglAgentId(): number | null {
    return this.iglAgentId;
  }

  isIglAlive(): boolean {
    return this.iglAlive;
  }

  getSitePresence(): SitePresenceEstimate {
    return { ...this.currentPresence };
  }

  getKnownEnemyAwp(): KnownEnemyAwp | null {
    return this.knownEnemyAwp
      ? { ...this.knownEnemyAwp, pos: cloneVec3(this.knownEnemyAwp.pos) }
      : null;
  }

  getSpottedDroppedBomb(): SpottedDroppedBomb | null {
    return this.spottedDroppedBomb
      ? { ...this.spottedDroppedBomb, pos: cloneVec3(this.spottedDroppedBomb.pos) }
      : null;
  }

  getRetakePattern(): CtRetakePattern {
    return this.currentRetakePattern;
  }

  getRetakeProngs(): ReadonlyMap<number, ZoneId> {
    return new Map(this.retakeProngByAgent);
  }

  private getFreshEnemyAwp(simTime: number): KnownEnemyAwp | null {
    if (!this.knownEnemyAwp) return null;
    if (simTime - this.knownEnemyAwp.simTime > 12.0) return null;
    return this.knownEnemyAwp;
  }

  /**
   * Optional legal public-killfeed hook (e.g., if match HUD reports a confirmed kill).
   * Never required — V0TeamController also infers open-LOS eliminations legally from observations.
   */
  recordEnemyEliminated(enemyId: number): void {
    this.inferredEliminatedEnemyIds.add(enemyId);
    if (this.knownEnemyAwp?.enemyId === enemyId) {
      this.knownEnemyAwp = null;
      this.reservationsDirty = true;
    }
    if (this.activeInfoPunish?.targetEnemyId === enemyId) {
      this.activeInfoPunish = null;
      this.reservationsDirty = true;
    }
    this.memoryDirty = true;
  }

  private getIglTag(): string {
    return this.iglAlive ? '[IGL alive]' : '[IGL dead · calling from comms]';
  }

  private withIglTag(text: string): string {
    return `${stripIglTag(text)} ${this.getIglTag()}`;
  }

  setProfile(profile: TeamProfile): void {
    this._profile = {
      ...profile,
      side: this.team,
      decision: { ...profile.decision },
      team: { ...profile.team },
      individual: { ...profile.individual },
    };
  }

  reset(seed: number, mapMeta: MapMetadata): void {
    this.baseSeed = seed >>> 0;
    this.mapMeta = mapMeta;
    this.rng = new AiRng(hashSeed(this.baseSeed, this.team === 'CT' ? 11 : 22));
    this.iglAgentId = null;
    this.iglAlive = true;
    this.roundAttackHistory = [];
    this.currentRoundObservedAttackSite = null;
    this.memory.clear();
    this.reportCooldownByKey.clear();
    this.lastAllyAlive.clear();
    this.lastAllyUtilCounts.clear();
    this.zoneClearedAtSimTime.clear();
    this.ownUtilityFootprints = [];
    this.inferredEliminatedEnemyIds.clear();
    this.prevSpottedEnemies.clear();
    this.prevAllyAmmo.clear();
    this.allyLastFiredTick.clear();
    this.loneEnemyPinpoint = null;
    this.knownEnemyAwp = null;
    this.ownAwpAgentIds.clear();
    this.activeInfoPunish = null;
    this.activeHeavyPushDefense = null;
    this.spottedDroppedBomb = null;
    this.lastSectorNonSingleCueSimTime = { A: -999, MID: -999, B: -999 };
    this.reservations = [];
    this.reservationsDirty = false;
    this.executeSyncReady = true;
    this.executeSyncStartSimTime = -1;
    this.activeFlashCallouts = [];
    this.nextFlashCalloutId = 0;
    this.pendingBackup = null;
    this.recentUtilityDropToAgent.clear();
    this.smokeFirstSeenSimTime.clear();
    this.inFlightOwnSmokes = [];
    this.resmokeChokeZones.clear();
    this.lastCtChokeSignature = '';
    this.inTimeCrunch = false;
    this.currentEntryStyle = 'methodical_clear';
    this.currentDirectiveSide = 1;
    this.lastRound = -1;
    this.lastTick = -1;
    this.lastPhase = '';
    this.lastIngestedRound = -1;
    this.lastIngestedTick = -1;
    this.lastEvaluatedRound = -1;
    this.lastEvaluatedTick = -1;
    this.memoryDirty = true;
    this.roundStartSimTime = null;
    this.roundStartRemaining = 115;
    this.lastThreatSimTimeA = 0;
    this.lastThreatSimTimeB = 0;
    this.lastPlanEvalSimTime = -999;
    this.lastRoleAssignSimTime = -999;
    this.retakeStageStartSimTime = -1;
    this.currentRetakePattern = 'split_pincer';
    this.currentRetakeSite = null;
    this.retakeProngByAgent.clear();
    this.retakeProngReached.clear();
    this.tExecuteStageStartSimTime = -1;
    this.tFakeStartSimTime = -1;
    this.tDefaultCommitDelaySec = 15;
    this.lastTdmRegroupSwitchSimTime = -999;
    this.lastAliveAlliesCount = 5;
    this.lastAssignedPlanKey = '';
    this.lastAssignedAliveSignature = '';
    this.lastMandatorySignature = '';
    this.currentAssignments = [];
    this.assignmentsByAgent.clear();

    this.currentPresence = {
      estA: 0,
      estMid: 0,
      estB: 0,
      visualA: 0,
      visualMid: 0,
      visualB: 0,
      cueCountA: 0,
      cueCountMid: 0,
      cueCountB: 0,
      weakestSite: 'A',
      summary: 'Est[A:0.0 M:0.0 B:0.0]',
    };
    this.currentAssessment = {
      tick: 0,
      aliveAllies: 0,
      estimatedAliveEnemies: 0,
      zoneThreat: {},
      primaryThreatZone: null,
      bombStatusSummary: 'Reset · Est[A:0.0 M:0.0 B:0.0] · [IGL alive]',
      timePressure: 0,
    };
    this.currentPlan = {
      id: 'init',
      name: this.team === 'CT' ? 'CT_Default_212' : 'T_Default_Control',
      targetSite: null,
      objectiveSummary: 'Awaiting round start',
      selectedAtTick: 0,
      reason: 'Controller reset [IGL alive]',
      replanCount: 0,
      reservations: [],
      executeSyncReady: true,
      activeFlashCallouts: [],
    };
  }

  private resetForNewRound(round: number, simTime: number, roundTimeRemaining: number): void {
    if (this.currentRoundObservedAttackSite !== null) {
      this.roundAttackHistory.push(this.currentRoundObservedAttackSite);
      if (this.roundAttackHistory.length > 8) {
        this.roundAttackHistory.shift();
      }
    }
    this.currentRoundObservedAttackSite = null;

    this.memory.clear();
    this.reportCooldownByKey.clear();
    this.lastAllyAlive.clear();
    this.lastAllyUtilCounts.clear();
    this.zoneClearedAtSimTime.clear();
    this.ownUtilityFootprints = [];
    this.inferredEliminatedEnemyIds.clear();
    this.prevSpottedEnemies.clear();
    this.prevAllyAmmo.clear();
    this.allyLastFiredTick.clear();
    this.loneEnemyPinpoint = null;
    this.knownEnemyAwp = null;
    this.ownAwpAgentIds.clear();
    this.activeInfoPunish = null;
    this.activeHeavyPushDefense = null;
    this.spottedDroppedBomb = null;
    this.lastSectorNonSingleCueSimTime = { A: -999, MID: -999, B: -999 };
    this.reservations = [];
    this.reservationsDirty = false;
    this.executeSyncReady = true;
    this.executeSyncStartSimTime = -1;
    this.activeFlashCallouts = [];
    this.pendingBackup = null;
    this.recentUtilityDropToAgent.clear();
    this.smokeFirstSeenSimTime.clear();
    this.inFlightOwnSmokes = [];
    this.resmokeChokeZones.clear();
    this.lastCtChokeSignature = '';
    this.inTimeCrunch = false;
    this.lastPhase = '';
    this.lastIngestedRound = -1;
    this.lastIngestedTick = -1;
    this.lastEvaluatedRound = -1;
    this.lastEvaluatedTick = -1;
    this.memoryDirty = true;

    this.roundStartSimTime = simTime;
    this.roundStartRemaining = Math.max(roundTimeRemaining, 30);
    this.lastThreatSimTimeA = simTime;
    this.lastThreatSimTimeB = simTime;
    this.lastPlanEvalSimTime = -999;
    this.lastRoleAssignSimTime = -999;
    this.retakeStageStartSimTime = -1;
    this.currentRetakePattern = 'split_pincer';
    this.currentRetakeSite = null;
    this.retakeProngByAgent.clear();
    this.retakeProngReached.clear();
    this.tExecuteStageStartSimTime = -1;
    this.tFakeStartSimTime = -1;
    // Strict opening cap <= 26s (default probe 11..21s)
    this.tDefaultCommitDelaySec = clamp(this.rng.range(11, 21), 10, 26);
    this.lastTdmRegroupSwitchSimTime = -999;
    this.lastAliveAlliesCount = 5;

    this.lastAssignedPlanKey = '';
    this.lastAssignedAliveSignature = '';
    this.lastMandatorySignature = '';
    this.currentAssignments = [];
    this.assignmentsByAgent.clear();

    this.iglAlive = true;
    this.currentPlan = {
      id: `round_${round}_pending`,
      name: this.team === 'CT' ? 'CT_Default_212' : 'T_Default_Control',
      targetSite: null,
      objectiveSummary: 'Selecting opening plan',
      selectedAtTick: 0,
      reason: `Round ${round} start ${this.getIglTag()}`,
      replanCount: 0,
      reservations: [],
      executeSyncReady: true,
      activeFlashCallouts: [],
    };
  }

  private filterOwnTeam(observations: TeamStructuredObservation[]): TeamStructuredObservation[] {
    const own: TeamStructuredObservation[] = [];
    for (let i = 0; i < observations.length; i++) {
      const obs = observations[i];
      if (obs.self.team === this.team) {
        own.push(obs);
      }
    }
    own.sort((a, b) => a.self.id - b.self.id);
    return own;
  }

  private updateIglStatus(ownObs: TeamStructuredObservation[]): void {
    if (ownObs.length === 0) return;

    if (this.iglAgentId === null) {
      let minId = ownObs[0].self.id;
      for (let i = 0; i < ownObs.length; i++) {
        if (ownObs[i].self.id < minId) minId = ownObs[i].self.id;
        for (let t = 0; t < ownObs[i].teammates.length; t++) {
          const mid = ownObs[i].teammates[t].id;
          if (mid < minId) minId = mid;
        }
      }
      this.iglAgentId = minId;
    }

    let resolvedAlive: boolean | null = null;
    for (let i = 0; i < ownObs.length; i++) {
      if (ownObs[i].self.id === this.iglAgentId) {
        resolvedAlive = ownObs[i].self.alive;
        break;
      }
    }
    if (resolvedAlive === null) {
      for (let i = 0; i < ownObs.length; i++) {
        const mate = ownObs[i].teammates.find((m) => m.id === this.iglAgentId);
        if (mate) {
          resolvedAlive = mate.alive;
          break;
        }
      }
    }
    const nextIglAlive = resolvedAlive ?? false;
    if (nextIglAlive !== this.iglAlive) {
      this.iglAlive = nextIglAlive;
      this.currentPlan = {
        ...this.currentPlan,
        reason: this.withIglTag(this.currentPlan.reason),
      };
    }
  }

  private maybeDetectRoundReset(ownObs: TeamStructuredObservation[]): void {
    if (ownObs.length === 0) return;
    const ref = ownObs[0];
    if (this.roundStartSimTime === null) {
      this.roundStartSimTime = ref.simTime;
      this.roundStartRemaining = Math.max(ref.roundTimeRemaining, 30);
      this.lastThreatSimTimeA = ref.simTime;
      this.lastThreatSimTimeB = ref.simTime;
      this.tDefaultCommitDelaySec = clamp(this.rng.range(11, 21), 10, 26);
    }
    if (this.lastRound !== -1 && (ref.round !== this.lastRound || ref.tick < this.lastTick)) {
      this.resetForNewRound(ref.round, ref.simTime, ref.roundTimeRemaining);
    }
    // Snap exact round duration and start simTime when entering 'live' phase (handles freezetime & custom round lengths!)
    if (ref.phase === 'live' && this.lastPhase !== 'live') {
      this.roundStartSimTime = ref.simTime;
      this.roundStartRemaining = Math.max(ref.roundTimeRemaining, 30);
    } else if (ref.phase === 'live' && ref.roundTimeRemaining > this.roundStartRemaining) {
      this.roundStartRemaining = ref.roundTimeRemaining;
    }
    this.lastRound = ref.round;
    this.lastTick = ref.tick;
    this.lastPhase = ref.phase;
    this.updateIglStatus(ownObs);
  }

  private getRoundElapsedSeconds(ref: TeamStructuredObservation): number {
    const fromClock = this.roundStartSimTime !== null ? Math.max(0, ref.simTime - this.roundStartSimTime) : 0;
    const fromRemaining = Math.max(0, this.roundStartRemaining - ref.roundTimeRemaining);
    return Math.max(fromClock, fromRemaining);
  }

  private getEffectiveTimingElapsed(ref: TeamStructuredObservation): number {
    if (ref.gameMode !== 'bomb_defusal' || ref.objective.bombStatus === 'planted') {
      return 999;
    }
    const fromTiming = getTimingRoundElapsed(ref, this.roundStartRemaining);
    const fromClock =
      this.roundStartSimTime !== null ? Math.max(0, ref.simTime - this.roundStartSimTime) : 0;
    return Math.max(fromTiming, fromClock);
  }

  private getLineupsForGroup(group: string): UtilityLineup[] {
    const all = this.mapMeta.lineups;
    if (!all || all.length === 0) return [];
    return all.filter((l) => l.side === this.team && l.executeGroup === group);
  }

  private buildReservationsForPlan(planName: string, targetSite: 'A' | 'B' | null): UtilityReservation[] {
    const res: UtilityReservation[] = [];
    const addLineupGroup = (group: string) => {
      const lineups = this.getLineupsForGroup(group);
      for (let i = 0; i < lineups.length; i++) {
        const l = lineups[i];
        res.push({
          utility: l.utility,
          assignedAgentId: null,
          purpose: l.purpose,
          targetZone: l.targetZone,
          lineupId: l.id,
          fulfilled: false,
        });
      }
    };

    if (this.team === 'T') {
      if (planName === 'T_Execute_B' || (planName === 'T_Execute_Stage' && targetSite === 'B')) {
        addLineupGroup('T_Execute_B');
      } else if (planName === 'T_Split_A' || (planName === 'T_Execute_Stage' && targetSite === 'A')) {
        addLineupGroup('T_Split_A');
      } else if (planName === 'T_Default_Control') {
        addLineupGroup('T_Mid_Control');
        res.push({
          utility: 'smoke',
          assignedAgentId: null,
          purpose: 'upcoming_execute',
          targetZone: 'SITE_A',
          fulfilled: false,
        });
        res.push({
          utility: 'molotov',
          assignedAgentId: null,
          purpose: 'upcoming_execute',
          targetZone: 'SITE_B',
          fulfilled: false,
        });
      } else if (planName === 'T_PostPlant_Crossfire') {
        addLineupGroup(targetSite === 'B' ? 'T_PostPlant_B' : 'T_PostPlant_A');
      } else if (planName === 'T_Fake_A_Hit_B') {
        const aLineups = this.getLineupsForGroup('T_Split_A');
        const fakeSmoke = aLineups.find((l) => l.utility === 'smoke');
        const fakeFlash = aLineups.find((l) => l.utility === 'flash');
        res.push({
          utility: 'smoke',
          assignedAgentId: null,
          purpose: 'fake_utility',
          targetZone: fakeSmoke?.targetZone ?? 'SITE_A',
          lineupId: fakeSmoke?.id,
          fulfilled: false,
        });
        res.push({
          utility: 'flash',
          assignedAgentId: null,
          purpose: 'fake_utility',
          targetZone: fakeFlash?.targetZone ?? 'A_LONG',
          lineupId: fakeFlash?.id,
          fulfilled: false,
        });
      } else if (planName === 'T_Fake_B_Hit_A') {
        const bLineups = this.getLineupsForGroup('T_Execute_B');
        const fakeSmoke = bLineups.find((l) => l.utility === 'smoke');
        const fakeFlash = bLineups.find((l) => l.utility === 'flash');
        res.push({
          utility: 'smoke',
          assignedAgentId: null,
          purpose: 'fake_utility',
          targetZone: fakeSmoke?.targetZone ?? 'SITE_B',
          lineupId: fakeSmoke?.id,
          fulfilled: false,
        });
        res.push({
          utility: 'flash',
          assignedAgentId: null,
          purpose: 'fake_utility',
          targetZone: fakeFlash?.targetZone ?? 'B_TUNNEL',
          lineupId: fakeFlash?.id,
          fulfilled: false,
        });
      }
    } else {
      if (planName === 'CT_Retake_Stage' || planName === 'CT_Retake_Execute') {
        addLineupGroup(targetSite === 'B' ? 'CT_Retake_B' : 'CT_Retake_A');
        res.push({
          utility: 'smoke',
          assignedAgentId: null,
          purpose: 'defuse_smoke',
          targetZone: targetSite === 'B' ? 'SITE_B' : 'SITE_A',
          fulfilled: false,
        });
      } else if (planName === 'CT_Guard_Dropped_Bomb') {
        res.push({
          utility: 'molotov',
          assignedAgentId: null,
          purpose: 'deny_dropped_bomb',
          targetZone:
            this.spottedDroppedBomb?.zoneId ??
            (targetSite === 'B' ? 'SITE_B' : targetSite === 'A' ? 'SITE_A' : 'MID'),
          fulfilled: false,
        });
      } else if (
        planName === 'CT_Default_212' ||
        planName === 'CT_Long_Control_311' ||
        planName === 'CT_Soft_Rotate_A' ||
        planName === 'CT_Soft_Rotate_B' ||
        planName === 'CT_Hard_Rotate_A' ||
        planName === 'CT_Hard_Rotate_B' ||
        planName === 'CT_Stack_A_Read' ||
        planName === 'CT_Stack_B_Read'
      ) {
        addLineupGroup('CT_Hold_B');
        addLineupGroup('CT_Hold_A');
      }
    }

    // Anti-AWP Smoke Reservation: ensure at least one smoke targets a spotted enemy AWP sightline zone.
    if (
      this.team === 'T' &&
      this.knownEnemyAwp !== null &&
      T_ANTI_AWP_LONG_ZONES.has(this.knownEnemyAwp.zoneId) &&
      planName !== 'T_PostPlant_Crossfire' &&
      planName !== 'T_Advantage_LockCrossfire' &&
      planName !== 'T_Advantage_Sync_Collapse'
    ) {
      this.appendAntiAwpSmokeReservation(res, this.knownEnemyAwp.zoneId);
    }

    return res;
  }

  private appendAntiAwpSmokeReservation(res: UtilityReservation[], awpZone: ZoneId): boolean {
    const alreadyCovered = res.some(
      (r) => !r.fulfilled && r.utility === 'smoke' && r.targetZone === awpZone,
    );
    if (alreadyCovered) return false;
    const matchingLineup = this.mapMeta.lineups?.find(
      (l) =>
        l.side === 'T' &&
        l.utility === 'smoke' &&
        (l.targetZone === awpZone ||
          (awpZone === 'CT_MID' && l.targetZone === 'MID') ||
          (awpZone === 'A_LONG' && l.targetZone === 'SITE_A')),
    );
    res.push({
      utility: 'smoke',
      assignedAgentId: null,
      purpose: 'isolate_choke',
      targetZone: awpZone,
      lineupId: matchingLineup?.id,
      fulfilled: false,
    });
    return true;
  }

  private ensureAntiAwpSmokeReservation(simTime: number): void {
    if (this.team !== 'T') return;
    const freshAwp = this.getFreshEnemyAwp(simTime);
    if (!freshAwp || !T_ANTI_AWP_LONG_ZONES.has(freshAwp.zoneId)) return;
    if (this.appendAntiAwpSmokeReservation(this.reservations, freshAwp.zoneId)) {
      this.reservationsDirty = true;
      this.syncPlanAttachments();
    }
  }

  private isCtDefensiveHoldPlan(planName: string): boolean {
    return (
      planName === 'CT_Default_212' ||
      planName === 'CT_Long_Control_311' ||
      planName === 'CT_Soft_Rotate_A' ||
      planName === 'CT_Soft_Rotate_B' ||
      planName === 'CT_Hard_Rotate_A' ||
      planName === 'CT_Hard_Rotate_B' ||
      planName === 'CT_Stack_A_Read' ||
      planName === 'CT_Stack_B_Read'
    );
  }

  private hasInFlightOwnSmokeNear(pos: Vec3, simTime: number, radius = 5.5): boolean {
    for (let i = 0; i < this.inFlightOwnSmokes.length; i++) {
      const s = this.inFlightOwnSmokes[i];
      if (simTime - s.simTime > 5.0) continue;
      if (distanceXZ(s.pos, pos) <= radius) return true;
    }
    return false;
  }

  private syncVisibleSmokes(ownObs: TeamStructuredObservation[], simTime: number): void {
    const visibleIds = new Set<number>();
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive) continue;
      for (let sm = 0; sm < o.visibleSmokes.length; sm++) {
        const smoke = o.visibleSmokes[sm];
        visibleIds.add(smoke.id);
        if (!this.smokeFirstSeenSimTime.has(smoke.id)) {
          this.smokeFirstSeenSimTime.set(smoke.id, simTime);
        }
      }
    }
    for (const smokeId of this.smokeFirstSeenSimTime.keys()) {
      if (!visibleIds.has(smokeId)) {
        this.smokeFirstSeenSimTime.delete(smokeId);
      }
    }
  }

  private getChokeSmokeState(
    ownObs: TeamStructuredObservation[],
    chokePos: Vec3,
    simTime: number,
    radius = 5.5,
  ): { hasActiveSmoke: boolean; freshestSmokeAge: number } {
    let hasActiveSmoke = false;
    let freshestSmokeAge = Infinity;
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive) continue;
      for (let s = 0; s < o.visibleSmokes.length; s++) {
        const sm = o.visibleSmokes[s];
        if (distanceXZ(sm.pos, chokePos) > radius) continue;
        hasActiveSmoke = true;
        const firstSeen = this.smokeFirstSeenSimTime.get(sm.id) ?? simTime;
        const age = Math.max(0, simTime - firstSeen);
        if (age < freshestSmokeAge) {
          freshestSmokeAge = age;
        }
      }
    }
    return { hasActiveSmoke, freshestSmokeAge };
  }

  /**
   * Inferno-Style Layered Choke Re-Smoke & Early Choke Contest (`de_inferno` Banana train):
   * - Tracks early arrival timing on B_TUNNEL and A_LONG (`roundElapsed + 2.5 >= earliestEnemyArrivalSec`)
   *   so CTs proactively deploy opening choke smokes/mollies instead of dying with unused utility.
   * - When an active smoke at a contested choke (`B_TUNNEL`, `A_LONG`, `A_SHORT`, `MID`) reaches
   *   `age >= 14.0s` (about to fade in ~4s) OR a hot contested choke has no active smoke, AND no
   *   own smoke is already in flight within 5.5m, AND an alive CT carries smoke, refreshes/issues
   *   an `isolate_choke` smoke reservation tagged for `Re-smoke`!
   */
  private refreshCtLayeredChokeSmokes(
    ownObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
    simTime: number,
  ): void {
    this.syncVisibleSmokes(ownObs, simTime);
    if (
      this.team !== 'CT' ||
      ref.phase !== 'live' ||
      ref.gameMode !== 'bomb_defusal' ||
      ref.objective.bombStatus === 'planted' ||
      ref.roundTimeRemaining <= 28.0 ||
      !this.isCtDefensiveHoldPlan(this.currentPlan.name)
    ) {
      if (this.resmokeChokeZones.size > 0 || this.lastCtChokeSignature !== '') {
        this.resmokeChokeZones.clear();
        this.lastCtChokeSignature = '';
      }
      return;
    }

    const aliveCtWithSmoke = ownObs.some((o) => o.self.alive && o.self.smokes > 0);
    const roundElapsed = this.getEffectiveTimingElapsed(ref);

    const findCtChokeSmokeLineup = (zone: ZoneId): UtilityLineup | undefined =>
      this.mapMeta.lineups?.find(
        (l) => l.side === 'CT' && l.utility === 'smoke' && l.targetZone === zone,
      );

    const bLineup = findCtChokeSmokeLineup('B_TUNNEL');
    const aLineup = findCtChokeSmokeLineup('A_LONG');
    const aShortLineup = findCtChokeSmokeLineup('A_SHORT');
    const midLineup = findCtChokeSmokeLineup('MID');

    const chokes: Array<{
      zone: ZoneId;
      lineup: UtilityLineup | undefined;
      pos: Vec3;
      isHot: boolean;
      earlyTiming: boolean;
    }> = [
      {
        zone: 'B_TUNNEL',
        lineup: bLineup,
        pos: bLineup ? bLineup.targetPos : findZoneCenter(this.mapMeta, 'B_TUNNEL'),
        isHot:
          this.currentPresence.estB >= 0.55 ||
          (this.currentAssessment.zoneThreat.B_TUNNEL ?? 0) >= 0.45 ||
          this.activeHeavyPushDefense?.sector === 'B',
        earlyTiming:
          roundElapsed + 2.5 >=
          earliestEnemyArrivalSec(
            this.mapMeta,
            'T',
            bLineup ? bLineup.targetPos : findZoneCenter(this.mapMeta, 'B_TUNNEL'),
          ),
      },
      {
        zone: 'A_LONG',
        lineup: aLineup,
        pos: aLineup ? aLineup.targetPos : findZoneCenter(this.mapMeta, 'A_LONG'),
        isHot:
          this.currentPresence.estA >= 0.55 ||
          (this.currentAssessment.zoneThreat.A_LONG ?? 0) >= 0.45 ||
          this.activeHeavyPushDefense?.sector === 'A',
        earlyTiming:
          roundElapsed + 2.5 >=
          earliestEnemyArrivalSec(
            this.mapMeta,
            'T',
            aLineup ? aLineup.targetPos : findZoneCenter(this.mapMeta, 'A_LONG'),
          ),
      },
      {
        zone: 'A_SHORT',
        lineup: aShortLineup,
        pos: aShortLineup ? aShortLineup.targetPos : findZoneCenter(this.mapMeta, 'A_SHORT'),
        isHot:
          (this.currentAssessment.zoneThreat.A_SHORT ?? 0) >= 0.45 ||
          (this.currentPresence.estA >= 0.85 && this.currentPresence.estMid >= 0.45) ||
          this.activeHeavyPushDefense?.sector === 'A',
        earlyTiming: false,
      },
      {
        zone: 'MID',
        lineup: midLineup,
        pos: midLineup ? midLineup.targetPos : findZoneCenter(this.mapMeta, 'MID'),
        isHot:
          this.currentPresence.estMid >= 0.65 ||
          (this.currentAssessment.zoneThreat.MID ?? 0) >= 0.45 ||
          this.activeHeavyPushDefense?.sector === 'MID',
        earlyTiming: false,
      },
    ];

    const sigParts: string[] = [];
    for (let i = 0; i < chokes.length; i++) {
      const c = chokes[i];
      const smokeState = this.getChokeSmokeState(ownObs, c.pos, simTime);
      const inFlight = this.hasInFlightOwnSmokeNear(c.pos, simTime, 5.5);
      const needsResmokeFade = smokeState.hasActiveSmoke && smokeState.freshestSmokeAge >= 14.0;
      const needsHotPlug = c.isHot && !smokeState.hasActiveSmoke;

      if (smokeState.hasActiveSmoke && smokeState.freshestSmokeAge < 14.0) {
        this.resmokeChokeZones.delete(c.zone);
      }

      if (!inFlight && aliveCtWithSmoke && (needsResmokeFade || needsHotPlug)) {
        const existing = this.reservations.find(
          (r) => r.utility === 'smoke' && r.targetZone === c.zone,
        );
        if (existing) {
          if (existing.fulfilled) {
            existing.fulfilled = false;
            existing.assignedAgentId = null;
            existing.purpose = 'isolate_choke';
            this.resmokeChokeZones.add(c.zone);
            this.reservationsDirty = true;
          } else if (needsResmokeFade && !this.resmokeChokeZones.has(c.zone)) {
            this.resmokeChokeZones.add(c.zone);
            this.reservationsDirty = true;
          }
        } else {
          this.reservations.push({
            utility: 'smoke',
            assignedAgentId: null,
            purpose: 'isolate_choke',
            targetZone: c.zone,
            lineupId: c.lineup?.id,
            fulfilled: false,
          });
          if (needsResmokeFade) {
            this.resmokeChokeZones.add(c.zone);
          }
          this.reservationsDirty = true;
        }
      }

      sigParts.push(
        `${c.zone}:${c.earlyTiming ? 1 : 0}${c.isHot ? 1 : 0}${needsResmokeFade ? 1 : 0}${smokeState.hasActiveSmoke ? 1 : 0}${inFlight ? 1 : 0}`,
      );
    }

    const nextSig = sigParts.join('|');
    if (nextSig !== this.lastCtChokeSignature) {
      this.lastCtChokeSignature = nextSig;
      this.reservationsDirty = true;
    }
  }

  private chooseEntryStyle(planName: string, aliveCount: number): void {
    const coord = this._profile.team.coordination;
    const flex = this._profile.decision.flexibility;
    const rand = this._profile.decision.randomness;
    this.currentDirectiveSide = this.rng.chance(0.5) ? 1 : -1;

    const isAttackOrRetake =
      planName === 'T_Split_A' ||
      planName === 'T_Execute_B' ||
      planName === 'T_Execute_Stage' ||
      planName === 'CT_Retake_Execute' ||
      planName === 'CT_Long_Control_311';

    if (!isAttackOrRetake) {
      this.currentEntryStyle = 'methodical_clear';
      return;
    }

    const hasLineups = this.reservations.some((r) => !r.fulfilled && r.lineupId !== undefined);
    const roll = this.rng.next();

    if (hasLineups && coord >= 0.45 && roll < clamp(0.45 + coord * 0.4 - rand * 0.15, 0.25, 0.85)) {
      this.currentEntryStyle = 'lineup_execute';
    } else if (aliveCount >= 2 && roll < clamp(0.65 + flex * 0.25, 0.4, 0.92)) {
      this.currentEntryStyle = 'space_create';
    } else if (this.rng.chance(0.5)) {
      this.currentEntryStyle = 'contact_explode';
    } else {
      this.currentEntryStyle = 'methodical_clear';
    }
  }

  updateMemory(events: TeamEvent[], tick: number, simTime: number): void {
    const commDelaySec = Math.max(0, this._profile.team.communicationDelayMs / 1000);
    const commDelayTicks = Math.round(commDelaySec * TICK_RATE);
    const shareProb = this._profile.team.informationSharing;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const zoneId = ev.zoneId ?? (ev.pos ? resolveZoneAtPos(this.mapMeta, ev.pos) : 'MID');

      if (ev.kind === 'zone_cleared') {
        this.zoneClearedAtSimTime.set(zoneId, simTime);
        continue;
      }

      if (ev.kind === 'flash_callout') {
        const popPos = ev.pos ? cloneVec3(ev.pos) : findZoneCenter(this.mapMeta, zoneId);
        this.ownUtilityFootprints.push({ kind: 'flash', pos: popPos, thrownAtSimTime: simTime });
        // Always propagate for high-comms teams (>=0.8) or by informationSharing probability.
        if (shareProb >= 0.8 || this.rng.chance(shareProb)) {
          const callout: FlashCallout = {
            id: ++this.nextFlashCalloutId,
            throwerId: ev.agentId,
            team: this.team,
            estimatedPopPos: popPos,
            thrownAtTick: ev.tick,
            estimatedPopTick: ev.estimatedPopTick ?? ev.tick + Math.round(1.4 * TICK_RATE),
            availableAtTick: ev.tick + commDelayTicks,
          };
          this.activeFlashCallouts.push(callout);
        }
        continue;
      }

      if (ev.kind === 'utility_spent') {
        const uKind = ev.utilityKind ?? 'smoke';
        if (ev.reason?.startsWith('dropped_to:')) {
          const targetId = Number(ev.reason.slice('dropped_to:'.length));
          if (Number.isFinite(targetId)) {
            this.recentUtilityDropToAgent.set(targetId, simTime + 3.0);
          }
          // Prevent hot-potato ping-pong where a donor who just gave away utility immediately receives one back.
          this.recentUtilityDropToAgent.set(ev.agentId, simTime + 6.0);
          for (let r = 0; r < this.reservations.length; r++) {
            const res = this.reservations[r];
            if (!res.fulfilled && res.utility === uKind && res.assignedAgentId === ev.agentId) {
              res.assignedAgentId = null;
              this.reservationsDirty = true;
            }
          }
          continue;
        }
        const uPos = ev.pos ? cloneVec3(ev.pos) : findZoneCenter(this.mapMeta, zoneId);
        this.ownUtilityFootprints.push({ kind: uKind, pos: uPos, thrownAtSimTime: simTime });
        if (uKind === 'smoke') {
          this.inFlightOwnSmokes.push({ pos: cloneVec3(uPos), simTime, zoneId });
          this.reservationsDirty = true;
        }

        // Re-sync reservations when a bot spends a reserved utility (either fulfilled or emergency improvisation!).
        for (let r = 0; r < this.reservations.length; r++) {
          const res = this.reservations[r];
          if (res.fulfilled || res.utility !== uKind) continue;

          if (res.assignedAgentId === ev.agentId) {
            const sameFakeSide =
              res.purpose === 'fake_utility' &&
              ((A_SIDE_ZONES.has(zoneId) && A_SIDE_ZONES.has(res.targetZone)) ||
                (B_SIDE_ZONES.has(zoneId) && B_SIDE_ZONES.has(res.targetZone)));
            const matchesTarget =
              ev.zoneId === res.targetZone ||
              sameFakeSide ||
              Boolean(ev.reason && ev.reason.toLowerCase().includes('lineup'));
            if (matchesTarget) {
              res.fulfilled = true;
              if (uKind === 'smoke') {
                this.resmokeChokeZones.delete(res.targetZone);
              }
            } else {
              // Emergency improvisation elsewhere -> release reservation so IGL reassigns it!
              res.assignedAgentId = null;
            }
            this.reservationsDirty = true;
          } else if (
            uKind === 'smoke' &&
            this.team === 'CT' &&
            res.purpose === 'isolate_choke'
          ) {
            // Another CT just smoked the exact same choke -> fulfill reservation to eliminate double-smokes!
            const lineup = res.lineupId
              ? this.mapMeta.lineups?.find((l) => l.id === res.lineupId)
              : undefined;
            const chokePos = lineup ? lineup.targetPos : findZoneCenter(this.mapMeta, res.targetZone);
            if (distanceXZ(uPos, chokePos) <= 5.5) {
              res.fulfilled = true;
              res.assignedAgentId = null;
              this.resmokeChokeZones.delete(res.targetZone);
              this.reservationsDirty = true;
            }
          }
        }
        continue;
      }

      if (ev.kind === 'backup_requested') {
        const bPos = ev.pos ? cloneVec3(ev.pos) : findZoneCenter(this.mapMeta, zoneId);
        this.pendingBackup = {
          agentId: ev.agentId,
          pos: bPos,
          zoneId,
          expiresAtSimTime: simTime + 5.0,
        };
        this.reservationsDirty = true;
        continue;
      }

      if (ev.kind === 'utility_drop_requested') {
        this.reservationsDirty = true;
        continue;
      }

      const key = `${ev.kind}:${ev.targetId ?? 'none'}:${zoneId}`;
      const existing = this.memory.get(key);
      const delay = ev.kind === 'bomb_planted' ? 0 : commDelaySec;
      const incomingAvail = ev.simTime + delay;

      this.memory.set(key, {
        key,
        kind: ev.kind,
        zoneId,
        pos: ev.pos ? cloneVec3(ev.pos) : undefined,
        targetId: ev.targetId,
        reporterId: ev.agentId,
        observedTick: ev.tick,
        observedSimTime: ev.simTime,
        availableSimTime: existing
          ? Math.min(existing.availableSimTime, incomingAvail)
          : incomingAvail,
        confidence: clamp(ev.confidence, 0, 1),
      });
    }

    this.pruneMemory(simTime, tick);
    this.syncPlanAttachments();
    this.memoryDirty = true;
  }

  private pruneMemory(simTime: number, tick: number): void {
    const decayWindow = Math.max(1.0, this._profile.decision.memoryDecaySeconds);
    for (const [key, rec] of this.memory.entries()) {
      const age = Math.max(0, simTime - rec.observedSimTime);
      const decayMult = rec.kind === 'bomb_planted' ? 0.25 : 1.0;
      const effectiveConf = rec.confidence * (1 - (age * decayMult) / decayWindow);
      if (age > decayWindow * (rec.kind === 'bomb_planted' ? 4 : 1) || effectiveConf <= 0.02) {
        this.memory.delete(key);
      }
    }
    for (const [key, until] of this.reportCooldownByKey.entries()) {
      if (simTime >= until) {
        this.reportCooldownByKey.delete(key);
      }
    }
    this.ownUtilityFootprints = this.ownUtilityFootprints.filter(
      (u) => simTime - u.thrownAtSimTime <= 20.0,
    );
    const prevInFlightCount = this.inFlightOwnSmokes.length;
    this.inFlightOwnSmokes = this.inFlightOwnSmokes.filter(
      (s) => simTime - s.simTime <= 5.0,
    );
    if (this.inFlightOwnSmokes.length !== prevInFlightCount) {
      this.reservationsDirty = true;
    }
    // Keep flash callouts for 2.2s after estimatedPopTick for both dodge and 2.0s anti-overlap stagger!
    const keepAfterPopTicks = Math.round(2.2 * TICK_RATE);
    this.activeFlashCallouts = this.activeFlashCallouts.filter(
      (c) => tick <= c.estimatedPopTick + keepAfterPopTicks,
    );
    if (this.pendingBackup && simTime >= this.pendingBackup.expiresAtSimTime) {
      this.pendingBackup = null;
      this.reservationsDirty = true;
    }
    if (this.knownEnemyAwp && simTime - this.knownEnemyAwp.simTime > 14.0) {
      this.knownEnemyAwp = null;
      this.reservationsDirty = true;
    }
    if (
      this.activeInfoPunish &&
      (simTime >= this.activeInfoPunish.expiresAtSimTime ||
        simTime - this.activeInfoPunish.lastSeenSimTime > 4.0)
    ) {
      this.activeInfoPunish = null;
      this.reservationsDirty = true;
    }
    if (
      this.activeHeavyPushDefense &&
      simTime - this.activeHeavyPushDefense.observedAtSimTime > 5.0
    ) {
      this.activeHeavyPushDefense = null;
      this.reservationsDirty = true;
    }
    if (
      this.spottedDroppedBomb &&
      simTime - this.spottedDroppedBomb.lastConfirmedSimTime > 15.0
    ) {
      this.spottedDroppedBomb = null;
      this.reservationsDirty = true;
    }
    for (const [agentId, until] of this.recentUtilityDropToAgent.entries()) {
      if (simTime >= until) {
        this.recentUtilityDropToAgent.delete(agentId);
      }
    }
  }

  private syncPlanAttachments(): void {
    this.currentPlan = {
      ...this.currentPlan,
      reservations: this.reservations.map((r) => ({ ...r })),
      executeSyncReady: this.executeSyncReady,
      activeFlashCallouts: this.activeFlashCallouts.map((c) => ({
        ...c,
        estimatedPopPos: cloneVec3(c.estimatedPopPos),
      })),
    };
  }

  private ingestTeamObservations(ownObs: TeamStructuredObservation[]): void {
    if (ownObs.length === 0) return;
    const ref = ownObs[0];
    if (this.lastIngestedRound === ref.round && this.lastIngestedTick === ref.tick) {
      return;
    }
    this.lastIngestedRound = ref.round;
    this.lastIngestedTick = ref.tick;

    const simTime = ref.simTime;
    const tick = ref.tick;
    const enemyTeam: Team = this.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = this.getEffectiveTimingElapsed(ref);
    const commDelaySec = Math.max(0, this._profile.team.communicationDelayMs / 1000);
    const shareProb = this._profile.team.informationSharing;
    const eventsToAdd: TeamEvent[] = [];
    const currentlyVisibleEnemyIds = new Set<number>();
    this.syncVisibleSmokes(ownObs, simTime);
    const ownSelfById = new Map<number, { alive: boolean; pos: Vec3 }>();
    for (let i = 0; i < ownObs.length; i++) {
      const s = ownObs[i].self;
      ownSelfById.set(s.id, { alive: s.alive, pos: s.pos });
    }

    for (let i = 0; i < ownObs.length; i++) {
      const obs = ownObs[i];
      const self = obs.self;

      // Track own-team gunfire & utility decrements legally from own observations.
      const prevAmmo = this.prevAllyAmmo.get(self.id);
      if (self.alive && prevAmmo !== undefined && self.ammo < prevAmmo && !self.reloading) {
        this.allyLastFiredTick.set(self.id, tick);
      }
      this.prevAllyAmmo.set(self.id, self.ammo);

      // Track own-team utility count decrements to exclude own smokes/fires from enemy utility cues.
      const prevUtil = this.lastAllyUtilCounts.get(self.id);
      if (prevUtil && self.alive) {
        const estThrowPos: Vec3 = {
          x: self.pos.x - Math.sin(self.yaw) * 10,
          y: self.pos.y,
          z: self.pos.z - Math.cos(self.yaw) * 10,
        };
        if (self.smokes < prevUtil.smoke) {
          this.ownUtilityFootprints.push({ kind: 'smoke', pos: estThrowPos, thrownAtSimTime: simTime });
        }
        if (self.flashes < prevUtil.flash) {
          this.ownUtilityFootprints.push({ kind: 'flash', pos: estThrowPos, thrownAtSimTime: simTime });
        }
        if (self.molotovs < prevUtil.molotov) {
          this.ownUtilityFootprints.push({ kind: 'molotov', pos: estThrowPos, thrownAtSimTime: simTime });
        }
        if (self.hes < prevUtil.he) {
          this.ownUtilityFootprints.push({ kind: 'he', pos: estThrowPos, thrownAtSimTime: simTime });
        }
      }
      this.lastAllyUtilCounts.set(self.id, {
        smoke: self.smokes,
        flash: self.flashes,
        molotov: self.molotovs,
        he: self.hes,
      });

      const prevAlly = this.lastAllyAlive.get(self.id);
      if (prevAlly && prevAlly.alive && !self.alive) {
        eventsToAdd.push({
          tick,
          simTime,
          agentId: self.id,
          kind: 'ally_died',
          pos: cloneVec3(self.pos),
          zoneId: self.zoneId,
          confidence: 0.9,
        });
      }
      this.lastAllyAlive.set(self.id, {
        alive: self.alive,
        zoneId: self.zoneId,
        pos: cloneVec3(self.pos),
      });

      if (!self.alive) continue;

      if (self.activeWeapon === 'awp') {
        this.ownAwpAgentIds.add(self.id);
      }

      if (obs.visibleEnemies.length === 0) {
        eventsToAdd.push({
          tick,
          simTime,
          agentId: self.id,
          kind: 'zone_cleared',
          zoneId: self.zoneId,
          confidence: 0.8,
        });
      }

      for (let e = 0; e < obs.visibleEnemies.length; e++) {
        const enemy = obs.visibleEnemies[e];
        currentlyVisibleEnemyIds.add(enemy.id);
        this.inferredEliminatedEnemyIds.delete(enemy.id); // Self-correct if seen alive again!
        if (enemy.weapon === 'awp') {
          const prevAwpZone = this.knownEnemyAwp?.zoneId ?? null;
          this.knownEnemyAwp = {
            enemyId: enemy.id,
            zoneId: enemy.zoneId,
            pos: cloneVec3(enemy.pos),
            simTime,
          };
          if (prevAwpZone !== enemy.zoneId) {
            this.reservationsDirty = true;
          }
        }
        const firedRecently = tick - (this.allyLastFiredTick.get(self.id) ?? -999) <= 8;
        const prevSpot = this.prevSpottedEnemies.get(enemy.id);
        this.prevSpottedEnemies.set(enemy.id, {
          pos: cloneVec3(enemy.pos),
          distance: enemy.distance,
          observerId: self.id,
          lastTick: tick,
          wasShotAt: Boolean(prevSpot?.wasShotAt || firedRecently),
        });

        const shareKey = `vis:${self.id}:${enemy.id}:${enemy.zoneId}`;
        const memKey = `enemy_spotted:${enemy.id}:${enemy.zoneId}`;
        const alreadyShared = this.memory.has(memKey);
        if (!alreadyShared) {
          const cooldownUntil = this.reportCooldownByKey.get(shareKey) ?? -1;
          if (simTime < cooldownUntil) continue;
          if (!this.rng.chance(shareProb)) {
            this.reportCooldownByKey.set(shareKey, simTime + 0.5);
            continue;
          }
        }
        eventsToAdd.push({
          tick,
          simTime,
          agentId: self.id,
          kind: 'enemy_spotted',
          pos: cloneVec3(enemy.pos),
          zoneId: enemy.zoneId,
          targetId: enemy.id,
          confidence: 1.0,
        });
      }

      const mergedTeammates: Array<{ alive: boolean; pos: Vec3 }> = [];
      const seenMateIds = new Set<number>([self.id]);
      for (let t = 0; t < obs.teammates.length; t++) {
        const mate = obs.teammates[t];
        if (!seenMateIds.has(mate.id)) {
          seenMateIds.add(mate.id);
          mergedTeammates.push({ alive: mate.alive, pos: mate.pos });
        }
      }
      for (const [id, ally] of ownSelfById.entries()) {
        if (!seenMateIds.has(id)) {
          seenMateIds.add(id);
          mergedTeammates.push(ally);
        }
      }

      for (let s = 0; s < obs.heardSounds.length; s++) {
        const sound = obs.heardSounds[s];
        if (sound.ageSeconds > 1.5 || sound.intensity < 0.45) continue;
        if (
          sound.kind !== 'gunshot' &&
          sound.kind !== 'plant_start' &&
          sound.kind !== 'plant_complete' &&
          sound.kind !== 'defuse_start' &&
          sound.kind !== 'footstep'
        ) {
          continue;
        }
        if (
          isLikelyAllySoundTrail(
            sound.estimatedPos,
            sound.kind,
            sound.ageSeconds,
            self.pos,
            mergedTeammates,
          )
        ) {
          continue;
        }
        if (
          sound.kind === 'footstep' &&
          roundElapsed < 25 &&
          !canEnemyPhysicallyBeAt(this.mapMeta, enemyTeam, sound.estimatedPos, roundElapsed, 0.8)
        ) {
          continue;
        }

        const soundZone = resolveZoneAtPos(this.mapMeta, sound.estimatedPos);
        const shareKey = `snd:${self.id}:${sound.kind}:${soundZone}`;
        const cooldownUntil = this.reportCooldownByKey.get(shareKey) ?? -1;
        if (simTime < cooldownUntil) continue;
        if (!this.rng.chance(shareProb)) {
          this.reportCooldownByKey.set(shareKey, simTime + 0.6);
          continue;
        }
        this.reportCooldownByKey.set(shareKey, simTime + 0.35);

        const soundConf =
          sound.kind === 'gunshot' || sound.kind === 'plant_start' || sound.kind === 'defuse_start'
            ? clamp(sound.intensity * 0.85, 0.35, 0.9)
            : clamp(sound.intensity * 0.6, 0.25, 0.7);
        eventsToAdd.push({
          tick,
          simTime: Math.max(0, simTime - sound.ageSeconds),
          agentId: self.id,
          kind: 'sound_heard',
          pos: cloneVec3(sound.estimatedPos),
          zoneId: soundZone,
          confidence: soundConf,
        });
      }

      for (let ti = 0; ti < obs.teamIntel.length; ti++) {
        const intel = obs.teamIntel[ti];
        if (tick < intel.availableTick || intel.confidence <= 0.05) continue;
        const key = `enemy_spotted:${intel.targetId}:${intel.zoneId}`;
        const existing = this.memory.get(key);
        const observedSim = Math.max(0, simTime - intel.ageSeconds);
        const availSim = Math.min(simTime, observedSim + commDelaySec);
        if (!existing || observedSim >= existing.observedSimTime) {
          this.memory.set(key, {
            key,
            kind: 'enemy_spotted',
            zoneId: intel.zoneId,
            pos: cloneVec3(intel.pos),
            targetId: intel.targetId,
            reporterId: intel.reportedByAgentId,
            observedTick: intel.observedTick,
            observedSimTime: observedSim,
            availableSimTime: existing ? Math.min(existing.availableSimTime, availSim) : availSim,
            confidence: clamp(intel.confidence, 0, 1),
          });
        }
      }
    }

    if (ref.gameMode === 'bomb_defusal') {
      const bombDoneOrPlanted =
        ref.objective.bombStatus === 'planted' ||
        ref.objective.bombStatus === 'defused' ||
        ref.objective.bombStatus === 'exploded';

      if (ref.objective.bombStatus === 'planted') {
        const bombZone: ZoneId =
          ref.objective.bombSite === 'A'
            ? 'SITE_A'
            : ref.objective.bombSite === 'B'
              ? 'SITE_B'
              : ref.objective.knownBombPos
                ? resolveZoneAtPos(this.mapMeta, ref.objective.knownBombPos)
                : 'SITE_A';
        eventsToAdd.push({
          tick,
          simTime,
          agentId: ref.self.id,
          kind: 'bomb_planted',
          pos: ref.objective.knownBombPos ? cloneVec3(ref.objective.knownBombPos) : undefined,
          zoneId: bombZone,
          confidence: 1.0,
        });
        this.currentRoundObservedAttackSite = bombZone === 'SITE_B' ? 'B' : 'A';
      }

      if (this.team === 'CT') {
        if (bombDoneOrPlanted) {
          if (this.spottedDroppedBomb !== null) {
            this.spottedDroppedBomb = null;
            this.reservationsDirty = true;
          }
        } else {
          // Strictly fair imperfect-info CT dropped-bomb spotter scan:
          // obsBuilder ONLY sets bombStatus==='dropped' && knownBombPos!==null for CTs with direct FOV+LOS!
          let bestSpotter: { obs: TeamStructuredObservation; dist: number } | null = null;
          for (let i = 0; i < ownObs.length; i++) {
            const o = ownObs[i];
            if (!o.self.alive) continue;
            if (o.objective.bombStatus === 'dropped' && o.objective.knownBombPos !== null) {
              const d = distanceXZ(o.self.pos, o.objective.knownBombPos);
              if (
                bestSpotter === null ||
                d < bestSpotter.dist - 1e-6 ||
                (Math.abs(d - bestSpotter.dist) <= 1e-6 && o.self.id < bestSpotter.obs.self.id)
              ) {
                bestSpotter = { obs: o, dist: d };
              }
            }
          }

          if (bestSpotter !== null && bestSpotter.obs.objective.knownBombPos !== null) {
            const bPos = cloneVec3(bestSpotter.obs.objective.knownBombPos);
            const dropZone = resolveZoneAtPos(this.mapMeta, bPos);
            const prev = this.spottedDroppedBomb;
            this.spottedDroppedBomb = {
              pos: bPos,
              zoneId: dropZone,
              lastConfirmedSimTime: simTime,
              lastConfirmedTick: tick,
              reporterId: bestSpotter.obs.self.id,
            };
            if (
              prev === null ||
              prev.zoneId !== dropZone ||
              distanceXZ(prev.pos, bPos) > 2.0
            ) {
              this.reservationsDirty = true;
            }
            eventsToAdd.push({
              tick,
              simTime,
              agentId: bestSpotter.obs.self.id,
              kind: 'bomb_spotted',
              pos: cloneVec3(bPos),
              zoneId: dropZone,
              confidence: 1.0,
            });
          } else if (this.spottedDroppedBomb !== null) {
            // Anti-Stale Auto-Clear (so CTs NEVER camp an empty spot after T snatches C4!):
            const bomb = this.spottedDroppedBomb;
            let cleared = false;

            // (a) Physical confirmation: an alive, unblinded CT within <= 14m facing <= 38° (0.66 rad)
            // with NO smoke intersecting the segment and clear LOS (dist <= 5.5m or localRay >= dist - 0.6m)
            // sees bombStatus !== 'dropped' -> spot is physically confirmed empty!
            for (let i = 0; i < ownObs.length; i++) {
              const o = ownObs[i];
              if (!o.self.alive) continue;
              if (o.objective.bombStatus === 'dropped') continue;
              if (o.self.flashBlindness >= 0.5) continue;
              const dist = distanceXZ(o.self.pos, bomb.pos);
              if (dist > 14.0) continue;
              const targetYaw = yawToTargetXZ(o.self.pos, bomb.pos);
              const bearing = Math.abs(angleDiff(o.self.yaw, targetYaw));
              if (bearing > 0.66) continue;
              const blockedBySmoke = o.visibleSmokes.some((sm) =>
                segmentIntersectsCircleXZ(
                  o.self.pos,
                  bomb.pos,
                  sm.pos,
                  Math.max(sm.radius, 3.2),
                ),
              );
              if (blockedBySmoke) continue;
              const rayClear =
                dist <= 5.5 ||
                (o.localRayDistances.length > 0 &&
                  sampleLocalRayAtYaw(o.self.yaw, o.localRayDistances, targetYaw) >= dist - 0.6);
              if (rayClear) {
                cleared = true;
                break;
              }
            }

            // (b) Age expiration (> 15.0s without visual re-confirmation)
            const unconfirmedAge = simTime - bomb.lastConfirmedSimTime;
            if (!cleared && unconfirmedAge > 15.0) {
              cleared = true;
            }

            // (c) Remote push invalidation (> 6.5s unconfirmed AND >= 2 fresh T contacts > 24m away in a different sector)
            if (!cleared && unconfirmedAge > 6.5) {
              const bombSector = zoneToSector(bomb.zoneId, bomb.pos);
              const remoteEnemyIds = new Set<number>();
              for (let i = 0; i < ownObs.length; i++) {
                const o = ownObs[i];
                if (!o.self.alive) continue;
                for (let e = 0; e < o.visibleEnemies.length; e++) {
                  const en = o.visibleEnemies[e];
                  if (
                    distanceXZ(en.pos, bomb.pos) > 24.0 &&
                    zoneToSector(en.zoneId, en.pos) !== bombSector
                  ) {
                    remoteEnemyIds.add(en.id);
                  }
                }
              }
              for (const rec of this.memory.values()) {
                if (rec.kind !== 'enemy_spotted' || rec.targetId === undefined) continue;
                if (this.inferredEliminatedEnemyIds.has(rec.targetId)) continue;
                if (simTime < rec.availableSimTime || simTime - rec.observedSimTime > 4.0) continue;
                const pos = rec.pos ?? findZoneCenter(this.mapMeta, rec.zoneId);
                if (
                  distanceXZ(pos, bomb.pos) > 24.0 &&
                  zoneToSector(rec.zoneId, pos) !== bombSector
                ) {
                  remoteEnemyIds.add(rec.targetId);
                }
              }
              if (remoteEnemyIds.size >= 2) {
                cleared = true;
              }
            }

            if (cleared) {
              this.spottedDroppedBomb = null;
              this.reservationsDirty = true;
            }
          }
        }
      } else if (ref.objective.bombStatus === 'dropped' && ref.objective.knownBombPos) {
        const dropZone = resolveZoneAtPos(this.mapMeta, ref.objective.knownBombPos);
        eventsToAdd.push({
          tick,
          simTime,
          agentId: ref.self.id,
          kind: 'bomb_spotted',
          pos: cloneVec3(ref.objective.knownBombPos),
          zoneId: dropZone,
          confidence: 1.0,
        });
      }
    }

    // Legal imperfect-information elimination inference:
    // If an enemy seen in open LOS vanishes right after gunfire or leaves a dropped utility at death spot.
    for (const [enemyId, rec] of this.prevSpottedEnemies.entries()) {
      if (currentlyVisibleEnemyIds.has(enemyId)) continue;
      const elapsed = tick - rec.lastTick;
      if (elapsed > 14) {
        this.prevSpottedEnemies.delete(enemyId);
        continue;
      }
      if (elapsed < 2) continue;

      const obs = ownObs.find((o) => o.self.id === rec.observerId);
      if (!obs || !obs.self.alive || obs.self.inSmoke || obs.self.flashBlindness > 0.5) continue;

      const hasDeathDrop = obs.visibleDroppedUtilities.some(
        (du) => distanceXZ(du.pos, rec.pos) <= 2.4,
      );
      let openLosVanish = false;
      const allyFired =
        rec.wasShotAt || tick - (this.allyLastFiredTick.get(obs.self.id) ?? -999) <= 10;
      if (allyFired && obs.localRayDistances.length >= 16) {
        const bearing = Math.atan2(-(rec.pos.x - obs.self.pos.x), -(rec.pos.z - obs.self.pos.z));
        let rel = (bearing - obs.self.yaw + Math.PI) % (2 * Math.PI);
        if (rel < 0) rel += 2 * Math.PI;
        rel -= Math.PI;
        if (Math.abs(rel) < 0.75) {
          const norm = rel < 0 ? rel + 2 * Math.PI : rel;
          const rIdx = Math.round((norm / (2 * Math.PI)) * 16) % 16;
          const rayDist = obs.localRayDistances[rIdx] ?? 0;
          const distNow = distanceXZ(obs.self.pos, rec.pos);
          const blockedBySmoke = obs.visibleSmokes.some(
            (sm) => distanceXZ(sm.pos, rec.pos) <= sm.radius + 1.5,
          );
          if (!blockedBySmoke && rayDist > distNow + 0.8) {
            openLosVanish = true;
          }
        }
      }

      if (hasDeathDrop || openLosVanish) {
        this.inferredEliminatedEnemyIds.add(enemyId);
        this.prevSpottedEnemies.delete(enemyId);
        if (this.knownEnemyAwp?.enemyId === enemyId) {
          this.knownEnemyAwp = null;
          this.reservationsDirty = true;
        }
        if (this.activeInfoPunish?.targetEnemyId === enemyId) {
          this.activeInfoPunish = null;
          this.reservationsDirty = true;
        }
      }
    }

    this.updateMemory(eventsToAdd, tick, simTime);
  }

  private summarizeLaneIntel(zones: ReadonlySet<ZoneId>, simTime: number): LaneIntelSummary {
    const decayWindow = Math.max(1.0, this._profile.decision.memoryDecaySeconds);
    const enemyIds = new Set<number>();
    let threat = 0;
    let bombSpotted = false;

    for (const rec of this.memory.values()) {
      if (!zones.has(rec.zoneId)) continue;
      if (simTime < rec.availableSimTime) continue;
      const age = Math.max(0, simTime - rec.observedSimTime);
      const decayMult = rec.kind === 'bomb_planted' ? 0.25 : 1.0;
      const effectiveConf = rec.confidence * Math.max(0, 1 - (age * decayMult) / decayWindow);
      if (effectiveConf <= 0.02) continue;

      if (rec.kind === 'enemy_spotted') {
        threat += 1.05 * effectiveConf;
        if (rec.targetId !== undefined) enemyIds.add(rec.targetId);
      } else if (rec.kind === 'sound_heard') {
        threat += 0.6 * effectiveConf;
      } else if (rec.kind === 'ally_died') {
        threat += 0.85 * effectiveConf;
      } else if (rec.kind === 'bomb_spotted') {
        threat += 1.2 * effectiveConf;
        bombSpotted = true;
      } else if (rec.kind === 'bomb_planted') {
        threat += 1.8 * effectiveConf;
        bombSpotted = true;
      }
    }

    let recentlyCleared = false;
    for (const z of zones) {
      const clearedAt = this.zoneClearedAtSimTime.get(z);
      if (clearedAt !== undefined && simTime - clearedAt <= 6.0 && threat < 0.2) {
        recentlyCleared = true;
        break;
      }
    }

    return {
      threat: Math.round(threat * 1000) / 1000,
      distinctEnemies: enemyIds.size,
      bombSpotted,
      recentlyCleared,
    };
  }

  private getTendencyPreferredSite(): { site: 'A' | 'B' | null; summary: string } {
    if (this.roundAttackHistory.length === 0) {
      return { site: null, summary: 'no prior round history' };
    }
    let aCount = 0;
    let bCount = 0;
    for (let i = 0; i < this.roundAttackHistory.length; i++) {
      if (this.roundAttackHistory[i] === 'A') aCount++;
      else bCount++;
    }
    if (aCount > bCount) {
      return { site: 'A', summary: `T tendency A (${aCount}A/${bCount}B)` };
    }
    if (bCount > aCount) {
      return { site: 'B', summary: `T tendency B (${aCount}A/${bCount}B)` };
    }
    return { site: null, summary: `balanced T tendency (${aCount}A/${bCount}B)` };
  }

  evaluateSituation(observations: TeamStructuredObservation[]): TeamAssessment {
    const ownObs = this.filterOwnTeam(observations);
    if (ownObs.length === 0) {
      return this.currentAssessment;
    }
    this.maybeDetectRoundReset(ownObs);
    this.ingestTeamObservations(ownObs);

    const ref = ownObs[0];
    if (
      !this.memoryDirty &&
      this.lastEvaluatedRound === ref.round &&
      this.lastEvaluatedTick === ref.tick
    ) {
      return this.currentAssessment;
    }
    this.lastEvaluatedRound = ref.round;
    this.lastEvaluatedTick = ref.tick;
    this.memoryDirty = false;

    const simTime = ref.simTime;
    const decayWindow = Math.max(1.0, this._profile.decision.memoryDecaySeconds);

    const rosterAlive = new Map<number, boolean>();
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      rosterAlive.set(o.self.id, o.self.alive);
      for (let t = 0; t < o.teammates.length; t++) {
        const mate = o.teammates[t];
        if (!rosterAlive.has(mate.id)) {
          rosterAlive.set(mate.id, mate.alive);
        }
      }
    }
    let aliveAllies = 0;
    for (const isAlive of rosterAlive.values()) {
      if (isAlive) aliveAllies++;
    }
    const teamSize = Math.max(1, rosterAlive.size);

    const zoneThreat: Partial<Record<ZoneId, number>> = {};
    const activeEnemyIds = new Set<number>();
    const visualContacts: VisualContactMemory[] = [];

    for (const rec of this.memory.values()) {
      if (simTime < rec.availableSimTime) continue;
      const age = Math.max(0, simTime - rec.observedSimTime);
      const decayMult = rec.kind === 'bomb_planted' ? 0.25 : 1.0;
      const effectiveConf = rec.confidence * Math.max(0, 1 - (age * decayMult) / decayWindow);
      if (effectiveConf <= 0.02) continue;

      let weight = 0;
      if (rec.kind === 'enemy_spotted') {
        weight = 1.05 * effectiveConf;
        if (rec.targetId !== undefined) {
          activeEnemyIds.add(rec.targetId);
          visualContacts.push({
            targetId: rec.targetId,
            pos: rec.pos ? cloneVec3(rec.pos) : findZoneCenter(this.mapMeta, rec.zoneId),
            zoneId: rec.zoneId,
            confidence: effectiveConf,
          });
        }
      } else if (rec.kind === 'sound_heard') {
        weight = 0.6 * effectiveConf;
      } else if (rec.kind === 'ally_died') {
        weight = 0.85 * effectiveConf;
      } else if (rec.kind === 'bomb_planted') {
        weight = 1.8 * effectiveConf;
      } else if (rec.kind === 'bomb_spotted') {
        weight = 1.15 * effectiveConf;
      }

      if (weight > 0) {
        zoneThreat[rec.zoneId] = (zoneThreat[rec.zoneId] ?? 0) + weight;
      }
    }

    let primaryThreatZone: ZoneId | null = null;
    let maxThreat = 0.15;
    for (let i = 0; i < ALL_ZONES.length; i++) {
      const z = ALL_ZONES[i];
      const heat = zoneThreat[z];
      if (heat !== undefined) {
        const rounded = Math.round(heat * 1000) / 1000;
        zoneThreat[z] = rounded;
        if (rounded > maxThreat) {
          maxThreat = rounded;
          primaryThreatZone = z;
        }
      }
    }

    const enemyTeam: Team = this.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = this.getEffectiveTimingElapsed(ref);
    const publicAliveCounts = ref.aliveCounts ?? observations[0]?.aliveCounts;
    const inferredRemaining = Math.max(1, teamSize - this.inferredEliminatedEnemyIds.size);
    const estimatedAliveEnemies =
      ref.phase !== 'live'
        ? 0
        : publicAliveCounts !== undefined
          ? Math.max(0, enemyTeam === 'CT' ? publicAliveCounts.CT : publicAliveCounts.T)
          : Math.max(activeEnemyIds.size, inferredRemaining);

    if (estimatedAliveEnemies === 0) {
      if (this.knownEnemyAwp !== null) {
        this.knownEnemyAwp = null;
        this.reservationsDirty = true;
      }
      if (this.activeInfoPunish !== null || this.activeHeavyPushDefense !== null) {
        this.activeInfoPunish = null;
        this.activeHeavyPushDefense = null;
        this.reservationsDirty = true;
      }
    }

    // 4-Channel Multi-Cue SitePresenceEstimator with Alive-Enemy Conservation & Pro-CS Timing Gate!
    this.currentPresence = estimateSitePresence(
      this.mapMeta,
      ownObs,
      visualContacts,
      this.ownUtilityFootprints,
      estimatedAliveEnemies,
      simTime,
      roundElapsed,
      enemyTeam,
    );

    // Post-Info-Peek Sector Analysis: track multi-enemy heavy pushes (Case A) & isolated 1-enemy punish windows (Case B).
    this.updatePostInfoReadState(ownObs, ref, simTime, estimatedAliveEnemies);

    const laneA = this.summarizeLaneIntel(A_SIDE_ZONES, simTime);
    const laneB = this.summarizeLaneIntel(B_SIDE_ZONES, simTime);
    if (laneA.threat >= 0.45 || this.currentPresence.estA >= 0.65) this.lastThreatSimTimeA = simTime;
    if (laneB.threat >= 0.45 || this.currentPresence.estB >= 0.65) this.lastThreatSimTimeB = simTime;
    if (this.currentRoundObservedAttackSite === null) {
      if (
        (laneA.threat >= 1.5 || this.currentPresence.estA >= 2.0) &&
        this.currentPresence.estA > this.currentPresence.estB + 0.5
      ) {
        this.currentRoundObservedAttackSite = 'A';
      } else if (
        (laneB.threat >= 1.5 || this.currentPresence.estB >= 2.0) &&
        this.currentPresence.estB > this.currentPresence.estA + 0.5
      ) {
        this.currentRoundObservedAttackSite = 'B';
      }
    }

    let timePressure = 0;
    let bombStatusSummary = 'TDM Skirmish';
    if (ref.gameMode === 'bomb_defusal') {
      const obj = ref.objective;
      if (obj.bombStatus === 'planted') {
        const fuse = obj.fuseRemaining ?? 25;
        timePressure = clamp(1 - fuse / 40, 0, 1);
        bombStatusSummary = `Bomb planted at Site ${obj.bombSite ?? '?'} (${fuse.toFixed(1)}s fuse)`;
      } else if (obj.bombStatus === 'dropped') {
        timePressure = clamp(1 - ref.roundTimeRemaining / Math.max(30, this.roundStartRemaining), 0, 1);
        bombStatusSummary = obj.knownBombPos ? 'Bomb dropped (location known)' : 'Bomb dropped';
      } else if (obj.bombStatus === 'defused') {
        timePressure = 0;
        bombStatusSummary = 'Bomb defused';
      } else if (obj.bombStatus === 'exploded') {
        timePressure = 1;
        bombStatusSummary = 'Bomb exploded';
      } else if (this.team === 'CT' && this.spottedDroppedBomb !== null) {
        timePressure = clamp(1 - ref.roundTimeRemaining / Math.max(30, this.roundStartRemaining), 0, 1);
        bombStatusSummary = `Dropped C4 spotted at ${this.spottedDroppedBomb.zoneId} (${ref.roundTimeRemaining.toFixed(0)}s left)`;
      } else {
        timePressure = clamp(1 - ref.roundTimeRemaining / Math.max(30, this.roundStartRemaining), 0, 1);
        bombStatusSummary = `Bomb carried (${ref.roundTimeRemaining.toFixed(0)}s left)`;
      }
    } else {
      timePressure = clamp(1 - ref.roundTimeRemaining / 300, 0, 1);
      bombStatusSummary = `TDM (${ref.score.CT}-${ref.score.T}, ${ref.roundTimeRemaining.toFixed(0)}s left)`;
    }

    this.currentAssessment = {
      tick: ref.tick,
      aliveAllies,
      estimatedAliveEnemies,
      zoneThreat,
      primaryThreatZone,
      bombStatusSummary: `${bombStatusSummary} · ${this.currentPresence.summary} · ${this.getIglTag()}`,
      timePressure: Math.round(timePressure * 1000) / 1000,
    };

    // Refresh Inferno-style CT layered choke re-smoke & early choke contest reservations!
    this.refreshCtLayeredChokeSmokes(ownObs, ref, simTime);

    return this.currentAssessment;
  }

  private updatePostInfoReadState(
    ownObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
    simTime: number,
    estimatedAliveEnemies: number,
  ): void {
    if (ref.phase !== 'live' || estimatedAliveEnemies <= 0) {
      if (this.activeInfoPunish !== null || this.activeHeavyPushDefense !== null) {
        this.activeInfoPunish = null;
        this.activeHeavyPushDefense = null;
        this.reservationsDirty = true;
      }
      return;
    }

    // Gather fresh visually confirmed enemy sightings by sector (direct live vision + fresh team memory <= 3.5s)
    const sectorContacts: Record<
      MapSector,
      Map<number, { enemyId: number; zoneId: ZoneId; pos: Vec3; observedSimTime: number }>
    > = {
      A: new Map(),
      MID: new Map(),
      B: new Map(),
    };

    for (const rec of this.memory.values()) {
      if (rec.kind !== 'enemy_spotted' || rec.targetId === undefined) continue;
      if (this.inferredEliminatedEnemyIds.has(rec.targetId)) continue;
      if (simTime < rec.availableSimTime) continue;
      if (simTime - rec.observedSimTime > 3.5) continue;
      const pos = rec.pos ? cloneVec3(rec.pos) : findZoneCenter(this.mapMeta, rec.zoneId);
      const sec = zoneToSector(rec.zoneId, pos);
      const prev = sectorContacts[sec].get(rec.targetId);
      if (!prev || rec.observedSimTime >= prev.observedSimTime) {
        sectorContacts[sec].set(rec.targetId, {
          enemyId: rec.targetId,
          zoneId: rec.zoneId,
          pos,
          observedSimTime: rec.observedSimTime,
        });
      }
    }

    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive) continue;
      for (let e = 0; e < o.visibleEnemies.length; e++) {
        const en = o.visibleEnemies[e];
        const sec = zoneToSector(en.zoneId, en.pos);
        sectorContacts[sec].set(en.id, {
          enemyId: en.id,
          zoneId: en.zoneId,
          pos: cloneVec3(en.pos),
          observedSimTime: simTime,
        });
      }
    }

    const presence = this.currentPresence;
    const visualCountBySector: Record<MapSector, number> = {
      A: Math.max(presence.visualA, sectorContacts.A.size),
      MID: Math.max(presence.visualMid, sectorContacts.MID.size),
      B: Math.max(presence.visualB, sectorContacts.B.size),
    };
    const cueCountBySector: Record<MapSector, number> = {
      A: presence.cueCountA,
      MID: presence.cueCountMid,
      B: presence.cueCountB,
    };
    const nonVisualCuesBySector: Record<MapSector, number> = {
      A: Math.max(0, presence.cueCountA - presence.visualA),
      MID: Math.max(0, presence.cueCountMid - presence.visualMid),
      B: Math.max(0, presence.cueCountB - presence.visualB),
    };

    // Track any sector with >= 2 cues (visual + non-visual) or distant audio/death cues within 5s.
    const sectors: readonly MapSector[] = ['A', 'B', 'MID'];
    for (let i = 0; i < sectors.length; i++) {
      const sec = sectors[i];
      if (
        visualCountBySector[sec] >= 2 ||
        cueCountBySector[sec] >= 2 ||
        (visualCountBySector[sec] >= 1 && nonVisualCuesBySector[sec] >= 1)
      ) {
        this.lastSectorNonSingleCueSimTime[sec] = simTime;
      }
    }
    for (const rec of this.memory.values()) {
      if (rec.kind !== 'sound_heard' && rec.kind !== 'ally_died') continue;
      if (simTime - rec.observedSimTime > 5.0) continue;
      const pos = rec.pos ? rec.pos : findZoneCenter(this.mapMeta, rec.zoneId);
      const sec = zoneToSector(rec.zoneId, pos);
      const single =
        sectorContacts[sec].size === 1 ? Array.from(sectorContacts[sec].values())[0] : undefined;
      if (!single || distanceXZ(pos, single.pos) > 4.5) {
        this.lastSectorNonSingleCueSimTime[sec] = Math.max(
          this.lastSectorNonSingleCueSimTime[sec],
          rec.observedSimTime,
        );
      }
    }

    // Case A: Defending team (CT pre-plant, or T post-plant) spots >= 2 enemies visually in a sector!
    const isDefendingTeam =
      ref.gameMode === 'bomb_defusal' &&
      ((this.team === 'CT' && ref.objective.bombStatus !== 'planted') ||
        (this.team === 'T' && ref.objective.bombStatus === 'planted'));

    if (isDefendingTeam) {
      let bestHeavySec: MapSector | null = null;
      let bestHeavyCount = 1;
      for (let i = 0; i < sectors.length; i++) {
        const sec = sectors[i];
        if (visualCountBySector[sec] > bestHeavyCount) {
          bestHeavyCount = visualCountBySector[sec];
          bestHeavySec = sec;
        }
      }
      if (bestHeavySec !== null) {
        const prev = this.activeHeavyPushDefense;
        this.activeHeavyPushDefense = {
          sector: bestHeavySec,
          count: bestHeavyCount,
          observedAtSimTime: simTime,
        };
        if (this.activeInfoPunish && this.activeInfoPunish.sector === bestHeavySec) {
          this.activeInfoPunish = null;
        }
        if (!prev || prev.sector !== bestHeavySec || prev.count !== bestHeavyCount) {
          this.reservationsDirty = true;
        }
      } else if (
        this.activeHeavyPushDefense &&
        simTime - this.activeHeavyPushDefense.observedAtSimTime > 5.0
      ) {
        this.activeHeavyPushDefense = null;
        this.reservationsDirty = true;
      }
    } else if (this.activeHeavyPushDefense !== null) {
      this.activeHeavyPushDefense = null;
      this.reservationsDirty = true;
    }

    // Case B: Isolated lone enemy visual spotted (1 enemy in sector, NO other cues in sector within 5s,
    // >= 2 alive allies within 24m, high-coord/flex IGL, outside critical plant/defuse/post-plant)!
    // HARD BAN activeInfoPunish when bombStatus === 'planted' (time is T's weapon — NEVER pull Ts off-site!).
    if (ref.gameMode === 'bomb_defusal' && ref.objective.bombStatus === 'planted') {
      if (this.activeInfoPunish !== null) {
        this.activeInfoPunish = null;
        this.reservationsDirty = true;
      }
      return;
    }

    const highIgl =
      this._profile.team.coordination >= 0.6 || this._profile.decision.flexibility >= 0.55;
    const inCriticalClockOrEndgame =
      this.inTimeCrunch ||
      this.currentPlan.name === 'T_Advantage_LockCrossfire' ||
      this.currentPlan.name === 'CT_Advantage_LockCrossfire' ||
      this.currentPlan.name === 'T_Advantage_Sync_Collapse' ||
      this.currentPlan.name === 'CT_Advantage_Sync_Collapse' ||
      this.currentPlan.name === 'CT_Guard_Dropped_Bomb' ||
      (this.team === 'T' &&
        ref.gameMode === 'bomb_defusal' &&
        ref.objective.bombStatus === 'carried' &&
        ref.roundTimeRemaining <= 35.0);

    if (!highIgl || inCriticalClockOrEndgame) {
      if (this.activeInfoPunish !== null) {
        this.activeInfoPunish = null;
        this.reservationsDirty = true;
      }
      return;
    }

    // Validate/refresh any existing active 2v1 punish window first.
    if (this.activeInfoPunish !== null) {
      const cur = this.activeInfoPunish;
      const secContacts = sectorContacts[cur.sector];
      const stillSingleInSector =
        visualCountBySector[cur.sector] <= 1 &&
        cueCountBySector[cur.sector] <= 1 &&
        simTime - this.lastSectorNonSingleCueSimTime[cur.sector] > 5.0;
      const freshSighting = secContacts.get(cur.targetEnemyId);
      if (freshSighting) {
        cur.zoneId = freshSighting.zoneId;
        cur.pos = cloneVec3(freshSighting.pos);
        cur.lastSeenSimTime = freshSighting.observedSimTime;
      }
      const expired =
        !stillSingleInSector ||
        this.inferredEliminatedEnemyIds.has(cur.targetEnemyId) ||
        simTime >= cur.expiresAtSimTime ||
        simTime - cur.lastSeenSimTime > 4.0;
      if (expired) {
        this.activeInfoPunish = null;
        this.reservationsDirty = true;
      } else {
        return;
      }
    }

    // Look for a fresh isolated lone-enemy punish opportunity with >= 2 alive allies within 24m.
    const aliveObs = ownObs.filter((o) => o.self.alive);
    if (aliveObs.length < 2) return;

    for (let i = 0; i < sectors.length; i++) {
      const sec = sectors[i];
      if (visualCountBySector[sec] !== 1 || sectorContacts[sec].size !== 1) continue;
      if (cueCountBySector[sec] > 1) continue;
      if (simTime - this.lastSectorNonSingleCueSimTime[sec] <= 5.0) continue;

      const contact = Array.from(sectorContacts[sec].values())[0]!;
      let nearbyAllies = 0;
      for (let a = 0; a < aliveObs.length; a++) {
        if (distanceXZ(aliveObs[a].self.pos, contact.pos) <= 24.0) {
          nearbyAllies++;
        }
      }
      if (nearbyAllies >= 2) {
        this.activeInfoPunish = {
          targetEnemyId: contact.enemyId,
          sector: sec,
          zoneId: contact.zoneId,
          pos: cloneVec3(contact.pos),
          startedAtSimTime: simTime,
          expiresAtSimTime: simTime + 4.5,
          lastSeenSimTime: contact.observedSimTime,
        };
        this.reservationsDirty = true;
        return;
      }
    }
  }

  private buildPlan(
    name: string,
    targetSite: 'A' | 'B' | null,
    objectiveSummary: string,
    tick: number,
    reason: string,
    replanCount: number,
    simTime = 0,
    aliveCount = 5,
  ): TeamPlan {
    this.reservations = this.buildReservationsForPlan(name, targetSite);
    this.chooseEntryStyle(name, aliveCount);
    const needsSyncWait =
      !this.inTimeCrunch &&
      (name === 'T_Execute_Stage' ||
        name === 'CT_Retake_Stage' ||
        (this.currentEntryStyle === 'lineup_execute' &&
          (name === 'T_Split_A' || name === 'T_Execute_B' || name === 'CT_Retake_Execute')));
    this.executeSyncReady = !needsSyncWait;
    this.executeSyncStartSimTime = needsSyncWait ? simTime : -1;

    return {
      id: `${this.team}_${name}_${replanCount}`,
      name,
      targetSite,
      objectiveSummary,
      selectedAtTick: tick,
      reason: this.withIglTag(`${reason} (${this.currentPresence.summary})`),
      replanCount,
      reservations: this.reservations.map((r) => ({ ...r })),
      executeSyncReady: this.executeSyncReady,
      activeFlashCallouts: this.activeFlashCallouts.map((c) => ({
        ...c,
        estimatedPopPos: cloneVec3(c.estimatedPopPos),
      })),
    };
  }

  selectPlan(observations: TeamStructuredObservation[]): TeamPlan {
    const ownObs = this.filterOwnTeam(observations);
    if (ownObs.length === 0) return this.currentPlan;

    const assessment = this.evaluateSituation(ownObs);
    const ref = ownObs[0];
    const tick = ref.tick;
    const coord = this._profile.team.coordination;
    const rand = this._profile.decision.randomness;

    let selected: TeamPlan;
    if (ref.gameMode === 'tdm') {
      selected = this.selectTdmOpeningPlan(ref.simTime, tick, assessment, coord, rand);
    } else if (this.team === 'T') {
      selected = this.selectTOpeningPlan(ownObs, ref, tick, assessment, coord, rand);
    } else {
      selected = this.selectCtOpeningPlan(ownObs, ref, tick, assessment, coord, rand);
    }

    this.currentPlan = selected;
    this.lastPlanEvalSimTime = ref.simTime;
    this.lastAliveAlliesCount = assessment.aliveAllies;
    if (selected.name === 'TDM_Regroup_Threat') {
      this.lastTdmRegroupSwitchSimTime = ref.simTime;
    }
    return this.currentPlan;
  }

  private selectTdmOpeningPlan(
    simTime: number,
    tick: number,
    assessment: TeamAssessment,
    coord: number,
    rand: number,
  ): TeamPlan {
    const roll = this.rng.next();
    if (assessment.primaryThreatZone && coord >= 0.5 && roll > rand * 0.6) {
      return this.buildPlan(
        'TDM_Regroup_Threat',
        A_SIDE_ZONES.has(assessment.primaryThreatZone)
          ? 'A'
          : B_SIDE_ZONES.has(assessment.primaryThreatZone)
            ? 'B'
            : null,
        `Regroup onto high-threat zone ${assessment.primaryThreatZone}`,
        tick,
        `Opening TDM regroup on threat zone ${assessment.primaryThreatZone}`,
        0,
        simTime,
        assessment.aliveAllies,
      );
    }
    if (roll < 0.35 + (1 - coord) * 0.25) {
      return this.buildPlan(
        'TDM_Spread_Control',
        null,
        'Spread across A_LONG, MID, and B_TUNNEL for cross-map skirmishes',
        tick,
        'Opening TDM spread control across all three lanes',
        0,
        simTime,
        assessment.aliveAllies,
      );
    }
    if (roll < 0.62) {
      return this.buildPlan(
        'TDM_Push_A',
        'A',
        'Coordinated lane push through A_LONG and A_SHORT toward SITE_A',
        tick,
        'Opening TDM push toward A lane',
        0,
        simTime,
        assessment.aliveAllies,
      );
    }
    if (roll < 0.82) {
      return this.buildPlan(
        'TDM_Push_B',
        'B',
        'Coordinated lane push through B_TUNNEL toward SITE_B',
        tick,
        'Opening TDM push toward B lane',
        0,
        simTime,
        assessment.aliveAllies,
      );
    }
    return this.buildPlan(
      'TDM_Push_Mid',
      null,
      'Aggressive mid-lane control through MID and CT_MID',
      tick,
      'Opening TDM mid-control push',
      0,
      simTime,
      assessment.aliveAllies,
    );
  }

  private selectTOpeningPlan(
    ownObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
    tick: number,
    assessment: TeamAssessment,
    coord: number,
    rand: number,
  ): TeamPlan {
    if (ref.objective.bombStatus === 'planted') {
      const site = ref.objective.bombSite ?? 'A';
      if (assessment.aliveAllies >= 2 && assessment.estimatedAliveEnemies === 1) {
        return this.buildPlan(
          'T_Advantage_LockCrossfire',
          site,
          `Lock tight mutually-tradeable crossfire around Site ${site} (zero solo ego-peeks)`,
          tick,
          `Man-advantage (${assessment.aliveAllies}v1) post-plant at Site ${site} — locking tight <=12m crossfire`,
          0,
          ref.simTime,
          assessment.aliveAllies,
        );
      }
      const tHeavy = this.activeHeavyPushDefense;
      const tInfoSuffix = tHeavy
        ? ` [Info-read: ${tHeavy.count} enemies -> crossfire & rotate]`
        : '';
      return this.buildPlan(
        'T_PostPlant_Crossfire',
        site,
        `Hold spread post-plant crossfire angles around Site ${site}`,
        tick,
        `Bomb already planted at Site ${site} — setting T_PostPlant_Crossfire${tInfoSuffix}`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }

    if (ref.objective.bombStatus === 'dropped' && ref.objective.knownBombPos !== null) {
      const dropZone = resolveZoneAtPos(this.mapMeta, ref.objective.knownBombPos);
      return this.buildPlan(
        'T_Recover_Bomb',
        null,
        `Recover dropped bomb at ${dropZone} and escort straight to plant`,
        tick,
        `Bomb dropped in ${dropZone} — recovering immediately`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }

    // Ironclad T Pre-Plant Objective Law: never idle/stall when <= 40s or in pre-plant man-advantage!
    if (
      ref.roundTimeRemaining <= 40.0 ||
      (assessment.aliveAllies >= 2 && assessment.estimatedAliveEnemies === 1)
    ) {
      const carrierTravel = this.evaluateCarrierTravel(ownObs);
      const targetSite: 'A' | 'B' =
        ref.roundTimeRemaining < 35.0
          ? carrierTravel.nearestSite
          : this.currentPresence.weakestSite;
      const execName = targetSite === 'A' ? 'T_Split_A' : 'T_Execute_B';
      const emergencyCrunch =
        ref.roundTimeRemaining <= carrierTravel.minTravelSec + 6.0 ||
        ref.roundTimeRemaining < 22.0;
      this.inTimeCrunch = emergencyCrunch;
      const plan = this.buildPlan(
        execName,
        targetSite,
        `Active plant commit onto Site ${targetSite} (${ref.roundTimeRemaining.toFixed(0)}s left)`,
        tick,
        emergencyCrunch
          ? `Emergency plant crunch (${ref.roundTimeRemaining.toFixed(1)}s left) — committing Site ${targetSite}`
          : `Pre-plant objective push onto Site ${targetSite} (${ref.roundTimeRemaining.toFixed(0)}s left)`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
      this.executeSyncReady = true;
      return { ...plan, executeSyncReady: true };
    }

    // Anti-AWP Respect on T opening selection when enemy AWP already spotted in long sightline lane!
    const freshAwp = this.getFreshEnemyAwp(ref.simTime);
    if (
      ref.roundTimeRemaining > 35.0 &&
      freshAwp !== null &&
      T_ANTI_AWP_LONG_ZONES.has(freshAwp.zoneId)
    ) {
      const awpOnA = freshAwp.zoneId === 'A_LONG' || freshAwp.zoneId === 'SITE_A';
      const targetSite: 'A' | 'B' =
        awpOnA
          ? 'B'
          : this.currentPresence.estB > this.currentPresence.estA + 0.6
            ? 'A'
            : 'B';
      const execName = targetSite === 'B' ? 'T_Execute_B' : 'T_Split_A';
      return this.buildPlan(
        execName,
        targetSite,
        execName === 'T_Execute_B'
          ? `Close-quarters B_TUNNEL hit onto SITE_B avoiding enemy AWP in ${freshAwp.zoneId}`
          : `Narrow A_SHORT catwalk split onto SITE_A avoiding enemy AWP in ${freshAwp.zoneId}`,
        tick,
        `Enemy AWP spotted in ${freshAwp.zoneId} — choosing ${execName} [Anti-AWP avoid ${freshAwp.zoneId}]`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }

    const roll = this.rng.next();
    const defaultWeight = clamp(0.32 + coord * 0.4 - rand * 0.16, 0.22, 0.72);
    const fakeWeight = coord >= 0.55 ? 0.14 : 0.05;

    if (roll < defaultWeight) {
      return this.buildPlan(
        'T_Default_Control',
        null,
        'Opening map control across A_DOORS, T_MID, and B_TUNNEL before committing',
        tick,
        `Round ${ref.round} opening: T_Default_Control map probe (~${this.tDefaultCommitDelaySec.toFixed(0)}s pace)`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }
    if (roll < defaultWeight + fakeWeight) {
      this.tFakeStartSimTime = ref.simTime;
      if (this.rng.chance(0.5)) {
        return this.buildPlan(
          'T_Fake_A_Hit_B',
          'B',
          'Fake A_LONG smoke+flash utility while carrier + pack stage B_TUNNEL hit',
          tick,
          `Round ${ref.round} opening: T_Fake_A_Hit_B utility misdirection call`,
          0,
          ref.simTime,
          assessment.aliveAllies,
        );
      }
      return this.buildPlan(
        'T_Fake_B_Hit_A',
        'A',
        'Fake B_TUNNEL smoke+flash utility while carrier + pack stage A split hit',
        tick,
        `Round ${ref.round} opening: T_Fake_B_Hit_A utility misdirection call`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }

    const targetSite: 'A' | 'B' = this.rng.chance(0.52) ? 'A' : 'B';
    this.tExecuteStageStartSimTime = ref.simTime;
    return this.buildPlan(
      'T_Execute_Stage',
      targetSite,
      targetSite === 'A'
        ? 'Stage A_LONG + A_SHORT pinch positions before timed T_Split_A'
        : 'Stage B_TUNNEL utility + trade pack before timed T_Execute_B',
      tick,
      `Round ${ref.round} opening: staging ${targetSite === 'A' ? 'T_Split_A' : 'T_Execute_B'}`,
      0,
      ref.simTime,
      assessment.aliveAllies,
    );
  }

  private buildGuardDroppedBombPlan(
    tick: number,
    simTime: number,
    aliveAllies: number,
    replanCount: number,
  ): TeamPlan {
    const bomb = this.spottedDroppedBomb!;
    const bombZone = bomb.zoneId;
    const targetSite: 'A' | 'B' | null = A_SIDE_ZONES.has(bombZone)
      ? 'A'
      : B_SIDE_ZONES.has(bombZone)
        ? 'B'
        : null;
    const plan = this.buildPlan(
      'CT_Guard_Dropped_Bomb',
      targetSite,
      `Guard dropped C4 at ${bombZone} with cover crossfire & anti-flank seal`,
      tick,
      `Dropped C4 spotted at ${bombZone} — locking cover crossfire + flank watch`,
      replanCount,
      simTime,
      aliveAllies,
    );
    this.executeSyncReady = true;
    return { ...plan, executeSyncReady: true };
  }

  private selectCtOpeningPlan(
    ownObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
    tick: number,
    assessment: TeamAssessment,
    coord: number,
    rand: number,
  ): TeamPlan {
    if (ref.objective.bombStatus === 'planted') {
      const site = ref.objective.bombSite ?? 'A';
      return this.enterCtRetakePlan(ownObs, ref, tick, assessment, site, 0);
    }

    if (this.spottedDroppedBomb !== null) {
      return this.buildGuardDroppedBombPlan(tick, ref.simTime, assessment.aliveAllies, 0);
    }

    if (assessment.aliveAllies >= 2 && assessment.estimatedAliveEnemies === 1) {
      return this.buildPlan(
        'CT_Advantage_LockCrossfire',
        'A',
        'Lock tight mutually-tradeable CT crossfire against lone T',
        tick,
        `Man-advantage (${assessment.aliveAllies}v1) — locking tight CT crossfire`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }

    const tendency = this.getTendencyPreferredSite();
    const flex = this._profile.decision.flexibility;
    if (
      tendency.site !== null &&
      this.roundAttackHistory.length >= 2 &&
      this.rng.chance(clamp(flex * 0.32 + coord * 0.12, 0.08, 0.4))
    ) {
      const stackName = tendency.site === 'A' ? 'CT_Stack_A_Read' : 'CT_Stack_B_Read';
      return this.buildPlan(
        stackName,
        tendency.site,
        `Opening gamble stack on Site ${tendency.site} (crossfire + 1 info-spotter)`,
        tick,
        `Round ${ref.round} opening read: stacking SITE_${tendency.site} based on ${tendency.summary}`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }

    const roll = this.rng.next();
    const longControlWeight = clamp(0.26 + coord * 0.14, 0.2, 0.42);
    const midPushWeight = clamp(0.16 + flex * 0.14 - rand * 0.05, 0.1, 0.3);

    if (roll < longControlWeight) {
      return this.buildPlan(
        'CT_Long_Control_311',
        'A',
        'Proactive 3-1-1 early push & flash-fight for A_LONG/A_DOORS control (1 Mid, 1 B)',
        tick,
        `Round ${ref.round} opening: CT_Long_Control_311 proactive A_LONG fight`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }
    if (roll < longControlWeight + midPushWeight) {
      return this.buildPlan(
        'CT_Mid_Info_Push',
        null,
        'Active MID & A_SHORT info gathering while anchors hold A and B',
        tick,
        `Round ${ref.round} opening: CT_Mid_Info_Push active mid info play`,
        0,
        ref.simTime,
        assessment.aliveAllies,
      );
    }
    return this.buildPlan(
      'CT_Default_212',
      null,
      'Disciplined 2-1-2 shell: 2 A (Anchor+Rotator), 1 Mid Info, 2 B (Anchor+Rotator)',
      tick,
      `Round ${ref.round} opening: balanced CT_Default_212 shell`,
      0,
      ref.simTime,
      assessment.aliveAllies,
    );
  }

  private selectRetakePattern(
    aliveAllies: number,
    fuseRemaining: number | null,
  ): CtRetakePattern {
    if (this.inTimeCrunch || aliveAllies <= 1 || (fuseRemaining !== null && fuseRemaining < 16.0)) {
      return 'fast_group_flash';
    }
    const coord = this._profile.team.coordination;
    const rand = this._profile.decision.randomness;
    const roll = this.rng.next();
    const coordShift = clamp((coord - 0.5) * 0.14 - rand * 0.06, -0.1, 0.1);

    if (aliveAllies >= 4 && (fuseRemaining === null || fuseRemaining >= 22.0)) {
      const fastWeight = clamp(0.15 - coordShift * 0.5, 0.08, 0.25);
      const surroundWeight = clamp(0.3 + coordShift * 0.5, 0.2, 0.42);
      if (roll < fastWeight) return 'fast_group_flash';
      if (roll < fastWeight + surroundWeight) return 'three_prong_surround';
      return 'split_pincer';
    }
    if (aliveAllies === 3 && (fuseRemaining === null || fuseRemaining >= 18.0)) {
      const splitWeight = clamp(0.75 + coordShift * 0.5, 0.62, 0.86);
      return roll < splitWeight ? 'split_pincer' : 'fast_group_flash';
    }
    if (aliveAllies === 2 && (fuseRemaining === null || fuseRemaining >= 19.0)) {
      const splitWeight = clamp(0.65 + coordShift * 0.5, 0.52, 0.78);
      return roll < splitWeight ? 'split_pincer' : 'fast_group_flash';
    }
    return 'fast_group_flash';
  }

  private formatRetakePatternSummary(site: 'A' | 'B'): string {
    const distinctProngs = new Set(this.retakeProngByAgent.values()).size;
    if (this.currentRetakePattern === 'three_prong_surround') {
      return `3-prong surround retake on Site ${site}`;
    }
    if (this.currentRetakePattern === 'split_pincer') {
      return `Split pincer retake on Site ${site} (${Math.max(2, distinctProngs)} lanes)`;
    }
    return `Fast flash-group retake on Site ${site}`;
  }

  private isFlankRetakeProng(site: 'A' | 'B', prong: ZoneId): boolean {
    return site === 'B' ? prong === 'B_TUNNEL' : prong === 'A_LONG';
  }

  /**
   * Proximity-aware per-agent retake prong allocation with strict narrow-choke capacity capping.
   * Ensures CTs split naturally across 2–3 distinct entrances (never funneling 4–5 CTs through 1 narrow arch)
   * while matching each CT to their closest under-cap entrance!
   */
  private assignRetakeProngs(
    aliveObs: TeamStructuredObservation[],
    site: 'A' | 'B',
    fuseRemaining: number | null,
    pattern: CtRetakePattern,
  ): void {
    this.currentRetakePattern = pattern;
    this.currentRetakeSite = site;
    this.retakeProngByAgent.clear();
    this.retakeProngReached.clear();

    if (aliveObs.length === 0) return;

    const siteCenter = getBombSiteCenter(this.mapMeta, site);
    const prongExit = (z: ZoneId): Vec3 => getProngExitPos(this.mapMeta, z, siteCenter);
    const avgDistToProng = (z: ZoneId): number => {
      const p = prongExit(z);
      let sum = 0;
      for (let i = 0; i < aliveObs.length; i++) {
        sum += distanceXZ(aliveObs[i].self.pos, p);
      }
      return sum / aliveObs.length;
    };

    // 1. Fast flash-group rush: cluster onto the single closest flash-supported direct choke!
    if (pattern === 'fast_group_flash' || aliveObs.length <= 1) {
      const directProngs: readonly ZoneId[] =
        site === 'B' ? ['CT_MID', 'CT_SPAWN'] : ['CT_SPAWN', 'A_SHORT', 'CT_MID'];
      let bestProng = directProngs[0];
      let bestAvg = avgDistToProng(bestProng);
      for (let i = 1; i < directProngs.length; i++) {
        const avg = avgDistToProng(directProngs[i]);
        if (avg < bestAvg - 1e-6) {
          bestAvg = avg;
          bestProng = directProngs[i];
        }
      }
      for (let i = 0; i < aliveObs.length; i++) {
        this.retakeProngByAgent.set(aliveObs[i].self.id, bestProng);
      }
      return;
    }

    // 2. Choose active prongs for `split_pincer` (2 lanes) vs `three_prong_surround` (3 lanes)
    let activeProngs: ZoneId[];
    if (pattern === 'three_prong_surround' && aliveObs.length >= 3) {
      activeProngs =
        site === 'B'
          ? ['B_TUNNEL', 'CT_MID', 'CT_SPAWN']
          : ['A_LONG', 'A_SHORT', 'CT_SPAWN'];
    } else if (site === 'B') {
      const bTunnelExit = prongExit('B_TUNNEL');
      const hasFlankCandidate =
        (fuseRemaining === null || fuseRemaining >= 20.0) &&
        aliveObs.some(
          (o) =>
            o.self.zoneId === 'B_TUNNEL' ||
            o.self.zoneId === 'MID' ||
            o.self.zoneId === 'T_MID' ||
            distanceXZ(o.self.pos, bTunnelExit) <= 24.0,
        );
      const useBTunnelFlank =
        hasFlankCandidate ||
        ((fuseRemaining === null || fuseRemaining >= 23.0) && this.rng.chance(0.5));
      if (useBTunnelFlank) {
        const primary =
          avgDistToProng('CT_MID') <= avgDistToProng('CT_SPAWN') + 2.5 ? 'CT_MID' : 'CT_SPAWN';
        activeProngs = ['B_TUNNEL', primary];
      } else {
        activeProngs = ['CT_SPAWN', 'CT_MID'];
      }
    } else {
      const aLongExit = prongExit('A_LONG');
      const hasLongFlanker =
        (fuseRemaining === null || fuseRemaining >= 21.0) &&
        aliveObs.some(
          (o) =>
            o.self.zoneId === 'A_LONG' ||
            o.self.zoneId === 'A_DOORS' ||
            (o.self.zoneId === 'MID' && this.rng.chance(0.45)) ||
            distanceXZ(o.self.pos, aLongExit) <= 22.0,
        );
      if (hasLongFlanker) {
        const primary =
          avgDistToProng('A_SHORT') <= avgDistToProng('CT_SPAWN') ? 'A_SHORT' : 'CT_SPAWN';
        activeProngs = ['A_LONG', primary];
      } else {
        activeProngs = ['A_SHORT', 'CT_SPAWN'];
      }
    }

    // 3. Enforce per-choke capacity cap:
    //    - 2 CTs / 2 prongs -> cap 1 (1+1)
    //    - 3 CTs / 2 prongs -> cap 2 (2+1, NEVER >2 in one choke)
    //    - 4 CTs / 2 prongs -> cap 2 (2+2, NEVER >2 in one choke)
    //    - 4 CTs / 3 prongs -> cap 2 (2+1+1, NEVER >2 in one choke)
    //    - 5 CTs / 3 prongs -> cap 2 (2+2+1, NEVER >2 in one choke)
    //    - 5 CTs / 2 prongs -> cap 3 (3+2, at least 2 on 2nd prong)
    const capPerProng = Math.ceil(aliveObs.length / activeProngs.length);
    const prongCounts = new Map<ZoneId, number>();
    for (let i = 0; i < activeProngs.length; i++) {
      prongCounts.set(activeProngs[i], 0);
    }

    const assignedIds = new Set<number>();
    const exitPosByProng = new Map<ZoneId, Vec3>();
    for (let i = 0; i < activeProngs.length; i++) {
      exitPosByProng.set(activeProngs[i], prongExit(activeProngs[i]));
    }

    // Pass 1: Seed every active prong with its single closest unassigned CT (flank prongs seeded first
    // so whichever CT is physically nearest B_TUNNEL / A_LONG / A_SHORT naturally takes that pinch!).
    for (let p = 0; p < activeProngs.length; p++) {
      const prong = activeProngs[p];
      const exitPos = exitPosByProng.get(prong)!;
      let bestObs: TeamStructuredObservation | null = null;
      let bestDist = Infinity;
      for (let i = 0; i < aliveObs.length; i++) {
        const o = aliveObs[i];
        if (assignedIds.has(o.self.id)) continue;
        // Slight preference against assigning a defuse-kit CT onto a long flank when another CT is nearly as close
        const kitPenalty =
          this.isFlankRetakeProng(site, prong) && o.self.hasDefuseKit && aliveObs.length >= 3
            ? 6.0
            : 0;
        const d = distanceXZ(o.self.pos, exitPos) + kitPenalty;
        if (
          d < bestDist - 1e-6 ||
          (Math.abs(d - bestDist) <= 1e-6 && bestObs !== null && o.self.id < bestObs.self.id)
        ) {
          bestDist = d;
          bestObs = o;
        }
      }
      if (bestObs) {
        assignedIds.add(bestObs.self.id);
        this.retakeProngByAgent.set(bestObs.self.id, prong);
        prongCounts.set(prong, (prongCounts.get(prong) ?? 0) + 1);
      }
    }

    // Pass 2: Assign remaining CTs to their closest under-cap prong (minimizing travel distance!)
    for (let i = 0; i < aliveObs.length; i++) {
      const o = aliveObs[i];
      if (assignedIds.has(o.self.id)) continue;
      let bestProng = activeProngs[0];
      let bestScore = Infinity;
      for (let p = 0; p < activeProngs.length; p++) {
        const prong = activeProngs[p];
        const cnt = prongCounts.get(prong) ?? 0;
        if (cnt >= capPerProng) continue;
        const exitPos = exitPosByProng.get(prong)!;
        // Prefer balancing across prongs when distances are comparable
        const score = distanceXZ(o.self.pos, exitPos) + cnt * 4.0;
        if (score < bestScore - 1e-6) {
          bestScore = score;
          bestProng = prong;
        }
      }
      assignedIds.add(o.self.id);
      this.retakeProngByAgent.set(o.self.id, bestProng);
      prongCounts.set(bestProng, (prongCounts.get(bestProng) ?? 0) + 1);
    }
  }

  /**
   * 2-Stage Retake Prong Checkpoint Tracking:
   * Marks an agent's assigned prong as reached once they enter that prong zone, enter the target
   * bomb site, or arrive within <= 6.5m of the prong's mouth toward the site (or immediately on
   * time-crunch / fuse < 15s / fast_group_flash). Returns true if any checkpoint state changed.
   */
  private updateRetakeProngCheckpoints(
    aliveObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
  ): boolean {
    if (
      this.team !== 'CT' ||
      (this.currentPlan.name !== 'CT_Retake_Stage' &&
        this.currentPlan.name !== 'CT_Retake_Execute')
    ) {
      if (this.retakeProngByAgent.size > 0 || this.retakeProngReached.size > 0) {
        this.retakeProngByAgent.clear();
        this.retakeProngReached.clear();
        this.currentRetakeSite = null;
      }
      return false;
    }

    const site: 'A' | 'B' = this.currentPlan.targetSite ?? 'A';
    const siteZone: ZoneId = site === 'B' ? 'SITE_B' : 'SITE_A';
    const siteCenter = getBombSiteCenter(this.mapMeta, site);
    let changed = false;

    const aliveIds = new Set<number>(aliveObs.map((o) => o.self.id));
    for (const id of this.retakeProngByAgent.keys()) {
      if (!aliveIds.has(id)) {
        this.retakeProngByAgent.delete(id);
        this.retakeProngReached.delete(id);
        changed = true;
      }
    }

    const missingAlive = aliveObs.some((o) => !this.retakeProngByAgent.has(o.self.id));
    if (this.currentRetakeSite !== site || this.retakeProngByAgent.size === 0 || missingAlive) {
      const pattern =
        this.currentRetakeSite === site && this.retakeProngByAgent.size > 0
          ? this.currentRetakePattern
          : this.selectRetakePattern(aliveObs.length, ref.objective.fuseRemaining);
      const prevReached = new Set<number>(this.retakeProngReached);
      this.assignRetakeProngs(aliveObs, site, ref.objective.fuseRemaining, pattern);
      for (const id of prevReached) {
        if (aliveIds.has(id)) this.retakeProngReached.add(id);
      }
      changed = true;
    }

    const fuse = ref.objective.fuseRemaining;
    const forceAllReached =
      this.inTimeCrunch ||
      this.currentRetakePattern === 'fast_group_flash' ||
      (fuse !== null && fuse < 15.0);

    for (let i = 0; i < aliveObs.length; i++) {
      const o = aliveObs[i];
      if (this.retakeProngReached.has(o.self.id)) continue;
      if (forceAllReached) {
        this.retakeProngReached.add(o.self.id);
        changed = true;
        continue;
      }
      const prong = this.retakeProngByAgent.get(o.self.id);
      if (!prong) {
        this.retakeProngReached.add(o.self.id);
        changed = true;
        continue;
      }
      const exitPos = getProngExitPos(this.mapMeta, prong, siteCenter);
      if (
        o.self.zoneId === prong ||
        o.self.zoneId === siteZone ||
        distanceXZ(o.self.pos, exitPos) <= 6.5
      ) {
        this.retakeProngReached.add(o.self.id);
        changed = true;
      }
    }

    if (changed) {
      this.reservationsDirty = true;
    }
    return changed;
  }

  private enterCtRetakePlan(
    ownObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
    tick: number,
    assessment: TeamAssessment,
    site: 'A' | 'B',
    nextReplanCount: number,
  ): TeamPlan {
    const aliveObs = ownObs.filter((o) => o.self.alive);
    const fuse = ref.objective.fuseRemaining;
    const pattern = this.selectRetakePattern(aliveObs.length, fuse);
    this.assignRetakeProngs(aliveObs, site, fuse, pattern);
    const patternSummary = this.formatRetakePatternSummary(site);

    // CT Time-Budget & Objective Law: >22s brief stage (max 3.5s), <=22s or man-advantage skips staging immediately!
    const isManAdvantage =
      assessment.aliveAllies >= 2 && assessment.estimatedAliveEnemies === 1;
    const mustSkipStage =
      assessment.aliveAllies <= 1 || isManAdvantage || (fuse !== null && fuse <= 22.0);

    if (mustSkipStage) {
      const skipWhy =
        assessment.aliveAllies <= 1
          ? 'solo CT clutch'
          : isManAdvantage
            ? `man-advantage (${assessment.aliveAllies}v1)`
            : `fuse budget (${fuse?.toFixed(1)}s <= 22s)`;
      const plan = this.buildPlan(
        'CT_Retake_Execute',
        site,
        `${patternSummary}: immediate execute with defuser + multi-angle pinch`,
        tick,
        `${patternSummary} (${skipWhy}) — skipping stage for immediate CT_Retake_Execute`,
        nextReplanCount,
        ref.simTime,
        assessment.aliveAllies,
      );
      this.executeSyncReady = true;
      return { ...plan, executeSyncReady: true };
    }

    this.retakeStageStartSimTime = ref.simTime;
    return this.buildPlan(
      'CT_Retake_Stage',
      site,
      `${patternSummary}: stage CTs on assigned retake prongs outside Site ${site}`,
      tick,
      `${patternSummary} (${assessment.aliveAllies} CTs alive, fuse ${fuse?.toFixed(1) ?? '?'}s) — staging CT_Retake_Stage`,
      nextReplanCount,
      ref.simTime,
      assessment.aliveAllies,
    );
  }

  private countAgentsNearAssignedPos(
    ownObs: TeamStructuredObservation[],
    maxDist: number,
    fallbackSiteZone?: ZoneId,
  ): number {
    let staged = 0;
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive) continue;
      const a = this.assignmentsByAgent.get(o.self.id);
      if (a && distanceXZ(o.self.pos, a.targetPos) <= maxDist) {
        staged++;
      } else if (fallbackSiteZone && o.self.zoneId === fallbackSiteZone) {
        staged++;
      }
    }
    return staged;
  }

  private updateExecuteBarrierSync(ownObs: TeamStructuredObservation[], simTime: number): void {
    if (this.executeSyncReady) return;
    if (this.inTimeCrunch) {
      this.executeSyncReady = true;
      this.syncPlanAttachments();
      return;
    }

    const syncElapsed =
      this.executeSyncStartSimTime >= 0 ? Math.max(0, simTime - this.executeSyncStartSimTime) : 99;
    if (syncElapsed >= 3.5) {
      this.executeSyncReady = true;
      this.syncPlanAttachments();
      return;
    }

    // Check if all alive lineup_execute throwers have reached their standPos!
    let lineupThrowerCount = 0;
    let readyCount = 0;
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive) continue;
      const a = this.assignmentsByAgent.get(o.self.id);
      if (a?.tacticalDirective === 'lineup_execute' && a.lineupId) {
        const lineup = this.mapMeta.lineups?.find((l) => l.id === a.lineupId);
        if (lineup && countAgentUtility(o, lineup.utility) > 0) {
          lineupThrowerCount++;
          if (distanceXZ(o.self.pos, lineup.standPos) <= 2.4) {
            readyCount++;
          }
        }
      }
    }

    if (lineupThrowerCount === 0 || readyCount >= lineupThrowerCount) {
      this.executeSyncReady = true;
      this.syncPlanAttachments();
    }
  }

  private evaluateCarrierTravel(ownObs: TeamStructuredObservation[]): {
    nearestSite: 'A' | 'B';
    minTravelSec: number;
    travelA: number;
    travelB: number;
  } {
    const aliveObs = ownObs.filter((o) => o.self.alive);
    const carrier = aliveObs.find((o) => o.self.hasBomb) ?? aliveObs[0] ?? ownObs[0];
    const pos = carrier ? carrier.self.pos : findZoneCenter(this.mapMeta, 'T_SPAWN');
    const travelA = distanceXZ(pos, getBombSiteCenter(this.mapMeta, 'A')) / EFFECTIVE_RUN_SPEED;
    const travelB = distanceXZ(pos, getBombSiteCenter(this.mapMeta, 'B')) / EFFECTIVE_RUN_SPEED;
    return {
      nearestSite: travelA <= travelB ? 'A' : 'B',
      minTravelSec: Math.min(travelA, travelB),
      travelA,
      travelB,
    };
  }

  private evaluateDefuserTimeBudget(
    ownObs: TeamStructuredObservation[],
    bombPos: Vec3,
  ): { defuseTimeSec: number; travelSec: number; stickCrunch: boolean } {
    const aliveObs = ownObs.filter((o) => o.self.alive);
    if (aliveObs.length === 0) {
      return { defuseTimeSec: 10, travelSec: 0, stickCrunch: false };
    }
    let best = aliveObs[0];
    let bestScore = Infinity;
    for (const o of aliveObs) {
      const score =
        distanceXZ(o.self.pos, bombPos) -
        (o.self.hasDefuseKit ? 12 : 0) -
        (o.self.smokes > 0 ? 4 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = o;
      }
    }
    const defuseTimeSec = best.self.hasDefuseKit ? 5.0 : 10.0;
    const travelSec = distanceXZ(best.self.pos, bombPos) / EFFECTIVE_RUN_SPEED;
    const fuse = ownObs[0].objective.fuseRemaining;
    const stickCrunch = fuse !== null && fuse <= defuseTimeSec + travelSec + 2.5;
    return { defuseTimeSec, travelSec, stickCrunch };
  }

  private findFreshLoneEnemyPinpoint(
    ownObs: TeamStructuredObservation[],
    simTime: number,
  ): LoneEnemyPinpoint | null {
    // 1. Live direct visual contact by any surviving teammate
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive || o.visibleEnemies.length === 0) continue;
      const e = o.visibleEnemies[0];
      return {
        pos: cloneVec3(e.pos),
        zoneId: e.zoneId,
        source: `visual by ally #${o.self.id}`,
        isDefuseStart: false,
        isDirectVision: true,
      };
    }

    // 2. Fresh shared visual contact in team memory (<= 2.8s old, post comm delay)
    let bestVisual: MemoryRecord | null = null;
    for (const rec of this.memory.values()) {
      if (rec.kind !== 'enemy_spotted' || !rec.pos) continue;
      if (simTime < rec.availableSimTime) continue;
      if (simTime - rec.observedSimTime > 2.8) continue;
      if (!bestVisual || rec.observedSimTime > bestVisual.observedSimTime) {
        bestVisual = rec;
      }
    }
    if (bestVisual && bestVisual.pos) {
      return {
        pos: cloneVec3(bestVisual.pos),
        zoneId: bestVisual.zoneId,
        source: 'fresh team sighting',
        isDefuseStart: false,
        isDirectVision: true,
      };
    }

    // 3. Defuse start or fresh hostile gunshot / footstep (<= 2.8s old)
    let bestAudio: LoneEnemyPinpoint | null = null;
    let bestScore = -1;
    const refObs = ownObs[0];
    const bombPos = refObs?.objective.knownBombPos;
    const enemyTeam: Team = this.team === 'CT' ? 'T' : 'CT';
    const roundElapsed = refObs ? this.getEffectiveTimingElapsed(refObs) : 999;
    const ownSelfById = new Map<number, { alive: boolean; pos: Vec3 }>();
    for (let a = 0; a < ownObs.length; a++) {
      ownSelfById.set(ownObs[a].self.id, { alive: ownObs[a].self.alive, pos: ownObs[a].self.pos });
    }
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive) continue;
      const mergedMates: Array<{ alive: boolean; pos: Vec3 }> = [];
      const seenIds = new Set<number>([o.self.id]);
      for (let t = 0; t < o.teammates.length; t++) {
        const m = o.teammates[t];
        if (!seenIds.has(m.id)) {
          seenIds.add(m.id);
          mergedMates.push({ alive: m.alive, pos: m.pos });
        }
      }
      for (const [id, ally] of ownSelfById.entries()) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          mergedMates.push(ally);
        }
      }
      for (let s = 0; s < o.heardSounds.length; s++) {
        const snd = o.heardSounds[s];
        if (snd.ageSeconds > 2.8) continue;
        if (snd.kind === 'defuse_start') {
          const p = bombPos ? cloneVec3(bombPos) : cloneVec3(snd.estimatedPos);
          return {
            pos: p,
            zoneId: resolveZoneAtPos(this.mapMeta, p),
            source: 'defuse_start sound',
            isDefuseStart: true,
            isDirectVision: false,
          };
        }
        if ((snd.kind === 'gunshot' || snd.kind === 'footstep') && snd.intensity >= 0.3) {
          if (
            isLikelyAllySoundTrail(
              snd.estimatedPos,
              snd.kind,
              snd.ageSeconds,
              o.self.pos,
              mergedMates,
            )
          ) {
            continue;
          }
          if (
            snd.kind === 'footstep' &&
            roundElapsed < 25 &&
            !canEnemyPhysicallyBeAt(this.mapMeta, enemyTeam, snd.estimatedPos, roundElapsed, 0.8)
          ) {
            continue;
          }
          const score = (snd.kind === 'gunshot' ? 1.5 : 1.0) + snd.intensity - snd.ageSeconds * 0.25;
          if (score > bestScore) {
            bestScore = score;
            const p = cloneVec3(snd.estimatedPos);
            bestAudio = {
              pos: p,
              zoneId: resolveZoneAtPos(this.mapMeta, p),
              source: `${snd.kind} heard`,
              isDefuseStart: false,
              isDirectVision: false,
            };
          }
        }
      }
    }

    return bestAudio;
  }

  updatePlan(observations: TeamStructuredObservation[]): TeamPlan {
    const ownObs = this.filterOwnTeam(observations);
    if (ownObs.length === 0) return this.currentPlan;

    const assessment = this.evaluateSituation(ownObs);
    const ref = ownObs[0];

    if (
      this.currentPlan.id === 'init' ||
      this.currentPlan.id.startsWith(`round_${ref.round}_pending`)
    ) {
      return this.selectPlan(ownObs);
    }

    const simTime = ref.simTime;
    const tick = ref.tick;
    const flex = this._profile.decision.flexibility;
    const rand = this._profile.decision.randomness;
    const coord = this._profile.team.coordination;
    const intervalSec = Math.max(0.25, this._profile.decision.planningIntervalMs / 1000);

    const laneA = this.summarizeLaneIntel(A_SIDE_ZONES, simTime);
    const laneB = this.summarizeLaneIntel(B_SIDE_ZONES, simTime);
    const presence = this.currentPresence;
    const allyLostThisStep = assessment.aliveAllies < this.lastAliveAlliesCount;
    this.lastAliveAlliesCount = assessment.aliveAllies;

    this.updateExecuteBarrierSync(ownObs, simTime);
    this.syncPlanAttachments();

    // 1. Urgent objective, Man-Advantage Endgame (2v1/3v1/4v1), time-budget crunch, and multi-stage transitions!
    if (ref.gameMode === 'bomb_defusal') {
      const obj = ref.objective;

      // =========================================================================
      // IRONCLAD CS OBJECTIVE OWNERSHIP LAW & MAN-ADVANTAGE ENDGAME PROTOCOL
      // - T owns the clock ONLY when bombStatus === 'planted' (`T_Advantage_LockCrossfire`
      //   is STRICTLY FORBIDDEN before bomb plant!).
      // - CT owns the clock ONLY when bombStatus !== 'planted' (`CT_Advantage_LockCrossfire`
      //   is STRICTLY FORBIDDEN once bomb is planted!).
      // =========================================================================
      if (assessment.aliveAllies >= 2 && assessment.estimatedAliveEnemies === 1) {
        const prevPinpoint = this.loneEnemyPinpoint;
        const pinpoint = this.findFreshLoneEnemyPinpoint(ownObs, simTime);
        this.loneEnemyPinpoint = pinpoint;

        // CASE A: T POST-PLANT MAN-ADVANTAGE (T owns clock -> LockCrossfire / Sync_Collapse)
        if (this.team === 'T' && obj.bombStatus === 'planted') {
          this.inTimeCrunch = false;
          const fuse = obj.fuseRemaining;
          const bombSite: 'A' | 'B' =
            obj.bombSite ??
            this.currentPlan.targetSite ??
            (presence.estB > presence.estA ? 'B' : 'A');
          const bombAnchorPos = obj.knownBombPos ?? getBombSiteCenter(this.mapMeta, bombSite);
          const pinpointTooFarOffSite =
            pinpoint !== null &&
            !pinpoint.isDefuseStart &&
            distanceXZ(pinpoint.pos, bombAnchorPos) > 22.0;
          const forceLockTimePlay =
            pinpointTooFarOffSite ||
            (fuse !== null &&
              ((fuse < 8.0 && !pinpoint?.isDefuseStart) ||
                (fuse < 16.0 && !pinpoint?.isDefuseStart && !pinpoint?.isDirectVision)));

          if (pinpoint !== null && !forceLockTimePlay) {
            const movedPinpoint =
              !prevPinpoint || distanceXZ(prevPinpoint.pos, pinpoint.pos) > 2.5;
            if (this.currentPlan.name !== 'T_Advantage_Sync_Collapse') {
              this.executeSyncReady = true;
              this.currentPlan = this.buildPlan(
                'T_Advantage_Sync_Collapse',
                bombSite,
                `ALL ${assessment.aliveAllies} Ts collapse synchronously on lone CT at ${pinpoint.zoneId}`,
                tick,
                `Man-advantage (${assessment.aliveAllies}v1) post-plant: lone CT pinpointed at ${pinpoint.zoneId} (${pinpoint.source}) — ALL Ts collapsing synchronously`,
                this.currentPlan.replanCount + 1,
                simTime,
                assessment.aliveAllies,
              );
              this.executeSyncReady = true;
              this.syncPlanAttachments();
              this.lastPlanEvalSimTime = simTime;
              return this.currentPlan;
            }
            if (movedPinpoint) {
              this.reservationsDirty = true;
            }
            return this.currentPlan;
          }

          if (this.currentPlan.name !== 'T_Advantage_LockCrossfire') {
            this.executeSyncReady = true;
            this.currentPlan = this.buildPlan(
              'T_Advantage_LockCrossfire',
              bombSite,
              `Lock tight mutually-tradeable crossfire around Site ${bombSite} (zero solo ego-peeks)`,
              tick,
              forceLockTimePlay
                ? `Man-advantage (${assessment.aliveAllies}v1) low fuse (${fuse?.toFixed(1)}s) — locking tight crossfire to play time`
                : `Man-advantage (${assessment.aliveAllies}v1) post-plant lone CT unlocated — pulling all Ts into tight <=12m crossfire`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.executeSyncReady = true;
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          return this.currentPlan;
        }

        // CASE B: T PRE-PLANT MAN-ADVANTAGE (CT owns clock -> NEVER LockCrossfire! Recover or Plant IMMEDIATELY!)
        if (this.team === 'T' && obj.bombStatus !== 'planted') {
          if (obj.bombStatus === 'dropped' && obj.knownBombPos !== null) {
            if (this.currentPlan.name !== 'T_Recover_Bomb') {
              const dropZone = resolveZoneAtPos(this.mapMeta, obj.knownBombPos);
              this.executeSyncReady = true;
              this.inTimeCrunch = ref.roundTimeRemaining < 22.0;
              this.currentPlan = this.buildPlan(
                'T_Recover_Bomb',
                null,
                `Man-advantage (${assessment.aliveAllies}v1) bomb dropped at ${dropZone} — recover & escort straight to plant`,
                tick,
                `Man-advantage (${assessment.aliveAllies}v1) pre-plant: bomb dropped in ${dropZone} — switching immediately to T_Recover_Bomb`,
                this.currentPlan.replanCount + 1,
                simTime,
                assessment.aliveAllies,
              );
              this.executeSyncReady = true;
              this.syncPlanAttachments();
              this.lastPlanEvalSimTime = simTime;
            }
            return this.currentPlan;
          }

          const carrierTravel = this.evaluateCarrierTravel(ownObs);
          const emergencyPlantCrunch =
            ref.roundTimeRemaining <= carrierTravel.minTravelSec + 6.0 ||
            ref.roundTimeRemaining < 22.0;
          this.inTimeCrunch = emergencyPlantCrunch;
          const urgentPlantClock =
            emergencyPlantCrunch ||
            ref.roundTimeRemaining <= 40.0 ||
            ref.roundTimeRemaining <= carrierTravel.minTravelSec + 10.0;

          const preferredSite: 'A' | 'B' =
            ref.roundTimeRemaining < 35.0
              ? carrierTravel.nearestSite
              : presence.weakestSite;
          const plantPlanName = preferredSite === 'A' ? 'T_Split_A' : 'T_Execute_B';

          // If lone CT is freshly pinpointed (<2.8s) with comfortable clock (>40s),
          // remaining Ts collapse synchronously while carrier STILL plants on open site!
          if (pinpoint !== null && !urgentPlantClock) {
            const movedPinpoint =
              !prevPinpoint || distanceXZ(prevPinpoint.pos, pinpoint.pos) > 2.5;
            if (this.currentPlan.name !== 'T_Advantage_Sync_Collapse') {
              this.executeSyncReady = true;
              this.currentPlan = this.buildPlan(
                'T_Advantage_Sync_Collapse',
                preferredSite,
                `Man-advantage (${assessment.aliveAllies}v1) pre-plant: collapse on lone CT at ${pinpoint.zoneId} while carrier plants Site ${preferredSite}`,
                tick,
                `Man-advantage (${assessment.aliveAllies}v1) pre-plant: lone CT pinpointed at ${pinpoint.zoneId} (${pinpoint.source}) — collapsing while carrier plants Site ${preferredSite}`,
                this.currentPlan.replanCount + 1,
                simTime,
                assessment.aliveAllies,
              );
              this.executeSyncReady = true;
              this.syncPlanAttachments();
              this.lastPlanEvalSimTime = simTime;
              return this.currentPlan;
            }
            if (movedPinpoint) {
              this.reservationsDirty = true;
            }
            return this.currentPlan;
          }

          // No fresh CT pinpoint (or <=40s clock): push carrier + active escort straight to site to PLANT IMMEDIATELY!
          const alreadyPlanting =
            (this.currentPlan.name === 'T_Split_A' || this.currentPlan.name === 'T_Execute_B') &&
            (ref.roundTimeRemaining >= 35.0 ||
              this.currentPlan.targetSite === carrierTravel.nearestSite);
          if (!alreadyPlanting || !this.executeSyncReady) {
            this.executeSyncReady = true;
            this.currentPlan = this.buildPlan(
              plantPlanName,
              preferredSite,
              `Man-advantage (${assessment.aliveAllies}v1) pre-plant: carrier plants Site ${preferredSite} immediately with active escort`,
              tick,
              emergencyPlantCrunch
                ? `Emergency plant crunch (${ref.roundTimeRemaining.toFixed(1)}s left, ${assessment.aliveAllies}v1) — pushing carrier onto Site ${preferredSite} to stick plant`
                : `Man-advantage (${assessment.aliveAllies}v1) pre-plant (${ref.roundTimeRemaining.toFixed(0)}s left): pushing carrier & escort onto Site ${preferredSite} to plant immediately`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.executeSyncReady = true;
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          return this.currentPlan;
        }

        // CASE C: CT POST-PLANT MAN-ADVANTAGE (T owns clock -> NEVER LockCrossfire! Immediate CT_Retake_Execute!)
        if (this.team === 'CT' && obj.bombStatus === 'planted') {
          const site: 'A' | 'B' =
            obj.bombSite ??
            (presence.estB > presence.estA || laneB.threat > laneA.threat ? 'B' : 'A');
          const bombPos = obj.knownBombPos ?? getBombSiteCenter(this.mapMeta, site);
          const defuseBudget = this.evaluateDefuserTimeBudget(ownObs, bombPos);
          this.inTimeCrunch = defuseBudget.stickCrunch;

          const movedPinpoint =
            pinpoint !== null &&
            (!prevPinpoint || distanceXZ(prevPinpoint.pos, pinpoint.pos) > 2.5);
          if (
            this.currentPlan.name !== 'CT_Retake_Execute' ||
            this.currentPlan.targetSite !== site
          ) {
            const aliveObs = ownObs.filter((o) => o.self.alive);
            const pattern = this.selectRetakePattern(aliveObs.length, obj.fuseRemaining);
            this.assignRetakeProngs(aliveObs, site, obj.fuseRemaining, pattern);
            const patternSummary = this.formatRetakePatternSummary(site);
            this.executeSyncReady = true;
            this.currentPlan = this.buildPlan(
              'CT_Retake_Execute',
              site,
              `${patternSummary} (${assessment.aliveAllies}v1): defuser + aggressive collapse/pinch`,
              tick,
              `${patternSummary} — man-advantage (${assessment.aliveAllies}v1) immediate CT_Retake_Execute`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.executeSyncReady = true;
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          if (!this.executeSyncReady) {
            this.executeSyncReady = true;
            this.syncPlanAttachments();
          }
          if (movedPinpoint) {
            this.reservationsDirty = true;
          }
          return this.currentPlan;
        }

        // CASE D: CT PRE-PLANT MAN-ADVANTAGE (CT owns clock -> LockCrossfire / Sync_Collapse;
        // if dropped C4 is spotted, prefer Smart CT_Guard_Dropped_Bomb cover crossfire + anti-flank!)
        if (this.team === 'CT' && obj.bombStatus !== 'planted' && this.spottedDroppedBomb === null) {
          this.inTimeCrunch = false;
          const anchorSite: 'A' | 'B' =
            obj.bombSite ??
            this.currentPlan.targetSite ??
            (presence.estB > presence.estA ? 'B' : 'A');

          if (pinpoint !== null) {
            const movedPinpoint =
              !prevPinpoint || distanceXZ(prevPinpoint.pos, pinpoint.pos) > 2.5;
            if (this.currentPlan.name !== 'CT_Advantage_Sync_Collapse') {
              this.executeSyncReady = true;
              this.currentPlan = this.buildPlan(
                'CT_Advantage_Sync_Collapse',
                anchorSite,
                `ALL ${assessment.aliveAllies} CTs collapse synchronously on lone T at ${pinpoint.zoneId}`,
                tick,
                `Man-advantage (${assessment.aliveAllies}v1) pre-plant: lone T pinpointed at ${pinpoint.zoneId} (${pinpoint.source}) — ALL CTs collapsing synchronously`,
                this.currentPlan.replanCount + 1,
                simTime,
                assessment.aliveAllies,
              );
              this.executeSyncReady = true;
              this.syncPlanAttachments();
              this.lastPlanEvalSimTime = simTime;
              return this.currentPlan;
            }
            if (movedPinpoint) {
              this.reservationsDirty = true;
            }
            return this.currentPlan;
          }

          if (this.currentPlan.name !== 'CT_Advantage_LockCrossfire') {
            this.executeSyncReady = true;
            this.currentPlan = this.buildPlan(
              'CT_Advantage_LockCrossfire',
              anchorSite,
              `Lock tight mutually-tradeable CT crossfire around ${obj.bombStatus === 'dropped' ? 'dropped bomb' : `Site ${anchorSite}`} (zero solo ego-peeks)`,
              tick,
              `Man-advantage (${assessment.aliveAllies}v1) pre-plant lone T unlocated — pulling all CTs into tight <=12m crossfire`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.executeSyncReady = true;
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          return this.currentPlan;
        }
      }

      if (obj.bombStatus === 'planted') {
        const site: 'A' | 'B' =
          obj.bombSite ?? (presence.estB > presence.estA || laneB.threat > laneA.threat ? 'B' : 'A');
        const bombPos = obj.knownBombPos ?? getBombSiteCenter(this.mapMeta, site);

        if (this.team === 'CT') {
          const defuseBudget = this.evaluateDefuserTimeBudget(ownObs, bombPos);
          this.inTimeCrunch = defuseBudget.stickCrunch;

          const isRetakingSite =
            (this.currentPlan.name === 'CT_Retake_Stage' ||
              this.currentPlan.name === 'CT_Retake_Execute') &&
            this.currentPlan.targetSite === site;

          if (!isRetakingSite) {
            this.currentPlan = this.enterCtRetakePlan(
              ownObs,
              ref,
              tick,
              assessment,
              site,
              this.currentPlan.replanCount + 1,
            );
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }

          this.updateRetakeProngCheckpoints(
            ownObs.filter((o) => o.self.alive),
            ref,
          );

          if (this.currentPlan.name === 'CT_Retake_Stage') {
            if (this.retakeStageStartSimTime < 0) {
              this.retakeStageStartSimTime = simTime;
            }
            const stageElapsed = Math.max(0, simTime - this.retakeStageStartSimTime);
            const fuse = obj.fuseRemaining;
            const stagedCount = this.countAgentsNearAssignedPos(
              ownObs,
              4.8,
              site === 'A' ? 'SITE_A' : 'SITE_B',
            );
            const needStaged = Math.min(2, Math.max(1, assessment.aliveAllies));
            const readyToExecute =
              defuseBudget.stickCrunch ||
              assessment.aliveAllies <= 1 ||
              (fuse !== null && fuse <= 22.0) ||
              (stagedCount >= needStaged && stageElapsed >= 0.45) ||
              stageElapsed >= 3.5;

            if (readyToExecute) {
              const triggerDesc = defuseBudget.stickCrunch
                ? `Stick-defuse crunch (fuse ${fuse?.toFixed(1)}s, defuse ${defuseBudget.defuseTimeSec}s)`
                : fuse !== null && fuse <= 22.0
                  ? `fuse budget (${fuse.toFixed(1)}s <= 22s)`
                  : assessment.aliveAllies <= 1
                    ? 'solo CT remaining'
                    : stagedCount >= needStaged
                      ? `${stagedCount} CTs staged`
                      : `staging window (${stageElapsed.toFixed(1)}s) complete`;

              const patternSummary = this.formatRetakePatternSummary(site);
              this.executeSyncReady = true;
              this.currentPlan = this.buildPlan(
                'CT_Retake_Execute',
                site,
                `${patternSummary}: synchronized multi-prong execute with defuser + aggressive cover`,
                tick,
                `${patternSummary} (${triggerDesc}) — launching CT_Retake_Execute`,
                this.currentPlan.replanCount + 1,
                simTime,
                assessment.aliveAllies,
              );
              this.lastPlanEvalSimTime = simTime;
              return this.currentPlan;
            }
          }

          if (defuseBudget.stickCrunch && !this.executeSyncReady) {
            this.executeSyncReady = true;
            this.reservationsDirty = true;
            this.syncPlanAttachments();
          }
          return this.currentPlan;
        }

        // T Side Post-Plant Crossfire (with <12s fuse time-playing awareness & Case A heavy-retake info-read!)
        this.inTimeCrunch = false;
        const tHeavyPush = this.activeHeavyPushDefense;
        const tInfoReadSuffix = tHeavyPush
          ? ` [Info-read: ${tHeavyPush.count} enemies -> crossfire & rotate]`
          : '';
        if (
          this.team === 'T' &&
          (this.currentPlan.name !== 'T_PostPlant_Crossfire' ||
            this.currentPlan.targetSite !== site)
        ) {
          this.currentPlan = this.buildPlan(
            'T_PostPlant_Crossfire',
            site,
            `Spread across distinct crossfire angles around Site ${site}; seal choke & swing on defuse`,
            tick,
            `Bomb planted at Site ${site} — switching T to spread T_PostPlant_Crossfire${tInfoReadSuffix}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }
        if (tHeavyPush && !this.currentPlan.reason.includes(tInfoReadSuffix.trim())) {
          const baseReason = stripInfoReadTag(stripIglTag(this.currentPlan.reason));
          this.currentPlan = {
            ...this.currentPlan,
            reason: this.withIglTag(`${baseReason}${tInfoReadSuffix}`),
          };
          this.syncPlanAttachments();
        }
        return this.currentPlan;
      }

      // T Side: Emergency Plant Crunch, Mandatory Commit, Dropped Bomb, Staging, Fakes
      if (this.team === 'T') {
        if (
          obj.bombStatus === 'dropped' &&
          obj.knownBombPos !== null &&
          this.currentPlan.name !== 'T_Recover_Bomb'
        ) {
          const dropZone = resolveZoneAtPos(this.mapMeta, obj.knownBombPos);
          this.currentPlan = this.buildPlan(
            'T_Recover_Bomb',
            null,
            `Recover dropped bomb at ${dropZone} with trade cover`,
            tick,
            `Bomb dropped in ${dropZone} — switching to T_Recover_Bomb`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        if (obj.bombStatus === 'carried' && this.currentPlan.name === 'T_Recover_Bomb') {
          const nextSite: 'A' | 'B' = presence.estA <= presence.estB ? 'A' : 'B';
          const planName = nextSite === 'A' ? 'T_Split_A' : 'T_Execute_B';
          this.currentPlan = this.buildPlan(
            planName,
            nextSite,
            `Bomb recovered — committing onto weaker-defended Site ${nextSite}`,
            tick,
            `Bomb recovered — pivoting to ${planName}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        // Ironclad T Pre-Plant Safety Guard: NEVER remain in passive crossfire or post-plant plans before plant!
        if (
          obj.bombStatus === 'carried' &&
          (this.currentPlan.name === 'T_Advantage_LockCrossfire' ||
            this.currentPlan.name === 'T_Advantage_Sync_Collapse' ||
            this.currentPlan.name === 'T_PostPlant_Crossfire')
        ) {
          const travel = this.evaluateCarrierTravel(ownObs);
          const nextSite: 'A' | 'B' =
            ref.roundTimeRemaining < 35.0 ? travel.nearestSite : presence.weakestSite;
          const execName = nextSite === 'A' ? 'T_Split_A' : 'T_Execute_B';
          this.executeSyncReady = true;
          this.currentPlan = this.buildPlan(
            execName,
            nextSite,
            `Pre-plant objective push: carrier & escort move straight onto Site ${nextSite} to plant`,
            tick,
            `Bomb not planted — exiting ${this.currentPlan.name} to actively plant Site ${nextSite}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.executeSyncReady = true;
          this.syncPlanAttachments();
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        // Anti-AWP Respect: immediately avoid spotted enemy AWP holding long-range sightline lanes (>35s left)!
        if (obj.bombStatus === 'carried' && ref.roundTimeRemaining > 35.0) {
          const freshAwp = this.getFreshEnemyAwp(simTime);
          if (freshAwp !== null && T_ANTI_AWP_LONG_ZONES.has(freshAwp.zoneId)) {
            this.ensureAntiAwpSmokeReservation(simTime);
            const awpOnA = freshAwp.zoneId === 'A_LONG' || freshAwp.zoneId === 'SITE_A';
            const awpOnMid = freshAwp.zoneId === 'MID' || freshAwp.zoneId === 'CT_MID';
            const desiredPlan: 'T_Execute_B' | 'T_Split_A' = awpOnA
              ? 'T_Execute_B'
              : awpOnMid && presence.estB > presence.estA + 0.6
                ? 'T_Split_A'
                : 'T_Execute_B';
            const desiredSite: 'A' | 'B' = desiredPlan === 'T_Execute_B' ? 'B' : 'A';
            const antiAwpTag = `[Anti-AWP avoid ${freshAwp.zoneId}]`;

            const conflictsWithAwp =
              this.currentPlan.name === 'T_Default_Control' ||
              (awpOnA &&
                (this.currentPlan.name === 'T_Split_A' ||
                  (this.currentPlan.name === 'T_Execute_Stage' &&
                    this.currentPlan.targetSite === 'A'))) ||
              (awpOnMid &&
                this.currentPlan.name === 'T_Execute_Stage' &&
                this.currentPlan.targetSite !== desiredSite);

            if (conflictsWithAwp) {
              this.currentPlan = this.buildPlan(
                desiredPlan,
                desiredSite,
                desiredPlan === 'T_Execute_B'
                  ? `Close-quarters B_TUNNEL hit onto SITE_B avoiding enemy AWP in ${freshAwp.zoneId}`
                  : `Narrow A_SHORT catwalk split onto SITE_A avoiding enemy AWP in ${freshAwp.zoneId}`,
                tick,
                `Enemy AWP spotted holding ${freshAwp.zoneId} — executing ${desiredPlan} ${antiAwpTag}`,
                this.currentPlan.replanCount + 1,
                simTime,
                assessment.aliveAllies,
              );
              this.lastPlanEvalSimTime = simTime;
              return this.currentPlan;
            }

            if (!this.currentPlan.reason.includes(antiAwpTag)) {
              this.currentPlan = {
                ...this.currentPlan,
                reason: this.withIglTag(`${stripIglTag(this.currentPlan.reason)} ${antiAwpTag}`),
              };
              this.syncPlanAttachments();
            }
          }
        }

        // Strict T Round-Clock Time Budget!
        const carrierTravel = this.evaluateCarrierTravel(ownObs);
        const emergencyPlantCrunch =
          ref.roundTimeRemaining <= carrierTravel.minTravelSec + 6.0 ||
          ref.roundTimeRemaining < 22.0;
        const hardNoStallDeadline = ref.roundTimeRemaining <= 40.0;
        const mandatoryCommit =
          ref.roundTimeRemaining <= 50.0 ||
          ref.roundTimeRemaining <= carrierTravel.minTravelSec + 18.0;

        this.inTimeCrunch = emergencyPlantCrunch;

        if (emergencyPlantCrunch && obj.bombStatus === 'carried') {
          const nearest = carrierTravel.nearestSite;
          const crunchPlanName = nearest === 'A' ? 'T_Split_A' : 'T_Execute_B';
          if (this.currentPlan.name !== crunchPlanName || !this.executeSyncReady) {
            this.executeSyncReady = true;
            this.currentPlan = this.buildPlan(
              crunchPlanName,
              nearest,
              `Emergency plant crunch (${ref.roundTimeRemaining.toFixed(1)}s left): sprint to nearest Site ${nearest} and stick plant`,
              tick,
              `Emergency plant crunch (${ref.roundTimeRemaining.toFixed(1)}s left, travel ${carrierTravel.minTravelSec.toFixed(1)}s) — committing nearest Site ${nearest}`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.executeSyncReady = true;
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          return this.currentPlan;
        }

        // Hard <= 40s No-Stall Guarantee: T NEVER stalls past 40s remaining in ANY unplanted state!
        if (hardNoStallDeadline && obj.bombStatus === 'carried') {
          const isActivePlantPlan =
            this.currentPlan.name === 'T_Split_A' || this.currentPlan.name === 'T_Execute_B';
          if (!isActivePlantPlan) {
            const commitSite: 'A' | 'B' =
              ref.roundTimeRemaining < 35.0 ? carrierTravel.nearestSite : presence.weakestSite;
            const execName = commitSite === 'A' ? 'T_Split_A' : 'T_Execute_B';
            this.executeSyncReady = true;
            this.currentPlan = this.buildPlan(
              execName,
              commitSite,
              `No-stall plant commit (${ref.roundTimeRemaining.toFixed(0)}s left): push carrier & team onto Site ${commitSite}`,
              tick,
              `Hard <=40s no-stall commit (${ref.roundTimeRemaining.toFixed(0)}s remaining) — exiting ${this.currentPlan.name} onto Site ${commitSite}`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.executeSyncReady = true;
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          if (!this.executeSyncReady) {
            this.executeSyncReady = true;
            this.syncPlanAttachments();
          }
        }

        if (mandatoryCommit && this.currentPlan.name === 'T_Default_Control') {
          const weakSite = presence.weakestSite;
          const execName = weakSite === 'A' ? 'T_Split_A' : 'T_Execute_B';
          this.currentPlan = this.buildPlan(
            execName,
            weakSite,
            `Clock deadline commit (${ref.roundTimeRemaining.toFixed(0)}s left) onto weaker Site ${weakSite}`,
            tick,
            `Mandatory execute commit (${ref.roundTimeRemaining.toFixed(0)}s remaining) — hitting weaker Site ${weakSite}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        // T_Execute_Stage -> T_Split_A / T_Execute_B synchronized execute flip!
        if (this.currentPlan.name === 'T_Execute_Stage') {
          if (this.tExecuteStageStartSimTime < 0) {
            this.tExecuteStageStartSimTime = simTime;
          }
          const stageElapsed = Math.max(0, simTime - this.tExecuteStageStartSimTime);
          const site = this.currentPlan.targetSite ?? 'A';
          const stagedCount = this.countAgentsNearAssignedPos(ownObs, 5.2);
          const needStaged = Math.min(2, Math.max(1, assessment.aliveAllies));
          const ready =
            assessment.aliveAllies <= 1 ||
            ref.roundTimeRemaining < 26 ||
            (stagedCount >= needStaged && stageElapsed >= 0.45) ||
            stageElapsed >= 3.0;

          if (ready) {
            const execName = site === 'A' ? 'T_Split_A' : 'T_Execute_B';
            this.currentPlan = this.buildPlan(
              execName,
              site,
              site === 'A'
                ? 'Timed pinch through A_LONG + A_SHORT with lineup utility & trade spacing'
                : 'Coordinated B_TUNNEL lineup execute with space-create + opposite trade & mid lurk',
              tick,
              `${stagedCount >= needStaged ? `${stagedCount} Ts staged` : 'Stage timer elapsed'} — executing ${execName}`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
          return this.currentPlan;
        }

        if (
          this.currentPlan.name === 'T_Fake_A_Hit_B' ||
          this.currentPlan.name === 'T_Fake_B_Hit_A'
        ) {
          if (this.tFakeStartSimTime < 0) this.tFakeStartSimTime = simTime;
          const fakeElapsed = Math.max(0, simTime - this.tFakeStartSimTime);
          const isFakeA = this.currentPlan.name === 'T_Fake_A_Hit_B';
          const fakeEst = isFakeA ? presence.estA : presence.estB;
          const fakeLaneThreat = isFakeA ? laneA.threat : laneB.threat;
          const fakeUtilFulfilled = this.reservations.some(
            (r) => r.purpose === 'fake_utility' && r.fulfilled,
          );
          const ctRotatedHeavyToFake = fakeEst >= 1.6 || fakeLaneThreat >= 1.1;

          if (
            (fakeUtilFulfilled && fakeElapsed >= 3.5) ||
            ctRotatedHeavyToFake ||
            fakeElapsed >= 8.0 ||
            ref.roundTimeRemaining < 34
          ) {
            const mainSite: 'A' | 'B' = isFakeA ? 'B' : 'A';
            const mainExec = isFakeA ? 'T_Execute_B' : 'T_Split_A';
            const fakeLabel = isFakeA ? 'A' : 'B';
            const flipReason = ctRotatedHeavyToFake
              ? `Fake ${fakeLabel} drew CT rotation — exploding onto weak Site ${mainSite} with ${mainExec}`
              : fakeUtilFulfilled && fakeElapsed >= 3.5
                ? `Fake ${fakeLabel} utility deployed (${fakeElapsed.toFixed(1)}s) — pivoting to ${mainExec}`
                : `${fakeLabel} fake fallback timer (${fakeElapsed.toFixed(1)}s) elapsed — executing ${mainExec}`;
            this.currentPlan = this.buildPlan(
              mainExec,
              mainSite,
              isFakeA
                ? 'Hit Site B through B_TUNNEL with isolation smokes & pop-flash after A fake'
                : 'Hit Site A via A_LONG + A_SHORT split with smokes & pop-flash after B fake',
              tick,
              flipReason,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
        }
      }

      // CT Side: Dropped C4 Cover Crossfire Guard, Multi-Cue Heavy Push Hard-Rotate, OR Man-Down Gamble Stack
      if (this.team === 'CT') {
        this.inTimeCrunch = false;

        // Smart CT_Guard_Dropped_Bomb: lock cover crossfire + anti-flank whenever dropped C4 is confirmed!
        if (this.spottedDroppedBomb !== null) {
          const bombZone = this.spottedDroppedBomb.zoneId;
          const expectedSite: 'A' | 'B' | null = A_SIDE_ZONES.has(bombZone)
            ? 'A'
            : B_SIDE_ZONES.has(bombZone)
              ? 'B'
              : null;
          if (
            this.currentPlan.name !== 'CT_Guard_Dropped_Bomb' ||
            this.currentPlan.targetSite !== expectedSite
          ) {
            this.currentPlan = this.buildGuardDroppedBombPlan(
              tick,
              simTime,
              assessment.aliveAllies,
              this.currentPlan.replanCount + 1,
            );
            this.syncPlanAttachments();
            this.lastPlanEvalSimTime = simTime;
          }
          return this.currentPlan;
        }

        const ctRoundElapsed = this.getEffectiveTimingElapsed(ref);
        const ctHeavyInfo = this.activeHeavyPushDefense;
        const ctInfoReadTag = ctHeavyInfo
          ? `[Info-read: ${ctHeavyInfo.count} enemies -> crossfire & rotate]`
          : '';
        const ctInfoReadSuffix = ctInfoReadTag ? ` ${ctInfoReadTag}` : '';

        const allowEarlyHeavyA =
          ctRoundElapsed >= 4.5 ||
          laneA.distinctEnemies > 0 ||
          presence.visualA > 0 ||
          laneA.bombSpotted ||
          ctHeavyInfo?.sector === 'A';
        const allowEarlyHeavyB =
          ctRoundElapsed >= 4.5 ||
          laneB.distinctEnemies > 0 ||
          presence.visualB > 0 ||
          laneB.bombSpotted ||
          ctHeavyInfo?.sector === 'B';
        const heavyA =
          allowEarlyHeavyA &&
          (ctHeavyInfo?.sector === 'A' ||
            presence.estA >= 2.3 ||
            laneA.distinctEnemies >= 2 ||
            laneA.bombSpotted ||
            laneA.threat >= 1.85 ||
            (laneA.distinctEnemies >= 1 &&
              laneB.recentlyCleared &&
              assessment.timePressure >= 0.55 &&
              laneA.threat >= 1.15));
        const heavyB =
          allowEarlyHeavyB &&
          (ctHeavyInfo?.sector === 'B' ||
            presence.estB >= 2.3 ||
            laneB.distinctEnemies >= 2 ||
            laneB.bombSpotted ||
            laneB.threat >= 1.85 ||
            (laneB.distinctEnemies >= 1 &&
              laneA.recentlyCleared &&
              assessment.timePressure >= 0.55 &&
              laneB.threat >= 1.15));

        if (
          heavyA &&
          (ctHeavyInfo?.sector === 'A' ||
            (presence.estA >= presence.estB - 0.1 && laneA.threat >= laneB.threat - 0.1)) &&
          this.currentPlan.name !== 'CT_Hard_Rotate_A'
        ) {
          this.currentPlan = this.buildPlan(
            'CT_Hard_Rotate_A',
            'A',
            'Pull full surviving CT team into multi-angle Site A crossfire & flank pinch',
            tick,
            `Multi-cue heavy push on A (${Math.max(laneA.distinctEnemies, ctHeavyInfo?.sector === 'A' ? ctHeavyInfo.count : 0)} vis${laneA.bombSpotted ? ', bomb' : ''}) — calling CT_Hard_Rotate_A${ctInfoReadSuffix}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        if (
          heavyB &&
          (ctHeavyInfo?.sector === 'B' ||
            presence.estB > presence.estA ||
            laneB.threat > laneA.threat) &&
          this.currentPlan.name !== 'CT_Hard_Rotate_B'
        ) {
          this.currentPlan = this.buildPlan(
            'CT_Hard_Rotate_B',
            'B',
            'Pull full surviving CT team into multi-angle Site B crossfire & flank pinch',
            tick,
            `Multi-cue heavy push on B (${Math.max(laneB.distinctEnemies, ctHeavyInfo?.sector === 'B' ? ctHeavyInfo.count : 0)} vis${laneB.bombSpotted ? ', bomb' : ''}) — calling CT_Hard_Rotate_B${ctInfoReadSuffix}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        // Case A Mid Heavy Visual Push (>= 2 enemies visually spotted in MID):
        // pull rotators rapidly into crossfire on the threatened side while keeping opposite anchor disciplined!
        if (
          ctHeavyInfo &&
          ctHeavyInfo.sector === 'MID' &&
          this.currentPlan.name !== 'CT_Soft_Rotate_A' &&
          this.currentPlan.name !== 'CT_Soft_Rotate_B' &&
          this.currentPlan.name !== 'CT_Hard_Rotate_A' &&
          this.currentPlan.name !== 'CT_Hard_Rotate_B'
        ) {
          const midTargetSite: 'A' | 'B' = presence.estB > presence.estA ? 'B' : 'A';
          const rotPlan = midTargetSite === 'A' ? 'CT_Soft_Rotate_A' : 'CT_Soft_Rotate_B';
          this.currentPlan = this.buildPlan(
            rotPlan,
            midTargetSite,
            `Mid heavy push (${ctHeavyInfo.count} vis) — pull rotators into Site ${midTargetSite} / Mid crossfire`,
            tick,
            `Mid multi-enemy visual push (${ctHeavyInfo.count} vis) — calling ${rotPlan} ${ctInfoReadTag}`,
            this.currentPlan.replanCount + 1,
            simTime,
            assessment.aliveAllies,
          );
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }

        // Keep [Info-read: ...] tag synced when already on the matching rotate plan
        if (ctHeavyInfo && ctInfoReadTag && !this.currentPlan.reason.includes(ctInfoReadTag)) {
          const baseReason = stripInfoReadTag(stripIglTag(this.currentPlan.reason));
          this.currentPlan = {
            ...this.currentPlan,
            reason: this.withIglTag(`${baseReason} ${ctInfoReadTag}`),
          };
          this.syncPlanAttachments();
        }

        const isManDown =
          assessment.aliveAllies >= 2 &&
          assessment.aliveAllies <= 3 &&
          assessment.estimatedAliveEnemies > assessment.aliveAllies;
        const canGambleStack =
          isManDown &&
          this.currentPlan.name !== 'CT_Stack_A_Read' &&
          this.currentPlan.name !== 'CT_Stack_B_Read' &&
          this.currentPlan.name !== 'CT_Hard_Rotate_A' &&
          this.currentPlan.name !== 'CT_Hard_Rotate_B';

        if (canGambleStack && (allyLostThisStep || simTime - this.lastPlanEvalSimTime >= intervalSec)) {
          const deficit = assessment.estimatedAliveEnemies - assessment.aliveAllies;
          const stackProb =
            deficit >= 2 && (coord >= 0.45 || flex >= 0.45)
              ? 1.0
              : clamp(0.55 + flex * 0.3 + coord * 0.2, 0.4, 0.98);
          if (this.rng.chance(stackProb)) {
            const tendency = this.getTendencyPreferredSite();
            let stackSite: 'A' | 'B';
            let basis: string;
            if (presence.estA > presence.estB + 0.35 || laneA.threat > laneB.threat + 0.25) {
              stackSite = 'A';
              basis = `A-lane presence`;
            } else if (presence.estB > presence.estA + 0.35 || laneB.threat > laneA.threat + 0.25) {
              stackSite = 'B';
              basis = `B-lane presence`;
            } else if (tendency.site !== null) {
              stackSite = tendency.site;
              basis = tendency.summary;
            } else {
              stackSite = this.rng.chance(0.5) ? 'A' : 'B';
              basis = 'T tendency read';
            }

            const stackName = stackSite === 'A' ? 'CT_Stack_A_Read' : 'CT_Stack_B_Read';
            this.currentPlan = this.buildPlan(
              stackName,
              stackSite,
              `Man-down gamble stack on SITE_${stackSite} (${assessment.aliveAllies}v${assessment.estimatedAliveEnemies}): crossfire + 1 info-spotter`,
              tick,
              `Man-down gamble read: stacking SITE_${stackSite} (${assessment.aliveAllies}v${assessment.estimatedAliveEnemies}) based on ${basis}`,
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
            this.lastPlanEvalSimTime = simTime;
            return this.currentPlan;
          }
        }

        // Clean immediate exit from CT_Guard_Dropped_Bomb once dropped C4 is no longer spotted/confirmed!
        if (this.currentPlan.name === 'CT_Guard_Dropped_Bomb') {
          const signalA = Math.max(laneA.threat, presence.estA);
          const signalB = Math.max(laneB.threat, presence.estB);
          if (signalA >= 0.85 && signalA > signalB + 0.3) {
            this.currentPlan = this.buildPlan(
              'CT_Soft_Rotate_A',
              'A',
              'Dropped C4 cleared — shifting rotators toward A contact while B anchor holds',
              tick,
              'Dropped C4 no longer confirmed — transitioning cleanly to CT_Soft_Rotate_A',
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
          } else if (signalB >= 0.85 && signalB > signalA + 0.3) {
            this.currentPlan = this.buildPlan(
              'CT_Soft_Rotate_B',
              'B',
              'Dropped C4 cleared — shifting rotators toward B contact while A anchor holds',
              tick,
              'Dropped C4 no longer confirmed — transitioning cleanly to CT_Soft_Rotate_B',
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
          } else {
            this.currentPlan = this.buildPlan(
              'CT_Default_212',
              null,
              'Dropped C4 cleared — resuming balanced 2-1-2 site cover & Mid link',
              tick,
              'Dropped C4 no longer confirmed — resuming CT_Default_212 hold',
              this.currentPlan.replanCount + 1,
              simTime,
              assessment.aliveAllies,
            );
          }
          this.lastPlanEvalSimTime = simTime;
          return this.currentPlan;
        }
      }
    }

    // 2. Routine replan interval gate.
    if (simTime - this.lastPlanEvalSimTime < intervalSec) {
      return this.currentPlan;
    }
    this.lastPlanEvalSimTime = simTime;

    const primaryZone = assessment.primaryThreatZone;
    const primaryHeat = primaryZone ? (assessment.zoneThreat[primaryZone] ?? 0) : 0;

    if (ref.gameMode === 'tdm') {
      return this.updateTdmPlan(ref.simTime, tick, assessment, primaryZone, primaryHeat, flex, coord, rand);
    }

    if (this.team === 'T') {
      return this.updateTDefusalPlan(ref, tick, assessment, laneA, laneB, flex, coord, rand);
    }

    return this.updateCtDefusalPlan(ref, tick, assessment, laneA, laneB, primaryZone, flex, coord, rand);
  }

  private updateTdmPlan(
    simTime: number,
    tick: number,
    assessment: TeamAssessment,
    primaryZone: ZoneId | null,
    primaryHeat: number,
    flex: number,
    coord: number,
    rand: number,
  ): TeamPlan {
    const tdmRegroupCooldownOk = simTime - this.lastTdmRegroupSwitchSimTime >= 4.0;
    const regroupThreshold = 1.15 - flex * 0.45;
    if (
      tdmRegroupCooldownOk &&
      primaryZone &&
      primaryHeat >= regroupThreshold &&
      coord >= 0.45 &&
      this.currentPlan.name !== 'TDM_Regroup_Threat'
    ) {
      if (this.rng.chance(clamp(0.4 + flex * 0.5, 0.2, 0.95))) {
        const site = A_SIDE_ZONES.has(primaryZone) ? 'A' : B_SIDE_ZONES.has(primaryZone) ? 'B' : null;
        this.lastTdmRegroupSwitchSimTime = simTime;
        this.currentPlan = this.buildPlan(
          'TDM_Regroup_Threat',
          site,
          `Regroup onto contested zone ${primaryZone} (heat ${primaryHeat.toFixed(1)})`,
          tick,
          `High enemy activity in ${primaryZone} (heat ${primaryHeat.toFixed(1)}) — regrouping team`,
          this.currentPlan.replanCount + 1,
          simTime,
          assessment.aliveAllies,
        );
        return this.currentPlan;
      }
    }

    if (this.currentPlan.name === 'TDM_Regroup_Threat') {
      if (tdmRegroupCooldownOk && primaryHeat < 0.4) {
        const next = this.selectTdmOpeningPlan(simTime, tick, assessment, coord, rand);
        this.lastTdmRegroupSwitchSimTime = simTime;
        this.currentPlan = {
          ...next,
          id: `${this.team}_${next.name}_${this.currentPlan.replanCount + 1}`,
          replanCount: this.currentPlan.replanCount + 1,
          reason: this.withIglTag(`Threat cleared in previous zone — transitioning to ${next.name}`),
        };
      }
      return this.currentPlan;
    }

    if (!tdmRegroupCooldownOk) {
      return this.currentPlan;
    }

    const switchProb = clamp((flex * 0.25 + rand * 0.3) * 0.45, 0.03, 0.35);
    if (this.rng.chance(switchProb)) {
      const allCandidates: Array<{ name: string; site: 'A' | 'B' | null; summary: string }> = [
        {
          name: 'TDM_Spread_Control',
          site: null,
          summary: 'Spread across A_LONG, MID, and B_TUNNEL for map control',
        },
        {
          name: 'TDM_Push_A',
          site: 'A',
          summary: 'Push A_LONG and A_SHORT toward SITE_A',
        },
        {
          name: 'TDM_Push_Mid',
          site: null,
          summary: 'Contest MID and CT_MID lane control',
        },
        {
          name: 'TDM_Push_B',
          site: 'B',
          summary: 'Push B_TUNNEL toward SITE_B',
        },
      ];
      const candidates = allCandidates.filter((c) => c.name !== this.currentPlan.name);
      const picked = this.rng.pick(candidates);
      if (picked) {
        this.currentPlan = this.buildPlan(
          picked.name,
          picked.site,
          picked.summary,
          tick,
          `Periodic TDM tempo shift to ${picked.name}`,
          this.currentPlan.replanCount + 1,
          simTime,
          assessment.aliveAllies,
        );
      }
    }

    return this.currentPlan;
  }

  private updateTDefusalPlan(
    ref: TeamStructuredObservation,
    tick: number,
    assessment: TeamAssessment,
    laneA: LaneIntelSummary,
    laneB: LaneIntelSummary,
    flex: number,
    coord: number,
    rand: number,
  ): TeamPlan {
    const roundElapsed = this.getRoundElapsedSeconds(ref);
    const presence = this.currentPresence;

    // T Default Control: capped strictly at <= 26s, reads SitePresenceEstimator to punish weak site!
    if (this.currentPlan.name === 'T_Default_Control') {
      const presenceAsym = Math.abs(presence.estA - presence.estB) >= 0.75;
      const infoReady = (roundElapsed >= 5.0 || presenceAsym) && (presenceAsym || Math.abs(laneA.threat - laneB.threat) >= 0.9);
      const paceElapsed = roundElapsed >= Math.min(26.0, this.tDefaultCommitDelaySec);

      if (paceElapsed || (infoReady && this.rng.chance(clamp(0.55 + flex * 0.4, 0.35, 0.98)))) {
        // Game-theory mind game: if one site is heavily stacked and time permits, call a real-utility Fake -> Hit weak site!
        if (
          presence.estA > presence.estB + 0.75 &&
          coord >= 0.55 &&
          ref.roundTimeRemaining > 52 &&
          this.rng.chance(0.28)
        ) {
          this.tFakeStartSimTime = ref.simTime;
          this.currentPlan = this.buildPlan(
            'T_Fake_A_Hit_B',
            'B',
            'Fake A smoke+flash pressure to pin CT A-stack before exploding onto weak Site B',
            tick,
            `Detected heavy A defense — calling T_Fake_A_Hit_B to punish weak B`,
            this.currentPlan.replanCount + 1,
            ref.simTime,
            assessment.aliveAllies,
          );
          return this.currentPlan;
        }
        if (
          presence.estB > presence.estA + 0.75 &&
          coord >= 0.55 &&
          ref.roundTimeRemaining > 52 &&
          this.rng.chance(0.28)
        ) {
          this.tFakeStartSimTime = ref.simTime;
          this.currentPlan = this.buildPlan(
            'T_Fake_B_Hit_A',
            'A',
            'Fake B_TUNNEL smoke+flash pressure to pin CT B-stack before exploding onto weak Site A',
            tick,
            `Detected heavy B defense — calling T_Fake_B_Hit_A to punish weak A`,
            this.currentPlan.replanCount + 1,
            ref.simTime,
            assessment.aliveAllies,
          );
          return this.currentPlan;
        }

        let targetSite: 'A' | 'B';
        let why: string;
        if (presence.estA > presence.estB + 0.55 && coord >= 0.4) {
          targetSite = 'B';
          why = `Multi-cue presence shows stacked A — committing onto weak Site B`;
        } else if (presence.estB > presence.estA + 0.55 && coord >= 0.4) {
          targetSite = 'A';
          why = `Multi-cue presence shows stacked B — committing onto weak Site A`;
        } else if (this.rng.chance(rand * 0.35)) {
          targetSite = this.rng.chance(0.5) ? 'A' : 'B';
          why = `Opening default (${roundElapsed.toFixed(0)}s) complete — calling unpredictable commit to Site ${targetSite}`;
        } else {
          targetSite = presence.weakestSite;
          why = `Opening default (${roundElapsed.toFixed(0)}s) complete — committing onto Site ${targetSite}`;
        }

        if (assessment.aliveAllies <= 1 || ref.roundTimeRemaining < 35) {
          const execName = targetSite === 'A' ? 'T_Split_A' : 'T_Execute_B';
          this.currentPlan = this.buildPlan(
            execName,
            targetSite,
            targetSite === 'A'
              ? 'Execute A_LONG + A_SHORT split onto SITE_A'
              : 'Execute B_TUNNEL hit onto SITE_B',
            tick,
            why,
            this.currentPlan.replanCount + 1,
            ref.simTime,
            assessment.aliveAllies,
          );
        } else {
          this.tExecuteStageStartSimTime = ref.simTime;
          this.currentPlan = this.buildPlan(
            'T_Execute_Stage',
            targetSite,
            targetSite === 'A'
              ? 'Stage A_LONG + A_SHORT pinch before timed T_Split_A'
              : 'Stage B_TUNNEL utility + trade pack before timed T_Execute_B',
            tick,
            why,
            this.currentPlan.replanCount + 1,
            ref.simTime,
            assessment.aliveAllies,
          );
        }
        return this.currentPlan;
      }
    }

    // Mid-round pivot away from stacked CT site if time budget permits (>40s so T never oscillates past 40s).
    if (ref.roundTimeRemaining > 40) {
      const resistanceA = Math.max(laneA.threat, presence.estA);
      const resistanceB = Math.max(laneB.threat, presence.estB);
      const resistanceThreshold = 1.75 - flex * 0.45;

      if (
        this.currentPlan.name === 'T_Split_A' &&
        resistanceA >= resistanceThreshold &&
        resistanceB <= resistanceA * 0.45 &&
        this.rng.chance(clamp(flex * 0.75 + rand * 0.15, 0.15, 0.92))
      ) {
        this.currentPlan = this.buildPlan(
          'T_Execute_B',
          'B',
          'Pivot away from stacked A defense through B_TUNNEL into weak SITE_B',
          tick,
          `Heavy CT stack at A — pivoting T_Split_A to weak Site B (T_Execute_B)`,
          this.currentPlan.replanCount + 1,
          ref.simTime,
          assessment.aliveAllies,
        );
        return this.currentPlan;
      }
      const freshAwp = this.getFreshEnemyAwp(ref.simTime);
      const awpBlocksA =
        freshAwp !== null && (freshAwp.zoneId === 'A_LONG' || freshAwp.zoneId === 'SITE_A');
      if (
        this.currentPlan.name === 'T_Execute_B' &&
        !awpBlocksA &&
        resistanceB >= resistanceThreshold &&
        resistanceA <= resistanceB * 0.45 &&
        this.rng.chance(clamp(flex * 0.75 + rand * 0.15, 0.15, 0.92))
      ) {
        this.currentPlan = this.buildPlan(
          'T_Split_A',
          'A',
          'Pivot away from stacked B defense into A_LONG + A_SHORT pinch on weak SITE_A',
          tick,
          `Heavy CT stack at B — pivoting T_Execute_B to weak Site A (T_Split_A)`,
          this.currentPlan.replanCount + 1,
          ref.simTime,
          assessment.aliveAllies,
        );
        return this.currentPlan;
      }
    }

    return this.currentPlan;
  }

  private updateCtDefusalPlan(
    ref: TeamStructuredObservation,
    tick: number,
    assessment: TeamAssessment,
    laneA: LaneIntelSummary,
    laneB: LaneIntelSummary,
    primaryZone: ZoneId | null,
    flex: number,
    coord: number,
    rand: number,
  ): TeamPlan {
    const simTime = ref.simTime;
    const silentA = Math.max(0, simTime - this.lastThreatSimTimeA);
    const silentB = Math.max(0, simTime - this.lastThreatSimTimeB);
    const presence = this.currentPresence;
    const roundElapsed = this.getEffectiveTimingElapsed(ref);

    if (this.spottedDroppedBomb !== null) {
      if (this.currentPlan.name !== 'CT_Guard_Dropped_Bomb') {
        this.currentPlan = this.buildGuardDroppedBombPlan(
          tick,
          simTime,
          assessment.aliveAllies,
          this.currentPlan.replanCount + 1,
        );
      }
      return this.currentPlan;
    }
    if (this.currentPlan.name === 'CT_Guard_Dropped_Bomb') {
      this.currentPlan = this.buildPlan(
        'CT_Default_212',
        null,
        'Dropped C4 cleared — resuming balanced 2-1-2 site cover & Mid link',
        tick,
        'Dropped C4 no longer confirmed — resuming CT_Default_212 hold',
        this.currentPlan.replanCount + 1,
        simTime,
        assessment.aliveAllies,
      );
      return this.currentPlan;
    }

    // Tier 1 Soft Rotation on light single-enemy contact (est < 1.8) -> opposite anchor stays disciplined!
    // Never trigger phantom early-round (< 4.5s) footstep-only soft rotates when zero visual enemy has been spotted!
    const softThreshold = clamp(0.92 - flex * 0.25 - coord * 0.18, 0.45, 0.92);
    const rotateProb = clamp(0.5 + flex * 0.4 + coord * 0.15 - rand * 0.1, 0.25, 0.98);
    const signalA = Math.max(laneA.threat, presence.estA);
    const signalB = Math.max(laneB.threat, presence.estB);
    const hasVisualA = laneA.distinctEnemies > 0 || presence.visualA > 0;
    const hasVisualB = laneB.distinctEnemies > 0 || presence.visualB > 0;
    const allowSoftRotateA = roundElapsed >= 4.5 || hasVisualA;
    const allowSoftRotateB = roundElapsed >= 4.5 || hasVisualB;

    if (
      allowSoftRotateA &&
      signalA >= softThreshold &&
      signalA > signalB + 0.3 &&
      this.currentPlan.name !== 'CT_Soft_Rotate_A' &&
      this.currentPlan.name !== 'CT_Hard_Rotate_A' &&
      this.currentPlan.name !== 'CT_Stack_A_Read'
    ) {
      if (this.rng.chance(rotateProb)) {
        this.currentPlan = this.buildPlan(
          'CT_Soft_Rotate_A',
          'A',
          'Rotators & Mid shift toward A while B anchor holds disciplined against fakes',
          tick,
          `Light contact on A (${primaryZone ?? 'A_LONG'}) — CT_Soft_Rotate_A (B anchor holds disciplined)`,
          this.currentPlan.replanCount + 1,
          simTime,
          assessment.aliveAllies,
        );
        return this.currentPlan;
      }
    }

    if (
      allowSoftRotateB &&
      signalB >= softThreshold &&
      signalB > signalA + 0.3 &&
      this.currentPlan.name !== 'CT_Soft_Rotate_B' &&
      this.currentPlan.name !== 'CT_Hard_Rotate_B' &&
      this.currentPlan.name !== 'CT_Stack_B_Read'
    ) {
      if (this.rng.chance(rotateProb)) {
        this.currentPlan = this.buildPlan(
          'CT_Soft_Rotate_B',
          'B',
          'Rotators & Mid shift toward B while A anchor holds disciplined against fakes',
          tick,
          `Light contact on B (${primaryZone ?? 'B_TUNNEL'}) — CT_Soft_Rotate_B (A anchor holds disciplined)`,
          this.currentPlan.replanCount + 1,
          simTime,
          assessment.aliveAllies,
        );
        return this.currentPlan;
      }
    }

    // Active info-gathering push if a lane has been completely silent for > 18s.
    const quietSideSilent = silentA > 18 || silentB > 18;
    if (
      quietSideSilent &&
      signalA < 0.35 &&
      signalB < 0.35 &&
      assessment.aliveAllies >= 3 &&
      this.currentPlan.name !== 'CT_Mid_Info_Push' &&
      this.currentPlan.name !== 'CT_Stack_A_Read' &&
      this.currentPlan.name !== 'CT_Stack_B_Read' &&
      this.rng.chance(clamp(0.45 + flex * 0.4, 0.3, 0.9))
    ) {
      const quietLabel = silentA >= silentB ? `A silent ${silentA.toFixed(0)}s` : `B silent ${silentB.toFixed(0)}s`;
      this.currentPlan = this.buildPlan(
        'CT_Mid_Info_Push',
        silentA >= silentB ? 'A' : 'B',
        'Active Mid/flank info push to rule out empty zones and catch late lurks',
        tick,
        `${quietLabel} — calling CT_Mid_Info_Push to gather info & rule out empty zones`,
        this.currentPlan.replanCount + 1,
        simTime,
        assessment.aliveAllies,
      );
      return this.currentPlan;
    }

    if (
      this.currentPlan.name === 'CT_Long_Control_311' &&
      this.getRoundElapsedSeconds(ref) > 16 &&
      signalA < 0.3 &&
      signalB < 0.3 &&
      this.rng.chance(0.5)
    ) {
      this.currentPlan = this.buildPlan(
        'CT_Default_212',
        null,
        'A_LONG cleared early — settling into balanced 2-1-2 shell',
        tick,
        'A_LONG early control clear — transitioning from CT_Long_Control_311 to CT_Default_212',
        this.currentPlan.replanCount + 1,
        simTime,
        assessment.aliveAllies,
      );
      return this.currentPlan;
    }

    if (
      (this.currentPlan.name === 'CT_Soft_Rotate_A' ||
        this.currentPlan.name === 'CT_Soft_Rotate_B' ||
        this.currentPlan.name === 'CT_Hard_Rotate_A' ||
        this.currentPlan.name === 'CT_Hard_Rotate_B') &&
      signalA < 0.15 &&
      signalB < 0.15 &&
      this.rng.chance(0.35 + flex * 0.35)
    ) {
      this.currentPlan = this.buildPlan(
        'CT_Default_212',
        null,
        'Threat subsided — re-spreading into balanced 2-1-2 defense',
        tick,
        `No active threat on rotated site — returning from ${this.currentPlan.name} to CT_Default_212`,
        this.currentPlan.replanCount + 1,
        simTime,
        assessment.aliveAllies,
      );
    }

    return this.currentPlan;
  }

  private buildPlanSlots(ref: TeamStructuredObservation, aliveCount: number): PlanSlot[] {
    const plan = this.currentPlan;
    const bombPos = ref.objective.knownBombPos ? cloneVec3(ref.objective.knownBombPos) : undefined;
    const siteACenter = getBombSiteCenter(this.mapMeta, 'A');
    const siteBCenter = getBombSiteCenter(this.mapMeta, 'B');

    if (ref.gameMode === 'tdm') {
      const aLongCenter = findZoneCenter(this.mapMeta, 'A_LONG');
      const midCenter = findZoneCenter(this.mapMeta, 'MID');
      const ctMidCenter = findZoneCenter(this.mapMeta, 'CT_MID');
      const bTunnelCenter = findZoneCenter(this.mapMeta, 'B_TUNNEL');

      if (plan.name === 'TDM_Regroup_Threat' && this.currentAssessment.primaryThreatZone) {
        const hot = this.currentAssessment.primaryThreatZone;
        const hotCenter = findZoneCenter(this.mapMeta, hot);
        const flank = getNeighborZone(this.mapMeta, hot, 'MID');
        return [
          { role: 'entry', zone: hot, taskLabel: `Buddy pack lead contesting threat in ${hot}`, directive: 'space_create_wide', posture: 'aggressive' },
          { role: 'support', zone: hot, taskLabel: `Buddy pack trade-follow in ${hot}`, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'rotator', zone: hot, taskLabel: `Buddy pack third-man pinch in ${hot}`, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'skirmisher', zone: flank, taskLabel: `Flank buddy pair lead via ${flank}`, edgeToward: hotCenter, directive: 'contact_explode', posture: 'balanced' },
          { role: 'lurk', zone: flank, taskLabel: `Flank buddy pair trade-follow via ${flank}`, edgeToward: hotCenter, directive: 'trade_follow', posture: 'balanced' },
        ];
      }
      if (plan.name === 'TDM_Push_A') {
        return [
          // 3-man A_LONG -> SITE_A buddy pack
          { role: 'entry', zone: 'A_LONG', taskLabel: 'Buddy pack lead pushing A_LONG', edgeToward: siteACenter, minSpacing: 2.8, directive: 'space_create_wide', posture: 'aggressive' },
          { role: 'support', zone: 'A_LONG', taskLabel: 'Buddy pack trade-follow A_LONG', edgeToward: siteACenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'skirmisher', zone: 'SITE_A', taskLabel: 'Buddy pack third-man contesting SITE_A seam', edgeToward: aLongCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
          // 2-man A_SHORT pinch buddy pair
          { role: 'entry', zone: 'A_SHORT', taskLabel: 'A_SHORT buddy pair lead pinch', edgeToward: siteACenter, minSpacing: 2.8, directive: 'methodical_clear', posture: 'balanced' },
          { role: 'lurk', zone: 'A_SHORT', taskLabel: 'A_SHORT buddy pair trade-follow', edgeToward: siteACenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        ];
      }
      if (plan.name === 'TDM_Push_B') {
        return [
          // 3-man B_TUNNEL -> SITE_B buddy pack
          { role: 'entry', zone: 'B_TUNNEL', taskLabel: 'Buddy pack lead pushing B_TUNNEL', edgeToward: siteBCenter, minSpacing: 2.8, directive: 'space_create_wide', posture: 'aggressive' },
          { role: 'support', zone: 'B_TUNNEL', taskLabel: 'Buddy pack trade-follow B_TUNNEL', edgeToward: siteBCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'skirmisher', zone: 'SITE_B', taskLabel: 'Buddy pack third-man contesting SITE_B seam', edgeToward: bTunnelCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
          // 2-man CT_MID B-Doors pinch buddy pair
          { role: 'mid_control', zone: 'CT_MID', taskLabel: 'CT_MID buddy pair lead pinching B-Doors', edgeToward: siteBCenter, minSpacing: 2.8, directive: 'contact_explode', posture: 'balanced' },
          { role: 'lurk', zone: 'CT_MID', taskLabel: 'CT_MID buddy pair trade-follow B-Doors', edgeToward: siteBCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        ];
      }
      if (plan.name === 'TDM_Push_Mid') {
        return [
          // 3-man MID <-> CT_MID buddy pack
          { role: 'entry', zone: 'MID', taskLabel: 'MID buddy pack lead pressing CT_MID', edgeToward: ctMidCenter, minSpacing: 2.8, directive: 'space_create_wide', posture: 'aggressive' },
          { role: 'support', zone: 'MID', taskLabel: 'MID buddy pack trade-follow', edgeToward: ctMidCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'mid_control', zone: 'CT_MID', taskLabel: 'MID buddy pack third-man contesting CT_MID seam', edgeToward: midCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
          // 2-man A_SHORT catwalk buddy pair
          { role: 'skirmisher', zone: 'A_SHORT', taskLabel: 'A_SHORT buddy pair lead supporting MID', edgeToward: midCenter, minSpacing: 2.8, directive: 'contact_explode', posture: 'balanced' },
          { role: 'lurk', zone: 'A_SHORT', taskLabel: 'A_SHORT buddy pair trade-follow', edgeToward: midCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        ];
      }
      // TDM_Spread_Control: 2-man A_LONG buddy pair + 3-man MID/B_TUNNEL buddy pack (zero lone wolves!)
      return [
        { role: 'entry', zone: 'A_LONG', taskLabel: 'A_LONG buddy pair lead skirmish', edgeToward: siteACenter, minSpacing: 2.8, directive: 'space_create_wide', posture: 'balanced' },
        { role: 'support', zone: 'A_LONG', taskLabel: 'A_LONG buddy pair trade-follow', edgeToward: siteACenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        { role: 'mid_control', zone: 'MID', taskLabel: 'MID/B buddy pack lead contesting MID seam', edgeToward: bTunnelCenter, minSpacing: 2.8, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'skirmisher', zone: 'B_TUNNEL', taskLabel: 'MID/B buddy pack trade-follow lower B_TUNNEL', edgeToward: midCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        { role: 'lurk', zone: 'MID', taskLabel: 'MID/B buddy pack third-man trade cover', edgeToward: bTunnelCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
      ];
    }

    // ---------------- MAN-ADVANTAGE ENDGAME (BOTH T & CT) ----------------
    if (
      plan.name === 'T_Advantage_LockCrossfire' ||
      plan.name === 'CT_Advantage_LockCrossfire'
    ) {
      const anchorSite: 'A' | 'B' = plan.targetSite ?? 'A';
      const anchorPos = bombPos ?? getBombSiteCenter(this.mapMeta, anchorSite);
      const anchorZone: ZoneId = resolveZoneAtPos(this.mapMeta, anchorPos);
      const zoneDef = this.mapMeta.zones.find((z) => z.id === anchorZone);

      // Gather walkable tacticalPoints & navNodes within <= 6.2m of anchor so every crossfire pair is <= 12m apart
      // AND strictly clear of site crates/walls on real maps like sandstone_dual!
      const nearbyWalkable: Vec3[] = [];
      for (let i = 0; i < this.mapMeta.navNodes.length; i++) {
        const n = this.mapMeta.navNodes[i];
        if (distanceXZ(n.pos, anchorPos) <= 6.2) {
          nearbyWalkable.push(cloneVec3(n.pos));
        }
      }
      if (zoneDef) {
        for (let i = 0; i < zoneDef.tacticalPoints.length; i++) {
          const tp = zoneDef.tacticalPoints[i];
          if (distanceXZ(tp, anchorPos) <= 6.2) {
            nearbyWalkable.push(cloneVec3(tp));
          }
        }
      }
      const chosenCrossfire: Vec3[] = [];
      const ringOffsets: Array<[number, number]> = [
        [3.6, -3.0],
        [-3.6, -3.0],
        [3.4, 3.2],
        [-3.4, 3.2],
        [0, -4.5],
      ];
      const slots: PlanSlot[] = [];
      for (let i = 0; i < Math.max(aliveCount, 2); i++) {
        let picked: Vec3 | null = null;
        for (let c = 0; c < nearbyWalkable.length; c++) {
          if (minDistanceToUsed(nearbyWalkable[c], chosenCrossfire) >= 2.8) {
            picked = cloneVec3(nearbyWalkable[c]);
            break;
          }
        }
        if (!picked) {
          const [ox, oz] = ringOffsets[i % ringOffsets.length];
          let px = anchorPos.x + ox;
          let pz = anchorPos.z + oz;
          if (zoneDef) {
            px = clamp(px, zoneDef.min.x + 1.5, zoneDef.max.x - 1.5);
            pz = clamp(pz, zoneDef.min.z + 1.5, zoneDef.max.z - 1.5);
          }
          picked = { x: px, y: anchorPos.y, z: pz };
        }
        chosenCrossfire.push(picked);
        slots.push({
          role: i === 0 ? (anchorSite === 'B' ? 'anchor_b' : 'anchor_a') : i === 1 ? 'support' : 'rotator',
          zone: anchorZone,
          exactPos: picked,
          taskLabel: `Lock tight crossfire #${i + 1} (${anchorZone}) — no solo ego-peeks`,
          directive: 'hold_and_bait',
          posture: 'preserve_life',
        });
      }
      return slots;
    }

    if (
      plan.name === 'T_Advantage_Sync_Collapse' ||
      plan.name === 'CT_Advantage_Sync_Collapse'
    ) {
      const targetPos =
        this.loneEnemyPinpoint?.pos ??
        bombPos ??
        findZoneCenter(this.mapMeta, this.currentAssessment.primaryThreatZone ?? 'MID');
      const targetZone: ZoneId = this.loneEnemyPinpoint?.zoneId ?? resolveZoneAtPos(this.mapMeta, targetPos);
      // Prefer nearby walkable nav nodes within <= 5.5m of lone enemy for pinch angles, slot 0 directly on enemy!
      const pinchNodes = this.mapMeta.navNodes
        .filter((n) => distanceXZ(n.pos, targetPos) <= 5.5 && distanceXZ(n.pos, targetPos) >= 1.5)
        .sort((a, b) => distanceXZ(a.pos, targetPos) - distanceXZ(b.pos, targetPos));
      const slots: PlanSlot[] = [];
      // Pre-plant T Sync_Collapse: bomb carrier STILL pushes straight to plant site while remaining Ts collapse!
      if (this.team === 'T' && ref.objective.bombStatus === 'carried') {
        const plantSite: 'A' | 'B' = plan.targetSite ?? 'A';
        const plantZone: ZoneId = plantSite === 'B' ? 'SITE_B' : 'SITE_A';
        slots.push({
          role: 'carrier',
          zone: plantZone,
          preferSiteCenter: true,
          exactPos: getBombSiteCenter(this.mapMeta, plantSite),
          taskLabel: `Man-advantage plant at ${plantZone} while allies collapse on lone CT`,
          directive: 'contact_explode',
          posture: 'aggressive',
        });
      }
      const collapseCount = Math.max(aliveCount - slots.length, 1);
      for (let i = 0; i < collapseCount; i++) {
        const pinchPos =
          i === 0
            ? cloneVec3(targetPos)
            : pinchNodes[i - 1]
              ? cloneVec3(pinchNodes[i - 1].pos)
              : cloneVec3(targetPos);
        slots.push({
          role: i === 0 ? 'entry' : 'support',
          zone: targetZone,
          exactPos: pinchPos,
          taskLabel: `Sync collapse #${i + 1} on lone enemy (${targetZone})`,
          directive: i === 0 ? 'space_create_wide' : 'trade_follow',
          posture: 'aggressive',
        });
      }
      return slots;
    }

    // ---------------- BOMB DEFUSAL — T SIDE ----------------
    if (this.team === 'T') {
      if (plan.name === 'T_Recover_Bomb' && bombPos) {
        const dropZone = resolveZoneAtPos(this.mapMeta, bombPos);
        const coverZone = getNeighborZone(this.mapMeta, dropZone, 'MID');
        return [
          { role: 'carrier', zone: dropZone, taskLabel: `Recover dropped bomb in ${dropZone}`, exactPos: bombPos, directive: 'contact_explode', posture: 'preserve_life' },
          { role: 'entry', zone: dropZone, taskLabel: `Clear enemies around bomb (${dropZone})`, directive: 'methodical_clear', posture: 'aggressive' },
          { role: 'support', zone: dropZone, taskLabel: `Trade cover bomb carrier in ${dropZone}`, directive: 'trade_follow', posture: 'balanced' },
          { role: 'lurk', zone: coverZone, taskLabel: `Hold flank at ${coverZone}`, directive: 'hold_and_bait', posture: 'balanced' },
          { role: 'rotator', zone: coverZone, taskLabel: `Watch rotates via ${coverZone}`, directive: 'hold_and_bait', posture: 'balanced' },
        ];
      }

      if (plan.name === 'T_PostPlant_Crossfire') {
        const playTime =
          ref.objective.fuseRemaining !== null && ref.objective.fuseRemaining < 26.0;
        const ppDirective: TacticalDirective = 'hold_and_bait';
        const ppPosture: 'preserve_life' | 'balanced' = playTime ? 'preserve_life' : 'balanced';

        const isSiteB = plan.targetSite === 'B';
        const siteCenter = isSiteB ? siteBCenter : siteACenter;
        const siteZone: ZoneId = isSiteB ? 'SITE_B' : 'SITE_A';
        const anchorPos =
          bombPos && distanceXZ(bombPos, siteCenter) <= 14.0 ? bombPos : siteCenter;
        const usedSpots: Vec3[] = [];
        const pickSpot = (
          prefZone: ZoneId,
          biasToward: Vec3 | undefined,
          slotIndex: number,
        ): { pos: Vec3; zone: ZoneId } => {
          const pos = pickTightPostPlantPos(
            this.mapMeta,
            anchorPos,
            siteCenter,
            siteZone,
            prefZone,
            usedSpots,
            {
              biasToward,
              maxRadius: 15.0,
              siteMaxRadius: 15.5,
              minSpacing: 3.2,
              slotIndex,
            },
          );
          usedSpots.push(pos);
          const resolvedZone = resolveZoneAtPos(this.mapMeta, pos);
          // Never report CT_MID as a post-plant zone; keep tightly anchored to site/immediate mouth
          const safeZone = resolvedZone === 'CT_MID' || resolvedZone === 'CT_SPAWN' ? siteZone : resolvedZone;
          return { pos, zone: safeZone };
        };

        if (isSiteB) {
          const bTunnelCenter = findZoneCenter(this.mapMeta, 'B_TUNNEL');
          const ctMidCenter = findZoneCenter(this.mapMeta, 'CT_MID');
          const s0 = pickSpot('SITE_B', undefined, 0);
          const s1 = pickSpot('SITE_B', undefined, 1);
          const s2 = pickSpot('B_TUNNEL', bTunnelCenter, 2);
          const s3 = pickSpot('SITE_B', ctMidCenter, 3);
          const s4 = pickSpot('SITE_B', undefined, 4);
          return [
            { role: 'anchor_b', zone: s0.zone, exactPos: s0.pos, taskLabel: playTime ? 'Play time behind cover (SITE_B)' : 'Post-plant crossfire angle 1 (SITE_B)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
            { role: 'support', zone: s1.zone, exactPos: s1.pos, taskLabel: 'Post-plant seal & crossfire 2 (SITE_B)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
            { role: 'lurk', zone: s2.zone, exactPos: s2.pos, taskLabel: 'Hold B_TUNNEL mouth post-plant angle (<=16m)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
            { role: 'rotator', zone: s3.zone, exactPos: s3.pos, taskLabel: 'Hold inside B_DOORS post-plant crossfire (<=16m)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
            { role: 'mid_control', zone: s4.zone, exactPos: s4.pos, taskLabel: 'Post-plant crossfire angle 3 (SITE_B)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
          ];
        }
        const aLongCenter = findZoneCenter(this.mapMeta, 'A_LONG');
        const aShortCenter = findZoneCenter(this.mapMeta, 'A_SHORT');
        const s0 = pickSpot('SITE_A', undefined, 0);
        const s1 = pickSpot('SITE_A', undefined, 1);
        const s2 = pickSpot('A_LONG', aLongCenter, 2);
        const s3 = pickSpot('A_SHORT', aShortCenter, 3);
        const s4 = pickSpot('SITE_A', undefined, 4);
        return [
          { role: 'anchor_a', zone: s0.zone, exactPos: s0.pos, taskLabel: playTime ? 'Play time behind cover (SITE_A)' : 'Post-plant crossfire angle 1 (SITE_A)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
          { role: 'support', zone: s1.zone, exactPos: s1.pos, taskLabel: 'Post-plant seal & crossfire 2 (SITE_A)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
          { role: 'lurk', zone: s2.zone, exactPos: s2.pos, taskLabel: 'Hold A_LONG ramp top post-plant angle (<=16m)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
          { role: 'rotator', zone: s3.zone, exactPos: s3.pos, taskLabel: 'Hold A_SHORT top post-plant crossfire (<=16m)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
          { role: 'mid_control', zone: s4.zone, exactPos: s4.pos, taskLabel: 'Post-plant crossfire angle 3 (SITE_A)', minSpacing: 3.2, directive: ppDirective, posture: ppPosture },
        ];
      }

      if (plan.name === 'T_Execute_Stage') {
        if (plan.targetSite === 'B') {
          return [
            { role: 'carrier', zone: 'B_TUNNEL', taskLabel: 'Stage safely behind B_TUNNEL pack', minSpacing: 3.0, directive: 'default_probe', posture: 'preserve_life' },
            { role: 'entry', zone: 'B_TUNNEL', taskLabel: 'Stage B_TUNNEL exit for synchronized B hit', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
            { role: 'support', zone: 'B_TUNNEL', taskLabel: 'Stage B lineup utility before execute', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'lineup_execute', posture: 'balanced' },
            { role: 'entry', zone: 'MID', taskLabel: 'Stage lower-tunnel pinch from MID', edgeToward: findZoneCenter(this.mapMeta, 'B_TUNNEL'), minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
            { role: 'lurk', zone: 'MID', taskLabel: 'Watch CT_MID rotations during B stage', minSpacing: 3.0, directive: 'hold_and_bait', posture: 'preserve_life' },
          ];
        }
        return [
          { role: 'carrier', zone: 'A_DOORS', taskLabel: 'Stage with bomb behind A_LONG entry', edgeToward: findZoneCenter(this.mapMeta, 'A_LONG'), minSpacing: 3.0, directive: 'default_probe', posture: 'preserve_life' },
          { role: 'entry', zone: 'A_LONG', taskLabel: 'Stage A_LONG corner for timed A split', edgeToward: siteACenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
          { role: 'support', zone: 'A_LONG', taskLabel: 'Stage A lineup utility before split', edgeToward: siteACenter, minSpacing: 3.0, directive: 'lineup_execute', posture: 'balanced' },
          { role: 'entry', zone: 'A_SHORT', taskLabel: 'Stage A_SHORT catwalk for timed pinch', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
          { role: 'lurk', zone: 'MID', taskLabel: 'Hold MID flank during A staging', minSpacing: 3.0, directive: 'hold_and_bait', posture: 'preserve_life' },
        ];
      }

      if (plan.name === 'T_Fake_A_Hit_B') {
        const bTunnelCenter = findZoneCenter(this.mapMeta, 'B_TUNNEL');
        return [
          { role: 'lurk', zone: 'A_LONG', taskLabel: 'Solo fake lurker: deploy A smoke+flash fake', edgeToward: siteACenter, minSpacing: 3.0, directive: 'default_probe', posture: 'preserve_life' },
          { role: 'carrier', zone: 'B_TUNNEL', taskLabel: 'Stage silently in B_TUNNEL during A fake', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'preserve_life' },
          { role: 'entry', zone: 'B_TUNNEL', taskLabel: 'Prepare B_TUNNEL burst on fake call', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
          { role: 'support', zone: 'B_TUNNEL', taskLabel: 'Trade pack staging in B_TUNNEL', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
          { role: 'entry', zone: 'MID', taskLabel: 'Hold lower-MID seam for B_TUNNEL pinch on flip', edgeToward: bTunnelCenter, minSpacing: 3.0, directive: 'hold_and_bait', posture: 'preserve_life' },
        ];
      }

      if (plan.name === 'T_Fake_B_Hit_A') {
        const aLongCenter = findZoneCenter(this.mapMeta, 'A_LONG');
        return [
          { role: 'lurk', zone: 'B_TUNNEL', taskLabel: 'Solo fake lurker: deploy B_TUNNEL smoke+flash fake', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'default_probe', posture: 'preserve_life' },
          { role: 'carrier', zone: 'A_DOORS', taskLabel: 'Stage silently in A_DOORS during B fake', edgeToward: aLongCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'preserve_life' },
          { role: 'entry', zone: 'A_LONG', taskLabel: 'Prepare A_LONG burst on fake call', edgeToward: siteACenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
          { role: 'support', zone: 'A_LONG', taskLabel: 'Trade pack staging in A_LONG', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
          { role: 'entry', zone: 'A_SHORT', taskLabel: 'Stage A_SHORT catwalk for timed A split on flip', edgeToward: siteACenter, minSpacing: 3.0, directive: 'hold_and_bait', posture: 'preserve_life' },
        ];
      }

      if (plan.name === 'T_Split_A') {
        const forceDirectPlantEscort =
          this.inTimeCrunch ||
          ref.roundTimeRemaining <= 40.0 ||
          (this.currentAssessment.aliveAllies >= 2 &&
            this.currentAssessment.estimatedAliveEnemies === 1);
        const execPosture = forceDirectPlantEscort ? 'aggressive' : 'balanced';
        const leadDir: TacticalDirective =
          this.currentEntryStyle === 'contact_explode'
            ? 'contact_explode'
            : this.currentEntryStyle === 'methodical_clear'
              ? 'methodical_clear'
              : 'space_create_wide';
        if (forceDirectPlantEscort) {
          return [
            { role: 'carrier', zone: 'SITE_A', taskLabel: this.inTimeCrunch ? 'CRUNCH: sprint & stick plant at SITE_A' : 'Plant bomb immediately at SITE_A with active escort', preferSiteCenter: true, exactPos: siteACenter, directive: 'contact_explode', posture: 'aggressive' },
            { role: 'entry', zone: 'SITE_A', taskLabel: 'Escort carrier & clear SITE_A', minSpacing: 3.2, directive: leadDir, posture: 'aggressive' },
            { role: 'support', zone: 'SITE_A', taskLabel: 'Trade escort & cover plant at SITE_A', minSpacing: 3.2, directive: 'trade_follow', posture: 'aggressive' },
            { role: 'entry', zone: 'A_SHORT', taskLabel: 'Pinch A_SHORT onto SITE_A', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'aggressive' },
            { role: 'support', zone: 'A_LONG', taskLabel: 'Escort rear onto SITE_A via A_LONG', edgeToward: siteACenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'aggressive' },
          ];
        }
        const freshAwp = this.getFreshEnemyAwp(ref.simTime);
        const avoidMidAwp =
          freshAwp !== null && (freshAwp.zoneId === 'MID' || freshAwp.zoneId === 'CT_MID');
        return [
          { role: 'carrier', zone: 'SITE_A', taskLabel: 'Follow entry & plant bomb at SITE_A', preferSiteCenter: true, directive: 'contact_explode', posture: 'preserve_life' },
          { role: 'entry', zone: 'SITE_A', taskLabel: 'Entry space-create pinch onto SITE_A via A_LONG', minSpacing: 3.2, directive: leadDir, posture: 'aggressive' },
          { role: 'support', zone: avoidMidAwp ? 'A_SHORT' : 'A_LONG', taskLabel: avoidMidAwp ? 'Narrow A_SHORT catwalk support avoiding Mid AWP' : 'Utility execute & opposite-side trade A_LONG', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: execPosture },
          { role: 'entry', zone: 'A_SHORT', taskLabel: 'Timed catwalk pinch onto SITE_A', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'lurk', zone: avoidMidAwp ? 'A_SHORT' : 'CT_MID', taskLabel: avoidMidAwp ? 'Catwalk trade flank avoiding Mid AWP' : 'Cut off CT rotators in CT_MID/MID', edgeToward: avoidMidAwp ? siteACenter : undefined, minSpacing: 3.0, directive: 'hold_and_bait', posture: 'preserve_life' },
        ];
      }

      if (plan.name === 'T_Execute_B') {
        const forceDirectPlantEscort =
          this.inTimeCrunch ||
          ref.roundTimeRemaining <= 40.0 ||
          (this.currentAssessment.aliveAllies >= 2 &&
            this.currentAssessment.estimatedAliveEnemies === 1);
        const execPosture = forceDirectPlantEscort ? 'aggressive' : 'balanced';
        const leadDir: TacticalDirective =
          this.currentEntryStyle === 'contact_explode'
            ? 'contact_explode'
            : this.currentEntryStyle === 'methodical_clear'
              ? 'methodical_clear'
              : 'space_create_wide';
        if (forceDirectPlantEscort) {
          return [
            { role: 'carrier', zone: 'SITE_B', taskLabel: this.inTimeCrunch ? 'CRUNCH: sprint & stick plant at SITE_B' : 'Plant bomb immediately at SITE_B with active escort', preferSiteCenter: true, exactPos: siteBCenter, directive: 'contact_explode', posture: 'aggressive' },
            { role: 'entry', zone: 'SITE_B', taskLabel: 'Escort carrier & clear SITE_B', minSpacing: 3.2, directive: leadDir, posture: 'aggressive' },
            { role: 'support', zone: 'SITE_B', taskLabel: 'Trade escort & cover plant at SITE_B', minSpacing: 3.2, directive: 'trade_follow', posture: 'aggressive' },
            { role: 'entry', zone: 'SITE_B', taskLabel: 'Second-man opposite-angle trade into SITE_B', minSpacing: 3.2, directive: 'trade_follow', posture: 'aggressive' },
            { role: 'support', zone: 'B_TUNNEL', taskLabel: 'Escort rear onto SITE_B via B_TUNNEL', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'aggressive' },
          ];
        }
        return [
          { role: 'carrier', zone: 'SITE_B', taskLabel: 'Follow trade pack & plant bomb at SITE_B', preferSiteCenter: true, directive: 'contact_explode', posture: 'preserve_life' },
          { role: 'entry', zone: 'SITE_B', taskLabel: 'Space-create wide entry into SITE_B from B_TUNNEL', minSpacing: 3.2, directive: leadDir, posture: 'aggressive' },
          { role: 'support', zone: 'B_TUNNEL', taskLabel: 'Isolation lineup utility & opposite trade B_TUNNEL', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'trade_follow', posture: execPosture },
          { role: 'entry', zone: 'SITE_B', taskLabel: 'Second-man opposite-angle trade into SITE_B', minSpacing: 3.2, directive: 'trade_follow', posture: 'aggressive' },
          { role: 'lurk', zone: 'CT_MID', taskLabel: 'Watch CT_MID flank & cut off rotators', minSpacing: 3.0, directive: 'hold_and_bait', posture: 'preserve_life' },
        ];
      }

      // T_Default_Control — 2-man buddy pairs (A_LONG/A_DOORS pair + MID/B_TUNNEL pair + carrier trade-bridge)
      const aLongCenter = findZoneCenter(this.mapMeta, 'A_LONG');
      const aDoorsCenter = findZoneCenter(this.mapMeta, 'A_DOORS');
      const midCenter = findZoneCenter(this.mapMeta, 'MID');
      const bTunnelCenter = findZoneCenter(this.mapMeta, 'B_TUNNEL');
      if (aliveCount <= 3) {
        return [
          { role: 'carrier', zone: 'A_DOORS', taskLabel: 'Carry bomb behind A_LONG/A_DOORS buddy pack', edgeToward: aLongCenter, minSpacing: 2.8, directive: 'default_probe', posture: 'preserve_life' },
          { role: 'entry', zone: 'A_LONG', taskLabel: 'Buddy pack lead probing A_LONG / A_DOORS', edgeToward: aDoorsCenter, minSpacing: 2.8, directive: 'default_probe', posture: 'balanced' },
          { role: 'support', zone: 'A_DOORS', taskLabel: 'Buddy pack trade-follow backing A_LONG probe', edgeToward: aLongCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        ];
      }
      return [
        { role: 'carrier', zone: 'T_MID', taskLabel: 'Hold bomb behind MID/A buddy packs for fast support', edgeToward: midCenter, minSpacing: 2.8, directive: 'default_probe', posture: 'preserve_life' },
        { role: 'entry', zone: 'A_LONG', taskLabel: 'Buddy pair #1 lead probing A_LONG / A_DOORS', edgeToward: aDoorsCenter, minSpacing: 2.8, directive: 'default_probe', posture: 'balanced' },
        { role: 'support', zone: 'A_DOORS', taskLabel: 'Buddy pair #1 trade-follow backing A_LONG probe', edgeToward: aLongCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        { role: 'mid_control', zone: 'MID', taskLabel: 'Buddy pair #2 lead contesting MID / B-link', edgeToward: bTunnelCenter, minSpacing: 2.8, directive: 'default_probe', posture: 'balanced' },
        { role: 'lurk', zone: 'B_TUNNEL', taskLabel: 'Buddy pair #2 trade-follow probing B_TUNNEL / MID seam', edgeToward: midCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
      ];
    }

    // ---------------- BOMB DEFUSAL — CT SIDE ----------------
    if (plan.name === 'CT_Guard_Dropped_Bomb') {
      return this.buildDroppedBombGuardSlots(aliveCount);
    }

    if (plan.name === 'CT_Retake_Stage') {
      const site = plan.targetSite ?? 'A';
      if (site === 'B') {
        return [
          { role: 'support', zone: 'CT_MID', taskLabel: 'Stage B-Doors with retake flash before swing', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'lineup_execute', posture: 'balanced' },
          { role: 'entry', zone: 'CT_SPAWN', taskLabel: 'Stage CT upper connector to Site B', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
          { role: 'rotator', zone: 'B_TUNNEL', taskLabel: 'Stage B_TUNNEL flank pinch angle', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
          { role: 'anchor_b', zone: 'CT_MID', taskLabel: 'Stage secondary B-Doors trade angle', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
          { role: 'mid_control', zone: 'CT_SPAWN', taskLabel: 'Stage CT_SPAWN upper support angle', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
        ];
      }
      return [
        { role: 'support', zone: 'CT_SPAWN', taskLabel: 'Stage CT-to-A ramp with retake flash', edgeToward: siteACenter, minSpacing: 3.0, directive: 'lineup_execute', posture: 'balanced' },
        { role: 'entry', zone: 'A_SHORT', taskLabel: 'Stage A_SHORT catwalk retake angle', edgeToward: siteACenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
        { role: 'rotator', zone: 'A_LONG', taskLabel: 'Stage A_LONG flank retake angle', edgeToward: siteACenter, minSpacing: 3.0, directive: 'contact_explode', posture: 'balanced' },
        { role: 'anchor_a', zone: 'CT_MID', taskLabel: 'Stage CT_MID ramp support angle', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
        { role: 'mid_control', zone: 'A_SHORT', taskLabel: 'Stage A_SHORT trade support angle', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
      ];
    }

    if (plan.name === 'CT_Retake_Execute') {
      const site = plan.targetSite ?? 'A';
      const siteZone: ZoneId = site === 'B' ? 'SITE_B' : 'SITE_A';
      const coverPosture: 'aggressive' = 'aggressive';
      const entryDir: TacticalDirective =
        this.currentEntryStyle === 'methodical_clear' ? 'methodical_clear' : 'space_create_wide';

      // CT Man-Advantage Post-Plant: 1 defuser straight to bomb + remaining CTs aggressively collapse on pinpointed T!
      if (
        this.currentAssessment.aliveAllies >= 2 &&
        this.currentAssessment.estimatedAliveEnemies === 1 &&
        this.loneEnemyPinpoint !== null
      ) {
        const lonePos = this.loneEnemyPinpoint.pos;
        const loneZone = this.loneEnemyPinpoint.zoneId;
        const pinchNodes = this.mapMeta.navNodes
          .filter((n) => distanceXZ(n.pos, lonePos) <= 5.5 && distanceXZ(n.pos, lonePos) >= 1.5)
          .sort((a, b) => distanceXZ(a.pos, lonePos) - distanceXZ(b.pos, lonePos));
        const slots: PlanSlot[] = [
          {
            role: 'defuser',
            zone: siteZone,
            taskLabel: this.inTimeCrunch
              ? `CRUNCH: stick defuse on ${siteZone}!`
              : `Man-advantage retake: defuse bomb at ${siteZone}`,
            preferSiteCenter: true,
            exactPos: bombPos,
            directive: 'contact_explode',
            posture: 'preserve_life',
          },
        ];
        const coverCount = Math.max(aliveCount - 1, 1);
        for (let i = 0; i < coverCount; i++) {
          const pinchPos =
            i === 0
              ? cloneVec3(lonePos)
              : pinchNodes[i - 1]
                ? cloneVec3(pinchNodes[i - 1].pos)
                : cloneVec3(lonePos);
          slots.push({
            role: i === 0 ? 'entry' : 'support',
            zone: loneZone,
            exactPos: pinchPos,
            taskLabel: `Man-advantage retake collapse #${i + 1} on lone T (${loneZone})`,
            directive: i === 0 ? 'space_create_wide' : 'trade_follow',
            posture: 'aggressive',
          });
        }
        return slots;
      }

      if (site === 'B') {
        return [
          {
            role: 'defuser',
            zone: siteZone,
            taskLabel: this.inTimeCrunch ? 'CRUNCH: stick defuse on SITE_B!' : 'Retake & defuse bomb at SITE_B (smoke cover)',
            preferSiteCenter: true,
            exactPos: bombPos,
            directive: 'contact_explode',
            posture: 'preserve_life',
          },
          { role: 'entry', zone: 'SITE_B', taskLabel: 'Synchronized space-create swing clearing SITE_B', minSpacing: 3.2, directive: entryDir, posture: coverPosture },
          { role: 'support', zone: 'SITE_B', taskLabel: 'Retake flash & opposite-side trade SITE_B', minSpacing: 3.2, directive: 'trade_follow', posture: coverPosture },
          { role: 'rotator', zone: 'B_TUNNEL', taskLabel: 'Flank pinch B_TUNNEL & aggressive cover', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'trade_follow', posture: coverPosture },
          { role: 'support', zone: 'CT_MID', taskLabel: 'Cover defuser from B-Doors crossfire', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'methodical_clear', posture: coverPosture },
        ];
      }
      return [
        {
          role: 'defuser',
          zone: siteZone,
          taskLabel: this.inTimeCrunch ? 'CRUNCH: stick defuse on SITE_A!' : 'Retake & defuse bomb at SITE_A (smoke cover)',
          preferSiteCenter: true,
          exactPos: bombPos,
          directive: 'contact_explode',
          posture: 'preserve_life',
        },
        { role: 'entry', zone: 'SITE_A', taskLabel: 'Synchronized space-create swing clearing SITE_A', minSpacing: 3.2, directive: entryDir, posture: coverPosture },
        { role: 'support', zone: 'SITE_A', taskLabel: 'Retake flash & opposite-side trade SITE_A', minSpacing: 3.2, directive: 'trade_follow', posture: coverPosture },
        { role: 'rotator', zone: 'A_SHORT', taskLabel: 'Catwalk pinch clearing SITE_A', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: coverPosture },
        { role: 'support', zone: 'A_LONG', taskLabel: 'Pinch A_LONG & cover defuser', edgeToward: siteACenter, minSpacing: 3.0, directive: 'methodical_clear', posture: coverPosture },
      ];
    }

    if (plan.name === 'CT_Stack_A_Read' || plan.name === 'CT_Stack_B_Read') {
      const isA = plan.name === 'CT_Stack_A_Read';
      const stackZone: ZoneId = isA ? 'SITE_A' : 'SITE_B';
      const chokeZone: ZoneId = isA ? 'A_LONG' : 'B_TUNNEL';
      const offZone: ZoneId = 'CT_MID';
      const stackTarget =
        aliveCount <= 2
          ? Math.max(1, aliveCount)
          : Math.max(2, Math.min(aliveCount - 1, Math.round(aliveCount * 0.75)));
      const hasSpotter = aliveCount >= 3;
      const result: PlanSlot[] = [];

      result.push({
        role: isA ? 'anchor_a' : 'anchor_b',
        zone: stackZone,
        taskLabel: `Stack crossfire angle 1 on ${stackZone}`,
        minSpacing: 3.4,
        directive: 'hold_and_bait',
        posture: 'balanced',
      });
      if (stackTarget >= 2) {
        result.push({
          role: 'support',
          zone: stackZone,
          taskLabel: `Stack crossfire angle 2 on ${stackZone}`,
          minSpacing: 3.4,
          directive: 'hold_and_bait',
          posture: 'balanced',
        });
      }
      if (stackTarget >= 3) {
        result.push({
          role: 'rotator',
          zone: chokeZone,
          taskLabel: `Stack choke crossfire at ${chokeZone}`,
          edgeToward: isA ? siteACenter : siteBCenter,
          minSpacing: 3.2,
          directive: 'hold_and_bait',
          posture: 'balanced',
        });
      }
      if (stackTarget >= 4) {
        result.push({
          role: 'entry',
          zone: isA ? 'A_SHORT' : stackZone,
          taskLabel: `Stack crossfire angle 4 covering ${stackZone}`,
          minSpacing: 3.2,
          directive: 'hold_and_bait',
          posture: 'balanced',
        });
      }
      if (hasSpotter) {
        result.push({
          role: 'mid_control',
          zone: offZone,
          taskLabel: `Info-spotter watching off-site/MID for ${stackZone} stack`,
          minSpacing: 3.0,
          directive: 'default_probe',
          posture: 'preserve_life',
        });
      }
      return result;
    }

    if (plan.name === 'CT_Long_Control_311') {
      return [
        { role: 'entry', zone: 'A_LONG', taskLabel: 'Early push & fight for A_LONG control', edgeToward: findZoneCenter(this.mapMeta, 'A_DOORS'), minSpacing: 3.0, directive: 'space_create_wide', posture: 'aggressive' },
        { role: 'support', zone: 'A_LONG', taskLabel: 'Flash-support A_LONG push & trade', minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
        { role: 'anchor_a', zone: 'SITE_A', taskLabel: 'Hold SITE_A / A_SHORT behind Long push', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'balanced' },
        { role: 'mid_control', zone: 'CT_MID', taskLabel: 'Gather MID info from CT_MID', minSpacing: 3.0, directive: 'default_probe', posture: 'preserve_life' },
        { role: 'anchor_b', zone: 'SITE_B', taskLabel: 'Solo anchor SITE_B', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'preserve_life' },
      ];
    }

    if (plan.name === 'CT_Mid_Info_Push') {
      const pushQuietFlank: ZoneId = plan.targetSite === 'B' ? 'B_TUNNEL' : 'A_SHORT';
      const midCenter = findZoneCenter(this.mapMeta, 'MID');
      const flankCenter = findZoneCenter(this.mapMeta, pushQuietFlank);
      return [
        // 3-man MID / Flank buddy-pack push (tradeable within ~5–9m!)
        { role: 'mid_control', zone: 'MID', taskLabel: 'MID buddy pack lead pushing for info', edgeToward: flankCenter, minSpacing: 2.8, directive: 'space_create_wide', posture: 'balanced' },
        { role: 'support', zone: 'MID', taskLabel: 'MID buddy pack trade-follow backing MID push', edgeToward: flankCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        { role: 'entry', zone: pushQuietFlank, taskLabel: `MID buddy pack flank pinch via ${pushQuietFlank} seam`, edgeToward: midCenter, minSpacing: 2.8, directive: 'trade_follow', posture: 'balanced' },
        // 2 disciplined site anchors holding passive crossfire cover
        { role: 'anchor_a', zone: 'SITE_A', taskLabel: 'Anchor SITE_A while Mid pack pushes', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'preserve_life' },
        { role: 'anchor_b', zone: 'SITE_B', taskLabel: 'Anchor SITE_B while Mid pack pushes', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'preserve_life' },
      ];
    }

    if (plan.name === 'CT_Soft_Rotate_A') {
      return [
        { role: 'anchor_a', zone: 'SITE_A', taskLabel: 'Anchor SITE_A against A pressure', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'balanced' },
        { role: 'rotator', zone: 'A_LONG', taskLabel: 'Soft-rotate to reinforce A_LONG', minSpacing: 3.0, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'mid_control', zone: 'A_SHORT', taskLabel: 'Soft-rotate from Mid to A_SHORT', minSpacing: 3.0, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'rotator', zone: 'SITE_A', taskLabel: 'Soft-rotate to SITE_A crossfire', minSpacing: 3.2, directive: 'trade_follow', posture: 'balanced' },
        { role: 'anchor_b', zone: 'SITE_B', taskLabel: 'Disciplined B anchor — hold against fake', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'preserve_life' },
      ];
    }

    if (plan.name === 'CT_Soft_Rotate_B') {
      return [
        { role: 'anchor_b', zone: 'SITE_B', taskLabel: 'Anchor SITE_B against B pressure', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'balanced' },
        { role: 'rotator', zone: 'B_TUNNEL', taskLabel: 'Soft-rotate to contest B_TUNNEL exit', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'mid_control', zone: 'CT_MID', taskLabel: 'Soft-rotate to B-Doors / CT_MID', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'rotator', zone: 'SITE_B', taskLabel: 'Soft-rotate to SITE_B crossfire', minSpacing: 3.2, directive: 'trade_follow', posture: 'balanced' },
        { role: 'anchor_a', zone: 'SITE_A', taskLabel: 'Disciplined A anchor — hold against fake', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'preserve_life' },
      ];
    }

    if (plan.name === 'CT_Hard_Rotate_A') {
      return [
        { role: 'anchor_a', zone: 'SITE_A', taskLabel: 'Hard-rotate crossfire 1 on SITE_A', minSpacing: 3.4, directive: 'hold_and_bait', posture: 'balanced' },
        { role: 'support', zone: 'SITE_A', taskLabel: 'Hard-rotate crossfire 2 on SITE_A', minSpacing: 3.4, directive: 'trade_follow', posture: 'balanced' },
        { role: 'rotator', zone: 'A_SHORT', taskLabel: 'Hard-rotate pinch via A_SHORT', edgeToward: siteACenter, minSpacing: 3.0, directive: 'methodical_clear', posture: 'aggressive' },
        { role: 'rotator', zone: 'A_LONG', taskLabel: 'Hard-rotate contest A_LONG', edgeToward: siteACenter, minSpacing: 3.0, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'mid_control', zone: 'CT_SPAWN', taskLabel: 'Hard-rotate ramp support onto SITE_A', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
      ];
    }

    if (plan.name === 'CT_Hard_Rotate_B') {
      return [
        { role: 'anchor_b', zone: 'SITE_B', taskLabel: 'Hard-rotate crossfire 1 on SITE_B', minSpacing: 3.4, directive: 'hold_and_bait', posture: 'balanced' },
        { role: 'support', zone: 'SITE_B', taskLabel: 'Hard-rotate crossfire 2 on SITE_B', minSpacing: 3.4, directive: 'trade_follow', posture: 'balanced' },
        { role: 'rotator', zone: 'CT_MID', taskLabel: 'Hard-rotate pinch via B-Doors', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'methodical_clear', posture: 'aggressive' },
        { role: 'rotator', zone: 'B_TUNNEL', taskLabel: 'Hard-rotate flank pinch through B_TUNNEL', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'methodical_clear', posture: 'balanced' },
        { role: 'mid_control', zone: 'CT_SPAWN', taskLabel: 'Hard-rotate upper connector onto SITE_B', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
      ];
    }

    // Default: CT_Default_212 — 2-man A buddy crossfire + 2-man B buddy crossfire + 1 Mid-link spotter
    const aLongCenter = findZoneCenter(this.mapMeta, 'A_LONG');
    const bTunnelCenter = findZoneCenter(this.mapMeta, 'B_TUNNEL');
    return [
      // A Buddy Pair (~8m across SITE_A <-> upper A_LONG ramp seam)
      { role: 'anchor_a', zone: 'SITE_A', taskLabel: 'A buddy pair anchor holding SITE_A crossfire', edgeToward: aLongCenter, minSpacing: 3.0, directive: 'hold_and_bait', posture: 'balanced' },
      { role: 'rotator', zone: 'A_LONG', taskLabel: 'A buddy pair trade-rotator holding upper A_LONG ramp', edgeToward: siteACenter, minSpacing: 3.0, directive: 'trade_follow', posture: 'balanced' },
      // B Buddy Pair (tight overlapping crossfire inside SITE_B covering B_TUNNEL mouth)
      { role: 'anchor_b', zone: 'SITE_B', taskLabel: 'B buddy pair anchor holding SITE_B primary crossfire', minSpacing: 3.2, directive: 'hold_and_bait', posture: 'balanced' },
      { role: 'rotator', zone: 'SITE_B', taskLabel: 'B buddy pair trade-rotator crossfire on B_TUNNEL mouth', edgeToward: bTunnelCenter, minSpacing: 3.2, directive: 'trade_follow', posture: 'balanced' },
      // Mid Link Spotter positioned on B-Doors / CT_MID seam to reinforce either buddy pair rapidly
      { role: 'mid_control', zone: 'CT_MID', taskLabel: 'Mid info spotter linked to B-Doors / A-Short', edgeToward: siteBCenter, minSpacing: 3.0, directive: 'default_probe', posture: 'preserve_life' },
    ];
  }

  private buildDroppedBombGuardSlots(aliveCount: number): PlanSlot[] {
    const count = Math.max(1, aliveCount);
    const bomb = this.spottedDroppedBomb;
    const bombPos: Vec3 = bomb
      ? cloneVec3(bomb.pos)
      : findZoneCenter(
          this.mapMeta,
          this.currentPlan.targetSite === 'B'
            ? 'SITE_B'
            : this.currentPlan.targetSite === 'A'
              ? 'SITE_A'
              : 'MID',
        );
    const bombZone: ZoneId = bomb ? bomb.zoneId : resolveZoneAtPos(this.mapMeta, bombPos);

    // Deep T-Territory Safety: NEVER suicide-run into T_SPAWN (or z > 15 without >= +2 man advantage)!
    // Instead hold CT-safe choke cover positions overlooking the exits from T_MID / T_SPAWN!
    const isDeepTTerritory =
      bombZone === 'T_SPAWN' ||
      (bombPos.z > 15.0 && count < this.currentAssessment.estimatedAliveEnemies + 2);

    if (isDeepTTerritory) {
      const usedPositions: Vec3[] = [];
      const addChokeGuard = (
        role: TacticalRole,
        zone: ZoneId,
        watchZone: ZoneId,
        label: string,
      ): PlanSlot => {
        const watchPos = findZoneCenter(this.mapMeta, watchZone);
        const pos = pickZoneCoverGuardPos(this.mapMeta, zone, usedPositions, {
          preferCtSide: true,
          biasToward: watchPos,
          minSpacing: 4.5,
        });
        usedPositions.push(pos);
        return {
          role,
          zone,
          exactPos: pos,
          watchPos,
          taskLabel: label,
          directive: 'hold_and_bait',
          posture: 'preserve_life',
        };
      };

      // Order choke guards toward the side of T territory where the bomb dropped
      const orderedChokes: Array<{ role: TacticalRole; zone: ZoneId; watchZone: ZoneId; label: string }> =
        bombPos.x >= 10.0
          ? [
              { role: 'anchor_a', zone: 'A_LONG', watchZone: 'A_DOORS', label: 'Guard dropped C4 #1 (safe A_LONG choke cover vs deep T bomb)' },
              { role: 'support', zone: 'A_SHORT', watchZone: 'MID', label: 'Guard dropped C4 #2 (safe A_SHORT crossfire vs deep T bomb)' },
              { role: 'rotator', zone: 'CT_MID', watchZone: 'MID', label: 'Anti-flank watch #1 (CT_MID cover vs T_MID exit)' },
              { role: 'anchor_b', zone: 'SITE_B', watchZone: 'B_TUNNEL', label: 'Anti-flank watch #2 (B_TUNNEL mouth cover)' },
              { role: 'mid_control', zone: 'SITE_A', watchZone: 'A_LONG', label: 'Deep cover anchor & trade-support (SITE_A)' },
            ]
          : bombPos.x <= -10.0
            ? [
                { role: 'anchor_b', zone: 'SITE_B', watchZone: 'B_TUNNEL', label: 'Guard dropped C4 #1 (safe B_TUNNEL mouth cover vs deep T bomb)' },
                { role: 'support', zone: 'CT_MID', watchZone: 'MID', label: 'Guard dropped C4 #2 (safe CT_MID choke cover vs deep T bomb)' },
                { role: 'rotator', zone: 'A_SHORT', watchZone: 'MID', label: 'Anti-flank watch #1 (A_SHORT cover vs Mid wrap)' },
                { role: 'anchor_a', zone: 'A_LONG', watchZone: 'A_DOORS', label: 'Anti-flank watch #2 (A_LONG choke cover)' },
                { role: 'mid_control', zone: 'SITE_B', watchZone: 'CT_MID', label: 'Deep cover anchor & trade-support (SITE_B)' },
              ]
            : [
                { role: 'mid_control', zone: 'CT_MID', watchZone: 'MID', label: 'Guard dropped C4 #1 (safe CT_MID cover vs T_SPAWN/T_MID exit)' },
                { role: 'support', zone: 'A_SHORT', watchZone: 'MID', label: 'Guard dropped C4 #2 (safe A_SHORT cover crossfire vs Mid exit)' },
                { role: 'anchor_b', zone: 'SITE_B', watchZone: 'B_TUNNEL', label: 'Anti-flank watch #1 (B_TUNNEL mouth cover)' },
                { role: 'anchor_a', zone: 'A_LONG', watchZone: 'A_DOORS', label: 'Anti-flank watch #2 (A_LONG choke cover)' },
                { role: 'rotator', zone: 'CT_MID', watchZone: 'MID', label: 'Deep cover anchor & trade-support (CT_MID)' },
              ];

      const slots: PlanSlot[] = [];
      for (let i = 0; i < Math.min(count, orderedChokes.length); i++) {
        const spec = orderedChokes[i];
        slots.push(addChokeGuard(spec.role, spec.zone, spec.watchZone, spec.label));
      }
      return slots;
    }

    // Standard Cover-Prioritized Crossfire + Zero-Leak Anti-Flank Allocation (1..5 alive CTs)
    const guardCount = count >= 2 ? 2 : 1;
    const crossfireGuards = pickDroppedBombCrossfirePositions(
      this.mapMeta,
      bombPos,
      bombZone,
      guardCount,
    );
    const usedPositions: Vec3[] = [];
    const slots: PlanSlot[] = [];

    const primaryRole: TacticalRole = A_SIDE_ZONES.has(bombZone)
      ? 'anchor_a'
      : B_SIDE_ZONES.has(bombZone)
        ? 'anchor_b'
        : 'mid_control';

    for (let i = 0; i < crossfireGuards.length; i++) {
      const g = crossfireGuards[i];
      usedPositions.push(cloneVec3(g.pos));
      slots.push({
        role: i === 0 ? primaryRole : 'support',
        zone: g.zoneId,
        exactPos: cloneVec3(g.pos),
        watchPos: cloneVec3(bombPos),
        taskLabel: `Guard dropped C4 #${i + 1} (cover crossfire @ ${g.zoneId})`,
        directive: 'hold_and_bait',
        posture: 'preserve_life',
      });
    }

    const flankPlan = DROPPED_BOMB_FLANK_TABLE[bombZone] ?? {
      flanks: ['A_SHORT', 'CT_MID'] as const,
      secondary: 'SITE_A' as ZoneId,
    };

    // 3+ alive CTs: Dedicated Anti-Flank Watcher #1 protecting bomb guards' backs!
    if (count >= 3) {
      const flankZone0 = flankPlan.flanks[0];
      const flankPos0 = pickZoneCoverGuardPos(this.mapMeta, flankZone0, usedPositions, {
        preferCtSide: true,
        minSpacing: 4.5,
      });
      usedPositions.push(flankPos0);
      const flankWatch0 = getFlankApproachWatchPos(
        this.mapMeta,
        flankZone0,
        flankPos0,
        bombZone,
        bombPos,
      );
      slots.push({
        role: 'rotator',
        zone: flankZone0,
        exactPos: flankPos0,
        watchPos: flankWatch0,
        taskLabel: `Anti-flank watch #1 (${flankZone0} cover) — protect bomb guards`,
        directive: 'hold_and_bait',
        posture: 'preserve_life',
      });
    }

    // 4+ alive CTs: Dedicated Anti-Flank Watcher #2 sealing the 2nd rear approach lane!
    if (count >= 4) {
      const flankZone1 = flankPlan.flanks[1];
      const flankPos1 = pickZoneCoverGuardPos(this.mapMeta, flankZone1, usedPositions, {
        preferCtSide: true,
        minSpacing: 4.5,
      });
      usedPositions.push(flankPos1);
      const flankWatch1 = getFlankApproachWatchPos(
        this.mapMeta,
        flankZone1,
        flankPos1,
        bombZone,
        bombPos,
      );
      slots.push({
        role: 'mid_control',
        zone: flankZone1,
        exactPos: flankPos1,
        watchPos: flankWatch1,
        taskLabel: `Anti-flank watch #2 (${flankZone1} cover) — seal rear lane`,
        directive: 'hold_and_bait',
        posture: 'preserve_life',
      });
    }

    // 5 alive CTs: Deep Anchor / Trade-Support fallback cover!
    if (count >= 5) {
      const secZone = flankPlan.secondary;
      const secPos = pickZoneCoverGuardPos(this.mapMeta, secZone, usedPositions, {
        preferCtSide: true,
        biasToward: bombPos,
        minSpacing: 4.5,
      });
      usedPositions.push(secPos);
      const secWatch = getFlankApproachWatchPos(
        this.mapMeta,
        secZone,
        secPos,
        bombZone,
        bombPos,
      );
      const secRole: TacticalRole =
        secZone === 'SITE_A'
          ? 'anchor_a'
          : secZone === 'SITE_B'
            ? 'anchor_b'
            : 'rotator';
      slots.push({
        role: secRole,
        zone: secZone,
        exactPos: secPos,
        watchPos: secWatch,
        taskLabel: `Deep cover anchor & trade-support (${secZone})`,
        directive: 'hold_and_bait',
        posture: 'preserve_life',
      });
    }

    return slots;
  }

  /**
   * Builds per-agent multi-prong CT retake assignments for `CT_Retake_Stage` and `CT_Retake_Execute`
   * using `retakeProngByAgent` + 2-stage checkpoint tracking (`retakeProngReached`), ensuring CTs
   * genuinely traverse their assigned choke/flank prong before pinching the site from multiple angles!
   */
  private buildCtRetakeAssignments(
    aliveObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
    mandatoryDefuserId: number | null,
    nextAssignments: RoleAssignment[],
    assignedAgentIds: Set<number>,
    usedPositions: Vec3[],
  ): void {
    const site: 'A' | 'B' = this.currentPlan.targetSite ?? 'A';
    const siteZone: ZoneId = site === 'B' ? 'SITE_B' : 'SITE_A';
    const siteCenter = getBombSiteCenter(this.mapMeta, site);
    const bombPos = ref.objective.knownBombPos
      ? cloneVec3(ref.objective.knownBombPos)
      : siteCenter;
    const isStage = this.currentPlan.name === 'CT_Retake_Stage';
    const flashProng: ZoneId = site === 'B' ? 'CT_MID' : 'CT_SPAWN';
    const entryDir: TacticalDirective =
      this.currentEntryStyle === 'methodical_clear' ? 'methodical_clear' : 'space_create_wide';

    const prongSlotCount = new Map<ZoneId, number>();
    let siteSlotCount = 0;
    let flasherAssigned = false;

    for (let i = 0; i < aliveObs.length; i++) {
      const o = aliveObs[i];
      const agentId = o.self.id;
      const prong: ZoneId = this.retakeProngByAgent.get(agentId) ?? flashProng;
      const idxInProng = prongSlotCount.get(prong) ?? 0;
      prongSlotCount.set(prong, idxInProng + 1);
      const isFlank = this.isFlankRetakeProng(site, prong);

      if (isStage) {
        const targetPos = pickSpreadZonePos(this.mapMeta, prong, usedPositions, idxInProng, {
          edgeToward: siteCenter,
          minSpacing: 2.8,
        });
        usedPositions.push(targetPos);

        const wantsFlashLineup = !flasherAssigned && prong === flashProng && o.self.flashes > 0;
        if (wantsFlashLineup) flasherAssigned = true;

        const role: TacticalRole = wantsFlashLineup
          ? 'support'
          : isFlank
            ? 'rotator'
            : idxInProng === 0
              ? 'entry'
              : 'support';
        const directive: TacticalDirective = wantsFlashLineup
          ? 'lineup_execute'
          : idxInProng === 0
            ? 'contact_explode'
            : 'trade_follow';

        assignedAgentIds.add(agentId);
        nextAssignments.push({
          agentId,
          role,
          targetZone: prong,
          targetPos,
          watchPos: cloneVec3(siteCenter),
          taskLabel: `Stage retake prong (${prong}) for ${siteZone} [${this.currentRetakePattern}]`,
          tacticalDirective: directive,
          engagementPosture: 'balanced',
        });
        continue;
      }

      // CT_Retake_Execute: 2-stage checkpoint anti-funnel routing!
      const isDefuser = agentId === mandatoryDefuserId;
      const reached = this.retakeProngReached.has(agentId);
      const fuse = ref.objective.fuseRemaining;
      const directToSite =
        reached ||
        this.currentRetakePattern === 'fast_group_flash' ||
        this.inTimeCrunch ||
        (fuse !== null && fuse < 15.0);

      if (isDefuser) {
        const defuserBypassProng = directToSite || (fuse !== null && fuse < 18.0);
        if (!defuserBypassProng) {
          const prongPos = pickSpreadZonePos(this.mapMeta, prong, usedPositions, idxInProng, {
            edgeToward: siteCenter,
            minSpacing: 2.8,
          });
          usedPositions.push(prongPos);
          assignedAgentIds.add(agentId);
          nextAssignments.push({
            agentId,
            role: 'defuser',
            targetZone: prong,
            targetPos: prongPos,
            watchPos: cloneVec3(bombPos),
            taskLabel: `Split retake prong (${prong}) -> defuse ${siteZone}`,
            tacticalDirective: 'contact_explode',
            engagementPosture: 'preserve_life',
          });
        } else {
          usedPositions.push(cloneVec3(bombPos));
          assignedAgentIds.add(agentId);
          nextAssignments.push({
            agentId,
            role: 'defuser',
            targetZone: siteZone,
            targetPos: cloneVec3(bombPos),
            watchPos: cloneVec3(bombPos),
            taskLabel: this.inTimeCrunch
              ? `CRUNCH: stick defuse on ${siteZone}!`
              : `Retake & defuse bomb at ${siteZone} (smoke cover)`,
            tacticalDirective: 'contact_explode',
            engagementPosture: 'preserve_life',
          });
        }
        continue;
      }

      if (!directToSite) {
        // Stage 1 of Execute: route FIRST to assigned prong mouth so A* NEVER funnels back into main arch!
        const prongPos = pickSpreadZonePos(this.mapMeta, prong, usedPositions, idxInProng, {
          edgeToward: siteCenter,
          minSpacing: 2.8,
        });
        usedPositions.push(prongPos);
        assignedAgentIds.add(agentId);
        nextAssignments.push({
          agentId,
          role: isFlank ? 'rotator' : idxInProng === 0 ? 'entry' : 'support',
          targetZone: prong,
          targetPos: prongPos,
          watchPos: cloneVec3(siteCenter),
          taskLabel: `Split retake prong (${prong}) -> pinch ${siteZone}`,
          tacticalDirective: 'contact_explode',
          engagementPosture: 'aggressive',
        });
        continue;
      }

      // Stage 2 of Execute: prong checkpoint reached -> pinch into siteZone from THIS prong's angle!
      const prongCenter = findZoneCenter(this.mapMeta, prong);
      const siteEntryPos = pickSpreadZonePos(this.mapMeta, siteZone, usedPositions, siteSlotCount++, {
        edgeToward: prongCenter,
        minSpacing: 3.2,
      });
      usedPositions.push(siteEntryPos);
      assignedAgentIds.add(agentId);
      nextAssignments.push({
        agentId,
        role: isFlank ? 'rotator' : idxInProng === 0 ? 'entry' : 'support',
        targetZone: siteZone,
        targetPos: siteEntryPos,
        watchPos: cloneVec3(bombPos),
        taskLabel:
          this.currentRetakePattern === 'fast_group_flash'
            ? `Fast flash-group swing clearing ${siteZone} (${prong})`
            : `Pinch ${siteZone} from ${prong} (${this.currentRetakePattern})`,
        tacticalDirective: idxInProng === 0 ? entryDir : 'trade_follow',
        engagementPosture: 'aggressive',
      });
    }
  }

  private applyDirectivesAndReservations(
    assignments: RoleAssignment[],
    aliveObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
  ): void {
    const obsById = new Map<number, TeamStructuredObservation>();
    for (let i = 0; i < aliveObs.length; i++) {
      obsById.set(aliveObs[i].self.id, aliveObs[i]);
    }

    const planName = this.currentPlan.name;
    const leadSide: -1 | 1 = this.currentDirectiveSide;
    const tradeSide: -1 | 1 = leadSide === 1 ? -1 : 1;

    // 1. Pair space_create_wide with opposite-side trade_follow!
    let hasSpaceCreator = false;
    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i];
      if (!obsById.has(a.agentId)) continue;
      if (a.tacticalDirective === 'space_create_wide') {
        a.directiveSide = leadSide;
        hasSpaceCreator = true;
      } else if (a.tacticalDirective === 'trade_follow') {
        a.directiveSide = tradeSide;
      }
    }
    if (hasSpaceCreator) {
      // Ensure at least one alive teammate gets opposite-side trade_follow if available
      const hasTrade = assignments.some(
        (a) => obsById.has(a.agentId) && a.tacticalDirective === 'trade_follow',
      );
      if (!hasTrade) {
        const follower = assignments.find(
          (a) =>
            obsById.has(a.agentId) &&
            a.tacticalDirective !== 'space_create_wide' &&
            a.role !== 'carrier' &&
            a.role !== 'defuser',
        );
        if (follower) {
          follower.tacticalDirective = 'trade_follow';
          follower.directiveSide = tradeSide;
        }
      }
    }

    // 2. Match unfulfilled UtilityReservations to alive agents who hold that utility!
    const reservedByAgent = new Set<number>();
    const lineupAssignedAgent = new Set<number>();

    const isDefensiveHoldPlan = this.isCtDefensiveHoldPlan(planName);

    const isExecuteLineupPlan =
      planName === 'T_Execute_Stage' ||
      planName === 'T_Execute_B' ||
      planName === 'T_Split_A' ||
      planName === 'CT_Retake_Stage' ||
      planName === 'CT_Retake_Execute';

    const isFakePlan = planName === 'T_Fake_A_Hit_B' || planName === 'T_Fake_B_Hit_A';
    const isPostPlantPlan = planName === 'T_PostPlant_Crossfire';
    const timingRoundElapsed = this.getEffectiveTimingElapsed(ref);

    for (let r = 0; r < this.reservations.length; r++) {
      const res = this.reservations[r];
      if (res.fulfilled) continue;

      const lineup = res.lineupId
        ? this.mapMeta.lineups?.find((l) => l.id === res.lineupId)
        : undefined;
      const chokeTargetPos = lineup ? lineup.targetPos : findZoneCenter(this.mapMeta, res.targetZone);

      // In-flight smoke dedup: NEVER assign/trigger a 2nd smoke on the same choke within 5.5m of an in-flight own smoke!
      if (res.utility === 'smoke' && this.hasInFlightOwnSmokeNear(chokeTargetPos, ref.simTime, 5.5)) {
        res.assignedAgentId = null;
        continue;
      }

      // Verify existing assignee still alive and still holds the reserved utility.
      if (res.assignedAgentId !== null) {
        const prevObs = obsById.get(res.assignedAgentId);
        if (!prevObs || countAgentUtility(prevObs, res.utility) <= 0) {
          res.assignedAgentId = null;
        }
      }

      // Dropped-Bomb Pickup Denial Utility Reservation:
      // Prefer Molotov > HE > Smoke held by a Bomb Crossfire Guard so v0Bot holds it ready to deny pickup!
      if (res.purpose === 'deny_dropped_bomb') {
        const bombGuards = assignments.filter(
          (a) => a.taskLabel.startsWith('Guard dropped C4 #') && obsById.has(a.agentId),
        );
        const searchPool = bombGuards.length > 0 ? bombGuards : assignments.filter((a) => obsById.has(a.agentId));
        const denyOrder: readonly UtilityId[] = ['molotov', 'he', 'smoke'];
        const bombRefPos = this.spottedDroppedBomb?.pos ?? findZoneCenter(this.mapMeta, res.targetZone);

        let chosenAgentId: number | null = null;
        let chosenUtil: UtilityId = res.utility;
        for (let k = 0; k < denyOrder.length; k++) {
          const kind = denyOrder[k];
          let bestId: number | null = null;
          let bestDist = Infinity;
          for (let i = 0; i < searchPool.length; i++) {
            const g = searchPool[i];
            const gObs = obsById.get(g.agentId);
            if (!gObs || countAgentUtility(gObs, kind) <= 0) continue;
            const d = distanceXZ(gObs.self.pos, bombRefPos);
            if (
              d < bestDist - 1e-6 ||
              (Math.abs(d - bestDist) <= 1e-6 && bestId !== null && g.agentId < bestId)
            ) {
              bestDist = d;
              bestId = g.agentId;
            }
          }
          if (bestId !== null) {
            chosenAgentId = bestId;
            chosenUtil = kind;
            break;
          }
        }
        res.utility = chosenUtil;
        res.assignedAgentId = chosenAgentId;
        if (this.spottedDroppedBomb) {
          res.targetZone = this.spottedDroppedBomb.zoneId;
        }
        if (chosenAgentId !== null) {
          const guardAssign = assignments.find((a) => a.agentId === chosenAgentId);
          if (guardAssign) {
            guardAssign.reservedUtility = chosenUtil;
            reservedByAgent.add(chosenAgentId);
          }
        }
        continue;
      }

      if (res.assignedAgentId === null) {
        const refPos = lineup ? lineup.standPos : findZoneCenter(this.mapMeta, res.targetZone);

        // Real-utility fakes bind BOTH smoke + flash reservations to the single fake `lurk` agent!
        if (res.purpose === 'fake_utility') {
          const fakeLurk = assignments.find((a) => a.role === 'lurk' && obsById.has(a.agentId));
          if (fakeLurk) {
            const lurkObs = obsById.get(fakeLurk.agentId)!;
            if (countAgentUtility(lurkObs, res.utility) > 0) {
              res.assignedAgentId = fakeLurk.agentId;
            }
          }
        } else {
          let bestAgentId: number | null = null;
          let bestScore = Infinity;

          for (let i = 0; i < assignments.length; i++) {
            const a = assignments[i];
            const aObs = obsById.get(a.agentId);
            if (!aObs || countAgentUtility(aObs, res.utility) <= 0) continue;

            // Defuse smoke prefers defuser; execute lineups prefer support/entry/rotator over carrier.
            if (res.purpose === 'defuse_smoke' && a.role === 'defuser') {
              bestAgentId = a.agentId;
              break;
            }
            if (lineup && a.role === 'carrier' && aliveObs.length >= 2) continue;

            // Protect split/surround retake flankers from being pulled back to a different choke's flash lineup!
            let retakeProngMatchBonus = 0;
            if (
              lineup &&
              (planName === 'CT_Retake_Stage' || planName === 'CT_Retake_Execute')
            ) {
              const lineupProng = resolveZoneAtPos(this.mapMeta, lineup.standPos);
              const assignedProng = this.retakeProngByAgent.get(a.agentId);
              if (
                this.currentRetakePattern !== 'fast_group_flash' &&
                assignedProng !== undefined &&
                assignedProng !== lineupProng
              ) {
                continue;
              }
              if (assignedProng === lineupProng) {
                retakeProngMatchBonus = -14;
              }
            }

            const alreadyBusyPenalty = lineupAssignedAgent.has(a.agentId) ? 25 : 0;
            const zoneMatchBonus = a.targetZone === res.targetZone ? -10 : 0;
            const roleBonus =
              a.role === 'support' || a.role === 'anchor_a' || a.role === 'anchor_b' ? -6 : 0;
            const dist = distanceXZ(aObs.self.pos, refPos);
            const score = dist + alreadyBusyPenalty + zoneMatchBonus + roleBonus + retakeProngMatchBonus;
            if (score < bestScore) {
              bestScore = score;
              bestAgentId = a.agentId;
            }
          }
          res.assignedAgentId = bestAgentId;
        }
      }

      if (res.assignedAgentId !== null) {
        const assignee = assignments.find((a) => a.agentId === res.assignedAgentId);
        if (assignee) {
          if (!reservedByAgent.has(assignee.agentId)) {
            assignee.reservedUtility = res.utility;
            reservedByAgent.add(assignee.agentId);
          }

          const skipLineupDetour =
            this.inTimeCrunch ||
            (this.team === 'T' &&
              ref.objective.bombStatus === 'carried' &&
              (ref.roundTimeRemaining <= 35.0 ||
                (this.currentAssessment.aliveAllies >= 2 &&
                  this.currentAssessment.estimatedAliveEnemies === 1)));
          if (res.lineupId && !lineupAssignedAgent.has(assignee.agentId) && !skipLineupDetour) {
            if (lineup) {
              const smokeState =
                lineup.utility === 'smoke'
                  ? this.getChokeSmokeState(aliveObs, lineup.targetPos, ref.simTime)
                  : { hasActiveSmoke: false, freshestSmokeAge: Infinity };
              const freshSmokeBlocking =
                isDefensiveHoldPlan &&
                lineup.utility === 'smoke' &&
                smokeState.hasActiveSmoke &&
                smokeState.freshestSmokeAge < 14.0;
              const isLayeredResmoke =
                isDefensiveHoldPlan &&
                lineup.utility === 'smoke' &&
                ref.roundTimeRemaining > 28.0 &&
                !freshSmokeBlocking &&
                (this.resmokeChokeZones.has(lineup.targetZone) ||
                  (smokeState.hasActiveSmoke && smokeState.freshestSmokeAge >= 14.0));
              const earlyChokeTimingUnlock =
                isDefensiveHoldPlan &&
                ref.roundTimeRemaining > 28.0 &&
                !freshSmokeBlocking &&
                (lineup.utility === 'smoke' || lineup.utility === 'molotov') &&
                (lineup.targetZone === 'B_TUNNEL' || lineup.targetZone === 'A_LONG') &&
                timingRoundElapsed + 2.5 >=
                  earliestEnemyArrivalSec(this.mapMeta, 'T', lineup.targetPos);

              // Activate defensive plug choke lineups on early Banana/Long timing, layered re-smoke (>=14s), OR enemy presence/heavy push!
              const ctChokeHot =
                isDefensiveHoldPlan &&
                !freshSmokeBlocking &&
                (isLayeredResmoke ||
                  earlyChokeTimingUnlock ||
                  (lineup.executeGroup === 'CT_Hold_B' &&
                    (this.currentPresence.estB >= 0.55 ||
                      (this.currentAssessment.zoneThreat.B_TUNNEL ?? 0) >= 0.45 ||
                      this.activeHeavyPushDefense?.sector === 'B')) ||
                  (lineup.executeGroup === 'CT_Hold_A' &&
                    (this.currentPresence.estA >= 0.55 ||
                      (this.currentAssessment.zoneThreat.A_LONG ?? 0) >= 0.45 ||
                      this.activeHeavyPushDefense?.sector === 'A')));

              if (isFakePlan && res.purpose === 'fake_utility') {
                assignee.tacticalDirective = 'lineup_execute';
                assignee.lineupId = lineup.id;
                assignee.targetPos = cloneVec3(lineup.standPos);
                assignee.targetZone = resolveZoneAtPos(this.mapMeta, lineup.standPos);
                assignee.taskLabel = `Fake utility (${res.utility}): ${lineup.name}`;
                lineupAssignedAgent.add(assignee.agentId);
              } else if (
                isExecuteLineupPlan &&
                this.currentEntryStyle === 'lineup_execute' &&
                assignee.role !== 'defuser'
              ) {
                // Keep 1 space-creator free to swing if we have >= 3 alive!
                if (assignee.tacticalDirective !== 'space_create_wide' || aliveObs.length <= 2) {
                  assignee.tacticalDirective = 'lineup_execute';
                  assignee.lineupId = lineup.id;
                  assignee.targetPos = cloneVec3(lineup.standPos);
                  assignee.targetZone = resolveZoneAtPos(this.mapMeta, lineup.standPos);
                  assignee.taskLabel = `Lineup execute: ${lineup.name}`;
                  lineupAssignedAgent.add(assignee.agentId);
                }
              } else if (ctChokeHot) {
                assignee.tacticalDirective = 'defensive_plug_choke';
                assignee.lineupId = lineup.id;
                assignee.targetPos = cloneVec3(lineup.standPos);
                assignee.targetZone = resolveZoneAtPos(this.mapMeta, lineup.standPos);
                assignee.taskLabel = isLayeredResmoke
                  ? `Re-smoke choke: ${lineup.name}`
                  : `Plug choke: ${lineup.name}`;
                lineupAssignedAgent.add(assignee.agentId);
              } else if (isPostPlantPlan) {
                const playTime =
                  ref.objective.fuseRemaining !== null && ref.objective.fuseRemaining < 12.0;
                if (!playTime) {
                  assignee.tacticalDirective = 'post_plant_seal';
                  assignee.lineupId = lineup.id;
                  assignee.targetPos = cloneVec3(lineup.standPos);
                  assignee.taskLabel = `Post-plant seal: ${lineup.name}`;
                  lineupAssignedAgent.add(assignee.agentId);
                }
              }
            }
          } else if (
            !res.lineupId &&
            isDefensiveHoldPlan &&
            res.utility === 'smoke' &&
            res.purpose === 'isolate_choke' &&
            ref.roundTimeRemaining > 28.0 &&
            !lineupAssignedAgent.has(assignee.agentId) &&
            !skipLineupDetour
          ) {
            // Contested choke without a static CT lineup (e.g., A_SHORT / MID) -> still issue Re-smoke / Plug directive!
            const smokeState = this.getChokeSmokeState(aliveObs, chokeTargetPos, ref.simTime);
            const isLayeredResmoke =
              this.resmokeChokeZones.has(res.targetZone) ||
              (smokeState.hasActiveSmoke && smokeState.freshestSmokeAge >= 14.0);
            if (!smokeState.hasActiveSmoke || isLayeredResmoke) {
              assignee.tacticalDirective = 'defensive_plug_choke';
              assignee.taskLabel = isLayeredResmoke
                ? `Re-smoke choke: ${res.targetZone}`
                : `Plug choke: ${res.targetZone}`;
              lineupAssignedAgent.add(assignee.agentId);
            }
          } else if (!res.lineupId && isFakePlan && res.purpose === 'fake_utility') {
            assignee.taskLabel = `Fake utility (${res.utility}) at ${res.targetZone}`;
          }
        }
      }
    }

    // 3. Voluntary Teammate Utility Drop Passing (CT defuser smoke pass + T execute/default passes)
    this.applyUtilityDropPassing(assignments, aliveObs, ref.simTime);

    // 4. Immediate Buddy-Hunt Collapse on `backup_requested`:
    // Redirect 1–2 nearest unengaged teammates (outside critical plant/defuse crunch) with `trade_follow`!
    this.applyBackupHuntCollapse(assignments, aliveObs, ref);

    // 4b. Post-Info-Peek Tactical Decisions:
    // - Case A (>= 2 enemies visually spotted on defense): deep crossfire (`hold_and_bait` + `preserve_life`)
    //   for local defenders (preserving choke utility) + rapid rotator pull into mutually-tradeable crossfire!
    // - Case B (isolated 1 enemy visually spotted, no other sector cues in 5s, >= 2 allies within 24m):
    //   2-man opportunistic punish catch (`space_create_wide` + opposite `trade_follow`), keeping opposite anchor safe!
    this.applyPostInfoDecisions(assignments, aliveObs, ref);

    // 4c. CT IGL Anti-AWP Posture Adaptation: non-AWP CTs assigned near a spotted long-lane enemy AWP
    // hold tight close off-angles (`hold_and_bait` + `preserve_life`) instead of dry-peeking 30m into AWP!
    this.applyCtAntiAwpPosture(assignments, aliveObs, ref.simTime);

    // 5. Stick-defuse / Emergency plant crunch posture overrides (forbid tucking/retreating!)
    if (this.inTimeCrunch) {
      for (let i = 0; i < assignments.length; i++) {
        const a = assignments[i];
        if (!obsById.has(a.agentId)) continue;
        if (a.role !== 'defuser') {
          a.engagementPosture = 'aggressive';
        }
      }
    }
  }

  private applyPostInfoDecisions(
    assignments: RoleAssignment[],
    aliveObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
  ): void {
    if (this.inTimeCrunch) return;
    // Hard anti-bait guard: NEVER pull CT_Guard_Dropped_Bomb defenders off cover crossfire/anti-flank!
    if (this.currentPlan.name === 'CT_Guard_Dropped_Bomb') return;
    const simTime = ref.simTime;
    const obsById = new Map<number, TeamStructuredObservation>();
    for (let i = 0; i < aliveObs.length; i++) {
      obsById.set(aliveObs[i].self.id, aliveObs[i]);
    }

    // ---- CASE A: Heavy Multi-Enemy Push Spotted on Defense -> Deep Crossfire & Rapid Rotate ----
    if (
      this.activeHeavyPushDefense !== null &&
      simTime - this.activeHeavyPushDefense.observedAtSimTime <= 5.0
    ) {
      const heavy = this.activeHeavyPushDefense;
      const isTPostPlant =
        this.team === 'T' &&
        ref.gameMode === 'bomb_defusal' &&
        ref.objective.bombStatus === 'planted';
      const plantedSite: 'A' | 'B' =
        ref.objective.bombSite ?? (this.currentPlan.targetSite === 'B' ? 'B' : 'A');
      const pushedSiteZone: ZoneId = isTPostPlant
        ? plantedSite === 'B'
          ? 'SITE_B'
          : 'SITE_A'
        : heavy.sector === 'A'
          ? 'SITE_A'
          : heavy.sector === 'B'
            ? 'SITE_B'
            : 'CT_MID';
      const pushedSitePos = isTPostPlant
        ? ref.objective.knownBombPos ?? getBombSiteCenter(this.mapMeta, plantedSite)
        : heavy.sector === 'A'
          ? getBombSiteCenter(this.mapMeta, 'A')
          : heavy.sector === 'B'
            ? getBombSiteCenter(this.mapMeta, 'B')
            : findZoneCenter(this.mapMeta, 'CT_MID');

      const isZoneInPushedSector = (z: ZoneId): boolean => {
        if (isTPostPlant) {
          return plantedSite === 'B' ? B_SIDE_ZONES.has(z) : A_SIDE_ZONES.has(z);
        }
        if (heavy.sector === 'A') return A_SIDE_ZONES.has(z);
        if (heavy.sector === 'B') return B_SIDE_ZONES.has(z);
        return z === 'MID' || z === 'CT_MID' || z === 'A_SHORT' || z === 'T_MID';
      };

      const rotatorCandidates: Array<{ assign: RoleAssignment; dist: number }> = [];
      for (let i = 0; i < assignments.length; i++) {
        const a = assignments[i];
        const aObs = obsById.get(a.agentId);
        if (!aObs) continue;

        // Preserve active choke-delay utility lineups so smoke/molotov delay lands cleanly!
        if (
          a.tacticalDirective === 'defensive_plug_choke' ||
          a.tacticalDirective === 'post_plant_seal' ||
          a.tacticalDirective === 'lineup_execute'
        ) {
          continue;
        }

        if (isTPostPlant || isZoneInPushedSector(a.targetZone) || isZoneInPushedSector(aObs.self.zoneId)) {
          // Local site defenders (and all post-plant Ts!) hold deep mutually-tradeable crossfire (no isolated dry-peeks!)
          a.tacticalDirective = 'hold_and_bait';
          a.engagementPosture = 'preserve_life';
          if (!a.taskLabel.includes('[Deep crossfire]')) {
            a.taskLabel = `${a.taskLabel} [Deep crossfire]`;
          }
        } else if (
          a.role !== 'defuser' &&
          a.role !== 'carrier' &&
          !(this.team === 'CT' && heavy.sector === 'MID' && (a.role === 'anchor_a' || a.role === 'anchor_b'))
        ) {
          rotatorCandidates.push({
            assign: a,
            dist: distanceXZ(aObs.self.pos, pushedSitePos),
          });
        }
      }

      // Pull up to 2 nearest available rotators rapidly to reinforce the deep crossfire (CT pre-plant)!
      rotatorCandidates.sort((a, b) => a.dist - b.dist || a.assign.agentId - b.assign.agentId);
      const pullCount = isTPostPlant ? 0 : Math.min(2, rotatorCandidates.length);
      const usedCrossfirePos: Vec3[] = [];
      for (let i = 0; i < assignments.length; i++) {
        if (assignments[i].targetZone === pushedSiteZone) {
          usedCrossfirePos.push(assignments[i].targetPos);
        }
      }
      for (let r = 0; r < pullCount; r++) {
        const rot = rotatorCandidates[r].assign;
        rot.targetZone = pushedSiteZone;
        rot.targetPos = pickSpreadZonePos(this.mapMeta, pushedSiteZone, usedCrossfirePos, r, {
          minSpacing: 3.2,
        });
        usedCrossfirePos.push(rot.targetPos);
        rot.tacticalDirective = 'trade_follow';
        rot.engagementPosture = 'balanced';
        rot.taskLabel = `Rapid crossfire rotate to ${pushedSiteZone} (${heavy.count} vis)`;
      }
      return;
    }

    // ---- CASE B: Isolated Lone Enemy Visual Spotted -> 2-Man Punish / Catch Collapse (出击抓人) ----
    // HARD BAN when bombStatus === 'planted' (time is T's weapon — NEVER pull Ts off-site to chase!)
    if (ref.gameMode === 'bomb_defusal' && ref.objective.bombStatus === 'planted') {
      return;
    }
    if (
      this.activeInfoPunish !== null &&
      simTime < this.activeInfoPunish.expiresAtSimTime &&
      simTime - this.activeInfoPunish.lastSeenSimTime <= 4.0
    ) {
      const punish = this.activeInfoPunish;
      const isCtPrePlant =
        this.team === 'CT' &&
        ref.gameMode === 'bomb_defusal' &&
        ref.objective.bombStatus !== 'planted';

      const eligible: Array<{ assign: RoleAssignment; dist: number }> = [];
      for (let i = 0; i < assignments.length; i++) {
        const a = assignments[i];
        const aObs = obsById.get(a.agentId);
        if (!aObs) continue;
        if (a.role === 'carrier' || a.role === 'defuser') continue;
        if (a.tacticalDirective === 'lineup_execute') continue;
        // Preserve opposite-site anchor so the team never over-commits all 5 players on 1 pick!
        if (isCtPrePlant && punish.sector === 'A' && a.role === 'anchor_b') continue;
        if (isCtPrePlant && punish.sector === 'B' && a.role === 'anchor_a') continue;

        const d = distanceXZ(aObs.self.pos, punish.pos);
        if (d <= 24.0) {
          eligible.push({ assign: a, dist: d });
        }
      }

      if (eligible.length < 2) return;
      eligible.sort((a, b) => a.dist - b.dist || a.assign.agentId - b.assign.agentId);

      const leadSide: -1 | 1 = this.currentDirectiveSide;
      const tradeSide: -1 | 1 = leadSide === 1 ? -1 : 1;
      const lead = eligible[0].assign;
      const trader = eligible[1].assign;

      lead.tacticalDirective = 'space_create_wide';
      lead.directiveSide = leadSide;
      lead.targetZone = punish.zoneId;
      lead.targetPos = cloneVec3(punish.pos);
      lead.engagementPosture = 'aggressive';
      lead.dropUtilityKind = undefined;
      lead.dropToAgentId = undefined;
      lead.taskLabel = `Info-punish 2v1 catch (${punish.zoneId})`;

      trader.tacticalDirective = 'trade_follow';
      trader.directiveSide = tradeSide;
      trader.targetZone = punish.zoneId;
      trader.targetPos = cloneVec3(punish.pos);
      trader.engagementPosture = 'aggressive';
      trader.dropUtilityKind = undefined;
      trader.dropToAgentId = undefined;
      trader.taskLabel = `Info-punish 2v1 catch (${punish.zoneId})`;
    }
  }

  private applyCtAntiAwpPosture(
    assignments: RoleAssignment[],
    aliveObs: TeamStructuredObservation[],
    simTime: number,
  ): void {
    if (this.team !== 'CT' || this.inTimeCrunch) return;
    if (
      this.currentPlan.name === 'CT_Retake_Execute' ||
      this.currentPlan.name === 'CT_Advantage_Sync_Collapse'
    ) {
      return;
    }
    const freshAwp = this.getFreshEnemyAwp(simTime);
    if (!freshAwp || !CT_ANTI_AWP_LONG_ZONES.has(freshAwp.zoneId)) return;

    const obsById = new Map<number, TeamStructuredObservation>();
    for (let i = 0; i < aliveObs.length; i++) {
      obsById.set(aliveObs[i].self.id, aliveObs[i]);
    }

    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i];
      if (a.role === 'defuser') continue;
      if (
        a.tacticalDirective === 'lineup_execute' ||
        a.tacticalDirective === 'defensive_plug_choke'
      ) {
        continue;
      }
      const aObs = obsById.get(a.agentId);
      if (!aObs) continue;
      // Only protect non-AWP teammates; our own AWPer can still duel long lines!
      if (aObs.self.activeWeapon === 'awp' || this.ownAwpAgentIds.has(a.agentId)) continue;
      if (!CT_ANTI_AWP_AFFECTED_ZONES.has(a.targetZone)) continue;

      a.engagementPosture = 'preserve_life';
      a.tacticalDirective = 'hold_and_bait';
      if (!a.taskLabel.includes('[Anti-AWP close angle]')) {
        a.taskLabel = `${a.taskLabel} [Anti-AWP close angle]`;
      }
    }
  }

  private applyBackupHuntCollapse(
    assignments: RoleAssignment[],
    aliveObs: TeamStructuredObservation[],
    ref: TeamStructuredObservation,
  ): void {
    if (!this.pendingBackup) return;
    const req = this.pendingBackup;
    const obsById = new Map<number, TeamStructuredObservation>();
    for (let i = 0; i < aliveObs.length; i++) {
      obsById.set(aliveObs[i].self.id, aliveObs[i]);
    }

    const reqObs = obsById.get(req.agentId);
    if (!reqObs || ref.simTime >= req.expiresAtSimTime) {
      this.pendingBackup = null;
      return;
    }

    // Do not interrupt critical plant/defuse crunch or dedicated man-advantage endgame lock/collapse!
    const isCriticalPlantOrDefuseCrunch =
      this.inTimeCrunch ||
      this.currentPlan.name === 'T_Advantage_LockCrossfire' ||
      this.currentPlan.name === 'CT_Advantage_LockCrossfire' ||
      this.currentPlan.name === 'T_Advantage_Sync_Collapse' ||
      this.currentPlan.name === 'CT_Advantage_Sync_Collapse' ||
      (this.team === 'T' &&
        ref.gameMode === 'bomb_defusal' &&
        ref.objective.bombStatus === 'carried' &&
        ref.roundTimeRemaining <= 35.0) ||
      (this.team === 'CT' &&
        ref.gameMode === 'bomb_defusal' &&
        ref.objective.bombStatus === 'planted' &&
        (ref.objective.fuseRemaining ?? 40) <= 18.0);
    if (isCriticalPlantOrDefuseCrunch) return;

    const useLiveReqPos = distanceXZ(reqObs.self.pos, req.pos) <= 12.0;
    const targetPos = useLiveReqPos ? reqObs.self.pos : req.pos;
    const targetZone = useLiveReqPos ? reqObs.self.zoneId : req.zoneId;

    // Hard anti-bait guard for CT_Guard_Dropped_Bomb: ONLY allow local backup within <= 15m of dropped C4!
    if (this.currentPlan.name === 'CT_Guard_Dropped_Bomb') {
      if (
        !this.spottedDroppedBomb ||
        distanceXZ(targetPos, this.spottedDroppedBomb.pos) > 15.0
      ) {
        return;
      }
    }

    // Post-plant T discipline: never pull Ts >16m off the planted site on a distant backup_requested!
    if (
      this.team === 'T' &&
      ref.gameMode === 'bomb_defusal' &&
      ref.objective.bombStatus === 'planted'
    ) {
      const plantedSite: 'A' | 'B' =
        ref.objective.bombSite ?? (this.currentPlan.targetSite === 'B' ? 'B' : 'A');
      const anchorPos = ref.objective.knownBombPos ?? getBombSiteCenter(this.mapMeta, plantedSite);
      if (distanceXZ(targetPos, anchorPos) > 16.0) {
        return;
      }
    }

    const candidates: Array<{ assign: RoleAssignment; dist: number }> = [];
    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i];
      if (a.agentId === req.agentId) continue;
      if (a.role === 'carrier' || a.role === 'defuser') continue;
      if (a.tacticalDirective === 'lineup_execute') continue;
      const aObs = obsById.get(a.agentId);
      if (!aObs) continue;
      // Only redirect unengaged teammates (not actively trading fire with visible enemies elsewhere)
      if (aObs.visibleEnemies.length > 0) continue;
      const dist = distanceXZ(aObs.self.pos, targetPos);
      if (dist <= 36.0) {
        candidates.push({ assign: a, dist });
      }
    }
    if (candidates.length === 0) return;

    candidates.sort((a, b) => a.dist - b.dist || a.assign.agentId - b.assign.agentId);
    const leadSide: -1 | 1 = this.currentDirectiveSide;
    const tradeSide: -1 | 1 = leadSide === 1 ? -1 : 1;
    const helperCount = Math.min(2, candidates.length);

    for (let h = 0; h < helperCount; h++) {
      const helper = candidates[h].assign;
      helper.tacticalDirective = 'trade_follow';
      helper.directiveSide = h === 0 ? tradeSide : leadSide;
      helper.targetZone = targetZone;
      helper.targetPos = cloneVec3(targetPos);
      helper.engagementPosture = 'aggressive';
      helper.dropUtilityKind = undefined;
      helper.dropToAgentId = undefined;
      helper.taskLabel = `Buddy-hunt collapse #${h + 1} with ally #${req.agentId} in ${targetZone}`;
    }
  }

  private isUtilityReservedForAgent(
    agentId: number,
    kind: UtilityId,
    assign: RoleAssignment,
  ): boolean {
    if (assign.reservedUtility === kind) return true;
    for (let r = 0; r < this.reservations.length; r++) {
      const res = this.reservations[r];
      if (!res.fulfilled && res.assignedAgentId === agentId && res.utility === kind) {
        return true;
      }
    }
    return false;
  }

  private hasNearbyDroppedUtility(
    aliveObs: TeamStructuredObservation[],
    pos: Vec3,
    kind: UtilityId,
    radius: number,
  ): boolean {
    for (let i = 0; i < aliveObs.length; i++) {
      const drops = aliveObs[i].visibleDroppedUtilities;
      for (let d = 0; d < drops.length; d++) {
        if (drops[d].kind === kind && distanceXZ(drops[d].pos, pos) <= radius) {
          return true;
        }
      }
    }
    return false;
  }

  private applyUtilityDropPassing(
    assignments: RoleAssignment[],
    aliveObs: TeamStructuredObservation[],
    simTime: number,
  ): void {
    const obsById = new Map<number, TeamStructuredObservation>();
    for (let i = 0; i < aliveObs.length; i++) {
      obsById.set(aliveObs[i].self.id, aliveObs[i]);
    }

    const planName = this.currentPlan.name;
    const isTUtilityPassPlan =
      this.team === 'T' &&
      !this.inTimeCrunch &&
      (planName === 'T_Execute_Stage' ||
        planName === 'T_Split_A' ||
        planName === 'T_Execute_B' ||
        planName === 'T_Default_Control');

    // Capture any active pass from prior tick for smooth distance hysteresis before refreshing.
    const prevActivePasses = new Map<number, { kind: UtilityId; toId: number }>();
    for (const prev of this.assignmentsByAgent.values()) {
      if (prev.dropUtilityKind && prev.dropToAgentId !== undefined) {
        prevActivePasses.set(prev.agentId, {
          kind: prev.dropUtilityKind,
          toId: prev.dropToAgentId,
        });
      }
    }

    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i];
      a.dropUtilityKind = undefined;
      a.dropToAgentId = undefined;
      a.taskLabel = stripDropTag(a.taskLabel);
    }

    const assignDrop = (
      donor: RoleAssignment,
      rec: RoleAssignment,
      kind: UtilityId,
      roleHint: string,
    ): void => {
      donor.dropUtilityKind = kind;
      donor.dropToAgentId = rec.agentId;
      donor.taskLabel = `${stripDropTag(donor.taskLabel)} (drop ${kind} to ${roleHint} #${rec.agentId})`;
    };

    // 3a. CT Defuser Smoke Pass: if defuser lacks smoke and a nearby alive teammate (<= 12m) holds one.
    const defuserAssign = assignments.find((a) => a.role === 'defuser' && obsById.has(a.agentId));
    if (defuserAssign) {
      const defObs = obsById.get(defuserAssign.agentId)!;
      const defCooldown = this.recentUtilityDropToAgent.get(defuserAssign.agentId) ?? -1;
      if (
        defObs.self.smokes <= 0 &&
        countTotalUtility(defObs) < UTILITY_MAX_TOTAL &&
        simTime >= defCooldown &&
        !this.hasNearbyDroppedUtility(aliveObs, defObs.self.pos, 'smoke', 4.5)
      ) {
        let bestDonor: RoleAssignment | null = null;
        let bestScore = Infinity;
        for (let i = 0; i < assignments.length; i++) {
          const donor = assignments[i];
          if (donor.agentId === defuserAssign.agentId) continue;
          const donorObs = obsById.get(donor.agentId);
          if (!donorObs || donorObs.self.smokes <= 0) continue;
          const prev = prevActivePasses.get(donor.agentId);
          const maxDist =
            prev && prev.kind === 'smoke' && prev.toId === defuserAssign.agentId ? 14.5 : 12.0;
          const dist = distanceXZ(donorObs.self.pos, defObs.self.pos);
          if (dist > maxDist) continue;
          const score =
            dist + (this.isUtilityReservedForAgent(donor.agentId, 'smoke', donor) ? 4.0 : 0);
          if (
            score < bestScore ||
            (Math.abs(score - bestScore) <= 1e-6 &&
              bestDonor !== null &&
              donor.agentId < bestDonor.agentId)
          ) {
            bestScore = score;
            bestDonor = donor;
          }
        }
        if (bestDonor) {
          assignDrop(bestDonor, defuserAssign, 'smoke', 'defuser');
        }
      }
      return;
    }

    // 3b. T Execute / Default Voluntary Utility Passing:
    // During T_Execute_Stage / T_Split_A / T_Execute_B / T_Default_Control, if a T assigned to a
    // smoke/molotov lineup or bomb plant has 0 smokes while an unreserved teammate within 10m holds
    // a spare smoke (preferred) or spare flash, assign dropUtilityKind + dropToAgentId!
    if (!isTUtilityPassPlan) return;

    const recipients: Array<{
      assign: RoleAssignment;
      obs: TeamStructuredObservation;
      priority: number;
    }> = [];
    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i];
      const aObs = obsById.get(a.agentId);
      if (!aObs) continue;
      if (aObs.self.smokes > 0) continue;
      if (countTotalUtility(aObs) >= UTILITY_MAX_TOTAL) continue;
      const cooldownUntil = this.recentUtilityDropToAgent.get(a.agentId) ?? -1;
      if (simTime < cooldownUntil) continue;

      const lineup = a.lineupId
        ? this.mapMeta.lineups?.find((l) => l.id === a.lineupId)
        : undefined;
      const isSmokeOrMollyLineup =
        a.tacticalDirective === 'lineup_execute' ||
        (lineup !== undefined && (lineup.utility === 'smoke' || lineup.utility === 'molotov')) ||
        a.reservedUtility === 'smoke' ||
        a.reservedUtility === 'molotov';
      const isBombPlanter = a.role === 'carrier';
      const isExecuteSupport = a.role === 'support' && planName !== 'T_Default_Control';

      if (isSmokeOrMollyLineup) {
        recipients.push({ assign: a, obs: aObs, priority: 0 });
      } else if (isBombPlanter) {
        recipients.push({ assign: a, obs: aObs, priority: 1 });
      } else if (isExecuteSupport) {
        recipients.push({ assign: a, obs: aObs, priority: 2 });
      }
    }

    if (recipients.length === 0) return;
    recipients.sort((a, b) => a.priority - b.priority || a.assign.agentId - b.assign.agentId);

    const findBestDonor = (
      rec: RoleAssignment,
      recObs: TeamStructuredObservation,
      kind: 'smoke' | 'flash',
    ): RoleAssignment | null => {
      if (this.hasNearbyDroppedUtility(aliveObs, recObs.self.pos, kind, 4.5)) {
        return null;
      }
      if (kind === 'flash' && recObs.self.flashes >= UTILITY_MAX_PER_KIND.flash) {
        return null;
      }

      let bestDonor: RoleAssignment | null = null;
      let bestScore = Infinity;

      for (let i = 0; i < assignments.length; i++) {
        const donor = assignments[i];
        if (donor.agentId === rec.agentId) continue;
        if (donor.role === 'carrier' || donor.role === 'defuser') continue;
        if (donor.taskLabel.startsWith('Buddy-hunt collapse #')) continue;
        if (donor.taskLabel.startsWith('Info-punish 2v1 catch')) continue;
        if (donor.dropUtilityKind !== undefined) continue;
        if (this.isUtilityReservedForAgent(donor.agentId, kind, donor)) continue;

        const donorObs = obsById.get(donor.agentId);
        if (!donorObs) continue;

        if (kind === 'smoke') {
          if (donorObs.self.smokes <= 0) continue;
        } else {
          const hasSpareFlash =
            donorObs.self.flashes >= 2 || (recObs.self.flashes <= 0 && donorObs.self.flashes > 0);
          if (!hasSpareFlash) continue;
        }

        const isActiveLineup = donor.tacticalDirective === 'lineup_execute';
        const prev = prevActivePasses.get(donor.agentId);
        const isContinuing = prev !== undefined && prev.kind === kind && prev.toId === rec.agentId;
        const maxDist = isActiveLineup ? 4.0 : isContinuing ? 12.5 : 10.0;
        const dist = distanceXZ(donorObs.self.pos, recObs.self.pos);
        if (dist > maxDist) continue;

        // Strongly prefer completely unreserved, non-lineup teammates.
        const reservedPenalty = isActiveLineup
          ? 12.0
          : donor.reservedUtility !== undefined
            ? 6.0
            : 0;
        const score = dist + reservedPenalty;
        if (
          score < bestScore ||
          (Math.abs(score - bestScore) <= 1e-6 &&
            bestDonor !== null &&
            donor.agentId < bestDonor.agentId)
        ) {
          bestScore = score;
          bestDonor = donor;
        }
      }

      return bestDonor;
    };

    // Pass 1: Prioritize passing a spare smoke to any qualifying T recipient within 10m.
    for (let i = 0; i < recipients.length; i++) {
      const { assign: rec, obs: recObs } = recipients[i];
      const donor = findBestDonor(rec, recObs, 'smoke');
      if (donor) {
        assignDrop(donor, rec, 'smoke', rec.role === 'carrier' ? 'carrier' : 'ally');
        return;
      }
    }

    // Pass 2: Fallback to passing a spare flash when no nearby unreserved teammate has a smoke.
    for (let i = 0; i < recipients.length; i++) {
      const { assign: rec, obs: recObs } = recipients[i];
      const donor = findBestDonor(rec, recObs, 'flash');
      if (donor) {
        assignDrop(donor, rec, 'flash', rec.role === 'carrier' ? 'carrier' : 'ally');
        return;
      }
    }
  }

  assignRoles(observations: TeamStructuredObservation[]): RoleAssignment[] {
    const ownObs = this.filterOwnTeam(observations);
    if (ownObs.length === 0) return this.currentAssignments;
    this.maybeDetectRoundReset(ownObs);

    const ref = ownObs[0];
    const simTime = ref.simTime;
    const aliveObs = ownObs.filter((o) => o.self.alive);

    let mandatoryCarrierId: number | null = null;
    if (ref.gameMode === 'bomb_defusal' && this.team === 'T') {
      const holder = aliveObs.find((o) => o.self.hasBomb);
      if (holder) {
        mandatoryCarrierId = holder.self.id;
      } else if (ref.objective.bombStatus === 'dropped' && ref.objective.knownBombPos) {
        let bestId: number | null = null;
        let bestDist = Infinity;
        for (const o of aliveObs) {
          const d = distanceXZ(o.self.pos, ref.objective.knownBombPos);
          if (d < bestDist) {
            bestDist = d;
            bestId = o.self.id;
          }
        }
        mandatoryCarrierId = bestId;
      }
    }

    // Update CT 2-stage retake prong checkpoints BEFORE defuser selection & planKey computation!
    this.updateRetakeProngCheckpoints(aliveObs, ref);

    let mandatoryDefuserId: number | null = null;
    if (
      ref.gameMode === 'bomb_defusal' &&
      this.team === 'CT' &&
      this.currentPlan.name === 'CT_Retake_Execute' &&
      aliveObs.length > 0
    ) {
      const retakeSite: 'A' | 'B' = this.currentPlan.targetSite === 'B' ? 'B' : 'A';
      const retakeSiteZone: ZoneId = retakeSite === 'B' ? 'SITE_B' : 'SITE_A';
      const bombTarget =
        ref.objective.knownBombPos ?? getBombSiteCenter(this.mapMeta, retakeSite);
      let bestId = aliveObs[0].self.id;
      let bestScore = Infinity;
      for (const o of aliveObs) {
        const assignedProng = this.retakeProngByAgent.get(o.self.id);
        // Never send the defuser on a long flank prong (B_TUNNEL / A_LONG) unless 1vX or already on site!
        const flankPenalty =
          aliveObs.length >= 2 &&
          o.self.zoneId !== retakeSiteZone &&
          assignedProng !== undefined &&
          this.isFlankRetakeProng(retakeSite, assignedProng)
            ? 22
            : 0;
        const score =
          distanceXZ(o.self.pos, bombTarget) -
          (o.self.hasDefuseKit ? 12 : 0) -
          (o.self.smokes > 0 ? 4 : 0) +
          flankPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestId = o.self.id;
        }
      }
      mandatoryDefuserId = bestId;
    }

    const isDirectEscortMode =
      this.team === 'T' &&
      ref.gameMode === 'bomb_defusal' &&
      ref.objective.bombStatus === 'carried' &&
      (this.inTimeCrunch ||
        ref.roundTimeRemaining <= 40.0 ||
        (this.currentAssessment.aliveAllies >= 2 &&
          this.currentAssessment.estimatedAliveEnemies === 1));
    if (
      this.activeInfoPunish &&
      ((ref.gameMode === 'bomb_defusal' && ref.objective.bombStatus === 'planted') ||
        simTime >= this.activeInfoPunish.expiresAtSimTime ||
        simTime - this.activeInfoPunish.lastSeenSimTime > 4.0 ||
        this.inferredEliminatedEnemyIds.has(this.activeInfoPunish.targetEnemyId))
    ) {
      this.activeInfoPunish = null;
      this.reservationsDirty = true;
    }
    if (
      this.activeHeavyPushDefense &&
      simTime - this.activeHeavyPushDefense.observedAtSimTime > 5.0
    ) {
      this.activeHeavyPushDefense = null;
      this.reservationsDirty = true;
    }
    if (
      this.spottedDroppedBomb &&
      simTime - this.spottedDroppedBomb.lastConfirmedSimTime > 15.0
    ) {
      this.spottedDroppedBomb = null;
      this.reservationsDirty = true;
    }

    // Keep CT layered choke re-smoke & early choke contest state synced before checking needsReassign!
    this.refreshCtLayeredChokeSmokes(ownObs, ref, simTime);

    const freshAwp = this.getFreshEnemyAwp(simTime);
    const awpSig = freshAwp ? freshAwp.zoneId : 'noawp';
    const bombSig = this.spottedDroppedBomb
      ? `db@${this.spottedDroppedBomb.zoneId}:${Math.round(this.spottedDroppedBomb.pos.x / 3)},${Math.round(this.spottedDroppedBomb.pos.z / 3)}`
      : 'ndb';
    const infoSig = `${this.activeHeavyPushDefense ? `h${this.activeHeavyPushDefense.sector}${this.activeHeavyPushDefense.count}` : 'nh'}:${this.activeInfoPunish ? `p${this.activeInfoPunish.targetEnemyId}@${this.activeInfoPunish.zoneId}` : 'np'}`;
    const retakeSig =
      this.team === 'CT' &&
      (this.currentPlan.name === 'CT_Retake_Stage' ||
        this.currentPlan.name === 'CT_Retake_Execute')
        ? `${this.currentRetakePattern}:${Array.from(this.retakeProngByAgent.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([id, z]) => `${id}=${z}${this.retakeProngReached.has(id) ? '!' : ''}`)
            .join(',')}`
        : 'nrt';
    const planKey = `${this.currentPlan.id}:${this.currentPlan.name}:${this.currentPlan.targetSite ?? 'none'}:${this.inTimeCrunch ? 'crunch' : 'norm'}:${isDirectEscortMode ? 'escort' : 'std'}:${awpSig}:${infoSig}:${bombSig}:${retakeSig}`;
    const aliveSig = aliveObs.map((o) => o.self.id).join(',');
    const mandatorySig = `${mandatoryCarrierId ?? 'n'}:${mandatoryDefuserId ?? 'n'}`;
    const intervalSec = Math.max(0.5, this._profile.decision.planningIntervalMs / 1000);

    if (
      this.pendingBackup &&
      (simTime >= this.pendingBackup.expiresAtSimTime ||
        !aliveObs.some((o) => o.self.id === this.pendingBackup!.agentId))
    ) {
      this.pendingBackup = null;
      this.reservationsDirty = true;
    }

    const needsReassign =
      this.reservationsDirty ||
      this.currentAssignments.length === 0 ||
      planKey !== this.lastAssignedPlanKey ||
      aliveSig !== this.lastAssignedAliveSignature ||
      mandatorySig !== this.lastMandatorySignature ||
      (this._profile.team.roleStability < 0.7 && simTime - this.lastRoleAssignSimTime >= intervalSec * 2);

    if (!needsReassign) {
      if (ref.objective.knownBombPos) {
        const plantedSiteZone: ZoneId = this.currentPlan.targetSite === 'B' ? 'SITE_B' : 'SITE_A';
        for (const a of this.currentAssignments) {
          if (
            (a.role === 'defuser' &&
              ref.objective.bombStatus === 'planted' &&
              a.targetZone === plantedSiteZone) ||
            (a.role === 'carrier' && ref.objective.bombStatus === 'dropped')
          ) {
            a.targetPos = cloneVec3(ref.objective.knownBombPos);
          }
        }
      }
      // Track live cover position of an alive ally who requested buddy-hunt backup
      if (this.pendingBackup) {
        const reqObs = aliveObs.find((o) => o.self.id === this.pendingBackup!.agentId);
        if (reqObs && distanceXZ(reqObs.self.pos, this.pendingBackup.pos) <= 12.0) {
          for (const a of this.currentAssignments) {
            if (
              a.tacticalDirective === 'trade_follow' &&
              a.taskLabel.startsWith('Buddy-hunt collapse #')
            ) {
              a.targetZone = reqObs.self.zoneId;
              a.targetPos = cloneVec3(reqObs.self.pos);
            }
          }
        }
      }
      // Track live enemy target position for active 2-man Info-punish catch without full reassign
      if (this.activeInfoPunish) {
        for (const a of this.currentAssignments) {
          if (a.taskLabel.startsWith('Info-punish 2v1 catch')) {
            a.targetZone = this.activeInfoPunish.zoneId;
            a.targetPos = cloneVec3(this.activeInfoPunish.pos);
            a.taskLabel = `Info-punish 2v1 catch (${this.activeInfoPunish.zoneId})`;
          }
        }
      }
      // Keep post-plant <26s fuse posture strictly preserve_life without waiting for full reassign!
      if (
        this.team === 'T' &&
        this.currentPlan.name === 'T_PostPlant_Crossfire' &&
        ref.objective.fuseRemaining !== null &&
        ref.objective.fuseRemaining < 26.0
      ) {
        const stopSeal = ref.objective.fuseRemaining < 12.0;
        for (const a of this.currentAssignments) {
          a.engagementPosture = 'preserve_life';
          if (stopSeal || a.tacticalDirective !== 'post_plant_seal') {
            a.tacticalDirective = 'hold_and_bait';
          }
        }
      }
      this.applyUtilityDropPassing(this.currentAssignments, aliveObs, simTime);
      this.syncPlanAttachments();
      return this.currentAssignments;
    }

    this.reservationsDirty = false;
    const slots = this.buildPlanSlots(ref, aliveObs.length);
    const usedSlotIndices = new Set<number>();
    const assignedAgentIds = new Set<number>();
    const usedPositions: Vec3[] = [];
    const nextAssignments: RoleAssignment[] = [];
    const zoneSlotCounter = new Map<ZoneId, number>();

    const isManAdvantageLoneCollapse =
      this.currentPlan.name === 'CT_Retake_Execute' &&
      this.currentAssessment.aliveAllies >= 2 &&
      this.currentAssessment.estimatedAliveEnemies === 1 &&
      this.loneEnemyPinpoint !== null;
    const usePerAgentRetakeRouting =
      this.team === 'CT' &&
      (this.currentPlan.name === 'CT_Retake_Stage' ||
        (this.currentPlan.name === 'CT_Retake_Execute' && !isManAdvantageLoneCollapse));

    if (usePerAgentRetakeRouting) {
      this.buildCtRetakeAssignments(
        aliveObs,
        ref,
        mandatoryDefuserId,
        nextAssignments,
        assignedAgentIds,
        usedPositions,
      );
    }

    const makeAssignment = (agentId: number, slot: PlanSlot): RoleAssignment => {
      const zIdx = zoneSlotCounter.get(slot.zone) ?? 0;
      zoneSlotCounter.set(slot.zone, zIdx + 1);
      const targetPos = slot.exactPos
        ? cloneVec3(slot.exactPos)
        : pickSpreadZonePos(this.mapMeta, slot.zone, usedPositions, zIdx, {
            preferSiteCenter: slot.preferSiteCenter,
            edgeToward: slot.edgeToward,
            minSpacing: slot.minSpacing ?? 2.8,
          });
      usedPositions.push(targetPos);
      return {
        agentId,
        role: slot.role,
        targetZone: slot.zone,
        targetPos,
        watchPos: slot.watchPos ? cloneVec3(slot.watchPos) : undefined,
        taskLabel: slot.taskLabel,
        tacticalDirective: slot.directive,
        engagementPosture: slot.posture ?? 'balanced',
      };
    };

    if (mandatoryCarrierId !== null) {
      const idx = slots.findIndex((s) => s.role === 'carrier');
      if (idx !== -1) {
        usedSlotIndices.add(idx);
        assignedAgentIds.add(mandatoryCarrierId);
        nextAssignments.push(makeAssignment(mandatoryCarrierId, slots[idx]));
      }
    }
    if (mandatoryDefuserId !== null && !assignedAgentIds.has(mandatoryDefuserId)) {
      const idx = slots.findIndex((s) => s.role === 'defuser');
      if (idx !== -1) {
        usedSlotIndices.add(idx);
        assignedAgentIds.add(mandatoryDefuserId);
        nextAssignments.push(makeAssignment(mandatoryDefuserId, slots[idx]));
      }
    }

    if (
      this.currentPlan.name === 'T_Fake_A_Hit_B' ||
      this.currentPlan.name === 'T_Fake_B_Hit_A'
    ) {
      const lurkSlotIdx = slots.findIndex((s) => s.role === 'lurk');
      if (lurkSlotIdx !== -1 && !usedSlotIndices.has(lurkSlotIdx)) {
        const fakeZoneCenter = findZoneCenter(this.mapMeta, slots[lurkSlotIdx].zone);
        let bestFakeObs: TeamStructuredObservation | null = null;
        let bestScore = Infinity;
        for (let i = 0; i < aliveObs.length; i++) {
          const cand = aliveObs[i];
          if (assignedAgentIds.has(cand.self.id)) continue;
          const utilBonus =
            (cand.self.smokes > 0 ? -35 : 0) + (cand.self.flashes > 0 ? -25 : 0);
          const score = distanceXZ(cand.self.pos, fakeZoneCenter) + utilBonus;
          if (
            score < bestScore ||
            (Math.abs(score - bestScore) <= 1e-6 &&
              bestFakeObs !== null &&
              cand.self.id < bestFakeObs.self.id)
          ) {
            bestScore = score;
            bestFakeObs = cand;
          }
        }
        if (bestFakeObs) {
          usedSlotIndices.add(lurkSlotIdx);
          assignedAgentIds.add(bestFakeObs.self.id);
          nextAssignments.push(makeAssignment(bestFakeObs.self.id, slots[lurkSlotIdx]));
        }
      }
    }

    if (
      this.currentPlan.name === 'CT_Soft_Rotate_A' ||
      this.currentPlan.name === 'CT_Soft_Rotate_B'
    ) {
      const anchorRole: TacticalRole =
        this.currentPlan.name === 'CT_Soft_Rotate_A' ? 'anchor_b' : 'anchor_a';
      const anchorSlotIdx = slots.findIndex((s) => s.role === anchorRole);
      if (anchorSlotIdx !== -1 && !usedSlotIndices.has(anchorSlotIdx)) {
        const prevAnchor = aliveObs.find(
          (o) => !assignedAgentIds.has(o.self.id) && this.assignmentsByAgent.get(o.self.id)?.role === anchorRole,
        );
        if (prevAnchor) {
          usedSlotIndices.add(anchorSlotIdx);
          assignedAgentIds.add(prevAnchor.self.id);
          nextAssignments.push(makeAssignment(prevAnchor.self.id, slots[anchorSlotIdx]));
        }
      }
    }

    if (this.currentPlan.name === 'CT_Guard_Dropped_Bomb') {
      // Assign Bomb Crossfire Guards first to the closest CTs (slight preference for pickup-denial molotov/HE/smoke)
      for (let s = 0; s < slots.length; s++) {
        if (usedSlotIndices.has(s)) continue;
        if (!slots[s].taskLabel.startsWith('Guard dropped C4 #')) continue;
        const slotPos = slots[s].exactPos ?? findZoneCenter(this.mapMeta, slots[s].zone);
        let bestObs: TeamStructuredObservation | null = null;
        let bestScore = Infinity;
        for (let i = 0; i < aliveObs.length; i++) {
          const cand = aliveObs[i];
          if (assignedAgentIds.has(cand.self.id)) continue;
          const denyBonus =
            cand.self.molotovs > 0 ? -5 : cand.self.hes > 0 ? -3 : cand.self.smokes > 0 ? -2 : 0;
          const score = distanceXZ(cand.self.pos, slotPos) + denyBonus;
          if (
            score < bestScore - 1e-6 ||
            (Math.abs(score - bestScore) <= 1e-6 &&
              bestObs !== null &&
              cand.self.id < bestObs.self.id)
          ) {
            bestScore = score;
            bestObs = cand;
          }
        }
        if (bestObs) {
          usedSlotIndices.add(s);
          assignedAgentIds.add(bestObs.self.id);
          nextAssignments.push(makeAssignment(bestObs.self.id, slots[s]));
        }
      }
    }

    const stability = this._profile.team.roleStability;
    for (let i = 0; i < aliveObs.length; i++) {
      if (this.currentPlan.name === 'CT_Guard_Dropped_Bomb') break;
      const agentId = aliveObs[i].self.id;
      if (assignedAgentIds.has(agentId)) continue;
      const prev = this.assignmentsByAgent.get(agentId);
      if (!prev) continue;

      let matchIdx = -1;
      for (let s = 0; s < slots.length; s++) {
        if (usedSlotIndices.has(s)) continue;
        if (slots[s].role === prev.role && slots[s].zone === prev.targetZone) {
          matchIdx = s;
          break;
        }
      }
      if (matchIdx === -1) {
        for (let s = 0; s < slots.length; s++) {
          if (usedSlotIndices.has(s)) continue;
          if (slots[s].role === prev.role || slots[s].zone === prev.targetZone) {
            matchIdx = s;
            break;
          }
        }
      }

      if (matchIdx !== -1 && this.rng.chance(stability)) {
        usedSlotIndices.add(matchIdx);
        assignedAgentIds.add(agentId);
        nextAssignments.push(makeAssignment(agentId, slots[matchIdx]));
      }
    }

    const coord = this._profile.team.coordination;
    const rand = this._profile.decision.randomness;
    const remainingAgents = aliveObs.filter((o) => !assignedAgentIds.has(o.self.id));
    const isCriticalCoordinatedPlan =
      this.inTimeCrunch ||
      isDirectEscortMode ||
      this.currentPlan.name === 'CT_Retake_Stage' ||
      this.currentPlan.name === 'CT_Retake_Execute' ||
      this.currentPlan.name === 'CT_Guard_Dropped_Bomb' ||
      this.currentPlan.name === 'CT_Stack_A_Read' ||
      this.currentPlan.name === 'CT_Stack_B_Read' ||
      this.currentPlan.name === 'T_PostPlant_Crossfire' ||
      this.currentPlan.name === 'T_Fake_A_Hit_B' ||
      this.currentPlan.name === 'T_Fake_B_Hit_A' ||
      this.currentPlan.name === 'T_Advantage_LockCrossfire' ||
      this.currentPlan.name === 'CT_Advantage_LockCrossfire' ||
      this.currentPlan.name === 'T_Advantage_Sync_Collapse' ||
      this.currentPlan.name === 'CT_Advantage_Sync_Collapse';

    for (let i = 0; i < remainingAgents.length; i++) {
      const agentObs = remainingAgents[i];
      const agentId = agentObs.self.id;

      const freelanceChance = isCriticalCoordinatedPlan
        ? 0
        : clamp((1 - coord) * rand * 0.6, 0, 0.5);
      if (this.rng.chance(freelanceChance)) {
        const freeZone = this.rng.pick(CONTESTABLE_ZONES) ?? 'MID';
        const zIdx = zoneSlotCounter.get(freeZone) ?? 0;
        zoneSlotCounter.set(freeZone, zIdx + 1);
        assignedAgentIds.add(agentId);
        const pos = pickSpreadZonePos(this.mapMeta, freeZone, usedPositions, zIdx, { minSpacing: 2.8 });
        usedPositions.push(pos);
        nextAssignments.push({
          agentId,
          role: 'skirmisher',
          targetZone: freeZone,
          targetPos: pos,
          taskLabel: `Freelance skirmish in ${freeZone}`,
          tacticalDirective: 'methodical_clear',
          engagementPosture: 'balanced',
        });
        continue;
      }

      let bestSlotIdx = -1;
      let bestDist = Infinity;
      for (let s = 0; s < slots.length; s++) {
        if (usedSlotIndices.has(s)) continue;
        const zoneRef = slots[s].exactPos ?? slots[s].edgeToward ?? findZoneCenter(this.mapMeta, slots[s].zone);
        const totalUtil =
          agentObs.self.smokes +
          agentObs.self.flashes +
          agentObs.self.molotovs +
          agentObs.self.hes;
        const utilBonus = slots[s].role === 'support' && totalUtil > 0 ? -8 : 0;
        const dist = distanceXZ(agentObs.self.pos, zoneRef) + utilBonus;
        if (dist < bestDist) {
          bestDist = dist;
          bestSlotIdx = s;
        }
      }

      if (bestSlotIdx === -1) {
        const fallbackSlot = slots[i % slots.length];
        assignedAgentIds.add(agentId);
        nextAssignments.push(makeAssignment(agentId, fallbackSlot));
      } else {
        usedSlotIndices.add(bestSlotIdx);
        assignedAgentIds.add(agentId);
        nextAssignments.push(makeAssignment(agentId, slots[bestSlotIdx]));
      }
    }

    // Apply commander directives, utility reservations, lineups, utility passes, and backup responses!
    this.applyDirectivesAndReservations(nextAssignments, aliveObs, ref);

    // Keep dead teammates in assignments map with benign standby entry.
    for (let i = 0; i < ownObs.length; i++) {
      const o = ownObs[i];
      if (!o.self.alive && !assignedAgentIds.has(o.self.id)) {
        const prev = this.assignmentsByAgent.get(o.self.id);
        nextAssignments.push(
          prev ?? {
            agentId: o.self.id,
            role: 'skirmisher',
            targetZone: o.self.zoneId,
            targetPos: cloneVec3(o.self.pos),
            taskLabel: o.self.id === this.iglAgentId ? 'IGL eliminated (commanding via comms)' : 'Eliminated',
          },
        );
      }
    }

    nextAssignments.sort((a, b) => a.agentId - b.agentId);
    this.currentAssignments = nextAssignments;
    this.assignmentsByAgent.clear();
    for (let i = 0; i < nextAssignments.length; i++) {
      this.assignmentsByAgent.set(nextAssignments[i].agentId, nextAssignments[i]);
    }
    this.lastAssignedPlanKey = planKey;
    this.lastAssignedAliveSignature = aliveSig;
    this.lastMandatorySignature = mandatorySig;
    this.lastRoleAssignSimTime = simTime;
    this.syncPlanAttachments();

    return this.currentAssignments;
  }

  getAssignment(agentId: number): RoleAssignment | undefined {
    return this.assignmentsByAgent.get(agentId);
  }

  getSnapshot(): TeamControllerSnapshot {
    return {
      team: this.team,
      profileName: this._profile.name,
      assessment: {
        ...this.currentAssessment,
        zoneThreat: { ...this.currentAssessment.zoneThreat },
      },
      plan: {
        ...this.currentPlan,
        reservations: this.reservations.map((r) => ({ ...r })),
        executeSyncReady: this.executeSyncReady,
        activeFlashCallouts: this.activeFlashCallouts.map((c) => ({
          ...c,
          estimatedPopPos: cloneVec3(c.estimatedPopPos),
        })),
      },
      assignments: this.currentAssignments.map((a) => ({
        ...a,
        targetPos: cloneVec3(a.targetPos),
        watchPos: a.watchPos ? cloneVec3(a.watchPos) : undefined,
      })),
    };
  }
}
