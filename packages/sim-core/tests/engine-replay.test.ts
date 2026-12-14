import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT_FOV_RAD,
  AWP_NOSCOPE_BASE_SPREAD,
  AWP_SCOPED_BASE_SPREAD,
  BOMB_BLAST_RADIUS,
  BOMB_FUSE_SECONDS,
  DEFAULT_SIM_CONFIG,
  FIXED_DT,
  GridMapBackend,
  KIT_DEFUSE_SECONDS,
  PLANT_SECONDS,
  RESPAWN_DELAY_SECONDS,
  ROUND_END_DELAY_SECONDS,
  ReplayPlayer,
  SCOPED_MOVE_SPEED,
  SMOKE_RADIUS,
  SPAWN_PROTECTION_SECONDS,
  SeededRng,
  SimulationEngine,
  SoundBus,
  TICK_RATE,
  TeamIntelBuffer,
  UTILITY_MAX_PER_KIND,
  UTILITY_MAX_TOTAL,
  WEAPON_SPECS,
  buildTeamStructuredObservation,
  chooseSafeTdmSpawn,
  computeWeaponSpread,
  computeWorldStateHash,
  createMapBackend,
  getTotalUtilityCount,
  isInsideBombSite,
  verifyReplayDeterminism,
} from '../src/index.js';
import type {
  AgentAction,
  DecisionTrace,
  MapDefinition,
  SpawnPoint,
} from '../src/index.js';

/**
 * Compact deterministic open arena map for focused unit tests of combat,
 * TDM respawns, bomb plant/defuse/explode, and elimination rules via real `SimulationEngine.step()`.
 */
