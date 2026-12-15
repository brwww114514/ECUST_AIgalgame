/**
 * G3.1d 候选丙：把诊断实验里固定的请求/解码/转移收敛为单一内部接口，供后续生产调用。
 *
 * 复用而非复制：A/B 取 v3.1 原题对象，X 取 v4 题对象，state 沿用 buildV4Context，
 * support 与冻结脚本逐字一致。本题只做离线实现，不接生产路由、不注册状态。
 */

import { T3_QUESTIONS } from "./closed-stacks-t3.ts";
import {
  V4_QUESTIONS,
  V4_X_OPTIONS,
  buildV4Context,
  optionState,
  type V4Answer,
  type V4Context,
  type V4ContextInput,
} from "./closed-stacks-t3-v4.ts";

export type CandidatePoint = "A" | "B";
/** 只保留空串/单点；合齐时由转移清空，不会出现 AB。 */
export type CandidatePrior = "" | CandidatePoint;
export type CandidateResult = "unchanged" | "partial" | "complete" | "clarify" | "conflict";
export type CandidateQuestionKey = "A" | "B" | "X" | "support";

export const CANDIDATE_AB_OPTIONS = Object.freeze(["hit", "miss"] as const);
export const CANDIDATE_X_OPTIONS = V4_X_OPTIONS;
export const CANDIDATE_SUPPORT_OPTIONS = Object.freeze(["hit", "miss"] as const);
export const CANDIDATE_QUESTION_KEYS = Object.freeze(["A", "B", "X", "support"] as const);
export const CANDIDATE_CALIBRATION = Object.freeze({ pointThreshold: 0.7, xThreshold: 0.5 });

/** 冻结脚本原文；不得改写，回放依赖其摘要。 */
export const CANDIDATE_SUPPORT_QUESTION = Object.freeze({
  type: "choice",
  instructions:
    "判断本句的进入行为是否有明确的本案指向：明确说出进馆/侧门，或把借用本人的卡与进入直接相连，即有；若只用泛指进入，则要求紧邻上一轮玩家确实在问这次刷卡或进馆；单独无前文、仅 NPC 自述、换到别处或闲聊即无。",
  criteria: {
    hit: "本句对进入有明确的本案指向，或上轮玩家确实在问这次刷卡/进馆。",
    miss: "泛泛指进入且无紧邻玩家在问本案；或仅 NPC 自述、换场、闲聊、无前文。",
  },
} as const);

/** 题名/顺序固定 A,B,X,support；旧实验摘要以此为准。 */
export const CANDIDATE_QUESTIONS = Object.freeze({
  A: T3_QUESTIONS.a,
  B: T3_QUESTIONS.b,
  X: V4_QUESTIONS.X,
  support: CANDIDATE_SUPPORT_QUESTION,
});

export interface CandidateRequest {
  state: V4Context;
  questions: typeof CANDIDATE_QUESTIONS;
}

/** 称呼由调用方给（林晓/陈默），其余仍走 buildV4Context 的连续后缀与屏障规则。 */
export function buildCandidateRequest(input: V4ContextInput): CandidateRequest {
  return { state: buildV4Context(input), questions: CANDIDATE_QUESTIONS };
}

export type CandidateAnswers = Record<CandidateQuestionKey, V4Answer>;

