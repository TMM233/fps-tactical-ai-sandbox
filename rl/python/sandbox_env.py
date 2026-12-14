"""Zero-dependency Python 3.9+ RL Client SDK for the Tactical FPS Model Bridge.

Supports both first-class external model control architectures over RFC 6455
WebSockets (``ws://`` / ``wss://``) and TCP NDJSON (``tcp://``) using ONLY the
Python standard library (with optional ``numpy`` acceleration):

1. ``CentralizedTeamEnv`` (Mode 1 — ``centralized_team``):
   Synchronous Gymnasium-style environment where 1 centralized model controls an
   entire team (e.g., all 5 T or CT agents) via batched ``step_obs`` -> ``step_actions``.

2. ``DecentralizedAgentClient`` & ``MultiModelArena`` (Mode 2 — ``decentralized_agents``):
   Independent asyncio WebSocket clients where up to 5 (or 10) completely separate
   models each bind to a single agent seat over their own independent socket,
   receiving strictly isolated per-seat observations (``step_obs`` -> ``agent_action``).

Also provides:
- ``AsyncWebSocketClient``: pure-stdlib RFC 6455 WebSocket + ``tcp://`` NDJSON client
- ``decode_binary_rgb_frame`` / ``encode_binary_rgb_frame``: ``FRM1`` binary RGB codec
- ``AgentAction`` / ``make_action`` / ``empty_action``: canonical tick-level action helpers
- ``flatten_team_structured_obs`` & ``OBS_VECTOR_DIM``: fixed-size numeric observation encoder
"""

from __future__ import annotations

import asyncio
import base64
from collections import deque
from dataclasses import dataclass
import hashlib
import inspect
import json
import math
import os
import socket
import ssl
import struct
import threading
from typing import (
    Any,
    Callable,
    Deque,
    Dict,
    List,
    Mapping,
    Optional,
    Sequence,
    Tuple,
    Union,
)
from urllib.parse import urlparse

try:
    import numpy as np  # type: ignore

    HAS_NUMPY = True
except ImportError:  # pragma: no cover - pure Python fallback
    np = None  # type: ignore
    HAS_NUMPY = False


# =============================================================================
# Protocol Constants & Shared Schema Definitions
# =============================================================================

PROTOCOL_VERSION = "1.0"
DEFAULT_WS_URL = "ws://127.0.0.1:8766"
DEFAULT_TCP_URL = "tcp://127.0.0.1:8767"

TICK_RATE = 64
MAX_TURN_YAW_PER_TICK = 0.28
MAX_TURN_PITCH_PER_TICK = 0.22

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# RFC 6455 opcodes
WS_OP_CONTINUATION = 0x0
WS_OP_TEXT = 0x1
WS_OP_BINARY = 0x2
WS_OP_CLOSE = 0x8
WS_OP_PING = 0x9
WS_OP_PONG = 0xA

# Binary RGB frame wire constants (`apps/model-bridge/src/protocol.ts`)
BINARY_FRAME_HEADER_BYTES = 16
BINARY_FRAME_MAGIC_BYTES = b"FRM1"
BINARY_FRAME_MAGIC_U32_LE = 0x314D5246
_BINARY_FRAME_HEADER_STRUCT = struct.Struct("<4sIHHHBB")

# Observation categorical vocabularies (`packages/sim-core/src/types/*.ts`)
VISUAL_THEME_IDS: Tuple[str, ...] = (
    "sandstone",
    "cs16",
    "csgo",
    "cs2",
    "cyberpunk",
    "valorant",
    "cod",
    "apex",
)
BUILTIN_MAP_IDS: Tuple[str, ...] = (
    "sandstone_dual",
    "inferno_tactical",
    "ancient_ruins",
)
MATCH_PHASES: Tuple[str, ...] = ("live", "round_end", "match_end")
ZONE_IDS: Tuple[str, ...] = (
    "T_SPAWN",
    "CT_SPAWN",
    "T_MID",
    "MID",
    "CT_MID",
    "A_DOORS",
    "A_LONG",
    "A_SHORT",
    "SITE_A",
    "B_TUNNEL",
    "SITE_B",
)
EQUIP_SLOTS: Tuple[int, ...] = (1, 2, 3, 4, 5, 6, 7)
BOMB_STATUSES: Tuple[str, ...] = (
    "carried",
    "dropped",
    "planted",
    "defused",
    "exploded",
)
BOMB_SITES: Tuple[Optional[str], ...] = ("A", "B", None)
OBJECTIVE_SOUND_KINDS = frozenset(
    ("plant_start", "plant_complete", "defuse_start", "bomb_tick")
)

_PHASE_TO_IDX: Dict[str, int] = {name: i for i, name in enumerate(MATCH_PHASES)}
_ZONE_TO_IDX: Dict[str, int] = {name: i for i, name in enumerate(ZONE_IDS)}
_SLOT_TO_IDX: Dict[int, int] = {slot: i for i, slot in enumerate(EQUIP_SLOTS)}
_BOMB_STATUS_TO_IDX: Dict[str, int] = {name: i for i, name in enumerate(BOMB_STATUSES)}

# Fixed feature vector layout constants
OBS_MAX_VISIBLE_ENEMIES = 5
OBS_VISIBLE_ENEMY_DIM = 13
OBS_MAX_TEAMMATES = 4
OBS_TEAMMATE_DIM = 8
OBS_MAX_HEARD_SOUNDS = 4
OBS_HEARD_SOUND_DIM = 9
OBS_MAX_TEAM_INTEL = 3
OBS_TEAM_INTEL_DIM = 6
OBS_LOCAL_RAY_COUNT = 16
OBS_LOCAL_RAY_MAX_DIST = 25.0

OBS_FEATURE_LAYOUT: Dict[str, Tuple[int, int]] = {
    "match_scalars": (0, 7),
    "self_state": (7, 54),
    "visible_enemies": (54, 119),
    "teammates": (119, 151),
    "heard_sounds": (151, 187),
    "team_intel": (187, 205),
    "objective": (205, 220),
    "damage_indicator": (220, 224),
    "local_rays": (224, 240),
}
OBS_VECTOR_DIM = 240


# =============================================================================
# Exceptions
# =============================================================================


class BridgeError(RuntimeError):
    """Base exception for Model Bridge SDK errors."""


class WebSocketError(BridgeError):
    """Raised on RFC 6455 handshake or framing violations."""


class WebSocketClosedError(WebSocketError):
    """Raised when the remote WebSocket or TCP peer closes the connection."""

    def __init__(self, code: int = 1000, reason: str = "") -> None:
        self.code = code
        self.reason = reason
        msg = f"Connection closed (code={code}"
        if reason:
            msg += f", reason={reason!r}"
        msg += ")"
        super().__init__(msg)


class BridgeProtocolError(BridgeError):
    """Raised when the bridge server returns an explicit ``error`` message."""

    def __init__(
        self, code: str, message: str, match_id: Optional[str] = None
    ) -> None:
        self.code = code
        self.server_message = message
        self.match_id = match_id
        prefix = f"[{code}]"
        if match_id:
            prefix += f" (match={match_id})"
        super().__init__(f"{prefix} {message}")


# =============================================================================
# Action Helpers
# =============================================================================


def _clamp_finite(value: Any, lo: float, hi: float) -> float:
    try:
        f = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(f):
        return 0.0
    if f < lo:
        return lo
    if f > hi:
        return hi
    return f


def _sanitize_equip_slot(value: Any) -> int:
    try:
        slot = int(value)
    except (TypeError, ValueError):
        return 0
    return slot if 1 <= slot <= 7 else 0


@dataclass
class AgentAction:
    """Canonical tick-level action matching ``packages/sim-core/src/types/action.ts``."""

    moveForward: float = 0.0
    moveRight: float = 0.0
    turnYaw: float = 0.0
    turnPitch: float = 0.0
    walk: bool = False
    crouch: bool = False
    jump: bool = False
    fire: bool = False
    reload: bool = False
    interact: bool = False
    equipSlot: int = 0
    dropUtility: bool = False

    def to_dict(self) -> Dict[str, Any]:
        """Convert to a sanitized wire-ready JSON dictionary."""
        return make_action(
            moveForward=self.moveForward,
            moveRight=self.moveRight,
            turnYaw=self.turnYaw,
            turnPitch=self.turnPitch,
            walk=self.walk,
            crouch=self.crouch,
            jump=self.jump,
            fire=self.fire,
            reload=self.reload,
            interact=self.interact,
            equipSlot=self.equipSlot,
            dropUtility=self.dropUtility,
        )


def make_action(
    moveForward: float = 0.0,
    moveRight: float = 0.0,
    turnYaw: float = 0.0,
    turnPitch: float = 0.0,
    walk: bool = False,
    crouch: bool = False,
    jump: bool = False,
    fire: bool = False,
    reload: bool = False,
    interact: bool = False,
    equipSlot: int = 0,
    dropUtility: bool = False,
) -> Dict[str, Any]:
    """Return a clean, clamped action dictionary matching ``AgentAction`` in TypeScript."""
    return {
        "moveForward": _clamp_finite(moveForward, -1.0, 1.0),
        "moveRight": _clamp_finite(moveRight, -1.0, 1.0),
        "turnYaw": _clamp_finite(
            turnYaw, -MAX_TURN_YAW_PER_TICK, MAX_TURN_YAW_PER_TICK
        ),
        "turnPitch": _clamp_finite(
            turnPitch, -MAX_TURN_PITCH_PER_TICK, MAX_TURN_PITCH_PER_TICK
        ),
        "walk": bool(walk),
        "crouch": bool(crouch),
        "jump": bool(jump),
        "fire": bool(fire),
        "reload": bool(reload),
        "interact": bool(interact),
        "equipSlot": _sanitize_equip_slot(equipSlot),
        "dropUtility": bool(dropUtility),
    }


def empty_action() -> Dict[str, Any]:
    """Return a zeroed no-op action dictionary."""
    return make_action()


def coerce_action_dict(action: Any) -> Dict[str, Any]:
    """Accept an ``AgentAction``, mapping, or None and return a sanitized wire dict."""
    if action is None:
        return empty_action()
    if isinstance(action, AgentAction):
        return action.to_dict()
    if isinstance(action, Mapping):
        return make_action(
            moveForward=action.get("moveForward", 0.0),
            moveRight=action.get("moveRight", 0.0),
            turnYaw=action.get("turnYaw", 0.0),
            turnPitch=action.get("turnPitch", 0.0),
            walk=action.get("walk", False),
            crouch=action.get("crouch", False),
            jump=action.get("jump", False),
            fire=action.get("fire", False),
            reload=action.get("reload", False),
            interact=action.get("interact", False),
            equipSlot=action.get("equipSlot", 0),
            dropUtility=action.get("dropUtility", False),
        )
    raise TypeError(f"Unsupported action type: {type(action)!r}")


# =============================================================================
# Binary RGB Frame Codec (`FRM1`)
# =============================================================================


@dataclass
class BinaryRgbFrame:
    """Decoded ``FRM1`` binary RGB/RGBA frame packet."""

    tick: int
    agent_id: int
    width: int
    height: int
    channels: int
    flags: int
    pixels: Any  # np.ndarray(H, W, C, uint8) when numpy is available, else bytes
    raw_bytes: bytes


