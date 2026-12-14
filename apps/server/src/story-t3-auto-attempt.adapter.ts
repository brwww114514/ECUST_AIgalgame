/**
 * G4-B2：t3 自然对话消费判定的服务端 adapter。
 *
 * G4-C2b 起同一 adapter 可在服务端内部 opt-in 为自动推进模式：prepare 先写
 * B1 pending 再调用一次 Jev；partial/complete 只有目标公开 addressed 交付通过
 * 审核后才由引擎原子提交真实业务与 v2 成功回执。默认（未 opt-in）保持 B2 消费
 * 语义，不签发许可、不写点/证词、不推进剧情。
 */
import type { ActorId, Proposal, WorldState } from "../../../packages/shared/src/index.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { decideCandidate } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import { verifyClosedStacksPreflight } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import type {
  AutoStoryFinalizeInput, AutoStoryFinalizeResult, AutoStoryPlan, AutoStoryPort,
  AutoStoryPrepareInput, AutoStoryPrepareResult, AutoStorySettleInput, AutoStorySettleResult,
} from "../../../packages/engine/src/v2/auto-story.ts";
import type { AppDeps } from "./routes.ts";
import { readT3Points, T3_POINTS_ATTR } from "./story-t3-points.ts";
import { readT3BridgeSourceFrom } from "./story-t3-bridge-source.ts";
import { readT3BridgeHistoryForC3 } from "./story-t3-bridge-c2b.ts";
import { T3_BRIDGE_SPEAKER_LABEL, T3_BRIDGE_TARGET_LABEL } from "./story-t3-bridge.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import {
  AutoAttemptRecorder, committedAutoAttemptProposal, normalizeAutoAttemptRequest,
  type AutoAttemptAdmission, type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.ts";
import { autoAttemptFingerprintOf, autoAttemptKeyOf } from "./story-t3-auto-attempt.identity.ts";
import {
  buildT3AutoPlan, checkT3AutoBinding, checkT3CompleteDelivery, checkT3PartialDelivery,
  transitionT3Candidate, type T3AutoDecision, type T3AutoPlan,
} from "./story-t3-auto-plan.ts";
import { buildT3Business } from "./story-t3-batch.ts";
import {
  autoProgressHistoryError, dialogueMemoryText, progressAutoAttemptProposal,
} from "./story-t3-auto-progress.ts";
import { t3PriorBefore, t3PriorMatchesState } from "./story-t3-prior.ts";

interface BoundPlan {
  expectation: AutoAttemptExpectation;
  autoPlan: AutoStoryPlan;
  typed: T3AutoPlan;
  reservation: NonNullable<AutoStoryPlan["reservation"]>;
  progressReceipt?: Proposal;
}

function targetDelivery(input: AutoStoryPrepareInput, playerId: ActorId): AutoAttemptAdmission["delivery"] | undefined {
  return input.deliveries.find((delivery) =>
    delivery.speaker === playerId
    && delivery.to === T3_TARGET_ID
    && delivery.target === T3_TARGET_ID
    && delivery.channels.includes("content"));
}

