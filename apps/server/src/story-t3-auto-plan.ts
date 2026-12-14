/**
 * G4-C1 / G5a：自动判定的纯计划、授权预演与交付检查（服务端/content 边界）。
 *
 * 这里只做判定结果的类型化整理与只读校验：
 * - 不写库、不调用模型、不改引擎权限；
 * - 不把答案、点或计划写进事件、提示词或对外响应；
 * - “可披露”（plan.formal）与“已交付”（checkCompleteDelivery）严格分开：
 *   complete 只给出正式视图候选，真正推进必须另有逐字交付证明。
 * G5a 起按 step profile 通用化；t3 包装保持原有导出与行为。
 */
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import type { AutoStoryFinalizeInput, AutoStoryPlan } from "../../../packages/engine/src/v2/auto-story.ts";
import {
  closedStacksKnowledgeWithPreview,
  type ClosedStoryView,
} from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import {
  canShowEvidence, closedProgress, deliveredTestimony, hasClosedStacks, heldEvidence,
} from "../../../content/story/closed-stacks/closed-stacks.ts";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  stepJudgeProfile, type StepJudgeProfile, type StepPoint, type StepTransition,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import {
  transitionCandidate,
  type CandidateAnswers,
  type CandidateTransition,
} from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import type { AutoAttemptExpectation } from "./story-t3-auto-attempt.identity.ts";
import { T3_STEP } from "./story-verify-receipt-v2.ts";

export type StepAutoDecision =
  | { kind: "decided"; transition: StepTransition }
  | { kind: "unavailable"; code: "timeout" | "invalid_response" | "unavailable" };

export type T3AutoDecision = StepAutoDecision;

export type StepFormalPermitReason =
  | "no_decision" | "not_complete" | "wrong_player" | "wrong_step" | "wrong_target"
  | "no_testimony" | "wrong_location" | "target_absent" | "missing_evidence"
  | "already_delivered" | "no_preview";

export type T3FormalPermitReason = StepFormalPermitReason;

export type StepFormalPermit =
  | { kind: "none"; reason: StepFormalPermitReason }
  | {
      kind: "candidate";
      taskId: string;
      testimonyId: string;
      testimonyText: string;
      targetId: string;
      story: ClosedStoryView;
    };

export type T3FormalPermit = StepFormalPermit;

export interface StepAutoPlanBinding {
  roomId: string;
  playerId: string;
  targetId: string;
  clientTurnId: string;
  step: string;
  expectedSeq: number;
}

export type T3AutoPlanBinding = StepAutoPlanBinding;

export interface StepAutoPlan {
  binding: StepAutoPlanBinding;
  /** 占位前真实快照与序号；只供本轮校验/回放，不写回状态。 */
  before: { state: WorldState; seq: number };
  bridgeHistory: unknown[];
  decision: StepAutoDecision;
  /** 只有合法 complete 才可能产生 candidate；其余结果为 none。 */
  formal: StepFormalPermit;
}

export type T3AutoPlan = StepAutoPlan;

/** 自动与显式核对共用同一次 transitionCandidate；调用方必须只对已解码答案调用一次。 */
export function transitionT3Candidate(prior: "" | StepPoint, answers: CandidateAnswers): CandidateTransition {
  return transitionCandidate(prior, answers);
}

function profileT3(): StepJudgeProfile {
  const profile = stepJudgeProfile(T3_STEP);
  if (!profile) throw new Error("剧本缺少 t3 判定配置");
  return profile;
}

/**
 * 由当前权威状态重建正式披露许可候选。
 * 资格只来自当前任务 + 本人 + 剧本指定的当前目标 + 当前地点/在场 + 证据 +
 * 尚未交付的证词；不接收自由文本或调用方拼出的任务/证词。
 */
