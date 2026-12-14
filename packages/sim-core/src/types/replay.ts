import type { SimConfig } from './common.js';
import type { AgentAction } from './action.js';
import type { DecisionTrace, TeamProfile } from './ai.js';

export interface ReplayTickFrame {
  tick: number;
  actions: Record<number, AgentAction>;
}

export interface ReplayCheckpoint {
  tick: number;
  stateHash: string;
}

export interface ReplayTraceFrame {
  tick: number;
  traces: Record<number, DecisionTrace>;
}

export interface ReplayLog {
  version: '1.0';
  createdAtSimTick: number;
  config: SimConfig;
  profiles?: {
    CT?: TeamProfile;
    T?: TeamProfile;
  };
  frames: ReplayTickFrame[];
  checkpoints: ReplayCheckpoint[];
  traces?: ReplayTraceFrame[];
}
