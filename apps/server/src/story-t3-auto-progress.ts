/**
 * G4-C2b / G5a：自动推进成功回执（v2）与 applied EventLog 批次校验。
 *
 * v1 committed 只证明 B2 消费；v2 committed 才证明本轮自动 partial/complete
 * 与真实业务变化一起落库。v2 记录只保存键/作用域/指纹、结果、新增单点与目标
 * 对话记忆摘要，不保存原话、证词或分值（分值仍是事件写入后的权威 attrs）。
 * G5a 起按步骤 profile 通用化（t1/t2/t3 共用同一批次校验，不复制整套 t3 逻辑）。
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { mergeIds } from "../../../content/story/closed-stacks/closed-stacks.ts";
import { fitMemoryContent } from "../../../packages/engine/src/v2/conversation.helpers.ts";
import {
  stepJudgeProfile, type StepJudgeProfile, type StepPoint,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import {
  AUTO_ATTEMPT_ATTR, AUTO_ATTEMPT_MAX, autoAttemptKeyOf, decodeAutoAttemptRecord,
  type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.identity.ts";
import { stepPointsAttrFor } from "./story-t3-points.ts";
import { playerStepBefore, stepPriorBefore } from "./story-t3-prior.ts";

export const AUTO_PROGRESS_VERSION = 2;
const HEX64 = /^[a-f0-9]{64}$/;
const ProgressRecordSchema = z.object({
  v: z.literal(AUTO_PROGRESS_VERSION),
  st: z.literal("c"),
  k: z.string().regex(HEX64),
  sc: z.string().regex(HEX64),
  fp: z.string().regex(HEX64),
  r: z.enum(["partial", "complete"]),
  a: z.array(z.enum(["A", "B"])).min(1).max(2),
  th: z.string().regex(HEX64),
}).strict();

export type AutoProgressRecord = z.infer<typeof ProgressRecordSchema>;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 与引擎 memoryProposals 的正文归一一致，再按 memory.write 的 trim 结果取摘要。 */
export function dialogueMemoryText(content: string, action?: string): string {
  const text = content ? `${content}${action ? ` (${action})` : ""}` : action ?? "";
  return fitMemoryContent(text).trim();
}

export function encodeAutoProgressRecord(record: AutoProgressRecord): string {
  const raw = JSON.stringify(record);
  if (raw.length > AUTO_ATTEMPT_MAX) throw new Error(`自动成功记录超过 ${AUTO_ATTEMPT_MAX} 字符`);
  return raw;
}

export function decodeAutoProgressRecord(raw: unknown): { ok: true; record: AutoProgressRecord } | { ok: false } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > AUTO_ATTEMPT_MAX) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = ProgressRecordSchema.safeParse(parsed);
  return result.success ? { ok: true, record: result.data } : { ok: false };
}

export function progressAutoAttemptRecord(
  expectation: AutoAttemptExpectation,
  transition: { result: "partial" | "complete"; added: readonly StepPoint[] },
  targetMemoryText: string,
): AutoProgressRecord {
  if (!targetMemoryText || !targetMemoryText.trim()) throw new Error("自动成功记录缺少目标对话记忆");
  let added: StepPoint[];
  if (transition.result === "partial") {
    if (transition.added.length !== 1) throw new Error("partial 自动记录必须恰好新增一个单点");
    added = [transition.added[0]!];
  } else {
    if (transition.added.length < 1 || transition.added.length > 2 ||
        new Set(transition.added).size !== transition.added.length) {
      throw new Error("complete 自动记录新增单点无效");
    }
    added = [...transition.added].sort() as StepPoint[];
  }
  const key = autoAttemptKeyOf(expectation);
  const record: AutoProgressRecord = {
    v: AUTO_PROGRESS_VERSION, st: "c", k: key.digest, sc: key.scope, fp: key.fingerprint,
    r: transition.result, a: added, th: sha256(targetMemoryText),
  };
  // 反向校验一次，确保编码后仍可被同一校验器接受。
  encodeAutoProgressRecord(record);
  return record;
}

export function progressAutoAttemptProposal(
  expectation: AutoAttemptExpectation,
  transition: { result: "partial" | "complete"; added: readonly StepPoint[] },
  targetMemoryText: string,
): { record: AutoProgressRecord; value: string; proposal: Proposal } {
  const record = progressAutoAttemptRecord(expectation, transition, targetMemoryText);
  const value = encodeAutoProgressRecord(record);
  return {
    record, value,
    proposal: {
      op: "attr.set",
      args: { entityId: expectation.playerId, key: AUTO_ATTEMPT_ATTR, value },
      by: "story.auto",
      reason: "自动判定成功写入",
    },
  };
}

