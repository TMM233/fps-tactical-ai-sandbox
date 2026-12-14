import type { MapMetadata, NavNode, Vec3, ZoneId } from '@sandbox/sim-core';

const nodeMapCache = new WeakMap<NavNode[], Map<number, NavNode>>();

function getNodeMap(navNodes: NavNode[]): Map<number, NavNode> {
  let cached = nodeMapCache.get(navNodes);
  if (!cached) {
    cached = new Map<number, NavNode>();
    for (let i = 0; i < navNodes.length; i++) {
      const node = navNodes[i];
      cached.set(node.id, node);
    }
    nodeMapCache.set(navNodes, cached);
  }
  return cached;
}

export interface NavHazardVolume {
  pos: Vec3;
  radius: number;
}

export interface NavAvoidHazards {
  smokes?: ReadonlyArray<NavHazardVolume>;
  fires?: ReadonlyArray<NavHazardVolume>;
}

export interface NavPathOptions {
  yaw?: number;
  localRayDistances?: readonly number[];
  blockedNodeIds?: ReadonlySet<number>;
  avoidHazards?: NavAvoidHazards;
}

export interface NavPathResult {
  waypoints: Vec3[];
  nodeIds: number[];
}

export function distanceXZ(a: Vec3, b: Vec3): number {
  return Math.hypot(b.x - a.x, b.z - a.z);
}

export function distance3D(a: Vec3, b: Vec3): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

export function cloneVec3(v: Vec3): Vec3 {
  return { x: v.x, y: v.y, z: v.z };
}

function wrapAngleRad(rad: number): number {
  let a = (rad + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

function rayIndexForBearing(bearing: number, yaw: number, rayCount: number): number {
  const rel = wrapAngleRad(bearing - yaw);
  const norm = rel < 0 ? rel + 2 * Math.PI : rel;
  return Math.round((norm / (2 * Math.PI)) * rayCount) % rayCount;
}

export function findNearestNavNode(mapMeta: MapMetadata, pos: Vec3): NavNode | null {
  const nodes = mapMeta.navNodes;
  if (nodes.length === 0) return null;

  let best: NavNode = nodes[0];
  let bestDistSq = Infinity;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const dx = n.pos.x - pos.x;
    const dy = (n.pos.y - pos.y) * 1.65;
    const dz = n.pos.z - pos.z;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq < bestDistSq - 1e-9 || (Math.abs(dSq - bestDistSq) <= 1e-9 && n.id < best.id)) {
      bestDistSq = dSq;
      best = n;
    }
  }
  return best;
}

/**
 * Ray-validated start node selector: inspects the top-8 closest navNodes and penalizes (+100m)
 * any candidate blocked by a wall or ramp side according to `localRayDistances` (16 rays CCW around `yaw`),
 * and heavily penalizes unreachable elevated cliff-top nodes (`node.pos.y - pos.y >= 1.2`).
 * Prevents bots from picking a start node on the opposite side of a wall, ramp ledge, or overhead catwalk!
 */
export function findBestStartNavNode(
  mapMeta: MapMetadata,
  pos: Vec3,
  yaw?: number,
  localRayDistances?: readonly number[],
  blockedNodeIds?: ReadonlySet<number>,
): NavNode | null {
  const nodes = mapMeta.navNodes;
  if (nodes.length === 0) return null;

  const scoredBase: Array<{ node: NavNode; baseDist: number }> = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const dx = n.pos.x - pos.x;
    const dyRaw = n.pos.y - pos.y;
    const dy = dyRaw * 1.8;
    const dz = n.pos.z - pos.z;
    // Penalize unreachable cliff-top / overhead catwalk nodes (>= 1.2m above current floor).
    const cliffPenalty = dyRaw >= 1.2 ? 60 + dyRaw * 20 : 0;
    scoredBase.push({ node: n, baseDist: Math.hypot(dx, dy, dz) + cliffPenalty });
  }
  scoredBase.sort((a, b) => {
    if (Math.abs(a.baseDist - b.baseDist) > 1e-9) return a.baseDist - b.baseDist;
    return a.node.id - b.node.id;
  });

  const topK = scoredBase.slice(0, Math.min(8, scoredBase.length));
  const hasRays = yaw !== undefined && localRayDistances !== undefined && localRayDistances.length >= 16;

  // Prefer unblocked candidates unless all top-8 are blocked.
  const anyUnblocked =
    !blockedNodeIds || topK.some((item) => !blockedNodeIds.has(item.node.id));

  let bestNode = topK[0].node;
  let bestScore = Infinity;

  for (let i = 0; i < topK.length; i++) {
    const { node, baseDist } = topK[i];
    if (anyUnblocked && blockedNodeIds?.has(node.id)) continue;

    let score = baseDist;
    if (blockedNodeIds?.has(node.id)) {
      score += 60;
    }

    if (hasRays && yaw !== undefined && localRayDistances) {
      const nodeDist2D = distanceXZ(pos, node.pos);
      if (nodeDist2D > 0.35 && Math.abs(node.pos.y - pos.y) < 1.2) {
        const bearing = Math.atan2(-(node.pos.x - pos.x), -(node.pos.z - pos.z));
        const rIdx = rayIndexForBearing(bearing, yaw, localRayDistances.length);
        const rayDist = localRayDistances[rIdx] ?? 12;
        if (nodeDist2D > rayDist - 0.25) {
          score += 100; // Wall or ramp side blocks direct walking to this node!
        }
      }
    }

    if (
      score < bestScore - 1e-9 ||
      (Math.abs(score - bestScore) <= 1e-9 && node.id < bestNode.id)
    ) {
      bestScore = score;
      bestNode = node;
    }
  }

  return bestNode;
}

