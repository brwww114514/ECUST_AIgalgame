import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answers, boot, closeAndRemove, events, get, hit, miss, none, post, setupT3, supportHit, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { AutoAttemptRecorder, type AutoAttemptExpectation } from "./story-t3-auto-attempt.ts";
import { AUTO_ATTEMPT_ATTR } from "./story-t3-auto-attempt.identity.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";
import { unknownPlaceholders } from "./view-names.ts";
import type { TalkBudget } from "../../../packages/engine/src/v2/talk-budget.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

const CONTENT = "你下午是不是去还书了？";
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

function installReply(silent = false): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    f.llmCalls.push(messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n"));
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const speak = !silent && actor === T3_TARGET_ID;
    const utterance = speak ? { mode: "addressed", speaker: actor, target: "林晓", content: "我下午只是去还书。" } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

function installJudge(behavior: "ok" | "timeout" = "ok"): { calls: () => number } {
  let calls = 0;
  f.deps.storyJudge = {
    decide: async () => {
      calls += 1;
      if (behavior === "timeout") throw { kind: "timeout" };
      return { answers: answers(hit, miss, none, supportHit) };
    },
  };
  return { calls: () => calls };
}

function hostBudget(): TalkBudget {
  return (f.deps.conversation!.host as unknown as { deps: { budget: TalkBudget } }).deps.budget;
}

function appendableStore(): { append: (roomId: string, envs: Envelope[]) => void | Promise<void> } {
  return f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => void | Promise<void> };
}

async function chat(content: string, clientTurnId: string, opts: { mode?: string; target?: string; action?: string } = {}) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId,
    utterance: {
      id: `utt_${clientTurnId}`, mode: opts.mode ?? "addressed",
      ...(opts.target === undefined ? { target: T3_TARGET_ID } : { target: opts.target }),
      content, ...(opts.action ? { action: opts.action } : {}),
    },
  });
}

async function alias(content: string, clientTurnId: string, targetNpcId = T3_TARGET_ID) {
  return post(f, `${f.path}/conversation/turns`, {
    actorId: f.actorId, clientTurnId, targetNpcId, input: content,
  });
}

function expectation(clientTurnId: string, content = CONTENT): AutoAttemptExpectation {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId, request: { mode: "addressed", target: T3_TARGET_ID, content },
  };
}

