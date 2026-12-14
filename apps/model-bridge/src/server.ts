import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  BUILTIN_MAP_CATALOG,
  DEFAULT_BRIDGE_PORT,
  PROTOCOL_VERSION,
  VISUAL_THEME_IDS,
  decodeBinaryRgbFrame,
  type ClientMessage,
  type ServerMessage,
  type WelcomeMessage,
} from './protocol.js';
import { ModelBridgeSessionManager, type ClientConnection } from './sessionManager.js';

export interface ModelBridgeServerOptions {
  host?: string;
  port?: number;
  /** Optional TCP NDJSON port (0 or omitted disables TCP NDJSON server). */
  tcpPort?: number;
  quiet?: boolean;
}

export interface ModelBridgeServerHandle {
  readonly host: string;
  readonly port: number;
  readonly tcpPort: number | null;
  readonly wsUrl: string;
  readonly tcpUrl: string | null;
  readonly sessionManager: ModelBridgeSessionManager;
  close(): Promise<void>;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export async function startModelBridgeServer(
  options: ModelBridgeServerOptions = {},
): Promise<ModelBridgeServerHandle> {
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const requestedPort =
    options.port !== undefined
      ? options.port
      : Number(process.env.PORT ?? DEFAULT_BRIDGE_PORT);
  const requestedTcpPort =
    options.tcpPort !== undefined
      ? options.tcpPort
      : process.env.TCP_PORT
        ? Number(process.env.TCP_PORT)
        : 0;
  const quiet = Boolean(options.quiet);

  const sessionManager = new ModelBridgeSessionManager();
  let nextClientSeq = 1;

  const transports: Array<'ws' | 'tcp_ndjson'> =
    requestedTcpPort > 0 ? ['ws', 'tcp_ndjson'] : ['ws'];

  const welcomePayload: WelcomeMessage = {
    type: 'welcome',
    protocolVersion: PROTOCOL_VERSION,
    serverCapabilities: {
      controlModes: ['centralized_team', 'decentralized_agents', 'bot_recorder'],
      accessModes: ['god_structured', 'team_structured', 'multimodal_nonintrusive'],
      visualThemes: [...VISUAL_THEME_IDS],
      builtinMaps: BUILTIN_MAP_CATALOG.map((m) => m.id),
      binaryRgbFrames: true,
      transports,
    },
  };

  // 1. Primary low-latency WebSocket server (JSON + binary FRM1 RGB frames)
  const wss = new WebSocketServer({
    host,
    port: requestedPort,
    perMessageDeflate: false,
    maxPayload: 64 * 1024 * 1024, // allow large replay exports / RGB frames
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      wss.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      wss.off('error', onError);
      resolve();
    };
    wss.once('error', onError);
    wss.once('listening', onListening);
  });

  const wsAddress = wss.address();
  const actualPort =
    typeof wsAddress === 'object' && wsAddress !== null ? wsAddress.port : requestedPort;

