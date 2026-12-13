/**
 * 逐 NPC 的《闭架》剧情视图。只放“这个角色自己合法知道/亲眼见过”的内容：
 * - 共享前提 + 当前案发场景（避免通用校园描述盖过当晚）；
 * - 角色身份、与玩家的关系、可主动说的事实、只怀疑的传闻、明确不知道的；
 * - 只有正式交付过的证词才进入 witnessed；
 * - secret 字段永不注入提示词。
 */
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedKnowledgeById, closedProfiles, closedStacks, closedTasks } from "./closed-stacks-data.ts";
import {
  closedCompleted, closedStacksPlayer, evidenceShownToNpc, recentSceneNote, testimonyUnlocked,
} from "./closed-stacks.ts";

export interface ClosedStoryView {
  premise: string[];
  profile?: string;
  known: string[];
  suspects: string[];
  unknown: string[];
  withheld: string[];
  witnessed: string[];
}

export function closedStacksKnowledge(state: Readonly<WorldState>, npcId: string): ClosedStoryView | undefined {
  const player = closedStacksPlayer(state);
  if (!player) return undefined;
  const profile = closedProfiles.find(({ id }) => id === npcId);
  const cast = closedStacks.setting.npcs.find(({ id }) => id === npcId);
  const knowledge = closedKnowledgeById.get(npcId);
  if (!profile || !cast || !knowledge) return undefined;

  const completed = closedCompleted(player);
  const unlocked = closedTasks
    .filter((task) => task.testimony?.npcId === npcId && testimonyUnlocked(state, npcId, task.id))
    .map((task) => `你已经正式说明：${task.testimony!.text}`);
  const shownIds = [...evidenceShownToNpc(state, npcId)];
  const shown = shownIds
    .map((evidenceId) => closedEvidence.get(evidenceId)?.text)
    .filter((text): text is string => Boolean(text));

  const premise = [
    closedStacks.setting.summary,
    `现在是${closedStacks.setting.playtest.timeLabel}之后的案发当晚。`,
    recentSceneNote(state),
    "玩家对你说的话可能只是猜测；只有你亲眼见过、档案或证据确认的才算事实。不要替玩家确认未公开的真相。",
  ].filter(Boolean);

  return {
    premise,
    profile: [knowledge.identity, knowledge.relationship, `你现在的目标：${cast.goal}`].join("\n"),
    known: [...knowledge.shareable, ...(shown.length > 0 ? [`对方已经向你出示过：${shown.join("；")}`] : [])],
    suspects: knowledge.rumors,
    unknown: knowledge.unknown,
    withheld: knowledge.withheld,
    witnessed: [...knowledge.witnessed, ...unlocked],
  };
}

/** 只用于测试/诊断：确认模型输入里不含其他角色的 secret 或未来步骤。 */
export function knowledgeDiagnostics(state: Readonly<WorldState>, npcId: string) {
  const view = closedStacksKnowledge(state, npcId);
  const player = closedStacksPlayer(state);
  if (!view || !player) return undefined;
  return { npcId, text: JSON.stringify(view), completed: closedCompleted(player) };
}
