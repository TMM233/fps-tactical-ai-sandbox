import {
  ReplayPlayer,
  SimulationEngine,
  verifyReplayDeterminism,
  type GameMode,
} from '@sandbox/sim-core';
import { runHeadlessMatch } from './runMatch.js';

interface DeterminismScenario {
  name: string;
  mode: GameMode;
  seed: number;
  maxTicks: number;
}

const SCENARIOS: readonly DeterminismScenario[] = [
  {
    name: '5v5 bomb_defusal (structured vs adaptive, 20s)',
    mode: 'bomb_defusal',
    seed: 20261213,
    maxTicks: 1280,
  },
  {
    name: '5v5 tdm (structured vs adaptive, 10s)',
    mode: 'tdm',
    seed: 20261214,
    maxTicks: 640,
  },
];

function verifyScenario(scenario: DeterminismScenario): boolean {
  console.log(`\n[Verify] ${scenario.name}`);

  // 1. Run primary match with full replay recording
  const run1 = runHeadlessMatch({
    seed: scenario.seed,
    mode: scenario.mode,
    teamSize: 5,
    maxTicks: scenario.maxTicks,
    ctPreset: 'structured',
    tPreset: 'adaptive',
    recordReplay: true,
    includeReplay: true,
    replayHashInterval: 64,
    useBots: true,
  });

  if (!run1.replay) {
    console.error('  FAIL: ReplayLog was not exported from primary run.');
    return false;
  }

  // 2. Verify tick-action replay determinism via verifyReplayDeterminism()
  const replayVerif = verifyReplayDeterminism(
    run1.replay,
    (cfg) => new SimulationEngine(cfg),
  );

  // 3. Re-run exact same seed + profiles from scratch (full Engine + BotMatchOrchestrator)
  const run2 = runHeadlessMatch({
    seed: scenario.seed,
    mode: scenario.mode,
    teamSize: 5,
    maxTicks: scenario.maxTicks,
    ctPreset: 'structured',
    tPreset: 'adaptive',
    recordReplay: false,
    includeReplay: false,
    replayHashInterval: 64,
    useBots: true,
  });

  // 4. Verify ReplayPlayer step-by-step playback produces identical final stateHash
  const player = new ReplayPlayer(run1.replay, (cfg) => new SimulationEngine(cfg));
  while (!player.isFinished()) {
    player.stepNext();
  }
  const playerFinalHash = player.getEngine().computeStateHash();

  const failures: string[] = [];
  if (!replayVerif.valid) {
    failures.push(`verifyReplayDeterminism returned valid=false`);
  }
  if (replayVerif.mismatches.length > 0) {
    failures.push(
      `replay mismatches (${replayVerif.mismatches.length}): ${JSON.stringify(replayVerif.mismatches.slice(0, 3))}`,
    );
  }
  if (replayVerif.checkpointsChecked === 0) {
    failures.push(`expected checkpointsChecked > 0, got 0`);
  }
  if (replayVerif.finalHash !== run1.finalStateHash) {
    failures.push(
      `replay finalHash (${replayVerif.finalHash}) !== run1 finalStateHash (${run1.finalStateHash})`,
    );
  }
  if (run2.ticksSimulated !== run1.ticksSimulated) {
    failures.push(
      `scratch re-run ticks (${run2.ticksSimulated}) !== run1 ticks (${run1.ticksSimulated})`,
    );
  }
  if (run2.finalStateHash !== run1.finalStateHash) {
    failures.push(
      `scratch re-run finalStateHash (${run2.finalStateHash}) !== run1 finalStateHash (${run1.finalStateHash})`,
    );
  }
  if (run2.score.CT !== run1.score.CT || run2.score.T !== run1.score.T) {
    failures.push(
      `scratch re-run score (${run2.score.CT}-${run2.score.T}) !== run1 score (${run1.score.CT}-${run1.score.T})`,
    );
  }
  if (run2.totalKills !== run1.totalKills) {
    failures.push(
      `scratch re-run kills (${run2.totalKills}) !== run1 kills (${run1.totalKills})`,
    );
  }
  if (playerFinalHash !== run1.finalStateHash) {
    failures.push(
      `ReplayPlayer finalHash (${playerFinalHash}) !== run1 finalStateHash (${run1.finalStateHash})`,
    );
  }

  console.log(
    `  Ticks=${run1.ticksSimulated} | Score CT ${run1.score.CT}-${run1.score.T} T | Kills=${run1.totalKills} | Plants=${run1.bombPlants} | Smokes=${run1.smokesThrown} | Flashes=${run1.flashesThrown}`,
  );
  console.log(
    `  ReplayCheckpoints=${replayVerif.checkpointsChecked} | Mismatches=${replayVerif.mismatches.length} | Run1Hash=${run1.finalStateHash} | ReplayHash=${replayVerif.finalHash} | ScratchRun2Hash=${run2.finalStateHash} | PlayerHash=${playerFinalHash}`,
  );

  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`  FAIL: ${f}`);
    }
    return false;
  }

  console.log('  PASS: 100% deterministic across ReplayLog, ReplayPlayer, and fresh seed re-run.');
  return true;
}

function main(): void {
  console.log('========================================================================');
  console.log(' FPS AI SANDBOX — REPLAY & SIMULATION DETERMINISM VERIFICATION');
  console.log('========================================================================');

  let allPassed = true;
  for (const scenario of SCENARIOS) {
    const ok = verifyScenario(scenario);
    if (!ok) allPassed = false;
  }

  console.log('\n========================================================================');
  if (!allPassed) {
    console.error('RESULT: DETERMINISM VERIFICATION FAILED');
    process.exit(1);
  }
  console.log('RESULT: ALL DETERMINISM CHECKS PASSED (0 MISMATCHES)');
  console.log('========================================================================');
}

main();
