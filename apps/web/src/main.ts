import {
  BUILTIN_MAP_CATALOG,
  DEFAULT_SIM_CONFIG,
  FIXED_DT,
  UTILITY_MAX_PER_KIND,
  UTILITY_MAX_TOTAL,
  VISUAL_THEME_CATALOG,
  type AIStylePresetId,
  type AgentState,
  type BuyItemId,
  type GodStructuredObservation,
  type GameMode,
  type MultimodalNonIntrusiveObservation,
  type ObservationAccessMode,
  type ReplayLog,
  type SimConfig,
  type Team,
  type TeamControllerSnapshot,
  type TeamPlan,
  type TeamStructuredObservation,
  type UtilityId,
  type Vec3,
  type VisualThemeId,
  type ZoneId,
} from '@sandbox/sim-core/types';
import {
  DEFAULT_ROOM_ID,
  type ActiveCommanderOverride,
  type ClientTeamChoice,
  type HumanCommanderOrder,
  type HumanCommanderOrderKind,
  type HumanRole,
  type IglOrderForHuman,
  type LanPlayerSummary,
  type LanRoomState,
  type ScoreboardPlayerEntry,
  type TeamAliveCounts,
  type TickFrameMessage,
} from '@sandbox/lan-server/protocol';
import { SpatialAudioEngine } from './audio/spatialAudio.js';
import {
  TacticalHudRenderer,
  type AdvisoryWaypoint,
  type HudSpectatorBanner,
  type HudToggleState,
} from './hud/tacticalHud.js';
import { BASE_FPS_SENSITIVITY, FpsInputController } from './input/fpsInput.js';
import { SceneRenderer, type TeamCameraMode } from './renderer/sceneRenderer.js';
import {
  isVisualThemeId,
  normalizeVisualThemeId,
  pickRandomVisualTheme,
} from './renderer/textures.js';
import {
  getCommanderOrderSpecsForTeam,
  getOrderZhLabel,
} from './runtime/commanderLocal.js';
import {
  LanMultiplayerClient,
  fairVisualSnapshotToRenderGodObs,
  getDefaultLanWsUrl,
  type LanConnectionStatus,
} from './runtime/lanClient.js';
import { createSandboxRuntime, type SandboxRuntime } from './runtime/simBindings.js';

type SessionMode = 'singleplayer' | 'lan';
export type ThemeMode = 'fixed' | 'random_per_round';
type StartEntryRole = 'spectate_god' | 'solo_commander' | 'solo_member' | 'lan_multiplayer';
type Phase2UtilityId = UtilityId | 'molotov' | 'he';
const SPEED_STEPS = [0.1, 0.25, 0.5, 1, 2, 4, 8] as const;

const START_MAP_SUBTITLES: Readonly<Record<string, string>> = {
  sandstone_dual: '沙金沙漠 · 4-Tier Elevation · A Long / Cat / B Tunnel',
  inferno_tactical: '黄红暖色 · 炼狱小镇 · 香蕉道 / 拱门 / 书房',
  ancient_ruins: '绿苔古庙 · 远古遗迹 · 甜甜圈 / 黑屋 / B 坡',
};

const START_MAP_BIOME_BADGES: Readonly<Record<string, string>> = {
  sandstone_dual: '沙金 · DUST2',
  inferno_tactical: '黄红暖色 · INFERNO',
  ancient_ruins: '绿苔古庙 · ANCIENT',
};

const START_STYLE_META: Readonly<
  Record<VisualThemeId, { swatches: [string, string, string]; zhTag: string; tagline: string }>
> = {
  sandstone: { swatches: ['#d9b785', '#7c684a', '#38bdf8'], zhTag: '默认基础', tagline: '原生 PBR · 标准战术干员与枪械' },
  cs16: { swatches: ['#c8b588', '#556b2f', '#eab308'], zhTag: '像素复古', tagline: 'GoldSrc 复古像素 · SAS 防毒面具 / Phoenix' },
  csgo: { swatches: ['#9ca8b4', '#7a6a53', '#ea7a26'], zhTag: '偏暗写实', tagline: 'Source 写实做旧 · 军工反恐与红头套' },
  cs2: { swatches: ['#f0d4a4', '#7eb8f0', '#f97316'], zhTag: '明亮 PBR', tagline: 'Source 2 高亮阳光 · 印花集 / 二西莫夫' },
  cyberpunk: { swatches: ['#121a36', '#00f0ff', '#ff2a85'], zhTag: '赛博 2077', tagline: '夜之城霓虹 · 暴恐机动队 / 发光义体' },
  valorant: { swatches: ['#e8d5b7', '#38bdf8', '#fb7185'], zhTag: '美漫塑料', tagline: '干净哑光色块 · 风格化特工与洁净轮廓' },
  cod: { swatches: ['#5f6a5c', '#3c433a', '#f59e0b'], zhTag: '军事写实', tagline: '战区写实 · Ghost 骷髅面罩与导轨步枪' },
  apex: { swatches: ['#cbd5e1', '#f97316', '#38bdf8'], zhTag: '科技机甲', tagline: '边境科幻 · 铁驭 T 型发光面罩与机甲枪' },
};

interface Phase2UtilityReservation {
  utility: Phase2UtilityId;
  assignedAgentId: number | null;
  purpose: string;
  targetZone: ZoneId;
  lineupId?: string;
  fulfilled: boolean;
}

interface Phase2FlashCallout {
  id: number;
  throwerId: number;
  team: Team;
  estimatedPopPos: Vec3;
  thrownAtTick: number;
  estimatedPopTick: number;
  availableAtTick: number;
}

type Phase2TeamPlan = TeamPlan & {
  reservations?: Phase2UtilityReservation[];
  executeSyncReady?: boolean;
  activeFlashCallouts?: Phase2FlashCallout[];
};

type Phase2AgentState = AgentState & {
  molotovs?: number;
  hes?: number;
};

type Phase2WorldState = GodStructuredObservation['world'] & {
  fires?: Array<{ id: number; pos: Vec3; radius: number; remainingSeconds: number }>;
  droppedUtilities?: Array<{ id: number; kind: Phase2UtilityId; pos: Vec3 }>;
};

type Phase2TeamObs = TeamStructuredObservation & {
  self: TeamStructuredObservation['self'] & { molotovs?: number; hes?: number };
  visibleFires?: Array<{ id: number; pos: Vec3; radius: number; remainingSeconds: number }>;
  visibleDroppedUtilities?: Array<{ id: number; kind: Phase2UtilityId; pos: Vec3 }>;
};

const TACTICAL_BEHAVIOR_HIGHLIGHTS: Readonly<Record<string, { label: string; cls: 'tac' | 'warn' | 'good' }>> = {
  tuck_cover: { label: 'TUCK COVER', cls: 'tac' },
  fall_back_regroup: { label: 'FALL BACK / REGROUP', cls: 'warn' },
  wait_for_ally: { label: 'WAIT FOR ALLY', cls: 'tac' },
  dodge_backflash: { label: 'DODGE BACKFLASH', cls: 'warn' },
  tank_flash_hold: { label: 'TANK FLASH HOLD', cls: 'warn' },
  lineup_execute: { label: 'LINEUP EXECUTE', cls: 'good' },
  drop_utility: { label: 'PASS UTILITY', cls: 'good' },
  pickup_utility: { label: 'PICKUP UTILITY', cls: 'good' },
  extinguish_fire: { label: 'EXTINGUISH FIRE', cls: 'tac' },
};

function shortUtilityTag(u: Phase2UtilityId): string {
  switch (u) {
    case 'smoke':
      return 'SMK';
    case 'flash':
      return 'FLS';
    case 'molotov':
      return 'MOL';
    case 'he':
      return 'HE';
  }
}

interface AppState {
  sessionMode: SessionMode;
  accessMode: ObservationAccessMode;
  teamCameraMode: TeamCameraMode;
  focalAgentId: number;
  humanControlEnabled: boolean;
  humanRole: HumanRole;
  playing: boolean;
  timeScale: number;
  followSelected: boolean;
  showFovCones: boolean;
  showZoneLabels: boolean;
  showTeamRays: boolean;
  hudToggles: HudToggleState;
  inspectorCollapsed: boolean;
  lanLobbyOpen: boolean;
  commanderBarCollapsed: boolean;
  jsonExpanded: boolean;
  ctPreset: AIStylePresetId;
  tPreset: AIStylePresetId;
  visualTheme: VisualThemeId;
  themeMode: ThemeMode;
  config: SimConfig;
}

export interface SandboxWebApi {
  getRuntime(): SandboxRuntime;
  getAccessMode(): ObservationAccessMode;
  setAccessMode(mode: ObservationAccessMode): void;
  getSessionMode(): SessionMode;
  setSessionMode(mode: SessionMode): void;
  getVisualTheme(): VisualThemeId;
  setVisualTheme(themeId: VisualThemeId): void;
  getThemeMode(): ThemeMode;
  setThemeMode(mode: ThemeMode): void;
  openStartScreen(): void;
  closeStartScreen(): void;
  getMapId(): string;
  setMapId(mapId: string): void;
  openBuyMenu(): boolean;
  closeBuyMenu(): void;
  setTabScoreboardOpen(open: boolean): void;
  getMouseSensitivity(): number;
  setMouseSensitivity(mult: number): void;
  getSpectatingAgentId(): number | null;
  cycleSpectateTeammate(direction: 1 | -1): void;
  captureMultimodalObservation(width?: number, height?: number): MultimodalNonIntrusiveObservation;
}

