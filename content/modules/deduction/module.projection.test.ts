import { describe, expect, it } from "vitest";
import { makeCtx, makeRoom } from "@galgame/testkit";
import caseJson from "../../deduction/case_blank_page.json" with { type: "json" };
import admod, { currentJudgeId, installJudge } from "./module.ts";
import {
  guardJudge,
  makeRuleJudge,
  type CaseFile,
  type DeductionJudge,
  type JudgeRequest,
  type Verdict,
} from "./judge.ts";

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
      { id: "case_lab", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["a", "b"] },
      { id: "case_shen", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["c"] },
      { id: "case_deal", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["d"] },
      { id: "case_journal", goal: "g", actors: ["npc_a", "npc_b"], status: "active", leakPoints: ["e"] },
    ] as typeof state.plots;
  }
  return makeCtx({ state });
}

function req(over: Partial<JudgeRequest> = {}): JudgeRequest {
  const base: JudgeRequest = {
    caseId: CASE.caseId,
    questionId: "q_who",
    answerId: "shen_chi",
    holdings: { evidence: ["e_door_log", "e_theft_report", "e_shen_chi_file"], facts: ["f_shen_chi"] },
    candidates: CASE.candidates,
    requirement: { minEvidence: 3, requiredFacts: ["f_shen_chi"] },
    budget: { timeoutMs: 1000 },
  };
  return { ...base, ...over };
}

describe("A5：运行时投影（答案不写 attrs）", () => {
  it("带 caseState 结案：不产出 deduction_solved / deduction_verdict 属性写入，改用 data 回传", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "shen_chi", caseState: { solved: {}, facts: ["f_shen_chi"] } },
      ctxWith("e_door_log,e_theft_report,e_shen_chi_file", ""),
    );
    expect(out.ok).toBe(true);
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    expect(keys).not.toContain("deduction_solved");
    expect(keys).not.toContain("deduction_verdict");
    expect((out.data as { solved?: Record<string, string> }).solved).toEqual({ q_who: "sol_who_shen_chi" });
  });

  it("带 caseState 推导：不写 deduction_facts，data.facts 返回新结论", async () => {
    const out = await admod.tool!("deduction.link", { viaEndpoint: true, caseState: { solved: {}, facts: [] } }, ctxWith("e_door_log,e_theft_report", ""));
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    expect(keys).not.toContain("deduction_facts");
    expect((out.data as { facts?: string[] }).facts).toContain("f_insider");
  });

  it("board 快照只给已解开的 questionId，不含 solutionId", async () => {
    const out = await admod.tool!("deduction.board", { caseState: { solved: { q_who: "sol_who_shen_chi" }, facts: [] } }, ctxWith("", ""));
    const boardProposal = out.proposals.find(
      (p) => p.op === "attr.set" && (p.args as { key?: string }).key === "deduction_board",
    );
    expect(boardProposal).toBeTruthy();
    const raw = (boardProposal!.args as { value: string }).value;
    expect(JSON.parse(raw).solved).toEqual(["q_who"]);
    expect(raw).not.toContain("sol_who_shen_chi");
  });

  it("端点带空投影（新游戏首调用）：也不写 attrs，状态进 data", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { viaEndpoint: true, question: "q_who", answer: "shen_chi" },
      ctxWith("e_door_log,e_theft_report,e_shen_chi_file", "f_shen_chi"),
    );
    const keys = out.proposals.filter((p) => p.op === "attr.set").map((p) => (p.args as { key: string }).key);
    // 旧档迁移（#164 B5）：没有投影也把状态回传给服务端，下一次起用投影；attrs 保持干净
    expect(keys).not.toContain("deduction_solved");
    expect((out.data as { solved?: Record<string, string> }).solved).toEqual({ q_who: "sol_who_shen_chi" });
  });
});
describe("B4：双路径收口（只允许端点提交）", () => {
  it("不带 viaEndpoint 的 accuse → 不产提案，只回提示（不写 attrs）", async () => {
    const out = await admod.tool!(
      "deduction.accuse",
      { question: "q_who", answer: "shen_chi" },
      ctxWith("e_door_log,e_theft_report,e_shen_chi_file", "f_shen_chi"),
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
    ctx.state.entities["plr_self"]!.attrs["deduction_solved"] = "q_why:sol_why_zhou";
    const out = await admod.tool!(
      "deduction.link",
      { viaEndpoint: true, migrateLegacy: true, caseState: { solved: {}, facts: [] } },
      ctx,
    );
    expect(out.ok).toBe(true);
    expect((out.data as { solved?: Record<string, string> }).solved).toMatchObject({ q_why: "sol_why_zhou" });
  });
});

describe("P2-3：board 也做旧档只读迁移（#165）", () => {
  it("board + migrateLegacy → 旧档 solved 进入 data.solved", async () => {
    const ctx = ctxWith("e_door_log", "");
    ctx.state.entities["plr_self"]!.attrs["deduction_solved"] = "q_why:sol_why_zhou";
    const out = await admod.tool!(
      "deduction.board",
      { viaEndpoint: true, migrateLegacy: true, caseState: { solved: {}, facts: [] } },
      ctx,
    );
    expect(out.ok).toBe(true);
    expect((out.data as { solved?: Record<string, string> }).solved).toMatchObject({ q_why: "sol_why_zhou" });
  });
});