def decode_binary_rgb_frame(
    data: Union[bytes, bytearray, memoryview],
    *,
    as_numpy: bool = True,
) -> BinaryRgbFrame:
    """Decode a raw ``FRM1`` binary WebSocket payload into a ``BinaryRgbFrame``.

    Wire layout (16-byte little-endian header + raw RGB/RGBA pixels):
      - ``[0..3]``   Magic ASCII ``"FRM1"`` (``0x46, 0x52, 0x4D, 0x31``)
      - ``[4..7]``   ``tick`` (``uint32LE``)
      - ``[8..9]``   ``agentId`` (``uint16LE``)
      - ``[10..11]`` ``width`` (``uint16LE``)
      - ``[12..13]`` ``height`` (``uint16LE``)
      - ``[14]``     ``channels`` (``uint8``: 3=RGB, 4=RGBA)
      - ``[15]``     ``flags`` (``uint8``: 0=raw)
      - ``[16..]``   pixel bytes (``width * height * channels``)
    """
    raw = bytes(data)
    if len(raw) < BINARY_FRAME_HEADER_BYTES:
        raise ValueError(f"Binary frame too short: {len(raw)} bytes")

    magic, tick, agent_id, width, height, channels, flags = (
        _BINARY_FRAME_HEADER_STRUCT.unpack_from(raw, 0)
    )
    if magic != BINARY_FRAME_MAGIC_BYTES:
        raise ValueError(f"Invalid binary frame magic: {magic!r} (expected b'FRM1')")
    if channels not in (3, 4):
        raise ValueError(f"Unsupported binary frame channels: {channels}")

    expected_len = width * height * channels
    payload = raw[BINARY_FRAME_HEADER_BYTES:]
    if len(payload) != expected_len:
        raise ValueError(
            f"Binary frame payload length mismatch: got {len(payload)}, expected {expected_len}"
        )

    if as_numpy and HAS_NUMPY:
        pixels: Any = np.frombuffer(payload, dtype=np.uint8).reshape(
            (height, width, channels)
        ).copy()
    else:
        pixels = payload

    return BinaryRgbFrame(
        tick=tick,
        agent_id=agent_id,
        width=width,
        height=height,
        channels=channels,
        flags=flags,
        pixels=pixels,
        raw_bytes=payload,
    )


def encode_binary_rgb_frame(
    tick: int,
    agent_id: int,
    width: int,
    height: int,
    channels: int,
    pixels: Union[bytes, bytearray, memoryview, Any],
    flags: int = 0,
) -> bytes:
    """Encode a raw RGB/RGBA pixel buffer into a ``FRM1`` binary packet."""
    if channels not in (3, 4):
        raise ValueError(f"Unsupported binary frame channels: {channels}")
    if HAS_NUMPY and isinstance(pixels, np.ndarray):
        raw_pixels = np.ascontiguousarray(pixels, dtype=np.uint8).tobytes()
    else:
        raw_pixels = bytes(pixels)

    expected_len = width * height * channels
    if len(raw_pixels) != expected_len:
        raise ValueError(
            f"Binary RGB pixel buffer length mismatch: got {len(raw_pixels)}, expected {expected_len}"
        )

    header = _BINARY_FRAME_HEADER_STRUCT.pack(
        BINARY_FRAME_MAGIC_BYTES,
        tick & 0xFFFFFFFF,
        agent_id & 0xFFFF,
        width & 0xFFFF,
        height & 0xFFFF,
        channels & 0xFF,
        flags & 0xFF,
    )
    return header + raw_pixels


def decode_base64_rgb_frame(
    obs: Mapping[str, Any], *, as_numpy: bool = True
) -> Optional[Any]:
    """Decode ``rgbFrameBase64`` from a ``SerializedMultimodalObservation`` if present."""
    b64 = obs.get("rgbFrameBase64")
    if not b64:
        return None
    raw = base64.b64decode(b64)
    width = int(obs.get("width", 0))
    height = int(obs.get("height", 0))
    channels = int(obs.get("channels", 3))
    expected = width * height * channels
    if as_numpy and HAS_NUMPY and expected > 0 and len(raw) == expected:
        return np.frombuffer(raw, dtype=np.uint8).reshape((height, width, channels)).copy()
    return raw


# =============================================================================
# Observation Vectorizer (`flatten_team_structured_obs`)
# =============================================================================


def _safe_float(value: Any, default: float = 0.0) -> float:
    if value is None:
        return default
    try:
        f = float(value)
    except (TypeError, ValueError):
        return default
    return f if math.isfinite(f) else default


def _vec3_xyz(v: Any) -> Tuple[float, float, float]:
    if not isinstance(v, Mapping):
        return (0.0, 0.0, 0.0)
    return (
        _safe_float(v.get("x")),
        _safe_float(v.get("y")),
        _safe_float(v.get("z")),
    )


