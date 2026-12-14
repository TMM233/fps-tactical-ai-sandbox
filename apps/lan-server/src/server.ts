import http from 'node:http';
import os from 'node:os';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { BUILTIN_MAP_CATALOG } from '@sandbox/sim-core';
import {
  DEFAULT_LAN_PORT,
  DEFAULT_ROOM_ID,
  LAN_PROTOCOL_VERSION,
  type ClientToServerMessage,
  type LanRoomConfig,
  type LanRoomSummary,
  type ServerToClientMessage,
} from './protocol.js';
import {
  LanRoom,
  listRegisteredBuiltinMapIds,
  validateMapId,
  type RoomClientTransport,
} from './room.js';

const MAX_WS_PAYLOAD_BYTES = 256 * 1024;

export interface LanServerOptions {
  host?: string;
  port?: number;
  defaultRoomConfig?: Partial<LanRoomConfig>;
  quiet?: boolean;
}

export interface LanServerAddressInfo {
  host: string;
  port: number;
  localUrl: string;
  lanUrls: string[];
  lanAddresses: string[];
}

interface ConnectedClient {
  readonly clientId: string;
  readonly ws: WebSocket;
  readonly transport: RoomClientTransport;
  roomId: string | null;
}

function isPrivateLanIpv4(ip: string): boolean {
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

/**
 * Discovers all non-internal IPv4 addresses on local network interfaces so any device
 * on the same Wi-Fi/LAN can connect immediately.
 */
export function discoverLanIPv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const seen = new Set<string>();
  const addresses: string[] = [];

  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const family = entry.family as string | number;
      if (family !== 'IPv4' && family !== 4) continue;
      if (entry.internal) continue;
      if (!entry.address || entry.address === '127.0.0.1') continue;
      if (seen.has(entry.address)) continue;
      seen.add(entry.address);
      addresses.push(entry.address);
    }
  }

  addresses.sort((a, b) => {
    const aPriv = isPrivateLanIpv4(a) ? 0 : 1;
    const bPriv = isPrivateLanIpv4(b) ? 0 : 1;
    if (aPriv !== bPriv) return aPriv - bPriv;
    return a.localeCompare(b);
  });

  return addresses;
}

