import type {
  AgentAction,
  AgentState,
  GodStructuredObservation,
  GunState,
  MapDefinition,
  MapMetadata,
  ObservationAccessMode,
  PrimaryWeaponId,
  WeaponId,
} from '@sandbox/sim-core';
import {
  DEFAULT_LAN_PORT,
  DEFAULT_ROOM_ID,
  type ActiveCommanderOverride,
  type ClientTeamChoice,
  type ClientToServerMessage,
  type CommanderCalloutPayload,
  type FairSelfRenderState,
  type FairVisibleActorRenderState,
  type FairVisualSnapshot,
  type HumanCommanderOrder,
  type HumanRole,
  type LanPlayerSummary,
  type LanRoomConfig,
  type LanRoomState,
  type LanRoomSummary,
  type ServerToClientMessage,
  type TickFrameMessage,
} from '@sandbox/lan-server/protocol';

export type LanConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface LanJoinOptions {
  roomId: string;
  playerName: string;
  team: ClientTeamChoice;
  seatIndex: number | 'auto';
  humanRole: HumanRole;
  accessMode: ObservationAccessMode;
}

export interface LanClientCallbacks {
  onStatusChange?: (status: LanConnectionStatus, detail?: string) => void;
  onRoomState?: (room: LanRoomState, selfPlayer: LanPlayerSummary | null, lanUrls: string[]) => void;
  onMapLoaded?: (mapDef: MapDefinition, mapMeta: MapMetadata) => void;
  onTickFrame?: (frame: TickFrameMessage) => void;
  onCommanderCallout?: (callout: CommanderCalloutPayload) => void;
  onError?: (code: string, message: string) => void;
  onPingUpdate?: (rttMs: number) => void;
}

export function getDefaultLanWsUrl(): string {
  const host = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'localhost';
  return `ws://${host}:${DEFAULT_LAN_PORT}`;
}

function emptyGuns(activeWeapon: string, ammo = 0, reserve = 0, reloadLeft = 0): Record<WeaponId, GunState> {
  const base: Record<WeaponId, GunState> = {
    ak47: { ammo: 30, reserve: 90, cooldown: 0, reloadLeft: 0 },
    m4a1: { ammo: 25, reserve: 75, cooldown: 0, reloadLeft: 0 },
    awp: { ammo: 5, reserve: 20, cooldown: 0, reloadLeft: 0 },
    usp: { ammo: 12, reserve: 36, cooldown: 0, reloadLeft: 0 },
    knife: { ammo: 1, reserve: 0, cooldown: 0, reloadLeft: 0 },
  };
  if (
    activeWeapon === 'ak47' ||
    activeWeapon === 'm4a1' ||
    activeWeapon === 'awp' ||
    activeWeapon === 'usp' ||
    activeWeapon === 'knife'
  ) {
    base[activeWeapon] = { ammo, reserve, cooldown: 0, reloadLeft };
  }
  return base;
}

function selfRenderToAgentState(
  s: FairSelfRenderState,
  fallbackScopeLevel?: 0 | 1 | 2,
): AgentState {
  const primary: PrimaryWeaponId =
    s.activeWeapon === 'awp'
      ? 'awp'
      : s.activeWeapon === 'ak47'
        ? 'ak47'
        : s.activeWeapon === 'm4a1'
          ? 'm4a1'
          : s.team === 'CT'
            ? 'm4a1'
            : 'ak47';
  const speed2D = Math.hypot(s.vel.x, s.vel.z);
  const rawScope = (s as FairSelfRenderState & { scopeLevel?: 0 | 1 | 2 }).scopeLevel ?? fallbackScopeLevel ?? 0;
  return {
    id: s.id,
    name: s.name,
    team: s.team,
    alive: s.alive,
    pos: s.pos,
    vel: s.vel,
    yaw: s.yaw,
    pitch: s.pitch,
    crouched: s.crouched,
    walking: s.walking,
    grounded: s.grounded,
    hp: s.hp,
    armor: s.armor,
    activeSlot: s.activeSlot,
    primaryWeapon: primary,
    activeWeapon: s.activeWeapon,
    scopeLevel: rawScope,
    guns: emptyGuns(s.activeWeapon, s.ammo, s.reserve, s.reloadLeft),
    smokes: s.smokes,
    flashes: s.flashes,
    molotovs: s.molotovs,
    hes: s.hes,
    utilityCooldown: 0,
    flashBlindness: s.flashBlindness,
    inSmoke: s.inSmoke,
    hasBomb: s.hasBomb,
    hasDefuseKit: s.hasDefuseKit,
    kills: s.kills,
    assists: s.assists ?? 0,
    deaths: s.deaths,
    damageDealt: s.damageDealt ?? 0,
    respawnTimer: 0,
    spawnProtection: 0,
    lastShotTick: s.lastShotTick,
    lastHurtTick: -100,
    lastHurtFromAngle: 0,
    recoilAccum: 0,
    spreadCurrent: s.spreadCurrent,
    counterStrafeReady: s.grounded && speed2D < 1.15,
    zoneId: s.zoneId,
    footstepTimer: 0,
  };
}

