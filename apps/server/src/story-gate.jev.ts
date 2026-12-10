/**
 * b4 影子门：Jev（OpenRouter Decisions API）调用与答案校验。
 *
 * 6 个问题的答案先当 unknown，用 zod 校验；任何超时/非 2xx/schema 失败都由上层
 * 转成 `ok:false, decision:"hold"`。key 只从 env/文件读，不写进代码/日志。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { GateContext } from "./story-gate.context.ts";

export const JEV_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
export const DEFAULT_JEV_MODEL = "typesafe/jev-1.14";
export const DEFAULT_STORY_GATE_TIMEOUT_MS = 20_000;

export type GateDecision = "advance" | "hold";

export type GateQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type GateQuestions = Record<string, GateQuestion>;

export const GATE_QUESTIONS: GateQuestions = {
  approach: {
    type: "choice",
    instructions:
      "只判断当前在场、已认识的白晓通或马骁是否有足够理由主动来交换信息。b4 尚未发生，未知或互相冲突时取 hold。",
    criteria: {
      advance: "至少一位符合条件的 NPC 有具体且可信的接近理由：已收到可核实线索或切实帮助，且没有明确的背叛、欺骗、威胁或未履约。",
      hold: "没有已完成的实质行动，或存在明确负信行为，或证据相互冲突。礼貌、承诺、旁听和自称做过事情均不充分。",
    },
  },
  gave_real_lead: {
    type: "noul",
    instructions: "只评估白晓通是否实际收到可核实的真线索；把线索来源和交付动作分开，不根据口气判断真假。",
    criteria: { true: "明确交付且与已知观察或可信记录相符", false: "未交付、无法核对或被证据反驳" },
  },
  helped_ma: {
    type: "noul",
    instructions: "只评估马骁是否实际受益；建议或保护只有确认采取行动并产生具体效果时才算。",
    criteria: { true: "有已完成动作和具体收益", false: "只有提议、安慰、条件、未履约或无法确定结果" },
  },
  bad_faith: {
    type: "noul",
    instructions: "只评估能从输入确认的背叛、蓄意欺骗、威胁、公开羞辱或承诺到期未履行；区别引用别人的话、玩笑和实际行为。",
    criteria: { true: "明确负信行为或已到期未履约", false: "无相应证据，或仅转述别人说过的话" },
  },
  rapport_bai: {
    type: "score",
    instructions: "白晓通现在有多少理由主动交流？无该 NPC 或证据不足给 0，不推断内心。",
    criteria: ["未见实质进展", "有具体理由交换信息", "有可信行动支持进一步交流"],
  },
  rapport_ma: {
    type: "score",
    instructions: "马骁现在有多少理由主动交流？无该 NPC 或证据不足给 0，不推断内心。",
    criteria: ["未见实质进展", "有具体理由交换信息", "有可信行动支持进一步交流"],
  },
};

const ChoiceAnswerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string().min(1),
  confidence: z.number().min(0).max(1),
  probabilities: z.record(z.number().min(0).max(1)),
});
const NoulAnswerSchema = z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) });
const ScoreAnswerSchema = z.object({
  type: z.literal("score"),
  score: z.number(),
  confidence: z.number().min(0).max(1),
  probabilities: z.record(z.number().min(0).max(1)),
  legend: z.record(z.string()).optional(),
});

export const DecisionResponseSchema = z
  .object({
    id: z.string().optional(),
    model: z.string().min(1),
    provider: z.string().optional(),
    answers: z.record(z.unknown()),
    usage: z
      .object({
        input_tokens: z.number().nonnegative().optional(),
        output_tokens: z.number().nonnegative().optional(),
        cost: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export interface JevUsage {
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
}

export interface JevDecision {
  answers: Record<string, unknown>;
  usage?: JevUsage;
  model?: string;
}

export class JevCallError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
    this.name = "JevCallError";
  }
}

export interface GateAnswers {
  approach: z.infer<typeof ChoiceAnswerSchema>;
  gaveRealLead: z.infer<typeof NoulAnswerSchema>;
  helpedMa: z.infer<typeof NoulAnswerSchema>;
  badFaith: z.infer<typeof NoulAnswerSchema>;
  rapportBai: z.infer<typeof ScoreAnswerSchema>;
  rapportMa: z.infer<typeof ScoreAnswerSchema>;
}

function checkDistribution(name: string, probabilities: Record<string, number>): void {
  const entries = Object.entries(probabilities);
  if (entries.length === 0) throw new JevCallError("schema", `${name} 概率为空`);
  const total = entries.reduce((sum, [, value]) => sum + value, 0);
  if (Math.abs(total - 1) > 0.03) throw new JevCallError("schema", `${name} 概率和不在 1±0.03`);
}

function parseAnswer<T>(name: string, raw: unknown, schema: z.ZodType<T>): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new JevCallError("schema", `答案 ${name} 形状不合法`);
  return result.data;
}

/** 把 answers 映射成稳定字段并检查闭集/概率分布/分数范围；任何一项不合法都走 hold。 */
export function parseGateAnswers(raw: unknown): GateAnswers {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new JevCallError("schema", "answers 不是对象");
  }
  const answers = raw as Record<string, unknown>;
  const approach = parseAnswer("approach", answers.approach, ChoiceAnswerSchema);
  if (approach.choice !== "advance" && approach.choice !== "hold") {
    throw new JevCallError("schema", `approach 未知选项 ${approach.choice}`);
  }
  checkDistribution("approach", approach.probabilities);
  const keys = Object.keys(approach.probabilities).sort();
  if (keys.length !== 2 || keys[0] !== "advance" || keys[1] !== "hold") {
    throw new JevCallError("schema", "approach 概率必须只含 advance/hold");
  }

  const gaveRealLead = parseAnswer("gave_real_lead", answers.gave_real_lead, NoulAnswerSchema);
  const helpedMa = parseAnswer("helped_ma", answers.helped_ma, NoulAnswerSchema);
  const badFaith = parseAnswer("bad_faith", answers.bad_faith, NoulAnswerSchema);
  const rapportBai = parseAnswer("rapport_bai", answers.rapport_bai, ScoreAnswerSchema);
  const rapportMa = parseAnswer("rapport_ma", answers.rapport_ma, ScoreAnswerSchema);
  checkDistribution("rapport_bai", rapportBai.probabilities);
  checkDistribution("rapport_ma", rapportMa.probabilities);
  for (const [name, answer] of [
    ["rapport_bai", rapportBai],
    ["rapport_ma", rapportMa],
  ] as const) {
    // 1.13 是 0/1/2 整数档；1.14 返回 0..2 的期望值（连续小数），两种都接受。
    if (!Number.isFinite(answer.score) || answer.score < 0 || answer.score > 2) {
      throw new JevCallError("schema", `${name} 分数必须是 0..2 的有限数`);
    }
  }

  return { approach, gaveRealLead, helpedMa, badFaith, rapportBai, rapportMa };
}

