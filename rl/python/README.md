# Tactical FPS Python RL Client SDK (`rl/python`)

零第三方强制依赖的 Python 3.9+ 强化学习客户端 SDK（仅使用 Python 标准库实现 RFC 6455 WebSocket + `tcp://` NDJSON 传输，检测到 `numpy` 时自动启用向量化加速，否则无缝回退纯 Python）。

Zero-dependency Python 3.9+ RL Client SDK built on pure Python stdlib (RFC 6455 WebSocket + `tcp://` NDJSON transport, optional `numpy` acceleration with graceful pure-Python fallback).

---

## 目录结构 / Files

- `sandbox_env.py`: 核心 SDK
  - `AsyncWebSocketClient`: 完整 RFC 6455 异步 WebSocket 客户端（客户端掩码、126/127 扩展长度、分片重组、PING/PONG、CLOSE、文本 JSON 与 `FRM1` 二进制 RGB 帧），并透明兼容 `tcp://host:port` NDJSON 协议
  - `CentralizedTeamEnv`: **Mode 1 (`centralized_team`)** 同步 Gymnasium 风格环境（1 个集中式模型控制整支 5 人队伍）
  - `DecentralizedAgentClient` & `MultiModelArena`: **Mode 2 (`decentralized_agents`)** 异步多模型竞技场（最多 5/10 个完全独立模型各自通过独立 WebSocket 连接控制 1 个席位，严格隔离视角）
  - `flatten_team_structured_obs(obs)` & `OBS_VECTOR_DIM = 240`: 固定维度 `float32` 观测向量编码器
  - `AgentAction` / `make_action(...)` / `decode_binary_rgb_frame(...)`
- `demo_1model_5agents.py`: Mode 1 端到端示例（1 个集中式 Python 策略控制 5 名 T vs 5 名 `structured` CT 规则机器人）
- `demo_5models_1each.py`: Mode 2 端到端示例（5 个不同风格的独立 Python 模型各自连接独立 WebSocket 控制 CT 0~4 号位 vs 5 名 `adaptive` T 规则机器人）

---

## 1. 启动 Node.js Model Bridge / Start the Bridge Server

在仓库根目录启动桥接服务（默认监听 WebSocket `ws://127.0.0.1:8766` 与 TCP NDJSON `tcp://127.0.0.1:8767`）：

```bash
npm run start --workspace=apps/model-bridge
```

---

## 2. 运行两个端到端 Demo / Run End-to-End Demos

无需安装任何额外 pip 包（Python 3.9+ 直接运行）：

### Mode 1: 1 个集中式模型控制 5 个 Agent (`centralized_team`)

```bash
python3 rl/python/demo_1model_5agents.py
# 自定义参数 / Custom flags:
python3 rl/python/demo_1model_5agents.py \
  --url ws://127.0.0.1:8766 \
  --ticks 256 \
  --stride 4 \
  --seed 20261213 \
  --access-mode team_structured
```

### Mode 2: 5 个独立模型各自控制 1 个 Agent (`decentralized_agents`)

```bash
python3 rl/python/demo_5models_1each.py
# 自定义参数 / Custom flags:
python3 rl/python/demo_5models_1each.py \
  --url ws://127.0.0.1:8766 \
  --ticks 256 \
  --stride 4 \
  --seed 20261214 \
  --access-mode team_structured
```

> **提示 / Tip**：如需使用 TCP NDJSON 传输，仅需将 `--url` 改为 `tcp://127.0.0.1:8767`。

---

## 3. 接入 PyTorch PPO / MAPPO 模型 / Plugging in PyTorch PPO / MAPPO

### 3.1 Mode 1 (`centralized_team`): 1 个集中式 MAPPO / 共享权重策略控制 5 个席位

