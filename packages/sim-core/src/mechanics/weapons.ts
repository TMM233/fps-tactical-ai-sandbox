import type { EquipSlot, UtilityId, WeaponId } from '../types/common.js';
import type { AgentState, GunState } from '../types/world.js';

export interface WeaponSpec {
  readonly id: WeaponId;
  readonly name: string;
  readonly slot: 1 | 2 | 3;
  readonly automatic: boolean;
  readonly damage: number;
  readonly headMultiplier: number;
  readonly chestMultiplier: number;
  readonly abdomenMultiplier: number;
  readonly limbMultiplier: number;
  readonly fireInterval: number; // seconds between shots
  readonly magazine: number;
  readonly reserve: number;
  readonly reloadSeconds: number;
  readonly baseSpread: number; // radians std dev when stationary & standing
  readonly moveSpreadPenalty: number; // radians added at full running speed
  readonly recoilPerShot: number;
  readonly recoilMax: number;
  readonly recoilDecayPerSec: number;
  readonly moveSpeedMultiplier: number;
  readonly range: number; // max effective raycast range in meters
  readonly soundRadius: number; // audible distance in meters
  readonly penetrationPower: number; // CS2-style wallbang penetration power (0 = cannot penetrate)
}

/**
 * Competitive tactical FPS weapon table.
 * Armor absorbs 35% of raw damage (leaving 65% HP damage against full armor):
 * - AK-47: 40 * 4.0 = 160 raw head -> 104 HP vs armor (guaranteed 1-tap headshot!)
 * - M4A1:  34 * 4.0 = 136 raw head -> 88.4 HP vs armor (crisp 2-tap / 1 HS + 1 body, 667 RPM)
 * - AWP:  165 * 1.0 = 165 raw chest -> 107.25 HP vs armor (lethal body/head, slow move & bolt)
 * - USP:   30 * 3.6 = 108 raw head -> 70.2 HP vs armor (1-tap unarmored, reliable 2-tap armored)
 * - Knife: 55 melee damage, max movement speed, no ammo consumption
 */
export const WEAPON_SPECS: Readonly<Record<WeaponId, WeaponSpec>> = Object.freeze({
  ak47: Object.freeze({
    id: 'ak47',
    name: 'AK-47',
    slot: 1,
    automatic: true,
    damage: 40,
    headMultiplier: 4.0,
    chestMultiplier: 1.0,
    abdomenMultiplier: 1.15,
    limbMultiplier: 0.75,
    fireInterval: 0.1,
    magazine: 30,
    reserve: 90,
    reloadSeconds: 2.4,
    baseSpread: 0.0068, // CS2-authentic AK-47 first-shot spread (~6.8 mrad: crisp 0-25m, yields long-range edge to M4A1/AWP)
    moveSpreadPenalty: 0.055,
    recoilPerShot: 0.014,
    recoilMax: 0.085,
    recoilDecayPerSec: 0.26,
    moveSpeedMultiplier: 0.86,
    range: 105,
    soundRadius: 58,
    penetrationPower: 2.0,
  }),
  m4a1: Object.freeze({
    id: 'm4a1',
    name: 'M4A1',
    slot: 1,
    automatic: true,
    damage: 34,
    headMultiplier: 4.0,
    chestMultiplier: 1.0,
    abdomenMultiplier: 1.15,
    limbMultiplier: 0.75,
    fireInterval: 0.09,
    magazine: 30,
    reserve: 90,
    reloadSeconds: 2.2,
    baseSpread: 0.0052, // Tighter than AK-47 (5.2 mrad), still meaningfully wider than scoped AWP (1.0 mrad) at 35m+
    moveSpreadPenalty: 0.048,
    recoilPerShot: 0.011,
    recoilMax: 0.068,
    recoilDecayPerSec: 0.24,
    moveSpeedMultiplier: 0.9,
    range: 105,
    soundRadius: 58,
    penetrationPower: 1.95,
  }),
  awp: Object.freeze({
    id: 'awp',
    name: 'AWP',
    slot: 1,
    automatic: false,
    damage: 165,
    headMultiplier: 2.5,
    chestMultiplier: 1.0,
    abdomenMultiplier: 1.15,
    limbMultiplier: 0.68,
    fireInterval: 1.45,
    magazine: 5,
    reserve: 30,
    reloadSeconds: 3.2,
    baseSpread: 0.0012,
    moveSpreadPenalty: 0.095,
    recoilPerShot: 0.04,
    recoilMax: 0.1,
    recoilDecayPerSec: 0.14,
    moveSpeedMultiplier: 0.78,
    range: 145,
    soundRadius: 72,
    penetrationPower: 2.5,
  }),
  usp: Object.freeze({
    id: 'usp',
    name: 'USP-S',
    slot: 2,
    automatic: false,
    damage: 30,
    headMultiplier: 3.6,
    chestMultiplier: 1.0,
    abdomenMultiplier: 1.1,
    limbMultiplier: 0.75,
    fireInterval: 0.17,
    magazine: 12,
    reserve: 48,
    reloadSeconds: 1.8,
    baseSpread: 0.0065,
    moveSpreadPenalty: 0.032,
    recoilPerShot: 0.012,
    recoilMax: 0.055,
    recoilDecayPerSec: 0.22,
    moveSpeedMultiplier: 0.96,
    range: 75,
    soundRadius: 46,
    penetrationPower: 1.0,
  }),
  knife: Object.freeze({
    id: 'knife',
    name: 'Knife',
    slot: 3,
    automatic: false,
    damage: 55,
    headMultiplier: 1.4,
    chestMultiplier: 1.0,
    abdomenMultiplier: 1.0,
    limbMultiplier: 0.85,
    fireInterval: 0.45,
    magazine: 1,
    reserve: 0,
    reloadSeconds: 0,
    baseSpread: 0,
    moveSpreadPenalty: 0,
    recoilPerShot: 0,
    recoilMax: 0,
    recoilDecayPerSec: 1.0,
    moveSpeedMultiplier: 1.0,
    range: 2.35,
    soundRadius: 10,
    penetrationPower: 0,
  }),
});

