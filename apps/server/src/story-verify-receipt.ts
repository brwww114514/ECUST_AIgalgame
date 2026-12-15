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
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";

export const VERIFY_RECEIPT_ATTR = closedStacks.keys.receipt;
export const VERIFY_RECEIPT_MAX = 512;
/** 键/作用域/指纹的派生版本；与回执 payload 版本分开，v2 仍沿用 v1 派生。 */
export const VERIFY_KEY_VERSION = 1;
export const VERIFY_RECEIPT_VERSION_V1 = 1;
/** 兼容旧导入；v1 payload 版本。 */
export const VERIFY_RECEIPT_VERSION = VERIFY_RECEIPT_VERSION_V1;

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

/** 作用域派生不含 clientTurnId，供不能拿到旧 ID 的只读路径复用。 */
export function verifyScopeOf(scope: VerifyScope): string {
  return digest([
    KEY_NAMESPACE, "scope", VERIFY_KEY_VERSION, scope.entry,
    scope.roomId, scope.actorId,
  ]);
}

/** 内容指纹派生不含 clientTurnId；text 必须已按 VerifyBody 同样 trim。 */
export function verifyFingerprintOf(input: VerifyScope & { step: string; target?: string; text: string }): string {
  return digest([
    KEY_NAMESPACE, "fp", VERIFY_KEY_VERSION, input.entry,
    input.roomId, input.actorId, input.step, input.target ?? null, input.text,
  ]);
}

/** 键与指纹都带独立命名空间和版本，避免与其它功能裸拼接碰撞。 */
export function verifyKeyOf(expectation: VerifyExpectation): VerifyKey {
  const keyDigest = digest([
    KEY_NAMESPACE, "key", VERIFY_KEY_VERSION, expectation.entry,
    expectation.roomId, expectation.actorId, expectation.clientTurnId,
  ]);
  return {
    digest: keyDigest,
    fingerprint: verifyFingerprintOf(expectation),
    scope: verifyScopeOf(expectation),
  };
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

/** 批次构造/校验共用同一套 cause 形状；不能只看前缀。 */
export function isVerifyCauseForRoom(cause: unknown, roomId: string): boolean {
  return parseVerifyCause(cause, roomId) !== undefined;
}

export function verifyCausePriorSeq(cause: unknown, roomId: string): number | undefined {
  return parseVerifyCause(cause, roomId)?.priorSeq;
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

export { inspectVerifyReceipt, inspectVerifyReceiptDetailed } from "./story-verify-receipt.lookup.ts";
export type { VerifyReceiptDetailedLookup, VerifyReceiptLookup } from "./story-verify-receipt.lookup.ts";
