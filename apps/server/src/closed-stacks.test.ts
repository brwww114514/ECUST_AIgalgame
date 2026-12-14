import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { closedProfiles, closedProps, closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { knowledgeDiagnostics } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import {
  closedInvestigation, evidenceShownToNpc, parseIds,
} from "../../../content/story/closed-stacks/closed-stacks.ts";
import { createApp } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";
import { isT3CandidateQuestions, t3CompleteAnswers, t3UnchangedAnswers } from "./closed-stacks-t3-test-answers.ts";

type Investigation = ReturnType<typeof closedInvestigation>;
const headers = { origin: "https://galgame.test" };
const naturalTexts: Record<string, string> = {
  t1: "工作证上写着周文英，她今晚是在这里值班吗？",
  t2: "钥匙板上少了一个钩子，标签是闭架库备用；另一把钥匙在古籍部，案发那段时间有人用过它吗？",
  t3: "保卫处说 17:25 刷我校园卡的是同宿舍学生助理陈默。陈默，你是不是借了我的卡从侧门进去？进去做什么？",
  t4: "门锁上有新鲜黄铜划痕，周文英口袋里的钥匙是书柜钥匙，不是门钥匙。老许，法医判断她的伤是怎么造成的？她能不能自己锁门？",
  t5: "旧钥匙机登记本上，10 月 12 日有人配过闭架库钥匙，字迹是古籍部老师的。顾老师，是你配的吗？部门钥匙一用是不是会登记？",
  t6: "清单列了十二种书，馆里只登记十一种；第十二行墨色更深，扉页没有捐赠小方印。这是不是说明少的那本不是捐来的，是后来补进去的？",
  t7: "旧书市场有人说见过馆藏章齐全的《四库全书总目》。老赵，你上周是不是收过一套？卖书的人什么样？账本最后一笔是不是停在 10 月 20 日？",
  t8: "监控缺了 18:00 到 18:10 的十分钟。老孙，你 18:10 在侧门看见谁推书车从闭架库方向出来？",
  t9: "保卫处记录里，你 17:55 签了字，18:15 还在校外饭店，18:20 才到图书馆后门。陆馆长，1985 年的捐赠名单是不是你经手的？这中间你在哪？",
  t10: "我用书柜钥匙打开了周文英床头的书柜，铁皮盒里有现金、收据和旧照片；账本最后一笔停在 10 月 20 日。",
  t11: "账本最后一笔停在 10 月 20 日，铁皮盒里的收据和现金都在。老许，这些收据和现金对得上吗？现场和书车上还留下什么物证吗？",
  t12: "书车夹层有黄铜屑。门钥匙在古籍部，钥匙机登记本是古籍部老师的字。我想请老许比对铜书压上的指纹。",
  t13: "这本书扉页没有 1985 年的捐赠小方印，书页被掏空了。你 17:50 到 18:15 有二十五分钟空白。顾青，这二十五分钟你在哪？周文英死前发生了什么？",
  t14: "铜书压上有两个人的指纹，门钥匙在古籍部，钥匙机登记本上是古籍部老师的字。老许，这些能对得上吗？证据链能闭合吗？",
};

it("t1 不再要求玩家先说出尚未交付的值班和钥匙结论", () => {
  const claims = closedTasks[0]!.verify.claims.join("；");
  expect(claims).toContain("值班");
  expect(claims).not.toContain("两把钥匙");
  expect(claims).not.toContain("古籍部");
});

type JudgeMode = "accept" | "reject" | "timeout" | "format";
function fakeJudge(getMode: () => JudgeMode, onCall?: (context: Record<string, unknown>, questions: Record<string, unknown>) => void) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async decide(context: Record<string, unknown>, questions: Record<string, unknown>) {
      calls += 1;
      onCall?.(context, questions);
      const mode = getMode();
      if (mode === "timeout") throw Object.assign(new Error("timeout"), { kind: "timeout" });
      if (isT3CandidateQuestions(questions)) {
        if (mode === "format") return { answers: {} };
        return { answers: mode === "reject" ? t3UnchangedAnswers() : t3CompleteAnswers() };
      }
      if (mode === "format") return { answers: {} };
      if (mode === "reject") {
        return { answers: {
          verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } },
          complete: { type: "noul", noul: 1 },
        } };
      }
      return { answers: {
        verdict: { type: "choice", choice: "accept", probabilities: { accept: 0.99, reject: 0.01 } },
        complete: { type: "noul", noul: 1 },
      } };
    },
  };
}

