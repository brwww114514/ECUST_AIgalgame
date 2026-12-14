/**
 * G4-B2：t3 自然对话消费判定的服务端 adapter。
 *
 * 只在显式启用且当前 t3 陈默公开直问时工作：保留占位前快照/序号/桥接上下文，
 * 写一条 B1 pending，调用一次 decideCandidate；成功后才让引擎 +1 并可在同批
 * 追加 committed 回执。不推进剧情、不发许可、不写点/证词。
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

interface AdapterPlan {
  expectation: AutoAttemptExpectation;
  before: { state: WorldState; seq: number };
  bridgeHistory: unknown[];
  decision: unknown;
  decisionOk: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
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
    let decision: unknown;
    let decisionOk = false;
    try {
      const decided = await decideCandidate(this.deps.storyJudge, {
        speakerLabel: T3_BRIDGE_SPEAKER_LABEL,
        targetLabel: T3_BRIDGE_TARGET_LABEL,
        utterance: text,
        targetId: T3_TARGET_ID,
        locationId: pre.preflight.task.doneAtLoc,
        history: bridge.history,
      });
      if (decided.ok) {
        decision = decided.answers;
        decisionOk = true;
      }
    } catch {
      // Jev 异常也保留 pending；仍返回精确 reservation，让普通聊天能按已落盘 seq 提交。
      decisionOk = false;
    }
    const plan: AutoStoryPlan = {
      targetId: T3_TARGET_ID,
      plan: {
        expectation,
        before: { state: beforeState, seq: beforeSeq },
        bridgeHistory: bridge.history,
        decision,
        decisionOk,
      } satisfies AdapterPlan,
      reservation: { expectedSeq: input.seq, state: after, advance: 1 },
    };
    return { kind: "plan", plan };
  }

  async finalize(_input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    return { kind: "none" };
  }

  async settle(input: AutoStorySettleInput): Promise<AutoStorySettleResult> {
    const plan = record(input.plan.plan) as unknown as AdapterPlan | undefined;
    if (!plan?.expectation || !plan.decisionOk) return { kind: "none" };
    return {
      kind: "proposals",
      proposals: [committedAutoAttemptProposal(plan.expectation).proposal] satisfies Proposal[],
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
