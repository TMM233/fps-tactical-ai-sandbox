import type { WeaponId } from '../types/common.js';
import type { WorldState } from '../types/world.js';

const FNV_PRIME_32 = 0x01000193;
const FNV_OFFSET_A = 0x811c9dc5;
const FNV_OFFSET_B = 0x6c62272e;
const LANE_B_SALT = 0x9e3779b9;

const WEAPON_ORDER: readonly WeaponId[] = Object.freeze([
  'ak47',
  'm4a1',
  'awp',
  'usp',
  'knife',
]);

class DualFnv1aHasher {
  private h1 = FNV_OFFSET_A;
  private h2 = FNV_OFFSET_B;

  mixInt(value: number): void {
    const v1 = value | 0;
    this.h1 = Math.imul(this.h1 ^ (v1 & 0xff), FNV_PRIME_32);
    this.h1 = Math.imul(this.h1 ^ ((v1 >>> 8) & 0xff), FNV_PRIME_32);
    this.h1 = Math.imul(this.h1 ^ ((v1 >>> 16) & 0xff), FNV_PRIME_32);
    this.h1 = Math.imul(this.h1 ^ ((v1 >>> 24) & 0xff), FNV_PRIME_32);

    const v2 = (v1 ^ LANE_B_SALT) | 0;
    this.h2 = Math.imul(this.h2 ^ (v2 & 0xff), FNV_PRIME_32);
    this.h2 = Math.imul(this.h2 ^ ((v2 >>> 8) & 0xff), FNV_PRIME_32);
    this.h2 = Math.imul(this.h2 ^ ((v2 >>> 16) & 0xff), FNV_PRIME_32);
    this.h2 = Math.imul(this.h2 ^ ((v2 >>> 24) & 0xff), FNV_PRIME_32);
  }

  mixQuant(value: number, scale: number): void {
    if (!Number.isFinite(value)) {
      this.mixInt(0x7fffffff);
      return;
    }
    this.mixInt(Math.round(value * scale) | 0);
  }

  mixString(text: string): void {
    this.mixInt(text.length);
    for (let i = 0; i < text.length; i++) {
      this.mixInt(text.charCodeAt(i));
    }
  }

  digest(): string {
    const lo = (this.h1 >>> 0).toString(16).padStart(8, '0');
    const hi = (this.h2 >>> 0).toString(16).padStart(8, '0');
    return lo + hi;
  }
}

/**
 * Computes a deterministic 16-character hexadecimal FNV-1a (dual 32-bit) digest
 * over all simulation-relevant quantized fields of `WorldState`.
 */
