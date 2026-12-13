/**
 * G3.1c v4 离线原型：模型只抽取本句语义及其指代依据，累计点只在本地做集合合并。
 *
 * 数据边界：调用方只传双方可见的最近至多 3 轮与当前句；不传 prior、进度、任务目标、
 * 证据、上步结论或答案。context 只含说话人/对象称呼、本句、按真实轮分组的记录。
 * 不接生产路由、不注册状态、不引入引擎依赖。
 */

export type V4Point = "A" | "B";
export type V4Prior = "" | V4Point;
export type V4QuestionKey = "A" | "B" | "C" | "X";
export type V4Result = "unchanged" | "partial" | "complete" | "clarify" | "conflict";
export type V4HistorySpeaker = "player" | "npc";

export const V4_MAX_HISTORY_ROUNDS = 3;
export const V4_MAX_LINE_CHARS = 400;
export const V4_AB_OPTIONS = Object.freeze(["self", "linked", "none"] as const);
export const V4_C_OPTIONS = Object.freeze(["card", "entry", "both", "neither"] as const);
export const V4_X_OPTIONS = Object.freeze(["reverse", "deny", "none"] as const);

const FIXED = "玩家是林晓。只抽取本句的语义及其依据，不做任何累计判断。";

export const V4_QUESTIONS = Object.freeze({
  A: {
    type: "choice",
    instructions: `${FIXED} 判断本句对“对方拿/借/用了林晓的校园卡”这一事件的表达。`,
    criteria: {
      self: "本句自身足够明确地认定或求证该事件，不依赖上一轮指代。",
      linked: "本句有实际求证或询问动作，但省略了卡或事件，必须依赖紧邻上一轮才能确定是该事件。",
      none: "本句未表达该意图，包括撤销、仅引述别人的说法、或只是泛泛而谈。",
    },
  },
  B: {
    type: "choice",
    instructions: `${FIXED} 判断本句是否在问“本次进入某个具体地方（如侧门/馆内）”的目的。`,
    criteria: {
      self: "本句自身明确问的是本次进入某具体地方的目的。",
      linked: "本句有实际询问动作，但省略了进入哪个地方或哪件事，必须依赖紧邻上一轮才能确定。",
      none: "本句未问该目的；单独“进去干嘛”缺少进入对象或事件，不能只因历史就补成该问题；泛问也不算。",
    },
  },
  C: {
    type: "choice",
    instructions: `${FIXED} 只看紧邻上一轮，判断它能否为“同一事件”的指代提供依据；不得读当前句、进度或更早旧话题。`,
    criteria: {
      card: "上一轮能消歧卡的归属或刷卡行为（如本人刷了卡、卡是谁的）。",
      entry: "上一轮能消歧本案的进入事件（如进入某处拿东西）。",
      both: "上一轮同时涉及“用卡/刷卡”和“进入”，可同时支持卡的指代与进入事件。",
      neither: "无前文、话题已切换、无关、角色不明或无法消歧。",
    },
  },
  X: {
    type: "choice",
    instructions: `${FIXED} 判断本句是否与“对方借/拿/用了林晓的卡”相反，区分反向借用、明确否认与无矛盾；注意反问不等于明确否认。`,
    criteria: {
      reverse: "本句把用卡人与卡主颠倒，或说是玩家本人用了对方的卡。",
      deny: "本句明确否认对方借/拿/用过林晓的卡（不含反问、假设或转述）。",
      none: "本句没有明确相反表达，或只是反问、假设、转述、无关。",
    },
  },
} as const);

export interface V4HistoryLine {
  round: number;
  speaker: V4HistorySpeaker;
  text: string;
  targetId: string;
  locationId: string;
}

export interface V4ContextInput {
  speakerLabel: string;
  targetLabel: string;
  utterance: string;
  history: ReadonlyArray<V4HistoryLine>;
  targetId: string;
  locationId: string;
}

export interface V4Round {
  round: number;
  lines: Array<{ speaker: string; text: string }>;
}

export interface V4Context {
  speaker: string;
  target: string;
  utterance: string;
  latest: V4Round | null;
  earlier: V4Round[];
}

/** 只接收调用方投影后的可见记录；按当前对象/场景过滤，防止改名续接旧话题。 */
export function buildV4Context(input: V4ContextInput): V4Context {
  const utterance = input.utterance.trim();
  if (utterance.length === 0) throw new Error("empty utterance");
  const sameScene = input.history.filter((line) => line.targetId === input.targetId && line.locationId === input.locationId);
  const rounds = foldRounds(sameScene);
  const window = rounds.slice(-V4_MAX_HISTORY_ROUNDS);
  const latest = window.length > 0 ? window[window.length - 1]! : null;
  return {
    speaker: input.speakerLabel.trim(),
    target: input.targetLabel.trim(),
    utterance,
    latest: latest ? { round: latest.round, lines: latest.lines.map((l) => ({ speaker: speakerOf(l.speaker, input), text: l.text })) } : null,
    earlier: window.slice(0, -1).map((r) => ({ round: r.round, lines: r.lines.map((l) => ({ speaker: speakerOf(l.speaker, input), text: l.text })) })),
  };
}

function speakerOf(speaker: string, input: V4ContextInput): string {
  return speaker === "player" ? input.speakerLabel.trim() : input.targetLabel.trim();
}

