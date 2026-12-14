import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SimulationEngine,
  TICK_RATE,
  createSandstoneDualMap,
  type AIStylePresetId,
  type EquipSlot,
  type MapMetadata,
  type Team,
  type TeamStructuredObservation,
  type Vec3,
  type ZoneId,
} from '@sandbox/sim-core';
import {
  BotMatchOrchestrator,
  PRESET_LIST,
  TEAM_PROFILE_PRESETS,
  V0BotController,
  V0TeamController,
  createTeamProfile,
  distanceXZ,
  findBestStartNavNode,
  findNavPath,
} from '../src/index.js';
import { computeCornerSeamPreAim } from '../src/v0/preAim.js';
import { isUtilityTimelyForContact } from '../src/v0/timingModel.js';

function createMockMapMetadata(): MapMetadata {
  return {
    id: 'mock_sandstone',
    name: 'Mock Sandstone Dual',
    bounds: {
      min: { x: -45, y: 0, z: -45 },
      max: { x: 45, y: 12, z: 45 },
    },
    zones: [
      {
        id: 'T_SPAWN',
        label: 'T Spawn',
        min: { x: -12, y: 0, z: 30 },
        max: { x: 12, y: 6, z: 42 },
        center: { x: 0, y: 0, z: 36 },
        neighbors: ['A_DOORS', 'T_MID', 'B_TUNNEL'],
        tacticalPoints: [{ x: 0, y: 0, z: 36 }],
      },
      {
        id: 'CT_SPAWN',
        label: 'CT Spawn',
        min: { x: -12, y: 0, z: -42 },
        max: { x: 12, y: 6, z: -30 },
        center: { x: 0, y: 0, z: -36 },
        neighbors: ['SITE_A', 'CT_MID', 'SITE_B'],
        tacticalPoints: [
          { x: -8, y: 0, z: -34 },
          { x: 0, y: 0, z: -36 },
          { x: 8, y: 0, z: -34 },
        ],
      },
      {
        id: 'T_MID',
        label: 'T Mid',
        min: { x: -8, y: 0, z: 12 },
        max: { x: 8, y: 6, z: 28 },
        center: { x: 0, y: 0, z: 20 },
        neighbors: ['T_SPAWN', 'MID', 'A_DOORS', 'B_TUNNEL'],
        tacticalPoints: [
          { x: -3, y: 0, z: 20 },
          { x: 3, y: 0, z: 20 },
        ],
      },
      {
        id: 'MID',
        label: 'Mid',
        min: { x: -8, y: 0, z: -8 },
        max: { x: 8, y: 6, z: 10 },
        center: { x: 0, y: 0, z: 0 },
        neighbors: ['T_MID', 'CT_MID', 'A_SHORT', 'B_TUNNEL'],
        tacticalPoints: [
          { x: 0, y: 0, z: 0 },
          { x: -4, y: 0, z: 3 },
          { x: 4, y: 0, z: -2 },
        ],
      },
      {
        id: 'CT_MID',
        label: 'CT Mid',
        min: { x: -8, y: 0, z: -28 },
        max: { x: 8, y: 6, z: -10 },
        center: { x: 0, y: 0, z: -20 },
        neighbors: ['MID', 'CT_SPAWN', 'SITE_A', 'SITE_B'],
        tacticalPoints: [
          { x: -6, y: 0, z: -16 },
          { x: 0, y: 0, z: -20 },
          { x: 5, y: 0, z: -18 },
        ],
      },
      {
        id: 'A_DOORS',
        label: 'A Doors',
        min: { x: 16, y: 0, z: 16 },
        max: { x: 34, y: 6, z: 32 },
        center: { x: 26, y: 0, z: 24 },
        neighbors: ['T_SPAWN', 'T_MID', 'A_LONG'],
        tacticalPoints: [
          { x: 26, y: 0, z: 24 },
          { x: 22, y: 0, z: 20 },
        ],
      },
      {
        id: 'A_LONG',
        label: 'A Long',
        min: { x: 22, y: 0, z: -12 },
        max: { x: 38, y: 6, z: 14 },
        center: { x: 30, y: 0, z: 0 },
        neighbors: ['A_DOORS', 'SITE_A'],
        tacticalPoints: [
          { x: 30, y: 0, z: 2 },
          { x: 28, y: 0, z: -8 },
          { x: 32, y: 0, z: 8 },
        ],
      },
      {
        id: 'A_SHORT',
        label: 'A Short',
        min: { x: 10, y: 0, z: -16 },
        max: { x: 20, y: 6, z: 4 },
        center: { x: 15, y: 0, z: -6 },
        neighbors: ['MID', 'SITE_A'],
        tacticalPoints: [
          { x: 15, y: 0, z: -6 },
          { x: 17, y: 0, z: -12 },
        ],
      },
      {
        id: 'SITE_A',
        label: 'Site A',
        min: { x: 18, y: 0, z: -36 },
        max: { x: 36, y: 6, z: -18 },
        center: { x: 28, y: 0, z: -26 },
        neighbors: ['A_LONG', 'A_SHORT', 'CT_MID', 'CT_SPAWN'],
        tacticalPoints: [
          { x: 28, y: 0, z: -26 },
          { x: 24, y: 0, z: -30 },
          { x: 32, y: 0, z: -22 },
          { x: 23, y: 0, z: -22 },
        ],
      },
      {
        id: 'B_TUNNEL',
        label: 'B Tunnel',
        min: { x: -36, y: 0, z: -8 },
        max: { x: -18, y: 6, z: 24 },
        center: { x: -28, y: 0, z: 8 },
        neighbors: ['T_SPAWN', 'T_MID', 'MID', 'SITE_B'],
        tacticalPoints: [
          { x: -28, y: 0, z: 8 },
          { x: -28, y: 0, z: -4 },
          { x: -22, y: 0, z: 12 },
        ],
      },
      {
        id: 'SITE_B',
        label: 'Site B',
        min: { x: -36, y: 0, z: -36 },
        max: { x: -18, y: 6, z: -16 },
        center: { x: -28, y: 0, z: -26 },
        neighbors: ['B_TUNNEL', 'CT_MID', 'CT_SPAWN'],
        tacticalPoints: [
          { x: -28, y: 0, z: -26 },
          { x: -24, y: 0, z: -30 },
          { x: -32, y: 0, z: -22 },
          { x: -23, y: 0, z: -22 },
        ],
      },
    ],
    navNodes: [
      { id: 1, pos: { x: 0, y: 0, z: 36 }, zoneId: 'T_SPAWN', neighbors: [2, 6, 10] },
      { id: 2, pos: { x: 0, y: 0, z: 20 }, zoneId: 'T_MID', neighbors: [1, 3, 6, 10] },
      { id: 3, pos: { x: 0, y: 0, z: 0 }, zoneId: 'MID', neighbors: [2, 4, 8, 10] },
      { id: 4, pos: { x: 0, y: 0, z: -20 }, zoneId: 'CT_MID', neighbors: [3, 5, 9, 11] },
      { id: 5, pos: { x: 0, y: 0, z: -36 }, zoneId: 'CT_SPAWN', neighbors: [4, 9, 11] },
      { id: 6, pos: { x: 26, y: 0, z: 24 }, zoneId: 'A_DOORS', neighbors: [1, 2, 7] },
      { id: 7, pos: { x: 28, y: 0, z: 10 }, zoneId: 'A_LONG', neighbors: [6, 12] },
      { id: 12, pos: { x: 28, y: 0, z: -8 }, zoneId: 'A_LONG', neighbors: [7, 9] },
      { id: 8, pos: { x: 15, y: 0, z: -6 }, zoneId: 'A_SHORT', neighbors: [3, 9] },
      { id: 9, pos: { x: 28, y: 0, z: -26 }, zoneId: 'SITE_A', neighbors: [12, 8, 4, 5], isCover: true },
      { id: 10, pos: { x: -28, y: 0, z: 8 }, zoneId: 'B_TUNNEL', neighbors: [1, 2, 3, 11] },
      { id: 11, pos: { x: -28, y: 0, z: -26 }, zoneId: 'SITE_B', neighbors: [10, 4, 5], isCover: true },
    ],
    bombSites: [
      {
        id: 'A',
        zoneId: 'SITE_A',
        min: { x: 23, y: 0, z: -31 },
        max: { x: 33, y: 4, z: -21 },
        center: { x: 28, y: 0, z: -26 },
      },
      {
        id: 'B',
        zoneId: 'SITE_B',
        min: { x: -33, y: 0, z: -31 },
        max: { x: -23, y: 4, z: -21 },
        center: { x: -28, y: 0, z: -26 },
      },
    ],
    sightlines: [
      {
        fromZone: 'A_LONG',
        toZone: 'SITE_A',
        fromPos: { x: 28, y: 0, z: -4 },
        lookPoint: { x: 28, y: 1.5, z: -24 },
      },
      {
        fromZone: 'SITE_A',
        toZone: 'A_LONG',
        fromPos: { x: 28, y: 0, z: -26 },
        lookPoint: { x: 28, y: 1.5, z: 0 },
      },
      {
        fromZone: 'SITE_B',
        toZone: 'B_TUNNEL',
        fromPos: { x: -28, y: 0, z: -26 },
        lookPoint: { x: -28, y: 1.5, z: 8 },
      },
    ],
    lineups: [
      {
        id: 'mock_t_b_smoke',
        name: 'Mock B Doors Smoke',
        side: 'T',
        utility: 'smoke',
        standPos: { x: -28, y: 0, z: -4 },
        aimYaw: -Math.PI / 2,
        aimPitch: 0.2,
        targetZone: 'SITE_B',
        targetPos: { x: -16, y: 0, z: -16 },
        purpose: 'isolate_choke',
        executeGroup: 'T_Execute_B',
      },
      {
        id: 'mock_t_b_flash',
        name: 'Mock B Entry Pop-Flash',
        side: 'T',
        utility: 'flash',
        standPos: { x: -26, y: 0, z: -2 },
        aimYaw: 0,
        aimPitch: 0.4,
        targetZone: 'SITE_B',
        targetPos: { x: -28, y: 2, z: -24 },
        purpose: 'pop_flash',
        executeGroup: 'T_Execute_B',
      },
    ],
  };
}

interface ObsBuilderOverrides {
  id: number;
  team: Team;
  tick?: number;
  simTime?: number;
  round?: number;
  phase?: TeamStructuredObservation['phase'];
  gameMode?: 'tdm' | 'bomb_defusal';
  roundTimeRemaining?: number;
  pos?: Vec3;
  vel?: Vec3;
  speed2D?: number;
  counterStrafeReady?: boolean;
  yaw?: number;
  pitch?: number;
  walking?: boolean;
  zoneId?: ZoneId;
  alive?: boolean;
  hp?: number;
  hasBomb?: boolean;
  hasDefuseKit?: boolean;
  activeSlot?: EquipSlot;
  activeWeapon?: 'ak47' | 'm4a1' | 'awp' | 'usp' | 'knife' | 'smoke' | 'flash' | 'molotov' | 'he';
  scopeLevel?: 0 | 1 | 2;
  ammo?: number;
  reserve?: number;
  reloading?: boolean;
  aliveCounts?: { CT: number; T: number };
  smokes?: number;
  flashes?: number;
  molotovs?: number;
  hes?: number;
  visibleEnemies?: TeamStructuredObservation['visibleEnemies'];
  teammates?: TeamStructuredObservation['teammates'];
  heardSounds?: TeamStructuredObservation['heardSounds'];
  teamIntel?: TeamStructuredObservation['teamIntel'];
  visibleSmokes?: TeamStructuredObservation['visibleSmokes'];
  visibleFires?: TeamStructuredObservation['visibleFires'];
  visibleDroppedUtilities?: TeamStructuredObservation['visibleDroppedUtilities'];
  objective?: Partial<TeamStructuredObservation['objective']>;
  damageIndicator?: TeamStructuredObservation['damageIndicator'];
  localRayDistances?: number[];
  inSmoke?: boolean;
}

function makeObservation(o: ObsBuilderOverrides): TeamStructuredObservation {
  const tick = o.tick ?? 64;
  const simTime = o.simTime ?? tick / TICK_RATE;
  const vel = o.vel ?? { x: 0, y: 0, z: 0 };
  const speed2D = o.speed2D ?? Math.hypot(vel.x, vel.z);

  return {
    accessMode: 'team_structured',
    tick,
    simTime,
    gameMode: o.gameMode ?? 'bomb_defusal',
    phase: o.phase ?? 'live',
    round: o.round ?? 1,
    roundTimeRemaining: o.roundTimeRemaining ?? 95,
    score: { CT: 0, T: 0 },
    ...(o.aliveCounts ? { aliveCounts: o.aliveCounts } : {}),
    self: {
      id: o.id,
      name: `${o.team}_${o.id}`,
      team: o.team,
      alive: o.alive ?? true,
      pos: o.pos ?? (o.team === 'CT' ? { x: 0, y: 0, z: -36 } : { x: 0, y: 0, z: 36 }),
      vel,
      speed2D,
      counterStrafeReady: o.counterStrafeReady ?? speed2D < 0.5,
      yaw: o.yaw ?? 0,
      pitch: o.pitch ?? 0,
      crouched: false,
      walking: o.walking ?? false,
      grounded: true,
      hp: o.alive === false ? 0 : (o.hp ?? 100),
      armor: 100,
      activeSlot: o.activeSlot ?? 1,
      activeWeapon: o.activeWeapon ?? (o.team === 'CT' ? 'm4a1' : 'ak47'),
      scopeLevel: o.scopeLevel ?? 0,
      ammo: o.ammo ?? 30,
      reserve: o.reserve ?? 90,
      reloading: o.reloading ?? false,
      reloadLeft: o.reloading ? 1.5 : 0,
      smokes: o.smokes ?? 1,
      flashes: o.flashes ?? 1,
      molotovs: o.molotovs ?? 0,
      hes: o.hes ?? 0,
      flashBlindness: 0,
      inSmoke: o.inSmoke ?? false,
      hasBomb: o.hasBomb ?? false,
      hasDefuseKit: o.hasDefuseKit ?? false,
      spreadCurrent: 0.01,
      zoneId: o.zoneId ?? (o.team === 'CT' ? 'CT_SPAWN' : 'T_SPAWN'),
    },
    visibleEnemies: o.visibleEnemies ?? [],
    teammates: o.teammates ?? [],
    heardSounds: o.heardSounds ?? [],
    teamIntel: o.teamIntel ?? [],
    visibleSmokes: o.visibleSmokes ?? [],
    visibleFires: o.visibleFires ?? [],
    visibleDroppedUtilities: o.visibleDroppedUtilities ?? [],
    objective: {
      bombStatus: 'carried',
      bombSite: null,
      knownBombPos: null,
      plantProgress: 0,
      defuseProgress: 0,
      fuseRemaining: null,
      ...(o.objective ?? {}),
    },
    radarBlips: [],
    damageIndicator: o.damageIndicator ?? {
      active: false,
      relativeBearing: 0,
      intensity: 0,
    },
    localRayDistances: o.localRayDistances ?? Array.from({ length: 16 }, () => 12),
  };
}

describe('Part A: Bulletproof Zero-Stuck A* Navigation', () => {
  it('finds valid paths, preserves ramp elevation waypoints, and rejects wall-occluded start nodes', () => {
    const mapMeta = createMockMapMetadata();

    const pathToA = findNavPath(mapMeta, { x: 0, y: 0, z: 36 }, { x: 28, y: 0, z: -26 });
    assert.ok(pathToA.length >= 2);
    assert.ok(distanceXZ(pathToA[pathToA.length - 1], { x: 28, y: 0, z: -26 }) < 0.01);

    const straightA = findNavPath(mapMeta, { x: 28, y: 0, z: 10 }, { x: 28, y: 0, z: -26 });
    assert.equal(straightA.length, 1);
    assert.deepEqual(straightA[0], { x: 28, y: 0, z: -26 });

    // Ray-validated start node selection: node 100 is 2m ahead BEHIND a 0.8m wall; node 101 is 3.5m left in open space!
    const wallMap: MapMetadata = {
      ...mapMeta,
      navNodes: [
        { id: 100, pos: { x: 0, y: 0, z: -2.0 }, zoneId: 'CT_SPAWN', neighbors: [101] },
        { id: 101, pos: { x: -3.5, y: 0, z: 0 }, zoneId: 'CT_SPAWN', neighbors: [100] },
      ],
    };
    const rays = Array.from({ length: 16 }, () => 10);
    rays[0] = 0.8; // solid wall directly ahead (-Z) blocking node 100!
    const picked = findBestStartNavNode(wallMap, { x: 0, y: 0, z: 0 }, 0, rays);
    assert.equal(picked?.id, 101, 'Must penalize wall-occluded closer node (+100m) and choose unobstructed node 101');

    // Ramp preservation: p0 at y=0 -> p1 at y=1.4 must NOT be pruned even if bot is offset forward!
    const rampMap: MapMetadata = {
      ...mapMeta,
      navNodes: [
        { id: 200, pos: { x: 0, y: 0, z: 0 }, zoneId: 'CT_SPAWN', neighbors: [201] },
        { id: 201, pos: { x: 0, y: 1.4, z: -4 }, zoneId: 'SITE_B', neighbors: [200, 202] },
        { id: 202, pos: { x: 0, y: 1.4, z: -10 }, zoneId: 'SITE_B', neighbors: [201] },
      ],
    };
    const rampPath = findNavPath(rampMap, { x: 1.0, y: 0, z: -0.5 }, { x: 0, y: 1.4, z: -10 });
    assert.ok(
      rampPath.length >= 2 && distanceXZ(rampPath[0], { x: 0, y: 0, z: 0 }) < 0.01,
      'Must keep ramp entry waypoint p0 instead of cutting diagonally into ramp side',
    );
  });

  it('runs 720+ ticks across multiple seeds on real sandstone_dual with SimulationEngine + BotMatchOrchestrator and ZERO stuck bots', () => {
    const ACTIVE_NAV_BEHAVIORS = new Set([
      'navigate_objective',
      'move_to_defuse',
      'space_create_wide',
      'trade_follow',
      'cautious_advance',
      'refrag_swing',
      'recover_bomb',
    ]);

    const windowTicks = Math.round(2.5 * TICK_RATE); // 160 ticks = 2.5s
    const stuckViolations: string[] = [];

    for (const seed of [20260401, 20261213]) {
      const engine = new SimulationEngine({
        seed,
        mode: 'bomb_defusal',
        mapId: 'sandstone_dual',
        teamSize: 5,
        recordReplay: false,
      });
      const orch = new BotMatchOrchestrator({
        mapMeta: engine.mapMeta,
        ctProfile: createTeamProfile(seed === 20260401 ? 'structured' : 'strategic', 'CT'),
        tProfile: createTeamProfile(seed === 20260401 ? 'adaptive' : 'skilled', 'T'),
        seed,
      });

      const navHistory = new Map<number, Array<{ tick: number; pos: Vec3 }>>();
      const prevTargetPos = new Map<number, Vec3>();

      for (let t = 0; t < 720; t++) {
        const obsMap = new Map<number, TeamStructuredObservation>();
        const ids = engine.getAgentIds();
        for (const id of ids) {
          obsMap.set(id, engine.getTeamStructuredObservation(id));
        }

        const out = orch.stepBots(obsMap);
        engine.step(out.actions, out.traces);

        for (const id of ids) {
          const obs = obsMap.get(id)!;
          const tr = out.traces[id];
          if (!obs.self.alive || obs.phase !== 'live' || !tr) {
            navHistory.delete(id);
            prevTargetPos.delete(id);
            continue;
          }
          if (tr.targetPos) {
            const prevTgt = prevTargetPos.get(id);
            if (prevTgt && distanceXZ(prevTgt, tr.targetPos) > 6.0) {
              // Real IGL mid-round rotation / pivot: reset displacement window so reversing direction isn't flagged as stuck
              navHistory.delete(id);
            }
            prevTargetPos.set(id, { ...tr.targetPos });
          }
          const distToTarget = tr.targetPos ? distanceXZ(obs.self.pos, tr.targetPos) : 0;
          if (ACTIVE_NAV_BEHAVIORS.has(tr.activeBehavior) && distToTarget > 2.5) {
            let hist = navHistory.get(id);
            if (!hist) {
              hist = [];
              navHistory.set(id, hist);
            }
            hist.push({ tick: obs.tick, pos: { ...obs.self.pos } });
            while (hist.length > 2 && obs.tick - hist[0].tick > windowTicks + 4) {
              hist.shift();
            }
            if (hist.length > 1 && obs.tick - hist[0].tick >= windowTicks) {
              const disp = distanceXZ(obs.self.pos, hist[0].pos);
              if (disp < 0.45) {
                stuckViolations.push(
                  `[seed=${seed}] Agent #${id} (${obs.self.team}) stuck at (${obs.self.pos.x.toFixed(1)},${obs.self.pos.y.toFixed(1)},${obs.self.pos.z.toFixed(1)}) zone=${obs.self.zoneId} disp=${disp.toFixed(2)}m over 2.5s behavior=${tr.activeBehavior}`,
                );
              }
            }
          } else {
            navHistory.delete(id);
          }
        }
      }
    }

    assert.equal(
      stuckViolations.length,
      0,
      `Expected ZERO stuck bots across 1440 ticks on sandstone_dual:\n${stuckViolations.slice(0, 5).join('\n')}`,
    );
  });
});

