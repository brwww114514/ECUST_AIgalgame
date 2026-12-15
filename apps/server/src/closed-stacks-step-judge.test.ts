/**
 * G5a-1 单元：t1/t2/t3 步骤 profile 的题面、解码、阈值与转移（纯函数）。
 */
import { describe, expect, it } from "vitest";
import {
  allStepJudgeProfiles, decideStep, stepJudgeProfile, type StepJudgeInput,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import { answers, hit, none, supportHit } from "./closed-stacks-g3.2b-c1-fixture.ts";

const T12_ACCEPT = {
  verdict: { type: "choice", choice: "accept", probabilities: { accept: 0.99, reject: 0.01 }, confidence: 0.9 },
  complete: { type: "noul", noul: 0.99 },
};
const T12_ACCEPT_NO_META = { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: 1 } };
const T12_REJECT = {
  verdict: { type: "choice", choice: "reject", probabilities: { accept: 0.01, reject: 0.99 } },
  complete: { type: "noul", noul: 0 },
};
const T12_INCOMPLETE = {
  verdict: { type: "choice", choice: "accept", probabilities: { accept: 0.99, reject: 0.01 } },
  complete: { type: "noul", noul: 0 },
};
const T12_UNDECIDED = {
  verdict: { type: "choice", choice: "accept", probabilities: { accept: 0.55, reject: 0.45 } },
  complete: { type: "noul", noul: 1 },
};
const T12_TIE = {
  verdict: { type: "choice", choice: "accept", probabilities: { accept: 0.5, reject: 0.5 } },
  complete: { type: "noul", noul: 1 },
};
const BAD_T12_PACKS: Array<[string, unknown]> = [
  ["审查复现 1：概率非数字", { verdict: { choice: "accept", probabilities: { accept: "bad", reject: 1 } }, complete: { noul: 1 } }],
  ["审查复现 2：概率越界/complete 越界", { verdict: { choice: "accept", probabilities: { accept: 1.5, reject: 1 } }, complete: { noul: 2 } }],
  ["缺 reject 概率", { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: { noul: 1 } }],
  ["多余概率键", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0, maybe: 0 } }, complete: { noul: 1 } }],
  ["概率和不足", { verdict: { choice: "accept", probabilities: { accept: 0.4, reject: 0.5 } }, complete: { noul: 1 } }],
  ["选择不是最大项", { verdict: { choice: "accept", probabilities: { accept: 0.3, reject: 0.7 } }, complete: { noul: 1 } }],
  ["非法 choice", { verdict: { choice: "maybe", probabilities: { accept: 1, reject: 0 } }, complete: { noul: 1 } }],
  ["裸字符串 verdict", { verdict: "accept", complete: { noul: 1 } }],
  ["verdict 缺失", { complete: { noul: 1 } }],
  ["裸数字 complete", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: 1 }],
  ["裸字符串 complete", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: "1" }],
  ["complete 缺 noul", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: {} }],
  ["noul 非数字", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: "1" } }],
  ["noul 越界", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: 1.01 } }],
  ["noul NaN", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: Number.NaN } }],
  ["verdict type 不匹配", { verdict: { type: "noul", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: 1 } }],
  ["complete type 不匹配", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "choice", noul: 1 } }],
  ["confidence 越界", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 }, confidence: 1.2 }, complete: { noul: 1 } }],
  ["confidence 非数字", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 }, confidence: "0.9" }, complete: { noul: 1 } }],
  ["complete confidence 非法", { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: 1, confidence: -0.1 } }],
  ["多题（grounded）", { ...T12_ACCEPT, grounded: 1 }],
  ["多题（A）", { ...T12_ACCEPT, A: { choice: "hit", probabilities: { hit: 1, miss: 0 } } }],
  ["空对象", {}],
];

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