declare global {
  interface Window {
    __SANDBOX_WEB__?: SandboxWebApi;
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function radToDeg(rad: number): string {
  return `${Math.round((rad * 180) / Math.PI)}°`;
}

function fmtVec3(v: { x: number; y: number; z: number }): string {
  return `(${v.x.toFixed(1)}, ${v.y.toFixed(1)}, ${v.z.toFixed(1)})`;
}

// Singleton runtime/renderer references for exported helper
let activeCaptureFn: ((w?: number, h?: number) => MultimodalNonIntrusiveObservation) | null = null;

/**
 * Capture a strictly non-intrusive MultimodalNonIntrusiveObservation consisting ONLY of:
 * - Raw RGBA pixels read from the WebGL first-person viewport canvas
 * - Stereo interleaved PCM waveform tapped from the WebAudio 3D spatial sound engine
 * Zero structured enemy/teammate/sound coordinates are ever attached.
 */
export function captureMultimodalObservation(
  width = 320,
  height = 180,
): MultimodalNonIntrusiveObservation {
  if (!activeCaptureFn) {
    throw new Error('Sandbox web application has not initialized yet.');
  }
  return activeCaptureFn(width, height);
}

class SandboxWebApp {
  private readonly runtime: SandboxRuntime;
  private readonly lanClient: LanMultiplayerClient;
  private readonly sceneRenderer: SceneRenderer;
  private readonly hudRenderer: TacticalHudRenderer;
  private readonly audioEngine: SpatialAudioEngine;
  private readonly fpsInput: FpsInputController;

  private readonly viewportEl: HTMLElement;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly hudCanvas: HTMLCanvasElement;
  private readonly inspectorPanel: HTMLElement;
  private readonly inspectorTitle: HTMLElement;
  private readonly inspectorTag: HTMLElement;
  private readonly inspectorBody: HTMLElement;
  private readonly mapSelect: HTMLSelectElement;
  private readonly themeCluster: HTMLElement;
  private readonly themeModeSelect: HTMLSelectElement;
  private readonly themeSelect: HTMLSelectElement;
  private readonly themeSelectPrefix: HTMLElement;
  private readonly focalSelect: HTMLSelectElement;
  private readonly focalFieldWrap: HTMLElement;
  private readonly humanRoleCluster: HTMLElement;
  private readonly humanRoleSelect: HTMLSelectElement;
  private readonly lanSubbarCluster: HTMLElement;
  private readonly lanLobbyPanel: HTMLElement;
  private readonly lanStatusPill: HTMLElement;
  private readonly lanPanelStatus: HTMLElement;
  private readonly lanPingPill: HTMLElement;
  private readonly lanUrlsBox: HTMLElement;
  private readonly lanErrorBox: HTMLElement;
  private readonly lanRoomStatusPill: HTMLElement;
  private readonly lanRosterBody: HTMLElement;

  private readonly lanWsUrlInput: HTMLInputElement;
  private readonly lanPlayerNameInput: HTMLInputElement;
  private readonly lanRoomIdInput: HTMLInputElement;
  private readonly lanTeamSelect: HTMLSelectElement;
  private readonly lanSeatSelect: HTMLSelectElement;
  private readonly lanRoleSelect: HTMLSelectElement;
  private readonly lanAccessSelect: HTMLSelectElement;
  private readonly btnLanConnect: HTMLButtonElement;
  private readonly btnLanDisconnect: HTMLButtonElement;
  private readonly btnLanApplySeat: HTMLButtonElement;
  private readonly btnLanStart: HTMLButtonElement;
  private readonly btnLanReset: HTMLButtonElement;

  private readonly pointerBanner: HTMLElement;
  private readonly buyOverlay: HTMLElement;
  private readonly buyWindowPill: HTMLElement;
  private readonly buyUtilCountPill: HTMLElement;
  private readonly tabScoreboardOverlay: HTMLElement;
  private readonly tabSbMap: HTMLElement;
  private readonly tabSbMode: HTMLElement;
  private readonly tabSbScoreCt: HTMLElement;
  private readonly tabSbScoreT: HTMLElement;
  private readonly tabSbAliveCt: HTMLElement;
  private readonly tabSbAliveT: HTMLElement;
  private readonly tabSbBody: HTMLElement;
  private readonly btnOpenBuyMenu: HTMLButtonElement;
  private readonly sensSliders: HTMLInputElement[];
  private readonly sensValueEls: HTMLElement[];
  private readonly commanderBar: HTMLElement;
  private readonly commanderBarTitle: HTMLElement;
  private readonly commanderBtnGrid: HTMLElement;
  private readonly commanderActivePill: HTMLElement;
  private readonly commanderToast: HTMLElement;
  private readonly iglOrderHud: HTMLElement;
  private readonly modelBridgeModal: HTMLElement;
  private readonly startOverlay: HTMLElement;
  private readonly startMapGrid: HTMLElement;
  private readonly startStyleGrid: HTMLElement;
  private readonly startThemeModeToggle: HTMLElement;
  private readonly startThemeModeDesc: HTMLElement;
  private readonly startPreviewPill: HTMLElement;
  private readonly startLaunchSummary: HTMLElement;
  private readonly startEntryRoleSelect: HTMLSelectElement;
  private readonly startGameModeSelect: HTMLSelectElement;
  private readonly startTeamSizeSelect: HTMLSelectElement;
  private readonly startCtPresetSelect: HTMLSelectElement;
  private readonly startTPresetSelect: HTMLSelectElement;
  private readonly startSeedInput: HTMLInputElement;

  private readonly replayWatermark: HTMLElement;
  private readonly replayWatermarkText: HTMLElement;
  private readonly replayProgressWrap: HTMLElement;
  private readonly replayBarFill: HTMLElement;
  private readonly runtimeBadge: HTMLElement;

  private readonly btnPlayPause: HTMLButtonElement;
  private readonly btnHumanToggle: HTMLButtonElement;
  private readonly btnToggleInspector: HTMLButtonElement;
  private readonly btnExportReplay: HTMLButtonElement;
  private readonly btnImportReplay: HTMLButtonElement;

  private readonly statTick: HTMLElement;
  private readonly statSimTime: HTMLElement;
  private readonly statRound: HTMLElement;
  private readonly statScoreCT: HTMLElement;
  private readonly statScoreT: HTMLElement;
  private readonly statFps: HTMLElement;

  private state: AppState;
  private accumulator = 0;
  private lanInputAccum = 0;
  private lastRafMs = 0;
  private lastInspectorRefreshMs = 0;
  private fpsFrames = 0;
  private fpsLastSampleMs = 0;
  private measuredFps = 60;
  private lastRosterSignature = '';
  private lastIglHudSignature = '';
  private lastCommanderPlaybookTeam: Team | null = null;
  private prevFpsScopeLevel: 0 | 1 | 2 = 0;
  private prevFpsScopeAgentId: number | null = null;
  private readonly seenHeadshotDinkKeys = new Set<string>();
  private lastObservedRoundForTheme: number | null = null;
  private startScreenOpen = false;
  private buyMenuOpen = false;
  private tabScoreboardOpen = false;
  private mouseSensMult = 1.0;
  private wasPlayingBeforeStartScreen = true;
  private startDraftMapId: string = DEFAULT_SIM_CONFIG.mapId;
  private startDraftThemeMode: ThemeMode = 'fixed';
  private startDraftTheme: VisualThemeId = 'sandstone';
  private lastSensoryObs: MultimodalNonIntrusiveObservation | null = null;
  private toastTimerId: number | null = null;

  // Cached LAN server tick render state
  private lanRenderGodObs: GodStructuredObservation | null = null;
  private lanTeamObs: TeamStructuredObservation | null = null;
  private lanTeamSnapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot } | null = null;
  private lanOwnTeamSnapshot: TeamControllerSnapshot | null = null;
  private lanIglOrder: IglOrderForHuman | null = null;
  private lanActiveCommander: ActiveCommanderOverride | null = null;
  private lanAliveCounts: TeamAliveCounts | null = null;
  private lanScoreboard: ScoreboardPlayerEntry[] | null = null;
  private lanSpectatingAgentId: number | null = null;
  private lanSelfAlive = true;

  // CS2-style singleplayer teammate death-spectate state (never alters controlled seat!)
  private deathSpectateAgentId: number | null = null;
  private deathSpectateSinceMs: number | null = null;

  constructor() {
    this.viewportEl = this.mustGet('viewport-container');
    this.glCanvas = this.mustGet('gl-canvas') as HTMLCanvasElement;
    this.hudCanvas = this.mustGet('hud-canvas') as HTMLCanvasElement;
    this.inspectorPanel = this.mustGet('inspector-panel');
    this.inspectorTitle = this.mustGet('inspector-title');
    this.inspectorTag = this.mustGet('inspector-tag');
    this.inspectorBody = this.mustGet('inspector-body');
    this.mapSelect = this.mustGet('map-select') as HTMLSelectElement;
    this.themeCluster = this.mustGet('theme-cluster');
    this.themeModeSelect = this.mustGet('theme-mode-select') as HTMLSelectElement;
    this.themeSelect = this.mustGet('theme-select') as HTMLSelectElement;
    this.themeSelectPrefix = this.mustGet('theme-select-prefix');
    this.focalSelect = this.mustGet('sel-focal-agent') as HTMLSelectElement;
    this.focalFieldWrap = this.mustGet('focal-field-wrap');
    this.humanRoleCluster = this.mustGet('human-role-cluster');
    this.humanRoleSelect = this.mustGet('sel-human-role') as HTMLSelectElement;
    this.lanSubbarCluster = this.mustGet('lan-subbar-cluster');
    this.lanLobbyPanel = this.mustGet('lan-lobby-panel');
    this.lanStatusPill = this.mustGet('lan-status-pill');
    this.lanPanelStatus = this.mustGet('lan-panel-status');
    this.lanPingPill = this.mustGet('lan-ping-pill');
    this.lanUrlsBox = this.mustGet('lan-urls-box');
    this.lanErrorBox = this.mustGet('lan-error-box');
    this.lanRoomStatusPill = this.mustGet('lan-room-status-pill');
    this.lanRosterBody = this.mustGet('lan-roster-body');

    this.lanWsUrlInput = this.mustGet('lan-ws-url') as HTMLInputElement;
    this.lanPlayerNameInput = this.mustGet('lan-player-name') as HTMLInputElement;
    this.lanRoomIdInput = this.mustGet('lan-room-id') as HTMLInputElement;
    this.lanTeamSelect = this.mustGet('lan-team') as HTMLSelectElement;
    this.lanSeatSelect = this.mustGet('lan-seat') as HTMLSelectElement;
    this.lanRoleSelect = this.mustGet('lan-role') as HTMLSelectElement;
    this.lanAccessSelect = this.mustGet('lan-access') as HTMLSelectElement;
    this.btnLanConnect = this.mustGet('btn-lan-connect') as HTMLButtonElement;
    this.btnLanDisconnect = this.mustGet('btn-lan-disconnect') as HTMLButtonElement;
    this.btnLanApplySeat = this.mustGet('btn-lan-apply-seat') as HTMLButtonElement;
    this.btnLanStart = this.mustGet('btn-lan-start') as HTMLButtonElement;
    this.btnLanReset = this.mustGet('btn-lan-reset') as HTMLButtonElement;

    this.pointerBanner = this.mustGet('pointer-lock-banner');
    this.buyOverlay = this.mustGet('buy-menu-overlay');
    this.buyWindowPill = this.mustGet('buy-window-pill');
    this.buyUtilCountPill = this.mustGet('buy-util-count-pill');
    this.tabScoreboardOverlay = this.mustGet('tab-scoreboard-overlay');
    this.tabSbMap = this.mustGet('tab-sb-map');
    this.tabSbMode = this.mustGet('tab-sb-mode');
    this.tabSbScoreCt = this.mustGet('tab-sb-score-ct');
    this.tabSbScoreT = this.mustGet('tab-sb-score-t');
    this.tabSbAliveCt = this.mustGet('tab-sb-alive-ct');
    this.tabSbAliveT = this.mustGet('tab-sb-alive-t');
    this.tabSbBody = this.mustGet('tab-sb-body');
    this.btnOpenBuyMenu = this.mustGet('btn-open-buy-menu') as HTMLButtonElement;
    this.sensSliders = [
      this.mustGet('rng-mouse-sens') as HTMLInputElement,
      this.mustGet('rng-banner-sens') as HTMLInputElement,
      this.mustGet('rng-buy-sens') as HTMLInputElement,
    ];
    this.sensValueEls = [
      this.mustGet('val-mouse-sens'),
      this.mustGet('val-banner-sens'),
      this.mustGet('val-buy-sens'),
    ];
    this.commanderBar = this.mustGet('commander-bar');
    this.commanderBarTitle = this.mustGet('commander-bar-title');
    this.commanderBtnGrid = this.mustGet('commander-btn-grid');
    this.commanderActivePill = this.mustGet('commander-active-pill');
    this.commanderToast = this.mustGet('commander-toast');
    this.iglOrderHud = this.mustGet('igl-order-hud');
    this.modelBridgeModal = this.mustGet('model-bridge-modal');
    this.startOverlay = this.mustGet('start-screen-overlay');
    this.startMapGrid = this.mustGet('start-map-grid');
    this.startStyleGrid = this.mustGet('start-style-grid');
    this.startThemeModeToggle = this.mustGet('start-theme-mode-toggle');
    this.startThemeModeDesc = this.mustGet('start-theme-mode-desc');
    this.startPreviewPill = this.mustGet('start-preview-pill');
    this.startLaunchSummary = this.mustGet('start-launch-summary');
    this.startEntryRoleSelect = this.mustGet('start-entry-role') as HTMLSelectElement;
    this.startGameModeSelect = this.mustGet('start-game-mode') as HTMLSelectElement;
    this.startTeamSizeSelect = this.mustGet('start-team-size') as HTMLSelectElement;
    this.startCtPresetSelect = this.mustGet('start-ct-preset') as HTMLSelectElement;
    this.startTPresetSelect = this.mustGet('start-t-preset') as HTMLSelectElement;
    this.startSeedInput = this.mustGet('start-seed') as HTMLInputElement;

    this.replayWatermark = this.mustGet('replay-watermark');
    this.replayWatermarkText = this.mustGet('replay-watermark-text');
    this.replayProgressWrap = this.mustGet('replay-progress-wrap');
    this.replayBarFill = this.mustGet('replay-bar-fill');
    this.runtimeBadge = this.mustGet('runtime-badge');

    this.btnPlayPause = this.mustGet('btn-play-pause') as HTMLButtonElement;
    this.btnHumanToggle = this.mustGet('btn-human-toggle') as HTMLButtonElement;
    this.btnToggleInspector = this.mustGet('btn-toggle-inspector') as HTMLButtonElement;
    this.btnExportReplay = this.mustGet('btn-export-replay') as HTMLButtonElement;
    this.btnImportReplay = this.mustGet('btn-import-replay') as HTMLButtonElement;

    this.statTick = this.mustGet('stat-tick');
    this.statSimTime = this.mustGet('stat-simtime');
    this.statRound = this.mustGet('stat-round');
    this.statScoreCT = this.mustGet('stat-score-ct');
    this.statScoreT = this.mustGet('stat-score-t');
    this.statFps = this.mustGet('stat-fps');

    this.state = {
      sessionMode: 'singleplayer',
      accessMode: 'god_structured',
      teamCameraMode: 'overhead',
      focalAgentId: 0,
      humanControlEnabled: false,
      humanRole: 'member',
      playing: true,
      timeScale: 1,
      followSelected: false,
      showFovCones: true,
      showZoneLabels: true,
      showTeamRays: true,
      hudToggles: {
        showRadar: true,
        showDamageArc: true,
        showCrosshair: true,
      },
      inspectorCollapsed: false,
      lanLobbyOpen: true,
      commanderBarCollapsed: false,
      jsonExpanded: false,
      ctPreset: 'strategic',
      tPreset: 'strategic',
      visualTheme: 'sandstone',
      themeMode: 'fixed',
      config: { ...DEFAULT_SIM_CONFIG },
    };

    this.populateMapAndThemeSelectors();
    this.renderStartScreenCards();
    this.lanWsUrlInput.value = getDefaultLanWsUrl();

    this.runtime = createSandboxRuntime();
    this.lanClient = new LanMultiplayerClient({
      onStatusChange: (status, detail) => this.handleLanStatusChange(status, detail),
      onRoomState: (room, selfPlayer, lanUrls) => this.handleLanRoomState(room, selfPlayer, lanUrls),
      onMapLoaded: (mapDef) => {
        if (this.state.sessionMode === 'lan') {
          this.ensureMapOption(mapDef.id, mapDef.name);
          this.mapSelect.value = mapDef.id;
          this.state.config = { ...this.state.config, mapId: mapDef.id };
          this.lastObservedRoundForTheme = null;
          this.sceneRenderer.loadMap(mapDef);
          this.sceneRenderer.clearTransientEffects();
          this.audioEngine.resetHistory();
          this.seenHeadshotDinkKeys.clear();
          this.updateRuntimeBadge();
          this.refreshInspector(true);
        }
      },
      onTickFrame: (frame) => this.handleLanTickFrame(frame),
      onCommanderCallout: (callout) => {
        const isSelf = callout.commanderClientId === this.lanClient.getClientId();
        const label = getOrderZhLabel(callout.order.kind, callout.team);
        const prefix = isSelf ? '[你 · 指挥官]' : `[指挥官 · ${callout.commanderName}]`;
        const msg =
          callout.order.kind === 'auto_igl'
            ? `${prefix} 已交还战术指挥权给 AI IGL`
            : `${prefix} 下达指令: ${label}`;
        this.showCommanderToast(msg);
      },
      onError: (code, message) => {
        this.lanErrorBox.textContent = `[${code}] ${message}`;
        this.lanErrorBox.classList.remove('hidden');
      },
      onPingUpdate: (rttMs) => {
        this.lanPingPill.textContent = `${rttMs}ms`;
        this.lanPingPill.classList.remove('hidden');
      },
    });

    this.audioEngine = new SpatialAudioEngine();
    this.sceneRenderer = new SceneRenderer(this.glCanvas, (agentId) => {
      if (this.state.sessionMode === 'singleplayer' || this.state.accessMode === 'god_structured') {
        this.selectFocalAgent(agentId);
      }
    });
    this.hudRenderer = new TacticalHudRenderer(this.hudCanvas);
    this.fpsInput = new FpsInputController({
      targetElement: this.glCanvas,
      onLockChange: (locked) => {
        this.updatePointerBanner(locked);
      },
      onSpectateCycle: (dir) => {
        this.cycleDeathSpectate(dir);
      },
    });
    this.loadSavedMouseSensitivity();

    this.renderCommanderBarButtons(this.getCurrentHumanTeam() ?? 'CT');
    this.sceneRenderer.loadMap(this.runtime.getMapDefinition());
    const autoStart = this.applyUrlQueryParams();
    this.updateRuntimeBadge();
    this.bindUiEvents();
    this.syncResize();
    this.syncAgentRoster();
    this.applySessionModeUi();
    this.applyAccessModeUi();
    this.updateCommanderAndIglUi();
    this.refreshInspector(true);

    // Show Tactical Start / Setup Screen on initial load unless ?autostart=1 is present
    if (!autoStart) {
      this.openStartScreen(true);
    }

    // Expose non-intrusive sensory capture & automation hooks
    activeCaptureFn = (w = 320, h = 180) => this.captureSensoryFrame(w, h);
    window.__SANDBOX_WEB__ = {
      getRuntime: () => this.runtime,
      getAccessMode: () => this.state.accessMode,
      setAccessMode: (mode) => this.setAccessMode(mode),
      getSessionMode: () => this.state.sessionMode,
      setSessionMode: (mode) => this.setSessionMode(mode),
      getVisualTheme: () => this.sceneRenderer.getVisualTheme(),
      setVisualTheme: (themeId) => this.setVisualTheme(themeId),
      getThemeMode: () => this.state.themeMode,
      setThemeMode: (mode) => this.setThemeMode(mode),
      openStartScreen: () => this.openStartScreen(false),
      closeStartScreen: () => this.closeStartScreen(),
      getMapId: () => this.getActiveMapId(),
      setMapId: (mapId) => this.handleMapSelectionChange(mapId),
      openBuyMenu: () => this.openBuyMenu(),
      closeBuyMenu: () => this.closeBuyMenu(),
      setTabScoreboardOpen: (open) => this.setTabScoreboardOpen(open),
      getMouseSensitivity: () => this.mouseSensMult,
      setMouseSensitivity: (mult) => this.setMouseSensitivityMult(mult),
      getSpectatingAgentId: () =>
        this.state.sessionMode === 'lan' ? this.lanSpectatingAgentId : this.deathSpectateAgentId,
      cycleSpectateTeammate: (dir) => this.cycleDeathSpectate(dir),
      captureMultimodalObservation: (w, h) => this.captureSensoryFrame(w, h),
    };

    this.lastRafMs = performance.now();
    this.fpsLastSampleMs = this.lastRafMs;
    requestAnimationFrame(this.loop);
  }

  private mustGet(id: string): HTMLElement {
    const el = document.getElementById(id);
    if (!el) throw new Error(`Missing required DOM element #${id}`);
    return el;
  }

  private populateMapAndThemeSelectors(): void {
    this.mapSelect.innerHTML = BUILTIN_MAP_CATALOG.map(
      (m) =>
        `<option value="${escapeHtml(m.id)}" title="${escapeHtml(`${m.name} (${m.inspiration})`)}">${escapeHtml(m.name)}</option>`,
    ).join('');
    this.mapSelect.value = this.state.config.mapId;

    this.themeSelect.innerHTML = VISUAL_THEME_CATALOG.map((t) => {
      const label = t.id === 'sandstone' ? 'Default (Sandstone)' : t.shortLabel;
      return `<option value="${escapeHtml(t.id)}" title="${escapeHtml(`${t.name} — ${t.description}`)}">${escapeHtml(label)}</option>`;
    }).join('');
    this.themeSelect.value = this.state.visualTheme;
    this.themeModeSelect.value = this.state.themeMode;
  }

  private renderStartScreenCards(): void {
    this.startMapGrid.innerHTML = BUILTIN_MAP_CATALOG.map((m) => {
      const sub = START_MAP_SUBTITLES[m.id] ?? m.inspiration;
      const biomeBadge = START_MAP_BIOME_BADGES[m.id] ?? m.shortLabel.toUpperCase();
      return `<button type="button" class="start-map-card" data-start-map="${escapeHtml(m.id)}" title="${escapeHtml(`${m.name} (${m.inspiration})`)}">
        <div class="start-map-top">
          <span class="start-map-code">${escapeHtml(m.inspiration)}</span>
          <span class="start-map-badge">${escapeHtml(biomeBadge)}</span>
        </div>
        <div class="start-map-name">${escapeHtml(m.name)}</div>
        <div class="start-map-sub">${escapeHtml(sub)}</div>
      </button>`;
    }).join('');

    this.startStyleGrid.innerHTML = VISUAL_THEME_CATALOG.map((t) => {
      const meta = START_STYLE_META[t.id];
      const displayLabel = t.id === 'sandstone' ? 'Default' : t.shortLabel;
      const swatchDots = meta.swatches
        .map((hex) => `<span class="style-swatch-dot" style="background:${hex}"></span>`)
        .join('');
      return `<button type="button" class="start-style-card" data-start-theme="${escapeHtml(t.id)}" title="${escapeHtml(`${t.name} (${meta.zhTag}) — ${t.description}`)}">
        <div class="start-style-top">
          <span class="style-swatch-pill">${swatchDots}</span>
          <span class="start-style-tag">${escapeHtml(meta.zhTag)}</span>
        </div>
        <div class="start-style-name">${escapeHtml(displayLabel)}</div>
        <div class="start-style-desc">${escapeHtml(meta.tagline)}</div>
      </button>`;
    }).join('');
  }

  private ensureMapOption(mapId: string, label?: string): void {
    if (!mapId) return;
    const exists = Array.from(this.mapSelect.options).some((opt) => opt.value === mapId);
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = mapId;
      opt.textContent = label || mapId;
      this.mapSelect.appendChild(opt);
    }
  }

  private applyUrlQueryParams(): boolean {
    if (typeof window === 'undefined' || !window.location.search) return false;
    const params = new URLSearchParams(window.location.search);

    const themeParam = params.get('theme');
    if (themeParam && isVisualThemeId(themeParam)) {
      this.setVisualTheme(themeParam);
    }

    const themeModeParam = params.get('themeMode');
    const randParam = params.get('randTheme') ?? params.get('randomTheme');
    if (
      themeModeParam === 'random_per_round' ||
      themeModeParam === 'random' ||
      randParam === '1' ||
      randParam === 'true'
    ) {
      this.setThemeMode('random_per_round');
    } else if (themeModeParam === 'fixed') {
      this.setThemeMode('fixed');
    }

    const mapParam = params.get('map');
    if (mapParam && mapParam.trim().length > 0 && mapParam !== this.runtime.getMapId()) {
      this.handleMapSelectionChange(mapParam.trim());
    }

    const autoParam = params.get('autostart');
    return autoParam === '1' || autoParam === 'true';
  }

  private getActiveMapId(): string {
    if (this.state.sessionMode === 'lan') {
      return (
        this.lanClient.getMapDefinition()?.id ??
        this.lanClient.getRoomState()?.config.mapId ??
        this.state.config.mapId
      );
    }
    return this.runtime.getMapId();
  }

  private setThemeMode(mode: ThemeMode): void {
    this.state.themeMode = mode;
    this.startDraftThemeMode = mode;
    if (this.themeModeSelect.value !== mode) {
      this.themeModeSelect.value = mode;
    }
    const isRandom = mode === 'random_per_round';
    this.themeCluster.classList.toggle('is-random-mode', isRandom);
    this.themeSelectPrefix.textContent = isRandom ? '🎲 Now' : 'Style';
    if (this.startScreenOpen) {
      this.syncStartScreenUi();
    }
  }

  private setVisualTheme(themeId: VisualThemeId): void {
    const resolved = normalizeVisualThemeId(themeId);
    this.state.visualTheme = resolved;
    this.startDraftTheme = resolved;
    if (this.themeSelect.value !== resolved) {
      this.themeSelect.value = resolved;
    }
    this.sceneRenderer.setVisualTheme(resolved);
    if (this.startScreenOpen) {
      this.syncStartScreenUi();
    }
  }

  private openStartScreen(isInitialBoot = false): void {
    this.closeBuyMenu();
    this.setTabScoreboardOpen(false);
    if (this.fpsInput.isPointerLocked()) {
      this.fpsInput.releasePointerLock();
    }
    if (!this.startScreenOpen) {
      this.wasPlayingBeforeStartScreen = isInitialBoot ? true : this.state.playing;
    }
    this.startScreenOpen = true;
    if (this.state.sessionMode === 'singleplayer') {
      this.setPlaying(false);
    }

    // Sync draft state from current live configuration
    this.startDraftMapId = this.getActiveMapId();
    this.startDraftThemeMode = this.state.themeMode;
    this.startDraftTheme = this.sceneRenderer.getVisualTheme();

    this.startGameModeSelect.value = this.state.config.mode;
    this.startTeamSizeSelect.value = String(this.state.config.teamSize);
    this.startCtPresetSelect.value = this.state.ctPreset;
    this.startTPresetSelect.value = this.state.tPreset;
    this.startSeedInput.value = String(this.state.config.seed);

    const inferredRole: StartEntryRole =
      this.state.sessionMode === 'lan'
        ? 'lan_multiplayer'
        : this.state.humanControlEnabled
          ? this.state.humanRole === 'commander'
            ? 'solo_commander'
            : 'solo_member'
          : 'spectate_god';
    this.startEntryRoleSelect.value = inferredRole;

    this.syncStartScreenUi();
    this.startOverlay.classList.remove('hidden');
  }

  private closeStartScreen(): void {
    if (!this.startScreenOpen) return;
    this.startScreenOpen = false;
    this.startOverlay.classList.add('hidden');
    if (this.state.sessionMode === 'singleplayer' && this.wasPlayingBeforeStartScreen) {
      this.setPlaying(true);
    }
  }

  private syncStartScreenUi(): void {
    // Highlight selected map card
    this.startMapGrid
      .querySelectorAll<HTMLButtonElement>('[data-start-map]')
      .forEach((btn) => btn.classList.toggle('selected', btn.dataset.startMap === this.startDraftMapId));

    // Highlight active theme mode segmented button
    this.startThemeModeToggle
      .querySelectorAll<HTMLButtonElement>('[data-start-theme-mode]')
      .forEach((btn) =>
        btn.classList.toggle('active', btn.dataset.startThemeMode === this.startDraftThemeMode),
      );

    // Mode explanation hint
    this.startThemeModeDesc.textContent =
      this.startDraftThemeMode === 'random_per_round'
        ? '每回合自动随机切换画风与渲染风格（多模态视觉域随机化），下方可选首回合预览画风'
        : '整局锁定下方所选画风与渲染风格，角色皮肤、枪械与光照实时同步';

    // Highlight active visual style card
    this.startStyleGrid
      .querySelectorAll<HTMLButtonElement>('[data-start-theme]')
      .forEach((btn) => btn.classList.toggle('selected', btn.dataset.startTheme === this.startDraftTheme));

    // Live preview badge & compact launch summary
    const mapEntry = BUILTIN_MAP_CATALOG.find((m) => m.id === this.startDraftMapId);
    const themeEntry = VISUAL_THEME_CATALOG.find((t) => t.id === this.startDraftTheme);
    const mapShort = mapEntry?.shortLabel ?? this.startDraftMapId;
    const styleShort = themeEntry?.shortLabel ?? this.startDraftTheme;
    const modeTag = this.startDraftThemeMode === 'random_per_round' ? '🎲 Rand/Round' : `🔒 ${styleShort}`;

    this.startPreviewPill.textContent = `LIVE 3D · ${mapShort.toUpperCase()} · ${styleShort.toUpperCase()}`;
    const sizeVal = this.startTeamSizeSelect.value || '5';
    const gmVal = this.startGameModeSelect.value === 'tdm' ? 'TDM' : 'Bomb Defusal';
    this.startLaunchSummary.textContent = `${mapShort} · ${sizeVal}v${sizeVal} ${gmVal} · ${modeTag}`;
  }

  private launchFromStartScreen(): void {
    const entryRole = this.startEntryRoleSelect.value as StartEntryRole;
    const gameMode = this.startGameModeSelect.value as GameMode;
    const teamSize = Math.max(1, Math.min(5, Number.parseInt(this.startTeamSizeSelect.value, 10) || 5));
    const ctPreset = this.startCtPresetSelect.value as AIStylePresetId;
    const tPreset = this.startTPresetSelect.value as AIStylePresetId;
    const seedVal = Number.parseInt(this.startSeedInput.value, 10);
    const seed = Number.isFinite(seedVal) ? seedVal : DEFAULT_SIM_CONFIG.seed;

    // Apply visual theme mode & active theme
    this.setThemeMode(this.startDraftThemeMode);
    this.setVisualTheme(this.startDraftTheme);

    // Sync top bar controls & app config
    this.state.config = {
      ...this.state.config,
      mapId: this.startDraftMapId,
      mode: gameMode,
      teamSize,
      seed,
    };
    this.state.ctPreset = ctPreset;
    this.state.tPreset = tPreset;

    this.ensureMapOption(this.startDraftMapId);
    this.mapSelect.value = this.startDraftMapId;
    (this.mustGet('cfg-game-mode') as HTMLSelectElement).value = gameMode;
    (this.mustGet('cfg-team-size') as HTMLSelectElement).value = String(teamSize);
    (this.mustGet('cfg-ct-preset') as HTMLSelectElement).value = ctPreset;
    (this.mustGet('cfg-t-preset') as HTMLSelectElement).value = tPreset;
    (this.mustGet('cfg-seed') as HTMLInputElement).value = String(seed);

    // Dismiss Start Screen before launching
    this.startScreenOpen = false;
    this.startOverlay.classList.add('hidden');
    this.audioEngine.unlock();

    if (entryRole === 'lan_multiplayer') {
      this.setSessionMode('lan');
      this.setLanLobbyOpen(true);
      if (this.lanClient.isConnected() && this.lanClient.isHost()) {
        this.lanClient.configureRoom({
          mapId: this.startDraftMapId,
          mode: gameMode,
          teamSize,
          ctPreset,
          tPreset,
          seed,
        });
      }
      return;
    }

    // Singleplayer entry modes
    if (this.state.sessionMode !== 'singleplayer') {
      this.setSessionMode('singleplayer');
    }

    if (entryRole === 'spectate_god') {
      if (this.state.humanControlEnabled) {
        this.toggleHumanControl(false);
      }
      this.setAccessMode('god_structured');
      this.resetSimulation();
      this.setPlaying(true);
      return;
    }

    // Solo FPS Play (Commander or Squad Member)
    const chosenRole: HumanRole = entryRole === 'solo_commander' ? 'commander' : 'member';
    this.setHumanRole(chosenRole);
    this.resetSimulation();
    this.toggleHumanControl(true);
  }

  private handleMapSelectionChange(nextMapId: string): void {
    const trimmed = nextMapId.trim();
    if (!trimmed) return;

    if (this.state.sessionMode === 'lan') {
      if (this.lanClient.isConnected() && this.lanClient.isHost()) {
        this.lanClient.configureRoom({ mapId: trimmed });
      } else {
        const roomMapId = this.getActiveMapId();
        this.ensureMapOption(roomMapId);
        this.mapSelect.value = roomMapId;
      }
      return;
    }

    const res = this.runtime.setMapId(trimmed);
    this.state.config = { ...this.runtime.getConfig() };
    this.ensureMapOption(res.mapId, res.mapDef.name);
    this.mapSelect.value = res.mapId;
    this.sceneRenderer.loadMap(res.mapDef);
    this.sceneRenderer.clearTransientEffects();
    this.audioEngine.resetHistory();
    this.seenHeadshotDinkKeys.clear();
    this.accumulator = 0;
    this.lastRosterSignature = '';
    this.lastObservedRoundForTheme = null;
    this.syncAgentRoster();
    this.updateReplayUi();
    this.updateRuntimeBadge();
    this.updateCommanderAndIglUi();
    this.refreshInspector(true);
    if (res.fallbackUsed && res.note) {
      this.showCommanderToast(res.note);
    }
  }

  private updateMapSelectAvailability(): void {
    if (this.state.sessionMode === 'singleplayer') {
      this.mapSelect.disabled = false;
      this.mapSelect.title = 'Tactical Arena Map (Dust2 / Inferno / Ancient)';
      return;
    }
    if (!this.lanClient.isConnected()) {
      this.mapSelect.disabled = true;
      this.mapSelect.title = 'Connect to a LAN room to configure map';
      return;
    }
    const isHost = this.lanClient.isHost();
    this.mapSelect.disabled = !isHost;
    this.mapSelect.title = isHost
      ? 'LAN Host: Switch map for all connected clients'
      : 'Synced from LAN Host (read-only for guests)';
  }

  private updateRuntimeBadge(): void {
    const activeMapId = this.getActiveMapId();
    if (this.state.sessionMode === 'lan') {
      const room = this.lanClient.getRoomState();
      this.runtimeBadge.textContent = room
        ? `LAN ROOM "${room.roomId}" · ${activeMapId} · ${room.status.toUpperCase()} (${room.players.length} humans)`
        : 'LAN MULTIPLAYER · NOT CONNECTED';
      return;
    }
    if (this.runtime.isFallbackPreview) {
      this.runtimeBadge.textContent = 'ENGINE: FALLBACK PREVIEW (COORDINATOR_WIRE_HOOK READY)';
    } else {
      this.runtimeBadge.textContent = `ENGINE: @sandbox/sim-core LIVE · MAP: ${activeMapId}`;
    }
  }

  private renderCommanderBarButtons(team: Team): void {
    this.lastCommanderPlaybookTeam = team;
    this.commanderBarTitle.textContent =
      team === 'CT'
        ? '🎙️ 指挥官战术指令 · CT 防守方'
        : '🎙️ 指挥官战术指令 · T 进攻方';
    const specs = getCommanderOrderSpecsForTeam(team);
    this.commanderBtnGrid.innerHTML = specs
      .map((spec) => {
        const accentCls = spec.accent ? `accent-${spec.accent}` : '';
        return `<button type="button" class="cmd-btn ${accentCls}" data-cmd="${spec.kind}" data-cmd-kind="${spec.kind}" title="${escapeHtml(`${spec.zh} (${spec.en}) · Hotkey ${spec.hotkey}`)}">
        <span>${escapeHtml(spec.zh)}</span>
        <span class="cmd-key">${escapeHtml(spec.hotkey)}</span>
      </button>`;
      })
      .join('');
  }

  private bindUiEvents(): void {
    // Unlock WebAudio cleanly on first user interaction
    const unlockOnce = (): void => {
      this.audioEngine.unlock();
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });
    window.addEventListener('keydown', unlockOnce, { passive: true });

    // ResizeObserver for crisp viewport sizing when side panels toggle
    const ro = new ResizeObserver(() => this.syncResize());
    ro.observe(this.viewportEl);

    // Top Bar Setup Screen button
    this.mustGet('btn-open-start-screen').addEventListener('click', () => {
      this.openStartScreen(false);
    });

    // Tactical Start / Match Setup Screen interactions
    this.mustGet('btn-start-close-x').addEventListener('click', () => {
      this.closeStartScreen();
    });
    this.mustGet('btn-start-resume').addEventListener('click', () => {
      this.closeStartScreen();
    });
    this.mustGet('btn-start-launch').addEventListener('click', () => {
      this.launchFromStartScreen();
    });
    this.mustGet('btn-start-rand-seed').addEventListener('click', () => {
      const randSeed = Math.floor(Math.random() * 89999999) + 10000000;
      this.startSeedInput.value = String(randSeed);
    });
    this.startMapGrid.addEventListener('click', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-start-map]');
      if (!card || !card.dataset.startMap) return;
      const mapId = card.dataset.startMap;
      this.startDraftMapId = mapId;
      // Live 3D arena background preview (stay paused while setup overlay is open)
      if (this.state.sessionMode === 'singleplayer') {
        this.handleMapSelectionChange(mapId);
        this.startDraftMapId = this.runtime.getMapId();
      }
      this.syncStartScreenUi();
    });
    this.startThemeModeToggle.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-start-theme-mode]');
      if (!btn || !btn.dataset.startThemeMode) return;
      const mode = btn.dataset.startThemeMode as ThemeMode;
      this.setThemeMode(mode);
      this.syncStartScreenUi();
    });
    this.startStyleGrid.addEventListener('click', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-start-theme]');
      if (!card || !card.dataset.startTheme) return;
      const themeId = normalizeVisualThemeId(card.dataset.startTheme);
      // Immediately hot-swap live 3D background preview (keeps Random/Round mode if active, or locks in Fixed mode)
      this.setVisualTheme(themeId);
      this.syncStartScreenUi();
    });
    for (const sel of [this.startEntryRoleSelect, this.startGameModeSelect, this.startTeamSizeSelect]) {
      sel.addEventListener('change', () => this.syncStartScreenUi());
    }

    // Session Mode Switcher (Singleplayer vs LAN Multiplayer)
    this.mustGet('session-mode-switcher').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-session]');
      if (!btn) return;
      this.setSessionMode(btn.dataset.session as SessionMode);
    });

    // AI Model Bridge Help Modal
    this.mustGet('btn-model-bridge-help').addEventListener('click', () => {
      this.modelBridgeModal.classList.remove('hidden');
    });
    this.mustGet('btn-close-bridge-modal').addEventListener('click', () => {
      this.modelBridgeModal.classList.add('hidden');
    });
    this.modelBridgeModal.addEventListener('click', (e) => {
      if (e.target === this.modelBridgeModal) {
        this.modelBridgeModal.classList.add('hidden');
        return;
      }
      const copyBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('.btn-copy-cmd');
      if (copyBtn && copyBtn.dataset.copy) {
        void navigator.clipboard?.writeText(copyBtn.dataset.copy).then(() => {
          const prev = copyBtn.textContent;
          copyBtn.textContent = 'Copied ✓';
          window.setTimeout(() => {
            copyBtn.textContent = prev ?? 'Copy';
          }, 1200);
        });
      }
    });

    // Access Mode Switcher
    this.mustGet('access-mode-switcher').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-access]');
      if (!btn) return;
      const mode = btn.dataset.access as ObservationAccessMode;
      if (this.state.sessionMode === 'lan' && this.lanClient.isConnected()) {
        this.lanAccessSelect.value = mode;
        this.lanClient.setAccessMode(mode);
      }
      this.setAccessMode(mode);
    });

    // Match Config Controls (Map, Mode, Size, AI Presets, Seed) + Visual Style Hot-Swap
    const selMode = this.mustGet('cfg-game-mode') as HTMLSelectElement;
    const selSize = this.mustGet('cfg-team-size') as HTMLSelectElement;
    const selCt = this.mustGet('cfg-ct-preset') as HTMLSelectElement;
    const selT = this.mustGet('cfg-t-preset') as HTMLSelectElement;
    const inpSeed = this.mustGet('cfg-seed') as HTMLInputElement;

    this.mapSelect.addEventListener('change', () => {
      this.handleMapSelectionChange(this.mapSelect.value);
    });
    this.themeModeSelect.addEventListener('change', () => {
      const nextMode: ThemeMode =
        this.themeModeSelect.value === 'random_per_round' ? 'random_per_round' : 'fixed';
      this.setThemeMode(nextMode);
    });
    this.themeSelect.addEventListener('change', () => {
      // Manually picking a style in-game switches to Fixed Style mode so selection stays locked
      if (this.state.themeMode === 'random_per_round') {
        this.setThemeMode('fixed');
      }
      this.setVisualTheme(normalizeVisualThemeId(this.themeSelect.value));
    });

    this.mustGet('btn-rand-seed').addEventListener('click', () => {
      const randSeed = Math.floor(Math.random() * 89999999) + 10000000;
      inpSeed.value = String(randSeed);
    });

    this.mustGet('btn-reset-match').addEventListener('click', () => {
      const seedVal = Number.parseInt(inpSeed.value, 10);
      this.state.config = {
        ...this.state.config,
        mapId: this.mapSelect.value || this.state.config.mapId,
        mode: selMode.value as GameMode,
        teamSize: Math.max(1, Math.min(5, Number.parseInt(selSize.value, 10) || 5)),
        seed: Number.isFinite(seedVal) ? seedVal : DEFAULT_SIM_CONFIG.seed,
      };
      this.state.ctPreset = selCt.value as AIStylePresetId;
      this.state.tPreset = selT.value as AIStylePresetId;

      if (this.state.sessionMode === 'lan') {
        if (this.lanClient.isConnected()) {
          this.lanClient.resetMatch(this.state.config.seed, {
            mapId: this.state.config.mapId,
            mode: this.state.config.mode,
            teamSize: this.state.config.teamSize,
            ctPreset: this.state.ctPreset,
            tPreset: this.state.tPreset,
          });
        }
        return;
      }
      this.resetSimulation();
    });

    // Focal Agent Selector
    this.focalSelect.addEventListener('change', () => {
      const id = Number.parseInt(this.focalSelect.value, 10);
      if (Number.isFinite(id)) {
        this.selectFocalAgent(id);
      }
    });

    // Human Role Selector (Singleplayer)
    this.humanRoleSelect.addEventListener('change', () => {
      this.setHumanRole(this.humanRoleSelect.value as HumanRole);
    });

    // LAN Lobby Toggle & Controls
    this.mustGet('btn-toggle-lan-lobby').addEventListener('click', () => {
      this.setLanLobbyOpen(!this.state.lanLobbyOpen);
    });
    this.mustGet('btn-close-lan-lobby').addEventListener('click', () => {
      this.setLanLobbyOpen(false);
    });
    this.btnLanConnect.addEventListener('click', () => {
      this.lanErrorBox.classList.add('hidden');
      const wsUrl = this.lanWsUrlInput.value.trim() || getDefaultLanWsUrl();
      const seatRaw = this.lanSeatSelect.value;
      const seatIndex: number | 'auto' = seatRaw === 'auto' ? 'auto' : Number.parseInt(seatRaw, 10);
      const role = this.lanRoleSelect.value as HumanRole;
      const accessMode = this.lanAccessSelect.value as ObservationAccessMode;
      this.state.humanRole = role;
      this.humanRoleSelect.value = role;
      this.setAccessMode(accessMode);

      this.lanClient.connect(wsUrl, {
        roomId: this.lanRoomIdInput.value.trim() || DEFAULT_ROOM_ID,
        playerName: this.lanPlayerNameInput.value.trim() || 'Player',
        team: this.lanTeamSelect.value as ClientTeamChoice,
        seatIndex,
        humanRole: role,
        accessMode,
      });
    });
    this.btnLanDisconnect.addEventListener('click', () => {
      this.lanClient.disconnect();
    });
    this.btnLanApplySeat.addEventListener('click', () => {
      if (!this.lanClient.isConnected()) return;
      this.lanErrorBox.classList.add('hidden');
      const seatRaw = this.lanSeatSelect.value;
      const seatIndex: number | 'auto' = seatRaw === 'auto' ? 'auto' : Number.parseInt(seatRaw, 10);
      const role = this.lanRoleSelect.value as HumanRole;
      const accessMode = this.lanAccessSelect.value as ObservationAccessMode;
      this.state.humanRole = role;
      this.humanRoleSelect.value = role;
      this.lanClient.selectSeat({
        team: this.lanTeamSelect.value as ClientTeamChoice,
        seatIndex,
        humanRole: role,
        accessMode,
        playerName: this.lanPlayerNameInput.value.trim() || 'Player',
      });
    });
    this.lanRoleSelect.addEventListener('change', () => {
      const role = this.lanRoleSelect.value as HumanRole;
      this.state.humanRole = role;
      this.humanRoleSelect.value = role;
      if (this.state.sessionMode === 'lan' && this.lanClient.isConnected()) {
        this.lanClient.setHumanRole(role);
      }
      this.updateCommanderAndIglUi();
    });
    this.btnLanStart.addEventListener('click', () => {
      this.audioEngine.unlock();
      this.lanClient.startMatch();
    });
    this.btnLanReset.addEventListener('click', () => {
      const seedVal = Number.parseInt(inpSeed.value, 10);
      this.lanClient.resetMatch(Number.isFinite(seedVal) ? seedVal : undefined);
    });
    this.lanRosterBody.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-join-seat]');
      if (!row || !this.lanClient.isConnected()) return;
      const team = row.dataset.joinTeam as ClientTeamChoice | undefined;
      const seat = Number.parseInt(row.dataset.joinSeat ?? '', 10);
      if (team && Number.isFinite(seat)) {
        this.lanTeamSelect.value = team;
        this.lanSeatSelect.value = String(seat);
        this.lanClient.selectSeat({
          team,
          seatIndex: seat,
          humanRole: this.lanRoleSelect.value as HumanRole,
          accessMode: this.lanAccessSelect.value as ObservationAccessMode,
          playerName: this.lanPlayerNameInput.value.trim() || 'Player',
        });
      }
    });

    // Commander Tactical Command Bar clicks & collapse
    this.commanderBtnGrid.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-cmd-kind], [data-cmd]');
      if (!btn) return;
      const kind = (btn.dataset.cmdKind ?? btn.dataset.cmd) as HumanCommanderOrderKind;
      if (kind) {
        this.issueCommanderOrder({ kind });
      }
    });
    this.mustGet('btn-commander-collapse').addEventListener('click', () => {
      this.state.commanderBarCollapsed = !this.state.commanderBarCollapsed;
      this.commanderBar.classList.toggle('collapsed', this.state.commanderBarCollapsed);
      this.mustGet('btn-commander-collapse').textContent = this.state.commanderBarCollapsed ? '▴' : '▾';
    });

    // God mode sub-controls
    (this.mustGet('chk-god-follow') as HTMLInputElement).addEventListener('change', (e) => {
      this.state.followSelected = (e.target as HTMLInputElement).checked;
    });
    (this.mustGet('chk-god-fov') as HTMLInputElement).addEventListener('change', (e) => {
      this.state.showFovCones = (e.target as HTMLInputElement).checked;
    });
    const chkGodZones = this.mustGet('chk-god-zones') as HTMLInputElement;
    const chkTeamZones = this.mustGet('chk-team-zones') as HTMLInputElement;
    chkGodZones.addEventListener('change', () => {
      this.state.showZoneLabels = chkGodZones.checked;
      chkTeamZones.checked = chkGodZones.checked;
    });
    this.mustGet('btn-god-reset-cam').addEventListener('click', () => {
      this.sceneRenderer.resetOverheadCamera();
    });

    // Team mode sub-controls
    this.mustGet('ctrl-team').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-team-cam]');
      if (!btn) return;
      const cam = btn.dataset.teamCam as TeamCameraMode;
      this.state.teamCameraMode = cam;
      this.mustGet('ctrl-team')
        .querySelectorAll<HTMLButtonElement>('[data-team-cam]')
        .forEach((b) => b.classList.toggle('active', b.dataset.teamCam === cam));
      this.updateRuntimeBadgeVisibility();
    });
    (this.mustGet('chk-team-rays') as HTMLInputElement).addEventListener('change', (e) => {
      this.state.showTeamRays = (e.target as HTMLInputElement).checked;
    });
    chkTeamZones.addEventListener('change', () => {
      this.state.showZoneLabels = chkTeamZones.checked;
      chkGodZones.checked = chkTeamZones.checked;
    });

    // Multimodal / Human FPS sub-controls
    this.btnHumanToggle.addEventListener('click', () => {
      this.toggleHumanControl(!this.state.humanControlEnabled);
    });
    (this.mustGet('chk-mm-radar') as HTMLInputElement).addEventListener('change', (e) => {
      this.state.hudToggles.showRadar = (e.target as HTMLInputElement).checked;
    });
    (this.mustGet('chk-mm-damage') as HTMLInputElement).addEventListener('change', (e) => {
      this.state.hudToggles.showDamageArc = (e.target as HTMLInputElement).checked;
    });
    (this.mustGet('chk-mm-crosshair') as HTMLInputElement).addEventListener('change', (e) => {
      this.state.hudToggles.showCrosshair = (e.target as HTMLInputElement).checked;
    });
    (this.mustGet('chk-mm-audio') as HTMLInputElement).addEventListener('change', (e) => {
      const enabled = (e.target as HTMLInputElement).checked;
      this.audioEngine.unlock();
      this.audioEngine.setEnabled(enabled);
    });
    (this.mustGet('rng-mm-volume') as HTMLInputElement).addEventListener('input', (e) => {
      this.audioEngine.setVolume(Number.parseFloat((e.target as HTMLInputElement).value));
    });
    this.mustGet('btn-capture-mm').addEventListener('click', () => {
      this.audioEngine.unlock();
      this.lastSensoryObs = this.captureSensoryFrame(320, 180);
      if (this.state.inspectorCollapsed) {
        this.setInspectorCollapsed(false);
      }
      this.refreshInspector(true);
    });

    // Inspector collapse toggle & delegated click/JSON open persistence
    this.btnToggleInspector.addEventListener('click', () => {
      this.setInspectorCollapsed(!this.state.inspectorCollapsed);
    });
    this.inspectorBody.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-select-agent]');
      if (row) {
        const id = Number.parseInt(row.dataset.selectAgent ?? '', 10);
        if (Number.isFinite(id)) this.selectFocalAgent(id);
      }
    });
    this.inspectorBody.addEventListener(
      'toggle',
      (e) => {
        const det = e.target as HTMLDetailsElement;
        if (det && det.classList.contains('json-details')) {
          this.state.jsonExpanded = det.open;
        }
      },
      true,
    );

    // Bottom Transport Controls (work in Singleplayer AND LAN!)
    this.btnPlayPause.addEventListener('click', () => {
      if (this.state.sessionMode === 'lan') {
        const room = this.lanClient.getRoomState();
        if (room && this.lanClient.isConnected()) {
          if (room.status === 'lobby') {
            this.lanClient.startMatch();
          } else {
            this.lanClient.setPaused(!room.paused);
          }
        }
        return;
      }
      this.setPlaying(!this.state.playing);
    });
    this.mustGet('btn-step-tick').addEventListener('click', () => {
      if (this.state.sessionMode === 'lan') {
        if (this.lanClient.isConnected()) {
          this.lanClient.setPaused(true);
          this.lanClient.stepTick(1);
        }
        return;
      }
      this.setPlaying(false);
      this.stepSimulationOnce();
      this.refreshInspector(true);
    });

    const speedGroup = this.mustGet('speed-group');
    speedGroup.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-speed]');
      if (!btn) return;
      const spd = Number.parseFloat(btn.dataset.speed ?? '1');
      if (Number.isFinite(spd) && spd > 0) {
        this.requestTimeScale(spd);
      }
    });

    // Replay Export / Import / Transport (Singleplayer)
    this.btnExportReplay.addEventListener('click', () => {
      this.exportReplayFile();
    });
    const fileInput = this.mustGet('input-import-replay') as HTMLInputElement;
    this.btnImportReplay.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) void this.importReplayFile(file);
    });
    this.mustGet('btn-replay-restart').addEventListener('click', () => {
      this.runtime.restartReplay();
      this.sceneRenderer.clearTransientEffects();
      this.audioEngine.resetHistory();
      this.seenHeadshotDinkKeys.clear();
      this.refreshInspector(true);
    });
    this.mustGet('btn-replay-exit').addEventListener('click', () => {
      this.runtime.exitReplay();
      this.updateReplayUi();
      this.refreshInspector(true);
    });

    // Mouse Sensitivity Sliders (Sub-bar, PointerLock Unlock Banner, and Buy Menu Footer — all synced + persisted!)
    for (const slider of this.sensSliders) {
      slider.addEventListener('input', () => {
        const val = Number.parseFloat(slider.value);
        if (Number.isFinite(val)) {
          this.setMouseSensitivityMult(val);
        }
      });
    }

    // Buy Menu buttons & item clicks
    this.btnOpenBuyMenu.addEventListener('click', () => {
      this.toggleBuyMenu();
    });
    this.mustGet('btn-banner-buy').addEventListener('click', () => {
      this.openBuyMenu();
    });
    this.mustGet('btn-close-buy-menu').addEventListener('click', () => {
      this.closeBuyMenu();
    });
    this.buyOverlay.addEventListener('click', (e) => {
      if (e.target === this.buyOverlay) {
        this.closeBuyMenu();
        return;
      }
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-buy-item]');
      if (!btn || btn.disabled) return;
      const item = btn.dataset.buyItem as BuyItemId | undefined;
      if (item) {
        this.handleBuyItem(item);
      }
    });

    // Global keyboard shortcuts (Tab Scoreboard, B Buy Menu, Commander hotkeys work even during PointerLock FPS!)
    const BUY_DIGIT_MAP: Readonly<Record<string, BuyItemId>> = {
      Digit1: 'ak47',
      Digit2: 'm4a1',
      Digit3: 'awp',
      Digit4: 'smoke',
      Digit5: 'flash',
      Digit6: 'molotov',
      Digit7: 'he',
      Digit8: 'armor',
    };

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Escape' && this.startScreenOpen) {
        this.closeStartScreen();
        return;
      }
      if (e.code === 'Escape' && !this.modelBridgeModal.classList.contains('hidden')) {
        this.modelBridgeModal.classList.add('hidden');
        return;
      }
      if (this.startScreenOpen) return;

      const tag = (e.target as HTMLElement | null)?.tagName;
      const inForm = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';

      // Hold-Tab CS2 Match Scoreboard (works in ALL modes, locked or unlocked!)
      if (e.code === 'Tab' && !inForm) {
        e.preventDefault();
        if (!this.tabScoreboardOpen) {
          this.setTabScoreboardOpen(true);
        }
        return;
      }

      // Press-B Buy Menu Toggle + 1-8 Fast Purchase while open
      if (!inForm && e.code === 'KeyB' && !e.repeat) {
        e.preventDefault();
        if (this.buyMenuOpen) {
          this.closeBuyMenu();
        } else {
          this.openBuyMenu();
        }
        return;
      }

      if (this.buyMenuOpen) {
        if (e.code === 'Escape') {
          e.preventDefault();
          this.closeBuyMenu();
          return;
        }
        const quickItem = BUY_DIGIT_MAP[e.code];
        if (!inForm && quickItem && !e.repeat) {
          e.preventDefault();
          this.handleBuyItem(quickItem);
          return;
        }
        return;
      }

      // Commander Tactical Order Hotkeys (Side-aware F1-F6, Z/X/V/H/N/M)
      if (!inForm && !e.repeat && this.isHumanCommanderActive()) {
        const activeTeam = this.getCurrentHumanTeam() ?? 'T';
        const matched = getCommanderOrderSpecsForTeam(activeTeam).find((s) => s.code === e.code);
        if (matched) {
          e.preventDefault();
          this.issueCommanderOrder({ kind: matched.kind });
          return;
        }
      }

      // In-game Simulation Speed Hotkeys (work even while Pointer-Locked in FPS player mode!)
      if (!inForm && !e.repeat) {
        if (e.code === 'BracketLeft') {
          e.preventDefault();
          this.stepTimeScale(-1);
          return;
        }
        if (e.code === 'BracketRight') {
          e.preventDefault();
          this.stepTimeScale(1);
          return;
        }
        if (e.code === 'Backslash') {
          e.preventDefault();
          this.requestTimeScale(1);
          return;
        }
      }

      if (this.fpsInput.isPointerLocked() || inForm) return;

      if (e.code === 'Space' && !this.isHumanFpsPlaying()) {
        e.preventDefault();
        if (this.state.sessionMode === 'singleplayer') {
          this.setPlaying(!this.state.playing);
        }
      } else if (e.code === 'Period' && this.state.sessionMode === 'singleplayer') {
        e.preventDefault();
        this.setPlaying(false);
        this.stepSimulationOnce();
        this.refreshInspector(true);
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Tab' && this.tabScoreboardOpen) {
        this.setTabScoreboardOpen(false);
      }
    });

    window.addEventListener('blur', () => {
      if (this.tabScoreboardOpen) {
        this.setTabScoreboardOpen(false);
      }
    });
  }

  // ==================== MOUSE SENSITIVITY, B BUY MENU & TAB SCOREBOARD ====================

  private loadSavedMouseSensitivity(): void {
    let saved = 1.0;
    try {
      const raw = window.localStorage.getItem('sandstone_mouse_sens_mult');
      if (raw !== null) {
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed)) {
          saved = parsed;
        }
      }
    } catch {
      // Ignore storage access restrictions
    }
    this.setMouseSensitivityMult(saved, false);
  }

  private setMouseSensitivityMult(mult: number, persist = true): void {
    const clamped = Math.max(0.2, Math.min(3.0, Math.round(mult * 20) / 20));
    this.mouseSensMult = clamped;
    this.fpsInput.setSensitivity(BASE_FPS_SENSITIVITY * clamped);

    const valStr = clamped.toFixed(2);
    for (const s of this.sensSliders) {
      if (s.value !== valStr) s.value = valStr;
    }
    for (const el of this.sensValueEls) {
      el.textContent = `${valStr}×`;
    }

    if (persist) {
      try {
        window.localStorage.setItem('sandstone_mouse_sens_mult', valStr);
      } catch {
        // Ignore storage write errors
      }
    }
  }

  private toggleBuyMenu(): void {
    if (this.buyMenuOpen) {
      this.closeBuyMenu();
    } else {
      this.openBuyMenu();
    }
  }

  private openBuyMenu(): boolean {
    if (!this.isHumanFpsPlaying()) {
      this.showCommanderToast('请先点击 Take Human Control (FPS) 进入第一人称后再按 B 打开商店');
      return false;
    }
    this.buyMenuOpen = true;
    this.fpsInput.setSuspended(true);
    this.buyOverlay.classList.remove('hidden');
    this.updatePointerBanner(false);
    this.refreshBuyMenuUi();
    return true;
  }

  private closeBuyMenu(): void {
    if (!this.buyMenuOpen) return;
    this.buyMenuOpen = false;
    this.buyOverlay.classList.add('hidden');
    this.fpsInput.setSuspended(false);
    this.updatePointerBanner(this.fpsInput.isPointerLocked());
  }

  private getCurrentHumanBuyState(): {
    alive: boolean;
    primaryWeapon: string;
    smokes: number;
    flashes: number;
    molotovs: number;
    hes: number;
    armor: number;
    inBuyWindow: boolean;
    totalUtil: number;
  } | null {
    const godObs =
      this.state.sessionMode === 'lan'
        ? (this.lanRenderGodObs ?? this.runtime.getGodObservation())
        : this.runtime.getGodObservation();
    const teamObs =
      this.state.sessionMode === 'lan'
        ? this.lanTeamObs
        : godObs.world.agents.length > 0
          ? this.runtime.getTeamStructuredObservation(this.state.focalAgentId)
          : null;
    const worldAgent = godObs.world.agents.find((a) => a.id === this.state.focalAgentId);
    if (!teamObs && !worldAgent) return null;

    const alive = teamObs ? teamObs.self.alive : Boolean(worldAgent?.alive);
    const team = teamObs ? teamObs.self.team : (worldAgent?.team ?? 'CT');
    const zoneId = teamObs ? teamObs.self.zoneId : (worldAgent?.zoneId ?? 'MID');
    const primaryWeapon =
      worldAgent?.primaryWeapon ??
      (teamObs?.self.activeWeapon === 'awp' ||
      teamObs?.self.activeWeapon === 'ak47' ||
      teamObs?.self.activeWeapon === 'm4a1'
        ? teamObs.self.activeWeapon
        : team === 'CT'
          ? 'm4a1'
          : 'ak47');
    const smokes = teamObs ? teamObs.self.smokes : (worldAgent?.smokes ?? 0);
    const flashes = teamObs ? teamObs.self.flashes : (worldAgent?.flashes ?? 0);
    const molotovs = teamObs ? teamObs.self.molotovs : (worldAgent?.molotovs ?? 0);
    const hes = teamObs ? teamObs.self.hes : (worldAgent?.hes ?? 0);
    const armor = Math.ceil(teamObs ? teamObs.self.armor : (worldAgent?.armor ?? 0));
    const totalUtil = smokes + flashes + molotovs + hes;
    const roundTimeCfg = this.state.config.roundTimeSeconds || 115;
    const roundElapsed = roundTimeCfg - godObs.world.roundTimeRemaining;
    const ownSpawn = team === 'CT' ? 'CT_SPAWN' : 'T_SPAWN';
    const inBuyWindow =
      godObs.world.mode === 'tdm' || zoneId === ownSpawn || roundElapsed <= 30;

    return {
      alive,
      primaryWeapon,
      smokes,
      flashes,
      molotovs,
      hes,
      armor,
      inBuyWindow,
      totalUtil,
    };
  }

  private refreshBuyMenuUi(): void {
    if (!this.buyMenuOpen) return;
    const st = this.getCurrentHumanBuyState();
    if (!st) return;

    this.buyWindowPill.textContent = !st.alive
      ? 'ELIMINATED · WAIT NEXT ROUND'
      : st.inBuyWindow
        ? 'BUY WINDOW OPEN'
        : 'PRIMARY SWAP ONLY (>30s)';
    this.buyWindowPill.className = !st.alive
      ? 'mini-pill hot'
      : st.inBuyWindow
        ? 'mini-pill good'
        : 'mini-pill warn';
    this.buyUtilCountPill.textContent = `UTIL ${st.totalUtil} / ${UTILITY_MAX_TOTAL}`;

    const setBadge = (id: BuyItemId, text: string): void => {
      const el = this.buyOverlay.querySelector<HTMLElement>(`[data-buy-badge="${id}"]`);
      if (el) el.textContent = text;
    };

    setBadge('ak47', st.primaryWeapon === 'ak47' ? 'EQUIPPED' : '30 / 90');
    setBadge('m4a1', st.primaryWeapon === 'm4a1' ? 'EQUIPPED' : '30 / 90');
    setBadge('awp', st.primaryWeapon === 'awp' ? 'EQUIPPED' : '5 / 30');
    setBadge('smoke', `${st.smokes} / ${UTILITY_MAX_PER_KIND.smoke}`);
    setBadge('flash', `${st.flashes} / ${UTILITY_MAX_PER_KIND.flash}`);
    setBadge('molotov', `${st.molotovs} / ${UTILITY_MAX_PER_KIND.molotov}`);
    setBadge('he', `${st.hes} / ${UTILITY_MAX_PER_KIND.he}`);
    setBadge('armor', `${st.armor} / 100 AP`);

    const utilCounts: Record<UtilityId, number> = {
      smoke: st.smokes,
      flash: st.flashes,
      molotov: st.molotovs,
      he: st.hes,
    };

    this.buyOverlay.querySelectorAll<HTMLButtonElement>('[data-buy-item]').forEach((btn) => {
      const item = btn.dataset.buyItem as BuyItemId | undefined;
      if (!item) return;
      const isPrimary = item === 'ak47' || item === 'm4a1' || item === 'awp';
      btn.classList.toggle('is-equipped', isPrimary && st.primaryWeapon === item);

      let disabled = !st.alive;
      if (!disabled && item === 'armor') {
        disabled = !st.inBuyWindow || st.armor >= 100;
      } else if (!disabled && !isPrimary) {
        const u = item as UtilityId;
        disabled =
          !st.inBuyWindow ||
          st.totalUtil >= UTILITY_MAX_TOTAL ||
          utilCounts[u] >= UTILITY_MAX_PER_KIND[u];
      }
      btn.disabled = disabled;
      btn.classList.toggle('is-maxed', disabled);
    });
  }

  private handleBuyItem(item: BuyItemId): void {
    const st = this.getCurrentHumanBuyState();
    if (!st || !st.alive) {
      this.showCommanderToast('阵亡状态无法购买装备，请等待下回合复活');
      return;
    }

    const isPrimary = item === 'ak47' || item === 'm4a1' || item === 'awp';
    if (!isPrimary && !st.inBuyWindow) {
      this.showCommanderToast('已超出开局 30s 购买窗口（可在出生点或死斗模式随时补给道具与护甲）');
      return;
    }

    this.audioEngine.unlock();
    this.fpsInput.queueBuyItem(item);
    this.audioEngine.playBuySound(isPrimary ? 'weapon' : item === 'armor' ? 'armor' : 'util');

    const labelMap: Record<BuyItemId, string> = {
      ak47: 'AK-47',
      m4a1: 'M4A1-S',
      awp: 'AWP',
      smoke: '烟雾弹 Smoke',
      flash: '闪光弹 Flash',
      molotov: '燃烧弹 Molotov',
      he: '高爆手雷 HE',
      armor: '护甲 Kevlar + Helmet',
    };
    this.showCommanderToast(`🛒 已装备: ${labelMap[item]}`);

    if (isPrimary) {
      this.closeBuyMenu();
    } else {
      window.setTimeout(() => this.refreshBuyMenuUi(), 40);
    }
  }

  private setTabScoreboardOpen(open: boolean): void {
    this.tabScoreboardOpen = open;
    this.tabScoreboardOverlay.classList.toggle('hidden', !open);
    if (open) {
      const godObs =
        this.state.sessionMode === 'lan'
          ? (this.lanRenderGodObs ?? this.runtime.getGodObservation())
          : this.runtime.getGodObservation();
      this.renderTabScoreboard(godObs);
    }
  }

  private renderTabScoreboard(godObs: GodStructuredObservation): void {
    if (!this.tabScoreboardOpen) return;

    const world = godObs.world;
    const isGodView = this.state.accessMode === 'god_structured';
    const ownTeam = this.getCurrentHumanTeam();
    const mapEntry = BUILTIN_MAP_CATALOG.find((m) => m.id === world.mapId);
    this.tabSbMap.textContent = (mapEntry?.name ?? world.mapId).toUpperCase();
    this.tabSbMode.textContent =
      world.mode === 'tdm'
        ? `TEAM DEATHMATCH · ${Math.ceil(world.roundTimeRemaining)}s LEFT`
        : `BOMB DEFUSAL · ROUND ${world.round}`;

    const rows: ScoreboardPlayerEntry[] =
      this.state.sessionMode === 'lan' && this.lanScoreboard && !isGodView
        ? this.lanScoreboard
        : world.agents.map((a) => {
            const canSeeVitals = isGodView || (ownTeam !== null && a.team === ownTeam);
            return {
              id: a.id,
              name: a.name,
              team: a.team,
              alive: a.alive,
              kills: a.kills,
              assists: a.assists ?? 0,
              deaths: a.deaths,
              damageDealt: Math.round(a.damageDealt ?? 0),
              ...(canSeeVitals
                ? { hp: Math.ceil(a.hp), weapon: a.activeWeapon, hasBomb: a.hasBomb }
                : {}),
            };
          });

    const ctRows = rows
      .filter((r) => r.team === 'CT')
      .sort((a, b) => b.kills - a.kills || b.damageDealt - a.damageDealt || b.assists - a.assists || a.id - b.id);
    const tRows = rows
      .filter((r) => r.team === 'T')
      .sort((a, b) => b.kills - a.kills || b.damageDealt - a.damageDealt || b.assists - a.assists || a.id - b.id);

    const ctAlive = ctRows.filter((r) => r.alive).length;
    const tAlive = tRows.filter((r) => r.alive).length;
    this.tabSbScoreCt.textContent = String(world.score.CT);
    this.tabSbScoreT.textContent = String(world.score.T);
    this.tabSbAliveCt.textContent = `${ctAlive} / ${ctRows.length} ALIVE`;
    this.tabSbAliveT.textContent = `${tAlive} / ${tRows.length} ALIVE`;

    const roundsDiv = Math.max(1, world.round);
    const renderTeamTable = (team: Team, list: ScoreboardPlayerEntry[], aliveCount: number): string => {
      const cls = team === 'CT' ? 'ct' : 't';
      const teamTitle = team === 'CT' ? 'COUNTER-TERRORISTS (CT)' : 'TERRORISTS (T)';
      const bodyHtml = list
        .map((r) => {
          const isSelf = r.id === this.state.focalAgentId;
          const rowCls = [
            isSelf ? 'tab-sb-row-self' : '',
            !r.alive ? 'tab-sb-row-dead' : '',
          ]
            .filter(Boolean)
            .join(' ');
          const dotCls = r.alive ? (team === 'CT' ? 'alive-ct' : 'alive-t') : 'dead';
          const adr = Math.round(r.damageDealt / roundsDiv);
          const statusTxt = !r.alive
            ? 'DEAD'
            : r.hp !== undefined
              ? `${r.hp} HP${r.weapon ? ` · ${r.weapon.toUpperCase()}` : ''}`
              : 'ALIVE';
          const tags: string[] = [];
          if (isSelf) tags.push('<span class="tab-sb-tag">YOU</span>');
          if (r.hasBomb) tags.push('<span class="tab-sb-tag c4">C4</span>');
          return `<tr class="${rowCls}">
            <td><span class="tab-sb-name-cell"><span class="tab-sb-dot ${dotCls}"></span>${escapeHtml(r.name)}${tags.join('')}</span></td>
            <td>${escapeHtml(statusTxt)}</td>
            <td class="tab-sb-kills">${r.kills}</td>
            <td class="tab-sb-assists">${r.assists}</td>
            <td>${r.deaths}</td>
            <td class="tab-sb-dmg">${r.damageDealt}</td>
            <td>${adr}</td>
          </tr>`;
        })
        .join('');

      return `<div class="tab-sb-team-block ${cls}">
        <div class="tab-sb-team-bar">
          <span>${teamTitle}</span>
          <span>${aliveCount} / ${list.length} ALIVE</span>
        </div>
        <table class="tab-sb-table">
          <thead>
            <tr>
              <th>玩家 PLAYER</th>
              <th>状态 STATUS</th>
              <th>杀敌 K</th>
              <th>助攻 A</th>
              <th>死亡 D</th>
              <th>总伤害 DMG</th>
              <th>场均 ADR</th>
            </tr>
          </thead>
          <tbody>${bodyHtml}</tbody>
        </table>
      </div>`;
    };

    this.tabSbBody.innerHTML =
      renderTeamTable('CT', ctRows, ctAlive) + renderTeamTable('T', tRows, tAlive);
  }

  // ==================== SESSION MODE & LAN HANDLERS ====================

  private setSessionMode(mode: SessionMode): void {
    if (this.state.sessionMode === mode) return;
    this.state.sessionMode = mode;

    if (mode === 'lan') {
      if (this.state.humanControlEnabled) {
        this.toggleHumanControl(false);
      }
      this.state.lanLobbyOpen = true;
      this.lanClient.disconnect();
      this.lanRenderGodObs = null;
      this.lanTeamObs = null;
      this.lanTeamSnapshots = null;
      this.lanOwnTeamSnapshot = null;
      this.lanIglOrder = null;
      this.lanActiveCommander = null;
      this.lanAliveCounts = null;
      this.lanScoreboard = null;
      this.closeBuyMenu();
      this.lastObservedRoundForTheme = null;
      this.resetLanRosterPlaceholder();
    } else {
      this.lanClient.disconnect();
      this.fpsInput.setActive(false);
      this.lastObservedRoundForTheme = null;
      const localMapDef = this.runtime.getMapDefinition();
      this.ensureMapOption(localMapDef.id, localMapDef.name);
      this.mapSelect.value = localMapDef.id;
      this.state.config = { ...this.runtime.getConfig() };
      this.sceneRenderer.loadMap(localMapDef);
      this.sceneRenderer.clearTransientEffects();
      this.audioEngine.resetHistory();
      this.lastRosterSignature = '';
      this.syncAgentRoster();
    }

    this.applySessionModeUi();
    this.updateMapSelectAvailability();
    this.updateRuntimeBadge();
    this.updateCommanderAndIglUi();
    this.refreshInspector(true);
    this.syncResize();
  }

  private applySessionModeUi(): void {
    const isLan = this.state.sessionMode === 'lan';
    this.mustGet('session-mode-switcher')
      .querySelectorAll<HTMLButtonElement>('[data-session]')
      .forEach((btn) => btn.classList.toggle('active', btn.dataset.session === this.state.sessionMode));

    this.lanSubbarCluster.classList.toggle('hidden', !isLan);
    this.lanLobbyPanel.classList.toggle('hidden', !isLan || !this.state.lanLobbyOpen);
    this.humanRoleCluster.classList.toggle('hidden', isLan);
    this.focalFieldWrap.classList.toggle('hidden', isLan && this.state.accessMode !== 'god_structured');
    this.btnExportReplay.classList.toggle('hidden', isLan);
    this.btnImportReplay.classList.toggle('hidden', isLan);
    this.updateMapSelectAvailability();
    this.updatePointerBanner(this.fpsInput.isPointerLocked());
  }

  private setLanLobbyOpen(open: boolean): void {
    this.state.lanLobbyOpen = open;
    this.lanLobbyPanel.classList.toggle('hidden', this.state.sessionMode !== 'lan' || !open);
    this.syncResize();
  }

  private handleLanStatusChange(status: LanConnectionStatus, detail?: string): void {
    const connected = status === 'connected';
    this.btnLanConnect.disabled = status === 'connecting';
    this.btnLanDisconnect.disabled = !connected && status !== 'connecting';
    this.btnLanApplySeat.disabled = !connected;
    this.btnLanStart.disabled = !connected;
    this.btnLanReset.disabled = !connected;

    if (status === 'connected') {
      this.lanStatusPill.textContent = 'LAN: Connected';
      this.lanStatusPill.className = 'lan-status-pill status-on';
      this.lanPanelStatus.textContent = 'CONNECTED';
      this.lanPanelStatus.className = 'mini-pill good';
    } else if (status === 'connecting') {
      this.lanStatusPill.textContent = 'LAN: Connecting...';
      this.lanStatusPill.className = 'lan-status-pill status-connecting';
      this.lanPanelStatus.textContent = 'CONNECTING';
      this.lanPanelStatus.className = 'mini-pill warn';
    } else if (status === 'error') {
      this.lanStatusPill.textContent = 'LAN: Error';
      this.lanStatusPill.className = 'lan-status-pill status-err';
      this.lanPanelStatus.textContent = 'ERROR';
      this.lanPanelStatus.className = 'mini-pill hot';
      if (detail) {
        this.lanErrorBox.textContent = detail;
        this.lanErrorBox.classList.remove('hidden');
      }
    } else {
      this.lanStatusPill.textContent = 'LAN: Disconnected';
      this.lanStatusPill.className = 'lan-status-pill status-off';
      this.lanPanelStatus.textContent = 'DISCONNECTED';
      this.lanPanelStatus.className = 'mini-pill';
      this.lanPingPill.classList.add('hidden');
      this.lanUrlsBox.classList.add('hidden');
      this.lanRoomStatusPill.textContent = 'OFFLINE';
      this.lanRoomStatusPill.className = 'mini-pill';
      this.lanRenderGodObs = null;
      this.lanTeamObs = null;
      this.lanTeamSnapshots = null;
      this.lanOwnTeamSnapshot = null;
      this.lanIglOrder = null;
      this.lanActiveCommander = null;
      this.lanAliveCounts = null;
      this.lanScoreboard = null;
      this.closeBuyMenu();
      this.resetLanRosterPlaceholder();
      if (this.state.sessionMode === 'lan') {
        this.fpsInput.setActive(false);
        this.refreshInspector(true);
      }
    }

    this.updateMapSelectAvailability();
    this.updateRuntimeBadge();
    this.updateCommanderAndIglUi();
  }

  private resetLanRosterPlaceholder(): void {
    this.lanRosterBody.innerHTML =
      '<div class="reason-box">未连接 — 点击上方 <b>Connect &amp; Join</b> 加入房间（本地启动命令：<code>npm run start --workspace=apps/lan-server</code>）。</div>';
  }

  private handleLanRoomState(
    room: LanRoomState,
    selfPlayer: LanPlayerSummary | null,
    lanUrls: string[],
  ): void {
    this.lanRoomStatusPill.textContent = `${room.status.toUpperCase()}${room.paused ? ' · PAUSED' : ''}`;
    this.lanRoomStatusPill.className =
      room.status === 'live' ? 'mini-pill good' : room.status === 'lobby' ? 'mini-pill warn' : 'mini-pill';

    if (lanUrls.length > 0) {
      this.lanUrlsBox.innerHTML = `<b>Share LAN URL:</b> ${lanUrls.map((u) => escapeHtml(u)).join(' · ')}`;
      this.lanUrlsBox.classList.remove('hidden');
    }

    // Sync top config bar to authoritative room config
    this.ensureMapOption(room.config.mapId);
    this.mapSelect.value = room.config.mapId;
    (this.mustGet('cfg-game-mode') as HTMLSelectElement).value = room.config.mode;
    (this.mustGet('cfg-team-size') as HTMLSelectElement).value = String(room.config.teamSize);
    (this.mustGet('cfg-ct-preset') as HTMLSelectElement).value = room.config.ctPreset;
    (this.mustGet('cfg-t-preset') as HTMLSelectElement).value = room.config.tPreset;
    (this.mustGet('cfg-seed') as HTMLInputElement).value = String(room.config.seed);
    this.setTimeScale(room.config.timeScale);

    this.btnPlayPause.textContent =
      room.status === 'lobby' ? '▶ Start' : room.paused ? '▶ Resume' : '⏸ Pause';

    if (selfPlayer) {
      this.state.humanRole = selfPlayer.humanRole;
      this.humanRoleSelect.value = selfPlayer.humanRole;
      this.lanRoleSelect.value = selfPlayer.humanRole;
      this.lanTeamSelect.value = selfPlayer.team;
      this.lanAccessSelect.value = selfPlayer.accessMode;
      if (selfPlayer.seatIndex !== null) {
        this.lanSeatSelect.value = String(selfPlayer.seatIndex);
      }
      if (selfPlayer.agentId !== null) {
        this.state.focalAgentId = selfPlayer.agentId;
      }
      if (selfPlayer.accessMode !== this.state.accessMode) {
        this.state.accessMode = selfPlayer.accessMode;
        this.applyAccessModeUi();
      }

      const playingFps =
        this.state.sessionMode === 'lan' &&
        room.status === 'live' &&
        !room.paused &&
        selfPlayer.team !== 'SPECTATOR' &&
        selfPlayer.agentId !== null &&
        (selfPlayer.accessMode === 'multimodal_nonintrusive' ||
          (selfPlayer.accessMode === 'team_structured' && this.state.teamCameraMode === 'pov'));
      this.fpsInput.setActive(playingFps);
      if (selfPlayer.team === 'CT' || selfPlayer.team === 'T') {
        this.lanActiveCommander = room.activeCommanders[selfPlayer.team];
      } else {
        this.lanActiveCommander = null;
      }
    }

    this.renderLanRoster(room);
    this.applySessionModeUi();
    this.updateMapSelectAvailability();
    this.updateRuntimeBadge();
    this.updateCommanderAndIglUi();
  }

  private renderLanRoster(room: LanRoomState): void {
    const selfId = this.lanClient.getClientId();
    const renderTeamRows = (team: Team): string => {
      const seats = room.seats[team];
      const txtCls = team === 'CT' ? 'ct-text' : 't-text';
      return seats
        .map((s) => {
          const isMe = s.clientId !== null && s.clientId === selfId;
          const isHuman = s.occupantKind === 'human';
          const badge = isHuman
            ? `<span class="mini-pill ${isMe ? 'good' : 'tac'}">${isMe ? 'YOU' : 'HUMAN'}</span>`
            : '<span class="mini-pill">BOT</span>';
          const roleTxt = isHuman
            ? s.humanRole === 'commander'
              ? '🎙️ IGL'
              : '📋 MEM'
            : s.aiPreset;
          const clickable = !isHuman ? `class="clickable" data-join-team="${team}" data-join-seat="${s.seatIndex}" title="Click to take this seat"` : '';
          return `<tr ${clickable}>
            <td class="${txtCls}">${team}#${s.seatIndex + 1}</td>
            <td>${badge}</td>
            <td>${escapeHtml(s.playerName)}</td>
            <td>${escapeHtml(roleTxt)}</td>
          </tr>`;
        })
        .join('');
    };

    const specs = room.players.filter((p) => p.team === 'SPECTATOR');
    const specHtml =
      specs.length > 0
        ? `<div class="ins-sublabel">Spectators (${specs.length})</div>
           <div class="pill-row">${specs.map((p) => `<span class="mini-pill">${escapeHtml(p.playerName)}</span>`).join('')}</div>`
        : '';

    this.lanRosterBody.innerHTML = `
      <table class="mini-table">
        <thead><tr><th>Seat</th><th>Type</th><th>Name</th><th>Role</th></tr></thead>
        <tbody>
          ${renderTeamRows('CT')}
          ${renderTeamRows('T')}
        </tbody>
      </table>
      ${specHtml}
      <div class="hint-text">Tip: Click any BOT row to claim that seat.</div>
    `;
  }

  private handleLanTickFrame(frame: TickFrameMessage): void {
    if (this.state.sessionMode !== 'lan') return;

    const mapMeta = this.lanClient.getMapMetadata() ?? this.runtime.getGodObservation().mapMeta;
    if (frame.godObs) {
      this.lanRenderGodObs = frame.godObs;
      this.lanAliveCounts = null;
      this.lanScoreboard = null;
    } else if (frame.visualSnapshot) {
      this.lanRenderGodObs = fairVisualSnapshotToRenderGodObs(
        frame.visualSnapshot,
        mapMeta,
        frame.teamObs?.self.scopeLevel,
      );
      this.lanAliveCounts = frame.visualSnapshot.aliveCounts ?? null;
      this.lanScoreboard = frame.visualSnapshot.scoreboard ?? null;
    }

    this.lanTeamObs = frame.teamObs ?? null;
    this.lanTeamSnapshots = frame.teamSnapshots ?? null;
    this.lanOwnTeamSnapshot = frame.ownTeamSnapshot ?? null;
    this.lanIglOrder = frame.iglOrderForHuman ?? null;
    this.lanActiveCommander = frame.activeCommanderOrder ?? null;
    this.lanSpectatingAgentId = frame.spectatingAgentId ?? null;
    this.lanSelfAlive = frame.selfAlive ?? (frame.teamObs?.self.alive ?? true);

    if (frame.controlledAgentId !== null) {
      this.state.focalAgentId = frame.controlledAgentId;
    }
    if (frame.accessMode !== this.state.accessMode) {
      this.state.accessMode = frame.accessMode;
      this.applyAccessModeUi();
    }
    if (frame.humanRole !== this.state.humanRole) {
      this.state.humanRole = frame.humanRole;
      this.humanRoleSelect.value = frame.humanRole;
      this.lanRoleSelect.value = frame.humanRole;
    }

    // Play authoritative server spatial audio stimuli in multimodal mode
    if (this.state.accessMode === 'multimodal_nonintrusive' && frame.audioStimuli.length > 0) {
      this.audioEngine.playStimuli(frame.audioStimuli);
    }

    // Ensure FPS input stays active while live in a playing seat
    const selfPlayer = this.lanClient.getSelfPlayer();
    const shouldFps =
      !frame.paused &&
      selfPlayer !== null &&
      selfPlayer.team !== 'SPECTATOR' &&
      frame.controlledAgentId !== null &&
      (frame.accessMode === 'multimodal_nonintrusive' ||
        (frame.accessMode === 'team_structured' && this.state.teamCameraMode === 'pov'));
    if (this.fpsInput.isActive() !== shouldFps) {
      this.fpsInput.setActive(shouldFps);
      this.updatePointerBanner(this.fpsInput.isPointerLocked());
    }
  }

  // ==================== COMMANDER & SQUAD MEMBER ROLE ====================

  private setHumanRole(role: HumanRole): void {
    this.state.humanRole = role;
    this.humanRoleSelect.value = role;
    this.lanRoleSelect.value = role;
    if (this.state.sessionMode === 'lan' && this.lanClient.isConnected()) {
      this.lanClient.setHumanRole(role);
    }
    this.updateCommanderAndIglUi();
  }

  private isHumanFpsPlaying(): boolean {
    if (this.state.sessionMode === 'lan') {
      const self = this.lanClient.getSelfPlayer();
      const room = this.lanClient.getRoomState();
      return (
        this.lanClient.isConnected() &&
        room !== null &&
        room.status === 'live' &&
        self !== null &&
        self.team !== 'SPECTATOR' &&
        self.agentId !== null
      );
    }
    return this.state.humanControlEnabled;
  }

  private isHumanCommanderActive(): boolean {
    if (this.state.humanRole !== 'commander') return false;
    if (this.state.sessionMode === 'lan') {
      const self = this.lanClient.getSelfPlayer();
      return this.lanClient.isConnected() && self !== null && self.team !== 'SPECTATOR';
    }
    return this.state.humanControlEnabled;
  }

  private isHumanMemberActive(): boolean {
    if (this.state.humanRole !== 'member') return false;
    if (this.state.sessionMode === 'lan') {
      const self = this.lanClient.getSelfPlayer();
      return this.lanClient.isConnected() && self !== null && self.team !== 'SPECTATOR';
    }
    return this.state.humanControlEnabled;
  }

  private getCurrentHumanTeam(): Team | null {
    if (this.state.sessionMode === 'lan') {
      const self = this.lanClient.getSelfPlayer();
      if (self && (self.team === 'CT' || self.team === 'T')) return self.team;
      return null;
    }
    const ag = this.runtime
      .getGodObservation()
      .world.agents.find((a) => a.id === this.state.focalAgentId);
    return ag ? ag.team : null;
  }

  private getActiveCommanderOverrideForHuman(): ActiveCommanderOverride | null {
    if (this.state.sessionMode === 'lan') {
      const team = this.getCurrentHumanTeam();
      if (!team) return null;
      return this.lanActiveCommander ?? this.lanClient.getActiveCommanderForTeam(team);
    }
    const team = this.getCurrentHumanTeam();
    return team ? this.runtime.getActiveCommanderOverride(team) : null;
  }

  private getCurrentIglOrderForHuman(): IglOrderForHuman | null {
    if (!this.isHumanMemberActive()) return null;
    if (this.state.sessionMode === 'lan') {
      return this.lanIglOrder;
    }
    return this.runtime.getIglOrderForHuman(this.state.focalAgentId);
  }

  private issueCommanderOrder(order: HumanCommanderOrder): void {
    if (!this.isHumanCommanderActive()) return;

    if (this.state.sessionMode === 'lan') {
      this.lanClient.sendCommanderOrder(order);
      return;
    }

    const team = this.getCurrentHumanTeam();
    if (!team) return;
    const res = this.runtime.issueHumanCommanderOrder(team, order, this.state.focalAgentId, 'You');
    this.showCommanderToast(res.summary);
    this.updateCommanderAndIglUi();
    this.refreshInspector(true);
  }

  private showCommanderToast(message: string): void {
    this.commanderToast.textContent = message;
    this.commanderToast.classList.remove('hidden');
    if (this.toastTimerId !== null) {
      window.clearTimeout(this.toastTimerId);
    }
    this.toastTimerId = window.setTimeout(() => {
      this.commanderToast.classList.add('hidden');
      this.toastTimerId = null;
    }, 3600);
  }

  private updateCommanderAndIglUi(): void {
    const showCmd = this.isHumanCommanderActive();
    this.commanderBar.classList.toggle('hidden', !showCmd);
    this.pointerBanner.classList.toggle('with-commander', showCmd);

    if (showCmd) {
      const team = this.getCurrentHumanTeam() ?? 'T';
      if (team !== this.lastCommanderPlaybookTeam) {
        this.renderCommanderBarButtons(team);
      }
      const active = this.getActiveCommanderOverrideForHuman();
      const activeKind = active ? active.order.kind : 'auto_igl';
      this.commanderActivePill.textContent = active
        ? getOrderZhLabel(active.order.kind, team)
        : 'AI AUTO IGL';
      this.commanderActivePill.className = active ? 'mini-pill warn' : 'mini-pill';
      this.commanderBtnGrid
        .querySelectorAll<HTMLButtonElement>('[data-cmd-kind]')
        .forEach((btn) => btn.classList.toggle('active-order', btn.dataset.cmdKind === activeKind));
    }

    const order = this.getCurrentIglOrderForHuman();
    if (!order) {
      this.iglOrderHud.classList.add('hidden');
      this.lastIglHudSignature = '';
      return;
    }

    const sig = `${order.source}:${order.commanderName ?? ''}:${order.role}:${order.targetZone}:${order.taskLabel}:${order.tacticalDirective ?? ''}:${order.reservedUtility ?? ''}:${order.dropUtilityKind ?? ''}:${order.dropToAgentId ?? ''}`;
    this.iglOrderHud.classList.remove('hidden');
    if (sig === this.lastIglHudSignature) return;
    this.lastIglHudSignature = sig;

    const srcTitle =
      order.source === 'human_commander'
        ? `🎙️ 人类指挥官指令 · ${escapeHtml(order.commanderName ?? 'IGL')}`
        : '📋 AI 指挥官指令';

    const tags: string[] = [];
    if (order.tacticalDirective) {
      tags.push(`<span class="mini-pill tac">战术: ${escapeHtml(order.tacticalDirective)}</span>`);
    }
    if (order.reservedUtility) {
      tags.push(`<span class="mini-pill good">建议预留: ${shortUtilityTag(order.reservedUtility)}</span>`);
    }
    if (order.dropUtilityKind) {
      tags.push(
        `<span class="mini-pill warn">建议丢 ${shortUtilityTag(order.dropUtilityKind)}${order.dropToAgentId !== undefined ? ` → #${order.dropToAgentId}` : ''} [G]</span>`,
      );
    }

    this.iglOrderHud.innerHTML = `
      <div class="igl-order-head">
        <span class="igl-order-src">${srcTitle}</span>
        <span class="mini-pill warn">${escapeHtml(order.role.toUpperCase())}</span>
      </div>
      <div class="igl-order-main">推进 ${escapeHtml(order.targetZone)} · ${escapeHtml(order.taskLabel)}</div>
      ${tags.length > 0 ? `<div class="igl-order-tags">${tags.join('')}</div>` : ''}
      <div class="igl-order-foot">建议参考 · 可自由决定是否执行 (Advisory Only)</div>
    `;
  }

  // ==================== ACCESS MODE & SINGLEPLAYER CONTROLS ====================

  private setAccessMode(mode: ObservationAccessMode): void {
    if (this.state.accessMode === mode) return;
    this.state.accessMode = mode;

    // Leaving multimodal disables local singleplayer FPS PointerLock cleanly
    if (
      this.state.sessionMode === 'singleplayer' &&
      mode !== 'multimodal_nonintrusive' &&
      this.state.humanControlEnabled
    ) {
      this.toggleHumanControl(false);
    }
    if (mode !== 'multimodal_nonintrusive') {
      this.audioEngine.updateFlashTinnitus(0);
    } else {
      this.audioEngine.unlock();
    }

    this.applyAccessModeUi();
    this.applySessionModeUi();
    this.refreshInspector(true);
  }

  private applyAccessModeUi(): void {
    const mode = this.state.accessMode;
    this.mustGet('access-mode-switcher')
      .querySelectorAll<HTMLButtonElement>('[data-access]')
      .forEach((btn) => btn.classList.toggle('active', btn.dataset.access === mode));

    this.mustGet('ctrl-god').classList.toggle('hidden', mode !== 'god_structured');
    this.mustGet('ctrl-team').classList.toggle('hidden', mode !== 'team_structured');
    this.mustGet('ctrl-mm').classList.toggle('hidden', mode !== 'multimodal_nonintrusive');

    if (mode === 'god_structured') {
      this.inspectorTitle.textContent = 'God Structured Inspector';
      this.inspectorTag.textContent = 'OMNISCIENT';
      this.inspectorTag.className = 'inspector-tag tag-god';
    } else if (mode === 'team_structured') {
      this.inspectorTitle.textContent = 'Team Structured Inspector';
      this.inspectorTag.textContent = 'FAIR TEAM OBS';
      this.inspectorTag.className = 'inspector-tag tag-team';
    } else {
      this.inspectorTitle.textContent = 'Sensory Contract Proof';
      this.inspectorTag.textContent = 'RGB + AUDIO ONLY';
      this.inspectorTag.className = 'inspector-tag tag-mm';
    }

    this.updateRuntimeBadgeVisibility();
    this.updatePointerBanner(this.fpsInput.isPointerLocked());
  }

  private updateRuntimeBadgeVisibility(): void {
    const isFirstPersonHud =
      this.state.accessMode === 'multimodal_nonintrusive' ||
      (this.state.accessMode === 'team_structured' && this.state.teamCameraMode === 'pov');
    this.runtimeBadge.classList.toggle('hidden', isFirstPersonHud);
  }

  private toggleHumanControl(enable: boolean): void {
    if (this.state.sessionMode === 'lan') return;
    this.state.humanControlEnabled = enable;
    this.deathSpectateAgentId = null;
    this.deathSpectateSinceMs = null;
    if (enable) {
      if (this.state.accessMode !== 'multimodal_nonintrusive') {
        this.setAccessMode('multimodal_nonintrusive');
      }
      if (this.runtime.isReplayMode()) {
        this.runtime.exitReplay();
        this.updateReplayUi();
      }
      this.setPlaying(true);
      this.runtime.setHumanControlledAgent(this.state.focalAgentId);
      this.fpsInput.setActive(true);
      this.audioEngine.unlock();
      this.fpsInput.requestPointerLock();
    } else {
      this.closeBuyMenu();
      this.runtime.setHumanControlledAgent(null);
      this.fpsInput.setActive(false);
    }

    this.btnHumanToggle.classList.toggle('active-human', enable);
    this.btnHumanToggle.textContent = enable ? 'Release Human Control' : 'Take Human Control (FPS)';
    this.btnOpenBuyMenu.classList.toggle('hidden', !enable);
    this.updateCommanderAndIglUi();
    this.updatePointerBanner(this.fpsInput.isPointerLocked());
  }

  private updatePointerBanner(locked: boolean): void {
    const show =
      !this.buyMenuOpen &&
      !this.fpsInput.isSpectateMode() &&
      this.isHumanFpsPlaying() &&
      (this.state.accessMode === 'multimodal_nonintrusive' ||
        (this.state.accessMode === 'team_structured' && this.state.teamCameraMode === 'pov')) &&
      !locked;
    this.pointerBanner.classList.toggle('hidden', !show);
  }

  private setInspectorCollapsed(collapsed: boolean): void {
    this.state.inspectorCollapsed = collapsed;
    this.inspectorPanel.classList.toggle('collapsed', collapsed);
    this.btnToggleInspector.textContent = collapsed ? '◂ Inspector' : 'Inspector ▸';
  }

  private setPlaying(playing: boolean): void {
    this.state.playing = playing;
    this.btnPlayPause.textContent = playing ? '⏸ Pause' : '▶ Play';
  }

  private requestTimeScale(scale: number): void {
    const clamped = Math.max(0.1, Math.min(8, scale));
    if (this.state.sessionMode === 'lan' && this.lanClient.isConnected()) {
      this.lanClient.setTimeScale(clamped);
    }
    this.setTimeScale(clamped);
  }

  private stepTimeScale(direction: -1 | 1): void {
    const cur = this.state.timeScale;
    let nearestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < SPEED_STEPS.length; i++) {
      const dist = Math.abs(SPEED_STEPS[i] - cur);
      if (dist < bestDist) {
        bestDist = dist;
        nearestIdx = i;
      }
    }
    const nextIdx = Math.max(0, Math.min(SPEED_STEPS.length - 1, nearestIdx + direction));
    this.requestTimeScale(SPEED_STEPS[nextIdx]);
  }

  private setTimeScale(scale: number): void {
    this.state.timeScale = scale;
    this.mustGet('speed-group')
      .querySelectorAll<HTMLButtonElement>('[data-speed]')
      .forEach((b) =>
        b.classList.toggle('active', Math.abs(Number.parseFloat(b.dataset.speed ?? '0') - scale) < 1e-4),
      );
  }

  private selectFocalAgent(agentId: number): void {
    this.state.focalAgentId = agentId;
    this.deathSpectateAgentId = null;
    this.deathSpectateSinceMs = null;
    if (this.focalSelect.value !== String(agentId)) {
      this.focalSelect.value = String(agentId);
    }
    if (this.state.sessionMode === 'singleplayer' && this.state.humanControlEnabled) {
      this.runtime.setHumanControlledAgent(agentId);
    }
    this.updateCommanderAndIglUi();
    this.refreshInspector(true);
  }

  /**
   * Cycles between alive same-team teammates when the human player is dead in FPS mode
   * (CS2 LMB / Space -> next teammate, RMB -> previous teammate).
   */
  private cycleDeathSpectate(direction: 1 | -1): void {
    if (this.state.sessionMode === 'lan') {
      if (this.lanClient.isConnected() && !this.lanSelfAlive) {
        this.lanClient.cycleSpectateTeammate(direction);
      }
      return;
    }

    if (!this.state.humanControlEnabled) return;
    const godObs = this.runtime.getGodObservation();
    const ownAgent = godObs.world.agents.find((a) => a.id === this.state.focalAgentId);
    if (!ownAgent || ownAgent.alive) {
      this.deathSpectateAgentId = null;
      this.deathSpectateSinceMs = null;
      return;
    }

    const aliveMates = godObs.world.agents
      .filter((a) => a.team === ownAgent.team && a.alive && a.id !== ownAgent.id)
      .sort((a, b) => a.id - b.id);
    if (aliveMates.length === 0) {
      this.deathSpectateAgentId = null;
      return;
    }

    // Manual click bypasses remaining death-cam delay immediately
    this.deathSpectateSinceMs = 0;
    const curIdx = aliveMates.findIndex((m) => m.id === this.deathSpectateAgentId);
    const nextIdx =
      curIdx < 0
        ? direction > 0
          ? 0
          : aliveMates.length - 1
        : (curIdx + direction + aliveMates.length) % aliveMates.length;
    this.deathSpectateAgentId = aliveMates[nextIdx]!.id;
  }

  /**
   * Resolves the active first-person view target for CS2-style teammate death-spectating.
   * Keeps `this.state.focalAgentId` pinned to the player's own seat so Commander orders,
   * Tab scoreboard self-highlight, and next-round respawn remain 100% intact.
   */
  private resolveDeathSpectateView(
    godObs: GodStructuredObservation,
    baseTeamObs: TeamStructuredObservation | null,
    nowMs: number,
  ): {
    viewFocalId: number;
    viewTeamObs: TeamStructuredObservation | null;
    spectatorBanner: HudSpectatorBanner | null;
    selfDeadInPlayerMode: boolean;
  } {
    const isPlayerFps = this.isHumanFpsPlaying();

    // 1. LAN Multiplayer: server already switches visualSnapshot/teamObs fairly to an alive teammate
    if (this.state.sessionMode === 'lan') {
      if (!isPlayerFps || this.lanSelfAlive) {
        return {
          viewFocalId: this.state.focalAgentId,
          viewTeamObs: baseTeamObs,
          spectatorBanner: null,
          selfDeadInPlayerMode: false,
        };
      }

      const selfEntry = this.lanScoreboard?.find((r) => r.id === this.state.focalAgentId);
      const selfTeam: Team = selfEntry?.team ?? baseTeamObs?.self.team ?? 'CT';
      const selfName = selfEntry?.name ?? `AGENT-${this.state.focalAgentId}`;
      const aliveMates = (this.lanScoreboard ?? [])
        .filter((r) => r.team === selfTeam && r.alive && r.id !== this.state.focalAgentId)
        .sort((a, b) => a.id - b.id);
      const viewFocalId = this.lanSpectatingAgentId ?? this.state.focalAgentId;
      const isObservingMate = this.lanSpectatingAgentId !== null && baseTeamObs !== null;
      const targetIdx = isObservingMate
        ? Math.max(0, aliveMates.findIndex((m) => m.id === this.lanSpectatingAgentId)) + 1
        : 0;

      return {
        viewFocalId,
        viewTeamObs: baseTeamObs,
        selfDeadInPlayerMode: true,
        spectatorBanner: {
          selfDead: true,
          selfName,
          targetName: isObservingMate ? baseTeamObs.self.name : null,
          targetTeam: selfTeam,
          targetHp: isObservingMate ? baseTeamObs.self.hp : 0,
          targetIndex: targetIdx,
          aliveTeammates: aliveMates.length,
        },
      };
    }

    // 2. Singleplayer Player Mode: auto-switch to alive teammate 1P POV after 0.85s death beat
    const ownAgent = godObs.world.agents.find((a) => a.id === this.state.focalAgentId);
    if (!isPlayerFps || !ownAgent || ownAgent.alive) {
      this.deathSpectateAgentId = null;
      this.deathSpectateSinceMs = null;
      return {
        viewFocalId: this.state.focalAgentId,
        viewTeamObs: baseTeamObs,
        spectatorBanner: null,
        selfDeadInPlayerMode: false,
      };
    }

    if (this.buyMenuOpen) {
      this.closeBuyMenu();
    }
    if (this.deathSpectateSinceMs === null) {
      this.deathSpectateSinceMs = nowMs;
    }

    const aliveMates = godObs.world.agents
      .filter((a) => a.team === ownAgent.team && a.alive && a.id !== ownAgent.id)
      .sort((a, b) => a.id - b.id);

    if (aliveMates.length === 0) {
      this.deathSpectateAgentId = null;
    } else {
      const currentValid =
        this.deathSpectateAgentId !== null &&
        aliveMates.some((m) => m.id === this.deathSpectateAgentId);
      if (!currentValid) {
        const hadPrevTarget = this.deathSpectateAgentId !== null;
        if (hadPrevTarget || nowMs - this.deathSpectateSinceMs >= 850) {
          this.deathSpectateAgentId = aliveMates[0]!.id;
        }
      }
    }

    const activeMateId = this.deathSpectateAgentId;
    const viewFocalId = activeMateId !== null ? activeMateId : this.state.focalAgentId;
    const viewTeamObs =
      activeMateId !== null ? this.runtime.getTeamStructuredObservation(activeMateId) : baseTeamObs;
    const activeMate =
      activeMateId !== null ? aliveMates.find((m) => m.id === activeMateId) ?? null : null;
    const targetIdx =
      activeMateId !== null ? Math.max(0, aliveMates.findIndex((m) => m.id === activeMateId)) + 1 : 0;

    return {
      viewFocalId,
      viewTeamObs,
      selfDeadInPlayerMode: true,
      spectatorBanner: {
        selfDead: true,
        selfName: ownAgent.name,
        targetName: activeMate ? activeMate.name : null,
        targetTeam: ownAgent.team,
        targetHp: activeMate ? activeMate.hp : 0,
        targetIndex: targetIdx,
        aliveTeammates: aliveMates.length,
      },
    };
  }

  private triggerHeadshotDinkAudio(
    godObs: GodStructuredObservation,
    teamObs: TeamStructuredObservation | null,
  ): void {
    const tracers = godObs.world.recentTracers;
    if (!tracers || tracers.length === 0) return;

    const focalId = teamObs ? teamObs.self.id : this.state.focalAgentId;
    const listenerPos = teamObs
      ? teamObs.self.pos
      : godObs.world.agents.find((a) => a.id === focalId)?.pos ?? null;

    for (const tr of tracers) {
      if (!tr.headshot || tr.hitAgentId === null) continue;
      const key = `${tr.tick}:${tr.shooterId}:${tr.hitAgentId}:${tr.to.x.toFixed(1)}:${tr.to.z.toFixed(1)}`;
      if (this.seenHeadshotDinkKeys.has(key)) continue;
      this.seenHeadshotDinkKeys.add(key);
      if (this.seenHeadshotDinkKeys.size > 160) {
        const oldest = this.seenHeadshotDinkKeys.values().next().value;
        if (oldest) this.seenHeadshotDinkKeys.delete(oldest);
      }

      if (tr.shooterId === focalId) {
        this.audioEngine.playHeadshotDink(tr.to, 'attacker');
      } else if (tr.hitAgentId === focalId) {
        this.audioEngine.playHeadshotDink(tr.to, 'victim');
      } else if (listenerPos) {
        // Strictly bounded 26m audible spatial range — zero audio wallhack in fair modes!
        const dist = Math.hypot(
          tr.to.x - listenerPos.x,
          tr.to.y - listenerPos.y,
          tr.to.z - listenerPos.z,
        );
        if (dist <= 26) {
          this.audioEngine.playHeadshotDink(tr.to, 'nearby');
        }
      }
    }
  }

  private resetSimulation(): void {
    const humanId = this.state.humanControlEnabled ? this.state.focalAgentId : null;
    this.runtime.reset(this.state.config, this.state.ctPreset, this.state.tPreset, humanId);
    const activeMapDef = this.runtime.getMapDefinition();
    this.state.config = { ...this.runtime.getConfig() };
    this.ensureMapOption(activeMapDef.id, activeMapDef.name);
    this.mapSelect.value = activeMapDef.id;
    this.sceneRenderer.loadMap(activeMapDef);
    this.sceneRenderer.clearTransientEffects();
    this.audioEngine.resetHistory();
    this.seenHeadshotDinkKeys.clear();
    this.accumulator = 0;
    this.lastRosterSignature = '';
    this.lastObservedRoundForTheme = null;
    this.syncAgentRoster();
    this.updateReplayUi();
    this.updateRuntimeBadge();
    this.updateCommanderAndIglUi();
    this.refreshInspector(true);
  }

  private syncResize(): void {
    const rect = this.viewportEl.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    this.sceneRenderer.resize(w, h);
    this.hudRenderer.resize(w, h);
  }

  private syncAgentRoster(overrideAgents?: readonly AgentState[]): void {
    const agents = overrideAgents ?? this.runtime.getGodObservation().world.agents;
    const sig = agents.map((a) => `${a.id}:${a.name}:${a.alive ? 1 : 0}`).join('|');
    if (sig === this.lastRosterSignature) return;
    this.lastRosterSignature = sig;

    if (!agents.some((a) => a.id === this.state.focalAgentId) && agents.length > 0) {
      this.state.focalAgentId = agents[0].id;
    }

    this.focalSelect.innerHTML = agents
      .map((a) => {
        const status = a.alive ? `${Math.ceil(a.hp)}HP` : 'DEAD';
        return `<option value="${a.id}">${escapeHtml(a.name)} (${a.team} · ${status})</option>`;
      })
      .join('');
    this.focalSelect.value = String(this.state.focalAgentId);
  }

  private stepSimulationOnce(): void {
    const humanFpsActive =
      this.state.humanControlEnabled &&
      (this.state.accessMode === 'multimodal_nonintrusive' ||
        (this.state.accessMode === 'team_structured' && this.state.teamCameraMode === 'pov'));
    const humanAction = humanFpsActive ? this.fpsInput.consumeTickAction() : undefined;
    this.runtime.stepOneTick(humanAction);

    // Feed spatial WebAudio ONLY from SpatialAudioStimulus[] in first-person / multimodal mode
    if (this.state.accessMode === 'multimodal_nonintrusive') {
      const stimuli = this.runtime.getLastAudioStimuli();
      if (stimuli.length > 0) {
        this.audioEngine.playStimuli(stimuli);
      }
    }
  }

  private captureSensoryFrame(width = 320, height = 180): MultimodalNonIntrusiveObservation {
    const { rgbFrame, width: w, height: h } = this.sceneRenderer.captureRgbaFrame(width, height);
    const { audioStereoPcm, sampleRate } = this.audioEngine.captureStereoPcm(512);
    if (this.state.sessionMode === 'lan' && this.lanRenderGodObs) {
      return {
        accessMode: 'multimodal_nonintrusive',
        tick: this.lanRenderGodObs.tick,
        simTime: this.lanRenderGodObs.simTime,
        width: w,
        height: h,
        rgbFrame,
        audioStereoPcm,
        sampleRate,
      };
    }
    return this.runtime.createMultimodalObservationShell(
      this.state.focalAgentId,
      w,
      h,
      rgbFrame,
      audioStereoPcm,
      sampleRate,
    );
  }

  private readonly loop = (nowMs: number): void => {
    const rawDt = Math.max(0, Math.min(0.1, (nowMs - this.lastRafMs) / 1000));
    this.lastRafMs = nowMs;

    // FPS measurement
    this.fpsFrames++;
    if (nowMs - this.fpsLastSampleMs >= 500) {
      this.measuredFps = Math.round((this.fpsFrames * 1000) / (nowMs - this.fpsLastSampleMs));
      this.fpsFrames = 0;
      this.fpsLastSampleMs = nowMs;
      this.statFps.textContent = String(this.measuredFps);
    }

    let godObs: GodStructuredObservation;
    let teamObs: TeamStructuredObservation | null;
    let mapDef = this.runtime.getMapDefinition();

    if (this.state.sessionMode === 'lan') {
      // Stream human AgentAction to authoritative LAN server at 64Hz cadence when playing
      if (this.isHumanFpsPlaying() && this.fpsInput.isActive()) {
        const lanScale = Math.max(
          0.1,
          Math.min(8, this.lanClient.getRoomState()?.config.timeScale ?? this.state.timeScale),
        );
        this.lanInputAccum += rawDt * lanScale;
        const maxSent = Math.min(16, Math.ceil(lanScale * 4) + 2);
        let sent = 0;
        while (this.lanInputAccum >= FIXED_DT && sent < maxSent) {
          this.lanClient.sendInput(this.fpsInput.consumeTickAction());
          this.lanInputAccum -= FIXED_DT;
          sent++;
        }
        if (sent === maxSent) this.lanInputAccum = 0;
      } else {
        this.lanInputAccum = 0;
      }

      mapDef = this.lanClient.getMapDefinition() ?? mapDef;
      godObs = this.lanRenderGodObs ?? this.runtime.getGodObservation();
      teamObs = this.lanTeamObs;
      if (this.lanRenderGodObs && this.state.accessMode === 'god_structured') {
        this.syncAgentRoster(this.lanRenderGodObs.world.agents);
      }
    } else {
      // Singleplayer fixed-timestep simulation accumulator (respects user timeScale in BOTH spectator & human FPS modes!)
      if (this.state.playing) {
        const scale = this.state.timeScale;
        this.accumulator += rawDt * scale;
        const maxSteps = Math.min(32, Math.ceil(scale * 4) + 3);
        let steps = 0;
        while (this.accumulator >= FIXED_DT && steps < maxSteps) {
          this.stepSimulationOnce();
          this.accumulator -= FIXED_DT;
          steps++;
        }
        if (steps === maxSteps) {
          this.accumulator = 0;
        }
      }

      godObs = this.runtime.getGodObservation();
      this.syncAgentRoster(godObs.world.agents);
      teamObs =
        godObs.world.agents.length > 0
          ? this.runtime.getTeamStructuredObservation(this.state.focalAgentId)
          : null;
    }

    // Per-round Visual Domain Randomization (when themeMode === 'random_per_round', hot-swaps style on every new round!)
    const currentRound = godObs.world.round;
    if (
      this.state.themeMode === 'random_per_round' &&
      this.lastObservedRoundForTheme !== null &&
      currentRound > this.lastObservedRoundForTheme
    ) {
      const nextTheme = pickRandomVisualTheme(undefined, this.sceneRenderer.getVisualTheme());
      this.setVisualTheme(nextTheme);
    }
    this.lastObservedRoundForTheme = currentRound;

    // CS2-style teammate death-spectate: when player dies in FPS mode, smoothly observe alive teammates!
    const spectateView = this.resolveDeathSpectateView(godObs, teamObs, nowMs);
    const viewFocalId = spectateView.viewFocalId;
    const viewTeamObs = spectateView.viewTeamObs;
    const prevSpectateMode = this.fpsInput.isSpectateMode();
    this.fpsInput.setSpectateMode(spectateView.selfDeadInPlayerMode);
    if (prevSpectateMode !== spectateView.selfDeadInPlayerMode) {
      this.updatePointerBanner(this.fpsInput.isPointerLocked());
    }

    // Sync AWP scope level -> zoomed mouse sensitivity & procedural optic click sound
    const isFirstPersonView =
      this.state.accessMode === 'multimodal_nonintrusive' ||
      (this.state.accessMode === 'team_structured' && this.state.teamCameraMode === 'pov');
    const focalWorldAgent = godObs.world.agents.find((a) => a.id === viewFocalId);
    const activeScopeLevel: 0 | 1 | 2 =
      isFirstPersonView && viewTeamObs && viewTeamObs.self.alive && viewTeamObs.self.activeWeapon === 'awp'
        ? (viewTeamObs.self.scopeLevel ?? focalWorldAgent?.scopeLevel ?? 0)
        : 0;
    this.fpsInput.setScopeLevel(activeScopeLevel);
    if (isFirstPersonView && viewTeamObs && viewTeamObs.self.alive) {
      if (
        this.prevFpsScopeAgentId === viewTeamObs.self.id &&
        activeScopeLevel !== this.prevFpsScopeLevel
      ) {
        this.audioEngine.playScopeZoomSound(activeScopeLevel);
      }
      this.prevFpsScopeAgentId = viewTeamObs.self.id;
      this.prevFpsScopeLevel = activeScopeLevel;
    } else {
      this.prevFpsScopeAgentId = null;
      this.prevFpsScopeLevel = 0;
    }

    // Update 3D spatial WebAudio listener (multimodal + POV + god focal) and trigger CS2 headshot "DINK!" audio
    if (viewTeamObs) {
      const eyeY = viewTeamObs.self.pos.y + (viewTeamObs.self.crouched ? 1.1 : 1.62);
      this.audioEngine.updateListener({
        eyePos: { x: viewTeamObs.self.pos.x, y: eyeY, z: viewTeamObs.self.pos.z },
        yaw: viewTeamObs.self.yaw,
        pitch: viewTeamObs.self.pitch,
      });
      if (this.state.accessMode === 'multimodal_nonintrusive') {
        this.audioEngine.updateFlashTinnitus(viewTeamObs.self.alive ? viewTeamObs.self.flashBlindness : 0);
      }
    } else if (focalWorldAgent) {
      const eyeY = focalWorldAgent.pos.y + (focalWorldAgent.crouched ? 1.1 : 1.62);
      this.audioEngine.updateListener({
        eyePos: { x: focalWorldAgent.pos.x, y: eyeY, z: focalWorldAgent.pos.z },
        yaw: focalWorldAgent.yaw,
        pitch: focalWorldAgent.pitch,
      });
    }
    this.triggerHeadshotDinkAudio(godObs, viewTeamObs);

    // Render 3D WebGL viewport
    this.sceneRenderer.renderFrame(
      rawDt,
      {
        accessMode: this.state.accessMode,
        teamCameraMode: this.state.teamCameraMode,
        focalAgentId: viewFocalId,
        followSelected: this.state.followSelected,
        showFovCones: this.state.showFovCones,
        showZoneLabels: this.state.showZoneLabels,
        showTeamRays: this.state.showTeamRays,
        humanPointerLocked: this.fpsInput.isPointerLocked(),
      },
      godObs,
      viewTeamObs,
    );

    // Build optional advisory gold waypoint for Squad Member mini-radar (hidden while dead spectating)
    const iglOrder = spectateView.selfDeadInPlayerMode ? null : this.getCurrentIglOrderForHuman();
    const advisoryWaypoint: AdvisoryWaypoint | null = iglOrder
      ? {
          pos: iglOrder.targetPos,
          source: iglOrder.source,
          zoneLabel: iglOrder.targetZone,
        }
      : null;

    // Render 2D tactical HUD overlay
    this.hudRenderer.render({
      accessMode: this.state.accessMode,
      teamCameraMode: this.state.teamCameraMode,
      mapDef,
      godObs,
      teamObs: viewTeamObs,
      toggles: this.state.hudToggles,
      advisoryWaypoint,
      aliveCounts: this.state.sessionMode === 'lan' ? this.lanAliveCounts : null,
      spectatorBanner: spectateView.spectatorBanner,
      timeScale: this.state.timeScale,
    });

    // Update bottom transport stats
    this.statTick.textContent = String(godObs.tick);
    this.statSimTime.textContent = `${godObs.simTime.toFixed(2)}s`;
    this.statRound.textContent = String(godObs.world.round);
    this.statScoreCT.textContent = String(godObs.world.score.CT);
    this.statScoreT.textContent = String(godObs.world.score.T);
    this.updateReplayUi();

    // Throttled Inspector, Commander/IGL, Buy Menu & Tab Scoreboard refresh (~8 Hz)
    if (nowMs - this.lastInspectorRefreshMs >= 125) {
      this.lastInspectorRefreshMs = nowMs;
      this.updateCommanderAndIglUi();
      if (this.buyMenuOpen) {
        this.refreshBuyMenuUi();
      }
      if (this.tabScoreboardOpen) {
        this.renderTabScoreboard(godObs);
      }
      this.refreshInspector(false, godObs, teamObs);
    }

    requestAnimationFrame(this.loop);
  };

  private updateReplayUi(): void {
    const inReplay = this.state.sessionMode === 'singleplayer' && this.runtime.isReplayMode();
    this.replayWatermark.classList.toggle('hidden', !inReplay);
    this.replayProgressWrap.classList.toggle('hidden', !inReplay);
    if (inReplay) {
      const prog = this.runtime.getReplayProgress();
      const pct = prog.totalTicks > 0 ? Math.min(100, (prog.currentTick / prog.totalTicks) * 100) : 0;
      this.replayBarFill.style.width = `${pct.toFixed(1)}%`;
      this.replayWatermarkText.textContent = `${prog.currentTick} / ${prog.totalTicks} ticks`;
    }
  }

  private exportReplayFile(): void {
    const replay = this.runtime.exportReplay();
    const json = JSON.stringify(replay, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sandbox-replay-seed-${replay.config.seed}-tick-${replay.createdAtSimTick}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  private async importReplayFile(file: File): Promise<void> {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as ReplayLog;
      if (!parsed || parsed.version !== '1.0' || !Array.isArray(parsed.frames) || !parsed.config) {
        window.alert('Invalid replay JSON format (expected ReplayLog version "1.0").');
        return;
      }
      if (this.state.humanControlEnabled) {
        this.toggleHumanControl(false);
      }
      this.runtime.loadReplay(parsed);
      this.state.config = { ...parsed.config };
      this.ensureMapOption(parsed.config.mapId);
      this.mapSelect.value = parsed.config.mapId;
      (this.mustGet('cfg-game-mode') as HTMLSelectElement).value = parsed.config.mode;
      (this.mustGet('cfg-team-size') as HTMLSelectElement).value = String(parsed.config.teamSize);
      (this.mustGet('cfg-seed') as HTMLInputElement).value = String(parsed.config.seed);
      this.sceneRenderer.loadMap(this.runtime.getMapDefinition());
      this.sceneRenderer.clearTransientEffects();
      this.audioEngine.resetHistory();
      this.seenHeadshotDinkKeys.clear();
      this.lastRosterSignature = '';
      this.lastObservedRoundForTheme = null;
      this.syncAgentRoster();
      this.updateReplayUi();
      this.updateRuntimeBadge();
      this.setPlaying(true);
      this.refreshInspector(true);
    } catch (err) {
      window.alert(`Failed to load replay JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ==================== INSPECTOR PANEL RENDERERS ====================

  private refreshInspector(
    force: boolean,
    cachedGod?: GodStructuredObservation,
    cachedTeam?: TeamStructuredObservation | null,
  ): void {
    if (this.state.inspectorCollapsed && !force) return;

    const prevScroll = this.inspectorBody.scrollTop;
    const isLan = this.state.sessionMode === 'lan';
    const godObs =
      cachedGod ?? (isLan ? this.lanRenderGodObs ?? this.runtime.getGodObservation() : this.runtime.getGodObservation());
    const teamObs =
      cachedTeam !== undefined
        ? cachedTeam
        : isLan
          ? this.lanTeamObs
          : godObs.world.agents.length > 0
            ? this.runtime.getTeamStructuredObservation(this.state.focalAgentId)
            : null;
    const snapshots = isLan ? this.lanTeamSnapshots : this.runtime.getTeamSnapshots();

    if (this.state.accessMode === 'god_structured') {
      this.inspectorBody.innerHTML = this.renderGodInspectorHtml(godObs, snapshots);
    } else if (this.state.accessMode === 'team_structured') {
      this.inspectorBody.innerHTML = teamObs
        ? this.renderTeamInspectorHtml(teamObs, isLan ? this.lanOwnTeamSnapshot : null)
        : '<div class="ins-card">No agent observation available (connect to LAN room or select agent).</div>';
    } else {
      // Strictly ZERO structured entity/world/sound readouts in multimodal_nonintrusive!
      this.inspectorBody.innerHTML = this.renderMultimodalDrawerHtml();
      this.paintSensoryCanvases();
    }

    this.inspectorBody.scrollTop = prevScroll;
  }

  private renderGodInspectorHtml(
    godObs: GodStructuredObservation,
    snapshots: { CT: TeamControllerSnapshot; T: TeamControllerSnapshot } | null,
  ): string {
    const w = godObs.world as Phase2WorldState;
    const aliveCT = w.agents.filter((a) => a.team === 'CT' && a.alive).length;
    const aliveT = w.agents.filter((a) => a.team === 'T' && a.alive).length;
    const selected = w.agents.find((a) => a.id === this.state.focalAgentId) ?? w.agents[0];
    const trace = selected ? godObs.traces[selected.id] : undefined;
    const fireCount = (w.fires ?? []).length;
    const dropCount = (w.droppedUtilities ?? []).length;

    const isTdm = w.mode === 'tdm';
    const modeSpecificRows = isTdm
      ? `
          <div class="kv-item"><span class="kv-k">Match Clock</span><span class="kv-v">${w.roundTimeRemaining.toFixed(1)}s</span></div>
          <div class="kv-item"><span class="kv-k">Alive CT / T</span><span class="kv-v"><span class="ct-text">${aliveCT}</span> / <span class="t-text">${aliveT}</span></span></div>
          <div class="kv-item"><span class="kv-k">Score Target</span><span class="kv-v">${this.state.config.tdmScoreLimit} kills</span></div>
          <div class="kv-item"><span class="kv-k">Smk / Fire / Drop</span><span class="kv-v">${w.smokes.length} / ${fireCount} / ${dropCount}</span></div>
          <div class="kv-item"><span class="kv-k">Respawn</span><span class="kv-v">3.0s</span></div>
        `
      : `
          <div class="kv-item"><span class="kv-k">Round Clock</span><span class="kv-v">${w.roundTimeRemaining.toFixed(1)}s</span></div>
          <div class="kv-item"><span class="kv-k">Alive CT / T</span><span class="kv-v"><span class="ct-text">${aliveCT}</span> / <span class="t-text">${aliveT}</span></span></div>
          <div class="kv-item"><span class="kv-k">Bomb Status</span><span class="kv-v">${escapeHtml(w.bomb.status)}${w.bomb.site ? ` (${w.bomb.site})` : ''}</span></div>
          <div class="kv-item"><span class="kv-k">Smk / Fire / Drop</span><span class="kv-v">${w.smokes.length} / ${fireCount} / ${dropCount}</span></div>
          <div class="kv-item"><span class="kv-k">Bomb Fuse</span><span class="kv-v">${w.bomb.status === 'planted' ? `${w.bomb.fuseRemaining.toFixed(1)}s` : '—'}</span></div>
        `;

    const worldCard = `
      <div class="ins-card">
        <div class="ins-card-title">
          <span>Global World State</span>
          <span class="mini-pill">${w.mode.toUpperCase()} · ${w.phase.toUpperCase()}</span>
        </div>
        <div class="kv-grid">
          <div class="kv-item"><span class="kv-k">Tick / Time</span><span class="kv-v">${w.tick} / ${w.simTime.toFixed(1)}s</span></div>
          ${modeSpecificRows}
        </div>
      </div>
    `;

    const teamCardHtml = (snap: TeamControllerSnapshot): string => {
      const cls = snap.team === 'CT' ? 'ct-card' : 't-card';
      const txtCls = snap.team === 'CT' ? 'ct-text' : 't-text';
      const plan = snap.plan as Phase2TeamPlan;
      const threats = Object.entries(snap.assessment.zoneThreat)
        .filter(([, v]) => (v ?? 0) > 0.05)
        .map(([z, v]) => `<span class="mini-pill hot">${escapeHtml(z)} ${(v ?? 0).toFixed(1)}</span>`)
        .join('');

      const reservations = plan.reservations ?? [];
      const reservationsHtml =
        reservations.length > 0
          ? `<div class="ins-sublabel">IGL Utility Reservations</div>
             <div class="pill-row">
               ${reservations
                 .map((r) => {
                   const assignedAg =
                     r.assignedAgentId !== null
                       ? w.agents.find((a) => a.id === r.assignedAgentId)?.name ?? `#${r.assignedAgentId}`
                       : 'UNASSIGNED';
                   const statusTag = r.fulfilled ? 'USED' : 'SAVED';
                   const pillCls = r.fulfilled ? '' : 'good';
                   return `<span class="mini-pill ${pillCls}" title="${escapeHtml(r.purpose)}${r.lineupId ? ` (${escapeHtml(r.lineupId)})` : ''}">${shortUtilityTag(r.utility)}→${escapeHtml(r.targetZone)} (${escapeHtml(assignedAg)}) [${statusTag}]</span>`;
                 })
                 .join('')}
             </div>`
          : '';

      const flashCallouts = plan.activeFlashCallouts ?? [];
      const calloutsHtml =
        flashCallouts.length > 0
          ? `<div class="ins-sublabel">Active Flash Callouts</div>
             <div class="pill-row">
               ${flashCallouts
                 .map((fc) => {
                   const throwerName = w.agents.find((a) => a.id === fc.throwerId)?.name ?? `#${fc.throwerId}`;
                   const ticksLeft = Math.max(0, fc.estimatedPopTick - w.tick);
                   return `<span class="mini-pill warn">⚡ ${escapeHtml(throwerName)} pop in ${(ticksLeft * FIXED_DT).toFixed(2)}s</span>`;
                 })
                 .join('')}
             </div>`
          : '';

      const rows = snap.assignments
        .map((asgn) => {
          const ag = w.agents.find((a) => a.id === asgn.agentId);
          const selCls = asgn.agentId === this.state.focalAgentId ? 'selected-row' : '';
          const hpTxt = ag ? (ag.alive ? `${Math.ceil(ag.hp)}` : 'DEAD') : '?';
          return `
            <tr class="clickable ${selCls}" data-select-agent="${asgn.agentId}">
              <td class="${txtCls}">${escapeHtml(ag?.name ?? `#${asgn.agentId}`)}</td>
              <td>${escapeHtml(asgn.role)}</td>
              <td>${escapeHtml(asgn.targetZone)}</td>
              <td>${escapeHtml(asgn.taskLabel)}</td>
              <td>${hpTxt}</td>
            </tr>
          `;
        })
        .join('');

      return `
        <div class="ins-card ${cls}">
          <div class="ins-card-title">
            <span class="${txtCls}">${snap.team} TeamController</span>
            <span class="mini-pill ${plan.executeSyncReady ? 'good' : ''}">${escapeHtml(snap.profileName)}${plan.executeSyncReady ? ' · SYNC' : ''}</span>
          </div>
          <div class="kv-grid">
            <div class="kv-item"><span class="kv-k">Plan</span><span class="kv-v">${escapeHtml(snap.plan.name)}</span></div>
            <div class="kv-item"><span class="kv-k">Site / Replans</span><span class="kv-v">${snap.plan.targetSite ?? '—'} / ${snap.plan.replanCount}</span></div>
            <div class="kv-item"><span class="kv-k">Primary Threat</span><span class="kv-v">${escapeHtml(snap.assessment.primaryThreatZone ?? 'None')}</span></div>
            <div class="kv-item"><span class="kv-k">Time Pressure</span><span class="kv-v">${Math.round(snap.assessment.timePressure * 100)}%</span></div>
          </div>
          <div class="reason-box">${escapeHtml(snap.plan.reason)}</div>
          ${threats ? `<div class="pill-row">${threats}</div>` : ''}
          ${reservationsHtml}
          ${calloutsHtml}
          <table class="mini-table">
            <thead><tr><th>Agent</th><th>Role</th><th>Zone</th><th>Task</th><th>HP</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    };

    const teamsHtml = snapshots
      ? `${teamCardHtml(snapshots.CT)}${teamCardHtml(snapshots.T)}`
      : '';

    const selectedCard = selected
      ? this.renderSelectedDecisionTraceCard(selected, trace)
      : '';

    const rawJsonHtml = `
      <div class="ins-card">
        <details class="json-details" ${this.state.jsonExpanded ? 'open' : ''}>
          <summary>Raw GodStructuredObservation JSON (Click to Expand)</summary>
          <pre class="json-pre">${
            this.state.jsonExpanded
              ? escapeHtml(
                  JSON.stringify(
                    {
                      accessMode: godObs.accessMode,
                      tick: godObs.tick,
                      simTime: Number(godObs.simTime.toFixed(3)),
                      score: w.score,
                      bomb: w.bomb,
                      selectedAgent: selected,
                      selectedTrace: trace ?? null,
                      teamSnapshots: snapshots,
                    },
                    null,
                    2,
                  ),
                )
              : 'Expand to render live JSON snapshot...'
          }</pre>
        </details>
      </div>
    `;

    return `${worldCard}${selectedCard}${teamsHtml}${rawJsonHtml}`;
  }

  private renderSelectedDecisionTraceCard(
    agent: AgentState,
    trace: GodStructuredObservation['traces'][number] | undefined,
  ): string {
    const p2Agent = agent as Phase2AgentState;
    const teamCls = agent.team === 'CT' ? 'ct-card' : 't-card';
    const txtCls = agent.team === 'CT' ? 'ct-text' : 't-text';
    const speed2D = Math.hypot(agent.vel.x, agent.vel.z);
    const behaviorKey = trace?.activeBehavior ?? '';
    const tacBadge = TACTICAL_BEHAVIOR_HIGHLIGHTS[behaviorKey];
    const utilSummary = `S:${agent.smokes ?? 0} F:${agent.flashes ?? 0} M:${p2Agent.molotovs ?? 0} H:${p2Agent.hes ?? 0}`;

    const beliefs = trace?.beliefSnapshot ?? [];
    const beliefRows =
      beliefs.length > 0
        ? `<table class="mini-table">
            <thead><tr><th>Target</th><th>Zone</th><th>Source</th><th>Conf</th></tr></thead>
            <tbody>
              ${beliefs
                .map(
                  (b) => `<tr>
                    <td>#${b.targetId}</td>
                    <td>${escapeHtml(b.zoneId)}</td>
                    <td>${escapeHtml(b.source)}</td>
                    <td>${Math.round(b.confidence * 100)}%</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>`
        : '<div class="pill-row"><span class="mini-pill">No active enemy beliefs</span></div>';

    return `
      <div class="ins-card ${teamCls}">
        <div class="ins-card-title">
          <span class="${txtCls}">Selected Agent · ${escapeHtml(agent.name)}</span>
          <span class="mini-pill ${agent.alive ? 'good' : 'hot'}">${agent.alive ? `HP ${Math.ceil(agent.hp)}` : 'DEAD'}</span>
        </div>
        <div class="kv-grid">
          <div class="kv-item"><span class="kv-k">Zone / Pos</span><span class="kv-v">${escapeHtml(agent.zoneId)}</span></div>
          <div class="kv-item"><span class="kv-k">Weapon</span><span class="kv-v">${escapeHtml(agent.activeWeapon.toUpperCase())}</span></div>
          <div class="kv-item"><span class="kv-k">Speed / CS-Ready</span><span class="kv-v">${speed2D.toFixed(1)}m/s · ${agent.counterStrafeReady ? 'YES' : 'NO'}</span></div>
          <div class="kv-item"><span class="kv-k">K / D</span><span class="kv-v">${agent.kills} / ${agent.deaths}</span></div>
          <div class="kv-item"><span class="kv-k">Utility (S/F/M/H)</span><span class="kv-v">${utilSummary}</span></div>
          <div class="kv-item"><span class="kv-k">Role</span><span class="kv-v">${escapeHtml(trace?.role ?? '—')}</span></div>
          <div class="kv-item"><span class="kv-k">Behavior</span><span class="kv-v">${tacBadge ? `<span class="mini-pill ${tacBadge.cls}">${tacBadge.label}</span>` : escapeHtml(behaviorKey || '—')}</span></div>
          <div class="kv-item"><span class="kv-k">Vis / Snd / Bel</span><span class="kv-v">${trace ? `${trace.visibleEnemyCount} / ${trace.heardSoundCount} / ${trace.beliefCount}` : '—'}</span></div>
        </div>
        ${trace ? `<div class="reason-box"><b>Plan:</b> ${escapeHtml(trace.planName)} · <b>Reason:</b> ${escapeHtml(trace.reason)}</div>` : ''}
        ${beliefRows}
      </div>
    `;
  }

  private renderTeamInspectorHtml(
    obs: TeamStructuredObservation,
    ownTeamSnap: TeamControllerSnapshot | null,
  ): string {
    const p2Obs = obs as Phase2TeamObs;
    const s = p2Obs.self;
    const cls = s.team === 'CT' ? 'ct-card' : 't-card';
    const txtCls = s.team === 'CT' ? 'ct-text' : 't-text';
    const utilSummary = `S:${s.smokes ?? 0} F:${s.flashes ?? 0} M:${s.molotovs ?? 0} H:${s.hes ?? 0}`;
    const visibleFireCount = (p2Obs.visibleFires ?? []).length;
    const visibleDropCount = (p2Obs.visibleDroppedUtilities ?? []).length;

    const selfCard = `
      <div class="ins-card ${cls}">
        <div class="ins-card-title">
          <span class="${txtCls}">Self · ${escapeHtml(s.name)} (${s.team})</span>
          <span class="mini-pill ${s.counterStrafeReady ? 'good' : ''}">${s.counterStrafeReady ? 'COUNTER-STRAFE READY' : 'MOVING'}</span>
        </div>
        <div class="kv-grid">
          <div class="kv-item"><span class="kv-k">HP / Armor</span><span class="kv-v">${Math.ceil(s.hp)} / ${Math.ceil(s.armor)}</span></div>
          <div class="kv-item"><span class="kv-k">Zone</span><span class="kv-v">${escapeHtml(s.zoneId)}</span></div>
          <div class="kv-item"><span class="kv-k">Pos</span><span class="kv-v">${fmtVec3(s.pos)}</span></div>
          <div class="kv-item"><span class="kv-k">Yaw / Pitch</span><span class="kv-v">${radToDeg(s.yaw)} / ${radToDeg(s.pitch)}</span></div>
          <div class="kv-item"><span class="kv-k">Weapon / Ammo</span><span class="kv-v">${escapeHtml(s.activeWeapon)} (${s.ammo}/${s.reserve})</span></div>
          <div class="kv-item"><span class="kv-k">Utility (S/F/M/H)</span><span class="kv-v">${utilSummary}</span></div>
          <div class="kv-item"><span class="kv-k">Spread / Speed</span><span class="kv-v">${s.spreadCurrent.toFixed(3)} / ${s.speed2D.toFixed(1)}</span></div>
          <div class="kv-item"><span class="kv-k">Flash / Smoke</span><span class="kv-v">${Math.round(s.flashBlindness * 100)}% / ${s.inSmoke ? 'IN SMOKE' : 'CLEAR'}</span></div>
          <div class="kv-item"><span class="kv-k">Bomb / Kit</span><span class="kv-v">${s.hasBomb ? 'C4' : '—'} / ${s.hasDefuseKit ? 'KIT' : '—'}</span></div>
          <div class="kv-item"><span class="kv-k">Fires / Drops</span><span class="kv-v">${visibleFireCount} / ${visibleDropCount}</span></div>
        </div>
      </div>
    `;

    const ownPlanCard = ownTeamSnap
      ? `<div class="ins-card ${cls}">
          <div class="ins-card-title">
            <span class="${txtCls}">Own-Team Plan (${ownTeamSnap.team})</span>
            <span class="mini-pill">${escapeHtml(ownTeamSnap.profileName)}</span>
          </div>
          <div class="reason-box"><b>${escapeHtml(ownTeamSnap.plan.name)}</b>: ${escapeHtml(ownTeamSnap.plan.objectiveSummary)}</div>
        </div>`
      : '';

    const visRows =
      obs.visibleEnemies.length > 0
        ? `<table class="mini-table">
            <thead><tr><th>ID</th><th>Dist</th><th>Bearing</th><th>Weapon</th><th>Zone</th></tr></thead>
            <tbody>
              ${obs.visibleEnemies
                .map(
                  (e) => `<tr>
                    <td class="danger-text">#${e.id}</td>
                    <td>${e.distance.toFixed(1)}m</td>
                    <td>${radToDeg(e.relativeBearing)}</td>
                    <td>${escapeHtml(e.weapon)}</td>
                    <td>${escapeHtml(e.zoneId)}</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>`
        : '<div class="reason-box">0 visible enemies (non-visible opponents strictly omitted).</div>';

    const soundRows =
      obs.heardSounds.length > 0
        ? `<table class="mini-table">
            <thead><tr><th>Kind</th><th>Bearing</th><th>Est Dist</th><th>Int</th><th>Age</th></tr></thead>
            <tbody>
              ${obs.heardSounds
                .slice(-8)
                .map(
                  (snd) => `<tr>
                    <td>${escapeHtml(snd.kind)}</td>
                    <td>${radToDeg(snd.relativeBearing)}</td>
                    <td>${snd.estimatedDistance.toFixed(1)}m</td>
                    <td>${Math.round(snd.intensity * 100)}%</td>
                    <td>${snd.ageSeconds.toFixed(1)}s</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>`
        : '<div class="reason-box">No recent audible sound events within earshot.</div>';

    const intelRows =
      obs.teamIntel.length > 0
        ? `<table class="mini-table">
            <thead><tr><th>Target</th><th>Zone</th><th>By</th><th>Conf</th><th>Age</th></tr></thead>
            <tbody>
              ${obs.teamIntel
                .map(
                  (i) => `<tr>
                    <td>#${i.targetId}</td>
                    <td>${escapeHtml(i.zoneId)}</td>
                    <td>#${i.reportedByAgentId}</td>
                    <td>${Math.round(i.confidence * 100)}%</td>
                    <td>${i.ageSeconds.toFixed(1)}s</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>`
        : '<div class="reason-box">No shared team intel ghosts active.</div>';

    const objRows =
      obs.gameMode === 'tdm'
        ? `
          <div class="kv-item"><span class="kv-k">Score Target</span><span class="kv-v">${this.state.config.tdmScoreLimit} kills</span></div>
          <div class="kv-item"><span class="kv-k">Respawn</span><span class="kv-v">3.0s</span></div>
        `
        : `
          <div class="kv-item"><span class="kv-k">Bomb Status</span><span class="kv-v">${escapeHtml(obs.objective.bombStatus)}</span></div>
          <div class="kv-item"><span class="kv-k">Known Bomb Pos</span><span class="kv-v">${obs.objective.knownBombPos ? fmtVec3(obs.objective.knownBombPos) : 'HIDDEN'}</span></div>
        `;

    const blipsCard = `
      <div class="ins-card">
        <div class="ins-card-title">
          <span>Objective · Radar · Damage</span>
          <span class="mini-pill">${obs.radarBlips.length} BLIPS</span>
        </div>
        <div class="kv-grid">
          ${objRows}
          <div class="kv-item"><span class="kv-k">Damage Arc</span><span class="kv-v">${obs.damageIndicator.active ? `${radToDeg(obs.damageIndicator.relativeBearing)} (${Math.round(obs.damageIndicator.intensity * 100)}%)` : 'NONE'}</span></div>
          <div class="kv-item"><span class="kv-k">16-Ray Min Dist</span><span class="kv-v">${obs.localRayDistances.length > 0 ? `${Math.min(...obs.localRayDistances).toFixed(1)}m` : '—'}</span></div>
        </div>
      </div>
    `;

    const jsonCard = `
      <div class="ins-card">
        <details class="json-details" ${this.state.jsonExpanded ? 'open' : ''}>
          <summary>Raw TeamStructuredObservation JSON (Zero Leak Audit)</summary>
          <pre class="json-pre">${
            this.state.jsonExpanded
              ? escapeHtml(JSON.stringify(obs, null, 2))
              : 'Expand to inspect strict TeamStructuredObservation JSON...'
          }</pre>
        </details>
      </div>
    `;

    return `
      ${selfCard}
      ${ownPlanCard}
      <div class="ins-card">
        <div class="ins-card-title"><span>Visible Enemies</span><span class="mini-pill hot">${obs.visibleEnemies.length}</span></div>
        ${visRows}
      </div>
      <div class="ins-card">
        <div class="ins-card-title"><span>Team Intel Ghosts (Shared)</span><span class="mini-pill">${obs.teamIntel.length}</span></div>
        ${intelRows}
      </div>
      <div class="ins-card">
        <div class="ins-card-title"><span>Heard Sounds (Directional)</span><span class="mini-pill">${obs.heardSounds.length}</span></div>
        ${soundRows}
      </div>
      ${blipsCard}
      ${jsonCard}
    `;
  }

  /**
   * Non-intrusive sensory drawer for multimodal_nonintrusive mode.
   * Deliberately contains ZERO structured coordinates, enemy lists, HP tables, or JSON state!
   */
  private renderMultimodalDrawerHtml(): string {
    const snap = this.lastSensoryObs;
    const tensorSummary = snap
      ? `<div class="kv-grid kv-single">
           <div class="kv-item"><span class="kv-k">Access Mode</span><span class="kv-v ok-text">${snap.accessMode}</span></div>
           <div class="kv-item"><span class="kv-k">Tick / SimTime</span><span class="kv-v">${snap.tick} / ${snap.simTime.toFixed(2)}s</span></div>
           <div class="kv-item"><span class="kv-k">RGB Tensor</span><span class="kv-v">${snap.width}×${snap.height}×4 (${snap.rgbFrame?.byteLength ?? 0} B)</span></div>
           <div class="kv-item"><span class="kv-k">Stereo PCM</span><span class="kv-v">${snap.audioStereoPcm ? snap.audioStereoPcm.length / 2 : 0} fr @ ${snap.sampleRate}Hz</span></div>
         </div>`
      : '<div class="reason-box">Click <b>Capture Sensory Frame</b> in the toolbar to read raw RGBA pixels &amp; Stereo WebAudio PCM into <code>MultimodalNonIntrusiveObservation</code>.</div>';

    return `
      <div class="ins-card mm-card">
        <div class="ins-card-title">
          <span class="ok-text">Non-Intrusive Sensory Boundary</span>
          <span class="mini-pill good">ZERO CHEATS</span>
        </div>
        <div class="reason-box">
          Structured enemy positions, sound coordinates, team plans, and DecisionTraces are strictly locked out in this mode.
          The agent/human perceives <b>ONLY raw first-person RGB pixels + 3D HRTF WebAudio stereo sound</b> (plus optional visual-only in-game HUD aids).
        </div>
      </div>

      <div class="ins-card mm-card">
        <div class="ins-card-title">
          <span>Multimodal Sensory Capture</span>
          <span class="mini-pill">${snap ? `T#${snap.tick}` : 'IDLE'}</span>
        </div>
        <div class="sensory-preview-box">
          ${tensorSummary}
          <canvas id="sensory-rgb-thumb" class="sensory-thumb" width="320" height="180"></canvas>
          <canvas id="sensory-audio-wave" class="sensory-wave" width="320" height="76"></canvas>
        </div>
      </div>

      <div class="ins-card">
        <div class="ins-card-title"><span>Human FPS &amp; Commander Controls</span></div>
        <div class="kv-grid">
          <div class="kv-item"><span class="kv-k">Move</span><span class="kv-v">W A S D</span></div>
          <div class="kv-item"><span class="kv-k">Aim / Fire</span><span class="kv-v">Mouse / LMB</span></div>
          <div class="kv-item"><span class="kv-k">Quiet Walk</span><span class="kv-v">Shift</span></div>
          <div class="kv-item"><span class="kv-k">Crouch / Jump</span><span class="kv-v">Ctrl,C / Space</span></div>
          <div class="kv-item"><span class="kv-k">Reload / Use</span><span class="kv-v">R / E (C4)</span></div>
          <div class="kv-item"><span class="kv-k">Equip Slots</span><span class="kv-v">1–7 (4–7 Util)</span></div>
          <div class="kv-item"><span class="kv-k">Drop Utility</span><span class="kv-v">G (Pass to Ally)</span></div>
          <div class="kv-item"><span class="kv-k">IGL Orders</span><span class="kv-v">F1–F6 / Z X V B N M</span></div>
        </div>
      </div>
    `;
  }

  private paintSensoryCanvases(): void {
    const snap = this.lastSensoryObs;
    if (!snap) return;

    const thumb = document.getElementById('sensory-rgb-thumb') as HTMLCanvasElement | null;
    if (thumb && snap.rgbFrame && snap.width > 0 && snap.height > 0) {
      thumb.width = snap.width;
      thumb.height = snap.height;
      const ctx = thumb.getContext('2d');
      if (ctx) {
        const img = new ImageData(new Uint8ClampedArray(snap.rgbFrame), snap.width, snap.height);
        ctx.putImageData(img, 0, 0);
      }
    }

    const wave = document.getElementById('sensory-audio-wave') as HTMLCanvasElement | null;
    if (wave && snap.audioStereoPcm && snap.audioStereoPcm.length >= 2) {
      const ctx = wave.getContext('2d');
      if (ctx) {
        const w = wave.width;
        const h = wave.height;
        ctx.fillStyle = '#04060b';
        ctx.fillRect(0, 0, w, h);

        ctx.strokeStyle = 'rgba(148,163,184,0.2)';
        ctx.beginPath();
        ctx.moveTo(0, h * 0.25);
        ctx.lineTo(w, h * 0.25);
        ctx.moveTo(0, h * 0.75);
        ctx.lineTo(w, h * 0.75);
        ctx.stroke();

        const pcm = snap.audioStereoPcm;
        const frames = pcm.length / 2;
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let i = 0; i < frames; i++) {
          const x = (i / Math.max(1, frames - 1)) * w;
          const y = h * 0.25 - pcm[i * 2] * (h * 0.22);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();

        ctx.strokeStyle = '#34d399';
        ctx.beginPath();
        for (let i = 0; i < frames; i++) {
          const x = (i / Math.max(1, frames - 1)) * w;
          const y = h * 0.75 - pcm[i * 2 + 1] * (h * 0.22);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  if (new URLSearchParams(window.location.search).get('renderWorker') === '1') {
    void import('./renderWorker.js').then((mod) => mod.startBridgeRenderWorker());
    return;
  }
  new SandboxWebApp();
});
