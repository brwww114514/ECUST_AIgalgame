/**
 * G3.2a《闭架》显式核对回执：只给服务端用的键派生、回执编解码与可信事件校验。
 *
 * 设计约束：
 * - 键只依赖 room/actor/入口/clientTurnId，不依赖当前步骤，保证同 ID 改内容仍能命中旧键；
 * - 指纹覆盖版本、作用域、解析后的 step、target（缺省显式 null）与 text；
 * - 回执只存作用域摘要/键摘要/指纹/步骤/结果分类/反馈码，绝不存原话或模型输出；
 * - 回执历史不另存，按需从追加式 EventLog 的 applied `attr.changed.to` 重建；
 * - 事件必须同时满足房间、所有者、发起者、可信 cause、同批 step/memory 形状，绝不只看 coincidental id。
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";

export const VERIFY_RECEIPT_ATTR = closedStacks.keys.receipt;
export const VERIFY_RECEIPT_MAX = 512;
export const VERIFY_RECEIPT_VERSION = 1;

const KEY_NAMESPACE = "story.verify.receipt";
/** 事件 cause 的独立命名空间；只用于标识“这是核对批次”，不含回执键/指纹。 */
export const VERIFY_CAUSE_PREFIX = "story.verify.v1:";
const CAUSE_RE = /^story\.verify\.v1:([A-Za-z0-9_-]{1,80}):(0|[1-9][0-9]*):([1-9][0-9]*)$/;
const HEX64 = /^[a-f0-9]{64}$/;
const RECEIPT_STEP = z.string().trim().min(1).max(64);

const ReceiptSchema = z.object({
  v: z.literal(VERIFY_RECEIPT_VERSION),
  k: z.string().regex(HEX64),
  s: z.string().regex(HEX64),
  fp: z.string().regex(HEX64),
  step: RECEIPT_STEP,
  r: z.enum(["accepted", "rejected"]),
  fb: z.enum(["rejected", "incomplete"]).optional(),
}).strict();

export type VerifyReceipt = z.infer<typeof ReceiptSchema>;
export type VerifyReceiptFeedback = "rejected" | "incomplete";

export interface VerifyScope {
  roomId: string;
  actorId: string;
  entry: "verify";
}

export interface VerifyExpectation extends VerifyScope {
  playerId: string;
  clientTurnId: string;
  step: string;
  target?: string;
  text: string;
}

export interface VerifyKey {
  /** “同一作用域 + clientTurnId”的固定长度键；回执里只存这个，不存 userId/clientTurnId 原文。 */
  digest: string;
  fingerprint: string;
  scope: string;
}

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** 键与指纹都带独立命名空间和版本，避免与其它功能裸拼接碰撞。 */
export function verifyKeyOf(expectation: VerifyExpectation): VerifyKey {
  const keyDigest = digest([
    KEY_NAMESPACE, "key", VERIFY_RECEIPT_VERSION, expectation.entry,
    expectation.roomId, expectation.actorId, expectation.clientTurnId,
  ]);
  const fingerprint = digest([
    KEY_NAMESPACE, "fp", VERIFY_RECEIPT_VERSION, expectation.entry,
    expectation.roomId, expectation.actorId, expectation.step, expectation.target ?? null, expectation.text,
  ]);
  const scope = digest([
    KEY_NAMESPACE, "scope", VERIFY_RECEIPT_VERSION, expectation.entry,
    expectation.roomId, expectation.actorId,
  ]);
  return { digest: keyDigest, fingerprint, scope };
}

/** 核对批次的 cause：与回执键分离，避免私有键摘要经由 event.causedBy 出站。 */
export function verifyCauseId(roomId: string, seq: number, now = Date.now()): string {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("verify cause 的前序号必须是非负安全整数");
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error("verify cause 的时间字段必须是正安全整数");
  return `${VERIFY_CAUSE_PREFIX}${roomId}:${seq}:${now}`;
}

interface ParsedVerifyCause {
  roomId: string;
  priorSeq: number;
  ts: number;
}

/**
 * 解析并校验 cause 的精确形状。不能只看 startsWith：`story.verify.v1:NOT-A-BATCH`
 * 或别的房间/前序号都能伪造出前缀。这里要求完整四段、房间精确匹配、序号/时间为规范十进制。
 */
function parseVerifyCause(cause: unknown, roomId: string): ParsedVerifyCause | undefined {
  if (typeof cause !== "string") return undefined;
  const matched = CAUSE_RE.exec(cause);
  if (!matched) return undefined;
  const [, causeRoom, seqRaw, tsRaw] = matched;
  if (causeRoom !== roomId) return undefined;
  const priorSeq = Number(seqRaw);
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(priorSeq) || priorSeq < 0) return undefined;
  if (!Number.isSafeInteger(ts) || ts <= 0) return undefined;
  return { roomId: causeRoom, priorSeq, ts };
}

export function encodeVerifyReceipt(receipt: VerifyReceipt): string {
  const raw = JSON.stringify(receipt);
  if (raw.length > VERIFY_RECEIPT_MAX) {
    throw new Error(`核对回执超过 ${VERIFY_RECEIPT_MAX} 字符`);
  }
  return raw;
}

export function decodeVerifyReceipt(raw: unknown): { ok: true; receipt: VerifyReceipt } | { ok: false } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > VERIFY_RECEIPT_MAX) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = ReceiptSchema.safeParse(parsed);
  if (!result.success) return { ok: false };
  const receipt = result.data;
  // 结果类别与反馈码必须自洽，防止“accepted 带拒绝码”或“rejected 无码”被当成可重放回执。
  if (receipt.r === "accepted" && receipt.fb !== undefined) return { ok: false };
  if (receipt.r === "rejected" && receipt.fb === undefined) return { ok: false };
  return { ok: true, receipt };
}