export function buildStepFormalPermit(
  profile: StepJudgeProfile,
  state: Readonly<WorldState>,
  playerId: string,
  targetId: string,
): StepFormalPermit {
  const player = state.entities[playerId];
  if (!hasClosedStacks(player)) return { kind: "none", reason: "wrong_player" };
  const { step, index, ending } = closedProgress(player);
  if (ending || step !== profile.stepId) return { kind: "none", reason: "wrong_step" };
  const task = closedTasks[index];
  if (!task || task.id !== profile.stepId) return { kind: "none", reason: "wrong_step" };
  if (targetId !== profile.targetId || task.doneOnTalk !== targetId) {
    return { kind: "none", reason: "wrong_target" };
  }
  if (!task.testimony) return { kind: "none", reason: "no_testimony" };
  if (task.testimony.npcId !== targetId) return { kind: "none", reason: "no_testimony" };
  if (!state.room.scene.presentIds.includes(playerId) || state.room.scene.locId !== task.doneAtLoc) {
    return { kind: "none", reason: "wrong_location" };
  }
  const target = state.entities[targetId];
  if (!target || target.kind !== "npc" || target.status !== "active" ||
      !state.room.scene.presentIds.includes(targetId)) {
    return { kind: "none", reason: "target_absent" };
  }
  const held = heldEvidence(player);
  if (task.requires.some((id) => !held.has(id) || !canShowEvidence(id, targetId))) {
    return { kind: "none", reason: "missing_evidence" };
  }
  if (deliveredTestimony(state, targetId).some((entry) => entry.id === task.testimony!.id)) {
    return { kind: "none", reason: "already_delivered" };
  }
  const preview = {
    formalPermit: { taskId: task.id, testimonyId: task.testimony.id, directTargetId: targetId },
  };
  const story = closedStacksKnowledgeWithPreview(state, targetId, preview);
  if (!story?.permitCandidate) return { kind: "none", reason: "no_preview" };
  return {
    kind: "candidate",
    taskId: task.id,
    testimonyId: task.testimony.id,
    testimonyText: task.testimony.text,
    targetId,
    story,
  };
}

/** t3 包装：保持既有调用签名。 */
export function buildT3FormalPermit(
  state: Readonly<WorldState>,
  playerId: string,
  targetId: string,
): T3FormalPermit {
  return buildStepFormalPermit(profileT3(), state, playerId, targetId);
}

export interface BuildStepAutoPlanInput {
  expectation: AutoAttemptExpectation;
  before: { state: WorldState; seq: number };
  bridgeHistory: unknown[];
  step: string;
  decision: StepAutoDecision;
}

export type BuildT3AutoPlanInput = BuildStepAutoPlanInput;

/** 由已解码答案的计划整理出本端口本轮 typed plan；complete 之外绝不构建许可视图。 */
export function buildStepAutoPlan(profile: StepJudgeProfile, input: BuildStepAutoPlanInput): StepAutoPlan {
  const targetId = input.expectation.request.target ?? "";
  const binding: StepAutoPlanBinding = {
    roomId: input.expectation.roomId,
    playerId: input.expectation.playerId,
    targetId,
    clientTurnId: input.expectation.clientTurnId,
    step: profile.stepId,
    expectedSeq: input.before.seq,
  };
  let formal: StepFormalPermit;
  if (input.decision.kind === "unavailable") formal = { kind: "none", reason: "no_decision" };
  else if (input.decision.transition.result !== "complete") formal = { kind: "none", reason: "not_complete" };
  else formal = buildStepFormalPermit(profile, input.before.state, input.expectation.playerId, targetId);
  return {
    binding,
    before: input.before,
    bridgeHistory: input.bridgeHistory,
    decision: input.decision,
    formal,
  };
}

/** t3 包装：保持既有调用签名。 */
export function buildT3AutoPlan(input: BuildT3AutoPlanInput): T3AutoPlan {
  return buildStepAutoPlan(profileT3(), input);
}

export type StepBindingCheck = { ok: true } | { ok: false; reason: string };
export type T3BindingCheck = StepBindingCheck;

export interface StepBindingInput {
  roomId: string;
  playerId?: string;
  clientTurnId: string;
  seq: number;
  plan: AutoStoryPlan;
  state: Readonly<WorldState>;
}

export type T3BindingInput = StepBindingInput;

