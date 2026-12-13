/**
 * G3.2b-C1：t3 回执 v2 的真实批次校验。
 *
 * 只读 EventLog 中 already-applied 的事件，按批次当时的前序 points/from 判断，
 * 不拿今天的最新状态去否定历史 partial，也不相信回执自报的结果。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { T3_STEP, T3_TARGET_ID, type T3Receipt } from "./story-verify-receipt-v2.ts";
import type { VerifyExpectation } from "./story-verify-receipt.ts";
import { T3_POINTS_ATTR, type T3Points } from "./story-t3-points.ts";

type AttrEvent = Envelope & { payload: Record<string, unknown> };

function payloadOf(event: Envelope): Record<string, unknown> | undefined {
  return typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown>
    : undefined;
}

function isAttr(event: Envelope): event is AttrEvent {
  return event.type === "attr.changed" && payloadOf(event) !== undefined;
}

function memoryTagged(event: Envelope): { ownerId: string } | string {
  const body = payloadOf(event);
  if (!body || body.visibility !== "private") return "核对批次含非私有记忆，不能重放。";
  const tags = Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : [];
  if (!["story", "closed_stacks", "核对"].every((tag) => tags.includes(tag))) {
    return "核对批次含来源不明的记忆写入，不能重放。";
  }
  if (typeof body.ownerId !== "string") return "核对批次记忆缺少所有者，不能重放。";
  return { ownerId: body.ownerId };
}

export function validateT3ReceiptBatch(
  others: readonly Envelope[],
  expectation: VerifyExpectation,
  receipt: T3Receipt,
  priorPoints?: T3Points,
): string | undefined {
  if (expectation.step !== T3_STEP || expectation.target !== T3_TARGET_ID) {
    return "v2 回执不属于剧本指定的 t3/陈默。";
  }
  const task = closedTasks.find((entry) => entry.id === T3_STEP);
  if (!task || task.doneOnTalk !== T3_TARGET_ID) return "剧本缺少 t3 对质目标，不能重放。";
  const next = closedTasks[closedTasks.findIndex((entry) => entry.id === T3_STEP) + 1];
  const playerId = expectation.playerId;
  const points: AttrEvent[] = [];
  const steps: AttrEvent[] = [];
  const playerEvidence: AttrEvent[] = [];
  const targetKnown: AttrEvent[] = [];
  const targetTestimony: AttrEvent[] = [];
  const memories: Envelope[] = [];

  for (const event of others) {
    if (event.type === "memory.written") {
      memories.push(event);
      continue;
    }
    if (!isAttr(event)) return "核对批次含无关事件，不能重放。";
    const body = event.payload;
    if (typeof body.key !== "string" || typeof body.entityId !== "string") {
      return "核对批次含无法校验的属性写入，不能重放。";
    }
    if (body.key === T3_POINTS_ATTR) points.push(event);
    else if (body.key === closedStacks.keys.step) steps.push(event);
    else if (body.key === "story_evidence") playerEvidence.push(event);
    else if (body.key === "story_known_evidence") targetKnown.push(event);
    else if (body.key === "story_testimony") targetTestimony.push(event);
    else return "核对批次含无关属性写入，不能重放。";
  }

  if (priorPoints !== undefined) {
    if (priorPoints === "") {
      if (receipt.r === "partial" && points.length === 1 &&
        !(points[0]!.payload.from === "" || points[0]!.payload.from === null || points[0]!.payload.from === undefined)) {
        return "partial 回执的前序进度不是空，不能重放。";
      }
      if (receipt.r === "complete" && points.length > 0) {
        return "complete 回执在原空进度上不能写清点事件，不能重放。";
      }
    } else {
      if (receipt.r === "partial") return "partial 回执的前序进度不是空，不能重放。";
      if (receipt.r === "complete" && (points.length !== 1 || points[0]!.payload.from !== priorPoints)) {
        return "complete 回执没有按前序单点清空，不能重放。";
      }
    }
  }

  if (receipt.r !== "complete") {
    if (others.length === 0 && receipt.r !== "unchanged" && receipt.r !== "clarify" && receipt.r !== "conflict") {
      // 只有回执的 unchanged/clarify/conflict 合法；其余结果绝不允许空批次。
      return "核对回执结果与批次不一致，不能重放。";
    }
    if (receipt.r === "unchanged" || receipt.r === "clarify" || receipt.r === "conflict") {
      return others.length === 0 ? undefined : "保留原点的回执批次不能夹带写入，不能重放。";
    }
    if (receipt.r !== "partial") return "未知的核对结果，不能重放。";
    if (points.length !== 1 || steps.length > 0 || memories.length > 0 ||
      playerEvidence.length > 0 || targetKnown.length > 0 || targetTestimony.length > 0) {
      return "partial 回执批次只能写本人一个单点，不能重放。";
    }
    const body = points[0]!.payload;
    const fromEmpty = body.from === "" || body.from === null || body.from === undefined;
    if (body.entityId !== playerId || !fromEmpty || (body.to !== "A" && body.to !== "B")) {
      return "partial 回执必须从本人空进度取得一个单点，不能重放。";
    }
    const expected = body.to === "A" ? "partial_a" : "partial_b";
    return receipt.fb === expected ? undefined : "partial 回执反馈与新增单点不一致，不能重放。";
  }

  if (steps.length !== 1) return "complete 回执必须且只能推进一次步骤，不能重放。";
  const stepBody = steps[0]!.payload;
  if (!next || stepBody.entityId !== playerId || stepBody.from !== T3_STEP || stepBody.to !== next.id) {
    return "complete 回执的步骤推进不一致，不能重放。";
  }
  if (points.length > 1) return "complete 回执最多清空一次单点，不能重放。";
  if (points.length === 1) {
    const body = points[0]!.payload;
    if (body.entityId !== playerId || (body.from !== "A" && body.from !== "B") || body.to !== "") {
      return "complete 回执只能清空本人已有的单点，不能重放。";
    }
  }
  if (playerEvidence.length > 1 || targetKnown.length > 1 || targetTestimony.length > 1) {
    return "complete 回执含重复的证据写入，不能重放。";
  }
  for (const entry of playerEvidence) {
    if (entry.payload.entityId !== playerId || typeof entry.payload.to !== "string") {
      return "complete 回执把证据写给了错误角色，不能重放。";
    }
    const ids = new Set(entry.payload.to.split(",").filter(Boolean));
    if (!task.yield.every((id) => ids.has(id))) return "complete 回执缺少本步应得证据，不能重放。";
  }
  for (const entry of targetKnown) {
    if (entry.payload.entityId !== T3_TARGET_ID || typeof entry.payload.to !== "string") {
      return "complete 回执把已见证据写给了错误角色，不能重放。";
    }
    const ids = new Set(entry.payload.to.split(",").filter(Boolean));
    if (!task.requires.every((id) => ids.has(id))) return "complete 回执缺少向陈默展示的必需证据，不能重放。";
  }
  for (const entry of targetTestimony) {
    if (entry.payload.entityId !== T3_TARGET_ID || typeof entry.payload.to !== "string") {
      return "complete 回执把证词写给了错误角色，不能重放。";
    }
    if (!task.testimony || !entry.payload.to.split(",").includes(task.testimony.id)) {
      return "complete 回执缺少本步证词，不能重放。";
    }
  }

  let playerMemories = 0;
  let targetMemories = 0;
  for (const entry of memories) {
    const result = memoryTagged(entry);
    if (typeof result === "string") return result;
    if (result.ownerId === playerId) playerMemories += 1;
    else if (result.ownerId === T3_TARGET_ID) targetMemories += 1;
    else return "complete 回执把记忆写给了无关角色，不能重放。";
  }
  if (playerMemories !== 1 || targetMemories !== 1) {
    return "complete 回执必须给本人和陈默各写一条核对记忆，不能重放。";
  }
  return undefined;
}
