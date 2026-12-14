/**
 * v2 输入框的纯组合决策：点选对象、有效方式、有效 target 与真正提交的 draft。
 *
 * 不读 DOM/服务端缓存。对象只来自玩家在当前场景主动点选的 talking；nearby 只用于
 * 判断那个对象是否仍站得够近，绝不从“附近有谁”反推点名对象。
 */
import type { UtteranceDraft, UtteranceModeInfo } from "./conversation-api.ts";
import { validateUtteranceDraft } from "./conversation-api.ts";

export interface ComposerTarget {
  id: string;
  name: string;
}

export interface ComposerPresence {
  /** null = 权威状态尚未到位；[] = 确实不在场。 */
  presentIds: readonly string[] | null;
  /** null = 地图还没上报距离；[] = 确实没有人在身边。 */
  nearbyIds: readonly string[] | null;
}

export interface EffectiveComposer {
  mode: string;
  modeInfo?: UtteranceModeInfo;
  target?: ComposerTarget;
  draft: UtteranceDraft;
  validation: { ok: boolean; reason?: string };
}

export function targetIsUsable(
  target: ComposerTarget | null | undefined,
  presence: ComposerPresence,
): boolean {
  if (!target?.id) return false;
  if (presence.presentIds !== null && !presence.presentIds.includes(target.id)) return false;
  if (presence.nearbyIds !== null && !presence.nearbyIds.includes(target.id)) return false;
  return true;
}

/**
 * 只由“主动点选在场 NPC”触发：用户没有显式选过方式时，把默认方式切到服务端
 * 清单里的 addressed；显式 whisper/dm/broadcast 一律原样保留。清单没有 addressed
 * 就保持当前方式，不凭客户端硬塞一个服务端不认识的名字。
 */
export function modeAfterNpcPick(
  currentMode: string,
  modeExplicit: boolean,
  modes: readonly UtteranceModeInfo[],
): string {
  if (modeExplicit) return currentMode;
  return modes.some((mode) => mode.id === "addressed" && mode.requiresTarget)
    ? "addressed"
    : currentMode;
}

/**
 * 离开场景/切房只回收“自动切出的 addressed”，避免下一场把旧场景的公开点名状态
 * 带过去；显式选过的私语/私信/广播以及其它方式不动。
 */
export function modeAfterSceneChange(
  currentMode: string,
  modeExplicit: boolean,
  modes: readonly UtteranceModeInfo[],
): string | null {
  if (modeExplicit || currentMode !== "addressed") return null;
  const fallback = modes.find((mode) => mode.id !== "addressed") ?? modes[0];
  if (!fallback || fallback.id === currentMode) return null;
  return fallback.id;
}

/**
 * 有效 draft 只有一个来源：状态真实提交的 mode 与服务端清单一致；target 只有在
 * 方式要求目标且点选对象仍是当前场景在场、身边可及的单人 id 时才带上。
 * broadcast 等不需要目标的方式绝不携带旧 talking；没有对象时不伪造/不沿用。
 */
export function resolveComposer(args: {
  modes: readonly UtteranceModeInfo[];
  mode: string;
  content: string;
  action: string;
  selected: ComposerTarget | null;
  presence: ComposerPresence;
  }): EffectiveComposer {
  const modeInfo = args.modes.find((mode) => mode.id === args.mode);
  // 服务端 targetPresence=any 的方式（如私信）允许已显式选中的离场角色；
  // 要求在场的 addressed/whisper/signal 则仍须当前场景在场且可及。
  const selectedUsable = modeInfo?.targetPresence === "any"
    ? Boolean(args.selected?.id)
    : targetIsUsable(args.selected, args.presence);
  const usable = selectedUsable ? args.selected ?? undefined : undefined;
  const target = modeInfo?.requiresTarget === true ? usable : undefined;
  const draft: UtteranceDraft = {
    mode: args.mode,
    ...(target ? { target: target.id } : {}),
    ...(modeInfo?.contentless ? {} : { content: args.content }),
    ...(args.action ? { action: args.action } : {}),
  };
  return {
    mode: args.mode,
    ...(modeInfo ? { modeInfo } : {}),
    ...(target ? { target } : {}),
    draft,
    validation: validateUtteranceDraft(draft, [...args.modes]),
  };
}

export type CandidateActivation =
  | { kind: "select"; target: ComposerTarget }
  | { kind: "send"; target: null }
  | { kind: "ignore" };

/**
 * talk 候选从自己的 actorId 取名，不沿用当前 talking；场景行动/移动只发送行动，
 * 不携带任何对话对象。talk 候选只选中对象，不把候选文案当台词发出去。
 */
export function decideCandidateActivation(
  candidate: { kind: string; actorId?: string },
  nameOf: (id: string) => string,
): CandidateActivation {
  if (candidate.kind === "talk") {
    if (!candidate.actorId) return { kind: "ignore" };
    const name = nameOf(candidate.actorId);
    return { kind: "select", target: { id: candidate.actorId, name: name || candidate.actorId } };
  }
  return { kind: "send", target: null };
}