export type CandidateDecode =
  | { ok: true; answers: CandidateAnswers }
  | { ok: false; code: "invalid_response"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeAnswer(raw: unknown, options: readonly string[]): V4Answer | string {
  if (!isRecord(raw)) return "answer is not an object";
  if (raw.type !== undefined && raw.type !== "choice") return "type must be choice";
  if (typeof raw.choice !== "string" || !options.includes(raw.choice)) return "bad choice";
  if (!isRecord(raw.probabilities)) return "probabilities missing";
  const keys = Object.keys(raw.probabilities).sort();
  if (keys.join(",") !== [...options].sort().join(",")) return "probabilities must have exactly the options";
  const probs: Record<string, number> = {};
  for (const option of options) {
    const value = raw.probabilities[option];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return "bad probability";
    probs[option] = value;
  }
  const sum = options.reduce((acc, o) => acc + probs[o]!, 0);
  const tolerance = options.length * 0.005 + 1e-6;
  if (Math.abs(sum - 1) > tolerance) return "probability sum is not a distribution";
  const max = Math.max(...options.map((o) => probs[o]!));
  if (probs[raw.choice]! !== max) return "choice is not the maximum option";
  if (raw.confidence !== undefined && (typeof raw.confidence !== "number" || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1)) return "bad confidence";
  return { choice: raw.choice, probabilities: probs };
}

/** 严格解码：恰好 A,B,X,support；枚举/分布/最大项/confidence 全部校验，坏包统一 invalid_response。 */
export function decodeCandidateAnswers(raw: unknown): CandidateDecode {
  if (!isRecord(raw)) return { ok: false, code: "invalid_response", message: "answers is not an object" };
  if (Object.keys(raw).sort().join(",") !== [...CANDIDATE_QUESTION_KEYS].sort().join(",")) {
    return { ok: false, code: "invalid_response", message: "answers must have exactly A, B, X, support" };
  }
  const out: Partial<CandidateAnswers> = {};
  for (const key of CANDIDATE_QUESTION_KEYS) {
    const answer = decodeAnswer(raw[key], key === "support" ? CANDIDATE_SUPPORT_OPTIONS : key === "X" ? CANDIDATE_X_OPTIONS : CANDIDATE_AB_OPTIONS);
    if (typeof answer === "string") return { ok: false, code: "invalid_response", message: `${key}: ${answer}` };
    out[key] = answer;
  }
  return { ok: true, answers: out as CandidateAnswers };
}

/** 选项级三态：平局或低于阈值未决；A/B/support 用 .70，X 用 .50。 */
function stateOf(answer: V4Answer, options: readonly string[], threshold: number): string {
  return optionState(answer, options, threshold);
}

export interface CandidateDistributions {
  A: V4Answer;
  B: V4Answer;
  X: V4Answer;
  support: V4Answer;
}

export interface CandidateTransition {
  result: CandidateResult;
  /** 合齐清空；否则仍只含单点。 */
  points: CandidatePrior;
  /** 本轮新增（已去掉 prior）；与原始分布分开返回。 */
  added: CandidatePoint[];
  hitThisRound: "" | "A" | "B" | "AB";
  distributions: CandidateDistributions;
}

/**
 * 丙的转移：X 全局优先；B 必须与 support 同为 hit，support 不影响 A；
 * 重复点不增长；无增长时未决才澄清，否则保留旧点；合齐清空。
 */
export function transitionCandidate(prior: CandidatePrior, answers: CandidateAnswers): CandidateTransition {
  if (prior !== "" && prior !== "A" && prior !== "B") throw new Error("bad prior");
  const distributions: CandidateDistributions = { A: answers.A, B: answers.B, X: answers.X, support: answers.support };
  const x = stateOf(answers.X, CANDIDATE_X_OPTIONS, CANDIDATE_CALIBRATION.xThreshold);
  if (x === "reverse" || x === "deny") return { result: "conflict", points: prior, added: [], hitThisRound: "", distributions };
  if (x === "undecided") return { result: "clarify", points: prior, added: [], hitThisRound: "", distributions };
  const a = stateOf(answers.A, CANDIDATE_AB_OPTIONS, CANDIDATE_CALIBRATION.pointThreshold);
  const b = stateOf(answers.B, CANDIDATE_AB_OPTIONS, CANDIDATE_CALIBRATION.pointThreshold);
  const support = stateOf(answers.support, CANDIDATE_SUPPORT_OPTIONS, CANDIDATE_CALIBRATION.pointThreshold);
  const got = new Set<string>(prior);
  if (a === "hit") got.add("A");
  if (b === "hit" && support === "hit") got.add("B");
  const grew = got.size > (prior === "" ? 0 : 1);
  if (!grew) {
    const clarify = a === "undecided" || b === "undecided" || (b === "hit" && support === "undecided");
    return { result: clarify ? "clarify" : "unchanged", points: prior, added: [], hitThisRound: "", distributions };
  }
  const added = [...got].filter((p) => !prior.includes(p)).sort() as CandidatePoint[];
  const complete = got.size === 2;
  return {
    result: complete ? "complete" : "partial",
    points: complete ? "" : got.has("A") ? "A" : "B",
    added,
    hitThisRound: added.join("") as "" | "A" | "B" | "AB",
    distributions,
  };
}

/**
 * 与 `StoryJudge` / `JevClient.decide` 同形的调用面：两个入参、返回 `{ answers }`
 * 信封。真实客户端还会带 `model` / `usage`，结构上可赋给这里；测试替身若只返回
 * 裸四键会直接编译失败，避免再把“答案对象”误当成整个响应。
 */
export interface CandidateJudge {
  decide(state: Record<string, unknown>, questions: Record<string, unknown>): Promise<{ answers: Record<string, unknown> }>;
}

export type CandidateDecision =
  | { ok: true; request: CandidateRequest; answers: CandidateAnswers }
  | { ok: false; code: "timeout" | "invalid_response" | "unavailable" };

/**
 * 单次 judge：不重试；坏包/schema 与传输超时、不可用分开。
 * 客户端错误按 kind 映射（与 t3 的约定一致）。
 *
 * 真实传输（OpenRouterDecisionsClient / StoryJudge.decide）返回的是
 * `{answers, model?, usage?}` 信封，而不是裸四键；这里只解码 `raw.answers`。
 * 缺失 answers、空对象、裸四键、非对象一律 invalid_response，避免把
 * 传输层结构直接当答案、也避免吞掉上游把信封写错的情况。
 */
export async function decideCandidate(judge: CandidateJudge, input: V4ContextInput): Promise<CandidateDecision> {
  const request = buildCandidateRequest(input);
  let raw: unknown;
  try {
    // V4Context 是 interface，不带字符串索引签名；这里只做一次显式上抛，
    // 调用面仍与 StoryJudge 的 Record 入参保持一致。
    raw = await judge.decide(
      request.state as unknown as Record<string, unknown>,
      request.questions as unknown as Record<string, unknown>,
    );
  } catch (error) {
    const kind = typeof (error as { kind?: unknown })?.kind === "string" ? String((error as { kind: string }).kind) : "";
    const code = kind === "timeout" ? "timeout" : kind === "schema" ? "invalid_response" : "unavailable";
    return { ok: false, code };
  }
  const answersRaw = isRecord(raw) ? raw.answers : undefined;
  if (!isRecord(answersRaw) || Object.keys(answersRaw).length === 0) {
    return { ok: false, code: "invalid_response" };
  }
  const decoded = decodeCandidateAnswers(answersRaw);
  if (!decoded.ok) return { ok: false, code: "invalid_response" };
  return { ok: true, request, answers: decoded.answers };
}
