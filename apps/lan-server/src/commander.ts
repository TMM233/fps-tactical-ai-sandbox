import type {
  MapMetadata,
  RoleAssignment,
  TacticalDirective,
  TacticalRole,
  Team,
  TeamControllerSnapshot,
  TeamPlan,
  TeamStructuredObservation,
  UtilityId,
  UtilityLineup,
  UtilityReservation,
  Vec3,
  ZoneId,
} from '@sandbox/sim-core';
import { cloneVec3, distanceXZ, findZoneCenter } from '@sandbox/ai-bots';
import {
  HUMAN_COMMANDER_ORDER_LABELS,
  type ActiveCommanderOverride,
  type HumanCommanderOrder,
  type IglOrderForHuman,
} from './protocol.js';

export interface CommanderOverrideResult {
  plan: TeamPlan;
  assignments: RoleAssignment[];
  snapshot: TeamControllerSnapshot;
}

function getBombSiteCenter(mapMeta: MapMetadata, site: 'A' | 'B'): Vec3 {
  const def = mapMeta.bombSites.find((s) => s.id === site);
  if (def) return cloneVec3(def.center);
  return findZoneCenter(mapMeta, site === 'A' ? 'SITE_A' : 'SITE_B');
}

function getZoneSpreadPositions(mapMeta: MapMetadata, zoneId: ZoneId, count: number): Vec3[] {
  const zone = mapMeta.zones.find((z) => z.id === zoneId);
  const pool: Vec3[] = [];
  if (zone) {
    for (const pt of zone.tacticalPoints) {
      pool.push(cloneVec3(pt));
    }
  }
  for (const node of mapMeta.navNodes) {
    if (node.zoneId === zoneId && node.isCover) {
      pool.push(cloneVec3(node.pos));
    }
  }
  for (const node of mapMeta.navNodes) {
    if (node.zoneId === zoneId && !node.isCover) {
      pool.push(cloneVec3(node.pos));
    }
  }
  if (pool.length === 0) {
    pool.push(findZoneCenter(mapMeta, zoneId));
  }

  const chosen: Vec3[] = [];
  for (let i = 0; i < count; i++) {
    let best = pool[i % pool.length]!;
    let bestMinDist = -1;
    for (const candidate of pool) {
      if (chosen.length === 0) {
        best = candidate;
        break;
      }
      let minDist = Infinity;
      for (const prev of chosen) {
        const d = distanceXZ(candidate, prev);
        if (d < minDist) minDist = d;
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        best = candidate;
      }
    }
    chosen.push(cloneVec3(best));
  }
  return chosen;
}

function pickLineups(
  mapMeta: MapMetadata,
  team: Team,
  executeGroups: readonly string[],
): UtilityLineup[] {
  const lineups = mapMeta.lineups ?? [];
  const matched: UtilityLineup[] = [];
  for (const group of executeGroups) {
    for (const l of lineups) {
      if (l.side === team && l.executeGroup === group) {
        matched.push(l);
      }
    }
  }
  return matched;
}

function hasUtility(obs: TeamStructuredObservation, kind: UtilityId): boolean {
  if (kind === 'smoke') return obs.self.smokes > 0;
  if (kind === 'flash') return obs.self.flashes > 0;
  if (kind === 'molotov') return obs.self.molotovs > 0;
  return obs.self.hes > 0;
}

function inferSiteFromZone(zoneId: ZoneId | null | undefined): 'A' | 'B' | null {
  if (!zoneId) return null;
  if (zoneId === 'SITE_A' || zoneId === 'A_LONG' || zoneId === 'A_SHORT' || zoneId === 'A_DOORS') {
    return 'A';
  }
  if (zoneId === 'SITE_B' || zoneId === 'B_TUNNEL') {
    return 'B';
  }
  return null;
}

function inferRetakeSite(
  order: HumanCommanderOrder,
  teamObs: TeamStructuredObservation[],
  baseSnapshot: TeamControllerSnapshot,
): 'A' | 'B' {
  const plantedSite = teamObs[0]?.objective.bombSite;
  if (plantedSite === 'A' || plantedSite === 'B') return plantedSite;
  const orderSite = inferSiteFromZone(order.targetZone);
  if (orderSite) return orderSite;
  if (baseSnapshot.plan.targetSite === 'A' || baseSnapshot.plan.targetSite === 'B') {
    return baseSnapshot.plan.targetSite;
  }
  const threatSite = inferSiteFromZone(baseSnapshot.assessment.primaryThreatZone);
  return threatSite ?? 'A';
}

function getNeighborZones(mapMeta: MapMetadata, zoneId: ZoneId): ZoneId[] {
  const zone = mapMeta.zones.find((z) => z.id === zoneId);
  if (!zone) return [zoneId];
  const filtered = zone.neighbors.filter((n) => n !== 'CT_SPAWN' && n !== 'T_SPAWN');
  return filtered.length > 0 ? filtered : [zoneId];
}

function computeRegroupOffset(center: Vec3, slotIndex: number, total: number, mapMeta: MapMetadata): Vec3 {
  if (total <= 1) return cloneVec3(center);
  const angle = (slotIndex / Math.max(1, total)) * Math.PI * 2;
  const radius = 2.4;
  const x = Math.max(
    mapMeta.bounds.min.x + 1.5,
    Math.min(mapMeta.bounds.max.x - 1.5, center.x + Math.cos(angle) * radius),
  );
  const z = Math.max(
    mapMeta.bounds.min.z + 1.5,
    Math.min(mapMeta.bounds.max.z - 1.5, center.z + Math.sin(angle) * radius),
  );
  return { x, y: center.y, z };
}