async function setup(dataDir: string) {
  const app = Fastify();
  const deps = await createApp({
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  registerRoutes(app, deps);
  return { app, deps };
}

it.each([0, 1, 2, 3])("《闭架》经真实 HTTP/FileStore 完成十五步并按明确选项结局 %i", async (ending) => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-stacks-"));
  let { app, deps } = await setup(dataDir);
  try {
    let mode: JudgeMode = "accept";
    const calls: Array<{ context: Record<string, unknown>; questions: Record<string, unknown> }> = [];
    const judge = fakeJudge(() => mode, (context, questions) => calls.push({ context, questions }));
    deps.storyJudge = judge;
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    expect(opening.statusCode, opening.body).toBe(200);
    const { roomId, actorId } = opening.json<{ roomId: string; actorId: string }>();
    const path = `/api/v1/rooms/${roomId}`;
    const get = () => app.inject({ url: `${path}/story` });
    const post = (suffix: string, payload: object) =>
      app.inject({ method: "POST", url: `${path}/story/${suffix}`, headers, payload });
    const move = async (locId: string) => {
      const result = await app.inject({ method: "POST", url: `${path}/map/travel`, headers, payload: { actorId, locId } });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().ok, result.body).toBe(true);
    };
    const view = async () => (await get()).json<{ investigation: Investigation }>().investigation;

    const first = await view();
    expect(first).toMatchObject({ step: "t1", completed: 0, total: 15, journal: [] });
    expect(first.current).not.toHaveProperty("gateGroups");
    expect(first.current?.props[0]).not.toHaveProperty("inspect");
    const initialActionPoints = (await deps.store.snapshot(roomId)).entities[actorId]?.attrs.action_points;
    expect(judge.calls).toBe(0);

    // 每一步先去看该步道具（可能在别的房间），再到指定地点核对；全程不休息。
    for (const [index, task] of closedTasks.entries()) {
      const props = closedProps.filter((prop) => prop.taskIds.includes(task.id));
      for (const prop of props) {
        await move(prop.locId);
        const inspected = await post("inspect", { step: task.id, propId: prop.id });
        expect(inspected.statusCode, inspected.body).toBe(200);
        expect(inspected.json().ok, inspected.body).toBe(true);
      }
      await move(task.doneAtLoc);
      if (task.choiceReplies) {
        const ended = await post("ending", {
          choice: ending === 0 ? "police" : ending === 1 ? "principal" : ending === 2 ? "broker" : "keep",
          confirm: true, clientTurnId: `ending-${ending}`,
        });
        expect(ended.statusCode, ended.body).toBe(200);
        expect(ended.json().ok, ended.body).toBe(true);
        expect(ended.json().ending.id).toBe(["police", "principal", "broker", "keep"][ending]);
        break;
      }
      const beforeVerify = await deps.store.snapshot(roomId);
      const heldBefore = new Set(parseIds(beforeVerify.entities[actorId]?.attrs.story_evidence));
      const text = naturalTexts[task.id]!;
      const payload = { step: task.id, text, ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}), clientTurnId: `turn-${index}` };
      const verified = await post("verify", payload);
      expect(verified.statusCode, `${task.id}: ${verified.body}`).toBe(200);
      expect(verified.json().ok, verified.body).toBe(true);
      expect(verified.json().accepted, verified.body).toBe(true);
      const call = calls.at(-1)!;
      if (task.id === "t3") {
        expect(Object.keys(call.context).sort()).toEqual(["cut", "earlier", "latest", "speaker", "target", "utterance"]);
        expect(call.context.speaker).toBe("林晓");
        expect(call.context.target).toBe("陈默");
        expect(call.context.utterance).toBe(text);
        expect(Object.keys(call.questions).sort()).toEqual(["A", "B", "X", "support"]);
      } else if (["t1", "t2", "t4", "t5"].includes(task.id)) {
        // G5a：t1/t2/t4/t5 与自动对话共用同一上下文/题面；只投影已持有证据与本人已交付事实。
        expect(Object.keys(call.context).sort()).toEqual([
          "cut", "delivered", "earlier", "evidence", "latest", "location", "speaker", "target", "utterance",
        ]);
        expect(call.context.speaker).toBe("林晓");
        expect(call.context.target).toBe(
          task.id === "t1" || task.id === "t2" ? "林静" : task.id === "t4" ? "老许" : "顾青",
        );
        expect(call.context.utterance).toBe(text);
        expect(Object.keys(call.questions).sort()).toEqual(["complete", "verdict"]);
        const evidence = call.context.evidence as Array<{ id: string }>;
        for (const entry of evidence) expect(heldBefore.has(entry.id), `${task.id} 提前泄露 ${entry.id}`).toBe(true);
        for (const yielded of task.yield) expect(evidence.map((entry) => entry.id)).not.toContain(yielded);
        if (task.id === "t1" || task.id === "t2") {
          expect(JSON.stringify(call.questions)).not.toContain("周文英");
          expect(JSON.stringify(call.questions)).not.toContain("古籍部");
          expect(JSON.stringify(call.questions)).not.toContain("17:25");
        }
        if (task.id === "t4") {
          expect(JSON.stringify(call.questions)).not.toContain("后脑");
          expect(JSON.stringify(call.questions)).not.toContain("几秒");
          expect(JSON.stringify(call.questions)).not.toContain("不可能");
        }
        if (task.id === "t5") {
          expect(JSON.stringify(call.questions)).not.toContain("我确实配过");
          expect(JSON.stringify(call.questions)).not.toContain("不想留下记录");
        }
      } else if (task.id === "t6") {
        // G5a-2：t6 无目标显式推理；上下文没有 target/NPC/历史，证据仍只来自已持有。
        expect(Object.keys(call.context).sort()).toEqual([
          "clue", "detail", "evidence", "location", "playerStatement", "speaker", "step", "task", "utterance",
        ]);
        expect(call.context.playerStatement).toBe(text);
        expect(call.context.utterance).toBe(text);
        expect(call.context.speaker).toBe("林晓");
        expect(call.context.target).toBeUndefined();
        expect(call.context.history).toBeUndefined();
        expect(Object.keys(call.questions).sort()).toEqual(["complete", "verdict"]);
        const evidence = call.context.evidence as Array<{ id: string }>;
        for (const entry of evidence) expect(heldBefore.has(entry.id), `${task.id} 提前泄露 ${entry.id}`).toBe(true);
        for (const yielded of task.yield) expect(evidence.map((entry) => entry.id)).not.toContain(yielded);
        expect(JSON.stringify(call.context)).not.toContain("旧书市场");
        expect(JSON.stringify(call.context)).not.toContain("老赵");
        expect(JSON.stringify(call.questions)).not.toContain("旧书市场");
        expect(JSON.stringify(call.questions)).not.toContain("老赵");
      } else {
        expect(call.context.playerStatement).toBe(text);
        expect(JSON.stringify(call.context.background)).toContain(task.clue);
        expect(JSON.stringify(call.questions)).toContain("不需要预先说出");
        const known = call.context.knownEvidence as Array<{ id: string }>;
        for (const entry of known) expect(heldBefore.has(entry.id), `${task.id} 提前泄露 ${entry.id}`).toBe(true);
        for (const yielded of task.yield) expect(known.map((entry) => entry.id)).not.toContain(yielded);
      }
      const now = await view();
      expect(now.completed).toBe(index + 1);
      expect(now.current?.title).toBe(closedTasks[index + 1]?.title);
      if (index === 4) {
        await app.close();
        ({ app, deps } = await setup(dataDir));
        deps.storyJudge = judge;
        expect(await view()).toEqual(now);
      }
    }

    const final = await view();
    expect(final).toMatchObject({ completed: 15, current: null });
    expect(final.journal).toHaveLength(16);
    const route = (await get()).json<{ route: string }>().route;
    expect(route).toBe(String(ending + 1));
    const afterPoints = (await deps.store.snapshot(roomId)).entities[actorId]?.attrs.action_points;
    expect(afterPoints).toBe(initialActionPoints);
    // 旧关键词入口已不存在，不能绕过证据/Jev。
    expect((await post("", { step: "t1", text: "任何话" })).statusCode).toBe(404);
    expect((await post("gate", { step: "t1", text: "任何话" })).statusCode).toBe(404);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("陈默只收到室友关系；证词、证据展示与私谈按角色可见性恢复", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-knowledge-"));
  const { app, deps } = await setup(dataDir);
  try {
    let mode: JudgeMode = "accept";
    const judge = fakeJudge(() => mode);
    deps.storyJudge = judge;
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    const { roomId, actorId } = opening.json<{ roomId: string; actorId: string }>();
    const path = `/api/v1/rooms/${roomId}`;
    const move = (locId: string) => app.inject({ method: "POST", url: `${path}/map/travel`, headers, payload: { actorId, locId } });
    const inspect = (step: string, propId: string) =>
      app.inject({ method: "POST", url: `${path}/story/inspect`, headers, payload: { step, propId } });
    const verify = (payload: object) =>
      app.inject({ method: "POST", url: `${path}/story/verify`, headers, payload });

    let state = await deps.store.snapshot(roomId);
    const chen = knowledgeDiagnostics(state, "npc_closed_ma")!;
    expect(chen.text).toContain("同寝室");
    expect(chen.text).toContain("林晓");
    expect(chen.text).not.toContain("还不认识这位新同学");
    expect(chen.text).not.toContain("借了林晓的校园卡");

    // t1：缺证据、找错人、否定/超时/坏格式都不推进，且每次至多一次 Jev。
    const t1 = closedTasks[0]!;
    const prop1 = closedProps.find((prop) => prop.taskIds.includes(t1.id))!;
    await move(prop1.locId);
    const missing = await verify({ step: t1.id, target: t1.doneOnTalk, text: "她拿了两把钥匙", clientTurnId: "missing" });
    expect(missing.statusCode).toBe(409);
    expect(judge.calls).toBe(0);
    await inspect(t1.id, prop1.id);
    const wrong = await verify({ step: t1.id, text: "两把钥匙", clientTurnId: "wrong" });
    expect(wrong.statusCode).toBe(409);
    expect(judge.calls).toBe(0);
    const early = await verify({ step: "t2", target: "npc_closed_lin", text: "刷卡", clientTurnId: "early" });
    expect(early.statusCode).toBe(409);
    expect(judge.calls).toBe(0);

    for (const [nextMode, status] of [["reject", 200], ["timeout", 504], ["format", 409]] as const) {
      const before = judge.calls;
      mode = nextMode;
      const result = await verify({ step: t1.id, target: t1.doneOnTalk, text: "钥匙", clientTurnId: `mode-${nextMode}` });
      expect(result.statusCode, result.body).toBe(status);
      if (nextMode === "reject") expect(result.json().accepted).toBe(false);
      expect((await deps.store.snapshot(roomId)).entities[actorId]?.attrs.story_step).toBe(t1.id);
      expect(judge.calls).toBe(before + 1);
      mode = "accept";
    }
    const t1Accepted = await verify({ step: t1.id, target: t1.doneOnTalk, text: "两把钥匙在你身上", clientTurnId: "t1" });
    expect(t1Accepted.statusCode, t1Accepted.body).toBe(200);
    expect(t1Accepted.json().accepted, t1Accepted.body).toBe(true);

    // t2：缺刷卡记录必须拿不到陈默关键证词；出示后也只让陈默本人知道。
    const t2 = closedTasks[1]!;
    const keyboard = closedProps.find((prop) => prop.id === "lib_keyboard")!;
    await move(keyboard.locId);
    await inspect(t2.id, keyboard.id);
    const beforeT2 = judge.calls;
    const [t2a, t2b] = await Promise.all([
      verify({ step: t2.id, target: t2.doneOnTalk, text: "我借了你的卡", clientTurnId: "t2" }),
      verify({ step: t2.id, target: t2.doneOnTalk, text: "我借了你的卡", clientTurnId: "t2" }),
    ]);
    expect([t2a.statusCode, t2b.statusCode].some((code) => code === 200), `${t2a.body} / ${t2b.body}`).toBe(true);
    expect(judge.calls).toBe(beforeT2 + 1);
    expect((await deps.store.snapshot(roomId)).entities[actorId]?.attrs.story_step).toBe("t3");
    // t2 的当事人是林静；陈默既没看到刷卡记录，也没交关键证词。
    const beforeChen = await deps.store.snapshot(roomId);
    expect(parseIds(beforeChen.entities["npc_closed_ma"]?.attrs.story_testimony)).not.toContain("ts_ma_card");
    expect(parseIds(beforeChen.entities["npc_closed_ma"]?.attrs.story_known_evidence)).not.toContain("ev_card_record");
    expect(parseIds(beforeChen.entities["npc_closed_lin"]?.attrs.story_testimony)).toContain("ts_lin_second_key");
    expect(parseIds(beforeChen.entities["npc_closed_lin"]?.attrs.story_known_evidence)).toContain("ev_keyboard");

    // t3：未向陈默出示刷卡记录时，他只谈时间线，不交关键证词；出示并通过后才解锁。
    const t3 = closedTasks[2]!;
    await move(t3.doneAtLoc);
    const maBefore = await deps.store.snapshot(roomId);
    expect(parseIds(maBefore.entities["npc_closed_ma"]?.attrs.story_known_evidence)).not.toContain("ev_card_record");
    const t3Accepted = await verify({ step: t3.id, target: t3.doneOnTalk, text: "17:25 你借我的卡进了侧门", clientTurnId: "t3" });
    expect(t3Accepted.json().accepted, t3Accepted.body).toBe(true);
    const callsAfterT3 = judge.calls;
    // t3 本次新增批次必须包含 t2→t3 的 step 推进与记忆，不能拿更早的 verify 前缀冒充。
    const afterT3Events = await deps.store.events(roomId, 0);
    const t3Receipt = afterT3Events.find((event) => {
      const payload = event.payload as Record<string, unknown>;
      if (event.type !== "attr.changed" || payload.key !== closedStacks.keys.receipt) return false;
      if (typeof payload.to !== "string") return false;
      try {
        return (JSON.parse(payload.to) as { step?: unknown }).step === t3.id;
      } catch {
        return false;
      }
    });
    expect(t3Receipt).toBeDefined();
    const t3Batch = afterT3Events.filter((event) => event.causedBy === t3Receipt!.causedBy);
    const t3Index = closedTasks.findIndex((task) => task.id === t3.id);
    const nextTaskId = closedTasks[t3Index + 1]?.id;
    expect(t3Batch.some((event) => {
      const payload = event.payload as Record<string, unknown>;
      return event.type === "attr.changed" && payload.key === closedStacks.keys.step &&
        payload.from === t3.id && payload.to === nextTaskId;
    })).toBe(true);
    expect(t3Batch.some((event) => event.type === "memory.written")).toBe(true);
    const t3Replay = await verify({ step: t3.id, target: t3.doneOnTalk, text: "17:25 你借我的卡进了侧门", clientTurnId: "t3" });
    expect(t3Replay.statusCode, t3Replay.body).toBe(200);
    expect(t3Replay.json().replay).toBe(true);
    expect(judge.calls).toBe(callsAfterT3);
    const afterT3 = await deps.store.snapshot(roomId);
    expect(parseIds(afterT3.entities["npc_closed_ma"]?.attrs.story_known_evidence)).toContain("ev_card_record");
    expect(parseIds(afterT3.entities["npc_closed_ma"]?.attrs.story_testimony)).toContain("ts_ma_card");

    await app.close();
    const restarted = await setup(dataDir);
    const after = await restarted.deps.store.snapshot(roomId);
    const chenAfter = knowledgeDiagnostics(after, "npc_closed_ma")!;
    expect(chenAfter.text).toContain("我借你的卡进了侧门");
    expect(chenAfter.text).toContain("对方已经向你出示过");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("零行动点仍能移动、查看、核对和发起 v2 对话（试玩能力关闭行动点）", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-zero-ap-"));
  const { app, deps } = await setup(dataDir);
  try {
    deps.storyJudge = { decide: async () => ({ answers: {
      verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } },
      complete: { type: "noul", noul: 1 },
    } }) };
    const { roomId, actorId } = await deps.createRoom("solo", "u_zero", closedStacks.scenarioId);
    const seq = await (deps.store as typeof deps.store & { load(roomId: string): Promise<number> }).load(roomId);
    const zero = await deps.arbiter.apply(roomId, [{
      op: "attr.set", args: { entityId: actorId, key: "action_points", value: 0 }, by: "test", reason: "测试零行动点",
    }], {
      v: 1, id: `evt_zero_${roomId}`, roomId, seq: seq + 1, ts: Date.now(),
      actorId: "system", type: "room.bootstrap", payload: {},
    }, { expectedSeq: seq });
    expect(zero.ok, JSON.stringify(zero)).toBe(true);
    const headersWithUser = { ...headers, "x-user-id": "u_zero" };
    const path = `/api/v1/rooms/${roomId}`;
    const travel = await app.inject({
      method: "POST", url: `${path}/map/travel`, headers: headersWithUser, payload: { actorId, locId: "loc_library" },
    });
    expect(travel.statusCode, travel.body).toBe(200);
    expect(travel.json().ok, travel.body).toBe(true);
    const t1 = closedTasks[0]!;
    const prop = closedProps.find((entry) => entry.taskIds.includes(t1.id))!;
    const inspected = await app.inject({
      method: "POST", url: `${path}/story/inspect`, headers: headersWithUser, payload: { step: t1.id, propId: prop.id },
    });
    expect(inspected.statusCode, inspected.body).toBe(200);
    const verified = await app.inject({
      method: "POST", url: `${path}/story/verify`, headers: headersWithUser,
      payload: { step: t1.id, target: t1.doneOnTalk, text: "钥匙", clientTurnId: "zero" },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json().accepted, verified.body).toBe(true);
    const talked = await app.inject({
      method: "POST", url: `${path}/conversation`, headers: headersWithUser,
      payload: { actorId, clientTurnId: "zero-talk", utterance: { id: "utt_zero", mode: "broadcast", content: "陈默，你在吗" } },
    });
    expect(talked.statusCode, talked.body).toBe(200);
    expect(talked.body).not.toContain("E_PRECONDITION");
    const state = await deps.store.snapshot(roomId);
    expect(state.entities[actorId]?.attrs.action_points).toBe(0);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("旧《闭架》档只按已完成步骤回填交付过的线索，不猜查看/私聊", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-old-save-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId, actorId } = await deps.createRoom("solo", "u_old", closedStacks.scenarioId);
    const res = await deps.arbiter.apply(roomId, [{
      op: "attr.set", args: { entityId: actorId, key: "story_step", value: "t4" }, by: "test", reason: "模拟旧档",
    }], {
      v: 1, id: `evt_old_${roomId}`, roomId, seq: 1, ts: Date.now(),
      actorId: "system", type: "room.bootstrap", payload: {},
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const state = await deps.store.snapshot(roomId);
    const player = state.entities[actorId]!;
    const view = closedInvestigation(player, state);
    const ids = view.evidence.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["ev_lin_keys", "ev_second_key", "ev_card_record", "ev_chen_statement"]));
    expect(ids).not.toContain("ev_door_lock");
    expect(view.verify?.missing.map((entry) => entry.id)).toContain("ev_door_lock");
    const shownLin = evidenceShownToNpc(state, "npc_closed_lin");
    // 旧档只有 step；不能据此认定玩家向林静出示过 ev_work_id/ev_keyboard。
    expect([...shownLin]).toEqual([]);
    const linView = knowledgeDiagnostics(state, "npc_closed_lin")!;
    expect(linView.text).toContain("旧档推断");
    expect(linView.text).toContain("周文英今晚值班");
    expect(linView.text).not.toContain("ev_work_id");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