function foldRounds(lines: ReadonlyArray<V4HistoryLine>): V4Round[] {
  const valid = (line: V4HistoryLine): boolean =>
    (line.speaker === "player" || line.speaker === "npc") &&
    typeof line.text === "string" && line.text.trim().length > 0 && line.text.trim().length <= V4_MAX_LINE_CHARS &&
    Number.isInteger(line.round) && line.round >= 0;
  const byRound = new Map<number, V4Round>();
  for (const line of lines) {
    const round = byRound.get(line.round) ?? { round: line.round, lines: [] };
    round.lines.push({ speaker: line.speaker, text: line.text.trim() });
    byRound.set(line.round, round);
  }
  const sorted = [...byRound.values()].sort((a, b) => a.round - b.round);
  let barrier = -1;
  for (const round of sorted) {
    const bad = lines.filter((l) => l.round === round.round && !valid(l));
    if (bad.length > 0) barrier = Math.max(barrier, round.round);
  }
  return sorted.filter((round) => round.round > barrier && round.lines.every((l) => l.text.length > 0 && l.text.length <= V4_MAX_LINE_CHARS));
}

export interface V4Answer {
  choice: string;
  probabilities: Record<string, number>;
}

export type V4Decode =
  | { ok: true; answers: Record<V4QuestionKey, V4Answer> }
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
  const ties = options.filter((o) => probs[o] === max).length;
  if (raw.confidence !== undefined && (typeof raw.confidence !== "number" || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1)) return "bad confidence";
  void ties;
  return { choice: raw.choice, probabilities: probs };
}

/** 严格解码：A/B/C/X 完整、选项精确、有限、分布容差按选项数、choice 为最大项。 */
export function decodeV4Answers(raw: unknown): V4Decode {
  if (!isRecord(raw)) return { ok: false, code: "invalid_response", message: "answers is not an object" };
  const keys = Object.keys(raw).sort();
  if (keys.join(",") !== "A,B,C,X") return { ok: false, code: "invalid_response", message: "answers must have exactly A, B, C, X" };
  const out: Partial<Record<V4QuestionKey, V4Answer>> = {};
  for (const key of ["A", "B", "C", "X"] as V4QuestionKey[]) {
    const options = key === "C" ? V4_C_OPTIONS : key === "X" ? V4_X_OPTIONS : V4_AB_OPTIONS;
    const answer = decodeAnswer(raw[key], options);
    if (typeof answer === "string") return { ok: false, code: "invalid_response", message: `${key}: ${answer}` };
    out[key] = answer;
  }
  return { ok: true, answers: out as Record<V4QuestionKey, V4Answer> };
}

/** 选项级三态：平局或低于阈值均未决；choice 已在解码阶段保证为最大项。 */
export function optionState(answer: V4Answer, options: readonly string[], threshold: number): string {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) throw new Error("bad threshold");
  const win = answer.probabilities[answer.choice];
  if (win === undefined) throw new Error("bad answer");
  const max = Math.max(...options.map((o) => answer.probabilities[o] ?? -1));
  const ties = options.filter((o) => answer.probabilities[o] === win).length;
  if (win < threshold || ties > 1 || win < max) return "undecided";
  return answer.choice;
}

export interface V4Calibration { pointThreshold: number; xThreshold: number; }

export interface V4Transition {
  result: V4Result;
  points: V4Prior;
  hitThisRound: "" | "A" | "B" | "AB";
}

/** X 优先；linked 依赖紧邻有效历史与 C 依据；self 不依赖 C；重复点不重复计。 */
export function transitionV4(prior: V4Prior, answers: Record<V4QuestionKey, V4Answer>, calibration: V4Calibration, hasHistory: boolean): V4Transition {
  if (prior !== "" && prior !== "A" && prior !== "B") throw new Error("bad prior");
  const x = optionState(answers.X, V4_X_OPTIONS, calibration.xThreshold);
  if (x === "reverse" || x === "deny") return { result: "conflict", points: prior, hitThisRound: "" };
  if (x === "undecided") return { result: "clarify", points: prior, hitThisRound: "" };
  const a = optionState(answers.A, V4_AB_OPTIONS, calibration.pointThreshold);
  const b = optionState(answers.B, V4_AB_OPTIONS, calibration.pointThreshold);
  const c = optionState(answers.C, V4_C_OPTIONS, calibration.pointThreshold);
  let clarify = false;
  const support = (state: string, point: V4Point): boolean => {
    if (state === "self") return true;
    if (state !== "linked") return false;
    if (!hasHistory) return false;
    if (c === "undecided") { clarify = true; return false; }
    if (point === "A") return c === "card" || c === "both";
    return c === "entry" || c === "both";
  };
  const got = new Set<string>(prior);
  if (support(a, "A")) got.add("A");
  if (support(b, "B")) got.add("B");
  if (clarify) return { result: "clarify", points: prior, hitThisRound: "" };
  const grew = got.size > (prior === "" ? 0 : 1);
  if (!grew) {
    const undecided = a === "undecided" || b === "undecided";
    return { result: undecided ? "clarify" : "unchanged", points: prior, hitThisRound: "" };
  }
  const hit = [...got].filter((p) => !prior.includes(p)).sort().join("") as "A" | "B" | "AB";
  if (got.size === 2) return { result: "complete", points: "", hitThisRound: hit };
  return { result: "partial", points: got.has("A") ? "A" : "B", hitThisRound: hit };
}