describe('AI Style Presets', () => {
  it('defines all 7 decoupled profiles with expected parameter distinctions', () => {
    const expectedIds: AIStylePresetId[] = [
      'random',
      'casual',
      'skilled',
      'mechanical',
      'strategic',
      'structured',
      'adaptive',
    ];
    for (const id of expectedIds) {
      assert.ok(TEAM_PROFILE_PRESETS[id], `Missing preset ${id}`);
      assert.equal(TEAM_PROFILE_PRESETS[id].presetId, id);
    }
    assert.equal(PRESET_LIST.length, 7);
    assert.ok(TEAM_PROFILE_PRESETS.mechanical.individual.aimSkill > TEAM_PROFILE_PRESETS.strategic.individual.aimSkill);
    assert.ok(TEAM_PROFILE_PRESETS.strategic.team.coordination > TEAM_PROFILE_PRESETS.mechanical.team.coordination);
    assert.ok(TEAM_PROFILE_PRESETS.structured.team.coordination > TEAM_PROFILE_PRESETS.random.team.coordination);
    assert.ok(TEAM_PROFILE_PRESETS.structured.decision.randomness < TEAM_PROFILE_PRESETS.random.decision.randomness);
    assert.ok(TEAM_PROFILE_PRESETS.adaptive.decision.flexibility > TEAM_PROFILE_PRESETS.structured.decision.flexibility);
  });
});

describe('Part B: Commander-Driven Brain, SitePresenceEstimator, Time Budget & Endgame', () => {
  it('produces identical actions and traces across runs with same seed and zero Math.random/Date.now calls', () => {
    const mapMeta = createMockMapMetadata();
    const ctProfile = createTeamProfile('structured', 'CT');
    const tProfile = createTeamProfile('adaptive', 'T');

    const runOnce = () => {
      const orch = new BotMatchOrchestrator({ mapMeta, ctProfile, tProfile, seed: 424242 });
      const results = [];
      for (let step = 0; step < 5; step++) {
        const tick = 64 + step * 16;
        const obsMap = new Map<number, TeamStructuredObservation>([
          [1, makeObservation({ id: 1, team: 'CT', tick, pos: { x: 28, y: 0, z: -26 }, zoneId: 'SITE_A' })],
          [2, makeObservation({ id: 2, team: 'CT', tick, pos: { x: -28, y: 0, z: -26 }, zoneId: 'SITE_B' })],
          [6, makeObservation({ id: 6, team: 'T', tick, pos: { x: 28, y: 0, z: -4 }, zoneId: 'A_LONG', hasBomb: true })],
          [7, makeObservation({ id: 7, team: 'T', tick, pos: { x: -28, y: 0, z: 8 }, zoneId: 'B_TUNNEL' })],
        ]);
        results.push(orch.stepBots(obsMap));
      }
      return results;
    };

    const origRandom = Math.random;
    const origNow = Date.now;
    Math.random = () => {
      throw new Error('Math.random() is strictly forbidden');
    };
    Date.now = () => {
      throw new Error('Date.now() is strictly forbidden');
    };
    try {
      assert.deepStrictEqual(runOnce(), runOnce());
    } finally {
      Math.random = origRandom;
      Date.now = origNow;
    }
  });

  it('fuses 4-channel SitePresenceEstimator cues (visual + footsteps + gunshots + utility) and T IGL pivots to weak Site B', () => {
    const mapMeta = createMockMapMetadata();
    const tCtrl = new V0TeamController(
      'T',
      createTeamProfile('strategic', 'T', {
        team: { ...TEAM_PROFILE_PRESETS.strategic.team, informationSharing: 1.0, communicationDelayMs: 0 },
      }),
      mapMeta,
      505,
    );

    // Force opening T_Default_Control at t = 0.2s
    const initObs = [
      makeObservation({ id: 6, team: 'T', tick: 12, simTime: 0.2, zoneId: 'A_DOORS', pos: { x: 26, y: 0, z: 24 }, hasBomb: true }),
      makeObservation({ id: 7, team: 'T', tick: 12, simTime: 0.2, zoneId: 'T_MID', pos: { x: 0, y: 0, z: 20 } }),
      makeObservation({ id: 8, team: 'T', tick: 12, simTime: 0.2, zoneId: 'B_TUNNEL', pos: { x: -28, y: 0, z: 8 } }),
      makeObservation({ id: 9, team: 'T', tick: 12, simTime: 0.2, zoneId: 'T_MID', pos: { x: 3, y: 0, z: 20 } }),
      makeObservation({ id: 10, team: 'T', tick: 12, simTime: 0.2, zoneId: 'MID', pos: { x: 0, y: 0, z: 0 } }),
    ];
    tCtrl.updatePlan(initObs);

    // Feed 4 distinct legal cue channels on Site A (visual + 2 footstep clusters + gunshot + hostile smoke) while B is quiet!
    const multiCueObs = [
      makeObservation({
        id: 6,
        team: 'T',
        tick: 400,
        simTime: 6.25,
        zoneId: 'A_LONG',
        pos: { x: 28, y: 0, z: 8 },
        hasBomb: true,
        visibleEnemies: [
          {
            id: 1,
            pos: { x: 28, y: 0, z: -24 },
            vel: { x: 0, y: 0, z: 0 },
            distance: 32,
            relativeBearing: 0,
            crouched: false,
            weapon: 'm4a1',
            headVisible: true,
            bodyVisible: true,
            zoneId: 'SITE_A',
          },
        ],
        heardSounds: [
          { id: 1, tick: 396, ageSeconds: 0.1, kind: 'footstep', relativeBearing: 0, estimatedDistance: 16, estimatedPos: { x: 32, y: 0, z: -18 }, intensity: 0.7 },
          { id: 2, tick: 397, ageSeconds: 0.1, kind: 'footstep', relativeBearing: 0, estimatedDistance: 18, estimatedPos: { x: 20, y: 0, z: -14 }, intensity: 0.7 },
          { id: 3, tick: 398, ageSeconds: 0.1, kind: 'gunshot', relativeBearing: 0, estimatedDistance: 20, estimatedPos: { x: 16, y: 0, z: -8 }, intensity: 0.9 },
        ],
        visibleSmokes: [{ id: 10, pos: { x: 28, y: 0, z: -4 }, radius: 3.6 }],
      }),
      makeObservation({ id: 7, team: 'T', tick: 400, simTime: 6.25, zoneId: 'T_MID', pos: { x: 0, y: 0, z: 20 } }),
      makeObservation({ id: 8, team: 'T', tick: 400, simTime: 6.25, zoneId: 'B_TUNNEL', pos: { x: -28, y: 0, z: 8 } }),
      makeObservation({ id: 9, team: 'T', tick: 400, simTime: 6.25, zoneId: 'T_MID', pos: { x: 3, y: 0, z: 20 } }),
      makeObservation({ id: 10, team: 'T', tick: 400, simTime: 6.25, zoneId: 'MID', pos: { x: 0, y: 0, z: 0 } }),
    ];

    const assess = tCtrl.evaluateSituation(multiCueObs);
    const est = tCtrl.getSitePresence();
    assert.ok(est.estA >= 2.2, `Expected multi-cue estA >= 2.2, got ${est.estA}`);
    assert.ok(est.estB < 0.3, `Expected quiet estB < 0.3, got ${est.estB}`);
    assert.ok(est.estA + est.estMid + est.estB <= assess.estimatedAliveEnemies + 0.05, 'Must conserve total estimated alive enemies');
    assert.match(assess.bombStatusSummary, /Est\[A:\d+\.\d M:\d+\.\d B:\d+\.\d\]/);

    // T IGL should commit away from stacked A onto weak Site B!
    let targetedB = false;
    for (let s = 0; s < 5; s++) {
      const p = tCtrl.updatePlan(
        multiCueObs.map((o) => ({ ...o, tick: 400 + s * 80, simTime: 6.25 + s * 1.25 })),
      );
      if (p.targetSite === 'B') {
        targetedB = true;
        break;
      }
    }
    assert.equal(targetedB, true, 'T IGL must commit to weak Site B when 4-channel SitePresenceEstimator detects stacked A');
  });

  it('enforces strict Time-Budget awareness: T emergency plant crunch & CT stick-defuse crunch', () => {
    const mapMeta = createMockMapMetadata();

    // 1. T Emergency Plant Crunch: 14s remaining, carrier close to Site B -> immediately commits Site B & aggressive!
    const tCtrl = new V0TeamController('T', createTeamProfile('structured', 'T'), mapMeta, 111);
    const tCrunchObs = [
      makeObservation({ id: 6, team: 'T', tick: 10, simTime: 0.2, roundTimeRemaining: 100, pos: { x: -24, y: 0, z: 8 }, zoneId: 'B_TUNNEL', hasBomb: true }),
      makeObservation({ id: 7, team: 'T', tick: 10, simTime: 0.2, roundTimeRemaining: 100, pos: { x: -20, y: 0, z: 10 }, zoneId: 'B_TUNNEL' }),
    ];
    tCtrl.updatePlan(tCrunchObs);

    const tLowClock = tCrunchObs.map((o) => ({ ...o, tick: 600, simTime: 10.0, roundTimeRemaining: 14.0 }));
    const tPlan = tCtrl.updatePlan(tLowClock);
    const tRoles = tCtrl.assignRoles(tLowClock);
    assert.equal(tPlan.name, 'T_Execute_B');
    assert.equal(tPlan.targetSite, 'B');
    assert.equal(tPlan.executeSyncReady, true);
    assert.match(tPlan.reason, /Emergency plant crunch/i);
    assert.ok(tRoles.every((r) => r.engagementPosture === 'aggressive'));

    // 2. CT Stick-Defuse Crunch: 11s fuse, no kit (10s defuse) -> skips staging immediately, defuser sticks, team aggressive!
    const ctCtrl = new V0TeamController('CT', createTeamProfile('structured', 'CT'), mapMeta, 222);
    const plantedA = {
      bombStatus: 'planted' as const,
      bombSite: 'A' as const,
      knownBombPos: { x: 28, y: 0, z: -26 },
      plantProgress: 1,
      defuseProgress: 0,
      fuseRemaining: 11.0,
    };
    const ctCrunchObs = [
      makeObservation({ id: 1, team: 'CT', tick: 300, simTime: 5.0, pos: { x: 24, y: 0, z: -26 }, zoneId: 'SITE_A', hasDefuseKit: false, objective: plantedA }),
      makeObservation({ id: 2, team: 'CT', tick: 300, simTime: 5.0, pos: { x: 18, y: 0, z: -20 }, zoneId: 'SITE_A', hasDefuseKit: false, objective: plantedA }),
    ];
    const ctPlan = ctCtrl.updatePlan(ctCrunchObs);
    const ctRoles = ctCtrl.assignRoles(ctCrunchObs);
    assert.equal(ctPlan.name, 'CT_Retake_Execute', 'Fuse <= 22s must skip CT_Retake_Stage immediately');
    assert.equal(ctRoles.find((r) => r.role === 'defuser')?.agentId, 1);
    assert.equal(ctRoles.find((r) => r.agentId === 2)?.engagementPosture, 'aggressive');
  });

  it('issues space_create_wide + opposite trade_follow, lineup_execute barrier sync, and reassigns UtilityReservation on utility_spent', () => {
    const mapMeta = createMockMapMetadata();
    const tCtrl = new V0TeamController('T', createTeamProfile('structured', 'T'), mapMeta, 808);

    // Trigger T_Execute_B via emergency commit with 4 Ts holding smokes & flashes!
    const makeTExecObs = (tick: number, simTime: number, p6: Vec3, p7: Vec3, p8: Vec3, p9: Vec3, s7 = 1, s8 = 1) => [
      makeObservation({ id: 6, team: 'T', tick, simTime, roundTimeRemaining: 45, pos: p6, zoneId: 'B_TUNNEL', hasBomb: true, smokes: 0, flashes: 0 }),
      makeObservation({ id: 7, team: 'T', tick, simTime, roundTimeRemaining: 45, pos: p7, zoneId: 'B_TUNNEL', smokes: s7, flashes: 1 }),
      makeObservation({ id: 8, team: 'T', tick, simTime, roundTimeRemaining: 45, pos: p8, zoneId: 'B_TUNNEL', smokes: s8, flashes: 1 }),
      makeObservation({ id: 9, team: 'T', tick, simTime, roundTimeRemaining: 45, pos: p9, zoneId: 'B_TUNNEL', smokes: 1, flashes: 1 }),
    ];

    const far = { x: -24, y: 0, z: 12 };
    const obs0 = makeTExecObs(10, 0.2, far, far, far, far);
    tCtrl.updatePlan(obs0);
    // Force mandatory commit to Site B by seeding high A presence + clock <= 50s
    const obsCommit = makeTExecObs(80, 1.3, far, far, far, far);
    obsCommit[0].visibleEnemies = [
      { id: 1, pos: { x: 28, y: 0, z: -26 }, vel: { x: 0, y: 0, z: 0 }, distance: 35, relativeBearing: 0, crouched: false, weapon: 'm4a1', headVisible: true, bodyVisible: true, zoneId: 'SITE_A' },
    ];
    tCtrl.updatePlan(obsCommit);
    const roles1 = tCtrl.assignRoles(obsCommit);
    const snap1 = tCtrl.getSnapshot();

    // Verify space_create_wide paired with opposite-side trade_follow!
    const spaceCreator = roles1.find((r) => r.tacticalDirective === 'space_create_wide');
    const tradeFollower = roles1.find((r) => r.tacticalDirective === 'trade_follow');
    if (spaceCreator && tradeFollower) {
      assert.equal(spaceCreator.directiveSide, -(tradeFollower.directiveSide ?? 0));
    }

    // Verify UtilityReservation exists for smoke & reassigns cleanly when assigned thrower spends it in emergency elsewhere!
    const smokeRes = snap1.plan.reservations?.find((r) => r.utility === 'smoke' && r.assignedAgentId !== null);
    assert.ok(smokeRes && smokeRes.assignedAgentId !== null, 'Expected a smoke UtilityReservation assigned to an alive T');
    const origAssignee = smokeRes!.assignedAgentId!;

    tCtrl.updateMemory(
      [
        {
          tick: 85,
          simTime: 1.4,
          agentId: origAssignee,
          kind: 'utility_spent',
          utilityKind: 'smoke',
          zoneId: 'MID', // emergency improvisation elsewhere (not SITE_B targetZone!)
          reason: 'freehand_emergency',
          confidence: 1.0,
        },
      ],
      85,
      1.4,
    );

    const obsAfterSpend = makeTExecObs(
      90,
      1.5,
      far,
      far,
      far,
      far,
      origAssignee === 7 ? 0 : 1,
      origAssignee === 8 ? 0 : 1,
    );
    tCtrl.assignRoles(obsAfterSpend);
    const snap2 = tCtrl.getSnapshot();
    const updatedRes = snap2.plan.reservations?.find((r) => r.lineupId === smokeRes!.lineupId);
    assert.ok(updatedRes, 'Smoke reservation should still exist');
    assert.notEqual(
      updatedRes!.assignedAgentId,
      origAssignee,
      'IGL must reassign unfulfilled smoke reservation to another alive teammate after emergency spend',
    );
    assert.ok(updatedRes!.assignedAgentId !== null, 'Reassigned smoke reservation should bind to another teammate holding smoke');
  });

  it('executes T Post-Plant 3v1 Man-Advantage Endgame Protocol: LockCrossfire -> Sync_Collapse', () => {
    const mapMeta = createMockMapMetadata();
    const tCtrl = new V0TeamController(
      'T',
      createTeamProfile('structured', 'T', {
        team: { ...TEAM_PROFILE_PRESETS.structured.team, informationSharing: 1.0, communicationDelayMs: 0 },
      }),
      mapMeta,
      606,
    );

    // 4 of 5 CTs already eliminated in this 5v5 round -> 3 alive Ts vs 1 remaining CT!
    tCtrl.recordEnemyEliminated(1);
    tCtrl.recordEnemyEliminated(2);
    tCtrl.recordEnemyEliminated(3);
    tCtrl.recordEnemyEliminated(4);

    const plantedA = {
      bombStatus: 'planted' as const,
      bombSite: 'A' as const,
      knownBombPos: { x: 28, y: 0, z: -26 },
      plantProgress: 1,
      defuseProgress: 0,
      fuseRemaining: 28,
    };

    const makeThreeAliveT = (
      tick: number,
      simTime: number,
      spotOn6: TeamStructuredObservation['visibleEnemies'] = [],
    ) => [
      makeObservation({ id: 6, team: 'T', tick, simTime, pos: { x: 28, y: 0, z: -24 }, zoneId: 'SITE_A', objective: plantedA, visibleEnemies: spotOn6 }),
      makeObservation({ id: 7, team: 'T', tick, simTime, pos: { x: 24, y: 0, z: -30 }, zoneId: 'SITE_A', objective: plantedA }),
      makeObservation({ id: 8, team: 'T', tick, simTime, pos: { x: -28, y: 0, z: 8 }, zoneId: 'B_TUNNEL', objective: plantedA }),
      makeObservation({ id: 9, team: 'T', tick, simTime, alive: false, pos: { x: 0, y: 0, z: 0 }, zoneId: 'MID', objective: plantedA }),
      makeObservation({ id: 10, team: 'T', tick, simTime, alive: false, pos: { x: 0, y: 0, z: 0 }, zoneId: 'MID', objective: plantedA }),
    ];

    // Step 1: Lone CT is NOT yet located -> ALL 3 Ts enter T_Advantage_LockCrossfire with tight <=12m crossfire & hold_and_bait!
    const obsLock = makeThreeAliveT(200, 3.2, []);
    const lockPlan = tCtrl.updatePlan(obsLock);
    const lockRoles = tCtrl.assignRoles(obsLock).filter((r) => [6, 7, 8].includes(r.agentId));

    assert.equal(lockPlan.name, 'T_Advantage_LockCrossfire');
    assert.equal(lockRoles.length, 3);
    for (const r of lockRoles) {
      assert.equal(r.tacticalDirective, 'hold_and_bait');
      assert.equal(r.engagementPosture, 'preserve_life');
      assert.equal(r.targetZone, 'SITE_A', 'Must pull distant B_TUNNEL teammate #8 into tight Site A crossfire!');
    }
    for (let i = 0; i < lockRoles.length; i++) {
      for (let j = i + 1; j < lockRoles.length; j++) {
        assert.ok(
          distanceXZ(lockRoles[i].targetPos, lockRoles[j].targetPos) <= 12.5,
          'All LockCrossfire teammates must be mutually tradeable within <=12m',
        );
      }
    }

    // Step 2: The instant T #6 spots the lone CT (#5) at A_LONG -> ALL 3 Ts switch simultaneously to T_Advantage_Sync_Collapse!
    const loneCtPos = { x: 28, y: 0, z: -6 };
    const obsCollapse = makeThreeAliveT(240, 3.8, [
      {
        id: 5,
        pos: loneCtPos,
        vel: { x: 0, y: 0, z: -2 },
        distance: 18,
        relativeBearing: 0,
        crouched: false,
        weapon: 'm4a1',
        headVisible: true,
        bodyVisible: true,
        zoneId: 'A_LONG',
      },
    ]);
    const collapsePlan = tCtrl.updatePlan(obsCollapse);
    const collapseRoles = tCtrl.assignRoles(obsCollapse).filter((r) => [6, 7, 8].includes(r.agentId));

    assert.equal(collapsePlan.name, 'T_Advantage_Sync_Collapse');
    assert.equal(collapseRoles.length, 3);
    for (const r of collapseRoles) {
      assert.equal(r.engagementPosture, 'aggressive');
      assert.equal(r.targetZone, 'A_LONG');
      assert.ok(
        distanceXZ(r.targetPos, loneCtPos) <= 6.0,
        `All 3 Ts must collapse synchronously onto lone CT (got dist ${distanceXZ(r.targetPos, loneCtPos).toFixed(1)}m)`,
      );
    }
  });

  it('maintains Dead-IGL continuity and distinguishes Soft vs Hard Rotate', () => {
    const mapMeta = createMockMapMetadata();
    const orch = new BotMatchOrchestrator({
      mapMeta,
      ctProfile: createTeamProfile('strategic', 'CT', {
        team: { ...TEAM_PROFILE_PRESETS.strategic.team, informationSharing: 1.0, communicationDelayMs: 0 },
      }),
      tProfile: createTeamProfile('skilled', 'T'),
      seed: 707,
    });

    const makeCtFive = (tick: number, simTime: number, deadIds: number[]) => {
      const m = new Map<number, TeamStructuredObservation>();
      for (const id of [1, 2, 3, 4, 5]) {
        m.set(
          id,
          makeObservation({
            id,
            team: 'CT',
            tick,
            simTime,
            alive: !deadIds.includes(id),
            teammates: [1, 2, 3, 4, 5]
              .filter((o) => o !== id)
              .map((o) => ({
                id: o,
                name: `CT_${o}`,
                alive: !deadIds.includes(o),
                pos: { x: 0, y: 0, z: -26 },
                yaw: 0,
                hp: deadIds.includes(o) ? 0 : 100,
                hasBomb: false,
                reloading: false,
                zoneId: 'CT_SPAWN' as const,
              })),
          }),
        );
      }
      return m;
    };

    orch.stepBots(makeCtFive(16, 0.25, []));
    const sDead = orch.stepBots(makeCtFive(96, 1.5, [1, 2]));
    assert.equal(orch.getTeamController('CT').isIglAlive(), false);
    assert.match(sDead.teamSnapshots.CT.plan.name, /^CT_Stack_(A|B)_Read$/);
    assert.match(sDead.teamSnapshots.CT.plan.reason, /\[IGL dead · calling from comms\]/);
    assert.match(sDead.traces[3].reason, /\[IGL dead · calling from comms\]/);
  });
});