function autoEvents(list: Awaited<ReturnType<typeof events>>) {
  return list.filter((event) => event.type === "attr.changed"
    && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
}

describe("G4-B2 路由/引擎真实链路", () => {
  it("canonical 与 alias 各判定一次；action 通过；同 ID 改文/改目标/广播/私语/非目标 0 判", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-http-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();

    expect((await chat(CONTENT, "b2-canon")).statusCode).toBe(200);
    expect((await alias(CONTENT, "b2-alias")).statusCode).toBe(200);
    expect(judge.calls()).toBe(2);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-canon"))).toMatchObject({ kind: "committed" });
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-alias"))).toMatchObject({ kind: "committed" });

    expect((await chat(CONTENT, "b2-action", { action: "把声音压低" })).statusCode).toBe(200);
    expect(judge.calls()).toBe(3);
    expect(autoEvents(await events(f)).filter((event) => event.causedBy === "evt_conv_b2-action")).toHaveLength(1);

    // alias 复用 canonical 同 ID：真实原聊天 replay，不新增判定。
    expect((await alias(CONTENT, "b2-canon")).statusCode).toBe(200);
    expect(judge.calls()).toBe(3);
    expect((await alias("换一句", "b2-canon")).statusCode).toBe(409);
    expect(judge.calls()).toBe(3);
    expect((await alias(CONTENT, "b2-canon", "npc_closed_lin")).statusCode).toBe(409);
    expect(judge.calls()).toBe(3);
    expect((await chat(CONTENT, "b2-canon", { mode: "whisper" })).statusCode).toBe(409);
    expect(judge.calls()).toBe(3);
    expect((await chat(CONTENT, "b2-action", { action: "换一个动作" })).statusCode).toBe(409);
    expect(judge.calls()).toBe(3);

    // 非目标 / 广播 / 私语：服务端不进入 B2。
    expect((await chat(CONTENT, "b2-other", { target: "npc_closed_lin" })).statusCode).toBe(200);
    expect((await chat(CONTENT, "b2-broadcast", { mode: "broadcast", target: undefined })).statusCode).toBe(200);
    expect((await chat(CONTENT, "b2-whisper", { mode: "whisper" })).statusCode).toBe(200);
    expect(judge.calls()).toBe(3);
    expect(autoEvents(await events(f)).filter((event) =>
      ["b2-other", "b2-broadcast", "b2-whisper"].some((id) => event.causedBy === `evt_conv_${id}`))).toHaveLength(0);
  });

  it("Jev 超时保留 pending：同 ID 不再发，新 ID 可再试；随后 NPC 沉默也提交消费记录", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-pending-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const timeout = installJudge("timeout");
    const timedOut = await chat(CONTENT, "b2-timeout");
    expect(timedOut.statusCode).toBe(200);
    expect(timedOut.body).not.toContain("conversation.error");
    expect(timedOut.body).toContain("conversation.committed");
    expect(timeout.calls()).toBe(1);
    const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
    expect(await recorder.inspect(expectation("b2-timeout"))).toMatchObject({ kind: "pending" });
    expect((await chat(CONTENT, "b2-timeout")).statusCode).toBe(409);
    expect(timeout.calls()).toBe(1);

    const ok = installJudge("ok");
    expect((await chat(CONTENT, "b2-timeout-new")).statusCode).toBe(200);
    expect(ok.calls()).toBe(1);
    installReply(true);
    expect((await chat(CONTENT, "b2-silent")).statusCode).toBe(200);
    expect(ok.calls()).toBe(2);
    expect(await recorder.inspect(expectation("b2-silent"))).toMatchObject({ kind: "committed" });
    const silentBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_b2-silent");
    expect(silentBatch.at(-1)!.type).toBe("attr.changed");
    expect((silentBatch.at(-1)!.payload as { key?: string }).key).toBe(AUTO_ATTEMPT_ATTR);
  });

  it("最终 flush 失败后同 ID 完成原批：不重复判定/NPC；并验证 state 不含私有键", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-flush-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const originalFlush = f.deps.store.flush.bind(f.deps.store);
    let failed = false;
    f.deps.store.flush = async (roomId: string) => {
      if (!failed) {
        failed = true;
        throw new Error("injected flush failure");
      }
      return originalFlush(roomId);
    };
    const first = await chat(CONTENT, "b2-flush");
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(judge.calls()).toBe(1);
    const llm = f.llmCalls.length;
    expect(llm).toBeGreaterThan(0);
    const replay = await chat(CONTENT, "b2-flush");
    expect(replay.statusCode).toBe(200);
    expect(judge.calls()).toBe(1);
    expect(f.llmCalls.length).toBe(llm);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-flush"))).toMatchObject({ kind: "committed" });
    const state = await get(f, `${f.path}/state`);
    expect(state.statusCode).toBe(200);
    expect(state.body).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(state.body).not.toContain("b2-flush");
  });

  it("目标 mayCall/canSpeak 拒：零 Jev 零占位无假发言；恢复额度新 ID 成功", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-eligibility-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const budget = hostBudget();
    const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
    for (const method of ["mayCall", "canSpeak"] as const) {
      const spy = method === "mayCall"
        ? vi.spyOn(budget, "mayCall").mockImplementation((_roomId, npcId) =>
          npcId === T3_TARGET_ID ? "call-cap" : "ok")
        : vi.spyOn(budget, "canSpeak").mockImplementation((_roomId, npcId) =>
          npcId === T3_TARGET_ID ? "min-interval" : "ok");
      const id = `b2-deny-${method}`;
      const autoBefore = autoEvents(await events(f)).length;
      const res = await chat(CONTENT, id);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain("conversation.committed");
      expect(judge.calls()).toBe(0);
      expect(autoEvents(await events(f)).length).toBe(autoBefore);
      expect(await recorder.inspect(expectation(id))).toMatchObject({ kind: "none" });
      expect(res.body).not.toContain("我下午只是去还书。");
      spy.mockRestore();
    }
    const recovered = await chat(CONTENT, "b2-eligibility-recovered");
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect(recovered.body).toContain("我下午只是去还书。");
    expect(await recorder.inspect(expectation("b2-eligibility-recovered"))).toMatchObject({ kind: "committed" });
  });

  it("仅旁人 mayCall/canSpeak 拒不影响目标：目标照常判定、占位与发言", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-other-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const budget = hostBudget();
    vi.spyOn(budget, "mayCall").mockImplementation((_roomId, npcId) =>
      npcId === T3_TARGET_ID ? "ok" : "call-cap");
    vi.spyOn(budget, "canSpeak").mockImplementation((_roomId, npcId) =>
      npcId === T3_TARGET_ID ? "ok" : "min-interval");
    const res = await chat(CONTENT, "b2-other-denied");
    expect(res.statusCode, res.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect(res.body).toContain("我下午只是去还书。");
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-other-denied"))).toMatchObject({ kind: "committed" });
  });

  it("interject 进入 listening 后的首轮直问不判定、无占位；下一轮才判定一次", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-listening-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const interjected = await post(f, `${f.path}/conversation`, {
      actorId: f.actorId, clientTurnId: "b2-listening-interject", interject: T3_TARGET_ID,
    });
    expect(interjected.statusCode, interjected.body).toBe(200);
    expect(interjected.body).toContain("listening");
    const first = await chat(CONTENT, "b2-listening-first");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("conversation.committed");
    expect(first.body).toContain("我下午只是去还书。");
    expect(judge.calls()).toBe(0);
    expect(autoEvents(await events(f))).toHaveLength(0);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-listening-first"))).toMatchObject({ kind: "none" });
    const second = await chat(CONTENT, "b2-listening-second");
    expect(second.statusCode, second.body).toBe(200);
    expect(second.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-listening-second"))).toMatchObject({ kind: "committed" });
  });

  it("最终 append 失败后同 ID 恢复：零新判定、零新 LLM 调用", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-final-append-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const cause = "evt_conv_b2-final-append";
    const store = appendableStore();
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy === cause)) {
        failed = true;
        throw new Error("injected final append failure");
      }
      return originalAppend(roomId, envs);
    };
    const first = await chat(CONTENT, "b2-final-append");
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(judge.calls()).toBe(1);
    const llm = f.llmCalls.length;
    expect(llm).toBeGreaterThan(0);
    const replay = await chat(CONTENT, "b2-final-append");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    expect(f.llmCalls.length).toBe(llm);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-final-append"))).toMatchObject({ kind: "committed" });
  });

  it("pending 占位 append 失败：零 Jev、零占位，普通聊天仍提交", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-placeholder-append-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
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
    const res = await chat(CONTENT, "b2-placeholder-append");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(0);
    expect(autoEvents(await events(f)).filter((event) =>
      event.causedBy?.startsWith("evt_auto_attempt_"))).toHaveLength(0);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-placeholder-append"))).toMatchObject({ kind: "none" });
  });

  it("同房并发请求串行提交：两轮都成功并各判定一次", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-concurrent-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const [a, b] = await Promise.all([
      chat(CONTENT, "b2-concurrent-a"),
      chat(CONTENT, "b2-concurrent-b"),
    ]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(a.body).toContain("conversation.committed");
    expect(b.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(2);
    const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
    expect(await recorder.inspect(expectation("b2-concurrent-a"))).toMatchObject({ kind: "committed" });
    expect(await recorder.inspect(expectation("b2-concurrent-b"))).toMatchObject({ kind: "committed" });
  });

  it("展示名占位输入同 ID 回放不误冲突：B2 查重使用实名化后的同一请求", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-placeholder-name-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const state = await f.deps.store.snapshot(f.roomId);
    const target = state.entities[T3_TARGET_ID]!;
    const placeholder = unknownPlaceholders(state, f.deps.appearance).get(target.name);
    expect(placeholder).toBeTruthy();
    const raw = `对${placeholder}说：${CONTENT}`;
    const first = await chat(raw, "b2-placeholder-name");
    expect(first.statusCode, first.body).toBe(200);
    expect(judge.calls()).toBe(1);
    const unmasked = raw.split(placeholder!).join(target.name);
    expect(await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter })
      .inspect(expectation("b2-placeholder-name", unmasked))).toMatchObject({ kind: "committed" });
    const eventsBefore = (await events(f)).length;
    const replay = await chat(raw, "b2-placeholder-name");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(eventsBefore);
  });

  it("正常带快照重启：同 ID 回放零新判定、零新 LLM 调用与写入", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-restart-ok-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    expect((await chat(CONTENT, "b2-restart-ok")).statusCode).toBe(200);
    expect(judge.calls()).toBe(1);
    const roomId = f.roomId;
    const actorId = f.actorId;
    const eventsBefore = (await events(f)).length;
    await f.close();
    f = await boot(dataDir, { roomId, actorId }, { g4B2: true });
    installReply();
    const replayJudge = installJudge();
    const replay = await chat(CONTENT, "b2-restart-ok");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(replayJudge.calls()).toBe(0);
    expect(f.llmCalls.length).toBe(0);
    expect((await events(f)).length).toBe(eventsBefore);
  });

  it("重启且无可证明会话快照：同 ID 409 不重判；默认未启用时 0 判", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-restart-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    expect((await chat(CONTENT, "b2-restart")).statusCode).toBe(200);
    expect(judge.calls()).toBe(1);
    const roomId = f.roomId;
    const actorId = f.actorId;
    await f.close();
    await rm(sessionSnapshotPath(dataDir, roomId), { force: true });
    f = await boot(dataDir, { roomId, actorId }, { g4B2: true });
    const afterRestartJudge = installJudge();
    const replay = await chat(CONTENT, "b2-restart");
    expect(replay.statusCode).toBe(409);
    expect(afterRestartJudge.calls()).toBe(0);

    // pending 重启且无 flush：同 ID 也不再发，新 ID 可继续。
    const pendingJudge = installJudge("timeout");
    expect((await chat(CONTENT, "b2-pending-restart")).statusCode).toBe(200);
    expect(pendingJudge.calls()).toBe(1);
    await f.close();
    await rm(sessionSnapshotPath(dataDir, roomId), { force: true });
    f = await boot(dataDir, { roomId, actorId }, { g4B2: true });
    const pendingAfterRestart = installJudge();
    expect((await chat(CONTENT, "b2-pending-restart")).statusCode).toBe(409);
    expect(pendingAfterRestart.calls()).toBe(0);
    expect((await chat(CONTENT, "b2-pending-restart-new")).statusCode).toBe(200);
    expect(pendingAfterRestart.calls()).toBe(1);

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-off-"));
    f = await boot(dataDir);
    await setupT3(f);
    installReply();
    const off = installJudge();
    expect((await chat(CONTENT, "b2-off")).statusCode).toBe(200);
    expect(off.calls()).toBe(0);
    expect(autoEvents(await events(f)).filter((event) => event.causedBy === "evt_conv_b2-off")).toHaveLength(0);
  });

  it("玩家 A 审核拦截时不写占位、不判定；普通错误消息也不触发 B2", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-audit-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const audit = (f.deps.conversation!.host as unknown as {
      deps: {
        audit: {
          review: () => Promise<unknown>;
          punishPlayer: () => Promise<{ text: string; facts: string[]; ops: unknown[] }>;
        };
      };
    }).deps.audit;
    audit.review = async () => ({ kind: "blocked", verdict: { allow: false, severity: 10 } });
    audit.punishPlayer = async () => ({ text: "blocked", facts: [], ops: [] });
    const blocked = await chat(CONTENT, "b2-audit");
    expect(blocked.statusCode).toBe(200);
    expect(blocked.body).toContain("blocked");
    expect(judge.calls()).toBe(0);
    expect(autoEvents(await events(f)).filter((event) => event.causedBy === "evt_conv_b2-audit")).toHaveLength(0);
  });
});
