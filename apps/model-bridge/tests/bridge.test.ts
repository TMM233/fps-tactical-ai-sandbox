import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { WebSocket, type RawData } from 'ws';
import {
  BUILTIN_MAP_CATALOG,
  DEFAULT_REWARD_WEIGHTS,
  RewardTracker,
  VISUAL_THEME_IDS,
  decodeBinaryRgbFrame,
  encodeBinaryRgbFrame,
  getVisualThemePalette,
  pickThemeForRound,
  renderHeadlessFirstPersonRgb,
  startModelBridgeServer,
  type BotRecorderStepObsMessage,
  type CentralizedStepObsMessage,
  type ClientMessage,
  type DecentralizedStepObsMessage,
  type ExportReplayResponseMessage,
  type MatchCreatedMessage,
  type MatchSummaryMessage,
  type RegisteredMessage,
  type SerializedMultimodalObservation,
  type ServerMessage,
  type VisualThemeId,
} from '../src/index.js';
import { SimulationEngine } from '@sandbox/sim-core';
import { BotMatchOrchestrator, createTeamProfile } from '@sandbox/ai-bots';

interface ReceivedPacket {
  kind: 'json' | 'binary';
  json?: ServerMessage;
  binary?: Buffer;
}

class TestWsClient {
  private readonly ws: WebSocket;
  private queue: ReceivedPacket[] = [];
  private waiters: Array<(pkt: ReceivedPacket) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const pkt: ReceivedPacket = isBinary
        ? { kind: 'binary', binary: buf }
        : { kind: 'json', json: JSON.parse(buf.toString('utf8')) as ServerMessage };
      const waiter = this.waiters.shift();
      if (waiter) waiter(pkt);
      else this.queue.push(pkt);
    });
  }

  static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    const client = new TestWsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    const welcome = await client.nextJson();
    assert.equal(welcome.type, 'welcome');
    return client;
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  async nextPacket(timeoutMs = 5000): Promise<ReceivedPacket> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    return new Promise<ReceivedPacket>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onPacket);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket packet after ${timeoutMs}ms`));
      }, timeoutMs);
      const onPacket = (pkt: ReceivedPacket): void => {
        clearTimeout(timer);
        resolve(pkt);
      };
      this.waiters.push(onPacket);
    });
  }

  async nextJson<T extends ServerMessage = ServerMessage>(timeoutMs = 5000): Promise<T> {
    const pkt = await this.nextPacket(timeoutMs);
    assert.equal(pkt.kind, 'json', `Expected JSON packet, got binary`);
    return pkt.json as T;
  }

  async nextBinary(timeoutMs = 5000): Promise<Buffer> {
    const pkt = await this.nextPacket(timeoutMs);
    assert.equal(pkt.kind, 'binary', `Expected binary packet, got JSON: ${JSON.stringify(pkt.json)}`);
    return pkt.binary!;
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

test('binary RGB frame codec roundtrip', () => {
  const width = 16;
  const height = 8;
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = i & 0xff;

  const encoded = encodeBinaryRgbFrame({
    tick: 128,
    agentId: 7,
    width,
    height,
    channels: 3,
    flags: 0,
    pixels,
  });
  const decoded = decodeBinaryRgbFrame(encoded);
  assert.equal(decoded.tick, 128);
  assert.equal(decoded.agentId, 7);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.equal(decoded.channels, 3);
  assert.deepEqual(Buffer.from(decoded.pixels), Buffer.from(pixels));
});

test('Mode 1 (centralized_team): 1 external model controls 5 T agents vs structured CT bots', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const client = await TestWsClient.connect(server.wsUrl);
  try {
    client.send({
      type: 'create_match',
      mode: 'centralized_team',
      accessMode: 'team_structured',
      decisionStride: 4,
      maxTicks: 64,
      ctPreset: 'structured',
      tPreset: 'adaptive',
      config: { seed: 20261213, mode: 'bomb_defusal', teamSize: 5, recordReplay: true },
    });
    const created = await client.nextJson<MatchCreatedMessage>();
    assert.equal(created.type, 'match_created');
    assert.deepEqual(created.agentIds.CT, [0, 1, 2, 3, 4]);
    assert.deepEqual(created.agentIds.T, [5, 6, 7, 8, 9]);

    client.send({
      type: 'register_team',
      matchId: created.matchId,
      team: 'T',
      accessMode: 'team_structured',
      modelName: 'test-centralized-ppo',
    });
    const reg = await client.nextJson<RegisteredMessage>();
    assert.equal(reg.type, 'registered');
    assert.equal(reg.role, 'team');
    assert.deepEqual(reg.agentIds, [5, 6, 7, 8, 9]);

    client.send({ type: 'reset', matchId: created.matchId, seed: 20261213 });
    let obsMsg = await client.nextJson<CentralizedStepObsMessage>();
    assert.equal(obsMsg.type, 'step_obs');
    assert.equal(obsMsg.mode, 'centralized_team');
    assert.equal(obsMsg.tick, 0);
    assert.equal(obsMsg.done, false);
    assert.deepEqual(Object.keys(obsMsg.agents).sort(), ['5', '6', '7', '8', '9']);
    assert.deepEqual(obsMsg.info.externalControlledAgentIds, [5, 6, 7, 8, 9]);
    assert.deepEqual(obsMsg.info.botControlledAgentIds, [0, 1, 2, 3, 4]);

    let steps = 0;
    while (!obsMsg.done) {
      const actions: Record<string, { moveForward: number; turnYaw: number; fire: boolean }> = {};
      for (const key of Object.keys(obsMsg.agents)) {
        actions[key] = { moveForward: 0.9, turnYaw: 0.02, fire: false };
      }
      client.send({
        type: 'step_actions',
        matchId: created.matchId,
        tick: obsMsg.tick,
        actions,
      });
      obsMsg = await client.nextJson<CentralizedStepObsMessage>();
      assert.equal(obsMsg.type, 'step_obs');
      steps += 1;
    }

    assert.equal(steps, 16); // 64 ticks / stride 4
    assert.equal(obsMsg.tick, 64);
    assert.equal(obsMsg.truncated, true);

    client.send({ type: 'get_summary', matchId: created.matchId });
    const summaryMsg = await client.nextJson<MatchSummaryMessage>();
    assert.equal(summaryMsg.type, 'match_summary');
    assert.equal(summaryMsg.summary.ticksSimulated, 64);
    assert.equal(summaryMsg.summary.decisionSteps, 16);

    client.send({ type: 'export_replay', matchId: created.matchId });
    const replayMsg = await client.nextJson<ExportReplayResponseMessage>();
    assert.equal(replayMsg.type, 'export_replay');
    assert.equal(replayMsg.replay.frames.length, 64);
  } finally {
    await client.close();
    await server.close();
  }
});

test('Mode 2 (decentralized_agents): 5 independent clients control CT 0..4 vs adaptive T bots', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const controller = await TestWsClient.connect(server.wsUrl);
  const agentClients: TestWsClient[] = [];
  try {
    controller.send({
      type: 'create_match',
      mode: 'decentralized_agents',
      accessMode: 'team_structured',
      decisionStride: 4,
      maxTicks: 48,
      ctPreset: 'structured',
      tPreset: 'adaptive',
      expectedAgentIds: [0, 1, 2, 3, 4],
      autoStart: true,
      config: { seed: 4242, mode: 'bomb_defusal', teamSize: 5 },
    });
    const created = await controller.nextJson<MatchCreatedMessage>();
    assert.equal(created.type, 'match_created');

    for (let id = 0; id < 5; id++) {
      const c = await TestWsClient.connect(server.wsUrl);
      agentClients.push(c);
      c.send({
        type: 'register_agent',
        matchId: created.matchId,
        agentId: id,
        accessMode: 'team_structured',
        modelName: `indep-model-${id}`,
      });
      const reg = await c.nextJson<RegisteredMessage>();
      assert.equal(reg.type, 'registered');
      assert.deepEqual(reg.agentIds, [id]);
      assert.equal(reg.readyToStep, id === 4);
    }

    // All 5 clients receive strictly isolated initial obs (tick 0) simultaneously
    const runAgentLoop = async (id: number, client: TestWsClient): Promise<number> => {
      let msg = await client.nextJson<DecentralizedStepObsMessage>();
      assert.equal(msg.type, 'step_obs');
      assert.equal(msg.mode, 'decentralized_agents');
      assert.equal(msg.agentId, id);
      assert.equal(msg.obs.accessMode, 'team_structured');
      if (msg.obs.accessMode === 'team_structured') {
        assert.equal(msg.obs.self.id, id);
        // Zero hidden enemy leakage: at tick 0 in spawn, CT cannot see T or T's hidden bomb site
        assert.equal(msg.obs.visibleEnemies.length, 0);
        assert.equal(msg.info.bombSite, null);
      }

      let steps = 0;
      while (!msg.done) {
        client.send({
          type: 'agent_action',
          matchId: created.matchId,
          agentId: id,
          tick: msg.tick,
          action: { moveForward: 0.7, turnYaw: (id - 2) * 0.02 },
        });
        msg = await client.nextJson<DecentralizedStepObsMessage>();
        assert.equal(msg.agentId, id);
        steps += 1;
      }
      return steps;
    };

    const stepCounts = await Promise.all(
      agentClients.map((c, idx) => runAgentLoop(idx, c)),
    );
    assert.deepEqual(stepCounts, [12, 12, 12, 12, 12]);

    controller.send({ type: 'get_summary', matchId: created.matchId });
    const summaryMsg = await controller.nextJson<MatchSummaryMessage>();
    assert.equal(summaryMsg.summary.ticksSimulated, 48);
    assert.deepEqual(summaryMsg.summary.externalControlledAgentIds, [0, 1, 2, 3, 4]);
    assert.deepEqual(summaryMsg.summary.botControlledAgentIds, [5, 6, 7, 8, 9]);
  } finally {
    await Promise.all(agentClients.map((c) => c.close()));
    await controller.close();
    await server.close();
  }
});

test('Access modes: god_structured & multimodal_nonintrusive with binary FRM1 RGB frames', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const cGod = await TestWsClient.connect(server.wsUrl);
  const cMm = await TestWsClient.connect(server.wsUrl);
  try {
    cGod.send({
      type: 'create_match',
      mode: 'decentralized_agents',
      accessMode: 'team_structured',
      decisionStride: 2,
      maxTicks: 4,
      expectedAgentIds: [0, 5],
      autoStart: true,
      config: { seed: 9001, teamSize: 5 },
      multimodal: {
        width: 16,
        height: 12,
        sampleRate: 22050,
        binaryFrames: true,
        syntheticHeadlessRgb: true,
      },
    });
    const created = await cGod.nextJson<MatchCreatedMessage>();

    cGod.send({
      type: 'register_agent',
      matchId: created.matchId,
      agentId: 0,
      accessMode: 'god_structured',
    });
    await cGod.nextJson<RegisteredMessage>();

    cMm.send({
      type: 'register_agent',
      matchId: created.matchId,
      agentId: 5,
      accessMode: 'multimodal_nonintrusive',
      binaryFrames: true,
    });
    await cMm.nextJson<RegisteredMessage>();

    const godObs = await cGod.nextJson<DecentralizedStepObsMessage>();
    assert.equal(godObs.obs.accessMode, 'god_structured');
    if (godObs.obs.accessMode === 'god_structured') {
      assert.equal(godObs.obs.world.agents.length, 10);
    }

    const mmObs = await cMm.nextJson<DecentralizedStepObsMessage>();
    assert.equal(mmObs.obs.accessMode, 'multimodal_nonintrusive');
    const mm = mmObs.obs as SerializedMultimodalObservation;
    assert.equal(mm.rgbEncoding, 'binary_frame');
    assert.equal(mm.width, 16);
    assert.equal(mm.height, 12);
    assert.equal(mmObs.info.bombStatus, undefined);
    assert.equal(mmObs.info.bombSite, undefined);

    const binBuf = await cMm.nextBinary();
    const frame = decodeBinaryRgbFrame(binBuf);
    assert.equal(frame.agentId, 5);
    assert.equal(frame.width, 16);
    assert.equal(frame.height, 12);
    assert.equal(frame.channels, 3);
    assert.equal(frame.pixels.byteLength, 16 * 12 * 3);
  } finally {
    await cGod.close();
    await cMm.close();
    await server.close();
  }
});

test('Graceful mid-match disconnect returns released seat to Rule Bots without deadlocking peers', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const c0 = await TestWsClient.connect(server.wsUrl);
  const c1 = await TestWsClient.connect(server.wsUrl);
  try {
    c0.send({
      type: 'create_match',
      mode: 'decentralized_agents',
      decisionStride: 2,
      maxTicks: 8,
      expectedAgentIds: [0, 1],
      autoStart: true,
      config: { seed: 77, teamSize: 5 },
    });
    const created = await c0.nextJson<MatchCreatedMessage>();

    c0.send({ type: 'register_agent', matchId: created.matchId, agentId: 0 });
    await c0.nextJson<RegisteredMessage>();
    c1.send({ type: 'register_agent', matchId: created.matchId, agentId: 1 });
    await c1.nextJson<RegisteredMessage>();

    let obs0 = await c0.nextJson<DecentralizedStepObsMessage>();
    await c1.nextJson<DecentralizedStepObsMessage>();

    // c0 submits tick 0 action, then c1 abruptly disconnects!
    c0.send({
      type: 'agent_action',
      matchId: created.matchId,
      agentId: 0,
      tick: obs0.tick,
      action: { moveForward: 1 },
    });
    await c1.close();

    // c0 should immediately receive tick 2 obs because seat 1 returned to Rule Bots!
    obs0 = await c0.nextJson<DecentralizedStepObsMessage>();
    assert.equal(obs0.tick, 2);
    assert.deepEqual(obs0.info.externalControlledAgentIds, [0]);
  } finally {
    await c0.close();
    await c1.close();
    await server.close();
  }
});

test('Mode 1 (centralized_team): Model vs Model (CT model vs T model) + RewardTracker combat rewards', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const ctClient = await TestWsClient.connect(server.wsUrl);
  const tClient = await TestWsClient.connect(server.wsUrl);
  try {
    ctClient.send({
      type: 'create_match',
      mode: 'centralized_team',
      accessMode: 'team_structured',
      decisionStride: 4,
      maxTicks: 20,
      expectedTeams: ['CT', 'T'],
      autoStart: true,
      config: { seed: 1337, mode: 'tdm', teamSize: 3 },
    });
    const created = await ctClient.nextJson<MatchCreatedMessage>();

    ctClient.send({ type: 'register_team', matchId: created.matchId, team: 'CT' });
    const regCt = await ctClient.nextJson<RegisteredMessage>();
    assert.equal(regCt.readyToStep, false);
    assert.deepEqual(regCt.waitingFor.teams, ['T']);

    tClient.send({ type: 'register_team', matchId: created.matchId, team: 'T' });
    const regT = await tClient.nextJson<RegisteredMessage>();
    assert.equal(regT.readyToStep, true);

    let obsCt = await ctClient.nextJson<CentralizedStepObsMessage>();
    let obsT = await tClient.nextJson<CentralizedStepObsMessage>();
    assert.deepEqual(obsCt.info.botControlledAgentIds, []);
    assert.deepEqual(obsCt.info.externalControlledAgentIds, [0, 1, 2, 3, 4, 5]);

    while (!obsCt.done) {
      const ctActions: Record<string, { moveForward: number }> = {};
      for (const k of Object.keys(obsCt.agents)) ctActions[k] = { moveForward: 0.5 };
      const tActions: Record<string, { moveForward: number }> = {};
      for (const k of Object.keys(obsT.agents)) tActions[k] = { moveForward: 0.5 };

      ctClient.send({ type: 'step_actions', matchId: created.matchId, tick: obsCt.tick, actions: ctActions });
      tClient.send({ type: 'step_actions', matchId: created.matchId, tick: obsT.tick, actions: tActions });

      [obsCt, obsT] = await Promise.all([
        ctClient.nextJson<CentralizedStepObsMessage>(),
        tClient.nextJson<CentralizedStepObsMessage>(),
      ]);
    }
    assert.equal(obsCt.tick, 20);
    assert.equal(obsT.tick, 20);
  } finally {
    await ctClient.close();
    await tClient.close();
    await server.close();
  }

  // Verify RewardTracker records exact damage/kill/death rewards over real bot combat
  const engine = new SimulationEngine({ seed: 20261213, mode: 'bomb_defusal', teamSize: 5, recordReplay: false });
  const orch = new BotMatchOrchestrator({
    mapMeta: engine.mapMeta,
    ctProfile: createTeamProfile('structured', 'CT'),
    tProfile: createTeamProfile('adaptive', 'T'),
    seed: 20261213,
  });
  const tracker = new RewardTracker(DEFAULT_REWARD_WEIGHTS);
  tracker.reset(engine.getWorldState());

  const ids = engine.getAgentIds();
  const teamById = new Map(engine.getWorldState().agents.map((a) => [a.id, a.team] as const));
  let totalDamageTracked = 0;
  let totalKillsTracked = 0;
  let totalDeathsTracked = 0;

  for (let stride = 0; stride < 640; stride++) {
    tracker.beginStride(ids);
    for (let k = 0; k < 4; k++) {
      const obsMap = new Map(ids.map((id) => [id, engine.getTeamStructuredObservation(id)] as const));
      const botOut = orch.stepBots(obsMap);
      engine.step(botOut.actions, botOut.traces);
      tracker.recordTick(engine.getWorldState());
    }
    const res = tracker.finishStride(teamById);
    for (const bd of Object.values(res.breakdownByAgentId)) {
      totalDamageTracked += bd.damageDealtHp;
      totalKillsTracked += bd.kills;
      totalDeathsTracked += bd.deaths;
    }
    if (stride >= 319 && totalKillsTracked >= 2) break;
  }
  const finalWorld = engine.getWorldState();
  const engineKills = finalWorld.agents.reduce((sum, a) => sum + a.kills, 0);
  assert.ok(engineKills > 0, 'Expected real bot combat kills within 2560 ticks');
  assert.equal(totalKillsTracked, engineKills, 'Tracked kills should match engine kills exactly');
  assert.equal(totalDeathsTracked, engineKills, 'Tracked deaths should match engine kills');
  assert.ok(totalDamageTracked >= engineKills * 100 - 1e-3, 'Expected full enemy damage attribution');
});

test('Optional TCP NDJSON transport supports ping and match lifecycle', async () => {
  const server = await startModelBridgeServer({ port: 0, tcpPort: 18767, quiet: true });
  try {
    assert.equal(server.tcpPort, 18767);
    const lines: ServerMessage[] = [];
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: 18767 });
      let buf = '';
      sock.on('error', reject);
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            lines.push(JSON.parse(line) as ServerMessage);
            if (lines.length === 1) {
              sock.write(`${JSON.stringify({ type: 'ping', requestId: 'p1' })}\n`);
            } else if (lines.length === 2) {
              sock.end();
              resolve();
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    assert.equal(lines[0]?.type, 'welcome');
    assert.equal(lines[1]?.type, 'pong');
  } finally {
    await server.close();
  }
});

test('8-Style Headless RGB Theme Engine: distinct per-theme FRM1 frames & 100% deterministic', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const client = await TestWsClient.connect(server.wsUrl);
  try {
    const framesByTheme = new Map<VisualThemeId, Buffer>();

    for (const theme of VISUAL_THEME_IDS) {
      client.send({
        type: 'create_match',
        mode: 'bot_recorder',
        accessMode: 'multimodal_nonintrusive',
        visualTheme: theme,
        decisionStride: 2,
        maxTicks: 4,
        recordedAgentIds: [0],
        includeStructuredObs: false,
        config: { seed: 20261213, mapId: 'sandstone_dual', teamSize: 5 },
        multimodal: { width: 48, height: 32, binaryFrames: true, syntheticHeadlessRgb: true },
      });
      const created = await client.nextJson<MatchCreatedMessage>();
      assert.equal(created.visualTheme, theme);
      assert.equal(created.activeVisualTheme, theme);
      assert.equal(created.mapId, 'sandstone_dual');

      client.send({ type: 'reset', matchId: created.matchId, seed: 20261213 });
      const obs0 = await client.nextJson<BotRecorderStepObsMessage>();
      assert.equal(obs0.info.activeVisualTheme, theme);
      assert.equal(obs0.info.mapId, 'sandstone_dual');
      const bin0 = await client.nextBinary();
      const decoded0 = decodeBinaryRgbFrame(bin0);
      assert.equal(decoded0.width, 48);
      assert.equal(decoded0.height, 32);
      assert.equal(decoded0.channels, 3);
      assert.equal(decoded0.pixels.byteLength, 48 * 32 * 3);

      // Verify exact bit-level determinism on repeated reset with same seed+theme
      client.send({ type: 'reset', matchId: created.matchId, seed: 20261213 });
      await client.nextJson<BotRecorderStepObsMessage>();
      const binRepeat = await client.nextBinary();
      assert.deepEqual(binRepeat, bin0, `Theme ${theme} must be 100% bit-identical for same seed`);

      framesByTheme.set(theme, Buffer.from(decoded0.pixels));

      client.send({ type: 'close_match', matchId: created.matchId });
      await client.nextJson();
    }

    // Verify all 28 theme pairs differ meaningfully in mean absolute RGB difference
    for (let i = 0; i < VISUAL_THEME_IDS.length; i++) {
      for (let j = i + 1; j < VISUAL_THEME_IDS.length; j++) {
        const aId = VISUAL_THEME_IDS[i]!;
        const bId = VISUAL_THEME_IDS[j]!;
        const bufA = framesByTheme.get(aId)!;
        const bufB = framesByTheme.get(bId)!;
        let absDiff = 0;
        for (let k = 0; k < bufA.length; k++) {
          absDiff += Math.abs(bufA[k]! - bufB[k]!);
        }
        const meanDiff = absDiff / bufA.length;
        assert.ok(
          meanDiff >= 4.0,
          `Expected themes ${aId} vs ${bId} to differ clearly (got mean pixel diff ${meanDiff.toFixed(2)})`,
        );
      }
    }
  } finally {
    await client.close();
    await server.close();
  }

  // Direct software raycaster check: non-flat 3D scene with multiple brightness values
  const eng = new SimulationEngine({ seed: 101, teamSize: 5, recordReplay: false });
  const w = eng.getWorldState();
  const rgb = renderHeadlessFirstPersonRgb(eng.map, w, w.agents[0]!, 32, 24, 'cyberpunk');
  const uniqueBytes = new Set<number>();
  for (let i = 0; i < rgb.length; i++) uniqueBytes.add(rgb[i]!);
  assert.ok(uniqueBytes.size > 15, 'Expected rich multi-shaded 3D software-raycasted RGB output');
});

test('randomizeThemePerRound deterministically rotates themes across rounds', async () => {
  const subset: readonly VisualThemeId[] = ['sandstone', 'cyberpunk', 'valorant', 'apex'];
  const seq1 = [1, 2, 3, 4, 5, 6].map((r) => pickThemeForRound(777, r, subset));
  const seq2 = [1, 2, 3, 4, 5, 6].map((r) => pickThemeForRound(777, r, subset));
  assert.deepEqual(seq1, seq2, 'pickThemeForRound must be deterministic for same seed');
  assert.equal(new Set(seq1.slice(0, 4)).size, 4, 'First full cycle must visit every theme in subset');

  // Verify live multi-round match transitions activeVisualTheme cleanly across rounds
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const client = await TestWsClient.connect(server.wsUrl);
  try {
    client.send({
      type: 'create_match',
      mode: 'bot_recorder',
      accessMode: 'team_structured',
      randomizeThemePerRound: true,
      availableThemes: subset,
      decisionStride: 16,
      maxTicks: 1200,
      recordedAgentIds: [0],
      config: {
        seed: 777,
        mode: 'bomb_defusal',
        teamSize: 2,
        maxRounds: 4,
        roundTimeSeconds: 4, // short round timer forces rapid round transitions!
      },
    });
    const created = await client.nextJson<MatchCreatedMessage>();
    assert.equal(created.randomizeThemePerRound, true);
    assert.equal(created.activeVisualTheme, pickThemeForRound(777, 1, subset));

    client.send({ type: 'reset', matchId: created.matchId, seed: 777 });
    let msg = await client.nextJson<BotRecorderStepObsMessage>();
    const themeByRound = new Map<number, VisualThemeId>();
    themeByRound.set(msg.info.round, msg.info.activeVisualTheme);

    while (!msg.done) {
      client.send({ type: 'step_record', matchId: created.matchId, tick: msg.tick });
      msg = await client.nextJson<BotRecorderStepObsMessage>();
      themeByRound.set(msg.info.round, msg.info.activeVisualTheme);
    }

    assert.ok(themeByRound.size >= 3, `Expected >=3 rounds played, got ${themeByRound.size}`);
    for (const [roundNum, theme] of themeByRound.entries()) {
      assert.equal(theme, pickThemeForRound(777, roundNum, subset));
    }

    client.send({ type: 'get_summary', matchId: created.matchId });
    const summaryMsg = await client.nextJson<MatchSummaryMessage>();
    assert.ok(summaryMsg.summary.themesVisited.length >= 3);
  } finally {
    await client.close();
    await server.close();
  }
});

test('bot_recorder mode emits non-trivial teacherActions, FRM1 RGB frames, and structured obs', async () => {
  const server = await startModelBridgeServer({ port: 0, quiet: true });
  const client = await TestWsClient.connect(server.wsUrl);
  try {
    client.send({
      type: 'create_match',
      mode: 'bot_recorder',
      accessMode: 'multimodal_nonintrusive',
      visualTheme: 'valorant',
      decisionStride: 4,
      maxTicks: 32,
      recordedAgentIds: [0, 5],
      includeStructuredObs: true,
      ctPreset: 'structured',
      tPreset: 'adaptive',
      config: { seed: 20261215, mode: 'bomb_defusal', teamSize: 5 },
      multimodal: { width: 32, height: 24, binaryFrames: true, syntheticHeadlessRgb: true },
    });
    const created = await client.nextJson<MatchCreatedMessage>();
    assert.equal(created.mode, 'bot_recorder');

    client.send({ type: 'reset', matchId: created.matchId, seed: 20261215 });
    let msg = await client.nextJson<BotRecorderStepObsMessage>();
    assert.equal(msg.mode, 'bot_recorder');
    assert.equal(msg.tick, 0);
    assert.equal(msg.teacherActions, undefined);
    assert.ok(msg.structuredAgents?.['0'] && msg.structuredAgents?.['5']);
    // 2 binary RGB frames follow tick 0
    const f0 = decodeBinaryRgbFrame(await client.nextBinary());
    const f5 = decodeBinaryRgbFrame(await client.nextBinary());
    assert.deepEqual([f0.agentId, f5.agentId], [0, 5]);

    let nonTrivialActions = 0;
    let totalFrames = 2;

    while (!msg.done) {
      client.send({ type: 'step_record', matchId: created.matchId, tick: msg.tick });
      msg = await client.nextJson<BotRecorderStepObsMessage>();
      const b0 = decodeBinaryRgbFrame(await client.nextBinary());
      const b5 = decodeBinaryRgbFrame(await client.nextBinary());
      assert.equal(b0.pixels.byteLength, 32 * 24 * 3);
      assert.equal(b5.pixels.byteLength, 32 * 24 * 3);
      totalFrames += 2;

      assert.ok(msg.teacherActions, 'Expected teacherActions on stepped bot_recorder frame');
      assert.ok(msg.structuredAgents?.['0'] && msg.structuredAgents?.['5']);
      assert.equal(msg.info.activeVisualTheme, 'valorant');
      assert.equal(msg.info.mapId, 'sandstone_dual');

      for (const key of ['0', '5']) {
        const act = msg.teacherActions![key]!;
        if (
          Math.abs(act.moveForward) > 1e-3 ||
          Math.abs(act.moveRight) > 1e-3 ||
          Math.abs(act.turnYaw) > 1e-3 ||
          act.fire
        ) {
          nonTrivialActions += 1;
        }
      }
    }

    assert.equal(msg.tick, 32);
    assert.equal(totalFrames, 18); // initial + 8 steps * 2 seats
    assert.ok(nonTrivialActions >= 10, `Expected active Rule Bot teacherActions, got ${nonTrivialActions}`);
  } finally {
    await client.close();
    await server.close();
  }
});

test('3-Map Native Biome Palettes: Dust2 tan vs Inferno yellow-red terracotta vs Ancient mossy green across all 8 themes', () => {
  const meanRgb = (buf: Uint8ClampedArray): [number, number, number] => {
    let r = 0;
    let g = 0;
    let b = 0;
    const count = buf.length / 3;
    for (let i = 0; i < buf.length; i += 3) {
      r += buf[i]!;
      g += buf[i + 1]!;
      b += buf[i + 2]!;
    }
    return [r / count, g / count, b / count];
  };

  // 1. Verify palette hue signatures on native `cs2` & `sandstone` themes
  for (const theme of ['sandstone', 'cs2'] as const) {
    const pDust = getVisualThemePalette(theme, 'sandstone_dual');
    const pInf = getVisualThemePalette(theme, 'inferno_tactical');
    const pAnc = getVisualThemePalette(theme, 'ancient_ruins');

    // Inferno terracotta/ochre walls have stronger red-over-blue warmth than Dust2
    const dustWarmth = pDust.materials.sandstone[0] - pDust.materials.sandstone[2];
    const infWarmth = pInf.materials.sandstone[0] - pInf.materials.sandstone[2];
    assert.ok(
      infWarmth > dustWarmth + 20,
      `${theme} inferno_tactical should be warmer terracotta/ochre than Dust2 (${infWarmth} vs ${dustWarmth})`,
    );

    // Ancient mossy temple stone has green channel > red channel on walls & floors!
    assert.ok(
      pAnc.materials.sandstone[1] > pAnc.materials.sandstone[0],
      `${theme} ancient_ruins sandstone walls should read mossy green (G=${pAnc.materials.sandstone[1]} > R=${pAnc.materials.sandstone[0]})`,
    );
    assert.ok(
      pAnc.floor[1] > pAnc.floor[0],
      `${theme} ancient_ruins floor should read mossy green (G=${pAnc.floor[1]} > R=${pAnc.floor[0]})`,
    );
  }

  // 2. Render live first-person frames on all 3 built-in maps and verify distinct RGB statistics + 8-theme separation
  const mapIds = BUILTIN_MAP_CATALOG.map((m) => m.id);
  assert.deepEqual(mapIds, ['sandstone_dual', 'inferno_tactical', 'ancient_ruins']);

  const cs2Means = new Map<string, [number, number, number]>();
  for (const mapId of mapIds) {
    const eng = new SimulationEngine({ seed: 20261213, mapId, teamSize: 5, recordReplay: false });
    const world = eng.getWorldState();
    const obsAgent = world.agents[0]!;

    const frames = new Map<VisualThemeId, Uint8ClampedArray>();
    for (const theme of VISUAL_THEME_IDS) {
      const f1 = renderHeadlessFirstPersonRgb(eng.map, world, obsAgent, 48, 32, theme, mapId);
      const f2 = renderHeadlessFirstPersonRgb(eng.map, world, obsAgent, 48, 32, theme, mapId);
      assert.deepEqual(Buffer.from(f1), Buffer.from(f2), `${mapId}/${theme} must be deterministic`);
      frames.set(theme, f1);
    }

    cs2Means.set(mapId, meanRgb(frames.get('cs2')!));

    // All 28 theme pairs remain distinctly separated on EVERY map!
    for (let i = 0; i < VISUAL_THEME_IDS.length; i++) {
      for (let j = i + 1; j < VISUAL_THEME_IDS.length; j++) {
        const aId = VISUAL_THEME_IDS[i]!;
        const bId = VISUAL_THEME_IDS[j]!;
        const a = frames.get(aId)!;
        const b = frames.get(bId)!;
        let diff = 0;
        for (let k = 0; k < a.length; k++) diff += Math.abs(a[k]! - b[k]!);
        const mad = diff / a.length;
        assert.ok(
          mad >= 3.5,
          `Expected ${mapId} themes ${aId} vs ${bId} to remain distinct (MAD=${mad.toFixed(2)})`,
        );
      }
    }
  }

  // Confirm rendered CS2 frames clearly distinguish Inferno (warmer R-G/R-B) and Ancient (greener G-R)
  const infM = cs2Means.get('inferno_tactical')!;
  const ancM = cs2Means.get('ancient_ruins')!;
  const dustM = cs2Means.get('sandstone_dual')!;
  assert.ok(
    infM[0] - infM[2] > ancM[0] - ancM[2] + 25,
    `Inferno RGB (${infM.map((v) => v.toFixed(1))}) should be much warmer than Ancient (${ancM.map((v) => v.toFixed(1))})`,
  );
  assert.ok(
    ancM[1] - ancM[0] > dustM[1] - dustM[0] + 10,
    `Ancient RGB (${ancM.map((v) => v.toFixed(1))}) should be distinctly greener than Dust2 (${dustM.map((v) => v.toFixed(1))})`,
  );
});
