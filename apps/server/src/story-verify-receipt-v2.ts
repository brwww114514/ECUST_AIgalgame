/**
 * G3.2b-C1：t3 专用回执 v2 编解码。
 *
 * 键/作用域/指纹仍完全沿用 v1 的派生算法与命名空间（见 story-verify-receipt.ts），
 * 只把回执 payload 升到 v2。v1 的读写路径不经过这里，也不双写。
 */
import { z } from "zod";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import {
  VERIFY_RECEIPT_ATTR, VERIFY_RECEIPT_MAX, verifyKeyOf, type VerifyExpectation, type VerifyKey,
} from "./story-verify-receipt.ts";
import type { T3Point } from "./story-t3-points.ts";

const t3Task = closedTasks.find((task) => task.id === "t3");
/** 剧本指定的 t3 对质对象；不从请求里推断。 */
export const T3_STEP = t3Task?.id ?? "t3";
export const T3_TARGET_ID = t3Task?.doneOnTalk ?? "";
export const T3_RECEIPT_VERSION = 2;

export type T3VerifyResult = "complete" | "partial" | "unchanged" | "clarify" | "conflict";
export type T3VerifyFeedback = "complete" | "partial_a" | "partial_b" | "unchanged" | "clarify" | "conflict";

const ReceiptBase = {
  v: z.literal(T3_RECEIPT_VERSION),
  k: z.string().regex(/^[a-f0-9]{64}$/),
  s: z.string().regex(/^[a-f0-9]{64}$/),
  fp: z.string().regex(/^[a-f0-9]{64}$/),
  step: z.literal(T3_STEP),
};

// 判别联合：每个 r 只允许唯一的 fb 集合，防止“结果/反馈码不一致”被当可重放回执。
const T3ReceiptSchema = z.discriminatedUnion("r", [
  z.object({ ...ReceiptBase, r: z.literal("complete"), fb: z.literal("complete") }).strict(),
  z.object({ ...ReceiptBase, r: z.literal("partial"), fb: z.enum(["partial_a", "partial_b"]) }).strict(),
  z.object({ ...ReceiptBase, r: z.literal("unchanged"), fb: z.literal("unchanged") }).strict(),
  z.object({ ...ReceiptBase, r: z.literal("clarify"), fb: z.literal("clarify") }).strict(),
  z.object({ ...ReceiptBase, r: z.literal("conflict"), fb: z.literal("conflict") }).strict(),
]);

export type T3Receipt = z.infer<typeof T3ReceiptSchema>;

export function encodeVerifyReceiptV2(receipt: T3Receipt): string {
  const raw = JSON.stringify(receipt);
  if (raw.length > VERIFY_RECEIPT_MAX) throw new Error(`核对回执超过 ${VERIFY_RECEIPT_MAX} 字符`);
  return raw;
}

export function decodeVerifyReceiptV2(raw: unknown): { ok: true; receipt: T3Receipt } | { ok: false } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > VERIFY_RECEIPT_MAX) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = T3ReceiptSchema.safeParse(parsed);
  return result.success ? { ok: true, receipt: result.data } : { ok: false };
}

/** 只允许由结果和本轮新增单点派生；调用方不能传自由文本/概率/原话。 */
export function t3FeedbackFor(result: T3VerifyResult, added: readonly T3Point[]): T3VerifyFeedback {
  if (new Set(added).size !== added.length) throw new Error("回执新增单点不能重复");
  if (result === "partial") {
    if (added.length !== 1) throw new Error("partial 回执必须恰好新增一个单点");
    return added[0] === "A" ? "partial_a" : "partial_b";
  }
  if (result === "complete" && (added.length === 0 || added.length > 2)) throw new Error("complete 回执必须新增一个或两个单点");
  if (result !== "complete" && added.length > 0) throw new Error("非 complete 结果不能新增单点");
  return result;
}

export interface T3ReceiptProposal {
  key: VerifyKey;
  value: string;
  receipt: T3Receipt;
  proposal: Proposal;
}

/**
 * 新 t3 只走这个构造器写 v2；先校验步骤/目标是剧本指定的 t3/陈默，
 * 防止把别的步骤或别的 NPC 的答案塞进这张回执。
 */
export function verifyReceiptV2Proposal(
  expectation: VerifyExpectation,
  result: T3VerifyResult,
  added: readonly T3Point[],
): T3ReceiptProposal {
  if (expectation.step !== T3_STEP) throw new Error(`回执 v2 只用于 ${T3_STEP}`);
  if (!T3_TARGET_ID || expectation.target !== T3_TARGET_ID) throw new Error("回执 v2 的目标必须是剧本指定的陈默");
  const key = verifyKeyOf(expectation);
  const feedback = t3FeedbackFor(result, added);
  const receipt = {
    v: T3_RECEIPT_VERSION,
    k: key.digest,
    s: key.scope,
    fp: key.fingerprint,
    step: T3_STEP,
    r: result,
    fb: feedback,
  } as T3Receipt;
  const value = encodeVerifyReceiptV2(receipt);
  return {
    key,
    value,
    receipt,
    proposal: {
      op: "attr.set",
      args: { entityId: expectation.playerId, key: VERIFY_RECEIPT_ATTR, value },
      by: "story.verify",
      reason: "核对回执 v2",
    },
  };
}
