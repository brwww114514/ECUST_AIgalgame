import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answers, boot, closeAndRemove, events, get, hit, miss, none, post, setupT3, snapshot, supportHit,
  T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { AUTO_ATTEMPT_ATTR, decodeAutoAttemptRecord } from "./story-t3-auto-attempt.ts";
import { decodeAutoProgressRecord } from "./story-t3-auto-progress.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

const CONTENT = "你下午是不是去还书了？";
const PARTIAL_LINE = "我下午只是去还书。";
const TESTIMONY = T3_TASK.testimony!.text;
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

type Reply = { kind: "speak"; content: string } | { kind: "silent" };
interface ModelControl { reply: Reply; prompts: string[] }

function installModel(reply: Reply): ModelControl {
  const control: ModelControl = { reply, prompts: [] };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    control.prompts.push(text);
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const speak = actor === T3_TARGET_ID && control.reply.kind === "speak";
    const utterance = speak && control.reply.kind === "speak" ? {
      mode: "addressed", speaker: actor, target: "林晓", content: control.reply.content,
    } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

function installJudge(
  initial: ReturnType<typeof answers>,
  behavior: "ok" | "timeout" = "ok",
): { set: (next: ReturnType<typeof answers>) => void; calls: () => number; states: () => Record<string, unknown>[] } {
  let current = initial;
  let calls = 0;
  const states: Record<string, unknown>[] = [];
  f.deps.storyJudge = {
    decide: async (state: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      if (behavior === "timeout") throw { kind: "timeout" };
      return { answers: current };
    },
  };
  return { set: (next) => { current = next; }, calls: () => calls, states: () => states };
}

function chat(content: string, clientTurnId: string, opts: { target?: string; mode?: string } = {}) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId,
    utterance: {
      id: `utt_${clientTurnId}`, mode: opts.mode ?? "addressed",
      ...(opts.target === undefined ? { target: T3_TARGET_ID } : { target: opts.target }),
      content,
    },
  });
}

function alias(content: string, clientTurnId: string, targetNpcId = T3_TARGET_ID) {
  return post(f, `${f.path}/conversation/turns`, {
    actorId: f.actorId, clientTurnId, targetNpcId, input: content,
  });
}

function autoEventsOf(list: Awaited<ReturnType<typeof events>>, cause: string) {
  return list.filter((event) => event.causedBy === cause
    && event.type === "attr.changed"
    && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
}

function appendableStore(): { append: (roomId: string, envs: Envelope[]) => void | Promise<void> } {
  return f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => void | Promise<void> };
}

