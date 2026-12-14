import type {
  MapMetadata,
  Team,
  TeamStructuredObservation,
  UtilityId,
  Vec3,
  ZoneId,
} from '@sandbox/sim-core';
import { cloneVec3, distanceXZ } from '../nav/astar.js';
import { canEnemyPhysicallyBeAt, isLikelyAllySoundTrail } from './timingModel.js';

export type MapSector = 'A' | 'MID' | 'B';

export interface SitePresenceEstimate {
  estA: number;
  estMid: number;
  estB: number;
  visualA: number;
  visualMid: number;
  visualB: number;
  cueCountA: number;
  cueCountMid: number;
  cueCountB: number;
  weakestSite: 'A' | 'B';
  summary: string;
}

export interface OwnUtilityFootprint {
  kind: UtilityId;
  pos: Vec3;
  thrownAtSimTime: number;
}

export interface VisualContactMemory {
  targetId: number;
  pos: Vec3;
  zoneId: ZoneId;
  confidence: number;
}

const A_SECTOR_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'SITE_A',
  'A_LONG',
  'A_SHORT',
  'A_DOORS',
]);

const B_SECTOR_ZONES: ReadonlySet<ZoneId> = new Set<ZoneId>([
  'SITE_B',
  'B_TUNNEL',
]);

export function zoneToSector(zoneId: ZoneId, pos?: Vec3): MapSector {
  if (A_SECTOR_ZONES.has(zoneId)) return 'A';
  if (B_SECTOR_ZONES.has(zoneId)) return 'B';
  if (pos && (zoneId === 'CT_SPAWN' || zoneId === 'T_SPAWN')) {
    if (pos.x > 12) return 'A';
    if (pos.x < -12) return 'B';
  }
  return 'MID';
}

