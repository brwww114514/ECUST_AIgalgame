/**
 * 《组会前夜》显式“核对证据”判定：一次提交至多一次 Jev 调用。
 *
 * 业务规则不写进引擎：题目、必需事实、证据可见性都来自剧本数据；本文件只把
 * 当前步骤的合法视角拼成题目，并把模型答案收窄成 accept/reject。
 * 模型不可用、超时、格式坏或答案有歧义都不推进，也绝不放宽成关键词匹配。
 */
import type { Entity, ModuleOutcome, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedTasks } from "./closed-stacks-data.ts";
import { stepJudgeProfile } from "./closed-stacks-step-judge.ts";
import {
  canShowEvidence, closedProgress, hasClosedStacks, heldEvidence, keys, mergeIds,
} from "./closed-stacks.ts";

/** 与 apps/server/src/jev-client.ts 的 JevClient 结构兼容；内容层不反向 import 服务端。 */
export interface StoryJudge {
  decide(context: Record<string, unknown>, questions: Record<string, unknown>): Promise<{ answers: Record<string, unknown> }>;
}

export interface VerifyDeps {
  judge?: StoryJudge;
}

/** 语义拒绝的两类安全反馈；只作为固定码持久化，绝不把文案写进回执。 */
export type VerifyFeedback = "rejected" | "incomplete";

export const VERIFY_FEEDBACK_FACTS: Readonly<Record<VerifyFeedback, string>> = {
  rejected: "这次核对没有通过：证据和说法还对不上。",
  incomplete: "还差一些必需事实：把时间、地点、证据和对方的说法说全。",
};

export function verifyFeedbackFacts(feedback: VerifyFeedback): string[] {
  return [VERIFY_FEEDBACK_FACTS[feedback]];
}

export interface VerifyResult {
  ok: boolean;
  accepted?: boolean;
  feedback?: VerifyFeedback;
  code?: string;
  message?: string;
  retryable?: boolean;
  facts?: string[];
  proposals?: Proposal[];
}

export interface ClosedVerifyPreflight {
  task: (typeof closedTasks)[number];
  index: number;
  target: Entity | undefined;
  evidence: { id: string; name: string; text: string }[];
  taskNumber: number;
}

/** 旧题专用资料；t3 候选分支不构造，避免每次先拼旧题上下文。 */
export function oldVerifyMaterials(
  player: Entity,
  task: (typeof closedTasks)[number],
): { knownEvidence: { id: string; name: string; text: string }[]; background: string[] } {
  const knownEvidence = [...heldEvidence(player)]
    .map((evidenceId) => closedEvidence.get(evidenceId))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => ({ id: entry.id, name: entry.name, text: entry.text }));
  const background = [task.clue, task.detail].filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return { knownEvidence, background };
}

export type ClosedVerifyPreflightResult =
  | { ok: true; preflight: ClosedVerifyPreflight }
  | { ok: false; code: string; message: string; retryable: false };

const ACCEPT_MIN = 0.6;
// Jev 的 noul 概率对中文同义改写有约 ±0.1 的抖动；0.5 仍能挡住“只复述/漏一半”（通常 ≤0.05），
// 又不会把完整但措辞不同的正确陈述误杀。
const NUOL_MIN = 0.5;

function fail(code: string, message: string, retryable = true): VerifyResult {
  return { ok: false, code, message, retryable };
}

/**
 * 纯前置：只读当前权威状态，不调用模型，也不看历史。旧 t1/t2/t4 与 t3 共用，
 * 避免新分支重抄剧本/地点/目标/证据检查。
 */
