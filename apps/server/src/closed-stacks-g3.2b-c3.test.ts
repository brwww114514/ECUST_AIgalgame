/**
 * G3.2b-C3：t3 唯一 /story/verify 入口接入候选判定、桥接与原子批次。
 * 真实 createApp/registerRoutes/FileStore/Arbiter；模型调用用受控 StoryJudge，
 * 另有一条真实 OpenRouterDecisionsClient + 虚拟 key/fetch 拦截的 wire 验收。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  boot, setupT3, post, get, events, closeAndRemove, expectation, T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID, decodeVerifyReceiptV2 } from "./story-verify-receipt-v2.ts";
import { VERIFY_RECEIPT_ATTR, verifyCauseId, verifyReceiptProposal } from "./story-verify-receipt.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { CANDIDATE_QUESTIONS, type CandidateAnswers } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import { OpenRouterDecisionsClient } from "./jev-client.ts";

const A_HIT: CandidateAnswers = {
  A: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
  B: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } },
  X: { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } },
  support: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
};
const B_HIT: CandidateAnswers = {
  A: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } },
  B: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
  X: { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } },
  support: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
};
const A_UNCHANGED: CandidateAnswers = {
  A: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } },
  B: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } },
  X: { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } },
  support: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } },
};
const CLARIFY: CandidateAnswers = {
  A: { choice: "hit", probabilities: { hit: 0.55, miss: 0.45 } },
  B: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } },
  X: { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } },
  support: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
};
const CONFLICT: CandidateAnswers = {
  A: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
  B: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
  X: { choice: "deny", probabilities: { none: 0.05, reverse: 0.05, deny: 0.9 } },
  support: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
};

function judgeFor(answers: CandidateAnswers) {
  const calls: Array<{ state: Record<string, unknown>; questions: Record<string, unknown> }> = [];
  return {
    calls,
    judge: {
      decide: async (state: Record<string, unknown>, questions: Record<string, unknown>) => {
        calls.push({ state, questions });
        return { answers };
      },
    },
  };
}

const T3_TEXT = "陈默，保卫处说 17:25 刷我卡的是你。你是不是借了我的卡从侧门进去？进去做什么？";
const payload = (clientTurnId: string, text = T3_TEXT) => ({
  step: "t3", target: T3_TARGET_ID, text, clientTurnId,
});

async function verify(f: Fx, clientTurnId: string, text = T3_TEXT) {
  const res = await post(f, `${f.path}/story/verify`, payload(clientTurnId, text));
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}

async function receiptCount(f: Fx): Promise<number> {
  return (await events(f)).filter((event) => {
    const key = (event.payload as { key?: unknown }).key;
    return event.type === "attr.changed" && key === VERIFY_RECEIPT_ATTR;
  }).length;
}

function installConversationModel(f: Fx): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? T3_TARGET_ID);
    const content = actor === T3_TARGET_ID ? "我下午只是去还书。" : "收到。";
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: "addressed", speaker: actor, target: "林晓", content } });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

async function chat(f: Fx, content: string, id: string): Promise<void> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId: id,
    utterance: { id: `utt_${id}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
  expect(res.statusCode, res.body).toBe(200);
}

describe("G3.2b-C3 t3 路由", () => {
  it("partial A：只写点+末条 v2 回执，不推进/不发奖；响应只有安全反馈；一次 Jev", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-partial-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const { calls, judge } = judgeFor(A_HIT);
      f.deps.storyJudge = judge;
      const beforeMem = f.deps.memory.all(f.roomId).length;
      const r = await verify(f, "c3-partial");
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ accepted: false, result: "partial" });
      expect(JSON.stringify(r.json().facts)).not.toMatch(/A|B|points|score|复本/);
      expect(calls).toHaveLength(1);
      expect(Object.keys(calls[0]!.state).sort()).toEqual(["cut", "earlier", "latest", "speaker", "target", "utterance"]);
      expect(calls[0]!.state.utterance).toBe(T3_TEXT);
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(beforeMem);
      const all = await events(f);
      const raw = all.map((event) => (event.payload as { key?: string; to?: string }).key === VERIFY_RECEIPT_ATTR
        ? (event.payload as { to: string }).to
        : undefined).filter(Boolean).at(-1)!;
      const decoded = decodeVerifyReceiptV2(raw);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(decoded.receipt).toMatchObject({ v: 2, r: "partial", fb: "partial_a" });
      const stateRes = await get(f, `${f.path}/state`);
      expect(stateRes.body).not.toContain(T3_POINTS_ATTR);
      expect(stateRes.body).not.toContain(VERIFY_RECEIPT_ATTR);
      const eventRes = await get(f, `${f.path}/events?fromSeq=0`);
      expect(eventRes.statusCode, eventRes.body).toBe(200);
      expect(eventRes.body).not.toContain(T3_POINTS_ATTR);
      expect(eventRes.body).not.toContain(VERIFY_RECEIPT_ATTR);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("complete：一次 apply 写 point 清空、step t4、证据/证词/两条记忆；facts 保留 gateReply 与正式证词", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-complete-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const beforeMem = f.deps.memory.all(f.roomId).length;
      const { calls, judge } = judgeFor({
        A: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
        B: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
        X: { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } },
        support: { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } },
      });
      f.deps.storyJudge = judge;
      const r = await verify(f, "c3-complete");
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ accepted: true, result: "complete" });
      expect(calls).toHaveLength(1);
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence)).toContain("ev_chen_statement");
      expect(String(state.entities["npc_closed_ma"]!.attrs.story_known_evidence)).toContain("ev_card_record");
      expect(String(state.entities["npc_closed_ma"]!.attrs.story_testimony)).toContain("ts_ma_card");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(beforeMem + 2);
      expect(r.json().facts).toEqual(expect.arrayContaining([T3_TASK.gateReply, T3_TASK.testimony!.text]));
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("A→B 合齐、v2 同 ID 重放零判定、改原文/新 ID 在 t4 前置拒绝", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-ab-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const first = judgeFor(A_HIT);
      f.deps.storyJudge = first.judge;
      expect((await verify(f, "c3-ab-a")).json()).toMatchObject({ result: "partial" });
      const second = judgeFor(B_HIT);
      f.deps.storyJudge = second.judge;
      expect((await verify(f, "c3-ab-b")).json()).toMatchObject({ accepted: true, result: "complete" });
      const afterAb = await f.deps.store.snapshot(f.roomId);
      expect(afterAb.entities[f.actorId]!.attrs.story_step).toBe("t4");
      expect(afterAb.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      expect(first.calls).toHaveLength(1);
      expect(second.calls).toHaveLength(1);
      const replayJudge = judgeFor(A_HIT);
      f.deps.storyJudge = replayJudge.judge;
      const replay = await verify(f, "c3-ab-b");
      expect(replay.json()).toMatchObject({ accepted: true, result: "complete", replay: true });
      expect(replayJudge.calls).toHaveLength(0);
      const changed = await verify(f, "c3-ab-b", `${T3_TEXT}改`);
      expect(changed.statusCode, changed.body).toBe(409);
      expect(replayJudge.calls).toHaveLength(0);
      const newId = await verify(f, "c3-ab-new");
      expect(newId.statusCode, newId.body).toBe(409);
      expect(replayJudge.calls).toHaveLength(0);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("unchanged/clarify/conflict 只写回执并保留旧点；无点时也不推进", async () => {
    for (const [name, answers, expected, prior] of [
      ["unchanged", A_UNCHANGED, "unchanged", ""],
      ["clarify", CLARIFY, "clarify", ""],
      ["conflict", CONFLICT, "conflict", ""],
    ] as const) {
      const dir = await mkdtemp(join(tmpdir(), `galgame-c3-${name}-`));
      const f = await boot(dir);
      try {
        await setupT3(f);
        const { calls, judge } = judgeFor(answers);
        f.deps.storyJudge = judge;
        const r = await verify(f, `c3-${name}`);
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json()).toMatchObject({ accepted: false, result: expected });
        expect(calls).toHaveLength(1);
        const state = await f.deps.store.snapshot(f.roomId);
        expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
        expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe(prior);
        expect(JSON.stringify(r.json().facts)).not.toMatch(/A|B|points|score|复本/);
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  }, 90_000);

  it("坏 points、前置失败、服务超时/不可用/坏包都不写回执且不落成拒绝", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-errors-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const bad = await f.deps.arbiter.apply(f.roomId, [{
        op: "attr.set", args: { entityId: f.actorId, key: T3_POINTS_ATTR, value: "AB" }, by: "story.verify", reason: "bad",
      }], {
        v: 1, id: `bad_points_${f.roomId}`, roomId: f.roomId, seq: (await f.deps.store.events(f.roomId, 0)).length + 1,
        ts: Date.now(), actorId: f.actorId, type: "story.verify", payload: { step: "t3", target: T3_TARGET_ID },
      });
      expect(bad.ok, JSON.stringify(bad)).toBe(true);
      const before = await receiptCount(f);
      const noJudge = await verify(f, "c3-errors-1");
      expect(noJudge.statusCode, noJudge.body).toBe(409);
      expect(noJudge.json().message).toContain("t3 私有进度");
      expect(await receiptCount(f)).toBe(before);
      f.deps.storyJudge = { decide: async () => { throw Object.assign(new Error("t"), { kind: "timeout" }); } };
      // points 坏了仍应先 409，不调用 judge。
      expect((await verify(f, "c3-errors-2")).statusCode).toBe(409);
      expect(await receiptCount(f)).toBe(before);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("技术失败不写回执：timeout=504、unavailable=503、invalid=409；保存原状态", async () => {
    for (const [kind, status, code] of [
      ["timeout", 504, "E_JEV_TIMEOUT"],
      ["unavailable", 503, "E_JEV_UNAVAILABLE"],
      ["bad", 409, "E_JEV_FORMAT"],
    ] as const) {
      const dir = await mkdtemp(join(tmpdir(), `galgame-c3-fail-${kind}-`));
      const f = await boot(dir);
      try {
        await setupT3(f);
        const before = await receiptCount(f);
        f.deps.storyJudge = {
          decide: async () => {
            if (kind === "bad") return { answers: {} };
            throw Object.assign(new Error(kind), { kind });
          },
        };
        const r = await verify(f, `c3-fail-${kind}`);
        expect(r.statusCode, r.body).toBe(status);
        expect(r.json().code).toBe(code);
        expect(await receiptCount(f)).toBe(before);
        const state = await f.deps.store.snapshot(f.roomId);
        expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
        expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  }, 90_000);

  it("v1 旧 t3 回执同 ID 重放仍走旧 accepted 语义，不返回 result，不调用 Jev", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-v1-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const exp = expectation(f, "c3-v1", { text: T3_TEXT });
      const seq = (await f.deps.store.events(f.roomId, 0)).length;
      const v1 = verifyReceiptProposal(exp, { accepted: false, feedback: "rejected" });
      const applied = await f.deps.arbiter.apply(f.roomId, [v1.proposal], {
        v: 1, id: verifyCauseId(f.roomId, seq, 1_800_000_000_000 + seq), roomId: f.roomId,
        seq: seq + 1, ts: 1_800_000_000_000 + seq, actorId: f.actorId, type: "story.verify",
        payload: { step: "t3", target: T3_TARGET_ID },
      }, { expectedSeq: seq });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const replayJudge = judgeFor(A_HIT);
      f.deps.storyJudge = replayJudge.judge;
      const r = await verify(f, "c3-v1");
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ accepted: false, replay: true });
      expect(r.json()).not.toHaveProperty("result");
      expect(replayJudge.calls).toHaveLength(0);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("真实 OpenRouterDecisionsClient + 虚拟 key/fetch：wire 只含四题六键，调用一次且落库", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-wire-"));
    const keyDir = await mkdtemp(join(tmpdir(), "galgame-c3-key-"));
    const saved = process.env.OPENROUTER_API_KEY;
    const f = await boot(dir);
    try {
      await setupT3(f);
      delete process.env.OPENROUTER_API_KEY;
      const keyFile = join(keyDir, "api_key");
      await writeFile(keyFile, "sk-c3-virtual-only\n");
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ answers: A_HIT, model: "fake" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      f.deps.storyJudge = new OpenRouterDecisionsClient({ fetchImpl: fakeFetch, keyFile });
      const r = await verify(f, "c3-wire");
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ result: "partial", accepted: false });
      expect(calls).toHaveLength(1);
      expect(Object.keys(calls[0]!.body).sort()).toEqual(["model", "questions", "state"]);
      const state = calls[0]!.body.state as Record<string, unknown>;
      expect(Object.keys(state).sort()).toEqual(["cut", "earlier", "latest", "speaker", "target", "utterance"]);
      expect(state.utterance).toBe(T3_TEXT);
      expect(calls[0]!.body.questions).toEqual(CANDIDATE_QUESTIONS);
      const wire = JSON.stringify(calls[0]!.body);
      for (const forbidden of ["story_t3_points", "story_verify_receipt", "story.verify.v1", "evt_conv_", "barrier", "feedback", "prior", "memoryId", "npc_closed_jin", "老赵"]) {
        expect(wire).not.toContain(forbidden);
      }
      expect(wire.split(T3_TEXT).length - 1).toBe(1);
      expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
      await rm(keyDir, { recursive: true, force: true });
      await closeAndRemove(f, dir);
    }
  }, 90_000);

  it("无 judge / 错误目标 / 房间锁被占用都不调用判定，也不写回执", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-before-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const before = await receiptCount(f);
      f.deps.storyJudge = undefined;
      const noJudge = await verify(f, "c3-no-judge");
      expect(noJudge.statusCode, noJudge.body).toBe(503);
      expect(noJudge.json().code).toBe("E_JEV_UNAVAILABLE");
      expect(await receiptCount(f)).toBe(before);

      const wrongTarget = await post(f, `${f.path}/story/verify`, {
        step: "t3", target: "npc_closed_jin", text: T3_TEXT, clientTurnId: "c3-wrong-target",
      });
      expect(wrongTarget.statusCode, wrongTarget.body).toBe(409);
      expect(await receiptCount(f)).toBe(before);

      let calls = 0;
      f.deps.storyJudge = { decide: async () => { calls += 1; return { answers: A_HIT }; } };
      const leave = f.deps.roomActivity!.tryAcquire(f.roomId)!;
      try {
        const busy = await verify(f, "c3-busy");
        expect(busy.statusCode, busy.body).toBe(409);
        expect(busy.json().code).toBe("E_TURN_BUSY");
      } finally {
        leave();
      }
      expect(calls).toBe(0);
      expect(await receiptCount(f)).toBe(before);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("T20/T24：C3 与 C2b 共用最近一轮；吃饭后的同句不被旧问卡替代", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-t20-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      installConversationModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "c3-t20-card");
      const first = judgeFor(A_HIT);
      f.deps.storyJudge = first.judge;
      expect((await verify(f, "c3-t20-verify", "那你进去做什么？")).statusCode).toBe(200);
      expect(first.calls).toHaveLength(1);
      const state1 = first.calls[0]!.state;
      expect(JSON.stringify(state1.latest)).toContain("你下午是不是用我的卡进了侧门");
      expect(state1.earlier).toEqual([]);

      await chat(f, "先去吃饭吧。", "c3-t24-food");
      const second = judgeFor(A_HIT);
      f.deps.storyJudge = second.judge;
      expect((await verify(f, "c3-t24-verify", "那你进去做什么？")).statusCode).toBe(200);
      expect(second.calls).toHaveLength(1);
      const state2 = second.calls[0]!.state;
      expect(JSON.stringify(state2.latest)).toContain("先去吃饭吧");
      expect(JSON.stringify(state2.latest)).not.toContain("你下午是不是用我的卡");
      expect(state2.earlier).toEqual([]);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 90_000);

  it("重启后同 ID v2 重放仍返回原 result、零 Jev、零新事件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-restart-"));
    let f = await boot(dir);
    try {
      await setupT3(f);
      const first = judgeFor(A_HIT);
      f.deps.storyJudge = first.judge;
      const r = await verify(f, "c3-restart");
      expect(r.json()).toMatchObject({ result: "partial" });
      const count = (await events(f)).length;
      const reuse = { roomId: f.roomId, actorId: f.actorId };
      await f.app.close();
      f.deps.storyJudge = undefined;
      f = await boot(dir, reuse);
      const replayJudge = judgeFor(A_HIT);
      f.deps.storyJudge = replayJudge.judge;
      const replay = await verify(f, "c3-restart");
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toMatchObject({ result: "partial", accepted: false, replay: true });
      expect(replayJudge.calls).toHaveLength(0);
      expect((await events(f)).length).toBe(count);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 90_000);

  it("Arbiter.apply 失败不落半截、无回执，可修复后重试", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-storefail-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const { judge } = judgeFor(A_HIT);
      f.deps.storyJudge = judge;
      const before = await receiptCount(f);
      const spy = vi.spyOn(f.deps.arbiter, "apply").mockResolvedValueOnce({
        ok: false, error: { code: "E_STORE_FAULT", message: "injected" },
        rejected: [], events: [], mode: "atomic", seq: 0,
        stateAfter: await f.deps.store.snapshot(f.roomId), applied: [],
      } as never);
      const failed = await verify(f, "c3-storefail");
      expect(failed.statusCode, failed.body).toBe(503);
      expect(await receiptCount(f)).toBe(before);
      expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs.story_step).toBe("t3");
      spy.mockRestore();
      const retry = await verify(f, "c3-storefail-retry");
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject({ result: "partial" });
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 90_000);

  it("同房并发不同 clientTurnId：房间锁只放行一个，另一个 E_TURN_BUSY，判定不重复", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3-concurrent-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const beforeReceipts = await receiptCount(f);
      let calls = 0;
      f.deps.storyJudge = {
        decide: async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { answers: A_HIT };
        },
      };
      const [a, b] = await Promise.all([verify(f, "c3-conc-a"), verify(f, "c3-conc-b")]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
      expect(calls).toBe(1);
      expect(await receiptCount(f)).toBe(beforeReceipts + 1);
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);
});