/**
 * 全日志守门：任何 `evt_conv_*` 批次只要写了剧情业务属性或剧情记忆，就必须以
 * 唯一 v2 自动成功回执收口。旧 v1 消费记录或伪造 v2 记录不能成为后续 prior。
 */
export function autoProgressHistoryError(
  events: readonly Envelope[],
  roomId: string,
  playerId: string,
): string | undefined {
  const byCause = new Map<string, Envelope[]>();
  for (const event of events) {
    if (event.roomId !== roomId || event.actorId !== playerId || !event.causedBy?.startsWith("evt_conv_")) continue;
    const list = byCause.get(event.causedBy) ?? [];
    list.push(event);
    byCause.set(event.causedBy, list);
  }
  for (const [cause, list] of byCause) {
    const sorted = [...list].sort((a, b) => a.seq - b.seq);
    const touchesBusiness = sorted.some((event) => {
      if (event.type === "attr.changed") {
        const key = pay(event)?.key;
        return typeof key === "string" && ATTR_BUSINESS_KEYS.has(key);
      }
      return event.type === "memory.written" && isStoryTags(tagsOf(event));
    });
    if (!touchesBusiness) continue;
    const autoEvents = sorted.filter((event) => event.type === "attr.changed"
      && pay(event)?.key === AUTO_ATTEMPT_ATTR);
    if (autoEvents.length !== 1 || autoEvents[0] !== sorted.at(-1)) {
      return `自动推进批次 ${cause} 缺少末条唯一 v2 回执`;
    }
    const decoded = decodeAutoProgressRecord(pay(autoEvents[0]!)?.to);
    if (!decoded.ok) return `自动推进批次 ${cause} 仍使用旧消费记录，不能充当自动得分`;
  }
  return undefined;
}

type Rec = Record<string, unknown>;
type ProgressValidation =
  | { ok: true; result: "partial" | "complete"; added: StepPoint[] }
  | { ok: false; message: string };

const ATTR_BUSINESS_KEYS = new Set([
  closedStacks.keys.step, closedStacks.keys.points, "story_evidence", "story_known_evidence", "story_testimony",
]);
const STORY_TAGS = ["story", "closed_stacks", "核对"] as const;

function asRec(value: unknown): Rec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Rec : undefined;
}

function pay(event: Envelope): Rec | undefined {
  return asRec(event.payload);
}

function tagsOf(event: Envelope): string[] {
  const payload = pay(event);
  return Array.isArray(payload?.tags) ? payload.tags.filter((tag): tag is string => typeof tag === "string") : [];
}

function rawText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function rawFrom(value: unknown): string | null {
  return value === undefined || value === null ? null : typeof value === "string" ? value : String(value);
}

function isStoryTags(tags: readonly string[]): boolean {
  return tags.some((tag) => (STORY_TAGS as readonly string[]).includes(tag));
}

function checkAttr(
  attrs: readonly AttrEvent[],
  key: string,
  entityId: string,
  from: string | null,
  to: string,
  changed: boolean,
): string | undefined {
  const expected = changed ? 1 : 0;
  const list = attrs.filter((entry) => entry.key === key);
  if (list.length !== expected) return `${key} 的写入次数不对`;
  if (expected === 0) return undefined;
  const body = list[0]!.payload;
  if (body.entityId !== entityId || body.from !== from || body.to !== to) {
    return `${key} 的 from/to 或角色与权威前序不一致`;
  }
  return undefined;
}

interface AttrEvent {
  key: string;
  payload: Rec;
}

function attrEvents(
  events: readonly Envelope[],
  allowedKeys: ReadonlySet<string>,
): { events: AttrEvent[]; error?: string } {
  const out: AttrEvent[] = [];
  for (const event of events) {
    if (event.type !== "attr.changed") continue;
    const payload = pay(event);
    if (!payload || typeof payload.key !== "string" || typeof payload.entityId !== "string") {
      return { events: out, error: "自动批次含无法校验的属性事件" };
    }
    if (payload.key === AUTO_ATTEMPT_ATTR) return { events: out, error: "自动批次含重复或夹带的尝试记录" };
    if (!allowedKeys.has(payload.key)) return { events: out, error: "自动批次含无关属性写入" };
    out.push({ key: payload.key, payload });
  }
  return { events: out };
}

