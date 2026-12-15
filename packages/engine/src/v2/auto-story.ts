/**
 * 可选自动剧情钩子（G4-A，引擎内部接口，不是公开契约）。
 *
 * 引擎只负责两件事：在玩家审核之后、NPC 生成之前调用一次 `prepare`；
 * 在目标 NPC 的发言通过审核之后、整轮提交之前调用一次 `finalize`。
 * 这里不认剧本、任务、人物或结果枚举；具体资格、判词与 Proposal 都由服务端实现。
 *
 * 关键边界：
 * - `prepare` 只拿到本轮真实玩家投递，不能每 NPC 调一次；
 * - `finalize` 只拿到通过审核的目标 NPC 公开投递，不接收拒审正文/心理正文；
 * - 本类型不携带 token、不写会话对象，也不进入外部输出。
 */
import type {
  ActorId,
  ConversationSessionV2,
  Proposal,
  RoomId,
  Utterance,
  WorldState,
} from "../../../shared/src/index.ts";
import type { InternalDelivery } from "./delivery.ts";
import type { NpcStoryView } from "./npc-view.ts";

/** 一次真实玩家投递的只读快照；调用方不得据此直接写状态。 */
export interface AutoStoryPrepareInput {
  roomId: RoomId;
  state: Readonly<WorldState>;
  session: Readonly<ConversationSessionV2>;
  clientTurnId: string;
  seq: number;
  utterance: Utterance;
  /** 本轮玩家发言产生的实际投递（含各接收者副本）。 */
  deliveries: readonly InternalDelivery[];
}

/**
 * 服务端拥有的临时计划。`plan` 对引擎完全透明；`story` 只给目标 NPC 的
 * prompt 覆盖用，通常是带 `permitCandidate` 的完整视图，由现有 permitGate 再裁决。
 */
export interface AutoStoryPlan {
  targetId: ActorId;
  plan: unknown;
  /** 可选：只给目标 NPC 的临时剧情视图；不提供时沿用原投影（B2 消费判定不需要许可视图）。 */
  story?: NpcStoryView;
  /**
   * 可选：服务端在 prepare 内已完成的持久预留。仅允许精确 +1；引擎据此把 ctx.seq
   * 前移一次，并用同一份落盘后快照计算后续 expectAttrs，绝不自行重新猜序号。
   */
  reservation?: {
    expectedSeq: number;
    state: WorldState;
    advance: 1;
  };
}

export type AutoStoryPrepareResult =
  | { kind: "skip" }
  | { kind: "unavailable" }
  | { kind: "plan"; plan: AutoStoryPlan };

/** 只含审核通过的目标 NPC 交付；拒审、心理、私聊副本不会出现在这里。 */
export interface AutoStoryFinalizeInput {
  roomId: RoomId;
  state: Readonly<WorldState>;
  session: Readonly<ConversationSessionV2>;
  clientTurnId: string;
  seq: number;
  playerId?: ActorId;
  utterance: Utterance;
  plan: AutoStoryPlan;
  deliveries: readonly InternalDelivery[];
}

/**
 * `none`：目标回复可以正常提交，但不写剧情；
 * `veto`：目标整个输出与剧情一起丢弃（已通过的投递也不能先发再撤）；
 * `commit`：把提案并入同一次 Arbiter.apply，与目标回复同批提交（旧路径）；
 * `atomic`：仅暂存目标台词与业务提案，必须等 settle 返回唯一终回执后再一起发布/提交。
 */
export type AutoStoryFinalizeResult =
  | { kind: "none" }
  | { kind: "veto" }
  | { kind: "commit"; proposals: readonly Proposal[] }
  | {
    kind: "atomic";
    proposals: readonly Proposal[];
    /**
     * 服务端从本次已验证 reservation 构造的唯一终回执。引擎在调用 settle 前
     * 独立快照并绑定；settle 必须原样返回这一枚，不能返回后才与自身比较。
     */
    expectedReceipt?: Proposal;
  };

export interface AutoStoryPort {
  prepare(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult>;
  finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult>;
  /**
   * 可选：finalize 之后、commitStep 之前调用一次。用于把“已消费判定”的私有回执
   * 并入同一次提交；只有 prepare 返回 plan 才会调用，错误不得阻断普通聊天。
   */
  settle?(input: AutoStorySettleInput): Promise<AutoStorySettleResult>;
}

export interface AutoStorySettleInput {
  roomId: RoomId;
  state: Readonly<WorldState>;
  session: Readonly<ConversationSessionV2>;
  clientTurnId: string;
  seq: number;
  playerId: ActorId;
  utterance: Utterance;
  plan: AutoStoryPlan;
  targetPublished: boolean;
  /** 仅 atomic finalize 后提供：服务端必须原样带回 token，且只返回这一枚终回执。 */
  atomic?: { token: AutoStoryAtomicToken };
}

/** 引擎铸造的不透明能力；没有可序列化品牌，只能原样带回本次 settle。 */
export type AutoStoryAtomicToken = object;

export type AutoStorySettleResult =
  | { kind: "none" }
  | { kind: "proposals"; proposals: readonly Proposal[] }
  | { kind: "atomic_receipt"; token: AutoStoryAtomicToken; receipt: Proposal };
