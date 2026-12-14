/**
 * G3.2b-C2a：t3 显式核对前的只读对话历史桥接（纯投影）。
 *
 * 只保留最近一个完整、可信、玩家公开 addressed 陈默的回合；earlier 永远为空。
 * 全部身份来自当前会话 recent + 同房 EventLog：不读磁盘、不扫正文、不看 V1/
 * 记忆召回，也不把 barriers/points/回执放进模型输入。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { buildCandidateRequest, type CandidateRequest } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import type { V4HistoryLine } from "../../../content/story/closed-stacks/closed-stacks-t3-v4.ts";
import { decodeVerifyReceipt, VERIFY_RECEIPT_ATTR } from "./story-verify-receipt.ts";
import { validateCommitInterval } from "./story-t3-bridge.interval.ts";
import { validateInterjections, type Interjection } from "./story-t3-bridge.interjections.ts";
import { classifyPlayer, uniqueRecipients, type PlayerTurn } from "./story-t3-bridge.classify.ts";
import { decodeVerifyReceiptV2 } from "./story-verify-receipt-v2.ts";
import { stepJudgeProfile } from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import type {
  T3BridgeBarrier, T3BridgeBarrierCode, T3BridgeDelivery, T3BridgeInput, T3BridgeRound,
  T3BridgeSession, T3BridgeResult,
} from "./story-t3-bridge.types.ts";
import { T3_BRIDGE_MAX_LINE_CHARS } from "./story-t3-bridge.types.ts";
export { T3_BRIDGE_MAX_LINE_CHARS } from "./story-t3-bridge.types.ts";

export type {
  T3BridgeBarrier, T3BridgeBarrierCode, T3BridgeDelivery, T3BridgeInput, T3BridgeRound,
  T3BridgeSession, T3BridgeResult,
} from "./story-t3-bridge.types.ts";

export const T3_BRIDGE_SPEAKER_LABEL = "林晓";
export const T3_BRIDGE_TARGET_LABEL = "陈默";

interface MemoryIndexEntry {
  seq: number;
  cause: string;
  ownerId: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function empty(code: T3BridgeBarrierCode, seq?: number, detail?: string): T3BridgeResult {
  return { history: [], source: "none", barrier: { code, ...(seq === undefined ? {} : { seq }), ...(detail ? { detail } : {}) } };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function receiptResult(raw: unknown): string {
  const v2 = decodeVerifyReceiptV2(raw);
  if (v2.ok) return `v2_${v2.receipt.r}`;
  const v1 = decodeVerifyReceipt(raw);
  if (v1.ok) return `v1_${v1.receipt.r}`;
  return "corrupt";
}

function latestReceipt(events: readonly Envelope[], roomId: string, playerId: string, currentSeq: number,
  afterSeq: number): { seq: number; result: string } | undefined {
  let best: { seq: number; result: string } | undefined;
  for (const event of events) {
    if (event.seq > currentSeq || event.seq <= afterSeq || event.roomId !== roomId || event.type !== "attr.changed") continue;
    const body = record(event.payload);
    if (body?.entityId !== playerId || body.key !== VERIFY_RECEIPT_ATTR) continue;
    if (!best || event.seq > best.seq) best = { seq: event.seq, result: receiptResult(body.to) };
  }
  return best;
}

function latestScene(events: readonly Envelope[], roomId: string, currentSeq: number, afterSeq: number): number {
  let best = -1;
  for (const event of events) {
    if (event.seq > currentSeq || event.seq <= afterSeq || event.roomId !== roomId) continue;
    if (event.type !== "scene.changed") continue;
    if (event.seq > best) best = event.seq;
  }
  return best;
}

function memoryIndex(events: readonly Envelope[], roomId: string, currentSeq: number): {
  byId: Map<string, MemoryIndexEntry>; latestSeq: number; duplicateId: string | undefined;
} {
  const byId = new Map<string, MemoryIndexEntry>();
  let latestSeq = -1;
  let duplicateId: string | undefined;
  for (const event of events) {
    if (event.seq > currentSeq || event.roomId !== roomId || event.type !== "memory.written") continue;
    const body = record(event.payload);
    if (!body || typeof body.memoryId !== "string" || typeof body.ownerId !== "string") continue;
    if (!strings(body.tags).includes("dialogue")) continue;
    if (byId.has(body.memoryId)) {
      duplicateId = body.memoryId;
      continue;
    }
    byId.set(body.memoryId, {
      seq: event.seq,
      cause: event.causedBy ?? "",
      ownerId: body.ownerId,
    });
    if (event.seq > latestSeq) latestSeq = event.seq;
  }
  return { byId, latestSeq, duplicateId };
}

function latestTurn(rounds: readonly T3BridgeRound[]): { round: T3BridgeRound | undefined; duplicate: boolean } {
  const sorted = [...rounds].sort((a, b) => a.turn - b.turn);
  const duplicate = sorted.some((round, index) => index > 0 && round.turn === sorted[index - 1]!.turn);
  return { round: sorted.at(-1), duplicate };
}

function contentDeliveries(round: T3BridgeRound): T3BridgeDelivery[] {
  return round.deliveries.filter((delivery) =>
    delivery.channels.includes("content") && typeof delivery.content === "string" && delivery.content.trim().length > 0);
}

interface Premise { t3StartSeq: number; round: T3BridgeRound }
interface RoundContext {
  round: T3BridgeRound;
  memories: ReturnType<typeof memoryIndex>;
  latestMemorySeq: number;
  contents: T3BridgeDelivery[];
  interjections: Interjection[];
}
interface TargetReply { visible: T3BridgeDelivery; memoryId: string; seq: number; cause: string }

function resolvePremise(input: T3BridgeInput): Premise | T3BridgeResult {
  if (!stepJudgeProfile(input.storyStep)) return empty("not_t3");
  if (input.scene.locId !== input.locationId ||
    !input.scene.presentIds.includes(input.playerId) || !input.scene.presentIds.includes(input.targetId)) {
    return empty("not_present");
  }
  if (!input.session || input.session.status !== "open") return empty("no_session", undefined, "no open session");
  if (!input.session.participants.includes(input.playerId) || !input.session.participants.includes(input.targetId)) {
    return empty("stale", undefined, "player/target not in current session");
  }
  let t3StartSeq = -1;
  for (const event of input.events) {
    if (event.seq > input.currentSeq || event.roomId !== input.roomId || event.type !== "attr.changed") continue;
    const body = record(event.payload);
    if (body?.entityId === input.playerId && body.key === "story_step" && body.to === input.storyStep) {
      if (event.seq > t3StartSeq) t3StartSeq = event.seq;
    }
  }
  if (t3StartSeq < 0) return empty("no_t3_start");
  const { round, duplicate } = latestTurn(input.session.recent);
  if (duplicate || !round) return empty("stale", undefined, "missing or duplicate recent round");
  // recent 只收 fresh delivery；无正文/无记忆的轮会让 session.turn 比它新。
  // 这种轮不可判，直接清空，不向前捞旧轮（宁可空历史，也不造旧对话）。
  if (round.turn !== input.session.turn) return empty("stale", undefined, "recent turn is older than session turn");
  return { t3StartSeq, round };
}

function loadRoundContext(input: T3BridgeInput, premise: Premise): RoundContext | T3BridgeResult {
  const memories = memoryIndex(input.events, input.roomId, input.currentSeq);
  if (memories.duplicateId) return empty("stale", undefined, "duplicate memoryId");
  const { latestSeq: latestMemorySeq, byId } = memories;
  if (latestMemorySeq < premise.t3StartSeq) {
    return empty("no_t3_start", latestMemorySeq, "no dialogue after t3 start");
  }
  const contents = contentDeliveries(premise.round);
  if (contents.length === 0) return empty("no_content", latestMemorySeq);
  const others = validateInterjections(input, premise.round, memories.byId);
  if (!Array.isArray(others)) return others;
  const sceneSeq = latestScene(input.events, input.roomId, input.currentSeq, premise.t3StartSeq);
  const receipt = latestReceipt(input.events, input.roomId, input.playerId, input.currentSeq, premise.t3StartSeq);
  if (receipt && receipt.seq >= latestMemorySeq) return empty("latest_verify", receipt.seq, receipt.result);
  if (sceneSeq >= latestMemorySeq) return empty("latest_scene", sceneSeq);
  for (const delivery of contents) {
    if (delivery.content!.length > T3_BRIDGE_MAX_LINE_CHARS) return empty("too_long");
    if (!delivery.speaker || !delivery.to || !delivery.utteranceId) return empty("invalid_round");
    if (delivery.speaker !== input.playerId && delivery.speaker !== input.targetId) continue;
    const memoryId = delivery.memoryId;
    if (typeof memoryId !== "string") return empty("missing_memory");
    const memory = byId.get(memoryId);
    if (!memory || memory.ownerId !== delivery.speaker || !memory.cause.startsWith("evt_conv_")) {
      return empty("missing_memory");
    }
    if (memory.seq > input.currentSeq || memory.seq <= premise.t3StartSeq) return empty("stale");
  }
  // 最近一条对话记忆必须属于最近 recent round；否则可能跨轮/跨会话。
  const ids = new Set([...contents.map((delivery) => delivery.memoryId), ...others.map((item) => item.memoryId)]);
  const latestId = [...byId.entries()].find(([, entry]) => entry.seq === latestMemorySeq)?.[0];
  if (!latestId || !ids.has(latestId)) {
    return empty("stale", latestMemorySeq, "newest dialogue is outside latest recent round");
  }
  return { round: premise.round, memories, latestMemorySeq, contents, interjections: others };
}

function classifyTarget(input: T3BridgeInput, context: RoundContext, player: PlayerTurn): TargetReply | null | T3BridgeResult {
  const all = player.targetLines;
  if (all.length === 0) return null;
  if (!uniqueRecipients(input, all)) return empty("invalid_round", undefined, "duplicate/unknown target recipient");
  const content = all.filter((delivery) => delivery.channels.includes("content") && delivery.content !== undefined);
  if (content.length === 0) return null;
  const utteranceId = all[0]!.utteranceId;
  const mode = all[0]!.mode;
  for (const delivery of all) {
    if (!delivery.utteranceId || delivery.utteranceId !== utteranceId || delivery.mode !== mode) {
      return empty("invalid_round", undefined, "target copies disagree");
    }
    if (delivery.channels.includes("content") !== (delivery.content !== undefined)) {
      return empty("invalid_round", undefined, "target content/channel mismatch");
    }
    if (mode === "whisper" || mode === "dm" || mode === "signal") return empty("private");
    if (mode === "broadcast") {
      // deliver 对 broadcast 的 targets 是逐接收者的 shown：目标本人看自己，旁听者看首位。
      // 因此 target 可以逐人不同，但必须是当前会话参与者；不能把私聊冒充成公开。
      if (delivery.target !== undefined && !input.session?.participants.includes(delivery.target)) {
        return empty("invalid_round", undefined, "broadcast target outside participants");
      }
    } else if (mode === "addressed") {
      if (delivery.target !== input.playerId) return empty("other_target");
    } else {
      return empty("other_target");
    }
  }
  const text = content[0]!.content!;
  if (!text.trim()) return empty("no_content");
  if (text.length > T3_BRIDGE_MAX_LINE_CHARS) return empty("too_long");
  if (content.some((delivery) => delivery.content !== text)) return empty("invalid_round");
  const memoryId = content[0]!.memoryId;
  if (!memoryId || content.some((delivery) => delivery.memoryId !== memoryId)) return empty("missing_memory");
  if (all.some((delivery) => delivery.memoryId !== undefined && delivery.memoryId !== memoryId)) {
    return empty("invalid_round", undefined, "target copies disagree on memory");
  }
  const visible = content.find((delivery) => delivery.to === input.playerId);
  if (!visible) return empty("invalid_round", undefined, "target response not delivered to player");
  const memory = context.memories.byId.get(memoryId);
  if (!memory || memory.ownerId !== input.targetId || memory.seq <= player.seq || memory.cause !== player.cause) {
    return empty("invalid_round", undefined, "response not in same committed round");
  }
  return { visible, memoryId, seq: memory.seq, cause: memory.cause };
}

export function readT3BridgeHistory(input: T3BridgeInput): T3BridgeResult {
  const premise = resolvePremise(input);
  if ("history" in premise) return premise;
  const context = loadRoundContext(input, premise);
  if ("history" in context) return context;
  const player = classifyPlayer(input, context);
  if ("history" in player) return player;
  for (const item of context.interjections) {
    if (item.seq <= player.seq || item.cause !== player.cause) return empty("stale", item.seq, "interjection outside player commit");
  }
  const target = classifyTarget(input, context, player);
  if (target && "history" in target) return target;
  const usedMemories = new Set([player.memoryId, ...(target ? [target.memoryId] : [])]);
  for (const item of context.interjections) {
    if (usedMemories.has(item.memoryId)) return empty("invalid_round", undefined, "duplicate interjection memory");
    usedMemories.add(item.memoryId);
  }
  const interval = validateCommitInterval(input, player, target, context.interjections);
  if (interval) return { history: [], source: "none", barrier: interval };

  const lines: V4HistoryLine[] = [{
    round: 1,
    speaker: "player",
    text: player.self.content!,
    targetId: input.targetId,
    locationId: input.locationId,
  }];
  if (target) {
    lines.push({
      round: 1,
      speaker: "npc",
      text: target.visible.content!,
      targetId: input.targetId,
      locationId: input.locationId,
    });
  }
  return { history: lines, source: "latest_round", barrier: null };
}

/** 复用冻结的 buildCandidateRequest；barrier/source/points 回执都不进模型。 */
export function buildT3BridgeCandidateRequest(history: readonly V4HistoryLine[], input: Pick<T3BridgeInput,
  "targetId" | "locationId" | "utterance">): CandidateRequest {
  return buildCandidateRequest({
    speakerLabel: T3_BRIDGE_SPEAKER_LABEL,
    targetLabel: T3_BRIDGE_TARGET_LABEL,
    utterance: input.utterance,
    targetId: input.targetId,
    locationId: input.locationId,
    history,
  });
}
