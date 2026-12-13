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
import { closedStacksKnowledge, knowledgeDiagnostics } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { evidenceShownToNpc, heldEvidence } from "../../../content/story/closed-stacks/closed-stacks.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const headers = { origin: "https://galgame.test", "x-user-id": "u_g1a" };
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
  restore: () => void;
}

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const holder = { actorId: reused?.actorId ?? "" };
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: "addressed", target: holder.actorId, content: "收到。" } });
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
  return { app, deps, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`, restore: () => spy.mockRestore() };
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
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
  return { decide: async () => ({ answers: {
    verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1,
  } }) };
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
      step: task.id, text: NATURAL[task.id]!,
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
    expect(JSON.stringify(lin1.witnessed)).toContain("周文英今晚值班");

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

it("G1a 记忆：拒绝/写入失败不写，接受只 ingest 已提交事件，重放不重复，重启一致", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1a-mem-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_library");
    await inspect(f, "t1", "lib_stretcher");
    f.deps.storyJudge = { decide: async () => ({ answers: {
      verdict: { choice: "reject", probabilities: { accept: 0 } }, complete: 0,
    } }) };
    const reject = await verify(f, {
      step: "t1", target: "npc_closed_lin", text: NATURAL.t1!, clientTurnId: "g1a-reject",
    });
    expect(reject.json().accepted).toBe(false);
    expect(f.deps.memory.all(f.roomId)).toHaveLength(0);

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
