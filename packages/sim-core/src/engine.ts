import { sanitizeAction } from './types/action.js';
import type { AgentAction } from './types/action.js';
import type { DecisionTrace, TeamProfile } from './types/ai.js';
import { DEFAULT_SIM_CONFIG } from './types/common.js';
import type {
  ObservationAccessMode,
  PrimaryWeaponId,
  SimConfig,
  Team,
  WeaponId,
} from './types/common.js';
import type { ISimulationEngine, StepResult } from './types/engineContract.js';
import type { MapBackend, MapMetadata, SpawnPoint } from './types/map.js';
import type {
  GodStructuredObservation,
  MultimodalNonIntrusiveObservation,
  SpatialAudioStimulus,
  TeamStructuredObservation,
} from './types/observation.js';
import type { ReplayLog } from './types/replay.js';
import type { AgentState, BombWorldState, WorldState } from './types/world.js';

import { SeededRng } from './math/rng.js';
import { clamp, cloneVec3 } from './math/vec.js';
import { createMapBackend } from './map/mapBackend.js';
import {
  AWP_NOSCOPE_BASE_SPREAD,
  computeWeaponSpread,
  decayWeaponTimers,
  resolveFireAction,
  resolveReload,
} from './mechanics/combat.js';
import {
  AGENT_RADIUS,
  getAgentHeight,
  updateAgentMovement,
} from './mechanics/movement.js';
import { SoundBus } from './mechanics/sound.js';
import type { SoundEmitFn } from './mechanics/sound.js';
import {
  canPickupUtility,
  dropActiveUtility,
  dropHighestValueUtility,
  getUtilityCount,
  pickupNearbyUtilities,
  setUtilityCount,
  throwUtility,
  updateUtilities,
} from './mechanics/utilities.js';
import {
  WEAPON_SPECS,
  createInitialGuns,
  isUtilityId,
  isWeaponId,
  resolveEquipSlot,
} from './mechanics/weapons.js';

import { BOMB_FUSE_SECONDS, updateBombDefusalMode } from './modes/bombDefusal.js';
import { RESPAWN_DELAY_SECONDS, updateTdmMode } from './modes/tdm.js';
import {
  TeamIntelBuffer,
  buildGodObservation,
  buildTeamStructuredObservation,
  cloneWorldState,
  createMultimodalObservationShell as buildMultimodalObservationShell,
  recordTeamVisionIntel,
} from './observation/obsBuilder.js';
import { computeWorldStateHash } from './replay/hash.js';
import { ReplayRecorder } from './replay/replayManager.js';

const ENGINE_PITCH_LIMIT_RAD = 1.396;
const MIN_AGENT_SEPARATION = 0.72;
const MAX_SEPARATION_PUSH_PER_TICK = 0.12;
const MAX_KILL_FEED_ITEMS = 16;
const AUDIO_HISTORY_TICKS = 128;
const ASSIST_DAMAGE_THRESHOLD = 40;
/** Authentic CS2 post-throw rifle pullout delay so auto-switching after throwing utility never instant-fires */
const POST_UTILITY_DRAW_COOLDOWN = 0.45;

const SUPPORTED_ACCESS_MODES: readonly ObservationAccessMode[] = Object.freeze([
  'god_structured',
  'team_structured',
  'multimodal_nonintrusive',
]);

function normalizeConfig(
  base: SimConfig,
  override?: Partial<SimConfig>,
): SimConfig {
  const merged: SimConfig = {
    ...base,
    ...(override ?? {}),
  };
  return {
    seed: (Number.isFinite(merged.seed) ? merged.seed : DEFAULT_SIM_CONFIG.seed) >>> 0,
    mode: merged.mode === 'tdm' ? 'tdm' : 'bomb_defusal',
    mapId: merged.mapId || DEFAULT_SIM_CONFIG.mapId,
    teamSize: clamp(Math.floor(merged.teamSize || DEFAULT_SIM_CONFIG.teamSize), 1, 5),
    tickRate: merged.tickRate > 0 ? Math.round(merged.tickRate) : DEFAULT_SIM_CONFIG.tickRate,
    maxRounds: Math.max(1, Math.floor(merged.maxRounds || DEFAULT_SIM_CONFIG.maxRounds)),
    roundTimeSeconds:
      merged.roundTimeSeconds > 0
        ? merged.roundTimeSeconds
        : DEFAULT_SIM_CONFIG.roundTimeSeconds,
    tdmScoreLimit: Math.max(
      1,
      Math.floor(merged.tdmScoreLimit || DEFAULT_SIM_CONFIG.tdmScoreLimit),
    ),
    tdmTimeLimitSeconds:
      merged.tdmTimeLimitSeconds > 0
        ? merged.tdmTimeLimitSeconds
        : DEFAULT_SIM_CONFIG.tdmTimeLimitSeconds,
    recordReplay: Boolean(merged.recordReplay),
    replayHashInterval: Math.max(
      1,
      Math.floor(merged.replayHashInterval || DEFAULT_SIM_CONFIG.replayHashInterval),
    ),
  };
}