export function findZoneCenter(mapMeta: MapMetadata, zoneId: ZoneId): Vec3 {
  for (let i = 0; i < mapMeta.zones.length; i++) {
    const z = mapMeta.zones[i];
    if (z.id === zoneId) return cloneVec3(z.center);
  }
  for (let i = 0; i < mapMeta.navNodes.length; i++) {
    const n = mapMeta.navNodes[i];
    if (n.zoneId === zoneId) return cloneVec3(n.pos);
  }
  return {
    x: (mapMeta.bounds.min.x + mapMeta.bounds.max.x) * 0.5,
    y: mapMeta.bounds.min.y,
    z: (mapMeta.bounds.min.z + mapMeta.bounds.max.z) * 0.5,
  };
}

interface HeapItem {
  id: number;
  f: number;
}

class MinHeap {
  private items: HeapItem[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: HeapItem): void {
    this.items.push(item);
    this.bubbleUp(this.items.length - 1);
  }

  pop(): HeapItem | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.bubbleDown(0);
    }
    return top;
  }

  private less(a: HeapItem, b: HeapItem): boolean {
    if (Math.abs(a.f - b.f) > 1e-9) return a.f < b.f;
    return a.id < b.id;
  }

  private bubbleUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(this.items[i], this.items[parent])) break;
      const tmp = this.items[i];
      this.items[i] = this.items[parent];
      this.items[parent] = tmp;
      i = parent;
    }
  }

  private bubbleDown(index: number): void {
    let i = index;
    const n = this.items.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && this.less(this.items[left], this.items[smallest])) {
        smallest = left;
      }
      if (right < n && this.less(this.items[right], this.items[smallest])) {
        smallest = right;
      }
      if (smallest === i) break;
      const tmp = this.items[i];
      this.items[i] = this.items[smallest];
      this.items[smallest] = tmp;
      i = smallest;
    }
  }
}

function isCollinearMidpoint(a: Vec3, b: Vec3, c: Vec3): boolean {
  // Never prune across elevation changes (preserves ramp entry/exit waypoints!).
  if (Math.abs(a.y - b.y) > 0.12 || Math.abs(b.y - c.y) > 0.12) return false;
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const bcx = c.x - b.x;
  const bcz = c.z - b.z;
  const lenAB = Math.hypot(abx, abz);
  const lenBC = Math.hypot(bcx, bcz);
  if (lenAB < 0.05 || lenBC < 0.05) return true;

  const dot = (abx * bcx + abz * bcz) / (lenAB * lenBC);
  if (dot < 0.994) return false;

  const acx = c.x - a.x;
  const acz = c.z - a.z;
  const lenAC = Math.hypot(acx, acz);
  if (lenAC < 0.05) return true;
  const cross = Math.abs(abx * acz - abz * acx);
  const perpDist = cross / lenAC;
  return perpDist < 0.16;
}

