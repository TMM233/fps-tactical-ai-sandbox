import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FIXED_DT, TICK_RATE } from '../src/types/common.js';
import type { Team, WeaponId, ZoneId } from '../src/types/common.js';
import type { MapDefinition, MaterialKind } from '../src/types/map.js';
import { cloneEmptyAction } from '../src/types/action.js';
import type {
  AgentState,
  DroppedUtility,
  FireZone,
  SmokeCloud,
  ThrownProjectile,
  WorldState,
} from '../src/types/world.js';

import {
  SeededRng,
  angleDiff,
  dist2D,
  dist3D,
  dot3,
  forward2D,
  lookDir,
  pitchToTarget,
  rayIntersectAABB,
  rayIntersectAgent,
  rayIntersectSphere,
  resolveCircleVsAABB2D,
  right2D,
  wrapAngle,
  yawToTarget,
} from '../src/math/index.js';
import {
  GridMapBackend,
  STEP_HEIGHT,
  createAncientLineups,
  createInfernoLineups,
  createMapBackend,
  createSandstoneDualMap,
  createSandstoneLineups,
} from '../src/map/index.js';
import { findVisibleEnemies } from '../src/observation/obsBuilder.js';
import {
  AGENT_RADIUS,
  COUNTER_STRAFE_SPEED_THRESHOLD,
  FLASH_MAX_BLIND_SECONDS,
  HE_BLAST_RADIUS,
  HE_MAX_DAMAGE,
  MOLOTOV_DPS,
  MOLOTOV_DURATION,
  MOLOTOV_RADIUS,
  SMOKE_BLOOM_SECONDS,
  SMOKE_RADIUS,
  SOUND_RADII,
  SoundBus,
  STAND_EYE_HEIGHT,
  STAND_HEIGHT,
  UTILITY_DROP_PICKUP_DELAY_TICKS,
  WEAPON_SPECS,
  canPickupUtility,
  computeFlashBlindness,
  computeWeaponSpread,
  createInitialGuns,
  decayWeaponTimers,
  dropActiveUtility,
  dropHighestValueUtility,
  getHighestValueUtility,
  getTotalUtilityCount,
  getUtilityCount,
  pickupNearbyUtilities,
  resolveEquipSlot,
  resolveFireAction,
  resolveReload,
  solveBallisticThrow,
  startReload,
  throwUtility,
  updateAgentMovement,
  updateUtilities,
} from '../src/mechanics/index.js';
import type { SoundEmitPayload } from '../src/mechanics/index.js';

