# Sandstone 5v5 · CS2 Multimodal LLM Squad + Playing IGL Full-Round Demo

> **5 independent multimodal LLM agents (`CT-1 [IGL]` + `CT-2..CT-5`)** playing a complete competitive 5v5 Bomb Defusal round in **CS2 visual style** (`sandstone_dual`) strictly from **authentic human-equivalent 640×360 Three.js WebGL first-person frames + CS2 HUD + natural-language team voice radio** — zero enemy coordinates, zero wallhacks — defeating **5 strategic rule-based AI bots (T)** **1–0 via full elimination + 5-second double-smoke bomb defuse**.

![CS2 5v5 Multimodal LLM + IGL Full-Round Preview](./cs2_multimodal_5v5_igl_preview.gif)

## Demo Videos & Deterministic Replay

| Asset | Resolution / Format | Description |
| :--- | :--- | :--- |
| [cs2_multimodal_5v5_igl_full_round.mp4](./cs2_multimodal_5v5_igl_full_round.mp4) | `1920×1080` · 30fps H.264 (~65s) | **5-Screen Esports Broadcast Edition**: all 5 agents' real CS2 3D gun-in-hand POVs + live IGL tactical command banner + real-time voice radio callouts + 3D God Overview & kill feed |
| [cs2_multimodal_3d_cinematic.mp4](./cs2_multimodal_3d_cinematic.mp4) | `1280×720` · 22fps H.264 (~46s) | **Smooth 3D WebGL Cinematic Replay**: auto-directed observer camera switching between 3D God Overview and 1P gunfights/AWP scopes/defuse, re-rendered from the bit-exact deterministic replay |
| [cs2_multimodal_5v5_igl_preview.gif](./cs2_multimodal_5v5_igl_preview.gif) | `854×480` · 2.25 MB GIF | Compact GitHub README highlight reel |
| [multimodal_full_round_replay.json.gz](./multimodal_full_round_replay.json.gz) | `1.03 MB` gzipped (`5,796` ticks, `91` checkpoints) | Bit-exact deterministic replay (`finalHash: 6374c00af4bbf74d`, `0` mismatches); decompress and load via **Import Replay** in the web client |

## Match Stats (`Seed: 20261214`, `90.56s`, `5,796` Ticks)

- **Result**: **CT Victory 1–0 (`BOMB DEFUSED`, 2 CT alive vs 0 T alive)**
- **Protocol**: Official `apps/model-bridge` WebSocket API (`decentralized_agents` · `multimodal_nonintrusive` · `decisionStride = 48` · `0` timeouts · `0` protocol errors)
- **Team Comms**: **22** live dynamic IGL tactical strategy updates + **503** natural-language voice radio callouts
- **Scoreboard (CT Multimodal LLMs)**:
  - **CT-5 (AWP)**: `2 K / 0 D` (`1 HS`), `~234 DMG`, survived `35 HP` — Mid Doors AWP First Blood (`10.5s`) + HE bank & scoped AWP HS plant-cancel (`68.3s`) + deep C4 retake smoke
  - **CT-3 (M4A1-S)**: `2 K / 0 D`, `~88 DMG`, `1 Bomb Defuse`, survived `11 HP` for `64s` — Mid counter-molotov, 11-HP revenge trade on T-5 AWP (`27.3s`), double-smoke point-blank clutch on T-4 (`82.9s`), and 5s kit defuse (`90.6s`)
  - **CT-2 (M4A1-S)**: `1 K / 1 D` (`1 HS`), `~66 DMG` — A-Long delay smoke & bomb-carrier headshot (`46.7s`) dropping C4 on Site A
  - **CT-4 (M4A1-S)**: `0 K / 1 D`, `84 DMG` — B-Tunnels rifle-barrel spot & prefire (`84 DMG`) + critical AWP death callout
  - **CT-1 (👑 Playing IGL)**: `0 K / 1 D` — Led `2-1-2` default, `2B-1Mid-1A`, `3A-1B` anti-rotate, seamless A-Long resmoke, and **post-death clutch coaching** (caught the 3.0s buzzer-beater `plant_start` cue and coached CT-3's final half-step onto the C4!)

## Iconic Highlight Frames

| First Blood: CT-5 AWP Scoped Mid Pick | 11-HP CT-3 Smoke Defuse (74%) | Final Victory (3D CS2 Overview) |
| :---: | :---: | :---: |
| ![AWP Opening Pick](./screenshots/01_ct5_awp_mid_opening_pick.png) | ![11HP Smoke Defuse](./screenshots/04_ct3_11hp_smoke_defuse.png) | ![CT Victory Overview](./screenshots/05_ct_victory_3d_overview.png) |
