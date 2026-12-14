import type { MapMetadata, Team, TeamStructuredObservation, Vec3, ZoneId } from '@sandbox/sim-core';

/** Fastest plausible enemy sprint speed (knife ~6.0-6.2 m/s, rifle ~5.2-5.4 m/s). */
export const MAX_ENEMY_SPRINT_SPEED = 6.2;
export const TYPICAL_ENEMY_RUN_SPEED = 5.4;

/** Default competitive Bomb Defusal round duration in seconds. */
const DEFAULT_BOMB_ROUND_SECONDS = 115;

export interface MapTimingTable {
  readonly mapId: string;
  /** Shortest-path travel time (seconds) from enemy spawn to each navNode at MAX_ENEMY_SPRINT_SPEED. */
  readonly earliestByNode: Record<Team, Map<number, number>>;
  /** Shortest-path travel time (seconds) from enemy spawn to each ZoneId at MAX_ENEMY_SPRINT_SPEED. */
  readonly earliestByZone: Record<Team, Map<ZoneId, number>>;
  /** Nav node positions indexed by ID for fast spatial lookup. */
  readonly nodes: readonly { id: number; pos: Vec3; zoneId: ZoneId }[];
  /** Spawn anchor centers for CT and T. */
  readonly spawnCenter: Record<Team, Vec3>;
}

const timingTableCache = new Map<string, MapTimingTable>();

function dist2D(a: Readonly<{ x: number; z: number }>, b: Readonly<{ x: number; z: number }>): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function getZoneCenter(mapMeta: MapMetadata, zoneId: ZoneId, fallback: Vec3): Vec3 {
  for (let i = 0; i < mapMeta.zones.length; i++) {
    if (mapMeta.zones[i]!.id === zoneId) return mapMeta.zones[i]!.center;
  }
  return fallback;
}

/**
 * Runs deterministic Dijkstra across the legal `mapMeta.navNodes` graph starting from all nodes
 * inside `spawnZone` (`CT_SPAWN` or `T_SPAWN`), computing the earliest physical arrival time
 * (seconds) an enemy running at `MAX_ENEMY_SPRINT_SPEED` can reach every node and zone.
 *
 * Strictly legal imperfect-information model: consumes ONLY static `MapMetadata` + run speed.
 */
function computeEarliestFromSpawn(
  mapMeta: MapMetadata,
  spawnZone: ZoneId,
  spawnCenter: Vec3,
): { byNode: Map<number, number>; byZone: Map<ZoneId, number> } {
  const nodes = mapMeta.navNodes;
  const byId = new Map<number, (typeof nodes)[number]>();
  for (let i = 0; i < nodes.length; i++) {
    byId.set(nodes[i]!.id, nodes[i]!);
  }

  const distMap = new Map<number, number>();
  const visited = new Set<number>();

  // Seed all nav nodes inside the enemy spawn zone at distance 0 (spawn positions span the zone)
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.zoneId === spawnZone) {
      distMap.set(n.id, 0);
    }
  }

  // Fallback for minimal mock maps without spawn-tagged nav nodes: seed closest node to spawnCenter
  if (distMap.size === 0 && nodes.length > 0) {
    let closest = nodes[0]!;
    let bestD = dist2D(closest.pos, spawnCenter);
    for (let i = 1; i < nodes.length; i++) {
      const d = dist2D(nodes[i]!.pos, spawnCenter);
      if (d < bestD) {
        bestD = d;
        closest = nodes[i]!;
      }
    }
    distMap.set(closest.id, bestD);
  }

  // Simple O(V^2) Dijkstra (V ~ 106 nodes -> runs once per map in < 0.2ms, 100% deterministic)
  while (visited.size < nodes.length) {
    let bestId = -1;
    let bestDist = Infinity;
    for (const [id, d] of distMap.entries()) {
      if (!visited.has(id) && d < bestDist) {
        bestDist = d;
        bestId = id;
      }
    }
    if (bestId === -1 || !Number.isFinite(bestDist)) break;
    visited.add(bestId);

    const cur = byId.get(bestId);
    if (!cur) continue;
    for (let i = 0; i < cur.neighbors.length; i++) {
      const nbId = cur.neighbors[i]!;
      if (visited.has(nbId)) continue;
      const nb = byId.get(nbId);
      if (!nb) continue;
      const edgeLen = Math.hypot(nb.pos.x - cur.pos.x, nb.pos.y - cur.pos.y, nb.pos.z - cur.pos.z);
      const cand = bestDist + edgeLen;
      if (cand < (distMap.get(nbId) ?? Infinity)) {
        distMap.set(nbId, cand);
      }
    }
  }

  const byNode = new Map<number, number>();
  const byZone = new Map<ZoneId, number>();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const meters = distMap.get(n.id) ?? dist2D(n.pos, spawnCenter);
    const sec = meters / MAX_ENEMY_SPRINT_SPEED;
    byNode.set(n.id, sec);
    const prevZone = byZone.get(n.zoneId);
    if (prevZone === undefined || sec < prevZone) {
      byZone.set(n.zoneId, sec);
    }
  }

  // Ensure every map zone has a timing entry even on compact mock maps
  for (let i = 0; i < mapMeta.zones.length; i++) {
    const z = mapMeta.zones[i]!;
    if (!byZone.has(z.id)) {
      byZone.set(z.id, z.id === spawnZone ? 0 : dist2D(z.center, spawnCenter) / MAX_ENEMY_SPRINT_SPEED);
    }
  }

  return { byNode, byZone };
}

