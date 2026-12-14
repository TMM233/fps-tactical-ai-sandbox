import {
  AGENT_FOV_RAD,
  BOMB_BLAST_RADIUS,
  COUNTER_STRAFE_SPEED_THRESHOLD,
  DEFAULT_SIM_CONFIG,
  FLASH_MAX_BLIND_SECONDS,
  KIT_DEFUSE_SECONDS,
  LOCAL_RAY_COUNT,
  LOCAL_RAY_MAX_DIST,
  MAX_TURN_PITCH_PER_TICK,
  MAX_TURN_YAW_PER_TICK,
  MAX_VISION_RANGE,
  PLANT_SECONDS,
  SMOKE_DURATION,
  SMOKE_RADIUS,
  SimulationEngine,
  TICK_RATE,
  WEAPON_SPECS,
  angleDiff,
  clamp,
  cloneEmptyAction,
  dist2D,
  dist3D,
  getAgentEyePos,
  wrapAngle,
  yawToTarget,
  type AIStylePresetId,
  type AgentAction,
  type AgentState,
  type BombStatus,
  type DecisionTrace,
  type EquipSlot,
  type GameMode,
  type MapBackend,
  type SmokeOccluder,
  type Team,
  type TeamControllerSnapshot,
  type TeamStructuredObservation,
  type Vec3,
  type WorldState,
  type ZoneId,
} from '@sandbox/sim-core';
import {
  BotMatchOrchestrator,
  createTeamProfile,
  findNavPath,
} from '@sandbox/ai-bots';

// ============================================================================
// Shared Action & Steering Helpers (100% Canonical AgentAction Interface)
// ============================================================================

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
  if (mag > 1) return { moveForward: moveForward / mag, moveRight: moveRight / mag };
  return { moveForward, moveRight };
}

function turnToward(
  currentYaw: number,
  currentPitch: number,
  targetYaw: number,
  targetPitch: number,
): { turnYaw: number; turnPitch: number; yawErr: number; pitchErr: number } {
  const yawErr = wrapAngle(targetYaw - currentYaw);
  const pitchErr = clamp(targetPitch, -1.35, 1.35) - currentPitch;
  return {
    turnYaw: clamp(yawErr, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK),
    turnPitch: clamp(pitchErr, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK),
    yawErr,
    pitchErr,
  };
}

function getAgent(engine: SimulationEngine, id: number): AgentState {
  const a = engine.getWorldState().agents.find((x) => x.id === id);
  if (!a) throw new Error(`Agent ${id} not found`);
  return a;
}

function steerAgentsToTargets(
  engine: SimulationEngine,
  goals: Array<{
    agentId: number;
    target: Vec3;
    finalYaw?: number;
    finalPitch?: number;
    useDirect?: boolean;
    stopRadius?: number;
    equipSlot?: EquipSlot;
  }>,
  maxTicks = 1200,
): { arrived: boolean; ticks: number } {
  const paths = new Map<number, Vec3[]>();
  const pathIdx = new Map<number, number>();
  const lastRecompute = new Map<number, number>();

  for (let t = 0; t < maxTicks; t++) {
    const world = engine.getWorldState();
    const actions: Record<number, Partial<AgentAction>> = {};
    let allDone = true;

    for (const g of goals) {
      const a = world.agents.find((x) => x.id === g.agentId);
      if (!a || !a.alive) continue;
      const act = cloneEmptyAction();
      if (g.equipSlot && a.activeSlot !== g.equipSlot) {
        act.equipSlot = g.equipSlot;
      }

      const stopR = g.stopRadius ?? 0.25;
      const dist = dist2D(a.pos, g.target);
      const speed = Math.hypot(a.vel.x, a.vel.z);

      if (dist > stopR) {
        allDone = false;
        let wp = g.target;
        if (!g.useDirect) {
          const prevTick = lastRecompute.get(g.agentId) ?? -999;
          if (!paths.has(g.agentId) || t - prevTick >= 40) {
            paths.set(g.agentId, findNavPath(engine.mapMeta, a.pos, g.target));
            pathIdx.set(g.agentId, 0);
            lastRecompute.set(g.agentId, t);
          }
          const pts = paths.get(g.agentId)!;
          let idx = pathIdx.get(g.agentId) ?? 0;
          while (idx < pts.length - 1 && dist2D(a.pos, pts[idx]!) < 0.85) {
            idx++;
          }
          pathIdx.set(g.agentId, idx);
          wp = pts[idx] ?? g.target;
        }

        const dir = worldDirToLocalMove(wp.x - a.pos.x, wp.z - a.pos.z, a.yaw);
        act.moveForward = dir.moveForward;
        act.moveRight = dir.moveRight;
        const turn = turnToward(a.yaw, a.pitch, desiredYaw(a.pos, wp), 0);
        act.turnYaw = turn.turnYaw;
        act.turnPitch = turn.turnPitch;
      } else if (speed > 0.08) {
        allDone = false;
        const brake = worldDirToLocalMove(-a.vel.x, -a.vel.z, a.yaw);
        act.moveForward = brake.moveForward;
        act.moveRight = brake.moveRight;
        if (g.finalYaw !== undefined || g.finalPitch !== undefined) {
          const turn = turnToward(a.yaw, a.pitch, g.finalYaw ?? a.yaw, g.finalPitch ?? 0);
          act.turnYaw = turn.turnYaw;
          act.turnPitch = turn.turnPitch;
        }
      } else {
        const targetYaw = g.finalYaw ?? a.yaw;
        const targetPitch = g.finalPitch ?? 0;
        const turn = turnToward(a.yaw, a.pitch, targetYaw, targetPitch);
        act.turnYaw = turn.turnYaw;
        act.turnPitch = turn.turnPitch;
        if (Math.abs(turn.yawErr) > 0.005 || Math.abs(turn.pitchErr) > 0.005) {
          allDone = false;
        }
      }

      actions[g.agentId] = act;
    }

    engine.step(actions);
    if (allDone) return { arrived: true, ticks: t + 1 };
  }

  return { arrived: false, ticks: maxTicks };
}

function aimAndFire(
  engine: SimulationEngine,
  shooterId: number,
  aimPoint: Vec3,
  equipSlot?: EquipSlot,
): { fired: boolean; hitRegion: string | null; headshot: boolean; hitAgentId: number | null; tick: number } {
  for (let t = 0; t < 120; t++) {
    const a = getAgent(engine, shooterId);
    const eye = getAgentEyePos(a);
    const ty = desiredYaw(a.pos, aimPoint);
    const tp = desiredPitch(eye, aimPoint);
    const turn = turnToward(a.yaw, a.pitch, ty, tp);
    const speed = Math.hypot(a.vel.x, a.vel.z);
    const act = cloneEmptyAction();
    if (equipSlot && a.activeSlot !== equipSlot) act.equipSlot = equipSlot;
    act.turnYaw = turn.turnYaw;
    act.turnPitch = turn.turnPitch;
    if (speed > 0.05) {
      const brake = worldDirToLocalMove(-a.vel.x, -a.vel.z, a.yaw);
      act.moveForward = brake.moveForward;
      act.moveRight = brake.moveRight;
    }

    const activeGun =
      a.activeWeapon === 'ak47' ||
      a.activeWeapon === 'm4a1' ||
      a.activeWeapon === 'awp' ||
      a.activeWeapon === 'usp' ||
      a.activeWeapon === 'knife'
        ? a.guns[a.activeWeapon]
        : null;

    const ready =
      Math.abs(turn.yawErr) < 0.002 &&
      Math.abs(turn.pitchErr) < 0.002 &&
      speed < 0.05 &&
      a.counterStrafeReady &&
      (!equipSlot || a.activeSlot === equipSlot) &&
      activeGun !== null &&
      activeGun.cooldown <= 0 &&
      activeGun.reloadLeft <= 0;

    if (ready) {
      act.fire = true;
      const res = engine.step({ [shooterId]: act });
      const w = engine.getWorldState();
      const tracer = w.recentTracers.find((tr) => tr.tick === res.tick && tr.shooterId === shooterId);
      return {
        fired: Boolean(tracer),
        hitRegion: tracer?.hitRegion ?? null,
        headshot: Boolean(tracer?.headshot),
        hitAgentId: tracer?.hitAgentId ?? null,
        tick: res.tick,
      };
    }

    engine.step({ [shooterId]: act });
  }
  return { fired: false, hitRegion: null, headshot: false, hitAgentId: null, tick: engine.getWorldState().tick };
}

function fmt(n: number, d = 2): string {
  return Number.isFinite(n) ? n.toFixed(d) : 'NaN';
}

function pct(num: number, den: number): string {
  if (den <= 0) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
}

// ============================================================================
// AREA 1: Live Player Physics & Mechanics Playtest (Controlling Agent 0)
// ============================================================================

