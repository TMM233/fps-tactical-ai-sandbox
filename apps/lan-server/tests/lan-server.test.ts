import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createSandstoneDualMap, registerMap } from '@sandbox/sim-core';
import {
  DEFAULT_ROOM_ID,
  HUMAN_COMMANDER_ORDER_KINDS,
  LAN_PROTOCOL_VERSION,
  LanServer,
  type ClientToServerMessage,
  type CommanderCalloutMessage,
  type ErrorMessage,
  type MapDefinitionMessage,
  type RoomJoinedMessage,
  type RoomStateMessage,
  type ServerToClientMessage,
  type TickFrameMessage,
  type WelcomeMessage,
} from '../src/index.js';

class TestWsClient {
  private readonly ws: WebSocket;
  private readonly queue: ServerToClientMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: ServerToClientMessage) => boolean;
    resolve: (msg: ServerToClientMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  public readonly allMessages: ServerToClientMessage[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as ServerToClientMessage;
      this.allMessages.push(msg);

      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i]!;
        if (w.predicate(msg)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
  }

  public static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    const client = new TestWsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    return client;
  }

  public send(msg: ClientToServerMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  public sendRaw(raw: string): void {
    this.ws.send(raw);
  }

  public waitFor<T extends ServerToClientMessage = ServerToClientMessage>(
    predicate: (msg: ServerToClientMessage) => msg is T,
    timeoutMs?: number,
  ): Promise<T>;
  public waitFor(
    predicate: (msg: ServerToClientMessage) => boolean,
    timeoutMs?: number,
  ): Promise<ServerToClientMessage>;
  public waitFor(
    predicate: (msg: ServerToClientMessage) => boolean,
    timeoutMs = 5000,
  ): Promise<ServerToClientMessage> {
    for (let i = 0; i < this.queue.length; i++) {
      const msg = this.queue[i]!;
      if (predicate(msg)) {
        this.queue.splice(i, 1);
        return Promise.resolve(msg);
      }
    }

    return new Promise<ServerToClientMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for matching WS message`));
      }, timeoutMs);

      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  public async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

describe('Authoritative LAN Multiplayer Server', () => {
  it('runs a live 5v5 LAN match with 2 human WebSocket clients (CT Commander + T Member), 8 rule bots, and 1 God Spectator', async () => {
    const server = new LanServer({
      host: '127.0.0.1',
      port: 0,
      quiet: true,
      defaultRoomConfig: {
        mode: 'bomb_defusal',
        teamSize: 5,
        ctPreset: 'strategic',
        tPreset: 'structured',
        timeScale: 2,
        broadcastIntervalTicks: 2,
      },
    });

    const clients: TestWsClient[] = [];

    try {
      const addr = await server.start();
      assert.ok(addr.port > 0, 'Expected ephemeral port > 0');

      // Verify HTTP discovery / health endpoints
      const healthRes = await fetch(`http://127.0.0.1:${addr.port}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        protocolVersion: number;
        defaultRoomId: string;
      };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.protocolVersion, LAN_PROTOCOL_VERSION);
      assert.equal(healthJson.defaultRoomId, DEFAULT_ROOM_ID);

      // Connect 2 human players + 1 god spectator
      const alice = await TestWsClient.connect(addr.localUrl);
      const bob = await TestWsClient.connect(addr.localUrl);
      const spec = await TestWsClient.connect(addr.localUrl);
      clients.push(alice, bob, spec);

      const aliceWelcome = await alice.waitFor(
        (m): m is WelcomeMessage => m.type === 'welcome',
      );
      const bobWelcome = await bob.waitFor(
        (m): m is WelcomeMessage => m.type === 'welcome',
      );
      const specWelcome = await spec.waitFor(
        (m): m is WelcomeMessage => m.type === 'welcome',
      );
      assert.equal(aliceWelcome.protocolVersion, LAN_PROTOCOL_VERSION);
      assert.ok(aliceWelcome.rooms.some((r) => r.roomId === DEFAULT_ROOM_ID));
      assert.notEqual(aliceWelcome.clientId, bobWelcome.clientId);
      assert.notEqual(bobWelcome.clientId, specWelcome.clientId);

      // Alice joins CT Seat 0 as Human Commander (multimodal_nonintrusive)
      alice.send({
        type: 'join_room',
        playerName: 'Alice_CT_IGL',
        team: 'CT',
        seatIndex: 0,
        humanRole: 'commander',
        accessMode: 'multimodal_nonintrusive',
      });
      const aliceJoined = await alice.waitFor(
        (m): m is RoomJoinedMessage => m.type === 'room_joined',
      );
      assert.equal(aliceJoined.selfPlayer.team, 'CT');
      assert.equal(aliceJoined.selfPlayer.seatIndex, 0);
      assert.equal(aliceJoined.selfPlayer.agentId, 0);
      assert.equal(aliceJoined.selfPlayer.humanRole, 'commander');
      assert.equal(aliceJoined.selfPlayer.accessMode, 'multimodal_nonintrusive');
      assert.ok(aliceJoined.mapDef.boxes.length > 0);
      assert.ok(aliceJoined.mapMeta.zones.length > 0);

      // Bob joins T Seat 0 as Human Squad Member (team_structured)
      bob.send({
        type: 'join_room',
        playerName: 'Bob_T_Member',
        team: 'T',
        seatIndex: 0,
        humanRole: 'member',
        accessMode: 'team_structured',
      });
      const bobJoined = await bob.waitFor(
        (m): m is RoomJoinedMessage => m.type === 'room_joined',
      );
      assert.equal(bobJoined.selfPlayer.team, 'T');
      assert.equal(bobJoined.selfPlayer.seatIndex, 0);
      assert.equal(bobJoined.selfPlayer.agentId, 5);
      assert.equal(bobJoined.selfPlayer.humanRole, 'member');
      assert.equal(bobJoined.selfPlayer.accessMode, 'team_structured');

      // Verify roster has 2 humans + 8 AI bots
      const ctHumans = bobJoined.room.seats.CT.filter((s) => s.occupantKind === 'human');
      const ctBots = bobJoined.room.seats.CT.filter((s) => s.occupantKind === 'bot');
      const tHumans = bobJoined.room.seats.T.filter((s) => s.occupantKind === 'human');
      const tBots = bobJoined.room.seats.T.filter((s) => s.occupantKind === 'bot');
      assert.equal(ctHumans.length, 1);
      assert.equal(ctBots.length, 4);
      assert.equal(tHumans.length, 1);
      assert.equal(tBots.length, 4);

      // Spectator joins default room (auto god_structured)
      spec.send({
        type: 'join_room',
        playerName: 'Spec_Oracle',
        team: 'SPECTATOR',
      });
      const specJoined = await spec.waitFor(
        (m): m is RoomJoinedMessage => m.type === 'room_joined',
      );
      assert.equal(specJoined.selfPlayer.team, 'SPECTATOR');
      assert.equal(specJoined.selfPlayer.accessMode, 'god_structured');

      // Start the live 64Hz match (running at 2x timeScale)
      alice.send({ type: 'start_match' });

      // Wait for initial tick 0 frames to record starting spawn positions
      const aliceInitial = await alice.waitFor(
        (m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick === 0,
      );
      const bobInitial = await bob.waitFor(
        (m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick === 0,
      );
      assert.ok(aliceInitial.teamObs, 'Alice must receive fair teamObs');
      assert.ok(bobInitial.teamObs, 'Bob must receive fair teamObs');

      const aliceStartPos = { ...aliceInitial.teamObs.self.pos };
      const aliceStartYaw = aliceInitial.teamObs.self.yaw;
      const bobStartPos = { ...bobInitial.teamObs.self.pos };
      const bobStartYaw = bobInitial.teamObs.self.yaw;

      // Send live human AgentAction inputs from BOTH clients
      alice.send({
        type: 'input',
        seq: 1,
        action: { moveForward: 1, turnYaw: 0.14 },
      });
      bob.send({
        type: 'input',
        seq: 1,
        action: { moveForward: 1, moveRight: 0.4, turnYaw: -0.11 },
      });

      // Wait for authoritative live simulation frames (tick >= 12)
      const [aliceLive, bobLive, specLive] = await Promise.all([
        alice.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick >= 12),
        bob.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick >= 12),
        spec.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick >= 12),
      ]);

      // 1. Verify BOTH human players moved & turned according to their live inputs
      assert.equal(aliceLive.lastProcessedInputSeq, 1);
      assert.equal(bobLive.lastProcessedInputSeq, 1);
      const aliceDist = Math.hypot(
        aliceLive.teamObs!.self.pos.x - aliceStartPos.x,
        aliceLive.teamObs!.self.pos.z - aliceStartPos.z,
      );
      const bobDist = Math.hypot(
        bobLive.teamObs!.self.pos.x - bobStartPos.x,
        bobLive.teamObs!.self.pos.z - bobStartPos.z,
      );
      assert.ok(aliceDist > 0.25, `Expected Alice to move from spawn, moved ${aliceDist.toFixed(3)}m`);
      assert.ok(bobDist > 0.25, `Expected Bob to move from spawn, moved ${bobDist.toFixed(3)}m`);
      assert.notEqual(aliceLive.teamObs!.self.yaw, aliceStartYaw);
      assert.notEqual(bobLive.teamObs!.self.yaw, bobStartYaw);

      // 2. Verify STRICT FAIRNESS for playing clients (zero godObs, zero opponent teamSnapshot!)
      assert.equal(aliceLive.godObs, undefined);
      assert.equal(aliceLive.teamSnapshots, undefined);
      assert.equal(aliceLive.ownTeamSnapshot?.team, 'CT');
      assert.equal(aliceLive.visualSnapshot?.kind, 'multimodal_nonintrusive');
      assert.equal(aliceLive.iglOrderForHuman, null, 'Commander does not receive member iglOrderForHuman');
      assert.ok(aliceLive.visualSnapshot!.teammates.every((m) => m.team === 'CT'));
      assert.equal(
        aliceLive.visualSnapshot!.visibleEnemies.length,
        aliceLive.teamObs!.visibleEnemies.length,
      );
      assert.equal(
        aliceLive.visualSnapshot!.bomb.knownPos,
        null,
        'CT must not know T carrier bomb position across the map',
      );

      assert.equal(bobLive.godObs, undefined);
      assert.equal(bobLive.teamSnapshots, undefined);
      assert.equal(bobLive.ownTeamSnapshot?.team, 'T');
      assert.equal(bobLive.visualSnapshot?.kind, 'team_structured');
      assert.ok(bobLive.visualSnapshot!.teammates.every((m) => m.team === 'T'));

      // 3. Verify Human Squad Member (`Bob_T_Member`) receives real-time AI IGL order!
      assert.ok(bobLive.iglOrderForHuman, 'Human member must receive iglOrderForHuman');
      assert.equal(bobLive.iglOrderForHuman.source, 'ai_igl');
      assert.equal(bobLive.iglOrderForHuman.agentId, 5);
      assert.equal(bobLive.iglOrderForHuman.team, 'T');
      assert.ok(bobLive.iglOrderForHuman.role.length > 0);
      assert.ok(bobLive.iglOrderForHuman.targetZone.length > 0);
      assert.ok(bobLive.iglOrderForHuman.taskLabel.length > 0);
      assert.ok(bobLive.iglOrderForHuman.planName.length > 0);
      assert.ok(bobLive.iglOrderForHuman.planReason.length > 0);

      // 4. Verify God Spectator receives full omniscient state + both teamSnapshots
      assert.ok(specLive.godObs, 'God spectator must receive godObs');
      assert.equal(specLive.godObs.world.agents.length, 10);
      assert.ok(specLive.teamSnapshots?.CT && specLive.teamSnapshots?.T);
      assert.equal(specLive.teamObs, undefined);

      // 5. Verify Human Commander Order (`stack_b`) steers CT AI + broadcasts strictly to CT & God Spec
      alice.send({
        type: 'commander_order',
        order: { kind: 'stack_b', note: 'Stack B defense!' },
      });

      const [aliceCallout, specCallout] = await Promise.all([
        alice.waitFor((m): m is CommanderCalloutMessage => m.type === 'commander_callout'),
        spec.waitFor((m): m is CommanderCalloutMessage => m.type === 'commander_callout'),
      ]);
      assert.equal(aliceCallout.callout.team, 'CT');
      assert.equal(aliceCallout.callout.order.kind, 'stack_b');
      assert.equal(specCallout.callout.order.kind, 'stack_b');

      const ctStackTick = await alice.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' && m.ownTeamSnapshot?.plan.name === 'CT_Stack_B',
      );
      assert.equal(ctStackTick.activeCommanderOrder?.order.kind, 'stack_b');
      assert.ok(
        ctStackTick.ownTeamSnapshot!.plan.reason.includes('Human IGL: Alice_CT_IGL'),
        'CT plan reason must reflect Human Commander override',
      );
      const ctBotAssignments = ctStackTick.ownTeamSnapshot!.assignments.filter((a) => a.agentId !== 0);
      assert.equal(ctBotAssignments.length, 4);
      assert.ok(
        ctBotAssignments.every(
          (a) =>
            a.targetZone === 'SITE_B' || a.targetZone === 'B_TUNNEL' || a.targetZone === 'CT_MID',
        ),
        'CT AI teammates must rotate onto B-side zones under stack_b order',
      );

      // Verify enemy team (Bob on T) NEVER received CT's private commander_callout!
      const leakedToEnemy = bob.allMessages.some(
        (m) => m.type === 'commander_callout' && m.callout.team === 'CT',
      );
      assert.equal(leakedToEnemy, false, 'CT commander callouts must never leak to T players');

      // 6. Verify `drop_smoke_to_me` assigns an alive CT bot with smoke to pass smoke to Alice!
      alice.send({
        type: 'commander_order',
        order: { kind: 'drop_smoke_to_me' },
      });
      const smokeDropTick = await alice.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' && m.ownTeamSnapshot?.plan.name === 'CT_Human_Drop_Smoke',
      );
      const smokeDonor = smokeDropTick.ownTeamSnapshot!.assignments.find(
        (a) => a.dropUtilityKind === 'smoke' && a.dropToAgentId === 0,
      );
      assert.ok(smokeDonor, 'Expected an alive CT AI teammate assigned to drop smoke to Commander #0');

      // 7. Verify `human_igl_command` alias with `auto_igl` cleanly returns CT to AI IGL
      alice.send({
        type: 'human_igl_command',
        order: { kind: 'auto_igl' },
      });
      const autoIglTick = await alice.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' &&
          m.tick > smokeDropTick.tick &&
          m.activeCommanderOrder === null,
      );
      assert.equal(autoIglTick.activeCommanderOrder, null);
      assert.notEqual(autoIglTick.ownTeamSnapshot?.plan.name, 'CT_Human_Drop_Smoke');
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await server.stop();
    }
  });

  it('enforces fairness guards, supports pause/+1 tick step/reset/TDM config, and releases seats on disconnect', async () => {
    const server = new LanServer({
      host: '127.0.0.1',
      port: 0,
      quiet: true,
    });

    const clients: TestWsClient[] = [];

    try {
      const addr = await server.start();
      const p1 = await TestWsClient.connect(addr.localUrl);
      const p2 = await TestWsClient.connect(addr.localUrl);
      clients.push(p1, p2);

      await p1.waitFor((m): m is WelcomeMessage => m.type === 'welcome');
      await p2.waitFor((m): m is WelcomeMessage => m.type === 'welcome');

      // Create a custom TDM 3v3 room
      p1.send({
        type: 'create_room',
        roomId: 'tdm_arena',
        playerName: 'Host_Member',
        team: 'CT',
        seatIndex: 0,
        humanRole: 'member',
        config: {
          mode: 'tdm',
          teamSize: 3,
          ctPreset: 'mechanical',
          tPreset: 'adaptive',
          timeScale: 1,
        },
      });
      const created = await p1.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');
      assert.equal(created.room.roomId, 'tdm_arena');
      assert.equal(created.room.config.mode, 'tdm');
      assert.equal(created.room.config.teamSize, 3);
      assert.equal(created.room.seats.CT.length, 3);
      assert.equal(created.room.seats.T.length, 3);

      // Fairness guard: active CT player cannot escalate to god_structured
      p1.send({ type: 'set_access_mode', accessMode: 'god_structured' });
      const fairErr = await p1.waitFor((m): m is ErrorMessage => m.type === 'error');
      assert.equal(fairErr.code, 'FAIRNESS_RESTRICTED');

      // Role guard: member cannot issue commander_order
      p1.send({ type: 'commander_order', order: { kind: 'execute_a' } });
      const roleErr = await p1.waitFor((m): m is ErrorMessage => m.type === 'error');
      assert.equal(roleErr.code, 'NOT_COMMANDER');

      // Join second client into custom room on T team
      p2.send({
        type: 'join_room',
        roomId: 'tdm_arena',
        playerName: 'Guest_T',
        team: 'T',
        seatIndex: 'auto',
      });
      const p2Joined = await p2.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');
      assert.equal(p2Joined.selfPlayer.team, 'T');
      assert.equal(p2Joined.selfPlayer.agentId, 3); // teamSize 3 -> T seat 0 = agentId 3

      // Manual +1 Tick stepping from lobby -> transitions cleanly to paused and advances exact ticks
      p1.send({ type: 'step_tick', steps: 3 });
      const steppedFrame = await p1.waitFor(
        (m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick === 3,
      );
      assert.equal(steppedFrame.paused, true);
      assert.equal(steppedFrame.teamObs?.gameMode, 'tdm');
      assert.ok(steppedFrame.iglOrderForHuman, 'TDM member still receives AI IGL order');

      // Reset match returns tick cleanly to 0 while keeping both humans in their seats
      p1.send({ type: 'reset_match', seed: 99999 });
      const resetFrame = await p1.waitFor(
        (m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick === 0,
      );
      assert.equal(resetFrame.tick, 0);

      // Disconnect p2 -> seat T#0 immediately reverts to AI bot control
      await p2.close();
      const afterLeave = await p1.waitFor(
        (m): m is RoomStateMessage =>
          m.type === 'room_state' && m.room.players.length === 1,
      );
      assert.equal(afterLeave.room.seats.T[0]?.occupantKind, 'bot');
      assert.equal(afterLeave.room.seats.CT[0]?.occupantKind, 'human');
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await server.stop();
    }
  });

  it('propagates same-team Human Commander orders to Human Member iglOrderForHuman and handles ping & malformed JSON safely', async () => {
    const server = new LanServer({
      host: '127.0.0.1',
      port: 0,
      quiet: true,
      defaultRoomConfig: {
        mode: 'bomb_defusal',
        teamSize: 5,
        timeScale: 2,
        broadcastIntervalTicks: 1,
      },
    });

    const clients: TestWsClient[] = [];

    try {
      const addr = await server.start();
      const ctCommander = await TestWsClient.connect(addr.localUrl);
      const ctMember = await TestWsClient.connect(addr.localUrl);
      clients.push(ctCommander, ctMember);

      await ctCommander.waitFor((m): m is WelcomeMessage => m.type === 'welcome');
      await ctMember.waitFor((m): m is WelcomeMessage => m.type === 'welcome');

      // Ping / pong round-trip & malformed JSON resilience
      ctCommander.send({ type: 'ping', clientTimeMs: 12345 });
      const pong = await ctCommander.waitFor((m) => m.type === 'pong');
      assert.equal(pong.type, 'pong');
      assert.equal(pong.clientTimeMs, 12345);

      ctCommander.sendRaw('{not valid json');
      const jsonErr = await ctCommander.waitFor((m): m is ErrorMessage => m.type === 'error');
      assert.equal(jsonErr.code, 'INVALID_JSON');

      // Join same team (CT): Commander on seat 0, Member on seat 1 (3 CT bots + 5 T bots = 8 bots)
      ctCommander.send({
        type: 'join_room',
        playerName: 'CT_Boss',
        team: 'CT',
        seatIndex: 0,
        humanRole: 'commander',
      });
      await ctCommander.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');

      ctMember.send({
        type: 'join_room',
        playerName: 'CT_Rifler',
        team: 'CT',
        seatIndex: 1,
        humanRole: 'member',
        accessMode: 'team_structured',
      });
      const memberJoined = await ctMember.waitFor(
        (m): m is RoomJoinedMessage => m.type === 'room_joined',
      );
      assert.equal(memberJoined.selfPlayer.agentId, 1);

      // Start match & verify CT Member starts with AI IGL order
      ctCommander.send({ type: 'start_match' });
      const aiOrderFrame = await ctMember.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' && m.tick >= 2 && m.iglOrderForHuman !== null,
      );
      assert.equal(aiOrderFrame.iglOrderForHuman?.source, 'ai_igl');

      // Commander calls execute_a -> CT Member receives callout + updated human_commander iglOrderForHuman
      ctCommander.send({
        type: 'commander_order',
        order: { kind: 'execute_a', note: 'Push A together!' },
      });
      const memberCallout = await ctMember.waitFor(
        (m): m is CommanderCalloutMessage => m.type === 'commander_callout',
      );
      assert.equal(memberCallout.callout.commanderName, 'CT_Boss');
      assert.equal(memberCallout.callout.order.kind, 'execute_a');

      const humanOrderFrame = await ctMember.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' &&
          m.iglOrderForHuman?.source === 'human_commander' &&
          m.iglOrderForHuman.planName === 'CT_Execute_A',
      );
      assert.equal(humanOrderFrame.iglOrderForHuman?.commanderName, 'CT_Boss');
      assert.equal(humanOrderFrame.iglOrderForHuman?.targetSite, 'A');

      // Commander calls regroup_on_me -> Member receives regroup_at_anchor directive
      ctCommander.send({
        type: 'commander_order',
        order: { kind: 'regroup_on_me' },
      });
      const regroupFrame = await ctMember.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' &&
          m.iglOrderForHuman?.tacticalDirective === 'regroup_at_anchor',
      );
      assert.equal(regroupFrame.iglOrderForHuman?.planName, 'CT_Human_Regroup');

      // Commander returns to auto_igl -> Member smoothly returns to ai_igl
      ctCommander.send({
        type: 'commander_order',
        order: { kind: 'auto_igl' },
      });
      const backToAiFrame = await ctMember.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' &&
          m.tick > regroupFrame.tick &&
          m.iglOrderForHuman?.source === 'ai_igl',
      );
      assert.equal(backToAiFrame.iglOrderForHuman?.source, 'ai_igl');
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await server.stop();
    }
  });

  it('supports the 3 enriched CS IGL commander orders (fake_a_hit_b, mid_control for CT & T, silent_contact)', async () => {
    assert.equal(HUMAN_COMMANDER_ORDER_KINDS.length, 15);

    const server = new LanServer({
      host: '127.0.0.1',
      port: 0,
      quiet: true,
      defaultRoomConfig: {
        mode: 'bomb_defusal',
        teamSize: 5,
        timeScale: 2,
        broadcastIntervalTicks: 1,
      },
    });

    const clients: TestWsClient[] = [];

    try {
      const addr = await server.start();
      const tCommander = await TestWsClient.connect(addr.localUrl);
      const ctCommander = await TestWsClient.connect(addr.localUrl);
      clients.push(tCommander, ctCommander);

      await tCommander.waitFor((m): m is WelcomeMessage => m.type === 'welcome');
      await ctCommander.waitFor((m): m is WelcomeMessage => m.type === 'welcome');

      tCommander.send({
        type: 'join_room',
        playerName: 'T_IGL',
        team: 'T',
        seatIndex: 0,
        humanRole: 'commander',
        accessMode: 'team_structured',
      });
      await tCommander.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');

      ctCommander.send({
        type: 'join_room',
        playerName: 'CT_IGL',
        team: 'CT',
        seatIndex: 0,
        humanRole: 'commander',
        accessMode: 'team_structured',
      });
      await ctCommander.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');

      tCommander.send({ type: 'start_match' });

      // 1. T calls `fake_a_hit_b` -> T_Fake_A_Hit_B: 1 agent fakes A_LONG, carrier + main pack hit B
      tCommander.send({
        type: 'commander_order',
        order: { kind: 'fake_a_hit_b', note: 'Sell A then hit B' },
      });
      const fakeFrame = await tCommander.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' && m.ownTeamSnapshot?.plan.name === 'T_Fake_A_Hit_B',
      );
      assert.equal(fakeFrame.ownTeamSnapshot?.plan.targetSite, 'B');
      const aFakers = fakeFrame.ownTeamSnapshot!.assignments.filter(
        (a) => a.targetZone === 'A_LONG',
      );
      const bPack = fakeFrame.ownTeamSnapshot!.assignments.filter(
        (a) => a.targetZone === 'SITE_B' || a.targetZone === 'B_TUNNEL',
      );
      assert.equal(aFakers.length, 1, 'Exactly 1 support/lurk must run the A fake');
      assert.equal(bPack.length, 4, 'Carrier + main 4-man pack must hit B');
      assert.ok(
        aFakers[0]!.tacticalDirective === 'lineup_execute' ||
          aFakers[0]!.tacticalDirective === 'contact_explode',
      );

      // 2. BOTH teams call `mid_control` -> T gets T_Mid_Control, CT gets CT_Mid_Info_Push (3 Mid/Short + 2 site anchors)
      tCommander.send({
        type: 'commander_order',
        order: { kind: 'mid_control' },
      });
      ctCommander.send({
        type: 'commander_order',
        order: { kind: 'mid_control' },
      });

      const [tMidFrame, ctMidFrame] = await Promise.all([
        tCommander.waitFor(
          (m): m is TickFrameMessage =>
            m.type === 'tick_frame' && m.ownTeamSnapshot?.plan.name === 'T_Mid_Control',
        ),
        ctCommander.waitFor(
          (m): m is TickFrameMessage =>
            m.type === 'tick_frame' && m.ownTeamSnapshot?.plan.name === 'CT_Mid_Info_Push',
        ),
      ]);

      const ctMidPack = ctMidFrame.ownTeamSnapshot!.assignments.filter(
        (a) => a.targetZone === 'MID' || a.targetZone === 'A_SHORT',
      );
      const ctAnchors = ctMidFrame.ownTeamSnapshot!.assignments.filter(
        (a) => a.role === 'anchor_a' || a.role === 'anchor_b',
      );
      assert.equal(ctMidPack.length, 3, 'CT mid_control must send 3-man Mid/Short pack');
      assert.equal(ctAnchors.length, 2, 'CT mid_control must leave 2 passive site anchors');
      assert.ok(ctMidPack.some((a) => a.tacticalDirective === 'space_create_wide'));
      assert.ok(ctMidPack.some((a) => a.tacticalDirective === 'trade_follow'));

      const tMidPack = tMidFrame.ownTeamSnapshot!.assignments.filter(
        (a) => a.targetZone === 'MID' || a.targetZone === 'A_SHORT',
      );
      assert.equal(tMidPack.length, 3, 'T mid_control must send 3-man Mid/Short control pack');

      // 3. T calls `silent_contact` toward SITE_A -> all alive squad switches to contact_explode quiet walk
      tCommander.send({
        type: 'commander_order',
        order: { kind: 'silent_contact', targetZone: 'SITE_A' },
      });
      const silentFrame = await tCommander.waitFor(
        (m): m is TickFrameMessage =>
          m.type === 'tick_frame' && m.ownTeamSnapshot?.plan.name === 'T_Silent_Contact_A',
      );
      assert.equal(silentFrame.ownTeamSnapshot?.plan.targetSite, 'A');
      assert.ok(
        silentFrame.ownTeamSnapshot!.assignments.every(
          (a) => a.tacticalDirective === 'contact_explode',
        ),
        'All alive squad members must use contact_explode Shift-walk under silent_contact',
      );
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await server.stop();
    }
  });

  it('validates mapId safely and broadcasts map_definition + room_state to all clients on map switch', async () => {
    const testMapId = 'test_inferno_mock';
    registerMap(testMapId, () => {
      const base = createSandstoneDualMap();
      return {
        ...base,
        id: testMapId,
        name: 'Inferno Tactical Mock',
      };
    });

    const server = new LanServer({
      host: '127.0.0.1',
      port: 0,
      quiet: true,
    });

    const clients: TestWsClient[] = [];

    try {
      const addr = await server.start();
      const host = await TestWsClient.connect(addr.localUrl);
      const guest = await TestWsClient.connect(addr.localUrl);
      clients.push(host, guest);

      await host.waitFor((m): m is WelcomeMessage => m.type === 'welcome');
      await guest.waitFor((m): m is WelcomeMessage => m.type === 'welcome');

      // 1. Creating a room with an unknown mapId returns a clean INVALID_MAP error without crashing
      host.send({
        type: 'create_room',
        roomId: 'bad_map_room',
        playerName: 'Host',
        config: { mapId: 'totally_nonexistent_map' },
      });
      const createErr = await host.waitFor((m): m is ErrorMessage => m.type === 'error');
      assert.equal(createErr.code, 'INVALID_MAP');
      assert.equal(server.getRoom('bad_map_room'), undefined);

      // 2. Both host and guest join the default room (sandstone_dual)
      host.send({
        type: 'join_room',
        playerName: 'MapHost',
        team: 'CT',
        seatIndex: 0,
        humanRole: 'commander',
      });
      const hostJoined = await host.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');
      assert.equal(hostJoined.room.config.mapId, 'sandstone_dual');
      assert.ok(hostJoined.room.availableMaps?.includes('sandstone_dual'));
      assert.equal(hostJoined.room.mapCatalog?.length, 3);

      guest.send({
        type: 'join_room',
        playerName: 'MapGuest',
        team: 'T',
        seatIndex: 0,
        humanRole: 'member',
      });
      await guest.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');

      // 3. Invalid map switch in lobby returns clean error & keeps room intact on sandstone_dual
      host.send({
        type: 'configure_room',
        config: { mapId: 'unknown_map_xyz' },
      });
      const cfgErr = await host.waitFor((m): m is ErrorMessage => m.type === 'error');
      assert.equal(cfgErr.code, 'INVALID_MAP');
      assert.equal(server.getRoom(DEFAULT_ROOM_ID)?.getConfig().mapId, 'sandstone_dual');

      // 4. Valid map switch broadcasts map_definition AND room_state (with mapDef) to ALL clients
      host.send({
        type: 'configure_room',
        config: { mapId: testMapId },
      });

      const [hostMapDef, guestMapDef, hostState, guestState] = await Promise.all([
        host.waitFor(
          (m): m is MapDefinitionMessage =>
            m.type === 'map_definition' && m.mapId === testMapId,
        ),
        guest.waitFor(
          (m): m is MapDefinitionMessage =>
            m.type === 'map_definition' && m.mapId === testMapId,
        ),
        host.waitFor(
          (m): m is RoomStateMessage =>
            m.type === 'room_state' && m.room.config.mapId === testMapId,
        ),
        guest.waitFor(
          (m): m is RoomStateMessage =>
            m.type === 'room_state' && m.room.config.mapId === testMapId,
        ),
      ]);

      assert.equal(hostMapDef.mapDef.id, testMapId);
      assert.equal(hostMapDef.mapMeta.id, testMapId);
      assert.equal(guestMapDef.mapDef.name, 'Inferno Tactical Mock');
      assert.equal(hostState.mapDef?.id, testMapId);
      assert.equal(guestState.mapDef?.id, testMapId);

      // Step ticks on the new map & verify simulation runs cleanly on testMapId
      host.send({ type: 'step_tick', steps: 2 });
      const [hostTick, guestTick] = await Promise.all([
        host.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick === 2),
        guest.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick === 2),
      ]);
      assert.equal(hostTick.visualSnapshot?.mapId, testMapId);
      assert.equal(guestTick.visualSnapshot?.mapId, testMapId);

      // 5. Switch back via reset_match -> broadcasts map_definition + room_state + tick 0 on sandstone_dual
      host.send({
        type: 'reset_match',
        config: { mapId: 'sandstone_dual' },
      });
      const [backMapDef, backGuestMapDef, backTick] = await Promise.all([
        host.waitFor(
          (m): m is MapDefinitionMessage =>
            m.type === 'map_definition' && m.mapId === 'sandstone_dual',
        ),
        guest.waitFor(
          (m): m is MapDefinitionMessage =>
            m.type === 'map_definition' && m.mapId === 'sandstone_dual',
        ),
        guest.waitFor(
          (m): m is TickFrameMessage =>
            m.type === 'tick_frame' &&
            m.tick === 0 &&
            m.visualSnapshot?.mapId === 'sandstone_dual',
        ),
      ]);
      assert.equal(backMapDef.mapDef.id, 'sandstone_dual');
      assert.equal(backGuestMapDef.mapDef.id, 'sandstone_dual');
      assert.equal(backTick.visualSnapshot?.mapId, 'sandstone_dual');
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await server.stop();
    }
  });

  it('switches dead LAN player to alive same-team teammate POV and supports spectate_cycle without leaking enemy POV', async () => {
    const server = new LanServer({
      host: '127.0.0.1',
      port: 0,
      quiet: true,
      defaultRoomConfig: {
        mode: 'bomb_defusal',
        teamSize: 5,
        timeScale: 1,
        broadcastIntervalTicks: 1,
      },
    });

    const clients: TestWsClient[] = [];
    try {
      const addr = await server.start();
      const ctPlayer = await TestWsClient.connect(addr.localUrl);
      clients.push(ctPlayer);

      await ctPlayer.waitFor((m): m is WelcomeMessage => m.type === 'welcome');
      ctPlayer.send({
        type: 'join_room',
        playerName: 'CT_SpectatorTest',
        team: 'CT',
        seatIndex: 0,
        humanRole: 'member',
        accessMode: 'multimodal_nonintrusive',
      });
      await ctPlayer.waitFor((m): m is RoomJoinedMessage => m.type === 'room_joined');

      // Pause & step deterministically: CT-1 (id=0) equips Molotov (slot 6), looks straight down (-1.25 rad), throws at own feet!
      ctPlayer.send({ type: 'pause_match', paused: true });
      let seq = 1;
      let curTick = 0;
      for (let i = 0; i < 8; i++) {
        ctPlayer.send({
          type: 'input',
          action: { equipSlot: i === 0 ? 6 : 0, turnPitch: -0.2 },
          seq: seq++,
        });
        ctPlayer.send({ type: 'step_tick', steps: 1 });
        curTick += 1;
        await ctPlayer.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick >= curTick);
      }

      ctPlayer.send({ type: 'input', action: { fire: true }, seq: seq++ });
      ctPlayer.send({ type: 'step_tick', steps: 2 });
      curTick += 2;
      await ctPlayer.waitFor((m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick >= curTick);

      // Stand in own molotov fire until eliminated (~2.5-3.5s) + 0.85s (54 ticks) death-cam beat
      ctPlayer.send({ type: 'input', action: { fire: false }, seq: seq++ });
      let spectateFrame: TickFrameMessage | null = null;
      for (let burst = 0; burst < 12; burst++) {
        ctPlayer.send({ type: 'step_tick', steps: 40 });
        curTick += 40;
        const frame = await ctPlayer.waitFor(
          (m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick >= curTick,
        );
        if (frame.selfAlive === false && frame.spectatingAgentId !== null && frame.spectatingAgentId !== undefined) {
          spectateFrame = frame;
          break;
        }
      }

      assert.ok(spectateFrame, 'Dead LAN player must auto-switch to an alive teammate POV');
      assert.equal(spectateFrame.controlledAgentId, 0, 'Controlled seat must remain agent 0');
      assert.equal(spectateFrame.selfAlive, false);
      const firstMateId = spectateFrame.spectatingAgentId!;
      assert.ok(firstMateId >= 1 && firstMateId <= 4, `Spectated agent must be an alive CT teammate (1..4), got ${firstMateId}`);
      assert.equal(spectateFrame.teamObs?.self.id, firstMateId);
      assert.equal(spectateFrame.teamObs?.self.team, 'CT');
      assert.equal(spectateFrame.teamObs?.self.alive, true);

      // Manual cycle forward (+1) switches cleanly to the next alive CT teammate (never enemy T 5..9!)
      ctPlayer.send({ type: 'spectate_cycle', direction: 1 });
      ctPlayer.send({ type: 'step_tick', steps: 1 });
      const cycledFrame = await ctPlayer.waitFor(
        (m): m is TickFrameMessage => m.type === 'tick_frame' && m.tick > spectateFrame!.tick,
      );
      const secondMateId = cycledFrame.spectatingAgentId!;
      assert.ok(secondMateId >= 1 && secondMateId <= 4, `Cycled target must remain CT teammate (1..4), got ${secondMateId}`);
      assert.notEqual(secondMateId, firstMateId, 'spectate_cycle(+1) should advance to a different alive teammate');
      assert.equal(cycledFrame.teamObs?.self.id, secondMateId);
      assert.equal(cycledFrame.teamObs?.self.team, 'CT');
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await server.stop();
    }
  });
});