function createCompactArenaMap(
  ctSpawns: SpawnPoint[],
  tSpawns: SpawnPoint[],
  tdmSpawns?: SpawnPoint[],
): GridMapBackend {
  const def: MapDefinition = {
    id: 'test_arena',
    name: 'Test Arena',
    bounds: { min: { x: -25, y: 0, z: -25 }, max: { x: 25, y: 10, z: 25 } },
    floorY: 0,
    boxes: [
      { id: 'w_n', min: { x: -25, y: 0, z: -25 }, max: { x: 25, y: 5, z: -24 }, material: 'sandstone', blocksSight: true, blocksMove: true },
      { id: 'w_s', min: { x: -25, y: 0, z: 24 }, max: { x: 25, y: 5, z: 25 }, material: 'sandstone', blocksSight: true, blocksMove: true },
      { id: 'w_w', min: { x: -25, y: 0, z: -25 }, max: { x: -24, y: 5, z: 25 }, material: 'sandstone', blocksSight: true, blocksMove: true },
      { id: 'w_e', min: { x: 24, y: 0, z: -25 }, max: { x: 25, y: 5, z: 25 }, material: 'sandstone', blocksSight: true, blocksMove: true },
    ],
    ramps: [],
    zones: [
      {
        id: 'SITE_A',
        label: 'Site A',
        min: { x: -24, y: 0, z: -24 },
        max: { x: 24, y: 6, z: 24 },
        center: { x: 0, y: 0, z: 0 },
        neighbors: [],
        tacticalPoints: [{ x: 0, y: 0, z: 0 }],
      },
    ],
    navNodes: [
      { id: 0, pos: { x: 0, y: 0, z: 0 }, zoneId: 'SITE_A', neighbors: [] },
    ],
    bombSites: [
      {
        id: 'A',
        zoneId: 'SITE_A',
        min: { x: -4, y: 0, z: -4 },
        max: { x: 4, y: 3, z: 4 },
        center: { x: 0, y: 0, z: 0 },
      },
    ],
    ctSpawns,
    tSpawns,
    tdmSpawns: tdmSpawns ?? [
      { pos: { x: -18, y: 0, z: -18 }, yaw: 0, zoneId: 'SITE_A' },
      { pos: { x: 18, y: 0, z: -18 }, yaw: 0, zoneId: 'SITE_A' },
      { pos: { x: -18, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
      { pos: { x: 18, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
    ],
    sightlines: [],
  };
  return new GridMapBackend(def);
}

describe('Multi-Instance Isolation & Snapshot Safety', () => {
  it('concurrent SimulationEngine instances with different seeds never leak state', () => {
    const engA1 = new SimulationEngine({ seed: 1001, teamSize: 5, mode: 'bomb_defusal' });
    const engA2 = new SimulationEngine({ seed: 1001, teamSize: 5, mode: 'bomb_defusal' });
    const engB = new SimulationEngine({ seed: 9999, teamSize: 5, mode: 'tdm' });

    for (let tick = 1; tick <= 80; tick++) {
      const actionsA: Record<number, Partial<AgentAction>> = {
        0: { moveForward: 1, turnYaw: 0.03, fire: tick % 12 === 0 },
        5: { moveForward: 1, moveRight: -0.5, fire: tick % 10 === 0 },
        9: { equipSlot: tick === 5 ? 4 : 0, fire: tick === 6 },
      };
      const actionsB: Record<number, Partial<AgentAction>> = {
        0: { moveRight: 1, jump: tick % 20 === 0, fire: true },
        5: { moveForward: -1, crouch: true, fire: true },
      };

      engA1.step(actionsA);
      engB.step(actionsB);
      // Query observations heavily on engB to verify obsRng/state cannot affect engA1 or engA2
      engB.getTeamStructuredObservation(0);
      engB.getTeamStructuredObservation(5);
      engA2.step(actionsA);

      assert.equal(
        engA1.computeStateHash(),
        engA2.computeStateHash(),
        `Instance A diverged at tick ${tick}`,
      );
      assert.notEqual(
        engA1.computeStateHash(),
        engB.computeStateHash(),
        `Distinct instances unexpectedly shared hash at tick ${tick}`,
      );
    }

    // Mutating snapshots returned by getWorldState / getGodObservation must not mutate engine internals
    const hashBefore = engA1.computeStateHash();
    const snap = engA1.getWorldState();
    snap.score.CT = 999;
    snap.agents[0]!.hp = 1;
    snap.agents[0]!.pos.x = 9999;
    const godObs = engA1.getGodObservation();
    godObs.world.agents[0]!.alive = false;
    assert.equal(engA1.computeStateHash(), hashBefore);
  });
});

describe('TDM Mode Lifecycle', () => {
  it('chooseSafeTdmSpawn picks spawn maximizing distance from alive enemies', () => {
    const map = createMapBackend('sandstone_dual');
    const eng = new SimulationEngine({ seed: 77, mode: 'tdm', teamSize: 2 });
    const world = eng.getWorldState();
    // Place all T agents near south T_SPAWN (z ~ 29)
    const rng = new SeededRng(42);
    const chosen = chooseSafeTdmSpawn('CT', world.agents, map, rng);
    assert.ok(
      chosen.pos.z < 0,
      `Expected safe CT spawn in north half away from T_SPAWN, got z=${chosen.pos.z}`,
    );
  });

  it('increments score on kill, respawns dead agent after RESPAWN_DELAY_SECONDS with spawnProtection, and enforces score limit', () => {
    // T faces north (-Z, yaw = 0) at (0,0,5); CT faces south (+Z, yaw = PI) at (0,0,0)
    const arena = createCompactArenaMap(
      [{ pos: { x: 0, y: 0, z: 0 }, yaw: Math.PI, zoneId: 'SITE_A' }],
      [{ pos: { x: 0, y: 0, z: 5 }, yaw: 0, zoneId: 'SITE_A' }],
    );

    const engine = new SimulationEngine(
      {
        seed: 42,
        mode: 'tdm',
        teamSize: 1,
        tdmScoreLimit: 2,
        tdmTimeLimitSeconds: 60,
        recordReplay: false,
      },
      arena,
    );

    // Agent 0 = CT, Agent 1 = T (AK-47 aimed straight at CT's head at 5m)
    let killTick = -1;
    for (let t = 1; t <= 30; t++) {
      engine.step({ 1: { fire: true } });
      const w = engine.getWorldState();
      if (!w.agents[0]!.alive) {
        killTick = t;
        break;
      }
    }

    assert.ok(killTick > 0, 'T should kill CT within 30 ticks at 5m');
    const afterKill = engine.getWorldState();
    assert.equal(afterKill.score.T, 1);
    assert.equal(afterKill.score.CT, 0);
    assert.equal(afterKill.agents[0]!.alive, false);
    assert.equal(afterKill.agents[0]!.deaths, 1);
    assert.equal(afterKill.agents[1]!.kills, 1);
    assert.ok(afterKill.killFeed.length >= 1);
    assert.ok(
      afterKill.agents[0]!.respawnTimer > RESPAWN_DELAY_SECONDS - 0.1,
      `Expected respawnTimer near ${RESPAWN_DELAY_SECONDS}, got ${afterKill.agents[0]!.respawnTimer}`,
    );

    // Wait 2.0s (128 ticks): still dead
    for (let i = 0; i < 128; i++) {
      engine.step({});
    }
    assert.equal(engine.getWorldState().agents[0]!.alive, false);

    // Wait another 1.1s (71 ticks): past 3.0s -> respawned with full loadout & spawnProtection
    for (let i = 0; i < 71; i++) {
      engine.step({});
    }
    const respawned = engine.getWorldState().agents[0]!;
    assert.equal(respawned.alive, true);
    assert.equal(respawned.hp, 100);
    assert.equal(respawned.armor, 100);
    assert.equal(respawned.smokes, 1);
    assert.equal(respawned.flashes, 1);
    assert.equal(respawned.molotovs, 1);
    assert.equal(respawned.hes, 1);
    assert.equal(getTotalUtilityCount(respawned), 4);
    assert.equal(respawned.guns[respawned.primaryWeapon].ammo, 30);
    assert.ok(
      respawned.spawnProtection > 0 && respawned.spawnProtection <= SPAWN_PROTECTION_SECONDS,
      `Expected active spawnProtection, got ${respawned.spawnProtection}`,
    );

    // Score-limit victory test (tdmScoreLimit: 1 -> immediate match_end on first kill)
    const quickScoreEngine = new SimulationEngine(
      {
        seed: 42,
        mode: 'tdm',
        teamSize: 1,
        tdmScoreLimit: 1,
        tdmTimeLimitSeconds: 60,
        recordReplay: false,
      },
      arena,
    );
    for (let t = 1; t <= 30; t++) {
      quickScoreEngine.step({ 1: { fire: true } });
      if (quickScoreEngine.getWorldState().phase === 'match_end') break;
    }
    const scoreEnded = quickScoreEngine.getWorldState();
    assert.equal(scoreEnded.phase, 'match_end');
    assert.equal(scoreEnded.matchWinner, 'T');
    assert.equal(scoreEnded.roundEndReason, 'score_limit');

    // Verify TDM time limit triggers match_end
    const quickTimeEngine = new SimulationEngine(
      {
        seed: 55,
        mode: 'tdm',
        teamSize: 1,
        tdmScoreLimit: 50,
        tdmTimeLimitSeconds: 1,
        recordReplay: false,
      },
      arena,
    );
    for (let i = 0; i < TICK_RATE + 2; i++) {
      quickTimeEngine.step({});
    }
    const ended = quickTimeEngine.getWorldState();
    assert.equal(ended.phase, 'match_end');
    assert.equal(ended.roundEndReason, 'time_limit');
    assert.equal(ended.matchWinner, 'draw');
  });
});

describe('Bomb Defusal Lifecycle', () => {
  it('supports full T plant -> 1Hz bomb ticks -> CT kit defuse -> CT round win -> next round transition', () => {
    // CT at (1.5, 0, 0) inside 2.4m defuse range; T at (0, 0, 0) inside Bomb Site A
    const arena = createCompactArenaMap(
      [{ pos: { x: 1.5, y: 0, z: 0 }, yaw: Math.PI / 2, zoneId: 'SITE_A' }],
      [{ pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }],
    );

    const engine = new SimulationEngine(
      {
        seed: 101,
        mode: 'bomb_defusal',
        teamSize: 1,
        maxRounds: 4,
        recordReplay: false,
      },
      arena,
    );

    assert.equal(isInsideBombSite({ x: 0, y: 0, z: 0 }, arena), 'A');
    assert.equal(isInsideBombSite({ x: 15, y: 0, z: 15 }, arena), null);

    // T (id=1) holds interact to plant (3.2s = ~205 ticks)
    let sawPlantStart = false;
    let sawPlantComplete = false;
    const plantTicks = Math.ceil(PLANT_SECONDS * TICK_RATE) + 4;

    for (let t = 0; t < plantTicks; t++) {
      const res = engine.step({ 1: { interact: true } });
      for (const s of res.audioStimuli) {
        if (s.kind === 'plant_start') sawPlantStart = true;
        if (s.kind === 'plant_complete') sawPlantComplete = true;
      }
      if (engine.getWorldState().bomb.status === 'planted') break;
    }

    assert.equal(sawPlantStart, true, 'plant_start sound should be emitted');
    assert.equal(sawPlantComplete, true, 'plant_complete sound should be emitted');

    const plantedWorld = engine.getWorldState();
    assert.equal(plantedWorld.bomb.status, 'planted');
    assert.equal(plantedWorld.bomb.site, 'A');
    assert.equal(plantedWorld.agents[1]!.hasBomb, false);
    assert.ok(Math.abs(plantedWorld.bomb.fuseRemaining - BOMB_FUSE_SECONDS) < 0.1);

    // Let bomb tick for 2.2 seconds -> expect >= 2 1Hz bomb_tick sounds
    let bombTickCount = 0;
    for (let t = 0; t < Math.ceil(2.2 * TICK_RATE); t++) {
      const res = engine.step({});
      for (const s of res.audioStimuli) {
        if (s.kind === 'bomb_tick') bombTickCount += 1;
      }
    }
    assert.ok(bombTickCount >= 2 && bombTickCount <= 3, `Expected ~2 bomb_tick sounds in 2.2s, got ${bombTickCount}`);

    // CT (id=0, hasDefuseKit=true) holds interact for KIT_DEFUSE_SECONDS (5.0s)
    let sawDefuseStart = false;
    const defuseTicks = Math.ceil(KIT_DEFUSE_SECONDS * TICK_RATE) + 4;
    for (let t = 0; t < defuseTicks; t++) {
      const res = engine.step({ 0: { interact: true } });
      for (const s of res.audioStimuli) {
        if (s.kind === 'defuse_start') sawDefuseStart = true;
      }
      if (engine.getWorldState().phase !== 'live') break;
    }

    assert.equal(sawDefuseStart, true, 'defuse_start sound should be emitted');
    const defusedWorld = engine.getWorldState();
    assert.equal(defusedWorld.bomb.status, 'defused');
    assert.equal(defusedWorld.score.CT, 1);
    assert.equal(defusedWorld.score.T, 0);
    assert.equal(defusedWorld.roundWinner, 'CT');
    assert.equal(defusedWorld.roundEndReason, 'bomb_defused');
    assert.equal(defusedWorld.phase, 'round_end');

    // Step through ROUND_END_DELAY_SECONDS -> automatic transition to round 2
    const delayTicks = Math.ceil(ROUND_END_DELAY_SECONDS * TICK_RATE) + 2;
    for (let t = 0; t < delayTicks; t++) {
      engine.step({});
    }
    const round2 = engine.getWorldState();
    assert.equal(round2.round, 2);
    assert.equal(round2.phase, 'live');
    assert.equal(round2.score.CT, 1);
    assert.equal(round2.bomb.status, 'carried');
  });

  it('detonates planted bomb after BOMB_FUSE_SECONDS, kills agents within blast radius, and awards T the round', () => {
    // CT is 5m away (well inside 18m BOMB_BLAST_RADIUS), T is on Site A
    const arena = createCompactArenaMap(
      [{ pos: { x: 5, y: 0, z: 0 }, yaw: Math.PI / 2, zoneId: 'SITE_A' }],
      [{ pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }],
    );

    const engine = new SimulationEngine(
      { seed: 202, mode: 'bomb_defusal', teamSize: 1, maxRounds: 4, recordReplay: false },
      arena,
    );

    // Plant bomb
    for (let t = 0; t < Math.ceil(PLANT_SECONDS * TICK_RATE) + 4; t++) {
      engine.step({ 1: { interact: true } });
      if (engine.getWorldState().bomb.status === 'planted') break;
    }
    assert.equal(engine.getWorldState().bomb.status, 'planted');

    // Wait out 40s fuse
    const fuseTicks = Math.ceil(BOMB_FUSE_SECONDS * TICK_RATE) + 4;
    for (let t = 0; t < fuseTicks; t++) {
      engine.step({});
      if (engine.getWorldState().phase !== 'live') break;
    }

    const exploded = engine.getWorldState();
    assert.equal(exploded.bomb.status, 'exploded');
    assert.equal(exploded.score.T, 1);
    assert.equal(exploded.roundWinner, 'T');
    assert.equal(exploded.roundEndReason, 'bomb_exploded');
    assert.equal(exploded.agents[0]!.alive, false, `CT within ${BOMB_BLAST_RADIUS}m should be killed by blast`);
    assert.equal(exploded.agents[1]!.alive, false, 'T standing on bomb should be killed by blast');
    assert.ok(
      exploded.killFeed.some((k) => k.weapon === 'bomb' && k.victimId === 0),
      'Kill feed should record bomb kill',
    );
  });

  it('ends round on T elimination when unplanted, drops/picks up bomb, and keeps round live if T dies AFTER plant', () => {
    // Unplanted elimination + dropped bomb pickup test (2v2)
    const arena2v2 = createCompactArenaMap(
      [
        { pos: { x: 0, y: 0, z: -4 }, yaw: Math.PI, zoneId: 'SITE_A' }, // CT-1 aiming south at T-1
        { pos: { x: -12, y: 0, z: -12 }, yaw: Math.PI, zoneId: 'SITE_A' },
      ],
      [
        { pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }, // T-1 (carrier, id=2)
        { pos: { x: 2.2, y: 0, z: 0 }, yaw: Math.PI / 2, zoneId: 'SITE_A' }, // T-2 (id=3) faces west toward T-1
      ],
    );

    const engUnplanted = new SimulationEngine(
      { seed: 303, mode: 'bomb_defusal', teamSize: 2, maxRounds: 2, recordReplay: false },
      arena2v2,
    );

    // CT-1 kills carrier T-1 (id=2) -> bomb drops!
    for (let t = 0; t < 40; t++) {
      engUnplanted.step({ 0: { fire: true } });
      if (!engUnplanted.getWorldState().agents[2]!.alive) break;
    }
    const afterDrop = engUnplanted.getWorldState();
    assert.equal(afterDrop.agents[2]!.alive, false);
    assert.equal(afterDrop.bomb.status, 'dropped');
    assert.equal(afterDrop.phase, 'live', 'T-2 is still alive so round stays live');

    // T-2 (id=3) walks west toward dropped bomb at (0,0,0) -> picks it up within 1.4m
    for (let t = 0; t < 40; t++) {
      engUnplanted.step({ 3: { moveForward: 1 } });
      if (engUnplanted.getWorldState().bomb.status === 'carried') break;
    }
    const afterPickup = engUnplanted.getWorldState();
    assert.equal(afterPickup.bomb.status, 'carried');
    assert.equal(afterPickup.bomb.carrierId, 3);
    assert.equal(afterPickup.agents[3]!.hasBomb, true);

    // Now test 1v1 unplanted elimination -> immediate CT win
    const arena1v1 = createCompactArenaMap(
      [{ pos: { x: 0, y: 0, z: -4 }, yaw: Math.PI, zoneId: 'SITE_A' }],
      [{ pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }],
    );
    const engElim = new SimulationEngine(
      { seed: 404, mode: 'bomb_defusal', teamSize: 1, maxRounds: 2, recordReplay: false },
      arena1v1,
    );
    for (let t = 0; t < 40; t++) {
      engElim.step({ 0: { fire: true } });
      if (engElim.getWorldState().phase !== 'live') break;
    }
    const elimState = engElim.getWorldState();
    assert.equal(elimState.roundWinner, 'CT');
    assert.equal(elimState.roundEndReason, 't_eliminated');
    assert.equal(elimState.phase, 'round_end');

    // Now test POST-PLANT elimination: T plants first, THEN CT kills T -> round MUST stay live!
    const engPostPlant = new SimulationEngine(
      { seed: 505, mode: 'bomb_defusal', teamSize: 1, maxRounds: 2, recordReplay: false },
      arena1v1,
    );
    for (let t = 0; t < Math.ceil(PLANT_SECONDS * TICK_RATE) + 4; t++) {
      engPostPlant.step({ 1: { interact: true } });
      if (engPostPlant.getWorldState().bomb.status === 'planted') break;
    }
    assert.equal(engPostPlant.getWorldState().bomb.status, 'planted');

    // CT kills T after bomb is planted
    for (let t = 0; t < 40; t++) {
      engPostPlant.step({ 0: { fire: true } });
      if (!engPostPlant.getWorldState().agents[1]!.alive) break;
    }
    const afterPostPlantKill = engPostPlant.getWorldState();
    assert.equal(afterPostPlantKill.agents[1]!.alive, false, 'T should be dead');
    assert.equal(
      afterPostPlantKill.phase,
      'live',
      'Killing all Ts after bomb plant MUST NOT end the round — CT must still defuse!',
    );
    assert.equal(afterPostPlantKill.score.CT, 0);
  });
});

describe('Strict 3-Access-Mode Isolation & Delayed Team Intel', () => {
  it('enforces god_structured vs fair team_structured (zero leaks) vs raw multimodal_nonintrusive', () => {
    const engine = new SimulationEngine({
      seed: 2026,
      mode: 'bomb_defusal',
      teamSize: 5,
      mapId: 'sandstone_dual',
    });

    const dummyTrace: DecisionTrace = {
      tick: 0,
      agentId: 0,
      team: 'CT',
      role: 'anchor_a',
      planName: 'Default Hold',
      activeBehavior: 'hold_angle',
      targetZone: 'SITE_A',
      targetPos: { x: 25, y: 1.2, z: -23 },
      visibleEnemyCount: 0,
      heardSoundCount: 0,
      beliefCount: 0,
      reason: 'Holding default site anchor',
    };

    // 1. Mode 1: god_structured exposes all 10 agents + traces
    const godObs = engine.getGodObservation({ 0: dummyTrace });
    assert.equal(godObs.accessMode, 'god_structured');
    assert.equal(godObs.world.agents.length, 10);
    assert.equal(godObs.traces[0]?.role, 'anchor_a');
    assert.equal(godObs.world.bomb.status, 'carried');
    assert.ok(godObs.world.bomb.carrierId !== null);

    // Verify loadout rules: slot 4 (index 4 per team) gets AWP; others get M4A1/AK47; CTs get defuse kit
    assert.equal(godObs.world.agents[0]!.primaryWeapon, 'm4a1');
    assert.equal(godObs.world.agents[4]!.primaryWeapon, 'awp');
    assert.equal(godObs.world.agents[5]!.primaryWeapon, 'ak47');
    assert.equal(godObs.world.agents[9]!.primaryWeapon, 'awp');
    for (let i = 0; i < 5; i++) {
      assert.equal(godObs.world.agents[i]!.hasDefuseKit, true);
    }

    // 2. Mode 2: team_structured for CT at CT_SPAWN at round start -> ZERO enemy/bomb leaks!
    const ctObs = engine.getTeamStructuredObservation(0);
    assert.equal(ctObs.accessMode, 'team_structured');
    assert.deepEqual(ctObs.aliveCounts, { CT: 5, T: 5 });
    assert.equal(ctObs.self.team, 'CT');
    assert.equal(ctObs.visibleEnemies.length, 0, 'CT at CT_SPAWN must see 0 enemies at round start');
    assert.equal(ctObs.teammates.length, 4);
    assert.ok(ctObs.teammates.every((tm) => tm.id < 5));
    assert.equal(
      ctObs.objective.knownBombPos,
      null,
      'CT MUST NOT know hidden T bomb carrier position at round start!',
    );
    assert.equal(ctObs.objective.bombSite, null);
    assert.equal(ctObs.objective.plantProgress, 0);
    assert.equal(ctObs.objective.fuseRemaining, null);
    assert.equal(ctObs.localRayDistances.length, 16);
    assert.ok(ctObs.localRayDistances.every((d) => Number.isFinite(d) && d > 0 && d <= 25));
    assert.equal(
      ctObs.radarBlips.some(
        (b) => b.kind === 'enemy_spotted' || b.kind === 'enemy_reported' || b.kind === 'bomb',
      ),
      false,
      'CT radar at round start must contain zero leaked enemy or bomb blips',
    );

    // T at T_SPAWN legally knows own team's bomb carrier position, still sees 0 CT enemies
    const tObs = engine.getTeamStructuredObservation(5);
    assert.equal(tObs.self.team, 'T');
    assert.equal(tObs.visibleEnemies.length, 0);
    assert.ok(tObs.objective.knownBombPos !== null, 'T side legally knows own carried bomb pos');

    // 3. Mode 3: multimodal_nonintrusive contains STRICTLY raw sensory fields only!
    const rgb = new Uint8ClampedArray(64 * 48 * 4);
    const pcm = new Float32Array(1024 * 2);
    const mmObs = engine.createMultimodalObservationShell(0, 64, 48, rgb, pcm, 48000);
    assert.equal(mmObs.accessMode, 'multimodal_nonintrusive');
    assert.deepEqual(Object.keys(mmObs).sort(), [
      'accessMode',
      'audioStereoPcm',
      'height',
      'rgbFrame',
      'sampleRate',
      'simTime',
      'tick',
      'width',
    ]);
    assert.equal('visibleEnemies' in mmObs, false);
    assert.equal('heardSounds' in mmObs, false);
    assert.equal('radarBlips' in mmObs, false);
    assert.equal('world' in mmObs, false);
    assert.equal('self' in mmObs, false);

    assert.deepEqual(engine.getSupportedAccessModes(), [
      'god_structured',
      'team_structured',
      'multimodal_nonintrusive',
    ]);
  });

  it('enforces TeamIntelBuffer ~220ms comms delay, team isolation, confidence decay, and 8s expiry', () => {
    const intel = new TeamIntelBuffer();
    const obsTick = 100;
    const expectedAvail = obsTick + Math.round(0.22 * TICK_RATE);

    intel.recordSighting('CT', 0, 5, { x: 1, y: 0, z: 2 }, 'MID', obsTick, TICK_RATE);

    // Before delay elapses -> unavailable to CT
    assert.equal(intel.getAvailableIntel('CT', expectedAvail - 1, TICK_RATE).length, 0);
    // At availableTick -> available to CT ONLY, never to T!
    const ctAtAvail = intel.getAvailableIntel('CT', expectedAvail, TICK_RATE);
    assert.equal(ctAtAvail.length, 1);
    assert.equal(ctAtAvail[0]!.targetId, 5);
    assert.equal(intel.getAvailableIntel('T', expectedAvail, TICK_RATE).length, 0);

    // Confidence decays cleanly over time
    const ctLater = intel.getAvailableIntel('CT', obsTick + TICK_RATE * 4, TICK_RATE);
    assert.equal(ctLater.length, 1);
    assert.ok(ctLater[0]!.confidence < ctAtAvail[0]!.confidence);

    // Expires after 8 seconds
    assert.equal(intel.getAvailableIntel('CT', obsTick + TICK_RATE * 8 + 2, TICK_RATE).length, 0);
    assert.ok(AGENT_FOV_RAD > 1.7 && AGENT_FOV_RAD < 1.8);
  });

  it('auto-switches back to slot 1 after throwing smoke/flash and clamps pitch to [-1.396, 1.396]', () => {
    const engine = new SimulationEngine({ seed: 88, teamSize: 2, recordReplay: false });
    // Equip smoke (slot 4) then fire
    engine.step({ 0: { equipSlot: 4 } });
    assert.equal(engine.getWorldState().agents[0]!.activeSlot, 4);
    engine.step({ 0: { fire: true } });
    let w = engine.getWorldState();
    assert.equal(w.agents[0]!.smokes, 0);
    assert.equal(w.agents[0]!.activeSlot, 1, 'Throwing smoke must auto-switch back to slot 1');
    assert.equal(w.projectiles.length, 1);
    assert.equal(w.projectiles[0]!.kind, 'smoke');

    // Wait utility cooldown (0.8s) then equip flash (slot 5) and fire
    for (let i = 0; i < Math.ceil(0.85 * TICK_RATE); i++) {
      engine.step({});
    }
    engine.step({ 0: { equipSlot: 5 } });
    assert.equal(engine.getWorldState().agents[0]!.activeSlot, 5);
    engine.step({ 0: { fire: true } });
    w = engine.getWorldState();
    assert.equal(w.agents[0]!.flashes, 1);
    assert.equal(w.agents[0]!.activeSlot, 1, 'Throwing flash must auto-switch back to slot 1');

    // Pitch clamp test
    for (let i = 0; i < 30; i++) {
      engine.step({ 0: { turnPitch: 0.22 } });
    }
    assert.ok(engine.getWorldState().agents[0]!.pitch <= 1.396 + 1e-9);
    for (let i = 0; i < 60; i++) {
      engine.step({ 0: { turnPitch: -0.22 } });
    }
    assert.ok(engine.getWorldState().agents[0]!.pitch >= -1.396 - 1e-9);
  });

  it('blocks visibleEnemies through bloomed smoke and reveals dropped bomb to CT only inside FOV/LOS', () => {
    // CT at (0,0,-8) facing south (+Z, yaw=PI); T-1 carrier at (0,0,4) facing north (-Z, yaw=0); T-2 far off-axis at (18,0,18)
    const arena = createCompactArenaMap(
      [{ pos: { x: 0, y: 0, z: -8 }, yaw: Math.PI, zoneId: 'SITE_A' }],
      [
        { pos: { x: 0, y: 0, z: 4 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 18, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
      ],
    );
    const engine = new SimulationEngine(
      { seed: 707, mode: 'bomb_defusal', teamSize: 2, recordReplay: false },
      arena,
    );

    // Initially CT-1 (id=0) sees T-1 (id=2) directly ahead across open arena
    const obsClear = engine.getTeamStructuredObservation(0);
    assert.ok(
      obsClear.visibleEnemies.some((e) => e.id === 2),
      'CT should see unobstructed enemy directly in front',
    );
    assert.equal(obsClear.objective.knownBombPos, null, 'CT must not get bombPos while T carries it');

    // CT-1 throws smoke straight ahead toward T-1 and waits for it to bloom
    engine.step({ 0: { equipSlot: 4, turnPitch: -0.15 } });
    engine.step({ 0: { fire: true } });
    for (let t = 0; t < 140; t++) {
      engine.step({});
    }
    const obsSmoked = engine.getTeamStructuredObservation(0);
    assert.ok(obsSmoked.visibleSmokes.length >= 1, 'CT should see bloomed smoke in front');
    assert.equal(
      obsSmoked.visibleEnemies.some((e) => e.id === 2),
      false,
      'Bloomed smoke cloud must block enemy visibility in team_structured observation',
    );

    // Separate test: CT sees dropped bomb ONLY when facing it with clear LOS
    const dropArena = createCompactArenaMap(
      [
        { pos: { x: 0, y: 0, z: -4 }, yaw: Math.PI, zoneId: 'SITE_A' }, // CT-1 facing dropped bomb
        { pos: { x: 0, y: 0, z: -6 }, yaw: 0, zoneId: 'SITE_A' }, // CT-2 facing AWAY (-Z)
      ],
      [
        { pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }, // T-1 carrier (id=2)
        { pos: { x: 18, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' }, // T-2 alive elsewhere
      ],
    );
    const dropEng = new SimulationEngine(
      { seed: 808, mode: 'bomb_defusal', teamSize: 2, recordReplay: false },
      dropArena,
    );
    for (let t = 0; t < 40; t++) {
      dropEng.step({ 0: { fire: true } });
      if (dropEng.getWorldState().bomb.status === 'dropped') break;
    }
    assert.equal(dropEng.getWorldState().bomb.status, 'dropped');
    // CT-1 facing dropped bomb sees knownBombPos & 'dropped'; CT-2 turned away gets null & masked 'carried' (zero soft leak!)
    const ct1DropObs = dropEng.getTeamStructuredObservation(0);
    const ct2DropObs = dropEng.getTeamStructuredObservation(1);
    const t2DropObs = dropEng.getTeamStructuredObservation(3);
    assert.ok(ct1DropObs.objective.knownBombPos !== null);
    assert.equal(ct1DropObs.objective.bombStatus, 'dropped');
    assert.equal(ct2DropObs.objective.knownBombPos, null);
    assert.equal(
      ct2DropObs.objective.bombStatus,
      'carried',
      'CT who cannot see dropped bomb must have bombStatus masked as carried (no carrier-kill soft leak)',
    );
    assert.ok(t2DropObs.objective.knownBombPos !== null);
    assert.equal(t2DropObs.objective.bombStatus, 'dropped');
  });

  it('keeps obs.self.spreadCurrent 100% synced with post-movement speed2D & counterStrafeReady on the same tick (zero 1-tick lag)', () => {
    const arena = createCompactArenaMap(
      [{ pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }],
      [{ pos: { x: 18, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' }],
    );
    const engine = new SimulationEngine(
      { seed: 909, mode: 'tdm', teamSize: 1, recordReplay: false },
      arena,
    );

    // 1. Accelerate forward into full run while verifying zero lag on every single tick
    for (let t = 0; t < 24; t++) {
      engine.step({ 0: { moveForward: 1 } });
      const world = engine.getWorldState();
      const obs = engine.getTeamStructuredObservation(0);
      const expected = computeWeaponSpread(world.agents[0]!, WEAPON_SPECS.m4a1);
      assert.ok(
        Math.abs(obs.self.spreadCurrent - expected) < 1e-9,
        `Tick ${t + 1}: spreadCurrent=${obs.self.spreadCurrent} lagged behind expected=${expected}`,
      );
    }

    const runningObs = engine.getTeamStructuredObservation(0);
    assert.equal(runningObs.self.counterStrafeReady, false);
    assert.ok(runningObs.self.spreadCurrent > WEAPON_SPECS.m4a1.baseSpread * 5);

    // 2. Actively counter-strafe: on the EXACT tick counterStrafeReady flips true, spreadCurrent must immediately equal baseSpread
    let flippedTick = -1;
    for (let t = 1; t <= 16; t++) {
      engine.step({ 0: { moveForward: -1 } });
      const world = engine.getWorldState();
      const obs = engine.getTeamStructuredObservation(0);
      const expected = computeWeaponSpread(world.agents[0]!, WEAPON_SPECS.m4a1);
      assert.ok(
        Math.abs(obs.self.spreadCurrent - expected) < 1e-9,
        `Counter-strafe tick ${t}: spreadCurrent=${obs.self.spreadCurrent} != expected=${expected}`,
      );
      if (obs.self.counterStrafeReady) {
        flippedTick = t;
        assert.ok(
          Math.abs(obs.self.spreadCurrent - WEAPON_SPECS.m4a1.baseSpread) < 1e-9,
          `On exact counterStrafeReady flip tick, spreadCurrent (${obs.self.spreadCurrent}) must equal baseSpread (${WEAPON_SPECS.m4a1.baseSpread})`,
        );
        break;
      }
    }
    assert.ok(flippedTick > 0, 'Agent should reach counterStrafeReady during counter-strafe');

    // 3. Instant stance change (crouch on single tick) reflects crouch spread scaling on that exact tick
    engine.step({ 0: { crouch: true } });
    const crouchObs = engine.getTeamStructuredObservation(0);
    assert.equal(crouchObs.self.crouched, true);
    assert.ok(
      Math.abs(crouchObs.self.spreadCurrent - WEAPON_SPECS.m4a1.baseSpread * 0.72) < 1e-9,
      `Crouch spread should update same-tick: got ${crouchObs.self.spreadCurrent}`,
    );
  });
});

describe('100% Deterministic Replay & State Hashing', () => {
  it('replays 320 ticks (5s) of varied 5v5 simulation with 0 hash mismatches across all checkpoints', () => {
    const cfg = {
      ...DEFAULT_SIM_CONFIG,
      seed: 20261213,
      mode: 'bomb_defusal' as const,
      mapId: 'sandstone_dual',
      teamSize: 5,
      recordReplay: true,
      replayHashInterval: 64,
    };

    const engine = new SimulationEngine(cfg);
    const ids = engine.getAgentIds();
    assert.equal(ids.length, 10);

    for (let tick = 1; tick <= 320; tick++) {
      const actions: Record<number, Partial<AgentAction>> = {};
      for (let idx = 0; idx < ids.length; idx++) {
        const id = ids[idx]!;
        const phase = (tick + idx * 17) % 96;
        actions[id] = {
          moveForward: phase < 64 ? 1 : -0.35,
          moveRight: phase % 32 < 16 ? 0.5 : -0.5,
          turnYaw: ((idx % 2 === 0 ? 1 : -1) * Math.sin(tick * 0.05 + idx)) * 0.06,
          turnPitch: Math.cos(tick * 0.04 + idx) * 0.015,
          walk: idx === 1 && phase < 30,
          crouch: idx === 3 && phase >= 40 && phase < 60,
          jump: tick === 25 + idx * 7,
          fire:
            tick === 40 + idx * 5 ||
            tick === 130 + idx * 3 ||
            (phase >= 20 && phase <= 26 && tick % 3 === 0),
          reload: tick === 180 + idx * 4,
          interact: id === 5 && tick >= 240,
          equipSlot:
            tick === 39 + idx * 5 && idx < 2
              ? 4
              : tick === 129 + idx * 3 && idx >= 5 && idx < 7
                ? 5
                : tick === 200 && idx === 4
                  ? 2
                  : 0,
        };
      }
      const stepRes = engine.step(actions);
      assert.equal(stepRes.tick, tick);
      assert.ok(Math.abs(stepRes.simTime - tick * FIXED_DT) < 1e-9);
    }

    const originalFinalHash = engine.computeStateHash();
    assert.match(originalFinalHash, /^[0-9a-f]{16}$/);
    assert.equal(originalFinalHash, computeWorldStateHash(engine.getWorldState()));

    const replay = engine.exportReplay();
    assert.equal(replay.version, '1.0');
    assert.equal(replay.frames.length, 320);
    // Tick 0 + 64, 128, 192, 256, 320 = 6 checkpoints
    assert.equal(replay.checkpoints.length, 6);

    const verification = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c));
    assert.equal(verification.valid, true, `Replay mismatch: ${JSON.stringify(verification.mismatches)}`);
    assert.equal(verification.mismatches.length, 0);
    assert.equal(verification.totalTicks, 320);
    assert.equal(verification.checkpointsChecked, 6);
    assert.equal(verification.finalHash, originalFinalHash);

    // Also verify ReplayPlayer reproduces exact same final hash step-by-step
    const player = new ReplayPlayer(replay, (c) => new SimulationEngine(c));
    while (!player.isFinished()) {
      player.stepNext();
    }
    assert.equal(player.getEngine().computeStateHash(), originalFinalHash);

    // Verify tamper detection: corrupting one checkpoint hash flags mismatch cleanly
    const tampered = {
      ...replay,
      checkpoints: replay.checkpoints.map((cp, i) =>
        i === 2 ? { ...cp, stateHash: 'deadbeefcafebabe' } : cp,
      ),
    };
    const tamperedResult = verifyReplayDeterminism(tampered, (c) => new SimulationEngine(c));
    assert.equal(tamperedResult.valid, false);
    assert.equal(tamperedResult.mismatches.length, 1);
  });
});

describe('Phase 2 Competitive Utilities, Drops/Pickups & Smoke-Exit Vision Asymmetry', () => {
  it('initializes legal 4-utility competitive full-buy loadouts for all 5v5 slots', () => {
    const engine = new SimulationEngine({ seed: 2026, teamSize: 5, mode: 'bomb_defusal' });
    const world = engine.getWorldState();
    assert.equal(world.agents.length, 10);

    for (let i = 0; i < world.agents.length; i++) {
      const a = world.agents[i]!;
      const slotIndex = i % 5;
      assert.ok(a.smokes <= UTILITY_MAX_PER_KIND.smoke);
      assert.ok(a.molotovs <= UTILITY_MAX_PER_KIND.molotov);
      assert.ok(a.hes <= UTILITY_MAX_PER_KIND.he);
      assert.ok(a.flashes <= UTILITY_MAX_PER_KIND.flash);
      assert.equal(getTotalUtilityCount(a), UTILITY_MAX_TOTAL);

      if (slotIndex <= 2) {
        assert.deepEqual(
          { s: a.smokes, m: a.molotovs, f: a.flashes, h: a.hes },
          { s: 1, m: 1, f: 2, h: 0 },
        );
      } else if (slotIndex === 3) {
        assert.deepEqual(
          { s: a.smokes, m: a.molotovs, f: a.flashes, h: a.hes },
          { s: 1, m: 1, f: 1, h: 1 },
        );
      } else {
        assert.deepEqual(
          { s: a.smokes, m: a.molotovs, f: a.flashes, h: a.hes },
          { s: 1, m: 0, f: 2, h: 1 },
        );
      }

      const obs = engine.getTeamStructuredObservation(a.id);
      assert.equal(obs.self.molotovs, a.molotovs);
      assert.equal(obs.self.hes, a.hes);
    }
  });

  it('enforces authentic Smoke-Exit Vision Asymmetry (outside defender sees smoke-pusher before pusher sees out) AND allows smoke-edge / fading-smoke visibility', () => {
    // Smoke centered at (0, 1.0, 0), radius = SMOKE_RADIUS (3.6m), opaque core = 0.78 * 3.6 = 2.808m
    // CT defender 12m north at (0, 0, -12) facing south (+Z, yaw = PI)
    // 1. T attacker at inner north edge of the DENSE opaque core (dist = opaqueR - 0.14):
    //    T's eye is still blinded inside dense core while leading front chest pokes into translucent edge!
    const smokeCenter = { x: 0, y: 1.0, z: 0 };
    const eyeDy = 1.62 - smokeCenter.y;
    const opaqueCoreR = SMOKE_RADIUS * 0.78;
    const targetEyeDist = opaqueCoreR - 0.14;
    const tEdgeZ = -Math.sqrt(targetEyeDist * targetEyeDist - eyeDy * eyeDy);

    const arena = createCompactArenaMap(
      [{ pos: { x: 0, y: 0, z: -12 }, yaw: Math.PI, zoneId: 'SITE_A' }],
      [{ pos: { x: 0, y: 0, z: tEdgeZ }, yaw: 0, zoneId: 'SITE_A' }],
    );

    const engine = new SimulationEngine(
      { seed: 313, mode: 'bomb_defusal', teamSize: 1, recordReplay: false },
      arena,
    );

    const world = engine.getWorldState();
    world.smokes.push({
      id: 1,
      ownerId: 1,
      pos: { ...smokeCenter },
      radius: SMOKE_RADIUS,
      remainingSeconds: 15,
      bloomProgress: 1,
    });
    // Mark T inside dense smoke core
    world.agents[1]!.inSmoke = true;

    const soundBus = new SoundBus();
    const intel = new TeamIntelBuffer();
    const obsRng = new SeededRng(313);

    const ctObs = buildTeamStructuredObservation(world, 0, arena, soundBus, intel, obsRng, TICK_RATE);
    const tObs = buildTeamStructuredObservation(world, 1, arena, soundBus, intel, obsRng, TICK_RATE);

    assert.equal(
      ctObs.visibleEnemies.length,
      1,
      'Outside CT defender MUST spot T attacker pushing out at the inner edge of dense smoke core',
    );
    assert.equal(ctObs.visibleEnemies[0]!.id, 1);
    assert.equal(ctObs.visibleEnemies[0]!.bodyVisible, true);
    assert.equal(ctObs.visibleEnemies[0]!.headVisible, false, 'T eye/head is still inside dense smoke core');
    assert.equal(
      tObs.visibleEnemies.length,
      0,
      'T attacker inside dense smoke core MUST NOT see CT defender 12m outside (vision range collapsed to 2.0m)',
    );

    // 2. Deep inside dense core (z = -0.5): NEITHER side can see the other
    world.agents[1]!.pos.z = -0.5;
    const ctObsDeep = buildTeamStructuredObservation(world, 0, arena, soundBus, intel, obsRng, TICK_RATE);
    const tObsDeep = buildTeamStructuredObservation(world, 1, arena, soundBus, intel, obsRng, TICK_RATE);
    assert.equal(ctObsDeep.visibleEnemies.length, 0);
    assert.equal(tObsDeep.visibleEnemies.length, 0);

    // 3. Wispy smoke-edge visibility (CS2 realistic non-wall smoke rim!):
    //    Enemy standing inside the translucent outer fringe (x = 3.15m, z = 0 -> inside 3.6m cloud, outside 2.81m opaque core)
    //    MUST be visible (NOT blocked like a concrete wall!), and grazing sightlines past the edge MUST see through!
    world.agents[1]!.pos.x = 3.15;
    world.agents[1]!.pos.z = 0;
    world.agents[1]!.inSmoke = false;
    const ctObsEdge = buildTeamStructuredObservation(world, 0, arena, soundBus, intel, obsRng, TICK_RATE);
    assert.equal(
      ctObsEdge.visibleEnemies.length,
      1,
      'Enemy standing in translucent outer smoke edge (3.15m of 3.6m cloud) MUST be visible!',
    );
    assert.equal(
      arena.hasLineOfSight(
        { x: 3.15, y: 1.62, z: -12 },
        { x: 3.15, y: 1.62, z: 12 },
        world.smokes,
      ),
      true,
      'Sightline grazing wispy outer smoke edge (3.15m off-center) MUST NOT be blocked like a solid wall',
    );

    // 4. Fading smoke (< 0.55s left) becomes see-through before vanishing completely!
    world.agents[1]!.pos.x = 0;
    world.agents[1]!.pos.z = 6.0;
    world.smokes[0]!.remainingSeconds = 0.4;
    const ctObsFade = buildTeamStructuredObservation(world, 0, arena, soundBus, intel, obsRng, TICK_RATE);
    assert.equal(
      ctObsFade.visibleEnemies.length,
      1,
      'Enemy behind a nearly-dissipated fading smoke (0.4s left) MUST be visible!',
    );
    world.smokes[0]!.remainingSeconds = 15;

    // 5. Once T exits fully outside smoke (z = -4.2, inSmoke = false): BOTH sides see each other
    world.agents[1]!.pos.z = -4.2;
    world.agents[1]!.inSmoke = false;
    const ctObsOut = buildTeamStructuredObservation(world, 0, arena, soundBus, intel, obsRng, TICK_RATE);
    const tObsOut = buildTeamStructuredObservation(world, 1, arena, soundBus, intel, obsRng, TICK_RATE);
    assert.equal(ctObsOut.visibleEnemies.length, 1);
    assert.equal(tObsOut.visibleEnemies.length, 1);
  });

  it('drops highest-value utility on death, supports voluntary dropUtility pass, and lets teammates pick up', () => {
    // 2v2 arena: CT-1 (id=0) faces T-1 (id=2); T-2 (id=3) is 2.6m east of T-1 facing west (yaw = PI/2)
    const arena = createCompactArenaMap(
      [
        { pos: { x: 0, y: 0, z: -5 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: -16, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
      ],
      [
        { pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }, // T-1 (id=2): 1 smoke, 1 molotov, 2 flashes
        { pos: { x: 2.6, y: 0, z: 0 }, yaw: Math.PI / 2, zoneId: 'SITE_A' }, // T-2 (id=3): faces -X toward T-1
      ],
    );

    const engine = new SimulationEngine(
      { seed: 414, mode: 'bomb_defusal', teamSize: 2, recordReplay: false },
      arena,
    );

    // First T-2 (id=3) spends its smoke (pitch up & throw slightly off-axis) so it has capacity (smokes=0, total=3)
    engine.step({ 3: { equipSlot: 4, turnYaw: -0.25, turnPitch: 0.2 } });
    engine.step({ 3: { fire: true } });
    assert.equal(engine.getWorldState().agents[3]!.smokes, 0);

    // CT-1 (id=0) kills T-1 (id=2) -> T-1 drops highest-value utility ('smoke') on death!
    for (let t = 0; t < 40; t++) {
      engine.step({ 0: { fire: true } });
      if (!engine.getWorldState().agents[2]!.alive) break;
    }
    const afterDeath = engine.getWorldState();
    assert.equal(afterDeath.agents[2]!.alive, false);
    assert.equal(afterDeath.droppedUtilities.length, 1);
    assert.equal(afterDeath.droppedUtilities[0]!.kind, 'smoke');
    assert.equal(afterDeath.droppedUtilities[0]!.source, 'death');

    // Dead agent skips 16-ray local scan (CPU speedup) while keeping legal aliveCounts & teammates
    const deadObs = engine.getTeamStructuredObservation(2);
    assert.deepEqual(deadObs.aliveCounts, { CT: 2, T: 1 });
    assert.deepEqual(deadObs.localRayDistances, []);
    assert.equal(deadObs.teammates.length, 1);

    // T-2 turns back west (+0.25 rad) toward (0,0,0) and sees dropped smoke in obs & radarBlips
    engine.step({ 3: { turnYaw: 0.25, turnPitch: -0.2 } });
    const t2Obs = engine.getTeamStructuredObservation(3);
    assert.equal(t2Obs.visibleDroppedUtilities.length, 1);
    assert.equal(t2Obs.visibleDroppedUtilities[0]!.kind, 'smoke');
    assert.ok(t2Obs.radarBlips.some((b) => b.kind === 'dropped_utility' && b.label === 'smoke'));

    // T-2 walks west over (0,0,0) and picks up T-1's dropped smoke
    for (let t = 0; t < 45; t++) {
      engine.step({ 3: { moveForward: 1 } });
      if (engine.getWorldState().agents[3]!.smokes === 1) break;
    }
    assert.equal(engine.getWorldState().agents[3]!.smokes, 1, 'Teammate should pick up dropped smoke');
    assert.equal(engine.getWorldState().droppedUtilities.length, 0);

    // Voluntary dropUtility test (5v5 so slot 4 CT AWP has molotovs=0 and can receive CT-1's dropped molotov!)
    const passArena = createCompactArenaMap(
      [
        { pos: { x: 0, y: 0, z: 0 }, yaw: -Math.PI / 2, zoneId: 'SITE_A' }, // CT-1 (id=0, faces +X)
        { pos: { x: -10, y: 0, z: -10 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: -12, y: 0, z: -10 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: -14, y: 0, z: -10 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 1.5, y: 0, z: 0 }, yaw: Math.PI / 2, zoneId: 'SITE_A' }, // CT-5 AWP (id=4, molotovs=0, right in front!)
      ],
      [
        { pos: { x: 0, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 2, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 4, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 6, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 8, y: 0, z: 18 }, yaw: 0, zoneId: 'SITE_A' },
      ],
    );
    const passEng = new SimulationEngine(
      { seed: 515, mode: 'bomb_defusal', teamSize: 5, recordReplay: false },
      passArena,
    );

    // CT-5 AWP (id=4) spends 1 flash so total utility drops from 4 -> 3 (free slot for molotov!)
    passEng.step({ 4: { equipSlot: 5, turnPitch: 0.2 } });
    passEng.step({ 4: { fire: true } });
    assert.equal(passEng.getWorldState().agents[4]!.molotovs, 0);
    assert.equal(getTotalUtilityCount(passEng.getWorldState().agents[4]!), 3);

    // CT-1 (id=0) equips slot 6 (molotov) and voluntarily drops it 1.1m ahead (+X) toward CT-5
    passEng.step({ 0: { equipSlot: 6 } });
    passEng.step({ 0: { dropUtility: true } });
    const afterVolDrop = passEng.getWorldState();
    assert.equal(afterVolDrop.agents[0]!.molotovs, 0);
    assert.equal(afterVolDrop.agents[0]!.activeSlot, 1);
    assert.equal(afterVolDrop.droppedUtilities.length, 1);
    assert.equal(afterVolDrop.droppedUtilities[0]!.kind, 'molotov');
    assert.equal(afterVolDrop.droppedUtilities[0]!.source, 'teammate_pass');

    // Wait >= 4 ticks handoff delay -> CT-5 picks up the passed molotov automatically!
    for (let t = 0; t < 10; t++) {
      passEng.step({});
    }
    assert.equal(passEng.getWorldState().agents[4]!.molotovs, 1, 'CT-5 should pick up passed molotov');
    assert.equal(passEng.getWorldState().droppedUtilities.length, 0);
  });

  it('executes Molotov burn, Smoke extinguish, and HE damage inside SimulationEngine with 100% deterministic replay', () => {
    // 5v5 arena so slot 3 CT (id=3) carries BOTH molotov + smoke + HE!
    // CT-4 (id=3) at (0,0,-6) faces south (+Z, yaw=PI) toward T-1 (id=5) at (0,0,0)
    const arena = createCompactArenaMap(
      [
        { pos: { x: -16, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: -14, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: -12, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: 0, y: 0, z: -6 }, yaw: Math.PI, zoneId: 'SITE_A' }, // CT-4 (id=3): 1 smoke, 1 molo, 1 flash, 1 he
        { pos: { x: -10, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
      ],
      [
        { pos: { x: 0, y: 0, z: 0 }, yaw: 0, zoneId: 'SITE_A' }, // T-1 (id=5) target at 6m
        { pos: { x: 16, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 14, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 12, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 10, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
      ],
    );

    const cfg = {
      ...DEFAULT_SIM_CONFIG,
      seed: 616,
      mode: 'bomb_defusal' as const,
      teamSize: 5,
      recordReplay: true,
      replayHashInterval: 32,
    };

    const engine = new SimulationEngine(cfg, arena);

    // 1. CT-4 aims slightly down & throws Molotov (slot 6) at T-1 (6m away)
    engine.step({ 3: { equipSlot: 6, turnPitch: -0.22 } });
    engine.step({ 3: { turnPitch: -0.18, fire: true } });
    assert.equal(engine.getWorldState().agents[3]!.molotovs, 0);

    // Step until fire ignites and burns T-1 for ~0.5s
    let ignited = false;
    let sawFireObs = false;
    for (let t = 0; t < 70; t++) {
      engine.step({});
      const w = engine.getWorldState();
      if (w.fires.length > 0) {
        ignited = true;
        const obs = engine.getTeamStructuredObservation(3);
        if (obs.visibleFires.length > 0 && obs.radarBlips.some((b) => b.kind === 'fire')) {
          sawFireObs = true;
        }
      }
    }
    assert.equal(ignited, true, 'Molotov should ignite a FireZone');
    assert.equal(sawFireObs, true, 'FireZone should appear in visibleFires & fire radarBlips');
    const hpAfterBurn = engine.getWorldState().agents[5]!.hp;
    assert.ok(hpAfterBurn < 100, `T-1 standing in fire should take burn damage, hp=${hpAfterBurn}`);

    // 2. CT-4 throws Smoke (slot 4) onto the exact same spot -> smoke blooms & extinguishes fire!
    engine.step({ 3: { equipSlot: 4 } });
    engine.step({ 3: { fire: true } });
    let sawExtinguish = false;
    for (let t = 0; t < 110; t++) {
      const res = engine.step({});
      if (res.audioStimuli.some((s) => s.kind === 'smoke_extinguish')) {
        sawExtinguish = true;
      }
      if (sawExtinguish && engine.getWorldState().fires.length === 0) break;
    }
    assert.equal(sawExtinguish, true, 'Blooming smoke should emit smoke_extinguish');
    assert.equal(engine.getWorldState().fires.length, 0, 'Smoke should extinguish overlapping FireZone');

    // 3. CT-4 throws HE (slot 7) at T-1 -> explodes & deals HE blast damage!
    const hpBeforeHe = engine.getWorldState().agents[5]!.hp;
    engine.step({ 3: { equipSlot: 7 } });
    engine.step({ 3: { fire: true } });
    let sawHeExplosion = false;
    for (let t = 0; t < 130; t++) {
      const res = engine.step({});
      if (res.audioStimuli.some((s) => s.kind === 'he_explode')) {
        sawHeExplosion = true;
      }
      if (sawHeExplosion) break;
    }
    assert.equal(sawHeExplosion, true, 'HE grenade should detonate and emit he_explode');
    assert.ok(engine.getWorldState().recentExplosions.length >= 1);
    const hpAfterHe = engine.getWorldState().agents[5]!.hp;
    assert.ok(
      hpAfterHe < hpBeforeHe,
      `HE blast should damage T-1 (before=${hpBeforeHe}, after=${hpAfterHe})`,
    );

    // 4. Verify 100% deterministic replay over Molotov + Smoke extinguish + HE + fires/dropped hash state!
    const finalHash = engine.computeStateHash();
    const replay = engine.exportReplay();
    const check = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c, arena));
    assert.equal(check.valid, true, `Phase 2 replay mismatch: ${JSON.stringify(check.mismatches)}`);
    assert.equal(check.mismatches.length, 0);
    assert.equal(check.finalHash, finalHash);
  });

  it('implements CS2 AWP right-click scope cycle (0->1->2->0), rising-edge stability, speed cap, accuracy, auto-unscope & replay determinism', () => {
    // 5v5 compact arena so agent 4 (CT-5) spawns with AWP at open center and agent 0 (CT-1) holds M4A1
    const arena = createCompactArenaMap(
      [
        { pos: { x: -16, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: -14, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: -12, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: -10, y: 0, z: -16 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: 0, y: 0, z: -12 }, yaw: Math.PI, zoneId: 'SITE_A' }, // CT-5 AWP (id=4) facing +Z
      ],
      [
        { pos: { x: 16, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 14, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 12, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 10, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 8, y: 0, z: 16 }, yaw: 0, zoneId: 'SITE_A' },
      ],
    );

    const cfg = {
      ...DEFAULT_SIM_CONFIG,
      seed: 777,
      mode: 'bomb_defusal' as const,
      teamSize: 5,
      recordReplay: true,
      replayHashInterval: 16,
    };
    const engine = new SimulationEngine(cfg, arena);

    // Initial AWP state: hipfire (scopeLevel=0), higher no-scope base spread (0.042)
    let awpObs = engine.getTeamStructuredObservation(4);
    assert.equal(awpObs.self.activeWeapon, 'awp');
    assert.equal(awpObs.self.scopeLevel, 0);
    assert.ok(
      Math.abs(awpObs.self.spreadCurrent - AWP_NOSCOPE_BASE_SPREAD) < 1e-9,
      `Expected unscoped AWP spread ${AWP_NOSCOPE_BASE_SPREAD}, got ${awpObs.self.spreadCurrent}`,
    );

    // Non-AWP rifle (CT-1, M4A1) ignores scope toggle
    engine.step({ 0: { scope: true }, 4: { scope: true } });
    assert.equal(engine.getTeamStructuredObservation(0).self.scopeLevel, 0);

    // Rising edge on AWP enters 1st zoom (1) with pinpoint spread (0.001)
    awpObs = engine.getTeamStructuredObservation(4);
    assert.equal(awpObs.self.scopeLevel, 1);
    assert.ok(
      Math.abs(awpObs.self.spreadCurrent - AWP_SCOPED_BASE_SPREAD) < 1e-9,
      `Expected scoped AWP spread ${AWP_SCOPED_BASE_SPREAD}, got ${awpObs.self.spreadCurrent}`,
    );
    assert.ok(awpObs.self.spreadCurrent < AWP_NOSCOPE_BASE_SPREAD * 0.05);

    // Holding scope: true across consecutive ticks MUST NOT flicker
    for (let t = 0; t < 5; t++) {
      engine.step({ 4: { scope: true } });
      assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 1);
    }

    // Release scope then press again -> 2nd zoom (2)
    engine.step({ 4: { scope: false } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 1);
    engine.step({ 4: { scope: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 2);

    // State hash strictly distinguishes scopeLevel
    const hashZoom2 = engine.computeStateHash();
    const clonedForHash = engine.getWorldState();
    clonedForHash.agents[4]!.scopeLevel = 0;
    assert.notEqual(computeWorldStateHash(clonedForHash), hashZoom2);

    // Release then press again -> returns to hipfire (0)
    engine.step({ 4: { scope: false } });
    engine.step({ 4: { scope: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 0);
    engine.step({ 4: { scope: false } });

    // Compare unscoped vs scoped AWP horizontal movement speed
    for (let t = 0; t < 24; t++) {
      engine.step({ 4: { moveForward: 1 } });
    }
    const unscopedSpeed = engine.getTeamStructuredObservation(4).self.speed2D;
    assert.ok(unscopedSpeed > 3.5, `Expected unscoped AWP run speed > 3.5 m/s, got ${unscopedSpeed}`);

    // Scope while running -> speed slows to <= SCOPED_MOVE_SPEED (2.2 m/s)
    engine.step({ 4: { moveForward: 1, scope: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 1);
    for (let t = 0; t < 32; t++) {
      engine.step({ 4: { moveForward: 1, scope: false } });
    }
    const scopedSpeed = engine.getTeamStructuredObservation(4).self.speed2D;
    assert.ok(
      scopedSpeed <= SCOPED_MOVE_SPEED + 0.05,
      `Expected scoped AWP speed <= ${SCOPED_MOVE_SPEED} m/s, got ${scopedSpeed}`,
    );

    // Firing AWP auto-unscopes to 0 and blocks re-scoping during bolt cooldown
    engine.step({ 4: { fire: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 0);
    engine.step({ 4: { scope: true } });
    assert.equal(
      engine.getTeamStructuredObservation(4).self.scopeLevel,
      0,
      'Must not allow scoping during AWP bolt cooldown',
    );
    engine.step({ 4: { scope: false } });

    // Wait out AWP bolt cooldown (1.45s = ~93 ticks), re-scope, then verify slot switch unscopes
    for (let t = 0; t < 96; t++) {
      engine.step({});
    }
    engine.step({ 4: { scope: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 1);
    engine.step({ 4: { scope: false, equipSlot: 2 } });
    assert.equal(engine.getTeamStructuredObservation(4).self.activeWeapon, 'usp');
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 0);

    // Switch back to AWP, re-scope, then trigger reload -> reload immediately unscopes
    engine.step({ 4: { equipSlot: 1 } });
    engine.step({ 4: { scope: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 1);
    engine.step({ 4: { scope: false, reload: true } });
    assert.equal(engine.getTeamStructuredObservation(4).self.reloading, true);
    assert.equal(engine.getTeamStructuredObservation(4).self.scopeLevel, 0);

    // Verify 100% deterministic replay with all scope transitions, speed caps, fire & reload
    const finalHash = engine.computeStateHash();
    const replay = engine.exportReplay();
    const check = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c, arena));
    assert.equal(check.valid, true, `AWP scope replay mismatch: ${JSON.stringify(check.mismatches)}`);
    assert.equal(check.mismatches.length, 0);
    assert.equal(check.finalHash, finalHash);
  });
});

describe('Buy Menu Action (buyItem) & Deterministic Replay', () => {
  it('switches primary weapons, enforces utility caps & buy window, refills armor, and replays deterministically', () => {
    const engine = new SimulationEngine({
      seed: 202607,
      mode: 'bomb_defusal',
      mapId: 'sandstone_dual',
      teamSize: 2,
      roundTimeSeconds: 115,
      recordReplay: true,
      replayHashInterval: 10,
    });

    // Agent 0 (CT) starts with m4a1 at CT_SPAWN
    const initAgent = engine.getWorldState().agents[0]!;
    assert.equal(initAgent.primaryWeapon, 'm4a1');

    // Buy AWP -> switches primaryWeapon, activeSlot=1, full ammo 5/30
    engine.step({ 0: { buyItem: 'awp' } });
    let a0 = engine.getWorldState().agents[0]!;
    assert.equal(a0.primaryWeapon, 'awp');
    assert.equal(a0.activeWeapon, 'awp');
    assert.equal(a0.activeSlot, 1);
    assert.equal(a0.guns.awp.ammo, WEAPON_SPECS.awp.magazine);
    assert.equal(a0.guns.awp.reserve, WEAPON_SPECS.awp.reserve);

    // Scope with AWP then buy AK-47 -> swaps immediately & unscopes to 0
    engine.step({ 0: { scope: true } });
    assert.equal(engine.getWorldState().agents[0]!.scopeLevel, 1);
    engine.step({ 0: { buyItem: 'ak47' } });
    a0 = engine.getWorldState().agents[0]!;
    assert.equal(a0.primaryWeapon, 'ak47');
    assert.equal(a0.activeWeapon, 'ak47');
    assert.equal(a0.scopeLevel, 0);
    assert.equal(a0.guns.ak47.ammo, WEAPON_SPECS.ak47.magazine);

    // Throw a smoke, then top up smoke + extra flashes up to UTILITY_MAX_PER_KIND & UTILITY_MAX_TOTAL
    engine.step({ 0: { equipSlot: 4 } });
    engine.step({ 0: { fire: true } });
    const afterThrow = engine.getWorldState().agents[0]!;
    assert.equal(afterThrow.smokes, 0);

    // Still inside CT_SPAWN & first 30s -> buying smoke refills back to 1
    engine.step({ 0: { buyItem: 'smoke' } });
    assert.equal(engine.getWorldState().agents[0]!.smokes, 1);

    // Attempting to buy a second smoke respects UTILITY_MAX_PER_KIND.smoke (1)
    engine.step({ 0: { buyItem: 'smoke' } });
    assert.equal(engine.getWorldState().agents[0]!.smokes, UTILITY_MAX_PER_KIND.smoke);

    // Total carried utilities never exceeds UTILITY_MAX_TOTAL (4)
    engine.step({ 0: { buyItem: 'flash' } });
    engine.step({ 0: { buyItem: 'flash' } });
    engine.step({ 0: { buyItem: 'he' } });
    engine.step({ 0: { buyItem: 'molotov' } });
    a0 = engine.getWorldState().agents[0]!;
    assert.ok(
      getTotalUtilityCount(a0) <= UTILITY_MAX_TOTAL,
      `Expected total utilities <= ${UTILITY_MAX_TOTAL}, got ${getTotalUtilityCount(a0)}`,
    );
    assert.ok(a0.flashes <= UTILITY_MAX_PER_KIND.flash);

    // Buying armor inside buy window keeps armor at 100
    engine.step({ 0: { buyItem: 'armor' } });
    assert.equal(engine.getWorldState().agents[0]!.armor, 100);

    // Verify 100% deterministic replay across all buyItem ticks
    const finalHash = engine.computeStateHash();
    const replay = engine.exportReplay();
    const check = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c));
    assert.equal(check.valid, true, `BuyItem replay mismatch: ${JSON.stringify(check.mismatches)}`);
    assert.equal(check.mismatches.length, 0);
    assert.equal(check.finalHash, finalHash);
  });

  it('tracks accurate actual HP damageDealt and awards CS2 >=40 dmg assists deterministically', () => {
    // 2v1 compact arena: T-1 (id 2) and T-2 (id 3) facing CT-1 (id 0) at 6m
    const arena = createCompactArenaMap(
      [
        { pos: { x: 0, y: 0, z: 0 }, yaw: Math.PI, zoneId: 'SITE_A' },
        { pos: { x: 18, y: 0, z: -18 }, yaw: Math.PI, zoneId: 'SITE_A' },
      ],
      [
        { pos: { x: 0, y: 0, z: 6 }, yaw: 0, zoneId: 'SITE_A' },
        { pos: { x: 0.4, y: 0, z: 6 }, yaw: 0.066, zoneId: 'SITE_A' },
      ],
    );

    const engine = new SimulationEngine(
      {
        seed: 8088,
        mode: 'bomb_defusal',
        teamSize: 2,
        recordReplay: true,
        replayHashInterval: 10,
      },
      arena,
    );

    // T-1 switches to USP (lower dmg per body shot) and lands >= 40 HP damage to CT-1 (id 0) without killing
    // Aim pitch slightly down (~-0.06 rad) toward CT-1 chest so shots don't 1-tap head
    engine.step({ 2: { equipSlot: 2, turnPitch: -0.05 }, 3: { turnPitch: -0.05 } });
    for (let t = 0; t < 45; t++) {
      const ct0 = engine.getWorldState().agents[0]!;
      if (ct0.hp <= 55) break;
      engine.step({ 2: { fire: t % 6 === 0 } });
    }
    const afterChip = engine.getWorldState();
    const ct0AfterChip = afterChip.agents[0]!;
    const t1AfterChip = afterChip.agents[2]!;
    assert.equal(ct0AfterChip.alive, true, 'CT-1 should still be alive after chip damage');
    assert.ok(
      t1AfterChip.damageDealt >= 40,
      `Expected T-1 to deal >= 40 HP chip damage, got ${t1AfterChip.damageDealt}`,
    );

    // Now T-2 (id 3) finishes CT-1 with AK-47 -> T-2 gets the kill, T-1 gets +1 assist!
    for (let t = 0; t < 35; t++) {
      if (!engine.getWorldState().agents[0]!.alive) break;
      engine.step({ 3: { fire: true } });
    }
    const afterKill = engine.getWorldState();
    const ct0Final = afterKill.agents[0]!;
    const t1Final = afterKill.agents[2]!;
    const t2Final = afterKill.agents[3]!;
    assert.equal(ct0Final.alive, false);
    assert.equal(ct0Final.deaths, 1);
    assert.equal(t2Final.kills, 1);
    assert.equal(t1Final.kills, 0);
    assert.equal(t1Final.assists, 1, 'T-1 must earn +1 assist for >= 40 damage prior to T-2 kill');
    assert.equal(t2Final.assists, 0);
    // Total actual HP damage dealt to a 100 HP target should equal 100 (zero overkill inflation)
    const totalActualDmg = t1Final.damageDealt + t2Final.damageDealt;
    assert.ok(
      Math.abs(totalActualDmg - 100) < 0.01,
      `Expected sum of actual HP damage dealt to 100 HP target == 100, got ${totalActualDmg}`,
    );

    // Deterministic replay verifies kills, assists, deaths, damageDealt
    const finalHash = engine.computeStateHash();
    const replay = engine.exportReplay();
    const check = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c, arena));
    assert.equal(check.valid, true, `Stats replay mismatch: ${JSON.stringify(check.mismatches)}`);
    assert.equal(check.finalHash, finalHash);
  });

  it('never fires a stray primary weapon shot when holding LMB across a utility throw', () => {
    const engine = new SimulationEngine({
      seed: 9099,
      mode: 'bomb_defusal',
      mapId: 'sandstone_dual',
      teamSize: 1,
      recordReplay: true,
      replayHashInterval: 10,
    });

    const initAmmo = engine.getWorldState().agents[0]!.guns.m4a1.ammo;
    // Equip smoke (slot 4)
    engine.step({ 0: { equipSlot: 4 } });
    assert.equal(engine.getWorldState().agents[0]!.activeWeapon, 'smoke');

    // Simulate a human holding LMB continuously for 40 ticks (~0.625s) while throwing smoke
    for (let t = 0; t < 40; t++) {
      engine.step({ 0: { fire: true } });
    }

    const afterHold = engine.getWorldState();
    const a0 = afterHold.agents[0]!;
    assert.equal(a0.smokes, 0, 'Smoke should have been thrown');
    assert.equal(a0.activeSlot, 1, 'Should auto-switch back to primary slot');
    assert.equal(a0.activeWeapon, 'm4a1');
    assert.equal(
      a0.guns.m4a1.ammo,
      initAmmo,
      `Primary weapon must NOT fire a stray shot while LMB is held after throwing utility (ammo ${a0.guns.m4a1.ammo}/${initAmmo})`,
    );

    // Release LMB for 1 tick, then press LMB again -> now primary gun fires cleanly!
    engine.step({ 0: { fire: false } });
    engine.step({ 0: { fire: true } });
    assert.equal(
      engine.getWorldState().agents[0]!.guns.m4a1.ammo,
      initAmmo - 1,
      'Primary weapon should fire normally after releasing LMB and completing post-throw draw cooldown',
    );

    // Verify 100% deterministic replay across the fire-release lock
    const finalHash = engine.computeStateHash();
    const replay = engine.exportReplay();
    const check = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c));
    assert.equal(check.valid, true, `Post-utility fire lock replay mismatch: ${JSON.stringify(check.mismatches)}`);
    assert.equal(check.finalHash, finalHash);
  });

  it('allows CS2-style free movement, look, jumping, weapon switch, and exit frags during round_end without altering locked score', () => {
    // 1v1 arena: T plants on Site A (0,0,0), CT starts 1.2m away and defuses while T stays alive -> CT wins round 1 ('round_end') with BOTH alive!
    const arena = createCompactArenaMap(
      [{ pos: { x: 1.2, y: 0, z: 0 }, yaw: Math.PI / 2, zoneId: 'SITE_A' }], // CT (id=0) faces -X toward T
      [{ pos: { x: 0, y: 0, z: 0 }, yaw: -Math.PI / 2, zoneId: 'SITE_A' }], // T (id=1) inside SITE_A facing +X toward CT
    );
    const engine = new SimulationEngine(
      { seed: 8822, mode: 'bomb_defusal', teamSize: 1, maxRounds: 4, recordReplay: true, replayHashInterval: 32 },
      arena,
    );

    // T plants bomb on Site A
    for (let t = 0; t < Math.ceil(PLANT_SECONDS * TICK_RATE) + 4; t++) {
      engine.step({ 1: { interact: true } });
      if (engine.getWorldState().bomb.status === 'planted') break;
    }
    assert.equal(engine.getWorldState().bomb.status, 'planted');

    // CT defuses planted bomb (within 2.4m defuse radius)
    for (let t = 0; t < Math.ceil(KIT_DEFUSE_SECONDS * TICK_RATE) + 8; t++) {
      engine.step({ 0: { interact: true } });
      if (engine.getWorldState().phase === 'round_end') break;
    }

    const roundEndStart = engine.getWorldState();
    assert.equal(roundEndStart.phase, 'round_end');
    assert.equal(roundEndStart.score.CT, 1);
    assert.equal(roundEndStart.score.T, 0);
    assert.equal(roundEndStart.roundWinner, 'CT');
    const ctStartPos = { ...roundEndStart.agents[0]!.pos };
    const ctStartYaw = roundEndStart.agents[0]!.yaw;
    const tStartPos = { ...roundEndStart.agents[1]!.pos };

    // During round_end: CT switches to knife, turns, jumps, and runs freely; T also moves freely!
    let ctAirborne = false;
    for (let t = 0; t < 48; t++) {
      engine.step({
        0: { equipSlot: t === 0 ? 3 : 0, moveForward: 1, turnYaw: 0.02, jump: t === 6 },
        1: { moveRight: 1 },
      });
      const w = engine.getWorldState();
      if (!w.agents[0]!.grounded) ctAirborne = true;
    }

    const midPostRound = engine.getWorldState();
    assert.equal(midPostRound.phase, 'round_end');
    assert.equal(midPostRound.agents[0]!.activeWeapon, 'knife', 'Player must be able to switch weapons during round_end');
    assert.equal(ctAirborne, true, 'Player must be able to jump during round_end');
    assert.ok(
      Math.hypot(midPostRound.agents[0]!.pos.x - ctStartPos.x, midPostRound.agents[0]!.pos.z - ctStartPos.z) > 1.5,
      'CT must move freely during round_end instead of freezing',
    );
    assert.ok(
      Math.abs(midPostRound.agents[0]!.yaw - ctStartYaw) > 0.4,
      'CT camera/yaw look must respond during round_end',
    );
    assert.ok(
      Math.hypot(midPostRound.agents[1]!.pos.x - tStartPos.x, midPostRound.agents[1]!.pos.z - tStartPos.z) > 1.0,
      'T must also move freely during round_end',
    );

    // Locked round score & winner must stay unchanged until round_end countdown finishes
    assert.equal(midPostRound.score.CT, 1);
    assert.equal(midPostRound.score.T, 0);
    assert.equal(midPostRound.roundWinner, 'CT');

    // Step remaining post-round timer -> clean transition to round 2!
    const remTicks = Math.ceil(ROUND_END_DELAY_SECONDS * TICK_RATE) + 4;
    for (let t = 0; t < remTicks; t++) {
      engine.step({});
      if (engine.getWorldState().round === 2) break;
    }
    const round2 = engine.getWorldState();
    assert.equal(round2.round, 2);
    assert.equal(round2.phase, 'live');
    assert.equal(round2.score.CT, 1);
    assert.equal(round2.score.T, 0);

    // Verify 100% deterministic replay across live -> round_end free-play -> round 2
    const finalHash = engine.computeStateHash();
    const replay = engine.exportReplay();
    const check = verifyReplayDeterminism(replay, (c) => new SimulationEngine(c, arena));
    assert.equal(check.valid, true, `Post-round free-play replay mismatch: ${JSON.stringify(check.mismatches)}`);
    assert.equal(check.finalHash, finalHash);
  });
});
