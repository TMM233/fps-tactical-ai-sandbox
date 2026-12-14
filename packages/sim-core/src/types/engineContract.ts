import type { ObservationAccessMode, SimConfig, Team } from './common.js';
import type { AgentAction } from './action.js';
import type { MapBackend, MapMetadata } from './map.js';
import type {
  GodStructuredObservation,
  MultimodalNonIntrusiveObservation,
  SpatialAudioStimulus,
  TeamStructuredObservation,
} from './observation.js';
import type { DecisionTrace, TeamProfile } from './ai.js';
import type { ReplayLog } from './replay.js';
import type { WorldState } from './world.js';

export interface StepResult {
  tick: number;
  simTime: number;
  stateHash?: string;
  audioStimuli: SpatialAudioStimulus[];
}

export interface ISimulationEngine {
  readonly config: SimConfig;
  readonly map: MapBackend;
  readonly mapMeta: MapMetadata;
  reset(seed?: number, overrideConfig?: Partial<SimConfig>): void;
  step(
    actions: Record<number, Partial<AgentAction>>,
    traces?: Record<number, DecisionTrace>,
  ): StepResult;
  getWorldState(): WorldState;
  computeStateHash(): string;
  getGodObservation(traces?: Record<number, DecisionTrace>): GodStructuredObservation;
  getTeamStructuredObservation(agentId: number): TeamStructuredObservation;
  createMultimodalObservationShell(
    agentId: number,
    width: number,
    height: number,
    rgbFrame: Uint8ClampedArray | null,
    audioStereoPcm: Float32Array | null,
    sampleRate: number,
  ): MultimodalNonIntrusiveObservation;
  getAudioStimuliForTick(tick?: number): SpatialAudioStimulus[];
  exportReplay(profiles?: { CT?: TeamProfile; T?: TeamProfile }): ReplayLog;
  getAgentIds(team?: Team): number[];
  getSupportedAccessModes(): ObservationAccessMode[];
}
