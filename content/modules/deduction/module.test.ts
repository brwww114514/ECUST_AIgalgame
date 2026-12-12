import { describe, expect, it, vi } from "vitest";
import { makeCtx, makeRoom } from "@galgame/testkit";
import caseJson from "./test-fixtures/case.json" with { type: "json" };
import admod, { currentJudgeId, installJudge } from "./module.ts";
import {
  guardJudge,
  makeRuleJudge,
  type CaseFile,
  type DeductionJudge,
  type JudgeRequest,
  type Verdict,
} from "./judge.ts";

vi.mock("../../deduction/active.json", async () => ({ default: {
  case: (await import("./test-fixtures/case.json")).default,
  plots: (await import("./test-fixtures/plots.json")).default.plots,
} }));

const CASE = caseJson as unknown as CaseFile;
const SELF = "plr_self";

function ctxWith(evidence: string, facts: string, withPlots = true) {
  const state = makeRoom();
  const me = state.entities[SELF]!;
  me.attrs["deduction_evidence"] = evidence;
  me.attrs["deduction_facts"] = facts;
  if (withPlots) {
    // 作者线已经铺好（模拟玩家已经打开过案卷）
    state.plots = [
      { id: "case_handover", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["a", "b"] },
      { id: "case_signature", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["c"] },
      { id: "case_review", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["d"] },
      { id: "case_register", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["e"] },
    ] as typeof state.plots;
  }
  return makeCtx({ state });
}

function req(over: Partial<JudgeRequest> = {}): JudgeRequest {
  const base: JudgeRequest = {
    caseId: CASE.caseId,
    questionId: "q_who",
    answerId: "operator_a",
    holdings: { evidence: ["e_door_log", "e_theft_report", "e_operator_a_file"], facts: ["f_operator_a"] },
    candidates: CASE.candidates,
    requirement: { minEvidence: 3, requiredFacts: ["f_operator_a"] },
    budget: { timeoutMs: 1000 },
  };
  return { ...base, ...over };
}

describe("推理判定：规则判定器（纯函数）", () => {
  const judge = makeRuleJudge(CASE);

  it("证据与结论齐了 → confirmed", async () => {
    const v = await judge.decide(req());
    expect(v).toMatchObject({ kind: "confirmed", solutionId: "sol_who_operator_a", via: "rule" });
  });

  it("缺结论 → insufficient，并指出缺什么", async () => {
    const v = await judge.decide(req({ holdings: { evidence: ["e_door_log", "e_theft_report", "e_operator_a_file"], facts: [] } }));
    expect(v.kind).toBe("insufficient");
    if (v.kind === "insufficient") expect(v.missing).toContain("f_operator_a");
  });

  it("线索不够条数 → insufficient", async () => {
    const v = await judge.decide(req({ holdings: { evidence: ["e_door_log"], facts: ["f_operator_a"] } }));
    expect(v.kind).toBe("insufficient");
  });

  it("答错人 → contradicted（不是证据不足）", async () => {
    const v = await judge.decide(req({ answerId: "npc_zhou" }));
    expect(v.kind).toBe("contradicted");
  });
});

