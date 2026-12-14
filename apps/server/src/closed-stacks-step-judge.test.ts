/**
 * G5a-1 单元：t1/t2/t3 步骤 profile 的题面、解码、阈值与转移（纯函数）。
 */
import { describe, expect, it } from "vitest";
import {
  allStepJudgeProfiles, decideStep, stepJudgeProfile, type StepJudgeInput,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import { answers, hit, none, supportHit } from "./closed-stacks-g3.2b-c1-fixture.ts";

const T12_ACCEPT = { verdict: { choice: "accept", probabilities: { accept: 0.99 } }, complete: 1 };
const T12_REJECT = { verdict: { choice: "reject", probabilities: { accept: 0.01 } }, complete: 0 };
const T12_INCOMPLETE = { verdict: { choice: "accept", probabilities: { accept: 0.99 } }, complete: 0 };
const T12_UNDECIDED = { verdict: { choice: "accept", probabilities: { accept: 0.55 } }, complete: 1 };

const BASE_INPUT: StepJudgeInput = {
  speakerLabel: "林晓",
  targetLabel: "林静",
  locationLabel: "图书馆",
  evidence: [],
  delivered: [],
  history: [],
  targetId: "npc_closed_lin",
  locationId: "loc_library",
  utterance: "今晚谁值班？",
};

function judgeReturning(value: unknown, calls: { count: number } = { count: 0 }) {
  return {
    async decide(_context: Record<string, unknown>, _questions: Record<string, unknown>) {
      calls.count += 1;
      return { answers: value as Record<string, unknown> };
    },
  };
}

describe("G5a-1 步骤判定 profile", () => {
  it("只启用 t1/t2/t3；t1/t2 为单点 verdict/complete，t3 保持冻结 candidate", () => {
    expect(allStepJudgeProfiles().map((profile) => profile.stepId)).toEqual(["t1", "t2", "t3"]);
    const t1 = stepJudgeProfile("t1")!;
    const t2 = stepJudgeProfile("t2")!;
    const t3 = stepJudgeProfile("t3")!;
    for (const profile of [t1, t2]) {
      expect(Object.keys(profile.questions).sort()).toEqual(["complete", "verdict"]);
      expect(profile.requiredPoints).toEqual(["A"]);
      expect(profile.supportsPartial).toBe(false);
      expect(profile.targetId).toBe("npc_closed_lin");
      expect(profile.locationId).toBe("loc_library");
      expect(profile.speakerLabel).toBe("林晓");
      expect(profile.targetLabel).toBe("林静");
    }
    expect(Object.keys(t3.questions).sort()).toEqual(["A", "B", "X", "support"]);
    expect(t3.requiredPoints).toEqual(["A", "B"]);
    expect(t3.supportsPartial).toBe(true);
    expect(t3.targetId).toBe("npc_closed_ma");
    expect(stepJudgeProfile("t4")).toBeUndefined();
    const t1q = JSON.stringify(t1.questions);
    expect(t1q).toContain("不要求玩家预知死者姓名");
    expect(t1q).toContain("你值班吗");
    expect(t1q).not.toContain("周文英");
    expect(t1q).not.toContain("两把钥匙");
    const t2q = JSON.stringify(t2.questions);
    expect(t2q).toContain("保管归属");
    expect(t2q).toContain("领用");
    expect(t2q).toContain("不要求预知刷卡人");
    expect(t2q).not.toContain("古籍部");
    expect(t2q).not.toContain("17:25");
  });

  it("t1/t2 解码：accept+complete 才 complete；reject 保持原位；incomplete 只澄清；坏包与低置信度不推进", async () => {
    const t1 = stepJudgeProfile("t1")!;
    for (const [value, expected] of [
      [T12_ACCEPT, { result: "complete", points: "", added: ["A"], hitThisRound: "A" }],
      [T12_REJECT, { result: "unchanged", points: "", added: [], hitThisRound: "" }],
      [T12_INCOMPLETE, { result: "clarify", points: "", added: [], hitThisRound: "" }],
      [T12_UNDECIDED, { result: "unchanged", points: "", added: [], hitThisRound: "" }],
      [{ verdict: "accept", complete: 1 }, { result: "complete", points: "", added: ["A"], hitThisRound: "A" }],
    ] as const) {
      const calls = { count: 0 };
      const decided = await decideStep(t1, judgeReturning(value, calls), BASE_INPUT, "");
      expect(decided).toEqual({ ok: true, transition: expected });
      expect(calls.count).toBe(1);
    }
    const calls = { count: 0 };
    expect(await decideStep(t1, judgeReturning({}, calls), BASE_INPUT, "")).toEqual({
      ok: false, code: "invalid_response",
    });
    expect(calls.count).toBe(1);
    expect(await decideStep(t1, judgeReturning({ verdict: { choice: "accept" }, complete: "1" }, calls), BASE_INPUT, ""))
      .toEqual({ ok: false, code: "invalid_response" });
  });

  it("t1/t2 上下文只投影公开输入；t3 复用候选题面", async () => {
    const t1 = stepJudgeProfile("t1")!;
    const captured: Array<{ context: Record<string, unknown>; questions: Record<string, unknown> }> = [];
    const judge = {
      async decide(context: Record<string, unknown>, questions: Record<string, unknown>) {
        captured.push({ context, questions });
        return { answers: T12_ACCEPT };
      },
    };
    const input: StepJudgeInput = {
      ...BASE_INPUT,
      evidence: [{ id: "ev_work_id", name: "周文英的工作证", text: "工作证上写着：周文英，闭架库管理员。" }],
      delivered: [],
      history: [{ round: 1, speaker: "player", text: "你今晚值班吗？", targetId: "npc_closed_lin", locationId: "loc_library" }],
    };
    await decideStep(t1, judge, input, "");
    expect(captured[0]!.context.utterance).toBe("今晚谁值班？");
    expect(captured[0]!.context.speaker).toBe("林晓");
    expect(captured[0]!.context.target).toBe("林静");
    expect(JSON.stringify(captured[0]!.context)).toContain("ev_work_id");
    expect(JSON.stringify(captured[0]!.context)).not.toContain("古籍部");
    expect(JSON.stringify(captured[0]!.questions)).not.toContain("今晚谁值班？");

    const t3 = stepJudgeProfile("t3")!;
    const t3Calls = { count: 0 };
    const decided = await decideStep(
      t3,
      judgeReturning(answers(hit, hit, none, supportHit), t3Calls),
      { ...BASE_INPUT, targetId: "npc_closed_ma", targetLabel: "陈默", locationId: "loc_canteen" },
      "",
    );
    expect(t3Calls.count).toBe(1);
    expect(decided).toMatchObject({ ok: true, transition: { result: "complete", added: ["A", "B"] } });
  });
});
