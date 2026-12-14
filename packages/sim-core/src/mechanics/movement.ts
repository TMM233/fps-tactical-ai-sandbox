import { MAX_TURN_PITCH_PER_TICK, MAX_TURN_YAW_PER_TICK } from '../types/action.js';
import type { AgentAction } from '../types/action.js';
import type { Vec3 } from '../types/common.js';
import type { MapBackend } from '../types/map.js';
import type { AgentState } from '../types/world.js';
import { STEP_HEIGHT } from '../map/mapBackend.js';
import { clamp, cloneVec3, wrapAngle } from '../math/vec.js';
import { SOUND_RADII } from './sound.js';
import type { SoundEmitFn } from './sound.js';
import { isWeaponId, WEAPON_SPECS } from './weapons.js';

export const AGENT_RADIUS = 0.36;
export const STAND_HEIGHT = 1.80;
export const CROUCH_HEIGHT = 1.25;
export const STAND_EYE_HEIGHT = 1.62;
export const CROUCH_EYE_HEIGHT = 1.10;

/**
 * Horizontal speed (m/s) at or below which a grounded agent is considered
 * counter-strafed and achieves zero movement spread penalty.
 */
export const COUNTER_STRAFE_SPEED_THRESHOLD = 1.15;

export const RUN_SPEED = 5.2;
export const WALK_SPEED = 2.7;
export const CROUCH_SPEED = 2.0;
export const SCOPED_MOVE_SPEED = 2.2;
export const JUMP_VELOCITY = 5.2;
export const GRAVITY = 15.0;
export const FOOTSTEP_INTERVAL = 0.36;

const MAX_PITCH_RAD = 1.45;
const GROUND_ACCEL = 32.0;
const COUNTER_STRAFE_DECEL = 42.0; // Stops from ~4.5 m/s in ~0.10s when reversing input
const PASSIVE_FRICTION_BASE = 14.0;
const PASSIVE_FRICTION_DRAG = 2.5;
const AIR_ACCEL = 6.5;
const FOOTSTEP_SPEED_THRESHOLD = 2.95;

export function getAgentHeight(crouched: boolean): number {
  return crouched ? CROUCH_HEIGHT : STAND_HEIGHT;
}

export function getAgentEyeHeight(crouched: boolean): number {
  return crouched ? CROUCH_EYE_HEIGHT : STAND_EYE_HEIGHT;
}

export function getAgentEyePos(agent: Pick<AgentState, 'pos' | 'crouched'>): Vec3 {
  return {
    x: agent.pos.x,
    y: agent.pos.y + getAgentEyeHeight(agent.crouched),
    z: agent.pos.z,
  };
}

/**
 * Updates agent view orientation, tactical movement physics (run, Shift quiet walk,
 * crouch, jump, CS-style counter-strafing), map collision/ramp stepping, zone tracking,
 * and footstep sound emission.
 */
