import {
  AGENT_FOV_RAD,
  DEFAULT_SIM_CONFIG,
  SimulationEngine,
  TICK_RATE,
  WEAPON_SPECS,
  angleDiff,
  dist2D,
  dist3D,
  getAgentEyePos,
  yawToTarget,
  type AIStylePresetId,
  type BombStatus,
  type FireZone,
  type GameMode,
  type SmokeOccluder,
  type Team,
  type TeamStructuredObservation,
  type Vec3,
  type WorldState,
  type ZoneId,
} from '@sandbox/sim-core';
import { BotMatchOrchestrator, createTeamProfile } from '@sandbox/ai-bots';

// ============================================================================
// Formatting Helpers
// ============================================================================

function fmt(n: number, d = 2): string {
  return Number.isFinite(n) ? n.toFixed(d) : 'NaN';
}

function pct(num: number, den: number): string {
  if (den <= 0) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

// ============================================================================
// Part 0: Fast Phase-1 / Phase-2.1 Regression Fix Verification (~0.2s)
// ============================================================================

function runRegressionVerification(): void {
  console.log('\n====================================================================');
  console.log('PART 0: PHASE-1 & PHASE-2.1 DEFECT FIX REGRESSION CHECKS');
  console.log('====================================================================');

  // 1. Tick-0 Spawn-to-Spawn LOS & A<->B LOS
  {
    const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 10 });
    let tick0VisibleTotal = 0;
    let aliveCountsOk = true;
    for (let id = 0; id < 10; id++) {
      const obs = engine.getTeamStructuredObservation(id);
      tick0VisibleTotal += obs.visibleEnemies.length;
      if (obs.aliveCounts?.CT !== 5 || obs.aliveCounts?.T !== 5) aliveCountsOk = false;
    }
    const siteA = engine.map.def.bombSites.find((s) => s.id === 'A')!.center;
    const siteB = engine.map.def.bombSites.find((s) => s.id === 'B')!.center;
    const abLos = engine.map.hasLineOfSight(
      { x: siteA.x, y: siteA.y + 1.62, z: siteA.z },
      { x: siteB.x, y: siteB.y + 1.62, z: siteB.z },
    );
    console.log(
      `  [Fix 1] Tick-0 Spawn-to-Spawn visible enemies: ${tick0VisibleTotal} (expect 0) | Site A<->B direct LOS: ${abLos} (expect false) | aliveCounts legal init: ${aliveCountsOk}`,
    );
  }

  // 2. AK-47 & M4A1 Full-Auto Spray Recoil Accumulation
  {
    const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 5, seed: 21, roundTimeSeconds: 300 });
    const akPreShot: number[] = [];
    const m4PreShot: number[] = [];
    let akPeak = 0;
    let m4Peak = 0;
    for (let t = 0; t < 90; t++) {
      const preW = engine.getWorldState();
      const preAk = preW.agents.find((a) => a.id === 5)!.recoilAccum;
      const preM4 = preW.agents.find((a) => a.id === 0)!.recoilAccum;
      const res = engine.step({ 0: { fire: true }, 5: { fire: true } });
      const postW = engine.getWorldState();
      const a0 = postW.agents.find((a) => a.id === 0)!;
      const a5 = postW.agents.find((a) => a.id === 5)!;
      if (a5.recoilAccum > akPeak) akPeak = a5.recoilAccum;
      if (a0.recoilAccum > m4Peak) m4Peak = a0.recoilAccum;
      if (postW.recentTracers.some((tr) => tr.tick === res.tick && tr.shooterId === 5)) akPreShot.push(preAk);
      if (postW.recentTracers.some((tr) => tr.tick === res.tick && tr.shooterId === 0)) m4PreShot.push(preM4);
    }
    console.log(
      `  [Fix 2] Full-Auto Recoil: AK peak=${fmt(akPeak, 4)}/${WEAPON_SPECS.ak47.recoilMax} (shots=${akPreShot.length}, seq=[${akPreShot.slice(0, 6).map((v) => fmt(v, 3)).join(',')}]) | M4 peak=${fmt(m4Peak, 4)}/${WEAPON_SPECS.m4a1.recoilMax} (shots=${m4PreShot.length}, seq=[${m4PreShot.slice(0, 6).map((v) => fmt(v, 3)).join(',')}])`,
    );
  }

  // 3. 1-Tick Spread Lag on Counter-Strafe
  {
    const engine = new SimulationEngine({ mode: 'bomb_defusal', teamSize: 1, seed: 11, roundTimeSeconds: 300 });
    for (let i = 0; i < 35; i++) engine.step({ 0: { moveRight: 1 } });
    let sprOnReady = -1;
    let sprNext = -1;
    let readyTick = -1;
    for (let i = 1; i <= 15; i++) {
      engine.step({ 0: { moveRight: -1 } });
      const obs0 = engine.getTeamStructuredObservation(0);
      if (readyTick === -1 && obs0.self.counterStrafeReady) {
        readyTick = i;
        sprOnReady = obs0.self.spreadCurrent;
        engine.step({ 0: {} });
        sprNext = engine.getTeamStructuredObservation(0).self.spreadCurrent;
        break;
      }
    }
    console.log(
      `  [Fix 3] Counter-Strafe Spread Sync: readyTick=${readyTick}, spreadOnReady=${fmt(sprOnReady, 4)}, spreadNextTick=${fmt(sprNext, 4)} (fixed=${Math.abs(sprOnReady - sprNext) < 1e-4})`,
    );
  }

  console.log('  [Fix 4] CT unseen dropped-bomb soft-leak, aliveCounts legality & corpse inventory zeroing audited live below.');
}

// ============================================================================
// Match Telemetry Data Structures
// ============================================================================

const SPAWN_ZONES = new Set<ZoneId>(['T_SPAWN', 'CT_SPAWN']);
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

interface StuckIncident {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  zoneId: ZoneId;
  pos: Vec3;
  behavior: string;
  directive: string;
  targetZone: ZoneId | null;
  reason: string;
}

interface OscillationIncident {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  zoneId: ZoneId;
  behavior: string;
}

interface FireStandIncident {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  fireTeam: Team;
  zoneId: ZoneId;
  durationTicks: number;
  damageTaken: number;
  killed: boolean;
  behavior: string;
}

interface FloatingSmokeIncident {
  seed: number;
  round: number;
  tick: number;
  smokeId: number;
  ownerId: number;
  team: Team;
  zoneId: ZoneId;
  pos: Vec3;
  groundY: number;
  alt: number;
}

interface BlindSpawnSmokeIncident {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  zoneId: ZoneId;
  inOwnSpawn: boolean;
  nearestEnemyDist: number;
  behavior: string;
  directive: string;
}

interface CrouchSpamIncident {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  zoneId: ZoneId;
  inCombat: boolean;
  togglesIn96t: number;
  behavior: string;
}

interface WallStareSample {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  zoneId: ZoneId;
  behavior: string;
  ray0: number;
  durationTicks: number;
}

interface SelfFlashSample {
  seed: number;
  round: number;
  tick: number;
  agentId: number;
  team: Team;
  zoneId: ZoneId;
  distToPop: number;
  blindGain: number;
  popAlt: number;
  behavior: string;
}

interface EndgameEpisode {
  seed: number;
  round: number;
  startTick: number;
  advTeam: Team;
  startScoreState: string;
  bombPlanted: boolean;
  everOwnedClock: boolean;
  illegalLockCrossfire: boolean;
  lockCrossfireFired: boolean;
  syncCollapseFired: boolean;
  backupHuntFired: boolean;
  advWon: boolean;
  endReason: string;
  advDeathsDuringEndgame: number;
  isolated1v1Feeds: number;
}

interface TimeoutDiag {
  seed: number;
  round: number;
  tick: number;
  carrierId: number | null;
  carrierAlive: boolean;
  carrierZone: ZoneId | null;
  carrierBehavior: string;
  tPlan: string;
  aliveT: number;
  aliveCT: number;
  bombStatus: BombStatus;
  isUnplantedTManAdv: boolean;
}

interface Phase2MatchMetrics {
  label: string;
  mode: GameMode;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  seed: number;
  ticksSimulated: number;
  elapsedMs: number;
  obsMs: number;
  botMs: number;
  stepMs: number;
  roundsCompleted: number;
  score: { CT: number; T: number };
  roundEndReasons: Record<string, number>;
  // Stuck & Pathing
  stuckIncidents: StuckIncident[];
  stuckByZone: Record<string, number>;
  stuckRecoveryTicks: number;
  oscillationIncidents: OscillationIncident[];
  // Combat & Map Pacing
  shots: { CT: number; T: number };
  hits: { CT: number; T: number };
  csReadyShots: { CT: number; T: number };
  kills: { CT: number; T: number };
  hsKills: { CT: number; T: number };
  earlyKillsLt5s: number;
  spawnToSpawnKills: number;
  killDistSum: number;
  killDistCount: number;
  killsByWeapon: Record<string, number>;
  flashedVictimKills: number;
  // Smoke-Exit Vision Asymmetry
  smokeAsymTicks: number;
  smokeAsymDistinctPairs: number;
  smokeAsymKills: number;
  // Objectives
  bombPlants: number;
  bombPlantsBySite: { A: number; B: number };
  defuseAttempts: number;
  defuseSuccesses: number;
  bombExplosions: number;
  tTimeouts: TimeoutDiag[];
  unplantedTManAdvTimeouts: TimeoutDiag[];
  // Integrity / Anti-Leak
  ctUnseenDroppedBombSoftLeakTicks: number;
  corpseNonZeroInvViolations: number;
  aliveCountsMismatchTicks: number;
  // 4-Utility Metrics
  utilThrown: Record<'smoke' | 'flash' | 'molotov' | 'he', { CT: number; T: number }>;
  smokesBloomed: number;
  smokesBlockedLos: number;
  smokesSealedChokeOrSite: number;
  smokesInSpawnOrLowVal: number;
  smokeExtinguishes: number;
  floatingSmokes: FloatingSmokeIncident[];
  smokeAltSum: number;
  smokeAltMax: number;
  blindOwnSpawnSmokes: BlindSpawnSmokeIncident[];
  flashesPopped: number;
  flashesBlindedEnemyGt35: number;
  flashesBlindedEnemyGt85: number;
  flashesWhiff: number;
  flashesSelfGt35: number;
  flashesSelfGt12: number;
  flashesTeamGt35: number;
  flashesDoubleOverlap: number;
  flashesPoppedNearSelfLt8m: number;
  flashPopAltSum: number;
  flashPopAltMin: number;
  flashPopAltMax: number;
  flashPopAlts: number[];
  flashSkyPopsGe2m: number;
  flashSkyEnemyBlindGt35: number;
  flashLowEnemyBlindGt35: number;
  flashSkySelfGt35: number;
  flashLowSelfGt35: number;
  selfFlashSamples: SelfFlashSample[];
  molotovsIgnited: number;
  molotovEnemyDmg: number;
  molotovSelfDmg: number;
  molotovAllyDmg: number;
  molotovEnemyKills: number;
  molotovFriendlyKills: number;
  fireStandIncidents: FireStandIncident[];
  heExploded: number;
  heEnemyHits: number;
  heEnemyDmg: number;
  heSelfOrAllyDmg: number;
  heKills: number;
  // Drops & Pickups
  dropsDeath: number;
  dropsVoluntaryPass: number;
  utilityPickups: number;
  unusedUtilOnDeath: number;
  maxSimultaneousDroppedUtils: number;
  maxDroppedUtilsAt: { round: number; tick: number };
  // Phase 2.1 New Mechanics Audits: Crouch-Spam, Wall-Stare, Buddy-Pack Cohesion
  crouchSpamCombat: CrouchSpamIncident[];
  crouchSpamNonCombat: CrouchSpamIncident[];
  crouchFireTicks: number;
  standFireTicks: number;
  holdAngleTicks: number;
  wallStareHoldTicks: number;
  wallStareSamples: WallStareSample[];
  tPushNearestMateSum: number;
  tPushNearestMateCount: number;
  ctHoldNearestMateSum: number;
  ctHoldNearestMateCount: number;
  ctStrictHoldNearestMateSum: number;
  ctStrictHoldNearestMateCount: number;
  allNearestMateSum: { CT: number; T: number };
  allNearestMateCount: { CT: number; T: number };
  buddyBand2to10m: { CT: number; T: number };
  clumpLt18m: { CT: number; T: number };
  isolatedGt16m: { CT: number; T: number };
  // Teamwork, Disengage, Directives & Endgame
  tradeTotalDeaths: number;
  tradeOpportunities14m: number;
  tradeFrags2500ms: number;
  tradeFragsFromOpp: number;
  behaviorTicks: Record<string, number>;
  behaviorEpisodes: Record<string, number>;
  directiveTicks: Record<string, number>;
  planTicks: Record<string, number>;
  planTransitions: number;
  endgameEpisodes: EndgameEpisode[];
  // Anomaly samples
  lineupStallsGt5s: number;
  tuckOrWaitStallsGt5s: number;
}

