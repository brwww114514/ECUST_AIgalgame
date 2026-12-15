/**
 * NPC 地图小人的行走帧选择（#166 后续：让 NPC 走动时也有对应的走路动画）。
 *
 * 与主角一致，四帧循环：站立 → 迈步 → 站立 → 迈步；up 方向没有行走帧，
 * 只有站立图（和主角的 WALK_SEQ 规则一致）。
 */
export type NpcSpriteDir = "down" | "up" | "side" | "left";

export const NPC_WALK_SEQ = ["", "-walk1", "", "-walk2"] as const;

/** 返回当前步应使用的文件后缀（站立/无行走帧时为空串）。 */
export function npcWalkSuffix(dir: NpcSpriteDir, walking: boolean, step: number): string {
  if (!walking || dir === "up") return "";
  const i = ((step % NPC_WALK_SEQ.length) + NPC_WALK_SEQ.length) % NPC_WALK_SEQ.length;
  return NPC_WALK_SEQ[i] ?? "";
}

/** 拼出地图小人的完整资源路径（artId = npcArtId(n.id)，如 npc_pei）。 */
export function npcSpritePath(artId: string, dir: NpcSpriteDir, walking: boolean, step: number): string {
  const short = artId.replace(/^npc_/, "");
  return `/portraits/npc-${short}-${dir}${npcWalkSuffix(dir, walking, step)}.png`;
}
