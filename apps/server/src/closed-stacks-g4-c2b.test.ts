import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, hit, miss, none, post, setupT3, snapshot, supportHit, verify,
  T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { AUTO_ATTEMPT_ATTR, decodeAutoAttemptRecord } from "./story-t3-auto-attempt.ts";
import { decodeAutoProgressRecord } from "./story-t3-auto-progress.ts";
import { readT3Points, T3_POINTS_ATTR } from "./story-t3-points.ts";

const CONTENT = "你下午是不是去还书了？";
const PARTIAL_LINE = "我下午只是去还书。";
const TESTIMONY = T3_TASK.testimony!.text;
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

type Reply = { kind: "speak"; content: string; action?: string } | { kind: "silent" };

function installModel(reply: Reply): { reply: Reply; prompts: Array<{ actor: string; text: string }> } {
  const control = { reply, prompts: [] as Array<{ actor: string; text: string }> };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    control.prompts.push({ actor, text });
    const speak = actor === T3_TARGET_ID && control.reply.kind === "speak";
    const utterance = speak && control.reply.kind === "speak" ? {
      mode: "addressed", speaker: actor, target: "林晓", content: control.reply.content,
      ...(control.reply.action ? { action: control.reply.action } : {}),
    } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

function installJudge(initial: ReturnType<typeof answers>): {
  set: (next: ReturnType<typeof answers>) => void;
  calls: () => number;
  states: () => Record<string, unknown>[];
} {
  let current = initial;
  let calls = 0;
  const states: Record<string, unknown>[] = [];
  f.deps.storyJudge = {
    decide: async (state: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      return { answers: current };
    },
  };
  return { set: (next) => { current = next; }, calls: () => calls, states: () => states };
}

function chat(content: string, clientTurnId: string) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
}

function alias(content: string, clientTurnId: string, targetNpcId = T3_TARGET_ID) {
  return post(f, `${f.path}/conversation/turns`, {
    actorId: f.actorId, clientTurnId, targetNpcId, input: content,
  });
}

