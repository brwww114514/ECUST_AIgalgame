/** G3.2b-C2a 桥接的纯数据形状；实现见 story-t3-bridge.ts。 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import type { V4HistoryLine } from "../../../content/story/closed-stacks/closed-stacks-t3-v4.ts";

export const T3_BRIDGE_MAX_LINE_CHARS = 400;

export interface T3BridgeDelivery {
  to: string;
  speaker: string;
  utteranceId: string;
  mode: string;
  target?: string;
  channels: readonly string[];
  content?: string;
  /** 引擎投递时冻结的记忆 id；旧快照可缺，缺则 fail-closed。 */
  memoryId?: string;
}

export interface T3BridgeRound {
  turn: number;
  deliveries: readonly T3BridgeDelivery[];
}

export interface T3BridgeSession {
  id: string;
  turn: number;
  status: "open" | "closed";
  participants: readonly string[];
  recent: readonly T3BridgeRound[];
}

export interface T3BridgeInput {
  roomId: string;
  playerId: string;
  targetId: string;
  locationId: string;
  /** 最后一个已提交 EventLog seq；桥接使用 <= 上界。 */
  currentSeq: number;
  storyStep: string;
  scene: { locId: string; presentIds: readonly string[] };
  session: T3BridgeSession | undefined;
  events: readonly Envelope[];
  /** 只读适配器从同一 state 派生的 active NPC 集合；不进入 Jev。 */
  validNpcIds?: readonly string[];
  utterance: string;
}

export type T3BridgeBarrierCode =
  | "no_session"
  | "not_t3"
  | "no_t3_start"
  | "not_present"
  | "latest_scene"
  | "latest_verify"
  | "stale"
  | "missing_memory"
  | "invalid_round"
  | "other_speaker"
  | "private"
  | "other_target"
  | "broadcast"
  | "too_long"
  | "no_content";

export interface T3BridgeBarrier {
  code: T3BridgeBarrierCode;
  seq?: number;
  detail?: string;
}

export interface T3BridgeResult {
  /** 最多一个完整回合；当前轮由 buildV4Context 放入 latest，earlier 必为空。 */
  history: V4HistoryLine[];
  source: "latest_round" | "none";
  barrier: T3BridgeBarrier | null;
}