```python
import torch
import torch.nn as nn
from sandbox_env import (
    CentralizedTeamEnv,
    OBS_VECTOR_DIM,
    flatten_team_structured_obs,
    make_action,
)

class SharedActorCritic(nn.Module):
    def __init__(self, obs_dim: int = OBS_VECTOR_DIM):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(obs_dim, 256), nn.Tanh(),
            nn.Linear(256, 256), nn.Tanh(),
        )
        self.cont_head = nn.Linear(256, 4)   # moveForward, moveRight, turnYaw, turnPitch
        self.bool_head = nn.Linear(256, 5)   # walk, crouch, jump, fire, reload

    def forward(self, x: torch.Tensor):
        h = self.net(x)
        return torch.tanh(self.cont_head(h)), torch.sigmoid(self.bool_head(h))

policy = SharedActorCritic().eval()

with CentralizedTeamEnv(
    url="ws://127.0.0.1:8766",
    team="T",
    access_mode="team_structured",
    decision_stride=4,          # 64Hz / 4 = 16 decisions/sec
    max_ticks=640,
    ct_preset="structured",     # 对手 CT Rule Bot 风格
    seed=20261213,
) as env:
    obs_by_id, info = env.reset()
    done = False
    while not done:
        agent_ids = sorted(obs_by_id.keys())
        obs_batch = torch.stack([
            torch.as_tensor(flatten_team_structured_obs(obs_by_id[aid]), dtype=torch.float32)
            for aid in agent_ids
        ])  # shape: (5, 240)

        with torch.no_grad():
            cont, probs = policy(obs_batch)

        actions = {}
        for i, aid in enumerate(agent_ids):
            c = cont[i].tolist()
            b = (probs[i] > 0.5).tolist()
            actions[aid] = make_action(
                moveForward=c[0],
                moveRight=c[1],
                turnYaw=c[2] * 0.28,
                turnPitch=c[3] * 0.22,
                walk=b[0],
                crouch=b[1],
                jump=b[2],
                fire=b[3],
                reload=b[4],
            )

        obs_by_id, rewards_by_id, team_reward, terminated, truncated, info = env.step(actions)
        done = terminated or truncated

    print("Match Summary:", env.get_summary())
```

### 3.2 Mode 2 (`decentralized_agents`): 5 个独立 PPO 模型各自控制 1 个席位（异构对抗 / Self-Play 联赛）

每个席位通过 `DecentralizedAgentClient` 建立**独立 WebSocket 连接**，只能看到自己席位的观测，天然支持 5 个不同权重/架构/进程（如 PPO + 行为树 + VLM）并行混编：

```python
import asyncio
import torch
from sandbox_env import (
    MultiModelArena,
    OBS_VECTOR_DIM,
    flatten_team_structured_obs,
    make_action,
)

def build_seat_policy(ckpt_path: str):
    # 加载各自独立的模型权重 / Load an independent checkpoint per seat
    model = torch.nn.Sequential(
        torch.nn.Linear(OBS_VECTOR_DIM, 128), torch.nn.Tanh(),
        torch.nn.Linear(128, 5),
    ).eval()
    # model.load_state_dict(torch.load(ckpt_path))

    def policy_fn(obs: dict, reward: float, done: bool, info: dict) -> dict:
        if done:
            return make_action()
        x = torch.as_tensor(flatten_team_structured_obs(obs), dtype=torch.float32)
        with torch.no_grad():
            out = torch.tanh(model(x)).tolist()
        return make_action(
            moveForward=out[0],
            moveRight=out[1],
            turnYaw=out[2] * 0.28,
            turnPitch=out[3] * 0.22,
            fire=(out[4] > 0.2),
        )
    return policy_fn

async def run_league_match():
    policies = {seat_id: build_seat_policy(f"ckpt_seat_{seat_id}.pt") for seat_id in range(5)}
    names = {
        0: "PPO-AnchorA",
        1: "PPO-AnchorB",
        2: "PPO-MidSniper",
        3: "PPO-Rotator",
        4: "PPO-Support",
    }
    arena = MultiModelArena(
        url="ws://127.0.0.1:8766",
        policies=policies,
        model_names=names,
        access_mode="team_structured",
        decision_stride=4,
        max_ticks=640,
        t_preset="adaptive",
        seed=20261214,
    )
    result = await arena.run()
    print("Score:", result["summary"]["score"])
    for sid, st in result["agents"].items():
        print(f"Seat {sid} ({st['model_name']}): R={st['total_reward']:+.2f}, K/D={st['kills']}/{st['deaths']}")

asyncio.run(run_league_match())
```

---

## 4. 三种观测模式与二进制 RGB 帧解码 / Observation Access Modes & `FRM1` Binary Frames

SDK 与 Bridge 完整支持全部 3 种严格隔离的观测访问模式：

