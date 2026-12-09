/**
 * deduction —— 推理引擎（P0）：线索 → 推导 → 指控 → 判定。
 *
 * 边界（对齐 AGENTS.md / 机制总纲）：
 * - 只读 ctx，只产出 Proposal[]；不写文件、不调 LLM（判定是纯函数）；
 * - 真相在 `content/deduction/*.json`，模块不写死任何案情；
 * - **判定器可替换**：`installJudge()` 是留给后续「决策模型」的接口，
 *   模型只做建议，仍受闭集与证据门槛约束（见 judge.ts:guardJudge）。
 */
import { z } from "zod";
import { playerIdOf } from "../../lib/players.ts";
import type { Module, ModuleContext, ModuleOutcome, Proposal } from "../../../packages/shared/src/contract/types.ts";
import caseJson from "../../deduction/case_blank_page.json" with { type: "json" };
import {
  createJudge,
  guardJudge,
  makeModelJudge,
  makeRuleJudge,
  type CaseFile,
  type DeductionJudge,
  type JudgeAuditRecord,
  type JudgeRequest,
  type Verdict,
} from "./judge.ts";
import {
  CaseStateSchema,
  caseStateFrom,
  migrateLegacyFrom,
  holdingsOf,
  solvedOf,
  syncBoard,
  setAttr,
  nameOf,
  ok,
  fail,
  csv,
  type CaseFactWithHint,
  type DeductionCaseState,
  type EvidenceSource,
  type Holdings,
} from "./module.case-state.ts";
import { seedAuthorPlots } from "./module.plots.ts";

const CASE = caseJson as unknown as CaseFile & { sources?: EvidenceSource[]; facts: CaseFactWithHint[] };


/** 判定器：默认按案卷配置；外部可用 installJudge() 显式注入（会被 guardJudge 包一层） */
let judge: DeductionJudge | null = null;
let auditSink: ((r: JudgeAuditRecord) => void) | undefined;
const JUDGE_MODE: "rule" | "model" = CASE.judge?.kind === "model" ? "model" : "rule";
const RULE_JUDGE = makeRuleJudge(CASE);

/** 审计汇：服务端在启动时注入（写 jsonl 旁路日志）；未注入则丢弃 */
export function setDeductionAuditSink(fn: (r: JudgeAuditRecord) => void): void {
  auditSink = fn;
}

/**
 * 取本次判定使用的判定器：
 * 1. 显式 installJudge() 注入的（测试/运维）；
 * 2. 案卷配了 model 且 ctx.llm 可用 → 三票模型判定器 + 规则兜底；
 * 3. 否则规则判定器。
 */
function judgeFor(ctx: ModuleContext): DeductionJudge {
  if (judge) return judge;
  if (JUDGE_MODE === "model") {
    const model = makeModelJudge({
      chat: (req) => ctx.llm.chat(req),
      caseFile: CASE,
      votes: CASE.judge?.votes ?? 3,
      timeoutMs: CASE.judge?.timeoutMs ?? 4000,
      roomId: ctx.roomId,
      actorId: ctx.actorId,
      audit: (r) => auditSink?.({ ...r, roomId: ctx.roomId, actorId: ctx.actorId }),
    });
    return guardJudge(model, RULE_JUDGE, CASE, (r) => auditSink?.({ ...r, roomId: ctx.roomId, actorId: ctx.actorId }));
  }
  return auditedRule(ctx, RULE_JUDGE);
}

/**
 * 规则判定器也写一条审计（`accepted` 仅 confirmed 为真）。
 * 为什么：运行时投影丢失时要靠 `accepted=true` 的 confirmed 记录重建；
 * 如果只有模型模式写审计，`judge.kind="rule"` 的房间投影丢了就永久归零（复审 #164 B3）。
 */
function auditedRule(ctx: ModuleContext, inner: DeductionJudge): DeductionJudge {
  return {
    id: inner.id,
    async decide(req) {
      const verdict = await inner.decide(req);
      auditSink?.({
        at: Date.now(),
        judgeId: inner.id,
        request: req,
        verdict,
        accepted: verdict.kind === "confirmed",
        roomId: ctx.roomId,
        actorId: ctx.actorId,
      });
      return verdict;
    },
  };
}

/**
 * 留给后续决策模型的接口：
 * - 传入一个 DeductionJudge 实现即可，模块其余部分不变；
 * - 模型返回的 confirmed 必须落在 caseFile.solutions 内、且满足作者门槛，
 *   否则自动回落到规则判定（不会污染世界状态）。
 */
