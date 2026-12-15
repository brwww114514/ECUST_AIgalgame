/**
 * G5a：为步骤判定构造只含公开可见内容的输入投影（自动与显式共用）。
 *
 * 只给当前任务要求的公开证据、本人视角已交付证词、同目标同场景最近历史与当前句；
 * 不给未来证词、判分标签、私语或隐藏心理。
 */
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { deliveredTestimony } from "../../../content/story/closed-stacks/closed-stacks.ts";
import type {
  StepJudgeInput, StepJudgeProfile,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import type { V4HistoryLine } from "../../../content/story/closed-stacks/closed-stacks-t3-v4.ts";

export function stepJudgeInput(
  profile: StepJudgeProfile,
  state: Readonly<WorldState>,
  task: (typeof closedTasks)[number],
  history: ReadonlyArray<V4HistoryLine>,
  utterance: string,
): StepJudgeInput {
  const evidence = task.requires
    .map((id) => closedEvidence.get(id))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .map((entry) => ({ id: entry.id, name: entry.name, text: entry.text }));
  const delivered = deliveredTestimony(state, profile.targetId)
    .map((entry) => ({ ref: entry.taskId, text: entry.text }));
  return {
    speakerLabel: profile.speakerLabel,
    targetLabel: profile.targetLabel,
    locationLabel: task.location,
    evidence,
    delivered,
    history: [...history],
    targetId: profile.targetId,
    locationId: task.doneAtLoc,
    utterance,
  };
}