/** 本轮计划的运行时不变量：同房/同玩家/同目标/同 clientTurnId/同一步/同一 reservation。 */
export function checkStepAutoBinding(
  profile: StepJudgeProfile,
  input: StepBindingInput,
  plan: StepAutoPlan,
): StepBindingCheck {
  if (plan.binding.step !== profile.stepId || input.plan.targetId !== plan.binding.targetId ||
      plan.binding.targetId !== profile.targetId) return { ok: false, reason: "target_or_step" };
  if (input.roomId !== plan.binding.roomId) return { ok: false, reason: "room" };
  if (input.playerId !== plan.binding.playerId) return { ok: false, reason: "player" };
  if (input.clientTurnId !== plan.binding.clientTurnId) return { ok: false, reason: "clientTurnId" };
  if (input.seq !== plan.binding.expectedSeq + 1) return { ok: false, reason: "seq" };
  const reservation = input.plan.reservation;
  if (!reservation || reservation.expectedSeq !== plan.binding.expectedSeq ||
      reservation.advance !== 1 || reservation.state === null || typeof reservation.state !== "object" ||
      reservation.state.room?.id !== plan.binding.roomId) return { ok: false, reason: "reservation" };
  const player = input.state.entities[plan.binding.playerId];
  if (!hasClosedStacks(player) || closedProgress(player).step !== plan.binding.step) {
    return { ok: false, reason: "state_step" };
  }
  return { ok: true };
}

/** t3 包装：保持既有调用签名。 */
export function checkT3AutoBinding(input: T3BindingInput, plan: T3AutoPlan): T3BindingCheck {
  return checkStepAutoBinding(profileT3(), input, plan);
}

export type StepDeliveryCheck =
  | { ok: true }
  | { ok: false; reason: string };

export type T3DeliveryCheck = StepDeliveryCheck;

const COMPLETE_ALLOWED_FIELDS = new Set([
  "to", "speaker", "utteranceId", "mode", "channels", "target", "content",
  "speakerLabel", "targetLabel", "memoryId", "notice", "action", "coverAction",
]);

/**
 * 纯交付检查：只信已经过审核、玩家实际可见的那一份目标 NPC 副本与匹配的本轮计划。
 * 不接受模型原文、心理、旁听副本、历史、上下文摘要或调用方改写。
 */
export function checkStepCompleteDelivery(
  profile: StepJudgeProfile,
  input: AutoStoryFinalizeInput,
  plan: StepAutoPlan,
): StepDeliveryCheck {
  const binding = checkStepAutoBinding(profile, input, plan);
  if (!binding.ok) return { ok: false, reason: `binding:${binding.reason}` };
  if (plan.decision.kind !== "decided" || plan.decision.transition.result !== "complete" ||
      plan.formal.kind !== "candidate") {
    return { ok: false, reason: "plan_not_complete" };
  }
  const current = buildStepFormalPermit(profile, input.state, plan.binding.playerId, plan.binding.targetId);
  if (current.kind !== "candidate" || current.taskId !== plan.formal.taskId ||
      current.testimonyId !== plan.formal.testimonyId ||
      current.testimonyText !== plan.formal.testimonyText ||
      current.targetId !== plan.formal.targetId) {
    return { ok: false, reason: `stale_permit:${current.kind === "none" ? current.reason : "mismatch"}` };
  }
  if (!Array.isArray(input.deliveries) || input.deliveries.length !== 1) {
    return { ok: false, reason: input.deliveries.length === 0 ? "missing_delivery" : "multiple_deliveries" };
  }
  const delivery = input.deliveries[0]!;
  if (delivery.speaker !== plan.formal.targetId) return { ok: false, reason: "wrong_speaker" };
  if (delivery.to !== plan.binding.playerId) return { ok: false, reason: "wrong_recipient" };
  if (delivery.target !== plan.binding.playerId) return { ok: false, reason: "wrong_target" };
  if (delivery.mode !== "addressed") return { ok: false, reason: "wrong_mode" };
  if (!Array.isArray(delivery.channels) || !delivery.channels.includes("content")) {
    return { ok: false, reason: "missing_content_channel" };
  }
  if (delivery.channels.some((channel: string) => channel !== "content" && channel !== "action")) {
    return { ok: false, reason: "unexpected_channel" };
  }
  if (Object.prototype.hasOwnProperty.call(delivery, "notice")) return { ok: false, reason: "extra_notice" };
  if (Object.prototype.hasOwnProperty.call(delivery, "action")) return { ok: false, reason: "extra_action" };
  if (Object.prototype.hasOwnProperty.call(delivery, "coverAction")) {
    return { ok: false, reason: "extra_cover" };
  }
  if (Object.keys(delivery).some((key) => !COMPLETE_ALLOWED_FIELDS.has(key))) {
    return { ok: false, reason: "unexpected_field" };
  }
  if (typeof delivery.content !== "string") return { ok: false, reason: "missing_content" };
  if (delivery.content.trim() !== plan.formal.testimonyText) {
    return { ok: false, reason: "not_verbatim" };
  }
  return { ok: true };
}

