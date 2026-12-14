/** C6-R1：同回合第三人公开插话的副本校验；实现说明见 story-t3-bridge.ts。 */
import type { T3BridgeBarrierCode, T3BridgeDelivery, T3BridgeInput, T3BridgeResult, T3BridgeRound } from "./story-t3-bridge.types.ts";
import { T3_BRIDGE_MAX_LINE_CHARS } from "./story-t3-bridge.types.ts";

function empty(code: T3BridgeBarrierCode, seq?: number, detail?: string): T3BridgeResult {
  return { history: [], source: "none", barrier: { code, ...(seq === undefined ? {} : { seq }), ...(detail ? { detail } : {}) } };
}
function contentDeliveries(round: T3BridgeRound): T3BridgeDelivery[] {
  return round.deliveries.filter((delivery) =>
    delivery.channels.includes("content") && typeof delivery.content === "string" && delivery.content.trim().length > 0);
}
/**
 * 同回合第三人插话：只作为“这轮提交完整”的证据，不进入模型历史。
 * 按 speaker+utteranceId 分组，逐副本校验，绝不取首条猜测。
 */
export interface Interjection { speaker: string; memoryId: string; seq: number; cause: string }
export function validateInterjections(input: T3BridgeInput, round: T3BridgeRound, memories: ReadonlyMap<string, { seq: number; cause: string; ownerId: string }>): T3BridgeResult | Interjection[] {
  const all = contentDeliveries(round);
  const groups = new Map<string, T3BridgeDelivery[]>();
  for (const delivery of all) {
    if (delivery.speaker === input.playerId || delivery.speaker === input.targetId) continue;
    if (!delivery.speaker || !input.scene.presentIds.includes(delivery.speaker) ||
      !input.session?.participants.includes(delivery.speaker)) return empty("other_speaker");
    if (!delivery.utteranceId) return empty("invalid_round", undefined, "interjection utteranceId missing");
    const key = `${delivery.speaker}\u0000${delivery.utteranceId}`;
    const list = groups.get(key) ?? [];
    list.push(delivery);
    groups.set(key, list);
  }
  const out: Interjection[] = [];
  const seenMemory = new Set<string>();
  for (const list of groups.values()) {
    const first = list[0]!;
    const utteranceId = first.utteranceId;
    const mode = first.mode;
    if (mode !== "broadcast" && mode !== "addressed") return empty("private");
    const recipients = new Set<string>();
    let text: string | undefined;
    let memoryId: string | undefined;
    let addressedTarget: string | undefined;
    for (const delivery of list) {
      if (!delivery.utteranceId || delivery.utteranceId !== utteranceId || delivery.mode !== mode) {
        return empty("invalid_round", undefined, "interjection copies disagree");
      }
      if (!delivery.to || recipients.has(delivery.to) || !input.session?.participants.includes(delivery.to)) {
        return empty("invalid_round", undefined, "interjection recipient invalid");
      }
      recipients.add(delivery.to);
      if (!delivery.channels.includes("content") || delivery.content === undefined) {
        return empty("invalid_round", undefined, "interjection content/channel mismatch");
      }
      if (!delivery.content.trim() || delivery.content.length > T3_BRIDGE_MAX_LINE_CHARS) return empty("too_long");
      if (text === undefined) text = delivery.content;
      else if (text !== delivery.content) return empty("invalid_round", undefined, "interjection content conflict");
      if (memoryId === undefined) memoryId = delivery.memoryId;
      else if (memoryId !== delivery.memoryId) return empty("invalid_round", undefined, "interjection memory conflict");
      if (mode === "addressed") {
        if (delivery.target !== input.playerId && delivery.target !== input.targetId) return empty("other_target");
        if (addressedTarget === undefined) addressedTarget = delivery.target;
        else if (addressedTarget !== delivery.target) return empty("invalid_round", undefined, "interjection target conflict");
      } else if (delivery.target !== undefined && !input.session?.participants.includes(delivery.target)) {
        return empty("invalid_round", undefined, "interjection broadcast target outside participants");
      }
    }
    if (!memoryId || seenMemory.has(memoryId)) return empty("missing_memory");
    seenMemory.add(memoryId);
    const memory = memories.get(memoryId);
    if (!memory || memory.ownerId !== first.speaker) return empty("missing_memory");
    if (!memory.cause.startsWith("evt_conv_")) return empty("stale");
    out.push({ speaker: first.speaker, memoryId, seq: memory.seq, cause: memory.cause });
  }
  return out;
}
