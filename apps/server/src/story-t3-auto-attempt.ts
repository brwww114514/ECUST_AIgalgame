/**
 * G4-B1：t3 自然对话自动判定的私有尝试记录（服务端内部组件）。
 *
 * 边界：
 * - 只管 t3 自动判定；显式 `/story/verify` 的回执不在这里读写。
 * - `prepare` 必须在调用方持有房间串行锁时调用；本组件不自己取锁，也不借占位改
 *   `seq`。占位成功才返回精确的新 seq；查重/占位失败一律不返回许可。
 * - 记录只写本人 `story_t3_auto_attempt`，历史从 EventLog 的 applied `attr.changed`
 *   重建；不回读 `snapshot.attrs`，因此旧键被新键覆盖后仍能识别原请求。
 * - 记录只含作用域/键/指纹摘要与 pending/committed 状态；不存原话、证词、模型结果、
 *   奖励或台词。已提交只表示“该请求已消费”，不能据此重建结果。
 */
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";
import {
  AUTO_ATTEMPT_ATTR, autoAttemptPlaceholderCause, normalizeAutoAttemptRequest,
  pendingAutoAttemptProposal,
  type AutoAttemptAdmission, type AutoAttemptExpectation, type AutoAttemptKey,
} from "./story-t3-auto-attempt.identity.ts";
import {
  inspectAutoAttemptHistory, type AutoAttemptLookup,
} from "./story-t3-auto-attempt.lookup.ts";

export * from "./story-t3-auto-attempt.identity.ts";
export * from "./story-t3-auto-attempt.lookup.ts";

export interface AutoAttemptPrepareInput {
  roomId: string;
  actorId: string;
  playerId: string;
  clientTurnId: string;
  request: AutoAttemptExpectation["request"];
  admission: AutoAttemptAdmission;
  /** 调用方在房间锁内读到的真实 seq；本组件只把它交给 Arbiter，不自己 load。 */
  expectedSeq: number;
  now?: number;
}

export type AutoAttemptPrepareOutcome =
  | { kind: "ineligible"; message: string }
  | { kind: "pending"; seq: number }
  | { kind: "committed"; seq: number }
  | { kind: "conflict"; message: string }
  | { kind: "failed"; code: string; message: string }
  | { kind: "permit"; seq: number; key: AutoAttemptKey; expectation: AutoAttemptExpectation };

export interface AutoAttemptServiceDeps {
  store: {
    events(roomId: string, fromSeq?: number): Promise<Envelope[]>;
  };
  arbiter: {
    apply(
      roomId: string,
      proposals: Proposal[],
      cause: Envelope,
      opts: { expectedSeq?: number },
    ): Promise<{
      ok: boolean;
      seq: number;
      events: Envelope[];
      error?: { code: string; message: string };
    }>;
  };
  now?: () => number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function admissionError(
  expectation: AutoAttemptExpectation,
  admission: AutoAttemptAdmission,
): string | undefined {
  const request = expectation.request;
  if (!admission.audited) return "玩家审核未通过";
  if (!admission.hardPreconditionPassed) return "剧本硬前置未通过";
  if (request.mode !== "addressed") return "自动判定只接受公开 addressed 直问";
  if (!request.target) return "自动判定缺少单一目标";
  if (!request.content) return "自动判定缺少真实正文";
  if (admission.directTargetId !== request.target) return "单一直问目标与请求不一致";
  const delivery = admission.delivery;
  if (delivery.speaker !== expectation.actorId) return "投递发起者不是当前玩家";
  if (delivery.to !== request.target) return "投递没有发给直问目标";
  if (delivery.mode !== "addressed") return "玩家投递不是 addressed";
  if (delivery.target !== request.target) return "投递目标与请求不一致";
  if (!delivery.channels || !delivery.channels.includes("content")) return "投递缺少正文通道";
  if (delivery.channels.includes("notice")) return "投递包含 notice";
  if (delivery.notice !== undefined) return "投递携带 notice 文本";
  if ((delivery.content ?? "").trim() !== request.content) return "投递正文与请求不一致";
  const action = (delivery.action ?? "").trim();
  if (request.action !== undefined) {
    if (!delivery.channels.includes("action") || action !== request.action) {
      return "投递动作与请求不一致";
    }
  } else {
    // channels 是模式可用通道（delivery.ts:188），不等于实际内容；无 action 字段时
    // action 通道存在是合法的，只有夹带非空动作才拒绝。
    if (action !== "") return "投递夹带了未请求的动作";
  }
  return undefined;
}

/**
 * 房锁内组件。调用方负责与聊天/剧情共用同一把房间串行锁；`prepare` 只使用传入
 * 的 expectedSeq，不读取新屏障、不自行推进序号。
 */
export class AutoAttemptRecorder {
  private readonly deps: AutoAttemptServiceDeps;

