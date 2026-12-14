#!/usr/bin/env python3
"""Rule-Bot Multi-Map, Multi-Style Pretraining Dataset Recorder (Zero Dependencies).

Connects to `apps/model-bridge` in `bot_recorder` mode so the built-in
`BotMatchOrchestrator` drives ALL agents across selected maps (`sandstone_dual`,
`inferno_tactical`, `ancient_ruins`) and 8 visual themes (`sandstone`, `cs16`,
`csgo`, `cs2`, `cyberpunk`, `valorant`, `cod`, `apex`), saving sharded,
causally aligned `(obs_t, rgb_t, teacher_action_t, reward_{t+1}, done_{t+1})`
pretraining datasets ready for PyTorch BC / Offline RL / World Model training.

Output Layout (`--out ./dataset_out`):
  dataset_out/
    dataset_manifest.json
    episodes/
      ep_0000_<mapId>_<theme>.jsonl      # 1 JSON transition per (step, agent_id)
      ep_0000_<mapId>_<theme>.rgb.bin    # Contiguous uint8 RGB shard (when --rgb --rgb-format bin)
    previews/                            # Optional PPM preview frames (--save-preview-ppm)

Examples:
    python3 rl/python/record_pretrain_dataset.py \\
        --maps sandstone_dual,inferno_tactical,ancient_ruins \\
        --themes all --rounds 10 --rgb --out ./dataset_out

    python3 rl/python/record_pretrain_dataset.py \\
        --maps sandstone_dual --themes sandstone,cyberpunk,valorant \\
        --rounds 1 --rgb --out ./dataset_smoke
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import json
import os
import sys
import time
from typing import Any, BinaryIO, Dict, List, Mapping, Optional, Sequence, Tuple

# Allow running from repository root or any working directory
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from sandbox_env import (  # noqa: E402
    BUILTIN_MAP_IDS,
    DEFAULT_WS_URL,
    HAS_NUMPY,
    OBS_VECTOR_DIM,
    TICK_RATE,
    VISUAL_THEME_IDS,
    BotRecorderEnv,
    BridgeProtocolError,
    flatten_team_structured_obs,
)


def _parse_csv_list(raw: str) -> List[str]:
    return [item.strip() for item in raw.split(",") if item.strip()]


def _resolve_maps(raw: str) -> List[str]:
    items = _parse_csv_list(raw)
    if not items or items == ["all"]:
        return list(BUILTIN_MAP_IDS)
    return items


def _resolve_themes(raw: str) -> Tuple[List[str], bool]:
    """Return ``(theme_list, force_randomize_per_round)``."""
    cleaned = raw.strip().lower()
    if cleaned == "random_per_round":
        return list(VISUAL_THEME_IDS), True
    items = _parse_csv_list(raw)
    if not items or items == ["all"]:
        return list(VISUAL_THEME_IDS), False
    valid = set(VISUAL_THEME_IDS)
    unknown = [t for t in items if t not in valid]
    if unknown:
        raise ValueError(
            f"Unknown visual theme(s): {', '.join(unknown)}. "
            f"Valid themes: {', '.join(VISUAL_THEME_IDS)}"
        )
    return items, False


def _resolve_agents(raw: str) -> Optional[List[int]]:
    cleaned = raw.strip().lower()
    if not cleaned or cleaned == "all":
        return None
    out: List[int] = []
    for part in _parse_csv_list(raw):
        out.append(int(part))
    return out if out else None


def _extract_rgb_bytes(obs: Mapping[str, Any]) -> Optional[bytes]:
    raw_bytes = obs.get("rgbBytes")
    if isinstance(raw_bytes, (bytes, bytearray)):
        return bytes(raw_bytes)
    pkt = obs.get("rgbFramePacket")
    if pkt is not None and hasattr(pkt, "raw_bytes"):
        return bytes(pkt.raw_bytes)
    b64 = obs.get("rgbFrameBase64")
    if isinstance(b64, str) and b64:
        return base64.b64decode(b64)
    return None


def _write_ppm(path: str, width: int, height: int, rgb_bytes: bytes) -> None:
    header = f"P6\n{width} {height}\n255\n".encode("ascii")
    with open(path, "wb") as fp:
        fp.write(header)
        fp.write(rgb_bytes)


def _compact_obs_vector(struct_obs: Optional[Mapping[str, Any]]) -> Optional[List[float]]:
    if not isinstance(struct_obs, Mapping):
        return None
    vec = flatten_team_structured_obs(struct_obs, as_numpy=False)
    return [round(float(v), 5) for v in vec]


def record_episode(
    *,
    episode_index: int,
    url: str,
    map_id: str,
    visual_theme: str,
    randomize_theme_per_round: bool,
    available_themes: Optional[Sequence[str]],
    rounds: int,
    max_ticks: int,
    round_time_seconds: Optional[float],
    stride: int,
    ct_preset: str,
    t_preset: str,
    game_mode: str,
    team_size: int,
    recorded_agent_ids: Optional[Sequence[int]],
    include_rgb: bool,
    rgb_width: int,
    rgb_height: int,
    rgb_format: str,
    compact_obs: bool,
    include_obs_vec: bool,
    save_preview_ppm: bool,
    seed: int,
    out_dir: str,
) -> Dict[str, Any]:
    """Run one complete bot-vs-bot match episode and write its sharded files."""
    episodes_dir = os.path.join(out_dir, "episodes")
    os.makedirs(episodes_dir, exist_ok=True)

    theme_tag = "randomized" if randomize_theme_per_round else visual_theme
    episode_id = f"ep_{episode_index:04d}_{map_id}_{theme_tag}"
    jsonl_rel = os.path.join("episodes", f"{episode_id}.jsonl")
    jsonl_abs = os.path.join(out_dir, jsonl_rel)

    rgb_bin_rel: Optional[str] = None
    rgb_bin_fp: Optional[BinaryIO] = None
    ppm_dir_rel: Optional[str] = None
    ppm_dir_abs: Optional[str] = None
    if include_rgb:
        if rgb_format == "bin":
            rgb_bin_rel = os.path.join("episodes", f"{episode_id}.rgb.bin")
            rgb_bin_fp = open(os.path.join(out_dir, rgb_bin_rel), "wb")
        else:
            ppm_dir_rel = os.path.join("episodes", f"{episode_id}_ppm")
            ppm_dir_abs = os.path.join(out_dir, ppm_dir_rel)
            os.makedirs(ppm_dir_abs, exist_ok=True)

    preview_saved_themes = set()
    previews_dir = os.path.join(out_dir, "previews")
    if include_rgb and save_preview_ppm:
        os.makedirs(previews_dir, exist_ok=True)

    rgb_byte_offset = 0
    rgb_frames_written = 0
    transitions_written = 0
    decision_steps = 0
    t0 = time.perf_counter()

    try:
        with BotRecorderEnv(
            url=url,
            map_id=map_id,
            visual_theme=visual_theme,
            randomize_theme_per_round=randomize_theme_per_round,
            available_themes=available_themes,
            decision_stride=stride,
            max_ticks=max_ticks,
            max_rounds=rounds,
            round_time_seconds=round_time_seconds,
            ct_preset=ct_preset,
            t_preset=t_preset,
            game_mode=game_mode,
            team_size=team_size,
            seed=seed,
            recorded_agent_ids=recorded_agent_ids,
            include_rgb=include_rgb,
            rgb_width=rgb_width,
            rgb_height=rgb_height,
            binary_frames=True,
            include_structured_obs=True,
        ) as env:
            prev_raw, prev_struct, prev_info = env.reset(seed=seed)

            with open(jsonl_abs, "w", encoding="utf-8") as jsonl_fp:
                terminated = False
                truncated = False
                while not (terminated or truncated):
                    (
                        next_raw,
                        next_struct,
                        teacher_actions,
                        rewards,
                        team_rewards,
                        terminated,
                        truncated,
                        next_info,
                    ) = env.step()

                    step_tick = int(prev_info.get("tick", 0))
                    step_sim_time = float(prev_info.get("simTime", 0.0))
                    step_round = int(prev_info.get("round", 1))
                    step_phase = str(prev_info.get("phase", "live"))
                    step_map = str(prev_info.get("mapId", map_id))
                    step_theme = str(prev_info.get("activeVisualTheme", visual_theme))
                    next_done = terminated or truncated

                    for aid in sorted(prev_raw.keys()):
                        action = teacher_actions.get(aid)
                        if action is None:
                            continue

                        s_obs = prev_struct.get(aid)
                        team = (
                            str((s_obs.get("self") or {}).get("team", "CT" if aid < team_size else "T"))
                            if isinstance(s_obs, Mapping)
                            else ("CT" if aid < team_size else "T")
                        )

                        record: Dict[str, Any] = {
                            "episode_id": episode_id,
                            "step": decision_steps,
                            "tick": step_tick,
                            "next_tick": int(next_info.get("tick", step_tick + stride)),
                            "sim_time": step_sim_time,
                            "round": step_round,
                            "phase": step_phase,
                            "map_id": step_map,
                            "visual_theme": step_theme,
                            "agent_id": aid,
                            "team": team,
                            "action": action,
                            "reward": float(rewards.get(aid, 0.0)),
                            "team_reward": float(team_rewards.get(team, 0.0)),
                            "done": next_done,
                            "truncated": truncated,
                        }

                        if compact_obs:
                            record["obs_vec"] = _compact_obs_vector(s_obs)
                        else:
                            record["obs"] = s_obs
                            if include_obs_vec:
                                record["obs_vec"] = _compact_obs_vector(s_obs)

                        if include_rgb:
                            raw_obs = prev_raw.get(aid)
                            rgb_bytes = _extract_rgb_bytes(raw_obs) if isinstance(raw_obs, Mapping) else None
                            if rgb_bytes is not None:
                                w = int(raw_obs.get("width", rgb_width)) if isinstance(raw_obs, Mapping) else rgb_width
                                h = int(raw_obs.get("height", rgb_height)) if isinstance(raw_obs, Mapping) else rgb_height
                                c = int(raw_obs.get("channels", 3)) if isinstance(raw_obs, Mapping) else 3
                                if rgb_bin_fp is not None and rgb_bin_rel is not None:
                                    rgb_bin_fp.write(rgb_bytes)
                                    record["rgb"] = {
                                        "format": "raw_rgb_u8",
                                        "path": rgb_bin_rel,
                                        "offset": rgb_byte_offset,
                                        "length": len(rgb_bytes),
                                        "width": w,
                                        "height": h,
                                        "channels": c,
                                    }
                                    rgb_byte_offset += len(rgb_bytes)
                                elif ppm_dir_abs is not None and ppm_dir_rel is not None:
                                    ppm_name = f"s{decision_steps:05d}_t{step_tick:06d}_a{aid}.ppm"
                                    _write_ppm(os.path.join(ppm_dir_abs, ppm_name), w, h, rgb_bytes)
                                    record["rgb"] = {
                                        "format": "ppm",
                                        "path": os.path.join(ppm_dir_rel, ppm_name),
                                        "width": w,
                                        "height": h,
                                        "channels": c,
                                    }
                                rgb_frames_written += 1

                                if save_preview_ppm and step_theme not in preview_saved_themes:
                                    preview_path = os.path.join(
                                        previews_dir, f"{map_id}_{step_theme}_a{aid}.ppm"
                                    )
                                    _write_ppm(preview_path, w, h, rgb_bytes)
                                    preview_saved_themes.add(step_theme)

                        jsonl_fp.write(json.dumps(record, separators=(",", ":")) + "\n")
                        transitions_written += 1

                    decision_steps += 1
                    prev_raw, prev_struct, prev_info = next_raw, next_struct, next_info

            summary = env.get_summary()
    finally:
        if rgb_bin_fp is not None:
            rgb_bin_fp.close()

    wall_s = max(1e-6, time.perf_counter() - t0)
    ticks_sim = int(summary.get("ticksSimulated", 0))
    return {
        "episode_id": episode_id,
        "map_id": str(summary.get("mapId", map_id)),
        "visual_theme": str(summary.get("visualTheme", visual_theme)),
        "randomize_theme_per_round": bool(
            summary.get("randomizeThemePerRound", randomize_theme_per_round)
        ),
        "themes_visited": list(summary.get("themesVisited", [visual_theme])),
        "seed": seed,
        "ct_preset": ct_preset,
        "t_preset": t_preset,
        "decision_stride": stride,
        "decision_steps": decision_steps,
        "ticks_simulated": ticks_sim,
        "rounds_completed": int(summary.get("roundsCompleted", 0)),
        "final_round": int(summary.get("finalRound", 1)),
        "final_phase": str(summary.get("finalPhase", "live")),
        "score": dict(summary.get("score") or {"CT": 0, "T": 0}),
        "total_kills": int(summary.get("totalKills", 0)),
        "bomb_plants": int(summary.get("bombPlants", 0)),
        "bomb_defuses": int(summary.get("bombDefuses", 0)),
        "transitions": transitions_written,
        "rgb_frames": rgb_frames_written,
        "rgb_bytes": rgb_byte_offset,
        "jsonl_path": jsonl_rel,
        "rgb_bin_path": rgb_bin_rel,
        "ppm_dir_path": ppm_dir_rel,
        "wall_seconds": round(wall_s, 3),
        "ticks_per_second": round(ticks_sim / wall_s, 1),
    }


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Record multi-map, multi-theme Rule-Bot pretraining datasets via apps/model-bridge."
    )
    parser.add_argument(
        "--url",
        default=DEFAULT_WS_URL,
        help=f"Model bridge WebSocket/TCP URL (default: {DEFAULT_WS_URL})",
    )
    parser.add_argument(
        "--maps",
        default=",".join(BUILTIN_MAP_IDS),
        help=(
            "Comma-separated map IDs or 'all' "
            f"(default: {','.join(BUILTIN_MAP_IDS)})"
        ),
    )
    parser.add_argument(
        "--themes",
        default="all",
        help=(
            "Comma-separated visual themes, 'all' (all 8 styles), or 'random_per_round' "
            f"(valid: {','.join(VISUAL_THEME_IDS)})"
        ),
    )
    parser.add_argument(
        "--randomize-theme-per-round",
        action="store_true",
        help="Run 1 episode per map with deterministic per-round theme rotation across --themes",
    )
    parser.add_argument(
        "--rounds",
        type=int,
        default=10,
        help="Max rounds per episode shard (default: 10)",
    )
    parser.add_argument(
        "--max-ticks",
        type=int,
        default=0,
        help="Optional tick cap per episode (0 = play until --rounds complete; default: 0)",
    )
    parser.add_argument(
        "--round-time",
        type=float,
        default=None,
        help="Optional override for bomb_defusal roundTimeSeconds (default: engine default 115s)",
    )
    parser.add_argument(
        "--stride",
        type=int,
        default=4,
        help="Decision stride in sim ticks (64Hz / stride; default: 4)",
    )
    parser.add_argument(
        "--ct-preset",
        default="structured",
        help="CT Rule Bot preset (default: structured)",
    )
    parser.add_argument(
        "--t-preset",
        default="adaptive",
        help="T Rule Bot preset (default: adaptive)",
    )
    parser.add_argument(
        "--game-mode",
        default="bomb_defusal",
        choices=["bomb_defusal", "tdm"],
        help="Game mode (default: bomb_defusal)",
    )
    parser.add_argument(
        "--team-size",
        type=int,
        default=5,
        help="Agents per team 1..5 (default: 5)",
    )
    parser.add_argument(
        "--agents",
        default="all",
        help="Comma-separated seat IDs to record or 'all' (e.g. '0,5' for 1 CT + 1 T POV; default: all)",
    )
    parser.add_argument(
        "--rgb",
        action="store_true",
        help="Render & record themed 3D headless RGB frames alongside obs + teacher actions",
    )
    parser.add_argument(
        "--rgb-width",
        type=int,
        default=64,
        help="Headless RGB frame width (default: 64)",
    )
    parser.add_argument(
        "--rgb-height",
        type=int,
        default=48,
        help="Headless RGB frame height (default: 48)",
    )
    parser.add_argument(
        "--rgb-format",
        default="bin",
        choices=["bin", "ppm"],
        help="RGB storage format: packed .rgb.bin shard or per-frame .ppm files (default: bin)",
    )
    parser.add_argument(
        "--save-preview-ppm",
        action="store_true",
        help="Save 1 human-viewable .ppm preview frame per (map, theme) into previews/",
    )
    parser.add_argument(
        "--compact-obs",
        action="store_true",
        help="Store compact 240-dim float obs_vec instead of full JSON TeamStructuredObservation",
    )
    parser.add_argument(
        "--include-obs-vec",
        action="store_true",
        help="Also store flattened 240-dim obs_vec alongside full JSON observation",
    )
    parser.add_argument(
        "--skip-unavailable-maps",
        action="store_true",
        help="Skip maps not yet registered on the bridge instead of failing",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=20261213,
        help="Base deterministic seed (incremented per episode shard; default: 20261213)",
    )
    parser.add_argument(
        "--out",
        default="./dataset_out",
        help="Output dataset directory (default: ./dataset_out)",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    try:
        maps = _resolve_maps(args.maps)
        themes, force_random = _resolve_themes(args.themes)
        recorded_agents = _resolve_agents(args.agents)
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2

    randomize_per_round = bool(args.randomize_theme_per_round or force_random)
    os.makedirs(args.out, exist_ok=True)

    # Build recording schedule: either 1 randomized-theme episode per map OR (map x theme) Cartesian grid
    schedule: List[Tuple[str, str, bool, List[str]]] = []
    if randomize_per_round:
        for map_id in maps:
            schedule.append((map_id, themes[0], True, themes))
    else:
        for map_id in maps:
            for theme_id in themes:
                schedule.append((map_id, theme_id, False, [theme_id]))

    print("=" * 84)
    print("  Tactical FPS Sandbox — Rule-Bot Multi-Map / Multi-Style Pretraining Recorder")
    print("=" * 84)
    print(f"  Bridge URL     : {args.url}")
    print(f"  Maps           : {', '.join(maps)}")
    print(f"  Visual Themes  : {', '.join(themes)} (randomize_per_round={randomize_per_round})")
    print(
        f"  Match Setup    : {args.game_mode} {args.team_size}v{args.team_size} "
        f"(CT={args.ct_preset} vs T={args.t_preset}) | rounds={args.rounds}, stride={args.stride}"
    )
    print(
        f"  Modalities     : structured={'compact_vec240' if args.compact_obs else 'full_json'} | "
        f"rgb={'ON ' + str(args.rgb_width) + 'x' + str(args.rgb_height) + ' (' + args.rgb_format + ')' if args.rgb else 'OFF'} | "
        f"agents={recorded_agents if recorded_agents is not None else 'all'}"
    )
    print(f"  Output Dir     : {os.path.abspath(args.out)} ({len(schedule)} episode shard(s))")
    print("-" * 84)

    episodes_meta: List[Dict[str, Any]] = []
    skipped_maps: List[Dict[str, str]] = []
    t_all = time.perf_counter()

    for idx, (map_id, theme_id, rand_flag, avail_themes) in enumerate(schedule):
        ep_seed = args.seed + idx * 1009
        label = f"{map_id} / {'random_per_round' if rand_flag else theme_id}"
        try:
            ep_meta = record_episode(
                episode_index=idx,
                url=args.url,
                map_id=map_id,
                visual_theme=theme_id,
                randomize_theme_per_round=rand_flag,
                available_themes=avail_themes,
                rounds=args.rounds,
                max_ticks=args.max_ticks,
                round_time_seconds=args.round_time,
                stride=args.stride,
                ct_preset=args.ct_preset,
                t_preset=args.t_preset,
                game_mode=args.game_mode,
                team_size=args.team_size,
                recorded_agent_ids=recorded_agents,
                include_rgb=bool(args.rgb),
                rgb_width=args.rgb_width,
                rgb_height=args.rgb_height,
                rgb_format=args.rgb_format,
                compact_obs=bool(args.compact_obs),
                include_obs_vec=bool(args.include_obs_vec),
                save_preview_ppm=bool(args.save_preview_ppm),
                seed=ep_seed,
                out_dir=args.out,
            )
            episodes_meta.append(ep_meta)
            sc = ep_meta["score"]
            print(
                f"  [{idx + 1:2d}/{len(schedule):2d}] {label:<34s} | "
                f"ticks={ep_meta['ticks_simulated']:5d} | trans={ep_meta['transitions']:5d} | "
                f"rgb={ep_meta['rgb_frames']:5d} | CT {sc.get('CT', 0)}-{sc.get('T', 0)} T "
                f"(kills={ep_meta['total_kills']}) | {ep_meta['ticks_per_second']:6.1f} t/s"
            )
        except BridgeProtocolError as exc:
            if args.skip_unavailable_maps and exc.code == "INVALID_CONFIG":
                skipped_maps.append({"map_id": map_id, "reason": exc.server_message})
                print(f"  [SKIP] {label}: {exc.server_message}")
                continue
            print(f"\n[ERROR] Bridge rejected episode {label}: {exc}", file=sys.stderr)
            return 1
        except (ConnectionRefusedError, OSError) as exc:
            print(f"\n[ERROR] Could not connect to Model Bridge at {args.url}: {exc}", file=sys.stderr)
            print(
                "        Start the bridge first with: npm run start --workspace=apps/model-bridge",
                file=sys.stderr,
            )
            return 1

    total_wall_s = max(1e-6, time.perf_counter() - t_all)
    total_ticks = sum(e["ticks_simulated"] for e in episodes_meta)
    total_transitions = sum(e["transitions"] for e in episodes_meta)
    total_rgb_frames = sum(e["rgb_frames"] for e in episodes_meta)
    total_rgb_bytes = sum(e["rgb_bytes"] for e in episodes_meta)
    unique_themes_recorded = sorted(
        {t for e in episodes_meta for t in e.get("themes_visited", [])}
    )
    unique_maps_recorded = sorted({e["map_id"] for e in episodes_meta})

    manifest: Dict[str, Any] = {
        "schema_version": "1.0",
        "created_at_utc": datetime.now(timezone.utc).isoformat(),
        "generator": "record_pretrain_dataset.py",
        "tick_rate": TICK_RATE,
        "obs_vector_dim": OBS_VECTOR_DIM,
        "numpy_available": HAS_NUMPY,
        "config": {
            "url": args.url,
            "maps_requested": maps,
            "themes_requested": themes,
            "randomize_theme_per_round": randomize_per_round,
            "rounds_per_episode": args.rounds,
            "max_ticks": args.max_ticks,
            "decision_stride": args.stride,
            "ct_preset": args.ct_preset,
            "t_preset": args.t_preset,
            "game_mode": args.game_mode,
            "team_size": args.team_size,
            "recorded_agents": recorded_agents if recorded_agents is not None else "all",
            "rgb_enabled": bool(args.rgb),
            "rgb_width": args.rgb_width if args.rgb else None,
            "rgb_height": args.rgb_height if args.rgb else None,
            "rgb_format": args.rgb_format if args.rgb else None,
            "compact_obs": bool(args.compact_obs),
            "base_seed": args.seed,
        },
        "totals": {
            "episodes": len(episodes_meta),
            "maps_recorded": unique_maps_recorded,
            "themes_recorded": unique_themes_recorded,
            "ticks_simulated": total_ticks,
            "transitions": total_transitions,
            "rgb_frames": total_rgb_frames,
            "rgb_bytes": total_rgb_bytes,
            "wall_seconds": round(total_wall_s, 3),
            "aggregate_ticks_per_second": round(total_ticks / total_wall_s, 1),
        },
        "skipped": skipped_maps,
        "episodes": episodes_meta,
    }

    manifest_path = os.path.join(args.out, "dataset_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as mf:
        json.dump(manifest, mf, indent=2)

    print("-" * 84)
    print(f"  Manifest Written : {os.path.abspath(manifest_path)}")
    print(
        f"  Totals           : {len(episodes_meta)} episode(s) | {total_ticks} ticks | "
        f"{total_transitions} transitions | {total_rgb_frames} RGB frames "
        f"({total_rgb_bytes / (1024 * 1024):.2f} MB)"
    )
    print(
        f"  Coverage         : maps={unique_maps_recorded} | themes={unique_themes_recorded}"
    )
    print(
        f"  Throughput       : wall={total_wall_s:.2f}s | {total_ticks / total_wall_s:.1f} ticks/s"
    )
    print("=" * 84)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
