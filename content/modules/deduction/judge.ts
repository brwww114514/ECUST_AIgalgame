/**
 * 推理引擎的判定层：**纯函数 + 可替换的判定器**。
 *
 * 设计要点（对齐 AGENTS.md 与《主线剧情机制方案》）：
 * - 真相是作者写死的数据（case.json），模型不参与判定；
 * - 判定器是一个接口（DeductionJudge），现在只有 rule 实现，
 *   将来要接「决策模型」时**只实现这个接口**，不动模块与前端；
 * - 无论判定器是谁，都必须受「闭集 + 证据门槛」约束（guardJudge），
 *   否则模型可以一句话把案子判了；
 * - 判定结果由服务端落**运行时投影**（不在 `WorldState.attrs` 里）；重放只读落库值，不再调模型。
 */

import { z } from "zod";

export interface CaseEvidence {
  id: string;
  name: string;
}
export interface CaseFact {
  id: string;
  name: string;
}
export interface CaseRule {
  id: string;
  /** 同时具备这些（证据或已推出的结论）才能触发 */
  when: string[];
  concludes: string;
}
export interface CaseSolution {
  id: string;
  question: string;
  answer: string;
  requiresFacts: string[];
  minEvidence: number;
}
export interface CaseQuestion {
  id: string;
  text: string;
  /** 这道题的可选答案（闭集，按题分组：人物的题只给人物，动机的题只给动机） */
  answers: CaseCandidate[];
}
export interface CaseCandidate {
  id: string;
  label: string;
}

export interface CaseFile {
  caseId: string;
  title: string;
  questions: CaseQuestion[];
  evidence: CaseEvidence[];
  facts: CaseFact[];
  rules: CaseRule[];
  solutions: CaseSolution[];
  /** 判定器策略：rule = 纯函数（默认）；model = 交给外部决策模型，失败回落 rule */
  judge?: { kind: "rule" | "model"; timeoutMs?: number; votes?: number };
}

/** 交给判定器的输入：只给「玩家已经掌握的东西」和「闭集候选」，不给真相。 */
export interface JudgeRequest {
  caseId: string;
  questionId: string;
  answerId: string;
  /** 玩家已掌握的证据 id / 已推出的结论 id */
  holdings: { evidence: string[]; facts: string[] };
  /** 闭集：模型只能在这几个候选里选 */
  candidates: CaseCandidate[];
  /** 作者给的门槛：模型不能绕过 */
  requirement: { minEvidence: number; requiredFacts: string[] };
  /** 预算：模型实现不得自行扩权 */
  budget: { timeoutMs: number };
}

export type Verdict =
  | { kind: "confirmed"; solutionId: string; via: "rule" | "model" }
  | { kind: "contradicted"; reason: string; via: "rule" | "model" }
  | { kind: "insufficient"; missing: string[]; via: "rule" | "model" }
  | { kind: "undecided"; reason: string; via: "rule" | "model" };

/**
 * 判定器接口 —— 未来「决策模型」就实现这个。
 * 约定：
 * 1. 只能返回 confirmed/contradicted/insufficient/undecided 之一；
 * 2. confirmed 时 solutionId 必须能在 caseFile.solutions 里找到，且 answer 与请求一致；
 * 3. 不得引用 holdings 之外的东西（guardJudge 会核对）；
 * 4. 允许慢、允许失败——失败就由 guardJudge 回落到 rule。
 */
export interface DeductionJudge {
  readonly id: string;
  decide(req: JudgeRequest): Promise<Verdict>;
}

/** 规则判定器：完全确定性，零模型调用。 */
export function makeRuleJudge(caseFile: CaseFile): DeductionJudge {
  return {
    id: "rule",
    async decide(req) {
      const sol = caseFile.solutions.find((s) => s.question === req.questionId && s.answer === req.answerId);
      if (!sol) {
        // 答案不在这道题的正确解里 → 明确判错（不是"证据不足"）
        const candidate = caseFile.questions.flatMap((q) => q.answers).find((c) => c.id === req.answerId);
        return {
          kind: "contradicted",
          reason: candidate ? `现有证据不支持「${candidate.label}」` : "这个答案不在可选项里",
          via: "rule",
        };
      }
      const missingFacts = sol.requiresFacts.filter((f) => !req.holdings.facts.includes(f));
      const missingEvidence =
        req.holdings.evidence.length >= sol.minEvidence
          ? []
          : [`还差 ${sol.minEvidence - req.holdings.evidence.length} 条线索`];
      if (missingFacts.length > 0 || missingEvidence.length > 0) {
        return { kind: "insufficient", missing: [...missingFacts, ...missingEvidence], via: "rule" };
      }
      return { kind: "confirmed", solutionId: sol.id, via: "rule" };
    },
  };
}

export interface JudgeAuditRecord {
  at: number;
  judgeId: string;
  request: JudgeRequest;
  verdict: Verdict;
  accepted: boolean;
  fallback?: Verdict;
  /** 模型判定器特有：三票明细与聚合结果 */
  votes?: Verdict[];
  aggregate?: "majority" | "tie";
  roomId?: string;
  /** 房间里的玩家 actor（投影按玩家隔离，#164 I2） */
  actorId?: string;
}