  constructor(deps: AutoAttemptServiceDeps) {
    this.deps = deps;
  }

  async inspect(expectation: AutoAttemptExpectation): Promise<AutoAttemptLookup> {
    const events = await this.deps.store.events(expectation.roomId, 0);
    return inspectAutoAttemptHistory(events, expectation);
  }

  async prepare(input: AutoAttemptPrepareInput): Promise<AutoAttemptPrepareOutcome> {
    if (!Number.isSafeInteger(input.expectedSeq) || input.expectedSeq < 0) {
      return { kind: "failed", code: "E_SCHEMA_INVALID", message: "expectedSeq 必须是非负安全整数" };
    }
    if (input.actorId !== input.playerId) {
      return { kind: "ineligible", message: "认证玩家与玩家实体不一致" };
    }
    if (!input.roomId || !input.clientTurnId || input.clientTurnId.length > 120) {
      return { kind: "failed", code: "E_SCHEMA_INVALID", message: "roomId/clientTurnId 必填" };
    }
    const normalized = normalizeAutoAttemptRequest(input.request);
    if (!normalized.ok) {
      return { kind: "failed", code: "E_SCHEMA_INVALID", message: normalized.message };
    }
    const expectation: AutoAttemptExpectation = {
      roomId: input.roomId,
      actorId: input.actorId,
      playerId: input.playerId,
      clientTurnId: input.clientTurnId,
      request: normalized.request,
    };
    // 先认证身份/历史，再走资格门：同键改方式/目标也必须表现为冲突，而不是
    // 被新一轮资格门吞掉；查重本身不写任何状态。
    const lookup = await this.inspect(expectation);
    if (lookup.kind !== "none") return lookup;

    const message = admissionError(expectation, input.admission);
    if (message) return { kind: "ineligible", message };

    const built = pendingAutoAttemptProposal(expectation);
    const cause = autoAttemptPlaceholderCause(
      expectation, input.expectedSeq, input.now ?? this.deps.now?.() ?? Date.now(),
    );
    let result: Awaited<ReturnType<AutoAttemptServiceDeps["arbiter"]["apply"]>>;
    try {
      result = await this.deps.arbiter.apply(
        expectation.roomId,
        [built.proposal],
        cause,
        { expectedSeq: input.expectedSeq },
      );
    } catch (error) {
      // 落盘结果不明：不读新 load、不重试、不返回许可。
      return {
        kind: "failed",
        code: "E_STORE_FAULT",
        message: error instanceof Error ? error.message : "占位落盘结果不明",
      };
    }
    if (!result.ok) {
      return {
        kind: "failed",
        code: result.error?.code ?? "E_STORE_FAULT",
        message: result.error?.message ?? "占位提交失败",
      };
    }
    if (result.events.length !== 1) {
      return { kind: "failed", code: "E_STORE_FAULT", message: "占位批次必须恰好一条私有事件" };
    }
    const event = result.events[0]!;
    const payload = asRecord(event.payload);
    if (event.type !== "attr.changed" ||
        event.roomId !== expectation.roomId ||
        event.actorId !== expectation.playerId ||
        event.causedBy !== cause.id ||
        event.seq !== input.expectedSeq + 1 ||
        payload?.entityId !== expectation.playerId ||
        payload.key !== AUTO_ATTEMPT_ATTR ||
        payload.to !== built.value) {
      return { kind: "failed", code: "E_STORE_FAULT", message: "占位事件身份/前序/内容与预期不一致" };
    }
    return {
      kind: "permit",
      seq: event.seq,
      key: built.key,
      expectation,
    };
  }
}