export function installJudge(model: DeductionJudge, audit?: (r: JudgeAuditRecord) => void): void {
  auditSink = audit;
  judge = model ? guardJudge(model, makeRuleJudge(CASE), CASE, audit) : null;
}

/** 测试/运维用：读回当前判定器 id */
export function currentJudgeId(): string {
  return judge ? judge.id : JUDGE_MODE === "model" ? "model" : "rule";
}

// ---------------------------------------------------------------- tools

function board(ctx: ModuleContext, caseState?: DeductionCaseState, migrateLegacy = false): ModuleOutcome {
  const playerId = playerIdOf(ctx.state, ctx.actorId);
  const h = holdingsOf(ctx, playerId, caseState, migrateLegacy);
  const solved = solvedOf(ctx, playerId, caseState, migrateLegacy);
  // 案卷第一次被打开时铺线：不挂在 tick 上，避免影响夜间密谋等既有流程的提案/事件计数。
  const seeds = seedAuthorPlots(ctx);
  if (seeds.length > 0) {
    return {
      ok: true,
      proposals: [...seeds, ...syncBoard(ctx, playerId, h, solved)],
      facts: [`案卷已铺开：新增 ${seeds.length} 条可调查的线（用「调查」去查）。`],
      ...(caseState ? { data: { solved: Object.fromEntries(solved), facts: h.facts } } : {}),
    };
  }
  const lines: string[] = [`【案卷】${CASE.title}`];

  lines.push(`线索（${h.evidence.length}）：${h.evidence.length ? h.evidence.map(nameOf).join("；") : "还没有查到任何线索"}`);
  if (h.facts.length > 0) lines.push(`已推出的结论：${h.facts.map(nameOf).join("；")}`);
  if (solved.size > 0) {
    lines.push(`已结案 ${solved.size} 题：${[...solved.keys()].map((q) => CASE.questions.find((x) => x.id === q)?.text ?? q).join("；")}`);
  }
  for (const q of CASE.questions) {
    lines.push(`问题 ${q.id}：${q.text}`);
    lines.push(`  可选答案：${q.answers.map((c) => `${c.label}（${c.id}）`).join("、")}`);
  }
  return ok(lines, syncBoard(ctx, playerId, h, solved), caseState ? { solved: Object.fromEntries(solved), facts: h.facts } : undefined);
}

const LinkArgs = z
  .object({
    ids: z.array(z.string().min(1)).max(4).optional(),
    caseState: CaseStateSchema.optional(),
    /** 只有服务端推理板端点会传 true；对话/LLM 工具调用拿不到投影，必须拒绝（#164 B4） */
    viaEndpoint: z.boolean().optional(),
    /** 端点首调用可只读迁移旧档 attrs（不写回） */
    migrateLegacy: z.boolean().optional(),
  })
  .strict();

function link(raw: unknown, ctx: ModuleContext): ModuleOutcome {
  const parsed = LinkArgs.safeParse(raw ?? {});
  if (!parsed.success) return fail("参数应为 { ids?: string[] }");
  // 双路径收口（#164 B4）：对话/LLM 调用没有运行时投影，写 attrs 会让答案回流到 /state
  if (parsed.data.viaEndpoint !== true) return ok(["推导请从推理板提交（打开推理板 → 推导线索）。"]);
  const caseState = caseStateFrom(raw);
  const migrateLegacy = parsed.data.migrateLegacy === true;
  const playerId = playerIdOf(ctx.state, ctx.actorId);
  const h = holdingsOf(ctx, playerId, caseState, migrateLegacy);
  const pool = new Set([...h.evidence, ...h.facts, ...(parsed.data.ids ?? [])]);

  const facts = [...h.facts];
  const newFacts: string[] = [];
  for (const rule of CASE.rules) {
    if (!rule.when.every((x) => pool.has(x))) continue;
    if (facts.includes(rule.concludes)) continue;
    facts.push(rule.concludes);
    newFacts.push(rule.concludes);
  }
  const nextHoldings: Holdings = { evidence: h.evidence, facts };
  const board = syncBoard(ctx, playerId, nextHoldings, solvedOf(ctx, playerId, caseState, migrateLegacy));
  const data = caseState ? { solved: Object.fromEntries(solvedOf(ctx, playerId, caseState, migrateLegacy)), facts } : undefined;
  if (newFacts.length === 0) return ok(["这些线索还凑不出新的结论。"], board, data);
  return ok([`推出：${newFacts.map(nameOf).join("；")}`], board, data);
}

