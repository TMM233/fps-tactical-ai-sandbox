import os from 'node:os';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import {
  runHeadlessMatch,
  type HeadlessMatchOptions,
  type HeadlessMatchSummary,
} from './runMatch.js';
import type { BenchParentMessage, BenchWorkerMessage } from './benchWorker.js';

interface ParallelBenchResult {
  workerCount: number;
  totalTicks: number;
  steadyWallMs: number;
  endToEndWallMs: number;
  aggregateTicksPerSecond: number;
  aggregateRealtimeMultiplier: number;
  endToEndTicksPerSecond: number;
  endToEndRealtimeMultiplier: number;
  avgWorkerTicksPerSecond: number;
  summaries: HeadlessMatchSummary[];
}

function fmtNum(n: number, decimals = 1): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

async function runMultiWorkerBenchmark(
  workerCount: number,
  ticksPerWorker: number,
): Promise<ParallelBenchResult> {
  const isTsRuntime = import.meta.url.endsWith('.ts');
  const workerUrl = new URL(
    isTsRuntime ? './benchWorker.ts' : './benchWorker.js',
    import.meta.url,
  );

  const endToEndStartNs = process.hrtime.bigint();
  const workers: Worker[] = [];
  const readyPromises: Promise<void>[] = [];
  const donePromises: Promise<HeadlessMatchSummary>[] = [];

  for (let i = 0; i < workerCount; i++) {
    const workerOptions: WorkerOptions = {
      workerData: { workerId: i },
      ...(isTsRuntime ? { execArgv: ['--import', 'tsx'] } : {}),
    };
    const worker = new Worker(workerUrl, workerOptions);
    workers.push(worker);

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let resolveDone!: (summary: HeadlessMatchSummary) => void;
    let rejectDone!: (err: Error) => void;

    readyPromises.push(
      new Promise<void>((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      }),
    );
    donePromises.push(
      new Promise<HeadlessMatchSummary>((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      }),
    );

    worker.on('message', (msg: BenchWorkerMessage) => {
      if (msg.type === 'ready') {
        resolveReady();
      } else if (msg.type === 'done') {
        resolveDone(msg.summary);
      } else if (msg.type === 'error') {
        const err = new Error(`Worker #${msg.workerId} failed: ${msg.message}`);
        rejectReady(err);
        rejectDone(err);
      }
    });

    worker.on('error', (err) => {
      rejectReady(err);
      rejectDone(err);
    });

    worker.on('exit', (code) => {
      if (code !== 0) {
        const err = new Error(`Worker #${i} exited unexpectedly with code ${code}`);
        rejectReady(err);
        rejectDone(err);
      }
    });
  }

  try {
    // Wait for all workers to finish module load before synchronized start
    await Promise.all(readyPromises);

    const steadyStartNs = process.hrtime.bigint();
    for (let i = 0; i < workers.length; i++) {
      const options: HeadlessMatchOptions = {
        seed: 20261213 + i * 101,
        mode: 'bomb_defusal',
        teamSize: 5,
        maxTicks: ticksPerWorker,
        maxRounds: 24,
        ctPreset: 'structured',
        tPreset: 'adaptive',
        recordReplay: false,
        useBots: true,
      };
      const startMsg: BenchParentMessage = { type: 'start', options };
      workers[i]!.postMessage(startMsg);
    }

    const summaries = await Promise.all(donePromises);
    const endNs = process.hrtime.bigint();

    const steadyWallMs = Number(endNs - steadyStartNs) / 1e6;
    const endToEndWallMs = Number(endNs - endToEndStartNs) / 1e6;

    const totalTicks = summaries.reduce((acc, s) => acc + s.ticksSimulated, 0);
    const tickRate = summaries[0]?.tickRate ?? 64;
    const aggregateTicksPerSecond = steadyWallMs > 0 ? (totalTicks / steadyWallMs) * 1000 : 0;
    const aggregateRealtimeMultiplier = aggregateTicksPerSecond / tickRate;
    const endToEndTicksPerSecond = endToEndWallMs > 0 ? (totalTicks / endToEndWallMs) * 1000 : 0;
    const endToEndRealtimeMultiplier = endToEndTicksPerSecond / tickRate;
    const avgWorkerTicksPerSecond =
      summaries.reduce((acc, s) => acc + s.ticksPerSecond, 0) / Math.max(1, summaries.length);

    return {
      workerCount,
      totalTicks,
      steadyWallMs,
      endToEndWallMs,
      aggregateTicksPerSecond,
      aggregateRealtimeMultiplier,
      endToEndTicksPerSecond,
      endToEndRealtimeMultiplier,
      avgWorkerTicksPerSecond,
      summaries,
    };
  } finally {
    await Promise.allSettled(workers.map((w) => w.terminate()));
  }
}