describe("推理判定：判定器可替换（决策模型接口）", () => {
  const rule = makeRuleJudge(CASE);

  it("模型给合法结论 → 采用", async () => {
    const model: DeductionJudge = { id: "fake-model", decide: async () => ({ kind: "confirmed", solutionId: "sol_who_operator_a", via: "model" }) };
    const guarded = guardJudge(model, rule, CASE);
    const v = await guarded.decide(req());
    expect(v).toMatchObject({ kind: "confirmed", via: "model" });
  });

  it("模型编了一个不存在的解 → 回落规则判定", async () => {
    const model: DeductionJudge = { id: "fake-model", decide: async () => ({ kind: "confirmed", solutionId: "sol_invented", via: "model" }) };
    const guarded = guardJudge(model, rule, CASE);
    const v = await guarded.decide(req({ holdings: { evidence: [], facts: [] } }));
    expect(v.kind).toBe("insufficient"); // 规则的结论
  });

  it("模型想绕过证据门槛 → 回落", async () => {
    const model: DeductionJudge = { id: "fake-model", decide: async () => ({ kind: "confirmed", solutionId: "sol_who_operator_a", via: "model" }) };
    const guarded = guardJudge(model, rule, CASE);
    const v = await guarded.decide(req({ holdings: { evidence: [], facts: [] } }));
    expect(v.via).toBe("rule");
    expect(v.kind).toBe("insufficient");
  });

  it("模型抛错 → 回落规则", async () => {
    const model: DeductionJudge = {
      id: "broken-model",
      decide: async () => {
        throw new Error("down");
      },
    };
    const guarded = guardJudge(model, rule, CASE);
    const v = await guarded.decide(req());
    expect(v.kind).toBe("confirmed");
    expect(v.via).toBe("rule");
  });

  it("模型返回非结论形态 → 回落", async () => {
    const model = { id: "weird", decide: async () => ({ kind: "maybe" }) } as unknown as DeductionJudge;
    const guarded = guardJudge(model, rule, CASE);
    const v = await guarded.decide(req());
    expect(v.via).toBe("rule");
  });

  it("installJudge 之后模块用的是被守门的判定器", () => {
    installJudge({ id: "fake-model", decide: async () => ({ kind: "undecided", reason: "", via: "model" }) });
    expect(currentJudgeId()).toBe("guarded(fake-model)");
    installJudge(null as unknown as DeductionJudge); // 复位成案卷配置
    expect(currentJudgeId()).toBe("model"); // 案卷目前配的是模型判定器（三票 + 守门）
  });
});

describe("推理模块：工具行为", () => {
  it("board：第一次打开案卷会铺下作者线（提案可落库）", async () => {
    const out = await admod.tool!("deduction.board", {}, ctxWith("", "", false));
    expect(out.ok).toBe(true);
    expect(out.proposals.filter((p) => p.op === "plot.upsert")).toHaveLength(4);
  });

  it("board：列出线索与问题", async () => {
    const out = await admod.tool!("deduction.board", {}, ctxWith("e_door_log,e_theft_report", ""));
    expect(out.ok).toBe(true);
    const snap = out.proposals.find((proposal) => proposal.op === "attr.set" && proposal.args.key === "deduction_board");
    expect(snap?.args.value).toEqual(expect.any(String));
    expect(JSON.parse(String(snap?.args.value))).toMatchObject({
      evidence: expect.arrayContaining([
        expect.objectContaining({ id: "e_door_log" }),
        expect.objectContaining({ id: "e_theft_report" }),
      ]),
      questions: expect.arrayContaining([expect.objectContaining({ id: "q_who" })]),
    });
  });

  it("link：规则命中 → 推出结论并产出 attr.set", async () => {
    const out = await admod.tool!("deduction.link", { viaEndpoint: true, caseState: { solved: {}, facts: [] } }, ctxWith("e_door_log,e_theft_report", ""));
    expect(out.ok).toBe(true);
    // 任何路径都不写 attrs：结论走 data（服务端投影）
    expect(out.proposals.some((p) => p.op === "attr.set" && String((p.args as { key?: string }).key) === "deduction_facts")).toBe(false);
    expect((out.data as { facts?: string[] }).facts).toContain("f_insider");
    expect((out.facts ?? []).join("")).toContain("内部人员");
  });

  it("link：线索不够 → 不产出结论属性（只同步看板快照）", async () => {
    const out = await admod.tool!("deduction.link", { viaEndpoint: true,}, ctxWith("e_door_log", ""));
    expect(out.proposals.some((p) => p.op === "attr.set" && (p.args as { key?: string }).key === "deduction_facts")).toBe(false);
  });

  it("accuse：条件齐 → 结案并落库两条属性", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "operator_a" },
      ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a"),
    );
    expect(out.ok).toBe(true);
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    // A5/#164：任何路径都不再写答案 attrs，状态走 data → 服务端投影
    expect(keys).not.toContain("deduction_solved");
    expect((out.data as { solved?: Record<string, string> }).solved).toEqual({ q_who: "sol_who_operator_a" });
  });

  it("accuse：证据不足 → 不改世界", async () => {
    const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "operator_a" }, ctxWith("e_door_log", ""));
    expect(out.proposals).toHaveLength(0);
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
    expect(out.data).toBeUndefined();
  });

  it("accuse：答错人 → 明确否定，且不结案", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "npc_zhou" },
      ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a"),
    );
    expect(out.proposals).toHaveLength(0);
    expect(out.ok).toBe(true);
    // 不成立不改世界：无提案（data 只可能带旧档迁移，不带新状态）
  });

  it("accuse：参数非法 → 结构化错误", async () => {
    const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: 1 }, ctxWith("", ""));
    expect(out.ok).toBe(false);
    expect(out.error?.code).toBe("E_SCHEMA_INVALID");
  });
});