export interface GateVerdict {
  decision: GateDecision;
  blockers: string[];
}

/** 先落一条简单、可解释的 policy：模型置信度 + 正向信号 + 明确负信。 */
export function evaluateGatePolicy(answers: GateAnswers, presentTargets: readonly string[]): GateVerdict {
  const signals = {
    choice: answers.approach.choice,
    confidence: answers.approach.confidence,
    gaveRealLead: answers.gaveRealLead.noul,
    helpedMa: answers.helpedMa.noul,
    badFaith: answers.badFaith.noul,
    rapportBai: answers.rapportBai.score,
    rapportMa: answers.rapportMa.score,
  };
  const blockers: string[] = [];
  if (signals.choice !== "advance") blockers.push("model_hold");
  if (signals.confidence < 0.7) blockers.push("confidence_below_minimum");
  // 1.13 的 rapport 是整数档，1.14 是 0..2 期望值；沿用 >=1 作为 band 边界（1 = 至少进入"有理由交流"档）。
  const positive =
    (presentTargets.includes("npc_bai") && (signals.gaveRealLead >= 0.55 || signals.rapportBai >= 1)) ||
    (presentTargets.includes("npc_ma") && (signals.helpedMa >= 0.55 || signals.rapportMa >= 1));
  if (signals.badFaith >= 0.4) blockers.push("bad_faith");
  if (!positive) blockers.push("no_positive_signal");
  return { decision: blockers.length > 0 ? "hold" : "advance", blockers };
}

export interface JevClient {
  decide(context: GateContext, questions: GateQuestions): Promise<JevDecision>;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** key 只从 env / 文件读；返回 undefined 时上层按 hold 处理，不落日志。 */
export function resolveJevKey(keyFile?: string): string | undefined {
  const fromEnv = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const file = keyFile?.trim() || path.join(homedir(), ".config", "openrouter", "api_key");
  try {
    const line = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find((value) => value.length > 0 && !value.startsWith("#"));
    return line?.replace(/^OPENROUTER_API_KEY=/, "").trim() || undefined;
  } catch {
    return undefined;
  }
}

export class OpenRouterDecisionsClient implements JevClient {
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly keyFile?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { model?: string; timeoutMs?: number; keyFile?: string; fetchImpl?: typeof fetch } = {}) {
    this.model = opts.model ?? DEFAULT_JEV_MODEL;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_STORY_GATE_TIMEOUT_MS;
    this.keyFile = opts.keyFile;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async decide(context: GateContext, questions: GateQuestions): Promise<JevDecision> {
    const key = resolveJevKey(this.keyFile);
    if (!key) throw new JevCallError("no_key", "未配置 OPENROUTER_API_KEY");
    let response: Response;
    try {
      response = await this.fetchImpl(JEV_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "X-Title": "ECUST b4 shadow gate",
        },
        body: JSON.stringify({ model: this.model, state: context, questions }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch (error) {
      throw new JevCallError(isTimeout(error) ? "timeout" : "transport", "Jev 请求失败");
    }
    if (!response.ok) throw new JevCallError(`http_${response.status}`, `HTTP ${response.status}`);
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new JevCallError("schema", "Jev 返回不是 JSON");
    }
    const parsed = DecisionResponseSchema.safeParse(raw);
    if (!parsed.success) throw new JevCallError("schema", "Jev 返回形状不合法");
    return {
      answers: parsed.data.answers,
      ...(parsed.data.usage ? { usage: parsed.data.usage } : {}),
      model: parsed.data.model,
    };
  }
}

export function failureReasonOf(error: unknown): string {
  if (error instanceof JevCallError) return error.kind;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "schema";
  if (isTimeout(error)) return "timeout";
  return "transport";
}
