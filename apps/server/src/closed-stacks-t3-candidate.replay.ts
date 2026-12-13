/**
 * G3.1d-R2 回放夹具（仓库外旧 25 例的离线投影），只含输入、旧答案与旧结果，不调用模型。
 *
 * 来源：t3-frozen.v3.1.json、t3-v4-r1-freeze.json、t3-v4-r1-results.json、
 * t3-v4-r1-score.json、t3-cases.json；已逐例核对 state/questions 摘要、answers、
 * result 与 added，无凭据、地址、绝对路径或线上原始抓包。大数据放 JSON，
 * 避免把生成物混进测试代码。
 */
import replay from "./closed-stacks-t3-candidate.replay.json";
import type { V4ContextInput } from "../../../content/story/closed-stacks/closed-stacks-t3-v4.ts";

export interface CandidateReplayCase {
  id: string;
  prior: "" | "A" | "B";
  input: V4ContextInput;
  stateSha: string;
  questionsSha: string;
  answers: Record<string, unknown>;
  result: string;
  added: string[];
}

export const CANDIDATE_REPLAY_CASES = replay as unknown as CandidateReplayCase[];