describe("P0 回归：问题闭集与文案", () => {
  it("q_why 现在有可选答案，条件齐时能结案", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_why", answer: "destroy_evidence" },
      ctxWith("e_door_log,e_theft_report", "f_insider"),
    );
    expect(out.ok).toBe(true);
    expect((out.data as { solved?: Record<string, string> }).solved).toMatchObject({ q_why: expect.any(String) });
  });

  it("拿动机的答案回答人物题 → 结构化拒绝", async () => {
    const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "destroy_evidence" }, ctxWith("", ""));
    expect(out.ok).toBe(false);
    expect(out.error?.code).toBe("E_SCHEMA_INVALID");
  });

  it("模型给的 contradicted 理由不会原样展示给玩家", async () => {
    installJudge({ id: "leaky", decide: async () => ({ kind: "contradicted", reason: "不应泄露经办人", via: "model" }) });
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "npc_zhou" },
      ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a"),
    );
    const text = (out.facts ?? []).join("");
    expect(text).toContain("不成立");
    expect(text).not.toContain("不应泄露经办人");
    installJudge(null as unknown as DeductionJudge);
  });
});
describe("A2 回归：按问题结案 / 无解报错", () => {
  it("q_who 结案后 q_why 仍可单独结案（不再一刀切『已经结了』）", async () => {
    const ctx = ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a,f_insider");
    const solved = ctx.state.entities[SELF]!;
    solved.attrs["deduction_solved"] = "q_who:sol_who_operator_a";
    const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_why", answer: "destroy_evidence" }, ctx);
    expect(out.ok).toBe(true);
    expect((out.data as { solved?: Record<string, string> }).solved).toMatchObject({ q_why: expect.any(String) });
  });

  it("同一问题重复结案被拒", async () => {
    const ctx = ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a");
    ctx.state.entities[SELF]!.attrs["deduction_solved"] = "q_who:sol_who_operator_a";
    const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "operator_a" }, ctx);
    expect(out.proposals).toHaveLength(0);
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
  });

  it("旧存档只存 solutionId 也能识别为已结案（兼容）", async () => {
    const ctx = ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a");
    ctx.state.entities[SELF]!.attrs["deduction_solved"] = "sol_who_operator_a";
    const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "operator_a" }, ctx);
    expect(out.proposals).toHaveLength(0);
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
  });
});
describe("A5：运行时投影（答案不写 attrs）", () => {
  it("带 caseState 结案：不产出 deduction_solved / deduction_verdict 属性写入，改用 data 回传", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "operator_a", caseState: { solved: {}, facts: ["f_operator_a"] } },
      ctxWith("e_door_log,e_theft_report,e_operator_a_file", ""),
    );
    expect(out.ok).toBe(true);
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    expect(keys).not.toContain("deduction_solved");
    expect(keys).not.toContain("deduction_verdict");
    expect((out.data as { solved?: Record<string, string> }).solved).toEqual({ q_who: "sol_who_operator_a" });
  });

  it("带 caseState 推导：不写 deduction_facts，data.facts 返回新结论", async () => {
    const out = await admod.tool!("deduction.link", { viaEndpoint: true, caseState: { solved: {}, facts: [] } }, ctxWith("e_door_log,e_theft_report", ""));
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    expect(keys).not.toContain("deduction_facts");
    expect((out.data as { facts?: string[] }).facts).toContain("f_insider");
  });

  it("board 快照只给已解开的 questionId，不含 solutionId", async () => {
    const out = await admod.tool!("deduction.board", { caseState: { solved: { q_who: "sol_who_operator_a" }, facts: [] } }, ctxWith("", ""));
    const boardProposal = out.proposals.find(
      (p) => p.op === "attr.set" && (p.args as { key?: string }).key === "deduction_board",
    );
    expect(boardProposal).toBeTruthy();
    const raw = (boardProposal!.args as { value: string }).value;
    expect(JSON.parse(raw).solved).toEqual(["q_who"]);
    expect(raw).not.toContain("sol_who_operator_a");
  });

  it("端点带空投影（新游戏首调用）：也不写 attrs，状态进 data", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "operator_a" },
      ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a"),
    );
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    // 旧档迁移（#164 B5）：没有投影也把状态回传给服务端，下一次起用投影；attrs 保持干净
    expect(keys).not.toContain("deduction_solved");
    expect((out.data as { solved?: Record<string, string> }).solved).toEqual({ q_who: "sol_who_operator_a" });
  });
});
describe("B4：双路径收口（只允许端点提交）", () => {
  it("不带 viaEndpoint 的 accuse → 不产提案，只回提示（不写 attrs）", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { question: "q_who", answer: "operator_a" },
      ctxWith("e_door_log,e_theft_report,e_operator_a_file", "f_operator_a"),
    );
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
    expect((out.facts ?? []).length).toBe(1);
    expect(out.data).toBeUndefined();
  });

  it("不带 viaEndpoint 的 link → 不产提案", async () => {
    const out = await admod.tool!("deduction.link", {}, ctxWith("e_door_log,e_theft_report", ""));
    expect(out.proposals).toHaveLength(0);
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
    expect((out.facts ?? []).length).toBe(1);
  });

  it("模块不再响应自然语言意图（intent 已删除）", () => {
    expect(admod.intent).toBeUndefined();
  });
});
describe("P2：link 也做旧档只读迁移（#165）", () => {
  it("caseState 为空 + migrateLegacy → 旧档 solved 进入 data.solved", async () => {
    const ctx = ctxWith("e_door_log,e_theft_report", "");
    ctx.state.entities["plr_self"]!.attrs["deduction_solved"] = "q_why:sol_why_record";
    const out = await admod.tool!(
      "deduction.link",
      { viaEndpoint: true, migrateLegacy: true, caseState: { solved: {}, facts: [] } },
      ctx,
    );
    expect(out.ok).toBe(true);
    expect((out.data as { solved?: Record<string, string> }).solved).toMatchObject({ q_why: "sol_why_record" });
  });
});

describe("P2-3：board 也做旧档只读迁移（#165）", () => {
  it("board + migrateLegacy → 旧档 solved 进入 data.solved", async () => {
    const ctx = ctxWith("e_door_log", "");
    ctx.state.entities["plr_self"]!.attrs["deduction_solved"] = "q_why:sol_why_record";
    const out = await admod.tool!(
      "deduction.board",
      { viaEndpoint: true, migrateLegacy: true, caseState: { solved: {}, facts: [] } },
      ctx,
    );
    expect(out.ok).toBe(true);
    expect((out.data as { solved?: Record<string, string> }).solved).toMatchObject({ q_why: "sol_why_record" });
  });
});