/**
 * 短篇剧情的 NpcStoryView 映射层（A 方案）。
 *
 * 内容层（content/modules/story）只产出 EpisodeStoryView；engine 不 import content。
 * 这里用显式白名单把**当前 NPC** 的字段搬进 engine，绝不整包透传：
 * 别的 NPC 的 mustNotReveal / witnessed 不会因为对象展开而混进来。
 */
import { closedStacksKnowledge } from "../../../content/modules/story/closed-stacks.ts";
import type { NpcStoryView } from "../../../packages/engine/src/v2/npc-agent.ts";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { episodeKnowledge, type EpisodeStoryView } from "../../../content/modules/story/episode.ts";

/** bootstrap 的 NpcAgentDeps.story 实现：没有短篇剧情的旧房间返回 undefined。 */
export function episodeStoryView(state: Readonly<WorldState>, npcId: string): NpcStoryView | undefined {
  return toNpcStoryView(closedStacksKnowledge(state, npcId) ?? episodeKnowledge(state, npcId));
}

export function toNpcStoryView(view: EpisodeStoryView | undefined): NpcStoryView | undefined {
  if (!view) return undefined;
  return {
    premise: [...view.premise],
    ...(view.profile ? { profile: view.profile.motive } : {}),
    known: [...view.known],
    suspects: [...view.suspects],
    unknown: [...view.doesNotKnow],
    withheld: [...view.mustNotReveal],
    witnessed: view.witnessed.map((entry) => entry.text),
  };
}