/** 判定器守门：闭集 + 证据门槛 + 失败回落。模型实现得再离谱也不会污染判定。 */
export function guardJudge(
  inner: DeductionJudge,
  fallback: DeductionJudge,
  caseFile: CaseFile,
  audit?: (r: JudgeAuditRecord) => void,
): DeductionJudge {
  return {
    id: `guarded(${inner.id})`,
    async decide(req) {
      let verdict: Verdict | null = null;
      try {
        verdict = await inner.decide(req);
      } catch {
        verdict = null;
      }
      if (verdict !== null && isAllowed(verdict, req, caseFile)) {
        audit?.({ at: Date.now(), judgeId: inner.id, request: req, verdict, accepted: true });
        return verdict;
      }
      const settled = await fallback.decide(req);
      audit?.({
        at: Date.now(),
        judgeId: inner.id,
        request: req,
        verdict: verdict ?? { kind: "undecided", reason: "判定器异常", via: "model" },
        accepted: false,
        fallback: settled,
      });
      // 被采用的回落结论单独记一条 accepted:true：
      // 运行时投影（A5）靠它从审计日志重建「问题 → 解」
      audit?.({
        at: Date.now(),
        judgeId: fallback.id,
        request: req,
        verdict: settled,
        accepted: true,
        fallback: settled,
      });
      return settled;
    },
  };
}

/**
 * 守门规则：模型只有两种输出会被采用——成立（且过门槛）和不成立。
 * - `insufficient` / `undecided` 一律回落规则判定：缺口提示必须是确定性的，
 *   模型没判出来就当它没说话，不能拿"模型觉得证据不足"糊弄玩家；
 * - `confirmed` 必须落在作者解里、且满足作者门槛。
 */
function isAllowed(verdict: Verdict, req: JudgeRequest, caseFile: CaseFile): boolean {
  if (verdict.kind === "contradicted") {
    // 「不成立」只有在答案确实不是作者解时才采纳：
    // 若玩家答的是正确方向、只是证据还不够，模型不能一句话把人劝退——
    // 回落规则判定会给出「还缺什么」，这就是升级路径。
    return !caseFile.solutions.some((s) => s.question === req.questionId && s.answer === req.answerId);
  }
  if (verdict.kind !== "confirmed") return false;
  const sol = caseFile.solutions.find((s) => s.id === verdict.solutionId);
  if (!sol) return false; // 编造的解
  if (sol.question !== req.questionId || sol.answer !== req.answerId) return false; // 偷换答案
  const missingFacts = sol.requiresFacts.filter((f) => !req.holdings.facts.includes(f));
  if (missingFacts.length > 0) return false; // 绕过作者门槛
  if (req.holdings.evidence.length < sol.minEvidence) return false;
  return true;
}

/**
 * 组装判定器：默认 rule；配置 judge.kind="model" 且外部注入了模型实现时，
 * 用 guadJudge 包一层（模型只做建议，规则兜底）。
 */
export function createJudge(
  caseFile: CaseFile,
  opts: { model?: DeductionJudge; audit?: (r: JudgeAuditRecord) => void } = {},
): DeductionJudge {
  const rule = makeRuleJudge(caseFile);
  if (caseFile.judge?.kind === "model" && opts.model) {
    return guardJudge(opts.model, rule, caseFile, opts.audit);
  }
  return rule;
}

// ---------------------------------------------------------------- 模型判定器（三票 + 审计）

export type JudgeChat = (req: {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
  roomId?: string;
  actorId?: string;
}) => Promise<{ raw: string; json?: unknown }>;

/**
 * 判定提示词：只给「玩家掌握的证据 + 闭集候选 + 作者门槛」，
 * 不给真相、不给玩家原话、不给历史判定（对齐总纲的盲评五条约束）。
 */
export function buildJudgePrompt(req: JudgeRequest, caseFile: CaseFile): { role: "system" | "user"; content: string }[] {
  const sol = caseFile.solutions.find((s) => s.question === req.questionId);
  const evidence = req.holdings.evidence.map((id) => `- ${caseFile.evidence.find((e) => e.id === id)?.name ?? id}`).join("\n") || "-（无）";
  const facts = req.holdings.facts.map((id) => `- ${caseFile.facts.find((f) => f.id === id)?.name ?? id}`).join("\n") || "-（无）";
  const candidates = req.candidates.map((c) => `- ${c.id}: ${c.label}`).join("\n");
  return [
    {
      role: "system",
      content: [
        "你是校园推理案的判定助手。你的任务不是找出真相，而是判断：玩家给出的指控，能否被玩家已经掌握的证据支持。",
        "规则：",
        "1. 只能从候选 id 里选答案，不能编造；",
        "2. 证据不足就返回 insufficient，不要猜；",
        "3. 只能引用下面列出的证据/结论，不能引入外部知识；",
        "4. 输出严格 JSON：{\"verdict\":\"confirmed|contradicted|insufficient|undecided\",\"solutionId\":\"...\",\"reason\":\"...\"}",
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `问题：${caseFile.questions.find((q) => q.id === req.questionId)?.text ?? req.questionId}`,
        `玩家的指控：${req.answerId}`,
        `候选：\n${candidates}`,
        `玩家已掌握的证据：\n${evidence}`,
        `玩家已推出的结论：\n${facts}`,
        `作者门槛：至少 ${sol?.minEvidence ?? 0} 条证据${(sol?.requiresFacts ?? []).length > 0 ? `，且需先推出 ${(sol?.requiresFacts ?? []).length} 条中间结论` : ""}`,
        "请只输出 JSON。",
      ].join("\n\n"),
    },
  ];
}