interface PendingTrade {
  tick: number;
  round: number;
  victimId: number;
  victimTeam: Team;
  killerId: number;
  hadOpp: boolean;
  traded: boolean;
}

interface FireStandTrack {
  startTick: number;
  fireId: number;
  fireTeam: Team;
  dmg: number;
  logged: boolean;
}

interface WallStareTrack {
  startTick: number;
  minRay0: number;
  behavior: string;
  logged: boolean;
}

function runPhase2Match(opts: {
  label: string;
  mode: GameMode;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  seed: number;
  targetRounds?: number;
  tdmScoreLimit?: number;
  tdmTimeLimitSeconds?: number;
}): Phase2MatchMetrics {
  const targetRounds = opts.targetRounds ?? 8;
  const maxRounds = opts.mode === 'bomb_defusal' ? targetRounds * 2 + 1 : 1;
  const maxTicks = opts.mode === 'tdm' ? 4200 : targetRounds * 7500;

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
  });

  const m: Phase2MatchMetrics = {
    label: opts.label,
    mode: opts.mode,
    ctPreset: opts.ctPreset,
    tPreset: opts.tPreset,
    seed: opts.seed,
    ticksSimulated: 0,
    elapsedMs: 0,
    obsMs: 0,
    botMs: 0,
    stepMs: 0,
    roundsCompleted: 0,
    score: { CT: 0, T: 0 },
    roundEndReasons: {},
    stuckIncidents: [],
    stuckByZone: {},
    stuckRecoveryTicks: 0,
    oscillationIncidents: [],
    shots: { CT: 0, T: 0 },
    hits: { CT: 0, T: 0 },
    csReadyShots: { CT: 0, T: 0 },
    kills: { CT: 0, T: 0 },
    hsKills: { CT: 0, T: 0 },
    earlyKillsLt5s: 0,
    spawnToSpawnKills: 0,
    killDistSum: 0,
    killDistCount: 0,
    killsByWeapon: {},
    flashedVictimKills: 0,
    smokeAsymTicks: 0,
    smokeAsymDistinctPairs: 0,
    smokeAsymKills: 0,
    bombPlants: 0,
    bombPlantsBySite: { A: 0, B: 0 },
    defuseAttempts: 0,
    defuseSuccesses: 0,
    bombExplosions: 0,
    tTimeouts: [],
    unplantedTManAdvTimeouts: [],
    ctUnseenDroppedBombSoftLeakTicks: 0,
    corpseNonZeroInvViolations: 0,
    aliveCountsMismatchTicks: 0,
    utilThrown: {
      smoke: { CT: 0, T: 0 },
      flash: { CT: 0, T: 0 },
      molotov: { CT: 0, T: 0 },
      he: { CT: 0, T: 0 },
    },
    smokesBloomed: 0,
    smokesBlockedLos: 0,
    smokesSealedChokeOrSite: 0,
    smokesInSpawnOrLowVal: 0,
    smokeExtinguishes: 0,
    floatingSmokes: [],
    smokeAltSum: 0,
    smokeAltMax: -999,
    blindOwnSpawnSmokes: [],
    flashesPopped: 0,
    flashesBlindedEnemyGt35: 0,
    flashesBlindedEnemyGt85: 0,
    flashesWhiff: 0,
    flashesSelfGt35: 0,
    flashesSelfGt12: 0,
    flashesTeamGt35: 0,
    flashesDoubleOverlap: 0,
    flashesPoppedNearSelfLt8m: 0,
    flashPopAltSum: 0,
    flashPopAltMin: Infinity,
    flashPopAltMax: -Infinity,
    flashPopAlts: [],
    flashSkyPopsGe2m: 0,
    flashSkyEnemyBlindGt35: 0,
    flashLowEnemyBlindGt35: 0,
    flashSkySelfGt35: 0,
    flashLowSelfGt35: 0,
    selfFlashSamples: [],
    molotovsIgnited: 0,
    molotovEnemyDmg: 0,
    molotovSelfDmg: 0,
    molotovAllyDmg: 0,
    molotovEnemyKills: 0,
    molotovFriendlyKills: 0,
    fireStandIncidents: [],
    heExploded: 0,
    heEnemyHits: 0,
    heEnemyDmg: 0,
    heSelfOrAllyDmg: 0,
    heKills: 0,
    dropsDeath: 0,
    dropsVoluntaryPass: 0,
    utilityPickups: 0,
    unusedUtilOnDeath: 0,
    maxSimultaneousDroppedUtils: 0,
    maxDroppedUtilsAt: { round: 1, tick: 0 },
    crouchSpamCombat: [],
    crouchSpamNonCombat: [],
    crouchFireTicks: 0,
    standFireTicks: 0,
    holdAngleTicks: 0,
    wallStareHoldTicks: 0,
    wallStareSamples: [],
    tPushNearestMateSum: 0,
    tPushNearestMateCount: 0,
    ctHoldNearestMateSum: 0,
    ctHoldNearestMateCount: 0,
    ctStrictHoldNearestMateSum: 0,
    ctStrictHoldNearestMateCount: 0,
    allNearestMateSum: { CT: 0, T: 0 },
    allNearestMateCount: { CT: 0, T: 0 },
    buddyBand2to10m: { CT: 0, T: 0 },
    clumpLt18m: { CT: 0, T: 0 },
    isolatedGt16m: { CT: 0, T: 0 },
    tradeTotalDeaths: 0,
    tradeOpportunities14m: 0,
    tradeFrags2500ms: 0,
    tradeFragsFromOpp: 0,
    behaviorTicks: {},
    behaviorEpisodes: {},
    directiveTicks: {},
    planTicks: {},
    planTransitions: 0,
    endgameEpisodes: [],
    lineupStallsGt5s: 0,
    tuckOrWaitStallsGt5s: 0,
  };

  const agentIds = engine.getAgentIds();
  const obsMap = new Map<number, TeamStructuredObservation>();
  const map = engine.map;

  let prevRound = 1;
  let roundStartTick = 0;
  let prevPhase = engine.getWorldState().phase;
  let prevBombStatus: BombStatus = engine.getWorldState().bomb.status;
  let defuseAttemptedThisRound = false;
  let lastPlanCT = '';
  let lastPlanT = '';

  // Per-agent trackers
  const prevBehavior = new Map<number, string>();
  const behaviorStreakStart = new Map<number, { behavior: string; tick: number; logged: boolean }>();
  const moveStreak = new Map<number, { tick: number; pos: Vec3; lastLogged: number }>();
  const posHistory4s = new Map<number, Array<{ tick: number; pos: Vec3 }>>();
  const lastOscLogged = new Map<number, number>();
  const fireStand = new Map<number, FireStandTrack>();
  const prevCrouched = new Map<number, boolean>();
  const lastCombatTick = new Map<number, number>();
  const crouchToggleCombat = new Map<number, number[]>();
  const crouchToggleAll = new Map<number, number[]>();
  const lastCrouchSpamCombatLog = new Map<number, number>();
  const lastCrouchSpamNonCombatLog = new Map<number, number>();
  const wallStareTrack = new Map<number, WallStareTrack>();

  // Seen IDs
  const seenSmokeIds = new Set<number>();
  const seenFireIds = new Set<number>();
  const seenFlashIds = new Set<number>();
  const seenExplosionIds = new Set<number>();
  const seenDropIds = new Set<number>();
  const seenKillKeys = new Set<string>();
  const smokeLosTracked = new Map<number, boolean>();
  const recentTeamFlashes: Array<{ team: Team; tick: number; pos: Vec3 }> = [];
  const seenSmokeAsymPairs = new Set<string>();
  const pendingTrades: PendingTrade[] = [];

  // Endgame tracker for current round
  let activeEndgame: (EndgameEpisode & {
    lastAdvEngagementTick: number;
    lastAdvDeathTick: number;
  }) | null = null;

  const resetRound = (w: WorldState) => {
    roundStartTick = w.tick;
    prevBombStatus = w.bomb.status;
    defuseAttemptedThisRound = false;
    lastPlanCT = '';
    lastPlanT = '';
    prevBehavior.clear();
    behaviorStreakStart.clear();
    moveStreak.clear();
    posHistory4s.clear();
    lastOscLogged.clear();
    fireStand.clear();
    prevCrouched.clear();
    lastCombatTick.clear();
    crouchToggleCombat.clear();
    crouchToggleAll.clear();
    lastCrouchSpamCombatLog.clear();
    lastCrouchSpamNonCombatLog.clear();
    wallStareTrack.clear();
    smokeLosTracked.clear();
    recentTeamFlashes.length = 0;
    seenSmokeAsymPairs.clear();
    pendingTrades.length = 0;
    activeEndgame = null;
  };

  const matchStartMs = performance.now();
  let curWorld = engine.getWorldState();
  resetRound(curWorld);

  for (let step = 0; step < maxTicks; step++) {
    if (curWorld.phase === 'match_end') break;
    if (opts.mode === 'bomb_defusal' && m.roundsCompleted >= targetRounds && curWorld.phase === 'live') {
      break;
    }

    if (curWorld.round !== prevRound) {
      prevRound = curWorld.round;
      resetRound(curWorld);
    }

    const tObs0 = performance.now();
    obsMap.clear();
    for (let i = 0; i < agentIds.length; i++) {
      const id = agentIds[i]!;
      obsMap.set(id, engine.getTeamStructuredObservation(id));
    }
    m.obsMs += performance.now() - tObs0;

    // Verify legal aliveCounts accuracy
    if (curWorld.phase === 'live') {
      let actualCT = 0;
      let actualT = 0;
      for (const a of curWorld.agents) {
        if (!a.alive) continue;
        if (a.team === 'CT') actualCT++;
        else actualT++;
      }
      const obs0 = obsMap.get(agentIds[0]!)!;
      if (obs0.aliveCounts?.CT !== actualCT || obs0.aliveCounts?.T !== actualT) {
        m.aliveCountsMismatchTicks++;
      }
    }

    // Soft-leak check on dropped bomb (every 4 ticks for speed)
    // True soft-leak: CT sees bombStatus === 'dropped' while knownBombPos === null, OR sees knownBombPos without LOS.
    if (curWorld.phase === 'live' && curWorld.bomb.status === 'dropped' && (curWorld.tick & 3) === 0) {
      const halfFov = AGENT_FOV_RAD * 0.5 + 1e-4;
      for (const a of curWorld.agents) {
        if (a.team !== 'CT') continue;
        const obs = obsMap.get(a.id)!;
        if (obs.objective.bombStatus === 'dropped' && obs.objective.knownBombPos === null) {
          m.ctUnseenDroppedBombSoftLeakTicks += 4;
          continue;
        }
        if (obs.objective.knownBombPos !== null) {
          const eye = getAgentEyePos(a);
          const bombDist = dist3D(eye, curWorld.bomb.pos);
          const bombBearing = Math.abs(angleDiff(a.yaw, yawToTarget(a.pos, curWorld.bomb.pos)));
          const bombVis =
            a.alive &&
            a.flashBlindness < 0.85 &&
            bombDist <= 65.5 &&
            bombBearing <= halfFov &&
            map.hasLineOfSight(eye, { x: curWorld.bomb.pos.x, y: curWorld.bomb.pos.y + 0.25, z: curWorld.bomb.pos.z });
          if (!bombVis) {
            m.ctUnseenDroppedBombSoftLeakTicks += 4;
          }
        }
      }
    }

    // Smoke-Exit Vision Asymmetry check (every 4 ticks)
    const asymVictimSet = new Set<number>();
    if (curWorld.phase === 'live' && curWorld.smokes.length > 0 && (curWorld.tick & 3) === 0) {
      for (const a of curWorld.agents) {
        if (!a.alive || a.inSmoke) continue;
        const obsA = obsMap.get(a.id)!;
        for (const ve of obsA.visibleEnemies) {
          const b = curWorld.agents.find((x) => x.id === ve.id);
          if (!b || !b.alive) continue;
          const bNearOrInSmoke =
            b.inSmoke || curWorld.smokes.some((s) => dist2D(b.pos, s.pos) <= s.radius + 0.45);
          if (!bNearOrInSmoke) continue;
          const obsB = obsMap.get(b.id)!;
          const bSeesA = obsB.visibleEnemies.some((e) => e.id === a.id);
          if (!bSeesA) {
            m.smokeAsymTicks += 4;
            asymVictimSet.add(b.id);
            const pk = `${curWorld.round}:${a.id}->${b.id}`;
            if (!seenSmokeAsymPairs.has(pk)) {
              seenSmokeAsymPairs.add(pk);
              m.smokeAsymDistinctPairs++;
            }
          }
        }
      }
    }

    const tBot0 = performance.now();
    const botOut = orchestrator.stepBots(obsMap);
    m.botMs += performance.now() - tBot0;

    // Pre-step snapshots for damage/utility delta tracking
    const preHp = new Map<number, number>();
    const preBlind = new Map<number, number>();
    const preAlive = new Map<number, boolean>();
    const preInv = new Map<number, { smoke: number; flash: number; molotov: number; he: number }>();
    for (const a of curWorld.agents) {
      preHp.set(a.id, a.hp);
      preBlind.set(a.id, a.flashBlindness);
      preAlive.set(a.id, a.alive);
      preInv.set(a.id, { smoke: a.smokes, flash: a.flashes, molotov: a.molotovs, he: a.hes });
    }
    const preWorld = curWorld;
    const preProjIds = new Set<number>(preWorld.projectiles.map((p) => p.id));

    const tStep0 = performance.now();
    const stepRes = engine.step(botOut.actions, botOut.traces);
    curWorld = engine.getWorldState();
    m.stepMs += performance.now() - tStep0;
    m.ticksSimulated++;

    // Audio stimuli counts (smoke_extinguish, utility_pickup)
    for (const st of stepRes.audioStimuli) {
      if (st.kind === 'smoke_extinguish') m.smokeExtinguishes++;
      else if (st.kind === 'utility_pickup') m.utilityPickups++;
    }

    // Bomb transitions (BEFORE phase !== 'live' check!)
    if (opts.mode === 'bomb_defusal') {
      if (curWorld.bomb.status === 'planted' && prevBombStatus !== 'planted') {
        m.bombPlants++;
        if (curWorld.bomb.site === 'A') m.bombPlantsBySite.A++;
        else if (curWorld.bomb.site === 'B') m.bombPlantsBySite.B++;
      } else if (curWorld.bomb.status === 'defused' && prevBombStatus !== 'defused') {
        m.defuseSuccesses++;
      } else if (curWorld.bomb.status === 'exploded' && prevBombStatus !== 'exploded') {
        m.bombExplosions++;
      }
      prevBombStatus = curWorld.bomb.status;
    }

    // Round end handling
    if (prevPhase === 'live' && (curWorld.phase === 'round_end' || curWorld.phase === 'match_end')) {
      m.roundsCompleted++;
      const reason = curWorld.roundEndReason || 'unknown';
      m.roundEndReasons[reason] = (m.roundEndReasons[reason] ?? 0) + 1;

      if (reason === 'time_expired') {
        const carrier = curWorld.agents.find((a) => a.hasBomb);
        const aliveT = curWorld.agents.filter((a) => a.alive && a.team === 'T').length;
        const aliveCT = curWorld.agents.filter((a) => a.alive && a.team === 'CT').length;
        const isUnplantedTManAdv = curWorld.bomb.status !== 'planted' && aliveT > aliveCT;
        const td: TimeoutDiag = {
          seed: opts.seed,
          round: curWorld.round,
          tick: curWorld.tick,
          carrierId: carrier?.id ?? null,
          carrierAlive: Boolean(carrier?.alive),
          carrierZone: carrier?.zoneId ?? null,
          carrierBehavior: carrier ? (botOut.traces[carrier.id]?.activeBehavior ?? 'none') : 'none',
          tPlan: botOut.teamSnapshots.T.plan.name,
          aliveT,
          aliveCT,
          bombStatus: curWorld.bomb.status,
          isUnplantedTManAdv,
        };
        m.tTimeouts.push(td);
        if (isUnplantedTManAdv) {
          m.unplantedTManAdvTimeouts.push(td);
        }
      }

      if (activeEndgame) {
        activeEndgame.advWon = curWorld.roundWinner === activeEndgame.advTeam;
        activeEndgame.endReason = reason;
        m.endgameEpisodes.push({
          seed: activeEndgame.seed,
          round: activeEndgame.round,
          startTick: activeEndgame.startTick,
          advTeam: activeEndgame.advTeam,
          startScoreState: activeEndgame.startScoreState,
          bombPlanted: activeEndgame.bombPlanted,
          everOwnedClock: activeEndgame.everOwnedClock,
          illegalLockCrossfire: activeEndgame.illegalLockCrossfire,
          lockCrossfireFired: activeEndgame.lockCrossfireFired,
          syncCollapseFired: activeEndgame.syncCollapseFired,
          backupHuntFired: activeEndgame.backupHuntFired,
          advWon: activeEndgame.advWon,
          endReason: activeEndgame.endReason,
          advDeathsDuringEndgame: activeEndgame.advDeathsDuringEndgame,
          isolated1v1Feeds: activeEndgame.isolated1v1Feeds,
        });
        activeEndgame = null;
      }
    }
    prevPhase = curWorld.phase;

    if (curWorld.phase !== 'live') continue;

    // Max simultaneous ground dropped utilities & corpse inventory zeroing check
    if (curWorld.droppedUtilities.length > m.maxSimultaneousDroppedUtils) {
      m.maxSimultaneousDroppedUtils = curWorld.droppedUtilities.length;
      m.maxDroppedUtilsAt = { round: curWorld.round, tick: curWorld.tick };
    }
    for (const a of curWorld.agents) {
      if (!a.alive && a.smokes + a.flashes + a.molotovs + a.hes > 0) {
        m.corpseNonZeroInvViolations++;
      }
    }

    // Defuse attempts
    if (
      opts.mode === 'bomb_defusal' &&
      curWorld.bomb.status === 'planted' &&
      curWorld.bomb.defuseProgress > 0 &&
      !defuseAttemptedThisRound
    ) {
      defuseAttemptedThisRound = true;
      m.defuseAttempts++;
    }

    // Track Plan names, Transitions & Directives
    const planCT = botOut.teamSnapshots.CT.plan.name;
    const planT = botOut.teamSnapshots.T.plan.name;
    m.planTicks[`CT:${planCT}`] = (m.planTicks[`CT:${planCT}`] ?? 0) + 1;
    m.planTicks[`T:${planT}`] = (m.planTicks[`T:${planT}`] ?? 0) + 1;
    if (lastPlanCT && planCT !== lastPlanCT) m.planTransitions++;
    if (lastPlanT && planT !== lastPlanT) m.planTransitions++;
    lastPlanCT = planCT;
    lastPlanT = planT;

    const assignMap = new Map<number, string>();
    for (const asg of botOut.teamSnapshots.CT.assignments) {
      if (asg.tacticalDirective) {
        assignMap.set(asg.agentId, asg.tacticalDirective);
        m.directiveTicks[asg.tacticalDirective] = (m.directiveTicks[asg.tacticalDirective] ?? 0) + 1;
      }
    }
    for (const asg of botOut.teamSnapshots.T.assignments) {
      if (asg.tacticalDirective) {
        assignMap.set(asg.agentId, asg.tacticalDirective);
        m.directiveTicks[asg.tacticalDirective] = (m.directiveTicks[asg.tacticalDirective] ?? 0) + 1;
      }
    }

    // Man-Advantage Endgame Detection (Bomb Defusal 2v1 / 3v1 / 4v1)
    if (opts.mode === 'bomb_defusal') {
      let aliveCT = 0;
      let aliveT = 0;
      for (const a of curWorld.agents) {
        if (!a.alive) continue;
        if (a.team === 'CT') aliveCT++;
        else aliveT++;
      }
      const planted = curWorld.bomb.status === 'planted';
      if (!activeEndgame && ((aliveCT >= 2 && aliveT === 1) || (aliveT >= 2 && aliveCT === 1))) {
        const advTeam: Team = aliveCT > aliveT ? 'CT' : 'T';
        const ownsClock = (advTeam === 'CT' && !planted) || (advTeam === 'T' && planted);
        activeEndgame = {
          seed: opts.seed,
          round: curWorld.round,
          startTick: curWorld.tick,
          advTeam,
          startScoreState: advTeam === 'CT' ? `${aliveCT}v${aliveT}` : `${aliveT}v${aliveCT}`,
          bombPlanted: planted,
          everOwnedClock: ownsClock,
          illegalLockCrossfire: false,
          lockCrossfireFired: false,
          syncCollapseFired: false,
          backupHuntFired: false,
          advWon: false,
          endReason: '',
          advDeathsDuringEndgame: 0,
          isolated1v1Feeds: 0,
          lastAdvEngagementTick: -999,
          lastAdvDeathTick: -999,
        };
      }
      if (activeEndgame) {
        const advPlan = activeEndgame.advTeam === 'CT' ? planCT : planT;
        const plantedAtDecision = preWorld.bomb.status === 'planted';
        const ownsClockAtDecision =
          (activeEndgame.advTeam === 'CT' && !plantedAtDecision) ||
          (activeEndgame.advTeam === 'T' && plantedAtDecision);
        if (ownsClockAtDecision) activeEndgame.everOwnedClock = true;
        if (advPlan.includes('LockCrossfire')) {
          activeEndgame.lockCrossfireFired = true;
          if (!ownsClockAtDecision) activeEndgame.illegalLockCrossfire = true;
        }
        if (advPlan.includes('Sync_Collapse')) activeEndgame.syncCollapseFired = true;
        if (advPlan.includes('Backup') || advPlan.includes('Hunt')) activeEndgame.backupHuntFired = true;
      }
    }

    // Track newly spawned projectiles (exact throw counts + blind own-spawn smokes!)
    for (const proj of curWorld.projectiles) {
      if (!preProjIds.has(proj.id)) {
        m.utilThrown[proj.kind][proj.team]++;
        if (proj.kind === 'smoke') {
          const thrower = curWorld.agents.find((x) => x.id === proj.ownerId);
          if (thrower && SPAWN_ZONES.has(thrower.zoneId)) {
            let nearestEnemyDist = Infinity;
            for (const other of curWorld.agents) {
              if (other.alive && other.team !== thrower.team) {
                const d = dist2D(thrower.pos, other.pos);
                if (d < nearestEnemyDist) nearestEnemyDist = d;
              }
            }
            if (nearestEnemyDist > 16.0) {
              const inOwnSpawn =
                (thrower.team === 'T' && thrower.zoneId === 'T_SPAWN') ||
                (thrower.team === 'CT' && thrower.zoneId === 'CT_SPAWN');
              m.blindOwnSpawnSmokes.push({
                seed: opts.seed,
                round: curWorld.round,
                tick: curWorld.tick,
                agentId: thrower.id,
                team: thrower.team,
                zoneId: thrower.zoneId,
                inOwnSpawn,
                nearestEnemyDist,
                behavior: botOut.traces[thrower.id]?.activeBehavior ?? 'unknown',
                directive: assignMap.get(thrower.id) ?? 'none',
              });
            }
          }
        }
      }
    }

    // Track newly dropped utilities
    for (const du of curWorld.droppedUtilities) {
      if (!seenDropIds.has(du.id)) {
        seenDropIds.add(du.id);
        if (du.source === 'death') m.dropsDeath++;
        else m.dropsVoluntaryPass++;
      }
    }

    // Track shots & hits & counter-strafe & crouch-fire ratio
    const gunDmgThisTick = new Set<number>();
    const firedThisTick = new Set<number>();
    for (const tr of curWorld.recentTracers) {
      if (tr.tick !== stepRes.tick) continue;
      const shooter = curWorld.agents.find((x) => x.id === tr.shooterId);
      if (!shooter) continue;
      firedThisTick.add(shooter.id);
      m.shots[shooter.team]++;
      if (shooter.crouched) m.crouchFireTicks++;
      else m.standFireTicks++;
      if (tr.hitAgentId !== null) {
        m.hits[shooter.team]++;
        gunDmgThisTick.add(tr.hitAgentId);
      }
      if (tr.weapon !== 'knife' && shooter.counterStrafeReady) {
        m.csReadyShots[shooter.team]++;
      }
      if (activeEndgame && shooter.team === activeEndgame.advTeam) {
        activeEndgame.lastAdvEngagementTick = curWorld.tick;
      }
    }

    // Track HE explosions & exact HE damage
    const heExplodedAgents = new Set<number>();
    for (const ex of curWorld.recentExplosions) {
      if (seenExplosionIds.has(ex.id)) continue;
      seenExplosionIds.add(ex.id);
      m.heExploded++;
      for (const a of curWorld.agents) {
        if (!preAlive.get(a.id)) continue;
        const hpDrop = (preHp.get(a.id) ?? a.hp) - a.hp;
        if (hpDrop > 0.5 && dist3D(a.pos, ex.pos) <= ex.radius + 1.5 && !gunDmgThisTick.has(a.id)) {
          heExplodedAgents.add(a.id);
          if (a.team !== ex.team) {
            m.heEnemyHits++;
            m.heEnemyDmg += hpDrop;
          } else {
            m.heSelfOrAllyDmg += hpDrop;
          }
        }
      }
    }

    // Track Molotov ignitions & continuous fire damage + fire-standing dummy detector
    for (const f of curWorld.fires) {
      if (!seenFireIds.has(f.id)) {
        seenFireIds.add(f.id);
        m.molotovsIgnited++;
      }
    }

    for (const a of curWorld.agents) {
      const wasAlive = preAlive.get(a.id) ?? false;
      if (!wasAlive) continue;

      if (!a.alive) {
        const pi = preInv.get(a.id);
        if (pi) m.unusedUtilOnDeath += pi.smoke + pi.flash + pi.molotov + pi.he;
      }

      let insideFire: FireZone | null = null;
      for (const f of curWorld.fires) {
        if (dist2D(a.pos, f.pos) <= f.radius && Math.abs(a.pos.y - f.pos.y) <= 1.8) {
          insideFire = f;
          break;
        }
      }

      const hpDrop = (preHp.get(a.id) ?? a.hp) - a.hp;
      if (insideFire && hpDrop > 0 && !gunDmgThisTick.has(a.id) && !heExplodedAgents.has(a.id)) {
        if (a.id === insideFire.ownerId) m.molotovSelfDmg += hpDrop;
        else if (a.team === insideFire.team) m.molotovAllyDmg += hpDrop;
        else m.molotovEnemyDmg += hpDrop;

        let track = fireStand.get(a.id);
        if (!track || track.fireId !== insideFire.id) {
          track = { startTick: curWorld.tick, fireId: insideFire.id, fireTeam: insideFire.team, dmg: 0, logged: false };
          fireStand.set(a.id, track);
        }
        track.dmg += hpDrop;
        const dur = curWorld.tick - track.startTick;
        if ((dur >= 48 || !a.alive) && !track.logged) {
          track.logged = true;
          m.fireStandIncidents.push({
            seed: opts.seed,
            round: curWorld.round,
            tick: curWorld.tick,
            agentId: a.id,
            team: a.team,
            fireTeam: track.fireTeam,
            zoneId: a.zoneId,
            durationTicks: dur,
            damageTaken: track.dmg,
            killed: !a.alive,
            behavior: botOut.traces[a.id]?.activeBehavior ?? 'unknown',
          });
        }
      } else if (!insideFire) {
        fireStand.delete(a.id);
      }
    }

    // Track Kills, Headshots, Weapon Breakdown, Trade-Frags & Endgame 1v1 Feeds
    for (const kf of curWorld.killFeed) {
      if (kf.tick !== stepRes.tick) continue;
      const key = `${curWorld.round}:${kf.tick}:${kf.killerId}:${kf.victimId}`;
      if (seenKillKeys.has(key)) continue;
      seenKillKeys.add(key);

      const victim = curWorld.agents.find((x) => x.id === kf.victimId);
      const killer = kf.killerId !== null ? curWorld.agents.find((x) => x.id === kf.killerId) : undefined;

      if (kf.weapon === 'molotov' && victim) {
        if (killer && killer.team === victim.team) m.molotovFriendlyKills++;
        else m.molotovEnemyKills++;
      } else if (kf.weapon === 'he' && victim) {
        m.heKills++;
      }

      if (killer && victim && killer.team !== victim.team) {
        m.kills[killer.team]++;
        if (kf.headshot) m.hsKills[killer.team]++;
        m.killDistSum += dist3D(killer.pos, victim.pos);
        m.killDistCount++;
        m.killsByWeapon[kf.weapon] = (m.killsByWeapon[kf.weapon] ?? 0) + 1;
        if (SPAWN_ZONES.has(killer.zoneId) && SPAWN_ZONES.has(victim.zoneId)) m.spawnToSpawnKills++;
        if (curWorld.tick - roundStartTick < 5 * TICK_RATE) m.earlyKillsLt5s++;
        if ((preBlind.get(victim.id) ?? 0) > 0.35) m.flashedVictimKills++;
        if (asymVictimSet.has(victim.id) || (victim.inSmoke && !killer.inSmoke)) m.smokeAsymKills++;

        for (const pt of pendingTrades) {
          if (
            !pt.traded &&
            pt.round === curWorld.round &&
            curWorld.tick - pt.tick <= Math.round(2.5 * TICK_RATE) &&
            pt.killerId === victim.id &&
            pt.victimTeam === killer.team
          ) {
            pt.traded = true;
            m.tradeFrags2500ms++;
            if (pt.hadOpp) m.tradeFragsFromOpp++;
          }
        }

        let hadOpp = false;
        let minAllyDist = Infinity;
        for (const mate of curWorld.agents) {
          if (mate.alive && mate.team === victim.team && mate.id !== victim.id) {
            const d = dist2D(mate.pos, victim.pos);
            if (d < minAllyDist) minAllyDist = d;
            if (d <= 14.0) hadOpp = true;
          }
        }
        m.tradeTotalDeaths++;
        if (hadOpp) m.tradeOpportunities14m++;
        pendingTrades.push({
          tick: curWorld.tick,
          round: curWorld.round,
          victimId: victim.id,
          victimTeam: victim.team,
          killerId: killer.id,
          hadOpp,
          traded: false,
        });

        if (activeEndgame && victim.team === activeEndgame.advTeam) {
          activeEndgame.advDeathsDuringEndgame++;
          if (minAllyDist > 12.0 && curWorld.tick - activeEndgame.lastAdvDeathTick > 192) {
            activeEndgame.isolated1v1Feeds++;
          }
          activeEndgame.lastAdvDeathTick = curWorld.tick;
        }
      }
    }

    // Track Flashes Popped (enemy blind, self-flash, team-flash, double-flash overlap, SKY POP-FLASH ALTITUDE!)
    for (const fl of curWorld.recentFlashes) {
      if (seenFlashIds.has(fl.id)) continue;
      seenFlashIds.add(fl.id);
      const owner = curWorld.agents.find((x) => x.id === fl.ownerId);
      if (!owner) continue;

      m.flashesPopped++;
      const distSelf = dist2D(owner.pos, fl.pos);
      if (distSelf < 8.0) m.flashesPoppedNearSelfLt8m++;

      const gY = map.groundHeight(fl.pos.x, fl.pos.z, fl.pos.y);
      const popAlt = fl.pos.y - gY;
      m.flashPopAltSum += popAlt;
      if (popAlt < m.flashPopAltMin) m.flashPopAltMin = popAlt;
      if (popAlt > m.flashPopAltMax) m.flashPopAltMax = popAlt;
      m.flashPopAlts.push(popAlt);
      const isSkyPop = popAlt >= 2.0;
      if (isSkyPop) m.flashSkyPopsGe2m++;

      const overlapped = recentTeamFlashes.some(
        (prev) => prev.team === owner.team && curWorld.tick - prev.tick <= 115 && dist2D(prev.pos, fl.pos) <= 14.0,
      );
      if (overlapped) m.flashesDoubleOverlap++;
      recentTeamFlashes.push({ team: owner.team, tick: curWorld.tick, pos: { ...fl.pos } });

      let enemyHit35 = 0;
      let enemyHit85 = 0;
      let mateHit35 = 0;
      let selfGain = 0;
      for (const a of curWorld.agents) {
        if (!a.alive) continue;
        const gained = a.flashBlindness > (preBlind.get(a.id) ?? 0) + 0.02 ? a.flashBlindness : 0;
        if (gained <= 0) continue;
        if (a.id === owner.id) selfGain = gained;
        else if (a.team === owner.team) {
          if (gained > 0.35) mateHit35++;
        } else {
          if (gained > 0.35) enemyHit35++;
          if (gained > 0.85) enemyHit85++;
        }
      }
      if (enemyHit35 > 0) {
        m.flashesBlindedEnemyGt35++;
        if (isSkyPop) m.flashSkyEnemyBlindGt35++;
        else m.flashLowEnemyBlindGt35++;
      } else {
        m.flashesWhiff++;
      }
      if (enemyHit85 > 0) m.flashesBlindedEnemyGt85++;
      if (selfGain > 0.12) m.flashesSelfGt12++;
      if (selfGain > 0.35) {
        m.flashesSelfGt35++;
        if (isSkyPop) m.flashSkySelfGt35++;
        else m.flashLowSelfGt35++;
        m.selfFlashSamples.push({
          seed: opts.seed,
          round: curWorld.round,
          tick: curWorld.tick,
          agentId: owner.id,
          team: owner.team,
          zoneId: owner.zoneId,
          distToPop: distSelf,
          blindGain: selfGain,
          popAlt,
          behavior: botOut.traces[owner.id]?.activeBehavior ?? 'unknown',
        });
      }
      if (mateHit35 > 0) m.flashesTeamGt35++;
    }

    // Track Smokes Bloomed, Floating Smokes & LOS Blocking
    for (const sm of curWorld.smokes) {
      if (!seenSmokeIds.has(sm.id)) {
        seenSmokeIds.add(sm.id);
        m.smokesBloomed++;
        const z = map.zoneAt(sm.pos);
        if (CHOKE_AND_SITE_ZONES.has(z)) m.smokesSealedChokeOrSite++;
        else m.smokesInSpawnOrLowVal++;
        smokeLosTracked.set(sm.id, false);

        const gY = map.groundHeight(sm.pos.x, sm.pos.z, sm.pos.y);
        const alt = sm.pos.y - gY;
        m.smokeAltSum += alt;
        if (alt > m.smokeAltMax) m.smokeAltMax = alt;
        if (sm.pos.y > gY + 1.15) {
          const smOwner = curWorld.agents.find((x) => x.id === sm.ownerId);
          m.floatingSmokes.push({
            seed: opts.seed,
            round: curWorld.round,
            tick: curWorld.tick,
            smokeId: sm.id,
            ownerId: sm.ownerId,
            team: smOwner?.team ?? 'CT',
            zoneId: z,
            pos: { ...sm.pos },
            groundY: gY,
            alt,
          });
        }
      }
    }

    if (curWorld.smokes.length > 0 && (curWorld.tick & 15) === 0) {
      for (const sm of curWorld.smokes) {
        if (smokeLosTracked.get(sm.id)) continue;
        const smArr: SmokeOccluder[] = [sm];
        let blocked = false;
        for (const a of curWorld.agents) {
          if (!a.alive || dist2D(a.pos, sm.pos) > 32) continue;
          for (const b of curWorld.agents) {
            if (!b.alive || b.team === a.team || dist2D(b.pos, sm.pos) > 32) continue;
            const eA = getAgentEyePos(a);
            const eB = getAgentEyePos(b);
            if (map.hasLineOfSight(eA, eB) && !map.hasLineOfSight(eA, eB, smArr)) {
              blocked = true;
              break;
            }
          }
          if (blocked) break;
        }
        if (blocked) {
          smokeLosTracked.set(sm.id, true);
          m.smokesBlockedLos++;
        }
      }
    }

    // Buddy-Pack Cohesion (every 4 ticks)
    if ((curWorld.tick & 3) === 0) {
      const roundAge = curWorld.tick - roundStartTick;
      for (const a of curWorld.agents) {
        if (!a.alive) continue;
        let minMate = Infinity;
        for (const mate of curWorld.agents) {
          if (mate.alive && mate.team === a.team && mate.id !== a.id) {
            const d = dist2D(a.pos, mate.pos);
            if (d < minMate) minMate = d;
          }
        }
        if (!Number.isFinite(minMate)) continue;

        m.allNearestMateSum[a.team] += minMate;
        m.allNearestMateCount[a.team]++;
        if (minMate < 1.8) m.clumpLt18m[a.team]++;
        else if (minMate <= 10.0) m.buddyBand2to10m[a.team]++;
        if (minMate > 16.0) m.isolatedGt16m[a.team]++;

        const beh = botOut.traces[a.id]?.activeBehavior ?? 'unknown';
        const dir = assignMap.get(a.id) ?? 'none';

        // T pushes (post-spawn rollout >= 4s, outside spawn or executing/pushing)
        if (
          a.team === 'T' &&
          roundAge >= 4 * TICK_RATE &&
          (!SPAWN_ZONES.has(a.zoneId) ||
            dir === 'space_create_wide' ||
            dir === 'trade_follow' ||
            dir === 'contact_explode' ||
            dir === 'methodical_clear')
        ) {
          m.tPushNearestMateSum += minMate;
          m.tPushNearestMateCount++;
        }

        // CT holds (pre-plant >= 5s outside spawn, plus strict hold_angle/hold_and_bait sub-metric)
        if (a.team === 'CT' && curWorld.bomb.status !== 'planted' && roundAge >= 5 * TICK_RATE) {
          if (!SPAWN_ZONES.has(a.zoneId)) {
            m.ctHoldNearestMateSum += minMate;
            m.ctHoldNearestMateCount++;
          }
          if (beh === 'hold_angle' || beh === 'hold_and_bait' || beh === 'combat_tank_flash_hold') {
            m.ctStrictHoldNearestMateSum += minMate;
            m.ctStrictHoldNearestMateCount++;
          }
        }
      }
    }

    // Track Behaviors, Episodes, Stuck, Oscillation, Crouch-Spam & Wall-Stare
    for (const a of curWorld.agents) {
      if (!a.alive) {
        moveStreak.delete(a.id);
        prevBehavior.delete(a.id);
        behaviorStreakStart.delete(a.id);
        posHistory4s.delete(a.id);
        prevCrouched.delete(a.id);
        crouchToggleCombat.delete(a.id);
        crouchToggleAll.delete(a.id);
        wallStareTrack.delete(a.id);
        continue;
      }

      const tr = botOut.traces[a.id];
      const act = botOut.actions[a.id];
      const obs = obsMap.get(a.id)!;
      const beh = tr?.activeBehavior ?? 'unknown';
      const dir = assignMap.get(a.id) ?? 'none';

      // Combat recency check for crouch-spam
      const inCombatNow =
        obs.visibleEnemies.length > 0 ||
        beh.startsWith('combat_') ||
        firedThisTick.has(a.id) ||
        gunDmgThisTick.has(a.id);
      if (inCombatNow) lastCombatTick.set(a.id, curWorld.tick);
      const recentlyInCombat = inCombatNow || curWorld.tick - (lastCombatTick.get(a.id) ?? -999) <= 96;

      // Crouch-spam detector (>= 3 toggles within 96 ticks = 1.5s)
      const prevCr = prevCrouched.get(a.id);
      if (prevCr !== undefined && prevCr !== a.crouched) {
        let allHist = crouchToggleAll.get(a.id);
        if (!allHist) {
          allHist = [];
          crouchToggleAll.set(a.id, allHist);
        }
        allHist.push(curWorld.tick);
        while (allHist.length > 0 && curWorld.tick - allHist[0]! > 96) allHist.shift();

        if (recentlyInCombat) {
          let cHist = crouchToggleCombat.get(a.id);
          if (!cHist) {
            cHist = [];
            crouchToggleCombat.set(a.id, cHist);
          }
          cHist.push(curWorld.tick);
          while (cHist.length > 0 && curWorld.tick - cHist[0]! > 96) cHist.shift();
          if (cHist.length >= 3 && curWorld.tick - (lastCrouchSpamCombatLog.get(a.id) ?? -999) >= 96) {
            lastCrouchSpamCombatLog.set(a.id, curWorld.tick);
            m.crouchSpamCombat.push({
              seed: opts.seed,
              round: curWorld.round,
              tick: curWorld.tick,
              agentId: a.id,
              team: a.team,
              zoneId: a.zoneId,
              inCombat: true,
              togglesIn96t: cHist.length,
              behavior: beh,
            });
          }
        } else if (allHist.length >= 3 && curWorld.tick - (lastCrouchSpamNonCombatLog.get(a.id) ?? -999) >= 96) {
          lastCrouchSpamNonCombatLog.set(a.id, curWorld.tick);
          m.crouchSpamNonCombat.push({
            seed: opts.seed,
            round: curWorld.round,
            tick: curWorld.tick,
            agentId: a.id,
            team: a.team,
            zoneId: a.zoneId,
            inCombat: false,
            togglesIn96t: allHist.length,
            behavior: beh,
          });
        }
      }
      prevCrouched.set(a.id, a.crouched);

      // Wall-stare holding rate (hold_angle / hold_and_bait where localRayDistances[0] < 2.2m)
      if (beh === 'hold_angle' || beh === 'hold_and_bait') {
        m.holdAngleTicks++;
        const ray0 = obs.localRayDistances.length > 0 ? obs.localRayDistances[0]! : 99;
        if (ray0 < 2.2) {
          m.wallStareHoldTicks++;
          let ws = wallStareTrack.get(a.id);
          if (!ws) {
            ws = { startTick: curWorld.tick, minRay0: ray0, behavior: beh, logged: false };
            wallStareTrack.set(a.id, ws);
          } else {
            if (ray0 < ws.minRay0) ws.minRay0 = ray0;
            const dur = curWorld.tick - ws.startTick;
            if (dur >= 32 && !ws.logged) {
              ws.logged = true;
              m.wallStareSamples.push({
                seed: opts.seed,
                round: curWorld.round,
                tick: curWorld.tick,
                agentId: a.id,
                team: a.team,
                zoneId: a.zoneId,
                behavior: beh,
                ray0: ws.minRay0,
                durationTicks: dur,
              });
            }
          }
        } else {
          wallStareTrack.delete(a.id);
        }
      } else {
        wallStareTrack.delete(a.id);
      }

      m.behaviorTicks[beh] = (m.behaviorTicks[beh] ?? 0) + 1;
      if (prevBehavior.get(a.id) !== beh) {
        m.behaviorEpisodes[beh] = (m.behaviorEpisodes[beh] ?? 0) + 1;
        prevBehavior.set(a.id, beh);
        behaviorStreakStart.set(a.id, { behavior: beh, tick: curWorld.tick, logged: false });
      } else {
        const bs = behaviorStreakStart.get(a.id);
        if (bs && !bs.logged && curWorld.tick - bs.tick >= 320) {
          if (beh.includes('lineup')) {
            m.lineupStallsGt5s++;
            bs.logged = true;
          } else if (beh === 'combat_wait_for_ally' || beh === 'combat_tuck_cover') {
            m.tuckOrWaitStallsGt5s++;
            bs.logged = true;
          }
        }
      }

      if (beh === 'stuck_recovery') m.stuckRecoveryTicks++;

      const moveMag = act ? Math.hypot(act.moveForward ?? 0, act.moveRight ?? 0) : 0;
      const isStaticIntent =
        beh === 'planting_bomb' ||
        beh === 'defusing_bomb' ||
        beh === 'hold_angle' ||
        beh === 'hold_and_bait' ||
        beh === 'combat_engage' ||
        beh === 'combat_counter_strafe' ||
        beh === 'combat_reacting' ||
        beh === 'combat_wait_for_ally' ||
        beh === 'combat_tank_flash_hold' ||
        beh === 'dodge_backflash' ||
        beh.startsWith('utility_') ||
        beh.startsWith('lineup_aim') ||
        beh.startsWith('lineup_throw');

      if (moveMag > 0.3 && !isStaticIntent) {
        const st = moveStreak.get(a.id);
        if (!st) {
          moveStreak.set(a.id, { tick: curWorld.tick, pos: { ...a.pos }, lastLogged: -999 });
        } else {
          const moved = dist2D(a.pos, st.pos);
          if (moved >= 0.5) {
            st.tick = curWorld.tick;
            st.pos = { ...a.pos };
          } else if (curWorld.tick - st.tick >= 160 && curWorld.tick - st.lastLogged >= 160) {
            st.lastLogged = curWorld.tick;
            m.stuckIncidents.push({
              seed: opts.seed,
              round: curWorld.round,
              tick: curWorld.tick,
              agentId: a.id,
              team: a.team,
              zoneId: a.zoneId,
              pos: { ...a.pos },
              behavior: beh,
              directive: dir,
              targetZone: tr?.targetZone ?? null,
              reason: tr?.reason ?? '',
            });
            m.stuckByZone[a.zoneId] = (m.stuckByZone[a.zoneId] ?? 0) + 1;
          }
        }
      } else {
        moveStreak.delete(a.id);
      }

      // Oscillation / Ping-Pong check (sample every 16 ticks over 4s window)
      if ((curWorld.tick & 15) === 0 && moveMag > 0.3 && !isStaticIntent) {
        let hist = posHistory4s.get(a.id);
        if (!hist) {
          hist = [];
          posHistory4s.set(a.id, hist);
        }
        hist.push({ tick: curWorld.tick, pos: { ...a.pos } });
        while (hist.length > 0 && curWorld.tick - hist[0]!.tick > 256) hist.shift();
        if (hist.length >= 15 && curWorld.tick - (lastOscLogged.get(a.id) ?? -999) > 256) {
          let pathLen = 0;
          for (let k = 1; k < hist.length; k++) pathLen += dist2D(hist[k - 1]!.pos, hist[k]!.pos);
          const netDisp = dist2D(hist[0]!.pos, hist[hist.length - 1]!.pos);
          if (pathLen > 4.0 && netDisp < 1.1) {
            lastOscLogged.set(a.id, curWorld.tick);
            m.oscillationIncidents.push({
              seed: opts.seed,
              round: curWorld.round,
              tick: curWorld.tick,
              agentId: a.id,
              team: a.team,
              zoneId: a.zoneId,
              behavior: beh,
            });
          }
        }
      }
    }
  }

  m.score = { CT: curWorld.score.CT, T: curWorld.score.T };
  m.elapsedMs = performance.now() - matchStartMs;
  return m;
}