function pruneWaypointsWithIds(
  from: Vec3,
  rawNodes: NavNode[],
  to: Vec3,
  options?: NavPathOptions,
): NavPathResult {
  const pts: Vec3[] = rawNodes.map((n) => cloneVec3(n.pos));
  const ids: number[] = rawNodes.map((n) => n.id);

  // SAFE start-node shift:
  // 1. Standing close to p0 on the same flat elevation (dFromP0 < 0.72), OR
  // 2. Safe Flat-Corridor Ahead Check: mid-corridor on strictly the same flat elevation where
  //    p0 is behind `from` along p0 -> p1, `from` stays within the corridor distance envelope to p1,
  //    and (when local raycasts are available) the ray toward p1 is unobstructed (never cuts wall corners or ramps!).
  if (pts.length >= 1) {
    const p0 = pts[0];
    const dFromP0 = distanceXZ(from, p0);
    const dyFromP0 = Math.abs(from.y - p0.y);
    const flatStep = pts.length < 2 || Math.abs(p0.y - pts[1].y) <= 0.15;

    let shouldSkipP0 = dFromP0 < 0.72 && dyFromP0 < 0.35 && flatStep;

    if (!shouldSkipP0 && pts.length >= 2 && dyFromP0 < 0.25 && flatStep) {
      const p1 = pts[1];
      const dot = (from.x - p0.x) * (p1.x - p0.x) + (from.z - p0.z) * (p1.z - p0.z);
      if (dot > 0) {
        const dP0P1 = distanceXZ(p0, p1);
        const dFromP1 = distanceXZ(from, p1);
        if (dFromP1 < dP0P1 + 0.25) {
          let rayClearToP1 = true;
          const rays = options?.localRayDistances;
          const yaw = options?.yaw;
          if (rays !== undefined && rays.length > 0 && yaw !== undefined && dFromP1 > 1e-6) {
            const bearingToP1 = Math.atan2(-(p1.x - from.x), -(p1.z - from.z));
            const rIdx = rayIndexForBearing(bearingToP1, yaw, rays.length);
            const rayDistToP1 = rays[rIdx] ?? 0;
            rayClearToP1 = rayDistToP1 >= dFromP1 - 0.35;
          }
          if (rayClearToP1) {
            shouldSkipP0 = true;
          }
        }
      }
    }

    if (shouldSkipP0) {
      pts.shift();
      ids.shift();
    }
  }

  // Append exact destination (replacing close final nav node if on same elevation).
  if (
    pts.length > 0 &&
    distanceXZ(pts[pts.length - 1], to) < 0.65 &&
    Math.abs(pts[pts.length - 1].y - to.y) < 0.45
  ) {
    pts[pts.length - 1] = cloneVec3(to);
  } else {
    pts.push(cloneVec3(to));
    ids.push(-1);
  }

  // Prune strictly-collinear flat intermediate waypoints using `from` as anchor.
  if (pts.length >= 2) {
    const prunedPts: Vec3[] = [];
    const prunedIds: number[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const prev = prunedPts.length > 0 ? prunedPts[prunedPts.length - 1] : from;
      const curr = pts[i];
      const next = pts[i + 1];
      if (!isCollinearMidpoint(prev, curr, next)) {
        prunedPts.push(curr);
        prunedIds.push(ids[i] ?? -1);
      }
    }
    prunedPts.push(pts[pts.length - 1]);
    prunedIds.push(ids[ids.length - 1] ?? -1);
    return { waypoints: prunedPts, nodeIds: prunedIds };
  }

  return { waypoints: pts, nodeIds: ids };
}

function isPointInHazard(
  px: number,
  py: number,
  pz: number,
  hazard: NavHazardVolume,
  margin: number,
  maxDy: number,
): boolean {
  if (Math.abs(py - hazard.pos.y) > maxDy) return false;
  const dx = px - hazard.pos.x;
  const dz = pz - hazard.pos.z;
  const limit = hazard.radius + margin;
  return dx * dx + dz * dz <= limit * limit;
}

function computeEdgeHazardPenalty(
  fromPos: Vec3,
  toPos: Vec3,
  fires: ReadonlyArray<NavHazardVolume> | undefined,
  smokes: ReadonlyArray<NavHazardVolume> | undefined,
): number {
  const hasFires = fires !== undefined && fires.length > 0;
  const hasSmokes = smokes !== undefined && smokes.length > 0;
  if (!hasFires && !hasSmokes) return 0;

  const midX = (fromPos.x + toPos.x) * 0.5;
  const midY = (fromPos.y + toPos.y) * 0.5;
  const midZ = (fromPos.z + toPos.z) * 0.5;

  let penalty = 0;

  if (hasFires) {
    for (let i = 0; i < fires.length; i++) {
      const fire = fires[i];
      if (
        isPointInHazard(toPos.x, toPos.y, toPos.z, fire, 1.4, 2.2) ||
        isPointInHazard(midX, midY, midZ, fire, 1.4, 2.2)
      ) {
        penalty += 45;
        break;
      }
    }
  }

  if (hasSmokes) {
    for (let i = 0; i < smokes.length; i++) {
      const smoke = smokes[i];
      if (
        isPointInHazard(toPos.x, toPos.y, toPos.z, smoke, 0.8, 2.5) ||
        isPointInHazard(midX, midY, midZ, smoke, 0.8, 2.5)
      ) {
        penalty += 28;
        break;
      }
    }
  }

  return penalty;
}

/**
 * Computes an A* path returning both pruned waypoints and their corresponding NavNode IDs
 * (for stuck-node blacklisting in V0BotController).
 */