function stateStillEligible(
  state: Readonly<WorldState>,
  roomId: string,
  playerId: string,
  locId: string,
): boolean {
  const player = state.entities[playerId];
  const target = state.entities[T3_TARGET_ID];
  return state.room.id === roomId
    && player?.kind === "plr" && player.status === "active" && !player.tombstonedAt
    && state.room.members.some((member) => member.actorId === playerId && member.role === "player")
    && target?.kind === "npc" && target.status === "active" && !target.tombstonedAt
    && state.room.scene.locId === locId
    && state.room.scene.presentIds.includes(playerId)
    && state.room.scene.presentIds.includes(T3_TARGET_ID);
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

function t3Task(): (typeof closedTasks)[number] | undefined {
  return closedTasks.find((task) => task.id === T3_STEP);
}

export class StoryT3AutoAttemptPort implements AutoStoryPort {
  private readonly recorder: AutoAttemptRecorder;
  private readonly autoProgress: boolean;
  /** 只认本端口 prepare 生成并在本轮原样传回的计划对象；客户端无法注入。 */
  private readonly bindings = new WeakMap<AutoStoryPlan, BoundPlan>();

  constructor(private readonly deps: AppDeps, options: { autoProgress?: boolean } = {}) {
    if (!deps.arbiter) throw new Error("G4-B2 需要 Arbiter");
    this.autoProgress = options.autoProgress === true;
    this.recorder = new AutoAttemptRecorder({ store: deps.store, arbiter: deps.arbiter });
  }

  async prepare(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult> {
    const utterance = input.utterance;
    const playerId = utterance.speaker;
    if (!playerId || utterance.mode !== "addressed" || utterance.target !== T3_TARGET_ID) return { kind: "skip" };
    const player = input.state.entities[playerId];
    if (!player || player.kind !== "plr") return { kind: "skip" };
    const step = String(player.attrs[closedStacks.keys.step] ?? "");
    const text = utterance.content ?? "";
    const pre = verifyClosedStacksPreflight(input.state, player, { step, target: T3_TARGET_ID, text });
    if (!pre.ok || pre.preflight.task.id !== T3_STEP || pre.preflight.task.doneOnTalk !== T3_TARGET_ID) return { kind: "skip" };
    const points = readT3Points(player.attrs[T3_POINTS_ATTR]);
    if (!points.ok) return { kind: "skip" };
    if (!this.deps.storyJudge) return { kind: "skip" };
    const delivery = targetDelivery(input, playerId);
    if (!delivery) return { kind: "skip" };
    const normalized = normalizeAutoAttemptRequest({
      mode: utterance.mode,
      target: T3_TARGET_ID,
      content: text,
      ...(utterance.action ? { action: utterance.action } : {}),
    });
    if (!normalized.ok) return { kind: "skip" };

    const events = await this.deps.store.events(input.roomId, 0);
    if (this.autoProgress) {
      const historyError = autoProgressHistoryError(events, input.roomId, playerId);
      if (historyError) return { kind: "skip" };
      if (!stateStillEligible(input.state, input.roomId, playerId, pre.preflight.task.doneAtLoc)) return { kind: "skip" };
      const prior = t3PriorBefore(events, input.roomId, playerId, input.seq + 1);
      if (!prior.ok || !t3PriorMatchesState(prior.state, input.state, playerId)) return { kind: "skip" };
    }
    const source = readT3BridgeSourceFrom(
      { roomId: input.roomId, playerId, targetId: T3_TARGET_ID, locationId: pre.preflight.task.doneAtLoc },
      input.state, events, input.seq, this.deps.conversation?.host.getByRoom(input.roomId),
    );
    if (!source.ok) return { kind: "skip" };
    const bridge = readT3BridgeHistoryForC3({ ...source.input, utterance: text });
    const expectation: AutoAttemptExpectation = {
      roomId: input.roomId, actorId: playerId, playerId,
      clientTurnId: input.clientTurnId, request: normalized.request,
    };
    const admission: AutoAttemptAdmission = {
      audited: true, hardPreconditionPassed: true, directTargetId: T3_TARGET_ID,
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
          !stateStillEligible(after, input.roomId, playerId, pre.preflight.task.doneAtLoc)) {
        return { kind: "skip" };
      }
      const request = requestFingerprint(input.roomId, playerId, utterance);
      if (request === undefined || request !== autoAttemptKeyOf(expectation).fingerprint) {
        return { kind: "skip" };
      }
      const eventsAfter = await this.deps.store.events(input.roomId, 0);
      const priorAfter = t3PriorBefore(eventsAfter, input.roomId, playerId, permit.seq + 1);
      if (!priorAfter.ok || !t3PriorMatchesState(priorAfter.state, after, playerId)) return { kind: "skip" };
    }
    // 只调用一次 decideCandidate 与 transitionCandidate；失败与已决由判别联合表达，
    // 不再存在 decision/decisionOk 可能分离的状态。
    let decision: T3AutoDecision;
    try {
      const decided = await decideCandidate(this.deps.storyJudge, {
        speakerLabel: T3_BRIDGE_SPEAKER_LABEL,
        targetLabel: T3_BRIDGE_TARGET_LABEL,
        utterance: text,
        targetId: T3_TARGET_ID,
        locationId: pre.preflight.task.doneAtLoc,
        history: bridge.history,
      });
      decision = decided.ok
        ? { kind: "decided", transition: transitionT3Candidate(points.points, decided.answers) }
        : { kind: "unavailable", code: decided.code };
    } catch {
      // Jev 异常也保留 pending；仍返回精确 reservation，让普通聊天能按已落盘 seq 提交。
      decision = { kind: "unavailable", code: "unavailable" };
    }
    const typed = buildT3AutoPlan({
      expectation,
      before: { state: beforeState, seq: beforeSeq },
      bridgeHistory: bridge.history,
      step: pre.preflight.task.id,
      decision,
    });
    const reservation = { expectedSeq: input.seq, state: after, advance: 1 as const };
    const story = this.autoProgress && typed.formal.kind === "candidate"
      ? typed.formal.story : undefined;
    const autoPlan: AutoStoryPlan = {
      targetId: T3_TARGET_ID,
      plan: typed,
      ...(story ? { story } : {}),
      reservation,
    };
    this.bindings.set(autoPlan, { expectation, autoPlan, typed, reservation });
    return { kind: "plan", plan: autoPlan };
  }

  async finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    const bound = this.bindings.get(input.plan);
    if (!bound) return { kind: "veto" };
    const binding = checkT3AutoBinding(input, bound.typed);
    if (!binding.ok || input.plan.reservation !== bound.reservation) return { kind: "veto" };
    if (!this.autoProgress) return { kind: "none" };
    if (!requestStillMatches(bound, input)) return { kind: "veto" };
    const decision = bound.typed.decision;
    if (decision.kind !== "decided") return { kind: "none" };
    const result = decision.transition.result;
    if (result !== "partial" && result !== "complete") return { kind: "none" };
    const task = t3Task();
    const playerId = bound.typed.binding.playerId;
    if (!task || !stateStillEligible(input.state, input.roomId, playerId, task.doneAtLoc)) {
      return { kind: "none" };
    }
    let events: Awaited<ReturnType<AppDeps["store"]["events"]>>;
    try {
      events = await this.deps.store.events(input.roomId, 0);
    } catch {
      return { kind: "none" };
    }
    if (autoProgressHistoryError(events, input.roomId, playerId)) return { kind: "none" };
    const prior = t3PriorBefore(events, input.roomId, playerId, input.seq + 1);
    if (!prior.ok || !t3PriorMatchesState(prior.state, input.state, playerId)) return { kind: "none" };

    let targetLine: string;
    let targetAction: string | undefined;
    if (result === "complete") {
      const checked = checkT3CompleteDelivery(input, bound.typed);
      if (!checked.ok) return { kind: "veto" };
      const delivery = input.deliveries[0]!;
      targetLine = delivery.content!;
    } else {
      const checked = checkT3PartialDelivery(input, bound.typed);
      if (!checked.ok) return { kind: "veto" };
      const delivery = input.deliveries[0]!;
      targetLine = delivery.content!;
      targetAction = delivery.action;
    }
    const targetMemoryText = dialogueMemoryText(targetLine, targetAction);
    if (!targetMemoryText) return { kind: "veto" };
    const player = input.state.entities[playerId];
    const target = input.state.entities[T3_TARGET_ID];
    if (!player || player.kind !== "plr" || !target || target.kind !== "npc") return { kind: "veto" };
    let business;
    try {
      business = buildT3Business({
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
    const binding = checkT3AutoBinding(input, bound.typed);
    if (!binding.ok || input.plan.reservation !== bound.reservation) return { kind: "none" };
    if (this.autoProgress) {
      if (!requestStillMatches(bound, input)) return { kind: "none" };
      const task = t3Task();
      const playerId = bound.typed.binding.playerId;
      if (!task || !stateStillEligible(input.state, input.roomId, playerId, task.doneAtLoc)) {
        return { kind: "none" };
      }
      let events: Awaited<ReturnType<AppDeps["store"]["events"]>>;
      try {
        events = await this.deps.store.events(input.roomId, 0);
      } catch {
        return { kind: "none" };
      }
      if (autoProgressHistoryError(events, input.roomId, playerId)) return { kind: "none" };
      const prior = t3PriorBefore(events, input.roomId, playerId, input.seq + 1);
      if (!prior.ok || !t3PriorMatchesState(prior.state, input.state, playerId)) {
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
  if (!deps.arbiter) throw new Error("G4-B2 需要 Arbiter");
  return new AutoAttemptRecorder({ store: deps.store, arbiter: deps.arbiter });
}

export type { AutoStoryPlan };