function actorRenderToAgentState(a: FairVisibleActorRenderState): AgentState {
  const primary: PrimaryWeaponId =
    a.activeWeapon === 'awp'
      ? 'awp'
      : a.activeWeapon === 'ak47'
        ? 'ak47'
        : a.activeWeapon === 'm4a1'
          ? 'm4a1'
          : a.team === 'CT'
            ? 'm4a1'
            : 'ak47';
  return {
    id: a.id,
    name: a.name,
    team: a.team,
    alive: a.alive,
    pos: a.pos,
    vel: a.vel,
    yaw: a.yaw,
    pitch: a.pitch,
    crouched: a.crouched,
    walking: false,
    grounded: true,
    hp: a.hp ?? 100,
    armor: 100,
    activeSlot: a.activeSlot,
    primaryWeapon: primary,
    activeWeapon: a.activeWeapon,
    scopeLevel: 0,
    guns: emptyGuns(a.activeWeapon),
    smokes: 0,
    flashes: 0,
    molotovs: 0,
    hes: 0,
    utilityCooldown: 0,
    flashBlindness: 0,
    inSmoke: false,
    hasBomb: a.hasBomb,
    hasDefuseKit: false,
    kills: 0,
    assists: 0,
    deaths: 0,
    damageDealt: 0,
    respawnTimer: 0,
    spawnProtection: 0,
    lastShotTick: a.lastShotTick ?? -100,
    lastHurtTick: -100,
    lastHurtFromAngle: 0,
    recoilAccum: 0,
    spreadCurrent: 0.01,
    counterStrafeReady: true,
    zoneId: 'MID',
    footstepTimer: 0,
  };
}

/**
 * Adapts a server-filtered `FairVisualSnapshot` into the render container expected by
 * `SceneRenderer` and `TacticalHudRenderer` while strictly preserving server fairness
 * (contains ONLY self + teammates + visibleEnemies + legally known bomb).
 */
export function fairVisualSnapshotToRenderGodObs(
  snap: FairVisualSnapshot,
  mapMeta: MapMetadata,
  selfScopeLevel?: 0 | 1 | 2,
): GodStructuredObservation {
  const agents: AgentState[] = [selfRenderToAgentState(snap.self, selfScopeLevel)];
  const seenIds = new Set<number>([snap.self.id]);

  for (const mate of snap.teammates) {
    if (seenIds.has(mate.id)) continue;
    seenIds.add(mate.id);
    agents.push(actorRenderToAgentState(mate));
  }
  for (const enemy of snap.visibleEnemies) {
    if (seenIds.has(enemy.id)) continue;
    seenIds.add(enemy.id);
    agents.push(actorRenderToAgentState(enemy));
  }

  return {
    accessMode: 'god_structured',
    tick: snap.tick,
    simTime: snap.simTime,
    mapMeta,
    traces: {},
    world: {
      tick: snap.tick,
      simTime: snap.simTime,
      mode: snap.mode,
      mapId: snap.mapId,
      phase: snap.phase,
      round: snap.round,
      roundTimeRemaining: snap.roundTimeRemaining,
      phaseTimer: snap.phaseTimer ?? 0,
      score: snap.score,
      roundWinner: snap.roundWinner,
      roundEndReason: snap.roundEndReason,
      matchWinner: snap.matchWinner,
      agents,
      bomb: {
        status: snap.bomb.status,
        carrierId: null,
        pos: snap.bomb.knownPos ?? { x: 0, y: -50, z: 0 },
        site: snap.bomb.site,
        plantProgress: snap.bomb.plantProgress,
        planterId: null,
        defuseProgress: snap.bomb.defuseProgress,
        defuserId: null,
        fuseRemaining: snap.bomb.fuseRemaining ?? 0,
        lastTickSecond: Math.ceil(snap.bomb.fuseRemaining ?? 0),
      },
      projectiles: snap.projectiles,
      smokes: snap.smokes,
      fires: snap.fires,
      droppedUtilities: snap.droppedUtilities,
      recentFlashes: snap.recentFlashes,
      recentExplosions: snap.recentExplosions,
      recentSounds: [],
      recentTracers: snap.recentTracers,
      killFeed: snap.killFeed,
    },
  };
}

/**
 * Browser-safe WebSocket client for `@sandbox/lan-server`.
 */
