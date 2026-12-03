/** 房间角色查询的唯一实现：模块与 server 都从这里取，避免各写一份 playerOf。 */
import type { WorldState } from "../../packages/shared/src/contract/types.ts";

/** 房间里的玩家角色 id；没有玩家成员时回退到调用方给的 id（单人房间的 actor 即玩家）。 */
export function playerIdOf(state: WorldState, fallback?: string): string {
  return state.room.members.find((m) => m.role === "player")?.actorId ?? fallback ?? "plr_self";
}
