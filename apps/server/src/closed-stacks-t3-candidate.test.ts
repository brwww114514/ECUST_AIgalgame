/**
 * G3.1d 候选丙测试：请求摘要、严格解码、转移语义与单次 judge。
 * 不接生产、零真实请求；坏包/超时/不可用分开由替身断言。
 */
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_CALIBRATION, CANDIDATE_QUESTIONS, CANDIDATE_SUPPORT_QUESTION,
  buildCandidateRequest, decideCandidate, decodeCandidateAnswers, transitionCandidate,
  type CandidateAnswers, type CandidateJudge, type CandidatePoint, type CandidatePrior,
} from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import { T3_QUESTIONS } from "../../../content/story/closed-stacks/closed-stacks-t3.ts";
import type { V4Answer, V4ContextInput } from "../../../content/story/closed-stacks/closed-stacks-t3-v4.ts";

const SPEAKER = "林晓";
const TARGET = "陈默";
const AB_OPTIONS = ["hit", "miss"];
const X_OPTIONS = ["reverse", "deny", "none"];

function answer(choice: string, p: number, options: string[]): V4Answer {
  const rest = Math.round(((1 - p) / (options.length - 1)) * 100) / 100;
  const probs: Record<string, number> = {};
  let left = 1;
  for (const o of options) if (o !== choice) { probs[o] = rest; left = Math.round((left - rest) * 100) / 100; }
  probs[choice] = Math.round(left * 100) / 100;
  return { choice, probabilities: probs };
}
const hit = (p = 0.92) => answer("hit", p, AB_OPTIONS);
const miss = (p = 0.92) => answer("miss", p, AB_OPTIONS);
const Xa = (choice: string, p = 0.92) => answer(choice, p, X_OPTIONS);
const answers = (a: V4Answer, b: V4Answer, x: V4Answer, support: V4Answer): CandidateAnswers => ({ A: a, B: b, X: x, support });
const ctx = (over: Partial<V4ContextInput> = {}): V4ContextInput => ({
  speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "你借我的卡了吧？",
  targetId: "npc_closed_ma", locationId: "loc_canteen",
  history: [{ round: 1, speaker: "player", text: "你借我的卡了吧？", targetId: "npc_closed_ma", locationId: "loc_canteen" }],
  ...over,
});

