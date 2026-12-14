import { BUY_ITEM_IDS } from './common.js';
import type { BuyItemId, EquipSlot } from './common.js';

export function isBuyItemId(value: unknown): value is BuyItemId {
  return typeof value === 'string' && (BUY_ITEM_IDS as readonly string[]).includes(value);
}

/**
 * Canonical tick-level action interface shared identically by:
 * - Human players (keyboard + mouse adapter)
 * - Rule-based / Demo-calibrated Bots
 * - Future PPO / Multimodal RL Agents
 */
export interface AgentAction {
  moveForward: number; // [-1, 1]
  moveRight: number; // [-1, 1]
  turnYaw: number; // radians delta this tick (clamped by engine max angular rate)
  turnPitch: number; // radians delta this tick (clamped by engine max angular rate)
  walk: boolean; // Shift quiet walk (zero footstep sound)
  crouch: boolean;
  jump: boolean;
  fire: boolean;
  reload: boolean;
  interact: boolean; // plant or defuse bomb
  equipSlot: EquipSlot | 0; // 0 = keep current slot, 1..7 = switch
  dropUtility?: boolean; // drop active equipped utility (or highest/selected utility) on ground for teammates
  scope?: boolean; // rising-edge toggle for sniper scope zoom (0 -> 1 -> 2 -> 0)
  buyItem?: BuyItemId; // one-shot shop purchase / primary weapon swap (B menu)
}

export const EMPTY_ACTION: Readonly<AgentAction> = Object.freeze({
  moveForward: 0,
  moveRight: 0,
  turnYaw: 0,
  turnPitch: 0,
  walk: false,
  crouch: false,
  jump: false,
  fire: false,
  reload: false,
  interact: false,
  equipSlot: 0,
  dropUtility: false,
  scope: false,
});

export const MAX_TURN_YAW_PER_TICK = 0.28; // ~16 deg/tick @ 64Hz -> fast flicks allowed, instant 180 snap prevented
export const MAX_TURN_PITCH_PER_TICK = 0.22;

export function cloneEmptyAction(): AgentAction {
  return { ...EMPTY_ACTION };
}

export function sanitizeAction(raw: Partial<AgentAction> | undefined): AgentAction {
  if (!raw) return cloneEmptyAction();
  const clamp = (v: number, lo: number, hi: number): number =>
    Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0;
  const slot = raw.equipSlot ?? 0;
  const validSlot: EquipSlot | 0 =
    slot === 1 ||
    slot === 2 ||
    slot === 3 ||
    slot === 4 ||
    slot === 5 ||
    slot === 6 ||
    slot === 7
      ? slot
      : 0;
  return {
    moveForward: clamp(raw.moveForward ?? 0, -1, 1),
    moveRight: clamp(raw.moveRight ?? 0, -1, 1),
    turnYaw: clamp(raw.turnYaw ?? 0, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK),
    turnPitch: clamp(raw.turnPitch ?? 0, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK),
    walk: Boolean(raw.walk),
    crouch: Boolean(raw.crouch),
    jump: Boolean(raw.jump),
    fire: Boolean(raw.fire),
    reload: Boolean(raw.reload),
    interact: Boolean(raw.interact),
    equipSlot: validSlot,
    dropUtility: Boolean(raw.dropUtility),
    scope: Boolean(raw.scope),
    ...(isBuyItemId(raw.buyItem) ? { buyItem: raw.buyItem } : {}),
  };
}