| `access_mode` | 含义 / Description | 适用场景 / Use Case |
| --- | --- | --- |
| `team_structured` | **公平竞技结构化观测**：严格遵循视野/烟雾遮挡、墙体衰减音频、延迟队友通信与合法炸弹信息（零敌方作弊坐标） | 标准 PPO / MAPPO / 战术多智能体训练与公平评测 |
| `god_structured` | **上帝全知结构化观测**：完整 `WorldState` + `MapMetadata` + `DecisionTrace` | Critic 特权状态（CTDE）、Oracle Teacher 蒸馏、回放分析 |
| `multimodal_nonintrusive` | **纯多模态非侵入观测**：仅包含第一人称 RGB 帧与空间音频刺激，**严格零结构化坐标泄露** | 视觉 RL / 端到端多模态 VLM / 非侵入式模型评测 |

### 启用二进制 `FRM1` RGB 通道 / Enabling High-Throughput Binary RGB Frames

在 `multimodal_nonintrusive` 模式下，开启 `binaryFrames=True` 时，Bridge 会在每条 JSON `step_obs` 之后紧跟发送原始 `FRM1` 二进制 WebSocket 帧；SDK 会自动调用 `decode_binary_rgb_frame(...)` 解码并挂载到 `obs["rgbFrame"]`（`numpy.ndarray`，形状 `(H, W, C)`、`dtype=uint8`）和 `obs["rgbFramePacket"]`：

```python
with CentralizedTeamEnv(
    team="T",
    access_mode="multimodal_nonintrusive",
    multimodal={
        "width": 128,
        "height": 96,
        "binaryFrames": True,        # 走 FRM1 二进制帧而非 base64
        "syntheticHeadlessRgb": True # 无头测试模式下生成合成局部视野 RGB
    },
) as env:
    obs_by_id, _ = env.reset()
    rgb = obs_by_id[5]["rgbFrame"]   # np.ndarray (96, 128, 3) uint8
```

如需手动解析原始 `FRM1` 字节包：

```python
from sandbox_env import decode_binary_rgb_frame

packet = decode_binary_rgb_frame(raw_ws_bytes)
print(packet.tick, packet.agent_id, packet.width, packet.height, packet.channels, packet.pixels.shape)
```

---

## 5. 配置对手规则机器人与决策步长 / Opponent Rule Bot Presets & `decision_stride`

### 可选规则机器人风格 (`ct_preset` / `t_preset`)

| Preset | 风格特点 / Behavior Profile |
| --- | --- |
| `random` | 随机基线，用于早期探索与冒烟测试 |
| `casual` | 休闲水平，反应与枪法较温和 |
| `skilled` | 熟练个人能力，较强对枪与基础站位 |
| `mechanical` | 偏重枪法与急停急射的个人突破型 |
| `strategic` | 注重战术计划、道具协作与补枪 |
| `structured` | 纪律严明的默认防守/进攻阵型（推荐 Mode 1 对手） |
| `adaptive` | 动态情报响应与临场转点能力最强（推荐 Mode 2 对手） |

### 决策步长 (`decision_stride`)

仿真核心固定以 **64 Hz** 运行（`TICK_RATE = 64`）：

- `decision_stride=1`：每 tick 决策一次（64 Hz 精细控枪 / 微操）
- `decision_stride=4`：每 4 tick 决策一次（16 Hz，推荐默认，兼顾吞吐与枪法响应）
- `decision_stride=8`：每 8 tick 决策一次（8 Hz，适合宏观策略或延迟较高的 LLM/VLM）

---

## 6. `flatten_team_structured_obs` 特征切片索引 (`OBS_VECTOR_DIM = 240`)

`OBS_FEATURE_LAYOUT` 导出了每个语义块的精确索引区间（可直接用于分层编码器 / Entity Attention）：