function runArea1PhysicsPlaytest(): void {
  console.log('\n====================================================================');
  console.log('AREA 1: LIVE PLAYER PHYSICS & MECHANICS PLAYTEST (AGENT 0 CONTROL)');
  console.log('====================================================================');

  // --------------------------------------------------------------------------
  // 1.0 CRITICAL MAP SPAWN-TO-SPAWN LOS CHECK (Tick 0)
  // --------------------------------------------------------------------------
  {
    const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 10 });
    const ctSpawnVis: string[] = [];
    const tSpawnVis: string[] = [];
    for (let id = 0; id < 5; id++) {
      const obs = engine.getTeamStructuredObservation(id);
      ctSpawnVis.push(`CT#${id}:${obs.visibleEnemies.length}vis(${obs.visibleEnemies.map((e) => `#${e.id}@${fmt(e.distance, 1)}m[H:${e.headVisible ? 'Y' : 'N'},B:${e.bodyVisible ? 'Y' : 'N'}]`).join(',')})`);
    }
    for (let id = 5; id < 10; id++) {
      const obs = engine.getTeamStructuredObservation(id);
      tSpawnVis.push(`T#${id}:${obs.visibleEnemies.length}vis(${obs.visibleEnemies.map((e) => `#${e.id}@${fmt(e.distance, 1)}m[H:${e.headVisible ? 'Y' : 'N'},B:${e.bodyVisible ? 'Y' : 'N'}]`).join(',')})`);
    }
    console.log('\n[1.0 Map Spawn-to-Spawn Sightline Check (Tick 0, before any movement!)]');
    console.log(`  CT Spawns: ${ctSpawnVis.join(' | ')}`);
    console.log(`  T Spawns:  ${tSpawnVis.join(' | ')}`);
  }

  // --------------------------------------------------------------------------
  // 1.1 Movement, Speed Caps, Diagonal Normalization & Counter-Strafing
  // --------------------------------------------------------------------------
  {
    const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 11, roundTimeSeconds: 300 });
    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: -4.0, y: 0, z: -27.5 }, finalYaw: Math.PI }]);

    const measureSteadySpeed = (opts: Partial<AgentAction>, ticks = 50): { maxSpeed: number; ticksTo95: number } => {
      for (let i = 0; i < 40; i++) {
        const a = getAgent(engine, 0);
        if (Math.hypot(a.vel.x, a.vel.z) < 0.01) break;
        const b = worldDirToLocalMove(-a.vel.x, -a.vel.z, a.yaw);
        engine.step({ 0: { moveForward: b.moveForward, moveRight: b.moveRight } });
      }
      const speeds: number[] = [];
      let maxSpd = 0;
      for (let i = 0; i < ticks; i++) {
        engine.step({ 0: opts });
        const a = getAgent(engine, 0);
        const s = Math.hypot(a.vel.x, a.vel.z);
        speeds.push(s);
        if (s > maxSpd) maxSpd = s;
      }
      const ticksTo95 = speeds.findIndex((s) => s >= maxSpd * 0.95) + 1;
      return { maxSpeed: maxSpd, ticksTo95 };
    };

    const m4Run = measureSteadySpeed({ moveRight: 1, equipSlot: 1 }, 45);
    const diagRun = measureSteadySpeed({ moveForward: 1, moveRight: -1, equipSlot: 1 }, 45);
    const walkTest = measureSteadySpeed({ moveRight: 1, walk: true, equipSlot: 1 }, 45);
    const crouchTest = measureSteadySpeed({ moveRight: -1, crouch: true, equipSlot: 1 }, 45);
    const knifeRun = measureSteadySpeed({ moveRight: 1, equipSlot: 3 }, 45);

    // Passive release from full M4A1 strafe speed
    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: -6.0, y: 0, z: -27.5 }, finalYaw: Math.PI, equipSlot: 1 }]);
    for (let i = 0; i < 40; i++) engine.step({ 0: { moveRight: -1 } });
    const prePassiveAgent = getAgent(engine, 0);
    const prePassiveSpeed = Math.hypot(prePassiveAgent.vel.x, prePassiveAgent.vel.z);
    const prePassiveSpread = prePassiveAgent.spreadCurrent;

    let passiveReadyTick = -1;
    let passiveZeroTick = -1;
    let spreadOnReadyTickPassive = -1;
    let spreadOneTickAfterReadyPassive = -1;
    for (let i = 1; i <= 40; i++) {
      engine.step({ 0: {} });
      const a = getAgent(engine, 0);
      const s = Math.hypot(a.vel.x, a.vel.z);
      if (passiveReadyTick === -1 && a.counterStrafeReady) {
        passiveReadyTick = i;
        spreadOnReadyTickPassive = a.spreadCurrent;
      } else if (passiveReadyTick !== -1 && i === passiveReadyTick + 1) {
        spreadOneTickAfterReadyPassive = a.spreadCurrent;
      }
      if (passiveZeroTick === -1 && s < 0.05) passiveZeroTick = i;
    }

    // Active Counter-Strafe
    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: -6.0, y: 0, z: -27.5 }, finalYaw: Math.PI, equipSlot: 1 }]);
    for (let i = 0; i < 40; i++) engine.step({ 0: { moveRight: -1 } });
    const preCSAgent = getAgent(engine, 0);
    const preCSSpeed = Math.hypot(preCSAgent.vel.x, preCSAgent.vel.z);
    const preCSSpread = preCSAgent.spreadCurrent;

    let csReadyTick = -1;
    let csZeroCrossSpeed = 0;
    let spreadOnCSReadyTick = -1;
    let spreadOneTickAfterCSReady = -1;
    const csTrajectory: string[] = [];
    for (let i = 1; i <= 15; i++) {
      engine.step({ 0: { moveRight: 1 } });
      const a = getAgent(engine, 0);
      const s = Math.hypot(a.vel.x, a.vel.z);
      csTrajectory.push(`t${i}:${fmt(a.vel.x, 2)}(cs=${a.counterStrafeReady ? 'Y' : 'N'},spr=${fmt(a.spreadCurrent, 4)})`);
      if (csReadyTick === -1 && a.counterStrafeReady) {
        csReadyTick = i;
        csZeroCrossSpeed = s;
        spreadOnCSReadyTick = a.spreadCurrent;
        engine.step({ 0: {} });
        spreadOneTickAfterCSReady = getAgent(engine, 0).spreadCurrent;
        break;
      }
    }

    console.log('\n[1.1 Movement & Counter-Strafing]');
    console.log(`  M4A1 run speed: ${fmt(m4Run.maxSpeed, 3)} m/s (spec 4.680), ticks to 95%: ${m4Run.ticksTo95}`);
    console.log(`  Diagonal run speed: ${fmt(diagRun.maxSpeed, 3)} m/s (no diagonal exploit: ${diagRun.maxSpeed <= 4.685})`);
    console.log(`  Shift-walk speed: ${fmt(walkTest.maxSpeed, 3)} m/s (spec 2.430)`);
    console.log(`  Crouch speed: ${fmt(crouchTest.maxSpeed, 3)} m/s (spec 1.800)`);
    console.log(`  Knife run speed: ${fmt(knifeRun.maxSpeed, 3)} m/s (spec 5.200)`);
    console.log(`  Passive release from ${fmt(prePassiveSpeed, 2)} m/s: counterStrafeReady at tick ${passiveReadyTick} (${fmt((passiveReadyTick / TICK_RATE) * 1000, 1)} ms), full stop at tick ${passiveZeroTick}`);
    console.log(`  Active counter-strafe from ${fmt(preCSSpeed, 2)} m/s: counterStrafeReady at tick ${csReadyTick} (${fmt((csReadyTick / TICK_RATE) * 1000, 1)} ms), speed=${fmt(csZeroCrossSpeed, 2)} m/s`);
    console.log(`  Counter-strafe trajectory: ${csTrajectory.join(' | ')}`);
    console.log(`  Spread (M4A1 base=0.0030): running=${fmt(preCSSpread, 4)}, on CS-ready tick=${fmt(spreadOnCSReadyTick, 4)}, 1 tick later=${fmt(spreadOneTickAfterCSReady, 4)}`);
    console.log(`  Spread (Passive): running=${fmt(prePassiveSpread, 4)}, on ready tick=${fmt(spreadOnReadyTickPassive, 4)}, 1 tick later=${fmt(spreadOneTickAfterReadyPassive, 4)}`);
  }

  // --------------------------------------------------------------------------
  // 1.2 Ramps (All 3), Elevation, Wall Collision & Sliding, Jump & Landing
  // --------------------------------------------------------------------------
  {
    const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 1, seed: 12, roundTimeSeconds: 300 });

    const testRampTraversal = (name: string, start: Vec3, end: Vec3) => {
      steerAgentsToTargets(engine, [{ agentId: 0, target: start }]);
      const yStart = getAgent(engine, 0).pos.y;
      const runLeg = (dest: Vec3) => {
        let maxStepDy = 0;
        let ungroundedTicks = 0;
        let prevY = getAgent(engine, 0).pos.y;
        let arrived = false;
        let ticks = 0;
        for (let t = 0; t < 500; t++) {
          const a = getAgent(engine, 0);
          if (dist2D(a.pos, dest) < 0.35) {
            arrived = true;
            ticks = t;
            break;
          }
          const dir = worldDirToLocalMove(dest.x - a.pos.x, dest.z - a.pos.z, a.yaw);
          const turn = turnToward(a.yaw, a.pitch, desiredYaw(a.pos, dest), 0);
          engine.step({ 0: { moveForward: dir.moveForward, moveRight: dir.moveRight, turnYaw: turn.turnYaw, turnPitch: turn.turnPitch } });
          const next = getAgent(engine, 0);
          const dy = Math.abs(next.pos.y - prevY);
          if (dy > maxStepDy) maxStepDy = dy;
          if (!next.grounded) ungroundedTicks++;
          prevY = next.pos.y;
        }
        const finalA = getAgent(engine, 0);
        return { arrived, ticks, endY: finalA.pos.y, maxStepDy, ungroundedTicks, zone: finalA.zoneId };
      };
      const leg1 = runLeg(end);
      const leg2 = runLeg(start);
      console.log(`  Ramp ${name}:`);
      console.log(`    Leg1 (${fmt(yStart, 2)} -> ${fmt(leg1.endY, 2)}): arrived=${leg1.arrived}, ticks=${leg1.ticks}, max|dy|/tick=${fmt(leg1.maxStepDy, 4)}, ungroundedTicks=${leg1.ungroundedTicks}, zone=${leg1.zone}`);
      console.log(`    Leg2 (${fmt(leg1.endY, 2)} -> ${fmt(leg2.endY, 2)}): arrived=${leg2.arrived}, ticks=${leg2.ticks}, max|dy|/tick=${fmt(leg2.maxStepDy, 4)}, ungroundedTicks=${leg2.ungroundedTicks}, zone=${leg2.zone}`);
    };

    console.log('\n[1.2 Ramps, Elevation, Wall Sliding & Jump]');
    testRampTraversal('CT_to_A', { x: 6.0, y: 0, z: -27.5 }, { x: 16.5, y: 1.2, z: -27.5 });
    testRampTraversal('A_LONG', { x: 28.5, y: 1.2, z: -15.5 }, { x: 28.5, y: 0, z: -5.0 });
    testRampTraversal('A_SHORT', { x: 17.8, y: 0, z: 8.0 }, { x: 17.8, y: 1.2, z: -14.5 });

    // Wall sliding diagonally into perim_north (z = -33) and fully settling into inner corner (x=-12.3, z=-33)
    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: -4.0, y: 0, z: -31.8 }, finalYaw: 0 }]);
    const startSlideX = getAgent(engine, 0).pos.x;
    let minZSeen = Infinity;
    let slideSpeedSum = 0;
    let slideSamples = 0;
    let outOfBounds = false;
    for (let t = 0; t < 80; t++) {
      engine.step({ 0: { moveForward: 1, moveRight: -1 } });
      const a = getAgent(engine, 0);
      if (a.pos.z < minZSeen) minZSeen = a.pos.z;
      if (a.pos.x < -36 || a.pos.x > 36 || a.pos.z < -34 || a.pos.z > 34) outOfBounds = true;
      if (t >= 20 && t < 55) {
        slideSpeedSum += Math.abs(a.vel.x);
        slideSamples++;
      }
    }
    const endSlidePos = getAgent(engine, 0).pos;
    // Push 160 ticks to guarantee arrival at corner before measuring jitter
    for (let t = 0; t < 160; t++) {
      engine.step({ 0: { moveForward: 1, moveRight: -1 } });
    }
    const cornerPositions: Vec3[] = [];
    for (let t = 0; t < 30; t++) {
      engine.step({ 0: { moveForward: 1, moveRight: -1 } });
      cornerPositions.push({ ...getAgent(engine, 0).pos });
    }
    let maxCornerJitter = 0;
    for (let i = 1; i < cornerPositions.length; i++) {
      const d = dist2D(cornerPositions[i - 1]!, cornerPositions[i]!);
      if (d > maxCornerJitter) maxCornerJitter = d;
    }
    const finalCorner = cornerPositions[cornerPositions.length - 1]!;
    console.log(`  Wall diagonal slide (perim_north z=-33): startX=${fmt(startSlideX, 2)} -> endX=${fmt(endSlidePos.x, 2)}, avgTangentialSpeed=${fmt(slideSpeedSum / Math.max(1, slideSamples), 2)} m/s, minZ=${fmt(minZSeen, 3)} (exact -32.640), OOB=${outOfBounds}`);
    console.log(`  Inner corner stability (settled 160t): pos=(${fmt(finalCorner.x, 3)}, ${fmt(finalCorner.z, 3)}), maxTickJitter=${fmt(maxCornerJitter, 6)}m`);

    // Jump & Landing
    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: 0, y: 0, z: -27.0 }, finalYaw: Math.PI }]);
    const preJumpSpread = getAgent(engine, 0).spreadCurrent;
    let apexY = 0;
    let airTicks = 0;
    let maxAirSpread = 0;
    let airCounterStrafeFalse = true;
    engine.step({ 0: { jump: true } });
    for (let t = 1; t <= 80; t++) {
      const a = getAgent(engine, 0);
      if (!a.grounded) {
        airTicks++;
        if (a.pos.y > apexY) apexY = a.pos.y;
        if (a.spreadCurrent > maxAirSpread) maxAirSpread = a.spreadCurrent;
        if (a.counterStrafeReady) airCounterStrafeFalse = false;
      } else if (t > 2) {
        break;
      }
      engine.step({ 0: {} });
    }
    const landedA = getAgent(engine, 0);
    console.log(`  Jump & Landing: apexY=${fmt(apexY, 3)}m (analytic 0.901m), airTicks=${airTicks} (${fmt((airTicks / TICK_RATE) * 1000, 1)}ms), landedY=${fmt(landedA.pos.y, 4)}, grounded=${landedA.grounded}, airCounterStrafeAlwaysFalse=${airCounterStrafeFalse}, spread=${fmt(preJumpSpread, 4)}->${fmt(maxAirSpread, 4)}`);

    // Check jumping onto 1.4m cover_ct_mid_w vs 1.3m cover_t_spawn_mid
    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: -4.9, y: 0, z: -21.2 }, finalYaw: Math.PI }]);
    for (let t = 0; t < 75; t++) engine.step({ 0: { moveForward: 1, jump: t === 5 } });
    const ctCoverY = getAgent(engine, 0).pos.y;

    steerAgentsToTargets(engine, [{ agentId: 0, target: { x: 0, y: 0, z: 22.0 }, finalYaw: Math.PI }]);
    let maxTBarrierY = 0;
    for (let t = 0; t < 75; t++) {
      engine.step({ 0: { moveForward: 1, jump: t === 5 } });
      const y = getAgent(engine, 0).pos.y;
      if (y > maxTBarrierY) maxTBarrierY = y;
    }
    const tBarrierFinalY = getAgent(engine, 0).pos.y;
    console.log(`  Box Jump Check: 1.4m cover_ct_mid_w finalY=${fmt(ctCoverY, 3)} (climbed=${ctCoverY > 1.2}); 1.3m cover_t_spawn_mid maxY=${fmt(maxTBarrierY, 3)} finalY=${fmt(tBarrierFinalY, 3)} (climbed=${tBarrierFinalY > 1.2})`);
  }

  // --------------------------------------------------------------------------
  // 1.3 Weapons, Hitboxes, Full-Auto Recoil Audit & Reload
  // --------------------------------------------------------------------------
  {
    console.log('\n[1.3 Weapons, Hitboxes, Spray Recoil & Reload]');

    // AK-47 Headshot, Chest, AND 15-shot Full-Auto Spray Recoil Audit
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 21, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: 0, y: 0, z: -25.0 }, finalYaw: Math.PI },
        { agentId: 1, target: { x: 2.0, y: 0, z: -25.0 }, finalYaw: Math.PI },
        { agentId: 5, target: { x: 0, y: 0, z: -16.0 }, finalYaw: 0 },
      ], 1400);
      const t0 = getAgent(engine, 0);
      const t1 = getAgent(engine, 1);
      const akHs = aimAndFire(engine, 5, { x: t0.pos.x, y: t0.pos.y + 1.62, z: t0.pos.z }, 1);
      const afterHs = getAgent(engine, 0);
      for (let i = 0; i < 30; i++) engine.step({});
      const akBody = aimAndFire(engine, 5, { x: t1.pos.x, y: t1.pos.y + 1.25, z: t1.pos.z }, 1);
      const afterBody = getAgent(engine, 1);

      // Spray 100 ticks full-auto with AK-47 (agent 5)
      steerAgentsToTargets(engine, [{ agentId: 5, target: { x: 0, y: 0, z: -16.0 }, finalYaw: Math.PI * 0.5 }]);
      const akRecoilAtShot: number[] = [];
      let akPeakRecoil = 0;
      for (let t = 0; t < 100; t++) {
        const preRecoil = getAgent(engine, 5).recoilAccum;
        const res = engine.step({ 5: { fire: true } });
        const a5 = getAgent(engine, 5);
        if (a5.recoilAccum > akPeakRecoil) akPeakRecoil = a5.recoilAccum;
        if (engine.getWorldState().recentTracers.some((tr) => tr.tick === res.tick && tr.shooterId === 5)) {
          akRecoilAtShot.push(preRecoil);
        }
      }

      console.log(`  AK-47:`);
      console.log(`    Headshot vs 100HP/100AP: hit=${akHs.hitRegion}, hs=${akHs.headshot}, alive=${afterHs.alive}, HP=${fmt(afterHs.hp, 1)}, AP=${fmt(afterHs.armor, 1)}`);
      console.log(`    Chest vs 100HP/100AP: hit=${akBody.hitRegion}, HP=${fmt(afterBody.hp, 1)} (dmg=${fmt(100 - afterBody.hp, 1)}), AP=${fmt(afterBody.armor, 1)}`);
      console.log(`    Full-Auto Spray (${akRecoilAtShot.length} shots in 1.56s): pre-shot recoilAccum=[${akRecoilAtShot.slice(0, 6).map((v) => fmt(v, 4)).join(', ')}], peakRecoil=${fmt(akPeakRecoil, 4)} (spec recoilPerShot=${WEAPON_SPECS.ak47.recoilPerShot}, recoilMax=${WEAPON_SPECS.ak47.recoilMax}, decayPerSec=${WEAPON_SPECS.ak47.recoilDecayPerSec})`);
    }

    // M4A1 Headshot, Full-Auto Recoil, Reload & Cancel
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 22, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: 0, y: 0, z: -25.0 }, finalYaw: Math.PI },
        { agentId: 5, target: { x: 0, y: 0, z: -16.0 }, finalYaw: 0 },
      ], 1400);
      const target5 = getAgent(engine, 5);
      const m4Hs = aimAndFire(engine, 0, { x: target5.pos.x, y: target5.pos.y + 1.62, z: target5.pos.z }, 1);
      const afterM4Hs = getAgent(engine, 5);

      steerAgentsToTargets(engine, [{ agentId: 0, target: { x: 0, y: 0, z: -25.0 }, finalYaw: -Math.PI * 0.5 }]);
      const startAmmo = getAgent(engine, 0).guns.m4a1.ammo;
      const shotTicks: number[] = [];
      const m4RecoilAtShot: number[] = [];
      let peakRecoil = 0;
      for (let t = 0; t < 64; t++) {
        const preRecoil = getAgent(engine, 0).recoilAccum;
        const res = engine.step({ 0: { fire: true } });
        const a0 = getAgent(engine, 0);
        if (a0.recoilAccum > peakRecoil) peakRecoil = a0.recoilAccum;
        if (engine.getWorldState().recentTracers.some((tr) => tr.tick === res.tick && tr.shooterId === 0)) {
          shotTicks.push(res.tick);
          m4RecoilAtShot.push(preRecoil);
        }
      }
      const shotsIn1s = startAmmo - getAgent(engine, 0).guns.m4a1.ammo;
      const intervals: number[] = [];
      for (let i = 1; i < shotTicks.length; i++) intervals.push(shotTicks[i]! - shotTicks[i - 1]!);
      const avgIntervalTicks = intervals.length > 0 ? intervals.reduce((s, v) => s + v, 0) / intervals.length : 0;

      const ammoBeforeReload = getAgent(engine, 0).guns.m4a1.ammo;
      const reserveBeforeReload = getAgent(engine, 0).guns.m4a1.reserve;
      engine.step({ 0: { reload: true } });
      const startedReload = getAgent(engine, 0).guns.m4a1.reloadLeft > 0;
      const reloadSoundEmitted = engine.getWorldState().recentSounds.some((s) => s.kind === 'reload' && s.sourceAgentId === 0);
      engine.step({ 0: { fire: true } });
      const firedMidReload = getAgent(engine, 0).guns.m4a1.ammo !== ammoBeforeReload;
      engine.step({ 0: { equipSlot: 3 } });
      engine.step({ 0: { equipSlot: 1 } });
      const cancelWorked =
        getAgent(engine, 0).guns.m4a1.reloadLeft === 0 &&
        getAgent(engine, 0).guns.m4a1.ammo === ammoBeforeReload;

      engine.step({ 0: { reload: true } });
      let reloadTicks = 1;
      while (getAgent(engine, 0).guns.m4a1.reloadLeft > 0 && reloadTicks < 300) {
        engine.step({});
        reloadTicks++;
      }
      const postReloadGun = getAgent(engine, 0).guns.m4a1;

      console.log(`  M4A1:`);
      console.log(`    Headshot vs 100HP/100AP: hit=${m4Hs.hitRegion}, hs=${m4Hs.headshot}, alive=${afterM4Hs.alive}, HP=${fmt(afterM4Hs.hp, 1)}, AP=${fmt(afterM4Hs.armor, 1)}`);
      console.log(`    Full-Auto Spray (${shotsIn1s} shots in 1.0s): avgInterval=${fmt(avgIntervalTicks, 2)}t (~${fmt((60 * TICK_RATE) / avgIntervalTicks, 0)} RPM), pre-shot recoilAccum=[${m4RecoilAtShot.slice(0, 6).map((v) => fmt(v, 4)).join(', ')}], peakRecoil=${fmt(peakRecoil, 4)} (spec recoilMax=${WEAPON_SPECS.m4a1.recoilMax})`);
      console.log(`    Reload: started=${startedReload}, sound=${reloadSoundEmitted}, blockedFire=${!firedMidReload}, cancelWorked=${cancelWorked}, fullTicks=${reloadTicks} (${fmt(reloadTicks / TICK_RATE, 2)}s), ammo ${ammoBeforeReload}->${postReloadGun.ammo}, reserve ${reserveBeforeReload}->${postReloadGun.reserve}`);
    }

    // AWP, USP-S, Knife (with proper cooldown wait)
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 23, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 4, target: { x: 0, y: 0, z: -25.0 }, finalYaw: Math.PI },
        { agentId: 0, target: { x: -3.0, y: 0, z: -25.0 }, finalYaw: Math.PI },
        { agentId: 5, target: { x: 0, y: 0, z: -16.0 }, finalYaw: 0 },
        { agentId: 6, target: { x: 1.5, y: 0, z: -16.0 }, finalYaw: 0 },
        { agentId: 7, target: { x: -3.0, y: 0, z: -16.0 }, finalYaw: 0 },
        { agentId: 8, target: { x: -6.0, y: 0, z: -25.0 }, finalYaw: -Math.PI * 0.5 },
      ], 1400);

      const t5 = getAgent(engine, 5);
      const awpChest = aimAndFire(engine, 4, { x: t5.pos.x, y: t5.pos.y + 1.25, z: t5.pos.z }, 1);
      const afterAwpChest = getAgent(engine, 5);
      let boltTicks = 0;
      while (getAgent(engine, 4).guns.awp.cooldown > 0 && boltTicks < 200) {
        engine.step({});
        boltTicks++;
      }
      const t6 = getAgent(engine, 6);
      const awpLeg = aimAndFire(engine, 4, { x: t6.pos.x, y: t6.pos.y + 0.35, z: t6.pos.z }, 1);
      const afterAwpLeg = getAgent(engine, 6);

      const t7 = getAgent(engine, 7);
      const uspHs1 = aimAndFire(engine, 0, { x: t7.pos.x, y: t7.pos.y + 1.62, z: t7.pos.z }, 2);
      const afterUsp1 = getAgent(engine, 7);
      const uspHs2 = aimAndFire(engine, 0, { x: t7.pos.x, y: t7.pos.y + 1.62, z: t7.pos.z }, 2);
      const afterUsp2 = getAgent(engine, 7);

      const t8 = getAgent(engine, 8);
      const knifeFarDist = dist2D(getAgent(engine, 0).pos, t8.pos);
      const knifeFar = aimAndFire(engine, 0, { x: t8.pos.x, y: t8.pos.y + 1.25, z: t8.pos.z }, 3);
      const afterKnifeFar = getAgent(engine, 8);

      steerAgentsToTargets(engine, [{ agentId: 0, target: { x: -4.5, y: 0, z: -25.0 }, useDirect: true, equipSlot: 3 }], 200);
      const t8Now = getAgent(engine, 8);
      const knifeCloseDist = dist2D(getAgent(engine, 0).pos, t8Now.pos);
      const knifeClose = aimAndFire(engine, 0, { x: t8Now.pos.x, y: t8Now.pos.y + 1.25, z: t8Now.pos.z }, 3);
      const afterKnifeClose = getAgent(engine, 8);

      console.log(`  AWP:`);
      console.log(`    Chest vs 100HP/100AP: hit=${awpChest.hitRegion}, alive=${afterAwpChest.alive}, HP=${fmt(afterAwpChest.hp, 1)}, boltCooldown=${boltTicks}t (${fmt(boltTicks / TICK_RATE, 2)}s)`);
      console.log(`    Leg vs 100HP/100AP: hit=${awpLeg.hitRegion}, alive=${afterAwpLeg.alive}, HP=${fmt(afterAwpLeg.hp, 1)}`);
      console.log(`  USP-S:`);
      console.log(`    1st HS: hit=${uspHs1.hitRegion}, HP=${fmt(afterUsp1.hp, 1)} | 2nd HS: hit=${uspHs2.hitRegion}, alive=${afterUsp2.alive}, HP=${fmt(afterUsp2.hp, 1)}`);
      console.log(`  Knife:`);
      console.log(`    At ${fmt(knifeFarDist, 2)}m (>2.35m): fired=${knifeFar.fired}, hit=${knifeFar.hitRegion}, targetHP=${fmt(afterKnifeFar.hp, 1)}`);
      console.log(`    At ${fmt(knifeCloseDist, 2)}m (<2.35m): fired=${knifeClose.fired}, hit=${knifeClose.hitRegion}, targetHP=${fmt(afterKnifeClose.hp, 1)} (dmg=${fmt(100 - afterKnifeClose.hp, 2)}, expect 35.75), ammo=${getAgent(engine, 0).guns.knife.ammo}`);
    }
  }

  // --------------------------------------------------------------------------
  // 1.4 Utilities (Smoke LOS, inSmoke, Persistence; Flash; Stealth Sound)
  // --------------------------------------------------------------------------
  {
    console.log('\n[1.4 Utilities & Stealth Sound]');

    // Smoke LOS, inSmoke, bullet penetration, exact persistence
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 31, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: 0, y: 0, z: -25.0 }, finalYaw: Math.PI },
        { agentId: 1, target: { x: 2.0, y: 0, z: -18.0 }, finalYaw: Math.PI },
        { agentId: 5, target: { x: 0, y: 0, z: -12.0 }, finalYaw: 0 },
      ], 1400);

      const preVisCT = engine.getTeamStructuredObservation(0).visibleEnemies.some((e) => e.id === 5);
      const preVisT = engine.getTeamStructuredObservation(5).visibleEnemies.some((e) => e.id === 0);

      steerAgentsToTargets(engine, [{ agentId: 0, target: { x: 0, y: 0, z: -25.0 }, finalYaw: Math.PI, finalPitch: -0.22, equipSlot: 4 }], 80);
      engine.step({ 0: { fire: true } });

      let bloomTick = -1;
      let fullBloomTick = -1;
      let maxSmokeRadius = 0;
      let smokePos: Vec3 = { x: 0, y: 0, z: 0 };
      let visBlockedCT = false;
      let visBlockedT = false;
      let bulletPenetratedSmoke = false;
      let inSmokeDetected = false;
      let expireTick = -1;

      for (let t = 1; t <= 1600; t++) {
        engine.step({});
        const w = engine.getWorldState();
        if (w.smokes.length > 0) {
          const sm = w.smokes[0]!;
          if (bloomTick === -1) {
            bloomTick = w.tick;
            smokePos = { ...sm.pos };
          }
          if (sm.radius > maxSmokeRadius) maxSmokeRadius = sm.radius;
          if (fullBloomTick === -1 && sm.bloomProgress >= 0.999) {
            fullBloomTick = w.tick;
            visBlockedCT = !engine.getTeamStructuredObservation(0).visibleEnemies.some((e) => e.id === 5);
            visBlockedT = !engine.getTeamStructuredObservation(5).visibleEnemies.some((e) => e.id === 0);
            const preHp5 = getAgent(engine, 5).hp;
            aimAndFire(engine, 0, { x: 0, y: 1.25, z: -12.0 }, 1);
            bulletPenetratedSmoke = getAgent(engine, 5).hp < preHp5;
            steerAgentsToTargets(engine, [{ agentId: 1, target: smokePos, useDirect: true }], 260);
            inSmokeDetected = getAgent(engine, 1).inSmoke;
          }
        } else if (bloomTick !== -1 && expireTick === -1) {
          expireTick = w.tick;
          break;
        }
      }
      const postExpireVisCT = engine.getTeamStructuredObservation(0).visibleEnemies.some((e) => e.id === 5);
      console.log(`  Smoke:`);
      console.log(`    Pre-smoke LOS: CT->T=${preVisCT}, T->CT=${preVisT}`);
      console.log(`    Bloom pos=(${fmt(smokePos.x, 1)}, ${fmt(smokePos.y, 1)}, ${fmt(smokePos.z, 1)}), maxRadius=${fmt(maxSmokeRadius, 2)}m, bloomTime=${fmt((fullBloomTick - bloomTick) / TICK_RATE, 2)}s`);
      console.log(`    LOS blocked: CT->T=${visBlockedCT}, T->CT=${visBlockedT}; inSmokeFlag=${inSmokeDetected}; bulletsPenetrateSmoke=${bulletPenetratedSmoke}`);
      console.log(`    Exact persistence: ${expireTick - bloomTick} ticks (${fmt((expireTick - bloomTick) / TICK_RATE, 2)}s, spec ${SMOKE_DURATION}s), postExpireVisCT=${postExpireVisCT}`);
    }

    // Flashbang test
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 32, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: 0, y: 0, z: -25.0 }, finalYaw: Math.PI, finalPitch: -0.15, equipSlot: 5 },
        { agentId: 5, target: { x: 0, y: 0, z: -12.0 }, finalYaw: 0 },
        { agentId: 6, target: { x: 1.5, y: 0, z: -12.0 }, finalYaw: Math.PI },
        { agentId: 7, target: { x: -6.5, y: 0, z: -5.5 }, finalYaw: 0 },
      ], 1400);

      engine.step({ 0: { fire: true } });
      let flashPopped = false;
      let popPos: Vec3 = { x: 0, y: 0, z: 0 };
      let blindFacing = 0;
      let blindAway = 0;
      let blindWall = 0;
      let blindSelf = 0;
      let visWhileBlinded = -1;
      let decayTicks = 0;

      for (let t = 1; t <= 350; t++) {
        engine.step({});
        const w = engine.getWorldState();
        if (!flashPopped && w.recentFlashes.length > 0) {
          flashPopped = true;
          popPos = { ...w.recentFlashes[0]!.pos };
          blindFacing = getAgent(engine, 5).flashBlindness;
          blindAway = getAgent(engine, 6).flashBlindness;
          blindWall = getAgent(engine, 7).flashBlindness;
          blindSelf = getAgent(engine, 0).flashBlindness;
          visWhileBlinded = engine.getTeamStructuredObservation(5).visibleEnemies.length;
        } else if (flashPopped) {
          decayTicks++;
          if (getAgent(engine, 5).flashBlindness <= 0.001) break;
        }
      }
      console.log(`  Flashbang: popped=${flashPopped} @(${fmt(popPos.x, 1)},${fmt(popPos.y, 1)},${fmt(popPos.z, 1)}), facing=${fmt(blindFacing, 3)}(vis=${visWhileBlinded}), away=${fmt(blindAway, 3)}, wallOccluded=${fmt(blindWall, 3)}, self=${fmt(blindSelf, 3)}, decay=${decayTicks}t (${fmt(decayTicks / TICK_RATE, 2)}s / spec ${FLASH_MAX_BLIND_SECONDS}s)`);
    }

    // Stealth Sound
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 33, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: 0, y: 0, z: -13.0 }, finalYaw: 0 },
        { agentId: 5, target: { x: -3.0, y: 0, z: -4.0 }, finalYaw: 0 },
      ], 1400);
      for (let i = 0; i < 170; i++) engine.step({});

      let runWorldSteps = 0;
      const seenRunIds = new Set<number>();
      for (let t = 0; t < 96; t++) {
        const res = engine.step({ 5: { moveRight: 1, walk: false } });
        for (const s of res.audioStimuli) if (s.kind === 'footstep') runWorldSteps++;
        for (const hs of engine.getTeamStructuredObservation(0).heardSounds) if (hs.kind === 'footstep') seenRunIds.add(hs.id);
      }
      for (let i = 0; i < 170; i++) engine.step({});

      let walkWorldSteps = 0;
      let walkHeardSteps = 0;
      for (let t = 0; t < 96; t++) {
        const res = engine.step({ 5: { moveRight: -1, walk: true } });
        for (const s of res.audioStimuli) if (s.kind === 'footstep') walkWorldSteps++;
        if (engine.getTeamStructuredObservation(0).heardSounds.some((hs) => hs.kind === 'footstep')) walkHeardSteps++;
      }

      let crouchWorldSteps = 0;
      let crouchHeardSteps = 0;
      for (let t = 0; t < 96; t++) {
        const res = engine.step({ 5: { moveRight: 1, crouch: true } });
        for (const s of res.audioStimuli) if (s.kind === 'footstep') crouchWorldSteps++;
        if (engine.getTeamStructuredObservation(0).heardSounds.some((hs) => hs.kind === 'footstep')) crouchHeardSteps++;
      }

      console.log(`  Stealth Footsteps (9.5m, 1.5s): Run=${runWorldSteps} emitted / ${seenRunIds.size} heard | Shift-Walk=${walkWorldSteps}/${walkHeardSteps} | Crouch=${crouchWorldSteps}/${crouchHeardSteps}`);
    }
  }

  // --------------------------------------------------------------------------
  // 1.5 Bomb Objective Lifecycle
  // --------------------------------------------------------------------------
  {
    console.log('\n[1.5 Bomb Objective Lifecycle]');
    // Site A plant, cancel, post-plant T elim, kit defuse
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 1, seed: 41, roundTimeSeconds: 300 });
      for (let t = 0; t < 40; t++) engine.step({ 1: { interact: true } });
      const outsideBlocked = engine.getWorldState().bomb.plantProgress === 0 && engine.getWorldState().bomb.status === 'carried';

      steerAgentsToTargets(engine, [
        { agentId: 1, target: { x: 25.5, y: 1.2, z: -23.0 } },
        { agentId: 0, target: { x: 18.0, y: 1.2, z: -23.0 } },
      ], 1600);

      let plantStartSound = false;
      for (let t = 0; t < 80; t++) {
        const res = engine.step({ 1: { interact: true } });
        if (res.audioStimuli.some((s) => s.kind === 'plant_start')) plantStartSound = true;
      }
      const midPlantProg = engine.getWorldState().bomb.plantProgress;
      for (let t = 0; t < 20; t++) engine.step({ 1: { moveForward: 1, interact: true } });
      const canceledProg = engine.getWorldState().bomb.plantProgress;

      steerAgentsToTargets(engine, [{ agentId: 1, target: { x: 25.5, y: 1.2, z: -23.0 }, useDirect: true }], 120);
      let plantTicks = 0;
      let plantCompleteSound = false;
      while (engine.getWorldState().bomb.status !== 'planted' && plantTicks < 300) {
        const res = engine.step({ 1: { interact: true } });
        if (res.audioStimuli.some((s) => s.kind === 'plant_complete')) plantCompleteSound = true;
        plantTicks++;
      }
      const plantedState = engine.getWorldState().bomb;
      let bombTickSound = false;
      for (let t = 0; t < 80; t++) {
        const res = engine.step({});
        if (res.audioStimuli.some((s) => s.kind === 'bomb_tick')) bombTickSound = true;
      }

      const tPos = getAgent(engine, 1).pos;
      for (let shot = 0; shot < 10 && getAgent(engine, 1).alive; shot++) {
        aimAndFire(engine, 0, { x: tPos.x, y: tPos.y + 1.62, z: tPos.z }, 1);
      }
      const tElimPostPlantPhase = engine.getWorldState().phase;

      steerAgentsToTargets(engine, [{ agentId: 0, target: plantedState.pos, stopRadius: 1.2, useDirect: true }], 300);
      let defuseTicks = 0;
      let defuseStartSound = false;
      while (engine.getWorldState().phase === 'live' && defuseTicks < 450) {
        const res = engine.step({ 0: { interact: true } });
        if (res.audioStimuli.some((s) => s.kind === 'defuse_start')) defuseStartSound = true;
        defuseTicks++;
      }
      const endW = engine.getWorldState();
      console.log(`  Site A Plant & Kit Defuse: outsideBlocked=${outsideBlocked}, plant_start=${plantStartSound}, cancel=${fmt(midPlantProg, 2)}->${fmt(canceledProg, 2)}, plantTicks=${plantTicks} (${fmt(plantTicks / TICK_RATE, 2)}s / spec ${PLANT_SECONDS}s), plant_complete=${plantCompleteSound}, bomb_tick=${bombTickSound}, postPlantTElimLive=${tElimPostPlantPhase === 'live'}, defuse_start=${defuseStartSound}, defuseTicks=${defuseTicks} (${fmt(defuseTicks / TICK_RATE, 2)}s / spec ${KIT_DEFUSE_SECONDS}s), winner=${endW.roundWinner}(${endW.roundEndReason})`);
    }

    // Drop / Pickup / Site B Plant / Detonation
    {
      const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 2, seed: 42, roundTimeSeconds: 300 });
      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: 0, y: 0, z: -18.0 }, finalYaw: Math.PI },
        { agentId: 2, target: { x: 0, y: 0, z: -12.0 }, finalYaw: 0 },
        { agentId: 3, target: { x: -4.0, y: 0, z: -5.0 }, finalYaw: 0 },
      ], 1400);

      const pos2 = getAgent(engine, 2).pos;
      for (let shot = 0; shot < 10 && getAgent(engine, 2).alive; shot++) {
        aimAndFire(engine, 0, { x: pos2.x, y: pos2.y + 1.62, z: pos2.z }, 1);
      }
      const droppedBomb = engine.getWorldState().bomb;
      const droppedOk = droppedBomb.status === 'dropped' && droppedBomb.carrierId === null && !getAgent(engine, 2).hasBomb;

      steerAgentsToTargets(engine, [
        { agentId: 0, target: { x: -19.0, y: 0, z: -23.0 } },
        { agentId: 3, target: droppedBomb.pos, stopRadius: 0.7 },
      ], 900);
      const pickedUpBomb = engine.getWorldState().bomb;
      const pickupOk = pickedUpBomb.status === 'carried' && pickedUpBomb.carrierId === 3 && getAgent(engine, 3).hasBomb;

      steerAgentsToTargets(engine, [{ agentId: 3, target: { x: -26.5, y: 0, z: -23.0 } }], 1000);
      let plantBTicks = 0;
      while (engine.getWorldState().bomb.status !== 'planted' && plantBTicks < 300) {
        engine.step({ 3: { interact: true } });
        plantBTicks++;
      }
      const plantedB = engine.getWorldState().bomb;
      steerAgentsToTargets(engine, [{ agentId: 3, target: { x: -25.0, y: 0, z: 12.0 } }], 600);
      let detTicks = 0;
      while (engine.getWorldState().phase === 'live' && detTicks < 3000) {
        engine.step({});
        detTicks++;
      }
      const detW = engine.getWorldState();
      console.log(`  Drop/Pickup/SiteB/Detonation: drop=${droppedOk}, pickup=${pickupOk}, site=${plantedB.site}, status=${detW.bomb.status}, winner=${detW.roundWinner}(${detW.roundEndReason}), CT#0(7.5m)Alive=${getAgent(engine, 0).alive}(bombKillFeed=${detW.killFeed.some((k) => k.weapon === 'bomb' && k.victimId === 0)}), T#3(35m)Alive=${getAgent(engine, 3).alive}, blastRadius=${BOMB_BLAST_RADIUS}m`);
    }
  }
}

