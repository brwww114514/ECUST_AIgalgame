/** C2a-R1：玩家发言副本一致性；实现说明见 story-t3-bridge.ts。 */
import type {
  T3BridgeDelivery, T3BridgeInput, T3BridgeResult, T3BridgeRound, T3BridgeBarrierCode,
} from "./story-t3-bridge.types.ts";
import { T3_BRIDGE_MAX_LINE_CHARS } from "./story-t3-bridge.types.ts";

function empty(code: T3BridgeBarrierCode, seq?: number, detail?: string): T3BridgeResult {
  return { history: [], source: "none", barrier: { code, ...(seq === undefined ? {} : { seq }), ...(detail ? { detail } : {}) } };
}

export function uniqueRecipients(input: T3BridgeInput, list: readonly T3BridgeDelivery[]): boolean {
  const recipients = new Set<string>();
  for (const delivery of list) {
    if (!delivery.to || recipients.has(delivery.to) || !input.session?.participants.includes(delivery.to)) return false;
    recipients.add(delivery.to);
  }
  return true;
}

export interface PlayerTurn {
  self: T3BridgeDelivery;
  memoryId: string;
  seq: number;
  cause: string;
  targetLines: T3BridgeDelivery[];
}

export interface PlayerContext {
  round: T3BridgeRound;
  memories: { byId: Map<string, { seq: number; cause: string; ownerId: string }> };
}

export function classifyPlayer(input: T3BridgeInput, context: PlayerContext): PlayerTurn | T3BridgeResult {
  const player = context.round.deliveries.filter((delivery) => delivery.speaker === input.playerId);
  if (player.length === 0) return empty("no_content");
  if (!uniqueRecipients(input, player)) return empty("invalid_round", undefined, "duplicate/unknown player recipient");
  const utteranceId = player[0]!.utteranceId;
  for (const delivery of player) {
    if (!delivery.utteranceId || delivery.utteranceId !== utteranceId) return empty("invalid_round");
    if (delivery.mode === "broadcast") return empty("broadcast");
    if (delivery.mode === "whisper" || delivery.mode === "dm" || delivery.mode === "signal") return empty("private");
    if (delivery.mode !== "addressed" || delivery.target !== input.targetId) return empty("other_target");
    if (delivery.channels.includes("content") !== (delivery.content !== undefined)) {
      return empty("invalid_round", undefined, "player content/channel mismatch");
    }
  }
  const content = player.filter((delivery) => delivery.channels.includes("content") && delivery.content !== undefined);
  if (content.length === 0) return empty("no_content");
  const text = content[0]!.content!;
  if (!text.trim()) return empty("no_content");
  if (text.length > T3_BRIDGE_MAX_LINE_CHARS) return empty("too_long");
  if (content.some((delivery) => delivery.content !== text)) return empty("invalid_round");
  const memoryId = content[0]!.memoryId;
  if (!memoryId || content.some((delivery) => delivery.memoryId !== memoryId)) return empty("missing_memory");
  if (player.some((delivery) => delivery.memoryId !== undefined && delivery.memoryId !== memoryId)) {
    return empty("invalid_round", undefined, "player copies disagree on memory");
  }
  const self = content.find((delivery) => delivery.to === input.playerId);
  const toTarget = content.find((delivery) => delivery.to === input.targetId);
  if (!self) return empty("invalid_round", undefined, "player copy missing");
  if (!toTarget) return empty("invalid_round", undefined, "target copy missing");
  if (self.content !== toTarget.content) return empty("invalid_round");
  const memory = context.memories.byId.get(memoryId);
  if (!memory || memory.ownerId !== input.playerId) return empty("missing_memory");
  return {
    self, memoryId, seq: memory.seq, cause: memory.cause,
    targetLines: context.round.deliveries.filter((delivery) => delivery.speaker === input.targetId),
  };
}
