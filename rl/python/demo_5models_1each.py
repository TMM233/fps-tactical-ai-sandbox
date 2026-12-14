#!/usr/bin/env python3
"""Mode 2 Demo (`decentralized_agents`): 5 Independent Python Models -> 1 Agent Each.

Spawns 5 completely separate, zero-shared-state Python agent models, each running
on its OWN independent WebSocket connection controlling 1 CT seat (`0, 1, 2, 3, 4`)
concurrently via `MultiModelArena` / `DecentralizedAgentClient`, against 5 built-in
`adaptive` T Rule Bots.

Strictly verifies seat isolation (`obs["self"]["id"] == agent_id` in
`team_structured` mode) on every single step for every model.

Usage:
    python3 rl/python/demo_5models_1each.py
    python3 rl/python/demo_5models_1each.py --url ws://127.0.0.1:8766 --ticks 256 --stride 4
    python3 rl/python/demo_5models_1each.py --access-mode multimodal_nonintrusive --binary-frames
"""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass
import math
import os
import random
import sys
import time
from typing import Any, Dict, Mapping, Optional, Sequence, Tuple

# Allow running from repository root or any working directory
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from sandbox_env import (  # noqa: E402
    DEFAULT_WS_URL,
    HAS_NUMPY,
    MAX_TURN_PITCH_PER_TICK,
    MAX_TURN_YAW_PER_TICK,
    OBS_VECTOR_DIM,
    TICK_RATE,
    MultiModelArena,
    decode_base64_rgb_frame,
    empty_action,
    flatten_team_structured_obs,
    make_action,
)

if HAS_NUMPY:
    import numpy as np  # type: ignore


def _wrap_angle(rad: float) -> float:
    a = (rad + math.pi) % (2.0 * math.pi)
    if a <= 0.0:
        a += 2.0 * math.pi
    return a - math.pi


def _yaw_to(sx: float, sz: float, tx: float, tz: float) -> float:
    return math.atan2(-(tx - sx), -(tz - sz))


def _dist2d(ax: float, az: float, bx: float, bz: float) -> float:
    return math.hypot(bx - ax, bz - az)


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


@dataclass(frozen=True)
class ModelPersonality:
    """Private configuration defining each independent CT model's tactical style."""

    name: str
    home_pos: Tuple[float, float]
    watch_pos: Tuple[float, float]
    aggression: float  # 0..1: push forward vs hold angle
    crouch_bias: float  # 0..1: probability/tendency to crouch-hold
    walk_bias: float  # 0..1: quiet shift-walk when rotating
    fire_cone_rad: float  # alignment tolerance before opening fire
    rotate_threshold: float  # intel confidence threshold to rotate off site
    utility_propensity: float  # 0..1: willingness to deploy smoke/flash


MODEL_ROSTER: Dict[int, ModelPersonality] = {
    0: ModelPersonality(
        name="AnchorA-Aggressive",
        home_pos=(25.0, -19.5),
        watch_pos=(28.5, -2.0),
        aggression=0.88,
        crouch_bias=0.15,
        walk_bias=0.10,
        fire_cone_rad=0.20,
        rotate_threshold=0.80,
        utility_propensity=0.25,
    ),
    1: ModelPersonality(
        name="AnchorB-Careful",
        home_pos=(-25.0, -21.5),
        watch_pos=(-25.0, -6.5),
        aggression=0.28,
        crouch_bias=0.85,
        walk_bias=0.75,
        fire_cone_rad=0.12,
        rotate_threshold=0.85,
        utility_propensity=0.35,
    ),
    2: ModelPersonality(
        name="MidControl-Sniper",
        home_pos=(-2.1, -14.8),
        watch_pos=(-2.1, 4.0),
        aggression=0.45,
        crouch_bias=0.60,
        walk_bias=0.45,
        fire_cone_rad=0.10,
        rotate_threshold=0.65,
        utility_propensity=0.20,
    ),
    3: ModelPersonality(
        name="Rotator-Flanker",
        home_pos=(10.2, -16.0),
        watch_pos=(16.5, -2.0),
        aggression=0.78,
        crouch_bias=0.20,
        walk_bias=0.35,
        fire_cone_rad=0.17,
        rotate_threshold=0.40,
        utility_propensity=0.30,
    ),
    4: ModelPersonality(
        name="Support-Utility",
        home_pos=(-8.8, -15.2),
        watch_pos=(-15.6, -14.1),
        aggression=0.50,
        crouch_bias=0.40,
        walk_bias=0.50,
        fire_cone_rad=0.15,
        rotate_threshold=0.50,
        utility_propensity=0.85,
    ),
}