export class LanMultiplayerClient {
  private ws: WebSocket | null = null;
  private status: LanConnectionStatus = 'disconnected';
  private clientId: string | null = null;
  private lanUrls: string[] = [];
  private rooms: LanRoomSummary[] = [];
  private roomState: LanRoomState | null = null;
  private selfPlayer: LanPlayerSummary | null = null;
  private mapDef: MapDefinition | null = null;
  private mapMeta: MapMetadata | null = null;
  private lastTickFrame: TickFrameMessage | null = null;
  private pingMs: number | null = null;

  private pendingJoin: LanJoinOptions | null = null;
  private inputSeq = 0;
  private pingTimer: number | null = null;
  private readonly callbacks: LanClientCallbacks;

  constructor(callbacks: LanClientCallbacks = {}) {
    this.callbacks = callbacks;
  }

  public getStatus(): LanConnectionStatus {
    return this.status;
  }

  public isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  public getClientId(): string | null {
    return this.clientId;
  }

  public getLanUrls(): string[] {
    return this.lanUrls;
  }

  public getRooms(): LanRoomSummary[] {
    return this.rooms;
  }

  public getRoomState(): LanRoomState | null {
    return this.roomState;
  }

  public getSelfPlayer(): LanPlayerSummary | null {
    return this.selfPlayer;
  }

  public isHost(): boolean {
    if (!this.isConnected() || !this.roomState) return false;
    if (this.selfPlayer?.isHost) return true;
    return this.clientId !== null && this.roomState.hostClientId === this.clientId;
  }

  public getMapDefinition(): MapDefinition | null {
    return this.mapDef;
  }

  public getMapMetadata(): MapMetadata | null {
    return this.mapMeta;
  }

  public getLastTickFrame(): TickFrameMessage | null {
    return this.lastTickFrame;
  }

  public getPingMs(): number | null {
    return this.pingMs;
  }

  public getActiveCommanderForTeam(team: 'CT' | 'T'): ActiveCommanderOverride | null {
    return this.roomState?.activeCommanders[team] ?? null;
  }

