/**
 * G3.2b-C1-R1：t3 回执 v2 的真实批次校验。
 *
 * 只读 EventLog 中 already-applied 的事件；前序属性由 story-t3-prior 从
 * firstSeq 之前的权威历史重建，不拿当前最新值、批次自报 from 或后续事件倒填。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { mergeIds } from "../../../content/story/closed-stacks/closed-stacks.ts";
import { T3_STEP, T3_TARGET_ID, type T3Receipt } from "./story-verify-receipt-v2.ts";
import type { T3PriorState } from "./story-t3-prior.ts";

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

function readRaw(raw: unknown, label: string): { text: string; from: string | null } | string {
  if (raw === undefined || raw === null) return { text: "", from: null };
  if (typeof raw !== "string") return `${label}的前序值损坏，不能重放。`;
  return { text: raw, from: raw };
}

interface AttrSpec {
  label: string;
  key: string;
  entityId: string;
  events: AttrEvent[];
  text: string;
  from: string | null;
  to: string;
}

/**
 * 与 proposeAccepted 的 mergeIds 完全一致：有变化恰好一条真实 from/to，无变化零条。
 * 不能只检查“包含新 ID”，否则删除旧 ID、夹带其他 ID 和伪造 from 都能混过。
 */
function validateMergedAttr(spec: AttrSpec): string | undefined {
  if (spec.events.length > 1) return `complete 回执对${spec.label}重复写入，不能重放。`;
  const changed = spec.to !== spec.text;
  if (!changed) {
    return spec.events.length === 0 ? undefined : `complete 回执在${spec.label}无变化时多写，不能重放。`;
  }
  if (spec.events.length !== 1) return `complete 回执缺少${spec.label}的合并写入，不能重放。`;
  const body = spec.events[0]!.payload;
  if (body.entityId !== spec.entityId) {
    return `complete 回执把${spec.label}写给了错误角色，不能重放。`;
  }
  if (body.from !== spec.from) {
    return `complete 回执的${spec.label} from 与前序权威值不一致，不能重放。`;
  }
  if (body.to !== spec.to) {
    return `complete 回执的${spec.label}合并结果不是真实 from + 应得 ID，不能重放。`;
  }
  return undefined;
}

export interface T3BatchExpectation {
  playerId: string;
  step: string;
  target?: string;
}

export function validateT3ReceiptBatch(
  others: readonly Envelope[],
  expectation: T3BatchExpectation,
  receipt: T3Receipt,
  prior: T3PriorState,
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
    if (body.key === closedStacks.keys.points) points.push(event);
    else if (body.key === closedStacks.keys.step) steps.push(event);
    else if (body.key === "story_evidence") playerEvidence.push(event);
    else if (body.key === "story_known_evidence") targetKnown.push(event);
    else if (body.key === "story_testimony") targetTestimony.push(event);
    else return "核对批次含无关属性写入，不能重放。";
  }

  if (prior.step !== T3_STEP) return "complete 回执的前序步骤不是 t3，不能重放。";

  if (receipt.r !== "complete") {
    if (others.length === 0 && receipt.r !== "unchanged" && receipt.r !== "clarify" && receipt.r !== "conflict") {
      // 只有回执的 unchanged/clarify/conflict 合法；其余结果绝不允许空批次。
      return "核对回执结果与批次不一致，不能重放。";
    }
    if (receipt.r === "unchanged" || receipt.r === "clarify" || receipt.r === "conflict") {
      return others.length === 0 ? undefined : "保留原点的回执批次不能夹带写入，不能重放。";
    }
    if (receipt.r !== "partial") return "未知的核对结果，不能重放。";
    if (prior.points !== "") return "partial 回执的前序进度不是空，不能重放。";
    if (points.length !== 1 || steps.length > 0 || memories.length > 0 ||
      playerEvidence.length > 0 || targetKnown.length > 0 || targetTestimony.length > 0) {
      return "partial 回执批次只能写本人一个单点，不能重放。";
    }
    const body = points[0]!.payload;
    if (body.entityId !== playerId || body.from !== prior.pointsFrom ||
      (body.to !== "A" && body.to !== "B")) {
      return "partial 回执必须从本人空进度取得一个单点，不能重放。";
    }
    const expected = body.to === "A" ? "partial_a" : "partial_b";
    return receipt.fb === expected ? undefined : "partial 回执反馈与新增单点不一致，不能重放。";
  }

  if (steps.length !== 1) return "complete 回执必须且只能推进一次步骤，不能重放。";
  const stepBody = steps[0]!.payload;
  if (!next || stepBody.entityId !== playerId || stepBody.from !== prior.step || stepBody.to !== next.id) {
    return "complete 回执的步骤推进不一致，不能重放。";
  }
  if (prior.points === "") {
    if (points.length !== 0) return "complete 回执在原空进度上不能写清点事件，不能重放。";
  } else {
    if (points.length !== 1) return "complete 回执没有按前序单点清空，不能重放。";
    const pointBody = points[0]!.payload;
    if (pointBody.entityId !== playerId || pointBody.from !== prior.points || pointBody.to !== "") {
      return "complete 回执只能清空本人已有的单点，不能重放。";
    }
  }

  const playerRaw = readRaw(prior.playerEvidence, "本人证据");
  if (typeof playerRaw === "string") return playerRaw;
  const knownRaw = readRaw(prior.targetKnownEvidence, "陈默已见证据");
  if (typeof knownRaw === "string") return knownRaw;
  const testimonyRaw = readRaw(prior.targetTestimony, "陈默证词");
  if (typeof testimonyRaw === "string") return testimonyRaw;
  const testimonyId = task.testimony?.id;
  const specs: AttrSpec[] = [
    {
      label: "本人证据", key: "story_evidence", entityId: playerId,
      events: playerEvidence, text: playerRaw.text, from: playerRaw.from,
      to: mergeIds(playerRaw.text, task.yield),
    },
    {
      label: "陈默已见证据", key: "story_known_evidence", entityId: T3_TARGET_ID,
      events: targetKnown, text: knownRaw.text, from: knownRaw.from,
      to: mergeIds(knownRaw.text, task.requires),
    },
    {
      label: "陈默证词", key: "story_testimony", entityId: T3_TARGET_ID,
      events: targetTestimony, text: testimonyRaw.text, from: testimonyRaw.from,
      to: testimonyId ? mergeIds(testimonyRaw.text, [testimonyId]) : testimonyRaw.text,
    },
  ];
  for (const spec of specs) {
    const message = validateMergedAttr(spec);
    if (message) return message;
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
