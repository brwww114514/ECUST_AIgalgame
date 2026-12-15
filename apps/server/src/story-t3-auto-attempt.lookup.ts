/**
 * G4-B1 自动判定尝试记录的 EventLog 历史查重与最终批次证明。
 *
 * 只认真实 applied `attr.changed` 事件；任何无法精确证明的记录都 fail closed。
 * 反向约束：无关请求的坏记录不能被当成“本请求损坏”而锁住整个房间。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { fitMemoryContent } from "../../../packages/engine/src/v2/conversation.helpers.ts";
import {
  AUTO_ATTEMPT_ATTR, autoAttemptFinalCauseId, autoAttemptKeyOf,
  autoAttemptPlaceholderCauseId, autoAttemptRecord, decodeAutoAttemptRecord,
  encodeAutoAttemptRecord, type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.identity.ts";
import { decodeAutoProgressRecord, validateAutoProgressBatch } from "./story-t3-auto-progress.ts";
import type { T3Point } from "./story-t3-points.ts";

export type AutoAttemptLookup =
  | { kind: "none" }
  | { kind: "pending"; seq: number }
  | {
    kind: "committed"; seq: number;
    /** 只有 v2 成功记录才带自动推进结果；v1 仅证明 B2 消费。 */
    auto?: { result: "partial" | "complete"; added: T3Point[] };
  }
  | { kind: "conflict"; message: string };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isAutoAttemptEvent(event: Envelope): boolean {
  if (event.type !== "attr.changed") return false;
  const payload = asRecord(event.payload);
  return payload?.key === AUTO_ATTEMPT_ATTR;
}

function payloadString(event: Envelope, key: string): string | undefined {
  const payload = asRecord(event.payload);
  return typeof payload?.[key] === "string" ? payload[key] as string : undefined;
}

function isRelatedToKey(event: Envelope, keyDigest: string): boolean {
  const raw = payloadString(event, "to");
  return raw !== undefined && raw.includes(keyDigest);
}

function playerMemoryFor(
  events: readonly Envelope[],
  expectation: AutoAttemptExpectation,
  finalCause: string,
): Envelope | undefined {
  const expected = fitMemoryContent(
    `${expectation.request.content ?? ""}${expectation.request.action ? ` (${expectation.request.action})` : ""}`,
  );
  return events.find((event) => {
    if (event.type !== "memory.written" || event.causedBy !== finalCause) return false;
    const payload = asRecord(event.payload);
    if (payload?.ownerId !== expectation.playerId) return false;
    if (!Array.isArray(payload.tags) || !payload.tags.includes("dialogue")) return false;
    return payload.content === expected;
  });
}

/**
 * 最终事件必须在一个完整、连续的 `evt_conv_*` 批次里：紧邻 pending 之后，
 * 同房同发起者，seq 连续唯一，含玩家本人对应 dialogue 记忆，自动回执唯一且最后。
 */
function committedBatchError(
  events: readonly Envelope[],
  expectation: AutoAttemptExpectation,
  pending: Envelope,
  committed: Envelope,
): string | undefined {
  const finalCause = autoAttemptFinalCauseId(expectation);
  const batch = events
    .filter((event) => event.roomId === expectation.roomId
      && event.causedBy === finalCause
      && event.actorId === expectation.playerId)
    .sort((a, b) => a.seq - b.seq);
  if (!batch.includes(committed)) return "最终回执不在可证明的本房本玩家批次中";
  const seqs = batch.map((event) => event.seq);
  for (let i = 0; i < seqs.length; i += 1) {
    if (!Number.isSafeInteger(seqs[i]) || seqs[i] !== pending.seq + 1 + i) {
      return "最终批次 seq 不连续、重复或未紧邻占位";
    }
  }
  if (committed.seq !== batch[batch.length - 1]!.seq) return "自动回执必须位于最终批次最后";
  const autoEvents = batch.filter(isAutoAttemptEvent);
  if (autoEvents.length !== 1 || autoEvents[0] !== committed) {
    return "最终批次必须恰有一条自动回执";
  }
  const others = batch.filter((event) => event !== committed);
  if (others.some((event) => event.type === "attr.changed"
    && asRecord(event.payload)?.key !== AUTO_ATTEMPT_ATTR)) {
    return "旧消费回执批次夹带业务属性写入，不能充当自动得分";
  }
  if (others.some((event) => {
    if (event.type !== "memory.written") return false;
    const tags = asRecord(event.payload)?.tags;
    return Array.isArray(tags) && tags.some((tag) =>
      tag === "story" || tag === "closed_stacks" || tag === "核对");
  })) {
    return "旧消费回执批次夹带剧情记忆，不能充当自动得分";
  }
  if (playerMemoryFor(batch, expectation, finalCause) === undefined) {
    return "最终批次缺少玩家本人对应的 dialogue 记忆";
  }
  if (payloadString(pending, "to") !== payloadString(committed, "from")) {
    return "pending 与最终回执的 from/to 不连续";
  }
  const expectedCommitted = encodeAutoAttemptRecord(autoAttemptRecord(expectation, "c"));
  if (payloadString(committed, "to") !== expectedCommitted) {
    return "最终回执与当前请求的 committed 记录不一致";
  }
  return undefined;
}