// ============================================================================
// AREA 2: 3-Access-Mode Structured Info Retrieval & Zero-Leak Audit
// ============================================================================

function runArea2ObservationAudit(): void {
  console.log('\n====================================================================');
  console.log('AREA 2: 3-ACCESS-MODE INFO RETRIEVAL & ANTI-LEAK AUDIT (1,600+ TICKS)');
  console.log('====================================================================');

  const engine = new SimulationEngine({
    mode: 'bomb_defusal',
    teamSize: 5,
    seed: 777,
    maxRounds: 9,
    roundTimeSeconds: 90,
  });

  const orchestrator = new BotMatchOrchestrator({
    mapMeta: engine.mapMeta,
    ctProfile: createTeamProfile('structured', 'CT'),
    tProfile: createTeamProfile('adaptive', 'T'),
    seed: 777,
  });

  const agentIds = engine.getAgentIds();
  const map: MapBackend = engine.map;

  let liveTicksAudited = 0;
  let totalAgentObsChecked = 0;

  const coverage = {
    visibleEnemiesNonEmpty: 0,
    heardSoundsNonEmpty: 0,
    teamIntelNonEmpty: 0,
    visibleSmokesNonEmpty: 0,
    damageIndicatorActive: 0,
    bombPlantedTicks: 0,
    bombDroppedTicks: 0,
    radarKinds: new Set<string>(),
    audioStimuliKinds: new Set<string>(),
    rayCountOk: true,
    rayRangeOk: true,
    rayFrontMatchErrMax: 0,
  };

  const leaks = {
    visibleEnemyDeadOrSameTeam: 0,
    visibleEnemyWhileDeadOrBlind: 0,
    visibleEnemyOutOfFovOrRange: 0,
    visibleEnemyNoWallOrSmokeLos: 0,
    ctHiddenCarrierBombPosLeak: 0,
    ctHiddenCarrierBombSiteLeak: 0,
    ctHiddenCarrierPlantProgLeak: 0,
    ctHiddenCarrierRadarBombLeak: 0,
    ctUnseenDroppedBombPosLeak: 0,
    ctUnseenDroppedStatusSoftLeak: 0,
    tDefuseProgressLeak: 0,
    teamIntelFutureTickLeak: 0,
    teamIntelWrongTeamLeak: 0,
    teamIntelDeadTargetLeak: 0,
    teammateWrongTeamOrSelfLeak: 0,
    radarUnseenEnemyLeak: 0,
    selfSoundHeardLeak: 0,
    godCloneMutationLeaked: false,
    multimodalExtraKeys: 0,
    multimodalMissingKeys: 0,
    audioStimuliMismatch: 0,
  };

  const EXPECTED_MM_KEYS = [
    'accessMode',
    'tick',
    'simTime',
    'width',
    'height',
    'rgbFrame',
    'audioStereoPcm',
    'sampleRate',
  ].sort();

  const obsMap = new Map<number, TeamStructuredObservation>();
  let lastTraces: Record<number, DecisionTrace> = {};

  for (let tick = 0; tick < 2200; tick++) {
    const world = engine.getWorldState();
    if (world.phase === 'match_end') break;

    obsMap.clear();
    for (const id of agentIds) {
      obsMap.set(id, engine.getTeamStructuredObservation(id));
    }

    if (world.phase === 'live') {
      liveTicksAudited++;

      if (liveTicksAudited % 20 === 1) {
        const god = engine.getGodObservation(lastTraces);
        if (god.accessMode !== 'god_structured' || god.world.agents.length !== 10 || !god.mapMeta) {
          throw new Error('God observation malformed!');
        }
        if (liveTicksAudited === 1) {
          const origX = world.agents[0]!.pos.x;
          god.world.agents[0]!.pos.x = 99999;
          if (engine.getWorldState().agents[0]!.pos.x !== origX) {
            leaks.godCloneMutationLeaked = true;
          }
        }
      }

      if (liveTicksAudited % 50 === 1) {
        const fakeRgb = new Uint8ClampedArray(16 * 12 * 4);
        const fakePcm = new Float32Array(256);
        const mm = engine.createMultimodalObservationShell(0, 16, 12, fakeRgb, fakePcm, 44100);
        const keys = Object.keys(mm).sort();
        for (const k of keys) if (!EXPECTED_MM_KEYS.includes(k)) leaks.multimodalExtraKeys++;
        for (const k of EXPECTED_MM_KEYS) if (!keys.includes(k)) leaks.multimodalMissingKeys++;
      }

      const activeSmokes: SmokeOccluder[] = world.smokes.filter((s) => s.remainingSeconds > 0 && s.radius > 0.05);
      const agentsById = new Map<number, AgentState>();
      for (const a of world.agents) agentsById.set(a.id, a);

      if (world.bomb.status === 'planted') coverage.bombPlantedTicks++;
      if (world.bomb.status === 'dropped') coverage.bombDroppedTicks++;

      for (const id of agentIds) {
        totalAgentObsChecked++;
        const obs = obsMap.get(id)!;
        const trueAgent = agentsById.get(id)!;
        const eyePos = getAgentEyePos(trueAgent);

        if (obs.visibleEnemies.length > 0) coverage.visibleEnemiesNonEmpty++;
        if (obs.heardSounds.length > 0) coverage.heardSoundsNonEmpty++;
        if (obs.teamIntel.length > 0) coverage.teamIntelNonEmpty++;
        if (obs.visibleSmokes.length > 0) coverage.visibleSmokesNonEmpty++;
        if (obs.damageIndicator.active) coverage.damageIndicatorActive++;

        if (obs.localRayDistances.length !== LOCAL_RAY_COUNT) coverage.rayCountOk = false;
        for (const d of obs.localRayDistances) {
          if (!Number.isFinite(d) || d < 0 || d > LOCAL_RAY_MAX_DIST + 1e-4) coverage.rayRangeOk = false;
        }
        if (liveTicksAudited % 40 === 1 && id === 0) {
          const rayOrigin: Vec3 = {
            x: trueAgent.pos.x,
            y: trueAgent.pos.y + (trueAgent.crouched ? 0.8 : 1.0),
            z: trueAgent.pos.z,
          };
          const trueFront = map.raycast(
            rayOrigin,
            { x: -Math.sin(trueAgent.yaw), y: 0, z: -Math.cos(trueAgent.yaw) },
            LOCAL_RAY_MAX_DIST,
          );
          const expectedD = trueFront.hit ? trueFront.distance : LOCAL_RAY_MAX_DIST;
          const err = Math.abs(obs.localRayDistances[0]! - expectedD);
          if (err > coverage.rayFrontMatchErrMax) coverage.rayFrontMatchErrMax = err;
        }

        const halfFov = AGENT_FOV_RAD * 0.5 + 1e-4;
        for (const ve of obs.visibleEnemies) {
          const target = agentsById.get(ve.id);
          if (!trueAgent.alive || trueAgent.flashBlindness >= 0.85) leaks.visibleEnemyWhileDeadOrBlind++;
          if (!target || !target.alive || target.team === trueAgent.team) {
            leaks.visibleEnemyDeadOrSameTeam++;
            continue;
          }
          const d3 = dist3D(trueAgent.pos, target.pos);
          const d2 = dist2D(trueAgent.pos, target.pos);
          const relB = d2 > 1e-4 ? Math.abs(angleDiff(trueAgent.yaw, yawToTarget(trueAgent.pos, target.pos))) : 0;
          if (d3 > MAX_VISION_RANGE + 1e-3 || relB > halfFov) leaks.visibleEnemyOutOfFovOrRange++;
          const headY = target.crouched ? 1.1 : 1.62;
          const chestY = target.crouched ? 0.78 : 1.18;
          const headLos = map.hasLineOfSight(eyePos, { x: target.pos.x, y: target.pos.y + headY, z: target.pos.z }, activeSmokes);
          const chestLos = map.hasLineOfSight(eyePos, { x: target.pos.x, y: target.pos.y + chestY, z: target.pos.z }, activeSmokes);
          if (!headLos && !chestLos) leaks.visibleEnemyNoWallOrSmokeLos++;
        }

        if (world.bomb.status === 'carried' && trueAgent.team === 'CT') {
          if (obs.objective.knownBombPos !== null) leaks.ctHiddenCarrierBombPosLeak++;
          if (obs.objective.bombSite !== null) leaks.ctHiddenCarrierBombSiteLeak++;
          if (obs.objective.plantProgress !== 0) leaks.ctHiddenCarrierPlantProgLeak++;
          if (obs.radarBlips.some((b) => b.kind === 'bomb')) leaks.ctHiddenCarrierRadarBombLeak++;
        }
        if (world.bomb.status === 'dropped' && trueAgent.team === 'CT') {
          const bombSightTarget: Vec3 = { x: world.bomb.pos.x, y: world.bomb.pos.y + 0.25, z: world.bomb.pos.z };
          const bombDist = dist3D(eyePos, world.bomb.pos);
          const bombBearing = Math.abs(angleDiff(trueAgent.yaw, yawToTarget(trueAgent.pos, world.bomb.pos)));
          const ctCanSeeBomb =
            trueAgent.alive &&
            trueAgent.flashBlindness < 0.85 &&
            bombDist <= MAX_VISION_RANGE &&
            bombBearing <= halfFov &&
            map.hasLineOfSight(eyePos, bombSightTarget, activeSmokes);
          if (!ctCanSeeBomb && obs.objective.knownBombPos !== null) leaks.ctUnseenDroppedBombPosLeak++;
          if (!ctCanSeeBomb && obs.objective.bombStatus === 'dropped') leaks.ctUnseenDroppedStatusSoftLeak++;
        }
        if (world.bomb.status === 'planted' && trueAgent.team === 'T') {
          if (obs.objective.defuseProgress !== 0) leaks.tDefuseProgressLeak++;
        }

        for (const ti of obs.teamIntel) {
          if (ti.availableTick > world.tick || ti.observedTick >= ti.availableTick) leaks.teamIntelFutureTickLeak++;
          const reporter = agentsById.get(ti.reportedByAgentId);
          const target = agentsById.get(ti.targetId);
          if (!reporter || reporter.team !== trueAgent.team || !target || target.team === trueAgent.team) leaks.teamIntelWrongTeamLeak++;
          if (target && !target.alive) leaks.teamIntelDeadTargetLeak++;
        }

        for (const tm of obs.teammates) {
          const tAgent = agentsById.get(tm.id);
          if (!tAgent || tAgent.team !== trueAgent.team || tm.id === trueAgent.id) leaks.teammateWrongTeamOrSelfLeak++;
        }

        for (const blip of obs.radarBlips) {
          coverage.radarKinds.add(blip.kind);
          if (blip.kind === 'enemy_spotted') {
            if (!obs.visibleEnemies.some((ve) => dist3D(ve.pos, blip.pos) < 1e-4)) leaks.radarUnseenEnemyLeak++;
          } else if (blip.kind === 'enemy_reported') {
            if (!obs.teamIntel.some((ti) => dist3D(ti.pos, blip.pos) < 1e-4)) leaks.radarUnseenEnemyLeak++;
          }
        }

        for (const hs of obs.heardSounds) {
          const trueSound = world.recentSounds.find((rs) => rs.id === hs.id);
          if (trueSound && trueSound.sourceAgentId === trueAgent.id) leaks.selfSoundHeardLeak++;
        }
      }
    }

    const botOut = orchestrator.stepBots(obsMap);
    lastTraces = botOut.traces;
    const stepRes = engine.step(botOut.actions, botOut.traces);
    const fetchedStimuli = engine.getAudioStimuliForTick(stepRes.tick);
    if (fetchedStimuli.length !== stepRes.audioStimuli.length) leaks.audioStimuliMismatch++;
    for (const s of fetchedStimuli) coverage.audioStimuliKinds.add(s.kind);

    if (liveTicksAudited >= 1600) break;
  }

  console.log(`\n  Live ticks audited: ${liveTicksAudited} (${totalAgentObsChecked} TeamStructuredObservation checks)`);
  console.log(`  Feature Coverage: visEnemies=${coverage.visibleEnemiesNonEmpty}, heardSounds=${coverage.heardSoundsNonEmpty}, teamIntel=${coverage.teamIntelNonEmpty}, visSmokes=${coverage.visibleSmokesNonEmpty}, dmgIndicator=${coverage.damageIndicatorActive}, rays16=${coverage.rayCountOk}/${coverage.rayRangeOk}(err=${fmt(coverage.rayFrontMatchErrMax, 5)}m)`);
  console.log(`  RadarKinds: [${Array.from(coverage.radarKinds).sort().join(', ')}]`);
  console.log(`  AudioStimuliKinds: [${Array.from(coverage.audioStimuliKinds).sort().join(', ')}]`);
  console.log(`  Hard Leaks (ALL 0): vis(${leaks.visibleEnemyDeadOrSameTeam}/${leaks.visibleEnemyWhileDeadOrBlind}/${leaks.visibleEnemyOutOfFovOrRange}/${leaks.visibleEnemyNoWallOrSmokeLos}), ctBomb(${leaks.ctHiddenCarrierBombPosLeak}/${leaks.ctHiddenCarrierBombSiteLeak}/${leaks.ctHiddenCarrierPlantProgLeak}/${leaks.ctHiddenCarrierRadarBombLeak}/${leaks.ctUnseenDroppedBombPosLeak}), tDefuse(${leaks.tDefuseProgressLeak}), intel(${leaks.teamIntelFutureTickLeak}/${leaks.teamIntelWrongTeamLeak}/${leaks.teamIntelDeadTargetLeak}), tm/radar/selfSnd(${leaks.teammateWrongTeamOrSelfLeak}/${leaks.radarUnseenEnemyLeak}/${leaks.selfSoundHeardLeak}), godMut(${leaks.godCloneMutationLeaked}), mmKeys(${leaks.multimodalExtraKeys}/${leaks.multimodalMissingKeys}), audioMismatch(${leaks.audioStimuliMismatch})`);
  console.log(`  Soft Leak: CT sees objective.bombStatus==='dropped' while dropped bomb UNSEEN = ${leaks.ctUnseenDroppedStatusSoftLeak} agent-ticks`);
}