function printSummaryLine(label: string, s: HeadlessMatchSummary): void {
  console.log(`\n[${label}]`);
  console.log(
    `  Ticks: ${fmtInt(s.ticksSimulated)} (${fmtNum(s.simSeconds, 1)}s @ ${s.tickRate}Hz) | Wall: ${fmtNum(s.elapsedMs, 2)} ms`,
  );
  console.log(
    `  Throughput: ${fmtNum(s.ticksPerSecond, 1)} ticks/s | Realtime Multiplier: ${fmtNum(s.realtimeMultiplier, 2)}x`,
  );
  console.log(
    `  Match: ${s.mode} ${s.teamSize}v${s.teamSize} (${s.useBots ? `${s.ctPreset} vs ${s.tPreset}` : 'engine-only'}) | Score CT ${s.score.CT} - ${s.score.T} T | Kills: ${s.totalKills} (CT ${s.ctKills}, T ${s.tKills})`,
  );
  if (s.useBots) {
    console.log(
      `  Events: Plants=${s.bombPlants}, Defuses=${s.bombDefuses}, Explosions=${s.bombExplosions}, Smokes=${s.smokesThrown}, Flashes=${s.flashesThrown} | FinalHash=${s.finalStateHash}`,
    );
  } else {
    console.log(`  FinalHash=${s.finalStateHash}`);
  }
}