export function findNavPathDetailed(
  mapMeta: MapMetadata,
  from: Vec3,
  to: Vec3,
  options?: NavPathOptions,
): NavPathResult {
  if (mapMeta.navNodes.length === 0) {
    return { waypoints: [cloneVec3(to)], nodeIds: [-1] };
  }
  if (distanceXZ(from, to) < 1.1 && Math.abs(from.y - to.y) < 0.45) {
    return { waypoints: [cloneVec3(to)], nodeIds: [-1] };
  }

  const startNode = findBestStartNavNode(
    mapMeta,
    from,
    options?.yaw,
    options?.localRayDistances,
    options?.blockedNodeIds,
  );
  const goalNode = findNearestNavNode(mapMeta, to);
  if (!startNode || !goalNode) {
    return { waypoints: [cloneVec3(to)], nodeIds: [-1] };
  }
  if (startNode.id === goalNode.id) {
    if (distanceXZ(from, startNode.pos) > 0.72 && Math.abs(from.y - startNode.pos.y) > 0.15) {
      return {
        waypoints: [cloneVec3(startNode.pos), cloneVec3(to)],
        nodeIds: [startNode.id, -1],
      };
    }
    return { waypoints: [cloneVec3(to)], nodeIds: [startNode.id] };
  }

  const nodeMap = getNodeMap(mapMeta.navNodes);
  const blocked = options?.blockedNodeIds;
  const hazardFires = options?.avoidHazards?.fires;
  const hazardSmokes = options?.avoidHazards?.smokes;
  const checkHazards =
    (hazardFires !== undefined && hazardFires.length > 0) ||
    (hazardSmokes !== undefined && hazardSmokes.length > 0);
  const openHeap = new MinHeap();
  const closed = new Set<number>();
  const gScore = new Map<number, number>();
  const cameFrom = new Map<number, number>();

  gScore.set(startNode.id, 0);
  openHeap.push({
    id: startNode.id,
    f: distance3D(startNode.pos, goalNode.pos),
  });

  let closestNodeId = startNode.id;
  let closestDistToGoal = distance3D(startNode.pos, goalNode.pos);
  let reachedGoal = false;

  while (openHeap.size > 0) {
    const current = openHeap.pop()!;
    if (closed.has(current.id)) continue;
    closed.add(current.id);

    const currNode = nodeMap.get(current.id);
    if (!currNode) continue;

    if (current.id === goalNode.id) {
      reachedGoal = true;
      break;
    }

    const hCurr = distance3D(currNode.pos, goalNode.pos);
    if (
      hCurr < closestDistToGoal - 1e-9 ||
      (Math.abs(hCurr - closestDistToGoal) <= 1e-9 && current.id < closestNodeId)
    ) {
      closestDistToGoal = hCurr;
      closestNodeId = current.id;
    }

    const currG = gScore.get(current.id) ?? Infinity;
    const neighbors = currNode.neighbors;
    for (let i = 0; i < neighbors.length; i++) {
      const neighborId = neighbors[i];
      if (closed.has(neighborId)) continue;
      const neighbor = nodeMap.get(neighborId);
      if (!neighbor) continue;

      const blockPenalty = blocked?.has(neighborId) && neighborId !== goalNode.id ? 45 : 0;
      const hazardPenalty = checkHazards
        ? computeEdgeHazardPenalty(currNode.pos, neighbor.pos, hazardFires, hazardSmokes)
        : 0;
      const tentativeG =
        currG + distance3D(currNode.pos, neighbor.pos) + blockPenalty + hazardPenalty;
      const prevG = gScore.get(neighborId);
      if (prevG === undefined || tentativeG < prevG - 1e-9) {
        cameFrom.set(neighborId, current.id);
        gScore.set(neighborId, tentativeG);
        const f = tentativeG + distance3D(neighbor.pos, goalNode.pos);
        openHeap.push({ id: neighborId, f });
      }
    }
  }

  const endId = reachedGoal ? goalNode.id : closestNodeId;
  const reversed: NavNode[] = [];
  let cursor: number | undefined = endId;
  let guard = 0;
  const maxNodes = mapMeta.navNodes.length + 2;
  while (cursor !== undefined && guard++ < maxNodes) {
    const node = nodeMap.get(cursor);
    if (node) reversed.push(node);
    if (cursor === startNode.id) break;
    cursor = cameFrom.get(cursor);
  }
  reversed.reverse();

  return pruneWaypointsWithIds(from, reversed, to, options);
}

/**
 * Computes a deterministic A* navigation path over MapMetadata.navNodes
 * with ray-validated start-node selection, Euclidean heuristic, and safe ramp-preserving pruning.
 */
export function findNavPath(
  mapMeta: MapMetadata,
  from: Vec3,
  to: Vec3,
  options?: NavPathOptions,
): Vec3[] {
  return findNavPathDetailed(mapMeta, from, to, options).waypoints;
}
