/**
 * 房间能力：由剧本声明、服务端装配。引擎只认“行动点策略/自动续聊开关”这类通用能力，
 * 不认识《闭架》这个具体剧本。
 */
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksPlayer } from "../../../content/story/closed-stacks/closed-stacks.ts";

export interface RoomCapabilities {
  /** false：本房间不消耗、也不拦截行动点 */
  actionPoints: boolean;
  /** false：玩家未发言时，邻近 NPC 不得自动续聊/自动回合 */
  autoChat: boolean;
  /** false：自动世界时钟不得推进本房间 */
  autoClock: boolean;
}

const SANDBOX: RoomCapabilities = { actionPoints: true, autoChat: true, autoClock: true };

export function roomCapabilities(state: Readonly<WorldState>): RoomCapabilities {
  return closedStacksPlayer(state) ? closedStacks.setting.playtest : SANDBOX;
}