function cloneTracesMap(
  traces?: Readonly<Record<number, DecisionTrace>>,
): Record<number, DecisionTrace> {
  const out: Record<number, DecisionTrace> = {};
  if (!traces) return out;
  const keys = Object.keys(traces);
  for (let i = 0; i < keys.length; i++) {
    const id = Number(keys[i]);
    const tr = traces[id];
    if (!tr) continue;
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
  return out;
}

/**
 * Deterministic 64Hz headless tactical FPS simulation engine.
 * Completely instance-isolated (zero global mutable state, zero Math.random/Date.now)
 * to support concurrent multi-environment RL training, bot arenas, and 100% reproducible replays.
 */
export class SimulationEngine implements ISimulationEngine {
  private _config: SimConfig;
  private _map: MapBackend;
  private readonly mapOverride: MapBackend | null;
  private rng: SeededRng;
  private obsRng: SeededRng;
  private soundBus: SoundBus;
  private teamIntel: TeamIntelBuffer;
  private recorder: ReplayRecorder;
  private world: WorldState;
  private lastAudioStimuli: SpatialAudioStimulus[] = [];
  private audioStimuliByTick = new Map<number, SpatialAudioStimulus[]>();
  private lastTraces: Record<number, DecisionTrace> = {};
  private prevScopeInput = new Map<number, boolean>();
  /** Agents who must release `fire` after throwing a utility before their auto-equipped gun may shoot */
  private fireReleaseLock = new Set<number>();
  /** Per-life damage ledger: victimId -> (attackerId -> cumulative actual HP damage) for CS2 assist credit (>=40 dmg) */
  private lifeDamageByVictim = new Map<number, Map<number, number>>();
  private nextProjectileId = 1;
  private nextSmokeId = 1;
  private nextFireId = 1;
  private nextFlashId = 1;
  private nextExplosionId = 1;
  private nextDroppedUtilityId = 1;

  constructor(config?: Partial<SimConfig>, mapOverride?: MapBackend) {
    this._config = normalizeConfig(DEFAULT_SIM_CONFIG, config);
    this.mapOverride = mapOverride ?? null;
    this._map = this.mapOverride ?? createMapBackend(this._config.mapId);
    this.rng = new SeededRng(this._config.seed);
    this.obsRng = new SeededRng((this._config.seed ^ 0x9e3779b9) >>> 0);
    this.soundBus = new SoundBus();
    this.teamIntel = new TeamIntelBuffer();
    this.recorder = new ReplayRecorder(this._config);
    this.world = this.createInitialWorld(1, { CT: 0, T: 0 });
    this.reset(this._config.seed);
  }

  get config(): SimConfig {
    return { ...this._config };
  }

  get map(): MapBackend {
    return this._map;
  }

  get mapMeta(): MapMetadata {
    return this._map.metadata;
  }

  reset(seed?: number, overrideConfig?: Partial<SimConfig>): void {
    const prevMapId = this._config.mapId;
    const nextOverride: Partial<SimConfig> = { ...(overrideConfig ?? {}) };
    if (seed !== undefined) {
      nextOverride.seed = seed >>> 0;
    }
    this._config = normalizeConfig(this._config, nextOverride);

    if (this.mapOverride) {
      this._map = this.mapOverride;
    } else if (this._config.mapId !== prevMapId) {
      this._map = createMapBackend(this._config.mapId);
    }

    this.rng = new SeededRng(this._config.seed);
    this.obsRng = new SeededRng((this._config.seed ^ 0x9e3779b9) >>> 0);
    this.soundBus.reset();
    this.teamIntel.reset();
    this.prevScopeInput.clear();
    this.fireReleaseLock.clear();
    this.lifeDamageByVictim.clear();
    this.recorder.reset(this._config);
    this.lastAudioStimuli = [];
    this.audioStimuliByTick.clear();
    this.lastTraces = {};
    this.nextProjectileId = 1;
    this.nextSmokeId = 1;
    this.nextFireId = 1;
    this.nextFlashId = 1;
    this.nextExplosionId = 1;
    this.nextDroppedUtilityId = 1;

    this.world = this.createInitialWorld(1, { CT: 0, T: 0 });

    if (this._config.recordReplay) {
      this.recorder.recordCheckpoint(0, this.computeStateHash());
    }
  }

  step(
    rawActions: Record<number, Partial<AgentAction>>,
    traces?: Record<number, DecisionTrace>,
  ): StepResult {
    const dt = 1 / this._config.tickRate;

    // 1. Sanitize actions deterministically for all agents
    const sanitizedActions: Record<number, AgentAction> = {};
    for (let i = 0; i < this.world.agents.length; i++) {
      const id = this.world.agents[i]!.id;
      sanitizedActions[id] = sanitizeAction(rawActions[id]);
    }

    // 2. Advance tick & simTime
    this.world.tick += 1;
    this.world.simTime = this.world.tick / this._config.tickRate;

    // 3. Record replay frame
    if (this._config.recordReplay) {
      this.recorder.recordTick(this.world.tick, sanitizedActions, traces);
    }
    this.lastTraces = cloneTracesMap(traces);

    // 4. Prune transient visual/audio buffers
    const tickRate = this._config.tickRate;
    this.soundBus.pruneOlderThan(this.world.tick - tickRate * 3);
    this.pruneRecentEffects(tickRate);

    const emitSound = this.soundBus.createEmitter(this.world.tick, this.world.simTime);

    // 5. Phase step — CS2-authentic post-round free-play:
    // During 'round_end', players & bots remain 100% free to move, jump, look, switch weapons,
    // reload, throw utilities, and hunt/fight saving opponents while roundWinner/score/C4 stay locked!
    if (this.world.phase === 'live' || this.world.phase === 'round_end') {
      const isPostRound = this.world.phase === 'round_end';

      // 5a. Equip slot switches, weapon cooldown/recoil decay, reloads, scope toggle, orientation & movement
      for (let i = 0; i < this.world.agents.length; i++) {
        const agent = this.world.agents[i]!;
        if (!agent.alive) {
          agent.scopeLevel = 0;
          this.prevScopeInput.set(agent.id, false);
          continue;
        }
        const act = sanitizedActions[agent.id]!;

        // 5a-0. Optional one-shot Buy Menu purchase / primary weapon swap (B shop — locked to 'live' phase)
        if (!isPostRound && act.buyItem) {
          const item = act.buyItem;
          const ownSpawnZone = agent.team === 'CT' ? 'CT_SPAWN' : 'T_SPAWN';
          const roundElapsed = this._config.roundTimeSeconds - this.world.roundTimeRemaining;
          const inBuyWindow =
            this.world.mode === 'tdm' ||
            agent.zoneId === ownSpawnZone ||
            roundElapsed <= 30;

          if (item === 'ak47' || item === 'm4a1' || item === 'awp') {
            if (isWeaponId(agent.activeWeapon)) {
              agent.guns[agent.activeWeapon].reloadLeft = 0;
            }
            const spec = WEAPON_SPECS[item];
            agent.primaryWeapon = item;
            agent.guns[item] = {
              ammo: spec.magazine,
              reserve: spec.reserve,
              cooldown: 0,
              reloadLeft: 0,
            };
            agent.activeSlot = 1;
            agent.activeWeapon = item;
            agent.scopeLevel = 0;
            agent.recoilAccum = 0;
          } else if (item === 'armor') {
            if (inBuyWindow && agent.armor < 100) {
              agent.armor = 100;
            }
          } else if (isUtilityId(item)) {
            if (inBuyWindow && canPickupUtility(agent, item)) {
              setUtilityCount(agent, item, getUtilityCount(agent, item) + 1);
              emitSound({
                kind: 'utility_pickup',
                sourceAgentId: agent.id,
                sourceTeam: agent.team,
                pos: cloneVec3(agent.pos),
                radius: 8,
                loudness: 0.25,
              });
            }
          }
        }

        if (act.equipSlot !== 0 && act.equipSlot !== agent.activeSlot) {
          const targetItem = resolveEquipSlot(agent, act.equipSlot);
          const canSwitch = !isUtilityId(targetItem) || getUtilityCount(agent, targetItem) > 0;
          if (canSwitch) {
            if (isWeaponId(agent.activeWeapon)) {
              agent.guns[agent.activeWeapon].reloadLeft = 0;
            }
            agent.activeSlot = act.equipSlot;
            agent.activeWeapon = targetItem;
            agent.scopeLevel = 0;
          }
        }

        decayWeaponTimers(agent, dt);
        resolveReload(agent, dt, emitSound, act.reload);

        // Rising-edge AWP sniper scope cycle: 0 -> 1 -> 2 -> 0
        const scopePressed = Boolean(act.scope);
        const prevScope = this.prevScopeInput.get(agent.id) ?? false;
        this.prevScopeInput.set(agent.id, scopePressed);

        if (agent.activeWeapon !== 'awp') {
          agent.scopeLevel = 0;
        } else {
          const awpGun = agent.guns.awp;
          if (awpGun.reloadLeft > 0) {
            agent.scopeLevel = 0;
          } else if (scopePressed && !prevScope && awpGun.cooldown <= 0) {
            agent.scopeLevel =
              agent.scopeLevel === 0 ? 1 : agent.scopeLevel === 1 ? 2 : 0;
          }
        }

        updateAgentMovement(agent, act, this._map, dt, emitSound);
        agent.pitch = clamp(agent.pitch, -ENGINE_PITCH_LIMIT_RAD, ENGINE_PITCH_LIMIT_RAD);
      }

      // 5b. Gentle pairwise separation, voluntary teammate utility drops & ground pickups
      this.separateOverlappingAgents();

      for (let i = 0; i < this.world.agents.length; i++) {
        const agent = this.world.agents[i]!;
        if (!agent.alive) continue;
        if (sanitizedActions[agent.id]?.dropUtility) {
          const dropped = dropActiveUtility(
            agent,
            this.world.droppedUtilities,
            this.nextDroppedUtilityId,
            this.world.tick,
            this._map,
            emitSound,
          );
          if (dropped) {
            this.nextDroppedUtilityId += 1;
          }
        }
      }

      pickupNearbyUtilities(
        this.world.agents,
        this.world.droppedUtilities,
        this.world.tick,
        emitSound,
      );

      // Refresh spreadCurrent from post-movement speed/stance so observations never lag by 1 tick
      this.refreshAliveWeaponSpreads();

      // 5c. Fire actions & utility throws
      for (let i = 0; i < this.world.agents.length; i++) {
        const agent = this.world.agents[i]!;
        if (!agent.alive) {
          this.fireReleaseLock.delete(agent.id);
          continue;
        }
        const act = sanitizedActions[agent.id]!;
        if (!act.fire) {
          this.fireReleaseLock.delete(agent.id);
          continue;
        }
        if (this.fireReleaseLock.has(agent.id)) {
          // Player is still holding LMB from throwing a utility; require releasing fire first!
          continue;
        }

        if (isUtilityId(agent.activeWeapon)) {
          const proj = throwUtility(
            agent,
            agent.activeWeapon,
            this.world.projectiles,
            this.nextProjectileId,
            emitSound,
          );
          if (proj) {
            this.nextProjectileId += 1;
          }
          agent.activeSlot = 1;
          const nextWeapon = resolveEquipSlot(agent, 1);
          agent.activeWeapon = nextWeapon;
          if (isWeaponId(nextWeapon)) {
            agent.guns[nextWeapon].cooldown = Math.max(
              agent.guns[nextWeapon].cooldown,
              POST_UTILITY_DRAW_COOLDOWN,
            );
          }
          // Latch fire until button release so a single mouse click NEVER fires the auto-equipped gun
          this.fireReleaseLock.add(agent.id);
        } else {
          const fireRes = resolveFireAction(
            agent,
            this.world.agents,
            this._map,
            this.world.smokes,
            this.rng,
            this.world.tick,
            this.world.simTime,
            emitSound,
          );

          if (fireRes.tracer) {
            this.world.recentTracers.push(fireRes.tracer);
          }

          for (let h = 0; h < fireRes.hitEvents.length; h++) {
            const hit = fireRes.hitEvents[h]!;
            const victim = this.findAgentById(hit.victimId);
            if (!victim) continue;
            const dmgDealt = hit.actualHpDamage ?? hit.hpDamage;
            if (dmgDealt > 0 && agent.team !== victim.team) {
              this.recordLifeDamage(victim.id, agent.id, dmgDealt);
            }
            if (!hit.killed) continue;
            this.handleAgentKilled(agent, victim, hit.weapon, hit.headshot, emitSound);
          }
        }
      }

      // 5d. Projectiles, smoke blooms, fires, flash & HE detonations
      // Re-sync spreadCurrent after fire recoil & utility auto-switches
      this.refreshAliveWeaponSpreads();
      const smokeCountBefore = this.world.smokes.length;
      const fireCountBefore = this.world.fires.length;
      const utilResult = updateUtilities(
        this.world.projectiles,
        this.world.smokes,
        this.world.fires,
        this.world.agents,
        this._map,
        dt,
        this.world.tick,
        this.world.simTime,
        emitSound,
        (owner, victim, weapon) => {
          this.handleUtilityKill(owner, victim, weapon, emitSound);
        },
        (owner, victim, actualHpDamage) => {
          this.recordLifeDamage(victim.id, owner.id, actualHpDamage);
        },
      );

      for (let sIdx = smokeCountBefore; sIdx < this.world.smokes.length; sIdx++) {
        this.world.smokes[sIdx]!.id = this.nextSmokeId++;
      }
      for (let fireIdx = fireCountBefore; fireIdx < this.world.fires.length; fireIdx++) {
        this.world.fires[fireIdx]!.id = this.nextFireId++;
      }
      for (let fIdx = 0; fIdx < utilResult.flashes.length; fIdx++) {
        const flash = utilResult.flashes[fIdx]!;
        flash.id = this.nextFlashId++;
        this.world.recentFlashes.push(flash);
      }
      for (let eIdx = 0; eIdx < utilResult.explosions.length; eIdx++) {
        const exp = utilResult.explosions[eIdx]!;
        exp.id = this.nextExplosionId++;
        this.world.recentExplosions.push(exp);
      }

      // 5e. Active game mode rules (strictly during 'live' so roundWinner, score & C4 outcome stay locked!)
      if (!isPostRound) {
        if (this._config.mode === 'tdm') {
          updateTdmMode(this.world, this._map, this.rng, dt, this._config);
        } else {
          updateBombDefusalMode(
            this.world,
            sanitizedActions,
            this._map,
            dt,
            this._config,
            emitSound,
            (victim, weapon) => {
              this.handleEnvironmentKill(victim, weapon, emitSound);
            },
          );
        }
      } else if (this.world.bomb.status === 'carried' && this.world.bomb.carrierId !== null) {
        // Keep carried C4 position synced (or drop cleanly if carrier dies to a post-round exit frag)
        const carrier = this.findAgentById(this.world.bomb.carrierId);
        if (carrier && carrier.alive) {
          this.world.bomb.pos = cloneVec3(carrier.pos);
        } else {
          if (carrier) {
            carrier.hasBomb = false;
            const dropY = this._map.groundHeight(carrier.pos.x, carrier.pos.z, carrier.pos.y);
            this.world.bomb.pos = { x: carrier.pos.x, y: dropY, z: carrier.pos.z };
          }
          this.world.bomb.status = 'dropped';
          this.world.bomb.carrierId = null;
        }
      }

      // 5f. Record newly spotted enemy sightings into per-team delayed intel buffer
      recordTeamVisionIntel(this.world, this._map, this.teamIntel, tickRate);
      this.teamIntel.prune(this.world.tick);

      // 5g. Advance post-round countdown & transition cleanly to next round
      if (isPostRound) {
        this.world.phaseTimer = Math.max(0, this.world.phaseTimer - dt);
        if (this.world.phaseTimer <= 0) {
          this.startNextRound();
        }
      }
    }

    // 6. Build SpatialAudioStimulus[] for sounds emitted on this tick & update recentSounds
    const tickSounds = this.soundBus.getEventsAtTick(this.world.tick);
    const audioStimuli: SpatialAudioStimulus[] = tickSounds.map((ev) => ({
      id: ev.id,
      tick: ev.tick,
      kind: ev.kind,
      worldPos: cloneVec3(ev.pos),
      gain: ev.loudness,
      maxDistance: ev.radius,
    }));

    this.lastAudioStimuli = audioStimuli;
    this.audioStimuliByTick.set(this.world.tick, audioStimuli);
    const oldestKeepTick = this.world.tick - AUDIO_HISTORY_TICKS;
    if (oldestKeepTick > 0) {
      for (const storedTick of this.audioStimuliByTick.keys()) {
        if (storedTick < oldestKeepTick) {
          this.audioStimuliByTick.delete(storedTick);
        }
      }
    }

    const recentSoundCutoff = this.world.tick - tickRate;
    const allSounds = this.soundBus.getAllEvents();
    this.world.recentSounds = [];
    for (let i = 0; i < allSounds.length; i++) {
      const ev = allSounds[i]!;
      if (ev.tick >= recentSoundCutoff) {
        this.world.recentSounds.push({
          ...ev,
          pos: cloneVec3(ev.pos),
        });
      }
    }

    // 7. Compute deterministic state hash checkpoint on replayHashInterval
    let stateHash: string | undefined;
    if (this.world.tick % this._config.replayHashInterval === 0) {
      stateHash = this.computeStateHash();
      if (this._config.recordReplay) {
        this.recorder.recordCheckpoint(this.world.tick, stateHash);
      }
    }

    const result: StepResult = {
      tick: this.world.tick,
      simTime: this.world.simTime,
      audioStimuli: audioStimuli.map((s) => ({ ...s, worldPos: cloneVec3(s.worldPos) })),
    };
    if (stateHash !== undefined) {
      result.stateHash = stateHash;
    }
    return result;
  }

  getWorldState(): WorldState {
    return cloneWorldState(this.world);
  }

  computeStateHash(): string {
    return computeWorldStateHash(this.world);
  }

  getGodObservation(traces?: Record<number, DecisionTrace>): GodStructuredObservation {
    return buildGodObservation(this.world, this._map.metadata, traces ?? this.lastTraces);
  }

  getTeamStructuredObservation(agentId: number): TeamStructuredObservation {
    return buildTeamStructuredObservation(
      this.world,
      agentId,
      this._map,
      this.soundBus,
      this.teamIntel,
      this.obsRng,
      this._config.tickRate,
    );
  }

  createMultimodalObservationShell(
    agentId: number,
    width: number,
    height: number,
    rgbFrame: Uint8ClampedArray | null,
    audioStereoPcm: Float32Array | null,
    sampleRate: number,
  ): MultimodalNonIntrusiveObservation {
    void agentId;
    return buildMultimodalObservationShell(
      this.world.tick,
      this.world.simTime,
      width,
      height,
      rgbFrame,
      audioStereoPcm,
      sampleRate,
    );
  }

  getAudioStimuliForTick(tick?: number): SpatialAudioStimulus[] {
    const list =
      tick === undefined
        ? this.lastAudioStimuli
        : (this.audioStimuliByTick.get(tick) ?? []);
    return list.map((s) => ({ ...s, worldPos: cloneVec3(s.worldPos) }));
  }

  exportReplay(profiles?: { CT?: TeamProfile; T?: TeamProfile }): ReplayLog {
    return this.recorder.exportReplay(profiles);
  }

  getAgentIds(team?: Team): number[] {
    const ids: number[] = [];
    for (let i = 0; i < this.world.agents.length; i++) {
      const a = this.world.agents[i]!;
      if (team === undefined || a.team === team) {
        ids.push(a.id);
      }
    }
    return ids;
  }

  getSupportedAccessModes(): ObservationAccessMode[] {
    return [...SUPPORTED_ACCESS_MODES];
  }

  private findAgentById(id: number): AgentState | undefined {
    for (let i = 0; i < this.world.agents.length; i++) {
      const a = this.world.agents[i]!;
      if (a.id === id) return a;
    }
    return undefined;
  }

  private createAgent(
    id: number,
    team: Team,
    slotIndex: number,
    spawn: SpawnPoint,
    kills: number,
    assists: number,
    deaths: number,
    damageDealt: number,
  ): AgentState {
    const primaryWeapon: PrimaryWeaponId =
      slotIndex === 4 ? 'awp' : team === 'CT' ? 'm4a1' : 'ak47';

    // Competitive 4-utility full-buy loadout (smoke<=1, molotov<=1, he<=1, flash<=2, total<=4)
    const smokes = 1;
    const molotovs = slotIndex === 4 ? 0 : 1;
    const flashes = slotIndex === 3 ? 1 : 2;
    const hes = slotIndex >= 3 ? 1 : 0;

    return {
      id,
      name: `${team}-${slotIndex + 1}`,
      team,
      alive: true,
      pos: cloneVec3(spawn.pos),
      vel: { x: 0, y: 0, z: 0 },
      yaw: spawn.yaw,
      pitch: 0,
      crouched: false,
      walking: false,
      grounded: true,
      hp: 100,
      armor: 100,
      activeSlot: 1,
      primaryWeapon,
      activeWeapon: primaryWeapon,
      scopeLevel: 0,
      guns: createInitialGuns(),
      smokes,
      flashes,
      molotovs,
      hes,
      utilityCooldown: 0,
      flashBlindness: 0,
      inSmoke: false,
      hasBomb: false,
      hasDefuseKit: team === 'CT',
      kills,
      assists,
      deaths,
      damageDealt,
      respawnTimer: 0,
      spawnProtection: 0,
      lastShotTick: -1000,
      lastHurtTick: -1000,
      lastHurtFromAngle: 0,
      recoilAccum: 0,
      spreadCurrent:
        primaryWeapon === 'awp'
          ? AWP_NOSCOPE_BASE_SPREAD
          : WEAPON_SPECS[primaryWeapon].baseSpread,
      counterStrafeReady: true,
      zoneId: this._map.zoneAt(spawn.pos),
      footstepTimer: 0,
    };
  }

  private createRoundAgents(
    round: number,
    prevStats?: Map<number, { kills: number; assists: number; deaths: number; damageDealt: number }>,
  ): { agents: AgentState[]; bomb: BombWorldState } {
    const teamSize = this._config.teamSize;
    const ctSpawns = this._map.def.ctSpawns;
    const tSpawns = this._map.def.tSpawns;
    const fallbackCT: SpawnPoint = { pos: { x: 0, y: this._map.def.floorY, z: -20 }, yaw: Math.PI, zoneId: 'CT_SPAWN' };
    const fallbackT: SpawnPoint = { pos: { x: 0, y: this._map.def.floorY, z: 20 }, yaw: 0, zoneId: 'T_SPAWN' };

    const agents: AgentState[] = [];

    for (let i = 0; i < teamSize; i++) {
      const id = i;
      const sp = ctSpawns.length > 0 ? ctSpawns[i % ctSpawns.length]! : fallbackCT;
      const stat = prevStats?.get(id);
      agents.push(
        this.createAgent(
          id,
          'CT',
          i,
          sp,
          stat?.kills ?? 0,
          stat?.assists ?? 0,
          stat?.deaths ?? 0,
          stat?.damageDealt ?? 0,
        ),
      );
    }

    const tAgents: AgentState[] = [];
    for (let i = 0; i < teamSize; i++) {
      const id = teamSize + i;
      const sp = tSpawns.length > 0 ? tSpawns[i % tSpawns.length]! : fallbackT;
      const stat = prevStats?.get(id);
      const agent = this.createAgent(
        id,
        'T',
        i,
        sp,
        stat?.kills ?? 0,
        stat?.assists ?? 0,
        stat?.deaths ?? 0,
        stat?.damageDealt ?? 0,
      );
      agents.push(agent);
      tAgents.push(agent);
    }

    const bomb: BombWorldState = {
      status: 'carried',
      carrierId: null,
      pos: { x: 0, y: this._map.def.floorY, z: 0 },
      site: null,
      plantProgress: 0,
      planterId: null,
      defuseProgress: 0,
      defuserId: null,
      fuseRemaining: BOMB_FUSE_SECONDS,
      lastTickSecond: Math.floor(BOMB_FUSE_SECONDS),
    };

    if (this._config.mode === 'bomb_defusal' && tAgents.length > 0) {
      const carrier = tAgents[(round - 1) % tAgents.length]!;
      carrier.hasBomb = true;
      bomb.carrierId = carrier.id;
      bomb.pos = cloneVec3(carrier.pos);
    }

    return { agents, bomb };
  }

  private createInitialWorld(round: number, score: { CT: number; T: number }): WorldState {
    const { agents, bomb } = this.createRoundAgents(round);
    const roundTimeRemaining =
      this._config.mode === 'tdm'
        ? this._config.tdmTimeLimitSeconds
        : this._config.roundTimeSeconds;

    return {
      tick: 0,
      simTime: 0,
      mode: this._config.mode,
      mapId: this._map.def.id,
      phase: 'live',
      round,
      roundTimeRemaining,
      phaseTimer: 0,
      score: { CT: score.CT, T: score.T },
      roundWinner: null,
      roundEndReason: '',
      matchWinner: null,
      agents,
      bomb,
      projectiles: [],
      smokes: [],
      fires: [],
      droppedUtilities: [],
      recentFlashes: [],
      recentExplosions: [],
      recentSounds: [],
      recentTracers: [],
      killFeed: [],
    };
  }

  private startNextRound(): void {
    const prevStats = new Map<
      number,
      { kills: number; assists: number; deaths: number; damageDealt: number }
    >();
    for (let i = 0; i < this.world.agents.length; i++) {
      const a = this.world.agents[i]!;
      prevStats.set(a.id, {
        kills: a.kills,
        assists: a.assists,
        deaths: a.deaths,
        damageDealt: a.damageDealt,
      });
    }

    const nextRound = this.world.round + 1;
    const { agents, bomb } = this.createRoundAgents(nextRound, prevStats);

    this.soundBus.reset();
    this.teamIntel.reset();
    this.prevScopeInput.clear();
    this.fireReleaseLock.clear();
    this.lifeDamageByVictim.clear();

    this.world.round = nextRound;
    this.world.phase = 'live';
    this.world.phaseTimer = 0;
    this.world.roundWinner = null;
    this.world.roundEndReason = '';
    this.world.roundTimeRemaining = this._config.roundTimeSeconds;
    this.world.agents = agents;
    this.world.bomb = bomb;
    this.world.projectiles = [];
    this.world.smokes = [];
    this.world.fires = [];
    this.world.droppedUtilities = [];
    this.world.recentFlashes = [];
    this.world.recentExplosions = [];
    this.world.recentSounds = [];
    this.world.recentTracers = [];
  }

  private refreshAliveWeaponSpreads(): void {
    for (let i = 0; i < this.world.agents.length; i++) {
      const agent = this.world.agents[i]!;
      if (!agent.alive) continue;
      const spec = isWeaponId(agent.activeWeapon)
        ? WEAPON_SPECS[agent.activeWeapon]
        : WEAPON_SPECS.usp;
      agent.spreadCurrent = computeWeaponSpread(agent, spec);
    }
  }

  private separateOverlappingAgents(): void {
    const agents = this.world.agents;
    const minDistSq = MIN_AGENT_SEPARATION * MIN_AGENT_SEPARATION;

    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!;
      if (!a.alive) continue;

      for (let j = i + 1; j < agents.length; j++) {
        const b = agents[j]!;
        if (!b.alive) continue;
        if (Math.abs(a.pos.y - b.pos.y) > 1.5) continue;

        const dx = b.pos.x - a.pos.x;
        const dz = b.pos.z - a.pos.z;
        const dSq = dx * dx + dz * dz;
        if (dSq >= minDistSq) continue;

        let nx = 1;
        let nz = 0;
        let dist = 0;
        if (dSq > 1e-8) {
          dist = Math.sqrt(dSq);
          nx = dx / dist;
          nz = dz / dist;
        }

        const push = Math.min((MIN_AGENT_SEPARATION - dist) * 0.5, MAX_SEPARATION_PUSH_PER_TICK);
        const resA = this._map.resolveHorizontalMove(
          a.pos,
          -nx * push,
          -nz * push,
          AGENT_RADIUS,
          getAgentHeight(a.crouched),
        );
        const resB = this._map.resolveHorizontalMove(
          b.pos,
          nx * push,
          nz * push,
          AGENT_RADIUS,
          getAgentHeight(b.crouched),
        );

        a.pos.x = resA.x;
        a.pos.z = resA.z;
        a.zoneId = this._map.zoneAt(a.pos);

        b.pos.x = resB.x;
        b.pos.z = resB.z;
        b.zoneId = this._map.zoneAt(b.pos);
      }
    }
  }

  private dropOnDeath(victim: AgentState, emitSound: SoundEmitFn): void {
    victim.scopeLevel = 0;
    this.prevScopeInput.set(victim.id, false);
    const dropped = dropHighestValueUtility(
      victim,
      this.world.droppedUtilities,
      this.nextDroppedUtilityId,
      this.world.tick,
      this._map,
      emitSound,
    );
    if (dropped) {
      this.nextDroppedUtilityId += 1;
    }
  }

  private recordLifeDamage(victimId: number, attackerId: number, actualHpDamage: number): void {
    if (actualHpDamage <= 0 || victimId === attackerId) return;
    let map = this.lifeDamageByVictim.get(victimId);
    if (!map) {
      map = new Map<number, number>();
      this.lifeDamageByVictim.set(victimId, map);
    }
    map.set(attackerId, (map.get(attackerId) ?? 0) + actualHpDamage);
  }

  /**
   * CS2 assist rule: awards +1 assist to the single highest-damage opposing teammate
   * (excluding the killer) who dealt >= 40 actual HP damage to the victim during this life.
   */
  private awardAssistAndClearVictimDamage(victim: AgentState, killerId: number | null): void {
    const ledger = this.lifeDamageByVictim.get(victim.id);
    if (ledger) {
      let bestAssister: AgentState | null = null;
      let bestDmg = ASSIST_DAMAGE_THRESHOLD - 1e-6;
      for (const [attackerId, dmg] of ledger.entries()) {
        if (attackerId === killerId || dmg < ASSIST_DAMAGE_THRESHOLD) continue;
        const cand = this.findAgentById(attackerId);
        if (!cand || cand.team === victim.team) continue;
        if (dmg > bestDmg + 1e-6 || (Math.abs(dmg - bestDmg) <= 1e-6 && (!bestAssister || cand.id < bestAssister.id))) {
          bestDmg = dmg;
          bestAssister = cand;
        }
      }
      if (bestAssister) {
        bestAssister.assists += 1;
      }
      this.lifeDamageByVictim.delete(victim.id);
    }
  }

  private handleAgentKilled(
    killer: AgentState,
    victim: AgentState,
    weapon: WeaponId,
    headshot: boolean,
    emitSound: SoundEmitFn,
  ): void {
    this.awardAssistAndClearVictimDamage(victim, killer.id);
    this.world.killFeed.push({
      tick: this.world.tick,
      simTime: this.world.simTime,
      killerId: killer.id,
      killerName: killer.name,
      victimId: victim.id,
      victimName: victim.name,
      weapon,
      headshot,
    });
    if (this.world.killFeed.length > MAX_KILL_FEED_ITEMS) {
      this.world.killFeed.splice(0, this.world.killFeed.length - MAX_KILL_FEED_ITEMS);
    }

    this.teamIntel.clearTarget(victim.id);
    this.dropOnDeath(victim, emitSound);

    if (this._config.mode === 'tdm') {
      this.world.score[killer.team] += 1;
      victim.respawnTimer = RESPAWN_DELAY_SECONDS;
    }
  }

  private handleUtilityKill(
    owner: AgentState | null,
    victim: AgentState,
    weapon: 'molotov' | 'he',
    emitSound: SoundEmitFn,
  ): void {
    this.awardAssistAndClearVictimDamage(victim, owner ? owner.id : null);
    this.world.killFeed.push({
      tick: this.world.tick,
      simTime: this.world.simTime,
      killerId: owner ? owner.id : null,
      killerName: owner ? owner.name : weapon === 'molotov' ? 'Molotov' : 'HE',
      victimId: victim.id,
      victimName: victim.name,
      weapon,
      headshot: false,
    });
    if (this.world.killFeed.length > MAX_KILL_FEED_ITEMS) {
      this.world.killFeed.splice(0, this.world.killFeed.length - MAX_KILL_FEED_ITEMS);
    }

    this.teamIntel.clearTarget(victim.id);
    this.dropOnDeath(victim, emitSound);

    if (this._config.mode === 'tdm') {
      if (owner && owner.team !== victim.team) {
        this.world.score[owner.team] += 1;
      }
      victim.respawnTimer = RESPAWN_DELAY_SECONDS;
    }
  }

  private handleEnvironmentKill(
    victim: AgentState,
    weapon: 'bomb',
    emitSound: SoundEmitFn,
  ): void {
    this.lifeDamageByVictim.delete(victim.id);
    this.world.killFeed.push({
      tick: this.world.tick,
      simTime: this.world.simTime,
      killerId: null,
      killerName: 'C4',
      victimId: victim.id,
      victimName: victim.name,
      weapon,
      headshot: false,
    });
    if (this.world.killFeed.length > MAX_KILL_FEED_ITEMS) {
      this.world.killFeed.splice(0, this.world.killFeed.length - MAX_KILL_FEED_ITEMS);
    }
    this.teamIntel.clearTarget(victim.id);
    this.dropOnDeath(victim, emitSound);
  }

  private pruneRecentEffects(tickRate: number): void {
    const tracerCutoff = this.world.tick - Math.max(1, Math.round(0.35 * tickRate));
    if (this.world.recentTracers.length > 0) {
      this.world.recentTracers = this.world.recentTracers.filter((t) => t.tick >= tracerCutoff);
    }

    const flashCutoff = this.world.tick - Math.max(1, Math.round(0.5 * tickRate));
    if (this.world.recentFlashes.length > 0) {
      this.world.recentFlashes = this.world.recentFlashes.filter((f) => f.tick >= flashCutoff);
    }
    if (this.world.recentExplosions.length > 0) {
      this.world.recentExplosions = this.world.recentExplosions.filter(
        (e) => e.tick >= flashCutoff,
      );
    }
  }
}