describe("G4-C2b 失败、回放与重启路径（真实 HTTP/FileStore）", () => {
  it("正式改写被拒、审核拒绝、错误目标旁听均不推进；沉默不落台词与记忆", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-negative-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel({ kind: "speak", content: TESTIMONY });
    const judge = installJudge(answers(hit, hit, none, supportHit));

    // 目标未输出正式证词原文：complete 交付检查 veto，台词/记忆/推进全部不落。
    model.reply = { kind: "speak", content: "我下午只是去还书。" };
    const rewritten = await chat(CONTENT, "c2b-rewrite");
    expect(rewritten.statusCode, rewritten.body).toBe(200);
    expect(rewritten.body).not.toContain("我下午只是去还书。");
    expect(judge.calls()).toBe(1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
    expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
    const rewriteBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-rewrite");
    expect(decodeAutoAttemptRecord((rewriteBatch.at(-1)!.payload as { to: string }).to)).toMatchObject({
      ok: true, record: { v: 1, st: "c" },
    });
    expect(decodeAutoProgressRecord((rewriteBatch.at(-1)!.payload as { to: unknown }).to)).toEqual({ ok: false });
    expect(rewriteBatch.some((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string; content?: string }).ownerId === T3_TARGET_ID
      && String((event.payload as { content?: string }).content ?? "").includes("我下午只是去还书。"))).toBe(false);

    // 错误目标：不进入自动判定、不写占位。
    const wrongTarget = await chat(CONTENT, "c2b-wrong-target", { target: "npc_closed_lin" });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect(autoEventsOf(await events(f), "evt_conv_c2b-wrong-target")).toHaveLength(0);

    // 目标审核拒绝：正式台词生成但 auditStep 丢弃，finalize 不调用。
    model.reply = { kind: "speak", content: TESTIMONY };
    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const original = audit.review;
    try {
      audit.review = async (args) => args.actorId === T3_TARGET_ID
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const blocked = await chat(CONTENT, "c2b-audit-blocked");
      expect(blocked.statusCode, blocked.body).toBe(200);
      expect(blocked.body).not.toContain(TESTIMONY);
      expect(judge.calls()).toBe(2);
    } finally {
      audit.review = original;
    }
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");

    // 目标沉默：无 target 记忆/台词/推进。
    model.reply = { kind: "silent" };
    const silent = await chat(CONTENT, "c2b-silent");
    expect(silent.statusCode, silent.body).toBe(200);
    expect(silent.body).not.toContain(TESTIMONY);
    const silentBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-silent");
    expect(silentBatch.some((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === T3_TARGET_ID)).toBe(false);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");
  }, 60_000);

  it("Jev 超时保留 pending：同 ID 409，新 ID 继续；并发只判一次并只落一个推进", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-pending-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel({ kind: "speak", content: PARTIAL_LINE });
    const timeout = installJudge(answers(hit, hit, none, supportHit), "timeout");
    const timedOut = await chat(CONTENT, "c2b-timeout");
    expect(timedOut.statusCode, timedOut.body).toBe(200);
    expect(timedOut.body).toContain("conversation.committed");
    expect(timeout.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
    expect(autoEventsOf(await events(f), "evt_conv_c2b-timeout")).toHaveLength(0);
    expect((await chat(CONTENT, "c2b-timeout")).statusCode).toBe(409);
    expect(timeout.calls()).toBe(1);

    model.reply = { kind: "speak", content: TESTIMONY };
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const fresh = await chat(CONTENT, "c2b-timeout-new");
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");

    // 并发：串行后第一个进入完成，第二个已不在 t3，不二判。
    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-concurrent-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const concurrent = installJudge(answers(hit, hit, none, supportHit));
    const [a, b] = await Promise.all([
      chat(CONTENT, "c2b-concurrent-a"),
      chat(CONTENT, "c2b-concurrent-b"),
    ]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(concurrent.calls()).toBe(1);
    const progress = (await events(f)).filter((event) => {
      if (event.type !== "attr.changed") return false;
      const payload = event.payload as { key?: string; to?: unknown };
      return payload.key === AUTO_ATTEMPT_ATTR && decodeAutoProgressRecord(payload.to).ok;
    });
    expect(progress).toHaveLength(1);
  }, 60_000);

  it("最终 append/flush 失败后同 ID 完成原批：零新 Jev、零新 LLM、无重复推进", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-append-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const store = appendableStore();
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy === "evt_conv_c2b-append")) {
        failed = true;
        throw new Error("injected final append failure");
      }
      return originalAppend(roomId, envs);
    };
    const first = await chat(CONTENT, "c2b-append");
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(judge.calls()).toBe(1);
    const llm = f.llmCalls.length;
    const retry = await chat(CONTENT, "c2b-append");
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    expect(f.llmCalls.length).toBe(llm);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect((await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-append").at(-1))
      .toBeDefined();

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-flush-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const judge2 = installJudge(answers(hit, hit, none, supportHit));
    const originalFlush = f.deps.store.flush.bind(f.deps.store);
    let flushFailed = false;
    f.deps.store.flush = async (roomId: string) => {
      if (!flushFailed) {
        flushFailed = true;
        throw new Error("injected flush failure");
      }
      return originalFlush(roomId);
    };
    const flushFirst = await chat(CONTENT, "c2b-flush");
    expect(flushFirst.statusCode).toBe(200);
    expect(flushFirst.body).toContain("E_STORE_FAULT");
    expect(judge2.calls()).toBe(1);
    const llm2 = f.llmCalls.length;
    const beforeFlushEvents = await events(f);
    const flushRetry = await chat(CONTENT, "c2b-flush");
    expect(flushRetry.statusCode, flushRetry.body).toBe(200);
    expect(flushRetry.body).toContain("conversation.committed");
    expect(judge2.calls()).toBe(1);
    expect(f.llmCalls.length).toBe(llm2);
    const afterFlushEvents = await events(f);
    expect(afterFlushEvents.filter((event) => event.causedBy === "evt_conv_c2b-flush"))
      .toHaveLength(beforeFlushEvents.filter((event) => event.causedBy === "evt_conv_c2b-flush").length);
    expect(afterFlushEvents.filter((event) => {
      if (event.type !== "attr.changed") return false;
      const payload = event.payload as { key?: string; to?: unknown };
      return payload.key === AUTO_ATTEMPT_ATTR && decodeAutoProgressRecord(payload.to).ok;
    })).toHaveLength(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");
  }, 60_000);

  it("占位 append 失败零 Jev；默认关闭与仅 g4B2 的消费语义不变", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-placeholder-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const store = appendableStore();
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy?.startsWith("evt_auto_attempt_"))) {
        failed = true;
        throw new Error("injected placeholder append failure");
      }
      return originalAppend(roomId, envs);
    };
    const res = await chat(CONTENT, "c2b-placeholder");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(0);
    expect(autoEventsOf(await events(f), "evt_conv_c2b-placeholder")).toHaveLength(0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-b2-only-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const b2 = installJudge(answers(hit, hit, none, supportHit));
    expect((await chat(CONTENT, "c2b-b2-only")).statusCode).toBe(200);
    expect(b2.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
    const b2Batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_c2b-b2-only");
    expect(decodeAutoAttemptRecord((b2Batch.at(-1)!.payload as { to: string }).to)).toMatchObject({
      ok: true, record: { v: 1, st: "c" },
    });

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-off-"));
    f = await boot(dataDir);
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const off = installJudge(answers(hit, hit, none, supportHit));
    expect((await chat(CONTENT, "c2b-off")).statusCode).toBe(200);
    expect(off.calls()).toBe(0);
    expect(autoEventsOf(await events(f), "evt_conv_c2b-off")).toHaveLength(0);
  }, 60_000);

  it("正常带快照重启同 ID 零新判定/LLM/写入；无快照 pending 重启 409 且新 ID 可继续", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-restart-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const judge = installJudge(answers(hit, hit, none, supportHit));
    expect((await chat(CONTENT, "c2b-restart")).statusCode).toBe(200);
    expect(judge.calls()).toBe(1);
    const roomId = f.roomId;
    const actorId = f.actorId;
    const eventsBefore = (await events(f)).length;
    const stateBefore = await snapshot(f);
    await f.close();
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const replayModel = installModel({ kind: "speak", content: TESTIMONY });
    const replayJudge = installJudge(answers(hit, hit, none, supportHit));
    const replay = await chat(CONTENT, "c2b-restart");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replayJudge.calls()).toBe(0);
    expect(replayModel.prompts).toHaveLength(0);
    expect((await events(f)).length).toBe(eventsBefore);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(stateBefore.entities[f.actorId]!.attrs.story_step).toBe("t4");

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-restart-pending-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: TESTIMONY });
    const pendingJudge = installJudge(answers(hit, hit, none, supportHit), "timeout");
    expect((await chat(CONTENT, "c2b-pending-restart")).statusCode).toBe(200);
    expect(pendingJudge.calls()).toBe(1);
    const pendingRoom = f.roomId;
    const pendingActor = f.actorId;
    await f.close();
    await rm(sessionSnapshotPath(dataDir, pendingRoom), { force: true });
    f = await boot(dataDir, { roomId: pendingRoom, actorId: pendingActor }, { g4C2b: true });
    const afterJudge = installJudge(answers(hit, hit, none, supportHit));
    expect((await chat(CONTENT, "c2b-pending-restart")).statusCode).toBe(409);
    expect(afterJudge.calls()).toBe(0);
    expect((await chat(CONTENT, "c2b-pending-restart-new")).statusCode).toBe(200);
    expect(afterJudge.calls()).toBe(1);
  }, 60_000);

  it("自动 partial 后下一句省略追问仍读到上轮双方真实发言；换话题不借用旧话；公开出口不泄漏", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2b-context-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    installModel({ kind: "speak", content: PARTIAL_LINE });
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const first = await chat(CONTENT, "c2b-ctx-first");
    expect(first.statusCode, first.body).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    expect((await chat("那你进去做什么？", "c2b-ctx-follow")).statusCode).toBe(200);
    const followState = judge.states()[1] as {
      latest?: { round?: number; lines?: Array<{ speaker: string; text: string }> };
      earlier?: unknown;
    };
    expect(followState.latest?.lines).toEqual([
      { speaker: "林晓", text: CONTENT },
      { speaker: "陈默", text: PARTIAL_LINE },
    ]);
    expect(followState.earlier).toEqual([]);
    expect(JSON.stringify(followState)).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(JSON.stringify(followState)).not.toContain("story_t3_points");

    expect((await chat("先去吃饭吧。", "c2b-ctx-meal")).statusCode).toBe(200);
    expect((await chat("那你进去做什么？", "c2b-ctx-after-meal")).statusCode).toBe(200);
    const mealState = judge.states()[3] as {
      latest?: { lines?: Array<{ speaker: string; text: string }> };
      earlier?: unknown;
    };
    expect(mealState.latest?.lines).toEqual([
      { speaker: "林晓", text: "先去吃饭吧。" },
      { speaker: "陈默", text: PARTIAL_LINE },
    ]);
    expect(mealState.earlier).toEqual([]);
    expect(JSON.stringify(mealState)).not.toContain(CONTENT);

    // 私语/旁听不进入自动判定，也不产生推进。
    expect((await chat(CONTENT, "c2b-ctx-whisper", { mode: "whisper" })).statusCode).toBe(200);
    expect(judge.calls()).toBe(4);
    const stateRes = await get(f, `${f.path}/state`);
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.body).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(stateRes.body).not.toContain(T3_POINTS_ATTR);
    expect(stateRes.body).not.toContain("story_verify_receipt");
    expect(stateRes.body).not.toContain("evt_auto_attempt_");
    const sse = await chat(CONTENT, "c2b-ctx-leak");
    expect(sse.statusCode, sse.body).toBe(200);
    expect(sse.body).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(sse.body).not.toContain(T3_POINTS_ATTR);
    expect(sse.body).not.toContain("evt_auto_attempt_");
  }, 60_000);
});