// ============================================================================
// AREA 3: Opposing AI Tactical Intelligence Playtest (Matches + Live Seat)
// ============================================================================

interface MatchMetrics {
  label: string;
  mode: GameMode;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  seed: number;
  roundsCompleted: number;
  score: { CT: number; T: number };
  roundEndReasons: Record<string, number>;
  shotsByTeam: { CT: number; T: number };
  hitsByTeam: { CT: number; T: number };
  csReadyShotsByTeam: { CT: number; T: number };
  killsByTeam: { CT: number; T: number };
  hsKillsByTeam: { CT: number; T: number };
  spawnToSpawnKills: number; // kills where BOTH killer & victim are in CT_SPAWN / T_SPAWN!
  earlyRoundKillsLt5s: number;
  killDistSum: number;
  killDistCount: number;
  killsByWeapon: Record<string, number>;
  flashedVictimKills: number;
  stuckEvents: Array<{
    round: number;
    tick: number;
    agentId: number;
    team: Team;
    zoneId: ZoneId;
    pos: Vec3;
    behavior: string;
    targetZone: ZoneId | null;
  }>;
  stuckByZone: Record<string, number>;
  builtInStuckRecoveryTicks: number;
  tradeTotalDeaths: number;
  tradeOpportunities: number;
  tradeFragsWithin2500ms: number;
  tradeFragsFromOpportunity: number;
  clumpSamples: { CT: number; T: number };
  crossfireSamples: { CT: number; T: number };
  sameZonePairSamples: { CT: number; T: number };
  entryWaveDeltasSec: number[];
  smokesThrown: { CT: number; T: number };
  flashesThrown: { CT: number; T: number };
  flashPops: {
    total: number;
    byTeam: { CT: number; T: number };
    blindedEnemyGt35: number;
    blindedEnemyGt85: number;
    enemiesBlindedCount: number;
    selfFlashedGt12: number;
    selfFlashedGt35: number;
    teamFlashedGt35: number;
    whiffFlashes: number;
    poppedNearSelfLt8m: number; // bounced off nearby wall / popped close to thrower!
    bouncedWallCount: number;
    ctCounterClearFlashes: number;
    ctCounterClearAttempts: number;
  };
  smokeAnalysis: {
    totalBlooms: number;
    tPreEntryExecuteSmokes: number;
    ctDefensiveChokeSmokes: number;
    ctRetakeBombSmokes: number;
    lowValueOrSpawnSmokes: number;
    smokesThatBlockedEnemyLos: number;
  };
  bombPlants: number;
  bombPlantsBySite: { A: number; B: number };
  defuseAttempts: number;
  defuseSuccesses: number;
  bombExplosions: number;
  planTransitions: Array<{
    round: number;
    simTime: number;
    team: Team;
    from: string;
    to: string;
    reason: string;
  }>;
  ctRotateOnPlantLatencies: number[];
  ctReachedPlantedSiteRate: { reached: number; totalNonSiteCTs: number };
  sampleTraces: Array<{
    round: number;
    tick: number;
    agentId: number;
    team: Team;
    role: string;
    planName: string;
    behavior: string;
    zoneId: ZoneId;
    reason: string;
  }>;
  playtesterStats?: {
    kills: number;
    deaths: number;
    flankShotsFromBehind: number;
    flashesThrownByPlaytester: number;
    enemiesBlindedByPlaytester: number;
  };
}

