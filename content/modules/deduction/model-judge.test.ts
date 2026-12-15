/**
 * 模型判定器（P2）：三票聚合 + 守门 + 审计。
 * 全部用假 chat 注入，不联网。
 */
import { describe, expect, it } from "vitest";
import caseJson from "./test-fixtures/case.json" with { type: "json" };
import {
  aggregateVotes,
  buildJudgePrompt,
  guardJudge,
  makeModelJudge,
  makeRuleJudge,
  parseModelVerdict,
  type CaseFile,
  type JudgeAuditRecord,
  type JudgeRequest,
  type Verdict,
} from "./judge.ts";

const CASE = caseJson as unknown as CaseFile;

function req(over: Partial<JudgeRequest> = {}): JudgeRequest {
  return {
    caseId: CASE.caseId,
    questionId: "q_who",
    answerId: "operator_a",
    holdings: { evidence: ["e_door_log", "e_theft_report", "e_operator_a_file"], facts: ["f_operator_a"] },
    candidates: CASE.questions.flatMap((q) => q.answers),
    requirement: { minEvidence: 3, requiredFacts: ["f_operator_a"] },
    budget: { timeoutMs: 1000 },
    ...over,
  };
}

const CONFIRMED = JSON.stringify({ verdict: "confirmed", solutionId: "sol_who_operator_a", reason: "证据链完整" });
const CONTRADICTED = JSON.stringify({ verdict: "contradicted", reason: "证据指向的不是这个人" });

describe("三票聚合", () => {
  const v = (kind: Verdict["kind"]): Verdict =>
    kind === "confirmed"
      ? { kind, solutionId: "sol_who_operator_a", via: "model" }
      : kind === "contradicted"
        ? { kind, reason: "x", via: "model" }
        : kind === "insufficient"
          ? { kind, missing: [], via: "model" }
          : { kind, reason: "x", via: "model" };

  it("两票一致 → 采用", () => {
    const out = aggregateVotes([v("confirmed"), v("confirmed"), v("contradicted")]);
    expect(out.aggregate).toBe("majority");
    expect(out.verdict.kind).toBe("confirmed");
  });

  it("三票互不相同 → tie → undecided（宁可不判）", () => {
    const out = aggregateVotes([v("confirmed"), v("contradicted"), v("insufficient")]);
    expect(out.aggregate).toBe("tie");
    expect(out.verdict.kind).toBe("undecided");
  });
});

describe("模型输出解析", () => {
  it("合法 JSON → Verdict", () => {
    const parsed = parseModelVerdict(undefined, CONFIRMED);
    expect(parsed).toMatchObject({ kind: "confirmed", solutionId: "sol_who_operator_a", via: "model" });
  });

  it("自然语言包着 JSON 也能取出", () => {
    const parsed = parseModelVerdict(undefined, `好的，结论是：${CONFIRMED}`);
    expect(parsed?.kind).toBe("confirmed");
  });

  it("无 solutionId 的 confirmed 作废", () => {
    expect(parseModelVerdict(undefined, JSON.stringify({ verdict: "confirmed" }))).toBeNull();
  });

  it("坏 JSON → null（当成废票）", () => {
    expect(parseModelVerdict(undefined, "我觉得是他")).toBeNull();
  });
});

describe("提示词不泄露真相", () => {
  it("只给玩家掌握的东西与闭集，不给解与真相", () => {
    const messages = buildJudgePrompt(req(), CASE);
    const text = messages.map((m) => m.content).join("\n");
    expect(text).toContain(CASE.evidence.find(({ id }) => id === "e_door_log")?.name); // 玩家掌握的证据
    expect(text).toContain("operator_a"); // 闭集候选
    expect(text).not.toContain("sol_who_operator_a"); // 不给正确解 id
    expect(text).not.toContain("f_operator_a"); // 不给内部结论 id
  });
});

describe("模型判定器 + 守门", () => {
  const rule = makeRuleJudge(CASE);

  function chatOf(replies: string[]) {
    let i = 0;
    return async () => ({ raw: replies[i++ % replies.length]!, json: JSON.parse(replies[i % replies.length] ?? replies[0]!) });
  }

  it("三票一致 → 采用模型结论，审计记录三票", async () => {
    const audits: JudgeAuditRecord[] = [];
    const model = makeModelJudge({ chat: chatOf([CONFIRMED]), caseFile: CASE, votes: 3, audit: (r) => audits.push(r) });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req());
    expect(verdict).toMatchObject({ kind: "confirmed", via: "model" });
    const voteRecord = audits.find((a) => a.votes);
    expect(voteRecord?.votes).toHaveLength(3);
    expect(voteRecord?.aggregate).toBe("majority");
  });

  it("模型编造解 → 回落规则（此处证据够 → 规则也确认）", async () => {
    const invented = JSON.stringify({ verdict: "confirmed", solutionId: "sol_made_up" });
    const model = makeModelJudge({ chat: chatOf([invented]), caseFile: CASE, votes: 3 });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req());
    expect(verdict.via).toBe("rule");
    expect(verdict.kind).toBe("confirmed");
  });

  it("模型想绕过证据门槛 → 回落规则判 insufficient", async () => {
    const model = makeModelJudge({ chat: chatOf([CONFIRMED]), caseFile: CASE, votes: 3 });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req({ holdings: { evidence: [], facts: [] } }));
    expect(verdict.via).toBe("rule");
    expect(verdict.kind).toBe("insufficient");
  });

  it("模型全部抛错 → 回落规则", async () => {
    const model = makeModelJudge({
      chat: async () => {
        throw new Error("down");
      },
      caseFile: CASE,
      votes: 3,
    });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req());
    expect(verdict.via).toBe("rule");
    expect(verdict.kind).toBe("confirmed");
  });

  it("模型返回 insufficient → 不用它，回落规则给确定性缺口", async () => {
    const model = makeModelJudge({
      chat: chatOf([JSON.stringify({ verdict: "insufficient" })]),
      caseFile: CASE,
      votes: 3,
    });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req({ holdings: { evidence: [], facts: [] } }));
    expect(verdict.via).toBe("rule");
  });

  it("模型判不成立 → 直接采用（不成立不改世界）", async () => {
    const model = makeModelJudge({ chat: chatOf([CONTRADICTED]), caseFile: CASE, votes: 3 });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req({ answerId: "npc_zhou" }));
    expect(verdict).toMatchObject({ kind: "contradicted", via: "model" });
  });
});

describe("A2：contradicted 只在『方向确实错』时采纳", () => {
  const rule = makeRuleJudge(CASE);

  it("模型说『不成立』但玩家答的是正确方向、只是证据不足 → 回落规则给缺口提示（有升级路径）", async () => {
    const model = makeModelJudge({
      chat: async () => ({ raw: JSON.stringify({ verdict: "contradicted", reason: "证据不够" }) }),
      caseFile: CASE,
      votes: 3,
    });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req({ holdings: { evidence: [], facts: [] } }));
    expect(verdict.via).toBe("rule");
    expect(verdict.kind).toBe("insufficient");
  });

  it("答案确实不是作者解时，模型的『不成立』被采纳", async () => {
    const model = makeModelJudge({
      chat: async () => ({ raw: JSON.stringify({ verdict: "contradicted", reason: "方向不对" }) }),
      caseFile: CASE,
      votes: 3,
    });
    const guarded = guardJudge(model, rule, CASE);
    const verdict = await guarded.decide(req({ answerId: "npc_zhou" }));
    expect(verdict).toMatchObject({ kind: "contradicted", via: "model" });
  });
});