/**
 * G3.2b-C3：t3 v2 结果的固定安全反馈。只从 result/feedback 码派生，
 * 不读答案/概率/evidence/secret，不含点编号、分数或谜底。
 *
 * 反馈按“该次核对”的历史语义写：即使现在已经 t4，也不能把旧 partial
 * 说成当前尚未取得证词；更不替 NPC 发言。
 */
import type { T3VerifyFeedback, T3VerifyResult } from "./story-verify-receipt-v2.ts";

export const T3_REPLAY_FACT = "这次核对已经提交过，进度以存档为准。";

/** partial_a：只确认问过用卡关系，不把“刷卡/进侧门”打包成已问。 */
const PARTIAL_A_FACT = "这次核对记录的是用卡关系这一方向；该次没有产生正式证词，可以继续追问“进去做什么”。";
/** partial_b：只记录询问目的，不宣称用卡关系已问清。 */
const PARTIAL_B_FACT = "这次核对记录的是“进去做什么”这一方向；该次没有产生正式证词，可以继续追问用卡关系。";
/** 回执码丢失/错配时不得默认成 partial_a；只给不指方向的中性提示。 */
const PARTIAL_UNKNOWN_FACT = "这次核对记录了部分内容；该次没有产生正式证词，可以继续追问遗漏的方向。";
const UNCHANGED_FACT = "这次核对没有记录新的可核对内容；该次没有产生正式证词。";
const CLARIFY_FACT = "这次说法还无法判断方向；该次没有产生正式证词，可以换一种更明确的问法。";
const CONFLICT_FACT = "这次的说法和现有线索有冲突，请核对借卡双方和刷卡记录。";

/**
 * 首次响应与 v2 重放共用同一映射。complete 的首次文案由路由用剧情
 * gateReply/证词生成；重放 complete 只给 T3_REPLAY_FACT。
 */
export function t3ResultFacts(result: T3VerifyResult, feedback?: T3VerifyFeedback): string[] {
  if (result === "complete") return [];
  if (result === "partial") {
    const fact = feedback === "partial_a"
      ? PARTIAL_A_FACT
      : feedback === "partial_b"
        ? PARTIAL_B_FACT
        : PARTIAL_UNKNOWN_FACT;
    return [fact];
  }
  if (result === "unchanged") return [UNCHANGED_FACT];
  if (result === "clarify") return [CLARIFY_FACT];
  return [CONFLICT_FACT];
}