function makeTestAgent(overrides: Partial<AgentState> = {}): AgentState {
  const guns = createInitialGuns();
  return {
    id: 1,
    name: 'Bot-1',
    team: 'T',
    alive: true,
    pos: { x: 0, y: 0, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    crouched: false,
    walking: false,
    grounded: true,
    hp: 100,
    armor: 100,
    activeSlot: 1,
    primaryWeapon: 'ak47',
    activeWeapon: 'ak47',
    scopeLevel: 0,
    guns,
    smokes: 1,
    flashes: 1,
    molotovs: 1,
    hes: 1,
    utilityCooldown: 0,
    flashBlindness: 0,
    inSmoke: false,
    hasBomb: false,
    hasDefuseKit: false,
    kills: 0,
    assists: 0,
    deaths: 0,
    damageDealt: 0,
    respawnTimer: 0,
    spawnProtection: 0,
    lastShotTick: -100,
    lastHurtTick: -100,
    lastHurtFromAngle: 0,
    recoilAccum: 0,
    spreadCurrent: WEAPON_SPECS.ak47.baseSpread,
    counterStrafeReady: true,
    zoneId: 'MID',
    footstepTimer: 0,
    ...overrides,
  };
}

describe('Deterministic Math & Collision Primitives', () => {
  it('SeededRng is deterministic and round-trips state identically', () => {
    const a = new SeededRng(123456);
    const b = new SeededRng(123456);
    for (let i = 0; i < 50; i++) {
      assert.equal(a.next(), b.next());
    }
    const saved = a.getState();
    const seq1 = [a.next(), a.range(-5, 5), a.int(1, 10), a.gaussian()];
    a.setState(saved);
    const seq2 = [a.next(), a.range(-5, 5), a.int(1, 10), a.gaussian()];
    assert.deepEqual(seq1, seq2);
  });

  it('strict Three.js Y-up coordinate convention matches yaw/pitch/lookDir/right2D', () => {
    const d0 = lookDir(0, 0);
    assert.ok(Math.abs(d0.x) < 1e-9 && Math.abs(d0.y) < 1e-9 && Math.abs(d0.z + 1) < 1e-9);

    // Positive yaw turns LEFT (+PI/2 faces -X)
    const dLeft = lookDir(Math.PI / 2, 0);
    assert.ok(Math.abs(dLeft.x + 1) < 1e-9 && Math.abs(dLeft.z) < 1e-9);

    // yawToTarget round-trips with lookDir
    const from = { x: 2, y: 1, z: 5 };
    const to = { x: -4, y: 3, z: -7 };
    const yaw = yawToTarget(from, to);
    const pitch = pitchToTarget(from, to);
    const dir = lookDir(yaw, pitch);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const len = Math.hypot(dx, dy, dz);
    assert.ok(Math.abs(dir.x - dx / len) < 1e-9);
    assert.ok(Math.abs(dir.y - dy / len) < 1e-9);
    assert.ok(Math.abs(dir.z - dz / len) < 1e-9);

    // forward x up = right in XZ
    const f = forward2D(0.73);
    const r = right2D(0.73);
    assert.ok(Math.abs(f.x * r.x + f.z * r.z) < 1e-9);
    assert.ok(Math.abs(angleDiff(Math.PI - 0.1, -Math.PI + 0.1) - 0.2) < 1e-9);
    assert.ok(Math.abs(wrapAngle(Math.PI * 3) - Math.PI) < 1e-9);
  });

  it('ray-AABB, ray-sphere, ray-agent multi-hitbox, and circle push-out work accurately', () => {
    const aabbHit = rayIntersectAABB(
      { x: 0, y: 1, z: 5 },
      { x: 0, y: 0, z: -1 },
      { x: -1, y: 0, z: -1 },
      { x: 1, y: 2, z: 1 },
      20,
    );
    assert.ok(aabbHit !== null);
    assert.ok(Math.abs(aabbHit.t - 4) < 1e-6);
    assert.deepEqual(aabbHit.normal, { x: 0, y: 0, z: 1 });

    const sphereHit = rayIntersectSphere(
      { x: 0, y: 0, z: 10 },
      { x: 0, y: 0, z: -1 },
      { x: 0, y: 0, z: 0 },
      2,
      20,
    );
    assert.ok(sphereHit !== null);
    assert.ok(Math.abs(sphereHit.t - 8) < 1e-6);

    // Multi-hitbox standing vs crouched
    const targetPos = { x: 0, y: 0, z: -10 };
    const headHit = rayIntersectAgent(
      { x: 0, y: 1.62, z: 0 },
      { x: 0, y: 0, z: -1 },
      targetPos,
      0,
      false,
      25,
    );
    assert.equal(headHit?.region, 'head');

    const chestHit = rayIntersectAgent(
      { x: 0, y: 1.25, z: 0 },
      { x: 0, y: 0, z: -1 },
      targetPos,
      0,
      false,
      25,
    );
    assert.equal(chestHit?.region, 'chest');

    // Same 1.62m shot misses crouched target (max height 1.25m)
    const crouchMiss = rayIntersectAgent(
      { x: 0, y: 1.62, z: 0 },
      { x: 0, y: 0, z: -1 },
      targetPos,
      0,
      true,
      25,
    );
    assert.equal(crouchMiss, null);

    // 1.10m shot hits crouched head
    const crouchHead = rayIntersectAgent(
      { x: 0, y: 1.10, z: 0 },
      { x: 0, y: 0, z: -1 },
      targetPos,
      0,
      true,
      25,
    );
    assert.equal(crouchHead?.region, 'head');

    // Circle-vs-AABB push-out
    const pushed = resolveCircleVsAABB2D(0.9, 0, 0.36, -1, 1, -1, 1);
    assert.equal(pushed.collided, true);
    assert.ok(pushed.x >= 1 + 0.36 - 1e-6);
  });
});

describe('sandstone_dual Map Geometry, Connectivity & Ramps', () => {
  const map = createMapBackend('sandstone_dual');
  const def = map.def;

  it('defines all 11 semantic zones, both bomb sites, and generous spawn sets', () => {
    const expectedZones: ZoneId[] = [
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
    const zoneIds = new Set(def.zones.map((z) => z.id));
    for (const zid of expectedZones) {
      assert.ok(zoneIds.has(zid), `Missing zone ${zid}`);
    }
    assert.equal(def.zones.length, 11);
    assert.equal(def.bombSites.length, 2);
    assert.equal(def.ctSpawns.length, 5);
    assert.equal(def.tSpawns.length, 5);
    assert.ok(def.tdmSpawns.length >= 12);
    assert.ok(
      def.navNodes.length >= 65 && def.navNodes.length <= 130,
      `Expected 65..130 navNodes, got ${def.navNodes.length}`,
    );
  });

  it('BFS from T_SPAWN reaches all 11 zones, both bomb sites, and every nav node with unobstructed symmetric edges', () => {
    const tSpawnNode = map.nearestNavNode(def.tSpawns[0]!.pos);
    assert.equal(tSpawnNode.zoneId, 'T_SPAWN');

    const nodeById = new Map(def.navNodes.map((n) => [n.id, n]));
    const visited = new Set<number>([tSpawnNode.id]);
    const queue: number[] = [tSpawnNode.id];

    while (queue.length > 0) {
      const currId = queue.shift()!;
      const curr = nodeById.get(currId)!;
      for (const nextId of curr.neighbors) {
        const next = nodeById.get(nextId)!;
        assert.ok(
          next.neighbors.includes(currId),
          `Asymmetric nav edge ${currId} -> ${nextId}`,
        );
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push(nextId);
        }
      }
    }

    assert.equal(
      visited.size,
      def.navNodes.length,
      `NavGraph not fully connected: reached ${visited.size}/${def.navNodes.length} nodes`,
    );

    const reachedZones = new Set<ZoneId>();
    for (const id of visited) {
      reachedZones.add(nodeById.get(id)!.zoneId);
    }
    assert.equal(reachedZones.size, 11, 'BFS did not reach all 11 zones');
    assert.ok(reachedZones.has('SITE_A'));
    assert.ok(reachedZones.has('SITE_B'));

    // Verify bomb site centers are reachable and clear
    for (const site of def.bombSites) {
      const nearest = map.nearestNavNode(site.center);
      assert.ok(visited.has(nearest.id));
      assert.equal(map.zoneAt(site.center), site.zoneId);
      const resolved = map.resolveHorizontalMove(site.center, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
      assert.ok(
        dist2D(resolved, site.center) < 0.05,
        `Bomb site ${site.id} center overlaps a collider`,
      );
    }

    // Verify every nav node and edge is free of wall collisions
    for (const node of def.navNodes) {
      const checkNode = map.resolveHorizontalMove(node.pos, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
      assert.ok(
        dist2D(checkNode, node.pos) < 0.05,
        `NavNode ${node.id} at (${node.pos.x}, ${node.pos.z}) collides with wall`,
      );

      for (const nbId of node.neighbors) {
        if (nbId <= node.id) continue;
        const nb = nodeById.get(nbId)!;
        const steps = Math.max(4, Math.ceil(dist2D(node.pos, nb.pos) / 0.5));
        let prevY = node.pos.y;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const sx = node.pos.x + (nb.pos.x - node.pos.x) * t;
          const sz = node.pos.z + (nb.pos.z - node.pos.z) * t;
          const sy = map.groundHeight(sx, sz, prevY);
          assert.ok(
            Math.abs(sy - prevY) <= STEP_HEIGHT + 0.05,
            `Nav edge ${node.id}-${nbId} has unsteppable vertical jump`,
          );
          const resolved = map.resolveHorizontalMove(
            { x: sx, y: sy, z: sz },
            0,
            0,
            AGENT_RADIUS,
            STAND_HEIGHT,
          );
          assert.ok(
            dist2D(resolved, { x: sx, z: sz }) < 0.05,
            `Nav edge ${node.id}-${nbId} obstructed near (${sx.toFixed(1)}, ${sz.toFixed(1)})`,
          );
          prevY = sy;
        }
      }
    }
  });

  it('automated capsule walkability: real 0.36m capsule physically traverses EVERY directed nav edge (u -> v) without snagging walls or ramp sides', () => {
    const nodeById = new Map(def.navNodes.map((n) => [n.id, n]));
    let directedEdgesTested = 0;

    for (const u of def.navNodes) {
      for (const vId of u.neighbors) {
        const v = nodeById.get(vId)!;
        directedEdgesTested++;

        const startDist = dist2D(u.pos, v.pos);
        const stepSize = 0.08; // ~5.1 m/s at 64Hz
        const maxSteps = Math.ceil((startDist + 2.0) / stepSize) + 25;

        let pos = { x: u.pos.x, y: u.pos.y, z: u.pos.z };
        let arrived = false;

        for (let step = 0; step < maxSteps; step++) {
          const dx = v.pos.x - pos.x;
          const dz = v.pos.z - pos.z;
          const rem = Math.hypot(dx, dz);
          if (rem < 0.45 && Math.abs(pos.y - v.pos.y) <= STEP_HEIGHT + 0.1) {
            arrived = true;
            break;
          }
          const move = Math.min(stepSize, rem);
          const next = map.resolveHorizontalMove(
            pos,
            (dx / rem) * move,
            (dz / rem) * move,
            AGENT_RADIUS,
            STAND_HEIGHT,
          );
          const gh = map.groundHeight(next.x, next.z, next.y);
          pos = {
            x: next.x,
            y: Math.abs(next.y - gh) <= STEP_HEIGHT ? gh : next.y,
            z: next.z,
          };
        }

        assert.equal(
          arrived,
          true,
          `Capsule got stuck walking nav edge ${u.id} (${u.zoneId} ${u.pos.x.toFixed(1)},${u.pos.y.toFixed(1)},${u.pos.z.toFixed(1)}) -> ${v.id} (${v.zoneId} ${v.pos.x.toFixed(1)},${v.pos.y.toFixed(1)},${v.pos.z.toFixed(1)}), stopped at (${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)})`,
        );
      }
    }

    assert.ok(directedEdgesTested >= 250, `Expected >= 250 directed edges tested, got ${directedEdgesTested}`);

    // Verify nearestNavNode near CT Spawn dividing walls ALWAYS picks a same-side node (clear LOS)
    const wallSideProbes = [
      { x: -2.2, y: 0, z: -23.0 }, // east face of wall_ct_site_divider
      { x: -5.0, y: 0, z: -23.0 }, // west face of wall_ct_site_divider
      { x: -1.8, y: 0, z: -21.2 }, // inner CT Spawn L-corner north of baffle_ct_mid_spawn
      { x: -1.8, y: 0, z: -18.2 }, // south face of baffle_ct_mid_spawn
    ];
    for (const p of wallSideProbes) {
      const n = map.nearestNavNode(p);
      assert.equal(
        map.hasLineOfSight(
          { x: p.x, y: p.y + 1.0, z: p.z },
          { x: n.pos.x, y: n.pos.y + 1.0, z: n.pos.z },
        ),
        true,
        `nearestNavNode for (${p.x}, ${p.z}) picked node ${n.id} (${n.pos.x}, ${n.pos.z}) across a wall!`,
      );
    }
  });

  it('no CT, T, or TDM spawn is inside a wall and all match ground height', () => {
    const allSpawns = [...def.ctSpawns, ...def.tSpawns, ...def.tdmSpawns];
    for (let i = 0; i < allSpawns.length; i++) {
      const sp = allSpawns[i]!;
      const gh = map.groundHeight(sp.pos.x, sp.pos.z, sp.pos.y);
      assert.ok(
        Math.abs(gh - sp.pos.y) < 0.05,
        `Spawn #${i} y=${sp.pos.y} disagrees with groundHeight=${gh}`,
      );
      const resolved = map.resolveHorizontalMove(sp.pos, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
      assert.ok(
        dist2D(resolved, sp.pos) < 0.02,
        `Spawn #${i} at (${sp.pos.x}, ${sp.pos.z}) is inside/clipping a wall`,
      );
      assert.equal(map.zoneAt(sp.pos), sp.zoneId);
    }
  });

  it('enforces >= 3.0m multi-tier vertical relief, authentic Dust2 B-zone elevation (B Window & B Tunnel >= 1.2m above B Doors), ZERO spawn-to-spawn LOS, and ZERO SITE_A <-> SITE_B LOS', () => {
    const ys = def.navNodes.map((n) => n.pos.y);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    assert.ok(minY <= 0.1, `Expected lowest tier <= 0.1m, got ${minY}`);
    assert.ok(maxY >= 3.1, `Expected highest tier >= 3.1m, got ${maxY}`);
    assert.ok(maxY - minY >= 3.0, `Expected elevation span >= 3.0m, got ${maxY - minY}`);

    // Authentic Dust2 B-zone relief: B Window (1.8m) & Upper B Tunnel (1.8m) >= 1.2m above B Doors (<= 0.4m)
    const bWindowY = map.groundHeight(-13.0, -23.0, 2.0);
    const bTunnelY = map.groundHeight(-25.0, 4.0, 2.0);
    const bDoorsY = map.groundHeight(-12.6, -14.1, 0.5);
    const siteBY = map.groundHeight(-25.0, -23.0, 0.5);
    const siteBPlatY = map.groundHeight(-31.0, -30.8, 2.0);

    assert.ok(Math.abs(bWindowY - 1.8) < 0.05, `Expected B Window sill at 1.8m, got ${bWindowY}`);
    assert.ok(Math.abs(bTunnelY - 1.8) < 0.05, `Expected Upper B Tunnel at 1.8m, got ${bTunnelY}`);
    assert.ok(bDoorsY <= 0.4 + 1e-4, `Expected low B Doors <= 0.4m, got ${bDoorsY}`);
    assert.ok(Math.abs(siteBY - 0.4) < 0.05, `Expected SITE_B floor at 0.4m, got ${siteBY}`);
    assert.ok(Math.abs(siteBPlatY - 1.6) < 0.05, `Expected SITE_B back-site plat at 1.6m, got ${siteBPlatY}`);
    assert.ok(
      bWindowY - bDoorsY >= 1.2,
      `B Window (${bWindowY}m) must be >= 1.2m higher than B Doors (${bDoorsY}m)`,
    );
    assert.ok(
      bTunnelY - bDoorsY >= 1.2,
      `Upper B Tunnel (${bTunnelY}m) must be >= 1.2m higher than B Doors (${bDoorsY}m)`,
    );

    // Zero direct line-of-sight between ANY CT spawn and ANY T spawn at tick 0
    for (let i = 0; i < def.ctSpawns.length; i++) {
      const ct = def.ctSpawns[i]!;
      const ctEye = { x: ct.pos.x, y: ct.pos.y + STAND_EYE_HEIGHT, z: ct.pos.z };
      for (let j = 0; j < def.tSpawns.length; j++) {
        const t = def.tSpawns[j]!;
        const tEye = { x: t.pos.x, y: t.pos.y + STAND_EYE_HEIGHT, z: t.pos.z };
        assert.equal(
          map.hasLineOfSight(ctEye, tEye),
          false,
          `Direct spawn-to-spawn LOS leak between ctSpawn[${i}] and tSpawn[${j}]`,
        );
      }
    }

    // Dense full-zone sweep across the ENTIRE T_SPAWN terrace vs ENTIRE CT_SPAWN zone
    // so stepping sideways inside either spawn can NEVER snipe into enemy spawn!
    for (let tx = -32; tx <= 32; tx += 2.0) {
      for (let tz = 22.0; tz <= 32.0; tz += 2.0) {
        const ty = map.groundHeight(tx, tz, 3.5);
        const tEye = { x: tx, y: ty + STAND_EYE_HEIGHT, z: tz };
        for (let cx = -11.5; cx <= 11.5; cx += 1.5) {
          for (let cz = -32.0; cz <= -21.0; cz += 2.0) {
            const cy = map.groundHeight(cx, cz, 3.5);
            const cEye = { x: cx, y: cy + STAND_EYE_HEIGHT, z: cz };
            assert.equal(
              map.hasLineOfSight(tEye, cEye),
              false,
              `Full-zone spawn LOS crack: T_SPAWN (${tx},${tz}) -> CT_SPAWN (${cx},${cz})`,
            );
          }
        }
      }
    }

    // Zero direct line-of-sight between ANY navNode in SITE_A and ANY navNode in SITE_B
    const siteANodes = def.navNodes.filter((n) => n.zoneId === 'SITE_A');
    const siteBNodes = def.navNodes.filter((n) => n.zoneId === 'SITE_B');
    assert.ok(siteANodes.length >= 6 && siteBNodes.length >= 6);
    for (const a of siteANodes) {
      const eyeA = { x: a.pos.x, y: a.pos.y + STAND_EYE_HEIGHT, z: a.pos.z };
      for (const b of siteBNodes) {
        const eyeB = { x: b.pos.x, y: b.pos.y + STAND_EYE_HEIGHT, z: b.pos.z };
        assert.equal(
          map.hasLineOfSight(eyeA, eyeB),
          false,
          `Direct SITE_A <-> SITE_B LOS leak between node ${a.id} and node ${b.id}`,
        );
      }
    }
  });

  it('allows smooth grounded traversal up and down all multi-tier ramps across all 3 lanes', () => {
    const walkStraight = (
      start: { x: number; y: number; z: number },
      yaw: number,
      ticks: number,
    ) => {
      const agent = makeTestAgent({
        pos: { x: start.x, y: start.y, z: start.z },
        yaw,
        zoneId: map.zoneAt(start),
      });
      const act = cloneEmptyAction();
      act.moveForward = 1;
      let airTicks = 0;
      let peakY = start.y;
      for (let i = 0; i < ticks; i++) {
        updateAgentMovement(agent, act, map, FIXED_DT);
        if (!agent.grounded) airTicks++;
        if (agent.pos.y > peakY) peakY = agent.pos.y;
      }
      return { agent, airTicks, peakY };
    };

    // 1. A_LONG Pit (0.0m) UP broad A Long ramp to SITE_A (3.2m) and back DOWN
    const upALong = walkStraight({ x: 28.5, y: 0.0, z: -1.5 }, 0, 260);
    assert.ok(Math.abs(upALong.agent.pos.y - 3.2) < 0.05, `A_LONG up failed: y=${upALong.agent.pos.y}`);
    assert.equal(upALong.agent.zoneId, 'SITE_A');
    assert.equal(upALong.airTicks, 0);

    const downALong = walkStraight({ x: 28.5, y: 3.2, z: -16.5 }, Math.PI, 260);
    assert.ok(Math.abs(downALong.agent.pos.y - 0.0) < 0.05, `A_LONG down failed: y=${downALong.agent.pos.y}`);
    assert.equal(downALong.airTicks, 0);

    // 2. MID (1.4m) UP narrow A_SHORT stairs (2.8m) and onto SITE_A (3.2m)
    const upAShort = walkStraight({ x: 16.6, y: 1.4, z: 9.0 }, 0, 420);
    assert.ok(Math.abs(upAShort.agent.pos.y - 3.2) < 0.05, `A_SHORT up failed: y=${upAShort.agent.pos.y}`);
    assert.equal(upAShort.agent.zoneId, 'SITE_A');
    assert.equal(upAShort.airTicks, 0);

    // 3. CT_SPAWN (0.0m) UP CT_to_A ramp to SITE_A (3.2m)
    const upCtA = walkStraight({ x: 3.0, y: 0.0, z: -28.0 }, -Math.PI / 2, 220);
    assert.ok(Math.abs(upCtA.agent.pos.y - 3.2) < 0.05, `CT_to_A up failed: y=${upCtA.agent.pos.y}`);
    assert.equal(upCtA.agent.zoneId, 'SITE_A');
    assert.equal(upCtA.airTicks, 0);

    // 4. T_SPAWN (3.2m) DOWN T_MID slope to MID (1.4m), then MID (1.4m) DOWN Mid slope to CT_MID (0.0m)
    const downTMid = walkStraight({ x: 0.0, y: 3.2, z: 22.0 }, 0, 180);
    assert.ok(Math.abs(downTMid.agent.pos.y - 1.4) < 0.05, `T_MID down failed: y=${downTMid.agent.pos.y}`);
    assert.equal(downTMid.airTicks, 0);

    const downMid = walkStraight({ x: -2.1, y: 1.4, z: 1.5 }, 0, 210);
    assert.ok(Math.abs(downMid.agent.pos.y - 0.0) < 0.05, `MID->CT_MID down failed: y=${downMid.agent.pos.y}`);
    assert.equal(downMid.agent.zoneId, 'CT_MID');
    assert.equal(downMid.airTicks, 0);

    // 5. Elevated B Window traversal: CT (0.0m) -> ramp_b_window_ct -> sill (1.8m) -> ramp_b_window_site -> SITE_B (0.4m)
    const overBWindow = walkStraight({ x: -5.8, y: 0.0, z: -23.0 }, Math.PI / 2, 230);
    assert.ok(overBWindow.peakY >= 1.78, `Expected B Window sill climb to 1.8m, peakY=${overBWindow.peakY}`);
    assert.ok(Math.abs(overBWindow.agent.pos.y - 0.4) < 0.05, `B Window descent into SITE_B failed: y=${overBWindow.agent.pos.y}`);
    assert.equal(overBWindow.agent.zoneId, 'SITE_B');
    assert.equal(overBWindow.airTicks, 0);

    // Reverse B Window traversal: SITE_B (0.4m) -> sill (1.8m) -> CT_SPAWN (0.0m)
    const outBWindow = walkStraight({ x: -19.2, y: 0.4, z: -23.0 }, -Math.PI / 2, 220);
    assert.ok(outBWindow.peakY >= 1.78, `Expected reverse B Window sill climb to 1.8m, peakY=${outBWindow.peakY}`);
    assert.ok(Math.abs(outBWindow.agent.pos.y - 0.0) < 0.05, `Reverse B Window to CT failed: y=${outBWindow.agent.pos.y}`);
    assert.equal(outBWindow.airTicks, 0);

    // Low B Doors traversal: CT_MID (0.0m) -> ramp_b_doors -> SITE_B (0.4m)
    const throughBDoors = walkStraight({ x: -10.5, y: 0.0, z: -14.1 }, Math.PI / 2, 100);
    assert.ok(Math.abs(throughBDoors.agent.pos.y - 0.4) < 0.05, `B Doors traversal failed: y=${throughBDoors.agent.pos.y}`);
    assert.equal(throughBDoors.agent.zoneId, 'SITE_B');
    assert.equal(throughBDoors.airTicks, 0);

    // SITE_B (0.4m) UP to Back-Site Plat (1.6m)
    const upBPlat = walkStraight({ x: -21.5, y: 0.4, z: -29.2 }, Math.PI / 2, 130);
    assert.ok(Math.abs(upBPlat.agent.pos.y - 1.6) < 0.05, `SITE_B Plat up failed: y=${upBPlat.agent.pos.y}`);
    assert.equal(upBPlat.airTicks, 0);

    // 6. T_SPAWN (3.2m) DOWN B_TUNNEL entry (1.8m), and Upper B_TUNNEL (1.8m) DOWN to SITE_B (0.4m)
    const downBTEntry = walkStraight({ x: -24.8, y: 3.2, z: 22.5 }, 0, 140);
    assert.ok(Math.abs(downBTEntry.agent.pos.y - 1.8) < 0.05, `T->B_TUNNEL down failed: y=${downBTEntry.agent.pos.y}`);
    assert.equal(downBTEntry.airTicks, 0);

    const downBTExit = walkStraight({ x: -25.0, y: 1.8, z: -3.0 }, 0, 200);
    assert.ok(Math.abs(downBTExit.agent.pos.y - 0.4) < 0.05, `B_TUNNEL->SITE_B down failed: y=${downBTExit.agent.pos.y}`);
    assert.equal(downBTExit.agent.zoneId, 'SITE_B');
    assert.equal(downBTExit.airTicks, 0);
  });

  it('has zero recessed <1.1m sunken trenches, wall-vs-ramp ditches, or trapped capsule pockets across the entire map', () => {
    const STEP_NAV = 0.45;
    const walkableFloorY = (x: number, z: number): number => {
      let y = def.floorY;
      for (const r of def.ramps) {
        if (x >= r.minX - 1e-4 && x <= r.maxX + 1e-4 && z >= r.minZ - 1e-4 && z <= r.maxZ + 1e-4) {
          const t =
            r.axis === 'x'
              ? Math.max(0, Math.min(1, (x - r.minX) / (r.maxX - r.minX)))
              : Math.max(0, Math.min(1, (z - r.minZ) / (r.maxZ - r.minZ)));
          const ry = r.yAtMin + (r.yAtMax - r.yAtMin) * t;
          if (ry > y) y = ry;
        }
      }
      for (const b of def.boxes) {
        if (
          b.blocksMove &&
          b.id.startsWith('slab_') &&
          x >= b.min.x - 1e-4 &&
          x <= b.max.x + 1e-4 &&
          z >= b.min.z - 1e-4 &&
          z <= b.max.z + 1e-4
        ) {
          if (b.max.y > y) y = b.max.y;
        }
      }
      return y;
    };

    const isClearOfSolidGeometry = (x: number, y: number, z: number, radius: number): boolean => {
      const rSq = radius * radius - 1e-6;
      for (const b of def.boxes) {
        if (!b.blocksMove) continue;
        if (b.max.y <= y + STEP_NAV) continue;
        if (b.min.y >= y + STAND_HEIGHT - 0.05) continue;
        const cx = Math.max(b.min.x, Math.min(b.max.x, x));
        const cz = Math.max(b.min.z, Math.min(b.max.z, z));
        const dx = x - cx;
        const dz = z - cz;
        if (dx * dx + dz * dz < rSq) return false;
      }
      for (const r of def.ramps) {
        const cx = Math.max(r.minX, Math.min(r.maxX, x));
        const cz = Math.max(r.minZ, Math.min(r.maxZ, z));
        const dx = x - cx;
        const dz = z - cz;
        if (dx * dx + dz * dz >= rSq) continue;
        const t =
          r.axis === 'x'
            ? Math.max(0, Math.min(1, (cx - r.minX) / (r.maxX - r.minX)))
            : Math.max(0, Math.min(1, (cz - r.minZ) / (r.maxZ - r.minZ)));
        const ry = r.yAtMin + (r.yAtMax - r.yAtMin) * t;
        if (ry > y + STEP_NAV) return false;
      }
      return true;
    };

    // Explicitly verify the 3 sealed spots are flush (no 0.6m Mid/A_SHORT trench, 0.8m A_DOORS pit, or 1.0m SITE_B ditch)
    assert.ok(walkableFloorY(14.2, 1.0) >= 1.39, 'Mid/A_SHORT X=13.9..14.5 gap must be flush with slab_mid (1.4m)');
    assert.ok(walkableFloorY(14.2, -3.0) > 0.7, 'Mid slope X=13.9..14.5 must be flush with ramp_mid_slope');
    assert.equal(isClearOfSolidGeometry(14.1, 0.0, 14.0, 0.02), false, 'A_DOORS X=13.7..14.5 north pit must be sealed');
    assert.equal(isClearOfSolidGeometry(14.1, 0.0, 19.2, 0.02), false, 'A_DOORS X=13.7..14.5 south pit must be sealed');
    assert.ok(walkableFloorY(-26.0, -32.5) >= 1.2, 'SITE_B north wall Z=-33..-32 must be flush with ramp_site_b_plat');

    const dirs: ReadonlyArray<readonly [number, number]> = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [0.7071, 0.7071],
      [0.7071, -0.7071],
      [-0.7071, 0.7071],
      [-0.7071, -0.7071],
    ];

    const violations: string[] = [];
    for (let x = -34.75; x <= 34.75; x += 0.25) {
      for (let z = -32.75; z <= 32.75; z += 0.25) {
        const y = walkableFloorY(x, z);
        if (!isClearOfSolidGeometry(x, y, z, AGENT_RADIUS)) continue;

        // 1. No recessed slot narrower than ~1.1m between opposite elevated slabs/ramps
        const hE = walkableFloorY(x + 0.55, z);
        const hW = walkableFloorY(x - 0.55, z);
        const hN = walkableFloorY(x, z - 0.55);
        const hS = walkableFloorY(x, z + 0.55);
        if ((hE > y + STEP_NAV && hW > y + STEP_NAV) || (hN > y + STEP_NAV && hS > y + STEP_NAV)) {
          violations.push(`recessed_trench@(${x},${y.toFixed(2)},${z})`);
          continue;
        }

        // 2. No narrow wall-vs-elevated-ramp/slab ditch narrower than ~1.1m
        const wE = !isClearOfSolidGeometry(x + 0.55, y, z, 0.02);
        const wW = !isClearOfSolidGeometry(x - 0.55, y, z, 0.02);
        const wN = !isClearOfSolidGeometry(x, y, z - 0.55, 0.02);
        const wS = !isClearOfSolidGeometry(x, y, z + 0.55, 0.02);
        if (
          (wE && hW > y + STEP_NAV) ||
          (wW && hE > y + STEP_NAV) ||
          (wN && hS > y + STEP_NAV) ||
          (wS && hN > y + STEP_NAV)
        ) {
          violations.push(`wall_ramp_ditch@(${x},${y.toFixed(2)},${z})`);
          continue;
        }

        // 3. Capsule escape check at 0.5m resolution: every clear floor point must allow >=2 escape directions
        if (Math.round(x * 2) === x * 2 && Math.round(z * 2) === z * 2) {
          let freeDirs = 0;
          for (const [dx, dz] of dirs) {
            let cur = { x, y, z };
            for (let s = 0; s < 5; s++) {
              cur = map.resolveHorizontalMove(cur, dx * 0.12, dz * 0.12, AGENT_RADIUS, STAND_HEIGHT);
              cur.y = map.groundHeight(cur.x, cur.z, cur.y);
            }
            if (Math.hypot(cur.x - x, cur.z - z) > 0.42) freeDirs++;
          }
          if (freeDirs <= 1) {
            violations.push(`trapped_pocket@(${x},${y.toFixed(2)},${z},free=${freeDirs})`);
          }
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found ${violations.length} sunken trenches/ditches/pockets: ${violations.slice(0, 8).join(', ')}`,
    );
  });

  it('creates isolated map instances via createSandstoneDualMap / createMapBackend and all sightlines are clear', () => {
    const m1 = new GridMapBackend(createSandstoneDualMap());
    const m2 = createMapBackend('sandstone_dual');
    assert.notEqual(m1, m2);
    assert.notEqual(m1.def, m2.def);
    // Mid doors clear tactical peek sightline from MID (-2.1, z=4.5) to CT_MID (-2.1, z=-13.5)
    assert.equal(
      m1.hasLineOfSight({ x: -2.1, y: 3.02, z: 4.5 }, { x: -2.1, y: 1.62, z: -13.5 }),
      true,
    );
    for (let i = 0; i < m1.def.sightlines.length; i++) {
      const s = m1.def.sightlines[i]!;
      assert.equal(
        m1.hasLineOfSight(s.fromPos, s.lookPoint),
        true,
        `Sightline #${i} (${s.fromZone} -> ${s.toZone}) is obstructed`,
      );
    }
    for (const z of m1.def.zones) {
      for (const tp of [z.center, ...z.tacticalPoints]) {
        const res = m1.resolveHorizontalMove(tp, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
        assert.ok(
          dist2D(res, tp) < 0.05,
          `Zone ${z.id} point (${tp.x}, ${tp.z}) overlaps wall`,
        );
      }
    }
  });
});

describe('Competitive FPS Movement, Counter-Strafing & Footsteps', () => {
  const map = createMapBackend('sandstone_dual');

  it('counter-strafing reaches counterStrafeReady rapidly and dramatically lowers weapon spread vs running', () => {
    const runner = makeTestAgent({
      pos: { x: -4, y: 1.4, z: 3.5 },
      yaw: 0,
      activeWeapon: 'ak47',
    });

    // Accelerate right (moveRight = +1) for 0.5s to reach full AK run speed
    const strafeRight = cloneEmptyAction();
    strafeRight.moveRight = 1;
    for (let i = 0; i < 32; i++) {
      updateAgentMovement(runner, strafeRight, map, FIXED_DT);
    }

    const runningSpeed = Math.hypot(runner.vel.x, runner.vel.z);
    const runningSpread = computeWeaponSpread(runner, WEAPON_SPECS.ak47);
    assert.ok(runningSpeed > 4.0, `Expected full run speed > 4.0, got ${runningSpeed}`);
    assert.equal(runner.counterStrafeReady, false);

    // Clone state for passive release vs active counter-strafe comparison
    const passiveAgent = makeTestAgent({
      ...runner,
      pos: { ...runner.pos },
      vel: { ...runner.vel },
      guns: createInitialGuns(),
    });
    const counterAgent = makeTestAgent({
      ...runner,
      pos: { ...runner.pos },
      vel: { ...runner.vel },
      guns: createInitialGuns(),
    });

    const neutral = cloneEmptyAction();
    const strafeLeft = cloneEmptyAction();
    strafeLeft.moveRight = -1;

    let counterReadyTick = -1;
    let passiveReadyTick = -1;

    for (let tick = 1; tick <= 24; tick++) {
      updateAgentMovement(counterAgent, strafeLeft, map, FIXED_DT);
      updateAgentMovement(passiveAgent, neutral, map, FIXED_DT);

      if (counterReadyTick < 0 && counterAgent.counterStrafeReady) {
        counterReadyTick = tick;
      }
      if (passiveReadyTick < 0 && passiveAgent.counterStrafeReady) {
        passiveReadyTick = tick;
      }
    }

    assert.ok(
      counterReadyTick > 0 && counterReadyTick <= 8,
      `Counter-strafe should reach ready in <= 8 ticks (~0.125s), got ${counterReadyTick}`,
    );
    assert.ok(
      counterReadyTick < passiveReadyTick,
      `Counter-strafe (${counterReadyTick} ticks) must beat passive release (${passiveReadyTick} ticks)`,
    );

    // Re-run counterAgent to exact counterReadyTick and compare spread
    const freshCounter = makeTestAgent({
      ...runner,
      pos: { ...runner.pos },
      vel: { ...runner.vel },
      guns: createInitialGuns(),
    });
    for (let tick = 1; tick <= counterReadyTick; tick++) {
      updateAgentMovement(freshCounter, strafeLeft, map, FIXED_DT);
    }
    assert.equal(freshCounter.counterStrafeReady, true);
    assert.ok(Math.hypot(freshCounter.vel.x, freshCounter.vel.z) <= COUNTER_STRAFE_SPEED_THRESHOLD);

    const counterSpread = computeWeaponSpread(freshCounter, WEAPON_SPECS.ak47);
    assert.ok(
      counterSpread < runningSpread * 0.2,
      `Expected counter-strafe spread (${counterSpread}) << running spread (${runningSpread})`,
    );
  });

  it('Shift-walk emits 0 footsteps while normal running emits periodic footsteps', () => {
    const walker = makeTestAgent({ pos: { x: 0, y: 2.51, z: 18 }, yaw: 0 });
    const runner = makeTestAgent({ pos: { x: 0, y: 2.51, z: 18 }, yaw: 0 });

    const walkSounds: SoundEmitPayload[] = [];
    const runSounds: SoundEmitPayload[] = [];

    const walkAct = cloneEmptyAction();
    walkAct.moveForward = 1;
    walkAct.walk = true;

    const runAct = cloneEmptyAction();
    runAct.moveForward = 1;
    runAct.walk = false;

    // Simulate 2.0 seconds (128 ticks)
    for (let i = 0; i < 128; i++) {
      updateAgentMovement(walker, walkAct, map, FIXED_DT, (s) => walkSounds.push(s));
      updateAgentMovement(runner, runAct, map, FIXED_DT, (s) => runSounds.push(s));
    }

    const walkFootsteps = walkSounds.filter((s) => s.kind === 'footstep');
    const runFootsteps = runSounds.filter((s) => s.kind === 'footstep');

    assert.equal(walkFootsteps.length, 0, 'Shift-walk must emit 0 footsteps');
    assert.ok(
      runFootsteps.length >= 4,
      `Running for 2s should emit >= 4 footsteps, got ${runFootsteps.length}`,
    );
    assert.ok(walker.pos.z < 14, 'Shift-walker should still move forward noticeably');
    assert.ok(runner.pos.z < walker.pos.z, 'Runner should cover more distance than Shift-walker');
  });
});

describe('Combat Mechanics (Weapons, Armor, Hitboxes, Spawn Protection, Reload)', () => {
  const map = createMapBackend('sandstone_dual');

  it('AK-47 delivers guaranteed 1-tap headshot even against 100 armor', () => {
    const shooter = makeTestAgent({
      id: 1,
      team: 'T',
      pos: { x: -3.5, y: 1.4, z: 6 },
      yaw: 0,
      pitch: 0,
      activeWeapon: 'ak47',
      counterStrafeReady: true,
    });
    const victim = makeTestAgent({
      id: 2,
      team: 'CT',
      pos: { x: -3.5, y: 1.4, z: 2 }, // 4m straight ahead at exact head height (1.4 + 1.62)
      yaw: Math.PI,
      hp: 100,
      armor: 100,
    });
    const rng = new SeededRng(42);
    const res = resolveFireAction(shooter, [shooter, victim], map, [], rng, 10, 0.15);

    assert.equal(res.fired, true);
    assert.equal(res.hitEvents.length, 1);
    assert.equal(res.hitEvents[0]!.region, 'head');
    assert.equal(res.hitEvents[0]!.headshot, true);
    assert.ok(res.hitEvents[0]!.hpDamage >= 100, `AK headshot damage was ${res.hitEvents[0]!.hpDamage}`);
    assert.equal(victim.alive, false);
    assert.deepEqual(res.killedIds, [2]);
  });

  it('sustained full-auto AK-47 spray strictly accumulates recoil (> 0.05 over 6 shots) and burst pause decays it', () => {
    const shooter = makeTestAgent({
      id: 1,
      team: 'T',
      pos: { x: -3.5, y: 1.4, z: 6 },
      yaw: 0,
      pitch: 0,
      activeWeapon: 'ak47',
      counterStrafeReady: true,
    });
    const rng = new SeededRng(101);
    const recoilHistory: number[] = [];
    let tick = 0;

    // Hold full-auto fire across 64Hz ticks until 6 shots have fired
    while (recoilHistory.length < 6 && tick < 200) {
      tick++;
      decayWeaponTimers(shooter, FIXED_DT);
      const res = resolveFireAction(shooter, [shooter], map, [], rng, tick, tick * FIXED_DT);
      if (res.fired) {
        recoilHistory.push(shooter.recoilAccum);
      }
    }

    assert.equal(recoilHistory.length, 6);
    for (let i = 1; i < recoilHistory.length; i++) {
      assert.ok(
        recoilHistory[i]! > recoilHistory[i - 1]!,
        `Expected shot ${i + 1} recoil (${recoilHistory[i]}) > shot ${i} (${recoilHistory[i - 1]})`,
      );
    }
    const peakRecoil = recoilHistory[5]!;
    assert.ok(peakRecoil > 0.05, `Expected 6-shot AK recoil > 0.05, got ${peakRecoil}`);

    // Pause firing for 0.4s -> recoil recovers smoothly back down toward 0
    const pauseTicks = Math.ceil(0.4 / FIXED_DT);
    for (let i = 0; i < pauseTicks; i++) {
      decayWeaponTimers(shooter, FIXED_DT);
    }
    assert.ok(
      shooter.recoilAccum < 0.015,
      `Expected recoil to decay back near 0 after 0.4s pause, got ${shooter.recoilAccum}`,
    );
  });

  it('AWP lethal chest shot kills armored enemy and spawn protection blocks damage', () => {
    const sniper = makeTestAgent({
      id: 1,
      team: 'CT',
      pos: { x: -3.5, y: 1.4, z: 6 },
      yaw: 0,
      pitch: -0.09, // aim slightly down from eye to chest at 4m
      activeWeapon: 'awp',
      primaryWeapon: 'awp',
      scopeLevel: 1,
    });
    const protectedTarget = makeTestAgent({
      id: 2,
      team: 'T',
      pos: { x: -3.5, y: 1.4, z: 2 },
      hp: 100,
      armor: 100,
      spawnProtection: 1.5,
    });
    const rng = new SeededRng(7);
    const protRes = resolveFireAction(
      sniper,
      [sniper, protectedTarget],
      map,
      [],
      rng,
      1,
      0.01,
    );
    assert.equal(protRes.hitEvents[0]!.hpDamage, 0);
    assert.equal(protectedTarget.hp, 100);
    assert.equal(protectedTarget.alive, true);
    assert.equal(sniper.scopeLevel, 0, 'Firing AWP must auto-unscope for bolt cycle');

    // Wait bolt cooldown, re-scope & expire spawn protection -> 1-shot chest kill
    decayWeaponTimers(sniper, 2.0);
    sniper.scopeLevel = 1;
    protectedTarget.spawnProtection = 0;
    const killRes = resolveFireAction(
      sniper,
      [sniper, protectedTarget],
      map,
      [],
      rng,
      130,
      2.01,
    );
    assert.equal(killRes.hitEvents[0]!.region, 'chest');
    assert.ok(killRes.hitEvents[0]!.hpDamage >= 100);
    assert.equal(protectedTarget.alive, false);
    assert.equal(sniper.scopeLevel, 0);
  });

  it('reload restores magazine from reserve after reloadSeconds', () => {
    const agent = makeTestAgent({ activeWeapon: 'ak47' });
    agent.guns.ak47.ammo = 10;
    agent.guns.ak47.reserve = 60;
    const sounds: SoundEmitPayload[] = [];
    assert.equal(startReload(agent, (s) => sounds.push(s)), true);
    assert.equal(sounds[0]?.kind, 'reload');

    // Halfway through reload: still 10 ammo
    assert.equal(resolveReload(agent, 1.2), false);
    assert.equal(agent.guns.ak47.ammo, 10);

    // Complete reload
    assert.equal(resolveReload(agent, 1.3), true);
    assert.equal(agent.guns.ak47.ammo, 30);
    assert.equal(agent.guns.ak47.reserve, 40);
  });

  it('implements CS2 bullet penetration (wallbang) across wood doors, crate corners, thin sandstone, and thick walls', () => {
    // Helper creating an isolated test range map with a single barrier centered at Z = 0
    const makeBarrierMap = (material: MaterialKind, thickness: number): GridMapBackend => {
      const half = thickness * 0.5;
      const testDef: MapDefinition = {
        id: 'wallbang_range',
        name: 'Wallbang Range',
        bounds: { min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 10, z: 20 } },
        floorY: 0,
        boxes: [
          {
            id: 'barrier',
            min: { x: -8, y: 0, z: -half },
            max: { x: 8, y: 4, z: half },
            material,
            blocksSight: true,
            blocksMove: true,
          },
        ],
        ramps: [],
        zones: [
          {
            id: 'MID',
            label: 'Range',
            min: { x: -20, y: 0, z: -20 },
            max: { x: 20, y: 10, z: 20 },
            center: { x: 0, y: 0, z: 0 },
            neighbors: [],
            tacticalPoints: [],
          },
        ],
        navNodes: [{ id: 0, pos: { x: 0, y: 0, z: 5 }, zoneId: 'MID', neighbors: [] }],
        bombSites: [],
        ctSpawns: [{ pos: { x: 0, y: 0, z: -5 }, yaw: Math.PI, zoneId: 'MID' }],
        tSpawns: [{ pos: { x: 0, y: 0, z: 5 }, yaw: 0, zoneId: 'MID' }],
        tdmSpawns: [],
        sightlines: [],
      };
      return new GridMapBackend(testDef);
    };

    const fireAtChestThrough = (
      rangeMap: GridMapBackend,
      weapon: WeaponId,
      victimArmor = 100,
    ) => {
      // Shooter at z = +4 facing -Z toward victim at z = -4 (8m total distance)
      // Chest center at y = 1.27m vs shooter eye y = 1.62m -> pitch = atan2(-0.35, 8) = -0.0437 rad
      const shooter = makeTestAgent({
        id: 1,
        team: 'T',
        pos: { x: 0, y: 0, z: 4 },
        yaw: 0,
        pitch: -0.0437,
        activeWeapon: weapon,
        primaryWeapon: weapon === 'awp' || weapon === 'm4a1' ? weapon : 'ak47',
        scopeLevel: weapon === 'awp' ? 1 : 0,
        counterStrafeReady: true,
      });
      const victim = makeTestAgent({
        id: 2,
        team: 'CT',
        pos: { x: 0, y: 0, z: -4 },
        yaw: Math.PI,
        hp: 100,
        armor: victimArmor,
      });
      const res = resolveFireAction(
        shooter,
        [shooter, victim],
        rangeMap,
        [],
        new SeededRng(12345),
        10,
        0.15,
      );
      return { res, victim };
    };

    // Verify weapon penetrationPower ordering
    assert.equal(WEAPON_SPECS.awp.penetrationPower, 2.5);
    assert.equal(WEAPON_SPECS.ak47.penetrationPower, 2.0);
    assert.equal(WEAPON_SPECS.m4a1.penetrationPower, 1.95);
    assert.equal(WEAPON_SPECS.usp.penetrationPower, 1.0);
    assert.equal(WEAPON_SPECS.knife.penetrationPower, 0);

    // 1. AWP & AK-47 wallbang cleanly through a 0.35m wood door with attenuated damage
    const woodDoorMap = makeBarrierMap('wood', 0.35);
    const awpWood = fireAtChestThrough(woodDoorMap, 'awp', 100);
    assert.equal(awpWood.res.hitEvents.length, 1, 'AWP must wallbang 0.35m wood door');
    assert.equal(awpWood.res.hitEvents[0]!.wallbang, true);
    assert.equal(awpWood.res.hitEvents[0]!.penetrations, 1);
    assert.ok(
      awpWood.res.hitEvents[0]!.rawDamage > 110 &&
        awpWood.res.hitEvents[0]!.rawDamage < WEAPON_SPECS.awp.damage,
      `Expected attenuated heavy AWP wood wallbang raw damage (110..165), got ${awpWood.res.hitEvents[0]!.rawDamage}`,
    );
    assert.ok(
      awpWood.res.hitEvents[0]!.hpDamage > 80,
      `Expected AWP chest wood wallbang > 80 HP vs full armor, got ${awpWood.res.hitEvents[0]!.hpDamage}`,
    );
    assert.ok(
      awpWood.res.tracer!.to.z < -3.5,
      `Wallbang tracer must pierce through wood door to victim, got z=${awpWood.res.tracer!.to.z}`,
    );

    // Unarmored chest AWP wallbang through 0.35m wood door is lethal
    const awpWoodUnarmored = fireAtChestThrough(woodDoorMap, 'awp', 0);
    assert.equal(awpWoodUnarmored.victim.alive, false);

    const akWood = fireAtChestThrough(woodDoorMap, 'ak47', 100);
    assert.equal(akWood.res.hitEvents.length, 1, 'AK-47 must wallbang 0.35m wood door');
    assert.equal(akWood.res.hitEvents[0]!.wallbang, true);
    assert.ok(
      akWood.res.hitEvents[0]!.rawDamage > 20 &&
        akWood.res.hitEvents[0]!.rawDamage < WEAPON_SPECS.ak47.damage,
      `Expected attenuated AK wood wallbang damage, got ${akWood.res.hitEvents[0]!.rawDamage}`,
    );

    // 2. AWP punches through 0.8m crate corner and 0.5m thin sandstone corner with progressive attenuation
    const crateMap = makeBarrierMap('crate', 0.8);
    const awpCrate = fireAtChestThrough(crateMap, 'awp', 100);
    assert.equal(awpCrate.res.hitEvents.length, 1, 'AWP must penetrate 0.8m crate corner');
    assert.equal(awpCrate.res.hitEvents[0]!.wallbang, true);
    assert.ok(
      awpCrate.res.hitEvents[0]!.rawDamage > 60 &&
        awpCrate.res.hitEvents[0]!.rawDamage < awpWood.res.hitEvents[0]!.rawDamage,
      `Expected AWP 0.8m crate raw damage < wood wallbang, got ${awpCrate.res.hitEvents[0]!.rawDamage}`,
    );

    const thinStoneMap = makeBarrierMap('sandstone', 0.5);
    const awpThinStone = fireAtChestThrough(thinStoneMap, 'awp', 100);
    assert.equal(awpThinStone.res.hitEvents.length, 1, 'AWP must penetrate 0.5m thin sandstone edge');
    assert.equal(awpThinStone.res.hitEvents[0]!.wallbang, true);
    assert.ok(
      awpThinStone.res.hitEvents[0]!.rawDamage > 40 &&
        awpThinStone.res.hitEvents[0]!.rawDamage < awpCrate.res.hitEvents[0]!.rawDamage,
      `Expected AWP 0.5m sandstone raw damage < crate wallbang, got ${awpThinStone.res.hitEvents[0]!.rawDamage}`,
    );

    // 3. Thick 2.5m solid sandstone wall 100% blocks even AWP bullets
    const thickStoneMap = makeBarrierMap('sandstone', 2.5);
    const awpThickStone = fireAtChestThrough(thickStoneMap, 'awp', 100);
    assert.equal(awpThickStone.res.hitEvents.length, 0, '2.5m solid sandstone wall must block AWP 100%');
    assert.equal(awpThickStone.victim.hp, 100);
    assert.ok(
      awpThickStone.res.tracer!.to.z >= 1.2,
      `Blocked shot tracer must stop at front wall face (z=1.25), got z=${awpThickStone.res.tracer!.to.z}`,
    );

    // 4. USP penetrates thin 0.3m wood door but is blocked by 0.7m sandstone
    const thinWoodMap = makeBarrierMap('wood', 0.3);
    const uspWood = fireAtChestThrough(thinWoodMap, 'usp', 100);
    assert.equal(uspWood.res.hitEvents.length, 1, 'USP must wallbang 0.3m wood door');
    assert.equal(uspWood.res.hitEvents[0]!.wallbang, true);
    assert.ok(
      uspWood.res.hitEvents[0]!.rawDamage > 12 &&
        uspWood.res.hitEvents[0]!.rawDamage < WEAPON_SPECS.usp.damage,
    );

    const medStoneMap = makeBarrierMap('sandstone', 0.7);
    const uspStone = fireAtChestThrough(medStoneMap, 'usp', 100);
    assert.equal(uspStone.res.hitEvents.length, 0, 'USP must be blocked by 0.7m sandstone wall');
    assert.equal(uspStone.victim.hp, 100);

    // 5. Real sandstone_dual Mid Double Door (door_mid_w: wood Z in [-8.5, -7.8]) vs solid wall_mid_doors_w (1.4m sandstone)
    const midSniper = makeTestAgent({
      id: 10,
      team: 'T',
      pos: { x: -4.0, y: 0.0, z: -5.5 },
      yaw: 0,
      pitch: -0.055,
      activeWeapon: 'awp',
      primaryWeapon: 'awp',
      scopeLevel: 1,
      counterStrafeReady: true,
    });
    const ctBehindDoor = makeTestAgent({
      id: 11,
      team: 'CT',
      pos: { x: -4.0, y: 0.0, z: -11.5 }, // directly behind wooden door_mid_w (0.7m wood)
      yaw: Math.PI,
      hp: 100,
      armor: 100,
    });
    const realDoorWallbang = resolveFireAction(
      midSniper,
      [midSniper, ctBehindDoor],
      map,
      [],
      new SeededRng(99),
      20,
      0.3,
    );
    assert.equal(realDoorWallbang.hitEvents.length, 1, 'AWP should wallbang sandstone_dual Mid wood door');
    assert.equal(realDoorWallbang.hitEvents[0]!.wallbang, true);
    assert.ok(ctBehindDoor.hp < 40, `Expected heavy tag through Mid wood door, victim HP=${ctBehindDoor.hp}`);

    // Behind 1.4m solid sandstone wall_mid_doors_w at x = -8.0 -> 100% blocked
    const wallSniper = makeTestAgent({
      id: 12,
      team: 'T',
      pos: { x: -8.0, y: 0.0, z: -5.5 },
      yaw: 0,
      pitch: -0.055,
      activeWeapon: 'awp',
      primaryWeapon: 'awp',
      scopeLevel: 1,
      counterStrafeReady: true,
    });
    const ctBehindSolidWall = makeTestAgent({
      id: 13,
      team: 'CT',
      pos: { x: -8.0, y: 0.0, z: -11.5 },
      yaw: Math.PI,
      hp: 100,
      armor: 100,
    });
    const blockedSolidWall = resolveFireAction(
      wallSniper,
      [wallSniper, ctBehindSolidWall],
      map,
      [],
      new SeededRng(99),
      20,
      0.3,
    );
    assert.equal(blockedSolidWall.hitEvents.length, 0, '1.4m sandstone wall_mid_doors_w must block AWP');
    assert.equal(ctBehindSolidWall.hp, 100);
  });
});

describe('Utilities (Smoke LOS Blocking & Flashbang Facing / Occlusion) & SoundBus', () => {
  const map = createMapBackend('sandstone_dual');

  it('smoke grenade blooms into a smoke cloud that blocks map.hasLineOfSight and raycast', () => {
    const from = { x: -2.1, y: 1.4 + STAND_EYE_HEIGHT, z: 4.5 };
    const to = { x: -2.1, y: STAND_EYE_HEIGHT, z: -13.5 };

    // Mid doors line of sight is initially clear
    assert.equal(map.hasLineOfSight(from, to), true);

    const thrower = makeTestAgent({
      id: 1,
      team: 'T',
      pos: { x: -2.1, y: 1.4, z: 4.5 },
      yaw: 0,
      pitch: 0.05,
      smokes: 1,
    });
    const projectiles: ThrownProjectile[] = [];
    const smokes: SmokeCloud[] = [];
    const fires: FireZone[] = [];

    const proj = throwUtility(thrower, 'smoke', projectiles, 101);
    assert.ok(proj !== null);
    assert.equal(thrower.smokes, 0);

    // Step until smoke pops and finishes blooming
    for (let tick = 1; tick <= 180; tick++) {
      updateUtilities(projectiles, smokes, fires, [thrower], map, FIXED_DT, tick, tick * FIXED_DT);
    }

    assert.equal(projectiles.length, 0);
    assert.equal(smokes.length, 1);
    assert.ok(Math.abs(smokes[0]!.radius - SMOKE_RADIUS) < 0.05);
    assert.ok(smokes[0]!.bloomProgress >= 0.99);

    // Place a deterministic smoke directly in Mid Doors and verify LOS + raycast
    const midSmoke: SmokeCloud[] = [
      {
        id: 200,
        ownerId: 1,
        pos: { x: -2.1, y: 1.5, z: -8 },
        radius: SMOKE_RADIUS,
        remainingSeconds: 15,
        bloomProgress: 1,
      },
    ];
    assert.equal(map.hasLineOfSight(from, to, midSmoke), false);
    const rayHit = map.raycast(from, { x: 0, y: -0.077, z: -0.997 }, 40, midSmoke);
    assert.equal(rayHit.hit, true);
    assert.equal(rayHit.blockedBySmoke, true);

    // Narrow 3.8m A_SHORT Catwalk: a single 3.6m-radius smoke completely seals LOS across full width
    const shortSmoke: SmokeCloud[] = [
      {
        id: 201,
        ownerId: 1,
        pos: { x: 16.4, y: 3.8, z: -6.0 },
        radius: SMOKE_RADIUS,
        remainingSeconds: 15,
        bloomProgress: 1,
      },
    ];
    for (const testX of [15.0, 16.4, 17.8]) {
      const pNorth = { x: testX, y: 2.8 + STAND_EYE_HEIGHT, z: -13.0 };
      const pSouth = { x: testX, y: 2.8 + STAND_EYE_HEIGHT, z: 1.0 };
      assert.equal(
        map.hasLineOfSight(pNorth, pSouth, shortSmoke),
        false,
        `Single 3.6m smoke must seal A_SHORT catwalk LOS at X=${testX}`,
      );
    }
  });

  it('smoke grenade thrown high against a vertical wall bounces, falls to walkable ground, and NEVER blooms in mid-air', () => {
    // Throw high upward against CT_MID vertical west wall (X = -12.3, height 8.6m, floor Y = 0.0m)
    const thrower = makeTestAgent({
      id: 1,
      team: 'CT',
      pos: { x: -6.0, y: 0.0, z: -11.0 },
      yaw: Math.PI / 2, // faces -X directly toward solid wall at X = -12.3
      pitch: 0.85, // high upward arc so it hits the vertical wall ~5-6m off the ground!
      smokes: 1,
    });
    const projectiles: ThrownProjectile[] = [];
    const smokes: SmokeCloud[] = [];
    const fires: FireZone[] = [];

    assert.ok(throwUtility(thrower, 'smoke', projectiles, 701) !== null);

    let peakProjectileY = 0;
    for (let tick = 1; tick <= 320 && projectiles.length > 0; tick++) {
      if (projectiles[0]!.pos.y > peakProjectileY) {
        peakProjectileY = projectiles[0]!.pos.y;
      }
      updateUtilities(projectiles, smokes, fires, [thrower], map, FIXED_DT, tick, tick * FIXED_DT);
    }

    assert.ok(peakProjectileY > 4.0, `Expected high wall bounce peak > 4.0m, got ${peakProjectileY}`);
    assert.equal(projectiles.length, 0, 'Smoke projectile should settle and bloom');
    assert.equal(smokes.length, 1);

    const bloom = smokes[0]!;
    const localFloorY = map.groundHeight(bloom.pos.x, bloom.pos.z, bloom.pos.y);
    assert.ok(
      bloom.pos.y <= localFloorY + 1.1,
      `Smoke must bloom on walkable floor (${localFloorY}m), not floating in mid-air (got y=${bloom.pos.y})`,
    );
  });

  it('flashbang blinds facing agent strongly, turned-away agent mildly, and wall-occluded agent 0', () => {
    // Flash pops above open Mid plateau at (-3.5, 3.1, 1.0)
    const flashPos = { x: -3.5, y: 3.1, z: 1.0 };

    // Agent A: 4.5m south on Mid plateau facing north (yaw = 0 -> staring straight at flash)
    const facingAgent = makeTestAgent({
      id: 1,
      pos: { x: -3.5, y: 1.4, z: 5.5 },
      yaw: 0,
      pitch: 0,
    });
    // Agent B: 4.5m south facing south (yaw = PI -> turned 180 degrees away)
    const turnedAwayAgent = makeTestAgent({
      id: 2,
      pos: { x: -3.5, y: 1.4, z: 5.5 },
      yaw: Math.PI,
      pitch: 0,
    });
    // Agent C: behind solid west tunnel wall at x = -20, y = 2.2, z = 1.0 (wall at x = -13 blocks LOS)
    const occludedAgent = makeTestAgent({
      id: 3,
      pos: { x: -20, y: 2.2, z: 1.0 },
      yaw: -Math.PI / 2, // facing east toward flash through solid wall
      pitch: 0,
    });

    const projectiles: ThrownProjectile[] = [
      {
        id: 50,
        kind: 'flash',
        ownerId: 9,
        team: 'T',
        pos: { ...flashPos },
        vel: { x: 0, y: 0, z: 0 },
        fuseRemaining: FIXED_DT * 0.5,
        bounces: 0,
      },
    ];
    const smokes: SmokeCloud[] = [];
    const fires: FireZone[] = [];
    const agents = [facingAgent, turnedAwayAgent, occludedAgent];

    const { flashes: popped } = updateUtilities(
      projectiles,
      smokes,
      fires,
      agents,
      map,
      FIXED_DT,
      10,
      10 * FIXED_DT,
    );
    assert.equal(popped.length, 1);

    assert.ok(
      facingAgent.flashBlindness > 0.9,
      `Facing agent should receive near-full flash, got ${facingAgent.flashBlindness}`,
    );
    assert.ok(
      turnedAwayAgent.flashBlindness > 0.05 && turnedAwayAgent.flashBlindness < 0.2,
      `Turned-away agent should receive brief dim flash, got ${turnedAwayAgent.flashBlindness}`,
    );
    assert.ok(
      facingAgent.flashBlindness > turnedAwayAgent.flashBlindness * 5,
      'Facing blindness must be dramatically stronger than back-flash',
    );
    assert.equal(
      occludedAgent.flashBlindness,
      0,
      'Wall-occluded agent must receive 0 blindness',
    );

    // After ~0.45s: turned-away agent is fully clear while facing agent is still heavily flashed
    const stepsHalfSec = Math.ceil(0.45 / FIXED_DT);
    for (let i = 0; i < stepsHalfSec; i++) {
      updateUtilities(
        projectiles,
        smokes,
        fires,
        agents,
        map,
        FIXED_DT,
        11 + i,
        (11 + i) * FIXED_DT,
      );
    }
    assert.equal(turnedAwayAgent.flashBlindness, 0);
    assert.ok(facingAgent.flashBlindness > 0.75);

    // After full FLASH_MAX_BLIND_SECONDS: facing agent clears completely
    const remSteps = Math.ceil((FLASH_MAX_BLIND_SECONDS + 0.1) / FIXED_DT);
    for (let i = 0; i < remSteps; i++) {
      updateUtilities(
        projectiles,
        smokes,
        fires,
        agents,
        map,
        FIXED_DT,
        200 + i,
        (200 + i) * FIXED_DT,
      );
    }
    assert.equal(facingAgent.flashBlindness, 0);
  });

  it('applies CS2-aligned partial-dodge flash attenuation across 0°–53°, 53°–72°, 72°–101°, and >=101°', () => {
    // Open Mid plateau at eye height y = 3.02 (agent feet y = 1.4, standing eye +1.62 = 3.02)
    const flashPos = { x: -3.5, y: 3.02, z: 1.0 };
    const makeAtYawDeg = (deg: number) =>
      makeTestAgent({
        id: 1,
        pos: { x: -3.5, y: 1.4, z: 5.5 }, // 4.5m south of flash -> yaw=0 faces straight north at flash
        yaw: (deg * Math.PI) / 180,
        pitch: 0,
      });

    const b0 = computeFlashBlindness(makeAtYawDeg(0), flashPos, map);
    const b45 = computeFlashBlindness(makeAtYawDeg(45), flashPos, map);
    const b62 = computeFlashBlindness(makeAtYawDeg(62), flashPos, map);
    const b82 = computeFlashBlindness(makeAtYawDeg(82), flashPos, map);
    const b105 = computeFlashBlindness(makeAtYawDeg(105), flashPos, map);

    assert.equal(b0, 1.0, '0° straight look should be 100% full blind');
    assert.equal(b45, 1.0, '45° (inside CS2 53° cone) should still be 100% full blind');
    assert.ok(b62 > 0.65 && b62 < 0.9, `62° side glance should moderately weaken flash, got ${b62}`);
    assert.ok(b82 > 0.25 && b82 < 0.48, `82° partial turn should strongly weaken flash below pure-white plateau, got ${b82}`);
    assert.ok(Math.abs(b105 - 0.125) < 1e-6, `105° full back-turn should clamp to 0.125, got ${b105}`);
    assert.ok(b0 >= b45 && b45 > b62 && b62 > b82 && b82 > b105);
  });

  it('enforces 7-slot equipment, CS utility caps (1/1/1/2, total<=4), death drop priority, voluntary drop, and pickup', () => {
    const carrier = makeTestAgent({
      id: 1,
      team: 'T',
      pos: { x: -3.5, y: 1.4, z: 3.5 },
      yaw: 0,
      smokes: 1,
      molotovs: 1,
      hes: 1,
      flashes: 1,
    });

    // 7 equip slots
    assert.equal(resolveEquipSlot(carrier, 1), 'ak47');
    assert.equal(resolveEquipSlot(carrier, 4), 'smoke');
    assert.equal(resolveEquipSlot(carrier, 5), 'flash');
    assert.equal(resolveEquipSlot(carrier, 6), 'molotov');
    assert.equal(resolveEquipSlot(carrier, 7), 'he');

    // Total = 4 -> cannot pick up ANY utility (including 2nd flash!)
    assert.equal(getTotalUtilityCount(carrier), 4);
    assert.equal(canPickupUtility(carrier, 'smoke'), false);
    assert.equal(canPickupUtility(carrier, 'molotov'), false);
    assert.equal(canPickupUtility(carrier, 'he'), false);
    assert.equal(canPickupUtility(carrier, 'flash'), false);

    // Drop down to 3 total (0 HE, 1 smoke, 1 molotov, 1 flash) -> can pick up HE or 2nd flash, NOT 2nd smoke/molotov
    carrier.hes = 0;
    assert.equal(canPickupUtility(carrier, 'smoke'), false);
    assert.equal(canPickupUtility(carrier, 'molotov'), false);
    assert.equal(canPickupUtility(carrier, 'he'), true);
    assert.equal(canPickupUtility(carrier, 'flash'), true);
    carrier.flashes = 2; // total = 4, flashes = 2
    assert.equal(canPickupUtility(carrier, 'flash'), false);
    carrier.smokes = 0; // total = 3, flashes = 2 -> still blocked by per-kind flash cap 2
    assert.equal(canPickupUtility(carrier, 'flash'), false);
    assert.equal(canPickupUtility(carrier, 'smoke'), true);

    // Strict death drop priority: smoke > molotov > he > flash, max 1 drop per corpse
    const dropped: DroppedUtility[] = [];
    const sounds: SoundEmitPayload[] = [];
    const corpse1 = makeTestAgent({
      id: 2,
      team: 'T',
      pos: { x: -3.5, y: 1.4, z: 3.5 },
      smokes: 1,
      molotovs: 1,
      hes: 1,
      flashes: 1,
    });
    assert.equal(getHighestValueUtility(corpse1), 'smoke');
    const d1 = dropHighestValueUtility(corpse1, dropped, 1, 10, map, (s) => sounds.push(s));
    assert.equal(d1?.kind, 'smoke');
    assert.equal(d1?.source, 'death');
    // Corpse inventory zeroed -> second drop attempt returns null
    assert.equal(getHighestValueUtility(corpse1), null);
    assert.equal(dropHighestValueUtility(corpse1, dropped, 11, 10, map), null);

    const corpse2 = makeTestAgent({
      id: 3,
      pos: { x: -3.5, y: 1.4, z: 3.5 },
      smokes: 0,
      molotovs: 1,
      hes: 1,
      flashes: 1,
    });
    assert.equal(getHighestValueUtility(corpse2), 'molotov');
    assert.equal(dropHighestValueUtility(corpse2, dropped, 2, 10, map)?.kind, 'molotov');

    const corpse3 = makeTestAgent({
      id: 4,
      pos: { x: -3.5, y: 1.4, z: 3.5 },
      smokes: 0,
      molotovs: 0,
      hes: 1,
      flashes: 1,
    });
    assert.equal(getHighestValueUtility(corpse3), 'he');
    assert.equal(dropHighestValueUtility(corpse3, dropped, 3, 10, map)?.kind, 'he');

    const corpse4 = makeTestAgent({
      id: 5,
      pos: { x: -3.5, y: 1.4, z: 3.5 },
      smokes: 0,
      molotovs: 0,
      hes: 0,
      flashes: 1,
    });
    assert.equal(getHighestValueUtility(corpse4), 'flash');
    assert.equal(dropHighestValueUtility(corpse4, dropped, 4, 10, map)?.kind, 'flash');
    assert.equal(sounds[0]?.kind, 'utility_drop');

    // Voluntary dropActiveUtility & teammate pickup vs self-drop cooldown
    const passer = makeTestAgent({
      id: 10,
      team: 'CT',
      pos: { x: 0, y: 0, z: -14 },
      yaw: 0,
      activeSlot: 4,
      activeWeapon: 'smoke',
      smokes: 1,
      molotovs: 0,
      hes: 0,
      flashes: 0,
    });
    const receiver = makeTestAgent({
      id: 11,
      team: 'CT',
      pos: { x: 0, y: 0, z: -15.1 }, // standing 1.1m ahead of passer
      smokes: 0,
      molotovs: 0,
      hes: 0,
      flashes: 0,
    });
    const passList: DroppedUtility[] = [];
    const passed = dropActiveUtility(passer, passList, 99, 100, map);
    assert.equal(passed?.kind, 'smoke');
    assert.equal(passed?.source, 'teammate_pass');
    assert.equal(passer.smokes, 0);
    assert.equal(passer.activeSlot, 1, 'Passer should auto-switch back to slot 1 when dropped utility hits 0');

    // Before 4 ticks: neither passer nor receiver picks it up
    assert.equal(pickupNearbyUtilities([passer, receiver], passList, 102).length, 0);
    // At +4 ticks: teammate picks it up immediately, while passer would be blocked for 32 ticks
    const picked = pickupNearbyUtilities([passer, receiver], passList, 104, (s) => sounds.push(s));
    assert.deepEqual(picked, [{ agentId: 11, kind: 'smoke' }]);
    assert.equal(receiver.smokes, 1);
    assert.equal(passList.length, 0);
    assert.ok(sounds.some((s) => s.kind === 'utility_pickup'));

    // Verify self-repick delay works after UTILITY_DROP_PICKUP_DELAY_TICKS
    passer.molotovs = 1;
    passer.activeSlot = 6;
    passer.activeWeapon = 'molotov';
    const selfDrop = dropActiveUtility(passer, passList, 100, 200, map);
    assert.equal(selfDrop?.kind, 'molotov');
    passer.pos = { ...selfDrop!.pos };
    assert.equal(pickupNearbyUtilities([passer], passList, 200 + UTILITY_DROP_PICKUP_DELAY_TICKS - 1).length, 0);
    assert.equal(pickupNearbyUtilities([passer], passList, 200 + UTILITY_DROP_PICKUP_DELAY_TICKS).length, 1);
    assert.equal(getUtilityCount(passer, 'molotov'), 1);
  });

  it('Molotov ignites FireZone dealing lethal DPS and blooming SmokeCloud extinguishes fire', () => {
    const thrower = makeTestAgent({
      id: 1,
      team: 'T',
      pos: { x: -3.5, y: 1.4, z: 5.5 },
      yaw: 0,
      pitch: -0.35,
      molotovs: 1,
    });
    const target = makeTestAgent({
      id: 2,
      team: 'CT',
      pos: { x: -3.5, y: 1.4, z: 2.0 },
      hp: 30,
      armor: 0,
    });

    const projectiles: ThrownProjectile[] = [];
    const smokes: SmokeCloud[] = [];
    const fires: FireZone[] = [];
    const sounds: SoundEmitPayload[] = [];
    const kills: Array<{ attackerId: number | null; victimId: number; weapon: string }> = [];

    // Use ballistic solver to land molotov accurately on target
    const sol = solveBallisticThrow(
      { x: thrower.pos.x, y: thrower.pos.y + STAND_EYE_HEIGHT, z: thrower.pos.z },
      target.pos,
    );
    assert.ok(sol !== null);
    thrower.yaw = sol.yaw;
    thrower.pitch = sol.pitch;

    assert.ok(throwUtility(thrower, 'molotov', projectiles, 301) !== null);
    assert.equal(thrower.molotovs, 0);

    // Step until fire ignites & burns 30 HP victim to death (~1.0s at 38 DPS)
    for (let t = 1; t <= 120; t++) {
      updateUtilities(
        projectiles,
        smokes,
        fires,
        [thrower, target],
        map,
        FIXED_DT,
        t,
        t * FIXED_DT,
        (s) => sounds.push(s),
        (owner, victim, weapon) =>
          kills.push({ attackerId: owner?.id ?? null, victimId: victim.id, weapon }),
      );
    }

    assert.equal(fires.length, 1);
    assert.equal(fires[0]!.radius, MOLOTOV_RADIUS);
    assert.ok(fires[0]!.remainingSeconds < MOLOTOV_DURATION);
    assert.ok(sounds.some((s) => s.kind === 'molotov_ignite'));
    assert.equal(target.alive, false);
    assert.equal(thrower.kills, 1);
    assert.deepEqual(kills, [{ attackerId: 1, victimId: 2, weapon: 'molotov' }]);

    // Blooming smoke placed on the fire extinguishes it immediately once bloomProgress >= 0.35
    smokes.push({
      id: 302,
      ownerId: 2,
      pos: { x: fires[0]!.pos.x, y: fires[0]!.pos.y + 1.0, z: fires[0]!.pos.z },
      radius: SMOKE_RADIUS,
      remainingSeconds: 15,
      bloomProgress: 0.5,
    });
    updateUtilities(projectiles, smokes, fires, [thrower], map, FIXED_DT, 121, 121 * FIXED_DT, (s) =>
      sounds.push(s),
    );
    assert.equal(fires.length, 0, 'Smoke cloud must extinguish overlapping FireZone');
    assert.ok(sounds.some((s) => s.kind === 'smoke_extinguish'));
    assert.equal(MOLOTOV_DPS, 38);
  });

  it('HE grenade deals distance-attenuated blast damage reduced by 70% behind walls', () => {
    const blastPos = { x: -10.0, y: 1.8, z: 1.0 };

    // Close open-LOS victim 2m away
    const closeVictim = makeTestAgent({
      id: 2,
      team: 'CT',
      pos: { x: -8.0, y: 1.4, z: 1.0 },
      hp: 100,
      armor: 100,
    });
    // Far open-LOS victim 5m away
    const farVictim = makeTestAgent({
      id: 3,
      team: 'CT',
      pos: { x: -5.0, y: 1.4, z: 1.0 },
      hp: 100,
      armor: 100,
    });
    // Wall-occluded victim 4.5m away behind solid west B-tunnel wall (X = -13)
    const wallVictim = makeTestAgent({
      id: 4,
      team: 'CT',
      pos: { x: -14.5, y: 1.8, z: 1.0 },
      hp: 100,
      armor: 100,
    });
    const attacker = makeTestAgent({ id: 1, team: 'T', pos: { x: 0, y: 1.4, z: 6 } });

    const projectiles: ThrownProjectile[] = [
      {
        id: 401,
        kind: 'he',
        ownerId: 1,
        team: 'T',
        pos: { ...blastPos },
        vel: { x: 0, y: 0, z: 0 },
        fuseRemaining: FIXED_DT * 0.5,
        bounces: 0,
      },
    ];
    const smokes: SmokeCloud[] = [];
    const fires: FireZone[] = [];
    const sounds: SoundEmitPayload[] = [];

    const { explosions } = updateUtilities(
      projectiles,
      smokes,
      fires,
      [attacker, closeVictim, farVictim, wallVictim],
      map,
      FIXED_DT,
      50,
      50 * FIXED_DT,
      (s) => sounds.push(s),
    );

    assert.equal(explosions.length, 1);
    assert.equal(explosions[0]!.radius, HE_BLAST_RADIUS);
    assert.ok(sounds.some((s) => s.kind === 'he_explode'));

    const closeDmg = 100 - closeVictim.hp;
    const farDmg = 100 - farVictim.hp;
    const wallDmg = 100 - wallVictim.hp;

    assert.ok(closeDmg > 25 && closeDmg < HE_MAX_DAMAGE, `Unexpected close HE hp dmg: ${closeDmg}`);
    assert.ok(farDmg > 3 && farDmg < closeDmg, `Far dmg (${farDmg}) should be < close dmg (${closeDmg})`);
    assert.ok(
      wallDmg > 0 && wallDmg < farDmg * 0.55,
      `Wall-occluded dmg (${wallDmg}) should be strongly attenuated vs open LOS (${farDmg})`,
    );
  });

  it('automated physics verification: ALL sandstone_dual tactical lineups land cleanly on target chokes/zones', () => {
    const lineups = map.def.lineups ?? [];
    assert.ok(lineups.length >= 12, `Expected >= 12 lineups, got ${lineups.length}`);
    assert.equal(map.metadata.lineups?.length, lineups.length);
    assert.equal(createSandstoneLineups(map).length, lineups.length);

    // Explicit regression check: Mid -> A Short sky pop-flash must clear the A Short slope/parapet
    // with ZERO wall/floor bounces and detonate cleanly in mid-air above A Short!
    const midShortFlash = lineups.find((l) => l.id === 't_mid_a_short_sky_flash');
    assert.ok(midShortFlash, 'Expected t_mid_a_short_sky_flash lineup');
    {
      const thrower = makeTestAgent({
        id: 77,
        team: 'T',
        pos: { ...midShortFlash.standPos },
        yaw: midShortFlash.aimYaw,
        pitch: midShortFlash.aimPitch,
        flashes: 1,
      });
      const ctOnShort = makeTestAgent({
        id: 78,
        team: 'CT',
        pos: { x: 16.4, y: 2.8, z: -13.5 },
        yaw: Math.PI, // looking south down A Short (+Z)
        pitch: 0,
      });
      const projs: ThrownProjectile[] = [];
      const smks: SmokeCloud[] = [];
      const frs: FireZone[] = [];
      assert.ok(throwUtility(thrower, 'flash', projs, 999) !== null);
      let maxBounces = 0;
      let popPos: { x: number; y: number; z: number } | null = null;
      for (let t = 1; t <= 160 && projs.length > 0; t++) {
        maxBounces = Math.max(maxBounces, projs[0]!.bounces);
        const out = updateUtilities(projs, smks, frs, [thrower, ctOnShort], map, FIXED_DT, t, t * FIXED_DT);
        if (out.flashes.length > 0) popPos = out.flashes[0]!.pos;
      }
      assert.ok(popPos !== null, 'Mid -> A Short sky flash must pop in mid-air');
      assert.equal(maxBounces, 0, `Sky pop-flash should clear A Short slope with 0 bounces (got ${maxBounces})`);
      assert.ok(popPos.y >= 5.0, `Sky pop-flash should detonate high in mid-air above A Short (y=${popPos.y.toFixed(2)})`);
      assert.ok(ctOnShort.flashBlindness >= 0.45, `CT holding A Short must be blinded by sky flash (got ${ctOnShort.flashBlindness.toFixed(2)})`);
    }

    for (const lu of lineups) {
      // Stand position must sit cleanly on walkable ground without clipping walls
      const gh = map.groundHeight(lu.standPos.x, lu.standPos.z, lu.standPos.y);
      assert.ok(
        Math.abs(gh - lu.standPos.y) < 0.08,
        `Lineup ${lu.id} standPos.y=${lu.standPos.y} mismatches groundHeight=${gh}`,
      );
      const resolved = map.resolveHorizontalMove(lu.standPos, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
      assert.ok(
        dist2D(resolved, lu.standPos) < 0.05,
        `Lineup ${lu.id} standPos collides with wall`,
      );

      const thrower = makeTestAgent({
        id: 1,
        team: lu.side,
        pos: { ...lu.standPos },
        yaw: lu.aimYaw,
        pitch: lu.aimPitch,
        smokes: 1,
        flashes: 1,
        molotovs: 1,
        hes: 1,
      });

      const projectiles: ThrownProjectile[] = [];
      const smokes: SmokeCloud[] = [];
      const fires: FireZone[] = [];
      assert.ok(throwUtility(thrower, lu.utility, projectiles, 500) !== null);

      let poppedFlashPos: { x: number; y: number; z: number } | null = null;
      for (let t = 1; t <= 220 && projectiles.length > 0; t++) {
        const out = updateUtilities(
          projectiles,
          smokes,
          fires,
          [thrower],
          map,
          FIXED_DT,
          t,
          t * FIXED_DT,
        );
        if (out.flashes.length > 0) {
          poppedFlashPos = out.flashes[0]!.pos;
        }
      }

      assert.equal(projectiles.length, 0, `Lineup ${lu.id} projectile failed to resolve`);

      if (lu.utility === 'smoke') {
        assert.equal(smokes.length, 1, `Smoke lineup ${lu.id} failed to bloom`);
        const err = dist2D(smokes[0]!.pos, lu.targetPos);
        assert.ok(
          err <= 2.2,
          `Smoke lineup ${lu.id} landed ${err.toFixed(2)}m from targetPos (max 2.2m)`,
        );
      } else if (lu.utility === 'molotov') {
        assert.equal(fires.length, 1, `Molotov lineup ${lu.id} failed to ignite`);
        const err = dist2D(fires[0]!.pos, lu.targetPos);
        assert.ok(
          err <= 2.2,
          `Molotov lineup ${lu.id} landed ${err.toFixed(2)}m from targetPos (max 2.2m)`,
        );
      } else if (lu.utility === 'flash') {
        assert.ok(poppedFlashPos !== null, `Flash lineup ${lu.id} failed to pop`);
        assert.equal(
          map.zoneAt(poppedFlashPos),
          lu.targetZone,
          `Flash lineup ${lu.id} popped in ${map.zoneAt(poppedFlashPos)} instead of ${lu.targetZone}`,
        );
        const distFromSelf = dist2D(poppedFlashPos, lu.standPos);
        assert.ok(
          distFromSelf >= 8.0,
          `Flash lineup ${lu.id} popped too close to thrower (${distFromSelf.toFixed(1)}m)`,
        );
      }
    }
  });

  it('SoundBus attenuates occluded sounds through walls and prunes old ticks', () => {
    const bus = new SoundBus();
    const rng = new SeededRng(99);

    // Emit a footstep on Mid slope at (-10, 1.0, -2); solid wall at X = -13 separates from B_TUNNEL
    bus.emit(10, 10 * FIXED_DT, {
      kind: 'footstep',
      sourceAgentId: 2,
      sourceTeam: 'T' as Team,
      pos: { x: -10, y: 1.15, z: -2 },
    });

    // Clear LOS listener 8m away in MID -> loud
    const clearHeard = bus.getSoundsForListener(
      { x: -2, y: 2.5, z: -2 },
      Math.PI / 2,
      map,
      12,
      rng,
    );
    // Wall-occluded listener 8m away in B_TUNNEL -> heard, but attenuated (~35% quieter)
    const occludedClose = bus.getSoundsForListener(
      { x: -18, y: 2.5, z: -2 },
      -Math.PI / 2,
      map,
      12,
      rng,
    );
    assert.equal(clearHeard.length, 1);
    assert.equal(occludedClose.length, 1);
    assert.ok(
      occludedClose[0]!.intensity < clearHeard[0]!.intensity,
      'Wall-occluded sound must have lower intensity than open LOS at equal distance',
    );

    // At 15m (between 65% and 100% of 20m footstep radius): audible in open LOS, inaudible through wall
    const clearFar = bus.getSoundsForListener(
      { x: 5, y: 2.5, z: -2 },
      Math.PI / 2,
      map,
      12,
      rng,
    );
    const occludedFar = bus.getSoundsForListener(
      { x: -25, y: 2.5, z: -2 },
      -Math.PI / 2,
      map,
      12,
      rng,
    );
    assert.equal(clearFar.length, 1);
    assert.equal(occludedFar.length, 0);

    // Pruning old ticks removes event
    bus.pruneOlderThan(15);
    assert.equal(bus.getAllEvents().length, 0);
    assert.equal(SOUND_RADII.footstep, 20);
    assert.equal(TICK_RATE, 64);
    assert.equal(SMOKE_BLOOM_SECONDS, 0.6);
    assert.equal(WEAPON_SPECS.awp.soundRadius, 72);
    const _: WeaponId = 'ak47';
    assert.ok(_);
  });
});

describe('Multi-Map Regression Suite (inferno_tactical & ancient_ruins) & Exposed-Arm Visibility', () => {
  const REQUIRED_ZONES: readonly ZoneId[] = [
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

  const NEW_MAPS: ReadonlyArray<{
    id: 'inferno_tactical' | 'ancient_ruins';
    expectedLineups: number;
    lineupFactory: () => ReturnType<typeof createInfernoLineups>;
  }> = [
    {
      id: 'inferno_tactical',
      expectedLineups: 19,
      lineupFactory: createInfernoLineups,
    },
    {
      id: 'ancient_ruins',
      expectedLineups: 20,
      lineupFactory: createAncientLineups,
    },
  ];

  for (const spec of NEW_MAPS) {
    it(`${spec.id}: validates 11 zones, 2 sites, clean spawns, 100% BFS connectivity, and 100% directed edge capsule walkability`, () => {
      const m1 = createMapBackend(spec.id);
      const m2 = createMapBackend(spec.id);
      assert.notEqual(m1, m2);
      assert.notEqual(m1.def, m2.def);
      const def = m1.def;

      // 11 semantic zones & 2 bomb sites
      const zoneIds = new Set(def.zones.map((z) => z.id));
      for (const req of REQUIRED_ZONES) {
        assert.ok(zoneIds.has(req), `${spec.id} missing required zone ${req}`);
      }
      assert.equal(def.bombSites.length, 2);
      assert.deepEqual(def.bombSites.map((s) => s.id).sort(), ['A', 'B']);
      assert.ok(def.ctSpawns.length >= 5, `${spec.id} must define >= 5 CT spawns`);
      assert.ok(def.tSpawns.length >= 5, `${spec.id} must define >= 5 T spawns`);
      assert.ok(def.tdmSpawns.length >= 12, `${spec.id} must define >= 12 TDM spawns`);

      // Spawns clear of walls and seated on true groundHeight
      for (const sp of [...def.ctSpawns, ...def.tSpawns, ...def.tdmSpawns]) {
        const gh = m1.groundHeight(sp.pos.x, sp.pos.z, sp.pos.y);
        assert.ok(
          Math.abs(gh - sp.pos.y) < 0.05,
          `${spec.id} spawn (${sp.pos.x},${sp.pos.y},${sp.pos.z}) mismatches groundHeight=${gh}`,
        );
        const res = m1.resolveHorizontalMove(sp.pos, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
        assert.ok(
          dist2D(res, sp.pos) < 0.05,
          `${spec.id} spawn (${sp.pos.x},${sp.pos.z}) overlaps solid wall`,
        );
      }

      // BFS single connected component from T_SPAWN covering all 11 zones & both sites
      const startNode = def.navNodes.find((n) => n.zoneId === 'T_SPAWN');
      assert.ok(startNode, `${spec.id} missing nav node in T_SPAWN`);

      const visited = new Set<number>([startNode.id]);
      const queue: number[] = [startNode.id];
      while (queue.length > 0) {
        const cur = def.navNodes[queue.shift()!]!;
        for (const nbId of cur.neighbors) {
          const nb = def.navNodes[nbId]!;
          assert.ok(
            nb.neighbors.includes(cur.id),
            `${spec.id} asymmetric nav edge ${cur.id} -> ${nbId}`,
          );
          if (!visited.has(nbId)) {
            visited.add(nbId);
            queue.push(nbId);
          }
        }
      }
      assert.equal(
        visited.size,
        def.navNodes.length,
        `${spec.id} navGraph disconnected: BFS reached ${visited.size}/${def.navNodes.length}`,
      );
      const reachedZones = new Set(def.navNodes.map((n) => n.zoneId));
      for (const req of REQUIRED_ZONES) {
        assert.ok(reachedZones.has(req), `${spec.id} BFS did not cover zone ${req}`);
      }

      // 100% directed edge capsule walkability (0.36m real capsule)
      let totalEdges = 0;
      for (const u of def.navNodes) {
        for (const vId of u.neighbors) {
          totalEdges++;
          const v = def.navNodes[vId]!;
          let cur = { ...u.pos };
          for (let s = 0; s < 120; s++) {
            const dx = v.pos.x - cur.x;
            const dz = v.pos.z - cur.z;
            const d = Math.hypot(dx, dz);
            if (d < 0.25) break;
            const step = Math.min(0.18, d);
            cur = m1.resolveHorizontalMove(
              cur,
              (dx / d) * step,
              (dz / d) * step,
              AGENT_RADIUS,
              STAND_HEIGHT,
            );
            cur.y = m1.groundHeight(cur.x, cur.z, cur.y);
          }
          assert.ok(
            dist2D(cur, v.pos) < 0.5 && Math.abs(cur.y - v.pos.y) < 0.45,
            `${spec.id} nav edge ${u.id}->${v.id} snagged at (${cur.x.toFixed(2)},${cur.y.toFixed(2)},${cur.z.toFixed(2)})`,
          );
        }
      }
      assert.ok(totalEdges >= 400, `${spec.id} expected rich nav graph (>=400 edges), got ${totalEdges}`);
    });

    it(`${spec.id}: enforces 0 spawn-to-spawn LOS, 0 SITE_A <-> SITE_B LOS, and 0 sunken trenches/ditches`, () => {
      const m = createMapBackend(spec.id);
      const def = m.def;

      // 0 spawn-to-spawn LOS across exact spawn pairs AND dense spawn-zone grids
      for (const ct of def.ctSpawns) {
        const ctEye = { x: ct.pos.x, y: ct.pos.y + STAND_EYE_HEIGHT, z: ct.pos.z };
        for (const t of def.tSpawns) {
          const tEye = { x: t.pos.x, y: t.pos.y + STAND_EYE_HEIGHT, z: t.pos.z };
          assert.equal(
            m.hasLineOfSight(ctEye, tEye),
            false,
            `${spec.id} spawn-to-spawn LOS leak between CT (${ct.pos.x},${ct.pos.z}) and T (${t.pos.x},${t.pos.z})`,
          );
        }
      }

      const tZone = def.zones.find((z) => z.id === 'T_SPAWN')!;
      const ctZone = def.zones.find((z) => z.id === 'CT_SPAWN')!;
      for (let tx = tZone.min.x + 1; tx <= tZone.max.x - 1; tx += 3) {
        for (let tz = tZone.min.z + 1; tz <= tZone.max.z - 1; tz += 3) {
          const ty = m.groundHeight(tx, tz, 5);
          if (dist2D(m.resolveHorizontalMove({ x: tx, y: ty, z: tz }, 0, 0, AGENT_RADIUS, STAND_HEIGHT), { x: tx, y: ty, z: tz }) > 0.05) {
            continue;
          }
          const tEye = { x: tx, y: ty + STAND_EYE_HEIGHT, z: tz };
          for (let cx = ctZone.min.x + 1; cx <= ctZone.max.x - 1; cx += 3) {
            for (let cz = ctZone.min.z + 1; cz <= ctZone.max.z - 1; cz += 3) {
              const cy = m.groundHeight(cx, cz, 5);
              if (dist2D(m.resolveHorizontalMove({ x: cx, y: cy, z: cz }, 0, 0, AGENT_RADIUS, STAND_HEIGHT), { x: cx, y: cy, z: cz }) > 0.05) {
                continue;
              }
              const cEye = { x: cx, y: cy + STAND_EYE_HEIGHT, z: cz };
              assert.equal(
                m.hasLineOfSight(tEye, cEye),
                false,
                `${spec.id} spawn-zone grid LOS crack: T(${tx},${tz}) -> CT(${cx},${cz})`,
              );
            }
          }
        }
      }

      // 0 SITE_A <-> SITE_B LOS across all nav nodes
      const siteANodes = def.navNodes.filter((n) => n.zoneId === 'SITE_A');
      const siteBNodes = def.navNodes.filter((n) => n.zoneId === 'SITE_B');
      assert.ok(siteANodes.length >= 4 && siteBNodes.length >= 4);
      for (const a of siteANodes) {
        const eyeA = { x: a.pos.x, y: a.pos.y + STAND_EYE_HEIGHT, z: a.pos.z };
        for (const b of siteBNodes) {
          const eyeB = { x: b.pos.x, y: b.pos.y + STAND_EYE_HEIGHT, z: b.pos.z };
          assert.equal(
            m.hasLineOfSight(eyeA, eyeB),
            false,
            `${spec.id} direct SITE_A <-> SITE_B LOS leak between nodes ${a.id} and ${b.id}`,
          );
        }
      }

      // 0 recessed sunken trenches, wall-vs-ramp ditches, or trapped capsule pockets
      const STEP_NAV = 0.45;
      const walkableFloorY = (x: number, z: number): number => {
        let y = def.floorY;
        for (const r of def.ramps) {
          if (x >= r.minX - 1e-4 && x <= r.maxX + 1e-4 && z >= r.minZ - 1e-4 && z <= r.maxZ + 1e-4) {
            const t =
              r.axis === 'x'
                ? Math.max(0, Math.min(1, (x - r.minX) / (r.maxX - r.minX)))
                : Math.max(0, Math.min(1, (z - r.minZ) / (r.maxZ - r.minZ)));
            const ry = r.yAtMin + (r.yAtMax - r.yAtMin) * t;
            if (ry > y) y = ry;
          }
        }
        for (const b of def.boxes) {
          if (
            b.blocksMove &&
            b.id.startsWith('slab_') &&
            x >= b.min.x - 1e-4 &&
            x <= b.max.x + 1e-4 &&
            z >= b.min.z - 1e-4 &&
            z <= b.max.z + 1e-4
          ) {
            if (b.max.y > y) y = b.max.y;
          }
        }
        return y;
      };
      const isClear = (x: number, y: number, z: number, radius: number): boolean => {
        const rSq = radius * radius - 1e-6;
        for (const b of def.boxes) {
          if (!b.blocksMove || b.max.y <= y + STEP_NAV || b.min.y >= y + STAND_HEIGHT - 0.05) {
            continue;
          }
          const cx = Math.max(b.min.x, Math.min(b.max.x, x));
          const cz = Math.max(b.min.z, Math.min(b.max.z, z));
          if ((x - cx) * (x - cx) + (z - cz) * (z - cz) < rSq) return false;
        }
        for (const r of def.ramps) {
          const cx = Math.max(r.minX, Math.min(r.maxX, x));
          const cz = Math.max(r.minZ, Math.min(r.maxZ, z));
          if ((x - cx) * (x - cx) + (z - cz) * (z - cz) >= rSq) continue;
          const t =
            r.axis === 'x'
              ? Math.max(0, Math.min(1, (cx - r.minX) / (r.maxX - r.minX)))
              : Math.max(0, Math.min(1, (cz - r.minZ) / (r.maxZ - r.minZ)));
          if (r.yAtMin + (r.yAtMax - r.yAtMin) * t > y + STEP_NAV) return false;
        }
        return true;
      };
      const dirs: ReadonlyArray<readonly [number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
        [0.7071, 0.7071],
        [0.7071, -0.7071],
        [-0.7071, 0.7071],
        [-0.7071, -0.7071],
      ];

      const violations: string[] = [];
      for (let x = def.bounds.min.x + 1.25; x <= def.bounds.max.x - 1.25; x += 0.25) {
        for (let z = def.bounds.min.z + 1.25; z <= def.bounds.max.z - 1.25; z += 0.25) {
          const y = walkableFloorY(x, z);
          if (!isClear(x, y, z, AGENT_RADIUS)) continue;

          const hE = walkableFloorY(x + 0.55, z);
          const hW = walkableFloorY(x - 0.55, z);
          const hN = walkableFloorY(x, z - 0.55);
          const hS = walkableFloorY(x, z + 0.55);
          if ((hE > y + STEP_NAV && hW > y + STEP_NAV) || (hN > y + STEP_NAV && hS > y + STEP_NAV)) {
            violations.push(`recessed@(${x},${y.toFixed(2)},${z})`);
            continue;
          }

          const wE = !isClear(x + 0.55, y, z, 0.02);
          const wW = !isClear(x - 0.55, y, z, 0.02);
          const wN = !isClear(x, y, z - 0.55, 0.02);
          const wS = !isClear(x, y, z + 0.55, 0.02);
          if (
            (wE && hW > y + STEP_NAV) ||
            (wW && hE > y + STEP_NAV) ||
            (wN && hS > y + STEP_NAV) ||
            (wS && hN > y + STEP_NAV)
          ) {
            violations.push(`ditch@(${x},${y.toFixed(2)},${z})`);
            continue;
          }

          if (Math.round(x * 2) === x * 2 && Math.round(z * 2) === z * 2) {
            let free = 0;
            for (const [dx, dz] of dirs) {
              let cur = { x, y, z };
              for (let s = 0; s < 5; s++) {
                cur = m.resolveHorizontalMove(cur, dx * 0.12, dz * 0.12, AGENT_RADIUS, STAND_HEIGHT);
                cur.y = m.groundHeight(cur.x, cur.z, cur.y);
              }
              if (Math.hypot(cur.x - x, cur.z - z) > 0.42) free++;
            }
            if (free <= 1) violations.push(`trapped@(${x},${y.toFixed(2)},${z})`);
          }
        }
      }
      assert.equal(
        violations.length,
        0,
        `${spec.id} found ${violations.length} trenches/ditches/pockets: ${violations.slice(0, 6).join(', ')}`,
      );
    });

    it(`${spec.id}: automated physics verification of ALL ${spec.expectedLineups} tactical lineups`, () => {
      const m = createMapBackend(spec.id);
      const lineups = m.def.lineups ?? [];
      assert.equal(lineups.length, spec.expectedLineups);
      assert.equal(m.metadata.lineups?.length, spec.expectedLineups);
      assert.equal(spec.lineupFactory().length, spec.expectedLineups);

      for (const lu of lineups) {
        const gh = m.groundHeight(lu.standPos.x, lu.standPos.z, lu.standPos.y);
        assert.ok(
          Math.abs(gh - lu.standPos.y) < 0.08,
          `${spec.id} lineup ${lu.id} standPos.y=${lu.standPos.y} mismatches groundHeight=${gh}`,
        );
        const res = m.resolveHorizontalMove(lu.standPos, 0, 0, AGENT_RADIUS, STAND_HEIGHT);
        assert.ok(
          dist2D(res, lu.standPos) < 0.05,
          `${spec.id} lineup ${lu.id} standPos overlaps wall`,
        );

        const thrower = makeTestAgent({
          id: 1,
          team: lu.side,
          pos: { ...lu.standPos },
          yaw: lu.aimYaw,
          pitch: lu.aimPitch,
          smokes: 1,
          flashes: 1,
          molotovs: 1,
          hes: 1,
        });
        const projectiles: ThrownProjectile[] = [];
        const smokes: SmokeCloud[] = [];
        const fires: FireZone[] = [];
        assert.ok(throwUtility(thrower, lu.utility, projectiles, 600) !== null);

        let poppedFlashPos: { x: number; y: number; z: number } | null = null;
        let explodedHePos: { x: number; y: number; z: number } | null = null;
        for (let t = 1; t <= 320 && projectiles.length > 0; t++) {
          const out = updateUtilities(
            projectiles,
            smokes,
            fires,
            [thrower],
            m,
            FIXED_DT,
            t,
            t * FIXED_DT,
          );
          if (out.flashes.length > 0) poppedFlashPos = out.flashes[0]!.pos;
          if (out.explosions.length > 0) explodedHePos = out.explosions[0]!.pos;
        }
        assert.equal(projectiles.length, 0, `${spec.id} lineup ${lu.id} failed to resolve`);

        if (lu.utility === 'smoke') {
          assert.equal(smokes.length, 1, `${spec.id} smoke lineup ${lu.id} failed to bloom`);
          const err = dist2D(smokes[0]!.pos, lu.targetPos);
          assert.ok(err <= 2.2, `${spec.id} smoke ${lu.id} landed ${err.toFixed(2)}m from target`);
        } else if (lu.utility === 'molotov') {
          assert.equal(fires.length, 1, `${spec.id} molotov lineup ${lu.id} failed to ignite`);
          const err = dist2D(fires[0]!.pos, lu.targetPos);
          assert.ok(err <= 2.2, `${spec.id} molotov ${lu.id} landed ${err.toFixed(2)}m from target`);
        } else if (lu.utility === 'he') {
          assert.ok(explodedHePos !== null, `${spec.id} HE lineup ${lu.id} failed to detonate`);
          const err = dist2D(explodedHePos, lu.targetPos);
          assert.ok(err <= 2.5, `${spec.id} HE ${lu.id} detonated ${err.toFixed(2)}m from target`);
        } else if (lu.utility === 'flash') {
          assert.ok(poppedFlashPos !== null, `${spec.id} flash lineup ${lu.id} failed to pop`);
          assert.equal(
            m.zoneAt(poppedFlashPos),
            lu.targetZone,
            `${spec.id} flash ${lu.id} popped in ${m.zoneAt(poppedFlashPos)} instead of ${lu.targetZone}`,
          );
          const distSelf = dist2D(poppedFlashPos, lu.standPos);
          assert.ok(
            distSelf >= 8.0,
            `${spec.id} flash ${lu.id} popped too close to thrower (${distSelf.toFixed(1)}m)`,
          );
        }
      }
    });
  }

  it('VisibleEnemyInfo reports exposedRegion="limb" and exact exposed arm visibleAimPoint when head & chest are occluded behind a wall', () => {
    // Wall covers X in [-5.0, 0.14] at Z in [-0.5, 0.5]:
    // Observer at (0, 0, +6) looking north (-Z) vs enemy at (0, 0, -4) facing south (+Z):
    // - Head (0, 1.62, -4), center chest (0, 1.24, -4), front chest (0, 1.24, -3.68), and right arm (-0.28, 1.16, -4) are ALL behind the wall.
    // - Enemy's left arm (+0.28, 1.16, -4) crosses Z=0 at X=+0.168 > 0.14 -> cleanly unobstructed!
    const coverDef: MapDefinition = {
      id: 'exposed_arm_range',
      name: 'Exposed Arm Range',
      bounds: { min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 10, z: 20 } },
      floorY: 0,
      boxes: [
        {
          id: 'corner_wall',
          min: { x: -5.0, y: 0, z: -0.5 },
          max: { x: 0.14, y: 4.0, z: 0.5 },
          material: 'sandstone',
          blocksSight: true,
          blocksMove: true,
        },
      ],
      ramps: [],
      zones: [
        {
          id: 'MID',
          label: 'Range',
          min: { x: -20, y: 0, z: -20 },
          max: { x: 20, y: 10, z: 20 },
          center: { x: 0, y: 0, z: 0 },
          neighbors: [],
          tacticalPoints: [],
        },
      ],
      navNodes: [{ id: 0, pos: { x: 0, y: 0, z: 6 }, zoneId: 'MID', neighbors: [] }],
      bombSites: [],
      ctSpawns: [{ pos: { x: 0, y: 0, z: 6 }, yaw: 0, zoneId: 'MID' }],
      tSpawns: [{ pos: { x: 0, y: 0, z: -4 }, yaw: Math.PI, zoneId: 'MID' }],
      tdmSpawns: [],
      sightlines: [],
    };
    const coverMap = new GridMapBackend(coverDef);

    const observer = makeTestAgent({
      id: 1,
      team: 'CT',
      pos: { x: 0, y: 0, z: 6 },
      yaw: 0,
      pitch: 0,
      activeWeapon: 'awp',
      primaryWeapon: 'awp',
      scopeLevel: 1,
      counterStrafeReady: true,
    });
    const peekingEnemy = makeTestAgent({
      id: 2,
      team: 'T',
      pos: { x: 0, y: 0, z: -4 },
      yaw: Math.PI, // facing +Z, so left arm sits at world X = +0.28, Y = 1.16, Z = -4
      hp: 100,
      armor: 100,
    });

    const mockWorld: WorldState = {
      tick: 10,
      simTime: 10 * FIXED_DT,
      mode: 'bomb_defusal',
      mapId: 'exposed_arm_range',
      phase: 'live',
      round: 1,
      roundTimeRemaining: 100,
      phaseTimer: 0,
      score: { CT: 0, T: 0 },
      roundWinner: null,
      roundEndReason: '',
      matchWinner: null,
      agents: [observer, peekingEnemy],
      bomb: {
        status: 'carried',
        carrierId: 2,
        pos: { ...peekingEnemy.pos },
        site: null,
        plantProgress: 0,
        planterId: null,
        defuseProgress: 0,
        defuserId: null,
        fuseRemaining: 40,
        lastTickSecond: 40,
      },
      projectiles: [],
      smokes: [],
      fires: [],
      droppedUtilities: [],
      recentFlashes: [],
      recentExplosions: [],
      recentSounds: [],
      recentTracers: [],
      killFeed: [],
    };

    const visible = findVisibleEnemies(observer, mockWorld, coverMap);
    assert.equal(visible.length, 1, 'Observer must spot enemy via exposed arm');
    const info = visible[0]!;
    assert.equal(info.id, 2);
    assert.equal(info.headVisible, false, 'Head must be occluded by wall');
    assert.equal(info.bodyVisible, true, 'Exposed arm must count as bodyVisible');
    assert.equal(info.exposedRegion, 'limb', 'exposedRegion must be "limb" when only arm peeks');
    assert.ok(info.visibleAimPoint !== undefined, 'visibleAimPoint must be populated');

    const expectedArmPos = { x: 0.28, y: 1.16, z: -4.0 };
    assert.ok(
      dist3D(info.visibleAimPoint, expectedArmPos) < 1e-4,
      `visibleAimPoint should match exact exposed arm hitbox (${JSON.stringify(expectedArmPos)}), got ${JSON.stringify(info.visibleAimPoint)}`,
    );

    // Aiming directly at visibleAimPoint has clear LOS and lands a clean direct arm hit!
    const obsEye = { x: observer.pos.x, y: observer.pos.y + STAND_EYE_HEIGHT, z: observer.pos.z };
    assert.equal(coverMap.hasLineOfSight(obsEye, info.visibleAimPoint), true);
    observer.yaw = yawToTarget(obsEye, info.visibleAimPoint);
    observer.pitch = pitchToTarget(obsEye, info.visibleAimPoint);
    const shot = resolveFireAction(
      observer,
      [observer, peekingEnemy],
      coverMap,
      [],
      new SeededRng(42),
      11,
      11 * FIXED_DT,
    );
    assert.equal(shot.hitEvents.length, 1, 'Sniper aiming at visibleAimPoint must hit exposed arm');
    assert.equal(shot.hitEvents[0]!.region, 'limb');
    assert.equal(shot.hitEvents[0]!.wallbang, false);
    assert.ok(peekingEnemy.hp < 40, `AWP arm hit should deal heavy damage, remaining HP=${peekingEnemy.hp}`);
  });
});