/** 从追加式 EventLog 重建某请求的尝试状态。 */
export function inspectAutoAttemptHistory(
  events: readonly Envelope[],
  expectation: AutoAttemptExpectation,
): AutoAttemptLookup {
  const key = autoAttemptKeyOf(expectation);
  const placeholderCause = autoAttemptPlaceholderCauseId(expectation);
  const finalCause = autoAttemptFinalCauseId(expectation);
  let pending: Envelope | undefined;
  let committed: Envelope | undefined;
  let committedProgress = false;

  for (const event of events) {
    if (event.roomId !== expectation.roomId) continue;
    const cause = event.causedBy;
    const autoEvent = isAutoAttemptEvent(event);
    const payload = autoEvent ? asRecord(event.payload) : undefined;

    // 本请求的占位 cause 是专属命名空间：出现任何错误形状都必须阻断，不能降级。
    if (cause === placeholderCause) {
      if (!autoEvent || payload?.entityId !== expectation.playerId ||
          event.actorId !== expectation.playerId) {
        return { kind: "conflict", message: "占位事件的类型/房间/owner/actor 与预期不一致" };
      }
      const decoded = decodeAutoAttemptRecord(payload.to);
      if (!decoded.ok || decoded.record.k !== key.digest ||
          decoded.record.sc !== key.scope || decoded.record.fp !== key.fingerprint ||
          decoded.record.st !== "p") {
        return { kind: "conflict", message: "占位记录的键/指纹/状态不可信" };
      }
      if (pending) return { kind: "conflict", message: "同一请求存在重复占位" };
      pending = event;
      continue;
    }

    if (cause === finalCause && autoEvent) {
      const decoded = decodeAutoAttemptRecord(payload?.to);
      const progress = decodeAutoProgressRecord(payload?.to);
      const record = decoded.ok ? decoded.record : progress.ok ? progress.record : undefined;
      const related = event.actorId === expectation.playerId ||
        payload?.entityId === expectation.playerId ||
        (record !== undefined && record.k === key.digest);
      // 同房同 cause 的普通聊天不是伪造；只有与本次自动回执相关的错误才阻断。
      if (!related) continue;
      if (event.actorId !== expectation.playerId || payload?.entityId !== expectation.playerId ||
          record === undefined || record.k !== key.digest ||
          record.sc !== key.scope || record.fp !== key.fingerprint ||
          record.st !== "c") {
        return { kind: "conflict", message: "最终回执的 owner/key/cause/记录不可信" };
      }
      if (committed) return { kind: "conflict", message: "同一请求存在重复回执" };
      committed = event;
      committedProgress = progress.ok;
      continue;
    }

    if (autoEvent) {
      // 别的请求的 pending 不应锁住本请求；但本键的摘要/记录出现在错误 cause 下必须阻断。
      const decoded = decodeAutoAttemptRecord(payload?.to);
      const progress = decodeAutoProgressRecord(payload?.to);
      if ((decoded.ok && decoded.record.k === key.digest) ||
          (progress.ok && progress.record.k === key.digest) ||
          isRelatedToKey(event, key.digest)) {
        return { kind: "conflict", message: "本请求记录出现在错误 cause/位置" };
      }
      // 无关的坏 pending 只忽略，不降级成伪造证据。
    }
  }

  if (committed) {
    if (!pending) return { kind: "conflict", message: "最终回执缺少对应的已证明占位" };
    if (committedProgress) {
      const checked = validateAutoProgressBatch(events, expectation, pending, committed);
      if (!checked.ok) return { kind: "conflict", message: checked.message };
      return {
        kind: "committed", seq: committed.seq,
        auto: { result: checked.result, added: checked.added },
      };
    }
    const error = committedBatchError(events, expectation, pending, committed);
    if (error) return { kind: "conflict", message: error };
    return { kind: "committed", seq: committed.seq };
  }
  if (pending) {
    // 占位必须是独立单条：同一占位 cause 下不允许夹带其他事件。
    const sameCause = events.filter((event) => event.causedBy === placeholderCause);
    if (sameCause.length !== 1 || sameCause[0] !== pending) {
      return { kind: "conflict", message: "占位不是独立单条事件" };
    }
    return { kind: "pending", seq: pending.seq };
  }
  return { kind: "none" };
}