function autoReceipts(list: Awaited<ReturnType<typeof events>>) {
  return list.filter((event) => event.type === "attr.changed"
    && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
}

describe("G4-C2b 生产自动链路（真实 createApp/HTTP/FileStore）", () => {
  it("自动 A→B：partial 原子写点，complete 原子推进并清点；同批最后是 v2 回执", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-basic-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel({ kind: "speak", content: PARTIAL_LINE });
    const judge = installJudge(answers(hit, miss, none, supportHit));

    const first = await chat(CONTENT, "c2b-partial");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("conversation.committed");
    expect(first.body).toContain(PARTIAL_LINE);
    expect(judge.calls()).toBe(1);
    const partialState = await snapshot(f);
    expect(partialState.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    expect(partialState.entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect(partialState.entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
    const partialBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-partial");
    expect((partialBatch.at(-1)!.payload as { key?: string }).key).toBe(AUTO_ATTEMPT_ATTR);
    const partialRecord = decodeAutoProgressRecord((partialBatch.at(-1)!.payload as { to?: unknown }).to);
    expect(partialRecord).toMatchObject({ ok: true, record: { v: 2, r: "partial", a: ["A"] } });

    model.reply = { kind: "speak", content: TESTIMONY };
    judge.set(answers(miss, hit, none, supportHit));
    const second = await chat(CONTENT, "c2b-complete");
    expect(second.statusCode, second.body).toBe(200);
    expect(second.body).toContain("conversation.committed");
    expect(second.body).toContain(TESTIMONY);
    expect(judge.calls()).toBe(2);
    const completeState = await snapshot(f);
    expect(completeState.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(readT3Points(completeState.entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toEqual({ ok: true, points: "" });
    expect(completeState.entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);
    const targetPrompts = model.prompts.filter((entry) => entry.actor === T3_TARGET_ID);
    const zhaoPrompts = model.prompts.filter((entry) => entry.actor === "npc_closed_jin");
    expect(targetPrompts.some((entry) => entry.text.includes(TESTIMONY))).toBe(true);
    expect(zhaoPrompts.length).toBeGreaterThan(0);
    for (const entry of zhaoPrompts) {
      expect(entry.text).not.toContain(TESTIMONY);
      expect(entry.text).not.toContain("本轮许可（脚本真源）");
    }
    const completeBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-complete");
    expect((completeBatch.at(-1)!.payload as { key?: string }).key).toBe(AUTO_ATTEMPT_ATTR);
    expect(decodeAutoProgressRecord((completeBatch.at(-1)!.payload as { to?: unknown }).to)).toMatchObject({
      ok: true, record: { v: 2, r: "complete", a: ["B"] },
    });
    expect(completeBatch.some((event) => (event.payload as { key?: string }).key === "story_verify_receipt")).toBe(false);
  }, 60_000);

  it("自动 B→A 与同轮 AB：complete 清旧点或直接合齐均一次成功", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-ba-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel({ kind: "speak", content: PARTIAL_LINE });
    const judge = installJudge(answers(miss, hit, none, supportHit));
    const partial = await chat(CONTENT, "c2b-b-partial");
    expect(partial.statusCode, partial.body).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("B");
    expect((await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-b-partial").at(-1))
      .toBeDefined();

    model.reply = { kind: "speak", content: TESTIMONY };
    judge.set(answers(hit, miss, none, supportHit));
    const complete = await chat(CONTENT, "c2b-a-complete");
    expect(complete.statusCode, complete.body).toBe(200);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(readT3Points(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toEqual({ ok: true, points: "" });
    const completeBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-a-complete");
    expect(decodeAutoProgressRecord((completeBatch.at(-1)!.payload as { to?: unknown }).to)).toMatchObject({
      ok: true, record: { r: "complete", a: ["A"] },
    });
  }, 60_000);

  it("同轮 AB：prior 为空时一次 complete 直接合齐，不写清点事件，记录新增 A/B", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-ab-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const res = await chat(CONTENT, "c2b-ab");
    expect(res.statusCode, res.body).toBe(200);
    expect(judge.calls()).toBe(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(readT3Points(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toEqual({ ok: true, points: "" });
    expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);
    const batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-ab");
    expect(batch.some((event) => (event.payload as { key?: string }).key === T3_POINTS_ATTR)).toBe(false);
    expect(decodeAutoProgressRecord((batch.at(-1)!.payload as { to?: unknown }).to)).toMatchObject({
      ok: true, record: { r: "complete", a: ["A", "B"] },
    });
  }, 60_000);

  it("自动与显式双向交错：显式 partial→自动 complete；自动 partial→显式 complete", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-interleave-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel({ kind: "speak", content: TESTIMONY });
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const explicit = await verify(f, {
      step: "t3", target: T3_TARGET_ID, clientTurnId: "c2b-explicit-partial",
      text: "17:25 刷我卡的是陈默。",
    });
    expect(explicit.statusCode, explicit.body).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    judge.set(answers(miss, hit, none, supportHit));
    const auto = await chat(CONTENT, "c2b-auto-complete");
    expect(auto.statusCode, auto.body).toBe(200);
    expect(auto.body).toContain(TESTIMONY);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);
    expect(model.prompts.some((entry) => entry.text.includes(TESTIMONY))).toBe(true);

    // 反向：自动 partial 后由显式核对完成。
    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-interleave-2-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: PARTIAL_LINE });
    const judge2 = installJudge(answers(miss, hit, none, supportHit));
    expect((await chat(CONTENT, "c2b-auto-partial-b")).statusCode).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("B");
    judge2.set(answers(hit, miss, none, supportHit));
    const explicit2 = await verify(f, {
      step: "t3", target: T3_TARGET_ID, clientTurnId: "c2b-explicit-complete",
      text: "我想核对陈默的证词。",
    });
    expect(explicit2.statusCode, explicit2.body).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect((await snapshot(f)).entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);
    const all = await events(f);
    expect(all.some((event) => (event.payload as { key?: string }).key === "story_verify_receipt")).toBe(true);
    expect(autoReceipts(all).some((event) => {
      const decoded = decodeAutoProgressRecord((event.payload as { to?: unknown }).to);
      return decoded.ok && decoded.record.r === "partial";
    })).toBe(true);
  }, 60_000);

  it("同 ID 提交/改文/跨入口与冲突澄清：v2 回执可重放，旧 B2 兼容记录与不增点", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-replay-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel({ kind: "speak", content: PARTIAL_LINE });
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const first = await chat(CONTENT, "c2b-replay");
    expect(first.statusCode, first.body).toBe(200);
    const count = (await events(f)).length;
    const llm = model.prompts.length;
    expect(judge.calls()).toBe(1);
    const replay = await chat(CONTENT, "c2b-replay");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect(model.prompts.length).toBe(llm);
    expect((await events(f)).length).toBe(count);
    const aliasReplay = await alias(CONTENT, "c2b-replay");
    expect(aliasReplay.statusCode, aliasReplay.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(count);
    expect((await chat("换一句", "c2b-replay")).statusCode).toBe(409);
    expect((await alias("换一句", "c2b-replay")).statusCode).toBe(409);
    expect((await alias(CONTENT, "c2b-replay", "npc_closed_lin")).statusCode).toBe(409);
    expect(judge.calls()).toBe(1);

    // conflict（X reverse）不是推进：普通回复仍落 v1 消费记录，不写点/回执 v2。
    judge.set(answers(hit, miss, { choice: "reverse", probabilities: { none: 0.05, reverse: 0.9, deny: 0.05 } }, supportHit));
    const conflict = await chat(CONTENT, "c2b-conflict");
    expect(conflict.statusCode, conflict.body).toBe(200);
    const conflictState = await snapshot(f);
    expect(conflictState.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    const conflictBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-conflict");
    expect(decodeAutoAttemptRecord((conflictBatch.at(-1)!.payload as { to: string }).to)).toMatchObject({
      ok: true, record: { v: 1, st: "c" },
    });
    expect(decodeAutoProgressRecord((conflictBatch.at(-1)!.payload as { to: unknown }).to)).toEqual({ ok: false });

    // clarify（X 未决）同样不推进；目标台词仍可正常提交。
    judge.set(answers(hit, miss, {
      choice: "none", probabilities: { none: 0.45, reverse: 0.3, deny: 0.25 },
    }, supportHit));
    const clarify = await chat(CONTENT, "c2b-clarify");
    expect(clarify.statusCode, clarify.body).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    const clarifyBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-clarify");
    expect(decodeAutoAttemptRecord((clarifyBatch.at(-1)!.payload as { to: string }).to)).toMatchObject({
      ok: true, record: { v: 1, st: "c" },
    });
  }, 60_000);

  it("alias 入口也可发起新的自动推进，canonical 同键重放不重判", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-alias-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: PARTIAL_LINE });
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const res = await alias(CONTENT, "c2b-alias-new");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain(PARTIAL_LINE);
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    const batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-alias-new");
    expect(decodeAutoProgressRecord((batch.at(-1)!.payload as { to?: unknown }).to)).toMatchObject({
      ok: true, record: { r: "partial", a: ["A"] },
    });
    const before = (await events(f)).length;
    const replay = await chat(CONTENT, "c2b-alias-new");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(before);
  }, 60_000);

  it("自动 partial 接受公开 action，目标记忆与摘要使用同一可见副本", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-action-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const action = "把借书证推过去";
    installModel({ kind: "speak", content: PARTIAL_LINE, action });
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const res = await chat(CONTENT, "c2b-action");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain(PARTIAL_LINE);
    expect(judge.calls()).toBe(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    const batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-action");
    expect(batch.some((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === T3_TARGET_ID
      && String((event.payload as { content?: string }).content ?? "").includes(action))).toBe(true);
    expect(decodeAutoProgressRecord((batch.at(-1)!.payload as { to?: unknown }).to)).toMatchObject({
      ok: true, record: { v: 2, r: "partial", a: ["A"] },
    });
  }, 60_000);
});
