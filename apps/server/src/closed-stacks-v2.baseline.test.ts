/**
 * G0 可重跑基线（只加测试，不改生产逻辑）：
 * 用真实 HTTP 路由 + 真实 ConversationHostV2/Arbiter/FileStore/Memory，只把 LLM 换成
 * 会记录请求的 MockLlm，断言 NPC 实际收到的 messages、玩家实际收到的投递、核对后的上下文、
 * 重启恢复与同 clientTurnId 幂等；不断言任何模型台词。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import type { LlmRequest, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { MockLlm } from "../../../packages/llm/src/mock.ts";
import {
  AuditGate,
  DEFAULT_AUDIT_POLICY,
  NoopAudit,
} from "../../../packages/engine/src/index.ts";
import {
  ConversationAudit,
  ConversationHostV2,
  NpcAgent,
  SceneManager,
  loadConversationPolicy,
  loadModes,
  loadSnapshot,
  sessionSnapshotPath,
  type NpcAgentDeps,
  type SceneAgentPort,
} from "../../../packages/engine/src/v2/index.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import type { EventLog } from "../../../packages/engine/src/store.ts";
import { createApp, type App } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";
import type { ServerConfig } from "./config.ts";
import { loadLorebook, selectWorldInfo } from "./lorebook.ts";

const CONTENT = "content";
const MODES = `${CONTENT}/v2/utterance-modes.json`;
const POLICY = `${CONTENT}/v2/conversation-policy.json`;
const headers = { origin: "https://galgame.test", "x-user-id": "u_g0" };

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
});

function testConfig(dataDir: string): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    contentDir: CONTENT,
    adminToken: "dev-admin",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

type Sse = { type: string; data: Record<string, unknown> };
function sse(body: string): Sse[] {
  return body
    .split("\n\n")
    .filter(Boolean)
    .flatMap((block) => {
      const type = /^event: (.+)$/m.exec(block)?.[1];
      const raw = /^data: (.+)$/m.exec(block)?.[1];
      return type && raw ? [{ type, data: JSON.parse(raw) as Record<string, unknown> }] : [];
    });
}

function promptOf(req: LlmRequest | undefined): string {
  return req?.messages.map((m) => m.content).join("\n") ?? "";
}

/** 只取对应 actorId 的最近一次真实请求 */
function lastPrompt(llm: MockLlm, npcId: string): string {
  return promptOf([...llm.requests].reverse().find((r) => r.actorId === npcId));
}

interface Fixture {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  llm: MockLlm;
  path: string;
  dataDir: string;
}

/**
 * 真实 createApp + 真实路由；只替换 LLM。worldInfo 按 bootstrap.ts 同一算法注入，
 * 这样模型请求里能同时看到全局 lorebook 与逐 NPC 剧情视图。
 */