const CHOKE_AND_SITE_ZONES = new Set<ZoneId>([
  'SITE_A',
  'SITE_B',
  'A_LONG',
  'A_SHORT',
  'B_TUNNEL',
  'MID',
  'CT_MID',
  'A_DOORS',
]);

const SPAWN_ZONES = new Set<ZoneId>(['T_SPAWN', 'CT_SPAWN']);

interface PendingKillForTrade {
  tick: number;
  round: number;
  victimId: number;
  victimTeam: Team;
  killerId: number;
  hadOpportunity: boolean;
  traded: boolean;
}

interface ActiveSmokeTracker {
  id: number;
  ownerTeam: Team;
  pos: Vec3;
  blockedLos: boolean;
}

function runInstrumentedMatch(opts: {
  label: string;
  mode: GameMode;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  seed: number;
  targetRounds?: number;
  maxTicks?: number;
  tdmScoreLimit?: number;
  tdmTimeLimitSeconds?: number;
  enablePlaytesterSeat0?: boolean;
}): MatchMetrics {
  const targetRounds = opts.targetRounds ?? 8;
  const maxRounds = opts.mode === 'bomb_defusal' ? targetRounds * 2 + 1 : 1;
  const maxTicks = opts.maxTicks ?? (opts.mode === 'tdm' ? 4200 : targetRounds * 5500);

  const engine = new SimulationEngine({
    mode: opts.mode,
    teamSize: 5,
    seed: opts.seed,
    maxRounds,
    roundTimeSeconds: 95,
    tdmScoreLimit: opts.tdmScoreLimit ?? 30,
    tdmTimeLimitSeconds: opts.tdmTimeLimitSeconds ?? 65,
  });

  const orchestrator = new BotMatchOrchestrator({
    mapMeta: engine.mapMeta,
    ctProfile: createTeamProfile(opts.ctPreset, 'CT'),
    tProfile: createTeamProfile(opts.tPreset, 'T'),
    seed: opts.seed,
    humanAgentIds: opts.enablePlaytesterSeat0 ? [0] : [],
  });

  const metrics: MatchMetrics = {
    label: opts.label,
    mode: opts.mode,
    ctPreset: opts.ctPreset,
    tPreset: opts.tPreset,
    seed: opts.seed,
    roundsCompleted: 0,
    score: { CT: 0, T: 0 },
    roundEndReasons: {},
    shotsByTeam: { CT: 0, T: 0 },
    hitsByTeam: { CT: 0, T: 0 },
    csReadyShotsByTeam: { CT: 0, T: 0 },
    killsByTeam: { CT: 0, T: 0 },
    hsKillsByTeam: { CT: 0, T: 0 },
    spawnToSpawnKills: 0,
    earlyRoundKillsLt5s: 0,
    killDistSum: 0,
    killDistCount: 0,
    killsByWeapon: {},
    flashedVictimKills: 0,
    stuckEvents: [],
    stuckByZone: {},
    builtInStuckRecoveryTicks: 0,
    tradeTotalDeaths: 0,
    tradeOpportunities: 0,
    tradeFragsWithin2500ms: 0,
    tradeFragsFromOpportunity: 0,
    clumpSamples: { CT: 0, T: 0 },
    crossfireSamples: { CT: 0, T: 0 },
    sameZonePairSamples: { CT: 0, T: 0 },
    entryWaveDeltasSec: [],
    smokesThrown: { CT: 0, T: 0 },
    flashesThrown: { CT: 0, T: 0 },
    flashPops: {
      total: 0,
      byTeam: { CT: 0, T: 0 },
      blindedEnemyGt35: 0,
      blindedEnemyGt85: 0,
      enemiesBlindedCount: 0,
      selfFlashedGt12: 0,
      selfFlashedGt35: 0,
      teamFlashedGt35: 0,
      whiffFlashes: 0,
      poppedNearSelfLt8m: 0,
      bouncedWallCount: 0,
      ctCounterClearFlashes: 0,
      ctCounterClearAttempts: 0,
    },
    smokeAnalysis: {
      totalBlooms: 0,
      tPreEntryExecuteSmokes: 0,
      ctDefensiveChokeSmokes: 0,
      ctRetakeBombSmokes: 0,
      lowValueOrSpawnSmokes: 0,
      smokesThatBlockedEnemyLos: 0,
    },
    bombPlants: 0,
    bombPlantsBySite: { A: 0, B: 0 },
    defuseAttempts: 0,
    defuseSuccesses: 0,
    bombExplosions: 0,
    planTransitions: [],
    ctRotateOnPlantLatencies: [],
    ctReachedPlantedSiteRate: { reached: 0, totalNonSiteCTs: 0 },
    sampleTraces: [],
  };

  if (opts.enablePlaytesterSeat0) {
    metrics.playtesterStats = {
      kills: 0,
      deaths: 0,
      flankShotsFromBehind: 0,
      flashesThrownByPlaytester: 0,
      enemiesBlindedByPlaytester: 0,
    };
  }

  const agentIds = engine.getAgentIds();
  const obsMap = new Map<number, TeamStructuredObservation>();
  const map = engine.map;

  let prevRound = 1;
  let roundStartTick = 0;
  let prevPhase = engine.getWorldState().phase;
  let prevBombStatus: BombStatus = engine.getWorldState().bomb.status;
  let defuseAttemptedThisRound = false;
  let tEnteredSiteATick = -1;
  let tEnteredSiteBTick = -1;
  let tEntryTimesA: number[] = [];
  let tEntryTimesB: number[] = [];
  let tEnteredSiteAIds = new Set<number>();
  let tEnteredSiteBIds = new Set<number>();
  let plantSimTime = -1;
  let plantedSite: 'A' | 'B' | null = null;
  let ctRetakeRecorded = false;
  let nonSiteCTsAtPlant = new Set<number>();
  let nonSiteCTsReachedSite = new Set<number>();

  const moveStreakStartPos = new Map<number, { tick: number; pos: Vec3; lastLoggedTick: number }>();
  const prevSmokesCount = new Map<number, number>();
  const prevFlashesCount = new Map<number, number>();
  const prevAliveState = new Map<number, boolean>();
  const seenFlashIds = new Set<number>();
  const seenSmokeIds = new Set<number>();
  const seenKillKeys = new Set<string>();
  const activeSmokesTracked = new Map<number, ActiveSmokeTracker>();
  const pendingTrades: PendingKillForTrade[] = [];
  const flashThrowContext = new Map<
    number,
    { ownerId: number; team: Team; tick: number; hadSoundOrIntel: boolean; hadVisibleEnemy: boolean; bounces: number }
  >();

  let lastPlanCT = '';
  let lastPlanT = '';

  let ptPath: Vec3[] = [];
  let ptPathIdx = 0;
  let ptLastPathTick = -999;
  let ptFlashUsedRound = -1;

  const resetRoundTrackers = (w: WorldState) => {
    roundStartTick = w.tick;
    prevBombStatus = w.bomb.status;
    defuseAttemptedThisRound = false;
    tEnteredSiteATick = -1;
    tEnteredSiteBTick = -1;
    tEntryTimesA = [];
    tEntryTimesB = [];
    tEnteredSiteAIds.clear();
    tEnteredSiteBIds.clear();
    plantSimTime = -1;
    plantedSite = null;
    ctRetakeRecorded = false;
    nonSiteCTsAtPlant.clear();
    nonSiteCTsReachedSite.clear();
    moveStreakStartPos.clear();
    activeSmokesTracked.clear();
    pendingTrades.length = 0;
    flashThrowContext.clear();
    ptPath = [];
    ptPathIdx = 0;
    ptLastPathTick = -999;
    for (const a of w.agents) {
      prevSmokesCount.set(a.id, a.smokes);
      prevFlashesCount.set(a.id, a.flashes);
      prevAliveState.set(a.id, a.alive);
    }
  };

  resetRoundTrackers(engine.getWorldState());

  for (let t = 0; t < maxTicks; t++) {
    const preWorld = engine.getWorldState();
    if (preWorld.phase === 'match_end') break;
    if (opts.mode === 'bomb_defusal' && metrics.roundsCompleted >= targetRounds && preWorld.phase === 'live') {
      break;
    }

    if (preWorld.round !== prevRound) {
      prevRound = preWorld.round;
      resetRoundTrackers(preWorld);
      lastPlanCT = '';
      lastPlanT = '';
    }

    obsMap.clear();
    for (const id of agentIds) {
      obsMap.set(id, engine.getTeamStructuredObservation(id));
    }

    const botOut = orchestrator.stepBots(obsMap);
    const actions: Record<number, Partial<AgentAction>> = { ...botOut.actions };

    // Optional Playtester Seat 0 controller (tactical CT playtester)
    if (opts.enablePlaytesterSeat0) {
      const obs0 = obsMap.get(0)!;
      const act0 = cloneEmptyAction();
      if (obs0.self.alive && preWorld.phase === 'live') {
        const self0 = obs0.self;
        const eye0 = getAgentEyePos(self0);
        if (obs0.objective.bombStatus === 'planted' && obs0.objective.knownBombPos) {
          const bPos = obs0.objective.knownBombPos;
          if (obs0.visibleEnemies.length > 0) {
            const e = obs0.visibleEnemies[0]!;
            const turn = turnToward(self0.yaw, self0.pitch, desiredYaw(self0.pos, e.pos), desiredPitch(eye0, { x: e.pos.x, y: e.pos.y + 1.58, z: e.pos.z }));
            act0.turnYaw = turn.turnYaw;
            act0.turnPitch = turn.turnPitch;
            if (!self0.counterStrafeReady && self0.speed2D > 0.5) {
              const b = worldDirToLocalMove(-self0.vel.x, -self0.vel.z, self0.yaw);
              act0.moveForward = b.moveForward;
              act0.moveRight = b.moveRight;
            } else if (Math.abs(turn.yawErr) < 0.08) {
              act0.fire = true;
            }
          } else if (dist2D(self0.pos, bPos) <= 2.0) {
            act0.interact = true;
            act0.crouch = true;
          } else {
            if (ptPath.length === 0 || preWorld.tick - ptLastPathTick > 40) {
              ptPath = findNavPath(engine.mapMeta, self0.pos, bPos);
              ptPathIdx = 0;
              ptLastPathTick = preWorld.tick;
            }
            while (ptPathIdx < ptPath.length - 1 && dist2D(self0.pos, ptPath[ptPathIdx]!) < 1.1) ptPathIdx++;
            const wp = ptPath[ptPathIdx] ?? bPos;
            const mv = worldDirToLocalMove(wp.x - self0.pos.x, wp.z - self0.pos.z, self0.yaw);
            act0.moveForward = mv.moveForward;
            act0.moveRight = mv.moveRight;
            act0.turnYaw = turnToward(self0.yaw, self0.pitch, desiredYaw(self0.pos, wp), 0).turnYaw;
          }
        } else if (obs0.visibleEnemies.length > 0) {
          const e = obs0.visibleEnemies[0]!;
          const turn = turnToward(self0.yaw, self0.pitch, desiredYaw(self0.pos, e.pos), desiredPitch(eye0, { x: e.pos.x, y: e.pos.y + 1.58, z: e.pos.z }));
          act0.turnYaw = turn.turnYaw;
          act0.turnPitch = turn.turnPitch;
          if (self0.activeSlot !== 1) {
            act0.equipSlot = 1;
          } else if (!self0.counterStrafeReady && self0.speed2D > 0.5) {
            const b = worldDirToLocalMove(-self0.vel.x, -self0.vel.z, self0.yaw);
            act0.moveForward = b.moveForward;
            act0.moveRight = b.moveRight;
          } else if (Math.abs(turn.yawErr) < 0.07) {
            act0.fire = true;
            const trueTarget = preWorld.agents.find((x) => x.id === e.id);
            if (trueTarget && Math.abs(angleDiff(trueTarget.yaw, yawToTarget(trueTarget.pos, self0.pos))) > Math.PI * 0.55) {
              metrics.playtesterStats!.flankShotsFromBehind++;
            }
          }
        } else {
          const nearSound = obs0.heardSounds.find((s) => s.ageSeconds < 0.8 && s.intensity > 0.45 && dist2D(s.estimatedPos, self0.pos) < 18);
          if (nearSound && self0.flashes > 0 && ptFlashUsedRound !== preWorld.round && dist2D(self0.pos, nearSound.estimatedPos) > 7) {
            if (self0.activeSlot !== 5) {
              act0.equipSlot = 5;
              const turn = turnToward(self0.yaw, self0.pitch, desiredYaw(self0.pos, nearSound.estimatedPos), 0.16);
              act0.turnYaw = turn.turnYaw;
              act0.turnPitch = turn.turnPitch;
            } else {
              act0.fire = true;
              ptFlashUsedRound = preWorld.round;
              metrics.playtesterStats!.flashesThrownByPlaytester++;
            }
          } else {
            if (self0.activeSlot !== 1) act0.equipSlot = 1;
            const flankDest: Vec3 = preWorld.round % 2 === 1 ? { x: 0, y: 0, z: 12.0 } : { x: -25.0, y: 0, z: 4.0 };
            if (ptPath.length === 0 || preWorld.tick - ptLastPathTick > 50) {
              ptPath = findNavPath(engine.mapMeta, self0.pos, flankDest);
              ptPathIdx = 0;
              ptLastPathTick = preWorld.tick;
            }
            while (ptPathIdx < ptPath.length - 1 && dist2D(self0.pos, ptPath[ptPathIdx]!) < 1.1) ptPathIdx++;
            const wp = ptPath[ptPathIdx] ?? flankDest;
            const mv = worldDirToLocalMove(wp.x - self0.pos.x, wp.z - self0.pos.z, self0.yaw);
            act0.moveForward = mv.moveForward;
            act0.moveRight = mv.moveRight;
            if (self0.zoneId !== 'CT_SPAWN') act0.walk = true;
            act0.turnYaw = turnToward(self0.yaw, self0.pitch, desiredYaw(self0.pos, wp), 0).turnYaw;
          }
        }
      }
      actions[0] = act0;
    }

    // Track plan transitions
    const snapCT: TeamControllerSnapshot = botOut.teamSnapshots.CT;
    const snapT: TeamControllerSnapshot = botOut.teamSnapshots.T;
    if (preWorld.phase === 'live') {
      if (snapCT.plan.name !== lastPlanCT) {
        if (lastPlanCT !== '') {
          metrics.planTransitions.push({
            round: preWorld.round,
            simTime: preWorld.simTime,
            team: 'CT',
            from: lastPlanCT,
            to: snapCT.plan.name,
            reason: snapCT.plan.reason,
          });
          if (snapCT.plan.name === 'Retake_Site' && plantSimTime >= 0 && !ctRetakeRecorded) {
            metrics.ctRotateOnPlantLatencies.push(preWorld.simTime - plantSimTime);
            ctRetakeRecorded = true;
          }
        }
        lastPlanCT = snapCT.plan.name;
      }
      if (snapT.plan.name !== lastPlanT) {
        if (lastPlanT !== '') {
          metrics.planTransitions.push({
            round: preWorld.round,
            simTime: preWorld.simTime,
            team: 'T',
            from: lastPlanT,
            to: snapT.plan.name,
            reason: snapT.plan.reason,
          });
        }
        lastPlanT = snapT.plan.name;
      }

      if (preWorld.round <= 2 && preWorld.tick % 240 === 60 && metrics.sampleTraces.length < 24) {
        for (const id of [0, 2, 5, 6]) {
          const tr = botOut.traces[id];
          const ag = preWorld.agents.find((x) => x.id === id);
          if (tr && ag && ag.alive) {
            metrics.sampleTraces.push({
              round: preWorld.round,
              tick: preWorld.tick,
              agentId: id,
              team: ag.team,
              role: tr.role,
              planName: tr.planName,
              behavior: tr.activeBehavior,
              zoneId: ag.zoneId,
              reason: tr.reason,
            });
          }
        }
      }
    }

    const preBlind = new Map<number, number>();
    const preProjCount = preWorld.projectiles.length;
    for (const a of preWorld.agents) {
      preBlind.set(a.id, a.flashBlindness);
    }
    // Update projectile bounce tracking before step
    for (const proj of preWorld.projectiles) {
      const ctx = flashThrowContext.get(proj.id);
      if (ctx && proj.bounces > ctx.bounces) ctx.bounces = proj.bounces;
    }

    const stepRes = engine.step(actions, botOut.traces);
    const postWorld = engine.getWorldState();

    // ALWAYS track bomb status transitions BEFORE phase-end skip (defuse/explode transitions phase on same tick!)
    if (opts.mode === 'bomb_defusal') {
      if (postWorld.bomb.status === 'planted' && prevBombStatus !== 'planted') {
        metrics.bombPlants++;
        if (postWorld.bomb.site === 'A') metrics.bombPlantsBySite.A++;
        else if (postWorld.bomb.site === 'B') metrics.bombPlantsBySite.B++;
        plantSimTime = postWorld.simTime;
        plantedSite = postWorld.bomb.site;
        const targetZone: ZoneId = plantedSite === 'B' ? 'SITE_B' : 'SITE_A';
        for (const a of postWorld.agents) {
          if (a.alive && a.team === 'CT' && a.zoneId !== targetZone) {
            nonSiteCTsAtPlant.add(a.id);
          }
        }
      } else if (postWorld.bomb.status === 'defused' && prevBombStatus !== 'defused') {
        metrics.defuseSuccesses++;
      } else if (postWorld.bomb.status === 'exploded' && prevBombStatus !== 'exploded') {
        metrics.bombExplosions++;
      }
      prevBombStatus = postWorld.bomb.status;
    }

    // Track round end transitions
    if (prevPhase === 'live' && (postWorld.phase === 'round_end' || postWorld.phase === 'match_end')) {
      metrics.roundsCompleted++;
      const reason = postWorld.roundEndReason || 'unknown';
      metrics.roundEndReasons[reason] = (metrics.roundEndReasons[reason] ?? 0) + 1;
      if (nonSiteCTsAtPlant.size > 0) {
        metrics.ctReachedPlantedSiteRate.totalNonSiteCTs += nonSiteCTsAtPlant.size;
        metrics.ctReachedPlantedSiteRate.reached += nonSiteCTsReachedSite.size;
      }
    }
    prevPhase = postWorld.phase;

    if (postWorld.phase !== 'live') {
      continue;
    }

    // Track newly spawned flash projectiles
    if (postWorld.projectiles.length > preProjCount) {
      for (const proj of postWorld.projectiles) {
        if (proj.kind === 'flash' && !flashThrowContext.has(proj.id)) {
          const ownerObs = obsMap.get(proj.ownerId);
          const hadSoundOrIntel = Boolean(
            ownerObs &&
              (ownerObs.heardSounds.some((s) => s.ageSeconds < 2.0 && s.intensity >= 0.3) ||
                ownerObs.teamIntel.length > 0),
          );
          const hadVis = Boolean(ownerObs && ownerObs.visibleEnemies.length > 0);
          flashThrowContext.set(proj.id, {
            ownerId: proj.ownerId,
            team: proj.team,
            tick: postWorld.tick,
            hadSoundOrIntel,
            hadVisibleEnemy: hadVis,
            bounces: proj.bounces,
          });
          if (proj.team === 'CT' && hadSoundOrIntel && !hadVis && !(opts.enablePlaytesterSeat0 && proj.ownerId === 0)) {
            metrics.flashPops.ctCounterClearAttempts++;
          }
        }
      }
    }
    for (const proj of postWorld.projectiles) {
      const ctx = flashThrowContext.get(proj.id);
      if (ctx && proj.bounces > ctx.bounces) ctx.bounces = proj.bounces;
    }

    if (opts.mode === 'bomb_defusal') {
      if (postWorld.bomb.status === 'planted') {
        if (postWorld.bomb.defuseProgress > 0 && !defuseAttemptedThisRound) {
          defuseAttemptedThisRound = true;
          metrics.defuseAttempts++;
        }
        const targetZone: ZoneId = plantedSite === 'B' ? 'SITE_B' : 'SITE_A';
        for (const ctId of nonSiteCTsAtPlant) {
          const ag = postWorld.agents.find((x) => x.id === ctId);
          if (ag && ag.alive && ag.zoneId === targetZone) nonSiteCTsReachedSite.add(ctId);
        }
      }

      for (const a of postWorld.agents) {
        if (!a.alive || a.team !== 'T') continue;
        if (a.zoneId === 'SITE_A' && !tEnteredSiteAIds.has(a.id)) {
          tEnteredSiteAIds.add(a.id);
          if (tEnteredSiteATick === -1) tEnteredSiteATick = postWorld.tick;
          tEntryTimesA.push(postWorld.simTime);
          if (tEntryTimesA.length === 2) metrics.entryWaveDeltasSec.push(tEntryTimesA[1]! - tEntryTimesA[0]!);
        }
        if (a.zoneId === 'SITE_B' && !tEnteredSiteBIds.has(a.id)) {
          tEnteredSiteBIds.add(a.id);
          if (tEnteredSiteBTick === -1) tEnteredSiteBTick = postWorld.tick;
          tEntryTimesB.push(postWorld.simTime);
          if (tEntryTimesB.length === 2) metrics.entryWaveDeltasSec.push(tEntryTimesB[1]! - tEntryTimesB[0]!);
        }
      }
    }

    // Track shots fired, hits, counter-strafe rate
    for (const tr of postWorld.recentTracers) {
      if (tr.tick !== stepRes.tick) continue;
      const shooter = postWorld.agents.find((x) => x.id === tr.shooterId);
      if (!shooter) continue;
      if (opts.enablePlaytesterSeat0 && shooter.id === 0) continue;
      metrics.shotsByTeam[shooter.team]++;
      if (tr.hitAgentId !== null) metrics.hitsByTeam[shooter.team]++;
      if (tr.weapon !== 'knife' && shooter.counterStrafeReady) {
        metrics.csReadyShotsByTeam[shooter.team]++;
      }
    }

    // Track kills, headshots, spawn-to-spawn kills, trade-frags
    for (const kf of postWorld.killFeed) {
      if (kf.tick !== stepRes.tick) continue;
      const key = `${postWorld.round}:${kf.tick}:${kf.killerId}:${kf.victimId}`;
      if (seenKillKeys.has(key)) continue;
      seenKillKeys.add(key);

      const victim = postWorld.agents.find((x) => x.id === kf.victimId);
      const killer = kf.killerId !== null ? postWorld.agents.find((x) => x.id === kf.killerId) : undefined;

      if (opts.enablePlaytesterSeat0) {
        if (kf.killerId === 0) metrics.playtesterStats!.kills++;
        if (kf.victimId === 0) metrics.playtesterStats!.deaths++;
      }

      if (killer && victim) {
        metrics.killsByTeam[killer.team]++;
        if (kf.headshot) metrics.hsKillsByTeam[killer.team]++;
        metrics.killDistSum += dist3D(killer.pos, victim.pos);
        metrics.killDistCount++;
        metrics.killsByWeapon[kf.weapon] = (metrics.killsByWeapon[kf.weapon] ?? 0) + 1;
        if (SPAWN_ZONES.has(killer.zoneId) && SPAWN_ZONES.has(victim.zoneId)) {
          metrics.spawnToSpawnKills++;
        }
        if (postWorld.tick - roundStartTick < 5 * TICK_RATE) {
          metrics.earlyRoundKillsLt5s++;
        }
        if ((preBlind.get(victim.id) ?? 0) > 0.35) {
          metrics.flashedVictimKills++;
        }

        for (const pt of pendingTrades) {
          if (
            !pt.traded &&
            pt.round === postWorld.round &&
            postWorld.tick - pt.tick <= Math.round(2.5 * TICK_RATE) &&
            pt.killerId === victim.id &&
            pt.victimTeam === killer.team
          ) {
            pt.traded = true;
            metrics.tradeFragsWithin2500ms++;
            if (pt.hadOpportunity) metrics.tradeFragsFromOpportunity++;
          }
        }

        let hadOpp = false;
        for (const mate of postWorld.agents) {
          if (mate.alive && mate.team === victim.team && mate.id !== victim.id && dist2D(mate.pos, victim.pos) <= 14.0) {
            hadOpp = true;
            break;
          }
        }
        metrics.tradeTotalDeaths++;
        if (hadOpp) metrics.tradeOpportunities++;
        pendingTrades.push({
          tick: postWorld.tick,
          round: postWorld.round,
          victimId: victim.id,
          victimTeam: victim.team,
          killerId: killer.id,
          hadOpportunity: hadOpp,
          traded: false,
        });
      }
    }

    // Track smokes & flashes thrown
    for (const a of postWorld.agents) {
      const wasAlive = prevAliveState.get(a.id) ?? false;
      if (wasAlive) {
        const ps = prevSmokesCount.get(a.id) ?? a.smokes;
        const pf = prevFlashesCount.get(a.id) ?? a.flashes;
        if (a.smokes < ps) metrics.smokesThrown[a.team] += ps - a.smokes;
        if (a.flashes < pf) metrics.flashesThrown[a.team] += pf - a.flashes;
      }
      prevAliveState.set(a.id, a.alive);
      prevSmokesCount.set(a.id, a.smokes);
      prevFlashesCount.set(a.id, a.flashes);
    }

    // Analyze newly popped flashes
    for (const fl of postWorld.recentFlashes) {
      if (seenFlashIds.has(fl.id)) continue;
      seenFlashIds.add(fl.id);
      const owner = postWorld.agents.find((x) => x.id === fl.ownerId);
      if (!owner) continue;
      const isPlaytesterFlash = Boolean(opts.enablePlaytesterSeat0 && owner.id === 0);

      let enemiesHit35 = 0;
      let enemiesHit85 = 0;
      let matesHit35 = 0;
      let selfDelta = 0;

      for (const a of postWorld.agents) {
        if (!a.alive) continue;
        const before = preBlind.get(a.id) ?? 0;
        const after = a.flashBlindness;
        const gained = after > before + 0.02 ? after : 0;
        if (gained <= 0) continue;

        if (a.id === owner.id) selfDelta = gained;
        else if (a.team === owner.team) {
          if (gained > 0.35) matesHit35++;
        } else {
          if (gained > 0.35) enemiesHit35++;
          if (gained > 0.85) enemiesHit85++;
        }
      }

      if (isPlaytesterFlash) {
        metrics.playtesterStats!.enemiesBlindedByPlaytester += enemiesHit35;
        continue;
      }

      metrics.flashPops.total++;
      metrics.flashPops.byTeam[owner.team]++;
      if (dist2D(owner.pos, fl.pos) < 8.0) metrics.flashPops.poppedNearSelfLt8m++;
      if (enemiesHit35 > 0) {
        metrics.flashPops.blindedEnemyGt35++;
        metrics.flashPops.enemiesBlindedCount += enemiesHit35;
      } else {
        metrics.flashPops.whiffFlashes++;
      }
      if (enemiesHit85 > 0) metrics.flashPops.blindedEnemyGt85++;
      if (selfDelta > 0.12) metrics.flashPops.selfFlashedGt12++;
      if (selfDelta > 0.35) metrics.flashPops.selfFlashedGt35++;
      if (matesHit35 > 0) metrics.flashPops.teamFlashedGt35++;

      for (const [pid, ctx] of flashThrowContext.entries()) {
        if (ctx.ownerId === owner.id && postWorld.tick - ctx.tick <= 115) {
          if (ctx.bounces > 0) metrics.flashPops.bouncedWallCount++;
          if (ctx.team === 'CT' && ctx.hadSoundOrIntel && !ctx.hadVisibleEnemy && enemiesHit35 > 0) {
            metrics.flashPops.ctCounterClearFlashes++;
          }
          flashThrowContext.delete(pid);
          break;
        }
      }
    }

    // Analyze newly bloomed smokes
    for (const sm of postWorld.smokes) {
      if (!seenSmokeIds.has(sm.id)) {
        seenSmokeIds.add(sm.id);
        const owner = postWorld.agents.find((x) => x.id === sm.ownerId);
        const ownerTeam: Team = owner?.team ?? 'CT';
        const smZone = map.zoneAt(sm.pos);
        metrics.smokeAnalysis.totalBlooms++;

        if (SPAWN_ZONES.has(smZone)) {
          metrics.smokeAnalysis.lowValueOrSpawnSmokes++;
        } else if (ownerTeam === 'T') {
          const preEntryA =
            (smZone === 'SITE_A' || smZone === 'A_LONG' || smZone === 'A_SHORT' || smZone === 'CT_MID') &&
            (tEnteredSiteATick === -1 || postWorld.tick - tEnteredSiteATick <= 192);
          const preEntryB =
            (smZone === 'SITE_B' || smZone === 'B_TUNNEL' || smZone === 'CT_MID') &&
            (tEnteredSiteBTick === -1 || postWorld.tick - tEnteredSiteBTick <= 192);
          if (preEntryA || preEntryB) metrics.smokeAnalysis.tPreEntryExecuteSmokes++;
          else metrics.smokeAnalysis.lowValueOrSpawnSmokes++;
        } else {
          if (postWorld.bomb.status === 'planted' && dist2D(sm.pos, postWorld.bomb.pos) <= 5.5) {
            metrics.smokeAnalysis.ctRetakeBombSmokes++;
          } else if (CHOKE_AND_SITE_ZONES.has(smZone)) {
            metrics.smokeAnalysis.ctDefensiveChokeSmokes++;
          } else {
            metrics.smokeAnalysis.lowValueOrSpawnSmokes++;
          }
        }

        activeSmokesTracked.set(sm.id, { id: sm.id, ownerTeam, pos: { ...sm.pos }, blockedLos: false });
      }
    }

    if (postWorld.tick % 16 === 0) {
      if (postWorld.smokes.length > 0) {
        for (const sm of postWorld.smokes) {
          const tracker = activeSmokesTracked.get(sm.id);
          if (!tracker || tracker.blockedLos) continue;
          const smArr: SmokeOccluder[] = [sm];
          let blocked = false;
          for (const a of postWorld.agents) {
            if (!a.alive) continue;
            for (const b of postWorld.agents) {
              if (!b.alive || b.team === a.team) continue;
              if (dist2D(a.pos, sm.pos) > 30 || dist2D(b.pos, sm.pos) > 30) continue;
              const eyeA = getAgentEyePos(a);
              const eyeB = getAgentEyePos(b);
              if (map.hasLineOfSight(eyeA, eyeB) && !map.hasLineOfSight(eyeA, eyeB, smArr)) {
                blocked = true;
                break;
              }
            }
            if (blocked) break;
          }
          if (blocked) {
            tracker.blockedLos = true;
            metrics.smokeAnalysis.smokesThatBlockedEnemyLos++;
          }
        }
      }

      for (const team of ['CT', 'T'] as const) {
        const aliveTeam = postWorld.agents.filter((a) => a.alive && a.team === team && !SPAWN_ZONES.has(a.zoneId));
        for (let i = 0; i < aliveTeam.length; i++) {
          for (let j = i + 1; j < aliveTeam.length; j++) {
            const a = aliveTeam[i]!;
            const b = aliveTeam[j]!;
            if (a.zoneId !== b.zoneId) continue;
            metrics.sameZonePairSamples[team]++;
            const d = dist2D(a.pos, b.pos);
            if (d < 1.8) metrics.clumpSamples[team]++;
            else if (d >= 3.5 && d <= 14.0) metrics.crossfireSamples[team]++;
          }
        }
      }
    }

    for (const a of postWorld.agents) {
      if (opts.enablePlaytesterSeat0 && a.id === 0) continue;
      if (!a.alive) {
        moveStreakStartPos.delete(a.id);
        continue;
      }
      const tr = botOut.traces[a.id];
      const act = actions[a.id];
      const behavior = tr?.activeBehavior ?? 'unknown';
      if (behavior === 'stuck_recovery') metrics.builtInStuckRecoveryTicks++;
      const moveIntent =
        act !== undefined &&
        Math.hypot(act.moveForward ?? 0, act.moveRight ?? 0) > 0.35 &&
        behavior !== 'planting_bomb' &&
        behavior !== 'defusing_bomb' &&
        behavior !== 'hold_angle' &&
        behavior !== 'combat_engage' &&
        behavior !== 'combat_counter_strafe' &&
        behavior !== 'combat_reacting';

      if (!moveIntent) {
        moveStreakStartPos.delete(a.id);
        continue;
      }

      const streak = moveStreakStartPos.get(a.id);
      if (!streak) {
        moveStreakStartPos.set(a.id, { tick: postWorld.tick, pos: { ...a.pos }, lastLoggedTick: -999 });
      } else {
        const elapsed = postWorld.tick - streak.tick;
        const moved = dist2D(a.pos, streak.pos);
        if (moved >= 0.6) {
          streak.tick = postWorld.tick;
          streak.pos = { ...a.pos };
        } else if (elapsed >= 192 && postWorld.tick - streak.lastLoggedTick >= 192) {
          streak.lastLoggedTick = postWorld.tick;
          metrics.stuckEvents.push({
            round: postWorld.round,
            tick: postWorld.tick,
            agentId: a.id,
            team: a.team,
            zoneId: a.zoneId,
            pos: { ...a.pos },
            behavior,
            targetZone: tr?.targetZone ?? null,
          });
          metrics.stuckByZone[a.zoneId] = (metrics.stuckByZone[a.zoneId] ?? 0) + 1;
        }
      }
    }
  }

  const finalWorld = engine.getWorldState();
  metrics.score = { CT: finalWorld.score.CT, T: finalWorld.score.T };
  return metrics;
}