async function main(): Promise<void> {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ?? 'Unknown CPU';
  const workerCount = Math.min(4, Math.max(1, cpus.length));

  console.log('========================================================================');
  console.log(' FPS AI SANDBOX — HEADLESS THROUGHPUT BENCHMARK');
  console.log('========================================================================');
  console.log(`Host: ${cpuModel} (${cpus.length} logical cores) | Node ${process.version}`);
  console.log('Warming up V8 JIT (128 ticks 5v5)...');

  runHeadlessMatch({
    seed: 99991,
    mode: 'bomb_defusal',
    teamSize: 5,
    maxTicks: 128,
    ctPreset: 'structured',
    tPreset: 'adaptive',
    recordReplay: false,
    useBots: true,
  });

  // Benchmark 1: Single-core 5v5 bomb_defusal (Engine + V0 Bots)
  const b1 = runHeadlessMatch({
    seed: 20261213,
    mode: 'bomb_defusal',
    teamSize: 5,
    maxTicks: 3200,
    maxRounds: 24,
    ctPreset: 'structured',
    tPreset: 'adaptive',
    recordReplay: false,
    useBots: true,
  });
  printSummaryLine('1. Single-Core 5v5 bomb_defusal (Engine + V0 Bots)', b1);

  // Benchmark 2: Single-core 5v5 tdm (Engine + V0 Bots)
  const b2 = runHeadlessMatch({
    seed: 20261214,
    mode: 'tdm',
    teamSize: 5,
    maxTicks: 3200,
    tdmScoreLimit: 500,
    tdmTimeLimitSeconds: 600,
    ctPreset: 'structured',
    tPreset: 'adaptive',
    recordReplay: false,
    useBots: true,
  });
  printSummaryLine('2. Single-Core 5v5 tdm (Engine + V0 Bots)', b2);

  // Benchmark 3: Single-core Engine-only (no Bot AI overhead)
  const b3 = runHeadlessMatch({
    seed: 20261215,
    mode: 'bomb_defusal',
    teamSize: 5,
    maxTicks: 6400,
    maxRounds: 24,
    recordReplay: false,
    useBots: false,
  });
  printSummaryLine('3. Single-Core 5v5 Engine-Only (No Bot AI / Obs Overhead)', b3);

  const engineMsPerTick = b3.elapsedMs / b3.ticksSimulated;
  const fullMsPerTick = b1.elapsedMs / b1.ticksSimulated;
  const aiObsMsPerTick = Math.max(0, fullMsPerTick - engineMsPerTick);
  const engineSharePct = fullMsPerTick > 0 ? (engineMsPerTick / fullMsPerTick) * 100 : 0;
  const aiObsSharePct = Math.max(0, 100 - engineSharePct);
  console.log(
    `  Cost Split (5v5 bomb_defusal): Engine=${fmtNum(engineMsPerTick, 4)} ms/tick (${fmtNum(engineSharePct, 1)}%) | Obs+V0-Bots=${fmtNum(aiObsMsPerTick, 4)} ms/tick (${fmtNum(aiObsSharePct, 1)}%)`,
  );

  // Benchmark 4: Multi-worker parallel 5v5 bomb_defusal (Engine + V0 Bots)
  const ticksPerWorker = 3200;
  const b4 = await runMultiWorkerBenchmark(workerCount, ticksPerWorker);
  const parallelSpeedup =
    b1.ticksPerSecond > 0 ? b4.aggregateTicksPerSecond / b1.ticksPerSecond : 0;
  const aggKills = b4.summaries.reduce((a, s) => a + s.totalKills, 0);
  const aggPlants = b4.summaries.reduce((a, s) => a + s.bombPlants, 0);
  const aggDefuses = b4.summaries.reduce((a, s) => a + s.bombDefuses, 0);
  const aggExplosions = b4.summaries.reduce((a, s) => a + s.bombExplosions, 0);
  const aggSmokes = b4.summaries.reduce((a, s) => a + s.smokesThrown, 0);
  const aggFlashes = b4.summaries.reduce((a, s) => a + s.flashesThrown, 0);

  console.log(
    `\n[4. Multi-Worker Parallel (${b4.workerCount}x Workers) 5v5 bomb_defusal (Engine + V0 Bots)]`,
  );
  console.log(
    `  Total Ticks: ${fmtInt(b4.totalTicks)} (${b4.workerCount} x ${fmtInt(ticksPerWorker)}) | Steady Wall: ${fmtNum(b4.steadyWallMs, 2)} ms | End-to-End (incl. worker boot): ${fmtNum(b4.endToEndWallMs, 2)} ms`,
  );
  console.log(
    `  Steady Aggregate: ${fmtNum(b4.aggregateTicksPerSecond, 1)} ticks/s | Realtime Multiplier: ${fmtNum(b4.aggregateRealtimeMultiplier, 2)}x (${fmtNum(parallelSpeedup, 2)}x vs 1-core)`,
  );
  console.log(
    `  End-to-End Aggregate: ${fmtNum(b4.endToEndTicksPerSecond, 1)} ticks/s | Realtime Multiplier: ${fmtNum(b4.endToEndRealtimeMultiplier, 2)}x | Avg/Worker: ${fmtNum(b4.avgWorkerTicksPerSecond, 1)} ticks/s`,
  );
  console.log(
    `  Aggregate Events: Kills=${aggKills}, Plants=${aggPlants}, Defuses=${aggDefuses}, Explosions=${aggExplosions}, Smokes=${aggSmokes}, Flashes=${aggFlashes}`,
  );
  console.log('========================================================================');
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