export function updateAgentMovement(
  agent: AgentState,
  action: AgentAction,
  map: MapBackend,
  dt: number,
  emitSound?: SoundEmitFn,
): void {
  if (!agent.alive || dt <= 0) return;

  // 1. Apply clamped angular input
  const dYaw = clamp(action.turnYaw, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK);
  const dPitch = clamp(action.turnPitch, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK);
  agent.yaw = wrapAngle(agent.yaw + dYaw);
  agent.pitch = clamp(agent.pitch + dPitch, -MAX_PITCH_RAD, MAX_PITCH_RAD);

  // 2. Stance & weapon speed cap
  agent.crouched = Boolean(action.crouch);
  agent.walking = Boolean(action.walk) && !agent.crouched;

  const weaponMult = isWeaponId(agent.activeWeapon)
    ? WEAPON_SPECS[agent.activeWeapon].moveSpeedMultiplier
    : 0.98;
  const baseMaxSpeed = agent.crouched
    ? CROUCH_SPEED
    : agent.walking
      ? WALK_SPEED
      : RUN_SPEED;
  let maxSpeed = baseMaxSpeed * weaponMult;
  if (agent.scopeLevel > 0) {
    maxSpeed = Math.min(maxSpeed, SCOPED_MOVE_SPEED);
  }

  // 3. Wish movement vector in XZ (strict right-handed Y-up convention)
  const fwdX = -Math.sin(agent.yaw);
  const fwdZ = -Math.cos(agent.yaw);
  const rightX = Math.cos(agent.yaw);
  const rightZ = -Math.sin(agent.yaw);

  const inFwd = clamp(action.moveForward, -1, 1);
  const inRight = clamp(action.moveRight, -1, 1);
  let wishX = fwdX * inFwd + rightX * inRight;
  let wishZ = fwdZ * inFwd + rightZ * inRight;
  let wishLen = Math.sqrt(wishX * wishX + wishZ * wishZ);
  let wishDirX = 0;
  let wishDirZ = 0;

  if (wishLen > 1e-4) {
    wishDirX = wishX / wishLen;
    wishDirZ = wishZ / wishLen;
    if (wishLen > 1) {
      wishX = wishDirX;
      wishZ = wishDirZ;
      wishLen = 1;
    }
  } else {
    wishX = 0;
    wishZ = 0;
    wishLen = 0;
  }

  // 4. Horizontal acceleration / counter-strafing deceleration / friction
  let vx = agent.vel.x;
  let vz = agent.vel.z;
  const speed = Math.sqrt(vx * vx + vz * vz);

  if (agent.grounded) {
    if (wishLen > 0.05) {
      const align = speed > 0.1 ? (vx * wishDirX + vz * wishDirZ) / speed : 1;

      if (speed > 0.2 && align < -0.25) {
        // Counter-strafing: strong braking force toward 0 along opposing input
        const brake = (COUNTER_STRAFE_DECEL + speed * 2.0) * dt;
        if (brake >= speed) {
          // Crossed zero cleanly on this tick without sudden opposite overshoot
          const rem = Math.min(maxSpeed, (brake - speed) * 0.4);
          vx = wishDirX * rem;
          vz = wishDirZ * rem;
        } else {
          const factor = (speed - brake) / speed;
          vx = vx * factor + wishDirX * GROUND_ACCEL * 0.25 * dt;
          vz = vz * factor + wishDirZ * GROUND_ACCEL * 0.25 * dt;
        }
      } else {
        // Crisp directional acceleration + perpendicular damping
        const targetVx = wishX * maxSpeed;
        const targetVz = wishZ * maxSpeed;
        const dvx = targetVx - vx;
        const dvz = targetVz - vz;
        const dvLen = Math.sqrt(dvx * dvx + dvz * dvz);
        const maxDelta = GROUND_ACCEL * dt;
        if (dvLen <= maxDelta) {
          vx = targetVx;
          vz = targetVz;
        } else {
          const inv = maxDelta / dvLen;
          vx += dvx * inv;
          vz += dvz * inv;
        }
      }

      // Enforce stance/weapon max speed cap
      const newSpeed = Math.sqrt(vx * vx + vz * vz);
      if (newSpeed > maxSpeed) {
        const capDrop = Math.max(newSpeed - maxSpeed, 0);
        const trim = Math.min(capDrop, COUNTER_STRAFE_DECEL * dt);
        const scale = (newSpeed - trim) / newSpeed;
        vx *= scale;
        vz *= scale;
      }
    } else if (speed > 1e-4) {
      // Passive friction deceleration (noticeably slower than active counter-strafing)
      const drop = (PASSIVE_FRICTION_BASE + speed * PASSIVE_FRICTION_DRAG) * dt;
      const newSpeed = Math.max(0, speed - drop);
      const scale = newSpeed / speed;
      vx *= scale;
      vz *= scale;
    } else {
      vx = 0;
      vz = 0;
    }
  } else {
    // Limited air control while airborne
    if (wishLen > 0.05) {
      vx += wishDirX * AIR_ACCEL * dt;
      vz += wishDirZ * AIR_ACCEL * dt;
      const airSpeed = Math.sqrt(vx * vx + vz * vz);
      const airCap = Math.max(speed, maxSpeed);
      if (airSpeed > airCap && airSpeed > 1e-4) {
        const scale = airCap / airSpeed;
        vx *= scale;
        vz *= scale;
      }
    }
  }

  agent.vel.x = vx;
  agent.vel.z = vz;

  // 5. Jump & gravity
  if (action.jump && agent.grounded) {
    agent.vel.y = JUMP_VELOCITY;
    agent.grounded = false;
  }
  if (!agent.grounded) {
    agent.vel.y -= GRAVITY * dt;
  }

  // 6. Resolve horizontal collision + ramp stepping
  const height = getAgentHeight(agent.crouched);
  const desiredDx = agent.vel.x * dt;
  const desiredDz = agent.vel.z * dt;
  const resolved = map.resolveHorizontalMove(agent.pos, desiredDx, desiredDz, AGENT_RADIUS, height);

  const actualDx = resolved.x - agent.pos.x;
  const actualDz = resolved.z - agent.pos.z;
  const blockErrX = actualDx - desiredDx;
  const blockErrZ = actualDz - desiredDz;
  if (blockErrX * blockErrX + blockErrZ * blockErrZ > 1e-6) {
    agent.vel.x = actualDx / dt;
    agent.vel.z = actualDz / dt;
  }

  // 7. Vertical integration & ramp/floor grounding
  let nextY = resolved.y + agent.vel.y * dt;
  const gh = map.groundHeight(resolved.x, resolved.z, resolved.y);

  if (nextY <= gh) {
    nextY = gh;
    agent.vel.y = 0;
    agent.grounded = true;
  } else if (agent.grounded && agent.vel.y <= 0 && nextY - gh <= STEP_HEIGHT) {
    // Stick cleanly to ramps when walking downhill
    nextY = gh;
    agent.vel.y = 0;
    agent.grounded = true;
  } else {
    agent.grounded = false;
    // Ceiling head-bonk check while rising
    if (agent.vel.y > 0) {
      const headProbe = map.raycast(
        { x: resolved.x, y: resolved.y + height * 0.5, z: resolved.z },
        { x: 0, y: 1, z: 0 },
        height * 0.5 + 0.06,
      );
      if (headProbe.hit) {
        agent.vel.y = 0;
        nextY = Math.min(nextY, headProbe.point.y - height - 0.02);
      }
    }
  }

  agent.pos.x = resolved.x;
  agent.pos.y = nextY;
  agent.pos.z = resolved.z;
  agent.zoneId = map.zoneAt(agent.pos);

  // 8. Counter-strafe accuracy window & footstep audio
  const finalSpeed2D = Math.sqrt(agent.vel.x * agent.vel.x + agent.vel.z * agent.vel.z);
  agent.counterStrafeReady = finalSpeed2D <= COUNTER_STRAFE_SPEED_THRESHOLD && agent.grounded;

  // Shift walk and crouch emit ZERO footsteps; normal running emits periodic footsteps
  if (
    agent.grounded &&
    !agent.walking &&
    !agent.crouched &&
    finalSpeed2D > FOOTSTEP_SPEED_THRESHOLD
  ) {
    agent.footstepTimer -= dt;
    if (agent.footstepTimer <= 0) {
      agent.footstepTimer = FOOTSTEP_INTERVAL;
      if (emitSound) {
        emitSound({
          kind: 'footstep',
          sourceAgentId: agent.id,
          sourceTeam: agent.team,
          pos: cloneVec3(agent.pos),
          radius: SOUND_RADII.footstep,
          loudness: 0.75,
        });
      }
    }
  } else {
    // Keep timer primed so sprinting produces an early footstep without spamming micro-taps
    if (agent.footstepTimer > 0.1) {
      agent.footstepTimer = 0.1;
    }
  }
}
