/**
 * G4-B1 自动判定尝试记录的 EventLog 历史查重。
 *
 * 只认真实 applied `attr.changed` 事件；任何无法精确证明的记录都 fail closed，
 * 绝不以当前 attrs 最后一条替代历史，也不把伪造/缺损凭条降级成“没有记录”。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  AUTO_ATTEMPT_ATTR, autoAttemptFinalCauseId, autoAttemptKeyOf,
  autoAttemptPlaceholderCauseId, decodeAutoAttemptRecord, type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.identity.ts";

export type AutoAttemptLookup =
  | { kind: "none" }
  | { kind: "pending"; seq: number }
  | { kind: "committed"; seq: number }
  | { kind: "conflict"; message: string };

const PLACEHOLDER_CAUSE_PREFIX = "evt_auto_attempt_";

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

/** 从追加式 EventLog 重建某请求的尝试状态。 */
export function inspectAutoAttemptHistory(
  events: readonly Envelope[],
  expectation: AutoAttemptExpectation,
): AutoAttemptLookup {
  const key = autoAttemptKeyOf(expectation);
  const placeholderCause = autoAttemptPlaceholderCauseId(expectation);
  const finalCause = autoAttemptFinalCauseId(expectation);
  let pending: number | undefined;
  let committed: number | undefined;

  for (const event of events) {
    if (event.roomId !== expectation.roomId || !isAutoAttemptEvent(event)) continue;
    const payload = asRecord(event.payload);
    if (!payload || payload.entityId !== expectation.playerId) continue;
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0) {
      return { kind: "conflict", message: "尝试记录的事件序号不可信" };
    }
    const decoded = decodeAutoAttemptRecord(payload.to);
    const cause = event.causedBy;
    const causeSuggestsAttempt = cause === placeholderCause || cause === finalCause ||
      (typeof cause === "string" && cause.startsWith(PLACEHOLDER_CAUSE_PREFIX));
    if (!decoded.ok) {
      if (causeSuggestsAttempt) {
        return { kind: "conflict", message: "尝试记录已损坏，不能当作新请求或成功回执" };
      }
      continue;
    }
    const record = decoded.record;
    if (record.k !== key.digest) {
      if (cause === placeholderCause || cause === finalCause) {
        return { kind: "conflict", message: "尝试记录的键与事件来源不一致" };
      }
      continue;
    }
    if (record.sc !== key.scope || record.fp !== key.fingerprint) {
      return { kind: "conflict", message: "同一 clientTurnId 的自动判定请求内容与已记录不一致" };
    }
    if (event.actorId !== expectation.playerId) {
      return { kind: "conflict", message: "尝试记录的发起者与认证玩家不一致" };
    }
    if (record.st === "p") {
      if (cause !== placeholderCause) {
        return { kind: "conflict", message: "占位记录的 cause 不可信" };
      }
      if (pending !== undefined) {
        return { kind: "conflict", message: "同一请求存在重复占位" };
      }
      pending = event.seq;
      continue;
    }
    if (cause !== finalCause) {
      return { kind: "conflict", message: "最终回执的 cause 不可信" };
    }
    if (committed !== undefined) {
      return { kind: "conflict", message: "同一请求存在重复回执" };
    }
    if (pending === undefined) {
      return { kind: "conflict", message: "最终回执缺少对应的已证明占位" };
    }
    if (event.seq <= pending) {
      return { kind: "conflict", message: "最终回执的前序与占位不一致" };
    }
    committed = event.seq;
  }

  if (committed !== undefined) return { kind: "committed", seq: committed };
  if (pending !== undefined) return { kind: "pending", seq: pending };
  return { kind: "none" };
}
