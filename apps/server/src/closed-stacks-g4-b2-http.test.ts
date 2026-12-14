import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, get, hit, miss, none, post, setupT3, supportHit, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { AutoAttemptRecorder, type AutoAttemptExpectation } from "./story-t3-auto-attempt.ts";
import { AUTO_ATTEMPT_ATTR } from "./story-t3-auto-attempt.identity.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";

const CONTENT = "你下午是不是去还书了？";
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

function installReply(silent = false): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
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