function sanitizeRoomId(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Authoritative LAN WebSocket multiplayer game server hosting mixed N-Human + M-Bot rooms.
 */
export class LanServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly quiet: boolean;
  private readonly defaultRoomConfig?: Partial<LanRoomConfig>;

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundAddress: LanServerAddressInfo | null = null;

  private rooms = new Map<string, LanRoom>();
  private clients = new Map<string, ConnectedClient>();
  private clientSeq = 0;
  private roomSeq = 0;

  constructor(options: LanServerOptions = {}) {
    this.host = options.host ?? '0.0.0.0';
    this.requestedPort = options.port ?? DEFAULT_LAN_PORT;
    this.quiet = Boolean(options.quiet);
    this.defaultRoomConfig = options.defaultRoomConfig;

    // Pre-create the default room for instant 1-click LAN joins
    this.rooms.set(DEFAULT_ROOM_ID, new LanRoom(DEFAULT_ROOM_ID, this.defaultRoomConfig));
  }

  public getRoom(roomId: string): LanRoom | undefined {
    return this.rooms.get(roomId);
  }

  public listRooms(): LanRoomSummary[] {
    const out: LanRoomSummary[] = [];
    for (const room of this.rooms.values()) {
      out.push(room.getSummary());
    }
    return out;
  }

  public getAddressInfo(): LanServerAddressInfo | null {
    return this.boundAddress ? { ...this.boundAddress, lanUrls: [...this.boundAddress.lanUrls], lanAddresses: [...this.boundAddress.lanAddresses] } : null;
  }

  public async start(): Promise<LanServerAddressInfo> {
    if (this.httpServer) {
      return this.boundAddress!;
    }

    const httpServer = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });

    const wss = new WebSocketServer({
      server: httpServer,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    });

    wss.on('connection', (ws) => {
      this.handleConnection(ws);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(this.requestedPort, this.host);
    });

    const rawAddr = httpServer.address();
    const port =
      rawAddr && typeof rawAddr === 'object' ? rawAddr.port : this.requestedPort;
    const lanAddresses = discoverLanIPv4Addresses();
    const localUrl = `ws://127.0.0.1:${port}`;
    const lanUrls = lanAddresses.map((ip) => `ws://${ip}:${port}`);

    this.httpServer = httpServer;
    this.wss = wss;
    this.boundAddress = {
      host: this.host,
      port,
      localUrl,
      lanUrls,
      lanAddresses,
    };

    if (!this.quiet) {
      this.printStartupBanner(this.boundAddress);
    }

    return this.getAddressInfo()!;
  }

  public async stop(): Promise<void> {
    for (const room of this.rooms.values()) {
      room.dispose();
    }
    this.rooms.clear();

    for (const client of this.clients.values()) {
      try {
        client.ws.terminate();
      } catch {
        // Ignore socket teardown errors
      }
    }
    this.clients.clear();

    const wss = this.wss;
    const httpServer = this.httpServer;
    this.wss = null;
    this.httpServer = null;
    this.boundAddress = null;

    if (wss) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const urlPath = (req.url ?? '/').split('?')[0];
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (urlPath === '/health' || urlPath === '/') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          ok: true,
          service: '@sandbox/lan-server',
          protocolVersion: LAN_PROTOCOL_VERSION,
          address: this.boundAddress,
          defaultRoomId: DEFAULT_ROOM_ID,
          roomCount: this.rooms.size,
          connectedClients: this.clients.size,
          availableMaps: listRegisteredBuiltinMapIds(),
          mapCatalog: BUILTIN_MAP_CATALOG,
        }),
      );
      return;
    }

    if (urlPath === '/rooms') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          ok: true,
          protocolVersion: LAN_PROTOCOL_VERSION,
          rooms: this.listRooms(),
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  }

  private handleConnection(ws: WebSocket): void {
    this.clientSeq += 1;
    const clientId = `client_${this.clientSeq}_${Math.random().toString(36).slice(2, 7)}`;

    const transport: RoomClientTransport = {
      clientId,
      sendJson: (message: ServerToClientMessage) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(message));
        }
      },
      sendRaw: (serializedJson: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(serializedJson);
        }
      },
      isOpen: () => ws.readyState === WebSocket.OPEN,
      bufferedAmount: () => ws.bufferedAmount,
    };

    const client: ConnectedClient = {
      clientId,
      ws,
      transport,
      roomId: null,
    };

    this.clients.set(clientId, client);

    const addr = this.boundAddress;
    const lanUrls = addr
      ? addr.lanUrls.length > 0
        ? [addr.localUrl, ...addr.lanUrls]
        : [addr.localUrl]
      : [];

    transport.sendJson({
      type: 'welcome',
      protocolVersion: LAN_PROTOCOL_VERSION,
      clientId,
      serverTimeMs: Date.now(),
      lanUrls,
      rooms: this.listRooms(),
    });

    ws.on('message', (data) => {
      this.handleRawMessage(client, data);
    });

    ws.on('close', () => {
      this.handleDisconnect(client);
    });

    ws.on('error', () => {
      this.handleDisconnect(client);
    });
  }

  private handleRawMessage(client: ConnectedClient, rawData: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      const text =
        typeof rawData === 'string'
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString('utf8')
            : Array.isArray(rawData)
              ? Buffer.concat(rawData).toString('utf8')
              : Buffer.from(rawData).toString('utf8');
      parsed = JSON.parse(text);
    } catch {
      this.sendError(client, 'INVALID_JSON', 'Message must be valid JSON.');
      return;
    }

    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
      this.sendError(client, 'INVALID_MESSAGE', 'Message must be an object with a string "type".');
      return;
    }

    const msg = parsed as ClientToServerMessage;
    this.dispatchMessage(client, msg);
  }

  private dispatchMessage(client: ConnectedClient, msg: ClientToServerMessage): void {
    switch (msg.type) {
      case 'ping': {
        client.transport.sendJson({
          type: 'pong',
          clientTimeMs: Number.isFinite(msg.clientTimeMs) ? msg.clientTimeMs : 0,
          serverTimeMs: Date.now(),
        });
        return;
      }

      case 'list_rooms': {
        client.transport.sendJson({
          type: 'room_list',
          rooms: this.listRooms(),
        });
        return;
      }

      case 'create_room': {
        this.roomSeq += 1;
        const requestedId = sanitizeRoomId(msg.roomId) ?? `room_${this.roomSeq}`;
        if (this.rooms.has(requestedId)) {
          this.sendError(
            client,
            'ROOM_EXISTS',
            `Room "${requestedId}" already exists. Use join_room to join it.`,
          );
          return;
        }
        let createConfig = msg.config;
        if (msg.config?.mapId !== undefined) {
          const mapCheck = validateMapId(msg.config.mapId);
          if (!mapCheck.ok) {
            this.sendError(client, mapCheck.code, mapCheck.message);
            return;
          }
          createConfig = { ...msg.config, mapId: mapCheck.mapId };
        }
        const room = new LanRoom(requestedId, createConfig);
        this.rooms.set(requestedId, room);
        this.detachClientFromCurrentRoom(client);

        const joined = room.addClient(client.transport, {
          playerName: msg.playerName,
          team: msg.team,
          seatIndex: msg.seatIndex,
          humanRole: msg.humanRole,
          accessMode: msg.accessMode,
        });
        if (!joined.ok) {
          this.rooms.delete(requestedId);
          room.dispose();
          this.sendError(client, joined.code, joined.message);
          return;
        }
        client.roomId = requestedId;
        return;
      }

      case 'join_room': {
        const targetId = sanitizeRoomId(msg.roomId) ?? DEFAULT_ROOM_ID;
        let room = this.rooms.get(targetId);
        if (!room && targetId === DEFAULT_ROOM_ID) {
          room = new LanRoom(DEFAULT_ROOM_ID, this.defaultRoomConfig);
          this.rooms.set(DEFAULT_ROOM_ID, room);
        }
        if (!room) {
          this.sendError(client, 'ROOM_NOT_FOUND', `Room "${targetId}" does not exist.`);
          return;
        }

        if (client.roomId === targetId) {
          const updated = room.selectSeat(
            client.clientId,
            msg.team ?? 'CT',
            msg.seatIndex,
            msg.humanRole,
            msg.accessMode,
            msg.playerName,
          );
          if (!updated.ok) {
            this.sendError(client, updated.code, updated.message);
          }
          return;
        }

        this.detachClientFromCurrentRoom(client);
        const joined = room.addClient(client.transport, {
          playerName: msg.playerName,
          team: msg.team,
          seatIndex: msg.seatIndex,
          humanRole: msg.humanRole,
          accessMode: msg.accessMode,
        });
        if (!joined.ok) {
          this.sendError(client, joined.code, joined.message);
          return;
        }
        client.roomId = targetId;
        return;
      }

      case 'leave_room': {
        this.detachClientFromCurrentRoom(client);
        client.transport.sendJson({
          type: 'room_list',
          rooms: this.listRooms(),
        });
        return;
      }

      default:
        break;
    }

    // All remaining messages require an active room membership
    const room = client.roomId ? this.rooms.get(client.roomId) : undefined;
    if (!room) {
      this.sendError(
        client,
        'NOT_IN_ROOM',
        `Join or create a room before sending "${msg.type}".`,
      );
      return;
    }

    switch (msg.type) {
      case 'configure_room': {
        const res = room.configureRoom(msg.config ?? {});
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'select_seat': {
        const res = room.selectSeat(
          client.clientId,
          msg.team,
          msg.seatIndex,
          msg.humanRole,
          msg.accessMode,
          msg.playerName,
        );
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'set_human_role': {
        const res = room.setHumanRole(client.clientId, msg.humanRole);
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'set_access_mode': {
        const res = room.setAccessMode(client.clientId, msg.accessMode);
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'start_match': {
        room.startMatch();
        return;
      }

      case 'pause_match': {
        room.setPaused(Boolean(msg.paused));
        return;
      }

      case 'set_time_scale': {
        room.setTimeScale(msg.timeScale);
        return;
      }

      case 'step_tick': {
        room.stepTicks(msg.steps ?? 1);
        return;
      }

      case 'reset_match': {
        const res = room.resetMatch(msg.seed, msg.config);
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'input': {
        const res = room.handlePlayerInput(client.clientId, msg.action ?? {}, msg.seq);
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'commander_order':
      case 'human_igl_command': {
        const res = room.handleCommanderOrder(client.clientId, msg.order);
        if (!res.ok) this.sendError(client, res.code, res.message);
        return;
      }

      case 'spectate_cycle': {
        room.cycleSpectateTeammate(client.clientId, msg.direction === -1 ? -1 : 1);
        return;
      }

      default: {
        const unknownType = (msg as { type?: unknown }).type;
        this.sendError(
          client,
          'UNKNOWN_MESSAGE_TYPE',
          `Unsupported message type "${String(unknownType)}".`,
        );
      }
    }
  }

  private detachClientFromCurrentRoom(client: ConnectedClient): void {
    if (!client.roomId) return;
    const roomId = client.roomId;
    client.roomId = null;
    const room = this.rooms.get(roomId);
    if (!room) return;
    room.removeClient(client.clientId);
    if (room.clientCount === 0 && roomId !== DEFAULT_ROOM_ID) {
      room.dispose();
      this.rooms.delete(roomId);
    }
  }

  private handleDisconnect(client: ConnectedClient): void {
    if (!this.clients.has(client.clientId)) return;
    this.clients.delete(client.clientId);
    this.detachClientFromCurrentRoom(client);
  }

  private sendError(client: ConnectedClient, code: string, message: string): void {
    client.transport.sendJson({
      type: 'error',
      code,
      message,
    });
  }

  private printStartupBanner(info: LanServerAddressInfo): void {
    console.log('');
    console.log('==============================================================');
    console.log('  FPS AI Sandbox — Authoritative LAN Multiplayer Game Server  ');
    console.log('==============================================================');
    console.log(`  Bind Address : ${info.host}:${info.port}`);
    console.log(`  Default Room : "${DEFAULT_ROOM_ID}" (1-click LAN join ready)`);
    console.log(`  Local WS URL : ${info.localUrl}`);
    if (info.lanUrls.length > 0) {
      console.log('  LAN WS URLs  :');
      for (const url of info.lanUrls) {
        console.log(`    -> ${url}`);
      }
    } else {
      console.log('  LAN WS URLs  : (no external IPv4 LAN interface detected)');
    }
    console.log(`  Health Check : http://127.0.0.1:${info.port}/health`);
    console.log('==============================================================');
    console.log('');
  }
}

function isDirectCliEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectCliEntry()) {
  const portEnv = process.env.PORT;
  const parsedPort = portEnv !== undefined ? Number(portEnv) : DEFAULT_LAN_PORT;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
    ? parsedPort
    : DEFAULT_LAN_PORT;
  const host = process.env.HOST || '0.0.0.0';

  const server = new LanServer({ host, port });
  server.start().catch((err) => {
    console.error('[lan-server] Failed to start:', err);
    process.exit(1);
  });

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}
