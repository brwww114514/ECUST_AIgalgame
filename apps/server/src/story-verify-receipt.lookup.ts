/**
 * 核对回执的共享查找/批次骨架。
 *
 * 旧路由只调用窄接口 inspectVerifyReceipt；它遇到 v2 键必须安全 409，不能把
 * partial 当 accepted/rejected。C3 才切到 inspectVerifyReceiptDetailed 的完整
 * 结果。v1 的校验分支保持 G3.2a 的既有语义。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  decodeVerifyReceipt, isVerifyCauseForRoom, VERIFY_RECEIPT_ATTR, verifyCausePriorSeq, verifyKeyOf,
  type VerifyExpectation, type VerifyKey, type VerifyReceipt, type VerifyReceiptFeedback,
} from "./story-verify-receipt.ts";
import {
  decodeVerifyReceiptV2, T3_STEP, T3_TARGET_ID, type T3Receipt, type T3VerifyFeedback, type T3VerifyResult,
} from "./story-verify-receipt-v2.ts";
import { validateT3ReceiptBatch } from "./story-verify-receipt-v2-batch.ts";
import { t3PriorBefore } from "./story-t3-prior.ts";

export type VerifyReceiptLookup =
  | { kind: "none" }
  | { kind: "replay"; accepted: true }
  | { kind: "replay"; accepted: false; feedback: VerifyReceiptFeedback }
  | { kind: "conflict"; message: string };

export type VerifyReceiptDetailedLookup =
  | { kind: "none" }
  | { kind: "v1"; accepted: true }
  | { kind: "v1"; accepted: false; feedback: VerifyReceiptFeedback }
  | {
    kind: "v2";
    accepted: boolean;
    result: T3VerifyResult;
    feedback: T3VerifyFeedback;
  }
  | { kind: "conflict"; message: string };

type DecodedReceipt = VerifyReceipt | T3Receipt;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function payloadOf(event: Envelope): Record<string, unknown> | undefined {
  return asRecord(event.payload);
}

function isReceiptEvent(event: Envelope, playerId: string): boolean {
  if (event.type !== "attr.changed") return false;
  const payload = payloadOf(event);
  return payload?.key === VERIFY_RECEIPT_ATTR && payload.entityId === playerId;
}

function hasV2ReceiptForPlayer(events: readonly Envelope[], playerId: string): boolean {
  return events.some((event) => {
    if (!isReceiptEvent(event, playerId)) return false;
    const payload = payloadOf(event);
    return typeof payload?.to === "string" && decodeVerifyReceiptV2(payload.to).ok;
  });
}

function nextStepOf(step: string): string | undefined {
  const index = closedTasks.findIndex((task) => task.id === step);
  return index >= 0 ? closedTasks[index + 1]?.id : undefined;
}

function stateReceiptConflict(raw: unknown, expectation: VerifyExpectation, key: VerifyKey): string | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  const v1 = decodeVerifyReceipt(raw);
  if (v1.ok) {
    if (v1.receipt.k !== key.digest) return undefined;
    if (v1.receipt.s !== key.scope || v1.receipt.fp !== key.fingerprint || v1.receipt.step !== expectation.step) {
      return "同一 clientTurnId 的核对请求内容与已提交回执不一致，请刷新后使用新的 clientTurnId。";
    }
    return "核对回执事件缺失，不能证明已经提交；请刷新后重试。";
  }
  const v2 = decodeVerifyReceiptV2(raw);
  if (v2.ok) {
    if (v2.receipt.k !== key.digest) return undefined;
    if (v2.receipt.s !== key.scope || v2.receipt.fp !== key.fingerprint || v2.receipt.step !== expectation.step) {
      return "同一 clientTurnId 的核对请求内容与已提交回执不一致，请刷新后使用新的 clientTurnId。";
    }
    return "核对回执事件缺失，不能证明已经提交；请刷新后重试。";
  }
  // 回执损坏但还能看出是同一个键：不能重判，也不能假装成功。
  return raw.includes(key.digest)
    ? "核对回执已损坏，不能重放；请刷新后使用新的 clientTurnId。"
    : undefined;
}

function inspectV1Batch(
  others: readonly Envelope[],
  receipt: VerifyReceipt,
  expectation: VerifyExpectation,
): VerifyReceiptDetailedLookup {
  if (receipt.r === "accepted") {
    const next = nextStepOf(receipt.step);
    const task = closedTasks.find((entry) => entry.id === receipt.step);
    if (!next || !task) {
      return { kind: "conflict", message: "核对回执的步骤不在当前剧本中，不能重放。" };
    }
    const targetId = task.doneOnTalk;
    let steps = 0;
    let playerMemories = 0;
    let targetMemories = 0;
    for (const entry of others) {
      if (entry.type === "attr.changed") {
        const body = payloadOf(entry);
        if (!body || typeof body.key !== "string") {
          return { kind: "conflict", message: "核对批次含无法校验的属性写入，不能重放。" };
        }
        if (body.key === closedStacks.keys.step) {
          if (body.entityId !== expectation.playerId || body.to !== next) {
            return { kind: "conflict", message: "核对回执的步骤推进不一致，不能重放。" };
          }
          const fromOk = body.from === receipt.step ||
            (receipt.step === closedTasks[0]?.id &&
              (body.from === null || body.from === "" || body.from === undefined));
          if (!fromOk) {
            return { kind: "conflict", message: "核对回执的步骤起点不一致，不能重放。" };
          }
          steps += 1;
        } else if (body.key === "story_evidence") {
          if (body.entityId !== expectation.playerId) {
            return { kind: "conflict", message: "核对批次把证据写给了错误角色，不能重放。" };
          }
        } else if (body.key === "story_known_evidence" || body.key === "story_testimony") {
          if (!targetId || body.entityId !== targetId) {
            return { kind: "conflict", message: "核对批次把证词写给了错误角色，不能重放。" };
          }
        } else if (body.key === VERIFY_RECEIPT_ATTR) {
          if (body.entityId !== expectation.playerId) {
            return { kind: "conflict", message: "核对批次含其他角色的回执写入，不能重放。" };
          }
        } else {
          return { kind: "conflict", message: "核对批次含无关属性写入，不能重放。" };
        }
        continue;
      }
      if (entry.type !== "memory.written") {
        return { kind: "conflict", message: "核对批次含无关事件，不能重放。" };
      }
      const body = payloadOf(entry);
      const tags = Array.isArray(body?.tags)
        ? body.tags.filter((tag): tag is string => typeof tag === "string")
        : [];
      if (!body || body.visibility !== "private" ||
        !["story", "closed_stacks", "核对"].every((tag) => tags.includes(tag))) {
        return { kind: "conflict", message: "核对批次含来源不明的记忆写入，不能重放。" };
      }
      if (body.ownerId === expectation.playerId) {
        playerMemories += 1;
      } else if (targetId && body.ownerId === targetId) {
        targetMemories += 1;
      } else {
        return { kind: "conflict", message: "核对批次把记忆写给了无关角色，不能重放。" };
      }
    }
    if (steps !== 1 || playerMemories !== 1) {
      return { kind: "conflict", message: "核对回执与真实提交批次不一致，不能重放。" };
    }
    if (targetId) {
      if (targetMemories !== 1) {
        return { kind: "conflict", message: "核对回执缺少对在场目标的核对记忆，不能重放。" };
      }
    } else if (targetMemories !== 0) {
      return { kind: "conflict", message: "核对回执含多余的证词记忆，不能重放。" };
    }
    return { kind: "v1", accepted: true };
  }

  if (others.length > 0) {
    return { kind: "conflict", message: "拒绝回执批次含其他写入，不能重放。" };
  }
  if (!receipt.fb) {
    return { kind: "conflict", message: "拒绝回执缺少反馈码，不能重放。" };
  }
  return { kind: "v1", accepted: false, feedback: receipt.fb };
}

export interface T3BatchShape {
  roomId: string;
  actorId: string;
  playerId: string;
  step: string;
  target?: string;
}

export type T3BatchInspection =
  | { ok: true; result: T3VerifyResult; feedback: T3VerifyFeedback }
  | { ok: false; message: string };

/**
 * C2b 共享入口：只校验一条回执对应的真实 batch 形状，不比对 clientTurnId/回执键。
 * 键/scope/fp 仍由调用方按自己的请求或相邻真实正文比较。
 */