export function verifyReceiptProposal(
  expectation: VerifyExpectation,
  outcome: { accepted: boolean; feedback?: VerifyReceiptFeedback },
): { key: VerifyKey; value: string; proposal: Proposal } {
  const key = verifyKeyOf(expectation);
  if (!outcome.accepted && !outcome.feedback) throw new Error("拒绝回执缺少固定反馈码");
  const value = encodeVerifyReceipt({
    v: VERIFY_RECEIPT_VERSION,
    k: key.digest,
    s: key.scope,
    fp: key.fingerprint,
    step: expectation.step,
    r: outcome.accepted ? "accepted" : "rejected",
    ...(outcome.accepted ? {} : { fb: outcome.feedback! }),
  });
  return {
    key,
    value,
    proposal: {
      op: "attr.set",
      args: { entityId: expectation.playerId, key: VERIFY_RECEIPT_ATTR, value },
      by: "story.verify",
      reason: "核对回执",
    },
  };
}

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

function nextStepOf(step: string): string | undefined {
  const index = closedTasks.findIndex((task) => task.id === step);
  return index >= 0 ? closedTasks[index + 1]?.id : undefined;
}

function stateReceiptConflict(raw: unknown, expectation: VerifyExpectation, key: VerifyKey): string | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  const decoded = decodeVerifyReceipt(raw);
  if (!decoded.ok) {
    // 回执损坏但还能看出是同一个键：不能重判，也不能假装成功。
    return raw.includes(key.digest)
      ? "核对回执已损坏，不能重放；请刷新后使用新的 clientTurnId。"
      : undefined;
  }
  if (decoded.receipt.k !== key.digest) return undefined;
  if (decoded.receipt.s !== key.scope || decoded.receipt.fp !== key.fingerprint || decoded.receipt.step !== expectation.step) {
    return "同一 clientTurnId 的核对请求内容与已提交回执不一致，请刷新后使用新的 clientTurnId。";
  }
  return "核对回执事件缺失，不能证明已经提交；请刷新后重试。";
}

export type VerifyReceiptLookup =
  | { kind: "none" }
  | { kind: "replay"; accepted: true }
  | { kind: "replay"; accepted: false; feedback: VerifyReceiptFeedback }
  | { kind: "conflict"; message: string };

/**
 * 在锁内、当前步骤/Jev 可用性检查之前调用。
 * 命中同一键的回执 → 重放；同键但指纹/批次/形状矛盾 → 409；旧 cause 无法证明指纹 → 409；否则走正常判定。
 */
export function inspectVerifyReceipt(
  events: readonly Envelope[],
  currentReceipt: unknown,
  expectation: VerifyExpectation,
): VerifyReceiptLookup {
  const key = verifyKeyOf(expectation);
  // 只按回执值里的键摘要匹配，不把 causedBy 当键（causedBy 会随普通事件出站）。
  const matches: Array<{ event: Envelope; receipt: VerifyReceipt }> = [];
  for (const event of events) {
    if (!isReceiptEvent(event, expectation.playerId)) continue;
    const payload = payloadOf(event);
    if (!payload || typeof payload.to !== "string") continue;
    const decoded = decodeVerifyReceipt(payload.to);
    if (!decoded.ok) {
      if (payload.to.includes(key.digest)) {
        return { kind: "conflict", message: "核对回执无法校验，不能重放；请刷新后使用新的 clientTurnId。" };
      }
      continue;
    }
    if (decoded.receipt.k === key.digest) matches.push({ event, receipt: decoded.receipt });
  }

  if (matches.length === 0) {
    const legacyCause = `verify_${expectation.roomId}_${expectation.clientTurnId}`;
    if (events.some((event) => event.causedBy === legacyCause && event.actorId === expectation.actorId)) {
      // 旧实现只有 verify_<room>_<id>，没有角色分区与请求指纹；不能猜它是同一请求，也不能重判。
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
  if (event.roomId !== expectation.roomId || event.actorId !== expectation.actorId) {
    return { kind: "conflict", message: "核对回执不属于当前房间或角色，不能重放。" };
  }
  const cause = parseVerifyCause(event.causedBy, expectation.roomId);
  if (!cause) {
    return { kind: "conflict", message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const same = events.filter((entry) => entry.causedBy === event.causedBy)
    .sort((left, right) => left.seq - right.seq);
  const firstSeq = same[0]?.seq;
  const lastSeq = same[same.length - 1]?.seq;
  if (firstSeq === undefined || lastSeq === undefined) {
    return { kind: "conflict", message: "核对回执批次为空，不能重放。" };
  }
  if (firstSeq !== cause.priorSeq + 1) {
    return { kind: "conflict", message: "核对回执批次的前序号不一致，不能重放。" };
  }
  if (!same.every((entry, index) => entry.seq === firstSeq + index)) {
    return { kind: "conflict", message: "核对回执批次的 seq 不连续，不能重放。" };
  }
  // 同批次必须整段连续：中间不能夹入其他 cause 的事件。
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
  // 回执必须是本批最后一条：后续若还有同 cause 写入，说明批次形状不可信。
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
          // 早期 t1 旧档可能没有 step 默认值，from 为 null/空串；只允许第一步这一种兼容。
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
    return { kind: "replay", accepted: true };
  }

  if (others.length > 0) {
    return { kind: "conflict", message: "拒绝回执批次含其他写入，不能重放。" };
  }
  if (!receipt.fb) {
    return { kind: "conflict", message: "拒绝回执缺少反馈码，不能重放。" };
  }
  return { kind: "replay", accepted: false, feedback: receipt.fb };
}