function runControlledBackstabReactionTest(): void {
  // Controlled interactive playtester probe: Agent 0 shoots a bot ONCE in the leg from behind and measures exact turn reaction
  const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 1, seed: 88, roundTimeSeconds: 300 });
  const orch = new BotMatchOrchestrator({
    mapMeta: engine.mapMeta,
    ctProfile: createTeamProfile('structured', 'CT'),
    tProfile: createTeamProfile('structured', 'T'),
    seed: 88,
    humanAgentIds: [0],
  });
  // Place CT #0 behind T #1 in B_TUNNEL (T facing north -Z, CT behind facing north -Z at 6m)
  steerAgentsToTargets(engine, [
    { agentId: 1, target: { x: -25.0, y: 0, z: 4.0 }, finalYaw: 0 },
    { agentId: 0, target: { x: -25.0, y: 0, z: 10.0 }, finalYaw: 0 },
  ], 1400);

  // Shoot T #1 ONCE in the leg with USP-S (slot 2) so it survives and triggers damageIndicator
  const t1Pos = getAgent(engine, 1).pos;
  const shot = aimAndFire(engine, 0, { x: t1Pos.x, y: t1Pos.y + 0.35, z: t1Pos.z }, 2);
  let turnStartTick = -1;
  let facedBackTick = -1;
  let firstReturnFireTick = -1;
  const initYaw = getAgent(engine, 1).yaw;

  for (let t = 1; t <= 90; t++) {
    const obsMap = new Map<number, TeamStructuredObservation>([
      [0, engine.getTeamStructuredObservation(0)],
      [1, engine.getTeamStructuredObservation(1)],
    ]);
    const out = orch.stepBots(obsMap);
    const res = engine.step({ 0: cloneEmptyAction(), 1: out.actions[1] }, out.traces);
    const a1 = getAgent(engine, 1);
    if (turnStartTick === -1 && Math.abs(angleDiff(initYaw, a1.yaw)) > 0.05) turnStartTick = t;
    const errTo0 = Math.abs(angleDiff(a1.yaw, yawToTarget(a1.pos, getAgent(engine, 0).pos)));
    if (facedBackTick === -1 && errTo0 < 0.25) facedBackTick = t;
    if (firstReturnFireTick === -1 && engine.getWorldState().recentTracers.some((tr) => tr.tick === res.tick && tr.shooterId === 1)) {
      firstReturnFireTick = t;
    }
  }
  console.log(`\n[Interactive Backstab Probe: Playtester shoots Structured Bot from behind (6m, leg shot)]`);
  console.log(`  Shot hit=${shot.hitRegion}, turnStart=${turnStartTick}t (${fmt((turnStartTick / TICK_RATE) * 1000, 0)}ms), 180-turn complete=${facedBackTick}t (${fmt((facedBackTick / TICK_RATE) * 1000, 0)}ms), firstReturnShot=${firstReturnFireTick}t (${fmt((firstReturnFireTick / TICK_RATE) * 1000, 0)}ms)`);
}