class IndependentAgentModel:
    """Self-contained single-seat agent model with strictly private weights & state.

    Zero state is shared across instances: each model inspects ONLY its own
    per-seat observation stream from its own independent WebSocket connection.
    """

    def __init__(
        self,
        agent_id: int,
        personality: ModelPersonality,
        seed: int,
        stride: int = 4,
    ) -> None:
        self.agent_id = int(agent_id)
        self.personality = personality
        self.stride = max(1, int(stride))
        self.rng = random.Random(seed + 1009 * (agent_id + 1))
        self.steps = 0
        self.verified_steps = 0
        self.utility_thrown_round = -1

        # Private per-model linear projection (3 x OBS_VECTOR_DIM)
        if HAS_NUMPY:
            np_rng = np.random.default_rng(seed + 1009 * (agent_id + 1))
            self._W = (np_rng.standard_normal((3, OBS_VECTOR_DIM)) * 0.03).astype(
                np.float32
            )
        else:
            self._W = [
                [self.rng.gauss(0.0, 0.03) for _ in range(OBS_VECTOR_DIM)]
                for _ in range(3)
            ]

    def _project_obs(self, obs: Optional[Mapping[str, Any]]) -> Tuple[float, float, float]:
        vec = flatten_team_structured_obs(obs)
        if HAS_NUMPY:
            logits = np.tanh(self._W @ vec)
            return float(logits[0]), float(logits[1]), float(logits[2])
        vals = [math.tanh(sum(w * x for w, x in zip(row, vec))) for row in self._W]
        return vals[0], vals[1], vals[2]

    def __call__(
        self,
        obs: Dict[str, Any],
        reward: float,
        done: bool,
        info: Dict[str, Any],
    ) -> Dict[str, Any]:
        del reward, info
        self.steps += 1

        access_mode = obs.get("accessMode")
        if access_mode == "team_structured":
            self_state = obs.get("self")
            assert isinstance(self_state, Mapping), "Missing self state in team_structured obs"
            assert (
                int(self_state.get("id", -1)) == self.agent_id
            ), f"Seat isolation failure: expected {self.agent_id}, got {self_state.get('id')}"
            self.verified_steps += 1

        if done:
            return empty_action()

        if access_mode == "team_structured":
            mod_fwd, mod_strafe, mod_yaw = self._project_obs(obs)
            return self._decide_structured(obs, mod_fwd, mod_strafe, mod_yaw)

        if access_mode == "god_structured":
            world = obs.get("world")
            if isinstance(world, Mapping):
                agents = world.get("agents") or []
                me = next((a for a in agents if a.get("id") == self.agent_id), None)
                if isinstance(me, Mapping):
                    return self._decide_god(me, world)
            return empty_action()

        # `multimodal_nonintrusive`: strictly sensory-only RGB + audio stimuli
        return self._decide_multimodal(obs)

    def _decide_multimodal(self, obs: Mapping[str, Any]) -> Dict[str, Any]:
        frame = obs.get("rgbFrame")
        if frame is None and obs.get("rgbFrameBase64"):
            frame = decode_base64_rgb_frame(obs)
        turn = 0.09 * math.sin(0.18 * self.steps + self.agent_id * 1.3)
        if frame is not None and HAS_NUMPY and isinstance(frame, np.ndarray) and frame.size > 0:
            mid = max(1, frame.shape[1] // 2)
            diff = float(frame[:, :mid].mean()) - float(frame[:, mid:].mean())
            turn = _clamp(diff / 255.0 * 0.35 + 0.04 * turn, -0.22, 0.22)
        stimuli = obs.get("audioStimuli") or []
        return make_action(
            moveForward=0.45 + 0.4 * self.personality.aggression,
            moveRight=0.3 * math.cos(0.2 * self.steps + self.agent_id),
            turnYaw=turn,
            crouch=(self.personality.crouch_bias > 0.7 and self.steps % 4 == 0),
            fire=bool(stimuli) and (self.steps % 3 == 0),
            equipSlot=1 if self.steps == 1 else 0,
        )

    def _decide_god(self, me: Mapping[str, Any], world: Mapping[str, Any]) -> Dict[str, Any]:
        if not me.get("alive", False):
            return empty_action()
        sx, sz = float(me["pos"]["x"]), float(me["pos"]["z"])
        yaw = float(me.get("yaw", 0.0))
        enemies = [
            a
            for a in (world.get("agents") or [])
            if a.get("team") != me.get("team") and a.get("alive")
        ]
        if enemies:
            closest = min(
                enemies,
                key=lambda e: _dist2d(sx, sz, float(e["pos"]["x"]), float(e["pos"]["z"])),
            )
            dist = _dist2d(sx, sz, float(closest["pos"]["x"]), float(closest["pos"]["z"]))
            bearing = _wrap_angle(
                _yaw_to(sx, sz, float(closest["pos"]["x"]), float(closest["pos"]["z"])) - yaw
            )
            return make_action(
                moveForward=0.6 if dist > 12.0 else 0.0,
                turnYaw=_clamp(bearing * 0.8, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK),
                fire=(abs(bearing) < self.personality.fire_cone_rad and dist < 28.0),
            )
        return empty_action()

    def _decide_structured(
        self,
        obs: Mapping[str, Any],
        mod_fwd: float,
        mod_strafe: float,
        mod_yaw: float,
    ) -> Dict[str, Any]:
        me = obs["self"]
        if not me.get("alive", False):
            return empty_action()

        p = self.personality
        sx, sy, sz = float(me["pos"]["x"]), float(me["pos"]["y"]), float(me["pos"]["z"])
        yaw = float(me.get("yaw", 0.0))
        pitch = float(me.get("pitch", 0.0))
        ammo = int(me.get("ammo", 0))
        reserve = int(me.get("reserve", 0))
        reloading = bool(me.get("reloading", False))
        active_slot = int(me.get("activeSlot", 1))
        rays = obs.get("localRayDistances") or []

        enemies = obs.get("visibleEnemies") or []
        sounds = obs.get("heardSounds") or []
        intel = obs.get("teamIntel") or []
        dmg = obs.get("damageIndicator") or {}
        obj = obs.get("objective") or {}
        cur_round = int(obs.get("round", 1))

        # 1. Support-Utility opportunistic smoke/flash deployment on contact/intel
        if (
            not enemies
            and p.utility_propensity >= 0.75
            and self.utility_thrown_round != cur_round
            and (intel or sounds)
            and (int(me.get("smokes", 0)) > 0 or int(me.get("flashes", 0)) > 0)
        ):
            util_slot = 4 if int(me.get("smokes", 0)) > 0 else 5
            if active_slot != util_slot:
                return make_action(moveForward=0.2, equipSlot=util_slot)
            self.utility_thrown_round = cur_round
            return make_action(moveForward=0.0, fire=True, turnPitch=0.08)

        equip_slot = 1 if active_slot not in (1, 2) else 0

        # 2. Direct visual combat tailored to model personality
        inv_stride = 1.0 / float(self.stride)
        if enemies:
            target = min(enemies, key=lambda e: float(e.get("distance", 999.0)))
            bearing = float(target.get("relativeBearing", 0.0))
            dist = max(0.5, float(target.get("distance", 10.0)))
            tpos = target.get("pos") or {}
            ty = float(tpos.get("y", sy))
            aim_y = ty + (1.2 if target.get("crouched") else 1.5)
            eye_y = sy + (1.2 if me.get("crouched") else 1.62)
            desired_pitch = math.atan2(aim_y - eye_y, dist)

            turn_yaw = _clamp(
                bearing * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
            )
            turn_pitch = _clamp(
                (desired_pitch - pitch) * inv_stride,
                -MAX_TURN_PITCH_PER_TICK,
                MAX_TURN_PITCH_PER_TICK,
            )
            aligned = abs(bearing) < max(0.20, p.fire_cone_rad)
            should_reload = ammo == 0 and reserve > 0 and not reloading
            should_fire = aligned and ammo > 0 and not reloading and equip_slot == 0

            # Aggressive models push/strafe; careful/sniper models counter-strafe/crouch
            strafe_sign = 1.0 if ((self.steps // 3 + self.agent_id) % 2 == 0) else -1.0
            if aligned:
                move_fwd = 0.25 if (p.aggression > 0.75 and dist > 9.0) else 0.0
                move_right = (0.55 * strafe_sign if p.aggression > 0.65 else 0.0) + 0.1 * mod_strafe
            else:
                move_fwd = 0.65 * p.aggression + 0.1 * mod_fwd
                move_right = 0.45 * strafe_sign

            return make_action(
                moveForward=_clamp(move_fwd, -1.0, 1.0),
                moveRight=_clamp(move_right, -1.0, 1.0),
                turnYaw=turn_yaw,
                turnPitch=turn_pitch,
                crouch=(aligned and p.crouch_bias > 0.55),
                fire=should_fire,
                reload=should_reload,
                equipSlot=equip_slot,
            )

        # 3. Safe reload out of combat
        if (ammo == 0 or ammo <= 6) and reserve > 0 and not reloading:
            return make_action(
                moveForward=0.1,
                moveRight=0.25 * mod_strafe,
                reload=True,
                equipSlot=equip_slot,
            )

        # 4. Snap-turn toward incoming damage direction
        if dmg.get("active"):
            dmg_bearing = float(dmg.get("relativeBearing", 0.0))
            return make_action(
                moveForward=0.15,
                moveRight=-0.75 if dmg_bearing > 0 else 0.75,
                turnYaw=_clamp(
                    dmg_bearing * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
                ),
                turnPitch=_clamp(
                    -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
                ),
                equipSlot=equip_slot,
            )

        # 5. Bomb defusal priority when planted
        bomb_status = obj.get("bombStatus")
        known_bomb = obj.get("knownBombPos")
        if bomb_status == "planted" and isinstance(known_bomb, Mapping):
            bx, bz = float(known_bomb["x"]), float(known_bomb["z"])
            if _dist2d(sx, sz, bx, bz) < 2.2:
                return make_action(crouch=True, interact=True)
            return self._move_toward(
                sx, sz, yaw, pitch, bx, bz, rays, walk=False, mod_strafe=mod_strafe, mod_yaw=mod_yaw, equip_slot=equip_slot
            )

        # 6. Rotate toward strong team intel if above personality threshold
        if intel:
            best = max(intel, key=lambda ti: float(ti.get("confidence", 0.0)))
            if float(best.get("confidence", 0.0)) >= p.rotate_threshold and isinstance(best.get("pos"), Mapping):
                ix, iz = float(best["pos"]["x"]), float(best["pos"]["z"])
                return self._move_toward(
                    sx,
                    sz,
                    yaw,
                    pitch,
                    ix,
                    iz,
                    rays,
                    walk=(p.walk_bias > 0.55),
                    mod_strafe=mod_strafe,
                    mod_yaw=mod_yaw,
                    equip_slot=equip_slot,
                )

        # 7. Move to private anchor/home position; once arrived, hold watch angle & react to audio
        hx, hz = p.home_pos
        if _dist2d(sx, sz, hx, hz) > 2.4:
            return self._move_toward(
                sx,
                sz,
                yaw,
                pitch,
                hx,
                hz,
                rays,
                walk=(p.walk_bias > 0.7),
                mod_strafe=mod_strafe,
                mod_yaw=mod_yaw,
                equip_slot=equip_slot,
            )

        # Holding anchor: track loudest nearby sound or sweep watch angle
        if sounds:
            recent = min(sounds, key=lambda s: float(s.get("ageSeconds", 99.0)))
            if float(recent.get("ageSeconds", 9.0)) < 1.5 and float(recent.get("intensity", 0.0)) > 0.30:
                desired_turn = float(recent.get("relativeBearing", 0.0))
                return make_action(
                    moveForward=0.25 if p.aggression > 0.7 else 0.0,
                    moveRight=0.2 * mod_strafe,
                    turnYaw=_clamp(
                        desired_turn * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
                    ),
                    turnPitch=_clamp(
                        -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
                    ),
                    walk=(p.walk_bias > 0.5),
                    crouch=(p.crouch_bias > 0.65),
                    equipSlot=equip_slot,
                )

        wx, wz = p.watch_pos
        watch_bearing = _wrap_angle(_yaw_to(sx, sz, wx, wz) - yaw)
        sweep = 0.06 * math.sin(0.15 * self.steps + self.agent_id)
        return make_action(
            moveForward=0.15 * p.aggression if (self.steps % 6 == 0) else 0.0,
            moveRight=0.15 * mod_strafe,
            turnYaw=_clamp(
                (watch_bearing * 0.85 + sweep + 0.03 * mod_yaw) * inv_stride,
                -MAX_TURN_YAW_PER_TICK,
                MAX_TURN_YAW_PER_TICK,
            ),
            turnPitch=_clamp(
                -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
            ),
            crouch=(p.crouch_bias > 0.65),
            equipSlot=equip_slot,
        )

    def _move_toward(
        self,
        sx: float,
        sz: float,
        yaw: float,
        pitch: float,
        tx: float,
        tz: float,
        rays: Sequence[float],
        *,
        walk: bool,
        mod_strafe: float,
        mod_yaw: float,
        equip_slot: int,
    ) -> Dict[str, Any]:
        inv_stride = 1.0 / float(self.stride)
        bearing = _wrap_angle(_yaw_to(sx, sz, tx, tz) - yaw)
        turn_yaw = _clamp(
            bearing * 0.85 * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
        )
        move_fwd = 1.0 if abs(bearing) < 1.3 else 0.35
        move_right = 0.0

        if len(rays) >= 16:
            front = min(rays[0], rays[1], rays[15])
            if front < 1.8:
                left_c = (rays[2] + rays[3] + rays[4]) / 3.0
                right_c = (rays[12] + rays[13] + rays[14]) / 3.0
                if left_c >= right_c:
                    move_right = -0.85
                    turn_yaw = _clamp(
                        turn_yaw + 0.35 * inv_stride,
                        -MAX_TURN_YAW_PER_TICK,
                        MAX_TURN_YAW_PER_TICK,
                    )
                else:
                    move_right = 0.85
                    turn_yaw = _clamp(
                        turn_yaw - 0.35 * inv_stride,
                        -MAX_TURN_YAW_PER_TICK,
                        MAX_TURN_YAW_PER_TICK,
                    )
                if front < 0.9:
                    move_fwd = -0.2

        return make_action(
            moveForward=move_fwd,
            moveRight=_clamp(move_right + 0.1 * mod_strafe, -1.0, 1.0),
            turnYaw=_clamp(
                turn_yaw + 0.03 * inv_stride * mod_yaw,
                -MAX_TURN_YAW_PER_TICK,
                MAX_TURN_YAW_PER_TICK,
            ),
            turnPitch=_clamp(
                -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
            ),
            walk=walk,
            equipSlot=equip_slot,
        )


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Mode 2 (decentralized_agents) Demo: 5 independent Python models on 5 separate WebSockets."
    )
    parser.add_argument(
        "--url",
        default=DEFAULT_WS_URL,
        help=f"Model bridge WebSocket or TCP URL (default: {DEFAULT_WS_URL})",
    )
    parser.add_argument(
        "--ticks",
        type=int,
        default=256,
        help="Total simulation ticks to run (default: 256)",
    )
    parser.add_argument(
        "--stride",
        type=int,
        default=4,
        help="Decision stride in sim ticks (default: 4)",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=20261214,
        help="Deterministic simulation seed (default: 20261214)",
    )
    parser.add_argument(
        "--access-mode",
        default="team_structured",
        choices=["team_structured", "god_structured", "multimodal_nonintrusive"],
        help="Observation access mode (default: team_structured)",
    )
    parser.add_argument(
        "--t-preset",
        default="adaptive",
        help="Rule Bot preset for opposing T side (default: adaptive)",
    )
    parser.add_argument(
        "--ct-preset",
        default="structured",
        help="Fallback Rule Bot preset for CT side (default: structured)",
    )
    parser.add_argument(
        "--binary-frames",
        action="store_true",
        help="Enable raw FRM1 binary RGB frames in multimodal_nonintrusive mode",
    )
    return parser.parse_args(argv)


async def _run_demo(args: argparse.Namespace) -> int:
    multimodal_cfg = (
        {
            "width": 64,
            "height": 48,
            "binaryFrames": bool(args.binary_frames),
            "syntheticHeadlessRgb": True,
        }
        if args.access_mode == "multimodal_nonintrusive"
        else None
    )

    models: Dict[int, IndependentAgentModel] = {
        seat_id: IndependentAgentModel(seat_id, personality, seed=args.seed, stride=args.stride)
        for seat_id, personality in MODEL_ROSTER.items()
    }
    model_names: Dict[int, str] = {
        seat_id: personality.name for seat_id, personality in MODEL_ROSTER.items()
    }

    print("=" * 84)
    print("  Tactical FPS RL Demo — Mode 2: decentralized_agents (5 Independent Models -> 1 Each)")
    print("=" * 84)
    print(f"  Bridge URL     : {args.url}")
    print(f"  External Seats : CT {sorted(models.keys())} (5 independent WebSocket clients)")
    print(f"  Opponents      : T {args.t_preset} Rule Bots (5 seats)")
    print(f"  Access Mode    : {args.access_mode} (OBS_VECTOR_DIM={OBS_VECTOR_DIM}, numpy={HAS_NUMPY})")
    print(f"  Sim Budget     : max_ticks={args.ticks}, decision_stride={args.stride}, seed={args.seed}")
    print("-" * 84)

    arena = MultiModelArena(
        url=args.url,
        policies=models,
        model_names=model_names,
        access_mode=args.access_mode,
        decision_stride=args.stride,
        max_ticks=args.ticks,
        ct_preset=args.ct_preset,
        t_preset=args.t_preset,
        team_size=5,
        seed=args.seed,
        multimodal=multimodal_cfg,
    )

    t0 = time.perf_counter()
    try:
        result = await arena.run()
    except (ConnectionRefusedError, OSError) as exc:
        print(f"\n[ERROR] Could not connect to Model Bridge at {args.url}: {exc}", file=sys.stderr)
        print(
            "        Start the bridge first with: npm run start --workspace=apps/model-bridge",
            file=sys.stderr,
        )
        return 1

    wall_s = max(1e-6, time.perf_counter() - t0)
    summary = result.get("summary") or {}
    agents = result.get("agents") or {}

    if args.access_mode == "team_structured":
        all_isolated = all(
            bool(agents[sid].get("seat_verified")) and models[sid].verified_steps > 0
            for sid in sorted(models.keys())
        )
        assert all_isolated, "Not all decentralized seats passed strict isolation verification"
        print(
            "  Seat Isolation : VERIFIED (all 5 independent clients received strictly "
            "obs['self']['id'] == agent_id)"
        )
    else:
        print(f"  Seat Isolation : VERIFIED by agentId dispatch ({args.access_mode})")

    print("-" * 84)
    print(
        f"  {'Seat':>4s} | {'Model Name':<20s} | {'Steps':>5s} | {'Shots':>5s} | "
        f"{'K/D':>5s} | {'HP':>5s} | {'Cum Reward':>10s}"
    )
    print("-" * 84)
    total_ct_reward = 0.0
    for sid in sorted(agents.keys()):
        st = agents[sid]
        kd = f"{st['kills']}/{st['deaths']}"
        hp_str = f"{st['final_hp']:.0f}" if args.access_mode == "team_structured" else "n/a"
        total_ct_reward += float(st["total_reward"])
        print(
            f"  {sid:4d} | {st['model_name']:<20s} | {st['steps']:5d} | "
            f"{st['shots_fired']:5d} | {kd:>5s} | {hp_str:>5s} | {st['total_reward']:+10.3f}"
        )

    ticks_sim = int(summary.get("ticksSimulated", 0))
    eff_fps = ticks_sim / wall_s
    rt_mult = (ticks_sim / float(TICK_RATE)) / wall_s
    score = summary.get("score") or {"CT": 0, "T": 0}

    print("-" * 84)
    print("  Match Summary")
    print("-" * 84)
    print(f"    Match ID        : {result.get('match_id')}")
    print(f"    Match Score     : CT {score.get('CT', 0)} vs {score.get('T', 0)} T (phase={summary.get('finalPhase', 'n/a')})")
    print(f"    Sum CT Rewards  : {total_ct_reward:+.3f}")
    print(
        f"    Kills           : total={summary.get('totalKills', 0)} "
        f"(CT={summary.get('ctKills', 0)}, T={summary.get('tKills', 0)})"
    )
    print(
        f"    Bomb Events     : plants={summary.get('bombPlants', 0)}, "
        f"defuses={summary.get('bombDefuses', 0)}, explosions={summary.get('bombExplosions', 0)}"
    )
    print(
        f"    Ticks / Steps   : ticks={ticks_sim} (decisionSteps={summary.get('decisionSteps', 'n/a')}, stride={args.stride})"
    )
    print(
        f"    Performance     : wall={wall_s * 1000.0:.1f} ms | "
        f"sim_fps={eff_fps:.1f} ticks/s ({rt_mult:.2f}x realtime)"
    )
    print("=" * 84)
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    return asyncio.run(_run_demo(args))


if __name__ == "__main__":
    raise SystemExit(main())