export function inspectT3BatchEvent(
  events: readonly Envelope[],
  event: Envelope,
  receipt: T3Receipt,
  shape: T3BatchShape,
): T3BatchInspection {
  if (shape.step !== T3_STEP || shape.target !== T3_TARGET_ID) {
    return { ok: false, message: "v2 回执不属于剧本指定的 t3/陈默，不能重放。" };
  }
  if (event.roomId !== shape.roomId || event.actorId !== shape.actorId) {
    return { ok: false, message: "核对回执不属于当前房间或角色，不能重放。" };
  }
  if (!isVerifyCauseForRoom(event.causedBy, shape.roomId)) {
    return { ok: false, message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const priorSeq = verifyCausePriorSeq(event.causedBy, shape.roomId);
  if (priorSeq === undefined) {
    return { ok: false, message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const same = events.filter((entry) => entry.causedBy === event.causedBy)
    .sort((left, right) => left.seq - right.seq);
  const firstSeq = same[0]?.seq;
  const lastSeq = same[same.length - 1]?.seq;
  if (firstSeq === undefined || lastSeq === undefined) {
    return { ok: false, message: "核对回执批次为空，不能重放。" };
  }
  if (firstSeq !== priorSeq + 1) {
    return { ok: false, message: "核对回执批次的前序号不一致，不能重放。" };
  }
  if (!same.every((entry, index) => entry.seq === firstSeq + index)) {
    return { ok: false, message: "核对回执批次的 seq 不连续，不能重放。" };
  }
  const bySeq = new Map<number, Envelope>();
  for (const entry of events) bySeq.set(entry.seq, entry);
  if (bySeq.size !== events.length) {
    return { ok: false, message: "核对回执事件日志存在重复 seq，不能重放。" };
  }
  for (let seq = firstSeq; seq <= lastSeq; seq += 1) {
    if (bySeq.get(seq)?.causedBy !== event.causedBy) {
      return { ok: false, message: "核对回执批次被其他事件打断，不能重放。" };
    }
  }
  if (!same.every((entry) => entry.roomId === shape.roomId && entry.actorId === shape.actorId)) {
    return { ok: false, message: "核对回执批次跨房间或跨发起者，不能重放。" };
  }
  const receiptEntries = same.filter((entry) => isReceiptEvent(entry, shape.playerId));
  if (receiptEntries.length !== 1 || receiptEntries[0] !== event || same[same.length - 1] !== event) {
    return { ok: false, message: "核对回执必须唯一且为本批末条，不能重放。" };
  }
  const payload = payloadOf(event);
  if (!payload || payload.entityId !== shape.playerId || payload.key !== VERIFY_RECEIPT_ATTR ||
    typeof payload.to !== "string") {
    return { ok: false, message: "核对回执事件形状异常，不能重放。" };
  }
  const prior = t3PriorBefore(events, shape.roomId, shape.playerId, firstSeq);
  if (!prior.ok) return { ok: false, message: prior.message };
  const message = validateT3ReceiptBatch(same.filter((entry) => entry !== event), shape, receipt, prior.state);
  if (message) return { ok: false, message };
  return { ok: true, result: receipt.r, feedback: receipt.fb };
}

function inspectDetailed(
  events: readonly Envelope[],
  currentReceipt: unknown,
  expectation: VerifyExpectation,
  allowV2: boolean,
): VerifyReceiptDetailedLookup {
  const key = verifyKeyOf(expectation);
  const matches: Array<{ event: Envelope; receipt: DecodedReceipt }> = [];
  for (const event of events) {
    if (!isReceiptEvent(event, expectation.playerId)) continue;
    const payload = payloadOf(event);
    if (!payload || typeof payload.to !== "string") continue;
    const v1 = decodeVerifyReceipt(payload.to);
    const v2 = v1.ok ? undefined : decodeVerifyReceiptV2(payload.to);
    const receipt = v1.ok ? v1.receipt : v2?.ok ? v2.receipt : undefined;
    if (!receipt) {
      if (payload.to.includes(key.digest)) {
        return { kind: "conflict", message: "核对回执无法校验，不能重放；请刷新后使用新的 clientTurnId。" };
      }
      continue;
    }
    if (receipt.k !== key.digest) continue;
    if (receipt.v === 2 && !allowV2) {
      return { kind: "conflict", message: "这个核对请求使用新版回执，当前接口不能重放；请升级后再试。" };
    }
    matches.push({ event, receipt });
  }

  if (matches.length === 0) {
    const legacyCause = `verify_${expectation.roomId}_${expectation.clientTurnId}`;
    if (events.some((event) => event.causedBy === legacyCause && event.actorId === expectation.actorId)) {
      return {
        kind: "conflict",
        message: "这次核对可能已经提交过，但旧记录无法校验请求一致；请刷新后重试。",
      };
    }
    const fromState = stateReceiptConflict(currentReceipt, expectation, key);
    return fromState ? { kind: "conflict", message: fromState } : { kind: "none" };
  }

  if (matches.length !== 1) {
    return { kind: "conflict", message: "核对回执缺失或矛盾，请刷新后重试。" };
  }
  const { event, receipt } = matches[0]!;
  // v2 只走共享的 batch 校验一次；不要在这里再重复扫描 cause/seq/末条。
  if (receipt.v === 2) {
    if (receipt.k !== key.digest || receipt.s !== key.scope || receipt.fp !== key.fingerprint || receipt.step !== expectation.step) {
      return {
        kind: "conflict",
        message: "同一 clientTurnId 的核对请求内容与已提交记录不一致，请刷新后使用新的 clientTurnId。",
      };
    }
    const batch = inspectT3BatchEvent(events, event, receipt, expectation);
    return batch.ok
      ? { kind: "v2", accepted: receipt.r === "complete", result: batch.result, feedback: batch.feedback }
      : { kind: "conflict", message: batch.message };
  }
  if (event.roomId !== expectation.roomId || event.actorId !== expectation.actorId) {
    return { kind: "conflict", message: "核对回执不属于当前房间或角色，不能重放。" };
  }
  if (!isVerifyCauseForRoom(event.causedBy, expectation.roomId)) {
    return { kind: "conflict", message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const priorSeq = verifyCausePriorSeq(event.causedBy, expectation.roomId);
  if (priorSeq === undefined) {
    return { kind: "conflict", message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const same = events.filter((entry) => entry.causedBy === event.causedBy)
    .sort((left, right) => left.seq - right.seq);
  const firstSeq = same[0]?.seq;
  const lastSeq = same[same.length - 1]?.seq;
  if (firstSeq === undefined || lastSeq === undefined) {
    return { kind: "conflict", message: "核对回执批次为空，不能重放。" };
  }
  if (firstSeq !== priorSeq + 1) {
    return { kind: "conflict", message: "核对回执批次的前序号不一致，不能重放。" };
  }
  if (!same.every((entry, index) => entry.seq === firstSeq + index)) {
    return { kind: "conflict", message: "核对回执批次的 seq 不连续，不能重放。" };
  }
  const bySeq = new Map<number, Envelope>();
  for (const entry of events) bySeq.set(entry.seq, entry);
  if (bySeq.size !== events.length) {
    return { kind: "conflict", message: "核对回执事件日志存在重复 seq，不能重放。" };
  }
  for (let seq = firstSeq; seq <= lastSeq; seq += 1) {
    if (bySeq.get(seq)?.causedBy !== event.causedBy) {
      return { kind: "conflict", message: "核对回执批次被其他事件打断，不能重放。" };
    }
  }
  if (!same.every((entry) => entry.roomId === expectation.roomId && entry.actorId === expectation.actorId)) {
    return { kind: "conflict", message: "核对回执批次跨房间或跨发起者，不能重放。" };
  }
  const receiptEntries = same.filter((entry) => isReceiptEvent(entry, expectation.playerId));
  if (receiptEntries.length !== 1 || receiptEntries[0] !== event) {
    return { kind: "conflict", message: "核对回执必须唯一且为本批末条，不能重放。" };
  }
  if (same[same.length - 1] !== event) {
    return { kind: "conflict", message: "核对回执批次形状异常，不能重放。" };
  }
  const payload = payloadOf(event);
  if (!payload || payload.entityId !== expectation.playerId || payload.key !== VERIFY_RECEIPT_ATTR) {
    return { kind: "conflict", message: "核对回执事件形状异常，不能重放。" };
  }
  if (typeof payload.to !== "string") {
    return { kind: "conflict", message: "核对回执值不是字符串，不能重放。" };
  }
  if (receipt.k !== key.digest || receipt.s !== key.scope || receipt.fp !== key.fingerprint || receipt.step !== expectation.step) {
    return {
      kind: "conflict",
      message: "同一 clientTurnId 的核对请求内容与已提交记录不一致，请刷新后使用新的 clientTurnId。",
    };
  }
  const others = same.filter((entry) => entry !== event);
  return inspectV1Batch(others, receipt, expectation);
}

/** 旧路由使用的窄接口：遇到 v2 键一律安全 409，不消费新结果。 */
export function inspectVerifyReceipt(
  events: readonly Envelope[],
  currentReceipt: unknown,
  expectation: VerifyExpectation,
): VerifyReceiptLookup {
  // 旧路由完全不消费 v2；只要本人已经有一张 v2 回执，t3 的旧入口就安全阻断，
  // 防止同房混写 v1/v2（t1/t2 等其它步骤的 v1 重放不受影响）。
  if (expectation.step === T3_STEP && hasV2ReceiptForPlayer(events, expectation.playerId)) {
    return { kind: "conflict", message: "这个 t3 核对请求已使用新版回执，当前接口不能重放或重判；请升级后再试。" };
  }
  const detailed = inspectDetailed(events, currentReceipt, expectation, false);
  if (detailed.kind === "v2") {
    return { kind: "conflict", message: "这个核对请求使用新版回执，当前接口不能重放；请升级后再试。" };
  }
  if (detailed.kind === "v1") {
    return detailed.accepted
      ? { kind: "replay", accepted: true }
      : { kind: "replay", accepted: false, feedback: detailed.feedback };
  }
  return detailed;
}

/** C3 才切换到的完整接口；C1 测试用它验证 v2 typed 重放。 */
export function inspectVerifyReceiptDetailed(
  events: readonly Envelope[],
  currentReceipt: unknown,
  expectation: VerifyExpectation,
): VerifyReceiptDetailedLookup {
  return inspectDetailed(events, currentReceipt, expectation, true);
}
