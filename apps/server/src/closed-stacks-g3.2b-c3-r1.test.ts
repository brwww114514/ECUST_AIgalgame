/**
 * G3.2b-C3-R1：定向复审补丁。只补 C3 的反馈语义、v2 重放、t3 前置资料与缺口用例。
 * 真实 createApp/FileStore/Arbiter；模型仍用受控 StoryJudge，不调真实网络。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, get, events, closeAndRemove, expectation, T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID, decodeVerifyReceiptV2, type T3VerifyFeedback } from "./story-verify-receipt-v2.ts";
import { VERIFY_RECEIPT_ATTR, verifyCauseId, verifyReceiptProposal } from "./story-verify-receipt.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { T3_REPLAY_FACT, t3ResultFacts } from "./story-t3-feedback.ts";
import { closedEvidence } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { proposeAccepted, verifyClosedStacksPreflight } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import { CANDIDATE_QUESTIONS, type CandidateAnswers } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";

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
const UNCHANGED: CandidateAnswers = {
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
const T3_TEXT = "陈默，保卫处说 17:25 刷我卡的是你。你是不是借了我的卡从侧门进去？进去做什么？";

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

function verify(f: Fx, clientTurnId: string, text = T3_TEXT) {
  return post(f, `${f.path}/story/verify`, { step: "t3", target: T3_TARGET_ID, text, clientTurnId })
    .then((res) => ({ statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> }));
}

async function receiptCount(f: Fx): Promise<number> {
  return (await events(f)).filter((event) => {
    const key = (event.payload as { key?: unknown }).key;
    return event.type === "attr.changed" && key === VERIFY_RECEIPT_ATTR;
  }).length;
}

async function lastReceipt(f: Fx): Promise<string | undefined> {
  const all = await events(f);
  return all.filter((event) => {
    const payload = event.payload as { key?: unknown; to?: unknown };
    return event.type === "attr.changed" && payload.key === VERIFY_RECEIPT_ATTR && typeof payload.to === "string";
  }).map((event) => String((event.payload as { to: string }).to)).at(-1);
}

describe("G3.2b-C3-R1 反馈与重放", () => {
  it("partial_a/partial_b 不打包未问方向，conflict 不虚构陈默否认，未知 partial 不默认 A", () => {
    const a = t3ResultFacts("partial", "partial_a")[0]!;
    const b = t3ResultFacts("partial", "partial_b")[0]!;
    const unknown = t3ResultFacts("partial", undefined)[0]!;
    const conflict = t3ResultFacts("conflict", "conflict")[0]!;
    expect(a).toContain("用卡关系");
    expect(a).toContain("进去做什么");
    expect(a).not.toMatch(/侧门|刷卡|进门|陈默/);
    expect(a).toContain("该次没有产生正式证词");
    expect(b).toContain("进去做什么");
    expect(b).toContain("用卡关系");
    expect(b).not.toMatch(/借卡|侧门|刷卡|陈默/);
    expect(b).toContain("该次没有产生正式证词");
    expect(unknown).not.toContain("用卡关系");
    expect(unknown).not.toContain("进去做什么");
    expect(conflict).toBe("这次的说法和现有线索有冲突，请核对借卡双方和刷卡记录。");
    expect(conflict).not.toContain("陈默");
    expect(t3ResultFacts("complete", "complete")).toEqual([]);
    expect(t3ResultFacts("partial", "unknown" as T3VerifyFeedback)[0]).not.toContain("用卡关系");
  });

  it("v2 partial 重放在 t4 仍用原方向的历史语义，不返回 generic 或“尚未取得”", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-replay-partial-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const first = judgeFor(A_HIT);
      f.deps.storyJudge = first.judge;
      expect((await verify(f, "c3r1-partial-a")).json()).toMatchObject({ result: "partial" });
      f.deps.storyJudge = undefined;
      const immediate = await verify(f, "c3r1-partial-a");
      expect(immediate.json()).toMatchObject({ accepted: false, result: "partial", replay: true });
      expect((immediate.json().facts as string[])[0]).toContain("用卡关系");
      const second = judgeFor(B_HIT);
      f.deps.storyJudge = second.judge;
      expect((await verify(f, "c3r1-partial-b")).json()).toMatchObject({ result: "complete" });
      const beforeEvents = (await events(f)).length;
      const beforeMem = f.deps.memory.all(f.roomId).length;
      f.deps.storyJudge = undefined;
      const replay = await verify(f, "c3r1-partial-a");
      expect(replay.json()).toMatchObject({ accepted: false, result: "partial", replay: true });
      const [fact] = replay.json().facts as string[];
      expect(fact).toContain("用卡关系");
      expect(fact).toContain("该次没有产生正式证词");
      expect(fact).not.toContain(T3_REPLAY_FACT);
      expect(fact).not.toContain("尚未取得");
      expect((await events(f)).length).toBe(beforeEvents);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(beforeMem);
    } finally {
      await closeAndRemove(f, dir);
    }
  });

  it("X=reverse/deny 且 prior=B：conflict，保留 B，反馈不虚构陈默发言", async () => {
    for (const [name, x] of [["reverse", "reverse"], ["deny", "deny"]] as const) {
      const dir = await mkdtemp(join(tmpdir(), `galgame-c3r1-${name}-`));
      const f = await boot(dir);
      try {
        await setupT3(f);
        const first = judgeFor(B_HIT);
        f.deps.storyJudge = first.judge;
        expect((await verify(f, `c3r1-${name}-b`)).json()).toMatchObject({ result: "partial" });
        const second = judgeFor({ ...B_HIT, X: { choice: x, probabilities: x === "reverse" ? { none: 0.05, reverse: 0.9, deny: 0.05 } : { none: 0.05, reverse: 0.05, deny: 0.9 } } });
        f.deps.storyJudge = second.judge;
        const r = await verify(f, `c3r1-${name}-conflict`);
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json()).toMatchObject({ accepted: false, result: "conflict" });
        expect((r.json().facts as string[])[0]).not.toContain("陈默");
        expect((r.json().facts as string[])[0]).toContain("现有线索有冲突");
        const state = await f.deps.store.snapshot(f.roomId);
        expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("B");
        const raw = await lastReceipt(f);
        expect(raw).toBeTruthy();
        const decoded = decodeVerifyReceiptV2(raw);
        expect(decoded.ok && decoded.receipt).toMatchObject({ r: "conflict", fb: "conflict" });
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  });

  it("B hit 但 support miss：unchanged，保留原点（空），只写回执", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-support-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const { judge, calls } = judgeFor({ ...B_HIT, support: { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } } });
      f.deps.storyJudge = judge;
      const r = await verify(f, "c3r1-support");
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ accepted: false, result: "unchanged" });
      expect((r.json().facts as string[])[0]).toContain("没有记录新的可核对内容");
      expect(calls).toHaveLength(1);
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
    } finally {
      await closeAndRemove(f, dir);
    }
  });

  it("每个非 complete 结果同 ID 立即及被后续覆盖后重放，仍返回原 result 与安全反馈", async () => {
    const rows = [
      { name: "unchanged", answers: UNCHANGED, expected: "unchanged", next: CLARIFY, nextExpected: "clarify", word: "没有记录新的可核对内容" },
      { name: "clarify", answers: CLARIFY, expected: "clarify", next: CONFLICT, nextExpected: "conflict", word: "还无法判断方向" },
      { name: "conflict", answers: CONFLICT, expected: "conflict", next: UNCHANGED, nextExpected: "unchanged", word: "现有线索有冲突" },
    ] as const;
    for (const row of rows) {
      const dir = await mkdtemp(join(tmpdir(), `galgame-c3r1-${row.name}-replay-`));
      const f = await boot(dir);
      try {
        await setupT3(f);
        const first = judgeFor(row.answers);
        f.deps.storyJudge = first.judge;
        expect((await verify(f, `c3r1-${row.name}-first`)).json()).toMatchObject({ result: row.expected });
        const immediateJudge = judgeFor(A_HIT);
        f.deps.storyJudge = immediateJudge.judge;
        const immediate = await verify(f, `c3r1-${row.name}-first`);
        expect(immediate.json()).toMatchObject({ accepted: false, result: row.expected, replay: true });
        expect((immediate.json().facts as string[])[0]).toContain(row.word);
        expect(immediateJudge.calls).toHaveLength(0);

        const next = judgeFor(row.next);
        f.deps.storyJudge = next.judge;
        expect((await verify(f, `c3r1-${row.name}-next`)).json()).toMatchObject({ result: row.nextExpected });
        const afterEvents = (await events(f)).length;
        const replayJudge = judgeFor(A_HIT);
        f.deps.storyJudge = replayJudge.judge;
        const replay = await verify(f, `c3r1-${row.name}-first`);
        expect(replay.json()).toMatchObject({ accepted: false, result: row.expected, replay: true });
        expect((replay.json().facts as string[])[0]).toContain(row.word);
        expect(replayJudge.calls).toHaveLength(0);
        expect((await events(f)).length).toBe(afterEvents);
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  });

  it("真实旧 v1 accepted 批次落库后同 ID 重放 accepted=true、无 result、零判定", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-v1-accepted-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const state = await f.deps.store.snapshot(f.roomId);
      const player = state.entities[f.actorId]!;
      const target = state.entities[T3_TARGET_ID]!;
      const evidence = T3_TASK.requires.map((id) => {
        const entry = closedEvidence.get(id)!;
        return { id: entry.id, name: entry.name, text: entry.text };
      });
      const exp = expectation(f, "c3r1-v1-accepted", { text: T3_TEXT });
      const seq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
      const v1 = verifyReceiptProposal(exp, { accepted: true });
      const proposals = [...proposeAccepted(player, state, T3_TASK, target, evidence), v1.proposal];
      const applied = await f.deps.arbiter.apply(f.roomId, proposals, {
        v: 1, id: verifyCauseId(f.roomId, seq), roomId: f.roomId, seq: seq + 1,
        ts: Date.now(), actorId: f.actorId, type: "story.verify", payload: { step: "t3", target: T3_TARGET_ID },
      }, { expectedSeq: seq });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const count = (await events(f)).length;
      const replayJudge = judgeFor(A_HIT);
      f.deps.storyJudge = replayJudge.judge;
      const replay = await verify(f, "c3r1-v1-accepted");
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toMatchObject({ accepted: true, replay: true });
      expect(replay.json()).not.toHaveProperty("result");
      expect(replayJudge.calls).toHaveLength(0);
      expect((await events(f)).length).toBe(count);
      expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    } finally {
      await closeAndRemove(f, dir);
    }
  });

  it("t3 前置不生成旧题专用 knownEvidence/background", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-preflight-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const state = await f.deps.store.snapshot(f.roomId);
      const pre = verifyClosedStacksPreflight(state, state.entities[f.actorId]!, {
        step: "t3", target: T3_TARGET_ID, text: T3_TEXT,
      });
      expect(pre.ok).toBe(true);
      if (pre.ok) {
        expect("knownEvidence" in pre.preflight).toBe(false);
        expect("background" in pre.preflight).toBe(false);
      }
    } finally {
      await closeAndRemove(f, dir);
    }
  });
});

describe("G3.2b-C3-R1 桥接缺口", () => {
  it("B→A 跨重启合齐，重启后 complete，旧 partial 仍按历史语义重放", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-ba-restart-"));
    let f = await boot(dir);
    try {
      await setupT3(f);
      const first = judgeFor(B_HIT);
      f.deps.storyJudge = first.judge;
      expect((await verify(f, "c3r1-ba-b")).json()).toMatchObject({ result: "partial" });
      const reuse = { roomId: f.roomId, actorId: f.actorId };
      await f.app.close();
      f = await boot(dir, reuse);
      f.deps.storyJudge = judgeFor(A_HIT).judge;
      expect((await verify(f, "c3r1-ba-a")).json()).toMatchObject({ accepted: true, result: "complete" });
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
      f.deps.storyJudge = undefined;
      const replay = await verify(f, "c3r1-ba-b");
      expect(replay.json()).toMatchObject({ accepted: false, result: "partial", replay: true });
      expect((replay.json().facts as string[])[0]).toContain("进去做什么");
    } finally {
      await closeAndRemove(f, dir);
    }
  });

  it("complete 提交后模拟响应丢失重启：同 ID 只给已提交提示、零事件/零记忆/零判定", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-complete-restart-"));
    let f = await boot(dir);
    try {
      await setupT3(f);
      f.deps.storyJudge = judgeFor({ ...A_HIT, B: B_HIT.B }).judge;
      // 两个方向都命中，直接 complete；不读取响应，模拟提交后客户端丢包。
      await verify(f, "c3r1-loss");
      const count = (await events(f)).length;
      const mem = f.deps.memory.all(f.roomId).length;
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
      const reuse = { roomId: f.roomId, actorId: f.actorId };
      await f.app.close();
      f = await boot(dir, reuse);
      f.deps.storyJudge = undefined;
      const replay = await verify(f, "c3r1-loss");
      expect(replay.json()).toMatchObject({ accepted: true, result: "complete", replay: true });
      expect(replay.json().facts).toEqual([T3_REPLAY_FACT]);
      expect((await events(f)).length).toBe(count);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(mem);
    } finally {
      await closeAndRemove(f, dir);
    }
  });
});

function installConversationModel(f: Fx): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? T3_TARGET_ID);
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: "addressed", speaker: actor, target: "林晓", content: "我下午只是去还书。" } });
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

describe("G3.2b-C3-R1 真实 conversation 桥接", () => {
  it("问卡原话 partial 后紧接追问：wire latest 是问卡，utterance 是追问，earlier 空", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-conv-hit-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      installConversationModel(f);
      await chat(f, T3_TEXT, "c3r1-conv-card");
      const first = judgeFor(A_HIT);
      f.deps.storyJudge = first.judge;
      expect((await verify(f, "c3r1-conv-verify", T3_TEXT)).json()).toMatchObject({ result: "partial" });
      const second = judgeFor(B_HIT);
      f.deps.storyJudge = second.judge;
      const follow = "那你进去做什么？";
      expect((await verify(f, "c3r1-conv-follow", follow)).json()).toMatchObject({ accepted: true, result: "complete" });
      const state = second.calls[0]!.state;
      expect(JSON.stringify(state.latest)).toContain(T3_TEXT);
      expect(JSON.stringify(state.latest)).not.toContain("先去吃饭");
      expect(state.utterance).toBe(follow);
      expect(state.earlier).toEqual([]);
      expect(Object.keys(second.calls[0]!.questions).sort()).toEqual(["A", "B", "X", "support"]);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 90_000);

  it("问卡 partial 后插吃饭：wire latest 只到吃饭，旧问卡不被当成当前前文", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-conv-food-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      installConversationModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "c3r1-conv-food-card");
      f.deps.storyJudge = judgeFor(A_HIT).judge;
      expect((await verify(f, "c3r1-conv-food-first", "你下午是不是用我的卡进了侧门？")).json()).toMatchObject({ result: "partial" });
      await chat(f, "先去吃饭吧。", "c3r1-conv-food");
      const second = judgeFor(B_HIT);
      f.deps.storyJudge = second.judge;
      expect((await verify(f, "c3r1-conv-food-follow", "那你进去做什么？")).json()).toMatchObject({ accepted: true, result: "complete" });
      const state = second.calls[0]!.state;
      expect(JSON.stringify(state.latest)).toContain("先去吃饭");
      expect(JSON.stringify(state.latest)).not.toContain("你下午是不是用我的卡");
      expect(state.utterance).toBe("那你进去做什么？");
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 90_000);

  it("纯 verify 无前文：wire latest 为空/缺省，不当成 conversation 命中", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c3r1-conv-empty-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const judge = judgeFor(B_HIT);
      f.deps.storyJudge = judge.judge;
      expect((await verify(f, "c3r1-conv-empty", "那你进去做什么？")).json()).toMatchObject({ result: "partial" });
      const state = judge.calls[0]!.state;
      expect(state.latest === undefined || state.latest === null || JSON.stringify(state.latest) === "{}").toBe(true);
      expect(state.utterance).toBe("那你进去做什么？");
      expect(state.earlier).toEqual([]);
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 90_000);
});