export function summarizeCommanderOrder(
  team: Team,
  order: HumanCommanderOrder,
  commanderName: string,
): string {
  const label = HUMAN_COMMANDER_ORDER_LABELS[order.kind];
  const zoneSuffix = order.targetZone ? ` @ ${order.targetZone}` : '';
  const noteSuffix = order.note ? ` — "${order.note}"` : '';
  if (order.kind === 'auto_igl') {
    return `[${team}] ${commanderName} returned tactical control to AI IGL${noteSuffix}`;
  }
  return `[${team}] Commander ${commanderName} called: ${label}${zoneSuffix}${noteSuffix}`;
}

/**
 * Translates an active `HumanCommanderOrder` into an authoritative `TeamPlan` +
 * per-agent `RoleAssignment[]` that `V0BotController` executes natively without
 * leaking any cross-team information.
 */
export function buildHumanCommanderOverride(
  team: Team,
  override: ActiveCommanderOverride,
  teamObs: TeamStructuredObservation[],
  baseSnapshot: TeamControllerSnapshot,
  mapMeta: MapMetadata,
  tick: number,
): CommanderOverrideResult {
  const order = override.order;
  const aliveObs = teamObs.filter((o) => o.self.alive).sort((a, b) => a.self.id - b.self.id);
  const deadObs = teamObs.filter((o) => !o.self.alive).sort((a, b) => a.self.id - b.self.id);
  const commanderObs =
    override.commanderAgentId !== null
      ? teamObs.find((o) => o.self.id === override.commanderAgentId)
      : undefined;

  const baseAssignmentsById = new Map<number, RoleAssignment>();
  for (const a of baseSnapshot.assignments) {
    baseAssignmentsById.set(a.agentId, { ...a, targetPos: cloneVec3(a.targetPos) });
  }

  const commanderTag = `[Human IGL: ${override.commanderName}]`;
  const orderLabel = HUMAN_COMMANDER_ORDER_LABELS[order.kind];
  const notePart = order.note ? ` · ${order.note}` : '';

  let planName = baseSnapshot.plan.name;
  let targetSite: 'A' | 'B' | null = baseSnapshot.plan.targetSite;
  let objectiveSummary = `${orderLabel}${notePart}`;
  let executeSyncReady = true;
  const reservations: UtilityReservation[] = [];
  const assignments: RoleAssignment[] = [];

  const addDeadStandbys = () => {
    for (const dead of deadObs) {
      assignments.push({
        agentId: dead.self.id,
        role: 'skirmisher',
        targetZone: dead.self.zoneId,
        targetPos: cloneVec3(dead.self.pos),
        taskLabel:
          dead.self.id === override.commanderAgentId
            ? 'Commander eliminated (commanding via comms)'
            : 'Eliminated',
      });
    }
  };

  if (order.kind === 'drop_smoke_to_me') {
    planName = `${team}_Human_Drop_Smoke`;
    targetSite = baseSnapshot.plan.targetSite;

    // Pick closest alive teammate (excluding commander) who has a smoke
    let donor: TeamStructuredObservation | null = null;
    let bestDist = Infinity;
    if (commanderObs && commanderObs.self.alive) {
      for (const obs of aliveObs) {
        if (obs.self.id === commanderObs.self.id) continue;
        if (obs.self.smokes <= 0) continue;
        const d = distanceXZ(obs.self.pos, commanderObs.self.pos);
        if (d < bestDist) {
          bestDist = d;
          donor = obs;
        }
      }
    }

    if (donor && commanderObs) {
      objectiveSummary = `Passing smoke to Commander ${override.commanderName} in ${commanderObs.self.zoneId}${notePart}`;
      reservations.push({
        utility: 'smoke',
        assignedAgentId: donor.self.id,
        purpose: `drop_to_commander:${override.commanderName}`,
        targetZone: commanderObs.self.zoneId,
        fulfilled: false,
      });
    } else {
      objectiveSummary = `Drop smoke requested by ${override.commanderName} (no eligible smoke donor alive)${notePart}`;
    }

    for (const obs of aliveObs) {
      if (donor && commanderObs && obs.self.id === donor.self.id) {
        assignments.push({
          agentId: obs.self.id,
          role: 'support',
          targetZone: commanderObs.self.zoneId,
          targetPos: cloneVec3(commanderObs.self.pos),
          taskLabel: `Deliver smoke to ${override.commanderName}`,
          tacticalDirective: 'regroup_at_anchor',
          reservedUtility: 'smoke',
          dropUtilityKind: 'smoke',
          dropToAgentId: commanderObs.self.id,
          engagementPosture: 'preserve_life',
        });
      } else {
        const base = baseAssignmentsById.get(obs.self.id);
        assignments.push(
          base ?? {
            agentId: obs.self.id,
            role: 'skirmisher',
            targetZone: obs.self.zoneId,
            targetPos: cloneVec3(obs.self.pos),
            taskLabel: 'Cover squad during smoke pass',
            tacticalDirective: 'default_probe',
            engagementPosture: 'balanced',
          },
        );
      }
    }
    addDeadStandbys();
  } else if (order.kind === 'regroup_on_me') {
    const anchorZone: ZoneId =
      order.targetZone ??
      commanderObs?.self.zoneId ??
      baseSnapshot.assessment.primaryThreatZone ??
      'MID';
    const anchorPos: Vec3 =
      commanderObs && commanderObs.self.alive
        ? cloneVec3(commanderObs.self.pos)
        : findZoneCenter(mapMeta, anchorZone);

    planName = `${team}_Human_Regroup`;
    targetSite = inferSiteFromZone(anchorZone);
    objectiveSummary = `Regrouping squad on ${override.commanderName} in ${anchorZone}${notePart}`;

    aliveObs.forEach((obs, idx) => {
      const targetPos =
        obs.self.id === override.commanderAgentId
          ? cloneVec3(anchorPos)
          : computeRegroupOffset(anchorPos, idx, aliveObs.length, mapMeta);
      assignments.push({
        agentId: obs.self.id,
        role: obs.self.hasBomb ? 'carrier' : idx === 0 ? 'entry' : 'support',
        targetZone: anchorZone,
        targetPos,
        taskLabel: `Regroup on ${override.commanderName} (${anchorZone})`,
        tacticalDirective: 'regroup_at_anchor',
        engagementPosture: 'balanced',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'execute_a' || order.kind === 'execute_b') {
    const site: 'A' | 'B' = order.kind === 'execute_a' ? 'A' : 'B';
    const siteZone: ZoneId = site === 'A' ? 'SITE_A' : 'SITE_B';
    const entryZones: ZoneId[] =
      site === 'A'
        ? team === 'T'
          ? ['SITE_A', 'A_LONG', 'A_SHORT', 'SITE_A', 'A_SHORT']
          : ['SITE_A', 'A_LONG', 'A_SHORT', 'A_DOORS', 'SITE_A']
        : team === 'T'
          ? ['SITE_B', 'B_TUNNEL', 'SITE_B', 'B_TUNNEL', 'CT_MID']
          : ['SITE_B', 'B_TUNNEL', 'CT_MID', 'SITE_B', 'B_TUNNEL'];

    planName =
      team === 'T'
        ? site === 'A'
          ? 'T_Split_A'
          : 'T_Execute_B'
        : site === 'A'
          ? 'CT_Execute_A'
          : 'CT_Execute_B';
    targetSite = site;
    objectiveSummary = `Full squad execute onto Site ${site} with utility & trade spacing${notePart}`;

    const lineupGroups =
      team === 'T'
        ? site === 'A'
          ? ['T_Split_A']
          : ['T_Execute_B']
        : site === 'A'
          ? ['CT_Retake_A', 'CT_Hold_A']
          : ['CT_Retake_B', 'CT_Hold_B'];
    const availableLineups = pickLineups(mapMeta, team, lineupGroups);
    const usedLineupIds = new Set<string>();
    const sitePoints = getZoneSpreadPositions(mapMeta, siteZone, Math.max(2, aliveObs.length));
    const siteCenter = getBombSiteCenter(mapMeta, site);

    aliveObs.forEach((obs, idx) => {
      const zone = entryZones[idx % entryZones.length]!;
      const isCarrier = team === 'T' && obs.self.hasBomb;

      // Match a utility lineup for support bots (never steal the commander's own slot)
      let matchedLineup: UtilityLineup | undefined;
      if (!isCarrier && obs.self.id !== override.commanderAgentId) {
        matchedLineup = availableLineups.find(
          (l) => !usedLineupIds.has(l.id) && hasUtility(obs, l.utility),
        );
        if (matchedLineup) {
          usedLineupIds.add(matchedLineup.id);
          reservations.push({
            utility: matchedLineup.utility,
            assignedAgentId: obs.self.id,
            purpose: matchedLineup.name,
            targetZone: matchedLineup.targetZone,
            lineupId: matchedLineup.id,
            fulfilled: false,
          });
        }
      }

      const role: TacticalRole = isCarrier
        ? 'carrier'
        : matchedLineup
          ? 'support'
          : idx % 2 === 0
            ? 'entry'
            : 'support';
      const directive: TacticalDirective = matchedLineup
        ? 'lineup_execute'
        : idx % 2 === 0
          ? 'space_create_wide'
          : 'trade_follow';
      const directiveSide: -1 | 1 = idx % 2 === 0 ? 1 : -1;
      const targetPos = isCarrier
        ? cloneVec3(siteCenter)
        : zone === siteZone
          ? cloneVec3(sitePoints[idx % sitePoints.length]!)
          : findZoneCenter(mapMeta, zone);

      assignments.push({
        agentId: obs.self.id,
        role,
        targetZone: isCarrier ? siteZone : zone,
        targetPos,
        taskLabel: matchedLineup
          ? `Execute ${site}: ${matchedLineup.name}`
          : isCarrier
            ? `Plant C4 at Site ${site}`
            : directive === 'space_create_wide'
              ? `Execute ${site} Entry (${zone})`
              : `Execute ${site} Trade Support (${zone})`,
        tacticalDirective: directive,
        directiveSide,
        lineupId: matchedLineup?.id,
        reservedUtility: matchedLineup?.utility,
        engagementPosture: 'aggressive',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'fake_a_hit_b') {
    planName = team === 'T' ? 'T_Fake_A_Hit_B' : 'CT_Fake_A_Hit_B';
    targetSite = 'B';
    objectiveSummary = `1-man A noise/utility fake while carrier & main pack hit Site B${notePart}`;

    const aFakeLineups = pickLineups(mapMeta, team, team === 'T' ? ['T_Split_A'] : ['CT_Hold_A']);
    const bHitLineups = pickLineups(mapMeta, team, team === 'T' ? ['T_Execute_B'] : ['CT_Retake_B']);
    const usedLineupIds = new Set<string>();
    const siteBPoints = getZoneSpreadPositions(mapMeta, 'SITE_B', Math.max(2, aliveObs.length));
    const bTunnelPoints = getZoneSpreadPositions(mapMeta, 'B_TUNNEL', Math.max(2, aliveObs.length));
    const siteBCenter = getBombSiteCenter(mapMeta, 'B');

    // Pick 1 alive non-carrier, non-commander agent (preferring one with utility) to run the A fake
    let fakeAgentId: number | null = null;
    if (aliveObs.length >= 2) {
      const candidates = aliveObs.filter(
        (o) => !o.self.hasBomb && o.self.id !== override.commanderAgentId,
      );
      const pool = candidates.length > 0 ? candidates : aliveObs.filter((o) => !o.self.hasBomb);
      const withUtil = pool.find(
        (o) => o.self.smokes > 0 || o.self.flashes > 0 || o.self.molotovs > 0,
      );
      fakeAgentId = (withUtil ?? pool[0])?.self.id ?? null;
    }

    let bSlotIdx = 0;
    for (const obs of aliveObs) {
      if (obs.self.id === fakeAgentId) {
        const fakeLineup = aFakeLineups.find(
          (l) => !usedLineupIds.has(l.id) && hasUtility(obs, l.utility),
        );
        if (fakeLineup) {
          usedLineupIds.add(fakeLineup.id);
          reservations.push({
            utility: fakeLineup.utility,
            assignedAgentId: obs.self.id,
            purpose: `Fake A: ${fakeLineup.name}`,
            targetZone: fakeLineup.targetZone,
            lineupId: fakeLineup.id,
            fulfilled: false,
          });
        }
        assignments.push({
          agentId: obs.self.id,
          role: fakeLineup ? 'support' : 'lurk',
          targetZone: 'A_LONG',
          targetPos: fakeLineup
            ? cloneVec3(fakeLineup.standPos)
            : findZoneCenter(mapMeta, 'A_LONG'),
          taskLabel: fakeLineup
            ? `Fake A Utility: ${fakeLineup.name}`
            : 'Sell A Fake Noise & Utility (A_LONG)',
          tacticalDirective: fakeLineup ? 'lineup_execute' : 'contact_explode',
          directiveSide: 1,
          lineupId: fakeLineup?.id,
          reservedUtility: fakeLineup?.utility,
          engagementPosture: 'preserve_life',
        });
        continue;
      }

      const isCarrier = team === 'T' && obs.self.hasBomb;
      let bLineup: UtilityLineup | undefined;
      if (!isCarrier && obs.self.id !== override.commanderAgentId) {
        bLineup = bHitLineups.find(
          (l) => !usedLineupIds.has(l.id) && hasUtility(obs, l.utility),
        );
        if (bLineup) {
          usedLineupIds.add(bLineup.id);
          reservations.push({
            utility: bLineup.utility,
            assignedAgentId: obs.self.id,
            purpose: bLineup.name,
            targetZone: bLineup.targetZone,
            lineupId: bLineup.id,
            fulfilled: false,
          });
        }
      }

      const bZone: ZoneId = isCarrier || bSlotIdx % 2 === 0 ? 'SITE_B' : 'B_TUNNEL';
      const targetPos = isCarrier
        ? cloneVec3(siteBCenter)
        : bZone === 'SITE_B'
          ? cloneVec3(siteBPoints[bSlotIdx % siteBPoints.length]!)
          : cloneVec3(bTunnelPoints[bSlotIdx % bTunnelPoints.length]!);
      const directive: TacticalDirective = bLineup
        ? 'lineup_execute'
        : bSlotIdx % 2 === 0
          ? 'contact_explode'
          : 'trade_follow';

      assignments.push({
        agentId: obs.self.id,
        role: isCarrier ? 'carrier' : bLineup ? 'support' : bSlotIdx === 0 ? 'entry' : 'support',
        targetZone: bZone,
        targetPos,
        taskLabel: isCarrier
          ? 'Fake A -> Quiet Hit & Plant SITE_B'
          : bLineup
            ? `Fake A -> Hit B: ${bLineup.name}`
            : directive === 'contact_explode'
              ? `Fake A -> Quiet B Hit (${bZone})`
              : `Fake A -> B Trade Follow (${bZone})`,
        tacticalDirective: directive,
        directiveSide: bSlotIdx % 2 === 0 ? 1 : -1,
        lineupId: bLineup?.id,
        reservedUtility: bLineup?.utility,
        engagementPosture: isCarrier ? 'preserve_life' : 'balanced',
      });
      bSlotIdx += 1;
    }
    addDeadStandbys();
  } else if (order.kind === 'mid_control') {
    const flankZone: ZoneId =
      order.targetZone === 'B_TUNNEL' || order.targetZone === 'SITE_B' ? 'B_TUNNEL' : 'A_SHORT';
    planName = team === 'CT' ? 'CT_Mid_Info_Push' : 'T_Mid_Control';
    targetSite = inferSiteFromZone(order.targetZone);
    objectiveSummary =
      team === 'CT'
        ? `3-man CT Mid/Short info push pack with 2 passive site anchors${notePart}`
        : `3-man Mid/Short control pack with 2 site flank anchors${notePart}`;

    const midLineups = pickLineups(mapMeta, team, team === 'T' ? ['T_Mid_Control'] : []);
    const usedLineupIds = new Set<string>();
    const midPoints = getZoneSpreadPositions(mapMeta, 'MID', 3);

    // Order agents so carrier (if any on T) stays inside the 3-man Mid pack, not stranded alone
    const orderedAlive = [...aliveObs].sort((a, b) => {
      if (a.self.hasBomb !== b.self.hasBomb) return a.self.hasBomb ? -1 : 1;
      return a.self.id - b.self.id;
    });

    orderedAlive.forEach((obs, idx) => {
      const isCarrier = team === 'T' && obs.self.hasBomb;

      if (idx === 0) {
        assignments.push({
          agentId: obs.self.id,
          role: isCarrier ? 'carrier' : 'mid_control',
          targetZone: 'MID',
          targetPos: cloneVec3(midPoints[0]!),
          taskLabel:
            team === 'CT'
              ? 'Mid Info Push Lead (MID)'
              : isCarrier
                ? 'Mid Control Pack Carrier (MID)'
                : 'Mid Control Space-Create Lead (MID)',
          tacticalDirective: 'space_create_wide',
          directiveSide: 1,
          engagementPosture: 'balanced',
        });
      } else if (idx === 1) {
        let midLineup: UtilityLineup | undefined;
        if (!isCarrier && obs.self.id !== override.commanderAgentId) {
          midLineup = midLineups.find(
            (l) => !usedLineupIds.has(l.id) && hasUtility(obs, l.utility),
          );
          if (midLineup) {
            usedLineupIds.add(midLineup.id);
            reservations.push({
              utility: midLineup.utility,
              assignedAgentId: obs.self.id,
              purpose: midLineup.name,
              targetZone: midLineup.targetZone,
              lineupId: midLineup.id,
              fulfilled: false,
            });
          }
        }
        assignments.push({
          agentId: obs.self.id,
          role: isCarrier ? 'carrier' : 'support',
          targetZone: 'MID',
          targetPos: midLineup ? cloneVec3(midLineup.standPos) : cloneVec3(midPoints[1 % midPoints.length]!),
          taskLabel: midLineup
            ? `Mid Control: ${midLineup.name}`
            : 'Mid Pack Trade-Follow Support (MID)',
          tacticalDirective: midLineup ? 'lineup_execute' : 'trade_follow',
          directiveSide: -1,
          lineupId: midLineup?.id,
          reservedUtility: midLineup?.utility,
          engagementPosture: 'balanced',
        });
      } else if (idx === 2) {
        assignments.push({
          agentId: obs.self.id,
          role: isCarrier ? 'carrier' : 'entry',
          targetZone: flankZone,
          targetPos: findZoneCenter(mapMeta, flankZone),
          taskLabel: `Mid Control Pack Pinch (${flankZone})`,
          tacticalDirective: 'trade_follow',
          directiveSide: -1,
          engagementPosture: 'balanced',
        });
      } else if (idx === 3) {
        const anchorAZone: ZoneId = team === 'CT' ? 'SITE_A' : 'A_DOORS';
        assignments.push({
          agentId: obs.self.id,
          role: 'anchor_a',
          targetZone: anchorAZone,
          targetPos: findZoneCenter(mapMeta, anchorAZone),
          taskLabel: `Anchor ${anchorAZone} while Mid pack fights`,
          tacticalDirective: 'hold_and_bait',
          directiveSide: 1,
          engagementPosture: 'preserve_life',
        });
      } else {
        const anchorBZone: ZoneId = team === 'CT' ? 'SITE_B' : 'B_TUNNEL';
        assignments.push({
          agentId: obs.self.id,
          role: 'anchor_b',
          targetZone: anchorBZone,
          targetPos: findZoneCenter(mapMeta, anchorBZone),
          taskLabel: `Anchor ${anchorBZone} while Mid pack fights`,
          tacticalDirective: 'hold_and_bait',
          directiveSide: -1,
          engagementPosture: 'preserve_life',
        });
      }
    });
    addDeadStandbys();
  } else if (order.kind === 'silent_contact') {
    const site: 'A' | 'B' =
      inferSiteFromZone(order.targetZone) ??
      baseSnapshot.plan.targetSite ??
      teamObs[0]?.objective.bombSite ??
      inferSiteFromZone(commanderObs?.self.zoneId) ??
      'A';
    const siteZone: ZoneId = site === 'A' ? 'SITE_A' : 'SITE_B';
    const contactZones: ZoneId[] =
      site === 'A'
        ? ['SITE_A', 'A_LONG', 'A_SHORT', 'A_LONG', 'A_SHORT']
        : ['SITE_B', 'B_TUNNEL', 'SITE_B', 'B_TUNNEL', 'CT_MID'];

    planName = `${team}_Silent_Contact_${site}`;
    targetSite = site;
    objectiveSummary = `Silent Shift-walk contact onto Site ${site} — zero footsteps until first contact, then explode together${notePart}`;

    const sitePoints = getZoneSpreadPositions(mapMeta, siteZone, Math.max(2, aliveObs.length));
    const siteCenter = getBombSiteCenter(mapMeta, site);

    aliveObs.forEach((obs, idx) => {
      const isCarrier = team === 'T' && obs.self.hasBomb;
      const zone = isCarrier ? siteZone : contactZones[idx % contactZones.length]!;
      const targetPos = isCarrier
        ? cloneVec3(siteCenter)
        : zone === siteZone
          ? cloneVec3(sitePoints[idx % sitePoints.length]!)
          : findZoneCenter(mapMeta, zone);

      assignments.push({
        agentId: obs.self.id,
        role: isCarrier ? 'carrier' : idx % 2 === 0 ? 'entry' : 'support',
        targetZone: zone,
        targetPos,
        taskLabel: isCarrier
          ? `Silent Contact -> Walk & Plant SITE_${site}`
          : `Silent Contact Walk -> ${zone}`,
        tacticalDirective: 'contact_explode',
        directiveSide: idx % 2 === 0 ? 1 : -1,
        engagementPosture: 'balanced',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'stack_a' || order.kind === 'stack_b') {
    const site: 'A' | 'B' = order.kind === 'stack_a' ? 'A' : 'B';
    const siteZone: ZoneId = site === 'A' ? 'SITE_A' : 'SITE_B';
    const stackZones: ZoneId[] =
      site === 'A'
        ? ['SITE_A', 'A_LONG', 'A_SHORT', 'SITE_A', 'CT_MID']
        : ['SITE_B', 'B_TUNNEL', 'SITE_B', 'CT_MID', 'B_TUNNEL'];

    planName = `${team}_Stack_${site}`;
    targetSite = site;
    objectiveSummary = `Heavy stack defense on Site ${site} with choke utility & crossfires${notePart}`;

    const lineupGroups =
      team === 'CT'
        ? site === 'A'
          ? ['CT_Hold_A']
          : ['CT_Hold_B']
        : site === 'A'
          ? ['T_PostPlant_A']
          : ['T_PostPlant_B'];
    const availableLineups = pickLineups(mapMeta, team, lineupGroups);
    const usedLineupIds = new Set<string>();
    const sitePoints = getZoneSpreadPositions(mapMeta, siteZone, Math.max(2, aliveObs.length));

    aliveObs.forEach((obs, idx) => {
      const zone = stackZones[idx % stackZones.length]!;
      let matchedLineup: UtilityLineup | undefined;
      if (obs.self.id !== override.commanderAgentId) {
        matchedLineup = availableLineups.find(
          (l) => !usedLineupIds.has(l.id) && hasUtility(obs, l.utility),
        );
        if (matchedLineup) {
          usedLineupIds.add(matchedLineup.id);
          reservations.push({
            utility: matchedLineup.utility,
            assignedAgentId: obs.self.id,
            purpose: matchedLineup.name,
            targetZone: matchedLineup.targetZone,
            lineupId: matchedLineup.id,
            fulfilled: false,
          });
        }
      }

      const targetPos =
        zone === siteZone
          ? cloneVec3(sitePoints[idx % sitePoints.length]!)
          : findZoneCenter(mapMeta, zone);

      assignments.push({
        agentId: obs.self.id,
        role: site === 'A' ? 'anchor_a' : 'anchor_b',
        targetZone: zone,
        targetPos,
        taskLabel: matchedLineup
          ? `Stack ${site}: ${matchedLineup.name}`
          : `Stack ${site} Crossfire (${zone})`,
        tacticalDirective: matchedLineup ? 'defensive_plug_choke' : 'hold_and_bait',
        directiveSide: idx % 2 === 0 ? 1 : -1,
        lineupId: matchedLineup?.id,
        reservedUtility: matchedLineup?.utility,
        engagementPosture: 'preserve_life',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'sync_retake') {
    const site = inferRetakeSite(order, teamObs, baseSnapshot);
    const siteZone: ZoneId = site === 'A' ? 'SITE_A' : 'SITE_B';
    const retakeLanes: ZoneId[] =
      site === 'A'
        ? ['SITE_A', 'A_SHORT', 'CT_MID', 'A_LONG', 'SITE_A']
        : ['SITE_B', 'CT_MID', 'B_TUNNEL', 'SITE_B', 'CT_MID'];

    planName = team === 'CT' ? `CT_Retake_${site}` : `T_Reclaim_${site}`;
    targetSite = site;
    objectiveSummary = `Synchronized multi-angle retake onto Site ${site}${notePart}`;

    const lineupGroups =
      team === 'CT'
        ? site === 'A'
          ? ['CT_Retake_A']
          : ['CT_Retake_B']
        : site === 'A'
          ? ['T_Split_A']
          : ['T_Execute_B'];
    const availableLineups = pickLineups(mapMeta, team, lineupGroups);
    const usedLineupIds = new Set<string>();
    const bombPos = teamObs[0]?.objective.knownBombPos ?? getBombSiteCenter(mapMeta, site);

    // Pick closest alive CT for defuser role
    let defuserId: number | null = null;
    if (team === 'CT' && aliveObs.length > 0) {
      let best = aliveObs[0]!;
      let bestDist = distanceXZ(best.self.pos, bombPos);
      for (let i = 1; i < aliveObs.length; i++) {
        const d = distanceXZ(aliveObs[i]!.self.pos, bombPos);
        if (d < bestDist) {
          bestDist = d;
          best = aliveObs[i]!;
        }
      }
      defuserId = best.self.id;
    }

    aliveObs.forEach((obs, idx) => {
      const isDefuser = obs.self.id === defuserId;
      let matchedLineup: UtilityLineup | undefined;
      if (!isDefuser && obs.self.id !== override.commanderAgentId) {
        matchedLineup = availableLineups.find(
          (l) => !usedLineupIds.has(l.id) && hasUtility(obs, l.utility),
        );
        if (matchedLineup) {
          usedLineupIds.add(matchedLineup.id);
          reservations.push({
            utility: matchedLineup.utility,
            assignedAgentId: obs.self.id,
            purpose: matchedLineup.name,
            targetZone: matchedLineup.targetZone,
            lineupId: matchedLineup.id,
            fulfilled: false,
          });
        }
      }

      const lane = isDefuser ? siteZone : retakeLanes[idx % retakeLanes.length]!;
      const targetPos = isDefuser ? cloneVec3(bombPos) : findZoneCenter(mapMeta, lane);

      assignments.push({
        agentId: obs.self.id,
        role: isDefuser ? 'defuser' : matchedLineup ? 'support' : 'rotator',
        targetZone: lane,
        targetPos,
        taskLabel: isDefuser
          ? `Sync Retake ${site} — Defuse C4`
          : matchedLineup
            ? `Sync Retake ${site}: ${matchedLineup.name}`
            : `Sync Retake ${site} Swing (${lane})`,
        tacticalDirective: matchedLineup
          ? 'lineup_execute'
          : idx % 2 === 0
            ? 'space_create_wide'
            : 'trade_follow',
        directiveSide: idx % 2 === 0 ? 1 : -1,
        lineupId: matchedLineup?.id,
        reservedUtility: matchedLineup?.utility,
        engagementPosture: 'aggressive',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'lock_crossfire') {
    const focusZone: ZoneId =
      order.targetZone ??
      (teamObs[0]?.objective.bombSite === 'A'
        ? 'SITE_A'
        : teamObs[0]?.objective.bombSite === 'B'
          ? 'SITE_B'
          : commanderObs?.self.zoneId ?? baseSnapshot.assessment.primaryThreatZone ?? 'MID');

    planName = `${team}_Lock_Crossfire`;
    targetSite = inferSiteFromZone(focusZone);
    objectiveSummary = `Locking opposite-angle crossfires around ${focusZone}${notePart}`;

    const spreadPts = getZoneSpreadPositions(mapMeta, focusZone, Math.max(2, aliveObs.length));
    aliveObs.forEach((obs, idx) => {
      assignments.push({
        agentId: obs.self.id,
        role: targetSite === 'A' ? 'anchor_a' : targetSite === 'B' ? 'anchor_b' : 'mid_control',
        targetZone: focusZone,
        targetPos: cloneVec3(spreadPts[idx % spreadPts.length]!),
        taskLabel: `Lock Crossfire (${idx % 2 === 0 ? 'Right' : 'Left'} Angle · ${focusZone})`,
        tacticalDirective: 'hold_and_bait',
        directiveSide: idx % 2 === 0 ? 1 : -1,
        engagementPosture: 'preserve_life',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'collapse_pinch') {
    const focusZone: ZoneId =
      order.targetZone ??
      baseSnapshot.assessment.primaryThreatZone ??
      (teamObs[0]?.objective.bombSite === 'A'
        ? 'SITE_A'
        : teamObs[0]?.objective.bombSite === 'B'
          ? 'SITE_B'
          : commanderObs?.self.zoneId ?? 'MID');
    const neighbors = getNeighborZones(mapMeta, focusZone);
    const pinchZones: ZoneId[] = [focusZone, ...neighbors.slice(0, 2)];

    planName = `${team}_Collapse_Pinch`;
    targetSite = inferSiteFromZone(focusZone);
    objectiveSummary = `Multi-lane collapse pinch onto ${focusZone}${notePart}`;

    const spreadPts = getZoneSpreadPositions(mapMeta, focusZone, Math.max(2, aliveObs.length));
    aliveObs.forEach((obs, idx) => {
      const zone = pinchZones[idx % pinchZones.length]!;
      const targetPos =
        zone === focusZone
          ? cloneVec3(spreadPts[idx % spreadPts.length]!)
          : findZoneCenter(mapMeta, zone);
      assignments.push({
        agentId: obs.self.id,
        role: idx === 0 ? 'entry' : idx % 2 === 1 ? 'support' : 'lurk',
        targetZone: zone,
        targetPos,
        taskLabel: `Collapse Pinch -> ${focusZone} via ${zone}`,
        tacticalDirective: idx % 2 === 0 ? 'contact_explode' : 'trade_follow',
        directiveSide: idx % 2 === 0 ? 1 : -1,
        engagementPosture: 'aggressive',
      });
    });
    addDeadStandbys();
  } else if (order.kind === 'space_create_push') {
    const focusZone: ZoneId =
      order.targetZone ??
      (baseSnapshot.plan.targetSite === 'A'
        ? 'SITE_A'
        : baseSnapshot.plan.targetSite === 'B'
          ? 'SITE_B'
          : commanderObs?.self.zoneId ?? 'MID');

    planName = `${team}_Space_Create_Push`;
    targetSite = inferSiteFromZone(focusZone);
    objectiveSummary = `Aggressive space-creation push through ${focusZone} with instant refrag follow${notePart}`;

    const spreadPts = getZoneSpreadPositions(mapMeta, focusZone, Math.max(2, aliveObs.length));
    aliveObs.forEach((obs, idx) => {
      const isEntry = idx % 2 === 0;
      assignments.push({
        agentId: obs.self.id,
        role: obs.self.hasBomb ? 'carrier' : isEntry ? 'entry' : 'support',
        targetZone: focusZone,
        targetPos: cloneVec3(spreadPts[idx % spreadPts.length]!),
        taskLabel: isEntry
          ? `Space-Create Wide Swing (${focusZone})`
          : `Trade-Follow Refrag (${focusZone})`,
        tacticalDirective: isEntry ? 'space_create_wide' : 'trade_follow',
        directiveSide: isEntry ? 1 : -1,
        engagementPosture: 'aggressive',
      });
    });
    addDeadStandbys();
  } else {
    // default_probe (or fallback)
    const probeZones: ZoneId[] =
      team === 'CT'
        ? ['A_LONG', 'A_SHORT', 'CT_MID', 'SITE_B', 'B_TUNNEL']
        : ['A_DOORS', 'A_SHORT', 'MID', 'B_TUNNEL', 'T_MID'];

    planName = team === 'CT' ? 'CT_Default_212' : 'T_Default_Control';
    targetSite = null;
    objectiveSummary = `Disciplined 3-lane default map control & info probe${notePart}`;

    aliveObs.forEach((obs, idx) => {
      const zone = probeZones[idx % probeZones.length]!;
      const role: TacticalRole = obs.self.hasBomb
        ? 'carrier'
        : zone === 'MID' || zone === 'CT_MID' || zone === 'T_MID'
          ? 'mid_control'
          : zone === 'SITE_B' || zone === 'B_TUNNEL'
            ? team === 'CT'
              ? 'anchor_b'
              : 'lurk'
            : team === 'CT'
              ? 'anchor_a'
              : 'entry';

      assignments.push({
        agentId: obs.self.id,
        role,
        targetZone: zone,
        targetPos: findZoneCenter(mapMeta, zone),
        taskLabel: `Default Probe (${zone})`,
        tacticalDirective: 'default_probe',
        engagementPosture: 'balanced',
      });
    });
    addDeadStandbys();
  }

  assignments.sort((a, b) => a.agentId - b.agentId);

  const plan: TeamPlan = {
    id: `${team}_HUMAN_${order.kind.toUpperCase()}_${override.issuedAtTick}`,
    name: planName,
    targetSite,
    objectiveSummary,
    selectedAtTick: override.issuedAtTick,
    reason: `Human Commander Order (${orderLabel})${notePart} ${commanderTag}`,
    replanCount: baseSnapshot.plan.replanCount + 1,
    reservations,
    executeSyncReady,
    activeFlashCallouts: (baseSnapshot.plan.activeFlashCallouts ?? []).map((c) => ({
      ...c,
      estimatedPopPos: cloneVec3(c.estimatedPopPos),
    })),
  };

  const snapshot: TeamControllerSnapshot = {
    team,
    profileName: `${baseSnapshot.profileName} · Human IGL`,
    assessment: {
      ...baseSnapshot.assessment,
      tick,
      zoneThreat: { ...baseSnapshot.assessment.zoneThreat },
    },
    plan,
    assignments: assignments.map((a) => ({
      ...a,
      targetPos: cloneVec3(a.targetPos),
    })),
  };

  return { plan, assignments, snapshot };
}

/**
 * Extracts the real-time advisory IGL order (`IglOrderForHuman`) for a Human Squad Member
 * from their team's authoritative `TeamControllerSnapshot`.
 */
export function buildIglOrderForHuman(
  agentId: number,
  team: Team,
  snapshot: TeamControllerSnapshot | undefined,
  activeCommander: ActiveCommanderOverride | null,
  tick: number,
): IglOrderForHuman | null {
  if (!snapshot) return null;
  const assignment = snapshot.assignments.find((a) => a.agentId === agentId);
  if (!assignment) return null;

  const isHumanCommanderSource =
    activeCommander !== null && activeCommander.order.kind !== 'auto_igl';

  return {
    agentId,
    team,
    source: isHumanCommanderSource ? 'human_commander' : 'ai_igl',
    commanderName: isHumanCommanderSource ? activeCommander.commanderName : undefined,
    role: assignment.role,
    targetZone: assignment.targetZone,
    targetPos: cloneVec3(assignment.targetPos),
    taskLabel: assignment.taskLabel,
    tacticalDirective: assignment.tacticalDirective,
    directiveSide: assignment.directiveSide,
    lineupId: assignment.lineupId,
    reservedUtility: assignment.reservedUtility,
    dropUtilityKind: assignment.dropUtilityKind,
    dropToAgentId: assignment.dropToAgentId,
    engagementPosture: assignment.engagementPosture,
    planId: snapshot.plan.id,
    planName: snapshot.plan.name,
    planReason: snapshot.plan.reason,
    objectiveSummary: snapshot.plan.objectiveSummary,
    targetSite: snapshot.plan.targetSite,
    executeSyncReady: snapshot.plan.executeSyncReady,
    updatedAtTick: tick,
  };
}