function printMatchReport(m: MatchMetrics): void {
  const totalShots = m.shotsByTeam.CT + m.shotsByTeam.T;
  const totalHits = m.hitsByTeam.CT + m.hitsByTeam.T;
  const totalCsShots = m.csReadyShotsByTeam.CT + m.csReadyShotsByTeam.T;
  const totalKills = m.killsByTeam.CT + m.killsByTeam.T;
  const totalHs = m.hsKillsByTeam.CT + m.hsKillsByTeam.T;
  const avgDist = m.killDistCount > 0 ? m.killDistSum / m.killDistCount : 0;
  const avgEntryGap =
    m.entryWaveDeltasSec.length > 0
      ? m.entryWaveDeltasSec.reduce((s, v) => s + v, 0) / m.entryWaveDeltasSec.length
      : -1;
  const avgCtRetakeLat =
    m.ctRotateOnPlantLatencies.length > 0
      ? m.ctRotateOnPlantLatencies.reduce((s, v) => s + v, 0) / m.ctRotateOnPlantLatencies.length
      : -1;

  console.log(`\n--- [${m.label}] (${m.mode} | CT:${m.ctPreset} vs T:${m.tPreset} | seed ${m.seed}) ---`);
  console.log(`  Score: CT ${m.score.CT} - ${m.score.T} T | Rounds: ${m.roundsCompleted} | Reasons: ${JSON.stringify(m.roundEndReasons)}`);
  console.log(`  Combat: kills=${totalKills} (CT:${m.killsByTeam.CT}, T:${m.killsByTeam.T}), HS%=${pct(totalHs, totalKills)} (CT:${pct(m.hsKillsByTeam.CT, m.killsByTeam.CT)}, T:${pct(m.hsKillsByTeam.T, m.killsByTeam.T)}), avgKillDist=${fmt(avgDist, 1)}m`);
  console.log(`  Spawn-to-Spawn Kills: ${m.spawnToSpawnKills}/${totalKills} (${pct(m.spawnToSpawnKills, totalKills)}) | Kills <5s into round: ${m.earlyRoundKillsLt5s}/${totalKills} (${pct(m.earlyRoundKillsLt5s, totalKills)})`);
  console.log(`  Shooting: shots=${totalShots}, acc=${pct(totalHits, totalShots)}, counterStrafeOnFire=${pct(totalCsShots, totalShots)} (CT:${pct(m.csReadyShotsByTeam.CT, m.shotsByTeam.CT)}, T:${pct(m.csReadyShotsByTeam.T, m.shotsByTeam.T)})`);
  console.log(`  Weapons kills: ${JSON.stringify(m.killsByWeapon)} | Flashed-victim kills: ${m.flashedVictimKills}`);
  console.log(`  Stuck (>3.0s <0.6m): count=${m.stuckEvents.length}, byZone=${JSON.stringify(m.stuckByZone)}, builtInRecoveryTicks=${m.builtInStuckRecoveryTicks}`);
  console.log(`  Trade-Frag (<=2.5s): overall=${m.tradeFragsWithin2500ms}/${m.tradeTotalDeaths} (${pct(m.tradeFragsWithin2500ms, m.tradeTotalDeaths)}) | when ally<=14m=${m.tradeFragsFromOpportunity}/${m.tradeOpportunities} (${pct(m.tradeFragsFromOpportunity, m.tradeOpportunities)})`);
  console.log(`  Spacing (same zone): CT clump=${pct(m.clumpSamples.CT, m.sameZonePairSamples.CT)} / spread=${pct(m.crossfireSamples.CT, m.sameZonePairSamples.CT)} | T clump=${pct(m.clumpSamples.T, m.sameZonePairSamples.T)} / spread=${pct(m.crossfireSamples.T, m.sameZonePairSamples.T)}`);
  if (m.mode === 'bomb_defusal') {
    console.log(`  Objectives: plantRate=${m.bombPlants}/${m.roundsCompleted} (${pct(m.bombPlants, m.roundsCompleted)}, A:${m.bombPlantsBySite.A}/B:${m.bombPlantsBySite.B}), defuseAttempt=${m.defuseAttempts}/${m.bombPlants} (${pct(m.defuseAttempts, m.bombPlants)}), defuseSuccess=${m.defuseSuccesses}/${m.bombPlants} (${pct(m.defuseSuccesses, m.bombPlants)}), explosions=${m.bombExplosions}`);
    console.log(`  T Entry 1st->2nd wave gap: ${avgEntryGap >= 0 ? `${fmt(avgEntryGap, 2)}s` : 'N/A'} (n=${m.entryWaveDeltasSec.length}) | CT retake latency: ${avgCtRetakeLat >= 0 ? `${fmt(avgCtRetakeLat, 2)}s` : 'N/A'} | Non-site CTs reached site: ${m.ctReachedPlantedSiteRate.reached}/${m.ctReachedPlantedSiteRate.totalNonSiteCTs}`);
  }
  console.log(`  Utility: Smokes CT:${m.smokesThrown.CT} T:${m.smokesThrown.T} | Flashes CT:${m.flashesThrown.CT} T:${m.flashesThrown.T}`);
  console.log(`  Flash Intel (pops=${m.flashPops.total}): enemyBlinded(>0.35)=${m.flashPops.blindedEnemyGt35} (${pct(m.flashPops.blindedEnemyGt35, m.flashPops.total)}), fullWhite=${m.flashPops.blindedEnemyGt85}, whiff=${m.flashPops.whiffFlashes} (${pct(m.flashPops.whiffFlashes, m.flashPops.total)}), selfFlash(>0.35)=${m.flashPops.selfFlashedGt35} (>0.12=${m.flashPops.selfFlashedGt12}), teamFlash(>0.35)=${m.flashPops.teamFlashedGt35}, popped<8mFromSelf=${m.flashPops.poppedNearSelfLt8m}, wallBounced=${m.flashPops.bouncedWallCount}, CT counterClear=${m.flashPops.ctCounterClearFlashes}/${m.flashPops.ctCounterClearAttempts}`);
  console.log(`  Smoke Intel (blooms=${m.smokeAnalysis.totalBlooms}): T-preEntry=${m.smokeAnalysis.tPreEntryExecuteSmokes}, CT-choke=${m.smokeAnalysis.ctDefensiveChokeSmokes}, CT-retakeBomb=${m.smokeAnalysis.ctRetakeBombSmokes}, lowVal/spawn=${m.smokeAnalysis.lowValueOrSpawnSmokes}, blockedEnemyLOS=${m.smokeAnalysis.smokesThatBlockedEnemyLos}/${m.smokeAnalysis.totalBlooms} (${pct(m.smokeAnalysis.smokesThatBlockedEnemyLos, m.smokeAnalysis.totalBlooms)})`);
  if (m.playtesterStats) {
    console.log(`  [Playtester Seat 0]: K/D=${m.playtesterStats.kills}/${m.playtesterStats.deaths}, flankShotsFromBehind=${m.playtesterStats.flankShotsFromBehind}, ptFlashes=${m.playtesterStats.flashesThrownByPlaytester}, enemiesBlindedByPT=${m.playtesterStats.enemiesBlindedByPlaytester}`);
  }
}