function businessMemoryError(
  memories: readonly Envelope[],
  result: "partial" | "complete",
  playerId: string,
  targetId: string,
  task: (typeof closedTasks)[number],
  evidence: readonly { id: string; name: string; text: string }[],
): string | undefined {
  const storyMemories = memories.filter((event) => isStoryTags(tagsOf(event)));
  if (result === "partial") {
    return storyMemories.length === 0 ? undefined : "partial 自动批次不能写业务记忆";
  }
  if (storyMemories.length !== 2) return "complete 自动批次必须给本人和目标各写一条核对记忆";
  const testimony = task.testimony;
  if (!testimony) return "complete 自动批次缺少剧本证词";
  const count = (ownerId: string) => storyMemories.filter((event) => pay(event)?.ownerId === ownerId).length;
  if (count(playerId) !== 1 || count(targetId) !== 1) return "complete 核对记忆所有者不正确";
  const evidenceNames = evidence.map((entry) => entry.name).join("、");
  const expectedPlayer = task.reveal.slice(0, 480).trim();
  const expectedTarget = `对方向你出示了${evidenceNames}，并核对了案情。你承认：${testimony.text}`.slice(0, 480).trim();
  for (const event of storyMemories) {
    const payload = pay(event)!;
    const tags = tagsOf(event);
    if (!STORY_TAGS.every((tag) => tags.includes(tag))) return "核对记忆标签不完整";
    if (payload.visibility !== "private") return "核对记忆必须私有";
    const ownerId = payload.ownerId;
    const expectedOwner = ownerId === playerId ? expectedPlayer
      : ownerId === targetId ? expectedTarget : undefined;
    if (expectedOwner === undefined || payload.content !== expectedOwner) {
      return "核对记忆内容或所有者与剧本不一致";
    }
    const about = Array.isArray(payload.about) ? payload.about : [];
    const expectedAbout = ownerId === playerId ? targetId : playerId;
    if (about.length !== 1 || about[0] !== expectedAbout) return "核对记忆 about 不正确";
  }
  return undefined;
}

