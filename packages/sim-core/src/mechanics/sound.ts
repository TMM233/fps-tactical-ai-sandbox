import { TICK_RATE } from '../types/common.js';
import type { SoundKind, Team, Vec3 } from '../types/common.js';
import type { MapBackend } from '../types/map.js';
import type { HeardSoundInfo } from '../types/observation.js';
import type { WorldSoundEvent } from '../types/world.js';
import type { SeededRng } from '../math/rng.js';
import { angleDiff, clamp, cloneVec3, dist3D, wrapAngle, yawToTarget } from '../math/vec.js';

export const SOUND_RADII: Readonly<Record<SoundKind, number>> = Object.freeze({
  footstep: 20,
  gunshot: 58,
  reload: 14,
  plant_start: 22,
  plant_complete: 28,
  defuse_start: 20,
  bomb_tick: 24,
  smoke_bloom: 26,
  flash_pop: 32,
  utility_bounce: 15,
  molotov_ignite: 28,
  he_explode: 48,
  smoke_extinguish: 24,
  utility_drop: 10,
  utility_pickup: 10,
});

export const AWP_GUNSHOT_SOUND_RADIUS = 72;

/** Wall occlusion keeps 65% of effective radius/loudness (~35% attenuation). */
export const SOUND_OCCLUSION_FACTOR = 0.65;

export interface SoundEmitPayload {
  kind: SoundKind;
  sourceAgentId: number | null;
  sourceTeam: Team | null;
  pos: Vec3;
  radius?: number;
  loudness?: number;
}

export type SoundEmitFn = (payload: SoundEmitPayload) => void;

export interface ListenerSoundOptions {
  excludeAgentId?: number;
  maxAgeTicks?: number;
  tickRate?: number;
}

/**
 * Instance-scoped deterministic sound event bus.
 * Holds zero module-level global state so every simulation instance is isolated.
 */
export class SoundBus {
  private events: WorldSoundEvent[] = [];
  private nextId = 1;

  reset(): void {
    this.events = [];
    this.nextId = 1;
  }

  emit(tick: number, simTime: number, payload: SoundEmitPayload): WorldSoundEvent {
    const event: WorldSoundEvent = {
      id: this.nextId++,
      tick,
      simTime,
      kind: payload.kind,
      sourceAgentId: payload.sourceAgentId,
      sourceTeam: payload.sourceTeam,
      pos: cloneVec3(payload.pos),
      radius: payload.radius ?? SOUND_RADII[payload.kind],
      loudness: clamp(payload.loudness ?? 1, 0, 1),
    };
    this.events.push(event);
    return event;
  }

  /** Returns a lightweight callback bound to a specific tick & simTime. */
  createEmitter(tick: number, simTime: number): SoundEmitFn {
    return (payload: SoundEmitPayload): void => {
      this.emit(tick, simTime, payload);
    };
  }

  /** Removes all sound events strictly older than `minTick`. */
  pruneOlderThan(minTick: number): void {
    if (this.events.length === 0) return;
    let firstKeep = 0;
    while (firstKeep < this.events.length && this.events[firstKeep]!.tick < minTick) {
      firstKeep++;
    }
    if (firstKeep > 0) {
      this.events.splice(0, firstKeep);
    }
  }

  getAllEvents(): readonly WorldSoundEvent[] {
    return this.events;
  }

  getEventsAtTick(tick: number): WorldSoundEvent[] {
    const out: WorldSoundEvent[] = [];
    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i]!;
      if (e.tick === tick) out.push(e);
    }
    return out;
  }

  /**
   * Computes realistic, partially-observable heard sounds for a listener.
   * Walls attenuate effective sound radius & loudness by ~35% rather than silencing completely,
   * and directional/distance estimates include deterministic Gaussian perceptual noise.
   */
  getSoundsForListener(
    listenerPos: Readonly<Vec3>,
    listenerYaw: number,
    map: MapBackend,
    currentTick: number,
    rng: SeededRng,
    options?: ListenerSoundOptions,
  ): HeardSoundInfo[] {
    const tickRate = options?.tickRate ?? TICK_RATE;
    const maxAgeTicks = options?.maxAgeTicks ?? tickRate * 2;
    const excludeAgentId = options?.excludeAgentId;
    const heard: HeardSoundInfo[] = [];

    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i]!;
      if (e.tick > currentTick) continue;
      const ageTicks = currentTick - e.tick;
      if (ageTicks > maxAgeTicks) continue;
      if (excludeAgentId !== undefined && e.sourceAgentId === excludeAgentId) continue;

      const dist = dist3D(listenerPos, e.pos);
      // Fast upper-bound reject before raycasting wall occlusion
      if (dist > e.radius) continue;

      const occluded = !map.hasLineOfSight(listenerPos, e.pos);
      const effRadius = occluded ? e.radius * SOUND_OCCLUSION_FACTOR : e.radius;
      if (dist > effRadius) continue;

      const ageSeconds = ageTicks / tickRate;
      const distFactor = clamp(1 - dist / effRadius, 0.05, 1);
      const ageFactor = clamp(1 - ageSeconds / (maxAgeTicks / tickRate + 0.2), 0.15, 1);
      const occlusionLoudness = occluded ? SOUND_OCCLUSION_FACTOR : 1;
      const intensity = clamp(e.loudness * distFactor * occlusionLoudness * ageFactor, 0, 1);

      const trueBearing = yawToTarget(listenerPos, e.pos);
      const angNoiseStd = occluded ? 0.13 : 0.055;
      const distNoiseStd = occluded ? 0.14 : 0.065;
      const noisyBearing = wrapAngle(trueBearing + rng.gaussian() * angNoiseStd);
      const relativeBearing = angleDiff(listenerYaw, noisyBearing);
      const estimatedDistance = Math.max(0.5, dist * (1 + rng.gaussian() * distNoiseStd));

      const estimatedPos: Vec3 = {
        x: listenerPos.x - Math.sin(noisyBearing) * estimatedDistance,
        y: e.pos.y,
        z: listenerPos.z - Math.cos(noisyBearing) * estimatedDistance,
      };

      heard.push({
        id: e.id,
        tick: e.tick,
        ageSeconds,
        kind: e.kind,
        relativeBearing,
        estimatedDistance,
        estimatedPos,
        intensity,
      });
    }

    heard.sort((a, b) => (b.intensity !== a.intensity ? b.intensity - a.intensity : b.id - a.id));
    return heard;
  }
}
