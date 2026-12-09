/**
 * 模型判定器（三票 + 审计）：从 judge.ts 拆出，保证单文件 ≤300 行（#166 复审 P2-8）。
 */
import { z } from "zod";
import type {
  CaseFile,
  DeductionJudge,
  JudgeAuditRecord,
  JudgeRequest,
  Verdict,
} from "./judge.ts";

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