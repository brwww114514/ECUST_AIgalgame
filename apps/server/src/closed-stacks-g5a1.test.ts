/**
 * G5a-1：t1/t2 林静连续两步自动判定（真实 createApp/registerRoutes/FileStore）。
 *
 * 只替换模型与 Jev 判定端口；检查真实道具路径、逐字交付、原子推进、证词隔离、
 * 负判定、失败/重放/重启/并发与公开出口不泄底。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import {
  answers, boot, closeAndRemove, events, get, hit, inspect, move, none, post, snapshot,
  supportHit, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";
import { AUTO_ATTEMPT_ATTR, decodeAutoAttemptRecord } from "./story-t3-auto-attempt.ts";
import { decodeAutoProgressRecord } from "./story-t3-auto-progress.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";
const T1_TEXT = "今晚闭架库谁值班？";
const T2_TEXT = "案发那段时间有人用过那把备用钥匙吗？";
const T3_TEXT = "你借我的卡进侧门做什么？";
const T1_TESTIMONY = closedTasks[0]!.testimony!.text;
const T2_TESTIMONY = closedTasks[1]!.testimony!.text;
const T3_TESTIMONY = closedTasks[2]!.testimony!.text;

const T12_ACCEPT = { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } };
const T12_REJECT = { verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } }, complete: { type: "noul", noul: 0 } };
const T12_INCOMPLETE = { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 0 } };
const BAD_T12_PACKS: Array<[string, unknown]> = [
  ["概率非数字", { verdict: { choice: "accept", probabilities: { accept: "bad", reject: 1 } }, complete: { noul: 1 } }],
  ["概率与 complete 越界", { verdict: { choice: "accept", probabilities: { accept: 1.5, reject: 1 } }, complete: { noul: 2 } }],
  ["缺 reject 概率", { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: { noul: 1 } }],
  ["裸字符串/裸数字", { verdict: "accept", complete: 1 }],
];

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

type Reply = { kind: "speak"; content: string } | { kind: "silent" };

function installModel(rules: Record<string, Reply>): {
  prompts: Array<{ actor: string; text: string }>;
  rules: Record<string, Reply>;
} {
  const fx = f!;
  const prompts: Array<{ actor: string; text: string }> = [];
  const sw = (fx.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    prompts.push({ actor, text });
    const reply = rules[actor] ?? { kind: "silent" as const };
    const speak = reply.kind === "speak" && actor.startsWith("npc_");
    const utterance = speak ? {
      mode: "addressed", speaker: actor, target: "林晓", content: reply.kind === "speak" ? reply.content : "",
    } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return {
      raw, json: JSON.parse(raw),
      usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0,
    };
  };
  return { prompts, rules };
}

function installJudge(
  handler?: (state: Record<string, unknown>, questions: Record<string, unknown>, call: number) => Record<string, unknown>,
): { calls: () => number; states: () => Record<string, unknown>[]; questions: () => Record<string, unknown>[] } {
  let calls = 0;
  const states: Record<string, unknown>[] = [];
  const asked: Record<string, unknown>[] = [];
  f!.deps.storyJudge = {
    decide: async (state: Record<string, unknown>, questions: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      asked.push(structuredClone(questions));
      const result: Record<string, unknown> = handler
        ? handler(state, questions, calls)
        : Object.prototype.hasOwnProperty.call(questions, "verdict")
          ? T12_ACCEPT
          : answers(hit, hit, none, supportHit) as unknown as Record<string, unknown>;
      return { answers: result };
    },
  };
  return { calls: () => calls, states: () => states, questions: () => asked };
}

function chat(content: string, clientTurnId: string, opts: { target?: string | null; mode?: string } = {}) {
  const mode = opts.mode ?? "addressed";
  const target = opts.target === undefined ? LIN : opts.target;
  return post(f!, `${f!.path}/conversation`, {
    actorId: f!.actorId,
    clientTurnId,
    utterance: {
      id: `utt_${clientTurnId}`,
      mode,
      ...(target === null ? {} : { target }),
      content,
    },
  });
}

function aliasChat(content: string, clientTurnId: string, targetNpcId = LIN) {
  return post(f!, `${f!.path}/conversation/turns`, {
    actorId: f!.actorId, clientTurnId, targetNpcId, input: content,
  });
}

function autoEventsOf(list: readonly Envelope[], cause?: string) {
  return list.filter((event) => (cause === undefined || event.causedBy === cause)
    && event.type === "attr.changed"
    && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
}

function progressEvents(list: readonly Envelope[]) {
  return list.filter((event) => {
    if (event.type !== "attr.changed") return false;
    const payload = event.payload as { key?: string; to?: unknown };
    return payload.key === AUTO_ATTEMPT_ATTR && decodeAutoProgressRecord(payload.to).ok;
  });
}

async function setupT1Path(): Promise<void> {
  await move(f!, "loc_library");
  await inspect(f!, "t1", "lib_stretcher");
}

async function setupT2Path(): Promise<void> {
  await inspect(f!, "t2", "lib_keyboard");
}

function lastAttrEvents(list: readonly Envelope[]): Envelope[] {
  return list.filter((event) => event.type === "attr.changed"
    && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
}

describe("G5a-1 t1/t2 自动判定真实链路", () => {
  it("t1 真实检查→自动逐字交付→t2→t3 样板照常；证词/证据按步骤隔离", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-auto-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel({
      [LIN]: { kind: "speak", content: T1_TESTIMONY },
      [MA]: { kind: "speak", content: T3_TESTIMONY },
    });
    const judge = installJudge();

    // 未检查工作证：即使文本正确、对象正确也不进入自动判定、不写占位。
    const noEvidence = await chat(T1_TEXT, "g5-no-evidence");
    expect(noEvidence.statusCode, noEvidence.body).toBe(200);
    expect(judge.calls()).toBe(0);
    expect(autoEventsOf(await events(f), "evt_conv_g5-no-evidence")).toHaveLength(0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");

    await setupT1Path();
    let state = await snapshot(f);
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_work_id");
    const story0 = (await get(f, `${f.path}/story`)).json<{
      step: string; investigation: { evidence: Array<{ id: string }> };
    }>();
    expect(story0.step).toBe("t1");
    expect(story0.investigation.evidence.map((entry) => entry.id)).toContain("ev_work_id");

    // 私语、广播、错误对象不自动判（无占位、无 Jev）。
    const whisper = await chat(T1_TEXT, "g5-whisper", { mode: "whisper" });
    expect(whisper.statusCode, whisper.body).toBe(200);
    const broadcast = await chat(T1_TEXT, "g5-broadcast", { mode: "broadcast", target: null });
    expect(broadcast.statusCode, broadcast.body).toBe(200);
    const wrongTarget = await chat(T1_TEXT, "g5-wrong-target", { target: MA });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(200);
    expect(judge.calls()).toBe(0);
    for (const id of ["g5-whisper", "g5-broadcast", "g5-wrong-target"]) {
      expect(autoEventsOf(await events(f))).toHaveLength(0);
      expect(autoEventsOf(await events(f), `evt_conv_${id}`)).toHaveLength(0);
    }

    // 正确公开直问：自动一次判定、林静拿到逐字许可、原子推进到 t2。
    const first = await chat(T1_TEXT, "g5-t1");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t2");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_lin_keys");
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).toContain("ts_lin_keys");
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).not.toContain("ts_lin_second_key");
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
    const story1 = (await get(f, `${f.path}/story`)).json<{ step: string; investigation: { journal: unknown[] } }>();
    expect(story1.step).toBe("t2");
    // 玩家可见出口不出现 t2 未来证词/证据。
    expect(JSON.stringify(story1)).not.toContain("保卫处刚发来消息");
    expect(JSON.stringify(story1)).not.toContain("17:25");
    expect(JSON.stringify(story1)).not.toContain("ev_second_key");
    expect(JSON.stringify(story1)).not.toContain("ev_card_record");

    // 判定上下文只含必要公开内容；本轮题面不泄底，历史为空也不替玩家答题。
    const t1State = judge.states()[0]!;
    expect(t1State.utterance).toBe(T1_TEXT);
    expect(t1State.speaker).toBe("林晓");
    expect(t1State.target).toBe("林静");
    expect(String(t1State.location)).toContain("图书馆");
    expect((t1State.evidence as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["ev_work_id"]);
    expect(JSON.stringify(t1State)).not.toContain(T1_TESTIMONY);
    expect(JSON.stringify(t1State)).not.toContain("古籍部");
    expect(JSON.stringify(t1State)).not.toContain("17:25");
    expect(JSON.stringify(judge.questions()[0])).toContain("不要求玩家预知死者姓名");
    expect(JSON.stringify(judge.questions()[0])).toContain("你值班吗");
    expect(JSON.stringify(judge.questions()[0])).not.toContain("周文英");

    // 林静本轮收到的模型提示包含当前正式证词与严格许可，不含 t2 未来答案。
    const linPrompt1 = model.prompts.filter((entry) => entry.actor === LIN).at(-1)!.text;
    expect(linPrompt1).toContain(T1_TESTIMONY);
    expect(linPrompt1).not.toContain("保卫处刚发来消息");
    expect(linPrompt1).not.toContain("17:25");
    expect(linPrompt1).not.toContain(T2_TESTIMONY);

    const batch1 = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5-t1");
    expect(batch1.filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === "story_step"
      && (event.payload as { from?: unknown; to?: unknown }).from === "t1"
      && (event.payload as { to?: unknown }).to === "t2")).toHaveLength(1);
    expect(progressEvents(batch1)).toHaveLength(1);
    const allEvents1 = await events(f);
    const pendingEvent = allEvents1.filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR
      && event.causedBy?.startsWith("evt_auto_attempt_")).at(-1)!;
    const pending1 = decodeAutoAttemptRecord((pendingEvent.payload as { to: string }).to);
    expect(pending1).toMatchObject({ ok: true, record: { v: 1, st: "p" } });
    expect(decodeAutoProgressRecord((lastAttrEvents(batch1).at(-1)!.payload as { to: unknown }).to))
      .toMatchObject({ ok: true, record: { v: 2, st: "c", r: "complete", a: ["A"] } });

    // t2 真实检查路径：钥匙板缺钩；随后自动追问备用钥匙，t1 事实保留且 t2 不泄 t3。
    await setupT2Path();
    state = await snapshot(f);
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_keyboard");
    // 防跨步误用：复用 t1 的 clientTurnId 发 t2 新原文 → 改文冲突，零判定/零写入。
    const countBeforeCrossStep = (await events(f)).length;
    const crossStep = await chat(T2_TEXT, "g5-t1");
    expect(crossStep.statusCode, crossStep.body).toBe(409);
    expect(judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(countBeforeCrossStep);
    model.rules[LIN] = { kind: "speak", content: T2_TESTIMONY };
    const second = await chat(T2_TEXT, "g5-t2");
    expect(second.statusCode, second.body).toBe(200);
    expect(second.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(2);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
    const evidenceAfterT2 = String(state.entities[f.actorId]!.attrs.story_evidence ?? "");
    expect(evidenceAfterT2).toContain("ev_lin_keys");
    expect(evidenceAfterT2).toContain("ev_second_key");
    expect(evidenceAfterT2).toContain("ev_card_record");
    const linTestimony = String(state.entities[LIN]!.attrs.story_testimony ?? "");
    expect(linTestimony).toContain("ts_lin_keys");
    expect(linTestimony).toContain("ts_lin_second_key");
    expect(JSON.stringify((await get(f, `${f.path}/story`)).json())).not.toContain("ts_ma_card");
    // 其余六名 NPC 的普通知识投影不出现林静已交付证词/未来证词；林静本人保留已交付事实。
    for (const npcId of ["npc_closed_ma", "npc_closed_yan", "npc_closed_zhou", "npc_closed_jin", "npc_closed_bai", "npc_closed_lu"]) {
      const otherView = JSON.stringify(closedStacksKnowledge(state, npcId) ?? null);
      expect(otherView, npcId).not.toContain("周文英今晚值班");
      expect(otherView, npcId).not.toContain("保卫处刚发来消息");
      expect(otherView, npcId).not.toContain("ts_lin_keys");
      expect(otherView, npcId).not.toContain("ts_lin_second_key");
    }
    const linView = JSON.stringify(closedStacksKnowledge(state, LIN) ?? null);
    expect(linView).toContain("周文英今晚值班");
    expect(linView).toContain("保卫处刚发来消息");
    expect(linView).not.toContain("我借你的卡进了侧门");

    const t2State = judge.states()[1]!;
    expect(t2State.utterance).toBe(T2_TEXT);
    expect(t2State.target).toBe("林静");
    expect((t2State.evidence as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["ev_keyboard"]);
    expect((t2State.delivered as Array<{ ref: string; text: string }>)).toEqual([
      { ref: "t1", text: T1_TESTIMONY },
    ]);
    // 步骤变化切断旧对话历史：t2 首句只有已交付事实，没有把 t1 轮次拼进历史。
    expect(t2State.latest).toBeNull();
    expect(t2State.earlier).toEqual([]);
    expect(JSON.stringify(t2State)).not.toContain(T2_TESTIMONY);
    expect(JSON.stringify(t2State)).not.toContain("17:25");
    expect(JSON.stringify(t2State)).not.toContain("保卫处刚发来消息");
    expect(JSON.stringify(judge.questions()[1])).not.toContain("古籍部");
    expect(JSON.stringify(judge.questions()[1])).toContain("保管");
    expect(JSON.stringify(judge.questions()[1])).toContain("领用");
    expect(JSON.stringify(judge.questions()[1])).toContain("不要求预知刷卡人");
    const linPrompt2 = model.prompts.filter((entry) => entry.actor === LIN).at(-1)!.text;
    expect(linPrompt2).toContain(T2_TESTIMONY);
    expect(linPrompt2).not.toContain(T3_TESTIMONY);
    expect(linPrompt2).not.toContain("我借你的卡进了侧门");

    // t2 成功后原 t3 样板照常（陈默 candidate 判定）。
    await move(f, "loc_canteen");
    model.rules[MA] = { kind: "speak", content: T3_TESTIMONY };
    const third = await chat(T3_TEXT, "g5-t3", { target: MA });
    expect(third.statusCode, third.body).toBe(200);
    expect(judge.calls()).toBe(3);
    expect(Object.keys(judge.questions()[2]!).sort()).toEqual(["A", "B", "X", "support"]);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(String(state.entities[MA]!.attrs.story_testimony ?? "")).toContain("ts_ma_card");

    // 旧 t1 自动记录在 t3 之后仍可重放：零新判定/零新模型/零写入。
    const llmCount = f.llmCalls.length;
    const beforeReplay = (await events(f)).length;
    const replay = await chat(T1_TEXT, "g5-t1");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(3);
    expect(f.llmCalls.length).toBe(llmCount);
    expect((await events(f)).length).toBe(beforeReplay);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");

    // 同 ID 改文：冲突且零判定/零写入。
    const changed = await chat(`${T1_TEXT}改`, "g5-t1");
    expect(changed.statusCode, changed.body).toBe(409);
    expect(judge.calls()).toBe(3);
    expect((await events(f)).length).toBe(beforeReplay);
  }, 90_000);

  it("t1 负判定（你值班吗/关键词）不推进；题面缺口/不完整区分；成功后 t2 也能自动", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-negative-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    let mode: "reject" | "incomplete" | "accept" = "reject";
    const judge = installJudge(() => {
      if (mode === "reject") return T12_REJECT;
      if (mode === "incomplete") return T12_INCOMPLETE;
      return T12_ACCEPT;
    });
    await setupT1Path();

    const reject = await chat("你值班吗？", "g5-t1-reject");
    expect(reject.statusCode, reject.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect(judge.states()[0]!.utterance).toBe("你值班吗？");
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(state.entities[LIN]!.attrs.story_testimony ?? "").toBe("");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).not.toContain("ev_lin_keys");
    let batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5-t1-reject");
    expect(progressEvents(batch)).toHaveLength(0);
    expect(decodeAutoAttemptRecord((lastAttrEvents(batch).at(-1)!.payload as { to: string }).to).valueOf())
      .toMatchObject({ ok: true, record: { v: 1, st: "c" } });

    mode = "incomplete";
    const incomplete = await chat("工作证 值班", "g5-t1-incomplete");
    expect(incomplete.statusCode, incomplete.body).toBe(200);
    expect(judge.calls()).toBe(2);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t1");
    batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5-t1-incomplete");
    expect(progressEvents(batch)).toHaveLength(0);
    expect(lastAttrEvents(batch).at(-1)).toBeDefined();
    expect(decodeAutoProgressRecord((lastAttrEvents(batch).at(-1)!.payload as { to: unknown }).to).ok).toBe(false);

    mode = "accept";
    const ok = await chat("她今晚值班吗？", "g5-t1-ok");
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(3);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t2");
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).toContain("ts_lin_keys");
    // 同一步内上一轮真实公开回合作为消歧历史；当前句只出现在 utterance。
    const historyState = judge.states()[2]!;
    expect(JSON.stringify(historyState.latest)).toContain("工作证 值班");
    expect(JSON.stringify(historyState.latest)).not.toContain("她今晚值班吗");
    expect(historyState.utterance).toBe("她今晚值班吗？");

    // 换 t2 题面：题面共享同一 verdict/complete；追问保管可推进，t1 不重复奖励。
    await setupT2Path();
    model.rules[LIN] = { kind: "speak", content: T2_TESTIMONY };
    const t2 = await chat("那把备用钥匙现在谁保管？", "g5-t2-own");
    expect(t2.statusCode, t2.body).toBe(200);
    expect(judge.calls()).toBe(4);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect(JSON.stringify(judge.questions()[3])).toContain("保管归属");
    expect(JSON.stringify(judge.questions()[3])).not.toContain("古籍部");
  }, 60_000);
});

describe("G5a-1 t1 失败、重放、重启、并发与审核边界", () => {
  it("Jev 超时保留 pending：同 ID 409、新 ID 继续；占位失败零判定", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-timeout-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    await setupT1Path();
    let fail = true;
    const judge = installJudge(() => {
      if (fail) throw { kind: "timeout" };
      return T12_ACCEPT;
    });
    const timedOut = await chat(T1_TEXT, "g5-timeout");
    expect(timedOut.statusCode, timedOut.body).toBe(200);
    expect(timedOut.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");
    const again = await chat(T1_TEXT, "g5-timeout");
    expect(again.statusCode).toBe(409);
    expect(judge.calls()).toBe(1);
    fail = false;
    const fresh = await chat(T1_TEXT, "g5-timeout-new");
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(judge.calls()).toBe(2);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    // 公开出口不暴露内部占位记录。
    const storyBody = (await get(f, `${f.path}/story`)).body;
    expect(storyBody).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(storyBody).not.toContain("evt_auto_attempt_");

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-placeholder-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    await setupT1Path();
    const judge2 = installJudge();
    const store = f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => Promise<void> };
    const originalAppend = store.append.bind(store);
    let appendFailed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!appendFailed && envs.some((event) => event.causedBy?.startsWith("evt_auto_attempt_"))) {
        appendFailed = true;
        throw new Error("injected placeholder append failure");
      }
      return originalAppend(roomId, envs);
    };
    const res = await chat(T1_TEXT, "g5-placeholder");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain("conversation.committed");
    expect(judge2.calls()).toBe(0);
    expect(autoEventsOf(await events(f), "evt_conv_g5-placeholder")).toHaveLength(0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");
  }, 90_000);

  it("最终 append 失败后同 ID 完成原批：零新 Jev、零新模型、无幽灵台词/重复推进", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-append-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    await setupT1Path();
    const judge = installJudge();
    const store = f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => Promise<void> };
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy === "evt_conv_g5-append")) {
        failed = true;
        throw new Error("injected final append failure");
      }
      return originalAppend(roomId, envs);
    };
    const first = await chat(T1_TEXT, "g5-append");
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(judge.calls()).toBe(1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(state.entities[LIN]!.attrs.story_testimony ?? "").toBe("");
    const llm = f.llmCalls.length;
    const retry = await chat(T1_TEXT, "g5-append");
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    expect(f.llmCalls.length).toBe(llm);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t2");
    const batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5-append");
    expect(progressEvents(batch)).toHaveLength(1);
    expect(batch.filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === "story_step"
      && (event.payload as { to?: unknown }).to === "t2")).toHaveLength(1);
    // 无幽灵：失败批次没有留下目标记忆；成功批次只落一次林静的对话记忆。
    expect(batch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string; tags?: string[] }).ownerId === LIN
      && Array.isArray((event.payload as { tags?: string[] }).tags)
      && (event.payload as { tags: string[] }).tags.includes("dialogue"))).toHaveLength(1);
  }, 60_000);

  it("并发两个新 ID 只判一次、只推进一次；带快照重启同 ID 零判定/零模型/零写入", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-concurrent-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    await setupT1Path();
    const judge = installJudge();
    const [a, b] = await Promise.all([
      chat(T1_TEXT, "g5-concurrent-a"),
      chat(T1_TEXT, "g5-concurrent-b"),
    ]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    expect(progressEvents(await events(f))).toHaveLength(1);

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-restart-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    await setupT1Path();
    const judge2 = installJudge();
    const done = await chat(T1_TEXT, "g5-restart");
    expect(done.statusCode, done.body).toBe(200);
    expect(judge2.calls()).toBe(1);
    const roomId = f.roomId;
    const actorId = f.actorId;
    const eventsBefore = (await events(f)).length;
    const stateBefore = await snapshot(f);
    expect(stateBefore.entities[actorId]!.attrs.story_step).toBe("t2");
    await f.close();
    f = undefined;
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const model2 = installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    const judge3 = installJudge();
    const replay = await chat(T1_TEXT, "g5-restart");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(judge3.calls()).toBe(0);
    expect(model2.prompts).toHaveLength(0);
    expect((await events(f)).length).toBe(eventsBefore);
    expect((await snapshot(f)).entities[actorId]!.attrs.story_step).toBe("t2");

    // 无会话快照 + pending 重启：同 ID 409，新 ID 可继续。
    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-restart-pending-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    await setupT1Path();
    const pendingJudge = installJudge(() => { throw { kind: "timeout" }; });
    expect((await chat(T1_TEXT, "g5-pending-restart")).statusCode).toBe(200);
    expect(pendingJudge.calls()).toBe(1);
    const pendingRoom = f.roomId;
    const pendingActor = f.actorId;
    await f.close();
    f = undefined;
    await rm(sessionSnapshotPath(dataDir, pendingRoom), { force: true });
    f = await boot(dataDir, { roomId: pendingRoom, actorId: pendingActor }, { g4C2b: true });
    const afterJudge = installJudge();
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    expect((await chat(T1_TEXT, "g5-pending-restart")).statusCode).toBe(409);
    expect(afterJudge.calls()).toBe(0);
    expect((await chat(T1_TEXT, "g5-pending-restart-new")).statusCode).toBe(200);
    expect(afterJudge.calls()).toBe(1);
  }, 120_000);

  it("t1 正式改写被拒、审核拒绝、沉默都不落台词/推进；alias 入口也可自动推进", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-boundary-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT1Path();
    const model = installModel({ [LIN]: { kind: "speak", content: "死者是周文英，今晚在闭架库值班。" } });
    const judge = installJudge();

    const rewritten = await chat(T1_TEXT, "g5-rewrite");
    expect(rewritten.statusCode, rewritten.body).toBe(200);
    expect(rewritten.body).not.toContain("死者是周文英，今晚在闭架库值班。");
    expect(judge.calls()).toBe(1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(state.entities[LIN]!.attrs.story_testimony ?? "").toBe("");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).not.toContain("ev_lin_keys");
    const rewriteBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5-rewrite");
    expect(decodeAutoProgressRecord((lastAttrEvents(rewriteBatch).at(-1)!.payload as { to: unknown }).to).ok).toBe(false);
    expect(decodeAutoAttemptRecord((lastAttrEvents(rewriteBatch).at(-1)!.payload as { to: string }).to))
      .toMatchObject({ ok: true, record: { v: 1, st: "c" } });
    expect(rewriteBatch.some((event) => event.type === "memory.written"
      && String((event.payload as { content?: unknown }).content ?? "").includes("死者是周文英，今晚在闭架库值班。"))).toBe(false);

    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const original = audit.review;
    model.rules[LIN] = { kind: "speak", content: T1_TESTIMONY };
    try {
      audit.review = async (args) => args.actorId === LIN
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const blocked = await chat(T1_TEXT, "g5-audit-blocked");
      expect(blocked.statusCode, blocked.body).toBe(200);
      expect(blocked.body).not.toContain(T1_TESTIMONY);
      expect(judge.calls()).toBe(2);
    } finally {
      audit.review = original;
    }
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(state.entities[LIN]!.attrs.story_testimony ?? "").toBe("");

    model.rules[LIN] = { kind: "silent" };
    const silent = await chat(T1_TEXT, "g5-silent");
    expect(silent.statusCode, silent.body).toBe(200);
    expect(silent.body).not.toContain(T1_TESTIMONY);
    const silentBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5-silent");
    expect(silentBatch.some((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === LIN)).toBe(false);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");

    // 兼容 alias 入口：同一判定语义也可推进；canonical 同键重放零新判定。
    model.rules[LIN] = { kind: "speak", content: T1_TESTIMONY };
    const alias = await aliasChat(T1_TEXT, "g5-alias");
    expect(alias.statusCode, alias.body).toBe(200);
    expect(judge.calls()).toBe(4);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    const afterAlias = (await events(f)).length;
    const llmPromptsBeforeReplay = model.prompts.length;
    const replay = await chat(T1_TEXT, "g5-alias");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(4);
    expect((await events(f)).length).toBe(afterAlias);
    expect(model.prompts.length).toBe(llmPromptsBeforeReplay);
  }, 90_000);

  it("默认关闭与仅 g4B2 时 t1/t2 不自动判定；输入审核拒绝不触发判定/占位", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-off-"));
    f = await boot(dataDir);
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    const offJudge = installJudge();
    await setupT1Path();
    const off = await chat(T1_TEXT, "g5-off");
    expect(off.statusCode, off.body).toBe(200);
    expect(offJudge.calls()).toBe(0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(autoEventsOf(await events(f), "evt_conv_g5-off")).toHaveLength(0);

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-b2-only-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    const b2Judge = installJudge();
    await setupT1Path();
    const b2 = await chat(T1_TEXT, "g5-b2-only");
    expect(b2.statusCode, b2.body).toBe(200);
    expect(b2Judge.calls()).toBe(0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(autoEventsOf(await events(f))).toHaveLength(0);

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-input-audit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
    const auditJudge = installJudge();
    await setupT1Path();
    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const original = audit.review;
    try {
      audit.review = async (args) => args.actorId === f!.actorId
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const blocked = await chat(T1_TEXT, "g5-input-audit");
      expect(blocked.statusCode, blocked.body).toBe(200);
      expect(auditJudge.calls()).toBe(0);
    } finally {
      audit.review = original;
    }
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect(autoEventsOf(await events(f), "evt_conv_g5-input-audit")).toHaveLength(0);
    expect(autoEventsOf(await events(f))).toHaveLength(0);
  }, 90_000);
});

describe("G5a-1 R1 t1/t2 自动坏包", () => {
  it("自动 t1/t2 坏包：技术错误不授权不写剧情、pending 保留、同 ID 不重复判定、新 ID 继续", async () => {
    for (const [label, pack] of BAD_T12_PACKS) {
      dataDir = await mkdtemp(join(tmpdir(), "g5a1-badpack-t1-"));
      f = await boot(dataDir, undefined, { g4C2b: true });
      installModel({ [LIN]: { kind: "speak", content: T1_TESTIMONY } });
      await setupT1Path();
      const badJudge = installJudge(() => pack as Record<string, unknown>);
      const id = "g5-bad-t1";
      const bad = await chat(T1_TEXT, id);
      expect(bad.statusCode, bad.body).toBe(200);
      expect(bad.body, label).toContain("conversation.committed");
      expect(badJudge.calls(), label).toBe(1);
      let state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step, label).toBe("t1");
      expect(String(state.entities[LIN]!.attrs.story_testimony ?? ""), label).toBe("");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? ""), label).not.toContain("ev_lin_keys");
      const all = await events(f);
      const batch = all.filter((event) => event.causedBy === `evt_conv_${id}`);
      // 技术错误不是语义拒绝/成功：final 批次里不留 v1 消费/成功记录，也不写 progress。
      expect(lastAttrEvents(batch), label).toHaveLength(0);
      expect(progressEvents(batch), label).toHaveLength(0);
      const pending = all.filter((event) => event.type === "attr.changed"
        && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR)
        .map((event) => decodeAutoAttemptRecord((event.payload as { to: string }).to))
        .filter((decoded) => decoded.ok && decoded.record.v === 1 && decoded.record.st === "p");
      expect(pending.length, label).toBeGreaterThan(0);
      const again = await chat(T1_TEXT, id);
      expect(again.statusCode, label).toBe(409);
      expect(badJudge.calls(), label).toBe(1);
      expect((await events(f)).length, label).toBe(all.length);
      const nextJudge = installJudge();
      const fresh = await chat(T1_TEXT, "g5-bad-t1-new");
      expect(fresh.statusCode, fresh.body).toBe(200);
      expect(nextJudge.calls(), label).toBe(1);
      expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step, label).toBe("t2");
      await closeAndRemove(f, dataDir);
      f = undefined;
    }
    for (const [label, pack] of BAD_T12_PACKS.slice(0, 2)) {
      dataDir = await mkdtemp(join(tmpdir(), "g5a1-badpack-t2-"));
      f = await boot(dataDir, undefined, { g4C2b: true });
      installModel({ [LIN]: { kind: "speak", content: T2_TESTIMONY } });
      await setupT1Path();
      installJudge();
      const setup = await verify(f, { step: "t1", target: LIN, text: "今晚谁值班？", clientTurnId: "g5-bad-t2-setup" });
      expect(setup.json().accepted, label).toBe(true);
      await setupT2Path();
      const badJudge = installJudge(() => pack as Record<string, unknown>);
      const id = "g5-bad-t2";
      const bad = await chat(T2_TEXT, id);
      expect(bad.statusCode, bad.body).toBe(200);
      expect(badJudge.calls(), label).toBe(1);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step, label).toBe("t2");
      expect(String(state.entities[LIN]!.attrs.story_testimony ?? ""), label).toBe("ts_lin_keys");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? ""), label).not.toContain("ev_second_key");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? ""), label).not.toContain("ev_card_record");
      const all = await events(f);
      const batch = all.filter((event) => event.causedBy === `evt_conv_${id}`);
      expect(lastAttrEvents(batch), label).toHaveLength(0);
      expect(progressEvents(batch), label).toHaveLength(0);
      const again = await chat(T2_TEXT, id);
      expect(again.statusCode, label).toBe(409);
      expect(badJudge.calls(), label).toBe(1);
      expect((await events(f)).length, label).toBe(all.length);
      const nextJudge = installJudge();
      const fresh = await chat(T2_TEXT, "g5-bad-t2-new");
      expect(fresh.statusCode, fresh.body).toBe(200);
      expect(nextJudge.calls(), label).toBe(1);
      expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step, label).toBe("t3");
      await closeAndRemove(f, dataDir);
      f = undefined;
    }
  }, 120_000);
});
