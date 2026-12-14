/**
 * G3.2b-C3：t3 v2 结果的固定安全反馈。只从 result/feedback 码派生，
 * 不读答案/概率/evidence/secret，不含点编号、分数或谜底。
 */
import type { T3VerifyFeedback, T3VerifyResult } from "./story-verify-receipt-v2.ts";

export const T3_REPLAY_FACT = "这次核对已经提交过，进度以存档为准。";

const PARTIAL_FACT: Readonly<Record<"partial_a" | "partial_b", string>> = {
  partial_a: "已记下“借卡/进侧门”这一方向；另一个方向可以继续追问。陈默还没有承认。",
  partial_b: "已记下“进去做什么”这一方向；另一个方向可以继续追问。陈默还没有承认。",
};
const UNCHANGED_FACT = "这一问没有带来新的要点；陈默还没有承认。";
const CLARIFY_FACT = "这次问法还无法判断方向；可以换一种更明确的问法。";
const CONFLICT_FACT = "陈默否认或反驳了这一说法；已保留的要点不会被否认覆盖。";

export function t3ResultFacts(result: T3VerifyResult, feedback?: T3VerifyFeedback): string[] {
  if (result === "complete") return [];
  if (result === "partial") return [PARTIAL_FACT[feedback === "partial_b" ? "partial_b" : "partial_a"]];
  if (result === "unchanged") return [UNCHANGED_FACT];
  if (result === "clarify") return [CLARIFY_FACT];
  return [CONFLICT_FACT];
}