export function verifyClosedStacksPreflight(
  state: Readonly<WorldState>,
  player: Entity,
  input: { step: string; target?: string; text: string },
): ClosedVerifyPreflightResult {
  if (!hasClosedStacks(player)) return { ok: false, code: "E_PRECONDITION", message: "这个房间没有《组会前夜》调查。", retryable: false };
  const { step, index, ending } = closedProgress(player);
  const task = closedTasks[index];
  if (ending || !task) return { ok: false, code: "E_PRECONDITION", message: "调查已经结束。", retryable: false };
  if (input.step !== step) return { ok: false, code: "E_PRECONDITION", message: "调查步骤已经改变，请刷新后重试。", retryable: false };
  if (task.choiceReplies) return { ok: false, code: "E_PRECONDITION", message: "最后一步请使用结局选项确认。", retryable: false };
  const { locId, presentIds } = state.room.scene;
  if (!presentIds.includes(player.id)) return { ok: false, code: "E_PRECONDITION", message: "你需要先到达调查场景。", retryable: false };
  if (locId !== task.doneAtLoc) return { ok: false, code: "E_PRECONDITION", message: `先去${task.location}。`, retryable: false };
  let target: Entity | undefined;
  if (task.doneOnTalk) {
    target = state.entities[input.target ?? ""];
    if (!target || target.kind !== "npc" || target.id !== task.doneOnTalk) {
      return { ok: false, code: "E_PRECONDITION", message: "请找当前行动指定的在场人物核对。", retryable: false };
    }
    if (!presentIds.includes(target.id) || target.status !== "active") {
      return { ok: false, code: "E_PRECONDITION", message: "这个人现在不在你面前。", retryable: false };
    }
  } else if (input.target) {
    return { ok: false, code: "E_PRECONDITION", message: "这一步不需要找人对质，请直接核对证据。", retryable: false };
  }
  if (input.text.trim().length === 0) return { ok: false, code: "E_PRECONDITION", message: "把你核对的事实说出来。", retryable: false };
  const held = heldEvidence(player);
  const missing = task.requires.filter((evidenceId) => !held.has(evidenceId));
  if (missing.length > 0) {
    return {
      ok: false, code: "E_PRECONDITION",
      message: `还缺证据：${missing.map((evidenceId) => closedEvidence.get(evidenceId)?.name ?? evidenceId).join("、")}。`,
      retryable: false,
    };
  }
  for (const evidenceId of task.requires) {
    if (!canShowEvidence(evidenceId, input.target)) {
      return { ok: false, code: "E_PRECONDITION", message: "这份证据不能出示给这个人。", retryable: false };
    }
  }
  const evidence = task.requires.map((evidenceId) => {
    const entry = closedEvidence.get(evidenceId)!;
    return { id: entry.id, name: entry.name, text: entry.text };
  });
  return { ok: true, preflight: { task, index, target, evidence, taskNumber: index + 1 } };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 兼容 answers 以对象或 `[{name,...}]` 返回；不认得的形状就是坏响应。 */
function answerOf(answers: Record<string, unknown>, name: string): unknown {
  if (Array.isArray(answers)) {
    const hit = answers.find((entry) => asRecord(entry)?.name === name);
    return asRecord(hit);
  }
  return answers[name];
}

function choiceAnswer(raw: unknown): { choice: string; acceptProbability: number } | null {
  if (typeof raw === "string") return raw === "accept" || raw === "reject" ? { choice: raw, acceptProbability: raw === "accept" ? 1 : 0 } : null;
  const record = asRecord(raw);
  if (!record) return null;
  const choice = typeof record.choice === "string" ? record.choice : undefined;
  if (choice !== "accept" && choice !== "reject") return null;
  const probabilities = asRecord(record.probabilities);
  const accept = typeof probabilities?.accept === "number" ? probabilities.accept : undefined;
  const confidence = typeof record.confidence === "number" ? record.confidence : undefined;
  return { choice, acceptProbability: accept ?? confidence ?? (choice === "accept" ? 1 : 0) };
}

function noulAnswer(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const record = asRecord(raw);
  if (!record || typeof record.noul !== "number" || !Number.isFinite(record.noul)) return null;
  return record.noul;
}

export function buildVerifyQuestions(
  task: (typeof closedTasks)[number],
  taskNumber: number,
  targetName: string | undefined,
): Record<string, unknown> {
  if (stepJudgeProfile(task.id)) throw new Error(`${task.id} 已切换为候选判定，legacy buildVerifyQuestions 不可调用`);
  const audience = targetName ? `对${targetName}` : "对自己";
  return {
    verdict: {
      type: "choice",
      instructions:
        `玩家正在《组会前夜》第 ${taskNumber} 步「${task.title}」中${audience}核对证据。` +
        "判断玩家原话是否基于可见证据，完整表达要核对或询问的内容。" +
        "玩家只需要说出自己已经看到的事实并提出问题，不需要预先说出只有对方才知道的答案；" +
        "合理求证不等于猜测。要核对的内容是：" + task.verify.claims.join("；") + "。",
      criteria: {
        accept: `玩家基于可见证据表达：${task.verify.claims.join("；")}；没有否定、无依据断言或与已知信息冲突。`,
        reject: "否定、只转述、遗漏关键事实、把无依据猜测当事实、或表述含糊。",
      },
    },
    complete: {
      type: "noul",
      instructions: "玩家是否把本步要求的事实都说全了？只按字面意思判断，不补全。",
      criteria: {
        true: `玩家原话覆盖了全部必需事实：${task.verify.claims.join("；")}`,
        false: "至少有一条必需事实没被说出来，或只是暗示。",
      },
    },
  };
}

function buildContext(
  task: (typeof closedTasks)[number],
  target: Entity | undefined,
  text: string,
  evidence: { id: string; name: string; text: string }[],
  background: string[],
  knownEvidence: { id: string; name: string; text: string }[],
) {
  return {
    step: task.id,
    task: task.title,
    scene: task.location,
    target: target ? { id: target.id, name: target.name } : null,
    evidence: evidence.map((entry) => ({ id: entry.id, name: entry.name, text: entry.text })),
    knownEvidence: knownEvidence.map((entry) => ({ id: entry.id, name: entry.name, text: entry.text })),
    background,
    claims: task.verify.claims,
    keywords: task.gateGroups,
    playerStatement: text,
  };
}

/**
 * 本地规则判定（无 Jev/OpenRouter key 时的兜底）：
 * 只看“陈述是否覆盖本步 gateGroups 的每组关键词”+ 最短长度；保证离线也能玩到结局。
 * 有 Jev key 时仍走 Jev（bootstrap 按 resolveJevKey 选择）。
 */
export function localRuleJudge(): StoryJudge {
  return {
    async decide(context, _questions) {
      const text = String(context.playerStatement ?? "");
      const groups = (Array.isArray(context.keywords) ? context.keywords : []) as string[][];
      const useful = groups.filter((g) => Array.isArray(g) && g.length > 0);
      const hit = useful.filter((g) => g.some((k) => typeof k === "string" && k.length > 0 && text.includes(k))).length;
      const accept = text.trim().length >= 6 && (useful.length === 0 || hit === useful.length);
      return {
        answers: {
          verdict: { choice: accept ? "accept" : "reject", probabilities: { accept: accept ? 0.9 : 0.1 } },
          complete: { noul: accept ? 0.9 : 0.2 },
        },
      } as never;
    },
  };
}

export function proposeAccepted(
  player: Entity,
  state: Readonly<WorldState>,
  task: (typeof closedTasks)[number],
  target: Entity | undefined,
  evidence: { id: string; name: string; text: string }[],
): Proposal[] {
  const proposals: Proposal[] = [];
  const next = closedTasks[closedTasks.findIndex((entry) => entry.id === task.id) + 1];
  if (next) proposals.push({ op: "attr.set", args: { entityId: player.id, key: keys.step, value: next.id }, by: "mod.story", reason: "《组会前夜》核对通过" });
  const merged = mergeIds(player.attrs["story_evidence"], task.yield);
  if (merged !== String(player.attrs["story_evidence"] ?? "")) {
    proposals.push({ op: "attr.set", args: { entityId: player.id, key: "story_evidence", value: merged }, by: "mod.story", reason: "取得新证据" });
  }
  if (target) {
    const shown = mergeIds(target.attrs["story_known_evidence"], task.requires);
    if (shown !== String(target.attrs["story_known_evidence"] ?? "")) {
      proposals.push({ op: "attr.set", args: { entityId: target.id, key: "story_known_evidence", value: shown }, by: "mod.story", reason: "玩家出示证据" });
    }
    if (task.testimony) {
      const testimony = mergeIds(target.attrs["story_testimony"], [task.testimony.id]);
      if (testimony !== String(target.attrs["story_testimony"] ?? "")) {
        proposals.push({ op: "attr.set", args: { entityId: target.id, key: "story_testimony", value: testimony }, by: "mod.story", reason: "交付证词" });
      }
    }
  }
  const npcSummary = target && task.testimony
    ? `对方向你出示了${evidence.map((entry) => entry.name).join("、")}，并核对了案情。你承认：${task.testimony.text}`
    : `对方核对了第 ${closedTasks.findIndex((entry) => entry.id === task.id) + 1} 步的案情。`;
  proposals.push({
    op: "memory.write",
    args: {
      ownerId: player.id,
      content: task.reveal.slice(0, 480),
      tags: ["story", "closed_stacks", "核对"],
      salience: 100,
      visibility: "private",
      ...(target ? { about: [target.id] } : {}),
    },
    by: "story.verify",
    reason: "核对证据：玩家记忆",
  });
  if (target) {
    proposals.push({
      op: "memory.write",
      args: {
        ownerId: target.id,
        content: npcSummary.slice(0, 480),
        tags: ["story", "closed_stacks", "核对"],
        salience: 100,
        visibility: "private",
        about: [player.id],
      },
      by: "story.verify",
      reason: "核对证据：NPC 记忆（只写当事人）",
    });
  }
  void state;
  return proposals;
}

/**
 * 显式核对。调用方必须先做房间鉴权与房间锁；本函数只负责剧情语义与提案。
 * 任何一处证据/在场/可见性不合法都在调用 Jev 之前返回，避免白烧一次判定。
 */
export async function verifyClosedStacks(
  state: Readonly<WorldState>,
  player: Entity,
  input: { step: string; target?: string; text: string },
  deps: VerifyDeps,
  prepared?: ClosedVerifyPreflight,
): Promise<VerifyResult> {
  const pre = prepared
    ? { ok: true as const, preflight: prepared }
    : verifyClosedStacksPreflight(state, player, input);
  if (!pre.ok) return fail(pre.code, pre.message, false);
  const { task, target, evidence, taskNumber } = pre.preflight;
  if (stepJudgeProfile(task.id)) {
    return fail("E_PRECONDITION", `${task.id} 已切换为候选判定，旧核对路径不可调用。`, false);
  }
  if (!deps.judge) return fail("E_JEV_UNAVAILABLE", "核对服务未配置，暂时无法判定；可以继续聊天。", true);
  const { knownEvidence, background } = oldVerifyMaterials(player, task);
  let answers: Record<string, unknown>;
  try {
    const decision = await deps.judge.decide(
      buildContext(task, target, input.text, evidence, background, knownEvidence),
      buildVerifyQuestions(task, taskNumber, target?.name),
    );
    answers = decision.answers;
  } catch (error) {
    const kind = typeof (error as { kind?: unknown }).kind === "string" ? String((error as { kind: string }).kind) : "";
    if (kind === "timeout") return fail("E_JEV_TIMEOUT", "核对服务超时，进度未推进；可以重试或继续聊天。", true);
    return fail("E_JEV_UNAVAILABLE", "核对服务暂时不可用，进度未推进；可以重试或继续聊天。", true);
  }
  const verdict = choiceAnswer(answerOf(answers, "verdict"));
  const complete = noulAnswer(answerOf(answers, "complete"));
  if (!verdict || complete === null) {
    return fail("E_JEV_FORMAT", "核对服务返回了无法校验的结果，进度未推进；可以重试。", true);
  }
  if (verdict.choice !== "accept" || verdict.acceptProbability < ACCEPT_MIN) {
    return { ok: true, accepted: false, feedback: "rejected", facts: verifyFeedbackFacts("rejected"), proposals: [] };
  }
  if (complete < NUOL_MIN) {
    return { ok: true, accepted: false, feedback: "incomplete", facts: verifyFeedbackFacts("incomplete"), proposals: [] };
  }
  return {
    ok: true,
    accepted: true,
    facts: [task.gateReply, task.testimony?.text ?? task.reveal].filter(Boolean),
    proposals: proposeAccepted(player, state, task, target, evidence),
  };
}