describe('Part C: Bot Micro, Non-Suicidal Engagement, Flash Autonomy & Human Kinematics', () => {
  it('chooses non-suicidal combat_fall_back_regroup / combat_tuck_cover when isolated, outnumbered & injured', () => {
    const mapMeta = createMockMapMetadata();
    const bot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      333,
    );

    const twoEnemies = [
      { id: 6, pos: { x: 28, y: 0, z: -12 }, vel: { x: 0, y: 0, z: 0 }, distance: 14, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
      { id: 7, pos: { x: 30, y: 0, z: -10 }, vel: { x: 0, y: 0, z: 0 }, distance: 16, relativeBearing: 0.1, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    const farAlly = [
      { id: 2, name: 'CT_2', alive: true, pos: { x: 0, y: 0, z: -26 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'CT_SPAWN' as const },
    ];
    const coverRays = new Array<number>(16).fill(12);
    coverRays[3] = 3.2; // nearby lateral cover corner (<= 4.5m) on left, open rear retreat >= 3.0m
    coverRays[4] = 2.8;

    // First sighting tick + decision tick with reachable cover -> disengages & requests backup!
    bot.decide(makeObservation({ id: 1, team: 'CT', tick: 50, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 38, teammates: farAlly, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);
    const res = bot.decide(makeObservation({ id: 1, team: 'CT', tick: 52, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 38, teammates: farAlly, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);

    assert.ok(
      res.trace?.activeBehavior === 'combat_fall_back_regroup' ||
        res.trace?.activeBehavior === 'combat_tuck_cover',
      `Isolated low-HP 1v2 bot near cover should disengage/tuck, got ${res.trace?.activeBehavior}`,
    );
    const events = bot.drainPendingTeamEvents();
    assert.ok(events.some((e) => e.kind === 'backup_requested'), 'Disengaging bot should emit backup_requested TeamEvent');

    // Caught wide in the open (no lateral cover <= 4.5m) -> Rule 1 MUST force combat_engage!
    const openBot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      333,
    );
    const wideOpenRays = new Array<number>(16).fill(14);
    openBot.decide(makeObservation({ id: 1, team: 'CT', tick: 50, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 38, teammates: farAlly, visibleEnemies: twoEnemies, localRayDistances: wideOpenRays }), mapMeta);
    const openRes = openBot.decide(makeObservation({ id: 1, team: 'CT', tick: 52, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 38, teammates: farAlly, visibleEnemies: twoEnemies, localRayDistances: wideOpenRays }), mapMeta);
    assert.equal(
      openRes.trace?.activeBehavior,
      'combat_engage',
      `Bot caught wide in the open (no cover <= 4.5m) must commit to combat_engage, got ${openRes.trace?.activeBehavior}`,
    );
  });

  it('commits flash even with teammate ahead, teammate dodges or tanks when engaged, and second teammate staggers flash', () => {
    const mapMeta = createMockMapMetadata();
    const rushingSound = [
      {
        id: 77,
        tick: 100,
        ageSeconds: 0.1,
        kind: 'footstep' as const,
        relativeBearing: 0,
        estimatedDistance: 10,
        estimatedPos: { x: 28, y: 0, z: -10 },
        intensity: 0.85,
      },
    ];

    // 1. Thrower commits flash EVEN WITH teammate directly ahead (no conservative cancel!), emitting flash_callout!
    const thrower = new V0BotController(1, createTeamProfile('structured', 'CT'), 103);
    const mateAhead = [
      { id: 2, name: 'CT_2', alive: true, pos: { x: 28.5, y: 0, z: -6 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'A_LONG' as const },
    ];
    const stepEquip = thrower.decide(
      makeObservation({ id: 1, team: 'CT', tick: 100, pos: { x: 28, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', flashes: 1, smokes: 0, teammates: mateAhead, heardSounds: rushingSound }),
      mapMeta,
    );
    assert.equal(stepEquip.action.equipSlot, 5, 'Thrower MUST commit flash even with teammate ahead (autonomous dodge!)');
    assert.ok(stepEquip.action.turnPitch > 0, 'Sky pop-flash must lift pitch upward instead of throwing flat at floor');

    // Align pitch upward toward sky pop-flash arc (bot lifts aim to sky before releasing)
    let alignedPitch = stepEquip.action.turnPitch;
    let stepThrow = stepEquip;
    for (let t = 101; t <= 125; t++) {
      stepThrow = thrower.decide(
        makeObservation({ id: 1, team: 'CT', tick: t, pos: { x: 28, y: 0, z: 0 }, yaw: 0, pitch: alignedPitch, zoneId: 'A_LONG', activeSlot: 5, activeWeapon: 'flash', flashes: 1, smokes: 0, teammates: mateAhead, heardSounds: rushingSound }),
        mapMeta,
      );
      if (stepThrow.action.fire) break;
      alignedPitch += stepThrow.action.turnPitch;
    }
    assert.equal(stepThrow.action.fire, true);
    assert.ok(alignedPitch >= 0.22, `Expected high sky pop-flash pitch >= 0.22 rad, got ${alignedPitch.toFixed(2)}`);
    const emitted = thrower.drainPendingTeamEvents();
    const flashEv = emitted.find((e) => e.kind === 'flash_callout');
    assert.ok(flashEv && flashEv.estimatedPopTick, 'Thrower must emit flash_callout TeamEvent');

    const activePlanWithCallout = {
      id: 'CT_CT_Default_212_0',
      name: 'CT_Default_212',
      targetSite: null,
      objectiveSummary: 'Hold',
      selectedAtTick: 0,
      reason: 'Hold [IGL alive]',
      replanCount: 0,
      activeFlashCallouts: [
        {
          id: 1,
          throwerId: 1,
          team: 'CT' as const,
          estimatedPopPos: flashEv!.pos!,
          thrownAtTick: 101,
          estimatedPopTick: flashEv!.estimatedPopTick!,
          availableAtTick: 102,
        },
      ],
    };

    // 2. Unengaged teammate #2 looks at flash within 28 ticks of pop -> chooses dodge_backflash!
    const unengagedMate = new V0BotController(2, createTeamProfile('structured', 'CT'), 202);
    const popSoonTick = flashEv!.estimatedPopTick! - 12;
    const dodgeRes = unengagedMate.decide(
      makeObservation({ id: 2, team: 'CT', tick: popSoonTick, pos: { x: 28.5, y: 0, z: -2 }, yaw: 0, zoneId: 'A_LONG' }),
      mapMeta,
      undefined,
      activePlanWithCallout,
    );
    assert.equal(dodgeRes.trace?.activeBehavior, 'dodge_backflash');
    assert.ok(Math.abs(dodgeRes.action.turnYaw) > 0.01, 'Unengaged teammate must swipe away during dodge_backflash');

    // 3. Actively engaged teammate #3 (enemy visible!) -> chooses combat_tank_flash_hold & keeps shooting!
    const engagedMate = new V0BotController(
      3,
      createTeamProfile('mechanical', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.mechanical.individual, reactionDelayMs: 0 },
      }),
      303,
    );
    const enemyInSight = [
      { id: 6, pos: { x: 28, y: 0, z: -14 }, vel: { x: 0, y: 0, z: 0 }, distance: 12, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    engagedMate.decide(
      makeObservation({ id: 3, team: 'CT', tick: popSoonTick - 2, pos: { x: 28, y: 0, z: -2 }, yaw: 0, zoneId: 'A_LONG', visibleEnemies: enemyInSight }),
      mapMeta,
      undefined,
      activePlanWithCallout,
    );
    const tankRes = engagedMate.decide(
      makeObservation({ id: 3, team: 'CT', tick: popSoonTick, pos: { x: 28, y: 0, z: -2 }, yaw: 0, zoneId: 'A_LONG', visibleEnemies: enemyInSight }),
      mapMeta,
      undefined,
      activePlanWithCallout,
    );
    assert.equal(tankRes.trace?.activeBehavior, 'combat_tank_flash_hold');
    assert.equal(tankRes.action.fire, true, 'Actively engaged teammate must tank flash and keep firing forward!');

    // 4. Anti-overlap flash stagger: second teammate #4 MUST NOT throw overlapping flash within 2.0s!
    const staggerMate = new V0BotController(4, createTeamProfile('structured', 'CT'), 404);
    const staggerRes = staggerMate.decide(
      makeObservation({ id: 4, team: 'CT', tick: 110, pos: { x: 27, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', flashes: 1, smokes: 0, molotovs: 0, heardSounds: rushingSound }),
      mapMeta,
      undefined,
      activePlanWithCallout,
    );
    assert.notEqual(staggerRes.action.equipSlot, 5, 'Second teammate must stagger and NOT throw overlapping flash!');
  });

  it('uses humanized low-eDPI damped mouse kinematics with <=0.115 rad/tick cap and >=12-tick 90-deg flick', () => {
    const mapMeta = createMockMapMetadata();
    const flickProfile = createTeamProfile('mechanical', 'CT', {
      individual: { ...TEAM_PROFILE_PRESETS.mechanical.individual, reactionDelayMs: 0 },
    });
    const flickBot = new V0BotController(3, flickProfile, 777);
    let yaw = 0;
    let pitch = 0;
    let maxTurnYaw = 0;
    let flickStartTick = -1;
    let convergedTicks = -1;
    const targetYaw = Math.PI / 2;

    for (let t = 0; t < 80; t++) {
      const res = flickBot.decide(
        makeObservation({
          id: 3,
          team: 'CT',
          tick: 200 + t,
          pos: { x: 0, y: 0, z: 0 },
          yaw,
          pitch,
          visibleEnemies: [
            { id: 8, pos: { x: -15, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, distance: 15, relativeBearing: targetYaw - yaw, crouched: false, weapon: 'ak47', headVisible: true, bodyVisible: true, zoneId: 'MID' },
          ],
        }),
        mapMeta,
      );
      const absTurn = Math.abs(res.action.turnYaw);
      maxTurnYaw = Math.max(maxTurnYaw, absTurn);
      assert.ok(absTurn <= 0.115 + 1e-6);
      if (flickStartTick === -1 && absTurn > 1e-4) flickStartTick = t;
      yaw += res.action.turnYaw;
      pitch += res.action.turnPitch;
      if (flickStartTick !== -1 && convergedTicks === -1 && Math.abs(targetYaw - yaw) < 0.12) {
        convergedTicks = t - flickStartTick + 1;
      }
    }
    assert.ok(maxTurnYaw <= 0.115 + 1e-6);
    assert.ok(convergedTicks >= 12 && convergedTicks <= 40, `Expected >=12 ticks for 90-deg flick, got ${convergedTicks}`);
  });

  it('respects reaction delay, counter-strafing, AWP close-range pistol swap, refrag_swing, and bomb plant/defuse', () => {
    const mapMeta = createMockMapMetadata();
    const profile = createTeamProfile('mechanical', 'CT', {
      individual: { ...TEAM_PROFILE_PRESETS.mechanical.individual, reactionDelayMs: 125 },
    });
    const bot = new V0BotController(1, profile, 12345);
    const enemyAhead = {
      id: 6,
      pos: { x: 0, y: 0, z: -15 },
      vel: { x: 0, y: 0, z: 0 },
      distance: 15,
      relativeBearing: 0,
      crouched: false,
      weapon: 'ak47' as const,
      headVisible: true,
      bodyVisible: true,
      zoneId: 'MID' as const,
    };

    for (let t = 100; t < 108; t++) {
      const r = bot.decide(
        makeObservation({ id: 1, team: 'CT', tick: t, pos: { x: 0, y: 0, z: 0 }, vel: { x: 4, y: 0, z: 0 }, speed2D: 4, counterStrafeReady: false, yaw: 0, visibleEnemies: [enemyAhead] }),
        mapMeta,
      );
      assert.equal(r.action.fire, false);
    }

    const csRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 108, pos: { x: 0, y: 0, z: 0 }, vel: { x: 4, y: 0, z: 0 }, speed2D: 4, counterStrafeReady: false, yaw: 0, visibleEnemies: [enemyAhead] }),
      mapMeta,
    );
    assert.equal(csRes.trace?.activeBehavior, 'combat_counter_strafe');
    assert.ok(csRes.action.moveRight < -0.5);

    const fireRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 109, pos: { x: 0, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, speed2D: 0, counterStrafeReady: true, yaw: 0, visibleEnemies: [enemyAhead] }),
      mapMeta,
    );
    assert.equal(fireRes.action.fire, true);

    // Verify sandstone_dual lineups are present & readable by BotMatchOrchestrator
    const realMapDef = createSandstoneDualMap();
    assert.ok((realMapDef.lineups?.length ?? 0) >= 16, 'Expected >=16 physics-verified lineups on sandstone_dual');
  });

  it('evade_fire sprints out of active FireZone along clearest escape ray even while damageIndicator is active', () => {
    const mapMeta = createMockMapMetadata();
    const bot = new V0BotController(1, createTeamProfile('structured', 'CT'), 4101);

    // Case 1: Fire straight ahead at (0, 0, -1), open space behind (+Z) -> sprints directly away (moveForward < -0.8)
    const openRays = new Array<number>(16).fill(12);
    const openRes = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 118,
        pos: { x: 0, y: 0, z: 0 },
        yaw: 0,
        zoneId: 'MID',
        damageIndicator: { active: true, relativeBearing: 0.2, intensity: 0.9 },
        visibleFires: [
          { id: 1, pos: { x: 0, y: 0, z: -1.0 }, radius: 2.8, remainingSeconds: 5.0 },
        ],
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    assert.equal(openRes.trace?.activeBehavior, 'evade_fire', 'evade_fire must override react_damage/holding when inside fire');
    assert.equal(openRes.action.walk, false, 'evade_fire must sprint (walk: false)');
    assert.equal(openRes.action.crouch, false, 'evade_fire must not crouch');
    assert.ok(
      openRes.action.moveForward < -0.8,
      `Expected evade_fire to sprint directly away from fire (+Z -> moveForward < -0.8), got forward=${openRes.action.moveForward.toFixed(2)}`,
    );

    // Case 2: Back wall blocks +Z rays (rays 7, 8, 9), narrow right (+X), wide open left (-X, rays 4..6)
    const wallBehindRays = new Array<number>(16).fill(4);
    wallBehindRays[7] = 0.5;
    wallBehindRays[8] = 0.4;
    wallBehindRays[9] = 0.5;
    wallBehindRays[4] = 18.0;
    wallBehindRays[5] = 16.0;
    wallBehindRays[6] = 14.0;
    wallBehindRays[10] = 1.1;
    wallBehindRays[11] = 1.1;
    wallBehindRays[12] = 1.1;

    const lateralRes = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 120,
        pos: { x: 0, y: 0, z: 0 },
        yaw: 0,
        zoneId: 'MID',
        damageIndicator: { active: true, relativeBearing: 0.2, intensity: 0.9 },
        visibleFires: [
          { id: 1, pos: { x: 0, y: 0, z: -1.0 }, radius: 2.8, remainingSeconds: 5.0 },
        ],
        localRayDistances: wallBehindRays,
      }),
      mapMeta,
    );

    assert.equal(lateralRes.trace?.activeBehavior, 'evade_fire');
    assert.equal(lateralRes.action.walk, false);
    assert.ok(
      lateralRes.action.moveRight < -0.5,
      `Expected evade_fire to sprint laterally along clearest open ray (-X / moveRight < -0.5) when back wall blocks +Z, got forward=${lateralRes.action.moveForward.toFixed(2)} right=${lateralRes.action.moveRight.toFixed(2)}`,
    );
  });

  it('times own anti_self_flash to the real 1.40s fuse window [popTick-24, popTick+4] and clears after pop', () => {
    const mapMeta = createMockMapMetadata();
    const bot = new V0BotController(1, createTeamProfile('structured', 'CT'), 4202);
    const openRays = new Array<number>(16).fill(20);
    const rushingSound = [
      {
        id: 88,
        tick: 100,
        ageSeconds: 0.1,
        kind: 'footstep' as const,
        relativeBearing: 0,
        estimatedDistance: 11,
        estimatedPos: { x: 28, y: 0, z: -11 },
        intensity: 0.85,
      },
    ];

    // Tick 100: equip flash; tilt upward to sky pop-flash pitch & release -> ownFlashPopTick = throwTick + 90
    const equipRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 100, pos: { x: 28, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', flashes: 1, smokes: 0, heardSounds: rushingSound, localRayDistances: openRays }),
      mapMeta,
    );
    assert.equal(equipRes.action.equipSlot, 5);

    let pitch = equipRes.action.turnPitch;
    let throwTick = 101;
    let throwRes = equipRes;
    for (let t = 101; t <= 125; t++) {
      throwRes = bot.decide(
        makeObservation({ id: 1, team: 'CT', tick: t, pos: { x: 28, y: 0, z: 0 }, yaw: 0, pitch, zoneId: 'A_LONG', activeSlot: 5, activeWeapon: 'flash', flashes: 1, smokes: 0, heardSounds: rushingSound, localRayDistances: openRays }),
        mapMeta,
      );
      throwTick = t;
      if (throwRes.action.fire) break;
      pitch += throwRes.action.turnPitch;
    }
    assert.equal(throwRes.action.fire, true);

    // Tick throwTick+1: immediately switches back to primary slot 1 (NOT turning away prematurely!)
    const recoverRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: throwTick + 1, pos: { x: 28, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', activeSlot: 5, activeWeapon: 'flash', flashes: 0, smokes: 0, localRayDistances: openRays }),
      mapMeta,
    );
    assert.equal(recoverRes.action.equipSlot, 1);
    assert.notEqual(recoverRes.trace?.activeBehavior, 'anti_self_flash');

    // Tick throwTick+10: MUST stay combat-ready (NOT anti_self_flash!)
    const earlyRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: throwTick + 10, pos: { x: 28, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', activeSlot: 1, flashes: 0, smokes: 0, localRayDistances: openRays }),
      mapMeta,
    );
    assert.notEqual(
      earlyRes.trace?.activeBehavior,
      'anti_self_flash',
      'Bot must NOT turn away at throwTick+10 (harmless early fuse)',
    );

    // Tick throwTick+70 (popTick - 20, inside [popTick-24, popTick+4]): MUST execute anti_self_flash swipe away!
    const popWindowRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: throwTick + 70, pos: { x: 28, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', activeSlot: 1, flashes: 0, smokes: 0, localRayDistances: openRays }),
      mapMeta,
    );
    assert.equal(popWindowRes.trace?.activeBehavior, 'anti_self_flash');
    assert.ok(Math.abs(popWindowRes.action.turnYaw) > 0.01, 'Bot must swipe away during [popTick-24, popTick+4]');

    // Tick throwTick+95 (popTick + 5): MUST clear anti_self_flash cleanly!
    const afterPopRes = bot.decide(
      makeObservation({ id: 1, team: 'CT', tick: throwTick + 95, pos: { x: 28, y: 0, z: 0 }, yaw: 0, zoneId: 'A_LONG', activeSlot: 1, flashes: 0, smokes: 0, localRayDistances: openRays }),
      mapMeta,
    );
    assert.notEqual(afterPopRes.trace?.activeBehavior, 'anti_self_flash', 'anti_self_flash must clear after popTick+4');
  });

  it('does not trigger 48-tick yo-yo replanning or false stuck recovery during steady corridor walk', () => {
    const baseMap = createMockMapMetadata();
    const corridorMap: MapMetadata = {
      ...baseMap,
      sightlines: [],
      navNodes: [
        { id: 1, pos: { x: 0, y: 0, z: 0 }, zoneId: 'T_MID', neighbors: [2] },
        { id: 2, pos: { x: 0, y: 0, z: -8 }, zoneId: 'MID', neighbors: [1, 3] },
        { id: 3, pos: { x: 0, y: 0, z: -16 }, zoneId: 'MID', neighbors: [2, 4] },
        { id: 4, pos: { x: 0, y: 0, z: -24 }, zoneId: 'CT_MID', neighbors: [3, 5] },
        { id: 5, pos: { x: 0, y: 0, z: -32 }, zoneId: 'CT_SPAWN', neighbors: [4] },
      ],
    };

    const bot = new V0BotController(1, createTeamProfile('structured', 'T'), 4303);
    const assignment = {
      agentId: 1,
      role: 'entry' as const,
      targetZone: 'CT_SPAWN' as const,
      targetPos: { x: 0, y: 0, z: -32 },
      taskLabel: 'Walk steady corridor',
      priority: 1,
      assignedAtTick: 0,
    };

    // Steady forward walk across ticks 1..100 (crossing ticks 48 and 96!)
    let z = -2.0; // between node 1 (z=0) and node 2 (z=-8): a 48-tick pathIndex=0 reset would pull backward toward node 1/2!
    const openRays = new Array<number>(16).fill(20);
    for (let t = 1; t <= 100; t++) {
      const res = bot.decide(
        makeObservation({
          id: 1,
          team: 'T',
          tick: t,
          pos: { x: 0, y: 0, z },
          yaw: 0,
          walking: true,
          smokes: 0,
          flashes: 0,
          zoneId: z > -12 ? 'MID' : 'CT_MID',
          localRayDistances: openRays,
        }),
        corridorMap,
        assignment,
      );
      assert.notEqual(
        res.trace?.activeBehavior,
        'stuck_recovery',
        `Quiet-walking bot making steady progress must not false-trigger stuck_recovery at tick ${t}`,
      );
      assert.ok(
        res.action.moveForward > 0.7,
        `Zero yo-yo backtracking allowed across tick 48/96 (tick ${t}, z=${z.toFixed(2)}, moveForward=${res.action.moveForward.toFixed(2)})`,
      );
      z -= 0.25; // advance 0.25m/tick -> reaches z=-27.0 cleanly without reversing
    }
  });

  it('blocks unsafe freehand molotov/HE (self-dist < 8.5m, teammate < 5.5m, wall bounce) and prioritizes refrag_swing aimed at killer', () => {
    const mapMeta = createMockMapMetadata();
    const openRays = new Array<number>(16).fill(22);

    // 1. Freehand Molotov blocked when alive teammate is within 5.5m of target OR target < 8.5m OR wall < targetDist-0.8
    const mollyBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 4404);
    const rushingAt12m = [
      {
        id: 91,
        tick: 100,
        ageSeconds: 0.1,
        kind: 'footstep' as const,
        relativeBearing: 0,
        estimatedDistance: 12,
        estimatedPos: { x: 28, y: 0, z: -12 },
        intensity: 0.9,
      },
    ];
    // Teammate standing 3m from targetPos (28, 0, -12) -> MUST NOT equip molotov!
    const ffRes = mollyBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 100,
        pos: { x: 28, y: 0, z: 0 },
        yaw: 0,
        zoneId: 'A_LONG',
        flashes: 0,
        smokes: 0,
        molotovs: 1,
        teammates: [
          { id: 2, name: 'CT_2', alive: true, pos: { x: 28, y: 0, z: -9.5 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'A_LONG' },
        ],
        heardSounds: rushingAt12m,
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    assert.notEqual(ffRes.action.equipSlot, 6, 'Must NOT throw freehand molotov when alive teammate is within 5.5m of target');

    // Wall at 7.0m along throw yaw for 12m target (7.0 < 12 - 0.8 = 11.2m) -> MUST NOT equip molotov!
    const wallRays = new Array<number>(16).fill(22);
    wallRays[0] = 7.0;
    const wallRes = mollyBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 105,
        pos: { x: 28, y: 0, z: 0 },
        yaw: 0,
        zoneId: 'A_LONG',
        flashes: 0,
        smokes: 0,
        molotovs: 1,
        heardSounds: rushingAt12m,
        localRayDistances: wallRays,
      }),
      mapMeta,
    );
    assert.notEqual(wallRes.action.equipSlot, 6, 'Must NOT throw freehand molotov when wall ray < targetDist - 0.8m');

    // 2. Promoted refrag_swing beats utility/hold and aims at killer teamIntel/gunshot bearing (NOT dead ally's corpse!)
    const tradeBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 4505);
    // Tick 200: teammate #2 alive at (28, 0, -4) (4m ahead), while bot is facing +Z (yaw = PI)
    tradeBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 200,
        pos: { x: 28, y: 0, z: 0 },
        yaw: 0,
        zoneId: 'A_LONG',
        flashes: 1,
        teammates: [
          { id: 2, name: 'CT_2', alive: true, pos: { x: 28, y: 0, z: -4 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'A_LONG' },
        ],
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    // Tick 201: teammate #2 dies at (28, 0, -4), while killer's teamIntel is to the LEFT at (16, 0, -4) (yaw = +PI/2)!
    const refragRes = tradeBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 201,
        pos: { x: 28, y: 0, z: 0 },
        yaw: 0,
        zoneId: 'A_LONG',
        flashes: 1,
        teammates: [
          { id: 2, name: 'CT_2', alive: false, pos: { x: 28, y: 0, z: -4 }, yaw: 0, hp: 0, hasBomb: false, reloading: false, zoneId: 'A_LONG' },
        ],
        teamIntel: [
          {
            targetId: 6,
            pos: { x: 16, y: 0, z: -4 },
            zoneId: 'A_SHORT',
            reportedByAgentId: 2,
            observedTick: 200,
            availableTick: 201,
            ageSeconds: 0.02,
            confidence: 0.95,
          },
        ],
        heardSounds: [
          {
            id: 92,
            tick: 201,
            ageSeconds: 0,
            kind: 'footstep',
            relativeBearing: 0,
            estimatedDistance: 10,
            estimatedPos: { x: 28, y: 0, z: -10 },
            intensity: 0.9,
          },
        ],
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    assert.equal(refragRes.trace?.activeBehavior, 'refrag_swing', 'refrag_swing must take priority over utility/hold');
    assert.ok(
      refragRes.action.turnYaw > 0.01,
      `refrag_swing must turn LEFT (+turnYaw) toward killer teamIntel (16,0,-4) rather than staring straight at corpse (28,0,-4), got turnYaw=${refragRes.action.turnYaw}`,
    );
  });

  it('pre-aims wall-corner seams at head-level pitch and shifts off close walls via Anti-Wall-Stare Guard', () => {
    const mapMeta = createMockMapMetadata();
    const rayStep = (2 * Math.PI) / 16; // 22.5 deg = 0.3927 rad

    // 1. Left-wall corridor: short left wall on rays[1..3], deep corridor ahead/right (rays[0]=20, rays[15]=18),
    //    right wall at ray[14]=4.0, expected threat slightly left behind the left wall at (-6, 0, -10) (+31 deg).
    const corridorRays = new Array<number>(16).fill(12);
    corridorRays[0] = 20.0; // straight ahead (0 deg) — deep corridor
    corridorRays[1] = 3.5; // +22.5 deg — left wall corner!
    corridorRays[2] = 2.8; // +45 deg — solid left wall
    corridorRays[3] = 2.4; // +67.5 deg — solid left wall
    corridorRays[15] = 18.0; // -22.5 deg — open right side of corridor
    corridorRays[14] = 4.0; // -45 deg — right wall

    const obsCorridor = makeObservation({
      id: 1,
      team: 'CT',
      tick: 120,
      pos: { x: 0, y: 0, z: 0 },
      yaw: 0,
      zoneId: 'MID',
      localRayDistances: corridorRays,
    });
    const threatBehindLeftWall: Vec3 = { x: -6, y: 0, z: -10 }; // bearing ~+31 deg (+0.54 rad)

    const proSeam = computeCornerSeamPreAim(obsCorridor, mapMeta, threatBehindLeftWall, 0, 0.85);
    assert.equal(proSeam.seamFound, true, 'Must detect the left wall-corner depth discontinuity seam');
    // Left wall ray is +22.5 deg (+0.3927 rad); seam sits ~30% (~6.75 deg) into the open corridor -> ~+15.75 deg (+0.275 rad)
    assert.ok(
      proSeam.yaw > 0.18 && proSeam.yaw < rayStep - 0.06,
      `Crosshair must lock onto open edge of left wall seam (NOT right wall <0, NOT deep inside left wall >=0.393), got yaw=${proSeam.yaw.toFixed(3)} rad`,
    );

    const casualSeam = computeCornerSeamPreAim(obsCorridor, mapMeta, threatBehindLeftWall, 0, 0.25);
    assert.equal(casualSeam.seamFound, true);
    assert.ok(
      proSeam.yaw > casualSeam.yaw && casualSeam.yaw > 0.1,
      `High-skill bot must hug left wall seam tighter than low-skill bot (pro=${proSeam.yaw.toFixed(3)}, casual=${casualSeam.yaw.toFixed(3)})`,
    );

    // Verify head-level pitch tracks vertical elevation (Site A 3.2m holding down toward A Long 0.0m)
    const elevatedObs = makeObservation({
      id: 1,
      team: 'CT',
      tick: 121,
      pos: { x: 0, y: 3.2, z: 0 },
      yaw: 0,
      zoneId: 'SITE_A',
      localRayDistances: corridorRays,
    });
    const elevatedSeam = computeCornerSeamPreAim(elevatedObs, mapMeta, { x: -6, y: 0, z: -14 }, 0, 0.85);
    assert.ok(
      elevatedSeam.pitch < -0.1 && elevatedSeam.pitch >= -0.35,
      `High-ground pre-aim must pitch cleanly down to lower-floor head level, got pitch=${elevatedSeam.pitch.toFixed(3)}`,
    );

    // 2. Anti-Wall-Stare Guard: facing a close angled wall (< 2.0m) with no sharp >=3.5m seam -> shifts to open corridor ray (>= 4.5m)!
    const closeWallRays = new Array<number>(16).fill(1.6);
    closeWallRays[0] = 1.4; // close wall straight ahead (< 2.0m)
    closeWallRays[1] = 2.0; // gradual wall face (jump < 3.5m)
    closeWallRays[2] = 3.2; // gradual wall face (jump < 3.5m)
    closeWallRays[3] = 6.4; // +67.5 deg — open corridor (>= 4.5m, jump = 3.2m < 3.5m -> tests Anti-Wall-Stare directly!)

    const obsCloseWall = makeObservation({
      id: 1,
      team: 'CT',
      tick: 122,
      pos: { x: 0, y: 0, z: 0 },
      yaw: 0,
      zoneId: 'MID',
      localRayDistances: closeWallRays,
    });
    const wallGuard = computeCornerSeamPreAim(obsCloseWall, mapMeta, null, 0, 0.85);
    assert.equal(wallGuard.seamFound, false);
    assert.ok(
      Math.abs(wallGuard.yaw - 3 * rayStep) < 1e-6,
      `Anti-Wall-Stare Guard must shift crosshair from close wall (0 rad) to nearest open corridor ray (+67.5 deg = ${(3 * rayStep).toFixed(3)} rad), got ${wallGuard.yaw.toFixed(3)} rad`,
    );
  });

  it('blocks opening CT_SPAWN flashes on running teammate footstep trails at t=0.7s and enforces sprint-out discipline', () => {
    const realMap = createSandstoneDualMap();
    const ctBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 5101);
    const openRays = new Array<number>(16).fill(20);

    // At t=0.7s (roundTimeRemaining = 114.3), running teammate #2 is 5m ahead of their own 0.6s-old footstep in CT_SPAWN!
    const res = ctBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 45,
        simTime: 0.7,
        roundTimeRemaining: 114.3,
        pos: { x: 0, y: 0, z: -29 },
        yaw: 0,
        zoneId: 'CT_SPAWN',
        flashes: 2,
        smokes: 1,
        teammates: [
          {
            id: 2,
            name: 'CT_2',
            alive: true,
            pos: { x: 4, y: 0, z: -18 }, // 5.0m ahead of their own 0.6s-old footstep at (4, 0, -23)
            yaw: 0,
            hp: 100,
            hasBomb: false,
            reloading: false,
            zoneId: 'CT_MID',
          },
        ],
        heardSounds: [
          {
            id: 1,
            tick: 7,
            ageSeconds: 0.6,
            kind: 'footstep',
            relativeBearing: 0.3,
            estimatedDistance: 7.2,
            estimatedPos: { x: 4, y: 0, z: -23 }, // 5m behind teammate #2 -> velocity-aware ally trail & unreachable by T at t=0.7s!
            intensity: 0.85,
          },
        ],
        localRayDistances: openRays,
      }),
      realMap,
      {
        agentId: 1,
        role: 'anchor',
        targetZone: 'SITE_A',
        targetPos: { x: 25.8, y: 3.2, z: -23.5 },
        taskLabel: 'Sprint to Site A',
        priority: 1,
        assignedAtTick: 0,
        tacticalDirective: 'contact_explode',
      },
    );

    assert.notEqual(res.action.equipSlot, 5, 'Must NEVER equip/throw spawn flash on teammate footstep trail at t=0.7s');
    assert.notEqual(res.trace?.activeBehavior, 'counter_clear_flash');
    assert.equal(res.action.walk, false, 'Must sprint out of safe spawn at t=0.7s instead of slow-walking');
    assert.equal(ctBot.getBeliefState().enemyBeliefs.length, 0, 'Impossible early spawn footsteps must NOT create phantom enemy beliefs');
  });

  it('isUtilityTimelyForContact blocks blind t=1.5s choke flashes and permits them once the enemy arrival wave reaches A_SHORT/MID', () => {
    const realMap = createSandstoneDualMap();
    const midCenter = realMap.zones.find((z) => z.id === 'MID')!.center;
    const aShortCenter = realMap.zones.find((z) => z.id === 'A_SHORT')!.center;

    // At t=1.5s, T rushers have NOT left T_SPAWN/T_MID yet -> blind choke flashes MUST be blocked!
    assert.equal(isUtilityTimelyForContact(realMap, 'T', 'flash', midCenter, 1.5, false), false);
    assert.equal(isUtilityTimelyForContact(realMap, 'T', 'flash', aShortCenter, 1.5, false), false);

    // Once the enemy arrival wave reaches MID (~3.0s) and A_SHORT (~4.6s), flashes at t>=5.5s are timely!
    assert.equal(isUtilityTimelyForContact(realMap, 'T', 'flash', midCenter, 5.5, false), true);
    assert.equal(isUtilityTimelyForContact(realMap, 'T', 'flash', aShortCenter, 5.5, false), true);
  });

  it('regression: carrier 15cm outside bomb site boundary keeps walking inside, and last-alive 1v1 survivor cancels combat_wait_for_ally', () => {
    const mapMeta = createMockMapMetadata();
    const siteA = mapMeta.bombSites.find((s) => s.id === 'A')!; // z in [-31, -21], center (28, 0, -26)

    // (a) T carrier standing 15cm outside site.max.z (-20.85 > -21) MUST NOT freeze in planting_bomb!
    const carrier = new V0BotController(6, createTeamProfile('structured', 'T'), 5201);
    const edgeRes = carrier.decide(
      makeObservation({
        id: 6,
        team: 'T',
        tick: 300,
        roundTimeRemaining: 60,
        pos: { x: siteA.center.x, y: siteA.center.y, z: siteA.max.z + 0.15 },
        yaw: 0,
        zoneId: 'SITE_A',
        hasBomb: true,
        smokes: 0,
        flashes: 0,
        objective: { bombStatus: 'carried', bombSite: null, knownBombPos: null, plantProgress: 0, defuseProgress: 0, fuseRemaining: null },
      }),
      mapMeta,
      {
        agentId: 6,
        role: 'carrier',
        targetZone: 'SITE_A',
        targetPos: { ...siteA.center },
        taskLabel: 'Plant Site A',
        priority: 1,
        assignedAtTick: 0,
      },
    );
    assert.notEqual(edgeRes.trace?.activeBehavior, 'planting_bomb', 'Carrier 15cm outside site.max.z must NOT freeze in planting_bomb');
    assert.equal(edgeRes.action.interact, false);
    assert.ok(edgeRes.action.moveForward > 0.5, `Carrier outside site boundary must keep walking inside toward center, got moveForward=${edgeRes.action.moveForward.toFixed(2)}`);

    // (b) Bot tucks behind cover while an ally is alive far away, then ally dies -> last-alive 1v1 survivor IMMEDIATELY cancels combat_wait_for_ally!
    const survivor = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      5202,
    );
    const coverRays = new Array<number>(16).fill(12);
    coverRays[3] = 3.0;
    coverRays[4] = 2.6;
    const twoEnemies = [
      { id: 6, pos: { x: 28, y: 0, z: -12 }, vel: { x: 0, y: 0, z: 0 }, distance: 14, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
      { id: 7, pos: { x: 30, y: 0, z: -10 }, vel: { x: 0, y: 0, z: 0 }, distance: 16, relativeBearing: 0.1, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    const aliveMate = [
      { id: 2, name: 'CT_2', alive: true, pos: { x: 14, y: 0, z: -6 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'A_SHORT' as const },
    ];

    // Trigger combat_tuck_cover (arms tuckWaitUntilTick) while mate #2 is alive at 16m
    survivor.decide(makeObservation({ id: 1, team: 'CT', tick: 200, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 45, teammates: aliveMate, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);
    const tuckRes = survivor.decide(makeObservation({ id: 1, team: 'CT', tick: 202, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 45, teammates: aliveMate, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);
    assert.equal(tuckRes.trace?.activeBehavior, 'combat_tuck_cover');

    // Next tick: LOS broken AND mate #2 is now dead -> last-alive survivor must immediately cancel combat_wait_for_ally!
    const deadMate = [{ ...aliveMate[0], alive: false, hp: 0 }];
    const soloRes = survivor.decide(
      makeObservation({ id: 1, team: 'CT', tick: 204, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 45, smokes: 0, flashes: 0, teammates: deadMate, visibleEnemies: [], localRayDistances: coverRays }),
      mapMeta,
    );
    assert.notEqual(
      soloRes.trace?.activeBehavior,
      'combat_wait_for_ally',
      'Last-alive 1v1 survivor with zero alive teammates must immediately cancel combat_wait_for_ally',
    );
  });

  it('avoids dry long-range duels vs spotted enemy AWP (>=18m) with rifle while engaging normally with AWP or close-range rifle', () => {
    const mapMeta = createMockMapMetadata();
    const coverRays = new Array<number>(16).fill(18);
    coverRays[3] = 3.0; // reachable lateral cover (<= 4.5m) + open rear retreat (>= 3.0m)
    coverRays[4] = 2.6;

    const longAwpEnemy = [
      {
        id: 1,
        pos: { x: 28, y: 0, z: -26 },
        vel: { x: 0, y: 0, z: 0 },
        distance: 28,
        relativeBearing: 0,
        crouched: false,
        weapon: 'awp' as const,
        headVisible: true,
        bodyVisible: true,
        zoneId: 'SITE_A' as const,
      },
    ];
    const closeAwpEnemy = [
      {
        ...longAwpEnemy[0],
        pos: { x: 28, y: 0, z: -8 },
        distance: 10,
        zoneId: 'A_LONG' as const,
      },
    ];
    const mateNearby = [
      { id: 7, name: 'T_7', alive: true, pos: { x: 24, y: 0, z: 4 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'A_LONG' as const },
    ];

    // 1. Full-HP AK-47 bot spotting enemy AWP at 28m with reachable cover -> MUST tuck/fall back (NOT dry-peek combat_engage!)
    const akBot = new V0BotController(
      6,
      createTeamProfile('structured', 'T', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      5301,
    );
    akBot.decide(
      makeObservation({ id: 6, team: 'T', tick: 200, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'ak47', smokes: 1, flashes: 1, teammates: mateNearby, visibleEnemies: longAwpEnemy, localRayDistances: coverRays }),
      mapMeta,
    );
    const akLongRes = akBot.decide(
      makeObservation({ id: 6, team: 'T', tick: 202, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'ak47', smokes: 1, flashes: 1, teammates: mateNearby, visibleEnemies: longAwpEnemy, localRayDistances: coverRays }),
      mapMeta,
    );
    assert.ok(
      akLongRes.trace?.activeBehavior === 'combat_tuck_cover' ||
        akLongRes.trace?.activeBehavior === 'combat_fall_back_regroup',
      `Full-HP AK-47 must avoid dry 28m duel vs AWP when cover is reachable, got ${akLongRes.trace?.activeBehavior}`,
    );

    // After breaking LOS with remembered long-range AWP + smoke in inventory -> equips smoke to block AWP sightline!
    const counterUtilRes = akBot.decide(
      makeObservation({ id: 6, team: 'T', tick: 204, roundTimeRemaining: 80, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'ak47', smokes: 1, flashes: 1, teammates: mateNearby, visibleEnemies: [], localRayDistances: coverRays }),
      mapMeta,
    );
    assert.equal(counterUtilRes.action.equipSlot, 4, 'After tucking from spotted 28m AWP, bot holding smoke should equip smoke to block AWP sightline');

    // 2. Bot holding an AWP itself at 28m -> engages normally (AWP vs AWP duel allowed!)
    const awpBot = new V0BotController(
      8,
      createTeamProfile('structured', 'T', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      5302,
    );
    awpBot.decide(
      makeObservation({ id: 8, team: 'T', tick: 200, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'awp', teammates: mateNearby, visibleEnemies: longAwpEnemy, localRayDistances: coverRays }),
      mapMeta,
    );
    const awpRes = awpBot.decide(
      makeObservation({ id: 8, team: 'T', tick: 202, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'awp', teammates: mateNearby, visibleEnemies: longAwpEnemy, localRayDistances: coverRays }),
      mapMeta,
    );
    assert.equal(awpRes.trace?.activeBehavior, 'combat_engage', 'AWP bot should engage AWP vs AWP duel normally');

    // 3. Close-range (10m) AK-47 vs AWP -> engages normally (rifle advantage at close range!)
    const closeAkBot = new V0BotController(
      9,
      createTeamProfile('structured', 'T', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      5303,
    );
    closeAkBot.decide(
      makeObservation({ id: 9, team: 'T', tick: 200, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'ak47', teammates: mateNearby, visibleEnemies: closeAwpEnemy, localRayDistances: coverRays }),
      mapMeta,
    );
    const closeAkRes = closeAkBot.decide(
      makeObservation({ id: 9, team: 'T', tick: 202, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', hp: 100, activeWeapon: 'ak47', teammates: mateNearby, visibleEnemies: closeAwpEnemy, localRayDistances: coverRays }),
      mapMeta,
    );
    assert.equal(closeAkRes.trace?.activeBehavior, 'combat_engage', 'Close-range (10m) AK-47 should engage AWP normally');
  });

  it('executes cover info_jiggle_peek (peek out -> snap back) and aborts immediately on 2-man push with backup_requested', () => {
    const mapMeta = createMockMapMetadata();

    // Left wall cover (rays[4] = 1.8m) with open right seam (rays[12] = 9.0m, rays[14] = 9.0m) -> peek right (+1), snap back left (-1)
    const leftCoverRays = new Array<number>(16).fill(10);
    leftCoverRays[4] = 1.8; // left wall cover (<= 4.0m)
    leftCoverRays[12] = 9.0; // right open (>= 5.0m)
    leftCoverRays[14] = 9.0; // front-right open (>= 4.5m)

    const holdAssign = {
      agentId: 1,
      role: 'anchor' as const,
      targetZone: 'SITE_A' as const,
      targetPos: { x: 28, y: 0, z: -26 },
      taskLabel: 'Hold Site A angle',
      priority: 1,
      assignedAtTick: 0,
    };

    // 1. Clean info-peek cycle: triggers peek_out (moveRight > 0 for 16 ticks) -> transitions to snap_back (moveRight < 0 for 18 ticks)
    const peekBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 5401);
    const firstPeek = peekBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 400,
        roundTimeRemaining: 75, // roundElapsed = 40s (well past earliest enemy arrival)
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        smokes: 0,
        flashes: 0,
        localRayDistances: leftCoverRays,
      }),
      mapMeta,
      holdAssign,
    );
    assert.equal(firstPeek.trace?.activeBehavior, 'info_jiggle_peek', 'Bot holding next to left wall cover must initiate info_jiggle_peek');
    assert.ok(firstPeek.action.moveRight > 0.5, `Expected peek_out to strafe right (moveRight > 0.5), got ${firstPeek.action.moveRight.toFixed(2)}`);
    assert.equal(firstPeek.action.walk, false, 'Jiggle-peek must strafe briskly (walk: false)');

    // Advance remaining 15 peek_out ticks (ticks 401..415) -> tick 416 must be snap_back (moveRight < 0)!
    for (let t = 401; t <= 415; t++) {
      const r = peekBot.decide(
        makeObservation({
          id: 1,
          team: 'CT',
          tick: t,
          roundTimeRemaining: 75,
          pos: { x: 28, y: 0, z: -26 },
          yaw: Math.PI,
          zoneId: 'SITE_A',
          smokes: 0,
          flashes: 0,
          localRayDistances: leftCoverRays,
        }),
        mapMeta,
        holdAssign,
      );
      assert.equal(r.trace?.activeBehavior, 'info_jiggle_peek');
      assert.ok(r.action.moveRight > 0.5, `Expected peek_out at tick ${t}`);
    }

    const snapBack = peekBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 416,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        smokes: 0,
        flashes: 0,
        localRayDistances: leftCoverRays,
      }),
      mapMeta,
      holdAssign,
    );
    assert.equal(snapBack.trace?.activeBehavior, 'info_jiggle_peek');
    assert.ok(snapBack.action.moveRight < -0.5, `Expected snap_back to strafe left behind cover (moveRight < -0.5), got ${snapBack.action.moveRight.toFixed(2)}`);

    // 2. Survival abort: 2 enemies appear mid-peek_out -> IMMEDIATELY snaps back behind cover (moveRight < 0) & emits backup_requested!
    const abortBot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      5402,
    );
    const startPeek = abortBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 500,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        smokes: 0,
        flashes: 0,
        localRayDistances: leftCoverRays,
      }),
      mapMeta,
      holdAssign,
    );
    assert.equal(startPeek.trace?.activeBehavior, 'info_jiggle_peek');
    assert.ok(startPeek.action.moveRight > 0.5);

    const twoPushers = [
      { id: 6, pos: { x: 28, y: 0, z: -8 }, vel: { x: 0, y: 0, z: -4 }, distance: 18, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
      { id: 7, pos: { x: 30, y: 0, z: -6 }, vel: { x: 0, y: 0, z: -4 }, distance: 20, relativeBearing: 0.1, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    const abortRes = abortBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 504,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        smokes: 0,
        flashes: 0,
        visibleEnemies: twoPushers,
        localRayDistances: leftCoverRays,
      }),
      mapMeta,
      holdAssign,
    );
    assert.equal(abortRes.trace?.activeBehavior, 'info_jiggle_peek', 'Spotting 2 enemies mid-peek must immediately abort into info_jiggle_peek snap_back instead of dry-dueling');
    assert.ok(abortRes.action.moveRight < -0.5, `Expected immediate snap back behind left cover (moveRight < -0.5), got ${abortRes.action.moveRight.toFixed(2)}`);
    assert.match(abortRes.trace?.reason ?? '', /Info-peek spotted 2 enemies/);
    const evs = abortBot.drainPendingTeamEvents();
    assert.ok(evs.some((e) => e.kind === 'backup_requested'), 'Survival abort on 2-man push must emit backup_requested TeamEvent to alert IGL');
  });

  it('applies rising-edge AWP scoping discipline: scopes when holding/engaging >=13m and unscopes cleanly when rotating', () => {
    const mapMeta = createMockMapMetadata();
    const awpBot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      5501,
    );
    const openRays = new Array<number>(16).fill(18);

    const holdAssign = {
      agentId: 1,
      role: 'anchor' as const,
      targetZone: 'SITE_A' as const,
      targetPos: { x: 28, y: 0, z: -26 },
      taskLabel: 'Hold Site A with AWP',
      priority: 1,
      assignedAtTick: 0,
    };

    // 1. Holding angle with AWP (scopeLevel === 0) -> pulses action.scope = true to scope in!
    const holdRes = awpBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 300,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        activeWeapon: 'awp',
        scopeLevel: 0,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      holdAssign,
    );
    assert.equal(holdRes.trace?.activeBehavior, 'hold_angle');
    assert.equal(holdRes.action.scope, true, 'AWP bot holding angle at scopeLevel 0 must pulse action.scope = true');

    // Consecutive tick (301) must NOT double-pulse scope (rising-edge guard >= 2 ticks)!
    const holdNext = awpBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 301,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        activeWeapon: 'awp',
        scopeLevel: 0,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      holdAssign,
    );
    assert.equal(holdNext.action.scope, false, 'Must enforce >=2 tick gap between scope pulses for rising-edge detector');

    // 2. Rotating to Site B while scoped (scopeLevel === 1) -> pulses scope to cycle 1->2->0 and never crawls scoped!
    const rotateAssign = {
      agentId: 1,
      role: 'rotator' as const,
      targetZone: 'SITE_B' as const,
      targetPos: { x: -28, y: 0, z: -26 },
      taskLabel: 'Rotate to Site B',
      priority: 1,
      assignedAtTick: 302,
    };
    const unscope1 = awpBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 303,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        activeWeapon: 'awp',
        scopeLevel: 1,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      rotateAssign,
    );
    assert.equal(unscope1.action.scope, true, 'Scoped AWP rotating across map must pulse scope to unscope (1->2)');

    const unscopeWait = awpBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 304,
        roundTimeRemaining: 75,
        pos: { x: 27, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        activeWeapon: 'awp',
        scopeLevel: 2,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      rotateAssign,
    );
    assert.equal(unscopeWait.action.scope, false, 'Must drop scope to false for 1 tick between 1->2 and 2->0 pulses');

    const unscope2 = awpBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 305,
        roundTimeRemaining: 75,
        pos: { x: 26, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        activeWeapon: 'awp',
        scopeLevel: 2,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      rotateAssign,
    );
    assert.equal(unscope2.action.scope, true, 'Scoped AWP rotating at scopeLevel 2 must pulse scope to finish unscoping (2->0)');

    // 3. Long-range combat (>=13m): scopes in FIRST without blind hip-firing, then fires pinpoint once scopeLevel >= 1!
    const farEnemy = [
      { id: 6, pos: { x: 28, y: 0, z: -4 }, vel: { x: 0, y: 0, z: 0 }, distance: 22, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    awpBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 320, pos: { x: 28, y: 0, z: -26 }, yaw: Math.PI, zoneId: 'SITE_A', activeWeapon: 'awp', scopeLevel: 0, visibleEnemies: farEnemy, localRayDistances: openRays }),
      mapMeta,
      holdAssign,
    );
    const scopeFirst = awpBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 322, pos: { x: 28, y: 0, z: -26 }, yaw: Math.PI, zoneId: 'SITE_A', activeWeapon: 'awp', scopeLevel: 0, visibleEnemies: farEnemy, localRayDistances: openRays }),
      mapMeta,
      holdAssign,
    );
    assert.equal(scopeFirst.action.scope, true, 'Unscoped AWP engaging at 22m must scope in first');
    assert.equal(scopeFirst.action.fire, false, 'Unscoped AWP at 22m must wait 1 tick to scope before firing');

    const fireScoped = awpBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 323, pos: { x: 28, y: 0, z: -26 }, yaw: Math.PI, zoneId: 'SITE_A', activeWeapon: 'awp', scopeLevel: 1, visibleEnemies: farEnemy, localRayDistances: openRays }),
      mapMeta,
      holdAssign,
    );
    assert.equal(fireScoped.action.scope, false);
    assert.equal(fireScoped.action.fire, true, 'Scoped AWP (scopeLevel 1) aligned at 22m must fire immediately');
  });

  it('Phase 2.3 micro: zero +1t post-grenade stray shot, <15m empty-mag pistol swap, and combat_reload_cover', () => {
    const mapMeta = createMockMapMetadata();
    const openRays = new Array<number>(16).fill(20);

    // 1. Zero +1t post-grenade stray shot after releasing smoke lineup (slot 4)
    const smokeBot = new V0BotController(6, createTeamProfile('structured', 'T'), 6101);
    const lineup = mapMeta.lineups![0]; // mock_t_b_smoke at (-28, 0, -4), yaw=-PI/2, pitch=0.2
    const lineupAssign = {
      agentId: 6,
      role: 'support' as const,
      targetZone: 'SITE_B' as const,
      targetPos: { ...lineup.standPos },
      taskLabel: 'Throw B Doors Smoke',
      priority: 1,
      assignedAtTick: 0,
      tacticalDirective: 'lineup_execute' as const,
      lineupId: lineup.id,
    };
    const eqRes = smokeBot.decide(
      makeObservation({ id: 6, team: 'T', tick: 200, pos: { ...lineup.standPos }, yaw: lineup.aimYaw, pitch: lineup.aimPitch, zoneId: 'B_TUNNEL', smokes: 1, flashes: 0, localRayDistances: openRays }),
      mapMeta,
      lineupAssign,
    );
    assert.equal(eqRes.action.equipSlot, 4);
    const throwRes = smokeBot.decide(
      makeObservation({ id: 6, team: 'T', tick: 201, pos: { ...lineup.standPos }, yaw: lineup.aimYaw, pitch: lineup.aimPitch, zoneId: 'B_TUNNEL', activeSlot: 4, activeWeapon: 'smoke', smokes: 1, flashes: 0, localRayDistances: openRays }),
      mapMeta,
      lineupAssign,
    );
    assert.equal(throwRes.action.fire, true, 'Must release smoke on aligned tick t');

    // Tick t+1: sim-core auto-equipped slot 1 (AK-47) on tick t -> MUST NOT fire a negligent hipfire bullet!
    const nextTickRes = smokeBot.decide(
      makeObservation({ id: 6, team: 'T', tick: 202, pos: { ...lineup.standPos }, yaw: lineup.aimYaw, pitch: lineup.aimPitch, zoneId: 'B_TUNNEL', activeSlot: 1, activeWeapon: 'ak47', smokes: 0, flashes: 0, localRayDistances: openRays }),
      mapMeta,
      lineupAssign,
    );
    assert.equal(nextTickRes.action.fire, false, 'Zero +1t negligent primary bullet after releasing smoke!');

    // 2. Empty primary mag at 10m -> immediately swaps to USP-S (equipSlot = 2)
    const emptyBot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      6102,
    );
    const closeEnemy = [
      { id: 6, pos: { x: 28, y: 0, z: -8 }, vel: { x: 0, y: 0, z: 0 }, distance: 10, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    emptyBot.decide(makeObservation({ id: 1, team: 'CT', tick: 100, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', activeSlot: 1, ammo: 0, reserve: 90, visibleEnemies: closeEnemy, localRayDistances: openRays }), mapMeta);
    const swapRes = emptyBot.decide(makeObservation({ id: 1, team: 'CT', tick: 101, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', activeSlot: 1, ammo: 0, reserve: 90, visibleEnemies: closeEnemy, localRayDistances: openRays }), mapMeta);
    assert.equal(swapRes.action.equipSlot, 2, 'Empty primary mag at 10m must swap immediately to pistol (slot 2)');
    assert.equal(swapRes.action.reload, false);

    // 3. `self.reloading` in enemy LOS -> immediately sprints behind cover (`combat_reload_cover`)!
    const coverRays = new Array<number>(16).fill(14);
    coverRays[4] = 2.0; // left cover wall
    const reloadBot = new V0BotController(
      2,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      6103,
    );
    reloadBot.decide(makeObservation({ id: 2, team: 'CT', tick: 100, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', reloading: true, ammo: 4, visibleEnemies: closeEnemy, localRayDistances: coverRays }), mapMeta);
    const reloadCoverRes = reloadBot.decide(makeObservation({ id: 2, team: 'CT', tick: 101, pos: { x: 28, y: 0, z: 2 }, zoneId: 'A_LONG', reloading: true, ammo: 4, visibleEnemies: closeEnemy, localRayDistances: coverRays }), mapMeta);
    assert.equal(reloadCoverRes.trace?.activeBehavior, 'combat_reload_cover', 'Reloading bot in enemy LOS must sprint behind cover');
    assert.equal(reloadCoverRes.action.walk, false);
    assert.ok(reloadCoverRes.action.moveRight < -0.5, 'Must sprint toward closer left cover wall');
  });

  it('Phase 2.3 Inferno smoke-respect (`respect_smoke_hold`), CT `defuse_fake_bait`, T defuse-denial Molotov, `evade_fire` hysteresis, and silky nav smoothness', () => {
    const mapMeta = createMockMapMetadata();
    const openRays = new Array<number>(16).fill(20);

    // 1. Fresh smoke (<13.5s) directly blocking travel segment -> stops cleanly in `respect_smoke_hold`!
    const smokeRespectBot = new V0BotController(6, createTeamProfile('structured', 'T'), 6201);
    const smokeRes = smokeRespectBot.decide(
      makeObservation({
        id: 6,
        team: 'T',
        tick: 300,
        simTime: 5.0,
        roundTimeRemaining: 80,
        pos: { x: 28, y: 0, z: 2 },
        yaw: 0,
        zoneId: 'A_LONG',
        flashes: 0,
        smokes: 0,
        visibleSmokes: [{ id: 1, pos: { x: 28, y: 0, z: -2.5 }, radius: 3.6 }], // 4.5m ahead along path to Site A!
        localRayDistances: openRays,
      }),
      mapMeta,
      {
        agentId: 6,
        role: 'lurker',
        targetZone: 'SITE_A',
        targetPos: { x: 28, y: 0, z: -26 },
        taskLabel: 'Advance A Long',
        priority: 1,
        assignedAtTick: 0,
      },
    );
    assert.equal(smokeRes.trace?.activeBehavior, 'respect_smoke_hold', 'Bot must respect fresh smoke (<13.5s) instead of dry-walking through');
    assert.equal(smokeRes.action.moveForward, 0);
    assert.equal(smokeRes.action.moveRight, 0);

    // 2. CT defuser performs `defuse_fake_bait` (10-tick tap -> release & hold) with alive T & safe fuse
    const plantedA = {
      bombStatus: 'planted' as const,
      bombSite: 'A' as const,
      knownBombPos: { x: 28, y: 0, z: -26 },
      plantProgress: 1,
      defuseProgress: 0,
      fuseRemaining: 28.0,
    };
    const fakeBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 6202);
    for (let t = 0; t < 10; t++) {
      const tap = fakeBot.decide(
        makeObservation({ id: 1, team: 'CT', tick: 500 + t, pos: { x: 28, y: 0, z: -26 }, zoneId: 'SITE_A', aliveCounts: { CT: 2, T: 1 }, objective: plantedA, localRayDistances: openRays }),
        mapMeta,
        { agentId: 1, role: 'defuser', targetZone: 'SITE_A', targetPos: { x: 28, y: 0, z: -26 }, taskLabel: 'Defuse Site A', priority: 1, assignedAtTick: 500 },
      );
      assert.equal(tap.trace?.activeBehavior, 'defuse_fake_bait');
      assert.equal(tap.action.interact, true, `Must hold interact on tap tick ${t + 1}/10`);
    }
    const baitHold = fakeBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 510, pos: { x: 28, y: 0, z: -26 }, zoneId: 'SITE_A', aliveCounts: { CT: 2, T: 1 }, objective: plantedA, localRayDistances: openRays }),
      mapMeta,
      { agentId: 1, role: 'defuser', targetZone: 'SITE_A', targetPos: { x: 28, y: 0, z: -26 }, taskLabel: 'Defuse Site A', priority: 1, assignedAtTick: 500 },
    );
    assert.equal(baitHold.trace?.activeBehavior, 'defuse_fake_bait');
    assert.equal(baitHold.action.interact, false, 'After 10-tick tap, CT must release interact and stand up holding threat seam');
    assert.equal(baitHold.action.crouch, false);

    // 3. T hearing `defuse_start` with Molotov at 12m -> immediately equips Molotov to deny defuse!
    const denialBot = new V0BotController(6, createTeamProfile('structured', 'T'), 6203);
    const denialRes = denialBot.decide(
      makeObservation({
        id: 6,
        team: 'T',
        tick: 520,
        pos: { x: 28, y: 0, z: -14 },
        yaw: 0,
        zoneId: 'A_LONG',
        molotovs: 1,
        smokes: 0,
        flashes: 0,
        objective: plantedA,
        heardSounds: [
          { id: 1, tick: 516, ageSeconds: 0.1, kind: 'defuse_start', relativeBearing: 0, estimatedDistance: 12, estimatedPos: { x: 28, y: 0, z: -26 }, intensity: 0.9 },
        ],
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    assert.equal(denialRes.action.equipSlot, 6, 'T hearing defuse_start at 12m with Molotov must immediately equip Molotov onto planted bomb');

    // 4. `evade_fire` stays latched across hysteresis window (r + 1.2m after triggering inside r + 0.9m)
    const fireBot = new V0BotController(2, createTeamProfile('structured', 'CT'), 6204);
    const fireList = [{ id: 1, pos: { x: 0, y: 0, z: 0 }, radius: 2.8, remainingSeconds: 5.0 }];
    const insideFire = fireBot.decide(
      makeObservation({ id: 2, team: 'CT', tick: 100, pos: { x: 0, y: 0, z: 3.3 }, yaw: 0, zoneId: 'MID', visibleFires: fireList, localRayDistances: openRays }),
      mapMeta,
    );
    assert.equal(insideFire.trace?.activeBehavior, 'evade_fire');
    // At z = 4.0m (r + 1.2m > r + 0.9m, but < r + 1.8m hysteresis exit) -> stays cleanly in `evade_fire`!
    const hysteresisStep = fireBot.decide(
      makeObservation({ id: 2, team: 'CT', tick: 105, pos: { x: 0, y: 0, z: 4.0 }, yaw: 0, zoneId: 'MID', visibleFires: fireList, localRayDistances: openRays }),
      mapMeta,
    );
    assert.equal(hysteresisStep.trace?.activeBehavior, 'evade_fire', 'evade_fire must remain latched until cleanly past r + 1.8m');

    // 5. Silky-smooth walking crosshair placement: 60-tick steady walk has max yaw accel <= 0.008 rad/tick^2 and settles < 0.002 rad/tick
    const smoothBot = new V0BotController(7, createTeamProfile('structured', 'T'), 6205);
    const walkAssign = {
      agentId: 7,
      role: 'entry' as const,
      targetZone: 'CT_SPAWN' as const,
      targetPos: { x: 0, y: 0, z: -36 },
      taskLabel: 'Walk smoothly down Mid',
      priority: 1,
      assignedAtTick: 0,
    };
    let yaw = 0.45; // start 25.8 deg off-axis and walk smoothly toward -Z (yaw = 0)
    let pitch = 0.05;
    let prevTurnYaw = 0;
    let maxYawAccel = 0;
    let lastTurnYaw = 0;
    for (let t = 0; t < 60; t++) {
      const r = smoothBot.decide(
        makeObservation({
          id: 7,
          team: 'T',
          tick: 200 + t,
          roundTimeRemaining: 75,
          pos: { x: 0, y: 0, z: 20 - t * 0.25 },
          yaw,
          pitch,
          zoneId: 'T_MID',
          smokes: 0,
          flashes: 0,
          localRayDistances: openRays,
        }),
        mapMeta,
        walkAssign,
      );
      if (t > 0) {
        maxYawAccel = Math.max(maxYawAccel, Math.abs(r.action.turnYaw - prevTurnYaw));
      }
      prevTurnYaw = r.action.turnYaw;
      lastTurnYaw = r.action.turnYaw;
      yaw += r.action.turnYaw;
      pitch += r.action.turnPitch;
    }
    assert.ok(maxYawAccel <= 0.008, `Expected silky walking max yaw accel <= 0.008 rad/tick^2, got ${maxYawAccel.toFixed(5)}`);
    assert.ok(Math.abs(lastTurnYaw) < 0.002, `Expected aligned walking turnYaw < 0.002 rad/tick, got ${lastTurnYaw.toFixed(5)}`);
  });

  it('fluid distance-aware duels: triggers `awp_bolt_reposition` using distance-scaled cover (<=7.4m at 22m) and `combat_push_catch` vs vulnerable enemy', () => {
    const mapMeta = createMockMapMetadata();

    // 1. AWP bot fires a scoped shot at 22m with lateral cover 6.2m away (>4.5m old static cap, <=7.4m distance-scaled!)
    //    -> immediately enters `awp_bolt_reposition`, unscopes, and backs/strafes toward cover!
    const awpCoverRays = new Array<number>(16).fill(18);
    awpCoverRays[4] = 6.2; // left wall at 6.2m — reachable at 22m enemy distance!
    const awpBot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      6301,
    );
    const enemy22m = [
      { id: 6, pos: { x: 28, y: 0, z: -20 }, vel: { x: 0, y: 0, z: 0 }, distance: 22, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    awpBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 200, pos: { x: 28, y: 0, z: 2 }, yaw: 0, zoneId: 'A_LONG', activeWeapon: 'awp', scopeLevel: 1, ammo: 5, visibleEnemies: enemy22m, localRayDistances: awpCoverRays }),
      mapMeta,
    );
    const shotTick = awpBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 201, pos: { x: 28, y: 0, z: 2 }, yaw: 0, zoneId: 'A_LONG', activeWeapon: 'awp', scopeLevel: 1, ammo: 5, visibleEnemies: enemy22m, localRayDistances: awpCoverRays }),
      mapMeta,
    );
    assert.equal(shotTick.action.fire, true, 'Scoped AWP aligned at 22m must fire');

    // Next tick during bolt-action recovery (ammo dropped 5->4) -> enters `awp_bolt_reposition`!
    const boltTick = awpBot.decide(
      makeObservation({ id: 1, team: 'CT', tick: 203, pos: { x: 28, y: 0, z: 2 }, yaw: 0, zoneId: 'A_LONG', activeWeapon: 'awp', scopeLevel: 1, ammo: 4, visibleEnemies: enemy22m, localRayDistances: awpCoverRays }),
      mapMeta,
    );
    assert.equal(boltTick.trace?.activeBehavior, 'awp_bolt_reposition', 'AWP must reposition toward 6.2m cover during 86-tick bolt recovery');
    assert.equal(boltTick.action.scope, true, 'AWP must unscope while repositioning during bolt cycle');
    assert.ok(boltTick.action.moveRight < -0.5, 'AWP must strafe toward left cover wall (6.2m)');

    // 2. Full-HP rifle bot spotting isolated enemy holding smoke grenade at 14m -> chooses `combat_push_catch`!
    const openRays = new Array<number>(16).fill(20);
    const pushBot = new V0BotController(
      6,
      createTeamProfile('structured', 'T', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0, aimSkill: 0.8 },
      }),
      6302,
    );
    const vulnerableEnemy = [
      { id: 1, pos: { x: 28, y: 0, z: -12 }, vel: { x: 0, y: 0, z: 0 }, distance: 14, relativeBearing: 0, crouched: false, weapon: 'smoke' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    let sawPushCatch = false;
    let sawForwardChase = false;
    for (let t = 0; t < 18; t++) {
      const r = pushBot.decide(
        makeObservation({ id: 6, team: 'T', tick: 250 + t, pos: { x: 28, y: 0, z: 2 }, yaw: 0, zoneId: 'A_LONG', activeWeapon: 'ak47', hp: 100, ammo: 25, visibleEnemies: vulnerableEnemy, localRayDistances: openRays }),
        mapMeta,
      );
      if (r.trace?.activeBehavior === 'combat_push_catch') sawPushCatch = true;
      if (r.action.moveForward > 0.5) sawForwardChase = true;
    }
    assert.equal(sawPushCatch, true, 'Rifle bot spotting isolated utility-in-hand enemy at 14m must choose combat_push_catch');
    assert.equal(sawForwardChase, true, 'combat_push_catch must advance forward between bursts to finish isolated enemy');
  });

  it('CT_Guard_Dropped_Bomb: TeamController assigns >=45 deg crossfire + flank watchPos, and V0Bot pre-aims watchPos, anti-backstab snaps, Lidar cover-hugs, and denies C4 pickup with Molotov', () => {
    const realMap = createSandstoneDualMap();
    const bombPos: Vec3 = { x: 0.0, y: 1.4, z: 0.0 }; // MID dropped bomb

    // 1. V0TeamController enters `CT_Guard_Dropped_Bomb` with `watchPos`, >=45 deg crossfire separation, and flank watch when 3+ CTs alive
    const ctCtrl = new V0TeamController('CT', createTeamProfile('structured', 'CT'), realMap, 6401);
    const droppedObj = {
      bombStatus: 'dropped' as const,
      bombSite: null,
      knownBombPos: bombPos,
      plantProgress: 0,
      defuseProgress: 0,
      fuseRemaining: null,
    };
    const ctObsList: TeamStructuredObservation[] = [
      makeObservation({ id: 0, team: 'CT', tick: 600, simTime: 9.4, roundTimeRemaining: 90, pos: { x: -4, y: 0, z: -18 }, zoneId: 'CT_MID', molotovs: 1, objective: droppedObj }),
      makeObservation({ id: 1, team: 'CT', tick: 600, simTime: 9.4, roundTimeRemaining: 90, pos: { x: 6, y: 0, z: -16 }, zoneId: 'CT_MID', objective: droppedObj }),
      makeObservation({ id: 2, team: 'CT', tick: 600, simTime: 9.4, roundTimeRemaining: 90, pos: { x: 16, y: 2.8, z: -10 }, zoneId: 'A_SHORT', objective: droppedObj }),
      makeObservation({ id: 3, team: 'CT', tick: 600, simTime: 9.4, roundTimeRemaining: 90, pos: { x: -18, y: 0.4, z: -18 }, zoneId: 'SITE_B', objective: droppedObj }),
    ];
    const teamPlan = ctCtrl.updatePlan(ctObsList);
    const assigns = ctCtrl.assignRoles(ctObsList);
    assert.equal(teamPlan.name, 'CT_Guard_Dropped_Bomb', 'CT V0TeamController must enter CT_Guard_Dropped_Bomb when C4 is spotted dropped');

    assert.ok(assigns.length === 4, `Expected 4 CT assignments, got ${assigns.length}`);
    for (const a of assigns) {
      assert.ok(a.watchPos !== undefined, `Every CT_Guard_Dropped_Bomb assignment must define watchPos (missing on #${a.agentId})`);
    }
    const bombGuards = assigns.filter((a) => a.watchPos && distanceXZ(a.watchPos, bombPos) <= 2.0);
    const flankWatchers = assigns.filter((a) => a.watchPos && distanceXZ(a.watchPos, bombPos) > 2.0);
    assert.ok(bombGuards.length >= 2, `Expected >=2 direct bomb crossfire guards, got ${bombGuards.length}`);
    assert.ok(flankWatchers.length >= 1, `Expected >=1 flank watcher when 4 CTs alive, got ${flankWatchers.length}`);

    // Verify >= 45 deg crossfire angular separation between bomb guards around dropped C4!
    let maxGuardSepDeg = 0;
    for (let i = 0; i < bombGuards.length; i++) {
      for (let j = i + 1; j < bombGuards.length; j++) {
        const a1 = Math.atan2(bombGuards[i].targetPos.z - bombPos.z, bombGuards[i].targetPos.x - bombPos.x);
        const a2 = Math.atan2(bombGuards[j].targetPos.z - bombPos.z, bombGuards[j].targetPos.x - bombPos.x);
        const diff = Math.abs(Math.atan2(Math.sin(a1 - a2), Math.cos(a1 - a2))) * (180 / Math.PI);
        if (diff > maxGuardSepDeg) maxGuardSepDeg = diff;
      }
    }
    assert.ok(maxGuardSepDeg >= 45, `Expected >=45 deg crossfire separation around dropped C4, got ${maxGuardSepDeg.toFixed(1)} deg`);

    // 2. Bot Micro: `watchPos` pre-aim, Anti-Backstab audio snap, Lidar Cover-Hug, and C4 Smoke Pickup-Denial Molotov!
    const mockMap = createMockMapMetadata();
    const guardPlan = { ...teamPlan, name: 'CT_Guard_Dropped_Bomb' };
    const guardAssign = {
      agentId: 1,
      role: 'anchor' as const,
      targetZone: 'MID' as const,
      targetPos: { x: 0, y: 0, z: -10 },
      watchPos: { x: 0, y: 0, z: 0 }, // directly South (+Z, yaw = PI)
      taskLabel: 'Crossfire Guard C4',
      priority: 1,
      assignedAtTick: 600,
      tacticalDirective: 'hold_and_bait' as const,
    };

    // (a) Lidar Cover-Hug: standing in open road (minRay=3.5 > 2.2) with right cover wall 4.0m away (90 deg from watchPos) -> gently steps right (`walk=true`)!
    const guardBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 6402);
    const openRoadRays = new Array<number>(16).fill(14);
    openRoadRays[12] = 3.8; // right side cover wall (90 deg from facing South yaw=PI)
    const hugRes = guardBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 610,
        roundTimeRemaining: 80,
        pos: { x: 0, y: 0, z: -10 },
        yaw: Math.PI, // facing South toward watchPos (0,0,0)
        zoneId: 'MID',
        molotovs: 0,
        hes: 0,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRoadRays,
      }),
      mockMap,
      guardAssign,
      guardPlan,
    );
    assert.equal(hugRes.action.walk, true, 'Lidar cover-hug micro-adjust must quiet-walk toward cover');
    assert.ok(hugRes.action.moveRight > 0.3, `Must step right toward 3.8m lateral cover wall, got moveRight=${hugRes.action.moveRight.toFixed(2)}`);

    // Once hugged against cover (`minRay = 1.6m <= 1.7m`) within 3.0m of targetPos -> stops cleanly without oscillating back into open road!
    const huggedRays = new Array<number>(16).fill(14);
    huggedRays[12] = 1.6;
    const settledRes = guardBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 611,
        roundTimeRemaining: 80,
        pos: { x: -2.1, y: 0, z: -10 }, // 2.1m (>1.75m stopRadius, <=3.0m clamp) from targetPos!
        yaw: Math.PI,
        zoneId: 'MID',
        molotovs: 0,
        hes: 0,
        smokes: 0,
        flashes: 0,
        localRayDistances: huggedRays,
      }),
      mockMap,
      guardAssign,
      guardPlan,
    );
    assert.equal(settledRes.action.moveForward, 0, 'Must stay anchored on cover without walking back out into open road');
    assert.equal(settledRes.action.moveRight, 0);

    // (b) Anti-Backstab Audio: fresh 0.2s hostile footstep 10m behind-left (-X, -Z) (> 65 deg from facing South yaw=PI) snaps crosshair toward backstabber!
    const backstabRes = guardBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 612,
        roundTimeRemaining: 80,
        pos: { x: -2.1, y: 0, z: -10 },
        yaw: Math.PI, // facing South (+Z); sound at (-8, 0, -16) is North-West (~+135 deg CCW -> negative turn or positive turn toward +0.78 rad)
        zoneId: 'MID',
        molotovs: 0,
        hes: 0,
        smokes: 0,
        flashes: 0,
        heardSounds: [
          { id: 77, tick: 600, ageSeconds: 0.2, kind: 'footstep', relativeBearing: 2.2, estimatedDistance: 8.5, estimatedPos: { x: -8, y: 0, z: -16 }, intensity: 0.9 },
        ],
        localRayDistances: huggedRays,
      }),
      mockMap,
      guardAssign,
      guardPlan,
    );
    assert.ok(
      backstabRes.trace?.reason.includes('Anti-backstab'),
      `Expected anti-backstab audio override, got reason="${backstabRes.trace?.reason}"`,
    );
    assert.ok(Math.abs(backstabRes.action.turnYaw) > 0.02, 'Anti-backstab must rapidly turn toward rear threat');

    // (c) Dropped-Bomb Pickup Denial Utility: T pops smoke on dropped C4 (`<=4.5m` of watchPos) -> CT carrying Molotov at 10m immediately equips slot 6!
    const denialGuard = new V0BotController(2, createTeamProfile('structured', 'CT'), 6403);
    const openGuardRays = new Array<number>(16).fill(18);
    const denialRes = denialGuard.decide(
      makeObservation({
        id: 2,
        team: 'CT',
        tick: 620,
        roundTimeRemaining: 80,
        pos: { x: 0, y: 0, z: -10 },
        yaw: Math.PI,
        zoneId: 'MID',
        molotovs: 1,
        hes: 0,
        smokes: 0,
        flashes: 0,
        visibleSmokes: [{ id: 9, pos: { x: 0.5, y: 0, z: -0.5 }, radius: 3.6 }], // 0.7m from watchPos (0,0,0)!
        localRayDistances: openGuardRays,
      }),
      mockMap,
      guardAssign,
      guardPlan,
    );
    assert.equal(denialRes.action.equipSlot, 6, 'CT guarding dropped C4 must lob Molotov (slot 6) when T smokes the C4 to ninja-grab it');
  });

  it('aims directly at unobstructed `visibleAimPoint` for exposed limbs/head-glitches and triggers `combat_reposition_angle` for AWP & Rifle on blocked/stalled peeks', () => {
    const mapMeta = createMockMapMetadata();

    // Corridor where left wall blocks enemy center (rays[1]=3.0, rays[2]=3.5) and right side is wide open (rays[12]=12, rays[14]=16, rays[15]=16)
    const edgeCorridorRays = new Array<number>(16).fill(14);
    edgeCorridorRays[1] = 3.0;
    edgeCorridorRays[2] = 3.5;
    edgeCorridorRays[3] = 2.8;
    edgeCorridorRays[4] = 2.5;
    edgeCorridorRays[12] = 12.0;
    edgeCorridorRays[14] = 16.0;
    edgeCorridorRays[15] = 16.0;

    // 1. Exposed arm (`exposedRegion: 'limb'`) with `visibleAimPoint` offset +0.28m right (+X) -> bot turns RIGHT (`turnYaw < 0`) toward arm hitbox!
    const armAimBot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: {
          ...TEAM_PROFILE_PRESETS.structured.individual,
          reactionDelayMs: 0,
          aimSkill: 1.0,
          decisionErrorRate: 0,
        },
      }),
      6501,
    );
    const armOnlyEnemy = [
      {
        id: 6,
        pos: { x: 28, y: 0, z: -12 },
        vel: { x: 0, y: 0, z: 0 },
        distance: 14,
        relativeBearing: 0,
        crouched: false,
        weapon: 'ak47' as const,
        headVisible: false,
        bodyVisible: true,
        exposedRegion: 'limb' as const,
        visibleAimPoint: { x: 28.45, y: 1.16, z: -12 }, // exposed right arm poking out past left wall!
        zoneId: 'A_LONG' as const,
      },
    ];
    armAimBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 299,
        pos: { x: 28, y: 0, z: 2 },
        yaw: 0, // facing dead-center (28, 0, -12)
        pitch: 0,
        zoneId: 'A_LONG',
        activeWeapon: 'awp',
        scopeLevel: 1,
        ammo: 5,
        visibleEnemies: armOnlyEnemy,
        localRayDistances: edgeCorridorRays,
      }),
      mapMeta,
    );
    const armAimRes = armAimBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 300,
        pos: { x: 28, y: 0, z: 2 },
        yaw: 0, // facing dead-center (28, 0, -12)
        pitch: 0,
        zoneId: 'A_LONG',
        activeWeapon: 'awp',
        scopeLevel: 1,
        ammo: 5,
        visibleEnemies: armOnlyEnemy,
        localRayDistances: edgeCorridorRays,
      }),
      mapMeta,
    );
    assert.ok(
      armAimRes.action.turnYaw < -0.004,
      `Bot facing dead-center must turn RIGHT (negative turnYaw) directly onto offset visibleAimPoint (+X arm), got turnYaw=${armAimRes.action.turnYaw.toFixed(5)}`,
    );
    assert.equal(armAimRes.action.fire, true, 'Aligned scoped AWP should take first shot at exposed arm');

    // 2. Next tick: 1 AWP shot fired (ammo drops 5 -> 4, auto-unscoped scopeLevel 0), enemy still alive showing only arm
    //    -> immediately breaks out of stationary scoping into `combat_reposition_angle` sidestepping RIGHT into open lane with `scope: false`!
    const awpRepos = armAimBot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 301,
        pos: { x: 28, y: 0, z: 2 },
        yaw: -0.032,
        pitch: -0.03,
        zoneId: 'A_LONG',
        activeWeapon: 'awp',
        scopeLevel: 0, // auto-unscoped after shot in sim-core
        ammo: 4, // 1 shot fired, enemy still alive!
        visibleEnemies: armOnlyEnemy,
        localRayDistances: edgeCorridorRays,
      }),
      mapMeta,
    );
    assert.equal(awpRepos.trace?.activeBehavior, 'combat_reposition_angle', 'AWP must trigger combat_reposition_angle after 1 unrewarded shot at limb-only target');
    assert.equal(awpRepos.action.scope, false, 'AWP must stay unscoped (scope: false) while repositioning');
    assert.equal(awpRepos.action.crouch, false, 'Must suppress stationary crouch-lock during combat_reposition_angle');
    assert.ok(awpRepos.action.moveRight > 0.5, `AWP must sidestep RIGHT into open lane to clear left-wall obstruction, got moveRight=${awpRepos.action.moveRight.toFixed(2)}`);

    // 3. Rifle bot firing 5 shots at surviving limb-only enemy triggers `combat_reposition_angle` with real lateral movement,
    //    then cleanly early-exits once `headVisible` opens after >= 16 ticks!
    const rifleBot = new V0BotController(
      6,
      createTeamProfile('structured', 'T', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0, aimSkill: 0.85 },
      }),
      6502,
    );
    let ammo = 30;
    let reposStartTick = -1;
    let reposRes: ReturnType<V0BotController['decide']> | null = null;
    for (let t = 0; t < 35; t++) {
      const r = rifleBot.decide(
        makeObservation({
          id: 6,
          team: 'T',
          tick: 400 + t,
          pos: { x: 28, y: 0, z: 2 },
          yaw: 0,
          zoneId: 'A_LONG',
          activeWeapon: 'ak47',
          hp: 100,
          ammo,
          visibleEnemies: armOnlyEnemy,
          localRayDistances: edgeCorridorRays,
        }),
        mapMeta,
      );
      if (r.trace?.activeBehavior === 'combat_reposition_angle') {
        reposStartTick = 400 + t;
        reposRes = r;
        break;
      }
      if (r.action.fire && ammo > 0) {
        ammo--;
      }
    }
    assert.ok(reposRes !== null, 'Rifle bot must trigger combat_reposition_angle after >=5 unrewarded shots at limb-only enemy');
    assert.equal(reposRes!.action.crouch, false);
    assert.ok(
      Math.hypot(reposRes!.action.moveForward, reposRes!.action.moveRight) > 0.5,
      'Rifle combat_reposition_angle must emit real lateral movement',
    );

    // After >= 16 ticks of repositioning, head opens cleanly -> exits combat_reposition_angle to take the clean shot!
    const clearHeadEnemy = [{ ...armOnlyEnemy[0], headVisible: true, exposedRegion: 'chest' as const }];
    const afterClear = rifleBot.decide(
      makeObservation({
        id: 6,
        team: 'T',
        tick: reposStartTick + 17,
        pos: { x: 29.8, y: 0, z: 2 },
        yaw: 0,
        zoneId: 'A_LONG',
        activeWeapon: 'ak47',
        hp: 100,
        ammo,
        visibleEnemies: clearHeadEnemy,
        localRayDistances: edgeCorridorRays,
      }),
      mapMeta,
    );
    assert.notEqual(
      afterClear.trace?.activeBehavior,
      'combat_reposition_angle',
      'Must early-exit combat_reposition_angle once headVisible opens cleanly after >= 16 ticks',
    );
  });

  it('step_out_of_smoke detects waist-high cover snag after 24 ticks (<0.35m) and peels off at +/-105 deg + A* fallback navNode', () => {
    const mapMeta = createMockMapMetadata();
    const openEyeRays = new Array<number>(16).fill(18); // eye-height rays shoot right over a 1.40m waist-high box!
    const bot = new V0BotController(1, createTeamProfile('structured', 'CT'), 6601);
    const smokeCenter: Vec3 = { x: 28, y: 0, z: -26 };

    // Tick 100: engulfed in smoke on Site A facing -Z -> initially steps straight -Z (moveForward > 0.7)
    const initial = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 100,
        pos: { x: 28, y: 0, z: -26 },
        yaw: 0,
        zoneId: 'SITE_A',
        inSmoke: true,
        smokes: 0,
        flashes: 0,
        visibleSmokes: [{ id: 1, pos: smokeCenter, radius: 3.6 }],
        localRayDistances: openEyeRays,
      }),
      mapMeta,
    );
    assert.equal(initial.trace?.activeBehavior, 'step_out_of_smoke');
    assert.ok(initial.action.moveForward > 0.7, 'Initially tries unobstructed -Z exit');

    // After 24 ticks pinned against waist-high box (<0.35m displacement) -> immediately peels off laterally (+/-105 deg) & picks A* navNode!
    const stalled = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 124,
        pos: { x: 28, y: 0, z: -26.1 }, // only 0.1m moved in 24 ticks!
        yaw: 0,
        zoneId: 'SITE_A',
        inSmoke: true,
        smokes: 0,
        flashes: 0,
        visibleSmokes: [{ id: 1, pos: smokeCenter, radius: 3.6 }],
        localRayDistances: openEyeRays,
      }),
      mapMeta,
    );
    assert.equal(stalled.trace?.activeBehavior, 'step_out_of_smoke');
    assert.ok(
      Math.abs(stalled.action.moveRight) > 0.7,
      `Must peel off waist-high crate at +/-105 deg instead of pushing straight into box, got moveRight=${stalled.action.moveRight.toFixed(2)}, moveForward=${stalled.action.moveForward.toFixed(2)}`,
    );
    assert.ok(
      stalled.trace?.reason.includes('low cover'),
      `Expected A* / sidestep low-cover recovery reason, got "${stalled.trace?.reason}"`,
    );
  });

  it('combat_reload_cover steers away from adjacent 0.45m wall into open space instead of wall-grinding', () => {
    const mapMeta = createMockMapMetadata();
    const bot = new V0BotController(
      1,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      7701,
    );
    // Wall 0.45m directly on the left (rays[4]=0.45, rays[3]=0.55, rays[5]=0.55), wide open to the right & rear!
    const rays = new Array<number>(16).fill(10);
    rays[3] = 0.55;
    rays[4] = 0.45;
    rays[5] = 0.55;
    const enemy = [
      {
        id: 6,
        pos: { x: 28, y: 0, z: -20 },
        vel: { x: 0, y: 0, z: 0 },
        distance: 14,
        relativeBearing: 0,
        crouched: false,
        weapon: 'ak47' as const,
        headVisible: true,
        bodyVisible: true,
        zoneId: 'SITE_A' as const,
      },
    ];
    bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 120,
        pos: { x: 28, y: 0, z: -6 },
        yaw: 0,
        zoneId: 'A_LONG',
        reloading: true,
        visibleEnemies: enemy,
        localRayDistances: rays,
      }),
      mapMeta,
    );
    const res = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 122,
        pos: { x: 28, y: 0, z: -6 },
        yaw: 0,
        zoneId: 'A_LONG',
        reloading: true,
        visibleEnemies: enemy,
        localRayDistances: rays,
      }),
      mapMeta,
    );
    assert.equal(res.trace?.activeBehavior, 'combat_reload_cover');
    // Previously `leftWall <= rightWall ? -1 : 1` yielded moveRight = -1 (grinding STRAIGHT INTO the 0.45m left wall at ray 4!).
    // Now it must choose an open retreat/tuck ray (e.g. sliding backward behind the cover corner with >= 2.0m clearance!).
    const wishX = res.action.moveRight;
    const wishZ = -res.action.moveForward;
    const wishBearing = Math.atan2(-wishX, -wishZ);
    const normAng = ((wishBearing % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const chosenRayIdx = Math.round((normAng / (Math.PI * 2)) * 16) % 16;
    const chosenRayClearance = rays[chosenRayIdx] ?? 0;
    assert.ok(
      chosenRayClearance >= 2.0,
      `Must steer along an open ray (>=2.0m clearance) during combat_reload_cover instead of 0.45m wall, got ray=${chosenRayIdx} dist=${chosenRayClearance} move=(${res.action.moveForward.toFixed(2)}, ${res.action.moveRight.toFixed(2)})`,
    );
  });

  it('universal anti-wall-jam guard prevents hard wall-jams across ancient_ruins, inferno_tactical, and sandstone_dual', () => {
    for (const mapId of ['ancient_ruins', 'inferno_tactical', 'sandstone_dual'] as const) {
      const engine = new SimulationEngine({
        seed: 20261213,
        mode: 'bomb_defusal',
        mapId,
        teamSize: 5,
        maxRounds: 1,
        roundTimeSeconds: 75,
        recordReplay: false,
      });
      const orch = new BotMatchOrchestrator({
        mapMeta: engine.mapMeta,
        ctProfile: createTeamProfile('strategic', 'CT'),
        tProfile: createTeamProfile('strategic', 'T'),
        seed: 20261213,
      });
      const hist = new Map<number, Array<{ x: number; z: number; wantsMove: boolean; spd: number }>>();
      let hardJams = 0;

      for (let t = 0; t < TICK_RATE * 75; t++) {
        const w = engine.getWorldState();
        if (w.phase === 'match_end') break;
        const obsMap = new Map<number, TeamStructuredObservation>();
        for (const a of w.agents) obsMap.set(a.id, engine.getTeamStructuredObservation(a.id));
        const { actions, traces } = orch.stepBots(obsMap);
        engine.step(actions, traces);

        const wAfter = engine.getWorldState();
        if (wAfter.phase !== 'live') {
          hist.clear();
          continue;
        }
        for (const a of wAfter.agents) {
          if (!a.alive) {
            hist.delete(a.id);
            continue;
          }
          const act = actions[a.id];
          const wantsMove =
            !!act && Math.hypot(act.moveForward ?? 0, act.moveRight ?? 0) > 0.35 && !act.interact;
          const spd = Math.hypot(a.vel.x, a.vel.z);
          let arr = hist.get(a.id);
          if (!arr) {
            arr = [];
            hist.set(a.id, arr);
          }
          arr.push({ x: a.pos.x, z: a.pos.z, wantsMove, spd });
          if (arr.length > 64) arr.shift();
          if (arr.length === 64 && arr.every((s) => s.wantsMove)) {
            const disp = Math.hypot(a.pos.x - arr[0]!.x, a.pos.z - arr[0]!.z);
            const avgSpd = arr.reduce((acc, s) => acc + s.spd, 0) / arr.length;
            if (disp < 0.35 && avgSpd < 0.85) {
              hardJams++;
            }
          }
        }
      }
      assert.equal(hardJams, 0, `Expected 0 hard wall-jams on ${mapId}, got ${hardJams}`);
    }
  });

  it('alive bots remain active during round_end (post_round_roam knife jog when clear, post_round_hunt vs visible enemy)', () => {
    const mapMeta = createMockMapMetadata();
    const bot = new V0BotController(1, createTeamProfile('structured', 'CT'), 8801);
    const openRays = new Array<number>(16).fill(12);

    // 1. Clear post-round -> knife-out smooth roam (NOT frozen round_idle!)
    const roamRes = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 400,
        phase: 'round_end',
        pos: { x: 28, y: 0, z: -24 },
        yaw: 0,
        zoneId: 'SITE_A',
        activeSlot: 1,
        activeWeapon: 'm4a1',
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    assert.equal(roamRes.trace?.activeBehavior, 'post_round_roam');
    assert.equal(roamRes.action.equipSlot, 3, 'Should pull out knife for CS2 post-round jog when area is clear');
    assert.ok(
      Math.hypot(roamRes.action.moveForward, roamRes.action.moveRight) > 0.5,
      'Bot must keep moving smoothly during round_end instead of freezing in place',
    );

    // 2. Surviving enemy spotted during round_end -> post_round_hunt exit-frag duel!
    const huntRes = bot.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 405,
        phase: 'round_end',
        pos: { x: 28, y: 0, z: -24 },
        yaw: 0,
        zoneId: 'SITE_A',
        activeSlot: 1,
        activeWeapon: 'm4a1',
        visibleEnemies: [
          {
            id: 6,
            pos: { x: 28, y: 0, z: -34 },
            vel: { x: 0, y: 0, z: 0 },
            distance: 10,
            relativeBearing: 0,
            crouched: false,
            weapon: 'ak47',
            headVisible: true,
            bodyVisible: true,
            zoneId: 'SITE_A',
          },
        ],
        localRayDistances: openRays,
      }),
      mapMeta,
    );
    assert.equal(huntRes.trace?.activeBehavior, 'post_round_hunt');
    assert.ok(
      Math.hypot(huntRes.action.moveForward, huntRes.action.moveRight) > 0.4,
      'Bot must strafe/advance during post_round_hunt',
    );
  });

  it('holding a crate corner seam with dynamic body-relative rays produces ZERO crosshair feedback twitching or yaw oscillation', () => {
    const mapMeta = createMockMapMetadata();

    // Virtual Site A wooden crate occluding world angles [-1.15, -0.02] at 2.0m, with open 18.0m corridor to the left (> -0.02)!
    const castDynamicCrateRays = (selfYaw: number): number[] => {
      const rays: number[] = [];
      const step = (Math.PI * 2) / 16;
      for (let i = 0; i < 16; i++) {
        let a = (selfYaw + i * step + Math.PI) % (Math.PI * 2);
        if (a < 0) a += Math.PI * 2;
        a -= Math.PI;
        const hitsCrate = a >= -1.15 && a <= -0.02;
        rays.push(hitsCrate ? 2.0 : 18.0);
      }
      return rays;
    };

    // 1. Holding angle (`hold_and_bait`) right on the crate edge for 128 ticks (2.0s)
    const holdBot = new V0BotController(1, createTeamProfile('structured', 'CT'), 6701);
    const holdAssign = {
      agentId: 1,
      role: 'anchor' as const,
      targetZone: 'SITE_A' as const,
      targetPos: { x: 28, y: 0, z: -26 },
      watchPos: { x: 28.6, y: 0, z: -38 }, // slightly right behind the crate edge (-0.05 rad)
      taskLabel: 'Hold Site A Crate Seam',
      priority: 1,
      assignedAtTick: 0,
      tacticalDirective: 'hold_and_bait' as const,
    };

    let yaw = -0.04; // start directly on the crate edge where ray[0] flips 2.0m <-> 18.0m!
    let pitch = 0;
    let prevNonZeroTurn = 0;
    let yawReversals = 0;
    let maxSettledTurn = 0;

    for (let t = 0; t < 128; t++) {
      const r = holdBot.decide(
        makeObservation({
          id: 1,
          team: 'CT',
          tick: 300 + t,
          roundTimeRemaining: 75,
          pos: { x: 28, y: 0, z: -26 },
          yaw,
          pitch,
          zoneId: 'SITE_A',
          smokes: 0,
          flashes: 0,
          localRayDistances: castDynamicCrateRays(yaw),
        }),
        mapMeta,
        holdAssign,
      );
      if (Math.abs(r.action.turnYaw) > 0.0005) {
        if (prevNonZeroTurn !== 0 && r.action.turnYaw * prevNonZeroTurn < 0) {
          yawReversals++;
        }
        prevNonZeroTurn = r.action.turnYaw;
      }
      if (t >= 64) {
        maxSettledTurn = Math.max(maxSettledTurn, Math.abs(r.action.turnYaw));
      }
      yaw += r.action.turnYaw;
      pitch += r.action.turnPitch;
    }

    assert.equal(yawReversals, 0, `Holding crate seam must produce ZERO yaw sign-reversals (no twitching!), got ${yawReversals}`);
    assert.ok(maxSettledTurn < 0.0005, `Crosshair must settle rock-steady (<0.0005 rad/tick) in ticks 64..127, got ${maxSettledTurn.toFixed(5)}`);
    assert.ok(yaw > -0.02, `Final holding yaw must clear the close wooden crate face (> -0.02 rad), got ${yaw.toFixed(4)}`);

    // 2. Also verify `combat_wait_for_ally` right on the crate edge settles with ZERO oscillation!
    const waitBot = new V0BotController(
      2,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      6702,
    );
    const aliveMate = [
      { id: 3, name: 'CT_3', alive: true, pos: { x: 10, y: 0, z: -26 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'CT_MID' as const },
    ];
    const twoEnemies = [
      { id: 6, pos: { x: 28.6, y: 0, z: -38 }, vel: { x: 0, y: 0, z: 0 }, distance: 12, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'SITE_A' as const },
      { id: 7, pos: { x: 30, y: 0, z: -38 }, vel: { x: 0, y: 0, z: 0 }, distance: 12.2, relativeBearing: 0.1, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'SITE_A' as const },
    ];
    const coverRays = castDynamicCrateRays(-0.04);
    coverRays[12] = 2.5;
    waitBot.decide(makeObservation({ id: 2, team: 'CT', tick: 200, pos: { x: 28, y: 0, z: -26 }, yaw: -0.04, zoneId: 'SITE_A', hp: 45, teammates: aliveMate, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);
    waitBot.decide(makeObservation({ id: 2, team: 'CT', tick: 201, pos: { x: 28, y: 0, z: -26 }, yaw: -0.04, zoneId: 'SITE_A', hp: 45, teammates: aliveMate, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);

    let waitYaw = -0.04;
    let waitPitch = 0;
    let waitPrevTurn = 0;
    let waitReversals = 0;
    for (let t = 0; t < 90; t++) {
      const r = waitBot.decide(
        makeObservation({
          id: 2,
          team: 'CT',
          tick: 202 + t,
          pos: { x: 28, y: 0, z: -26 },
          yaw: waitYaw,
          pitch: waitPitch,
          zoneId: 'SITE_A',
          hp: 45,
          smokes: 0,
          flashes: 0,
          teammates: aliveMate,
          visibleEnemies: [],
          localRayDistances: castDynamicCrateRays(waitYaw),
        }),
        mapMeta,
      );
      assert.equal(r.trace?.activeBehavior, 'combat_wait_for_ally');
      if (t >= 8 && Math.abs(r.action.turnYaw) > 0.0005) {
        if (waitPrevTurn !== 0 && r.action.turnYaw * waitPrevTurn < 0) {
          waitReversals++;
        }
        waitPrevTurn = r.action.turnYaw;
      }
      waitYaw += r.action.turnYaw;
      waitPitch += r.action.turnPitch;
    }
    assert.ok(waitReversals <= 1, `combat_wait_for_ally on crate edge must have <=1 reversal (zero 22 rev/s twitching!), got ${waitReversals}`);
  });

  it('AWP holding-angle scoping opens reliably across all hold states (ammo=5, reload=false) and never crawls scoped during long contact_explode walks', () => {
    const mapMeta = createMockMapMetadata();
    const openRays = new Array<number>(16).fill(20);

    // 1. Full-mag AWP (`ammo=5`) holding `hold_angle` / `hold_and_bait` -> scope=true, reload=false
    const holdAwp = new V0BotController(1, createTeamProfile('structured', 'CT'), 6703);
    const holdBaitRes = holdAwp.decide(
      makeObservation({
        id: 1,
        team: 'CT',
        tick: 300,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: -26 },
        yaw: Math.PI,
        zoneId: 'SITE_A',
        activeWeapon: 'awp',
        ammo: 5,
        reserve: 30,
        scopeLevel: 0,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      {
        agentId: 1,
        role: 'anchor',
        targetZone: 'SITE_A',
        targetPos: { x: 28, y: 0, z: -26 },
        taskLabel: 'Hold Site A AWP',
        priority: 1,
        assignedAtTick: 0,
        tacticalDirective: 'hold_and_bait',
      },
    );
    assert.equal(holdBaitRes.trace?.activeBehavior, 'hold_and_bait');
    assert.equal(holdBaitRes.action.reload, false, 'Full-mag 5/5 AWP must NEVER trigger reload');
    assert.equal(holdBaitRes.action.scope, true, 'Full-mag AWP in hold_and_bait must open scope');

    // 2. Full-mag AWP (`ammo=5`) in `respect_smoke_hold` -> scope=true, reload=false
    const smokeAwp = new V0BotController(2, createTeamProfile('structured', 'T'), 6704);
    const smokeHoldRes = smokeAwp.decide(
      makeObservation({
        id: 2,
        team: 'T',
        tick: 310,
        simTime: 5.0,
        roundTimeRemaining: 80,
        pos: { x: 28, y: 0, z: 2 },
        yaw: 0,
        zoneId: 'A_LONG',
        activeWeapon: 'awp',
        ammo: 5,
        reserve: 30,
        scopeLevel: 0,
        smokes: 0,
        flashes: 0,
        visibleSmokes: [{ id: 1, pos: { x: 28, y: 0, z: -2.5 }, radius: 3.6 }],
        localRayDistances: openRays,
      }),
      mapMeta,
      {
        agentId: 2,
        role: 'lurker',
        targetZone: 'SITE_A',
        targetPos: { x: 28, y: 0, z: -26 },
        taskLabel: 'Hold A Long AWP',
        priority: 1,
        assignedAtTick: 0,
      },
    );
    assert.equal(smokeHoldRes.trace?.activeBehavior, 'respect_smoke_hold');
    assert.equal(smokeHoldRes.action.reload, false);
    assert.equal(smokeHoldRes.action.scope, true, 'AWP in respect_smoke_hold must open scope');

    // 3. AWP (`ammo=2`) in `combat_wait_for_ally` -> holds scope (does NOT waste 3.7s reloading with 2 bullets!)
    const waitAwp = new V0BotController(
      3,
      createTeamProfile('structured', 'CT', {
        individual: { ...TEAM_PROFILE_PRESETS.structured.individual, reactionDelayMs: 0 },
      }),
      6705,
    );
    const farMate = [
      { id: 4, name: 'CT_4', alive: true, pos: { x: 13, y: 0, z: -26 }, yaw: 0, hp: 100, hasBomb: false, reloading: false, zoneId: 'CT_MID' as const },
    ];
    const coverRays = new Array<number>(16).fill(16);
    coverRays[4] = 2.4;
    const twoEnemies = [
      { id: 6, pos: { x: 28, y: 0, z: -12 }, vel: { x: 0, y: 0, z: 0 }, distance: 14, relativeBearing: 0, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
      { id: 7, pos: { x: 30, y: 0, z: -10 }, vel: { x: 0, y: 0, z: 0 }, distance: 16, relativeBearing: 0.1, crouched: false, weapon: 'ak47' as const, headVisible: true, bodyVisible: true, zoneId: 'A_LONG' as const },
    ];
    waitAwp.decide(makeObservation({ id: 3, team: 'CT', tick: 200, pos: { x: 28, y: 0, z: -26 }, yaw: Math.PI, zoneId: 'SITE_A', hp: 45, activeWeapon: 'awp', ammo: 2, reserve: 30, scopeLevel: 0, teammates: farMate, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);
    waitAwp.decide(makeObservation({ id: 3, team: 'CT', tick: 201, pos: { x: 28, y: 0, z: -26 }, yaw: Math.PI, zoneId: 'SITE_A', hp: 45, activeWeapon: 'awp', ammo: 2, reserve: 30, scopeLevel: 0, teammates: farMate, visibleEnemies: twoEnemies, localRayDistances: coverRays }), mapMeta);
    const waitHoldRes = waitAwp.decide(makeObservation({ id: 3, team: 'CT', tick: 205, pos: { x: 28, y: 0, z: -26 }, yaw: Math.PI, zoneId: 'SITE_A', hp: 45, activeWeapon: 'awp', ammo: 2, reserve: 30, scopeLevel: 0, smokes: 0, flashes: 0, teammates: farMate, visibleEnemies: [], localRayDistances: coverRays }), mapMeta);
    assert.equal(waitHoldRes.trace?.activeBehavior, 'combat_wait_for_ally');
    assert.equal(waitHoldRes.action.reload, false, 'AWP with 2 bullets left in combat_wait_for_ally must NOT reload prematurely');
    assert.equal(waitHoldRes.action.scope, true, 'AWP in combat_wait_for_ally must open scope');

    // 4. Long-distance `contact_explode` walk (25m away, action.walk = true) -> MUST NOT scope in (and must unscope if scoped)!
    const walkAwp = new V0BotController(6, createTeamProfile('structured', 'T'), 6706);
    const longWalkAssign = {
      agentId: 6,
      role: 'lurker' as const,
      targetZone: 'SITE_A' as const,
      targetPos: { x: 28, y: 0, z: -26 },
      taskLabel: 'Contact Walk to Site A',
      priority: 1,
      assignedAtTick: 0,
      tacticalDirective: 'contact_explode' as const,
    };
    const walkUnscoped = walkAwp.decide(
      makeObservation({
        id: 6,
        team: 'T',
        tick: 400,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: 2 }, // 28m from SITE_A!
        yaw: 0,
        zoneId: 'A_LONG',
        activeWeapon: 'awp',
        ammo: 5,
        reserve: 30,
        scopeLevel: 0,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      longWalkAssign,
    );
    assert.equal(walkUnscoped.action.walk, true, 'contact_explode sets quiet walk');
    assert.equal(walkUnscoped.action.scope, false, 'AWP on 28m contact_explode walk must NOT pre-scope far away from hold spot');

    const walkAlreadyScoped = walkAwp.decide(
      makeObservation({
        id: 6,
        team: 'T',
        tick: 405,
        roundTimeRemaining: 75,
        pos: { x: 28, y: 0, z: 0 }, // 26m away
        yaw: 0,
        zoneId: 'A_LONG',
        activeWeapon: 'awp',
        ammo: 5,
        reserve: 30,
        scopeLevel: 1,
        smokes: 0,
        flashes: 0,
        localRayDistances: openRays,
      }),
      mapMeta,
      longWalkAssign,
    );
    assert.equal(walkAlreadyScoped.action.scope, true, 'Scoped AWP on 26m contact_explode walk must pulse scope to unscope instead of crawling at 2.2 m/s');
  });
});