def flatten_team_structured_obs(
    obs: Optional[Mapping[str, Any]],
    *,
    as_numpy: bool = True,
) -> Union[List[float], Any]:
    """Flatten a ``TeamStructuredObservation`` dictionary into a fixed-length vector.

    Always outputs an exact length of ``OBS_VECTOR_DIM`` (240) finite floats,
    regardless of missing fields, empty entity lists, or ``teamSize < 5``.

    Returns:
        ``numpy.ndarray`` of dtype ``float32`` and shape ``(240,)`` when ``numpy``
        is installed and ``as_numpy=True``; otherwise ``list[float]`` of length 240.
    """
    out: List[float] = [0.0] * OBS_VECTOR_DIM
    obs_map: Mapping[str, Any] = obs if isinstance(obs, Mapping) else {}

    # -------------------------------------------------------------------------
    # 1. Match & round scalars [0..7)
    # -------------------------------------------------------------------------
    idx = 0
    score = obs_map.get("score")
    score_map = score if isinstance(score, Mapping) else {}
    out[idx] = _safe_float(obs_map.get("round")) / 12.0
    out[idx + 1] = _safe_float(obs_map.get("roundTimeRemaining")) / 115.0
    out[idx + 2] = _safe_float(score_map.get("CT")) / 12.0
    out[idx + 3] = _safe_float(score_map.get("T")) / 12.0
    idx += 4

    phase_idx = _PHASE_TO_IDX.get(str(obs_map.get("phase", "")))
    if phase_idx is not None:
        out[idx + phase_idx] = 1.0
    idx += len(MATCH_PHASES)  # -> 7

    # -------------------------------------------------------------------------
    # 2. Self state [7..54)
    # -------------------------------------------------------------------------
    self_raw = obs_map.get("self")
    self_state: Mapping[str, Any] = self_raw if isinstance(self_raw, Mapping) else {}
    sx, sy, sz = _vec3_xyz(self_state.get("pos"))
    vx, vy, vz = _vec3_xyz(self_state.get("vel"))
    yaw = _safe_float(self_state.get("yaw"))
    pitch = _safe_float(self_state.get("pitch"))

    out[idx] = 1.0 if self_state.get("alive") else 0.0
    out[idx + 1] = sx / 40.0
    out[idx + 2] = sy / 5.0
    out[idx + 3] = sz / 40.0
    out[idx + 4] = vx / 10.0
    out[idx + 5] = vy / 10.0
    out[idx + 6] = vz / 10.0
    out[idx + 7] = _safe_float(self_state.get("speed2D")) / 10.0
    out[idx + 8] = 1.0 if self_state.get("counterStrafeReady") else 0.0
    out[idx + 9] = math.sin(yaw)
    out[idx + 10] = math.cos(yaw)
    out[idx + 11] = pitch / (math.pi * 0.5)
    out[idx + 12] = 1.0 if self_state.get("crouched") else 0.0
    out[idx + 13] = 1.0 if self_state.get("walking") else 0.0
    out[idx + 14] = 1.0 if self_state.get("grounded") else 0.0
    out[idx + 15] = _safe_float(self_state.get("hp")) / 100.0
    out[idx + 16] = _safe_float(self_state.get("armor")) / 100.0
    out[idx + 17] = _safe_float(self_state.get("ammo")) / 30.0
    out[idx + 18] = _safe_float(self_state.get("reserve")) / 120.0
    out[idx + 19] = 1.0 if self_state.get("reloading") else 0.0
    out[idx + 20] = _safe_float(self_state.get("smokes"))
    out[idx + 21] = _safe_float(self_state.get("flashes")) / 2.0
    out[idx + 22] = _safe_float(self_state.get("molotovs"))
    out[idx + 23] = _safe_float(self_state.get("hes"))
    out[idx + 24] = _safe_float(self_state.get("flashBlindness"))
    out[idx + 25] = 1.0 if self_state.get("inSmoke") else 0.0
    out[idx + 26] = 1.0 if self_state.get("hasBomb") else 0.0
    out[idx + 27] = 1.0 if self_state.get("hasDefuseKit") else 0.0
    out[idx + 28] = _safe_float(self_state.get("spreadCurrent"))
    idx += 29

    zone_idx = _ZONE_TO_IDX.get(str(self_state.get("zoneId", "")))
    if zone_idx is not None:
        out[idx + zone_idx] = 1.0
    idx += len(ZONE_IDS)  # +11

    raw_slot = self_state.get("activeSlot")
    slot_idx = _SLOT_TO_IDX.get(int(raw_slot)) if isinstance(raw_slot, (int, float)) else None
    if slot_idx is not None:
        out[idx + slot_idx] = 1.0
    idx += len(EQUIP_SLOTS)  # +7 -> 54

    # -------------------------------------------------------------------------
    # 3. Top-K (K=5) visibleEnemies [54..119)
    # -------------------------------------------------------------------------
    raw_enemies = obs_map.get("visibleEnemies")
    enemies: List[Mapping[str, Any]] = (
        [e for e in raw_enemies if isinstance(e, Mapping)]
        if isinstance(raw_enemies, Sequence) and not isinstance(raw_enemies, (str, bytes))
        else []
    )
    enemies.sort(key=lambda e: _safe_float(e.get("distance"), 999.0))

    for slot in range(OBS_MAX_VISIBLE_ENEMIES):
        base = idx + slot * OBS_VISIBLE_ENEMY_DIM
        if slot < len(enemies):
            e = enemies[slot]
            ex, ey, ez = _vec3_xyz(e.get("pos"))
            evx, evy, evz = _vec3_xyz(e.get("vel"))
            bearing = _safe_float(e.get("relativeBearing"))
            out[base] = 1.0
            out[base + 1] = _safe_float(e.get("distance")) / 65.0
            out[base + 2] = math.sin(bearing)
            out[base + 3] = math.cos(bearing)
            out[base + 4] = (ex - sx) / 50.0
            out[base + 5] = (ey - sy) / 50.0
            out[base + 6] = (ez - sz) / 50.0
            out[base + 7] = evx / 10.0
            out[base + 8] = evy / 10.0
            out[base + 9] = evz / 10.0
            out[base + 10] = 1.0 if e.get("crouched") else 0.0
            out[base + 11] = 1.0 if e.get("headVisible") else 0.0
            out[base + 12] = 1.0 if e.get("bodyVisible") else 0.0
    idx += OBS_MAX_VISIBLE_ENEMIES * OBS_VISIBLE_ENEMY_DIM  # +65 -> 119

    # -------------------------------------------------------------------------
    # 4. Up to 4 teammates [119..151)
    # -------------------------------------------------------------------------
    self_id = self_state.get("id")
    raw_mates = obs_map.get("teammates")
    teammates: List[Mapping[str, Any]] = (
        [
            tm
            for tm in raw_mates
            if isinstance(tm, Mapping) and (self_id is None or tm.get("id") != self_id)
        ]
        if isinstance(raw_mates, Sequence) and not isinstance(raw_mates, (str, bytes))
        else []
    )
    teammates.sort(key=lambda tm: int(_safe_float(tm.get("id"), 999.0)))

    for slot in range(OBS_MAX_TEAMMATES):
        base = idx + slot * OBS_TEAMMATE_DIM
        if slot < len(teammates):
            tm = teammates[slot]
            tx, ty, tz = _vec3_xyz(tm.get("pos"))
            out[base] = 1.0
            out[base + 1] = 1.0 if tm.get("alive") else 0.0
            out[base + 2] = (tx - sx) / 50.0
            out[base + 3] = (ty - sy) / 50.0
            out[base + 4] = (tz - sz) / 50.0
            out[base + 5] = _safe_float(tm.get("hp")) / 100.0
            out[base + 6] = 1.0 if tm.get("hasBomb") else 0.0
            out[base + 7] = 1.0 if tm.get("reloading") else 0.0
    idx += OBS_MAX_TEAMMATES * OBS_TEAMMATE_DIM  # +32 -> 151

    # -------------------------------------------------------------------------
    # 5. Top-K (K=4) heardSounds [151..187)
    # -------------------------------------------------------------------------
    raw_sounds = obs_map.get("heardSounds")
    sounds: List[Mapping[str, Any]] = (
        [s for s in raw_sounds if isinstance(s, Mapping)]
        if isinstance(raw_sounds, Sequence) and not isinstance(raw_sounds, (str, bytes))
        else []
    )
    sounds.sort(
        key=lambda s: (
            _safe_float(s.get("ageSeconds"), 99.0),
            -_safe_float(s.get("intensity"), 0.0),
        )
    )

    for slot in range(OBS_MAX_HEARD_SOUNDS):
        base = idx + slot * OBS_HEARD_SOUND_DIM
        if slot < len(sounds):
            s = sounds[slot]
            bearing = _safe_float(s.get("relativeBearing"))
            kind = str(s.get("kind", ""))
            out[base] = 1.0
            out[base + 1] = _safe_float(s.get("ageSeconds"))
            out[base + 2] = math.sin(bearing)
            out[base + 3] = math.cos(bearing)
            out[base + 4] = _safe_float(s.get("estimatedDistance")) / 65.0
            out[base + 5] = _safe_float(s.get("intensity"))
            out[base + 6] = 1.0 if kind == "gunshot" else 0.0
            out[base + 7] = 1.0 if kind == "footstep" else 0.0
            out[base + 8] = 1.0 if kind in OBJECTIVE_SOUND_KINDS else 0.0
    idx += OBS_MAX_HEARD_SOUNDS * OBS_HEARD_SOUND_DIM  # +36 -> 187

    # -------------------------------------------------------------------------
    # 6. Top-K (K=3) teamIntel [187..205)
    # -------------------------------------------------------------------------
    raw_intel = obs_map.get("teamIntel")
    intel_list: List[Mapping[str, Any]] = (
        [ti for ti in raw_intel if isinstance(ti, Mapping)]
        if isinstance(raw_intel, Sequence) and not isinstance(raw_intel, (str, bytes))
        else []
    )
    intel_list.sort(
        key=lambda ti: (
            -_safe_float(ti.get("confidence"), 0.0),
            _safe_float(ti.get("ageSeconds"), 99.0),
        )
    )

    for slot in range(OBS_MAX_TEAM_INTEL):
        base = idx + slot * OBS_TEAM_INTEL_DIM
        if slot < len(intel_list):
            ti = intel_list[slot]
            ix, iy, iz = _vec3_xyz(ti.get("pos"))
            out[base] = 1.0
            out[base + 1] = (ix - sx) / 50.0
            out[base + 2] = (iy - sy) / 50.0
            out[base + 3] = (iz - sz) / 50.0
            out[base + 4] = _safe_float(ti.get("ageSeconds")) / 8.0
            out[base + 5] = _safe_float(ti.get("confidence"))
    idx += OBS_MAX_TEAM_INTEL * OBS_TEAM_INTEL_DIM  # +18 -> 205

    # -------------------------------------------------------------------------
    # 7. Objective [205..220)
    # -------------------------------------------------------------------------
    raw_obj = obs_map.get("objective")
    obj: Mapping[str, Any] = raw_obj if isinstance(raw_obj, Mapping) else {}

    bstat_idx = _BOMB_STATUS_TO_IDX.get(str(obj.get("bombStatus", "")))
    if bstat_idx is not None:
        out[idx + bstat_idx] = 1.0
    idx += len(BOMB_STATUSES)  # +5

    bsite = obj.get("bombSite")
    if bsite == "A":
        out[idx] = 1.0
    elif bsite == "B":
        out[idx + 1] = 1.0
    else:
        out[idx + 2] = 1.0
    idx += 3

    kbp = obj.get("knownBombPos")
    if isinstance(kbp, Mapping):
        bx, by, bz = _vec3_xyz(kbp)
        out[idx] = 1.0
        out[idx + 1] = (bx - sx) / 50.0
        out[idx + 2] = (by - sy) / 50.0
        out[idx + 3] = (bz - sz) / 50.0
    idx += 4

    out[idx] = _safe_float(obj.get("plantProgress"))
    out[idx + 1] = _safe_float(obj.get("defuseProgress"))
    fuse = obj.get("fuseRemaining")
    out[idx + 2] = _safe_float(fuse) / 40.0 if fuse is not None else 0.0
    idx += 3  # -> 220

    # -------------------------------------------------------------------------
    # 8. Damage indicator [220..224)
    # -------------------------------------------------------------------------
    raw_dmg = obs_map.get("damageIndicator")
    dmg: Mapping[str, Any] = raw_dmg if isinstance(raw_dmg, Mapping) else {}
    dmg_active = bool(dmg.get("active"))
    dmg_bearing = _safe_float(dmg.get("relativeBearing"))
    out[idx] = 1.0 if dmg_active else 0.0
    out[idx + 1] = math.sin(dmg_bearing) if dmg_active else 0.0
    out[idx + 2] = math.cos(dmg_bearing) if dmg_active else 0.0
    out[idx + 3] = _safe_float(dmg.get("intensity")) if dmg_active else 0.0
    idx += 4  # -> 224

    # -------------------------------------------------------------------------
    # 9. Local 16-ray horizontal depth scan [224..240)
    # -------------------------------------------------------------------------
    raw_rays = obs_map.get("localRayDistances")
    rays: Sequence[Any] = (
        raw_rays
        if isinstance(raw_rays, Sequence) and not isinstance(raw_rays, (str, bytes))
        else ()
    )
    for r in range(OBS_LOCAL_RAY_COUNT):
        dist = _safe_float(rays[r], OBS_LOCAL_RAY_MAX_DIST) if r < len(rays) else OBS_LOCAL_RAY_MAX_DIST
        out[idx + r] = max(0.0, min(1.0, dist / OBS_LOCAL_RAY_MAX_DIST))
    idx += OBS_LOCAL_RAY_COUNT  # -> 240

    if as_numpy and HAS_NUMPY:
        return np.asarray(out, dtype=np.float32)
    return out


# =============================================================================
# RFC 6455 Pure-Python Stdlib Asyncio WebSocket + TCP NDJSON Client
# =============================================================================


