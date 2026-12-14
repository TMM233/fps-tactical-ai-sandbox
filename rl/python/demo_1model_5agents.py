#!/usr/bin/env python3
"""Mode 1 Demo (`centralized_team`): 1 Centralized Python Model -> All 5 Team Agents.

Connects a single centralized Python tactical/linear policy to the Tactical FPS
Model Bridge, controlling all 5 T agents (`[5, 6, 7, 8, 9]`, or CT if `--team CT`)
via batched `step_obs` -> `step_actions` against built-in Rule Bots.

Usage:
    python3 rl/python/demo_1model_5agents.py
    python3 rl/python/demo_1model_5agents.py --url ws://127.0.0.1:8766 --ticks 256 --stride 4
    python3 rl/python/demo_1model_5agents.py --access-mode multimodal_nonintrusive --binary-frames
"""

from __future__ import annotations

import argparse
import math
import os
import random
import sys
import time
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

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
    CentralizedTeamEnv,
    decode_base64_rgb_frame,
    empty_action,
    flatten_team_structured_obs,
    make_action,
)

if HAS_NUMPY:
    import numpy as np  # type: ignore


# Tactical lane routes on `sandstone_dual` (x, z)
T_LANE_ROUTES: Dict[str, List[Tuple[float, float]]] = {
    "A_LONG": [(21.0, 21.0), (28.6, 13.2), (28.5, 2.0), (28.5, -12.0), (25.8, -23.5)],
    "A_SHORT": [(0.0, 19.0), (9.5, 11.0), (16.5, 4.8), (16.7, -10.5), (25.8, -23.5)],
    "MID": [(0.0, 19.0), (-2.1, 4.0), (-2.1, -5.0), (-2.1, -14.0), (16.8, -17.5)],
    "B_TUNNEL": [(-24.8, 20.0), (-24.8, 15.2), (-30.5, 9.5), (-25.0, -2.8), (-25.0, -23.0)],
}

CT_HOLD_SPOTS: List[Tuple[float, float]] = [
    (24.5, -22.5),  # Site A anchor
    (16.7, -14.0),  # A Short hold
    (-2.1, -14.0),  # Mid Doors hold
    (-15.6, -14.1),  # B Doors hold
    (-25.0, -22.5),  # Site B anchor
]

SITE_CENTERS: Dict[str, Tuple[float, float]] = {
    "A": (25.8, -23.5),
    "B": (-25.0, -23.0),
}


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


def _steer_around_obstacles(
    desired_bearing: float, local_rays: Sequence[float], stride: int = 1
) -> Tuple[float, float, float]:
    """Use the 16-ray horizontal depth scan to avoid walls while moving toward a goal.

    Ray 0 points straight ahead along ``self.yaw``; rays increase CCW (left).
    """
    inv_stride = 1.0 / float(max(1, stride))
    turn_yaw = _clamp(
        desired_bearing * 0.85 * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
    )
    if len(local_rays) < 16:
        return 1.0, 0.0, turn_yaw

    front = min(local_rays[0], local_rays[1], local_rays[15])
    left_clear = (local_rays[2] + local_rays[3] + local_rays[4]) / 3.0
    right_clear = (local_rays[12] + local_rays[13] + local_rays[14]) / 3.0

    move_forward = 1.0 if abs(desired_bearing) < 1.35 else 0.35
    move_right = 0.0

    if front < 1.8:
        if left_clear >= right_clear:
            move_right = -0.85
            turn_yaw = _clamp(
                turn_yaw + 0.35 * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
            )
        else:
            move_right = 0.85
            turn_yaw = _clamp(
                turn_yaw - 0.35 * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
            )
        if front < 0.9:
            move_forward = -0.25
    return move_forward, move_right, turn_yaw