/** t3 包装：保持既有调用签名。 */
export function checkT3CompleteDelivery(input: AutoStoryFinalizeInput, plan: T3AutoPlan): T3DeliveryCheck {
  return checkStepCompleteDelivery(profileT3(), input, plan);
}

/**
 * partial 只能由目标公开 addressed 给玩家本人、经审核后的可见副本推进一个单点；
 * 不签发许可、不要求证词原文、不产生业务记忆。action 通道是公开模式允许的附带动作。
 */
export function checkStepPartialDelivery(
  profile: StepJudgeProfile,
  input: AutoStoryFinalizeInput,
  plan: StepAutoPlan,
): StepDeliveryCheck {
  const binding = checkStepAutoBinding(profile, input, plan);
  if (!binding.ok) return { ok: false, reason: `binding:${binding.reason}` };
  if (!profile.supportsPartial || plan.decision.kind !== "decided" ||
      plan.decision.transition.result !== "partial" || plan.formal.kind !== "none") {
    return { ok: false, reason: "plan_not_partial" };
  }
  if (!Array.isArray(input.deliveries) || input.deliveries.length !== 1) {
    return { ok: false, reason: input.deliveries.length === 0 ? "missing_delivery" : "multiple_deliveries" };
  }
  const delivery = input.deliveries[0]!;
  if (delivery.speaker !== plan.binding.targetId) return { ok: false, reason: "wrong_speaker" };
  if (delivery.to !== plan.binding.playerId) return { ok: false, reason: "wrong_recipient" };
  if (delivery.target !== plan.binding.playerId) return { ok: false, reason: "wrong_target" };
  if (delivery.mode !== "addressed") return { ok: false, reason: "wrong_mode" };
  if (!Array.isArray(delivery.channels) || !delivery.channels.includes("content")) {
    return { ok: false, reason: "missing_content_channel" };
  }
  if (delivery.channels.some((channel: string) => channel !== "content" && channel !== "action")) {
    return { ok: false, reason: "unexpected_channel" };
  }
  if (Object.prototype.hasOwnProperty.call(delivery, "notice")) return { ok: false, reason: "extra_notice" };
  if (Object.prototype.hasOwnProperty.call(delivery, "coverAction")) {
    return { ok: false, reason: "extra_cover" };
  }
  const allowedFields = new Set([
    "to", "speaker", "utteranceId", "mode", "channels", "target", "content",
    "speakerLabel", "targetLabel", "memoryId", "action",
  ]);
  if (Object.keys(delivery).some((key) => !allowedFields.has(key))) {
    return { ok: false, reason: "unexpected_field" };
  }
  if (typeof delivery.content !== "string" || delivery.content.trim().length === 0) {
    return { ok: false, reason: "missing_content" };
  }
  if (delivery.action !== undefined) {
    if (typeof delivery.action !== "string" || delivery.action.trim().length === 0 ||
        !delivery.channels.includes("action")) {
      return { ok: false, reason: "invalid_action" };
    }
  }
  return { ok: true };
}

/** t3 包装：保持既有调用签名。 */
export function checkT3PartialDelivery(input: AutoStoryFinalizeInput, plan: T3AutoPlan): T3DeliveryCheck {
  return checkStepPartialDelivery(profileT3(), input, plan);
}
