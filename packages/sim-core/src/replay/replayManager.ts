import type { AgentAction } from '../types/action.js';
import type { DecisionTrace, TeamProfile } from '../types/ai.js';
import { DEFAULT_SIM_CONFIG } from '../types/common.js';
import type { SimConfig } from '../types/common.js';
import type { ISimulationEngine, StepResult } from '../types/engineContract.js';
import type {
  ReplayCheckpoint,
  ReplayLog,
  ReplayTickFrame,
  ReplayTraceFrame,
} from '../types/replay.js';
import { cloneVec3 } from '../math/vec.js';

function cloneActionsRecord(
  actions: Readonly<Record<number, AgentAction>>,
): Record<number, AgentAction> {
  const out: Record<number, AgentAction> = {};
  const keys = Object.keys(actions);
  for (let i = 0; i < keys.length; i++) {
    const id = Number(keys[i]);
    const act = actions[id];
    if (act) {
      out[id] = { ...act };
    }
  }
  return out;
}

function cloneTracesRecord(
  traces: Readonly<Record<number, DecisionTrace>>,
): Record<number, DecisionTrace> {
  const out: Record<number, DecisionTrace> = {};
  const keys = Object.keys(traces);
  for (let i = 0; i < keys.length; i++) {
    const id = Number(keys[i]);
    const tr = traces[id];
    if (tr) {
      const copy: DecisionTrace = {
        ...tr,
        targetPos: tr.targetPos ? cloneVec3(tr.targetPos) : null,
      };
      if (tr.beliefSnapshot) {
        copy.beliefSnapshot = tr.beliefSnapshot.map((b) => ({
          ...b,
          pos: cloneVec3(b.pos),
        }));
      }
      out[id] = copy;
    }
  }
  return out;
}

function cloneTeamProfile(profile: TeamProfile): TeamProfile {
  return {
    ...profile,
    decision: { ...profile.decision },
    team: { ...profile.team },
    individual: { ...profile.individual },
  };
}

/**
 * Instance-scoped deterministic tick-action & state-hash replay recorder.
 * Holds zero module-level mutable state.
 */
export class ReplayRecorder {
  private config: SimConfig;
  private frames: ReplayTickFrame[] = [];
  private checkpoints: ReplayCheckpoint[] = [];
  private traces: ReplayTraceFrame[] = [];
  private lastTick = 0;

  constructor(config?: SimConfig) {
    this.config = config ? { ...config } : { ...DEFAULT_SIM_CONFIG };
  }

  reset(config: SimConfig): void {
    this.config = { ...config };
    this.frames = [];
    this.checkpoints = [];
    this.traces = [];
    this.lastTick = 0;
  }

  recordTick(
    tick: number,
    actions: Readonly<Record<number, AgentAction>>,
    traces?: Readonly<Record<number, DecisionTrace>>,
  ): void {
    this.lastTick = tick;
    this.frames.push({
      tick,
      actions: cloneActionsRecord(actions),
    });

    if (traces && Object.keys(traces).length > 0) {
      this.traces.push({
        tick,
        traces: cloneTracesRecord(traces),
      });
    }
  }

  recordCheckpoint(tick: number, stateHash: string): void {
    this.checkpoints.push({ tick, stateHash });
  }

  exportReplay(profiles?: { CT?: TeamProfile; T?: TeamProfile }): ReplayLog {
    const replay: ReplayLog = {
      version: '1.0',
      createdAtSimTick: this.lastTick,
      config: { ...this.config },
      frames: this.frames.map((f) => ({
        tick: f.tick,
        actions: cloneActionsRecord(f.actions),
      })),
      checkpoints: this.checkpoints.map((c) => ({ ...c })),
    };

    if (profiles && (profiles.CT || profiles.T)) {
      replay.profiles = {};
      if (profiles.CT) {
        replay.profiles.CT = cloneTeamProfile(profiles.CT);
      }
      if (profiles.T) {
        replay.profiles.T = cloneTeamProfile(profiles.T);
      }
    }

    if (this.traces.length > 0) {
      replay.traces = this.traces.map((tf) => ({
        tick: tf.tick,
        traces: cloneTracesRecord(tf.traces),
      }));
    }

    return replay;
  }
}