export function computeWorldStateHash(world: WorldState): string {
  const h = new DualFnv1aHasher();

  // Match / round header
  h.mixInt(world.tick);
  h.mixString(world.mode);
  h.mixString(world.phase);
  h.mixInt(world.round);
  h.mixQuant(world.roundTimeRemaining, 1000);
  h.mixQuant(world.phaseTimer, 1000);
  h.mixInt(world.score.CT);
  h.mixInt(world.score.T);
  h.mixString(world.roundWinner ?? '');
  h.mixString(world.matchWinner ?? '');

  // Bomb state
  const b = world.bomb;
  h.mixString(b.status);
  h.mixInt(b.carrierId ?? -1);
  h.mixString(b.site ?? '');
  h.mixQuant(b.pos.x, 1000);
  h.mixQuant(b.pos.y, 1000);
  h.mixQuant(b.pos.z, 1000);
  h.mixQuant(b.plantProgress, 10000);
  h.mixInt(b.planterId ?? -1);
  h.mixQuant(b.defuseProgress, 10000);
  h.mixInt(b.defuserId ?? -1);
  h.mixQuant(b.fuseRemaining, 1000);

  // Active smokes
  h.mixInt(world.smokes.length);
  for (let i = 0; i < world.smokes.length; i++) {
    const s = world.smokes[i]!;
    h.mixInt(s.id);
    h.mixInt(s.ownerId);
    h.mixQuant(s.pos.x, 1000);
    h.mixQuant(s.pos.y, 1000);
    h.mixQuant(s.pos.z, 1000);
    h.mixQuant(s.radius, 1000);
    h.mixQuant(s.remainingSeconds, 1000);
    h.mixQuant(s.bloomProgress, 1000);
  }

  // Active fire zones
  h.mixInt(world.fires.length);
  for (let i = 0; i < world.fires.length; i++) {
    const f = world.fires[i]!;
    h.mixInt(f.id);
    h.mixInt(f.ownerId);
    h.mixString(f.team);
    h.mixQuant(f.pos.x, 1000);
    h.mixQuant(f.pos.y, 1000);
    h.mixQuant(f.pos.z, 1000);
    h.mixQuant(f.radius, 1000);
    h.mixQuant(f.remainingSeconds, 1000);
  }

  // Ground dropped utilities
  h.mixInt(world.droppedUtilities.length);
  for (let i = 0; i < world.droppedUtilities.length; i++) {
    const d = world.droppedUtilities[i]!;
    h.mixInt(d.id);
    h.mixString(d.kind);
    h.mixQuant(d.pos.x, 1000);
    h.mixQuant(d.pos.y, 1000);
    h.mixQuant(d.pos.z, 1000);
    h.mixInt(d.droppedByAgentId);
    h.mixInt(d.droppedAtTick);
    h.mixString(d.source);
  }

  // Active projectiles
  h.mixInt(world.projectiles.length);
  for (let i = 0; i < world.projectiles.length; i++) {
    const p = world.projectiles[i]!;
    h.mixInt(p.id);
    h.mixString(p.kind);
    h.mixInt(p.ownerId);
    h.mixQuant(p.pos.x, 1000);
    h.mixQuant(p.pos.y, 1000);
    h.mixQuant(p.pos.z, 1000);
    h.mixQuant(p.vel.x, 1000);
    h.mixQuant(p.vel.y, 1000);
    h.mixQuant(p.vel.z, 1000);
    h.mixQuant(p.fuseRemaining, 1000);
    h.mixInt(p.bounces);
  }

  // Agents
  h.mixInt(world.agents.length);
  for (let i = 0; i < world.agents.length; i++) {
    const a = world.agents[i]!;
    h.mixInt(a.id);
    h.mixString(a.team);
    h.mixInt(a.alive ? 1 : 0);
    h.mixQuant(a.pos.x, 1000);
    h.mixQuant(a.pos.y, 1000);
    h.mixQuant(a.pos.z, 1000);
    h.mixQuant(a.vel.x, 1000);
    h.mixQuant(a.vel.y, 1000);
    h.mixQuant(a.vel.z, 1000);
    h.mixQuant(a.yaw, 10000);
    h.mixQuant(a.pitch, 10000);
    h.mixQuant(a.hp, 100);
    h.mixQuant(a.armor, 100);
    h.mixInt(a.crouched ? 1 : 0);
    h.mixInt(a.grounded ? 1 : 0);
    h.mixInt(a.hasBomb ? 1 : 0);
    h.mixInt(a.hasDefuseKit ? 1 : 0);
    h.mixInt(a.kills);
    h.mixInt(a.assists);
    h.mixInt(a.deaths);
    h.mixQuant(a.damageDealt, 100);
    h.mixInt(a.activeSlot);
    h.mixString(a.activeWeapon);
    h.mixInt(a.scopeLevel);
    h.mixInt(a.smokes);
    h.mixInt(a.flashes);
    h.mixInt(a.molotovs);
    h.mixInt(a.hes);
    h.mixQuant(a.flashBlindness, 1000);
    h.mixQuant(a.respawnTimer, 1000);
    h.mixQuant(a.spawnProtection, 1000);

    for (let w = 0; w < WEAPON_ORDER.length; w++) {
      const gun = a.guns[WEAPON_ORDER[w]!];
      h.mixInt(gun.ammo);
      h.mixInt(gun.reserve);
      h.mixQuant(gun.reloadLeft, 1000);
    }
  }

  return h.digest();
}
