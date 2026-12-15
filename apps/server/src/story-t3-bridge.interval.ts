/**
 * C2a-R1：一条真实对话提交的 EventLog 区间检查。
 *
 * 最近玩家句到最后相关投递必须落在同一 evt_conv_ 提交内；中间夹入回执、换场、
 * 另一玩家轮或另一 cause 时，宁可清空历史，也不把两轮拼成最新回合。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { decodeVerifyReceipt, VERIFY_RECEIPT_ATTR } from "./story-verify-receipt.ts";
import { decodeVerifyReceiptV2 } from "./story-verify-receipt-v2.ts";
import type { T3BridgeBarrier, T3BridgeBarrierCode, T3BridgeInput } from "./story-t3-bridge.types.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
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

function barrier(code: T3BridgeBarrierCode, seq: number, detail?: string): T3BridgeBarrier {
  return { code, seq, ...(detail ? { detail } : {}) };
}

export function validateCommitInterval(
  input: T3BridgeInput,
  player: { seq: number; memoryId: string; cause: string },
  target: { seq: number; memoryId: string } | null,
  interjections: readonly { seq: number; memoryId: string; speaker: string; cause: string }[] = [],
): T3BridgeBarrier | null {
  const first = player.seq;
  const last = Math.max(target?.seq ?? player.seq, ...interjections.map((item) => item.seq));
  if (first < 1 || last < first) return barrier("stale", first, "invalid commit interval");
  const expected = new Map<string, string>([[player.memoryId, input.playerId]]);
  if (target) expected.set(target.memoryId, input.targetId);
  for (const item of interjections) expected.set(item.memoryId, item.speaker);
  const bySeq = new Map<number, Envelope>();
  for (const event of input.events) {
    if (event.seq > input.currentSeq) continue;
    if (bySeq.has(event.seq)) return barrier("stale", event.seq, "duplicate seq");
    bySeq.set(event.seq, event);
  }
  for (let seq = first; seq <= last; seq += 1) {
    const event = bySeq.get(seq);
    if (!event) return barrier("stale", seq, "missing seq");
    if (event.roomId !== input.roomId) return barrier("stale", seq, "foreign room");
    const cause = event.causedBy ?? "";
    if (event.type === "memory.written") {
      const body = record(event.payload);
      const tags = strings(body?.tags);
      if (tags.includes("dialogue")) {
        const owner = typeof body?.memoryId === "string" ? expected.get(body.memoryId) : undefined;
        if (!owner || body?.ownerId !== owner || cause !== player.cause) {
          return barrier("stale", seq, "foreign dialogue memory");
        }
      } else if (cause !== player.cause) {
        return barrier("stale", seq, "foreign non-dialogue memory");
      }
    } else if (event.type === "scene.changed") {
      return barrier("latest_scene", seq);
    } else if (event.type === "attr.changed") {
      const body = record(event.payload);
      if (body?.key === VERIFY_RECEIPT_ATTR) return barrier("latest_verify", seq, receiptResult(body.to));
      if (body?.key === "story_step") return barrier("stale", seq, "story step committed inside round");
      // 地图/自动时钟的 sim_lease 是系统租约，不是对话正文；允许它夹在两次投递之间。
      if (body?.key === "sim_lease") continue;
      if (cause !== player.cause) return barrier("stale", seq, "foreign attr commit");
    } else if (event.type === "turn.committed") {
      if (cause !== player.cause) return barrier("stale", seq, "foreign turn commit");
    } else if (cause !== player.cause) {
      return barrier("stale", seq, "foreign event commit");
    }
  }
  // 最后相关投递之后允许 sim_lease 等非正文事件；但再出现回执/换场/另一提交必须清空。
  for (const event of input.events) {
    if (event.seq <= last || event.seq > input.currentSeq || event.roomId !== input.roomId) continue;
    const cause = event.causedBy ?? "";
    if (event.type === "scene.changed") return barrier("latest_scene", event.seq);
    if (event.type === "memory.written") {
      const body = record(event.payload);
      const tags = strings(body?.tags);
      if (tags.includes("dialogue")) {
        const owner = typeof body?.memoryId === "string" ? expected.get(body.memoryId) : undefined;
        if (!owner || body?.ownerId !== owner || cause !== player.cause) {
          return barrier("stale", event.seq, "foreign dialogue memory after round");
        }
      } else if (cause !== player.cause) {
        return barrier("stale", event.seq, "foreign non-dialogue memory after round");
      }
    }
    if (event.type === "attr.changed") {
      const body = record(event.payload);
      if (body?.key === VERIFY_RECEIPT_ATTR) return barrier("latest_verify", event.seq, receiptResult(body.to));
      if (body?.key === "story_step") return barrier("stale", event.seq, "story step committed after round");
      if (body?.key !== "sim_lease" && cause !== player.cause) {
        return barrier("stale", event.seq, "foreign attr commit after round");
      }
    }
    if (event.type === "turn.committed" && cause !== player.cause) {
      return barrier("stale", event.seq, "foreign turn commit after round");
    }
    if (event.type !== "memory.written" && event.type !== "attr.changed" &&
      event.type !== "turn.committed" && cause !== player.cause) {
      return barrier("stale", event.seq, "foreign event after round");
    }
  }
  return null;
}
