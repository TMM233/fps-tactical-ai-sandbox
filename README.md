# FPS Tactical AI Sandbox (5v5 Competitive FPS · Rule-Based Tactical AI & Multimodal VLM/RL Research Platform)

[![Live WebGL Demo](https://img.shields.io/badge/Live_Demo-Play_in_Browser-2563eb?style=for-the-badge&logo=googlechrome&logoColor=white)](https://tmm233.github.io/fps-tactical-ai-sandbox/)
[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a?style=for-the-badge)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-64Hz_Deterministic-3178c6?style=for-the-badge&logo=typescript&logoColor=white)](./packages/sim-core)
[![Three.js WebGL](https://img.shields.io/badge/Three.js-8_Visual_Styles-f97316?style=for-the-badge&logo=threedotjs&logoColor=white)](./apps/web)

> **一个面向战术规则 AI、多模态大模型（VLM/LLM）与强化学习（RL）研究的 5v5 竞技 FPS 确定性三维沙盒。**  
> Built with a **64Hz deterministic physics & ballistics core**, a **hierarchical rule-based tactical AI engine (IGL + Utility Lineups + Crossfire / Retake / Clutch micro)**, **3 classic 3D tactical maps × 8 procedural visual styles**, **Authoritative LAN Multiplayer**, and a **low-latency WebSocket/TCP External Model Bridge + Python SDK**.

🔗 **在线试玩 / 实时观战（无需安装，纯浏览器运行）**：**[https://tmm233.github.io/fps-tactical-ai-sandbox/](https://tmm233.github.io/fps-tactical-ai-sandbox/)**

---

## Featured Demo: 5 Independent Multimodal LLMs + Playing IGL vs Rule-Based Tactical AI

5 名独立多模态大模型（**CT-1 场上 IGL 指挥 + CT-2 ~ CT-5**）在 **100% 真人同款 CS2 3D 第一人称持枪画面（640×360 WebGL + 原生 HUD）+ 队内自然语言语音麦** 下，零敌方坐标作弊，完整打满 **90.56 秒 / 5,796 ticks**，以 **CT 1–0（全歼 + 双烟雾 5 秒拆弹成功）** 战胜 5 名战略规则 AI（T）：

![CS2 5v5 Multimodal LLM + IGL Full-Round Preview](./demos/cs2_multimodal_5v5_igl_preview.gif)

- 🎬 **1080p 5 屏多模态 + IGL 语音导播完整回放（65s）**：[`demos/cs2_multimodal_5v5_igl_full_round.mp4`](./demos/cs2_multimodal_5v5_igl_full_round.mp4)
- 🎥 **720p 丝滑 3D WebGL 赛事导播版（46s）**：[`demos/cs2_multimodal_3d_cinematic.mp4`](./demos/cs2_multimodal_3d_cinematic.mp4)
- 🔁 **5,796 ticks 逐 Bit 确定性回放文件（1.03 MB gzip）**：[`demos/multimodal_full_round_replay.json.gz`](./demos/multimodal_full_round_replay.json.gz)（解压后可在网页中一键 `Import Replay` 3D 复现）
- 📖 完整战报与高光截图见 [`demos/README.md`](./demos/README.md)

| AWP 中门开镜首杀（CT-5） | 11 血双烟雾拆弹 74%（CT-3） | 3D CS2 胜利全景 |
| :---: | :---: | :---: |
| ![AWP Opening Pick](./demos/screenshots/01_ct5_awp_mid_opening_pick.png) | ![11HP Smoke Defuse](./demos/screenshots/04_ct3_11hp_smoke_defuse.png) | ![CT Victory Overview](./demos/screenshots/05_ct_victory_3d_overview.png) |

---

## Core Highlights · 核心特性

### 1. Hierarchical Rule-Based Tactical AI（分层规则战术 AI 引擎）
不同于只会直线寻路对枪的传统人机，`packages/ai-bots` 实现了接近竞技 FPS 逻辑的 **IGL 宏观指挥 + 个体战术微操** 分层架构：
- **IGL 宏观决策大脑（`TeamController`）**：基于己方合法感知到的视野人数、脚步声、枪声与道具轨迹进行敌情概率推理，动态调度默认控图、爆弹同步进攻（Execute）、佯攻转点、避大狙选线、残局交叉火力、架包（Guard Dropped C4）与多路分兵回防（Split Retake），具备严格回合倒计时与 C4 引信时间意识。
- **道具瞄点库与协同投掷**：内置三张地图的攻防烟/火/闪瞄点库（支持开局预留、队友互丢道具、防重闪语音协同、队友主动背闪或硬吃闪反打、按场景区分高低抛闪光与防自闪）。
- **拟人化微操与对抗逻辑**：
  - 贴墙缝预瞄（World-space 稳态锁角，零抽搐抖动）与平滑人类级拉枪灵敏度；
  - 掩体肩晃（Shoulder-Peek）拿信息 + 空间创造拉枪线（Space-Creation Entry） + 掩体撤退/抱团补枪，而非死板站桩对枪到死；
  - 真实 AWP 架点自动开镜、穿门/穿墙击杀与视野受阻自动微调站位；
  - 6 档难度与风格预设（`random` / `casual` / `skilled` / `mechanical` / `strategic` / `structured` / `adaptive`）。

### 2. Competitive CS2-Aligned Mechanics（64Hz 确定性竞技模拟内核）
- **武器与弹道**：AK-47、M4A1-S、AWP（右键两级开镜）、USP-S、匕首；支持爆头伤害倍率、急停精准度（Counter-Strafe）、移动/连射散布、非消音武器弹道与开枪画面抖动、木门/薄墙穿射衰减。
- **真实道具物理**：烟雾弹落地后起烟，支持 **CS2 体积烟雾半透明边缘透视** 与消散渐变、燃烧弹灭火联动、CS2 梯度背闪致盲曲线、手雷伤害、单人开局道具上限与死亡掉落最高价值未用道具。
- **完整回合规则**：`Bomb Defusal`（下包、5s 钳子拆弹、回合结束 4 秒自由移动捡枪/补杀 `round_end`、阵亡切换队友观战）与 `TDM` 死斗模式，全量 64Hz 确定性步进与状态哈希校验。

### 3. 3 Tactical Maps × 8 Visual Styles（多地图 × 多风格视觉域随机化）
专为视觉泛化研究与规则合成预训练数据打造，支持固定风格或每回合自动随机切换：
- **3 张经典战术地图**：`Sandstone Dual`（沙城 2 架构，4 层高低差/A 大/A 小/中门/B 洞高台）、`Inferno Tactical`（炼狱小镇，黄红暖色建筑/香蕉道/拱门/书房）、`Ancient Ruins`（远古遗迹，绿苔古庙/甜甜圈/黑屋/B 坡），含无碰撞装饰物与风格化道具/人物/枪械皮肤。
- **8 套独立美术风格**：`CS2`（明亮 PBR / 印花集 / 二西莫夫）、`CS:GO`（偏暗写实）、`CS 1.6`（复古像素）、`Valorant`（美漫哑光）、`Cyberpunk`（赛博霓虹）、`COD`（军事写实）、`Apex`（科幻机甲）、`Sandstone`（默认基础）。

### 4. External AI Model Bridge & Multi-Mode Play（模型接入 + 联机 + 指挥体验）
- **3 档严格信息隔离观测模式**：
  1. `god_structured`：上帝全量视角（调试/分析/回放）
  2. `team_structured`：严格队伍合法观测（队友位置 + 仅视野内敌人 + 声学方位）
  3. `multimodal_nonintrusive`：纯非侵入第一人称 RGB 帧 + 3D 空间音频（零作弊，支持 `apps/web/?renderWorker=1` 真实 Three.js WebGL 渲染管线直出）
- **3 种外部模型接入范式**（`apps/model-bridge` + 零依赖 `rl/python` SDK）：
  - `centralized_team`：1 个模型统管 5 名队员挑战规则 AI
  - `decentralized_agents`：5 个独立模型/子代理各控 1 人协同对战规则 AI
  - `bot_recorder`：高速录制多地图 × 多风格规则对局数据用于 VLM / Imitation Learning 预训练
- **单人 & 局域网联机（`apps/lan-server`）**：支持 1–10 名真人与 AI 混排；真人可选 **指挥官模式（Commander）** 下达 15 条精选 CS 战术指令调度 AI，或选 **普通队员模式（Member）** 体验听从 AI 指挥官临场发号施令；支持按 `B` 换枪、`Tab` 战绩面板与鼠标灵敏度调节。

---

## Quick Start · 本地运行

```bash
# 1. Install dependencies (Node.js >= 20)
npm install

# 2. Launch 3D WebGL Client (http://localhost:5173/)
npm run dev

# 3. (Optional) Launch Authoritative LAN Multiplayer Server (ws://0.0.0.0:8765)
npm run dev:lan

# 4. (Optional) Launch External AI Model Bridge (ws://127.0.0.1:8766)
npm run dev:model-bridge

# 5. Build, typecheck & run full unit/integration tests
npm run build
npm run typecheck
npm run test
```

### Python External Model SDK Examples (`rl/python`)
```bash
# 1 model controlling all 5 CT agents vs 5 strategic rule bots
python3 rl/python/demo_1model_5agents.py

# 5 independent models (1 per seat) vs 5 strategic rule bots
python3 rl/python/demo_5models_1each.py

# Record multi-map x multi-theme synthetic pretraining trajectories
python3 rl/python/record_pretrain_dataset.py
```

---

## Repository Structure

```text
├── packages/
│   ├── sim-core/           # 64Hz deterministic FPS engine, 3 maps, ballistics, smoke/flash/C4, replay verifier
│   └── ai-bots/            # Hierarchical rule-based tactical AI: IGL TeamController, A* nav, pre-aim, utility lineups
├── apps/
│   ├── web/                # Three.js WebGL renderer (8 themes), CS2 HUD, WebAudio, Replay, ?renderWorker=1 bridge
│   ├── lan-server/         # Authoritative 64Hz LAN WebSocket server (human + bot mixed rooms, fair vision filter)
│   ├── model-bridge/       # WebSocket & TCP NDJSON bridge for external RL/VLM/LLM agents + binary FRM1 frames
│   └── headless-runner/    # High-throughput headless benchmarking & deterministic replay verification CLI
├── rl/python/              # Zero-dependency Python client SDK & multi-agent / dataset recording demos
└── demos/                  # Full-round 5-Multimodal-LLM + IGL HD demo videos, GIF, screenshots & deterministic replay
```

## License

[MIT](./LICENSE) © 2026 TMM233