/**
 * Returns the cached (or freshly built) static Pro-CS round timing table for `mapMeta`.
 */
export function getMapTimingTable(mapMeta: MapMetadata): MapTimingTable {
  // Include navNode count in cache key so test mock maps with identical id don't collide
  const cacheKey = `${mapMeta.id}:${mapMeta.navNodes.length}:${mapMeta.zones.length}`;
  const cached = timingTableCache.get(cacheKey);
  if (cached) return cached;

  const ctSpawnCenter = getZoneCenter(mapMeta, 'CT_SPAWN', { x: 0, y: 0, z: -29 });
  const tSpawnCenter = getZoneCenter(mapMeta, 'T_SPAWN', { x: 0, y: 3.2, z: 27 });

  const fromCT = computeEarliestFromSpawn(mapMeta, 'CT_SPAWN', ctSpawnCenter);
  const fromT = computeEarliestFromSpawn(mapMeta, 'T_SPAWN', tSpawnCenter);

  const table: MapTimingTable = {
    mapId: mapMeta.id,
    earliestByNode: {
      CT: fromCT.byNode,
      T: fromT.byNode,
    },
    earliestByZone: {
      CT: fromCT.byZone,
      T: fromT.byZone,
    },
    nodes: mapMeta.navNodes.map((n) => ({ id: n.id, pos: n.pos, zoneId: n.zoneId })),
    spawnCenter: {
      CT: ctSpawnCenter,
      T: tSpawnCenter,
    },
  };

  timingTableCache.set(cacheKey, table);
  return table;
}

/**
 * Returns how many seconds have elapsed since the start of the current Bomb Defusal round.
 * In TDM (continuous respawns across dynamic spawns), returns `999` so round-start timing gates
 * never suppress live TDM combat/utility.
 */
export function getRoundElapsedSeconds(
  obs: Pick<TeamStructuredObservation, 'gameMode' | 'roundTimeRemaining' | 'objective'>,
  roundDurationSec = DEFAULT_BOMB_ROUND_SECONDS,
): number {
  if (obs.gameMode !== 'bomb_defusal') return 999;
  if (obs.objective.bombStatus === 'planted') return 999;
  return Math.max(0, roundDurationSec - obs.roundTimeRemaining);
}

/**
 * Returns the earliest time (seconds from round start) an enemy on `enemyTeam` running at
 * `MAX_ENEMY_SPRINT_SPEED` can physically arrive at `pos`.
 */
export function earliestEnemyArrivalSec(
  mapMeta: MapMetadata,
  enemyTeam: Team,
  pos: Readonly<Vec3>,
): number {
  const table = getMapTimingTable(mapMeta);
  if (table.nodes.length === 0) {
    return dist2D(pos, table.spawnCenter[enemyTeam]) / MAX_ENEMY_SPRINT_SPEED;
  }

  let bestSec = Infinity;
  const nodeTimes = table.earliestByNode[enemyTeam];
  for (let i = 0; i < table.nodes.length; i++) {
    const n = table.nodes[i]!;
    const baseSec = nodeTimes.get(n.id);
    if (baseSec === undefined) continue;
    const totalSec = baseSec + dist2D(n.pos, pos) / MAX_ENEMY_SPRINT_SPEED;
    if (totalSec < bestSec) {
      bestSec = totalSec;
    }
  }

  return Number.isFinite(bestSec)
    ? bestSec
    : dist2D(pos, table.spawnCenter[enemyTeam]) / MAX_ENEMY_SPRINT_SPEED;
}

/**
 * Returns whether an enemy on `enemyTeam` can physically have reached `pos` by `roundElapsed`
 * (allowing `leadMarginSec` for spawn-edge spread & sightline reach).
 */
export function canEnemyPhysicallyBeAt(
  mapMeta: MapMetadata,
  enemyTeam: Team,
  pos: Readonly<Vec3>,
  roundElapsed: number,
  leadMarginSec = 0.6,
): boolean {
  if (roundElapsed >= 25) return true;
  return roundElapsed + leadMarginSec >= earliestEnemyArrivalSec(mapMeta, enemyTeam, pos);
}