| Block | Slice | Dim | 内容 |
| --- | --- | --- | --- |
| `match_scalars` | `[0:7)` | 7 | round, roundTimeRemaining, score(CT/T), phase one-hot(3) |
| `self_state` | `[7:54)` | 47 | alive, pos/vel, speed2D, counterStrafe, sin/cos yaw, pitch, posture, hp/armor/ammo/reserve, utilities, flash/smoke/bomb/kit/spread, zoneId one-hot(11), activeSlot one-hot(7) |
| `visible_enemies` | `[54:119)` | 65 | Top-5 enemies × 13 (present, dist, sin/cos bearing, rel pos, vel, crouched, head/body visible) |
| `teammates` | `[119:151)` | 32 | Up to 4 teammates × 8 (present, alive, rel pos, hp, hasBomb, reloading) |
| `heard_sounds` | `[151:187)` | 36 | Top-4 sounds × 9 (present, age, sin/cos bearing, dist, intensity, gunshot/footstep/objective flags) |
| `team_intel` | `[187:205)` | 18 | Top-3 shared intel × 6 (present, rel pos, age/8, confidence) |
| `objective` | `[205:220)` | 15 | bombStatus one-hot(5), bombSite one-hot(3), knownBombPos(4), plant/defuse/fuse(3) |
| `damage_indicator` | `[220:224)` | 4 | active, sin/cos bearing, intensity |
| `local_rays` | `[224:240)` | 16 | 16-ray horizontal depth scan / 25.0 |

---

## 7. 多地图 × 8 种视觉风格预训练数据录制 / Multi-Map, 8-Style Pretraining Dataset Recorder

Bridge 内置 3D 无头软件光追渲染器（支持 Z-buffer 遮挡测试、烟雾/火焰/炸弹与 8 套完整视觉风格调色板），并支持 `bot_recorder` 模式：由规则 AI 驱动全部 10 名智能体，因果对齐输出 `(obs_t, rgb_t, teacher_action_t, reward_{t+1}, mapId, activeVisualTheme)`。

- **3 张竞技地图 (`--maps`)**：`sandstone_dual`, `inferno_tactical`, `ancient_ruins`
- **8 种视觉主题 (`--themes`)**：`sandstone`, `cs16`, `csgo`, `cs2`, `cyberpunk`, `valorant`, `cod`, `apex`
- **按回合视觉域随机化 (`--randomize-theme-per-round`)**：根据 `(seed, round)` 确定性轮换视觉主题，提升视觉泛化能力

### 一键录制预训练数据集 / Record Sharded Pretraining Dataset

```bash
# 全地图 × 全 8 种视觉风格（含 FRM1 二进制 RGB 帧 + 规则 AI 教师动作 + 结构化观测）
python3 rl/python/record_pretrain_dataset.py \
  --maps sandstone_dual,inferno_tactical,ancient_ruins \
  --themes all \
  --rounds 10 \
  --rgb \
  --out ./dataset_out

# 快速冒烟测试（单图 × 3 种风格 × 1 回合 + 保存可直视 .ppm 预览图）
python3 rl/python/record_pretrain_dataset.py \
  --maps sandstone_dual \
  --themes sandstone,cyberpunk,valorant \
  --rounds 1 \
  --rgb --save-preview-ppm \
  --out ./dataset_smoke

# 开启每回合自动域随机化（1 场内跨回合遍历全部 8 种风格）
python3 rl/python/record_pretrain_dataset.py \
  --maps sandstone_dual \
  --themes random_per_round \
  --rounds 8 \
  --rgb --compact-obs \
  --out ./dataset_domain_rand
```

输出目录包含：
- `dataset_manifest.json`：全局元数据、地图/主题覆盖列表、各分片路径与吞吐统计
- `episodes/ep_XXXX_<map>_<theme>.jsonl`：每行一条因果对齐 `(obs, action, reward, done, map_id, visual_theme, rgb)` 转移样本
- `episodes/ep_XXXX_<map>_<theme>.rgb.bin`：紧凑连续 `uint8` RGB 像素分片（可直接 `np.memmap` 按 `offset/length` 零拷贝读取）

### 在线 RL 环境中启用主题与域随机化 / Visual Themes in Online RL

```python
from env_client import CentralizedTeamEnv  # 或 from sandbox_env import CentralizedTeamEnv

with CentralizedTeamEnv(
    map_id="sandstone_dual",
    access_mode="multimodal_nonintrusive",
    visual_theme="cyberpunk",
    randomize_theme_per_round=True,
    available_themes=["sandstone", "cs16", "cyberpunk", "valorant", "apex"],
    multimodal={"width": 64, "height": 48, "binaryFrames": True},
) as env:
    obs_by_id, info = env.reset(seed=42)
    print(info["mapId"], info["activeVisualTheme"])
```