describe("候选丙请求", () => {
  it("题名/顺序固定 A,B,X,support，A/B 复用 v3.1 原对象、X 复用 v4、support 原样", () => {
    expect(Object.keys(CANDIDATE_QUESTIONS)).toEqual(["A", "B", "X", "support"]);
    expect(CANDIDATE_QUESTIONS.A).toBe(T3_QUESTIONS.a);
    expect(CANDIDATE_QUESTIONS.B).toBe(T3_QUESTIONS.b);
    expect(CANDIDATE_QUESTIONS.support).toBe(CANDIDATE_SUPPORT_QUESTION);
    expect(CANDIDATE_CALIBRATION).toEqual({ pointThreshold: 0.7, xThreshold: 0.5 });
  });
  it("state 由 buildV4Context 生成，称呼由调用方提供，原话最后且一次", () => {
    const req = buildCandidateRequest(ctx());
    expect(req.state.speaker).toBe(SPEAKER);
    expect(req.state.target).toBe(TARGET);
    expect(req.state.utterance).toBe("你借我的卡了吧？");
    expect(JSON.stringify(req.state)).toContain(SPEAKER);
  });
  it("同一可见历史与句子的请求与 prior 无关，完全一致", () => {
    const a = buildCandidateRequest(ctx());
    const b = buildCandidateRequest(ctx());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe("候选丙严格解码", () => {
  const valid = answers(hit(), miss(), Xa("none"), hit());
  it("合法四题通过", () => {
    expect(decodeCandidateAnswers(valid)).toMatchObject({ ok: true });
  });
  it("坏包/缺键/多键/坏枚举/分布/最大项/confidence 全部 invalid_response", () => {
    const cases: unknown[] = [
      null, [], "x",
      { A: valid.A, B: valid.B, X: valid.X },
      { ...valid, C: valid.A },
      { ...valid, A: { ...valid.A, choice: "self" } },
      { ...valid, A: { ...valid.A, probabilities: { hit: 0.9 } } },
      { ...valid, A: { ...valid.A, probabilities: { hit: NaN, miss: 0.1 } } },
      { ...valid, A: { ...valid.A, probabilities: { hit: 0.9, miss: 0.2 } } },
      { ...valid, A: { type: "free", choice: "hit", probabilities: { hit: 1, miss: 0 } } },
      { ...valid, A: { ...valid.A, confidence: 2 } },
    ];
    for (const raw of cases) expect(decodeCandidateAnswers(raw).ok, JSON.stringify(raw)).toBe(false);
  });
});

describe("候选丙转移语义", () => {
  it("A hit 独立成立；support 不影响 A", () => {
    expect(transitionCandidate("", answers(hit(), miss(), Xa("none"), miss()))).toMatchObject({
      result: "partial", points: "A", added: ["A"], hitThisRound: "A",
    });
  });
  it("B 必须与 support 同为 hit", () => {
    expect(transitionCandidate("", answers(miss(), hit(), Xa("none"), hit()))).toMatchObject({
      result: "partial", points: "B", added: ["B"],
    });
    expect(transitionCandidate("", answers(miss(), hit(), Xa("none"), miss()))).toMatchObject({
      result: "unchanged", points: "", added: [],
    });
    expect(transitionCandidate("", answers(miss(), hit(), Xa("none"), answer("hit", 0.45, AB_OPTIONS)))).toMatchObject({
      result: "clarify", points: "", added: [],
    });
  });
  it("A hit + B hit 但 support miss 只收 A", () => {
    expect(transitionCandidate("", answers(hit(), hit(), Xa("none"), miss()))).toMatchObject({
      result: "partial", points: "A", added: ["A"],
    });
  });
  it("X 全局优先：reverse/deny 冲突，未决澄清，旧点保留", () => {
    expect(transitionCandidate("A", answers(hit(), hit(), Xa("reverse"), hit()))).toMatchObject({
      result: "conflict", points: "A", added: [],
    });
    expect(transitionCandidate("B", answers(hit(), hit(), Xa("deny"), hit()))).toMatchObject({
      result: "conflict", points: "B", added: [],
    });
    expect(transitionCandidate("A", answers(hit(), miss(), answer("none", 0.45, X_OPTIONS), hit()))).toMatchObject({
      result: "clarify", points: "A", added: [],
    });
  });
  it("合齐清空、重复点不增长、澄清保留旧点", () => {
    expect(transitionCandidate("A", answers(miss(), hit(), Xa("none"), hit()))).toMatchObject({
      result: "complete", points: "", added: ["B"], hitThisRound: "B",
    });
    expect(transitionCandidate("A", answers(hit(), miss(), Xa("none"), hit()))).toMatchObject({
      result: "unchanged", points: "A", added: [],
    });
    expect(transitionCandidate("B", answers(hit(), miss(), Xa("none"), hit()))).toMatchObject({
      result: "complete", points: "", added: ["A"],
    });
  });
  it("原始分布与新增/nextPoints 分开返回", () => {
    const a = hit();
    const tr = transitionCandidate("", answers(a, miss(), Xa("none"), miss()));
    expect(tr.distributions.A).toBe(a);
    expect(tr.added).toEqual(["A"]);
    expect(tr.points).toBe("A");
  });
});

describe("候选丙单次 judge", () => {
  type Raw = Record<string, unknown>;
  const valid = answers(hit(), miss(), Xa("none"), hit());
  const judgeOf = (raw: unknown, mode: "ok" | "schema" | "timeout" | "boom" = "ok") => {
    let calls = 0;
    const judge: CandidateJudge = {
      async decide() {
        calls += 1;
        if (mode === "schema") throw Object.assign(new Error("bad"), { kind: "schema" });
        if (mode === "timeout") throw Object.assign(new Error("t"), { kind: "timeout" });
        if (mode === "boom") throw new Error("down");
        return raw;
      },
    };
    return { judge, calls: () => calls };
  };
  it("合法响应只调用一次并返回请求与答案", async () => {
    const { judge, calls } = judgeOf(valid as unknown as Raw);
    const out = await decideCandidate(judge, ctx());
    expect(out.ok).toBe(true);
    expect(calls()).toBe(1);
    if (out.ok) expect(JSON.stringify(out.request.state)).toContain(SPEAKER);
  });
  it("schema/坏包归 invalid_response，超时归 timeout，传输异常归 unavailable", async () => {
    expect((await decideCandidate(judgeOf({}, "schema").judge, ctx())).ok).toBe(false);
    expect(await decideCandidate(judgeOf({ A: 1 }, "ok").judge, ctx())).toEqual({ ok: false, code: "invalid_response" });
    expect(await decideCandidate(judgeOf(null, "timeout").judge, ctx())).toEqual({ ok: false, code: "timeout" });
    expect(await decideCandidate(judgeOf(null, "boom").judge, ctx())).toEqual({ ok: false, code: "unavailable" });
  });
  it("decode 失败不重试", async () => {
    const { judge, calls } = judgeOf({ A: valid.A });
    expect(await decideCandidate(judge, ctx())).toEqual({ ok: false, code: "invalid_response" });
    expect(calls()).toBe(1);
  });
});