function runArea3TacticalPlaytest(): void {
  console.log('\n====================================================================');
  console.log('AREA 3: OPPOSING AI TACTICAL INTELLIGENCE PLAYTEST');
  console.log('====================================================================');

  runControlledBackstabReactionTest();

  const matches: MatchMetrics[] = [
    runInstrumentedMatch({
      label: 'Defusal-1 (Structured CT vs Adaptive T)',
      mode: 'bomb_defusal',
      ctPreset: 'structured',
      tPreset: 'adaptive',
      seed: 101,
      targetRounds: 8,
    }),
    runInstrumentedMatch({
      label: 'Defusal-2 (Strategic CT vs Mechanical T)',
      mode: 'bomb_defusal',
      ctPreset: 'strategic',
      tPreset: 'mechanical',
      seed: 202,
      targetRounds: 8,
    }),
    runInstrumentedMatch({
      label: 'Defusal-3 (Mechanical CT vs Strategic T)',
      mode: 'bomb_defusal',
      ctPreset: 'mechanical',
      tPreset: 'strategic',
      seed: 303,
      targetRounds: 8,
    }),
    runInstrumentedMatch({
      label: 'Defusal-4 (LIVE PLAYTESTER CT Seat 0 vs Structured T)',
      mode: 'bomb_defusal',
      ctPreset: 'structured',
      tPreset: 'structured',
      seed: 404,
      targetRounds: 4,
      enablePlaytesterSeat0: true,
    }),
    runInstrumentedMatch({
      label: 'TDM-1 (Structured CT vs Mechanical T)',
      mode: 'tdm',
      ctPreset: 'structured',
      tPreset: 'mechanical',
      seed: 505,
      tdmScoreLimit: 30,
      tdmTimeLimitSeconds: 65,
    }),
    runInstrumentedMatch({
      label: 'TDM-2 (Strategic CT vs Adaptive T)',
      mode: 'tdm',
      ctPreset: 'strategic',
      tPreset: 'adaptive',
      seed: 606,
      tdmScoreLimit: 30,
      tdmTimeLimitSeconds: 65,
    }),
  ];

  for (const m of matches) printMatchReport(m);

  const defusalBotMatches = matches.slice(0, 3);
  const sum = (fn: (m: MatchMetrics) => number) => defusalBotMatches.reduce((acc, m) => acc + fn(m), 0);

  const totRounds = sum((m) => m.roundsCompleted);
  const totCTWins = sum((m) => m.score.CT);
  const totTWins = sum((m) => m.score.T);
  const totKills = sum((m) => m.killsByTeam.CT + m.killsByTeam.T);
  const totHs = sum((m) => m.hsKillsByTeam.CT + m.hsKillsByTeam.T);
  const totSpawnKills = sum((m) => m.spawnToSpawnKills);
  const totEarlyKills = sum((m) => m.earlyRoundKillsLt5s);
  const totShots = sum((m) => m.shotsByTeam.CT + m.shotsByTeam.T);
  const totHits = sum((m) => m.hitsByTeam.CT + m.hitsByTeam.T);
  const totCsShots = sum((m) => m.csReadyShotsByTeam.CT + m.csReadyShotsByTeam.T);
  const totPlants = sum((m) => m.bombPlants);
  const totDefAtt = sum((m) => m.defuseAttempts);
  const totDefSucc = sum((m) => m.defuseSuccesses);
  const totExp = sum((m) => m.bombExplosions);
  const totDeathsTrade = sum((m) => m.tradeTotalDeaths);
  const totTradeOpp = sum((m) => m.tradeOpportunities);
  const totTrades = sum((m) => m.tradeFragsWithin2500ms);
  const totTradesOpp = sum((m) => m.tradeFragsFromOpportunity);
  const totStuck = sum((m) => m.stuckEvents.length);
  const totFlashPops = sum((m) => m.flashPops.total);
  const totFlashEff = sum((m) => m.flashPops.blindedEnemyGt35);
  const totFlashSelf35 = sum((m) => m.flashPops.selfFlashedGt35);
  const totFlashSelf12 = sum((m) => m.flashPops.selfFlashedGt12);
  const totFlashTeam35 = sum((m) => m.flashPops.teamFlashedGt35);
  const totFlashWhiff = sum((m) => m.flashPops.whiffFlashes);
  const totFlashNear8m = sum((m) => m.flashPops.poppedNearSelfLt8m);
  const totFlashBounced = sum((m) => m.flashPops.bouncedWallCount);
  const totCtCCAtt = sum((m) => m.flashPops.ctCounterClearAttempts);
  const totCtCCSucc = sum((m) => m.flashPops.ctCounterClearFlashes);
  const totSmokesBlooms = sum((m) => m.smokeAnalysis.totalBlooms);
  const totSmokesBlocked = sum((m) => m.smokeAnalysis.smokesThatBlockedEnemyLos);
  const totSmokesTPre = sum((m) => m.smokeAnalysis.tPreEntryExecuteSmokes);
  const totSmokesCtRetake = sum((m) => m.smokeAnalysis.ctRetakeBombSmokes);
  const totSmokesLow = sum((m) => m.smokeAnalysis.lowValueOrSpawnSmokes);
  const totFlashedKills = sum((m) => m.flashedVictimKills);
  const totClumpCT = sum((m) => m.clumpSamples.CT);
  const totPairCT = sum((m) => m.sameZonePairSamples.CT);
  const totClumpT = sum((m) => m.clumpSamples.T);
  const totPairT = sum((m) => m.sameZonePairSamples.T);
  const totSpreadCT = sum((m) => m.crossfireSamples.CT);
  const totSpreadT = sum((m) => m.crossfireSamples.T);

  console.log('\n====================================================================');
  console.log(`AGGREGATE BOMB DEFUSAL METRICS (${totRounds} FULL 5v5 ROUNDS, 3 MATCHUPS)`);
  console.log('====================================================================');
  console.log(`  Win Split: CT ${totCTWins} (${pct(totCTWins, totRounds)}) vs T ${totTWins} (${pct(totTWins, totRounds)})`);
  console.log(`  Combat: kills=${totKills}, HS%=${pct(totHs, totKills)}, acc=${pct(totHits, totShots)}, counterStrafeRate=${pct(totCsShots, totShots)}`);
  console.log(`  Spawn-to-Spawn Kills: ${totSpawnKills}/${totKills} (${pct(totSpawnKills, totKills)}) | Early Kills (<5s): ${totEarlyKills}/${totKills} (${pct(totEarlyKills, totKills)})`);
  console.log(`  Objectives: plantRate=${totPlants}/${totRounds} (${pct(totPlants, totRounds)}), defuseAttempt=${totDefAtt}/${totPlants} (${pct(totDefAtt, totPlants)}), defuseSuccess=${totDefSucc}/${totPlants} (${pct(totDefSucc, totPlants)}), explosions=${totExp}`);
  console.log(`  Trade-Frag: overall=${totTrades}/${totDeathsTrade} (${pct(totTrades, totDeathsTrade)}), opportunity(${totTradeOpp})=${totTradesOpp}/${totTradeOpp} (${pct(totTradesOpp, totTradeOpp)})`);
  console.log(`  Spacing: CT clump=${pct(totClumpCT, totPairCT)} / spread=${pct(totSpreadCT, totPairCT)} | T clump=${pct(totClumpT, totPairT)} / spread=${pct(totSpreadT, totPairT)}`);
  console.log(`  Stuck Events (>3s <0.6m): ${totStuck} total (${fmt(totStuck / Math.max(1, totRounds), 2)}/round)`);
  console.log(`  Flashes (pops=${totFlashPops}, ${fmt(totFlashPops / Math.max(1, totRounds), 2)}/round):`);
  console.log(`    EnemyBlinded(>0.35)=${totFlashEff}/${totFlashPops} (${pct(totFlashEff, totFlashPops)}), Whiff=${totFlashWhiff} (${pct(totFlashWhiff, totFlashPops)})`);
  console.log(`    SelfFlash(>0.35)=${totFlashSelf35} (${pct(totFlashSelf35, totFlashPops)}) [>0.12: ${totFlashSelf12}], TeamFlash(>0.35)=${totFlashTeam35} (${pct(totFlashTeam35, totFlashPops)})`);
  console.log(`    Popped<8mFromThrower=${totFlashNear8m} (${pct(totFlashNear8m, totFlashPops)}), WallBounced=${totFlashBounced} (${pct(totFlashBounced, totFlashPops)})`);
  console.log(`    Flash->Kill conversions: ${totFlashedKills}/${totKills} (${pct(totFlashedKills, totKills)})`);
  console.log(`    CT Counter-Clear Flashes: attempts=${totCtCCAtt}, blinded>=1 T=${totCtCCSucc}`);
  console.log(`  Smokes (blooms=${totSmokesBlooms}, ${fmt(totSmokesBlooms / Math.max(1, totRounds), 2)}/round): T-preEntry=${totSmokesTPre}, CT-retakeBomb=${totSmokesCtRetake}, lowVal/spawn=${totSmokesLow}, actuallyBlockedLOS=${totSmokesBlocked}/${totSmokesBlooms} (${pct(totSmokesBlocked, totSmokesBlooms)})`);
}

// ============================================================================
// Main Runner
// ============================================================================

const t0 = performance.now();
console.log('=== 5v5 FPS AI SANDBOX — LIVE PLAYTEST & TACTICAL QA AUDIT ===');
console.log(`Sim TickRate: ${TICK_RATE}Hz | Map: ${DEFAULT_SIM_CONFIG.mapId} | CounterStrafeThreshold: ${COUNTER_STRAFE_SPEED_THRESHOLD} m/s`);

runArea1PhysicsPlaytest();
runArea2ObservationAudit();
runArea3TacticalPlaytest();

const elapsedSec = (performance.now() - t0) / 1000;
console.log(`\n=== AUDIT COMPLETE in ${elapsedSec.toFixed(2)}s ===`);
