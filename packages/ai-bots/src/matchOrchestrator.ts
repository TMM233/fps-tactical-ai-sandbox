import type {
  AgentAction,
  DecisionTrace,
  MapMetadata,
  Team,
  TeamControllerSnapshot,
  TeamEvent,
  TeamProfile,
  TeamStructuredObservation,
} from '@sandbox/sim-core';
import { hashSeed } from './rng.js';
import { V0TeamController } from './v0/teamController.js';
import { V0BotController } from './v0/v0Bot.js';

export interface BotMatchOrchestratorOptions {
  mapMeta: MapMetadata;
  ctProfile: TeamProfile;
  tProfile: TeamProfile;
  seed: number;
  humanAgentIds?: number[];
}

export interface BotStepOutput {
  actions: Record<number, AgentAction>;
  traces: Record<number, DecisionTrace>;
  teamSnapshots: {
    CT: TeamControllerSnapshot;
    T: TeamControllerSnapshot;
  };
}

interface BotRecord {
  team: Team;
  controller: V0BotController;
}

/**
 * Coordinates two strictly isolated TeamControllers (CT and T) and per-agent V0BotControllers.
 * Enforces zero cross-team observation or event leakage:
 * - CT controller ONLY sees CT observations and CT bot-emitted TeamEvents.
 * - T controller ONLY sees T observations and T bot-emitted TeamEvents.
 */
export class BotMatchOrchestrator {
  private mapMeta: MapMetadata;
  private seed: number;
  private ctController: V0TeamController;
  private tController: V0TeamController;
  private bots = new Map<number, BotRecord>();
  private humanAgentIds: Set<number>;

  constructor(options: BotMatchOrchestratorOptions) {
    this.mapMeta = options.mapMeta;
    this.seed = options.seed >>> 0;
    this.humanAgentIds = new Set<number>(options.humanAgentIds ?? []);
    this.ctController = new V0TeamController(
      'CT',
      options.ctProfile,
      options.mapMeta,
      hashSeed(this.seed, 1001),
    );
    this.tController = new V0TeamController(
      'T',
      options.tProfile,
      options.mapMeta,
      hashSeed(this.seed, 2002),
    );
  }

  reset(
    seed: number,
    mapMeta: MapMetadata,
    ctProfile?: TeamProfile,
    tProfile?: TeamProfile,
    humanAgentIds?: number[],
  ): void {
    this.seed = seed >>> 0;
    this.mapMeta = mapMeta;
    if (ctProfile) {
      this.ctController.setProfile(ctProfile);
    }
    if (tProfile) {
      this.tController.setProfile(tProfile);
    }
    if (humanAgentIds !== undefined) {
      this.humanAgentIds = new Set<number>(humanAgentIds);
    }
    this.ctController.reset(hashSeed(this.seed, 1001), mapMeta);
    this.tController.reset(hashSeed(this.seed, 2002), mapMeta);
    this.bots.clear();
  }

  setProfiles(ctProfile: TeamProfile, tProfile: TeamProfile): void {
    this.ctController.setProfile(ctProfile);
    this.tController.setProfile(tProfile);
    for (const record of this.bots.values()) {
      record.controller.setProfile(
        record.team === 'CT' ? this.ctController.profile : this.tController.profile,
      );
    }
  }

  setHumanAgentIds(humanAgentIds: number[]): void {
    this.humanAgentIds = new Set<number>(humanAgentIds);
  }

  getTeamController(team: Team): V0TeamController {
    return team === 'CT' ? this.ctController : this.tController;
  }

  getBotController(agentId: number): V0BotController | undefined {
    return this.bots.get(agentId)?.controller;
  }

  private getOrCreateBot(agentId: number, team: Team): V0BotController {
    const existing = this.bots.get(agentId);
    if (existing && existing.team === team) {
      return existing.controller;
    }
    const profile = team === 'CT' ? this.ctController.profile : this.tController.profile;
    const botSeed = hashSeed(this.seed, team === 'CT' ? 3001 : 4002, agentId);
    const controller = new V0BotController(agentId, profile, botSeed);
    this.bots.set(agentId, { team, controller });
    return controller;
  }

  stepBots(observationsByAgentId: Map<number, TeamStructuredObservation>): BotStepOutput {
    const ctObs: TeamStructuredObservation[] = [];
    const tObs: TeamStructuredObservation[] = [];
    const orderedIds: number[] = [];

    for (const [agentId, obs] of observationsByAgentId.entries()) {
      orderedIds.push(agentId);
      if (obs.self.team === 'CT') {
        ctObs.push(obs);
      } else {
        tObs.push(obs);
      }
    }

    orderedIds.sort((a, b) => a - b);
    ctObs.sort((a, b) => a.self.id - b.self.id);
    tObs.sort((a, b) => a.self.id - b.self.id);

    // Strictly isolated team updates — zero cross-team leakage.
    if (ctObs.length > 0) {
      this.ctController.evaluateSituation(ctObs);
      this.ctController.updatePlan(ctObs);
      this.ctController.assignRoles(ctObs);
    }
    if (tObs.length > 0) {
      this.tController.evaluateSituation(tObs);
      this.tController.updatePlan(tObs);
      this.tController.assignRoles(tObs);
    }

    let ctSnapshot = this.ctController.getSnapshot();
    let tSnapshot = this.tController.getSnapshot();

    const actions: Record<number, AgentAction> = {};
    const traces: Record<number, DecisionTrace> = {};
    const ctBotEvents: TeamEvent[] = [];
    const tBotEvents: TeamEvent[] = [];

    for (let i = 0; i < orderedIds.length; i++) {
      const agentId = orderedIds[i];
      if (this.humanAgentIds.has(agentId)) continue;

      const obs = observationsByAgentId.get(agentId);
      if (!obs) continue;

      const team = obs.self.team;
      const teamController = team === 'CT' ? this.ctController : this.tController;
      const plan = team === 'CT' ? ctSnapshot.plan : tSnapshot.plan;
      const assignment = teamController.getAssignment(agentId);
      const bot = this.getOrCreateBot(agentId, team);

      const result = bot.decide(obs, this.mapMeta, assignment, plan);
      actions[agentId] = result.action;
      if (result.trace) {
        traces[agentId] = result.trace;
      }

      const emitted = bot.drainPendingTeamEvents();
      if (emitted.length > 0) {
        if (team === 'CT') {
          ctBotEvents.push(...emitted);
        } else {
          tBotEvents.push(...emitted);
        }
      }
    }

    // Route bot-emitted TeamEvents (flash_callout, utility_spent, backup_requested) strictly to own team!
    if (ctBotEvents.length > 0 && ctObs.length > 0) {
      this.ctController.updateMemory(ctBotEvents, ctObs[0].tick, ctObs[0].simTime);
      ctSnapshot = this.ctController.getSnapshot();
    }
    if (tBotEvents.length > 0 && tObs.length > 0) {
      this.tController.updateMemory(tBotEvents, tObs[0].tick, tObs[0].simTime);
      tSnapshot = this.tController.getSnapshot();
    }

    return {
      actions,
      traces,
      teamSnapshots: {
        CT: ctSnapshot,
        T: tSnapshot,
      },
    };
  }
}