def _apply_ws_mask(payload: bytes, mask: bytes) -> bytes:
    """Apply RFC 6455 4-byte XOR mask quickly using C-speed big-int XOR."""
    n = len(payload)
    if n == 0:
        return b""
    repeated = (mask * ((n + 3) // 4))[:n]
    xored = int.from_bytes(payload, "big") ^ int.from_bytes(repeated, "big")
    return xored.to_bytes(n, "big")


class AsyncWebSocketClient:
    """Standards-compliant RFC 6455 asyncio WebSocket client (pure Python stdlib).

    Also transparently supports ``tcp://host:port`` NDJSON transport when given a
    ``tcp://`` URL, exposing the exact same ``connect`` / ``send_json`` /
    ``recv_message`` / ``close`` API.

    Supported RFC 6455 features:
    - HTTP/1.1 Upgrade handshake with ``Sec-WebSocket-Key`` / ``Sec-WebSocket-Accept``
    - Client-to-server random 4-byte masking
    - 7-bit, 16-bit (126), and 64-bit (127) payload lengths
    - Fragmented text & binary messages (``FIN=0`` + continuation frames)
    - Control frames interleaved mid-fragment (PING -> automatic PONG, PONG, CLOSE)
    - Text JSON frames AND raw binary frames (e.g. ``FRM1`` RGB frames)
    """

    def __init__(
        self,
        url: str = DEFAULT_WS_URL,
        *,
        timeout: float = 30.0,
        stream_limit: int = 16 * 1024 * 1024,
        max_frame_size: int = 64 * 1024 * 1024,
    ) -> None:
        self.url = url
        self.timeout = timeout
        self.stream_limit = stream_limit
        self.max_frame_size = max_frame_size

        parsed = urlparse(url)
        scheme = parsed.scheme.lower()
        if scheme not in ("ws", "wss", "tcp"):
            raise ValueError(
                f"Unsupported URL scheme {scheme!r} in {url!r}; expected ws://, wss://, or tcp://"
            )
        self.scheme = scheme
        self.is_tcp = scheme == "tcp"
        self.host = parsed.hostname or "127.0.0.1"
        if parsed.port is not None:
            self.port = parsed.port
        elif scheme == "wss":
            self.port = 443
        elif scheme == "tcp":
            self.port = 8767
        else:
            self.port = 80
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        self.path = path

        self._reader: Optional[asyncio.StreamReader] = None
        self._writer: Optional[asyncio.StreamWriter] = None
        self._write_lock = asyncio.Lock()
        self._closed = True
        self._close_sent = False
        self.welcome: Optional[Dict[str, Any]] = None
        self._pending_json: Deque[Dict[str, Any]] = deque()
        self._pending_binary: Deque[bytes] = deque()

    @property
    def is_connected(self) -> bool:
        return not self._closed and self._reader is not None and self._writer is not None

    async def __aenter__(self) -> "AsyncWebSocketClient":
        await self.connect()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()

    async def connect(self, *, expect_welcome: bool = False) -> Optional[Dict[str, Any]]:
        """Open the underlying socket and complete WebSocket HTTP upgrade if ``ws://``/``wss://``."""
        ssl_ctx = ssl.create_default_context() if self.scheme == "wss" else None
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(
                self.host,
                self.port,
                ssl=ssl_ctx,
                limit=self.stream_limit,
            ),
            timeout=self.timeout,
        )

        # Disable Nagle's algorithm for low-latency 64Hz RL step RTT
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass

        self._reader = reader
        self._writer = writer
        self._closed = False
        self._close_sent = False
        self._pending_json.clear()
        self._pending_binary.clear()

        if not self.is_tcp:
            try:
                await asyncio.wait_for(self._perform_ws_handshake(), timeout=self.timeout)
            except Exception:
                await self.close(send_close_frame=False)
                raise

        if expect_welcome:
            return await self.consume_welcome()
        return None

    async def _perform_ws_handshake(self) -> None:
        assert self._reader is not None and self._writer is not None

        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        expected_accept = base64.b64encode(
            hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")

        host_display = f"[{self.host}]" if ":" in self.host else self.host
        default_port = 443 if self.scheme == "wss" else 80
        host_header = (
            host_display if self.port == default_port else f"{host_display}:{self.port}"
        )

        req_lines = [
            f"GET {self.path} HTTP/1.1",
            f"Host: {host_header}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {ws_key}",
            "Sec-WebSocket-Version: 13",
            "User-Agent: TacticalFPS-PythonSDK/1.0",
            "",
            "",
        ]
        self._writer.write("\r\n".join(req_lines).encode("ascii"))
        await self._writer.drain()

        try:
            raw_headers = await self._reader.readuntil(b"\r\n\r\n")
        except asyncio.IncompleteReadError as exc:
            raise WebSocketError(
                "Connection closed during WebSocket HTTP upgrade handshake"
            ) from exc

        header_text = raw_headers.decode("iso-8859-1")
        lines = header_text.split("\r\n")
        if not lines:
            raise WebSocketError("Empty HTTP response during WebSocket upgrade")

        status_parts = lines[0].split(" ", 2)
        if len(status_parts) < 2 or status_parts[1] != "101":
            raise WebSocketError(f"WebSocket upgrade rejected: {lines[0]!r}")

        headers: Dict[str, str] = {}
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()

        upgrade = headers.get("upgrade", "").lower()
        if upgrade != "websocket":
            raise WebSocketError(f"Invalid Upgrade header: {upgrade!r}")

        accept = headers.get("sec-websocket-accept", "")
        if accept != expected_accept:
            raise WebSocketError(
                f"Sec-WebSocket-Accept mismatch: got {accept!r}, expected {expected_accept!r}"
            )

    async def consume_welcome(self, timeout: Optional[float] = None) -> Optional[Dict[str, Any]]:
        """Consume the bridge server's initial ``welcome`` greeting if present."""
        eff_timeout = self.timeout if timeout is None else timeout
        kind, payload = await self.recv_message(timeout=eff_timeout)
        if kind == "json" and isinstance(payload, dict) and payload.get("type") == "welcome":
            self.welcome = payload
            return payload
        if kind == "json" and isinstance(payload, dict):
            self._pending_json.append(payload)
        elif kind == "binary" and isinstance(payload, bytes):
            self._pending_binary.append(payload)
        return None

    async def _send_ws_frame(
        self, opcode: int, payload: bytes, *, fin: bool = True
    ) -> None:
        if self._closed or self._writer is None:
            raise WebSocketClosedError(1006, "Not connected")

        first_byte = (0x80 if fin else 0x00) | (opcode & 0x0F)
        length = len(payload)
        if length < 126:
            header = struct.pack("!BB", first_byte, 0x80 | length)
        elif length < 65536:
            header = struct.pack("!BBH", first_byte, 0x80 | 126, length)
        else:
            header = struct.pack("!BBQ", first_byte, 0x80 | 127, length)

        mask = os.urandom(4)
        masked_payload = _apply_ws_mask(payload, mask)

        async with self._write_lock:
            if self._closed or self._writer is None:
                raise WebSocketClosedError(1006, "Not connected")
            self._writer.write(header + mask + masked_payload)
            await self._writer.drain()

    async def send_text(self, text: str) -> None:
        """Send a UTF-8 text WebSocket frame (or newline-terminated line over TCP)."""
        if self.is_tcp:
            if self._closed or self._writer is None:
                raise WebSocketClosedError(1006, "Not connected")
            line = text if text.endswith("\n") else text + "\n"
            async with self._write_lock:
                self._writer.write(line.encode("utf-8"))
                await self._writer.drain()
            return
        await self._send_ws_frame(WS_OP_TEXT, text.encode("utf-8"), fin=True)

    async def send_binary(self, data: bytes) -> None:
        """Send a raw binary WebSocket frame."""
        if self.is_tcp:
            raise WebSocketError("Binary frames require ws:// or wss:// transport")
        await self._send_ws_frame(WS_OP_BINARY, bytes(data), fin=True)

    async def send_json(self, message: Mapping[str, Any]) -> None:
        """Serialize ``message`` as compact JSON and send over WS or TCP NDJSON."""
        encoded = json.dumps(message, separators=(",", ":"))
        await self.send_text(encoded)

    async def send_ping(self, payload: bytes = b"") -> None:
        """Send an RFC 6455 PING control frame."""
        if self.is_tcp:
            await self.send_json({"type": "ping"})
            return
        await self._send_ws_frame(WS_OP_PING, payload[:125], fin=True)

    async def _read_exact(self, n: int) -> bytes:
        assert self._reader is not None
        try:
            return await self._reader.readexactly(n)
        except asyncio.IncompleteReadError as exc:
            self._closed = True
            raise WebSocketClosedError(1006, "Unexpected EOF") from exc

    async def _recv_single_ws_frame(self) -> Tuple[bool, int, bytes]:
        hdr = await self._read_exact(2)
        b0, b1 = hdr[0], hdr[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F

        if length == 126:
            length = struct.unpack("!H", await self._read_exact(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await self._read_exact(8))[0]

        if length > self.max_frame_size:
            raise WebSocketError(
                f"Incoming WebSocket frame length {length} exceeds max_frame_size {self.max_frame_size}"
            )

        mask_key = await self._read_exact(4) if masked else b""
        payload = await self._read_exact(length) if length > 0 else b""
        if masked:
            payload = _apply_ws_mask(payload, mask_key)
        return fin, opcode, payload

    async def recv_frame(
        self, timeout: Optional[float] = None
    ) -> Tuple[int, Union[str, bytes]]:
        """Receive one complete logical WebSocket message (handling fragmentation & pings)."""
        if self.is_tcp:
            text = await self._recv_tcp_line(timeout=timeout)
            return WS_OP_TEXT, text

        async def _read_loop() -> Tuple[int, Union[str, bytes]]:
            msg_opcode: Optional[int] = None
            fragments: List[bytes] = []

            while True:
                fin, opcode, payload = await self._recv_single_ws_frame()

                # Control frames (RFC 6455 §5.5) may be injected between fragments
                if opcode == WS_OP_PING:
                    await self._send_ws_frame(WS_OP_PONG, payload[:125], fin=True)
                    continue
                if opcode == WS_OP_PONG:
                    continue
                if opcode == WS_OP_CLOSE:
                    code = 1005
                    reason = ""
                    if len(payload) >= 2:
                        code = struct.unpack("!H", payload[:2])[0]
                        reason = payload[2:].decode("utf-8", errors="replace")
                    if not self._close_sent:
                        try:
                            self._close_sent = True
                            close_body = struct.pack("!H", 1000)
                            await self._send_ws_frame(WS_OP_CLOSE, close_body, fin=True)
                        except Exception:
                            pass
                    await self.close(send_close_frame=False)
                    raise WebSocketClosedError(code, reason)

                if opcode in (WS_OP_TEXT, WS_OP_BINARY):
                    if msg_opcode is not None:
                        raise WebSocketError(
                            "Received new data frame while previous fragmented message was incomplete"
                        )
                    if fin:
                        if opcode == WS_OP_TEXT:
                            return WS_OP_TEXT, payload.decode("utf-8")
                        return WS_OP_BINARY, payload
                    msg_opcode = opcode
                    fragments = [payload]
                    continue

                if opcode == WS_OP_CONTINUATION:
                    if msg_opcode is None:
                        raise WebSocketError(
                            "Received continuation frame without an initial data frame"
                        )
                    fragments.append(payload)
                    if fin:
                        full = b"".join(fragments)
                        if msg_opcode == WS_OP_TEXT:
                            return WS_OP_TEXT, full.decode("utf-8")
                        return WS_OP_BINARY, full
                    continue

                raise WebSocketError(f"Unsupported WebSocket opcode: 0x{opcode:x}")

        eff_timeout = self.timeout if timeout is None else timeout
        if eff_timeout is None:
            return await _read_loop()
        return await asyncio.wait_for(_read_loop(), timeout=eff_timeout)

    async def _recv_tcp_line(self, timeout: Optional[float] = None) -> str:
        assert self._reader is not None

        async def _loop() -> str:
            while True:
                raw_line = await self._reader.readline()  # type: ignore[union-attr]
                if not raw_line:
                    self._closed = True
                    raise WebSocketClosedError(1006, "TCP peer closed stream")
                line = raw_line.decode("utf-8").strip()
                if line:
                    return line

        eff_timeout = self.timeout if timeout is None else timeout
        if eff_timeout is None:
            return await _loop()
        return await asyncio.wait_for(_loop(), timeout=eff_timeout)

    async def recv_message(
        self, timeout: Optional[float] = None
    ) -> Tuple[str, Union[Dict[str, Any], bytes]]:
        """Receive the next decoded message as ``('json', dict)`` or ``('binary', bytes)``."""
        if self._pending_json:
            return "json", self._pending_json.popleft()
        if self._pending_binary:
            return "binary", self._pending_binary.popleft()

        opcode, data = await self.recv_frame(timeout=timeout)
        if opcode == WS_OP_BINARY:
            assert isinstance(data, bytes)
            return "binary", data
        assert isinstance(data, str)
        parsed = json.loads(data)
        if not isinstance(parsed, dict):
            raise WebSocketError(f"Expected JSON object from bridge, got {type(parsed)!r}")
        return "json", parsed

    async def recv_json(self, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Receive the next JSON message, buffering any interleaved binary frames."""
        if self._pending_json:
            return self._pending_json.popleft()
        while True:
            opcode, data = await self.recv_frame(timeout=timeout)
            if opcode == WS_OP_BINARY:
                assert isinstance(data, bytes)
                self._pending_binary.append(data)
                continue
            assert isinstance(data, str)
            parsed = json.loads(data)
            if not isinstance(parsed, dict):
                raise WebSocketError(
                    f"Expected JSON object from bridge, got {type(parsed)!r}"
                )
            return parsed

    async def recv_binary(self, timeout: Optional[float] = None) -> bytes:
        """Receive the next binary frame, buffering any interleaved JSON messages."""
        if self._pending_binary:
            return self._pending_binary.popleft()
        while True:
            opcode, data = await self.recv_frame(timeout=timeout)
            if opcode == WS_OP_BINARY:
                assert isinstance(data, bytes)
                return data
            assert isinstance(data, str)
            parsed = json.loads(data)
            if isinstance(parsed, dict):
                self._pending_json.append(parsed)

    async def close(
        self, code: int = 1000, reason: str = "", *, send_close_frame: bool = True
    ) -> None:
        """Cleanly close the WebSocket / TCP connection."""
        if not self._closed and not self.is_tcp and send_close_frame and not self._close_sent:
            self._close_sent = True
            try:
                payload = struct.pack("!H", code) + reason.encode("utf-8")[:123]
                await self._send_ws_frame(WS_OP_CLOSE, payload, fin=True)
            except Exception:
                pass

        self._closed = True
        writer = self._writer
        self._writer = None
        self._reader = None
        if writer is not None:
            try:
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), timeout=2.0)
            except Exception:
                pass


# =============================================================================
# Internal Protocol Helpers (Binary Frame Attachment & Message Dispatch)
# =============================================================================


async def _recv_expected_json(
    ws: AsyncWebSocketClient,
    expected_types: Tuple[str, ...],
    *,
    timeout: Optional[float] = None,
) -> Dict[str, Any]:
    """Read JSON messages until one of ``expected_types`` arrives; raise on ``error``."""
    while True:
        msg = await ws.recv_json(timeout=timeout)
        msg_type = msg.get("type")
        if msg_type == "welcome":
            ws.welcome = msg
            continue
        if msg_type == "pong":
            continue
        if msg_type == "error":
            raise BridgeProtocolError(
                code=str(msg.get("code", "UNKNOWN_ERROR")),
                message=str(msg.get("message", "Unknown bridge server error")),
                match_id=msg.get("matchId"),
            )
        if msg_type in expected_types:
            return msg
        # Unexpected async notification — ignore or keep waiting


async def _attach_binary_frames_for_step(
    ws: AsyncWebSocketClient,
    step_msg: Dict[str, Any],
    *,
    timeout: Optional[float] = None,
) -> None:
    """Read and decode any trailing ``FRM1`` binary frames referenced by ``step_obs``."""
    mode = step_msg.get("mode")
    expected_obs_by_agent: Dict[int, Dict[str, Any]] = {}

    if mode in ("centralized_team", "bot_recorder"):
        agents_map = step_msg.get("agents")
        if isinstance(agents_map, dict):
            for k, obs in agents_map.items():
                if isinstance(obs, dict) and obs.get("rgbEncoding") == "binary_frame":
                    expected_obs_by_agent[int(k)] = obs
    elif mode == "decentralized_agents":
        obs = step_msg.get("obs")
        agent_id = step_msg.get("agentId")
        if (
            isinstance(obs, dict)
            and agent_id is not None
            and obs.get("rgbEncoding") == "binary_frame"
        ):
            expected_obs_by_agent[int(agent_id)] = obs

    if not expected_obs_by_agent or ws.is_tcp:
        return

    remaining = set(expected_obs_by_agent.keys())
    step_tick = step_msg.get("tick")
    deferred: List[bytes] = []

    while remaining:
        raw_frame = await ws.recv_binary(timeout=timeout)
        packet = decode_binary_rgb_frame(raw_frame)
        if packet.agent_id in remaining and (
            step_tick is None or packet.tick == int(step_tick)
        ):
            target_obs = expected_obs_by_agent[packet.agent_id]
            target_obs["rgbFrame"] = packet.pixels
            target_obs["rgbFramePacket"] = packet
            target_obs["rgbBytes"] = packet.raw_bytes
            remaining.remove(packet.agent_id)
        else:
            deferred.append(raw_frame)

    for raw in reversed(deferred):
        ws._pending_binary.appendleft(raw)


def _build_sim_config(
    *,
    seed: int,
    game_mode: str,
    team_size: int,
    record_replay: bool,
    map_id: str,
    max_rounds: Optional[int],
    round_time_seconds: Optional[float] = None,
) -> Dict[str, Any]:
    cfg: Dict[str, Any] = {
        "seed": int(seed),
        "mode": game_mode,
        "mapId": map_id,
        "teamSize": int(team_size),
        "recordReplay": bool(record_replay),
    }
    if max_rounds is not None:
        cfg["maxRounds"] = int(max_rounds)
    if round_time_seconds is not None:
        cfg["roundTimeSeconds"] = float(round_time_seconds)
    return cfg


# =============================================================================
# Mode 1: CentralizedTeamEnv (1 model -> entire team, synchronous Gym-style API)
# =============================================================================


class CentralizedTeamEnv:
    """Synchronous Gymnasium-style environment for Mode 1 (``centralized_team``).

    Controls an entire team (e.g. all 5 T agents ``[5, 6, 7, 8, 9]`` or all 5 CT
    agents ``[0, 1, 2, 3, 4]``) from a single Python model connection against
    built-in Rule Bots on the opposing side.
    """

    def __init__(
        self,
        url: str = DEFAULT_WS_URL,
        team: str = "T",
        access_mode: str = "team_structured",
        decision_stride: int = 4,
        max_ticks: int = 320,
        ct_preset: str = "structured",
        t_preset: str = "adaptive",
        game_mode: str = "bomb_defusal",
        team_size: int = 5,
        seed: int = 20261213,
        record_replay: bool = False,
        reward_config: Optional[Mapping[str, float]] = None,
        multimodal: Optional[Mapping[str, Any]] = None,
        *,
        model_name: str = "centralized_python_policy",
        map_id: str = "sandstone_dual",
        visual_theme: str = "sandstone",
        randomize_theme_per_round: bool = False,
        available_themes: Optional[Sequence[str]] = None,
        max_rounds: Optional[int] = None,
        round_time_seconds: Optional[float] = None,
        timeout: float = 30.0,
    ) -> None:
        if team not in ("CT", "T"):
            raise ValueError(f"team must be 'CT' or 'T', got {team!r}")
        self.url = url
        self.team = team
        self.access_mode = access_mode
        self.decision_stride = int(decision_stride)
        self.max_ticks = int(max_ticks)
        self.ct_preset = ct_preset
        self.t_preset = t_preset
        self.game_mode = game_mode
        self.team_size = int(team_size)
        self.seed = int(seed)
        self.record_replay = bool(record_replay)
        self.reward_config = dict(reward_config) if reward_config is not None else None
        self.multimodal = dict(multimodal) if multimodal is not None else None
        self.model_name = model_name
        self.map_id = map_id
        self.visual_theme = visual_theme
        self.randomize_theme_per_round = bool(randomize_theme_per_round)
        self.available_themes: Optional[List[str]] = (
            [str(t) for t in available_themes] if available_themes is not None else None
        )
        self.max_rounds = max_rounds
        self.round_time_seconds = round_time_seconds
        self.timeout = float(timeout)

        self.match_id: Optional[str] = None
        self.agent_ids: List[int] = []
        self.all_agent_ids: Dict[str, List[int]] = {}
        self.last_tick: int = 0
        self.terminated: bool = False
        self.truncated: bool = False
        self._req_seq: int = 0
        self._ws: Optional[AsyncWebSocketClient] = None
        self._closed: bool = False

        # Dedicated event loop (uses background thread only if caller already has a running loop)
        self._loop = asyncio.new_event_loop()
        self._loop_thread: Optional[threading.Thread] = None
        try:
            asyncio.get_running_loop()
            caller_has_loop = True
        except RuntimeError:
            caller_has_loop = False

        if caller_has_loop:
            self._loop_thread = threading.Thread(
                target=self._loop.run_forever,
                name="CentralizedTeamEnvLoop",
                daemon=True,
            )
            self._loop_thread.start()

    def _run_coro(self, coro: Any) -> Any:
        if self._loop_thread is not None:
            fut = asyncio.run_coroutine_threadsafe(coro, self._loop)
            return fut.result()
        return self._loop.run_until_complete(coro)

    def _next_req_id(self) -> str:
        self._req_seq += 1
        return f"ct-{self._req_seq}"

    def __enter__(self) -> "CentralizedTeamEnv":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    async def _ensure_match_async(self, seed: int) -> None:
        if self._ws is None or not self._ws.is_connected:
            self._ws = AsyncWebSocketClient(self.url, timeout=self.timeout)
            await self._ws.connect(expect_welcome=True)

        if self.match_id is None:
            create_msg: Dict[str, Any] = {
                "type": "create_match",
                "requestId": self._next_req_id(),
                "mode": "centralized_team",
                "accessMode": self.access_mode,
                "decisionStride": self.decision_stride,
                "maxTicks": self.max_ticks,
                "config": _build_sim_config(
                    seed=seed,
                    game_mode=self.game_mode,
                    team_size=self.team_size,
                    record_replay=self.record_replay,
                    map_id=self.map_id,
                    max_rounds=self.max_rounds,
                    round_time_seconds=self.round_time_seconds,
                ),
                "visualTheme": self.visual_theme,
                "randomizeThemePerRound": self.randomize_theme_per_round,
                "ctPreset": self.ct_preset,
                "tPreset": self.t_preset,
                "autoStart": False,
                "expectedTeams": [self.team],
            }
            if self.available_themes is not None:
                create_msg["availableThemes"] = self.available_themes
            if self.reward_config is not None:
                create_msg["rewardConfig"] = self.reward_config
            if self.multimodal is not None:
                create_msg["multimodal"] = self.multimodal

            await self._ws.send_json(create_msg)
            created = await _recv_expected_json(
                self._ws, ("match_created",), timeout=self.timeout
            )
            self.match_id = str(created["matchId"])
            raw_ids = created.get("agentIds") or {}
            self.all_agent_ids = {
                k: [int(x) for x in v] for k, v in raw_ids.items() if isinstance(v, list)
            }
            self.agent_ids = list(self.all_agent_ids.get(self.team, []))

            reg_msg: Dict[str, Any] = {
                "type": "register_team",
                "requestId": self._next_req_id(),
                "matchId": self.match_id,
                "team": self.team,
                "accessMode": self.access_mode,
                "modelName": self.model_name,
                "binaryFrames": bool((self.multimodal or {}).get("binaryFrames", False)),
            }
            await self._ws.send_json(reg_msg)
            registered = await _recv_expected_json(
                self._ws, ("registered",), timeout=self.timeout
            )
            if isinstance(registered.get("agentIds"), list):
                self.agent_ids = [int(x) for x in registered["agentIds"]]

    async def _reset_async(
        self,
        seed: Optional[int] = None,
        config: Optional[Mapping[str, Any]] = None,
        *,
        map_id: Optional[str] = None,
        visual_theme: Optional[str] = None,
        randomize_theme_per_round: Optional[bool] = None,
        available_themes: Optional[Sequence[str]] = None,
    ) -> Tuple[Dict[int, Dict[str, Any]], Dict[str, Any]]:
        if self._closed:
            raise BridgeError("Cannot reset a closed CentralizedTeamEnv")

        effective_seed = self.seed if seed is None else int(seed)
        self.seed = effective_seed
        if map_id is not None:
            self.map_id = map_id
        if visual_theme is not None:
            self.visual_theme = visual_theme
        if randomize_theme_per_round is not None:
            self.randomize_theme_per_round = bool(randomize_theme_per_round)
        if available_themes is not None:
            self.available_themes = [str(t) for t in available_themes]

        await self._ensure_match_async(effective_seed)
        assert self._ws is not None and self.match_id is not None

        reset_msg: Dict[str, Any] = {
            "type": "reset",
            "requestId": self._next_req_id(),
            "matchId": self.match_id,
            "seed": effective_seed,
            "decisionStride": self.decision_stride,
            "maxTicks": self.max_ticks,
            "visualTheme": self.visual_theme,
            "randomizeThemePerRound": self.randomize_theme_per_round,
        }
        if self.available_themes is not None:
            reset_msg["availableThemes"] = self.available_themes
        merged_cfg: Dict[str, Any] = dict(config) if config is not None else {}
        if map_id is not None:
            merged_cfg["mapId"] = map_id
        if merged_cfg:
            reset_msg["config"] = merged_cfg

        await self._ws.send_json(reset_msg)
        step_msg = await _recv_expected_json(
            self._ws, ("step_obs",), timeout=self.timeout
        )
        await _attach_binary_frames_for_step(self._ws, step_msg, timeout=self.timeout)

        obs_by_id = {
            int(k): v for k, v in (step_msg.get("agents") or {}).items()
        }
        self.last_tick = int(step_msg.get("tick", 0))
        self.truncated = bool(step_msg.get("truncated", False))
        done_flag = bool(step_msg.get("done", False))
        self.terminated = done_flag and not self.truncated

        info = dict(step_msg.get("info") or {})
        info.update(
            {
                "matchId": self.match_id,
                "tick": self.last_tick,
                "simTime": float(step_msg.get("simTime", 0.0)),
                "team": step_msg.get("team", self.team),
                "accessMode": step_msg.get("accessMode", self.access_mode),
                "teamReward": float(step_msg.get("teamReward", 0.0)),
                "done": done_flag,
                "truncated": self.truncated,
            }
        )
        return obs_by_id, info

    def reset(
        self,
        seed: Optional[int] = None,
        config: Optional[Mapping[str, Any]] = None,
        *,
        map_id: Optional[str] = None,
        visual_theme: Optional[str] = None,
        randomize_theme_per_round: Optional[bool] = None,
        available_themes: Optional[Sequence[str]] = None,
    ) -> Tuple[Dict[int, Dict[str, Any]], Dict[str, Any]]:
        """Create/register the match if needed, reset the simulation, and return initial obs."""
        return self._run_coro(
            self._reset_async(
                seed=seed,
                config=config,
                map_id=map_id,
                visual_theme=visual_theme,
                randomize_theme_per_round=randomize_theme_per_round,
                available_themes=available_themes,
            )
        )

    async def _step_async(
        self, actions: Mapping[int, Any]
    ) -> Tuple[
        Dict[int, Dict[str, Any]],
        Dict[int, float],
        float,
        bool,
        bool,
        Dict[str, Any],
    ]:
        if self._closed or self._ws is None or self.match_id is None:
            raise BridgeError("Call env.reset() before env.step()")

        wire_actions: Dict[str, Dict[str, Any]] = {
            str(int(agent_id)): coerce_action_dict(act)
            for agent_id, act in actions.items()
        }
        await self._ws.send_json(
            {
                "type": "step_actions",
                "matchId": self.match_id,
                "tick": self.last_tick,
                "actions": wire_actions,
            }
        )
        step_msg = await _recv_expected_json(
            self._ws, ("step_obs",), timeout=self.timeout
        )
        await _attach_binary_frames_for_step(self._ws, step_msg, timeout=self.timeout)

        obs_by_id = {
            int(k): v for k, v in (step_msg.get("agents") or {}).items()
        }
        rewards_by_id = {
            int(k): float(v) for k, v in (step_msg.get("rewards") or {}).items()
        }
        team_reward = float(step_msg.get("teamReward", 0.0))
        truncated = bool(step_msg.get("truncated", False))
        done_flag = bool(step_msg.get("done", False))
        terminated = done_flag and not truncated

        self.last_tick = int(step_msg.get("tick", self.last_tick))
        self.terminated = terminated
        self.truncated = truncated

        info = dict(step_msg.get("info") or {})
        info.update(
            {
                "matchId": self.match_id,
                "tick": self.last_tick,
                "simTime": float(step_msg.get("simTime", 0.0)),
                "team": step_msg.get("team", self.team),
                "accessMode": step_msg.get("accessMode", self.access_mode),
                "done": done_flag,
                "truncated": truncated,
            }
        )
        return obs_by_id, rewards_by_id, team_reward, terminated, truncated, info

    def step(
        self, actions: Mapping[int, Any]
    ) -> Tuple[
        Dict[int, Dict[str, Any]],
        Dict[int, float],
        float,
        bool,
        bool,
        Dict[str, Any],
    ]:
        """Submit batched actions for the controlled team and advance ``decision_stride`` ticks.

        Returns:
            ``(obs_by_agent_id, rewards_by_agent_id, team_reward, terminated, truncated, info)``
        """
        return self._run_coro(self._step_async(actions))

    async def _get_summary_async(self) -> Dict[str, Any]:
        if self._ws is None or self.match_id is None:
            raise BridgeError("No active match; call reset() first")
        await self._ws.send_json(
            {
                "type": "get_summary",
                "requestId": self._next_req_id(),
                "matchId": self.match_id,
            }
        )
        msg = await _recv_expected_json(
            self._ws, ("match_summary",), timeout=self.timeout
        )
        return dict(msg.get("summary") or {})

    def get_summary(self) -> Dict[str, Any]:
        """Fetch ``BridgeMatchSummary`` for the current match."""
        return self._run_coro(self._get_summary_async())

    async def _export_replay_async(self) -> Dict[str, Any]:
        if self._ws is None or self.match_id is None:
            raise BridgeError("No active match; call reset() first")
        await self._ws.send_json(
            {
                "type": "export_replay",
                "requestId": self._next_req_id(),
                "matchId": self.match_id,
            }
        )
        msg = await _recv_expected_json(
            self._ws, ("export_replay",), timeout=self.timeout
        )
        return dict(msg.get("replay") or {})

    def export_replay(self) -> Dict[str, Any]:
        """Fetch deterministic ``ReplayLog`` (requires ``record_replay=True``)."""
        return self._run_coro(self._export_replay_async())

    async def _close_async(self) -> None:
        ws = self._ws
        match_id = self.match_id
        self._ws = None
        self.match_id = None
        if ws is not None and ws.is_connected:
            if match_id is not None:
                try:
                    await ws.send_json(
                        {
                            "type": "close_match",
                            "requestId": self._next_req_id(),
                            "matchId": match_id,
                        }
                    )
                    await _recv_expected_json(ws, ("match_closed",), timeout=2.0)
                except Exception:
                    pass
            await ws.close()

    def close(self) -> None:
        """Close the remote match, socket connection, and internal asyncio event loop."""
        if self._closed:
            return
        self._closed = True
        try:
            self._run_coro(self._close_async())
        except Exception:
            pass
        finally:
            if self._loop_thread is not None:
                self._loop.call_soon_threadsafe(self._loop.stop)
                self._loop_thread.join(timeout=2.0)
                self._loop_thread = None
            if not self._loop.is_closed():
                self._loop.close()


# =============================================================================
# Mode 2: DecentralizedAgentClient & MultiModelArena (5 independent models -> 1 each)
# =============================================================================


AgentPolicyFn = Callable[[Dict[str, Any], float, bool, Dict[str, Any]], Any]


class DecentralizedAgentClient:
    """Independent asyncio WebSocket client controlling a single agent seat (Mode 2).

    Each instance establishes its OWN dedicated TCP/WebSocket connection to the
    model bridge, registers a single ``agent_id``, and strictly receives ONLY
    that seat's observation stream.
    """

    def __init__(
        self,
        url: str,
        match_id: str,
        agent_id: int,
        policy: AgentPolicyFn,
        *,
        access_mode: str = "team_structured",
        model_name: Optional[str] = None,
        binary_frames: bool = False,
        timeout: float = 30.0,
        verify_seat_isolation: bool = True,
    ) -> None:
        self.url = url
        self.match_id = match_id
        self.agent_id = int(agent_id)
        self.policy = policy
        self.access_mode = access_mode
        self.model_name = model_name or f"agent_model_{self.agent_id}"
        self.binary_frames = bool(binary_frames)
        self.timeout = float(timeout)
        self.verify_seat_isolation = bool(verify_seat_isolation)

    async def run(self) -> Dict[str, Any]:
        """Connect, register seat, step until episode completion, and return stats."""
        ws = AsyncWebSocketClient(self.url, timeout=self.timeout)
        steps = 0
        total_reward = 0.0
        kills = 0
        deaths = 0
        headshots = 0
        damage_dealt_hp = 0.0
        shots_fired = 0
        final_hp = 0.0
        final_alive = False
        last_tick = 0
        seat_verified = False
        team: Optional[str] = None

        try:
            await ws.connect(expect_welcome=True)
            await ws.send_json(
                {
                    "type": "register_agent",
                    "requestId": f"reg-{self.agent_id}",
                    "matchId": self.match_id,
                    "agentId": self.agent_id,
                    "accessMode": self.access_mode,
                    "modelName": self.model_name,
                    "binaryFrames": self.binary_frames,
                }
            )
            registered = await _recv_expected_json(
                ws, ("registered",), timeout=self.timeout
            )
            team = registered.get("team")

            while True:
                step_msg = await _recv_expected_json(
                    ws, ("step_obs",), timeout=self.timeout
                )
                await _attach_binary_frames_for_step(ws, step_msg, timeout=self.timeout)

                recv_agent_id = int(step_msg.get("agentId", -1))
                if recv_agent_id != self.agent_id:
                    raise BridgeError(
                        f"Seat isolation violation: client for seat {self.agent_id} "
                        f"received step_obs for seat {recv_agent_id}"
                    )

                obs = step_msg.get("obs") or {}
                if (
                    self.verify_seat_isolation
                    and isinstance(obs, Mapping)
                    and obs.get("accessMode") == "team_structured"
                ):
                    self_state = obs.get("self")
                    if not isinstance(self_state, Mapping) or int(
                        self_state.get("id", -1)
                    ) != self.agent_id:
                        raise BridgeError(
                            f"Seat observation leak: expected self.id={self.agent_id}, "
                            f"got {self_state.get('id') if isinstance(self_state, Mapping) else None!r}"
                        )
                    seat_verified = True

                if isinstance(obs, Mapping) and isinstance(obs.get("self"), Mapping):
                    final_hp = _safe_float(obs["self"].get("hp"))
                    final_alive = bool(obs["self"].get("alive"))

                reward = float(step_msg.get("reward", 0.0))
                team_reward = float(step_msg.get("teamReward", 0.0))
                done_flag = bool(step_msg.get("done", False))
                truncated = bool(step_msg.get("truncated", False))
                is_done = done_flag or truncated
                last_tick = int(step_msg.get("tick", last_tick))
                team = step_msg.get("team", team)

                total_reward += reward

                info = dict(step_msg.get("info") or {})
                info.update(
                    {
                        "matchId": self.match_id,
                        "agentId": self.agent_id,
                        "team": team,
                        "tick": last_tick,
                        "simTime": float(step_msg.get("simTime", 0.0)),
                        "teamReward": team_reward,
                        "done": done_flag,
                        "truncated": truncated,
                    }
                )

                breakdown_map = info.get("rewardBreakdown")
                if isinstance(breakdown_map, Mapping):
                    bd = breakdown_map.get(str(self.agent_id))
                    if isinstance(bd, Mapping):
                        kills += int(bd.get("kills", 0))
                        deaths += int(bd.get("deaths", 0))
                        headshots += int(bd.get("headshots", 0))
                        damage_dealt_hp += _safe_float(bd.get("damageDealtHp"))

                raw_action = self.policy(obs, reward, is_done, info)
                if inspect.isawaitable(raw_action):
                    raw_action = await raw_action

                if is_done:
                    break

                action_dict = coerce_action_dict(raw_action)
                if action_dict["fire"]:
                    shots_fired += 1
                steps += 1

                await ws.send_json(
                    {
                        "type": "agent_action",
                        "matchId": self.match_id,
                        "agentId": self.agent_id,
                        "tick": last_tick,
                        "action": action_dict,
                    }
                )
        finally:
            await ws.close()

        return {
            "agent_id": self.agent_id,
            "team": team,
            "model_name": self.model_name,
            "steps": steps,
            "total_reward": total_reward,
            "kills": kills,
            "deaths": deaths,
            "headshots": headshots,
            "damage_dealt_hp": damage_dealt_hp,
            "shots_fired": shots_fired,
            "final_hp": final_hp,
            "final_alive": final_alive,
            "last_tick": last_tick,
            "seat_verified": seat_verified,
        }


class MultiModelArena:
    """High-level asyncio coordinator for Mode 2 (``decentralized_agents``).

    Creates a ``decentralized_agents`` match with ``autoStart=True`` over a
    controller connection, spawns one completely independent
    ``DecentralizedAgentClient`` (with its own WebSocket) per policy in
    ``policies``, runs them all concurrently via ``asyncio.gather(...)``,
    collects the final ``BridgeMatchSummary``, and closes the match cleanly.
    """

    def __init__(
        self,
        url: str = DEFAULT_WS_URL,
        policies: Optional[Mapping[int, AgentPolicyFn]] = None,
        *,
        model_names: Optional[Mapping[int, str]] = None,
        access_mode: str = "team_structured",
        access_modes_by_agent: Optional[Mapping[int, str]] = None,
        decision_stride: int = 4,
        max_ticks: int = 320,
        ct_preset: str = "structured",
        t_preset: str = "adaptive",
        game_mode: str = "bomb_defusal",
        team_size: int = 5,
        seed: int = 20261214,
        record_replay: bool = False,
        reward_config: Optional[Mapping[str, float]] = None,
        multimodal: Optional[Mapping[str, Any]] = None,
        map_id: str = "sandstone_dual",
        visual_theme: str = "sandstone",
        randomize_theme_per_round: bool = False,
        available_themes: Optional[Sequence[str]] = None,
        max_rounds: Optional[int] = None,
        round_time_seconds: Optional[float] = None,
        timeout: float = 30.0,
    ) -> None:
        self.url = url
        self.policies: Dict[int, AgentPolicyFn] = (
            {int(k): v for k, v in policies.items()} if policies is not None else {}
        )
        self.model_names: Dict[int, str] = (
            {int(k): str(v) for k, v in model_names.items()}
            if model_names is not None
            else {}
        )
        self.access_mode = access_mode
        self.access_modes_by_agent: Dict[int, str] = (
            {int(k): str(v) for k, v in access_modes_by_agent.items()}
            if access_modes_by_agent is not None
            else {}
        )
        self.decision_stride = int(decision_stride)
        self.max_ticks = int(max_ticks)
        self.ct_preset = ct_preset
        self.t_preset = t_preset
        self.game_mode = game_mode
        self.team_size = int(team_size)
        self.seed = int(seed)
        self.record_replay = bool(record_replay)
        self.reward_config = dict(reward_config) if reward_config is not None else None
        self.multimodal = dict(multimodal) if multimodal is not None else None
        self.map_id = map_id
        self.visual_theme = visual_theme
        self.randomize_theme_per_round = bool(randomize_theme_per_round)
        self.available_themes: Optional[List[str]] = (
            [str(t) for t in available_themes] if available_themes is not None else None
        )
        self.max_rounds = max_rounds
        self.round_time_seconds = round_time_seconds
        self.timeout = float(timeout)

    async def run(
        self,
        policies: Optional[Mapping[int, AgentPolicyFn]] = None,
        *,
        model_names: Optional[Mapping[int, str]] = None,
        seed: Optional[int] = None,
        export_replay: bool = False,
    ) -> Dict[str, Any]:
        """Run a full multi-model match and return ``{'match_id', 'summary', 'agents'}``."""
        active_policies: Dict[int, AgentPolicyFn] = (
            {int(k): v for k, v in policies.items()}
            if policies is not None
            else dict(self.policies)
        )
        if not active_policies:
            raise ValueError("MultiModelArena requires at least one agent policy")

        active_names = dict(self.model_names)
        if model_names is not None:
            active_names.update({int(k): str(v) for k, v in model_names.items()})

        effective_seed = self.seed if seed is None else int(seed)
        expected_ids = sorted(active_policies.keys())
        use_binary = bool((self.multimodal or {}).get("binaryFrames", False))

        ctrl_ws = AsyncWebSocketClient(self.url, timeout=self.timeout)
        match_id: Optional[str] = None

        try:
            await ctrl_ws.connect(expect_welcome=True)
            create_msg: Dict[str, Any] = {
                "type": "create_match",
                "requestId": "arena-create",
                "mode": "decentralized_agents",
                "accessMode": self.access_mode,
                "decisionStride": self.decision_stride,
                "maxTicks": self.max_ticks,
                "config": _build_sim_config(
                    seed=effective_seed,
                    game_mode=self.game_mode,
                    team_size=self.team_size,
                    record_replay=self.record_replay or export_replay,
                    map_id=self.map_id,
                    max_rounds=self.max_rounds,
                    round_time_seconds=self.round_time_seconds,
                ),
                "visualTheme": self.visual_theme,
                "randomizeThemePerRound": self.randomize_theme_per_round,
                "ctPreset": self.ct_preset,
                "tPreset": self.t_preset,
                "autoStart": True,
                "expectedAgentIds": expected_ids,
            }
            if self.available_themes is not None:
                create_msg["availableThemes"] = self.available_themes
            if self.reward_config is not None:
                create_msg["rewardConfig"] = self.reward_config
            if self.multimodal is not None:
                create_msg["multimodal"] = self.multimodal

            await ctrl_ws.send_json(create_msg)
            created = await _recv_expected_json(
                ctrl_ws, ("match_created",), timeout=self.timeout
            )
            match_id = str(created["matchId"])

            clients = [
                DecentralizedAgentClient(
                    url=self.url,
                    match_id=match_id,
                    agent_id=aid,
                    policy=active_policies[aid],
                    access_mode=self.access_modes_by_agent.get(aid, self.access_mode),
                    model_name=active_names.get(aid, f"agent_model_{aid}"),
                    binary_frames=use_binary,
                    timeout=self.timeout,
                )
                for aid in expected_ids
            ]

            agent_results = await asyncio.gather(*(c.run() for c in clients))
            agents_by_id = {int(res["agent_id"]): res for res in agent_results}

            await ctrl_ws.send_json(
                {
                    "type": "get_summary",
                    "requestId": "arena-summary",
                    "matchId": match_id,
                }
            )
            summary_msg = await _recv_expected_json(
                ctrl_ws, ("match_summary",), timeout=self.timeout
            )
            result: Dict[str, Any] = {
                "match_id": match_id,
                "summary": dict(summary_msg.get("summary") or {}),
                "agents": agents_by_id,
            }

            if export_replay:
                await ctrl_ws.send_json(
                    {
                        "type": "export_replay",
                        "requestId": "arena-replay",
                        "matchId": match_id,
                    }
                )
                replay_msg = await _recv_expected_json(
                    ctrl_ws, ("export_replay",), timeout=self.timeout
                )
                result["replay"] = dict(replay_msg.get("replay") or {})

            return result
        finally:
            if match_id is not None and ctrl_ws.is_connected:
                try:
                    await ctrl_ws.send_json(
                        {
                            "type": "close_match",
                            "requestId": "arena-close",
                            "matchId": match_id,
                        }
                    )
                    await _recv_expected_json(ctrl_ws, ("match_closed",), timeout=2.0)
                except Exception:
                    pass
            await ctrl_ws.close()

    def run_sync(
        self,
        policies: Optional[Mapping[int, AgentPolicyFn]] = None,
        *,
        model_names: Optional[Mapping[int, str]] = None,
        seed: Optional[int] = None,
        export_replay: bool = False,
    ) -> Dict[str, Any]:
        """Synchronous convenience wrapper around ``asyncio.run(self.run(...))``."""
        return asyncio.run(
            self.run(
                policies=policies,
                model_names=model_names,
                seed=seed,
                export_replay=export_replay,
            )
        )


# =============================================================================
# Mode 3: BotRecorderEnv (Rule-Bot Multi-Map / Multi-Style Dataset Recorder)
# =============================================================================


class BotRecorderEnv:
    """Synchronous recorder client for ``bot_recorder`` mode.

    Internal ``BotMatchOrchestrator`` drives all agents on both sides cleanly while
    streaming causally aligned ``(obs, RGB frame, teacher_actions, rewards, mapId,
    activeVisualTheme)`` for RL / Behavior Cloning pretraining dataset collection.
    """

    def __init__(
        self,
        url: str = DEFAULT_WS_URL,
        *,
        map_id: str = "sandstone_dual",
        visual_theme: str = "sandstone",
        randomize_theme_per_round: bool = False,
        available_themes: Optional[Sequence[str]] = None,
        decision_stride: int = 4,
        max_ticks: int = 0,
        max_rounds: int = 10,
        round_time_seconds: Optional[float] = None,
        ct_preset: str = "structured",
        t_preset: str = "adaptive",
        game_mode: str = "bomb_defusal",
        team_size: int = 5,
        seed: int = 20261213,
        recorded_agent_ids: Optional[Sequence[int]] = None,
        include_rgb: bool = False,
        rgb_width: int = 64,
        rgb_height: int = 48,
        binary_frames: bool = True,
        include_structured_obs: bool = True,
        record_replay: bool = False,
        reward_config: Optional[Mapping[str, float]] = None,
        timeout: float = 30.0,
    ) -> None:
        self.url = url
        self.map_id = map_id
        self.visual_theme = visual_theme
        self.randomize_theme_per_round = bool(randomize_theme_per_round)
        self.available_themes: Optional[List[str]] = (
            [str(t) for t in available_themes] if available_themes is not None else None
        )
        self.decision_stride = int(decision_stride)
        self.max_ticks = int(max_ticks)
        self.max_rounds = int(max_rounds)
        self.round_time_seconds = round_time_seconds
        self.ct_preset = ct_preset
        self.t_preset = t_preset
        self.game_mode = game_mode
        self.team_size = int(team_size)
        self.seed = int(seed)
        self.recorded_agent_ids: Optional[List[int]] = (
            [int(x) for x in recorded_agent_ids] if recorded_agent_ids is not None else None
        )
        self.include_rgb = bool(include_rgb)
        self.rgb_width = int(rgb_width)
        self.rgb_height = int(rgb_height)
        self.binary_frames = bool(binary_frames)
        self.include_structured_obs = bool(include_structured_obs)
        self.record_replay = bool(record_replay)
        self.reward_config = dict(reward_config) if reward_config is not None else None
        self.timeout = float(timeout)

        self.access_mode = "multimodal_nonintrusive" if self.include_rgb else "team_structured"
        self.match_id: Optional[str] = None
        self.agent_ids: List[int] = []
        self.last_tick: int = 0
        self.terminated: bool = False
        self.truncated: bool = False
        self._req_seq: int = 0
        self._ws: Optional[AsyncWebSocketClient] = None
        self._closed: bool = False

        self._loop = asyncio.new_event_loop()
        self._loop_thread: Optional[threading.Thread] = None
        try:
            asyncio.get_running_loop()
            caller_has_loop = True
        except RuntimeError:
            caller_has_loop = False

        if caller_has_loop:
            self._loop_thread = threading.Thread(
                target=self._loop.run_forever,
                name="BotRecorderEnvLoop",
                daemon=True,
            )
            self._loop_thread.start()

    def _run_coro(self, coro: Any) -> Any:
        if self._loop_thread is not None:
            fut = asyncio.run_coroutine_threadsafe(coro, self._loop)
            return fut.result()
        return self._loop.run_until_complete(coro)

    def _next_req_id(self) -> str:
        self._req_seq += 1
        return f"rec-{self._req_seq}"

    def __enter__(self) -> "BotRecorderEnv":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    async def _ensure_match_async(self, seed: int) -> None:
        if self._ws is None or not self._ws.is_connected:
            self._ws = AsyncWebSocketClient(self.url, timeout=self.timeout)
            await self._ws.connect(expect_welcome=True)

        if self.match_id is None:
            create_msg: Dict[str, Any] = {
                "type": "create_match",
                "requestId": self._next_req_id(),
                "mode": "bot_recorder",
                "accessMode": self.access_mode,
                "visualTheme": self.visual_theme,
                "randomizeThemePerRound": self.randomize_theme_per_round,
                "includeStructuredObs": self.include_structured_obs,
                "includeTeacherActions": True,
                "decisionStride": self.decision_stride,
                "maxTicks": self.max_ticks,
                "config": _build_sim_config(
                    seed=seed,
                    game_mode=self.game_mode,
                    team_size=self.team_size,
                    record_replay=self.record_replay,
                    map_id=self.map_id,
                    max_rounds=self.max_rounds,
                    round_time_seconds=self.round_time_seconds,
                ),
                "ctPreset": self.ct_preset,
                "tPreset": self.t_preset,
                "autoStart": False,
            }
            if self.available_themes is not None:
                create_msg["availableThemes"] = self.available_themes
            if self.recorded_agent_ids is not None:
                create_msg["recordedAgentIds"] = self.recorded_agent_ids
            if self.reward_config is not None:
                create_msg["rewardConfig"] = self.reward_config
            if self.include_rgb:
                create_msg["multimodal"] = {
                    "width": self.rgb_width,
                    "height": self.rgb_height,
                    "binaryFrames": self.binary_frames and not self._ws.is_tcp,
                    "syntheticHeadlessRgb": True,
                }

            await self._ws.send_json(create_msg)
            created = await _recv_expected_json(
                self._ws, ("match_created",), timeout=self.timeout
            )
            self.match_id = str(created["matchId"])
            raw_ids = created.get("agentIds") or {}
            all_ids = [int(x) for x in raw_ids.get("all", [])]
            self.agent_ids = (
                [x for x in self.recorded_agent_ids if x in all_ids]
                if self.recorded_agent_ids
                else all_ids
            )

    def _unpack_obs_step(
        self, step_msg: Dict[str, Any]
    ) -> Tuple[
        Dict[int, Dict[str, Any]],
        Dict[int, Dict[str, Any]],
        Dict[int, Dict[str, Any]],
        Dict[int, float],
        Dict[str, float],
        bool,
        bool,
        Dict[str, Any],
    ]:
        raw_agents = {int(k): v for k, v in (step_msg.get("agents") or {}).items()}
        structured_agents: Dict[int, Dict[str, Any]] = {}
        if step_msg.get("accessMode") == "team_structured":
            structured_agents = raw_agents
        elif isinstance(step_msg.get("structuredAgents"), dict):
            structured_agents = {
                int(k): v for k, v in step_msg["structuredAgents"].items()
            }

        teacher_actions = {
            int(k): v for k, v in (step_msg.get("teacherActions") or {}).items()
        }
        rewards = {
            int(k): float(v) for k, v in (step_msg.get("rewards") or {}).items()
        }
        raw_tr = step_msg.get("teamRewards") or {}
        team_rewards = {
            "CT": float(raw_tr.get("CT", 0.0)),
            "T": float(raw_tr.get("T", 0.0)),
        }

        truncated = bool(step_msg.get("truncated", False))
        done_flag = bool(step_msg.get("done", False))
        terminated = done_flag and not truncated
        self.last_tick = int(step_msg.get("tick", self.last_tick))
        self.terminated = terminated
        self.truncated = truncated

        info = dict(step_msg.get("info") or {})
        info.update(
            {
                "matchId": self.match_id,
                "tick": self.last_tick,
                "simTime": float(step_msg.get("simTime", 0.0)),
                "accessMode": step_msg.get("accessMode", self.access_mode),
                "done": done_flag,
                "truncated": truncated,
            }
        )
        return (
            raw_agents,
            structured_agents,
            teacher_actions,
            rewards,
            team_rewards,
            terminated,
            truncated,
            info,
        )

    async def _reset_async(
        self,
        *,
        seed: Optional[int] = None,
        map_id: Optional[str] = None,
        visual_theme: Optional[str] = None,
        randomize_theme_per_round: Optional[bool] = None,
        available_themes: Optional[Sequence[str]] = None,
    ) -> Tuple[Dict[int, Dict[str, Any]], Dict[int, Dict[str, Any]], Dict[str, Any]]:
        if self._closed:
            raise BridgeError("Cannot reset a closed BotRecorderEnv")
        effective_seed = self.seed if seed is None else int(seed)
        self.seed = effective_seed
        if map_id is not None:
            self.map_id = map_id
        if visual_theme is not None:
            self.visual_theme = visual_theme
        if randomize_theme_per_round is not None:
            self.randomize_theme_per_round = bool(randomize_theme_per_round)
        if available_themes is not None:
            self.available_themes = [str(t) for t in available_themes]

        await self._ensure_match_async(effective_seed)
        assert self._ws is not None and self.match_id is not None

        reset_msg: Dict[str, Any] = {
            "type": "reset",
            "requestId": self._next_req_id(),
            "matchId": self.match_id,
            "seed": effective_seed,
            "decisionStride": self.decision_stride,
            "maxTicks": self.max_ticks,
            "visualTheme": self.visual_theme,
            "randomizeThemePerRound": self.randomize_theme_per_round,
            "config": _build_sim_config(
                seed=effective_seed,
                game_mode=self.game_mode,
                team_size=self.team_size,
                record_replay=self.record_replay,
                map_id=self.map_id,
                max_rounds=self.max_rounds,
                round_time_seconds=self.round_time_seconds,
            ),
        }
        if self.available_themes is not None:
            reset_msg["availableThemes"] = self.available_themes

        await self._ws.send_json(reset_msg)
        step_msg = await _recv_expected_json(
            self._ws, ("step_obs",), timeout=self.timeout
        )
        await _attach_binary_frames_for_step(self._ws, step_msg, timeout=self.timeout)
        raw_agents, structured_agents, _, _, _, _, _, info = self._unpack_obs_step(step_msg)
        return raw_agents, structured_agents, info

    def reset(
        self,
        *,
        seed: Optional[int] = None,
        map_id: Optional[str] = None,
        visual_theme: Optional[str] = None,
        randomize_theme_per_round: Optional[bool] = None,
        available_themes: Optional[Sequence[str]] = None,
    ) -> Tuple[Dict[int, Dict[str, Any]], Dict[int, Dict[str, Any]], Dict[str, Any]]:
        """Start/reset a bot-recorded match. Returns ``(obs_by_id, structured_by_id, info)``."""
        return self._run_coro(
            self._reset_async(
                seed=seed,
                map_id=map_id,
                visual_theme=visual_theme,
                randomize_theme_per_round=randomize_theme_per_round,
                available_themes=available_themes,
            )
        )

    async def _step_async(
        self,
    ) -> Tuple[
        Dict[int, Dict[str, Any]],
        Dict[int, Dict[str, Any]],
        Dict[int, Dict[str, Any]],
        Dict[int, float],
        Dict[str, float],
        bool,
        bool,
        Dict[str, Any],
    ]:
        if self._closed or self._ws is None or self.match_id is None:
            raise BridgeError("Call env.reset() before env.step()")
        await self._ws.send_json(
            {
                "type": "step_record",
                "matchId": self.match_id,
                "tick": self.last_tick,
            }
        )
        step_msg = await _recv_expected_json(
            self._ws, ("step_obs",), timeout=self.timeout
        )
        await _attach_binary_frames_for_step(self._ws, step_msg, timeout=self.timeout)
        return self._unpack_obs_step(step_msg)

    def step(
        self,
    ) -> Tuple[
        Dict[int, Dict[str, Any]],
        Dict[int, Dict[str, Any]],
        Dict[int, Dict[str, Any]],
        Dict[int, float],
        Dict[str, float],
        bool,
        bool,
        Dict[str, Any],
    ]:
        """Advance ``decision_stride`` ticks under Rule Bots.

        Returns:
            ``(obs_by_id, structured_by_id, teacher_actions_by_id, rewards_by_id,
               team_rewards, terminated, truncated, info)``
        """
        return self._run_coro(self._step_async())

    async def _get_summary_async(self) -> Dict[str, Any]:
        if self._ws is None or self.match_id is None:
            raise BridgeError("No active match; call reset() first")
        await self._ws.send_json(
            {
                "type": "get_summary",
                "requestId": self._next_req_id(),
                "matchId": self.match_id,
            }
        )
        msg = await _recv_expected_json(
            self._ws, ("match_summary",), timeout=self.timeout
        )
        return dict(msg.get("summary") or {})

    def get_summary(self) -> Dict[str, Any]:
        """Fetch ``BridgeMatchSummary`` for the current match."""
        return self._run_coro(self._get_summary_async())

    async def _close_async(self) -> None:
        ws = self._ws
        match_id = self.match_id
        self._ws = None
        self.match_id = None
        if ws is not None and ws.is_connected:
            if match_id is not None:
                try:
                    await ws.send_json(
                        {
                            "type": "close_match",
                            "requestId": self._next_req_id(),
                            "matchId": match_id,
                        }
                    )
                    await _recv_expected_json(ws, ("match_closed",), timeout=2.0)
                except Exception:
                    pass
            await ws.close()

    def close(self) -> None:
        """Close the remote match, socket connection, and internal asyncio event loop."""
        if self._closed:
            return
        self._closed = True
        try:
            self._run_coro(self._close_async())
        except Exception:
            pass
        finally:
            if self._loop_thread is not None:
                self._loop.call_soon_threadsafe(self._loop.stop)
                self._loop_thread.join(timeout=2.0)
                self._loop_thread = None
            if not self._loop.is_closed():
                self._loop.close()


__all__ = [
    "HAS_NUMPY",
    "PROTOCOL_VERSION",
    "DEFAULT_WS_URL",
    "DEFAULT_TCP_URL",
    "TICK_RATE",
    "MAX_TURN_YAW_PER_TICK",
    "MAX_TURN_PITCH_PER_TICK",
    "BINARY_FRAME_HEADER_BYTES",
    "BINARY_FRAME_MAGIC_BYTES",
    "VISUAL_THEME_IDS",
    "BUILTIN_MAP_IDS",
    "MATCH_PHASES",
    "ZONE_IDS",
    "EQUIP_SLOTS",
    "BOMB_STATUSES",
    "BOMB_SITES",
    "OBS_FEATURE_LAYOUT",
    "OBS_VECTOR_DIM",
    "BridgeError",
    "WebSocketError",
    "WebSocketClosedError",
    "BridgeProtocolError",
    "AgentAction",
    "make_action",
    "empty_action",
    "coerce_action_dict",
    "BinaryRgbFrame",
    "decode_binary_rgb_frame",
    "encode_binary_rgb_frame",
    "decode_base64_rgb_frame",
    "flatten_team_structured_obs",
    "AsyncWebSocketClient",
    "CentralizedTeamEnv",
    "DecentralizedAgentClient",
    "MultiModelArena",
    "BotRecorderEnv",
]