export function validateAutoProgressBatch(
  events: readonly Envelope[],
  expectation: AutoAttemptExpectation,
  pending: Envelope,
  committed: Envelope,
): ProgressValidation {
  const playerId = expectation.playerId;
  const key = autoAttemptKeyOf(expectation);
  const pendingPayload = pay(pending);
  const committedPayload = pay(committed);
  if (!pendingPayload || !committedPayload ||
      pending.type !== "attr.changed" || committed.type !== "attr.changed" ||
      pending.causedBy !== `evt_auto_attempt_${key.digest.slice(0, 32)}` ||
      committed.causedBy !== `evt_conv_${expectation.clientTurnId}` ||
      pending.roomId !== expectation.roomId || committed.roomId !== expectation.roomId ||
      pending.actorId !== playerId || committed.actorId !== playerId ||
      pendingPayload.entityId !== playerId || pendingPayload.key !== AUTO_ATTEMPT_ATTR ||
      committedPayload.entityId !== playerId || committedPayload.key !== AUTO_ATTEMPT_ATTR ||
      typeof pendingPayload.to !== "string" ||
      pendingPayload.to !== committedPayload.from) {
    return { ok: false, message: "自动批次回执与占位不连续" };
  }
  const pendingRecord = decodeAutoAttemptRecord(pendingPayload.to);
  if (!pendingRecord.ok || pendingRecord.record.k !== key.digest ||
      pendingRecord.record.sc !== key.scope || pendingRecord.record.fp !== key.fingerprint ||
      pendingRecord.record.st !== "p") {
    return { ok: false, message: "自动批次占位记录不可信" };
  }
  const decoded = decodeAutoProgressRecord(committedPayload.to);
  if (!decoded.ok) return { ok: false, message: "自动成功回执不是有效 v2 记录" };
  const record = decoded.record;
  if (record.k !== key.digest || record.sc !== key.scope || record.fp !== key.fingerprint) {
    return { ok: false, message: "自动成功记录与请求身份不一致" };
  }
  const sortedAdded = [...record.a].sort();
  if (new Set(sortedAdded).size !== sortedAdded.length ||
      (record.r === "partial" ? sortedAdded.length !== 1 : sortedAdded.length > 2)) {
    return { ok: false, message: "自动成功记录的新增单点无效" };
  }
  if (!events.includes(pending) || !events.includes(committed)) {
    return { ok: false, message: "自动批次引用了事件日志之外的回执" };
  }
  const [placeholder] = events.filter((event) => event.causedBy === pending.causedBy);
  if (events.filter((event) => event.causedBy === pending.causedBy).length !== 1 || placeholder !== pending) {
    return { ok: false, message: "占位必须独立且唯一" };
  }
  const same = events.filter((event) => event.causedBy === committed.causedBy).sort((a, b) => a.seq - b.seq);
  if (same.length < 2 || same[0]!.seq !== pending.seq + 1 || same.at(-1) !== committed ||
      !same.every((event, index) => event.seq === same[0]!.seq + index &&
        event.roomId === expectation.roomId && event.actorId === playerId)) {
    return { ok: false, message: "自动终批 seq、房间、角色或连续性不成立" };
  }
  const autoEvents = same.filter((event) => event.type === "attr.changed" && pay(event)?.key === AUTO_ATTEMPT_ATTR);
  if (autoEvents.length !== 1 || autoEvents[0] !== committed) {
    return { ok: false, message: "自动终批必须恰好一条末条成功回执" };
  }
  const step = playerStepBefore(events, expectation.roomId, playerId, pending.seq + 1);
  const profile = step ? stepJudgeProfile(step) : undefined;
  if (!profile) return { ok: false, message: "自动终批不属于已启用的判定步骤" };
  const prior = stepPriorBefore(events, expectation.roomId, playerId, pending.seq + 1, {
    stepId: profile.stepId, targetId: profile.targetId, targetLabel: profile.targetLabel,
  });
  if (!prior.ok) return { ok: false, message: prior.message };
  const task = closedTasks.find((entry) => entry.id === profile.stepId);
  const next = closedTasks[closedTasks.findIndex((entry) => entry.id === profile.stepId) + 1];
  const targetId = profile.targetId;
  if (!task || task.doneOnTalk !== targetId) {
    return { ok: false, message: `剧本缺少 ${profile.stepId} 推进数据` };
  }
  const others = same.slice(0, -1);
  const memories = others.filter((event) => event.type === "memory.written");
  for (const event of others) {
    if (event.type === "memory.written") continue;
    if (event.type !== "attr.changed") return { ok: false, message: "自动终批含无关事件" };
  }
  const pointsAttr = stepPointsAttrFor(profile.stepId);
  const allowedKeys = new Set([
    closedStacks.keys.step, "story_evidence", "story_known_evidence", "story_testimony",
    ...(pointsAttr ? [pointsAttr] : []),
  ]);
  const attrsResult = attrEvents(others, allowedKeys);
  if (attrsResult.error) return { ok: false, message: attrsResult.error };
  const attrs = attrsResult.events;

  // 所有业务变化必须紧邻回执之前；普通对话与心理线索只能在业务段之前。
  const isBusiness = (event: Envelope): boolean => {
    if (event.type === "attr.changed") return true;
    return event.type === "memory.written" && isStoryTags(tagsOf(event));
  };
  const firstBusiness = others.findIndex(isBusiness);
  if (firstBusiness < 0) return { ok: false, message: "自动终批缺少业务变化" };
  if (!others.slice(firstBusiness).every(isBusiness)) {
    return { ok: false, message: "自动业务变化不是紧邻回执的连续段" };
  }
  if (others.slice(0, firstBusiness).some((event) => event.type === "attr.changed")) {
    return { ok: false, message: "自动业务段之前夹带属性写入" };
  }

  // 玩家与目标的真实对话记忆。
  const dialogues = memories.filter((event) => tagsOf(event).includes("dialogue"));
  const playerDialogues = dialogues.filter((event) => pay(event)?.ownerId === playerId);
  const targetDialogues = dialogues.filter((event) => pay(event)?.ownerId === targetId);
  if (playerDialogues.length !== 1 || targetDialogues.length !== 1) {
    return { ok: false, message: `自动终批缺少唯一的玩家/${profile.targetLabel}对话记忆` };
  }
  const expectedPlayerLine = dialogueMemoryText(expectation.request.content ?? "", expectation.request.action);
  const playerPayload = pay(playerDialogues[0]!)!;
  const targetPayload = pay(targetDialogues[0]!)!;
  if (playerPayload.content !== expectedPlayerLine || playerPayload.visibility !== "public" ||
      !tagsOf(playerDialogues[0]!).includes(expectation.request.mode) ||
      !Array.isArray(playerPayload.about) || playerPayload.about.length !== 1 ||
      playerPayload.about[0] !== targetId) {
    return { ok: false, message: "玩家对话记忆与请求不一致" };
  }
  if (targetPayload.visibility !== "public" || typeof targetPayload.content !== "string" ||
      !targetPayload.content.trim() || sha256(targetPayload.content) !== record.th) {
    return { ok: false, message: `${profile.targetLabel}对话记忆与成功记录不一致` };
  }
  const testimony = task.testimony;
  if (record.r === "complete") {
    if (!testimony) return { ok: false, message: `${profile.stepId} 缺少剧本证词` };
    const expectedTargetLine = dialogueMemoryText(testimony.text);
    if (targetPayload.content !== expectedTargetLine) {
      return { ok: false, message: "complete 自动终批的正式台词记忆不是证词原文" };
    }
  }
  for (const event of memories) {
    const tags = tagsOf(event);
    if (!tags.includes("dialogue") && !isStoryTags(tags) && !tags.includes("mental")) {
      return { ok: false, message: "自动终批含来源不明的记忆" };
    }
    if (isStoryTags(tags) && !STORY_TAGS.every((tag) => tags.includes(tag))) {
      return { ok: false, message: "核对记忆标签不完整" };
    }
    if (tags.includes("dialogue") && pay(event)?.visibility !== "public") {
      return { ok: false, message: "自动终批含非公开对话记忆" };
    }
  }

  const evidence = task.requires.map((id) => closedEvidence.get(id)).filter(
    (entry): entry is NonNullable<typeof entry> => entry !== undefined,
  );
  if (evidence.length !== task.requires.length) return { ok: false, message: `${profile.stepId} 剧本证据数据缺失` };
  const memoryError = businessMemoryError(memories, record.r, playerId, targetId, task, evidence);
  if (memoryError) return { ok: false, message: memoryError };

  if (record.r === "partial") {
    if (!profile.supportsPartial || !pointsAttr) {
      return { ok: false, message: `${profile.stepId} 不支持部分推进` };
    }
    if (prior.state.points !== "") return { ok: false, message: "partial 前序进度不是空" };
    const point = sortedAdded[0]!;
    const error = checkAttr(attrs, pointsAttr, playerId, prior.state.pointsFrom, point, true);
    if (error) return { ok: false, message: error };
    for (const key of ["story_step", "story_evidence", "story_known_evidence", "story_testimony"]) {
      if (attrs.some((entry) => entry.key === key)) return { ok: false, message: `partial 不能写 ${key}` };
    }
    return { ok: true, result: "partial", added: [point] };
  }

  if (!testimony) return { ok: false, message: `${profile.stepId} 证词缺失` };
  if (profile.requiredPoints.length < 1) return { ok: false, message: `${profile.stepId} 判定点配置缺失` };
  const expectedAdded = profile.requiredPoints
    .filter((point) => !prior.state.points.includes(point))
    .sort();
  if (sortedAdded.join(",") !== expectedAdded.join(",")) {
    return { ok: false, message: "complete 新增单点与前序进度不一致" };
  }
  const stepError = checkAttr(attrs, "story_step", playerId, prior.state.step, next?.id ?? "", true);
  if (stepError) return { ok: false, message: stepError };
  if (pointsAttr) {
    if (prior.state.points === "") {
      if (attrs.some((entry) => entry.key === pointsAttr)) {
        return { ok: false, message: "原空进度不能写清点" };
      }
    } else {
      const pointsError = checkAttr(attrs, pointsAttr, playerId, prior.state.pointsFrom, "", true);
      if (pointsError) return { ok: false, message: pointsError };
    }
  }
  const evidenceTo = mergeIds(prior.state.playerEvidence, task.yield);
  const evidenceChanged = evidenceTo !== rawText(prior.state.playerEvidence);
  const evidenceError = checkAttr(
    attrs, "story_evidence", playerId, rawFrom(prior.state.playerEvidence), evidenceTo, evidenceChanged,
  );
  if (evidenceError) return { ok: false, message: evidenceError };
  const knownTo = mergeIds(prior.state.targetKnownEvidence, task.requires);
  const knownChanged = knownTo !== rawText(prior.state.targetKnownEvidence);
  const knownError = checkAttr(
    attrs, "story_known_evidence", targetId, rawFrom(prior.state.targetKnownEvidence), knownTo, knownChanged,
  );
  if (knownError) return { ok: false, message: knownError };
  const testimonyTo = mergeIds(prior.state.targetTestimony, [testimony.id]);
  const testimonyChanged = testimonyTo !== rawText(prior.state.targetTestimony);
  const testimonyError = checkAttr(
    attrs, "story_testimony", targetId, rawFrom(prior.state.targetTestimony), testimonyTo, testimonyChanged,
  );
  if (testimonyError) return { ok: false, message: testimonyError };
  return { ok: true, result: "complete", added: expectedAdded };
}