/**
 * Timing gate for tactical utilities:
 * Prevents throwing opening flashes/smokes/molotovs/HEs inside own spawn or into empty lanes
 * seconds before any enemy could physically arrive at `targetPos`.
 *
 * - Flash (1.4s fuse): valid once `roundElapsed + 1.6 >= earliestEnemyArrivalSec(targetPos)`
 * - Smoke / Molotov / HE (choke denial): valid once `roundElapsed + 2.6 >= earliestEnemyArrivalSec(targetPos)`
 * - Always allowed immediately if `hasDirectVisualContact` is true.
 */
export function isUtilityTimelyForContact(
  mapMeta: MapMetadata,
  enemyTeam: Team,
  kind: 'smoke' | 'flash' | 'molotov' | 'he',
  targetPos: Readonly<Vec3>,
  roundElapsed: number,
  hasDirectVisualContact: boolean,
): boolean {
  if (hasDirectVisualContact || roundElapsed >= 25) return true;
  // Minimum opening grace before blind freehand throws (never pop spawn flashes at t=0.5-3.0s)
  if (kind === 'flash' && roundElapsed < 3.4) return false;
  if (kind !== 'flash' && roundElapsed < 2.2) return false;

  const arrival = earliestEnemyArrivalSec(mapMeta, enemyTeam, targetPos);
  const leadSec = kind === 'flash' ? 1.6 : 2.6;
  return roundElapsed + leadSec >= arrival;
}

/**
 * Predicts the nearest frontline position where the enemy team's opening running wave
 * (`~TYPICAL_ENEMY_RUN_SPEED`) is currently arriving or about to arrive within the next ~2.2s.
 * Used for Pro-CS timing pre-aiming before first visual/audio contact!
 */
export function predictEnemyFrontlinePos(
  mapMeta: MapMetadata,
  enemyTeam: Team,
  selfPos: Readonly<Vec3>,
  roundElapsed: number,
): Vec3 | null {
  if (roundElapsed >= 22 || roundElapsed < 2.0) return null;
  const table = getMapTimingTable(mapMeta);
  const nodeTimes = table.earliestByNode[enemyTeam];
  const speedRatio = MAX_ENEMY_SPRINT_SPEED / TYPICAL_ENEMY_RUN_SPEED; // ~1.15x slower with rifle

  let bestPos: Vec3 | null = null;
  let bestScore = Infinity;

  for (let i = 0; i < table.nodes.length; i++) {
    const n = table.nodes[i]!;
    const minArrival = nodeTimes.get(n.id);
    if (minArrival === undefined || minArrival < 1.5) continue;
    const typicalArrival = minArrival * speedRatio;
    const timeDiff = typicalArrival - roundElapsed;
    // Focus on nodes the enemy wave has just reached (-1.8s) or is about to reach (+2.5s)
    if (timeDiff < -1.8 || timeDiff > 2.5) continue;

    const d = dist2D(selfPos, n.pos);
    if (d < 4.5 || d > 28.0) continue;

    const score = d + Math.abs(timeDiff) * 3.5;
    if (score < bestScore) {
      bestScore = score;
      bestPos = n.pos;
    }
  }

  return bestPos;
}

/**
 * Velocity-aware ally footstep trail filter:
 * A running teammate moves ~5.4 m/s away from their own footsteps over `ageSeconds`.
 * Rejecting footsteps within `3.2 + ageSeconds * 5.8` (capped at 9.5m) of any alive teammate
 * prevents bots from mistaking teammates' recent footsteps for an enemy rush!
 */
export function isLikelyAllySoundTrail(
  soundPos: Readonly<Vec3>,
  soundKind: string,
  ageSeconds: number,
  selfPos: Readonly<Vec3>,
  teammates: ReadonlyArray<{ alive: boolean; pos: Readonly<Vec3> }>,
): boolean {
  const age = Math.max(0, ageSeconds);
  const baseSelfRadius = soundKind === 'footstep' ? 2.4 + Math.min(3.4, age * 5.0) : 2.6;
  if (dist2D(soundPos, selfPos) < baseSelfRadius) return true;

  // Tight enough (<= 6.2m for footsteps) so mid-round enemy footsteps near a push are still heard sharply,
  // while running teammates' 0.5-0.7s trail steps & noisy ally gunshots (<= 4.6m) don't fake enemy rushes.
  const mateRadius =
    soundKind === 'footstep'
      ? Math.min(6.2, 2.8 + age * 5.0)
      : Math.min(4.6, 3.4 + age * 1.8);

  for (let i = 0; i < teammates.length; i++) {
    const m = teammates[i]!;
    if (m.alive && dist2D(soundPos, m.pos) < mateRadius) {
      return true;
    }
  }
  return false;
}