  public connect(wsUrl: string, joinOpts: LanJoinOptions): void {
    this.disconnect();
    this.pendingJoin = {
      ...joinOpts,
      roomId: joinOpts.roomId.trim() || DEFAULT_ROOM_ID,
      playerName: joinOpts.playerName.trim() || 'Player',
    };
    this.setStatus('connecting', `Connecting to ${wsUrl}...`);

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.setStatus('connected', `Connected to ${wsUrl}`);
        this.startPingLoop();
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as ServerToClientMessage;
          this.handleServerMessage(msg);
        } catch {
          // Ignore malformed JSON frames
        }
      });

      ws.addEventListener('error', () => {
        this.setStatus('error', `WebSocket error connecting to ${wsUrl}`);
        this.callbacks.onError?.('WS_ERROR', `Failed to connect to ${wsUrl}`);
      });

      ws.addEventListener('close', (ev) => {
        this.stopPingLoop();
        const wasConnected = this.status === 'connected';
        this.ws = null;
        this.roomState = null;
        this.selfPlayer = null;
        this.lastTickFrame = null;
        this.pingMs = null;
        this.setStatus(
          'disconnected',
          wasConnected ? `Disconnected (code ${ev.code})` : `Connection closed (${ev.code})`,
        );
      });
    } catch (err) {
      this.setStatus('error', err instanceof Error ? err.message : String(err));
      this.callbacks.onError?.('CONNECT_FAILED', err instanceof Error ? err.message : String(err));
    }
  }

  public disconnect(): void {
    this.stopPingLoop();
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.send({ type: 'leave_room' });
        }
        this.ws.close(1000, 'client_disconnect');
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.clientId = null;
    this.roomState = null;
    this.selfPlayer = null;
    this.lastTickFrame = null;
    this.pingMs = null;
    if (this.status !== 'disconnected') {
      this.setStatus('disconnected');
    }
  }

  public selectSeat(opts: {
    team: ClientTeamChoice;
    seatIndex?: number | 'auto';
    humanRole?: HumanRole;
    accessMode?: ObservationAccessMode;
    playerName?: string;
  }): void {
    this.send({
      type: 'select_seat',
      team: opts.team,
      seatIndex: opts.seatIndex ?? 'auto',
      humanRole: opts.humanRole,
      accessMode: opts.accessMode,
      playerName: opts.playerName,
    });
  }

  public setHumanRole(humanRole: HumanRole): void {
    this.send({ type: 'set_human_role', humanRole });
  }

  public setAccessMode(accessMode: ObservationAccessMode): void {
    this.send({ type: 'set_access_mode', accessMode });
  }

  public createRoom(opts: {
    roomId?: string;
    config?: Partial<LanRoomConfig>;
    playerName?: string;
    team?: ClientTeamChoice;
    seatIndex?: number | 'auto';
    humanRole?: HumanRole;
    accessMode?: ObservationAccessMode;
  }): void {
    this.send({
      type: 'create_room',
      roomId: opts.roomId,
      config: opts.config,
      playerName: opts.playerName,
      team: opts.team,
      seatIndex: opts.seatIndex,
      humanRole: opts.humanRole,
      accessMode: opts.accessMode,
    });
  }

  public configureRoom(config: Partial<LanRoomConfig>): void {
    this.send({ type: 'configure_room', config });
  }

  public startMatch(): void {
    this.send({ type: 'start_match' });
  }

  public resetMatch(seed?: number, config?: Partial<LanRoomConfig>): void {
    this.send({ type: 'reset_match', seed, config });
  }

  public setPaused(paused: boolean): void {
    this.send({ type: 'pause_match', paused });
  }

  public setTimeScale(timeScale: number): void {
    this.send({ type: 'set_time_scale', timeScale });
  }

  public stepTick(steps = 1): void {
    this.send({ type: 'step_tick', steps });
  }

  public sendInput(action: Partial<AgentAction>): void {
    if (!this.isConnected()) return;
    this.inputSeq += 1;
    this.send({ type: 'input', action, seq: this.inputSeq });
  }

  public sendCommanderOrder(order: HumanCommanderOrder): void {
    this.send({ type: 'commander_order', order });
  }

  public cycleSpectateTeammate(direction: 1 | -1): void {
    this.send({ type: 'spectate_cycle', direction });
  }

  private send(msg: ClientToServerMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(msg));
  }

  private setStatus(status: LanConnectionStatus, detail?: string): void {
    this.status = status;
    this.callbacks.onStatusChange?.(status, detail);
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingTimer = window.setInterval(() => {
      if (this.isConnected()) {
        this.send({ type: 'ping', clientTimeMs: performance.now() });
      }
    }, 2000);
  }

  private stopPingLoop(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private handleServerMessage(msg: ServerToClientMessage): void {
    switch (msg.type) {
      case 'welcome': {
        this.clientId = msg.clientId;
        this.lanUrls = msg.lanUrls;
        this.rooms = msg.rooms;
        if (this.pendingJoin) {
          this.send({
            type: 'join_room',
            roomId: this.pendingJoin.roomId,
            playerName: this.pendingJoin.playerName,
            team: this.pendingJoin.team,
            seatIndex: this.pendingJoin.seatIndex,
            humanRole: this.pendingJoin.humanRole,
            accessMode: this.pendingJoin.accessMode,
          });
        }
        break;
      }
      case 'room_list': {
        this.rooms = msg.rooms;
        break;
      }
      case 'room_joined': {
        this.clientId = msg.clientId;
        this.roomState = msg.room;
        this.selfPlayer = msg.selfPlayer;
        this.mapDef = msg.mapDef;
        this.mapMeta = msg.mapMeta;
        this.callbacks.onMapLoaded?.(msg.mapDef, msg.mapMeta);
        this.callbacks.onRoomState?.(msg.room, this.selfPlayer, this.lanUrls);
        break;
      }
      case 'room_state': {
        this.roomState = msg.room;
        if (this.clientId) {
          this.selfPlayer = msg.room.players.find((p) => p.clientId === this.clientId) ?? this.selfPlayer;
        }
        if (msg.mapDef && msg.mapMeta) {
          this.mapDef = msg.mapDef;
          this.mapMeta = msg.mapMeta;
          this.callbacks.onMapLoaded?.(msg.mapDef, msg.mapMeta);
        }
        this.callbacks.onRoomState?.(msg.room, this.selfPlayer, this.lanUrls);
        break;
      }
      case 'map_definition': {
        this.mapDef = msg.mapDef;
        this.mapMeta = msg.mapMeta;
        if (this.roomState && this.roomState.roomId === msg.roomId) {
          this.roomState = {
            ...this.roomState,
            config: {
              ...this.roomState.config,
              mapId: msg.mapId,
            },
          };
        }
        this.callbacks.onMapLoaded?.(msg.mapDef, msg.mapMeta);
        break;
      }
      case 'tick_frame': {
        this.lastTickFrame = msg;
        this.callbacks.onTickFrame?.(msg);
        break;
      }
      case 'commander_callout': {
        this.callbacks.onCommanderCallout?.(msg.callout);
        break;
      }
      case 'pong': {
        const rtt = Math.max(0, Math.round(performance.now() - msg.clientTimeMs));
        this.pingMs = rtt;
        this.callbacks.onPingUpdate?.(rtt);
        break;
      }
      case 'error': {
        this.callbacks.onError?.(msg.code, msg.message);
        break;
      }
    }
  }
}
