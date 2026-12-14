import type { AIStylePresetId, Team, TeamProfile } from '@sandbox/sim-core';

export interface PresetDescriptor {
  id: AIStylePresetId;
  name: string;
  description: string;
  metrics: {
    individual: number;
    coordination: number;
    randomness: number;
    flexibility: number;
  };
}

/**
 * 7 decoupled AI style presets spanning individual skill, team coordination,
 * stochasticity/randomness, and mid-round plan flexibility.
 */
export const TEAM_PROFILE_PRESETS: Record<AIStylePresetId, Omit<TeamProfile, 'side'>> = {
  random: {
    name: 'Random',
    presetId: 'random',
    decision: {
      flexibility: 0.7,
      randomness: 0.9,
      memoryDecaySeconds: 3.5,
      planningIntervalMs: 1800,
    },
    team: {
      coordination: 0.15,
      informationSharing: 0.2,
      communicationDelayMs: 900,
      roleStability: 0.2,
    },
    individual: {
      navigationSkill: 0.35,
      aimSkill: 0.25,
      reactionDelayMs: 420,
      decisionErrorRate: 0.45,
    },
  },
  casual: {
    name: 'Casual',
    presetId: 'casual',
    decision: {
      flexibility: 0.45,
      randomness: 0.65,
      memoryDecaySeconds: 5.5,
      planningIntervalMs: 2400,
    },
    team: {
      coordination: 0.3,
      informationSharing: 0.4,
      communicationDelayMs: 650,
      roleStability: 0.4,
    },
    individual: {
      navigationSkill: 0.48,
      aimSkill: 0.45,
      reactionDelayMs: 320,
      decisionErrorRate: 0.28,
    },
  },
  skilled: {
    name: 'Skilled',
    presetId: 'skilled',
    decision: {
      flexibility: 0.55,
      randomness: 0.4,
      memoryDecaySeconds: 8.0,
      planningIntervalMs: 1600,
    },
    team: {
      coordination: 0.55,
      informationSharing: 0.65,
      communicationDelayMs: 400,
      roleStability: 0.62,
    },
    individual: {
      navigationSkill: 0.72,
      aimSkill: 0.7,
      reactionDelayMs: 220,
      decisionErrorRate: 0.14,
    },
  },
  mechanical: {
    name: 'Mechanical',
    presetId: 'mechanical',
    decision: {
      flexibility: 0.4,
      randomness: 0.3,
      memoryDecaySeconds: 7.0,
      planningIntervalMs: 2000,
    },
    team: {
      coordination: 0.35,
      informationSharing: 0.45,
      communicationDelayMs: 550,
      roleStability: 0.45,
    },
    individual: {
      navigationSkill: 0.88,
      aimSkill: 0.9,
      reactionDelayMs: 145,
      decisionErrorRate: 0.08,
    },
  },
  strategic: {
    name: 'Strategic',
    presetId: 'strategic',
    decision: {
      flexibility: 0.75,
      randomness: 0.25,
      memoryDecaySeconds: 12.0,
      planningIntervalMs: 1100,
    },
    team: {
      coordination: 0.9,
      informationSharing: 0.92,
      communicationDelayMs: 200,
      roleStability: 0.85,
    },
    individual: {
      navigationSkill: 0.65,
      aimSkill: 0.6,
      reactionDelayMs: 245,
      decisionErrorRate: 0.12,
    },
  },
  structured: {
    name: 'Structured',
    presetId: 'structured',
    decision: {
      flexibility: 0.55,
      randomness: 0.15,
      memoryDecaySeconds: 14.0,
      planningIntervalMs: 1000,
    },
    team: {
      coordination: 0.95,
      informationSharing: 0.96,
      communicationDelayMs: 160,
      roleStability: 0.92,
    },
    individual: {
      navigationSkill: 0.82,
      aimSkill: 0.8,
      reactionDelayMs: 175,
      decisionErrorRate: 0.06,
    },
  },
  adaptive: {
    name: 'Adaptive',
    presetId: 'adaptive',
    decision: {
      flexibility: 0.92,
      randomness: 0.4,
      memoryDecaySeconds: 13.0,
      planningIntervalMs: 850,
    },
    team: {
      coordination: 0.85,
      informationSharing: 0.9,
      communicationDelayMs: 180,
      roleStability: 0.65,
    },
    individual: {
      navigationSkill: 0.8,
      aimSkill: 0.8,
      reactionDelayMs: 180,
      decisionErrorRate: 0.08,
    },
  },
};

export const PRESET_LIST: readonly PresetDescriptor[] = Object.freeze([
  {
    id: 'random',
    name: 'Random',
    description: 'Low skill, chaotic movement, minimal coordination and high randomness.',
    metrics: { individual: 25, coordination: 15, randomness: 90, flexibility: 70 },
  },
  {
    id: 'casual',
    name: 'Casual',
    description: 'Relaxed pug style: 45 individual, 30 coordination, 65 randomness.',
    metrics: { individual: 45, coordination: 30, randomness: 65, flexibility: 45 },
  },
  {
    id: 'skilled',
    name: 'Skilled',
    description: 'Balanced ranked players: 70 individual, 55 coordination, 40 randomness.',
    metrics: { individual: 70, coordination: 55, randomness: 40, flexibility: 55 },
  },
  {
    id: 'mechanical',
    name: 'Mechanical',
    description: 'Crisp aim & fast reactions (90 indiv) with loose solo play (35 coord, 30 rand).',
    metrics: { individual: 90, coordination: 35, randomness: 30, flexibility: 40 },
  },
  {
    id: 'strategic',
    name: 'Strategic',
    description: 'Strong macro calls & comms (90 coord, 25 rand) with moderate mechanics (60 indiv).',
    metrics: { individual: 60, coordination: 90, randomness: 25, flexibility: 75 },
  },
  {
    id: 'structured',
    name: 'Structured',
    description: 'Disciplined pro-style executes: 80 individual, 95 coordination, 15 randomness.',
    metrics: { individual: 80, coordination: 95, randomness: 15, flexibility: 55 },
  },
  {
    id: 'adaptive',
    name: 'Adaptive',
    description: 'Dynamic mid-round caller: 80 individual, 85 coordination, 40 randomness, max flexibility.',
    metrics: { individual: 80, coordination: 85, randomness: 40, flexibility: 92 },
  },
]);

export function createTeamProfile(
  presetId: AIStylePresetId,
  side: Team,
  overrides?: Partial<TeamProfile>,
): TeamProfile {
  const base = TEAM_PROFILE_PRESETS[presetId];
  return {
    name: overrides?.name ?? base.name,
    presetId: overrides?.presetId ?? base.presetId,
    side: overrides?.side ?? side,
    decision: {
      ...base.decision,
      ...(overrides?.decision ?? {}),
    },
    team: {
      ...base.team,
      ...(overrides?.team ?? {}),
    },
    individual: {
      ...base.individual,
      ...(overrides?.individual ?? {}),
    },
  };
}