function resolveZone(mapMeta: MapMetadata, pos: Vec3): ZoneId {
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

function isOwnTeamUtility(
  pos: Vec3,
  simTime: number,
  ownUtilities: readonly OwnUtilityFootprint[],
  maxAgeSec: number,
): boolean {
  for (let i = 0; i < ownUtilities.length; i++) {
    const u = ownUtilities[i];
    if (simTime - u.thrownAtSimTime <= maxAgeSec && distanceXZ(pos, u.pos) <= 5.5) {
      return true;
    }
  }
  return false;
}

interface SpatialCluster {
  pos: Vec3;
  sector: MapSector;
  weight: number;
}

function clusterPoints(
  points: Array<{ pos: Vec3; sector: MapSector; weight: number }>,
  mergeRadius: number,
): SpatialCluster[] {
  const clusters: SpatialCluster[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    let merged = false;
    for (let c = 0; c < clusters.length; c++) {
      if (clusters[c].sector === p.sector && distanceXZ(clusters[c].pos, p.pos) < mergeRadius) {
        clusters[c].weight = Math.max(clusters[c].weight, p.weight);
        merged = true;
        break;
      }
    }
    if (!merged) {
      clusters.push({ pos: cloneVec3(p.pos), sector: p.sector, weight: p.weight });
    }
  }
  return clusters;
}

/**
 * 4-Channel Multi-Cue SitePresenceEstimator strictly consuming legal TeamStructuredObservations
 * and own-team shared memory (zero omniscient WorldState leaks):
 * 1. Distinct visually spotted enemy IDs (+1.0 each)
 * 2. Spatially clustered hostile footstep events (>= 2.5m apart within 2.2s, +0.7 each)
 * 3. Distinct hostile gunshot sources (>= 4.0m apart, +0.8 each)
 * 4. Hostile utility cues (smokes/fires/flash_pop/molotov_ignite/he_explode not from own team, +0.65 each)
 * Enforces Alive-Enemy Conservation: estA + estMid + estB <= estimatedAliveEnemies.
 */
export function estimateSitePresence(
  mapMeta: MapMetadata,
  ownObs: readonly TeamStructuredObservation[],
  visualContacts: readonly VisualContactMemory[],
  ownUtilities: readonly OwnUtilityFootprint[],
  estimatedAliveEnemies: number,
  simTime: number,
  roundElapsed = 999,
  enemyTeam?: Team,
): SitePresenceEstimate {
  const sectorEst: Record<MapSector, number> = { A: 0, MID: 0, B: 0 };
  const visualCount: Record<MapSector, number> = { A: 0, MID: 0, B: 0 };
  const cueCount: Record<MapSector, number> = { A: 0, MID: 0, B: 0 };

  // Channel 1: Distinct visually spotted enemy targetIds (+1.0 * confidence each)
  const visualPositionsBySector: Record<MapSector, Vec3[]> = { A: [], MID: [], B: [] };
  const seenTargetIds = new Set<number>();
  for (let i = 0; i < visualContacts.length; i++) {
    const vc = visualContacts[i];
    if (vc.confidence <= 0.1 || seenTargetIds.has(vc.targetId)) continue;
    seenTargetIds.add(vc.targetId);
    const sec = zoneToSector(vc.zoneId, vc.pos);
    sectorEst[sec] += 1.0 * vc.confidence;
    visualCount[sec] += 1;
    cueCount[sec] += 1;
    visualPositionsBySector[sec].push(vc.pos);
  }

  // Index all own-team alive positions from ownObs so ally trail checks work even if obs.teammates is sparse.
  const ownSelfById = new Map<number, { alive: boolean; pos: Vec3 }>();
  for (let i = 0; i < ownObs.length; i++) {
    const s = ownObs[i].self;
    ownSelfById.set(s.id, { alive: s.alive, pos: s.pos });
  }

  // Gather raw audio & visible utility cues from surviving teammates' legal observations.
  const rawFootsteps: Array<{ pos: Vec3; sector: MapSector; weight: number }> = [];
  const rawGunshots: Array<{ pos: Vec3; sector: MapSector; weight: number }> = [];
  const rawUtilCues: Array<{ pos: Vec3; sector: MapSector; weight: number }> = [];

  for (let i = 0; i < ownObs.length; i++) {
    const obs = ownObs[i];
    if (!obs.self.alive) continue;

    // Merge obs.teammates with all other ownObs alive teammates for velocity-aware ally trail filtering.
    const mergedTeammates: Array<{ alive: boolean; pos: Vec3 }> = [];
    const seenMateIds = new Set<number>([obs.self.id]);
    for (let t = 0; t < obs.teammates.length; t++) {
      const m = obs.teammates[t];
      if (!seenMateIds.has(m.id)) {
        seenMateIds.add(m.id);
        mergedTeammates.push({ alive: m.alive, pos: m.pos });
      }
    }
    for (const [id, ally] of ownSelfById.entries()) {
      if (!seenMateIds.has(id)) {
        seenMateIds.add(id);
        mergedTeammates.push(ally);
      }
    }

    // Footsteps, gunshots, and utility sound cues
    for (let s = 0; s < obs.heardSounds.length; s++) {
      const snd = obs.heardSounds[s];
      if (snd.ageSeconds > 2.2) continue;
      const z = resolveZone(mapMeta, snd.estimatedPos);
      const sec = zoneToSector(z, snd.estimatedPos);

      if (snd.kind === 'footstep' && snd.intensity >= 0.28) {
        if (
          isLikelyAllySoundTrail(
            snd.estimatedPos,
            snd.kind,
            snd.ageSeconds,
            obs.self.pos,
            mergedTeammates,
          )
        ) {
          continue;
        }
        if (
          enemyTeam !== undefined &&
          roundElapsed < 25 &&
          !canEnemyPhysicallyBeAt(mapMeta, enemyTeam, snd.estimatedPos, roundElapsed, 0.8)
        ) {
          continue;
        }
        rawFootsteps.push({
          pos: snd.estimatedPos,
          sector: sec,
          weight: Math.max(0.4, Math.min(1.0, snd.intensity + 0.25)),
        });
      } else if (snd.kind === 'gunshot' && snd.intensity >= 0.3) {
        if (
          isLikelyAllySoundTrail(
            snd.estimatedPos,
            snd.kind,
            snd.ageSeconds,
            obs.self.pos,
            mergedTeammates,
          )
        ) {
          continue;
        }
        rawGunshots.push({
          pos: snd.estimatedPos,
          sector: sec,
          weight: Math.max(0.5, Math.min(1.0, snd.intensity + 0.2)),
        });
      } else if (
        (snd.kind === 'flash_pop' ||
          snd.kind === 'molotov_ignite' ||
          snd.kind === 'he_explode' ||
          snd.kind === 'smoke_bloom') &&
        snd.ageSeconds <= 1.8
      ) {
        if (isOwnTeamUtility(snd.estimatedPos, simTime, ownUtilities, 2.5)) continue;
        rawUtilCues.push({ pos: snd.estimatedPos, sector: sec, weight: 1.0 });
      }
    }

    // Visible smokes not thrown by own team
    for (let sm = 0; sm < obs.visibleSmokes.length; sm++) {
      const smoke = obs.visibleSmokes[sm];
      if (isOwnTeamUtility(smoke.pos, simTime, ownUtilities, 18.0)) continue;
      const z = resolveZone(mapMeta, smoke.pos);
      rawUtilCues.push({ pos: smoke.pos, sector: zoneToSector(z, smoke.pos), weight: 1.0 });
    }

    // Visible fires not thrown by own team
    for (let f = 0; f < obs.visibleFires.length; f++) {
      const fire = obs.visibleFires[f];
      if (isOwnTeamUtility(fire.pos, simTime, ownUtilities, 7.5)) continue;
      const z = resolveZone(mapMeta, fire.pos);
      rawUtilCues.push({ pos: fire.pos, sector: zoneToSector(z, fire.pos), weight: 1.0 });
    }
  }

  // Channel 2: Spatially clustered footsteps (>= 2.5m apart, +0.7 per extra cluster not matching visual)
  const footClusters = clusterPoints(rawFootsteps, 2.5);
  for (let i = 0; i < footClusters.length; i++) {
    const fc = footClusters[i];
    const matchesVisual = visualPositionsBySector[fc.sector].some(
      (vp) => distanceXZ(vp, fc.pos) < 3.0,
    );
    if (!matchesVisual) {
      sectorEst[fc.sector] += 0.7 * fc.weight;
      cueCount[fc.sector] += 1;
    }
  }

  // Channel 3: Distinct gunshot sources (>= 4.0m apart, +0.8 per extra cluster)
  const gunClusters = clusterPoints(rawGunshots, 4.0);
  for (let i = 0; i < gunClusters.length; i++) {
    const gc = gunClusters[i];
    const matchesVisual = visualPositionsBySector[gc.sector].some(
      (vp) => distanceXZ(vp, gc.pos) < 4.0,
    );
    const matchesFoot = footClusters.some(
      (fc) => fc.sector === gc.sector && distanceXZ(fc.pos, gc.pos) < 3.5,
    );
    if (!matchesVisual && !matchesFoot) {
      sectorEst[gc.sector] += 0.8 * gc.weight;
      cueCount[gc.sector] += 1;
    }
  }

  // Channel 4: Hostile utility cues (+0.65 each, clustered by 4.5m)
  const utilClusters = clusterPoints(rawUtilCues, 4.5);
  for (let i = 0; i < utilClusters.length; i++) {
    const uc = utilClusters[i];
    sectorEst[uc.sector] += 0.65 * uc.weight;
    cueCount[uc.sector] += 1;
  }

  // Alive-Enemy Conservation: total inferred enemies across A + MID + B <= estimatedAliveEnemies!
  const cap = Math.max(0, estimatedAliveEnemies);
  const rawTotal = sectorEst.A + sectorEst.MID + sectorEst.B;
  if (rawTotal > cap && rawTotal > 1e-6) {
    const scale = cap / rawTotal;
    sectorEst.A *= scale;
    sectorEst.MID *= scale;
    sectorEst.B *= scale;
  }

  const estA = Math.round(sectorEst.A * 100) / 100;
  const estMid = Math.round(sectorEst.MID * 100) / 100;
  const estB = Math.round(sectorEst.B * 100) / 100;
  const weakestSite: 'A' | 'B' = estA <= estB ? 'A' : 'B';

  return {
    estA,
    estMid,
    estB,
    visualA: visualCount.A,
    visualMid: visualCount.MID,
    visualB: visualCount.B,
    cueCountA: cueCount.A,
    cueCountMid: cueCount.MID,
    cueCountB: cueCount.B,
    weakestSite,
    summary: `Est[A:${estA.toFixed(1)} M:${estMid.toFixed(1)} B:${estB.toFixed(1)}]`,
  };
}
