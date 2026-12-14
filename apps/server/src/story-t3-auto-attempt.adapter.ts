/**
 * G4-B2：t3 自然对话消费判定的服务端 adapter。
 *
 * 只在显式启用且当前 t3 陈默公开直问时工作：保留占位前快照/序号/桥接上下文，
 * 写一条 B1 pending，调用一次 decideCandidate；成功后才让引擎 +1 并可在同批
 * 追加 committed 回执。默认仍为消费模式：不推进剧情、不发许可、不写点/证词。
 *
 * G4-C1 起内部计划改成可判别联合，并由本端口用 WeakMap 做运行时绑定；只有本端口
 * 生成且同房/同玩家/同目标/同 clientTurnId/同一步/同一次 reservation 的计划才能
 * 进入 finalize/settle。正式许可只在 complete 时进入 typed plan 的 formal 字段，
 * 默认不挂到 AutoStoryPlan.story，也不会出现在 SSE/事件/prompt 里。
 */
import type { ActorId, Proposal, WorldState } from "../../../packages/shared/src/index.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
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
import {
  buildT3AutoPlan, checkT3AutoBinding, transitionT3Candidate,
  type T3AutoDecision, type T3AutoPlan,
} from "./story-t3-auto-plan.ts";

interface BoundPlan {
  expectation: AutoAttemptExpectation;
  autoPlan: AutoStoryPlan;
  typed: T3AutoPlan;
  reservation: NonNullable<AutoStoryPlan["reservation"]>;
}

function targetDelivery(input: AutoStoryPrepareInput, playerId: ActorId): AutoAttemptAdmission["delivery"] | undefined {
  return input.deliveries.find((delivery) =>
    delivery.speaker === playerId
    && delivery.to === T3_TARGET_ID
    && delivery.target === T3_TARGET_ID
    && delivery.channels.includes("content"));
}

export class StoryT3AutoAttemptPort implements AutoStoryPort {
  private readonly recorder: AutoAttemptRecorder;
  /** 只认本端口 prepare 生成并在本轮原样传回的计划对象；客户端无法注入。 */
  private readonly bindings = new WeakMap<AutoStoryPlan, BoundPlan>();

  constructor(private readonly deps: AppDeps) {
    if (!deps.arbiter) throw new Error("G4-B2 需要 Arbiter");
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
    const autoPlan: AutoStoryPlan = {
      targetId: T3_TARGET_ID,
      plan: typed,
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
    // B2 默认消费模式：不签发证词，也不把 complete 当作已交付；普通聊天照旧。
    return { kind: "none" };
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
    if (bound.typed.decision.kind !== "decided") return { kind: "none" };
    return {
      kind: "proposals",
      proposals: [committedAutoAttemptProposal(bound.expectation).proposal],
    };
  }
}

/** route/engine 共用的可注入实例；生产只在配置显式开启时创建。 */
export function createStoryT3AutoAttemptPort(deps: AppDeps): StoryT3AutoAttemptPort {
  return new StoryT3AutoAttemptPort(deps);
}

/** 测试/路由查重可直接复用同一 recorder 语义。 */
export function createStoryT3AutoAttemptRecorder(deps: AppDeps): AutoAttemptRecorder {
  if (!deps.arbiter) throw new Error("G4-B2 需要 Arbiter");
  return new AutoAttemptRecorder({ store: deps.store, arbiter: deps.arbiter });
}

export type { AutoStoryPlan };