const AccuseArgs = z
  .object({
    question: z.string().min(1),
    answer: z.string().min(1),
    caseState: CaseStateSchema.optional(),
    /** 只有服务端推理板端点会传 true（#164 B4） */
    viaEndpoint: z.boolean().optional(),
    /** 端点首调用时是否允许从 attrs 迁移旧档状态（只读迁移，不写回 attrs） */
    migrateLegacy: z.boolean().optional(),
  })
  .strict();

async function accuse(raw: unknown, ctx: ModuleContext): Promise<ModuleOutcome> {
  const parsed = AccuseArgs.safeParse(raw ?? {});
  if (!parsed.success) return fail("参数应为 { question, answer }");
  // 双路径收口（#164 B4）：只允许面板端点提交，避免 intent/tool 路径写 attrs 泄露答案
  if (parsed.data.viaEndpoint !== true) return ok(["指控请从推理板提交（打开推理板 → 提交指控）。"]);
  const { question, answer } = parsed.data;
  const q = CASE.questions.find((x) => x.id === question);
  if (!q) return fail(`没有这个问题：${question}`);
  // 答案必须是这道题自己的闭集：人物的题不能拿"动机"的回答来交
  if (!q.answers.some((a) => a.id === answer)) return fail(`「${answer}」不是这道题的可选答案`);

  const caseState = caseStateFrom(raw);
  const migrateLegacy = caseStateFrom(raw) !== undefined && parsed.data.migrateLegacy === true;
  const playerId = playerIdOf(ctx.state, ctx.actorId);
  // 已结案按「问题」分别记账：端点走运行时投影（A5），首调用可只读迁移旧档 attrs
  const solved = solvedOf(ctx, playerId, caseState, migrateLegacy);
  if (solved.has(question)) return ok(["这道题已经结了。"]);

  // 没有作者解的题直接报错：以前回退到 solutions[0] 会用错门槛（复审 P0-4）
  const sol = CASE.solutions.find((s) => s.question === question);
  if (!sol) return fail(`题 ${question} 没有作者解（案卷数据未接线）`);

  const h = holdingsOf(ctx, playerId, caseState, migrateLegacy);
  const req: JudgeRequest = {
    caseId: CASE.caseId,
    questionId: question,
    answerId: answer,
    holdings: h,
    candidates: q.answers,
    requirement: { minEvidence: sol.minEvidence, requiredFacts: sol.requiresFacts },
    budget: { timeoutMs: CASE.judge?.timeoutMs ?? 4000 },
  };

  const verdict: Verdict = await judgeFor(ctx).decide(req);

  if (verdict.kind === "confirmed") {
    solved.set(question, verdict.solutionId);
    // 答案只进 data（服务端落运行时投影），**任何路径都不再写 attrs**（A5/#164 B4）
    const proposals: Proposal[] = [];
    proposals.push(...syncBoard(ctx, playerId, h, solved));
    const remaining = CASE.solutions.some((s) => !solved.has(s.question));
    const tail = remaining ? "这题你解开了，但还有别的问号。" : "整起案子都说得通了。";
    return ok([`成立。${nameOf(answer)} —— ${tail}`], proposals, { solved: Object.fromEntries(solved) });
  }
  if (verdict.kind === "insufficient") {
    // 只提示"缺什么类型的前提"，不把结论名（等于答案）直接打出来
    const hintOf = (id: string): string => {
      if (id.startsWith("还差")) return id;
      const fact = CASE.facts.find((f) => f.id === id) as CaseFactWithHint | undefined;
      return fact?.hint ?? "还缺一条前提";
    };
    const data = caseState ? { solved: Object.fromEntries(solved), facts: h.facts } : undefined;
    return ok([`证据还不够：${verdict.missing.map(hintOf).join("；")}`], [], data);
  }
  if (verdict.kind === "contradicted") {
    // 模型给的 reason 只进审计：玩家文案必须由作者控制，避免幻觉/剧透。
    // 同时给出升级路径——这是"现在撑不住"，不是"永远错"。
    const data = caseState ? { solved: Object.fromEntries(solved), facts: h.facts } : undefined;
    return ok(["不成立。这个方向现在还撑不住——先补齐线索，再来一次。"], [], data);
  }
  return ok([`这条线索还判不了：${verdict.reason}`]);
}

// ---------------------------------------------------------------- module

const mod: Module = {
  async tool(name, args, ctx) {
    switch (name) {
      case "deduction.board":
        return board(ctx, caseStateFrom(args), migrateLegacyFrom(args));
      case "deduction.link":
        return link(args, ctx);
      case "deduction.accuse":
        return accuse(args, ctx);
      default:
        return { ok: false, proposals: [], error: { code: "E_TOOL_UNKNOWN", message: name } };
    }
  },

};

export default mod;
