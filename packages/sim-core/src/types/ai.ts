import type { Team, UtilityId, Vec3, ZoneId } from './common.js';
import type { AgentAction } from './action.js';
import type { MapMetadata } from './map.js';
import type { TeamStructuredObservation } from './observation.js';

export type AIStylePresetId =
  | 'random'
  | 'casual'
  | 'skilled'
  | 'mechanical'
  | 'strategic'
  | 'structured'
  | 'adaptive';

export interface TeamProfile {
  name: string;
  presetId: AIStylePresetId;
  side: Team;
  decision: {
    flexibility: number; // 0..1 plan switch propensity
    randomness: number; // 0..1 behavioral stochasticity
    memoryDecaySeconds: number;
    planningIntervalMs: number;
  };
  team: {
    coordination: number; // 0..1 team synchronization
    informationSharing: number; // 0..1 report sharing probability
    communicationDelayMs: number;
    roleStability: number; // 0..1
  };
  individual: {
    navigationSkill: number; // 0..1
    aimSkill: number; // 0..1
    reactionDelayMs: number;
    decisionErrorRate: number; // 0..1
  };
}

export type TacticalRole =
  | 'entry'
  | 'support'
  | 'lurk'
  | 'anchor_a'
  | 'anchor_b'
  | 'mid_control'
  | 'rotator'
  | 'carrier'
  | 'defuser'
  | 'skirmisher';

export interface TeamEvent {
  tick: number;
  simTime: number;
  agentId: number;
  kind:
    | 'enemy_spotted'
    | 'sound_heard'
    | 'ally_died'
    | 'bomb_spotted'
    | 'bomb_planted'
    | 'zone_cleared'
    | 'flash_callout'
    | 'utility_spent'
    | 'backup_requested'
    | 'utility_drop_requested';
  pos?: Vec3;
  zoneId?: ZoneId;
  targetId?: number;
  utilityKind?: UtilityId;
  estimatedPopTick?: number;
  reason?: string;
  confidence: number;
}

export interface UtilityReservation {
  utility: UtilityId;
  assignedAgentId: number | null;
  purpose: string;
  targetZone: ZoneId;
  lineupId?: string;
  fulfilled: boolean;
}

export interface FlashCallout {
  id: number;
  throwerId: number;
  team: Team;
  estimatedPopPos: Vec3;
  thrownAtTick: number;
  estimatedPopTick: number;
  availableAtTick: number;
}

export interface TeamAssessment {
  tick: number;
  aliveAllies: number;
  estimatedAliveEnemies: number;
  zoneThreat: Partial<Record<ZoneId, number>>;
  primaryThreatZone: ZoneId | null;
  bombStatusSummary: string;
  timePressure: number; // 0..1
}

export interface TeamPlan {
  id: string;
  name: string;
  targetSite: 'A' | 'B' | null;
  objectiveSummary: string;
  selectedAtTick: number;
  reason: string;
  replanCount: number;
  reservations?: UtilityReservation[];
  executeSyncReady?: boolean;
  activeFlashCallouts?: FlashCallout[];
}

export type TacticalDirective =
  | 'default_probe'
  | 'methodical_clear'
  | 'contact_explode'
  | 'space_create_wide'
  | 'trade_follow'
  | 'lineup_execute'
  | 'defensive_plug_choke'
  | 'post_plant_seal'
  | 'regroup_at_anchor'
  | 'hold_and_bait';

export interface RoleAssignment {
  agentId: number;
  role: TacticalRole;
  targetZone: ZoneId;
  targetPos: Vec3;
  /** Optional tactical look/watch anchor (e.g., spotted dropped C4 or flank choke) for cover crossfire pre-aim */
  watchPos?: Vec3;
  taskLabel: string;
  tacticalDirective?: TacticalDirective;
  /** Optional lateral preference (-1 left, +1 right) set by IGL for space-create vs opposite-angle trade */
  directiveSide?: -1 | 1;
  lineupId?: string;
  reservedUtility?: UtilityId;
  dropUtilityKind?: UtilityId;
  dropToAgentId?: number;
  engagementPosture?: 'aggressive' | 'balanced' | 'preserve_life';
}

export interface BeliefEntry {
  targetId: number;
  pos: Vec3;
  zoneId: ZoneId;
  lastUpdatedTick: number;
  source: 'self_vision' | 'self_audio' | 'team_comms' | 'inferred';
  confidence: number; // 0..1
}

export interface BeliefState {
  agentId: number;
  updatedAtTick: number;
  enemyBeliefs: BeliefEntry[];
  clearedZones: Array<{ zoneId: ZoneId; clearedAtTick: number }>;
  currentPlanSummary: string;
  lastPlanCancelReason: string | null;
}

export interface DecisionTrace {
  tick: number;
  agentId: number;
  team: Team;
  role: TacticalRole;
  planName: string;
  activeBehavior: string;
  targetZone: ZoneId | null;
  targetPos: Vec3 | null;
  visibleEnemyCount: number;
  heardSoundCount: number;
  beliefCount: number;
  reason: string;
  beliefSnapshot?: BeliefEntry[];
}

export interface TeamControllerSnapshot {
  team: Team;
  profileName: string;
  assessment: TeamAssessment;
  plan: TeamPlan;
  assignments: RoleAssignment[];
}

export interface TeamController {
  readonly team: Team;
  readonly profile: TeamProfile;
  reset(seed: number, mapMeta: MapMetadata): void;
  updateMemory(events: TeamEvent[], tick: number, simTime: number): void;
  evaluateSituation(observations: TeamStructuredObservation[]): TeamAssessment;
  selectPlan(observations: TeamStructuredObservation[]): TeamPlan;
  assignRoles(observations: TeamStructuredObservation[]): RoleAssignment[];
  updatePlan(observations: TeamStructuredObservation[]): TeamPlan;
  getAssignment(agentId: number): RoleAssignment | undefined;
  getSnapshot(): TeamControllerSnapshot;
}

export interface AgentDecisionResult {
  action: AgentAction;
  trace?: DecisionTrace;
}

export interface AgentController {
  readonly agentId: number;
  readonly controllerKind: 'bot_v0' | 'human' | 'rl';
  reset?(seed: number): void;
  decide(
    obs: TeamStructuredObservation,
    mapMeta: MapMetadata,
    assignment?: RoleAssignment,
    plan?: TeamPlan,
  ): AgentDecisionResult;
}
