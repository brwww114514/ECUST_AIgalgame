/**
 * G4-B2 / G5a：自然对话消费判定的服务端 adapter。
 *
 * G4-C2b 起同一 adapter 可在服务端内部 opt-in 为自动推进模式：prepare 先写
 * B1 pending 再调用一次 Jev；partial/complete 只有目标公开 addressed 交付通过
 * 审核后才由引擎原子提交真实业务与 v2 成功回执。默认（未 opt-in）保持 B2 消费
 * 语义，不签发许可、不写点/证词、不推进剧情。
 * G5a 起按 step profile 驱动：g4C2b 下 t1/t2/t3 共享同一预占/判定/许可/原子链路，
 * g4B2 单独仍只消费 t3（保持原开关意义）。
 */
import type { ActorId, Proposal, WorldState } from "../../../packages/shared/src/index.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { verifyClosedStacksPreflight } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import {
  decideStep, stepJudgeProfile, type StepJudgeProfile,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import type {
  AutoStoryFinalizeInput, AutoStoryFinalizeResult, AutoStoryPlan, AutoStoryPort,
  AutoStoryPrepareInput, AutoStoryPrepareResult, AutoStorySettleInput, AutoStorySettleResult,
} from "../../../packages/engine/src/v2/auto-story.ts";
import type { AppDeps } from "./routes.ts";
import { readStepPoints, stepPointsAttrFor } from "./story-t3-points.ts";
import { readT3BridgeSourceFrom } from "./story-t3-bridge-source.ts";
import { readT3BridgeHistoryForC3 } from "./story-t3-bridge-c2b.ts";
import { T3_STEP } from "./story-verify-receipt-v2.ts";
import {
  AutoAttemptRecorder, committedAutoAttemptProposal, normalizeAutoAttemptRequest,
  type AutoAttemptAdmission, type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.ts";
import { autoAttemptFingerprintOf, autoAttemptKeyOf } from "./story-t3-auto-attempt.identity.ts";
import {
  buildStepAutoPlan, checkStepAutoBinding, checkStepCompleteDelivery, checkStepPartialDelivery,
  type StepAutoDecision, type StepAutoPlan,
} from "./story-t3-auto-plan.ts";
import { buildStepBusiness } from "./story-t3-batch.ts";
import {
  autoProgressHistoryError, dialogueMemoryText, progressAutoAttemptProposal,
} from "./story-t3-auto-progress.ts";
import { stepPriorBefore, stepPriorMatchesState } from "./story-t3-prior.ts";
import { stepJudgeInput } from "./story-step-input.ts";

interface BoundPlan {
  profile: StepJudgeProfile;
  expectation: AutoAttemptExpectation;
  autoPlan: AutoStoryPlan;
  typed: StepAutoPlan;
  reservation: NonNullable<AutoStoryPlan["reservation"]>;
  progressReceipt?: Proposal;
}

function targetDelivery(
  input: AutoStoryPrepareInput,
  playerId: ActorId,
  targetId: string,
): AutoAttemptAdmission["delivery"] | undefined {
  return input.deliveries.find((delivery) =>
    delivery.speaker === playerId
    && delivery.to === targetId
    && delivery.target === targetId
    && delivery.channels.includes("content"));
}

function stateStillEligible(
  state: Readonly<WorldState>,
  roomId: string,
  playerId: string,
  targetId: string,
  locId: string,
): boolean {
  const player = state.entities[playerId];
  const target = state.entities[targetId];
  return state.room.id === roomId
    && player?.kind === "plr" && player.status === "active" && !player.tombstonedAt
    && state.room.members.some((member) => member.actorId === playerId && member.role === "player")
    && target?.kind === "npc" && target.status === "active" && !target.tombstonedAt
    && state.room.scene.locId === locId
    && state.room.scene.presentIds.includes(playerId)
    && state.room.scene.presentIds.includes(targetId);
}

function requestFingerprint(
  roomId: string,
  playerId: string,
  utterance: { mode: string; target?: unknown; content?: string; action?: string },
): string | undefined {
  if (typeof utterance.target !== "string") return undefined;
  const normalized = normalizeAutoAttemptRequest({
    mode: utterance.mode,
    target: utterance.target,
    ...(utterance.content ? { content: utterance.content } : {}),
    ...(utterance.action ? { action: utterance.action } : {}),
  });
  if (!normalized.ok) return undefined;
  return autoAttemptFingerprintOf({ roomId, actorId: playerId, request: normalized.request });
}

function requestStillMatches(bound: BoundPlan, input: AutoStoryFinalizeInput | AutoStorySettleInput): boolean {
  if (input.utterance.speaker !== bound.expectation.actorId) return false;
  const actual = requestFingerprint(input.roomId, bound.expectation.playerId, input.utterance);
  return actual !== undefined && actual === autoAttemptKeyOf(bound.expectation).fingerprint;
}

function profileTask(profile: StepJudgeProfile): (typeof closedTasks)[number] | undefined {
  return closedTasks.find((task) => task.id === profile.stepId);
}

export class StoryT3AutoAttemptPort implements AutoStoryPort {
  private readonly recorder: AutoAttemptRecorder;
  private readonly autoProgress: boolean;
  /** 只认本端口 prepare 生成并在本轮原样传回的计划对象；客户端无法注入。 */
  private readonly bindings = new WeakMap<AutoStoryPlan, BoundPlan>();

  constructor(private readonly deps: AppDeps, options: { autoProgress?: boolean } = {}) {
    if (!deps.arbiter) throw new Error("G5a 自动判定需要 Arbiter");
    this.autoProgress = options.autoProgress === true;
    this.recorder = new AutoAttemptRecorder({ store: deps.store, arbiter: deps.arbiter });
  }

  async prepare(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult> {
    const utterance = input.utterance;
    const playerId = utterance.speaker;
    const player = playerId ? input.state.entities[playerId] : undefined;
    if (!playerId || !player || player.kind !== "plr") return { kind: "skip" };
    const step = String(player.attrs[closedStacks.keys.step] ?? "");
    const profile = stepJudgeProfile(step);
    if (!profile) return { kind: "skip" };
    // g4B2 单独只保持旧 t3 消费语义；t1/t2 只在 g4C2b 自动推进开启时启用。
    if (!this.autoProgress && profile.stepId !== T3_STEP) return { kind: "skip" };
    if (utterance.mode !== "addressed" || utterance.target !== profile.targetId) return { kind: "skip" };
    const task = profileTask(profile);
    if (!task || task.doneOnTalk !== profile.targetId) return { kind: "skip" };
    const text = utterance.content ?? "";
    const pre = verifyClosedStacksPreflight(input.state, player, {
      step, target: profile.targetId, text,
    });
    if (!pre.ok || pre.preflight.task.id !== profile.stepId || pre.preflight.task.doneOnTalk !== profile.targetId) {
      return { kind: "skip" };
    }
    const pointsAttr = stepPointsAttrFor(profile.stepId);
    const points = readStepPoints(profile.stepId, pointsAttr ? player.attrs[pointsAttr] : undefined);
    if (!points.ok) return { kind: "skip" };
    if (!this.deps.storyJudge) return { kind: "skip" };
    const delivery = targetDelivery(input, playerId, profile.targetId);
    if (!delivery) return { kind: "skip" };
    const normalized = normalizeAutoAttemptRequest({
      mode: utterance.mode,
      target: profile.targetId,
      content: text,
      ...(utterance.action ? { action: utterance.action } : {}),
    });
    if (!normalized.ok) return { kind: "skip" };

    const events = await this.deps.store.events(input.roomId, 0);
    if (this.autoProgress) {
      const historyError = autoProgressHistoryError(events, input.roomId, playerId);
      if (historyError) return { kind: "skip" };
      if (!stateStillEligible(input.state, input.roomId, playerId, profile.targetId, task.doneAtLoc)) {
        return { kind: "skip" };
      }
      const prior = stepPriorBefore(events, input.roomId, playerId, input.seq + 1, profile);
      if (!prior.ok || !stepPriorMatchesState(prior.state, input.state, playerId, profile)) return { kind: "skip" };
    }
    const source = readT3BridgeSourceFrom(
      { roomId: input.roomId, playerId, targetId: profile.targetId, locationId: task.doneAtLoc },
      input.state, events, input.seq, this.deps.conversation?.host.getByRoom(input.roomId),
    );
    if (!source.ok) return { kind: "skip" };
    const bridge = readT3BridgeHistoryForC3({ ...source.input, utterance: text });
    const expectation: AutoAttemptExpectation = {
      roomId: input.roomId, actorId: playerId, playerId,
      clientTurnId: input.clientTurnId, request: normalized.request,
    };
    const admission: AutoAttemptAdmission = {
      audited: true, hardPreconditionPassed: true, directTargetId: profile.targetId,
      delivery,
    };
    // 占位前真实快照必须在这里冻结，不能被后续 apply/引擎状态引用污染。
    const beforeState = structuredClone(input.state);
    const beforeSeq = input.seq;
    const permit = await this.recorder.prepare({
      roomId: input.roomId, actorId: playerId, playerId,
      clientTurnId: input.clientTurnId, request: normalized.request, admission,
      expectedSeq: input.seq,
    });
    if (permit.kind !== "permit") return { kind: "skip" };

    // 占位已确认落盘；读取同一时刻的落盘后快照，供引擎做 expectAttrs，不碰缓存。
    const after = await this.deps.store.snapshot(input.roomId);
    if (this.autoProgress) {
      if (permit.seq !== input.seq + 1 ||
          !stateStillEligible(after, input.roomId, playerId, profile.targetId, task.doneAtLoc)) {
        return { kind: "skip" };
      }
      const request = requestFingerprint(input.roomId, playerId, utterance);
      if (request === undefined || request !== autoAttemptKeyOf(expectation).fingerprint) {
        return { kind: "skip" };
      }
      const eventsAfter = await this.deps.store.events(input.roomId, 0);
      const priorAfter = stepPriorBefore(eventsAfter, input.roomId, playerId, permit.seq + 1, profile);
      if (!priorAfter.ok || !stepPriorMatchesState(priorAfter.state, after, playerId, profile)) return { kind: "skip" };
    }
    // 只调用一次 judge；失败与已决由判别联合表达。
    let decision: StepAutoDecision;
    try {
      const decided = await decideStep(
        profile,
        this.deps.storyJudge,
        stepJudgeInput(profile, input.state, task, bridge.history, text),
        points.points,
      );
      decision = decided.ok
        ? { kind: "decided", transition: decided.transition }
        : { kind: "unavailable", code: decided.code };
    } catch {
      // Jev 异常也保留 pending；仍返回精确 reservation，让普通聊天能按已落盘 seq 提交。
      decision = { kind: "unavailable", code: "unavailable" };
    }
    const typed = buildStepAutoPlan(profile, {
      expectation,
      before: { state: beforeState, seq: beforeSeq },
      bridgeHistory: bridge.history,
      step: profile.stepId,
      decision,
    });
    const reservation = { expectedSeq: input.seq, state: after, advance: 1 as const };
    const story = this.autoProgress && typed.formal.kind === "candidate"
      ? typed.formal.story : undefined;
    const autoPlan: AutoStoryPlan = {
      targetId: profile.targetId,
      plan: typed,
      ...(story ? { story } : {}),
      reservation,
    };
    this.bindings.set(autoPlan, { profile, expectation, autoPlan, typed, reservation });
    return { kind: "plan", plan: autoPlan };
  }

  async finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    const bound = this.bindings.get(input.plan);
    if (!bound) return { kind: "veto" };
    const profile = bound.profile;
    const binding = checkStepAutoBinding(profile, input, bound.typed);
    if (!binding.ok || input.plan.reservation !== bound.reservation) return { kind: "veto" };
    if (!this.autoProgress) return { kind: "none" };
    if (!requestStillMatches(bound, input)) return { kind: "veto" };
    const decision = bound.typed.decision;
    if (decision.kind !== "decided") return { kind: "none" };
    const result = decision.transition.result;
    if (result !== "partial" && result !== "complete") return { kind: "none" };
    const task = profileTask(profile);
    const playerId = bound.typed.binding.playerId;
    if (!task || !stateStillEligible(input.state, input.roomId, playerId, profile.targetId, task.doneAtLoc)) {
      return { kind: "none" };
    }
    let events: Awaited<ReturnType<AppDeps["store"]["events"]>>;
    try {
      events = await this.deps.store.events(input.roomId, 0);
    } catch {
      return { kind: "none" };
    }
    if (autoProgressHistoryError(events, input.roomId, playerId)) return { kind: "none" };
    const prior = stepPriorBefore(events, input.roomId, playerId, input.seq + 1, profile);
    if (!prior.ok || !stepPriorMatchesState(prior.state, input.state, playerId, profile)) return { kind: "none" };

    let targetLine: string;
    let targetAction: string | undefined;
    if (result === "complete") {
      const checked = checkStepCompleteDelivery(profile, input, bound.typed);
      if (!checked.ok) return { kind: "veto" };
      const delivery = input.deliveries[0]!;
      targetLine = delivery.content!;
    } else {
      const checked = checkStepPartialDelivery(profile, input, bound.typed);
      if (!checked.ok) return { kind: "veto" };
      const delivery = input.deliveries[0]!;
      targetLine = delivery.content!;
      targetAction = delivery.action;
    }
    const targetMemoryText = dialogueMemoryText(targetLine, targetAction);
    if (!targetMemoryText) return { kind: "veto" };
    const player = input.state.entities[playerId];
    const target = input.state.entities[profile.targetId];
    if (!player || player.kind !== "plr" || !target || target.kind !== "npc") return { kind: "veto" };
    let business;
    try {
      business = buildStepBusiness(profile, {
        player, state: input.state, task, target, prior: prior.state.points, transition: decision.transition,
      }, { by: "story.auto" });
    } catch {
      return { kind: "veto" };
    }
    if (business.proposals.length === 0) return { kind: "veto" };
    const receipt = progressAutoAttemptProposal(
      bound.expectation, { result, added: decision.transition.added }, targetMemoryText,
    ).proposal;
    bound.progressReceipt = receipt;
    return { kind: "atomic", proposals: business.proposals, expectedReceipt: receipt };
  }

  /** C2a 测试装配用：复用真实 B1 committed proposal 作为预绑定终回执。 */
  committedReceiptFor(plan: AutoStoryPlan): Proposal | undefined {
    const bound = this.bindings.get(plan);
    return bound ? committedAutoAttemptProposal(bound.expectation).proposal : undefined;
  }

  async settle(input: AutoStorySettleInput): Promise<AutoStorySettleResult> {
    const bound = this.bindings.get(input.plan);
    if (!bound) return { kind: "none" };
    const profile = bound.profile;
    const binding = checkStepAutoBinding(profile, input, bound.typed);
    if (!binding.ok || input.plan.reservation !== bound.reservation) return { kind: "none" };
    if (this.autoProgress) {
      if (!requestStillMatches(bound, input)) return { kind: "none" };
      const task = profileTask(profile);
      const playerId = bound.typed.binding.playerId;
      if (!task || !stateStillEligible(input.state, input.roomId, playerId, profile.targetId, task.doneAtLoc)) {
        return { kind: "none" };
      }
      let events: Awaited<ReturnType<AppDeps["store"]["events"]>>;
      try {
        events = await this.deps.store.events(input.roomId, 0);
      } catch {
        return { kind: "none" };
      }
      if (autoProgressHistoryError(events, input.roomId, playerId)) return { kind: "none" };
      const prior = stepPriorBefore(events, input.roomId, playerId, input.seq + 1, profile);
      if (!prior.ok || !stepPriorMatchesState(prior.state, input.state, playerId, profile)) {
        return { kind: "none" };
      }
      if (input.atomic) {
        if (bound.typed.decision.kind !== "decided") return { kind: "none" };
        const result = bound.typed.decision.transition.result;
        if ((result !== "partial" && result !== "complete") || !bound.progressReceipt) {
          return { kind: "none" };
        }
        return { kind: "atomic_receipt", token: input.atomic.token, receipt: bound.progressReceipt };
      }
      if (bound.typed.decision.kind !== "decided") return { kind: "none" };
      return {
        kind: "proposals",
        proposals: [committedAutoAttemptProposal(bound.expectation).proposal],
      };
    }
    if (bound.typed.decision.kind !== "decided") return { kind: "none" };
    return {
      kind: "proposals",
      proposals: [committedAutoAttemptProposal(bound.expectation).proposal],
    };
  }
}

/** route/engine 共用的可注入实例；生产只在配置显式开启时创建。 */
export function createStoryT3AutoAttemptPort(
  deps: AppDeps,
  options: { autoProgress?: boolean } = {},
): StoryT3AutoAttemptPort {
  return new StoryT3AutoAttemptPort(deps, options);
}

/** 测试/路由查重可直接复用同一 recorder 语义。 */
export function createStoryT3AutoAttemptRecorder(deps: AppDeps): AutoAttemptRecorder {
  if (!deps.arbiter) throw new Error("G5a 自动判定需要 Arbiter");
  return new AutoAttemptRecorder({ store: deps.store, arbiter: deps.arbiter });
}

export type { AutoStoryPlan };