class CentralizedTacticalTeamPolicy:
    """Single centralized model controlling all 5 agents simultaneously.

    Demonstrates batched observation vectorization (`flatten_team_structured_obs`
    -> shape `(5, OBS_VECTOR_DIM)`) combined with a lightweight seeded linear head
    and coordinated team tactics (shared site call, target prioritization, sound
    reaction, counter-strafing fire discipline, reload & bomb plant/defuse logic).
    """

    def __init__(self, team: str = "T", seed: int = 20261213, stride: int = 4) -> None:
        self.team = team
        self.stride = max(1, int(stride))
        self.rng = random.Random(seed)
        self.step_count = 0
        self.last_round = -1
        self.target_site = "A" if (seed % 2 == 0) else "B"
        self.waypoint_idx: Dict[int, int] = {}

        # Lightweight linear policy projection W: (3, OBS_VECTOR_DIM) for subtle
        # exploration/strafe modulation computed across the whole 5-agent batch.
        if HAS_NUMPY:
            np_rng = np.random.default_rng(seed)
            self._W = (np_rng.standard_normal((3, OBS_VECTOR_DIM)) * 0.025).astype(
                np.float32
            )
        else:
            self._W = [
                [self.rng.gauss(0.0, 0.025) for _ in range(OBS_VECTOR_DIM)]
                for _ in range(3)
            ]

    def _linear_batch_mod(
        self, obs_vecs: Dict[int, Any]
    ) -> Dict[int, Tuple[float, float, float]]:
        agent_ids = sorted(obs_vecs.keys())
        if not agent_ids:
            return {}
        if HAS_NUMPY:
            batch = np.stack([obs_vecs[aid] for aid in agent_ids], axis=0)  # (N, 240)
            logits = np.tanh(batch @ self._W.T)  # (N, 3)
            return {
                aid: (float(logits[i, 0]), float(logits[i, 1]), float(logits[i, 2]))
                for i, aid in enumerate(agent_ids)
            }
        result: Dict[int, Tuple[float, float, float]] = {}
        for aid in agent_ids:
            vec = obs_vecs[aid]
            vals = []
            for row in self._W:
                dot = sum(w * x for w, x in zip(row, vec))
                vals.append(math.tanh(dot))
            result[aid] = (vals[0], vals[1], vals[2])
        return result

    def _extract_structured_view(
        self, agent_id: int, obs: Mapping[str, Any]
    ) -> Optional[Mapping[str, Any]]:
        mode = obs.get("accessMode")
        if mode == "team_structured":
            return obs
        if mode == "god_structured":
            world = obs.get("world")
            if isinstance(world, Mapping):
                agents = world.get("agents") or []
                me = next((a for a in agents if a.get("id") == agent_id), None)
                if isinstance(me, Mapping):
                    # Build a minimal view compatible with the tactical helper
                    mx, my, mz = me["pos"]["x"], me["pos"]["y"], me["pos"]["z"]
                    enemies = []
                    for other in agents:
                        if other.get("team") != me.get("team") and other.get("alive"):
                            ox, oy, oz = (
                                other["pos"]["x"],
                                other["pos"]["y"],
                                other["pos"]["z"],
                            )
                            d = math.hypot(ox - mx, oz - mz)
                            if d < 28.0:
                                bearing = _wrap_angle(
                                    _yaw_to(mx, mz, ox, oz) - float(me.get("yaw", 0.0))
                                )
                                enemies.append(
                                    {
                                        "id": other["id"],
                                        "pos": other["pos"],
                                        "vel": other.get("vel", {"x": 0, "y": 0, "z": 0}),
                                        "distance": d,
                                        "relativeBearing": bearing,
                                        "crouched": bool(other.get("crouched", False)),
                                        "headVisible": True,
                                        "bodyVisible": True,
                                    }
                                )
                    return {
                        "accessMode": "team_structured",
                        "round": world.get("round", 1),
                        "roundTimeRemaining": world.get("roundTimeRemaining", 100.0),
                        "phase": world.get("phase", "live"),
                        "score": world.get("score", {"CT": 0, "T": 0}),
                        "self": me,
                        "visibleEnemies": enemies,
                        "teammates": [],
                        "heardSounds": [],
                        "teamIntel": [],
                        "objective": world.get("bomb", {}),
                        "damageIndicator": {"active": False, "relativeBearing": 0.0, "intensity": 0.0},
                        "localRayDistances": [25.0] * 16,
                    }
        return None

    def act(self, obs_by_agent: Mapping[int, Dict[str, Any]]) -> Dict[int, Dict[str, Any]]:
        """Compute synchronized actions for all agents in the controlled team."""
        self.step_count += 1
        agent_ids = sorted(obs_by_agent.keys())

        # 1. Batch-flatten all team observations to fixed (N, OBS_VECTOR_DIM)
        structured_views: Dict[int, Optional[Mapping[str, Any]]] = {}
        obs_vecs: Dict[int, Any] = {}
        for aid in agent_ids:
            view = self._extract_structured_view(aid, obs_by_agent[aid])
            structured_views[aid] = view
            obs_vecs[aid] = flatten_team_structured_obs(view)

        linear_mods = self._linear_batch_mod(obs_vecs)

        # 2. Centralized team-level coordination (shared round / site decision)
        any_view = next((v for v in structured_views.values() if v is not None), None)
        if any_view is not None:
            cur_round = int(any_view.get("round", 1))
            if cur_round != self.last_round:
                self.last_round = cur_round
                self.target_site = "A" if (cur_round % 2 == 1) else "B"
                self.waypoint_idx.clear()

            # Shared team intel: count spotted enemies near Site A vs Site B
            a_threat = 0
            b_threat = 0
            for v in structured_views.values():
                if v is None:
                    continue
                for e in v.get("visibleEnemies") or []:
                    ex = float((e.get("pos") or {}).get("x", 0.0))
                    if ex > 8.0:
                        a_threat += 1
                    elif ex < -8.0:
                        b_threat += 1
            if a_threat >= 2 and b_threat == 0:
                self.target_site = "B"
            elif b_threat >= 2 and a_threat == 0:
                self.target_site = "A"

        # 3. Per-agent tactical action synthesis
        actions: Dict[int, Dict[str, Any]] = {}
        for idx, aid in enumerate(agent_ids):
            raw_obs = obs_by_agent[aid]
            view = structured_views[aid]
            mod_fwd, mod_strafe, mod_yaw = linear_mods.get(aid, (0.0, 0.0, 0.0))

            # Multimodal non-intrusive fallback (sensory-only RGB + audio stimuli)
            if view is None:
                actions[aid] = self._act_multimodal(aid, raw_obs, mod_yaw)
                continue

            self_state = view.get("self") or {}
            if not self_state.get("alive", False):
                actions[aid] = empty_action()
                continue

            actions[aid] = self._act_structured(
                slot_idx=idx,
                agent_id=aid,
                obs=view,
                mod_strafe=mod_strafe,
                mod_yaw=mod_yaw,
            )

        return actions

    def _act_multimodal(
        self, agent_id: int, obs: Mapping[str, Any], mod_yaw: float
    ) -> Dict[str, Any]:
        """Sensory-only policy when running in `multimodal_nonintrusive` mode."""
        frame = obs.get("rgbFrame")
        if frame is None and obs.get("rgbFrameBase64"):
            frame = decode_base64_rgb_frame(obs)

        turn = 0.08 * math.sin(0.15 * self.step_count + agent_id) + 0.06 * mod_yaw
        fire = False
        if frame is not None and HAS_NUMPY and isinstance(frame, np.ndarray) and frame.size > 0:
            # Steer gently toward higher-contrast half of viewport
            mid_w = max(1, frame.shape[1] // 2)
            left_mean = float(frame[:, :mid_w].mean())
            right_mean = float(frame[:, mid_w:].mean())
            turn = _clamp((left_mean - right_mean) / 255.0 * 0.4 + 0.05 * mod_yaw, -0.2, 0.2)

        stimuli = obs.get("audioStimuli") or []
        if stimuli and (self.step_count % 3 == 0):
            fire = True

        return make_action(
            moveForward=0.85,
            moveRight=0.25 * math.sin(0.2 * self.step_count + agent_id),
            turnYaw=turn,
            fire=fire,
            equipSlot=1 if self.step_count == 1 else 0,
        )

    def _act_structured(
        self,
        *,
        slot_idx: int,
        agent_id: int,
        obs: Mapping[str, Any],
        mod_strafe: float,
        mod_yaw: float,
    ) -> Dict[str, Any]:
        me = obs["self"]
        sx = float(me["pos"]["x"])
        sy = float(me["pos"]["y"])
        sz = float(me["pos"]["z"])
        yaw = float(me.get("yaw", 0.0))
        pitch = float(me.get("pitch", 0.0))
        ammo = int(me.get("ammo", 0))
        reserve = int(me.get("reserve", 0))
        reloading = bool(me.get("reloading", False))
        active_slot = int(me.get("activeSlot", 1))
        has_bomb = bool(me.get("hasBomb", False))
        rays = obs.get("localRayDistances") or []

        enemies = obs.get("visibleEnemies") or []
        sounds = obs.get("heardSounds") or []
        intel = obs.get("teamIntel") or []
        dmg = obs.get("damageIndicator") or {}
        obj = obs.get("objective") or {}

        # Ensure primary rifle is equipped for gunfights
        equip_slot = 1 if active_slot not in (1, 2) else 0

        # Priority 1: Active visual engagement
        inv_stride = 1.0 / float(self.stride)
        if enemies:
            target = min(enemies, key=lambda e: float(e.get("distance", 999.0)))
            bearing = float(target.get("relativeBearing", 0.0))
            tpos = target.get("pos") or {}
            tx, ty, tz = float(tpos.get("x", sx)), float(tpos.get("y", sy)), float(tpos.get("z", sz))
            dist = max(0.5, float(target.get("distance", 10.0)))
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

            aligned = abs(bearing) < 0.22
            should_reload = ammo == 0 and reserve > 0 and not reloading
            should_fire = aligned and ammo > 0 and not reloading and equip_slot == 0
            # Counter-strafe to tighten weapon spread while firing
            strafe_dir = 1.0 if ((self.step_count // 4 + slot_idx) % 2 == 0) else -1.0
            move_fwd = 0.0 if aligned else (0.45 if dist > 10.0 else -0.2)
            move_right = 0.0 if (aligned and dist > 12.0) else (0.55 * strafe_dir + 0.15 * mod_strafe)

            return make_action(
                moveForward=move_fwd,
                moveRight=move_right,
                turnYaw=turn_yaw,
                turnPitch=turn_pitch,
                crouch=(aligned and dist > 16.0),
                fire=should_fire,
                reload=should_reload,
                equipSlot=equip_slot,
            )

        # Priority 2: Reload safely when out of combat
        if (ammo == 0 or ammo <= 5) and reserve > 0 and not reloading:
            return make_action(
                moveForward=0.25,
                moveRight=0.35 * mod_strafe,
                turnYaw=0.04 * inv_stride * mod_yaw,
                turnPitch=_clamp(
                    -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
                ),
                reload=True,
                equipSlot=equip_slot,
            )

        # Priority 3: Damage indicator snap-turn
        if dmg.get("active"):
            dmg_bearing = float(dmg.get("relativeBearing", 0.0))
            return make_action(
                moveForward=0.2,
                moveRight=-0.8 if dmg_bearing > 0 else 0.8,
                turnYaw=_clamp(
                    dmg_bearing * inv_stride, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
                ),
                turnPitch=_clamp(
                    -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
                ),
                equipSlot=equip_slot,
            )

        # Priority 4: Objective interaction (T plant / CT defuse)
        bomb_status = obj.get("bombStatus")
        known_bomb = obj.get("knownBombPos")
        if self.team == "T" and has_bomb and bomb_status == "carried":
            site_x, site_z = SITE_CENTERS[self.target_site]
            if _dist2d(sx, sz, site_x, site_z) < 4.2:
                return make_action(
                    moveForward=0.0,
                    moveRight=0.0,
                    crouch=True,
                    interact=True,
                )
        elif self.team == "CT" and bomb_status == "planted" and isinstance(known_bomb, Mapping):
            bx, bz = float(known_bomb["x"]), float(known_bomb["z"])
            if _dist2d(sx, sz, bx, bz) < 2.3:
                return make_action(
                    moveForward=0.0,
                    moveRight=0.0,
                    crouch=True,
                    interact=True,
                )

        # Priority 5: Tactical navigation goal (bomb objective -> intel/sound -> coordinated lane)
        goal_x, goal_z = self._select_nav_goal(
            slot_idx=slot_idx,
            agent_id=agent_id,
            sx=sx,
            sz=sz,
            has_bomb=has_bomb,
            obj=obj,
            intel=intel,
            sounds=sounds,
        )

        desired_bearing = _wrap_angle(_yaw_to(sx, sz, goal_x, goal_z) - yaw)
        move_fwd, move_right, turn_yaw = _steer_around_obstacles(
            desired_bearing, rays, stride=self.stride
        )

        # Look toward nearby fresh gunshot/footstep if close
        if sounds:
            loudest = min(sounds, key=lambda s: float(s.get("ageSeconds", 99.0)))
            if float(loudest.get("ageSeconds", 9.0)) < 1.2 and float(loudest.get("intensity", 0.0)) > 0.35:
                sound_bearing = float(loudest.get("relativeBearing", 0.0))
                turn_yaw = _clamp(
                    sound_bearing * 0.55 * inv_stride + turn_yaw * 0.45,
                    -MAX_TURN_YAW_PER_TICK,
                    MAX_TURN_YAW_PER_TICK,
                )

        return make_action(
            moveForward=move_fwd,
            moveRight=_clamp(move_right + 0.12 * mod_strafe, -1.0, 1.0),
            turnYaw=_clamp(
                turn_yaw + 0.03 * inv_stride * mod_yaw,
                -MAX_TURN_YAW_PER_TICK,
                MAX_TURN_YAW_PER_TICK,
            ),
            turnPitch=_clamp(
                -pitch * inv_stride, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
            ),
            equipSlot=equip_slot,
        )

    def _select_nav_goal(
        self,
        *,
        slot_idx: int,
        agent_id: int,
        sx: float,
        sz: float,
        has_bomb: bool,
        obj: Mapping[str, Any],
        intel: Sequence[Mapping[str, Any]],
        sounds: Sequence[Mapping[str, Any]],
    ) -> Tuple[float, float]:
        bomb_status = obj.get("bombStatus")
        known_bomb = obj.get("knownBombPos")

        # Recover dropped bomb (T) or rush planted bomb (CT)
        if isinstance(known_bomb, Mapping) and (
            (self.team == "T" and bomb_status == "dropped" and slot_idx < 2)
            or (self.team == "CT" and bomb_status == "planted")
        ):
            return float(known_bomb["x"]), float(known_bomb["z"])

        # React to high-confidence team intel if close
        if intel:
            best = max(intel, key=lambda ti: float(ti.get("confidence", 0.0)))
            if float(best.get("confidence", 0.0)) > 0.55 and isinstance(best.get("pos"), Mapping):
                ix, iz = float(best["pos"]["x"]), float(best["pos"]["z"])
                if _dist2d(sx, sz, ix, iz) < 22.0:
                    return ix, iz

        # Follow coordinated team lane waypoints
        if self.team == "T":
            if self.target_site == "A":
                lane_names = ("A_LONG", "A_LONG", "A_SHORT", "A_SHORT", "MID")
            else:
                lane_names = ("B_TUNNEL", "B_TUNNEL", "B_TUNNEL", "MID", "A_SHORT")
            lane = T_LANE_ROUTES["B_TUNNEL" if (has_bomb and self.target_site == "B") else lane_names[slot_idx % len(lane_names)]]
            wp_i = self.waypoint_idx.get(agent_id, 0)
            while wp_i < len(lane) - 1 and _dist2d(sx, sz, lane[wp_i][0], lane[wp_i][1]) < 3.2:
                wp_i += 1
            self.waypoint_idx[agent_id] = wp_i
            return lane[wp_i]

        # CT default hold positions
        return CT_HOLD_SPOTS[slot_idx % len(CT_HOLD_SPOTS)]


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Mode 1 (centralized_team) Demo: 1 centralized Python model controlling 5 agents."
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
        help="Decision stride in sim ticks (64Hz / stride; default: 4)",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=20261213,
        help="Deterministic simulation seed (default: 20261213)",
    )
    parser.add_argument(
        "--access-mode",
        default="team_structured",
        choices=["team_structured", "god_structured", "multimodal_nonintrusive"],
        help="Observation access mode (default: team_structured)",
    )
    parser.add_argument(
        "--team",
        default="T",
        choices=["T", "CT"],
        help="Team controlled by the centralized Python model (default: T)",
    )
    parser.add_argument(
        "--ct-preset",
        default="structured",
        help="Rule Bot preset for CT side (default: structured)",
    )
    parser.add_argument(
        "--t-preset",
        default="adaptive",
        help="Rule Bot preset for T side (default: adaptive)",
    )
    parser.add_argument(
        "--binary-frames",
        action="store_true",
        help="Enable raw FRM1 binary RGB frames in multimodal_nonintrusive mode",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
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

    print("=" * 78)
    print("  Tactical FPS RL Demo — Mode 1: centralized_team (1 Model -> 5 Agents)")
    print("=" * 78)
    print(f"  Bridge URL     : {args.url}")
    print(f"  Controlled Team: {args.team} (5 seats) vs CT={args.ct_preset} / T={args.t_preset}")
    print(f"  Access Mode    : {args.access_mode} (OBS_VECTOR_DIM={OBS_VECTOR_DIM}, numpy={HAS_NUMPY})")
    print(f"  Sim Budget     : max_ticks={args.ticks}, decision_stride={args.stride}, seed={args.seed}")
    print("-" * 78)

    policy = CentralizedTacticalTeamPolicy(team=args.team, seed=args.seed, stride=args.stride)
    cum_agent_rewards: Dict[int, float] = {}
    cum_team_reward = 0.0
    decision_steps = 0
    last_tick = 0
    t0 = time.perf_counter()

    try:
        with CentralizedTeamEnv(
            url=args.url,
            team=args.team,
            access_mode=args.access_mode,
            decision_stride=args.stride,
            max_ticks=args.ticks,
            ct_preset=args.ct_preset,
            t_preset=args.t_preset,
            team_size=5,
            seed=args.seed,
            multimodal=multimodal_cfg,
            model_name="CentralizedTacticalPolicy-v1",
        ) as env:
            obs_by_agent, info = env.reset(seed=args.seed)
            for aid in sorted(obs_by_agent.keys()):
                cum_agent_rewards[aid] = 0.0

            print(
                f"  Match created: {info.get('matchId')} | seats={sorted(obs_by_agent.keys())} "
                f"| initial tick={info.get('tick')}"
            )

            # Verify observation vectorization shape on step 0
            sample_vec = flatten_team_structured_obs(
                next(iter(obs_by_agent.values()))
                if args.access_mode == "team_structured"
                else None
            )
            vec_len = int(sample_vec.shape[0]) if HAS_NUMPY else len(sample_vec)
            assert vec_len == OBS_VECTOR_DIM

            terminated = False
            truncated = False
            while not (terminated or truncated):
                actions = policy.act(obs_by_agent)
                obs_by_agent, rewards_by_agent, team_reward, terminated, truncated, info = env.step(
                    actions
                )
                decision_steps += 1
                last_tick = int(info.get("tick", last_tick))
                cum_team_reward += team_reward
                for aid, r in rewards_by_agent.items():
                    cum_agent_rewards[aid] = cum_agent_rewards.get(aid, 0.0) + r

                if decision_steps == 1 or decision_steps % 8 == 0 or terminated or truncated:
                    score = info.get("score") or {"CT": 0, "T": 0}
                    alive_cnt = sum(
                        1
                        for o in obs_by_agent.values()
                        if isinstance(o, Mapping)
                        and isinstance(o.get("self"), Mapping)
                        and o["self"].get("alive")
                    )
                    vis_cnt = sum(
                        len(o.get("visibleEnemies") or [])
                        for o in obs_by_agent.values()
                        if isinstance(o, Mapping)
                    )
                    status_str = (
                        f"alive={alive_cnt}/{len(obs_by_agent)} vis={vis_cnt}"
                        if args.access_mode == "team_structured"
                        else f"mode={args.access_mode}"
                    )
                    print(
                        f"  [step {decision_steps:3d} | tick {last_tick:4d}] "
                        f"R{info.get('round', 1)} {info.get('phase', 'live'):9s} | "
                        f"CT {score.get('CT', 0)} - {score.get('T', 0)} T | "
                        f"{status_str} | stepR={team_reward:+6.2f} cumR={cum_team_reward:+7.2f}"
                    )

            summary = env.get_summary()
    except (ConnectionRefusedError, OSError) as exc:
        print(f"\n[ERROR] Could not connect to Model Bridge at {args.url}: {exc}", file=sys.stderr)
        print(
            "        Start the bridge first with: npm run start --workspace=apps/model-bridge",
            file=sys.stderr,
        )
        return 1

    wall_s = max(1e-6, time.perf_counter() - t0)
    ticks_sim = int(summary.get("ticksSimulated", last_tick))
    eff_fps = ticks_sim / wall_s
    rt_mult = (ticks_sim / float(TICK_RATE)) / wall_s
    score = summary.get("score") or {"CT": 0, "T": 0}

    print("-" * 78)
    print("  Per-Agent Cumulative Rewards (Controlled Team)")
    print("-" * 78)
    for aid in sorted(cum_agent_rewards.keys()):
        print(f"    Seat {aid:2d} ({args.team}) : {cum_agent_rewards[aid]:+8.3f}")

    print("-" * 78)
    print("  Match Summary")
    print("-" * 78)
    print(f"    Obs Vector Dim  : {OBS_VECTOR_DIM}")
    print(f"    Team Reward     : {cum_team_reward:+.3f}")
    print(f"    Match Score     : CT {score.get('CT', 0)} vs {score.get('T', 0)} T (phase={summary.get('finalPhase', 'n/a')})")
    print(
        f"    Kills           : total={summary.get('totalKills', 0)} "
        f"(CT={summary.get('ctKills', 0)}, T={summary.get('tKills', 0)})"
    )
    print(
        f"    Bomb Events     : plants={summary.get('bombPlants', 0)}, "
        f"defuses={summary.get('bombDefuses', 0)}, explosions={summary.get('bombExplosions', 0)}"
    )
    print(f"    Decision Steps  : {decision_steps} (ticks={ticks_sim}, stride={args.stride})")
    print(
        f"    Performance     : wall={wall_s * 1000.0:.1f} ms | "
        f"sim_fps={eff_fps:.1f} ticks/s ({rt_mult:.2f}x realtime)"
    )
    print("=" * 78)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