export interface ReplayCheckpointMismatch {
  tick: number;
  expectedHash: string;
  actualHash: string;
}

export interface ReplayVerificationResult {
  valid: boolean;
  totalTicks: number;
  checkpointsChecked: number;
  mismatches: ReplayCheckpointMismatch[];
  finalHash: string;
}

/**
 * Replays every recorded tick action frame into a brand-new simulation engine
 * and asserts that every single `ReplayCheckpoint.stateHash` matches identically.
 */
export function verifyReplayDeterminism(
  replay: ReplayLog,
  createEngine: (config: SimConfig) => ISimulationEngine,
): ReplayVerificationResult {
  const engine = createEngine({
    ...replay.config,
    recordReplay: false,
  });

  const expectedByTick = new Map<number, string>();
  for (let i = 0; i < replay.checkpoints.length; i++) {
    const cp = replay.checkpoints[i]!;
    expectedByTick.set(cp.tick, cp.stateHash);
  }

  const visitedCheckpoints = new Set<number>();
  const mismatches: ReplayCheckpointMismatch[] = [];

  const checkTick = (tick: number): void => {
    const expected = expectedByTick.get(tick);
    if (expected === undefined) return;
    visitedCheckpoints.add(tick);
    const actual = engine.computeStateHash();
    if (actual !== expected) {
      mismatches.push({ tick, expectedHash: expected, actualHash: actual });
    }
  };

  // Verify tick-0 checkpoint if recorded
  checkTick(0);

  for (let i = 0; i < replay.frames.length; i++) {
    const frame = replay.frames[i]!;
    engine.step(frame.actions);
    checkTick(frame.tick);
  }

  // Flag any expected checkpoint tick that was never reached during replay
  for (const [tick, expected] of expectedByTick.entries()) {
    if (!visitedCheckpoints.has(tick)) {
      mismatches.push({
        tick,
        expectedHash: expected,
        actualHash: '<missing_tick>',
      });
    }
  }

  return {
    valid: mismatches.length === 0 && visitedCheckpoints.size === expectedByTick.size,
    totalTicks: replay.frames.length,
    checkpointsChecked: visitedCheckpoints.size,
    mismatches,
    finalHash: engine.computeStateHash(),
  };
}

/**
 * Deterministic tick-by-tick replay playback controller wrapping an `ISimulationEngine`.
 */
export class ReplayPlayer {
  private readonly replay: ReplayLog;
  private readonly engine: ISimulationEngine;
  private readonly traceByTick = new Map<number, Record<number, DecisionTrace>>();
  private frameIndex = 0;

  constructor(replay: ReplayLog, createEngine: (config: SimConfig) => ISimulationEngine) {
    this.replay = replay;
    this.engine = createEngine({ ...replay.config, recordReplay: false });
    if (replay.traces) {
      for (let i = 0; i < replay.traces.length; i++) {
        const tf = replay.traces[i]!;
        this.traceByTick.set(tf.tick, tf.traces);
      }
    }
  }

  getEngine(): ISimulationEngine {
    return this.engine;
  }

  isFinished(): boolean {
    return this.frameIndex >= this.replay.frames.length;
  }

  getProgress(): { currentTick: number; totalTicks: number } {
    return {
      currentTick: this.frameIndex,
      totalTicks: this.replay.frames.length,
    };
  }

  getCurrentTraces(): Record<number, DecisionTrace> {
    const tick = this.engine.getWorldState().tick;
    const tr = this.traceByTick.get(tick);
    return tr ? cloneTracesRecord(tr) : {};
  }

  restart(): void {
    this.frameIndex = 0;
    this.engine.reset(this.replay.config.seed, { ...this.replay.config, recordReplay: false });
  }

  stepNext(): StepResult | null {
    if (this.frameIndex >= this.replay.frames.length) {
      return null;
    }
    const frame = this.replay.frames[this.frameIndex]!;
    this.frameIndex += 1;
    const traces = this.traceByTick.get(frame.tick);
    return this.engine.step(frame.actions, traces);
  }
}