async function setup(
  dataDir: string,
  opts: { roomId?: string; actorId?: string; restored?: boolean } = {},
): Promise<Fixture> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(testConfig(dataDir));
  const holder = { actorId: opts.actorId ?? "" };
  const llm = new MockLlm({
    handler: (req: LlmRequest) => JSON.stringify({
      kind: "speak",
      utterance: { mode: "addressed", target: holder.actorId, content: `${req.actorId ?? "npc"} 的回复` },
    }),
  });

  let roomId = opts.roomId;
  let actorId = opts.actorId;
  if (!roomId) {
    // 真实 HTTP 路由建房：先注册一个只用于建房的 app（conversation 尚未装配，/conversation 不会注册）
    const boot = Fastify();
    registerRoutes(boot, deps);
    const res = await boot.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    await boot.close();
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("fixture room missing");
  holder.actorId = actorId;

  const modes = await loadModes(MODES);
  const policy = await loadConversationPolicy(POLICY);
  const lorebook = await loadLorebook(CONTENT);
  const worldInfo: NpcAgentDeps["worldInfo"] = lorebook
    ? (state: Readonly<WorldState>, _npcId, input: string) => {
        const loc = state.entities[state.room.scene.locId]?.name ?? "";
        const present = state.room.scene.presentIds
          .map((id) => state.entities[id]?.name)
          .filter((name): name is string => typeof name === "string");
        return {
          ...(lorebook.authorNote ? { authorNote: lorebook.authorNote } : {}),
          entries: selectWorldInfo(lorebook, [input, loc, ...present].join("\n")),
        };
      }
    : undefined;

  const scene: SceneAgentPort = {
    describe: async () => "test scene",
    summarize: async () => "test summary",
  };
  const store = deps.store as EventLog;
  const host = new ConversationHostV2({
    store,
    arbiter: deps.arbiter,
    registry: deps.registry,
    memory: deps.memory,
    modes,
    policy,
    scene: new SceneManager(scene, () => 1000),
    npc: new NpcAgent({
      llm,
      modes,
      policy,
      ...(worldInfo ? { worldInfo } : {}),
      story: closedStacksKnowledge,
    }),
    audit: new ConversationAudit(
      new NoopAudit(),
      DEFAULT_AUDIT_POLICY,
      new AuditGate({ arbiter: deps.arbiter, store, registry: deps.registry, audit: new NoopAudit(), policy: DEFAULT_AUDIT_POLICY }),
    ),
    now: () => 1000,
  });
  if (opts.restored) {
    const loaded = await loadSnapshot(sessionSnapshotPath(dataDir, roomId));
    if (loaded.ok) host.restoreSessions(loaded.snapshot, roomId);
  }
  deps.conversation = { host, modes, dataDir };
  deps.autoChat = undefined;

  const app = Fastify();
  registerRoutes(app, deps);
  return { app, deps, roomId, actorId, llm, path: `/api/v1/rooms/${roomId}`, dataDir };
}

async function talk(f: Fixture, body: Record<string, unknown>): Promise<Sse[]> {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/conversation`, headers, payload: body });
  expect(res.statusCode, res.body).toBe(200);
  return sse(res.body);
}

async function move(f: Fixture, locId: string): Promise<void> {
  const res = await f.app.inject({
    method: "POST", url: `${f.path}/map/travel`, headers, payload: { actorId: f.actorId, locId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function inspect(f: Fixture, step: string, propId: string): Promise<void> {
  const res = await f.app.inject({
    method: "POST", url: `${f.path}/story/inspect`, headers, payload: { step, propId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

function acceptJudge() {
  return {
    decide: async () => ({ answers: {
      verdict: { choice: "accept", probabilities: { accept: 1 } },
      complete: 1,
      grounded: 1,
    } }),
  };
}

async function verify(f: Fixture, payload: Record<string, unknown>) {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/story/verify`, headers, payload });
  return {
    statusCode: res.statusCode,
    body: res.body,
    json: () => res.json() as Record<string, unknown>,
  };
}