const ModelVerdictSchema = z.object({
  verdict: z.enum(["confirmed", "contradicted", "insufficient", "undecided"]),
  solutionId: z.string().max(96).optional(),
  reason: z.string().max(200).optional(),
});

/** 解析一票：坏输出 → null（由聚合当作废票），绝不让模型文本直接进世界 */
export function parseModelVerdict(json: unknown, raw: string): Verdict | null {
  let input: unknown = json;
  if (input === undefined || input === null) {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      input = JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
  const parsed = ModelVerdictSchema.safeParse(input);
  if (!parsed.success) return null;
  const v = parsed.data;
  if (v.verdict === "confirmed") {
    if (!v.solutionId) return null;
    return { kind: "confirmed", solutionId: v.solutionId, via: "model" };
  }
  if (v.verdict === "contradicted") {
    return { kind: "contradicted", reason: v.reason ?? "证据不支持", via: "model" };
  }
  if (v.verdict === "insufficient") {
    return { kind: "insufficient", missing: [], via: "model" };
  }
  return { kind: "undecided", reason: v.reason ?? "模型未给出结论", via: "model" };
}

/** 三票聚合：同 kind+solutionId 达到多数才采用，否则 undecided（宁可不判，也不猜） */
export function aggregateVotes(votes: Verdict[]): { verdict: Verdict; aggregate: "majority" | "tie" } {
  const keyOf = (v: Verdict) =>
    v.kind === "confirmed" ? `confirmed:${v.solutionId}` : v.kind === "contradicted" ? "contradicted" : v.kind;
  const counts = new Map<string, number>();
  for (const v of votes) counts.set(keyOf(v), (counts.get(keyOf(v)) ?? 0) + 1);
  const need = Math.floor(votes.length / 2) + 1;
  for (const [key, n] of counts) {
    if (n >= need) {
      const head = votes.find((v) => keyOf(v) === key)!;
      return { verdict: head, aggregate: "majority" };
    }
  }
  return { verdict: { kind: "undecided", reason: "三票不一致", via: "model" }, aggregate: "tie" };
}

export interface ModelJudgeOptions {
  chat: JudgeChat;
  caseFile: CaseFile;
  votes?: number;
  timeoutMs?: number;
  roomId?: string;
  actorId?: string;
  audit?: (r: JudgeAuditRecord) => void;
}

/** 模型判定器：k 票并行、temperature=0，聚合后交给 guardJudge 守门 */
export function makeModelJudge(opts: ModelJudgeOptions): DeductionJudge {
  const k = Math.max(1, opts.votes ?? 3);
  return {
    id: "model",
    async decide(req) {
      const messages = buildJudgePrompt(req, opts.caseFile);
      const settled = await Promise.allSettled(
        Array.from({ length: k }, () =>
          Promise.race([
            opts.chat({
              messages,
              json: true,
              temperature: 0,
              maxTokens: 400,
              ...(opts.roomId ? { roomId: opts.roomId } : {}),
              ...(opts.actorId ? { actorId: opts.actorId } : {}),
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("judge timeout")), opts.timeoutMs ?? 4000).unref?.(),
            ),
          ]),
        ),
      );
      const votes: Verdict[] = [];
      for (const r of settled) {
        if (r.status !== "fulfilled") continue;
        const v = parseModelVerdict(r.value.json, r.value.raw);
        if (v) votes.push(v);
      }
      if (votes.length === 0) {
        opts.audit?.({
          at: Date.now(),
          judgeId: "model",
          request: req,
          verdict: { kind: "undecided", reason: "全部票无效", via: "model" },
          accepted: false,
          ...(opts.roomId ? { roomId: opts.roomId } : {}),
        });
        return { kind: "undecided", reason: "模型判定不可用", via: "model" };
      }
      const { verdict, aggregate } = aggregateVotes(votes);
      opts.audit?.({
        at: Date.now(),
        judgeId: "model",
        request: req,
        verdict,
        accepted: false, // 由 guardJudge 复核后另行记录
        votes,
        aggregate,
        ...(opts.roomId ? { roomId: opts.roomId } : {}),
      });
      return verdict;
    },
  };
}