describe("G5a 步骤判定 profile", () => {
  it("只启用 t1–t5；t1/t2/t4/t5 为单点 verdict/complete，t3 保持冻结 candidate，t6 不走 profile", () => {
    expect(allStepJudgeProfiles().map((profile) => profile.stepId)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    const t1 = stepJudgeProfile("t1")!;
    const t2 = stepJudgeProfile("t2")!;
    const t3 = stepJudgeProfile("t3")!;
    const t4 = stepJudgeProfile("t4")!;
    const t5 = stepJudgeProfile("t5")!;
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
    for (const profile of [t4, t5]) {
      expect(Object.keys(profile.questions).sort()).toEqual(["complete", "verdict"]);
      expect(profile.requiredPoints).toEqual(["A"]);
      expect(profile.supportsPartial).toBe(false);
      expect(profile.speakerLabel).toBe("林晓");
    }
    expect(t4.targetId).toBe("npc_closed_bai");
    expect(t4.targetLabel).toBe("老许");
    expect(t4.locationId).toBe("loc_health");
    expect(t5.targetId).toBe("npc_closed_yan");
    expect(t5.targetLabel).toBe("顾青");
    expect(t5.locationId).toBe("loc_teaching_1");
    expect(stepJudgeProfile("t6")).toBeUndefined();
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
    const t4q = JSON.stringify(t4.questions);
    expect(t4q).toContain("她能自己锁门吗");
    expect(t4q).toContain("她肯定能自己锁门");
    expect(t4q).toContain("只问死亡时间");
    expect(t4q).not.toContain("后脑");
    expect(t4q).not.toContain("几秒");
    expect(t4q).not.toContain("不可能");
    const t5q = JSON.stringify(t5.questions);
    expect(t5q).toContain("不要求玩家先说出配钥匙动机");
    expect(t5q).toContain("部门钥匙");
    expect(t5q).not.toContain("我确实配过");
    expect(t5q).not.toContain("不想留下记录");
  });

  it("t1/t2 解码：accept+complete 才 complete；reject 保持原位；incomplete 只澄清；平局与低概率不推进", async () => {
    const t1 = stepJudgeProfile("t1")!;
    for (const [value, expected] of [
      [T12_ACCEPT, { result: "complete", points: "", added: ["A"], hitThisRound: "A" }],
      [T12_ACCEPT_NO_META, { result: "complete", points: "", added: ["A"], hitThisRound: "A" }],
      [T12_REJECT, { result: "unchanged", points: "", added: [], hitThisRound: "" }],
      [T12_INCOMPLETE, { result: "clarify", points: "", added: [], hitThisRound: "" }],
      [T12_UNDECIDED, { result: "unchanged", points: "", added: [], hitThisRound: "" }],
      [T12_TIE, { result: "unchanged", points: "", added: [], hitThisRound: "" }],
    ] as const) {
      const calls = { count: 0 };
      const decided = await decideStep(t1, judgeReturning(value, calls), BASE_INPUT, "");
      expect(decided).toEqual({ ok: true, transition: expected });
      expect(calls.count).toBe(1);
    }
  });

  it("t1/t2 解码：真实网关形状的容差、confidence 不替代概率、坏包一律 invalid_response", async () => {
    const t1 = stepJudgeProfile("t1")!;
    const nearSum = { verdict: { choice: "accept", probabilities: { accept: 0.6, reject: 0.409 } }, complete: { noul: 1 } };
    const badSum = { verdict: { choice: "accept", probabilities: { accept: 0.6, reject: 0.411 } }, complete: { noul: 1 } };
    const lowConfidence = { verdict: { choice: "accept", probabilities: { accept: 0.9, reject: 0.1 }, confidence: 0.01 }, complete: { noul: 1 } };
    const highConfidenceLowProb = { verdict: { choice: "accept", probabilities: { accept: 0.59, reject: 0.41 }, confidence: 1 }, complete: { noul: 1 } };
    for (const [value, expected] of [
      [nearSum, { result: "complete", points: "", added: ["A"], hitThisRound: "A" }],
      [lowConfidence, { result: "complete", points: "", added: ["A"], hitThisRound: "A" }],
      [highConfidenceLowProb, { result: "unchanged", points: "", added: [], hitThisRound: "" }],
      [badSum, { ok: false, code: "invalid_response" }],
    ] as const) {
      const calls = { count: 0 };
      const decided = await decideStep(t1, judgeReturning(value, calls), BASE_INPUT, "");
      if ("ok" in expected) expect(decided).toEqual(expected);
      else expect(decided).toEqual({ ok: true, transition: expected });
      expect(calls.count).toBe(1);
    }
    for (const [label, value] of BAD_T12_PACKS) {
      const calls = { count: 0 };
      expect(await decideStep(t1, judgeReturning(value, calls), BASE_INPUT, ""), label).toEqual({
        ok: false, code: "invalid_response",
      });
      expect(calls.count, label).toBe(1);
    }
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

  it("t4/t5 复用同一严格解码、阈值与转移；坏包不推进", async () => {
    for (const stepId of ["t4", "t5"]) {
      const profile = stepJudgeProfile(stepId)!;
      for (const [label, value] of BAD_T12_PACKS) {
        const calls = { count: 0 };
        expect(await decideStep(profile, judgeReturning(value, calls), BASE_INPUT, ""), `${stepId} ${label}`).toEqual({
          ok: false, code: "invalid_response",
        });
        expect(calls.count, `${stepId} ${label}`).toBe(1);
      }
      const calls = { count: 0 };
      const decided = await decideStep(profile, judgeReturning(T12_ACCEPT, calls), BASE_INPUT, "");
      expect(decided).toMatchObject({
        ok: true, transition: { result: "complete", points: "", added: ["A"], hitThisRound: "A" },
      });
      expect(calls.count).toBe(1);
      const rejected = await decideStep(profile, judgeReturning(T12_REJECT, { count: 0 }), BASE_INPUT, "");
      expect(rejected).toMatchObject({ ok: true, transition: { result: "unchanged", added: [] } });
    }
  });
});
