/**
 * G1b：近期历史随会话持久化、跨重启消费、收件者视角与 notice 隔离。
 * 断言落在生产 createApp 路由与 LlmSwitch 实际收到的 prompt 上，不手造 ConversationHost。
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, expect, it, vi } from "vitest";
import type { LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const headers = { origin: "https://galgame.test", "x-user-id": "u_g1b" };
const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

function config(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

type Call = { req: LlmRequest; prompt: string };
interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  calls: Call[];
  path: string;
  holder: { target?: string; content: string };
  restore: () => void;
}

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const holder = { target: "林晓" as string | undefined, content: "收到。" };
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: "addressed", speaker: "npc_closed_ma", ...(holder.target ? { target: holder.target } : {}), content: holder.content } });
    calls.push({ req, prompt: req.messages.map((m) => `${m.role}:\n${m.content}`).join("\n\n") });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  });
  const app = Fastify();
  registerRoutes(app, deps);
  let roomId = reused?.roomId;
  let actorId = reused?.actorId;
  if (!roomId) {
    const res = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("room missing");
  return { app, deps, roomId, actorId, calls, holder, path: `/api/v1/rooms/${roomId}`, restore: () => spy.mockRestore() };
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}

async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function say(f: Fx, npcId: string, content: string, mode = "addressed", clientTurnId = `g1b-${npcId}-${Date.now()}`): Promise<string> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: { id: `utt_${npcId}_${f.calls.length}`, mode, target: npcId, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.body).not.toContain('"recent"');
  return res.body;
}

function bodiesInPlayerInput(prompt: string): string[] {
  return [...prompt.matchAll(/<player_input[^>]*>([\s\S]*?)<\/player_input>/g)].map((m) => m[1]!);
}

it("G1b 生产路由：notice 不进玩家原话；近期历史落盘、重启复用并只给收件者", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    const turnId = "g1b-history-1";
    await say(f, "npc_closed_ma", "我只对陈默说。", "addressed", turnId);

    const jinCall = f.calls.find((call) => call.req.actorId === "npc_closed_jin");
    expect(jinCall, "食堂里老赵应作为旁听者收到本轮投递").toBeTruthy();
    const jinBodies = bodiesInPlayerInput(jinCall!.prompt);
    expect(jinBodies.join("\n")).toContain("我只对陈默说。");
    expect(jinBodies.join("\n")).not.toContain("提示");
    expect(jinCall!.prompt).toContain("提示：这句话是对");

    const stateRes = await f.app.inject({ method: "GET", url: `${f.path}/state`, headers });
    expect(stateRes.statusCode, stateRes.body).toBe(200);
    expect(stateRes.body).not.toContain('"recent"'); // 内部历史只在快照文件里

    const host = f.deps.conversation?.host;
    const before = host?.getByRoom(f.roomId);
    expect(before).toBeTruthy();
    expect(recentOf(before!).length).toBe(1);
    const beforeId = before!.id;

    const file = join(dataDir, "rooms", f.roomId, "conversation-sessions.json");
    const raw = JSON.parse(await readFile(file, "utf8")) as { version: number; sessions: Array<{ recent?: unknown[] }> };
    expect(raw.version).toBe(2);
    expect(raw.sessions[0]?.recent?.length).toBe(1);

    // 重放同一个 clientTurnId：命中幂等缓存，不再调模型，也不新增历史。
    await say(f, "npc_closed_ma", "我只对陈默说。", "addressed", turnId);
    expect(f.calls.filter((call) => call.req.actorId === "npc_closed_ma")).toHaveLength(1);

    f.restore();
    await f.app.close();
    f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
    expect(f.deps.conversation?.host.getByRoom(f.roomId)?.id).toBe(beforeId);
    expect(f.calls).toHaveLength(0);

    // 重启后向老赵追问：同 session 的历史必须出现在老赵的 prompt，notice 仍在 player_input 外。
    await say(f, "npc_closed_jin", "你刚才听到了吗？");
    const jinAfter = f.calls.find((call) => call.req.actorId === "npc_closed_jin");
    expect(jinAfter).toBeTruthy();
    const afterBodies = bodiesInPlayerInput(jinAfter!.prompt);
    expect(afterBodies.join("\n")).toContain("我只对陈默说。");
    expect(afterBodies.join("\n")).not.toContain("提示");
    expect(jinAfter!.prompt).toContain("提示：这句话是对");
    expect(jinAfter!.prompt).toContain("我只对陈默说。");
    expect((jinAfter!.prompt.match(/我只对陈默说。/g) ?? []).length).toBe(1);

    // 私信只给陈默：老赵的历史里不得出现私信正文。
    await say(f, "npc_closed_ma", "只给陈默的私信。", "dm");
    await say(f, "npc_closed_jin", "你听见私信了吗？");
    const jinPrivate = [...f.calls].reverse().find((call) => call.req.actorId === "npc_closed_jin");
    expect(jinPrivate).toBeTruthy();
    expect(jinPrivate!.prompt).not.toContain("只给陈默的私信。");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 快照写失败：已提交回合仍可在内存继续，未被当作未提交回滚", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-savefail-"));
  const f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    const runtime = f.deps.conversation!;
    const original = runtime.dataDir;
    (runtime as { dataDir?: string }).dataDir = "/dev/null/g1b-unwritable";
    await say(f, "npc_closed_ma", "写快照失败也要继续。");
    const session = runtime.host.getByRoom(f.roomId);
    expect(session).toBeTruthy();
    expect(recentOf(session!).length).toBeGreaterThan(0);
    expect(f.deps.conversation?.host.getByRoom(f.roomId)?.status).toBe("open");
    (runtime as { dataDir?: string }).dataDir = original;
    // 恢复写入后再提交一轮，快照必须包含两轮已提交历史。
    await say(f, "npc_closed_ma", "恢复后第二轮。");
    expect(recentOf(runtime.host.getByRoom(f.roomId)!)).toHaveLength(2);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);


it("G1b 长历史：最近连续问答优先，旧轮次和超预算行被裁掉", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-budget-"));
  const f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    for (let i = 1; i <= 7; i++) {
      await say(f, "npc_closed_ma", `第${i}段：${"长".repeat(360)}`, "addressed", `g1b-budget-${i}`);
    }
    const session = f.deps.conversation?.host.getByRoom(f.roomId);
    expect(session).toBeTruthy();
    expect(recentOf(session!)).toHaveLength(6);
    const latest = [...f.calls].reverse().find((call) => call.req.actorId === "npc_closed_ma");
    expect(latest).toBeTruthy();
    const start = latest!.prompt.indexOf("【更早的对话】");
    const end = latest!.prompt.indexOf("【这一轮】");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const history = latest!.prompt.slice(start, end);
    expect(history).toContain("第6段");
    expect(history).not.toContain("第1段");
    expect(latest!.prompt).toContain("第7段");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

