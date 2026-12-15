/**
 * G1a：逐 NPC 事实/场景投影、称呼、t1/t2/t4 解锁、记忆 ingest 与旧档兼容。
 *
 * 关键断言尽量落在 createApp 的生产路由和 LlmSwitch 模型端口收到的 prompt 上；
 * 直接投影只用于核对结构，不替代真实调用。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, expect, it, vi } from "vitest";
import type { Envelope, LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import {
  closedKnowledge, closedProps, closedStacks, closedTasks,
} from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge, knowledgeDiagnostics, legacyClosedSeedContent } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { evidenceShownToNpc, heldEvidence } from "../../../content/story/closed-stacks/closed-stacks.ts";
import { memorySuppressed } from "../../../packages/engine/src/v2/npc-agent.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";
import { isT3CandidateQuestions, t3CompleteAnswers } from "./closed-stacks-t3-test-answers.ts";

const headers = { origin: "https://galgame.test", "x-user-id": "u_g1a" };

const LEGACY_SEEDS_7335306: Readonly<Record<string, string>> = {
  npc_closed_lin: `林静，图书馆流通部管理员，闭架库老馆员。你话少，记性好。
林晓是图书馆学生助理，你认识她，但只是工作上的照面。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
  npc_closed_yan: `顾青，古籍部老师，1985 年捐赠人顾明远的儿子。你讲版本学，体面，怕查旧账。
林晓是图书馆学生助理，你在馆里见过她，但不熟。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
  npc_closed_ma: `陈默，林晓的同寝室室友，也是图书馆学生助理。你嘴碎，怕担责。
林晓是你同寝室的室友，你认识她，平时会借她的东西。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
  npc_closed_zhou: `陆廷，图书馆馆长。你场面话满分，急着保住学校评估。
林晓是图书馆学生助理，你认得她这张脸。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
  npc_closed_jin: `老赵，一食堂小卖部老板，私下收旧书。你认钱不认人。
林晓是常来食堂的学生，你见过她，不知道她叫什么。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
  npc_closed_bai: `老许，刑警，负责闭架库命案。你只认证据，不急着抓人。
林晓是图书馆学生助理，你允许她看证物袋里的书柜钥匙。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
  npc_closed_lu: `老孙，保卫处夜班，在闭架库外巡逻。你怕丢工作，嘴硬心软。
林晓是图书馆学生助理，你夜里见过她进出。
今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓；你对她说的话可能是猜测，不要替她确认你没见过的真相。`,
};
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
  model: { mode: string; target?: string; content: string };
  restore: () => void;
}

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const holder = { actorId: reused?.actorId ?? "", mode: "addressed", target: "林晓" as string | undefined, content: "收到。" };
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    // G2：speaker 由程序确定，模型自称是别人会被判伪造；夹具改为按实际调用者署名（原来对所有 NPC 硬写 npc_closed_lin）。
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: holder.mode, ...(req.actorId ? { speaker: req.actorId } : {}), ...(holder.target ? { target: holder.target } : {}), content: holder.content } });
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
  holder.actorId = actorId;
  return { app, deps, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`, model: holder, restore: () => spy.mockRestore() };
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}

function sseEvents(body: string): Array<{ type: string; data: any }> {
  return body.split("\n\n").flatMap((block) => {
    const type = block.match(/^event: ([^\n]+)/m)?.[1];
    const data = block.match(/^data: ([^\n]+)/m)?.[1];
    if (!type || !data) return [];
    try { return [{ type, data: JSON.parse(data) }]; } catch { return []; }
  });
}

async function talkSse(f: Fx, npcId: string, content: string, mode = "addressed") {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId: `g1a-sse-${npcId}-${Date.now()}`,
    utterance: { id: `utt_sse_${npcId}_${f.calls.length}`, mode, target: npcId, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  return sseEvents(res.body);
}

async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function inspect(f: Fx, step: string, propId: string): Promise<void> {
  const res = await post(f, `${f.path}/story/inspect`, { step, propId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function verify(f: Fx, payload: Record<string, unknown>) {
  const res = await post(f, `${f.path}/story/verify`, payload);
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}

async function promptAt(f: Fx, npcId: string, locId: string, content = "你好"): Promise<string> {
  await move(f, locId);
  return talkTo(f, npcId, content);
}

async function talkTo(f: Fx, npcId: string, content = "你好"): Promise<string> {
  const before = f.calls.length;
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId: `g1a-${npcId}-${Date.now()}`,
    utterance: { id: `utt_${npcId}_${f.calls.length}`, mode: "addressed", target: npcId, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  const fresh = f.calls.slice(before);
  const mine = fresh.filter((call) => call.req.actorId === npcId);
  expect(mine.length, `no model call for ${npcId}: ${res.body}`).toBe(1);
  return mine[0]!.prompt;
}

const NATURAL: Record<string, string> = {
  t1: "工作证上写着周文英，她今晚是在这里值班吗？",
  t2: "钥匙板上少了一个闭架库备用钥匙的钩子，另一件在古籍部；案发时段有没有人用过？",
  t3: "17:25 刷我校园卡的是同宿舍学生助理陈默。你是不是借了我的卡从侧门进去？进去做什么？",
  t4: "门锁上有新鲜黄铜划痕，周文英口袋里的钥匙是书柜钥匙，不是门钥匙。法医说她的伤是怎么造成的？她能不能自己锁门？",
};

function accept() {
  return { decide: async (_context: Record<string, unknown>, questions: Record<string, unknown>) => {
    if (isT3CandidateQuestions(questions)) return { answers: t3CompleteAnswers() };
    return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } };
  } };
}

async function appendLegacyMemory(f: Fx, npcId: string, content: string, tags: string[]): Promise<void> {
  const seq = (await f.deps.store.events(f.roomId, 0)).length + 1;
  const cause = {
    v: 1 as const,
    id: `evt_legacy_${f.roomId}_${seq}`,
    roomId: f.roomId,
    seq,
    ts: Date.now(),
    actorId: npcId,
    type: "room.bootstrap" as const,
    payload: {},
  };
  const res = await f.deps.arbiter.apply(f.roomId, [{
    op: "memory.write",
    args: { ownerId: npcId, content, tags, salience: 8, visibility: "private", about: [f.actorId] },
    reason: "7335306 legacy fixture",
  }], cause);
  expect(res.ok, JSON.stringify(res)).toBe(true);
}

async function advance(f: Fx, stepCount: number, start = 0): Promise<void> {
  f.deps.storyJudge = accept();
  for (const task of closedTasks.slice(start, stepCount)) {
    for (const prop of closedProps.filter((entry) => entry.taskIds.includes(task.id))) {
      await move(f, prop.locId);
      await inspect(f, task.id, prop.id);
    }
    await move(f, task.doneAtLoc);
    const res = await verify(f, {
      step: task.id, text: (NATURAL[task.id] ?? task.verify.claims.join("；")) || "按剧情核对",
      ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}),
      clientTurnId: `g1a-${task.id}`,
    });
    expect(res.statusCode, `${task.id}: ${res.body}`).toBe(200);
    expect(res.json().accepted, `${task.id}: ${res.body}`).toBe(true);
  }
}

it("G1a 七人生产模型端口：本人场景/称呼/来源，无 secret、未来证词或跨人资料", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-seven-"));
  const f = await boot(dataDir);
  try {
    const inspected = await post(f, `${f.path}/story/inspect`, { step: "t1", propId: "lib_stretcher" });
    expect(inspected.statusCode, inspected.body).toBe(200);
    const brief = inspected.json<{ investigation: { briefing: { situation: string } } }>().investigation.briefing.situation;
    expect(brief).not.toContain("门从里面锁着");
    expect(brief).not.toContain("钥匙在她口袋里");
    const homes: Array<[string, string, string]> = [
      ["npc_closed_lin", "loc_library", "图书馆一楼流通台"],
      ["npc_closed_yan", "loc_teaching_1", "第一教学楼古籍部"],
      ["npc_closed_ma", "loc_canteen", "一食堂小卖部"],
      ["npc_closed_zhou", "loc_teaching_1", "第一教学楼古籍部办公室外"],
      ["npc_closed_jin", "loc_canteen", "一食堂小卖部"],
      ["npc_closed_bai", "loc_health", "校医院走廊"],
      ["npc_closed_lu", "loc_playground", "操场侧门"],
    ];
    for (const [npcId, locId, scene] of homes) {
      await move(f, locId);
      const prompt = await talkTo(f, npcId);
      expect(prompt, npcId).toContain(`【当前地点】${scene}`);
      expect(prompt, npcId).toContain("（来源：你所在的位置）");
      expect(prompt, npcId).not.toContain("【当前场景】");
      const doc = closedKnowledge.find((entry) => entry.npcId === npcId)!;
      for (const secret of doc.secret) expect(prompt, `${npcId} leaked secret`).not.toContain(secret);
      expect(prompt, `${npcId} leaked testimony id`).not.toMatch(/ts_[a-z_]+/);
      if (npcId === "npc_closed_lin") {
        expect(prompt).toContain("你在一楼看不见里面的情况");
        expect(prompt).not.toContain("三楼闭架库门口拉起警戒线");
      }
      if (npcId === "npc_closed_jin") {
        // 老赵不知道玩家姓名；人物标签不能自动暴露真名。
        expect(prompt).not.toContain("林晓");
        expect(prompt).toContain("那位学生（不知道名字）");
      }
      for (const other of closedKnowledge) {
        if (other.npcId === npcId) continue;
        for (const secret of other.secret) expect(prompt, `${npcId} leaked ${other.npcId}`).not.toContain(secret);
      }
    }
    // 离开图书馆后，林静不在场：不能继续拿玩家所在地点给她编场景。
    await move(f, "loc_canteen");
    const awayState = await f.deps.store.snapshot(f.roomId);
    const awayLin = closedStacksKnowledge(awayState, "npc_closed_lin")!;
    expect(awayLin.location).toBeUndefined();
    expect(awayLin.scene).toHaveLength(0);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1a t1/t2/t4：解锁后证词延续、withheld 移除，t4 后老许/林静各收本人视角", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-t4-"));
  const f = await boot(dataDir);
  try {
    f.deps.storyJudge = accept();
    await move(f, "loc_library");
    await inspect(f, "t1", "lib_stretcher");
    const t1 = await verify(f, {
      step: "t1", target: "npc_closed_lin", text: NATURAL.t1!, clientTurnId: "g1a-t1",
    });
    expect(t1.json().accepted, t1.body).toBe(true);
    const state1 = await f.deps.store.snapshot(f.roomId);
    const lin1 = closedStacksKnowledge(state1, "npc_closed_lin")!;
    expect(lin1.withheld).toHaveLength(0);
    expect(JSON.stringify(lin1.authoritative)).toContain("周文英今晚值班");
    expect(JSON.stringify(lin1.witnessed)).not.toContain("周文英今晚值班");

    await move(f, "loc_library");
    await inspect(f, "t2", "lib_keyboard");
    const t2 = await verify(f, {
      step: "t2", target: "npc_closed_lin", text: NATURAL.t2!, clientTurnId: "g1a-t2",
    });
    expect(t2.json().accepted, t2.body).toBe(true);
    await advance(f, 4, 2);
    const state4 = await f.deps.store.snapshot(f.roomId);
    expect(state4.entities[f.actorId]?.attrs.story_step).toBe("t5");
    const lin4 = closedStacksKnowledge(state4, "npc_closed_lin")!;
    const bai4 = closedStacksKnowledge(state4, "npc_closed_bai")!;
    expect(JSON.stringify(lin4)).not.toContain("法医说");
    expect(JSON.stringify(lin4)).not.toContain("现场初步判断（未经证实）");
    expect(JSON.stringify(bai4)).toContain("你到现场时门是撬开的");
    expect(JSON.stringify(bai4)).toContain("法医说");
    expect(JSON.stringify(bai4)).not.toContain("等尸检报告");
    expect(JSON.stringify(bai4)).not.toContain("钥匙在她口袋里");

    await move(f, "loc_library");
    const linPrompt = await talkTo(f, "npc_closed_lin", "老许后来怎么说？");
    expect(linPrompt).toContain("周文英今晚值班");
    expect(linPrompt).not.toContain("法医说");
    await move(f, "loc_health");
    const baiPrompt = await talkTo(f, "npc_closed_bai", "法医报告呢？");
    expect(baiPrompt).toContain("法医说");
    expect(baiPrompt).not.toContain("现场初步判断（未经证实）");
    expect(baiPrompt).not.toContain("钥匙在她口袋里");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1a 生产 SSE 寻址：林晓称呼可落到玩家，未知/自指/陌生人不通配，私语只给目标", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-target-"));
  const f = await boot(dataDir);
  try {
    const check = (events: Array<{ type: string; data: any }>, npcId: string) => {
      const deliveries = events
        .filter((e) => e.type === "conversation.utterance")
        .map((e) => e.data.delivery)
        .filter((d) => d.speaker === npcId && d.to === f.actorId);
      const committed = events.find((e) => e.type === "conversation.committed");
      const outcome = committed?.data.outcomes?.find((o: any) => o.npcId === npcId);
      return { deliveries, committed, outcome };
    };

    // 实测形状：模型 target 是角色称呼“林晓”，不是玩家 ActorId。
    const first = await talkSse(f, "npc_closed_lin", "周文英今晚是值班管理员吗？");
    const firstCheck = check(first, "npc_closed_lin");
    expect(firstCheck.deliveries).toHaveLength(1);
    expect(firstCheck.deliveries[0].content).toBe("收到。");
    expect(firstCheck.deliveries[0].channels).toContain("content");
    expect(firstCheck.outcome?.kind).toBe("speak");
    expect(firstCheck.committed).toBeTruthy();

    // 模型没给 target 时，程序只为唯一定向本人的直问补回复对象。
    f.model.target = undefined;
    const noTarget = await talkSse(f, "npc_closed_lin", "你再说一遍？");
    expect(check(noTarget, "npc_closed_lin").deliveries).toHaveLength(1);
    expect(check(noTarget, "npc_closed_lin").outcome?.kind).toBe("speak");

    // 未知名字/目标自指不能通配到玩家。
    f.model.target = "陌生人";
    const unknown = await talkSse(f, "npc_closed_lin", "你怎么看？");
    expect(check(unknown, "npc_closed_lin").deliveries).toHaveLength(0);
    expect(check(unknown, "npc_closed_lin").outcome?.kind).toBe("silent");
    f.model.target = "你";
    const self = await talkSse(f, "npc_closed_lin", "你怎么看？");
    expect(check(self, "npc_closed_lin").deliveries).toHaveLength(0);
    f.model.target = "林静";
    const selfAlias = await talkSse(f, "npc_closed_lin", "你怎么看？");
    expect(check(selfAlias, "npc_closed_lin").deliveries).toHaveLength(0);
    const selfInput = await f.app.inject({
      method: "POST", url: `${f.path}/conversation`, headers,
      payload: { actorId: f.actorId, clientTurnId: "g1a-self", utterance: { mode: "addressed", target: f.actorId, content: "对自己说" } },
    });
    expect(selfInput.statusCode, selfInput.body).toBe(200);
    const selfError = sseEvents(selfInput.body).find((e) => e.type === "conversation.error");
    expect(selfError?.data.message).toBe("target must not be the speaker");

    // 老赵不知道玩家姓名：同一句“林晓”必须安全失败，不能把陌生名字当玩家。
    await move(f, "loc_canteen");
    f.model.target = "林晓";
    const jin = await talkSse(f, "npc_closed_jin", "你认识她吗？");
    expect(check(jin, "npc_closed_jin").deliveries).toHaveLength(0);
    expect(check(jin, "npc_closed_jin").outcome?.kind).toBe("silent");

    // 私语只给目标；旁听的陈默/老赵不能收到 content。
    f.model.mode = "dm";
    const hush = await talkSse(f, "npc_closed_ma", "我只告诉你。", "dm");
    const playerDelivery = hush.find((e) => e.type === "conversation.utterance" && e.data.delivery.speaker === "npc_closed_ma" && e.data.delivery.to === f.actorId);
    const jinDelivery = hush.find((e) => e.type === "conversation.utterance" && e.data.delivery.to === "npc_closed_jin");
    expect(playerDelivery?.data.delivery.content).toBe("收到。");
    expect(jinDelivery?.data.delivery.content).toBeUndefined();
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1a 核对后权威顺序：旧回避不双计，正式交付压在本轮输入前", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-authority-"));
  const f = await boot(dataDir);
  try {
    f.deps.storyJudge = accept();
    await inspect(f, "t1", "lib_stretcher");
    f.model.content = "我不接这个话，先把来意说清楚。";
    const avoided = await talkSse(f, "npc_closed_lin", "工作证上写着周文英，她今晚是在这里值班吗？");
    expect(avoided.some((e) => e.type === "conversation.committed")).toBe(true);

    const v = await verify(f, {
      step: "t1", target: "npc_closed_lin",
      text: "我把工作证给你看：上面写着周文英，闭架库管理员。她今晚是在这里值班吗？",
      clientTurnId: "g1a-authority-t1",
    });
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json().accepted, v.body).toBe(true);

    f.model.content = "我没说谁。名字是你先递过来的。";
    await talkSse(f, "npc_closed_lin", "你刚才说谁值班？她今晚为什么会在这里？");
    const prompt = f.calls.at(-1)!.prompt;
    // 旧回避只在真实历史里保留一份；不能同时作为“你说过”和“更早的对话”重复。
    expect(prompt.split("我不接这个话").length - 1).toBe(1);
    const oldLine = prompt.indexOf("我不接这个话");
    expect(oldLine).toBeGreaterThan(prompt.lastIndexOf("【更早的对话｜"));
    // G2：权威段在动态可信 system 里，位于历史与本轮这两层数据之前
    const authority = prompt.indexOf("【已发生·已确认优先】");
    expect(authority).toBeGreaterThan(prompt.indexOf("system:\n【剧情·基础】"));
    expect(authority).toBeLessThan(prompt.lastIndexOf("【更早的对话｜"));
    expect(authority).toBeLessThan(prompt.lastIndexOf("【这一轮｜"));
    expect(prompt).toContain("第1步核对后");
    expect(prompt).toContain("周文英今晚值班");
    // t1 已交付，但 t2 的钥匙使用细节仍未解锁，不能因权威段被提前注入。
    expect(prompt).not.toContain("另一把在古籍部");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1a 旧 seed：7335306 七人真实原文整条识别，老赵重启召回后仍被过滤", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-legacy-"));
  let f = await boot(dataDir);
  try {
    const snapshot = await f.deps.store.snapshot(f.roomId);
    for (const [npcId, seed] of Object.entries(LEGACY_SEEDS_7335306)) {
      expect(legacyClosedSeedContent(npcId), npcId).toBe(seed);
      const view = closedStacksKnowledge(snapshot, npcId)!;
      expect(memorySuppressed({ content: seed, line: seed, tags: ["认识", "同一所学校", "闭架"] }, view), npcId).toBe(true);
      expect(memorySuppressed({
        content: "林晓是常来食堂的学生，你见过她，不知道她叫什么。",
        line: "林晓是常来食堂的学生，你见过她，不知道她叫什么。",
        tags: ["独立"],
      }, view), npcId).toBe(false);
    }

    const oldJin = LEGACY_SEEDS_7335306.npc_closed_jin!;
    const independent = "林晓是常来食堂的学生，你见过她，不知道她叫什么。";
    await appendLegacyMemory(f, "npc_closed_jin", oldJin, ["认识", "同一所学校", "闭架"]);
    await appendLegacyMemory(f, "npc_closed_jin", independent, ["独立"]);
    const roomId = f.roomId;
    const actorId = f.actorId;
    await f.app.close();
    f.restore();

    f = await boot(dataDir, { roomId, actorId });
    const hits = await f.deps.memory.recall({
      roomId, ownerId: "npc_closed_jin", budgetTokens: 2000, nowTurn: 0, about: [actorId],
    });
    expect(hits.some((hit) => hit.record.content === oldJin)).toBe(true);
    expect(hits.some((hit) => hit.record.content === independent)).toBe(true);

    await move(f, "loc_canteen");
    await talkTo(f, "npc_closed_jin", "你认识林晓吗？");
    const prompt = [...f.calls].reverse().find((call) => call.req.actorId === "npc_closed_jin")!.prompt;
    expect(prompt).not.toContain(oldJin);
    expect(prompt).not.toContain("今晚是十月二十八日 20:10 左右，地点在图书馆。玩家是来查案的林晓");
    expect(prompt).toContain(independent);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1a 阶段边界：早期不泄题、解锁后旧限制移除、角色普通事实保留", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-boundary-"));
  const f = await boot(dataDir);
  try {
    // t1 完成、t2 未完成：林静已有 t1 正式证词，但 t2 细节和“先拿工作证”旧限制都不应出现。
    await advance(f, 1);
    const linT2Before = await promptAt(f, "npc_closed_lin", "loc_library");
    expect(linT2Before).toContain("周文英今晚值班");
    expect(linT2Before).not.toContain("另一把");
    expect(linT2Before).not.toContain("要等对方拿出工作证");
    expect(linT2Before).toContain("闭架库平时不开");

    // t2 完成、t3 未完成：官方 t2 证词进入，旧限制不能反过来压住它。
    await advance(f, 2, 1);
    const linT2After = await promptAt(f, "npc_closed_lin", "loc_library");
    expect(linT2After).toContain("另一把在古籍部");
    expect(linT2After).not.toContain("要等对方拿出工作证");
    expect(linT2After).toContain("闭架库平时不开");

    // t4 前：老许不能拿到真实伤情；老赵/馆长/保安/顾青的未解锁边界必须保留，普通事实仍在。
    await advance(f, 3, 2);
    const baiT4Before = await promptAt(f, "npc_closed_bai", "loc_health");
    expect(baiT4Before).not.toContain("后脑");
    expect(baiT4Before).not.toContain("一击");
    expect(baiT4Before).not.toContain("法医说");
    expect(baiT4Before).toContain("不凭口供定案");

    const jinEarly = await promptAt(f, "npc_closed_jin", "loc_canteen");
    expect(jinEarly).toContain("来路不太干净");
    expect(jinEarly).not.toContain("上周有人卖给我");
    expect(jinEarly).toContain("按品相");

    const zhouEarly = await promptAt(f, "npc_closed_zhou", "loc_teaching_1");
    expect(zhouEarly).toContain("压下去");
    expect(zhouEarly).not.toContain("17:55 我签了字");
    expect(zhouEarly).toContain("捐赠");

    const luEarly = await promptAt(f, "npc_closed_lu", "loc_playground");
    expect(luEarly).toContain("离过岗");
    expect(luEarly).not.toContain("18:10 我看见");
    expect(luEarly).toContain("巡逻");

    const yanEarly = await promptAt(f, "npc_closed_yan", "loc_teaching_1");
    expect(yanEarly).toContain("旧账");
    expect(yanEarly).not.toContain("自卫");
    expect(yanEarly).toContain("古籍部");

    const maEarly = await promptAt(f, "npc_closed_ma", "loc_canteen");
    expect(maEarly).not.toContain("不愿让警察知道");
    expect(maEarly).toContain("我借你的卡");
    expect(maEarly).toContain("学生助理");

    // t4 完成：伤情才进入老许可说的范围；此时仍不应冒充 t14 已闭合。
    await advance(f, 4, 3);
    const baiT5 = await promptAt(f, "npc_closed_bai", "loc_health");
    expect(baiT5).toContain("后脑");
    expect(baiT5).toContain("一击");
    expect(baiT5).not.toContain("证据链已经闭合");

    // t8 前/后：保安的离岗限制在 t8 完成后移除，但不得清空其普通巡逻事实和本人已交付证词。
    await advance(f, 7, 4);
    const luBeforeT9 = await promptAt(f, "npc_closed_lu", "loc_playground");
    expect(luBeforeT9).toContain("离过岗");
    await advance(f, 8, 7);
    const luAfterT9 = await promptAt(f, "npc_closed_lu", "loc_playground");
    expect(luAfterT9).not.toContain("先说自己什么都没看见");
    expect(luAfterT9).toContain("18:10 我看见");
    expect(luAfterT9).toContain("巡逻");

    // t12 后：陈默/老赵/馆长/保安的旧限制均已撤，正式证词和普通事实保留；顾青在 t14 前仍保留旧账边界。
    await advance(f, 12, 8);
    const jinAfter = await promptAt(f, "npc_closed_jin", "loc_canteen");
    expect(jinAfter).not.toContain("不要承认收过馆里的东西");
    expect(jinAfter).toContain("上周有人卖给我");
    expect(jinAfter).toContain("按品相");
    const maAfter = await promptAt(f, "npc_closed_ma", "loc_canteen");
    expect(maAfter).not.toContain("被问到时先绕开");
    expect(maAfter).toContain("我借你的卡");
    expect(maAfter).toContain("学生助理");
    const zhouAfter = await promptAt(f, "npc_closed_zhou", "loc_teaching_1");
    expect(zhouAfter).not.toContain("被问到时先推给学校处理");
    expect(zhouAfter).toContain("17:55 我签了字");
    expect(zhouAfter).toContain("捐赠");
    const yanT14Before = await promptAt(f, "npc_closed_yan", "loc_teaching_1");
    expect(yanT14Before).toContain("被问到时先绕开");
    expect(yanT14Before).not.toContain("自卫");

    // t14 完成：顾青旧账边界撤除，老许不再“等物证”；正式证词和普通事实保留。
    await advance(f, 14, 12);
    const yanAfter = await promptAt(f, "npc_closed_yan", "loc_teaching_1");
    expect(yanAfter).not.toContain("被问到时先绕开");
    expect(yanAfter).toContain("自卫");
    expect(yanAfter).toContain("古籍部");
    const baiAfter = await promptAt(f, "npc_closed_bai", "loc_health");
    expect(baiAfter).not.toContain("等物证");
    expect(baiAfter).toContain("证据链已经闭合");
    expect(baiAfter).toContain("后脑");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 60_000);

it("G1a 记忆：拒绝只写回执且剧情零变动，写入失败不写，接受只 ingest 已提交事件，重放不重复，重启一致", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-mem-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_library");
    await inspect(f, "t1", "lib_stretcher");
    f.deps.storyJudge = { decide: async () => ({ answers: { verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } }, complete: { type: "noul", noul: 0 } } }) };
    const beforeReject = await f.deps.store.events(f.roomId, 0);
    const beforeRejectIds = new Set(beforeReject.map((entry) => entry.id));
    const reject = await verify(f, {
      step: "t1", target: "npc_closed_lin", text: NATURAL.t1!, clientTurnId: "g1a-reject",
    });
    expect(reject.json().accepted).toBe(false);
    expect(f.deps.memory.all(f.roomId)).toHaveLength(0);
    const rejectEvents = (await f.deps.store.events(f.roomId, 0)).filter((entry) => !beforeRejectIds.has(entry.id));
    expect(rejectEvents.filter((entry) => entry.type === "memory.written")).toHaveLength(0);
    expect(rejectEvents.filter((entry) => {
      const payload = entry.payload as { key?: unknown };
      return entry.type === "attr.changed" && payload.key === "story_step";
    })).toHaveLength(0);
    // 语义拒绝必须留下可重放回执；它不推进剧情、不发记忆/证词。
    expect(rejectEvents.filter((entry) => {
      const payload = entry.payload as { key?: unknown };
      return entry.type === "attr.changed" && payload.key === "story_verify_receipt";
    })).toHaveLength(1);

    f.deps.storyJudge = accept();
    const beforeFail = await f.deps.store.events(f.roomId, 0);
    const failSpy = vi.spyOn(f.deps.arbiter, "apply").mockResolvedValueOnce({
      ok: false, error: { code: "E_STORE_FAULT", message: "injected" },
      rejected: [], events: [], mode: "atomic", seq: 0,
      stateAfter: await f.deps.store.snapshot(f.roomId), applied: [],
    } as never);
    const fail = await verify(f, {
      step: "t1", target: "npc_closed_lin", text: NATURAL.t1!, clientTurnId: "g1a-write-fail",
    });
    expect(fail.statusCode).toBe(503);
    expect(f.deps.memory.all(f.roomId)).toHaveLength(0);
    expect((await f.deps.store.events(f.roomId, 0)).length).toBe(beforeFail.length);
    failSpy.mockRestore();

    const accepted = await verify(f, {
      step: "t1", target: "npc_closed_lin", text: NATURAL.t1!, clientTurnId: "g1a-accept",
    });
    expect(accepted.json().accepted, accepted.body).toBe(true);
    const events = await f.deps.store.events(f.roomId, 0);
    const memoryEvents = events.filter((entry) => entry.type === "memory.written");
    expect(memoryEvents).toHaveLength(2);
    const rows = memoryEvents.map((entry) => {
      const p = entry.payload as { memoryId?: string; ownerId?: string };
      return { id: p.memoryId ?? "", owner: p.ownerId ?? "", live: f.deps.memory.has(p.memoryId ?? "") };
    });
    expect(rows.every((row) => row.live)).toBe(true);
    expect(new Set(rows.map((row) => row.owner))).toEqual(new Set([f.actorId, "npc_closed_lin"]));
    expect(f.deps.memory.all(f.roomId)).toHaveLength(2);
    const eventCount = events.length;
    const replay = await verify(f, {
      step: "t1", target: "npc_closed_lin", text: NATURAL.t1!, clientTurnId: "g1a-accept",
    });
    expect(replay.json().replay).toBe(true);
    expect((await f.deps.store.events(f.roomId, 0)).length).toBe(eventCount);
    expect(f.deps.memory.all(f.roomId)).toHaveLength(2);

    const snapshot = await f.deps.store.snapshot(f.roomId);
    const linView = closedStacksKnowledge(snapshot, "npc_closed_lin")!;
    const oldSeed = legacyClosedSeedContent("npc_closed_lin")!;
    expect(oldSeed.split("\n")).toHaveLength(3);
    expect(memorySuppressed({ content: oldSeed, line: oldSeed, tags: ["认识", "同一所学校", "闭架"] }, linView)).toBe(true);
    expect(memorySuppressed({ content: "你收过一本旧书，地点在图书馆。", line: "你收过一本旧书，地点在图书馆。" }, linView)).toBe(false);
    expect(memorySuppressed({
      content: `对方向你出示了工作证，你承认：${closedTasks[0]!.testimony!.text}`,
      line: `对方向你出示了工作证，你承认：${closedTasks[0]!.testimony!.text}`,
      tags: ["story", "closed_stacks", "核对"],
    }, linView)).toBe(true);
    expect(memorySuppressed({
      content: "你私下记得周文英今晚值班。",
      line: "你私下记得周文英今晚值班。",
      tags: ["独立"],
    }, linView)).toBe(false);
    const beforeRestartView = JSON.stringify(closedStacksKnowledge(await f.deps.store.snapshot(f.roomId), "npc_closed_lin"));
    await f.restore();
    await f.app.close();
    f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
    expect(f.deps.memory.all(f.roomId)).toHaveLength(2);
    for (const row of rows) expect(f.deps.memory.has(row.id)).toBe(true);
    expect(JSON.stringify(closedStacksKnowledge(await f.deps.store.snapshot(f.roomId), "npc_closed_lin"))).toBe(beforeRestartView);
    const other = await f.deps.createRoom("solo", "u_other", closedStacks.scenarioId);
    const otherState = await f.deps.store.snapshot(other.roomId);
    const otherLin = closedStacksKnowledge(otherState, "npc_closed_lin")!;
    expect(JSON.stringify(otherLin)).not.toContain("旧档推断");
    expect(JSON.stringify(otherLin)).not.toContain("周文英今晚值班");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1a 旧 step-only 档：不按步数回填 require，只推断本人证词并标来源", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-old-"));
  const f = await boot(dataDir);
  try {
    const old = await f.deps.createRoom("solo", "u_old", closedStacks.scenarioId);
    const seq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(old.roomId);
    const res = await f.deps.arbiter.apply(old.roomId, [{
      op: "attr.set", args: { entityId: old.actorId, key: "story_step", value: "t4" }, by: "test", reason: "模拟旧档",
    }], {
      v: 1, id: `evt_old_${old.roomId}`, roomId: old.roomId, seq: seq + 1, ts: Date.now(),
      actorId: "system", type: "room.bootstrap", payload: {},
    } as Envelope);
    expect(res.ok).toBe(true);
    const state = await f.deps.store.snapshot(old.roomId);
    expect([...evidenceShownToNpc(state, "npc_closed_lin")]).toEqual([]);
    const view = knowledgeDiagnostics(state, "npc_closed_lin")!;
    expect(view.text).toContain("旧档推断");
    expect(view.text).toContain("周文英今晚值班");
    expect(view.text).not.toContain("ev_work_id");
    const oldPlayer = state.entities[old.actorId]!;
    expect(heldEvidence(oldPlayer).size).toBeGreaterThan(0);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