export function isWeaponId(value: WeaponId | UtilityId): value is WeaponId {
  return (
    value === 'ak47' ||
    value === 'm4a1' ||
    value === 'awp' ||
    value === 'usp' ||
    value === 'knife'
  );
}

export function isUtilityId(value: WeaponId | UtilityId): value is UtilityId {
  return (
    value === 'smoke' ||
    value === 'flash' ||
    value === 'molotov' ||
    value === 'he'
  );
}

/** Resolves the equipped weapon/utility ID corresponding to an equipment slot (1..7). */
export function resolveEquipSlot(
  agent: Pick<AgentState, 'primaryWeapon'>,
  slot: EquipSlot,
): WeaponId | UtilityId {
  switch (slot) {
    case 1:
      return agent.primaryWeapon;
    case 2:
      return 'usp';
    case 3:
      return 'knife';
    case 4:
      return 'smoke';
    case 5:
      return 'flash';
    case 6:
      return 'molotov';
    case 7:
      return 'he';
  }
}

/** Creates a fresh, isolated per-agent gun state map initialized to full ammo. */
export function createInitialGuns(): Record<WeaponId, GunState> {
  return {
    ak47: {
      ammo: WEAPON_SPECS.ak47.magazine,
      reserve: WEAPON_SPECS.ak47.reserve,
      cooldown: 0,
      reloadLeft: 0,
    },
    m4a1: {
      ammo: WEAPON_SPECS.m4a1.magazine,
      reserve: WEAPON_SPECS.m4a1.reserve,
      cooldown: 0,
      reloadLeft: 0,
    },
    awp: {
      ammo: WEAPON_SPECS.awp.magazine,
      reserve: WEAPON_SPECS.awp.reserve,
      cooldown: 0,
      reloadLeft: 0,
    },
    usp: {
      ammo: WEAPON_SPECS.usp.magazine,
      reserve: WEAPON_SPECS.usp.reserve,
      cooldown: 0,
      reloadLeft: 0,
    },
    knife: {
      ammo: WEAPON_SPECS.knife.magazine,
      reserve: WEAPON_SPECS.knife.reserve,
      cooldown: 0,
      reloadLeft: 0,
    },
  };
}