function printMatchSummary(m: Phase2MatchMetrics): void {
  const totKills = m.kills.CT + m.kills.T;
  const totHs = m.hsKills.CT + m.hsKills.T;
  const totShots = m.shots.CT + m.shots.T;
  const totHits = m.hits.CT + m.hits.T;
  const totCs = m.csReadyShots.CT + m.csReadyShots.T;
  const avgDist = m.killDistCount > 0 ? m.killDistSum / m.killDistCount : 0;
  const avgFlashAlt = m.flashesPopped > 0 ? m.flashPopAltSum / m.flashesPopped : 0;
  const avgSmokeAlt = m.smokesBloomed > 0 ? m.smokeAltSum / m.smokesBloomed : 0;
  const tPushDist = m.tPushNearestMateCount > 0 ? m.tPushNearestMateSum / m.tPushNearestMateCount : 0;
  const ctHoldDist = m.ctHoldNearestMateCount > 0 ? m.ctHoldNearestMateSum / m.ctHoldNearestMateCount : 0;
  const ctStrictHoldDist =
    m.ctStrictHoldNearestMateCount > 0 ? m.ctStrictHoldNearestMateSum / m.ctStrictHoldNearestMateCount : 0;

  console.log(
    `\n--- [${m.label}] (${m.mode} | CT:${m.ctPreset} vs T:${m.tPreset} | seed=${m.seed} | ticks=${m.ticksSimulated} in ${fmt(m.elapsedMs / 1000, 2)}s = ${fmt((m.ticksSimulated / Math.max(1, m.elapsedMs)) * 1000, 0)} tps | obs=${fmt(m.obsMs, 0)}ms bot=${fmt(m.botMs, 0)}ms step=${fmt(m.stepMs, 0)}ms) ---`,
  );
  console.log(`  Score: CT ${m.score.CT} - ${m.score.T} T | Rounds: ${m.roundsCompleted} | Reasons: ${JSON.stringify(m.roundEndReasons)}`);
  console.log(
    `  Combat: kills=${totKills} (CT:${m.kills.CT}/T:${m.kills.T}), HS%=${pct(totHs, totKills)}, avgDist=${fmt(avgDist, 1)}m, acc=${pct(totHits, totShots)}, CS=${pct(totCs, totShots)}, crouchFire=${pct(m.crouchFireTicks, m.crouchFireTicks + m.standFireTicks)}`,
  );
  console.log(
    `  Pacing: earlyKills(<5s)=${m.earlyKillsLt5s}/${totKills} (${pct(m.earlyKillsLt5s, totKills)}), spawn2spawn=${m.spawnToSpawnKills}/${totKills} (${pct(m.spawnToSpawnKills, totKills)}), weapons=${JSON.stringify(m.killsByWeapon)}`,
  );
  console.log(
    `  Smoke-Exit Asymmetry: asymTicks=${m.smokeAsymTicks}, distinctPairs=${m.smokeAsymDistinctPairs}, killsDuringAsym=${m.smokeAsymKills} | FlashedVictimKills=${m.flashedVictimKills}`,
  );
  console.log(
    `  Stuck (<0.5m/2.5s): count=${m.stuckIncidents.length}, byZone=${JSON.stringify(m.stuckByZone)}, recoveryTicks=${m.stuckRecoveryTicks}, oscillations=${m.oscillationIncidents.length}, lineupStalls>5s=${m.lineupStallsGt5s}, tuckWaitStalls>5s=${m.tuckOrWaitStallsGt5s}`,
  );
  if (m.stuckIncidents.length > 0) {
    console.log(
      `    Stuck repros: ${m.stuckIncidents
        .slice(0, 5)
        .map((s) => `(seed=${s.seed},R${s.round},t=${s.tick},#${s.agentId})@${s.zoneId}(${fmt(s.pos.x, 1)},${fmt(s.pos.z, 1)})[${s.behavior}|dir=${s.directive}->${s.targetZone}]`)
        .join(' ; ')}`,
    );
  }
  if (m.oscillationIncidents.length > 0) {
    console.log(
      `    Osc repros: ${m.oscillationIncidents
        .slice(0, 5)
        .map((o) => `(seed=${o.seed},R${o.round},t=${o.tick},#${o.agentId})@${o.zoneId}[${o.behavior}]`)
        .join(' ; ')}`,
    );
  }
  if (m.mode === 'bomb_defusal') {
    console.log(
      `  Objectives: plants=${m.bombPlants}/${m.roundsCompleted} (${pct(m.bombPlants, m.roundsCompleted)}, A:${m.bombPlantsBySite.A}/B:${m.bombPlantsBySite.B}), defuseAtt=${m.defuseAttempts}/${m.bombPlants}, defuseSucc=${m.defuseSuccesses}/${m.bombPlants}, explosions=${m.bombExplosions}, T-timeouts=${m.tTimeouts.length}, UNPLANTED_T_MAN_ADV_TIMEOUTS=${m.unplantedTManAdvTimeouts.length}`,
    );
    if (m.tTimeouts.length > 0) {
      console.log(
        `    T-timeout repros: ${m.tTimeouts
          .slice(0, 5)
          .map((x) => `(seed=${x.seed},R${x.round},t=${x.tick},carrier=#${x.carrierId}) plan=${x.tPlan} alive=${x.aliveT}v${x.aliveCT} bomb=${x.bombStatus} zone=${x.carrierZone}/${x.carrierBehavior} tManAdv=${x.isUnplantedTManAdv}`)
          .join(' ; ')}`,
      );
    }
    console.log(
      `  Integrity: softLeakTicks=${m.ctUnseenDroppedBombSoftLeakTicks}, corpseNonZeroInv=${m.corpseNonZeroInvViolations}, aliveCountsMismatch=${m.aliveCountsMismatchTicks}`,
    );
  } else {
    console.log(`  Integrity: corpseNonZeroInv=${m.corpseNonZeroInvViolations}, aliveCountsMismatch=${m.aliveCountsMismatchTicks}`);
  }
  console.log(
    `  Phase 2.1 User-Bug Audits: floatingSmokes=${m.floatingSmokes.length}(avgAlt=${fmt(avgSmokeAlt, 2)}m,max=${fmt(m.smokeAltMax, 2)}m) | blindOwnSpawnSmokes=${m.blindOwnSpawnSmokes.length} | skyFlashAlt: avg=${fmt(avgFlashAlt, 2)}m, p50=${fmt(percentile(m.flashPopAlts, 0.5), 2)}m, max=${fmt(m.flashPopAltMax, 2)}m, >=2.0m=${m.flashSkyPopsGe2m}/${m.flashesPopped}(${pct(m.flashSkyPopsGe2m, m.flashesPopped)})`,
  );
  if (m.floatingSmokes.length > 0) {
    console.log(
      `    Floating smoke repros: ${m.floatingSmokes
        .slice(0, 4)
        .map((s) => `(seed=${s.seed},R${s.round},t=${s.tick},owner=#${s.ownerId})@${s.zoneId} y=${fmt(s.pos.y, 2)} gY=${fmt(s.groundY, 2)} alt=${fmt(s.alt, 2)}m`)
        .join(' ; ')}`,
    );
  }
  if (m.blindOwnSpawnSmokes.length > 0) {
    console.log(
      `    Blind spawn smoke repros: ${m.blindOwnSpawnSmokes
        .slice(0, 4)
        .map((s) => `(seed=${s.seed},R${s.round},t=${s.tick},#${s.agentId})@${s.zoneId} own=${s.inOwnSpawn} nearEn=${fmt(s.nearestEnemyDist, 1)}m beh=${s.behavior} dir=${s.directive}`)
        .join(' ; ')}`,
    );
  }
  console.log(
    `  Micro Audits: crouchSpamCombat=${m.crouchSpamCombat.length} (nonCombat=${m.crouchSpamNonCombat.length}) | wallStareHold=${m.wallStareHoldTicks}/${m.holdAngleTicks}(${pct(m.wallStareHoldTicks, m.holdAngleTicks)}, streaks>=0.5s:${m.wallStareSamples.length}) | maxDroppedUtils=${m.maxSimultaneousDroppedUtils}@(R${m.maxDroppedUtilsAt.round},t=${m.maxDroppedUtilsAt.tick})`,
  );
  if (m.crouchSpamCombat.length > 0) {
    console.log(
      `    Crouch-spam repros: ${m.crouchSpamCombat
        .slice(0, 4)
        .map((c) => `(seed=${c.seed},R${c.round},t=${c.tick},#${c.agentId})@${c.zoneId} toggles=${c.togglesIn96t} beh=${c.behavior}`)
        .join(' ; ')}`,
    );
  }
  if (m.wallStareSamples.length > 0) {
    console.log(
      `    Wall-stare repros: ${m.wallStareSamples
        .slice(0, 4)
        .map((w) => `(seed=${w.seed},R${w.round},t=${w.tick},#${w.agentId})@${w.zoneId} ray0=${fmt(w.ray0, 2)}m beh=${w.behavior}`)
        .join(' ; ')}`,
    );
  }
  console.log(
    `  Buddy-Pack Cohesion: T_push_avgNearestMate=${fmt(tPushDist, 2)}m | CT_hold_avgNearestMate=${fmt(ctHoldDist, 2)}m (strictHold=${fmt(ctStrictHoldDist, 2)}m) | BuddyBand(2-10m): CT=${pct(m.buddyBand2to10m.CT, m.allNearestMateCount.CT)} T=${pct(m.buddyBand2to10m.T, m.allNearestMateCount.T)} | Clump(<1.8m): CT=${pct(m.clumpLt18m.CT, m.allNearestMateCount.CT)} T=${pct(m.clumpLt18m.T, m.allNearestMateCount.T)} | Isolated(>16m): CT=${pct(m.isolatedGt16m.CT, m.allNearestMateCount.CT)} T=${pct(m.isolatedGt16m.T, m.allNearestMateCount.T)}`,
  );
  console.log(
    `  Trade-Frag (<=2.5s): overall=${m.tradeFrags2500ms}/${m.tradeTotalDeaths} (${pct(m.tradeFrags2500ms, m.tradeTotalDeaths)}) | opp(<=14m)=${m.tradeFragsFromOpp}/${m.tradeOpportunities14m} (${pct(m.tradeFragsFromOpp, m.tradeOpportunities14m)})`,
  );
  console.log(
    `  4-Utility Thrown: Smoke(CT:${m.utilThrown.smoke.CT}/T:${m.utilThrown.smoke.T}) Flash(CT:${m.utilThrown.flash.CT}/T:${m.utilThrown.flash.T}) Molo(CT:${m.utilThrown.molotov.CT}/T:${m.utilThrown.molotov.T}) HE(CT:${m.utilThrown.he.CT}/T:${m.utilThrown.he.T})`,
  );
  console.log(
    `  Smokes: bloomed=${m.smokesBloomed}, blockedLOS=${m.smokesBlockedLos} (${pct(m.smokesBlockedLos, m.smokesBloomed)}), choke/site=${m.smokesSealedChokeOrSite}, spawn/low=${m.smokesInSpawnOrLowVal}, extinguishedFire=${m.smokeExtinguishes}`,
  );
  console.log(
    `  Flashes (pops=${m.flashesPopped}): enemy(>0.35)=${m.flashesBlindedEnemyGt35} (${pct(m.flashesBlindedEnemyGt35, m.flashesPopped)}), fullWhite=${m.flashesBlindedEnemyGt85}, self(>0.35)=${m.flashesSelfGt35} (${pct(m.flashesSelfGt35, m.flashesPopped)}) [>0.12=${m.flashesSelfGt12}], team(>0.35)=${m.flashesTeamGt35} (${pct(m.flashesTeamGt35, m.flashesPopped)}), nearSelf<8m=${m.flashesPoppedNearSelfLt8m}, doubleOverlap=${m.flashesDoubleOverlap}`,
  );
  if (m.selfFlashSamples.length > 0) {
    console.log(
      `    Self-flash repros: ${m.selfFlashSamples
        .slice(0, 4)
        .map((s) => `(seed=${s.seed},R${s.round},t=${s.tick},#${s.agentId})@${s.zoneId} dist=${fmt(s.distToPop, 1)}m alt=${fmt(s.popAlt, 2)}m blind=${fmt(s.blindGain, 2)} beh=${s.behavior}`)
        .join(' ; ')}`,
    );
  }
  console.log(
    `  Molotovs: ignited=${m.molotovsIgnited}, enemyDmg=${fmt(m.molotovEnemyDmg, 0)}(kills=${m.molotovEnemyKills}), SELFdmg=${fmt(m.molotovSelfDmg, 0)}, ALLYdmg=${fmt(m.molotovAllyDmg, 0)}(ffKills=${m.molotovFriendlyKills}), stoodInFire>0.75s=${m.fireStandIncidents.length}`,
  );
  if (m.fireStandIncidents.length > 0) {
    console.log(
      `    Fire-stand repros: ${m.fireStandIncidents
        .slice(0, 4)
        .map((f) => `(seed=${f.seed},R${f.round},t=${f.tick},#${f.agentId})@${f.zoneId} ${f.team}in${f.fireTeam} dur=${fmt(f.durationTicks / TICK_RATE, 2)}s dmg=${fmt(f.damageTaken, 0)} dead=${f.killed} beh=${f.behavior}`)
        .join(' ; ')}`,
    );
  }
  console.log(
    `  HE: exploded=${m.heExploded}, enemyHits=${m.heEnemyHits}, enemyDmg=${fmt(m.heEnemyDmg, 0)} (avg=${fmt(m.heExploded > 0 ? m.heEnemyDmg / m.heExploded : 0, 1)}/HE), self/allyDmg=${fmt(m.heSelfOrAllyDmg, 0)}, kills=${m.heKills}`,
  );
  console.log(
    `  Drops & Pickups: deathDrops=${m.dropsDeath}, voluntaryPass=${m.dropsVoluntaryPass}, groundPickups=${m.utilityPickups}, unusedUtilOnDeath=${m.unusedUtilOnDeath}`,
  );
  if (m.endgameEpisodes.length > 0) {
    const wins = m.endgameEpisodes.filter((e) => e.advWon).length;
    const locks = m.endgameEpisodes.filter((e) => e.lockCrossfireFired).length;
    const colls = m.endgameEpisodes.filter((e) => e.syncCollapseFired).length;
    const clockOwners = m.endgameEpisodes.filter((e) => e.everOwnedClock);
    const clockOwnerProtos = clockOwners.filter((e) => e.lockCrossfireFired || e.syncCollapseFired).length;
    const illegalLocks = m.endgameEpisodes.filter((e) => e.illegalLockCrossfire).length;
    const feeds = m.endgameEpisodes.reduce((s, e) => s + e.isolated1v1Feeds, 0);
    console.log(
      `  Man-Advantage Endgame (2v1/3v1): count=${m.endgameEpisodes.length}, advWinRate=${wins}/${m.endgameEpisodes.length} (${pct(wins, m.endgameEpisodes.length)}), LockCrossfire=${locks}, Sync_Collapse=${colls}, clockOwnerProto=${clockOwnerProtos}/${clockOwners.length} (${pct(clockOwnerProtos, clockOwners.length)}), illegalLockCrossfire=${illegalLocks}, isolated1v1Feeds=${feeds}`,
    );
    for (const eg of m.endgameEpisodes) {
      console.log(
        `    (seed=${eg.seed},R${eg.round},t=${eg.startTick}) ${eg.advTeam}(${eg.startScoreState},planted=${eg.bombPlanted},ownsClk=${eg.everOwnedClock}) lock=${eg.lockCrossfireFired}(illegal=${eg.illegalLockCrossfire}) collapse=${eg.syncCollapseFired} -> ${eg.advWon ? 'WON' : 'LOST'}(${eg.endReason}) deaths=${eg.advDeathsDuringEndgame} 1v1feeds=${eg.isolated1v1Feeds}`,
      );
    }
  }
  const keyBehaviors = [
    'evade_fire',
    'anti_self_flash',
    'dodge_backflash',
    'pop_flash_reswing',
    'combat_tank_flash_hold',
    'combat_tuck_cover',
    'combat_fall_back_regroup',
    'combat_wait_for_ally',
    'combat_sync_double_peek',
    'space_create_wide',
    'trade_follow',
    'lineup_execute',
    'refrag_swing',
  ];
  const behSummary = keyBehaviors
    .map((k) => `${k}:${m.behaviorEpisodes[k] ?? 0}(${m.behaviorTicks[k] ?? 0}t)`)
    .join(', ');
  console.log(`  Key Behaviors (ep/ticks): ${behSummary}`);
  console.log(`  Directives (ticks): ${JSON.stringify(m.directiveTicks)}`);
}

// ============================================================================
// Main Audit Runner
// ============================================================================

const tStart = performance.now();
console.log('=== PHASE 2.1 RE-VERIFICATION DEEP AI QUALITY & "ANTI-DUMB" AUDIT ===');
console.log(`TickRate=${TICK_RATE}Hz | Map=${DEFAULT_SIM_CONFIG.mapId}`);

runRegressionVerification();

console.log('\n====================================================================');
console.log('RUNNING 16 FULL BOMB DEFUSAL ROUNDS + 2 TDM MATCHES');
console.log('====================================================================');

const defusal1 = runPhase2Match({
  label: 'Defusal-A (Structured CT vs Adaptive T)',
  mode: 'bomb_defusal',
  ctPreset: 'structured',
  tPreset: 'adaptive',
  seed: 101,
  targetRounds: 8,
});
printMatchSummary(defusal1);

const defusal2 = runPhase2Match({
  label: 'Defusal-B (Strategic CT vs Mechanical T)',
  mode: 'bomb_defusal',
  ctPreset: 'strategic',
  tPreset: 'mechanical',
  seed: 202,
  targetRounds: 8,
});
printMatchSummary(defusal2);

const tdm1 = runPhase2Match({
  label: 'TDM-1 (Structured CT vs Mechanical T)',
  mode: 'tdm',
  ctPreset: 'structured',
  tPreset: 'mechanical',
  seed: 505,
  tdmScoreLimit: 30,
  tdmTimeLimitSeconds: 65,
});
printMatchSummary(tdm1);

const tdm2 = runPhase2Match({
  label: 'TDM-2 (Strategic CT vs Adaptive T)',
  mode: 'tdm',
  ctPreset: 'strategic',
  tPreset: 'adaptive',
  seed: 606,
  tdmScoreLimit: 30,
  tdmTimeLimitSeconds: 65,
});
printMatchSummary(tdm2);

// Aggregate 16 Bomb Defusal Rounds
const defMatches = [defusal1, defusal2];
const allMatches = [defusal1, defusal2, tdm1, tdm2];
const sumDef = (fn: (m: Phase2MatchMetrics) => number) => defMatches.reduce((a, m) => a + fn(m), 0);
const sumAll = (fn: (m: Phase2MatchMetrics) => number) => allMatches.reduce((a, m) => a + fn(m), 0);

const totR = sumDef((m) => m.roundsCompleted);
const totCT = sumDef((m) => m.score.CT);
const totT = sumDef((m) => m.score.T);
const totKills = sumDef((m) => m.kills.CT + m.kills.T);
const totHs = sumDef((m) => m.hsKills.CT + m.hsKills.T);
const totShots = sumDef((m) => m.shots.CT + m.shots.T);
const totHits = sumDef((m) => m.hits.CT + m.hits.T);
const totCs = sumDef((m) => m.csReadyShots.CT + m.csReadyShots.T);
const totEarly = sumDef((m) => m.earlyKillsLt5s);
const totS2S = sumDef((m) => m.spawnToSpawnKills);
const totDist = sumDef((m) => m.killDistSum) / Math.max(1, sumDef((m) => m.killDistCount));
const totPlants = sumDef((m) => m.bombPlants);
const totDefAtt = sumDef((m) => m.defuseAttempts);
const totDefSucc = sumDef((m) => m.defuseSuccesses);
const totExp = sumDef((m) => m.bombExplosions);
const totTimeouts = sumDef((m) => m.tTimeouts.length);
const totUnplantedTManAdvTO = sumDef((m) => m.unplantedTManAdvTimeouts.length);
const totStuck = sumDef((m) => m.stuckIncidents.length);
const totStuckRecTicks = sumDef((m) => m.stuckRecoveryTicks);
const totOsc = sumDef((m) => m.oscillationIncidents.length);
const totTradeD = sumDef((m) => m.tradeTotalDeaths);
const totTradeOpp = sumDef((m) => m.tradeOpportunities14m);
const totTrades = sumDef((m) => m.tradeFrags2500ms);
const totTradesOpp = sumDef((m) => m.tradeFragsFromOpp);
const totSmBloom = sumDef((m) => m.smokesBloomed);
const totSmLos = sumDef((m) => m.smokesBlockedLos);
const totSmChoke = sumDef((m) => m.smokesSealedChokeOrSite);
const totSmExt = sumDef((m) => m.smokeExtinguishes);
const totFloatSm = sumDef((m) => m.floatingSmokes.length);
const totBlindSpawnSm = sumDef((m) => m.blindOwnSpawnSmokes.length);
const totFlPop = sumDef((m) => m.flashesPopped);
const totFlEn35 = sumDef((m) => m.flashesBlindedEnemyGt35);
const totFlEn85 = sumDef((m) => m.flashesBlindedEnemyGt85);
const totFlSelf35 = sumDef((m) => m.flashesSelfGt35);
const totFlSelf12 = sumDef((m) => m.flashesSelfGt12);
const totFlTeam35 = sumDef((m) => m.flashesTeamGt35);
const totFlOverlap = sumDef((m) => m.flashesDoubleOverlap);
const totFlNear = sumDef((m) => m.flashesPoppedNearSelfLt8m);
const totFlKills = sumDef((m) => m.flashedVictimKills);
const totFlSky = sumDef((m) => m.flashSkyPopsGe2m);
const totFlSkyEn = sumDef((m) => m.flashSkyEnemyBlindGt35);
const totFlLowEn = sumDef((m) => m.flashLowEnemyBlindGt35);
const totFlSkySelf = sumDef((m) => m.flashSkySelfGt35);
const totFlLowSelf = sumDef((m) => m.flashLowSelfGt35);
const allDefFlashAlts = [...defusal1.flashPopAlts, ...defusal2.flashPopAlts];
const avgDefFlashAlt = totFlPop > 0 ? sumDef((m) => m.flashPopAltSum) / totFlPop : 0;
const totMoloIg = sumDef((m) => m.molotovsIgnited);
const totMoloEnD = sumDef((m) => m.molotovEnemyDmg);
const totMoloSelfD = sumDef((m) => m.molotovSelfDmg);
const totMoloAllyD = sumDef((m) => m.molotovAllyDmg);
const totMoloEnK = sumDef((m) => m.molotovEnemyKills);
const totMoloFfK = sumDef((m) => m.molotovFriendlyKills);
const totMoloStand = sumDef((m) => m.fireStandIncidents.length);
const totHeExp = sumDef((m) => m.heExploded);
const totHeHits = sumDef((m) => m.heEnemyHits);
const totHeDmg = sumDef((m) => m.heEnemyDmg);
const totHeFF = sumDef((m) => m.heSelfOrAllyDmg);
const totDropsD = sumDef((m) => m.dropsDeath);
const totDropsP = sumDef((m) => m.dropsVoluntaryPass);
const totPickups = sumDef((m) => m.utilityPickups);
const totAsymTicks = sumDef((m) => m.smokeAsymTicks);
const totAsymPairs = sumDef((m) => m.smokeAsymDistinctPairs);
const totAsymKills = sumDef((m) => m.smokeAsymKills);
const totCrouchSpamC = sumDef((m) => m.crouchSpamCombat.length);
const totCrouchSpamNC = sumDef((m) => m.crouchSpamNonCombat.length);
const totHoldTicks = sumDef((m) => m.holdAngleTicks);
const totWallStareTicks = sumDef((m) => m.wallStareHoldTicks);
const avgTPushMate = sumDef((m) => m.tPushNearestMateSum) / Math.max(1, sumDef((m) => m.tPushNearestMateCount));
const avgCTHoldMate = sumDef((m) => m.ctHoldNearestMateSum) / Math.max(1, sumDef((m) => m.ctHoldNearestMateCount));
const avgCTStrictHoldMate =
  sumDef((m) => m.ctStrictHoldNearestMateSum) / Math.max(1, sumDef((m) => m.ctStrictHoldNearestMateCount));
const maxDropDef = Math.max(defusal1.maxSimultaneousDroppedUtils, defusal2.maxSimultaneousDroppedUtils);
const maxDropTdm = Math.max(tdm1.maxSimultaneousDroppedUtils, tdm2.maxSimultaneousDroppedUtils);

const aggBehEp: Record<string, number> = {};
const aggBehTicks: Record<string, number> = {};
const aggDirTicks: Record<string, number> = {};
const aggStuckZone: Record<string, number> = {};
const allEndgames: EndgameEpisode[] = [];
for (const m of defMatches) {
  for (const [k, v] of Object.entries(m.behaviorEpisodes)) aggBehEp[k] = (aggBehEp[k] ?? 0) + v;
  for (const [k, v] of Object.entries(m.behaviorTicks)) aggBehTicks[k] = (aggBehTicks[k] ?? 0) + v;
  for (const [k, v] of Object.entries(m.directiveTicks)) aggDirTicks[k] = (aggDirTicks[k] ?? 0) + v;
  for (const [k, v] of Object.entries(m.stuckByZone)) aggStuckZone[k] = (aggStuckZone[k] ?? 0) + v;
  allEndgames.push(...m.endgameEpisodes);
}

const totalTicksDef = sumDef((m) => m.ticksSimulated);
const totalElapsedDefMs = sumDef((m) => m.elapsedMs);
const totalObsDefMs = sumDef((m) => m.obsMs);

console.log('\n====================================================================');
console.log(`PHASE 2.1 AGGREGATE BOMB DEFUSAL SUMMARY (${totR} ROUNDS)`);
console.log('====================================================================');
console.log(
  `  Throughput (Defusal 16R): ${totalTicksDef} ticks in ${fmt(totalElapsedDefMs / 1000, 2)}s = ${fmt((totalTicksDef / Math.max(1, totalElapsedDefMs)) * 1000, 0)} tps (obs=${pct(totalObsDefMs, totalElapsedDefMs)} CPU)`,
);
console.log(`  Win Split: CT ${totCT} (${pct(totCT, totR)}) vs T ${totT} (${pct(totT, totR)})`);
console.log(`  Combat: kills=${totKills}, HS%=${pct(totHs, totKills)}, avgDist=${fmt(totDist, 1)}m, acc=${pct(totHits, totShots)}, CS=${pct(totCs, totShots)}`);
console.log(`  Pacing: early(<5s)=${totEarly}/${totKills} (${pct(totEarly, totKills)}), spawn2spawn=${totS2S}/${totKills} (${pct(totS2S, totKills)})`);
console.log(
  `  Objectives: plants=${totPlants}/${totR} (${pct(totPlants, totR)}), defuseAtt=${totDefAtt}/${totPlants}, defuseSucc=${totDefSucc}/${totPlants}, explosions=${totExp}, T-timeouts=${totTimeouts}, UNPLANTED_T_MAN_ADV_TIMEOUTS=${totUnplantedTManAdvTO}`,
);
console.log(
  `  Stuck (<0.5m/2.5s): ${totStuck} (${JSON.stringify(aggStuckZone)}) | stuck_recovery=${totStuckRecTicks}t | Oscillations=${totOsc}`,
);
console.log(`  Smoke-Exit Asymmetry: ticks=${totAsymTicks}, distinctPairs=${totAsymPairs}, kills=${totAsymKills}`);
console.log(
  `  Trade-Frag (<=2.5s): overall=${totTrades}/${totTradeD} (${pct(totTrades, totTradeD)}), opp(<=14m)=${totTradesOpp}/${totTradeOpp} (${pct(totTradesOpp, totTradeOpp)})`,
);
console.log(
  `  Smokes: bloomed=${totSmBloom}, blockedLOS=${totSmLos} (${pct(totSmLos, totSmBloom)}), choke/site=${totSmChoke}, extinguished=${totSmExt} | FLOATING(>gY+1.15)=${totFloatSm} (all4=${sumAll((m) => m.floatingSmokes.length)}) | BLIND_OWN_SPAWN=${totBlindSpawnSm} (all4=${sumAll((m) => m.blindOwnSpawnSmokes.length)})`,
);
console.log(
  `  Flashes: popped=${totFlPop}, enemy(>0.35)=${totFlEn35} (${pct(totFlEn35, totFlPop)}), fullWhite=${totFlEn85}, self(>0.35)=${totFlSelf35} (${pct(totFlSelf35, totFlPop)}) [>0.12=${totFlSelf12}], team(>0.35)=${totFlTeam35} (${pct(totFlTeam35, totFlPop)}), nearSelf=${totFlNear}, doubleOverlap=${totFlOverlap}, flashKills=${totFlKills}`,
);
console.log(
  `  Sky Pop-Flash Altitude (Defusal): avg=${fmt(avgDefFlashAlt, 2)}m, p50=${fmt(percentile(allDefFlashAlts, 0.5), 2)}m, p90=${fmt(percentile(allDefFlashAlts, 0.9), 2)}m, midAir(>=2.0m)=${totFlSky}/${totFlPop} (${pct(totFlSky, totFlPop)}) | skyEnemyBlind=${pct(totFlSkyEn, totFlSky)} vs lowEnemyBlind=${pct(totFlLowEn, totFlPop - totFlSky)} | skySelf=${pct(totFlSkySelf, totFlSky)} vs lowSelf=${pct(totFlLowSelf, totFlPop - totFlSky)}`,
);
console.log(
  `  Molotovs: ignited=${totMoloIg}, enemyDmg=${fmt(totMoloEnD, 0)}(kills=${totMoloEnK}), SELFdmg=${fmt(totMoloSelfD, 0)}, ALLYdmg=${fmt(totMoloAllyD, 0)}(ffKills=${totMoloFfK}), stoodInFire>0.75s=${totMoloStand} (all4=${sumAll((m) => m.fireStandIncidents.length)})`,
);
console.log(
  `  HE: exploded=${totHeExp}, enemyHits=${totHeHits}, enemyDmg=${fmt(totHeDmg, 0)} (avg=${fmt(totHeExp > 0 ? totHeDmg / totHeExp : 0, 1)}/HE), self/allyDmg=${fmt(totHeFF, 0)}`,
);
console.log(
  `  Drops/Pickups: deathDrops=${totDropsD}, voluntaryPass=${totDropsP}, pickups=${totPickups} | maxSimultaneousDropped: Defusal=${maxDropDef}, TDM=${maxDropTdm} | corpseNonZeroInv(all4)=${sumAll((m) => m.corpseNonZeroInvViolations)}`,
);
console.log(
  `  Micro Audits (Defusal): crouchSpamCombat=${totCrouchSpamC} (all4=${sumAll((m) => m.crouchSpamCombat.length)}, nonCombatDef=${totCrouchSpamNC}) | wallStareHold=${totWallStareTicks}/${totHoldTicks} (${pct(totWallStareTicks, totHoldTicks)}, all4=${pct(sumAll((m) => m.wallStareHoldTicks), sumAll((m) => m.holdAngleTicks))})`,
);
console.log(
  `  Buddy-Pack Cohesion (Defusal): T_push_avgNearest=${fmt(avgTPushMate, 2)}m | CT_hold_avgNearest=${fmt(avgCTHoldMate, 2)}m (strictHold=${fmt(avgCTStrictHoldMate, 2)}m)`,
);
const egWins = allEndgames.filter((e) => e.advWon).length;
const egLocks = allEndgames.filter((e) => e.lockCrossfireFired).length;
const egColls = allEndgames.filter((e) => e.syncCollapseFired).length;
const egClkOwners = allEndgames.filter((e) => e.everOwnedClock);
const egClkProto = egClkOwners.filter((e) => e.lockCrossfireFired || e.syncCollapseFired).length;
const egIllegalLock = allEndgames.filter((e) => e.illegalLockCrossfire).length;
const egFeeds = allEndgames.reduce((s, e) => s + e.isolated1v1Feeds, 0);
console.log(
  `  Endgames (2v1/3v1): total=${allEndgames.length}, advWin=${egWins}/${allEndgames.length} (${pct(egWins, allEndgames.length)}), LockCrossfire=${egLocks}, Sync_Collapse=${egColls}, clockOwnerProto=${egClkProto}/${egClkOwners.length} (${pct(egClkProto, egClkOwners.length)}), illegalLock=${egIllegalLock}, isolated1v1Feeds=${egFeeds}`,
);
console.log(`  Top Behaviors (by ticks):`);
const sortedBeh = Object.entries(aggBehTicks).sort((a, b) => b[1] - a[1]);
for (const [k, v] of sortedBeh.slice(0, 24)) {
  console.log(`    ${k.padEnd(28)}: ${String(v).padStart(7)} ticks | ${String(aggBehEp[k] ?? 0).padStart(5)} episodes`);
}
console.log(`  All Directives (ticks): ${JSON.stringify(aggDirTicks)}`);
console.log(
  `  Integrity totals: softLeak=${sumDef((m) => m.ctUnseenDroppedBombSoftLeakTicks)}, aliveCountsMismatch(all4)=${sumAll((m) => m.aliveCountsMismatchTicks)}, corpseNonZeroInv(all4)=${sumAll((m) => m.corpseNonZeroInvViolations)}`,
);

const elapsed = (performance.now() - tStart) / 1000;
console.log(`\n=== PHASE 2.1 RE-VERIFICATION AUDIT COMPLETE in ${elapsed.toFixed(2)}s ===`);
