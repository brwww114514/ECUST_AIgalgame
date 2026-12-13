/**
 * G1b：近期历史随会话持久化、跨重启消费、收件者视角与 notice 隔离。
 * 复审修复：收件人当时可知的称呼（投递时冻结）、各通道的收件者裁剪、同一次发言只留一份（按身份，不按正文）。
 * 断言落在生产 createApp 路由与 LlmSwitch 实际收到的 prompt 上，不手造 ConversationHost。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
type Sse = { type: string; data: Record<string, unknown> };
interface Delivery {
  to: string; speaker: string; mode: string; target?: string; content?: string; action?: string; notice?: string;
  speakerLabel?: string; targetLabel?: string; memoryId?: string;
}
interface Round { body: string; calls: Call[]; events: Sse[] }
interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  calls: Call[];
  path: string;
  /** actorId → 模型原始输出；没登记的一律沉默，避免测试里出现计划外的 NPC 台词 */
  replies: Map<string, string>;
  restore: () => void;
}

const SILENT = JSON.stringify({ kind: "silent", reason: "这一轮不插话" });
const replyTo = (target: string, content: string, id = "utt_reply"): string =>
  JSON.stringify({ kind: "speak", utterance: { id, mode: "addressed", target, content } });

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const replies = new Map<string, string>();
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const raw = replies.get(req.actorId ?? "") ?? SILENT;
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
  return { app, deps, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`, replies, restore: () => spy.mockRestore() };
}

/** 重启：关掉旧进程状态，用同一 dataDir 重新 createApp（生产启动路径） */
async function restart(f: Fx, dataDir: string): Promise<Fx> {
  f.restore();
  await f.app.close();
  return boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}

async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

/** 发一轮玩家发言；calls/events 只含本轮新增，调用前先记基线 */
async function say(
  f: Fx, npcId: string, content: string, mode = "addressed",
  clientTurnId = `g1b-${npcId}-${f.calls.length}`, action?: string,
): Promise<Round> {
  const before = f.calls.length;
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: {
      id: `utt_${clientTurnId}`, mode, target: npcId,
      ...(content ? { content } : {}),
      ...(action === undefined ? {} : { action }),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.body).not.toContain('"recent"');
  return { body: res.body, calls: f.calls.slice(before), events: sseEvents(res.body) };
}

function sseEvents(body: string): Sse[] {
  return body.split("\n\n").flatMap((chunk) => {
    const type = /^event: (.+)$/m.exec(chunk)?.[1];
    const data = /^data: (.+)$/m.exec(chunk)?.[1];
    return type && data ? [{ type, data: JSON.parse(data) as Record<string, unknown> }] : [];
  });
}
function deliveriesTo(events: Sse[], to: string): Delivery[] {
  return events
    .filter((e) => e.type === "conversation.utterance")
    .map((e) => e.data.delivery as Delivery)
    .filter((d) => d.to === to);
}
function actorsOf(calls: Call[]): string[] {
  return [...new Set(calls.map((c) => c.req.actorId ?? ""))].sort();
}
function only(calls: Call[], npcId: string): Call {
  const list = calls.filter((c) => c.req.actorId === npcId);
  expect(list, `本轮 ${npcId} 的调用数应为 1，实际 ${list.length}`).toHaveLength(1);
  return list[0]!;
}
function thisRound(prompt: string): string {
  const start = prompt.indexOf("【这一轮】");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  const rest = prompt.slice(start);
  const end = rest.search(/\n玩家(在场|不在场)/);
  return end < 0 ? rest : rest.slice(0, end);
}
function historySection(prompt: string): string {
  const start = prompt.indexOf("【更早的对话】");
  const end = prompt.indexOf("【这一轮】");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return prompt.slice(start, end);
}
function memoryLines(prompt: string): string[] {
  const start = prompt.indexOf("【当前地点】");
  const end = prompt.indexOf("【更早的对话】");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return prompt.slice(start, end).split("\n").filter((l) => l.startsWith("- ["));
}
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
function bodiesInPlayerInput(prompt: string): string[] {
  // 只认真正的包裹标签（带 speaker 属性）；静态规则里裸写的 <player_input> 不算
  return [...prompt.matchAll(/<player_input speaker="[^"]*">([\s\S]*?)<\/player_input>/g)].map((m) => m[1]!);
}

/**
 * 模拟升级前写盘的 v2 快照：删掉称呼与记忆身份字段；
 * legacyNotice=true 时把点名提示换回当时写进去的真名（0c7bbe8 的行为）。
 */
async function degradeSnapshotToLegacy(f: Fx, dataDir: string, legacyNotice: boolean): Promise<void> {
  const file = join(dataDir, "rooms", f.roomId, "conversation-sessions.json");
  const raw = JSON.parse(await readFile(file, "utf8")) as {
    sessions: Array<{ recent?: Array<{ deliveries: Array<Record<string, unknown>> }> }>;
  };
  let rewritten = 0;
  for (const s of raw.sessions) {
    for (const r of s.recent ?? []) {
      for (const d of r.deliveries) {
        delete d.speakerLabel;
        delete d.targetLabel;
        delete d.memoryId;
        if (legacyNotice && d.mode === "addressed" && d.target && typeof d.notice === "string") {
          d.notice = "这句话是对 陈默 说的";
          rewritten += 1;
        }
      }
    }
  }
  if (legacyNotice) expect(rewritten, "旧档模拟应至少改写一条点名提示").toBeGreaterThan(0);
  await writeFile(file, JSON.stringify(raw));
}

it("G1b 称呼：旁听者当轮/后续/重启只看到自己当时可知的称呼，旧 v2 副本安全降级", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-alias-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    const text = "这句话我只说给你听。";
    const r1 = await say(f, "npc_closed_ma", text, "addressed", "g1b-alias-1");
    expect(actorsOf(r1.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);

    // 当轮：旁听者看到的是老赵知识表里对玩家的称呼；目标本人看到的是「你」。
    const jin1 = only(r1.calls, "npc_closed_jin");
    expect(thisRound(jin1.prompt)).toContain("玩家 → 那个学生助理（你是旁听");
    expect(thisRound(jin1.prompt)).toContain("提示：这句话是对 那个学生助理 说的");
    expect(jin1.prompt).not.toContain("陈默");
    expect(bodiesInPlayerInput(jin1.prompt)).toEqual([text]);
    expect(thisRound(only(r1.calls, "npc_closed_ma").prompt)).toContain("玩家 → 你（");

    // 玩家本人只拿到自己那一份：有正文、没有 notice，也没有 NPC 侧的称呼与记忆身份。
    const mine = deliveriesTo(r1.events, f.actorId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ to: f.actorId, speaker: f.actorId, mode: "addressed", content: text });
    expect(mine[0]!.target).toBeUndefined(); // 玩家不是被点名的一方，拿不到 target（既有投影规则）
    expect(mine[0]!.notice).toBeUndefined();
    expect(mine[0]!.speakerLabel).toBeUndefined();
    expect(mine[0]!.targetLabel).toBeUndefined();
    expect(mine[0]!.memoryId).toBeUndefined();

    // 后续轮：老赵的历史里这句话仍用他当时可知的称呼，notice 在 player_input 外。
    const r2 = await say(f, "npc_closed_jin", "你刚才听到了吗？", "addressed", "g1b-alias-2");
    expect(actorsOf(r2.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    const jin2 = only(r2.calls, "npc_closed_jin");
    const h2 = historySection(jin2.prompt);
    expect(h2).toContain("第1轮 玩家 → 那个学生助理（你是旁听");
    expect(h2).toContain("提示：这句话是对 那个学生助理 说的");
    expect(bodiesInPlayerInput(h2)).toEqual([text]);
    expect(jin2.prompt).not.toContain("陈默");
    const maHistory = historySection(only(r2.calls, "npc_closed_ma").prompt);
    expect(maHistory).toContain("第1轮 玩家 → 你（");
    expect(maHistory).not.toContain("你是旁听");

    // 重启后：同一 session 的历史仍在，称呼不变。
    f = await restart(f, dataDir);
    expect(f.calls).toHaveLength(0);
    const r3 = await say(f, "npc_closed_jin", "重启后你还记得吗？", "addressed", "g1b-alias-3");
    expect(actorsOf(r3.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    const jin3 = only(r3.calls, "npc_closed_jin");
    const h3 = historySection(jin3.prompt);
    expect(h3).toContain("第1轮 玩家 → 那个学生助理（你是旁听");
    expect(h3).toContain("提示：这句话是对 那个学生助理 说的");
    expect(h3).toContain("第2轮 玩家 → 你（");
    expect(bodiesInPlayerInput(h3)).toEqual([text, "你刚才听到了吗？"]);
    expect(jin3.prompt).not.toContain("陈默");

    // 旧 v2 副本（没有称呼字段、notice 带真名）必须安全降级：按当前知识表重算，不得把真名带回来。
    await degradeSnapshotToLegacy(f, dataDir, true);
    f = await restart(f, dataDir);
    const r4 = await say(f, "npc_closed_jin", "旧档里你听到什么？", "addressed", "g1b-alias-4");
    const jin4 = only(r4.calls, "npc_closed_jin");
    const h4 = historySection(jin4.prompt);
    expect(h4).toContain("第1轮 玩家 → 那个学生助理（你是旁听");
    expect(h4).toContain("提示：这句话是对 那个学生助理 说的");
    expect(h4).not.toContain("陈默");
    expect(h4).not.toContain("npc_closed_ma");
    expect(jin4.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 生产路由：私信重启后收件人有正文、旁听无；跨重启原样重放", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-dm-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    f.replies.set("npc_closed_ma", replyTo("林晓", "收到。"));
    const turnId = "g1b-dm-1";
    const r1 = await say(f, "npc_closed_ma", "我只给你发私信。", "dm", turnId);
    expect(actorsOf(r1.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    expect(only(r1.calls, "npc_closed_jin").prompt).not.toContain("我只给你发私信。");
    expect(bodiesInPlayerInput(thisRound(only(r1.calls, "npc_closed_ma").prompt))).toEqual(["我只给你发私信。"]);
    expect(deliveriesTo(r1.events, f.actorId).map((d) => d.content)).toEqual(["我只给你发私信。", "收到。"]);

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
    const replay = await say(f, "npc_closed_ma", "我只给你发私信。", "dm", turnId);
    expect(replay.calls).toHaveLength(0);
    expect(recentOf(host!.getByRoom(f.roomId)!).length).toBe(1);

    f = await restart(f, dataDir);
    expect(f.deps.conversation?.host.getByRoom(f.roomId)?.id).toBe(beforeId);
    expect(f.calls).toHaveLength(0);

    // 重启后向陈默追问：私信正文必须出现在陈默的 prompt；老赵没有这条私信。
    const after = await say(f, "npc_closed_ma", "你收到私信了吗？", "addressed", "g1b-dm-2");
    const maAfter = only(after.calls, "npc_closed_ma");
    expect(bodiesInPlayerInput(historySection(maAfter.prompt))).toEqual(["我只给你发私信。"]);
    expect(count(maAfter.prompt, "我只给你发私信。")).toBe(1);
    const jinAfter = only(after.calls, "npc_closed_jin");
    expect(jinAfter.prompt).not.toContain("我只给你发私信。");
    expect(jinAfter.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 生产路由：悄悄话只给目标正文，旁听只看到替代动作", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-whisper-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    f.replies.set("npc_closed_ma", replyTo("林晓", "收到。"));
    const r1 = await say(f, "npc_closed_ma", "别声张。", "whisper", "g1b-whisper-1", "贴耳说了一句话");
    expect(actorsOf(r1.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);

    const maPrompt = only(r1.calls, "npc_closed_ma").prompt;
    expect(bodiesInPlayerInput(maPrompt)).toEqual(["别声张。"]);
    expect(thisRound(maPrompt)).toContain("玩家 → 你（content）：<player_input speaker=\"玩家\">别声张。</player_input>");
    const jinPrompt = only(r1.calls, "npc_closed_jin").prompt;
    expect(jinPrompt).not.toContain("别声张。");
    expect(jinPrompt).not.toContain("贴耳说了一句话");
    expect(thisRound(jinPrompt)).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(bodiesInPlayerInput(thisRound(jinPrompt))).toEqual([]);

    // 玩家本人拿到正文；旁听者的那份投递只有替代动作。
    expect(deliveriesTo(r1.events, f.actorId).map((d) => d.content)).toEqual(["别声张。", "收到。"]);
    const host = f.deps.conversation!.host;
    const jinCopy = recentOf(host.getByRoom(f.roomId)!)[0]!.deliveries.find((d) => d.to === "npc_closed_jin");
    expect(jinCopy).toBeDefined();
    expect(jinCopy!.content).toBeUndefined();
    expect(jinCopy!.action).toBeTruthy();
    expect(jinCopy!.action).not.toBe("贴耳说了一句话");

    // 下一轮：老赵的历史里只有替代动作，没有悄悄话正文。
    const r2 = await say(f, "npc_closed_jin", "刚才有人凑近说话吗？", "addressed", "g1b-whisper-2");
    const jinAfter = only(r2.calls, "npc_closed_jin").prompt;
    expect(jinAfter).not.toContain("别声张。");
    expect(historySection(jinAfter)).toContain("第1轮 玩家 → 那个学生助理（你是旁听，action）");
    expect(jinAfter).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 通道：私信/悄悄话/隐蔽动作重启后仍只给收件者正文，旁听只见替代动作", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-channels-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    const dm = await say(f, "npc_closed_ma", "只给你的私信。", "dm", "g1b-ch-dm");
    expect(actorsOf(dm.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    expect(only(dm.calls, "npc_closed_jin").prompt).not.toContain("只给你的私信。");
    expect(bodiesInPlayerInput(thisRound(only(dm.calls, "npc_closed_ma").prompt))).toEqual(["只给你的私信。"]);
    expect(deliveriesTo(dm.events, f.actorId).map((d) => d.content)).toEqual(["只给你的私信。"]);

    const wh = await say(f, "npc_closed_ma", "别声张。", "whisper", "g1b-ch-whisper", "贴耳说了一句话");
    const jinWh = thisRound(only(wh.calls, "npc_closed_jin").prompt);
    expect(jinWh).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(jinWh).not.toContain("别声张。");
    expect(jinWh).not.toContain("贴耳说了一句话");
    expect(bodiesInPlayerInput(jinWh)).toEqual([]);
    expect(bodiesInPlayerInput(thisRound(only(wh.calls, "npc_closed_ma").prompt))).toEqual(["别声张。"]);

    const sg = await say(f, "npc_closed_ma", "", "signal", "g1b-ch-signal", "三短一长的敲击");
    const jinSg = thisRound(only(sg.calls, "npc_closed_jin").prompt);
    expect(jinSg).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(jinSg).not.toContain("三短一长的敲击");
    expect(bodiesInPlayerInput(jinSg)).toEqual([]);
    expect(thisRound(only(sg.calls, "npc_closed_ma").prompt)).toContain("动作：三短一长的敲击");
    expect(deliveriesTo(sg.events, f.actorId).map((d) => d.action)).toEqual(["三短一长的敲击"]);

    f = await restart(f, dataDir);
    const ask = await say(f, "npc_closed_ma", "刚才的私信你收到了吗？", "addressed", "g1b-ch-after");
    expect(actorsOf(ask.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    const maHistory = historySection(only(ask.calls, "npc_closed_ma").prompt);
    expect(bodiesInPlayerInput(maHistory)).toEqual(["只给你的私信。", "别声张。"]);
    expect(maHistory).toContain("动作：三短一长的敲击");
    const jinAfter = only(ask.calls, "npc_closed_jin");
    const jinHistory = historySection(jinAfter.prompt);
    expect(jinHistory).not.toContain("只给你的私信。");
    expect(jinHistory).not.toContain("别声张。");
    expect(jinHistory).not.toContain("贴耳说了一句话");
    expect(jinHistory).not.toContain("三短一长的敲击");
    expect(jinHistory).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(jinAfter.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 去重：同文不同轮各自保留，同一次发言只留一份，跨重启/重放不变", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-dedupe-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // 陈默只在第 1、2、7、8 轮说同一句「收到。」；第 9 轮发问时历史窗口是第 3–8 轮。
    const speaking = new Set([1, 2, 7, 8]);
    const rounds: Round[] = [];
    for (let i = 1; i <= 9; i++) {
      f.replies.set("npc_closed_ma", speaking.has(i) ? replyTo("林晓", "收到。", `utt_ma_${i}`) : SILENT);
      rounds.push(await say(f, "npc_closed_ma", "继续。", "addressed", `g1b-dedupe-${i}`));
    }
    for (const r of rounds) {
      expect(actorsOf(r.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
      const mine = deliveriesTo(r.events, f.actorId).map((d) => [d.speaker === f.actorId ? "player" : d.speaker, d.content]);
      expect(mine).toEqual(speaking.has(rounds.indexOf(r) + 1) ? [["player", "继续。"], ["npc_closed_ma", "收到。"]] : [["player", "继续。"]]);
    }

    // 第 9 轮：第 7、8 轮在历史里；第 1、2 轮已掉出窗口，各自作为独立记忆保留。
    const ma9 = only(rounds[8]!.calls, "npc_closed_ma");
    expect(count(historySection(ma9.prompt), "收到。")).toBe(2);
    expect(memoryLines(ma9.prompt).filter((l) => l.includes("收到。"))).toHaveLength(2);
    expect(count(ma9.prompt, "收到。")).toBe(4);
    expect(only(rounds[8]!.calls, "npc_closed_jin").prompt).not.toContain("陈默");

    // 重启后第 10 轮：窗口变成第 4–9 轮，第 1、2 轮仍在记忆里。
    f = await restart(f, dataDir);
    f.replies.set("npc_closed_ma", SILENT);
    const r10 = await say(f, "npc_closed_ma", "继续。", "addressed", "g1b-dedupe-10");
    const ma10 = only(r10.calls, "npc_closed_ma");
    expect(count(historySection(ma10.prompt), "收到。")).toBe(2);
    expect(memoryLines(ma10.prompt).filter((l) => l.includes("收到。"))).toHaveLength(2);
    expect(count(ma10.prompt, "收到。")).toBe(4);

    // 重放同一个 clientTurnId：不新增调用、不新增历史。
    const replay = await say(f, "npc_closed_ma", "继续。", "addressed", "g1b-dedupe-10");
    expect(replay.calls).toHaveLength(0);
    expect(recentOf(f.deps.conversation!.host.getByRoom(f.roomId)!).length).toBe(6);

    // 旧副本没有记忆身份：无法证明是同一次，就都留着（宁可多给一句，也不吞掉别的轮次）。
    await degradeSnapshotToLegacy(f, dataDir, false);
    f = await restart(f, dataDir);
    f.replies.set("npc_closed_ma", SILENT);
    const r11 = await say(f, "npc_closed_ma", "继续。", "addressed", "g1b-dedupe-11");
    const ma11 = only(r11.calls, "npc_closed_ma");
    expect(count(historySection(ma11.prompt), "收到。")).toBe(2);
    // 最近两句「自己说过」+ 四条召回都没法证明是同一次，就都留着
    expect(memoryLines(ma11.prompt).filter((l) => l.includes("收到。"))).toHaveLength(6);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 去重：前 500 字相同但不是同一次发言的两句，不会被当成同一条删掉", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-prefix-"));
  const f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // content 400 字 + action 98 字：落库时截到 500 字，第 1 轮与第 8 轮的记忆正文完全相同，只差最后一个字。
    // 正文用 ASCII：CJK 按 1 字 1 token 估算，500 字的一条就超出 500 token 的召回预算，永远召不回来。
    const long = "a".repeat(400);
    const action = (last: string) => "b".repeat(97) + last;
    let last: Round | undefined;
    for (let i = 1; i <= 9; i++) {
      f.replies.set("npc_closed_ma", i === 1 || i === 8
        ? JSON.stringify({ kind: "speak", utterance: { id: `utt_ma_${i}`, mode: "addressed", target: "林晓", content: long, action: action(i === 1 ? "甲" : "乙"), salience: i === 1 ? 5 : 1 } })
        : SILENT);
      last = await say(f, "npc_closed_ma", "继续。", "addressed", `g1b-prefix-${i}`);
    }
    const ma9 = only(last!.calls, "npc_closed_ma");
    const history = historySection(ma9.prompt);
    // 第 8 轮那句在历史里（窗口第 3–8 轮）；第 1 轮那句已掉出窗口，必须作为独立记忆保留。
    expect(history).toContain(`动作：${action("乙")}`);
    const longMemories = memoryLines(ma9.prompt).filter((l) => l.includes("aaaa"));
    expect(longMemories).toHaveLength(1);
    expect(longMemories[0]).toContain("甲");
    expect(longMemories[0]).not.toContain("乙");
    expect(history).not.toContain("甲");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