describe("G0 基线①：工作证 → 林静对话 → 核对 → 再问同人", () => {
  it("实际模型 messages、核对后上下文、重放与重启", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g0-a-"));
    let f = await setup(dataDir);
    try {
      let judgeCalls = 0;
      f.deps.storyJudge = {
        decide: async () => {
          judgeCalls += 1;
          return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1 } };
        },
      };

      // 真实路由：查看担架上的工作证
      await inspect(f, "t1", "lib_stretcher");

      const first = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-1",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "工作证上写着周文英，她今晚是在这里值班吗？" },
      });
      expect(first.some((e) => e.type === "conversation.committed")).toBe(true);
      const p1 = lastPrompt(f.llm, "npc_closed_lin");
      // 玩家原文以数据边界进入，而不是被拼成系统指令
      expect(p1).toContain('<player_input speaker="玩家">工作证上写着周文英，她今晚是在这里值班吗？</player_input>');
      // 逐 NPC 资料：林静的身份/关系在，别的角色 secret 不在
      expect(p1).toContain("林静");
      expect(p1).toContain("林晓是图书馆学生助理");
      expect(p1).not.toContain("今晚闭架库值班的是周文英");
      expect(p1).not.toContain("你私配过闭架库钥匙");
      // 核对前 withheld 仍在；同时全局 lorebook 与剧本现场描述同时出现（G0 审计项）
      expect(p1).toContain("值班人的姓名和两把钥匙的去向");
      expect(p1).toContain("22:00 闭馆");
      expect(p1).toContain("门从里面锁着");
      expect(judgeCalls).toBe(0); // 普通对话不调 Jev

      const v = await verify(f, {
        step: "t1", target: "npc_closed_lin",
        text: "工作证上写着周文英，她今晚是在闭架库值班吗？",
        clientTurnId: "g0-a-v1",
      });
      expect(v.statusCode, v.body).toBe(200);
      expect(v.json().accepted, v.body).toBe(true);

      const beforeSecond = f.llm.calls;
      const second = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-2",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "你刚才说谁值班？她今晚为什么会在这里？" },
      });
      expect(second.some((e) => e.type === "conversation.committed")).toBe(true);
      expect(f.llm.calls).toBe(beforeSecond + 1); // 只调林静一次，不按人数重复
      expect(judgeCalls).toBe(1); // 显式核对恰好一次
      const p2 = lastPrompt(f.llm, "npc_closed_lin");
      // 证词交付后，实际下游上下文出现了 witnessed（不是只改玩家界面）
      expect(p2).toContain("你已经正式说明：周文英今晚值班");
      // 上一轮玩家原话仍在“更早的对话”里
      expect(p2).toContain("工作证上写着周文英");
      // 不应出现其他 NPC 的私有资料或未来步骤答案
      expect(p2).not.toContain("你私配过闭架库钥匙");
      expect(p2).not.toContain("法医说后脑被从后上方一击");

      // 同 clientTurnId 重放：不再调用模型，返回同一回合
      const callsBeforeReplay = f.llm.calls;
      const replay = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-2",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "你刚才说谁值班？她今晚为什么会在这里？" },
      });
      expect(f.llm.calls).toBe(callsBeforeReplay);
      const replayCommit = replay.find((e) => e.type === "conversation.committed");
      const secondCommit = second.find((e) => e.type === "conversation.committed");
      expect(replayCommit?.data.turn).toBe(secondCommit?.data.turn);

      // 重启：从快照恢复会话与幂等缓存；证词来自权威状态，仍在下游 prompt 里
      await f.app.close();
      f = await setup(dataDir, { roomId: f.roomId, actorId: f.actorId, restored: true });
      f.deps.storyJudge = acceptJudge();
      const afterRestart = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-3",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "再说一次，谁值班？" },
      });
      expect(afterRestart.some((e) => e.type === "conversation.committed")).toBe(true);
      expect(lastPrompt(f.llm, "npc_closed_lin")).toContain("你已经正式说明：周文英今晚值班");
    } finally {
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("G0 基线②：t3 食堂同场、私语/公开投递、陈默核对与重启", () => {
  it("只有当事人收到私语与证词；公开另投；重启后证词仍在", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g0-b-"));
    let f = await setup(dataDir);
    try {
      f.deps.storyJudge = acceptJudge();

      // 自然推进 t1、t2（真实路由）
      await inspect(f, "t1", "lib_stretcher");
      let v = await verify(f, { step: "t1", target: "npc_closed_lin", text: "工作证上周文英，她今晚值班吗？", clientTurnId: "g0-b-t1" });
      expect(v.json().accepted, v.body).toBe(true);
      await inspect(f, "t2", "lib_keyboard");
      v = await verify(f, { step: "t2", target: "npc_closed_lin", text: "钥匙板少一个钩子，另一把在古籍部，案发时段有人用过吗？", clientTurnId: "g0-b-t2" });
      expect(v.json().accepted, v.body).toBe(true);

      await move(f, "loc_canteen");
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.room.scene.presentIds).toEqual(expect.arrayContaining(["npc_closed_ma", "npc_closed_jin", f.actorId]));
      expect(state.entities[f.actorId]?.attrs.story_step).toBe("t3");

      // 私语：只给陈默正文；老赵只看到动作，不应看到悄悄话内容
      const whisper = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-w",
        utterance: {
          mode: "whisper", target: "npc_closed_ma",
          content: "17:25 是你拿我的卡从侧门进去的吗？进去做什么？",
          action: "压低声音",
        },
      });
      expect(whisper.some((e) => e.type === "conversation.committed")).toBe(true);
      const maWhisper = lastPrompt(f.llm, "npc_closed_ma");
      const jinWhisper = lastPrompt(f.llm, "npc_closed_jin");
      expect(maWhisper).toContain("17:25 是你拿我的卡从侧门进去的吗？");
      expect(maWhisper).toContain("玩家 → 你");
      expect(jinWhisper).not.toContain("17:25 是你拿我的卡从侧门进去的吗？");
      expect(jinWhisper).toContain("你是旁听");
      // 玩家端只收到自己那条（旁听者/私语目标视角不同）
      const playerWhisper = whisper
        .filter((e) => e.type === "conversation.utterance")
        .map((e) => e.data.delivery as Record<string, unknown>);
      expect(playerWhisper.every((d) => d.to === f.actorId)).toBe(true);

      // 公开：同场两人都应收到正文
      await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-pub",
        utterance: { mode: "broadcast", content: "大家听我说，17:25 有人用我的卡进了侧门。" },
      });
      expect(lastPrompt(f.llm, "npc_closed_ma")).toContain("17:25 有人用我的卡进了侧门");
      expect(lastPrompt(f.llm, "npc_closed_jin")).toContain("17:25 有人用我的卡进了侧门");

      // 核对前：老赵不应拿到陈默的证词
      expect(lastPrompt(f.llm, "npc_closed_jin")).not.toContain("我借你的卡进了侧门");

      v = await verify(f, {
        step: "t3", target: "npc_closed_ma",
        text: "17:25 刷我校园卡的是陈默，你是不是借我的卡从侧门进去拿复本？",
        clientTurnId: "g0-b-t3",
      });
      expect(v.statusCode, v.body).toBe(200);
      expect(v.json().accepted, v.body).toBe(true);

      // 核对后：陈默的证词进入自己的 witnessed；老赵看不到
      const after = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-after",
        utterance: { mode: "broadcast", content: "陈默，你刚才说的复本是怎么回事？" },
      });
      expect(after.some((e) => e.type === "conversation.committed")).toBe(true);
      const maAfter = lastPrompt(f.llm, "npc_closed_ma");
      const jinAfter = lastPrompt(f.llm, "npc_closed_jin");
      expect(maAfter).toContain("我借你的卡进了侧门");
      expect(jinAfter).not.toContain("我借你的卡进了侧门");
      expect(jinAfter).not.toContain("你借了林晓的校园卡");
      // 不泄露未来步骤答案（t4 的法医结论）
      expect(maAfter).not.toContain("法医说后脑被从后上方一击");

      // 重启后继续：证词来自权威状态，仍进入陈默下游上下文
      await f.app.close();
      f = await setup(dataDir, { roomId: f.roomId, actorId: f.actorId, restored: true });
      f.deps.storyJudge = acceptJudge();
      const restarted = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-restart",
        utterance: { mode: "broadcast", content: "陈默，你再说一遍刚才的事。" },
      });
      expect(restarted.some((e) => e.type === "conversation.committed")).toBe(true);
      expect(lastPrompt(f.llm, "npc_closed_ma")).toContain("我借你的卡进了侧门");
    } finally {
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