  wss.on('connection', (ws: WebSocket, req) => {
    const clientId = `ws_${nextClientSeq++}`;
    const urlObj = new URL(req.url ?? '/', `http://${host}:${actualPort}`);
    const boundMatchHint = urlObj.searchParams.get('matchId');

    const conn: ClientConnection = {
      id: clientId,
      supportsBinary: true,
      sendJson(msg: ServerMessage): void {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      },
      sendBinary(buf: Buffer): void {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(buf, { binary: true });
        }
      },
    };

    conn.sendJson(welcomePayload);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        try {
          const buf = rawDataToBuffer(data);
          const packet = decodeBinaryRgbFrame(buf);
          const targetMatchId =
            boundMatchHint ??
            (sessionManager.getActiveMatchCount() === 1 ? sessionManager.getMatchIds()[0] : undefined);
          if (!targetMatchId || !sessionManager.attachExternalRgbFrame(targetMatchId, packet)) {
            conn.sendJson({
              type: 'error',
              code: 'BINARY_FRAME_UNROUTED',
              message:
                'Specify ?matchId=<id> on WS URL (or have 1 active match) when streaming binary RGB frames',
            });
          }
        } catch (err) {
          conn.sendJson({
            type: 'error',
            code: 'INVALID_BINARY_FRAME',
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      try {
        const text = rawDataToBuffer(data).toString('utf8');
        const parsed = JSON.parse(text) as ClientMessage;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
          conn.sendJson({
            type: 'error',
            code: 'INVALID_JSON_MESSAGE',
            message: 'Message must be a JSON object with a string `type` field',
          });
          return;
        }
        sessionManager.handleMessage(conn, parsed);
      } catch (err) {
        conn.sendJson({
          type: 'error',
          code: 'PARSE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });

    ws.on('close', () => {
      sessionManager.handleDisconnect(clientId);
    });

    ws.on('error', () => {
      sessionManager.handleDisconnect(clientId);
    });
  });

  // 2. Optional NDJSON-over-TCP server for zero-overhead raw socket RL clients
  let tcpServer: net.Server | null = null;
  let actualTcpPort: number | null = null;
  const tcpSockets = new Set<net.Socket>();

  if (requestedTcpPort > 0) {
    tcpServer = net.createServer((socket) => {
      socket.setNoDelay(true);
      tcpSockets.add(socket);
      const clientId = `tcp_${nextClientSeq++}`;

      const conn: ClientConnection = {
        id: clientId,
        supportsBinary: false,
        sendJson(msg: ServerMessage): void {
          if (!socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify(msg)}\n`);
          }
        },
      };

      conn.sendJson(welcomePayload);

      let buffer = '';
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line.length > 0) {
            try {
              const parsed = JSON.parse(line) as ClientMessage;
              if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
                conn.sendJson({
                  type: 'error',
                  code: 'INVALID_JSON_MESSAGE',
                  message: 'Message must be a JSON object with a string `type` field',
                });
              } else {
                sessionManager.handleMessage(conn, parsed);
              }
            } catch (err) {
              conn.sendJson({
                type: 'error',
                code: 'PARSE_ERROR',
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }
          newlineIdx = buffer.indexOf('\n');
        }
      });

      const cleanup = (): void => {
        tcpSockets.delete(socket);
        sessionManager.handleDisconnect(clientId);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = tcpServer!;
      const onError = (err: Error): void => {
        srv.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        srv.off('error', onError);
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(requestedTcpPort, host);
    });

    const tcpAddr = tcpServer.address();
    actualTcpPort =
      typeof tcpAddr === 'object' && tcpAddr !== null ? tcpAddr.port : requestedTcpPort;
  }

  const wsUrl = `ws://${host}:${actualPort}`;
  const tcpUrl = actualTcpPort !== null ? `tcp://${host}:${actualTcpPort}` : null;

  if (!quiet) {
    console.log(`[model-bridge] WebSocket server listening on ${wsUrl}`);
    if (tcpUrl) {
      console.log(`[model-bridge] TCP NDJSON server listening on ${tcpUrl}`);
    }
    console.log(
      `[model-bridge] Modes: centralized_team (1->5), decentralized_agents (5->1 each), bot_recorder | Access: god_structured, team_structured, multimodal_nonintrusive | Themes: ${VISUAL_THEME_IDS.length}`,
    );
  }

  return {
    host,
    port: actualPort,
    tcpPort: actualTcpPort,
    wsUrl,
    tcpUrl,
    sessionManager,
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (tcpServer) {
        for (const sock of tcpSockets) {
          sock.destroy();
        }
        tcpSockets.clear();
        await new Promise<void>((resolve) => tcpServer!.close(() => resolve()));
      }
    },
  };
}

// Run directly as CLI entrypoint (`npm run start --workspace=apps/model-bridge`)
const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  startModelBridgeServer()
    .then((handle) => {
      let shuttingDown = false;
      const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n[model-bridge] Received ${signal}, shutting down...`);
        await handle.close();
        process.exit(0);
      };
      process.on('SIGINT', () => {
        void shutdown('SIGINT');
      });
      process.on('SIGTERM', () => {
        void shutdown('SIGTERM');
      });
    })
    .catch((err) => {
      console.error('[model-bridge] Failed to start server:', err);
      process.exit(1);
    });
}
